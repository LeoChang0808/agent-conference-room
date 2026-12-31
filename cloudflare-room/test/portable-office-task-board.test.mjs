// The owner's read-only synthetic task board: the allowlist projection and the
// page states. PostgreSQL gates (owner only, other rooms, limits, read-only) are
// in tests/portable-runtime/account-login-runtime.test.mjs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { projectTaskBoard, TASK_BOARD_LIMITS } from "../src/office-account-task-board.mjs";

const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
const hostile = "<img src=x onerror=alert(1)> https://example.invalid/never";
const task = (taskId, extra = {}) => ({ record: "task:" + taskId, envelope: { schema: "ai-office.room-record.v2", environment: "test",
  officeId: scope.officeId, roomId: scope.roomId, record: "task:" + taskId, value: { schema: "ai-office.task.v1", synthetic: true,
    taskId, attempt: 1, title: hostile, assignee: "claude", acceptance: [{ id: "ac-1", check: "Synthetic check", evidence: "Inline" }],
    dependsOn: [], reportEventId: "evt-report", version: 5, lastEventAt: "2030-01-01T00:00:00.000Z", state: "reported", ...extra } } });
const event = (seq, type, payload, actor = { kind: "agent", seat: "claude", grantRef: "grant-syn-secret" }, extra = {}) => ({
  record: "event:" + seq, envelope: { schema: "ai-office.event.v1", synthetic: true, seq, taskId: "task-syn-a", attempt: 1,
    eventId: type === "task.reported" ? "evt-report" : "evt-" + seq, version: seq, type, actor,
    committedAt: "2030-01-01T00:00:00.000Z", payload, ...extra } });
const reported = event(2, "task.reported", { checklist: [{ criterionId: "ac-1", selfReported: "pass", inlineEvidence: hostile }], limitations: [] });
const verified = event(3, "task.needs_work", { reason: "Synthetic reason", reportEventId: "evt-report",
  checks: [{ criterionId: "ac-1", result: "fail", method: "Read the inline field" }] }, { kind: "operator", seat: null, grantRef: "grant-syn-op" });
const project = (tasks, events) => projectTaskBoard({ taskRows: JSON.stringify(tasks), eventRows: JSON.stringify(events), scope });

test("projection copies allowlisted fields only and drops grant references", () => {
  const board = project([task("task-syn-a")], [verified, reported]);
  assert.equal(board.tasks[0].title, hostile, "Text stays verbatim text");
  assert.deepEqual(board.events.map(item => [item.seq, item.actor]), [[3, { kind: "operator", seat: null }], [2, { kind: "agent", seat: "claude" }]]);
  assert.doesNotMatch(JSON.stringify(board), /grantRef|grant-syn|ai-office\.(?:task|event)\.v1|room-record/);
  assert.deepEqual(board.truncated, { tasks: false, events: false });
  assert.deepEqual(TASK_BOARD_LIMITS, { tasks: 20, events: 50 });
});

test("projection refuses foreign, damaged, unlisted or out-of-order records", () => {
  const cases = [
    [[task("task-syn-a", { secret: "x" })], []],
    [[{ ...task("task-syn-a"), envelope: { ...task("task-syn-a").envelope, roomId: "room-syn-b" } }], []],
    [[{ ...task("task-syn-a"), record: "task:task-syn-b" }], []],
    [[{ record: "inbox:dot", envelope: task("task-syn-a").envelope }], []],
    [[], [event(2, "task.reported", { ...reported.envelope.payload, token: "x" })]],
    [[], [event(2, "progress.posted", { done: "a", current: "b", nextCheckpoint: "c" }, { kind: "agent", seat: "claude" })]],
    [[], [event(2, "inbox.acked", {})]],
    [[], [{ ...reported, record: "event:9" }]],
    [[], [reported, verified]],
    [[], [{ record: "audit:1", envelope: reported.envelope }]],
  ];
  for (const [tasks, events] of cases) assert.throws(() => project(tasks, events), /unavailable/, JSON.stringify([tasks, events]).slice(0, 120));
  assert.throws(() => projectTaskBoard({ taskRows: JSON.stringify(Array(22).fill(task("task-syn-a"))), eventRows: "[]", scope }), /unavailable/);
});

test("projection reports truncation at the 20-task and 50-event limits", () => {
  const tasks = Array.from({ length: 21 }, (_, i) => task(`task-syn-${String(i).padStart(2, "0")}`));
  const events = Array.from({ length: 51 }, (_, i) => event(60 - i, "progress.posted", { done: "a", current: "b", nextCheckpoint: "c" }));
  const board = project(tasks, events);
  assert.deepEqual([board.tasks.length, board.events.length, board.truncated], [20, 50, { tasks: true, events: true }]);
});

