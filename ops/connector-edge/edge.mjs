// The external Test connector edge as a runnable process, default off and
// offline until an operator turns it on. It listens on one public-edge Unix socket, plus a separate
// local-only Unix socket only in explicit direct Dot mode,
// never on a TCP port, so the only peer that can reach it is a process running
// as the same user with the socket volume mounted: the tunnel connector
// (cloudflared, `service: unix:/run/connector-edge/edge.sock`). Nothing is
// published on the host. The gateway behind the edge asks the core seat gate
// (and, for the Dot seat, core's MCP Events) over the edge-only core link: a
// Unix socket that core owns, in a group this process belongs to, signed with
// the edge link key (office-edge-link-key.mjs). There is no TCP option and no
// fallback: the edge joins no network, and a missing core socket refuses the
// start and then each call. It has no database credential.
//
// Environment (all read once at start; anything missing or malformed refuses to start):
//   CONNECTOR_EDGE_ENABLED     exactly "true" to start at all; otherwise the process exits without listening
//   CONNECTOR_EDGE_PUBLIC_HOST the one Test hostname the tunnel routes here (lower case, no port)
//   CONNECTOR_EDGE_SOCKET      absolute socket path, in a directory owned by this user with mode 0700
//   CONNECTOR_EDGE_CONTROL     absolute control directory: the edge runs only while it holds a file "run"
//                              and no file "kill" (read on every request; unreadable counts as stopped)
//   CONNECTOR_EDGE_CORE_SOCKET absolute path of core's edge link socket (package M)
//   CONNECTOR_EDGE_CORE_UID    the user that owns it (core: 999)
//   CONNECTOR_EDGE_CORE_GID    its group: the edge link group, which this process must belong to
//   CONNECTOR_EDGE_CORE_VOLUME this Test deployment's edge link volume name (ai-office-edge-link-<unique suffix>), the
//                              same value core is given; no fixed default
//   CONNECTOR_EDGE_SERVICE_KEY absolute path of the edge's copy of the edge link key (owner-only 0600), bound to the
//                              Test room; with the Dot client it must be the Dot room below
//   (CONNECTOR_EDGE_CORE_URL is refused: there is no TCP path to core)
//   CONNECTOR_EDGE_DUET_OAUTH  exactly "true" to add the Claude Duet pairing front; then also
//   CONNECTOR_EDGE_CLIENT_ID   the pre-registered client ID, and
//   CONNECTOR_EDGE_PAIRING     absolute pairing file path (owner 0600, owner-only directory)
//   CONNECTOR_EDGE_DOT_DIRECT exactly "true" for local-only Dot on a separate Unix socket, mutually exclusive with Dot OAuth.
//   CONNECTOR_EDGE_DOT_DIRECT_SOCKET absolute path in its own owner-only directory/volume, never mounted by relay.
//   CONNECTOR_EDGE_DOT_OAUTH   exactly "true" to add the Dot (ChatGPT) client; then also
//   CONNECTOR_EDGE_DOT_CLIENT_ID     its pre-registered client ID (not the Claude one)
//   CONNECTOR_EDGE_DOT_REDIRECT_URI  the exact callback from that client's registration (https, on chatgpt.com or openai.com)
//   CONNECTOR_EDGE_DOT_PAIRING       absolute pairing file path in a directory of its own (not Claude's, not any other edge directory)
//   CONNECTOR_EDGE_PAIRING_CODE, CONNECTOR_EDGE_DOT_PAIRING_CODE
//                              operator-only: where pair.mjs writes each pairing code (a directory of its own, never the
//                              pairing, socket, control or key directory); the edge itself never reads them
//   CONNECTOR_EDGE_TENANT, CONNECTOR_EDGE_OFFICE_ID, CONNECTOR_EDGE_ROOM_ID
//                              the Test room this edge's gateway serves (server-selected); the Dot client is bound to it
//   CONNECTOR_EDGE_TASK_TRIAGE absent (off) or exactly "true" (N5): Dot's two triage tools of owner task requests, only
//                              with the Dot client; core must run the triage over its edge link (AI_OFFICE_EDGE_LINK_TRIAGE)
//   CONNECTOR_EDGE_MEETING     absent (off) or exactly "true" (N7-A4): the four meeting tools (open and decide for Dot,
//                              read and contribute for each seat), only with the Dot client (its key is bound to the Dot
//                              room); forwarded on the same edge link socket and key to core's meeting path
//                              (AI_OFFICE_EDGE_LINK_MEETING), where core decides everything again
//   CONNECTOR_EDGE_MEETING_DISPATCH absent (off) or exactly "true" (N7-A4 part 2): Dot's office_meeting_dispatch (A3),
//                              only with CONNECTOR_EDGE_MEETING and CONNECTOR_EDGE_TASK_TRIAGE; core must run the dispatch
//                              over its edge link (AI_OFFICE_EDGE_LINK_MEETING_DISPATCH)
import { randomBytes } from "node:crypto";
import { promises as fs, readdirSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnectorEdge, createFilePairingStore, OPENAI_REDIRECT_DOMAINS } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { overlapDirs } from "../../cloudflare-room/src/office-connector-pairing-cli.mjs";
import { createCoreSeatGateClient } from "../../cloudflare-room/src/office-core-seat-gate-client.mjs";
import { EDGE_LINK_HOST, edgeLinkIdentity, readEdgeLinkKeyFile } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { createCoreEventsClient } from "../../cloudflare-room/src/office-mcp-events-core-client.mjs";
import { createMeetingLinkClient, meetingGateOperations } from "../../cloudflare-room/src/office-meeting-link-client.mjs";
import { createGatewayNodeListener, createOfficeMcpGateway, GATEWAY_PROTOCOL_REJECTIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";

// First-Test values, well inside each module's bounds. Not a production policy.
export const EDGE_GATEWAY_LIMITS = Object.freeze({ maxBodyBytes: 16384, requestsPerMinute: 60, failedAuthPerMinute: 10,
  maxSessions: 8, maxSessionsPerCredential: 2, maxPendingPerCredential: 4, sessionIdleMs: 600000, sessionMaxMs: 3600000,
  callTimeoutMs: 5000 });
export const EDGE_OAUTH_LIMITS = Object.freeze({ pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 4, maxAttempts: 3,
  requestsPerMinute: 30, maxFormBytes: 2048, callTimeoutMs: 5000 });
export const EDGE_CLIENT_LIMITS = Object.freeze({ timeoutMs: 4500, maxOutstanding: 16, maxResponseBytes: 65536 });
export const EDGE_EVENTS_CLIENT_LIMITS = Object.freeze({ timeoutMs: 4500, maxOutstanding: 4, maxResponseBytes: 65536 });
// A decided meeting view can hold every contribution and the decision; still inside A2's client bounds.
export const EDGE_MEETING_CLIENT_LIMITS = Object.freeze({ timeoutMs: 4500, maxOutstanding: 4, maxResponseBytes: 262144 });
export const EDGE_LISTENER_LIMITS = Object.freeze({ maxBodyBytes: 16384, bodyTimeoutMs: 5000, maxHeaderCount: 48 });
export const BEARER_PATTERN = /^aot_[A-Za-z0-9_-]{43}$/;

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;
const KNOWN = ["CONNECTOR_EDGE_ENABLED", "CONNECTOR_EDGE_PUBLIC_HOST", "CONNECTOR_EDGE_SOCKET", "CONNECTOR_EDGE_CONTROL",
  "CONNECTOR_EDGE_CORE_SOCKET", "CONNECTOR_EDGE_CORE_UID", "CONNECTOR_EDGE_CORE_GID", "CONNECTOR_EDGE_CORE_VOLUME",
  "CONNECTOR_EDGE_SERVICE_KEY", "CONNECTOR_EDGE_DUET_OAUTH", "CONNECTOR_EDGE_CLIENT_ID",
  "CONNECTOR_EDGE_PAIRING", "CONNECTOR_EDGE_DOT_DIRECT", "CONNECTOR_EDGE_DOT_DIRECT_SOCKET", "CONNECTOR_EDGE_DOT_OAUTH", "CONNECTOR_EDGE_DOT_CLIENT_ID", "CONNECTOR_EDGE_DOT_REDIRECT_URI",
  "CONNECTOR_EDGE_DOT_PAIRING", "CONNECTOR_EDGE_TENANT", "CONNECTOR_EDGE_OFFICE_ID", "CONNECTOR_EDGE_ROOM_ID",
  "CONNECTOR_EDGE_PAIRING_CODE", "CONNECTOR_EDGE_DOT_PAIRING_CODE", "CONNECTOR_EDGE_TASK_TRIAGE", "CONNECTOR_EDGE_MEETING",
  "CONNECTOR_EDGE_MEETING_DISPATCH"];
const DOT_NAMES = ["CONNECTOR_EDGE_DOT_CLIENT_ID", "CONNECTOR_EDGE_DOT_REDIRECT_URI", "CONNECTOR_EDGE_DOT_PAIRING", "CONNECTOR_EDGE_DOT_PAIRING_CODE"];
const ROOM_NAMES = ["CONNECTOR_EDGE_TENANT", "CONNECTOR_EDGE_OFFICE_ID", "CONNECTOR_EDGE_ROOM_ID"];
const uid = () => typeof process.getuid === "function" ? process.getuid() : null;
const absolute = value => typeof value === "string" && isAbsolute(value) && resolve(value) === value && !value.includes("\0");
const usage = reason => Object.assign(new TypeError("E_EDGE_CONFIG"), { code: "E_EDGE_CONFIG", reason });

/**
 * Reads the configuration from an environment object. Returns { enabled: false }
 * unless CONNECTOR_EDGE_ENABLED is exactly "true". Any other CONNECTOR_EDGE_*
 * name, a port, or a malformed value is refused: there is no TCP option.
 */
export function loadEdgeConfig(env) {
  // No TCP path to core, in any form: the old address setting is refused outright.
  if (env.CONNECTOR_EDGE_CORE_URL !== undefined) throw usage("core_tcp");
  const names = Object.keys(env).filter(name => name.startsWith("CONNECTOR_EDGE_"));
  const unknown = names.find(name => !KNOWN.includes(name));
  if (unknown) throw usage("unknown:" + unknown);
  if (env.CONNECTOR_EDGE_ENABLED !== "true") return Object.freeze({ enabled: false });
  const host = env.CONNECTOR_EDGE_PUBLIC_HOST;
  if (typeof host !== "string" || host.length > 253 || !HOST.test(host)) throw usage("public_host");
  for (const name of ["CONNECTOR_EDGE_SOCKET", "CONNECTOR_EDGE_CONTROL", "CONNECTOR_EDGE_SERVICE_KEY"]) {
    if (!absolute(env[name])) throw usage(name);
  }
  if (Buffer.byteLength(env.CONNECTOR_EDGE_SOCKET) > 100) throw usage("socket_length");
  const coreSocket = env.CONNECTOR_EDGE_CORE_SOCKET;
  if (!absolute(coreSocket) || Buffer.byteLength(coreSocket) > 100) throw usage("core_socket");
  const ids = ["CONNECTOR_EDGE_CORE_UID", "CONNECTOR_EDGE_CORE_GID"].map(name => {
    if (!/^(0|[1-9][0-9]{0,9})$/.test(env[name] ?? "") || Number(env[name]) > 2147483646) throw usage(name === "CONNECTOR_EDGE_CORE_UID" ? "core_uid" : "core_gid");
    return Number(env[name]);
  });
  if (ids[1] === 0) throw usage("core_gid");
  if (!/^ai-office-edge-link-[a-z0-9][a-z0-9-]{7,47}$/.test(env.CONNECTOR_EDGE_CORE_VOLUME ?? "")) throw usage("core_volume");
  const { oauth, dot, direct } = oauthSettings(env);
  const dotRoom = dot?.room ?? direct?.room;
  // N5: Dot's triage tools, only beside the Dot client (its key is bound to the Dot room); the gateway lists them to Dot only.
  if (env.CONNECTOR_EDGE_TASK_TRIAGE !== undefined && env.CONNECTOR_EDGE_TASK_TRIAGE !== "true") throw usage("task_triage");
  if (env.CONNECTOR_EDGE_TASK_TRIAGE === "true" && !dotRoom) throw usage("task_triage_dot");
  // N7-A4: the meeting tools, likewise only beside the Dot client; the gateway lists open and decide to Dot only.
  if (env.CONNECTOR_EDGE_MEETING !== undefined && env.CONNECTOR_EDGE_MEETING !== "true") throw usage("meeting");
  if (env.CONNECTOR_EDGE_MEETING === "true" && !dotRoom) throw usage("meeting_dot");
  // N7-A4 part 2: Dot's dispatch tool, only beside the meeting and triage tools (as the gateway itself requires).
  if (env.CONNECTOR_EDGE_MEETING_DISPATCH !== undefined && (env.CONNECTOR_EDGE_MEETING_DISPATCH !== "true" ||
    env.CONNECTOR_EDGE_MEETING !== "true" || env.CONNECTOR_EDGE_TASK_TRIAGE !== "true")) throw usage("meeting_dispatch");
  // Each pairing store is dedicated: not in the socket, control or key directory; nor is a code directory.
  const edgeDirs = [dirname(env.CONNECTOR_EDGE_SOCKET), env.CONNECTOR_EDGE_CONTROL, dirname(env.CONNECTOR_EDGE_SERVICE_KEY)];
  for (const settings of [oauth, dot].filter(Boolean)) {
    if (edgeDirs.includes(dirname(settings.pairingPath))) throw usage("pairing_dir_shared");
    if (settings.codePath && edgeDirs.some(dir => overlapDirs(dir, dirname(settings.codePath)))) throw usage("code_dir_shared");
  }
  // Core's socket directory is core's alone: never inside or around one of this edge's own directories.
  const ownDirs = [...edgeDirs, ...[oauth, dot].filter(Boolean).flatMap(item => [item.pairingPath, item.codePath].filter(Boolean).map(dirname))];
  if (direct && [...ownDirs, dirname(coreSocket)].some(dir => overlapDirs(dir, dirname(direct.socketPath)))) throw usage("direct_socket_shared");
  if (ownDirs.some(dir => overlapDirs(dir, dirname(coreSocket)))) throw usage("core_socket_shared");
  return Object.freeze({ enabled: true, publicHost: host, socketPath: env.CONNECTOR_EDGE_SOCKET,
    controlDir: env.CONNECTOR_EDGE_CONTROL, coreSocket, coreUid: ids[0], coreGid: ids[1], serviceKeyPath: env.CONNECTOR_EDGE_SERVICE_KEY,
    oauth, dot, direct, dotRoom, triage: env.CONNECTOR_EDGE_TASK_TRIAGE === "true", meeting: env.CONNECTOR_EDGE_MEETING === "true",
    meetingDispatch: env.CONNECTOR_EDGE_MEETING_DISPATCH === "true" });
}

/**
 * The OAuth client settings alone (also read by the operator pairing command, so the client ID and pairing path it
 * writes to are exactly the ones the edge reads). Claude: CONNECTOR_EDGE_DUET_OAUTH; Dot: CONNECTOR_EDGE_DOT_OAUTH.
 * The Dot client needs its own client ID, the exact registered callback on an OpenAI domain, a pairing file in a
 * directory of its own (never Claude's), and the server's Test room. Nothing here registers a client.
 */
export function oauthSettings(env) {
  let oauth = null, dot = null, direct = null;
  if (env.CONNECTOR_EDGE_DUET_OAUTH !== undefined) {
    if (env.CONNECTOR_EDGE_DUET_OAUTH !== "true") throw usage("duet_oauth");
    if (!CLIENT_ID.test(env.CONNECTOR_EDGE_CLIENT_ID ?? "") || !absolute(env.CONNECTOR_EDGE_PAIRING)) throw usage("duet_oauth");
    oauth = Object.freeze({ clientId: env.CONNECTOR_EDGE_CLIENT_ID, pairingPath: env.CONNECTOR_EDGE_PAIRING,
      codePath: codePathOf(env.CONNECTOR_EDGE_PAIRING_CODE, env.CONNECTOR_EDGE_PAIRING) });
  } else if (env.CONNECTOR_EDGE_CLIENT_ID !== undefined || env.CONNECTOR_EDGE_PAIRING !== undefined ||
    env.CONNECTOR_EDGE_PAIRING_CODE !== undefined) {
    throw usage("duet_oauth");
  }
  if (env.CONNECTOR_EDGE_DOT_DIRECT !== undefined) {
    if (env.CONNECTOR_EDGE_DOT_DIRECT !== "true" || env.CONNECTOR_EDGE_DOT_OAUTH !== undefined ||
      DOT_NAMES.some(name => env[name] !== undefined) || !absolute(env.CONNECTOR_EDGE_DOT_DIRECT_SOCKET) ||
      Buffer.byteLength(env.CONNECTOR_EDGE_DOT_DIRECT_SOCKET) > 100) throw usage("dot_direct");
    direct = Object.freeze({ socketPath: env.CONNECTOR_EDGE_DOT_DIRECT_SOCKET, room: testRoom(env) });
  } else if (env.CONNECTOR_EDGE_DOT_DIRECT_SOCKET !== undefined) throw usage("dot_direct");
  if (env.CONNECTOR_EDGE_DOT_OAUTH !== undefined) {
    if (env.CONNECTOR_EDGE_DOT_OAUTH !== "true" || !CLIENT_ID.test(env.CONNECTOR_EDGE_DOT_CLIENT_ID ?? "") ||
      !absolute(env.CONNECTOR_EDGE_DOT_PAIRING)) throw usage("dot_oauth");
    if (!openAiCallback(env.CONNECTOR_EDGE_DOT_REDIRECT_URI)) throw usage("dot_redirect");
    const room = testRoom(env);
    if (oauth) {
      if (oauth.clientId === env.CONNECTOR_EDGE_DOT_CLIENT_ID) throw usage("dot_client_shared");
      if (dirname(oauth.pairingPath) === dirname(env.CONNECTOR_EDGE_DOT_PAIRING)) throw usage("dot_pairing_shared");
    }
    const codePath = codePathOf(env.CONNECTOR_EDGE_DOT_PAIRING_CODE, env.CONNECTOR_EDGE_DOT_PAIRING);
    if (oauth && codePath && [oauth.pairingPath, oauth.codePath].filter(Boolean).some(path => overlapDirs(dirname(path), dirname(codePath)))) {
      throw usage("code_dir_shared");
    }
    if (oauth?.codePath && overlapDirs(dirname(oauth.codePath), dirname(env.CONNECTOR_EDGE_DOT_PAIRING))) throw usage("code_dir_shared");
    dot = Object.freeze({ clientId: env.CONNECTOR_EDGE_DOT_CLIENT_ID, redirectUri: env.CONNECTOR_EDGE_DOT_REDIRECT_URI,
      pairingPath: env.CONNECTOR_EDGE_DOT_PAIRING, codePath, room: Object.freeze(room) });
  } else if (!direct && [...DOT_NAMES, ...ROOM_NAMES].some(name => env[name] !== undefined)) {
    throw usage("dot_oauth");
  }
  return { oauth, dot, direct };
}

function testRoom(env) {
  const room = { tenant: env.CONNECTOR_EDGE_TENANT, officeId: env.CONNECTOR_EDGE_OFFICE_ID, roomId: env.CONNECTOR_EDGE_ROOM_ID };
  if (!/^tenant-[a-z0-9-]{1,48}$/.test(room.tenant ?? "") || !/^office-test-[a-z0-9-]{1,48}$/.test(room.officeId ?? "") ||
      !/^room-test-[a-z0-9-]{1,48}$/.test(room.roomId ?? "")) throw usage("dot_room");
  return Object.freeze(room);
}

/** The operator-only code file path: absolute, in a directory other than the pairing file's; absent is allowed here. */
function codePathOf(value, pairingPath) {
  if (value === undefined) return null;
  if (!absolute(value) || overlapDirs(dirname(value), dirname(pairingPath))) throw usage("code_path");
  return value;
}

function openAiCallback(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === "https:" && url.href === value && !url.search && !url.hash && !url.username && !url.password && !url.port &&
    OPENAI_REDIRECT_DOMAINS.some(domain => url.hostname === domain || url.hostname.endsWith("." + domain));
}

/** Engaged (stopped) unless the control directory holds "run" and not "kill"; unreadable counts as engaged. */
export function controlKillSwitch(directory) {
  if (!absolute(directory)) throw new TypeError("An absolute control directory is required");
  return () => {
    try {
      const names = readdirSync(directory);
      return !(names.includes("run") && !names.includes("kill"));
    } catch {
      return true;
    }
  };
}

async function ownerOnlyDirectory(dir, reason = "socket_dir") {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat || !stat.isDirectory() || (stat.mode & 0o077) !== 0 || (uid() !== null && stat.uid !== uid())) throw usage(reason);
}

