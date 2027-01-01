// B3 (N7-WORK): the owner board's allowlist projection of meeting-linked ai-office.task.v2 records, opened through the
// room codec's explicit opt-in (openSyntheticTaskRecord(stored, { ...scope, meetingTaskRecords: true }, record)), and
// the owner meeting view reading those links. Default off: without the opt-in a v2 record makes the board unavailable,
// exactly as before. A fake pool, fictional data, no database, account, seat or network.
import assert from "node:assert/strict";
import test from "node:test";
import { createPgTestSeatBoardReader, projectTestSeatBoard } from "../src/office-account-test-seat-board.mjs";
import { projectTaskBoard } from "../src/office-account-task-board.mjs";
import { ownerStatusFromStoredProjection } from "../src/office-meeting-status.mjs";
import { presentMeeting } from "../src/office-meeting-view.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const ROOM = { environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
const REQ = "44444444-4444-4444-8444-444444444444";
const AT = "2030-01-01T00:00:00.000Z";
const ACCEPT = [{ id: "ok", check: "Check", evidence: "Inline" }];
const envelope = (record, value, room = ROOM) => ({ record, envelope: { schema: "ai-office.room-record.v2", ...room, record, value } });
const linked = (ordinal, assignee, verifier, extra = {}, meetingExtra = {}) => {
  const taskId = `tr-${REQ}-${ordinal}`;
  return envelope("task:" + taskId, { schema: "ai-office.task.v2", synthetic: true, taskId, attempt: 1, title: "Fictional " + ordinal, assignee,
    acceptance: ACCEPT, dependsOn: [], reportEventId: null, version: 1, lastEventAt: AT, state: "assigned",
    meeting: { requestId: REQ, workstreamId: "ws-" + ordinal, ordinal, decisionVersion: 11, verifier, ...meetingExtra }, verificationEventId: null, ...extra });
};
const legacy = envelope("task:t1", { schema: "ai-office.task.v1", synthetic: true, taskId: "t1", attempt: 1, title: "Older", assignee: "claude",
  acceptance: ACCEPT, dependsOn: [], reportEventId: null, version: 1, lastEventAt: AT, state: "assigned" });
const actor = seat => ({ kind: "agent", seat, grantRef: `grant-seat-${seat}-g2` });
const event = (seq, taskId, type, seat, payload, eventId = "e" + seq) => ({ record: "event:" + seq, envelope: { schema: "ai-office.event.v1", synthetic: true,
  seq, taskId, attempt: 1, eventId, version: 1, type, actor: actor(seat), committedAt: AT, payload } });
const createdPayload = (ordinal, assignee, verifier, meetingExtra = {}) => ({ title: "Fictional " + ordinal, assignee, acceptance: ACCEPT, dependsOn: [],
  meeting: { requestId: REQ, workstreamId: "ws-" + ordinal, ordinal, decisionVersion: 11, verifier, ...meetingExtra } });
const rows = (tasks, events = []) => ({ taskRows: JSON.stringify(tasks), eventRows: JSON.stringify([...events].sort((a, b) => b.envelope.seq - a.envelope.seq)) });

