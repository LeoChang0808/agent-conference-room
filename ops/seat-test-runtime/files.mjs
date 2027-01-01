// Owner-only state files of the operational Test runtime: secrets, the runtime
// config and the kill switch. Directories are 0700 and files 0600, owned by the
// running user. A secret is written once and read only when it is still a
// small, regular, owner-only file owned by this user; nothing here prints one.
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, open, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_BYTES = 8192;
const coded = code => Object.assign(new Error(code), { code });
const absolute = path => typeof path === "string" && path.startsWith("/") && !path.includes("\0");

/** Makes an owner-only directory, or checks that the existing one is one. */
export async function ownerDirectory(path) {
  if (!absolute(path)) throw new TypeError("An absolute directory is required");
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid()) throw coded("E_STATE_UNSAFE");
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o700);
}

/** Writes a small file once, 0600, with fsync of the file and its directory. An existing entry is refused. */
export async function writeOwnerFile(path, text) {
  if (!absolute(path) || typeof text !== "string" || Buffer.byteLength(text) > MAX_BYTES) {
    throw new TypeError("An absolute path and a small text are required");
  }
  await ownerDirectory(dirname(path));
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** Reads an owner-only regular file, without following a link, or throws E_SECRET_UNSAFE / E_SECRET_MISSING. */
export function readOwnerFile(path) {
  if (!absolute(path)) throw new TypeError("An absolute path is required");
  let fd;
  try {
    fd = openSync(path, "r", 0o600);
  } catch (error) {
    throw coded(error.code === "ENOENT" ? "E_SECRET_MISSING" : "E_SECRET_UNSAFE");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size < 1 || info.size > MAX_BYTES || (info.mode & 0o077) !== 0 || info.uid !== process.getuid() ||
      info.nlink !== 1) throw coded("E_SECRET_UNSAFE");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
/** The same checks, and that the path itself is not a link. */
export async function readOwnerFileStrict(path) {
  const info = await lstat(path).catch(error => { throw coded(error.code === "ENOENT" ? "E_SECRET_MISSING" : "E_SECRET_UNSAFE"); });
  if (info.isSymbolicLink()) throw coded("E_SECRET_UNSAFE");
  return readOwnerFile(path);
}

export const newPassword = () => randomBytes(24).toString("base64url");
export const newLinkKey = () => ({ keyId: "svc-seat-test-" + randomBytes(4).toString("hex"), secret: randomBytes(32).toString("base64url") });

/** The runtime's server-chosen real-seat Test room, fixed at init. */
export function checkRoom({ officeId, roomId }) {
  if (typeof officeId !== "string" || !/^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,48}$/.test(officeId) ||
    typeof roomId !== "string" || !/^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,48}$/.test(roomId)) {
    throw coded("E_ROOM_INVALID");
  }
  return { environment: "test", officeId, roomId };
}
export async function readConfig(path) {
  let value;
  try {
    value = JSON.parse(await readOwnerFileStrict(path));
  } catch (error) {
    throw coded(error.code === "E_SECRET_MISSING" ? "E_NOT_INITIALIZED" : "E_CONFIG_UNSAFE");
  }
  const keys = ["schema", "environment", "officeId", "roomId"];
  if (value === null || typeof value !== "object" || Object.keys(value).length !== keys.length ||
    !keys.every(key => Object.hasOwn(value, key)) || value.schema !== "ai-office.seat-test-runtime.v1" || value.environment !== "test") {
    throw coded("E_CONFIG_UNSAFE");
  }
  return checkRoom(value);
}
export const configText = room => JSON.stringify({ schema: "ai-office.seat-test-runtime.v1", ...checkRoom(room) });

/**
 * The kill switch: engaged while "kill" exists in the control directory, and
 * whenever the directory cannot be read. Read on every call, with no cache.
 */
export function killSwitchAt(directory) {
  if (!absolute(directory)) throw new TypeError("An absolute control directory is required");
  return () => {
    try {
      return readdirSync(directory).includes("kill");
    } catch {
      return true;
    }
  };
}
export async function setKill(directory, engaged) {
  await ownerDirectory(directory);
  const path = directory + "/kill";
  if (engaged) {
    const file = await open(path, "a", 0o600);
    await file.sync();
    await file.close();
  } else {
    await rm(path, { force: true });
  }
  const dir = await open(directory, "r");
  await dir.sync();
  await dir.close();
}

/** Whether a directory is missing or empty (a fresh volume). */
export async function isEmptyDirectory(path) {
  try {
    if (!(await stat(path)).isDirectory()) return false;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  return readdirSync(path).length === 0;
}
