// Static checks of the seat-fixture topology: Compose file, networks, volumes,
// Dockerfile copy graph and the package-A modules it does not yet copy. No
// Docker, network or database needed.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PENDING_A_MODULES } from "./wiring.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const compose = JSON.parse(readFileSync(join(here, "compose.json"), "utf8"));
const services = compose.services;
const networksOf = name => Array.isArray(services[name].networks) ? services[name].networks : Object.keys(services[name].networks);
const walk = (value, visit, path = []) => {
  visit(value, path);
  if (value !== null && typeof value === "object") for (const [key, child] of Object.entries(value)) walk(child, visit, [...path, key]);
};

test("four roles on the three internal networks; only the gateway meets the harness, only core meets the database", () => {
  assert.deepEqual(Object.keys(services).sort(), ["core", "harness", "mcp-gateway", "postgres"]);
  assert.deepEqual(networksOf("postgres"), ["db"]);
  assert.deepEqual(networksOf("core").sort(), ["core", "db"]);
  assert.deepEqual(networksOf("mcp-gateway").sort(), ["core", "edge"]);
  assert.deepEqual(networksOf("harness"), ["edge"]);
  for (const network of Object.values(compose.networks)) assert.deepEqual(network, { internal: true });
  assert.deepEqual(Object.keys(compose.networks).sort(), ["core", "db", "edge"]);
  // Each bind alias lives on one network only.
  assert.deepEqual(services.core.networks.core.aliases, ["core-gate"]);
  assert.deepEqual(services.core.networks.db, {});
  assert.deepEqual(services["mcp-gateway"].networks.edge.aliases, ["mcp-edge"]);
  assert.deepEqual(services["mcp-gateway"].networks.core, {});
  const shared = (a, b) => networksOf(a).filter(name => networksOf(b).includes(name));
  assert.deepEqual(shared("mcp-gateway", "postgres"), []);
  assert.deepEqual(shared("harness", "core"), []);
  assert.deepEqual(shared("harness", "postgres"), []);
});

test("nothing is published, bound to the host, tunnelled, named or persisted", () => {
  walk(compose, (value, path) => {
    const key = path.at(-1);
    assert.ok(!["ports", "expose", "network_mode", "extra_hosts", "dns", "dns_search", "domainname", "hostname", "secrets",
      "configs", "privileged", "devices", "ipc", "pid", "env_file", "cap_add", "external"].includes(key), path.join("."));
    if (typeof value === "string") {
      assert.ok(!/token|tunnel|cloudflared|oauth|\.com\b|\.dev\b|0\.0\.0\.0|127\.0\.0\.1|^\/(?!tmp|var\/lib\/postgresql\/data|handoff|control)/i
        .test(value) || path.includes("build") || path.includes("healthcheck") || path.includes("tmpfs"), path.join(".") + "=" + value);
    }
  });
  // Every volume is memory-backed and ends with the project.
  assert.deepEqual(Object.keys(compose.volumes).sort(), ["control", "db-handoff", "seat-handoff", "service-handoff"]);
  for (const volume of Object.values(compose.volumes)) {
    assert.deepEqual(volume, { driver: "local", driver_opts: { type: "tmpfs", device: "tmpfs", o: "size=1m,uid=999,gid=999,mode=0700" } });
  }
  for (const service of Object.values(services)) {
    for (const mount of service.volumes) assert.match(mount, /^(db-handoff|seat-handoff|service-handoff|control):\/(handoff\/[a-z]+|control)(:ro)?$/);
    for (const mount of service.tmpfs) assert.match(mount, /^\/(tmp|var\/lib\/postgresql\/data):size=\d+m,mode=0?[0-7]{3,4}(,uid=999,gid=999)?$/);
  }
  assert.deepEqual(services["mcp-gateway"].environment, { AI_OFFICE_GATEWAY_ENABLED: "true" });
  for (const name of ["postgres", "core", "harness"]) assert.equal(services[name].environment, undefined);
});