/**
 * Reads the edge's copy of the edge link key (owner-only 0600, one link, owned by this user) and derives the link
 * identity for `room` (the Dot room when the Dot client runs; otherwise the key's own binding).
 */
export async function readServiceIdentity(path, room) {
  let key;
  try {
    key = await readEdgeLinkKeyFile(path);
  } catch {
    throw usage("service_key");
  }
  try {
    return edgeLinkIdentity(key, room ?? key.binding);
  } catch {
    throw usage("service_key_room");
  }
}

/**
 * Core's edge link socket, checked before anything listens: a socket owned by the configured core user, in the
 * configured group, mode 0660, in a directory of that owner and group that nobody else may write or list. This
 * process must belong to the group. Missing: core_socket_missing. Otherwise: core_group or core_socket_unsafe.
 */
export async function checkCoreSocket({ coreSocket, coreUid, coreGid }) {
  const groups = typeof process.getgroups === "function" ? process.getgroups() : [];
  if (typeof process.getgid === "function" && process.getgid() !== coreGid && !groups.includes(coreGid)) throw usage("core_group");
  const dir = await fs.lstat(dirname(coreSocket)).catch(() => null);
  if (!dir) throw usage("core_socket_missing");
  if (!dir.isDirectory() || dir.uid !== coreUid || dir.gid !== coreGid || (dir.mode & 0o027) !== 0) throw usage("core_socket_unsafe");
  const socket = await fs.lstat(coreSocket).catch(() => null);
  if (!socket) throw usage("core_socket_missing");
  if (!socket.isSocket() || socket.uid !== coreUid || socket.gid !== coreGid || (socket.mode & 0o777) !== 0o660) throw usage("core_socket_unsafe");
}

