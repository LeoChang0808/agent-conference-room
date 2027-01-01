// The real-seat Test owner board route on the local Account server, over real
// loopback with the Account services on in-memory tables and a fake board reader.
import assert from "node:assert/strict";
import test from "node:test";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, SCOPE, call, seedHttp, tokenHash, unintended } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

const BOARD = { environment: "test", namespace: "test-seat", tasks: [{ taskId: "t1", state: "reported" }],
  events: [{ seq: 1, type: "task.created" }], truncated: { tasks: false, events: false } };

async function world(board, options = {}) {
  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => NOW, enabled: true };
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE,
    reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }),
    ...(board === undefined ? {} : { testSeatBoard: board }), ...options });
  return { server, origin: await server.start() };
}
const reader = read => ({ scope: { environment: "test", accountOfficeId: SCOPE.officeId, officeId: "office-test-a", roomId: "room-test-a" }, read });
const board = (origin, as, headers = FETCH, extra = {}) => call(origin, "/test-seat/board", { as, headers, ...extra });

test("the route exists only with its reader, for this server's Account office", async () => {
  const off = await world();
  try {
    assert.equal((await board(off.origin, "one")).status, 404);
  } finally { await off.server.close(); }
  for (const scope of [{ environment: "test", accountOfficeId: "office-b" }, { environment: "production", accountOfficeId: SCOPE.officeId },
    undefined]) {
    assert.throws(() => createPortableAccountServer({ enabled: true, scope: SCOPE, reader: { readSession() {} },
      refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} }, testSeatBoard: { scope, read: async () => ({}) } }), TypeError);
  }
});

test("an owner gets only the named board fields; everything else is the same opaque 401", async () => {
  const seen = [];
  const answers = new Map([[tokenHash("one"), { available: true, board: { ...BOARD, role: "owner", grantRef: "grant-seat-x",
    synthetic: true, digest: "f".repeat(64) }, extra: "leak" }], [tokenHash("two"), { available: false }],
    [tokenHash("other"), { available: true, board: { ...BOARD, namespace: "synthetic" } }]]);
  const w = await world(reader(async hash => { seen.push(hash); return answers.get(hash) ?? { available: false }; }));
  try {
    const ok = await board(w.origin, "one");
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(ok.body).sort(), ["available", "board", "checkedAt"]);
    assert.deepEqual(ok.body.board, BOARD);
    assert.doesNotMatch(ok.text, /owner|grant|digest|synthetic|leak|f{64}/);
    assert.equal(ok.headers["cache-control"], "no-store");
    for (const as of ["two", "other", null]) assert.deepEqual([(await board(w.origin, as)).status, (await board(w.origin, as)).body],
      [401, { available: false }], String(as));
    // The reader sees only the session digest, never the cookie.
    assert.ok(seen.every(hash => /^[0-9a-f]{64}$/.test(hash)));
    // Only an intended same-origin fetch, only GET, no body.
    for (const headers of unintended(w.origin)) assert.equal((await board(w.origin, "one", headers)).status, 403, JSON.stringify(headers));
    assert.equal((await board(w.origin, "one", FETCH, { method: "POST" })).status, 405);
    assert.equal((await board(w.origin, "one", { ...FETCH, "content-length": "2" }, { body: "{}" })).status, 400);
  } finally { await w.server.close(); }
});

test("a reader that fails or hangs past the deadline is 503, never a board", async () => {
  const failing = await world(reader(async () => { throw new Error("storage down"); }));
  try {
    const answer = await board(failing.origin, "one");
    assert.deepEqual([answer.status, answer.body], [503, { available: false }]);
  } finally { await failing.server.close(); }
  const { server, origin } = await world(reader(() => new Promise(() => {})), { requestTimeoutMs: 50 });
  try {
    const answer = await board(origin, "one");
    assert.deepEqual([answer.status, answer.body], [503, { available: false }]);
  } finally { await server.close(); }
});
