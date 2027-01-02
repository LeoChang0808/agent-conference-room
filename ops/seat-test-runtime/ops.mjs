#!/usr/bin/env node
// Host-side operator for the operational Test runtime: each command is one
// fixed `docker compose` invocation on compose.json, under one project name.
// It never removes a volume, publishes a port, enables the gateway or starts
// anything by itself: every step is a command a person runs.
//
//   node ops/seat-test-runtime/ops.mjs [--project <name>] <command>
//     build | init --office office-test-<n> --room room-test-<n> | start | stop | restart | status
//     kill on|off|status | seat issue <seat> <hours> --out <new file> | seat revoke <seat> | seat status | reconcile | reset-all
//     roles migrate | account migrate | account bind --account-office <id> --account-room <id> | account roles
//     account requests migrate | account triage migrate | account meeting migrate | account meeting-status migrate
//     account start | account stop | account preview start | account preview stop
//     owner migrate | owner bootstrap --account-office <id> --account-room <id> --title <text>
//     owner claim issue <hours 1-8> --out <new file> | owner session revoke
//
// The Account service (account.mjs) is its own profile. `account start` uses the
// plain compose file, where AI_OFFICE_ACCOUNT_ENABLED is "false", so the service
// refuses to run (E_ACCOUNT_DISABLED) until a person approves and applies
// compose.account-enabled.json themselves; this tool never does.
//
// The host-only browser preview (ACCOUNT-PREVIEW.md) is the same: `account
// preview start` uses the plain compose file, where the preview publishes no
// port and AI_OFFICE_ACCOUNT_PREVIEW_ENABLED is "false", so it refuses
// (E_PREVIEW_DISABLED). Only compose.account-preview.json publishes a port, on
// the host's 127.0.0.1 only, and a person applies it themselves after approval.
//
// `seat issue` never prints the bearer: the operator container runs with Docker
// logging off, its output is read here in memory, and the bearer is written once
// to the new owner-only file named by --out (0600, refused if it exists, is a
// link, or its directory is not the person's own and closed to others).
//
// `owner claim issue` never reads the claim code from any output. It runs the
// owner-claim service (Docker logging off) under a fresh container name and a
// fresh nonce label; the operator there writes the code once to /claims/claim in
// that container's own anonymous volume. A container that already has the name
// is refused before anything is issued, and left as it is. After the run, the
// container is used only if `docker container inspect` shows exactly the new
// one: that name, this compose project, the owner-claim service, a one-off run
// and this run's nonce; from then on it is named only by its full ID. This tool
// copies /claims/claim with `docker cp <id>` into a new 0700 directory beside
// --out, reads it, removes that container and its anonymous volume
// (`docker rm -v <id>`, never -f) and checks that the ID is gone, and only then
// writes the code once to --out (0600, O_EXCL, never through a link). Any other
// container is never copied from or removed. If the cleanup fails, nothing is
// written and the ID is named (the ID is not a secret); if anything fails after
// the code was issued, it is not delivered; issuing a new code retires it, and it
// expires in 5 minutes anyway. "Absent" means only Docker's own "No such container"
// answer; any other inspect failure (daemon down, permission denied) counts as
// unknown and stops the command, before issuing or after the removal alike.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmdirSync, unlinkSync, writeSync,
  fsyncSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROJECT = "ai-office-seat-test";
const PROJECT = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SERVICES = ["postgres", "core", "mcp-gateway"];
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const CLAIM_LABEL = "ai-office.owner-claim-nonce";
const TITLE = /^(?!-)[^\0-\x1f\x7f]{1,200}$/u;

