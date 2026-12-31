// The optional fixed listen port: still 127.0.0.1 only, and the Host must name that exact port.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { SCOPE, call } from "./support/account-http.mjs";

const services = { reader: { readSession: async () => null }, refresher: { readWorkspaceAndRefresh() {} },
  logouter: { logout() {} } };
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => probe.once("listening", resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test("a fixed port is served on 127.0.0.1 with the same exact Host rule", async () => {
  const port = await freePort();
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE, ...services, listenPort: port });
  const origin = await server.start();
  try {
    assert.equal(origin, `http://127.0.0.1:${port}`);
    assert.equal((await call(origin, "/api/workspace", { headers: FETCH })).status, 401);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1"]) {
      assert.equal((await call(origin, "/api/workspace", { headers: { ...FETCH, host } })).status, 403, host);
    }
  } finally {
    await server.close();
  }
  for (const listenPort of [-1, 80, 1023, 65536, 8787.5, "8787", null]) {
    assert.throws(() => createPortableAccountServer({ enabled: true, scope: SCOPE, ...services, listenPort }), TypeError, String(listenPort));
  }
});
