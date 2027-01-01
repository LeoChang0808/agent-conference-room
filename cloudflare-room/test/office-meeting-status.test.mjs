// Task B2 (N7): the owner's read-only meeting status (office-meeting-status.mjs), its presentation
// (office-meeting-view.mjs) and the default-off merge into the owner's task-request list (portable-account-server.mjs).
// Thread views come from the N7 core itself (office-room-meeting-thread.mjs as of 85afe38), driven through its real
// rules and authority pin with an in-memory transactional store and a fictional seat table. The server runs on
// loopback with in-memory Account services and fake readers. No storage, migration, runtime, network or real data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { checkOwnerMeetingStatus, ownerMeetingStatus } from "../src/office-meeting-status.mjs";
import { MEETING_VIEW_CATALOG, presentMeeting, renderMeeting } from "../src/office-meeting-view.mjs";
import { createRoomMeetingThreads } from "../src/office-room-meeting-thread.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, SCOPE, call, seedHttp, tokenHash } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

const ROOM = { environment: "test", officeId: "office-test-view", roomId: "room-test-view" };
const REQUEST = "77777777-7777-4777-8777-777777777777", OLD = "66666666-6666-4666-8666-666666666666";
const RW = ["office.task:read", "office.task:write"];
const BEARER = { dot: "b-dot", claude: "b-claude", grok: "b-grok" };
const SEATS = ["dot", "claude", "grok"];

/** One room's store; `pin` is the live all-seat snapshot the core compares a v2 thread with. */
function room() {
  let data = new Map(), queue = Promise.resolve();
  const live = { generation: 4, epochs: { dot: 1, claude: 2, grok: 3 } };
  const seats = { "b-dot": "dot", "b-claude": "claude", "b-grok": "grok" };
  const runInRoom = work => {
    const attempt = queue.then(async () => {
      const copy = new Map([...data].map(([k, v]) => [k, structuredClone(v)]));
      const result = await work({ get: async key => structuredClone(copy.get(key)), put: async (key, value) => { copy.set(key, structuredClone(value)); },
        inspect: async bearer => ({ seat: seats[bearer], scopes: RW }), requestOpen: async id => [REQUEST, OLD].includes(id),
        authority: async () => structuredClone(live) });
      data = copy;
      return result;
    });
    queue = attempt.catch(() => {});
    return attempt;
  };
  const threads = authorityRequired => createRoomMeetingThreads({ runInRoom, ...ROOM, now: () => 1798790400000, enabled: true, authorityRequired });
  return { strict: threads(true), legacy: threads(false), live, data: () => data };
}
const CONTENT = {
  proposal: seat => ({ text: `${seat}'s fictional proposal`, evidence: "Fictional evidence", uncertainty: "Fictional doubt" }),
  review: seat => ({ reviews: SEATS.filter(other => other !== seat).map(of => ({ of, text: `On ${of}` })) }),
  revision: seat => ({ text: "Fictional revision text", unresolved: seat === "grok" ? ["Grok still prefers the shorter plan"] : [] }),
};
const ws = (id, owner, verifier, extra = {}) => ({ id, owner, title: `Fictional ${id}`, verifier,
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }], ...extra });
const plan = requestId => ({ requestId, summary: "Claude drafts, Grok checks the data, Codex under Dot builds the fixture",
  evidence: [{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "revision" }, { seat: "grok", phase: "review" }],
  workstreams: [ws("ws-1", "claude", "grok"), ws("ws-2", "dot", "claude", { delegate: "codex" })] });

async function run(threads, requestId, upTo) {
  const read = async () => threads.read("b-dot", { requestId }), out = {};
  await threads.open("b-dot", { requestId, agenda: "Plan the fictional launch" });
  out.opened = await read();
  await threads.contribute("b-claude", { requestId, phase: "proposal", content: CONTENT.proposal("claude") });
  out.oneProposal = await read();
  if (upTo === "oneProposal") return out;
  for (const seat of ["grok", "dot"]) await threads.contribute(BEARER[seat], { requestId, phase: "proposal", content: CONTENT.proposal(seat) });
  for (const phase of ["review", "revision"]) for (const seat of SEATS) await threads.contribute(BEARER[seat], { requestId, phase, content: CONTENT[phase](seat) });
  out.awaiting = await read();
  await threads.decide("b-dot", plan(requestId));
  out.decided = await read();
  return out;
}
const flat = value => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(flat)
  : value && typeof value === "object" ? Object.values(value).flatMap(flat) : [];