async function page(snapshot) {
  const script = await readFile(new URL("../src/portable-office-preview/preview.js", import.meta.url), "utf8");
  const nodes = new Map();
  function node(dataset = {}) {
    const attrs = new Map();
    return { textContent: "", dataset, style: {}, hidden: false, className: "", children: [],
      addEventListener(type, callback) { this[type] = callback; },
      set innerHTML(_value) { assert.fail("Unexpected HTML insertion"); },
      setAttribute: (key, value) => attrs.set(key, value), getAttribute: key => attrs.get(key) ?? null,
      removeAttribute: key => attrs.delete(key), append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; } };
  }
  const get = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const locales = [node({ locale: "en" }), node({ locale: "zh-TW" })];
  let expiry, reads = 0, answer = snapshot, held = false, release;
  runInNewContext(script, {
    document: { getElementById: get, querySelector: () => null, documentElement: {},
      querySelectorAll: selector => selector === "[data-locale]" ? locales : [], createElement: () => node(), createElementNS: () => node() },
    window: { addEventListener() {} }, AbortSignal, setTimeout: callback => { expiry = callback; return 0; }, clearTimeout() {},
    fetch: async () => {
      reads++;
      const value = held ? await new Promise(resolve => { release = resolve; }) : answer;
      return { ok: value !== null, json: async () => value };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const text = item => [item.textContent, ...item.children.map(text)].join(" ");
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { get, text, locales, expire: () => expiry(), setAnswer: value => { answer = value; }, reads: () => reads, settle,
    hold: () => { held = true; }, release: value => { held = false; release(value); } };
}
const meeting = { open: true, phase: "proposal", counts: { proposal: 1, review: 0, revision: 0 }, seats: {} };
const snap = board => ({ available: true, meeting, task: null, quota: [], instance: "local-account",
  checkedAt: "2030-01-01T00:00:00.000Z", ...(board === undefined ? {} : { board }) });

test("board page keeps self-report and operator check apart, as text, in zh and en", async () => {
  const board = { available: true, ...project([task("task-syn-a")], [verified, reported]) };
  const view = await page(snap(board));
  const status = view.get("board-status");
  assert.equal(status.getAttribute("data-state"), "ready");
  assert.equal(view.get("board-grid").hidden, false);
  const detail = view.text(view.get("board-detail"));
  assert.match(detail, /主管自報 通過 · <img src=x/);
  assert.match(detail, /operator 核對 未通過 · Read the inline field/);
  assert.match(view.text(view.get("board-list")), /Claude Duet · 已回報，待核對 · Attempt 1/);
  const timeline = view.text(view.get("board-timeline"));
  assert.match(timeline, /退回修正\s+· operator/);
  assert.doesNotMatch(timeline, /schema:|synthetic:/);
  assert.match(timeline, /完成回報（自報）\s+· Claude Duet/);
  assert.match(timeline, /https:\/\/example\.invalid\/never/, "A URL is only shown as text");
  view.locales[0].click();
  assert.match(view.text(view.get("board-detail")), /Lead self-report Pass .* Operator check Fail/s);
  assert.match(view.get("board-status").textContent, /^1 synthetic tasks, 2 events\.$/);
  view.expire();
  assert.equal(view.get("board-status").getAttribute("data-state"), "stale");
  assert.match(view.get("board-status").textContent, /over 15 seconds old .* doesn't mean there are no tasks/);
  assert.equal(view.get("board-grid").hidden, true);
  assert.deepEqual(view.get("board-list").children, []);
});

test("board page never shows missing, damaged or denied data as no tasks", async () => {
  for (const [answer, state, pattern] of [
    [snap({ available: true, synthetic: true, tasks: [], events: [], truncated: { tasks: false, events: false } }), "empty", /目前沒有任務/],
    [snap({ available: false }), "unknown", /無法確認，不代表沒有任務/],
    [snap(undefined), "unknown", /沒有任務區資料，不代表沒有任務/],
    [null, "unknown", /未登入、沒有權限或讀取失敗都會顯示這個訊息，不代表沒有任務/],
  ]) {
    const view = await page(answer);
    assert.equal(view.get("board-status").getAttribute("data-state"), state);
    assert.match(view.get("board-status").textContent, pattern);
    assert.equal(view.get("board-grid").hidden, true);
  }
});

test("the owner statement selects task and event records only with the explicit board option", async () => {
  const { createPgAccountMeetingReadSource } = await import("../src/office-account-read-pg.mjs");
  const statements = [];
  const pool = { async connect() { return { on() {}, off() {}, release() {}, async query(sql) {
    statements.push(sql);
    return { rows: [{ standby: "false", account_id: null }] };
  } }; } };
  const read = source => source.read({ environment: "test", tokenHash: "0".repeat(64), officeId: "office-syn-a", roomId: "room-syn-a", at: 1 });
  await read(createPgAccountMeetingReadSource({ pool }));
  const plain = statements.find(sql => sql.includes("SELECT pg_catalog"));
  assert.doesNotMatch(plain, /task_records|event_records|\^task:|\^event:/);
  statements.length = 0;
  const result = await read(createPgAccountMeetingReadSource({ pool, board: TASK_BOARD_LIMITS }));
  const board = statements.find(sql => sql.includes("SELECT pg_catalog"));
  assert.match(board, /LIMIT 21\) AS b\) END AS task_records/);
  assert.match(board, /LIMIT 51\) AS b\) END AS event_records/);
  assert.match(board, /CASE WHEN r\.value IS NULL THEN NULL/);
  assert.doesNotMatch(board, /grant:|inbox|audit|idem|cursor/);
  assert.ok(Object.hasOwn(result, "taskRecords"));
  for (const board of [{ tasks: 21, events: 50 }, { tasks: 20, events: 51 }, { tasks: 0, events: 1 }]) {
    assert.throws(() => createPgAccountMeetingReadSource({ pool, board }), /limits/);
  }
});

