// G1: optional MCP Events subscription protocol for AI Office completion, so a
// Dot Test principal can ask to be woken by a signed webhook instead of polling.
// Default off. Imported by no runtime, server, gateway or Worker. Opens no socket,
// reads no env, file or secret, and calls nothing external: verification of a
// callback is delegated to an injected verifier (G2 provides one over an injected
// transport), and records go to an injected backend (office-mcp-events-store*.mjs).
//
// Follows https://developers.openai.com/plugins/build/mcp-events as read on
// 2027-01-01: an `events` capability in the initialize result, and `events/list`,
// `events/subscribe` and `events/unsubscribe` on the same authenticated endpoint as
// tools. The caller (the P1/P2 gateway, after review) authenticates the request and
// hands this module the principal its seat gate returned; this module only decides
// whether that principal is the Dot Test principal of the configured Test room.
//
// Contract with G2 (record keys in the shared backend):
//   sub:<id>           subscription, owned by G1; G2 reads it and may set state "suspended"
//   own:<owner>        the owner's subscription ids, owned by G1
//   vfy:<digest>       verification cache by owner and callback URL, owned by G1
//   seq:<owner>        { seq } the owner's last event sequence, owned by G2; G1 only reads it
// and an optional `replay({ tx, subscription, fromSeq })` hook, from G2, that queues
// undelivered matching events after a cursor and returns { truncated }.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const EVENTS_PROTOCOL_DOC = "https://developers.openai.com/plugins/build/mcp-events";
export const COMPLETION_EVENT = "office.completion.ready";
export const CALLBACK_ENDPOINT_ERROR = -32015;
export const EVENTS_LIMIT_BOUNDS = Object.freeze({
  defaultTtlMs: 86400000, maxTtlMs: 7 * 86400000, minTtlMs: 60000, verificationCacheMs: 86400000,
  maxSubscriptionsPerOwner: 8, rotationMs: 86400000, maxReplayEvents: 500,
});
const JSONRPC = Object.freeze({ invalidParams: -32602, notFound: -32601 });
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SUB_ID = /^sub_[A-Za-z0-9_-]{43}$/;
const CURSOR = /^cur_[A-Za-z0-9_-]{11}$/;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const keysWithin = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const sha = text => createHash("sha256").update(text).digest("base64url");

// The one event: a committed Office completion for Dot to pull. The payload carries identifiers only,
// never task content; Dot reads the task with its own credential through the task tools.
const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: ID.source };
export const EVENT_CATALOG = Object.freeze([Object.freeze({
  name: COMPLETION_EVENT,
  description: "A lead's report on an AI Office Test task was committed and waits in Dot's inbox.",
  delivery: Object.freeze(["webhook"]),
  inputSchema: Object.freeze({ type: "object", properties: { taskId: idSchema }, additionalProperties: false }),
  payloadSchema: Object.freeze({ type: "object", properties: { taskId: idSchema, officeEventId: idSchema },
    required: ["taskId", "officeEventId"], additionalProperties: false }),
})]);
/** Subscription arguments: {} for every completion, or { taskId } for one task. */
export const argumentsValid = (name, args) => name === COMPLETION_EVENT && keysWithin(args, ["taskId"]) &&
  (args.taskId === undefined || (typeof args.taskId === "string" && ID.test(args.taskId)));
export const argumentsMatch = (args, data) => args.taskId === undefined || args.taskId === data.taskId;

/** Canonical JSON: sorted keys, no spaces. Arguments are compared this way. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (object(value)) return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  return JSON.stringify(value);
}

/** `whsec_` + standard base64 decoding to 24-64 bytes, as the page requires. Returns the key bytes or null. */
export function parseSigningSecret(secret) {
  if (typeof secret !== "string" || secret.length > 200 || !secret.startsWith("whsec_")) return null;
  const text = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const key = Buffer.from(text, "base64");
  const canonical = key.toString("base64");
  if (canonical.replace(/=+$/, "") !== text.replace(/=+$/, "")) return null;
  return key.length >= 24 && key.length <= 64 ? key : null;
}

/**
 * Seals signing secrets at rest with AES-256-GCM, bound to the subscription id. The 32-byte key is
 * the server's (a file or KMS the operator owns); it is never stored with the records.
 */
