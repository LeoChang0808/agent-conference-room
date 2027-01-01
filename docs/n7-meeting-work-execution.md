# N7-WORK — decision-linked execution tasks (source-only Test)

Default OFF, no runtime, N3 orchestration, actual Agent, route, UI, notification
transport, new credential, scope or external connection. Existing v1 task data
and flag-off behavior are unchanged.

## Trust boundary and creation

The existing v2 room task model/service and P1 real-seat Test gate take an
explicit server-only option `meetingTasks: true` for the linked lifecycle.
This option is not an environment/runtime activation or new authority scope.
A normal lifecycle gate with that option has **no new public operation**.
An additional internal-only `internalMeetingTaskCreate: true` on the P1 gate
exposes exactly `createMeetingTask(bearer, {requestId, ordinal}, roomTx)` to
the server orchestrator. Never add it to MCP tools, HTTP endpoints, transport
schemas or a client-facing dispatch. The supplied `roomTx` is an already-held,
scoped room-port transaction handle; the creation method never begins or
commits a transaction on its own and never uses a second store. The caller
must propagate any failure, roll back the whole owner-request decision and task
set together, and never commit a partial loop.

Use the existing N3 joined room transaction. Open the exact room port with
`meetingTaskRecords: true` and
`meetingRecordCheck: (value, partition, id) => readMeetingThread(value, partition, id) === value`.
The internal gate reuses P1's current Dot bearer/write-scope, grant and external
checkpoint fence on the supplied transaction. It obtains a fresh durable
decided-v2 meeting proof directly, checks the whole plan fits the existing
one-to-three task limit before any task write, and derives every field from its
workstream at that ordinal. No caller-controlled assignee, verifier, title,
acceptance, delegate, taskId or eventId. It checks credential content and
rechecks the same decision/authority after model writes, before returning.
Actual C2 orchestration must independently bind/lock the owner request and
check the complete plan before looping; after all matching tasks and the
owner decision are staged, call the final whole-plan authority proof before the
single commit. Reject a meeting plan with more than three workstreams
explicitly; never truncate, collapse, invent or disguise workstreams.

Stable task ID: `tr-<request UUID>-<ordinal 1..3>`; initial event `tr-created`,
attempt 1, expected version 0. An identical creation replay returns the
original event/ID without another write. A pre-existing legacy v1 task under
that ID conflicts; it is never overwritten or upgraded. Strict meeting mode
reserves only *new* ordinary creation in this exact namespace; historical
ordinary v1 reads and exact replays keep their original behavior. Existing
ordinary task.created still cannot take Dot or a meeting link.

## Persisted task and event contracts

A new linked `ai-office.task.v2` record uses the existing room envelope and
existing task/event/inbox/outbox/idempotency records, no parallel ledger:

- existing v1 task fields except `supersedes` (linked dependencies initially empty);
- `meeting: {requestId, workstreamId, ordinal, decisionVersion, verifier, delegate?}`
  from the durable meeting decision, immutable with assignment/title/acceptance;
- `verificationEventId`, null until independent verification of the current
  report, cleared with `reportEventId` on rework. Both exact event IDs and the
  current attempt must match for final close.

The existing task record is the authoritative execution state. Assignee is the
workstream owner, including Dot. Optional delegate is only `"codex"` under Dot;
it is immutable descriptive metadata, never a vote, seat, new credential or
actor. A Dot workstream with no delegate represents planning/coordination.
The normal trusted actor remains the authenticated Dot when submitting any
Codex implementation report. A delegate label cannot replace that actor.

The event envelope remains `ai-office.event.v1`; the linked task.created
payload adds the above `meeting` object to title, assignee, acceptance and empty
dependencies. Existing public P1 projections continue to omit internal grant
references. An owner read projection can opt into the checked raw codec with
`openSyntheticTaskRecord(stored, {...scope, meetingTaskRecords: true}, record)`
for a real-seat Test partition only. Owner/UI projection of these new fields
is a separate allowlist change. Without that opt-in, a v2 record fails closed.

## Lifecycle and independence

- Assignee alone acknowledges, starts, blocks/unblocks and reports. The
  authenticated designated verifier (different from the assignee) may read
  precisely that linked workstream's task and events. Other lead seats get no
  broadened read rights. Dot's existing chair visibility remains.
- Only the designated non-owner agent can verify or request rework for the
  exact current attempt and exact assignee report event. Verification checks
  must cover all accepted criteria and pass; rework requires at least one
  failed/unknown criterion with evidence and a reason. Neither the host label,
  an operator model context nor Dot coordinating its own task overrides that
  independent check.
- Rework increments the attempt, clears report and verification references,
  and requires the assignee to acknowledge again. Historical event replay is
  never a new verification of another attempt; stale writes cannot progress.
- Dot alone takes the separate final close after a stored independent verified
  event is proven to reference the current attempt's assignee report event.
  If Dot is the designated verifier of a Claude/Grok task, its verify and
  close are separate events, with independent owner/verifier seats. Event
  corrections are annotations, not replacement verification. A future
  explicit retract-after-verified workflow needs its own reviewed transition.
- Existing inbox/outbox receives linked assignment acknowledgement only for
  the assignee, report verification only for the designated verifier, rework
  acknowledgement for the assignee (including Dot), and informational
  updates where applicable. No synthetic self-notification or actual delivery.
  Dot-owned tasks are known to the leader who accepted the meeting plan.

The task model validates stored report and verifier event identity, actor,
attempt, report reference, coverage and pass before close; the room codec
also refuses malformed state/reference combinations or replacement of linked
assignment/decision metadata, and does not allow a legacy task to become v2
under the same ID. No new authoritative shadow task ledger exists.

## Remaining integration

C2 must implement actual owner-request mapping and strict meeting-mode N3
bypass prevention with full-plan atomicity. A2/B2 must independently wire
trusted gateway/edge and owner projection with these server-only defaults.
Actual external Agent communication, user-visible operation, notification
delivery and real Dot wake-up are not claimed by this package. The existing
N7 proof rejects stale/unbound meetings at creation; once a linked task was
legitimately dispatched, each actual execution/review actor must hold the
current P1 authority for that seat at the time of its transition, even if
credentials later rotate. No production activation.
