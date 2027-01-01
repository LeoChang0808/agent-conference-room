#!/usr/bin/env bash
# Synthetic internal-only one-shot guard proof; no deployment or real endpoint.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ "${AI_OFFICE_RUN_ONESHOT_TEST:-false}" != true ]]; then
  echo "egress one-shot holder test disabled" >&2
  exit 78
fi
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
guard_image=ai-office/egress-guard:oneshot-e5125bd
test "$(docker image inspect "$guard_image" --format '{{.Id}}')" = sha256:4ccc239e7690c2fc6b9f2091bcc50f294c70c2bea71a56613dc921177cb32e6c
expected=c6bd893c4e4cd5cd1ec97e1fe1b29359b3e0212eaec42b9e81bcbe735b094767
run_round() (
  local round="$1" name network holder= peer= member= installer
  name="ai-office-egress-oneshot-$(date +%s)-$$-$round"
  network="$name-net"; installer="$name-installer"
  common=(--pull never --read-only --cap-drop ALL --security-opt no-new-privileges --label "ai-office.synthetic=$name")
  nobody=(--user 65532:65532)
  label(){ docker inspect "$1" --format '{{index .Config.Labels "ai-office.synthetic"}}'; }
  stop_owned(){
    local id="$1" current
    [[ -z "$id" ]] && return 0
    [[ "$id" =~ ^[a-f0-9]{64}$ ]] || return 1
    current="$(label "$id" 2>/dev/null)" || return 0
    test "$current" = "$name"
    docker rm -f "$id" >/dev/null
  }
  cleanup(){
    # Dependents first, then holder. Never restart a holder with old members alive.
    stop_owned "$member" || true
    if [[ "$(label "$installer" 2>/dev/null || true)" = "$name" ]]; then
      local id;id="$(docker inspect "$installer" --format '{{.Id}}')";stop_owned "$id" || true
    fi
    stop_owned "$holder" || true;stop_owned "$peer" || true
    if [[ "$(docker network inspect "$network" --format '{{index .Labels "ai-office.synthetic"}}' 2>/dev/null || true)" = "$name" ]]; then
      docker network rm "$network" >/dev/null
    fi
  }
  trap cleanup EXIT
  docker network create --internal --driver bridge --label "ai-office.synthetic=$name" "$network" >/dev/null
  test "$(docker network inspect "$network" --format '{{.Internal}} {{.EnableIPv6}} {{.Driver}}')" = 'true false bridge'
  holder="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-holder" --network "$network" --entrypoint node "$base" -e 'setInterval(()=>{},1000)')"
  namespace(){ docker exec "$1" node -e 'console.log(require("node:fs").readlinkSync("/proc/self/ns/net"))'; }
  caps_zero(){
    test "$(docker inspect "$1" --format '{{json .HostConfig.CapAdd}} {{json .HostConfig.PortBindings}}')" = 'null {}'
    docker exec "$1" node -e 'const fs=require("node:fs"),assert=require("node:assert/strict");const text=fs.readFileSync("/proc/self/status","utf8");for(const field of ["CapInh","CapPrm","CapEff","CapBnd","CapAmb"])assert.match(text,new RegExp("^"+field+":\\s+0+$","m"));assert.equal(process.getuid(),65532);assert.equal(process.getgid(),65532);'
  }
  caps_zero "$holder"
  test "$(docker inspect "$holder" --format '{{.HostConfig.NetworkMode}} {{len .NetworkSettings.Networks}}')" = "$network 1"
  ns="$(namespace "$holder")"
  # Synchronous one-shot privileged installer is the ONLY process with NET_ADMIN.
  # No app/peer/dependent is started before it verifies the pinned policy and exits.
  installer_log="$(docker run --rm "${common[@]}" --name "$installer" --network "container:$holder" --cap-add NET_ADMIN --user 0:0 \
    -e AI_OFFICE_EGRESS_GUARD_SYNTHETIC=true -e AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC=true "$guard_image")"
  printf '%s\n' "$installer_log"
  grep -Fxq "egress_guard_one_shot_verified $expected" <<<"$installer_log"
  if docker inspect "$installer" >/dev/null 2>&1; then echo 'installer remained' >&2;exit 1;fi
  test "$(namespace "$holder")" = "$ns"
  test "$(docker ps -q --no-trunc --filter "label=ai-office.synthetic=$name")" = "$holder"
  peer="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-peer" --network "$network" --entrypoint node "$base" -e '
