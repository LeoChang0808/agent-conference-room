// Static review only: no docker invocation, nft parser/kernel, capabilities, network or credential.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const compose = JSON.parse(read("compose.https-relay-preflight.json"));
const policy = read("egress-policy.proposal.nft").split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#")).join("\n");
const body = (kind, name) => {
  const match = policy.match(new RegExp(`\\b${kind} ${name} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, name);
  return match[1].trim().split("\n").map(line => line.trim());
};

test("source-only preflight can neither create an uplink nor pass its prerequisite", () => {
  assert.deepEqual(Object.keys(compose).sort(), ["name", "services"]);
  assert.equal(compose.name, "ai-office-ingress-preflight-source-only");
  assert.deepEqual(Object.keys(compose.services).sort(), ["connector-relay", "egress-guard"]);
  const { "egress-guard": guard, "connector-relay": relay } = compose.services;
  for (const service of [guard, relay]) {
    assert.deepEqual(service.profiles, ["ingress-preflight-disabled"]);
    assert.deepEqual(service.cap_drop, ["ALL"]);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"]);
    assert.equal(service.user, "65532:65532");
    assert.equal(service.read_only, true);
    assert.equal(service.restart, "no");
    assert.equal(service.pull_policy, "never");
    assert.equal(service.platform, "linux/arm64");
    for (const key of ["cap_add", "ports", "expose", "privileged", "volumes", "secrets", "networks", "dns", "extra_hosts", "devices", "build", "pid", "ipc"])
      assert.equal(Object.hasOwn(service, key), false, key);
  }
  assert.equal(guard.network_mode, "none");
  assert.equal(relay.network_mode, "service:egress-guard");
  assert.deepEqual(relay.depends_on, { "egress-guard": { condition: "service_healthy" } });
  const common = ["image", "platform", "pull_policy", "profiles", "user", "network_mode", "cap_drop", "security_opt", "read_only", "restart"];
  assert.deepEqual(Object.keys(guard).sort(), [...common, "command", "healthcheck"].sort());
  assert.deepEqual(Object.keys(relay).sort(), [...common, "depends_on", "environment"].sort());
  assert.equal(guard.image, "node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298");
  assert.equal(relay.image, "ai-office/https-relay:face3ae-source-candidate");
  assert.deepEqual(guard.command, ["node", "-e", "process.stderr.write('egress policy not installed; source-only preflight refuses startup\\n'); process.exit(78)"]);
  assert.deepEqual(guard.healthcheck.test, ["CMD", "node", "-e", "process.exit(1)"]);
  assert.deepEqual(relay.environment, { CONNECTOR_RELAY_ENABLED: "false" });
});

test("source policy reserves all endpoint sets empty, with no broad accepts or 443 fallback", () => {
  assert.deepEqual(body("set", "tunnel4"), ["type ipv4_addr", "flags interval"]);
  assert.deepEqual(body("set", "resolver4"), ["type ipv4_addr"]);
  assert.deepEqual(body("set", "local_deny4"), ["type ipv4_addr", "flags interval"]);
  assert.deepEqual([...policy.matchAll(/\btable\s+(\w+)\s+(\w+)/g)].map(m => [m[1], m[2]]), [["inet", "ai_office_ingress"]]);
  assert.deepEqual([...policy.matchAll(/\bset\s+(\w+)/g)].map(m => m[1]).sort(), ["forbidden4", "local_deny4", "resolver4", "tunnel4"]);
  assert.deepEqual([...policy.matchAll(/\bchain\s+(\w+)/g)].map(m => m[1]).sort(), ["forward", "input", "output"]);
  const forbidden = body("set", "forbidden4");
  assert.deepEqual(forbidden.slice(0, 2), ["type ipv4_addr", "flags interval"]);
  for (const subnet of ["10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4"])
    assert.ok(forbidden[2].includes(subnet), subnet);
  assert.doesNotMatch(policy, /\b(?:flush|delete|include|443)\b/);
  assert.deepEqual(body("chain", "output"), [
    "type filter hook output priority filter; policy drop;",
    "meta nfproto ipv6 drop",
    "ct state invalid drop",
    'oifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp dport 8443 accept',
    'oifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp sport 8443 ct state established accept',
    "ip daddr @forbidden4 drop", "ip daddr @local_deny4 drop",
    "ip daddr @tunnel4 tcp dport 7844 accept", "ip daddr @tunnel4 udp dport 7844 accept",
    "ip daddr @resolver4 tcp dport 53 accept", "ip daddr @resolver4 udp dport 53 accept"
  ]);
  assert.deepEqual(body("chain", "input"), [
    "type filter hook input priority filter; policy drop;",
    "meta nfproto ipv6 drop",
    "ct state invalid drop",
    'iifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp dport 8443 accept',
    'iifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp sport 8443 ct state established accept',
    "ip saddr @forbidden4 drop", "ip saddr @local_deny4 drop",
    "ip saddr @tunnel4 tcp sport 7844 ct state established accept", "ip saddr @tunnel4 udp sport 7844 ct state established accept",
    "ip saddr @resolver4 tcp sport 53 ct state established accept", "ip saddr @resolver4 udp sport 53 ct state established accept"
  ]);
  assert.deepEqual(body("chain", "forward"), ["type filter hook forward priority filter; policy drop;"]);
});
