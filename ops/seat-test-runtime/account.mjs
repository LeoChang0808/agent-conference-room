// The opt-in local Account service of the operational Test runtime: the
// real-seat Test owner board (cloudflare-room/ACCOUNT-TEST-SEAT-BOARD.md) on the
// same PostgreSQL database as the room. Off by default in three ways: it is in
// its own compose profile, it refuses to start unless AI_OFFICE_ACCOUNT_ENABLED
// is exactly "true" (compose sets "false"), and it refuses unless the operator
// bound this runtime's room to an Account office. It publishes no port and listens
// on the container's own 127.0.0.1 only. It has no sign-in route, except the
// owner's one-time local claim (POST /auth/local-claim), which is off unless
// AI_OFFICE_ACCOUNT_CLAIM is also exactly "true" (compose sets "false") and E's
// consume function is present in its reviewed shape. The claim runs on the same
// seat_account pool, which may only EXECUTE that function.
//
// The owner's task-request intake (office-account-task-request.mjs, N1) is off
// unless AI_OFFICE_ACCOUNT_TASK_REQUESTS is exactly "true" (compose sets "false")
// and both reviewed functions are present; a request is only stored as pending.
//
// Operator steps (operator.mjs), each explicit:
//   account migrate   the Account read schema, if absent, and the binding table
//   account bind --account-office <id> --account-room <id>
//                     binds an existing Account office to this runtime's room and
//                     records the pair in the owner-only account config. It
//                     creates no account, membership, session or grant.
//
// N7 B6: the owner's meeting status (office-account-meeting-status-pg.mjs) is off unless
// AI_OFFICE_ACCOUNT_MEETING_STATUS is exactly "true" (only compose.account-meeting-status.json sets it) and Dot's
// decisions are on. At start the service checks, on its own seat_account pool, that the reviewed function is in its exact
// shape and that this role may EXECUTE it without a grant option, after checking (B6.1) that the connection is exactly
// seat_account and the role keeps db-roles.mjs's invariant (no memberships either way, exact attributes); anything else refuses to start
// (E_MEETING_STATUS_UNAVAILABLE). This service never migrates or grants it: both are separate operator steps. With it on,
// the owner board also opens meeting-linked v2 task records (the room codec's opt-in; no grant).
//
// The default-off host-only browser preview (ACCOUNT-PREVIEW.md): only when
// AI_OFFICE_ACCOUNT_PREVIEW_ENABLED is exactly "true" (compose.json sets "false"),
// this service also starts the relay, an owner-only Unix socket on the
// account-link memory volume piped to its own 127.0.0.1 port. It never listens
// on a network for it; the account-preview container does, under its own checks.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { createPgAccountLogoutStore } from "../../cloudflare-room/src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../../cloudflare-room/src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../../cloudflare-room/src/office-account-read-pg.mjs";
import { createAccountReadRepository, scopeId } from "../../cloudflare-room/src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../../cloudflare-room/src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../../cloudflare-room/src/office-account-refresh.mjs";
import { createPgTestSeatBoardReader } from "../../cloudflare-room/src/office-account-test-seat-board.mjs";
import { bindTestSeatRoom, checkTestSeatBinding, migrateTestSeatBoard } from "../../cloudflare-room/src/office-account-test-seat-setup.mjs";
import { checkConsumeFunction, consumeOwnerClaim } from "../../cloudflare-room/src/office-account-owner-bootstrap.mjs";
import { checkTaskRequestFunctions, createPgTaskRequestService } from "../../cloudflare-room/src/office-account-task-request.mjs";
import { checkTriageFunctions, createPgTaskRequestDecisionReader } from "../../cloudflare-room/src/office-room-task-request-triage.mjs";
import { checkOwnerMeetingStatusAccess, createPgOwnerMeetingStatusSource } from "../../cloudflare-room/src/office-account-meeting-status-pg.mjs";
import { createPortableAccountServer } from "../../cloudflare-room/src/portable-account-server.mjs";
import { startAccountRelay } from "./account-preview.mjs";
import { markReady, ownerDirectory, readConfig, readOwnerFile, writeOwnerFile } from "./files.mjs";
import { ACCOUNT_ROLE, checkSessionRole } from "./db-roles.mjs";
import { ACCOUNT_PORT, DATABASE, DB_ACCOUNT_USER, DB_HOST } from "./layout.mjs";

const coded = code => Object.assign(new Error(code), { code });
const SCHEMA = "ai-office.seat-test-account.v1";
const SCENE_LIMIT = 2 * 1024 * 1024;

