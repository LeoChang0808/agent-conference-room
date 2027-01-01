// The long-running roles of the operational Test runtime. None of them
// initialises anything or issues a seat: each refuses to start until the
// operator's init has run on its volumes.
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createSeatCheckpoint } from "../../cloudflare-room/src/office-room-seat-authority.mjs";
import { createCoreSeatGateHandler, createCoreSeatGateNodeListener } from "../../cloudflare-room/src/office-core-seat-gate.mjs";
import { createCoreSeatGateClient } from "../../cloudflare-room/src/office-core-seat-gate-client.mjs";
import { createServiceIdentity } from "../../cloudflare-room/src/office-core-service-identity.mjs";
import { createGatewayNodeListener, createOfficeMcpGateway } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { killSwitchAt, markReady, ownerDirectory, readConfig, readOwnerFile } from "./files.mjs";
import { listenOnSocket, socketTransport } from "./link.mjs";
import { startCluster } from "./pg-cluster.mjs";
import { CLIENT_LIMITS, CORE_LIMITS, DATABASE, DB_CORE_USER, DB_HOST, GATE_LIMITS, GATEWAY, GATEWAY_LIMITS, LINK_HOST } from "./layout.mjs";

/** Resolves after ms, or at once when the signal aborts; never rejects. */
export const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});
const untilAborted = signal => new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true }));
const closeServer = server => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });

function identityFrom(paths) {
  const { keyId, secret } = JSON.parse(readOwnerFile(paths.linkSecret));
  const key = Buffer.from(secret, "base64url");
  try {
    return createServiceIdentity({ keyId, secret: key });
  } finally {
    key.fill(0);
  }
}

export async function runPostgres({ signal, say, paths, bin = "/usr/lib/postgresql/17/bin", Pool, listen = "*" }) {
  Pool ??= (await import("pg")).default.Pool;
  await ownerDirectory(paths.run);
  const server = await startCluster({ bin, pgData: paths.pgData, socketDir: paths.run, listen, Pool, signal });
  await markReady(paths.run, paths.ready("postgres"));
  say("seat_runtime_postgres_ready");
  await Promise.race([untilAborted(signal), server.exited]);
  return server.stop();
}

/** Core: the real-seat Test gate of the configured room, served on the link socket only. */
export async function startCore({ paths, Pool, db = DB_HOST, now = Date.now, log = () => {} }) {
  const room = await readConfig(paths.config);
  Pool ??= (await import("pg")).default.Pool;
  // Core logs in as seat_core, never the bootstrap superuser; without its password file it refuses.
  let password;
  try {
    password = readOwnerFile(paths.dbCoreSecret);
  } catch (error) {
    throw Object.assign(new Error("E_CORE_ROLE_MISSING"), { code: error.code === "E_SECRET_MISSING" ? "E_CORE_ROLE_MISSING" : error.code });
  }
  const pool = new Pool({ ...db, user: DB_CORE_USER, password, database: DATABASE, max: 8 });
  pool.on?.("error", () => {});
  try {
    const handler = createCoreSeatGateHandler({ enabled: true, killSwitch: killSwitchAt(paths.control),
      openStore: scope => createPgRoomStoragePort({ pool, ...scope }), checkpoint: createSeatCheckpoint({ path: paths.checkpoint, ...room }),
      now, sleep, ...room, gateLimits: GATE_LIMITS, identity: identityFrom(paths), allowedHost: LINK_HOST, limits: CORE_LIMITS, log });
    const server = createServer({ requestTimeout: 20000, headersTimeout: 5000, maxHeaderSize: 8192 },
      createCoreSeatGateNodeListener(handler, { maxBodyBytes: CORE_LIMITS.maxBodyBytes, bodyTimeoutMs: 5000 }));
    await listenOnSocket(server, paths.socket);
    return { room, close: async () => { await closeServer(server); await pool.end(); } };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

/** Gateway: the MCP gateway, asking core over the link socket. Off unless enabled is exactly true. */
export function buildGateway({ paths, enabled, now = Date.now, log = () => {} }) {
  const gate = createCoreSeatGateClient({ enabled: true, baseUrl: "http://" + LINK_HOST, identity: identityFrom(paths),
    limits: CLIENT_LIMITS, now, random: size => randomBytes(size), transport: socketTransport(paths.socket) });
  return createOfficeMcpGateway({ enabled, killSwitch: killSwitchAt(paths.control), gate,
    allowedHost: `${GATEWAY.alias}:${GATEWAY.port}`, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now,
    sleep, log });
}

export async function runCore({ signal, say, paths }) {
  const core = await startCore({ paths });
  try {
    await markReady(paths.run, paths.ready("core"));
    say("seat_runtime_core_ready");
    await untilAborted(signal);
  } finally {
    await core.close();
  }
}

export async function runGateway({ signal, say, paths, env = process.env }) {
  const enabled = env.AI_OFFICE_GATEWAY_ENABLED === "true";
  const gateway = buildGateway({ paths, enabled });
  const server = createServer({ requestTimeout: 20000, headersTimeout: 5000, maxHeaderSize: 8192 },
    createGatewayNodeListener(gateway, { maxBodyBytes: GATEWAY_LIMITS.maxBodyBytes, bodyTimeoutMs: 5000, maxHeaderCount: 32 }));
  // The alias exists on the edge network only; the gateway listens nowhere else.
  const { address } = await lookup(GATEWAY.alias, { family: 4 });
  await new Promise((resolve, reject) => server.once("error", reject).listen(GATEWAY.port, address, resolve));
  await markReady(paths.run, paths.ready("gateway"));
  say(enabled ? "seat_runtime_gateway_ready" : "seat_runtime_gateway_ready_disabled");
  try {
    await untilAborted(signal);
  } finally {
    await closeServer(server);
  }
}
