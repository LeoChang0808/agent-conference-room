// Static exact review: no DNS packet or external network; preserve baseline policy.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import test from "node:test";
import {policyDigest} from "./policy-digest.mjs";
const source = readFileSync(new URL("../connector-edge/egress-policy.local-dns.proposal.nft", import.meta.url), "utf8");
const policy = source.split("\n").map(x=>x.trim()).filter(x=>x&&!x.startsWith("#")).join("\n");
const body = name => {
 const m = policy.match(new RegExp(`\\bchain ${name} \\{([\\s\\S]*?)\\n\\}`));assert.ok(m,name);return m[1].trim().split("\n");
};
test("only exact IPv4 loopback UDP DNS and TCP relay accepted: no external allow sets or generic loopback",()=>{
 assert.equal(createHash("sha256").update(source).digest("hex"),"6d36f0897a0241b420e6d3066ffb60bfbe0fa699daa20e0765910d583326c0ea");
 assert.deepEqual([...policy.matchAll(/\btable\s+(\w+)\s+(\w+)/g)].map(m=>[m[1],m[2]]),[["inet","ai_office_ingress"]]);
 assert.deepEqual([...policy.matchAll(/\bset\s+(\w+)/g)].map(m=>m[1]).sort(),["forbidden4","local_deny4"]);
 for (const [name,iface,side] of [["input","iifname","saddr"],["output","oifname","daddr"]]) {
   const loop=`${iface} "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1`;
   assert.deepEqual(body(name),[
     `type filter hook ${name} priority filter; policy drop;`,"meta nfproto ipv6 drop","ct state invalid drop",
     `${loop} tcp dport 8443 accept`,`${loop} tcp sport 8443 ct state established accept`,
     `${loop} udp dport 53 accept`,`${loop} udp sport 53 ct state established accept`,
     `ip ${side} @forbidden4 drop`,`ip ${side} @local_deny4 drop`
   ]);
 }
 assert.deepEqual(body("forward"),["type filter hook forward priority filter; policy drop;"]);
 assert.doesNotMatch(policy,/\b(?:flush|delete|include|443|853|7844|tunnel4|resolver4)\b/);
});
test("semantic digest profile refuses external sets, baseline cross-use and unknown profile",()=>{
 const base={nftables:[{table:{family:"inet",name:"ai_office_ingress"}},...["input","output","forward"].map(name=>({chain:{name,family:"inet",table:"ai_office_ingress",policy:"drop"}})),{set:{name:"forbidden4"}},{set:{name:"local_deny4"}}]};
 assert.match(policyDigest(base,"local-dns"),/^[a-f0-9]{64}$/);
 assert.throws(()=>policyDigest(base));
 assert.throws(()=>policyDigest(base,"unexpected"));
 const extra=structuredClone(base);extra.nftables.push({set:{name:"resolver4",elem:[]}});
 assert.throws(()=>policyDigest(extra,"local-dns"));
});
