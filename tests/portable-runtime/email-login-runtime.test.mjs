import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { call, FETCH } from "../../cloudflare-room/test/support/account-http.mjs";
import { query } from "../../cloudflare-room/test/support/account-read-pool.mjs";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { createAccountLoginRuntime, SYNTHETIC_EMAIL } from "./account-login-runtime.mjs";

test("disposable runtime: the named synthetic Email mode signs in a pending account, never the owner", {
  skip: !process.env.ROOM_PG_BIN,
}, async () => {
  const cluster = await startCluster();
  const admin = cluster.admin();
  const pools = [cluster.pool(4)];
  const runtimes = [];
  try {
    await query(admin, "CREATE DATABASE office_synthetic_test");
    const roomSchema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of roomSchema.replace(/^\s*--.*$/gm, "").split(";").map(value => value.trim()).filter(Boolean)) await query(pools[0], sql);
    // Like the Google runtime test: a pre-rendered scene when given, never a
    // python render (the pinned runner image has no python3).
    const sceneSvg = process.env.OFFICE_PREVIEW_TEST_SCENE ? await readFile(process.env.OFFICE_PREVIEW_TEST_SCENE, "utf8") : undefined;
    // A mounted stand-in portrait: a pending Email account must never receive it.
    const dotPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4uUAAAAASUVORK5CYII=", "base64");
    const IMAGE = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" };
    const on = await createAccountLoginRuntime({ pool: pools[0], sceneSvg, signal: AbortSignal.timeout(15000), emailLogin: true, dotPng });
    runtimes.push(on);
    const origin = await on.start();
    const jar = new Map();
    const send = async (path, options = {}) => {
      const cookie = [...jar].map(([name, value]) => name + "=" + value).join("; ");
      const response = await call(origin, path, { ...options, headers: { ...(cookie ? { cookie } : {}), ...options.headers } });
      for (const header of response.cookies) {
        const [pair, ...attrs] = header.split(";").map(value => value.trim());
        assert.ok(attrs.includes("Secure") && attrs.includes("Path=/"));
        const name = pair.slice(0, pair.indexOf("="));
        if (attrs.includes("Max-Age=0")) jar.delete(name); else jar.set(name, pair.slice(pair.indexOf("=") + 1));
      }
      return response;
    };
    const post = (path, body) => {
      const text = body === undefined ? undefined : JSON.stringify(body);
      return send(path, { method: "POST", body: text, headers: { ...FETCH, origin,
        "x-account-csrf": jar.get("__Host-office-google-test"),
        ...(text ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}) } });
    };
    const NAV = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const account = await send("/account", { headers: NAV });
    assert.match(account.text, /id="synthetic-email-login-entry" href="\/auth\/email\/test-login"/);
    assert.match(account.text, /合成 Test Email/);
    assert.equal((await send("/auth/email/start", { headers: FETCH })).status, 200);
    assert.equal((await post("/auth/email/send", { email: SYNTHETIC_EMAIL })).status, 202);
    // The Email opt-in wires the shared cross-method admission: one shared slot.
    const slots = await query(pools[0], "SELECT method FROM account_synthetic.account_login_admissions");
    assert.deepEqual(slots.rows, [{ method: "email" }]);
    const box = await post("/auth/email/synthetic-mailbox");
    assert.equal(box.body.available, true);
    const done = await post("/auth/email/verify", { email: SYNTHETIC_EMAIL, code: box.body.code });
    assert.equal(done.status, 200);
    // A new pending account: not the seeded owner, no room, no Office snapshot.
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 403);
    assert.deepEqual((await send("/snapshot", { headers: FETCH })).body, { available: false });
    assert.equal((await send("/avatars/dot.png", { headers: IMAGE })).status, 401);
    const owners = await query(pools[0], "SELECT account_id FROM account_synthetic.account_memberships");
    assert.deepEqual(owners.rows, [{ account_id: "fixture-owner" }]);
    const logout = await send("/auth/logout", { method: "POST", headers: { ...FETCH, origin,
      "x-account-csrf": jar.get("__Host-office-csrf-test") } });
    assert.equal(logout.status, 204);
    assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);
    assert.equal((await send("/avatars/dot.png", { headers: IMAGE })).status, 401);
  } finally {
    await Promise.allSettled(runtimes.map(runtime => runtime.close()));
    await Promise.allSettled([admin, ...pools].map(pool => pool.end()));
    await cluster.remove();
  }
});

