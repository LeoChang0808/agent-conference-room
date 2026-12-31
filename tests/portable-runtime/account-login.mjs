// Test-only: the explicit synthetic owner login in the disposable runtime.
// smokeAccountLogin walks login -> workspace -> Office snapshot -> logout over
// loopback HTTP inside the container. loopbackRelay forwards bytes from the
// container's own network interface to the 127.0.0.1 listener at the same port,
// so a host port published only on 127.0.0.1 reaches it with an unchanged Host.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";

const NAV = Object.freeze({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" });
const FETCH = Object.freeze({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" });
const SESSION = "__Host-office-account-test";
const CSRF = "__Host-office-csrf-test";
const LOGIN = "__Host-office-google-test";

/** A browser played by a cookie jar. It follows nothing; every path is fixed here. */
function browser(origin, signal) {
  const jar = new Map();
  const send = (path, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    assert.ok(path.startsWith("/") && !path.startsWith("//"));
    const cookie = [...jar].map(([name, value]) => name + "=" + value).join("; ");
    const req = httpRequest(origin + path, { method, agent: false,
      headers: { ...(cookie ? { cookie } : {}), ...headers },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        for (const line of res.headers["set-cookie"] ?? []) {
          const [pair, ...attributes] = line.split(";").map(part => part.trim());
          const at = pair.indexOf("=");
          assert.ok(at > 0 && attributes.includes("Secure") && attributes.includes("Path=/") && attributes.includes("SameSite=Lax"));
          if (attributes.includes("Max-Age=0")) jar.delete(pair.slice(0, at)); else jar.set(pair.slice(0, at), pair.slice(at + 1));
        }
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, headers: res.headers, text,
          json: res.headers["content-type"]?.startsWith("application/json") && text ? JSON.parse(text) : null });
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.end(body);
  });
  return { jar, send };
}

export async function smokeAccountLogin({ runtime, origin, signal }) {
  const { jar, send } = browser(origin, signal);
  // Signed out: nothing about the owner or the meeting is readable.
  assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);
  const anonymous = await send("/snapshot", { headers: FETCH });
  assert.deepEqual([anonymous.status, anonymous.json], [401, { available: false }]);
  assert.equal((await send("/auth/google/test-login", { headers: NAV })).status, 200);
  // A request from another origin, or without the echoed value, starts nothing.
  const boot = await send("/auth/google/start", { headers: FETCH });
  assert.equal(boot.status, 200);
  assert.ok(jar.has(LOGIN));
  assert.equal((await send("/auth/google/start", { method: "POST",
    headers: { ...FETCH, origin: "http://127.0.0.1:1", "x-account-csrf": boot.json.csrf } })).status, 403);
  assert.equal((await send("/auth/google/start", { method: "POST", headers: { ...FETCH, origin } })).status, 403);
  const started = await send("/auth/google/start", { method: "POST",
    headers: { ...FETCH, origin, "x-account-csrf": boot.json.csrf } });
  assert.equal(started.status, 200);
  assert.ok(started.json.location.startsWith("/auth/google/synthetic-authorize?"));
  const consent = await send(started.json.location, { headers: NAV });
  const state = consent.text.match(/name="state" value="([A-Za-z0-9_-]{43})"/)?.[1];
  assert.ok(state);
  const form = new URLSearchParams({ state }).toString();
  const granted = await send("/auth/google/synthetic-authorize", { method: "POST", body: form,
    headers: { ...NAV, origin, "content-type": "application/x-www-form-urlencoded", "content-length": String(form.length) } });
  assert.equal(granted.status, 303);
  const callback = await send(granted.headers.location, { headers: NAV });
  assert.deepEqual([callback.status, callback.headers.location], [303, "/account"]);
  const token = jar.get(SESSION), csrf = jar.get(CSRF);
  assert.ok(token && csrf && !jar.has(LOGIN));
  // The same callback again signs nobody in.
  const replay = await send(granted.headers.location, { headers: NAV });
  assert.deepEqual([replay.status, replay.headers.location], [303, "/account?signin=failed"]);

  const workspace = await send("/api/workspace", { headers: FETCH });
  assert.deepEqual([workspace.status, workspace.json], [200, runtime.expectedWorkspace]);
  const office = await send("/", { headers: NAV });
  assert.equal(office.status, 200);
  const snapshot = await send("/snapshot", { headers: FETCH });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json.available, true);
  assert.equal(snapshot.json.meeting.phase, "proposal");
  // The owner's read-only synthetic task board, only in this isolated Test mode.
  assert.deepEqual([snapshot.json.board?.available, snapshot.json.board?.tasks.length], [true, 2]);
  assert.doesNotMatch(JSON.stringify(snapshot.json), /grantRef|grant-syn/);
  assert.equal((await send("/snapshot", { headers: { ...FETCH, origin: "https://foreign.invalid" } })).status, 403);

  // Logout needs the CSRF value, then ends this session only.
  assert.equal((await send("/auth/logout", { method: "POST", headers: { ...FETCH, origin } })).status, 403);
  const logout = await send("/auth/logout", { method: "POST", headers: { ...FETCH, origin, "x-account-csrf": csrf } });
  assert.equal(logout.status, 204);
  assert.ok(!jar.has(SESSION) && !jar.has(CSRF));
  assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);
  const after = await send("/snapshot", { headers: FETCH });
  assert.deepEqual([after.status, after.json], [401, { available: false }]);
  const stale = await send("/snapshot", { headers: { ...FETCH, cookie: SESSION + "=" + token } });
  assert.equal(stale.status, 401);
  assert.deepEqual(await runtime.readMeeting(createHash("sha256").update(token).digest("hex")), { available: false });
}

