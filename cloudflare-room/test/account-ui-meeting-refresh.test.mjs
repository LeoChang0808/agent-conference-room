// C: the owner's meeting status on the Account page is never kept as unknown, #task-reload reads every selected request
// again, and only the newest read for a request may land (a slower older answer never covers a newer one). A read that
// doesn't answer in time becomes unknown with a retry. Fake DOM in a vm, fictional data, no network; every meeting
// answer is held until the test releases it, so the order of arrival is chosen here.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { accountUi } from "../src/account-ui.mjs";
import { ownerStatusFromStoredProjection } from "../src/office-meeting-status.mjs";
import { presentMeeting, renderMeeting } from "../src/office-meeting-view.mjs";

const R1 = "11111111-1111-4111-8111-111111111111", R2 = "22222222-2222-4222-8222-222222222222";
const ws = (id, owner, verifier) => ({ id, owner, title: `Fictional ${id}`, verifier,
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }] });
const DECISION = { summary: "Claude drafts, Grok checks, Dot coordinates", evidence: [{ seat: "dot", phase: "proposal" },
  { seat: "claude", phase: "revision" }, { seat: "grok", phase: "review" }],
workstreams: [ws("ws-1", "claude", "grok"), ws("ws-2", "dot", "claude")],
unresolved: [{ seat: "dot", items: [] }, { seat: "claude", items: [] }, { seat: "grok", items: [] }],
decidedBy: "dot", decidedAt: 1798790400000 };
const decided = id => ownerStatusFromStoredProjection({ schema: "ai-office.meeting-thread.v2", agenda: "Plan the fictional launch",
  phase: "decided", version: 11, submitted: [], decision: DECISION }, id);
const URL1 = `/api/task-requests/${R1}/meeting`, URL2 = `/api/task-requests/${R2}/meeting`;
const ok = body => ({ status: 200, ok: true, json: async () => body });
const SHOWN = id => ok({ available: true, meeting: decided(id), checkedAt: "2027-01-01T09:30:00.000Z" });
const ACTIVE = (id, phase = "proposal", authorityStatus = "unconfirmed") => ok({ available: true,
  meeting: { ...ownerStatusFromStoredProjection({ schema:"ai-office.meeting-thread.v2", agenda:"Plan the fictional launch",
    phase, version:4, submitted:phase === "awaiting_decision" ? [] : ["dot"], decision:null }, id), authorityStatus },
  checkedAt:"2027-01-01T09:32:00.000Z" });
const NONE = ok({ available: true, meeting: null, checkedAt: "2027-01-01T09:31:00.000Z" });
const DOWN = { status: 503, ok: false, json: async () => ({ available: false }) };

const ZH = { show: "顯示討論狀態", none: "這個需求沒有已記錄的討論。", unknown: "目前無法讀取這個需求的討論狀態，不代表沒有討論。",
  retry: "再讀一次討論狀態", stale: "已 1 分鐘以上未更新", decision: "Dot 的決定（主持人決定，不代表三席一致同意）", working: "正在處理…" };
const EN = { show: "Show discussion status", none: "No discussion is recorded for this request.",
  unknown: "This request's discussion status can't be read right now; that doesn't mean there is none.",
  retry: "Read discussion status again", stale: "Not refreshed for at least a minute" };

function fakeNode(tag, id) {
  return { tag, id, hidden: false, disabled: false, value: "", textContent: "", className: "", type: "", dataset: {}, children: [], listeners: {},
    append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(type, fn) { this.listeners[type] = fn; }, setAttribute() {}, focus() {}, reset() {} };
}
const texts = node => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); };
const find = (node, test) => test(node) ? node : node.children.map(child => find(child, test)).find(Boolean);

