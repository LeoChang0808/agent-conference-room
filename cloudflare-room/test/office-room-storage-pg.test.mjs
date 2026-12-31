// Connection discipline of the PostgreSQL adapter against a scripted pool. This
// says nothing about SQL behaviour; only the .integration test uses a database.
import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { createPortablePgReadinessProbe } from "../src/portable-api-pg-readiness.mjs";
import { SCOPES } from "./contracts/room-storage-port-programs.mjs";

/** `answer(verb)` may throw or return a result for that statement. */
function scripted(answer = () => undefined) {
  const log = { connects: 0, statements: [], releases: [], listeners: 0 };
  const client = {
    async query(text, values) {
      const verb = text.trim().split(/\s+/).slice(0, 2).join(" ");
      log.statements.push({ verb, text, values });
      return await answer(verb) ?? { command: verb.split(" ")[0], rowCount: 1, rows: verb === "SELECT 1" ? [{}] : [] };
    },
    on() { log.listeners++; },
    off() { log.listeners--; },
    release(destroy) { log.releases.push(destroy); },
  };
  const pool = { async connect() { log.connects++; return client; } };
  return { log, pool, port: createPgRoomStoragePort({ pool, ...SCOPES.a, enabled: true }) };
}
const verbs = log => log.statements.map(statement => statement.verb);
const boom = name => () => { throw new Error("boom " + name); };
const on = (match, fail) => verb => verb.startsWith(match) ? fail() : undefined;

test("one client runs the whole transaction and goes back to the pool", async () => {
  const { log, port } = scripted();
  await port.transaction(tx => tx.put("seq", 1));
  assert.deepEqual(verbs(log), ["BEGIN ISOLATION", "SET LOCAL", "SET LOCAL", "SET LOCAL", "SET LOCAL",
    "INSERT INTO", "SELECT 1", "INSERT INTO", "COMMIT"]);
  assert.equal(log.connects, 1);
  assert.deepEqual(log.releases, [false]);
  assert.equal(log.listeners, 0);
  assert.match(log.statements[0].text, /READ COMMITTED/);
  assert.equal(log.statements[1].text, "SET LOCAL synchronous_commit = on");
  assert.match(log.statements[6].text, /FOR UPDATE$/);
});

test("scope and record travel as parameters, never as SQL", async () => {
  const { log, port } = scripted();
  await port.transaction(async tx => {
    await tx.get("inbox:dot");
    await tx.put("inbox:dot", "'; DROP TABLE x; --");
  });
  for (const { text } of log.statements) assert.doesNotMatch(text, /office-syn|room-syn|inbox|DROP/);
  assert.deepEqual(log.statements.at(-2).values, ["test", "office-syn-a", "room-syn-a", "inbox:dot", "\"'; DROP TABLE x; --\""]);
});

test("disabled or wrongly scoped ports never connect", async () => {
  const { log, pool } = scripted();
  await assert.rejects(createPgRoomStoragePort({ pool, ...SCOPES.a }).transaction(async () => {}), { code: "E_FEATURE_DISABLED" });
  assert.throws(() => createPgRoomStoragePort({ pool, ...SCOPES.a, environment: "production" }), /synthetic test/);
  assert.throws(() => createPgRoomStoragePort({ ...SCOPES.a, enabled: true }), /injected pool/);
  assert.equal(log.connects, 0);
});

test("a failed statement or aborted work rolls back and keeps the first error", async () => {
  for (const match of ["BEGIN", "SET LOCAL", "INSERT INTO", "SELECT 1", "SELECT value::text"]) {
    const { log, port } = scripted(on(match, boom(match)));
    await assert.rejects(port.transaction(tx => tx.get("seq")), { message: "boom " + match });
    assert.equal(verbs(log).at(-1), "ROLLBACK");
    assert.ok(!verbs(log).includes("COMMIT"));
    assert.deepEqual(log.releases, [false]);
    assert.equal(log.listeners, 0);
  }
});

test("a failed rollback destroys the connection and keeps the first error", async () => {
  const { log, port } = scripted(on("ROLLBACK", boom("rollback")));
  await assert.rejects(port.transaction(async () => { throw new Error("work"); }), { message: "work" });
  assert.deepEqual(log.releases, [true]);
});

