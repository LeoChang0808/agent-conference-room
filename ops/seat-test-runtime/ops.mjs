#!/usr/bin/env node
// Host-side operator for the operational Test runtime: each command is one
// fixed `docker compose` invocation on compose.json, under one project name.
// It never removes a volume, publishes a port, enables the gateway or starts
// anything by itself: every step is a command a person runs.
//
//   node ops/seat-test-runtime/ops.mjs [--project <name>] <command>
//     build | init --office office-test-<n> --room room-test-<n> | start | stop | restart | status
//     kill on|off|status | seat issue <seat> <hours> | seat revoke <seat> | reconcile | reset-all
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROJECT = "ai-office-seat-test";
const PROJECT = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SERVICES = ["postgres", "core", "mcp-gateway"];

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
    case "stop": return rest.length ? null : [[...base, "--profile", "seat-test", "stop", ...SERVICES]];
    case "restart": return rest.length ? null : [...composeArgs([ "--project", project, "stop"], { composeFile }),
      ...composeArgs(["--project", project, "start"], { composeFile })];
    case "status": return rest.length ? null : [[...base, "--profile", "seat-test", "ps", "--all"]];
    case "init":
      return rest.length === 4 && rest[0] === "--office" && rest[2] === "--room" ? operator(["init", ...rest]) : null;
    case "kill": return rest.length === 1 && ["on", "off", "status"].includes(rest[0]) ? operator(["kill", rest[0]]) : null;
    case "seat":
      if (rest[0] === "issue" && rest.length === 3 && ["dot", "claude", "grok"].includes(rest[1]) &&
        /^(?:[1-9]|1[0-9]|2[0-4])$/.test(rest[2])) return operator(["seat", ...rest]);
      if (rest[0] === "revoke" && rest.length === 2 && ["dot", "claude", "grok"].includes(rest[1])) return operator(["seat", ...rest]);
      return null;
    case "reconcile": case "reset-all": return rest.length ? null : operator([command]);
    default: return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const steps = composeArgs(process.argv.slice(2));
  if (!steps) {
    process.stderr.write("usage: ops.mjs [--project <name>] build | init --office office-test-<n> --room room-test-<n> | start | stop | " +
      "restart | status | kill on|off|status | seat issue <dot|claude|grok> <hours 1-24> | seat revoke <seat> | reconcile | reset-all\n");
    process.exitCode = 2;
  } else {
    for (const step of steps) {
      const { status } = spawnSync("docker", step, { stdio: "inherit" });
      if (status !== 0) {
        process.exitCode = status ?? 1;
        break;
      }
    }
  }
}
