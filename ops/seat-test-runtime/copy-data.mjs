// copy-data: copies a stopped PostgreSQL data directory (the pgdata volume or a
// backup of it) into a new, empty volume, inside one container with no network,
// as the runtime user. Both paths are fixed mount points: the source read-only,
// the target the image's 999-owned 0700 mount point, which seeds a new named
// volume with that owner and mode. Only directories and regular files owned by
// this user are copied (anything else stops the copy); files keep their owner-only
// mode, every file and directory is fsynced, and the target ends mode 0700.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { dataDirectory, isEmptyDirectory } from "./files.mjs";

const coded = code => Object.assign(new Error(code), { code });
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const WRITE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

function syncPath(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function copyFile(from, to, mode) {
  const source = openSync(from, READ);
  try {
    const info = fstatSync(source);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1) throw coded("E_STATE_UNSAFE");
    const target = openSync(to, WRITE, mode);
    try {
      const buffer = Buffer.allocUnsafe(1 << 16);
      for (let read; (read = readSync(source, buffer, 0, buffer.length, null)) > 0;) {
        for (let done = 0; done < read;) done += writeSync(target, buffer, done, read - done);
      }
      fsyncSync(target);
    } finally {
      closeSync(target);
    }
  } finally {
    closeSync(source);
  }
}

function copyTree(from, to) {
  for (const name of readdirSync(from).sort()) {
    const source = join(from, name), target = join(to, name);
    const info = lstatSync(source);
    if (info.uid !== process.getuid() || (info.mode & 0o077) !== 0) throw coded("E_STATE_UNSAFE");
    if (info.isDirectory()) {
      mkdirSync(target, { mode: 0o700 });
      copyTree(source, target);
      syncPath(target);
    } else if (info.isFile()) {
      copyFile(source, target, info.mode & 0o700);
    } else {
      throw coded("E_STATE_UNSAFE");
    }
  }
}

/** Copies `from` into the empty directory `to`; returns the number of top-level entries copied. */
export async function copyData({ from, to }) {
  await dataDirectory(from);
  try {
    if (!lstatSync(join(from, "PG_VERSION")).isFile()) throw coded("E_NOT_INITIALIZED");
  } catch (error) {
    throw coded(error.code === "E_NOT_INITIALIZED" || error.code === "ENOENT" ? "E_NOT_INITIALIZED" : "E_STATE_UNSAFE");
  }
  if (!await isEmptyDirectory(to)) throw coded("E_DATA_PRESENT");
  await dataDirectory(to, { fresh: true });
  copyTree(from, to);
  syncPath(to);
  await dataDirectory(to);
  return readdirSync(to).length;
}
