#!/usr/bin/env bash
# Optional relay, source-only offline test. No tunnel, certs, volume, published port or persistent service.
set -euo pipefail
cd "$(dirname "$0")/../.."
base='node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298'
image="${1:-ai-office/https-relay:packaging-smoke}"
docker image inspect "$base" >/dev/null
docker build --network none --pull=false --provenance=false --build-arg SOURCE_DATE_EPOCH=0 --output type=image,rewrite-timestamp=true \
  -f ops/connector-edge/Dockerfile.https-relay -t "$image" .
run=(docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges)
test "$(docker image inspect "$image" --format '{{.Config.User}}')" = '65532:65532'
test "$(docker image inspect "$image" --format '{{len .Config.ExposedPorts}}')" = '0'
test "$("${run[@]}" "$image")" = ''
# Hash every source from the dedicated Dockerfile manifest and verify no other app file exists.
node --input-type=module -e '
import fs from "node:fs"; import crypto from "node:crypto";
const content=fs.readFileSync("ops/connector-edge/Dockerfile.https-relay","utf8");
const paths=[...new Set(content.match(/(?:cloudflare-room\/src|ops\/connector-edge)\/[A-Za-z0-9.-]+\.mjs/g))].sort();
console.log(JSON.stringify(Object.fromEntries(paths.map(p=>[p,crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")]))));
' | "${run[@]}" -i "$image" node --input-type=module -e '
import fs from "node:fs";import path from "node:path";import crypto from "node:crypto";import assert from "node:assert/strict";import os from "node:os";
import {loadRelayConfig,parseListen,createRelayHandler} from "./ops/connector-edge/https-relay.mjs";
const manifest=JSON.parse(fs.readFileSync(0,"utf8"));
const list=base=>fs.readdirSync(base,{withFileTypes:true}).flatMap(d=>d.isDirectory()?list(path.join(base,d.name)):[path.join(base,d.name)]);
assert.deepEqual(list("/app").map(x=>x.slice(5)).sort(),Object.keys(manifest).sort());
for(const [p,hash] of Object.entries(manifest)){
 const file="/app/"+p,s=fs.statSync(file);
 assert.equal(s.uid,0);assert.equal(s.mode&511,292);
 assert.equal(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"),hash);
}
assert.equal(process.getuid(),65532);assert.equal(process.getgid(),65532);assert.equal(process.arch,"arm64");
assert.equal(process.env.CONNECTOR_RELAY_ENABLED,"false");assert.equal(loadRelayConfig(process.env),null);
assert.throws(()=>loadRelayConfig({CONNECTOR_RELAY_ENABLED:"true"}),{code:"E_RELAY_CONFIG"});
assert.throws(()=>parseListen("0.0.0.0:8443"),{code:"E_RELAY_CONFIG"});
assert.ok(Object.values(os.networkInterfaces()).flat().every(x=>x.internal));
const root=fs.readFileSync("/proc/self/mountinfo","utf8").split("\n").map(x=>x.split(" ")).find(x=>x[4]==="/");
assert.ok(root[5].split(",").includes("ro"));
for(const d of ["/run/connector-edge","/run/connector-edge-control","/run/connector-relay-tls","/run/connector-relay"]){
 const s=fs.lstatSync(d);assert.ok(s.isDirectory());assert.equal(s.uid,65532);assert.equal(s.gid,65532);assert.equal(s.mode&511,448);assert.deepEqual(fs.readdirSync(d),[]);
}
const publicHost="office-test.example.invalid";
let calls=0;
const handler=createRelayHandler({publicHost,killSwitch:()=>true,forward:async()=>{calls++;throw Error("must not forward")}});
const result=await handler.handle({method:"POST",path:"/mcp",rawHeaders:["Host",publicHost,"Content-Length","2"],body:Buffer.from("{}")});
assert.equal(result.status,503);assert.equal(calls,0);
console.log("relay exact source bytes="+Object.keys(manifest).length+" default-off and boundary PASS");
'
docker image inspect "$image" --format 'image_id={{.Id}} architecture={{.Architecture}}'
echo 'HTTPS relay packaging smoke PASS'
