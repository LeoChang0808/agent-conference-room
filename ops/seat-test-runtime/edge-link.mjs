// Package M: the edge-only core link. A second Unix socket on core, separate from the core link the gateway uses
// (link.mjs), for the external connector edge (ops/connector-edge, uid 65532). Off unless AI_OFFICE_EDGE_LINK_ENABLED
// is exactly "true" (compose.edge-link.json); there is no TCP listener and no fallback to one.
//
// What keeps it apart from the core link:
//   - its own volume and directory: owned by core, group AI_OFFICE_EDGE_LINK_GID (never core's own group, which every
//     runtime container shares, and never root's), mode 0710 (setgid allowed): the edge's group may pass through but
//     not list or write. The socket is 0660 in that group. Anything else at the path, or any other mode, stops core.
//   - its own signing key (office-edge-link-key.mjs): never the core link key, bound to core's tenant and room, with
//     the HMAC key derived from that binding, so a request signed for another tenant or room does not verify here.
//     Core's tenant is its own setting, AI_OFFICE_EDGE_LINK_TENANT, required whether or not core events run; with
//     events it must also be the events tenant. A key for any other tenant stops core; a request signed for another
//     tenant is refused at the signature check, before any gate call, so it writes nothing.
//   - its own Host (core.edge-link), nonce caches, in-flight bounds and handler instances.
//   - a route allowlist: the seat gate path, and the events path only when core runs MCP Events. Any other path is
//     a fixed 404. N5: Dot's triage of owner task requests (N3) reaches the seat gate path only when
//     AI_OFFICE_EDGE_LINK_TRIAGE is also exactly "true" and core itself runs the triage (AI_OFFICE_TASK_TRIAGE); the
//     triage decides Dot, scopes, revocation, expiry and the room again inside its own transaction. On the events path core inspects the bearer itself and accepts only the Dot seat, on the first
//     inspection and on every recheck G1 asks for. N7-A4: the meeting path (/internal/meeting/v1) only when
//     AI_OFFICE_EDGE_LINK_MEETING is also exactly "true" and core itself runs meetings (AI_OFFICE_MEETING): a second
//     instance of A2's meeting link handler with this link's identity, Host, nonces and bounds, over core's own strict
//     meetings and seat gate; core decides room, chair, seat, authority and phase again, as on the gateway's link.
//     N7-A4 part 2: Dot's meetingDispatch on that path only when AI_OFFICE_EDGE_LINK_MEETING_DISPATCH is also exactly
//     "true" beside core's own dispatch (AI_OFFICE_MEETING_DISPATCH, A3): the same createPgMeetingDispatch for this room.
// Everything behind it is the core's existing handlers: the P1 "test-seat" gate with the room lock and checkpoint
// decides every operation (revocation, expiry, epoch), and events keep their transaction recheck.
import { createServer } from "node:http";
import { connect } from "node:net";
import { chmod, chown, lstat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createCoreSeatGateHandler, createCoreSeatGateNodeListener, CORE_SEAT_GATE_PATH } from "../../cloudflare-room/src/office-core-seat-gate.mjs";
import { createCoreEventsHandler, createCoreLinkRouter, CORE_EVENTS_PATH } from "../../cloudflare-room/src/office-mcp-events-core.mjs";
import { EDGE_LINK_HOST, edgeLinkIdentity, readEdgeLinkKeyFile, sameSecret } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { createMeetingLinkHandler, MEETING_LINK_PATH } from "../../cloudflare-room/src/office-meeting-link.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { readOwnerFile } from "./files.mjs";
import { GATE_LIMITS } from "./layout.mjs";

