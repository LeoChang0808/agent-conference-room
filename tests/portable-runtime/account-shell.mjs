// One-shot test fixture. Session and CSRF values stay inside this Node process.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createPgAccountLogoutStore } from "../../cloudflare-room/src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../../cloudflare-room/src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../../cloudflare-room/src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../../cloudflare-room/src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../../cloudflare-room/src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../../cloudflare-room/src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../../cloudflare-room/src/portable-account-server.mjs";

const scope = { officeId: "office-syn-a", roomId: "room-syn-a" };
const title = "Synthetic Account workspace";
const digest = value => createHash("sha256").update(value).digest("hex");

export async function smokeAccountShell({ pool, sceneSvg, signal }) {
  const schema = await readFile(new URL("../../cloudflare-room/schema/office-account-read-postgres.sql", import.meta.url), "utf8");
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(32).toString("base64url");
  const client = await pool.connect();
  try {
    for (const statement of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
      signal.throwIfAborted();
      await client.query(statement);
    }
    for (const sql of [
      "INSERT INTO account_synthetic.accounts (environment, account_id) VALUES ('test', 'shell-viewer')",
      "INSERT INTO account_synthetic.account_offices VALUES ('test', 'office-syn-a')",
      "INSERT INTO account_synthetic.account_memberships VALUES ('test', 'office-syn-a', 'shell-viewer', 'viewer', NULL)",
      "INSERT INTO account_synthetic.account_room_projections VALUES ('test', 'office-syn-a', 'room-syn-a', $1, 'open', 1, 1)",
      "INSERT INTO account_synthetic.account_workspace_mappings VALUES ('test', 'office-syn-a', 'room-syn-a')",
    ]) {
      signal.throwIfAborted();
      await client.query(sql, sql.includes("$1") ? [title] : []);
    }
    const now = Date.now();
    await client.query(`INSERT INTO account_synthetic.account_sessions
      (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
      VALUES ('test', $1, 'shell-viewer', $2, $3, $4)`,
    [digest(token), digest(csrf), now + 3600000, now + 60000]);
  } finally { client.release(); }

  const common = { environment: "test", enabled: true, now: Date.now };
  const server = createPortableAccountServer({ enabled: true, uiPreview: true, officeShell: true, sceneSvg, scope,
    reader: createAccountReadRepository({ ...common, source: createPgAccountReadSource({ pool }) }),
    refresher: createAccountSessionRefresh({ ...common, store: createPgAccountRefreshStore({ pool }) }),
    logouter: createAccountLogout({ ...common, store: createPgAccountLogoutStore({ pool }) }),
  });

  try {
    signal.throwIfAborted();
    const origin = await server.start();
    const request = (path, options = {}) => new Promise((resolve, reject) => {
      const req = httpRequest(origin + path, {
        ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
        } catch (error) {
          reject(error);
        }
      });
      req.on("error", reject);
      req.end();
    });
    for (const [path, marker] of [["/", 'href="/account"'], ["/account", 'data-profile="local-preview"']]) {
      const page = await request(path);
      assert.equal(page.status, 200);
      assert.equal(page.headers["set-cookie"], undefined);
      const html = page.body;
      assert.ok(html.includes(marker));
      assert.ok(!html.includes(token) && !html.includes(csrf) && !html.includes(title));
    }
    const signedOut = await request("/api/workspace", { headers: { Origin: origin } });
    assert.equal(signedOut.status, 401);
    const auth = { Origin: origin, Cookie: "__Host-office-account-test=" + token };
    for (const headers of [{ Origin: origin }, auth]) {
      const snapshot = await request("/snapshot", { headers });
      assert.equal(snapshot.status, 401);
      assert.deepEqual(JSON.parse(snapshot.body), { available: false });
    }
    const workspace = await request("/api/workspace", { headers: auth });
    assert.equal(workspace.status, 200);
    assert.deepEqual(JSON.parse(workspace.body), { synthetic: true, ...scope, title, status: "open", revision: 1 });

    const deniedLogout = await request("/auth/logout", { method: "POST", headers: auth });
    assert.equal(deniedLogout.status, 403);
    const logout = await request("/auth/logout", { method: "POST", headers: { ...auth, "X-Account-CSRF": csrf } });
    assert.equal(logout.status, 204);
    const cleared = logout.headers["set-cookie"] ?? [];
    assert.equal(cleared.length, 2);
    assert.ok(cleared.every(value => value.includes("Max-Age=0") && value.includes("Secure")));
    const afterLogout = await request("/api/workspace", { headers: auth });
    assert.equal(afterLogout.status, 401);
  } finally {
    await server.close();
  }
}
