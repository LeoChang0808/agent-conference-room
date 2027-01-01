// The owner-only local claim route and form on the local Account server, over
// real loopback with in-memory Account services and a fake claim service. The
// PostgreSQL steps (bootstrap, single use, expiry, revoke) are in
// office-account-owner-bootstrap-pg.integration.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { bootstrapOwner, consumeOwnerClaim, issueOwnerClaim, revokeOwnerSessions } from "../src/office-account-owner-bootstrap.mjs";
import { checkClaimOut, runOwnerCommand, writeClaimFile } from "../src/office-account-owner-cli.mjs";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { SCOPE, call, seedHttp } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

const CODE = "c".repeat(43), TOKEN = "t".repeat(43), CSRF = "s".repeat(43);
const BOARD = { scope: { environment: "test", accountOfficeId: SCOPE.officeId, officeId: "office-test-a", roomId: "room-test-a" },
  read: async () => ({ available: false }) };
const claimService = (calls, answer = code => code === CODE ? { status: "claimed", token: TOKEN, csrf: CSRF, maxAgeSeconds: 7200 }
  : { status: "unknown" }) => ({ scope: { environment: "test", accountOfficeId: SCOPE.officeId },
  async consume(code) { calls.push(code); return answer(code); } });

async function world(options) {
  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => NOW, enabled: true };
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE, uiPreview: true,
    reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }), ...options });
  return { server, origin: await server.start() };
}
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const post = (origin, body, headers = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const all = { origin, ...FETCH, "x-account-claim": "1", "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers };
  return call(origin, "/auth/local-claim", { method: "POST", body: text,
    headers: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) });
};

