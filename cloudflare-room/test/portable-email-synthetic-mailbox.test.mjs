// The explicitly fake in-browser delivery: bound, one-use, bounded TTL and memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSyntheticEmailMailbox } from "../src/portable-email-synthetic-mailbox.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const ONE = Object.freeze({ browserHash: sha("one"), priorHash: null });
const TWO = Object.freeze({ browserHash: sha("two"), priorHash: null });
const message = (code = "12345678") => ({ environment: "test", purpose: "login", email: "a@example.invalid", code });

test("a code is kept only for the browser whose send is running, and shown to it once", async () => {
  let clock = 1000;
  const box = createSyntheticEmailMailbox({ now: () => clock, ttlMs: 500 });
  assert.equal(await box.deliver(message()), false, "no binding, nothing kept");
  assert.equal(await box.run(ONE, () => box.deliver(message())), true);
  assert.equal(box.take(TWO), null);
  assert.equal(box.take({ ...ONE, priorHash: sha("prior") }), null);
  assert.deepEqual(box.take(ONE), { email: "a@example.invalid", code: "12345678" });
  assert.equal(box.take(ONE), null);
  await box.run(ONE, async () => { await Promise.resolve(); return box.deliver(message("87654321")); });
  clock += 500;
  assert.equal(box.take(ONE), null, "expired");
  assert.equal(box.size(), 0);
});

test("a newer send replaces the older code; memory and inputs are bounded", async () => {
  const box = createSyntheticEmailMailbox({ now: () => 1, maxHeld: 1 });
  await box.run(ONE, () => box.deliver(message("11111111")));
  await box.run(ONE, () => box.deliver(message("22222222")));
  assert.equal(await box.run(TWO, () => box.deliver(message("33333333"))), false, "memory full");
  assert.equal(box.take(ONE).code, "22222222");
  for (const bad of [{ ...message(), environment: "production" }, { ...message(), email: "a@example.com" },
    { ...message(), code: "1234" }, { ...message(), purpose: "reset" }]) {
    assert.equal(await box.run(ONE, () => box.deliver(bad)), false);
  }
  assert.throws(() => box.run({ browserHash: "x", priorHash: null }, () => {}), TypeError);
  assert.equal(box.take({ browserHash: "x" }), null);
  assert.throws(() => createSyntheticEmailMailbox({ now: () => 1, ttlMs: 10 * 60_000 }), TypeError);
  assert.throws(() => createSyntheticEmailMailbox({}), TypeError);
});
