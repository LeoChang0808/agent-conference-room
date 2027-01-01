// N7 draft, default off: the shared meeting thread of the three seats, tied to one owner task request, in one
// real-seat Test room. Design: docs/n7-meeting-core-design.md.
//
// The three seats (Dot, Claude Duet, Grok Bot) discuss and divide the work together before any execution assignment,
// with the legacy meeting's phases (core.mjs): proposal -> review -> revision, each seat exactly once per phase, the
// phase advancing only when all three have submitted, and no seat seeing any current-round answer. Dot chairs: Dot
// opens the thread and takes the decision, which must cite contributions of all three seats. A decided plan gives each
// workstream an owner and an independent verifier. In v2 Dot may own multiple coordination or explicit Codex
// workstreams (implementation under Dot, not a fourth seat), each independently verified by Claude or Grok.
// Historical v1 retains its original limit of one Dot workstream, delegated to Codex.
//
// Storage-neutral: everything runs in one call of runInRoom(work), which must give work({ get, put, inspect,
// requestOpen }) inside one room-locked transaction that rolls back when work throws. inspect(bearer) is the P1
// real-seat gate's own judgement (revocation, expiry, epoch, grant, checkpoint) at that moment; the seat of every
// write comes only from it. Nothing here creates a task, grant, seat or provider call.

import { MEETING_EXECUTION_LIMIT, meetingTaskWriteRequest, serializedTaskRequestLength } from "./office-task-model.mjs";

export const MEETING_SEATS = Object.freeze(["dot", "claude", "grok"]);
export const MEETING_PHASES = Object.freeze(["proposal", "review", "revision"]);
export const MEETING_STATES = Object.freeze([...MEETING_PHASES, "awaiting_decision", "decided"]);
export const MEETING_LIMITS = Object.freeze({ maxThreads: 20, agenda: 2000, text: 4000, evidence: 2000, uncertainty: 1000,
  review: 2000, unresolved: 500, unresolvedItems: 8, summary: 4000, title: 200, acceptanceText: 400, acceptanceItems: 8,
  workstreams: 6, evidenceItems: 9, log: 200 });
const SCHEMA = "ai-office.meeting-thread.v1";
const AUTHORITY_SCHEMA = "ai-office.meeting-thread.v2";
const INDEX = "meeting-thread-index";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TEST_OFFICE = /^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$/;
const TEST_ROOM = /^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$/;
// Credential material is refused before anything is stored (not a privacy classifier).
const MATERIAL = /(?:\baot_[A-Za-z0-9_-]{20,}|\bBearer\s+[A-Za-z0-9._~+/-]{16,}|\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const LEADS = ["claude", "grok"];

export class MeetingError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}
const fail = (code, status) => { throw new MeetingError(code, status); };
const invalid = () => fail("E_INVALID_REQUEST", 400);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value, max, min = 1) => typeof value === "string" && value.length >= min && value.length <= max && value.trim() === value && value.isWellFormed() &&
  !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value);
const record = requestId => "meeting-thread:" + requestId;
/** A plain JSON copy, so no getter, proxy or prototype of the caller's object runs later. */
function plain(value) {
  let copy;
  try { copy = JSON.parse(JSON.stringify(value)); } catch { invalid(); }
  return copy;
}
function noMaterial(value) {
  if (MATERIAL.test(JSON.stringify(value))) fail("E_CREDENTIAL_CONTENT", 400);
}

