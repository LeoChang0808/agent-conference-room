// One exact fictional fixture only. Not an input/config loader or a live policy selector.
// Expected kernel shape independently specifies all reviewed tuples and order, not readback learning.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { renderEgressPolicy } from "./render.mjs";

export const REVIEWED_SOURCE_SHA = "baeec1e7d000162bd50c712f4679d53155ec9ddcbfab786bbc1e4805f97ef6ac";
const freeze = value => {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};
const fixture = freeze({
  request: { enabled: true, quicEndpoints: ["12.23.34.45", "11.22.33.44"], resolverIPv4: null },
  approval: {
    approvedQuicEndpoints: ["11.22.33.44", "12.23.34.45"], approvedResolverIPv4: null,
    hostIPv4: ["192.168.1.2", "13.24.35.46"], gatewayIPv4: ["192.168.1.1"],
    lanCIDRs: ["192.168.1.0/24", "13.24.35.0/24"], localCIDRs: ["172.20.0.0/16"]
  }
});

export function renderReviewedSyntheticFixture() {
  const plan = renderEgressPolicy(fixture.request, fixture.approval);
  assert.equal(plan.enabled, true);
  assert.equal(plan.sha256, REVIEWED_SOURCE_SHA);
  assert.equal(createHash("sha256").update(plan.policy).digest("hex"), REVIEWED_SOURCE_SHA);
  return plan;
}

const family = "inet", table = "ai_office_ingress";
const prefix = (addr, len) => ({ prefix: { addr, len } });
const match = (payload, right, op = "==") => ({ match: { op, left: payload, right } });
const field = (protocol, name, right) => match({ payload: { protocol, field: name } }, right);
const meta = (key, right) => match({ meta: { key } }, right);
const state = right => match({ ct: { key: "state" } }, right, "in");
const accept = { accept: null }, drop = { drop: null };
const chain = name => ({ chain: { family, table, name, type: "filter", hook: name, prio: 0, policy: "drop" } });
const set = (name, elem, interval) => ({ set: { family, name, table, type: "ipv4_addr", ...(interval ? { flags: ["interval"] } : {}), elem } });
const rule = (chain, expr) => ({ rule: { family, table, chain, expr } });

function rules(name, iface, side) {
  const loop = [meta(iface, "lo"), field("ip", "saddr", "127.0.0.1"), field("ip", "daddr", "127.0.0.1")];
  return [
    rule(name, [meta("nfproto", "ipv6"), drop]),
    rule(name, [state("invalid"), drop]),
    rule(name, [...loop, field("tcp", "dport", 8443), accept]),
    rule(name, [...loop, field("tcp", "sport", 8443), state("established"), accept]),
    rule(name, [...loop, field("udp", "dport", 53), accept]),
    rule(name, [...loop, field("udp", "sport", 53), state("established"), accept]),
    rule(name, [field("ip", side, "@forbidden4"), drop]),
    rule(name, [field("ip", side, "@local_deny4"), drop]),
    rule(name, [field("ip", side, "@tunnel4"), field("udp", name === "input" ? "sport" : "dport", 7844),
      ...(name === "input" ? [state("established")] : []), accept])
  ];
}

// Independent exact reviewed list of nft kernel tuples, in known chain/set/rule order.
// Prefix normalization in nftables 1.1.3 is explicit. A different kernel representation must
// be reviewed; it is not an excuse to accept a broader or learned policy.
const EXPECTED = freeze([
  { table: { family, name: table } },
  chain("input"), chain("output"), chain("forward"),
  set("forbidden4", [
    prefix("0.0.0.0",8), prefix("10.0.0.0",8), prefix("100.64.0.0",10), prefix("127.0.0.0",8),
    prefix("169.254.0.0",16), prefix("172.16.0.0",12), prefix("192.0.0.0",24), prefix("192.0.2.0",24),
    prefix("192.31.196.0",24), prefix("192.52.193.0",24), prefix("192.88.99.0",24), prefix("192.168.0.0",16),
    prefix("192.175.48.0",24), prefix("198.18.0.0",15), prefix("198.51.100.0",24), prefix("203.0.113.0",24),
    prefix("224.0.0.0",4), prefix("240.0.0.0",4)
  ],true),
  set("local_deny4", [prefix("13.24.35.0",24), prefix("172.20.0.0",16), prefix("192.168.1.0",24)],true),
  set("tunnel4", ["11.22.33.44","12.23.34.45"],false),
  ...rules("input", "iifname", "saddr"),
  ...rules("output", "oifname", "daddr")
]);

const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value !== null && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value;
const digest = value => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
export const REVIEWED_SEMANTIC_SHA = "e4a4e39512e668182e520ecc348111e208a778b824c98e798b8662f167e526aa";
assert.equal(digest(EXPECTED), REVIEWED_SEMANTIC_SHA);

/** Exposes a copy of the independent expected rules for tests/review (never mutated at runtime). */
export function reviewedExpectedKernel() { return structuredClone(EXPECTED); }

export function verifyReviewedSyntheticKernel(value) {
  assert.deepEqual(Object.keys(value), ["nftables"]);
  const entries = value.nftables;
  assert.ok(Array.isArray(entries));
  assert.ok(entries[0]?.metainfo && Object.keys(entries[0]).length === 1);
  assert.equal(entries.length, 1 + EXPECTED.length);
  const normalized = entries.slice(1).map(entry => {
    const keys=Object.keys(entry);assert.equal(keys.length,1);
    const [key]=keys;const payload=entry[key];
    assert.ok(payload && typeof payload==="object" && !Array.isArray(payload));
    // Only nft-generated handle is nonsemantic. No expression, counter, field, unknown
    // object, chain, set, element or ordering difference may be ignored.
    assert.ok(Number.isSafeInteger(payload.handle) && payload.handle>0);
    const {handle, ...semantic}=payload;
    return {[key]:semantic};
  });
  assert.deepEqual(normalized, EXPECTED);
  assert.equal(digest(normalized), REVIEWED_SEMANTIC_SHA);
  return REVIEWED_SEMANTIC_SHA;
}
