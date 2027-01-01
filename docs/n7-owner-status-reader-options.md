# N7 owner meeting status: reader options (B4, design only)

Status: comparison for review. Nothing here is migrated, granted, keyed, wired or turned on. Until one option is
approved and landed, the owner page shows no meeting status, and anything it might show about authority stays
`unknown` / `unconfirmed`.

Context: B3 (patch `meeting-status-b3-on-80035a1-a901c95.patch`, not yet integrated) adds the owner page, the route
`GET /api/task-requests/<requestId>/meeting` and the reader contract `meetingStatus.read({ requestId })`. The route asks
the reader only after the owner's own list (N1's reviewed function, with session, owner, office and room checks) has
shown the request, and passes the request ID alone. B3 stopped because every source needs new authority. This note
compares the sources.

## What any option may show, and how honestly

| Shown | Source of truth | Who can prove it |
|---|---|---|
| Phase, version, agenda, seats that submitted in the current round | the stored thread (`meeting-thread:<id>`) | anything that may read that record |
| Dot's decision and workstreams | the stored thread | the same |
| Linked tasks, state, the designated verifier's check | `task:` / `event:` records (v2 links) | already readable by the owner board; no new grant (B3, `meetingTasks`) |
| `unbound` | the thread is v1 (no authority pin) | anything that reads the thread's schema |
| `stale` (some cases) | the pin's `generation` is lower than the room's current `seat-generation` | anything that reads both (see below) |
| `stale` (the rest) and `current` | the core's live all-seat check: every active credential and grant live, epochs equal, external checkpoint matching (`docs/n7-meeting-authority.md`) | only code that runs P1's gate inside the room lock |

Why generation alone can prove some staleness: P1's operator advances `seat-generation` on every issue, revoke and reset,
and never lowers it (`advance()` is `expected + 1`; `resetAll()` moves past both the stored and the checkpoint value).
A v2 pin records the generation at open time. If the stored generation is now higher, the pin can never match a live
snapshot again, so the thread is stale for good. If the generations are equal, the thread may still be stale (a
credential or grant expired, which does not advance the generation, or the checkpoint is pending), so it is only
`unconfirmed`. This holds only while the room store and P1 checkpoint are trusted, as the authority note already assumes.

No option below makes the owner's label an authorization: dispatch still needs Dot's fresh proof in the room transaction.

## Option A: a narrow Account-side SQL function (recommended first)

A reviewed SECURITY DEFINER function, operator-owned, `search_path` pinned, PUBLIC `EXECUTE` revoked, migrated by an
explicit operator step (the same pattern as N1, N3 and `meeting_request_is_pending`):

```sql
account_synthetic.read_owner_meeting_status(p_environment text, p_account_office_id text,
  p_office_id text, p_room_id text, p_request_id text) RETURNS text
```

