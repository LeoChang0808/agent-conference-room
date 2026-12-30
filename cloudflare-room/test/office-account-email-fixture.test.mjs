import assert from "node:assert/strict";
import test from "node:test";
import { createOfficeAccountFixture } from "../src/office-account-fixture.mjs";
import { createOfficeAccountEmailFixture } from "../src/office-account-email-fixture.mjs";

const email = "Alex+fixture@users.invalid";
const accepted = { status: 202, message: "If eligible, a code will be sent." };
const denied = { status: 401, message: "Email verification failed." };
const success = { status: 200, redirectTo: "/workspace" };
const invalidSession = { code: "E_UNAUTHENTICATED", status: 401 };

function fixture({ environment = "test", delivery, beforeSignOut, ...options } = {}) {
  const clock = { at: 1000 };
  const origin = "https://email-" + environment + ".invalid";
  const inbox = [];
  const minted = [];
  const account = createOfficeAccountFixture({
    environment, now: () => clock.at, idleMs: 100, maxSessionMs: 500, proofMs: 20, enabled: true,
  });
  const { setup, model } = createOfficeAccountEmailFixture({
    environment, origin, now: () => clock.at, ttlMs: 30, windowMs: 200,
    challengeAttempts: 3,
    sendLimits: { email: 9, source: 25, environment: 40 },
    attemptLimits: { email: 9, source: 25, environment: 40 },
    account: { setup: account.setup, model: {
      signIn(proof) {
        const session = account.model.signIn(proof);
        minted.push(session);
        return session;
      },
      signOut(sessionId) {
        beforeSignOut?.(sessionId);
        account.model.signOut(sessionId);
      },
    } },
    async deliver(message) {
      inbox.push(message);
      return delivery ? delivery(message) : true;
    },
    enabled: true, ...options,
  });
  const browser = setup.createBrowser("syn-source");
  const request = (device, extra) => ({ origin, csrf: device.csrf, email, purpose: "login", ...extra });
  const start = (device = browser, extra) => model.start(device.browser, request(device, extra));
  const verify = (code, device = browser, extra) => model.verify(device.browser, { ...request(device, extra), code });
  const session = (device = browser) => setup.sessionFor(device.browser);
  return { clock, inbox, minted, account, browser, start, verify, session, setup };
}

const different = code => (code[0] === "0" ? "1" : "0") + code.slice(1);

test("default off and invalid origin, CSRF, purpose and address do not deliver", async () => {
  const off = fixture({ enabled: undefined });
  assert.deepEqual(await off.start(), accepted);
  assert.deepEqual(off.verify("12345678"), denied);
  assert.equal(off.inbox.length, 0);

  const f = fixture();
  const other = f.setup.createBrowser("syn-other");
  for (const extra of [
    { origin: "https://wrong.invalid" }, { csrf: other.csrf }, { purpose: "link" },
    { email: "alex@example.com" },
  ]) assert.deepEqual(await f.start(undefined, extra), accepted);
  assert.equal(f.inbox.length, 0);
});

test("verification normalizes domain and trim only, and identities do not merge", async () => {
  const f = fixture();
  const google = f.account.model.signIn(f.account.setup.trustIdentity({
    environment: "test", synthetic: true, provider: "google", issuer: "accounts.google.com",
    sub: "syn-alex", email,
  }));
  assert.deepEqual(await f.start(undefined, { email: " Alex+fixture@USERS.INVALID " }), accepted);
  const [mail] = f.inbox;
  assert.equal(mail.email, email);
  assert.match(mail.code, /^[0-9]{8}$/);
  assert.deepEqual(f.verify(mail.code, undefined, { email: email.toLowerCase() }), denied);
  assert.deepEqual(f.verify(mail.code, undefined, { email: " Alex+fixture@USERS.INVALID " }), success);
  assert.notEqual(f.session().accountId, google.accountId);
  const other = f.setup.createBrowser("syn-device-two");
  await f.start(other);
  assert.deepEqual(f.verify(f.inbox.at(-1).code, other), success);
  assert.equal(f.session(other).accountId, f.session().accountId);
  assert.notEqual(f.session(other).sessionId, f.session().sessionId);
});

test("wrong browser, CSRF, purpose and environment cannot use another challenge", async () => {
  const f = fixture();
  const foreign = fixture({ environment: "production" });
  const other = f.setup.createBrowser("syn-other");
  await f.start();
  const { code } = f.inbox[0];
  for (const response of [
    f.verify(code, other), f.verify(code, undefined, { purpose: "link" }),
    f.verify(code, undefined, { origin: "https://foreign.invalid" }), f.verify(code, undefined, { csrf: other.csrf }),
    foreign.verify(code), foreign.verify(code, f.browser),
  ]) assert.deepEqual(response, denied);
  assert.equal(f.minted.length, 0);
  assert.deepEqual(f.verify(code), success);
});

test("wrong codes exhaust challenge attempts, resend invalidates old code and total attempts persist", async () => {
  const f = fixture({ challengeAttempts: 2, attemptLimits: { email: 4, source: 20, environment: 30 } });
  await f.start();
  const old = f.inbox[0].code;
  await f.start();
  const next = f.inbox[1].code;
  assert.notEqual(next, old);
  assert.deepEqual(f.verify(old), denied);
  assert.deepEqual(f.verify(different(next)), denied);
  assert.deepEqual(f.verify(next), denied);
  await f.start();
  assert.deepEqual(f.verify(different(f.inbox[2].code)), denied);
  assert.deepEqual(f.verify(f.inbox[2].code), denied);
  assert.equal(f.minted.length, 0);
  f.clock.at = 1200;
  await f.start();
  assert.deepEqual(f.verify(f.inbox[3].code), success);
});

