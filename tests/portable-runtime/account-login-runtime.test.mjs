import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { call, FETCH } from "../../cloudflare-room/test/support/account-http.mjs";
import { query } from "../../cloudflare-room/test/support/account-read-pool.mjs";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { createAccountLoginRuntime } from "./account-login-runtime.mjs";

const NAV = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const SESSION = "__Host-office-account-test";
const CSRF = "__Host-office-csrf-test";

// A 1x1 PNG stands in for a locally mounted portrait; no private image is used.
const PORTRAIT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4uUAAAAASUVORK5CYII=", "base64");
const IMAGE = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" };

for (const dotPng of [undefined, PORTRAIT]) test("disposable runtime signs in an existing synthetic owner and reads its real meeting" +
  (dotPng ? ", showing a mounted portrait to that owner only" : ""), {
  skip: !process.env.ROOM_PG_BIN,
}, async () => {
  const cluster = await startCluster();
  const admin = cluster.admin();
  const pool = cluster.pool(4);
  let runtime;
  try {
    await query(admin, "CREATE DATABASE office_synthetic_test");
    const roomSchema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of roomSchema.replace(/^\s*--.*$/gm, "").split(";").map(value => value.trim()).filter(Boolean)) {
      await query(pool, sql);
    }
    const sceneSvg = process.env.OFFICE_PREVIEW_TEST_SCENE ? await readFile(process.env.OFFICE_PREVIEW_TEST_SCENE, "utf8") : undefined;
    runtime = await createAccountLoginRuntime({ pool, sceneSvg, signal: AbortSignal.timeout(15000), dotPng });
    const origin = await runtime.start();
    const jar = new Map();
    async function send(path, { headers, ...options } = {}) {
      // Never follow a redirect or address supplied by a provider.
      assert.ok(typeof path === "string" && path.startsWith("/") && !path.startsWith("//"));
      const cookie = [...jar].map(([name, value]) => name + "=" + value).join("; ");
      const response = await call(origin, path, { ...options, headers: { ...(cookie ? { cookie } : {}), ...headers } });
      for (const header of response.cookies) {
        const [pair, ...attrs] = header.split(";").map(value => value.trim());
        const separator = pair.indexOf("=");
        assert.ok(separator > 0 && attrs.includes("Secure") && attrs.includes("Path=/"));
        const name = pair.slice(0, separator);
        if (attrs.includes("Max-Age=0")) jar.delete(name);
        else jar.set(name, pair.slice(separator + 1));
      }
      return response;
    }
    // Not mounted: no route at all. Mounted: only the live owner session gets it.
    async function portrait(expected) {
      const answer = await send("/avatars/dot.png", { headers: IMAGE });
      const status = dotPng ? expected : 404;
      assert.equal(answer.status, status);
      assert.deepEqual(answer.cookies, []);
      assert.equal(answer.headers["cache-control"], "no-store");
      if (status === 200) {
        assert.equal(answer.headers["content-type"], "image/png");
        assert.equal(Number(answer.headers["content-length"]), PORTRAIT.length);
        assert.equal(answer.headers["cross-origin-resource-policy"], "same-origin");
      } else assert.doesNotMatch(answer.headers["content-type"] ?? "", /image/);
    }
    const count = async () => (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions")).rows[0].n;

    assert.equal(await count(), "0");
    const shell = await send("/", { headers: NAV });
    assert.equal(shell.status, 200);
    assert.match(shell.text, /href="\/account"/);
    // The legacy approved scene, with its vector portraits only (no mounted image).
    for (const marker of ['id="office-lite"', 'class="locale-switch"', '<div class="avatar-bubble" aria-hidden="true">',
      'id="state-GPT"', 'id="office-clock"', "@keyframes eyesClosed"]) assert.ok(shell.text.includes(marker), marker);
    assert.equal(/<image href="\/avatars\/dot\.png"/.test(shell.text), Boolean(dotPng));
    await portrait(401);
    const account = await send("/account", { headers: NAV });
    assert.match(account.text, /href="\/auth\/google\/test-login"/);
    // The synthetic Email entry exists only with the explicit Email opt-in.
    assert.doesNotMatch(account.text, /synthetic-email-login-entry|\/auth\/email\//);
    assert.match(account.text, /id="office-entry" href="\/"/);
    assert.deepEqual((await send("/snapshot", { headers: FETCH })).body, { available: false });
    const control = await send("/auth/google/test-login", { headers: NAV });
    assert.equal(control.status, 200);
    assert.equal(jar.has(SESSION), false);
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);

    const boot = await send("/auth/google/start", { headers: FETCH });
    assert.equal(boot.status, 200);
    const started = await send("/auth/google/start", {
      method: "POST", headers: { ...FETCH, origin, "x-account-csrf": boot.body.csrf },
    });
    assert.equal(started.status, 200);
    assert.ok(started.body.location.startsWith("/auth/google/synthetic-authorize?"));
    const consent = await send(started.body.location, { headers: NAV });
    assert.equal(consent.status, 200);
    const state = consent.text.match(/name="state" value="([A-Za-z0-9_-]{43})"/)?.[1];
    assert.ok(state);
    const body = new URLSearchParams({ state }).toString();
    const granted = await send("/auth/google/synthetic-authorize", { method: "POST", body,
      headers: { ...NAV, origin, "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length) } });
    assert.equal(granted.status, 303);
    assert.ok(granted.headers.location.startsWith("/auth/google/callback?"));
    const callback = await send(granted.headers.location, { headers: NAV });
    assert.deepEqual([callback.status, callback.headers.location], [303, "/account"]);
    const token = jar.get(SESSION), csrf = jar.get(CSRF);
    assert.ok(token && csrf);
    const digest = createHash("sha256").update(token).digest("hex");
    const workspace = await send("/api/workspace", { headers: FETCH });
    assert.deepEqual([workspace.status, workspace.body], [200, runtime.expectedWorkspace]);
    assert.equal(await count(), "1");
    assert.deepEqual((await query(pool, "SELECT role FROM account_synthetic.account_memberships")).rows, [{ role: "owner" }]);

    const expected = { available: true, meeting: {
      open: true, phase: "proposal", counts: { proposal: 1, review: 0, revision: 0 },
      seats: { dot: "approved", claude: "not_requested", grok: "not_requested" },
    }, task: null, quota: [] };
    const snapshot = await send("/snapshot", { headers: FETCH });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.headers["cache-control"], "no-store");
    const { instance, checkedAt, ...display } = snapshot.body;
    assert.equal(instance, "local-account");
    assert.ok(Number.isFinite(Date.parse(checkedAt)));
    const { board, ...meetingOnly } = display;
    assert.deepEqual(meetingOnly, expected);
    // The owner's read-only synthetic task board: both fixture tasks, every event,
    // newest first, by allowlist only.
    assert.deepEqual([board.available, board.synthetic, board.truncated], [true, true, { tasks: false, events: false }]);
    assert.deepEqual(board.tasks.map(task => [task.taskId, task.state, task.assignee]),
      [["task-syn-board-a", "verified", "claude"], ["task-syn-board-b", "blocked", "grok"]]);
    assert.deepEqual(board.events.map(event => event.seq), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    assert.deepEqual(Object.keys(board.tasks[0]).sort(), ["acceptance", "assignee", "attempt", "dependsOn", "lastEventAt",
      "reportEventId", "state", "taskId", "title", "version"]);
    for (const event of board.events) assert.deepEqual(Object.keys(event).sort(),
      ["actor", "attempt", "committedAt", "eventId", "payload", "seq", "taskId", "type", "version"]);
    const reported = board.events.find(event => event.type === "task.reported");
    const verified = board.events.find(event => event.type === "task.verified");
    assert.deepEqual([reported.actor, verified.actor], [{ kind: "agent", seat: "claude" }, { kind: "agent", seat: "dot" }]);
    assert.equal(verified.payload.reportEventId, reported.eventId);
    assert.doesNotMatch(JSON.stringify(snapshot.body), /grantRef|grant-syn|inbox|audit|idem:|cursor|contentHash|__Host|tokenHash/);
    const stored = await runtime.readMeeting(digest);
    assert.deepEqual(stored, { ...expected, board: stored.board });
    assert.deepEqual(stored.board, board);

    // Read-only: reading the board writes nothing. Another room's records never
    // appear; the limits hold; one damaged task record makes only the board unknown.
    const recordCount = async () => (await query(pool, "SELECT count(*)::text AS n FROM office_synthetic.room_records")).rows[0].n;
    const { officeId, roomId } = runtime.expectedWorkspace;
    const envelope = (room, record, value) => JSON.stringify({ schema: "ai-office.room-record.v2", environment: "test",
      officeId, roomId: room, record, value });
    const fakeTask = (taskId, room = roomId) => [`task:${taskId}`, envelope(room, `task:${taskId}`, { schema: "ai-office.task.v1",
      synthetic: true, taskId, attempt: 1, title: "Extra synthetic task", assignee: "grok",
      acceptance: [{ id: "ac-1", check: "Synthetic check", evidence: "Synthetic evidence" }], dependsOn: [],
      reportEventId: null, version: 1, lastEventAt: "2030-01-01T00:00:00.000Z", state: "assigned" })];
    const fakeEvent = (seq, taskId) => [`event:${seq}`, JSON.stringify({ schema: "ai-office.event.v1", synthetic: true, seq, taskId,
      attempt: 1, eventId: `evt-syn-extra-${seq}`, version: 1, type: "progress.posted",
      actor: { kind: "agent", seat: "grok", grantRef: "grant-syn-hidden" }, committedAt: "2030-01-01T00:00:00.000Z",
      payload: { done: "Synthetic", current: "Synthetic", nextCheckpoint: "Synthetic" } })];
    const insert = async (room, [record, value]) => query(pool, `INSERT INTO office_synthetic.room_records
      (environment, office_id, room_id, record, value) VALUES ('test', $1, $2, $3, $4::json)`, [officeId, room, record, value]);
    // Independent QA: conditional-request replay and opaque authorization/read failures.
    const conditional = { ...FETCH, "if-none-match": '"opaque-test-validator"', "if-modified-since": "Wed, 01 Jan 2031 00:00:00 GMT" };
    const normalized = response => {
      const { date, ...headers } = response.headers;
      assert.equal(response.status, 401);
      assert.equal(headers["cache-control"], "no-store");
      assert.equal(headers.etag, undefined);
      assert.equal(headers["last-modified"], undefined);
      return { body: response.text, headers, cookies: response.cookies };
    };
    const anonymous = normalized(await send("/snapshot", { headers: { ...conditional, cookie: "" } }));
    const compare = async () => assert.deepEqual(normalized(await send("/snapshot", { headers: conditional })), anonymous);
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = 1");
    await compare();
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = NULL");
    await query(pool, "UPDATE account_synthetic.account_sessions SET revoked_at = 1");
    await compare();
    await query(pool, "UPDATE account_synthetic.account_sessions SET revoked_at = NULL");
    await query(pool, "ALTER TABLE office_synthetic.room_records RENAME TO qa_unavailable_records");
    try { await compare(); } finally { await query(pool, "ALTER TABLE office_synthetic.qa_unavailable_records RENAME TO room_records"); }
    assert.equal((await send("/snapshot", { headers: conditional })).status, 200);
    const malformed = await send("/snapshot?roomId=room-syn-other", { headers: conditional });
    assert.equal(malformed.status, 404); // routing rejection, not an authorization oracle
    assert.doesNotMatch(malformed.text, /board|task-syn|grantRef/);
    const before = await recordCount();
    await send("/snapshot", { headers: FETCH });
    assert.equal(await recordCount(), before);
    await query(pool, "INSERT INTO office_synthetic.room_anchors VALUES ('test', $1, 'room-syn-other')", [officeId]);
    await insert("room-syn-other", fakeTask("task-syn-other", "room-syn-other"));
    await insert("room-syn-other", fakeEvent(99, "task-syn-other"));
    // Same taskId and colliding event seq in another room or office are not selected.
    const sameId = fakeEvent(10, "task-syn-board-a");
    sameId[1] = sameId[1].replace('"Synthetic"', '"FOREIGN_ROOM_EVENT_CANARY"');
    await insert("room-syn-other", sameId);
    await query(pool, "INSERT INTO office_synthetic.room_anchors VALUES ('test', 'office-syn-other', $1)", [roomId]);
    await query(pool, "INSERT INTO office_synthetic.room_records VALUES ('test','office-syn-other',$1,$2,$3::json)", [roomId, sameId[0], sameId[1].replace("FOREIGN_ROOM_EVENT_CANARY","FOREIGN_OFFICE_EVENT_CANARY")]);
    await assert.rejects(query(pool, "INSERT INTO office_synthetic.room_anchors VALUES ('production','office-syn-other',$1)", [roomId]));
    // Nested unknown fields in a same-room event fail closed; actor grantRef is dropped.
    const nested = JSON.parse(fakeEvent(91,"task-syn-board-a")[1]);
    nested.payload.grantRef = "NESTED_GRANT_CANARY";
    nested.payload.operatorNote = "NESTED_OPERATOR_NOTE_CANARY";
    await insert(roomId, ["event:91", JSON.stringify(nested)]);
    const bad = await send("/snapshot", { headers: FETCH });
    assert.deepEqual(bad.body.board, { available: false });
    assert.doesNotMatch(bad.text, /NESTED_GRANT_CANARY|NESTED_OPERATOR_NOTE_CANARY/);
    await query(pool, "DELETE FROM office_synthetic.room_records WHERE environment='test' AND office_id=$1 AND room_id=$2 AND record='event:91'", [officeId, roomId]);
    const isolated = (await send("/snapshot", { headers: FETCH })).body.board;
    assert.deepEqual([isolated.tasks.length, isolated.events.length], [2, 10]);
    assert.doesNotMatch(JSON.stringify(isolated), /task-syn-other|FOREIGN_ROOM_EVENT_CANARY|FOREIGN_OFFICE_EVENT_CANARY/);
    // Even a corrupted fixture row cannot expose an unresolved task reference.
    const unverified = fakeTask("task-syn-unverified-dependency");
    const record = JSON.parse(unverified[1]);
    record.value.dependsOn = [
      { taskId: "task-syn-board-a", needs: "Known same-room note" },
      { taskId: "task-syn-other", needs: "FOREIGN_DEPENDENCY_NOTE_CANARY" },
    ];
    record.value.supersedes = "task-syn-other";
    await insert(roomId, [unverified[0], JSON.stringify(record)]);
    const referenceBoard = (await send("/snapshot", { headers: FETCH })).body.board;
    const projected = referenceBoard.tasks.find(item => item.taskId === record.value.taskId);
    assert.deepEqual(projected.dependsOn, [
      { kind: "task", taskId: "task-syn-board-a", needs: "Known same-room note" },
      { kind: "unknown" },
    ]);
    assert.deepEqual(projected.supersedes, { kind: "unknown" });
    assert.doesNotMatch(JSON.stringify(referenceBoard), /task-syn-other|FOREIGN_DEPENDENCY_NOTE_CANARY/);
    await query(pool, "DELETE FROM office_synthetic.room_records WHERE environment='test' AND office_id=$1 AND room_id=$2 AND record=$3", [officeId, roomId, unverified[0]]);
    for (let i = 0; i < 20; i++) await insert(roomId, fakeTask(`task-syn-extra-${String(i).padStart(2, "0")}`));
    for (let seq = 11; seq <= 60; seq++) await insert(roomId, fakeEvent(seq, "task-syn-extra-00"));
    const limited = (await send("/snapshot", { headers: FETCH })).body.board;
    assert.deepEqual([limited.tasks.length, limited.events.length, limited.truncated], [20, 50, { tasks: true, events: true }]);
    assert.deepEqual([limited.events[0].seq, limited.events.at(-1).seq], [60, 11]);
    assert.doesNotMatch(JSON.stringify(limited), /grantRef|grant-syn/);
    await insert(roomId, ["task:task-syn-damaged", envelope(roomId, "task:task-syn-damaged", { schema: "ai-office.task.v1", synthetic: true })]);
    const damaged = await send("/snapshot", { headers: FETCH });
    assert.deepEqual([damaged.status, damaged.body.available, damaged.body.board], [200, true, { available: false }]);
    assert.equal(damaged.body.meeting.phase, "proposal");
    await portrait(200);
    for (const headers of [{ ...IMAGE, "sec-fetch-site": "cross-site" }, { ...IMAGE, origin: "https://foreign.invalid" },
      { ...IMAGE, "sec-fetch-dest": "iframe" }]) {
      assert.equal((await send("/avatars/dot.png", { headers })).status, dotPng ? 403 : headers.origin ? 403 : 404);
    }
    assert.equal((await send("/snapshot", { headers: { ...FETCH, origin: "https://foreign.invalid" } })).status, 403);

    // A valid viewer cookie may read the Account room but grants no Office state.
    await query(pool, "UPDATE account_synthetic.account_memberships SET role = 'viewer'");
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 200);
    const forbidden = await send("/snapshot", { headers: FETCH });
    assert.deepEqual([forbidden.status, forbidden.body], [401, { available: false }]);
    await portrait(401);

    // Pending/foreign membership and revoked membership are equally opaque.
    await query(pool, "DELETE FROM account_synthetic.account_memberships");
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 403);
    assert.equal((await send("/snapshot", { headers: FETCH })).status, 401);
    await portrait(401);
    await query(pool, `INSERT INTO account_synthetic.account_memberships VALUES
      ('test', $1, 'fixture-owner', 'owner', 1)`, [runtime.expectedWorkspace.officeId]);
    assert.equal((await send("/snapshot", { headers: FETCH })).status, 401);
    await portrait(401);
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = NULL");
    assert.equal((await send("/snapshot", { headers: FETCH })).status, 200);
    await portrait(200);

    const logout = await send("/auth/logout", { method: "POST", headers: { ...FETCH, origin, "x-account-csrf": csrf } });
    assert.equal(logout.status, 204);
    assert.ok(!jar.has(SESSION) && !jar.has(CSRF));
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);
    const reloadedOffice = await send("/", { headers: NAV });
    assert.equal(reloadedOffice.status, 200);
    const afterLogout = await send("/snapshot", { headers: FETCH });
    assert.deepEqual([afterLogout.status, afterLogout.body], [401, { available: false }]);
    const stale = await send("/snapshot", { headers: { ...FETCH, cookie: SESSION + "=" + token } });
    assert.equal(stale.status, 401);
    await portrait(401);
    assert.equal((await send("/avatars/dot.png", { headers: { ...IMAGE, cookie: SESSION + "=" + token } })).status, dotPng ? 401 : 404);
    assert.deepEqual(await runtime.readMeeting(digest), { available: false });
  } finally {
    try {
      await runtime?.close();
      await Promise.all([admin.end(), pool.end()]);
    } finally { await cluster.remove(); }
  }
});
