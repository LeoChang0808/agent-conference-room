// Real local workerd acceptance for the v2 room storage fixture. Synthetic data,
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
const RECORDS = ["grant:grant-syn-dot", "task:t1", "idem:t1:1:e1", "inbox:dot", "inbox:dot:1", "seq"];
const task = title => ({
  schema: "ai-office.task.v1", synthetic: true, taskId: "t1", attempt: 1, title, assignee: "grok",
  acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn: [], reportEventId: null,
  version: 1, lastEventAt: "2030-01-01T00:00:00.000Z", state: "assigned",
});
const valueFor = (record, room) => record.startsWith("task:") ? task("Room " + room)
  : record.startsWith("grant:") ? { kind: "agent", seat: "dot", expiresAt: 2000000000000, revoked: room === "b" }
  : "room-" + room;
const puts = room => RECORDS.map(record => ["put", record, valueFor(record, room)]);
const gets = RECORDS.map(record => ["get", record]);
const expected = room => RECORDS.map(record => valueFor(record, room));
const SENTINELS = Object.fromEntries([
  "office:v1:test:office-syn-a:task:t1", "office:v1:test:office-syn-a:seq",
  "office:v2:production:office-syn-a:room-syn-a:seq", "state", "room:fake", "human:fake",
].map(key => [key, "sentinel:" + key]));

