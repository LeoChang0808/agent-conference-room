#!/usr/bin/env bash
# Explicit synthetic isolated Docker test only; no cloud account, token, host/LAN target, port publishing,
# existing volume or production resource. NET_ADMIN is required solely by the newly created guard.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ "${AI_OFFICE_RUN_ISOLATED_TEST:-false}" != true ]]; then
  echo "egress isolated test disabled; explicit synthetic test approval required" >&2
  exit 78
fi
guard_image=ai-office/egress-guard:isolated-4953a96
relay_image=ai-office/https-relay:guard-mtls-2a1e5b1
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
test "$(docker image inspect "$guard_image" --format '{{.Id}}')" = sha256:2d4249eeee059dbdad72a6264debadae5c1035ce381f773e081d807cd6ef272e
test "$(docker image inspect "$relay_image" --format '{{.Id}}')" = sha256:a729d5cda83c38b586dac55cb09b96b4edd220ac9830faeb016a53e18ebfc0b3
name="ai-office-egress-synthetic-$(date +%s)-$$"
network="$name-net"; guard="$name-guard"; peer="$name-peer"
tmp="$(mktemp -d)"
cleanup(){
  # Only resources created by this invocation. Stop dependents first.
  docker rm -f "$peer" "$guard" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
common=(--pull never --read-only --cap-drop ALL --security-opt no-new-privileges --label "ai-office.synthetic=$name")
docker network create --internal --driver bridge --label "ai-office.synthetic=$name" "$network" >/dev/null
test "$(docker network inspect "$network" --format '{{.Internal}} {{.EnableIPv6}} {{.Driver}}')" = 'true false bridge'
docker run -d "${common[@]}" --name "$guard" --network "$network" --cap-add NET_ADMIN --user 0:0 \
  -e AI_OFFICE_EGRESS_GUARD_SYNTHETIC=true "$guard_image" >/dev/null
for i in $(seq 1 20); do
  if docker logs "$guard" 2>&1 | grep -q '^egress_guard_synthetic_loaded '; then break; fi
  sleep .2
done
docker logs "$guard"
docker logs "$guard" 2>&1 | grep -q '^egress_guard_synthetic_loaded '
test "$(docker inspect "$guard" --format '{{json .HostConfig.CapAdd}} {{json .HostConfig.PortBindings}}')" = '["CAP_NET_ADMIN"] {}'
test "$(docker inspect "$guard" --format '{{.HostConfig.NetworkMode}} {{len .NetworkSettings.Networks}}')" = "$network 1"
# Only this deliberately created peer on the same internal-only bridge is targeted.
docker run -d "${common[@]}" --name "$peer" --network "$network" --entrypoint node "$base" -e '
const net=require("node:net"),dgram=require("node:dgram");
let ready=0;const done=()=>{if(++ready===5)console.log("synthetic-peer-ready")};
for(const port of [53,443,7844])net.createServer(s=>s.on("data",b=>{console.log("tcp",port,b.toString());s.end(b)})).listen(port,"0.0.0.0",done);
for(const port of [53,7844]){const s=dgram.createSocket("udp4");s.on("message",(b,r)=>{console.log("udp",port,b.toString());s.send(b,r.port,r.address)});s.bind(port,"0.0.0.0",done);}
' >/dev/null
for i in $(seq 1 20); do
  if docker logs "$peer" 2>&1 | grep -q '^synthetic-peer-ready'; then break; fi
  sleep .2
done
docker logs "$peer" 2>&1 | grep -q '^synthetic-peer-ready'
# Pin the address from Docker's own new internal network; never resolve or probe an external target.
peer_ip="$(docker inspect "$peer" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
test -n "$peer_ip"
test "$(docker inspect "$peer" --format '{{json .HostConfig.PortBindings}}')" = '{}'
test "$(docker inspect "$peer" --format '{{.HostConfig.NetworkMode}}')" = "$network"
probe='
const net=require("node:net"),dgram=require("node:dgram"),assert=require("node:assert/strict");
const ip=process.env.PEER_IP,label=process.env.PROBE_LABEL;
assert.ok(net.isIPv4(ip));assert.ok(["baseline","guarded"].includes(label));
const tcp=port=>new Promise(resolve=>{const s=net.connect(port,ip);let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);s.destroy();resolve(v)};const t=setTimeout(()=>finish(false),700);s.on("connect",()=>s.write(label));s.on("data",b=>finish(b.toString()===label));s.on("error",()=>finish(false));});
const udp=port=>new Promise(resolve=>{const s=dgram.createSocket("udp4");let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);s.close();resolve(v)};const t=setTimeout(()=>finish(false),700);s.on("message",b=>finish(b.toString()===label));s.on("error",()=>finish(false));s.send(label,port,ip,e=>{if(e)finish(false)});});
(async()=>{for(const port of [53,443,7844]){const r=await tcp(port);assert.equal(r,label==="baseline");console.log(label,"tcp",port,r);}
for(const port of [53,7844]){const r=await udp(port);assert.equal(r,label==="baseline");console.log(label,"udp",port,r);}
})().catch(e=>{console.error(e);process.exit(1)});
'
docker run --rm "${common[@]}" --network "$network" -e PEER_IP="$peer_ip" -e PROBE_LABEL=baseline --entrypoint node "$base" -e "$probe"
docker run --rm "${common[@]}" --network "container:$guard" -e PEER_IP="$peer_ip" -e PROBE_LABEL=guarded --entrypoint node "$base" -e "$probe"
test "$(docker logs "$peer" | grep -c ' baseline$')" = 5
if docker logs "$peer" | grep -q ' guarded$'; then echo 'guarded traffic arrived' >&2; exit 1; fi
# IPv6 loopback only, no network beyond the namespace. If the address is unavailable, do not claim packet drop.
docker run --rm "${common[@]}" --network "container:$guard" --entrypoint node "$base" -e '
const net=require("node:net"),assert=require("node:assert/strict");
const server=net.createServer(s=>s.end("unexpected"));
server.on("error",e=>{if(e.code==="EADDRNOTAVAIL"||e.code==="EAFNOSUPPORT"){console.log("IPv6 loopback unavailable; packet-drop not exercised");return;}throw e;});
server.listen(8443,"::1",()=>{
 const s=net.connect(8443,"::1");
 let done=false;const finish=v=>{if(done)return;done=true;clearTimeout(t);s.destroy();server.close();assert.equal(v,false);console.log("IPv6 loopback synthetic TCP blocked");};
 const t=setTimeout(()=>finish(false),700);s.on("connect",()=>finish(true));s.on("error",()=>finish(false));
});
'
# Throwaway fictional certificates, only for this loopback fixture; no real credentials/CA.
(
 cd "$tmp"
 openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout relay-ca.key -out relay-ca.pem -days 1 -subj '/CN=Fictional relay fixture CA' >/dev/null 2>&1
 openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout relay.key -out relay.csr -subj '/CN=office-test.example.invalid' >/dev/null 2>&1
 printf 'subjectAltName=DNS:office-test.example.invalid\nextendedKeyUsage=serverAuth\n' > relay.ext
 openssl x509 -req -in relay.csr -CA relay-ca.pem -CAkey relay-ca.key -CAcreateserial -out relay.pem -days 1 -extfile relay.ext >/dev/null 2>&1
 openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout tunnel-ca.key -out tunnel-ca.pem -days 1 -subj '/CN=Fictional client fixture CA' >/dev/null 2>&1
 openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout tunnel.key -out tunnel.csr -subj '/CN=Fictional test peer' >/dev/null 2>&1
 printf 'extendedKeyUsage=clientAuth\n' > tunnel.ext
 openssl x509 -req -in tunnel.csr -CA tunnel-ca.pem -CAkey tunnel-ca.key -CAcreateserial -out tunnel.pem -days 1 -extfile tunnel.ext >/dev/null 2>&1
 node -e 'const fs=require("node:fs");console.log(JSON.stringify(Object.fromEntries(["relay-ca.pem","relay.pem","relay.key","tunnel-ca.pem","tunnel.pem","tunnel.key"].map(p=>[p,fs.readFileSync(p,"utf8")]))))'
) | docker run --rm -i "${common[@]}" --network "container:$guard" --user 65532:65532 --tmpfs /tmp:size=8m,mode=0700,uid=65532,gid=65532 \
  --entrypoint node "$relay_image" --input-type=module -e '
