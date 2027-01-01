// Package K: a synthetic callback for the Test runtime, so MCP Events can run end to
// end with no egress at all. It is both the DNS resolver and the HTTPS transport
// that the events runtime requires (office-mcp-events-runtime.mjs): it opens no
// socket, resolves nothing, and sends nothing anywhere. A request to one of its
// configured host names is answered in process like a well-behaved receiver would:
// a verification challenge is echoed, an event is acknowledged with 200 and kept in
// a bounded list of receipts (id, subscription, timestamp, body bytes). A host name
// it was not configured with does not resolve.
//
// The address it returns is only a label that passes the public-address guard; the
// transport never connects to it. Test only, default off, imported by no runtime.

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const LABEL_ADDRESS = "203.0.114.10";

/**
 * createSyntheticCallback({ hosts, maxReceipts }) -> { resolve(host), transport: { post(request) }, receipts(), stats() }
 */
export function createSyntheticCallback({ hosts, maxReceipts = 100 } = {}) {
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > 8 || !hosts.every(host => typeof host === "string" && HOST.test(host))) {
    throw new TypeError("One to eight synthetic callback host names are required");
  }
  if (!Number.isSafeInteger(maxReceipts) || maxReceipts < 1 || maxReceipts > 10000) throw new TypeError("maxReceipts must be 1-10000");
  const allowed = new Set(hosts);
  const kept = [];
  const stats = { verifications: 0, events: 0, refused: 0 };

  async function resolve(host) {
    if (!allowed.has(host)) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return [{ address: LABEL_ADDRESS, family: 4 }];
  }
  async function post({ address, servername, host, headers, body, maxResponseBytes } = {}) {
    if (address !== LABEL_ADDRESS || !allowed.has(servername) || host !== servername || !Buffer.isBuffer(body)) {
      stats.refused++;
      throw Object.assign(new Error("refused"), { reason: "blocked_address" });
    }
    let parsed;
    try { parsed = JSON.parse(body.toString("utf8")); } catch { return { status: 400, body: Buffer.from("{}") }; }
    if (parsed?.type === "verification" && typeof parsed.challenge === "string") {
      stats.verifications++;
      const answer = Buffer.from(JSON.stringify({ challenge: parsed.challenge }));
      return { status: 200, body: answer.length <= maxResponseBytes ? answer : Buffer.alloc(0) };
    }
    stats.events++;
    kept.push(Object.freeze({ host: servername, id: headers?.["webhook-id"], subscriptionId: headers?.["x-mcp-subscription-id"],
      timestamp: headers?.["webhook-timestamp"], signature: headers?.["webhook-signature"], body: Buffer.from(body) }));
    if (kept.length > maxReceipts) kept.shift();
    return { status: 200, body: Buffer.from("{}") };
  }
  return Object.freeze({ resolve, transport: Object.freeze({ post }), receipts: () => kept.slice(), stats: () => ({ ...stats }) });
}
