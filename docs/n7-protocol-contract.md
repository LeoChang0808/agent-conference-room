# N7 meeting protocol contract (gateway / core link) — v2

Owner: N7-A session. Base: `80035a1` (strict v2 authority `090c0a1`/`c448501`, Dot workstreams and dispatch proof
`85afe38`, N7-WORK `3ac4c30`, strict creation `80035a1`; N7 core, PG adapter, P1 gate and storage used unchanged).
Readers: B (owner-visible read-only meeting view), C (N3 decision-linked dispatch), Dot.
Status: **source-only, default off.** Runtime wiring exists behind `AI_OFFICE_MEETING=true` (section 7); nothing is
enabled by default. v2 replaces v1: the seat check moved before the transaction, every answer carries
`authorityStatus`, and v2 allows several Dot workstreams. If this file changes, the version line changes and the
coordinator is told.

## 1. Layers

```
seat's MCP client ──(MCP tools)──> MCP gateway ──(signed link on core's existing private socket, /internal/meeting/v1)──> core
                                   office-mcp-gateway.mjs (meetingTools: true)       office-meeting-link.mjs (handler)
                                   office-meeting-link-client.mjs                    └─> createPgRoomMeetingThreads (strict,
                                                                                          N7 core + PG adapter, unchanged)
```

Every rule below is enforced in core. The gateway checks only shape and keeps no meeting state. The connector edge does
not serve meeting tools.

## 2. MCP tools (existing scopes only, no new grant or scope)

| Tool | Seats | Scope | Arguments (exact keys) | Result (JSON text) |
|---|---|---|---|---|
| `office_meeting_open` | Dot only | `office.task:write` | `requestId` (UUID), `agenda` | the view, plus `replayed`, `authorityStatus` |
| `office_meeting_read` | dot, claude, grok | `office.task:read` | `requestId` | the view, plus `authorityStatus` |
| `office_meeting_contribute` | dot, claude, grok | `office.task:write` | `requestId`, `phase`, `content` | `{ phase, version, replayed, authorityStatus }` |
| `office_meeting_decide` | Dot only | `office.task:write` | `requestId`, `summary`, `evidence`, `workstreams` | `{ decision, version, replayed, authorityStatus }` |

- No tool takes a seat, room, tenant, grant, session, bearer, authority or epoch argument.
- `content` by phase: proposal `{ text, evidence, uncertainty }`; review `{ reviews: [{ of, text }, { of, text }] }` for
  the two other seats; revision `{ text, unresolved: [0..8 strings] }`.
- `evidence`: 3 to 9 `{ seat, phase }` items, at least one from each seat.
- `workstreams`: 1 to 6 `{ id, owner, title, acceptance: [{ id, check, evidence }], verifier, delegate? }`. Core's v2
  rules: at least one owned by Claude or Grok; the verifier is never the owner; Dot may own several, each either
  coordination only (no `delegate`) or `delegate: "codex"`; only Dot's may name Codex. A v1 record keeps its old
  rule (one Dot workstream, Codex-delegated). Codex is never a seat, owner or verifier.
- Tool errors carry only `{ code, status }` (and `currentVersion` when core gives one). An unknown write outcome is the
  gateway's 504 "Outcome unknown".

## 3. Core link request (`POST /internal/meeting/v1`)

- **Signing:** the seat gate's signed form (`office-core-service-identity.mjs`): `x-office-service-key`, `-time`,
  `-nonce`, `-signature` over method, path, time, nonce and body; fixed `host`; `content-type: application/json`; no
  other header. Key: the gateway's existing link key.
- **Replay and bounds:** bounded nonce cache, clock-skew window, body and in-flight limits. Off unless enabled; the kill
  switch holds, also over a finished answer.

Body (exact keys): `{ operation, bearer, seat, room: { environment: "test", officeId, roomId }, input }`.

### Exact enforcement, in this order

1. **Room:** must equal core's room exactly, else `E_ROOM_MISMATCH` (403). No transaction.
2. **Chair:** `meetingOpen` and `meetingDecide` need `seat: "dot"`, else `E_FORBIDDEN` (403). No transaction.
3. **Seat:** core's own real-seat gate `inspect(bearer)` must give the declared seat, else `E_SEAT_MISMATCH` (403); a
   dead bearer is `E_UNAUTHENTICATED` (401). No meeting transaction. A bearer belongs to one seat for life, so this
   cannot change later.
