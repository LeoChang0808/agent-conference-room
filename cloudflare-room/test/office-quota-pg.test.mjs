import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createSyntheticQuotaPgIngest, createSyntheticQuotaPgView } from "../src/office-quota-pg.mjs";

const scope = { environment: "test", officeId: "office-syn-a", workspace: "personal",
  accountId: "account-syn-a", connectionId: "connection-syn-a", provider: "provider-syn-a",
  seat: "dot", billing: "subscription", poolId: "pool-syn-a" };
const unknown = { synthetic: true, status: "unknown", windows: [] };
const observedAt = "2030-01-01T04:00:00+08:00";
const record = (fields = {}) => ({ readingId: "reading-a", unit: "percent", limit: 100, remaining: 40,
  observedAt, staleAfter: "2030-01-01T05:00:00+08:00", resetKind: "rolling", resetsAt: "2030-01-01T04:45:00+08:00", ...fields });
const row = (source_kind, fields, window_id = "short") => ({ window_id, source_kind, reading: JSON.stringify(record(fields)) });

function fixture(rows, enabled = true, beforeQuery = () => {}) {
  const issued = Object.freeze({}), contexts = new WeakMap([[issued, scope]]);
  const calls = [], releases = [];
  let now = "2030-01-01T04:30:00+08:00";
  const pool = { async connect() { return {
    async query(sql, params) { calls.push({ sql, params }); await beforeQuery(); return { rows }; },
    release(destroy) { releases.push(destroy); },
  }; } };
  const view = createSyntheticQuotaPgView({ pool, scope, enabled, now: () => now, resolveContext: key => contexts.get(key) });
  return { view, issued, contexts, calls, releases, setNow: value => { now = value; } };
}

test("disabled or foreign authorization never queries the repository", async () => {
  for (const enabled of [true, false]) {
    const f = fixture([], enabled);
    assert.deepEqual(await f.view.read({ ...scope }), unknown);
    for (const [key, value] of Object.entries(scope)) {
      const foreign = {};
      f.contexts.set(foreign, { ...scope, [key]: value + "-foreign" });
      assert.deepEqual(await f.view.read(foreign), unknown, key);
    }
    if (!enabled) assert.deepEqual(await f.view.read(f.issued), unknown);
    assert.deepEqual(f.calls, []);
  }
});

test("project official fixture and self-report separately with upstream freshness and exhaustion semantics", async () => {
  const f = fixture([
    row("lead_self_report", { remaining: 30 }),
    row("official", { remaining: 0 }),
    row("manual_snapshot", { remaining: null }, "weekly"),
    row("official", { staleAfter: null, resetsAt: null, resetKind: "unknown" }, "monthly"),
    row("official", { observedAt: "2030-01-02T05:00:00+08:00", staleAfter: null }, "future"),
  ]);
  const view = await f.view.read(f.issued);
  assert.deepEqual(f.calls[0].params, Object.values(scope));
  assert.match(f.calls[0].sql, /^SELECT/);
  assert.deepEqual(f.releases, [false]);
  const byId = Object.fromEntries(view.windows.map(window => [window.windowId, window]));
  assert.equal(byId.short.primary.source.kind, "official");
  assert.match(byId.short.primary.source.label, /^Synthetic/);
  assert.equal(byId.short.primary.observedAt, observedAt);
  assert.equal(byId.short.primary.state, "known");
  assert.equal(byId.short.primary.exhausted, true);
  assert.equal(byId.short.sourceDisagreement.present, true);
  assert.equal(byId.short.readings.find(reading => reading.source.kind === "lead_self_report").remaining, 30);
  assert.equal(byId.weekly.primary.state, "unknown");
  assert.equal(byId.weekly.primary.remaining, null);
  assert.equal(byId.future.primary.remaining, null);
  assert.equal(byId.monthly.primary.state, "freshness_unknown");
  f.setNow("2030-01-01T04:45:00+08:00");
  const reset = (await f.view.read(f.issued)).windows[0].primary;
  assert.equal(reset.state, "stale");
  assert.equal(reset.remaining, 0);
  assert.ok(reset.reasons.includes("reset_passed_without_new_reading"));
});

test("missing evidence, malformed dates, amounts, unbounded windows and extra fields fail closed", async () => {
  for (const rows of [[], [row("unknown")], [row("official", { remaining: -1 })],
    [row("official", { observedAt: "2030-02-30T00:00:00Z" })], [row("official", { extra: "private" })],
    Array.from({ length: 9 }, (_, i) => row("official", {}, "w" + i))]) {
    const f = fixture(rows);
    assert.deepEqual(await f.view.read(f.issued), unknown);
    assert.equal(f.releases.length, 1);
  }
});

test("a stalled read crossing reset and stale thresholds uses the response-time clock", async () => {
  for (const [changes, end, reason] of [
    [{}, "2030-01-01T04:45:00+08:00", "reset_passed_without_new_reading"],
    [{ resetsAt: null }, "2030-01-01T05:00:00+08:00", "past_stale_after"],
  ]) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const f = fixture([row("official", changes)], true, () => {
      entered.resolve();
      return resume.promise;
    });
    const pending = f.view.read(f.issued);
    await entered.promise;
    f.setNow(end);
    resume.resolve();
    const value = (await pending).windows[0].primary;
    assert.equal(value.state, "stale");
    assert.equal(value.remaining, 40);
    assert.ok(value.reasons.includes(reason));
    assert.deepEqual(f.releases, [false]);
  }
});

