import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createPortableOfficePreview, createPortableOfficeSnapshot } from "../src/portable-office-preview.mjs";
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
  // The portrait goes only to a viewer the trusted snapshot accepts.
  let accepted = true;
  const options = { enabled: true, snapshot: { read: viewer => ({ available: accepted && viewer?.kind === "operator" }) },
    resolveViewer: cookie => cookie === "fixture=viewer" ? { kind: "operator" } : cookie === "fixture=agent" ? { kind: "agent" } : undefined };
  const input = Buffer.from(png);
  const preview = createPortableOfficePreview({ ...options, sceneSvg, dotPng: input });
  input.fill(0); // Server snapshots the supplied bytes.
  t.after(() => preview.close());
  const origin = await preview.start();
  const page = await (await fetch(origin)).text();
  assert.ok(page.includes(sceneSvg), "The full scene should be embedded verbatim when the PNG is present");
  for (const cookie of [undefined, "fixture=unknown", "fixture=agent"]) {
    const denied = await fetch(origin + "/avatars/dot.png", { headers: cookie ? { cookie } : {} });
    assert.equal(denied.status, 401, cookie);
    assert.deepEqual(await denied.json(), { available: false });
  }
  const rendered = await fetch(origin + "/avatars/dot.png", { headers: { cookie: "fixture=viewer" } });
  assert.equal(rendered.status, 200);
  assert.equal(rendered.headers.get("cache-control"), "no-store");
  assert.equal(rendered.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(Buffer.from(await rendered.arrayBuffer()), png);
  accepted = false; // The viewer's grant is gone: the same cookie no longer reads it.
  assert.equal((await fetch(origin + "/avatars/dot.png", { headers: { cookie: "fixture=viewer" } })).status, 401);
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
  test(`preview refresh, language, Lite and expiry are safe with motion failure: ${failure}`, async () => {
    const script = await readFile(new URL("../src/portable-office-preview/preview.js", import.meta.url), "utf8");
    const nodes = new Map(), phases = [], states = [], lites = [], saved = new Map();
    function node(dataset = {}) {
      const attrs = new Map();
      return { textContent: "", dataset, style: {}, addEventListener(type, callback) { this[type] = callback; },
        set innerHTML(_value) { assert.fail("Unexpected HTML insertion"); },
        setAttribute: (key, value) => attrs.set(key, value), getAttribute: key => attrs.get(key) ?? null,
        removeAttribute: key => attrs.delete(key), attrs,
        append(...children) { (this.children ??= []).push(...children); },
        replaceChildren(...children) { this.children = children; } };
    }
    const get = id => {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    };
    get("badge").dataset.i18n = "preview.badge";
    get("title").dataset.i18n = "nav.title";
    const locales = [node({ locale: "en" }), node({ locale: "zh-TW" })];
    const room = node();
    room.setAttribute("data-awaiting-first-snapshot", "true");
    const select = selector => selector === "[data-locale]" ? locales
      : selector === "[data-i18n]" ? [...nodes.values()].filter(item => item.dataset.i18n) : [];
    let available = true, expiry, reads = 0;
    const hostile = "<img src=x onerror=alert(1)>";
    const documentElement = {};
    runInNewContext(script, {
      document: { getElementById: get, querySelector: selector => selector === ".room-scene" ? room : null,
        querySelectorAll: select, documentElement, createElement: () => node(), createElementNS: () => node() },
      window: { addEventListener() {} },
      localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
      OfficeMotion: { create(_svg, options) {
        if (failure === "initialization") throw new TypeError("Missing avatar bubble");
        lites.push(options.lite);
        return { setPhase(phase) {
          if (failure === "update") throw new TypeError("Visual controller failed");
          phases.push(phase);
        }, setAvatarState: (agent, state) => states.push(agent + ":" + state), setLite: value => lites.push(value) };
      } },
      AbortSignal, setTimeout: callback => { expiry = callback; return 0; }, clearTimeout() {},
      fetch: async (path, options) => {
        reads++;
        assert.equal(path, "/snapshot");
        assert.equal(options.credentials, "same-origin");
        return { ok: available, json: async () => ({ available: true,
          checkedAt: "2030-01-01T00:00:00.000Z", instance: hostile,
          meeting: { open: true, phase: "review", counts: { proposal: 3, review: 1, revision: 0 }, seats: { dot: "approved" } }, task: null,
          quota: [{ seat: "dot", billing: "subscription", workspace: "personal", windows: [{ label: "five_hour", readings: [
            { source: "lead_self_report", state: "stale", remaining: 40, unit: "percent", observedAt: "2030-01-01T00:00:00Z",
              resetsAt: "2030-01-01T02:00:00Z", staleAfter: "2030-01-01T01:00:00Z", resetKind: "rolling" },
          ] }, { label: null, readings: [] }] }] }) };
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1);
    assert.equal(room.getAttribute("data-awaiting-first-snapshot"), null, "Portraits show after the first read");
    assert.equal(room.getAttribute("data-snapshot"), "read");
    assert.equal(documentElement.lang, "zh-TW");
    if (failure === "none") {
      assert.equal(phases.at(-1), "review");
      assert.ok(states.includes("GPT:approved") && states.includes("Claude:unknown") && states.includes("Grok:unknown"));
    }
    assert.match(get("instance").textContent, /<img src=x/);
    assert.equal(get("phase").textContent, "交叉審查");
    assert.equal(get("svg-stage").textContent, "交叉審查");
    assert.equal(get("board-count").textContent, "4 / 9 份回覆（各輪 3 / 1 / 0）");
    assert.equal(get("state-GPT").textContent, "已核准席位（非即時在線證明）");
    assert.equal(get("seat-GPT").dataset.state, "approved");
    assert.equal(get("meeting-source").textContent, "DOCKER TEST · 合成");
    assert.deepEqual([get("refresh").disabled, get("refresh").getAttribute("aria-busy")], [false, "false"]);
    assert.equal(get("quota").children[0].children[1].textContent, "5 小時");
    locales[0].click();
    assert.equal(documentElement.lang, "en");
    assert.equal(saved.get("tri-agent-room.locale"), "en");
    assert.equal(locales[0].getAttribute("aria-pressed"), "true");
    assert.equal(locales[1].getAttribute("aria-pressed"), "false");
    assert.equal(get("badge").textContent, "Docker Test · Synthetic data");
    assert.equal(get("title").textContent, "AI Office");
    assert.equal(get("phase").textContent, "Peer review");
    assert.equal(get("svg-stage").textContent, "PEER REVIEW");
    assert.equal(get("avatar-GPT").getAttribute("aria-label"), "Dot (GPT) illustrative avatar");
    const cards = get("quota").children;
    assert.deepEqual(Array.from(cards, card => card.children[0].textContent),
      ["Dot · Subscription · Personal test", "Claude Duet", "Grok Bot"]);
    assert.equal(cards[2].children[1].textContent, "Unknown");
    assert.equal(cards[0].children[1].textContent, "5-hour");
    assert.equal(cards[0].children[3].textContent, "Window 2");
    const quotaLabels = get("quota").children[0].children[2].children.map(node => node.textContent);
    assert.ok(quotaLabels.includes("Stale"));
    assert.ok(quotaLabels.includes("Synthetic self-report"));
    get("office-lite").click();
    assert.equal(get("office-lite").getAttribute("aria-pressed"), "true");
    assert.equal(saved.get("tri-agent-room.office-lite"), "true");
    if (failure === "none") assert.deepEqual(lites, [false, true]);
    expiry();
    assert.equal(get("phase").textContent, "Unable to verify remote status");
    assert.equal(get("board-count").textContent, "— / 9 replies (unknown)");
    assert.equal(get("state-GPT").textContent, "Status unknown");
    assert.equal(get("meeting-source").textContent, "DOCKER TEST · UNVERIFIED");
    assert.deepEqual(Array.from(get("quota").children, card => card.children.map(node => node.textContent)),
      [["Dot", "Unknown"], ["Claude Duet", "Unknown"], ["Grok Bot", "Unknown"]]);
    await get("refresh").click();
    assert.equal(get("phase").textContent, "Peer review");
    available = false;
    await get("refresh").click();
    assert.equal(reads, 3);
    assert.equal(get("instance").textContent, "Status unavailable");
    assert.equal(get("phase").textContent, "Unable to verify remote status");
    // Stale or failed reads never stop a walk midway: motion keeps the last read
    // phase (so it finishes and stays), while labels and gestures say unknown.
    if (failure === "none") {
      assert.equal(phases.at(-1), "review");
      assert.deepEqual(phases.slice(phases.indexOf("review")).filter(phase => phase !== "review"), []);
    }
    assert.equal(room.getAttribute("data-snapshot"), "unknown");
  });
}

test("bound quota failure clears quota only and rejects mixed workspace configuration", async () => {
  const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
  const binding = { ...scope, workspace: "personal", accountId: "account-syn-a", seat: "dot", billing: "subscription",
    poolId: "pool-syn-a", connectionId: "connection-syn-a", provider: "provider-syn-a" };
  let quotaDown = false, reads = 0;
  const pool = { async connect() { return {
    async query(_sql, params) {
      reads++;
      assert.ok(params.includes("personal") && params.includes("account-syn-a"));
      if (quotaDown) throw new Error("Synthetic quota database unavailable");
      return { rows: [{ window_id: "private-window", source_kind: "official", reading: JSON.stringify({
        readingId: "private-reading", unit: "percent", limit: 100, remaining: 20, observedAt: "2030-01-01T04:00:00Z",
        staleAfter: null, resetKind: "none", resetsAt: null,
      }) }] };
    },
    release() {},
  }; } };
  const quota = { workspace: "personal", pool, now: () => "2030-01-01T04:30:00Z", resolveContext: () => binding,
    cards: [{ scope: binding, context: {}, windowLabels: { "private-window": "weekly" } }] };
  const options = { enabled: true, scope, quota, meetingId: "fixed-meeting", taskId: "t", operatorGrantRef: "grant-syn-preview",
    now: () => 1000, openStore: () => ({ transaction: work => work({ get: key => key.startsWith("grant")
      ? { kind: "operator", seat: null, revoked: false, expiresAt: 2000 } : undefined }) }),
    meeting: { operate: () => ({ id: "fixed-meeting", open: true, phase: "proposal", counts: { proposal: 0, review: 0, revision: 0 }, grants: {} }) },
  };
  assert.throws(() => createPortableOfficeSnapshot({ ...options, quota: { ...quota, workspace: "company" } }), /unavailable/);
  const snapshot = createPortableOfficeSnapshot(options);
  assert.deepEqual(await snapshot.read({ ...scope, kind: "agent" }), { available: false });
  assert.equal(reads, 0);
  const viewer = { ...scope, kind: "operator" };
  const initial = await snapshot.read(viewer);
  assert.equal(initial.quota[0].windows[0].label, "weekly");
  assert.equal(initial.quota[0].windows[0].readings[0].remaining, 20);
  assert.throws(() => createPortableOfficeSnapshot({ ...options, quota: { ...quota,
    cards: [{ ...quota.cards[0], windowLabels: { "private-window": "<img>" } }],
  } }), /unavailable/);
  assert.doesNotMatch(JSON.stringify(initial), /private-(?:window|reading)|account-syn/);
  quotaDown = true;
  const degraded = await snapshot.read(viewer);
  assert.deepEqual(degraded, { ...initial, quota: [{ seat: "dot", billing: "subscription", workspace: "personal", windows: [] }] });
  quotaDown = false;
  assert.deepEqual(await snapshot.read(viewer), initial);
});
