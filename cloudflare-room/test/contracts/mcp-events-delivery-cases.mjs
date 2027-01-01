// G2 scenarios: verification, post-commit emission, signed delivery, retries, leases,
// revocation, kill switch, replay and tenant isolation. Run on the memory backend and
// on a real PostgreSQL. The resolver and the HTTPS transport are mocks: nothing is sent.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import {
  createCallbackVerifier, createCompletionEmitter, createDeliveryWorker, createDestinationGuard, createReplay, ownerDigest,
} from "../../src/office-mcp-events-delivery.mjs";
import {
  COMPLETION_EVENT, createOfficeMcpEvents, createSecretBox, decodeCursor, encodeCursor, parseSigningSecret, subscriptionKey,
} from "../../src/office-mcp-events.mjs";

export const TENANT_A = Object.freeze({ tenant: "tenant-company-a", environment: "test", officeId: "office-test-g2", roomId: "room-test-g2" });
export const TENANT_B = Object.freeze({ ...TENANT_A, tenant: "tenant-personal-b" });
export const DELIVERY_LIMITS = Object.freeze({ timeoutMs: 5000, maxResponseBytes: 4096, maxAttempts: 4, baseBackoffMs: 1000,
  maxBackoffMs: 8000, leaseMs: 30000, batchSize: 10 });
const EVENT_LIMITS = Object.freeze({ defaultTtlMs: 3600000, maxTtlMs: 86400000, minTtlMs: 60000, verificationCacheMs: 600000,
  maxSubscriptionsPerOwner: 4, rotationMs: 300000, maxReplayEvents: 5 });
const DOT = Object.freeze({ seat: "dot", scopes: ["office.task:read", "office.inbox:read"] });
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

export function harness(backend, { tenant = TENANT_A, transport = mockTransport(), authorityActive = () => true, clock } = {}) {
  const time = clock ?? { now: 1_800_000_000_000 };
  let kill = false;
  const sealKey = randomBytes(32);
  const secretBox = createSecretBox(sealKey);
  const now = () => time.now;
  // Resolves only when the gateway stops waiting, or at once when `time.expire` is set.
  const sleep = (ms, signal) => new Promise(resolve => {
    if (time.expire) return setImmediate(resolve);
    signal?.addEventListener("abort", resolve, { once: true });
  });
  const guard = createDestinationGuard({ resolve: async host => { if (!HOSTS[host]) throw new Error("NXDOMAIN"); return HOSTS[host]; } });
  const verifier = createCallbackVerifier({ transport, guard, limits: { timeoutMs: DELIVERY_LIMITS.timeoutMs, maxResponseBytes: DELIVERY_LIMITS.maxResponseBytes }, now, sleep });
  const killSwitch = () => kill;
  const events = createOfficeMcpEvents({ enabled: true, killSwitch, backend, secretBox, verifier, replay: createReplay({ now }), ...tenant,
    limits: EVENT_LIMITS, now });
  const committed = new Set();
  const emitter = createCompletionEmitter({ enabled: true, killSwitch, backend, ...tenant, now,
    confirmCommitted: async ({ taskId, officeEventId }) => committed.has(taskId + "/" + officeEventId) });
  const authorityCalls = [];
  const worker = (extra = {}) => createDeliveryWorker({ enabled: true, killSwitch, backend, secretBox, transport, guard, ...tenant,
    authority: { isActive: async input => { authorityCalls.push(input); return authorityActive(input); } }, limits: DELIVERY_LIMITS, now, sleep, ...extra });
  const secret = newSecret();
  const subscribe = (extra = {}) => events.handle({ principal: DOT, method: "events/subscribe", params: {
    name: COMPLETION_EVENT, arguments: extra.arguments ?? {}, delivery: { mode: "webhook", url: extra.url ?? CALLBACK, secret: extra.secret ?? secret },
    cursor: extra.cursor ?? null } });
  const commit = (taskId, officeEventId) => { committed.add(taskId + "/" + officeEventId); return emitter.emit({ taskId, officeEventId }); };
  return {
    time, transport, guard, verifier, events, emitter, worker, secret, subscribe, commit, committed, authorityCalls, sealKey, secretBox,
    setKill: value => { kill = value; },
    get: key => backend.transaction(tx => tx.get(key)),
    put: (key, value) => backend.transaction(tx => tx.put(key, value)),
    list: prefix => backend.transaction(tx => tx.list(prefix, 1000)),
    deliveries: () => backend.transaction(tx => tx.list("dlv:" + ownerDigest(events.owner) + ":", 1000)).then(rows => rows.map(r => r.value)),
  };
}
const posts = (transport, kind) => transport.sent.filter(entry => JSON.parse(entry.body.toString()).type === (kind === "verify" ? "verification" : undefined));

