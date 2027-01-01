// Package M: the signing key of the edge-only core link, shared by the core side
// (ops/seat-test-runtime/edge-link.mjs) and the connector edge (ops/connector-edge/edge.mjs).
//
// It is not the core link key (the gateway's): its own key ID family (svc-edge-link-*), its own 32-byte secret,
// and a binding to one tenant and one real-seat Test room. Neither side signs with the stored secret itself: each
// derives the HMAC key with HKDF-SHA256 over the tenant, office and room, so a request signed for one tenant or
// room never verifies on a core serving another, even if a key file is copied across. Each side also checks the
// binding against its own server-side settings before it starts.
//
// The file is {"schema","keyId","secret","tenant","officeId","roomId"}, a regular owner-only 0600 file with one
// link, owned by the process that reads it. This module reads no env and never prints or logs the secret.
import { constants as FS, promises as fs } from "node:fs";
import { dirname } from "node:path";
import { hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { createServiceIdentity } from "./office-core-service-identity.mjs";

export const EDGE_LINK_KEY_SCHEMA = "ai-office.edge-link-key.v1";
/** The Host the edge sends over the edge link; no network has this name, and it is not the core link's Host. */
export const EDGE_LINK_HOST = "core.edge-link";
const KEY_ID = /^svc-edge-link-[a-z0-9-]{1,34}$/;
const TENANT = /^tenant-[a-z0-9-]{1,48}$/;
const OFFICE = /^office-test-[a-z0-9-]{1,48}$/;
const ROOM = /^room-test-[a-z0-9-]{1,48}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const FIELDS = ["schema", "keyId", "secret", "tenant", "officeId", "roomId"];
const coded = code => Object.assign(new Error(code), { code });

/** { tenant, officeId, roomId }, each in its Test form, or E_EDGE_LINK_BINDING. */
export function checkBinding(value) {
  if (value === null || typeof value !== "object" || typeof value.tenant !== "string" || !TENANT.test(value.tenant) ||
    typeof value.officeId !== "string" || !OFFICE.test(value.officeId) || typeof value.roomId !== "string" || !ROOM.test(value.roomId)) {
    throw coded("E_EDGE_LINK_BINDING");
  }
  return Object.freeze({ tenant: value.tenant, officeId: value.officeId, roomId: value.roomId });
}

/** Parses the key text. Returns { keyId, secret (a Buffer the caller zeroes), binding }. */
export function parseEdgeLinkKey(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw coded("E_EDGE_LINK_KEY"); }
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== FIELDS.length ||
    !FIELDS.every(name => Object.hasOwn(value, name)) || value.schema !== EDGE_LINK_KEY_SCHEMA || typeof value.keyId !== "string" ||
    !KEY_ID.test(value.keyId) || typeof value.secret !== "string" || !SECRET.test(value.secret)) throw coded("E_EDGE_LINK_KEY");
  let binding;
  try { binding = checkBinding(value); } catch { throw coded("E_EDGE_LINK_KEY"); }
  const secret = Buffer.from(value.secret, "base64url");
  if (secret.length !== 32) throw coded("E_EDGE_LINK_KEY");
  return { keyId: value.keyId, secret, binding };
}

/** A new key's text for one binding. Written by the operator command; never shown. */
export function newEdgeLinkKeyText(binding, { random = size => randomBytes(size) } = {}) {
  const fixed = checkBinding(binding);
  const secret = random(32);
  const id = random(6).toString("hex");
  try {
    return JSON.stringify({ schema: EDGE_LINK_KEY_SCHEMA, keyId: "svc-edge-link-" + id, secret: secret.toString("base64url"), ...fixed }) + "\n";
  } finally {
    secret.fill(0);
  }
}

const sameBinding = (a, b) => a.tenant === b.tenant && a.officeId === b.officeId && a.roomId === b.roomId;

/**
 * The service identity for the edge link, derived for the binding. `expected` is the reader's own server-side
 * binding: anything else is refused (E_EDGE_LINK_BINDING) before any key is derived. Zeroes `key.secret`.
 */
export function edgeLinkIdentity(key, expected) {
  try {
    const wanted = checkBinding(expected);
    if (!sameBinding(key.binding, wanted)) throw coded("E_EDGE_LINK_BINDING");
    const info = Buffer.from(["ai-office.edge-link.v1", wanted.tenant, wanted.officeId, wanted.roomId].join("\n"), "utf8");
    const derived = Buffer.from(hkdfSync("sha256", key.secret, Buffer.from("ai-office.edge-link.salt.v1"), info, 32));
    try {
      return createServiceIdentity({ keyId: key.keyId, secret: derived });
    } finally {
      derived.fill(0);
    }
  } finally {
    key.secret.fill(0);
  }
}

/** True when two raw secrets are the same bytes (a shared key is refused). Neither is kept. */
export function sameSecret(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Reads a key file: regular, one link, not a link itself, mode exactly 0600 (no group or other bits), owned by
 * `owner` (this process by default), at most 1 KiB. Missing: E_EDGE_LINK_KEY_MISSING; anything else: E_EDGE_LINK_KEY_UNSAFE.
 */
export async function readEdgeLinkKeyFile(path, { owner = process.getuid?.() ?? null } = {}) {
  let handle;
  try {
    handle = await fs.open(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (error) {
    throw coded(error.code === "ENOENT" ? "E_EDGE_LINK_KEY_MISSING" : "E_EDGE_LINK_KEY_UNSAFE");
  }
  let text;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || (owner !== null && stat.uid !== owner) ||
      stat.size > 1024) throw coded("E_EDGE_LINK_KEY_UNSAFE");
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  return parseEdgeLinkKey(text);
}

/** Writes a new 0600 key file (never over an existing one, never through a link), fsynced with its directory. */
export async function writeNewKeyFile(path, text) {
  const out = await fs.open(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    await out.chmod(0o600);
    await out.writeFile(text, "utf8");
    await out.sync();
  } catch (error) {
    await out.close().catch(() => {});
    await fs.rm(path, { force: true });
    throw error;
  }
  await out.close();
  const dir = await fs.open(dirname(path), FS.O_RDONLY | FS.O_DIRECTORY);
  try { await dir.sync(); } finally { await dir.close(); }
}
