#!/usr/bin/env node
// Local operator command (package M): makes the edge-only core link key, once, as two copies: one for core and
// one for the connector edge. Offline. Each copy is a new 0600 file (O_EXCL, never through a link, fsynced with its
// directory) in its own existing owner-only directory; the two directories differ. The secret is never printed:
// the terminal shows only the two paths and the key ID. If the second copy cannot be written, the first is removed.
// Afterwards, give each copy to the user that reads it (core: 999; edge: 65532) with its directory, as for the other
// owner-only files, and mount each read-only into its own container only.
//
//   node ops/connector-edge/link-key.mjs --tenant tenant-x --office-id office-test-x --room-id room-test-x \
//     --core-out /abs/core-key-dir/key.json --edge-out /abs/edge-key-dir/key.json
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBinding, newEdgeLinkKeyText, parseEdgeLinkKey, writeNewKeyFile } from "../../cloudflare-room/src/office-edge-link-key.mjs";

const usage = reason => Object.assign(new TypeError("E_USAGE"), { code: "E_USAGE", reason });
const NAMES = ["--tenant", "--office-id", "--room-id", "--core-out", "--edge-out"];

async function privateDirectory(dir) {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat || !stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw usage("unsafe_dir");
  }
}

export async function runLinkKey(argv, { write = text => process.stdout.write(text), random } = {}) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index], value = argv[index + 1];
    if (!NAMES.includes(name) || value === undefined || Object.hasOwn(options, name)) throw usage("arguments");
    options[name] = value;
  }
  if (!NAMES.every(name => Object.hasOwn(options, name))) throw usage("arguments");
  for (const name of ["--core-out", "--edge-out"]) {
    if (!isAbsolute(options[name]) || resolve(options[name]) !== options[name]) throw usage("path");
  }
  if (dirname(options["--core-out"]) === dirname(options["--edge-out"])) throw usage("same_dir");
  let binding;
  try {
    binding = checkBinding({ tenant: options["--tenant"], officeId: options["--office-id"], roomId: options["--room-id"] });
  } catch {
    throw usage("binding");
  }
  await privateDirectory(dirname(options["--core-out"]));
  await privateDirectory(dirname(options["--edge-out"]));
  const text = newEdgeLinkKeyText(binding, random ? { random } : {});
  const { keyId, secret } = parseEdgeLinkKey(text);
  secret.fill(0);
  await writeNewKeyFile(options["--core-out"], text);
  try {
    await writeNewKeyFile(options["--edge-out"], text);
  } catch (error) {
    await fs.rm(options["--core-out"], { force: true });
    throw error;
  }
  write(`Edge link key ${keyId} written to ${options["--core-out"]} (core) and ${options["--edge-out"]} (edge) for ` +
    `${binding.tenant} ${binding.officeId} ${binding.roomId}\n`);
  return { keyId, binding };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runLinkKey(process.argv.slice(2)).catch(error => {
    process.stderr.write(`Refused: ${error.reason ?? (typeof error.code === "string" ? error.code : "E_FAILED")}\n`);
    process.exit(1);
  });
}