test("without the opt-in a meeting-linked record makes the board unavailable, as before; with it, only allowlisted fields show", () => {
  const tasks = [linked(1, "claude", "grok"), linked(2, "dot", "claude", {}, { delegate: "codex" }), legacy];
  const events = [event(1, `tr-${REQ}-1`, "task.created", "dot", createdPayload(1, "claude", "grok"), "tr-created"),
    event(2, `tr-${REQ}-2`, "task.created", "dot", createdPayload(2, "dot", "claude", { delegate: "codex" }), "tr-created")];
  assert.throws(() => projectTestSeatBoard({ ...rows(tasks, events), scope: ROOM }), /unavailable/);
  assert.throws(() => projectTestSeatBoard({ ...rows([legacy], events), scope: ROOM }), /unavailable/, "a linked creation event needs the opt-in too");
  const board = projectTestSeatBoard({ ...rows(tasks, events), scope: ROOM, meetingTasks: true });
  assert.deepEqual(board.tasks[1], { taskId: `tr-${REQ}-2`, attempt: 1, title: "Fictional 2", assignee: "dot", acceptance: ACCEPT, dependsOn: [],
    reportEventId: null, version: 1, lastEventAt: AT, state: "assigned",
    meeting: { requestId: REQ, workstreamId: "ws-2", ordinal: 2, decisionVersion: 11, verifier: "claude", delegate: "codex" }, verificationEventId: null });
  assert.equal(board.tasks[2].meeting, undefined, "a v1 task is shown as before");
  assert.deepEqual(board.events[0].payload.meeting, createdPayload(2, "dot", "claude", { delegate: "codex" }).meeting);
  assert.doesNotMatch(JSON.stringify(board), /grantRef|grant-seat|ai-office\.task\.v2|"synthetic"/);
  assert.throws(() => projectTaskBoard({ ...rows(tasks), scope: ROOM, meetingTasks: "true" }), /unavailable/);
});

