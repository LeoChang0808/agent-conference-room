// N4: the owner's request-to-task linkage view, against N3's status contract
// (/mnt/project-files/tri-agent/n3-dot-triage-contract.md). "Accepted" means Dot accepted and
// assigned the request, never that the work passed acceptance. Each linked task shows its own
// state, last event and time from GET /test-seat/board; a task the board does not show is
// unknown, never done; acceptance only from a task.verified event of the current attempt.
// Fake DOM in a vm, fictional data, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { accountUi } from "../src/account-ui.mjs";

const SEAT_PAGE = { localPreview: true, testSeat: true, localClaim: true, taskRequests: true };
const CSRF = "c".repeat(43);
const RID = "11111111-1111-4111-8111-111111111111";
const T = n => `tr-${RID}-${n}`;
const at = minute => `2027-01-01T09:${String(minute).padStart(2, "0")}:00.000Z`;

function fakeNode(tag, id) {
  return {
    tag, id, hidden: false, disabled: false, value: "", textContent: "", className: "", dataset: {}, children: [], listeners: {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    setAttribute() {}, focus() {}, reset() {},
  };
}
const texts = node => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); };

const request = (status, decision, extra = {}) => ({ requestId: RID, requestKey: "k".repeat(32), title: "Fictional request",
  description: "", status, createdAt: at(0), ...(decision === undefined ? {} : { decision }), ...extra });
const accepted = (count = 3) => ({ decidedAt: at(1), taskIds: Array.from({ length: count }, (_, i) => T(i + 1)) });
const task = (n, state, attempt = 1) => ({ taskId: T(n), title: `Task ${n}`, assignee: n % 2 ? "claude" : "grok", state, attempt,
  lastEventAt: at(10 + n) });
const event = (n, type, minute, extra = {}) => ({ taskId: T(n), type, attempt: 1, committedAt: at(minute),
  actor: type === "task.created" || type === "task.verified" ? { kind: "seat", seat: "dot" } : { kind: "seat", seat: n % 2 ? "claude" : "grok" }, ...extra });
const board = (tasks, events) => ({ status: 200, body: { available: true, checkedAt: at(30),
  board: { environment: "test", namespace: "test-seat", truncated: { tasks: false, events: false }, tasks, events } } });

async function world({ requests, boardAnswer = board([], []), posts = [] }) {
  const html = await accountUi("/account", true, SEAT_PAGE).text();
  const nodes = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, fakeNode("x", id)]));
  const langs = ["zh", "en"].map(lang => Object.assign(fakeNode("button"), { dataset: { lang } }));
  const answer = ({ status, body }) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  const calls = [];
  const fetch = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/workspace") return answer({ status: 200, body: { synthetic: true, title: "Fictional workspace", revision: 1 } });
    if (path === "/test-seat/board") return answer(boardAnswer);
    if (path === "/api/task-requests" && !options.method) {
      return answer({ status: 200, body: { available: true, requests, truncated: false, checkedAt: at(30) } });
    }
    if (path === "/api/task-requests" && options.method === "POST") return answer(posts.shift());
    throw new Error("unexpected fetch " + path);
  };
  let counter = 0;
  runInNewContext(await accountUi("/account/app.js", true).text(), {
    document: { documentElement: {}, title: "", cookie: `__Host-office-csrf-test=${CSRF}`,
      body: { dataset: { profile: "local-preview", testSeat: "true" } },
      getElementById: id => nodes.get(id) ?? null, querySelectorAll: selector => selector === "[data-lang]" ? langs : [],
      createElement: tag => fakeNode(tag) },
    fetch, URL, URLSearchParams, Error, Number, JSON, String, Array, Map, Date, Promise, Uint8Array, TypeError, btoa,
    crypto: { getRandomValues: bytes => bytes.fill(++counter) },
    location: { href: "http://127.0.0.1:18080/account" }, history: { replaceState() {} },
  });
  await settle();
  const list = () => nodes.get("task-request-list");
  const links = () => list().children[0]?.children.find(child => child.className === "task-links");
  return {
    nodes, langs, calls, text: () => texts(list()).join(" | "), links,
    linkText: n => texts(links().children[n]).join(" | "),
    submit: async title => {
      nodes.get("task-title-input").value = title;
      nodes.get("task-form").listeners.submit({ preventDefault() {} });
      await settle();
    },
    status: () => nodes.get("task-status").textContent,
  };
}

