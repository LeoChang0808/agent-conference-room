import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { renderEgressPolicy } from "./render.mjs";
// Fictional public-shaped addresses for pure rendering only. Never contact them.
const fixture = () => ({
  request:{ enabled:true, quicEndpoints:["12.23.34.45","11.22.33.44"], resolverIPv4:null },
  approval:{ approvedQuicEndpoints:["11.22.33.44","12.23.34.45"], approvedResolverIPv4:null,
    hostIPv4:["192.168.1.2","13.24.35.46"],gatewayIPv4:["192.168.1.1"],lanCIDRs:["192.168.1.0/24","13.24.35.0/24"],localCIDRs:["172.20.0.0/16"] }
});
const render = ({request,approval}=fixture()) => renderEgressPolicy(request,approval);
const body = (policy,kind,name) => {
  const m=policy.match(new RegExp(`\\b${kind} ${name} \\{([\\s\\S]*?)\\n    \\}`));assert.ok(m,name);
  return m[1].trim().split("\n").map(x=>x.trim());
};
test("default OFF, reject unauthorized or external DNS, existing compiler is prerequisite",()=>{
  assert.deepEqual(renderEgressPolicy(),{enabled:false,policy:null,sha256:null});
  assert.deepEqual(renderEgressPolicy({enabled:false}),{enabled:false,policy:null,sha256:null});
  assert.throws(()=>renderEgressPolicy(fixture().request),{code:"E_EGRESS_POLICY"});
  let f=fixture();f.request.resolverIPv4=f.approval.approvedResolverIPv4="14.25.36.47";
  assert.throws(()=>render(f),{code:"E_EGRESS_RENDER",reason:"remote_resolver_forbidden"});
  f=fixture();f.request.quicEndpoints[0]="12.23.34.45; accept";
  assert.throws(()=>render(f),{code:"E_EGRESS_POLICY"});
  f=fixture();f.approval.hostIPv4.push("11.22.33.44");assert.throws(()=>render(f),{code:"E_EGRESS_POLICY",reason:"deny_overlap"});
});
test("deterministic exact hosts, disjoint deny union and pinned source digest",()=>{
  const f=fixture(), first=render(f);
  for(const key of ["quicEndpoints"])f.request[key].reverse();
  for(const key of ["approvedQuicEndpoints","hostIPv4","gatewayIPv4","lanCIDRs","localCIDRs"])f.approval[key].reverse();
  assert.deepEqual(render(f),first);
  assert.equal(first.sha256,createHash("sha256").update(first.policy).digest("hex"));
  assert.deepEqual(body(first.policy,"set","tunnel4"),["type ipv4_addr","elements = { 11.22.33.44, 12.23.34.45 }"]);
  assert.deepEqual(body(first.policy,"set","local_deny4"),["type ipv4_addr","flags interval","elements = { 13.24.35.0-13.24.35.255, 172.20.0.0-172.20.255.255, 192.168.1.0-192.168.1.255 }"]);
  assert.deepEqual([...first.policy.matchAll(/\bset\s+(\w+)/g)].map(m=>m[1]),["forbidden4","local_deny4","tunnel4"]);
  assert.ok(Object.isFrozen(first));
});
test("kernel plan only local UDP53, TCP8443 and approved IPv4 UDP7844, hard deny first, no external DNS/TCP fallback",()=>{
  const {policy}=render();
  for(const [name,iface,side,port] of [["input","iifname","saddr","sport"],["output","oifname","daddr","dport"]]){
    const loop=`${iface} "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1`;
    assert.deepEqual(body(policy,"chain",name),[
      `type filter hook ${name} priority filter; policy drop;`,"meta nfproto ipv6 drop","ct state invalid drop",
      `${loop} tcp dport 8443 accept`,`${loop} tcp sport 8443 ct state established accept`,
      `${loop} udp dport 53 accept`,`${loop} udp sport 53 ct state established accept`,
      `ip ${side} @forbidden4 drop`,`ip ${side} @local_deny4 drop`,
      `ip ${side} @tunnel4 udp ${port} 7844${name==="input"?" ct state established":""} accept`
    ]);
  }
  assert.deepEqual(body(policy,"chain","forward"),["type filter hook forward priority filter; policy drop;"]);
  for(const range of ["10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16","172.16.0.0/12","192.0.0.0/24","192.168.0.0/16","224.0.0.0/4","240.0.0.0/4"])
    assert.ok(body(policy,"set","forbidden4")[2].includes(range),range);
  assert.doesNotMatch(policy,/\b(?:flush|delete|include|443|853|resolver4)\b/);
});
