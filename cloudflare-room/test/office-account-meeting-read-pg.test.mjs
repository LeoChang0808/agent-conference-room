import assert from "node:assert/strict";
import test from "node:test";
import { createRoom, operator } from "../src/core.mjs";
import { createPgAccountOfficeSnapshot } from "../src/office-account-meeting-read-pg.mjs";
import { NOW, hash } from "./contracts/account-read-cases.mjs";

test("owner meeting read returns only display state and denies stale or invalid snapshots", async () => {
  const state = createRoom({ title: "private title", context: "private context", tasks: {}, confirm: true, synthetic: true }, NOW);
  operator(state, "open", { confirm: true }, NOW);
  const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
  const envelope = { schema: "ai-office.room-record.v2", ...scope, record: "meeting-state", value: { state } };
  const row = {
    standby: "false", account_id: "private-account", live_account_id: "private-account",
    session_revoked_at: null, account_revoked_at: null, membership_revoked_at: null,
    role: "owner", mapped_room_id: scope.roomId, title: "private projection",
    status: "open", revision: "1", synthetic: "1", expires_at: String(NOW + 100), idle_expires_at: String(NOW + 50),
    meeting_record: JSON.stringify(envelope),
  };
  let patch = {}, now = NOW;
  const statements = [];
  const releases = [];
  const pool = { async connect() {
    return { release: destroy => releases.push(destroy), async query(sql, params) {
      statements.push(sql.trim());
      if (params) {
        assert.deepEqual(params, ["test", hash("viewer"), scope.officeId, scope.roomId, now]);
        assert.match(sql, /LEFT JOIN office_synthetic\.room_records/);
        assert.match(sql, /m\.role = 'owner'/);
      }
      return { rows: params ? [{ ...row, ...patch }] : [] };
    } };
  } };
  const options = { pool, ...scope, meetingId: state.id, now: () => now };
  const token = hash("viewer");
  const reader = createPgAccountOfficeSnapshot({ ...options, enabled: true });
  assert.deepEqual(await createPgAccountOfficeSnapshot(options).read(token), { available: false });
  assert.deepEqual(statements, []);
  assert.deepEqual(await reader.read(token), { available: true, meeting: {
    open: true, phase: "proposal", counts: { proposal: 0, review: 0, revision: 0 },
    seats: { dot: "not_requested", claude: "not_requested", grok: "not_requested" },
  }, task: null, quota: [] });
  assert.deepEqual(statements.map(sql => sql.split(/\s+/)[0]), ["BEGIN", "SET", "SET", "SELECT", "ROLLBACK"]);
  assert.match(statements[0], /READ ONLY$/);
  for (const changes of [{ standby: "true" }, { role: "viewer" }, { mapped_room_id: "room-syn-b" },
    { meeting_record: JSON.stringify({ ...envelope, officeId: "office-syn-b" }) },
    { meeting_record: JSON.stringify({ ...envelope, value: { state: { ...state, phase: "review" } } }) },
  ]) {
    patch = changes;
    assert.deepEqual(await reader.read(token), { available: false });
  }
  assert.ok(releases.includes(true), "standby checkout discarded");
  const down = createPgAccountOfficeSnapshot({ ...options, enabled: true, pool: {
    async connect() { throw new Error("Database unavailable"); },
  } });
  assert.deepEqual(await down.read(token), { available: false });
  patch = {};
  now = NOW + 50;
  assert.deepEqual(await reader.read(token), { available: false });
  // A new reader with a different fixed meeting cannot consume this valid record.
  now = NOW;
  assert.deepEqual(await createPgAccountOfficeSnapshot({ ...options, enabled: true,
    meetingId: "00000000-0000-0000-0000-000000000005" }).read(token), { available: false });
});
