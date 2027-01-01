// N2: the owner task-request panel on the real-seat Test /account page, built against
// /mnt/project-files/tri-agent/n-task-request-contract.md (N1). Off unless the server
// passes taskRequests; the page script sends exactly the contract's body with the CSRF
// header and a client request key that is reused on retry; it shows only what
// GET /api/task-requests and GET /test-seat/board return. Fictional data, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { accountUi } from "../src/account-ui.mjs";

const SEAT_PAGE = { localPreview: true, testSeat: true, localClaim: true };
const page = async options => accountUi("/account", true, options).text();
const script = () => accountUi("/account/app.js", true).text();
const CSRF = "c".repeat(43);
const KEY = /^[A-Za-z0-9_-]{32}$/;

test("the panel exists only on the real-seat Test page when the server mounted the routes", async () => {
  const on = await page({ ...SEAT_PAGE, taskRequests: true });
  assert.match(on, /<section id="task-requests" class="panel settings" aria-labelledby="task-panel-title" hidden>/);
  assert.match(on, /<form id="task-form">/);
  assert.match(on, /<textarea id="task-description"/);
  assert.match(on, /不能指定座席/);
  for (const options of [SEAT_PAGE, { ...SEAT_PAGE, taskRequests: "true" }, { localPreview: true, taskRequests: true },
    { testSeat: true, taskRequests: true }, { ...SEAT_PAGE, taskRequests: true, syntheticLogin: true },
    { ...SEAT_PAGE, taskRequests: true, syntheticLogin: true, syntheticEmailLogin: true }]) {
    assert.doesNotMatch(await page(options), /task-requests|task-form/, JSON.stringify(options));
  }
  const js = await script();
  assert.equal(js.includes("innerHTML"), false, "Everything shown is set as text");
  for (const word of ["online", "在線中", "typing", "/api/task-requests?"]) assert.equal(js.includes(word), false, word);
});

// A small fake DOM: the page's own ids, created nodes, text only.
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

const REQUESTS = [
  { requestId: "11111111-1111-4111-8111-111111111111", requestKey: "k".repeat(32), title: "Draft the <b>launch</b> note",
    description: "Line one\nLine two", status: "pending", createdAt: "2027-01-01T08:00:00.000Z" },
  { requestId: "22222222-2222-4222-8222-222222222222", requestKey: "j".repeat(32), title: "Later state", description: "",
    status: "teleported", createdAt: "2027-01-01T07:00:00.000Z" },
];
const BOARD = { available: true, checkedAt: "2027-01-01T08:05:00.000Z", board: { environment: "test", namespace: "test-seat",
  truncated: { tasks: false, events: false },
  tasks: [{ taskId: "task-a", title: "Fictional task", assignee: "claude", state: "reported", lastEventAt: "2027-01-01T08:03:00.000Z" }],
  events: [
    { taskId: "task-a", type: "task.created", actor: { kind: "operator" }, committedAt: "2027-01-01T08:01:00.000Z" },
    { taskId: "task-a", type: "task.reported", actor: { kind: "seat", seat: "claude" }, committedAt: "2027-01-01T08:03:00.000Z" },
  ] } };

async function world({ cookie = `other=1; __Host-office-csrf-test=${CSRF}`, requests = { status: 200, body: { available: true, requests: REQUESTS,
  truncated: false, checkedAt: "2027-01-01T08:05:00.000Z" } }, board = { status: 200, body: BOARD }, posts = [] } = {}) {
  const html = await page({ ...SEAT_PAGE, taskRequests: true });
  const nodes = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, fakeNode("x", id)]));
  nodes.get("task-form").reset = () => { nodes.get("task-title-input").value = ""; nodes.get("task-description").value = ""; };
  const langs = ["zh", "en"].map(lang => Object.assign(fakeNode("button"), { dataset: { lang } }));
  const calls = [];
  const answer = ({ status, body }) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  const fetch = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === "/api/workspace") return answer({ status: 200, body: { synthetic: true, officeId: "office-acct-f", roomId: "room-acct-f",
      title: "Fictional workspace", status: "open", revision: 1 } });
    if (path === "/test-seat/board") return answer(board);
    if (path === "/api/task-requests" && (options.method ?? "GET") === "GET") return answer(requests);
    if (path === "/api/task-requests" && options.method === "POST") {
      const next = posts.shift();
      if (next === "throw") throw new TypeError("network");
      return answer(next);
    }
    throw new Error("unexpected fetch " + path);
  };
  let counter = 0;
  const document = {
    documentElement: {}, title: "", cookie, body: { dataset: { profile: "local-preview", testSeat: "true" } },
    getElementById: id => nodes.get(id) ?? null,
    querySelectorAll: selector => selector === "[data-lang]" ? langs : [],
    createElement: tag => fakeNode(tag),
  };
  runInNewContext(await script(), {
    document, fetch, URL, URLSearchParams, Error, Number, JSON, String, Array, Map, Date, Promise, Uint8Array, TypeError, btoa,
    crypto: { getRandomValues: bytes => { bytes.fill(++counter); return bytes; } },
    location: { href: "http://127.0.0.1:18080/account" }, history: { replaceState() {} },
  });
  await settle();
  const submit = async (title, description = "") => {
    nodes.get("task-title-input").value = title;
    nodes.get("task-description").value = description;
    nodes.get("task-form").listeners.submit({ preventDefault() {} });
    await settle();
  };
  const sent = () => calls.filter(call => call.options.method === "POST");
  return { nodes, calls, submit, sent, langs, text: id => texts(nodes.get(id)).join(" | "), status: () => nodes.get("task-status").textContent };
}

