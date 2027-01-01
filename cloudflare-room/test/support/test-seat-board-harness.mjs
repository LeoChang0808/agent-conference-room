// Localhost-only test harness for the real-seat Test owner board in the Account
// and Office pages. Test support only: nothing in src/ or the runtimes imports it,
// it has no command-line entry, and it starts nothing by itself.
//
// Given a private, already-running PostgreSQL pool with the room storage and
// Account read schemas installed, it runs the explicit migration, seeds fake local
// Account rows (no identity provider, no sign-in, no secret), initializes one
// real-seat Test room with the real P1 operator, binds the Account office to it
// and starts the Account server on 127.0.0.1 with an ephemeral port. The session
// cookies are fixed test values derived from names; they are returned to the
// calling test only and never printed.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createPgAccountLogoutStore } from "../../src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../../src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../../src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../../src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../../src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../../src/office-account-refresh.mjs";
import { createPgTestSeatBoardReader } from "../../src/office-account-test-seat-board.mjs";
import { bindTestSeatRoom, checkTestSeatBinding, migrateTestSeatBoard } from "../../src/office-account-test-seat-setup.mjs";
import { createSeatCheckpoint, createSeatOperator } from "../../src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../../src/office-room-seat-credential.mjs";
import { createPgRoomStoragePort } from "../../src/office-room-storage-pg.mjs";
import { createPortableAccountServer } from "../../src/portable-account-server.mjs";
import { previewTestAssets } from "./office-preview-scenario.mjs";

export const DAY = 24 * 60 * 60 * 1000;
export const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 6000, maxPageSize: 50, maxAuditEntries: 500 };
export const ACCOUNT = Object.freeze({ officeId: "office-acct-a", roomId: "room-acct-a" });
export const ROOM = Object.freeze({ environment: "test", officeId: "office-test-a", roomId: "room-test-a" });
const sha = value => createHash("sha256").update(value).digest();
/** A fixed 43-character test cookie value for a fake local account name. */
export const cookieOf = name => sha("fake-local-cookie-" + name).toString("base64url");
export const hashOf = name => createHash("sha256").update(cookieOf(name)).digest("hex");

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
const insert = (pool, table, row) => query(pool, `INSERT INTO account_synthetic.${table} (${Object.keys(row).join(", ")})
  VALUES (${Object.keys(row).map((_, i) => "$" + (i + 1)).join(", ")})`, Object.values(row));

/** Fake local Account rows. Nothing here signs anyone in or grants a seat. */
export async function seedAccounts(pool, now, people) {
  const offices = [...new Set(people.map(person => person.office))];
  for (const office_id of offices) {
    await insert(pool, "account_offices", { environment: "test", office_id });
    await insert(pool, "account_room_projections", { environment: "test", office_id, room_id: office_id.replace("office-", "room-"),
      title: "Test workspace", status: "open", revision: 1, synthetic: 1 });
    await insert(pool, "account_workspace_mappings", { environment: "test", office_id, room_id: office_id.replace("office-", "room-") });
  }
  for (const { name, office, role, revoked } of people) {
    await insert(pool, "accounts", { environment: "test", account_id: name, revoked_at: null });
    await insert(pool, "account_memberships", { environment: "test", office_id: office, account_id: name, role, revoked_at: revoked ?? null });
    await insert(pool, "account_sessions", { environment: "test", token_hash: hashOf(name), account_id: name,
      csrf_hash: createHash("sha256").update("csrf-" + name).digest("hex"), expires_at: now + DAY, idle_expires_at: now + DAY, revoked_at: null });
  }
}

/** One real-seat Test room, initialized by the real P1 operator, with three seats issued. */
export async function seatRoom({ pool, directory, now, room = ROOM }) {
  const openStore = scope => createPgRoomStoragePort({ pool, ...scope });
  const checkpoint = createSeatCheckpoint({ path: join(directory, room.roomId + ".checkpoint"), ...room });
  const operator = createSeatOperator({ openStore, ...room, now, checkpoint, lockPath: join(directory, room.roomId + ".lock"), enabled: true });
  const gate = createSeatCredentialTaskGate({ openStore, ...room, now, limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000,
    enabled: true, profile: "test-seat", checkpoint });
  await operator.init();
  const bearer = {};
  for (const seat of ["dot", "claude", "grok"]) bearer[seat] = (await operator.issue({ seat, ttlMs: DAY })).bearer;
  return { operator, gate, bearer };
}

/**
 * The Account server with the board as its one Office data source: no synthetic
 * sign-in, snapshot or portrait. Returns { origin, close, reader }.
 */
export async function startBoardServer({ pool, now, account = ACCOUNT, room = ROOM, sceneSvg }) {
  const common = { environment: "test", now, enabled: true };
  const health = await checkTestSeatBinding({ pool, environment: "test", accountOfficeId: account.officeId,
    officeId: room.officeId, roomId: room.roomId });
  if (health.bound !== true) throw new Error("The Account office is not bound to this real-seat room");
  // The pre-rendered office scene named by OFFICE_PREVIEW_TEST_SCENE, as in the other preview tests;
  // without it the existing renderer draws the scene.
  sceneSvg ??= (await previewTestAssets()).sceneSvg;
  const reader = createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId: account.officeId,
    officeId: room.officeId, roomId: room.roomId, now, enabled: true });
  const server = createPortableAccountServer({ enabled: true, uiPreview: true, officeShell: true, sceneSvg, scope: account,
    testSeatBoard: reader,
    reader: createAccountReadRepository({ ...common, source: createPgAccountReadSource({ pool }) }),
    refresher: createAccountSessionRefresh({ ...common, store: createPgAccountRefreshStore({ pool }) }),
    logouter: createAccountLogout({ ...common, store: createPgAccountLogoutStore({ pool }) }) });
  return { origin: await server.start(), close: server.close, reader };
}

/** The explicit steps in order: migrate, bind, start. */
export async function prepareBoard({ pool, now, directory, people, sceneSvg }) {
  const migration = await migrateTestSeatBoard({ pool });
  await seedAccounts(pool, now(), people);
  const room = await seatRoom({ pool, directory, now });
  const binding = await bindTestSeatRoom({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM });
  const server = await startBoardServer({ pool, now, sceneSvg });
  return { migration, binding, room, server };
}
