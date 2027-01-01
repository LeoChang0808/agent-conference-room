// Test-only container entrypoint. Every database is created inside this process's
// private temporary directory. No caller can supply an existing DB destination.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import pg from "pg";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createPortableRuntime } from "../../cloudflare-room/src/portable-runtime.mjs";
import { flow } from "../../cloudflare-room/test/support/runtime-client.mjs";
import { identities } from "../../cloudflare-room/test/support/runtime-harness.mjs";
import { RUNTIME } from "../../cloudflare-room/test/support/runtime-settings.mjs";

const ORIGIN_FILE = "/tmp/ai-office-runtime.origin";
const MCP_FILE = "/tmp/ai-office-runtime.mcp";
const PG_BIN = "/usr/lib/postgresql/17/bin";
const DB = "office_synthetic_test";
// The one port the explicit login mode serves on, published only on the host's 127.0.0.1.
const ACCOUNT_LOGIN_PORT = 8787;
const command = promisify(execFile);
const postgres = (program, args) => command(join(PG_BIN, program), args, {
  env: { PATH: "/usr/bin:/bin", LANG: "C" },
  timeout: 12000,
  maxBuffer: 64 * 1024,
});

async function query(pool, sql) {
  const client = await pool.connect();
  try { return await client.query(sql); }
  finally { client.release(); }
}

async function healthcheck() {
  const signal = AbortSignal.timeout(3000);
  const origin = await readFile(ORIGIN_FILE, "utf8");
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) return false;
  for (const path of ["/healthz", "/readyz"]) {
    const res = await fetch(origin + path, { signal, redirect: "error" });
    if (res.status !== 200 || (await res.json()).status !== "ok") return false;
  }
  const mcpUrl = await readFile(MCP_FILE, "utf8");
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/mcp$/.test(mcpUrl)) return false;
  // MCP intentionally disallows GET. Its response distinguishes this listener
  // from a dead socket without issuing a credential or entering the room.
  const mcp = await fetch(mcpUrl, { signal, redirect: "error" });
  return mcp.status === 405 && mcp.headers.get("allow") === "POST, DELETE";
}

