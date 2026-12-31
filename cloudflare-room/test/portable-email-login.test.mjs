// The Email login hand-off to sign-in, without a database.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { createPortableEmailLogin } from "../src/portable-email-login.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const A = "person@example.invalid";

function signInStore() {
  const calls = [];
  return { calls, async signIn(request, decide) {
    calls.push(request);
    return (await decide({ used: null, session: null, accountId: "a", account: { revokedAt: null },
      priorRevoked: false, pending: 0 }, async () => 0)).value;
  } };
}
const verified = (extra = {}) => ({ status: "verified", provider: "email", issuer: "email", subject: A,
  proofHash: sha("challenge"), expiresAt: NOW + 1000, priorTokenHash: null, ...extra });
function core(outcome = () => verified()) {
  const calls = { send: [], claim: [] };
  return { calls, bootstrap: async () => ({ browser: "b" }),
    send: async request => { calls.send.push(request); return { status: "accepted" }; },
    claim: async request => { calls.claim.push(request); return outcome(request); } };
}
const flow = (login, store = signInStore(), extra = {}) => createPortableEmailLogin({ login, signInStore: store,
  addresses: [A], environment: "test", now: () => NOW, enabled: true, ...extra });

test("only the fixed addresses and an echoed browser value reach the Email core", async () => {
  const login = core(), store = signInStore();
  const email = flow(login, store);
  const browser = random();
  for (const change of [{ email: "other@example.invalid" }, { email: "person@example.com" }, { email: undefined },
    { csrf: random() }, { csrf: undefined }, { browser: undefined, csrf: undefined }, { browser: "x", csrf: "x" }]) {
    const request = { browser, csrf: browser, email: A, code: "12345678", ...change };
    assert.deepEqual(await email.send(request), { status: "accepted" }, JSON.stringify(change));
    assert.deepEqual(await email.finish(request), { status: "failed" }, JSON.stringify(change));
  }
  assert.deepEqual([login.calls.send.length, login.calls.claim.length, store.calls.length], [0, 0, 0]);
  // Another spelling of a fixed address is that address.
  assert.deepEqual(await email.send({ browser, csrf: browser, email: " person@EXAMPLE.invalid " }), { status: "accepted" });
  assert.deepEqual(login.calls.send, [{ browser, priorTokenHash: null, email: A }]);
});

test("sign-in gets only the identity the Email core verified, and the cookies come after it", async () => {
  let outcome = verified();
  const login = core(() => outcome), store = signInStore();
  const email = flow(login, store);
  const browser = random(), prior = random();
  const result = await email.finish({ browser, csrf: browser, priorToken: prior, email: A, code: "12345678",
    subject: "other@example.invalid", proof: { subject: "other@example.invalid" } });
  assert.equal(result.status, "signed_in");
  assert.deepEqual(login.calls.claim, [{ browser, priorTokenHash: sha(prior), email: A, code: "12345678" }]);
  assert.deepEqual([store.calls[0].tokenHash, store.calls[0].identity, store.calls[0].proofHash],
    [sha(result.token), { provider: "email", issuer: "email", subject: A }, sha("challenge")]);
  assert.notEqual(result.token, result.csrf);
  for (const other of [{ status: "failed" }, null, { ...verified(), status: "accepted" }, verified({ expiresAt: NOW })]) {
    outcome = other;
    assert.deepEqual(await email.finish({ browser, csrf: browser, email: A, code: "12345678" }), { status: "failed" });
  }
  assert.equal(store.calls.length, 2, "only the live identity reached the store");
});

test("a store failure is thrown, not turned into cookies", async () => {
  const login = core();
  const email = flow(login, { signIn: async () => { throw new Error("Connection terminated unexpectedly"); } });
  const browser = random();
  await assert.rejects(email.finish({ browser, csrf: browser, email: A, code: "12345678" }), { code: "E_ACCOUNT_UNAVAILABLE" });
  const failing = flow({ ...core(), claim: async () => { throw new Error("lost"); } });
  await assert.rejects(failing.finish({ browser, csrf: browser, email: A, code: "12345678" }));
});

test("off by default, and only an explicit list of synthetic addresses", async () => {
  const off = flow(core(), signInStore(), { enabled: undefined });
  for (const run of [off.bootstrap, off.send, off.finish]) await assert.rejects(run(), { code: "E_ACCOUNT_DISABLED" });
  for (const addresses of [undefined, [], ["a@example.com"], ["A@EXAMPLE.INVALID"], [A, A], Array.from({ length: 9 },
    (_, i) => `p${i}@example.invalid`), "person@example.invalid"]) {
    assert.throws(() => flow(core(), signInStore(), { addresses }), TypeError, JSON.stringify(addresses));
  }
  assert.throws(() => flow({ bootstrap() {} }), TypeError);
  assert.throws(() => flow(core(), signInStore(), { environment: "production" }), TypeError);
});
