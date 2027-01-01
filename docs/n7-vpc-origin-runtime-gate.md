# Synthetic-origin VPC Test local runtime (no actual registration here)

Separate source-only addition to the reviewed one-time registration runtime. No cloud resources, actual token, production,
or account data is accessed by these tests. The runtime's mTLS certificate material is ephemeral, external to Git.
The exact pinned ARM64 synthetic origin image was built offline:
`sha256:eed36e6c302fcbae5bf33380f580ee34f9c871e547cfc206340605c1a8534e6d`.
Relay image `sha256:a729d5cda83c38b586dac55cb09b96b4edd220ac9830faeb016a53e18ebfc0b3`.
Registration image `sha256:69caabbdd0369f834a6ca2a80eda8ac88ac9191052bfc7ea305592c8dd9a9488`.
Verify immutable image IDs and local time validity before review. No pull.

## Root-only approved launch preparation (not executed against live network)

The prior registration runner creates a unique `label=ai-office-registration-once-...`, new guarded holder network,
reviewed manifest and exact kernel readback, NET_ADMIN installer then exits. After that, but **before starting cloudflared**,
start these two narrowly scoped members. Use a fresh 32-hex marker synced with the route-less Worker binding test. The
dedicated PKI path must have owner0700; relay server key/cert/client CA are in its `relay` subdirectory; no client private
key in that mount. The separate upload material and CA handling are not part of this script.

```bash
# Run only after root separately verifies new guarded holder, inventory and policy readback.
# The calling runner owns these variables: label, holderId, pkiDir, marker.
uidx=$(id -u); gidx=$(id -g)
volumeName="$label-socket"
originImageId='sha256:eed36e6c302fcbae5bf33380f580ee34f9c871e547cfc206340605c1a8534e6d'
relayImageId='sha256:a729d5cda83c38b586dac55cb09b96b4edd220ac9830faeb016a53e18ebfc0b3'
common=(--pull never --read-only --cap-drop ALL --security-opt no-new-privileges --user "$uidx:$gidx" --restart no --label "ai-office.synthetic=$label")
# No existing volume. Unique exact scoped owner, volatile memory; two dependents only.
docker volume create --driver local --opt type=tmpfs --opt device=tmpfs \
  --opt "o=uid=$uidx,gid=$gidx,mode=0700,size=1m,nosuid,nodev,noexec" \
  --label "ai-office.synthetic=$label" "$volumeName"
socketMount="type=volume,source=$volumeName,target=/run/connector-edge,volume-nocopy"
originId=$(docker run -d "${common[@]}" --network none --mount "$socketMount" \
  -e AI_OFFICE_SYNTHETIC_ORIGIN=true -e "SYNTHETIC_ORIGIN_MARKER=$marker" "$originImageId")
# Wait for exact synthetic_origin_ready, never send the actual marker early.
# Root controls run/kill: write owner-only run sentinel only after reviewing configuration.
(umask 077; touch "$pkiDir/control/run")
relayId=$(docker run -d "${common[@]}" --network "container:$holderId" \
  --mount "$socketMount,readonly" \
  --mount "type=bind,source=$pkiDir/relay,target=/run/connector-relay-tls,readonly" \
  --mount "type=bind,source=$pkiDir/control,target=/run/connector-edge-control,readonly" \
  -e CONNECTOR_RELAY_ENABLED=true -e CONNECTOR_RELAY_LISTEN=127.0.0.1:8443 \
  -e CONNECTOR_RELAY_PUBLIC_HOST=office-vpc-test.invalid \
  -e CONNECTOR_RELAY_EDGE_SOCKET=/run/connector-edge/edge.sock \
  -e CONNECTOR_RELAY_CONTROL=/run/connector-edge-control \
  -e CONNECTOR_RELAY_TLS_CERT=/run/connector-relay-tls/server.pem \
  -e CONNECTOR_RELAY_TLS_KEY=/run/connector-relay-tls/server.key \
  -e CONNECTOR_RELAY_CLIENT_CA=/run/connector-relay-tls/client-ca.pem "$relayImageId")
```

Keep worker OAuth OFF. Registration argv remains fixed QUIC/IPv4, no additional network, ports, direct ingress config,
credentials or core. VPC Service selects the exact loopback target. Probe body `{"canary":"<marker>"}`;
response `{"synthetic":true,"canary":"<marker>"}`; duplicate409. Never send the live marker in an offline test;
use separate synthetic marker/volume. If either member exits or fails validation, stop and clean exact owned resources.
Before launching member, use all original registration watchdog plan fields plus:
`originId`, `relayId`, `volumeName`, `originImageId`, `relayImageId`, `marker`,
`host:"office-vpc-test.invalid"`, `relayTls:"<pkiDir>/relay"`, `relayControl:"<pkiDir>/control"`.
Run detached:

```sh
AI_OFFICE_VPC_WATCHDOG=true node ops/connector-ingress-canary/vpc-watchdog.mjs <owner-only-plan.json>
```

Wait for exact ready marker before starting already-created registration member; existing PID1 bound independent of host
watchdog. This watchdog cleans registration, relay, origin, holder, exact network and named tmpfs socket volume, and checks
successful Docker lists for absence. It does not erase PKI, token or cloud objects: separately validated root cleanup and
control-plane Down/revocation are required. If watchdog refuses before ready, calling runner must clean its own scoped
resources; do not launch. Host Docker/VM administrator remains trusted. Docker Desktop's exact /host_mnt prefix is accepted
only if appended to the exact reviewed mount source; no arbitrary alternate bind paths.

## Independent local evidence

Actual dedicated one-hour Test PKI verified serverAuth DNS SAN office-vpc-test.invalid and IP127.0.0.1 plus clientAuth.
Fresh internal-only bridge, holder, network-none origin, actual relay, tmpfs socket volume owner0700, shared only by the two
members. No-client denied, valid mTLS exact marker HTTP200 and duplicate409. No cloud connectivity, no registration.
Separate watchdog test uses synthetic registration inputs that are never started; actual origin/relay images, fresh own
internal-only namespace and volume. Re-run with an unexpired separately generated Test relay certificate directory:

```sh
AI_OFFICE_RUN_VPC_WATCHDOG_FIXTURE=true node ops/connector-ingress-canary/vpc-watchdog-fixture.mjs <relay-cert-dir>
```

Deadline cleanup requested at1528ms, exact scoped cleanup verified2547ms; caller SIGKILL cleanup requested161ms,
verified1261ms. No remaining own containers/network/volume. Actual public cloud behavior and route-less invocation
remain separate acceptance gates; no host API failure simulation or absolute guarantee against malicious Docker admin.
