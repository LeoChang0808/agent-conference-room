import assert from "node:assert/strict";
import test from "node:test";
import { compileEgressEndpointPolicy as compile, POLICY_LIMITS } from "./policy.mjs";

// Synthetic globally shaped numbers, not an approved Cloudflare/IP config.
// No network or resolver is opened by this test.
const endpoints = ["11.22.33.44", "12.34.56.78"];
const resolver = "13.44.55.66";
const approval = () => ({ approvedQuicEndpoints: [...endpoints], approvedResolverIPv4: null,
  hostIPv4: ["192.168.1.5", "14.20.30.40"], gatewayIPv4: ["192.168.1.1"],
  lanCIDRs: ["192.168.1.0/24", "15.20.0.0/16"], localCIDRs: ["172.16.0.0/12"] });
const req = () => ({ enabled: true, quicEndpoints: [...endpoints], resolverIPv4: null });
const packet = (destination, port = 7844, protocol = "udp", family = "ipv4") => ({ family, destination, protocol, port });
const refused = (request, approved, reason) => assert.throws(() => compile(request, approved), { code: "E_EGRESS_POLICY", ...(reason ? { reason } : {}) });

test("default OFF emits no rules or accepted packets; malformed enablement refuses", () => {
  for (const value of [undefined, { enabled: false }]) {
    const p = compile(value);
    assert.equal(p.enabled, false);
    assert.deepEqual(p.rules, []);
    assert.equal(p.allows(packet(endpoints[0])), false);
  }
  for (const value of [null, {}, { enabled: "true" }, { enabled: false, quicEndpoints: endpoints }, { ...req(), extra: true }]) refused(value, approval());
  refused(req(), undefined, "approval_shape");
});
test("exact approved IPv4 set allows UDP7844 only, not TCP, generic 443, DNS, IPv6 or other address", () => {
  const input = req(); input.quicEndpoints.reverse();
  const p = compile(input, approval());
  assert.equal(p.enabled, true);
  assert.equal(p.rules.length, 2);
  for (const ip of endpoints) assert.equal(p.allows(packet(ip)), true);
  for (const v of [packet(endpoints[0], 7844, "tcp"), packet(endpoints[0], 443, "tcp"), packet(endpoints[0], 443),
    packet(endpoints[0], 53), packet(endpoints[0], 53, "tcp"), packet(resolver), packet(resolver, 53),
    packet("::ffff:11.22.33.44", 7844, "udp", "ipv6"), packet("11.22.33.45"), packet("localhost"),
    packet("192.168.1.1"), packet("127.0.0.1"), packet(endpoints[0], "7844"), { ...packet(endpoints[0]), extra: true }]) {
    assert.equal(p.allows(v), false, JSON.stringify(v));
  }
  assert.equal(Object.isFrozen(p.rules), true);
  assert.equal(Object.isFrozen(p.rules[0]), true);
  input.quicEndpoints.push(resolver);
  assert.equal(p.allows(packet(resolver)), false, "later input mutation cannot grant access");
});
test("reject entire bad set: duplicates, unapproved, missing, broad and noncanonical", () => {
  for (const v of [[], [endpoints[0]], [...endpoints, resolver], [endpoints[0], endpoints[0]],
    ["11.22.33.0/24", endpoints[1]], ["11.22.33.44/32", endpoints[1]], ["11.22.033.44", endpoints[1]],
    ["0x0b16212c", endpoints[1]], ["11.22.33.44 ", endpoints[1]], ["::ffff:11.22.33.44", endpoints[1]],
    ["11.22.33", endpoints[1]], ["11.22.33.256", endpoints[1]], Array(2)]) refused({ ...req(), quicEndpoints: v }, approval());
  refused(req(), { ...approval(), approvedQuicEndpoints: [...endpoints, endpoints[0]] });
  refused(req(), { ...approval(), approvedQuicEndpoints: Array.from({ length: POLICY_LIMITS.endpoints + 1 }, (_, i) => "17.18.19." + (i+1)) });
});
test("special use IPv4 blocked even if operator snapshot and requested set both contain it", () => {
  const forbidden = ["0.1.2.3","10.1.2.3","100.64.1.2","127.0.0.1","169.254.169.254","172.16.0.1","192.0.0.8",
    "192.0.2.9","192.31.196.1","192.52.193.1","192.88.99.1","192.168.0.1","192.175.48.1",
    "198.18.0.1","198.51.100.1","203.0.113.1","224.0.0.1","240.0.0.1","255.255.255.255"];
  for (const ip of forbidden) refused({ ...req(), quicEndpoints: [ip] }, { ...approval(), approvedQuicEndpoints: [ip] }, "approved_endpoint");
});
test("explicit host, gateway, routed public LAN and local CIDR take precedence; required deny inventory", () => {
  for (const extra of [{hostIPv4:[endpoints[0]]}, {gatewayIPv4:[endpoints[0]]}, {lanCIDRs:["11.22.0.0/16"]},
    {localCIDRs:["12.34.56.0/24"]}, {localCIDRs:["0.0.0.0/0"]}]) refused(req(), { ...approval(), ...extra }, "deny_overlap");
  for (const extra of [{hostIPv4:[]}, {gatewayIPv4:[]}, {lanCIDRs:[]}, {localCIDRs:[]},
    {lanCIDRs:["11.22.33.17/24"]}, {localCIDRs:["::/0"]}, {localCIDRs:["192.168.1.0/033"]},
    {hostIPv4:["192.168.1.5", "192.168.1.5"]}]) refused(req(), { ...approval(), ...extra });
});
test("optional separate controlled resolver only exact UDP53; no second resolver or TCP fallback", () => {
  const p=compile({ ...req(), resolverIPv4:resolver }, { ...approval(), approvedResolverIPv4:resolver });
  assert.equal(p.rules.length,3);
  assert.equal(p.allows(packet(resolver,53)),true);
  for (const v of [packet(resolver,53,"tcp"),packet(resolver,853,"tcp"),packet(resolver,443,"tcp"),packet(resolver),
    packet("16.1.2.3",53),packet("127.0.0.11",53),packet(endpoints[0],53),packet("::1",53,"udp","ipv6")]) assert.equal(p.allows(v),false);
  refused({ ...req(), resolverIPv4:resolver },approval(),"resolver_mismatch");
  for(const ip of [endpoints[0],"192.168.1.1","127.0.0.11","14.20.30.40","15.20.3.4","13.44.55.0/24","::1"]) {
    refused({ ...req(), resolverIPv4:ip },{ ...approval(),approvedResolverIPv4:ip },"resolver_overlap_or_invalid");
  }
  refused({ ...req(), resolverIPv4:[resolver,"16.1.2.3"] },{ ...approval(),approvedResolverIPv4:resolver });
});
test("unknowns, getters, prototype and unapproved JSON fields fail closed", () => {
  refused({ ...req(),protocol:"tcp" },approval());
  refused(req(),{ ...approval(),fallback:"8.8.8.8" });
  refused(Object.assign(Object.create(null),req()),approval());
  refused({ ...req(),get resolverIPv4(){throw new Error("not called");} },approval(),"request_shape");
  const p=compile(req(),approval());
  assert.equal(p.allows({ ...packet(endpoints[0]),get port(){throw new Error("not called");} }),false);
  assert.equal(p.allows(null),false);
});
