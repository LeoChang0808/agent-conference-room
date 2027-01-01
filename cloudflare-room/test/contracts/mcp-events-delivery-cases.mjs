// G2 scenarios: verification, post-commit emission, signed delivery, retries, leases,
// revocation, kill switch, replay and tenant isolation. Run on the memory backend and
// on a real PostgreSQL. The resolver and the HTTPS transport are mocks: nothing is sent.
// Each case takes { backend, transport }: `transport`, when given, is a factory for another transport with the
// mock's test surface ({ post, sent, script }), for example G3's pinned transport over in-memory TLS.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import {
  createCallbackVerifier, createCompletionEmitter, createDeliveryWorker, createDestinationGuard, createReplay, ownerDigest,
} from "../../src/office-mcp-events-delivery.mjs";
import {
  COMPLETION_EVENT, createOfficeMcpEvents, createSecretBox, decodeCursor, encodeCursor, parseSigningSecret, storedCallbackUrl, subscriptionKey,
} from "../../src/office-mcp-events.mjs";

export const TENANT_A = Object.freeze({ tenant: "tenant-company-a", environment: "test", officeId: "office-test-g2", roomId: "room-test-g2" });
export const TENANT_B = Object.freeze({ ...TENANT_A, tenant: "tenant-personal-b" });
export const DELIVERY_LIMITS = Object.freeze({ timeoutMs: 5000, maxResponseBytes: 4096, maxAttempts: 4, baseBackoffMs: 1000,
  maxBackoffMs: 8000, leaseMs: 30000, batchSize: 10 });
const EVENT_LIMITS = Object.freeze({ defaultTtlMs: 3600000, maxTtlMs: 86400000, minTtlMs: 60000, verificationCacheMs: 600000,
  maxSubscriptionsPerOwner: 4, rotationMs: 300000, maxReplayEvents: 5 });
const START = 1_800_000_000_000;
export const SEAT_BINDING = "sb_" + "A".repeat(32);
const principalFor = tenant => Object.freeze({ ...tenant, seat: "dot", scopes: ["office.task:read", "office.inbox:read"], expiresAt: START + 30 * 86400000 });
export const CALLBACK = "https://receiver.example.net/mcp-events/cbG2";
const HOSTS = { "receiver.example.net": [{ address: "203.0.114.10", family: 4 }], "rebind.example.net": [{ address: "8.8.4.4", family: 4 }, { address: "10.0.0.7", family: 4 }],
  "private.example.net": [{ address: "192.168.7.7", family: 4 }], "v6.example.net": [{ address: "2001:4860::1", family: 6 }] };
const newSecret = (size = 32) => "whsec_" + randomBytes(size).toString("base64");

/** Verifies a Standard Webhooks signature header the way a receiver would. */
export function signatureValid(header, secret, id, timestamp, body) {
  const key = parseSigningSecret(secret);
  const expected = "v1," + createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest("base64");
  return header.split(" ").includes(expected);
}

/** A mock HTTPS transport: records every request; `script` answers in order (default 200 echo). */
export function mockTransport() {
  const sent = [];
  const script = [];
  return {
    sent, script,
    async post(request) {
      const entry = { ...request, body: Buffer.from(request.body) };
      sent.push(entry);
      const step = script.shift() ?? "echo";
      if (step === "hang") {
        return new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
      if (typeof step === "function") return step(entry);
      if (step === "lost") throw new Error("connection reset after the receiver got the bytes");
      if (step === "echo") {
        const parsed = JSON.parse(entry.body.toString());
        return { status: 200, body: Buffer.from(parsed.type === "verification" ? JSON.stringify({ challenge: parsed.challenge }) : "{}") };
      }
      return { status: step, body: Buffer.from("{}") };
    },
  };
}

/**
 * `authorityActive(n)` answers the worker's n-th live authority check (true, false, or a promise of either);
 * G1's own checks always find the seat active here (G1's cases test them). `resolveHook(host)` may delay a lookup.
 */
export function harness(backend, { tenant = TENANT_A, transport = mockTransport(), authorityActive = () => true, clock, resolveHook,
  callbackUrlMode } = {}) {
  const urlMode = callbackUrlMode === undefined ? {} : { callbackUrlMode };
  const time = clock ?? { now: START };
  let kill = false;
  const sealKey = randomBytes(32);
  const secretBox = createSecretBox(sealKey);
  const now = () => time.now;
  // Resolves only when the gateway stops waiting, or at once when `time.expire` is set.
  const sleep = (ms, signal) => new Promise(resolve => {
    if (time.expire) return setImmediate(resolve);
    signal?.addEventListener("abort", resolve, { once: true });
  });
  const lookups = [];
  const guard = createDestinationGuard({ resolve: async host => {
    lookups.push(host);
    if (resolveHook) await resolveHook(host, lookups.length);
    if (!HOSTS[host]) throw new Error("NXDOMAIN");
    return HOSTS[host];
  } });
  const dot = principalFor(tenant);
  const live = active => ({ active: active === true, expiresAt: time.now + 20 * 86400000, binding: time.binding ?? SEAT_BINDING });
  // The gateway's per-request recheck of the exact credential that authenticated the call.
  const revalidate = async () => {
    if (time.revoked) throw Object.assign(new Error("E_UNAUTHENTICATED"), { code: "E_UNAUTHENTICATED" });
    return { seat: "dot", scopes: ["office.task:read", "office.inbox:read"], expiresAt: time.now + 25 * 86400000 };
  };
  const verifier = createCallbackVerifier({ transport, guard, limits: { timeoutMs: DELIVERY_LIMITS.timeoutMs, maxResponseBytes: DELIVERY_LIMITS.maxResponseBytes }, now, sleep });
  const killSwitch = () => kill;
  const events = createOfficeMcpEvents({ enabled: true, killSwitch, backend, secretBox, verifier, replay: createReplay({ now }), ...tenant,
    authority: { current: async () => live(true) }, limits: EVENT_LIMITS, now, ...urlMode });
  // Office commits: source -> the commit time the room stored. emit() may run later than the commit.
  const committed = new Map();
  const emitter = createCompletionEmitter({ enabled: true, killSwitch, backend, ...tenant, now,
    confirmCommitted: async ({ taskId, officeEventId }) => {
      const committedAt = committed.get(taskId + "/" + officeEventId);
      return committedAt === undefined ? false : { committedAt };
    } });
  const authorityCalls = [];
  const worker = (extra = {}) => createDeliveryWorker({ enabled: true, killSwitch, backend, secretBox, transport, guard, ...tenant,
    authority: { current: async input => { authorityCalls.push(input); return live(await authorityActive(authorityCalls.length)); } },
    limits: DELIVERY_LIMITS, now, sleep, ...urlMode, ...extra });
  const secret = newSecret();
  const subscribe = (extra = {}) => events.handle({ principal: dot, method: "events/subscribe", revalidate, params: {
    name: COMPLETION_EVENT, arguments: extra.arguments ?? {}, delivery: { mode: "webhook", url: extra.url ?? CALLBACK, secret: extra.secret ?? secret },
    cursor: extra.cursor ?? null } });
  const record = (taskId, officeEventId) => { committed.set(taskId + "/" + officeEventId, new Date(time.now).toISOString()); };
  const commit = (taskId, officeEventId) => { record(taskId, officeEventId); return emitter.emit({ taskId, officeEventId }); };
  return {
    time, transport, guard, verifier, events, emitter, worker, secret, subscribe, commit, record, committed, authorityCalls, sealKey, secretBox, dot,
    lookups, unsubscribe: (extra = {}) => events.handle({ principal: dot, method: "events/unsubscribe", revalidate,
      params: { name: COMPLETION_EVENT, arguments: extra.arguments ?? {}, delivery: { url: extra.url ?? CALLBACK } } }),
    setKill: value => { kill = value; },
    get: key => backend.transaction(tx => tx.get(key)),
    put: (key, value) => backend.transaction(tx => tx.put(key, value)),
    list: prefix => backend.transaction(tx => tx.list(prefix, 1000)),
    deliveries: () => backend.transaction(tx => tx.list("dlv:" + ownerDigest(events.owner) + ":", 1000)).then(rows => rows.map(r => r.value)),
  };
}
const posts = (transport, kind) => transport.sent.filter(entry => JSON.parse(entry.body.toString()).type === (kind === "verify" ? "verification" : undefined));

/** A promise the test resolves by hand, plus a way to wait until code reaches it. */
function gate() {
  let open, reached;
  const arrived = new Promise(resolve => { reached = resolve; });
  const released = new Promise(resolve => { open = resolve; });
  return { wait: () => { reached(); return released; }, arrived, open };
}

/** What a careful receiver does: signature over the exact bytes, a fresh timestamp, one use per webhook-id. */
export function receive({ headers, body }, { secret, nowSec, toleranceSec = 300, seen, subscriptionId }) {
  const id = headers["webhook-id"];
  const timestamp = Number(headers["webhook-timestamp"]);
  if (!signatureValid(headers["webhook-signature"] ?? "", secret, id, headers["webhook-timestamp"], body)) return "bad_signature";
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSec - timestamp) > toleranceSec) return "stale_timestamp";
  if (headers["x-mcp-subscription-id"] !== subscriptionId) return "wrong_subscription";
  const envelope = JSON.parse(body.toString());
  if (envelope.eventId !== id) return "id_mismatch";
  if (seen.has(id)) return "duplicate";
  seen.add(id);
  return "accepted_receipt";
}

