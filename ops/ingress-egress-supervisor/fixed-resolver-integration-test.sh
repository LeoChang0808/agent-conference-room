#!/usr/bin/env bash
# Real repo resolver in a disposable guarded internal-only namespace. Fictional records only, never queried as destinations.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ "${AI_OFFICE_RUN_FIXED_DNS_INTEGRATION:-false}" != true ]]; then
  echo "fixed resolver integration disabled" >&2;exit 78
fi
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
guard_image=ai-office/egress-guard:local-dns-77c675c
test "$(docker image inspect "$guard_image" --format '{{.Id}}')" = sha256:109b9c3b7b68063848586d015b9746fd0f6fe3d40f3bc85c9ecafd0b3423d233
name="ai-office-fixed-resolver-$(date +%s)-$$";network="$name-net";installer="$name-installer";holder=;peer=
common=(--pull never --read-only --cap-drop ALL --security-opt no-new-privileges --label "ai-office.synthetic=$name")
nobody=(--user 65532:65532)
label(){ docker inspect "$1" --format '{{index .Config.Labels "ai-office.synthetic"}}'; }
stop_owned(){
  local id="$1" current
  [[ -z "$id" ]] && return 0
  [[ "$id" =~ ^[a-f0-9]{64}$ ]] || return 1
  current="$(label "$id" 2>/dev/null)" || return 0
  test "$current" = "$name";docker rm -f "$id" >/dev/null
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
log="$(docker run --rm "${common[@]}" --name "$installer" --network "container:$holder" --cap-add NET_ADMIN --user 0:0 \
  -e AI_OFFICE_EGRESS_GUARD_SYNTHETIC=true -e AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC=true -e AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC=true "$guard_image")"
printf '%s\n' "$log"
grep -Fxq 'egress_guard_one_shot_verified eefc7f751a7957111bef31ade93d9e7663e6855dab4c7b42a56fbd85230375ad' <<<"$log"
if docker inspect "$installer" >/dev/null 2>&1;then echo 'installer remained' >&2;exit 1;fi
test "$(docker exec "$holder" node -e 'console.log(require("node:fs").readlinkSync("/proc/self/ns/net"))')" = "$ns"
test "$(docker ps -q --no-trunc --filter "label=ai-office.synthetic=$name")" = "$holder"
# Controlled peer is a synthetic UDP echo canary, never a real DNS service.
peer="$(docker run -d "${common[@]}" "${nobody[@]}" --name "$name-peer" --network "$network" --entrypoint node "$base" -e '
const s=require("node:dgram").createSocket("udp4");s.on("message",(b,r)=>{console.log("received",b.toString());s.send(b,r.port,r.address)});s.bind(53,"0.0.0.0",()=>console.log("ready"));
')"
for i in $(seq 1 30);do docker logs "$peer" 2>&1 | grep -q '^ready$' && break;sleep .2;done
docker logs "$peer" 2>&1 | grep -q '^ready$'
peer_ip="$(docker inspect "$peer" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
test -n "$peer_ip"
docker run --rm "${common[@]}" "${nobody[@]}" --network "$network" --entrypoint node "$base" -e '
const d=require("node:dgram"),assert=require("node:assert/strict"),net=require("node:net");const ip=process.argv[1];assert.ok(net.isIPv4(ip));const s=d.createSocket("udp4"),t=setTimeout(()=>{s.close();process.exitCode=1},700);s.on("message",b=>{clearTimeout(t);s.close();assert.equal(b.toString(),"fixture-baseline");console.log("synthetic peer UDP53 baseline reached")});s.send("fixture-baseline",53,ip);
' "$peer_ip"
# Stream the exact two repository source modules with SHA256 into disposable tmpfs, no host source mount.
node --input-type=module -e '
import fs from "node:fs";import crypto from "node:crypto";
const paths=["ops/connector-dns-resolver/resolver.mjs","ops/connector-egress-policy/policy.mjs"];
console.log(JSON.stringify(paths.map(p=>{const b=fs.readFileSync(p);return{p,content:b.toString("base64"),sha256:crypto.createHash("sha256").update(b).digest("hex")}})));
' | docker run --rm -i "${common[@]}" "${nobody[@]}" --network "container:$holder" --tmpfs /tmp:size=8m,mode=0700,uid=65532,gid=65532 --entrypoint node "$base" --input-type=module -e '
import fs from "node:fs/promises";import {readFileSync,readlinkSync} from "node:fs";import {createHash} from "node:crypto";import {join,dirname} from "node:path";import {pathToFileURL} from "node:url";
import {createSocket} from "node:dgram";import {isIPv4} from "node:net";import assert from "node:assert/strict";
const [peer,ns]=process.argv.slice(1);assert.ok(isIPv4(peer));assert.equal(readlinkSync("/proc/self/ns/net"),ns);
const status=readFileSync("/proc/self/status","utf8");for(const f of ["CapInh","CapPrm","CapEff","CapBnd","CapAmb"])assert.match(status,new RegExp("^"+f+":\\s+0+$","m"));assert.equal(process.getuid(),65532);
const root=await fs.mkdtemp("/tmp/fixed-resolver-");let server;
const bundle=JSON.parse(readFileSync(0,"utf8"));
assert.deepEqual(bundle.map(x=>x.p),["ops/connector-dns-resolver/resolver.mjs","ops/connector-egress-policy/policy.mjs"]);
const sha=b=>createHash("sha256").update(b).digest("hex");
const qname=(name)=>Buffer.concat([...name.split(".").map(s=>Buffer.concat([Buffer.from([s.length]),Buffer.from(s)])),Buffer.from([0])]);
let id=0x1200;
const query=(name,type)=>{const h=Buffer.alloc(12);h.writeUInt16BE(++id);h.writeUInt16BE(0x100,2);h.writeUInt16BE(1,4);const typeClass=Buffer.from([type>>8,type&255,0,1]);return Buffer.concat([h,qname(name),typeClass]);};
const ask=(packet,address)=>new Promise(resolve=>{const s=createSocket("udp4");let done=false;const finish=value=>{if(done)return;done=true;clearTimeout(t);try{s.close()}catch{}resolve(value)};const t=setTimeout(()=>finish(null),700);s.on("message",(value,peer)=>finish({value,peer}));s.on("error",()=>finish(null));s.send(packet,53,address,e=>{if(e)finish(null)});});
function readName(data,offset){const parts=[];let i=offset;while(data[i]){const length=data[i++];assert.ok(length>0&&length<=63);parts.push(data.subarray(i,i+length).toString("ascii"));i+=length;}return parts.join(".");}
function decode(packet,result){assert.ok(result,"UDP reply required");assert.equal(result.peer.address,"127.0.0.1");assert.equal(result.peer.port,53);const b=result.value;
 assert.equal(b.readUInt16BE(0),packet.readUInt16BE(0));assert.ok(b.readUInt16BE(2)&0x8000);assert.equal(b.readUInt16BE(2)&0x80,0);assert.equal(b.readUInt16BE(4),1);assert.equal(b.readUInt16BE(8),0);assert.equal(b.readUInt16BE(10),0);
 const records=[];let i=packet.length;for(let n=0;n<b.readUInt16BE(6);n++){assert.equal(b.readUInt16BE(i),0xc00c);const type=b.readUInt16BE(i+2),ttl=b.readUInt32BE(i+6),length=b.readUInt16BE(i+10);assert.ok(ttl>0&&ttl<=30);records.push({type,data:b.subarray(i+12,i+12+length)});i+=12+length;}
 assert.equal(i,b.length);return {rcode:b.readUInt16BE(2)&15,records};}
try{
 for(const file of bundle){const bytes=Buffer.from(file.content,"base64"),dest=join(root,file.p);assert.equal(sha(bytes),file.sha256);await fs.mkdir(dirname(dest),{recursive:true,mode:0o700});await fs.writeFile(dest,bytes,{mode:0o444});assert.equal(sha(await fs.readFile(dest)),file.sha256);console.log("exact repo source",file.p,file.sha256);}
 const {startFixedDns}=await import(pathToFileURL(join(root,bundle[0].p)).href);
 const disabled=await startFixedDns({enabled:false});assert.equal(disabled.enabled,false);await disabled.close();
 const srv="_v2-origintunneld._tcp.synthetic.invalid",a="region1.synthetic.invalid",b="region2.synthetic.invalid",txt="features.synthetic.invalid";
 // Fictional public-shaped answer literals only; never connected to or resolved externally.
 const ips=["11.22.33.44","12.23.34.45"],now=Date.now();
 const approval={issuedAt:now-1000,expiresAt:now+60000,ttl:30,srvName:srv,targets:[{name:a,priority:7,weight:11,addresses:[ips[0]]},{name:b,priority:13,weight:17,addresses:[ips[1]]}],txtName:txt,txt:["synthetic-feature"],endpointApproval:{approvedQuicEndpoints:ips,approvedResolverIPv4:null,hostIPv4:["192.168.1.2"],gatewayIPv4:["192.168.1.1"],lanCIDRs:["192.168.1.0/24"],localCIDRs:["172.20.0.0/16"]}};
 server=await startFixedDns({enabled:true},approval);assert.equal(server.enabled,true);
 let q=query(srv,33),r=decode(q,await ask(q,"127.0.0.1"));assert.equal(r.rcode,0);assert.equal(r.records.length,2);
 assert.deepEqual(r.records.map((x,i)=>{assert.equal(x.type,33);assert.equal(x.data.readUInt16BE(0),[7,13][i]);assert.equal(x.data.readUInt16BE(2),[11,17][i]);assert.equal(x.data.readUInt16BE(4),7844);return readName(x.data,6)}),[a,b]);console.log("real UDP SRV exact two targets/priority/weight/7844");
 for(const [target,ip] of [[a,ips[0]],[b,ips[1]]]){q=query(target,1);r=decode(q,await ask(q,"127.0.0.1"));assert.equal(r.rcode,0);assert.equal(r.records.length,1);assert.equal(r.records[0].type,1);assert.equal([...r.records[0].data].join("."),ip);}console.log("real UDP A exact approved fictional records");
 q=query(a,28);r=decode(q,await ask(q,"127.0.0.1"));assert.deepEqual(r,{rcode:0,records:[]});console.log("real UDP AAAA NODATA");
 q=query(txt,16);r=decode(q,await ask(q,"127.0.0.1"));assert.equal(r.rcode,0);assert.equal(r.records.length,1);assert.equal(r.records[0].type,16);assert.equal(r.records[0].data.subarray(1).toString(),"synthetic-feature");console.log("real UDP TXT exact record");
 for(const [name,type] of [["unknown.synthetic.invalid",1],[a,255]]){q=query(name,type);r=decode(q,await ask(q,"127.0.0.1"));assert.deepEqual(r,{rcode:5,records:[]});}console.log("real UDP unknown/ANY REFUSED; no recursion");
 // Packet boundary canary only, not an actual DNS query to a nonlocal responder.
 assert.equal(await ask(Buffer.from("guarded-marker"),peer),null);console.log("nonlocal synthetic peer UDP53 blocked");
 await server.close();server=null;assert.equal(await ask(query(a,1),"127.0.0.1"),null);console.log("resolver close: no further response");
}finally{if(server)await server.close();await fs.rm(root,{recursive:true,force:true});}
' "$peer_ip" "$ns"
test "$(docker logs "$peer" | grep '^received ')" = "received fixture-baseline"
stop_owned "$holder";stop_owned "$peer";holder=;peer=
docker network rm "$network" >/dev/null
echo 'fixed resolver guarded real UDP integration PASS; synthetic cleanup complete'
