# N7-A — current contribution authority (source-only Test)

No runtime, N3 acceptance change, real provider, grants, endpoint or external
connection is introduced. Feature remains default OFF.

## Conservative authority contract

P1's real-seat operator advances the room's monotonic `seat-generation` on
every issue, revoke and reset. The committed external checkpoint must name that
same generation. Each seat's active credential has a monotonic epoch. In an
internal-only opt-in method of the real-seat gate, the acting bearer is
authenticated with the same current credential/grant checks as `inspect`; all
three active seats are checked against their credential, current active epoch,
write scope and live grant. An absent, revoked, expired or non-writing seat
projects a null epoch. The fence is checked before and after the snapshot.

A new v2 meeting stores only a non-secret pin:

```
authority: { generation: positive integer,
             epochs: { dot: positive integer, claude: positive integer, grok: positive integer } }
```

No bearer, digest, grantRef, credential ID, credential expiry or raw grant is
part of the meeting record or projected to any caller. The internal gate
projection is opt-in only; never add it to a route, tool, gateway or connector.
The public-facing authorized seat read/response exposes only
`authorityStatus: "current" | "stale" | "unbound"`.

The PostgreSQL adapter always requires the pin and holds the same N3 room lock
for all steps. The core requires a fully live snapshot when opening a meeting;
before and after each new contribution and decision the pin must exactly match
the current live snapshot. The adapter repeats that proof immediately before
returning from the transaction, along with the acting-seat reinspection. Any
failure rolls back. Thus a participant other than the actor can expire and
invalidate the transaction. A P1 operator change invalidates the whole thread
even if one seat was not a contributor yet: conservative by design.

The room store and P1 checkpoint are trusted; the pin is not a cryptographic
signature of text against an independently malicious database administrator.
As with existing P1 gates, time is judged at the final authority snapshot in
the locked transaction (not an eternal promise of validity after commit).
The operator's DB generation change serializes on the room lock, and a pending
or mismatched external checkpoint refuses every new operation. A later
operator change or expiry always invalidates the prior snapshot.

## Historical reads, replay and recovery

A v1 meeting has no authority pin; it is readable to a presently authorized
seat as `unbound`, with no retroactive proof. Existing v2 meetings read as
`stale` when the current snapshot differs or a required credential/grant is no
longer live. Neither may accept a new contribution or decision. An exact
replay may return a historical record with `replayed: true` and
`authorityStatus: "stale" | "unbound"`; a divergent replay remains a conflict.
No old record is rewritten, discarded or upgraded to manufacture current
consensus. A pure-core v1 mode exists only as an explicit opt-out for isolated
legacy contract tests; the PG adapter is always strict, and even that opt-out
does not bypass authority on v2 data.

Recovery for the initial Test is a **fresh explicit owner request** with a new
meeting thread after all three seats are valid. Retain the stale/unbound thread
as historical; do not silently close, assign or overwrite it. Owner-facing
status and an explicit same-request archival/restart workflow can follow, with
its own audited revision policy. Reissue/reset is never an automatic meeting
restart.

## Remaining dispatch gate

The immutable N7 decision still creates zero tasks. Future meeting-mode N3
dispatch must check the pinned request and room, the stored decided thread
validated with its expected request ID, and all-seat proof in the **same
room-locked transaction** as task creation. Read the pin from the durable
record, not a response or replay; compare it to a fresh authenticated internal
snapshot with `meetingAuthorityMatches(pin, snapshot)`, reject v1/stale,
recheck before commit, and enforce workstream/assignee/verifier/acceptance
matching with exact replay semantics. Never treat `authorityStatus` from
another call as a dispatch capability or cache it as authorization. The old
flag-off N3 path remains unchanged; a strict runtime must prevent direct N3
bypass when meeting mode is enabled. No actual provider, event wake or owner
transcript is claimed here.
