// The long-running roles of the operational Test runtime. None of them
// initialises anything or issues a seat: each refuses to start until the
// operator's init has run on its volumes.
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createSeatCheckpoint } from "../../cloudflare-room/src/office-room-seat-authority.mjs";
import { createCoreSeatGateHandler, createCoreSeatGateNodeListener } from "../../cloudflare-room/src/office-core-seat-gate.mjs";
import { createCoreSeatGateClient } from "../../cloudflare-room/src/office-core-seat-gate-client.mjs";
import { createServiceIdentity } from "../../cloudflare-room/src/office-core-service-identity.mjs";
import { createGatewayNodeListener, createOfficeMcpGateway } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { killSwitchAt, markReady, ownerDirectory, readConfig, readOwnerFile } from "./files.mjs";
import { listenOnSocket, socketTransport } from "./link.mjs";
import { buildEventsClient, eventsEnabled, startCoreEvents } from "./events.mjs";
import { edgeLinkPaths, edgeLinkSettings, startEdgeLink } from "./edge-link.mjs";
import { startCluster } from "./pg-cluster.mjs";
import { buildMeetingGate, gatewayMeetingRoom, MEETING_LIFECYCLE_GATE, meetingDispatchEnabled, meetingEnabled, meetingTriage, startCoreMeeting,
  withMeetingPath } from "./meeting.mjs";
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

/**
 * Core: the real-seat Test gate of the configured room, served on the link socket only. With events
 * enabled (events.mjs), the core events path shares that socket, the link key and the one checkpoint.
 */
export async function startCore({ paths, Pool, db = DB_HOST, now = Date.now, log = () => {}, env = process.env }) {
  const room = await readConfig(paths.config);
  const edgeSettings = edgeLinkSettings(env); // package M: null unless AI_OFFICE_EDGE_LINK_ENABLED is exactly "true"
  // N5: triage over the edge link needs core's own triage (AI_OFFICE_TASK_TRIAGE); refused before anything opens.
  if (edgeSettings?.triage === true && env.AI_OFFICE_TASK_TRIAGE !== "true") {
    throw Object.assign(new Error("E_EDGE_LINK_TRIAGE"), { code: "E_EDGE_LINK_TRIAGE" });
  }
  const dispatchOn = meetingDispatchEnabled(env); // N7-A3: refused here when asked for without meetings and triage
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
    const checkpoint = createSeatCheckpoint({ path: paths.checkpoint, ...room });
    const identity = identityFrom(paths);
    // N3, default off: Dot's triage of owner task requests, only when AI_OFFICE_TASK_TRIAGE is exactly "true" and both
    // reviewed core functions are in their exact shape (office-room-task-request-triage.mjs).
    const triageOwn = env.AI_OFFICE_TASK_TRIAGE === "true" ? await (await import("./task-triage.mjs")).startTriage({ pool, room, checkpoint, now })
      : undefined;
    // N7-A2, default off: with meetings on, N3's accept is refused in core (meeting.mjs); list and decline stay.
    const meetingOn = meetingEnabled(env);
    const triage = triageOwn && meetingOn ? meetingTriage(triageOwn) : triageOwn;
    const seatGate = createCoreSeatGateHandler({ enabled: true, killSwitch: killSwitchAt(paths.control),
      openStore: scope => createPgRoomStoragePort({ pool, ...scope }), checkpoint,
      now, sleep, ...room, gateLimits: GATE_LIMITS, identity, allowedHost: LINK_HOST, limits: CORE_LIMITS, log, ...(triage ? { triage } : {}),
      ...(meetingOn ? MEETING_LIFECYCLE_GATE : {}) });
    const events = eventsEnabled(env) ? startCoreEvents({ pool, paths, room, checkpoint, identity, seatGate, now, sleep, log, meetingOn }) : null;
    const meeting = meetingOn ? await startCoreMeeting({ pool, room, checkpoint, identity, killSwitch: killSwitchAt(paths.control), now, sleep, log,
      dispatch: dispatchOn })
      : null;
    const handler = meeting ? withMeetingPath(events ? events.handler : seatGate, meeting) : events ? events.handler : seatGate;
    const server = createServer({ requestTimeout: 20000, headersTimeout: 5000, maxHeaderSize: 8192 },
      createCoreSeatGateNodeListener(handler, { maxBodyBytes: CORE_LIMITS.maxBodyBytes, bodyTimeoutMs: 5000 }));
    await listenOnSocket(server, paths.socket);
    let edge = null;
    if (edgeSettings) {
      try {
        edge = await startEdgeLink({ settings: edgeSettings, paths: edgeLinkPaths(dirname(paths.state)), linkSocket: paths.socket,
          linkSecret: paths.linkSecret, room, eventsTenant: events?.tenant ?? null, openStore: scope => createPgRoomStoragePort({ pool, ...scope }),
          checkpoint, eventsRoute: events?.runtime.route ?? null, triage: edgeSettings.triage === true ? triage : null,
          // N7-A4: the meeting path on the edge link, only with AI_OFFICE_EDGE_LINK_MEETING (which needs AI_OFFICE_MEETING).
          meeting: edgeSettings.meeting === true ? (await import("./edge-link-meeting.mjs")).edgeLinkMeetingSource({ pool, room, checkpoint, now,
            dispatch: edgeSettings.meetingDispatch === true }) : null,
          // N7-A4 fix: the edge link's seat gate keeps core's meeting-only lifecycle whenever core's meetings are on.
          meetingLifecycle: meetingOn,
          killSwitch: killSwitchAt(paths.control), now, sleep, log });
      } catch (error) {
        await closeServer(server);
        throw error;
      }
    }
    events?.start();
    return { room, events, edge, close: async () => { await edge?.close(); await events?.stop(); await closeServer(server); await pool.end(); } };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

/** Gateway: the MCP gateway, asking core over the link socket. Off unless enabled is exactly true. */
export function buildGateway({ paths, enabled, events = false, triage = false, meeting = null, meetingDispatch = false, now = Date.now,
  log = () => {} }) {
  const identity = identityFrom(paths), transport = socketTransport(paths.socket);
  const gate = createCoreSeatGateClient({ enabled: true, baseUrl: "http://" + LINK_HOST, identity,
    limits: CLIENT_LIMITS, now, random: size => randomBytes(size), transport });
  // Events: only the signed client for the core events path; no record, key or database on this side.
  const extra = events === true ? { events: buildEventsClient({ identity, transport, now }) } : {};
  // N7-A2, default off: `meeting` is the room the operator named (gatewayMeetingRoom); the tools forward over the same socket.
  const meetingGate = meeting === null ? {} : buildMeetingGate({ identity, transport, room: meeting, inspect: (bearer, options) => gate.inspect(bearer, options), now });
  return createOfficeMcpGateway({ enabled, killSwitch: killSwitchAt(paths.control), gate: { ...gate, ...meetingGate },
    allowedHost: `${GATEWAY.alias}:${GATEWAY.port}`, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now,
    sleep, log, ...extra, triageTools: triage === true, meetingTools: meeting !== null, meetingDispatchTool: meetingDispatch === true });
}

export async function runCore({ signal, say, paths, env = process.env }) {
  const core = await startCore({ paths, env });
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
  const gateway = buildGateway({ paths, enabled, events: eventsEnabled(env), triage: env.AI_OFFICE_TASK_TRIAGE === "true",
    meeting: meetingEnabled(env) ? gatewayMeetingRoom(env) : null, meetingDispatch: meetingDispatchEnabled(env) });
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
