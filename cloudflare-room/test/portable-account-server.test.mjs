// The HTTP adapter over real loopback with the services on in-memory tables.
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import test from "node:test";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { IDLE_MS } from "../src/account-workspace-read.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, OK, SCOPE, call, csrf, get, logout, seedHttp, token, tokenHash, unintended } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

async function world(overrides = {}) {
  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => NOW, enabled: true };
  const services = {
    reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }),
  };
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE, ...services, ...overrides });
  const origin = await server.start();
  return { driver, server, origin, services };
}
async function using(overrides, run) {
  const w = await world(overrides);
  try { await run(w); } finally { await w.server.close(); }
}
const idle = async (driver, name) => (await driver.session(tokenHash(name))).idle_expires_at;
const revoked = async (driver, name) => (await driver.session(tokenHash(name))).revoked_at;

test("off by default: every route is 404 and no service is needed or called", async () => {
  for (const enabled of [undefined, false, "true", 1]) {
    const server = createPortableAccountServer({ enabled });
    const origin = await server.start();
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    for (const answer of [await get(origin, "one"), await logout(origin, "one")]) {
      assert.deepEqual([answer.status, answer.body, answer.cookies], [404, { error: "not_found" }, []]);
    }
    await server.close();
    await assert.rejects(get(origin, "one"));
  }
  for (const change of [{ scope: undefined }, { scope: { officeId: "office-a", roomId: "" } }, { reader: {} },
    { requestTimeoutMs: 0 }]) {
    assert.throws(() => createPortableAccountServer({ enabled: true, scope: SCOPE, reader: { readSession() {} },
      refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} }, ...change }), TypeError);
  }
});

test("a malformed cookie or CSRF value reaches no service", async () => {
  const reached = () => assert.fail("A service was called");
  await using({ reader: { readSession: reached }, refresher: { readWorkspaceAndRefresh: reached },
    logouter: { logout: reached } }, async ({ origin }) => {
    const cookie = "__Host-office-account-test=";
    for (const value of ["", "short", token("one") + "x", token("one").slice(1), "!".repeat(43)]) {
      assert.equal((await get(origin, null, { headers: { cookie: cookie + value } })).status, 401, value);
    }
    for (const proof of ["", "short", csrf("one") + "x", "!".repeat(43)]) {
      assert.equal((await logout(origin, "nobody", { proof })).status, 403, proof);
    }
  });
});

test("only the IPv4 loopback address listens", () => using({}, async ({ origin }) => {
  const others = Object.values(networkInterfaces()).flat()
    .filter(address => address.family === "IPv4" && !address.internal).map(address => address.address);
  for (const host of ["::1", ...others]) {
    const socket = connect({ host, port: Number(new URL(origin).port) });
    try {
      await assert.rejects(once(socket, "connect"), undefined, host);
    } finally {
      socket.destroy();
    }
  }
}));

test("an approved session reads its room and is extended; the account is never taken from the request", () =>
  using({}, async ({ driver, origin }) => {
    const answer = await get(origin, "one", { headers: { origin } });
    assert.deepEqual([answer.status, answer.body, answer.cookies], [200, OK, []]);
    assert.equal(answer.headers["cache-control"], "no-store");
    assert.equal(await idle(driver, "one"), NOW + IDLE_MS);
    assert.equal((await get(origin, "two", { path: "/api/workspace?officeId=office-a&roomId=room-a" })).status, 200);
    const forged = await get(origin, "other", { headers: { "x-account-id": "viewer", "x-account": "viewer" } });
    assert.deepEqual([forged.status, forged.body], [403, { error: "forbidden" }]);
    assert.equal(await idle(driver, "other"), NOW + 1000);
  }));

test("another room, a repeated or extra parameter or another spelling is forbidden and writes nothing", () =>
  using({}, async ({ driver, origin }) => {
    const before = await driver.dump();
    for (const query of ["officeId=office-b&roomId=room-b", "officeId=office-a", "roomId=room-a",
      "officeId=office-a&roomId=room-a&roomId=room-a", "roomId=room-a&officeId=office-a",
      "officeId=office-a&roomId=room-a&accountId=viewer", "officeId=office%2Da&roomId=room-a", ""]) {
      assert.equal((await get(origin, "one", { path: "/api/workspace?" + query })).status, 403, query);
      assert.equal((await get(origin, "nobody", { path: "/api/workspace?" + query })).status, 401, query);
    }
    assert.deepEqual(await driver.dump(), before);
  }));

