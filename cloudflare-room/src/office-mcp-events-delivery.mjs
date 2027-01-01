// G2: signed delivery for the optional MCP Events feature (see OFFICE-MCP-EVENTS.md
// for G1). Default off. Imported by no runtime, server, gateway or Worker. Opens no
// socket and resolves no name by itself: the DNS resolver and the HTTPS transport are
// injected, and the tests inject only mocks. Nothing here is a wake or an acceptance:
// a 2xx from a callback means "receipt acknowledged" and nothing more. Dot counts as
// woken only when it pulls the report with its own credential, as before.
//
// Pieces, all built on the backend of office-mcp-events-store*.mjs:
//   signWebhook               Standard Webhooks v1 signature(s) over "id.timestamp.body"
//   isPublicAddress           special-purpose IPv4/IPv6 ranges refused
//   createDestinationGuard    resolves at connection time; every answer must be public; pins one address
//   createCallbackVerifier    one-use signed challenge for events/subscribe (G1's verifier)
//   createCompletionEmitter   post-commit: one immutable event per committed Office completion
//   createReplay              G1's replay hook: queue matching events after a cursor
//   createDeliveryWorker      leased, fenced, durable delivery with bounded retries
//
// Record keys (owned by G2): seq:<owner>, evt:<eventId>, eix:<oid>:<seq>, src:<oid>:<digest>,
// dlv:<oid>:<subscriptionId>:<eventId>, where <oid> is a digest of the owner (tenant, room, Dot).

import { BlockList, isIP } from "node:net";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  COMPLETION_EVENT, TENANT, argumentsMatch, encodeCursor, ownerIndexKey, ownerKey, parseSigningSecret, sequenceKey,
  subscriptionKey,
} from "./office-mcp-events.mjs";

export const MAX_EVENT_BODY_BYTES = 262144; // One event per request, at most 256 KiB (the page's limit).
export const DELIVERY_LIMIT_BOUNDS = Object.freeze({
  timeoutMs: 10000, maxResponseBytes: 65536, maxAttempts: 20, baseBackoffMs: 600000, maxBackoffMs: 3600000,
  leaseMs: 300000, batchSize: 100,
});
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const digest = text => createHash("sha256").update(text).digest("base64url");
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const ownerDigest = owner => digest("office-mcp-events.owner.v1\u0000" + owner).slice(0, 22);
const pad = seq => String(seq).padStart(16, "0");

/** Standard Webhooks: "v1," + base64(HMAC-SHA256(key, `${id}.${timestamp}.${body}`)), space-separated per key. */
export function signWebhook({ keys, id, timestamp, body }) {
  if (!Array.isArray(keys) || keys.length === 0 || !Buffer.isBuffer(body) || typeof id !== "string" || !count(timestamp, 0)) {
    throw new TypeError("Keys, an id, a timestamp and the exact body bytes are required");
  }
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), body]);
  return keys.map(key => "v1," + createHmac("sha256", key).update(signed).digest("base64")).join(" ");
}

// Every special-purpose range of the IANA IPv4 and IPv6 registries that is not globally reachable, plus
// NAT64 and 6to4 (which can embed a private IPv4 address) and multicast.
// Separate lists: Node matches IPv4 addresses against IPv4-mapped IPv6 rules.
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]]) BLOCKED_V4.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], ["5f00::", 16], ["fc00::", 7],
  ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["::", 96]]) BLOCKED_V6.addSubnet(network, prefix, "ipv6");
export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, "ipv4");
  if (family === 6) return !BLOCKED_V6.check(address, "ipv6") && /^[23]/.test(address); // Global unicast 2000::/3 only.
  return false;
}

/**
 * `resolve(hostname, { signal })` -> [{ address, family }] (for example dns.promises.lookup with all: true).
 * check(url) runs at connection time: every answer must be public, or the destination is refused
 * (so a rebinding answer that mixes public and private addresses fails). The first answer is pinned; the
 * transport connects to that address and still verifies TLS for the host name (servername).
 */
export function createDestinationGuard({ resolve, maxAnswers = 16 } = {}) {
  if (typeof resolve !== "function") throw new TypeError("A resolver is required");
  return Object.freeze({
    async check(href, { signal } = {}) {
      let url;
      try { url = new URL(href); } catch { return { ok: false, reason: "blocked_address" }; }
      if (url.protocol !== "https:" || url.username || url.password || (url.port !== "" && url.port !== "443") || isIP(url.hostname)) {
        return { ok: false, reason: "blocked_address" };
      }
      let answers;
      try { answers = await resolve(url.hostname, { signal }); } catch { return { ok: false, reason: "unreachable" }; }
      if (!Array.isArray(answers) || answers.length === 0 || answers.length > maxAnswers) return { ok: false, reason: "unreachable" };
      if (!answers.every(answer => object(answer) && typeof answer.address === "string" && isPublicAddress(answer.address))) {
        return { ok: false, reason: "blocked_address" };
      }
      const pinned = answers[0];
      return { ok: true, address: pinned.address, family: isIP(pinned.address), port: 443, servername: url.hostname,
        host: url.hostname, path: url.pathname + url.search };
    },
  });
}