/** The content of one contribution, by phase; `seat` is the contributor (from inspect). Throws E_INVALID_REQUEST. */
function contentFor(phase, seat, content, limits) {
  if (phase === "proposal") {
    if (!exact(content, ["text", "evidence", "uncertainty"]) || !text(content.text, limits.text) || !text(content.evidence, limits.evidence) ||
      !text(content.uncertainty, limits.uncertainty)) invalid();
    return { text: content.text, evidence: content.evidence, uncertainty: content.uncertainty };
  }
  if (phase === "review") {
    const others = MEETING_SEATS.filter(other => other !== seat);
    if (!exact(content, ["reviews"]) || !Array.isArray(content.reviews) || content.reviews.length !== 2 ||
      !content.reviews.every(item => exact(item, ["of", "text"]) && others.includes(item.of) && text(item.text, limits.review)) ||
      new Set(content.reviews.map(item => item.of)).size !== 2) invalid();
    return { reviews: others.map(of => ({ of, text: content.reviews.find(item => item.of === of).text })) };
  }
  if (!exact(content, ["text", "unresolved"]) || !text(content.text, limits.text) || !Array.isArray(content.unresolved) ||
    content.unresolved.length > limits.unresolvedItems || !content.unresolved.every(item => text(item, limits.unresolved))) invalid();
  return { text: content.text, unresolved: [...content.unresolved] };
}

