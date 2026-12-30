import assert from "node:assert/strict";
import test from "node:test";
import { createOfficeAccountFixture } from "../src/office-account-fixture.mjs";

const google = { provider: "google", issuer: "accounts.google.com", sub: "syn-alex", email: "Alex@users.invalid" };
const email = { provider: "email", email: google.email, verified: true };
const otherGoogle = { ...google, sub: "syn-other" };
const otherEmail = { ...email, email: "Other@users.invalid" };
const room = { synthetic: true, officeId: "syn-office", roomId: "syn-room", title: "Synthetic", status: "open", revision: 2 };
const forbidden = { code: "E_FORBIDDEN", status: 403 };
const signedOut = { code: "E_UNAUTHENTICATED", status: 401 };

function fixture(environment = "test", options = {}) {
  const clock = { at: 1000 };
  const origin = "https://link-" + environment + ".invalid";
  const { setup, model } = createOfficeAccountFixture({
    environment, now: () => clock.at, idleMs: 100, maxSessionMs: 300, proofMs: 20,
    linking: { origin, ttlMs: 50 }, enabled: true, ...options,
  });
  setup.seedRoom(room);
  setup.approveWorkspace(room.officeId, room.roomId);
  const result = identity => ({ synthetic: true, environment, ...identity });
  const login = identity => model.signIn(setup.trustIdentity(result(identity)));
  const request = session => ({ origin, csrf: setup.linkCsrf(session.sessionId) });
  const begin = session => model.beginLink(session.sessionId, request(session));
  const issue = (handle, identity) => setup.trustLinkIdentity(handle, result({ purpose: "link", ...identity }));
  const complete = (session, handle, first, second) =>
    model.completeLink(session.sessionId, request(session), handle, first, second);
  const read = session => model.readWorkspace(session.sessionId, room.officeId, room.roomId);
  const grant = session => setup.setMembership(session.accountId, room.officeId, "viewer");
  return { clock, origin, setup, model, result, login, request, begin, issue, complete, read, grant };
}

for (const [existing, incoming] of [[google, email], [email, google]]) {
  test(existing.provider + " can add " + incoming.provider + " and rotate only the initiating session", () => {
    const f = fixture();
    const first = f.login(existing);
    const other = f.login(existing);
    f.grant(first);

    const handle = f.begin(first);
    const existingProof = f.issue(handle, existing);
    const newProof = f.issue(handle, incoming);
    f.clock.at += 10;
    const rotated = f.complete(first, handle, existingProof, newProof);
    assert.equal(rotated.accountId, first.accountId);
    assert.equal(rotated.expiresAt, first.expiresAt);
    assert.notEqual(rotated.sessionId, first.sessionId);
    assert.throws(() => f.read(first), signedOut);

    for (const session of [rotated, other, f.login(existing), f.login(incoming)]) {
      assert.equal(session.accountId, first.accountId);
      assert.deepEqual(f.read(session), room);
    }
    assert.throws(() => f.complete(rotated, handle, existingProof, newProof), forbidden);
  });
}

test("same email does not merge another account, including an existing pending account", () => {
  const f = fixture();
  const existing = f.login(google);
  const pending = f.login(email);
  f.grant(existing);
  assert.notEqual(existing.accountId, pending.accountId);

  const handle = f.begin(existing);
  assert.throws(() => f.complete(existing, handle, f.issue(handle, google), f.issue(handle, email)), forbidden);
  assert.deepEqual(f.read(existing), room);
  assert.throws(() => f.read(pending), forbidden);
  assert.equal(f.login(google).accountId, existing.accountId);
  assert.equal(f.login(email).accountId, pending.accountId);
});

