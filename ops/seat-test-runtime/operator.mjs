// The local operator of the operational Test runtime. It runs in a one-off
// container (`docker compose run --rm operator ...`), never on a network path.
//
//   init --office office-test-<name> --room room-test-<name>
//       Once per set of volumes: owner-only secrets, the engaged kill switch,
//       the database cluster, the room and its external checkpoint. No seat is
//       issued. Refused if anything from an earlier init is present.
//   kill on | off | status
//   seat issue <dot|claude|grok> <hours 1-24> | seat revoke <seat> | seat status | reconcile | reset-all
//       The seat operator of the real-seat Test authority, with the running
//       database. issue prints the bearer once; nothing stores it.
//   roles migrate
//       The runtime core's own database role seat_core (db-roles.mjs), its password
//       file (written once) and the pg_hba line, for an install made before it;
//       init makes them for a new install. Core refuses to start without it.
//   account roles
//       The optional Account service's role seat_account, after account migrate.
//   account requests migrate
//       The owner's task-request table and its two reviewed functions (N1,
//       office-account-task-request.mjs); run account roles after it to grant them.
//       The service still keeps them off unless AI_OFFICE_ACCOUNT_TASK_REQUESTS is "true".
//   account triage migrate
//       Dot's decisions table and its three reviewed functions (N3, office-room-task-request-triage.mjs),
//       after account requests migrate; run roles migrate and account roles after it to grant them.
//       Core and gateway still keep Dot's triage off unless AI_OFFICE_TASK_TRIAGE is "true".
//   account meeting migrate
//       N7 pending request predicate; explicit migration only, no grant. Then roles migrate.
//   account meeting-status migrate
//       N7 owner meeting projection; explicit migration only, no role grant or runtime activation.
//       Run account roles afterwards for the reviewed function EXECUTE.
//   owner migrate | owner bootstrap --account-office <id> --account-room <id> --title <text>
//   owner claim issue <hours 1-8> | owner session revoke
//       The owner bootstrap (cloudflare-room/ACCOUNT-OWNER-BOOTSTRAP.md), run as the
//       bootstrap superuser. claim issue and session revoke act on the bound Account
//       office. The claim code is written once to the new 0600 file /claims/claim,
//       which exists only in the owner-claim service's own anonymous volume; no
//       output line ever holds it, and ops.mjs copies it out with docker cp.
//   account migrate | account bind --account-office <id> --account-room <id>
//       The opt-in Account service's explicit steps (account.mjs), with the
//       running database. Neither creates an account, membership, session or grant.
//   events enable --tenant tenant-<name> --callback-host <name>.office-synthetic.net [--callback-host ...]
//       Optional MCP Events (events.mjs), with the running database and the events-secret
//       volume (compose.events-enabled.json): the events schema, the sealing key (written
//       once, never shown), the events config, then seat_core's grant on the events table.
//       Callback hosts are synthetic Test names that core answers itself; nothing is contacted.
//
// Output is one line per result; errors print their code only.
import { lstat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createSeatCheckpoint, createSeatOperator } from "../../cloudflare-room/src/office-room-seat-authority.mjs";
import { runSeatOperatorCommand, testWindowCutoff } from "../../cloudflare-room/src/office-room-seat-operator-cli.mjs";
import { checkRoom, configText, killSwitchAt, newLinkKey, newPassword, ownerDirectory, readConfig, readOwnerFile, setKill,
  writeOwnerFile } from "./files.mjs";
import { initCluster, socketQuery, startCluster } from "./pg-cluster.mjs";
import { DATABASE, DB_HOST, DB_USER } from "./layout.mjs";
import { ACCOUNT_ROLE, CORE_ROLE, migrateRole, updateHba } from "./db-roles.mjs";
import { runOwnerCommand } from "../../cloudflare-room/src/office-account-owner-cli.mjs";

/** A role's password file: read it, or write a new one once. */
async function rolePassword(path) {
  try {
    return readOwnerFile(path);
  } catch (error) {
    if (error.code !== "E_SECRET_MISSING") throw error;
  }
  const password = newPassword();
  await writeOwnerFile(path, password);
  return password;
}