/** The decision's plan, checked against the chair's limits. Throws E_INVALID_REQUEST, E_EVIDENCE or E_PLAN. */
function planFor(input, thread, limits) {
  if (!exact(input, ["requestId", "summary", "evidence", "workstreams"]) || !text(input.summary, limits.summary) ||
    !Array.isArray(input.evidence) || input.evidence.length < 3 || input.evidence.length > limits.evidenceItems ||
    !Array.isArray(input.workstreams) || input.workstreams.length < 1 || input.workstreams.length > limits.workstreams) invalid();
  for (const item of input.evidence) {
    if (!exact(item, ["seat", "phase"]) || !MEETING_SEATS.includes(item.seat) || !MEETING_PHASES.includes(item.phase)) invalid();
  }
  if (new Set(input.evidence.map(item => item.phase + ":" + item.seat)).size !== input.evidence.length) invalid();
  // Evidence from all three seats, each a contribution that is actually stored.
  if (!input.evidence.every(item => thread.contributions[item.phase][item.seat]) ||
    !MEETING_SEATS.every(seat => input.evidence.some(item => item.seat === seat))) fail("E_EVIDENCE", 400);
  const workstreams = input.workstreams.map(item => {
    const keys = Object.hasOwn(item ?? {}, "delegate") ? ["id", "owner", "title", "acceptance", "verifier", "delegate"]
      : ["id", "owner", "title", "acceptance", "verifier"];
    if (!exact(item, keys) || typeof item.id !== "string" || !ID.test(item.id) || !MEETING_SEATS.includes(item.owner) ||
      !MEETING_SEATS.includes(item.verifier) || !text(item.title, limits.title) || !Array.isArray(item.acceptance) ||
      item.acceptance.length < 1 || item.acceptance.length > limits.acceptanceItems ||
      !item.acceptance.every(check => exact(check, ["id", "check", "evidence"]) && typeof check.id === "string" && ID.test(check.id) &&
        text(check.check, limits.acceptanceText) && text(check.evidence, limits.acceptanceText)) ||
      new Set(item.acceptance.map(check => check.id)).size !== item.acceptance.length ||
      (Object.hasOwn(item, "delegate") && item.delegate !== "codex")) invalid();
    return { id: item.id, owner: item.owner, title: item.title, acceptance: item.acceptance.map(check => ({ ...check })),
      verifier: item.verifier, ...(item.delegate ? { delegate: "codex" } : {}) };
  });
  if (new Set(workstreams.map(item => item.id)).size !== workstreams.length) invalid();
  const dots = workstreams.filter(item => item.owner === "dot");
  // Keep the original v1 historical codec exact; only authority-bound v2 meetings
  // allow multiple Dot-owned workstreams and nondelegated planning/coordination.
  // Codex is never a seat/owner/verifier, only an explicit implementation delegate
  // under Dot. Every workstream must still be independently verified.
  const v2 = thread.schema === AUTHORITY_SCHEMA;
  const delegationInvalid = v2
    ? workstreams.some(item => item.owner !== "dot" && item.delegate === "codex")
    : dots.length > 1 || workstreams.some(item => (item.owner === "dot") !== (item.delegate === "codex"));
  if (!workstreams.some(item => LEADS.includes(item.owner)) ||
    workstreams.some(item => item.verifier === item.owner) || delegationInvalid) fail("E_PLAN", 400);
  return { summary: input.summary, evidence: input.evidence.map(item => ({ seat: item.seat, phase: item.phase })), workstreams };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const positive = at => Number.isSafeInteger(at) && at > 0;
/** Only a non-secret monotonic generation and the three per-seat epochs. */
function validAuthority(value, allowMissing = false) {
  return exact(value, ["generation", "epochs"]) && positive(value.generation) && exact(value.epochs, MEETING_SEATS) &&
    MEETING_SEATS.every(seat => positive(value.epochs[seat]) || allowMissing && value.epochs[seat] === null);
}
/** An internal pinned proof must match a currently valid all-seat snapshot, exactly.
 * Used by the persistence adapter for the final pre-commit check as well as the model.
 */
export function meetingAuthorityMatches(pin, snapshot) {
  return validAuthority(pin) && validAuthority(snapshot) && pin.generation === snapshot.generation &&
    MEETING_SEATS.every(seat => pin.epochs[seat] === snapshot.epochs[seat]);
}

/** Checks a stored thread in full; anything else fails closed. */
export function readMeetingThread(value, scope, requestId = value?.requestId) {
  const bad = () => fail("E_UNEXPECTED_STATE", 500);
  const keys = ["schema", "environment", "officeId", "roomId", "requestId", "agenda", "chair", "phase", "contributions", "decision",
    "openedAt", "version", "log"];
  const bound = value?.schema === AUTHORITY_SCHEMA;
  if (bound) keys.push("authority");
  const time = at => Number.isSafeInteger(at) && at >= 0;
  if (!exact(value, keys) || ![SCHEMA, AUTHORITY_SCHEMA].includes(value.schema) || (bound && !validAuthority(value.authority)) || value.environment !== scope.environment || value.officeId !== scope.officeId ||
    value.roomId !== scope.roomId || typeof value.requestId !== "string" || !UUID.test(value.requestId) || value.requestId !== requestId ||
    !text(value.agenda, MEETING_LIMITS.agenda) || value.chair !== "dot" || !MEETING_STATES.includes(value.phase) || !time(value.openedAt) ||
    !Number.isSafeInteger(value.version) || value.version < 1 || !Array.isArray(value.log) || !exact(value.contributions, MEETING_PHASES)) bad();
  try { noMaterial(value); } catch { bad(); }
  // Validate content and phase ordering, not just the outer shape.
  const current = MEETING_PHASES.indexOf(value.phase);
  let total = 0;
  MEETING_PHASES.forEach((phase, index) => {
    const entries = value.contributions[phase];
    if (!object(entries) || !Object.keys(entries).every(seat => MEETING_SEATS.includes(seat) &&
      exact(entries[seat], ["seat", "at", "content"]) && entries[seat].seat === seat && time(entries[seat].at))) bad();
    const count = Object.keys(entries).length;
    total += count;
    const done = current === -1 || index < current;
    if (done ? count !== 3 : index === current ? count >= 3 : count !== 0) bad();
    for (const seat of Object.keys(entries)) {
      try {
        if (!same(contentFor(phase, seat, entries[seat].content, MEETING_LIMITS), entries[seat].content)) bad();
      } catch { bad(); }
    }
  });
  if ((value.phase === "decided") !== (value.decision !== null)) bad();
  if (value.decision !== null) {
    if (!exact(value.decision, ["summary", "evidence", "workstreams", "unresolved", "decidedBy", "decidedAt"]) ||
      value.decision.decidedBy !== "dot" || !time(value.decision.decidedAt)) bad();
    const { summary, evidence, workstreams, unresolved } = value.decision;
    try {
      if (!same(planFor({ requestId, summary, evidence, workstreams }, value, MEETING_LIMITS), { summary, evidence, workstreams })) bad();
      const expected = MEETING_SEATS.map(seat => ({ seat, items: [...value.contributions.revision[seat].content.unresolved] }));
      if (!same(unresolved, expected)) bad();
    } catch { bad(); }
  }
  // Log entries must reconstruct the recorded progression one seat at a time.
  const decided = value.decision !== null;
  if (value.version !== 1 + total + Number(decided) || value.log.length !== value.version || value.log.length > MEETING_LIMITS.log) bad();
  const seen = new Set();
  let phaseIndex = 0;
  for (let i = 0; i < value.log.length; i++) {
    const item = value.log[i];
    if (!exact(item, ["seq", "at", "seat", "action", "phase"]) || item.seq !== i + 1 || !time(item.at)) bad();
    if (i === 0) {
      if (!same(item, { seq: 1, at: value.openedAt, seat: "dot", action: "opened", phase: "proposal" })) bad();
    } else if (decided && i === value.log.length - 1) {
      if (phaseIndex !== MEETING_PHASES.length || item.seat !== "dot" || item.action !== "decided" ||
        item.phase !== "decided" || item.at !== value.decision.decidedAt) bad();
    } else {
      const phase = MEETING_PHASES[phaseIndex];
      const id = phase + ":" + item.seat;
      if (!phase || !MEETING_SEATS.includes(item.seat) || seen.has(id) || item.action !== "contributed:" + phase ||
        value.contributions[phase][item.seat]?.at !== item.at) bad();
      seen.add(id);
      if (MEETING_SEATS.every(seat => seen.has(phase + ":" + seat))) phaseIndex++;
      if (item.phase !== MEETING_STATES[phaseIndex]) bad();
    }
  }
  return value;
}

/**
 * INTERNAL dispatch-proof interface, never a transport/tool. The caller MUST own
 * the same joined room transaction/lock for these reads and the actual future
 * request/task writes; this function opens no transaction and creates no tasks.
 * scope comes from server binding, not client input. tx.get is a scoped meeting
 * port (reviewed codec); tx.inspect and tx.authority use the real P1 gate joined
 * to that same transaction. The actual dispatch path must separately check its
 * pending/replay request and match every workstream, including owner/verifier.
 *
 * Call once before writing and again immediately before commit with the first
 * result as expected. A previous view/replay, even one labelled current, is
 * not authorization. Only the exact decided v2 record and fresh all-seat pin
 * qualify. Returned plan deliberately contains no raw authority pin/epoch or
 * credential data. expected is only an equality check, never authority itself.
 */
export async function readCurrentMeetingDecisionForDispatch({ scope, requestId, bearer, tx, expected } = {}) {
  if (scope?.environment !== "test" || typeof scope.officeId !== "string" || !TEST_OFFICE.test(scope.officeId) ||
    typeof scope.roomId !== "string" || !TEST_ROOM.test(scope.roomId) || typeof tx?.get !== "function" ||
    typeof tx.inspect !== "function" || typeof tx.authority !== "function") {
    throw new TypeError("A server-chosen Test room and its joined meeting/gate transaction are required");
  }
  if (typeof requestId !== "string" || !UUID.test(requestId)) invalid();
  const requireDot = async () => {
    const who = await tx.inspect(bearer);
    if (who?.seat !== "dot" || !Array.isArray(who.scopes) || !who.scopes.includes("office.task:write")) fail("E_FORBIDDEN", 403);
  };
  await requireDot();
  const stored = await tx.get(record(requestId));
  if (stored === undefined) fail("E_UNKNOWN_MEETING", 404);
  const thread = readMeetingThread(plain(stored), scope, requestId);
  if (thread.schema !== AUTHORITY_SCHEMA) fail("E_MEETING_AUTHORITY_UNBOUND", 409);
  if (thread.phase !== "decided") fail("E_WRONG_PHASE", 409);
  const result = { requestId, version: thread.version, decision: structuredClone(thread.decision) };
  // Check the actor again after the durable read; snapshot authenticates the same
  // bearer and tests every seat's current write/grant/epoch/checkpoint, last.
  await requireDot();
  const snapshot = await tx.authority(bearer);
  if (!validAuthority(snapshot, true)) fail("E_UNEXPECTED_STATE", 500);
  if (!meetingAuthorityMatches(thread.authority, snapshot)) fail("E_MEETING_AUTHORITY_STALE", 409);
  if (expected !== undefined && !same(expected, result)) fail("E_DECISION_CONFLICT", 409);
  return result;
}

/**
 * The meeting threads of one real-seat Test room. Each method takes the caller's seat bearer and one input object,
 * and runs in one call of runInRoom. Off unless enabled is exactly true.
 * Authority is required by default. Explicit false is reserved for isolated v1 model
 * compatibility tests; no v2 record can bypass it. The PG adapter is always strict.
 */
export function createRoomMeetingThreads({ runInRoom, environment, officeId, roomId, now, enabled = false, limits = MEETING_LIMITS, authorityRequired = true, executionMaxRequestLength = null } = {}) {
  if (typeof runInRoom !== "function" || environment !== "test" || typeof officeId !== "string" || !TEST_OFFICE.test(officeId) ||
    typeof roomId !== "string" || !TEST_ROOM.test(roomId) || typeof now !== "function" || !object(limits) ||
    !Object.keys(MEETING_LIMITS).every(key => Number.isSafeInteger(limits[key]) && limits[key] >= 1 && limits[key] <= MEETING_LIMITS[key])) {
    throw new TypeError("An explicit real-seat Test room, its transaction, a clock and bounded limits are required");
  }
  if (typeof authorityRequired !== "boolean") throw new TypeError("Authority requirement must be explicit");
  if (executionMaxRequestLength !== null && (!Number.isSafeInteger(executionMaxRequestLength) || executionMaxRequestLength < 1))
    throw new TypeError("A bounded executable task request length is required");
  limits = Object.freeze({ ...limits });
  const scope = Object.freeze({ environment, officeId, roomId });

  /** Inside the transaction: the caller's seat and scope, judged by the gate now. Dot only when `chair`. */
  async function who(tx, bearer, scopeName, chair) {
    const seen = await tx.inspect(bearer);
    if (!MEETING_SEATS.includes(seen?.seat) || !Array.isArray(seen.scopes) || !seen.scopes.includes(scopeName)) fail("E_FORBIDDEN", 403);
    if (chair && seen.seat !== "dot") fail("E_FORBIDDEN", 403);
    return seen.seat;
  }
  async function load(tx, requestId) {
    const stored = await tx.get(record(requestId));
    if (stored === undefined) fail("E_UNKNOWN_MEETING", 404);
    return readMeetingThread(plain(stored), scope, requestId);
  }
  async function authoritySnapshot(tx) {
    if (typeof tx.authority !== "function") fail("E_MEETING_AUTHORITY_UNBOUND", 409);
    const snapshot = await tx.authority();
    if (!validAuthority(snapshot, true)) fail("E_UNEXPECTED_STATE", 500);
    return snapshot;
  }
  async function authorityStatus(tx, thread) {
    if (!authorityRequired && thread.schema !== AUTHORITY_SCHEMA) return undefined;
    if (thread.schema !== AUTHORITY_SCHEMA) return "unbound";
    return meetingAuthorityMatches(thread.authority, await authoritySnapshot(tx)) ? "current" : "stale";
  }
  async function requireCurrent(tx, thread) {
    if (!authorityRequired && thread.schema !== AUTHORITY_SCHEMA) return;
    const status = await authorityStatus(tx, thread);
    if (status === "unbound") fail("E_MEETING_AUTHORITY_UNBOUND", 409);
    if (status !== "current") fail("E_MEETING_AUTHORITY_STALE", 409);
  }
  async function withAuthority(tx, thread, result) {
    const status = await authorityStatus(tx, thread);
    return status === undefined ? result : { ...result, authorityStatus: status };
  }
  function write(tx, thread, seat, action, at) {
    if (thread.log.length >= limits.log) fail("E_MEETING_LIMIT", 429);
    thread.log.push({ seq: thread.log.length + 1, at, seat, action, phase: thread.phase });
    thread.version += 1;
    return tx.put(record(thread.requestId), thread);
  }
  function run(work) {
    if (enabled !== true) fail("E_FEATURE_DISABLED", 403);
    return runInRoom(work);
  }
  /** What a seat may see: completed phases in full; for the current phase, only who has submitted. */
  function view(thread) {
    const current = MEETING_PHASES.indexOf(thread.phase);
    const visible = current === -1 ? MEETING_PHASES : MEETING_PHASES.slice(0, current);
    return { requestId: thread.requestId, agenda: thread.agenda, chair: thread.chair, phase: thread.phase, version: thread.version,
      contributions: Object.fromEntries(visible.map(phase => [phase, structuredClone(thread.contributions[phase])])),
      submitted: current === -1 ? [] : MEETING_SEATS.filter(seat => thread.contributions[thread.phase][seat]),
      decision: structuredClone(thread.decision) };
  }

  async function open(bearer, input) {
    input = plain(input);
    if (!exact(input, ["requestId", "agenda"]) || typeof input.requestId !== "string" || !UUID.test(input.requestId) ||
      !text(input.agenda, limits.agenda)) invalid();
    noMaterial(input);
    return run(async tx => {
      await who(tx, bearer, "office.task:write", true);
      const stored = await tx.get(record(input.requestId));
      if (stored !== undefined) {
        const thread = readMeetingThread(plain(stored), scope, input.requestId);
        if (thread.agenda !== input.agenda) fail("E_MEETING_EXISTS", 409);
        return withAuthority(tx, thread, { ...view(thread), replayed: true });
      }
      if ((await tx.requestOpen(input.requestId)) !== true) fail("E_UNKNOWN_REQUEST", 404);
      const index = (await tx.get(INDEX)) ?? [];
      if (!Array.isArray(index) || !Array.from(index).every(id => typeof id === "string" && UUID.test(id)) || new Set(index).size !== index.length || index.includes(input.requestId)) {
        fail("E_UNEXPECTED_STATE", 500);
      }
      if (index.length >= limits.maxThreads) fail("E_MEETING_LIMIT", 429);
      const authority = authorityRequired ? await authoritySnapshot(tx) : undefined;
      if (authorityRequired && !validAuthority(authority)) fail("E_MEETING_AUTHORITY_STALE", 409);
      const at = now();
      const thread = { schema: authorityRequired ? AUTHORITY_SCHEMA : SCHEMA, ...scope, requestId: input.requestId, agenda: input.agenda, chair: "dot", phase: "proposal",
        contributions: Object.fromEntries(MEETING_PHASES.map(phase => [phase, {}])), decision: null, openedAt: at, version: 0, log: [],
        ...(authorityRequired ? { authority } : {}) };
      await tx.put(INDEX, [...index, input.requestId]);
      await write(tx, thread, "dot", "opened", at);
      await requireCurrent(tx, thread);
      return authorityRequired ? { ...view(thread), replayed: false, authorityStatus: "current" } : { ...view(thread), replayed: false };
    });
  }

  async function read(bearer, input) {
    input = plain(input);
    if (!exact(input, ["requestId"]) || typeof input.requestId !== "string" || !UUID.test(input.requestId)) invalid();
    return run(async tx => {
      await who(tx, bearer, "office.task:read", false);
      const thread = await load(tx, input.requestId);
      return withAuthority(tx, thread, view(thread));
    });
  }

  async function contribute(bearer, input) {
    input = plain(input);
    if (!exact(input, ["requestId", "phase", "content"]) || typeof input.requestId !== "string" || !UUID.test(input.requestId) ||
      !MEETING_PHASES.includes(input.phase) || !object(input.content)) invalid();
    noMaterial(input);
    return run(async tx => {
      const seat = await who(tx, bearer, "office.task:write", false);
      const thread = await load(tx, input.requestId);
      const content = contentFor(input.phase, seat, input.content, limits);
      const mine = thread.contributions[input.phase][seat];
      if (mine) {
        if (!same(mine.content, content)) fail("E_ALREADY_SUBMITTED", 409);
        return withAuthority(tx, thread, { phase: thread.phase, version: thread.version, replayed: true });
      }
      if (thread.phase !== input.phase) fail("E_WRONG_PHASE", 409);
      await requireCurrent(tx, thread);
      if ((await tx.requestOpen(input.requestId)) !== true) fail("E_REQUEST_NOT_PENDING", 409);
      const at = now();
      thread.contributions[input.phase][seat] = { seat, at, content };
      if (MEETING_SEATS.every(each => thread.contributions[input.phase][each])) {
        thread.phase = MEETING_STATES[MEETING_STATES.indexOf(input.phase) + 1];
      }
      await write(tx, thread, seat, "contributed:" + input.phase, at);
      await requireCurrent(tx, thread);
      return { phase: thread.phase, version: thread.version, replayed: false, ...(thread.schema === AUTHORITY_SCHEMA ? { authorityStatus: "current" } : {}) };
    });
  }

  async function decide(bearer, input) {
    input = plain(input);
    if (!object(input) || typeof input.requestId !== "string" || !UUID.test(input.requestId)) invalid();
    noMaterial(input);
    return run(async tx => {
      await who(tx, bearer, "office.task:write", true);
      const thread = await load(tx, input.requestId);
      if (thread.phase !== "awaiting_decision" && thread.phase !== "decided") fail("E_WRONG_PHASE", 409);
      const plan = planFor(input, thread, limits);
      if (thread.phase === "decided") {
        const { unresolved, decidedBy, decidedAt, ...earlier } = thread.decision;
        if (!same(earlier, plan)) fail("E_DECISION_CONFLICT", 409);
        return withAuthority(tx, thread, { decision: structuredClone(thread.decision), version: thread.version, replayed: true });
      }
      await requireCurrent(tx, thread);
      if ((await tx.requestOpen(input.requestId)) !== true) fail("E_REQUEST_NOT_PENDING", 409);
      // N7's atomic dispatcher creates one task per workstream and cannot exceed
      // the task model execution cap. Refuse an undispatchable NEW v2 decision
      // while it can still be corrected. Historical decisions remain readable
      // and exactly replayable; never truncate or silently dispatch their prefix.
      if (thread.schema === AUTHORITY_SCHEMA && plan.workstreams.length > MEETING_EXECUTION_LIMIT)
        fail("E_MEETING_PLAN_LIMIT", 409);
      // The PG adapter supplies the exact task gate limit. Measure every future
      // creation envelope with its actual next decision version and ordinal;
      // the meeting's text/criterion limits alone do not bound JSON escaping
      // or the complete envelope. This guard is for NEW v2 decisions only.
      if (thread.schema === AUTHORITY_SCHEMA && executionMaxRequestLength !== null &&
          plan.workstreams.some((workstream, index) => serializedTaskRequestLength(meetingTaskWriteRequest({
            requestId: input.requestId, ordinal: index + 1, decisionVersion: thread.version + 1, workstream,
          })) > executionMaxRequestLength)) fail("E_REQUEST_TOO_LARGE", 413);
      const at = now();
      // Every seat's unresolved disagreements stay with the decision; none is dropped.
      const unresolved = MEETING_SEATS.map(seat => ({ seat, items: [...thread.contributions.revision[seat].content.unresolved] }));
      thread.decision = { ...plan, unresolved, decidedBy: "dot", decidedAt: at };
      thread.phase = "decided";
      await write(tx, thread, "dot", "decided", at);
      await requireCurrent(tx, thread);
      return { decision: structuredClone(thread.decision), version: thread.version, replayed: false, ...(thread.schema === AUTHORITY_SCHEMA ? { authorityStatus: "current" } : {}) };
    });
  }

  return Object.freeze({ scope, open, read, contribute, decide });
}