/**
 * Probes a socket path: "live" when something accepts, "dead" on ECONNREFUSED, "gone" when it has vanished (ENOENT).
 * Any other error, or no answer within timeoutMs, rejects with reason socket_probe.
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
    const timer = setTimeout(() => finish(usage("socket_probe")), timeoutMs);
    try {
      socket = dial(socketPath);
    } catch {
      return finish(usage("socket_probe"));
    }
    socket.once("connect", () => finish(null, "live"));
    socket.once("error", error => {
      if (error?.code === "ECONNREFUSED") finish(null, "dead");
      else if (error?.code === "ENOENT") finish(null, "gone");
      else finish(usage("socket_probe"));
    });
  });
}

/** A node:http transport that always dials core's edge socket: never a host or port. */
export function coreSocketTransport(socketPath) {
  return (options, callback) => {
    const { hostname, port, ...rest } = options;
    return request({ ...rest, socketPath, agent: false, setHost: false }, callback);
  };
}

/** Resolves at the deadline or when the signal aborts. */
export function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function prepareSocket(socketPath, probe) {
  const socketDir = dirname(socketPath);
  await ownerOnlyDirectory(socketDir);
  // A leftover socket of ours may be replaced; anything else at the path stops the start.
  const existing = await fs.lstat(socketPath).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (existing) {
    if (!existing.isSocket() || (uid() !== null && existing.uid !== uid())) throw usage("socket_path_taken");
    // Only a dead socket (ECONNREFUSED) or one that has vanished may be replaced; a live one means another edge is
    // already serving, and any other error or no answer leaves the socket alone.
    const state = await probe(socketPath);
    if (state === "live") throw usage("socket_in_use");
    if (state === "dead") await fs.unlink(socketPath).catch(error => { if (error.code !== "ENOENT") throw error; });
    else if (state !== "gone") throw usage("socket_probe");
  }
}