const withTimeout = async (work, { sleep, timeoutMs }) => {
  const controller = new AbortController();
  let timedOut = false;
  const timer = sleep(timeoutMs, controller.signal).then(() => { timedOut = true; controller.abort(); });
  try {
    return await Promise.race([work(controller.signal), timer.then(() => { throw Object.assign(new Error("timeout"), { reason: "timeout" }); })]);
  } catch (error) {
    if (timedOut) throw Object.assign(new Error("timeout"), { reason: "timeout" });
    throw error;
  } finally {
    controller.abort();
  }
};

/**
 * One HTTPS POST of exact bytes to a checked, pinned address. `transport.post({ address, family, port, servername,
 * host, path, headers, body, timeoutMs, maxResponseBytes, signal })` resolves { status, body: Buffer } and must
 * never follow a redirect and stop reading after maxResponseBytes + 1 bytes. Resolves { status, body } or
 * { reason } with reason in: blocked_address, unreachable, timeout, redirect, response_too_large, tls.
 */
export async function postSigned({ transport, guard, url, headers, body, limits, sleep }) {
  try {
    return await withTimeout(async signal => {
      const destination = await guard.check(url, { signal });
      if (!destination.ok) return { reason: destination.reason };
      const { ok: _ok, ...target } = destination;
      const response = await transport.post({ ...target, headers, body, timeoutMs: limits.timeoutMs,
        maxResponseBytes: limits.maxResponseBytes, signal });
      if (!object(response) || !count(response.status, 100) || response.status > 599) return { reason: "unreachable" };
      if (!Buffer.isBuffer(response.body) || response.body.length > limits.maxResponseBytes) return { reason: "response_too_large" };
      if (response.status >= 300 && response.status < 400) return { reason: "redirect", status: response.status };
      return { status: response.status, body: response.body };
    }, { sleep, timeoutMs: limits.timeoutMs });
  } catch (error) {
    return { reason: error?.reason === "timeout" ? "timeout" : error?.reason === "tls" ? "tls" : "unreachable" };
  }
}

const checkLimits = (limits, names) => {
  if (!object(limits) || Object.keys(limits).length !== names.length ||
    !names.every(name => count(limits[name], 1) && limits[name] <= DELIVERY_LIMIT_BOUNDS[name])) {
    throw new TypeError("Undecided limit: provide every delivery limit explicitly, within its bound");
  }
  return Object.freeze({ ...limits });
};
const needs = (condition, message) => { if (!condition) throw new TypeError(message); };

/**
 * G1's verifier: a signed POST of {"type":"verification","challenge":...} with a fresh single-use 256-bit
 * challenge; success needs a 2xx whose JSON body echoes the challenge (compared in constant time).
 */
export function createCallbackVerifier({ transport, guard, limits, now, random = size => randomBytes(size), sleep } = {}) {
  needs(typeof transport?.post === "function" && typeof guard?.check === "function", "A transport and a destination guard are required");
  needs(typeof now === "function" && typeof random === "function" && typeof sleep === "function", "A clock, randomness and sleep are required");
  limits = checkLimits(limits, ["timeoutMs", "maxResponseBytes"]);
  return Object.freeze({
    async verify({ subscriptionId, url, secret }) {
      const key = parseSigningSecret(secret);
      if (key === null) return { ok: false, reason: "challenge_failed" };
      const challenge = random(32).toString("base64url");
      const id = "vrf_" + random(16).toString("base64url");
      const body = Buffer.from(JSON.stringify({ type: "verification", challenge }));
      const timestamp = Math.floor(now() / 1000);
      const headers = { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(timestamp),
        "webhook-signature": signWebhook({ keys: [key], id, timestamp, body }), "x-mcp-subscription-id": subscriptionId };
      const answer = await postSigned({ transport, guard, url, headers, body, limits, sleep });
      if (answer.reason) return { ok: false, reason: answer.reason };
      if (answer.status < 200 || answer.status > 299) return { ok: false, reason: "http_status" };
      let echoed;
      try { echoed = JSON.parse(answer.body.toString("utf8")); } catch { return { ok: false, reason: "challenge_failed" }; }
      const given = object(echoed) && typeof echoed.challenge === "string" ? echoed.challenge : "";
      const same = timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(challenge).digest());
      return same ? { ok: true } : { ok: false, reason: "challenge_failed" };
    },
  });
}

