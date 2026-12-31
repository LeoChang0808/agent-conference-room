// The Docker preview Office reuses the legacy approved scene (repository root
// index.html, office_scene.py and office_motion.js at baseline d87eb0e). These
// checks pin the copied styles and messages to that source, keep the private
// portrait optional, and confirm the Account gates are unchanged around it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { loadPortableOfficeAssets } from "../src/portable-office-preview.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, OK, SCOPE, call, get, logout, seedHttp, token, tokenHash } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

const root = new URL("../../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");
const NAV = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const IMAGE = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" };
// A 1x1 PNG: exercises the optional portrait route without any private image.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4uUAAAAASUVORK5CYII=", "base64");
let scene;
async function sceneSvg() {
  scene ??= process.env.OFFICE_PREVIEW_TEST_SCENE ? await readFile(process.env.OFFICE_PREVIEW_TEST_SCENE, "utf8")
    : execFileSync("python3", ["-B", "-c", "from office_scene import render_office; print(render_office())"],
      { cwd: root, encoding: "utf8", timeout: 5000 });
  return scene;
}

// Legacy lines that belong to operator-only panels (cloud details, summary,
// admin, connection center) are intentionally not part of the scene slice.
const OPERATOR_ONLY = /^(?:\.connect|\.cloud-(?:details|detail|topic|context|privacy|round|card|badge|body|empty|placeholder|admin)|@media\(max-width:(?:900|570)px\)\{\.cloud|\/\* Final review|\.final-summary|@media print)/;

test("preview shell carries every legacy scene style line verbatim", async () => {
  const [legacy, preview] = await Promise.all([read("index.html"), read("cloudflare-room/src/portable-office-preview/index.html")]);
  const styles = legacy.slice(legacy.indexOf("<style>") + 7, legacy.indexOf("</style>")).split("\n")
    .filter(line => line.trim() && !OPERATOR_ONLY.test(line));
  assert.ok(styles.length > 100);
  const missing = styles.filter(line => !preview.includes(line));
  assert.deepEqual(missing, []);
  // Scene behaviours whose styles must be present for fidelity.
  for (const marker of ["@keyframes eyesOpen", "@keyframes eyesClosed", '.agent-avatar[data-location="lounge"]',
    '.agent-avatar[data-location="conference"]', '[data-office-reduced="true"] .agent-avatar *',
    ".avatar-bubble-body{", "border-radius:999px", ".scene-controls{position:absolute;top:16px;right:16px",
    ".room-scene[data-awaiting-first-snapshot=\"true\"] .agent-avatar{visibility:hidden}", ".locale-switch"]) {
    assert.ok(preview.includes(marker), marker);
  }
});

test("preview markup keeps the legacy controls, bubble, seats and synthetic labels", async () => {
  const html = await read("cloudflare-room/src/portable-office-preview/index.html");
  assert.match(html, /<div class="room-scene" data-awaiting-first-snapshot="true" data-snapshot="unknown">__OFFICE_SCENE__<div class="avatar-bubble" aria-hidden="true"><div class="avatar-bubble-body"><svg[^>]*><circle class="scene-status"[^>]*\/><\/svg><span><\/span><\/div><\/div><div class="scene-controls">/);
  assert.match(html, /<button id="office-lite" class="secondary office-lite" type="button" aria-pressed="false" data-i18n="room.lite"/);
  assert.match(html, /<button id="refresh" class="secondary cloud-refresh-icon"[^>]*__REFRESH_HIDDEN__>/);
  assert.match(html, /<button type="button" data-locale="en" aria-pressed="false" title="English">EN<\/button><span aria-hidden="true">\/<\/span><button type="button" data-locale="zh-TW" aria-pressed="true" title="繁體中文">中<\/button>/);
  for (const agent of ["GPT", "Claude", "Grok"]) {
    // The scene's avatar triggers describe themselves by these seat states.
    assert.match(html, new RegExp(`<div class="seat" id="seat-${agent}"[\\s\\S]*?id="state-${agent}"`));
    assert.match(html, new RegExp(`<span class="seat-avatar" data-avatar="${agent}"></span>`));
  }
  assert.match(html, /Docker Test · 合成資料/);
  // Nothing in the preview calls synthetic data real or names another backend.
  const script = await read("cloudflare-room/src/portable-office-preview/preview.js");
  for (const text of [html, script]) {
    assert.doesNotMatch(text, /同一議題 · 真實進度|Verified progress|Cloudflare|innerHTML|insertAdjacentHTML|outerHTML/);
    assert.doesNotMatch(text, /<img\b|\.png/);
  }
});

function catalogOf(script) {
  const stub = { setAttribute() {}, addEventListener() {} };
  const sandbox = { document: { getElementById: () => stub, querySelectorAll: () => [] }, window: { addEventListener() {} } };
  runInNewContext(script.replace(/\nseatAvatars\(\);\nstartMotion\(\);\nvoid refresh\(\);\n?$/, "\n") +
    "\nglobalThis.__catalog = catalog;", sandbox);
  return sandbox.__catalog;
}

test("EN/中 messages shared with the legacy UI equal locales/messages.json", async () => {
  const [script, messages] = await Promise.all([read("cloudflare-room/src/portable-office-preview/preview.js"), read("locales/messages.json")]);
  const legacy = JSON.parse(messages), catalog = catalogOf(script);
  assert.deepEqual(Object.keys(catalog).sort(), ["en", "zh-TW"]);
  assert.deepEqual(Object.keys(catalog.en).sort(), Object.keys(catalog["zh-TW"]).sort());
  const shared = Object.keys(catalog["zh-TW"]).filter(key => key.includes(".") && !/^(?:preview|board|event)\./.test(key));
  assert.ok(shared.length >= 40, String(shared.length));
  for (const locale of ["zh-TW", "en"]) {
    for (const key of shared) assert.equal(catalog[locale][key], legacy[locale][key], `${locale} ${key}`);
  }
  for (const key of ["preview.badge", "preview.description", "preview.chipKnown", "preview.chipUnknown"]) {
    assert.match(catalog["zh-TW"][key], /合成|未確認/, key);
    assert.match(catalog.en[key], /Synthetic|SYNTHETIC|UNVERIFIED|synthetic/, key);
  }
  // Every label the scene itself marks for translation can be translated.
  const labels = [...(await sceneSvg()).matchAll(/data-i18n="([^"]+)"/g)].map(match => match[1]);
  assert.ok(labels.length >= 5);
  for (const key of labels) assert.ok(Object.hasOwn(catalog.en, key), key);
});

test("without a mounted portrait the scene keeps only the vector Dot and serves no image", async () => {
  const svg = await sceneSvg();
  const plain = await loadPortableOfficeAssets({ sceneSvg: svg, accountLink: true, accountSnapshot: true });
  assert.deepEqual([...plain.keys()].sort(), ["/", "/office_motion.js", "/preview.js"]);
  const [, page] = plain.get("/");
  assert.doesNotMatch(page, /<image href="\/avatars\/dot\.png"/);
  assert.doesNotMatch(page, /__OFFICE_SCENE__|__REFRESH_HIDDEN__|<!--ACCOUNT_LINK-->/);
  assert.match(page, /<a id="account-link" href="\/account">/);
  assert.match(page, /<button id="refresh" class="secondary cloud-refresh-icon"[^>]*title="重新整理"[^>]*><svg/);
  assert.match(page, /class="avatar-portrait"/);
  const hidden = (await loadPortableOfficeAssets({ sceneSvg: svg, accountLink: true }))
    .get("/")[1].match(/<button id="refresh"[^>]*>/)[0];
  assert.match(hidden, / hidden>$/);
  const standalone = (await loadPortableOfficeAssets({ sceneSvg: svg })).get("/")[1];
  assert.doesNotMatch(standalone, /id="account-link"/);
  assert.doesNotMatch(standalone.match(/<button id="refresh"[^>]*>/)[0], /hidden/);
  const mounted = await loadPortableOfficeAssets({ sceneSvg: svg, dot: PNG });
  assert.match(mounted.get("/")[1], /<image href="\/avatars\/dot\.png"/);
  assert.deepEqual(mounted.get("/avatars/dot.png"), ["image/png", PNG]);
});

async function world(overrides = {}) {
  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => NOW, enabled: true };
  // Stands in for the PG owner reader: only the live, unrevoked "one" session is
  // the owner; "other" is a session of another account. The PG runtime test
  // covers real pending, viewer, revoked and signed-out sessions.
  const reads = [];
  const ownerSnapshot = { scope: { ...SCOPE, environment: "test" }, async read(hash) {
    reads.push(hash);
    const session = await driver.session(hash);
    return hash === tokenHash("one") && session?.revoked_at === null
      ? { available: true, meeting: { open: true, phase: "proposal", counts: { proposal: 1, review: 0, revision: 0 }, seats: {} } }
      : { available: false };
  } };
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE, uiPreview: true, officeShell: true, ownerSnapshot,
    sceneSvg: await sceneSvg(), reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }), ...overrides });
  return { driver, server, reads, origin: await server.start() };
}
function bytes(origin, path, headers) {
  const { port } = new URL(origin);
  return new Promise((resolve, reject) => {
    request({ hostname: "127.0.0.1", port, path, headers, agent: false }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject).end();
  });
}

