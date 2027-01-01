// The core link: the existing HMAC-signed core seat-gate protocol over a Unix
// domain socket on a volume that only the core and gateway containers mount.
// Core and gateway share no network, so a bearer never crosses one. The socket
// directory is 0700 and the socket 0600, both owned by the runtime user.
import { request } from "node:http";
import { connect } from "node:net";
import { chmod, lstat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { ownerDirectory } from "./files.mjs";

const coded = code => Object.assign(new Error(code), { code });

/** A node:http transport for the core client that always dials this socket, never a host or port. */
export function socketTransport(socketPath) {
  if (typeof socketPath !== "string" || !socketPath.startsWith("/") || socketPath.length > 100) {
    throw new TypeError("An absolute socket path is required");
  }
  return (options, callback) => {
    // The client already sends the signed Host header; the connection goes to the socket only.
    const { hostname, port, ...rest } = options;
    return request({ ...rest, socketPath, agent: false, setHost: false }, callback);
  };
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
    socket.once("error", error => {
      if (error?.code === "ECONNREFUSED") finish(null, "dead");
      else if (error?.code === "ENOENT") finish(null, "gone");
      else finish(coded("E_SOCKET_PROBE"));
    });
  });
}

/**
 * Listens on the socket. A leftover socket of this user's from a previous run is replaced only when a probe shows it
 * dead (ECONNREFUSED) or already gone; a live one is E_SOCKET_IN_USE, a failed probe (any other error, no answer)
 * is E_SOCKET_PROBE and leaves it alone; anything else at the path is E_SOCKET_PATH_TAKEN.
 */
export async function listenOnSocket(server, socketPath, { probe = probeSocket } = {}) {
  await ownerDirectory(dirname(socketPath));
  let info = null;
  try {
    info = await lstat(socketPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (info) {
    if (!info.isSocket() || info.uid !== process.getuid()) throw coded("E_SOCKET_PATH_TAKEN");
    const state = await probe(socketPath);
    if (state === "live") throw coded("E_SOCKET_IN_USE");
    if (state === "dead") await unlink(socketPath).catch(error => { if (error.code !== "ENOENT") throw error; });
    else if (state !== "gone") throw coded("E_SOCKET_PROBE");
  }
  const previous = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
  } finally {
    process.umask(previous);
  }
  await chmod(socketPath, 0o600);
  const made = await lstat(socketPath);
  if ((made.mode & 0o077) !== 0) {
    await new Promise(resolve => server.close(() => resolve()));
    throw coded("E_SOCKET_UNSAFE");
  }
}