export function createSecretBox(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new TypeError("A 32-byte sealing key is required");
  const material = Buffer.from(key);
  return Object.freeze({
    seal(plaintext, aad) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", material, iv);
      cipher.setAAD(Buffer.from(aad));
      const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return ["v1", iv.toString("base64url"), sealed.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
    },
    open(value, aad) {
      const parts = typeof value === "string" ? value.split(".") : [];
      if (parts.length !== 4 || parts[0] !== "v1") throw Object.assign(new Error("E_EVENTS_SEALED"), { code: "E_EVENTS_SEALED" });
      const decipher = createDecipheriv("aes-256-gcm", material, Buffer.from(parts[1], "base64url"));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(parts[3], "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(parts[2], "base64url")), decipher.final()]).toString("utf8");
    },
  });
}

// Names that are never public. The address itself is checked again at every connection (G2).
const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa|in-addr\.arpa|ip6\.arpa|test|invalid|example|onion)$/;
/**
 * Syntax of a callback URL: https, a DNS host name (no IP literal, so TLS can check the name),
 * port 443, no userinfo, no fragment, at most 2048 characters. Returns the normalized href or null.
 */
export function callbackUrl(value) {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\]/.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || value.includes("#")) return null;
  if (url.port !== "" && url.port !== "443") return null;
  const host = url.hostname;
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) return null;
  if (PRIVATE_NAME.test(host)) return null;
  return url.href;
}

const encodeCursor = seq => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(seq));
  return "cur_" + bytes.toString("base64url");
};
export const decodeCursor = cursor => {
  if (typeof cursor !== "string" || !CURSOR.test(cursor)) return null;
  const bytes = Buffer.from(cursor.slice(4), "base64url");
  if (bytes.length !== 8) return null;
  const seq = bytes.readBigUInt64BE(0);
  return seq <= BigInt(Number.MAX_SAFE_INTEGER) && encodeCursor(Number(seq)) === cursor ? Number(seq) : null;
};
export { encodeCursor };

/** Deterministic, from the authenticated principal, callback URL, event name and canonical arguments. */
export const subscriptionId = (owner, url, name, args) =>
  "sub_" + sha(["office-mcp-events.v1", owner, url, name, canonicalJson(args)].join("\u0000"));
/** One tenant (account or workspace namespace), one Test room, one Dot seat. */
export const ownerKey = ({ tenant, environment, officeId, roomId }) => `owner.${tenant}.${environment}.${officeId}.${roomId}.dot`;
export const TENANT = /^tenant-[a-z0-9-]{1,48}$/;
export const subscriptionKey = id => "sub:" + id;
export const ownerIndexKey = owner => "own:" + owner;
export const sequenceKey = owner => "seq:" + owner;

const rpcError = (code, message, data) => ({ error: { code, message, ...(data === undefined ? {} : { data }) } });
const invalid = () => rpcError(JSONRPC.invalidParams, "Invalid params");
const unavailable = () => rpcError(JSONRPC.notFound, "Method not found");
const iso = ms => new Date(ms).toISOString();
const VERIFY_REASONS = new Set(["challenge_failed", "timeout", "unreachable", "blocked_address", "redirect", "http_status",
  "response_too_large", "tls"]);

/**
 * createOfficeMcpEvents({ enabled, killSwitch, backend, secretBox, verifier, replay, tenant, environment, officeId, roomId,
 *   limits, now }) -> { capability(principal), handle({ principal, method, params }), stats() }
 *
 * `tenant` names one account or workspace namespace; an instance serves exactly one tenant and one room,
 * with its own secret box key, verifier, quota and delivery authority. Subscriptions, ids, verification cache
 * and secrets are all derived from that owner, so one tenant never sees, reuses or refreshes another's.
 * `principal` is what the P1 seat gate's inspect returned for this request: { seat, scopes[, tenant] }. Only
 * seat "dot" with scope "office.inbox:read" in the server-selected Test room may see or use events;
 * for anyone else, and whenever the feature is off, the capability is absent and the methods are
 * "Method not found". `verifier.verify({ subscriptionId, url, secret })` resolves { ok: true } or
 * { ok: false, reason }. `handle` resolves { result } or { error } (a JSON-RPC error object).
 */