export const EDGE_LINK_FLAG = "AI_OFFICE_EDGE_LINK_ENABLED";
export const EDGE_LINK_GID = "AI_OFFICE_EDGE_LINK_GID";
export const EDGE_LINK_TENANT = "AI_OFFICE_EDGE_LINK_TENANT";
export const EDGE_LINK_VOLUME = "AI_OFFICE_EDGE_LINK_VOLUME";
export const EDGE_LINK_TRIAGE = "AI_OFFICE_EDGE_LINK_TRIAGE"; // N5: absent (off) or exactly "true"; only with the edge link on
export const EDGE_LINK_MEETING = "AI_OFFICE_EDGE_LINK_MEETING"; // N7-A4: absent (off) or exactly "true"; needs the edge link and AI_OFFICE_MEETING
// N7-A4 part 2: absent (off) or exactly "true"; needs AI_OFFICE_EDGE_LINK_MEETING and core's AI_OFFICE_MEETING_DISPATCH (A3)
export const EDGE_LINK_MEETING_DISPATCH = "AI_OFFICE_EDGE_LINK_MEETING_DISPATCH";
// The shared socket volume of one Test deployment: an explicit name with its own suffix, never a fixed global name,
// so two deployments on one host cannot share a socket volume by default. compose.edge-link.json and the edge's
// compose file both take it from the same variable, and only the intended edge mounts it.
export const EDGE_LINK_VOLUME_NAME = /^ai-office-edge-link-[a-z0-9][a-z0-9-]{7,47}$/;
// Values for this Test runtime, not approved production limits; smaller than the gateway's link.
export const EDGE_LINK_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxInFlight: 8, callTimeoutMs: 10000, clockSkewMs: 5000,
  maxNonces: 4096 });
export const EDGE_LINK_EVENTS_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxInFlight: 4, callTimeoutMs: 10000, clockSkewMs: 5000,
  maxNonces: 4096 });
export const EDGE_LINK_MEETING_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxInFlight: 4, callTimeoutMs: 10000, clockSkewMs: 5000,
  maxNonces: 4096 });

const coded = code => Object.assign(new Error(code), { code });
const closeServer = server => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });

/** Where the edge link lives in the core container (root "/" there; tests pass a temporary directory). */
export function edgeLinkPaths(root = "/") {
  return Object.freeze({
    dir: join(root, "edge-link"),                      // volume ai-office-edge-link (memory), shared with the edge only
    socket: join(root, "edge-link/core.sock"),
    key: join(root, "secrets/edge-link/key.json"),     // core's copy of the edge link key (read-only bind, owner 999, 0600)
  });
}

/**
 * null when off; { gid, tenant } when AI_OFFICE_EDGE_LINK_ENABLED is exactly "true". Any other value of the flag,
 * or a gid or tenant without it, is refused; so is a missing or malformed gid or tenant.
 */
