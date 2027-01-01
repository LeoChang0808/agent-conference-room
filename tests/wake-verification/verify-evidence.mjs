#!/usr/bin/env node
// Read-only check of one real run's evidence file (see ACCEPTANCE-CHECKLIST.md):
//   node tests/wake-verification/verify-evidence.mjs <evidence.json> <deliveryId>
// Prints the verdict as one JSON line. Exit 0 only for "causal-wake", 1 for any
// other verdict, 2 for usage or an unreadable file. It reads that one file only.
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { judgeWake } from "./wake-evidence.mjs";

export function verifyFile(path, deliveryId) {
  if (typeof path !== "string" || typeof deliveryId !== "string" || !/^[A-Za-z0-9:._-]{1,200}$/.test(deliveryId)) return null;
  try {
    if (!statSync(path).isFile() || statSync(path).size > 1048576) return null;
    return judgeWake(JSON.parse(readFileSync(path, "utf8")), deliveryId);
  } catch {
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [path, deliveryId, ...extra] = process.argv.slice(2);
  const verdict = extra.length ? null : verifyFile(path, deliveryId);
  if (!verdict) {
    process.stderr.write("usage: verify-evidence.mjs <evidence.json up to 1 MiB> <deliveryId>\n");
    process.exitCode = 2;
  } else {
    process.stdout.write(JSON.stringify(verdict) + "\n");
    process.exitCode = verdict.verdict === "causal-wake" ? 0 : 1;
  }
}
