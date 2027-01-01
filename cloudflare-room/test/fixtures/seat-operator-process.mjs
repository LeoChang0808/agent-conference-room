// Test only: one seat operator process against a throwaway PostgreSQL test
// cluster, for the two-process test. Arguments: socket directory, checkpoint
// path, lock path, clock (ms), then the operator command.
import { createPgRoomStoragePort } from "../../src/office-room-storage-pg.mjs";
import { createSeatCheckpoint, createSeatOperator } from "../../src/office-room-seat-authority.mjs";
import { runSeatOperatorCommand } from "../../src/office-room-seat-operator-cli.mjs";
import { testPool } from "../support/pg-test-cluster.mjs";

const ROOM = { environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
const [host, checkpointPath, lockPath, clock, ...command] = process.argv.slice(2);
const pool = await testPool(host, 2);
try {
  const checkpoint = createSeatCheckpoint({ path: checkpointPath, ...ROOM });
  const operator = createSeatOperator({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...ROOM,
    now: () => Number(clock), checkpoint, lockPath, lockWaitMs: 30000, enabled: true });
  process.exitCode = await runSeatOperatorCommand(command, { operator, stdout: process.stdout, stderr: process.stderr });
} finally {
  await pool.end();
}
