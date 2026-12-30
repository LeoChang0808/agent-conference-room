import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createOfficeTaskStorage } from "../src/office-task-storage.mjs";

const ROOT = "office:v1:test:office-syn:";
const KEY_ERROR = "Invalid key for the office storage partition";
const LEGACY = ["state", "room:fake", "room-index-v2", "human:fake"];
const FOREIGN = ["office:v1:test:office-syn-other:seq", "office:v1:production:office-syn:seq"];
const SENTINELS = Object.fromEntries([...LEGACY, ...FOREIGN].map(key => [key, { synthetic: true, sentinel: key }]));
const created = {
  title: "Synthetic task",
  assignee: "grok",
  acceptance: [{ id: "check-1", check: "Synthetic check", evidence: "Synthetic evidence" }],
  dependsOn: [],
};
const event = (type, eventId, expectedVersion, payload) => ({
  schema: "ai-office.write.v1", synthetic: true, taskId: "task-syn", attempt: 1,
  eventId, expectedVersion, type, payload,
});
const create = event("task.created", "create-syn", 0, created);

async function fixture(t) {
  const persist = await mkdtemp(join(tmpdir(), "office-s2-storage-"));
  let mf;
  t.after(async () => {
    try {
      await mf?.dispose();
    } finally {
      await rm(persist, { recursive: true, force: true });
    }
  });

  async function start() {
    if (mf) await mf.dispose();
    mf = new Miniflare(convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      cf: false,
      telemetry: { enabled: false },
      resourcePersistencePath: persist,
      workers: [{
        name: "office-storage-fixture",
        compatibilityDate: "2026-12-17",
        rootPath: fileURLToPath(new URL("../", import.meta.url)),
        modules: [
          "test/fixtures/office-task-storage-worker.mjs",
          "src/office-task-model.mjs",
          "src/office-task-storage.mjs",
        ].map(path => ({ type: "ESModule", path })),
        durableObjects: { OFFICE_FIXTURE: { className: "SyntheticOffice", useSQLite: true } },
      }],
    }));
    const namespace = await mf.getDurableObjectNamespace("OFFICE_FIXTURE");
    const stub = namespace.get(namespace.idFromName(ROOT));
    return async (action, input, principal, options) => {
      // The DO stub dispatches within the local runtime.
      const response = await stub.fetch("http://office-fixture.invalid/", {
        method: "POST",
        body: JSON.stringify({ action, input, principal, enabled: true, ...options }),
      });
      return { status: response.status, ...await response.json() };
    };
  }

  const call = await start();
  const setup = async (kind, seat) => success(await call("grant", { grantRef: "grant-syn-" + (seat ?? kind), kind, seat }));
  return { call, restart: start, operator: await setup("operator", null), grok: await setup("agent", "grok"), dot: await setup("agent", "dot") };
}

function success(response) {
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.result;
}

