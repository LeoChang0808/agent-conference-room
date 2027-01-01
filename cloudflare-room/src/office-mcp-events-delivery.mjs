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
// dlv:<oid>:<subscriptionId>:<epoch>:<eventId>, where <oid> is a digest of the owner (tenant, room, Dot).

import { BlockList, isIP } from "node:net";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  COMPLETION_EVENT, TENANT, argumentsMatch, checkCallbackUrlMode, encodeCursor, liveAuthority, openCallbackUrl, ownerIndexKey, ownerKey,
  parseSigningSecret,
  sequenceKey, subscriptionKey,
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
 *
 * `prepare(destination)`, when given, runs after the destination check and before the transport, and gives the
 * headers and body to send, or { withdraw: reason } to send nothing ({ withdrawn: reason }). Nothing is awaited
 * between its answer and the transport call, so what it checked last is what the send was allowed on.
 */
export async function postSigned({ transport, guard, url, headers, body, prepare, limits, sleep }) {
  try {
    return await withTimeout(async signal => {
      const destination = await guard.check(url, { signal });
      if (!destination.ok) return { reason: destination.reason };
      const { ok: _ok, ...target } = destination;
      if (prepare) {
        const ready = await prepare(target);
        if (!object(ready) || ready.withdraw !== undefined || !Buffer.isBuffer(ready.body) || !object(ready.headers)) {
          return { withdrawn: typeof ready?.withdraw === "string" ? ready.withdraw : "withdrawn" };
        }
        ({ headers, body } = ready);
      }
      const response = await transport.post({ ...target, headers, body, timeoutMs: limits.timeoutMs,
        maxResponseBytes: limits.maxResponseBytes, signal });
      if (!object(response) || !count(response.status, 100) || response.status > 599) return { reason: "unreachable" };
      if (!Buffer.isBuffer(response.body) || response.body.length > limits.maxResponseBytes) return { reason: "response_too_large" };
      if (response.status >= 300 && response.status < 400) return { reason: "redirect", status: response.status };
      return { status: response.status, body: response.body };
    }, { sleep, timeoutMs: limits.timeoutMs });
  } catch (error) {
    // A transport may throw with one of the known reasons; anything else is "unreachable".
    return { reason: ["timeout", "tls", "blocked_address", "response_too_large"].includes(error?.reason) ? error.reason : "unreachable" };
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
    async verify({ subscriptionId, url, secret, beforeSend }) {
      const key = parseSigningSecret(secret);
      if (key === null) return { ok: false, reason: "challenge_failed" };
      if (beforeSend !== undefined && typeof beforeSend !== "function") return { ok: false, reason: "challenge_failed" };
      const challenge = random(32).toString("base64url");
      const id = "vrf_" + random(16).toString("base64url");
      const body = Buffer.from(JSON.stringify({ type: "verification", challenge }));
      // After the DNS pin and immediately before the POST: the caller's beforeSend (the exact credential and kill switch),
      // then the signature; nothing is awaited between it and the transport.
      const prepare = async () => {
        if (beforeSend) { try { await beforeSend(); } catch { return { withdraw: "withdrawn" }; } }
        const timestamp = Math.floor(now() / 1000);
        return { body, headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(timestamp),
          "webhook-signature": signWebhook({ keys: [key], id, timestamp, body }), "x-mcp-subscription-id": subscriptionId } };
      };
      const answer = await postSigned({ transport, guard, url, prepare, limits, sleep });
      if (answer.withdrawn) return { ok: false, withdrawn: true, reason: "challenge_failed" };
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
/** The commit time from a commit check, only as a canonical ISO 8601 UTC string; anything else is null. */
const occurrence = answer => {
  const text = object(answer) ? answer.committedAt : undefined;
  if (typeof text !== "string" || text.length > 32) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && new Date(ms).toISOString() === text ? text : null;
};
const activeFor = (subscription, owner, at) => object(subscription) && subscription.owner === owner &&
  subscription.state === "active" && count(subscription.expiresAt, 0) && at < subscription.expiresAt;
// The epoch is part of the key: a delivery queued for one epoch of a subscription can never stand in for another's.
const epochPrefix = (oid, subscriptionId, epoch) => `dlv:${oid}:${subscriptionId}:${String(epoch).padStart(10, "0")}:`;
const deliveryKey = (oid, subscription, eventId) => epochPrefix(oid, subscription.id, subscription.epoch) + eventId;
const pendingDelivery = (owner, subscription, event, at) => ({ state: "pending", owner, subscriptionId: subscription.id,
  epoch: subscription.epoch, eventId: event.eventId, seq: event.seq, attempts: 0, nextAt: at, createdAt: at });

/**
 * Called after the Office write has committed (from the outbox's post-commit kick, after review). It asks
 * `confirmCommitted({ taskId, officeEventId })` again and emits nothing unless that resolves { committedAt },
 * the authoritative commit time of that Office event as the room stored it (canonical ISO 8601, UTC).
 * The first emit for a committed completion fixes an opaque 128-bit eventId, and the event's timestamp is that
 * occurrence time, never the emission time, so a delayed emit or a replay after a restart carries the time the
 * report was committed. Every later emit for the same completion returns the same event and queues nothing.
 */
export function createCompletionEmitter({ enabled = false, killSwitch, backend, confirmCommitted, tenant, environment, officeId,
  roomId, now, random = size => randomBytes(size) } = {}) {
  needs(typeof killSwitch === "function" && typeof now === "function" && typeof random === "function", "A kill switch, clock and randomness are required");
  needs(typeof backend?.transaction === "function" && typeof confirmCommitted === "function", "A backend and a commit check are required");
  const owner = ownerOf({ tenant, environment, officeId, roomId });
  const oid = ownerDigest(owner);
  const stats = { emitted: 0, duplicate: 0, unmatched: 0, refused: 0 };
  const on = () => { if (enabled !== true) return false; try { return killSwitch() === false; } catch { return false; } };
  async function emit({ taskId, officeEventId, attempt } = {}) {
    if (!on()) return { emitted: false, reason: "off" };
    if (typeof taskId !== "string" || !ID.test(taskId) || typeof officeEventId !== "string" || !ID.test(officeEventId) ||
      (attempt !== undefined && !count(attempt, 1))) {
      stats.refused++;
      return { emitted: false, reason: "invalid" };
    }
    let occurredAt = null, firstAttempt = true;
    try {
      const answer = await confirmCommitted(attempt === undefined ? { taskId, officeEventId } : { taskId, officeEventId, attempt });
      // The check found a malformed record where it needed evidence: never decide from it.
      if (object(answer) && answer.damaged === true) { stats.refused++; return { emitted: false, reason: "source_damaged" }; }
      occurredAt = occurrence(answer);
      // With an exact attempt the check must say whether a lower attempt already reported with this event id.
      if (attempt !== undefined) {
        if (typeof answer?.firstAttempt !== "boolean") occurredAt = null;
        else firstAttempt = answer.firstAttempt;
      }
    } catch { occurredAt = null; }
    if (occurredAt === null || !on()) { stats.refused++; return { emitted: false, reason: occurredAt === null ? "not_committed" : "off" }; }
    // QA fix: the source identity binds the exact committed attempt. The first attempt that reported with this event id
    // keeps the original (v1) identity, the one emitted before the fix, so existing events aren't emitted again; a later
    // rework attempt that reuses the id gets its own (v2) identity instead of being taken for a duplicate.
    const sourceParts = firstAttempt ? ["office-mcp-events.source.v1", taskId, officeEventId]
      : ["office-mcp-events.source.v2", taskId, String(attempt), officeEventId];
    return backend.transaction(async tx => {
      await tx.lock("owner." + owner);
      const sourceKey = `src:${oid}:${digest(sourceParts.join("\u0000"))}`;
      const seen = await tx.get(sourceKey);
      // Backends answer null for a missing key (and never store null); any other value, even false, 0 or "", is a
      // stored pointer and must prove itself below.
      if (seen !== null && seen !== undefined) {
        // A source pointer counts only if it names this completion's own event: it exists, belongs to this owner and
        // topic, carries exactly this task and Office event and this commit time, is indexed under its seq, and (for
        // events that record it) names this source identity. Anything else is damage: no duplicate, no new event, and
        // the sweep stops there without moving its cursor.
        const event = object(seen) && typeof seen.eventId === "string" ? await tx.get("evt:" + seen.eventId) : null;
        const indexed = object(event) && count(event.seq, 1) ? await tx.get(`eix:${oid}:${pad(event.seq)}`) : null;
        const intact = object(event) && event.eventId === seen.eventId && event.owner === owner && event.name === COMPLETION_EVENT &&
          object(event.data) && Object.keys(event.data).length === 2 && event.data.taskId === taskId &&
          event.data.officeEventId === officeEventId && event.timestamp === occurredAt &&
          (!Object.hasOwn(event, "source") || event.source === sourceKey) && indexed?.eventId === seen.eventId &&
          Object.keys(seen).length === 1;
        if (!intact) { stats.refused++; return { emitted: false, reason: "source_damaged" }; }
        stats.duplicate++;
        return { emitted: false, duplicate: true, eventId: seen.eventId };
      }
      const at = now();
      const seq = ((await tx.get(sequenceKey(owner)))?.seq ?? 0) + 1;
      const event = { eventId: "evt_" + random(16).toString("base64url"), owner, seq, name: COMPLETION_EVENT,
        timestamp: occurredAt, data: { taskId, officeEventId }, source: sourceKey };
      await tx.put(sequenceKey(owner), { seq });
      await tx.put("evt:" + event.eventId, event);
      await tx.put(`eix:${oid}:${pad(seq)}`, { eventId: event.eventId });
      await tx.put(sourceKey, { eventId: event.eventId });
      let matched = 0;
      for (const id of (await tx.get(ownerIndexKey(owner)))?.ids ?? []) {
        const subscription = await tx.get(subscriptionKey(id));
        if (!activeFor(subscription, owner, at) || subscription.name !== event.name || !argumentsMatch(subscription.arguments, event.data)) continue;
        await tx.put(deliveryKey(oid, subscription, event.eventId), pendingDelivery(owner, subscription, event, at));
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
      const key = deliveryKey(oid, subscription, event.eventId);
      if (!(await tx.get(key))) await tx.put(key, pendingDelivery(subscription.owner, subscription, event, at));
    }
    return { truncated: false };
  };
}

const TERMINAL = new Set(["acknowledged", "gone", "rejected_too_large", "dead", "dropped"]);

// One epoch's deliveries, read in bounded pages. `complete: false` when the scan stopped at its bound: the caller
// then keeps the committed frontier rather than compute one from a partial view (a delivery beyond the bound could
// still be awaiting).
const FRONTIER_PAGE = 1000, FRONTIER_PAGES = 10;
async function epochDeliveries(tx, prefix) {
  const rows = [];
  let after;
  for (let page = 0; page < FRONTIER_PAGES; page++) {
    const batch = await tx.list(prefix, FRONTIER_PAGE, after);
    rows.push(...batch);
    if (batch.length < FRONTIER_PAGE) return { rows, complete: true };
    after = batch.at(-1).key;
  }
  return { rows, complete: false };
}
/**
 * The highest sequence S such that no delivery at or below S in this epoch is still awaiting, given the rows of one
 * complete scan with `settled` (the delivery being finished, or the one about to be sent) counted as settled.
 */
function frontierOf(rows, base, settled) {
  const open = rows.filter(row => row.key !== settled && !TERMINAL.has(row.value.state)).map(row => row.value.seq);
  return open.length ? Math.min(...open) - 1 : Math.max(base ?? 0, ...rows.map(row => row.value.seq ?? 0));
}

/**
 * Leased, fenced delivery for one tenant's Dot. runOnce() claims due deliveries (FOR UPDATE SKIP LOCKED in
 * PostgreSQL). For each it checks the subscription, event and live authority once before the DNS lookup, and
 * then, after the lookup and immediately before the POST (postSigned's prepare), it asks the authority again and
 * re-reads, in one transaction, the delivery's lease and the subscription's owner, state, expiry, epoch,
 * generation and secrets, then reads the kill switch. Signing uses the secrets read there.
 *
 * In-flight boundary: an unsubscribe, resubscribe, rotation, expiry, suspension or lease loss committed before that
 * transaction reads it, a revocation or grant expiry the authority reports before it answers, or a kill switch
 * engaged before the final read, stops the send. Anything later finds the request already in flight: exactly one
 * POST, bounded by timeoutMs, whose result is written only under the same lease and only ever touches the
 * subscription generation it was sent for. The same eventId may then reach the receiver once more after a
 * crash or a lost ACK; the receiver deduplicates by webhook-id.
 *
 * 2xx = acknowledged (receipt only, never acceptance or a wake). 410 = gone: no retry, and the subscription is
 * suspended only if it is still the generation that was sent. 413 = no retry. 3xx, other 4xx, 429, 5xx,
 * timeout and network errors retry with exponential backoff up to maxAttempts, then dead.
 */
export function createDeliveryWorker({ enabled = false, killSwitch, backend, secretBox, transport, guard, authority, tenant,
  environment, officeId, roomId, limits, now, sleep, random = size => randomBytes(size), callbackUrlMode = "test_plaintext" } = {}) {
  checkCallbackUrlMode(callbackUrlMode);
  needs(typeof killSwitch === "function" && typeof now === "function" && typeof sleep === "function" && typeof random === "function",
    "A kill switch, clock, sleep and randomness are required");
  needs(typeof backend?.transaction === "function" && typeof secretBox?.open === "function", "A backend and a secret box are required");
  needs(typeof transport?.post === "function" && typeof guard?.check === "function" && typeof authority?.current === "function",
    "A transport, a destination guard and a live delivery authority are required");
  limits = checkLimits(limits, Object.keys(DELIVERY_LIMIT_BOUNDS));
  needs(limits.leaseMs >= 3 * limits.timeoutMs && limits.baseBackoffMs <= limits.maxBackoffMs, "The lease must outlive an attempt");
  const owner = ownerOf({ tenant, environment, officeId, roomId });
  const oid = ownerDigest(owner);
  const stats = { attempts: 0, acknowledged: 0, retried: 0, dead: 0, gone: 0, tooLarge: 0, dropped: 0, fenced: 0, withdrawn: 0 };
  const on = () => { if (enabled !== true) return false; try { return killSwitch() === false; } catch { return false; } };

  // Why a subscription can no longer take this delivery, or null.
  const unfit = (value, subscription, event, at, binding) => {
    if (value.owner !== owner || !event || event.owner !== owner || (subscription && subscription.owner !== owner)) return "owner_mismatch";
    if (!subscription) return "unsubscribed";
    if (subscription.epoch !== value.epoch) return "stale_epoch";
    if (subscription.state !== "active") return "suspended";
    if (!(at < subscription.expiresAt)) return "expired";
    // Dot's credential was reissued or its grant replaced since this subscription was made.
    if (binding !== undefined && subscription.seatBinding !== binding) return "seat_changed";
    if (subscription.name !== event.name || !argumentsMatch(subscription.arguments, event.data)) return "unmatched";
    return null;
  };

  /** Writes the outcome only under this worker's lease; touches the subscription only for the generation it checked. */
  async function finish(claim, change, { suspend = false, invalidate = false, generation } = {}) {
    return backend.transaction(async tx => {
      const current = await tx.get(claim.key);
      if (!current || current.state !== "leased" || current.leaseToken !== claim.leaseToken) { stats.fenced++; return false; }
      const { leaseToken: _t, leaseUntil: _u, ...rest } = current;
      const next = { ...rest, ...change };
      await tx.put(claim.key, next);
      const subscription = await tx.get(subscriptionKey(current.subscriptionId));
      if (subscription && subscription.owner === owner && subscription.epoch === current.epoch && TERMINAL.has(next.state)) {
        // The cursor never skips an event still awaiting delivery in this epoch. A scan that stopped at its bound
        // leaves the committed frontier as it is.
        const scan = await epochDeliveries(tx, epochPrefix(oid, current.subscriptionId, current.epoch));
        if (scan.complete) subscription.ackSeq = frontierOf(scan.rows, subscription.ackSeq, claim.key);
        if (suspend && subscription.generation === generation) subscription.state = "suspended";
        // A subscription made under an older seat binding gets nothing more; a refresh under the new one starts a new epoch.
        if (invalidate && subscription.generation === generation) subscription.state = "invalidated";
        await tx.put(subscriptionKey(current.subscriptionId), subscription);
      }
      return true;
    });
  }
  const backoff = attempts => Math.min(limits.baseBackoffMs * 2 ** Math.max(0, attempts - 1), limits.maxBackoffMs);
  const retry = (claim, reason) => claim.value.attempts >= limits.maxAttempts
    ? (stats.dead++, { state: "dead", lastReason: reason, finishedAt: now() })
    : (stats.retried++, { state: "pending", nextAt: now() + backoff(claim.value.attempts), lastReason: reason });
  const drop = reason => (stats.dropped++, { state: "dropped", lastReason: reason, finishedAt: now() });
  const release = claim => ({ state: "pending", nextAt: now(), attempts: claim.value.attempts - 1, lastReason: "off" });

  async function deliver(claim) {
    const { value } = claim;
    // First look, before any name is resolved.
    const [subscription, event] = await backend.transaction(async tx => [await tx.get(subscriptionKey(value.subscriptionId)),
      await tx.get("evt:" + value.eventId)]);
    const early = unfit(value, subscription, event, now());
    if (early) return finish(claim, drop(early));
    const first = await liveAuthority(authority, owner, now());
    if (!first) return finish(claim, drop("revoked"));
    if (subscription.seatBinding !== first.binding) {
      return finish(claim, drop("seat_changed"), { invalidate: true, generation: subscription.generation });
    }
    if (!on()) return finish(claim, release(claim));
    // The callback URL is opened (sealed mode: decrypted and checked against the subscription ID) only now, just before
    // the DNS lookup, and opened again from the re-read record after the DNS pin. A record that doesn't open sends nothing.
    const url = openCallbackUrl(secretBox, callbackUrlMode, subscription);
    if (url === null) return finish(claim, drop("url_unavailable"));

    // The envelope's cursor is where ChatGPT resumes after a refresh or restart, so it must never pass an event still
    // awaiting delivery: it is the committed frontier read just before signing (below), never simply this event's seq.
    const envelope = seq => Buffer.from(JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp,
      data: { taskId: event.data.taskId, officeEventId: event.data.officeEventId }, cursor: encodeCursor(value.epoch, seq) }));
    // Cursors have a fixed length, so this size is the size of the envelope actually sent.
    if (envelope(event.seq).length > MAX_EVENT_BODY_BYTES) { stats.tooLarge++; return finish(claim, { state: "rejected_too_large", lastReason: "local_size", finishedAt: now() }); }

    let sentGeneration = null, changedGeneration = null;
    // Immediately before the POST: the authority, then one transaction over the lease and the subscription, then the kill switch.
    const prepare = async () => {
      const live = await liveAuthority(authority, owner, now());
      if (!live) return { withdraw: "revoked" };
      const checked = await backend.transaction(async tx => {
        const lease = await tx.get(claim.key);
        if (!lease || lease.state !== "leased" || lease.leaseToken !== claim.leaseToken) return { withdraw: "lease_lost" };
        const current = await tx.get(subscriptionKey(value.subscriptionId));
        const at = now();
        const reason = unfit(value, current, event, at, live.binding);
        if (reason === "seat_changed") changedGeneration = current.generation;
        if (reason) return { withdraw: reason };
        if (openCallbackUrl(secretBox, callbackUrlMode, current) !== url) return { withdraw: "url_unavailable" };
        let keys;
        try {
          keys = current.secrets.filter(s => s.until === null || s.until > at).map(s => parseSigningSecret(secretBox.open(s.sealed, current.id)));
        } catch { keys = []; }
        if (keys.length === 0 || keys.some(key => key === null)) return { withdraw: "secret_unavailable" };
        // The frontier in this same transaction, with this delivery counted as settled (its cursor only matters if the
        // receiver accepts it), capped at its own seq; a bounded scan that stopped early uses the committed ackSeq.
        const scan = await epochDeliveries(tx, epochPrefix(oid, value.subscriptionId, value.epoch));
        const frontier = scan.complete ? frontierOf(scan.rows, current.ackSeq, claim.key) : (current.ackSeq ?? 0);
        return { keys, generation: current.generation, at, cursorSeq: Math.max(0, Math.min(frontier, event.seq)) };
      });
      if (checked.withdraw) return checked;
      if (!on()) return { withdraw: "off" };
      sentGeneration = checked.generation;
      const body = envelope(checked.cursorSeq);
      const timestamp = Math.floor(checked.at / 1000);
      stats.attempts++;
      return { body, headers: { "content-type": "application/json", "webhook-id": event.eventId, "webhook-timestamp": String(timestamp),
        "webhook-signature": signWebhook({ keys: checked.keys, id: event.eventId, timestamp, body }),
        "x-mcp-subscription-id": value.subscriptionId } };
    };
    const answer = await postSigned({ transport, guard, url, prepare, limits, sleep });
    if (answer.withdrawn) {
      stats.withdrawn++;
      if (answer.withdrawn === "off") return finish(claim, release(claim));
      if (answer.withdrawn === "lease_lost") { stats.fenced++; return false; }
      if (answer.withdrawn === "seat_changed") {
        return finish(claim, drop("seat_changed"), { invalidate: true, generation: changedGeneration });
      }
      return finish(claim, drop(answer.withdrawn));
    }
    if (answer.reason) return finish(claim, retry(claim, answer.reason));
    if (answer.status >= 200 && answer.status <= 299) {
      stats.acknowledged++;
      return finish(claim, { state: "acknowledged", ackStatus: answer.status, finishedAt: now() });
    }
    if (answer.status === 410) { stats.gone++; return finish(claim, { state: "gone", finishedAt: now() }, { suspend: true, generation: sentGeneration }); }
    if (answer.status === 413) { stats.tooLarge++; return finish(claim, { state: "rejected_too_large", finishedAt: now() }); }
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
