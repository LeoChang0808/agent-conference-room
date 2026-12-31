// The legacy Office scene in the Docker preview carries no private portrait:
// no image file is tracked, copied into the build context or the image, and the
// optional local Dot portrait is read only from an explicit runtime mount.
// Runs without Docker, network, PostgreSQL or Python.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DOT_PORTRAIT_MOUNT, readOptionalDotPortrait } from "./account-login-runtime.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4uUAAAAASUVORK5CYII=", "base64");

test("no portrait image or data/ path is tracked, copied or allowlisted for the image", () => {
  const dockerfile = readFileSync(join(repo, "tests/portable-runtime/Dockerfile"), "utf8");
  const ignore = readFileSync(join(repo, "tests/portable-runtime/Dockerfile.dockerignore"), "utf8");
  assert.equal(ignore.split("\n")[0], "**", "The build context denies everything by default");
  for (const line of [...dockerfile.split("\n").filter(line => line.startsWith("COPY")), ...ignore.split("\n")]) {
    assert.doesNotMatch(line, /(?:^|[\s!/])data\/|\.png\b|avatars?/i, line);
  }
  assert.match(dockerfile, /^COPY --from=office_scene \/scene\.svg tests\/portable-runtime\/scene\.svg$/m);
  if (existsSync(join(repo, ".git"))) {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
    assert.deepEqual(tracked.filter(file => /\.(?:png|jpe?g|webp|gif)$/i.test(file) || file.startsWith("data/")), []);
  }
  assert.match(readFileSync(join(repo, ".gitignore"), "utf8"), /^data\/$/m);
});

test("the optional Dot portrait is read only from an explicit regular-file mount", async t => {
  assert.equal(DOT_PORTRAIT_MOUNT, "/run/ai-office-avatars/dot.png");
  if (!existsSync(DOT_PORTRAIT_MOUNT)) assert.equal(await readOptionalDotPortrait(), undefined, "Absent by default");
  const dir = await mkdtemp(join(tmpdir(), "office-portrait-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await readOptionalDotPortrait(join(dir, "missing.png")), undefined);
  const file = join(dir, "dot.png");
  await writeFile(file, PNG);
  assert.deepEqual(await readOptionalDotPortrait(file), PNG);
  await symlink(file, join(dir, "link.png"));
  await assert.rejects(readOptionalDotPortrait(join(dir, "link.png")), /unreadable/);
  await mkdir(join(dir, "folder.png"));
  await assert.rejects(readOptionalDotPortrait(join(dir, "folder.png")), /invalid/);
  await writeFile(join(dir, "large.png"), Buffer.alloc(2 * 1024 * 1024 + 1));
  await assert.rejects(readOptionalDotPortrait(join(dir, "large.png")), /invalid/);
});
