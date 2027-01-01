// D draft: one seat's pending signals (office-seat-pending-signals.mjs), offline. Rows come from the real task model
// (memory transaction fixture) and the real N7 meeting thread core, in both the synthetic (fixture) and the real-seat
// Test namespace; nothing is mocked except the seat judge and the all-seat authority snapshot. Fictional data only.
import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryTransactionFixture, createOfficeTaskModel } from "../src/office-task-model.mjs";
import { createRoomMeetingThreads } from "../src/office-room-meeting-thread.mjs";
import { createSeatPendingSignals, PENDING_LIMITS, SIGNAL_DELIVERY, PENDING_SIGNALS_SCHEMA } from "../src/office-seat-pending-signals.mjs";

const SEAT_ROOM = { environment: "test", officeId: "office-test-d", roomId: "room-test-d" };
const FIXTURE_ROOM = { environment: "test", officeId: "office-syn-d", roomId: "room-syn-d" };
const LIMITS = { maxIdLength: 64, maxTextLength: 2000, maxListItems: 8, maxRequestLength: 20000, maxPageSize: 50, maxAuditEntries: 500 };
const SECRET_TITLE = "FICTIONAL-PRIVATE-TITLE";
const AGENDA = "FICTIONAL-PRIVATE-AGENDA";

