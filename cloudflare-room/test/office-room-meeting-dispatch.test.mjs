// N7-C2 draft: meeting-decision-linked N3 dispatch (office-room-meeting-dispatch.mjs), offline. A real decided v2
// meeting thread is made by the real N7 core over an in-memory transactional store (rolled back when the work
// throws), and the real N7 helper readCurrentMeetingDecisionForDispatch proves it inside the same call. Seats and the
// all-seat authority snapshot, N3's decide function and the gate's internal createMeetingTask (N7-WORK, signature
// createMeetingTask(bearer, { requestId, ordinal }, roomTx), deriving every field from the real helper's proof) are
// in-memory stand-ins with the same outcomes. Fictional data only; no network, database or secret.
import assert from "node:assert/strict";
import test from "node:test";
import { OfficeAuthError } from "../src/office-auth-fixture.mjs";
import { createMeetingDispatch, DISPATCH_TASK_CAP, DispatchError, dispatchPlanFor, dispatchPlanHash, dispatchTasksOf }
  from "../src/office-room-meeting-dispatch.mjs";
import { createRoomMeetingThreads, readCurrentMeetingDecisionForDispatch } from "../src/office-room-meeting-thread.mjs";

const ROOM = { environment: "test", officeId: "office-test-c2", roomId: "room-test-c2" };
const REQUEST = "77777777-7777-4777-8777-777777777777";
const OTHER = "88888888-8888-4888-8888-888888888888";
const RW = ["office.task:read", "office.task:write"];
const BEARER = { dot: "b-dot", claude: "b-claude", grok: "b-grok" };
const code = promise => promise.then(() => "ok", error => error.code);
const ws = (id, owner, verifier, extra = {}) => ({ id, owner, title: `Fictional ${id}`, verifier,
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }], ...extra });
// The first demo plan inside N3's 3-task cap: three workstreams, one per seat, each verified by another seat.
const DEMO = [ws("ws-build", "claude", "grok"), ws("ws-data", "grok", "dot"), ws("ws-fixture", "dot", "claude", { delegate: "codex" })];