/** The docker argv for one command, or null for anything else. Pure, so it is tested without Docker. */
export function composeArgs(argv, { composeFile = join(here, "compose.json"), random = randomBytes, env = process.env } = {}) {
  let project = DEFAULT_PROJECT, args = [...argv];
  if (args[0] === "--project") {
    if (!PROJECT.test(args[1] ?? "")) return null;
    project = args[1];
    args = args.slice(2);
  }
  const base = ["compose", "-f", composeFile, "-p", project];
  const windowArgs = ["AI_OFFICE_TEST_WINDOW", "AI_OFFICE_TEST_CUTOFF_MS"]
    .filter(name => env[name] !== undefined).flatMap(name => ["--env", name]);
  const operator = rest => [[...base, "--profile", "operator", "run", "--rm", "-T", ...windowArgs, "operator", ...rest]];
  const [command, ...rest] = args;
  switch (command) {
    case "build": return rest.length ? null : [[...base, "--profile", "seat-test", "build", "postgres"]];
    case "start": return rest.length ? null : [[...base, "--profile", "seat-test", "up", "-d", "--wait", ...SERVICES]];
    // One stop also stops the optional Account service and its preview (compose stops them before postgres); never down or a volume removal.
    case "stop": return rest.length ? null : [[...base, "--profile", "seat-test", "--profile", "account", "--profile", "account-preview", "stop",
      ...SERVICES, "account", "account-preview"]];
    case "restart": return rest.length ? null : [...composeArgs([ "--project", project, "stop"], { composeFile }),
      ...composeArgs(["--project", project, "start"], { composeFile })];
    case "status": return rest.length ? null : [[...base, "--profile", "seat-test", "ps", "--all"]];
    case "init":
      return rest.length === 4 && rest[0] === "--office" && rest[2] === "--room" ? operator(["init", ...rest]) : null;
    case "kill": return rest.length === 1 && ["on", "off", "status"].includes(rest[0]) ? operator(["kill", rest[0]]) : null;
    case "seat":
      if (rest[0] === "status" && rest.length === 1) return operator(["seat", "status"]);
      if (rest[0] === "issue" && rest.length === 5 && ["dot", "claude", "grok"].includes(rest[1]) &&
        /^(?:[1-9]|1[0-9]|2[0-4])$/.test(rest[2]) && rest[3] === "--out" && isAbsolute(rest[4])) {
        return Object.assign(operator(["seat", ...rest.slice(0, 3)]), { out: rest[4] });
      }
      if (rest[0] === "revoke" && rest.length === 2 && ["dot", "claude", "grok"].includes(rest[1])) return operator(["seat", ...rest]);
      return null;
    case "reconcile": case "reset-all": return rest.length ? null : operator([command]);
    case "roles": return rest.length === 1 && rest[0] === "migrate" ? operator(["roles", "migrate"]) : null;
    case "account":
      if (rest.length === 1 && rest[0] === "migrate") return operator(["account", "migrate"]);
      if (rest.length === 1 && rest[0] === "roles") return operator(["account", "roles"]);
      if (rest.length === 2 && rest[0] === "requests" && rest[1] === "migrate") return operator(["account", "requests", "migrate"]);
      if (rest.length === 2 && rest[0] === "triage" && rest[1] === "migrate") return operator(["account", "triage", "migrate"]);
      if (rest.length === 2 && rest[0] === "meeting" && rest[1] === "migrate") return operator(["account", "meeting", "migrate"]);
      if (rest.length === 2 && rest[0] === "meeting-status" && rest[1] === "migrate") return operator(["account", "meeting-status", "migrate"]);
      if (rest.length === 5 && rest[0] === "bind" && rest[1] === "--account-office" && rest[3] === "--account-room" &&
        ACCOUNT_ID.test(rest[2]) && ACCOUNT_ID.test(rest[4])) return operator(["account", ...rest]);
      if (rest.length === 1 && rest[0] === "start") return [[...base, "--profile", "account", "up", "-d", "--wait", "account"]];
      if (rest.length === 1 && rest[0] === "stop") return [[...base, "--profile", "account", "--profile", "account-preview", "stop", "account-preview", "account"]];
      if (rest.length === 2 && rest[0] === "preview" && rest[1] === "start") {
        return [[...base, "--profile", "account", "--profile", "account-preview", "up", "-d", "--wait", "account-preview"]];
      }
      if (rest.length === 2 && rest[0] === "preview" && rest[1] === "stop") return [[...base, "--profile", "account", "--profile", "account-preview", "stop", "account-preview"]];
      return null;
    case "owner":
      if (rest.length === 1 && rest[0] === "migrate") return operator(["owner", "migrate"]);
      if (rest.length === 2 && rest[0] === "session" && rest[1] === "revoke") return operator(["owner", "session", "revoke"]);
      if (rest.length === 7 && rest[0] === "bootstrap" && rest[1] === "--account-office" && rest[3] === "--account-room" &&
        rest[5] === "--title" && ACCOUNT_ID.test(rest[2]) && ACCOUNT_ID.test(rest[4]) && TITLE.test(rest[6])) return operator(["owner", ...rest]);
      if (rest.length === 5 && rest[0] === "claim" && rest[1] === "issue" && /^[1-8]$/.test(rest[2]) && rest[3] === "--out" &&
        isAbsolute(rest[4])) {
        const container = `${project}-owner-claim-${random(6).toString("hex")}`, nonce = random(16).toString("hex");
        return Object.assign([[...base, "--profile", "owner-claim", "run", "--name", container, "--label", `${CLAIM_LABEL}=${nonce}`,
          "-T", "owner-claim", "owner", "claim", "issue", rest[2]]], { claim: { out: rest[4], container, project, nonce } });
      }
      return null;
    default: return null;
  }
}

const BEARER_LINE = /^bearer (aot_[A-Za-z0-9_-]{43})$/;

