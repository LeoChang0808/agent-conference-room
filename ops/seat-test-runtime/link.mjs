// The core link: the existing HMAC-signed core seat-gate protocol over a Unix
// domain socket on a volume that only the core and gateway containers mount.
// Core and gateway share no network, so a bearer never crosses one. The socket
// directory is 0700 and the socket 0600, both owned by the runtime user.
import { request } from "node:http";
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

/** Listens on the socket. A leftover socket from a previous run is replaced; anything else at the path is refused. */
export async function listenOnSocket(server, socketPath) {
  await ownerDirectory(dirname(socketPath));
  try {
    const info = await lstat(socketPath);
    if (!info.isSocket() || info.uid !== process.getuid()) throw coded("E_SOCKET_PATH_TAKEN");
    await unlink(socketPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const previous = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
  } finally {
    process.umask(previous);
  }
  await chmod(socketPath, 0o600);
  const info = await lstat(socketPath);
  if ((info.mode & 0o077) !== 0) {
    await new Promise(resolve => server.close(() => resolve()));
    throw coded("E_SOCKET_UNSAFE");
  }
}
