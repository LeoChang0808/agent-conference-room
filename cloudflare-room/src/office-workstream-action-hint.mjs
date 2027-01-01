// N8 design prototype, default off and not imported by any runtime. A hint is
// neither an authority nor a delivery receipt. The future caller must acquire
// all rows by exact room/recipient key in one authoritative committed snapshot;
// never build them from provider input, or substitute this for the live gate.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { projectTaskBoard } from "./office-account-task-board.mjs";

export const ACTION_HINT_TOPIC = "office.workstream.action.ready.v1";
const SCHEMA = "ai-office.workstream-action-hint.v1";
const SEATS = ["dot", "claude", "grok"];
const TENANT = /^tenant-[a-z0-9-]{1,48}$/;
const OFFICE = /^office-test-[a-z0-9-]{1,48}$/;
const ROOM = /^room-test-[a-z0-9-]{1,48}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX = /^[a-f0-9]{64}$/;
const TYPES = ["task.reported", "task.verified", "task.needs_work"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const positive = value => Number.isSafeInteger(value) && value > 0;
const safeId = value => typeof value === "string" && ID.test(value) &&
  !/^(?:aot_|aos_|grant[-_.]|seat-credential|whsec_|bearer[-_.])/i.test(value) &&
  !/^[0-9a-f]{64}$/i.test(value) && !/^[A-Za-z0-9_-]{43}$/.test(value);
const time = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const validBinding = value => exact(value, ["tenant", "environment", "officeId", "roomId"]) &&
  typeof value.tenant === "string" && TENANT.test(value.tenant) && value.environment === "test" &&
  typeof value.officeId === "string" && OFFICE.test(value.officeId) &&
  typeof value.roomId === "string" && ROOM.test(value.roomId);
const fail = () => { throw new Error("Invalid action hint source"); };
const need = value => { if (!value) fail(); };

// Matches the task model's canonical content hash (an integrity check, not a signature or authorization).
function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (object(value)) return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  return JSON.stringify(value);
}
const hash = text => createHash("sha256").update(text).digest("hex");

function scopedRow(row, binding, record) {
  need(exact(row, ["environment", "officeId", "roomId", "record", "value"]) &&
    row.environment === binding.environment && row.officeId === binding.officeId && row.roomId === binding.roomId &&
    typeof row.record === "string" && (record === undefined || row.record === record));
  return row.value;
}

function checkEvent(event) {
  need(exact(event, ["schema", "synthetic", "seq", "taskId", "attempt", "eventId", "version", "type", "actor", "committedAt", "payload"]) &&
    event.schema === "ai-office.event.v1" && event.synthetic === true &&
    positive(event.seq) && positive(event.attempt) && positive(event.version) && event.attempt <= event.version &&
    safeId(event.taskId) && safeId(event.eventId) && TYPES.includes(event.type) &&
    exact(event.actor, ["kind", "seat", "grantRef"]) && event.actor.kind === "agent" && SEATS.includes(event.actor.seat) &&
    typeof event.actor.grantRef === "string" &&
    new RegExp("^grant-seat-" + event.actor.seat + "-g[1-9][0-9]{0,15}$").test(event.actor.grantRef) &&
    time(event.committedAt));
}

// Use the existing strict v2 task and event payload codecs. Only a typed task
// and payload validation are needed here; no owner board or raw text is returned.
function validatedTask(binding, envelope, event) {
  const board = projectTaskBoard({ meetingTasks: true, scope: binding,
    taskRows: JSON.stringify([{ record: "task:" + event.taskId, envelope }]),
    eventRows: JSON.stringify([{ record: "event:" + event.seq, envelope: event }]) });
  const task = board.tasks[0];
  need(task?.meeting && envelope.value.schema === "ai-office.task.v2" && task.taskId === event.taskId &&
    task.version >= event.version && time(task.lastEventAt) && task.lastEventAt >= event.committedAt);
  return task;
}

function checkIdem(binding, row, event, afterState, afterAttempt) {
  const ref = "idem:" + event.taskId + ":" + event.attempt + ":" + event.eventId;
  const stored = scopedRow(row, binding, ref);
  need(exact(stored, ["contentHash", "result"]) && typeof stored.contentHash === "string" && HEX.test(stored.contentHash) &&
    exact(stored.result, ["event", "task"]) && isDeepStrictEqual(stored.result.event, event) &&
    exact(stored.result.task, ["taskId", "state", "attempt", "version"]));
  const expectedHash = hash(canonical({ principal: { kind: event.actor.kind, seat: event.actor.seat }, type: event.type, payload: event.payload }));
  need(stored.contentHash === expectedHash && isDeepStrictEqual(stored.result.task,
    { taskId: event.taskId, state: afterState, attempt: afterAttempt, version: event.version }));
}