/** Checks --out before anything is issued: absent, in a directory owned by this user and closed to others. */
export function checkOut(out) {
  const coded = code => Object.assign(new Error(code), { code });
  let dir;
  try {
    dir = lstatSync(dirname(out));
  } catch {
    throw coded("E_OUT_UNSAFE");
  }
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022) !== 0) throw coded("E_OUT_UNSAFE");
  try {
    lstatSync(out);
  } catch (error) {
    if (error.code === "ENOENT") return;
  }
  throw coded("E_OUT_EXISTS");
}

/** Splits the operator's output into the one bearer and the other lines, which never hold a bearer. */
export function takeBearer(text) {
  const lines = text.split("\n").filter(Boolean);
  const bearers = lines.map(line => BEARER_LINE.exec(line)?.[1]).filter(Boolean);
  const others = lines.filter(line => !BEARER_LINE.test(line) && !line.includes("aot_"));
  return bearers.length === 1 ? { bearer: bearers[0], others } : { bearer: null, others };
}

/** Writes the bearer once to a new 0600 file, never through a link, with fsync. */
export function writeBearer(out, bearer) {
  const fd = openSync(out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, bearer + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const CLAIM_CODE = /^[A-Za-z0-9_-]{43}\n$/;
const OPAQUE_RUN = /[A-Za-z0-9_-]{43}/;

/** Reads the copied claim file: a regular file of this user, not a link, holding exactly one code line. */
export function readClaimCopy(path) {
  const coded = code => Object.assign(new Error(code), { code });
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || info.size !== 44) throw coded("E_CLAIM_UNSAFE");
    const buffer = Buffer.alloc(45);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, 45, 0)).toString("utf8");
    if (!CLAIM_CODE.test(text)) throw coded("E_CLAIM_UNSAFE");
    return text.slice(0, 43);
  } finally {
    closeSync(fd);
  }
}

const INSPECT = ["container", "inspect", "--format", "{{.Id}} {{.Name}} {{json .Config.Labels}}"];

/**
 * One container by name or ID: { state: "found", info: { id, name, labels } }, { state: "absent" }
 * only when Docker itself answered exit 1 with "No such container: <ref>", or { state: "unknown" }
 * for anything else (daemon down, permission denied, a subprocess error, unreadable output).
 */
function inspectContainer(spawn, ref) {
  let result;
  try {
    result = spawn("docker", [...INSPECT, ref], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 65536 });
  } catch {
    return { state: "unknown" };
  }
  const out = String(result?.stdout ?? ""), err = String(result?.stderr ?? "");
  if (result?.error || result?.signal) return { state: "unknown" };
  if (result.status === 1 && out.trim() === "" && err.split("\n").filter(Boolean).length === 1 &&
      (err.trim() === `Error response from daemon: No such container: ${ref}` || err.trim() === `Error: No such container: ${ref}`)) {
    return { state: "absent" };
  }
  if (result.status !== 0) return { state: "unknown" };
  const match = /^([0-9a-f]{64}) (\S+) (\{.*\}|null)\n?$/.exec(out);
  if (!match) return { state: "unknown" };
  let labels;
  try { labels = JSON.parse(match[3]) ?? {}; } catch { return { state: "unknown" }; }
  return { state: "found", info: { id: match[1], name: match[2], labels } };
}

/** The ID of the container this run created, or null: exact name, project, service, one-off run and nonce. */
function ownClaimContainer(info, { container, project, nonce }) {
  const labels = info?.labels ?? {};
  return info?.id && info.name === "/" + container && labels["com.docker.compose.project"] === project &&
    labels["com.docker.compose.service"] === "owner-claim" && labels["com.docker.compose.oneoff"] === "True" &&
    labels[CLAIM_LABEL] === nonce ? info.id : null;
}

/** Removes the verified container and its anonymous volume by ID; true only once Docker confirms it is gone. */
function removeClaimContainer(spawn, id) {
  let removed;
  try {
    removed = spawn("docker", ["rm", "-v", id], { stdio: ["ignore", "ignore", "inherit"] });
  } catch {
    return false;
  }
  return removed?.status === 0 && inspectContainer(spawn, id).state === "absent";
}

/** Copies /claims/claim from the verified container by ID into a new directory beside --out; the code, or null. Never throws. */
function copyClaim(spawn, id, out) {
  let dir, code = null;
  try {
    dir = mkdtempSync(join(dirname(out), ".owner-claim-"));
    const copied = spawn("docker", ["cp", `${id}:/claims/claim`, join(dir, "claim")], { stdio: ["ignore", "ignore", "inherit"] });
    if (copied?.status === 0) code = readClaimCopy(join(dir, "claim"));
  } catch {
    code = null;
  }
  if (dir !== undefined) {
    try { unlinkSync(join(dir, "claim")); } catch { /* never created */ }
    try { rmdirSync(dir); } catch { code = null; }
  }
  return code;
}

