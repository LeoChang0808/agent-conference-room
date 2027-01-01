// The service identity between the MCP gateway and the core seat-gate adapter:
// one shared 32-byte HMAC key, injected by the server. Default off elsewhere;
// this module reads no env, file or secret store, and never exposes the key.
// createEphemeralServiceIdentity() is for offline fixtures only.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const KEY_ID = /^svc-[a-z0-9-]{1,48}$/;
const LABEL = "ai-office.core-seat-gate.v1";
const FIELDS = ["keyId", "method", "path", "time", "nonce", "body"];

export const bodyDigest = body => createHash("sha256").update(body).digest("hex");

/**
 * `sign` and `verify` take { keyId, method, path, time, nonce, body } (body as a
 * Buffer or string) and cover every field, the body by its SHA-256.
 */
export function createServiceIdentity({ keyId, secret } = {}) {
  if (typeof keyId !== "string" || !KEY_ID.test(keyId) || !Buffer.isBuffer(secret) || secret.length !== 32) {
    throw new TypeError("A service key ID and a 32-byte secret are required");
  }
  const key = Buffer.from(secret);
  const canonical = fields => {
    if (!fields || FIELDS.some(name => !Object.hasOwn(fields, name))) throw new TypeError("Every signed field is required");
    const { method, path, time, nonce, body } = fields;
    return [LABEL, fields.keyId, method, path, String(time), nonce, bodyDigest(body)].join("\n");
  };
  const mac = fields => createHmac("sha256", key).update(canonical(fields), "utf8").digest();
  return Object.freeze({
    keyId,
    sign: fields => mac({ ...fields, keyId }).toString("base64url"),
    verify(fields, signature) {
      if (fields?.keyId !== keyId || typeof signature !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
      return timingSafeEqual(mac(fields), Buffer.from(signature, "base64url"));
    },
    toJSON: () => ({ keyId }),
  });
}

/** Offline fixtures only: a random key that lives in this process's memory. */
export function createEphemeralServiceIdentity() {
  return createServiceIdentity({ keyId: "svc-fixture-" + randomBytes(6).toString("hex"), secret: randomBytes(32) });
}