test("signed in, the owner sees their requests and the board's real tasks and events, as text", async () => {
  const w = await world();
  assert.equal(w.nodes.get("task-requests").hidden, false);
  assert.match(w.text("task-request-list"), /Draft the <b>launch<\/b> note \| 待處理 · 送出時間 .+ \| Line one\nLine two/);
  assert.match(w.text("task-request-list"), /Later state \| 未知狀態 · /, "A status outside the contract is never guessed");
  assert.match(w.text("task-board-tasks"), /^Fictional task \| Claude Duet · 已回報，待核對 · /);
  const events = w.nodes.get("task-board-events").children.map(item => texts(item)[0]);
  assert.deepEqual(events, ["完成回報（自報） · Fictional task", "建立任務 · Fictional task"], "Newest first");
  assert.match(w.text("task-board-events"), /Claude Duet · .* \| .*operator · /);
  assert.match(w.text("task-board-note"), /^讀取時間 /);
  w.langs[1].listeners.click();
  assert.match(w.text("task-request-list"), /Pending · Sent /);
  assert.match(w.text("task-request-list"), /Unknown status/);
  assert.match(w.text("task-board-tasks"), /Reported, awaiting check/);
  assert.deepEqual(w.calls.filter(call => call.path !== "/api/workspace").map(call => [call.path, call.options.method ?? "GET",
    call.options.credentials]), [["/api/task-requests", "GET", "same-origin"], ["/test-seat/board", "GET", "same-origin"]]);
});

test("a request is sent once with the contract's body, the CSRF header and a new key; a retry reuses it", async () => {
  const w = await world({ posts: [{ status: 503, body: { error: "unavailable" } }, "throw",
    { status: 201, body: { requestId: "33333333-3333-4333-8333-333333333333", status: "pending", createdAt: "2027-01-01T08:06:00.000Z", replayed: false } },
    { status: 200, body: { requestId: "33333333-3333-4333-8333-333333333333", status: "pending", createdAt: "2027-01-01T08:06:00.000Z", replayed: true } }] });
  await w.submit("  Book the room  ", "Two lines\r\nhere");
  const [first] = w.sent();
  assert.deepEqual({ ...first.options.headers }, { "Accept": "application/json", "Content-Type": "application/json", "X-Account-CSRF": CSRF });
  assert.deepEqual([first.options.credentials, first.options.mode], ["same-origin", "same-origin"]);
  const body = JSON.parse(first.options.body);
  assert.deepEqual(Object.keys(body), ["requestKey", "title", "description"]);
  assert.match(body.requestKey, KEY);
  assert.deepEqual([body.title, body.description], ["Book the room", "Two lines\nhere"]);
  assert.match(w.status(), /無法確認是否已送出/);
  await w.submit("Book the room", "Two lines\nhere");
  assert.match(w.status(), /無法確認是否已送出/, "A network error is unknown too");
  await w.submit("Book the room", "Two lines\nhere");
  assert.equal(w.status(), "需求已送出，狀態：待處理。");
  const keys = w.sent().map(call => JSON.parse(call.options.body).requestKey);
  assert.equal(new Set(keys).size, 1, "Every retry of the same text kept the first key");
  assert.equal(w.nodes.get("task-title-input").value, "", "The form is cleared once accepted");
  assert.ok(w.calls.filter(call => call.path === "/api/task-requests" && !call.options.method).length >= 4, "The list is read again after each send");
  // After acceptance the next request gets a new key; a replay answer is reported as such.
  await w.submit("Book the room", "Two lines\nhere");
  assert.notEqual(JSON.parse(w.sent().at(-1).options.body).requestKey, keys[0]);
  assert.equal(w.status(), "這個需求先前已送出，沒有重複建立。");
});

