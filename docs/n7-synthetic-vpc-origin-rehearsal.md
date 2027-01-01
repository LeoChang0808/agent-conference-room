# N7 next boundary: a disposable synthetic HTTPS origin (no cloud action)

This is a transport-only canary for a later, separately authorized, actual VPC Service test. It does not exercise real MCP,
OAuth, seats, databases, account credentials, a public route, or provider triggers. The existing one-shot registration
runtime, endpoint policy, DNS resolver, Worker and mandatory-mTLS HTTPS relay stay unchanged. The synthetic origin
opens **only** an owner-only Unix socket; its sole successful request is one exact POST /mcp with a freshly chosen 32-hex
marker and no authorization/cookie. It returns that marker once, never executes a tool, rejects duplicates, and has no
persistent state. Default OFF. A positive result proves transport only.

## Rehearsal (offline)

From this worktree, using cached official image/verified relay image and the host's existing OpenSSL:

```sh
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
AI_OFFICE_RUN_VPC_REHEARSAL=true bash ops/connector-ingress-canary/rehearsal.sh
```

The exact current Worker handler invokes an emulated single VPC binding implemented as a verified Node HTTPS request
to 127.0.0.1:8443; the existing relay requires the separate synthetic client CA and verifies TLS 1.3. It forwards to the
actual Unix fixture. This is a disposable `--network none --read-only --cap-drop ALL --security-opt no-new-privileges`
container, no ports, no external traffic. The script generates only fictional one-day PKI and destroys it. It does not prove
Cloudflare VPC Service compatibility, Cloudflare's Host/SNI behavior, or real authorization. The relay source closure
is unchanged from the tested mandatory-mTLS image sha256:a729d5cda83c38b586dac55cb09b96b4edd220ac9830faeb016a53e18ebfc0b3.

## Separate future live test: concrete minimum and gates (not executed)

1. Root confirms explicit permission for one disposable VPC Service and one route-less Worker invocation in personal Test.
   Confirm Workers VPC binding supports private CA/client certificate and loopback target; no general VPC Network,
   public hostname, public workers.dev/custom route, preview URL, old production binding, or account data. The Worker must
   be `workers_dev=false`, `preview_urls=false`; no route. A deploy alone is not a test. Obtain an approved route-less
   invocation mechanism (if unavailable, stop rather than enabling a public endpoint). Keep INGRESS_OAUTH absent.
2. Fresh independently reviewed DNS snapshot, exact deny inventory and all four manifest SHA pins; new dedicated
   holder/one-shot NET_ADMIN installer, verify exact nft kernel readback and installer exited before dependents.
   Already reviewed policy permits precisely local UDP53/TCP8443. Do not add another network or relax egress.
3. Prepare disposable CA material (new server CA, separately new client CA, server SAN exactly the Worker fetch Host/SNI,
   serverAuth and clientAuth), fresh 32-hex marker, and unique owner-only socket/control/TLS directories. Never use real
   seat grants. For real separate containers, use **new** Docker-managed socket storage shared only by origin and relay,
   owner uid matching those processes, mode0700 and socket0600; do not assume Mac host Unix sockets work through a bind.
   Origin member network none, relay joins holder namespace with no capabilities, read-only root and no ports; start
   `AI_OFFICE_SYNTHETIC_ORIGIN=true SYNTHETIC_ORIGIN_MARKER=<marker>` with only the fixed script and socket directory;
   relay uses existing mandatory mTLS config, 127.0.0.1:8443, exact public-host/SNI, Unix socket and control run sentinel.
   Test direct internal no-client rejection and valid synthetic client before external step, never contact host/LAN.
   Match owner UID for key/CA binds without chmod broadening. The existing registration runtime remains unchanged:
   QUIC/IPv4 only, no ingress rules, no origin config in argv; VPC Service supplies routing.
4. Explicitly review new VPC Service: one fixed 127.0.0.1:8443, HTTPS only, verify_full, server CA and client cert/key,
   dedicated Test tunnel, one binding EDGE. If loopback or mTLS unsupported, stop and report. No alternative subnet target,
   no disabling verification, no public route. Worker test invokes exactly `POST /mcp` with Content-Type application/json,
   exact Content-Length and `{"canary":"<marker>"}`; use same Host/SNI as server certificate. Check 200 and exactly
   `{"synthetic":true,"canary":"<marker>"}`, duplicate 409 without executing anything; disabled Worker, unknown path
   and OAuth routes must not forward. Do not enable OAuth, connect core, or register a real Agent on this evidence.
5. Existing registration watchdog verifies/removes only holder + registration member + its network; before live invocation,
   separately scope relay/origin IDs, any new volumes and cloud objects for cleanup/kill. Keep independent monotonic PID1
   registration cutoff and verified Down/revocation; stop relay/origin and remove exact new owned resources, then delete
   VPC binding/service, Worker and temporary certificate materials only after checking identities. Verify no public route,
   no persistent service, no active tunnel before completion. If a control-plane result is unknown, do not retry blindly.

No real certificate, secret, deployment, public listener, DNS route, VPC resource or production change is made here.
