#!/usr/bin/env node
// Local operator command: seal a seat bearer the operator already issued under
// a one-time pairing code, for the Claude Duet OAuth front in
// office-connector-edge.mjs. Offline: it reads one bearer file, writes one new
// 0600 record file (never overwrites), and prints the pairing code once on this
// terminal. It deletes nothing; remove the bearer file yourself when done.
//
//   node src/office-connector-pairing-cli.mjs seal --seat claude --client-id ID \
//     --bearer-file /path/bearer --bearer-expires-at 2030-01-01T12:00:00Z --out /path/pairing.json [--ttl-minutes 10]
import { constants as FS, promises as fs } from "node:fs";
import { PAIRING_MAX_TTL_MS, sealPairing } from "./office-connector-edge.mjs";

export async function runPairingCli(argv, { now = Date.now, write = text => process.stdout.write(text) } = {}) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index], value = rest[index + 1];
    if (!/^--[a-z-]+$/.test(name ?? "") || value === undefined || Object.hasOwn(options, name)) throw new TypeError("E_USAGE");
    options[name] = value;
  }
  const allowed = ["--seat", "--client-id", "--bearer-file", "--bearer-expires-at", "--out", "--ttl-minutes"];
  if (command !== "seal" || !Object.keys(options).every(name => allowed.includes(name)) ||
    !allowed.slice(0, 5).every(name => Object.hasOwn(options, name)) ||
    !options["--bearer-file"].startsWith("/") || !options["--out"].startsWith("/")) throw new TypeError("E_USAGE");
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
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 256) throw new TypeError("E_BEARER_FILE");
    bearer = (await handle.readFile("utf8")).trim();
  } finally {
    await handle.close();
  }
  const { code, record } = sealPairing({ bearer, bearerExpiresAt, seat: options["--seat"], clientId: options["--client-id"],
    ttlMs: minutes * 60000, now });
  const out = await fs.open(options["--out"], FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    await out.writeFile(JSON.stringify(record) + "\n", "utf8");
    await out.sync();
  } finally {
    await out.close();
  }
  write(`Pairing code (shown once, valid ${minutes} min, for seat ${record.seat}): ${code}\n`);
  return { id: record.id, expiresAt: record.expiresAt };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runPairingCli(process.argv.slice(2)).catch(error => {
    process.stderr.write(`Refused: ${/^E_[A-Z_]+$/.test(error.message) ? error.message : error.code ?? "E_FAILED"}\n`);
    process.exit(1);
  });
}
