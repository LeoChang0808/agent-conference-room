// Read-only projection of a room's synthetic tasks and events for the Account
// owner board. The caller has already authorized the live owner session for the
// fixed room in the same read-only statement. Every field below is copied by an
// explicit allowlist; grant references, inbox, ACK, audit, idempotency and
// cursor records never reach this module or its output. Text stays text.
import { openSyntheticTaskRecord } from "./office-room-storage-port.mjs";

export const TASK_BOARD_LIMITS = Object.freeze({ tasks: 20, events: 50 });
const TEXT_LIMIT = 4000;
const SEATS = ["dot", "grok", "claude"];
const LEADS = ["grok", "claude"];
const RECIPIENTS = ["operator", ...SEATS];
const RESULTS = ["pass", "fail", "unknown"];
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RECEIPT_ID = /^rcpt-[A-Za-z0-9][A-Za-z0-9._-]{0,122}$/;
// Observed handoffs are written by a host only; the reporting lead is payload data, never the actor.
const OBSERVED = ["handoff.observed", "handoff.accepted"];

const fail = () => { throw new Error("Task board data unavailable"); };
const check = condition => { if (!condition) fail(); };
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const id = value => { check(typeof value === "string" && ID.test(value)); return value; };
const text = value => { check(typeof value === "string" && value.trim() !== "" && value.length <= TEXT_LIMIT); return value; };
const oneOf = (...values) => value => { check(values.includes(value)); return value; };
const bool = value => { check(typeof value === "boolean"); return value; };
const positive = value => { check(Number.isSafeInteger(value) && value > 0); return value; };
const time = value => { check(typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value))); return value; };
const ref = shape({ attempt: positive, eventId: id });
const sha256 = value => { check(typeof value === "string" && /^[0-9a-f]{64}$/.test(value)); return value; };
const receiptId = value => { check(typeof value === "string" && RECEIPT_ID.test(value)); return value; };
const literal = expected => value => { check(value === expected); return value; };
function list(item, { min = 0, max = 50 } = {}) {
  return value => {
    check(Array.isArray(value) && value.length >= min && value.length <= max);
    return Array.from(value, item);
  };
}
/** Copy only the named fields; any other field makes the whole board unavailable. */
function shape(required, optional = {}) {
  return value => {
    check(isObject(value));
    const out = {};
    for (const key of Object.keys(value)) check(Object.hasOwn(required, key) || Object.hasOwn(optional, key));
    for (const [key, copy] of Object.entries(required)) { check(Object.hasOwn(value, key)); out[key] = copy(value[key]); }
    for (const [key, copy] of Object.entries(optional)) if (Object.hasOwn(value, key)) out[key] = copy(value[key]);
    return out;
  };
}
const label = { subAgentLabel: text }, note = { note: text };
const checks = list(shape({ criterionId: id, result: oneOf(...RESULTS), method: text }, note), { min: 1 });
const PAYLOADS = {
  "task.created": shape({ title: text, assignee: oneOf(...LEADS),
    acceptance: list(shape({ id, check: text, evidence: text }), { min: 1 }),
    dependsOn: list(shape({ taskId: id, needs: text })) }, { supersedes: id }),
  "task.acknowledged": shape({}, { ...note, ...label }),
  "task.started": shape({}, { ...note, ...label }),
  "task.blocked": shape({ reason: text, needs: text }, label),
  "task.unblocked": shape({}, { ...note, ...label }),
  "task.reported": shape({ checklist: list(shape({ criterionId: id, selfReported: oneOf(...RESULTS), inlineEvidence: text }), { min: 1 }),
    limitations: list(text) }, label),
  "task.verified": shape({ schema: oneOf("ai-office.verification.v1"), synthetic: oneOf(true), reportEventId: id, checks }),
  "task.needs_work": shape({ reason: text, reportEventId: id }, { checks }),
  "task.closed": shape({}, note),
  "task.cancelled": shape({ reason: text }),
  "question.asked": shape({ to: oneOf(...RECIPIENTS), text, blocking: bool }, label),
  "question.answered": shape({ question: ref, text }, label),
  "progress.posted": shape({ done: text, current: text, nextCheckpoint: text }, label),
  "handoff.proposed": shape({ done: text, remaining: text, output: text, risks: text, suggestedAssignee: oneOf(...LEADS) }, label),
  "next_step.set": shape({ action: text, owner: oneOf(...RECIPIENTS), trigger: text }, label),
  "event.corrected": shape({ corrects: ref, text }, label),
  "handoff.observed": shape({ schema: oneOf("ai-office.observed-handoff.v1"), receiptId,
    provenance: shape({ method: oneOf("operator_observed"), channel: oneOf("agent_app"), authenticated: literal(false),
      observer: oneOf("operator", "dot") }),
    reportedBy: oneOf(...LEADS), role: oneOf("delivery", "review"), reportedStatus: oneOf("completed", "pass", "fail", "blocked"),
    reportedAt: text, artifact: shape({ sha256, description: text }), summary: text, limitations: list(text) }),
  "handoff.accepted": shape({ schema: oneOf("ai-office.observed-acceptance.v1"), observation: ref, artifactSha256: sha256,
    decision: oneOf("accepted", "rejected"), checks }, note),
};
const STATES = ["assigned", "acknowledged", "in_progress", "blocked", "reported", "verified", "needs_work", "closed", "cancelled"];
// N7-WORK (docs/n7-meeting-work-execution.md), only when the caller opts in: a meeting-linked ai-office.task.v2 record and its
// task.created payload carry the immutable meeting link; the task also names the designated verifier's check.
const MEETING_REQUEST = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const meetingLink = shape({ requestId: value => { check(typeof value === "string" && MEETING_REQUEST.test(value)); return value; },
  workstreamId: id, ordinal: value => { check(Number.isSafeInteger(value) && value >= 1 && value <= 3); return value; },
  decisionVersion: positive, verifier: oneOf(...SEATS) }, { delegate: oneOf("codex") });
