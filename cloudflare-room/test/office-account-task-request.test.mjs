// Offline checks of the owner task-request input rules and the service's refusals; the
// database behaviour is in office-account-task-request-pg.integration.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { createPgTaskRequestService, taskRequestInput } from "../src/office-account-task-request.mjs";

const ok = { requestKey: "k".repeat(24), title: "Review the plan", description: "Line one\nLine two" };

test("the request body is exactly the three contract fields, within the limits", () => {
  assert.deepEqual(taskRequestInput(ok), ok);
  assert.deepEqual(taskRequestInput({ ...ok, description: "" }), { ...ok, description: "" });
  assert.deepEqual(taskRequestInput({ ...ok, title: "\u{1F600}".repeat(120) }).title.length, 240);
  for (const [label, value] of [["null", null], ["array", [ok]], ["extra", { ...ok, seat: "dot" }], ["missing", { title: "t", description: "" }],
    ["key short", { ...ok, requestKey: "k".repeat(15) }], ["key long", { ...ok, requestKey: "k".repeat(65) }],
    ["key char", { ...ok, requestKey: "k".repeat(20) + "." }], ["empty title", { ...ok, title: "" }],
    ["long title", { ...ok, title: "t".repeat(121) }], ["leading space", { ...ok, title: " t" }], ["trailing nbsp", { ...ok, title: "t\u00a0" }],
    ["title newline", { ...ok, title: "a\nb" }], ["title C1", { ...ok, title: "a\u0085" }], ["title DEL", { ...ok, title: "a\u007f" }],
    ["long description", { ...ok, description: "d".repeat(2001) }], ["description CR", { ...ok, description: "a\rb" }],
    ["description NUL", { ...ok, description: "a\u0000" }], ["lone surrogate", { ...ok, title: "a\ud800" }],
    ["number", { ...ok, title: 7 }], ["prototype key", JSON.parse('{"__proto__":1,"title":"t","description":""}')]]) {
    assert.equal(taskRequestInput(value), null, label);
  }
});

test("the service is for one enabled Test Account office and one real-seat room, and refuses bad digests locally", async () => {
  const pool = { connect() { throw new Error("no database may be opened"); } };
  const base = { pool, environment: "test", accountOfficeId: "office-acct-a", officeId: "office-test-a", roomId: "room-test-a", enabled: true };
  for (const bad of [{ enabled: false }, { environment: "live" }, { accountOfficeId: "" }, { officeId: "office-a" }, { roomId: "room-syn-a" },
    { timeoutMs: 0 }, { pool: {} }]) {
    assert.throws(() => createPgTaskRequestService({ ...base, ...bad }), TypeError, JSON.stringify(bad));
  }
  const service = createPgTaskRequestService(base);
  assert.deepEqual(await service.submit({ tokenHash: "x", csrfHash: "a".repeat(64), ...ok }), { status: "invalid" });
  assert.deepEqual(await service.submit({ tokenHash: "a".repeat(64), csrfHash: "a".repeat(64), ...ok, title: "" }), { status: "invalid" });
  assert.deepEqual(await service.list({ tokenHash: "A".repeat(64) }), { available: false });
});
