// Task B3 (N7): the owner's meeting status on the Account page, default off. The server route answers for one request
// only after the owner's own list has shown it, and asks the mounted reader with the request ID alone; the page fetches
// it only when the owner asks and draws it with the Office meeting view. The reader here is a fake (the real source is
// a plan for review: docs/n7-owner-meeting-status-source.md). Loopback server with in-memory Account services, a fake
// DOM in a vm for the page, fictional data only.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { accountUi } from "../src/account-ui.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { checkOwnerMeetingStatus, ownerStatusFromStoredProjection } from "../src/office-meeting-status.mjs";
import { presentMeeting, renderMeeting } from "../src/office-meeting-view.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, SCOPE, call, seedHttp, tokenHash } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

const TR_SCOPE = { environment: "test", accountOfficeId: SCOPE.officeId, officeId: "office-test-a", roomId: "room-test-a" };
const R1 = "11111111-1111-4111-8111-111111111111", R2 = "22222222-2222-4222-8222-222222222222", R3 = "33333333-3333-4333-8333-333333333333";
const ws = (id, owner, verifier, extra = {}) => ({ id, owner, title: `Fictional ${id}`, verifier,
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }], ...extra });
const DECISION = { summary: "Claude drafts, Grok checks, Dot coordinates", evidence: [{ seat: "dot", phase: "proposal" },
  { seat: "claude", phase: "revision" }, { seat: "grok", phase: "review" }],
workstreams: [ws("ws-1", "claude", "grok"), ws("ws-2", "dot", "claude")],
unresolved: [{ seat: "dot", items: [] }, { seat: "claude", items: [] }, { seat: "grok", items: ["Grok prefers a shorter plan"] }],
decidedBy: "dot", decidedAt: 1798790400000 };
const row = (schema, phase, extra = {}) => ({ schema: "ai-office.meeting-thread." + schema, agenda: "Plan the fictional launch", phase,
  version: phase === "decided" ? 11 : 2, submitted: phase === "decided" ? [] : ["claude"], decision: phase === "decided" ? DECISION : null, ...extra });
const decidedStatus = id => ownerStatusFromStoredProjection(row("v2", "decided"), id);

test("a reader that can't ask the core shows v1 as unbound and v2 as unconfirmed, never current or stale", () => {
  const v1 = ownerStatusFromStoredProjection(row("v1", "proposal"), R1), v2 = ownerStatusFromStoredProjection(row("v2", "proposal"), R1);
  assert.deepEqual([v1.authorityStatus, v2.authorityStatus], ["unbound", "unconfirmed"]);
  const shown = presentMeeting(v2, { locale: "en" });
  assert.equal(shown.authority.text,
    "Whether the seats' authority is still valid can't be confirmed here; the recorded phase and decision below are shown only");
  assert.equal(shown.rounds.items[0], "Independent proposal: 1 / 3 seats submitted; whether it can continue can't be confirmed");
  assert.equal(shown.pending.notSubmitted, undefined, "no seat is shown as awaited");
  assert.equal(shown.phase.text, "Independent proposal", "the recorded phase is still shown");
  const decided = presentMeeting(decidedStatus(R1), { locale: "zh-TW", board: { tasks: [], events: [] } });
  assert.equal(decided.decision.summary, DECISION.summary, "the historical decision is still shown");
  assert.match(decided.authority.text, /無法確認席位授權是否仍有效/);
  for (const bad of [{ ...row("v2", "proposal"), schema: "ai-office.meeting-thread.v3" }, { ...row("v2", "proposal"), authority: { generation: 1 } },
    { ...row("v2", "proposal"), contributions: {} }, { ...row("v2", "proposal"), log: [] }, { ...row("v2", "proposal"), submitted: ["claude", "claude"] },
    row("v2", "decided", { decision: null }), null]) {
    assert.equal(ownerStatusFromStoredProjection(bad, R1), null, JSON.stringify(bad));
  }
  assert.equal(checkOwnerMeetingStatus({ ...v2, authorityStatus: "fresh" }), null);
});

// ---- Server ---------------------------------------------------------------------------------------------------------

