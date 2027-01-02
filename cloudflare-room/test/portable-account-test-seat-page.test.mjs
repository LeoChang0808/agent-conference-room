// The real-seat Test board inside the existing Account and Office pages: the
// server only switches the page to /test-seat/board when the board reader is its
// one data source, never beside a synthetic sign-in, snapshot or portrait. The
// page keeps the scene, controls and languages, labels the board as real-seat
// Test and never as synthetic, and shows missing access as unknown.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { loadPortableOfficeAssets } from "../src/portable-office-preview.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, SCOPE, call, seedHttp, tokenHash } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";
import { previewTestAssets } from "./support/office-preview-scenario.mjs";

import { createPgTestSeatBoardReader } from "../src/office-account-test-seat-board.mjs";

const NAV = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const TASK = { taskId: "ta1", attempt: 1, title: "Room A task", assignee: "claude", state: "acknowledged", acceptance: [],
  dependsOn: [], reportEventId: null, lastEventAt: "2030-01-01T00:00:00.000Z", version: 2 };
const EVENT = { seq: 2, taskId: "ta1", attempt: 1, type: "task.acknowledged", actor: { kind: "agent", seat: "claude" },
  committedAt: "2020-01-01T00:00:00.000Z", payload: {} };
const BOARD = { environment: "test", namespace: "test-seat", tasks: [TASK], events: [EVENT], truncated: { tasks: false, events: false } };
const reader = (calls = []) => ({ scope: { environment: "test", accountOfficeId: SCOPE.officeId, officeId: "office-test-a", roomId: "room-test-a" },
  async read(hash) { calls.push(hash); return hash === tokenHash("one") ? { available: true, board: BOARD } : { available: false }; } });

async function world(options) {
  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => NOW, enabled: true };
  // The pre-rendered scene when OFFICE_PREVIEW_TEST_SCENE names one, otherwise the existing renderer.
  const { sceneSvg } = await previewTestAssets();
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE, sceneSvg,
    reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }), ...options });
  return { server, driver, origin: await server.start() };
}

test("the board page is switched on only with the reader as its one data source", async () => {
  const calls = [];
  const { server, driver, origin } = await world({ uiPreview: true, officeShell: true, testSeatBoard: reader(calls) });
  try {
    const before = await driver.dump();
    const shell = await call(origin, "/", { headers: NAV });
    assert.equal(shell.status, 200);
    assert.match(shell.text, /<body data-board-source="test-seat">/);
    assert.match(shell.text, /<svg [\s\S]*id="svg-stage"/, "The same office scene");
    assert.match(shell.text, /<button id="refresh" class="secondary cloud-refresh-icon"[^>]*data-i18n-aria-description="preview.refreshHint">/);
    assert.doesNotMatch(shell.text, /__BOARD_SOURCE__|__REFRESH_HIDDEN__|__OFFICE_SCENE__/);
    assert.deepEqual(shell.cookies, []);
    // The synthetic snapshot is not mounted beside the real-seat board, even for the owner.
    assert.deepEqual([(await call(origin, "/snapshot", { as: "one", headers: FETCH })).status], [401]);
    const account = await call(origin, "/account", { headers: { ...NAV, "sec-fetch-site": "same-origin" } });
    assert.match(account.text, /<body data-profile="local-preview" data-test-seat="true">/);
    assert.match(account.text, /id="office-entry" href="\/"/);
    assert.match(account.text, /data-copy="testSeatIntro">本機 Test。這裡不提供任何登入/);
    assert.doesNotMatch(account.text, /synthetic-login-entry|synthetic-email-login-entry|\/auth\/google|\/auth\/email/);
    for (const path of ["/auth/google/start", "/auth/google/test-login", "/auth/email/test-login", "/auth/email/start"]) {
      assert.equal((await call(origin, path, { headers: NAV })).status, 404, path);
    }
    const board = await call(origin, "/test-seat/board", { as: "one", headers: FETCH });
    assert.deepEqual([board.status, board.body.board.tasks[0].taskId], [200, "ta1"]);
    assert.equal(board.body.board.seatActivity.source, "committed-room-task-records");
    assert.deepEqual(board.body.board.seatActivity.seats.claude, {
      grantState: "unverified", lastNativeSuccessAt: null, taskStates: [{ state: "acknowledged", count: 1 }],
      lastTaskEvent: { type: "task.acknowledged", committedAt: EVENT.committedAt },
    });
    assert.equal(board.body.board.seatActivity.seats.grok.lastTaskEvent, null);
    assert.deepEqual((await call(origin, "/test-seat/board", { as: "other", headers: FETCH })).body, { available: false });
    assert.deepEqual(calls, [tokenHash("one"), tokenHash("other")]);
    assert.deepEqual(await driver.dump(), before, "Nothing is written by the page or the board");
  } finally { await server.close(); }
});

