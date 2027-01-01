// N7 B5: the owner meeting status source's pure parts, without a database: the row mapping, input refusal before
// any connection, and the exact reviewed role-list entry wired by N7. The SQL function
// itself is exercised on a real PostgreSQL in office-account-meeting-status-pg.integration.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { ACCOUNT_FUNCTIONS, CORE_FUNCTIONS, loadFunctionCheck } from "../../ops/seat-test-runtime/db-roles.mjs";
import * as source from "../src/office-account-meeting-status-pg.mjs";

const { OWNER_MEETING_STATUS_ROLE_ENTRY: ENTRY, OWNER_MEETING_STATUS_SIGNATURE, createPgOwnerMeetingStatusSource, ownerStatusFromSqlProjection } = source;
const R = "55555555-5555-4555-8555-555555555555";
const ACCEPT = [{ id: "c1", check: "A fictional check", evidence: "A fictional note" }];
const DECISION = { summary: "Fictional", evidence: [{ seat: "dot", phase: "revision" }, { seat: "claude", phase: "revision" }, { seat: "grok", phase: "revision" }],
  workstreams: [{ id: "draft", owner: "claude", verifier: "grok", title: "Draft", acceptance: ACCEPT }],
  unresolved: [{ seat: "dot", items: [] }, { seat: "claude", items: [] }, { seat: "grok", items: [] }], decidedBy: "dot", decidedAt: 1798790400000 };
const row = (schema, extra = {}) => ({ found: true, schema: "ai-office.meeting-thread." + schema, agenda: "Plan", phase: "proposal", version: 2,
  submitted: ["claude"], decision: null, generationAdvanced: false, ...extra });

test("the row maps to v1 unbound, v2 stale only when the generation moved, otherwise unconfirmed, never current", () => {
  assert.equal(ownerStatusFromSqlProjection(row("v1"), R).authorityStatus, "unbound");
  assert.equal(ownerStatusFromSqlProjection(row("v2"), R).authorityStatus, "unconfirmed");
  assert.equal(ownerStatusFromSqlProjection(row("v2", { generationAdvanced: true }), R).authorityStatus, "stale");
  assert.equal(ownerStatusFromSqlProjection(row("v2", { phase: "decided", submitted: [], version: 11, decision: DECISION }), R).decision.summary, "Fictional");
  for (const bad of [row("v1", { generationAdvanced: true }), row("v3"), row("v2", { found: false }), row("v2", { generationAdvanced: "yes" }),
    row("v2", { authority: { generation: 1 } }), row("v2", { contributions: {} }), row("v2", { submitted: ["claude", "claude"] }),
    row("v2", { phase: "decided", submitted: [], decision: { ...DECISION, extra: 1 } }), { found: false }, null]) {
    assert.equal(ownerStatusFromSqlProjection(bad, R), null, JSON.stringify(bad));
  }
});

test("bad input is refused before any connection, and the source is off unless enabled for one exact scope", async () => {
  const untouched = { connect: () => assert.fail("The pool was used") };
  const scope = { environment: "test", accountOfficeId: "office-acct-a", officeId: "office-test-a", roomId: "room-test-a" };
  const s = createPgOwnerMeetingStatusSource({ pool: untouched, ...scope, enabled: true });
  for (const input of [{}, { tokenHash: "a".repeat(64) }, { requestId: R }, { tokenHash: "A".repeat(64), requestId: R },
    { tokenHash: "a".repeat(64), requestId: "ABCDEF55-5555-4555-8555-555555555555" }, { tokenHash: "a".repeat(63), requestId: R }]) {
    assert.deepEqual(await s.read(input), { available: false }, JSON.stringify(input));
  }
  for (const change of [{ enabled: false }, { enabled: "true" }, { environment: "production" }, { officeId: "office-syn-a" }, { roomId: "room-syn-a" },
    { accountOfficeId: "" }, { timeoutMs: 0 }, { pool: {} }]) {
    assert.throws(() => createPgOwnerMeetingStatusSource({ pool: untouched, ...scope, enabled: true, ...change }), TypeError, JSON.stringify(change));
  }
});

test("the role-list has exactly the reviewed Account-only entry and resolves its exact fail-closed shape check", async () => {
  assert.deepEqual(Object.keys(ENTRY), Object.keys(ACCOUNT_FUNCTIONS[0]));
  assert.equal(ENTRY.signature, OWNER_MEETING_STATUS_SIGNATURE);
  assert.equal(ENTRY.signature, "account_synthetic.read_owner_meeting_status(text,text,text,text,text,text)");
  assert.equal(ENTRY.name + "(text,text,text,text,text,text)", ENTRY.signature);
  const loaded = await import(new URL(ENTRY.module, new URL("../../ops/seat-test-runtime/db-roles.mjs", import.meta.url)).href);
  assert.equal(typeof loaded[ENTRY.check], "function");
  assert.equal(loaded[ENTRY.check], source.ownerMeetingStatusFunctionState);
  const matches = entries => entries.filter(entry => entry.name === ENTRY.name || entry.signature === ENTRY.signature);
  assert.deepEqual(matches(ACCOUNT_FUNCTIONS), [ENTRY]);
  assert.equal(matches(ACCOUNT_FUNCTIONS)[0], ENTRY);
  assert.deepEqual(matches(CORE_FUNCTIONS), [], "seat_core gains no meeting-status EXECUTE entry");
  assert.equal(await loadFunctionCheck(ENTRY), source.ownerMeetingStatusFunctionState);
  assert.equal(await loadFunctionCheck({ ...ENTRY, check: "unreviewedMissingCheck" }), null,
    "an unavailable check is not a fallback permission");
});