/** One room: a store, seats, the all-seat authority snapshot, N3 rows, and the room lock (one call at a time). */
function world() {
  let data = new Map();
  const state = { clock: 1_800_000_000_000, generation: 4, epochs: { dot: 1, claude: 1, grok: 1 }, authorityCalls: 0 };
  const seats = { "b-dot": { seat: "dot", scopes: RW }, "b-claude": { seat: "claude", scopes: RW }, "b-grok": { seat: "grok", scopes: RW },
    "b-dot-read": { seat: "dot", scopes: ["office.task:read"] } };
  const inspect = async bearer => {
    const seat = seats[bearer];
    if (!seat || seat.revoked || (seat.expiresAt !== undefined && !(state.clock < seat.expiresAt))) throw new OfficeAuthError("E_UNAUTHENTICATED", 401);
    return { seat: seat.seat, scopes: seat.scopes };
  };
  // A seat that is revoked or expired projects a null epoch, as P1's internal snapshot does.
  const authority = async () => (state.authorityCalls++, { generation: state.generation, epochs: Object.fromEntries(Object.entries(state.epochs)
    .map(([seat, epoch]) => [seat, Object.values(seats).some(s => s.seat === seat && !s.revoked &&
      (s.expiresAt === undefined || state.clock < s.expiresAt)) ? epoch : null])) });
  const pending = new Set([REQUEST, OTHER]);
  let queue = Promise.resolve();
  const runInRoom = (work, extra = () => ({})) => {
    const attempt = queue.then(async () => {
      const copy = new Map([...data].map(([key, value]) => [key, structuredClone(value)]));
      const tx = { get: async key => structuredClone(copy.get(key)), put: async (key, value) => { copy.set(key, structuredClone(value)); },
        inspect, authority, requestOpen: async id => pending.has(id) && !copy.has("decision:" + id), ...extra(copy) };
      tx.roomTx = tx;
      const result = await work(tx);
      data = copy;
      return result;
    });
    queue = attempt.catch(() => {});
    return attempt;
  };
  const threads = createRoomMeetingThreads({ runInRoom, ...ROOM, now: () => state.clock, enabled: true, authorityRequired: true });
  // N3's decide function and the gate's task.created, in the same transaction copy.
  const n3 = copy => ({
    decideRequest: async ({ requestId, planHash, taskIds }) => {
      if (!pending.has(requestId)) return { outcome: "not_found" };
      const found = copy.get("decision:" + requestId);
      if (found) return found.planHash === planHash ? { outcome: "replayed", taskIds: found.taskIds, decidedAt: found.decidedAt } : { outcome: "conflict" };
      copy.set("decision:" + requestId, { decision: "accepted", planHash, taskIds, decidedAt: state.clock });
      return { outcome: "decided", taskIds, decidedAt: state.clock };
    },
  });
  let hooks = {};
  // The gate's internal meeting task creation: re-proves the decided plan on the same roomTx and derives every field.
  const gate = { createMeetingTask: async (bearer, input, roomTx) => {
    assert.equal(typeof roomTx.put, "function", "the original room transaction is passed on");
    assert.deepEqual(Object.keys(input).sort(), ["ordinal", "requestId"], "the caller passes no owner or verifier");
    const { requestId, ordinal } = input;
    await hooks.gateFail?.(ordinal);
    const proof = await readCurrentMeetingDecisionForDispatch({ scope: ROOM, requestId, bearer, tx: roomTx });
    const item = proof.decision.workstreams[ordinal - 1];
    if (!item || proof.decision.workstreams.length > 3) throw Object.assign(new Error("E_PLAN"), { code: "E_PLAN" });
    const taskId = `tr-${requestId}-${ordinal}`;
    if (await roomTx.get("task:" + taskId) !== undefined) throw Object.assign(new Error("E_VERSION_CONFLICT"), { code: "E_VERSION_CONFLICT" });
    await roomTx.put("task:" + taskId, { schema: "ai-office.task.v2", taskId, attempt: 1, version: 1, state: "assigned", actor: "dot",
      assignee: item.owner, title: item.title, acceptance: item.acceptance, verificationEventId: null,
      meeting: { requestId, workstreamId: item.id, ordinal, decisionVersion: proof.version, verifier: item.verifier,
        ...(item.delegate ? { delegate: item.delegate } : {}) } });
    return { taskId };
  } };
  const dispatch = createMeetingDispatch({ runInRoom: work => runInRoom(work, copy => ({ ...n3(copy), createMeetingTask: gate.createMeetingTask,
    ...hooks.tx?.(copy) })), ...ROOM, enabled: true,
    faults: { afterTask: n => hooks.afterTask?.(n) } });
  return { threads, dispatch, seats, state, pending, data: () => data, set hooks(value) { hooks = value; } };
}

async function decided(w, workstreams = DEMO, requestId = REQUEST) {
  await w.threads.open(BEARER.dot, { requestId, agenda: "Plan the fictional request" });
  const content = {
    proposal: seat => ({ text: `${seat}'s fictional proposal`, evidence: `${seat}'s evidence`, uncertainty: `${seat}'s doubt` }),
    review: seat => ({ reviews: ["dot", "claude", "grok"].filter(o => o !== seat).map(of => ({ of, text: `${seat} on ${of}` })) }),
    revision: seat => ({ text: `${seat}'s revision`, unresolved: [] }),
  };
  for (const phase of ["proposal", "review", "revision"]) for (const seat of ["claude", "grok", "dot"]) {
    await w.threads.contribute(BEARER[seat], { requestId, phase, content: content[phase](seat) });
  }
  return w.threads.decide(BEARER.dot, { requestId, summary: "Claude builds, Dot's Codex makes the fixture",
    evidence: [{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "revision" }, { seat: "grok", phase: "review" }], workstreams });
}
const tasksFor = (w, requestId = REQUEST) => {
  const stored = w.data().get("meeting-thread:" + requestId);
  return dispatchTasksOf(dispatchPlanFor(requestId, stored.decision));
};
const written = w => [...w.data().keys()].filter(key => key.startsWith("task:") || key.startsWith("decision:")).sort();

test("off unless enabled; an explicit Test room and its transaction are required", async () => {
  const off = createMeetingDispatch({ runInRoom: () => assert.fail("no transaction"), ...ROOM });
  assert.equal(await code(off.dispatch(BEARER.dot, { requestId: REQUEST, tasks: [] })), "E_FEATURE_DISABLED");
  for (const options of [{ officeId: "office-syn-a" }, { roomId: "room-syn-a" }, { environment: "production" }, { runInRoom: undefined }]) {
    assert.throws(() => createMeetingDispatch({ runInRoom: () => {}, ...ROOM, enabled: true, ...options }), TypeError);
  }
});

