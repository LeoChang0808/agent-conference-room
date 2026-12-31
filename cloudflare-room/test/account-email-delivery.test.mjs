import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createEmailSendingDelivery } from "../src/account-email-delivery.mjs";

// Synthetic addresses only; the binding is a local stand-in and nothing is sent.
const TO = "viewer@account.invalid", FROM = "office-test@sender.invalid", CODE = "01234567";
const message = (extra = {}) => ({ environment: "test", purpose: "login", email: TO, code: CODE, ...extra });

function fixture(overrides = {}, respond = async () => ({ messageId: "synthetic-id" }), options) {
  const sent = [];
  const env = {
    ACCOUNT_EMAIL_DELIVERY_ENABLED: "1", ACCOUNT_ENVIRONMENT: "test", ACCOUNT_EMAIL_SENDER: FROM,
    ACCOUNT_EMAIL_ALLOWED_RECIPIENTS: TO + ",second@account.invalid",
    EMAIL: { send(value) { sent.push(value); return respond(value); } },
    ...overrides,
  };
  return { env, sent, deliver: createEmailSendingDelivery(env, options) };
}

test("an allowed login code is sent once with only the four server-built fields", async () => {
  const { sent, deliver } = fixture();
  assert.equal(await deliver(message()), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["from", "subject", "text", "to"]);
  assert.equal(sent[0].to, TO);
  assert.equal(sent[0].from, FROM);
  assert.equal(sent[0].subject, "AI Office Test sign-in code");
  assert.ok(sent[0].text.includes(CODE));
  assert.doesNotMatch(sent[0].subject, /[\r\n]/);
});

test("delivery is off unless every server setting is present and valid", async () => {
  const many = [TO, ...Array.from({ length: 10 }, (_, index) => "r" + index + "@account.invalid")];
  const cases = {
    ACCOUNT_EMAIL_DELIVERY_ENABLED: [undefined, "0", "true", 1],
    ACCOUNT_ENVIRONMENT: [undefined, "production", "Test"],
    ACCOUNT_EMAIL_SENDER: [undefined, "", "sender", "a@b.invalid\r\nBcc: x@y.invalid", "a@b.invalid\n",
      "Name <a@b.invalid>", "a@b.invalid,c@d.invalid"],
    ACCOUNT_EMAIL_ALLOWED_RECIPIENTS: [undefined, "", [TO], TO + ",", TO + ", second@account.invalid", "*@account.invalid",
      "@account.invalid", TO + "\n", TO + ",bad", many.join(",")],
    EMAIL: [undefined, null, {}, { send: "no" }],
  };
  for (const [key, values] of Object.entries(cases)) {
    for (const value of values) {
      const { sent, deliver } = fixture({ [key]: value });
      assert.equal(await deliver(message()), false, key + " " + JSON.stringify(value));
      assert.equal(sent.length, 0);
    }
  }
  const full = fixture({ ACCOUNT_EMAIL_ALLOWED_RECIPIENTS: many.slice(0, 10).join(",") });
  assert.equal(await full.deliver(message()), true);
  const broken = createEmailSendingDelivery({ get ACCOUNT_EMAIL_DELIVERY_ENABLED() { throw new Error("synthetic"); } });
  assert.equal(await broken(message()), false);
  assert.equal(await createEmailSendingDelivery(undefined)(message()), false);
});

test("only the exact allowlisted address receives a message", async () => {
  const { sent, deliver } = fixture();
  for (const email of ["other@account.invalid", "Viewer@account.invalid", "viewer@ACCOUNT.invalid", " " + TO, TO + " ",
    TO + "\r\n", TO + "\nBcc: x@account.invalid", TO + "\u0000", TO + ",second@account.invalid", [TO], undefined]) {
    assert.equal(await deliver(message({ email })), false, JSON.stringify(email));
  }
  assert.equal(sent.length, 0);
});

test("only a Test login with an 8 digit code is accepted", async () => {
  const { sent, deliver } = fixture();
  for (const extra of [{ environment: "production" }, { environment: undefined }, { purpose: "link" }, { purpose: "Login" },
    { code: "1234567" }, { code: "123456789" }, { code: "1234567a" }, { code: "12345678\n" }, { code: "1234\r\n678" },
    { code: "１２３４５６７８" }, { code: 12345678 }, { code: ["12345678"] }]) {
    assert.equal(await deliver(message(extra)), false, JSON.stringify(extra));
  }
  assert.equal(sent.length, 0);
});

