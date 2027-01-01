# N7 meeting + dispatch wire contract (core link `/internal/meeting/v1`) — v3

Owner: N7-A3 session. Readers: A4 (connector-edge forwarding), Dot, C6. Base: `8df4268` (A2 included), plus A3.
Status: source-only, default off. If this changes, the
version line changes and the coordinator is told. It extends `n7-protocol-contract.md` v2 (unchanged parts not repeated).

## 1. Request (unchanged framing)

`POST /internal/meeting/v1` on core's existing private link socket. Signed exactly as the seat gate
(`x-office-service-key`, `-time`, `-nonce`, `-signature` over method, path, time, nonce, body), fixed `host`,
`content-type: application/json`, no other header. Same nonce cache, clock-skew window, body limit (16384 bytes on
the runtime socket), in-flight limit, off switch and kill switch (kill switch also withholds a finished answer).

Body, exact keys: `{ operation, bearer, seat, room: { environment: "test", officeId, roomId }, input }`.

| operation | seats | scope | input (exact keys) |
|---|---|---|---|
| `meetingOpen` | dot | office.task:write | `{ requestId, agenda }` |
| `meetingRead` | dot, claude, grok | office.task:read | `{ requestId }` |
| `meetingContribute` | dot, claude, grok | office.task:write | `{ requestId, phase, content }` |
| `meetingDecide` | dot | office.task:write | `{ requestId, summary, evidence, workstreams }` |
| **`meetingDispatch`** (new) | **dot** | office.task:write | **`{ requestId, tasks }`** |

`tasks` (1..3, N3's cap): `[{ workstreamId, assignee, verifier, title, acceptance: [{ id, check, evidence }] }]`, in the
decision's workstream order, equal to C6's `dispatchTasksOf(dispatchPlanFor(requestId, decision))`. No task ID, ordinal,
seat, room, delegate, authority or epoch field: core derives all of them from the decided meeting.

## 2. Core's order of checks (dispatch)

1. Room exact (`E_ROOM_MISMATCH` 403). 2. Dot only (`E_FORBIDDEN` 403). 3. Dispatch switched on in core
(`E_FEATURE_DISABLED` 403 otherwise; nothing opened). 4. Core's own seat gate: the bearer is Dot's, as declared
(`E_SEAT_MISMATCH` 403 / `E_UNAUTHENTICATED` 401). All before any transaction.
5. `createPgMeetingDispatch(...).dispatch(bearer, input)` (C4/C5, unchanged): one joined N3 room transaction re-inspects
Dot, compares `tasks` with the stored decided plan (`E_PLAN_MISMATCH` 409), binds the pending owner request with N3's
reviewed decide function, proves the current all-seat pin, creates each task through the gate's internal
`createMeetingTask` on the original room handle, proves again, and commits once; any error rolls back everything.
Exact replay answers `replayed: true` and writes nothing. Internal creation is never reachable any other way.

## 3. Answers (deep allowlist, both core and client)

`200 { "result": … }` only in these exact shapes; anything else (a pin, generation, epoch, counter, grant, digest, extra
field, wrong type) makes core answer 500 and the client report an unknown outcome (`E_OUTCOME_UNKNOWN` for a write,
`E_CORE_UNAVAILABLE` for a read).

- **view** (open, read): `{ requestId, agenda, chair: "dot", phase, version, contributions, submitted, decision,
  authorityStatus }` (+ `replayed` for open). `contributions`: completed phases only, `{ <phase>: { <seat>: { seat, at,
  content } } }`, content exactly proposal `{ text, evidence, uncertainty }` / review `{ reviews: [{ of, text }×2] }` /
  revision `{ text, unresolved: [string] }`. `decision`: null or `{ summary, evidence: [{ seat, phase }], workstreams:
  [{ id, owner, title, acceptance: [{ id, check, evidence }], verifier, delegate? ("codex") }], unresolved: [{ seat,
  items: [string] }], decidedBy: "dot", decidedAt }`.
- **contribute**: `{ phase, version, replayed, authorityStatus }`.
- **decide**: `{ decision, version, replayed, authorityStatus }`.
- **dispatch**: `{ status: "dispatched", requestId, tasks: [{ taskId, ordinal, workstreamId, assignee, verifier }],
  decidedAt, replayed }`. `taskId` is `tr-<requestId>-<ordinal>`, ordinals 1..n in order; `decidedAt` is N3's row time
  (milliseconds). No `authorityStatus` here.
- `authorityStatus` is `current | stale | unbound`: information only, never authorization.

Refusals: `200 { "refused": { code, status, [currentVersion] } }`, nothing written. Dispatch codes: `E_FEATURE_DISABLED`,
`E_FORBIDDEN`, `E_SEAT_MISMATCH`, `E_UNAUTHENTICATED`, `E_INVALID_REQUEST`, `E_MEETING_REQUIRED`, `E_PLAN_MISMATCH`,
`E_PLAN_TOO_LARGE`, `E_DECISION_CONFLICT`, `E_REQUEST_NOT_FOUND`, `E_MEETING_AUTHORITY_STALE`,
`E_MEETING_AUTHORITY_UNBOUND`, `E_MEETING_ONLY_CREATION`, `E_UNEXPECTED_STATE`, and the gate's fixed codes.

## 4. Switches (runtime)

- Core dispatch on only with all three exactly `"true"`: `AI_OFFICE_MEETING`, `AI_OFFICE_TASK_TRIAGE`,
  `AI_OFFICE_MEETING_DISPATCH`. `AI_OFFICE_MEETING_DISPATCH=true` without the other two refuses core's start.
  At boot core also requires N3's reviewed decide function in its exact shape and `seat_core`'s EXECUTE on it
  (`E_MEETING_DISPATCH_UNAVAILABLE`). No migration, no grant.
- Gateway lists `office_meeting_dispatch` (Dot only) only with the same three flags.
- Core with dispatch off answers `meetingDispatch` with `E_FEATURE_DISABLED` before any transaction.

## 5. Options (for A4 and Dot)

- Core: `createMeetingLinkHandler({ …, dispatch })`; `dispatch` is the object `createPgMeetingDispatch({ pool, ...room, now,
  gate, enabled: true })` returns, `{ scope, dispatch(bearer, input) }`, with `scope` equal to the handler's room.
  Runtime: `startCoreMeeting({ …, dispatch: true })`.
- Gateway: `createOfficeMcpGateway({ …, meetingDispatchTool: true })`, which needs `meetingTools: true`,
  `triageTools: true` and `gate.meetingDispatch` (from `meetingGateOperations`).

## 6. MCP tool (gateway; A4 should mirror on the edge)

`office_meeting_dispatch`, Dot only, scope `office.task:write`, arguments exactly `{ requestId, tasks }` as above.
Result: the dispatch answer as JSON text. A write the gateway cannot confirm is "Outcome unknown" (504); resend the same
call, and an exact replay answers `replayed: true`.