4. **Authority, inside the one room-locked meeting transaction (Dot's strict adapter, unchanged):** the acting seat is
   inspected again (credential, grant, epoch, checkpoint); a new meeting pins `{ generation, epochs }` of all three
   live seats; every new contribution and the decision need the pin to equal the live snapshot before and after the
   write and again before commit. Otherwise `E_MEETING_AUTHORITY_STALE` (409) or, for a v1 record,
   `E_MEETING_AUTHORITY_UNBOUND` (409), and nothing is written. One revoked, reissued or expired seat makes the whole
   unfinished meeting stale, even for a valid Dot.
5. **Phase, replay, plan:** the N7 core's rules (`E_WRONG_PHASE`, `E_ALREADY_SUBMITTED`, `E_DECISION_CONFLICT`,
   `E_REQUEST_NOT_PENDING`, `E_PLAN`, …). An exact resend replays with `replayed: true`, also on a stale or unbound
   record (historical, marked as such).

### Response

- `200 { "result": … }`, in the exact shape of section 2 (`projectMeetingResult`). `authorityStatus` is required and is
  `current`, `stale` or `unbound`, passed through as core computed it. Any other field (a pin, generation, epoch or
  counter) makes core answer 500 instead, and the client reports an unknown outcome.
- `200 { "refused": { "code", "status", ["currentVersion"] } }`: refused; nothing was written.
- Fixed transport refusals: 400, 401, 404, 405, 413, 415, 500 (answer shape), 503 (off, kill switch, busy), 504
  (deadline; outcome unknown, resend the same request).

**`authorityStatus` is information, never authorization.** No caller may cache it or treat it as a dispatch
capability. Dispatch uses only Dot's server-side `readCurrentMeetingDecisionForDispatch` inside the N3 transaction
(C2); that helper is never exposed on this link or as a tool.

## 4. What a seat may see

```json
{ "requestId", "agenda", "chair": "dot", "phase": "proposal|review|revision|awaiting_decision|decided", "version",
  "contributions": { "<each completed phase>": { "<seat>": { "seat", "at", "content" } } },
  "submitted": ["<seats that have submitted in the current phase>"],
  "decision": null | { "summary", "evidence", "workstreams", "unresolved": [{ "seat", "items" }], "decidedBy": "dot", "decidedAt" },
  "authorityStatus": "current | stale | unbound" }
```

No seat sees a contribution of the current phase, its own included. No presence, typing or inferred consensus.

## 5. Error codes

- Transport: `E_ROOM_MISMATCH`, `E_SEAT_MISMATCH`, `E_FORBIDDEN`, `E_FEATURE_DISABLED`.
- N7 core: `E_INVALID_REQUEST`, `E_CREDENTIAL_CONTENT`, `E_UNKNOWN_REQUEST`, `E_UNKNOWN_MEETING`, `E_MEETING_EXISTS`,
  `E_WRONG_PHASE`, `E_ALREADY_SUBMITTED`, `E_REQUEST_NOT_PENDING`, `E_EVIDENCE`, `E_PLAN`, `E_DECISION_CONFLICT`,
  `E_MEETING_LIMIT`, `E_MEETING_AUTHORITY_STALE`, `E_MEETING_AUTHORITY_UNBOUND`, `E_UNEXPECTED_STATE`.
- P1 gate: `E_UNAUTHENTICATED` and its other fixed codes.

## 6. Storage boundary

The handler takes `threads` (open, read, contribute, decide) and `inspect`. The runtime passes Dot's
`createPgRoomMeetingThreads` (always strict) and the same room's real-seat gate `inspect`. This package adds no
record, migration, SQL or grant.

## 7. Runtime wiring (`ops/seat-test-runtime/meeting.mjs`)

- `AI_OFFICE_MEETING=true` exactly, on core and gateway (`compose.meeting.json`). Anything else: off, no change.
- Core refuses to start (`E_MEETING_UNAVAILABLE`) unless Dot's reviewed function `meeting_request_is_pending` is in its
  exact shape and `seat_core` may execute it. The runtime runs no migration and grants nothing: the operator's
  separately reviewed migration and grant come first.
- With N3 triage also on, core's triage becomes decline-only (`meetingTriage`): Dot may still list and decline an owner
  request with a reason, and any accept is refused in core (`E_MEETING_REQUIRED`, 409) before its transaction, on the
  gateway and the edge link alike, because N3's accept would bypass the meeting until C2's dispatch exists.
- Core's lifecycle gate (every seat's task operations on the link socket) gets `meetingTasks: true` and
  `meetingOnlyCreation: true` (`MEETING_LIFECYCLE_GATE`): linked v2 tasks work, and no fresh ordinary `task.created`
  is accepted with any ID; exact historical replays keep working. `internalMeetingTaskCreate` is never set on it;
  `MEETING_DISPATCH_GATE` is exported for the server-side dispatcher (C4) inside its joined N3 transaction only, and
  this runtime does not build it yet.
- Path: added to core's existing private link socket; every other path goes to the existing handler unchanged. No new
  socket, port, route, volume or key. Not on the edge link.

## 8. Not in this package

No task creation or dispatch (C2), no owner view (B2), no storage or migration, no P1 gate or N7 core change, no edge
link or connector edge change, no new scopes or grants.
