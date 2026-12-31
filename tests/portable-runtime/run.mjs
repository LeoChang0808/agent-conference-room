// Test-only container entrypoint. Every database is created inside this process's
// private temporary directory. No caller can supply an existing DB destination.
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

async function run(enabled, smokeEnabled) {
  const pools = [];
  const stop = new AbortController();
  let directory, runtime, meeting, startAttempted = false, originWritten = false, mcpWritten = false;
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

  function pool(database, max) {
    const value = new pg.Pool({ host: directory, port: 5432, database, user: "synthetic",
      password: "", ssl: false, max, connectionTimeoutMillis: 750, query_timeout: 6500 });
    value.on("error", () => {});
    pools.push(value);
    return value;
  }

  try {
    let options = {};
    let apiPool, mcpUrl;
    if (enabled) {
      directory = await mkdtemp("/tmp/ai-office-runtime-");
      const data = join(directory, "data");
      await postgres("initdb", ["-D", data, "-U", "synthetic", "--auth-local=trust", "--auth-host=reject",
        "-E", "UTF8", "--locale=C"]);
      checkStopping();
      startAttempted = true;
      await postgres("pg_ctl", ["-D", data, "-w", "-t", "8", "-l", join(directory, "postgres.log"),
        "-o", `-h '' -k '${directory}' -p 5432`, "start"]);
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
    }
    checkStopping();
    runtime = createPortableRuntime({ ...options, enabled });
    const { origin } = await runtime.start();
    checkStopping();
    if (enabled) {
      const { createRuntimeMeeting } = await import("./meeting.mjs");
      const meetingPool = pool(DB, 4);
      meeting = await createRuntimeMeeting({
        openStore: scope => createPgRoomStoragePort({ ...scope, pool: meetingPool }),
      });
      checkStopping();
      mcpUrl = await meeting.start();
      checkStopping();
      await writeFile(MCP_FILE, mcpUrl, { flag: "wx", mode: 0o600 });
      mcpWritten = true;
    }
    await writeFile(ORIGIN_FILE, origin, { flag: "wx", mode: 0o600 });
    originWritten = true;
    clearTimeout(bootTimer);
    console.log(enabled ? "runtime_synthetic_ready" : "runtime_health_only");
    if (smokeEnabled) {
      await smoke(origin, apiPool, stop.signal);
      checkStopping();
      await meeting.smoke(mcpUrl, stop.signal);
      checkStopping();
      console.log("synthetic_mcp_meeting_9_of_9");
    } else await stopped;
  } catch {
    if (!stop.signal.aborted) {
      console.error("runtime_failed");
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(bootTimer);
    requestStop();
    async function cleanup(work) {
      try { await work(); }
      catch {
        console.error("runtime_cleanup_failed");
        process.exitCode = 1;
      }
    }
    if (originWritten) await cleanup(() => rm(ORIGIN_FILE));
    if (mcpWritten) await cleanup(() => rm(MCP_FILE));
    if (meeting) await cleanup(() => meeting.close());
    if (runtime) await cleanup(() => runtime.stop());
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
    // Keep the unref'ed watchdog armed if a leaked handle prevents process exit.
    if (process.exitCode !== 1) console.log("runtime_stopped");
  }
}

const args = process.argv.slice(2).join(" ");
if (args === "--healthcheck") {
  process.exitCode = await healthcheck().catch(() => false) ? 0 : 1;
} else if (["", "--health-only", "--synthetic", "--synthetic --smoke"].includes(args)) {
  await run(args.startsWith("--synthetic"), args.endsWith("--smoke"));
} else {
  console.error("runtime_invalid_mode");
  process.exitCode = 1;
}