- Refuses (NULL) unless the request row exists for this Account office, real-seat office and room, joined to its
  `account_test_seat_rooms` binding (the owner's session was checked by the list call just before).
- Reads the one record `meeting-thread:<requestId>` in that room and the room's `seat-generation` record.
- Returns only `{ schema, agenda, phase, version, submitted, decision, generationAdvanced }`: `submitted` is the seat keys
  of the current round, `generationAdvanced` is a boolean (pin generation lower than stored generation, v2 only). Never the
  contributions' text, the log, the pin itself, the generation number, scope columns or any other record.
- The Account reader maps it with B3's `ownerStatusFromStoredProjection`, extended once: v1 → `unbound`;
  v2 with `generationAdvanced` → `stale`; v2 otherwise → `unconfirmed`.

**Authorization needed (the boundary):** one new function by migration, and `EXECUTE` on it for `seat_account` through
`ACCOUNT_FUNCTIONS` in `ops/seat-test-runtime/db-roles.mjs`, so the effective-privilege check covers it. No RLS change, no
new role, key, socket or route beyond B3's, no core, P1 gate or task model change. Dot's storage note says Account
should not get raw meeting records: this returns a projection, but it is still a new Account path to meeting data, so it
needs Dot's and Leo's explicit yes.

**Risks:** the function runs as its owner and bypasses RLS, so the SQL must build the projection field by field and refuse
anything unexpected (unknown schema, wrong types, extra phases); the projection logic then exists in SQL and in the JS
codec, and can drift when the thread schema changes (the function should refuse any schema it does not know, and its
shape check should fail closed, as N1's and N3's do). Showing `stale` reveals to the owner that some seat credential
changed, which the owner may see anyway.

**Honest output:** phase, submitted seats, agenda, decision, workstreams; `unbound`, `stale` (generation advanced) or
`unconfirmed`. Never `current`.

**Tests (with the migration):** on a throwaway PostgreSQL as `seat_account`: own request returns its projection; another
owner's request, another Account office, another real-seat room, an unbound room, a bad UUID and a request with no thread
return nothing useful; v1 → `unbound`; v2 after an issue, revoke or reset → `stale`; v2 with unchanged generation (also after
a credential expires) → `unconfirmed`; output never holds contribution text, log, `authority`, `generation`, `epochs`,
digests or grant references; `seat_account` still cannot select `meeting-thread:` or `seat-credential:` records directly;
the function's shape check fails closed on any change; the role migration's effective-privilege check lists exactly the
new `EXECUTE`.

## Option B: an Account-to-core private link

A third Unix socket on core, in the pattern of the edge link (package M): its own memory volume, group and HMAC key bound
to the tenant and room, a fixed Host, a one-path allowlist (`/internal/owner-meeting-status/v1`), nonce cache, skew window
and in-flight bound. Core reads the thread with its own codec and returns the same owner projection.

- **Without a P1 change:** core could compare generations as in A, so the output is the same as A. The extra link buys
  nothing for honesty.
- **With a P1 change:** a bearer-free, internal-only all-seat snapshot in the real-seat gate (today's `meetingAuthority`
  needs an acting seat's bearer, and the owner must never act as a seat). Then core can return `current` / `stale` /
  `unbound`, true at the moment of the read.

**Authorization needed:** a new credential (the link key), new socket and volume in compose, a new core route, and (for
`current`) a change to the P1 gate, which is Dot's. The core would trust any holder of the Account link key to ask about
any request in the room; owner binding stays on the Account side, as in B3.

**Risks:** the largest new surface of the three: a new key to provision, rotate and keep apart from the gateway and edge
keys, and a P1 method that must never reach a tool, transport or connector. Also `current` is only true at read time;
the page must say so.

**Tests:** the edge-link suite's pattern (key binding, wrong key, replay, stale time, other Host, other path, socket
ownership, kill switch), plus the P1 snapshot's own tests (expired, revoked, reissued, reset, pending checkpoint, never
exposed as a tool), plus A's projection cases.

## Option C: a core-written owner projection record

The N7 adapter would write `meeting-owner-status:<requestId>` (allowlisted fields) at every meeting write, and
`seat_account`'s RLS policy would add that record kind.

**Authorization needed:** an RLS policy change (the F policy and its deparse check), and a change to the N7 core or its
storage adapter, both Dot's. **Risks:** a second, derived copy of meeting state (close to the parallel ledger Leo ruled
out), which can disagree with the thread; authority computed at write time turns silently stale, so it could only ever be
shown as `unconfirmed`. **Not recommended.**

## Option D: Dot reports the status as a seat

Dot reads the thread with its own bearer and posts a summary as a task event or message. **Rejected:** it is a seat's
claim, not committed state, and it has a seat act for the owner.

## Option E: no source (today)

The owner page shows no meeting status; with B3's `meetingTasks` option (no grant) the owner board still shows linked
tasks, their state and the designated verifier's check once dispatch exists. Zero new authority.

## Recommendation and the stop

1. Keep E until a decision. Nothing in B3 or here is turned on.
2. If Leo and Dot approve, A is the smallest step: one reviewed function and one `EXECUTE` grant, no key, no RLS or core
   change, and it can honestly show `unbound`, some `stale`, and `unconfirmed`.
3. Only if a live `current` is needed: B with a bearer-free P1 snapshot, as its own reviewed package.

B4 stops here. Approval of A would be: the function body and its shape check reviewed, the `ACCOUNT_FUNCTIONS` entry
reviewed, and an explicit yes to give `seat_account` that `EXECUTE`. Until then the status stays `unknown` /
`unconfirmed`.

## Integration review amendment (B5)

B3 was integrated default-OFF; this review does not authorize any grant or activation.
Option A is the preferred prototype only if the same database function verifies the current
session, current owner, and exact environment / Account office / real-seat office / room /
request binding atomically with the read. The preceding Account list is not sufficient on its
own; the illustrative function signature above must be revised to accommodate this binding.
No session digest may cross to an unrelated service. Only the minimal validated projection may
leave the function; never return raw authority or credential records. The live role grant,
function migration, and runtime switch remain separate decisions after independent fixture QA.
