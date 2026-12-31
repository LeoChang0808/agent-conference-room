// Test only: synthetic cookie values, their seeded digests and a raw client.
import { createHash } from "node:crypto";
import { request } from "node:http";
import { NOW, ROWS } from "../contracts/account-read-cases.mjs";

const opaque = name => createHash("sha256").update("synthetic-test-only:" + name).digest("base64url");
const sha = value => createHash("sha256").update(value).digest("hex");
export const token = opaque, csrf = name => opaque("csrf:" + name);
export const SCOPE = Object.freeze({ officeId: "office-a", roomId: "room-a" });
export const OK = { synthetic: true, ...SCOPE, title: "Synthetic A", status: "open", revision: 4 };

/** Sessions whose stored digests are those of the cookie values above. */
export async function seedHttp(driver) {
  const account = { one: "viewer", two: "viewer", other: "owner-b" };
  for (const [table, rows] of Object.entries(ROWS)) {
    if (table !== "account_sessions") for (const row of rows) await driver.insert(table, row);
  }
  for (const [name, account_id] of Object.entries(account)) {
    await driver.insert("account_sessions", { environment: "test", token_hash: sha(token(name)), account_id,
      csrf_hash: sha(csrf(name)), expires_at: NOW + 43200000, idle_expires_at: NOW + 1000, revoked_at: null });
  }
}
export const tokenHash = name => sha(token(name));

/** node:http, so a test controls Host, repeated headers and raw paths. */
export function call(origin, path, { method = "GET", headers = {}, body, as } = {}) {
  const { hostname, port } = new URL(origin);
  const all = { ...(as ? { cookie: "__Host-office-account-test=" + token(as) } : {}), ...headers };
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method, headers: all, agent: false }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve({
        status: res.statusCode, headers: res.headers, text, body: text && res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : null,
        cookies: res.headers["set-cookie"] ?? [] }));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("Client deadline")));
    req.end(body);
  });
}
/** A programmatic client names the server's Origin; `headers` can replace it. */
export const get = (origin, as, { headers = {}, path = "/api/workspace", ...extra } = {}) =>
  call(origin, path, { as, headers: { origin, ...headers }, ...extra });
/** What a browser adds to a same-origin fetch(). A GET carries no Origin. */
export const FETCH = Object.freeze({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" });
/** Requests a browser can make with the cookie, none of them an intended fetch. */
export function unintended(origin) {
  const nav = (site, dest = "document") => ({ "sec-fetch-site": site, "sec-fetch-mode": "navigate", "sec-fetch-dest": dest });
  return [{}, nav("none"), { ...nav("none"), "sec-fetch-user": "?1" }, nav("same-site"), nav("cross-site"),
    nav("same-origin"), nav("same-origin", "frame"), nav("cross-site", "iframe"),
    { ...FETCH, "sec-fetch-site": "cross-site" }, { ...FETCH, "sec-fetch-site": "same-site" },
    { ...FETCH, "sec-fetch-site": "none" }, { origin, ...FETCH, "sec-fetch-site": "same-site" },
    { origin, ...FETCH, "sec-fetch-site": "cross-site" },
    ...["document", "frame", "iframe", "image", "navigation", "script", "Empty", ""]
      .map(dest => ({ ...FETCH, "sec-fetch-dest": dest })),
    ...["navigate", "no-cors", "websocket", ""].map(mode => ({ ...FETCH, "sec-fetch-mode": mode })),
    { ...FETCH, "sec-fetch-user": "?1" }, { ...FETCH, "sec-fetch-site": "Same-Origin" },
    { ...FETCH, "sec-fetch-site": "same-origin, same-origin" }, { ...FETCH, "sec-fetch-site": ["same-origin", "same-origin"] },
    { ...FETCH, "sec-fetch-dest": ["empty", "empty"] }, { ...FETCH, "sec-fetch-mode": ["cors", "cors"] },
    { "sec-fetch-site": "same-origin" }, { "sec-fetch-dest": "empty" }, { origin, "sec-fetch-mode": "cors" },
    { origin, "sec-fetch-site": "same-origin" }];
}
export const logout = (origin, as, { proof = csrf(as), headers = {} } = {}) => call(origin, "/auth/logout",
  { method: "POST", as, headers: { origin, "x-account-csrf": proof, ...headers } });