function taskWorld(room, grantPrefix) {
  const store = createMemoryTransactionFixture();
  const namespace = room === SEAT_ROOM ? "test-seat" : "synthetic";
  const model = createOfficeTaskModel({ ...room, store, now: () => 1_800_000_000_000, limits: LIMITS, rateGate: null, staleAfterMs: null,
    contract: "room-v2", namespace, enabled: true });
  const grant = seat => grantPrefix + seat;
  const ready = store.transaction(async tx => {
    for (const seat of ["dot", "claude", "grok"]) await tx.put("grant:" + grant(seat), { kind: "agent", seat, expiresAt: 2e12, revoked: false });
  });
  const principal = seat => ({ ...room, grantRef: grant(seat), kind: "agent", seat });
  const write = async (seat, taskId, type, payload, expectedVersion = 0, eventId = type + "-" + taskId) => {
    await ready;
    return model.write(principal(seat), { schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
  };
  const create = (taskId, assignee = "claude") => write("dot", taskId, "task.created",
    { title: SECRET_TITLE, assignee, acceptance: [{ id: "c1", check: "check", evidence: "evidence" }], dependsOn: [] });
  const row = (record, value) => ({ ...room, record, value });
  /** What a future reader would pass: this seat's box, every unacknowledged item (bounded) and their events. */
  const inbox = (seat, { limit = PENDING_LIMITS.inboxItems } = {}) => {
    const data = store.snapshot(), box = data["inbox:" + seat];
    if (!box) return { box: null, items: [], events: [] };
    const items = [], events = [];
    for (let position = box.highWater + 1; position <= Math.min(box.last, box.highWater + limit); position++) {
      const item = data["inbox:" + seat + ":" + position];
      items.push(row("inbox:" + seat + ":" + position, item));
      events.push(row("event:" + item.seq, data["event:" + item.seq]));
    }
    return { box: row("inbox:" + seat, box), items, events };
  };
  return { model, store, principal, write, create, inbox, row, ready };
}
const noMeetings = { index: null, threads: [] };
const project = (room, recipient, snapshot) => createSeatPendingSignals({ enabled: true, scope: room, recipient }).project(snapshot);

// The N7 meeting core over one in-memory room transaction, as in office-room-meeting-thread.test.mjs.
const REQUEST = "5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d";
const RW = ["office.task:read", "office.task:write"];
function meetingWorld({ authorityRequired = true } = {}) {
  let data = new Map(), clock = 1_800_000_000_000, queue = Promise.resolve();
  const seats = { "b-dot": "dot", "b-claude": "claude", "b-grok": "grok" };
  const snapshot = { generation: 1, epochs: { dot: 1, claude: 1, grok: 1 } };
  const runInRoom = work => {
    const attempt = queue.then(async () => {
      const copy = new Map([...data].map(([k, v]) => [k, structuredClone(v)]));
      const result = await work({ get: async k => structuredClone(copy.get(k)), put: async (k, v) => { copy.set(k, structuredClone(v)); },
        inspect: async bearer => ({ seat: seats[bearer], scopes: RW }), requestOpen: async id => id === REQUEST,
        ...(authorityRequired ? { authority: async () => structuredClone(snapshot) } : {}) });
      data = copy; clock += 1000;
      return result;
    });
    queue = attempt.catch(() => {});
    return attempt;
  };
  const threads = createRoomMeetingThreads({ runInRoom, ...SEAT_ROOM, now: () => clock, enabled: true, authorityRequired });
  const row = (record, value) => ({ ...SEAT_ROOM, record, value });
  const meetings = ({ authorityStatus = "current", requestOpen = true } = {}) => {
    const index = data.get("meeting-thread-index");
    return index === undefined ? noMeetings : { index: row("meeting-thread-index", structuredClone(index)),
      threads: index.map(id => ({ row: row("meeting-thread:" + id, structuredClone(data.get("meeting-thread:" + id))), authorityStatus, requestOpen })) };
  };
  return { threads, meetings, data: () => data };
}
const proposal = seat => ({ text: seat + " proposal", evidence: seat + " evidence", uncertainty: seat + " doubt" });
const review = seat => ({ reviews: ["dot", "claude", "grok"].filter(o => o !== seat).map(of => ({ of, text: seat + " on " + of })) });
const revision = seat => ({ text: seat + " revision", unresolved: [] });
const CONTENT = { proposal, review, revision };
const BEARER = { dot: "b-dot", claude: "b-claude", grok: "b-grok" };
const kinds = result => result.signals.map(s => [s.kind, s.source]);

test("off unless enabled; only an explicit seat of an explicit synthetic or real-seat Test room", () => {
  const off = createSeatPendingSignals({ scope: SEAT_ROOM, recipient: "claude" });
  assert.equal(off.project(new Proxy({}, { get: () => assert.fail("disabled read") })), null);
  for (const change of [{ recipient: "operator" }, { recipient: "codex" }, { enabled: "true" }, { scope: { ...SEAT_ROOM, environment: "production" } },
    { scope: { ...SEAT_ROOM, roomId: "room-syn-d" } }, { scope: { ...FIXTURE_ROOM, roomId: "room-test-d" } }, { scope: { ...SEAT_ROOM, extra: 1 } },
    { scope: { environment: "test", officeId: "office-prod-d", roomId: "room-test-d" } }]) {
    assert.throws(() => createSeatPendingSignals({ enabled: true, scope: SEAT_ROOM, recipient: "claude", ...change }), TypeError);
  }
});

test("fixture room: task inbox items are marked fixture; re-pull returns the same IDs until the seat acknowledges", async () => {
  const w = taskWorld(FIXTURE_ROOM, "grant-syn-");
  await w.create("t1");
  const first = project(FIXTURE_ROOM, "claude", { inbox: w.inbox("claude"), meetings: noMeetings });
  assert.equal(first.schema, PENDING_SIGNALS_SCHEMA);
  assert.equal(first.delivery, SIGNAL_DELIVERY);
  assert.deepEqual(kinds(first), [["task_inbox", "fixture"]]);
  assert.deepEqual(first.counts, { room_committed: 0, fixture: 1, unknown: 0 });
  assert.deepEqual([first.signals[0].taskId, first.signals[0].type, first.signals[0].requires, first.complete], ["t1", "task.created", "acknowledgement", true]);
  assert.deepEqual(project(FIXTURE_ROOM, "grok", { inbox: w.inbox("grok"), meetings: noMeetings }).signals, []);

  // A pull that is never acknowledged (the notice was missed, the seat crashed): the same signal comes back.
  const page = await w.model.readInbox(w.principal("claude"), { cursor: null, limit: 10 });
  const again = project(FIXTURE_ROOM, "claude", { inbox: w.inbox("claude"), meetings: noMeetings });
  assert.deepEqual(again.signals.map(s => s.signalId), first.signals.map(s => s.signalId));
  assert.doesNotMatch(JSON.stringify(again), /ack_|page_|FICTIONAL|grant/);
  // Only the seat's own ACK clears it.
  await w.model.ackInbox(w.principal("claude"), { ackCursor: page.items[0].ackCursor });
  assert.deepEqual(project(FIXTURE_ROOM, "claude", { inbox: w.inbox("claude"), meetings: noMeetings }).signals, []);
});

test("real-seat Test room: consistent rows are room_committed; a fixture grant or a missing event is unknown, never room_committed", async () => {
  const w = taskWorld(SEAT_ROOM, "grant-seat-");
  await w.create("t1");
  await w.write("claude", "t1", "task.acknowledged", {}, 1);
  const dot = project(SEAT_ROOM, "dot", { inbox: w.inbox("dot"), meetings: noMeetings });
  assert.deepEqual(kinds(dot), [["task_inbox", "room_committed"]]);
  assert.equal(dot.signals[0].type, "task.acknowledged");
  const claude = project(SEAT_ROOM, "claude", { inbox: w.inbox("claude"), meetings: noMeetings });
  assert.deepEqual(kinds(claude), [["task_inbox", "room_committed"]]);

  const forged = w.inbox("claude");
  forged.events[0].value.actor.grantRef = "grant-syn-dot";
  const unknown = project(SEAT_ROOM, "claude", { inbox: forged, meetings: noMeetings });
  assert.deepEqual(unknown.signals.map(s => [s.kind, s.source, s.reason]), [["task_inbox", "unknown", "event_unconfirmed"]]);
  assert.equal(unknown.signals[0].signalId, claude.signals[0].signalId, "the same pending item keeps its ID whatever its source");
  assert.equal(unknown.signals[0].taskId, undefined, "an unconfirmed event's identifiers are not repeated");
  assert.equal(unknown.complete, false);

  const missing = w.inbox("claude");
  missing.events = [];
  const missingResult = project(SEAT_ROOM, "claude", { inbox: missing, meetings: noMeetings });
  assert.deepEqual(missingResult.signals.map(s => s.source), ["unknown"]);
  assert.equal(missingResult.complete, false);
  const mismatched = w.inbox("claude");
  mismatched.events[0].value.eventId = "other";
  const mismatchResult = project(SEAT_ROOM, "claude", { inbox: mismatched, meetings: noMeetings });
  assert.deepEqual(mismatchResult.signals.map(s => s.source), ["unknown"]);
  assert.equal(mismatchResult.complete, false);
});

test("malformed, foreign or incomplete inbox rows fail closed as one unreadable signal", async () => {
  const w = taskWorld(SEAT_ROOM, "grant-seat-");
  await w.create("t1");
  await w.create("t2");
  const cases = {
    extraKey: s => { s.items[0].value.title = SECRET_TITLE; },
    foreignRoom: s => { s.items[0].roomId = "room-test-other"; },
    wrongPosition: s => { s.items.reverse(); },
    shortList: s => { s.items.pop(); },
    badBox: s => { s.box.value.highWater = 5; },
    otherSeatBox: s => { s.box.record = "inbox:grok"; },
    badCursor: s => { s.items[0].value.ack = "ack_not-a-cursor"; },
    badRequires: s => { s.items[0].value.requires = "wake"; },
    duplicateEvent: s => { s.events.push(structuredClone(s.events[0])); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const snapshot = w.inbox("claude");
    change(snapshot);
    const result = project(SEAT_ROOM, "claude", { inbox: snapshot, meetings: noMeetings });
    assert.deepEqual(result.signals.map(s => [s.kind, s.area, s.source, s.reason]), [["unreadable", "task_inbox", "unknown", "malformed"]], name);
    assert.equal(result.complete, false, name);
    assert.doesNotMatch(JSON.stringify(result), /FICTIONAL/, name);
  }
  const top = project(SEAT_ROOM, "claude", { inbox: w.inbox("claude") });
  assert.deepEqual(top.signals.map(s => [s.kind, s.area]), [["unreadable", "meeting"], ["unreadable", "task_inbox"]]);
});

test("more unacknowledged items than one read holds: bounded, marked incomplete, and the rest follow after ACK", async () => {
  const w = taskWorld(SEAT_ROOM, "grant-seat-");
  for (let i = 1; i <= PENDING_LIMITS.inboxItems + 2; i++) await w.create("t" + i);
  const result = project(SEAT_ROOM, "claude", { inbox: w.inbox("claude"), meetings: noMeetings });
  assert.equal(result.signals.length, PENDING_LIMITS.inboxItems);
  assert.deepEqual([result.more, result.complete], [true, false]);
  assert.deepEqual([result.signals[0].position, result.signals.at(-1).position], [1, PENDING_LIMITS.inboxItems]);
  const page = await w.model.readInbox(w.principal("claude"), { cursor: null, limit: 50 });
  await w.model.ackInbox(w.principal("claude"), { ackCursor: page.items.at(-1).ackCursor });
  const rest = project(SEAT_ROOM, "claude", { inbox: w.inbox("claude"), meetings: noMeetings });
  assert.deepEqual([rest.signals.map(s => s.position), rest.more, rest.complete], [[51, 52], false, true]);
});

test("meeting: each seat that still owes the current round gets one room_committed signal until it contributes; Dot then decides", async () => {
  const w = meetingWorld();
  const none = project(SEAT_ROOM, "claude", { inbox: { box: null, items: [], events: [] }, meetings: w.meetings() });
  assert.deepEqual(none.signals, []);
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: AGENDA });
  const at = seat => project(SEAT_ROOM, seat, { inbox: { box: null, items: [], events: [] }, meetings: w.meetings() });
  const before = Object.fromEntries(["dot", "claude", "grok"].map(seat => [seat, at(seat)]));
  for (const seat of ["dot", "claude", "grok"]) {
    assert.deepEqual(before[seat].signals.map(s => [s.kind, s.source, s.requestId, s.phase]), [["meeting_contribution", "room_committed", REQUEST, "proposal"]]);
  }
  await w.threads.contribute("b-claude", { requestId: REQUEST, phase: "proposal", content: proposal("claude") });
  assert.deepEqual(at("claude").signals, []);
  assert.equal(at("grok").signals[0].signalId, before.grok.signals[0].signalId, "another seat's contribution does not change my signal");
  for (const phase of ["proposal", "review", "revision"]) for (const seat of ["grok", "dot", "claude"]) {
    if (phase === "proposal" && seat === "claude") continue;
    await w.threads.contribute(BEARER[seat], { requestId: REQUEST, phase, content: CONTENT[phase](seat) });
  }
  assert.deepEqual(at("dot").signals.map(s => [s.kind, s.source, s.phase]), [["meeting_decision", "room_committed", "awaiting_decision"]]);
  assert.deepEqual([at("claude").signals, at("grok").signals], [[], []]);
  await w.threads.decide("b-dot", { requestId: REQUEST, summary: "Fictional plan",
    evidence: [{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "review" }, { seat: "grok", phase: "revision" }],
    workstreams: [{ id: "ws-1", owner: "claude", title: "Fictional", verifier: "grok", acceptance: [{ id: "c1", check: "c", evidence: "e" }] }] });
  assert.deepEqual(at("dot").signals, [], "dispatch after a decision is not signalled here (open question in the design)");
});

test("meeting: stale, unbound or unasked authority and a closed or unknown request are unknown, never room_committed", async () => {
  const w = meetingWorld();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: AGENDA });
  const reasonFor = options => {
    const result = project(SEAT_ROOM, "grok", { inbox: { box: null, items: [], events: [] }, meetings: w.meetings(options) });
    assert.equal(result.complete, false, "unconfirmed meeting evidence is never complete");
    return result.signals.map(s => [s.source, s.reason]);
  };
  for (const authorityStatus of ["stale", "unbound", "unconfirmed", null]) {
    assert.deepEqual(reasonFor({ authorityStatus }), [["unknown", "authority_not_current"]], String(authorityStatus));
  }
  for (const requestOpen of [false, null]) assert.deepEqual(reasonFor({ requestOpen }), [["unknown", "request_not_open"]], String(requestOpen));

  const legacy = meetingWorld({ authorityRequired: false });
  await legacy.threads.open("b-dot", { requestId: REQUEST, agenda: AGENDA });
  const legacyResult = project(SEAT_ROOM, "grok", { inbox: { box: null, items: [], events: [] }, meetings: legacy.meetings() });
  assert.deepEqual(legacyResult.signals.map(s => [s.source, s.reason]), [["unknown", "authority_not_current"]], "a v1 thread has no pin to be current");
  assert.equal(legacyResult.complete, false);
});