test("namespace validation blocks legacy, foreign and malformed keys before storage access", async t => {
  const storage = { transaction: () => assert.fail("invalid partition reached storage") };
  for (const [environment, officeId] of [
    [undefined, "office-syn"], ["Test", "office-syn"], ["test", undefined], ["test", ""],
    ["test", "office-syn:other"], ["test", "office-syn\n"], ["test", " office-syn"],
  ]) {
    assert.throws(() => createOfficeTaskStorage({ storage, environment, officeId }), TypeError);
  }

  const { call, operator } = await fixture(t);
  success(await call("seed", SENTINELS));
  const before = success(await call("snapshot"));
  const disabled = await call("write", create, operator, { enabled: false });
  assert.deepEqual(disabled, { status: 403, error: "E_FEATURE_DISABLED", access: [] });
  assert.deepEqual(success(await call("snapshot")), before);

  const malformed = [
    null, [], ROOT, ROOT + "state", ROOT + "seq\n", ROOT + "task:other:seq", ROOT + "task:../other",
    ROOT + "seq\u0000", ROOT + "event:01", ROOT + "inbox:someone:1", ROOT + "idem:t:1:e:extra",
    ROOT + "grant:grant-syn-operator:other", ROOT + "task:a" + "a".repeat(2048),
    "office:v2:test:office-syn:seq", "office:v1:Test:office-syn:seq",
  ];
  for (const key of [...LEGACY, ...FOREIGN, ...malformed]) {
    for (const action of ["get", "put"]) {
      assert.deepEqual(await call(action, key), { status: 500, error: KEY_ERROR, access: [] });
    }
  }

  // Known S1 boundary: a malformed grantRef is interpolated before storage.
  const invalidGrant = { ...operator, grantRef: "grant-syn-operator:other" };
  assert.deepEqual(await call("write", create, invalidGrant), { status: 500, error: KEY_ERROR, access: [] });
  assert.deepEqual(success(await call("snapshot")), before);

  const written = await call("write", create, operator);
  success(written);
  assert.ok(written.access.length > 0);
  assert.ok(written.access.every(([, key]) => key.startsWith(ROOT)));
  for (const invalidPrincipal of [
    { ...operator, officeId: "office-syn-other" },
    { ...operator, environment: "production" },
  ]) {
    const denied = await call("readTask", { taskId: create.taskId }, invalidPrincipal);
    assert.equal(denied.status, 403);
    assert.equal(denied.error, "E_FORBIDDEN");
    assert.ok(denied.access.every(([, key]) => key === ROOT + "audit-count:unauthenticated"));
  }
  const after = success(await call("snapshot"));
  assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([key]) => !key.startsWith(ROOT))), SENTINELS);
});

test("all ten staged writes roll back together, including the final outbox write", async t => {
  const { call, operator } = await fixture(t);
  const before = success(await call("snapshot"));
  const changes = [
    "seq", "event:1", "task:task-syn", "idem:task-syn:1:create-syn",
    "inbox:grok", "inbox:grok:1", "outbox:1:grok", "inbox:dot", "inbox:dot:1", "outbox:1:dot",
  ];
  for (let failAfterPut = 1; failAfterPut <= changes.length; failAfterPut++) {
    const failed = await call("write", create, operator, { failAfterPut });
    assert.equal(failed.status, 500);
    assert.equal(failed.error, "Synthetic fault after staged put");
    assert.deepEqual(failed.access.filter(([op]) => op === "put").map(([, key]) => key), changes.slice(0, failAfterPut).map(key => ROOT + key));
    assert.deepEqual(success(await call("snapshot")), before, `rollback after put ${failAfterPut}`);
  }

  const commit = await call("write", create, operator);
  const result = success(commit);
  assert.deepEqual(commit.access.filter(([op]) => op === "put").map(([, key]) => key), changes.map(key => ROOT + key));
  const after = success(await call("snapshot"));
  assert.equal(after[ROOT + "seq"], 1);
  assert.deepEqual(after[ROOT + "event:1"], result.event);
  assert.equal(after[ROOT + "task:task-syn"].version, 1);
  assert.deepEqual(after[ROOT + "idem:task-syn:1:create-syn"].result, result);
  for (const recipient of ["grok", "dot"]) {
    assert.equal(after[ROOT + "inbox:" + recipient].last, 1);
    assert.equal(after[ROOT + "inbox:" + recipient + ":1"].eventRef.eventId, create.eventId);
    assert.equal(after[ROOT + "outbox:1:" + recipient].status, "pending");
  }
});

