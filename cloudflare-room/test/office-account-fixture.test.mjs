import assert from "node:assert/strict";
import test from "node:test";
import { createOfficeAccountFixture } from "../src/office-account-fixture.mjs";

const google = {
  provider: "google", issuer: "accounts.google.com", sub: "syn-alex",
  email: "Alex@users.invalid", emailVerified: true,
};
const email = { provider: "email", email: google.email, verified: true };
const room = {
  synthetic: true, officeId: "syn-office", roomId: "syn-room", title: "Synthetic room",
  status: "open", revision: 4,
};
const unapproved = { ...room, roomId: "syn-unapproved-room" };
const other = { ...room, officeId: "syn-other-office", title: "Other synthetic room" };
const denies = (run, code, status) => assert.throws(run, { code, status });

function fixture(options = {}) {
  const clock = { at: 1000 };
  const { environment = "test" } = options;
  const { setup, model } = createOfficeAccountFixture({
    environment, now: () => clock.at, idleMs: 100, maxSessionMs: 300, proofMs: 25,
    enabled: true, ...options,
  });
  setup.seedRoom({ ...room, operatorSecret: "synthetic-private-field", privateNotes: ["hidden"] });
  setup.seedRoom(other);
  setup.seedRoom(unapproved);
  setup.approveWorkspace(room.officeId, room.roomId);
  const trust = identity => setup.trustIdentity({ synthetic: true, environment, ...identity });
  return {
    setup, model, clock, trust,
    login: (identity = google, replace) => model.signIn(trust(identity), replace),
    read: (sessionId, target = room) => model.readWorkspace(sessionId, target.officeId, target.roomId),
  };
}

test("disabled by default and requires explicit environment, time and limits", () => {
  assert.throws(() => createOfficeAccountFixture(), TypeError);
  assert.throws(() => fixture({ environment: "Test" }), TypeError);
  assert.throws(() => fixture({ idleMs: 301 }), TypeError);
  for (const proofMs of [undefined, 0, NaN]) assert.throws(() => fixture({ proofMs }), TypeError);
  const { setup, model } = createOfficeAccountFixture({
    environment: "test", now: () => 1000, idleMs: 100, maxSessionMs: 300, proofMs: 25,
  });
  const proof = setup.trustIdentity({ ...google, environment: "test", synthetic: true });
  denies(() => model.signIn(proof), "E_FEATURE_DISABLED", 403);
  denies(() => model.readWorkspace("unused", room.officeId, room.roomId), "E_FEATURE_DISABLED", 403);
  denies(() => model.signOut("unused"), "E_FEATURE_DISABLED", 403);
});

test("only opaque one-use proof from the configured synthetic source can sign in", () => {
  const { setup, model, trust } = fixture();
  for (const claims of [google, email, null, fixture().trust(google)]) {
    denies(() => model.signIn(claims), "E_UNAUTHENTICATED", 401);
  }
  for (const identity of [
    { ...google, issuer: "https://accounts.invalid" }, { ...google, sub: "" },
    { ...email, verified: false }, { ...email, email: "example@example.com" },
    { ...google, synthetic: false }, { ...google, environment: "production" },
  ]) assert.throws(() => trust(identity), TypeError);

  assert.throws(() => setup.trustIdentity(google), TypeError);
  const proof = trust(google);
  denies(() => model.signIn(JSON.parse(JSON.stringify(proof))), "E_UNAUTHENTICATED", 401);
  assert.ok(model.signIn(proof).accountId);
  denies(() => model.signIn(proof), "E_UNAUTHENTICATED", 401);
});

test("issuer alias resolves the same Google subject while verified email remains independent", () => {
  const { login, setup, read } = fixture();
  const a = login();
  assert.equal(login({ ...google, issuer: "https://accounts.google.com", email: "Other@users.invalid" }).accountId, a.accountId);
  assert.notEqual(login({ ...google, sub: "syn-other" }).accountId, a.accountId);
  const b = login(email);
  assert.notEqual(a.accountId, b.accountId);
  assert.equal(login({ ...email, email: " Alex@USERS.INVALID " }).accountId, b.accountId);
  assert.notEqual(login({ ...email, email: "alex@users.invalid" }).accountId, b.accountId);
  setup.setMembership(a.accountId, room.officeId, "viewer");
  assert.deepEqual(read(a.sessionId), room);
  denies(() => read(b.sessionId), "E_FORBIDDEN", 403);
});

test("two independent device sessions view the same allowlisted room revision", () => {
  const { login, setup, read, model } = fixture();
  const firstDevice = login();
  denies(() => read(firstDevice.sessionId), "E_FORBIDDEN", 403);
  setup.setMembership(firstDevice.accountId, room.officeId, "viewer");
  const secondDevice = login();
  assert.equal(secondDevice.accountId, firstDevice.accountId);
  assert.notEqual(secondDevice.sessionId, firstDevice.sessionId);
  const firstView = read(firstDevice.sessionId);
  assert.deepEqual(firstView, room);
  firstView.title = "Forged title";
  assert.deepEqual(read(secondDevice.sessionId), room);
  for (const device of [firstDevice, secondDevice]) {
    denies(() => read(device.sessionId, unapproved), "E_FORBIDDEN", 403);
  }
  setup.seedRoom({ ...room, revision: 5 });
  for (const device of [firstDevice, secondDevice]) assert.equal(read(device.sessionId).revision, 5);
  model.signOut(firstDevice.sessionId);
  denies(() => read(firstDevice.sessionId), "E_UNAUTHENTICATED", 401);
  assert.equal(read(secondDevice.sessionId).revision, 5);
});