test("the plan rule: one task per workstream in order, stable IDs, owner and verifier kept, the 3-task cap", () => {
  const base = { decidedBy: "dot", decidedAt: 1, evidence: [{ seat: "dot" }, { seat: "claude" }, { seat: "grok" }] };
  const plan = dispatchPlanFor(REQUEST, { ...base, workstreams: DEMO });
  assert.deepEqual(plan.map(({ taskId, ordinal, workstreamId, assignee, verifier, delegate }) =>
    [taskId, ordinal, workstreamId, assignee, verifier, delegate]), [
    [`tr-${REQUEST}-1`, 1, "ws-build", "claude", "grok", null], [`tr-${REQUEST}-2`, 2, "ws-data", "grok", "dot", null],
    [`tr-${REQUEST}-3`, 3, "ws-fixture", "dot", "claude", "codex"]]);
  assert.deepEqual(dispatchPlanFor(REQUEST, { ...base, workstreams: [ws("a", "claude", "grok"), ws("b", "dot", "grok"),
    ws("c", "dot", "claude", { delegate: "codex" })] }).map(e => [e.assignee, e.verifier, e.delegate]),
    [["claude", "grok", null], ["dot", "grok", null], ["dot", "claude", "codex"]], "several Dot workstreams, coordination-only included");
  assert.equal(DISPATCH_TASK_CAP, 3);
  assert.throws(() => dispatchPlanFor(REQUEST, { ...base, workstreams: [ws("a", "claude", "grok"), ws("b", "grok", "claude"),
    ws("c", "dot", "grok"), ws("d", "dot", "claude")] }), error => error.code === "E_PLAN_TOO_LARGE", "4 workstreams");
  for (const [name, workstreams, expected] of [
    ["self verification", [ws("a", "claude", "claude")], "E_UNEXPECTED_STATE"],
    ["Dot verifies Dot", [ws("a", "claude", "grok"), ws("b", "dot", "dot")], "E_UNEXPECTED_STATE"],
    ["Codex verifies", [ws("a", "claude", "codex")], "E_UNEXPECTED_STATE"],
    ["Codex owns", [ws("a", "codex", "claude")], "E_UNEXPECTED_STATE"],
    ["delegate on a lead", [ws("a", "claude", "grok", { delegate: "codex" })], "E_UNEXPECTED_STATE"],
    ["only Dot", [ws("a", "dot", "claude")], "E_UNEXPECTED_STATE"],
    ["duplicate IDs", [ws("a", "claude", "grok"), ws("a", "grok", "claude")], "E_UNEXPECTED_STATE"]]) {
    assert.throws(() => dispatchPlanFor(REQUEST, { ...base, workstreams }), error => error.code === expected, name);
  }
  assert.throws(() => dispatchPlanFor(REQUEST, { ...base, evidence: [{ seat: "dot" }, { seat: "claude" }], workstreams: DEMO }),
    error => error.code === "E_UNEXPECTED_STATE", "evidence from all three seats");
});

test("no tasks before the meeting is decided; a decided plan dispatches once, with the same IDs on every replay", async () => {
  const w = world();
  const tasks = [{ workstreamId: "ws-build", assignee: "claude", verifier: "grok", title: "Fictional ws-build", acceptance: DEMO[0].acceptance }];
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks })), "E_MEETING_REQUIRED", "no thread");
  await w.threads.open(BEARER.dot, { requestId: REQUEST, agenda: "Plan the fictional request" });
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks })), "E_MEETING_REQUIRED", "discussion still open");
  assert.deepEqual(written(w), []);
  const w2 = world();
  await decided(w2);
  const planned = tasksFor(w2);
  w2.state.authorityCalls = 0;
  const first = await w2.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned });
  assert.deepEqual(first.tasks.map(t => [t.taskId, t.assignee, t.verifier]), [[`tr-${REQUEST}-1`, "claude", "grok"],
    [`tr-${REQUEST}-2`, "grok", "dot"], [`tr-${REQUEST}-3`, "dot", "claude"]]);
  assert.equal(first.replayed, false);
  assert.equal(w2.state.authorityCalls, 5, "the proof before the tasks, once per task in the gate, and the whole plan again before commit");
  assert.deepEqual(written(w2), [`decision:${REQUEST}`, `task:tr-${REQUEST}-1`, `task:tr-${REQUEST}-2`, `task:tr-${REQUEST}-3`]);
  const task = w2.data().get(`task:tr-${REQUEST}-3`);
  assert.deepEqual([task.schema, task.actor, task.assignee, task.meeting], ["ai-office.task.v2", "dot", "dot",
    { requestId: REQUEST, workstreamId: "ws-fixture", ordinal: 3, decisionVersion: w2.data().get("meeting-thread:" + REQUEST).version,
      verifier: "claude", delegate: "codex" }]);
  const before = structuredClone([...w2.data()]);
  for (let i = 0; i < 5; i++) {
    const again = await w2.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned });
    assert.deepEqual({ ...again, replayed: false }, first);
    assert.equal(again.replayed, true);
  }
  assert.deepEqual([...w2.data()], before, "replays write nothing");
  const hash = w2.data().get("decision:" + REQUEST).planHash;
  const stored = w2.data().get("meeting-thread:" + REQUEST);
  assert.equal(hash, dispatchPlanHash(REQUEST, stored.version, stored.decision, dispatchPlanFor(REQUEST, stored.decision)));
});

