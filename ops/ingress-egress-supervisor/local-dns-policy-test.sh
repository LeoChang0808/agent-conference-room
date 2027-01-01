#!/usr/bin/env bash
# Isolated policy fixture, not a resolver implementation: no DNS query beyond synthetic responders.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ "${AI_OFFICE_RUN_LOCAL_DNS_POLICY_TEST:-false}" != true ]]; then
  echo "local DNS policy test disabled" >&2;exit 78
fi
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
guard_image=ai-office/egress-guard:local-dns-77c675c
test "$(docker image inspect "$guard_image" --format '{{.Id}}')" = sha256:109b9c3b7b68063848586d015b9746fd0f6fe3d40f3bc85c9ecafd0b3423d233
run_profile() (
  local profile="$1" name network holder= peer= installer
  name="ai-office-local-dns-$(date +%s)-$$-$profile";network="$name-net";installer="$name-installer"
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
    if [[ "$(label "$installer" 2>/dev/null || true)" = "$name" ]];then local id;id="$(docker inspect "$installer" --format '{{.Id}}')";stop_owned "$id" || true;fi
    stop_owned "$holder" || true;stop_owned "$peer" || true
    if [[ "$(docker network inspect "$network" --format '{{index .Labels "ai-office.synthetic"}}' 2>/dev/null || true)" = "$name" ]];then docker network rm "$network" >/dev/null;fi
  }
  trap cleanup EXIT
  docker network create --internal --driver bridge --label "ai-office.synthetic=$name" "$network" >/dev/null
  test "$(docker network inspect "$network" --format '{{.Internal}} {{.EnableIPv6}} {{.Driver}}')" = 'true false bridge'
  holder="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-holder" --network "$network" --entrypoint node "$base" -e 'setInterval(()=>{},1000)')"
  ns="$(docker exec "$holder" node -e 'console.log(require("node:fs").readlinkSync("/proc/self/ns/net"))')"
  # Refuse a request for the local DNS profile without one-shot mode before any policy is installed.
  rc=0
  refused="$(docker run --rm "${common[@]}" --name "$installer" --network "container:$holder" --cap-add NET_ADMIN --user 0:0 \
    -e AI_OFFICE_EGRESS_GUARD_SYNTHETIC=true -e AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC=true "$guard_image" 2>&1)" || rc=$?
  test "$rc" = 1;grep -Fxq egress_guard_refused_profile <<<"$refused"
  # Only transient installer gets NET_ADMIN; exits before any fixture/member starts.
  args=(-e AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC=false)
  if [[ "$profile" = local-dns ]];then
    args=(-e AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC=true)
    expected=eefc7f751a7957111bef31ade93d9e7663e6855dab4c7b42a56fbd85230375ad
  else
    expected=c6bd893c4e4cd5cd1ec97e1fe1b29359b3e0212eaec42b9e81bcbe735b094767
  fi
  log="$(docker run --rm "${common[@]}" --name "$installer" --network "container:$holder" --cap-add NET_ADMIN --user 0:0 \
    -e AI_OFFICE_EGRESS_GUARD_SYNTHETIC=true -e AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC=true "${args[@]}" "$guard_image")"
  printf '%s\n' "$log";grep -Fxq "egress_guard_one_shot_verified $expected" <<<"$log"
  if docker inspect "$installer" >/dev/null 2>&1;then echo 'installer remained' >&2;exit 1;fi
  test "$(docker exec "$holder" node -e 'console.log(require("node:fs").readlinkSync("/proc/self/ns/net"))')" = "$ns"
  test "$(docker ps -q --no-trunc --filter "label=ai-office.synthetic=$name")" = "$holder"
  # Only one intentional synthetic peer; never query Docker's real embedded resolver.
  peer="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-peer" --network "$network" --entrypoint node "$base" -e '
const s=require("node:dgram").createSocket("udp4");s.on("message",(b,r)=>{console.log("received",b.toString());s.send(b,r.port,r.address)});s.bind(53,"0.0.0.0",()=>console.log("ready"));
')"
  for i in $(seq 1 30);do docker logs "$peer" 2>&1 | grep -q '^ready$' && break;sleep .2;done
  docker logs "$peer" 2>&1 | grep -q '^ready$'
  peer_ip="$(docker inspect "$peer" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
  test -n "$peer_ip"
  docker run --rm "${common[@]}" "${nobody[@]}" --network "$network" --entrypoint node "$base" -e '
