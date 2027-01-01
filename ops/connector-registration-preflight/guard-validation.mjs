// Internal-only snapshot validation installer. No token, launch, network client, live profile or arbitrary nft text.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {compileFixedDns} from "../connector-dns-resolver/resolver.mjs";
import {renderEgressPolicy} from "../connector-egress-policy/render.mjs";
import {reviewedExpectedKernel} from "../connector-egress-policy/reviewed-synthetic-fixture.mjs";
import {calculateDnsReviewDigest} from "./preflight.mjs";

const sha = text => createHash("sha256").update(text).digest("hex");
const canonical = x => Array.isArray(x)?"["+x.map(canonical).join(",")+"]":x!==null&&typeof x==="object"?"{"+Object.keys(x).sort().map(k=>JSON.stringify(k)+":"+canonical(x[k])).join(",")+"}":JSON.stringify(x);
const ip = x => { assert.match(x,/^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/);const a=x.split(".").map(Number);assert.ok(a.every(n=>n<=255));return a.reduce((n,v)=>n*256+v,0); };
const range = x=>{const [a,b="32"]=x.split("/");assert.match(b,/^(0|[1-9]|[12][0-9]|3[0-2])$/);const start=ip(a),n=2**(32-Number(b));assert.equal(start%n,0);return[start,start+n-1];};
const normalize = values=>{const sorted=values.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);const out=[];for(const r of sorted){assert.ok(r[0]<=r[1]);const p=out.at(-1);if(p&&r[0]<=p[1]+1)p[1]=Math.max(p[1],r[1]);else out.push([...r]);}return out;};
function kernelRange(e){
 if(typeof e==="string")return range(e);
 if(e?.prefix){assert.deepEqual(Object.keys(e),["prefix"]);assert.deepEqual(Object.keys(e.prefix).sort(),["addr","len"]);return range(e.prefix.addr+"/"+e.prefix.len);}
 if(e?.range){assert.deepEqual(Object.keys(e),["range"]);assert.equal(e.range.length,2);return[e.range[0],e.range[1]].map(ip);}
 throw Error("unexpected kernel element");
}
const pin=x=>assert.match(x??"",/^[0-9a-f]{64}$/);
const freeze=x=>{if(x&&typeof x==="object"){for(const v of Object.values(x))freeze(v);Object.freeze(x);}return x;};
export function requireFresh(review,now=Date.now()){
 assert.ok(Number.isSafeInteger(now)&&now>=review.reviewedAt&&now<review.expiresAt,"stale or rollback snapshot");
}
export function reviewManifest(raw,pins){
 const reviewedAt=Date.now();
 for(const k of ["manifest","dns","policy","kernel"])pin(pins[k]);
 assert.ok(Buffer.byteLength(raw)<=65536);assert.equal(sha(raw),pins.manifest);
 const m=JSON.parse(raw);assert.deepEqual(Object.keys(m).sort(),["dnsApproval","expectedKernel","schema"]);
 assert.equal(m.schema,"ai-office-guard-validation.v1");
 // Compiler validates exact approved DNS shape, time window, endpoint equality and deny inventory.
 compileFixedDns({enabled:true},m.dnsApproval);
 assert.equal(calculateDnsReviewDigest(m.dnsApproval),pins.dns);
 const endpoints=m.dnsApproval.targets.flatMap(t=>t.addresses), a=m.dnsApproval.endpointApproval;
 const policy=renderEgressPolicy({enabled:true,quicEndpoints:endpoints,resolverIPv4:null},a);
 assert.equal(policy.sha256,pins.policy);
 const expected=m.expectedKernel;
 assert.equal(sha(canonical(expected)),pins.kernel);
 // Independently specified exact chain/rule skeleton from reviewed source. Only two sets differ.
 const template=reviewedExpectedKernel();
 const local=expected.find(x=>x.set?.name==="local_deny4")?.set?.elem;
 assert.ok(Array.isArray(local));
 assert.deepEqual(normalize(local.map(kernelRange)),normalize([...a.hostIPv4,...a.gatewayIPv4,...a.lanCIDRs,...a.localCIDRs].map(range)));
 template.find(x=>x.set?.name==="local_deny4").set.elem=local;
 template.find(x=>x.set?.name==="tunnel4").set.elem=[...endpoints].sort((x,y)=>ip(x)-ip(y));
 assert.deepEqual(expected,template);
 const review=freeze({policy:policy.policy,expected,reviewedAt,expiresAt:m.dnsApproval.expiresAt});
 requireFresh(review);return review;
}
export function verifyKernel(value,review,pinned){
 pin(pinned);assert.deepEqual(Object.keys(value),["nftables"]);
 assert.ok(value.nftables[0]?.metainfo && Object.keys(value.nftables[0]).length===1);
 const actual=value.nftables.slice(1).map(entry=>{const keys=Object.keys(entry);assert.equal(keys.length,1);const [k]=keys;const {handle,...semantic}=entry[k];assert.ok(Number.isSafeInteger(handle)&&handle>0);return{[k]:semantic};});
 assert.deepEqual(actual,review.expected);
 assert.equal(sha(canonical(actual)),pinned);
}
const isMain=process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1]);
if(isMain&&process.env.AI_OFFICE_INTERNAL_GUARD_VALIDATION==="true"){
 try{
  assert.equal(process.getuid(),0);assert.equal(process.argv.length,2);
  const raw=readFileSync(0,"utf8");
  const pins={manifest:process.env.APPROVED_MANIFEST_SHA,dns:process.env.APPROVED_DNS_SHA,policy:process.env.APPROVED_POLICY_SHA,kernel:process.env.APPROVED_KERNEL_SHA};
  const review=reviewManifest(raw,pins);
  const run=(args,input)=>{const r=spawnSync("/usr/sbin/nft",args,{encoding:"utf8",timeout:5000,maxBuffer:1024*1024,...(input===undefined?{}:{input})});assert.equal(r.status,0,"nft refused");return r.stdout;};
  const old = JSON.parse(run(["-j", "list", "ruleset"])).nftables.filter(x => !x.metainfo);
  if (old.length) {
    const exact = (value, expected) => assert.deepEqual(Object.keys(value).filter(k => k !== "handle").sort(), expected.sort());
    const tables = old.filter(x => x.table).map(x => x.table);
    assert.equal(tables.length, 1);
    exact(tables[0], ["family", "name"]);
    assert.equal(tables[0].family, "ip"); assert.equal(tables[0].name, "nat");
    const chains = old.filter(x => x.chain).map(x => x.chain);
    assert.deepEqual(chains.map(c => c.name).sort(), ["DOCKER_OUTPUT", "DOCKER_POSTROUTING", "OUTPUT", "POSTROUTING"]);
    for (const c of chains) {
      assert.equal(c.family, "ip"); assert.equal(c.table, "nat");
      if (c.name.startsWith("DOCKER_")) exact(c, ["family", "table", "name"]);
      else {
        exact(c, ["family", "table", "name", "type", "hook", "prio", "policy"]);
        assert.equal(c.type, "nat"); assert.equal(c.policy, "accept");
        assert.equal(c.hook, c.name.toLowerCase());
        assert.equal(c.prio, c.name === "OUTPUT" ? -100 : 100);
      }
    }
    const rules = old.filter(x => x.rule).map(x => x.rule);
    assert.equal(old.length, 1 + 4 + 6); assert.equal(rules.length, 6);
    const signatures = [];
    const match = (protocol, field, right) => ({ match: { op: "==", left: { payload: { protocol, field } }, right } });
    for (const r of rules) {
      exact(r, ["family", "table", "chain", "expr"]);
      assert.equal(r.family, "ip"); assert.equal(r.table, "nat");
      const expr = r.expr.filter(e => !e.counter);
      if (r.chain === "OUTPUT" || r.chain === "POSTROUTING") {
        assert.deepEqual(expr, [match("ip", "daddr", "127.0.0.11"), { jump: { target: "DOCKER_" + r.chain } }]);
        signatures.push(r.chain);
      } else {
        const output = r.chain === "DOCKER_OUTPUT";
        assert.ok(output || r.chain === "DOCKER_POSTROUTING");
        const protocol = expr[1]?.match?.left?.payload?.protocol;
        const port = expr[1]?.match?.right;
        assert.ok(["tcp", "udp"].includes(protocol)); assert.ok(output ? port === 53 : Number.isInteger(port) && port > 1023 && port <= 65535);
        assert.deepEqual(expr, [match("ip", output ? "daddr" : "saddr", "127.0.0.11"), match(protocol, output ? "dport" : "sport", port), { xt: { type: "target", name: output ? "DNAT" : "SNAT" } }]);
        signatures.push(r.chain + ":" + protocol);
      }
    }
    assert.deepEqual(signatures.sort(), ["DOCKER_OUTPUT:tcp", "DOCKER_OUTPUT:udp", "DOCKER_POSTROUTING:tcp", "DOCKER_POSTROUTING:udp", "OUTPUT", "POSTROUTING"]);
  }
  run(["-c","-f","-"],review.policy);requireFresh(review);run(["-f","-"],review.policy);
  verifyKernel(JSON.parse(run(["-j","list","table","inet","ai_office_ingress"])),review,pins.kernel);requireFresh(review);
  process.stdout.write("internal_guard_exact_validated "+pins.kernel+"\n");
 }catch{process.stderr.write("internal_guard_refused\n");process.exit(1);}
}else if(isMain){
 process.stdout.write("internal_guard_validation_disabled\n");
}
