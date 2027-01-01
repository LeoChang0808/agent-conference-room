// Optional MCP Events (package K) in the operational Test runtime. Off unless
// AI_OFFICE_EVENTS_ENABLED is exactly "true" (compose.events-enabled.json) and the
// operator has run `events enable`.
//
// Core alone holds the events records (as seat_core), the sealing key and the
// delivery loop; the gateway holds only a signed client for the core events path
// over the link socket, never a database, record or key. Core inspects the Dot
// bearer itself with its own "test-seat" P1 gate and the one shared checkpoint.
//
// Delivery reaches only the synthetic callback: named Test hosts under
// .office-synthetic.net that the module answers itself. Nothing is resolved,
// nothing is contacted, no socket is opened for a callback. One runtime serves
// exactly one tenant and one room; the tenant is fixed at enable time and cannot
// be changed in place (a different tenant needs its own volumes).
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { CORE_SEAT_GATE_PATH } from "../../cloudflare-room/src/office-core-seat-gate.mjs";
import { TENANT } from "../../cloudflare-room/src/office-mcp-events.mjs";
import { createPgEventsBackend } from "../../cloudflare-room/src/office-mcp-events-store-pg.mjs";
import { createOfficeMcpEventsRuntime } from "../../cloudflare-room/src/office-mcp-events-runtime.mjs";
import { createCoreEventsHandler, createCoreLinkRouter, CORE_EVENTS_PATH } from "../../cloudflare-room/src/office-mcp-events-core.mjs";
import { createCoreEventsClient } from "../../cloudflare-room/src/office-mcp-events-core-client.mjs";
import { createSyntheticCallback } from "../../cloudflare-room/src/office-mcp-events-synthetic-callback.mjs";
import { killSwitchAt, readOwnerFile, writeOwnerFile } from "./files.mjs";
import { GATE_LIMITS, LINK_HOST } from "./layout.mjs";

export const EVENTS_FLAG = "AI_OFFICE_EVENTS_ENABLED";
export const eventsEnabled = (env = {}) => env[EVENTS_FLAG] === "true";

// Values for this Test runtime, not approved production limits.
export const EVENTS_RUNTIME_LIMITS = Object.freeze({
  events: Object.freeze({ defaultTtlMs: 3600000, maxTtlMs: 86400000, minTtlMs: 60000, verificationCacheMs: 600000,
    maxSubscriptionsPerOwner: 4, rotationMs: 300000, maxReplayEvents: 50 }),
  delivery: Object.freeze({ timeoutMs: 5000, maxResponseBytes: 4096, maxAttempts: 4, baseBackoffMs: 5000, maxBackoffMs: 60000,
    leaseMs: 30000, batchSize: 10 }),
  batchSize: 10,
  intervalMs: 15000,
});
export const EVENTS_CORE_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxInFlight: 8, callTimeoutMs: 10000, clockSkewMs: 5000,
  maxNonces: 8192 });
export const EVENTS_CLIENT_LIMITS = Object.freeze({ timeoutMs: 12000, maxOutstanding: 8, maxResponseBytes: 65536 });

const SCHEMA = "ai-office.seat-test-events.v1";
const CALLBACK_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.office-synthetic\.net$/;
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const coded = code => Object.assign(new Error(code), { code });
const exists = path => lstat(path).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });

/** { tenant, callbackHosts }: one tenant-<name>, one to four distinct synthetic host names. */
export function checkEvents(value) {
  const keys = ["tenant", "callbackHosts"];
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    !keys.every(key => Object.hasOwn(value, key)) || typeof value.tenant !== "string" || !TENANT.test(value.tenant) ||
    !Array.isArray(value.callbackHosts) || value.callbackHosts.length < 1 || value.callbackHosts.length > 4 ||
    !value.callbackHosts.every(host => typeof host === "string" && CALLBACK_HOST.test(host)) ||
    new Set(value.callbackHosts).size !== value.callbackHosts.length) {
    throw coded("E_EVENTS_INVALID");
  }
  return Object.freeze({ tenant: value.tenant, callbackHosts: Object.freeze([...value.callbackHosts]) });
}
export const eventsText = value => JSON.stringify({ schema: SCHEMA, ...checkEvents(value) });

export function readEventsConfig(path) {
  let value;
  try {
    value = JSON.parse(readOwnerFile(path));
  } catch (error) {
    throw coded(error.code === "E_SECRET_MISSING" ? "E_EVENTS_NOT_ENABLED" : "E_EVENTS_CONFIG_UNSAFE");
  }
  if (value === null || typeof value !== "object" || value.schema !== SCHEMA) throw coded("E_EVENTS_CONFIG_UNSAFE");
  const { schema, ...rest } = value;
  try {
    return checkEvents(rest);
  } catch {
    throw coded("E_EVENTS_CONFIG_UNSAFE");
  }
}