import fs from "node:fs/promises";import {readFileSync} from "node:fs";import {join} from "node:path";import assert from "node:assert/strict";
import {createServer} from "node:http";import {request} from "node:https";
import {loadRelayConfig,startRelay} from "/app/ops/connector-edge/https-relay.mjs";
const pki=JSON.parse(readFileSync(0,"utf8"));const host="office-test.example.invalid";
const dir=await fs.mkdtemp("/tmp/fixture-");let edge,relay,calls=0;const close=s=>new Promise(r=>{s.close(r);s.closeAllConnections?.()});
try{
 for(const [name,value] of Object.entries(pki))await fs.writeFile(join(dir,name),value,{mode:name.endsWith(".key")?0o600:0o644});
 const socketDir=join(dir,"edge"),control=join(dir,"control");await fs.mkdir(socketDir,{mode:0o700});await fs.mkdir(control,{mode:0o700});
 const edgeSocket=join(socketDir,"edge.sock");await fs.writeFile(join(control,"run"),"");
 edge=createServer((req,res)=>{calls++;assert.equal(req.headers.authorization,"fictional-only");req.resume();res.end("synthetic")});
 await new Promise(ok=>edge.listen(edgeSocket,ok));await fs.chmod(edgeSocket,0o600);
 const config=loadRelayConfig({CONNECTOR_RELAY_ENABLED:"true",CONNECTOR_RELAY_LISTEN:"127.0.0.1:8443",CONNECTOR_RELAY_PUBLIC_HOST:host,
 CONNECTOR_RELAY_EDGE_SOCKET:edgeSocket,CONNECTOR_RELAY_CONTROL:control,CONNECTOR_RELAY_TLS_CERT:join(dir,"relay.pem"),CONNECTOR_RELAY_TLS_KEY:join(dir,"relay.key"),CONNECTOR_RELAY_CLIENT_CA:join(dir,"tunnel-ca.pem")});
 relay=await startRelay(config);
 const call=mutual=>new Promise((ok,fail)=>{const q=request({host:"127.0.0.1",port:8443,servername:host,ca:pki["relay-ca.pem"],...(mutual?{cert:pki["tunnel.pem"],key:pki["tunnel.key"]}:{}),method:"POST",path:"/mcp",agent:false,headers:{host,authorization:"fictional-only","content-length":"2"}},res=>{let body="";res.on("data",c=>body+=c);res.on("end",()=>ok({status:res.statusCode,body}));});q.setTimeout(1500,()=>q.destroy(Error("timeout")));q.on("error",fail);q.end("{}");});
 await assert.rejects(call(false));assert.equal(calls,0);
 assert.deepEqual(await call(true),{status:200,body:"synthetic"});assert.equal(calls,1);
 await fs.writeFile(join(control,"kill"),"");assert.equal((await call(true)).status,503);assert.equal(calls,1);
 console.log("actual mandatory-mTLS relay loopback -> Unix fixture PASS; no-client-cert and kill no-forward");
}finally{if(relay)await relay.close();if(edge)await close(edge);await fs.rm(dir,{recursive:true,force:true});}
'
docker exec "$guard" nft -j list table inet ai_office_ingress >/dev/null
echo 'isolated namespace synthetic egress preflight PASS'