test("disposable runtime: one browser switching methods keeps one signed bootstrap and one shared admission", {
  skip: !process.env.ROOM_PG_BIN,
}, async () => {
  const cluster = await startCluster();
  const admin = cluster.admin();
  const pool = cluster.pool(4);
  let runtime;
  try {
    await query(admin, "CREATE DATABASE office_synthetic_test");
    const roomSchema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of roomSchema.replace(/^\s*--.*$/gm, "").split(";").map(value => value.trim()).filter(Boolean)) await query(pool, sql);
    const sceneSvg = process.env.OFFICE_PREVIEW_TEST_SCENE ? await readFile(process.env.OFFICE_PREVIEW_TEST_SCENE, "utf8") : undefined;
    runtime = await createAccountLoginRuntime({ pool, sceneSvg, signal: AbortSignal.timeout(15000), emailLogin: true });
    const origin = await runtime.start();
    const browserFor = () => {
      const jar = new Map();
      const send = async (path, options = {}) => {
        const cookie = [...jar].map(([name, value]) => name + "=" + value).join("; ");
        const response = await call(origin, path, { ...options, headers: { ...(cookie ? { cookie } : {}), ...options.headers } });
        for (const header of response.cookies) {
          const [pair, ...attrs] = header.split(";").map(value => value.trim());
          assert.ok(attrs.includes("Secure") && attrs.includes("Path=/"));
          const name = pair.slice(0, pair.indexOf("="));
          if (attrs.includes("Max-Age=0")) jar.delete(name); else jar.set(name, pair.slice(pair.indexOf("=") + 1));
        }
        return response;
      };
      const post = (path, body) => {
        const text = body === undefined ? undefined : JSON.stringify(body);
        return send(path, { method: "POST", body: text, headers: { ...FETCH, origin,
          "x-account-csrf": jar.get("__Host-office-google-test"),
          ...(text ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}) } });
      };
      return { jar, send, post };
    };
    const rows = async () => (await query(pool, "SELECT method FROM account_synthetic.account_login_admissions ORDER BY method")).rows.map(row => row.method);
    const challenges = async () => (await query(pool, "SELECT count(*)::int AS n FROM account_synthetic.account_email_challenges")).rows[0].n * 1;

    // Google start, then Email start: the same signed value, not reissued or extended.
    const a = browserFor();
    const g = await a.send("/auth/google/start", { headers: FETCH });
    assert.equal(g.status, 200);
    assert.equal(g.cookies.length, 1);
    const e = await a.send("/auth/email/start", { headers: FETCH });
    assert.equal(e.status, 200);
    assert.equal(e.body.csrf, g.body.csrf);
    assert.equal(e.cookies.length, 0);
    assert.equal((await a.post("/auth/google/start")).status, 200);
    assert.deepEqual(await rows(), ["google"]);
    // The same digest is now bound to Google: Email is refused by the shared gate,
    // the answer is still the uniform 202, and nothing shared or challenge is written.
    assert.equal((await a.post("/auth/email/send", { email: SYNTHETIC_EMAIL })).status, 202);
    assert.equal((await a.post("/auth/email/synthetic-mailbox")).body.available, false);
    assert.deepEqual(await rows(), ["google"]);
    assert.equal(await challenges(), 0);

    // Reverse: Email start, then Google start, on a new browser.
    const b = browserFor();
    const e2 = await b.send("/auth/email/start", { headers: FETCH });
    const g2 = await b.send("/auth/google/start", { headers: FETCH });
    assert.equal(g2.body.csrf, e2.body.csrf);
    assert.equal(g2.cookies.length, 0);
    assert.notEqual(g2.body.csrf, g.body.csrf);
    assert.equal((await b.post("/auth/email/send", { email: SYNTHETIC_EMAIL })).status, 202);
    assert.deepEqual(await rows(), ["email", "google"]);
    assert.equal(await challenges(), 1);
    const refused = await b.post("/auth/google/start");
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "login_in_progress");
    assert.deepEqual(await rows(), ["email", "google"]);
    // Email resend on the same browser stays on its own method.
    assert.equal((await b.post("/auth/email/send", { email: SYNTHETIC_EMAIL })).status, 202);
    assert.ok((await rows()).every(method => method === "email" || method === "google"));
    const box = await b.post("/auth/email/synthetic-mailbox");
    assert.equal(box.body.available, true);
    // A mailbox read from another browser sees nothing; a bad code signs nobody in.
    assert.equal((await a.post("/auth/email/synthetic-mailbox")).body.available, false);
    const wrong = String((Number(box.body.code) + 1) % 10 ** box.body.code.length).padStart(box.body.code.length, "0");
    assert.notEqual((await b.post("/auth/email/verify", { email: SYNTHETIC_EMAIL, code: wrong })).status, 200);
    // An unsigned or forged cookie is never reused: a fresh value is issued.
    const c = browserFor();
    c.jar.set("__Host-office-google-test", "A".repeat(43));
    const fresh = await c.send("/auth/email/start", { headers: FETCH });
    assert.equal(fresh.cookies.length, 1);
    assert.notEqual(fresh.body.csrf, "A".repeat(43));

    // Shared cap (8 across both methods): fill with Google openings from new browsers.
    let opened = (await rows()).length;
    while (opened < 8) {
      const other = browserFor();
      await other.send("/auth/google/start", { headers: FETCH });
      assert.equal((await other.post("/auth/google/start")).status, 200);
      opened += 1;
    }
    const capped = browserFor();
    await capped.send("/auth/email/start", { headers: FETCH });
    assert.equal((await capped.post("/auth/email/send", { email: SYNTHETIC_EMAIL })).status, 202);
    assert.equal((await capped.post("/auth/email/synthetic-mailbox")).body.available, false);
    const cappedGoogle = browserFor();
    await cappedGoogle.send("/auth/google/start", { headers: FETCH });
    assert.equal((await cappedGoogle.post("/auth/google/start")).status, 429);
    assert.equal((await rows()).length, 8);
  } finally {
    await runtime?.close();
    await Promise.allSettled([admin, pool].map(item => item.end()));
    await cluster.remove();
  }
});

