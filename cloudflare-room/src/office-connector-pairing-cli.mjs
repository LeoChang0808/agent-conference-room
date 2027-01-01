#!/usr/bin/env node
// Local operator command: seal a Claude seat bearer the operator already issued
// under a one-time pairing code, for the Claude Duet OAuth front in
// office-connector-edge.mjs. Offline: it reads one bearer file (0600, one link,
// owned by you, not a link), writes one new 0600 record file into a directory
// only you can open, and writes the pairing code only to another new 0600 file
// in a different directory only you can open (both never overwritten, both
// fsynced with their directories). The code never goes to stdout, stderr or a
// log: the terminal shows only the code file's path and the expiry. Remove the
// bearer file and the code file yourself when done.
// It cannot tell which seat a bearer belongs to: the edge asks the seat gate
// before it uses the bearer, and refuses anything that is not the Claude seat.
//
//   node src/office-connector-pairing-cli.mjs seal --client-id ID --bearer-file /path/bearer \
//     --bearer-expires-at 2030-01-01T12:00:00Z --out /private/dir/pairing.json --code-out /operator/dir/pairing-code.json [--ttl-minutes 10]
import { constants as FS, promises as fs } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PAIRING_MAX_TTL_MS, sealPairing } from "./office-connector-edge.mjs";

const uid = () => typeof process.getuid === "function" ? process.getuid() : null;
const mine = stat => uid() === null || stat.uid === uid();

export async function runPairingCli(argv, options = {}) {
  return sealCommand(argv, { ...options, seat: "claude" });
}

/** The same command for the Dot seat (package J): the record is sealed for seat "dot" and only the Dot client opens it. */
export async function sealCommand(argv, { now = Date.now, write = text => process.stdout.write(text), seat } = {}) {
  if (seat !== "claude" && seat !== "dot") throw new TypeError("E_USAGE");
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index], value = rest[index + 1];
    if (!/^--[a-z-]+$/.test(name ?? "") || value === undefined || Object.hasOwn(options, name)) throw new TypeError("E_USAGE");
    options[name] = value;
  }
  const allowed = ["--client-id", "--bearer-file", "--bearer-expires-at", "--out", "--code-out", "--ttl-minutes"];
  if (command !== "seal" || !Object.keys(options).every(name => allowed.includes(name)) ||
    !allowed.slice(0, 5).every(name => Object.hasOwn(options, name)) ||
    !["--bearer-file", "--out", "--code-out"].every(name => isAbsolute(options[name]) && resolve(options[name]) === options[name]) ||
    dirname(options["--code-out"]) === dirname(options["--out"])) throw new TypeError("E_USAGE");
  const minutes = Number(options["--ttl-minutes"] ?? "10");
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes * 60000 > PAIRING_MAX_TTL_MS) throw new TypeError("E_USAGE");
  const bearerExpiresAt = Date.parse(options["--bearer-expires-at"]);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(options["--bearer-expires-at"]) || !Number.isFinite(bearerExpiresAt)) {
    throw new TypeError("E_USAGE");
  }
  const handle = await fs.open(options["--bearer-file"], FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  let bearer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || !mine(stat) || stat.size > 256) {
      throw new TypeError("E_BEARER_FILE");
    }
    bearer = (await handle.readFile("utf8")).trim();
  } finally {
    await handle.close();
  }
  const pairDir = await privateDirectory(dirname(options["--out"]), "E_OUT_DIR");
  const codeDir = await privateDirectory(dirname(options["--code-out"]), "E_CODE_DIR");
  if (overlapDirs(pairDir, codeDir)) throw new TypeError("E_USAGE");
  const { code, record } = sealPairing({ bearer, bearerExpiresAt, clientId: options["--client-id"], ttlMs: minutes * 60000, now, seat });
  const expires = new Date(record.expiresAt).toISOString();
  // The code file first: if it cannot be written, no pairing exists. If the pairing then fails, the code file goes.
  await writeNew(options["--code-out"], JSON.stringify({ seat, clientId: record.clientId, expiresAt: expires, code }) + "\n");
  try {
    await writeNew(options["--out"], JSON.stringify(record) + "\n");
  } catch (error) {
    await fs.rm(options["--code-out"], { force: true });
    await syncDirectory(dirname(options["--code-out"]));
    throw error;
  }
  write(`Pairing code written to ${options["--code-out"]} (${seat === "dot" ? "Dot" : "Claude"} seat only, valid ${minutes} min, until ${expires})\n`);
  return { id: record.id, expiresAt: record.expiresAt, codePath: options["--code-out"] };
}

async function privateDirectory(dir, code) {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat || !stat.isDirectory() || (stat.mode & 0o077) !== 0 || !mine(stat)) throw new TypeError(code);
  return fs.realpath(dir);
}

// Resolve aliases before comparing: a mounted pairing directory must never contain the plaintext code.
export function overlapDirs(a, b) {
  const within = (root, child) => { const r = relative(root, child); return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep)); };
  return within(a, b) || within(b, a);
}

async function syncDirectory(dir) {
  const handle = await fs.open(dir, FS.O_RDONLY | FS.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** A new 0600 file (never an existing one, never through a link), written, fsynced, and its directory fsynced. */
async function writeNew(path, text) {
  const out = await fs.open(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    await out.chmod(0o600);
    await out.writeFile(text, "utf8");
    await out.sync();
    await out.close();
    await syncDirectory(dirname(path));
  } catch (error) {
    await out.close().catch(() => {});
    await fs.rm(path, { force: true }); // this call created it (O_EXCL), so a half-written file never stays
    throw error;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runPairingCli(process.argv.slice(2)).catch(error => {
    process.stderr.write(`Refused: ${/^E_[A-Z_]+$/.test(error.message) ? error.message : error.code ?? "E_FAILED"}\n`);
    process.exit(1);
  });
}