test("the claim route turns the one owner-held code into a session cookie and nothing else", async () => {
  const calls = [];
  const { server, origin } = await world({ testSeatBoard: BOARD, ownerClaim: claimService(calls) });
  try {
    const ok = await post(origin, { code: CODE });
    assert.equal(ok.status, 204);
    assert.equal(ok.cookies.length, 2);
    assert.match(ok.cookies[0], new RegExp(`^__Host-office-account-test=${TOKEN}; Path=/; Max-Age=7200; Secure; HttpOnly; SameSite=Lax$`));
    assert.match(ok.cookies[1], new RegExp(`^__Host-office-csrf-test=${CSRF}; Path=/; Max-Age=7200; Secure; SameSite=Lax$`));
    assert.equal(ok.text, "");
    const wrong = await post(origin, { code: "d".repeat(43) });
    assert.deepEqual([wrong.status, wrong.body, wrong.cookies], [401, { available: false }, []]);
    assert.deepEqual(calls, [CODE, "d".repeat(43)]);
    // Refused before the service: no Origin, cross-site or navigation metadata, no marker header,
    // a form post, a query, another method or a malformed body.
    for (const [status, response] of [
      [403, await post(origin, { code: CODE }, { origin: undefined })],
      [403, await post(origin, { code: CODE }, { "sec-fetch-site": "cross-site" })],
      [403, await post(origin, { code: CODE }, { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })],
      [403, await post(origin, { code: CODE }, { "x-account-claim": undefined })],
      [403, await post(origin, { code: CODE }, { "x-account-claim": "true" })],
      [403, await post(origin, { code: CODE }, { origin: "https://other.invalid" })],
      [400, await post(origin, "code=" + CODE, { "content-type": "application/x-www-form-urlencoded" })],
      [400, await post(origin, { code: CODE, extra: "x" })],
      [400, await post(origin, { code: 1 })],
      [400, await post(origin, "{" + " ".repeat(600) + "}")],
      [405, await call(origin, "/auth/local-claim", { headers: { origin, ...FETCH } })],
      [404, await call(origin, "/auth/local-claim?code=" + CODE, { method: "POST", headers: { origin, ...FETCH, "x-account-claim": "1" } })],
    ]) assert.equal(response.status, status);
    assert.equal(calls.length, 2, "No refused request reached the claim service");
    const page = await call(origin, "/account", { headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    assert.match(page.text, /<form id="claim-form" hidden>/);
    assert.match(page.text, /<input id="claim-code" type="password" autocomplete="off"/);
    assert.doesNotMatch(page.text, /\/auth\/google|\/auth\/email|synthetic-login-entry/);
  } finally { await server.close(); }
});

test("a failing or slow claim service sets nothing, and the route exists only beside the board", async () => {
  const failing = await world({ testSeatBoard: BOARD, ownerClaim: claimService([], () => { throw new Error("down"); }) });
  try {
    const result = await post(failing.origin, { code: CODE });
    assert.deepEqual([result.status, result.cookies], [503, []]);
  } finally { await failing.server.close(); }
  const slow = await world({ testSeatBoard: BOARD, requestTimeoutMs: 50, ownerClaim: claimService([], () => new Promise(() => {})) });
  try {
    const result = await post(slow.origin, { code: CODE });
    assert.deepEqual([result.status, result.cookies], [503, []]);
  } finally { await slow.server.close(); }
  // A claimed answer with a bad token or lifetime is refused as unknown.
  for (const answer of [{ status: "claimed", token: "x", csrf: CSRF, maxAgeSeconds: 7200 },
    { status: "claimed", token: TOKEN, csrf: CSRF, maxAgeSeconds: 86400 }]) {
    const odd = await world({ testSeatBoard: BOARD, ownerClaim: claimService([], () => answer) });
    try { assert.deepEqual((await post(odd.origin, { code: CODE })).cookies, []); } finally { await odd.server.close(); }
  }
  const off = await world({ testSeatBoard: BOARD });
  try {
    assert.equal((await post(off.origin, { code: CODE })).status, 404);
    const page = await call(off.origin, "/account", { headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    assert.doesNotMatch(page.text, /claim-form/);
  } finally { await off.server.close(); }
  const services = { reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} } };
  for (const options of [{ ownerClaim: claimService([]) },
    { testSeatBoard: BOARD, ownerClaim: { ...claimService([]), scope: { environment: "test", accountOfficeId: "office-b" } } },
    { testSeatBoard: BOARD, ownerClaim: { scope: claimService([]).scope } }]) {
    assert.throws(() => createPortableAccountServer({ enabled: true, scope: SCOPE, ...services, ...options }), /local claim/);
  }
});

test("the owner steps and the operator surface refuse bad input before touching the database", async () => {
  const pool = { connect() { throw new Error("no database may be opened"); } };
  const now = () => NOW;
  for (const call of [
    () => bootstrapOwner({ pool, environment: "production", accountOfficeId: "office-acct-a", accountRoomId: "room-acct-a", title: "T" }),
    () => bootstrapOwner({ pool, environment: "test", accountOfficeId: "office-test-a", accountRoomId: "room-acct-a", title: "T" }),
    () => bootstrapOwner({ pool, environment: "test", accountOfficeId: "office-acct-a", accountRoomId: "room-acct-a", title: "" }),
    () => bootstrapOwner({ pool, environment: "test", accountOfficeId: "office-acct-a", accountRoomId: "room-acct-a", title: "a\nb" }),
    () => issueOwnerClaim({ pool, environment: "test", accountOfficeId: "office-acct-a", hours: 0, now }),
    () => issueOwnerClaim({ pool, environment: "test", accountOfficeId: "office-acct-a", hours: 9, now }),
    () => issueOwnerClaim({ pool, environment: "test", accountOfficeId: "office-acct-a", hours: 1.5, now }),
    () => revokeOwnerSessions({ pool, environment: "test", accountOfficeId: "office-syn-a", now }),
  ]) await assert.rejects(call(), TypeError);
  assert.deepEqual(await consumeOwnerClaim({ pool, environment: "test", accountOfficeId: "office-acct-a", code: "short", now }),
    { status: "unknown" }, "A malformed code never reaches the database");
  const err = [];
  for (const args of [[], ["claim", "issue", "9", "--account-office", "office-acct-a", "--out", "/x"], ["claim", "issue", "2"],
    ["claim", "issue", "2", "--account-office", "office-acct-a"],
    ["bootstrap", "--account-office", "office-acct-a"], ["session", "revoke"], ["login"]]) {
    assert.equal(await runOwnerCommand(args, { pool, stdout: { write() {} }, stderr: { write: text => err.push(text) } }), 2, JSON.stringify(args));
  }
  assert.ok(err.every(line => line.startsWith("usage:")));
});

test("the claim file is new, 0600, in an owner-only directory, never through a link", () => {
  const root = mkdtempSync(join(tmpdir(), "owner-claim-"));
  const dir = join(root, "out");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "owner.code");
  assert.equal(checkClaimOut(file), file);
  writeClaimFile(file, "c".repeat(43));
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, "utf8"), "c".repeat(43) + "\n");
  const code = path => { try { checkClaimOut(path); return "ok"; } catch (error) { return error.code; } };
  assert.equal(code(file), "E_OUT_EXISTS");
  assert.throws(() => writeClaimFile(file, "d".repeat(43)), { code: "E_OUT_EXISTS" });
  assert.equal(readFileSync(file, "utf8"), "c".repeat(43) + "\n", "Never overwritten");
  symlinkSync(join(root, "elsewhere"), join(dir, "link.code"));
  assert.equal(code(join(dir, "link.code")), "E_OUT_EXISTS", "A dangling link counts as taken");
  for (const path of ["relative.code", dir + "/a/../b.code", dir + "/", join(root, "missing", "x.code")]) assert.equal(code(path), "E_OUT_UNSAFE", path);
  const open = join(root, "open");
  mkdirSync(open, { mode: 0o700 });
  chmodSync(open, 0o750);
  assert.equal(code(join(open, "x.code")), "E_OUT_UNSAFE", "A directory readable by the group is refused");
  symlinkSync(dir, join(root, "dirlink"));
  assert.equal(code(join(root, "dirlink", "y.code")), "E_OUT_UNSAFE", "A linked directory is refused");
});
