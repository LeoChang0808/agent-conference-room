// N7-C2 draft, default off: turn one decided meeting of the three seats into the owner request's tasks, exactly once.
// Design: docs/n7-decision-linked-dispatch-plan-v2.md.
//
// With meeting mode on, this is the only way an owner request gets tasks: the request's meeting thread must be
// decided with a current all-seat authority pin (proved by the N7 helper, never by a response's
// authorityStatus), and Dot's tasks must equal the plan derived from the decision by one fixed rule. N3's decision
// row and every task commit in the caller's one room transaction, or nothing does. A replay returns the same task
// IDs and writes nothing, even after the meeting's authority has gone stale (history is kept; nothing new happens).
//
// Storage-neutral. Everything runs in one call of runInRoom(work). work(tx) runs inside the N3 room-locked joined
// transaction, which rolls back when work throws; tx gives:
//   get(record), inspect(bearer), authority(bearer)  the joined room adapter, as the N7 helper requires: get through the
//                             room port with meetingRecordCheck, inspect and the opt-in meetingAuthority of the P1 gate
//   decideRequest(input)      N3's reviewed decide function (binds and locks the pending owner request):
//                             { outcome: "decided" | "replayed" | "conflict" | "not_found", taskIds, decidedAt },
//                             input { requestId, planHash, taskIds }
//   createTask(bearer, task)  one task.created as Dot through the P1 gate (attempt 1, eventId tr-created,
//                             expectedVersion 0), task { taskId, payload }
// The proof is the N7 server-only helper readCurrentMeetingDecisionForDispatch({ scope, requestId, bearer, tx,
// expected? }) -> { requestId, version, decision }, called inside this transaction: it authenticates Dot's current
// write, validates the exact request-keyed decided v2 thread and a fresh all-seat pin, and creates nothing. It is called before any task is created and again before commit with expected: the first
// result, but only for a new dispatch: an exact replay is answered by N3's own replay, from the stored thread read as
// history (never as authority), and writes nothing. Nothing here opens a socket, reads a secret, changes a grant or calls a provider.
import { createHash } from "node:crypto";
import { readCurrentMeetingDecisionForDispatch, readMeetingThread } from "./office-room-meeting-thread.mjs";

export const DISPATCH_SEATS = Object.freeze(["dot", "claude", "grok"]);
const LEADS = Object.freeze(["claude", "grok"]);
/** N3's reviewed cap (function and table check): 1 to 3 tasks per request. Raising it needs a reviewed migration. */
export const DISPATCH_TASK_CAP = 3;
export const DISPATCH_LIMITS = Object.freeze({ workstreams: 6, title: 200, acceptanceItems: 8, acceptanceText: 400, summary: 4000 });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TEST_OFFICE = /^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$/;
const TEST_ROOM = /^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$/;
const VERIFY_PREFIX = "Verify: ";

export class DispatchError extends Error {
  constructor(code, status) { super(code); this.name = "DispatchError"; this.code = code; this.status = status; }
}
const fail = (code, status) => { throw new DispatchError(code, status); };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max && value.trim() === value &&
  value.isWellFormed() && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function plain(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return fail("E_INVALID_REQUEST", 400); }
}
const taskIdOf = (requestId, n) => `tr-${requestId}-${n}`;

/**
 * The decided plan, checked again here (fail closed): every workstream has a verifier that is another seat, never
 * Codex; Codex appears only as `delegate` on Dot's workstreams. Throws E_UNEXPECTED_STATE or E_PLAN_UNSUPPORTED.
 */
