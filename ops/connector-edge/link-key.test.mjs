// Package M: the operator command that makes the edge link key. Offline, fictional binding, temporary directories.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { edgeLinkIdentity, parseEdgeLinkKey } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { runLinkKey } from "./link-key.mjs";

const run = promisify(execFile);
const BINDING = { tenant: "tenant-company-a", officeId: "office-test-company-a", roomId: "room-test-company-a" };
const args = (core, edge) => ["--tenant", BINDING.tenant, "--office-id", BINDING.officeId, "--room-id", BINDING.roomId,
  "--core-out", core, "--edge-out", edge];

async function dirs() {
  const root = await mkdtemp(join(tmpdir(), "m-linkkey-"));
  await chmod(root, 0o700);
  for (const name of ["core", "edge"]) { await mkdir(join(root, name), { mode: 0o700 }); await chmod(join(root, name), 0o700); }
  return { root, core: join(root, "core/key.json"), edge: join(root, "edge/key.json"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("two identical 0600 copies in separate private directories; the secret is never printed", async () => {
  const d = await dirs();
  try {
    const script = fileURLToPath(new URL("./link-key.mjs", import.meta.url));
    const { stdout, stderr } = await run(process.execPath, [script, ...args(d.core, d.edge)], { env: { PATH: process.env.PATH } });
    const text = await readFile(d.core, "utf8");
    assert.equal(await readFile(d.edge, "utf8"), text);
    const secret = JSON.parse(text).secret;
    assert.equal(stderr, "");
    assert.ok(!stdout.includes(secret), "the secret is not printed");
    assert.ok(stdout.includes(d.core) && stdout.includes(d.edge) && stdout.includes(JSON.parse(text).keyId));
    for (const path of [d.core, d.edge]) assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(edgeLinkIdentity(parseEdgeLinkKey(text), BINDING).keyId, JSON.parse(text).keyId);
    const again = await run(process.execPath, [script, ...args(d.core, d.edge)]).then(() => null, error => error);
    assert.equal(again.code, 1);
    assert.equal(again.stdout, "");
    assert.equal(again.stderr, "Refused: EEXIST\n");
    assert.equal(await readFile(d.core, "utf8"), text, "never overwritten");
  } finally { await d.cleanup(); }
});

test("refusals: same directory, relative path, bad binding, unsafe directory, existing or linked file", async () => {
  const d = await dirs();
  const quiet = { write: () => {} };
  try {
    await assert.rejects(runLinkKey(args(d.core, join(d.root, "core/other.json")), quiet), { reason: "same_dir" });
    await assert.rejects(runLinkKey(args("key.json", d.edge), quiet), { reason: "path" });
    await assert.rejects(runLinkKey(args(d.core, d.edge).map(a => a === BINDING.roomId ? "room-b" : a), quiet), { reason: "binding" });
    await assert.rejects(runLinkKey([...args(d.core, d.edge), "--secret", "x"], quiet), { reason: "arguments" });
    await chmod(join(d.root, "edge"), 0o750);
    await assert.rejects(runLinkKey(args(d.core, d.edge), quiet), { reason: "unsafe_dir" });
    await chmod(join(d.root, "edge"), 0o700);
    // The edge copy cannot be written: the core copy is removed again, and the planted link is left alone.
    const target = join(d.root, "target");
    await writeFile(target, "", { mode: 0o600 });
    await symlink(target, d.edge);
    await assert.rejects(runLinkKey(args(d.core, d.edge), quiet), { code: "EEXIST" });
    assert.deepEqual(await readdir(join(d.root, "core")), []);
    assert.equal(await readFile(target, "utf8"), "");
  } finally { await d.cleanup(); }
});
