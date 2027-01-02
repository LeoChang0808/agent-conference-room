# Owner seat status and idle wake verification

The owner board reads saved tasks and events from the server-bound Test room
after authenticating the owner session. Its database policy allows only room
task records, event records and the seat generation fence. Generation changes
do not identify which seat currently holds a grant or its expiry. The grant
oracle also requires the Core checkpoint, current credential and live grant.
Publishing per-seat grant status requires a separately reviewed Core-owned
projection or service. Account should retain its existing database role and
must never receive raw grant or credential records.

Task events provide committed history, including event time, actor and task
state. The board cannot identify which transport produced an event or confirm
an authenticated read, a no-op, or delivery of a response. An operator or
Codex action and an audit/log entry are also insufficient proof of native MCP
success. The board should show those missing fields as unverified and keep
committed task activity separate.

For a future write-through projection, record a success only after a
recognized native transport completes an authenticated operation successfully.
Require an explicit operation success signal. HTTP 200 alone can carry a
JSON-RPC error or tool error. Exclude health checks, probes, initialization
and unrecognized transports. Use server time and order concurrent updates
monotonically within the fixed room, seat and grant epoch. Store only the
minimum typed projection, with no bearer, account identifier, payload, raw
log or network data. A result arriving after revocation may remain part of
history only if it was already committed before revocation. It cannot restore
authorization. Return historical success, current authorization and task
state separately. Check tenant scoping, rollover, expiry, revocation, delayed
success, failure, disabled projection and non-owner responses before release.
A new durable writer or Account access to a new source requires review of
the trust boundary and permissions first.

## Idle wake acceptance

The three-seat Test established manual notification and authenticated pull.
An MCP notification, event ACK or accepted delivery proves only the specific
step observed. None proves that an idle Dot thread started.

A future separately approved Test can use one existing authorized delivery
path, one fictional task and a unique correlation ID. Start with Dot idle
and no manual prompt or polling. Record the committed task event, delivery
attempt, provider receipt if available, observable start of a new Dot turn,
and its authenticated readback of the exact task, each with a server time.
A dropped delivery or duplicate should not fabricate a turn or produce
duplicate task work. Record manual inbox readback separately if it is
needed. No new webhook or external channel is part of this design.
