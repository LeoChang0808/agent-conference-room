// Real local workerd acceptance for the trusted-context gate. Synthetic data,
// loopback only, cf and telemetry off.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const LAYOUTS = ["per-room", "shared"];
const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;
const write = (type, expectedVersion, payload = {}, eventId = "e" + expectedVersion) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId, expectedVersion, type, payload });
const created = title => write("task.created", 0,
  { title, assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
const V1 = {
  "office:v1:test:office-syn-a:grant:grant-syn-dot": { kind: "agent", seat: "dot", expiresAt: 2000000000000, revoked: false },
  "office:v1:test:office-syn-a:task:t": { marker: "v1" },
  "office:v1:test:office-syn-a:seq": 41,
};

async function fixture(t) {
  const persist = await mkdtemp(join(tmpdir(), "office-s2-room-gate-"));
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
        name: "office-room-gate-fixture",
        compatibilityDate: "2026-12-17",
        rootPath: fileURLToPath(new URL("../", import.meta.url)),
        modules: [
          "test/fixtures/office-room-auth-task-worker.mjs",
          "src/office-room-auth-task-fixture.mjs",
          "src/office-auth-fixture.mjs",
          "src/office-room-task-fixture.mjs",
          "src/office-room-task-service.mjs",
          "src/office-task-model.mjs",
          "src/office-room-storage-fixture.mjs",
          "src/office-room-storage-port.mjs",
        ].map(path => ({ type: "ESModule", path })),
        durableObjects: { ROOMS: { className: "SyntheticRoomGate", useSQLite: true } },
      }],
    }));
  }

  async function call(layout, room, action, body = {}) {
    const response = await mf.dispatchFetch("http://room-gate-fixture.invalid/", {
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
  for (const session of ["operator", "dot", "grok", "claude"]) success(await call(layout, room, "grant", { session }));
}
const snapshot = async (call, layout, room) => success(await call(layout, room, "snapshot"));

test("forged contexts and a disabled gate open no transaction", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    await joinRoom(call, layout, "a");
    const before = await snapshot(call, layout, "a");
    const calls = {
      write: created("No"), readTask: { taskId: "t" }, readEvent: { taskId: "t", attempt: 1, eventId: "e0" },
      readInbox: { cursor: null, limit: 5 }, ackInbox: { ackCursor: "ack_x" },
    };
    for (const [action, input] of Object.entries(calls)) {
      for (const forge of ["none", "json", "clone", "proxy", "principal", "foreign", "otherRoom", "malformed"]) {
        const response = failure(await call(layout, "a", action, { session: "dot", input, forge }), "E_FORBIDDEN");
        assert.deepEqual(response.log, { transactions: 0, keys: [] }, `${action} ${forge}`);
      }
      const off = failure(await call(layout, "a", action, { session: "dot", input, enabled: false }), "E_FEATURE_DISABLED");
      assert.deepEqual(off.log, { transactions: 0, keys: [] });
    }
    assert.deepEqual(await snapshot(call, layout, "a"), before);
  }
});

test("rooms stay apart, the cursor works for its own seat, and v1 is never touched", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    success(await call(layout, "a", "seed", { entries: V1 }));
    for (const room of ["a", "b"]) {
      await joinRoom(call, layout, room);
      const response = await call(layout, room, "write", { session: "dot", input: created(room) });
      assert.equal(success(response).event.seq, 1);
      assert(response.log.keys.every(key => key.startsWith(prefix(room))));
      assert.deepEqual(success(await call(layout, room, "write", { session: "dot", input: created(room) })), response.result);
    }
    const inbox = async room => success(await call(layout, room, "readInbox", { session: "claude", input: { cursor: null, limit: 5 } }));
    const { ackCursor } = (await inbox("a")).items[0];
    const ack = (room, session) => call(layout, room, "ackInbox", { session, input: { ackCursor } });
    failure(await ack("b", "claude"), "E_CURSOR_REJECTED");
    failure(await ack("a", "dot"), "E_CURSOR_REJECTED");
    assert.equal(success(await ack("a", "claude")).advanced, true);
    assert.equal((await inbox("b")).items.length, 1);
    const after = await snapshot(call, layout, "a");
    for (const [key, value] of Object.entries(V1)) assert.deepEqual(after[key], value);
  }
});

test("request JSON cannot choose the session, the role or the room", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    for (const room of ["a", "b"]) await joinRoom(call, layout, room);
    success(await call(layout, "a", "write", { session: "dot", input: created("A") }));
    // In the shared layout one object holds both rooms, so compare room b's own keys.
    const roomB = async () => Object.fromEntries(
      Object.entries(await snapshot(call, layout, "b")).filter(([key]) => key.startsWith(prefix("b"))));
    const untouched = await roomB();
    for (const field of ["context", "actor", "seat", "grantRef", "roomId", "partition"]) {
      const input = { ...write("task.acknowledged", 1), [field]: "x" };
      const response = await call(layout, "a", "write", { session: "claude", input, partition: "forged" });
      assert.equal(response.status, 500, field);
      assert.equal(response.error, "E_INVALID_REQUEST", field);
    }
    failure(await call(layout, "a", "write", { session: "grok", input: write("task.acknowledged", 1) }), "E_FORBIDDEN");
    success(await call(layout, "a", "write", { session: "claude", input: write("task.acknowledged", 1) }));
    assert.deepEqual(await roomB(), untouched);
  }
});

test("a write is wholly before or wholly after its grant is revoked", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    await joinRoom(call, layout, "a");
    success(await call(layout, "a", "write", { session: "dot", input: created("A") }));
    const [, ...raced] = await Promise.all([
      call(layout, "a", "revoke", { session: "claude" }).then(success),
      ...Array.from({ length: 20 }, (_, i) => call(layout, "a", "write", {
        session: "claude", input: write("progress.posted", 1, { done: "a", current: "b", nextCheckpoint: "c" }, "p" + i),
      })),
    ]);
    // All carry the same expected version, so at most one can commit.
    assert(raced.filter(response => response.status === 200).length <= 1);
    for (const response of raced) {
      if (response.status !== 200) assert(["E_FORBIDDEN", "E_VERSION_CONFLICT"].includes(response.error), response.error);
    }
    failure(await call(layout, "a", "write", { session: "claude", input: write("task.acknowledged", 2, {}, "late") }), "E_FORBIDDEN");
    const stored = await snapshot(call, layout, "a");
    assert.equal(stored[prefix("a") + "seq"], 1 + raced.filter(response => response.status === 200).length);
  }
});

test("a fresh workerd instance keeps the grant records as the only truth", async t => {
  const { call, restart } = await fixture(t);
  for (const layout of LAYOUTS) {
    await joinRoom(call, layout, "a");
    success(await call(layout, "a", "write", { session: "dot", input: created("A") }));
    success(await call(layout, "a", "revoke", { session: "dot" }));
  }
  await restart();
  for (const layout of LAYOUTS) {
    failure(await call(layout, "a", "readTask", { session: "dot", input: { taskId: "t" } }), "E_FORBIDDEN");
    assert.equal(success(await call(layout, "a", "readTask", { session: "claude", input: { taskId: "t" } })).title, "A");
    failure(await call(layout, "b", "readTask", { session: "claude", input: { taskId: "t" } }), "E_FORBIDDEN");
  }
});
