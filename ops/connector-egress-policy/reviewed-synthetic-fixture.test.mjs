import assert from "node:assert/strict";
import test from "node:test";
import {renderReviewedSyntheticFixture,reviewedExpectedKernel,verifyReviewedSyntheticKernel,REVIEWED_SOURCE_SHA,REVIEWED_SEMANTIC_SHA} from "./reviewed-synthetic-fixture.mjs";
const shape=()=>({nftables:[{metainfo:{version:"1.1.3"}},...reviewedExpectedKernel().map((entry,i)=>{const [key]=Object.keys(entry);return {[key]:{...entry[key],handle:i+1}}})]});
test("immutable reviewed source and separate exact semantic pin, no arbitrary caller data",()=>{
 const a=renderReviewedSyntheticFixture(),b=renderReviewedSyntheticFixture({endpoint:"unapproved"});
 assert.deepEqual(a,b);assert.equal(a.sha256,REVIEWED_SOURCE_SHA);
 assert.equal(verifyReviewedSyntheticKernel(shape()),REVIEWED_SEMANTIC_SHA);
});
test("exact kernel readback rejects changed endpoints, deny range, rule, order, extra table/chain/field and chain policy",()=>{
 const change=[
  v=>v.nftables.find(x=>x.set?.name==="tunnel4").set.elem.push("13.24.35.46"),
  v=>v.nftables.find(x=>x.set?.name==="local_deny4").set.elem.pop(),
  v=>v.nftables.find(x=>x.chain?.name==="forward").chain.policy="accept",
  v=>v.nftables.find(x=>x.rule?.chain==="output").rule.expr.push({accept:null}),
  v=>v.nftables.push({table:{family:"inet",name:"extra",handle:123}}),
  v=>v.nftables[2].chain.comment="unexpected",
  v=>{const r=v.nftables.filter(x=>x.rule);const i=v.nftables.indexOf(r[0]),j=v.nftables.indexOf(r[1]);[v.nftables[i],v.nftables[j]]=[v.nftables[j],v.nftables[i]];},
  v=>v.nftables.pop(), v=>v.nftables[1].table.handle=undefined,
  v=>v.nftables.find(x=>x.rule?.chain==="input").rule.expr.unshift({counter:{packets:0,bytes:0}})
 ];
 for(const alter of change){const value=shape();alter(value);assert.throws(()=>verifyReviewedSyntheticKernel(value));}
});
