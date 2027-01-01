// The external Test connector edge as a runnable process, default off and
// offline until an operator turns it on. It listens on one Unix socket only,
// never on a TCP port, so the only peer that can reach it is a process running
// as the same user with the socket volume mounted: the tunnel connector
// (cloudflared, `service: unix:/run/connector-edge/edge.sock`). Nothing is
// published on the host. The gateway behind the edge asks the core seat gate
// over the internal core network with the signed service identity; it has no
// database credential.
//
// Environment (all read once at start; anything missing or malformed refuses to start):
//   CONNECTOR_EDGE_ENABLED     exactly "true" to start at all; otherwise the process exits without listening
//   CONNECTOR_EDGE_PUBLIC_HOST the one Test hostname the tunnel routes here (lower case, no port)
//   CONNECTOR_EDGE_SOCKET      absolute socket path, in a directory owned by this user with mode 0700
//   CONNECTOR_EDGE_CONTROL     absolute control directory: the edge runs only while it holds a file "run"
//                              and no file "kill" (read on every request; unreadable counts as stopped)
//   CONNECTOR_EDGE_CORE_URL    http://<core host>:<port> on the core network
//   CONNECTOR_EDGE_SERVICE_KEY absolute path of the service key file {"keyId","secret"} (owner-only)
//   CONNECTOR_EDGE_DUET_OAUTH  exactly "true" to add the Claude Duet pairing front; then also
//   CONNECTOR_EDGE_CLIENT_ID   the pre-registered client ID, and
//   CONNECTOR_EDGE_PAIRING     absolute pairing file path (owner 0600, owner-only directory)
import { randomBytes } from "node:crypto";
import { constants as FS, promises as fs, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConnectorEdge, createFilePairingStore } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { createCoreSeatGateClient } from "../../cloudflare-room/src/office-core-seat-gate-client.mjs";
import { createServiceIdentity } from "../../cloudflare-room/src/office-core-service-identity.mjs";
import { createGatewayNodeListener, createOfficeMcpGateway } from "../../cloudflare-room/src/office-mcp-gateway.mjs";

// First-Test values, well inside each module's bounds. Not a production policy.
export const EDGE_GATEWAY_LIMITS = Object.freeze({ maxBodyBytes: 16384, requestsPerMinute: 60, failedAuthPerMinute: 10,
  maxSessions: 8, maxSessionsPerCredential: 2, maxPendingPerCredential: 4, sessionIdleMs: 600000, sessionMaxMs: 3600000,
  callTimeoutMs: 5000 });
export const EDGE_OAUTH_LIMITS = Object.freeze({ pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 4, maxAttempts: 3,
  requestsPerMinute: 30, maxFormBytes: 2048, callTimeoutMs: 5000 });
export const EDGE_CLIENT_LIMITS = Object.freeze({ timeoutMs: 4500, maxOutstanding: 16, maxResponseBytes: 65536 });
export const EDGE_LISTENER_LIMITS = Object.freeze({ maxBodyBytes: 16384, bodyTimeoutMs: 5000, maxHeaderCount: 48 });
export const BEARER_PATTERN = /^aot_[A-Za-z0-9_-]{43}$/;

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;
const KNOWN = ["CONNECTOR_EDGE_ENABLED", "CONNECTOR_EDGE_PUBLIC_HOST", "CONNECTOR_EDGE_SOCKET", "CONNECTOR_EDGE_CONTROL",
  "CONNECTOR_EDGE_CORE_URL", "CONNECTOR_EDGE_SERVICE_KEY", "CONNECTOR_EDGE_DUET_OAUTH", "CONNECTOR_EDGE_CLIENT_ID",
  "CONNECTOR_EDGE_PAIRING"];
const uid = () => typeof process.getuid === "function" ? process.getuid() : null;
const absolute = value => typeof value === "string" && isAbsolute(value) && resolve(value) === value && !value.includes("\0");
const usage = reason => Object.assign(new TypeError("E_EDGE_CONFIG"), { code: "E_EDGE_CONFIG", reason });

/**
 * Reads the configuration from an environment object. Returns { enabled: false }
 * unless CONNECTOR_EDGE_ENABLED is exactly "true". Any other CONNECTOR_EDGE_*
 * name, a port, or a malformed value is refused: there is no TCP option.
 */
