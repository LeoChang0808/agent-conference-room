import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../src/office-room-meeting-service.mjs";
import { createPortableMcpCredentialLookup } from "../src/portable-mcp-credential-pg.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const token = "syn_" + "a".repeat(64);
const bearer = "Bearer " + token;
const digest = createHash("sha256").update(token).digest("hex");
const principal = {
  environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", kind: "agent",
  seat: "dot", grantId: "00000000-0000-0000-0000-000000000001",
  userId: "1", approvedAt: 10, scopes: ["room:read"],
};
const issuer = "https://issuer.invalid/test";
const resource = "https://mcp.invalid/meeting";
const connectionId = "connection-syn-a";
const binding = { ...principal, issuer, resource, connectionId };

async function contract(pool, update) {
  const contexts = createSyntheticMeetingContextSource();
  let at = 20;
  const options = { pool, contexts, principal, issuer, resource, connectionId, now: () => at };
  const make = overrides => createPortableMcpCredentialLookup({ ...options, enabled: true, ...overrides });
  assert.equal(await createPortableMcpCredentialLookup(options)(bearer), undefined);
  const resolve = make();
  const context = await resolve(bearer);
  assert.deepEqual(contexts.resolve(context), principal);
  assert.equal(await resolve(bearer), context);
  for (const value of [token, bearer + " ", bearer + "\n", "Bearer syn_" + "b".repeat(64), {}]) {
    assert.equal(await resolve(value), undefined);
  }
  assert.equal(await resolve(bearer, { signal: AbortSignal.abort() }), undefined);
  for (const overrides of [
    { resource: "https://other.invalid/meeting" }, { issuer: "https://other.invalid/test" },
    { connectionId: "connection-syn-b" },
    ...Object.entries({ officeId: "office-syn-b", roomId: "room-syn-b", seat: "claude", userId: "2",
      grantId: "00000000-0000-0000-0000-000000000002", scopes: ["room:read", "room:submit"] })
      .map(([key, value]) => ({ principal: { ...principal, [key]: value } })),
  ]) assert.equal(await make(overrides)(bearer), undefined);
  for (const overrides of [{ environment: "production" }, { scopes: ["operator"] }, { scopes: [] }]) {
    assert.throws(() => make({ principal: { ...principal, ...overrides } }), TypeError);
  }
  await update(resolve);
  assert.equal(await resolve(bearer), undefined);
}

test("fixed binding, exact expiry, digest-only query and revocation without cached authorization", async () => {
  let revoked = false;
  const pool = { async connect() {
    return {
      async query(sql, params) {
        assert.match(sql, /AND pg_catalog.pg_is_in_recovery\(\) IS FALSE/);
        assert.equal(params[0].length, 64);
        assert.ok(!params.some(param => param.includes(token)));
        return { rows: !revoked && params[0] === digest &&
          JSON.stringify(JSON.parse(params[1])) === JSON.stringify(binding)
          ? [{ issued: "10", expires: "100", primary: "true" }] : [] };
      },
      release() {},
    };
  } };
  await contract(pool, () => { revoked = true; });
});

test("lookup fails closed on query, disconnect, release, and clock failures", async () => {
  for (const fault of ["query", "disconnect", "release", "malformed", "standby", "missing-primary", "clock", "past-expiry"]) {
    let checkedOut = 0, calls = 0, onError;
    const pool = { async connect() {
      checkedOut++;
      return {
        on(_event, listener) { onError = listener; },
        async query() {
          if (fault === "query") throw new Error("unavailable");
          if (fault === "disconnect") onError();
          return { rows: [{ issued: "10", expires: fault === "malformed" ? "NaN" : "100",
            primary: fault === "missing-primary" ? undefined : String(fault !== "standby") }] };
        },
        release() {
          checkedOut--;
          if (fault === "release") throw new Error("failed");
        },
      };
    } };
    const resolve = createPortableMcpCredentialLookup({ enabled: true, pool, principal,
      contexts: createSyntheticMeetingContextSource(), issuer, resource, connectionId,
      now: () => ++calls === 1 ? 20 : ({ clock: 19, "past-expiry": 100 })[fault] ?? 20 });
    assert.equal(await resolve(bearer), undefined, fault);
    assert.equal(checkedOut, 0, fault);
  }
});

test("one stale checkout denies without internal retry and the next request recovers", async () => {
  let checkouts = 0;
  const released = [];
  const pool = { async connect() {
    const stale = ++checkouts === 1;
    return {
      async query() {
        if (stale) throw new Error("stale checkout");
        return { rows: [{ issued: "10", expires: "100", primary: "true" }] };
      },
      release(discard) { released.push(discard); },
    };
  } };
  const resolve = createPortableMcpCredentialLookup({ enabled: true, pool, principal,
    contexts: createSyntheticMeetingContextSource(), issuer, resource, connectionId, now: () => 20 });
  assert.equal(await resolve(bearer), undefined);
  assert.equal(checkouts, 1);
  assert.ok(await resolve(bearer));
  assert.deepEqual(released, [true, false]);
});

