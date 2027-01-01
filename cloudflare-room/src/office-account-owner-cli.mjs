// The owner-bootstrap operator's command surface, without any connection setup:
// the caller passes a pool for the runtime's database. Local terminal only;
// never mounted on HTTP. Meant to run where output is not logged (the runtime's
// operator container has Docker logging off) and to be read by a host writer
// that puts the one "claim <code>" line into a new owner-only file, exactly as
// the seat bearer is handled. Errors print their code only.
//
//   migrate
//   bootstrap --account-office <id> --account-room <id> --title <text>
//   claim issue <hours 1-8> --account-office <id>
//   session revoke --account-office <id>
import { bootstrapOwner, issueOwnerClaim, migrateOwnerBootstrap, revokeOwnerSessions } from "./office-account-owner-bootstrap.mjs";

const USAGE = "usage: migrate | bootstrap --account-office <id> --account-room <id> --title <text> | " +
  "claim issue <hours 1-8> --account-office <id> | session revoke --account-office <id>";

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
    } else if (args[0] === "claim" && args[1] === "issue" && args.length === 5 && /^[1-8]$/.test(args[2]) && args[3] === "--account-office") {
      const { code, expiresAt, hours } = await issueOwnerClaim({ pool, environment, accountOfficeId: args[4], hours: Number(args[2]), now,
        ...(random ? { random } : {}) });
      out(`claim for ${args[4]} expires ${new Date(expiresAt).toISOString()}; session ${hours} h once claimed`);
      out(`claim ${code}`);
      out("This code is shown once and is not stored; only its digest is. It works once.");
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
