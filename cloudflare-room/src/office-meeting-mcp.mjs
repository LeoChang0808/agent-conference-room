// N7-A2, default off: the four MCP meeting tools (contract: tri-agent/n7-protocol-contract.md, v2). office-mcp-gateway.mjs
// lists and calls them only with meetingTools: true; the connector edge does not serve them.
//
// Existing scopes only (office.task:read / office.task:write): no new grant or scope. Open and decide are listed only to
// Dot's seat. The arguments are shape-checked here (exact keys, the N7 core's shapes); core decides everything again in
// one transaction, including the seat, which is never an argument.

import { MEETING_LIMITS, MEETING_PHASES, MEETING_SEATS } from "./office-room-meeting-thread.mjs";

const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const uuid = value => typeof value === "string" && new RegExp(UUID_PATTERN).test(value);
const str = max => ({ type: "string", minLength: 1, maxLength: max });
const L = MEETING_LIMITS;

const acceptance = { type: "array", minItems: 1, maxItems: L.acceptanceItems, items: { type: "object", required: ["id", "check", "evidence"],
  additionalProperties: false, properties: { id: { type: "string", pattern: ID_PATTERN }, check: str(L.acceptanceText), evidence: str(L.acceptanceText) } } };
const workstream = { type: "object", required: ["id", "owner", "title", "acceptance", "verifier"], additionalProperties: false, properties: {
  id: { type: "string", pattern: ID_PATTERN }, owner: { enum: [...MEETING_SEATS] }, title: str(L.title), acceptance,
  verifier: { enum: [...MEETING_SEATS] }, delegate: { enum: ["codex"] } } };
const content = { oneOf: [
  { type: "object", required: ["text", "evidence", "uncertainty"], additionalProperties: false,
    properties: { text: str(L.text), evidence: str(L.evidence), uncertainty: str(L.uncertainty) } },
  { type: "object", required: ["reviews"], additionalProperties: false, properties: { reviews: { type: "array", minItems: 2, maxItems: 2,
    items: { type: "object", required: ["of", "text"], additionalProperties: false, properties: { of: { enum: [...MEETING_SEATS] }, text: str(L.review) } } } } },
  { type: "object", required: ["text", "unresolved"], additionalProperties: false,
    properties: { text: str(L.text), unresolved: { type: "array", maxItems: L.unresolvedItems, items: str(L.unresolved) } } },
] };

export const MEETING_TOOLS = Object.freeze([
  { name: "office_meeting_open", operation: "meetingOpen", scope: "office.task:write", dotOnly: true,
    description: "Open the three seats' meeting on one pending owner request (Dot only, as chair).",
    schema: { type: "object", required: ["requestId", "agenda"], additionalProperties: false,
      properties: { requestId: { type: "string", pattern: UUID_PATTERN }, agenda: str(L.agenda) } },
    check: value => exactKeys(value, ["requestId", "agenda"]) && uuid(value.requestId) && typeof value.agenda === "string" },
  { name: "office_meeting_read", operation: "meetingRead", scope: "office.task:read", dotOnly: false,
    description: "Read a meeting: completed phases in full; for the current phase only which seats have submitted.",
    schema: { type: "object", required: ["requestId"], additionalProperties: false, properties: { requestId: { type: "string", pattern: UUID_PATTERN } } },
    check: value => exactKeys(value, ["requestId"]) && uuid(value.requestId) },
  { name: "office_meeting_contribute", operation: "meetingContribute", scope: "office.task:write", dotOnly: false,
    description: "Submit your seat's contribution to the meeting's current phase (once per phase).",
    schema: { type: "object", required: ["requestId", "phase", "content"], additionalProperties: false,
      properties: { requestId: { type: "string", pattern: UUID_PATTERN }, phase: { enum: [...MEETING_PHASES] }, content } },
    check: value => exactKeys(value, ["requestId", "phase", "content"]) && uuid(value.requestId) && MEETING_PHASES.includes(value.phase) &&
      object(value.content) },
  { name: "office_meeting_decide", operation: "meetingDecide", scope: "office.task:write", dotOnly: true,
    description: "Record the meeting's decision (Dot only, after all three seats contributed to every phase).",
    schema: { type: "object", required: ["requestId", "summary", "evidence", "workstreams"], additionalProperties: false, properties: {
      requestId: { type: "string", pattern: UUID_PATTERN }, summary: str(L.summary),
      evidence: { type: "array", minItems: 3, maxItems: L.evidenceItems, items: { type: "object", required: ["seat", "phase"],
        additionalProperties: false, properties: { seat: { enum: [...MEETING_SEATS] }, phase: { enum: [...MEETING_PHASES] } } } },
      workstreams: { type: "array", minItems: 1, maxItems: L.workstreams, items: workstream } } },
    check: value => exactKeys(value, ["requestId", "summary", "evidence", "workstreams"]) && uuid(value.requestId) &&
      typeof value.summary === "string" && Array.isArray(value.evidence) && Array.isArray(value.workstreams) },
].map(tool => Object.freeze(tool)));

// N7-A3, default off: Dot's dispatch of a decided meeting's plan (office-room-meeting-dispatch.mjs, C4/C5). Listed only
// with meetingDispatchTool: true on the gateway. tasks must equal the plan core derives from the decision; no task ID,
// ordinal, seat, room or delegate is an argument.
const dispatchTask = { type: "object", required: ["workstreamId", "assignee", "verifier", "title", "acceptance"], additionalProperties: false,
  properties: { workstreamId: { type: "string", pattern: ID_PATTERN }, assignee: { enum: [...MEETING_SEATS] },
    verifier: { enum: [...MEETING_SEATS] }, title: str(L.title), acceptance } };
export const MEETING_DISPATCH_TOOL = Object.freeze({ name: "office_meeting_dispatch", operation: "meetingDispatch", scope: "office.task:write",
  dotOnly: true,
  description: "Create the owner request's tasks from its decided meeting (Dot only): one per workstream, in the decision's order, exactly as decided.",
  schema: { type: "object", required: ["requestId", "tasks"], additionalProperties: false, properties: {
    requestId: { type: "string", pattern: UUID_PATTERN }, tasks: { type: "array", minItems: 1, maxItems: 3, items: dispatchTask } } },
  check: value => exactKeys(value, ["requestId", "tasks"]) && uuid(value.requestId) && Array.isArray(value.tasks) && value.tasks.length >= 1 &&
    value.tasks.length <= 3 && value.tasks.every(task => exactKeys(task, ["workstreamId", "assignee", "verifier", "title", "acceptance"]) &&
      typeof task.workstreamId === "string" && MEETING_SEATS.includes(task.assignee) && MEETING_SEATS.includes(task.verifier) &&
      typeof task.title === "string" && Array.isArray(task.acceptance) &&
      task.acceptance.every(item => exactKeys(item, ["id", "check", "evidence"]))) });