/**
 * Opt-in synthetic Email smoke, no network and no real mail: start -> send ->
 * explicitly fake in-process mailbox -> verify -> a new pending account whose
 * workspace is 403 and which reads nothing of the owner's Office or meeting.
 */
export async function smokeEmailLogin({ runtime, origin, email, signal }) {
  const { jar, send } = browser(origin, signal);
  const post = (path, body, extra = {}) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    return send(path, { method: "POST", body: text, headers: { ...FETCH, origin, "x-account-csrf": jar.get(LOGIN),
      ...(text ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) } : {}), ...extra } });
  };
  assert.equal((await send("/auth/email/test-login", { headers: NAV })).status, 200);
  const boot = await send("/auth/email/start", { headers: FETCH });
  assert.equal(boot.status, 200);
  assert.ok(jar.has(LOGIN));
  // The same signed value comes back while live; it is not reissued.
  const again = await send("/auth/email/start", { headers: FETCH });
  assert.equal(again.json.csrf, boot.json.csrf);
  assert.equal((await post("/auth/email/send", { email }, { origin: "https://foreign.invalid" })).status, 403);
  assert.equal((await post("/auth/email/send", { email })).status, 202);
  // Another browser sees no mailbox entry.
  const other = browser(origin, signal);
  await other.send("/auth/email/start", { headers: FETCH });
  const foreign = await other.send("/auth/email/synthetic-mailbox", { method: "POST",
    headers: { ...FETCH, origin, "x-account-csrf": other.jar.get(LOGIN) } });
  assert.deepEqual([foreign.status, foreign.json.available], [200, false]);
  const box = await post("/auth/email/synthetic-mailbox");
  assert.deepEqual([box.status, box.json.available, box.json.synthetic], [200, true, true]);
  // One use: the code is not shown twice.
  assert.equal((await post("/auth/email/synthetic-mailbox")).json.available, false);
  const done = await post("/auth/email/verify", { email, code: box.json.code });
  assert.equal(done.status, 200);
  const token = jar.get(SESSION), csrf = jar.get(CSRF);
  assert.ok(token && csrf && !jar.has(LOGIN));
  // Pending: no workspace, no owner Office snapshot, no meeting read.
  assert.equal((await send("/api/workspace", { headers: FETCH })).status, 403);
  assert.equal((await send("/snapshot", { headers: FETCH })).json?.available, false);
  assert.deepEqual(await runtime.readMeeting(createHash("sha256").update(token).digest("hex")), { available: false });
  const logout = await send("/auth/logout", { method: "POST", headers: { ...FETCH, origin, "x-account-csrf": csrf } });
  assert.equal(logout.status, 204);
  assert.equal((await send("/api/workspace", { headers: FETCH })).status, 401);
}

/** The container's one non-loopback IPv4 address, or null. */
export function containerAddress() {
  const found = Object.values(networkInterfaces()).flat().filter(entry => entry && entry.family === "IPv4" && !entry.internal);
  return found.length === 1 ? found[0].address : null;
}

/** Bytes only, both ways; nothing is read, logged or rewritten. */
export async function loopbackRelay({ address, port, maxConnections = 64 }) {
  const sockets = new Set();
  const server = createServer({ pauseOnConnect: true }, inbound => {
    const outbound = connect({ host: "127.0.0.1", port });
    sockets.add(inbound); sockets.add(outbound);
    const end = () => { inbound.destroy(); outbound.destroy(); sockets.delete(inbound); sockets.delete(outbound); };
    for (const socket of [inbound, outbound]) {
      socket.on("error", end);
      socket.on("close", end);
      socket.setTimeout(30000, end);
    }
    outbound.once("connect", () => {
      inbound.pipe(outbound);
      outbound.pipe(inbound);
      inbound.resume();
    });
  });
  server.maxConnections = maxConnections;
  server.listen(port, address);
  await once(server, "listening");
  return Object.freeze({
    close: () => new Promise(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  });
}