test("a commit without an answer is unknown, destroyed and not retried", async () => {
  const { log, port } = scripted(on("COMMIT", boom("commit")));
  let runs = 0;
  await assert.rejects(port.transaction(async () => { runs++; }),
    error => error.code === "E_COMMIT_UNKNOWN" && error.cause.message === "boom commit");
  assert.equal(runs, 1);
  assert.equal(verbs(log).filter(verb => verb === "COMMIT").length, 1);
  assert.deepEqual(log.releases, [true]);
});

test("a commit answered with ROLLBACK is not reported as success", async () => {
  const { port } = scripted(verb => verb === "COMMIT" ? { command: "ROLLBACK", rows: [] } : undefined);
  await assert.rejects(port.transaction(async () => "done"), { code: "E_NOT_COMMITTED" });
});

test("a missing lock row or an unwritten put aborts", async () => {
  const unlocked = scripted(verb => verb === "SELECT 1" ? { rows: [] } : undefined);
  let runs = 0;
  await assert.rejects(unlocked.port.transaction(async () => { runs++; }), { code: "E_ROOM_LOCK" });
  assert.equal(runs, 0);
  let inserts = 0;
  const unwritten = scripted(verb => verb === "INSERT INTO" && ++inserts === 2 ? { rowCount: 0, rows: [] } : undefined);
  await assert.rejects(unwritten.port.transaction(tx => tx.put("seq", 1)), { code: "E_ROOM_WRITE" });
  assert.equal(verbs(unwritten.log).at(-1), "ROLLBACK");
});

function faultClient(query) {
  const releases = [];
  const client = Object.assign(new EventEmitter(), {
    query,
    release(destroy) {
      releases.push(destroy);
      if (destroy) this.emit("error", new Error("Disconnect during destruction"));
    },
  });
  return { client, releases, pool: { async connect() { return client; } } };
}

test("destroyed transaction keeps its error guard and preserves the original query error", async () => {
  const original = new Error("Commit response lost");
  const { client, pool, releases } = faultClient(async sql => {
    if (sql === "COMMIT") throw original;
    return { rows: [{}] };
  });
  const port = createPgRoomStoragePort({ pool, ...SCOPES.a, enabled: true });
  await assert.rejects(port.transaction(() => {}), error => error.code === "E_COMMIT_UNKNOWN" && error.cause === original);
  client.emit("error", new Error("Late disconnect after release"));
  assert.deepEqual(releases, [true]);
});

test("destroyed readiness checkout keeps its error guard and fails closed", async () => {
  const { client, pool, releases } = faultClient(async () => { throw new Error("Catalog unavailable"); });
  assert.equal(await createPortablePgReadinessProbe({ pool })(), false);
  client.emit("error", new Error("Late disconnect after release"));
  assert.deepEqual(releases, [true]);
});

test("readiness abort destroys a pending query once and ignores its eventual rejection", async () => {
  let enter, rejectQuery;
  const entered = new Promise(resolve => { enter = resolve; });
  const sql = [];
  const { client, pool, releases } = faultClient(async statement => {
    sql.push(statement);
    if (statement.startsWith("\nWITH relations")) {
      return new Promise((_resolve, reject) => {
        rejectQuery = reject;
        enter();
      });
    }
    return { rows: [] };
  });
  const controller = new AbortController();
  const pending = createPortablePgReadinessProbe({ pool })({ signal: controller.signal });
  await entered;
  controller.abort();
  // Always settle the fake query when done, even if cancellation regressions fail.
  try {
    assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve("still pending")))]), false);
    assert.deepEqual(releases, [true]);
    client.emit("error", new Error("Late disconnect after abort"));
  } finally {
    rejectQuery(new Error("Original query finally rejected"));
    await pending;
  }
  assert.equal(sql.length, 3);
  assert.deepEqual(releases, [true]);
});

test("a checkout granted after readiness abort returns unused without destroying it", async () => {
  let checkout;
  const acquired = new Promise(resolve => { checkout = resolve; });
  const { client, releases } = faultClient(() => assert.fail("Aborted checkout must not run SQL"));
  const controller = new AbortController();
  const probe = createPortablePgReadinessProbe({ pool: { connect: () => acquired } });
  const pending = probe({ signal: controller.signal });
  controller.abort();
  checkout(client);
  assert.equal(await pending, false);
  assert.deepEqual(releases, [false]);
  assert.equal(client.listenerCount("error"), 0);
});
