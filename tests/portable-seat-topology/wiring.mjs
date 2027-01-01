// The one place this topology meets package A's core seat-gate adapter. The
// modules are loaded by a computed path, so this package neither copies nor
// depends on them: when they are absent (this base), the topology runs unwired
// and every gateway request fails closed. See README.md for the lines to add
// once package A is merged.
import { readdirSync } from "node:fs";

const A_MODULES = Object.freeze({
  gate: "office-core-seat-gate.mjs",
  client: "office-core-seat-gate-client.mjs",
  identity: "office-core-service-identity.mjs",
});
const coded = (code, status) => Object.assign(new Error(code), { code, status });

/**
 * Returns { wired: true, gate, client, identity } with A's exports, or
 * { wired: false } when any of A's three modules is missing. Any other load
 * failure is thrown, so a broken module is never mistaken for an absent one.
 */
export async function loadCoreAdapter(srcDirectory = new URL("../../cloudflare-room/src/", import.meta.url)) {
  const present = new Set(readdirSync(srcDirectory));
  if (!Object.values(A_MODULES).every(name => present.has(name))) return Object.freeze({ wired: false });
  const loaded = {};
  for (const [part, name] of Object.entries(A_MODULES)) loaded[part] = await import(new URL(name, srcDirectory).href);
  return Object.freeze({ wired: true, ...loaded });
}

const OPERATIONS = ["inspect", "write", "readTask", "readEvent", "readInbox", "ackInbox"];
/** The gateway's gate while unwired: every call is refused, so every request is 401 or worse. */
export function unwiredGate() {
  const refuse = async () => { throw coded("E_CORE_UNAVAILABLE", 503); };
  return Object.freeze(Object.fromEntries(OPERATIONS.map(name => [name, refuse])));
}
export const PENDING_A_MODULES = Object.freeze(Object.values(A_MODULES).map(name => "cloudflare-room/src/" + name));
