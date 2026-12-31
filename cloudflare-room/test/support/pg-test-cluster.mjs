// Test only: a throwaway PostgreSQL cluster in a temporary directory, reachable
// through a private unix socket with no TCP port. It never uses an existing
// server or database. ROOM_PG_BIN names the PostgreSQL bin directory.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool as BuiltInPool } from "./pg-test-client.mjs";

export async function startCluster() {
  const bin = process.env.ROOM_PG_BIN;
  if (!bin) throw new Error("ROOM_PG_BIN must name a PostgreSQL bin directory; see ROOM-STORAGE-PG.md");
  // ROOM_PG_CLIENT=pg uses an already installed node-postgres instead.
  const Pool = process.env.ROOM_PG_CLIENT === "pg" ? (await import("pg")).default.Pool : BuiltInPool;
  const directory = await mkdtemp(join(tmpdir(), "office-pg-"));
  const data = join(directory, "data");
  const run = (program, args) => execFileSync(join(bin, program), args, { stdio: "ignore" });
  const start = () => run("pg_ctl", ["-D", data, "-w", "-l", join(directory, "log"),
    "-o", `-h '' -k '${directory}' -p 5432`, "start"]);
  // Immediate stop skips the shutdown checkpoint, so a restart runs recovery.
  const stop = () => run("pg_ctl", ["-D", data, "-w", "-m", "immediate", "stop"]);

  run("initdb", ["-D", data, "-U", "synthetic", "-A", "trust", "-E", "UTF8", "--locale=C"]);
  start();
  const pool = (database, max) => new Pool({ host: directory, port: 5432, user: "synthetic", database, max });
  return {
    pool: (max = 4) => pool("office_synthetic_test", max),
    admin: () => pool("postgres", 1),
    restart() { stop(); start(); },
    async remove() {
      try {
        stop();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