test("host, origin, path, method, body and cookie are exact", () => using({}, async ({ driver, origin }) => {
  const before = await driver.dump();
  const port = new URL(origin).port;
  const cookie = "__Host-office-account-test=" + token("one");
  const cases = [
    [403, "/api/workspace", { as: "one", headers: { host: "localhost:" + port } }],
    [403, "/api/workspace", { as: "one", headers: { host: "127.0.0.1" } }],
    [403, "/api/workspace", { as: "one", headers: { origin: "http://evil.invalid" } }],
    [403, "/api/workspace", { as: "one", headers: { origin: "null" } }],
    [404, "/api/workspace/", { as: "one" }], [404, "/API/workspace", { as: "one" }], [404, "/", { as: "one" }],
    [404, "/auth/logout?x=1", { method: "POST", as: "one" }],
    [405, "/api/workspace", { method: "POST", as: "one" }], [405, "/auth/logout", { as: "one" }],
    [400, "/api/workspace", { as: "one", headers: { "content-length": "2" }, body: "{}" }],
    [401, "/api/workspace", {}],
    [401, "/api/workspace", { headers: { cookie: cookie + "; " + cookie } }],
    [401, "/api/workspace", { headers: { cookie: cookie + "x" } }],
    [401, "/api/workspace", { headers: { cookie: "other=" + token("one") } }],
    [401, "/api/workspace", { headers: { cookie: cookie.slice(0, -1) } }],
  ];
  for (const [status, path, options] of cases) {
    const answer = await call(origin, path, { ...options, headers: { origin, ...options.headers } });
    assert.deepEqual([answer.status, answer.cookies], [status, []], path + JSON.stringify(options));
  }
  assert.deepEqual(await driver.dump(), before);
  assert.equal((await call(origin, "/api/workspace", { headers: { origin, cookie: "a=1; " + cookie + " ; b=2" } })).status, 200);
}));

test("an unintended request with a valid cookie calls no service and extends nothing", async () => {
  let calls = 0;
  const w = await world();
  await w.server.close();
  const counted = (service, method) => ({ [method]: input => { calls++; return service[method](input); } });
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE,
    reader: counted(w.services.reader, "readSession"),
    refresher: counted(w.services.refresher, "readWorkspaceAndRefresh"),
    logouter: counted(w.services.logouter, "logout") });
  const origin = await server.start();
  try {
    const before = await w.driver.dump();
    for (const headers of unintended(origin)) {
      const read = await call(origin, "/api/workspace", { as: "one", headers });
      assert.deepEqual([read.status, read.body, read.cookies], [403, { error: "forbidden" }, []], JSON.stringify(headers));
      const end = await call(origin, "/auth/logout", { method: "POST", as: "one",
        headers: { "x-account-csrf": csrf("one"), ...headers } });
      // A POST with the Origin and no metadata is the programmatic client.
      assert.deepEqual([end.status, end.cookies], [403, []], JSON.stringify(headers));
    }
    assert.equal((await call(origin, "/api/workspace", { as: "one", headers: { ...FETCH,
      origin: "http://evil.invalid" } })).status, 403);
    assert.equal(calls, 0);
    assert.deepEqual(await w.driver.dump(), before);
    // The same session, asked for on purpose: a browser's same-origin fetch.
    const answer = await call(origin, "/api/workspace", { as: "one", headers: FETCH });
    assert.deepEqual([answer.status, answer.body], [200, OK]);
    assert.equal(await idle(w.driver, "one"), NOW + IDLE_MS);
    for (const [name, headers] of [["two", { ...FETCH, "sec-fetch-mode": "same-origin", origin }],
      ["two", { origin }]]) {
      assert.equal((await call(origin, "/api/workspace", { as: name, headers })).status, 200);
    }
    // Logout still needs the Origin and the proof, metadata or not.
    for (const headers of [{ ...FETCH, "x-account-csrf": csrf("one") }, { ...FETCH, origin }]) {
      assert.equal((await call(origin, "/auth/logout", { method: "POST", as: "one", headers })).status, 403);
    }
    assert.equal((await logout(origin, "one", { headers: FETCH })).status, 204);
  } finally {
    await server.close();
  }
});