async function server(options = {}) {
  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => NOW, enabled: true };
  const own = id => ({ requestId: id, requestKey: "k".repeat(16) + id[0], title: "Fictional " + id[0], description: "", status: "pending",
    createdAt: "2027-01-01T00:00:00.000Z" });
  const lists = new Map([[tokenHash("one"), [own(R1), own(R2)]], [tokenHash("other"), [own(R3)]]]);
  const s = createPortableAccountServer({ enabled: true, scope: SCOPE, uiPreview: true,
    reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }),
    testSeatBoard: { scope: TR_SCOPE, read: async () => ({ available: false }) },
    taskRequests: { scope: TR_SCOPE, submit: async () => ({ status: "invalid" }),
      list: async ({ tokenHash: hash }) => lists.has(hash) ? { available: true, requests: lists.get(hash), truncated: false } : { available: false } },
    taskRequestDecisions: { scope: TR_SCOPE, read: async () => ({ available: true, decisions: new Map() }) },
    ...options });
  return { s, origin: await s.start() };
}
const reader = (answer, asked = []) => ({ scope: TR_SCOPE, read: async input => { asked.push(input); return answer(input); } });
const meeting = (origin, id, as = "one", extra = {}) => call(origin, `/api/task-requests/${id}/meeting`, { as, headers: FETCH, ...extra });

