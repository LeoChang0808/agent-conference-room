// G2 unit tests on the memory backend with a mock resolver and transport: no database, package or network.
import assert from "node:assert/strict";
import test from "node:test";
import { isPublicAddress, signWebhook } from "../src/office-mcp-events-delivery.mjs";
import { createMemoryEventsBackend } from "../src/office-mcp-events-store.mjs";
import { CASES } from "./contracts/mcp-events-delivery-cases.mjs";

for (const [name, run] of CASES) test("delivery: " + name, () => run({ backend: createMemoryEventsBackend }));

test("Standard Webhooks signature matches the specification's test vector", () => {
  const key = Buffer.from("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "base64");
  assert.equal(signWebhook({ keys: [key], id: "msg_p5jXN8AQM9LWM0D4loKWxJek", timestamp: 1614265330,
    body: Buffer.from('{"test": 2432232314}') }), "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  assert.throws(() => signWebhook({ keys: [], id: "a", timestamp: 1, body: Buffer.from("x") }));
});

test("only globally reachable unicast addresses are public", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700::1111", "2001:4860::8888"]) assert.equal(isPublicAddress(address), true, address);
  for (const address of ["10.1.2.3", "172.16.5.4", "192.168.1.1", "169.254.169.254", "127.0.0.1", "0.0.0.0", "100.64.0.1", "198.18.0.1",
    "192.0.2.1", "203.0.113.5", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "fd12::1", "::ffff:8.8.8.8",
    "::ffff:10.0.0.1", "64:ff9b::808:808", "2002::1", "2001::1", "2001:db8::1", "3fff::1", "ff02::1", "receiver.example.net", ""]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("the case runner takes a transport factory and keeps the mock as the default", async () => {
  const { mockTransport } = await import("./contracts/mcp-events-delivery-cases.mjs");
  let made = 0;
  const [, run] = CASES.find(([name]) => name.startsWith("a committed completion"));
  await run({ backend: createMemoryEventsBackend, transport: () => { made++; return mockTransport(); } });
  assert.equal(made, 1);
});

test("a transport that throws a known reason keeps it", async () => {
  const { postSigned, createDestinationGuard } = await import("../src/office-mcp-events-delivery.mjs");
  const guard = createDestinationGuard({ resolve: async () => [{ address: "8.8.8.8", family: 4 }] });
  const limits = { timeoutMs: 1000, maxResponseBytes: 16 };
  const sleep = (ms, signal) => new Promise(resolve => signal?.addEventListener("abort", resolve, { once: true }));
  for (const reason of ["blocked_address", "response_too_large", "tls", "timeout", "anything-else"]) {
    const transport = { post: async () => { throw Object.assign(new Error("x"), { reason }); } };
    const answer = await postSigned({ transport, guard, url: "https://a.example.net/x", headers: {}, body: Buffer.from("{}"), limits, sleep });
    assert.equal(answer.reason, reason === "anything-else" ? "unreachable" : reason);
  }
});