test("concurrent CAS has one winner and duplicate delivery performs no writes", async t => {
  const { call, operator, dot } = await fixture(t);
  const inputs = [create, { ...create, eventId: "competing-syn" }];
  const actors = [operator, dot];
  const results = await Promise.all(inputs.map((input, i) => call("write", input, actors[i])));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = results.findIndex(result => result.status === 200);
  const loser = results[1 - winner];
  assert.equal(loser.error, "E_VERSION_CONFLICT");
  assert.equal(loser.currentVersion, 1);

  const before = success(await call("snapshot"));
  assert.equal(before[ROOT + "seq"], 1);
  for (const prefix of ["event:", "idem:", "outbox:"]) {
    assert.equal(Object.keys(before).filter(key => key.startsWith(ROOT + prefix)).length,
      prefix === "outbox:" && winner === 0 ? 2 : 1);
  }
  const expected = success(results[winner]);
  for (const replay of await Promise.all([1, 2].map(expectedVersion =>
    call("write", { ...inputs[winner], expectedVersion }, actors[winner])))) {
    assert.deepEqual(success(replay), expected);
    assert.ok(replay.access.every(([op]) => op === "get"));
  }
  assert.deepEqual(success(await call("snapshot")), before);
});

test("fresh workerd instance recovers event, task, grant, outbox, idempotency and inbox ACK", async t => {
  const { call, restart, operator, grok, dot } = await fixture(t);
  const committed = success(await call("write", create, operator));
  const pageRequest = { cursor: null, limit: 1 };
  const grokPage = success(await call("readInbox", pageRequest, grok));
  const dotPage = success(await call("readInbox", pageRequest, dot));
  const ackRequest = { ackCursor: grokPage.items[0].ackCursor };
  const deliveryAck = success(await call("ackInbox", ackRequest, grok));
  assert.equal(deliveryAck.advanced, true);
  const before = success(await call("snapshot"));

  const recovered = await restart();
  assert.deepEqual(success(await recovered("snapshot")), before);
  assert.deepEqual(success(await recovered("readEvent", grokPage.items[0].eventRef, grok)), committed.event);
  assert.equal(success(await recovered("readTask", { taskId: create.taskId }, grok)).version, 1);
  assert.deepEqual(success(await recovered("readInbox", pageRequest, grok)).items, []);
  assert.deepEqual(success(await recovered("ackInbox", ackRequest, grok)), { ...deliveryAck, advanced: false });
  assert.deepEqual(success(await recovered("readInbox", pageRequest, dot)), dotPage);
  assert.deepEqual(success(await recovered("write", { ...create, expectedVersion: 88 }, operator)), committed);
  assert.deepEqual(success(await recovered("snapshot")), before);

  const next = event("task.acknowledged", "ack-syn", 1, {});
  const nextCommit = success(await recovered("write", next, grok));
  assert.equal(nextCommit.event.seq, 2);
  assert.equal(nextCommit.task.version, 2);
});

test("PER-4 rejects corrupt task and grant records after restart without rewriting them", async t => {
  const { call, restart, operator, grok } = await fixture(t);
  success(await call("write", create, operator));
  const taskKey = ROOT + "task:" + create.taskId;
  const grantKey = ROOT + "grant:grant-syn-grok";
  const valid = success(await call("snapshot"));
  // Truthy records designed to pass the S1 model's current checks.
  const corruptGrant = { ...valid[grantKey] };
  delete corruptGrant.revoked;
  success(await call("seed", {
    [taskKey]: { ...valid[taskKey], taskId: "different-task", acceptance: null },
    [grantKey]: corruptGrant,
  }));
  const damaged = success(await call("snapshot"));
  const recovered = await restart();
  assert.deepEqual(success(await recovered("snapshot")), damaged);

  const probe = { taskId: create.taskId };
  for (const operation of [
    ["readTask", probe, operator],
    ["write", event("task.cancelled", "cancel-syn", 1, { reason: "Synthetic" }), operator],
    ["readInbox", { cursor: null, limit: 1 }, grok],
    ["write", event("task.acknowledged", "ack-syn", 1, {}), grok],
  ]) {
    const denied = await recovered(...operation);
    assert.equal(denied.status, 500);
    assert.equal(denied.error, "Invalid persisted office record");
    assert.ok(denied.access.every(([op]) => op === "get"));
  }
  assert.deepEqual(success(await recovered("snapshot")), damaged);
});