test("meeting: a tampered thread, a missing thread or meetings in a fixture room fail closed", async () => {
  const w = meetingWorld();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: AGENDA });
  const empty = { box: null, items: [], events: [] };
  const tampered = w.meetings();
  tampered.threads[0].row.value.phase = "awaiting_decision";
  const result = project(SEAT_ROOM, "dot", { inbox: empty, meetings: tampered });
  assert.deepEqual(result.signals.map(s => [s.kind, s.area, s.requestId, s.source]), [["unreadable", "meeting", REQUEST, "unknown"]]);
  assert.equal(result.complete, false);

  const missing = w.meetings();
  missing.threads = [];
  assert.deepEqual(project(SEAT_ROOM, "dot", { inbox: empty, meetings: missing }).signals.map(s => s.kind), ["unreadable"]);
  const foreign = w.meetings();
  foreign.threads[0].row.officeId = "office-test-other";
  assert.deepEqual(project(SEAT_ROOM, "dot", { inbox: empty, meetings: foreign }).signals.map(s => s.kind), ["unreadable"]);
  const badStatus = w.meetings({ authorityStatus: "yes" });
  assert.deepEqual(project(SEAT_ROOM, "dot", { inbox: empty, meetings: badStatus }).signals.map(s => s.kind), ["unreadable"]);
  const fixture = { index: { ...FIXTURE_ROOM, record: "meeting-thread-index", value: [REQUEST] }, threads: [] };
  assert.deepEqual(project(FIXTURE_ROOM, "dot", { inbox: empty, meetings: fixture }).signals.map(s => [s.kind, s.area]), [["unreadable", "meeting"]]);
});