test("backwards and invalid clock samples cannot revive a reading", async () => {
  const f = fixture([row("official")]);
  f.setNow("2030-01-01T05:01:00+08:00");
  assert.equal((await f.view.read(f.issued)).windows[0].primary.state, "stale");
  for (const invalid of ["2030-01-01T04:30:00+08:00", "invalid"]) {
    f.setNow(invalid);
    assert.deepEqual(await f.view.read(f.issued), unknown);
  }
  assert.equal(f.calls.length, 1);
  for (const invalid of ["2030-01-01T04:29:00+08:00", "invalid"]) {
    let moving;
    moving = fixture([row("official")], true, () => moving.setNow(invalid));
    assert.deepEqual(await moving.view.read(moving.issued), unknown);
    assert.deepEqual(moving.releases, [false]);
  }
});

test("a failed release or late disconnect never confirms a quota reading", async () => {
  for (const mode of ["query_error", "during_release", "release_throw", "release_reject"]) {
    const releases = [];
    const client = Object.assign(new EventEmitter(), {
      async query() {
        if (mode === "query_error") throw new Error("Driver query failed");
        return { rows: [row("official")] };
      },
      release(destroy) {
        releases.push(destroy);
        if (mode === "release_throw") throw new Error("Driver release failed");
        if (mode === "release_reject") return Promise.reject(new Error("Driver release rejected"));
        queueMicrotask(() => this.emit("error", new Error("Late socket error")));
      },
    });
    const view = createSyntheticQuotaPgView({ enabled: true, scope, resolveContext: () => scope,
      now: () => "2030-01-01T04:30:00+08:00", pool: { async connect() { return client; } } });
    assert.deepEqual(await view.read({}), unknown, mode);
    assert.deepEqual(releases, [mode === "query_error"]);
    assert.doesNotThrow(() => client.emit("error", new Error("Later socket teardown")), mode);
  }
});

test("synthetic ingestion refuses caller provenance, forged contexts and future readings without checkout", async () => {
  const sourceKind = "lead_self_report", issued = Object.freeze({});
  let connects = 0;
  const options = { pool: { async connect() { connects++; throw new Error("Unexpected checkout"); } }, scope,
    sourceKind, now: () => "2030-01-01T04:30:00+08:00", maxObservationAgeMs: 86400000,
    resolveContext: context => context === issued ? { ...scope, sourceKind } : undefined };
  const input = { windowId: "short", reading: record() };
  assert.equal((await createSyntheticQuotaPgIngest(options).submit(issued, input)).reason, "disabled");
  const writer = createSyntheticQuotaPgIngest({ ...options, enabled: true });
  assert.equal((await writer.submit({}, input)).reason, "forbidden");
  assert.equal((await createSyntheticQuotaPgIngest({ ...options, enabled: true, sourceKind: "official" }).submit(issued, input)).reason, "forbidden");
  for (const fake of [
    { ...input, sourceKind: "official" }, { ...input, workspace: "company" }, { ...input, seat: "grok" },
    { ...input, reading: record({ source: "official" }) }, { ...input, reading: record({ remaining: NaN }) },
    { ...input, reading: record({ observedAt: "2030-01-01T04:00:00.0001+08:00" }) },
  ]) assert.equal((await writer.submit(issued, fake)).reason, "invalid");
  assert.equal((await writer.submit(issued, { ...input, reading: record({
    observedAt: "2030-01-01T04:31:00+08:00",
  }) })).reason, "future");
  assert.equal(connects, 0);
});

test("synthetic ingestion rechecks authority under the pool lock before storing evidence", async () => {
  const sourceKind = "official", context = {}, queries = [];
  let granted = true, released;
  const pool = { async connect() { return {
    async query(sql) {
      queries.push(sql);
      if (sql.startsWith("SELECT pg_advisory_xact_lock")) granted = false;
      return { rows: [], command: sql };
    },
    release(destroy) { released = destroy; },
  }; } };
  const ingest = createSyntheticQuotaPgIngest({ pool, scope, sourceKind, enabled: true, maxObservationAgeMs: 3600000,
    now: () => "2030-01-01T04:30:00+08:00", resolveContext: key => granted && key === context ? { ...scope, sourceKind } : undefined });
  assert.deepEqual(await ingest.submit(context, { windowId: "short", reading: record() }),
    { status: "rejected", reason: "forbidden" });
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.equal(queries.some(sql => sql.startsWith("INSERT")), false);
  assert.equal(released, false);
});

test("duplicate or malformed rows elsewhere in the locked pool prevent any write", async () => {
  const sourceKind = "official";
  const good = row("official", {}, "short");
  for (const rows of [[good, good], [good, row("manual_snapshot", { observedAt: "invalid" }, "other")]]) {
    const sqls = [];
    const pool = { async connect() { return {
      async query(sql) {
        sqls.push(sql);
        return { rows: sql.startsWith("SELECT window_id") ? rows : [], command: sql };
      },
      release() {},
    }; } };
    const writer = createSyntheticQuotaPgIngest({ pool, scope, sourceKind, enabled: true, maxObservationAgeMs: 3600000,
      now: () => "2030-01-01T04:30:00+08:00", resolveContext: () => ({ ...scope, sourceKind }) });
    assert.deepEqual(await writer.submit({}, { windowId: "short", reading: record() }), { status: "unavailable" });
    assert.equal(sqls.at(-1), "ROLLBACK");
    assert.equal(sqls.some(sql => sql.startsWith("INSERT")), false);
  }
});
