// Real local workerd acceptance for the S1 model over v2 room partitions.
// Synthetic data, loopback only, cf and telemetry off.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const LAYOUTS = ["per-room", "shared"];
const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;
const write = (taskId, type, expectedVersion, eventId, payload) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
const create = (title, taskId = "t", eventId = "e0", dependsOn = []) => write(taskId, "task.created", 0, eventId,
  { title, assignee: "grok", acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn });
const SENTINELS = {
  "office:v1:test:office-syn-a:grant:grant-syn-only-v1": { kind: "agent", seat: "dot", expiresAt: 2000000000000, revoked: false },
  "office:v1:test:office-syn-a:task:t": { marker: "v1" },
  "office:v1:test:office-syn-a:seq": 41,
};

async function fixture(t) {
  const persist = await mkdtemp(join(tmpdir(), "office-s2-room-task-"));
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
        name: "office-room-task-fixture",
        compatibilityDate: "2026-12-17",
        rootPath: fileURLToPath(new URL("../", import.meta.url)),
        modules: [
          "test/fixtures/office-room-task-worker.mjs",
          "src/office-room-task-fixture.mjs",
          "src/office-auth-fixture.mjs",
          "src/office-room-task-service.mjs",
          "src/office-task-model.mjs",
          "src/office-room-storage-fixture.mjs",
          "src/office-room-storage-port.mjs",
        ].map(path => ({ type: "ESModule", path })),
        durableObjects: { ROOMS: { className: "SyntheticRoomTasks", useSQLite: true } },
      }],
    }));
  }

  async function call(layout, room, action, body = {}) {
    const response = await mf.dispatchFetch("http://room-task-fixture.invalid/", {
      method: "POST",
      body: JSON.stringify({ layout, room, action, ...body }),
    });
    return { status: response.status, ...await response.json() };
  }
  await start();
  return { call, restart: start };
}

function success(response) {
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.result;
}
function failure(response, error) {
  assert.equal(response.status, 500, JSON.stringify(response));
  assert.equal(response.error, error);
  return response;
}
async function joinRoom(call, layout, room) {
  for (const actor of ["operator", "dot", "grok"]) success(await call(layout, room, "putGrant", { actor }));
}
const snapshot = async (call, layout, room) => success(await call(layout, room, "snapshot"));
const withoutAudit = entries => Object.fromEntries(Object.entries(entries).filter(([key]) => !key.includes(":audit")));

test("both rooms run the same dependent tasks independently and write only their own v2 keys", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    success(await call(layout, "a", "seed", { entries: SENTINELS }));
    for (const room of ["a", "b"]) {
      await joinRoom(call, layout, room);
      const run = async (actor, ...args) => call(layout, room, "write", { actor, input: write(...args) });
      success(await call(layout, room, "write", { actor: "dot", input: create("Base " + room, "base", "b0") }));
      const next = create("Next", "next", "n0", [{ taskId: "base", needs: "Base verified" }]);
      assert.equal(success(await call(layout, room, "write", { actor: "dot", input: next })).event.seq, 2);
      success(await run("grok", "next", "task.acknowledged", 1, "n1", {}));
      failure(await run("grok", "next", "task.started", 2, "early", {}), "E_DEPENDENCY_NOT_READY");
      success(await run("grok", "base", "task.acknowledged", 1, "b1", {}));
      success(await run("grok", "base", "task.started", 2, "b2", {}));
      success(await run("grok", "base", "task.reported", 3, "b3",
        { checklist: [{ criterionId: "c1", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] }));
      success(await run("dot", "base", "task.verified", 4, "b4", { schema: "ai-office.verification.v1", synthetic: true,
        reportEventId: "b3", checks: [{ criterionId: "c1", result: "pass", method: "Compare" }] }));
      success(await run("grok", "next", "task.started", 2, "n2", {}));
      const task = await call(layout, room, "readTask", { actor: "dot", input: { taskId: "base" } });
      assert.equal(success(task).title, "Base " + room);
      assert(task.access.every(([, key]) => key.startsWith(prefix(room))));
    }
    const keys = Object.keys(await snapshot(call, layout, "a")).filter(key => !Object.hasOwn(SENTINELS, key));
    const mine = layout === "shared" ? ["a", "b"] : ["a"];
    assert(keys.every(key => mine.some(room => key.startsWith(prefix(room)))), keys.join());
    const after = await snapshot(call, layout, "a");
    for (const [key, value] of Object.entries(SENTINELS)) assert.deepEqual(after[key], value);
  }
});

