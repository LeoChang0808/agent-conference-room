// G1 scenarios for the MCP Events subscription protocol, run on the memory backend
// and on a real PostgreSQL. The verifier is a fake: nothing is sent anywhere.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  CALLBACK_ENDPOINT_ERROR, COMPLETION_EVENT, createOfficeMcpEvents, createSecretBox, decodeCursor, ownerKey,
  sequenceKey, subscriptionKey,
} from "../../src/office-mcp-events.mjs";

export const LIMITS = Object.freeze({ defaultTtlMs: 3600000, maxTtlMs: 86400000, minTtlMs: 60000, verificationCacheMs: 600000,
  maxSubscriptionsPerOwner: 3, rotationMs: 300000, maxReplayEvents: 50 });
export const ROOM = Object.freeze({ tenant: "tenant-company-a", environment: "test", officeId: "office-test-g1", roomId: "room-test-g1" });
export const ROOM_B = Object.freeze({ tenant: "tenant-personal-b", environment: "test", officeId: "office-test-g1", roomId: "room-test-g1" });
export const DOT = Object.freeze({ seat: "dot", scopes: ["office.task:read", "office.inbox:read", "office.inbox:ack"] });
export const URL_A = "https://receiver.example.net/mcp-events/cbA1";
export const secret = (size = 32) => "whsec_" + randomBytes(size).toString("base64");

export function harness(backend, overrides = {}) {
  let time = 1_800_000_000_000;
  let kill = false;
  const calls = [];
  let outcome = { ok: true };
  const sealKey = randomBytes(32);
  const events = createOfficeMcpEvents({
    enabled: true, killSwitch: () => kill, backend, secretBox: createSecretBox(sealKey), ...ROOM, limits: LIMITS, now: () => time,
    verifier: { async verify(input) { calls.push(input); if (typeof outcome === "function") return outcome(input); return outcome; } },
    ...overrides,
  });
  const sub = (params, principal = DOT) => events.handle({ principal, method: "events/subscribe", params });
  const params = (extra = {}) => ({ name: COMPLETION_EVENT, arguments: {}, delivery: { mode: "webhook", url: URL_A, secret: extra.secret ?? SECRET }, cursor: null, ...extra.params });
  return {
    events, calls, sub, params, sealKey,
    advance: ms => { time += ms; }, now: () => time,
    setKill: value => { kill = value; }, setOutcome: value => { outcome = value; },
    records: prefix => backend.transaction(tx => tx.list(prefix, 100)),
    get: key => backend.transaction(tx => tx.get(key)),
    put: (key, value) => backend.transaction(tx => tx.put(key, value)),
  };
}
const SECRET = secret();
const owner = ownerKey(ROOM);

