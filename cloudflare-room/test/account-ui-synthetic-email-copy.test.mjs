// The local preview's intro and signed-out status must say which synthetic
// sign-in methods are on: Email-off keeps the old wording, Email-on says
// that synthetic Google and Email sign-in work through a fake mailbox only.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { accountUi } from "../src/account-ui.mjs";

const OFF_ZH = "本機 Docker Test · 合成資料。可使用合成 Test 登入；Email 驗證和帳號連結目前無法使用。";
const OFF_EN = "Local Docker Test · Synthetic data. Synthetic Test sign-in is available. Email verification and account linking are unavailable.";
const ON_ZH = "本機 Docker Test · 合成資料。可使用合成 Test Google 登入和合成 Test Email 登入；驗證碼只會出現在假信箱，不會寄出真實郵件。帳號連結和真實登入服務目前無法使用。";
const ON_EN = "Local Docker Test · Synthetic data. Synthetic Test Google sign-in and synthetic Test Email sign-in are available. Codes appear only in a fake mailbox; no real email is sent. Account linking and real sign-in providers are unavailable.";
const NONE_ZH = "本機 Docker Test · 合成資料。Google 登入、Email 驗證和帳號連結目前無法使用。";
const NONE_EN = "Local Docker Test · Synthetic data. Google sign-in, Email verification and account linking are currently unavailable.";

async function text(path, options) {
  return (await accountUi(path, true, options).text());
}

function element(id, attrs = {}) {
  return {
    id, hidden: false, disabled: false, value: "", textContent: "", dataset: { ...attrs },
    attributes: {}, listeners: {},
    setAttribute(k, v) { this.attributes[k] = v; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    reset() {},
  };
}

// Runs the page script against the page's own ids with /api/workspace -> 401.
async function signedOutStatus(html, script, language) {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
  const elements = new Map([...ids].map(id => [id, element(id)]));
  const langButtons = ["zh", "en"].map(lang => element(`lang-${lang}`, { lang }));
  const profile = /<body data-profile="([^"]+)"/.exec(html)?.[1];
  const document = {
    documentElement: {}, title: "", body: { dataset: profile ? { profile } : {} },
    getElementById: id => elements.get(id) ?? null,
    querySelectorAll: sel => sel === "[data-lang]" ? langButtons : [],
  };
  const fetch = async () => ({ status: 401, ok: false, json: async () => ({}) });
  runInNewContext(script, {
    document, fetch, URL, URLSearchParams, Error, Number, JSON, String,
    location: { href: "http://127.0.0.1:8787/account" }, history: { replaceState() {} },
  });
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  if (language === "en") langButtons[1].listeners.click();
  return elements.get("status").textContent;
}

const modes = {
  none: { localPreview: true },
  off: { localPreview: true, syntheticLogin: true },
  on: { localPreview: true, syntheticLogin: true, syntheticEmailLogin: true },
};

test("intro paragraph: Email-off unchanged, Email-on names synthetic Google and Email with fake mailbox only", async () => {
  const none = await text("/account", modes.none);
  const off = await text("/account", modes.off);
  const on = await text("/account", modes.on);
  assert.ok(none.includes(`data-copy="localTestOnly">${NONE_ZH}<`));
  assert.ok(off.includes(`data-copy="localLoginIntro">${OFF_ZH}<`));
  assert.ok(!off.includes("localEmailLoginIntro") && !off.includes("synthetic-email-login-entry"));
  assert.ok(on.includes(`data-copy="localEmailLoginIntro">${ON_ZH}<`));
  assert.ok(!on.includes("Email 驗證和帳號連結目前無法使用"));
  assert.ok(on.includes('id="synthetic-email-login-entry"'));
});

test("copy table holds both languages for the Email-on wording and keeps the old keys", async () => {
  const script = await text("/account/app.js");
  for (const s of [ON_ZH, ON_EN, OFF_ZH, OFF_EN, NONE_ZH, NONE_EN]) assert.ok(script.includes(`"${s}"`), s);
});

test("signed-out status in zh and en follows the mode", async () => {
  const script = await text("/account/app.js");
  const expected = { none: [NONE_ZH, NONE_EN], off: [OFF_ZH, OFF_EN], on: [ON_ZH, ON_EN] };
  for (const [mode, [zh, en]] of Object.entries(expected)) {
    const html = await text("/account", modes[mode]);
    assert.equal(await signedOutStatus(html, script, "zh"), zh, `${mode} zh`);
    assert.equal(await signedOutStatus(html, script, "en"), en, `${mode} en`);
  }
});

test("Email opt-in without local preview or synthetic Google adds no Email copy", async () => {
  for (const options of [{ syntheticEmailLogin: true }, { localPreview: true, syntheticEmailLogin: true }]) {
    const html = await text("/account", options);
    assert.ok(!html.includes("localEmailLoginIntro") && !html.includes("synthetic-email-login-entry"));
  }
});