function checkAccount({ accountOfficeId, accountRoomId }) {
  if (scopeId(accountOfficeId) === null || scopeId(accountRoomId) === null || /^(?:office|room)-(?:test|syn)-/.test(accountOfficeId)) {
    throw coded("E_ACCOUNT_INVALID");
  }
  return { accountOfficeId, accountRoomId };
}
export const accountText = account => JSON.stringify({ schema: SCHEMA, ...checkAccount(account) });

/** The account config the operator wrote at bind time, or E_NOT_BOUND. */
export function readAccountConfig(path) {
  let value;
  try {
    value = JSON.parse(readOwnerFile(path));
  } catch (error) {
    throw coded(error.code === "E_SECRET_MISSING" ? "E_NOT_BOUND" : "E_CONFIG_UNSAFE");
  }
  const keys = ["schema", "accountOfficeId", "accountRoomId"];
  if (value === null || typeof value !== "object" || Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.hasOwn(value, key)) || value.schema !== SCHEMA) throw coded("E_CONFIG_UNSAFE");
  return checkAccount(value);
}

/**
 * The optional pre-rendered office scene, a read-only mount at a fixed path: a
 * regular file, opened without following a link, not writable by others, at
 * most 2 MiB. Absent: no Office page (the image has no scene generator).
 */
export function readScene(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw coded("E_SCENE_UNSAFE");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size < 1 || info.size > SCENE_LIMIT || (info.mode & 0o022) !== 0) throw coded("E_SCENE_UNSAFE");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function within(pool, work) {
  const client = await pool.connect();
  let broken = false;
  try {
    return await work(client);
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    client.release(broken);
  }
}