// Each meeting fetch waits in `held[path]` until the test calls release(path, index, answer) or fail(path, index).
async function page({ requests = [R1, R2] } = {}) {
  const html = await accountUi("/account", true, { localPreview: true, testSeat: true, taskRequests: true, meetingStatus: true }).text();
  const nodes = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(([, id]) => [id, fakeNode("x", id)]));
  const langs = ["zh", "en"].map(lang => Object.assign(fakeNode("button"), { dataset: { lang } }));
  const calls = [], held = {}, timers = [];
  let now = Date.parse("2027-01-01T09:31:00.000Z");
  let visibility;
  const document = { hidden:false, addEventListener(event, callback) { if (event === "visibilitychange") visibility=callback; },
    documentElement: {}, title: "", cookie: "__Host-office-csrf-test=fictional", body: { dataset: { profile: "local-preview", testSeat: "true" } },
    getElementById: id => nodes.get(id) ?? null, querySelectorAll: selector => selector === "[data-lang]" ? langs : [],
    createElement: tag => fakeNode(tag) };
  class FakeDate extends Date { static now() { return now; } }
  let denyList = false, denyWorkspace = false;
  const rows = () => requests.map(id => ({ requestId: id, requestKey: "k".repeat(32), title: "Fictional " + id[0], description: "",
    status: "pending", createdAt: "2027-01-01T00:00:00.000Z" }));
  const fetch = (path, options = {}) => {
    calls.push(path);
    if (path === "/api/workspace") return Promise.resolve(denyWorkspace ? {status:401,ok:false} : ok({ synthetic: true, title: "Fictional workspace", revision: 1 }));
    if (path === "/auth/logout") return Promise.resolve({status:204,ok:true});
    if (path === "/test-seat/board") return Promise.resolve(ok({ available: true, checkedAt: "2027-01-01T00:00:00.000Z",
      board: { environment: "test", namespace: "test-seat", truncated: { tasks: false, events: false }, tasks: [], events: [] } }));
    if (path === "/api/task-requests" && options.method === "POST") return Promise.resolve({status:201,ok:true,json:async()=>({requestId:R2,createdAt:"2027-01-01T00:00:00.000Z",status:"pending",replayed:false})});
    if (path === "/api/task-requests" && denyList) return Promise.resolve({status:403,ok:false});
    if (path === "/api/task-requests") return Promise.resolve(ok({ available: true, requests: rows(), truncated: false,
      checkedAt: "2027-01-01T00:00:00.000Z" }));
    if (path.endsWith("/meeting")) {
      return new Promise((resolve, reject) => {
        (held[path] ??= []).push({ resolve, reject, signal: options.signal });
        options.signal?.addEventListener?.("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }
    throw new Error("unexpected fetch " + path);
  };
  runInNewContext(await accountUi("/account/app.js", true).text(), {
    document,
    fetch, URL, URLSearchParams, Error, Number, JSON, String, Array, Map, Set, Date:FakeDate, Promise, Uint8Array, TypeError, btoa, RegExp, Boolean, Object,
    AbortController,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, due:now+ms }); return timers.length; },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    crypto: { getRandomValues: bytes => bytes },
    location: { href: "http://127.0.0.1:18080/account" }, history: { replaceState() {} },
    globalThis: { officeMeetingView: Object.freeze({ presentMeeting, renderMeeting }) },
  });
  await settle();
  const list = () => nodes.get("task-request-list");
  const index = id => requests.indexOf(id);
  const item = id => list().children[index(id)];
  const button = (id, label) => find(item(id), node => node.tag === "button" && (!label || node.textContent === label));
  return {
    calls, held, timers, langs, requests,
    denyList: value => { denyList=value; }, denyWorkspace: value => { denyWorkspace=value; },
    submit: async () => { nodes.get("task-title-input").value="Fictional request"; nodes.get("task-description").value=""; nodes.get("task-form").listeners.submit({preventDefault(){}}); await settle(); },
    logout: async () => { nodes.get("logout").listeners.click(); await settle(); },
    refreshIdentity: async () => { nodes.get("retry").listeners.click(); await settle(); },
    meetingCalls: path => calls.filter(call => call === path).length,
    text: id => texts(item(id)).join(" | "),
    button,
    press: async (id, label) => { const b = button(id, label); assert.ok(b, `a ${label ?? "meeting"} button for ${id}`); b.listeners.click(); await settle(); },
    reload: async ({ wait = true } = {}) => { nodes.get("task-reload").listeners.click(); if (wait) await settle(); },
    reloadDisabled: () => nodes.get("task-reload").disabled,
    release: async (path, n, answer) => { held[path][n].resolve(answer); await settle(); },
    fail: async (path, n) => { held[path][n].reject(new TypeError("network down")); await settle(); },
    expire: async () => { for (const timer of timers) if (!timer.cleared && !timer.fired) { timer.fired = true; timer.fn(); } await settle(); },
    english: async () => { langs[1].listeners.click(); await settle(); },
    advance: async ms => { now += ms; for (const timer of [...timers]) if (!timer.cleared && !timer.fired && timer.due <= now) {
      timer.fired = true; timer.fn();
    } await settle(); },
    hidden: async value => { document.hidden=value; visibility(); await settle(); },
  };
}