export function edgeLinkSettings(env = {}) {
  if (env[EDGE_LINK_FLAG] === undefined) {
    if ([EDGE_LINK_GID, EDGE_LINK_TENANT, EDGE_LINK_VOLUME, EDGE_LINK_TRIAGE, EDGE_LINK_MEETING, EDGE_LINK_MEETING_DISPATCH].some(name => env[name] !== undefined)) {
      throw coded("E_EDGE_LINK_SETTINGS");
    }
    return null;
  }
  if (env[EDGE_LINK_FLAG] !== "true") throw coded("E_EDGE_LINK_SETTINGS");
  const text = env[EDGE_LINK_GID];
  if (typeof text !== "string" || !/^[1-9][0-9]{0,9}$/.test(text) || Number(text) > 2147483646) throw coded("E_EDGE_LINK_GID");
  const tenant = env[EDGE_LINK_TENANT];
  if (typeof tenant !== "string" || !/^tenant-[a-z0-9-]{1,48}$/.test(tenant)) throw coded("E_EDGE_LINK_TENANT");
  const volume = env[EDGE_LINK_VOLUME];
  if (typeof volume !== "string" || !EDGE_LINK_VOLUME_NAME.test(volume)) throw coded("E_EDGE_LINK_VOLUME");
  if (env[EDGE_LINK_TRIAGE] !== undefined && env[EDGE_LINK_TRIAGE] !== "true") throw coded("E_EDGE_LINK_TRIAGE");
  // N7-A4: the meeting path only beside core's own meetings (A2), refused before a pool or socket opens.
  if (env[EDGE_LINK_MEETING] !== undefined && (env[EDGE_LINK_MEETING] !== "true" || env.AI_OFFICE_MEETING !== "true")) {
    throw coded("E_EDGE_LINK_MEETING");
  }
  // N7-A4 part 2: Dot's dispatch on the edge link's meeting path, only beside core's own dispatch (whose prerequisites
  // core's start checks: AI_OFFICE_MEETING, AI_OFFICE_TASK_TRIAGE and N3's reviewed decide function).
  if (env[EDGE_LINK_MEETING_DISPATCH] !== undefined && (env[EDGE_LINK_MEETING_DISPATCH] !== "true" || env[EDGE_LINK_MEETING] !== "true" ||
    env.AI_OFFICE_MEETING_DISPATCH !== "true")) throw coded("E_EDGE_LINK_MEETING");
  return Object.freeze({ gid: Number(text), tenant, volume, ...(env[EDGE_LINK_TRIAGE] === "true" ? { triage: true } : {}),
    ...(env[EDGE_LINK_MEETING] === "true" ? { meeting: true } : {}),
    ...(env[EDGE_LINK_MEETING_DISPATCH] === "true" ? { meetingDispatch: true } : {}) });
}

/**
 * The directory: a real directory owned by core, in the edge group, mode 0710 (the setgid bit may be set). The
 * group is never core's own primary group or root's.
 */
async function checkDirectory(dir, gid, ids) {
  if (gid === 0 || gid === ids.gid) throw coded("E_EDGE_LINK_GID");
  const info = await lstat(dir).catch(() => null);
  if (!info || !info.isDirectory() || info.uid !== ids.uid || info.gid !== gid || (info.mode & 0o777) !== 0o710 ||
    (info.mode & 0o5000) !== 0) throw coded("E_EDGE_LINK_UNSAFE");
}

/**
 * Probes a socket path: "live" when something accepts, "dead" on ECONNREFUSED, "gone" when it has vanished (ENOENT).
 * Any other error, or no answer within timeoutMs, is E_SOCKET_PROBE: the caller must not replace the socket.
 */
export function probeSocket(socketPath, { timeoutMs = 1000, dial = path => connect(path) } = {}) {
  return new Promise((resolve, reject) => {
    let done = false, socket;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(coded("E_SOCKET_PROBE")), timeoutMs);
    try {
      socket = dial(socketPath);
    } catch {
      return finish(coded("E_SOCKET_PROBE"));
    }
    socket.once("connect", () => finish(null, "live"));
    socket.once("error", error => finish(error?.code === "ECONNREFUSED" ? null : error?.code === "ENOENT" ? null : coded("E_SOCKET_PROBE"),
      error?.code === "ECONNREFUSED" ? "dead" : "gone"));
  });
}

/**
 * Listens on the edge socket; 0660, edge group. A leftover socket of core's is replaced only when a probe shows it is
 * dead (ECONNREFUSED) or already gone; a live one is E_SOCKET_IN_USE, a failed probe fails closed, and anything that
 * is not core's socket is E_SOCKET_PATH_TAKEN.
 */
