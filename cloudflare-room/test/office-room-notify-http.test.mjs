import assert from "node:assert/strict";
import test from "node:test";
import { createRoomNotificationHttp } from "../src/office-room-notify-http.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { exerciseRoomNotifyHttp } from "./support/notify-http-scenario.mjs";

test("notification transport is disabled by default", async () => {
  const channel = createRoomNotificationHttp();
  await assert.rejects(channel.start(), { code: "E_NOTIFY_UNAVAILABLE" });
  await channel.close();
});

test("authenticated notification uses real HTTP and the synthetic outbox lifecycle", async t => {
  const storage = createMemoryTransactionFixture();
  await exerciseRoomNotifyHttp(t, scope => createRoomStoragePort({ ...scope, storage }));
});

const now = () => 100000;
const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", recipient: "dot" };
const hint = roomId => ({ deliveryId: `syn-delivery:office-syn-a:${roomId}:dot:4`, position: 3, seq: 4 });

test("same-millisecond stale wire attempt cannot consume a new attempt or another channel", async t => {
  const deliveries = [];
  const a = createRoomNotificationHttp({ ...scope, now, enabled: true, sink: { receive() { deliveries.push("a"); } } });
  const b = createRoomNotificationHttp({ ...scope, roomId: "room-syn-b", now, enabled: true,
    sink: { receive() { deliveries.push("b"); } } });
  t.after(async () => { await Promise.all([a.close(), b.close()]); });
  const aUrl = await a.start(), bUrl = await b.start();
  const fetchWire = globalThis.fetch;
  let stale;
  globalThis.fetch = async (url, init) => {
    if (!stale) {
      stale = { method: init.method, headers: init.headers, body: init.body };
      throw new Error("Synthetic request dropped before delivery");
    }
    const replay = await fetchWire(url, { ...stale, signal: AbortSignal.timeout(1000) });
    assert.equal(replay.status, 401, url === aUrl ? "Same room stale attempt" : "Cross-room replay");
    assert.deepEqual(deliveries, url === aUrl ? [] : ["a"]);
    if (url === aUrl) {
      const oldBody = JSON.parse(stale.body), newBody = JSON.parse(init.body);
      assert.ok(oldBody.issuedAt === newBody.issuedAt && oldBody.deliveryId === newBody.deliveryId);
      assert.ok(oldBody.nonce !== newBody.nonce);
    }
    return fetchWire(url, init);
  };
  try {
    await assert.rejects(a.send(hint(scope.roomId)), { code: "E_NOTIFY_UNAVAILABLE" });
    await a.send(hint(scope.roomId));
    await b.send(hint("room-syn-b"));
    assert.deepEqual(deliveries, ["a", "b"]);
  } finally {
    globalThis.fetch = fetchWire;
  }
  assert.ok(bUrl !== aUrl);
});

test("close prevents new deliveries and reports an entered callback that has not drained", async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let calls = 0;
  const channel = createRoomNotificationHttp({ ...scope, now, enabled: true, sink: { async receive() {
    calls++;
    entered.resolve();
    await resume.promise;
  } } });
  t.after(async () => { resume.resolve(); await channel.close(); });
  await channel.start();
  const pending = assert.rejects(channel.send(hint(scope.roomId)), { code: "E_NOTIFY_UNAVAILABLE" });
  await Promise.race([entered.promise, pending.then(() => { throw new Error("Sink never entered"); })]);
  const closed = assert.rejects(channel.close(), { code: "E_NOTIFY_NOT_DRAINED" });
  await assert.rejects(channel.send(hint(scope.roomId)), { code: "E_NOTIFY_UNAVAILABLE" });
  await closed;
  assert.equal(calls, 1);
  resume.resolve();
  await channel.close();
  await pending;
  assert.equal(calls, 1);
});
