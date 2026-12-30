import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { storeVerifiedLinkProof } from "../src/account-link.mjs";

const origin = "https://account-test.invalid";
const cookie = "__Host-office-account-test";
const linkCookie = "__Host-office-link-test";
const opaque = value => createHash("sha256").update("local fixture:" + value).digest("base64url");
const hash = value => createHash("sha256").update(value).digest("hex");
const google = sub => ({ provider: "google", issuer: "https://accounts.google.com", subject: sub });
const email = user => ({ provider: "email", issuer: "email", subject: user + "@account.invalid" });

test("local Account link D1 transaction through Worker routes", async t => {
  const rootPath = fileURLToPath(new URL("../", import.meta.url));
  const script = (await build({ entryPoints: [rootPath + "src/account-worker.mjs"], bundle: true, write: false, format: "esm" })).outputFiles[0].text;
  const flags = { ACCOUNT_ENABLED: "1", ACCOUNT_LOCAL_FIXTURE: "synthetic", ACCOUNT_ENVIRONMENT: "test" };
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: ["account", "off", "foreign"].map(name => ({
      name, rootPath, script, modules: true, compatibilityDate: "2026-12-17",
      routes: name === "account" ? ["account-test.invalid/*"] : [],
      bindings: { ...flags, ACCOUNT_LINK_ENABLED: name === "off" ? "0" : "1",
        ACCOUNT_ENVIRONMENT: name === "foreign" ? "production" : "test" },
      d1Databases: { ACCOUNT_DB: "account-link-synthetic" },
    })),
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("ACCOUNT_DB", "account");
  const worker = await mf.getWorker("account");
  for (const name of ["0001_account_workspace.sql", "0004_account_link.sql"]) {
    const sql = await readFile(new URL("../migrations/account/" + name, import.meta.url), "utf8");
    await db.batch(sql.split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }

  const until = Date.now() + 180_000;
  async function seed(id, identity) {
    const account = "account-" + id;
    const makeDevice = suffix => ({ token: opaque(id + suffix), csrf: opaque(id + suffix + "csrf"), account });
    const devices = [makeDevice("first"), makeDevice("second")];
    await db.batch([
      db.prepare("INSERT INTO accounts VALUES ('test', ?, NULL)").bind(account),
      db.prepare("INSERT INTO account_identities VALUES ('test', ?, ?, ?, ?)").bind(identity.provider, identity.issuer, identity.subject, account),
      ...devices.map(({ token, csrf }) => db.prepare("INSERT INTO account_sessions VALUES ('test', ?, ?, ?, ?, ?, NULL)")
        .bind(hash(token), account, hash(csrf), until, until - 1000)),
    ]);
    return devices;
  }
  const route = (path, device, txn, headers = {}, entry = worker) => entry.fetch(origin + "/auth/link/" + path, {
    method: "POST", headers: {
      Cookie: [device && cookie + "=" + device.token, txn && linkCookie + "=" + txn.browser].filter(Boolean).join("; "),
      Origin: origin, "X-Account-CSRF": device?.csrf ?? "", "X-Account-Link": txn?.link ?? "", ...headers,
    },
  });
  async function begin(device) {
    const response = await route("start", device);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.match(response.headers.getSetCookie()[0], /Secure; HttpOnly; SameSite=Lax/);
    const browser = response.headers.getSetCookie()[0].split(";")[0].slice(linkCookie.length + 1);
    return { browser, ...(await response.json()) };
  }

  // The same internal handoff a future provider will call. Available only to
  // this test through the local D1 binding, never through a Worker endpoint.
  const proof = (device, txn, slot, identity, extra = {}) => storeVerifiedLinkProof(db, {
    environment: "test", link: hash(txn.link), session: hash(device.token), browser: hash(txn.browser),
    slot, proof: { purpose: "link", ...identity }, at: Date.now(), ...extra,
  });
  const current = device => db.prepare("SELECT * FROM account_sessions WHERE token_hash = ?").bind(hash(device.token)).first();
  const owner = identity => db.prepare("SELECT account_id FROM account_identities WHERE environment='test' AND provider=? AND issuer=? AND subject=?")
    .bind(identity.provider, identity.issuer, identity.subject).first("account_id");

  await t.test("both directions rotate only the issuing session and preserve deadlines", async () => {
    for (const [id, first, second] of [
      ["google-first", google("known"), email("known")], ["email-first", email("other"), google("other")],
    ]) {
      const [device, peer] = await seed(id, first);
      const txn = await begin(device);
      assert.equal(await proof(device, txn, "existing", first), true);
      assert.equal(await proof(device, txn, "incoming", second), true);
      const responses = await Promise.all([route("complete", device, txn), route("complete", device, txn)]);
      assert.deepEqual(responses.map(r => r.status).sort(), [204, 403]);
      const cookies = responses.find(r => r.status === 204).headers.getSetCookie();
      const token = cookies[0].split(";")[0].slice(cookie.length + 1);
      assert.match(cookies[2], /Max-Age=0/);
      assert.equal((await current({ token })).expires_at, until);
      assert.equal((await current({ token })).idle_expires_at, until - 1000);
      assert.equal(await owner(second), device.account);
      assert.ok((await current(device)).revoked_at);
      assert.equal((await current(peer)).revoked_at, null);
      assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM account_sessions WHERE account_id=? AND revoked_at IS NULL")
        .bind(device.account).first()).n, 2);
      assert.equal(await proof(device, txn, "incoming", email("replay")), false);
    }
  });

  await t.test("default off, session/browser/origin/CSRF binding, purpose and exact expiry", async () => {
    const [device, peer] = await seed("bounds", google("bounds"));
    assert.equal((await route("start", device, null, {}, await mf.getWorker("off"))).status, 404);
    assert.equal((await route("start", device, null, {}, await mf.getWorker("foreign"))).status, 404);
    assert.equal((await route("start", null)).status, 401);
    assert.equal((await route("start", device, null, { Origin: origin + ":444" })).status, 403);
    const txn = await begin(device);
    assert.equal(await proof(device, txn, "existing", google("bounds")), true);
    assert.equal(await proof(device, txn, "incoming", { ...email("bounds"), purpose: "login" }), false);
    assert.equal((await route("complete", device, txn)).status, 403);
    assert.equal(await proof(peer, txn, "incoming", email("bounds")), false);
    assert.equal(await proof(device, txn, "incoming", email("bounds")), true);
    assert.equal((await route("complete", peer, txn)).status, 403);
    assert.equal((await route("complete", device, { ...txn, browser: opaque("fake browser") })).status, 403);
    assert.equal((await route("complete", device, txn, { "X-Account-CSRF": peer.csrf })).status, 403);
    await db.prepare("UPDATE account_link_proofs SET expires_at=1 WHERE link_hash=? AND slot='incoming'")
      .bind(hash(txn.link)).run();
    assert.equal((await route("complete", device, txn)).status, 403);
    const expired = await begin(device);
    await db.prepare("UPDATE account_links SET expires_at=1 WHERE link_hash=?").bind(hash(expired.link)).run();
    assert.equal(await proof(device, expired, "existing", google("bounds")), false);
    assert.equal((await route("complete", device, expired)).status, 403);
    assert.equal((await current(device)).revoked_at, null);
    assert.equal(await owner(email("bounds")), null);
    assert.equal((await route("proof", device, txn)).status, 404);
  });

  await t.test("a foreign existing identity and a revoked initiating session cannot link", async () => {
    const first = google("valid");
    const incoming = email("unassigned");
    const [device] = await seed("valid", first);
    await seed("foreign-identity", google("foreign"));
    const wrong = await begin(device);
    await proof(device, wrong, "existing", google("foreign"));
    await proof(device, wrong, "incoming", incoming);
    assert.equal((await route("complete", device, wrong)).status, 403);
    assert.equal((await current(device)).revoked_at, null);

    const revoked = await begin(device);
    await proof(device, revoked, "existing", first);
    await proof(device, revoked, "incoming", incoming);
    await db.prepare("UPDATE account_sessions SET revoked_at = 1 WHERE token_hash = ?").bind(hash(device.token)).run();
    assert.equal((await route("complete", device, revoked)).status, 403);
    assert.equal(await owner(incoming), null);
  });

  await t.test("pending identity is not merged and session-insert failure rolls back the identity", async () => {
    const first = google("origin");
    const [device] = await seed("origin", first);
    const [pending] = await seed("pending", email("pending"));
    const txn = await begin(device);
    await proof(device, txn, "existing", first);
    await proof(device, txn, "incoming", email("pending"));
    assert.equal((await route("complete", device, txn)).status, 403);
    assert.equal(await owner(email("pending")), pending.account);

    const next = await begin(device);
    await proof(device, next, "existing", first);
    await proof(device, next, "incoming", email("free"));
    await db.prepare(`CREATE TRIGGER synthetic_link_failure BEFORE INSERT ON account_sessions
      BEGIN SELECT RAISE(ABORT, 'synthetic link failure'); END`).run();
    const failed = await route("complete", device, next);
    assert.equal(failed.status, 503);
    assert.deepEqual(failed.headers.getSetCookie(), []);
    assert.equal(await owner(email("free")), null);
    assert.equal((await current(device)).revoked_at, null);
    assert.equal(await db.prepare("SELECT consumed_hash FROM account_links WHERE link_hash=?")
      .bind(hash(next.link)).first("consumed_hash"), null);
    await db.prepare("DROP TRIGGER synthetic_link_failure").run();
    assert.equal((await route("complete", device, next)).status, 204);
  });
});