test("the owner gets one own request's status; the reader is asked only after the owner's own list", async () => {
  const asked = [];
  const w = await server({ meetingStatus: reader(({ requestId }) => ({ available: true, meeting: requestId === R1 ? decidedStatus(R1) : null }), asked) });
  try {
    const shown = await meeting(w.origin, R1);
    assert.equal(shown.status, 200);
    assert.deepEqual(Object.keys(shown.body).sort(), ["available", "checkedAt", "meeting"]);
    assert.deepEqual(shown.body.meeting, JSON.parse(JSON.stringify(decidedStatus(R1))));
    assert.equal(shown.headers["cache-control"], "no-store");
    assert.deepEqual((await meeting(w.origin, R2)).body.meeting, null, "no thread recorded");
    assert.deepEqual(asked, [{ tokenHash: tokenHash("one"), requestId: R1 }, { tokenHash: tokenHash("one"), requestId: R2 }],
      "the request ID and the session digest for the Account database's own owner check: never the cookie or a bearer");
    assert.doesNotMatch(shown.text, new RegExp([tokenHash("one"), "generation", "epochs", "contributions", "grant"].join("|")));
    // Another owner's request, a missing or ended session: refused before the reader is asked.
    for (const [id, as, status] of [[R3, "one", 404], [R1, "other", 404], [R1, "two", 401], [R1, null, 401]]) {
      const answer = await meeting(w.origin, id, as);
      assert.deepEqual([answer.status, answer.body], [status, { available: false }], `${id} as ${as}`);
    }
    assert.equal(asked.length, 2);
    // Only an intended same-origin GET with no body, on an exact lower-case request ID.
    assert.equal((await meeting(w.origin, R1, "one", { method: "POST" })).status, 405);
    assert.equal((await meeting(w.origin, R1, "one", { headers: { ...FETCH, "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await meeting(w.origin, R1, "one", { headers: { ...FETCH, "content-length": "2" }, body: "{}" })).status, 400);
    for (const path of ["/api/task-requests/AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA/meeting", `/api/task-requests/${R1}/meeting/`, `/api/task-requests/${R1}/meeting?x=1`,
      "/api/task-requests/not-a-uuid/meeting", `/api/task-requests/${R1}`]) {
      assert.equal((await call(w.origin, path, { as: "one", headers: FETCH })).status, 404, path);
    }
    assert.equal(asked.length, 2);
  } finally { await w.s.close(); }
});

test("anything but this request's exact owner status is unknown, and the route and scripts exist only with the reader", async () => {
  const s1 = decidedStatus(R1);
  for (const answer of [{ available: false }, { available: true }, { available: true, meeting: decidedStatus(R2) },
    { available: true, meeting: { ...s1, authority: { generation: 1, epochs: {} } } }, { available: true, meeting: { ...s1, contributions: {} } },
    { available: true, meeting: { ...s1, authorityStatus: "fresh" } }, { available: true, meeting: { ...s1, decision: null } }]) {
    const w = await server({ meetingStatus: reader(async () => answer) });
    try {
      const shown = await meeting(w.origin, R1);
      assert.deepEqual([shown.status, shown.body], [503, { available: false }], JSON.stringify(answer).slice(0, 90));
    } finally { await w.s.close(); }
  }
  const failing = await server({ meetingStatus: reader(async () => { throw new Error("source down"); }) });
  try { assert.deepEqual([(await meeting(failing.origin, R1)).status, (await meeting(failing.origin, R1)).body], [503, { available: false }]); }
  finally { await failing.s.close(); }
  const hanging = await server({ meetingStatus: reader(() => new Promise(() => {})), requestTimeoutMs: 50 });
  try { assert.equal((await meeting(hanging.origin, R1)).status, 503); } finally { await hanging.s.close(); }

  const SCRIPT = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "script" };
  const off = await server();
  try {
    assert.equal((await meeting(off.origin, R1)).status, 404, "no route without the reader");
    assert.equal((await call(off.origin, "/account/meeting-view.js", { headers: SCRIPT })).status, 404);
    const page = await call(off.origin, "/account", { headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    assert.doesNotMatch(page.text, /meeting-panel|meeting-status-on/, "flag off: the page is unchanged");
  } finally { await off.s.close(); }
  const on = await server({ meetingStatus: reader(async () => ({ available: true, meeting: null })) });
  try {
    const view = await call(on.origin, "/account/meeting-view.js", { headers: SCRIPT });
    assert.equal(view.status, 200);
    assert.match(view.text, /from "\.\/meeting-status\.js";/);
    assert.doesNotMatch(view.text, /from "\.\/office-meeting-status\.mjs"/);
    assert.match((await call(on.origin, "/account/meeting-panel.js", { headers: SCRIPT })).text, /globalThis\.officeMeetingView = Object\.freeze/);
    assert.equal((await call(on.origin, "/account/meeting-status.js", { headers: { ...SCRIPT, "sec-fetch-site": "cross-site" } })).status, 403);
    const page = await call(on.origin, "/account", { headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    assert.match(page.text, /<script type="module" src="\/account\/meeting-panel\.js"><\/script>/);
    assert.match(page.text, /id="meeting-status-on"/);
  } finally { await on.s.close(); }
  const services = { enabled: true, scope: SCOPE, reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} },
    testSeatBoard: { scope: TR_SCOPE, read: async () => ({}) }, taskRequests: { scope: TR_SCOPE, submit() {}, list() {} } };
  assert.throws(() => createPortableAccountServer({ ...services, meetingStatus: reader(async () => ({})) }), TypeError, "needs Dot's decisions");
  assert.throws(() => createPortableAccountServer({ ...services, taskRequestDecisions: { scope: TR_SCOPE, read: async () => ({}) },
    meetingStatus: { scope: { ...TR_SCOPE, roomId: "room-test-b" }, read: async () => ({}) } }), TypeError, "another room");
});

// ---- Page -----------------------------------------------------------------------------------------------------------

function fakeNode(tag, id) {
  return { tag, id, hidden: false, disabled: false, value: "", textContent: "", className: "", type: "", dataset: {}, children: [], listeners: {},
    append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, fn) { this.listeners[type] = fn; }, setAttribute() {}, focus() {}, reset() {} };
}
const texts = node => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); };
const find = (node, test) => test(node) ? node : node.children.map(child => find(child, test)).find(Boolean);

async function page({ meetingStatus = true, answers = {}, truncated = { tasks: false, events: false } } = {}) {
  const html = await accountUi("/account", true, { localPreview: true, testSeat: true, taskRequests: true, meetingStatus }).text();
  const nodes = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, fakeNode("x", id)]));
  const ok = body => ({ status: 200, ok: true, json: async () => body });
  const calls = [];
  const requests = [R1, R2].map(id => ({ requestId: id, requestKey: "k".repeat(32), title: "Fictional " + id[0], description: "", status: "pending",
    createdAt: "2027-01-01T00:00:00.000Z" }));
  const fetch = async path => {
    calls.push(path);
    if (path === "/api/workspace") return ok({ synthetic: true, title: "Fictional workspace", revision: 1 });
    if (path === "/test-seat/board") return ok({ available: true, checkedAt: "2027-01-01T00:00:00.000Z",
      board: { environment: "test", namespace: "test-seat", truncated, tasks: [], events: [] } });
    if (path === "/api/task-requests") return ok({ available: true, requests, truncated: false, checkedAt: "2027-01-01T00:00:00.000Z" });
    if (Object.hasOwn(answers, path)) return answers[path];
    throw new Error("unexpected fetch " + path);
  };
  runInNewContext(await accountUi("/account/app.js", true).text(), {
    document: { documentElement: {}, title: "", cookie: "", body: { dataset: { profile: "local-preview", testSeat: "true" } },
      getElementById: id => nodes.get(id) ?? null, querySelectorAll: () => [], createElement: tag => fakeNode(tag) },
    fetch, URL, URLSearchParams, Error, Number, JSON, String, Array, Map, Date, Promise, Uint8Array, TypeError, btoa, RegExp, Boolean, Object,
    crypto: { getRandomValues: bytes => bytes },
    location: { href: "http://127.0.0.1:18080/account" }, history: { replaceState() {} },
    globalThis: { officeMeetingView: Object.freeze({ presentMeeting, renderMeeting }) },
  });
  await settle();
  const list = () => nodes.get("task-request-list");
  const item = n => list().children[n];
  return { calls, item, text: n => texts(item(n)).join(" | "),
    press: async n => { find(item(n), node => node.tag === "button").listeners.click(); await settle(); } };
}

