import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { call, FETCH } from "../../cloudflare-room/test/support/account-http.mjs";
import { query } from "../../cloudflare-room/test/support/account-read-pool.mjs";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { createAccountLoginRuntime } from "./account-login-runtime.mjs";

const NAV = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const SESSION = "__Host-office-account-test";
const CSRF = "__Host-office-csrf-test";

// A 1x1 PNG stands in for a locally mounted portrait; no private image is used.
const PORTRAIT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4uUAAAAASUVORK5CYII=", "base64");
const IMAGE = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" };

for (const dotPng of [undefined, PORTRAIT]) test("disposable runtime signs in an existing synthetic owner and reads its real meeting" +
  (dotPng ? ", showing a mounted portrait to that owner only" : ""), {
  skip: !process.env.ROOM_PG_BIN,
}, async () => {
  const cluster = await startCluster();
  const admin = cluster.admin();
  const pool = cluster.pool(4);
  let runtime;
  try {
    await query(admin, "CREATE DATABASE office_synthetic_test");
    const roomSchema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of roomSchema.replace(/^\s*--.*$/gm, "").split(";").map(value => value.trim()).filter(Boolean)) {
      await query(pool, sql);
    }
    const sceneSvg = process.env.OFFICE_PREVIEW_TEST_SCENE ? await readFile(process.env.OFFICE_PREVIEW_TEST_SCENE, "utf8") : undefined;
    runtime = await createAccountLoginRuntime({ pool, sceneSvg, signal: AbortSignal.timeout(15000), dotPng });
    const origin = await runtime.start();
    const jar = new Map();
    async function send(path, { headers, ...options } = {}) {
      // Never follow a redirect or address supplied by a provider.
      assert.ok(typeof path === "string" && path.startsWith("/") && !path.startsWith("//"));
      const cookie = [...jar].map(([name, value]) => name + "=" + value).join("; ");
      const response = await call(origin, path, { ...options, headers: { ...(cookie ? { cookie } : {}), ...headers } });
      for (const header of response.cookies) {
        const [pair, ...attrs] = header.split(";").map(value => value.trim());
        const separator = pair.indexOf("=");
        assert.ok(separator > 0 && attrs.includes("Secure") && attrs.includes("Path=/"));
        const name = pair.slice(0, separator);
        if (attrs.includes("Max-Age=0")) jar.delete(name);
        else jar.set(name, pair.slice(separator + 1));
      }
      return response;
    }
    // Not mounted: no route at all. Mounted: only the live owner session gets it.
    async function portrait(expected) {
      const answer = await send("/avatars/dot.png", { headers: IMAGE });
      const status = dotPng ? expected : 404;
      assert.equal(answer.status, status);
      assert.deepEqual(answer.cookies, []);
      assert.equal(answer.headers["cache-control"], "no-store");
      if (status === 200) {
        assert.equal(answer.headers["content-type"], "image/png");
        assert.equal(Number(answer.headers["content-length"]), PORTRAIT.length);
        assert.equal(answer.headers["cross-origin-resource-policy"], "same-origin");
      } else assert.doesNotMatch(answer.headers["content-type"] ?? "", /image/);
    }
    const count = async () => (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions")).rows[0].n;

    assert.equal(await count(), "0");
    const shell = await send("/", { headers: NAV });
    assert.equal(shell.status, 200);
    assert.match(shell.text, /href="\/account"/);
    // The legacy approved scene, with its vector portraits only (no mounted image).
    for (const marker of ['id="office-lite"', 'class="locale-switch"', '<div class="avatar-bubble" aria-hidden="true">',
      'id="state-GPT"', 'id="office-clock"', "@keyframes eyesClosed"]) assert.ok(shell.text.includes(marker), marker);
    assert.equal(/<image href="\/avatars\/dot\.png"/.test(shell.text), Boolean(dotPng));
    await portrait(401);
    const account = await send("/account", { headers: NAV });
    assert.match(account.text, /href="\/auth\/google\/test-login"/);
    // The synthetic Email entry exists only with the explicit Email opt-in.
    assert.doesNotMatch(account.text, /synthetic-email-login-entry|\/auth\/email\//);
    assert.match(account.text, /id="office-entry" href="\/"/);
    assert.deepEqual((await send("/snapshot", { headers: FETCH })).body, { available: false });
    const control = await send("/auth/google/test-login", { headers: NAV });
    assert.equal(control.status, 200);
    assert.equal(jar.has(SESSION), false);
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);

    const boot = await send("/auth/google/start", { headers: FETCH });
    assert.equal(boot.status, 200);
    const started = await send("/auth/google/start", {
      method: "POST", headers: { ...FETCH, origin, "x-account-csrf": boot.body.csrf },
    });
    assert.equal(started.status, 200);
    assert.ok(started.body.location.startsWith("/auth/google/synthetic-authorize?"));
    const consent = await send(started.body.location, { headers: NAV });
    assert.equal(consent.status, 200);
    const state = consent.text.match(/name="state" value="([A-Za-z0-9_-]{43})"/)?.[1];
    assert.ok(state);
    const body = new URLSearchParams({ state }).toString();
    const granted = await send("/auth/google/synthetic-authorize", { method: "POST", body,
      headers: { ...NAV, origin, "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length) } });
    assert.equal(granted.status, 303);
    assert.ok(granted.headers.location.startsWith("/auth/google/callback?"));
    const callback = await send(granted.headers.location, { headers: NAV });
    assert.deepEqual([callback.status, callback.headers.location], [303, "/account"]);
    const token = jar.get(SESSION), csrf = jar.get(CSRF);
    assert.ok(token && csrf);
    const digest = createHash("sha256").update(token).digest("hex");
    const workspace = await send("/api/workspace", { headers: FETCH });
    assert.deepEqual([workspace.status, workspace.body], [200, runtime.expectedWorkspace]);
    assert.equal(await count(), "1");
    assert.deepEqual((await query(pool, "SELECT role FROM account_synthetic.account_memberships")).rows, [{ role: "owner" }]);

    const expected = { available: true, meeting: {
      open: true, phase: "proposal", counts: { proposal: 1, review: 0, revision: 0 },
      seats: { dot: "approved", claude: "not_requested", grok: "not_requested" },
    }, task: null, quota: [] };
    const snapshot = await send("/snapshot", { headers: FETCH });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.headers["cache-control"], "no-store");
    const { instance, checkedAt, ...display } = snapshot.body;
    assert.equal(instance, "local-account");
    assert.ok(Number.isFinite(Date.parse(checkedAt)));
    assert.deepEqual(display, expected);
    assert.deepEqual(await runtime.readMeeting(digest), expected);
    await portrait(200);
    for (const headers of [{ ...IMAGE, "sec-fetch-site": "cross-site" }, { ...IMAGE, origin: "https://foreign.invalid" },
      { ...IMAGE, "sec-fetch-dest": "iframe" }]) {
      assert.equal((await send("/avatars/dot.png", { headers })).status, dotPng ? 403 : headers.origin ? 403 : 404);
    }
    assert.equal((await send("/snapshot", { headers: { ...FETCH, origin: "https://foreign.invalid" } })).status, 403);

    // A valid viewer cookie may read the Account room but grants no Office state.
    await query(pool, "UPDATE account_synthetic.account_memberships SET role = 'viewer'");
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 200);
    const forbidden = await send("/snapshot", { headers: FETCH });
    assert.deepEqual([forbidden.status, forbidden.body], [401, { available: false }]);
    await portrait(401);

    // Pending/foreign membership and revoked membership are equally opaque.
    await query(pool, "DELETE FROM account_synthetic.account_memberships");
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 403);
    assert.equal((await send("/snapshot", { headers: FETCH })).status, 401);
    await portrait(401);
    await query(pool, `INSERT INTO account_synthetic.account_memberships VALUES
      ('test', $1, 'fixture-owner', 'owner', 1)`, [runtime.expectedWorkspace.officeId]);
    assert.equal((await send("/snapshot", { headers: FETCH })).status, 401);
    await portrait(401);
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = NULL");
    assert.equal((await send("/snapshot", { headers: FETCH })).status, 200);
    await portrait(200);

    const logout = await send("/auth/logout", { method: "POST", headers: { ...FETCH, origin, "x-account-csrf": csrf } });
    assert.equal(logout.status, 204);
    assert.ok(!jar.has(SESSION) && !jar.has(CSRF));
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);
    const reloadedOffice = await send("/", { headers: NAV });
    assert.equal(reloadedOffice.status, 200);
    const afterLogout = await send("/snapshot", { headers: FETCH });
    assert.deepEqual([afterLogout.status, afterLogout.body], [401, { available: false }]);
    const stale = await send("/snapshot", { headers: { ...FETCH, cookie: SESSION + "=" + token } });
    assert.equal(stale.status, 401);
    await portrait(401);
    assert.equal((await send("/avatars/dot.png", { headers: { ...IMAGE, cookie: SESSION + "=" + token } })).status, dotPng ? 401 : 404);
    assert.deepEqual(await runtime.readMeeting(digest), { available: false });
  } finally {
    try {
      await runtime?.close();
      await Promise.all([admin.end(), pool.end()]);
    } finally { await cluster.remove(); }
  }
});