test("shared keys keep the Office page's and the owner page's exact wording, in both locales", () => {
  const source = readFileSync(new URL("../src/portable-office-preview/preview.js", import.meta.url), "utf8");
  const start = source.indexOf("const catalog = {");
  const office = runInNewContext("(" + source.slice(start + "const catalog = ".length, source.indexOf("\n};", start) + 2) + ")");
  const ui = readFileSync(new URL("../src/account-ui.mjs", import.meta.url), "utf8");
  for (const locale of ["zh-TW", "en"]) {
    const table = MEETING_VIEW_CATALOG[locale];
    const shared = Object.keys(table).filter(key => !/^(meeting|authority|exec|state|event)\./.test(key));
    assert.ok(shared.length >= 5, locale);
    for (const key of shared) assert.equal(table[key], office[locale][key], `${locale} ${key}`);
    assert.deepEqual(Object.keys(table).sort(), Object.keys(MEETING_VIEW_CATALOG["zh-TW"]).sort(), "both locales have every key");
  }
  // Task states read as on the owner page (zh first, en second in account-ui.mjs).
  for (const [index, locale] of ["zh-TW", "en"].entries()) {
    for (const key of Object.keys(MEETING_VIEW_CATALOG[locale]).filter(key => key.startsWith("state."))) {
      const all = [...ui.matchAll(new RegExp(`"${key.replace(".", "\\.")}":"([^"]*)"`, "g"))].map(m => m[1]);
      assert.equal(MEETING_VIEW_CATALOG[locale][key], all[index], `${locale} ${key}`);
    }
  }
});

test("the owner status keeps only committed fields: no discussion text, log, authority pin or credential detail", async () => {
  const r = room(), v = await run(r.strict, REQUEST);
  for (const [name, view] of Object.entries(v)) {
    assert.equal(view.authorityStatus, "current", name);
    const status = ownerMeetingStatus(view);
    assert.ok(status, name);
    assert.deepEqual(Object.keys(status), ["requestId", "agenda", "phase", "version", "submitted", "authorityStatus", "decision"]);
    const text = JSON.stringify(status);
    assert.doesNotMatch(text, /fictional proposal|On claude|On grok|Fictional revision text|generation|epochs|"log"|b-dot|contributions/, name);
  }
  assert.deepEqual(ownerMeetingStatus(v.oneProposal).submitted, ["claude"]);
  assert.equal(JSON.parse(JSON.stringify([...r.data()].find(([k]) => k === "meeting-thread:" + REQUEST)[1])).schema, "ai-office.meeting-thread.v2");
  // A view that lacks the core's authority label, or carries anything else, is not an owner status.
  const { authorityStatus, ...bare } = v.decided;
  assert.equal(ownerMeetingStatus(bare), null);
  assert.equal(ownerMeetingStatus({ ...v.decided, authorityStatus: "valid" }), null);
  assert.equal(ownerMeetingStatus({ ...v.decided, authority: r.live }), null);
});