test("a malformed successful response is unknown and retains the same retry key", async () => {
  const proper = { requestId: "33333333-3333-4333-8333-333333333333", status: "pending", createdAt: "2027-01-01T08:06:00.000Z", replayed: true };
  const w = await world({ posts: [{ status: 201, body: {} }, { status: 200, body: { ...proper, replayed: false } }, { status: 200, body: proper }] });
  await w.submit("Keep request");
  assert.match(w.status(), /無法確認是否已送出/);
  assert.equal(w.nodes.get("task-title-input").value, "Keep request");
  await w.submit("Keep request");
  assert.match(w.status(), /無法確認是否已送出/);
  await w.submit("Keep request");
  assert.equal(w.status(), "這個需求先前已送出，沒有重複建立。");
  assert.equal(new Set(w.sent().map(call => JSON.parse(call.options.body).requestKey)).size, 1);
});

test("a conflict, a change of text or an invalid answer drops the key; the limit keeps it", async () => {
  const w = await world({ posts: [{ status: 409, body: { error: "conflict" } }, { status: 429, body: { error: "limit" } },
    { status: 429, body: { error: "limit" } }, { status: 503, body: {} }, { status: 400, body: { error: "invalid_request" } },
    { status: 503, body: {} }] });
  await w.submit("One");
  assert.match(w.status(), /不同內容/);
  await w.submit("One");
  await w.submit("One");
  assert.match(w.status(), /50 個待處理需求/);
  await w.submit("One, edited");
  await w.submit("One, edited");
  await w.submit("One, edited");
  const keys = w.sent().map(call => JSON.parse(call.options.body).requestKey);
  assert.notEqual(keys[1], keys[0], "After a conflict the same text gets a new key");
  assert.equal(keys[2], keys[1], "The limit keeps the key");
  assert.notEqual(keys[3], keys[2], "Changed text gets a new key");
  assert.notEqual(keys[5], keys[4], "After a 400 the key is dropped");
});

test("invalid text never reaches the server; length counts code points", async () => {
  const w = await world({ posts: [{ status: 201, body: { requestId: "33333333-3333-4333-8333-333333333333", status: "pending", createdAt: "2027-01-01T08:06:00.000Z", replayed: false } }, { status: 201, body: { requestId: "44444444-4444-4444-8444-444444444444", status: "pending", createdAt: "2027-01-01T08:07:00.000Z", replayed: false } }] });
  for (const [title, description] of [["", ""], ["   ", ""], ["a\tb", ""], ["x".repeat(121), ""], ["ok", "tab\there"], ["ok", "y".repeat(2001)],
    ["ok", "bell\u0007"], ["ok\u0085", ""]]) {
    await w.submit(title, description);
    assert.match(w.status(), /標題需 1 到 120 字/, JSON.stringify([title, description]));
  }
  assert.equal(w.sent().length, 0);
  await w.submit("🙂".repeat(120), "z".repeat(2000));
  await w.submit("Plain", "line\nbreak");
  assert.equal(w.sent().length, 2);
});

test("a refused session or a missing CSRF cookie sends nothing further; unreadable data is shown as unknown", async () => {
  const signedOut = await world({ posts: [{ status: 401, body: { error: "unauthenticated" } }] });
  await signedOut.submit("Anything");
  assert.equal(signedOut.sent().length, 1);
  assert.equal(signedOut.calls.filter(call => call.path === "/api/workspace").length, 2, "The page checks the session again");
  const noCookie = await world({ cookie: "other=1" });
  await noCookie.submit("Anything");
  assert.equal(noCookie.sent().length, 0);
  assert.match(noCookie.status(), /登入已失效/);
  for (const [status, body] of [[401, { available: false }], [503, { available: false }], [200, { available: true, requests: [{ title: 1 }] }]]) {
    const w = await world({ requests: { status, body }, board: { status, body: { available: false } } });
    assert.equal(w.text("task-request-list"), "");
    assert.match(w.text("task-requests-note"), /目前無法讀取需求清單，不代表沒有需求/);
    assert.equal(w.text("task-board-tasks"), "");
    assert.match(w.text("task-board-note"), /目前無法讀取任務區，不代表沒有任務/);
  }
  const empty = await world({ requests: { status: 200, body: { available: true, requests: [], truncated: false } },
    board: { status: 200, body: { ...BOARD, board: { ...BOARD.board, tasks: [], events: [] } } } });
  assert.match(empty.text("task-requests-note"), /還沒有需求/);
  assert.match(empty.text("task-board-note"), /這間 Test 房間目前沒有任務/);
  assert.match(empty.text("task-board-events"), /沒有已讀取的事件/);
});
