// Pure, source-only Test endpoint policy. No socket, DNS, file, firewall, subprocess,
// token or runtime imports. The caller must obtain the separate approval snapshot
// from a trusted operator, not from a provider, HTTP request or network discovery.
// The compiler cannot prove an IP belongs to Cloudflare or a resolver is controlled.
export const POLICY_LIMITS = Object.freeze({ endpoints: 20, denyItems: 64 });
const IPV4 = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$/;
const PREFIX = /^(0|[1-9]|[12][0-9]|3[0-2])$/;
const OFF = Object.freeze({ enabled: false, rules: Object.freeze([]), allows: () => false });
const fail = reason => { throw Object.assign(new Error("E_EGRESS_POLICY"), { code: "E_EGRESS_POLICY", reason }); };
function shape(value, keys) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const detail = Object.getOwnPropertyDescriptor(value, key);
      return detail && Object.hasOwn(detail, "value") && detail.enumerable;
    });
}
function ipv4(text) {
  if (typeof text !== "string" || !IPV4.test(text)) return null;
  const units = text.split(".").map(Number);
  if (units.some(unit => unit > 255)) return null;
  return units.reduce((n, unit) => n * 256 + unit, 0);
}
function network(text) {
  if (typeof text !== "string") return null;
  const parts = text.split("/");
  if (parts.length !== 2 || !PREFIX.test(parts[1])) return null;
  const base = ipv4(parts[0]), bits = Number(parts[1]);
  if (base === null) return null;
  const width = 2 ** (32 - bits);
  if (base % width !== 0) return null; // reject host bits silently rounded to a broader prefix
  return { start: base, end: base + width - 1 };
}
// Conservative blanket denial of special-use address blocks, including globally
// reachable exceptions in special-purpose assignments. No public multicast or
// AS112/AMT exception. The operator's local deny snapshot adds routed public LANs.
const SPECIAL = Object.freeze([
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.31.196.0/24",
  "192.52.193.0/24", "192.88.99.0/24", "192.168.0.0/16", "192.175.48.0/24",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
].map(network));
const includes = (ranges, address) => ranges.some(range => address >= range.start && address <= range.end);
function checkedList(value, min, max, parse, reason) {
  if (!Array.isArray(value) || value.length < min || value.length > max) fail(reason);
  const copies = [], seen = new Set();
  // Sparse arrays, accessor properties, extra keys and duplicate entries are not plain JSON arrays.
  if (Reflect.ownKeys(value).length !== value.length + 1) fail(reason);
  for (let i = 0; i < value.length; i++) {
    const detail = Object.getOwnPropertyDescriptor(value, String(i));
    if (!detail || !Object.hasOwn(detail, "value")) fail(reason);
    const original = detail.value;
    const parsed = parse(original);
    if (parsed === null || seen.has(original)) fail(reason);
    seen.add(original);
    copies.push({ original, parsed });
  }
  return copies;
}
const exactAddress = text => {
  const n = ipv4(text);
  return n === null || includes(SPECIAL, n) ? null : n;
};

/**
 * Disabled or omitted request => no rules. Enabled request and a separate,
 * explicit operator approval snapshot must have exactly the documented shape.
 * This emits a reviewable immutable rule plan, NOT firewall installation.
 */
export function compileEgressEndpointPolicy(request, approval) {
  if (request === undefined || (shape(request, ["enabled"]) && request.enabled === false)) return OFF;
  if (!shape(request, ["enabled", "quicEndpoints", "resolverIPv4"]) || request.enabled !== true) fail("request_shape");
  if (!shape(approval, ["approvedQuicEndpoints", "approvedResolverIPv4", "hostIPv4", "gatewayIPv4", "lanCIDRs", "localCIDRs"])) {
    fail("approval_shape");
  }
  const approved = checkedList(approval.approvedQuicEndpoints, 1, POLICY_LIMITS.endpoints, exactAddress, "approved_endpoint");
  const requested = checkedList(request.quicEndpoints, 1, POLICY_LIMITS.endpoints, exactAddress, "requested_endpoint");
  // No silent partial deployment: the complete operator-approved set must match
  // the requested set, independent of order, with no duplicate or CIDR expansion.
  const approvedSet = new Set(approved.map(x => x.original));
  if (requested.length !== approved.length || requested.some(x => !approvedSet.has(x.original))) fail("endpoint_mismatch");
  const deniedHosts = checkedList(approval.hostIPv4, 1, POLICY_LIMITS.denyItems, ipv4, "host_deny");
  const deniedGateways = checkedList(approval.gatewayIPv4, 1, POLICY_LIMITS.denyItems, ipv4, "gateway_deny");
  const deniedLAN = checkedList(approval.lanCIDRs, 1, POLICY_LIMITS.denyItems, network, "lan_deny");
  const deniedLocal = checkedList(approval.localCIDRs, 1, POLICY_LIMITS.denyItems, network, "local_deny");
  const denied = [...SPECIAL,
    ...[...deniedHosts, ...deniedGateways].map(x => ({ start: x.parsed, end: x.parsed })),
    ...[...deniedLAN, ...deniedLocal].map(x => x.parsed),
  ];
  if (requested.some(x => includes(denied, x.parsed))) fail("deny_overlap");
  const rules = requested.map(x => Object.freeze({ family: "ipv4", destination: x.original, protocol: "udp", port: 7844 }));
  // No DNS fallback. At most one separately approved globally routable exact
  // address, no TCP/53, DoH/DoT, host/local resolver or generic UDP/53. A future
  // deployment must independently prove this is a restricted resolver enforcing
  // the approved Tunnel DNS questions; packet allowlisting cannot prove that.
  const resolver = request.resolverIPv4;
  if (resolver !== approval.approvedResolverIPv4) fail("resolver_mismatch");
  if (resolver !== null) {
    const n = exactAddress(resolver);
    if (n === null || includes(denied, n) || approvedSet.has(resolver)) fail("resolver_overlap_or_invalid");
    rules.push(Object.freeze({ family: "ipv4", destination: resolver, protocol: "udp", port: 53 }));
  }
  const immutable = Object.freeze(rules);
  return Object.freeze({
    enabled: true,
    rules: immutable,
    allows(packet) {
      if (!shape(packet, ["family", "destination", "protocol", "port"]) || packet.family !== "ipv4" ||
          packet.protocol !== "udp" || !Number.isSafeInteger(packet.port)) return false;
      const n = exactAddress(packet.destination);
      if (n === null || includes(denied, n)) return false;
      return immutable.some(rule => rule.destination === packet.destination && rule.port === packet.port);
    },
  });
}