async function smoke(origin, pool, signal) {
  await flow(origin, "a");
  const deadline = performance.now() + 10000;
  do {
    if (signal.aborted) return;
    const { rows } = await query(pool, `
      SELECT value FROM office_synthetic.room_records
      WHERE environment = 'test' AND office_id = 'office-syn-a' AND room_id = 'room-syn-a'
        AND record = 'ready:t:1:e3'`);
    if (rows[0]?.value?.schema === "ai-office.execution-ready.v1" &&
        rows[0].value.synthetic === true && rows[0].value.seq === 4) {
      console.log("synthetic_smoke_ready");
      return;
    }
    await delay(50, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error("Synthetic marker deadline");
}

async function run(enabled, smokeEnabled, previewEnabled, notifyEnabled, mcpCredentialEnabled, accountShellEnabled, accountLoginEnabled = false,
  emailLoginEnabled = false, officeTaskEnabled = false) {
  const pools = [];
  const stop = new AbortController();
  let directory, runtime, meeting, preview, previewInstance, previewTimer, previewQuotaPool, assertRuntimeQuota, startAttempted = false, originWritten = false, mcpWritten = false;
  let notification, reportHint, notificationTimer, accountLogin, accountLoginOrigin, accountRelay, officeTaskTimer;
  const requestStop = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    setTimeout(() => {
      console.error("runtime_shutdown_timeout");
      process.exit(1);
    }, 18000).unref();
  };
  process.on("SIGTERM", requestStop);
  process.on("SIGINT", requestStop);
  const stopped = new Promise(resolve => stop.signal.addEventListener("abort", resolve, { once: true }));
  const bootTimer = setTimeout(() => {
    console.error("runtime_startup_timeout");
    process.exitCode = 1;
    requestStop();
  }, 20000).unref();
  const checkStopping = () => stop.signal.throwIfAborted();

  // An untracked pool, for a smoke that ends its own pools before a restart and at its end.
  function openPool(database, max) {
    const value = new pg.Pool({ host: directory, port: 5432, database, user: "synthetic",
      password: "", ssl: false, max, connectionTimeoutMillis: 750, query_timeout: 6500 });
    value.on("error", () => {});
    return value;
  }
  function pool(database, max) {
    const value = openPool(database, max);
    pools.push(value);
    return value;
  }

  try {
    const preRenderedScene = previewEnabled || accountShellEnabled || accountLoginEnabled
      ? await readFile(new URL("./scene.svg", import.meta.url), "utf8") : undefined;
    const startPostgres = () => {
      startAttempted = true;
      return postgres("pg_ctl", ["-D", join(directory, "data"), "-w", "-t", "8", "-l", join(directory, "postgres.log"),
        "-o", `-h '' -k '${directory}' -p 5432`, "start"]);
    };
    let options = {};
    let apiPool, mcpUrl, notificationEvidence;
    if (enabled) {
      directory = await mkdtemp("/tmp/ai-office-runtime-");
      const data = join(directory, "data");
      await postgres("initdb", ["-D", data, "-U", "synthetic", "--auth-local=trust", "--auth-host=reject",
        "-E", "UTF8", "--locale=C"]);
      checkStopping();
      await startPostgres();
      checkStopping();
      const admin = pool("postgres", 1);
      await query(admin, "CREATE DATABASE office_synthetic_test");
      await admin.end();
      pools.pop();
      apiPool = pool(DB, 4);
      const sql = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
      for (const statement of sql.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
        checkStopping();
        await query(apiPool, statement);
      }
      const who = await identities(apiPool, Date.now);
      options = { ...RUNTIME, ...who, pool: apiPool, workerPool: pool(DB, 4), startTimeoutMs: 2500, stopTimeoutMs: 3000 };
      if (notifyEnabled) {
        const { createRoomNotificationHttp } = await import("../../cloudflare-room/src/office-room-notify-http.mjs");
        const { createSyntheticRecipientSink } = await import("../../cloudflare-room/src/office-room-outbox.mjs");
        const { officeId, roomId, grantRef } = RUNTIME.registry[0];
        const scope = { environment: "test", officeId, roomId };
        const openStore = scope => createPgRoomStoragePort({ ...scope, pool: options.workerPool });
        const { batchSize, maxAttempts, leaseMs, deliveryTtlMs } = RUNTIME.workerLimits;
        const sink = createSyntheticRecipientSink({ ...scope, grantRef, recipient: "dot", openStore,
          enabled: true, now: Date.now, limits: { batchSize, maxAttempts, leaseMs, deliveryTtlMs } });
        notification = createRoomNotificationHttp({ ...scope, recipient: "dot", sink, enabled: true });
        await notification.start();
        options.registry = [RUNTIME.registry[0]];
        options.transport = async (message, receive, signal) => {
          await notification.transport(message, receive, signal);
          if (message.seq === 4) reportHint = message;
        };
        const storage = openStore({ ...scope, enabled: true });
        notificationEvidence = () => storage.transaction(tx => Promise.all([
          tx.get("receipt:4:dot"), tx.get("start:t:1:e3"), tx.get("ready:t:1:e3"),
        ]));
      }
    }
    checkStopping();
    runtime = createPortableRuntime({ ...options, enabled });
    const { origin } = await runtime.start();
    checkStopping();
    if (enabled) {
      const { createRuntimeMeeting } = await import("./meeting.mjs");
      const meetingPool = pool(DB, 4);
      let credentialPool;
      if (mcpCredentialEnabled) {
        credentialPool = pool(DB, 2);
        const schema = await readFile(new URL("../../cloudflare-room/schema/portable-mcp-credential-postgres.sql", import.meta.url), "utf8");
        for (const statement of schema.split(";").map(value => value.trim()).filter(Boolean)) {
          checkStopping();
          await query(credentialPool, statement);
        }
      }
      meeting = await createRuntimeMeeting({
        credentialPool,
        openStore: scope => createPgRoomStoragePort({ ...scope, pool: meetingPool }),
      });
      checkStopping();
      mcpUrl = await meeting.start();
      checkStopping();
      await writeFile(MCP_FILE, mcpUrl, { flag: "wx", mode: 0o600 });
      mcpWritten = true;
    }
    if (accountLoginEnabled) {
      const { createAccountLoginRuntime, readOptionalDotPortrait } = await import("./account-login-runtime.mjs");
      // Absent unless an operator bind-mounts a local portrait; never part of the image.
      const dotPng = await readOptionalDotPortrait();
      if (dotPng) console.log("synthetic_office_local_portrait_mounted");
      // The smoke stays on an ephemeral loopback port; only the explicit mode takes the fixed one.
      accountLogin = await createAccountLoginRuntime({ pool: pool(DB, 4), sceneSvg: preRenderedScene, signal: stop.signal,
        listenPort: smokeEnabled ? 0 : ACCOUNT_LOGIN_PORT, emailLogin: emailLoginEnabled, dotPng });
      accountLoginOrigin = await accountLogin.start();
      checkStopping();
      if (!smokeEnabled) {
        const { containerAddress, loopbackRelay } = await import("./account-login.mjs");
        const address = containerAddress();
        if (!address) throw new Error("No container interface to publish");
        accountRelay = await loopbackRelay({ address, port: ACCOUNT_LOGIN_PORT });
        console.log("synthetic_account_login_ready");
        if (emailLoginEnabled) console.log("synthetic_email_login_ready");
      }
    }
    if (previewEnabled) {
      const { createRuntimeOfficePreview } = await import("./office-preview.mjs");
      const { createRuntimeQuotaFixture, assertRuntimeQuota: checkQuota } = await import("./quota-preview.mjs");
      assertRuntimeQuota = checkQuota;
      const previewPool = pool(DB, 2);
      previewQuotaPool = pool(DB, 3);
      const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
      const openStore = scope => createPgRoomStoragePort({ ...scope, pool: previewPool });
      const { createRoomTaskService } = await import("../../cloudflare-room/src/office-room-task-service.mjs");
      const taskService = createRoomTaskService({ ...scope, enabled: true, openStore, now: Date.now, limits: RUNTIME.taskLimits });
      const operatorGrantRef = "grant-syn-preview";
      await taskService.putGrant({ grantRef: operatorGrantRef, kind: "operator", seat: null, expiresAt: Date.now() + 60000 });
      const quotaSql = await readFile(new URL("../../cloudflare-room/schema/office-quota-postgres.sql", import.meta.url), "utf8");
      for (const statement of quotaSql.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
        checkStopping();
        await query(previewQuotaPool, statement);
      }
      const quota = await createRuntimeQuotaFixture({ pool: previewQuotaPool, scope, signal: stop.signal });
      const snapshot = await meeting.previewSnapshot({ openStore, taskId: "t", operatorGrantRef, quota });
      preview = createRuntimeOfficePreview({ snapshot, scope, sceneSvg: preRenderedScene });
      await preview.start();
      checkStopping();
      previewInstance = await preview.initial(stop.signal);
      previewTimer = setTimeout(() => {
        console.error("runtime_preview_smoke_timeout");
        process.exitCode = 1;
        requestStop();
      }, 35000).unref();
    }
    await writeFile(ORIGIN_FILE, origin, { flag: "wx", mode: 0o600 });
    originWritten = true;
    clearTimeout(bootTimer);
    console.log(enabled ? "runtime_synthetic_ready" : "runtime_health_only");
    if (notifyEnabled) {
      notificationTimer = setTimeout(() => {
        console.error("runtime_notification_smoke_timeout");
        process.exitCode = 1;
        requestStop();
      }, 35000).unref();
    }
    if (officeTaskEnabled) {
      officeTaskTimer = setTimeout(() => {
        console.error("runtime_office_task_smoke_timeout");
        process.exitCode = 1;
        requestStop();
      }, 35000).unref();
    }
    if (smokeEnabled) {
      await smoke(origin, apiPool, stop.signal);
      checkStopping();
      await meeting.smoke(mcpUrl, stop.signal);
      checkStopping();
      console.log("synthetic_mcp_meeting_9_of_9");
      if (mcpCredentialEnabled) console.log("synthetic_mcp_credential_revoked");
      if (accountLoginEnabled) {
        const { smokeAccountLogin } = await import("./account-login.mjs");
        await smokeAccountLogin({ runtime: accountLogin, origin: accountLoginOrigin, signal: stop.signal });
        checkStopping();
        console.log("synthetic_account_login_workspace_office_logout");
        if (emailLoginEnabled) {
          const { smokeEmailLogin } = await import("./account-login.mjs");
          const { SYNTHETIC_EMAIL } = await import("./account-login-runtime.mjs");
          await smokeEmailLogin({ runtime: accountLogin, origin: accountLoginOrigin, email: SYNTHETIC_EMAIL, signal: stop.signal });
          checkStopping();
          console.log("synthetic_email_login_pending_403_owner_denied_logout");
        }
      }
      if (officeTaskEnabled) {
        // Its own room, grants, credentials, pools and loopback listener; it restarts this same PG once.
        const { smokeOfficeTaskMcp } = await import("./office-task-mcp.mjs");
        await smokeOfficeTaskMcp({ signal: stop.signal, openPool: max => openPool(DB, max), restartPostgres: async () => {
          await postgres("pg_ctl", ["-D", join(directory, "data"), "-w", "-t", "6", "-m", "immediate", "stop"]);
          startAttempted = false;
          if (!stop.signal.aborted) await startPostgres();
        } });
        checkStopping();
        console.log("synthetic_office_task_mcp_two_leads_verified");
        console.log("synthetic_office_task_mcp_restart_resumed");
      }
      if (accountShellEnabled) {
        const { smokeAccountShell } = await import("./account-shell.mjs");
        await smokeAccountShell({ pool: pool(DB, 2), sceneSvg: preRenderedScene, signal: stop.signal });
        checkStopping();
        console.log("synthetic_account_shell_read_logout");
      }
      if (notification) {
        assert.ok(reportHint, "Worker did not deliver the report over HTTP");
        const before = await notificationEvidence();
        assert.equal(before[0]?.schema, "ai-office.receipt.v1");
        assert.equal(before[0].deliveryId, reportHint.deliveryId);
        assert.ok(before[1] && before[2]);
        await notification.send(reportHint, stop.signal);
        assert.deepEqual(await notificationEvidence(), before);
        console.log("synthetic_notification_receipt_replayed");

        await postgres("pg_ctl", ["-D", join(directory, "data"), "-w", "-t", "6", "-m", "immediate", "stop"]);
        startAttempted = false;
        try {
          await assert.rejects(notification.send(reportHint, stop.signal), { code: /^(E_NOTIFY_UNAVAILABLE|E_NOTIFY_REJECTED)$/ });
        } finally {
          if (!stop.signal.aborted) await startPostgres();
        }
        checkStopping();
        await notification.send(reportHint, stop.signal);
        assert.deepEqual(await notificationEvidence(), before);
        console.log("synthetic_notification_receipt_recovered");
      }
      if (preview) {
        assertRuntimeQuota(await preview.completed(stop.signal, previewInstance));
        await query(previewQuotaPool, "ALTER TABLE office_quota_synthetic.readings RENAME TO unavailable_readings");
        try {
          assertRuntimeQuota(await preview.completed(stop.signal, previewInstance), true);
        } finally {
          await query(previewQuotaPool, "ALTER TABLE office_quota_synthetic.unavailable_readings RENAME TO readings");
        }
        assertRuntimeQuota(await preview.completed(stop.signal, previewInstance));
        checkStopping();
        await postgres("pg_ctl", ["-D", join(directory, "data"), "-w", "-t", "6", "-m", "immediate", "stop"]);
        startAttempted = false;
        try { await preview.unavailable(stop.signal); }
        finally { if (!stop.signal.aborted) await startPostgres(); }
        checkStopping();
        assertRuntimeQuota(await preview.completed(stop.signal, previewInstance));
        console.log("synthetic_office_quota_preview_recovered");
        console.log("synthetic_office_preview_recovered");
      }
    } else await stopped;
  } catch {
    if (!stop.signal.aborted) {
      console.error("runtime_failed");
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(bootTimer);
    clearTimeout(previewTimer);
    clearTimeout(notificationTimer);
    clearTimeout(officeTaskTimer);
    requestStop();
    async function cleanup(work) {
      try { await work(); return true; }
      catch {
        console.error("runtime_cleanup_failed");
        process.exitCode = 1;
        return false;
      }
    }
    if (originWritten) await cleanup(() => rm(ORIGIN_FILE));
    if (mcpWritten) await cleanup(() => rm(MCP_FILE));
    if (accountRelay) await cleanup(() => accountRelay.close());
    if (accountLogin) await cleanup(() => accountLogin.close());
    if (preview) await cleanup(() => preview.close());
    if (meeting) await cleanup(() => meeting.close());
    const workerStopped = !runtime || await cleanup(() => runtime.stop());
    const channelDrained = !notification || await cleanup(() => notification.close());
    // A receiver can still hold a checkout if its bounded drain failed. Leave
    // teardown to the disposable container in that case.
    if (!notification || (workerStopped && channelDrained)) {
      await cleanup(async () => {
        const ended = await Promise.allSettled(pools.map(value => value.end()));
        if (ended.some(result => result.status === "rejected")) throw new Error("Pool cleanup failed");
      });
      let canRemove = !startAttempted;
      if (startAttempted) await cleanup(async () => {
        await postgres("pg_ctl", ["-D", join(directory, "data"), "-w", "-t", "6", "-m", "fast", "stop"]);
        canRemove = true;
      });
      if (directory && canRemove) await cleanup(() => rm(directory, { recursive: true, force: true }));
    }
    // Keep the unref'ed watchdog armed if a leaked handle prevents process exit.
    if (process.exitCode !== 1) console.log("runtime_stopped");
  }
}

const args = process.argv.slice(2).join(" ");
if (args === "--healthcheck") {
  process.exitCode = await healthcheck().catch(() => false) ? 0 : 1;
} else if (["", "--health-only", "--synthetic", "--synthetic --smoke", "--synthetic --smoke --preview", "--synthetic --smoke --notify", "--synthetic --smoke --mcp-credentials", "--synthetic --smoke --account-shell", "--synthetic --smoke --account-login", "--synthetic --account-login", "--synthetic --account-login --email-login", "--synthetic --smoke --account-login --email-login", "--synthetic --smoke --office-task-mcp"].includes(args)) {
  // The synthetic Email login is off unless one of the two named Email modes is given.
  // The seat task tools smoke runs only as the exact `--synthetic --smoke --office-task-mcp`, combined with nothing else.
  await run(args.startsWith("--synthetic"), args.includes("--smoke"), args.endsWith("--preview"), args.endsWith("--notify"), args.endsWith("--mcp-credentials"), args.endsWith("--account-shell"), args.endsWith("--account-login") || args.endsWith("--email-login"),
    args.endsWith("--account-login --email-login"), args === "--synthetic --smoke --office-task-mcp");
} else {
  console.error("runtime_invalid_mode");
  process.exitCode = 1;
}
