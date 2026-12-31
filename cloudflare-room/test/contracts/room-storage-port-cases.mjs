// The shared room storage port contract. Every adapter runs the same cases.
//
// A driver serves one empty backing store holding both rooms:
//   run(via, room, program, args, { failAfterPut, enabled })
//       -> { ok, result, error, isolate }; via 0 or 1 is a separate instance
//   probe(scope) -> { ok, error }   only tries to open a port for that scope
//   seed(entries) / snapshot()      raw backend keys, synthetic data only
//   restart()                       as real a restart as the backend allows
import assert from "node:assert/strict";
import { SCOPES } from "./room-storage-port-programs.mjs";

const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;
const GRANT = "grant:grant-syn-dot", TASK = "task:t1", IDEM = "idem:t1:1:e1";
const RECORDS = [GRANT, TASK, IDEM, "inbox:dot", "inbox:dot:1", "outbox:1:dot", "seq"];
const grant = room => ({ kind: "agent", seat: "dot", expiresAt: 2000000000000, revoked: room === "b" });
const task = title => ({
  schema: "ai-office.task.v1", synthetic: true, taskId: "t1", attempt: 1, title, assignee: "grok",
  acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn: [], reportEventId: null,
  version: 1, lastEventAt: "2030-01-01T00:00:00.000Z", state: "assigned",
});
const valueFor = (record, room) => record === GRANT ? grant(room) : record === TASK ? task("Room " + room) : "room-" + room;
const puts = room => RECORDS.map(record => ["put", record, valueFor(record, room)]);
const gets = RECORDS.map(record => ["get", record]);
const found = room => RECORDS.map(record => ({ found: true, value: valueFor(record, room) }));
const missing = RECORDS.map(() => ({ found: false, value: null }));
const OUTSIDE = Object.fromEntries([
  "office:v1:test:office-syn-a:" + GRANT, "office:v1:test:office-syn-a:" + TASK, "office:v1:test:office-syn-a:seq",
  "office:v2:production:office-syn-a:room-syn-a:seq", "office:v2:test:office-syn-b:room-syn-a:seq", "state",
].map(key => [key, "sentinel:" + key]));

async function ok(promise) {
  const response = await promise;
  assert.equal(response.ok, true, response.error);
  return response.result;
}
async function refused(promise, pattern) {
  const response = await promise;
  assert.equal(response.ok, false, JSON.stringify(response));
  assert.match(response.error, pattern);
}
const ops = (driver, room, list, extra = {}, options) => driver.run(0, room, "operations", { ops: list, ...extra }, options);
const many = (count, start) => Promise.all(Array.from({ length: count }, (_, index) => start(index % 2, index)));

