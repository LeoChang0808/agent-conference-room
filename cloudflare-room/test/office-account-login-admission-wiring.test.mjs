// The shared login gate inside the Google open and the Email send, with fake
// stores: default off, fail closed without the gate, shared refusals first and
// writing nothing, one instant for both decisions.
import assert from "node:assert/strict";
import test from "node:test";
import { createPgAccountEmailStore } from "../src/office-account-email-pg.mjs";
import { createAccountEmailLogin } from "../src/office-account-email.mjs";
import { sharedAdmissionOption } from "../src/office-account-login-admission.mjs";
import { createPgAccountOidcStore } from "../src/office-account-oidc-pg.mjs";
import { createAccountGoogleLogin } from "../src/office-account-oidc.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { LOGIN, ORIGIN, SECRET, syntheticProvider } from "./support/account-oidc.mjs";

const LOGIN_MS = 300_000;
const unavailable = { code: "E_ACCOUNT_UNAVAILABLE" };
const pool = { connect() {} };

/** A clock that advances one millisecond per read. */
const ticking = () => { let t = NOW; return () => t++; };

function googleWith(gate, extra = {}) {
  const seen = { decisions: [], counts: 0 };
  const store = {
    async open(request, decide) {
      const out = await decide(null, async () => { seen.counts++; return 0; }, gate);
      seen.decisions.push(out);
      return out.value;
    },
    claim: () => assert.fail("claim"), settle: () => assert.fail("settle"), purge: () => assert.fail("purge"),
  };
  return { seen, service: createAccountGoogleLogin({ store, provider: syntheticProvider(), ...LOGIN, ...extra }) };
}

function emailWith(gate, extra = {}) {
  const seen = { decisions: [], delivered: 0 };
  const store = {
    async send(request, decide) {
      const view = { existing: null, generation: null, used: async () => ({ email: 0, source: 0, all: 0 }) };
      const out = await decide(gate === undefined ? view : { ...view, shared: gate });
      seen.decisions.push(out);
      return out.value;
    },
    settle: async () => {}, claim: () => assert.fail("claim"),
  };
  const service = createAccountEmailLogin({ store, deliver: async () => { seen.delivered++; return true; }, key: "k".repeat(43),
    secret: SECRET, origin: ORIGIN, environment: "test", now: () => NOW, enabled: true, ...extra });
  return { seen, service };
}

const gateOf = (generation = null, n = 0) => ({ generation, countSince: async () => n });

test("the option is off by default and validated", () => {
  assert.equal(sharedAdmissionOption(undefined), null);
  assert.equal(sharedAdmissionOption(null), null);
  assert.deepEqual(sharedAdmissionOption({ limit: 5 }), { limit: 5 });
  for (const bad of [{}, { limit: 0 }, { limit: 1.5 }, { limit: 1_000_000 }, 5, "x"]) {
    assert.throws(() => sharedAdmissionOption(bad), TypeError);
    assert.throws(() => googleWith(undefined, { sharedAdmission: bad }), TypeError);
    assert.throws(() => emailWith(undefined, { sharedAdmission: bad }), TypeError);
  }
  for (const bad of ["yes", 1, null]) {
    assert.throws(() => createPgAccountOidcStore({ pool, sharedAdmission: bad }), TypeError);
    assert.throws(() => createPgAccountEmailStore({ pool, sharedAdmission: bad }), TypeError);
  }
});

test("off: a gate offered by the store is ignored and nothing shared is written", async () => {
  const { seen, service } = googleWith(gateOf({ method: "email", expiresAt: NOW + LOGIN_MS }, 10_000));
  const { browser } = await service.bootstrap();
  assert.equal((await service.start({ browser })).status, "opened");
  assert.equal(seen.decisions[0].write.shared, null);
  const mail = emailWith(gateOf({ method: "google", expiresAt: NOW + LOGIN_MS }, 10_000));
  await mail.service.send({ browser, email: "a@example.invalid" });
  assert.equal(mail.seen.decisions[0].write, "challenge");
  assert.equal(mail.seen.decisions[0].shared, null);
});

test("on: a store that took no shared gate admits nothing", async () => {
  const on = { sharedAdmission: { limit: 5 } };
  const { service } = googleWith(undefined, on);
  const { browser } = await service.bootstrap();
  await assert.rejects(service.start({ browser }), unavailable);
  const mail = emailWith(undefined, on);
  await assert.rejects(mail.service.send({ browser, email: "a@example.invalid" }), unavailable);
  assert.equal(mail.seen.delivered, 0);
});

test("on: shared refusals come first and write nothing, not even Email's budget", async () => {
  const on = { sharedAdmission: { limit: 2 } };
  const other = gateOf({ method: "email", expiresAt: NOW + LOGIN_MS });
  const busy = googleWith(other, on);
  const { browser } = await busy.service.bootstrap();
  assert.deepEqual(await busy.service.start({ browser }), { status: "busy" });
  assert.deepEqual(busy.seen.decisions[0].write, null);
  assert.equal(busy.seen.counts, 0, "the method was judged after a shared refusal");
  const full = googleWith(gateOf(null, 2), on);
  assert.deepEqual(await full.service.start({ browser }), { status: "limited" });
  for (const gate of [gateOf({ method: "google", expiresAt: NOW + LOGIN_MS }), gateOf(null, 2)]) {
    const mail = emailWith(gate, on);
    assert.deepEqual(await mail.service.send({ browser, email: "a@example.invalid" }), { status: "accepted" });
    assert.deepEqual(mail.seen.decisions[0], { value: null, write: null });
    assert.equal(mail.seen.delivered, 0);
  }
});

test("on: one instant, read after every wait, stamps both writes", async () => {
  const on = { sharedAdmission: { limit: 5 } };
  const g = googleWith(gateOf({ method: "google", expiresAt: NOW + 100_000 }), { ...on, now: ticking() });
  const { browser } = await g.service.bootstrap();
  assert.equal((await g.service.start({ browser })).status, "opened");
  const write = g.seen.decisions[0].write;
  assert.equal(write.shared.at, write.at);
  assert.equal(write.shared.admissionId, write.admissionId);
  assert.equal(write.shared.method, "google");
  // A live generation of the same method keeps its expiry: never extended.
  assert.equal(write.shared.expiresAt, NOW + 100_000);
  const m = emailWith(gateOf(null), { ...on, now: ticking() });
  await m.service.send({ browser, email: "a@example.invalid" });
  const out = m.seen.decisions[0];
  assert.equal(out.shared.at, out.at);
  assert.equal(out.shared.admissionId, out.id);
  assert.equal(out.shared.method, "email");
  // Never past the browser value, which was issued at NOW.
  assert.equal(out.shared.expiresAt, NOW + LOGIN_MS);
});