const fullBoard = (tasks, events) => ({ available: true, ...project(tasks, events) });

test("a failed or refreshing read is unknown or loading; only the 15-second expiry is stale", async () => {
  const view = await page(snap(fullBoard([task("task-syn-a")], [verified, reported])));
  const state = () => view.get("board-status").getAttribute("data-state");
  assert.equal(state(), "ready");
  // Refresh in flight: loading, nothing old visible.
  view.hold();
  const pending = view.get("refresh").click();
  assert.equal(state(), "loading");
  assert.equal(view.get("board-grid").hidden, true);
  assert.deepEqual([view.get("board-list").children, view.get("board-detail").children], [[], []]);
  // An immediate 401 (null answer) right after a valid read: generic unknown, never stale.
  view.release(null);
  await pending;
  await view.settle();
  assert.equal(state(), "unknown");
  assert.doesNotMatch(view.get("board-status").textContent, /15 秒/);
  assert.match(view.get("board-status").textContent, /不代表沒有任務/);
  // A 503 or timeout reads the same way.
  view.setAnswer({ available: false });
  await view.get("refresh").click();
  await view.settle();
  assert.equal(state(), "unknown");
  // A real expiry of a successful read is stale, with every detail hidden.
  view.setAnswer(snap(fullBoard([task("task-syn-a")], [verified, reported])));
  await view.get("refresh").click();
  await view.settle();
  assert.equal(state(), "ready");
  view.expire();
  assert.equal(state(), "stale");
  assert.match(view.get("board-status").textContent, /超過 15 秒/);
  assert.equal(view.get("board-grid").hidden, true);
  // The next refresh clears stale before its own result.
  view.setAnswer(null);
  await view.get("refresh").click();
  await view.settle();
  assert.equal(state(), "unknown");
});

test("every task state has its own zh and en label", async () => {
  const states = ["assigned", "acknowledged", "in_progress", "blocked", "reported", "verified", "needs_work", "closed", "cancelled"];
  const tasks = states.map((state, i) => task(`task-syn-${i}`, { state }));
  const view = await page(snap(fullBoard(tasks, [])));
  const zh = view.text(view.get("board-list"));
  for (const label of ["已指派", "已確認", "進行中", "受阻", "已回報，待核對", "已驗收", "需修正", "已結案", "已取消"]) assert.match(zh, new RegExp(label));
  assert.doesNotMatch(zh, /未知/);
  view.locales[0].click();
  const en = view.text(view.get("board-list"));
  for (const label of ["Assigned", "Acknowledged", "In progress", "Blocked", "Reported, awaiting check", "Verified", "Needs work", "Closed", "Cancelled"]) {
    assert.match(en, new RegExp(label));
  }
  assert.doesNotMatch(en, /Unknown/);
});

