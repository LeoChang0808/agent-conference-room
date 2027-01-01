// The gateway of the seat fixture, on the edge and core networks. It listens on
// the edge network only, inside the compose project; nothing is published. With
// package A's adapter it asks the core seat gate over the core network; without
// it, every request fails closed.
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createGatewayNodeListener, createOfficeMcpGateway } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { readWhenReady } from "./handoff.mjs";
import { fileKillSwitch } from "./kill-switch.mjs";
import { sleep } from "./sleep.mjs";
import { unwiredGate } from "./wiring.mjs";
import { CLIENT_LIMITS, GATEWAY_LIMITS, NET, PATHS, WAIT_MS } from "./fixture.mjs";

export { sleep };

export async function gatewayGate({ adapter, paths = PATHS, baseUrl = `http://${NET.core.alias}:${NET.core.port}` }) {
  if (!adapter.wired) return unwiredGate();
  const { keyId, secret } = JSON.parse(await readWhenReady(paths.serviceHandoff, { waitMs: WAIT_MS }));
  const key = Buffer.from(secret, "base64url");
  const identity = adapter.identity.createServiceIdentity({ keyId, secret: key });
  key.fill(0);
  // The client's own node:http transport (agent: false) sends only the headers it signs.
  return adapter.client.createCoreSeatGateClient({ enabled: true, baseUrl, identity,
    limits: CLIENT_LIMITS, now: Date.now, random: size => randomBytes(size) });
}

export function buildGateway({ gate, enabled, paths = PATHS, log = () => {} }) {
  return createOfficeMcpGateway({ enabled, killSwitch: fileKillSwitch(paths.control), gate,
    allowedHost: `${NET.gateway.alias}:${NET.gateway.port}`, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/,
    limits: GATEWAY_LIMITS, now: Date.now, sleep, log });
}

export async function runGateway({ signal, say, adapter, paths = PATHS, env = process.env }) {
  const gate = await gatewayGate({ adapter, paths });
  let refused = 0;
  const gateway = buildGateway({ gate, enabled: env.AI_OFFICE_GATEWAY_ENABLED === "true", paths,
    log: entry => { if (entry.status >= 400) refused++; } });
  const listener = createGatewayNodeListener(gateway, { maxBodyBytes: GATEWAY_LIMITS.maxBodyBytes, bodyTimeoutMs: 5000,
    maxHeaderCount: 32 });
  const server = createServer({ requestTimeout: 15000, headersTimeout: 5000, maxHeaderSize: 8192 }, listener);
  const { address } = await lookup(NET.gateway.alias, { family: 4 });
  await new Promise((resolve, reject) => server.once("error", reject).listen(NET.gateway.port, address, resolve));
  await writeFile(paths.ready("gateway"), "ready\n");
  say(adapter.wired ? "seat_topology_gateway_ready_wired" : "seat_topology_gateway_ready_unwired");
  try {
    await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true }));
  } finally {
    await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    say("seat_topology_gateway_stopped refused=" + refused);
  }
}