const rejectSeat=()=>Object.assign(new Error("unauthenticated"),{code:"E_UNAUTHENTICATED"});
function restrictSeat(gate, allowed) {
  return {...gate, inspect:async (bearer, options)=>{
    const seen=await gate.inspect(bearer,options);
    if(!allowed.includes(seen?.seat))throw rejectSeat();
    return seen;
  }};
}

/**
 * Builds the gateway and edge and listens on the Unix socket. `gate` may be
 * injected (tests); otherwise the signed core client is built from the config.
 * Returns { server, socketPath, close() }.
 */
export async function startConnectorEdge(config, { gate, events: injectedEvents, duetTransport, now = Date.now, log = () => {}, probe = probeSocket } = {}) {
  if (config?.enabled !== true) throw usage("disabled");
  if (duetTransport && (!config.oauth || !config.direct || !config.meeting)) throw usage("duet_transport");
  await prepareSocket(config.socketPath, probe);
  if (config.direct) {
    const directDir=dirname(config.direct.socketPath);
    await ownerOnlyDirectory(directDir, "direct_socket_dir");
    const real=await fs.realpath(directDir), st=await fs.stat(directDir);
    if(real!==directDir) throw usage("direct_socket_shared");
    for(const dir of [dirname(config.socketPath),config.controlDir,dirname(config.serviceKeyPath),dirname(config.coreSocket),
      ...[config.oauth].filter(Boolean).map(x=>dirname(x.pairingPath))]){
      const other=await fs.realpath(dir).catch(()=>null);
      const info=await fs.stat(dir).catch(()=>null);
      if((other&&overlapDirs(real,other))||(info&&info.dev===st.dev&&info.ino===st.ino))throw usage("direct_socket_shared");
    }
    await prepareSocket(config.direct.socketPath, probe);
  }
  // Each pairing directory must exist, be ours and be owner-only before anything listens.
  for (const settings of [config.oauth, config.dot].filter(Boolean)) await ownerOnlyDirectory(dirname(settings.pairingPath), "pairing_dir");
  // A pairing code directory is the operator's: if the edge itself can list it, the edge could read a code beside the
  // record it opens, so nothing listens. (Do not mount it into the edge; run the edge as another user.)
  for (const settings of [config.oauth, config.dot].filter(Boolean)) {
    if (settings.codePath && await fs.readdir(dirname(settings.codePath)).then(() => true, () => false)) throw usage("code_dir_visible");
  }
  const killSwitch = controlKillSwitch(config.controlDir);
  let seatGate = gate, events = injectedEvents, meetingOps = {};
  if (!seatGate) {
    await checkCoreSocket(config);
    const identity = await readServiceIdentity(config.serviceKeyPath, config.dotRoom ? { ...config.dotRoom } : undefined);
    const transport = coreSocketTransport(config.coreSocket);
    seatGate = createCoreSeatGateClient({ enabled: true, baseUrl: "http://" + EDGE_LINK_HOST, identity, limits: EDGE_CLIENT_LIMITS, now,
      random: size => randomBytes(size), transport });
    // Core's MCP Events go over the same link for the Dot seat only (core checks the seat itself as well).
    if (config.dot || config.direct) events = createCoreEventsClient({ enabled: true, baseUrl: "http://" + EDGE_LINK_HOST, identity,
      limits: EDGE_EVENTS_CLIENT_LIMITS, now, random: size => randomBytes(size), transport });
    // N7-A4: the meeting operations over the same link socket and key, for the Dot room (core refuses any other room).
    if (config.meeting) {
      const client = createMeetingLinkClient({ enabled: true, baseUrl: "http://" + EDGE_LINK_HOST, identity, limits: EDGE_MEETING_CLIENT_LIMITS,
        room: { environment: "test", officeId: config.dotRoom.officeId, roomId: config.dotRoom.roomId }, now,
        random: size => randomBytes(size), transport });
      const inspect = seatGate.inspect;
      meetingOps = meetingGateOperations({ client, inspect: (bearer, options) => inspect(bearer, options) });
    }
  }
  const completeGate={...seatGate,...meetingOps};
  const gatewayFor=(gate, local=false) => createOfficeMcpGateway({ enabled: true, killSwitch, gate, allowedHost: config.publicHost,
    bearerPattern: BEARER_PATTERN, limits: EDGE_GATEWAY_LIMITS, now, sleep, log: entry => log({ layer: "gateway", ...entry }),
    ...(events && (!config.direct || local) ? { events } : {}), triageTools: config.triage === true, meetingTools: config.meeting === true,
    duetTransport: local ? undefined : duetTransport, meetingDispatchTool: config.meetingDispatch === true });
  const gateway=gatewayFor(config.direct?restrictSeat(completeGate,["claude","grok"]):completeGate);
  const edge = createConnectorEdge({ enabled: true, killSwitch, publicHost: config.publicHost, gateway, now, sleep,
    log: entry => log({ layer: "edge", ...entry }),
    oauth: config.oauth ? { enabled: true, clientId: config.oauth.clientId, pairings: createFilePairingStore(config.oauth.pairingPath),
      inspect: seatGate.inspect, limits: EDGE_OAUTH_LIMITS } : undefined,
    room: config.dotRoom ? { ...config.dotRoom } : undefined,
    dotOauth: config.dot ? { enabled: true, clientId: config.dot.clientId, redirectUri: config.dot.redirectUri,
      pairings: createFilePairingStore(config.dot.pairingPath), inspect: seatGate.inspect, limits: EDGE_OAUTH_LIMITS,
      room: { ...config.dot.room } } : undefined });
  const listen=async (edge, socketPath)=>{
    const server=createServer({requestTimeout:15000,headersTimeout:5000,maxHeaderSize:8192},createGatewayNodeListener(edge, {
      ...EDGE_LISTENER_LIMITS, log: entry => log({ layer: "listener", ...entry })
    }));
    const previous=process.umask(0o177);
    try{
      await new Promise((done,fail)=>server.once("error",fail).listen({path:socketPath,exclusive:true},done));
      await fs.chmod(socketPath,0o600);
      return server;
    }catch(error){if(server.listening)await new Promise(done=>server.close(done));throw error;}
    finally{process.umask(previous);}
  };
  const closeServer=server=>new Promise(done=>{server.close(done);server.closeAllConnections?.();});
  const server=await listen(edge,config.socketPath);
  let directServer;
  try{
    if(config.direct){
      const localEdge=createConnectorEdge({enabled:true,killSwitch,publicHost:config.publicHost,
        gateway:gatewayFor(restrictSeat(completeGate,["dot"]),true),now,sleep,
        log:entry=>log({layer:"direct-dot",...entry})});
      directServer=await listen(localEdge,config.direct.socketPath);
    }
  }catch(error){await closeServer(server);throw error;}
  return Object.freeze({server,socketPath:config.socketPath,...(directServer?{directSocketPath:config.direct.socketPath}:{}),
    close:()=>Promise.all([closeServer(server),...(directServer?[closeServer(directServer)]:[])])});

}

