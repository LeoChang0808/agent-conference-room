// Isolated, test-only Office preview. No browser-supplied room or task selector.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PHASES, SEATS } from "./core.mjs";

// The one repository-root file the page reads; the scene generator (only without
// a supplied scene) runs from the directory that holds it.
const MOTION = new URL("../../office_motion.js", import.meta.url);
const ROOT = new URL(".", MOTION);
const PAGE = new URL("./portable-office-preview/index.html", import.meta.url);
const SCRIPT = new URL("./portable-office-preview/preview.js", import.meta.url);
const ASSET_LIMIT = 2 * 1024 * 1024;
const DOT_PNG = "/avatars/dot.png";
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const UNKNOWN = Object.freeze({ available: false });
const QUOTA_WINDOW_LABELS = ["five_hour", "daily", "weekly", "monthly"];
const SEAT_RANK = ["not_requested", "revoked", "expired", "pending", "approved"];
const MEETING_TTL_MS = 12 * 60 * 60 * 1000; // Matches the synthetic meeting grant window.
const visible = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const check = condition => { if (!condition) throw new Error("Preview data unavailable"); };

export function meetingSnapshot(status, meetingId, now) {
  check(status.id === meetingId && typeof status.open === "boolean" &&
    [...PHASES, "awaiting_human", "closed"].includes(status.phase));
  const counts = Object.fromEntries(PHASES.map(phase => {
    const count = status.counts[phase];
    check(Number.isInteger(count) && count >= 0 && count <= SEATS.length);
    return [phase, count];
  }));
  const seats = Object.fromEntries(SEATS.map(seat => [seat, status.open ? "not_requested" : "closed"]));
  if (status.open) for (const grant of Object.values(status.grants)) {
    check(SEATS.includes(grant.seat) && ["pending", "approved", "revoked"].includes(grant.status));
    const age = now - grant.approvedAt;
    const state = grant.status !== "revoked" && !(age >= 0 && age < MEETING_TTL_MS) ? "expired" : grant.status;
    if (SEAT_RANK.indexOf(state) > SEAT_RANK.indexOf(seats[grant.seat])) seats[grant.seat] = state;
  }
  return { open: status.open, phase: status.phase, counts, seats };
}

async function notification(tx, task, scope) {
  if (task.state !== "reported") return "not_applicable";
  const { taskId, attempt, reportEventId } = task;
  check(visible(reportEventId));
  const suffix = `${taskId}:${attempt}:${reportEventId}`;
  const idem = await tx.get("idem:" + suffix);
  const seq = idem?.result?.event?.seq;
  check(Number.isSafeInteger(seq) && seq > 0);
  const [event, receipt, start, ready] = await Promise.all([
    tx.get("event:" + seq), tx.get(`receipt:${seq}:dot`), tx.get("start:" + suffix), tx.get("ready:" + suffix),
  ]);
  check(event?.schema === "ai-office.event.v1" && event.synthetic === true && event.type === "task.reported" &&
    event.seq === seq && event.taskId === taskId && event.attempt === attempt && event.eventId === reportEventId);
  if (receipt === undefined && start === undefined && ready === undefined) return "waiting";
  const deliveryId = `syn-delivery:${scope.officeId}:${scope.roomId}:dot:${seq}`;
  const marker = (record, schema) => record?.schema === schema && record.synthetic === true &&
    record.officeId === scope.officeId && record.roomId === scope.roomId && record.recipient === "dot" &&
    record.seq === seq && record.deliveryId === deliveryId;
  const reportMarker = (record, schema) => marker(record, schema) &&
    record.taskId === taskId && record.attempt === attempt && record.reportEventId === reportEventId;
  check(marker(receipt, "ai-office.receipt.v1") && Number.isFinite(Date.parse(receipt.receivedAt)) &&
    reportMarker(start, "ai-office.acceptance-start.v1") && start.startedAt === receipt.receivedAt);
  if (ready === undefined) return "received";
  check(reportMarker(ready, "ai-office.execution-ready.v1") && Date.parse(ready.readyAt) >= Date.parse(start.startedAt));
  return "ready";
}