/** The 32-byte sealing key, from its owner-only file. The caller zeroes it once used. */
export function readSealingKey(path) {
  let text;
  try {
    text = readOwnerFile(path);
  } catch (error) {
    throw coded(error.code === "E_SECRET_MISSING" ? "E_EVENTS_NOT_ENABLED" : "E_EVENTS_KEY_UNSAFE");
  }
  if (!KEY_TEXT.test(text)) throw coded("E_EVENTS_KEY_UNSAFE");
  const key = Buffer.from(text, "base64url");
  if (key.length !== 32) throw coded("E_EVENTS_KEY_UNSAFE");
  return key;
}

/**
 * Operator step, as the bootstrap superuser: the events schema, the sealing key
 * (written once, never shown) and the events config. Idempotent for the same
 * tenant and hosts; a different tenant or host list is refused. The caller then
 * migrates seat_core, which grants the events table once the schema exists.
 */
export async function enableEvents({ pool, paths, events }) {
  const wanted = checkEvents(events);
  if (!(await exists(dirname(paths.eventsKey)))) throw coded("E_EVENTS_VOLUME_MISSING");
  let status = "enabled";
  if (await exists(paths.eventsConfig)) {
    const present = readEventsConfig(paths.eventsConfig);
    if (eventsText(present) !== eventsText(wanted)) throw coded("E_EVENTS_CONFIG_CONFLICT");
    status = "present";
  }
  const schema = readFileSync(new URL("../../cloudflare-room/schema/office-mcp-events-postgres.sql", import.meta.url), "utf8");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await client.query(sql);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    client.release();
  }
  if (await exists(paths.eventsKey)) {
    readSealingKey(paths.eventsKey).fill(0);
  } else {
    await writeOwnerFile(paths.eventsKey, randomBytes(32).toString("base64url"));
  }
  if (status === "enabled") await writeOwnerFile(paths.eventsConfig, eventsText(wanted));
  return { status, tenant: wanted.tenant, hosts: wanted.callbackHosts.length };
}

/**
 * Core side: the events runtime behind the core events path, and one router for
 * the seat gate and events paths on the same link socket. Returns { handler,
 * runtime, callback, start, stop }; start begins the sweep and delivery loop.
 */
export function startCoreEvents({ pool, paths, room, checkpoint, identity, seatGate, now = Date.now, sleep, log = () => {}, meetingOn = false }) {
  if (typeof meetingOn !== "boolean") throw new TypeError("Meeting mode must be explicit");
  const config = readEventsConfig(paths.eventsConfig);
  const killSwitch = killSwitchAt(paths.control);
  const openStore = scope => createPgRoomStoragePort({ pool, ...scope });
  // Only the server's validated meeting mode may opt the completion source into
  // v2 task decoding. Its scope and durable commit checks stay unchanged. The
  // separate P1 inspection gate needs no meeting-task capabilities.
  const openEventsStore = scope => createPgRoomStoragePort({ pool, ...scope, meetingTaskRecords: meetingOn });
  // Core's own inspection of the Dot bearer: the same P1 "test-seat" profile and the one shared checkpoint.
  const gate = createSeatCredentialTaskGate({ openStore, ...room, now, limits: GATE_LIMITS.limits,
    requestsPerMinute: GATE_LIMITS.requestsPerMinute, cursorTtlMs: GATE_LIMITS.cursorTtlMs, enabled: true, profile: "test-seat",
    checkpoint });
  const callback = createSyntheticCallback({ hosts: [...config.callbackHosts], maxReceipts: 100 });
  const sealingKey = readSealingKey(paths.eventsKey);
  let runtime;
  try {
    runtime = createOfficeMcpEventsRuntime({ enabled: true, killSwitch, tenant: config.tenant, ...room, openStore: openEventsStore, checkpoint,
      eventsBackend: createPgEventsBackend({ pool }), sealingKey, transport: callback.transport, resolve: callback.resolve,
      // Explicitly the test-only plaintext callback URL mode: this runtime reaches only the synthetic callback, and its
      // existing records are plaintext (no migration). A real callback needs "sealed".
      limits: EVENTS_RUNTIME_LIMITS, now, sleep, callbackUrlMode: "test_plaintext" });
  } finally {
    sealingKey.fill(0);
  }
  const events = createCoreEventsHandler({ enabled: true, killSwitch, identity, allowedHost: LINK_HOST, limits: EVENTS_CORE_LIMITS,
    inspect: bearer => gate.inspect(bearer), route: runtime.route, now, sleep, log });
  const handler = createCoreLinkRouter({ [CORE_SEAT_GATE_PATH]: seatGate, [CORE_EVENTS_PATH]: events });
  return Object.freeze({ handler, runtime, callback, tenant: config.tenant, start: () => { runtime.start(); }, stop: () => runtime.stop() });
}

/** Gateway side: the signed client for the core events path; it holds no record or key. */
export function buildEventsClient({ identity, transport, now = Date.now }) {
  return createCoreEventsClient({ enabled: true, baseUrl: "http://" + LINK_HOST, identity, limits: EVENTS_CLIENT_LIMITS, now,
    random: size => randomBytes(size), transport });
}
