// Package I end to end, offline: the real P1 real-seat Test room, the MCP gateway with the events route, the
// core-side seat authority, the completion source, G1/G2, and a fake callback (mock transport, fake DNS).
// Nothing leaves the process.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createOfficeMcpGateway } from "../src/office-mcp-gateway.mjs";
import { createOfficeMcpEventsRuntime } from "../src/office-mcp-events-runtime.mjs";
import { decodeCursor, subscriptionKey } from "../src/office-mcp-events.mjs";
import { mockTransport, signatureValid } from "./contracts/mcp-events-delivery-cases.mjs";
import { ROOM, setup } from "./contracts/room-seat-authority-cases.mjs";
import {
  BASE, DAY, GATEWAY_LIMITS, HOST, LATEST, TENANT, claudeReports, deliveriesOf, driver, eventPosts, mcpRequest, rpc, seats, secret, session,
  sleep, subscribeParams, world, write,
} from "./contracts/mcp-events-integration-world.mjs";

test("a committed report reaches Dot's callback signed, once, and Dot still pulls it itself", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    const claude = await session(w.gateway, bearer.claude);
    assert.deepEqual(dot.capabilities, { tools: {}, events: {} });
    assert.deepEqual(claude.capabilities, { tools: {} }, "only Dot sees events");
    assert.equal((await claude.rpc("events/subscribe", subscribeParams(secret()))).error.code, -32601);
    assert.equal((await dot.rpc("events/list")).result.events[0].name, "office.completion.ready");
    const key = secret();
    const subscribed = (await dot.rpc("events/subscribe", subscribeParams(key))).result;
    assert.match(subscribed.id, /^sub_/);
    assert.equal(w.transport.sent.length, 1, "one verification challenge");
    await claudeReports(w.room, bearer, "t1");
    const first = await w.runtime.tick();
    assert.equal(first.swept.emitted, 1, "only the report is an event; the acknowledgement and start are not");
    assert.equal(first.swept.scanned, 3);
    const [sent] = eventPosts(w.transport);
    const envelope = JSON.parse(sent.body);
    assert.deepEqual(envelope.data, { taskId: "t1", officeEventId: "r3" });
    assert.equal(sent.headers["x-mcp-subscription-id"], subscribed.id);
    assert.ok(signatureValid(sent.headers["webhook-signature"], key, envelope.eventId, sent.headers["webhook-timestamp"], sent.body));
    await w.runtime.tick();
    assert.equal(eventPosts(w.transport).length, 1, "a second sweep and pass send nothing new");
    const inbox = await dot.call("office_inbox_read", { cursor: null, limit: 10 });
    assert.deepEqual(inbox.items.map(item => item.eventRef.eventId), ["a1", "a2", "r3"], "Dot's own pull is unchanged");
  } finally { await w.room.cleanup(); }
});

test("after the challenge the exact request credential is rechecked; a replacement never reauthorizes it", async () => {
  let rotateOnInspect = 0, inspects = 0;
  const w = await world({ gateWrap: (gate, room) => ({ ...gate, inspect: async (...args) => {
    inspects++;
    if (rotateOnInspect && inspects === rotateOnInspect) { rotateOnInspect = 0; await room.operator.issue({ seat: "dot", ttlMs: DAY }); }
    return gate.inspect(...args);
  } }) });
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    // The gateway inspects once for the request; the route's first recheck is the next inspect. Reissue Dot just before it.
    rotateOnInspect = inspects + 2;
    const answer = await dot.rpc("events/subscribe", subscribeParams(secret()));
    assert.equal(answer.error.code, -32601, "the old credential is refused although Dot has a valid new one");
    assert.deepEqual(await w.eventsBackend.transaction(tx => tx.list("sub:", 10)), []);
  } finally { await w.room.cleanup(); }
});