test("the page asks for one request's status only when the owner presses, and shows it labelled, or unknown", async () => {
  const ok = body => ({ status: 200, ok: true, json: async () => body });
  const p = await page({ answers: { [`/api/task-requests/${R1}/meeting`]: ok({ available: true, meeting: decidedStatus(R1), checkedAt: "x" }),
    [`/api/task-requests/${R2}/meeting`]: ok({ available: true, meeting: null, checkedAt: "x" }) } });
  assert.ok(p.calls.every(path => !path.includes("/meeting")), "nothing is fetched until asked");
  assert.match(p.text(0), /顯示討論狀態/);
  await p.press(0);
  assert.deepEqual(p.calls.filter(path => path.includes("/meeting")), [`/api/task-requests/${R1}/meeting`]);
  const shown = p.text(0);
  for (const part of ["Dot 的決定（主持人決定，不代表三席一致同意）", DECISION.summary, "這裡無法確認席位授權是否仍有效", "Dot 自己的工作或協調，沒有交給 Codex 實作",
    "目前看到的分工都還沒有連到任務。"]) assert.ok(shown.includes(part), part);
  assert.doesNotMatch(shown, /顯示討論狀態/);
  await p.press(1);
  assert.match(p.text(1), /這個需求沒有已記錄的討論。/);
  for (const answer of [{ status: 503, ok: false, json: async () => ({ available: false }) }, ok({ available: true, meeting: { junk: true } }),
    ok({ available: false }), ok({ available: false, meeting: null })]) {
    const q = await page({ answers: { [`/api/task-requests/${R1}/meeting`]: answer } });
    await q.press(0);
    assert.match(q.text(0), /目前無法讀取這個需求的討論狀態，不代表沒有討論。|無法確認這個討論的狀態，不代表沒有討論。/);
  }
  const cut = await page({ truncated: { tasks: true, events: false },
    answers: { [`/api/task-requests/${R1}/meeting`]: ok({ available: true, meeting: decidedStatus(R1), checkedAt: "x" }) } });
  await cut.press(0);
  assert.match(cut.text(0), /任務：任務板只讀到一部分，是否有連到的任務未知/);
  assert.doesNotMatch(cut.text(0), /目前看到的分工都還沒有連到任務。/, "a cut board never says no task");
  const off = await page({ meetingStatus: false });
  assert.doesNotMatch(off.text(0), /顯示討論狀態/, "flag off: no button, no fetch");
});