/** owner claim issue: the code moves only file to file (see the header); every output line is checked to hold no code. */
function runClaim(steps, { spawn, stdout, stderr }) {
  const { out } = steps.claim;
  const refuse = (line, status = 1) => { stderr.write(line + "\n"); return status; };
  try {
    checkOut(out);
  } catch (error) {
    return refuse(`refused ${error.code}`);
  }
  const before = inspectContainer(spawn, steps.claim.container);
  if (before.state === "found") {
    return refuse("refused E_CLAIM_CONTAINER_EXISTS; a container already has this name; nothing was issued and it was left as it is");
  }
  if (before.state !== "absent") return refuse("refused E_DOCKER_UNKNOWN; Docker could not confirm the name is free; nothing was issued");
  let run;
  try {
    run = spawn("docker", steps[0], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 65536 });
  } catch {
    run = { status: null, stdout: "" };
  }
  for (const line of String(run?.stdout ?? "").split("\n").filter(Boolean)) if (!OPAQUE_RUN.test(line)) stdout.write(line + "\n");
  const ran = run?.status === 0;
  const after = inspectContainer(spawn, steps.claim.container);
  if (after.state === "unknown") {
    return refuse("refused E_CLAIM_CONTAINER_UNKNOWN; Docker could not confirm which container has this name; nothing was read, " +
      "removed or written; issue a new code once Docker answers, which retires any earlier one");
  }
  const id = after.state === "found" ? ownClaimContainer(after.info, steps.claim) : null;
  if (!id) {
    if (after.state === "found") refuse("refused E_CLAIM_CONTAINER_MISMATCH; the container with this name is not the one this run created; " +
      "it was not read or removed");
    return ran ? refuse("refused E_CLAIM_NOT_DELIVERED; issue a new one") : run?.status || 1;
  }
  // From here on the verified container is always removed, whatever happens locally.
  let code = ran ? copyClaim(spawn, id, out) : null;
  if (!removeClaimContainer(spawn, id)) {
    code = null;
    return refuse(`refused E_CLAIM_CLEANUP_FAILED; nothing was written; container ${id} may still hold the code: ` +
      `remove it with docker rm -v ${id}, then issue a new code, which retires this one`);
  }
  if (!ran) return run?.status || 1;
  if (code === null) return refuse("refused E_CLAIM_NOT_DELIVERED; the code was not written anywhere you can use; issue a new one");
  try {
    writeBearer(out, code);
  } catch {
    return refuse("refused E_OUT_UNSAFE; the code was not written; issue a new one");
  } finally {
    code = null;
  }
  stdout.write(`claim code written once to ${out} (0600); it is not shown here; it works once, within 5 minutes\n`);
  return 0;
}

/** Runs the steps; `spawn` is injectable so the bearer and claim handling is tested with fake values and no Docker. */
export function runSteps(steps, { spawn = spawnSync, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (steps.claim) return runClaim(steps, { spawn, stdout, stderr });
  if (steps.out) {
    try {
      checkOut(steps.out);
    } catch (error) {
      stderr.write(`refused ${error.code}\n`);
      return 1;
    }
    const result = spawn("docker", steps[0], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 65536 });
    const { bearer, others } = takeBearer(String(result.stdout ?? ""));
    for (const line of others) stdout.write(line + "\n");
    if (result.status !== 0 || !bearer) return result.status || 1;
    try {
      writeBearer(steps.out, bearer);
    } catch {
      stderr.write("refused E_OUT_UNSAFE; the bearer was not written anywhere, so revoke this seat and issue again\n");
      return 1;
    }
    stdout.write(`bearer written once to ${steps.out} (0600); it is not shown here and is not stored by the runtime\n`);
    return 0;
  }
  for (const step of steps) {
    const { status } = spawn("docker", step, { stdio: "inherit" });
    if (status !== 0) return status ?? 1;
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const steps = composeArgs(process.argv.slice(2));
  if (!steps) {
    process.stderr.write("usage: ops.mjs [--project <name>] build | init --office office-test-<n> --room room-test-<n> | start | stop | " +
      "restart | status | kill on|off|status | seat issue <dot|claude|grok> <hours 1-24> --out <new file> | seat revoke <seat> | seat status | " +
      "reconcile | reset-all | roles migrate | account migrate | account bind --account-office <id> --account-room <id> | account roles | " +
      "account requests migrate | account triage migrate | " +
      "account start | account stop | account preview start | account preview stop | owner migrate | owner bootstrap --account-office <id> --account-room <id> --title <text> | " +
      "owner claim issue <hours 1-8> --out <new file> | owner session revoke\n");
    process.exitCode = 2;
  } else {
    process.exitCode = runSteps(steps);
  }
}