const ownerOf = ({ tenant, environment, officeId, roomId }) => {
  needs(typeof tenant === "string" && TENANT.test(tenant) && environment === "test" &&
    /^office-test-[a-z0-9-]{1,48}$/.test(officeId ?? "") && /^room-test-[a-z0-9-]{1,48}$/.test(roomId ?? ""),
  "A server-selected tenant and Test room are required");
  return ownerKey({ tenant, environment, officeId, roomId });
};
const activeFor = (subscription, owner, at) => object(subscription) && subscription.owner === owner &&
  subscription.state === "active" && count(subscription.expiresAt, 0) && at < subscription.expiresAt;
const deliveryKey = (oid, subscriptionId, eventId) => `dlv:${oid}:${subscriptionId}:${eventId}`;
const pendingDelivery = (owner, subscriptionId, event, at) => ({ state: "pending", owner, subscriptionId, eventId: event.eventId,
  seq: event.seq, attempts: 0, nextAt: at, createdAt: at });

/**
 * Called after the Office write has committed (from the outbox's post-commit kick, after review). It asks
 * `confirmCommitted({ taskId, officeEventId })` again and emits nothing unless that is exactly true.
 * The first emit for a committed completion fixes an opaque 128-bit eventId and the timestamp; every later
 * emit for the same completion returns the same event (duplicate) and queues nothing new.
 */
export function createCompletionEmitter({ enabled = false, killSwitch, backend, confirmCommitted, tenant, environment, officeId,
  roomId, now, random = size => randomBytes(size) } = {}) {
  needs(typeof killSwitch === "function" && typeof now === "function" && typeof random === "function", "A kill switch, clock and randomness are required");
  needs(typeof backend?.transaction === "function" && typeof confirmCommitted === "function", "A backend and a commit check are required");
  const owner = ownerOf({ tenant, environment, officeId, roomId });
  const oid = ownerDigest(owner);
  const stats = { emitted: 0, duplicate: 0, unmatched: 0, refused: 0 };
  const on = () => { if (enabled !== true) return false; try { return killSwitch() === false; } catch { return false; } };
  async function emit({ taskId, officeEventId } = {}) {
    if (!on()) return { emitted: false, reason: "off" };
    if (typeof taskId !== "string" || !ID.test(taskId) || typeof officeEventId !== "string" || !ID.test(officeEventId)) {
      stats.refused++;
      return { emitted: false, reason: "invalid" };
    }
    let committed = false;
    try { committed = (await confirmCommitted({ taskId, officeEventId })) === true; } catch { committed = false; }
    if (!committed || !on()) { stats.refused++; return { emitted: false, reason: committed ? "off" : "not_committed" }; }
    return backend.transaction(async tx => {
      await tx.lock("owner." + owner);
      const sourceKey = `src:${oid}:${digest(["office-mcp-events.source.v1", taskId, officeEventId].join("\u0000"))}`;
      const seen = await tx.get(sourceKey);
      if (seen) {
        stats.duplicate++;
        return { emitted: false, duplicate: true, eventId: seen.eventId };
      }
      const at = now();
      const seq = ((await tx.get(sequenceKey(owner)))?.seq ?? 0) + 1;
      const event = { eventId: "evt_" + random(16).toString("base64url"), owner, seq, name: COMPLETION_EVENT,
        timestamp: new Date(at).toISOString(), data: { taskId, officeEventId } };
      await tx.put(sequenceKey(owner), { seq });
      await tx.put("evt:" + event.eventId, event);
      await tx.put(`eix:${oid}:${pad(seq)}`, { eventId: event.eventId });
      await tx.put(sourceKey, { eventId: event.eventId });
      let matched = 0;
      for (const id of (await tx.get(ownerIndexKey(owner)))?.ids ?? []) {
        const subscription = await tx.get(subscriptionKey(id));
        if (!activeFor(subscription, owner, at) || subscription.name !== event.name || !argumentsMatch(subscription.arguments, event.data)) continue;
        await tx.put(deliveryKey(oid, id, event.eventId), pendingDelivery(owner, id, event, at));
        matched++;
      }
      matched ? stats.emitted++ : stats.unmatched++;
      return { emitted: true, duplicate: false, eventId: event.eventId, timestamp: event.timestamp, matched };
    });
  }
  return Object.freeze({ emit, stats: () => ({ ...stats }) });
}

