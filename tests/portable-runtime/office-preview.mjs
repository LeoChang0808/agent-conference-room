// Only the finite synthetic smoke owns the generated cookie. It is never sent
// to HTML, stored on disk, logged, or exposed via a bootstrap route.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPortableOfficePreview } from "../../cloudflare-room/src/portable-office-preview.mjs";

export function createRuntimeOfficePreview({ snapshot, scope, sceneSvg }) {
  const viewer = Object.freeze({ ...scope, kind: "operator" });
  const cookie = "office_preview_test=" + randomUUID();
  const server = createPortableOfficePreview({ enabled: true, snapshot, sceneSvg,
    resolveViewer: value => value === cookie ? viewer : undefined });
  let origin;

  function fetchPreview(path, signal, headers = {}) {
    return fetch(origin + path, { headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
  }
  async function read(signal, expected) {
    const response = await fetchPreview("/snapshot", signal, { Cookie: cookie,
      "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }

  return Object.freeze({
    async start() { origin = await server.start(); },
    async initial(signal) {
      const page = await fetchPreview("/", signal);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Docker Test · 合成資料/);
      assert.equal((await fetchPreview("/snapshot", signal)).status, 401);
      assert.equal((await fetchPreview("/snapshot", signal, { Cookie: "office_preview_test=invalid" })).status, 401);
      assert.equal((await fetchPreview("/snapshot", signal, { Cookie: cookie, Origin: "https://external.invalid" })).status, 403);
      const data = await read(signal, 200);
      assert.deepEqual(data.meeting.counts, { proposal: 0, review: 0, revision: 0 });
      assert.equal(data.task, null);
      return data.instance;
    },
    async completed(signal, instance) {
      const data = await read(signal, 200);
      assert.equal(data.instance, instance);
      assert.equal(data.meeting.phase, "awaiting_human");
      assert.deepEqual(data.meeting.counts, { proposal: 3, review: 3, revision: 3 });
      assert.deepEqual(data.task, { state: "reported", criteria: 1, notification: "ready" });
      return data.quota;
    },
    async unavailable(signal) {
      assert.deepEqual(await read(signal, 503), { available: false });
    },
    close: server.close,
  });
}
