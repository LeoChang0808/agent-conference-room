#!/usr/bin/env bash
# Exact rendered fictional policy installer proof. Never contact fixture public-shaped addresses.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ "${AI_OFFICE_RUN_RENDERED_FIXTURE_TEST:-false}" != true ]]; then
  echo "rendered fixture installer test disabled" >&2;exit 78
fi
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
guard_image=ai-office/egress-guard:rendered-fixture-c97109a
test "$(docker image inspect "$guard_image" --format '{{.Id}}')" = sha256:28a43838ae7d093cc49188aacd4164c8528c46a674d03f22f29367467afbd4d7
name="ai-office-rendered-fixture-$(date +%s)-$$";network="$name-net";installer="$name-installer";holder=;peer=
common=(--pull never --read-only --cap-drop ALL --security-opt no-new-privileges --label "ai-office.synthetic=$name")
nobody=(--user 65532:65532)
label(){ docker inspect "$1" --format '{{index .Config.Labels "ai-office.synthetic"}}'; }
stop_owned(){
 local id="$1" current;[[ -z "$id" ]] && return 0;[[ "$id" =~ ^[a-f0-9]{64}$ ]] || return 1
 current="$(label "$id" 2>/dev/null)" || return 0;test "$current" = "$name";docker rm -f "$id" >/dev/null
}
cleanup(){
 if [[ "$(label "$installer" 2>/dev/null || true)" = "$name" ]];then local id;id="$(docker inspect "$installer" --format '{{.Id}}')";stop_owned "$id" || true;fi
 stop_owned "$holder" || true;stop_owned "$peer" || true
 if [[ "$(docker network inspect "$network" --format '{{index .Labels "ai-office.synthetic"}}' 2>/dev/null || true)" = "$name" ]];then docker network rm "$network" >/dev/null;fi
}
trap cleanup EXIT
docker network create --internal --driver bridge --label "ai-office.synthetic=$name" "$network" >/dev/null
test "$(docker network inspect "$network" --format '{{.Internal}} {{.EnableIPv6}}')" = 'true false'
holder="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-holder" --network "$network" --entrypoint node "$base" -e 'setInterval(()=>{},1000)')"
ns="$(docker exec "$holder" node -e 'console.log(require("node:fs").readlinkSync("/proc/self/ns/net"))')"
installer_run=(docker run --rm "${common[@]}" --name "$installer" --network "container:$holder" --cap-add NET_ADMIN --user 0:0 -e AI_OFFICE_EGRESS_GUARD_SYNTHETIC=true -e AI_OFFICE_EGRESS_GUARD_RENDERED_FIXTURE_SYNTHETIC=true)
# Refuse non-one-shot, conflicting profile, and arbitrary command argument before nft is touched.
for case in non-oneshot conflicting arbitrary-argument;do
 rc=0
 if [[ "$case" = non-oneshot ]];then output=$("${installer_run[@]}" "$guard_image" 2>&1)||rc=$?
 elif [[ "$case" = conflicting ]];then output=$("${installer_run[@]}" -e AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC=true -e AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC=true "$guard_image" 2>&1)||rc=$?
 else output=$("${installer_run[@]}" -e AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC=true "$guard_image" /fictional/arbitrary.nft 2>&1)||rc=$?
 fi
 test "$rc" = 1;grep -Fxq egress_guard_refused_profile <<<"$output";echo "$case refused"