// Match complete tuples. In particular, edge/mcp is a pass-through, not a second refusal.
const HTTP_REFUSALS = [
  ["listener", 400, ["headers", "body"]],
  ["edge", 400, ["shape", "headers", "not_https", "client", "params", "form", "request_unknown",
    "pairing_refused", "origin", "grant_type", "grant", "seat_refused"]],
  ["edge", 429, ["rate", "pending_full"]],
  ["gateway", 400, ["headers", "header_not_allowed", "body", "parse", "rpc_shape", "session_format",
    "protocol_version", "session_missing", "initialize_state", "notification"]],
  ["gateway", 429, ["auth_rate", "pending", "rate", "session_limit"]],
  ["relay", 400, ["shape", "duplicate", "chunked", "upgrade", "connection", "body", "length", "ok"]],
  ["relay", 429, ["ok"]],
];

export function httpRefusalLine({ layer, status, reason } = {}) {
  if (!HTTP_REFUSALS.some(([l, s, reasons]) => layer === l && status === s && reasons.includes(reason))) return null;
  return JSON.stringify({ layer, status, reason: reason === "ok" ? "upstream" : reason }) + "\n";
}

/** Local-only finite diagnostic, no untrusted text or request/seat identifier. */
export function protocolRejectionLine(entry) {
  if (entry?.layer !== "gateway" || entry.status !== 200 || !GATEWAY_PROTOCOL_REJECTIONS.includes(entry.reason)) return null;
  return `connector_edge_protocol_rejection_${entry.reason}\n`;
}

export async function main(env = process.env, { duetTransport, out = text => process.stdout.write(text) } = {}) {
  const config = loadEdgeConfig(env);
  if (!config.enabled) {
    out("connector_edge_disabled\n");
    return null;
  }
  const running = await startConnectorEdge(config, { duetTransport, log: entry => {
    const line = httpRefusalLine(entry) ?? protocolRejectionLine(entry);
    if (line !== null) {
      try { out(line); } catch { /* Diagnostic output must not change the response. */ }
    } else if (entry.status >= 500) out(`connector_edge_${entry.layer}_${entry.status}_${entry.reason}\n`);
  } });
  out(`connector_edge_listening oauth=${config.oauth ? "on" : "off"} dot=${config.dot ? "on" : "off"}${config.direct ? " direct=on" : ""}\n`);
  const stop = () => running.close().then(() => { out("connector_edge_stopped\n"); process.exit(0); });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return running;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    process.stderr.write(`connector_edge_refused ${error.code === "E_EDGE_CONFIG" ? error.reason : error.code ?? "E_FAILED"}\n`);
    process.exit(1);
  });
}