test("idempotency, inbox positions and cursors are per room", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    for (const room of ["a", "b"]) await joinRoom(call, layout, room);
    const input = create("A");
    const first = success(await call(layout, "a", "write", { actor: "dot", input }));
    assert.deepEqual(success(await call(layout, "a", "write", { actor: "dot", input })), first);
    failure(await call(layout, "a", "write", { actor: "dot", input: create("B") }), "E_IDEMPOTENCY_MISMATCH");
    assert.equal(success(await call(layout, "b", "write", { actor: "dot", input: create("B") })).event.seq, 1);
    success(await call(layout, "a", "write", { actor: "dot", input: create("Second", "u", "u0") }));
    const page = async room => success(await call(layout, room, "readInbox", { actor: "grok", input: { cursor: null, limit: 1 } }));
    const a = await page("a"), b = await page("b");
    assert.deepEqual([a.items[0].seq, a.hasMore, b.items[0].seq, b.hasMore], [1, true, 1, false]);
    const ack = (room, ackCursor) => call(layout, room, "ackInbox", { actor: "grok", input: { ackCursor } });
    failure(await ack("b", a.items[0].ackCursor), "E_CURSOR_REJECTED");
    failure(await ack("a", "ack_" + "-".repeat(36)), "E_CURSOR_REJECTED");
    failure(await call(layout, "b", "readInbox", { actor: "grok", input: { cursor: a.nextCursor, limit: 1 } }), "E_CURSOR_REJECTED");
    assert.equal(success(await ack("a", a.items[0].ackCursor)).pending, 1);
    assert.equal(success(await ack("b", b.items[0].ackCursor)).pending, 0);
    failure(await call(layout, "b", "write", { actor: "dot", input: create("V", "v", "v0", [{ taskId: "u", needs: "x" }]) }),
      "E_DEPENDENCY_NOT_FOUND");
  }
});

test("grants do not cross rooms and a wrong room claim is refused", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    success(await call(layout, "a", "seed", { entries: SENTINELS }));
    success(await call(layout, "a", "putGrant", { actor: "dot", grant: { grantRef: "grant-syn-shared" } }));
    success(await call(layout, "b", "putGrant", { actor: "grok", grant: { grantRef: "grant-syn-shared" } }));
    success(await call(layout, "a", "putGrant", { actor: "operator" }));
    const shared = { grantRef: "grant-syn-shared" };
    success(await call(layout, "a", "write", { actor: "dot", claim: shared, input: create("A") }));
    const before = withoutAudit(await snapshot(call, layout, "a"));
    const beforeB = withoutAudit(await snapshot(call, layout, "b"));
    for (const [room, actor, claim] of [
      ["b", "dot", shared], ["a", "grok", shared], ["b", "operator", {}],
      ["a", "operator", { roomId: "room-syn-b" }], ["b", "operator", { roomId: "room-syn-a" }],
      ["a", "operator", { officeId: "office-syn-b" }], ["a", "operator", { grantRef: "grant-syn-only-v1" }],
      ["a", "operator", { grantRef: "grant-syn-a:b" }],
    ]) {
      failure(await call(layout, room, "write", { actor, claim, input: create("No", "no", "no0") }), "E_FORBIDDEN");
      failure(await call(layout, room, "readTask", { actor, claim, input: { taskId: "t" } }), "E_FORBIDDEN");
    }
    assert.deepEqual(withoutAudit(await snapshot(call, layout, "a")), before);
    assert.deepEqual(withoutAudit(await snapshot(call, layout, "b")), beforeB);

    const copied = (await snapshot(call, layout, "a"))[prefix("a") + "grant:grant-syn-operator"];
    success(await call(layout, "b", "seed", { entries: { [prefix("b") + "grant:grant-syn-operator"]: copied } }));
    const seeded = await snapshot(call, layout, "b");
    failure(await call(layout, "b", "write", { actor: "operator", input: create("No", "no", "no0") }), "Invalid persisted room record");
    assert.deepEqual(await snapshot(call, layout, "b"), seeded);
  }
});

