# N7: shared meeting core — design (v1, draft)

Written by the N7 session. Source-only draft; nothing here is wired into the runtime, the database, a connector or the UI.
Base: the combined stack Leo tested — `0fc1bd6` + N3 series through `c7bb0c5` + M series through `76e938f` + N5 `7eac299`
(applied as patches: head `4d63ed6`, tree `b2058aaad053ef2ee9687bd4029003cdc92d01d0`).

## Why

Leo, 17:42: work is not assigned by Dot alone. The three seats (Dot, Claude Duet, Grok Bot) discuss first, decide and divide the
work together; Dot chairs, plans and coordinates, and may hand suitable implementation to Codex *under Dot* (Codex is not a fourth
seat). N3's triage lets Dot accept an owner request and create tasks in one step; that is an execution assignment with no recorded
discussion. This core records the shared discussion and the decision **before** any execution assignment.

## What it reuses from the legacy meeting (`core.mjs`, `office-room-meeting-service.mjs`)

| Legacy rule | Kept | Changed |
|---|---|---|
| Three phases: proposal → review → revision, then a decision | yes | the decision is Dot's (chair), not a human operator's |
| Each seat submits once per phase; the phase advances only when all three have | yes | — |
| A seat never sees any current-round answer, its own included (independence) | yes | — |
| Review critiques named seats' proposals | yes | must name exactly the two other seats |
| Revision keeps unresolved disagreements | yes | they are copied into the decision record by the core, never dropped |
| Peer material is untrusted data, not instructions | yes | — |
| Synthetic grants approved by an operator | **no** | authentication is the existing P1 real-seat gate (`inspect` of the bearer) judged inside the same room transaction |
| One meeting per room (`meeting-state`) | **no** | one thread per owner request, at most `maxThreads` per room |

## Model

A **meeting thread** is room-bound (environment `test`, one `office-test-*`/`room-test-*` room) and tied to one owner task
request (`requestId`, N1's UUID). Record names (storage-neutral; see "Storage"):

- `meeting-thread:<requestId>` — the thread.
- `meeting-thread-index` — the request IDs of this room's threads (at most `maxThreads`).

Thread phases: `proposal` → `review` → `revision` → `awaiting_decision` → `decided`. There is no other transition and no reopen.

### Operations (each one call, one room transaction)

All four take the caller's seat bearer. The core calls `inspect(bearer)` **inside** the transaction, so revocation, expiry,
epoch, grant and checkpoint are decided at the moment of the write (the P1 gate's rules, unchanged). The seat of every
contribution comes only from `inspect`, never from the input.

1. **open** (Dot only, scope `office.task:write`): `{ requestId, agenda }`. Needs the request to be pending in this room
   (`requestOpen(requestId)`, supplied by the adapter; see open question 2). Same agenda again: replayed; another agenda: conflict.
2. **read** (any of the three seats, `office.task:read`): the thread with the completed phases only; for the current phase, only
   which seats have submitted. After the decision: everything.
3. **contribute** (each seat, `office.task:write`): `{ requestId, phase, content }`, `phase` must be the thread's current phase.
   - proposal: `{ text, evidence, uncertainty }`
   - review: `{ reviews: [{ of, text }, { of, text }] }` — exactly the two other seats
   - revision: `{ text, unresolved: [..] }` (0 to 8 unresolved disagreements)
   Same content again: replayed; other content: `E_ALREADY_SUBMITTED`.
4. **decide** (Dot only, `office.task:write`, phase `awaiting_decision`):
   `{ requestId, summary, evidence: [{ seat, phase }, ...], workstreams: [...] }`.
   - **Evidence from all three seats**: the cited contributions must exist and include at least one of each seat.
   - **Workstreams** (1 to 6): `{ id, owner, title, acceptance: [{ id, check, evidence }], verifier, delegate? }`
     - `owner` is `claude`, `grok` or `dot`; at least one workstream belongs to Claude or Grok.
     - **Dot is not an unrestricted assignee**: at most one Dot workstream, and it must say `delegate: "codex"` (implementation
       by Codex under Dot). `delegate` is allowed on Dot's workstream only.
     - **Independent verification**: `verifier` is another seat than the owner; a Codex workstream is verified by Claude or
       Grok, never by Dot.
   - The core copies every seat's unresolved disagreements into the decision. The decision is immutable: same body again is
     replayed; another body is `E_DECISION_CONFLICT`.

The decision creates **no task, grant, seat or provider call**. Turning a decided plan into room tasks is a later package
(open question 1).

### Authenticity (no fabricated responses)

- The phase advances only when all three seats have submitted, each under its own bearer.
- Dot cannot submit for another seat (the seat is never an input field) and cannot decide before all three have contributed to
  all three phases.
- The core never writes text on a seat's behalf; every stored contribution records the seat and the core's clock.

### Limits (Test values, not production policy)

`maxThreads` 20 per room, agenda 2000, proposal/revision text 4000, evidence 2000, uncertainty 1000, review 2000, unresolved item
500 (8 items), summary 4000, workstream title 200, acceptance 1 to 8 items of 400, workstreams 1 to 6, log 200 entries.
Strings holding credential material (seat bearers, `Bearer …`, common API-key prefixes, private keys) are refused before
anything is stored.

### Failure behaviour

Any refusal throws a `MeetingError` with a fixed code and status; the adapter's transaction then rolls back, so nothing is
written. A stored thread that is not in the exact shape fails closed (`E_UNEXPECTED_STATE`, 500). Off unless `enabled === true`
(`E_FEATURE_DISABLED`, 403).

## Storage (the boundary for this draft)

The core is storage-neutral. It takes one function:

```js
runInRoom(work) // runs work({ get(record), put(record, value), inspect(bearer), requestOpen(requestId) }) in ONE room-locked transaction
```

The runtime adapter would build it exactly like N3's triage (`inRoomTransaction` + the P1 gate over the joined store). **Not in
this draft**, because it needs changes outside new files:

- `office-room-storage-port.mjs` allows only known record names: it needs `meeting-thread:<uuid>` and `meeting-thread-index`
  with their value checks.
- the PostgreSQL row-level policy for `seat_account` does not show these records to the owner (intended for now).
- `requestOpen` needs a reviewed read-only SQL function (like N3's list) so core can check the request in the same transaction.

## Open questions (for Leo / N6)

1. **Execution link**: should N3's accept be allowed only when a decided meeting thread exists for the request, with the tasks
   matching the decided workstreams (owner = assignee, Dot as creator)? This draft only records the decision.
2. **Request check**: is "the request is pending in this room" enough to open a thread, or must the owner see that a discussion
   started (a new request status)?
3. **Dot's workstream**: is "at most one, always delegated to Codex, verified by Claude or Grok" the right limit, or may Dot
   also hold a pure coordination workstream with no implementation?
4. **Codex evidence**: how does Codex's work arrive (through Dot's seat, as Dot's task events marked `delegate: codex`)? The
   verifier then checks it like any report. Needs N6's protocol.
5. **Owner visibility**: should the owner read the transcript, or only the decision summary and workstreams?
6. **Time limits**: should a phase expire if a seat never contributes (today it waits forever; Dot cannot skip a seat)?

## Files (this draft)

New only: `cloudflare-room/src/office-room-meeting-thread.mjs` (core) and `cloudflare-room/test/office-room-meeting-thread.test.mjs`
(unit tests with an in-memory transactional store, and the real P1 gate's `inspect` for revocation and expiry). No runtime, DB
migration, connector or UI change.
