// Real local workerd and D1 acceptance for login admission: two Worker isolates on
// one database. Synthetic identities; Google is intercepted; no remote resource.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://configured-account.test";
const path = origin + "/auth/google/start";
const callback = origin + "/auth/google/callback";
const rootPath = fileURLToPath(new URL("../", import.meta.url));
const LIMIT = 5;

test("Account login admission across two isolates and one local D1", async t => {
  const script = (await build({
    stdin: {
      resolveDir: rootPath, sourcefile: "admission-isolate-marker.mjs",
      contents: `
        import account from "./src/account-test-worker.mjs";
        let isolate;
        export default { async fetch(request, env) {
          isolate ??= crypto.randomUUID();
          const response = await account.fetch(request, env);
          const headers = new Headers(response.headers);
          headers.set("X-Admission-Test-Isolate", isolate);
          return new Response(response.body, { status: response.status, headers });
        } };
      `,
    },
    bundle: true, write: false, format: "esm",
  })).outputFiles[0].text;
  const outbound = [];
  // Every exchange fails, which is the case that used to allow endless retries.
  const fakeGoogle = async request => {
    outbound.push(request.url);
    return new Response("synthetic refusal", { status: 400 });
  };
  const bindings = {
    ACCOUNT_PROFILE: "configured-test", ACCOUNT_ENABLED: "1", ACCOUNT_ENVIRONMENT: "test", ACCOUNT_TEST_ORIGIN: origin,
    ACCOUNT_GOOGLE_CLIENT_ID: "synthetic-configured.apps.googleusercontent.com",
    ACCOUNT_GOOGLE_CLIENT_SECRET: "synthetic-configured-secret",
  };
  const worker = (name, limit) => ({
    name, rootPath, script, modules: true, compatibilityDate: "2026-12-30", outboundService: fakeGoogle,
    bindings: limit === undefined ? bindings : { ...bindings, ACCOUNT_LOGIN_ADMISSION_LIMIT: limit },
    d1Databases: { ACCOUNT_DB: "account-admission-local" },
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    // Register the synthetic hostname with Miniflare's ingress Origin guard.
    // getWorker(name) still dispatches directly to the named worker.
    workers: [{ ...worker("a", String(LIMIT)), routes: ["configured-account.test/*"] },
      worker("b", String(LIMIT)), worker("unset", undefined)],
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("ACCOUNT_DB", "a");
  for (const file of ["0001_account_workspace.sql", "0002_google_login.sql", "0007_login_admission.sql"]) {
    const text = await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8");
    await db.batch(text.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  }
  const isolates = [await mf.getWorker("a"), await mf.getWorker("b")];
  const count = async table => (await db.prepare("SELECT COUNT(*) AS n FROM " + table).first()).n;
  const stored = async () => [await count("account_google_logins"), await count("account_login_admissions")];
  const clear = () => db.batch(["account_google_logins", "account_login_admissions"].map(table => db.prepare("DELETE FROM " + table)));
  const bootstrap = async (entry = isolates[0]) => {
    const response = await entry.fetch(path);
    assert.equal(response.status, 200);
    const { csrf } = await response.json();
    return {
      csrf, cookie: response.headers.getSetCookie()[0].split(";")[0],
      marker: response.headers.get("X-Admission-Test-Isolate"),
    };
  };
  const start = (device, entry = isolates[0]) => entry.fetch(path, {
    method: "POST",
    headers: { Origin: origin, Cookie: device.cookie, "X-Account-CSRF": device.csrf, Accept: "application/json" },
  });

  await t.test("12 anonymous GETs write nothing and call nobody", async () => {
    const devices = await Promise.all(Array.from({ length: 12 }, (_, index) => bootstrap(isolates[index % 2])));
    assert.notEqual(devices[0].marker, devices[1].marker);
    assert.deepEqual(await stored(), [0, 0]);
    assert.deepEqual(outbound, []);
  });

  await t.test("12 valid POSTs over two isolates admit exactly the global limit", async () => {
    // Obtain all signed cookies on a, then submit alternating requests to a
    // and b. Each isolate competes for the same D1 admission budget.
    const devices = await Promise.all(Array.from({ length: 12 }, () => bootstrap()));
    const b = await bootstrap(isolates[1]);
    assert.ok(devices[0].marker && b.marker);
    assert.notEqual(devices[0].marker, b.marker);
    const results = await Promise.all(devices.map((device, index) => start(device, isolates[index % 2])));
    assert.deepEqual(results.map(result => result.headers.get("X-Admission-Test-Isolate")),
      devices.map((device, index) => index % 2 === 0 ? device.marker : b.marker));
    assert.deepEqual(results.map(result => result.status).sort(), [...Array(LIMIT).fill(200), ...Array(12 - LIMIT).fill(429)]);
    assert.deepEqual(await stored(), [LIMIT, LIMIT]);
    assert.deepEqual(outbound, []);
    await clear();
  });

  await t.test("forged, altered and unlimited starts write nothing", async () => {
    const device = await bootstrap();
    for (const headers of [
      { Origin: "https://configured-account.test:8443", "X-Account-CSRF": device.csrf },
      { Origin: origin, "X-Account-CSRF": "wrong" },
    ]) {
      const denied = await isolates[1].fetch(path, { method: "POST", headers: { Cookie: device.cookie, ...headers } });
      assert.equal(denied.status, 403);
      assert.ok(denied.headers.get("X-Admission-Test-Isolate"), "denial came from the Account Worker");
    }
    const altered = device.csrf.slice(0, -5) + (device.csrf.at(-5) === "A" ? "B" : "A") + device.csrf.slice(-4);
    for (const value of ["a".repeat(43), altered]) {
      const forged = { csrf: value, cookie: "__Host-office-google-test=" + value };
      assert.equal((await start(forged)).status, 409);
    }
    assert.equal((await start(device, await mf.getWorker("unset"))).status, 503);
    assert.deepEqual(await stored(), [0, 0]);
  });

  await t.test("failed exchanges cannot loop past the limit", async () => {
    const device = await bootstrap();
    let started = 0;
    for (let attempt = 0; attempt < LIMIT + 3; attempt++) {
      const response = await start(device, isolates[attempt % 2]);
      if (response.status !== 200) {
        assert.equal(response.status, 429);
        continue;
      }
      started++;
      const state = new URL((await response.json()).location).searchParams.get("state");
      await isolates[0].fetch(callback + "?" + new URLSearchParams({ state, code: "synthetic" }),
        { headers: { Cookie: device.cookie }, redirect: "manual" });
    }
    assert.equal(started, LIMIT);
    assert.equal(outbound.length, LIMIT);
    assert.equal(await count("accounts"), 0);
    await clear();
  });

  await t.test("a spent generation cannot be allocated again", async () => {
    const device = await bootstrap();
    assert.equal((await start(device)).status, 200);
    assert.equal((await start(device, isolates[1])).status, 409);
    await db.prepare("UPDATE account_google_logins SET session_hash='spent', state_hash=NULL, claimed=0").run();
    assert.equal((await start(device)).status, 409);
    assert.equal((await isolates[1].fetch(path, { headers: { Cookie: device.cookie } })).status, 409);
    assert.deepEqual(await stored(), [1, 1]);
  });
});
