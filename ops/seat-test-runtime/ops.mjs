#!/usr/bin/env node
// Host-side operator for the operational Test runtime: each command is one
// fixed `docker compose` invocation on compose.json, under one project name.
// It never removes a volume, publishes a port, enables the gateway or starts
// anything by itself: every step is a command a person runs.
//
//   node ops/seat-test-runtime/ops.mjs [--project <name>] <command>
//     build | init --office office-test-<n> --room room-test-<n> | start | stop | restart | status
//     kill on|off|status | seat issue <seat> <hours> --out <new file> | seat revoke <seat> | reconcile | reset-all
//     roles migrate | account migrate | account bind --account-office <id> --account-room <id> | account roles
//     account start | account stop
//
// The Account service (account.mjs) is its own profile. `account start` uses the
// plain compose file, where AI_OFFICE_ACCOUNT_ENABLED is "false", so the service
// refuses to run (E_ACCOUNT_DISABLED) until a person approves and applies
// compose.account-enabled.json themselves; this tool never does.
//
// `seat issue` never prints the bearer: the operator container runs with Docker
// logging off, its output is read here in memory, and the bearer is written once
// to the new owner-only file named by --out (0600, refused if it exists, is a
// link, or its directory is not the person's own and closed to others).
import { spawnSync } from "node:child_process";
import { closeSync, constants, lstatSync, openSync, writeSync, fsyncSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROJECT = "ai-office-seat-test";
const PROJECT = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SERVICES = ["postgres", "core", "mcp-gateway"];
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The docker argv for one command, or null for anything else. Pure, so it is tested without Docker. */
export function composeArgs(argv, { composeFile = join(here, "compose.json") } = {}) {
  let project = DEFAULT_PROJECT, args = [...argv];
  if (args[0] === "--project") {
    if (!PROJECT.test(args[1] ?? "")) return null;
    project = args[1];
    args = args.slice(2);
  }
  const base = ["compose", "-f", composeFile, "-p", project];
  const operator = rest => [[...base, "--profile", "operator", "run", "--rm", "-T", "operator", ...rest]];
  const [command, ...rest] = args;
  switch (command) {
    case "build": return rest.length ? null : [[...base, "--profile", "seat-test", "build", "postgres"]];
    case "start": return rest.length ? null : [[...base, "--profile", "seat-test", "up", "-d", "--wait", ...SERVICES]];
    // One stop also stops the optional Account service (compose stops it before postgres); never down or a volume removal.
    case "stop": return rest.length ? null : [[...base, "--profile", "seat-test", "--profile", "account", "stop", ...SERVICES, "account"]];
    case "restart": return rest.length ? null : [...composeArgs([ "--project", project, "stop"], { composeFile }),
      ...composeArgs(["--project", project, "start"], { composeFile })];
    case "status": return rest.length ? null : [[...base, "--profile", "seat-test", "ps", "--all"]];
    case "init":
      return rest.length === 4 && rest[0] === "--office" && rest[2] === "--room" ? operator(["init", ...rest]) : null;
    case "kill": return rest.length === 1 && ["on", "off", "status"].includes(rest[0]) ? operator(["kill", rest[0]]) : null;
    case "seat":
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
      if (rest.length === 5 && rest[0] === "bind" && rest[1] === "--account-office" && rest[3] === "--account-room" &&
        ACCOUNT_ID.test(rest[2]) && ACCOUNT_ID.test(rest[4])) return operator(["account", ...rest]);
      if (rest.length === 1 && rest[0] === "start") return [[...base, "--profile", "account", "up", "-d", "--wait", "account"]];
      if (rest.length === 1 && rest[0] === "stop") return [[...base, "--profile", "account", "stop", "account"]];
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

/** Runs the steps; `spawn` is injectable so the bearer handling is tested with a fake bearer and no Docker. */
export function runSteps(steps, { spawn = spawnSync, stdout = process.stdout, stderr = process.stderr } = {}) {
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
      "restart | status | kill on|off|status | seat issue <dot|claude|grok> <hours 1-24> --out <new file> | seat revoke <seat> | " +
      "reconcile | reset-all | roles migrate | account migrate | account bind --account-office <id> --account-room <id> | account roles | " +
      "account start | account stop\n");
    process.exitCode = 2;
  } else {
    process.exitCode = runSteps(steps);
  }
}
