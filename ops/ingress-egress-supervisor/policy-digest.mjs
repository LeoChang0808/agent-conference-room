// Semantic digest for the one synthetic guard table. Rule ordering is meaningful;
// numeric kernel handles, dynamic counters and nft metainfo are not.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export function policyDigest(value, profile = "baseline") {
  assert.ok(["baseline", "local-dns"].includes(profile));
  const items = value?.nftables?.filter(x => !x.metainfo);
  assert.ok(Array.isArray(items));
  const tables = items.filter(x => x.table).map(x => x.table);
  assert.equal(tables.length, 1);
  assert.equal(tables[0].family, "inet");
  assert.equal(tables[0].name, "ai_office_ingress");
  const chains = items.filter(x => x.chain).map(x => x.chain);
  assert.deepEqual(chains.map(x => x.name).sort(), ["forward", "input", "output"]);
  assert.ok(chains.every(x => x.family === "inet" && x.table === "ai_office_ingress" && x.policy === "drop"));
  const sets = items.filter(x => x.set).map(x => x.set);
  const emptySets = profile === "local-dns" ? ["local_deny4"] : ["local_deny4", "resolver4", "tunnel4"];
  assert.deepEqual(sets.map(x => x.name).sort(), ["forbidden4", ...emptySets].sort());
  for (const name of emptySets) assert.deepEqual(sets.find(x => x.name === name).elem ?? [], []);
  const canonical = (obj, parent = "") => {
    if (Array.isArray(obj)) return obj.map(v => canonical(v));
    if (obj && typeof obj === "object") return Object.fromEntries(Object.keys(obj).sort().filter(k => k !== "handle" &&
      !(parent === "counter" && ["packets", "bytes"].includes(k))).map(k => [k, canonical(obj[k], k)]));
    return obj;
  };
  // A table with added rules/expressions changes the digest, even if it stays deny-only.
  return createHash("sha256").update(JSON.stringify(canonical(items))).digest("hex");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.stdout.write(policyDigest(JSON.parse(readFileSync(0, "utf8")), process.argv[2] ?? "baseline") + "\n");
}