const USAGE = "usage: init --office office-test-<name> --room room-test-<name> | kill on|off|status | " +
  "seat issue <dot|claude|grok> <hours 1-24> | seat revoke <dot|claude|grok> | seat status | reconcile | reset-all | " +
  "roles migrate | account migrate | account bind --account-office <id> --account-room <id> | account roles | " +
  "account requests migrate | account triage migrate | account meeting migrate | account meeting-status migrate | owner migrate | owner bootstrap --account-office <id> --account-room <id> --title <text> | owner claim issue <hours 1-8> | " +
  "owner session revoke | events enable --tenant tenant-<name> --callback-host <name>.office-synthetic.net [--callback-host ...]";
const coded = code => Object.assign(new Error(code), { code });
const exists = path => lstat(path).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });

async function init(room, { paths, bin, Pool, out }) {
  checkRoom(room);
  if (await exists(paths.config)) throw coded("E_ALREADY_INITIALIZED");
  // Anything left from an interrupted init means these volumes are not fresh.
  for (const path of [paths.checkpoint, paths.dbSecret, paths.dbCoreSecret, paths.linkSecret]) {
    if (await exists(path)) throw coded("E_PARTIAL_INIT");
  }
  await ownerDirectory(paths.state);
  await setKill(paths.control, true);
  const password = newPassword();
  await writeOwnerFile(paths.dbSecret, password);
  await writeOwnerFile(paths.linkSecret, JSON.stringify(newLinkKey()));
  const corePassword = newPassword();
  await writeOwnerFile(paths.dbCoreSecret, corePassword);
  await ownerDirectory(paths.run);
  await initCluster({ bin, pgData: paths.pgData, runDir: paths.run, password });
  const server = await startCluster({ bin, pgData: paths.pgData, socketDir: paths.run, listen: "", Pool });
  try {
    await socketQuery(Pool, paths.run, "postgres", "CREATE DATABASE " + DATABASE);
    const schema = readFileSync(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
      await socketQuery(Pool, paths.run, DATABASE, sql);
    }
    const pool = new Pool({ host: paths.run, port: 5432, user: DB_USER, database: DATABASE, max: 2 });
    pool.on?.("error", () => {});
    try {
      await seatOperator(room, { paths, pool }).init();
      await migrateRole({ pool, role: CORE_ROLE, password: corePassword });
    } finally {
      await pool.end();
    }
  } finally {
    await server.stop();
  }
  await writeOwnerFile(paths.config, configText(room));
  out(`initialized ${room.officeId} ${room.roomId}; kill switch on; no seat issued`);
}

function seatOperator(room, { paths, pool, now, cutoffAt }) {
  return createSeatOperator({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...checkRoom(room), now,
    checkpoint: createSeatCheckpoint({ path: paths.checkpoint, ...checkRoom(room) }), lockPath: paths.lock, lockWaitMs: 10000,
    enabled: true, cutoffAt });
}