test("requires live session, modeled same-origin CSRF and two transaction-specific link proofs", () => {
  const f = fixture();
  const session = f.login(google);
  const second = f.login(google);
  f.grant(session);
  const request = f.request(session);
  for (const invalid of [{ ...request, origin: "https://other.invalid" }, f.request(second), {}]) {
    assert.throws(() => f.model.beginLink(session.sessionId, invalid), forbidden);
  }

  const a = f.begin(session);
  const b = f.begin(session);
  const first = f.issue(a, google);
  const next = f.issue(a, email);
  const loginProof = f.setup.trustIdentity(f.result(email));
  for (const [device, handle, oldProof, newProof] of [
    [session, {}, first, next], [second, a, first, next], [session, a, first, undefined],
    [session, a, first, {}], [session, a, first, loginProof], [session, b, first, next],
    [session, a, f.issue(a, otherGoogle), next], [session, a, first, f.issue(a, otherGoogle)],
  ]) assert.throws(() => f.complete(device, handle, oldProof, newProof), forbidden);
  assert.throws(() => f.model.completeLink(session.sessionId, f.request(second), a, first, next), forbidden);
  assert.throws(() => f.model.signIn(next), signedOut);
  assert.throws(() => f.setup.trustIdentity(f.result({ ...email, purpose: "link" })), TypeError);
  assert.throws(() => f.issue(a, { ...email, environment: "production" }), TypeError);
  assert.deepEqual(f.read(session), room);
  assert.deepEqual(f.read(f.complete(session, a, first, next)), room);
});

test("exact proof, transaction and session expiry, sign-out and account revocation prevent linking", () => {
  for (const cut of ["proof", "transaction", "session", "sign-out", "revocation"]) {
    const f = fixture("test", cut === "session" ? { idleMs: 10 } : {});
    const session = f.login(google);
    const handle = f.begin(session);
    const request = f.request(session);
    if (cut === "transaction") f.clock.at += 40;
    const first = f.issue(handle, google);
    const next = f.issue(handle, email);
    if (cut === "proof") f.clock.at += 20;
    if (cut === "transaction" || cut === "session") f.clock.at += 10;
    if (cut === "sign-out") f.model.signOut(session.sessionId);
    if (cut === "revocation") f.setup.revokeAccount(session.accountId);
    const error = ["proof", "transaction"].includes(cut) ? forbidden : signedOut;
    assert.throws(() => f.model.completeLink(session.sessionId, request, handle, first, next), error, cut);
    assert.notEqual(f.login(email).accountId, session.accountId);
  }
});

test("link transactions and session proof sources are environment bound and opt-in", () => {
  const f = fixture();
  const foreign = fixture("production");
  const local = f.login(google);
  const remote = foreign.login(google);
  const handle = f.begin(local);
  assert.throws(() => foreign.issue(handle, email), forbidden);
  assert.throws(() => foreign.model.beginLink(local.sessionId, foreign.request(remote)), signedOut);
  assert.throws(() => foreign.complete(remote, handle, f.issue(handle, google), f.issue(handle, email)), forbidden);
  const off = fixture("test", { linking: undefined });
  assert.throws(() => off.begin(off.login(google)), forbidden);
  assert.throws(() => fixture("test", { linking: { origin: "https://link.invalid" } }), TypeError);
});

test("parallel duplicate and competing link transactions cannot double link or mint an orphan", async () => {
  const f = fixture();
  const session = f.login(google);
  const secondDevice = f.login(google);
  const first = f.begin(session);
  const sameDevice = f.begin(session);
  const otherDevice = f.begin(secondDevice);
  const one = [session, first, f.issue(first, google), f.issue(first, email)];
  const two = [session, sameDevice, f.issue(sameDevice, google), f.issue(sameDevice, otherEmail)];
  const three = [secondDevice, otherDevice, f.issue(otherDevice, google), f.issue(otherDevice, email)];
  const results = await Promise.allSettled([one, one, two, three].map(args =>
    Promise.resolve().then(() => f.complete(...args))));
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected", "rejected", "rejected"]);
  assert.deepEqual(results.slice(1).map(result => result.reason.code),
    ["E_UNAUTHENTICATED", "E_UNAUTHENTICATED", "E_FORBIDDEN"]);
  f.grant(session);
  assert.deepEqual(f.read(secondDevice), room);
  assert.deepEqual(f.read(results[0].value), room);
  assert.equal(f.login(email).accountId, session.accountId);
  assert.notEqual(f.login(otherEmail).accountId, session.accountId);
});
