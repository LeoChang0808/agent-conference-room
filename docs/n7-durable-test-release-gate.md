# Durable three-seat Test release gate

## Local grant status

The existing Test operator can run `node ops/seat-test-runtime/ops.mjs seat status`
with the existing local operator configuration and its explicitly selected
Test project. The read returns only the three seat names, grant state,
effective expiry and server read time. It compares the committed checkpoint
with the room generation under the operator lock. Inconsistent or quarantined
authority refuses the read. A valid grant can still be blocked by kill,
scope checks, or an unavailable transport. This command creates no grant and
does not expose the operator interface over HTTP or MCP.

## Owner view and native success

Keep the current owner endpoint and tenant binding. The Account database
policy deliberately cannot read active credential or grant records. To show
owner grant status, use a narrowly authorized Core-produced projection with
only `seat`, `grantState`, `expiresAt`, and `checkedAt`. Its authority version
must match a fresh committed Core checkpoint. Return unverified on a stale,
missing or mismatched projection. Review either a read-only stored projection
or a purpose-built internal reader before granting Account access. Never
grant Account access to raw credential records or the operator identity.

For durable MCP success, require a versioned, room-bound proof from the
reviewed transport and a fixed allowlist of completed business operations.
The existing Edge call path does not provide a trustworthy durable signal
to Account. Do not infer success from HTTP 200, a health check, tool discovery,
authentication alone, a task event, or an unauthenticated handoff. A Core
writer can store one last-success timestamp per seat once the provenance
protocol is reviewed. It should check the exact grant epoch in the same
transaction and use the server's time. Denied, expired, revoked, duplicate
and late operations must not move the timestamp forward incorrectly. Keep
historical timestamps separate from current authorization. Persist no
bearers, raw logs, provider IDs or request content. Test cross-room and
cross-tenant substitution, two racing completions, revocation during an
operation, and timeout or RPC error before wiring the owner panel.

## Sustainable Test configuration and next acceptance

Keep a dedicated Test room, fixed provider client registration, isolated
mTLS assets and the reviewed Edge/Relay pins. Keep each time window explicit
and run the supervisor independently of the conversation turn. Its lease and
the Core kill path must fail closed by the approved cutoff. Use the existing
owner-only pairing workflow for that window. The current OAuth route supports
authorization code only, so longer unattended use needs a separately
reviewed refresh or renewal design. Do not silently reuse a previous
session, extend a grant, skip pairing proof, or weaken certificate rotation.
Reusing the reviewed configuration can reduce setup work without reusing
expired credentials.

The minimum subsequent release gate is a synthetic test of the actual
owner HTTP path with a purpose-bound projection, then a separately approved
isolated Test with one room, three existing native clients and no manual
prompt during the idle-wake observation. Record dispatch, delivery receipt,
an observable Dot turn start, and its authenticated task read against one
correlation ID. A receipt or manually pulled inbox item alone does not prove
wake. Use only an already authorized delivery channel or record the wake
test as blocked. See [the three-seat runbook](n7-three-seat-live-test.md)
and [the owner read boundaries](n7-owner-seat-status-boundaries.md).
