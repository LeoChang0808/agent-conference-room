// The runtime's PostgreSQL on its persistent data volume. init() runs initdb
// only on an empty volume; start() runs the server and never re-initialises;
// stop() asks for a fast shutdown and waits. Local socket connections stay in
// the container; network logins need the password and come from the db network.
import { spawn, execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { dataDirectory, isEmptyDirectory } from "./files.mjs";
import { DATABASE, DB_ACCOUNT_USER, DB_CORE_USER, DB_USER } from "./layout.mjs";

const run = promisify(execFile);
const ENV = { PATH: "/usr/bin:/bin", LANG: "C" };
const coded = code => Object.assign(new Error(code), { code });

export async function initCluster({ bin, pgData, runDir, password }) {
  if (!await isEmptyDirectory(pgData)) throw coded("E_DATA_PRESENT");
  await dataDirectory(pgData, { fresh: true });
  const pwfile = join(runDir, "initdb-" + process.pid);
  await writeFile(pwfile, password, { mode: 0o600, flag: "wx" });
  try {
    await run(join(bin, "initdb"), ["-D", pgData, "-U", DB_USER, "--pwfile", pwfile, "-A", "scram-sha-256", "-E", "UTF8",
      "--locale=C", "--data-checksums"], { env: ENV, timeout: 60000 });
  } finally {
    await rm(pwfile, { force: true });
  }
  await dataDirectory(pgData);
  await writeFile(join(pgData, "pg_hba.conf"), `local all ${DB_USER} trust\nhost ${DATABASE} ${DB_USER},${DB_CORE_USER},${DB_ACCOUNT_USER} samenet scram-sha-256\n`,
    { mode: 0o600 });
}

/** Starts the server; resolves once a socket connection works. Returns { exited, stop }. */
export async function startCluster({ bin, pgData, socketDir, listen, Pool, signal, waitMs = 60000 }) {
  if (await isEmptyDirectory(pgData)) throw coded("E_NOT_INITIALIZED");
  await dataDirectory(pgData);
  const server = spawn(join(bin, "postgres"), ["-D", pgData, "-k", socketDir, "-p", "5432", "-c", "listen_addresses=" + listen,
    "-c", "password_encryption=scram-sha-256", "-c", "fsync=on", "-c", "synchronous_commit=on", "-c", "full_page_writes=on"],
  { stdio: ["ignore", "ignore", "ignore"] });
  const exited = new Promise(resolve => server.once("exit", code => resolve(code)));
  const stop = async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGINT");
    return exited;
  };
  const deadline = Date.now() + waitMs;
  for (;;) {
    const probe = new Pool({ host: socketDir, port: 5432, user: DB_USER, database: "postgres", max: 1 });
    probe.on?.("error", () => {});
    try {
      const client = await probe.connect();
      client.release();
      break;
    } catch {
      if (signal?.aborted || server.exitCode !== null || Date.now() >= deadline) {
        await stop();
        throw coded("E_PG_START");
      }
      await delay(200);
    } finally {
      await probe.end();
    }
  }
  return { exited, stop };
}

export async function socketQuery(Pool, socketDir, database, sql) {
  const pool = new Pool({ host: socketDir, port: 5432, user: DB_USER, database, max: 1 });
  pool.on?.("error", () => {});
  try {
    const client = await pool.connect();
    try {
      return await client.query(sql);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