/** The Account read schema when absent (one transaction), then the binding table. */
export async function migrateAccount({ pool }) {
  const account = await within(pool, async client => {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:account-schema'))");
      const { rows: [row] } = await client.query(
        "SELECT (pg_catalog.to_regclass('account_synthetic.account_offices') IS NOT NULL)::text AS present");
      if (row.present === "true") { await client.query("ROLLBACK"); return "present"; }
      const schema = readFileSync(new URL("../../cloudflare-room/schema/office-account-read-postgres.sql", import.meta.url), "utf8");
      for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await client.query(sql);
      await client.query("COMMIT");
      return "created";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
  const board = await migrateTestSeatBoard({ pool });
  return { account, board: board.status };
}

/** Binds the Account office to this runtime's room, then records the pair (written once). */
export async function bindAccount({ pool, room, account, paths }) {
  const pair = checkAccount(account);
  let recorded;
  try {
    recorded = readAccountConfig(paths.accountConfig);
  } catch (error) {
    if (error.code !== "E_NOT_BOUND") throw error;
  }
  if (recorded && (recorded.accountOfficeId !== pair.accountOfficeId || recorded.accountRoomId !== pair.accountRoomId)) {
    throw coded("E_ACCOUNT_CONFIGURED");
  }
  const result = await bindTestSeatRoom({ pool, environment: "test", accountOfficeId: pair.accountOfficeId,
    officeId: room.officeId, roomId: room.roomId });
  if (!recorded) await writeOwnerFile(paths.accountConfig, accountText(pair));
  return result;
}

/** Starts the Account server, or refuses: disabled, not bound, binding or room gone. */
export async function startAccount({ paths, room, Pool, db = DB_HOST, env = process.env, now = Date.now, listenPort = ACCOUNT_PORT }) {
  if (env.AI_OFFICE_ACCOUNT_ENABLED !== "true") throw coded("E_ACCOUNT_DISABLED");
  const account = readAccountConfig(paths.accountConfig);
  const sceneSvg = readScene(paths.scene);
  Pool ??= (await import("pg")).default.Pool;
  // The service logs in as seat_account (account roles), never the bootstrap superuser.
  let password;
  try {
    password = readOwnerFile(paths.dbAccountSecret);
  } catch (error) {
    throw coded(error.code === "E_SECRET_MISSING" ? "E_ACCOUNT_ROLE_MISSING" : error.code);
  }
  const pool = new Pool({ ...db, user: DB_ACCOUNT_USER, password, database: DATABASE, max: 4 });
  pool.on?.("error", () => {});
  try {
    const scope = { environment: "test", accountOfficeId: account.accountOfficeId, officeId: room.officeId, roomId: room.roomId };
    if ((await checkTestSeatBinding({ pool, ...scope })).bound !== true) throw coded("E_NOT_BOUND");
    // The owner's local claim: explicit, default off, and only on E's reviewed function.
    let ownerClaim;
    if (env.AI_OFFICE_ACCOUNT_CLAIM === "true") {
      if ((await checkConsumeFunction({ pool })).state !== "current") throw coded("E_CLAIM_UNAVAILABLE");
      const claimScope = { environment: "test", accountOfficeId: account.accountOfficeId };
      ownerClaim = { scope: claimScope, consume: code => consumeOwnerClaim({ pool, ...claimScope, code }) };
    }
    // The owner's task requests: explicit, default off, and only on both reviewed functions.
    let taskRequests;
    if (env.AI_OFFICE_ACCOUNT_TASK_REQUESTS === "true") {
      if ((await checkTaskRequestFunctions({ pool })).state !== "current") throw coded("E_TASK_REQUESTS_UNAVAILABLE");
      taskRequests = createPgTaskRequestService({ pool, environment: "test", accountOfficeId: account.accountOfficeId,
        officeId: room.officeId, roomId: room.roomId, enabled: true });
    }
    // N3: Dot's decisions on the owner's requests, shown only beside the requests and only when AI_OFFICE_TASK_TRIAGE is "true".
    let taskRequestDecisions;
    if (taskRequests && env.AI_OFFICE_TASK_TRIAGE === "true") {
      if ((await checkTriageFunctions({ pool })).state !== "current") throw coded("E_TASK_TRIAGE_UNAVAILABLE");
      taskRequestDecisions = createPgTaskRequestDecisionReader({ pool, environment: "test", accountOfficeId: account.accountOfficeId,
        officeId: room.officeId, roomId: room.roomId, enabled: true });
    }
    // N7 B6: the owner's meeting status, explicit, default off, and only on the reviewed function with EXECUTE already granted.
    let meetingStatus;
    if (env.AI_OFFICE_ACCOUNT_MEETING_STATUS === "true") {
      if (!taskRequestDecisions) throw coded("E_MEETING_STATUS_UNAVAILABLE");
      // B6.1: first, this connection is exactly seat_account and the role is still as the role migration left it (no memberships).
      if ((await checkSessionRole({ pool, role: ACCOUNT_ROLE })).safe !== true) throw coded("E_MEETING_STATUS_UNAVAILABLE");
      if ((await checkOwnerMeetingStatusAccess({ pool })).ready !== true) throw coded("E_MEETING_STATUS_UNAVAILABLE");
      meetingStatus = createPgOwnerMeetingStatusSource({ pool, environment: "test", accountOfficeId: account.accountOfficeId,
        officeId: room.officeId, roomId: room.roomId, enabled: true });
    }
    const common = { environment: "test", now, enabled: true };
    const server = createPortableAccountServer({ enabled: true, uiPreview: true, officeShell: sceneSvg !== undefined, sceneSvg,
      scope: { officeId: account.accountOfficeId, roomId: account.accountRoomId }, listenPort,
      testSeatBoard: createPgTestSeatBoardReader({ pool, ...scope, now, enabled: true, meetingTasks: meetingStatus !== undefined }),
      reader: createAccountReadRepository({ ...common, source: createPgAccountReadSource({ pool }) }),
      refresher: createAccountSessionRefresh({ ...common, store: createPgAccountRefreshStore({ pool }) }),
      logouter: createAccountLogout({ ...common, store: createPgAccountLogoutStore({ pool }) }),
      ...(ownerClaim ? { ownerClaim } : {}), ...(taskRequests ? { taskRequests } : {}),
      ...(taskRequestDecisions ? { taskRequestDecisions } : {}), ...(meetingStatus ? { meetingStatus } : {}) });
    const origin = await server.start();
    return { origin, officePage: sceneSvg !== undefined, claimRoute: ownerClaim !== undefined,
      taskRequests: taskRequests !== undefined, meetingStatus: meetingStatus !== undefined, close: async () => { await server.close(); await pool.end(); } };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

/** The preview relay when the preview is enabled exactly, or null; `start` is a test seam. */
export async function startPreviewRelay({ paths, env = process.env, start = startAccountRelay }) {
  if (env.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED !== "true") return null;
  return start({ socketPath: paths.accountLink, targetPort: ACCOUNT_PORT });
}

const untilAborted = signal => new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true }));

export async function runAccount({ signal, say, paths, env = process.env }) {
  const room = await readConfig(paths.config);
  await ownerDirectory(paths.run);
  const account = await startAccount({ paths, room, env });
  let relay = null;
  try {
    relay = await startPreviewRelay({ paths, env });
    await markReady(paths.run, paths.ready("account"));
    say(account.officePage ? "seat_runtime_account_ready" : "seat_runtime_account_ready_no_office_page");
    if (account.claimRoute) say("seat_runtime_account_owner_claim_route_on");
    if (account.taskRequests) say("seat_runtime_account_task_requests_on");
    if (account.meetingStatus) say("seat_runtime_account_meeting_status_on");
    if (relay) say("seat_runtime_account_preview_relay_on");
    await untilAborted(signal);
  } finally {
    await relay?.close();
    await account.close();
  }
}