test("accepted means assigned by Dot; each linked task shows its own state, last event and time; missing is unknown", async () => {
  const w = await world({ requests: [request("accepted", accepted(3))], boardAnswer: board([task(1, "in_progress"), task(2, "verified")], [
    event(1, "task.created", 2), event(1, "task.started", 5), event(2, "task.created", 2), event(2, "task.reported", 6),
    event(2, "task.verified", 8)]) });
  const text = w.text();
  assert.match(text, /Fictional request \| Dot 已接受並分派（不代表已驗收） · 送出時間 /);
  assert.match(text, /Dot 決定時間 /);
  assert.match(text, /整體：部分任務狀態未知/);
  assert.equal(w.links().children.length, 3, "One row per linked task, in the contract's order");
  assert.match(w.linkText(0), /^Task 1 · Claude Duet \| 狀態: 進行中 \| 最後事件: 開始 · .+ \| 驗收: 尚未通過驗收$/);
  assert.match(w.linkText(1), /^Task 2 · Grok Bot \| 狀態: 已驗收 \| 最後事件: 核對通過 · .+ \| 驗收: 已通過 Dot 核對 · /);
  assert.equal(w.linkText(2), `${T(3)} | 不在目前讀取的任務區內，狀態未知（不代表已完成）`);
  const claimed = text.replaceAll("不代表已完成", "");
  for (const word of ["已完成", "完成了", "done", "在線", "online"]) assert.equal(claimed.includes(word), false, word);
  w.langs[1].listeners.click();
  assert.match(w.text(), /Accepted and assigned by Dot \(not acceptance of the work\)/);
  assert.match(w.linkText(2), /Not in the current board view; state unknown \(not done\)/);
  assert.match(w.linkText(1), /Acceptance: Passed Dot's check · /);
});

test("the overall line is derived only from the linked tasks the board shows", async () => {
  const cases = [
    [["closed", "closed"], [event(1, "task.verified", 8), event(2, "task.verified", 9)], /整體：所有任務已結案/],
    [["verified", "closed"], [event(1, "task.verified", 8), event(2, "task.verified", 9)], /整體：所有任務已核對/],
    [["reported", "verified"], [event(2, "task.verified", 9)], /整體：有任務等待 Dot 核對/],
    [["closed", "cancelled"], [event(1, "task.verified", 8)], /整體：有任務已取消，請看各任務/],
    [["assigned", "blocked"], [], /整體：進行中/],
  ];
  for (const [states, events, expected] of cases) {
    const w = await world({ requests: [request("accepted", accepted(2))], boardAnswer: board(states.map((state, i) => task(i + 1, state)), events) });
    assert.match(w.text(), expected, states.join(","));
  }
});

test("acceptance is shown only from a check event of the current attempt that was read", async () => {
  const w = await world({ requests: [request("accepted", accepted(3))], boardAnswer: board(
    [task(1, "closed"), task(2, "verified", 2), task(3, "needs_work")],
    [event(2, "task.verified", 8), event(3, "task.verified", 7), event(3, "task.needs_work", 9)]) });
  assert.match(w.linkText(0), /驗收: 狀態為已核對，但核對事件不在目前讀取的事件內/);
  assert.match(w.linkText(0), /最後事件: 不在目前讀取的事件內/);
  assert.match(w.linkText(1), /驗收: 狀態為已核對，但核對事件不在目前讀取的事件內/, "A check of an earlier attempt does not count");
  assert.match(w.linkText(2), /狀態: 需修正 \| 最後事件: 退回修正 · .+ \| 驗收: 尚未通過驗收/);
});

test("declined and pending requests link no tasks; an unreadable board leaves every linked task unknown", async () => {
  const w = await world({ requests: [request("declined", { decidedAt: at(1), taskIds: [] }),
    request("pending", null, { requestId: "22222222-2222-4222-8222-222222222222" }),
    request("pending", undefined, { requestId: "33333333-3333-4333-8333-333333333333" })] });
  assert.match(w.text(), /Dot 已婉拒，沒有建立任務 · 送出時間 .+ \| Dot 決定時間 /);
  assert.equal(w.nodes.get("task-request-list").children.some(item => item.children.some(child => child.className === "task-links")), false);
  assert.equal((w.text().match(/待處理/g) ?? []).length, 2);
  const blind = await world({ requests: [request("accepted", accepted(2))], boardAnswer: { status: 401, body: { available: false } } });
  assert.equal(blind.linkText(0), `${T(1)} | 任務區無法讀取，狀態未知`);
  assert.match(blind.text(), /整體：部分任務狀態未知/);
});

test("a decision outside the contract makes the list unknown instead of half-believed", async () => {
  for (const bad of [request("accepted", null), request("accepted", accepted(0)), request("accepted", { decidedAt: at(1), taskIds: [T(1), T(2), T(3), `tr-${RID}-4`] }),
    request("accepted", { decidedAt: at(1), taskIds: [T(2)] }), request("accepted", { decidedAt: at(1), taskIds: ["tr-22222222-2222-4222-8222-222222222222-1"] }),
    request("accepted", { decidedAt: "soon", taskIds: [T(1)] }), request("declined", { decidedAt: at(1), taskIds: [T(1)] }), request("declined", null),
    request("pending", { decidedAt: at(1), taskIds: [] }), request("accepted", { decidedAt: at(1), taskIds: T(1) })]) {
    const w = await world({ requests: [bad] });
    assert.equal(w.text(), "", JSON.stringify(bad));
    assert.match(texts(w.nodes.get("task-requests-note")).join(""), /目前無法讀取需求清單/, JSON.stringify(bad));
  }
  const other = await world({ requests: [request("completed")] });
  assert.match(other.text(), /未知狀態/, "A status outside N3's three is shown as unknown, never as done");
});

test("the receipt check keeps the key unless the answer matches the contract (f9a5829), now with N3's statuses", async () => {
  const receipt = (status, replayed) => ({ requestId: "44444444-4444-4444-8444-444444444444", status, createdAt: at(40), replayed });
  const w = await world({ requests: [], posts: [{ status: 201, body: receipt("accepted", false) }, { status: 200, body: receipt("completed", true) },
    { status: 200, body: receipt("accepted", true) }] });
  await w.submit("Keep the key");
  assert.match(w.status(), /無法確認是否已送出/, "A new request can only be pending");
  await w.submit("Keep the key");
  assert.match(w.status(), /無法確認是否已送出/, "A status outside the contract is unknown");
  await w.submit("Keep the key");
  assert.equal(w.status(), "這個需求先前已送出，沒有重複建立。", "A replay of a request Dot already accepted is a receipt");
  const keys = w.calls.filter(call => call.options.method === "POST").map(call => JSON.parse(call.options.body).requestKey);
  assert.equal(new Set(keys).size, 1);
});
