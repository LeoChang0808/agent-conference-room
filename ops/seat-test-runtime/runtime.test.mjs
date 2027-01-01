// Offline checks of the operational Test runtime: owner-only files, the kill
// switch file, the Unix socket link, the host operator's fixed docker argv, the
// compose topology (no ports, internal networks, volume matrix, ingress off),
// the Docker copy graph and the recovery script's "remove nothing" rule.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRoom, configText, killSwitchAt, newLinkKey, newPassword, ownerDirectory, readConfig, readOwnerFile,
  readOwnerFileStrict, setKill, writeOwnerFile } from "./files.mjs";
import { listenOnSocket, socketTransport } from "./link.mjs";
import { composeArgs } from "./ops.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const scratch = () => mkdtempSync(join(tmpdir(), "seat-runtime-test-"));
const code = async promise => { try { await promise; return "ok"; } catch (error) { return error.code; } };
const compose = JSON.parse(readFileSync(join(here, "compose.json"), "utf8"));
const services = compose.services;

test("owner files are 0600 in 0700 directories, written once, and refused when unsafe", async () => {
  const dir = join(scratch(), "secrets");
  await ownerDirectory(dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const file = join(dir, "password");
  const password = newPassword();
  await writeOwnerFile(file, password);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readOwnerFile(file), password);
  assert.equal(await code(writeOwnerFile(file, "again")), "EEXIST");
  chmodSync(file, 0o640);
  assert.equal(await code((async () => readOwnerFile(file))()), "E_SECRET_UNSAFE");
  chmodSync(file, 0o600);
  const link = join(dir, "alias");
  symlinkSync(file, link);
  assert.equal(await code(readOwnerFileStrict(link)), "E_SECRET_UNSAFE");
  assert.equal(await code((async () => readOwnerFile(join(dir, "missing")))()), "E_SECRET_MISSING");
  const key = newLinkKey();
  assert.match(key.keyId, /^svc-seat-test-[0-9a-f]{8}$/);
  assert.equal(Buffer.from(key.secret, "base64url").length, 32);
});

test("the room must be a Test room and the config is checked before use", async () => {
  assert.throws(() => checkRoom({ officeId: "office-prod", roomId: "room-test-a" }), { code: "E_ROOM_INVALID" });
  assert.throws(() => checkRoom({ officeId: "office-test-a", roomId: "room-a" }), { code: "E_ROOM_INVALID" });
  const dir = scratch();
  const config = join(dir, "config.json");
  assert.equal(await code(readConfig(config)), "E_NOT_INITIALIZED");
  await writeOwnerFile(config, configText({ officeId: "office-test-a", roomId: "room-test-a" }));
  assert.deepEqual(await readConfig(config), { environment: "test", officeId: "office-test-a", roomId: "room-test-a" });
  const bad = join(dir, "bad.json");
  await writeOwnerFile(bad, JSON.stringify({ schema: "other", officeId: "office-test-a", roomId: "room-test-a" }));
  assert.equal(await code(readConfig(bad)), "E_CONFIG_UNSAFE");
});

test("the kill switch is a file: present or unreadable means engaged", async () => {
  const dir = join(scratch(), "control");
  await ownerDirectory(dir);
  const engaged = killSwitchAt(dir);
  assert.equal(engaged(), false);
  await setKill(dir, true);
  assert.equal(engaged(), true);
  await setKill(dir, false);
  assert.equal(engaged(), false);
  chmodSync(dir, 0o000);
  if (process.getuid() !== 0) assert.equal(engaged(), true);
  chmodSync(dir, 0o700);
  assert.equal(killSwitchAt(join(dir, "missing-directory"))(), true);
});