const linkedCreated = shape({ title: text, assignee: oneOf(...SEATS), acceptance: list(shape({ id, check: text, evidence: text }), { min: 1 }),
  dependsOn: list(() => fail(), { max: 0 }), meeting: meetingLink });
const taskView = shape({
  schema: oneOf("ai-office.task.v1"), synthetic: oneOf(true), taskId: id, attempt: positive, title: text,
  assignee: oneOf(...LEADS), acceptance: list(shape({ id, check: text, evidence: text }), { min: 1 }),
  dependsOn: list(shape({ taskId: id, needs: text })), reportEventId: value => value === null ? null : id(value),
  version: positive, lastEventAt: time, state: oneOf(...STATES),
}, { supersedes: id });
const linkedTaskView = shape({
  schema: oneOf("ai-office.task.v2"), synthetic: oneOf(true), taskId: id, attempt: positive, title: text,
  assignee: oneOf(...SEATS), acceptance: list(shape({ id, check: text, evidence: text }), { min: 1 }),
  dependsOn: list(() => fail(), { max: 0 }), reportEventId: value => value === null ? null : id(value),
  version: positive, lastEventAt: time, state: oneOf(...STATES), meeting: meetingLink,
  verificationEventId: value => value === null ? null : id(value),
});
// The actor's grant reference is read only to confirm the stored shape; it is dropped.
const actorView = value => {
  check(isObject(value) && Object.keys(value).length === 3 && typeof value.grantRef === "string" &&
    (value.kind === "operator" ? value.seat === null : value.kind === "agent" && SEATS.includes(value.seat)));
  return { kind: value.kind, seat: value.seat };
};

function rows(json, limit) {
  const parsed = JSON.parse(json);
  check(Array.isArray(parsed) && parsed.length <= limit + 1);
  return parsed;
}

/**
 * `taskRows` and `eventRows` are the JSON text the owner snapshot statement
 * aggregated (up to limit + 1 rows each, so truncation is visible).
 */
