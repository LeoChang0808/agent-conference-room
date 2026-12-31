// Synthetic loopback hint transport. Each instance has one fixed recipient
// and an ephemeral signing key. The receiver delegates to the existing sink.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

const PATH = "/synthetic-notify";
const LIMIT = 512;
const MAX_IN_FLIGHT = 8;
const FRESH_MS = 5000;
const DRAIN_MS = 1000;
const TYPE = "application/json";
const error = code => Object.assign(new Error(code), { code });
const clock = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const exact = (value, fields) => value && typeof value === "object" && !Array.isArray(value) &&
  Reflect.ownKeys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > LIMIT) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function createRoomNotificationHttp({
  environment, officeId, roomId, recipient, sink, now = Date.now, senderNow = now, timeoutMs = 750, enabled = false,
} = {}) {
  if (enabled === true && (environment !== "test" || typeof officeId !== "string" ||
      !/^office-syn-[A-Za-z0-9._-]{1,117}$/.test(officeId) || typeof roomId !== "string" ||
      !/^room-syn-[A-Za-z0-9._-]{1,119}$/.test(roomId) || !["dot", "claude", "grok", "operator"].includes(recipient) ||
      typeof sink?.receive !== "function" || typeof now !== "function" || typeof senderNow !== "function" ||
      !positive(timeoutMs) || timeoutMs >= FRESH_MS)) throw new TypeError("Explicit synthetic notification scope required");
  const domain = JSON.stringify(["room-notify-v2", environment, officeId, roomId, recipient, "POST", PATH]);
  const key = enabled === true ? randomBytes(32) : undefined;
  const sign = body => createHmac("sha256", key).update(domain).update("\n").update(body).digest();
  const matches = ({ deliveryId, position, seq }) => positive(position) && positive(seq) &&
    deliveryId === `syn-delivery:${officeId}:${roomId}:${recipient}:${seq}`;
  const canonical = ({ deliveryId, position, seq, issuedAt, nonce }) =>
    JSON.stringify({ deliveryId, position, seq, issuedAt, nonce });
  const pending = new Map(), entered = new Set();
  let starting, closing, origin, active = 0;

  function reply(res, status) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { "Cache-Control": "no-store", Connection: "close" }).end();
  }

  async function receive(req, res) {
    const h = req.headersDistinct;
    if (h.host?.length !== 1 || h.host[0] !== new URL(origin).host || h.origin) return reply(res, 403);
    if (req.url !== PATH) return reply(res, 404);
    if (req.method !== "POST") return reply(res, 405);
    if (h["content-type"]?.length !== 1 || h["content-type"][0] !== TYPE || h["content-encoding"]) return reply(res, 415);
    const sig = h["x-synthetic-signature"];
    if (sig?.length !== 1 || !/^[a-f0-9]{64}$/.test(sig[0])) return reply(res, 401);
    if (Number(req.headers["content-length"]) > LIMIT) return reply(res, 413);

    const body = await readBody(req);
    if (body === undefined) return reply(res, 413);
    if (closing || res.destroyed || res.writableEnded) return;
    if (!timingSafeEqual(sign(body), Buffer.from(sig[0], "hex"))) return reply(res, 401);
    let message;
    try { message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
    catch { return reply(res, 400); }
    if (!exact(message, ["deliveryId", "position", "seq", "issuedAt", "nonce"]) || !matches(message) ||
        typeof message.nonce !== "string" || !/^[a-f0-9]{32}$/.test(message.nonce) || !clock(message.issuedAt) || body.toString("utf8") !== canonical(message)) return reply(res, 400);
    const at = now();
    if (!clock(at) || at < message.issuedAt || at - message.issuedAt >= FRESH_MS) return reply(res, 401);
    const delivery = pending.get(message.nonce);
    if (!delivery || delivery.signal.aborted) return reply(res, 401);
    if (delivery.used) return reply(res, 409);
    delivery.used = true;
    const { deliveryId, position, seq } = message;
    const work = Promise.resolve().then(() => {
      if (closing || res.destroyed || res.writableEnded || delivery.signal.aborted) throw error("E_NOTIFY_UNAVAILABLE");
      return delivery.receive({ deliveryId, position, seq });
    });
    entered.add(work);
    try {
      await work;
      if (closing) return reply(res, 503);
      if (delivery.signal.aborted) return reply(res, 408);
      return reply(res, 204);
    } finally { entered.delete(work); }
  }

  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 2000, requestTimeout: 3000,
    connectionsCheckingInterval: 500 }, (req, res) => {
    req.on("error", () => {});
    if (closing || active >= MAX_IN_FLIGHT) return reply(res, 503);
    active++;
    const timer = setTimeout(() => {
      if (!req.complete) req.destroy();
      else reply(res, 408);
    }, timeoutMs);
    void receive(req, res).catch(failure => {
      const status = failure?.code === "E_OUTBOX_CORRUPT" ? 500
        : [403, 409].includes(failure?.status) ? failure.status : 503;
      reply(res, status);
    }).finally(() => { clearTimeout(timer); active--; });
  });
  server.maxConnections = MAX_IN_FLIGHT * 2;

  async function send(message, receive, signal) {
    if (!origin || closing || pending.size >= MAX_IN_FLIGHT) throw error("E_NOTIFY_UNAVAILABLE");
    if (!exact(message, ["deliveryId", "position", "seq"]) || !matches(message)) throw error("E_DELIVERY_MISMATCH");
    const issuedAt = senderNow();
    if (!clock(issuedAt)) throw error("E_NOTIFY_UNAVAILABLE");
    const nonce = randomBytes(16).toString("hex");
    const body = canonical({ ...message, issuedAt, nonce });
    const signature = sign(body).toString("hex");
    if (pending.has(nonce)) throw error("E_NOTIFY_UNAVAILABLE");
    const timer = AbortSignal.timeout(timeoutMs);
    const cancellation = signal ? AbortSignal.any([signal, timer]) : timer;
    if (cancellation.aborted) throw error("E_NOTIFY_UNAVAILABLE");
    pending.set(nonce, { receive, signal: cancellation, used: false });
    try {
      const response = await fetch(origin + PATH, {
        method: "POST", headers: { "Content-Type": TYPE, "X-Synthetic-Signature": signature },
        body, redirect: "error", signal: cancellation,
      });
      if (response.status !== 204) throw error(response.status === 500 ? "E_OUTBOX_CORRUPT" : "E_NOTIFY_REJECTED");
    } catch (failure) {
      if (["E_OUTBOX_CORRUPT", "E_NOTIFY_REJECTED"].includes(failure?.code)) throw failure;
      throw error("E_NOTIFY_UNAVAILABLE");
    } finally {
      pending.delete(nonce);
    }
  }

  return Object.freeze({
    async start() {
      if (enabled !== true || starting || closing) throw error("E_NOTIFY_UNAVAILABLE");
      starting = once(server, "listening").then(() => {
        origin = `http://127.0.0.1:${server.address().port}`;
        return origin + PATH;
      });
      server.listen(0, "127.0.0.1");
      return starting;
    },
    send: (message, signal) => send(message, value => sink.receive(value), signal),
    // The worker's receive capability preserves its lease and abort boundary.
    transport: (message, receive, signal) => send(message, receive, signal),
    async close() {
      closing ??= Promise.resolve(starting).catch(() => {}).then(() => new Promise((resolve, reject) => {
        server.close(failure => {
          if (failure && failure.code !== "ERR_SERVER_NOT_RUNNING") reject(failure);
          else resolve();
        });
        server.closeAllConnections();
      }));
      await closing;
      if (!entered.size) return;
      let timer;
      try {
        await Promise.race([
          Promise.allSettled([...entered]),
          new Promise((_, reject) => { timer = setTimeout(() => reject(error("E_NOTIFY_NOT_DRAINED")), DRAIN_MS); }),
        ]);
      } finally { clearTimeout(timer); }
    },
  });
}