test("TX-3 recovers the original receipt for reordered payloads and rejects changed payloads", async t => {
  const { call, restart, operator } = await fixture(t);
  const original = success(await call("write", create, operator));
  const reversed = value => Object.fromEntries(Object.entries(value).reverse());
  const reordered = {
    ...create,
    expectedVersion: 99,
    payload: reversed({ ...created, acceptance: created.acceptance.map(reversed) }),
  };
  const changed = { ...reordered, payload: { ...reordered.payload, title: "Changed synthetic title" } };
  const withoutAudit = snapshot => Object.fromEntries(Object.entries(snapshot)
    .filter(([key]) => !key.startsWith(ROOT + "audit")));
  const before = success(await call("snapshot"));
  async function verify(invoke) {
    const mismatch = await invoke("write", changed, operator);
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.error, "E_IDEMPOTENCY_MISMATCH");
    const auditWrites = mismatch.access.filter(([op]) => op === "put");
    assert.ok(auditWrites.length > 0 && auditWrites.every(([, key]) => key.startsWith(ROOT + "audit")));
    const replay = await invoke("write", reordered, operator);
    assert.deepEqual(success(replay), original);
    assert.ok(replay.access.every(([op]) => op === "get"));
    assert.deepEqual(withoutAudit(success(await invoke("snapshot"))), before);
  }
  await verify(call);
  await verify(await restart());
});

test("TX-5 concurrent ACKs preserve high-water and read faults leave no cursors", async t => {
  const { call, restart, operator, grok } = await fixture(t);
  success(await call("write", create, operator));
  for (let i = 1; i <= 3; i++) {
    success(await call("write", event("next_step.set", "next-" + i, i,
      { action: "Synthetic", owner: "grok", trigger: "Synthetic" }), operator));
  }

  const firstPage = { cursor: null, limit: 1 };
  const before = success(await call("snapshot"));
  // The four writes are item ACK token, ACK cursor, item page token and page cursor.
  const failed = await call("readInbox", firstPage, grok, { failAfterPut: 4 });
  assert.equal(failed.status, 500);
  assert.equal(failed.error, "Synthetic fault after staged put");
  assert.equal(failed.access.filter(([op, key]) => op === "put" && key.startsWith(ROOT + "cursor:")).length, 2);
  assert.deepEqual(success(await call("snapshot")), before);

  const active = await restart();
  assert.deepEqual(success(await active("snapshot")), before);
  const first = success(await active("readInbox", firstPage, grok));
  const badAck = await active("ackInbox", { ackCursor: first.nextCursor }, grok);
  assert.equal(badAck.status, 403);
  assert.equal(badAck.error, "E_CURSOR_REJECTED");
  const second = success(await active("readInbox", { ...firstPage, cursor: first.nextCursor }, grok));
  assert.deepEqual([first.items[0].seq, second.items[0].seq], [1, 2]);

  const acks = [second, first, second].map(page => ({ ackCursor: page.items[0].ackCursor }));
  const results = await Promise.all(acks.map(ack => active("ackInbox", ack, grok)));
  results.forEach(success);
  const recovered = await restart();
  const inboxKey = ROOT + "inbox:grok";
  const settled = success(await recovered("snapshot"));
  assert.deepEqual(settled[inboxKey], { highWater: 2, delivered: 2, last: 4 });
  for (const ack of acks) {
    assert.deepEqual(success(await recovered("ackInbox", ack, grok)), {
      schema: "ai-office.inbox-ack.v1", synthetic: true, recipient: "grok", advanced: false,
      progressCursor: acks[0].ackCursor, pending: 2,
    });
  }
  assert.deepEqual(success(await recovered("snapshot")), settled);
  for (const cursor of [null, first.nextCursor]) {
    const remaining = success(await recovered("readInbox", { cursor, limit: 2 }, grok));
    assert.deepEqual(remaining.items.map(item => item.seq), [3, 4]);
    assert.equal(remaining.hasMore, false);
  }
});
