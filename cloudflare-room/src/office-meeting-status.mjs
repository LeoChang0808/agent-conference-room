// Task B2 (N7): the owner's read-only status of one meeting thread, pure and default off; nothing imports it at runtime.
//
// The owner status is a narrow projection of what is committed in the thread, for display only:
//   { requestId, agenda, phase, version, submitted, authorityStatus, decision }
//   - submitted: the seats that have a stored contribution in the current round (empty after the rounds); no content;
//   - authorityStatus: "current" | "stale" | "unbound", exactly as the core judged it for this read
//     (docs/n7-meeting-authority.md), or "unconfirmed" when the reader could not ask the core's live authority. It is
//     a label, never a permission: nothing may act on it;
//   - decision: null, or Dot's stored decision (summary, evidence, workstreams, unresolved, decidedBy, decidedAt).
// It never holds a contribution's text (the discussion), the log, the authority pin (generation, epochs), a bearer,
// a digest, a grant or any seat credential detail.
//
// Workstreams are accepted in both committed shapes (docs/n7-dot-workstreams.md): v1 (at most one Dot-owned workstream,
// delegated to Codex) and v2 (several Dot-owned workstreams; one without a delegate is Dot's own work or coordination).
// Always: at least one Claude- or Grok-owned workstream, unique IDs, a verifier other than the owner, and only Dot
// delegating, only to Codex. The view checks only what a display needs; the core's own rules decide what is stored.

