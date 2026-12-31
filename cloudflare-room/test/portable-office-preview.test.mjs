import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createPortableOfficePreview } from "../src/portable-office-preview.mjs";
import { exerciseOfficePreview, previewTestAssets } from "./support/office-preview-scenario.mjs";

test("preview is off by default", async () => {
  const server = createPortableOfficePreview();
  await assert.rejects(server.start(), /disabled/);
  await server.close();
});

test("Office snapshot changes with committed meeting and task state over loopback", async t => {
  let available = true;
  const storage = createMemoryTransactionFixture();
  const backend = { transaction(work) {
    if (!available) throw new Error("Private synthetic storage failure");
    return storage.transaction(work);
  } };
  await exerciseOfficePreview(t, options => createRoomStoragePort({ ...options, storage: backend }), async work => {
    available = false;
    try { await work(); }
    finally { available = true; }
  });
});

test("trusted full scene injection and fixed PNG route preserve asset bytes", async t => {
  const assets = await previewTestAssets();
  const sceneSvg = assets.sceneSvg ?? execFileSync("python3", ["-B", "-c",
    "from office_scene import render_office; print(render_office())"], {
    cwd: new URL("../../", import.meta.url), encoding: "utf8", timeout: 3000,
  });
  // A tiny PNG only exercises the byte/route contract when the original is absent.
  const png = assets.dotPng ?? Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4uUAAAAASUVORK5CYII=", "base64");
  const options = { enabled: true, snapshot: { read: () => ({ available: false }) }, resolveViewer: () => undefined };
  const input = Buffer.from(png);
  const preview = createPortableOfficePreview({ ...options, sceneSvg, dotPng: input });
  input.fill(0); // Server snapshots the supplied bytes.
  t.after(() => preview.close());
  const origin = await preview.start();
  const page = await (await fetch(origin)).text();
  assert.ok(page.includes(sceneSvg), "The full scene should be embedded verbatim when the PNG is present");
  const rendered = await fetch(origin + "/avatars/dot.png");
  assert.equal(rendered.status, 200);
  assert.deepEqual(Buffer.from(await rendered.arrayBuffer()), png);
  assert.equal((await fetch(origin + "/avatars/duet.png")).status, 404);
  assert.equal((await fetch(origin + "/avatars/dot.png", { method: "POST" })).status, 405);
});

