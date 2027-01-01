// The pairing code is file-only: the operator commands write it to a new owner-only 0600 file and never to stdout,
// stderr, the console or a log. Fictional values only; offline.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, chown, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openPairing } from "../src/office-connector-edge.mjs";
import { runPairingCli } from "../src/office-connector-pairing-cli.mjs";
import { runDotPairingCli } from "../src/office-dot-pairing-cli.mjs";

const run = promisify(execFile);
const CLIENT = "aioffice-code-file-fictional";
const BEARERS = Object.freeze({ claude: "aot_" + "c".repeat(43), dot: "aot_" + "d".repeat(43) });
const CLI = { claude: fileURLToPath(new URL("../src/office-connector-pairing-cli.mjs", import.meta.url)),
  dot: fileURLToPath(new URL("../src/office-dot-pairing-cli.mjs", import.meta.url)) };
const EXPIRES = "2031-01-01T00:00:00Z";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codefileA1"));
  await chmod(root, 0o700);
  const dirs = {};
  for (const name of ["pair", "codes"]) { dirs[name] = join(root, name); await mkdir(dirs[name], { mode: 0o700 }); await chmod(dirs[name], 0o700); }
  const bearers = {};
  for (const seat of ["claude", "dot"]) { bearers[seat] = join(root, seat + "-bearer"); await writeFile(bearers[seat], BEARERS[seat] + "\n", { mode: 0o600 }); }
  const args = (seat, name = seat) => ["seal", "--client-id", CLIENT, "--bearer-file", bearers[seat], "--bearer-expires-at", EXPIRES,
    "--out", join(dirs.pair, name + ".json"), "--code-out", join(dirs.codes, name + ".json"), "--ttl-minutes", "10"];
  return { root, dirs, bearers, args, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const codeIn = async path => JSON.parse(await readFile(path, "utf8")).code;

test("as a separate process, each command puts the code only in its file: stdout and stderr show the path and expiry", async () => {
  const { dirs, args, cleanup } = await fixture();
  try {
    for (const seat of ["claude", "dot"]) {
      const { stdout, stderr } = await run(process.execPath, [CLI[seat], ...args(seat)], { env: { PATH: process.env.PATH } });
      const codePath = join(dirs.codes, seat + ".json");
      const code = await codeIn(codePath);
      assert.match(code, /^aop_[A-Za-z0-9_-]{22}$/);
      for (const stream of [stdout, stderr]) {
        assert.ok(!stream.includes(code), `${seat}: the code is never printed`);
        assert.doesNotMatch(stream, /aop_/);
      }
      assert.equal(stderr, "");
      assert.match(stdout, new RegExp(`^Pairing code written to ${codePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(${seat === "dot" ? "Dot" : "Claude"} seat only, valid 10 min, until \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z\\)\\n$`));
      const info = await stat(codePath);
      assert.equal(info.mode & 0o777, 0o600);
      assert.equal(info.nlink, 1);
      const record = JSON.parse(await readFile(join(dirs.pair, seat + ".json"), "utf8"));
      assert.ok(!JSON.stringify(record).includes(code));
      assert.equal(openPairing(record, code, { clientId: CLIENT, now: Date.now, seat }).bearer, BEARERS[seat]);
    }
    // A refusal prints a reason and no code, and writes no code file.
    const again = await run(process.execPath, [CLI.dot, ...args("dot")]).then(() => null, error => error);
    assert.equal(again.code, 1);
    assert.equal(again.stdout, "");
    assert.equal(again.stderr, "Refused: EEXIST\n");
    assert.deepEqual((await readdir(dirs.codes)).sort(), ["claude.json", "dot.json"]);
  } finally {
    await cleanup();
  }
});

test("in process with the default writer: nothing on stdout, stderr or the console holds the code", async () => {
  const { dirs, args, cleanup } = await fixture();
  const seen = [];
  const saved = { out: process.stdout.write, err: process.stderr.write };
  const methods = ["log", "info", "warn", "error", "debug", "trace", "dir"];
  const consoleSaved = Object.fromEntries(methods.map(name => [name, console[name]]));
  const capture = (...parts) => { seen.push(parts.map(String).join(" ")); return true; };
  try {
    process.stdout.write = capture;
    process.stderr.write = capture;
    for (const name of methods) console[name] = capture;
    await runPairingCli(args("claude"));
    await runDotPairingCli(args("dot"));
    await runDotPairingCli(args("dot")).catch(() => {});
  } finally {
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
    for (const name of methods) console[name] = consoleSaved[name];
  }
  try {
    const codes = [await codeIn(join(dirs.codes, "claude.json")), await codeIn(join(dirs.codes, "dot.json"))];
    assert.equal(seen.length, 2, JSON.stringify(seen));
    for (const line of seen) {
      for (const code of codes) assert.ok(!line.includes(code));
      assert.doesNotMatch(line, /aop_/);
    }
    assert.ok(seen[0].includes(join(dirs.codes, "claude.json")) && seen[1].includes(join(dirs.codes, "dot.json")));
  } finally {
    await cleanup();
  }
});

test("the code file is new, not followed through a link, and in a private directory of its own", async () => {
  const { root, dirs, args, cleanup } = await fixture();
  const quiet = { write: () => {} };
  try {
    // An existing file, or a link planted at the path, is refused and left as it was; no pairing is written.
    await writeFile(join(dirs.codes, "claude.json"), "operator note\n", { mode: 0o600 });
    await assert.rejects(runPairingCli(args("claude"), quiet), { code: "EEXIST" });
    assert.equal(await readFile(join(dirs.codes, "claude.json"), "utf8"), "operator note\n");
    const target = join(root, "elsewhere");
    await writeFile(target, "", { mode: 0o600 });
    await symlink(target, join(dirs.codes, "dot.json"));
    await assert.rejects(runDotPairingCli(args("dot"), quiet), { code: "EEXIST" });
    assert.equal(await readFile(target, "utf8"), "", "nothing written through the link");
    assert.deepEqual(await readdir(dirs.pair), [], "no pairing without its code file");
    // A directory that others can open, a linked directory, a missing one, or one owned by someone else is refused.
    const codeDir = dir => args("claude", "x").map(a => a === join(dirs.codes, "x.json") ? join(dir, "x.json") : a);
    const open = join(root, "open");
    await mkdir(open, { mode: 0o700 });
    for (const mode of [0o750, 0o705, 0o777]) {
      await chmod(open, mode);
      await assert.rejects(runPairingCli(codeDir(open), quiet), /E_CODE_DIR/, mode.toString(8));
    }
    await chmod(open, 0o700);
    await symlink(dirs.codes, join(root, "codes-link"));
    await assert.rejects(runPairingCli(codeDir(join(root, "codes-link")), quiet), /E_CODE_DIR/);
    await assert.rejects(runPairingCli(codeDir(join(root, "missing")), quiet), /E_CODE_DIR/);
    if (process.getuid?.() === 0) {
      await chown(open, 65534, 65534);
      await assert.rejects(runPairingCli(codeDir(open), quiet), /E_CODE_DIR/, "a directory owned by another user");
    }
    assert.deepEqual(await readdir(dirs.pair), []);
  } finally {
    await cleanup();
  }
});

test("if the pairing cannot be written, the code file is removed again", async () => {
  const { dirs, args, cleanup } = await fixture();
  try {
    await writeFile(join(dirs.pair, "claude.json"), "earlier pairing\n", { mode: 0o600 });
    await assert.rejects(runPairingCli(args("claude"), { write: () => assert.fail("nothing printed on failure") }), { code: "EEXIST" });
    assert.deepEqual(await readdir(dirs.codes), [], "no code file stays behind");
    assert.equal(await readFile(join(dirs.pair, "claude.json"), "utf8"), "earlier pairing\n");
  } finally {
    await cleanup();
  }
});


test("nested and alias code directories are refused before either output exists", async () => {
  const { root, dirs, args, cleanup } = await fixture();
  const quiet = { write: () => assert.fail("must not print") };
  const nested = join(dirs.pair, "nested");
  const alias = join(root, "alias");
  try {
    await mkdir(nested, { mode: 0o700 });
    await symlink(root, alias);
    const codeDir = dir => args("claude", "nested").map(a => a === join(dirs.codes, "nested.json") ? join(dir, "nested.json") : a);
    await assert.rejects(runPairingCli(codeDir(nested), quiet), /E_USAGE/);
    await assert.rejects(runPairingCli(codeDir(join(alias, "pair")), quiet), /E_USAGE/);
    await assert.rejects(runPairingCli(codeDir(root), quiet), /E_USAGE/);
    assert.deepEqual(await readdir(nested), []);
    assert.deepEqual(await readdir(dirs.codes), []);
    assert.deepEqual(await readdir(dirs.pair), ["nested"]);
  } finally { await cleanup(); }
});