export const CASES = [
  ["a missing record is not an error and reading creates nothing", async driver => {
    assert.deepEqual(await ok(ops(driver, "a", gets)), missing);
    assert.deepEqual(await driver.snapshot(), {});
    await ok(ops(driver, "a", [["put", "seq", 0]]));
    assert.deepEqual(await ok(ops(driver, "a", [["get", "seq"]])), [{ found: true, value: 0 }]);
  }],
  ["a transaction reads its own writes and put copies the value", async driver => {
    // A task is checked against storage first, so its copy must be taken before that.
    for (const [record, value] of [["inbox:dot", { items: ["first"] }], [TASK, task("first")]]) {
      assert.deepEqual(await ok(driver.run(0, "a", "copy", { record, value })), value);
      assert.deepEqual(await ok(ops(driver, "a", [["get", record]])), [{ found: true, value }]);
    }
  }],
  ["keys, other scopes and malformed names are refused and poison the transaction", async driver => {
    await driver.seed(OUTSIDE);
    for (const name of [...Object.keys(OUTSIDE), prefix("a") + "seq", prefix("b") + "seq", "task:a:b", "task:", "event:0", "grant:real"]) {
      for (const method of ["get", "put"]) {
        const list = [["put", "seq", 1], [method, name, 2], ["put", "audit-seq", 3]];
        await refused(ops(driver, "a", list), /Invalid record name/);
        await refused(ops(driver, "a", list, { swallow: true }), /Invalid record name/);
      }
    }
    assert.deepEqual(await driver.snapshot(), OUTSIDE);
  }],
  ["only an enabled synthetic test scope can be used", async driver => {
    for (const change of [{ environment: "production" }, { officeId: "office-a" }, { roomId: "synthetic-v1" },
      { roomId: "room-syn-a:task" }, { officeId: null }, { roomId: null }]) {
      await refused(driver.probe({ ...SCOPES.a, ...change }), /synthetic test office and room/);
    }
    assert.equal((await driver.probe(SCOPES.a)).ok, true);
    for (const enabled of [false, "true", 1]) {
      await refused(ops(driver, "a", puts("a"), {}, { enabled }), /E_FEATURE_DISABLED/);
    }
    assert.deepEqual(await driver.snapshot(), {});
  }],
  ["invalid values are refused and nothing is written", async driver => {
    for (const [record, value] of [[GRANT, { ...grant("a"), revoked: "false" }], [GRANT, null], [TASK, { ...task("x"), taskId: "t2" }],
      [TASK, {}], ["seq", undefined], [GRANT, undefined]]) {
      const bad = value === undefined ? ["put", record] : ["put", record, value];
      await refused(ops(driver, "a", [["put", "audit-seq", 1], bad]), /Invalid room record value/);
    }
    assert.deepEqual(await driver.snapshot(), {});
  }],
  ["damaged, bare and copied records are refused and kept as they are", async driver => {
    await ok(ops(driver, "b", puts("b")));
    // Valid envelopes from the same room, stored under another record's name.
    const otherGrant = "grant:grant-syn-other";
    await ok(ops(driver, "a", [["put", otherGrant, grant("a")]]));
    const stored = await driver.snapshot();
    for (const record of [GRANT, TASK]) {
      for (const bad of [valueFor(record, "a"), { damaged: true }, null, stored[prefix("b") + record],
        stored[prefix("a") + otherGrant]]) {
        await driver.seed({ [prefix("a") + record]: bad });
        const before = await driver.snapshot();
        await refused(ops(driver, "a", [["get", record]]), /Invalid persisted room record/);
        const write = [["put", "seq", 9], ["put", record, valueFor(record, "a")]];
        await refused(ops(driver, "a", write), /Invalid persisted room record/);
        await refused(ops(driver, "a", write, { swallow: true }), /Invalid persisted room record/);
        assert.deepEqual(await driver.snapshot(), before);
      }
    }
  }],
  ["two rooms stay apart and old data is neither read nor changed", async driver => {
    await driver.seed(OUTSIDE);
    await ok(ops(driver, "a", puts("a")));
    // Room b has no grant of its own: not the v1 one, not room a's.
    assert.deepEqual(await ok(ops(driver, "b", gets)), missing);
    await ok(ops(driver, "b", puts("b")));
    for (const room of ["a", "b"]) assert.deepEqual(await ok(ops(driver, room, gets)), found(room));
    const after = await driver.snapshot();
    for (const [key, value] of Object.entries(OUTSIDE)) assert.equal(after[key], value);
    assert.deepEqual(Object.keys(after).filter(key => !(key in OUTSIDE)).sort(),
      ["a", "b"].flatMap(room => RECORDS.map(record => prefix(room) + record)).sort());
  }],
  ["an abort, a fault after any put or a lost rejection rolls everything back", async driver => {
    await ok(ops(driver, "a", [["put", "seq", 7]]));
    const before = await driver.snapshot();
    for (let failAfterPut = 1; failAfterPut <= RECORDS.length; failAfterPut++) {
      await refused(ops(driver, "a", puts("a"), {}, { failAfterPut }), /Synthetic fault/);
      assert.deepEqual(await driver.snapshot(), before, "put " + failAfterPut);
    }
    await refused(ops(driver, "a", puts("a"), { abort: true }), /Synthetic abort/);
    // A backend failure that the program swallows still aborts.
    await refused(ops(driver, "a", puts("a"), { swallow: true }, { failAfterPut: 2 }), /Synthetic fault/);
    for (const mode of [{ swallow: true }, { unawaited: true }]) {
      await refused(ops(driver, "a", [...puts("a"), ["put", "state", 1]], mode), /Invalid record name/);
    }
    assert.deepEqual(await driver.snapshot(), before);
  }],
  ["writes that are not awaited finish inside the transaction or abort it", async driver => {
    await ok(ops(driver, "a", puts("a"), { unawaited: true }));
    assert.deepEqual(await ok(ops(driver, "a", gets)), found("a"));
    await driver.seed({ [prefix("a") + GRANT]: { damaged: true } });
    const before = await driver.snapshot();
    // The refusal is only found after reading the stored record.
    await refused(ops(driver, "a", [["put", "seq", 9], ["put", GRANT, grant("a")]], { unawaited: true }),
      /Invalid persisted room record/);
    assert.deepEqual(await driver.snapshot(), before);
  }],
  ["concurrent read-modify-write on two instances loses no update", async driver => {
    const rooms = await Promise.all(["a", "b"].map(room => many(16, via => driver.run(via, room, "increment", {}))));
    for (const results of rooms) {
      assert.equal(new Set(results.map(result => result.isolate)).size, 2);
      assert.deepEqual(results.map(result => result.result).sort((x, y) => x - y), Array.from({ length: 16 }, (_, i) => i + 1));
    }
  }],
  ["concurrent claims of one version have one winner", async driver => {
    for (const room of ["a", "b"]) await ok(ops(driver, room, [["put", TASK, task(room)]]));
    const results = await many(12, via => driver.run(via, "a", "claim", { record: TASK, expectedVersion: 1 }));
    assert.deepEqual(results.map(result => result.result).sort(), ["claimed", ...Array(11).fill("conflict")]);
    for (const [room, version] of [["a", 2], ["b", 1]]) {
      assert.equal((await ok(ops(driver, room, [["get", TASK]])))[0].value.version, version);
    }
  }],
  ["one key with the same payload commits once and another payload is a mismatch", async driver => {
    const send = (via, payload) => driver.run(via, "a", "idempotent", { record: IDEM, payload });
    const same = await many(10, via => send(via, { note: "one" }));
    assert.deepEqual(same.map(result => result.result).sort(), ["committed", ...Array(9).fill("replayed")]);
    const other = await many(4, via => send(via, { note: "two" }));
    assert.deepEqual(other.map(result => result.result), Array(4).fill("mismatch"));
    assert.deepEqual((await ok(ops(driver, "a", [["get", IDEM], ["get", "seq"]]))).map(item => item.value),
      [{ payload: { note: "one" } }, 1]);
    const racing = await many(8, (via, index) => driver.run(via, "b", "idempotent", { record: IDEM, payload: { index } }));
    assert.deepEqual(racing.map(result => result.result).sort(), ["committed", ...Array(7).fill("mismatch")]);
  }],
  ["a restart keeps committed records, isolation and damage", async driver => {
    for (const room of ["a", "b"]) await ok(ops(driver, room, puts(room)));
    await refused(ops(driver, "a", [["put", "event:1", "lost"]], { abort: true }), /Synthetic abort/);
    await driver.seed({ [prefix("a") + "task:t2"]: { damaged: true } });
    const before = await driver.snapshot();
    await driver.restart();
    assert.deepEqual(await driver.snapshot(), before);
    for (const via of [0, 1]) {
      for (const room of ["a", "b"]) assert.deepEqual(await ok(driver.run(via, room, "operations", { ops: gets })), found(room));
    }
    assert.deepEqual(await ok(ops(driver, "a", [["get", "event:1"]])), [{ found: false, value: null }]);
    await refused(ops(driver, "a", [["get", "task:t2"]]), /Invalid persisted room record/);
  }],
];