test("reissuing or revoking Dot's credential ends the subscription; the new credential starts a new epoch", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    const first = (await dot.rpc("events/subscribe", subscribeParams(secret()))).result;
    const renewed = (await w.room.operator.issue({ seat: "dot", ttlMs: DAY })).bearer;
    await claudeReports(w.room, { ...bearer, dot: renewed }, "t1");
    await w.runtime.tick();
    assert.equal(eventPosts(w.transport).length, 0);
    assert.equal((await deliveriesOf(w))[0].lastReason, "seat_changed");
    assert.equal((await w.eventsBackend.transaction(tx => tx.get(subscriptionKey(first.id)))).state, "invalidated");
    assert.equal((await dot.rpc("events/subscribe", subscribeParams(secret()))).httpStatus, 401, "the old bearer is gone");
    const next = await session(w.gateway, renewed);
    const again = (await next.rpc("events/subscribe", subscribeParams(secret()))).result;
    assert.equal(again.id, first.id);
    assert.notEqual(decodeCursor(again.cursor).epoch, decodeCursor(first.cursor).epoch);
    await claudeReports(w.room, { ...bearer, dot: renewed }, "t2", "b");
    await w.runtime.tick();
    assert.deepEqual(eventPosts(w.transport).map(entry => JSON.parse(entry.body).data.taskId), ["t2"]);
    // A report committed, then Dot's credential revoked before the next pass: nothing is sent.
    await claudeReports(w.room, { ...bearer, dot: renewed }, "t3", "c");
    await w.room.operator.revoke({ seat: "dot" });
    await w.runtime.tick();
    assert.equal(eventPosts(w.transport).length, 1, "nothing after the revocation");
    const last = (await deliveriesOf(w)).filter(d => d.state === "dropped").at(-1);
    assert.equal((await deliveriesOf(w)).filter(d => d.lastReason === "revoked").length, 1);
    assert.equal((await next.rpc("events/subscribe", subscribeParams(secret()))).httpStatus, 401, "a revoked bearer cannot subscribe");
    assert.ok(last);
  } finally { await w.room.cleanup(); }
});

test("a report committed while nothing ran is sent after a restart, once, with one event id", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    const key = secret();
    await dot.rpc("events/subscribe", subscribeParams(key));
    await claudeReports(w.room, bearer, "t1");
    w.room.clock.value += 600000; // The sweep runs ten minutes after the commit.
    // The first process emits but stops before delivering.
    const swept = await w.runtime.source.sweep();
    assert.equal(swept.emitted, 1);
    const [delivery] = await deliveriesOf(w);
    // A new process over the same backends.
    const restarted = w.runtimeOf();
    await restarted.tick();
    await w.runtimeOf().tick();
    const posts = eventPosts(w.transport);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].headers["webhook-id"], delivery.eventId);
    const committed = await w.room.gate.readEvent(bearer.dot, { taskId: "t1", attempt: 1, eventId: "r3" });
    assert.equal(JSON.parse(posts[0].body).timestamp, committed.committedAt, "the envelope carries the report's commit time");
    await claudeReports(w.room, bearer, "t2", "b");
    const loop = w.runtimeOf();
    const running = loop.start();
    loop.kick();
    for (let i = 0; i < 200 && eventPosts(w.transport).length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    await loop.stop();
    await running;
    assert.equal(eventPosts(w.transport).length, 2, "the post-commit kick wakes the loop");
  } finally { await w.room.cleanup(); }
});

test("a quarantined seat checkpoint stops subscriptions and deliveries; another tenant is never active", async () => {
  let quarantined = false;
  const w = await world({ checkpointWrap: checkpoint => ({ read: async () => quarantined ? { state: "pending" } : checkpoint.read() }) });
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    await dot.rpc("events/subscribe", subscribeParams(secret()));
    await claudeReports(w.room, bearer, "t1");
    quarantined = true;
    await w.runtime.tick();
    assert.equal(eventPosts(w.transport).length, 0);
    assert.equal((await deliveriesOf(w))[0].lastReason, "revoked");
    quarantined = false;
    const other = w.runtimeOf({ tenant: "tenant-personal-b" });
    assert.deepEqual(await other.authority.current({ owner: w.runtime.events.owner }), { active: false });
    assert.equal((await w.runtime.authority.current({ owner: w.runtime.events.owner })).active, true);
    assert.deepEqual(await other.worker.runOnce(), { claimed: 0, written: 0 });
    assert.equal((await other.source.sweep()).emitted, 1, "the other tenant keeps its own events");
    assert.equal(eventPosts(w.transport).length, 0, "but has no subscription, so nothing is sent");
    // A credential marked revoked (grant untouched) is not active either.
    await w.room.openStore({ ...ROOM, enabled: true }).transaction(async tx => {
      const active = await tx.get("seat-credential-active:dot");
      const credential = await tx.get("seat-credential:" + active.digest);
      await tx.put("seat-credential:" + active.digest, { ...credential, revoked: true });
    });
    assert.deepEqual(await w.runtime.authority.current({ owner: w.runtime.events.owner }), { active: false });
  } finally { await w.room.cleanup(); }
});