// Load the optional repository only when a caller explicitly wires quota.
function quotaReaders(quota, fixed) {
  if (quota === undefined) return [];
  const { workspace, pool, resolveContext, now, cards } = quota;
  check(["personal", "company"].includes(workspace) && typeof pool?.connect === "function" &&
    typeof resolveContext === "function" && typeof now === "function" &&
    Array.isArray(cards) && cards.length <= 9);
  const keys = new Set();
  return Array.from(cards, ({ scope, context, windowLabels = {} }) => {
    check(scope?.environment === fixed.environment && scope.officeId === fixed.officeId &&
      scope.workspace === workspace && SEATS.includes(scope.seat) && ["subscription", "api", "dot"].includes(scope.billing));
    const key = scope.seat + ":" + scope.billing;
    check(!keys.has(key));
    keys.add(key);
    check(windowLabels !== null && typeof windowLabels === "object" && !Array.isArray(windowLabels));
    const ids = Reflect.ownKeys(windowLabels);
    check(ids.length <= 8 && ids.every(id => typeof id === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)));
    const labels = new Map(ids.map(id => [id, windowLabels[id]]));
    check([...labels.values()].every(label => QUOTA_WINDOW_LABELS.includes(label)));
    const bound = { ...scope };
    const base = { seat: bound.seat, billing: bound.billing, workspace };
    const unknown = { ...base, windows: [] };
    let view, pending;
    return async budget => {
      if (pending || budget <= 0) return unknown;
      pending = (async () => {
        const { createSyntheticQuotaPgView } = await import("./office-quota-pg.mjs");
        view ??= createSyntheticQuotaPgView({ scope: bound, pool, resolveContext, now, enabled: true });
        const data = await view.read(context);
        if (data.status !== "read") return unknown;
        return { ...base, windows: data.windows.map(({ windowId, readings }) => ({
          label: labels.get(windowId) ?? null,
          readings: readings.map(reading => ({
            state: reading.state, exhausted: reading.exhausted, unit: reading.unit, remaining: reading.remaining,
            source: reading.source.kind, observedAt: reading.observedAt, staleAfter: reading.staleAfter,
            resetsAt: reading.resetsAt, resetKind: reading.resetKind,
          })),
        })) };
      })().catch(() => unknown).finally(() => { pending = undefined; });
      let timer;
      try {
        return await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(unknown), Math.min(500, budget)); })]);
      } finally { clearTimeout(timer); }
    };
  });
}

export function createPortableOfficeSnapshot({
  scope, openStore, meeting, meetingContext, meetingId, taskId, operatorGrantRef, quota, now = Date.now, enabled = false,
} = {}) {
  check(scope?.environment === "test" && /^office-syn-[A-Za-z0-9._-]+$/.test(scope.officeId) &&
    /^room-syn-[A-Za-z0-9._-]+$/.test(scope.roomId) && visible(taskId) &&
    /^grant-syn-[A-Za-z0-9._-]+$/.test(operatorGrantRef) && typeof meeting?.operate === "function" &&
    typeof now === "function" && typeof openStore === "function");
  const fixed = Object.freeze({ environment: scope.environment, officeId: scope.officeId, roomId: scope.roomId });
  const store = openStore({ ...fixed, enabled });
  const readQuota = enabled === true ? quotaReaders(quota, fixed) : [];
  return Object.freeze({
    async read(viewer) {
      if (enabled !== true || viewer?.kind !== "operator" ||
          !Object.entries(fixed).every(([key, value]) => viewer[key] === value)) return UNKNOWN;
      const quotaDeadline = performance.now() + 1000;
      try {
        const task = await store.transaction(async tx => {
          const grant = await tx.get("grant:" + operatorGrantRef);
          check(grant?.kind === "operator" && grant.seat === null && !grant.revoked && now() < grant.expiresAt);
          const current = await tx.get("task:" + taskId);
          if (current === undefined) return null;
          return { state: current.state, criteria: current.acceptance.length,
            notification: await notification(tx, current, fixed) };
        });
        const [status, quota] = await Promise.all([
          meeting.operate(meetingContext, "status", { roomId: meetingId }),
          Promise.all(readQuota.map(read => read(quotaDeadline - performance.now()))),
        ]);
        return { available: true, meeting: meetingSnapshot(status, meetingId, now()), task, quota };
      } catch {
        return UNKNOWN;
      }
    },
  });
}

