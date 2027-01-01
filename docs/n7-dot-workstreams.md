# N7-DOT — meeting workstreams and internal dispatch proof

Source only, Test default OFF; no runtime, transport, UI, task creation, new
credential, or N3 acceptance change. This supersedes only the single-Dot
workstream limitation described in the earlier N7 draft for new v2 meetings.

## Decision contract

- Dot is the chair and one of the three seats, not merely a dispatcher.
- A validated authority-bound v2 decision may include multiple separate
  Dot-owned workstreams within the existing overall six-workstream bound.
  A Dot workstream without `delegate` is planning/coordination or Dot's own
  work; a Dot workstream with `delegate: "codex"` is implementation under Dot.
  Codex is never a fourth seat, owner, verifier or independent vote.
- At least one workstream is still assigned to Claude or Grok. Each workstream
  has its own unique ID and acceptance conditions and an independent verifier
  different from its owner; Dot cannot verify Dot/Codex work. Only Dot may
  declare the explicit Codex delegate. All previous shape/credential/limit
  checks remain. The historical v1 codec still permits at most one Dot
  workstream, explicitly Codex-delegated, and does not adopt v2 rules.
- The meeting model does not widen N3's current execution-task cap or its
  allowed assignee/verification contract. A later dispatch adapter must
  reject an incompatible plan explicitly instead of dropping, collapsing,
  disguising or inventing workstreams. Representing Dot/Codex execution and
  independent verification in the actual task model is a separate package.

## Server-only proof interface

`readCurrentMeetingDecisionForDispatch({ scope, requestId, bearer, tx, expected? })`
is exported from `office-room-meeting-thread.mjs` for future N3 integration.
It performs reads only, and never opens its own database transaction or creates
tasks. It authenticates the acting Dot/write bearer, loads and validates the
exact request-keyed meeting in the server's scoped Test room, requires an
authority-bound decided v2 record, and checks the same acting bearer and
all-seat current pin again. The returned value is only
`{ requestId, version, decision }` with the durable plan, not the pin, raw
authority counters, grant reference, digest, token or separate capability.

Required caller adapter: a single already-held N3 joined room transaction, the
exact server-selected room, the joined port `get(record)` using
`meetingRecordCheck: (value, partition, id) => readMeetingThread(value, partition, id) === value`,
and the joined P1 gate's `inspect(bearer)` plus opt-in internal
`meetingAuthority(bearer)` as `tx.authority`. The latter must never be exposed
as a transport or connector operation.

Call it first before task creation, then within the same room lock immediately
before commit using `expected: firstResult`; exact equality is additional to
fresh authentication and pin matching, never a memoized authorization. The
actual caller must separately bind/lock the owner request, validate pending or
exact replay semantics, create only the exact matching workstreams atomically,
and block direct N3 execution assignment in meeting mode. The helper itself
cannot enforce caller use of the room lock or those task writes; it is an
internal interface, not an independently callable dispatch path.

Missing/wrong room or ID, non-Dot, missing/undecided meeting, legacy unbound
record, stale/revoked/expired authority, mismatched expected plan or corrupted
stored shape fail closed. A historical replay/view does not satisfy this
dispatch proof. No capability or record is manufactured from a stale or
unbound value; no execution state has been enabled.