test("the gateway without the events option answers exactly as the base gateway", async t => {
  let source;
  try {
    source = execFileSync("git", ["show", `${BASE}:cloudflare-room/src/office-mcp-gateway.mjs`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    t.skip("the base commit is not in this clone");
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "gateway-base-"));
  const room = await setup(driver);
  try {
    const file = join(directory, "office-mcp-gateway-base.mjs");
    await writeFile(file, source);
    const base = await import(pathToFileURL(file).href);
    const bearer = await seats(room);
    const build = create => {
      let n = 0;
      return create({ enabled: true, killSwitch: () => false, gate: room.gate, allowedHost: HOST, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/,
        limits: GATEWAY_LIMITS, now: () => room.clock.value, sleep, random: size => Buffer.alloc(size, ++n) });
    };
    const script = async gateway => {
      const out = [];
      const push = response => out.push({ status: response.status, headers: response.headers, body: response.body });
      const init = await gateway.handle(mcpRequest(rpc(1, "initialize", { protocolVersion: LATEST, capabilities: {}, clientInfo: { name: "f", version: "1" } }), { bearer: bearer.dot }));
      push(init);
      const sessionId = init.headers["mcp-session-id"];
      const send = message => gateway.handle(mcpRequest(message, { bearer: bearer.dot, session: sessionId, version: LATEST }));
      push(await send(rpc(2, "events/list")));
      push(await send({ jsonrpc: "2.0", method: "notifications/initialized" }));
      for (const [id, method, params] of [[3, "events/list"], [4, "events/subscribe", subscribeParams(secret())], [5, "events/unsubscribe", {}],
        [6, "tools/list"], [7, "tools/call", { name: "office_inbox_read", arguments: { cursor: null, limit: 5 } }], [8, "resources/list"]]) {
        push(await send(rpc(id, method, params)));
      }
      push(await gateway.handle({ ...mcpRequest(rpc(9, "ping"), { bearer: bearer.dot, session: sessionId, version: LATEST }), method: "DELETE", body: undefined }));
      return out;
    };
    const before = await script(build(base.createOfficeMcpGateway));
    const after = await script(build(createOfficeMcpGateway));
    assert.deepEqual(after, before);
    assert.equal(JSON.parse(after[1].body).error.code, -32601, "events methods are unknown without the option");
  } finally {
    await room.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
});

test("only committed reports emit, and a cursor that no longer matches the inbox stops the sweep", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    await claudeReports(w.room, bearer, "t1");
    assert.equal((await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "a1" })).reason, "not_committed", "an acknowledgement is not a report");
    assert.equal((await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r9" })).reason, "not_committed");
    assert.equal((await w.runtime.emitter.emit({ taskId: "t9", officeEventId: "r3" })).reason, "not_committed");
    assert.equal((await w.runtime.source.sweep()).emitted, 1);
    const [row] = await w.eventsBackend.transaction(tx => tx.list("swp:", 10));
    const anchor = row.value;
    assert.deepEqual(anchor, { position: 3, seq: anchor.seq, taskId: "t1", attempt: 1, eventId: "r3" });
    assert.equal((await w.runtime.source.sweep()).scanned, 0, "an intact anchor sweeps on");
    for (const bad of [{ ...anchor, seq: anchor.seq + 100 }, { ...anchor, position: 99 }, { ...anchor, eventId: "r4" }, { ...anchor, taskId: "t2" },
      { ...anchor, attempt: 2 }, { position: 3, seq: anchor.seq }, { ...anchor, extra: 1 }]) {
      await w.eventsBackend.transaction(tx => tx.put(row.key, bad));
      await assert.rejects(w.runtime.source.sweep(), { code: "E_SOURCE_DAMAGED" }, JSON.stringify(bad));
    }
    // A restore that put another event at the same position and the same sequence: the anchor still refuses it.
    await w.eventsBackend.transaction(tx => tx.put(row.key, anchor));
    await w.room.openStore({ ...ROOM, enabled: true }).transaction(async tx => {
      const item = await tx.get("inbox:dot:3");
      const event = await tx.get("event:" + item.seq);
      await tx.put("inbox:dot:3", { ...item, eventRef: { ...item.eventRef, eventId: "r3-restored" } });
      await tx.put("event:" + item.seq, { ...event, eventId: "r3-restored" });
    });
    await assert.rejects(w.runtime.source.sweep(), { code: "E_SOURCE_DAMAGED" });
    assert.equal((await w.eventsBackend.transaction(tx => tx.list("evt:", 10))).length, 1, "nothing was emitted from the replaced item");
  } finally { await w.room.cleanup(); }
});