test("current, stale and unbound read as the core judged them, and stale or unbound threads wait for nobody", async () => {
  const r = room();
  const legacy = await run(r.legacy, OLD, "oneProposal");
  assert.equal(legacy.oneProposal.authorityStatus, undefined, "the opt-out model adds no label");
  const unbound = await r.strict.read("b-dot", { requestId: OLD });
  assert.equal(unbound.authorityStatus, "unbound");
  const v = await run(r.strict, REQUEST, "oneProposal");
  const current = presentMeeting(ownerMeetingStatus(v.oneProposal), { locale: "en" });
  assert.equal(current.authority.text, "All three seats' authority was valid when this was read (shown only; it permits nothing)");
  assert.deepEqual([current.pending.submitted, current.pending.notSubmitted], ["Submitted: Claude Duet", "Not yet submitted: Dot, Grok Bot"]);
  assert.equal(current.rounds.items[0], "Independent proposal: 1 / 3 seats submitted");
  r.live.epochs.grok = 9; // Grok's credential was reissued after the thread began.
  const stale = await r.strict.read("b-dot", { requestId: REQUEST });
  assert.equal(stale.authorityStatus, "stale");
  for (const [view, status] of [[stale, "stale"], [unbound, "unbound"]]) {
    const shown = presentMeeting(ownerMeetingStatus(view), { locale: "en" });
    assert.equal(shown.authority.status, status);
    assert.match(shown.authority.text, /can't lead to new work/);
    assert.equal(shown.pending.notSubmitted, undefined, "no seat is shown as awaited");
    assert.match(shown.rounds.items[0], /it will not continue$/);
  }
  assert.match(presentMeeting(ownerMeetingStatus(stale), { locale: "zh-TW" }).authority.text, /需要重新提出需求/);
  assert.match(presentMeeting(ownerMeetingStatus(unbound), { locale: "zh-TW" }).authority.text, /不能產生新工作/);
});

test("the decision is Dot's as chair, and v1 and v2 workstreams both show their owner, verifier and Dot's role", async () => {
  const { decided } = await run(room().strict, REQUEST);
  const v1 = ownerMeetingStatus(decided);
  const en = presentMeeting(v1, { locale: "en", board: { tasks: [], events: [] } });
  assert.equal(en.phase.text, "Dot decided as chair");
  assert.equal(en.decision.heading, "Dot's decision (the chair's decision, not a claim that all three seats agree)");
  assert.deepEqual(en.decision.evidence, ["Dot · Independent proposal", "Claude Duet · Revised positions", "Grok Bot · Peer review"]);
  assert.deepEqual(en.decision.unresolved, ["Dot: none listed", "Claude Duet: none listed", "Grok Bot: Grok still prefers the shorter plan"]);
  assert.equal(en.decision.workstreams[1].delegate, "Delegated by Dot to Codex for implementation (Codex is not a fourth seat and does not vote)");
  assert.equal(en.decision.notStarted, "None of these workstreams is linked to a task yet.");
  assert.equal(en.pending, null);
  // v2 (docs/n7-dot-workstreams.md), decided through the core itself: several Dot-owned workstreams, one of them Dot's
  // own work or coordination with no delegate.
  const r2 = room(), threads = r2.strict;
  await threads.open("b-dot", { requestId: OLD, agenda: "Plan the fictional launch" });
  for (const phase of ["proposal", "review", "revision"]) for (const seat of SEATS) await threads.contribute(BEARER[seat], { requestId: OLD, phase, content: CONTENT[phase](seat) });
  await threads.decide("b-dot", { ...plan(OLD), workstreams: [ws("ws-1", "claude", "grok"), ws("ws-2", "dot", "claude", { delegate: "codex" }),
    ws("ws-3", "dot", "grok", { delegate: "codex" }), ws("ws-4", "dot", "claude")] });
  const v2 = ownerMeetingStatus(await threads.read("b-dot", { requestId: OLD }));
  assert.ok(checkOwnerMeetingStatus(v2));
  assert.equal(v2.decision.workstreams.length, 4);
  const shown = presentMeeting(v2, { locale: "zh-TW" });
  assert.deepEqual(shown.decision.workstreams.map(item => item.delegate), [undefined, "由 Dot 交給 Codex 實作（Codex 不是第四席，不投票）",
    "由 Dot 交給 Codex 實作（Codex 不是第四席，不投票）", "Dot 自己的工作或協調，沒有交給 Codex 實作"]);
  for (const locale of ["en", "zh-TW"]) {
    const text = flat(presentMeeting(v2, { locale })).filter(line => !/online|在線/.test(line)).join("\n");
    assert.doesNotMatch(text, /\b(online|typing|agreed|consensus|unanimous)\b/i);
    assert.doesNotMatch(text, /正在輸入|一致通過|達成共識/);
  }
});

test("v2 task records link themselves to workstreams; only the designated verifier's check of the current report counts", async () => {
  const { decided } = await run(room().strict, REQUEST);
  const status = ownerMeetingStatus(decided);
  const W = status.decision.workstreams;
  // A task record as the owner's board would project a v2 meeting task (Dot's N7-WORK interface), all fictional.
  const task = (ordinal, state = "in_progress", extra = {}) => {
    const item = W[ordinal - 1];
    return { taskId: `tr-${REQUEST}-${ordinal}`, title: "Fictional task " + ordinal, assignee: item.owner, attempt: 1, state,
      lastEventAt: "2027-01-01T01:00:00.000Z", verificationEventId: null,
      meeting: { requestId: REQUEST, workstreamId: item.id, ordinal, decisionVersion: status.version, verifier: item.verifier,
        ...(item.delegate ? { delegate: item.delegate } : {}) }, ...extra };
  };
  const event = (ordinal, type, seat, eventId, at = "2027-01-01T02:00:00.000Z") => ({ taskId: `tr-${REQUEST}-${ordinal}`, eventId, type, attempt: 1,
    committedAt: at, actor: seat === null ? { kind: "operator", seat: null } : { kind: "agent", seat } });
  const v1 = { taskId: `tr-${REQUEST}-1`, title: "Older N3 task", assignee: "claude", attempt: 1, state: "verified", lastEventAt: "2027-01-01T01:00:00.000Z" };
  const lines = board => presentMeeting(status, { locale: "en", board }).decision.workstreams.map(w => w.execution);
  const unknown = ["This discussion's state can't be confirmed; that doesn't mean there is none."];

  const checked = lines({ tasks: [task(1, "verified", { verificationEventId: "ev-9" }), task(2, "reported")],
    events: [event(1, "task.verified", "grok", "ev-9"), event(2, "task.reported", "dot", "ev-8", "2027-01-01T01:30:00.000Z")] });
  assert.deepEqual(checked[0].slice(1), ["Task state: Verified", "Last event: Check passed · 01/01/2027, 02:00:00 UTC",
    "Verifier's check: Grok Bot passed the current report · 01/01/2027, 02:00:00 UTC"]);
  assert.deepEqual(checked[1].slice(1), ["Task state: Reported, awaiting check", "Last event: Task event · 01/01/2027, 01:30:00 UTC", "Verifier's check: not yet"],
    "Dot's own report is not a check");
  assert.equal(lines({ tasks: [task(1, "closed")], events: [event(1, "task.verified", "grok", "ev-1")] })[0][3], "Verifier's check: not yet",
    "a closed task, or a check cleared by rework, is not a passed check");
  assert.equal(lines({ tasks: [task(1, "verified", { verificationEventId: "ev-old" })], events: [] })[0][3],
    "Verifier's check: Grok Bot passed the current report (that event is outside the current view)");
  assert.deepEqual(lines({ tasks: [v1], events: [] }), [["Task: no task linked to this workstream in the current task board"],
    ["Task: no task linked to this workstream in the current task board"]], "v1 tasks carry no link and are left alone");
  assert.equal(presentMeeting(status, { locale: "en", board: { tasks: [v1], events: [] } }).decision.notStarted, "None of these workstreams is linked to a task yet.");
  assert.deepEqual(lines(null), [["Task: the task board couldn't be read, so whether a task is linked is unknown"],
    ["Task: the task board couldn't be read, so whether a task is linked is unknown"]]);
  assert.equal(presentMeeting(status, { locale: "en", board: null }).decision.notStarted, undefined, "an unread board never says no task");
  // A linked task that disagrees with the decision, or a check by anyone but the designated verifier: nothing is believed.
  for (const board of [
    { tasks: [task(1, "in_progress", { assignee: "grok" })], events: [] },
    { tasks: [{ ...task(1), meeting: { ...task(1).meeting, verifier: "dot" } }], events: [] },
    { tasks: [{ ...task(1), meeting: { ...task(1).meeting, decisionVersion: status.version - 1 } }], events: [] },
    { tasks: [{ ...task(1), meeting: { ...task(1).meeting, workstreamId: "ws-2" } }], events: [] },
    { tasks: [{ ...task(2), meeting: { ...task(2).meeting, delegate: undefined } }], events: [] },
    { tasks: [{ ...task(1), meeting: { ...task(1).meeting, grantRef: "grant-seat-x" } }], events: [] },
    { tasks: [{ ...task(1), taskId: "tr-other-1" }], events: [] },
    { tasks: [task(1), task(1)], events: [] },
    { tasks: [task(1, "in_progress", { verificationEventId: 7 })], events: [] },
    { tasks: [task(1, "verified", { verificationEventId: "ev-2" })], events: [event(1, "task.verified", "claude", "ev-2")] },
    { tasks: [task(1, "verified", { verificationEventId: "ev-2" })], events: [event(1, "task.verified", null, "ev-2")] },
    { tasks: [task(1, "verified", { verificationEventId: "ev-2" })], events: [event(1, "task.reported", "grok", "ev-2")] },
    { tasks: [task(1)] }]) {
    assert.deepEqual(presentMeeting(status, { locale: "en", board }).lines, unknown, JSON.stringify(board).slice(0, 120));
  }
  // No task before a decision: a task naming an undecided meeting is not believed.
  const open = ownerMeetingStatus((await run(room().strict, REQUEST, "oneProposal")).oneProposal);
  assert.deepEqual(presentMeeting(open, { locale: "en", board: { tasks: [task(1)], events: [] } }).lines, unknown);
  assert.ok(presentMeeting(open, { locale: "en", board: { tasks: [v1], events: [] } }).phase, "other tasks don't matter");
});

test("anything outside the owner status shape shows as unknown, never guessed", async () => {
  const v = await run(room().strict, REQUEST);
  const decided = ownerMeetingStatus(v.decided), one = ownerMeetingStatus(v.oneProposal);
  const d = decided.decision;
  const bad = [null, {}, { ...one, phase: "voting" }, { ...one, submitted: ["claude", "claude"] }, { ...one, submitted: ["grok", "claude"] },
    { ...one, submitted: SEATS }, { ...one, authorityStatus: "current-ish" }, { ...one, contributions: {} }, { ...one, version: 0 },
    { ...decided, submitted: ["dot"] }, { ...decided, decision: null }, { ...one, decision: d },
    { ...decided, decision: { ...d, decidedBy: "claude" } },
    { ...decided, decision: { ...d, evidence: d.evidence.filter(item => item.seat !== "grok") } },
    { ...decided, decision: { ...d, workstreams: [{ ...d.workstreams[0], verifier: "claude" }] } },
    { ...decided, decision: { ...d, workstreams: [ws("ws-1", "claude", "grok", { delegate: "codex" })] } },
    { ...decided, decision: { ...d, workstreams: [ws("ws-1", "dot", "grok", { delegate: "gpt" })] } },
    { ...decided, decision: { ...d, workstreams: [ws("ws-1", "claude", "grok"), ws("ws-1", "grok", "claude")] } },
    { ...decided, decision: { ...d, workstreams: [] } },
    { ...decided, decision: { ...d, workstreams: [ws("ws-1", "dot", "grok"), ws("ws-2", "dot", "claude", { delegate: "codex" })] } },
    { ...decided, decision: { ...d, unresolved: d.unresolved.slice(0, 2) } },
    { ...decided, decision: { ...d, unresolved: [d.unresolved[1], d.unresolved[0], d.unresolved[2]] } },
    { ...decided, decision: { ...d, authority: { generation: 1 } } }];
  for (const value of bad) {
    assert.equal(checkOwnerMeetingStatus(value), null, JSON.stringify(value)?.slice(0, 100));
    assert.deepEqual(presentMeeting(value, { locale: "en" }).lines, ["This discussion's state can't be confirmed; that doesn't mean there is none."]);
  }
  assert.equal(presentMeeting(null, { locale: "fr" }).lines[0], "無法確認這個討論的狀態，不代表沒有討論。", "an unknown locale uses the page's default");
});

test("rendering sets text only and shows every part", async () => {
  const { decided } = await run(room().strict, REQUEST);
  const node = tag => ({ tag, textContent: "", className: "", children: [], append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this.children = c; } });
  const document = { createElement: tag => node(tag) };
  const texts = n => [n.textContent, ...n.children.flatMap(texts)].filter(Boolean);
  const container = node("section");
  renderMeeting(document, container, presentMeeting({ ...ownerMeetingStatus(decided), agenda: "<img src=x onerror=alert(1)>" },
    { locale: "en", board: { tasks: [], events: [] } }));
  const all = texts(container);
  assert.ok(all.includes("Agenda (from Dot): <img src=x onerror=alert(1)>"), "shown as text, never parsed");
  for (const part of ["Evidence cited", "Disagreements still open", "Workstreams", "Fictional ws-2", "Seat authority: All three seats' authority was valid when this was read (shown only; it permits nothing)",
    "Task: no task linked to this workstream in the current task board", "None of these workstreams is linked to a task yet."]) assert.ok(all.includes(part), part);
  renderMeeting(document, container, presentMeeting({}, { locale: "en" }));
  assert.deepEqual(texts(container), ["Request discussion", "This discussion's state can't be confirmed; that doesn't mean there is none."]);
  for (const file of ["office-meeting-view.mjs", "office-meeting-status.mjs"]) {
    assert.equal(readFileSync(new URL("../src/" + file, import.meta.url), "utf8").includes("innerHTML"), false, file);
  }
});

