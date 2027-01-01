#!/usr/bin/env bash
# Synthetic owner-authorized lifecycle proof/counterexample only. No live supervisor or external network.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ "${AI_OFFICE_RUN_LIFECYCLE_TEST:-false}" != true ]]; then
  echo "egress lifecycle test disabled" >&2
  exit 78
fi
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
guard_image=ai-office/egress-guard:isolated-4953a96
test "$(docker image inspect "$guard_image" --format '{{.Id}}')" = sha256:2d4249eeee059dbdad72a6264debadae5c1035ce381f773e081d807cd6ef272e
name="ai-office-egress-lifecycle-$(date +%s)-$$"; network="$name-net"
guard_id=; member_id=; peer_id=; sequence=0
common=(--pull never --read-only --cap-drop ALL --security-opt no-new-privileges --label "ai-office.synthetic=$name")
label() { docker inspect "$1" --format '{{index .Config.Labels "ai-office.synthetic"}}'; }
stop_owned() {
  local id="$1" current
  [[ -z "$id" ]] && return 0
  [[ "$id" =~ ^[a-f0-9]{64}$ ]] || { echo "refused nonexact id" >&2; return 1; }
  current="$(label "$id" 2>/dev/null)" || return 0
  test "$current" = "$name"
  docker rm -f "$id" >/dev/null
}
cleanup(){
  stop_owned "$member_id" || true; stop_owned "$guard_id" || true; stop_owned "$peer_id" || true
  if [[ "$(docker network inspect "$network" --format '{{index .Labels "ai-office.synthetic"}}' 2>/dev/null || true)" = "$name" ]]; then
    docker network rm "$network" >/dev/null
  fi
}
trap cleanup EXIT
docker network create --internal --driver bridge --label "ai-office.synthetic=$name" "$network" >/dev/null
test "$(docker network inspect "$network" --format '{{.Internal}} {{.EnableIPv6}} {{.Driver}}')" = 'true false bridge'
peer_id="$(docker run -d "${common[@]}" --name "$name-peer" --network "$network" --entrypoint node "$base" -e '
const net=require("node:net");net.createServer(s=>s.on("data",b=>{console.log("received",b.toString());s.end(b)})).listen(7844,"0.0.0.0",()=>console.log("ready"));
')"
for i in $(seq 1 30); do docker logs "$peer_id" 2>&1 | grep -q '^ready$' && break; sleep .2; done
docker logs "$peer_id" 2>&1 | grep -q '^ready$'
peer_ip="$(docker inspect "$peer_id" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
test -n "$peer_ip"
test "$(docker inspect "$peer_id" --format '{{.HostConfig.NetworkMode}} {{len .NetworkSettings.Networks}}')" = "$network 1"
probe='const net=require("node:net");const ip=process.argv[1],mark=process.argv[2],expected=process.argv[3]==="true";if(!net.isIPv4(ip))process.exit(1);
const s=net.connect(7844,ip);let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);s.destroy();if(v!==expected)process.exitCode=1;console.log(mark,v?"reached":"blocked")};const t=setTimeout(()=>finish(false),700);
s.on("connect",()=>s.write(mark));s.on("data",b=>finish(b.toString()===mark));s.on("error",()=>finish(false));'
docker run --rm "${common[@]}" --network "$network" --entrypoint node "$base" -e "$probe" "$peer_ip" baseline true
start_pair(){
  sequence=$((sequence+1))
  guard_id="$(docker run -d "${common[@]}" --name "$name-guard-$sequence" --network "$network" --cap-add NET_ADMIN --user 0:0 -e AI_OFFICE_EGRESS_GUARD_SYNTHETIC=true "$guard_image")"
  for i in $(seq 1 30); do docker logs "$guard_id" 2>&1 | grep -q '^egress_guard_synthetic_loaded ' && break; sleep .2; done
  docker logs "$guard_id" 2>&1 | grep -q '^egress_guard_synthetic_loaded '
  test "$(docker inspect "$guard_id" --format '{{json .HostConfig.CapAdd}} {{json .HostConfig.PortBindings}}')" = '["CAP_NET_ADMIN"] {}'
  test "$(docker inspect "$guard_id" --format '{{.HostConfig.NetworkMode}} {{len .NetworkSettings.Networks}}')" = "$network 1"
  member_id="$(docker run -d "${common[@]}" --name "$name-member-$sequence" --network "container:$guard_id" --user 65532:65532 --entrypoint node "$base" -e 'setInterval(()=>{},1000)')"
  test "$(docker inspect "$member_id" --format '{{.HostConfig.NetworkMode}}')" = "container:$guard_id"
  test "$(docker inspect "$member_id" --format '{{json .HostConfig.CapAdd}} {{json .HostConfig.PortBindings}}')" = 'null {}'
}
namespace(){ docker exec "$1" node -e 'console.log(require("node:fs").readlinkSync("/proc/self/ns/net"))'; }
read_digest(){ docker exec "$guard_id" nft -j list table inet ai_office_ingress | node ops/ingress-egress-supervisor/policy-digest.mjs; }
# A check-and-stop proof, not an instantaneous/production supervisory guarantee.
check_pair(){
  local digest guard_ns member_ns
  if [[ "$(label "$guard_id" 2>/dev/null || true)" = "$name" &&
        "$(label "$member_id" 2>/dev/null || true)" = "$name" &&
        "$(docker inspect "$guard_id" --format '{{.State.Running}}' 2>/dev/null || true)" = true &&
        "$(docker inspect "$member_id" --format '{{.State.Running}}' 2>/dev/null || true)" = true &&
        "$(docker inspect "$member_id" --format '{{.HostConfig.NetworkMode}}' 2>/dev/null || true)" = "container:$guard_id" ]] &&
      digest="$(read_digest 2>/dev/null)" && [[ "$digest" = "$expected_digest" ]] &&
      guard_ns="$(namespace "$guard_id" 2>/dev/null)" &&
      member_ns="$(namespace "$member_id" 2>/dev/null)" && [[ "$guard_ns" = "$member_ns" ]]; then
    echo "supervisor healthy exact-policy-and-namespace $digest"
    return 0
  fi
  echo "supervisor unhealthy: stop scoped member then guard"
  local m="$member_id" g="$guard_id"
  stop_owned "$m"; stop_owned "$g"
  if docker inspect "$m" >/dev/null 2>&1 || docker inspect "$g" >/dev/null 2>&1; then
    echo "stop-all not complete" >&2; return 2
  fi
  member_id=; guard_id=
  return 1
}
expect_unhealthy(){
  local rc=0; check_pair || rc=$?
  test "$rc" = 1
}
member_probe(){ docker exec "$member_id" node -e "$probe" "$peer_ip" "$1" "$2"; }
start_pair
# Pin the measured semantic installed digest from the exact accepted guard image and policy.
# Never learn a new expected policy from the current running container.
expected_digest=c6bd893c4e4cd5cd1ec97e1fe1b29359b3e0212eaec42b9e81bcbe735b094767
test "$(read_digest)" = "$expected_digest"
echo "installed policy digest $expected_digest"
check_pair
member_probe initial false
old_guard="$guard_id"; old_member="$member_id"
# Guard process loss with an existing namespace member: kernel rules should remain with the namespace.
docker stop -t 1 "$guard_id" >/dev/null
test "$(docker inspect "$guard_id" --format '{{.State.Running}}')" = false
if [[ "$(docker inspect "$member_id" --format '{{.State.Running}}')" = true ]]; then
  member_probe after-guard-loss false