/** G1's replay hook: queue matching events after `fromSeq` that have no delivery yet, or report truncation. */
export function createReplay({ now } = {}) {
  needs(typeof now === "function", "A clock is required");
  return async ({ tx, subscription, fromSeq, limit }) => {
    const oid = ownerDigest(subscription.owner);
    const head = (await tx.get(sequenceKey(subscription.owner)))?.seq ?? 0;
    if (head - fromSeq > limit) return { truncated: true };
    const rows = await tx.list(`eix:${oid}:`, Math.max(1, Math.min(limit, 1000)), `eix:${oid}:${pad(fromSeq)}`);
    const at = now();
    for (const { value } of rows) {
      const event = await tx.get("evt:" + value.eventId);
      if (!event || event.owner !== subscription.owner || event.name !== subscription.name ||
        !argumentsMatch(subscription.arguments, event.data)) continue;
      const key = deliveryKey(oid, subscription.id, event.eventId);
      if (!(await tx.get(key))) await tx.put(key, pendingDelivery(subscription.owner, subscription.id, event, at));
    }
    return { truncated: false };
  };
}

const TERMINAL = new Set(["acknowledged", "gone", "rejected_too_large", "dead", "dropped"]);

/**
 * Leased, fenced delivery for one tenant's Dot. runOnce() claims due deliveries (FOR UPDATE SKIP LOCKED in
 * PostgreSQL), then for each: re-reads the subscription and event, rechecks ownership, expiry, the kill switch
 * and `authority.isActive({ owner })` (exactly true: this tenant's Dot seat still holds an unrevoked, unexpired
 * credential and grant), checks the destination at connection time, signs the exact body once per attempt
 * (new timestamp and signature, same eventId) and posts it. The result is written only while the lease is
 * still this worker's. 2xx = acknowledged (receipt only). 410 = gone: no retry, subscription suspended until
 * a refresh. 413 = no retry. Anything else (3xx, other 4xx, 429, 5xx, timeout, network) retries with
 * exponential backoff up to maxAttempts, then dead.
 */
