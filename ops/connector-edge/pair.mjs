#!/usr/bin/env node
// Local operator command: seal a seat bearer for the OAuth client this edge is configured with, reading the same
// CONNECTOR_EDGE_* settings as edge.mjs. The client ID, the pairing file and the code file all come from those
// settings (CONNECTOR_EDGE_PAIRING_CODE / CONNECTOR_EDGE_DOT_PAIRING_CODE), so the command cannot write a pairing
// for another client or into another store. Offline: it reads one bearer file and writes the configured pairing
// file and code file once each (0600, never overwritten, fsynced). The code never goes to stdout, stderr or a
// log; the terminal shows only the code file's path and the expiry. It registers no client, opens no connection
// and issues no credential; the bearer must already have been issued by the operator.
//
//   node ops/connector-edge/pair.mjs <claude|dot> --bearer-file /path/bearer --bearer-expires-at 2030-01-01T12:00:00Z [--ttl-minutes 10]
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sealCommand } from "../../cloudflare-room/src/office-connector-pairing-cli.mjs";
import { oauthSettings } from "./edge.mjs";

const usage = reason => Object.assign(new TypeError("E_USAGE"), { code: "E_USAGE", reason });

export async function runEdgePairing(argv, { env = process.env, now = Date.now, write = text => process.stdout.write(text) } = {}) {
  const [seat, ...rest] = argv;
  if (seat !== "claude" && seat !== "dot") throw usage("seat");
  if (rest.some(arg => arg === "--client-id" || arg === "--out" || arg === "--code-out")) throw usage("fixed_by_settings");
  const settings = oauthSettings(env)[seat === "claude" ? "oauth" : "dot"];
  if (!settings) throw usage(seat === "claude" ? "duet_oauth_off" : "dot_oauth_off");
  if (!settings.codePath) throw usage("code_path_missing");
  return sealCommand(["seal", "--client-id", settings.clientId, "--out", settings.pairingPath, "--code-out", settings.codePath, ...rest],
    { now, write, seat });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runEdgePairing(process.argv.slice(2)).catch(error => {
    process.stderr.write(`Refused: ${error.reason ?? (/^E_[A-Z_]+$/.test(error.message) ? error.message : error.code ?? "E_FAILED")}\n`);
    process.exit(1);
  });
}
