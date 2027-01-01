# Direct local Dot (Test only, source default off)

This alternate runtime permits the genuine coordinating Dot to use its own short-lived Test seat bearer over a
**dedicated local Unix socket**. It does not simulate a provider, register a fictitious OAuth callback/client,
or change the existing OAuth mode. It does not enable a credential or provider automatically.

Explicit mutually exclusive settings (in addition to existing enabled Edge and exact core link settings):
```env
CONNECTOR_EDGE_DOT_DIRECT=true
CONNECTOR_EDGE_DOT_DIRECT_SOCKET=/run/direct-dot/dot.sock
CONNECTOR_EDGE_TENANT=tenant-<dedicated-test>
CONNECTOR_EDGE_OFFICE_ID=office-test-<dedicated-test>
CONNECTOR_EDGE_ROOM_ID=room-test-<dedicated-test>
CONNECTOR_EDGE_TASK_TRIAGE=true
CONNECTOR_EDGE_MEETING=true
CONNECTOR_EDGE_MEETING_DISPATCH=true
```
Omit all CONNECTOR_EDGE_DOT_OAUTH/client/callback/pairing/code settings. Claude's existing separately configured
OAuth client is optional, if actually registered; Grok and a supported Claude static bearer otherwise remain unchanged.
Direct mode without a dedicated path, exact Test room or signed key match refuses before any listener.
Both sockets share the existing kill switch; the direct socket rejects every non-Dot seat; the relay socket accepts
only Claude/Grok and refuses a Dot bearer even if presented there. The gateway revalidates the authenticated seat on
every request, and core revalidates grants, room, scope, generation, phase and operation. No new scope or grant.

For deployment, mount a **new separate owner-0700 tmpfs Docker volume** at /run/direct-dot only in the network-none
edge container and a dedicated one-shot local Dot client container (read-only mount there). Never mount it into
relay/cloudflared/public Worker or a general-purpose container. Public edge socket volume remains separate and is
mounted read-only by relay. The two socket paths must be disjoint; startup validates ownership, mode, canonical
direct directory, and overlapping/identical directory identities; Docker operator must still verify distinct volumes
and exact mounts. The direct socket uses mode0600. No new host port/TCP route, network or public callback.
Local client independently receives the Dot bearer only from an owner600 file; never use argv/env or send the
credential through the public Worker. It calls POST /mcp via Unix HTTP, Host exact public-host value and local
x-forwarded-proto=https, content-type application/json, correct content-length, and standard MCP initialize,
notifications/initialized, tool calls with session/version headers. The client logs no Authorization or token;
close its MCP session and revoke the Test seat at end. This local transport does not create any additional wake path.
Core C7 events remain optional and available only to the appropriate Dot gateway if core explicitly enables them.

Offline review:
- node --test ops/connector-edge/direct-dot.test.mjs ops/connector-edge/dot.test.mjs ops/connector-edge/edge.test.mjs
- existing PG17 full-ingress fixture with ROOM_DIRECT_DOT=true, in a new isolated network-none test container.
  This exercises actual signed core, real PostgreSQL, distinct sockets, full three-seat meeting/dispatch/work/review,
  owner readback, restart and negative mTLS/remote Dot denial; credentials/providers remain fictional in the fixture.

## One-shot local Dot client

`ops/connector-edge/local-dot-client.mjs` is separate from the Edge image; mount this exact reviewed file read-only
into a disposable cached official Node container. It checks the actual socket and directory ownership/modes and
reads only an owner0600, single-link local bearer file. It accepts exactly one tools/list or tools/call JSON command
on stdin, initializes/acknowledges a session, calls once, then attempts DELETE/204 session cleanup. It never retries
an uncertain operation, never prints any bearer, and reports a failure's outcome as unknown when tool delivery
may have occurred. Every request has an absolute eight-second deadline and a bounded response. No TCP fallback.

Example after explicit real-seat grant, only from the authorized Dot runner (the shell variable includes **path only**):
```bash
printf '%s\n' '{"method":"tools/list"}' | docker run --rm -i --pull never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" --log-driver none \
  --mount "type=volume,source=<dedicated-direct-dot-volume>,target=/run/direct-dot,readonly" \
  --mount "type=bind,source=$DOT_BEARER_FILE,target=/run/dot-bearer,readonly" \
  --mount "type=bind,source=$PWD/ops/connector-edge/local-dot-client.mjs,target=/fixture/client.mjs,readonly" \
  -e DOT_DIRECT_HOST=<exact-approved-worker-host> \
  --entrypoint node node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 /fixture/client.mjs
```
For one scoped call, replace the stdin JSON with e.g. `{"method":"tools/call","name":"office_task_requests_pending","arguments":{}}`.
Only the authenticated local runner reads the bearer; do not mount the public origin, keys, pairing, DB or Docker socket.
Do not act on unknown outcomes by blindly retrying; read authoritative state using a new read-only call.
