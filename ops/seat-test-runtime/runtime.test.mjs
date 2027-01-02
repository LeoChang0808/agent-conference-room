// Offline checks of the operational Test runtime: owner-only files, the kill
// switch file, the Unix socket link, the host operator's fixed docker argv, the
// compose topology (no ports, internal networks, volume matrix, ingress off),
// the Docker copy graph and the recovery script's "remove nothing" rule.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRoom, configText, dataDirectory, killSwitchAt, markReady, newLinkKey, newPassword, ownerDirectory, readConfig,
  readOwnerFile, readyAt, setKill, writeOwnerFile } from "./files.mjs";
import { copyData } from "./copy-data.mjs";
import { layout } from "./layout.mjs";
import { listenOnSocket, socketTransport } from "./link.mjs";
import { composeArgs, readClaimCopy, runSteps } from "./ops.mjs";
import { runOperator } from "./operator.mjs";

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
  assert.equal(await code((async () => readOwnerFile(link))()), "E_SECRET_UNSAFE", "a same-owner link is never followed");
  const fifo = join(dir, "fifo");
  execFileSync("mkfifo", ["-m", "0600", fifo]);
  assert.equal(await code((async () => readOwnerFile(fifo))()), "E_SECRET_UNSAFE", "a FIFO neither blocks nor passes");
  const config = join(dir, "config-link.json");
  symlinkSync(file, config);
  assert.equal(await code(readConfig(config)), "E_CONFIG_UNSAFE");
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
  const issue = composeArgs(["seat", "issue", "grok", "24", "--out", "/home/o/grok"], { composeFile: file });
  assert.deepEqual([...issue], [[...base, "--profile", "operator", "run", "--rm", "-T", "operator", "seat", "issue", "grok", "24"]]);
  assert.equal(issue.out, "/home/o/grok");
  assert.equal(composeArgs(["restart"], { composeFile: file }).length, 2);
  const operatorRun = [...base, "--profile", "operator", "run", "--rm", "-T", "operator"];
  assert.deepEqual(composeArgs(["account", "migrate"], { composeFile: file }), [[...operatorRun, "account", "migrate"]]);
  assert.deepEqual(composeArgs(["account", "bind", "--account-office", "office-acct-a", "--account-room", "room-acct-a"], { composeFile: file }),
    [[...operatorRun, "account", "bind", "--account-office", "office-acct-a", "--account-room", "room-acct-a"]]);
  // The plain compose file keeps the Account service disabled; this tool never applies the enable override.
  assert.deepEqual(composeArgs(["account", "start"], { composeFile: file }), [[...base, "--profile", "account", "up", "-d", "--wait", "account"]]);
  assert.deepEqual(composeArgs(["account", "stop"], { composeFile: file }),
    [[...base, "--profile", "account", "--profile", "account-preview", "stop", "account-preview", "account"]]);
  // The preview: the plain compose file only, where it is off and publishes no port.
  assert.deepEqual(composeArgs(["account", "preview", "start"], { composeFile: file }),
    [[...base, "--profile", "account", "--profile", "account-preview", "up", "-d", "--wait", "account-preview"]]);
  assert.deepEqual(composeArgs(["account", "preview", "stop"], { composeFile: file }),
    [[...base, "--profile", "account", "--profile", "account-preview", "stop", "account-preview"]]);
  for (const bad of [["account", "preview"], ["account", "preview", "enable"], ["account", "preview", "start", "18790"],
    ["account", "preview", "start", "--publish"]]) assert.equal(composeArgs(bad, { composeFile: file }), null, JSON.stringify(bad));
  assert.equal(JSON.stringify(composeArgs(["account", "preview", "start"], { composeFile: file })).includes("account-preview.json"), false);
  // One stop also stops the optional Account service; restart starts only the runtime again.
  assert.deepEqual(composeArgs(["stop"], { composeFile: file }),
    [[...base, "--profile", "seat-test", "--profile", "account", "--profile", "account-preview", "stop", "postgres", "core", "mcp-gateway",
      "account", "account-preview"]]);
  assert.deepEqual(composeArgs(["restart"], { composeFile: file })[1],
    [...base, "--profile", "seat-test", "up", "-d", "--wait", "postgres", "core", "mcp-gateway"]);
  assert.deepEqual(composeArgs(["roles", "migrate"], { composeFile: file }),
    [[...base, "--profile", "operator", "run", "--rm", "-T", "operator", "roles", "migrate"]]);
  assert.deepEqual(composeArgs(["account", "roles"], { composeFile: file }),
    [[...base, "--profile", "operator", "run", "--rm", "-T", "operator", "account", "roles"]]);
  assert.deepEqual(composeArgs(["account", "requests", "migrate"], { composeFile: file }),
    [[...base, "--profile", "operator", "run", "--rm", "-T", "operator", "account", "requests", "migrate"]]);
  assert.deepEqual(composeArgs(["account", "triage", "migrate"], { composeFile: file }),
    [[...base, "--profile", "operator", "run", "--rm", "-T", "operator", "account", "triage", "migrate"]]);
  assert.equal(composeArgs(["account", "triage", "enable"], { composeFile: file }), null);
  assert.deepEqual(composeArgs(["account", "meeting-status", "migrate"], { composeFile: file }), [[...operatorRun, "account", "meeting-status", "migrate"]]);
  assert.equal(composeArgs(["account", "meeting-status", "enable"], { composeFile: file }), null);
  assert.deepEqual(composeArgs(["account", "meeting", "migrate"], { composeFile: file }), [[...operatorRun, "account", "meeting", "migrate"]]);
  assert.equal(composeArgs(["account", "meeting", "enable"], { composeFile: file }), null);
  for (const bad of [["account", "requests"], ["account", "requests", "migrate", "x"], ["account", "requests", "enable"]]) {
    assert.equal(composeArgs(bad, { composeFile: file }), null, JSON.stringify(bad));
  }
  for (const bad of [["roles"], ["roles", "drop"], ["roles", "migrate", "x"], ["account", "roles", "x"]]) {
    assert.equal(composeArgs(bad, { composeFile: file }), null, JSON.stringify(bad));
  }
  assert.deepEqual(composeArgs(["owner", "migrate"], { composeFile: file }), [[...operatorRun, "owner", "migrate"]]);
  assert.deepEqual(composeArgs(["owner", "session", "revoke"], { composeFile: file }), [[...operatorRun, "owner", "session", "revoke"]]);
  assert.deepEqual(composeArgs(["owner", "bootstrap", "--account-office", "office-acct-a", "--account-room", "room-acct-a", "--title", "Leo's office"],
    { composeFile: file }), [[...operatorRun, "owner", "bootstrap", "--account-office", "office-acct-a", "--account-room", "room-acct-a",
    "--title", "Leo's office"]]);
  const claim = composeArgs(["owner", "claim", "issue", "2", "--out", "/home/o/claim"], { composeFile: file, random: n => Buffer.alloc(n, 0xab) });
  assert.deepEqual([...claim], [[...base, "--profile", "owner-claim", "run", "--name", "ai-office-seat-test-owner-claim-abababababab",
    "--label", "ai-office.owner-claim-nonce=" + "ab".repeat(16), "-T", "owner-claim", "owner", "claim", "issue", "2"]]);
  assert.deepEqual(claim.claim, { out: "/home/o/claim", container: "ai-office-seat-test-owner-claim-abababababab", project: "ai-office-seat-test",
    nonce: "ab".repeat(16) });
  for (const bad of [["owner"], ["owner", "migrate", "x"], ["owner", "claim", "issue", "9", "--out", "/o"], ["owner", "claim", "issue", "0", "--out", "/o"],
    ["owner", "claim", "issue", "2"], ["owner", "claim", "issue", "2", "--out", "rel"], ["owner", "claim", "issue", "2", "--account-office", "x"],
    ["owner", "session", "revoke", "--account-office", "x"], ["owner", "bootstrap", "--account-office", "office-acct-a", "--account-room", "room-acct-a"],
    ["owner", "bootstrap", "--account-office", "office-acct-a", "--account-room", "room-acct-a", "--title", ""],
    ["owner", "bootstrap", "--account-office", "office-acct-a", "--account-room", "room-acct-a", "--title", "a\nb"],
    ["owner", "bootstrap", "--account-office", "-x", "--account-room", "room-acct-a", "--title", "t"], ["owner", "grant"]]) {
    assert.equal(composeArgs(bad, { composeFile: file }), null, JSON.stringify(bad));
  }
  for (const bad of [["account"], ["account", "enable"], ["account", "bind", "--account-office", "office-acct-a"],
    ["account", "bind", "--account-office", "-x", "--account-room", "room-acct-a"], ["account", "start", "-f"], ["account", "session"]]) {
    assert.equal(composeArgs(bad, { composeFile: file }), null, JSON.stringify(bad));
  }
  assert.equal(JSON.stringify(composeArgs(["account", "start"], { composeFile: file })).includes("account-enabled"), false);
  for (const bad of [[], ["down"], ["down", "-v"], ["start", "-v"], ["seat", "issue", "dot", "25", "--out", "/o"], ["seat", "issue", "eve", "1", "--out", "/o"],
    ["seat", "issue", "dot", "2"], ["seat", "issue", "dot", "2", "--out", "relative"],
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
  assert.deepEqual(Object.keys(services).sort(), ["account", "account-preview", "core", "mcp-gateway", "operator", "owner-claim", "postgres",
    "probe"]);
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
    assert.deepEqual(Object.keys(env), name === "mcp-gateway" ? ["AI_OFFICE_GATEWAY_ENABLED", "AI_OFFICE_TASK_TRIAGE"]
      : name === "core" ? ["AI_OFFICE_TASK_TRIAGE"]
      : name === "account" ? ["AI_OFFICE_ACCOUNT_ENABLED", "AI_OFFICE_ACCOUNT_CLAIM", "AI_OFFICE_ACCOUNT_TASK_REQUESTS",
        "AI_OFFICE_ACCOUNT_PREVIEW_ENABLED", "AI_OFFICE_TASK_TRIAGE"]
      : name === "account-preview" ? ["AI_OFFICE_ACCOUNT_PREVIEW_ENABLED"] : [], name);
  }
  assert.equal(services["mcp-gateway"].environment.AI_OFFICE_GATEWAY_ENABLED, "false");
  assert.equal(services.account.environment.AI_OFFICE_ACCOUNT_ENABLED, "false");
  assert.equal(services.account.environment.AI_OFFICE_ACCOUNT_CLAIM, "false", "The owner's local claim route is off by default");
  assert.equal(services.account.environment.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED, "false", "The preview relay is off by default");
  assert.equal(services.account.environment.AI_OFFICE_ACCOUNT_TASK_REQUESTS, "false", "The owner's task requests are off by default");
  for (const name of ["core", "mcp-gateway", "account"]) assert.equal(services[name].environment.AI_OFFICE_TASK_TRIAGE, "false", name);
  assert.deepEqual(JSON.parse(readFileSync(join(here, "compose.task-triage.json"), "utf8")), { services: Object.fromEntries(
    ["core", "mcp-gateway", "account"].map(name => [name, { environment: { AI_OFFICE_TASK_TRIAGE: "true" } }])) });
  assert.deepEqual(JSON.parse(readFileSync(join(here, "compose.account-task-requests.json"), "utf8")),
    { services: { account: { environment: { AI_OFFICE_ACCOUNT_TASK_REQUESTS: "true" } } } });
  assert.equal(services["account-preview"].environment.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED, "false", "The preview is off by default");
  for (const network of Object.values(compose.networks)) assert.equal(network.internal, true);
  const nets = name => Array.isArray(services[name].networks) ? services[name].networks : Object.keys(services[name].networks);
  assert.deepEqual(nets("postgres"), ["db"]);
  assert.deepEqual(nets("core"), ["db"]);
  assert.deepEqual(nets("mcp-gateway"), ["edge"]);
  assert.deepEqual(nets("operator"), ["db"]);
  assert.deepEqual(nets("probe"), ["edge"]);
  assert.deepEqual(nets("account"), ["db"]);
  assert.deepEqual(nets("owner-claim"), ["db"]);
  assert.deepEqual(nets("account-preview"), ["preview"]);
  for (const name of Object.keys(services)) assert.equal(nets(name).includes("preview"), name === "account-preview", name);
  assert.deepEqual(services["account-preview"].profiles, ["account-preview"]);
  assert.deepEqual(services["owner-claim"].profiles, ["owner-claim"]);
  assert.deepEqual(services["owner-claim"].entrypoint, services.operator.entrypoint);
  assert.deepEqual(services.account.profiles, ["account"]);
  assert.deepEqual(services.operator.profiles, ["operator"]);
  assert.deepEqual(services.probe.profiles, ["probe"]);
  for (const name of ["operator", "owner-claim", "probe"]) assert.deepEqual(services[name].logging, { driver: "none" }, name);
  const override = JSON.parse(readFileSync(join(here, "compose.gateway-enabled.json"), "utf8"));
  assert.deepEqual(override, { services: { "mcp-gateway": { environment: { AI_OFFICE_GATEWAY_ENABLED: "true" } } } });
  const accountOverride = JSON.parse(readFileSync(join(here, "compose.account-enabled.json"), "utf8"));
  assert.deepEqual(accountOverride, { services: { account: { environment: { AI_OFFICE_ACCOUNT_ENABLED: "true" } } } });
  const claimOverride = JSON.parse(readFileSync(join(here, "compose.account-claim.json"), "utf8"));
  assert.deepEqual(claimOverride, { services: { account: { environment: { AI_OFFICE_ACCOUNT_CLAIM: "true" } } } });
});