function checkedWorkstreams(decision) {
  const bad = () => fail("E_UNEXPECTED_STATE", 500);
  if (!object(decision) || decision.decidedBy !== "dot" || !Number.isSafeInteger(decision.decidedAt) || decision.decidedAt < 0 ||
    !Array.isArray(decision.evidence) || !DISPATCH_SEATS.every(seat => decision.evidence.some(item => item?.seat === seat)) ||
    !Array.isArray(decision.workstreams) || decision.workstreams.length < 1 || decision.workstreams.length > DISPATCH_LIMITS.workstreams) bad();
  const workstreams = decision.workstreams.map(item => {
    const keys = Object.hasOwn(item ?? {}, "delegate") ? ["id", "owner", "title", "acceptance", "verifier", "delegate"]
      : ["id", "owner", "title", "acceptance", "verifier"];
    if (!exact(item, keys) || typeof item.id !== "string" || !ID.test(item.id) || !DISPATCH_SEATS.includes(item.owner) ||
      !DISPATCH_SEATS.includes(item.verifier) || item.verifier === item.owner || !text(item.title, DISPATCH_LIMITS.title) ||
      !Array.isArray(item.acceptance) || item.acceptance.length < 1 || item.acceptance.length > DISPATCH_LIMITS.acceptanceItems ||
      !item.acceptance.every(check => exact(check, ["id", "check", "evidence"]) && typeof check.id === "string" && ID.test(check.id) &&
        text(check.check, DISPATCH_LIMITS.acceptanceText) && text(check.evidence, DISPATCH_LIMITS.acceptanceText)) ||
      new Set(item.acceptance.map(check => check.id)).size !== item.acceptance.length ||
      (Object.hasOwn(item, "delegate") && (item.delegate !== "codex" || item.owner !== "dot"))) bad();
    return item;
  });
  if (new Set(workstreams.map(item => item.id)).size !== workstreams.length || !workstreams.some(item => LEADS.includes(item.owner))) bad();
  // Until the reviewed task-model contract for Dot-owned execution and a designated verifier exists, a Dot workstream
  // is refused, not represented another way; so is Dot verifying a lead, which would make Dot's final acceptance the
  // artifact's verification too.
  if (workstreams.some(item => item.owner === "dot" || item.verifier === "dot")) fail("E_PLAN_UNSUPPORTED", 409);
  return workstreams;
}

/**
 * The tasks a decision dispatches, in a fixed order, so the same decision always gives the same task IDs
 * (tr-<requestId>-1..n): for each workstream in the decision's order (owner Claude or Grok, verifier the other lead),
 * an execution task for the owner, then a verification task for the verifier. Throws E_PLAN_TOO_LARGE above N3's cap,
 * and the checks of checkedWorkstreams.
 */
export function dispatchPlanFor(requestId, decision) {
  if (typeof requestId !== "string" || !UUID.test(requestId)) fail("E_INVALID_REQUEST", 400);
  const entries = [];
  for (const item of checkedWorkstreams(plain(decision))) {
    const acceptance = item.acceptance.map(({ id, check, evidence }) => ({ id, check, evidence }));
    entries.push({ role: "execution", workstreamId: item.id, assignee: item.owner, title: item.title, acceptance });
    entries.push({ role: "verification", workstreamId: item.id, assignee: item.verifier, title: VERIFY_PREFIX + item.title, acceptance });
  }
  if (entries.length > DISPATCH_TASK_CAP) fail("E_PLAN_TOO_LARGE", 409);
  return entries.map((entry, i) => ({ taskId: taskIdOf(requestId, i + 1), ...entry }));
}

/** What Dot sends for these tasks (N3's accept shape): [{ assignee, title, acceptance }], in order. */
export const dispatchTasksOf = plan => plan.map(({ assignee, title, acceptance }) => ({ assignee, title, acceptance }));

/** Binds N3's decision row to this one decision: request, thread version, decision time and the whole plan. */
export function dispatchPlanHash(requestId, version, decision, plan) {
  return createHash("sha256").update(JSON.stringify({ schema: "ai-office.meeting-dispatch.v1", requestId,
    threadVersion: version, decidedAt: decision.decidedAt, plan })).digest("hex");
}

/** Dot's input: { requestId, tasks }, where tasks must equal dispatchTasksOf(dispatchPlanFor(...)). */
function dispatchInput(value) {
  const input = plain(value);
  if (!exact(input, ["requestId", "tasks"]) || typeof input.requestId !== "string" || !UUID.test(input.requestId) ||
    !Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > DISPATCH_TASK_CAP) fail("E_INVALID_REQUEST", 400);
  return input;
}

/** The helper's answer, exactly { requestId, version, decision }, for this request. */
function helperResult(value, requestId) {
  if (!exact(value, ["requestId", "version", "decision"]) || value.requestId !== requestId || !Number.isSafeInteger(value.version) ||
    value.version < 1 || !object(value.decision)) fail("E_UNEXPECTED_STATE", 500);
  return plain(value);
}

