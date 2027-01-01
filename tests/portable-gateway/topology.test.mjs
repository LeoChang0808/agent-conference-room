// Static checks of the real-seat Test topology stub. Nothing is built, started,
// pulled or published: the Compose file is read as JSON, which Compose accepts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const compose = JSON.parse(await readFile(new URL("./compose.json", import.meta.url), "utf8"));
const services = compose.services;
const walk = (value, visit, path = []) => {
  visit(value, path);
  if (value !== null && typeof value === "object") for (const [key, child] of Object.entries(value)) walk(child, visit, [...path, key]);
};

test("three services on three internal networks, and the gateway cannot reach the database", () => {
  assert.deepEqual(Object.keys(services).sort(), ["mcp-gateway", "postgres", "runtime"]);
  assert.deepEqual(services["mcp-gateway"].networks, ["edge", "core"]);
  assert.deepEqual(services.runtime.networks, ["core", "db"]);
  assert.deepEqual(services.postgres.networks, ["db"]);
  assert.deepEqual(Object.keys(compose.networks).sort(), ["core", "db", "edge"]);
  // No tunnel yet, so no network has a way out.
  for (const network of Object.values(compose.networks)) assert.deepEqual(network, { internal: true });
  const shared = (a, b) => services[a].networks.filter(name => services[b].networks.includes(name));
  assert.deepEqual(shared("mcp-gateway", "postgres"), []);
});

test("nothing is published, bound to the host, tunnelled or given a domain or token", () => {
  assert.ok(!Object.keys(services).some(name => /cloudflared|tunnel/i.test(name)));
  walk(compose, (value, path) => {
    const key = path.at(-1);
    assert.ok(!["ports", "expose", "network_mode", "extra_hosts", "dns", "domainname", "hostname", "secrets", "configs",
      "privileged", "devices", "ipc", "pid", "build", "env_file"].includes(key), path.join("."));
    if (typeof value === "string") {
      assert.ok(!/token|tunnel|trycloudflare|\.com\b|\.dev\b|0\.0\.0\.0|127\.0\.0\.1/i.test(value), path.join(".") + "=" + value);
    }
  });
  for (const service of Object.values(services)) {
    for (const name of Object.keys(service.environment ?? {})) assert.ok(!/TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i.test(name), name);
  }
});

test("every service is behind the stub profile, pulls nothing and runs locked down", () => {
  for (const [name, service] of Object.entries(services)) {
    assert.deepEqual(service.profiles, ["topology-stub"], name);
    assert.equal(service.pull_policy, "never", name);
    assert.deepEqual(service.cap_drop, ["ALL"], name);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"], name);
    assert.equal(service.restart, "no", name);
    assert.equal(service.init, true, name);
    assert.ok(service.mem_limit && service.pids_limit && service.cpus, name);
  }
  for (const name of ["mcp-gateway", "runtime"]) {
    assert.equal(services[name].read_only, true);
    assert.equal(services[name].user, "999:999");
    assert.equal(services[name].volumes, undefined);
    assert.match(services[name].image, /:unbuilt$/);
  }
  // The gateway starts disabled; turning it on is a separate, approved step.
  assert.deepEqual(services["mcp-gateway"].environment, { AI_OFFICE_GATEWAY_ENABLED: "false" });
  assert.equal(services.runtime.environment, undefined);
});

test("PostgreSQL keeps its data in a private named volume only", () => {
  assert.deepEqual(services.postgres.volumes, ["office-test-pg:/var/lib/postgresql/data"]);
  assert.deepEqual(compose.volumes, { "office-test-pg": {} });
  assert.match(services.postgres.image, /^docker\.io\/library\/postgres:17\.12-trixie@sha256:[0-9a-f]{64}$/);
  // The same pinned image as the existing contract tests.
  return readFile(new URL("../portable-pg/Dockerfile", import.meta.url), "utf8").then(dockerfile => {
    assert.ok(dockerfile.includes("FROM " + services.postgres.image));
  });
});