const d=require("node:dgram"),assert=require("node:assert/strict"),net=require("node:net");const ip=process.argv[1];assert.ok(net.isIPv4(ip));const s=d.createSocket("udp4"),t=setTimeout(()=>{s.close();process.exitCode=1},700);s.on("message",b=>{clearTimeout(t);s.close();assert.equal(b.toString(),"baseline");console.log("synthetic nonloopback UDP53 baseline reached")});s.send("baseline",53,ip);
' "$peer_ip"
  docker run --rm "${common[@]}" "${nobody[@]}" --network "container:$holder" --entrypoint node "$base" --input-type=module -e '
import net from "node:net";import dgram from "node:dgram";import assert from "node:assert/strict";import fs from "node:fs";
const [profile,peer,expectedNs]=process.argv.slice(1);assert.ok(["baseline","local-dns"].includes(profile));assert.ok(net.isIPv4(peer));
assert.equal(fs.readlinkSync("/proc/self/ns/net"),expectedNs);
const status=fs.readFileSync("/proc/self/status","utf8");for(const f of ["CapInh","CapPrm","CapEff","CapBnd","CapAmb"])assert.match(status,new RegExp("^"+f+":\\s+0+$","m"));assert.equal(process.getuid(),65532);
const seen={dns:0,other:0,tcp:0,ipv6:0,relay:0}; const servers=[];
const udpServer=(type,address,key)=>new Promise((ok,fail)=>{const s=dgram.createSocket(type);servers.push(s);s.once("error",fail);s.on("message",(b,r)=>{seen[key]++;s.send(b,r.port,r.address)});s.bind(53,address,()=>ok(s));});
const tcpServer=(address,port,key)=>new Promise((ok,fail)=>{const s=net.createServer(c=>{seen[key]++;c.end("loopback-8443")});servers.push(s);s.once("error",fail);s.listen(port,address,()=>ok(s));});
const udp=(type,address,marker)=>new Promise(resolve=>{const s=dgram.createSocket(type);let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);try{s.close()}catch{}resolve(v)};const t=setTimeout(()=>finish(false),500);s.on("message",b=>finish(b.toString()===marker));s.on("error",()=>finish(false));s.send(marker,53,address,e=>{if(e)finish(false)});});
const tcp=(address,port)=>new Promise(resolve=>{const s=net.connect(port,address);let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);s.destroy();resolve(v)};const t=setTimeout(()=>finish(false),500);s.on("data",b=>finish(b.toString()==="loopback-8443"));s.on("error",()=>finish(false));});
try{
 await udpServer("udp4","127.0.0.1","dns");
 await udpServer("udp4","127.0.0.2","other");
 await tcpServer("127.0.0.1",53,"tcp");
 await tcpServer("127.0.0.1",8443,"relay");
 let ipv6=true;try{await udpServer("udp6","::1","ipv6")}catch(e){if(["EADDRNOTAVAIL","EAFNOSUPPORT"].includes(e.code)){ipv6=false;console.log("IPv6 loopback unavailable; packet-drop not exercised")}else throw e;}
 const local=await udp("udp4","127.0.0.1","fictional-local-only");
 assert.equal(local,profile==="local-dns");console.log(profile,"127.0.0.1 UDP53",local?"allowed":"denied");
 assert.equal(await tcp("127.0.0.1",53),false);console.log("TCP53 denied");
 assert.equal(await udp("udp4","127.0.0.2","fictional-other"),false);console.log("other 127/8 destination UDP53 denied");
 assert.equal(await udp("udp4",peer,"guarded-peer"),false);console.log("synthetic nonloopback peer UDP53 denied");
 if(ipv6){assert.equal(await udp("udp6","::1","fictional-ipv6"),false);console.log("IPv6 loopback UDP53 denied");}
 assert.equal(await tcp("127.0.0.1",8443),true);console.log("existing IPv4 loopback TCP8443 allowed");
 assert.equal(seen.dns,profile==="local-dns"?1:0);
 assert.deepEqual([seen.other,seen.tcp,seen.ipv6,seen.relay],[0,0,0,1]);
}finally{for(const s of servers)try{s.close()}catch{}}
' "$profile" "$peer_ip" "$ns"
  test "$(docker logs "$peer" | grep '^received ')" = 'received baseline'
  stop_owned "$holder";stop_owned "$peer";holder=;peer=
  docker network rm "$network" >/dev/null
  echo "$profile fresh namespace cleaned"
)
run_profile baseline
run_profile local-dns
echo 'local resolver exception isolated policy proof PASS'