async function fixture(t) {
  const persist = await mkdtemp(join(tmpdir(), "office-s2-room-"));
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
        name: "office-room-fixture",
        compatibilityDate: "2026-12-17",
        rootPath: fileURLToPath(new URL("../", import.meta.url)),
        modules: [
          "test/fixtures/office-room-storage-worker.mjs",
          "src/office-room-storage-fixture.mjs",
          "src/office-room-storage-port.mjs",
        ].map(path => ({ type: "ESModule", path })),
        durableObjects: { ROOMS: { className: "SyntheticRoomStore", useSQLite: true } },
      }],
    }));
  }

  async function call(layout, room, action, body = {}) {
    const response = await mf.dispatchFetch("http://room-fixture.invalid/", {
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
function failure(response, pattern) {
  assert.equal(response.status, 500, JSON.stringify(response));
  assert.match(response.error, pattern);
  return response;
}

test("the server derives the object name: one object per room, or one shared", async t => {
  const { call } = await fixture(t);
  const id = async (layout, room, body) => success(await call(layout, room, "id", body));
  assert.notEqual(await id("per-room", "a"), await id("per-room", "b"));
  assert.equal(await id("shared", "a"), await id("shared", "b"));
  assert.notEqual(await id("shared", "a"), await id("per-room", "a"));
  // A partition or name supplied by the request is ignored.
  const forged = { partition: { environment: "test", officeId: "office-syn-a", roomId: "room-syn-b" }, name: "x" };
  assert.equal(await id("per-room", "a", forged), await id("per-room", "a"));
  const written = await call("per-room", "a", "run", { ...forged, ops: [["put", "seq", 1]] });
  success(written);
  assert.deepEqual(written.access, [["put", prefix("a") + "seq"]]);
});

test("two real objects keep identical record names apart", async t => {
  const { call } = await fixture(t);
  success(await call("per-room", "a", "run", { ops: puts("a") }));
  assert.deepEqual(success(await call("per-room", "b", "run", { ops: gets })), RECORDS.map(() => null));
  success(await call("per-room", "b", "run", { ops: puts("b") }));
  for (const room of ["a", "b"]) {
    assert.deepEqual(success(await call("per-room", room, "run", { ops: gets })), expected(room));
    const keys = Object.keys(success(await call("per-room", room, "snapshot")));
    assert.deepEqual(keys.sort(), RECORDS.map(record => prefix(room) + record).sort());
  }
});

test("one shared object still isolates rooms and leaves old and foreign keys alone", async t => {
  const { call } = await fixture(t);
  success(await call("shared", "a", "seed", { entries: SENTINELS }));
  success(await call("shared", "a", "run", { ops: puts("a") }));
  assert.deepEqual(success(await call("shared", "b", "run", { ops: gets })), RECORDS.map(() => null));
  success(await call("shared", "b", "run", { ops: puts("b") }));
  for (const room of ["a", "b"]) {
    const read = await call("shared", room, "run", { ops: gets });
    assert.deepEqual(success(read), expected(room));
    assert(read.access.every(([, key]) => key.startsWith(prefix(room))));
  }
  const after = success(await call("shared", "a", "snapshot"));
  assert.equal(Object.keys(after).length, Object.keys(SENTINELS).length + 2 * RECORDS.length);
  for (const [key, value] of Object.entries(SENTINELS)) assert.equal(after[key], value);
});

test("v1, other room and malformed names, and a disabled adapter, reach no storage", async t => {
  const { call } = await fixture(t);
  const names = [...Object.keys(SENTINELS), prefix("b") + "seq", prefix("a") + "seq", "task:a:b", "task:", "event:0"];
  for (const layout of LAYOUTS) {
    for (const name of names) {
      for (const method of ["get", "put"]) {
        const response = failure(await call(layout, "a", "run", { ops: [[method, name, 1]] }), /Invalid record name/);
        assert.deepEqual(response.access, []);
      }
    }
    const disabled = failure(await call(layout, "a", "run", { ops: puts("a"), enabled: false }), /E_FEATURE_DISABLED/);
    assert.deepEqual(disabled.access, []);
    assert.deepEqual(success(await call(layout, "a", "snapshot")), {});
  }
});

test("damaged and copied records are refused and stay unchanged", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    success(await call(layout, "b", "run", { ops: puts("b") }));
    const fromB = success(await call(layout, "b", "snapshot"));
    for (const record of ["grant:grant-syn-dot", "task:t1"]) {
      // A bare value, a damaged envelope and room B's envelope copied into room A.
      for (const stored of [valueFor(record, "a"), { damaged: true }, fromB[prefix("b") + record]]) {
        success(await call(layout, "a", "seed", { entries: { [prefix("a") + record]: stored } }));
        const before = success(await call(layout, "a", "snapshot"));
        failure(await call(layout, "a", "run", { ops: [["get", record]] }), /Invalid persisted room record/);
        const write = [["put", "seq", 9], ["put", record, valueFor(record, "a")]];
        failure(await call(layout, "a", "run", { ops: write }), /Invalid persisted room record/);
        failure(await call(layout, "a", "run", { ops: write, swallow: true }), /Invalid persisted room record/);
        assert.deepEqual(success(await call(layout, "a", "snapshot")), before);
      }
    }
  }
});

test("a fault after any put, an abort or a swallowed rejection rolls everything back", async t => {
  const { call } = await fixture(t);
  for (const layout of LAYOUTS) {
    success(await call(layout, "a", "run", { ops: [["put", "seq", 7]] }));
    const before = success(await call(layout, "a", "snapshot"));
    for (let failAfterPut = 1; failAfterPut <= RECORDS.length; failAfterPut++) {
      failure(await call(layout, "a", "run", { ops: puts("a"), failAfterPut }), /Synthetic fault/);
      assert.deepEqual(success(await call(layout, "a", "snapshot")), before, `${layout} put ${failAfterPut}`);
    }
    failure(await call(layout, "a", "run", { ops: puts("a"), abort: true }), /Synthetic abort/);
    failure(await call(layout, "a", "run", { ops: [...puts("a"), ["put", "state", 1]], swallow: true }), /Invalid record name/);
    assert.deepEqual(success(await call(layout, "a", "snapshot")), before);
  }
});

test("a fresh workerd instance keeps committed records, isolation and damage", async t => {
  const { call, restart } = await fixture(t);
  const before = {};
  for (const layout of LAYOUTS) {
    for (const room of ["a", "b"]) success(await call(layout, room, "run", { ops: puts(room) }));
    failure(await call(layout, "a", "run", { ops: [["put", "event:1", "lost"]], abort: true }), /Synthetic abort/);
    success(await call(layout, "a", "seed", { entries: { [prefix("a") + "task:t2"]: { damaged: true } } }));
    for (const room of ["a", "b"]) before[layout + room] = success(await call(layout, room, "snapshot"));
  }
  await restart();
  for (const layout of LAYOUTS) {
    for (const room of ["a", "b"]) {
      assert.deepEqual(success(await call(layout, room, "snapshot")), before[layout + room]);
      assert.deepEqual(success(await call(layout, room, "run", { ops: gets })), expected(room));
    }
    assert.deepEqual(success(await call(layout, "a", "run", { ops: [["get", "event:1"]] })), [null]);
    failure(await call(layout, "a", "run", { ops: [["get", "task:t2"]] }), /Invalid persisted room record/);
  }
});

test("concurrent read-modify-write loses no update and one version claim wins", async t => {
  const { call } = await fixture(t);
  const sorted = results => results.map(success).sort((x, y) => x - y);
  const count = Array.from({ length: 25 }, (_, index) => index + 1);
  for (const layout of LAYOUTS) {
    const rooms = await Promise.all(["a", "b"].map(room => Promise.all(count.map(() => call(layout, room, "increment")))));
    for (const results of rooms) assert.deepEqual(sorted(results), count);
    for (const room of ["a", "b"]) success(await call(layout, room, "run", { ops: [["put", "task:t1", task(room)]] }));
    const claims = await Promise.all(Array.from({ length: 20 }, () =>
      call(layout, "a", "claim", { record: "task:t1", expectedVersion: 1 })));
    const outcomes = claims.map(success);
    assert.equal(outcomes.filter(outcome => outcome === "claimed").length, 1);
    assert.equal(outcomes.filter(outcome => outcome === "conflict").length, 19);
    for (const [room, version] of [["a", 2], ["b", 1]]) {
      assert.equal(success(await call(layout, room, "run", { ops: [["get", "task:t1"]] }))[0].version, version);
    }
  }
});
