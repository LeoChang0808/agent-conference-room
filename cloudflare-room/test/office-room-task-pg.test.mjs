// Wiring of the shared room task service over PostgreSQL, without a database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as service from "../src/office-room-task-service.mjs";
import * as durable from "../src/office-room-auth-task-fixture.mjs";
import * as pg from "../src/office-room-task-pg-fixture.mjs";

const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
const options = { ...scope, now: () => 0, limits: LIMITS };
const OPERATIONS = ["write", "readTask", "readEvent", "readInbox", "ackInbox"];

test("both backends use one context source and the service imports no backend", async () => {
  assert.equal(durable.createSyntheticRoomContextSource, service.createSyntheticRoomContextSource);
  assert.equal(pg.createSyntheticRoomContextSource, service.createSyntheticRoomContextSource);
  const source = await readFile(new URL("../src/office-room-task-service.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /storage-pg|storage-fixture|cloudflare:|from "pg"/);
});

test("the PostgreSQL fixture is off unless enabled is exactly true and never connects", async () => {
  const pool = { connect() { throw new Error("Disabled fixture connected"); } };
  const contexts = { resolve() { throw new Error("Disabled gate resolved a context"); } };
  for (const enabled of [undefined, false, "true", 1]) {
    const gate = pg.createOfficeRoomAuthTaskPgFixture({ pool, ...options, contexts, enabled });
    assert.deepEqual(Object.keys(gate), OPERATIONS);
    const room = pg.createOfficeRoomTaskPgFixture({ pool, ...options, enabled });
    for (const name of OPERATIONS) {
      await assert.rejects(gate[name]({}, {}), { code: "E_FEATURE_DISABLED" });
      await assert.rejects(room[name]({}, {}), { code: "E_FEATURE_DISABLED" });
    }
    await assert.rejects(room.putGrant({ grantRef: "grant-syn-x", kind: "operator", seat: null, expiresAt: 1 }), { code: "E_FEATURE_DISABLED" });
  }
});

test("a pool, a context source and a synthetic test room are required", () => {
  const pool = { connect() {} }, contexts = { resolve() {} };
  assert.throws(() => pg.createOfficeRoomTaskPgFixture({ ...options }), /injected pool/);
  assert.throws(() => pg.createOfficeRoomAuthTaskPgFixture({ pool, ...options }), /context source/);
  for (const change of [{ environment: "production" }, { roomId: "room-a" }, { officeId: "office-a" }]) {
    assert.throws(() => pg.createOfficeRoomAuthTaskPgFixture({ pool, ...options, ...change, contexts }), /synthetic test/);
  }
});