test("compose: each secret boundary is its own volume, mounted read-only where only read", () => {
  const mounts = name => Object.fromEntries((services[name].volumes ?? []).map(entry => {
    const [source, target, mode = "rw"] = entry.split(":");
    return [source, `${target}:${mode}`];
  }));
  assert.deepEqual(mounts("postgres"), { pgdata: "/var/lib/postgresql/data:rw" });
  assert.deepEqual(mounts("core"), { checkpoint: "/state:ro", "db-core-secret": "/secrets/db-core:ro", "link-secret": "/secrets/link:ro",
    control: "/control:ro", link: "/link:rw" });
  assert.deepEqual(mounts("mcp-gateway"), { "link-secret": "/secrets/link:ro", control: "/control:ro", link: "/link:rw" });
  assert.deepEqual(mounts("operator"), { pgdata: "/var/lib/postgresql/data:rw", checkpoint: "/state:rw",
    "db-secret": "/secrets/db:rw", "db-core-secret": "/secrets/db-core:rw", "db-account-secret": "/secrets/db-account:rw",
    "link-secret": "/secrets/link:rw", control: "/control:rw" });
  assert.deepEqual(mounts("probe"), {});
  assert.deepEqual(mounts("account"), { checkpoint: "/state:ro", "db-account-secret": "/secrets/db-account:ro",
    "account-link": "/account-link:rw" });
  // The preview mounts only the relay's memory volume: no state, no secret, no database.
  assert.deepEqual(mounts("account-preview"), { "account-link": "/account-link:rw" });
  for (const name of Object.keys(services)) assert.equal("account-link" in mounts(name), ["account", "account-preview"].includes(name), name);
  // The claim container: read-only state and superuser password, and its own anonymous /claims volume (removed with it).
  assert.deepEqual(services["owner-claim"].volumes, ["checkpoint:/state:ro", "db-secret:/secrets/db:ro", "/claims"]);
  assert.equal(compose.volumes.claims, undefined, "No named volume ever holds a claim code");
  // The bootstrap superuser's password is mounted in the operator (and its one-off claim variant) only.
  for (const name of Object.keys(services)) assert.equal("db-secret" in mounts(name), ["operator", "owner-claim"].includes(name), name);
  for (const name of ["pgdata", "checkpoint", "db-secret", "db-core-secret", "db-account-secret", "link-secret", "control"]) {
    assert.equal(compose.volumes[name].driver_opts, undefined, name);
  }
  for (const name of ["link", "account-link"]) {
    assert.equal(compose.volumes[name].driver_opts.type, "tmpfs", name);
    assert.match(compose.volumes[name].driver_opts.o, /uid=999,gid=999,mode=0700/, name);
  }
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
  assert.match(dockerfile, /chown 999:999 \/state \/secrets\/db \/secrets\/db-core \/secrets\/db-account \/secrets\/events \/secrets\/link \/control \/link \/backup\/from \/backup\/to \/claims \/account-link \\\n/);
  assert.match(dockerfile, /chmod 0700 \/state \/secrets\/db \/secrets\/db-core \/secrets\/db-account \/secrets\/events \/secrets\/link \/control \/link \/backup\/from \/backup\/to \/claims \/account-link\n/);
  assert.match(dockerfile, /^USER 999:999$/m);
});

