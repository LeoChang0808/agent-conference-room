# N7 PostgreSQL meeting persistence (Test, default OFF)

This package is only a durable meeting adapter, not the first live collaboration implementation.
It reuses the N3 room-lock transaction and the P1 real-seat credential/epoch/checkpoint
judgement. New room-record envelopes are admitted only by a Test-room storage port with
the server-supplied meeting codec. Every new meeting write requires the same request to
still be pending in the exact Account-to-seat-room binding; historical reads/exact replay
are allowed. The caller is checked again at the end of the transaction to reject a bearer
that expires while waiting for a row lock. No provider keys, new scopes or user identity
are stored or returned.

An operator may explicitly call `migrateMeetingRequests({ pool })` after N1/N3 migration
in an isolated synthetic environment. The migration is idempotent and refuses an
unexpected function definition. It revokes PUBLIC EXECUTE, grants nobody access, and
does not run on import or startup. Any future runtime migration and narrowly scoped
core-role EXECUTE grant must receive separate review; Account owner-role should not
receive this grant or raw meeting records. The predicate returns only a boolean
and locks the bound request and binding rows through commit.

Remaining gates: the N7 meeting decision creates **zero execution tasks** and does not
modify N3's existing acceptance policy. The actual meeting runtime must require a
decided meeting for an owner request before execution assignment and atomically create
tasks that match every workstream (including owner, verifier, acceptance criteria and
independent verification) with stable IDs/replay. A flag-off N3 flow remains unchanged
and is not evidence of meeting-first dispatch. N7's current draft only permits one
Dot-owned delegated Codex workstream; support multiple separately verified workstreams
in the dispatch-contract follow-up, not by broadening authentication here.
No owner transcript, external seat connector, notification delivery, real model usage
or UI/runtime integration is included.

**Required security gate before enabling meeting-mode dispatch:** each individual mutation
authenticates its acting seat and rechecks it again within the transaction, but the
N7 v1 contribution record has only seat/time/content, not its reviewed credential epoch
or generation. Following a revocation/reissue of a previously contributing seat, Dot's
valid bearer alone cannot prove all three historical contributions still belong to the
current authority epoch. The decision/dispatch integration must fail closed when a
required contribution is stale, with a reviewed generation/epoch-binding and recovery
contract that stores no bearer, digest, grant reference or secret. This source-only
adapter does not claim that gate has been satisfied.