test("a caller cannot add or replace addresses, headers or content", async () => {
  const { sent, deliver } = fixture();
  for (const field of ["from", "to", "cc", "bcc", "replyTo", "subject", "text", "html", "headers", "challenge"]) {
    assert.equal(await deliver(message({ [field]: "x@account.invalid" })), false, field);
  }
  const { code, ...missing } = message();
  const combined = Object.assign(Object.create(message()), { "code,email,environment,purpose": true });
  const inherited = Object.assign(Object.create({ code }), missing);
  const symbolic = Object.assign(Object.create({ code }), missing, { [Symbol("code")]: code });
  const claimed = new Proxy(inherited, { ownKeys: () => ["code", "email", "environment", "purpose"] });
  for (const bad of [missing, combined, inherited, symbolic, claimed, undefined, null, "login", [], message({ [Symbol("cc")]: 1 })]) {
    assert.equal(await deliver(bad), false);
  }
  assert.equal(sent.length, 0);
});

test("a changing value cannot differ between the check and the send", async () => {
  const { sent, deliver } = fixture();
  let reads = 0;
  const shifting = message();
  Object.defineProperty(shifting, "email", { enumerable: true, get: () => reads++ ? "other@account.invalid" : TO });
  assert.equal(await deliver(shifting), true);
  assert.deepEqual([sent[0].to, reads], [TO, 1]);
});

test("settings are fixed when the adapter is created", async () => {
  const { env, sent, deliver } = fixture();
  env.ACCOUNT_EMAIL_SENDER = "other@sender.invalid";
  env.ACCOUNT_EMAIL_ALLOWED_RECIPIENTS = "other@account.invalid";
  assert.equal(await deliver(message({ email: "other@account.invalid" })), false);
  assert.equal(await deliver(message()), true);
  assert.equal(sent[0].from, FROM);
});

test("every binding failure is a plain false after exactly one attempt, with no log", async t => {
  const logs = ["log", "info", "warn", "error", "debug", "trace"].map(name => t.mock.method(console, name, () => {}));
  const coded = code => Object.assign(new Error("refused " + TO + " " + CODE), { code });
  for (const [name, respond] of Object.entries({
    refused: async () => { throw coded("E_SENDER_NOT_VERIFIED"); },
    quota: async () => { throw coded("E_DAILY_LIMIT_EXCEEDED"); },
    rate: async () => { throw coded("E_RATE_LIMIT_EXCEEDED"); },
    synchronous: () => { throw coded("E_INTERNAL"); },
    nothing: async () => undefined,
    empty: async () => ({}),
    blank: async () => ({ messageId: "" }),
    whitespace: async () => ({ messageId: " \t\n " }),
    numeric: async () => ({ messageId: 1 }),
    flag: async () => ({ success: true }),
    unreadable: async () => ({ get messageId() { throw coded("E_UNKNOWN"); } }),
  })) {
    const { sent, deliver } = fixture({}, respond);
    assert.equal(await deliver(message()), false, name);
    assert.equal(sent.length, 1, name);
  }
  for (const log of logs) assert.equal(log.mock.callCount(), 0);
});

test("the binding method and messageId are each read only once", async () => {
  let methodReads = 0, idReads = 0;
  const binding = {
    get send() {
      if (++methodReads > 1) throw new Error("send read again");
      return function () {
        assert.equal(this, binding);
        return { get messageId() {
          if (++idReads > 1) throw new Error("messageId read again");
          return "accepted";
        } };
      };
    },
  };
  const { deliver } = fixture({ EMAIL: binding });
  assert.equal(await deliver(message()), true);
  assert.deepEqual([methodReads, idReads], [1, 1]);
});

test("invalid timeout options fail closed without a send", async () => {
  for (const options of [null, { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: Infinity },
    { timeoutMs: NaN }, { timeoutMs: 1.5 }, { timeoutMs: "5" }, { timeoutMs: 2_147_483_648 },
    { get timeoutMs() { throw new Error("unreadable"); } }]) {
    const { sent, deliver } = fixture({}, undefined, options);
    assert.equal(await deliver(message()), false);
    assert.equal(sent.length, 0);
  }
});

test("a send that does not answer is refused once and its late outcome is ignored", async () => {
  for (const settle of ["resolve", "reject"]) {
    let finish;
    const held = new Promise((resolve, reject) => { finish = { resolve, reject }; });
    const { sent, deliver } = fixture({}, () => held, { timeoutMs: 5 });
    assert.equal(await deliver(message()), false);
    finish[settle](settle === "resolve" ? { messageId: "late" } : new Error("late"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 1);
  }
});

test("no runtime module imports the adapter", async () => {
  const directory = new URL("../src/", import.meta.url);
  const files = (await readdir(directory, { recursive: true })).filter(name => name.endsWith(".mjs"));
  assert.ok(files.includes("account-worker.mjs"));
  for (const name of files) {
    if (name === "account-email-delivery.mjs") continue;
    assert.doesNotMatch(await readFile(new URL(name, directory), "utf8"), /account-email-delivery/, name);
  }
});