export function createOfficeMcpEvents({ enabled = false, killSwitch, backend, secretBox, verifier, replay, tenant, environment,
  officeId, roomId, limits, now } = {}) {
  if (typeof killSwitch !== "function" || typeof now !== "function") throw new TypeError("A kill switch and clock are required");
  if (typeof backend?.transaction !== "function") throw new TypeError("An events backend is required");
  if (typeof secretBox?.seal !== "function" || typeof secretBox?.open !== "function") throw new TypeError("A secret box is required");
  if (typeof verifier?.verify !== "function") throw new TypeError("A callback verifier is required");
  if (replay !== undefined && typeof replay !== "function") throw new TypeError("replay must be a function");
  if (environment !== "test" || !/^office-test-[a-z0-9-]{1,48}$/.test(officeId ?? "") || !/^room-test-[a-z0-9-]{1,48}$/.test(roomId ?? "")) {
    throw new TypeError("MCP Events run only in a server-selected Test room");
  }
  if (typeof tenant !== "string" || !TENANT.test(tenant)) throw new TypeError("A server-selected tenant is required");
  if (!object(limits) || Object.keys(limits).length !== Object.keys(EVENTS_LIMIT_BOUNDS).length ||
    !Object.entries(EVENTS_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max) ||
    limits.minTtlMs > limits.defaultTtlMs || limits.defaultTtlMs > limits.maxTtlMs) {
    throw new TypeError("Undecided limit: provide every events limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
  const owner = ownerKey({ tenant, environment, officeId, roomId });
  const stats = { subscribed: 0, refreshed: 0, unsubscribed: 0, verificationFailed: 0, refused: 0 };

  const on = () => {
    if (enabled !== true) return false;
    try { return killSwitch() === false; } catch { return false; }
  };
  // A principal that names a tenant must name this one; an instance serves exactly one tenant.
  const isDot = principal => object(principal) && principal.seat === "dot" && Array.isArray(principal.scopes) &&
    principal.scopes.includes("office.inbox:read") && (principal.tenant === undefined || principal.tenant === tenant);
  const clock = () => {
    const at = now();
    if (!count(at, 0)) throw new TypeError("The clock must give milliseconds");
    return at;
  };

  function capability(principal) {
    return on() && isDot(principal) ? {} : undefined;
  }

  async function list(params) {
    if (params !== undefined && !(keysWithin(params, ["cursor", "_meta"]) && (params.cursor === undefined || params.cursor === null))) {
      return invalid();
    }
    return { result: { events: EVENT_CATALOG.map(event => structuredClone(event)) } };
  }

  function grantTtl(ttlMs) {
    if (ttlMs === undefined) return limits.defaultTtlMs;
    if (ttlMs === null) return limits.maxTtlMs; // No non-expiring grants: refreshBefore is never null here.
    return Math.min(Math.max(ttlMs, limits.minTtlMs), limits.maxTtlMs);
  }

  async function subscribe(params) {
    if (!keysWithin(params, ["name", "arguments", "delivery", "cursor", "ttlMs", "_meta"]) || typeof params.name !== "string") return invalid();
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!argumentsValid(params.name, args)) return invalid();
    const delivery = params.delivery;
    if (!object(delivery) || Object.keys(delivery).length !== 3 || delivery.mode !== "webhook" ||
      !Object.hasOwn(delivery, "url") || !Object.hasOwn(delivery, "secret")) return invalid();
    const url = callbackUrl(delivery.url);
    if (url === null || url !== delivery.url) return invalid();
    if (parseSigningSecret(delivery.secret) === null) return invalid();
    if (!(params.ttlMs === undefined || params.ttlMs === null || count(params.ttlMs, 1))) return invalid();
    let fromSeq = null;
    if (params.cursor !== undefined && params.cursor !== null) {
      fromSeq = decodeCursor(params.cursor);
      if (fromSeq === null) return invalid();
    }
    const id = subscriptionId(owner, url, params.name, args);

    const at = clock();
    const cacheKey = "vfy:" + sha(["office-mcp-events.verify.v1", owner, url].join("\u0000"));
    const cached = await backend.transaction(tx => tx.get(cacheKey));
    if (!(cached && count(cached.until, 0) && at < cached.until)) {
      let outcome;
      try {
        outcome = await verifier.verify({ subscriptionId: id, url, secret: delivery.secret });
      } catch {
        outcome = { ok: false, reason: "unreachable" };
      }
      if (outcome?.ok !== true) {
        stats.verificationFailed++;
        const reason = VERIFY_REASONS.has(outcome?.reason) ? outcome.reason : "challenge_failed";
        return rpcError(CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError", { reason });
      }
      if (!on()) return unavailable();
      await backend.transaction(tx => tx.put(cacheKey, { until: clock() + limits.verificationCacheMs }));
    }
    if (!on()) return unavailable();

    return backend.transaction(async tx => {
      await tx.lock("owner." + owner);
      const stamp = clock();
      const existing = await tx.get(subscriptionKey(id));
      if (existing && existing.owner !== owner) throw new Error("E_EVENTS_OWNER"); // Never reuse another owner's record.
      const index = (await tx.get(ownerIndexKey(owner))) ?? { ids: [] };
      if (!existing && index.ids.length >= limits.maxSubscriptionsPerOwner) {
        stats.refused++;
        return rpcError(JSONRPC.invalidParams, "Invalid params", { reason: "subscription_limit" });
      }
      const head = (await tx.get(sequenceKey(owner)))?.seq ?? 0;
      if (fromSeq !== null && fromSeq > head) return invalid();
      const sealed = secretBox.seal(delivery.secret, id);
      let secrets;
      if (existing) {
        const current = secretBox.open(existing.secrets[0].sealed, id);
        secrets = current === delivery.secret ? existing.secrets.filter(s => s.until === null || s.until > stamp)
          : [{ sealed, until: null }, { sealed: existing.secrets[0].sealed, until: stamp + limits.rotationMs }];
      } else {
        secrets = [{ sealed, until: null }];
      }
      const expiresAt = stamp + grantTtl(params.ttlMs);
      const record = {
        id, owner, name: params.name, arguments: JSON.parse(canonicalJson(args)), url, secrets, state: "active",
        createdAt: existing?.createdAt ?? stamp, refreshedAt: stamp, expiresAt,
        ackSeq: existing ? existing.ackSeq : head,
      };
      let truncated = false;
      if (fromSeq !== null) {
        if (replay) {
          const outcome = await replay({ tx, subscription: record, fromSeq, limit: limits.maxReplayEvents });
          truncated = outcome?.truncated === true;
        } else {
          truncated = fromSeq < head; // No replay store: history after the cursor is not available.
        }
        record.ackSeq = truncated ? head : Math.min(record.ackSeq, fromSeq);
      }
      await tx.put(subscriptionKey(id), record);
      if (!existing) await tx.put(ownerIndexKey(owner), { ids: [...index.ids, id] });
      existing ? stats.refreshed++ : stats.subscribed++;
      return { result: { id, refreshBefore: iso(expiresAt), cursor: encodeCursor(record.ackSeq), truncated } };
    });
  }

  async function unsubscribe(params) {
    if (!keysWithin(params, ["name", "arguments", "delivery", "_meta"]) || typeof params.name !== "string") return invalid();
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!argumentsValid(params.name, args) || !keysWithin(params.delivery, ["url", "mode"]) ||
      (params.delivery.mode !== undefined && params.delivery.mode !== "webhook")) return invalid();
    const url = callbackUrl(params.delivery.url);
    if (url === null || url !== params.delivery.url) return invalid();
    const id = subscriptionId(owner, url, params.name, args);
    await backend.transaction(async tx => {
      await tx.lock("owner." + owner);
      const found = await tx.get(subscriptionKey(id));
      if (found && found.owner === owner) {
        await tx.delete(subscriptionKey(id));
        const index = (await tx.get(ownerIndexKey(owner))) ?? { ids: [] };
        await tx.put(ownerIndexKey(owner), { ids: index.ids.filter(other => other !== id) });
        stats.unsubscribed++;
      }
    });
    return { result: {} };
  }

  const METHODS = { "events/list": list, "events/subscribe": subscribe, "events/unsubscribe": unsubscribe };
  async function handle({ principal, method, params } = {}) {
    if (!on() || !isDot(principal) || !Object.hasOwn(METHODS, method)) return unavailable();
    if (params !== undefined && !object(params)) return invalid();
    try {
      return await METHODS[method](params);
    } catch {
      return rpcError(-32603, "Internal error"); // No detail leaves: a corrupt record or a backend failure.
    }
  }

  return Object.freeze({ capability, handle, stats: () => ({ ...stats }), owner });
}

export { SUB_ID };