test("the recovery script uses a disposable project and removes nothing", () => {
  const script = readFileSync(join(here, "docker-recovery.mjs"), "utf8");
  assert.match(script, /"ai-office-ops-test-" \+ randomBytes\(4\)/);
  for (const word of ['"down"', '"rm"', '"prune"', '"volume"', '"-p", "8', "--publish", "unlinkSync", "rmSync", "console.log(bearers",
    "process.env"]) {
    assert.equal(script.includes(word), false, word);
  }
  assert.match(script, /"--network", "none", "--log-driver", "none"/);
  assert.match(script, /"--user", "999:999"/);
  assert.match(script, /:\/backup\/from:ro`, "-v", `\$\{project\}_\$\{to\}:\/backup\/to`, image, "copy-data"\]/);
  assert.equal(script.includes('"--entrypoint"'), false);
  assert.match(script, /\} catch \(error\) \{\n[^}]*stopAll\(\);\n\s*process\.exitCode = 1;/);
  assert.match(script, /const stopAll = \(\) => docker\(\[\.\.\.compose\(\), "--profile", "seat-test", "stop", /);
  assert.match(script, /seat_runtime_test_volumes_kept/);
});

test("the run directory lives inside the shared /tmp and is made owner-only by the runtime user", async () => {
  assert.equal(layout("/").run, "/tmp/seat-run");
  assert.equal(dirname(layout("/").ready("core")), "/tmp/seat-run");
  if (process.getuid() !== 0) {
    // Dot's failure: the image's /tmp is root-owned 1777, so it can never be the run directory itself.
    assert.equal(await code(ownerDirectory("/tmp")), "E_STATE_UNSAFE");
    const run = `/tmp/seat-run-test-${process.pid}-${randomBytes(4).toString("hex")}`;
    await ownerDirectory(run);
    assert.equal(statSync(run).mode & 0o7777, 0o700);
    assert.equal(statSync(run).uid, process.getuid());
  }
  const root = scratch();
  const shared = join(root, "tmp");
  mkdirSync(shared);
  chmodSync(shared, 0o1777);
  const paths = layout(root);
  assert.equal(readyAt(paths.run, paths.ready("core")), false);
  await markReady(paths.run, paths.ready("core"));
  assert.equal(statSync(paths.run).mode & 0o777, 0o700);
  assert.equal(statSync(paths.ready("core")).mode & 0o777, 0o600);
  assert.equal(readyAt(paths.run, paths.ready("core")), true);
  await markReady(paths.run, paths.ready("core"));
  assert.equal(readyAt(paths.run, paths.ready("core")), true);
  chmodSync(paths.run, 0o755);
  assert.equal(readyAt(paths.run, paths.ready("core")), false, "a run directory open to others is not healthy");
  chmodSync(paths.run, 0o700);
  symlinkSync(paths.ready("core"), paths.ready("gateway"));
  assert.equal(readyAt(paths.run, paths.ready("gateway")), false, "a linked marker is not healthy");
});

test("the data directory must be owner-only: a fresh 1777 mount point is fixed by its owner, anything else refused", async () => {
  const root = scratch();
  const data = join(root, "data");
  assert.equal(await code(dataDirectory(data)), "E_NOT_INITIALIZED");
  mkdirSync(data);
  chmodSync(data, 0o1777);
  assert.equal(await code(dataDirectory(data)), "E_STATE_UNSAFE");
  await dataDirectory(data, { fresh: true });
  assert.equal(statSync(data).mode & 0o7777, 0o700);
  await dataDirectory(data);
  chmodSync(data, 0o750);
  assert.equal(await code(dataDirectory(data)), "E_STATE_UNSAFE");
  chmodSync(data, 0o700);
  const link = join(root, "data-link");
  symlinkSync(data, link);
  assert.equal(await code(dataDirectory(link)), "E_STATE_UNSAFE");
  assert.equal(await code(dataDirectory(link, { fresh: true })), "E_STATE_UNSAFE");
});

function fakeCluster(root) {
  const dir = join(root, "cluster");
  mkdirSync(join(dir, "base/1"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "global"), { mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "PG_VERSION"), "17\n", { mode: 0o600 });
  writeFileSync(join(dir, "base/1/1259"), randomBytes(200000), { mode: 0o600 });
  writeFileSync(join(dir, "global/pg_control"), randomBytes(8192), { mode: 0o600 });
  return dir;
}
const freshTarget = root => {
  const to = join(root, "to");
  mkdirSync(to);
  chmodSync(to, 0o1777);
  return to;
};

test("copy-data copies a stopped data directory into a new volume, owner-only, and refuses anything else", async () => {
  const root = scratch();
  const from = fakeCluster(root);
  const to = freshTarget(root);
  assert.equal(await copyData({ from, to }), 3);
  assert.equal(statSync(to).mode & 0o7777, 0o700);
  for (const name of ["PG_VERSION", "base/1/1259", "global/pg_control"]) {
    assert.deepEqual(readFileSync(join(to, name)), readFileSync(join(from, name)), name);
    assert.equal(statSync(join(to, name)).mode & 0o777, 0o600, name);
  }
  for (const name of ["base", "base/1", "global"]) assert.equal(statSync(join(to, name)).mode & 0o777, 0o700, name);
  assert.equal(await code(copyData({ from, to })), "E_DATA_PRESENT", "a target that is not empty is refused");

  const linked = fakeCluster(scratch());
  symlinkSync("/etc/hostname", join(linked, "base/escape"));
  assert.equal(await code(copyData({ from: linked, to: freshTarget(scratch()) })), "E_STATE_UNSAFE", "a link in the source");
  const special = fakeCluster(scratch());
  execFileSync("mkfifo", ["-m", "0600", join(special, "global/pipe")]);
  assert.equal(await code(copyData({ from: special, to: freshTarget(scratch()) })), "E_STATE_UNSAFE", "an owner-only FIFO");
  const open = fakeCluster(scratch());
  chmodSync(join(open, "global/pg_control"), 0o640);
  assert.equal(await code(copyData({ from: open, to: freshTarget(scratch()) })), "E_STATE_UNSAFE", "a file open to others");
  const loose = fakeCluster(scratch());
  chmodSync(loose, 0o755);
  assert.equal(await code(copyData({ from: loose, to: freshTarget(scratch()) })), "E_STATE_UNSAFE", "a source open to others");
  const empty = join(scratch(), "empty");
  mkdirSync(empty, { mode: 0o700 });
  assert.equal(await code(copyData({ from: empty, to: freshTarget(scratch()) })), "E_NOT_INITIALIZED");
});

const FAKE = "aot_" + "F".repeat(43);
const fakeSpawn = (stdout, status = 0) => {
  const calls = [];
  const spawn = (cmd, args, options) => { calls.push([cmd, args, options]); return { status, stdout }; };
  return { spawn, calls };
};
const sink = () => { const text = []; return { write: chunk => text.push(chunk), text: () => text.join("") }; };

test("seat issue writes a (fake) bearer once to a new owner-only file and never prints it", () => {
  const dir = join(scratch(), "owner");
  mkdirSync(dir, { mode: 0o700 });
  const out = join(dir, "dot.bearer");
  const steps = composeArgs(["seat", "issue", "dot", "2", "--out", out], { composeFile: "/c.json" });
  const { spawn, calls } = fakeSpawn(`seat dot expires 2027-01-01T08:00:00.000Z\nbearer ${FAKE}\nThis bearer is shown once.\n`);
  const stdout = sink(), stderr = sink();
  assert.equal(runSteps(steps, { spawn, stdout, stderr }), 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][2].stdio, ["ignore", "pipe", "inherit"]);
  assert.equal(readFileSync(out, "utf8"), FAKE + "\n");
  assert.equal(lstatSync(out).mode & 0o777, 0o600);
  assert.equal(stdout.text().includes("aot_"), false);
  assert.match(stdout.text(), /seat dot expires/);
  assert.match(stdout.text(), /bearer written once to /);

  const again = fakeSpawn(`bearer ${FAKE}\n`);
  assert.equal(runSteps(steps, { spawn: again.spawn, stdout: sink(), stderr: sink() }), 1);
  assert.equal(again.calls.length, 0, "an existing file is refused before anything is issued");

  const openDir = join(scratch(), "open");
  mkdirSync(openDir);
  chmodSync(openDir, 0o777);
  const loose = fakeSpawn(`bearer ${FAKE}\n`);
  const err = sink();
  assert.equal(runSteps(composeArgs(["seat", "issue", "dot", "2", "--out", join(openDir, "b")], { composeFile: "/c.json" }),
    { spawn: loose.spawn, stdout: sink(), stderr: err }), 1);
  assert.equal(loose.calls.length, 0);
  assert.equal(err.text(), "refused E_OUT_UNSAFE\n");

  for (const [text, status] of [[`bearer ${FAKE}\nbearer ${FAKE}\n`, 0], [`bearer ${FAKE}\n`, 1], ["no bearer\n", 0]]) {
    const target = join(dir, "case-" + randomBytes(3).toString("hex"));
    const run = fakeSpawn(text, status);
    const printed = sink();
    assert.equal(runSteps(composeArgs(["seat", "issue", "dot", "2", "--out", target], { composeFile: "/c.json" }),
      { spawn: run.spawn, stdout: printed, stderr: sink() }), 1);
    assert.equal(existsSync(target), false);
    assert.equal(printed.text().includes("aot_"), false);
  }
  assert.deepEqual(readdirSync(dir), ["dot.bearer"]);
});

test("owner claim issue copies the (fake) code from only the container it created, then removes only that one", () => {
  const dir = join(scratch(), "owner");
  mkdirSync(dir, { mode: 0o700 });
  const CODE = "C".repeat(43);
  const NAME = "ai-office-seat-test-owner-claim-010101010101", NONCE = "01".repeat(16);
  const OURS = "a".repeat(64), FOREIGN = "f".repeat(64);
  const args = out => composeArgs(["owner", "claim", "issue", "2", "--out", out], { composeFile: "/c.json", random: n => Buffer.alloc(n, 1) });
  // A fake Docker with state: containers by ID; compose run refuses a taken name, as Docker does.
  // inspects: answers to put in place of the nth inspect call (0 before issuing, 1 after the run, 2 after the removal).
  const fakeDocker = ({ run = 0, create = true, labels = {}, foreign = false, appearsAtRun = false, cp = 0, content = CODE + "\n",
    rm = 0, rmLeaves = false, printed = "", inspects = {}, onCompose, onCp } = {}) => {
    const calls = [], containers = new Map();
    let inspected = 0;
    const add = (id, extra) => containers.set(id, { id, name: "/" + NAME, labels: extra });
    if (foreign) add(FOREIGN, { "com.docker.compose.project": "someone-else", "com.docker.compose.service": "owner-claim" });
    const find = ref => containers.get(ref) ?? [...containers.values()].find(c => c.name === "/" + ref);
    const spawn = (cmd, argv, options) => {
      calls.push([cmd, argv, options]);
      if (argv[0] === "compose") {
        if (appearsAtRun) add(FOREIGN, { "com.docker.compose.project": "ai-office-seat-test" });
        onCompose?.();
        if (find(NAME)) return { status: 1, stdout: "" };
        if (create) {
          const nonce = argv[argv.indexOf("--label") + 1].split("=")[1];
          add(OURS, { "com.docker.compose.project": argv[4], "com.docker.compose.service": "owner-claim", "com.docker.compose.oneoff": "True",
            "ai-office.owner-claim-nonce": nonce, ...labels });
        }
        return { status: run, stdout: "claim for office-acct-a written once to /claims/claim (0600)\n" + printed };
      }
      if (argv[0] === "container") {
        const override = inspects[inspected++];
        if (override === "throw") throw new Error("spawn failed");
        if (override) return override;
        const found = find(argv.at(-1));
        return found ? { status: 0, stdout: `${found.id} ${found.name} ${JSON.stringify(found.labels)}\n`, stderr: "" }
          : { status: 1, stdout: "\n", stderr: `Error response from daemon: No such container: ${argv.at(-1)}\n` };
      }
      if (argv[0] === "cp") {
        onCp?.(argv[2]);
        if (cp === 0 && containers.has(argv[1].split(":")[0])) writeFileSync(argv[2], content, { mode: 0o600 });
        return { status: cp };
      }
      if (argv[0] === "rm") {
        if (rm === 0 && !rmLeaves) containers.delete(argv[2]);
        return { status: rm };
      }
      throw new Error("unexpected docker call " + argv.join(" "));
    };
    return { spawn, calls, containers, kinds: () => calls.map(call => call[1][0]) };
  };
  const attempt = (name, options) => {
    const target = join(dir, name), docker = fakeDocker(options), stdout = sink(), stderr = sink();
    const status = runSteps(args(target), { spawn: docker.spawn, stdout, stderr });
    assert.equal((stdout.text() + stderr.text()).includes(CODE), false, name + ": no output line holds the code");
    return { status, target, docker, stdout: stdout.text(), stderr: stderr.text() };
  };

  const ok = attempt("claim.txt", { printed: CODE + "\n" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.docker.kinds(), ["container", "compose", "container", "cp", "rm", "container"]);
  assert.deepEqual(ok.docker.calls[0][1].slice(-1), [NAME], "The name is checked before anything is issued");
  assert.deepEqual(ok.docker.calls[1][2].stdio, ["ignore", "pipe", "inherit"]);
  assert.deepEqual(ok.docker.calls[3][1].slice(0, 2), ["cp", OURS + ":/claims/claim"], "Copied by the verified ID, not the name");
  assert.equal(dirname(dirname(ok.docker.calls[3][1][2])), dir, "The copy lands in a new directory beside --out");
  assert.deepEqual(ok.docker.calls[4][1], ["rm", "-v", OURS], "Removed by the verified ID, never -f");
  assert.deepEqual(ok.docker.calls[5][1].slice(-1), [OURS], "and confirmed gone");
  assert.equal(ok.docker.containers.size, 0);
  assert.equal(readFileSync(ok.target, "utf8"), CODE + "\n");
  assert.equal(lstatSync(ok.target).mode & 0o777, 0o600);
  assert.match(ok.stdout, /claim code written once to /);
  assert.deepEqual(readdirSync(dir), ["claim.txt"], "The copy and its directory are gone");

  const again = fakeDocker();
  assert.equal(runSteps(args(ok.target), { spawn: again.spawn, stdout: sink(), stderr: sink() }), 1);
  assert.equal(again.calls.length, 0, "An existing --out is refused before anything is issued");

  // A container that already has the name: refused before issuing, never read or removed.
  const taken = attempt("taken", { foreign: true });
  assert.equal(taken.status, 1);
  assert.deepEqual(taken.docker.kinds(), ["container"]);
  assert.match(taken.stderr, /^refused E_CLAIM_CONTAINER_EXISTS;/);
  assert.ok(taken.docker.containers.has(FOREIGN));
  // One that takes the name between the check and the run: the run fails, and the other container is left alone.
  const raced = attempt("raced", { appearsAtRun: true });
  assert.notEqual(raced.status, 0);
  assert.deepEqual(raced.docker.kinds(), ["container", "compose", "container"]);
  assert.match(raced.stderr, /E_CLAIM_CONTAINER_MISMATCH/);
  assert.ok(raced.docker.containers.has(FOREIGN));

  // The new container's labels must all match: otherwise nothing is copied or removed.
  for (const [name, labels] of [["project", { "com.docker.compose.project": "ai-office-other" }],
    ["service", { "com.docker.compose.service": "operator" }], ["oneoff", { "com.docker.compose.oneoff": "False" }],
    ["nonce", { "ai-office.owner-claim-nonce": "00".repeat(16) }]]) {
    const mismatch = attempt("mismatch-" + name, { labels });
    assert.equal(mismatch.status, 1, name);
    assert.deepEqual(mismatch.docker.kinds(), ["container", "compose", "container"], name);
    assert.match(mismatch.stderr, /^refused E_CLAIM_CONTAINER_MISMATCH;/m, name);
    assert.equal(mismatch.docker.containers.size, 1, name);
  }

  // Failures after the new container exists: it is still removed by ID, and nothing is written.
  for (const [name, options, kinds] of [
    ["run-fails", { run: 1 }, ["container", "compose", "container", "rm", "container"]],
    ["run-fails-early", { run: 1, create: false }, ["container", "compose", "container"]],
    ["cp-fails", { cp: 1 }, ["container", "compose", "container", "cp", "rm", "container"]],
    ["bad-content", { content: "not a code\n" }, ["container", "compose", "container", "cp", "rm", "container"]],
    ["two-lines", { content: CODE + "\n" + CODE + "\n" }, ["container", "compose", "container", "cp", "rm", "container"]]]) {
    const failed = attempt(name, options);
    assert.notEqual(failed.status, 0, name);
    assert.deepEqual(failed.docker.kinds(), kinds, name);
    assert.equal(failed.docker.containers.size, 0, name);
    assert.equal(existsSync(failed.target), false, name);
  }

  // A cleanup that fails, or reports success but leaves the container: fail closed, nothing written, the ID named.
  for (const [name, options] of [["rm-fails", { rm: 1 }], ["rm-leaves", { rmLeaves: true }]]) {
    const stuck = attempt(name, options);
    assert.equal(stuck.status, 1, name);
    assert.match(stuck.stderr, new RegExp(`^refused E_CLAIM_CLEANUP_FAILED; nothing was written; container ${OURS} `), name);
    assert.equal(existsSync(stuck.target), false, name);
    assert.ok(stuck.docker.containers.has(OURS), name);
    assert.equal(stuck.docker.calls.filter(call => call[1][0] === "rm").length, 1, name + ": one removal, never forced");
  }
  // Docker that cannot answer (daemon down, permission denied, a spawn error) is never taken as "no such container".
  const DOWN = { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n" };
  const DENIED = { status: 1, stdout: "", stderr: "permission denied while trying to connect to the Docker daemon socket\n" };
  for (const [name, answer] of [["down", DOWN], ["denied", DENIED], ["throws", "throw"], ["other-exit", { status: 125, stdout: "", stderr: "" }],
    ["wrong-name", { status: 1, stdout: "", stderr: "Error response from daemon: No such container: something-else\n" }]]) {
    const unknown = attempt("before-" + name, { inspects: { 0: answer } });
    assert.equal(unknown.status, 1, name);
    assert.deepEqual(unknown.docker.kinds(), ["container"], name + ": nothing issued");
    assert.match(unknown.stderr, /^refused E_DOCKER_UNKNOWN;/, name);
  }
  // After the run: an unknown answer stops everything; nothing is read, removed or written.
  for (const answer of [DOWN, "throw"]) {
    const unknown = attempt("after-run-" + (answer === "throw" ? "throw" : "down"), { inspects: { 1: answer } });
    assert.equal(unknown.status, 1);
    assert.deepEqual(unknown.docker.kinds(), ["container", "compose", "container"]);
    assert.match(unknown.stderr, /^refused E_CLAIM_CONTAINER_UNKNOWN;/);
    assert.equal(unknown.docker.containers.size, 1, "an unconfirmed container is never removed");
    assert.equal(existsSync(unknown.target), false);
  }
  // After the removal: gone must be confirmed, or nothing is written.
  for (const answer of [DOWN, DENIED, "throw"]) {
    const unconfirmed = attempt("after-rm-" + (answer === "throw" ? "throw" : answer.stderr.slice(0, 6)), { inspects: { 2: answer } });
    assert.equal(unconfirmed.status, 1);
    assert.deepEqual(unconfirmed.docker.kinds(), ["container", "compose", "container", "cp", "rm", "container"]);
    assert.match(unconfirmed.stderr, new RegExp(`^refused E_CLAIM_CLEANUP_FAILED; nothing was written; container ${OURS} `));
    assert.equal(existsSync(unconfirmed.target), false);
  }
  // Local failures while copying: the verified container is still removed by ID, and nothing is written.
  const away = dir + ".away";
  for (const [name, options] of [
    ["mkdtemp-fails", { onCompose: () => renameSync(dir, away) }],
    ["rmdir-fails", { onCp: copy => writeFileSync(join(dirname(copy), "extra"), "x") }],
    ["cp-throws", { onCp: () => { throw new Error("spawn failed"); } }]]) {
    const local = attempt(name, options);
    if (existsSync(away)) renameSync(away, dir);
    assert.equal(local.status, 1, name);
    assert.deepEqual(local.docker.kinds(), ["container", "compose", "container", "cp", "rm", "container"].filter(kind =>
      name !== "mkdtemp-fails" || kind !== "cp"), name);
    assert.deepEqual(local.docker.calls.find(call => call[1][0] === "rm")[1], ["rm", "-v", OURS], name);
    assert.equal(local.docker.containers.size, 0, name);
    assert.match(local.stderr, /^refused E_CLAIM_NOT_DELIVERED;/, name);
    assert.equal(existsSync(local.target), false, name);
  }
  for (const entry of readdirSync(dir).filter(entry => entry.startsWith(".owner-claim-"))) {
    // Only the rmdir case leaves its directory (holding the extra file, never the code).
    assert.deepEqual(readdirSync(join(dir, entry)), ["extra"]);
    unlinkSync(join(dir, entry, "extra"));
    rmdirSync(join(dir, entry));
  }
  assert.deepEqual(readdirSync(dir), ["claim.txt"]);
  // The copy is read without following a link.
  const link = join(dir, "link");
  symlinkSync(ok.target, link);
  assert.throws(() => readClaimCopy(link), { code: "ELOOP" });
});

test("account service: off unless enabled and bound, scene mount read safely, config written once", async () => {
  const { accountText, readAccountConfig, readScene, startAccount } = await import("./account.mjs");
  const root = scratch();
  const paths = layout(root);
  const room = checkRoom({ officeId: "office-test-a", roomId: "room-test-a" });
  const NoPool = class { constructor() { throw new Error("no database may be opened"); } };
  for (const env of [{}, { AI_OFFICE_ACCOUNT_ENABLED: "false" }, { AI_OFFICE_ACCOUNT_ENABLED: "TRUE" }, { AI_OFFICE_ACCOUNT_ENABLED: "1" }]) {
    assert.equal(await code(startAccount({ paths, room, Pool: NoPool, env })), "E_ACCOUNT_DISABLED", JSON.stringify(env));
  }
  assert.equal(await code(startAccount({ paths, room, Pool: NoPool, env: { AI_OFFICE_ACCOUNT_ENABLED: "true" } })), "E_NOT_BOUND");
  await ownerDirectory(paths.state);
  await writeOwnerFile(paths.accountConfig, accountText({ accountOfficeId: "office-acct-a", accountRoomId: "room-acct-a" }));
  assert.deepEqual(readAccountConfig(paths.accountConfig), { accountOfficeId: "office-acct-a", accountRoomId: "room-acct-a" });
  for (const bad of [{ accountOfficeId: "office-test-a", accountRoomId: "room-acct-a" }, { accountOfficeId: "office-syn-a", accountRoomId: "room-a" },
    { accountOfficeId: "", accountRoomId: "room-a" }]) {
    assert.throws(() => accountText(bad), { code: "E_ACCOUNT_INVALID" });
  }
  const loose = join(root, "loose.json");
  writeFileSync(loose, accountText({ accountOfficeId: "office-acct-a", accountRoomId: "room-acct-a" }), { mode: 0o644 });
  assert.throws(() => readAccountConfig(loose), { code: "E_CONFIG_UNSAFE" });
  // The optional scene: absent means no Office page; a link, a shared-writable or an oversized file is refused.
  assert.equal(readScene(paths.scene), undefined);
  mkdirSync(dirname(paths.scene), { recursive: true });
  writeFileSync(join(root, "real.svg"), "<svg></svg>");
  symlinkSync(join(root, "real.svg"), paths.scene);
  assert.throws(() => readScene(paths.scene), { code: "E_SCENE_UNSAFE" });
  const shared = join(root, "shared.svg");
  writeFileSync(shared, "<svg></svg>");
  chmodSync(shared, 0o666);
  assert.throws(() => readScene(shared), { code: "E_SCENE_UNSAFE" });
  const big = join(root, "big.svg");
  writeFileSync(big, Buffer.alloc(2 * 1024 * 1024 + 1, 32));
  chmodSync(big, 0o644);
  assert.throws(() => readScene(big), { code: "E_SCENE_UNSAFE" });
  chmodSync(join(root, "real.svg"), 0o644);
  assert.equal(readScene(join(root, "real.svg")), "<svg></svg>");
});

test("bounded Test host wrapper carries the cutoff to the operator and refuses late activation", async () => {
  const dir = scratch();
  const paths = { config: join(dir, "config.json"), control: join(dir, "control") };
  await writeOwnerFile(paths.config, configText({ officeId: "office-test-fixture", roomId: "room-test-fixture" }));
  await setKill(paths.control, true);
  const cutoff = Date.parse("2027-01-03T04:00:00Z");
  const env = { AI_OFFICE_TEST_WINDOW: "bounded", AI_OFFICE_TEST_CUTOFF_MS: String(cutoff) };
  const issue = composeArgs(["seat", "issue", "dot", "1", "--out", join(dir, "unused")], { env });
  assert.deepEqual(issue[0].slice(-9), ["--env", "AI_OFFICE_TEST_WINDOW", "--env",
    "AI_OFFICE_TEST_CUTOFF_MS", "operator", "seat", "issue", "dot", "1"]);
  const run = (args, now, configured = env) => runOperator(args, { paths, now, env: configured,
    stdout: { write() {} }, stderr: { write() {} } });
  assert.equal(await run(["kill", "off"], () => cutoff, { AI_OFFICE_TEST_WINDOW: "bounded" }), 1);
  assert.equal(await run(["kill", "off"], () => cutoff), 1);
  assert.equal(killSwitchAt(paths.control)(), true);
  assert.equal(await run(["seat", "issue", "dot", "1"], () => cutoff), 1);
  assert.equal(await run(["kill", "off"], () => cutoff - 1), 0);
  assert.equal(killSwitchAt(paths.control)(), false);
  assert.equal(await run(["kill", "on"], () => cutoff), 0);
  let reads = 0;
  assert.equal(await run(["kill", "off"], () => reads++ === 0 ? cutoff - 1 : cutoff), 1);
  assert.equal(killSwitchAt(paths.control)(), true);
});