test("Account Office serves the scene behind the unchanged gates, with the portrait only when mounted", async () => {
  for (const dotPng of [undefined, PNG]) {
    const { driver, server, reads, origin } = await world(dotPng ? { dotPng } : {});
    try {
      const before = await driver.dump();
      const shell = await call(origin, "/", { headers: NAV });
      assert.equal(shell.status, 200);
      assert.match(shell.text, /id="svg-stage"/);
      assert.match(shell.text, /<div class="avatar-bubble" aria-hidden="true">/);
      assert.match(shell.text, /id="office-lite"/);
      assert.match(shell.text, /class="locale-switch"/);
      assert.equal(/<image href="\/avatars\/dot\.png"/.test(shell.text), Boolean(dotPng));
      assert.deepEqual(shell.cookies, []);
      assert.match(shell.headers["content-security-policy"], /img-src 'self' data:/);
      const avatar = await bytes(origin, "/avatars/dot.png", { ...IMAGE, cookie: "__Host-office-account-test=" + token("one") });
      if (dotPng) {
        assert.equal(avatar.headers["cross-origin-resource-policy"], "same-origin");
        assert.equal(avatar.headers["set-cookie"], undefined);
        assert.equal(avatar.status, 200);
        assert.equal(avatar.headers["content-type"], "image/png");
        assert.equal(avatar.headers["cache-control"], "no-store");
        assert.equal(avatar.headers["x-content-type-options"], "nosniff");
        assert.deepEqual(avatar.body, PNG);
      } else {
        assert.equal(avatar.status, 404);
      }
      for (const [path, status, options] of [
        ["/avatars/dot.png", dotPng ? 403 : 404, { headers: { ...IMAGE, "sec-fetch-site": "cross-site" } }],
        ["/avatars/dot.png", dotPng ? 403 : 404, { headers: { ...IMAGE, "sec-fetch-dest": "iframe" } }],
        ["/avatars/dot.png", dotPng ? 403 : 404, { headers: { "sec-fetch-dest": "image" } }],
        ["/avatars/dot.png", 403, { headers: { origin: "https://foreign.invalid" } }],
        ["/avatars/dot.png", dotPng ? 405 : 404, { method: "POST" }],
        ["/avatars/dot.png?x=1", 404, { headers: IMAGE }],
        ["/avatars/duet.png", 404, { headers: IMAGE }],
        ["/avatars/grok.png", 404, { headers: IMAGE }],
        ["/avatars/%64ot.png", 404, { headers: IMAGE }],
        ["/", 403, { headers: { host: "localhost:" + new URL(origin).port } }],
        ["/", 403, { headers: { ...NAV, "sec-fetch-dest": "iframe" } }],
        ["/preview.js", 403, { headers: { ...FETCH, "sec-fetch-dest": "script", "sec-fetch-site": "cross-site" } }],
      ]) assert.equal((await call(origin, path, options)).status, status, `${path} ${JSON.stringify(options)}`);
      // Anonymous, malformed and non-owner sessions get the same opaque 401.
      for (const cookie of [undefined, "__Host-office-account-test=short", "__Host-office-account-test=" + token("other")]) {
        const denied = await bytes(origin, "/avatars/dot.png", { ...IMAGE, ...(cookie ? { cookie } : {}) });
        assert.equal(denied.status, dotPng ? 401 : 404, String(cookie));
        if (dotPng) assert.deepEqual(JSON.parse(denied.body), { available: false });
        assert.equal(denied.headers["set-cookie"], undefined);
      }
      for (const as of [undefined, "other"]) {
        const snapshot = await call(origin, "/snapshot", { as, headers: FETCH });
        assert.deepEqual([snapshot.status, snapshot.body, snapshot.cookies], [401, { available: false }, []]);
      }
      assert.equal((await call(origin, "/snapshot", { as: "one", headers: FETCH })).status, 200);
      // A denied fetch-metadata check never reaches the owner reader.
      const before403 = reads.length;
      await call(origin, "/avatars/dot.png", { as: "one", headers: { ...IMAGE, "sec-fetch-site": "cross-site" } });
      assert.equal(reads.length, before403);
      assert.deepEqual(await driver.dump(), before, "Static scene requests touch no Account state");
      // Workspace read and logout keep their exact behaviour beside the scene.
      assert.equal((await get(origin, null, { headers: FETCH })).status, 401);
      assert.deepEqual((await get(origin, "one", { headers: FETCH })).body, OK);
      assert.equal((await logout(origin, "one", { proof: "", headers: FETCH })).status, 403);
      const out = await logout(origin, "one", { headers: FETCH });
      assert.equal(out.status, 204);
      assert.ok(out.cookies.length === 2 && out.cookies.every(cookie => /Max-Age=0; Secure/.test(cookie)));
      assert.equal((await get(origin, "one", { headers: FETCH })).status, 401);
      const signedOut = await bytes(origin, "/avatars/dot.png", { ...IMAGE, cookie: "__Host-office-account-test=" + token("one") });
      assert.equal(signedOut.status, dotPng ? 401 : 404, "The signed-out cookie no longer reads the portrait");
      assert.equal((await call(origin, "/", { headers: NAV, as: "one" })).status, 200, "Signed-out shell stays data-free");
    } finally { await server.close(); }
  }
  assert.ok(token("one").length === 43);
});

test("an invalid mounted portrait stops the Account server before it listens", async () => {
  for (const dotPng of [Buffer.from("not a PNG"), Buffer.alloc(2 * 1024 * 1024 + 1), "/avatars/dot.png"]) {
    const server = createPortableAccountServer({ enabled: true, scope: SCOPE, uiPreview: true, officeShell: true,
      sceneSvg: await sceneSvg(), dotPng, reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} },
      logouter: { logout() {} }, ownerSnapshot: { scope: { ...SCOPE, environment: "test" }, read: () => ({ available: true }) } });
    await assert.rejects(server.start(), /Invalid Dot PNG/);
    await server.close();
  }
  // Without the owner reader there is no one to show a mounted portrait to.
  assert.throws(() => createPortableAccountServer({ enabled: true, scope: SCOPE, uiPreview: true, officeShell: true,
    dotPng: PNG, reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} } }),
  /needs the owner snapshot reader/);
});