test("a rework attempt that reuses its event id is its own completion, once each; earlier identities stay", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    await claudeReports(w.room, bearer, "t1");
    // An event emitted the old way (no attempt) keeps its identity: the attempt-1 sweep finds it as a duplicate.
    const legacy = await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r3" });
    assert.equal(legacy.emitted, true);
    const first = await w.runtime.source.sweep();
    assert.deepEqual([first.emitted, first.duplicate], [0, 1]);
    // Dot asks for rework; attempt 2 reports again with the same event id "r3".
    const again = (taskId, type, version, eventId, payload) => ({ ...write(taskId, type, version, eventId, payload), attempt: 2 });
    await w.room.gate.write(bearer.dot, write("t1", "task.needs_work", 4, "n4", { reason: "Synthetic rework", reportEventId: "r3" }));
    await w.room.gate.write(bearer.claude, again("t1", "task.acknowledged", 5, "a1", {}));
    await w.room.gate.write(bearer.claude, again("t1", "task.started", 6, "a2", {}));
    await w.room.gate.write(bearer.claude, again("t1", "task.reported", 7, "r3",
      { checklist: [{ criterionId: "ok", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] }));
    const second = await w.runtime.source.sweep();
    assert.equal(second.emitted, 1, "attempt 2 is not suppressed by attempt 1's event");
    const events = (await w.eventsBackend.transaction(tx => tx.list("evt:", 10))).map(row => row.value);
    assert.equal(events.length, 2);
    assert.equal(new Set(events.map(event => event.eventId)).size, 2);
    assert.ok(events.every(event => event.data.taskId === "t1" && event.data.officeEventId === "r3" &&
      Object.keys(event.data).length === 2), "the payload is unchanged: no attempt, no new field");
    // Replays: the exact attempts emit nothing new, by the emitter or by a restarted runtime's sweep from the start.
    assert.equal((await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r3", attempt: 1 })).eventId, legacy.eventId);
    assert.equal((await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r3", attempt: 2 })).duplicate, true);
    await w.eventsBackend.transaction(async tx => { for (const row of await tx.list("swp:", 10)) await tx.delete(row.key); });
    const restarted = w.runtimeOf();
    const replay = await restarted.source.sweep();
    assert.deepEqual([replay.emitted, replay.duplicate], [0, 2]);
    assert.equal((await w.eventsBackend.transaction(tx => tx.list("evt:", 10))).length, 2);
    // The exact-attempt check: only that attempt's record, nothing beyond the task's attempts or the checked bound.
    const check = restarted.emitter;
    // A forged record for an attempt the task hasn't reached never counts.
    await w.room.openStore({ ...ROOM, enabled: true }).transaction(async tx => {
      const stored = await tx.get("idem:t1:2:r3");
      await tx.put("idem:t1:3:r3", { ...stored, result: { ...stored.result, event: { ...stored.result.event, attempt: 3 } } });
    });
    for (const attempt of [3, 33, 0, 1.5, "2"]) {
      assert.equal((await check.emit({ taskId: "t1", officeEventId: "r3", attempt })).emitted, false, String(attempt));
    }
  } finally { await w.room.cleanup(); }
});

test("a damaged source pointer or lower-attempt record stops the sweep; intact history stays a duplicate", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    await claudeReports(w.room, bearer, "t1");
    await claudeReports(w.room, bearer, "t2");
    assert.equal((await w.runtime.source.sweep()).emitted, 2);
    const list = prefix => w.eventsBackend.transaction(tx => tx.list(prefix, 100));
    const put = (key, value) => w.eventsBackend.transaction(tx => tx.put(key, value));
    const events = (await list("evt:")).map(row => row.value);
    const one = events.find(event => event.data.taskId === "t1"), two = events.find(event => event.data.taskId === "t2");
    const pointers = await list("src:");
    const pointerOf = event => pointers.find(row => row.value.eventId === event.eventId).key;
    const emitOne = () => w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r3", attempt: 1 });
    const rewind = () => w.eventsBackend.transaction(async tx => { for (const row of await tx.list("swp:", 10)) await tx.delete(row.key); });
    const cursor = async () => (await list("swp:"))[0]?.value ?? null;
    // Intact: a duplicate with its own id. An event from before the source field (none recorded) is still intact.
    assert.equal((await emitOne()).eventId, one.eventId);
    const { source: _s, ...legacyOne } = one;
    await put("evt:" + one.eventId, legacyOne);
    assert.deepEqual([(await emitOne()).duplicate, (await emitOne()).eventId], [true, one.eventId]);
    // Rewired to another committed event in the same room: damaged; no duplicate, no new event; the sweep stops before it.
    for (const [name, change] of [
      ["pointer to another committed event", async () => put(pointerOf(one), { eventId: two.eventId })],
      ["pointer to a missing event", async () => put(pointerOf(one), { eventId: "evt_missing" })],
      ["pointer with an extra field", async () => put(pointerOf(one), { eventId: one.eventId, extra: 1 })],
      ["pointer stored as false", async () => put(pointerOf(one), false)],
      ["pointer stored as 0", async () => put(pointerOf(one), 0)],
      ["pointer stored as an empty string", async () => put(pointerOf(one), "")],
      ["pointer stored as an empty object", async () => put(pointerOf(one), {})],
      ["event for another task", async () => put("evt:" + one.eventId, { ...legacyOne, data: { ...one.data, taskId: "t2" } })],
      ["event for another Office event", async () => put("evt:" + one.eventId, { ...legacyOne, data: { ...one.data, officeEventId: "r4" } })],
      ["event with another commit time", async () => put("evt:" + one.eventId, { ...legacyOne, timestamp: "2020-01-01T00:00:00.000Z" })],
      ["event naming another source", async () => put("evt:" + one.eventId, { ...one, source: pointerOf(two) })],
      ["event not indexed under its seq", async () => put("evt:" + one.eventId, { ...legacyOne, seq: two.seq })],
    ]) {
      await change();
      assert.deepEqual(await emitOne(), { emitted: false, reason: "source_damaged" }, name);
      await rewind();
      const swept = await w.runtime.source.sweep();
      assert.equal(swept.stopped, "source_damaged", name);
      assert.deepEqual([(await cursor())?.position, (await cursor())?.eventId], [2, "a2"], "the cursor stops just before t1's report: " + name);
      assert.equal((await list("evt:")).length, 2, "nothing new was emitted: " + name);
      await put(pointerOf(one), { eventId: one.eventId });
      await put("evt:" + one.eventId, one);
    }
    assert.equal((await w.runtime.source.sweep()).duplicate, 2, "restored, the sweep runs on");
    // Rework of t1 to attempt 2 with the same id, then a damaged attempt-1 record: firstAttempt is never decided from it.
    const again = (type, version, eventId, payload) => ({ ...write("t1", type, version, eventId, payload), attempt: 2 });
    await w.room.gate.write(bearer.dot, write("t1", "task.needs_work", 4, "n4", { reason: "Synthetic rework", reportEventId: "r3" }));
    await w.room.gate.write(bearer.claude, again("task.acknowledged", 5, "a1", {}));
    await w.room.gate.write(bearer.claude, again("task.started", 6, "a2", {}));
    await w.room.gate.write(bearer.claude, again("task.reported", 7, "r3",
      { checklist: [{ criterionId: "ok", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] }));
    const store = w.room.openStore({ ...ROOM, enabled: true });
    const original = await store.transaction(tx => tx.get("idem:t1:1:r3"));
    for (const damaged of [{ ...original, result: { ...original.result, event: { ...original.result.event, attempt: 2 } } },
      { ...original, result: { ...original.result, event: { ...original.result.event, committedAt: "not a time" } } }, { result: null },
      { ...original, result: { ...original.result, event: { ...original.result.event, type: "task.unheard_of", committedAt: "not a time" } } },
      { ...original, result: { ...original.result, event: { ...original.result.event, type: "task.unheard_of" } } },
      { ...original, result: { ...original.result, event: { ...original.result.event, type: "task.acknowledged", committedAt: "yesterday" } } }, false]) {
      await store.transaction(tx => tx.put("idem:t1:1:r3", damaged));
      assert.deepEqual(await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r3", attempt: 2 }), { emitted: false, reason: "source_damaged" });
    }
    // A recognized committed event of another kind at attempt 1 with the same id is not a report: attempt 2 is the first report.
    await store.transaction(tx => tx.put("idem:t1:1:r3", { ...original, result: { ...original.result, event: { ...original.result.event, type: "task.acknowledged" } } }));
    const { createCommittedReportCheck } = await import("../src/office-mcp-events-source.mjs");
    const check = createCommittedReportCheck({ enabled: true, openStore: w.room.openStore, tenant: TENANT, ...ROOM });
    const answer = await check({ taskId: "t1", officeEventId: "r3", attempt: 2 });
    assert.equal(answer.firstAttempt, true, "a recognized non-report event is another kind, not damage");
    await store.transaction(tx => tx.put("idem:t1:1:r3", original));
    assert.equal((await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r3", attempt: 2 })).emitted, true, "intact, attempt 2 emits once");
    assert.equal((await w.runtime.emitter.emit({ taskId: "t1", officeEventId: "r3", attempt: 1 })).eventId, one.eventId, "attempt 1 keeps its identity");
  } finally { await w.room.cleanup(); }
});

test("with an exact attempt the emitter needs the check's firstAttempt answer", async () => {
  const { createCompletionEmitter } = await import("../src/office-mcp-events-delivery.mjs");
  const { createMemoryEventsBackend } = await import("../src/office-mcp-events-store.mjs");
  const committedAt = "2027-01-01T00:00:00.000Z";
  for (const [answer, emitted] of [[{ committedAt }, false], [{ committedAt, firstAttempt: "yes" }, false],
    [{ committedAt, firstAttempt: true }, true], [{ committedAt, firstAttempt: false }, true]]) {
    const emitter = createCompletionEmitter({ enabled: true, killSwitch: () => false, backend: createMemoryEventsBackend(), tenant: TENANT, ...ROOM,
      now: () => 1, confirmCommitted: async () => answer });
    assert.equal((await emitter.emit({ taskId: "t1", officeEventId: "r3", attempt: 2 })).emitted, emitted, JSON.stringify(answer));
  }
});

test("the route builds the principal from the server binding only", async () => {
  const { createOfficeMcpEventsRoute } = await import("../src/office-mcp-events-route.mjs");
  const seen = [];
  const route = createOfficeMcpEventsRoute({ binding: { tenant: TENANT, ...ROOM },
    events: { capability: principal => { seen.push(principal); return {}; }, handle: async input => { seen.push(input); return { result: {} }; } } });
  route.capability({ seat: "dot", scopes: ["office.inbox:read"], expiresAt: 5, tenant: "tenant-other", roomId: "room-test-other", extra: 1 });
  assert.deepEqual(seen[0], { seat: "dot", scopes: ["office.inbox:read"], expiresAt: 5, tenant: TENANT, ...ROOM });
  await route.handle({ seen: { seat: "dot", scopes: [], expiresAt: 1 }, method: "events/list", params: {}, revalidate: "no" });
  assert.equal(seen[1].revalidate, undefined, "a non-function recheck is dropped, so G1 refuses the write methods");
  assert.throws(() => createOfficeMcpEventsRoute({ events: { capability() {}, handle() {} }, binding: { tenant: TENANT, ...ROOM, roomId: "room-a" } }), TypeError);
  assert.throws(() => createOfficeMcpEventsRoute({ events: { capability() {}, handle() {} }, binding: { ...ROOM } }), TypeError);
});

test("the runtime refuses to start without an injected transport and resolver", () => {
  assert.throws(() => createOfficeMcpEventsRuntime({ enabled: true, killSwitch: () => false, now: () => 0, sleep }), TypeError);
  assert.throws(() => createOfficeMcpEventsRuntime({ transport: mockTransport(), killSwitch: () => false, now: () => 0, sleep }), TypeError);
});