test("only a check of the current exact report and attempt, by Dot or the operator, shows as current", async () => {
  // needs_work moved the task to attempt 2 with no report yet: the attempt-1 check is history only.
  const sentBack = event(3, "task.needs_work", { reason: "Synthetic reason", reportEventId: "evt-report",
    checks: [{ criterionId: "ac-1", result: "fail", method: "Read the inline field" }] }, { kind: "agent", seat: "dot", grantRef: "grant-syn-dot" });
  const retry = task("task-syn-a", { attempt: 2, version: 4, reportEventId: null, state: "needs_work" });
  let view = await page(snap(fullBoard([retry], [sentBack, reported])));
  let detail = view.text(view.get("board-detail"));
  assert.match(detail, /主管自報 尚未回報/);
  assert.match(detail, /Dot 核對 尚未核對/);
  assert.doesNotMatch(detail, /未通過|Read the inline field/);
  const timeline = view.text(view.get("board-timeline"));
  assert.match(timeline, /退回修正\s+· Dot · [^·]+ · 前一次 attempt 1/);
  assert.match(timeline, /完成回報（自報）\s+· Claude Duet · [^·]+ · 前一次 attempt 1/);
  // A check by an unexpected actor (another lead) is not the current check.
  const byLead = event(3, "task.verified", { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "evt-report",
    checks: [{ criterionId: "ac-1", result: "pass", method: "Lead self-check" }] }, { kind: "agent", seat: "grok", grantRef: "grant-syn-grok" });
  view = await page(snap(fullBoard([task("task-syn-a")], [byLead, reported])));
  detail = view.text(view.get("board-detail"));
  assert.match(detail, /主管自報 通過/);
  assert.match(detail, /Dot 核對 尚未核對/);
  assert.doesNotMatch(detail, /Lead self-check/);
});

test("dependencies and supersedes resolve only to selected same-room tasks; others become unknown", async () => {
  const canary = { taskId: "task-syn-other-room-canary", needs: "foreign-dependency-note-canary" };
  const created = (seq, taskId, payload) => ({ ...event(seq, "task.created", payload, { kind: "operator", seat: null, grantRef: "grant-syn-op" }),
    envelope: { ...event(seq, "task.created", payload, { kind: "operator", seat: null, grantRef: "grant-syn-op" }).envelope, taskId } });
  const base = { title: "Synthetic", assignee: "claude", acceptance: [{ id: "ac-1", check: "Synthetic check", evidence: "Inline" }] };
  const tasks = [task("task-syn-a", { dependsOn: [{ taskId: "task-syn-b", needs: "same-room note" }, canary], supersedes: "task-syn-superseded-canary" }),
    task("task-syn-b", { supersedes: "task-syn-a" })];
  const events = [created(2, "task-syn-b", { ...base, dependsOn: [], supersedes: "task-syn-a" }),
    created(1, "task-syn-a", { ...base, dependsOn: [{ taskId: "task-syn-b", needs: "same-room note" }, canary], supersedes: "task-syn-superseded-canary" })];
  const board = project(tasks, events);
  const json = JSON.stringify(board);
  assert.doesNotMatch(json, /canary/, "Unresolved IDs and notes never leave the server");
  assert.deepEqual(board.tasks[0].dependsOn, [{ kind: "task", taskId: "task-syn-b", needs: "same-room note" }, { kind: "unknown" }]);
  assert.deepEqual([board.tasks[0].supersedes, board.tasks[1].supersedes], [{ kind: "unknown" }, { kind: "task", taskId: "task-syn-a" }]);
  const createdA = board.events.find(item => item.taskId === "task-syn-a").payload;
  assert.deepEqual([createdA.dependsOn, createdA.supersedes],
    [[{ kind: "task", taskId: "task-syn-b", needs: "same-room note" }, { kind: "unknown" }], { kind: "unknown" }]);
  // A task cut by the 20-task cap is unknown too, not foreign and not empty.
  const many = Array.from({ length: 21 }, (_, i) => task(`task-syn-${String(i).padStart(2, "0")}`,
    i === 0 ? { dependsOn: [{ taskId: "task-syn-20", needs: "cut-by-cap-canary" }] } : {}));
  const capped = project(many, []);
  assert.deepEqual([capped.truncated.tasks, capped.tasks[0].dependsOn], [true, [{ kind: "unknown" }]]);
  assert.doesNotMatch(JSON.stringify(capped), /cut-by-cap-canary|task-syn-20/);
  // The page shows the marker as plain text in both languages.
  const view = await page(snap({ available: true, ...board }));
  assert.match(view.text(view.get("board-detail")), /依賴 task-syn-b: same-room note; 無法確認的任務參照/);
  const timeline = view.text(view.get("board-timeline"));
  assert.match(timeline, /無法確認的任務參照/);
  assert.doesNotMatch(timeline, /kind:|canary/);
  view.locales[0].click();
  assert.match(view.text(view.get("board-detail")), /Unconfirmed task reference/);
});