test("active requests and connections are bounded", async () => {
  for (const change of [{ maxActive: 0 }, { maxActive: 257 }, { maxConnections: 0 }, { maxConnections: 1.5 }]) {
    assert.throws(() => createPortableAccountServer({ ...change }), TypeError);
  }
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  await using({ reader: { readSession: () => { calls++; return gate; } }, maxActive: 2, requestTimeoutMs: 80 },
    async ({ origin }) => {
      const held = [get(origin, "one"), get(origin, "one")];
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal((await get(origin, "two")).status, 503);
      assert.deepEqual((await Promise.all(held)).map(answer => answer.status), [503, 503]);
      // Answered, but the work has not settled: still counted.
      assert.equal((await get(origin, "two")).status, 503);
      assert.equal(calls, 2);
      release(null);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal((await get(origin, "two")).status, 401);
    });
  await using({ maxConnections: 1 }, async ({ origin }) => {
    const socket = connect({ host: "127.0.0.1", port: Number(new URL(origin).port) });
    socket.on("error", () => {});
    try {
      await once(socket, "connect");
      await assert.rejects(get(origin, "one"));
    } finally {
      socket.destroy();
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await get(origin, "one")).status, 200);
  });
});

test("logout needs the exact Origin and CSRF proof, and clears cookies only when done", () =>
  using({}, async ({ driver, origin }) => {
    for (const [status, options] of [[403, { proof: csrf("two") }], [403, { proof: "short" }], [403, { proof: "" }],
      [403, { headers: { origin: "http://127.0.0.1:1" } }]]) {
      const answer = await logout(origin, "one", options);
      assert.deepEqual([answer.status, answer.cookies], [status, []]);
    }
    const noOrigin = await call(origin, "/auth/logout", { method: "POST", as: "one", headers: { "x-account-csrf": csrf("one") } });
    assert.deepEqual([noOrigin.status, noOrigin.cookies], [403, []]);
    assert.equal(await revoked(driver, "one"), null);
    const done = await logout(origin, "one");
    assert.deepEqual([done.status, done.text], [204, ""]);
    assert.deepEqual(done.cookies, [
      "__Host-office-account-test=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
      "__Host-office-csrf-test=; Path=/; Max-Age=0; Secure; SameSite=Lax"]);
    assert.equal(await revoked(driver, "one"), NOW);
    for (const answer of [await get(origin, "one"), await logout(origin, "one")]) {
      assert.deepEqual([answer.status, answer.cookies], [401, []]);
    }
    assert.deepEqual([(await get(origin, "two")).status, await revoked(driver, "two")], [200, null]);
  }));

test("an unknown, failed or slow outcome is 503 with no cookie change and nothing revealed", async () => {
  const secret = () => Promise.reject(new Error("password=synthetic " + tokenHash("one") + " office-a"));
  const hang = () => new Promise(() => {});
  for (const broken of [secret, hang, async () => undefined, async () => ({ status: "surprise" })]) {
    await using({ logouter: { logout: broken }, refresher: { readWorkspaceAndRefresh: broken }, requestTimeoutMs: 100 },
      async ({ origin }) => {
        for (const answer of [await get(origin, "one"), await logout(origin, "one")]) {
          assert.deepEqual([answer.status, answer.body, answer.cookies], [503, { error: "unavailable" }, []]);
        }
      });
  }
  await using({ reader: { readSession: secret } }, async ({ origin }) => {
    assert.equal((await logout(origin, "one")).text, '{"error":"unavailable"}');
  });
});

test("a request given up does not start the write", () => {
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  return using({ reader: { readSession: () => gate }, logouter: { logout: async () => { calls++; return {}; } },
    requestTimeoutMs: 50 }, async ({ origin }) => {
    assert.equal((await logout(origin, "one")).status, 503);
    release({ accountId: "viewer" });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 0);
  });
});