test("disposable runtime: the network-none smoke walks Google owner then synthetic Email pending", {
  skip: !process.env.ROOM_PG_BIN,
}, async () => {
  const { smokeAccountLogin, smokeEmailLogin } = await import("./account-login.mjs");
  const cluster = await startCluster();
  const admin = cluster.admin();
  const pool = cluster.pool(4);
  let runtime;
  try {
    await query(admin, "CREATE DATABASE office_synthetic_test");
    const roomSchema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of roomSchema.replace(/^\s*--.*$/gm, "").split(";").map(value => value.trim()).filter(Boolean)) await query(pool, sql);
    const sceneSvg = process.env.OFFICE_PREVIEW_TEST_SCENE ? await readFile(process.env.OFFICE_PREVIEW_TEST_SCENE, "utf8") : undefined;
    runtime = await createAccountLoginRuntime({ pool, sceneSvg, signal: AbortSignal.timeout(15000), emailLogin: true });
    const origin = await runtime.start();
    const signal = AbortSignal.timeout(15000);
    await smokeAccountLogin({ runtime, origin, signal });
    await smokeEmailLogin({ runtime, origin, email: SYNTHETIC_EMAIL, signal });
    const owners = await query(pool, "SELECT account_id FROM account_synthetic.account_memberships");
    assert.deepEqual(owners.rows, [{ account_id: "fixture-owner" }]);
  } finally {
    await runtime?.close();
    await Promise.allSettled([admin, pool].map(item => item.end()));
    await cluster.remove();
  }
});