// ---- The owner's task-request list on the Account server (default off) --------------------------------------------

const TR_SCOPE = { environment: "test", accountOfficeId: SCOPE.officeId, officeId: "office-test-a", roomId: "room-test-a" };
const R1 = "11111111-1111-4111-8111-111111111111", R2 = "22222222-2222-4222-8222-222222222222";
async function server(options = {}) {
  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => NOW, enabled: true };
  const listed = [];
  const requests = [R1, R2].map((requestId, i) => ({ requestId, requestKey: "k".repeat(16) + i, title: "Fictional " + i, description: "",
    status: "pending", createdAt: "2027-01-01T00:00:0" + i + ".000Z" }));
  const s = createPortableAccountServer({ enabled: true, scope: SCOPE,
    reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }),
    testSeatBoard: { scope: TR_SCOPE, read: async () => ({ available: false }) },
    taskRequests: { scope: TR_SCOPE, submit: async () => ({ status: "invalid" }),
      list: async ({ tokenHash: hash }) => { listed.push(hash); return hash === tokenHash("one") ? { available: true, requests, truncated: false } : { available: false }; } },
    taskRequestDecisions: { scope: TR_SCOPE, read: async () => ({ available: true, decisions: new Map() }) },
    ...options });
  return { s, origin: await s.start(), listed };
}
const list = (origin, as = "one") => call(origin, "/api/task-requests", { as, headers: FETCH });