export const MEETING_SEATS = Object.freeze(["dot", "claude", "grok"]);
export const MEETING_ROUNDS = Object.freeze(["proposal", "review", "revision"]);
export const MEETING_STATES = Object.freeze([...MEETING_ROUNDS, "awaiting_decision", "decided"]);
export const AUTHORITY_STATUSES = Object.freeze(["current", "stale", "unbound"]);
// What the owner may be shown: the core's three, plus "unconfirmed" when the reader could not ask the core (B3).
export const OWNER_AUTHORITY_STATUSES = Object.freeze([...AUTHORITY_STATUSES, "unconfirmed"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LIMITS = Object.freeze({ agenda: 2000, summary: 4000, title: 200, text: 400, items: 8, unresolved: 500, workstreams: 6, evidence: 9 });

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max && value.isWellFormed() &&
  !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value);
const list = (value, min, max, each) => Array.isArray(value) && value.length >= min && value.length <= max && value.every(each);
const time = value => Number.isSafeInteger(value) && value > 0;

function checkWorkstream(item) {
  const keys = Object.hasOwn(item ?? {}, "delegate") ? ["id", "owner", "title", "acceptance", "verifier", "delegate"]
    : ["id", "owner", "title", "acceptance", "verifier"];
  return exact(item, keys) && typeof item.id === "string" && ID.test(item.id) && text(item.title, LIMITS.title) &&
    MEETING_SEATS.includes(item.owner) && MEETING_SEATS.includes(item.verifier) && item.verifier !== item.owner &&
    list(item.acceptance, 1, LIMITS.items, c => exact(c, ["id", "check", "evidence"]) && typeof c.id === "string" && ID.test(c.id) &&
      text(c.check, LIMITS.text) && text(c.evidence, LIMITS.text)) &&
    new Set(item.acceptance.map(c => c.id)).size === item.acceptance.length &&
    // Only Dot delegates, and only to Codex; a Dot-owned workstream without a delegate is coordination only.
    (!Object.hasOwn(item, "delegate") || item.owner === "dot" && item.delegate === "codex");
}

/** Dot's stored decision, checked for display; null for anything else. */
export function checkMeetingDecision(d) {
  if (!exact(d, ["summary", "evidence", "workstreams", "unresolved", "decidedBy", "decidedAt"]) || !text(d.summary, LIMITS.summary) ||
    d.decidedBy !== "dot" || !time(d.decidedAt)) return null;
  if (!list(d.evidence, 3, LIMITS.evidence, e => exact(e, ["seat", "phase"]) && MEETING_SEATS.includes(e.seat) && MEETING_ROUNDS.includes(e.phase)) ||
    !MEETING_SEATS.every(seat => d.evidence.some(e => e.seat === seat))) return null;
  if (!list(d.workstreams, 1, LIMITS.workstreams, checkWorkstream) || new Set(d.workstreams.map(w => w.id)).size !== d.workstreams.length ||
    !d.workstreams.some(w => w.owner !== "dot")) return null;
  if (!Array.isArray(d.unresolved) || d.unresolved.length !== 3 || !d.unresolved.every((entry, index) =>
    exact(entry, ["seat", "items"]) && entry.seat === MEETING_SEATS[index] && list(entry.items, 0, LIMITS.items, i => text(i, LIMITS.unresolved)))) return null;
  return d;
}

/** The owner status, checked in full; null for anything else. */
export function checkOwnerMeetingStatus(value) {
  if (!exact(value, ["requestId", "agenda", "phase", "version", "submitted", "authorityStatus", "decision"]) ||
    typeof value.requestId !== "string" || !UUID.test(value.requestId) || !text(value.agenda, LIMITS.agenda) ||
    !MEETING_STATES.includes(value.phase) || !Number.isSafeInteger(value.version) || value.version < 1 ||
    !OWNER_AUTHORITY_STATUSES.includes(value.authorityStatus) || !Array.isArray(value.submitted)) return null;
  const round = MEETING_ROUNDS.includes(value.phase);
  if (!value.submitted.every(seat => MEETING_SEATS.includes(seat)) || new Set(value.submitted).size !== value.submitted.length ||
    (round ? value.submitted.length >= 3 : value.submitted.length !== 0)) return null;
  // Submitted seats are listed in seat order, so the same state always reads the same.
  if (value.submitted.join() !== MEETING_SEATS.filter(seat => value.submitted.includes(seat)).join()) return null;
  if ((value.phase === "decided") !== (value.decision !== null)) return null;
  if (value.decision !== null && checkMeetingDecision(value.decision) === null) return null;
  return value;
}

/**
 * Server side: the owner status from a seat read of the thread as the core returns it (view + authorityStatus), or
 * null. Completed rounds' contributions are dropped, and only the seat names of the current round are kept.
 */
export function ownerMeetingStatus(view) {
  if (!exact(view, ["requestId", "agenda", "chair", "phase", "version", "contributions", "submitted", "decision", "authorityStatus"]) ||
    view.chair !== "dot" || !object(view.contributions) || !AUTHORITY_STATUSES.includes(view.authorityStatus)) return null;
  const status = {
    requestId: view.requestId, agenda: view.agenda, phase: view.phase, version: view.version,
    submitted: Array.isArray(view.submitted) ? MEETING_SEATS.filter(seat => view.submitted.includes(seat)) : null,
    authorityStatus: view.authorityStatus, decision: view.decision === null ? null : structuredClone(view.decision),
  };
  if (Array.isArray(view.submitted) && status.submitted.length !== view.submitted.length) return null;
  return checkOwnerMeetingStatus(status) === null ? null : Object.freeze(status);
}

/**
 * B3, for a reader that cannot ask the core's live authority (the reviewed plan in docs/n7-owner-meeting-status-source.md):
 * the owner status from an allowlisted projection of the stored thread,
 *   { schema: "ai-office.meeting-thread.v1" | "ai-office.meeting-thread.v2", agenda, phase, version, submitted, decision }.
 * A v1 thread has no authority pin, so it is "unbound" whatever the seats' state (the core reads it the same way);
 * a v2 thread's freshness needs the core's live all-seat check, so here it is only "unconfirmed", never current or
 * stale. Returns the status, or null for anything else.
 */
export function ownerStatusFromStoredProjection(row, requestId) {
  if (!exact(row, ["schema", "agenda", "phase", "version", "submitted", "decision"]) ||
    !["ai-office.meeting-thread.v1", "ai-office.meeting-thread.v2"].includes(row.schema)) return null;
  const status = { requestId, agenda: row.agenda, phase: row.phase, version: row.version, submitted: row.submitted,
    authorityStatus: row.schema === "ai-office.meeting-thread.v1" ? "unbound" : "unconfirmed",
    decision: row.decision === null ? null : structuredClone(row.decision) };
  return checkOwnerMeetingStatus(status) === null ? null : Object.freeze(status);
}