export async function listenOnEdgeLink(server, socketPath, gid, ids = processIds(), { probe = probeSocket } = {}) {
  await checkDirectory(dirname(socketPath), gid, ids);
  const existing = await lstat(socketPath).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (existing) {
    if (!existing.isSocket() || existing.uid !== ids.uid) throw coded("E_SOCKET_PATH_TAKEN");
    const state = await probe(socketPath);
    if (state === "live") throw coded("E_SOCKET_IN_USE");
    if (state === "dead") await unlink(socketPath).catch(error => { if (error.code !== "ENOENT") throw error; });
    else if (state !== "gone") throw coded("E_SOCKET_PROBE");
  }
  const previous = process.umask(0o117);
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
  } finally {
    process.umask(previous);
  }
  try {
    const made = await lstat(socketPath);
    if (made.gid !== gid) await chown(socketPath, -1, gid); // a setgid directory already gave it the group
    await chmod(socketPath, 0o660);
    const info = await lstat(socketPath);
    if (!info.isSocket() || info.uid !== ids.uid || info.gid !== gid || (info.mode & 0o777) !== 0o660) throw coded("E_EDGE_LINK_UNSAFE");
  } catch (error) {
    await closeServer(server);
    throw error.code === "E_EDGE_LINK_UNSAFE" ? error : coded("E_EDGE_LINK_UNSAFE");
  }
}

const processIds = () => ({ uid: process.getuid(), gid: process.getgid() });

/**
 * The router behind the edge socket: the seat gate, and the events path only with an events route. Both use the
 * edge link identity and Host, and their own nonce caches and bounds.
 */
export function createEdgeLinkHandler({ identity, killSwitch, openStore, checkpoint, room, eventsRoute, triage, meeting, meetingLifecycle = false, now,
  sleep, log = () => {} }) {
  if (typeof meetingLifecycle !== "boolean") throw new TypeError("meetingLifecycle must be true or false");
  // N5: core's own triage for this room, only when passed (the seat gate refuses a triage for any other room).
  const seatGate = createCoreSeatGateHandler({ enabled: true, killSwitch, openStore, checkpoint, now, sleep, ...room,
    gateLimits: GATE_LIMITS, identity, allowedHost: EDGE_LINK_HOST, limits: EDGE_LINK_LIMITS,
    log: entry => log({ link: "edge", path: "seat-gate", ...entry }), ...(triage ? { triage } : {}),
    // N7-A4 fix: with core's meetings on, the same meeting-only lifecycle policy as core's own link (MEETING_LIFECYCLE_GATE):
    // a fresh ordinary task.created is refused, v2 meeting tasks open, exact replays of older tasks stay. Never internal create.
    ...(meetingLifecycle ? { meetingTasks: true, meetingOnlyCreation: true } : {}) });
  const routes = { [CORE_SEAT_GATE_PATH]: seatGate };
  if (eventsRoute) {
    const gate = createSeatCredentialTaskGate({ openStore, ...room, now, limits: GATE_LIMITS.limits,
      requestsPerMinute: GATE_LIMITS.requestsPerMinute, cursorTtlMs: GATE_LIMITS.cursorTtlMs, enabled: true, profile: "test-seat",
      checkpoint });
    // Only the Dot seat's events go over the edge link; the check runs on each inspection, rechecks included.
    const dotOnly = async bearer => {
      const seen = await gate.inspect(bearer);
      if (seen?.seat !== "dot") throw coded("E_FORBIDDEN");
      return seen;
    };
    routes[CORE_EVENTS_PATH] = createCoreEventsHandler({ enabled: true, killSwitch, identity, allowedHost: EDGE_LINK_HOST,
      limits: EDGE_LINK_EVENTS_LIMITS, inspect: dotOnly, route: eventsRoute, now, sleep,
      log: entry => log({ link: "edge", path: "events", ...entry }) });
  }
  // N7-A4: core's own strict meetings and seat gate inspection, only when passed; this link's identity, Host and bounds.
  if (meeting) {
    routes[MEETING_LINK_PATH] = createMeetingLinkHandler({ enabled: true, killSwitch, identity, allowedHost: EDGE_LINK_HOST,
      limits: EDGE_LINK_MEETING_LIMITS, room: { environment: room.environment, officeId: room.officeId, roomId: room.roomId },
      threads: meeting.threads, inspect: meeting.inspect, ...(meeting.dispatch !== undefined ? { dispatch: meeting.dispatch } : {}), now, sleep, log: entry => log({ link: "edge", path: "meeting", ...entry }) });
  }
  return createCoreLinkRouter(routes);
}