function previousReport(binding, reportRow, envelope, task, event) {
  const reportId = event.payload.reportEventId;
  need(safeId(reportId));
  const stored = scopedRow(reportRow, binding, "idem:" + event.taskId + ":" + event.attempt + ":" + reportId);
  const report = stored?.result?.event;
  checkEvent(report);
  need(report.type === "task.reported" && report.taskId === event.taskId && report.attempt === event.attempt &&
    report.eventId === reportId && report.actor.seat === task.assignee && report.seq < event.seq &&
    report.version < event.version && report.committedAt <= event.committedAt);
  validatedTask(binding, envelope, report);
  checkIdem(binding, reportRow, report, "reported", report.attempt);
  // Model requires the exact acceptance checklist; never classify a corrupt report.
  const criteria = task.acceptance.map(c => c.id).sort();
  need(isDeepStrictEqual(report.payload.checklist.map(c => c.criterionId).sort(), criteria));
}

/**
 * Create one pure, server-bound projector. Input rows MUST be plain JSON from
 * one committed, room-keyed transaction: { inbox, event, task, idem, report }.
 * Each row carries exact environment/officeId/roomId/record/value; report is
 * null for task.reported and the referenced report's idem row for other types.
 * Null means disabled, corrupt, foreign, stale, unauthorized recipient
 * relationship, or not an actionable/current informational hint. No side effects.
 */
export function createWorkstreamActionHintProjector({ enabled = false, binding, recipient } = {}) {
  if (typeof enabled !== "boolean" || !validBinding(binding) || !SEATS.includes(recipient)) throw new TypeError("Explicit Test room and recipient required");
  const fixed = Object.freeze({ ...binding });
  return Object.freeze({
    project(source) {
      if (!enabled) return null;
      try {
        need(exact(source, ["inbox", "event", "task", "idem", "report"]));
        const event = scopedRow(source.event, fixed);
        checkEvent(event);
        need(source.event.record === "event:" + event.seq && event.actor.seat !== recipient);
        const envelope = scopedRow(source.task, fixed, "task:" + event.taskId);
        const task = validatedTask(fixed, envelope, event);
        const inbox = scopedRow(source.inbox, fixed);
        const prefix = "inbox:" + recipient + ":";
        const position = source.inbox.record.startsWith(prefix) ? source.inbox.record.slice(prefix.length) : "";
        need(/^[1-9][0-9]{0,15}$/.test(position) && positive(Number(position)) &&
          exact(inbox, ["eventRef", "seq", "requires"]) && exact(inbox.eventRef, ["taskId", "attempt", "eventId"]) &&
          inbox.seq === event.seq && inbox.eventRef.taskId === event.taskId &&
          inbox.eventRef.eventId === event.eventId && inbox.eventRef.attempt === event.attempt);
        const afterAttempt = event.type === "task.needs_work" ? event.attempt + 1 : event.attempt;
        const afterState = { "task.reported": "reported", "task.verified": "verified", "task.needs_work": "needs_work" }[event.type];
        // Classification is for current work only: a report already verified or
        // reworked, a verified task already closed, a rework already acknowledged,
        // or an older attempt cannot prompt any new action or information hint.
        need(positive(afterAttempt) && task.attempt === afterAttempt && task.state === afterState);
        checkIdem(fixed, source.idem, event, afterState, afterAttempt);

        let classification, requires;
        if (event.type === "task.reported") {
          need(source.report === null && event.actor.seat === task.assignee && task.reportEventId === event.eventId && task.verificationEventId === null);
          const criteria = task.acceptance.map(c => c.id).sort();
          need(isDeepStrictEqual(event.payload.checklist.map(c => c.criterionId).sort(), criteria));
          if (recipient === task.meeting.verifier) { classification = "verify_report"; requires = "verification"; }
          else if (recipient === "dot") { classification = "report_coordination"; requires = null; }
        } else {
          need(event.actor.seat === task.meeting.verifier && event.actor.seat !== task.assignee);
          previousReport(fixed, source.report, envelope, task, event);
          const checks = event.payload.checks;
          need(Array.isArray(checks) && isDeepStrictEqual(checks.map(c => c.criterionId).sort(), task.acceptance.map(c => c.id).sort()));
          if (event.type === "task.verified") {
            need(task.reportEventId === event.payload.reportEventId && task.verificationEventId === event.eventId && checks.every(c => c.result === "pass"));
            if (recipient === "dot") { classification = "close_coordination"; requires = null; }
            else if (recipient === task.assignee) { classification = "verification_information"; requires = null; }
          } else {
            need(task.reportEventId === null && task.verificationEventId === null && checks.some(c => c.result !== "pass"));
            if (recipient === task.assignee) { classification = "acknowledge_rework"; requires = "acknowledgement"; }
            else if (recipient === "dot") { classification = "rework_coordination"; requires = null; }
          }
        }
        need(classification && inbox.requires === requires);
        const idempotencyKey = hash(JSON.stringify([ACTION_HINT_TOPIC, fixed.tenant, fixed.environment, fixed.officeId, fixed.roomId,
          recipient, event.taskId, event.eventId, event.attempt]));
        return Object.freeze({ schema: SCHEMA, topic: ACTION_HINT_TOPIC, idempotencyKey, recipient, taskId: event.taskId,
          eventId: event.eventId, attempt: event.attempt, actionAttempt: afterAttempt, classification });
      } catch { return null; }
    },
  });
}