test("zh: an unknown status is not kept; #task-reload reads the selected request again and shows the new answer", async () => {
  const p = await page();
  await p.press(R1);
  assert.match(p.text(R1), new RegExp(ZH.working));
  await p.release(URL1, 0, DOWN);
  assert.ok(p.text(R1).includes(ZH.unknown));
  await p.reload();
  assert.equal(p.meetingCalls(URL1), 2, "reload reads the selected request again");
  assert.equal(p.meetingCalls(URL2), 0, "a request the owner never opened is not read");
  assert.ok(!p.text(R1).includes(ZH.unknown), "the old unknown is not shown as the current answer while reading");
  await p.release(URL1, 1, SHOWN(R1));
  const shown = p.text(R1);
  assert.ok(shown.includes(ZH.decision) && shown.includes(DECISION.summary), shown);
  assert.ok(!shown.includes(ZH.unknown));
});

test("en: unknown offers a retry in English, and a press after a failure recovers", async () => {
  const p = await page();
  await p.english();
  assert.ok(p.text(R1).includes(EN.show));
  await p.press(R1);
  await p.fail(URL1, 0);
  assert.ok(p.text(R1).includes(EN.unknown));
  assert.ok(p.button(R1, EN.retry), "an unknown status has a retry button");
  await p.press(R1, EN.retry);
  assert.equal(p.meetingCalls(URL1), 2);
  await p.release(URL1, 1, NONE);
  assert.ok(p.text(R1).includes(EN.none));
  assert.ok(!p.text(R1).includes(EN.unknown));
  // zh: the same retry label in Chinese after switching back.
  p.langs[0].listeners.click(); await settle();
  assert.ok(p.text(R1).includes(ZH.none));
});

test("reload replaces an expired shown status: a newer 'none' or a failed read is never covered by the old decision", async () => {
  const p = await page();
  await p.press(R1);
  await p.release(URL1, 0, SHOWN(R1));
  assert.ok(p.text(R1).includes(DECISION.summary));
  await p.reload();
  await p.release(URL1, 1, NONE);
  assert.ok(p.text(R1).includes(ZH.none));
  assert.ok(!p.text(R1).includes(DECISION.summary), "the earlier decision is gone after the newer read");
  await p.reload();
  await p.release(URL1, 2, DOWN);
  assert.ok(p.text(R1).includes(ZH.unknown), "a failed re-read says unknown, not the last known answer");
  assert.ok(p.button(R1, ZH.retry));
});

test("an older read that answers late never covers the newer read, whichever order they land in", async () => {
  // Newer first, older later.
  const p = await page();
  await p.press(R1);               // read 0
  await p.reload();                // read 1 supersedes read 0
  await p.release(URL1, 1, NONE);
  assert.ok(p.text(R1).includes(ZH.none));
  p.held[URL1][0].resolve(SHOWN(R1)); await settle();
  assert.ok(p.text(R1).includes(ZH.none), "the old answer arrived later but is ignored");
  assert.ok(!p.text(R1).includes(DECISION.summary));
  // Older first: it must not land either; the page keeps waiting for the newer read.
  const q = await page();
  await q.press(R1);
  await q.reload();
  q.held[URL1][0].resolve(DOWN); await settle();
  assert.ok(!q.text(R1).includes(ZH.unknown), "the superseded failure does not show");
  await q.release(URL1, 1, SHOWN(R1));
  assert.ok(q.text(R1).includes(DECISION.summary));
  assert.ok(q.held[URL1][0].signal?.aborted, "the superseded read was aborted");
});

test("a quick double press of #task-reload reads each selected request once and ends on that read's answer", async () => {
  const p = await page();
  await p.press(R1);
  await p.release(URL1, 0, DOWN);
  await p.reload({ wait: false });
  assert.equal(p.reloadDisabled(), true, "reload is disabled while it runs");
  await p.reload({ wait: false });
  await settle();
  assert.equal(p.meetingCalls(URL1), 2, "one read for the first press, none for the ignored second press");
  await p.release(URL1, 1, SHOWN(R1));
  assert.ok(p.text(R1).includes(DECISION.summary));
  assert.equal(p.reloadDisabled(), false);
});