test("scene and PNG validation fail before serving invalid assets", async () => {
  const options = { enabled: true, snapshot: { read: () => ({ available: false }) }, resolveViewer: () => undefined };
  const preview = createPortableOfficePreview({ ...options, sceneSvg: "<svg></svg>" });
  await assert.rejects(preview.start(), /complete trusted office scene/);
  await preview.close();
  for (const dotPng of ["/avatars/dot.png", Buffer.from("not a PNG"), Buffer.alloc(33), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    assert.throws(() => createPortableOfficePreview({ ...options, dotPng }), /Invalid Dot PNG/);
  }
});

test("real OfficeMotion opens the existing overhead bubble only on interaction", async () => {
  const [html, script] = await Promise.all([
    readFile(new URL("../src/portable-office-preview/index.html", import.meta.url), "utf8"),
    readFile(new URL("../../office_motion.js", import.meta.url), "utf8"),
  ]);
  const contract = html.match(/<div class="avatar-bubble" aria-hidden="true">([\s\S]*?)<\/span>/)?.[1];
  assert.match(contract, /<circle class="scene-status"/);
  assert.match(html, /\.avatar-ring\{fill:none;stroke:none/);
  assert.match(html, /\.avatar-bubble-body\{[^}]*border-radius:999px[^}]*opacity:0/);

  function element(children = {}) {
    const attrs = new Map();
    return {
      dataset: {}, style: { setProperty() {} },
      querySelector: key => children[key] ?? null,
      addEventListener(type, callback) { this[type] = callback; },
      getBoundingClientRect: () => ({ left: 0, top: 60, right: 500, width: 100, height: 24 }),
      setAttribute: (key, value) => attrs.set(key, value), getAttribute: key => attrs.get(key),
    };
  }
  const label = element(), dot = element();
  const bubble = element({ span: label, ".scene-status": dot });
  const scene = element({ ".avatar-bubble": bubble });
  const characters = {};
  let trigger;
  for (const id of ["GPT", "Claude", "Grok"]) {
    const hit = element(), handler = element({ ".avatar-hit": hit });
    const avatar = element({ ".avatar-trigger": handler });
    Object.assign(avatar.dataset, { route: "0,0;1,1", loungeRoute: "0,0;2,2", state: "waiting" });
    handler.closest = () => avatar;
    handler.setAttribute("aria-label", id);
    characters["#avatar-" + id] = avatar;
    if (id === "GPT") trigger = handler;
  }
  const layer = Object.assign(element(characters), { insertBefore() {} });
  const doc = Object.assign(element(), { hidden: true, removeEventListener() {} });
  const svg = Object.assign(element({ "#agent-characters": layer }), { parentElement: scene, ownerDocument: doc });
  const vm = {
    window: { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame() {}, cancelAnimationFrame() {} },
    AbortController, performance,
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  runInNewContext(script, vm);
  const motion = vm.OfficeMotion.create(svg);
  assert.notEqual(bubble.dataset.open, "true");
  trigger.pointerenter({ pointerType: "mouse" });
  assert.equal(bubble.dataset.open, "true");
  assert.equal(label.textContent, "GPT");
  trigger.pointerleave();
  assert.equal(bubble.dataset.open, "false");
  motion.stop();
});

for (const failure of ["none", "initialization", "update"]) {
  test(`preview refresh, language and expiry are safe with motion failure: ${failure}`, async () => {
    const script = await readFile(new URL("../src/portable-office-preview/preview.js", import.meta.url), "utf8");
    const nodes = new Map(), phases = [];
    function node() {
      return { textContent: "", addEventListener(type, callback) { this[type] = callback; },
        set innerHTML(_value) { assert.fail("Unexpected HTML insertion"); },
        setAttribute() {}, replaceChildren(...children) { this.children = children; } };
    }
    const get = id => {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    };
    let available = true, expiry, reads = 0;
    const hostile = "<img src=x onerror=alert(1)>";
    runInNewContext(script, {
      document: { getElementById: get, querySelector: () => node(), documentElement: {}, createElement: node },
      window: { addEventListener() {} },
      OfficeMotion: { create() {
        if (failure === "initialization") throw new TypeError("Missing avatar bubble");
        return { setPhase(phase) {
          if (failure === "update") throw new TypeError("Visual controller failed");
          phases.push(phase);
        } };
      } },
      AbortSignal, setTimeout: callback => { expiry = callback; return 0; }, clearTimeout() {},
      fetch: async (path, options) => {
        reads++;
        assert.equal(path, "/snapshot");
        assert.equal(options.credentials, "same-origin");
        return { ok: available, json: async () => ({ available: true,
          checkedAt: "2030-01-01T00:00:00.000Z", instance: hostile,
          meeting: { open: true, phase: "review", counts: { proposal: 3, review: 1, revision: 0 }, seats: {} }, task: null }) };
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1);
    if (failure === "none") assert.equal(phases.at(-1), "review");
    assert.match(get("instance").textContent, /<img src=x/);
    get("en").click();
    assert.equal(get("badge").textContent, "Docker Test · Synthetic data");
    assert.equal(get("phase").textContent, "Review");
    expiry();
    assert.equal(get("phase").textContent, "Unknown");
    await get("refresh").click();
    assert.equal(get("phase").textContent, "Review");
    available = false;
    await get("refresh").click();
    assert.equal(reads, 3);
    assert.equal(get("instance").textContent, "Status unavailable");
    assert.equal(get("phase").textContent, "Unknown");
    if (failure === "none") assert.equal(phases.at(-1), null);
  });
}
