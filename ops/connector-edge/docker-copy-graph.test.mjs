// Static/offline packaging gate: exact transitive import graph and only source
// files in the build allowlist; runtime smoke separately tests actual image.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const here = "ops/connector-edge";
const paths = [
  /\bimport\s+(?:[^"';]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/g,
  /\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
  /\bexport\s+[^"';]*?\s+from\s+["'](\.{1,2}\/[^"']+)["']/g,
  /new URL\(\s*["'](\.{1,2}\/[^"']+\.(?:mjs|js|sql|html))["']\s*,\s*import\.meta\.url/g,
];

test("edge Docker copies and allows exactly the immutable local import graph", () => {
  const seen = new Set(), queue = [join(here, "edge.mjs")];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    assert.ok(existsSync(join(repo, file)), file);
    if (!/\.m?js$/.test(file)) continue;
    const source = readFileSync(join(repo, file), "utf8");
    for (const pattern of paths) for (const match of source.matchAll(pattern)) {
      queue.push(relative(repo, resolve(repo, dirname(file), match[1])));
    }
  }
  const graph = [...seen].sort();
  const dockerfile = readFileSync(join(repo, here, "Dockerfile"), "utf8");
  const lines = dockerfile.replace(/\\\n\s*/g, " ").split("\n").filter(line => /^COPY /.test(line));
  const copied = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    assert.deepEqual(parts.slice(0, 3), ["COPY", "--chown=0:0", "--chmod=0444"]);
    const sources = parts.slice(3, -1), destination = parts.at(-1);
    if (destination.endsWith("/")) {
      assert.equal(destination, "cloudflare-room/src/");
      assert.ok(sources.every(file => dirname(file) === destination.slice(0, -1)));
    } else assert.deepEqual(sources, [destination]);
    copied.push(...sources);
  }
  assert.deepEqual(copied.sort(), graph);
  const allowed = readFileSync(join(repo, here, "Dockerfile.dockerignore"), "utf8").split("\n").filter(line => line.startsWith("!"))
    .map(line => line.slice(1)).sort();
  assert.deepEqual(allowed, [...graph, "ops/", here + "/", here + "/Dockerfile", here + "/Dockerfile.dockerignore",
    "cloudflare-room/", "cloudflare-room/src/"].sort());
  assert.match(dockerfile, /^FROM node:22\.24\.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298$/m);
  assert.match(dockerfile, /^USER 65532:65532$/m);
});