export function projectTaskBoard({ taskRows, eventRows, scope, meetingTasks = false }) {
  check(typeof meetingTasks === "boolean");
  // Meeting-linked records open only for a real-seat Test room with the explicit opt-in; otherwise they fail closed.
  const opened = meetingTasks ? { ...scope, meetingTaskRecords: true } : scope;
  const tasksIn = rows(taskRows, TASK_BOARD_LIMITS.tasks), eventsIn = rows(eventRows, TASK_BOARD_LIMITS.events);
  const tasks = tasksIn.slice(0, TASK_BOARD_LIMITS.tasks).map(row => {
    check(isObject(row) && typeof row.record === "string" && row.record.startsWith("task:"));
    const value = openSyntheticTaskRecord(row.envelope, opened, row.record);
    check(value !== undefined);
    const task = meetingTasks && value.schema === "ai-office.task.v2" ? linkedTaskView(value) : taskView(value);
    check("task:" + task.taskId === row.record);
    return task;
  });
  const events = eventsIn.slice(0, TASK_BOARD_LIMITS.events).map(row => {
    check(isObject(row) && typeof row.record === "string" && /^event:[1-9][0-9]{0,15}$/.test(row.record));
    // Event records carry no envelope; the statement selected them by this room's key columns.
    const value = row.envelope;
    check(isObject(value) && Object.hasOwn(PAYLOADS, value.type));
    const event = shape({ schema: oneOf("ai-office.event.v1"), synthetic: oneOf(true), seq: positive, taskId: id,
      attempt: positive, eventId: id, version: positive, type: oneOf(...Object.keys(PAYLOADS)),
      actor: actorView, committedAt: time,
      payload: meetingTasks && value.type === "task.created" && isObject(value.payload) && Object.hasOwn(value.payload, "meeting")
        ? linkedCreated : PAYLOADS[value.type] })(value);
    check("event:" + event.seq === row.record);
    if (OBSERVED.includes(event.type)) {
      const host = event.actor.kind === "operator" ? "operator" : event.actor.seat;
      check(host === "operator" || host === "dot");
      if (event.type === "handoff.observed") check(event.payload.provenance.observer === host && event.eventId === event.payload.receiptId);
    }
    const { schema, synthetic, ...shown } = event;
    return shown;
  });
  for (let i = 1; i < events.length; i++) check(events[i - 1].seq > events[i].seq);
  // References resolve only against the tasks selected above (this room, within
  // the 20-task cap). Anything else becomes a typed unknown marker: the raw ID and
  // its note are dropped, whether the target is in another room, damaged or cut.
  const known = new Set(tasks.map(task => task.taskId));
  const UNRESOLVED = Object.freeze({ kind: "unknown" });
  const dependency = ({ taskId, needs }) => known.has(taskId) ? { kind: "task", taskId, needs } : UNRESOLVED;
  const references = item => ({ ...item, dependsOn: item.dependsOn.map(dependency),
    ...(Object.hasOwn(item, "supersedes") ? { supersedes: known.has(item.supersedes) ? { kind: "task", taskId: item.supersedes } : UNRESOLVED } : {}) });
  return {
    synthetic: true,
    tasks: tasks.map(({ schema, synthetic, ...shown }) => references(shown)),
    events: events.map(event => event.type === "task.created" ? { ...event, payload: references(event.payload) } : event),
    truncated: { tasks: tasksIn.length > TASK_BOARD_LIMITS.tasks, events: eventsIn.length > TASK_BOARD_LIMITS.events },
  };
}

// This projection consumes only the already authorized owner board. A task
// actor and its commit time say nothing about transport or current authority.
export function summarizeOwnerSeatActivity({ tasks, events }, checkedAt, status) {
  const seats = Object.fromEntries(SEATS.map(seat => [seat, {
    grantState: status?.[seat]?.grantState ?? "unverified",
    ...(status?.[seat]?.grantCheckedAt ? { grantCheckedAt: status[seat].grantCheckedAt } : {}),
    lastNativeSuccessAt: status?.[seat]?.lastNativeSuccessAt ?? null,
    taskStates: [], lastTaskEvent: null,
  }]));
  const counts = new Map(SEATS.map(seat => [seat, new Map()]));
  const latest = new Map();
  for (const { assignee, state } of tasks) {
    const states = counts.get(assignee);
    if (states && STATES.includes(state)) states.set(state, (states.get(state) ?? 0) + 1);
  }
  for (const { actor, type, committedAt, seq } of events) {
    const seat = actor?.seat;
    if (actor?.kind !== "agent" || !counts.has(seat) || !Object.hasOwn(PAYLOADS, type) || OBSERVED.includes(type)) continue;
    const at = Date.parse(committedAt);
    if (!Number.isFinite(at) || at > checkedAt) continue;
    const previous = latest.get(seat);
    if (previous && (previous.at > at || (previous.at === at && previous.seq >= seq))) continue;
    latest.set(seat, { at, seq });
    seats[seat].lastTaskEvent = { type, committedAt: new Date(at).toISOString() };
  }
  for (const [seat, states] of counts) {
    seats[seat].taskStates = STATES.filter(state => states.has(state)).map(state => ({ state, count: states.get(state) }));
  }
  return { source: "committed-room-task-records", seats };
}
