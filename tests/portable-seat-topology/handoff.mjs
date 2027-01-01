// Small files on the fixture's tmpfs volumes: the database password, the
// service identity and the fixture seat bearers. Each is written once, with
// exclusive create and mode 0600, and read with a bounded wait. They live only
// in memory-backed volumes that end with the compose project; nothing here
// prints them.
import { open, readFile, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const MAX_BYTES = 8192;
const coded = code => Object.assign(new Error(code), { code });

/** Writes once; an existing file, link or other entry at the path is refused. */
export async function writeOnce(path, text) {
  if (typeof path !== "string" || !path.startsWith("/") || typeof text !== "string" || Buffer.byteLength(text) > MAX_BYTES) {
    throw new TypeError("An absolute path and a small text are required");
  }
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(text, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Waits up to waitMs for a regular, small, owner-only file, then returns its text. */
export async function readWhenReady(path, { waitMs, pollMs = 100 } = {}) {
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 120000) throw new TypeError("A bounded wait is required");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size < 1 || info.size > MAX_BYTES || (info.mode & 0o077) !== 0) throw coded("E_HANDOFF_UNSAFE");
      return await readFile(path, "utf8");
    } catch (error) {
      if (error.code === "E_HANDOFF_UNSAFE") throw error;
      if (Date.now() >= deadline) throw coded("E_HANDOFF_TIMEOUT");
      await delay(pollMs);
    }
  }
}