test("the socket link is owner-only, refuses a foreign path and never dials TCP", async t => {
  const dir = join(scratch(), "link");
  const socket = join(dir, "core.sock");
  const server = createServer((request, response) => response.end(request.headers.host));
  await listenOnSocket(server, socket);
  t.after(() => server.close());
  assert.equal(statSync(socket).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const host = await new Promise((done, fail) => {
    const request = socketTransport(socket)({ hostname: "203.0.113.9", port: 9, method: "GET", path: "/",
      headers: { host: "core.link" }, agent: false, setHost: false }, response => {
      let body = "";
      response.on("data", chunk => { body += chunk; }).on("end", () => done(body));
    });
    request.on("error", fail).end();
  });
  assert.equal(host, "core.link");
  const other = join(scratch(), "taken");
  writeFileSync(other, "not a socket");
  assert.equal(await code(listenOnSocket(createServer(), other)), "E_SOCKET_PATH_TAKEN");
});

test("the host operator maps each command to one fixed docker argv and nothing else", () => {
  const file = "/c.json";
  const base = ["compose", "-f", file, "-p", "ai-office-seat-test"];
  assert.deepEqual(composeArgs(["start"], { composeFile: file }),
    [[...base, "--profile", "seat-test", "up", "-d", "--wait", "postgres", "core", "mcp-gateway"]]);
  assert.deepEqual(composeArgs(["--project", "ai-office-ops-test-1", "kill", "off"], { composeFile: file }),
    [["compose", "-f", file, "-p", "ai-office-ops-test-1", "--profile", "operator", "run", "--rm", "-T", "operator", "kill", "off"]]);
  assert.deepEqual(composeArgs(["seat", "issue", "grok", "24"], { composeFile: file }),
    [[...base, "--profile", "operator", "run", "--rm", "-T", "operator", "seat", "issue", "grok", "24"]]);
  assert.equal(composeArgs(["restart"], { composeFile: file }).length, 2);
  for (const bad of [[], ["down"], ["down", "-v"], ["start", "-v"], ["seat", "issue", "dot", "25"], ["seat", "issue", "eve", "1"],
    ["kill", "maybe"], ["init", "--office", "x"], ["--project", "Bad Name", "start"], ["--project"], ["exec", "core", "sh"]]) {
    assert.equal(composeArgs(bad, { composeFile: file }), null, JSON.stringify(bad));
  }
  const words = ["build", "start", "stop", "restart", "status", "reconcile", "reset-all"]
    .flatMap(command => composeArgs([command], { composeFile: file })).flat();
  for (const word of ["down", "-v", "rm", "--volumes", "--publish", "-p8080", "exec", "--service-ports"]) {
    assert.equal(words.includes(word), false, word);
  }
});

test("compose: no host ports, internal networks, gateway off by default, explicit starts only", () => {
  assert.deepEqual(Object.keys(services).sort(), ["core", "mcp-gateway", "operator", "postgres", "probe"]);
  for (const [name, service] of Object.entries(services)) {
    for (const key of ["ports", "expose", "network_mode", "privileged", "devices", "extra_hosts", "env_file", "secrets", "pid", "ipc"]) {
      assert.equal(service[key], undefined, `${name}.${key}`);
    }
    assert.equal(service.image, "ai-office-seat-test-runtime:local", name);
    assert.equal(service.pull_policy, "never", name);
    assert.equal(service.read_only, true, name);
    assert.equal(service.user, "999:999", name);
    assert.deepEqual(service.cap_drop, ["ALL"], name);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"], name);
    assert.equal(service.restart, "no", name);
    assert.ok(Array.isArray(service.profiles) && service.profiles.length === 1, name);
    const env = service.environment ?? {};
    assert.deepEqual(Object.keys(env), name === "mcp-gateway" ? ["AI_OFFICE_GATEWAY_ENABLED"] : [], name);
  }
  assert.equal(services["mcp-gateway"].environment.AI_OFFICE_GATEWAY_ENABLED, "false");
  for (const network of Object.values(compose.networks)) assert.equal(network.internal, true);
  const nets = name => Array.isArray(services[name].networks) ? services[name].networks : Object.keys(services[name].networks);
  assert.deepEqual(nets("postgres"), ["db"]);
  assert.deepEqual(nets("core"), ["db"]);
  assert.deepEqual(nets("mcp-gateway"), ["edge"]);
  assert.deepEqual(nets("operator"), ["db"]);
  assert.deepEqual(nets("probe"), ["edge"]);
  assert.deepEqual(services.operator.profiles, ["operator"]);
  assert.deepEqual(services.probe.profiles, ["probe"]);
  const override = JSON.parse(readFileSync(join(here, "compose.gateway-enabled.json"), "utf8"));
  assert.deepEqual(override, { services: { "mcp-gateway": { environment: { AI_OFFICE_GATEWAY_ENABLED: "true" } } } });
});

test("compose: each secret boundary is its own volume, mounted read-only where only read", () => {
  const mounts = name => Object.fromEntries((services[name].volumes ?? []).map(entry => {
    const [source, target, mode = "rw"] = entry.split(":");
    return [source, `${target}:${mode}`];
  }));
  assert.deepEqual(mounts("postgres"), { pgdata: "/var/lib/postgresql/data:rw" });
  assert.deepEqual(mounts("core"), { checkpoint: "/state:ro", "db-secret": "/secrets/db:ro", "link-secret": "/secrets/link:ro",
    control: "/control:ro", link: "/link:rw" });
  assert.deepEqual(mounts("mcp-gateway"), { "link-secret": "/secrets/link:ro", control: "/control:ro", link: "/link:rw" });
  assert.deepEqual(mounts("operator"), { pgdata: "/var/lib/postgresql/data:rw", checkpoint: "/state:rw",
    "db-secret": "/secrets/db:rw", "link-secret": "/secrets/link:rw", control: "/control:rw" });
  assert.deepEqual(mounts("probe"), {});
  for (const name of ["pgdata", "checkpoint", "db-secret", "link-secret", "control"]) {
    assert.equal(compose.volumes[name].driver_opts, undefined, name);
  }
  assert.equal(compose.volumes.link.driver_opts.type, "tmpfs");
  assert.match(compose.volumes.link.driver_opts.o, /uid=999,gid=999,mode=0700/);
});

test("the Dockerfile copies and the dockerignore allows exactly the role import graph", () => {
  const seen = new Set(), queue = [join(here, "role.mjs")];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) queue.push(resolve(dirname(file), match[1]));
    for (const match of source.matchAll(/new URL\("(\.[^"]+)", import\.meta\.url\)/g)) seen.add(resolve(dirname(file), match[1]));
  }
  const graph = [...seen].map(file => relative(repo, file)).sort();
  assert.ok(graph.includes("cloudflare-room/schema/office-room-storage-postgres.sql"));
  for (const file of graph) assert.ok(existsSync(join(repo, file)), file);
  const dockerfile = readFileSync(join(here, "Dockerfile"), "utf8");
  const copied = [...dockerfile.matchAll(/^COPY (?!--from)(\S+) \1$/gm)].map(match => match[1]).sort();
  assert.deepEqual(copied, graph);
  const allowed = readFileSync(join(here, "Dockerfile.dockerignore"), "utf8").split("\n").filter(line => line.startsWith("!"))
    .map(line => line.slice(1)).sort();
  assert.deepEqual(allowed, [...graph, "ops/seat-test-runtime/Dockerfile", "tests/portable-pg/package-lock.json",
    "tests/portable-pg/package.json"].sort());
  const pinned = readFileSync(join(repo, "tests/portable-pg/Dockerfile"), "utf8");
  for (const image of dockerfile.match(/^FROM \S+/gm)) assert.ok(pinned.includes(image), image);
  assert.match(dockerfile, /chown 999:999 \/state \/secrets\/db \/secrets\/link \/control \/link/);
  assert.match(dockerfile, /chmod 0700 \/state \/secrets\/db \/secrets\/link \/control \/link/);
  assert.match(dockerfile, /^USER 999:999$/m);
});

test("the recovery script uses a disposable project and removes nothing", () => {
  const script = readFileSync(join(here, "docker-recovery.mjs"), "utf8");
  assert.match(script, /"ai-office-ops-test-" \+ randomBytes\(4\)/);
  for (const word of ['"down"', '"rm"', '"prune"', '"volume"', '"-p", "8', "--publish", "unlinkSync", "rmSync", "console.log(bearers",
    "process.env"]) {
    assert.equal(script.includes(word), false, word);
  }
  assert.match(script, /"--network", "none"/);
  assert.match(script, /seat_runtime_test_volumes_kept/);
});