test("no content, grant, cursor or credential leaves the projector; the result is frozen and the input untouched", async () => {
  const tasks = taskWorld(SEAT_ROOM, "grant-seat-");
  await tasks.create("t1");
  await tasks.model.readInbox(tasks.principal("claude"), { cursor: null, limit: 10 });
  const w = meetingWorld();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: AGENDA });
  const snapshot = { inbox: tasks.inbox("claude"), meetings: w.meetings() };
  const copy = structuredClone(snapshot);
  const result = project(SEAT_ROOM, "claude", snapshot);
  assert.deepEqual(snapshot, copy);
  assert.deepEqual(kinds(result), [["meeting_contribution", "room_committed"], ["task_inbox", "room_committed"]]);
  assert.doesNotMatch(JSON.stringify(result), /FICTIONAL|grant|ack_|page_|Bearer|b-claude|proposal text|payload|actor|authority"/);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.signals) && result.signals.every(Object.isFrozen));
  for (const signal of result.signals) assert.match(signal.signalId, /^sig_[0-9a-f]{32}$/);
  // A second seat's signals for the same meeting have different IDs (the seat is part of the identity).
  const grok = project(SEAT_ROOM, "grok", { inbox: { box: null, items: [], events: [] }, meetings: w.meetings() });
  assert.notEqual(grok.signals[0].signalId, result.signals[0].signalId);
});

test("mixed room_committed and unknown evidence retains stable IDs but is incomplete", async () => {
  const w = taskWorld(SEAT_ROOM, "grant-seat-");
  await w.create("t1");
  await w.create("t2");
  const all = project(SEAT_ROOM, "claude", { inbox: w.inbox("claude"), meetings: noMeetings });
  assert.equal(all.complete, true);
  const partial = w.inbox("claude");
  partial.events.pop();
  const result = project(SEAT_ROOM, "claude", { inbox: partial, meetings: noMeetings });
  assert.deepEqual(result.counts, { room_committed: 1, fixture: 0, unknown: 1 });
  assert.equal(result.complete, false);
  assert.equal(result.more, false);
  assert.deepEqual(result.signals.map(s => s.signalId), all.signals.map(s => s.signalId));
});