export function loadEdgeConfig(env) {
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
  let core;
  try { core = new URL(env.CONNECTOR_EDGE_CORE_URL); } catch { throw usage("core_url"); }
  if (core.protocol !== "http:" || core.pathname !== "/" || core.search || core.hash || core.username ||
    env.CONNECTOR_EDGE_CORE_URL.endsWith("/")) throw usage("core_url");
  let oauth = null;
  if (env.CONNECTOR_EDGE_DUET_OAUTH !== undefined) {
    if (env.CONNECTOR_EDGE_DUET_OAUTH !== "true") throw usage("duet_oauth");
    if (!CLIENT_ID.test(env.CONNECTOR_EDGE_CLIENT_ID ?? "") || !absolute(env.CONNECTOR_EDGE_PAIRING)) throw usage("duet_oauth");
    oauth = Object.freeze({ clientId: env.CONNECTOR_EDGE_CLIENT_ID, pairingPath: env.CONNECTOR_EDGE_PAIRING });
  } else if (env.CONNECTOR_EDGE_CLIENT_ID !== undefined || env.CONNECTOR_EDGE_PAIRING !== undefined) {
    throw usage("duet_oauth");
  }
  return Object.freeze({ enabled: true, publicHost: host, socketPath: env.CONNECTOR_EDGE_SOCKET,
    controlDir: env.CONNECTOR_EDGE_CONTROL, coreUrl: env.CONNECTOR_EDGE_CORE_URL, serviceKeyPath: env.CONNECTOR_EDGE_SERVICE_KEY,
    oauth });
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

async function ownerOnlyDirectory(dir) {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (uid() !== null && stat.uid !== uid())) throw usage("socket_dir");
}

/** Reads the service key file: a regular owner-only file with one link, {"keyId","secret": base64url of 32 bytes}. */
export async function readServiceIdentity(path) {
  const handle = await fs.open(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  let parsed;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (uid() !== null && stat.uid !== uid()) ||
      stat.size > 512) throw usage("service_key");
    parsed = JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
  if (parsed === null || typeof parsed !== "object" || Object.keys(parsed).sort().join() !== "keyId,secret" ||
    typeof parsed.secret !== "string") throw usage("service_key");
  const secret = Buffer.from(parsed.secret, "base64url");
  try {
    return createServiceIdentity({ keyId: parsed.keyId, secret });
  } finally {
    secret.fill(0);
  }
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

/**
 * Builds the gateway and edge and listens on the Unix socket. `gate` may be
 * injected (tests); otherwise the signed core client is built from the config.
 * Returns { server, socketPath, close() }.
 */
export async function startConnectorEdge(config, { gate, now = Date.now, log = () => {} } = {}) {
  if (config?.enabled !== true) throw usage("disabled");
  const socketDir = dirname(config.socketPath);
  await ownerOnlyDirectory(socketDir);
  // A leftover socket of ours may be replaced; anything else at the path stops the start.
  const existing = await fs.lstat(config.socketPath).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (existing) {
    if (!existing.isSocket() || (uid() !== null && existing.uid !== uid())) throw usage("socket_path_taken");
    // Only a dead socket is replaced; a live one means another edge is already serving.
    const live = await new Promise(done => {
      const probe = connect(config.socketPath);
      probe.once("connect", () => { probe.destroy(); done(true); });
      probe.once("error", () => done(false));
    });
    if (live) throw usage("socket_in_use");
    await fs.unlink(config.socketPath);
  }
  const killSwitch = controlKillSwitch(config.controlDir);
  const seatGate = gate ?? createCoreSeatGateClient({ enabled: true, baseUrl: config.coreUrl,
    identity: await readServiceIdentity(config.serviceKeyPath), limits: EDGE_CLIENT_LIMITS, now, random: size => randomBytes(size) });
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch, gate: seatGate, allowedHost: config.publicHost,
    bearerPattern: BEARER_PATTERN, limits: EDGE_GATEWAY_LIMITS, now, sleep, log: entry => log({ layer: "gateway", ...entry }) });
  const edge = createConnectorEdge({ enabled: true, killSwitch, publicHost: config.publicHost, gateway, now, sleep,
    log: entry => log({ layer: "edge", ...entry }),
    oauth: config.oauth ? { enabled: true, clientId: config.oauth.clientId, pairings: createFilePairingStore(config.oauth.pairingPath),
      inspect: seatGate.inspect, limits: EDGE_OAUTH_LIMITS } : undefined });
  const server = createServer({ requestTimeout: 15000, headersTimeout: 5000, maxHeaderSize: 8192 },
    createGatewayNodeListener(edge, EDGE_LISTENER_LIMITS));
  const previous = process.umask(0o177); // the socket is created 0600
  try {
    await new Promise((done, fail) => server.once("error", fail).listen({ path: config.socketPath, exclusive: true }, done));
  } finally {
    process.umask(previous);
  }
  await fs.chmod(config.socketPath, 0o600);
  return Object.freeze({ server, socketPath: config.socketPath,
    close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections?.(); }) });
}

export async function main(env = process.env, { out = text => process.stdout.write(text) } = {}) {
  const config = loadEdgeConfig(env);
  if (!config.enabled) {
    out("connector_edge_disabled\n");
    return null;
  }
  const running = await startConnectorEdge(config, { log: entry => { if (entry.status >= 500) out(`connector_edge_${entry.layer}_${entry.status}_${entry.reason}\n`); } });
  out(`connector_edge_listening oauth=${config.oauth ? "on" : "off"}\n`);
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
