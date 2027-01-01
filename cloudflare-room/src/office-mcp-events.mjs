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
//   sub:<id>           subscription, owned by G1; G2 reads it and may set state "suspended" and ackSeq,
//                      only while its generation and epoch are the ones it checked
//   gen:<id>           { generation } the last generation of a subscription id, kept after unsubscribe
//                      (sub:<id> also holds seatBinding: G2 drops and invalidates on a different live binding)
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
const CURSOR = /^cur_[A-Za-z0-9_-]{22}$/;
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

/**
 * Callback URL storage (sealed callback URL mode, default the existing test-only plaintext mode):
 * - "test_plaintext": the URL is stored as `url`, as before; for the synthetic Test fixtures only.
 * - "sealed": the URL is stored only as `sealedUrl`, AES-256-GCM in the same secret box as the signing secrets, with its
 *   own domain-separated AAD bound to the owner and the subscription ID, and the record says `urlMode: "sealed"`.
 * A record of the other mode, a tampered or foreign ciphertext, or a URL whose subscription ID doesn't recompute, opens
 * to null: the caller refuses it and sends nothing. There is no migration between the modes.
 */
export const CALLBACK_URL_MODES = Object.freeze(["test_plaintext", "sealed"]);
const callbackUrlAad = (owner, id) => ["office-mcp-events.callback-url.v1", owner, id].join("\u0000");
export function checkCallbackUrlMode(mode) {
  if (!CALLBACK_URL_MODES.includes(mode)) throw new TypeError("callbackUrlMode must be test_plaintext or sealed");
  return mode;
}
/** The stored fields for a callback URL in this mode. */
export function storedCallbackUrl(secretBox, mode, { owner, id, url }) {
  return mode === "sealed" ? { urlMode: "sealed", sealedUrl: secretBox.seal(url, callbackUrlAad(owner, id)) } : { url };
}
/** The callback URL of a stored subscription record in this mode, or null if it can't be trusted. */
export function openCallbackUrl(secretBox, mode, record) {
  if (!object(record) || typeof record.owner !== "string" || typeof record.id !== "string") return null;
  let url;
  if (mode === "sealed") {
    if (record.urlMode !== "sealed" || typeof record.sealedUrl !== "string" || Object.hasOwn(record, "url")) return null;
    try { url = secretBox.open(record.sealedUrl, callbackUrlAad(record.owner, record.id)); } catch { return null; }
  } else if (mode === "test_plaintext") {
    if (Object.hasOwn(record, "urlMode") || Object.hasOwn(record, "sealedUrl")) return null;
    url = record.url;
  } else {
    return null;
  }
  if (typeof url !== "string" || callbackUrl(url) !== url) return null;
  // The URL must be the one this subscription's deterministic ID was made from.
  try { return subscriptionId(record.owner, url, record.name, record.arguments) === record.id ? url : null; } catch { return null; }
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

/** A cursor names the subscription epoch it was issued in and a sequence; a cursor from another epoch replays nothing. */
const encodeCursor = (epoch, seq) => {
  const bytes = Buffer.alloc(16);
  bytes.writeBigUInt64BE(BigInt(epoch), 0);
  bytes.writeBigUInt64BE(BigInt(seq), 8);
  return "cur_" + bytes.toString("base64url");
};
export const decodeCursor = cursor => {
  if (typeof cursor !== "string" || !CURSOR.test(cursor)) return null;
  const bytes = Buffer.from(cursor.slice(4), "base64url");
  if (bytes.length !== 16) return null;
  const epoch = bytes.readBigUInt64BE(0);
  const seq = bytes.readBigUInt64BE(8);
  if (epoch > BigInt(Number.MAX_SAFE_INTEGER) || seq > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return encodeCursor(Number(epoch), Number(seq)) === cursor ? { epoch: Number(epoch), seq: Number(seq) } : null;
};
export { encodeCursor };

/** Deterministic, from the authenticated principal, callback URL, event name and canonical arguments. */
export const subscriptionId = (owner, url, name, args) =>
  "sub_" + sha(["office-mcp-events.v1", owner, url, name, canonicalJson(args)].join("\u0000"));
/** One tenant (account or workspace namespace), one Test room, one Dot seat. */
export const ownerKey = ({ tenant, environment, officeId, roomId }) => `owner.${tenant}.${environment}.${officeId}.${roomId}.dot`;
export const TENANT = /^tenant-[a-z0-9-]{1,48}$/;
export const subscriptionKey = id => "sub:" + id;
export const generationKey = id => "gen:" + id;
export const ownerIndexKey = owner => "own:" + owner;
export const sequenceKey = owner => "seq:" + owner;
/** The verification cache is bound to the owner, the callback URL and the exact secret that was verified. */
export const verificationKey = (owner, url, secret) => "vfy:" + sha(["office-mcp-events.verify.v2", owner, url, secret].join("\u0000"));

/**
 * The live authority answer, as G1 and G2 both require it: exactly { active: true, expiresAt, binding } with
 * expiresAt (milliseconds, the earlier of the Dot credential's and grant's expiry) still in the future, and
 * binding the opaque seat binding (sb_...) that changes when Dot's credential is reissued or its grant replaced
 * (office-mcp-events-seat-authority.mjs). Anything else, including a throw, is "not active".
 */
export async function liveAuthority(authority, owner, at) {
  let answer;
  try { answer = await authority.current({ owner }); } catch { return null; }
  if (!object(answer) || answer.active !== true || !count(answer.expiresAt, 0) || !(at < answer.expiresAt) ||
    typeof answer.binding !== "string" || !/^sb_[A-Za-z0-9_-]{16,64}$/.test(answer.binding)) return null;
  return { expiresAt: answer.expiresAt, binding: answer.binding };
}

const rpcError = (code, message, data) => ({ error: { code, message, ...(data === undefined ? {} : { data }) } });
const invalid = () => rpcError(JSONRPC.invalidParams, "Invalid params");
const unavailable = () => rpcError(JSONRPC.notFound, "Method not found");
const iso = ms => new Date(ms).toISOString();
const VERIFY_REASONS = new Set(["challenge_failed", "timeout", "unreachable", "blocked_address", "redirect", "http_status",
  "response_too_large", "tls"]);
class Withdrawn extends Error {}

/**
 * createOfficeMcpEvents({ enabled, killSwitch, backend, secretBox, verifier, authority, replay, tenant, environment,
 *   officeId, roomId, limits, now }) -> { capability(principal), handle({ principal, method, params }), stats() }
 *
 * `tenant` names one account or workspace namespace; an instance serves exactly one tenant and one room,
 * with its own secret box key, verifier, quota and delivery authority. Subscriptions, ids, verification cache
 * and secrets are all derived from that owner, so one tenant never sees, reuses or refreshes another's.
 *
 * `principal` is built by the server, never from the request: the P1 seat gate's inspect result for this
 * request ({ seat, scopes, expiresAt }) plus the server's own binding ({ tenant, environment, officeId, roomId }).
 * Every field must be present and equal this instance's; a missing or different field is "Method not found".
 * Only seat "dot" with scope "office.inbox:read" passes.
 *
 * `revalidate()`, passed per request by the gateway, asks the seat gate again about the exact credential that
 * authenticated this request (the same bearer) and resolves its fresh inspect result, or throws. Under the owner
 * lock, the authority is asked before and after it: equal bindings on both sides mean that this exact credential
 * was Dot's current one with that binding, so an old credential is never reauthorized by a newer active one.
 * The subscription stores that binding; a new binding (rotation, reissue, new grant) starts a new epoch.
 *
 * `authority.current({ owner })` is the live, bearer-free answer for this tenant's Dot seat (see liveAuthority).
 * It is asked before the callback challenge, after it, and again inside the owner transaction that writes;
 * a subscription never outlives the live expiry or the principal's.
 */
export function createOfficeMcpEvents({ enabled = false, killSwitch, backend, secretBox, verifier, authority, replay, tenant,
  environment, officeId, roomId, limits, now, callbackUrlMode = "test_plaintext" } = {}) {
  checkCallbackUrlMode(callbackUrlMode);
  if (typeof killSwitch !== "function" || typeof now !== "function") throw new TypeError("A kill switch and clock are required");
  if (typeof backend?.transaction !== "function") throw new TypeError("An events backend is required");
  if (typeof secretBox?.seal !== "function" || typeof secretBox?.open !== "function") throw new TypeError("A secret box is required");
  if (typeof verifier?.verify !== "function") throw new TypeError("A callback verifier is required");
  if (typeof authority?.current !== "function") throw new TypeError("A live delivery authority is required");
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
  const binding = Object.freeze({ tenant, environment, officeId, roomId });
  const owner = ownerKey(binding);
  const stats = { subscribed: 0, refreshed: 0, unsubscribed: 0, verificationFailed: 0, refused: 0, pruned: 0 };

  const on = () => {
    if (enabled !== true) return false;
    try { return killSwitch() === false; } catch { return false; }
  };
  const clock = () => {
    const at = now();
    if (!count(at, 0)) throw new TypeError("The clock must give milliseconds");
    return at;
  };
  // Server-bound principal: every binding field present and equal, Dot seat, inbox scope, unexpired credential.
  const bound = principal => object(principal) && Object.entries(binding).every(([name, value]) => principal[name] === value) &&
    principal.seat === "dot" && Array.isArray(principal.scopes) && principal.scopes.includes("office.inbox:read") &&
    count(principal.expiresAt, 0) && clock() < principal.expiresAt;
  const live = async () => {
    const answer = await liveAuthority(authority, owner, clock());
    if (!answer) throw new Withdrawn("revoked");
    return answer;
  };
  /** The exact request credential, still valid and still the seat's current one, with the binding it holds. */
  const exactCredential = async (revalidate, principal) => {
    if (typeof revalidate !== "function") throw new Withdrawn("no_revalidation");
    const before = await live();
    let fresh;
    try { fresh = await revalidate(); } catch { throw new Withdrawn("revoked"); }
    const after = await live();
    if (!object(fresh) || fresh.seat !== "dot" || !Array.isArray(fresh.scopes) || !fresh.scopes.includes("office.inbox:read") ||
      !count(fresh.expiresAt, 0) || !(clock() < fresh.expiresAt) || before.binding !== after.binding) throw new Withdrawn("rebound");
    if (!bound(principal)) throw new Withdrawn("principal");
    return { binding: after.binding, expiresAt: Math.min(before.expiresAt, after.expiresAt, fresh.expiresAt) };
  };

  function capability(principal) {
    return on() && bound(principal) ? {} : undefined;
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

  /** Drops index entries whose subscription is gone or expired, so dead entries never hold quota. */
  async function prune(tx, index, stamp) {
    const kept = [];
    for (const id of index.ids) {
      const record = await tx.get(subscriptionKey(id));
      if (record && record.owner === owner && stamp < record.expiresAt) { kept.push(id); continue; }
      if (record && record.owner === owner) await tx.delete(subscriptionKey(id));
      stats.pruned++;
    }
    return { ids: kept };
  }

  async function subscribe(params, principal, revalidate) {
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
    let from = null;
    if (params.cursor !== undefined && params.cursor !== null) {
      from = decodeCursor(params.cursor);
      if (from === null) return invalid();
    }
    const id = subscriptionId(owner, url, params.name, args);

    // Before any DNS lookup, challenge or cache write: an existing record under this ID must be this owner's and open,
    // in this URL mode, to exactly this URL. A legacy, foreign or tampered record is refused here, with nothing sent or
    // stored; the same check runs again under the owner lock before the write.
    const prior = await backend.transaction(tx => tx.get(subscriptionKey(id)));
    if (prior !== null && prior !== undefined && (!object(prior) || prior.owner !== owner ||
      openCallbackUrl(secretBox, callbackUrlMode, prior) !== url)) {
      stats.refused++;
      return rpcError(-32603, "Internal error");
    }
    await live(); // Before anything is sent to the callback.
    // The cache key is a one-way hash that holds the exact secret (so the URL is never stored in it, in either mode):
    // a new or rotated secret is always verified before it is stored.
    const cacheKey = verificationKey(owner, url, delivery.secret);
    const cached = await backend.transaction(tx => tx.get(cacheKey));
    if (!(cached && count(cached.until, 0) && clock() < cached.until)) {
      // The exact request credential and the kill switch, immediately before the challenge, and again after the DNS
      // pin just before it is sent (the verifier's beforeSend): a revocation in between sends nothing.
      await exactCredential(revalidate, principal);
      if (!on()) return unavailable();
      const beforeSend = async () => {
        await exactCredential(revalidate, principal);
        if (!on()) throw new Withdrawn("off");
      };
      let outcome;
      try {
        outcome = await verifier.verify({ subscriptionId: id, url, secret: delivery.secret, beforeSend });
      } catch {
        outcome = { ok: false, reason: "unreachable" };
      }
      if (outcome?.withdrawn === true) throw new Withdrawn("revoked");
      if (outcome?.ok !== true) {
        stats.verificationFailed++;
        const reason = VERIFY_REASONS.has(outcome?.reason) ? outcome.reason : "challenge_failed";
        return rpcError(CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError", { reason });
      }
      if (!on()) return unavailable();
      await backend.transaction(tx => tx.put(cacheKey, { until: clock() + limits.verificationCacheMs }));
    }
    if (!on()) return unavailable();
    await exactCredential(revalidate, principal); // After the challenge: the exact request credential.

    return backend.transaction(async tx => {
      await tx.lock("owner." + owner);
      const grant = await exactCredential(revalidate, principal); // Under the owner lock, before the write.
      const stamp = clock();
      const existing = await tx.get(subscriptionKey(id));
      if (existing && existing.owner !== owner) throw new Error("E_EVENTS_OWNER"); // Never reuse another owner's record.
      // A record of the other URL mode, or one that doesn't open, is refused as it is: no migration, no overwrite.
      if (existing && openCallbackUrl(secretBox, callbackUrlMode, existing) !== url) throw new Error("E_EVENTS_CALLBACK_URL");
      let index = (await tx.get(ownerIndexKey(owner))) ?? { ids: [] };
      if (!existing && index.ids.length >= limits.maxSubscriptionsPerOwner) {
        index = await prune(tx, index, stamp);
        await tx.put(ownerIndexKey(owner), index);
      }
      const current = existing && (await tx.get(subscriptionKey(id)));
      if (!current && index.ids.length >= limits.maxSubscriptionsPerOwner) {
        stats.refused++;
        return rpcError(JSONRPC.invalidParams, "Invalid params", { reason: "subscription_limit" });
      }
      const head = (await tx.get(sequenceKey(owner)))?.seq ?? 0;
      if (from !== null && from.seq > head) return invalid();
      const generation = ((await tx.get(generationKey(id)))?.generation ?? 0) + 1;
      // A live, active, unexpired subscription keeps its epoch (and its queued deliveries) across a refresh.
      // Anything else starts a new epoch at the head: nothing queued before it is ever delivered.
      const continues = current && current.state === "active" && stamp < current.expiresAt && current.seatBinding === grant.binding;
      const epoch = continues ? current.epoch : generation;
      const sealed = secretBox.seal(delivery.secret, id);
      let secrets;
      if (continues) {
        const previous = secretBox.open(current.secrets[0].sealed, id);
        secrets = previous === delivery.secret ? current.secrets.filter(s => s.until === null || s.until > stamp)
          : [{ sealed, until: null }, { sealed: current.secrets[0].sealed, until: stamp + limits.rotationMs }];
      } else {
        secrets = [{ sealed, until: null }];
      }
      const expiresAt = Math.min(stamp + grantTtl(params.ttlMs), grant.expiresAt, principal.expiresAt);
      const record = {
        id, owner, name: params.name, arguments: JSON.parse(canonicalJson(args)), ...storedCallbackUrl(secretBox, callbackUrlMode, { owner, id, url }),
        secrets, state: "active",
        generation, epoch, seatBinding: grant.binding, createdAt: continues ? current.createdAt : stamp, refreshedAt: stamp, expiresAt,
        ackSeq: continues ? current.ackSeq : head,
      };
      let truncated = false;
      if (from !== null) {
        if (from.epoch !== epoch) {
          truncated = true; // A cursor from another epoch: that history is not this subscription's.
        } else if (replay) {
          const outcome = await replay({ tx, subscription: record, fromSeq: from.seq, limit: limits.maxReplayEvents });
          truncated = outcome?.truncated === true;
        } else {
          truncated = from.seq < head;
        }
        record.ackSeq = truncated ? head : Math.min(record.ackSeq, from.seq);
      }
      await tx.put(subscriptionKey(id), record);
      await tx.put(generationKey(id), { generation });
      if (!index.ids.includes(id)) await tx.put(ownerIndexKey(owner), { ids: [...index.ids, id] });
      continues ? stats.refreshed++ : stats.subscribed++;
      return { result: { id, refreshBefore: iso(expiresAt), cursor: encodeCursor(epoch, record.ackSeq), truncated } };
    });
  }

  async function unsubscribe(params, principal, revalidate) {
    if (!keysWithin(params, ["name", "arguments", "delivery", "_meta"]) || typeof params.name !== "string") return invalid();
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!argumentsValid(params.name, args) || !keysWithin(params.delivery, ["url", "mode"]) ||
      (params.delivery.mode !== undefined && params.delivery.mode !== "webhook")) return invalid();
    const url = callbackUrl(params.delivery.url);
    if (url === null || url !== params.delivery.url) return invalid();
    const id = subscriptionId(owner, url, params.name, args);
    await backend.transaction(async tx => {
      await tx.lock("owner." + owner);
      await exactCredential(revalidate, principal);
      const found = await tx.get(subscriptionKey(id));
      if (found && found.owner === owner) {
        await tx.delete(subscriptionKey(id)); // gen:<id> stays, so a later subscription starts a new epoch.
        const index = (await tx.get(ownerIndexKey(owner))) ?? { ids: [] };
        await tx.put(ownerIndexKey(owner), { ids: index.ids.filter(other => other !== id) });
        stats.unsubscribed++;
      }
    });
    return { result: {} };
  }

  const METHODS = { "events/list": list, "events/subscribe": subscribe, "events/unsubscribe": unsubscribe };
  async function handle({ principal, method, params, revalidate } = {}) {
    if (!on() || !bound(principal) || !Object.hasOwn(METHODS, method)) return unavailable();
    if (params !== undefined && !object(params)) return invalid();
    try {
      return await METHODS[method](params, principal, revalidate);
    } catch (error) {
      if (error instanceof Withdrawn) { stats.refused++; return unavailable(); } // Revoked, expired or rebound mid-request.
      return rpcError(-32603, "Internal error"); // No detail leaves: a corrupt record or a backend failure.
    }
  }

  return Object.freeze({ capability, handle, stats: () => ({ ...stats }), owner });
}

export { SUB_ID };