test("switching requests mid-read: each answer lands only on its own request; another request's status is unknown", async () => {
  const p = await page();
  await p.press(R1);
  await p.press(R2);
  await p.release(URL2, 0, NONE);
  assert.ok(p.text(R2).includes(ZH.none));
  assert.match(p.text(R1), new RegExp(ZH.working), "R1 still reading");
  await p.release(URL1, 0, SHOWN(R1));
  assert.ok(p.text(R1).includes(DECISION.summary));
  assert.ok(!p.text(R2).includes(DECISION.summary));
  // R1's address answering with R2's status is not believed.
  await p.reload();
  await p.release(URL1, 1, SHOWN(R2));
  await p.release(URL2, 1, NONE);
  assert.ok(p.text(R1).includes(ZH.unknown), "a status for another request is unknown here");
  assert.ok(!p.text(R1).includes(DECISION.summary));
  assert.ok(p.text(R2).includes(ZH.none));
});

test("a read that doesn't answer in time becomes unknown with a retry, and its late answer does not land", async () => {
  const p = await page();
  await p.press(R1);
  assert.ok(p.timers.some(timer => timer.ms > 0 && !timer.cleared), "the read has a deadline");
  await p.expire();
  assert.ok(p.text(R1).includes(ZH.unknown), "an unanswered read is unknown, not forever loading");
  assert.ok(p.held[URL1][0].signal?.aborted, "the expired read is aborted");
  p.held[URL1][0].resolve(SHOWN(R1)); await settle();
  assert.ok(p.text(R1).includes(ZH.unknown), "the expired read's late answer does not land");
  await p.press(R1, ZH.retry);
  await p.release(URL1, 1, SHOWN(R1));
  assert.ok(p.text(R1).includes(DECISION.summary));
  assert.ok(p.timers.filter(timer => timer.ms === 15000).every(timer => timer.cleared || timer.fired), "no fetch deadline is left running after the read lands");
});

test("a request no longer listed after reload is dropped, and its reply lands nowhere", async () => {
  const p = await page();
  await p.press(R1);
  await p.release(URL1, 0, SHOWN(R1));
  p.requests.splice(0, 1);          // the list now holds only R2
  await p.reload();
  p.requests.unshift(R1);           // listed again on the next read
  await p.release(URL1, 1, SHOWN(R1));
  await p.reload();
  assert.equal(p.meetingCalls(URL1), 2, "R1 was dropped, so the next reload doesn't read it");
  assert.ok(p.text(R1).includes(ZH.show), "R1 starts over with the show button");
});

test("denied list clears pending and previous meeting cache before a later successful non-reload list read", async () => {
 const p=await page();
 await p.press(R1); await p.release(URL1,0,SHOWN(R1));
 p.denyList(true); await p.reload();
 assert.equal(p.held[URL1][1].signal.aborted,true);
 // Hostile late response cannot repopulate the cache while list access is unknown.
 await p.release(URL1,1,SHOWN(R1));
 p.denyList(false); await p.submit();
 assert.ok(p.text(R1).includes(ZH.show)); assert.ok(!p.text(R1).includes(DECISION.summary));
});

test("auth refresh discards the former identity's meeting, including a late pending response", async () => {
 const p=await page();
 await p.press(R1); await p.release(URL1,0,SHOWN(R1));
 await p.reload(); p.denyWorkspace(true); await p.logout();
 assert.equal(p.held[URL1][1].signal.aborted,true);
 await p.release(URL1,1,SHOWN(R1));
 p.denyWorkspace(false); await p.refreshIdentity();
 assert.ok(p.text(R1).includes(ZH.show)); assert.ok(!p.text(R1).includes(DECISION.summary));
});


test("only the latest selected pending meeting refreshes at 30s; superseded selected snapshots visibly age", async () => {
 const p=await page();
 assert.equal(p.meetingCalls(URL1),0);
 await p.advance(60000);
 assert.equal(p.meetingCalls(URL1),0,"unselected request never auto-reads");
 await p.press(R1); await p.release(URL1,0,ACTIVE(R1));
 await p.press(R2); await p.release(URL2,0,NONE);
 await p.advance(29999);
 assert.equal(p.meetingCalls(URL2),1);
 await p.advance(1);
 assert.equal(p.meetingCalls(URL1),1); assert.equal(p.meetingCalls(URL2),2);
 await p.release(URL2,1,ACTIVE(R2,"review"));
 await p.advance(30000);
 assert.equal(p.meetingCalls(URL2),3);
 assert.ok(p.text(R1).includes(ZH.stale)); assert.ok(p.button(R1,ZH.retry));
 assert.ok(p.text(R1).includes("只顯示已寫入的提交，不代表任何席位是否在線"));
 await p.release(URL2,2,SHOWN(R2));
 await p.advance(30000);
 assert.equal(p.meetingCalls(URL2),3,"decided stops periodic read");
 await p.advance(30000);
 assert.ok(p.text(R2).includes(ZH.stale));
 assert.ok(p.text(R2).includes(DECISION.summary),"last read remains marked as a snapshot");
 await p.english(); assert.ok(p.text(R1).includes(EN.stale)); assert.ok(p.text(R2).includes(EN.stale));
 await p.press(R2,EN.retry); await p.release(URL2,3,NONE);
 assert.ok(!p.text(R2).includes(EN.stale),"fresh successful read clears stale");
});