test("the board never runs beside a synthetic sign-in, the synthetic snapshot or a portrait", () => {
  const scope = { ...SCOPE, environment: "test" };
  const login = { googleLogin: { bootstrap() {}, start() {}, finish() {} }, syntheticProvider: { grant() {}, bind() {} },
    loginOrigin: "https://login.invalid" };
  const email = { emailLogin: { bootstrap() {}, send() {}, finish() {} }, syntheticMailbox: { run() {}, take() {} } };
  const snapshot = { ownerSnapshot: { scope, read() {} } };
  for (const extra of [login, email, snapshot, { ...snapshot, dotPng: Buffer.alloc(8) }]) {
    assert.throws(() => createPortableAccountServer({ enabled: true, uiPreview: true, officeShell: true, scope, testSeatBoard: reader(),
      reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} }, ...extra }),
    /without synthetic sign-in|portrait/, Object.keys(extra).join());
  }
});

test("without the board the Office and Account pages stay exactly as before", async () => {
  const { server, origin } = await world({ uiPreview: true, officeShell: true });
  try {
    const shell = await call(origin, "/", { headers: NAV });
    assert.match(shell.text, /<\/header>|<body>/);
    assert.match(shell.text, /\n<body>\n/);
    assert.doesNotMatch(shell.text, /data-board-source|__BOARD_SOURCE__/);
    const account = await call(origin, "/account", { headers: { ...NAV, "sec-fetch-site": "same-origin" } });
    assert.doesNotMatch(account.text, /data-test-seat|testSeatIntro">/);
    assert.equal((await call(origin, "/test-seat/board", { as: "one", headers: FETCH })).status, 404);
  } finally { await server.close(); }
  const svg = (await loadPortableOfficeAssets({ ...await previewTestAssets(), dotPng: undefined, accountLink: true, accountSnapshot: true }))
    .get("/")[1];
  const html = await readFile(new URL("../src/portable-office-preview/index.html", import.meta.url), "utf8");
  // The only template change is the body placeholder; off, it renders the original tag.
  assert.equal(svg.includes("<body>"), true);
  assert.equal(html.split("<body__BOARD_SOURCE__>").length, 2);
  await assert.rejects(loadPortableOfficeAssets({ sceneSvg: "<svg ", boardSource: "synthetic" }), /board source/);
});

async function page(answer) {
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
  const labelled = ["preview.badge", "preview.description", "preview.topic", "preview.boundary", "board.subtitle", "nav.title"]
    .map(key => Object.assign(node({ i18n: key }), { key }));
  const locales = [node({ locale: "en" }), node({ locale: "zh-TW" })];
  const details = node();
  const urls = [];
  let reply = answer, expiry;
  runInNewContext(script, {
    document: { getElementById: get, body: { dataset: { boardSource: "test-seat" } }, documentElement: {},
      querySelector: selector => selector === ".preview-details" ? details : null,
      querySelectorAll: selector => selector === "[data-locale]" ? locales : selector === "[data-i18n]" ? labelled : [],
      createElement: () => node(), createElementNS: () => node() },
    window: { addEventListener() {} }, AbortSignal, setTimeout: callback => { expiry = callback; return 0; }, clearTimeout() {},
    fetch: async url => { urls.push(url); return { ok: reply !== null, json: async () => reply }; },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const text = item => [item.textContent, ...item.children.map(text)].join(" ");
  const label = key => labelled.find(item => item.key === key).textContent;
  return { get, text, label, locales, details, urls, settle, expire: () => expiry(), answer: value => { reply = value; } };
}

test("the page reads only the real-seat board and labels it as Test, never synthetic", async () => {
  const view = await page({ available: true, board: BOARD, checkedAt: "2030-01-01T00:00:00.000Z" });
  assert.deepEqual(view.urls, ["/test-seat/board"]);
  assert.equal(view.details.getAttribute("hidden"), "", "Synthetic task and quota cards are hidden");
  assert.equal(view.get("board-status").getAttribute("data-state"), "ready");
  assert.equal(view.get("board-status").textContent, "任務 1 項，事件 1 筆。");
  assert.match(view.text(view.get("board-list")), /Room A task .*Claude Duet · 已確認/);
  assert.equal(view.label("preview.badge"), "Test · 真實座席 · 只讀");
  assert.equal(view.label("board.subtitle"), "Test 真實座席 · 只讀 · 不是正式環境");
  for (const key of ["preview.badge", "preview.description", "preview.topic", "preview.boundary", "board.subtitle"]) {
    assert.doesNotMatch(view.label(key), /合成|Synthetic|synthetic|Docker/, key);
  }
  assert.equal(view.get("meeting-source").textContent, "TEST · 會議未接入");
  assert.equal(view.get("phase").textContent, "無法確認遠端狀態", "The meeting stays unknown");
  view.locales[0].click();
  assert.equal(view.get("board-status").textContent, "1 tasks, 1 events.");
  assert.equal(view.label("preview.badge"), "Test · Real seats · Read-only");
  assert.doesNotMatch(view.label("board.subtitle"), /Synthetic|synthetic/);
  view.expire();
  assert.equal(view.get("board-status").getAttribute("data-state"), "stale");
  assert.equal(view.get("board-grid").hidden, true);
});

test("a denied, damaged or failed read is unknown on the real-seat page", async () => {
  for (const [answer, pattern] of [
    [null, /不代表沒有任務/],
    [{ available: false }, /不代表沒有任務/],
    [{ available: true, board: { ...BOARD, namespace: "synthetic" }, checkedAt: "2030-01-01T00:00:00.000Z" }, /無法確認，不代表沒有任務/],
    [{ available: true, board: { ...BOARD, tasks: "x" }, checkedAt: "2030-01-01T00:00:00.000Z" }, /無法確認，不代表沒有任務/],
  ]) {
    const view = await page(answer);
    assert.equal(view.get("board-status").getAttribute("data-state"), "unknown", JSON.stringify(answer));
    assert.match(view.get("board-status").textContent, pattern);
    assert.equal(view.get("board-grid").hidden, true);
  }
  const empty = await page({ available: true, board: { ...BOARD, tasks: [], events: [] }, checkedAt: "2030-01-01T00:00:00.000Z" });
  assert.equal(empty.get("board-status").textContent, "這間 Test 房間目前沒有任務。");
});

test("owner HTTP isolates status source scope, expiry, revocation and delayed snapshots", async () => {
  const room = { environment: "test", accountOfficeId: SCOPE.officeId, officeId: "office-test-a", roomId: "room-test-a" };
  const good = { standby: "false", account_id: "owner", live_account_id: "owner", expires_at: String(NOW + 60000),
    idle_expires_at: String(NOW + 60000), account_revoked_at: null, session_revoked_at: null, bound_room_id: room.roomId,
    seat_generation: "4", task_records: "[]", event_records: "[]" };
  const state = (grantState, expiresAt = null, lastNativeSuccessAt = null) => ({ grantState, expiresAt, lastNativeSuccessAt });
  const snapshot = { scope: room, generation: 4, observedAt: NOW, seats: {
    dot: state("valid", NOW + 2000), claude: state("valid", NOW, NOW - 1), grok: state("revoked", NOW + 1000, NOW - 2),
  } };
  let response = snapshot, row = good, calls = 0, after;
  const pool = { connect: async () => ({
    query: async (sql, params) => {
      if (!sql.includes("SELECT pg_catalog")) return {};
      assert.match(sql, /g\.record='seat-generation'/);
      assert.deepEqual(params.slice(2, 5), [room.accountOfficeId, room.officeId, room.roomId]);
      return { rows: [params[1] === tokenHash("one") ? row : { ...row, bound_room_id: null }] };
    }, release() {},
  }) };
  const statusSource = { async read(received) {
    calls++;
    assert.deepEqual(received, room);
    if (after) row = after;
    if (response instanceof Error) throw response;
    return response;
  } };
  const testSeatBoard = createPgTestSeatBoardReader({ ...room, pool, statusSource, enabled: true, now: () => NOW });
  const { server, origin } = await world({ uiPreview: true, officeShell: true, testSeatBoard });
  const get = as => call(origin, "/test-seat/board", { as, headers: FETCH });
  try {
    assert.deepEqual((await get("other")).body, { available: false });
    assert.equal(calls, 0);
    const initial = (await get("one")).body.board.seatActivity.seats;
    assert.equal(initial.dot.grantState, "valid");
    assert.equal(initial.claude.grantState, "expired");
    assert.equal(initial.grok.grantState, "revoked");
    assert.equal(initial.grok.lastNativeSuccessAt, new Date(NOW - 2).toISOString());
    for (const value of [{ ...snapshot, scope: { ...room, roomId: "room-test-foreign" } },
      { ...snapshot, scope: { ...room, accountOfficeId: "foreign" } },
      { ...snapshot, observedAt: NOW + 1 }, { ...snapshot, observedAt: NOW - 5001 },
      { ...snapshot, generation: 3 }, { ...snapshot, secret: "reject extra fields" }, new Error("unavailable"),
      { ...snapshot, seats: { ...snapshot.seats, dot: state("valid", NOW + 2, NOW + 1) } }]) {
      response = value;
      const reply = await get("one");
      assert.equal(reply.status, 200);
      assert.equal(reply.body.board.seatActivity.seats.dot.grantState, "unverified");
      assert.doesNotMatch(JSON.stringify(reply.body), /foreign|reject extra fields|generation|accountOfficeId/);
    }
    response = snapshot;
    after = { ...good, seat_generation: "5" };
    assert.equal((await get("one")).body.board.seatActivity.seats.dot.grantState, "unverified");
    row = good;
    after = { ...good, session_revoked_at: String(NOW) };
    assert.deepEqual((await get("one")).body, { available: false });
    row = good;
    after = { ...good, expires_at: String(NOW) };
    assert.deepEqual((await get("one")).body, { available: false });
  } finally { await server.close(); }
});
