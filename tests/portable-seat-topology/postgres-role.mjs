// The db-network PostgreSQL of the seat fixture. Data lives on tmpfs. A random
// password is made for this run, set for the one database user, and handed to
// core through a memory-backed volume once the database accepts connections.
// Local socket connections stay inside this container; network connections
// need the password and come only from the db network.
import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { writeOnce } from "./handoff.mjs";
import { DATABASE, DB_USER, PATHS, WAIT_MS } from "./fixture.mjs";

const BIN = "/usr/lib/postgresql/17/bin";
const run = promisify(execFile);

/** `listen` is "*" in the container (its only network is db); tests pass "" for the socket only. */
export async function runPostgres({ signal, bin = BIN, paths = PATHS, say, listen = "*", Pool }) {
  Pool ??= (await import("pg")).default.Pool;
  const password = randomBytes(24).toString("base64url");
  const pwfile = join(paths.pgSocket, "initdb-pw");
  await writeFile(pwfile, password, { mode: 0o600, flag: "wx" });
  try {
    await run(join(bin, "initdb"), ["-D", paths.pgData, "-U", DB_USER, "--pwfile", pwfile, "-A", "scram-sha-256",
      "-E", "UTF8", "--locale=C"], { env: { PATH: "/usr/bin:/bin", LANG: "C" }, timeout: 30000 });
  } finally {
    await rm(pwfile, { force: true });
  }
  await writeFile(join(paths.pgData, "pg_hba.conf"),
    "local all " + DB_USER + " trust\nhost all " + DB_USER + " samenet scram-sha-256\n", { mode: 0o600 });
  const server = spawn(join(bin, "postgres"), ["-D", paths.pgData, "-k", paths.pgSocket, "-p", "5432",
    "-c", "listen_addresses=" + listen, "-c", "password_encryption=scram-sha-256"], { stdio: ["ignore", "ignore", "ignore"] });
  const exited = new Promise(resolve => server.once("exit", code => resolve(code)));
  const stop = () => server.kill("SIGINT");
  signal.addEventListener("abort", stop, { once: true });
  try {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const admin = new Pool({ host: paths.pgSocket, port: 5432, user: DB_USER, database: "postgres", max: 1 });
      admin.on?.("error", () => {});
      try {
        const client = await admin.connect();
        try {
          await client.query("CREATE DATABASE " + DATABASE);
        } finally {
          client.release();
        }
        break;
      } catch (error) {
        if (error.code === "42P04") break;
        if (signal.aborted || Date.now() >= deadline) throw Object.assign(new Error("E_PG_START"), { code: "E_PG_START" });
        await delay(200);
      } finally {
        await admin.end();
      }
    }
    await writeOnce(paths.dbHandoff, password);
    await writeFile(paths.ready("postgres"), "ready\n");
    say("seat_topology_postgres_ready");
    return await exited;
  } finally {
    signal.removeEventListener("abort", stop);
    if (server.exitCode === null) stop();
    await exited;
  }
}
