// The owner-bootstrap operator's command surface, without any connection setup:
// the caller passes a pool for the runtime's database. Local terminal only;
// never mounted on HTTP. Errors print their code only.
//
//   migrate
//   bootstrap --account-office <id> --account-room <id> --title <text>
//   claim issue <hours 1-8> --account-office <id> --out <absolute path of a new file>
//   session revoke --account-office <id>
//
// The claim code never reaches stdout, stderr, a terminal or a log. It is written
// once to the new file named by --out, which is checked before any code is issued:
// absent, in a directory that is this user's own and closed to everyone else,
// created 0600 with O_EXCL|O_NOFOLLOW and fsynced. If the write fails after the
// code was issued, every unused code of the office is retired at once.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, writeSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";
import { bootstrapOwner, issueOwnerClaim, migrateOwnerBootstrap, retireOwnerClaims, revokeOwnerSessions } from "./office-account-owner-bootstrap.mjs";

const USAGE = "usage: migrate | bootstrap --account-office <id> --account-room <id> --title <text> | " +
  "claim issue <hours 1-8> --account-office <id> --out <new file> | session revoke --account-office <id>";
const coded = code => Object.assign(new Error(code), { code });

/** Checks --out before anything is issued: an absolute, normal path, absent, in an owner-only directory of this user. */
export function checkClaimOut(path) {
  if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path || path.endsWith("/")) throw coded("E_OUT_UNSAFE");
  let dir;
  try {
    dir = lstatSync(dirname(path));
  } catch {
    throw coded("E_OUT_UNSAFE");
  }
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0) throw coded("E_OUT_UNSAFE");
  try {
    lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return path;
    throw coded("E_OUT_UNSAFE");
  }
  throw coded("E_OUT_EXISTS");
}

/** Writes the code once to a new 0600 regular file, never through a link, with fsync of the file and its directory. */
export function writeClaimFile(path, code) {
  checkClaimOut(path);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) throw coded("E_OUT_UNSAFE");
    writeSync(fd, code + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dirFd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
}

/** Returns the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runOwnerCommand(args, { pool, stdout, stderr, now = Date.now, random }) {
  const out = line => stdout.write(line + "\n");
  const usage = () => { stderr.write(USAGE + "\n"); return 2; };
  const environment = "test";
  try {
    if (args[0] === "migrate" && args.length === 1) {
      out(`owner claim table ${(await migrateOwnerBootstrap({ pool })).status}`);
    } else if (args[0] === "bootstrap" && args.length === 7 && args[1] === "--account-office" && args[3] === "--account-room" &&
        args[5] === "--title") {
      await bootstrapOwner({ pool, environment, accountOfficeId: args[2], accountRoomId: args[4], title: args[6] });
      out(`owner bootstrapped for ${args[2]}; no sign-in identity, session or grant created`);
    } else if (args[0] === "claim" && args[1] === "issue" && args.length === 7 && /^[1-8]$/.test(args[2]) && args[3] === "--account-office" &&
        args[5] === "--out") {
      const target = checkClaimOut(args[6]);
      const { code, expiresAt, hours } = await issueOwnerClaim({ pool, environment, accountOfficeId: args[4], hours: Number(args[2]), now,
        ...(random ? { random } : {}) });
      try {
        writeClaimFile(target, code);
      } catch {
        // The code exists only in this process now; retire it so nothing unwritten can be claimed.
        await retireOwnerClaims({ pool, environment, accountOfficeId: args[4], now });
        throw coded("E_OUT_UNSAFE");
      }
      out(`claim for ${args[4]} written once to ${target} (0600); expires ${new Date(expiresAt).toISOString()}; ` +
        `session ${hours} h once claimed; the code is not shown and only its digest is stored`);
    } else if (args[0] === "session" && args[1] === "revoke" && args.length === 4 && args[2] === "--account-office") {
      const { sessions, claims } = await revokeOwnerSessions({ pool, environment, accountOfficeId: args[3], now });
      out(`revoked ${sessions} owner sessions and ${claims} unused claim codes`);
    } else {
      return usage();
    }
    return 0;
  } catch (error) {
    if (error instanceof TypeError) return usage();
    stderr.write(`refused ${typeof error?.code === "string" && /^E_[A-Z_]+$/.test(error.code) ? error.code : "E_OPERATOR_FAILED"}\n`);
    return 1;
  }
}
