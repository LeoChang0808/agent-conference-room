import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {reviewManifest,verifyKernel,requireFresh} from "./guard-validation.mjs";
import {calculateDnsReviewDigest} from "./preflight.mjs";
import {renderEgressPolicy} from "../connector-egress-policy/render.mjs";
import {reviewedExpectedKernel} from "../connector-egress-policy/reviewed-synthetic-fixture.mjs";
const sha=x=>createHash("sha256").update(x).digest("hex");
const canonical=x=>Array.isArray(x)?"["+x.map(canonical).join(",")+"]":x!==null&&typeof x==="object"?"{"+Object.keys(x).sort().map(k=>JSON.stringify(k)+":"+canonical(x[k])).join(",")+"}":JSON.stringify(x);
function fixture(){
 const now=Date.now(),ips=["11.22.33.44","12.23.34.45"];
 const dnsApproval={issuedAt:now-1000,expiresAt:now+60000,ttl:30,srvName:"_v2-origintunneld._tcp.synthetic.invalid",targets:[{name:"r1.synthetic.invalid",priority:1,weight:1,addresses:[ips[0]]},{name:"r2.synthetic.invalid",priority:2,weight:1,addresses:[ips[1]]}],txtName:"features.synthetic.invalid",txt:["fictional"],endpointApproval:{approvedQuicEndpoints:ips,approvedResolverIPv4:null,hostIPv4:["192.168.1.2","13.24.35.46"],gatewayIPv4:["192.168.1.1"],lanCIDRs:["192.168.1.0/24","13.24.35.0/24"],localCIDRs:["172.20.0.0/16"]}};
 const x={schema:"ai-office-guard-validation.v1",dnsApproval,expectedKernel:reviewedExpectedKernel()};
 return x;
}
function pins(x){return {manifest:sha(JSON.stringify(x)),dns:calculateDnsReviewDigest(x.dnsApproval),policy:renderEgressPolicy({enabled:true,quicEndpoints:x.dnsApproval.targets.flatMap(t=>t.addresses),resolverIPv4:null},x.dnsApproval.endpointApproval).sha256,kernel:sha(canonical(x.expectedKernel))};}
test("independent exact manifest pins and kernel tuples, no learn; stale/rollback refuse",()=>{
 const x=fixture(),p=pins(x),review=reviewManifest(JSON.stringify(x),p);
 assert.ok(Object.isFrozen(review)&&Object.isFrozen(review.expected));
 const value={nftables:[{metainfo:{version:"fixture"}},...x.expectedKernel.map((e,i)=>{const [k]=Object.keys(e);return{[k]:{...e[k],handle:i+1}}})]};
 verifyKernel(value,review,p.kernel);
 value.nftables.at(-1).rule.expr.push({accept:null});assert.throws(()=>verifyKernel(value,review,p.kernel));
 assert.throws(()=>requireFresh(review,review.expiresAt));assert.throws(()=>requireFresh(review,review.reviewedAt-1));
 const old=Date.now;try{Date.now=()=>x.dnsApproval.expiresAt;assert.throws(()=>reviewManifest(JSON.stringify(x),p));}finally{Date.now=old;}
});
test("altered source or semantic pin, extra rule even if rehashed, deny mismatch and unapproved endpoint fail",()=>{
 let x=fixture(),p=pins(x);
 for(const k of Object.keys(p))assert.throws(()=>reviewManifest(JSON.stringify(x),{...p,[k]:"0".repeat(64)}));
 x=fixture();x.expectedKernel.find(e=>e.set?.name==="local_deny4").set.elem.pop();assert.throws(()=>reviewManifest(JSON.stringify(x),pins(x)));
 x=fixture();x.expectedKernel.push({rule:{chain:"output",expr:[{accept:null}]}});assert.throws(()=>reviewManifest(JSON.stringify(x),pins(x)));
 x=fixture();x.expectedKernel.find(e=>e.set?.name==="tunnel4").set.elem.push("14.25.36.47");assert.throws(()=>reviewManifest(JSON.stringify(x),pins(x)));
 x=fixture();x.token="never";assert.throws(()=>reviewManifest(JSON.stringify(x),pins(x)));
});