export function createDeliveryWorker({ enabled = false, killSwitch, backend, secretBox, transport, guard, authority, tenant,
  environment, officeId, roomId, limits, now, sleep, random = size => randomBytes(size) } = {}) {
  needs(typeof killSwitch === "function" && typeof now === "function" && typeof sleep === "function" && typeof random === "function",
    "A kill switch, clock, sleep and randomness are required");
  needs(typeof backend?.transaction === "function" && typeof secretBox?.open === "function", "A backend and a secret box are required");
  needs(typeof transport?.post === "function" && typeof guard?.check === "function" && typeof authority?.isActive === "function",
    "A transport, a destination guard and a delivery authority are required");
  limits = checkLimits(limits, Object.keys(DELIVERY_LIMIT_BOUNDS));
  needs(limits.leaseMs >= 3 * limits.timeoutMs && limits.baseBackoffMs <= limits.maxBackoffMs, "The lease must outlive an attempt");
  const owner = ownerOf({ tenant, environment, officeId, roomId });
  const oid = ownerDigest(owner);
  const stats = { attempts: 0, acknowledged: 0, retried: 0, dead: 0, gone: 0, tooLarge: 0, dropped: 0, fenced: 0 };
  const on = () => { if (enabled !== true) return false; try { return killSwitch() === false; } catch { return false; } };

  async function finish(claim, change, { suspend = false, subscriptionId } = {}) {
    return backend.transaction(async tx => {
      const current = await tx.get(claim.key);
      if (!current || current.state !== "leased" || current.leaseToken !== claim.leaseToken) { stats.fenced++; return false; }
      const { leaseToken: _t, leaseUntil: _u, ...rest } = current;
      const next = { ...rest, ...change };
      await tx.put(claim.key, next);
      const subscription = subscriptionId ? await tx.get(subscriptionKey(subscriptionId)) : null;
      if (subscription && subscription.owner === owner && TERMINAL.has(next.state)) {
        const mine = await tx.list(`dlv:${oid}:${subscriptionId}:`, 1000);
        // The cursor never skips an event still awaiting delivery.
        const values = mine.map(row => row.key === claim.key ? next : row.value);
        const open = values.filter(value => !TERMINAL.has(value.state)).map(value => value.seq);
        subscription.ackSeq = open.length ? Math.min(...open) - 1
          : Math.max(subscription.ackSeq ?? 0, ...values.map(value => value.seq ?? 0));
        if (suspend) subscription.state = "suspended";
        await tx.put(subscriptionKey(subscriptionId), subscription);
      }
      return true;
    });
  }
  const backoff = attempts => Math.min(limits.baseBackoffMs * 2 ** Math.max(0, attempts - 1), limits.maxBackoffMs);
  const retry = (claim, reason) => claim.value.attempts >= limits.maxAttempts
    ? (stats.dead++, { state: "dead", lastReason: reason, finishedAt: now() })
    : (stats.retried++, { state: "pending", nextAt: now() + backoff(claim.value.attempts), lastReason: reason });
  const drop = reason => (stats.dropped++, { state: "dropped", lastReason: reason, finishedAt: now() });

  async function deliver(claim) {
    const { value } = claim;
    const [subscription, event] = await backend.transaction(async tx => [await tx.get(subscriptionKey(value.subscriptionId)),
      await tx.get("evt:" + value.eventId)]);
    const at = now();
    const sub = value.subscriptionId;
    if (value.owner !== owner || !event || event.owner !== owner || (subscription && subscription.owner !== owner)) {
      return finish(claim, drop("owner_mismatch"));
    }
    if (!subscription) return finish(claim, drop("unsubscribed"));
    if (subscription.state !== "active") return finish(claim, drop("suspended"), { subscriptionId: sub });
    if (!(at < subscription.expiresAt)) return finish(claim, drop("expired"), { subscriptionId: sub });
    if (subscription.name !== event.name || !argumentsMatch(subscription.arguments, event.data)) {
      return finish(claim, drop("unmatched"), { subscriptionId: sub });
    }
    let active = false;
    try { active = (await withTimeout(() => authority.isActive({ owner }), { sleep, timeoutMs: limits.timeoutMs })) === true; } catch { active = false; }
    if (!active) return finish(claim, drop("revoked"), { subscriptionId: sub });
    if (!on()) return finish(claim, { state: "pending", nextAt: now(), attempts: value.attempts - 1, lastReason: "off" });
    let keys;
    try {
      keys = subscription.secrets.filter(s => s.until === null || s.until > at).map(s => parseSigningSecret(secretBox.open(s.sealed, sub)));
    } catch { keys = []; }
    if (keys.length === 0 || keys.some(key => key === null)) return finish(claim, drop("secret_unavailable"), { subscriptionId: sub });
    const body = Buffer.from(JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp,
      data: { taskId: event.data.taskId, officeEventId: event.data.officeEventId }, cursor: encodeCursor(event.seq) }));
    if (body.length > MAX_EVENT_BODY_BYTES) { stats.tooLarge++; return finish(claim, { state: "rejected_too_large", lastReason: "local_size", finishedAt: at }, { subscriptionId: sub }); }
    const timestamp = Math.floor(at / 1000);
    const headers = { "content-type": "application/json", "webhook-id": event.eventId, "webhook-timestamp": String(timestamp),
      "webhook-signature": signWebhook({ keys, id: event.eventId, timestamp, body }), "x-mcp-subscription-id": sub };
    stats.attempts++;
    const answer = await postSigned({ transport, guard, url: subscription.url, headers, body, limits, sleep });
    if (answer.reason) return finish(claim, retry(claim, answer.reason));
    if (answer.status >= 200 && answer.status <= 299) {
      stats.acknowledged++;
      return finish(claim, { state: "acknowledged", ackStatus: answer.status, finishedAt: now() }, { subscriptionId: sub });
    }
    if (answer.status === 410) { stats.gone++; return finish(claim, { state: "gone", finishedAt: now() }, { subscriptionId: sub, suspend: true }); }
    if (answer.status === 413) { stats.tooLarge++; return finish(claim, { state: "rejected_too_large", finishedAt: now() }, { subscriptionId: sub }); }
    return finish(claim, retry(claim, "http_" + answer.status));
  }

  async function runOnce({ limit = limits.batchSize } = {}) {
    if (!on()) return { claimed: 0, off: true };
    const bounded = Math.min(Math.max(1, limit), limits.batchSize);
    const claims = await backend.transaction(async tx => {
      const at = now();
      const rows = await tx.due(`dlv:${oid}:`, at, bounded);
      const out = [];
      for (const row of rows) {
        const value = { ...row.value, state: "leased", attempts: (row.value.attempts ?? 0) + 1,
          leaseToken: random(16).toString("base64url"), leaseUntil: at + limits.leaseMs };
        await tx.put(row.key, value);
        out.push({ key: row.key, leaseToken: value.leaseToken, value });
      }
      return out;
    });
    let written = 0;
    for (const claim of claims) if (await deliver(claim)) written++;
    return { claimed: claims.length, written };
  }
  return Object.freeze({ runOnce, stats: () => ({ ...stats }) });
}