test("clock rollback cannot resurrect expiry, including with an earlier request in flight", async () => {
  let at = 20, calls = 0;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const pool = { async connect() {
    return { async query() {
      if (++calls === 1) {
        entered.resolve();
        await resume.promise;
      }
      return { rows: [{ issued: "10", expires: "100", primary: "true" }] };
    }, release() {} };
  } };
  const resolve = createPortableMcpCredentialLookup({ enabled: true, pool, principal,
    contexts: createSyntheticMeetingContextSource(), issuer, resource, connectionId, now: () => at });
  const earlier = resolve(bearer);
  await entered.promise;
  at = 100;
  assert.equal(await resolve(bearer), undefined);
  at = 20;
  resume.resolve();
  assert.equal(await earlier, undefined);
  assert.equal(await resolve(bearer), undefined);
  assert.equal(calls, 2);
});

test("a resolved bearer still needs the live room grant for every protected operation", async () => {
  const contexts = createSyntheticMeetingContextSource();
  const { environment, officeId, roomId: partition } = principal;
  const scope = { environment, officeId, roomId: partition };
  const storage = createMemoryTransactionFixture();
  const meeting = createSyntheticMeetingService({ ...scope, contexts, enabled: true, now: () => 20,
    openStore: options => createRoomStoragePort({ ...options, storage }) });
  const pool = { async connect() {
    return { async query() { return { rows: [{ issued: "10", expires: "100", primary: "true" }] }; }, release() {} };
  } };
  const resolve = createPortableMcpCredentialLookup({ enabled: true, pool, principal,
    contexts, issuer, resource, connectionId, now: () => 20 });
  const owner = contexts.issue({ ...scope, kind: "operator" });
  const { id: roomId } = await meeting.initialize(owner, {
    title: "Synthetic meeting", context: "Test grant policy", tasks: { dot: "Review" },
    confirm: true, synthetic: true,
  });
  await meeting.operate(owner, "open", { roomId, confirm: true });
  assert.equal((await meeting.agent(await resolve(bearer), "request_access", { roomId })).status, "pending");
  await assert.rejects(meeting.agent(await resolve(bearer), "get_packet", { roomId }), { status: 403 });
  const grant = { roomId, grantId: principal.grantId, confirm: true };
  await meeting.operate(owner, "approve", grant);
  assert.equal((await meeting.agent(await resolve(bearer), "get_packet", { roomId })).phase, "proposal");
  await meeting.operate(owner, "revoke", { roomId, grantId: principal.grantId });
  await assert.rejects(meeting.agent(await resolve(bearer), "get_packet", { roomId }), { status: 403 });
});

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); }
  finally { client.release(); }
}

test("credential lookup against disposable PostgreSQL primary", { skip: !process.env.ROOM_PG_BIN }, async t => {
  const cluster = await startCluster();
  const admin = cluster.admin(), pool = cluster.pool();
  t.after(async () => {
    try { await Promise.all([admin.end(), pool.end()]); }
    finally { await cluster.remove(); }
  });
  await query(admin, "CREATE DATABASE office_synthetic_test");
  const schema = await readFile(new URL("../schema/portable-mcp-credential-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.split(";").map(value => value.trim()).filter(Boolean)) await query(pool, sql);
  await query(pool, `INSERT INTO office_mcp_synthetic.credentials
    (digest, binding, issued_at_ms, expires_at_ms) VALUES ($1, $2::jsonb, 10, 100)`, [digest, JSON.stringify(binding)]);
  // Only this disposable cluster gets a test role. Release the dedicated
  // checkout after resetting its role so the recovery contract uses the pool normally.
  await query(pool, "CREATE ROLE synthetic_mcp_reader NOLOGIN");
  await query(pool, "GRANT USAGE ON SCHEMA office_mcp_synthetic TO synthetic_mcp_reader");
  await query(pool, "GRANT SELECT ON office_mcp_synthetic.credentials TO synthetic_mcp_reader");
  const reader = await pool.connect();
  try {
    await reader.query("SET ROLE synthetic_mcp_reader");
    const resolve = createPortableMcpCredentialLookup({ enabled: true, principal, issuer, resource, connectionId,
      contexts: createSyntheticMeetingContextSource(), now: () => 20,
      pool: { async connect() { return { query: reader.query.bind(reader), release() {} }; } } });
    assert.ok(await resolve(bearer));
    await assert.rejects(reader.query("UPDATE office_mcp_synthetic.credentials SET revoked = true"), { code: "42501" });
  } finally {
    try { await reader.query("RESET ROLE"); }
    finally { reader.release(true); }
  }
  await contract(pool, async resolve => {
    cluster.stop();
    try {
      assert.equal(await resolve(bearer), undefined);
    } finally {
      cluster.start();
    }
    // A request may still encounter a stale checkout after PostgreSQL restarts.
    // Each lookup makes one attempt. Only this test retries with the same pool.
    let recovered;
    for (let attempt = 0; attempt < 8 && !recovered; attempt++) {
      recovered = await resolve(bearer);
      if (!recovered) await delay(50);
    }
    assert.ok(recovered, "same pool must recover after PostgreSQL restarts");
    const { rows } = await query(pool, "SELECT digest FROM office_mcp_synthetic.credentials");
    assert.deepEqual(rows, [{ digest }]);
    await query(pool, "UPDATE office_mcp_synthetic.credentials SET revoked = true WHERE digest = $1", [digest]);
  });
});
