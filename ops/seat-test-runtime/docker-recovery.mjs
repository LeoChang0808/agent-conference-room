#!/usr/bin/env node
// Dot's Docker check of the operational Test runtime, in a disposable compose
// project with randomly named test volumes. It builds the image, runs init,
// start, explicit seat issuance, restart, a database backup and restore into a
// separate test volume (which must be quarantined), reset-all, and the kill
// switch, all on internal networks with no published port. Within this test
// project only, the gateway is enabled by compose.gateway-enabled.json.
// Bearers stay in this process's memory and go to the probe on stdin; nothing
// prints them. It removes nothing: the last line names the test volumes.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const project = "ai-office-ops-test-" + randomBytes(4).toString("hex");
const image = "ai-office-seat-test-runtime:local";
const files = ["-f", join(here, "compose.json"), "-f", join(here, "compose.gateway-enabled.json")];
const restoreFile = join(mkdtempSync(join(tmpdir(), "seat-ops-test-")), "restore.json");
writeFileSync(restoreFile, JSON.stringify({ volumes: { pgdata: { name: project + "_pgrestore" } } }));
const say = line => process.stdout.write(line + "\n");

function docker(args, { input, quiet = false } = {}) {
  const result = spawnSync("docker", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", quiet ? "pipe" : "inherit"] });
  if (result.status !== 0) {
    say(`seat_runtime_docker_failed ${args.filter(a => !a.startsWith("/")).slice(0, 8).join(" ")}`);
    process.exit(1);
  }
  return result.stdout;
}
const compose = (extra = []) => ["compose", ...files, ...extra, "-p", project];
const operator = (args, extra) => docker([...compose(extra), "--profile", "operator", "run", "--rm", "-T", "operator", ...args], { quiet: true });
const start = extra => docker([...compose(extra), "--profile", "seat-test", "up", "-d", "--wait", "postgres", "core", "mcp-gateway"]);
const stop = extra => docker([...compose(extra), "--profile", "seat-test", "stop", "postgres", "core", "mcp-gateway"]);
function probe(mode, task, bearers, extra) {
  const out = docker([...compose(extra), "--profile", "probe", "run", "--rm", "-T", "probe", mode, ...(task ? [task] : [])],
    { input: bearers ? JSON.stringify(bearers) : "" });
  if (!out.includes(`seat_runtime_probe_${mode}_passed`)) { say(`seat_runtime_check_failed probe ${mode}`); process.exit(1); }
}
function issue(extra) {
  const bearers = {};
  for (const seat of ["dot", "claude", "grok"]) {
    const match = /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec(operator(["seat", "issue", seat, "2"], extra));
    if (!match) { say("seat_runtime_check_failed issue"); process.exit(1); }
    bearers[seat] = match[1];
  }
  return bearers;
}
const copyVolume = (from, to) => docker(["run", "--rm", "--network", "none", "--user", "999:999", "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges:true", "-v", `${project}_${from}:/from:ro`, "-v", `${project}_${to}:/to`,
  "--entrypoint", "/bin/cp", image, "-a", "/from/.", "/to/"]);

say("seat_runtime_test_project " + project);
docker([...compose(), "--profile", "seat-test", "build", "postgres"]);
const init = operator(["init", "--office", "office-test-ops", "--room", "room-test-ops"]);
if (!init.includes("no seat issued")) { say("seat_runtime_check_failed init"); process.exit(1); }
if (!operator(["kill", "status"]).includes("kill switch on")) {
  say("seat_runtime_check_failed kill_default"); process.exit(1);
}
say("seat_runtime_init_ok");
start();
probe("off");
operator(["kill", "off"]);
let bearers = issue();
probe("flow", "task-one", bearers);
say("seat_runtime_three_seats_ok");
stop();
start();
probe("reads", "task-one", bearers);
say("seat_runtime_restart_ok");
stop();
copyVolume("pgdata", "pgbackup");
start();
operator(["seat", "revoke", "grok"]);
stop();
copyVolume("pgbackup", "pgrestore");
const restored = ["-f", restoreFile];
start(restored);
probe("refused", null, bearers, restored);
say("seat_runtime_restore_quarantined");
operator(["reset-all"], restored);
probe("refused", null, bearers, restored);
bearers = issue(restored);
probe("flow", "task-two", bearers, restored);
probe("reads", "task-one", bearers, restored);
say("seat_runtime_reset_reissue_ok");
operator(["kill", "on"], restored);
probe("off", null, bearers, restored);
operator(["kill", "off"], restored);
probe("reads", "task-two", bearers, restored);
say("seat_runtime_kill_switch_ok");
stop(restored);
say("seat_runtime_docker_passed");
say(`seat_runtime_test_volumes_kept ${project}_pgdata ${project}_pgbackup ${project}_pgrestore ${project}_checkpoint ` +
  `${project}_db-secret ${project}_link-secret ${project}_control ${project}_link`);
