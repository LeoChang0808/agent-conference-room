// Owner board source labels: every seat and the task board say in words whether what they show is
// real-seat records, simulated (synthetic) data or unknown. No seat is ever shown as really connected,
// because no read carries live presence. Fake DOM in a vm, fictional data only, no network.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { summarizeOwnerSeatActivity } from "../src/office-account-task-board.mjs";

const AGENTS = ["GPT", "Claude", "Grok"];
const REAL_BOARD = { namespace: "test-seat", tasks: [{ taskId: "task-a", title: "Fictional task", assignee: "claude", state: "acknowledged",
  attempt: 1, dependsOn: [], acceptance: [], lastEventAt: "2030-01-01T00:00:00.000Z" }], events: [], truncated: { tasks: false, events: false } };
const SYNTHETIC = { available: true, checkedAt: "2030-01-01T00:00:00.000Z", instance: "fixture",
  meeting: { open: true, phase: "proposal", counts: { proposal: 1, review: 0, revision: 0 }, seats: { dot: "approved" } },
  task: null, quota: [], board: { available: true, tasks: [], events: [] } };

async function page({ testSeat, answer }) {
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
  let reply = answer, expiry, onVisibility;
  const urls = [];
  runInNewContext(script, {
    document: { getElementById: get, body: { dataset: testSeat ? { boardSource: "test-seat" } : {} }, documentElement: {}, visibilityState: "visible",
      addEventListener(type, callback) { if (type === "visibilitychange") onVisibility = callback; },
      querySelector: () => null, querySelectorAll: selector => selector === "[data-locale]" ? locales : [],
      createElement: () => node(), createElementNS: () => node() },
    window: { addEventListener() {} }, AbortSignal, setTimeout: callback => { expiry = callback; return 0; }, clearTimeout() {},
    fetch: async url => {
      urls.push(url);
      const captured = await reply;
      return { ok: captured !== null, json: async () => captured };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const sources = () => ({ chip: get("meeting-source").dataset.source, board: get("board-source").getAttribute("data-source"),
    seats: AGENTS.map(agent => get("conn-" + agent).getAttribute("data-source")) });
  return { get, locales, sources, urls, visible: () => onVisibility(), expire: () => expiry(), answer: value => { reply = value; }, refresh: () => get("refresh").click() };
}

test("synthetic page: a current read is simulated everywhere, never real; expiry makes it unknown", async () => {
  const view = await page({ testSeat: false, answer: SYNTHETIC });
  assert.deepEqual(view.sources(), { chip: "synthetic", board: "simulated", seats: ["simulated", "simulated", "simulated"] });
  assert.equal(view.get("conn-GPT").textContent, "Agent 連線：模擬（合成會議，不是真實連線）");
  assert.equal(view.get("board-source").textContent, "資料來源：模擬（合成資料）");
  assert.equal(view.get("state-GPT").textContent, "已核准席位（非即時在線證明）", "authorization stays separate from connection");
  view.locales[0].click();
  assert.equal(view.get("conn-Claude").textContent, "Agent connection: simulated (synthetic meeting, not a real connection)");
  assert.equal(view.get("board-source").textContent, "Source: simulated (synthetic data)");
  view.expire();
  assert.deepEqual(view.sources(), { chip: "unavailable", board: "unknown", seats: ["unknown", "unknown", "unknown"] });
  assert.equal(view.get("board-source").textContent, "Source: unknown (no valid read right now)");
});

test("synthetic page: a failed or denied read is unknown, not simulated", async () => {
  for (const answer of [null, { available: false }]) {
    const view = await page({ testSeat: false, answer });
    assert.deepEqual(view.sources(), { chip: "unavailable", board: "unknown", seats: ["unknown", "unknown", "unknown"] }, JSON.stringify(answer));
  }
});

test("real-seat page: board records are real, seat connections stay unknown, nothing is simulated", async () => {
  const view = await page({ testSeat: true, answer: { available: true, board: REAL_BOARD, checkedAt: "2030-01-01T00:00:00.000Z" } });
  assert.deepEqual(view.sources(), { chip: "unavailable", board: "real", seats: ["unknown", "unknown", "unknown"] });
  assert.equal(view.get("board-source").textContent, "資料來源：真實座席紀錄（只讀，非在線證明）");
  for (const agent of AGENTS) assert.doesNotMatch(view.get("conn-" + agent).textContent, /模擬|真實/);
  view.answer(null);
  await view.refresh();
  assert.deepEqual(view.sources(), { chip: "unavailable", board: "unknown", seats: ["unknown", "unknown", "unknown"] });
  view.answer({ available: true, board: { ...REAL_BOARD, namespace: "synthetic" }, checkedAt: "2030-01-01T00:00:00.000Z" });
  await view.refresh();
  assert.equal(view.sources().board, "unknown", "a board from another namespace is never called real");
});

test("page markup starts every source as unknown until a read settles", async () => {
  const html = await readFile(new URL("../src/portable-office-preview/index.html", import.meta.url), "utf8");
  for (const agent of AGENTS) {
    assert.match(html, new RegExp(`id="state-${agent}">未知</div><div class="seat-conn" id="conn-${agent}" data-source="unknown">`));
  }
  assert.match(html, /<span id="board-source" class="source-pill" data-source="unknown">/);
  assert.doesNotMatch(html, /data-source="real"[^\]]/, "no element starts as real");
});

test("owner activity shows committed task state without inventing grant, presence or native successes", async () => {
  const actor = { kind: "agent", seat: "claude" };
  const result = (state, type) => {
    const tasks = [{ ...REAL_BOARD.tasks[0], state }];
    const events = [{ type, actor, taskId: "task-a", attempt: 1, seq: 1, payload: {}, committedAt: "2030-01-01T00:00:00.000Z" }];
    const seatActivity = summarizeOwnerSeatActivity({ tasks, events }, Date.parse("2030-01-01T01:00:00.000Z"));
    return { available: true, checkedAt: "2030-01-01T01:00:00.000Z", board: { ...REAL_BOARD, tasks, events, seatActivity } };
  };
  const view = await page({ testSeat: true, answer: result("acknowledged", "task.acknowledged") });
  const text = () => view.get("seat-records-Claude").children.map(node => node.textContent).join(" ");
  assert.match(text(), /未.*驗證紀錄|無可驗證紀錄/);
  assert.match(text(), /已確認 × 1/);
  assert.match(text(), /確認接單.*2030/);
  assert.equal(view.get("state-Claude").textContent, "席位授權：未驗證");
  assert.deepEqual(view.sources().seats, ["unknown", "unknown", "unknown"]);
  view.answer(result("closed", "task.closed"));
  view.visible();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(view.urls, ["/test-seat/board", "/test-seat/board"]);
  assert.match(text(), /結案 × 1/);
  view.answer(null);
  await view.refresh();
  assert.match(text(), /任務紀錄：未取得來源/);
  assert.doesNotMatch(text(), /結案/);
  let finishOld;
  view.answer(new Promise(resolve => { finishOld = resolve; }));
  const old = view.refresh();
  view.answer(null);
  view.visible();
  await new Promise(resolve => setImmediate(resolve));
  finishOld(result("closed", "task.closed"));
  await old;
  assert.match(text(), /任務紀錄：未取得來源/);
  assert.doesNotMatch(text(), /結案/);
  assert.equal(view.get("state-Claude").textContent, "席位授權：未驗證");
});

test("verified grant history stays separate from native success and presence", async () => {
  const checkedAt = "2030-01-01T01:00:00.000Z";
  const events = [];
  const activity = { grantState: "revoked", grantCheckedAt: checkedAt, lastNativeSuccessAt: "2030-01-01T00:00:00.000Z" };
  const seatActivity = summarizeOwnerSeatActivity({ tasks: REAL_BOARD.tasks, events }, Date.parse(checkedAt), { claude: activity });
  const view = await page({ testSeat: true, answer: { available: true, checkedAt, board: { ...REAL_BOARD, events, seatActivity } } });
  const text = () => view.get("seat-records-Claude").children.map(node => node.textContent).join(" ");
  assert.match(view.get("state-Claude").textContent, /席位授權：已撤銷.*2030/);
  assert.match(text(), /最近成功的原生 MCP 操作：.*2030.*歷史紀錄/);
  assert.deepEqual(view.sources().seats, ["unknown", "unknown", "unknown"]);
  assert.match(view.get("state-Grok").textContent, /席位授權：未驗證/);
  view.answer(null);
  await view.refresh();
  assert.match(view.get("state-Claude").textContent, /未驗證/);
  assert.doesNotMatch(text(), /2030/);
});