test("each office role is read-only and guessing rooms or forging role cannot authorize access", () => {
  const { login, setup, read, model } = fixture();
  const { accountId, sessionId } = login();
  const outsider = login(email);
  denies(() => model.readWorkspace(outsider.sessionId, room.officeId, room.roomId, { role: "owner" }), "E_FORBIDDEN", 403);
  denies(() => read({ sessionId, accountId, role: "owner" }), "E_UNAUTHENTICATED", 401);
  assert.throws(() => setup.setMembership(accountId, room.officeId, "operator"), TypeError);
  for (const role of ["owner", "member", "viewer"]) {
    setup.setMembership(accountId, room.officeId, role);
    assert.deepEqual(read(sessionId), room);
    denies(() => read(sessionId, unapproved), "E_FORBIDDEN", 403);
    denies(() => model.readWorkspace(sessionId, other.officeId, room.roomId, { role: "owner" }), "E_FORBIDDEN", 403);
    denies(() => read(sessionId, { ...room, roomId: "syn-missing" }), "E_FORBIDDEN", 403);
  }
  assert.deepEqual(Object.keys(model).sort(), ["beginLink", "completeLink", "readWorkspace", "signIn", "signOut"]);
  setup.setMembership(accountId, room.officeId, null);
  denies(() => read(sessionId), "E_FORBIDDEN", 403);
});

test("rotation requires a fresh same-account proof and invalidates only its old session", () => {
  const { login, setup, read, clock } = fixture();
  const first = login();
  const second = login();
  setup.setMembership(first.accountId, room.officeId, "member");
  denies(() => login(email, first.sessionId), "E_UNAUTHENTICATED", 401);
  denies(() => login(google, "session-syn-test-fixated"), "E_UNAUTHENTICATED", 401);
  clock.at += 50;
  const rotated = login(google, first.sessionId);
  assert.notEqual(rotated.sessionId, first.sessionId);
  assert.equal(rotated.accountId, first.accountId);
  assert.equal(rotated.expiresAt, first.expiresAt);
  denies(() => read(first.sessionId), "E_UNAUTHENTICATED", 401);
  assert.deepEqual(read(second.sessionId), room);
  assert.deepEqual(read(rotated.sessionId), room);
});

test("idle and absolute expiry reject at their exact boundary", () => {
  const { login, setup, clock, read } = fixture();
  const active = login();
  const idle = login();
  setup.setMembership(active.accountId, room.officeId, "viewer");
  clock.at = 1099;
  assert.deepEqual(read(active.sessionId), room);
  clock.at = 1100;
  denies(() => read(idle.sessionId), "E_UNAUTHENTICATED", 401);
  for (const at of [1198, 1297, 1299]) {
    clock.at = at;
    assert.deepEqual(read(active.sessionId), room);
  }
  clock.at = 1300;
  denies(() => read(active.sessionId), "E_UNAUTHENTICATED", 401);
  clock.at = 1299;
  denies(() => read(active.sessionId), "E_UNAVAILABLE", 503);
});

test("broken clock rejects without consuming proof and account revocation covers all devices", () => {
  let at = 1000;
  const { login, setup, read, model, trust } = fixture({ now: () => {
    if (at === null) throw new Error("private clock failure");
    return at;
  } });
  const proof = trust(google);
  at = null;
  denies(() => model.signIn(proof), "E_UNAVAILABLE", 503);
  at = NaN;
  denies(() => model.signIn(proof), "E_UNAVAILABLE", 503);
  at = 1000;
  const a = model.signIn(proof);
  const b = login();
  setup.setMembership(a.accountId, room.officeId, "owner");
  setup.revokeAccount(a.accountId);
  for (const device of [a, b]) denies(() => read(device.sessionId), "E_UNAUTHENTICATED", 401);
  denies(() => login(), "E_UNAUTHENTICATED", 401);
});

test("test and production labels isolate proofs, identities, membership and sessions", () => {
  const testEnv = fixture();
  const prodLabel = fixture({ environment: "production" });
  const a = testEnv.login();
  const b = prodLabel.login();
  assert.notEqual(a.accountId, b.accountId);
  testEnv.setup.setMembership(a.accountId, room.officeId, "viewer");
  assert.throws(() => prodLabel.setup.setMembership(a.accountId, room.officeId, "viewer"), TypeError);
  denies(() => prodLabel.model.signIn(testEnv.trust(google)), "E_UNAUTHENTICATED", 401);
  denies(() => prodLabel.read(a.sessionId), "E_UNAUTHENTICATED", 401);
  denies(() => testEnv.read(b.sessionId), "E_UNAUTHENTICATED", 401);
  denies(() => prodLabel.read(b.sessionId), "E_FORBIDDEN", 403);
  assert.deepEqual(testEnv.read(a.sessionId), room);
});

test("synthetic proof expires at the exact boundary without affecting another proof", () => {
  const { clock, trust, model } = fixture();
  const stale = trust(google);
  clock.at = 1001;
  const fresh = trust(google);
  clock.at = 1025;
  denies(() => model.signIn(stale), "E_UNAUTHENTICATED", 401);
  clock.at = 1024;
  denies(() => trust(google), "E_UNAVAILABLE", 503);
  denies(() => model.signIn(fresh), "E_UNAVAILABLE", 503);
  clock.at = 1025;
  assert.ok(model.signIn(fresh).sessionId);
});