/**
 * Core side: reads core's copy of the edge link key (refused if it is the core link key), checks its binding against
 * core's own tenant (settings.tenant) and room, and listens on the edge socket. `eventsTenant` is the events tenant
 * when core events run (it must equal settings.tenant), else null.
 */
export async function startEdgeLink({ settings, paths = edgeLinkPaths(), linkSocket, linkSecret, room, eventsTenant = null, openStore,
  checkpoint, eventsRoute = null, triage = null, meeting = null, meetingLifecycle = false, killSwitch, now = Date.now, sleep, log = () => {}, ids = processIds(),
  probe = probeSocket }) {
  if (!settings) throw coded("E_EDGE_LINK_OFF");
  // N5: the triage goes over the edge link exactly when asked for, and only core's own triage can be passed.
  if ((settings.triage === true) !== (triage !== null)) throw coded("E_EDGE_LINK_TRIAGE");
  // N7-A4: the meeting likewise, and only with core's meetings (threads and its seat gate inspection).
  if ((settings.meeting === true) !== (meeting !== null) ||
    meeting !== null && (typeof meeting?.inspect !== "function" || typeof meeting.threads !== "object") ||
    typeof meetingLifecycle !== "boolean" || settings.meeting === true && meetingLifecycle !== true ||
    // N7-A4 part 2: the dispatch goes with the meeting exactly when asked for.
    (settings.meetingDispatch === true) !== (meeting?.dispatch !== undefined)) throw coded("E_EDGE_LINK_MEETING");
  if (typeof settings.tenant !== "string" || !/^tenant-[a-z0-9-]{1,48}$/.test(settings.tenant)) throw coded("E_EDGE_LINK_TENANT");
  if (eventsTenant !== null && eventsTenant !== settings.tenant) throw coded("E_EDGE_LINK_TENANT");
  if (dirname(paths.socket) === dirname(linkSocket) || paths.dir !== dirname(paths.socket)) throw coded("E_EDGE_LINK_SHARED");
  const key = await readEdgeLinkKeyFile(paths.key, { owner: ids.uid });
  // Never the core link key: not its key ID, not its secret.
  try {
    const link = JSON.parse(readOwnerFile(linkSecret));
    const linkKey = Buffer.from(String(link.secret), "base64url");
    const shared = link.keyId === key.keyId || sameSecret(linkKey, key.secret);
    linkKey.fill(0);
    if (shared) throw coded("E_EDGE_LINK_KEY_SHARED");
  } catch (error) {
    key.secret.fill(0);
    throw error.code === "E_EDGE_LINK_KEY_SHARED" ? error : coded("E_EDGE_LINK_KEY_UNSAFE");
  }
  const expected = { tenant: settings.tenant, officeId: room.officeId, roomId: room.roomId };
  const identity = edgeLinkIdentity(key, expected);
  const handler = createEdgeLinkHandler({ identity, killSwitch, openStore, checkpoint, room, eventsRoute, now, sleep, log,
    ...(triage !== null ? { triage } : {}), ...(meeting !== null ? { meeting } : {}), meetingLifecycle });
  const server = createServer({ requestTimeout: 20000, headersTimeout: 5000, maxHeaderSize: 8192 },
    createCoreSeatGateNodeListener(handler, { maxBodyBytes: EDGE_LINK_LIMITS.maxBodyBytes, bodyTimeoutMs: 5000 }));
  await listenOnEdgeLink(server, paths.socket, settings.gid, ids, { probe });
  return Object.freeze({ socketPath: paths.socket, binding: expected, events: Boolean(eventsRoute), triage: triage !== null,
    meeting: meeting !== null,
    close: () => closeServer(server) });
}