test("a changed plan, a lead seat, a read-only Dot or another request is refused and writes nothing", async () => {
  const w = world();
  await decided(w);
  const planned = tasksFor(w);
  for (const [name, tasks] of [["dropped", planned.slice(0, 2)], ["reordered", [planned[1], planned[0], planned[2]]],
    ["renamed", planned.map((t, i) => i === 0 ? { ...t, title: "Something else" } : t)],
    ["reassigned", planned.map((t, i) => i === 0 ? { ...t, assignee: "grok" } : t)],
    ["another verifier", planned.map((t, i) => i === 0 ? { ...t, verifier: "dot" } : t)],
    ["assignment invented", planned.map((t, i) => i === 2 ? { ...t, assignee: "claude", verifier: "grok" } : t)],
    ["acceptance", planned.map((t, i) => i === 1 ? { ...t, acceptance: [{ id: "c1", check: "Other", evidence: "Other" }] } : t)]]) {
    assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks })), "E_PLAN_MISMATCH", name);
  }
  assert.equal(await code(w.dispatch.dispatch(BEARER.claude, { requestId: REQUEST, tasks: planned })), "E_FORBIDDEN");
  assert.equal(await code(w.dispatch.dispatch(BEARER.grok, { requestId: REQUEST, tasks: planned })), "E_FORBIDDEN");
  assert.equal(await code(w.dispatch.dispatch("b-dot-read", { requestId: REQUEST, tasks: planned })), "E_FORBIDDEN");
  assert.equal(await code(w.dispatch.dispatch("b-nobody", { requestId: REQUEST, tasks: planned })), "E_UNAUTHENTICATED");
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: OTHER, tasks: planned })), "E_MEETING_REQUIRED");
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned, seat: "dot" })), "E_INVALID_REQUEST");
  assert.deepEqual(written(w), []);
});

test("any seat revoked, reissued or expired before dispatch makes the meeting stale: no tasks, even with Dot valid", async () => {
  for (const change of [
    w => { w.seats["b-grok"].revoked = true; },
    w => { w.state.epochs.claude = 2; },
    w => { w.state.generation += 1; },
    w => { w.seats["b-claude"].expiresAt = w.state.clock; }]) {
    const w = world();
    await decided(w);
    const planned = tasksFor(w);
    change(w);
    assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned })), "E_MEETING_AUTHORITY_STALE");
    assert.deepEqual(written(w), []);
  }
});

test("authority lost between the first proof and commit rolls back the decision and every task", async () => {
  const w = world();
  await decided(w);
  const planned = tasksFor(w);
  w.hooks = { afterTask: n => { if (n === 3) w.state.epochs.grok = 2; } };
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned })), "E_MEETING_AUTHORITY_STALE");
  assert.deepEqual(written(w), [], "nothing committed");
  // Dot's own credential expiring during the writes is refused by the final checks too.
  const v = world();
  await decided(v);
  v.hooks = { afterTask: n => { if (n === 3) v.seats["b-dot"].expiresAt = v.state.clock; } };
  assert.equal(await code(v.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: tasksFor(v) })), "E_UNAUTHENTICATED");
  assert.deepEqual(written(v), []);
});