const net=require("node:net");net.createServer(s=>s.on("data",b=>{console.log("received",b.toString());s.end(b)})).listen(7844,"0.0.0.0",()=>console.log("ready"));
')"
  for i in $(seq 1 30);do docker logs "$peer" 2>&1 | grep -q '^ready$' && break; sleep .2;done
  docker logs "$peer" 2>&1 | grep -q '^ready$'
  caps_zero "$peer"
  peer_ip="$(docker inspect "$peer" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
  test -n "$peer_ip"
  probe='const net=require("node:net");const ip=process.argv[1],mark=process.argv[2],expected=process.argv[3]==="true";if(!net.isIPv4(ip))process.exit(1);const s=net.connect(7844,ip);let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);s.destroy();if(v!==expected)process.exitCode=1;console.log(mark,v?"reached":"blocked")};const t=setTimeout(()=>finish(false),700);s.on("connect",()=>s.write(mark));s.on("data",b=>finish(b.toString()===mark));s.on("error",()=>finish(false));'
  docker run --rm "${common[@]}" "${nobody[@]}" --network "$network" --entrypoint node "$base" -e "$probe" "$peer_ip" baseline true
  member="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-member" --network "container:$holder" --entrypoint node "$guard_image" -e 'setInterval(()=>{},1000)')"
  test "$(docker inspect "$member" --format '{{.HostConfig.NetworkMode}}')" = "container:$holder"
  test "$(namespace "$member")" = "$ns";caps_zero "$holder";caps_zero "$member"
  test "$(docker ps -q --filter "label=ai-office.synthetic=$name" | wc -l | tr -d ' ')" = 3
  docker exec "$member" node -e "$probe" "$peer_ip" before-mutation false
  # Only the unprivileged member attempts this; it has no capability to change nft.
  rc=0; denial="$(docker exec "$member" nft delete table inet ai_office_ingress 2>&1)" || rc=$?
  test "$rc" != 0;grep -Eqi 'operation not permitted|permission denied|must be root' <<<"$denial"
  echo "unprivileged nft mutation refused"
  docker exec "$member" node -e "$probe" "$peer_ip" after-mutation false
  # Verify the exact intended loopback port remains usable after installer exit.
  docker exec "$member" node -e '
const net=require("node:net"),assert=require("node:assert/strict");
const server=net.createServer(s=>s.end("loopback-ok"));server.listen(8443,"127.0.0.1",()=>{
 const client=net.connect(8443,"127.0.0.1");let body="";
 client.setTimeout(1000,()=>client.destroy(Error("loopback timeout")));
 client.on("data",b=>body+=b);
 client.on("end",()=>{assert.equal(body,"loopback-ok");server.close();console.log("IPv4 loopback 8443 allowed after installer exit")});
 client.on("error",e=>{console.error(e);server.close();process.exitCode=1});
});
'
  test "$(docker logs "$peer" | grep '^received ')" = "received baseline"
  caps_zero "$holder";caps_zero "$member";caps_zero "$peer"
  stop_owned "$member";stop_owned "$holder";stop_owned "$peer"
  member=;holder=;peer=
  docker network rm "$network" >/dev/null
  echo "one-shot fresh namespace round $round cleaned"
)
run_round 1
run_round 2
echo "one-shot installer exits before dependents, unprivileged mutation denied, two fresh namespace rounds passed"
