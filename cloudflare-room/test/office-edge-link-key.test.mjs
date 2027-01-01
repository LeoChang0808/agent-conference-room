// Package M: the edge link key. Fictional bindings and random keys only; offline.
import assert from "node:assert/strict";
import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkBinding, EDGE_LINK_HOST, edgeLinkIdentity, newEdgeLinkKeyText, parseEdgeLinkKey, readEdgeLinkKeyFile, sameSecret }
  from "../src/office-edge-link-key.mjs";

const BINDING = { tenant: "tenant-company-a", officeId: "office-test-a", roomId: "room-test-a" };
const request = { method: "POST", path: "/internal/seat-gate/v1", time: 1, nonce: "0".repeat(32), body: Buffer.from("{}") };

test("a key is bound to one tenant and room, and the HMAC key is derived from that binding", () => {
  const text = newEdgeLinkKeyText(BINDING);
  const a = edgeLinkIdentity(parseEdgeLinkKey(text), BINDING);
  assert.match(a.keyId, /^svc-edge-link-[0-9a-f]{12}$/);
  assert.equal(EDGE_LINK_HOST, "core.edge-link");
  const signature = a.sign(request);
  assert.equal(edgeLinkIdentity(parseEdgeLinkKey(text), BINDING).verify({ ...request, keyId: a.keyId }, signature), true);
  // The same stored secret, derived for another tenant or room, is another key: the signature does not verify.
  for (const other of [{ tenant: "tenant-company-b" }, { officeId: "office-test-b" }, { roomId: "room-test-b" }]) {
    const key = parseEdgeLinkKey(text);
    key.binding = { ...key.binding, ...other };
    assert.equal(edgeLinkIdentity(key, { ...BINDING, ...other }).verify({ ...request, keyId: a.keyId }, signature), false, JSON.stringify(other));
  }
  // A reader whose own binding differs refuses the key before deriving anything, and the secret is zeroed either way.
  const key = parseEdgeLinkKey(text);
  assert.throws(() => edgeLinkIdentity(key, { ...BINDING, tenant: "tenant-company-b" }), { code: "E_EDGE_LINK_BINDING" });
  assert.ok(key.secret.every(byte => byte === 0));
  assert.ok(!JSON.stringify(a).includes(JSON.parse(text).secret), "the identity never shows the secret");
});

test("only the exact key form is accepted", () => {
  const value = JSON.parse(newEdgeLinkKeyText(BINDING));
  for (const bad of [{ ...value, schema: "x" }, { ...value, keyId: "svc-seat-test-01020304" }, { ...value, secret: "c2hvcnQ" },
    { ...value, tenant: "personal" }, { ...value, officeId: "office-a" }, { ...value, roomId: "room-a" }, { ...value, extra: 1 },
    (({ tenant, ...rest }) => rest)(value)]) {
    assert.throws(() => parseEdgeLinkKey(JSON.stringify(bad)), { code: "E_EDGE_LINK_KEY" }, JSON.stringify(bad));
  }
  assert.throws(() => parseEdgeLinkKey("not json"), { code: "E_EDGE_LINK_KEY" });
  assert.throws(() => checkBinding({ ...BINDING, roomId: "room-test-A" }), { code: "E_EDGE_LINK_BINDING" });
  assert.equal(sameSecret(Buffer.alloc(32, 1), Buffer.alloc(32, 1)), true);
  assert.equal(sameSecret(Buffer.alloc(32, 1), Buffer.alloc(32, 2)), false);
});

test("the key file is a regular owner-only 0600 file with one link, never through a link", async () => {
  const root = await mkdtemp(join(tmpdir(), "m-key-"));
  try {
    const path = join(root, "key.json");
    await writeFile(path, newEdgeLinkKeyText(BINDING), { mode: 0o600 });
    assert.equal((await readEdgeLinkKeyFile(path)).binding.roomId, BINDING.roomId);
    await assert.rejects(readEdgeLinkKeyFile(join(root, "missing.json")), { code: "E_EDGE_LINK_KEY_MISSING" });
    await assert.rejects(readEdgeLinkKeyFile(path, { owner: process.getuid() + 1 }), { code: "E_EDGE_LINK_KEY_UNSAFE" });
    for (const mode of [0o640, 0o400, 0o700]) {
      await chmod(path, mode);
      await assert.rejects(readEdgeLinkKeyFile(path), { code: "E_EDGE_LINK_KEY_UNSAFE" }, mode.toString(8));
    }
    await chmod(path, 0o600);
    await symlink(path, join(root, "linked.json"));
    await assert.rejects(readEdgeLinkKeyFile(join(root, "linked.json")), { code: "E_EDGE_LINK_KEY_UNSAFE" });
    await link(path, join(root, "hard.json"));
    await assert.rejects(readEdgeLinkKeyFile(path), { code: "E_EDGE_LINK_KEY_UNSAFE" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