test("the owner's list carries each request's meeting status only with the reader, asked only about the owner's own requests", async () => {
  const { decided } = await run(room().strict, REQUEST);
  const status = id => ({ ...ownerMeetingStatus(decided), requestId: id });
  const asked = [];
  const reader = read => ({ scope: TR_SCOPE, read: async input => { asked.push(input); return read(input); } });
  const plain = await server();
  try {
    const answer = await list(plain.origin);
    assert.equal(answer.status, 200);
    assert.ok(answer.body.requests.every(request => !("meeting" in request)), "without the reader nothing changes");
  } finally { await plain.s.close(); }
  const on = await server({ meetingStatus: reader(async () => ({ available: true, meetings: new Map([[R1, status(R1)]]) })) });
  try {
    const answer = await list(on.origin);
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.requests.map(request => request.meeting), [status(R1), null]);
    assert.deepEqual(asked, [{ requestIds: [R1, R2] }], "only the listed requests, and no session digest, cookie or scope");
    assert.doesNotMatch(answer.text, /generation|epochs|fictional proposal|Fictional revision text/);
    assert.deepEqual([(await list(on.origin, "two")).status, asked.length], [401, 1], "no list, no meeting read");
  } finally { await on.s.close(); }
  for (const answer of [{ available: false }, { available: true, meetings: [[R1, status(R1)]] },
    { available: true, meetings: new Map([["33333333-3333-4333-8333-333333333333", status("33333333-3333-4333-8333-333333333333")]]) },
    { available: true, meetings: new Map([[R1, status(R2)]]) }, { available: true, meetings: new Map([[R1, { ...status(R1), authority: {} }]]) },
    { available: true, meetings: new Map([[R1, { ...status(R1), authorityStatus: "valid" }]]) }]) {
    const w = await server({ meetingStatus: reader(async () => answer) });
    try {
      const shown = await list(w.origin);
      assert.deepEqual([shown.status, shown.body], [401, { available: false }], JSON.stringify(answer).slice(0, 80));
    } finally { await w.s.close(); }
  }
  const failing = await server({ meetingStatus: reader(async () => { throw new Error("core down"); }) });
  try {
    assert.deepEqual([(await list(failing.origin)).status, (await list(failing.origin)).body], [503, { available: false }]);
  } finally { await failing.s.close(); }
});

test("the meeting reader is refused for another scope or without Dot's decisions", () => {
  const services = { enabled: true, scope: SCOPE, reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} },
    testSeatBoard: { scope: TR_SCOPE, read: async () => ({}) }, taskRequests: { scope: TR_SCOPE, submit() {}, list() {} } };
  const decisions = { scope: TR_SCOPE, read: async () => ({}) };
  assert.throws(() => createPortableAccountServer({ ...services, meetingStatus: { scope: TR_SCOPE, read: async () => ({}) } }), TypeError);
  for (const key of ["environment", "accountOfficeId", "officeId", "roomId"]) {
    assert.throws(() => createPortableAccountServer({ ...services, taskRequestDecisions: decisions,
      meetingStatus: { scope: { ...TR_SCOPE, [key]: "other" }, read: async () => ({}) } }), TypeError, key);
  }
  assert.throws(() => createPortableAccountServer({ ...services, taskRequestDecisions: decisions, meetingStatus: { scope: TR_SCOPE } }), TypeError);
  assert.ok(createPortableAccountServer({ ...services, taskRequestDecisions: decisions, meetingStatus: { scope: TR_SCOPE, read: async () => ({}) } }));
});
