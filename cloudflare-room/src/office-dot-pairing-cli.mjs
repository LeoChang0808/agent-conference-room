#!/usr/bin/env node
// Local operator command for the Dot seat's OAuth client (package J): seals a Dot seat bearer the operator already
// issued under a one-time pairing code. Same rules as office-connector-pairing-cli.mjs (bearer file 0600, one link,
// owned by you; record and code each into a new 0600 file in its own owner-only directory; never overwrites; the code
// never goes to the terminal), but the record is
// sealed for seat "dot", so only the configured Dot client can open it, and the edge still asks the seat gate.
//
//   node src/office-dot-pairing-cli.mjs seal --client-id ID --bearer-file /path/bearer \
//     --bearer-expires-at 2030-01-01T12:00:00Z --out /private/dir/dot-pairing.json --code-out /operator/dir/dot-code.json [--ttl-minutes 10]
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sealCommand } from "./office-connector-pairing-cli.mjs";

export const runDotPairingCli = (argv, options = {}) => sealCommand(argv, { ...options, seat: "dot" });

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runDotPairingCli(process.argv.slice(2)).catch(error => {
    process.stderr.write(`Refused: ${/^E_[A-Z_]+$/.test(error.message) ? error.message : error.code ?? "E_FAILED"}\n`);
    process.exit(1);
  });
}
