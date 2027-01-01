// The core of the seat fixture, on the core and db networks: it prepares the
// server-selected Test room in the db-network PostgreSQL, runs the local seat
// operator (checkpoint and lock on this container's tmpfs), issues one fixture
// credential per seat, checks the three seats against the P1 gate, and hands
// the bearers to the harness through a memory-backed volume. When package A's
// adapter is present it serves the internal seat gate on the core network only.
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createSeatCheckpoint, createSeatOperator } from "../../cloudflare-room/src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { readWhenReady, writeOnce } from "./handoff.mjs";
import { fileKillSwitch } from "./kill-switch.mjs";
import { selfCheck } from "./seat-flow.mjs";
import { sleep } from "./sleep.mjs";
import { CORE_LIMITS, DATABASE, DB_USER, GATE_LIMITS, NET, PATHS, ROOM, SEAT_TTL_HOURS, SEATS, WAIT_MS } from "./fixture.mjs";

const coded = code => Object.assign(new Error(code), { code });

/** node-postgres in the image; a test may pass another Pool class with the same connect/release/end. */
const defaultPool = async () => (await import("pg")).default.Pool;
export async function query(pool, sql) {
  const client = await pool.connect();
  try {
    return await client.query(sql);
  } finally {
    client.release();
  }
}

async function connect(password, { host, port, signal, Pool }) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const pool = new Pool({ host, port, user: DB_USER, password, database: DATABASE, max: 4 });
    pool.on?.("error", () => {});
    try {
      await query(pool, "SELECT 1");
      return pool;
    } catch {
      await pool.end();
      if (signal.aborted || Date.now() >= deadline) throw coded("E_DB_UNREACHABLE");
      await delay(200);
    }
  }
}

/** Prepares the room and the seats. Returns { pool, gate, operator, checkpoint, bearers }. */
export async function prepareCore({ signal, paths = PATHS, db = NET.postgres, now = Date.now, password, Pool }) {
  const pool = await connect(password ?? await readWhenReady(paths.dbHandoff, { waitMs: WAIT_MS }),
    { ...db, signal, Pool: Pool ?? await defaultPool() });
  try {
    const schema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, sql);
    await mkdir(paths.seatDirectory, { recursive: true, mode: 0o700 });
    const openStore = scope => createPgRoomStoragePort({ pool, ...scope });
    const checkpoint = createSeatCheckpoint({ path: join(paths.seatDirectory, "checkpoint.json"), ...ROOM });
    const operator = createSeatOperator({ openStore, ...ROOM, now, checkpoint, lockPath: join(paths.seatDirectory, "operator.lock"),
      lockWaitMs: 5000, enabled: true });
    await operator.init();
    const issued = {};
    for (const seat of SEATS) issued[seat] = (await operator.issue({ seat, ttlMs: SEAT_TTL_HOURS * 3600000 })).bearer;
    const gate = createSeatCredentialTaskGate({ openStore, ...ROOM, now, ...GATE_LIMITS, enabled: true, profile: "test-seat",
      checkpoint });
    const bearers = await selfCheck({ gate, operator, bearers: issued });
    return { pool, gate, operator, checkpoint, openStore, bearers };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

/**
 * Package A's core handler for this room, with a fresh service identity whose
 * secret goes to the gateway through the service handoff and nowhere else.
 */
export async function coreListener({ adapter, core, paths = PATHS, allowedHost = `${NET.core.alias}:${NET.core.port}` }) {
  const secret = randomBytes(32);
  const keyId = "svc-fixture-" + randomBytes(4).toString("hex");
  const identity = adapter.identity.createServiceIdentity({ keyId, secret });
  await writeOnce(paths.serviceHandoff, JSON.stringify({ keyId, secret: secret.toString("base64url") }));
  secret.fill(0);
  const handler = adapter.gate.createCoreSeatGateHandler({ enabled: true, allowedHost, sleep,
    killSwitch: fileKillSwitch(paths.control), openStore: core.openStore, checkpoint: core.checkpoint, now: Date.now, ...ROOM,
    gateLimits: GATE_LIMITS, identity, limits: CORE_LIMITS, log: () => {} });
  return adapter.gate.createCoreSeatGateNodeListener(handler, { maxBodyBytes: CORE_LIMITS.maxBodyBytes, bodyTimeoutMs: 5000 });
}

export async function runCore({ signal, say, adapter, paths = PATHS, db, Pool }) {
  const core = await prepareCore({ signal, paths, db, Pool });
  let server;
  try {
    say("seat_topology_core_three_seats_checked");
    await writeOnce(paths.seatHandoff, JSON.stringify(core.bearers));
    if (adapter.wired) {
      const listener = await coreListener({ adapter, core, paths });
      server = createServer({ requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 }, listener);
      // The alias exists on the core network only, so the listener is not on the db network.
      const { address } = await lookup(NET.core.alias, { family: 4 });
      await new Promise((resolve, reject) => server.once("error", reject).listen(NET.core.port, address, resolve));
      say("seat_topology_core_adapter_serving");
    } else {
      say("seat_topology_core_adapter_unwired");
    }
    await writeFile(paths.ready("core"), "ready\n");
    say("seat_topology_core_ready");
    await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true }));
  } finally {
    if (server) await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    await core.pool.end();
  }
}