test("who may read and write each handoff", () => {
  const mounts = name => Object.fromEntries(services[name].volumes.map(mount => {
    const [volume, , mode] = mount.split(":");
    return [volume, mode ?? "rw"];
  }));
  assert.deepEqual(mounts("postgres"), { "db-handoff": "rw" });
  assert.deepEqual(mounts("core"), { "db-handoff": "ro", "seat-handoff": "rw", "service-handoff": "rw", control: "ro" });
  assert.deepEqual(mounts("mcp-gateway"), { "service-handoff": "ro", control: "ro" });
  assert.deepEqual(mounts("harness"), { "seat-handoff": "ro", control: "rw" });
});

test("every role runs locked down behind the fixture profile and waits for the one before it", () => {
  for (const [name, service] of Object.entries(services)) {
    assert.deepEqual(service.profiles, ["seat-fixture"], name);
    assert.equal(service.image, "ai-office-seat-topology-test:local", name);
    assert.equal(service.pull_policy, "never", name);
    assert.deepEqual(service.cap_drop, ["ALL"], name);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"], name);
    assert.equal(service.read_only, true, name);
    assert.equal(service.user, "999:999", name);
    assert.equal(service.restart, "no", name);
    assert.equal(service.init, true, name);
    assert.ok(service.mem_limit && service.pids_limit && service.cpus, name);
  }
  assert.deepEqual(Object.keys(services).filter(name => services[name].build), ["postgres"]);
  assert.deepEqual(services.core.depends_on, { postgres: { condition: "service_healthy" } });
  assert.deepEqual(services["mcp-gateway"].depends_on, { core: { condition: "service_healthy" } });
  assert.deepEqual(services.harness.depends_on, { "mcp-gateway": { condition: "service_healthy" } });
  assert.deepEqual(services.postgres.command, ["postgres"]);
  assert.deepEqual(services["mcp-gateway"].command, ["gateway"]);
});

function localRefs(file) {
  const text = readFileSync(join(repo, file), "utf8");
  const refs = new Set();
  for (const pattern of [/\bimport\s+(?:[^"';]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/g, /\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
    /\bexport\s+[^"';]*?\s+from\s+["'](\.{1,2}\/[^"']+)["']/g, /new URL\(\s*["'](\.{1,2}\/[^"']+\.(?:sql|html|js|mjs))["']\s*,\s*import\.meta\.url/g]) {
    for (const match of text.matchAll(pattern)) refs.add(match[1]);
  }
  return [...refs].map(ref => relative(repo, resolve(repo, dirname(file), ref)));
}

test("the Dockerfile copies and the dockerignore allows exactly the role import graph", () => {
  const seen = new Set(), queue = ["tests/portable-seat-topology/role.mjs"];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (/\.m?js$/.test(file)) queue.push(...localRefs(file));
  }
  // Package A's modules, once they exist in the repository, must be copied too.
  for (const file of PENDING_A_MODULES) if (existsSync(join(repo, file))) seen.add(file);
  const dockerfile = readFileSync(join(here, "Dockerfile"), "utf8");
  const ignore = readFileSync(join(here, "Dockerfile.dockerignore"), "utf8");
  const copied = [...dockerfile.matchAll(/^COPY (?!--from)(\S+) \1$/gm)].map(match => match[1]);
  const allowed = [...ignore.matchAll(/^!(\S+)$/gm)].map(match => match[1]);
  for (const file of seen) assert.ok(existsSync(join(repo, file)), file);
  assert.deepEqual(copied.sort(), [...seen].sort());
  assert.deepEqual(allowed.sort(), [...seen, "tests/portable-seat-topology/Dockerfile", "tests/portable-pg/package.json",
    "tests/portable-pg/package-lock.json"].sort());
  assert.equal(ignore.split("\n")[0], "**");
  // The same pinned images as the existing contract and runtime tests.
  const pinned = readFileSync(join(repo, "tests/portable-pg/Dockerfile"), "utf8");
  for (const from of dockerfile.match(/^FROM \S+/gm)) assert.ok(pinned.includes(from), from);
  assert.match(dockerfile, /^USER 999:999$/m);
  assert.doesNotMatch(dockerfile, /^(EXPOSE|VOLUME|ADD)\b/m);
});