async function renderScene() {
  const { stdout } = await promisify(execFile)("python3", ["-IB", "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); from office_scene import render_office; print(render_office())",
    fileURLToPath(ROOT)], { maxBuffer: ASSET_LIMIT, timeout: 3000 });
  return stdout;
}

/** Validates optional Dot portrait bytes (PNG magic, IHDR, at most 2 MiB). */
export function dotAvatar(bytes) {
  if (bytes === undefined) return undefined;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 33 || bytes.byteLength > ASSET_LIMIT) {
    throw new TypeError("Invalid Dot PNG size or type");
  }
  const png = Buffer.from(bytes);
  if (!png.subarray(0, 8).equals(PNG_MAGIC) || png.readUInt32BE(8) !== 13 ||
      png.toString("ascii", 12, 16) !== "IHDR" || png.readUInt32BE(16) === 0 || png.readUInt32BE(20) === 0) {
    throw new TypeError("Invalid Dot PNG header");
  }
  return png;
}

export const OFFICE_PREVIEW_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** Static files only. Scene and avatar inputs come from the server build. */
export async function loadPortableOfficeAssets({ sceneSvg, dot, accountLink = false, accountSnapshot = false, boardSource } = {}) {
  if (boardSource !== undefined && boardSource !== "test-seat") throw new TypeError("Unknown board source");
  const assets = new Map();
  const [html, script, motion, scene] = await Promise.all([
    readFile(PAGE, "utf8"), readFile(SCRIPT, "utf8"),
    readFile(MOTION, "utf8"),
    sceneSvg === undefined ? renderScene() : sceneSvg,
  ]);
  if (typeof scene !== "string" || Buffer.byteLength(scene) > ASSET_LIMIT ||
      !scene.trim().startsWith("<svg ") || !scene.trim().endsWith("</svg>") ||
      !scene.includes('id="svg-stage"') || !scene.includes('href="/avatars/dot.png"')) {
    throw new TypeError("Expected the complete trusted office scene SVG");
  }
  // The original vector portrait sits below the optional image in the SVG.
  // Omit just the image overlays when no portrait was supplied.
  const art = dot ? scene : scene.replace(/<image href="\/avatars\/dot\.png"[^>]*\/>/g, "");
  // The Account shell links back to /account (sign-in and sign-out) and hides
  // the refresh control when no owner snapshot is wired.
  const shell = html
    .replace("<!--ACCOUNT_LINK-->", accountLink ? '<a id="account-link" href="/account">帳號與登出</a>' : "")
    .replace("__REFRESH_HIDDEN__", accountLink && !accountSnapshot ? " hidden" : "")
    // The real-seat Test page (Account server only) reads /test-seat/board; otherwise the markup is unchanged.
    .replace("<body__BOARD_SOURCE__>", boardSource === "test-seat" && accountLink ? '<body data-board-source="test-seat">' : "<body>");
  assets.set("/", ["text/html; charset=utf-8", shell.replace("__OFFICE_SCENE__", () => art)]);
  if (dot) assets.set(DOT_PNG, ["image/png", dot]);
  assets.set("/preview.js", ["text/javascript; charset=utf-8", script]);
  assets.set("/office_motion.js", ["text/javascript; charset=utf-8", motion]);
  return assets;
}