/** One room's dispatch. Off unless enabled is exactly true. */
export function createMeetingDispatch({ runInRoom, environment, officeId, roomId, enabled = false, faults } = {}) {
  if (typeof runInRoom !== "function" || environment !== "test" || typeof officeId !== "string" ||
    !TEST_OFFICE.test(officeId) || typeof roomId !== "string" || !TEST_ROOM.test(roomId)) {
    throw new TypeError("An explicit real-seat Test room and its transaction are required");
  }
  const scope = Object.freeze({ environment, officeId, roomId });
  async function dot(tx, bearer) {
    const seen = await tx.inspect(bearer);
    if (seen?.seat !== "dot" || !Array.isArray(seen.scopes) || !seen.scopes.includes("office.task:write")) fail("E_FORBIDDEN", 403);
  }
  /** History only (never authority): the stored decided thread, to answer an exact replay of a dispatch. */
  async function history(tx, requestId) {
    const stored = await tx.get("meeting-thread:" + requestId);
    if (stored === undefined) fail("E_MEETING_REQUIRED", 409);
    let thread;
    try { thread = readMeetingThread(plain(stored), scope, requestId); } catch { fail("E_UNEXPECTED_STATE", 500); }
    if (thread.phase !== "decided") fail("E_MEETING_REQUIRED", 409);
    return { requestId, version: thread.version, decision: thread.decision };
  }

  return Object.freeze({
    scope,
    /**
     * Dispatch the decided plan. { status: "dispatched", requestId, tasks: [{ taskId, role, workstreamId, assignee }],
     * decidedAt, replayed }. Errors: E_FORBIDDEN 403, E_INVALID_REQUEST 400, E_MEETING_REQUIRED 409, E_PLAN_MISMATCH 409,
     * E_PLAN_TOO_LARGE 409, E_PLAN_UNSUPPORTED 409, E_DECISION_CONFLICT 409, E_REQUEST_NOT_FOUND 404,
     * E_UNEXPECTED_STATE 500; the helper's and the gate's errors pass through. Any error rolls everything back.
     */
    async dispatch(bearer, value) {
      if (enabled !== true) fail("E_FEATURE_DISABLED", 403);
      const input = dispatchInput(value);
      const { requestId } = input;
      return runInRoom(async tx => {
        await dot(tx, bearer);
        const answer = (plan, decidedAt, replayed) => ({ status: "dispatched", requestId,
          tasks: plan.map(({ taskId, role, workstreamId, assignee }) => ({ taskId, role, workstreamId, assignee })), decidedAt, replayed });
        // The plan from the stored decided thread (history only, no authority), compared with Dot's tasks.
        const stored = await history(tx, requestId);
        const plan = dispatchPlanFor(requestId, stored.decision);
        if (!same(input.tasks, dispatchTasksOf(plan))) fail("E_PLAN_MISMATCH", 409);
        const planHash = dispatchPlanHash(requestId, stored.version, stored.decision, plan);
        const taskIds = plan.map(entry => entry.taskId);
        // N3's reviewed function binds and locks the pending owner request: an exact replay answers from the stored
        // row (history is kept even if the pin has gone stale since) and writes nothing; anything else conflicts.
        const outcome = await tx.decideRequest({ requestId, planHash, taskIds });
        if (outcome?.outcome === "not_found") fail("E_REQUEST_NOT_FOUND", 404);
        if (outcome?.outcome === "conflict") fail("E_DECISION_CONFLICT", 409);
        if (outcome?.outcome !== "decided" && outcome?.outcome !== "replayed") fail("E_UNEXPECTED_STATE", 500);
        if (!same(outcome.taskIds, taskIds)) fail("E_UNEXPECTED_STATE", 500);
        if (outcome.outcome === "replayed") {
          await dot(tx, bearer);
          return answer(plan, outcome.decidedAt, true);
        }
        // A new dispatch: the helper proves, inside this transaction, the current decided v2 thread and a fresh
        // all-seat pin before any task is created; its decision must be the one the plan came from.
        const first = helperResult(await readCurrentMeetingDecisionForDispatch({ scope, requestId, bearer, tx }), requestId);
        if (first.version !== stored.version || !same(first.decision, stored.decision)) fail("E_UNEXPECTED_STATE", 500);
        for (const [i, entry] of plan.entries()) {
          await tx.createTask(bearer, { taskId: entry.taskId, payload: { title: entry.title, assignee: entry.assignee,
            acceptance: entry.acceptance, dependsOn: [] } });
          await faults?.afterTask?.(i + 1);
        }
        // Before commit, under the same lock: the same decision and a still-current pin, or everything rolls back.
        const again = helperResult(await readCurrentMeetingDecisionForDispatch({ scope, requestId, bearer, tx, expected: first }), requestId);
        if (!same(again, first)) fail("E_UNEXPECTED_STATE", 500);
        await dot(tx, bearer);
        return answer(plan, outcome.decidedAt, false);
      });
    },
  });
}