else
  echo "member already stopped after guard loss"
fi
expect_unhealthy
# Never restart a stale process; start a new pair, require exact policy digest and a shared namespace.
start_pair
test "$guard_id" != "$old_guard"; test "$member_id" != "$old_member"
check_pair
member_probe after-fresh-restart false
# Benign drift (extra drop) changes policy but cannot loosen the existing rules.
docker exec "$guard_id" nft add rule inet ai_office_ingress output counter drop
test "$(read_digest)" != "$expected_digest"
member_probe benign-drift false
expect_unhealthy
# Destructive drift counterexample, confined to this fresh synthetic namespace; no real egress.
# A check interval is NOT an independent safety barrier. Deliberately show the gap, then stop all.
start_pair
check_pair
member_probe before-destructive-drift false
docker exec "$guard_id" nft delete table inet ai_office_ingress
member_probe destructive-drift-window true
expect_unhealthy
echo "EXPECTED COUNTEREXAMPLE: destructive drift permits a synthetic packet before detection; live HOLD"
# Ensure only intended baseline/counterexample ever reached the peer.
received="$(docker logs "$peer_id" | grep '^received ')"
test "$received" = $'received baseline\nreceived destructive-drift-window'
echo "isolated lifecycle evidence complete; no claim of instantaneous fail-closed policy drift"