test("the stored thread changing between the two proofs fails closed and writes nothing", async () => {
  const w = world();
  await decided(w);
  let copyRef;
  w.hooks = { tx: copy => { copyRef = copy; return {}; }, afterTask: n => {
    if (n !== 1) return;
    const thread = copyRef.get("meeting-thread:" + REQUEST);
    copyRef.set("meeting-thread:" + REQUEST, { ...thread, version: thread.version + 1 });
  } };
  const result = await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: tasksFor(w) }));
  assert.ok(["E_UNEXPECTED_STATE", "E_DECISION_CONFLICT"].includes(result), result);
  assert.deepEqual(written(w), []);
});

test("an error from the gate's meeting task creation is passed on and rolls back the decision and earlier tasks", async () => {
  const w = world();
  await decided(w);
  // A seat revoked after the first task: the gate's own proof for the second task refuses, and it propagates.
  w.hooks = { afterTask: n => { if (n === 1) w.seats["b-grok"].revoked = true; } };
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: tasksFor(w) })), "E_MEETING_AUTHORITY_STALE");
  assert.deepEqual(written(w), []);  // Any other refusal by the gate (here a fictional one for the third task) is passed on unchanged too.
  w.seats["b-grok"].revoked = false;
  w.hooks = { gateFail: n => { if (n === 3) throw Object.assign(new Error("E_GATE_REFUSED"), { code: "E_GATE_REFUSED" }); } };
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: tasksFor(w) })), "E_GATE_REFUSED");
  assert.deepEqual(written(w), []);
});

test("Dot verifies a lead's workstream only when the decision names Dot; never a Dot or Codex workstream", async () => {
  const w = world();
  await decided(w, [ws("a", "claude", "dot"), ws("b", "dot", "grok", { delegate: "codex" })]);
  const result = await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: tasksFor(w) });
  assert.deepEqual(result.tasks.map(t => [t.assignee, t.verifier]), [["claude", "dot"], ["dot", "grok"]]);
  const base = { decidedBy: "dot", decidedAt: 1, evidence: [{ seat: "dot" }, { seat: "claude" }, { seat: "grok" }] };
  assert.throws(() => dispatchPlanFor(REQUEST, { ...base, workstreams: [ws("a", "claude", "grok"), ws("b", "dot", "dot", { delegate: "codex" })] }),
    error => error.code === "E_UNEXPECTED_STATE");
});

test("a crash after a task write leaves nothing; the retry completes exactly once", async () => {
  const w = world();
  await decided(w);
  const planned = tasksFor(w);
  w.hooks = { afterTask: n => { if (n === 1) throw new Error("simulated crash"); } };
  await assert.rejects(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned }), /simulated crash/);
  assert.deepEqual(written(w), []);
  w.hooks = {};
  assert.equal((await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned })).replayed, false);
  assert.equal(written(w).length, 4, "the decision and three tasks");
});

test("history: after dispatch, a stale meeting still answers the exact replay but nothing new is written", async () => {
  const w = world();
  await decided(w);
  const planned = tasksFor(w);
  const first = await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned });
  w.state.epochs.claude = 7;
  const before = structuredClone([...w.data()]);
  const again = await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned });
  assert.deepEqual([again.replayed, again.tasks], [true, first.tasks]);
  assert.deepEqual([...w.data()], before);
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned.slice(0, 2) })), "E_PLAN_MISMATCH");
  w.seats["b-dot"].revoked = true;
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned })), "E_UNAUTHENTICATED", "Dot must be current");
});

test("a request already decided on the flag-off N3 path stays historical: no meeting dispatch for it", async () => {
  const w = world();
  w.hooks = { tx: copy => { copy.set("decision:" + REQUEST, { decision: "accepted", planHash: "a".repeat(64), taskIds: [`tr-${REQUEST}-1`],
    decidedAt: 1 }); return {}; } };
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: [{ workstreamId: "x", assignee: "claude",
    verifier: "grok", title: "x", acceptance: DEMO[0].acceptance }] })), "E_MEETING_REQUIRED");
});

test("a decision that needs more than 3 tasks is refused before any write", async () => {
  const w = world();
  const historical = [ws("a", "claude", "grok"), ws("b", "grok", "claude"), ws("c", "dot", "grok"), ws("d", "dot", "claude")];
  await decided(w, historical.slice(0, 3));
  const stored = w.data().get("meeting-thread:" + REQUEST);
  // A valid historical over-cap decision was possible before the admission guard.
  stored.decision.workstreams = historical.map(({id,owner,title,acceptance,verifier,delegate})=>({id,owner,title,acceptance,verifier,...(delegate ? {delegate} : {})}));
  assert.throws(() => dispatchPlanFor(REQUEST, stored.decision), error => error instanceof DispatchError && error.code === "E_PLAN_TOO_LARGE");
  const tasks = [{ workstreamId: "a", assignee: "claude", verifier: "grok", title: "Fictional a", acceptance: DEMO[0].acceptance }];
  assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks })), "E_PLAN_TOO_LARGE");
  assert.deepEqual(written(w), []);
});