export const CASES = [
  ["the destination guard resolves at connection time and pins only public answers", async ({ transport } = {}) => {
    const h = harness({ transaction: async () => null }, { transport: transport?.() });
    assert.deepEqual(await h.guard.check(CALLBACK), { ok: true, address: "203.0.114.10", family: 4, port: 443,
      servername: "receiver.example.net", host: "receiver.example.net", path: "/mcp-events/cbG2" });
    assert.equal((await h.guard.check("https://v6.example.net/x")).family, 6);
    assert.deepEqual(await h.guard.check("https://rebind.example.net/x"), { ok: false, reason: "blocked_address" });
    assert.deepEqual(await h.guard.check("https://private.example.net/x"), { ok: false, reason: "blocked_address" });
    assert.deepEqual(await h.guard.check("https://missing.example.net/x"), { ok: false, reason: "unreachable" });
    for (const bad of ["http://receiver.example.net/", "https://8.8.8.8/", "https://receiver.example.net:444/", "https://u@receiver.example.net/"]) {
      assert.equal((await h.guard.check(bad)).reason, "blocked_address", bad);
    }
  }],
  ["the verifier sends a signed one-use challenge and needs an exact echo", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    const secret = newSecret();
    assert.deepEqual(await h.verifier.verify({ subscriptionId: "sub_x", url: CALLBACK, secret }), { ok: true });
    assert.deepEqual(await h.verifier.verify({ subscriptionId: "sub_x", url: CALLBACK, secret }), { ok: true });
    const [first, second] = h.transport.sent;
    const bodies = [first, second].map(entry => JSON.parse(entry.body.toString()));
    assert.equal(bodies[0].type, "verification");
    assert.notEqual(bodies[0].challenge, bodies[1].challenge, "each challenge is used once");
    assert.equal(first.address, "203.0.114.10");
    assert.equal(first.servername, "receiver.example.net");
    assert.equal(first.headers["x-mcp-subscription-id"], "sub_x");
    assert.ok(signatureValid(first.headers["webhook-signature"], secret, first.headers["webhook-id"], first.headers["webhook-timestamp"], first.body));
    const cases = [
      [() => ({ status: 200, body: Buffer.from(JSON.stringify({ challenge: "wrong" })) }), "challenge_failed"],
      [() => ({ status: 200, body: Buffer.from("not json") }), "challenge_failed"],
      [e => ({ status: 500, body: Buffer.from(JSON.stringify({ challenge: JSON.parse(e.body).challenge })) }), "http_status"],
      [302, "redirect"],
      [() => ({ status: 200, body: Buffer.alloc(DELIVERY_LIMITS.maxResponseBytes + 1) }), "response_too_large"],
      ["lost", "unreachable"],
    ];
    for (const [step, reason] of cases) {
      h.transport.script.push(step);
      assert.deepEqual(await h.verifier.verify({ subscriptionId: "sub_x", url: CALLBACK, secret }), { ok: false, reason });
    }
    h.transport.script.push("hang");
    h.time.expire = true;
    assert.deepEqual(await h.verifier.verify({ subscriptionId: "sub_x", url: CALLBACK, secret }), { ok: false, reason: "timeout" });
    h.time.expire = false;
    const sentBefore = h.transport.sent.length;
    assert.deepEqual(await h.verifier.verify({ subscriptionId: "sub_x", url: "https://rebind.example.net/x", secret }), { ok: false, reason: "blocked_address" });
    assert.equal(h.transport.sent.length, sentBefore, "nothing is sent to a refused address");
  }],
  ["a committed completion is delivered once, signed, and counts only as a receipt", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    const sub = (await h.subscribe()).result;
    assert.equal(posts(h.transport, "verify").length, 1);
    const first = await h.commit("task-g1", "evt-office-1");
    assert.equal(first.emitted, true);
    assert.match(first.eventId, /^evt_[A-Za-z0-9_-]{22}$/);
    assert.equal(first.matched, 1);
    assert.equal(first.timestamp, new Date(h.time.now).toISOString());
    const worker = h.worker();
    assert.deepEqual(await worker.runOnce(), { claimed: 1, written: 1 });
    const [sent] = posts(h.transport);
    const envelope = JSON.parse(sent.body.toString());
    assert.deepEqual(Object.keys(envelope), ["eventId", "name", "timestamp", "data", "cursor"]);
    assert.equal(envelope.eventId, first.eventId);
    assert.equal(envelope.timestamp, first.timestamp);
    assert.deepEqual(envelope.data, { taskId: "task-g1", officeEventId: "evt-office-1" });
    assert.equal(decodeCursor(envelope.cursor).seq, 1);
    assert.equal(decodeCursor(envelope.cursor).epoch, decodeCursor(sub.cursor).epoch);
    assert.equal(sent.headers["webhook-id"], first.eventId);
    assert.equal(sent.headers["x-mcp-subscription-id"], sub.id);
    assert.equal(sent.headers["content-type"], "application/json");
    assert.ok(signatureValid(sent.headers["webhook-signature"], h.secret, first.eventId, sent.headers["webhook-timestamp"], sent.body));
    const [delivery] = await h.deliveries();
    assert.equal(delivery.state, "acknowledged");
    assert.ok(!("accepted" in delivery) && !("started" in delivery) && !("woken" in delivery), "a 2xx is never acceptance or a wake");
    assert.equal((await h.get(subscriptionKey(sub.id))).ackSeq, 1);
    assert.deepEqual(await worker.runOnce(), { claimed: 0, written: 0 });
    assert.equal(posts(h.transport).length, 1);
    assert.deepEqual(h.authorityCalls, [{ owner: h.events.owner }, { owner: h.events.owner }], "once before the lookup, once just before the POST");
  }],
  ["only committed completions emit; duplicates keep the same event; unmatched events queue nothing", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    await h.subscribe({ arguments: { taskId: "task-only" } });
    assert.deepEqual(await h.emitter.emit({ taskId: "task-only", officeEventId: "evt-office-x" }), { emitted: false, reason: "not_committed" });
    assert.deepEqual(await h.emitter.emit({ taskId: "../x", officeEventId: "y" }), { emitted: false, reason: "invalid" });
    const one = await h.commit("task-only", "evt-office-1");
    const again = await h.emitter.emit({ taskId: "task-only", officeEventId: "evt-office-1" });
    assert.deepEqual(again, { emitted: false, duplicate: true, eventId: one.eventId });
    const other = await h.commit("task-other", "evt-office-2");
    assert.equal(other.matched, 0, "a completion outside the filter queues nothing");
    assert.equal((await h.deliveries()).length, 1);
    const stored = await h.get("evt:" + one.eventId);
    h.time.now += 60000;
    await h.emitter.emit({ taskId: "task-only", officeEventId: "evt-office-1" });
    assert.deepEqual(await h.get("evt:" + one.eventId), stored, "the event is immutable");
    assert.deepEqual(h.emitter.stats(), { emitted: 1, duplicate: 2, unmatched: 1, refused: 2 });
    h.setKill(true);
    assert.deepEqual(await h.commit("task-only", "evt-office-3"), { emitted: false, reason: "off" });
  }],
  ["failures retry with the same event id and a new timestamp and signature; a lost ACK is sent again", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    await h.subscribe();
    const { eventId } = await h.commit("task-r1", "evt-office-r1");
    const worker = h.worker();
    h.transport.script.push(503);
    await worker.runOnce();
    let [delivery] = await h.deliveries();
    assert.equal(delivery.state, "pending");
    assert.equal(delivery.nextAt, h.time.now + 1000);
    assert.equal(delivery.lastReason, "http_503");
    assert.deepEqual(await worker.runOnce(), { claimed: 0, written: 0 }, "not before the backoff");
    h.time.now += 1000;
    h.transport.script.push("lost");
    await worker.runOnce();
    [delivery] = await h.deliveries();
    assert.equal(delivery.nextAt, h.time.now + 2000, "exponential backoff");
    h.time.now += 2000;
    await worker.runOnce();
    [delivery] = await h.deliveries();
    assert.equal(delivery.state, "acknowledged");
    assert.equal(delivery.attempts, 3);
    const sent = posts(h.transport);
    assert.equal(sent.length, 3);
    assert.ok(sent.every(entry => entry.headers["webhook-id"] === eventId));
    assert.equal(new Set(sent.map(entry => entry.headers["webhook-timestamp"])).size, 3);
    assert.equal(new Set(sent.map(entry => entry.headers["webhook-signature"])).size, 3);
    assert.equal(new Set(sent.map(entry => entry.body.toString())).size, 1, "the exact same body every time");
    for (const entry of sent) assert.ok(signatureValid(entry.headers["webhook-signature"], h.secret, eventId, entry.headers["webhook-timestamp"], entry.body));
  }],
  ["410 suspends the subscription, 413 stops that event, and bounded attempts end as dead", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    const sub = (await h.subscribe()).result;
    const worker = h.worker();
    await h.commit("task-s1", "evt-office-1");
    h.transport.script.push(413);
    await worker.runOnce();
    assert.equal((await h.deliveries())[0].state, "rejected_too_large");
    assert.equal((await h.get(subscriptionKey(sub.id))).state, "active");
    await h.commit("task-s1", "evt-office-2");
    h.transport.script.push(410);
    await worker.runOnce();
    assert.equal((await h.get(subscriptionKey(sub.id))).state, "suspended");
    assert.equal((await h.commit("task-s1", "evt-office-3")).matched, 0, "a suspended subscription gets nothing new");
    h.time.now += 1000;
    assert.equal((await h.subscribe()).result.id, sub.id);
    assert.equal((await h.get(subscriptionKey(sub.id))).state, "active", "a refresh reactivates it");
    await h.commit("task-s1", "evt-office-4");
    for (let i = 0; i < DELIVERY_LIMITS.maxAttempts; i++) {
      h.transport.script.push(i % 2 ? 429 : 404);
      await worker.runOnce();
      h.time.now += DELIVERY_LIMITS.maxBackoffMs;
    }
    const last = (await h.deliveries()).find(d => d.seq === 4);
    assert.equal(last.state, "dead");
    assert.equal(last.attempts, DELIVERY_LIMITS.maxAttempts);
    await worker.runOnce();
    assert.equal(posts(h.transport).length, 2 + DELIVERY_LIMITS.maxAttempts);
  }],
  ["revocation, expiry, unsubscribe and the kill switch are rechecked at delivery", async ({ backend, transport }) => {
    let active = false;
    const h = harness(backend(), { transport: transport?.(),  authorityActive: () => active });
    await h.subscribe();
    await h.commit("task-k1", "evt-office-1");
    await h.worker().runOnce();
    assert.equal((await h.deliveries())[0].lastReason, "revoked");
    active = true;
    await h.commit("task-k1", "evt-office-2");
    h.setKill(true);
    assert.deepEqual(await h.worker().runOnce(), { claimed: 0, off: true });
    h.setKill(false);
    const killing = harness(backend(), { transport: transport?.(),  tenant: TENANT_B, authorityActive: () => { killing.setKill(true); return true; } });
    await killing.subscribe();
    await killing.commit("task-k2", "evt-office-9");
    await killing.worker().runOnce();
    const [held] = await killing.deliveries();
    assert.equal(held.state, "pending");
    assert.equal(held.attempts, 0, "a kill switch mid-claim gives the attempt back");
    assert.equal(posts(killing.transport).length, 0);
    await h.unsubscribe();
    await h.worker().runOnce();
    assert.equal((await h.deliveries()).find(d => d.seq === 2).lastReason, "unsubscribed");
    await h.subscribe();
    await h.commit("task-k1", "evt-office-3");
    h.time.now += 3600000;
    await h.worker().runOnce();
    assert.equal((await h.deliveries()).find(d => d.seq === 3).lastReason, "expired");
    assert.equal(posts(h.transport).length, 0, "nothing was delivered");
  }],
  ["a stale lease cannot write over the worker that took the delivery over", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    await h.subscribe();
    await h.commit("task-l1", "evt-office-1");
    let release;
    h.transport.script.push(() => new Promise(resolve => { release = resolve; }));
    const slow = h.worker().runOnce();
    while (!release) await new Promise(resolve => setImmediate(resolve));
    h.time.now += DELIVERY_LIMITS.leaseMs;
    const fast = h.worker();
    assert.deepEqual(await fast.runOnce(), { claimed: 1, written: 1 });
    release({ status: 500, body: Buffer.from("{}") });
    assert.deepEqual(await slow, { claimed: 1, written: 0 });
    const [delivery] = await h.deliveries();
    assert.equal(delivery.state, "acknowledged");
    assert.equal(delivery.attempts, 2);
    const sent = posts(h.transport);
    assert.equal(sent[0].headers["webhook-id"], sent[1].headers["webhook-id"], "the receiver can drop the duplicate by webhook-id");
  }],
  ["during a secret rotation each delivery is signed with both keys", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    await h.subscribe();
    const next = newSecret(40);
    await h.subscribe({ secret: next });
    const { eventId } = await h.commit("task-rot", "evt-office-1");
    await h.worker().runOnce();
    const [sent] = posts(h.transport);
    const header = sent.headers["webhook-signature"];
    assert.equal(header.split(" ").length, 2);
    assert.ok(signatureValid(header, next, eventId, sent.headers["webhook-timestamp"], sent.body));
    assert.ok(signatureValid(header, h.secret, eventId, sent.headers["webhook-timestamp"], sent.body));
    h.time.now += 300000;
    await h.commit("task-rot", "evt-office-2");
    await h.worker().runOnce();
    assert.equal(posts(h.transport)[1].headers["webhook-signature"].split(" ").length, 1, "the old key ends with the rotation");
  }],
  ["a refresh with a cursor replays undelivered events once, or reports truncation", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    await h.subscribe({ arguments: { taskId: "task-other" } });
    for (const n of [1, 2, 3]) await h.commit("task-p" + n, "evt-office-" + n);
    const late = (await h.subscribe()).result;
    assert.equal(decodeCursor(late.cursor).seq, 3);
    const epoch = decodeCursor(late.cursor).epoch;
    assert.equal((await h.deliveries()).length, 0, "a new subscription starts at the head");
    const replayed = (await h.subscribe({ cursor: encodeCursor(epoch, 1) })).result;
    assert.equal(replayed.truncated, false);
    assert.equal(decodeCursor(replayed.cursor).seq, 1);
    assert.deepEqual((await h.deliveries()).map(d => d.seq).sort(), [2, 3]);
    await h.subscribe({ cursor: encodeCursor(epoch, 0) });
    assert.deepEqual((await h.deliveries()).map(d => d.seq).sort(), [1, 2, 3], "no duplicate deliveries");
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 3);
    assert.equal((await h.get(subscriptionKey(late.id))).ackSeq, 3);
    await h.subscribe({ cursor: encodeCursor(epoch, 0) });
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 3, "a replay never resends an acknowledged event");
    for (const n of [4, 5, 6, 7, 8, 9]) await h.commit("task-p" + n, "evt-office-" + n);
    const truncated = (await h.subscribe({ cursor: encodeCursor(epoch, 3) })).result;
    assert.equal(truncated.truncated, true);
    assert.equal(decodeCursor(truncated.cursor).seq, 9);
  }],
  ["the envelope cursor never passes an event still awaiting delivery: out-of-order retry, refresh and restart", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    const { id } = (await h.subscribe()).result;
    const { epoch } = await h.get(subscriptionKey(id));
    await h.commit("task-f1", "evt-office-f1");
    await h.commit("task-f2", "evt-office-f2");
    // seq 1 fails (503) and waits for its retry; seq 2 is accepted, in whichever order the worker claims them.
    const by = entry => JSON.parse(entry.body.toString());
    const answer = entry => by(entry).data.taskId === "task-f1" ? { status: 503, body: Buffer.from("{}") } : { status: 200, body: Buffer.from("{}") };
    h.transport.script.push(answer, answer);
    await h.worker().runOnce();
    const cursorOf = taskId => decodeCursor(by(posts(h.transport).filter(entry => by(entry).data.taskId === taskId).at(-1)).cursor);
    assert.deepEqual(cursorOf("task-f2"), { epoch, seq: 0 }, "seq 2's cursor stays behind the pending seq 1");
    assert.equal((await h.get(subscriptionKey(id))).ackSeq, 0);
    // ChatGPT refreshes with the last cursor it saw: nothing is skipped, and seq 1 is still queued once.
    const refreshed = (await h.subscribe({ cursor: encodeCursor(epoch, cursorOf("task-f2").seq) })).result;
    assert.equal(decodeCursor(refreshed.cursor).seq, 0);
    assert.deepEqual((await h.deliveries()).map(d => [d.seq, d.state]).sort(), [[1, "pending"], [2, "acknowledged"]]);
    // A restart is a new worker on the same records: seq 1 is delivered, then the frontier reaches seq 2.
    h.time.now += 1000;
    await h.worker().runOnce();
    assert.deepEqual(cursorOf("task-f1"), { epoch, seq: 1 }, "capped at its own seq");
    assert.equal((await h.get(subscriptionKey(id))).ackSeq, 2);
    const caughtUp = (await h.subscribe({ cursor: encodeCursor(epoch, 1) })).result;
    assert.equal(decodeCursor(caughtUp.cursor).seq, 1);
    await h.worker().runOnce();
    assert.equal(posts(h.transport).filter(entry => by(entry).data.taskId === "task-f2").length, 1, "an acknowledged event is never resent");
  }],
  ["a concurrent earlier send holds the frontier: seq 2 accepted while seq 1 is in flight, then retried", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    const { id } = (await h.subscribe()).result;
    await h.commit("task-c1", "evt-office-c1");
    const inFlight = gate();
    h.transport.script.push(async () => { await inFlight.wait(); return { status: 503, body: Buffer.from("{}") }; });
    const first = h.worker().runOnce({ limit: 1 });
    await inFlight.arrived;
    await h.commit("task-c2", "evt-office-c2");
    await h.worker().runOnce();
    const by = entry => JSON.parse(entry.body.toString());
    const second = posts(h.transport).find(entry => by(entry).data.taskId === "task-c2");
    assert.equal(decodeCursor(by(second).cursor).seq, 0, "seq 1 is leased, so seq 2's cursor stays at 0");
    assert.equal((await h.get(subscriptionKey(id))).ackSeq, 0);
    inFlight.open();
    await first;
    assert.equal((await h.get(subscriptionKey(id))).ackSeq, 0, "seq 1 failed and waits: the frontier doesn't move");
    h.time.now += 1000;
    await h.worker().runOnce();
    assert.equal((await h.get(subscriptionKey(id))).ackSeq, 2);
  }],
  ["a bounded frontier scan that stops early keeps the committed frontier", async ({ backend, transport }) => {
    const inner = backend();
    let wide = false;
    // While `wide` is set, every page of this subscription's deliveries looks full of other settled rows, as if the
    // epoch held more deliveries than the scan's bound; real rows are hidden from the scan, not from claiming.
    const page = (prefix, after) => Array.from({ length: 1000 }, (_, i) => {
      const n = (after && after.startsWith(prefix + "~") ? Number(after.slice(prefix.length + 1)) + 1 : 0) + i;
      return { key: prefix + "~" + String(n).padStart(8, "0"), value: { state: "acknowledged", seq: 999999 } };
    });
    const backendView = { transaction: work => inner.transaction(tx => work(!wide ? tx : Object.freeze({ ...tx,
      list: async (prefix, limit, after) => prefix.startsWith("dlv:") && /:[0-9]{10}:$/.test(prefix) && limit === 1000 ? page(prefix, after) : tx.list(prefix, limit, after) }))) };
    const h = harness(backendView, { transport: transport?.() });
    const { id } = (await h.subscribe()).result;
    await h.commit("task-b1", "evt-office-b1");
    await h.commit("task-b2", "evt-office-b2");
    const by = entry => JSON.parse(entry.body.toString());
    const answer = entry => by(entry).data.taskId === "task-b1" ? { status: 503, body: Buffer.from("{}") } : { status: 200, body: Buffer.from("{}") };
    h.transport.script.push(answer, answer);
    wide = true;
    await h.worker().runOnce();
    wide = false;
    const second = posts(h.transport).find(entry => by(entry).data.taskId === "task-b2");
    assert.equal(decodeCursor(by(second).cursor).seq, 0, "the committed frontier, not one from a partial view");
    assert.equal((await h.get(subscriptionKey(id))).ackSeq, 0, "an incomplete scan never moves the frontier");
  }],
  ["tenants never share subscriptions, events, deliveries, secrets or workers", async ({ backend, transport }) => {
    const shared = backend();
    const clock = { now: 1_800_000_000_000 };
    const a = harness(shared, { transport: transport?.(),  clock });
    const b = harness(shared, { transport: transport?.(),  tenant: TENANT_B, clock });
    const subA = (await a.subscribe()).result;
    const subB = (await b.subscribe()).result;
    assert.notEqual(subA.id, subB.id);
    const fromA = await a.commit("task-t1", "evt-office-1");
    assert.equal(fromA.matched, 1);
    assert.equal((await b.deliveries()).length, 0, "a company event never reaches the personal account");
    assert.deepEqual(await b.worker().runOnce(), { claimed: 0, written: 0 });
    const fromB = await b.commit("task-t1", "evt-office-1");
    assert.notEqual(fromB.eventId, fromA.eventId, "the same source in another tenant is its own event");
    await a.worker().runOnce();
    await b.worker().runOnce();
    assert.deepEqual(posts(a.transport).map(e => e.headers["x-mcp-subscription-id"]), [subA.id]);
    assert.deepEqual(posts(b.transport).map(e => e.headers["x-mcp-subscription-id"]), [subB.id]);
    assert.ok(signatureValid(posts(b.transport)[0].headers["webhook-signature"], b.secret, fromB.eventId,
      posts(b.transport)[0].headers["webhook-timestamp"], posts(b.transport)[0].body));
    assert.ok(!signatureValid(posts(b.transport)[0].headers["webhook-signature"], a.secret, fromB.eventId,
      posts(b.transport)[0].headers["webhook-timestamp"], posts(b.transport)[0].body));
    // A delivery planted under B's prefix that points at A's subscription and event is dropped, not sent.
    const oidB = ownerDigest(b.events.owner);
    const epochA = (await a.get(subscriptionKey(subA.id))).epoch;
    const planted = `dlv:${oidB}:${subA.id}:${String(epochA).padStart(10, "0")}:${fromA.eventId}`;
    await b.put(planted, { state: "pending", owner: b.events.owner, subscriptionId: subA.id, epoch: epochA,
      eventId: fromA.eventId, seq: 1, attempts: 0, nextAt: clock.now, createdAt: clock.now });
    await b.worker().runOnce();
    assert.equal(posts(b.transport).length, 1);
    assert.equal((await b.get(planted)).lastReason, "owner_mismatch");
    // B's secret box cannot open A's sealed secret.
    const recordA = await a.get(subscriptionKey(subA.id));
    assert.throws(() => b.secretBox.open(recordA.secrets[0].sealed, subA.id));
  }],

  ["a change during the DNS lookup stops the send", async ({ backend, transport }) => {
    const mutations = {
      unsubscribe: h => h.unsubscribe(),
      resubscribe: async h => { await h.unsubscribe(); await h.subscribe(); },
      revoke: (h, flags) => { flags.active = false; },
      kill: h => h.setKill(true),
      expiry: h => { h.time.now += 3600000; },
      suspend: async (h, _f, id) => h.put(subscriptionKey(id), { ...(await h.get(subscriptionKey(id))), state: "suspended" }),
    };
    const expected = { unsubscribe: "unsubscribed", resubscribe: "stale_epoch", revoke: "revoked", kill: "off", expiry: "expired", suspend: "suspended" };
    for (const [name, mutate] of Object.entries(mutations)) {
      const flags = { active: true };
      let hold = null;
      const h = harness(backend(), { transport: transport?.(),  tenant: name === "kill" ? TENANT_B : TENANT_A, authorityActive: () => flags.active,
        resolveHook: () => hold?.wait() });
      // A shared PostgreSQL keeps records between iterations: start each one empty.
      await backend().transaction(async tx => {
        for (const prefix of ["sub:", "own:", "vfy:", "gen:", "seq:", "evt:", "eix:", "src:", "dlv:"]) {
          for (const { key } of await tx.list(prefix, 1000)) await tx.delete(key);
        }
      });
      const sub = (await h.subscribe()).result;
      await h.commit("task-d1", "evt-office-" + name);
      hold = gate();
      const run = h.worker().runOnce();
      await hold.arrived;
      const armed = hold;
      hold = null; // Only the worker's lookup waits; a resubscribe's verification goes through.
      await mutate(h, flags, sub.id);
      armed.open();
      await run;
      assert.equal(posts(h.transport).length, 0, name + ": nothing is sent");
      const delivery = (await h.deliveries()).find(d => d.seq === 1);
      if (name === "kill") {
        assert.equal(delivery.state, "pending", "kill: the attempt is given back");
        assert.equal(delivery.attempts, 0);
      } else {
        assert.equal(delivery.state, "dropped", name);
        assert.equal(delivery.lastReason, expected[name], name);
      }
    }
  }],
  ["a rotation during the DNS lookup signs with the secret that is current at the send", async ({ backend, transport }) => {
    let hold = null;
    const h = harness(backend(), { transport: transport?.(),  resolveHook: () => hold?.wait() });
    await h.subscribe();
    const { eventId } = await h.commit("task-rot2", "evt-office-1");
    hold = gate();
    const run = h.worker().runOnce();
    await hold.arrived;
    const armed = hold;
    hold = null;
    const next = newSecret(48);
    await h.subscribe({ secret: next });
    armed.open();
    await run;
    const [sent] = posts(h.transport);
    assert.ok(signatureValid(sent.headers["webhook-signature"], next, eventId, sent.headers["webhook-timestamp"], sent.body), "signed with the new key");
    assert.equal(sent.headers["webhook-signature"].split(" ").length, 2, "and with the old key during the rotation window");
  }],
  ["a delayed authority answer is followed by a fresh read of the subscription", async ({ backend, transport }) => {
    const slow = gate();
    const h = harness(backend(), { transport: transport?.(),  authorityActive: n => (n === 2 ? slow.wait().then(() => true) : true) });
    await h.subscribe();
    await h.commit("task-a1", "evt-office-1");
    const run = h.worker().runOnce();
    await slow.arrived;
    await h.unsubscribe();
    slow.open();
    await run;
    assert.equal(posts(h.transport).length, 0);
    assert.equal((await h.deliveries())[0].lastReason, "unsubscribed");
  }],
  ["after the pre-send check the request is in flight: one POST, and it never touches a newer generation", async ({ backend, transport }) => {
    let release;
    const flags = { active: true };
    const h = harness(backend(), { transport: transport?.(),  authorityActive: () => flags.active });
    const sub = (await h.subscribe()).result;
    await h.commit("task-f1", "evt-office-1");
    h.transport.script.push(() => new Promise(resolve => { release = resolve; }));
    const run = h.worker().runOnce();
    while (!release) await new Promise(resolve => setImmediate(resolve));
    flags.active = false; // Revoked while the request is already out.
    const generationBefore = (await h.get(subscriptionKey(sub.id))).generation;
    flags.active = true;
    await h.subscribe(); // A refresh: same epoch, newer generation.
    flags.active = false;
    release({ status: 410, body: Buffer.from("{}") });
    await run;
    assert.equal(posts(h.transport).length, 1, "exactly one request was in flight");
    const record = await h.get(subscriptionKey(sub.id));
    assert.equal(record.generation, generationBefore + 1);
    assert.equal(record.state, "active", "a stale 410 never suspends the refreshed generation");
    assert.equal((await h.deliveries())[0].state, "gone");
    await h.commit("task-f1", "evt-office-2");
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 1, "nothing new after the revocation");
    assert.equal((await h.deliveries()).find(d => d.seq === 2).lastReason, "revoked");
  }],
  ["a delivery queued before a resubscribe is never sent after it", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    const first = (await h.subscribe()).result;
    await h.commit("task-e1", "evt-office-1");
    await h.unsubscribe();
    const second = (await h.subscribe()).result;
    assert.equal(second.id, first.id);
    assert.notEqual(decodeCursor(second.cursor).epoch, decodeCursor(first.cursor).epoch);
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 0);
    assert.equal((await h.deliveries())[0].lastReason, "stale_epoch");
    const stale = (await h.subscribe({ cursor: first.cursor })).result;
    assert.equal(stale.truncated, true);
    assert.equal((await h.deliveries()).length, 1, "an old cursor queues nothing");
    await h.commit("task-e1", "evt-office-2");
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 1, "the new epoch gets new events");
  }],
  ["receiver guards: signature, timestamp, replay, subscription and tenant crossover", async ({ backend, transport }) => {
    const shared = backend();
    const clock = { now: START };
    const a = harness(shared, { transport: transport?.(),  clock });
    const b = harness(shared, { transport: transport?.(),  tenant: TENANT_B, clock });
    const subA = (await a.subscribe()).result;
    const subB = (await b.subscribe()).result;
    const { eventId } = await a.commit("task-g1", "evt-office-1");
    a.transport.script.push(503);
    await a.worker().runOnce();
    clock.now += 61000;
    await a.worker().runOnce();
    const [first, retried] = posts(a.transport);
    const seen = new Set();
    const at = entry => Number(entry.headers["webhook-timestamp"]);
    assert.equal(at(first), Math.floor(START / 1000));
    assert.equal(at(retried), Math.floor((START + 61000) / 1000), "each attempt carries its own send time");
    const options = { secret: a.secret, nowSec: at(retried), seen, subscriptionId: subA.id };
    assert.equal(receive(retried, options), "accepted_receipt");
    assert.equal(receive(first, { ...options, nowSec: at(first) }), "duplicate", "a replay of the same event is dropped by webhook-id");
    assert.equal(receive(retried, { ...options, seen: new Set(), nowSec: at(retried) + 301 }), "stale_timestamp");
    const tampered = { headers: retried.headers, body: Buffer.from(retried.body.toString().replace("task-g1", "task-g2")) };
    assert.equal(receive(tampered, { ...options, seen: new Set() }), "bad_signature");
    const moved = { headers: { ...retried.headers, "webhook-timestamp": String(at(retried) + 1) }, body: retried.body };
    assert.equal(receive(moved, { ...options, seen: new Set() }), "bad_signature");
    const renamed = { headers: { ...retried.headers, "webhook-id": "evt_other" }, body: retried.body };
    assert.equal(receive(renamed, { ...options, seen: new Set() }), "bad_signature");
    // Tenant crossover: A's request is not valid for B's receiver, with B's secret or B's subscription.
    assert.equal(receive(retried, { secret: b.secret, nowSec: at(retried), seen: new Set(), subscriptionId: subB.id }), "bad_signature");
    assert.equal(receive(retried, { ...options, seen: new Set(), subscriptionId: subB.id }), "wrong_subscription");
    assert.equal(posts(b.transport).length, 0);
    assert.equal(JSON.parse(retried.body).eventId, eventId);
  }],
  ["non-matching events send nothing, and nothing here starts a Dot run", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    await h.subscribe({ arguments: { taskId: "task-mine" } });
    assert.equal((await h.commit("task-other", "evt-office-1")).matched, 0);
    assert.equal((await h.emitter.emit({ taskId: "task-mine", officeEventId: "evt-office-uncommitted" })).reason, "not_committed");
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 0);
    await h.commit("task-mine", "evt-office-2");
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 1);
    // Every record is an events record: no inbox receipt, acceptance, task start or Dot run is written anywhere.
    const prefixes = new Set();
    for (const prefix of ["sub:", "own:", "vfy:", "gen:", "seq:", "evt:", "eix:", "src:", "dlv:"]) {
      for (const row of await h.list(prefix)) prefixes.add(prefix);
    }
    const all = await Promise.all(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u",
      "v", "w", "x", "y", "z"].map(letter => h.list(letter)));
    const keys = all.flat().map(row => row.key);
    assert.ok(keys.every(key => /^(sub|own|vfy|gen|seq|evt|eix|src|dlv):/.test(key)), keys.find(key => !/^(sub|own|vfy|gen|seq|evt|eix|src|dlv):/.test(key)));
    const deliveries = await h.deliveries();
    assert.ok(deliveries.every(d => ["acknowledged"].includes(d.state) && !("started" in d) && !("accepted" in d) && !("woken" in d)));
    assert.equal(prefixes.size, 9);
  }],
  ["a worker whose lease ran out during the DNS lookup sends nothing", async ({ backend, transport }) => {
    let hold = null;
    const h = harness(backend(), { transport: transport?.(),  resolveHook: () => hold?.wait() });
    await h.subscribe();
    await h.commit("task-lease", "evt-office-1");
    hold = gate();
    const slow = h.worker().runOnce();
    await hold.arrived;
    const armed = hold;
    hold = null;
    h.time.now += DELIVERY_LIMITS.leaseMs;
    assert.deepEqual(await h.worker().runOnce(), { claimed: 1, written: 1 });
    armed.open();
    assert.deepEqual(await slow, { claimed: 1, written: 0 });
    assert.equal(posts(h.transport).length, 1, "only the worker holding the lease sends");
    assert.equal((await h.deliveries())[0].state, "acknowledged");
  }],
  ["a reissued Dot credential ends the old subscription; a refresh under the new binding starts a new epoch", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    const first = (await h.subscribe()).result;
    await h.commit("task-b1", "evt-office-1");
    h.time.binding = "sb_" + "B".repeat(32); // The operator reissued Dot's credential.
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 0);
    assert.equal((await h.deliveries())[0].lastReason, "seat_changed");
    assert.equal((await h.get(subscriptionKey(first.id))).state, "invalidated");
    assert.equal((await h.commit("task-b1", "evt-office-2")).matched, 0, "an invalidated subscription gets nothing new");
    const renewed = (await h.subscribe()).result;
    assert.notEqual(decodeCursor(renewed.cursor).epoch, decodeCursor(first.cursor).epoch);
    await h.commit("task-b1", "evt-office-3");
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 1);
    assert.equal(JSON.parse(posts(h.transport)[0].body).data.officeEventId, "evt-office-3");
  }],
  ["a reissue during the DNS lookup stops the send and invalidates the subscription", async ({ backend, transport }) => {
    let hold = null;
    const h = harness(backend(), { transport: transport?.(), resolveHook: () => hold?.wait() });
    const sub = (await h.subscribe()).result;
    await h.commit("task-b2", "evt-office-1");
    hold = gate();
    const run = h.worker().runOnce();
    await hold.arrived;
    const armed = hold;
    hold = null;
    h.time.binding = "sb_" + "C".repeat(32);
    armed.open();
    await run;
    assert.equal(posts(h.transport).length, 0);
    assert.equal((await h.deliveries())[0].lastReason, "seat_changed");
    assert.equal((await h.get(subscriptionKey(sub.id))).state, "invalidated");
  }],
  ["the event timestamp is the commit time, however late the emit or the delivery", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.() });
    await h.subscribe();
    const committedAt = new Date(h.time.now).toISOString();
    h.record("task-ts", "evt-office-1");
    h.time.now += 3 * 3600000; // Emitted three hours after the commit, as a sweep after a restart would.
    await h.subscribe(); // ChatGPT refreshed its subscription in the meantime.
    const emitted = await h.emitter.emit({ taskId: "task-ts", officeEventId: "evt-office-1" });
    assert.equal(emitted.timestamp, committedAt);
    h.time.now += 60000;
    await h.worker().runOnce();
    const [sent] = posts(h.transport);
    assert.equal(JSON.parse(sent.body).timestamp, committedAt, "the envelope carries the occurrence time");
    assert.equal(sent.headers["webhook-timestamp"], String(Math.floor(h.time.now / 1000)), "the header carries the send time");
    for (const bad of [true, { committedAt: "2030-01-01" }, { committedAt: "2030-01-01T00:00:00+01:00" }, { committedAt: 5 }, {}]) {
      const other = harness(backend(), { transport: transport?.() });
      const emitter = (await import("../../src/office-mcp-events-delivery.mjs")).createCompletionEmitter({ enabled: true,
        killSwitch: () => false, backend: { transaction: async () => { throw new Error("never reached"); } }, ...TENANT_A,
        now: () => other.time.now, confirmCommitted: async () => bad });
      assert.deepEqual(await emitter.emit({ taskId: "task-ts", officeEventId: "evt-x" }), { emitted: false, reason: "not_committed" }, JSON.stringify(bad));
    }
  }],
];

