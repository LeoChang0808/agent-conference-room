import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { exerciseOfficePreview } from "./support/office-preview-scenario.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql) {
  const client = await pool.connect();
  try { return await client.query(sql); }
  finally { client.release(); }
}

test("Office preview over disposable PostgreSQL on the same listener through outage and recovery", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      const results = await Promise.allSettled([...pools].map(async pool => pool.end()));
      if (results.some(result => result.status === "rejected")) throw new Error("PG pool close failed");
    } finally { await cluster.remove(); }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  const pool = track(cluster.pool());
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, sql);
  await t.test("shared read-only HTTP contract", child => exerciseOfficePreview(child,
    scope => createPgRoomStoragePort({ ...scope, pool }), async work => {
      cluster.stop();
      try { await work(); }
      finally { cluster.start(); }
    }));
});
