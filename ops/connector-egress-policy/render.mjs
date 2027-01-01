// Pure, source-only review candidate. No runtime, file handling, nft invocation, socket or live enable path.
import { createHash } from "node:crypto";
import { compileEgressEndpointPolicy } from "./policy.mjs";

const OFF = Object.freeze({ enabled: false, policy: null, sha256: null });
const fail = reason => { throw Object.assign(new Error("E_EGRESS_RENDER"), { code: "E_EGRESS_RENDER", reason }); };
// Keep the conservative compiler special-use blanket denial explicit in the kernel plan too.
const SPECIAL = Object.freeze([
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.31.196.0/24",
  "192.52.193.0/24", "192.88.99.0/24", "192.168.0.0/16", "192.175.48.0/24",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"
]);
// Inputs reach these helpers only after the existing compiler's complete plain-data validation.
const number = text => text.split(".").reduce((sum, octet) => 256 * sum + Number(octet), 0);
const dotted = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join(".");
function range(text) {
  const [base, prefix = "32"] = text.split("/");
  const first = number(base);
  return [first, first + 2 ** (32 - Number(prefix)) - 1];
}
// Canonical union: overlapping or adjacent operator deny intervals render as disjoint, sorted
// nft IPv4 interval elements, independent of snapshot ordering, without rounding an address.
function unionRanges(texts) {
  const sorted = texts.map(range).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [first, last] of sorted) {
    const prior = merged.at(-1);
    if (prior && first <= prior[1] + 1) prior[1] = Math.max(prior[1], last);
    else merged.push([first, last]);
  }
  return merged.map(([first, last]) => first === last ? dotted(first) : `${dotted(first)}-${dotted(last)}`);
}

/**
 * Emit an immutable proposal only, after exact independent endpoint approval passes the existing compiler.
 * The enabled plan means render-for-review, NOT apply or live enable. No remote resolver is permitted.
 */
export function renderEgressPolicy(request, approval) {
  const compiled = compileEgressEndpointPolicy(request, approval);
  if (!compiled.enabled) return OFF;
  if (request.resolverIPv4 !== null || approval.approvedResolverIPv4 !== null) fail("remote_resolver_forbidden");
  if (compiled.rules.some(rule => rule.family !== "ipv4" || rule.protocol !== "udp" || rule.port !== 7844)) fail("unexpected_rule");
  const endpoints = compiled.rules.map(rule => rule.destination).sort((a, b) => number(a) - number(b));
  const denied = unionRanges([...approval.hostIPv4, ...approval.gatewayIPv4, ...approval.lanCIDRs, ...approval.localCIDRs]);
  const policy = `# SOURCE-ONLY RENDERED PROPOSAL: NOT APPLIED OR LIVE-ENABLED.
table inet ai_office_ingress {
    set forbidden4 {
        type ipv4_addr
        flags interval
        elements = { ${SPECIAL.join(", ")} }
    }
    set local_deny4 {
        type ipv4_addr
        flags interval
        elements = { ${denied.join(", ")} }
    }
    set tunnel4 {
        type ipv4_addr
        elements = { ${endpoints.join(", ")} }
    }
    chain input {
        type filter hook input priority filter; policy drop;
        meta nfproto ipv6 drop
        ct state invalid drop
        iifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp dport 8443 accept
        iifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp sport 8443 ct state established accept
        iifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 udp dport 53 accept
        iifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 udp sport 53 ct state established accept
        ip saddr @forbidden4 drop
        ip saddr @local_deny4 drop
        ip saddr @tunnel4 udp sport 7844 ct state established accept
    }
    chain output {
        type filter hook output priority filter; policy drop;
        meta nfproto ipv6 drop
        ct state invalid drop
        oifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp dport 8443 accept
        oifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp sport 8443 ct state established accept
        oifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 udp dport 53 accept
        oifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 udp sport 53 ct state established accept
        ip daddr @forbidden4 drop
        ip daddr @local_deny4 drop
        ip daddr @tunnel4 udp dport 7844 accept
    }
    chain forward {
        type filter hook forward priority filter; policy drop;
    }
}
`;
  return Object.freeze({ enabled: true, policy, sha256: createHash("sha256").update(policy).digest("hex") });
}