// Sealed callback URL mode: the URL is stored only sealed, opened just before the network, and refused when it doesn't open.
const everything = h => Promise.all(["sub:", "own:", "vfy:", "gen:", "seq:", "evt:", "eix:", "src:", "dlv:"].map(h.list))
  .then(groups => JSON.stringify(groups.flat()));
const eventsTo = (h, taskId) => posts(h.transport).filter(entry => JSON.parse(entry.body.toString()).data.taskId === taskId);
CASES.push(
  ["sealed URL mode: no plaintext URL in any record, and a same-URL refresh keeps its deterministic identity", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.(), callbackUrlMode: "sealed" });
    const first = (await h.subscribe()).result;
    const stored = await h.get(subscriptionKey(first.id));
    assert.equal(stored.urlMode, "sealed");
    assert.equal(Object.hasOwn(stored, "url"), false);
    assert.match(stored.sealedUrl, /^v1\./);
    const text = await everything(h);
    for (const piece of ["receiver.example.net", "/mcp-events/cbG2", CALLBACK]) assert.equal(text.includes(piece), false, piece);
    const again = (await h.subscribe()).result;
    assert.equal(again.id, first.id, "the same URL is the same subscription");
    assert.equal(decodeCursor(again.cursor).epoch, decodeCursor(first.cursor).epoch);
    const refreshed = await h.get(subscriptionKey(first.id));
    assert.notEqual(refreshed.sealedUrl, stored.sealedUrl, "sealed again with a fresh nonce");
    assert.equal((await everything(h)).includes("receiver.example.net"), false);
    await h.commit("task-s1", "evt-office-s1");
    await h.worker().runOnce();
    const [sent] = eventsTo(h, "task-s1");
    assert.deepEqual([sent.servername, sent.path], ["receiver.example.net", "/mcp-events/cbG2"], "opened just before the network");
    assert.equal((await h.deliveries())[0].state, "acknowledged");
  }],
  ["sealed URL mode: a forged or swapped ciphertext sends nothing", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.(), callbackUrlMode: "sealed" });
    const { id } = (await h.subscribe()).result;
    const good = await h.get(subscriptionKey(id));
    const [v, iv, body, tag] = good.sealedUrl.split(".");
    const flip = text => (text[0] === "A" ? "B" : "A") + text.slice(1);
    const other = "https://receiver.example.net/mcp-events/other";
    for (const [name, sealedUrl] of [["flipped ciphertext", [v, iv, flip(body), tag].join(".")], ["flipped tag", [v, iv, body, flip(tag)].join(".")],
      ["a signing secret in the URL slot", good.secrets[0].sealed], ["not sealed", "https://receiver.example.net/x"],
      ["another URL sealed for this owner and ID", storedCallbackUrl(h.secretBox, "sealed", { owner: good.owner, id, url: other }).sealedUrl],
      ["sealed, but a plaintext url beside it", { sealedUrl: good.sealedUrl, url: CALLBACK }], ["sealed, without the mode", { sealedUrl: good.sealedUrl, urlMode: undefined }]]) {
      const change = typeof sealedUrl === "string" ? { sealedUrl } : sealedUrl;
      const forged = { ...good, ...change };
      if (Object.hasOwn(change, "urlMode") && change.urlMode === undefined) delete forged.urlMode;
      await h.put(subscriptionKey(id), forged);
      const before = { lookups: h.lookups.length, posts: posts(h.transport).length };
      const task = "task-" + name.replace(/[^a-z]/g, "").slice(0, 20);
      await h.commit(task, "evt-" + task);
      await h.worker().runOnce();
      assert.deepEqual({ lookups: h.lookups.length, posts: posts(h.transport).length }, before, name + ": no lookup, no POST");
      const mine = (await h.deliveries()).filter(d => d.state === "dropped" && d.lastReason === "url_unavailable");
      assert.ok(mine.length >= 1, name);
      await h.put(subscriptionKey(id), good);
    }
  }],
  ["sealed URL mode refuses a legacy plaintext record, and the plaintext mode refuses a sealed one; no migration", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.(), callbackUrlMode: "sealed" });
    const { id } = (await h.subscribe()).result;
    const sealed = await h.get(subscriptionKey(id));
    const { urlMode: _m, sealedUrl: _s, ...rest } = sealed;
    const legacy = { ...rest, url: CALLBACK };
    await h.put(subscriptionKey(id), legacy);
    assert.equal((await h.subscribe()).error.code, -32603, "a refresh over a legacy record fails closed");
    assert.deepEqual(await h.get(subscriptionKey(id)), legacy, "and leaves it as it was");
    // After the verification cache expires, the refusal still comes first: no DNS lookup, no challenge, no cache write.
    h.time.now += 600001; // Past the verification cache, within the subscription's lifetime.
    const before = { lookups: h.lookups.length, challenges: posts(h.transport, "verify").length, cache: (await h.list("vfy:")).length };
    await h.put(subscriptionKey(id), legacy);
    for (const secret of [h.secret, "whsec_" + randomBytes(32).toString("base64")]) {
      assert.equal((await h.subscribe({ secret })).error.code, -32603, "expired cache, old or new secret");
    }
    assert.deepEqual({ lookups: h.lookups.length, challenges: posts(h.transport, "verify").length, cache: (await h.list("vfy:")).length }, before,
      "refused before any verification traffic or cache write");
    assert.deepEqual(await h.get(subscriptionKey(id)), legacy);
    await h.commit("task-l1", "evt-office-l1");
    await h.worker().runOnce();
    assert.equal(eventsTo(h, "task-l1").length, 0);
    assert.equal((await h.deliveries()).find(d => d.seq === 1).lastReason, "url_unavailable");
    // The other way round: a sealed record under the test-only plaintext mode.
    await h.put(subscriptionKey(id), sealed);
    await h.commit("task-l2", "evt-office-l2");
    await h.worker({ callbackUrlMode: "test_plaintext" }).runOnce();
    assert.equal(eventsTo(h, "task-l2").length, 0);
    assert.equal((await h.deliveries()).find(d => d.seq === 2).lastReason, "url_unavailable");
    // Even with a plaintext url beside the sealed fields, the plaintext mode refuses a record of the sealed mode.
    await h.put(subscriptionKey(id), { ...sealed, url: CALLBACK });
    await h.commit("task-l3", "evt-office-l3");
    await h.worker({ callbackUrlMode: "test_plaintext" }).runOnce();
    assert.equal(eventsTo(h, "task-l3").length, 0);
    assert.throws(() => h.worker({ callbackUrlMode: "real" }), TypeError);
  }],
  ["sealed URL mode: a URL sealed for another owner or another subscription never opens", async ({ backend, transport }) => {
    const h = harness(backend(), { transport: transport?.(), callbackUrlMode: "sealed" });
    const a = (await h.subscribe()).result;
    const b = (await h.subscribe({ url: "https://receiver.example.net/mcp-events/cbG2b" })).result;
    const recordA = await h.get(subscriptionKey(a.id)), recordB = await h.get(subscriptionKey(b.id));
    const otherOwner = "owner.tenant-personal-b.test.office-test-g2.room-test-g2.dot";
    for (const [name, sealedUrl] of [["another owner", storedCallbackUrl(h.secretBox, "sealed", { owner: otherOwner, id: a.id, url: CALLBACK }).sealedUrl],
      ["another subscription's URL", recordB.sealedUrl]]) {
      await h.put(subscriptionKey(a.id), { ...recordA, sealedUrl });
      await h.unsubscribe({ url: "https://receiver.example.net/mcp-events/cbG2b" });
      const before = posts(h.transport).length;
      const task = "task-" + name.replace(/[^a-z]/g, "").slice(0, 20);
      await h.commit(task, "evt-" + task);
      await h.worker().runOnce();
      assert.equal(posts(h.transport).length, before, name);
      await h.put(subscriptionKey(a.id), recordA);
    }
  }],
  ["sealed URL mode: a record whose sealed URL changes during the DNS lookup sends nothing", async ({ backend, transport }) => {
    let swap = null;
    const h = harness(backend(), { transport: transport?.(), callbackUrlMode: "sealed", resolveHook: async () => { if (swap) await swap(); } });
    const { id } = (await h.subscribe()).result;
    const good = await h.get(subscriptionKey(id));
    await h.commit("task-m1", "evt-office-m1");
    swap = async () => {
      swap = null;
      await h.put(subscriptionKey(id), { ...good, sealedUrl: storedCallbackUrl(h.secretBox, "sealed", { owner: good.owner, id,
        url: "https://receiver.example.net/mcp-events/elsewhere" }).sealedUrl });
    };
    await h.worker().runOnce();
    assert.equal(eventsTo(h, "task-m1").length, 0, "re-opened after the pin, it no longer matches: nothing sent");
    assert.equal((await h.deliveries())[0].lastReason, "url_unavailable");
  }],
  ["sealed URL mode: a revocation during the DNS lookup stops the challenge and the delivery", async ({ backend, transport }) => {
    const time = { now: 1_800_000_000_000 };
    let revokeAt = 0, authorityRevoked = false;
    const h = harness(backend(), { transport: transport?.(), callbackUrlMode: "sealed", clock: time,
      authorityActive: () => !authorityRevoked,
      resolveHook: async (_host, n) => { if (n === revokeAt) time.revoked = true; if (n === revokeAt + 100) authorityRevoked = true; } });
    // The challenge: the exact credential is revoked while its name resolves, so the signed challenge never goes out.
    revokeAt = 1;
    assert.equal((await h.subscribe()).error.code, -32601);
    assert.equal(posts(h.transport, "verify").length, 0, "no challenge was sent");
    assert.equal((await h.list("sub:")).length, 0, "nothing stored");
    time.revoked = false;
    revokeAt = -1;
    const { id } = (await h.subscribe()).result;
    assert.equal(posts(h.transport, "verify").length, 1);
    // The delivery: the seat is revoked during its lookup, so the POST never goes out.
    await h.commit("task-d1", "evt-office-d1");
    revokeAt = h.lookups.length + 1 - 100;
    await h.worker().runOnce();
    assert.equal(eventsTo(h, "task-d1").length, 0, "no delivery was sent");
    assert.equal((await h.deliveries())[0].lastReason, "revoked");
    assert.ok(await h.get(subscriptionKey(id)));
  }],
);
