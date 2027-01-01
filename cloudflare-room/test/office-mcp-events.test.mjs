// G1 unit tests on the memory backend: no database, package or network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { callbackUrl, canonicalJson, createOfficeMcpEvents, createSecretBox, decodeCursor, encodeCursor, parseSigningSecret }
  from "../src/office-mcp-events.mjs";
import { createMemoryEventsBackend } from "../src/office-mcp-events-store.mjs";
import { CASES, LIMITS } from "./contracts/mcp-events-cases.mjs";

for (const [name, run] of CASES) test("events: " + name, () => run({ backend: createMemoryEventsBackend }));

test("helpers: canonical JSON, secrets, URLs and cursors", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { z: 0, y: 2 }], c: null } }), '{"a":{"c":null,"d":[1,{"y":2,"z":0}]},"b":1}');
  assert.equal(parseSigningSecret("whsec_" + randomBytes(24).toString("base64")).length, 24);
  assert.equal(parseSigningSecret("whsec_" + randomBytes(64).toString("base64")).length, 64);
  assert.equal(parseSigningSecret("whsec_" + randomBytes(23).toString("base64")), null);
  assert.equal(parseSigningSecret("whsec_" + randomBytes(32).toString("base64url").replace(/[-_]/g, "") + "-"), null);
  assert.equal(callbackUrl("https://a.example.net/x?y=1"), "https://a.example.net/x?y=1");
  assert.equal(callbackUrl("https://a.example.net:443/x"), "https://a.example.net/x");
  for (const bad of ["https://a.local/x", "https://10.0.0.1/", "https://a.example.net/\\x", "ftp://a.example.net/", "https://a/x",
    "https://a.example.net/x ", "https://xn--.example.net/"]) assert.equal(callbackUrl(bad), null, bad);
  for (const seq of [0, 1, 255, 2 ** 40, Number.MAX_SAFE_INTEGER]) assert.deepEqual(decodeCursor(encodeCursor(7, seq)), { epoch: 7, seq });
  assert.equal(decodeCursor("cur_" + "_".repeat(22)), null);
  assert.equal(decodeCursor("cur_AAAAAAAAAAk"), null);
  const box = createSecretBox(randomBytes(32));
  const sealed = box.seal("whsec_x", "sub_a");
  assert.equal(box.open(sealed, "sub_a"), "whsec_x");
  assert.throws(() => createSecretBox(randomBytes(31)));
});

test("construction refuses undecided limits, rooms and dependencies", () => {
  const base = { killSwitch: () => false, now: () => 0, backend: createMemoryEventsBackend(), secretBox: createSecretBox(randomBytes(32)),
    verifier: { verify: async () => ({ ok: true }) }, authority: { current: async () => ({ active: true, expiresAt: 1 }) }, tenant: "tenant-company-a", environment: "test", officeId: "office-test-a", roomId: "room-test-a", limits: LIMITS };
  assert.ok(createOfficeMcpEvents(base));
  for (const change of [{ environment: "production" }, { tenant: undefined }, { tenant: "company" }, { officeId: "office-a" }, { roomId: "room-prod" }, { limits: { ...LIMITS, maxTtlMs: 10 ** 10 } },
    { limits: { ...LIMITS, extra: 1 } }, { limits: { ...LIMITS, minTtlMs: LIMITS.defaultTtlMs + 1 } }, { verifier: {} }, { backend: {} },
    { secretBox: {} }, { killSwitch: undefined }, { replay: 1 }, { authority: {} }]) {
    assert.throws(() => createOfficeMcpEvents({ ...base, ...change }), TypeError, JSON.stringify(Object.keys(change)));
  }
});