test("C6: Dot's tasks compare by value, not key order; exact keys, array order and values still hold", async () => {
  const two = [{ id: "c1", check: "First fictional check", evidence: "First note" }, { id: "c2", check: "Second check", evidence: "Second note" }];
  const plan = [ws("ws-build", "claude", "grok", { acceptance: two }), ws("ws-data", "grok", "dot"), ws("ws-fixture", "dot", "claude", { delegate: "codex" })];
  const reversed = value => Array.isArray(value) ? value.map(reversed) : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)])) : value;
  const w = world();
  await decided(w, plan);
  const planned = tasksFor(w);
  const shuffled = reversed(planned);
  assert.notEqual(JSON.stringify(shuffled), JSON.stringify(planned), "the keys really are in another order");
  assert.deepEqual(shuffled, planned);
  const before = structuredClone([...w.data()]);
  const cases = [
    ["extra task field", planned.map((t, i) => i === 0 ? { ...t, note: "x" } : t), "E_INVALID_REQUEST"],
    ["extra acceptance field", planned.map((t, i) => i === 0 ? { ...t, acceptance: [{ ...t.acceptance[0], weight: 1 }, t.acceptance[1]] } : t), "E_INVALID_REQUEST"],
    ["missing task field", planned.map((t, i) => { if (i !== 1) return t; const { verifier, ...rest } = t; return rest; }), "E_INVALID_REQUEST"],
    ["missing acceptance field", planned.map((t, i) => i === 0 ? { ...t, acceptance: [{ id: "c1", check: "First fictional check" }, t.acceptance[1]] } : t), "E_INVALID_REQUEST"],
    ["wrong type", planned.map((t, i) => i === 2 ? { ...t, title: 7 } : t), "E_INVALID_REQUEST"],
    ["changed value", planned.map((t, i) => i === 0 ? { ...t, acceptance: [{ ...t.acceptance[0], evidence: "Other" }, t.acceptance[1]] } : t), "E_PLAN_MISMATCH"],
    ["task order", [planned[1], planned[0], planned[2]], "E_PLAN_MISMATCH"],
    ["acceptance order", planned.map((t, i) => i === 0 ? { ...t, acceptance: [t.acceptance[1], t.acceptance[0]] } : t), "E_PLAN_MISMATCH"],
    ["null task", [null, planned[1], planned[2]], "E_INVALID_REQUEST"]];
  for (const [name, tasks, expected] of cases) {
    assert.equal(await code(w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: reversed(tasks) })), expected, name);
  }
  assert.deepEqual([...w.data()], before, "nothing written by any refusal");
  const result = await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: shuffled });
  assert.equal(result.replayed, false, "reordered keys dispatch");
  assert.equal((await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: planned })).replayed, true, "and replay in the plan's own order");
  assert.equal((await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: reversed(shuffled) })).replayed, true);
});

test("new v2 decision rejects an over-cap plan before becoming immutable; same request can be corrected and dispatched", async () => {
  const w = world(), tooMany = [...DEMO, ws("extra", "dot", "claude")];
  assert.equal(await code(decided(w, tooMany)), "E_MEETING_PLAN_LIMIT");
  const stored = w.data().get("meeting-thread:" + REQUEST);
  assert.equal(stored.phase, "awaiting_decision");
  assert.equal(stored.decision, null);
  assert.deepEqual(written(w), []);
  const corrected = { requestId: REQUEST, summary: "Revised plan", evidence: [{ seat:"dot", phase:"proposal" }, { seat:"claude", phase:"revision" }, { seat:"grok", phase:"review" }], workstreams: DEMO };
  assert.equal((await w.threads.decide(BEARER.dot, corrected)).replayed, false);
  assert.equal((await w.dispatch.dispatch(BEARER.dot, { requestId: REQUEST, tasks: tasksFor(w) })).replayed, false);
  assert.equal(written(w).filter(k=>k.startsWith("task:")).length, 3);
});