test("a write is wholly before or wholly after a revocation", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    await joinRoom(call, layout, "a");
    success(await call(layout, "a", "write", { actor: "dot", input: create("Before") }));
    const [, ...raced] = await Promise.all([
      call(layout, "a", "revoke", { actor: "dot" }).then(success),
      ...Array.from({ length: 20 }, (_, i) => call(layout, "a", "write", { actor: "dot", input: create("R", "r" + i, "r" + i) })),
    ]);
    const stored = await snapshot(call, layout, "a");
    for (const [i, response] of raced.entries()) {
      if (response.status === 200) assert.equal(stored[prefix("a") + "task:r" + i].value.version, 1);
      else {
        failure(response, "E_FORBIDDEN");
        assert.equal(stored[prefix("a") + "task:r" + i], undefined);
      }
    }
    assert.equal(stored[prefix("a") + "seq"], 1 + raced.filter(response => response.status === 200).length);
    assert.equal(stored[prefix("a") + "task:t"].value.title, "Before");
    failure(await call(layout, "a", "write", { actor: "dot", input: create("Before") }), "E_FORBIDDEN");
    failure(await call(layout, "a", "write", { actor: "dot", input: create("After", "after", "a0") }), "E_FORBIDDEN");
  }
});

test("a fault after any put of a model write rolls all of it back", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    for (const room of ["a", "b"]) await joinRoom(call, layout, room);
    const input = create("T");
    const count = response => response.access.filter(([method]) => method === "put").length;
    const probe = await call(layout, "b", "write", { actor: "dot", input });
    success(probe);
    assert(count(probe) >= 7, String(count(probe)));
    const before = await snapshot(call, layout, "a");
    for (let failAfterPut = 1; failAfterPut <= count(probe); failAfterPut++) {
      failure(await call(layout, "a", "write", { actor: "dot", input, failAfterPut }), "Synthetic fault after staged put");
      assert.deepEqual(await snapshot(call, layout, "a"), before, `${layout} put ${failAfterPut}`);
    }
    assert.equal(success(await call(layout, "a", "write", { actor: "dot", input })).event.seq, 1);
  }
});

test("a fresh workerd instance keeps tasks, idempotency, cursors and revocation", async t => {
  const { call, restart } = await fixture(t);
  const kept = {};
  for (const layout of LAYOUTS) {
    for (const room of ["a", "b"]) await joinRoom(call, layout, room);
    const first = success(await call(layout, "a", "write", { actor: "dot", input: create("A") }));
    const page = success(await call(layout, "a", "readInbox", { actor: "grok", input: { cursor: null, limit: 5 } }));
    success(await call(layout, "a", "revoke", { actor: "operator" }));
    kept[layout] = { first, ackCursor: page.items[0].ackCursor };
  }
  await restart();
  for (const layout of LAYOUTS) {
    const { first, ackCursor } = kept[layout];
    assert.deepEqual(success(await call(layout, "a", "write", { actor: "dot", input: create("A") })), first);
    assert.equal(success(await call(layout, "a", "ackInbox", { actor: "grok", input: { ackCursor } })).pending, 0);
    failure(await call(layout, "a", "readTask", { actor: "operator", input: { taskId: "t" } }), "E_FORBIDDEN");
    failure(await call(layout, "b", "readTask", { actor: "dot", input: { taskId: "t" } }), "E_TASK_NOT_FOUND");
  }
});
