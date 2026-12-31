import assert from "node:assert/strict";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createRoomNotificationHttp } from "../../src/office-room-notify-http.mjs";
import { createRoomOutboxDispatcher, createSyntheticRecipientSink } from "../../src/office-room-outbox.mjs";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createRoomBackgroundWorker } from "../../src/office-room-worker.mjs";
import { STEPS } from "./runtime-client.mjs";
import { RUNTIME } from "./runtime-settings.mjs";

export async function exerciseRoomNotifyHttp(t, openStore) {
  const { officeId, roomId, grantRef } = RUNTIME.registry[0];
  const scope = { environment: "test", officeId, roomId };
  let at = 100000, senderAt = at;
  const now = () => at;
  const base = { ...scope, openStore, now, enabled: true };
  const task = createRoomTaskService({ ...base, limits: RUNTIME.taskLimits });
  const who = {};
  for (const seat of ["dot", "claude"]) {
    who[seat] = await task.putGrant({ seat, kind: "agent", grantRef: "grant-syn-" + seat, expiresAt: at + 60000 });
  }
  for (const [seat, input] of STEPS) await task.write(who[seat], input);

  const { batchSize, maxAttempts, leaseMs, deliveryTtlMs } = RUNTIME.workerLimits;
  const outbox = { ...base, recipient: "dot", grantRef, limits: { batchSize, maxAttempts, leaseMs, deliveryTtlMs } };
  const dispatcher = createRoomOutboxDispatcher(outbox);
  const sink = createSyntheticRecipientSink(outbox);
  const reached = Promise.withResolvers(), unblock = Promise.withResolvers();
  let drop = false;
  const channel = createRoomNotificationHttp({ ...outbox, senderNow: () => senderAt, timeoutMs: 400, sink: {
    async receive(message) {
      const result = await sink.receive(message);
      if (drop) {
        reached.resolve();
        await unblock.promise;
      }
      return result;
    },
  } });
  t.after(() => { unblock.resolve(); return channel.close(); });
  const url = await channel.start();
  assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+\/synthetic-notify$/);
  const work = (await dispatcher.claim()).at(-1);
  const { deliveryId, position, seq } = work;
  const report = { deliveryId, position, seq };
  const storage = openStore({ ...scope, enabled: true });
  const evidence = () => storage.transaction(tx => Promise.all([
    tx.get(`receipt:${seq}:dot`), tx.get("start:t:1:e3"), tx.get("ready:t:1:e3"),
  ]));

  const raw = (method, headers, body = JSON.stringify(report), target = url) => new Promise((resolve, reject) => {
    const req = request(target, { method, headers, agent: false }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.setTimeout(3000, () => req.destroy(new Error("Loopback test deadline")));
    req.on("error", reject);
    req.end(body);
  });
  const headers = { "Content-Type": "application/json", "X-Synthetic-Signature": "a".repeat(64) };
  for (const [method, options, expected] of [
    ["POST", headers, 401],
    ["POST", { ...headers, Host: "untrusted.invalid" }, 403],
    ["POST", { ...headers, Origin: "https://untrusted.invalid" }, 403],
    ["POST", { ...headers, "Content-Type": "text/plain" }, 415],
    ["PUT", headers, 405],
  ]) assert.deepEqual(await raw(method, options), { status: expected, body: "" });
  assert.equal((await raw("POST", headers, "x".repeat(513))).status, 413);
  assert.equal((await raw("POST", headers, JSON.stringify(report), url + "?override=1")).status, 404);
  await assert.rejects(channel.send({ ...report, deliveryId: deliveryId.replace(roomId, "room-syn-b") }), { code: "E_DELIVERY_MISMATCH" });
  await assert.rejects(channel.send({ ...report, position: 1 }), { code: "E_NOTIFY_REJECTED" });
  senderAt = at - 5000;
  await assert.rejects(channel.send(report), { code: "E_NOTIFY_REJECTED" });
  senderAt = at;
  await assert.rejects(channel.send(report, AbortSignal.abort()), { code: "E_NOTIFY_UNAVAILABLE" });
  assert.deepEqual(await evidence(), [undefined, undefined, undefined]);

  // Let the real sink commit before withholding the HTTP reply past the sender deadline.
  drop = true;
  const timedOut = assert.rejects(channel.send(report), { code: "E_NOTIFY_UNAVAILABLE" });
  try {
    await Promise.race([reached.promise, timedOut.then(() => {
      throw new Error("Delivery did not reach the sink before timing out");
    })]);
    await timedOut;
  } finally {
    drop = false;
    unblock.resolve();
  }
  const committed = await evidence();
  assert.equal(committed[0].deliveryId, deliveryId);
  assert.equal(committed[1].seq, seq);
  assert.equal(committed[2], undefined);
  await channel.send(report);
  await assert.rejects(channel.send({ ...report, position: 1 }), { code: "E_NOTIFY_REJECTED" });
  assert.deepEqual(await evidence(), committed);

  at += leaseMs;
  senderAt = at;
  const worker = createRoomBackgroundWorker({ openStore, registry: [RUNTIME.registry[0]], now, random: () => 0,
    sleep: (ms, signal) => sleep(ms, undefined, { signal }), limits: RUNTIME.workerLimits, transport: channel.transport, enabled: true });
  t.after(() => worker.stop());
  const outcome = await worker.tick();
  assert.equal(outcome.rooms[0].status, "ok");
  assert.ok(outcome.rooms[0].pushed > 0);
  const after = await evidence();
  assert.deepEqual(after.slice(0, 2), committed.slice(0, 2));
  assert.equal(after[2].schema, "ai-office.execution-ready.v1");
  await task.revokeGrant({ grantRef });
  await assert.rejects(channel.send(report), { code: "E_NOTIFY_REJECTED" });
  assert.deepEqual(await evidence(), after);
  await worker.stop();
  await channel.close();
  await assert.rejects(channel.send(report), { code: "E_NOTIFY_UNAVAILABLE" });
  await assert.rejects(raw("POST", headers), { code: "ECONNREFUSED" });
}