/** Returns the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runOperator(args, { paths, bin = "/usr/lib/postgresql/17/bin", Pool, db = DB_HOST, stdout, stderr, now = Date.now, env = process.env }) {
  const out = line => stdout.write(line + "\n");
  const usage = () => { stderr.write(USAGE + "\n"); return 2; };
  try {
    const [command, ...rest] = args;
    if (command === "init") {
      if (rest.length !== 4 || rest[0] !== "--office" || rest[2] !== "--room") return usage();
      Pool ??= (await import("pg")).default.Pool;
      await init({ officeId: rest[1], roomId: rest[3] }, { paths, bin, Pool, out });
      return 0;
    }
    if (command === "kill") {
      if (rest.length !== 1 || !["on", "off", "status"].includes(rest[0])) return usage();
      await readConfig(paths.config);
      if (rest[0] === "off") {
        const cutoff = testWindowCutoff(env);
        await setKill(paths.control, false, () => {
          if (cutoff !== undefined && !(now() < cutoff)) {
            throw Object.assign(new Error("Test window has ended"), { code: "E_TEST_WINDOW" });
          }
        });
      } else if (rest[0] === "on") await setKill(paths.control, true);
      out("kill switch " + (killSwitchAt(paths.control)() ? "on" : "off"));
      return 0;
    }
    if (command === "roles" || (command === "account" && rest.length === 1 && rest[0] === "roles")) {
      if (command === "roles" && (rest.length !== 1 || rest[0] !== "migrate")) return usage();
      await readConfig(paths.config);
      Pool ??= (await import("pg")).default.Pool;
      const pool = new Pool({ ...db, user: DB_USER, password: readOwnerFile(paths.dbSecret), database: DATABASE, max: 2 });
      pool.on?.("error", () => {});
      try {
        if (command === "roles") {
          const core = await migrateRole({ pool, role: CORE_ROLE, password: await rolePassword(paths.dbCoreSecret) });
          const hba = updateHba(paths.pgData);
          const client = await pool.connect();
          try { await client.query("SELECT pg_catalog.pg_reload_conf()"); } finally { client.release(); }
          out(`core role ${core.status}${core.functions ? "; functions " + core.functions.join(" ") : ""}; pg_hba ${hba}; ` +
            "password file written once, not shown");
        } else {
          const account = await migrateRole({ pool, role: ACCOUNT_ROLE, password: await rolePassword(paths.dbAccountSecret) });
          const functions = account.functions === "none" ? "none" : account.functions.join(" ");
          out(`account role ${account.status}; functions ${functions}; password file written once, not shown`);
        }
        return 0;
      } finally {
        await pool.end();
      }
    }
    if (command === "events") {
      const hosts = [];
      for (let i = 3; i < rest.length; i += 2) if (rest[i] === "--callback-host" && i + 1 < rest.length) hosts.push(rest[i + 1]);
      if (rest[0] !== "enable" || rest[1] !== "--tenant" || rest.length < 5 || rest.length % 2 !== 1 || hosts.length !== (rest.length - 3) / 2) {
        return usage();
      }
      await readConfig(paths.config);
      Pool ??= (await import("pg")).default.Pool;
      const pool = new Pool({ ...db, user: DB_USER, password: readOwnerFile(paths.dbSecret), database: DATABASE, max: 2 });
      pool.on?.("error", () => {});
      try {
        const { enableEvents } = await import("./events.mjs");
        const result = await enableEvents({ pool, paths, events: { tenant: rest[2], callbackHosts: hosts } });
        const core = await migrateRole({ pool, role: CORE_ROLE, password: await rolePassword(paths.dbCoreSecret) });
        out(`events ${result.status} for ${result.tenant}; ${result.hosts} synthetic callback host(s); sealing key written once, ` +
          `not shown; core role ${core.status}, events table ${core.events === "granted" ? "granted" : "not granted"}`);
        return core.events === "granted" ? 0 : 1;
      } finally {
        await pool.end();
      }
    }
    if (command === "owner") {
      const claim = rest.length === 3 && rest[0] === "claim" && rest[1] === "issue" && /^[1-8]$/.test(rest[2]);
      const revoke = rest.length === 2 && rest[0] === "session" && rest[1] === "revoke";
      const bootstrap = rest.length === 7 && rest[0] === "bootstrap" && rest[1] === "--account-office" && rest[3] === "--account-room" &&
        rest[5] === "--title";
      if (!claim && !revoke && !bootstrap && !(rest.length === 1 && rest[0] === "migrate")) return usage();
      await readConfig(paths.config);
      let ownerArgs = rest;
      if (claim || revoke) {
        // Only the Account office this runtime is bound to (account bind).
        const { readAccountConfig } = await import("./account.mjs");
        const { accountOfficeId } = readAccountConfig(paths.accountConfig);
        ownerArgs = claim ? ["claim", "issue", rest[2], "--account-office", accountOfficeId, "--out", paths.claim]
          : ["session", "revoke", "--account-office", accountOfficeId];
      }
      Pool ??= (await import("pg")).default.Pool;
      const pool = new Pool({ ...db, user: DB_USER, password: readOwnerFile(paths.dbSecret), database: DATABASE, max: 2 });
      pool.on?.("error", () => {});
      try {
        return await runOwnerCommand(ownerArgs, { pool, stdout, stderr, now });
      } finally {
        await pool.end();
      }
    }
    if (command === "account") {
      const migrate = rest.length === 1 && rest[0] === "migrate";
      const bind = rest.length === 5 && rest[0] === "bind" && rest[1] === "--account-office" && rest[3] === "--account-room";
      const requests = rest.length === 2 && rest[0] === "requests" && rest[1] === "migrate";
      const triage = rest.length === 2 && rest[0] === "triage" && rest[1] === "migrate";
      const meetingStatus = rest.length === 2 && rest[0] === "meeting-status" && rest[1] === "migrate";
      const meeting = rest.length === 2 && rest[0] === "meeting" && rest[1] === "migrate";
      if (!migrate && !bind && !requests && !triage && !meetingStatus && !meeting) return usage();
      const room = await readConfig(paths.config);
      Pool ??= (await import("pg")).default.Pool;
      const pool = new Pool({ ...db, user: DB_USER, password: readOwnerFile(paths.dbSecret), database: DATABASE, max: 2 });
      pool.on?.("error", () => {});
      try {
        const { bindAccount, migrateAccount } = await import("./account.mjs");
        if (meeting) {
          const { migrateMeetingRequests } = await import("../../cloudflare-room/src/office-room-meeting-thread-pg.mjs");
          const result = await migrateMeetingRequests({ pool });
          out(`meeting requests ${result.status}; nothing started, no seat or grant`);
        } else if (meetingStatus) {
          const { migrateOwnerMeetingStatus } = await import("../../cloudflare-room/src/office-account-meeting-status-pg.mjs");
          const result = await migrateOwnerMeetingStatus({ pool });
          out(`owner meeting status ${result.status}; nothing started, no seat or grant`);
        } else if (triage) {
          // N3: Dot's decisions table and its three reviewed functions (default off in core, gateway and Account).
          const { migrateTaskRequestTriage } = await import("../../cloudflare-room/src/office-room-task-request-triage.mjs");
          const result = await migrateTaskRequestTriage({ pool });
          out(`task request triage ${result.status}; nothing started, no seat or grant`);
        } else if (requests) {
          // N1: the owner's task-request table and its two reviewed functions (default off in the service).
          const { migrateTaskRequests } = await import("../../cloudflare-room/src/office-account-task-request.mjs");
          const result = await migrateTaskRequests({ pool });
          out(`task requests ${result.status}; nothing started, no seat or grant`);
        } else if (migrate) {
          const result = await migrateAccount({ pool });
          out(`account schema ${result.account}; binding table ${result.board}`);
        } else {
          const result = await bindAccount({ pool, room, paths, account: { accountOfficeId: rest[2], accountRoomId: rest[4] } });
          out(`account ${rest[2]} ${result.status === "bound" ? "bound to" : "already bound to"} ${room.officeId} ${room.roomId}; ` +
            "no account, session or grant created");
        }
        return 0;
      } finally {
        await pool.end();
      }
    }
    const seatArgs = command === "seat" ? rest : [command, ...rest];
    const valid = (seatArgs[0] === "status" && seatArgs.length === 1 && command === "seat") || (seatArgs[0] === "issue" && seatArgs.length === 3) || (seatArgs[0] === "revoke" && seatArgs.length === 2) ||
      (["reconcile", "reset-all"].includes(seatArgs[0]) && seatArgs.length === 1 && command !== "seat");
    if (!valid || (command === "seat" && !["issue", "revoke", "status"].includes(seatArgs[0]))) return usage();
    const cutoffAt = seatArgs[0] === "issue" ? testWindowCutoff(env) : undefined;
    if (cutoffAt !== undefined && !(now() < cutoffAt)) {
      throw Object.assign(new Error("Test window has ended"), { code: "E_TEST_WINDOW" });
    }
    const room = await readConfig(paths.config);
    Pool ??= (await import("pg")).default.Pool;
    const pool = new Pool({ ...db, user: DB_USER, password: readOwnerFile(paths.dbSecret), database: DATABASE, max: 2 });
    pool.on?.("error", () => {});
    try {
      return await runSeatOperatorCommand(seatArgs, { operator: seatOperator(room, { paths, pool, now, cutoffAt }), stdout, stderr });
    } finally {
      await pool.end();
    }
  } catch (error) {
    stderr.write(`refused ${typeof error?.code === "string" && /^E_[A-Z_]+$/.test(error.code) ? error.code : "E_OPERATOR_FAILED"}\n`);
    return 1;
  }
}