/** sceneSvg and dotPng are trusted build/server assets, never request data. */
export function createPortableOfficePreview({ enabled = false, snapshot, resolveViewer, sceneSvg, dotPng } = {}) {
  if (enabled === true && (typeof snapshot?.read !== "function" || typeof resolveViewer !== "function")) {
    throw new TypeError("A fixed snapshot and trusted viewer resolver are required");
  }
  let assets = new Map();
  const dot = enabled === true ? dotAvatar(dotPng) : undefined;
  const instance = "local-" + randomUUID().slice(0, 8);
  let starting, closing, active = 0, origin;
  function reply(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
    res.writeHead(status, { ...extra, "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer", "Connection": "close",
      "Content-Security-Policy": OFFICE_PREVIEW_CSP,
    });
    res.end(body);
  }
  const unknown = (res, status) => reply(res, status, JSON.stringify(UNKNOWN));

  async function route(req, res, signal) {
    const headers = req.headersDistinct;
    if (headers.host?.length !== 1 || headers.host[0] !== new URL(origin).host ||
        (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== origin))) {
      return unknown(res, 403);
    }
    if (req.method !== "GET" || req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0)) {
      return unknown(res, 405);
    }
    const site = headers["sec-fetch-site"], mode = headers["sec-fetch-mode"], dest = headers["sec-fetch-dest"];
    if ([site, mode, dest].some(value => value && value.length !== 1)) return unknown(res, 403);
    // Browser metadata can allow navigation to the data-free shell only.
    // Metadata-free HTTP clients still need the trusted cookie for snapshots.
    if (req.url === "/") {
      if ((site || dest || mode?.[0] === "navigate") &&
          (mode?.[0] !== "navigate" || dest?.[0] !== "document" ||
            !["none", "same-origin", "same-site", "cross-site"].includes(site?.[0]))) return unknown(res, 403);
    } else if (((site || dest) && site?.[0] !== "same-origin") ||
        mode?.[0] === "navigate" || ["document", "iframe", "frame"].includes(dest?.[0])) {
      return unknown(res, 403);
    }

    if (req.url !== "/snapshot" && !assets.has(req.url)) return unknown(res, 404);
    // Static assets contain no state. The resolver only sees the same-origin
    // request cookie, and the projector verifies its trusted scope again.
    if (req.url !== "/snapshot" && req.url !== DOT_PNG) {
      const [type, body] = assets.get(req.url);
      return reply(res, 200, body, type);
    }
    if (headers.cookie?.length !== 1) return unknown(res, 401);
    const viewer = await resolveViewer(headers.cookie[0], { signal });
    if (signal.aborted || res.destroyed) return;
    if (!viewer) return unknown(res, 401);
    const data = await snapshot.read(viewer);
    if (signal.aborted || res.destroyed) return;
    // The optional local portrait goes only to a viewer the trusted snapshot
    // accepts right now; every other caller gets the same opaque 401.
    if (req.url === DOT_PNG) {
      if (data?.available !== true) return unknown(res, 401);
      const [type, body] = assets.get(DOT_PNG);
      return reply(res, 200, body, type, { "Cross-Origin-Resource-Policy": "same-origin", Vary: "Cookie" });
    }
    if (signal.aborted || res.destroyed) return;
    if (!data.available) return unknown(res, 503);
    reply(res, 200, JSON.stringify({ ...data, instance, checkedAt: new Date().toISOString() }));
  }

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 2000, requestTimeout: 4000 }, (req, res) => {
    if (closing || active >= 12) return unknown(res, 503);
    active++;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      if (!res.destroyed && !res.writableEnded) unknown(res, 503);
    }, 2000);
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    req.on("error", () => controller.abort());
    void route(req, res, controller.signal).catch(() => {
      if (!res.destroyed && !res.writableEnded && !res.headersSent) unknown(res, 503);
    }).finally(() => { clearTimeout(timer); active--; });
  });
  server.maxConnections = 24;

  return Object.freeze({
    async start() {
      if (enabled !== true) throw new Error("Portable Office preview disabled");
      if (starting || closing) throw new Error("Preview already started or closed");
      starting = (async () => {
        assets = await loadPortableOfficeAssets({ sceneSvg, dot });
        const listening = once(server, "listening");
        server.listen(0, "127.0.0.1");
        await listening;
        origin = `http://127.0.0.1:${server.address().port}`;
        return origin;
      })();
      return starting;
    },
    close() {
      closing ??= Promise.resolve(starting).catch(() => {}).then(() => new Promise((resolve, reject) => {
        server.close(error => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        });
        server.closeAllConnections();
      }));
      return closing;
    },
  });
}