test("Account UI is opt-in and requires the Account server to be enabled", async () => {
  for (const flags of [{}, { uiPreview: "true" }, { enabled: false, uiPreview: true }]) {
    await using(flags, async ({ origin }) => {
      for (const path of ["/account", "/account/style.css", "/account/app.js"]) {
        assert.equal((await call(origin, path)).status, 404);
      }
    });
  }
});

test("local UI serves existing assets and uses the same-origin session and CSRF routes", () =>
  using({ uiPreview: true }, async ({ driver, origin }) => {
    const before = await driver.dump();
    const nav = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const page = await call(origin, "/account", { headers: nav });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /^text\/html/);
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.equal(page.headers["set-cookie"], undefined);
    const html = page.text;
    assert.match(html, /data-profile="local-preview"/);
    assert.match(html, /Google 登入、Email 驗證和帳號連結目前無法使用/);
    assert.match(html, /id="signed-out" hidden/);
    assert.match(html, /src="\/account\/app.js"/);
    assert.match(html, /href="\/account\/style.css"/);

    for (const [path, dest, mode, type] of [
      ["/account/style.css", "style", "no-cors", "text/css"],
      ["/account/app.js", "script", "cors", "text/javascript"],
    ]) {
      const asset = await call(origin, path, { headers: {
        "sec-fetch-site": "same-origin", "sec-fetch-mode": mode, "sec-fetch-dest": dest,
      } });
      assert.equal(asset.status, 200);
      assert.ok(asset.headers["content-type"].startsWith(type));
      assert.equal(asset.headers["x-content-type-options"], "nosniff");
      const source = asset.text;
      if (dest === "script") {
        assert.match(source, /fetch\("\/api\/workspace"\)/);
        assert.match(source, /post\("\/auth\/logout", csrf\)/);
        assert.match(source, /localPreview \|\| state !== "signedOut"/);
      }
    }

    for (const [path, status, options] of [
      ["/account", 403, { headers: { ...nav, "sec-fetch-dest": "iframe" } }],
      ["/account", 403, { headers: { origin: "https://foreign.invalid" } }],
      ["/account", 403, { headers: { host: "localhost:" + new URL(origin).port } }],
      ["/account", 405, { method: "POST" }],
      ["/account?x=1", 404, {}],
      ["/account/app.js", 403, { headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors", "sec-fetch-dest": "script" } }],
      ["/auth/google/start", 404, {}],
      ["/auth/email/start", 404, { method: "POST" }],
      ["/auth/link/status", 404, {}],
    ]) assert.equal((await call(origin, path, options)).status, status, path);
    assert.deepEqual(await driver.dump(), before);

    assert.equal((await call(origin, "/api/workspace", { headers: FETCH })).status, 401);
    assert.deepEqual((await call(origin, "/api/workspace", { as: "one", headers: FETCH })).body, OK);
    assert.equal((await logout(origin, "one", { proof: csrf("two"), headers: FETCH })).status, 403);
    const result = await logout(origin, "one", { headers: FETCH });
    assert.equal(result.status, 204);
    assert.ok(result.cookies.every(cookie => /; Secure/.test(cookie)));
    assert.equal((await call(origin, "/api/workspace", { as: "one", headers: FETCH })).status, 401);
  }));

test("explicit Office shell shares the Account origin without granting snapshot access", () =>
  using({ uiPreview: true, officeShell: true }, async ({ driver, origin }) => {
    const before = await driver.dump();
    const nav = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const shell = await call(origin, "/", { headers: nav });
    assert.equal(shell.status, 200);
    assert.match(shell.text, /<svg [\s\S]*id="svg-stage"/);
    assert.match(shell.text, /href="\/account"/);
    assert.match(shell.text, /src="\/preview.js"/);
    assert.match(shell.text, /src="\/office_motion.js"/);
    assert.doesNotMatch(shell.text, /__OFFICE_SCENE__|Synthetic A/);
    assert.deepEqual(shell.cookies, []);
    assert.equal(shell.headers["cache-control"], "no-store");
    assert.equal(shell.headers["referrer-policy"], "no-referrer");
    assert.match(shell.headers["content-security-policy"], /frame-ancestors 'none'/);

    for (const path of ["/preview.js", "/office_motion.js"]) {
      const asset = await call(origin, path, { headers: { ...FETCH, "sec-fetch-dest": "script" } });
      assert.equal(asset.status, 200, path);
      assert.match(asset.headers["content-type"], /^text\/javascript/);
      assert.equal(asset.headers["x-content-type-options"], "nosniff");
      assert.ok(asset.text.length > 1000);
      assert.equal((await call(origin, path, { headers: {
        ...FETCH, "sec-fetch-dest": "script", "sec-fetch-site": "same-site",
      } })).status, 403);
    }
    assert.equal((await call(origin, "/account", { headers: { ...nav, "sec-fetch-site": "same-origin" } })).status, 200);
    for (const as of [undefined, "one", "other"]) {
      const snapshot = await call(origin, "/snapshot", { as, headers: FETCH });
      assert.deepEqual([snapshot.status, snapshot.body, snapshot.cookies], [401, { available: false }, []]);
    }
    for (const [path, status, options] of [
      ["/", 403, { headers: { host: "localhost:" + new URL(origin).port } }],
      ["/", 403, { headers: { ...nav, "sec-fetch-dest": "iframe" } }],
      ["/", 405, { method: "POST" }],
      ["/?office=a", 404, {}],
      ["/preview.js?x=1", 404, {}],
      ["/%70review.js", 404, {}],
      ["/snapshot?roomId=room-a", 404, {}],
      ["/snapshot", 403, { as: "one", headers: { ...FETCH, origin: "https://other.invalid" } }],
      ["/snapshot", 403, { as: "one", headers: { ...FETCH, "sec-fetch-site": "same-site" } }],
    ]) assert.equal((await call(origin, path, options)).status, status, path);
    assert.deepEqual(await driver.dump(), before);

    assert.deepEqual((await get(origin, "one")).body, OK);
    assert.equal((await logout(origin, "one")).status, 204);
    assert.equal((await get(origin, "one")).status, 401);
  }));

test("Office shell stays off without both explicit UI flags", async () => {
  for (const options of [{ officeShell: true }, { uiPreview: true }, { uiPreview: true, officeShell: "true" }]) {
    await using(options, async ({ origin }) => {
      for (const path of ["/", "/preview.js", "/office_motion.js", "/snapshot"]) {
        assert.equal((await call(origin, path)).status, 404);
      }
    });
  }
});

test("snapshot opt-in passes only the session digest to the matching owner reader", async () => {
  const scope = { ...SCOPE, environment: "test" };
  const calls = [];
  const ownerSnapshot = { scope, async read(tokenHash) {
    calls.push(tokenHash);
    return { available: true, meeting: { open: true, phase: "proposal", counts: { proposal: 1 }, seats: {} },
      task: { hidden: true }, quota: [{ hidden: true }], secret: "never forwarded" };
  } };
  await using({ uiPreview: true, officeShell: true, ownerSnapshot }, async ({ driver, origin }) => {
    const before = await driver.dump();
    for (const [path, status, options] of [
      ["/snapshot", 401, { headers: FETCH }],
      ["/snapshot", 403, { as: "one", headers: { ...FETCH, origin: "https://foreign.invalid" } }],
      ["/snapshot", 403, { as: "one", headers: { ...FETCH, "sec-fetch-site": "same-site" } }],
      ["/snapshot?roomId=room-b", 404, { as: "one", headers: FETCH }],
    ]) assert.equal((await call(origin, path, options)).status, status);
    assert.deepEqual(calls, []);
    const result = await call(origin, "/snapshot", { headers: FETCH, as: "one" });
    assert.equal(result.status, 200);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.deepEqual(calls, [tokenHash("one")]);
    assert.equal(result.body.meeting.counts.proposal, 1);
    assert.deepEqual([result.body.task, result.body.quota, result.body.secret], [null, [], undefined]);
    assert.deepEqual(await driver.dump(), before);
  });
  assert.throws(() => createPortableAccountServer({ enabled: true, officeShell: true, uiPreview: true,
    scope: SCOPE, ownerSnapshot: { ...ownerSnapshot, scope: { ...scope, roomId: "room-b" } } }), /fixed test scope/);
});
