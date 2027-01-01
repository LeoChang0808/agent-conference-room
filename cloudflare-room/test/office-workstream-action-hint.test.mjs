// Pure fictional records matching the authoritative v2 task/event/inbox/idem
// shapes; no role, provider, runtime/subscription or storage access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ACTION_HINT_TOPIC, createWorkstreamActionHintProjector } from "../src/office-workstream-action-hint.mjs";

const binding = { tenant: "tenant-action-a", environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
const { tenant: _, ...room } = binding;
const requestId = "71717171-7171-4171-8171-717171717171";
const taskId = "tr-" + requestId + "-1";
const at = "2027-01-01T12:00:00.000Z";
const marker = "FICTIONAL-PRIVATE-EVIDENCE";
const canonical = value => Array.isArray(value) ? "[" + value.map(canonical).join(",") + "]" :
  value !== null && typeof value === "object" ? "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}" : JSON.stringify(value);
const hash = value => createHash("sha256").update(canonical(value)).digest("hex");
const row = (record, value) => ({ ...room, record, value });
const taskEnvelope = (value) => ({ schema: "ai-office.room-record.v2", ...room, record: "task:" + taskId, value });
const reportPayload = { checklist: [{ criterionId: "c1", selfReported: "pass", inlineEvidence: marker }], limitations: [] };
const check = result => [{ criterionId: "c1", result, method: marker }];
const actor = seat => ({ kind: "agent", seat, grantRef: "grant-seat-" + seat + "-g7" });
const event = (type, seat, version = 4, payload = reportPayload) => ({ schema: "ai-office.event.v1", synthetic: true, seq: version,
  taskId, attempt: 1, eventId: type === "task.reported" ? "report1" : type === "task.verified" ? "verified1" : "rework1",
  version, type, actor: actor(seat), committedAt: at, payload });
const resultState = type => ({ "task.reported": "reported", "task.verified": "verified", "task.needs_work": "needs_work" })[type];
const idem = e => row("idem:" + e.taskId + ":" + e.attempt + ":" + e.eventId, {
  contentHash: hash({ principal: { kind: e.actor.kind, seat: e.actor.seat }, type: e.type, payload: e.payload }),
  result: { event: structuredClone(e), task: { taskId: e.taskId, state: resultState(e.type), attempt: e.attempt + (e.type === "task.needs_work" ? 1 : 0), version: e.version } },
});
function fixture(type, assignee, verifier, recipient, { forcedRequires, ...other } = {}) {
  const report = event("task.reported", assignee);
  const e = type === "task.reported" ? report : event(type, verifier, 5, type === "task.verified" ?
    { schema: "ai-office.verification.v1", synthetic: true, reportEventId: report.eventId, checks: check("pass") } :
    { reason: marker, reportEventId: report.eventId, checks: check("fail") });
  const current = { schema: "ai-office.task.v2", synthetic: true, taskId, assignee, attempt: type === "task.needs_work" ? 2 : 1,
    title: marker, acceptance: [{ id: "c1", check: marker, evidence: marker }], dependsOn: [], state: resultState(type),
    reportEventId: type === "task.needs_work" ? null : report.eventId,
    verificationEventId: type === "task.verified" ? e.eventId : null, version: e.version, lastEventAt: at,
    meeting: { requestId, workstreamId: "c1", ordinal: 1, decisionVersion: 11, verifier, ...(assignee === "dot" ? { delegate: "codex" } : {}) }, ...other };
  const requires = type === "task.reported" && recipient === verifier ? "verification" :
    type === "task.needs_work" && recipient === assignee ? "acknowledgement" : null;
  return { inbox: row("inbox:" + recipient + ":2", { eventRef: { taskId, attempt: e.attempt, eventId: e.eventId }, seq: e.seq,
      requires: forcedRequires === undefined ? requires : forcedRequires }),
    event: row("event:" + e.seq, e), task: row("task:" + taskId, taskEnvelope(current)),
    idem: idem(e), report: type === "task.reported" ? null : idem(report) };
}
const project = (recipient, source, options = {}) => createWorkstreamActionHintProjector({ enabled: true, binding, recipient, ...options }).project(source);
const TYPES = ["task.reported", "task.verified", "task.needs_work"];

test("disabled is inert; only explicit Test tenant/room and one known recipient", () => {
  const disabled = createWorkstreamActionHintProjector({ binding, recipient: "dot" });
  assert.equal(disabled.project(new Proxy({}, { get: () => assert.fail("disabled read") })), null);
  for (const change of [{ enabled: "true" }, { recipient: "codex" }, { recipient: "operator" }, { binding: { ...binding, environment: "production" } },
    { binding: { ...binding, roomId: "room-syn-a" } }, { binding: { ...binding, tenant: "company" } }]) {
    assert.throws(() => createWorkstreamActionHintProjector({ binding, recipient: "dot", ...change }), TypeError);
  }
});

test("classification follows committed recipient/role for all three seats, with no actor self-copy", () => {
  for (const assignee of ["dot","claude","grok"]) for (const verifier of ["dot","claude","grok"].filter(s => s !== assignee)) {
    for (const type of TYPES) for (const recipient of ["dot","claude","grok"]) {
      const from = type === "task.reported" ? assignee : verifier;
      const expected = from === recipient ? null : type === "task.reported" ?
        (recipient === verifier ? "verify_report" : recipient === "dot" ? "report_coordination" : null) :
        type === "task.verified" ? (recipient === "dot" ? "close_coordination" : recipient === assignee ? "verification_information" : null) :
        recipient === assignee ? "acknowledge_rework" : recipient === "dot" ? "rework_coordination" : null;
      const hint = project(recipient, fixture(type, assignee, verifier, recipient));
      const label = [type,assignee,verifier,recipient].join("/");
      assert.equal(hint?.classification ?? null, expected, label);
      if (hint) {
        assert.equal(hint.topic, ACTION_HINT_TOPIC);
        assert.deepEqual(Object.keys(hint).sort(), ["actionAttempt","attempt","classification","eventId","idempotencyKey","recipient","schema","taskId","topic"]);
        assert.deepEqual([hint.attempt,hint.actionAttempt,hint.recipient], [1, type === "task.needs_work" ? 2 : 1, recipient]);
        assert.doesNotMatch(JSON.stringify(hint), /FICTIONAL|grant|bearer|payload|codex|checklist|actor|authority/i);
        assert.ok(Object.isFrozen(hint));
      }
    }
  }
});

test("stable idempotency scope includes topic, tenant, office, room, recipient, event and attempt; payload never used", () => {
  const source = fixture("task.reported", "claude", "grok", "dot");
  const first = project("dot", source);
  assert.match(first.idempotencyKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(project("dot", structuredClone(source)), first);
  const shuffled = JSON.parse(JSON.stringify(source, (key, value) => value && !Array.isArray(value) && typeof value === "object" ?
    Object.fromEntries(Object.entries(value).reverse()) : value));
  assert.deepEqual(project("dot", shuffled), first);
  const verifier = project("grok", fixture("task.reported","claude","grok","grok"));
  assert.notEqual(verifier.idempotencyKey, first.idempotencyKey);
  assert.notEqual(project("dot", source, { binding: { ...binding, tenant: "tenant-action-b" } }).idempotencyKey, first.idempotencyKey);
  for (const field of ["officeId","roomId"]) {
    const newBinding = { ...binding, [field]: field === "officeId" ? "office-test-b" : "room-test-b" };
    const copy = structuredClone(source);
    for (const r of Object.values(copy).filter(Boolean)) r[field] = newBinding[field];
    copy.task.value[field] = newBinding[field];
    assert.notEqual(project("dot", copy, { binding: newBinding }).idempotencyKey, first.idempotencyKey);
  }
  const next = structuredClone(source);
  next.event.value.attempt = 2; next.event.value.eventId = "report2";
  next.event.value.version = 7; next.task.value.value.attempt = 2; next.task.value.value.version = 7;
  next.task.value.value.reportEventId = "report2";
  next.inbox.value.eventRef.attempt = 2; next.inbox.value.eventRef.eventId = "report2";
  next.idem = idem(next.event.value);
  assert.notEqual(project("dot", next).idempotencyKey, first.idempotencyKey);
});

test("foreign, corrupt, wrong recipient/reference, wrong version or wrong attempt fail closed", () => {
  const original = fixture("task.reported","claude","grok","dot");
  const edits = [
    s=>{s.inbox.roomId="room-test-other"}, s=>{s.event.officeId="office-test-other"}, s=>{s.idem.environment="production"},
    s=>{s.task.value.roomId="room-test-other"}, s=>{s.task.value.value.schema="ai-office.task.v1"},
    s=>{s.inbox.record="inbox:grok:2"}, s=>{s.inbox.record="inbox:dot:0"}, s=>{s.inbox.value.requires="verification"},
    s=>{s.inbox.value.seq=8}, s=>{s.inbox.value.eventRef.attempt=2}, s=>{s.inbox.value.eventRef.eventId="foreign"},
    s=>{s.event.record="event:8"}, s=>{s.event.value.actor.seat="dot"}, s=>{s.idem.value.contentHash="0".repeat(64)},
    s=>{s.idem.value.result.task.attempt=2}, s=>{s.idem.value.result.event.version=9},
    s=>{s.task.value.value.reportEventId="other"}, s=>{s.task.value.value.attempt=2}, s=>{s.task.value.value.version=1},
    s=>{s.task.value.value.lastEventAt="2026-01-01T00:00:00.000Z"},
    s=>{s.event.value.payload.privateGrant=marker}, s=>{s.task.value.value.privateGrant=marker}, s=>{s.extra=true},
    s=>{s.report=s.idem},
  ];
  for (const edit of edits) { const copy=structuredClone(original); edit(copy); assert.equal(project("dot",copy), null, edit.toString()); }
  // A genuine old report is no longer actionable after validation/rework/closure.
  for (const state of ["verified","closed","cancelled"]) {
    const copy=structuredClone(original); copy.task.value.value.state=state; copy.task.value.value.verificationEventId="later";
    assert.equal(project("dot",copy),null);
  }
  const verified=fixture("task.verified","claude","grok","dot");
  const reworked=fixture("task.needs_work","claude","grok","dot");
  for (const source of [verified,reworked]) {
    for (const edit of [s=>{s.report=null}, s=>{s.report.value.result.event.attempt=2},
      s=>{s.report.roomId="room-test-other"}, s=>{s.report.value.result.event.actor.seat="grok"},
      s=>{s.report.value.contentHash="f".repeat(64)}, s=>{s.event.value.payload.reportEventId="other"; s.idem=idem(s.event.value)}]) {
      const copy=structuredClone(source); edit(copy); assert.equal(project("dot",copy),null,edit.toString());
    }
  }
  verified.task.value.value.state="closed"; assert.equal(project("dot",verified),null);
  reworked.task.value.value.state="acknowledged"; assert.equal(project("dot",reworked),null);
});

test("coherent but invalid actor, report/verification proof, and credential-shaped references are refused", () => {
  const source=fixture("task.reported","claude","grok","dot");
  for (const eventId of ["aot_"+"A".repeat(43), "grant-seat-claude-g1", "f".repeat(64)]) {
    const copy=structuredClone(source); copy.event.value.eventId=eventId; copy.task.value.value.reportEventId=eventId;
    copy.inbox.value.eventRef.eventId=eventId; copy.idem=idem(copy.event.value);
    assert.equal(project("dot",copy),null);
  }
  const invalid=structuredClone(source);
  invalid.event.value.payload.checklist[0].criterionId="unrelated"; invalid.idem=idem(invalid.event.value);
  assert.equal(project("dot",invalid),null);
  for (const type of ["task.verified","task.needs_work"]) {
    const copy=fixture(type,"claude","grok","dot");
    copy.event.value.payload.checks[0].result=type==="task.verified"?"fail":"pass";
    copy.idem=idem(copy.event.value);
    assert.equal(project("dot",copy),null);
  }
});
