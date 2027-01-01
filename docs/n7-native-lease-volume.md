# Linux-native renewable lease storage (Test-only candidate)
Docker Desktop's host directory bind can expose ENOENT during host atomic rename
even when both generations are valid. Avoid the bind entirely for live leases:
native local named volume, Linux writer and connector reader. No fallback to
host mirror, no additional egress. This candidate is default-off, not deployed.

## Launch assembly and trust boundaries
Use `nativeLeaseVolumePlan({label,user,writerImage,sessionSha})` to assemble
one exact uniquely labelled local tmpfs volume (2 MiB, owner UID/GID, mode0700),
one network-none nonroot read-only-root zero-capability writer (only volume RW),
and connector RO volume mount. The immutable reviewed writer image must use
`["node","/registration/ops/connector-registration-preflight/lease-volume-writer.mjs"]`
as its entrypoint and include reviewed lease controller/reader closure. Build
offline from pinned base, verify exact source/image and start no external service.
Keep writer separate from holder, relay, connector and their credentials.
Do not mount actual Edge socket, token, mTLS, Docker socket or source into writer.

Create all components stopped where possible. Existing trusted launcher obtains
fresh six authoritative observations, pins immutable endpoint set and guard,
writes its initial owner-only bootstrap session and initial lease once locally.
Do not mutate these bootstrap files during operation. Create writer and connector
stopped, with the exact same scope identity and scoped unique volume. Connector
binds only its existing resolv.conf and token files RO plus native volume RO.
Install exact guard in holder before connector start; no additional DNS or egress.

Spawn host `lease-volume-host.mjs` only with `AI_OFFICE_VOLUME_PRODUCER=true`,
exact plan path, evidence directory and approved inventory digest. Parent
seals owner600 watchdog plan when known producer PID is available (bounded
2s file wait). Plan adds `volume:{writerId,writerImage,name}`; all existing
scope checks and PID/start stamps preserved. Writer is attached through
stdin/stdout. No shell parsing or provider credentials passed. It exclusively
claims the empty volume, validates bootstrap, creates immutable session and
initial lease, and returns controlled hash/sequence/expiry ACK after fsync.
Host adapter verifies actual Linux bytes through exact readback before reporting
`writer-ready`. Start watchdog only after that marker; wait existing
ready/start/armed sequence before connector. Never create/reuse a second writer.

The authoritative host producer remains responsible for immutable DNS proof,
inventory, original 2h maximum and earlier expiry. Its store uses the exact
writer, no host mutable lease mirror. Writer validates every next lease against
same trusted session/controller and previous hash, atomically replaces Linux
file, fsyncs directory, and returns only ACK. Independent watchdog reads actual
Linux snapshots (not host mirrors) and verifies scope and liveness. Any
mismatch, expiration, writer exit, readback/producer/parent death closes scope.
Cleanup verifies and removes only exact labelled connector, relay, writer,
holder, network and this unique lease volume; no existing data volumes touched.
Cloud control-plane disable/revoke remains a separately approved operator task.

## Local synthetic verification
`node --test ops/connector-registration-preflight/lease-volume.test.mjs`
(on Linux network-none runner). Actual Docker integration only in isolated
test namespace with cached pinned images:
`AI_OFFICE_VOLUME_INTERNAL_FIXTURE=true node ops/connector-registration-preflight/lease-volume-docker-fixture.mjs`.
Fixture uses an inert child in place of the official binary, no real credentials,
no external DNS or public network, and destroys only its unique resources.