export const CASES = [
  ["the destination guard resolves at connection time and pins only public answers", async () => {
    const h = harness({ transaction: async () => null });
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
  ["the verifier sends a signed one-use challenge and needs an exact echo", async ({ backend }) => {
    const h = harness(backend());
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
  ["a committed completion is delivered once, signed, and counts only as a receipt", async ({ backend }) => {
    const h = harness(backend());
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
    assert.equal(decodeCursor(envelope.cursor), 1);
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
    assert.deepEqual(h.authorityCalls, [{ owner: h.events.owner }]);
  }],
  ["only committed completions emit; duplicates keep the same event; unmatched events queue nothing", async ({ backend }) => {
    const h = harness(backend());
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
  ["failures retry with the same event id and a new timestamp and signature; a lost ACK is sent again", async ({ backend }) => {
    const h = harness(backend());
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
  ["410 suspends the subscription, 413 stops that event, and bounded attempts end as dead", async ({ backend }) => {
    const h = harness(backend());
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
  ["revocation, expiry, unsubscribe and the kill switch are rechecked at delivery", async ({ backend }) => {
    let active = false;
    const h = harness(backend(), { authorityActive: () => active });
    await h.subscribe();
    await h.commit("task-k1", "evt-office-1");
    await h.worker().runOnce();
    assert.equal((await h.deliveries())[0].lastReason, "revoked");
    active = true;
    await h.commit("task-k1", "evt-office-2");
    h.setKill(true);
    assert.deepEqual(await h.worker().runOnce(), { claimed: 0, off: true });
    h.setKill(false);
    const killing = harness(backend(), { tenant: TENANT_B, authorityActive: () => { killing.setKill(true); return true; } });
    await killing.subscribe();
    await killing.commit("task-k2", "evt-office-9");
    await killing.worker().runOnce();
    const [held] = await killing.deliveries();
    assert.equal(held.state, "pending");
    assert.equal(held.attempts, 0, "a kill switch mid-claim gives the attempt back");
    assert.equal(posts(killing.transport).length, 0);
    await h.events.handle({ principal: DOT, method: "events/unsubscribe", params: { name: COMPLETION_EVENT, arguments: {}, delivery: { url: CALLBACK } } });
    await h.worker().runOnce();
    assert.equal((await h.deliveries()).find(d => d.seq === 2).lastReason, "unsubscribed");
    await h.subscribe();
    await h.commit("task-k1", "evt-office-3");
    h.time.now += 3600000;
    await h.worker().runOnce();
    assert.equal((await h.deliveries()).find(d => d.seq === 3).lastReason, "expired");
    assert.equal(posts(h.transport).length, 0, "nothing was delivered");
  }],
  ["a stale lease cannot write over the worker that took the delivery over", async ({ backend }) => {
    const h = harness(backend());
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
  ["during a secret rotation each delivery is signed with both keys", async ({ backend }) => {
    const h = harness(backend());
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
  ["a refresh with a cursor replays undelivered events once, or reports truncation", async ({ backend }) => {
    const h = harness(backend());
    await h.subscribe({ arguments: { taskId: "task-other" } });
    for (const n of [1, 2, 3]) await h.commit("task-p" + n, "evt-office-" + n);
    const late = (await h.subscribe()).result;
    assert.equal(decodeCursor(late.cursor), 3);
    assert.equal((await h.deliveries()).length, 0, "a new subscription starts at the head");
    const replayed = (await h.subscribe({ cursor: encodeCursor(1) })).result;
    assert.equal(replayed.truncated, false);
    assert.equal(decodeCursor(replayed.cursor), 1);
    assert.deepEqual((await h.deliveries()).map(d => d.seq).sort(), [2, 3]);
    await h.subscribe({ cursor: encodeCursor(0) });
    assert.deepEqual((await h.deliveries()).map(d => d.seq).sort(), [1, 2, 3], "no duplicate deliveries");
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 3);
    assert.equal((await h.get(subscriptionKey(late.id))).ackSeq, 3);
    await h.subscribe({ cursor: encodeCursor(0) });
    await h.worker().runOnce();
    assert.equal(posts(h.transport).length, 3, "a replay never resends an acknowledged event");
    for (const n of [4, 5, 6, 7, 8, 9]) await h.commit("task-p" + n, "evt-office-" + n);
    const truncated = (await h.subscribe({ cursor: encodeCursor(3) })).result;
    assert.equal(truncated.truncated, true);
    assert.equal(decodeCursor(truncated.cursor), 9);
  }],
  ["tenants never share subscriptions, events, deliveries, secrets or workers", async ({ backend }) => {
    const shared = backend();
    const clock = { now: 1_800_000_000_000 };
    const a = harness(shared, { clock });
    const b = harness(shared, { tenant: TENANT_B, clock });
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
    await b.put(`dlv:${oidB}:${subA.id}:${fromA.eventId}`, { state: "pending", owner: b.events.owner, subscriptionId: subA.id,
      eventId: fromA.eventId, seq: 1, attempts: 0, nextAt: clock.now, createdAt: clock.now });
    await b.worker().runOnce();
    assert.equal(posts(b.transport).length, 1);
    assert.equal((await b.get(`dlv:${oidB}:${subA.id}:${fromA.eventId}`)).lastReason, "owner_mismatch");
    // B's secret box cannot open A's sealed secret.
    const recordA = await a.get(subscriptionKey(subA.id));
    assert.throws(() => b.secretBox.open(recordA.secrets[0].sealed, subA.id));
  }],
];