export const CASES = [
  ["off, killed or non-Dot principals see nothing", async ({ backend }) => {
    const off = harness(backend(), { enabled: false });
    assert.equal(off.events.capability(DOT), undefined);
    assert.equal((await off.events.handle({ principal: DOT, method: "events/list" })).error.code, -32601);
    const killed = harness(backend(), { killSwitch: () => { throw new Error("unknown"); } });
    assert.equal(killed.events.capability(DOT), undefined);
    const h = harness(backend());
    assert.deepEqual(h.events.capability(DOT), {});
    for (const principal of [{ seat: "grok", scopes: DOT.scopes }, { seat: "claude", scopes: DOT.scopes },
      { seat: "dot", scopes: ["office.task:read"] }, null, "dot"]) {
      assert.equal(h.events.capability(principal), undefined);
      assert.equal((await h.sub(h.params(), principal)).error.code, -32601);
    }
    assert.equal(h.calls.length, 0);
    assert.equal((await h.events.handle({ principal: DOT, method: "events/emit" })).error.code, -32601);
  }],
  ["events/list returns the one completion event", async ({ backend }) => {
    const h = harness(backend());
    const { result } = await h.events.handle({ principal: DOT, method: "events/list", params: { cursor: null } });
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].name, COMPLETION_EVENT);
    assert.deepEqual(result.events[0].delivery, ["webhook"]);
    assert.deepEqual(result.events[0].payloadSchema.required, ["taskId", "officeEventId"]);
    assert.equal((await h.events.handle({ principal: DOT, method: "events/list", params: { cursor: "next" } })).error.code, -32602);
  }],
  ["subscribe verifies once, stores the secret sealed and answers deterministically", async ({ backend }) => {
    const h = harness(backend());
    const first = await h.sub(h.params());
    assert.match(first.result.id, /^sub_[A-Za-z0-9_-]{43}$/);
    assert.equal(first.result.refreshBefore, new Date(h.now() + LIMITS.defaultTtlMs).toISOString());
    assert.equal(decodeCursor(first.result.cursor), 0);
    assert.equal(first.result.truncated, false);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0], { subscriptionId: first.result.id, url: URL_A, secret: SECRET });
    const stored = JSON.stringify(await h.records("sub:"));
    assert.ok(!stored.includes(SECRET.slice(6)) && !stored.includes(SECRET.slice(6, 20)), "secret stored in clear");
    h.advance(1000);
    const again = await h.sub(h.params({ params: { arguments: {} } }));
    assert.equal(again.result.id, first.result.id);
    assert.equal(h.calls.length, 1, "verification is cached per principal and callback URL");
    const one = await h.sub(h.params({ params: { arguments: { taskId: "task-a1" } } }));
    assert.notEqual(one.result.id, first.result.id);
    assert.equal((await h.records("sub:")).length, 2);
    assert.deepEqual((await h.get("own:" + owner)).ids.length, 2);
    h.advance(LIMITS.verificationCacheMs);
    await h.sub(h.params());
    assert.equal(h.calls.length, 2, "an expired verification is done again");
  }],
  ["a failed verification stores nothing and answers CallbackEndpointError", async ({ backend }) => {
    const h = harness(backend());
    for (const [outcome, reason] of [[{ ok: false, reason: "timeout" }, "timeout"], [{ ok: false, reason: "secret-leak" }, "challenge_failed"],
      [() => { throw new Error("boom"); }, "unreachable"], [{ ok: "yes" }, "challenge_failed"], [undefined, "challenge_failed"]]) {
      h.setOutcome(outcome);
      const answer = await h.sub(h.params());
      assert.equal(answer.error.code, CALLBACK_ENDPOINT_ERROR);
      assert.deepEqual(answer.error.data, { reason });
    }
    assert.equal((await h.records("sub:")).length, 0);
    assert.equal((await h.records("vfy:")).length, 0);
    assert.equal(h.events.stats().verificationFailed, 5);
  }],
  ["invalid parameters are refused before any verification", async ({ backend }) => {
    const h = harness(backend());
    const bad = [
      { delivery: { mode: "webhook", url: "http://receiver.example.net/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://203.0.113.9/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://[2001:db8::1]/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://localhost/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://svc.internal/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://receiver.example.net:8443/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://u:p@receiver.example.net/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://receiver.example.net/cb#x", secret: SECRET } },
      { delivery: { mode: "webhook", url: "https://RECEIVER.example.net/cb", secret: SECRET } },
      { delivery: { mode: "webhook", url: URL_A, secret: SECRET.slice(6) } },
      { delivery: { mode: "webhook", url: URL_A, secret: secret(16) } },
      { delivery: { mode: "webhook", url: URL_A, secret: secret(65) } },
      { delivery: { mode: "webhook", url: URL_A, secret: "whsec_not*base64" } },
      { delivery: { mode: "webhook", url: URL_A, secret: SECRET, extra: 1 } },
      { delivery: { mode: "sse", url: URL_A, secret: SECRET } },
      { name: "comment.created" },
      { arguments: { taskId: "task-a1", room: "room-test-x" } },
      { arguments: { taskId: "../x" } },
      { ttlMs: 0 }, { ttlMs: 1.5 }, { cursor: "cur_zzz" }, { cursor: 7 }, { room: "room-test-x" },
    ];
    for (const params of bad) {
      const answer = await h.sub({ ...h.params(), ...params });
      assert.equal(answer.error?.code, -32602, JSON.stringify(params));
    }
    assert.equal((await h.sub(undefined)).error.code, -32602);
    assert.equal((await h.events.handle({ principal: DOT, method: "events/subscribe", params: [] })).error.code, -32602);
    assert.equal(h.calls.length, 0);
    const ahead = await h.sub({ ...h.params(), cursor: "cur_AAAAAAAAAAk" });
    assert.equal(ahead.error.code, -32602, "a cursor past the owner's head is refused");
  }],
  ["ttlMs is bounded and never granted as non-expiring", async ({ backend }) => {
    const h = harness(backend());
    const at = h.now();
    assert.equal((await h.sub({ ...h.params(), ttlMs: null })).result.refreshBefore, new Date(at + LIMITS.maxTtlMs).toISOString());
    assert.equal((await h.sub({ ...h.params(), ttlMs: 10 ** 12 })).result.refreshBefore, new Date(at + LIMITS.maxTtlMs).toISOString());
    assert.equal((await h.sub({ ...h.params(), ttlMs: 5 })).result.refreshBefore, new Date(at + LIMITS.minTtlMs).toISOString());
    const record = await h.get(subscriptionKey((await h.sub(h.params())).result.id));
    assert.equal(record.expiresAt, at + LIMITS.defaultTtlMs);
  }],
  ["a refresh with a new secret replaces it and keeps the old one for a bounded rotation", async ({ backend }) => {
    const h = harness(backend());
    const id = (await h.sub(h.params())).result.id;
    const next = secret(48);
    h.advance(5000);
    await h.sub(h.params({ secret: next }));
    const record = await h.get(subscriptionKey(id));
    const box = createSecretBox(h.sealKey);
    assert.equal(record.secrets.length, 2);
    assert.equal(box.open(record.secrets[0].sealed, id), next);
    assert.equal(record.secrets[0].until, null);
    assert.equal(box.open(record.secrets[1].sealed, id), SECRET);
    assert.equal(record.secrets[1].until, h.now() + LIMITS.rotationMs);
    assert.throws(() => box.open(record.secrets[0].sealed, "sub_other"), "sealed secrets are bound to their subscription");
    h.advance(LIMITS.rotationMs);
    await h.sub(h.params({ secret: next }));
    assert.equal((await h.get(subscriptionKey(id))).secrets.length, 1);
  }],
  ["unsubscribe is idempotent and only by the original identity", async ({ backend }) => {
    const h = harness(backend());
    const id = (await h.sub(h.params())).result.id;
    const unsub = params => h.events.handle({ principal: DOT, method: "events/unsubscribe", params });
    assert.equal((await unsub({ name: COMPLETION_EVENT, arguments: { taskId: "task-a1" }, delivery: { url: URL_A } })).result !== undefined, true);
    assert.ok(await h.get(subscriptionKey(id)), "other arguments leave it alone");
    assert.deepEqual(await unsub({ name: COMPLETION_EVENT, arguments: {}, delivery: { url: URL_A } }), { result: {} });
    assert.equal(await h.get(subscriptionKey(id)), null);
    assert.deepEqual(await unsub({ name: COMPLETION_EVENT, arguments: {}, delivery: { url: URL_A } }), { result: {} });
    assert.deepEqual((await h.get("own:" + owner)).ids, []);
    assert.equal((await unsub({ name: COMPLETION_EVENT, delivery: { url: "http://x.example.net/" } })).error.code, -32602);
    assert.equal((await h.sub(h.params())).result.id, id);
    assert.equal(h.calls.length, 1, "the verification cache survives unsubscribe");
  }],
  ["each owner has a bounded number of subscriptions", async ({ backend }) => {
    const h = harness(backend());
    for (const n of [1, 2, 3]) assert.ok((await h.sub(h.params({ params: { arguments: { taskId: "task-n" + n } } }))).result);
    const refused = await h.sub(h.params({ params: { arguments: { taskId: "task-n4" } } }));
    assert.equal(refused.error.code, -32602);
    assert.equal(refused.error.data.reason, "subscription_limit");
    assert.ok((await h.sub(h.params({ params: { arguments: { taskId: "task-n1" } } }))).result, "a refresh still works at the limit");
  }],
  ["a kill switch engaged during verification stores nothing", async ({ backend }) => {
    const h = harness(backend());
    h.setOutcome(() => { h.setKill(true); return { ok: true }; });
    assert.equal((await h.sub(h.params())).error.code, -32601);
    assert.equal((await h.records("sub:")).length, 0);
    assert.equal((await h.records("vfy:")).length, 0);
  }],
  ["without a replay store, a cursor behind the head is truncated", async ({ backend }) => {
    const h = harness(backend());
    await h.put(sequenceKey(owner), { seq: 9 });
    const fresh = await h.sub(h.params());
    assert.equal(decodeCursor(fresh.result.cursor), 9);
    const behind = await h.sub({ ...h.params(), cursor: "cur_AAAAAAAAAAM" });
    assert.equal(behind.result.truncated, true);
    assert.equal(decodeCursor(behind.result.cursor), 9);
    const current = await h.sub({ ...h.params(), cursor: fresh.result.cursor });
    assert.equal(current.result.truncated, false);
  }],
  ["a corrupt stored record leaves only an internal error", async ({ backend }) => {
    const h = harness(backend());
    const id = (await h.sub(h.params())).result.id;
    const record = await h.get(subscriptionKey(id));
    await h.put(subscriptionKey(id), { ...record, secrets: [{ sealed: "v1.AAAA.AAAA.AAAA", until: null }] });
    assert.deepEqual(await h.sub(h.params()), { error: { code: -32603, message: "Internal error" } });
  }],
  ["tenants stay separate: ids, records, verification, quota and unsubscribe", async ({ backend }) => {
    const shared = backend();
    const a = harness(shared);
    const b = harness(shared, { ...ROOM_B });
    assert.notEqual(a.events.owner, b.events.owner);
    const idA = (await a.sub(a.params())).result.id;
    const idB = (await b.sub(b.params())).result.id;
    assert.notEqual(idA, idB, "the same callback and arguments give each tenant its own subscription");
    assert.equal(b.calls.length, 1, "a verification in one tenant is never reused by another");
    assert.equal((await a.get(subscriptionKey(idA))).owner, a.events.owner);
    assert.equal((await a.get(subscriptionKey(idB))).owner, b.events.owner);
    // A principal naming the other tenant is refused outright.
    assert.equal((await a.sub(a.params(), { ...DOT, tenant: ROOM_B.tenant })).error.code, -32601);
    assert.equal(a.events.capability({ ...DOT, tenant: ROOM_B.tenant }), undefined);
    assert.deepEqual(a.events.capability({ ...DOT, tenant: ROOM.tenant }), {});
    // Unsubscribing in B leaves A's subscription alone.
    await b.events.handle({ principal: DOT, method: "events/unsubscribe", params: { name: COMPLETION_EVENT, arguments: {}, delivery: { url: URL_A } } });
    assert.equal(await a.get(subscriptionKey(idB)), null);
    assert.ok(await a.get(subscriptionKey(idA)));
    // Quotas are per tenant: B fills its own without touching A's.
    for (const n of [1, 2, 3]) assert.ok((await b.sub(b.params({ params: { arguments: { taskId: "task-b" + n } } }))).result);
    assert.ok((await a.sub(a.params({ params: { arguments: { taskId: "task-a2" } } }))).result);
    assert.equal((await a.get("own:" + a.events.owner)).ids.length, 2);
    // A record planted under A's id but owned by B is never reused by A.
    const planted = await a.get(subscriptionKey(idA));
    await a.put(subscriptionKey(idA), { ...planted, owner: b.events.owner });
    assert.equal((await a.sub(a.params())).error.code, -32603);
    await a.events.handle({ principal: DOT, method: "events/unsubscribe", params: { name: COMPLETION_EVENT, arguments: {}, delivery: { url: URL_A } } });
    assert.ok(await a.get(subscriptionKey(idA)), "A cannot delete a record it does not own");
  }],
];