test("exact expiry, clock rollback, and concurrent replay fail closed", async () => {
  const f = fixture();
  await f.start();
  const old = f.inbox[0].code;
  f.clock.at = 999;
  assert.deepEqual(f.verify(old), denied);
  f.clock.at = 1030;
  assert.deepEqual(f.verify(old), denied);
  assert.equal(f.minted.length, 0);
  await f.start();
  const fresh = f.inbox.at(-1).code;
  const results = await Promise.all([1, 2].map(() => Promise.resolve().then(() => f.verify(fresh))));
  assert.deepEqual(results, [success, denied]);
  assert.equal(f.minted.length, 1);
});

test("send limits are shared per normalized email, trusted source and environment with blind replies", async () => {
  const f = fixture({ sendLimits: { email: 1, source: 2, environment: 3 } });
  const second = f.setup.createBrowser("syn-other");
  const third = f.setup.createBrowser("syn-third");
  assert.deepEqual(await f.start(), accepted);
  assert.deepEqual(f.verify(f.inbox[0].code), success);
  assert.deepEqual(await f.start(second, { email: " " + email.replace("users.invalid", "USERS.INVALID") }), accepted);
  assert.equal(f.inbox.length, 1);
  f.account.model.signIn(f.account.setup.trustIdentity({
    environment: "test", synthetic: true, provider: "email",
    email: "Pending@users.invalid", verified: true,
  }));
  assert.deepEqual(await f.start(undefined, { email: "Pending@users.invalid" }), accepted);
  assert.deepEqual(await f.start(undefined, { email: "Unknown@users.invalid", source: "syn-forged" }), accepted);
  assert.equal(f.inbox.length, 2);
  assert.deepEqual(await f.start(second, { email: "Unknown@users.invalid" }), accepted);
  assert.deepEqual(await f.start(third, { email: "Other@users.invalid" }), accepted);
  assert.equal(f.inbox.length, 3);

  const isolated = fixture({ environment: "production", sendLimits: { email: 1, source: 1, environment: 1 } });
  assert.deepEqual(await isolated.start(), accepted);
  assert.equal(isolated.inbox.length, 1);
});

test("attempt budgets aggregate over trusted source and environment without exposing state", async () => {
  const f = fixture({ attemptLimits: { email: 5, source: 1, environment: 2 } });
  const same = f.setup.createBrowser("syn-source");
  const other = f.setup.createBrowser("syn-other");
  const third = f.setup.createBrowser("syn-third");
  assert.deepEqual(f.verify("12345678"), denied);
  await f.start(same, { email: "One@users.invalid" });
  assert.deepEqual(f.verify(f.inbox.at(-1).code, same, { email: "One@users.invalid" }), denied);
  assert.deepEqual(f.verify("12345678", other), denied);
  await f.start(third);
  assert.deepEqual(f.verify(f.inbox.at(-1).code, third), denied);
  assert.equal(f.minted.length, 0);
});

test("delivery failure and pending delivery do not issue a session or revoke an existing one", async () => {
  let delivery;
  const f = fixture({ delivery: () => delivery ? delivery() : true });
  await f.start();
  assert.deepEqual(f.verify(f.inbox.at(-1).code), success);
  const before = f.session();

  delivery = () => { throw new Error("Private delivery failure"); };
  assert.deepEqual(await f.start(), accepted);
  assert.deepEqual(f.verify(f.inbox.at(-1).code), denied);
  assert.deepEqual(f.session(), before);
  assert.equal(f.minted.length, 1);

  let finish;
  delivery = () => new Promise(resolve => { finish = resolve; });
  const pending = f.start();
  const pendingCode = f.inbox.at(-1).code;
  assert.deepEqual(f.verify(pendingCode), denied);
  delivery = () => true;
  await f.start();
  finish(true);
  assert.deepEqual(await pending, accepted);
  assert.deepEqual(f.verify(pendingCode), denied);
  assert.deepEqual(f.verify(f.inbox.at(-1).code), success);
  assert.notEqual(f.session().sessionId, before.sessionId);
  assert.throws(() => f.account.model.signOut(before.sessionId), invalidSession);
});

test("older challenge on the same browser cannot replace a newer session and revocation faults roll back", async () => {
  let failFor;
  const f = fixture({ beforeSignOut: id => {
    if (id === failFor) throw new Error("Private revocation fault");
  } });
  await f.start();
  const older = f.inbox.at(-1).code;
  await f.start(undefined, { email: "Different@users.invalid" });
  assert.deepEqual(f.verify(f.inbox.at(-1).code, undefined, { email: "Different@users.invalid" }), success);
  const before = f.session();
  assert.deepEqual(f.verify(older), denied);
  assert.equal(f.minted.length, 1);

  failFor = before.sessionId;
  await f.start();
  assert.deepEqual(f.verify(f.inbox.at(-1).code), denied);
  assert.deepEqual(f.session(), before);
  assert.throws(() => f.account.model.signOut(f.minted.at(-1).sessionId), invalidSession);
  f.account.model.signOut(before.sessionId);
});
