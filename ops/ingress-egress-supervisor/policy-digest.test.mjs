import assert from "node:assert/strict";
import test from "node:test";
import { policyDigest } from "./policy-digest.mjs";
const set = name => ({set:{name,elem:[]}});
const fixture = () => ({nftables:[
  {metainfo:{version:"synthetic"}},{table:{family:"inet",name:"ai_office_ingress",handle:1}},
  ...["forward","input","output"].map(name=>({chain:{name,family:"inet",table:"ai_office_ingress",policy:"drop"}})),
  ...["forbidden4","local_deny4","resolver4","tunnel4"].map(set),
  {rule:{chain:"output",handle:1,expr:[{counter:{packets:0,bytes:0}},{drop:null}]}}
]});
test("digest ignores only dynamic handles/counters/metainfo, detects added/changed/reordered rule semantics",()=>{
  const a=fixture(), b=structuredClone(a);
  b.nftables[0].metainfo.version="other";
  const rule=b.nftables.at(-1).rule;
  rule.handle=2;rule.expr[0].counter.packets=20;rule.expr[0].counter.bytes=42;
  assert.equal(policyDigest(b),policyDigest(a));
  rule.expr.reverse();assert.notEqual(policyDigest(b),policyDigest(a));
  rule.expr.reverse();assert.equal(policyDigest(b),policyDigest(a));
  rule.expr.push({accept:null});assert.notEqual(policyDigest(b),policyDigest(a));
});
test("missing table, non-drop chain or nonempty endpoint set refuses digest",()=>{
  const a=fixture();a.nftables[2].chain.policy="accept";assert.throws(()=>policyDigest(a));
  const b=fixture();b.nftables.find(x=>x.set?.name==="tunnel4").set.elem=["192.0.2.1"];assert.throws(()=>policyDigest(b));
  assert.throws(()=>policyDigest({nftables:[]}));
});