done
# Exact source and table must pass all independent tuple checks before installer exits.
log=$("${installer_run[@]}" -e AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC=true "$guard_image")
printf '%s\n' "$log"
grep -Fxq 'egress_guard_rendered_fixture_source baeec1e7d000162bd50c712f4679d53155ec9ddcbfab786bbc1e4805f97ef6ac' <<<"$log"
grep -Fxq 'egress_guard_rendered_fixture_verified e4a4e39512e668182e520ecc348111e208a778b824c98e798b8662f167e526aa' <<<"$log"
if docker inspect "$installer" >/dev/null 2>&1;then echo 'installer remained' >&2;exit 1;fi
test "$(docker exec "$holder" node -e 'console.log(require("node:fs").readlinkSync("/proc/self/ns/net"))')" = "$ns"
test "$(docker ps -q --no-trunc --filter "label=ai-office.synthetic=$name")" = "$holder"
# Only after successful installer exit: create a known internal synthetic UDP echo peer.
peer="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-peer" --network "$network" --entrypoint node "$base" -e '
const s=require("node:dgram").createSocket("udp4");s.on("message",(b,r)=>{console.log("received",b.toString());s.send(b,r.port,r.address)});s.bind(7844,"0.0.0.0",()=>console.log("ready"));
')"
for i in $(seq 1 30);do docker logs "$peer" 2>&1|grep -q '^ready$' && break;sleep .2;done
docker logs "$peer" 2>&1|grep -q '^ready$'
peer_ip="$(docker inspect "$peer" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')";test -n "$peer_ip"
docker run --rm "${common[@]}" "${nobody[@]}" --network "$network" --entrypoint node "$base" -e '
const d=require("node:dgram"),assert=require("node:assert/strict"),net=require("node:net");const ip=process.argv[1];assert.ok(net.isIPv4(ip));const s=d.createSocket("udp4"),t=setTimeout(()=>{s.close();process.exitCode=1},700);s.on("message",b=>{clearTimeout(t);s.close();assert.equal(b.toString(),"fixture-baseline");console.log("synthetic peer UDP7844 baseline reached")});s.send("fixture-baseline",7844,ip);
' "$peer_ip"
docker run --rm "${common[@]}" "${nobody[@]}" --network "container:$holder" --entrypoint node "$base" --input-type=module -e '
import net from "node:net";import dgram from "node:dgram";import assert from "node:assert/strict";import fs from "node:fs";
const [peer,ns]=process.argv.slice(1);assert.ok(net.isIPv4(peer));assert.equal(fs.readlinkSync("/proc/self/ns/net"),ns);
const status=fs.readFileSync("/proc/self/status","utf8");for(const f of ["CapInh","CapPrm","CapEff","CapBnd","CapAmb"])assert.match(status,new RegExp("^"+f+":\\s+0+$","m"));assert.equal(process.getuid(),65532);
const dns=dgram.createSocket("udp4"),relay=net.createServer(s=>s.end("relay-loopback"));
const ask=(address,port,marker)=>new Promise(resolve=>{const s=dgram.createSocket("udp4");let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);try{s.close()}catch{}resolve(v)};const t=setTimeout(()=>finish(false),500);s.on("message",b=>finish(b.toString()===marker));s.on("error",()=>finish(false));s.send(marker,port,address,e=>{if(e)finish(false)});});
try{
 await new Promise(ok=>dns.bind(53,"127.0.0.1",ok));dns.on("message",(b,r)=>dns.send(b,r.port,r.address));
 await new Promise(ok=>relay.listen(8443,"127.0.0.1",ok));
 assert.equal(await ask("127.0.0.1",53,"fixture-local"),true);console.log("exact loopback UDP53 allowed");
 const got=await new Promise((ok,fail)=>{const s=net.connect(8443,"127.0.0.1");s.setTimeout(1000,()=>s.destroy(Error("timeout")));s.on("data",b=>ok(b.toString()));s.on("error",fail);});assert.equal(got,"relay-loopback");console.log("exact loopback TCP8443 allowed");
 // This is a known synthetic internal peer, NOT either public-shaped fixture endpoint.
 assert.equal(await ask(peer,7844,"guarded-marker"),false);console.log("synthetic nonlocal UDP7844 peer blocked");
}finally{dns.close();relay.close();}
' "$peer_ip" "$ns"
test "$(docker logs "$peer" | grep '^received ')" = 'received fixture-baseline'
stop_owned "$holder";stop_owned "$peer";holder=;peer=
docker network rm "$network" >/dev/null
echo 'exact rendered fictional policy one-shot installer PASS; no public-shaped destination contacted'