test("automatic watch ends after 5 minutes even with a pending request, each read gets only the usual deadline", async () => {
 const p=await page();
 await p.press(R1); await p.release(URL1,0,ACTIVE(R1,"awaiting_decision"));
 for(let i=1;i<10;i++){
   await p.advance(30000);
   assert.equal(p.meetingCalls(URL1),i+1);
   await p.release(URL1,i,ACTIVE(R1,"awaiting_decision"));
 }
 await p.advance(30000);
 assert.equal(p.meetingCalls(URL1),10,"watch is finite; no tenth automatic call");
 await p.advance(30000);
 assert.ok(p.text(R1).includes(ZH.stale));
 await p.advance(600000);
 assert.equal(p.meetingCalls(URL1),10);
 assert.ok(p.timers.every(timer=>timer.cleared||timer.fired),"no timer left after the expired watch and stale display");
});

test("hidden page does not poll; return within the watch rereads, unknown stops, and retired authority never polls", async () => {
 const p=await page();
 await p.press(R1); await p.release(URL1,0,ACTIVE(R1));
 await p.hidden(true); await p.advance(90000);
 assert.equal(p.meetingCalls(URL1),1);
 await p.hidden(false); assert.equal(p.meetingCalls(URL1),2);
 await p.release(URL1,1,DOWN);
 await p.advance(120000); assert.equal(p.meetingCalls(URL1),2);
 assert.ok(p.text(R1).includes(ZH.unknown));
 await p.press(R1,ZH.retry); await p.release(URL1,2,ACTIVE(R1,"proposal","stale"));
 await p.advance(60000);
 assert.equal(p.meetingCalls(URL1),3); assert.ok(p.text(R1).includes(ZH.stale));
 assert.ok(p.button(R1,ZH.retry));
 await p.hidden(true); await p.advance(600000); await p.hidden(false);
 assert.equal(p.meetingCalls(URL1),3);
});

test("logout and denied list invalidate a watched snapshot, including older in-flight automatic read", async () => {
 const p=await page();
 await p.press(R1); await p.release(URL1,0,ACTIVE(R1));
 await p.advance(30000); assert.equal(p.meetingCalls(URL1),2);
 p.denyWorkspace(true); await p.logout();
 assert.equal(p.held[URL1][1].signal.aborted,true);
 await p.release(URL1,1,ACTIVE(R1)); await p.advance(120000);
 assert.equal(p.meetingCalls(URL1),2);
 p.denyWorkspace(false); await p.refreshIdentity(); assert.ok(p.text(R1).includes(ZH.show));
 await p.press(R1); await p.release(URL1,2,NONE);
 p.denyList(true); await p.reload();
 assert.equal(p.held[URL1][3].signal.aborted,true);
 await p.release(URL1,3,ACTIVE(R1)); await p.advance(120000);
 assert.equal(p.meetingCalls(URL1),4);
 p.denyList(false); await p.submit(); assert.ok(p.text(R1).includes(ZH.show));
});

test("manual reload supersedes automatic in-flight read exactly like an explicit read", async () => {
 const p=await page();
 await p.press(R1); await p.release(URL1,0,ACTIVE(R1));
 await p.advance(30000); assert.equal(p.meetingCalls(URL1),2);
 await p.reload(); assert.equal(p.meetingCalls(URL1),3);
 assert.equal(p.held[URL1][1].signal.aborted,true);
 await p.release(URL1,2,NONE);
 await p.release(URL1,1,SHOWN(R1));
 assert.ok(p.text(R1).includes(ZH.none)); assert.ok(!p.text(R1).includes(DECISION.summary));
});