test("the codec and the allowlist refuse anything outside the exact v2 shape, and never outside a real-seat Test room", () => {
  const bad = [
    [linked(1, "claude", "grok", { grantRef: "grant-seat-claude-g1" })],
    [linked(1, "claude", "grok", {}, { note: "extra" })],
    [linked(1, "claude", "claude")],
    [linked(1, "claude", "grok", {}, { delegate: "codex" })],
    [linked(1, "claude", "grok", { state: "verified", reportEventId: "r1" })],
    [linked(1, "claude", "grok", { supersedes: "t0" })],
    [linked(1, "claude", "grok", { dependsOn: [{ taskId: "t1", needs: "x" }] })],
    [{ ...linked(1, "claude", "grok"), record: "task:tr-other-1" }],
    [envelope("task:t1", { ...legacy.envelope.value, meeting: linked(1, "claude", "grok").envelope.value.meeting })],
    [envelope(`task:tr-${REQ}-1`, linked(1, "claude", "grok").envelope.value, { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" })],
  ];
  for (const tasks of bad) {
    const scope = tasks[0].envelope.officeId === "office-syn-a" ? { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" } : ROOM;
    assert.throws(() => projectTaskBoard({ ...rows(tasks), scope, meetingTasks: true }), /unavailable/, JSON.stringify(tasks[0].envelope.value).slice(0, 90));
  }
  for (const payload of [{ ...createdPayload(1, "claude", "grok"), meeting: { ...createdPayload(1, "claude", "grok").meeting, grantRef: "x" } },
    { ...createdPayload(1, "claude", "grok"), dependsOn: [{ taskId: "t1", needs: "x" }] }, { ...createdPayload(1, "claude", "grok"), supersedes: "t0" },
    { ...createdPayload(1, "claude", "grok"), meeting: { ...createdPayload(1, "claude", "grok").meeting, ordinal: 4 } }]) {
    assert.throws(() => projectTaskBoard({ ...rows([legacy], [event(1, `tr-${REQ}-1`, "task.created", "dot", payload)]), scope: ROOM, meetingTasks: true }),
      /unavailable/, JSON.stringify(payload).slice(0, 90));
  }
});

test("the board reader opts in only when asked, with the same statement and owner checks", async () => {
  const GOOD = { standby: "false", account_id: "acct-owner", expires_at: String(NOW + 60000), idle_expires_at: String(NOW + 60000),
    session_revoked_at: null, live_account_id: "acct-owner", account_revoked_at: null, bound_room_id: "room-test-a",
    task_records: JSON.stringify([linked(1, "claude", "grok")]), event_records: "[]" };
  const pool = () => { const p = { sql: [], connect: async () => ({ query: async (sql, values) => { p.sql.push(sql); return sql.includes("SELECT pg_catalog") ? { rows: [GOOD] } : { rows: [] }; },
    release() {}, on() {}, off() {} }) }; return p; };
  const reader = (p, options = {}) => createPgTestSeatBoardReader({ pool: p, environment: "test", accountOfficeId: "office-acct-a",
    officeId: "office-test-a", roomId: "room-test-a", now: () => NOW, enabled: true, ...options });
  const off = pool(), on = pool();
  assert.deepEqual(await reader(off).read("a".repeat(64)), { available: false });
  const shown = await reader(on, { meetingTasks: true }).read("a".repeat(64));
  assert.equal(shown.available, true);
  assert.equal(shown.board.tasks[0].meeting.verifier, "grok");
  assert.deepEqual(on.sql, off.sql, "the same SQL either way: no new record, grant or role");
  assert.throws(() => reader(pool(), { meetingTasks: "true" }), TypeError);
});

test("the owner meeting view reads its links from this projection, and only the designated verifier's check counts", () => {
  const decision = { summary: "Claude drafts, Dot builds with Codex", evidence: [{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "revision" },
    { seat: "grok", phase: "review" }],
  workstreams: [{ id: "ws-1", owner: "claude", title: "Draft", verifier: "grok", acceptance: ACCEPT },
    { id: "ws-2", owner: "dot", title: "Build", verifier: "claude", delegate: "codex", acceptance: ACCEPT }],
  unresolved: [{ seat: "dot", items: [] }, { seat: "claude", items: [] }, { seat: "grok", items: [] }], decidedBy: "dot", decidedAt: NOW };
  const status = ownerStatusFromStoredProjection({ schema: "ai-office.meeting-thread.v2", agenda: "Plan", phase: "decided", version: 11, submitted: [],
    decision }, REQ);
  const verified = linked(1, "claude", "grok", { state: "verified", reportEventId: "rep-1", verificationEventId: "ver-1", version: 5 });
  const board = projectTestSeatBoard({ ...rows([verified, linked(2, "dot", "claude", {}, { delegate: "codex" })],
    [event(3, `tr-${REQ}-1`, "task.verified", "grok", { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "rep-1",
      checks: [{ criterionId: "ok", result: "pass", method: "Read it" }] }, "ver-1")]), scope: ROOM, meetingTasks: true });
  const shown = presentMeeting(status, { locale: "en", board: { tasks: board.tasks, events: board.events } });
  assert.deepEqual(shown.decision.workstreams.map(w => w.execution.at(-1)),
    ["Verifier's check: Grok Bot passed the current report · 01/01/2030, 00:00:00 UTC", "Verifier's check: not yet"]);
  assert.equal(shown.decision.workstreams[1].delegate, "Delegated by Dot to Codex for implementation (Codex is not a fourth seat and does not vote)");
  assert.equal(shown.authority.status, "unconfirmed");
  // A board read cut short (more than 20 tasks): a workstream with no visible task is unknown, never "no task".
  const many = Array.from({ length: 21 }, (_, i) => envelope("task:t" + (i + 10), { ...legacy.envelope.value, taskId: "t" + (i + 10) }));
  const cutBoard = projectTestSeatBoard({ ...rows(many), scope: ROOM, meetingTasks: true });
  assert.deepEqual(cutBoard.truncated, { tasks: true, events: false });
  const cut = presentMeeting(status, { locale: "en", board: { tasks: cutBoard.tasks, events: cutBoard.events, truncated: cutBoard.truncated } });
  assert.deepEqual(cut.decision.workstreams.map(w => w.execution), [["Task: the task board was read only in part, so whether a task is linked is unknown"],
    ["Task: the task board was read only in part, so whether a task is linked is unknown"]]);
  assert.equal(cut.decision.notStarted, undefined);
  const whole = presentMeeting(status, { locale: "en", board: { tasks: [], events: [], truncated: { tasks: false, events: true } } });
  assert.equal(whole.decision.notStarted, "None of these workstreams is linked to a task yet.");
  for (const truncated of [{ tasks: "yes", events: false }, { tasks: true }, null, { tasks: true, events: false, more: 1 }]) {
    assert.deepEqual(presentMeeting(status, { locale: "en", board: { tasks: [], events: [], truncated } }).lines,
      ["This discussion's state can't be confirmed; that doesn't mean there is none."], JSON.stringify(truncated));
  }
});
