// Static check: every local module/asset reachable from the runtime entrypoints
// by relative import (or by a literal readFile URL of a .sql/.html/.js asset)
// must be COPY'd by tests/portable-runtime/Dockerfile and allowlisted in
// Dockerfile.dockerignore. Runs without Docker, network or python.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const entry = "tests/portable-runtime/run.mjs";

function localRefs(file) {
  const text = readFileSync(join(repo, file), "utf8");
  const refs = new Set();
  const patterns = [
    /\bimport\s+(?:[^"';]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/g,
    /\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
    /\bexport\s+[^"';]*?\s+from\s+["'](\.{1,2}\/[^"']+)["']/g,
    /new URL\(\s*["'](\.{1,2}\/[^"']+\.(?:sql|html|js|mjs))["']\s*,\s*import\.meta\.url/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) refs.add(match[1]);
  }
  return [...refs].map((ref) => relative(repo, resolve(repo, dirname(file), ref)));
}

function graph() {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.m?js$/.test(file)) continue;
    for (const ref of localRefs(file)) {
      if (!seen.has(ref)) queue.push(ref);
    }
  }
  return seen;
}

test("Dockerfile copies and dockerignore allowlists the whole runtime import graph", () => {
  const dockerfile = readFileSync(join(repo, "tests/portable-runtime/Dockerfile"), "utf8");
  const ignore = readFileSync(join(repo, "tests/portable-runtime/Dockerfile.dockerignore"), "utf8");
  const copied = new Set([...dockerfile.matchAll(/^COPY (?!--from)(\S+) \1$/gm)].map((m) => m[1]));
  const allowed = new Set([...ignore.matchAll(/^!(\S+)$/gm)].map((m) => m[1]));
  const files = graph();
  // account-login-runtime.mjs loads these schemas through a template literal.
  for (const name of ["read", "signin", "oidc", "email", "admission"]) files.add(`cloudflare-room/schema/office-account-${name}-postgres.sql`);
  assert.ok(files.has("cloudflare-room/src/office-account-login-admission.mjs"));
  assert.ok(files.has("cloudflare-room/src/office-account-login-admission-pg.mjs"));
  const missingFile = [];
  const missingCopy = [];
  const missingAllow = [];
  for (const file of [...files].sort()) {
    if (!existsSync(join(repo, file))) missingFile.push(file);
    if (!copied.has(file)) missingCopy.push(file);
    if (!allowed.has(file)) missingAllow.push(file);
  }
  assert.deepEqual(missingFile, []);
  assert.deepEqual(missingCopy, [], "missing Dockerfile COPY");
  assert.deepEqual(missingAllow, [], "missing dockerignore allowlist");
});
