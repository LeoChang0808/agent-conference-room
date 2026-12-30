import test from "node:test";
import assert from "node:assert/strict";
import {
  QUOTA_MODEL_FLAG, evaluateQuotaSnapshot, aggregatePools, poolsForUser, compareUnits,
  compareDemandToPool, recommendDispatch,
} from "../src/office-quota-model.mjs";

// All fixtures are synthetic. Times are fixed; "now" is always injected.
const NOW = "2030-01-01T04:00:00Z";
// v3: assign/wait require caller-supplied reserve and deadlineMarginMs (decisions 1 and 3).
const TH = { reserve: { unit: "percent", amount: 0 }, deadlineMarginMs: 0 };
const ON = { flags: { [QUOTA_MODEL_FLAG]: true }, now: NOW, thresholds: TH };
const OFF = { now: NOW };

const reading = (over = {}) => ({
  unit: "percent", limit: 100, remaining: 40,
  resetsAt: "2030-01-01T06:00:00Z", resetKind: "rolling",
  source: { kind: "official", label: "synthetic official view" },
  observedAt: "2030-01-01T03:50:00Z", staleAfter: "2030-01-01T04:20:00Z",
  ...over,
});
const pool = (poolId, billing, usedBy, windows) => ({ poolId, billing, provider: "synthetic provider", usedBy, windows });
const snapshot = pools => ({ schema: "ai-office.quota.v1", synthetic: true, asOf: NOW, pools });
const demand = (taskId, assignee, unit, low, high, poolId) => ({
  schema: "ai-office.demand-estimate.v1", synthetic: true, taskId, assignee, poolId,
  estimate: { unit, low, high }, basis: "synthetic", estimatedAt: NOW,
});
const lead = (seat, model) => ({ seat, role: "lead", model });

test("flag off by default: every public function returns the documented disabled result without side effects", () => {
  const snap = snapshot([pool("p1", "subscription", [lead("grok", "m")], [reading()])]);
  const frozen = structuredClone(snap);
  Object.freeze(snap.pools[0]);
  const calls = [
    evaluateQuotaSnapshot(snap),
    evaluateQuotaSnapshot(snap, OFF),
    evaluateQuotaSnapshot(snap, { flags: { [QUOTA_MODEL_FLAG]: "true" }, now: NOW }),
    aggregatePools(snap, OFF),
    poolsForUser(snap, { seat: "grok" }, OFF),
    compareUnits("percent", "percent", OFF),
    compareDemandToPool(demand("t", "grok", "percent", 1, 2), snap.pools[0], OFF),
    recommendDispatch({ task: { taskId: "t" }, candidates: [], quota: snap }, OFF),
  ];
  for (const r of calls) {
    assert.equal(r.enabled, false);
    assert.equal(r.status, "disabled");
    assert.equal(r.sideEffects, false);
    assert.equal(r.pools, undefined);
  }
  assert.deepEqual(snap, frozen);
});

test("spec 6.1 example: known reading, api pool without source, dot pool unknown", () => {
  const snap = snapshot([
    pool("pool-syn-sub-a", "subscription", [lead("claude", "example-lead"), { seat: "claude", role: "worker", model: "example-worker" }],
      [reading({ source: { kind: "manual_snapshot", label: "synthetic manual snapshot" } })]),
    pool("pool-syn-api-b", "api", [{ seat: "grok", role: "worker", model: "example-api" }],
      [reading({ windowId: "budget", unit: "USD", limit: null, remaining: null, resetsAt: null, resetKind: "unknown", source: null, observedAt: null, staleAfter: null })]),
    pool("pool-syn-dot", "dot", [{ seat: "dot", role: "host", model: null }],
      [reading({ windowId: "unknown", unit: null, limit: null, remaining: null, resetsAt: null, resetKind: "unknown", source: null, observedAt: null, staleAfter: null })]),
  ]);
  const v = evaluateQuotaSnapshot(snap, ON);
  assert.equal(v.status, "ok");
  assert.equal(v.realtime, false);
  assert.equal(v.pools[0].governing.state, "known");
  assert.equal(v.pools[0].windows[0].source.kind, "manual_snapshot");
  for (const p of v.pools.slice(1)) {
    assert.equal(p.governing.state, "unknown");
    assert.equal(p.windows[0].displayRemaining, null);
  }
  assert.deepEqual(v.byBilling, { subscription: ["pool-syn-sub-a"], api: ["pool-syn-api-b"], dot: ["pool-syn-dot"] });
  assert.equal(v.totals, null);
});

test("unknown source is unknown, never 0 or full", () => {
  const v = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ source: null, remaining: 0 })])]), ON);
  const w = v.pools[0].windows[0];
  assert.equal(w.state, "unknown");
  assert.equal(w.displayRemaining, null);
  assert.ok(w.reasons.includes("missing_source"));
  const bad = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ source: { kind: "guess" } })])]), ON);
  assert.equal(bad.pools[0].windows[0].state, "unknown");
});

test("missing observedAt or missing freshness is explicit", () => {
  const noObs = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ observedAt: null })])]), ON);
  assert.equal(noObs.pools[0].windows[0].state, "unknown");
  assert.equal(noObs.pools[0].windows[0].displayRemaining, null);
  assert.ok(noObs.pools[0].windows[0].reasons.includes("missing_observed_at"));
  const noFresh = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ staleAfter: null })])]), ON);
  const w = noFresh.pools[0].windows[0];
  assert.equal(w.state, "freshness_unknown");
  assert.equal(w.usable, false);
  assert.equal(w.displayRemaining, 40);
});

test("stale after staleAfter keeps old value and time", () => {
  const v = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ staleAfter: "2030-01-01T03:55:00Z" })])]), ON);
  const w = v.pools[0].windows[0];
  assert.equal(w.state, "stale");
  assert.equal(w.displayRemaining, 40);
  assert.equal(w.observedAt, "2030-01-01T03:50:00Z");
});

test("after resetsAt a stale pool is NOT auto-refilled", () => {
  const v = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")],
    [reading({ remaining: 5, observedAt: "2030-01-01T01:00:00Z", resetsAt: "2030-01-01T03:00:00Z", staleAfter: "2030-01-01T09:00:00Z" })])]), ON);
  const w = v.pools[0].windows[0];
  assert.equal(w.state, "stale");
  assert.equal(w.displayRemaining, 5);
  assert.notEqual(w.displayRemaining, 100);
  assert.ok(w.reasons.includes("reset_passed_without_new_reading"));
  assert.equal(v.pools[0].governing.usable, false);
});

test("exhausted is explicit", () => {
  const v = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ remaining: 0 })])]), ON);
  assert.equal(v.pools[0].governing.exhausted, true);
  assert.equal(v.pools[0].governing.usable, false);
});

test("multiple windows: the tightest governs and all windows are kept", () => {
  const v = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("claude", "m")], [
    { windowId: "5h", ...reading({ remaining: 70 }) },
    { windowId: "weekly", ...reading({ remaining: 12 }) },
  ])]), ON);
  assert.equal(v.pools[0].windows.length, 2);
  assert.deepEqual(v.pools[0].governing.windowIds, ["weekly"]);
  assert.equal(v.pools[0].governing.remaining, 12);

  const ex = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("claude", "m")], [
    { windowId: "5h", ...reading({ remaining: 0 }) },
    { windowId: "weekly", ...reading({ remaining: 80 }) },
  ])]), ON);
  assert.equal(ex.pools[0].governing.exhausted, true);
  assert.deepEqual(ex.pools[0].governing.windowIds, ["5h"]);

  const st = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("claude", "m")], [
    { windowId: "5h", ...reading({ remaining: 90 }) },
    { windowId: "weekly", ...reading({ remaining: 95, staleAfter: "2030-01-01T03:59:00Z" }) },
  ])]), ON);
  assert.equal(st.pools[0].governing.state, "stale");
  assert.equal(st.pools[0].governing.usable, false);

  const mixed = evaluateQuotaSnapshot(snapshot([pool("p", "api", [lead("grok", "m")], [
    { windowId: "a", ...reading({ unit: "requests", remaining: 3 }) },
    { windowId: "b", ...reading({ unit: "USD", remaining: 9 }) },
  ])]), ON);
  assert.equal(mixed.pools[0].governing.comparable, false);
  assert.equal(mixed.pools[0].governing.remaining, null);
  assert.deepEqual(mixed.pools[0].governing.windowIds, ["a", "b"]);
});

test("shared pool is not double-counted", () => {
  const shared = pool("shared", "subscription", [lead("claude", "lead-model"), { seat: "claude", role: "worker", model: "worker-model" }, { seat: "claude", role: "worker", model: "worker-model-2" }], [reading()]);
  const snap = snapshot([shared, pool("dot", "dot", [{ seat: "dot", role: "host", model: null }], [reading({ source: null })])]);
  const a = aggregatePools(snap, ON);
  assert.equal(a.uniquePoolCount, 2);
  assert.deepEqual(a.groups.subscription.poolIds, ["shared"]);
  assert.equal(a.summedRemaining, null);
  const u = poolsForUser(snap, { seat: "claude" }, ON);
  assert.deepEqual(u.poolIds, ["shared"]);
  const dup = evaluateQuotaSnapshot(snapshot([shared, structuredClone(shared)]), ON);
  assert.equal(dup.status, "invalid");
});

test("different units are not comparable and demand never changes remaining", () => {
  assert.equal(compareUnits("percent", "requests", ON).comparable, false);
  assert.equal(compareUnits(null, null, ON).comparable, false);
  assert.equal(compareUnits("USD", "USD", ON).comparable, true);
  const p = pool("p", "subscription", [lead("grok", "m")], [reading({ remaining: 40 })]);
  const before = structuredClone(p);
  const c = compareDemandToPool(demand("t", "grok", "requests", 3, 6), p, ON);
  assert.equal(c.comparable, false);
  assert.equal(c.relation, "not_comparable");
  assert.equal(c.projectedRemaining, null);
  const same = compareDemandToPool(demand("t", "grok", "percent", 30, 50), p, ON);
  assert.equal(same.relation, "reading_covers_low_estimate_only");
  assert.equal(same.projectedRemaining, null);
  assert.equal(same.reading.remaining, 40);
  assert.deepEqual(p, before);
});

test("self-reported and official readings are both kept and disagreement is flagged", () => {
  const v = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [{
    windowId: "w", unit: "percent", readings: [
      reading({ source: { kind: "lead_self_report", label: "synthetic self report" }, remaining: 60 }),
      reading({ remaining: 40 }),
    ],
  }])]), ON);
  const w = v.pools[0].windows[0];
  assert.equal(w.readings.length, 2);
  assert.equal(w.source.kind, "official");
  assert.equal(w.displayRemaining, 40);
  assert.equal(w.sourceDisagreement.present, true);
  assert.ok(w.sourceDisagreement.conflicts.includes("remaining_differs"));
  assert.equal(v.pools[0].governing.usable, false);
  const agree = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [{
    windowId: "w", readings: [reading({ source: { kind: "lead_self_report" }, remaining: 40 }), reading({ remaining: 40 })],
  }])]), ON);
  assert.equal(agree.pools[0].windows[0].sourceDisagreement.present, false);
  assert.equal(agree.pools[0].governing.usable, true);
});

test("non-synthetic input and missing now are rejected", () => {
  assert.equal(evaluateQuotaSnapshot({ schema: "ai-office.quota.v1", synthetic: false, pools: [] }, ON).status, "invalid");
  assert.equal(evaluateQuotaSnapshot(snapshot([]), { flags: { [QUOTA_MODEL_FLAG]: true } }).status, "invalid");
});

// ---- dispatch ----
const task = (over = {}) => ({ taskId: "task-syn-02", currentAssignee: "grok", requiredSkills: ["js"], deadlineAt: "2030-01-01T12:00:00Z", splittable: false, ...over });
const cand = (seat, over = {}) => ({ seat, skills: ["js"], ...over });

test("agent lacking required skill or eligibility is never assigned or recommended", () => {
  const quota = snapshot([
    pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0 })]),
    pool("c", "subscription", [lead("claude", "m")], [reading({ remaining: 99 })]),
  ]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok"), cand("claude", { skills: ["python"] })], quota }, ON);
  assert.notEqual(r.seat, "claude");
  assert.ok(r.excluded.some(x => x.seat === "claude" && x.reasons.includes("missing_skill:js")));
  const dot = recommendDispatch({ task: task({ currentAssignee: null }), candidates: [cand("dot")], quota }, ON);
  assert.notEqual(dot.action, "assign");
  assert.ok(dot.excluded.some(x => x.seat === "dot"));
  const auth = recommendDispatch({ task: task({ currentAssignee: null, requiredAuthorizations: ["repo:read"] }), candidates: [cand("grok", { authorized: false })], quota }, ON);
  assert.ok(auth.excluded.some(x => x.seat === "grok" && x.reasons.includes("missing_authorization")));
});

test("reassign when another eligible seat has a usable supporting reading", () => {
  const quota = snapshot([
    pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0 })]),
    pool("c", "subscription", [lead("claude", "m")], [reading({ remaining: 80 })]),
  ]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok"), cand("claude")], quota, demands: [demand("task-syn-02", "claude", "percent", 5, 10)] }, ON);
  assert.equal(r.action, "reassign");
  assert.equal(r.seat, "claude");
  assert.equal(r.executed, false);
  assert.ok(r.reasons.length > 0);
});

test("wait when a sourced reset is before the deadline", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: "2030-01-01T06:00:00Z" })])]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok"), cand("claude", { skills: [] })], quota }, ON);
  assert.equal(r.action, "wait");
  assert.equal(r.waitUntil, "2030-01-01T06:00:00Z");
});

test("unknown or stale quota is not sufficient; split only a stoppable segment when allowed", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ source: null, resetsAt: null })])]);
  const r = recommendDispatch({ task: task({ splittable: true }), candidates: [cand("grok")], quota }, ON);
  assert.equal(r.action, "split");
  assert.equal(r.segmentRequiresStopPoint, true);
});

test("escalate produces only a draft for Leo, with provided cost fields and no purchase", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: "2030-01-02T06:00:00Z" })])]);
  const input = { task: task(), candidates: [cand("grok"), cand("claude", { skills: [] })], quota,
    purchaseProposal: { item: "synthetic pack", amount: "10.00", currency: "USD", priceSource: "synthetic price list", priceObservedAt: NOW } };
  const before = structuredClone(input);
  const r = recommendDispatch(input, ON);
  assert.equal(r.action, "escalate");
  const d = r.purchaseDraft;
  assert.equal(d.status, "awaiting_leo");
  assert.equal(d.notified, false);
  assert.equal(d.approved, false);
  assert.equal(d.submitted, false);
  assert.equal(d.requiresHumanApproval, true);
  assert.equal(d.addressedTo, "Leo");
  assert.equal(d.requestedBy, "dot");
  assert.equal(d.proposal.amount, "10.00");
  assert.equal(d.proposal.currency, "USD");
  assert.equal(d.alternatives.length, 3);
  assert.equal(d.executed, false);
  assert.equal(r.purchaseAction, null);
  assert.equal(r.paidApiFallback, false);
  assert.deepEqual(input, before);

  const noPrice = recommendDispatch({ ...input, purchaseProposal: undefined }, ON);
  assert.equal(noPrice.purchaseDraft.proposal.amount, null);
  assert.equal(noPrice.purchaseDraft.proposal.currency, null);
  assert.equal(noPrice.purchaseDraft.priceNeedsLeoConfirmation, true);
});

test("declined purchase leads to wait/split/reassign or review, never a purchase", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: "2030-01-01T06:00:00Z" })])]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok")], quota, purchaseDecision: { status: "declined" } }, ON);
  assert.equal(r.action, "wait");
  assert.equal(r.purchaseDraft, null);
  assert.equal(r.purchaseAction, null);

  const split = recommendDispatch({ task: task({ splittable: true }), candidates: [cand("grok")], quota: snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: null })])]), purchaseDecision: { status: "declined" } }, ON);
  assert.equal(split.action, "split");

  const none = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: null })])]), purchaseDecision: { status: "declined" } }, ON);
  assert.equal(none.action, "review");
  assert.equal(none.purchaseDeclined, true);
  assert.equal(none.purchaseDraft, null);
  assert.equal(none.purchaseAction, null);
  assert.equal(none.paidApiFallback, false);
});

test("subscription shortage never falls back to a paid API pool", () => {
  const quota = snapshot([
    pool("g-sub", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: null })]),
    pool("g-api", "api", [{ seat: "grok", role: "worker", model: "api" }], [reading({ unit: "USD", remaining: 50 })]),
  ]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok")], quota }, ON);
  assert.notEqual(r.action, "assign");
  assert.equal(r.paidApiFallback, false);
});

test("module performs no network or clock access", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/office-quota-model.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|node:http|Date\.now\s*\(/);
  assert.doesNotMatch(src, /^\s*import\s/m);
});

test("a separate API pool neither rescues nor spoils the subscription pool", () => {
  const quota = snapshot([
    pool("g-sub", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })]),
    pool("g-api", "api", [{ seat: "grok", role: "worker", model: "api" }], [reading({ unit: "USD", remaining: 0 })]),
  ]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok")], quota }, ON);
  assert.equal(r.action, "assign");
  const short = snapshot([
    pool("g-sub", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: null })]),
    pool("g-api", "api", [{ seat: "grok", role: "worker", model: "api" }], [reading({ unit: "USD", remaining: 50 })]),
  ]);
  const r2 = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: short }, ON);
  assert.equal(r2.action, "escalate");
});

test("declined purchase with a healthy current assignee keeps assign and never purchases", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok")], quota, purchaseDecision: { status: "declined" } }, ON);
  assert.equal(r.action, "assign");
  assert.equal(r.purchaseAction, null);
});

test("with no current assignee, a supported eligible seat is proposed as assign, not reassign", () => {
  const quota = snapshot([pool("c", "subscription", [lead("claude", "m")], [reading({ remaining: 80 })])]);
  const r = recommendDispatch({ task: task({ currentAssignee: null }), candidates: [cand("claude"), cand("grok", { skills: [] })], quota }, ON);
  assert.equal(r.action, "assign");
  assert.equal(r.seat, "claude");
  assert.equal(r.proposal.supersedes, undefined);
});

test("results are frozen and inputs are not mutated", () => {
  const snap = snapshot([pool("p", "subscription", [lead("grok", "m")], [reading()])]);
  const before = structuredClone(snap);
  const v = evaluateQuotaSnapshot(snap, ON);
  assert.ok(Object.isFrozen(v) && Object.isFrozen(v.pools[0].windows[0]));
  assert.deepEqual(snap, before);
});

// ---- v2: deadline, dependencies, undecided thresholds ----
const exhaustedGrok = () => snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: "2030-01-01T06:00:00Z" })])]);

test("v2: reset after the deadline is not recommended as wait; falls through with a reason", () => {
  const r = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T05:00:00Z", splittable: true }), candidates: [cand("grok")], quota: exhaustedGrok() }, ON);
  assert.notEqual(r.action, "wait");
  assert.equal(r.action, "split");
  assert.ok(r.reasons.some(x => x.includes("is not strictly earlier than the deadline")));
  const e = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T05:00:00Z", splittable: false }), candidates: [cand("grok")], quota: exhaustedGrok() }, ON);
  assert.equal(e.action, "escalate");
  assert.equal(e.purchaseDraft.status, "awaiting_leo");
});

test("v2: reset before the deadline allows wait", () => {
  const r = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T12:00:00Z" }), candidates: [cand("grok")], quota: exhaustedGrok() }, ON);
  assert.equal(r.action, "wait");
  assert.equal(r.deadline.status, "known");
});

test("v2: missing deadline is reported explicitly and does not allow wait", () => {
  const r = recommendDispatch({ task: task({ deadlineAt: undefined, splittable: true }), candidates: [cand("grok")], quota: exhaustedGrok() }, ON);
  assert.equal(r.deadline.status, "missing");
  assert.notEqual(r.action, "wait");
  assert.ok(r.reasons.some(x => x.includes("deadline is missing or unknown; no deadline is assumed")));
});

test("v2: unaccepted dependency blocks assign and lists the dependency ids", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  for (const state of ["assigned", "in_progress", "reported", "needs_work", "blocked"]) {
    const r = recommendDispatch({ task: task({ dependsOn: ["dep-1", "dep-2"] }), candidates: [cand("grok")], quota,
      dependencies: [{ taskId: "dep-1", state: "verified", version: 1 }, { taskId: "dep-2", state, version: 1 }] }, ON);
    assert.equal(r.action, "wait_on_dependency", state);
    assert.deepEqual(r.blockedByDependencies, ["dep-2"]);
    assert.equal(r.executed, false);
  }
});

test("v2: unknown or missing dependency state counts as not accepted", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  const missing = recommendDispatch({ task: task({ dependsOn: ["dep-x"] }), candidates: [cand("grok")], quota }, ON);
  assert.equal(missing.action, "wait_on_dependency");
  assert.equal(missing.dependencies.unaccepted[0].taskId, "dep-x");
  assert.equal(missing.dependencies.unaccepted[0].state, "unknown");
  const weird = recommendDispatch({ task: task({ dependsOn: ["dep-x"] }), candidates: [cand("grok")], quota, dependencyStates: { "dep-x": "done" } }, ON);
  assert.equal(weird.action, "wait_on_dependency");
  // dependency trouble also prevents reassign
  const re = recommendDispatch({ task: task({ dependsOn: ["dep-x"] }), candidates: [cand("grok"), cand("claude")], quota: snapshot([
    pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0 })]),
    pool("c", "subscription", [lead("claude", "m")], [reading({ remaining: 80 })])]) }, ON);
  assert.equal(re.action, "wait_on_dependency");
});

test("v2: all dependencies verified or closed allows assign", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  const r = recommendDispatch({ task: task({ dependsOn: ["dep-1", "dep-2"] }), candidates: [cand("grok")], quota,
    dependencyStates: { "dep-1": { state: "verified", version: 3 }, "dep-2": { state: "closed", version: 2 } } }, ON);
  assert.equal(r.action, "assign");
  assert.equal(r.dependencies.allAccepted, true);
  assert.deepEqual(r.dependencies.acceptedStates, ["verified", "closed"]);
});

test("v2: missing thresholds are reported as missing, not defaulted", () => {
  const snap = snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ staleAfter: null })])]);
  const v = evaluateQuotaSnapshot(snap, { ...ON, thresholds: undefined });
  for (const k of ["reserve", "staleTtlMs", "deadlineMarginMs"]) assert.equal(v.thresholds[k].status, "missing");
  assert.deepEqual(v.thresholds.missing, ["reserve", "staleTtlMs", "deadlineMarginMs"]);
  assert.equal(v.pools[0].windows[0].state, "freshness_unknown");
  const r = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: snap }, { ...ON, thresholds: undefined });
  assert.ok(r.reasons.some(x => x.startsWith("threshold reserve is missing")));

  const ttl = { ...ON, thresholds: { staleTtlMs: 5 * 60 * 1000 } };
  const stale = evaluateQuotaSnapshot(snap, ttl);
  assert.equal(stale.pools[0].windows[0].state, "stale");
  assert.equal(stale.pools[0].windows[0].staleAfterSource, "caller_stale_ttl");
  assert.equal(stale.pools[0].windows[0].displayRemaining, 40);

  const healthy = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 30 })])]);
  // v3 decision 3: missing required thresholds do not pass.
  const noReserve = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: healthy }, { ...ON, thresholds: undefined });
  assert.equal(noReserve.action, "needs_review");
  assert.equal(noReserve.needsReview, true);
  const withReserve = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: healthy }, { ...ON, thresholds: { reserve: { unit: "percent", amount: 30 } } });
  assert.notEqual(withReserve.action, "assign");
  assert.equal(withReserve.candidates[0].quota.pools[0].remaining, 30);
  const otherUnit = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: healthy }, { ...ON, thresholds: { reserve: { unit: "requests", amount: 1 } } });
  assert.notEqual(otherUnit.action, "assign");

  const margin = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T06:30:00Z", splittable: true }), candidates: [cand("grok")], quota: exhaustedGrok() },
    { ...ON, thresholds: { ...TH, deadlineMarginMs: 60 * 60 * 1000 } });
  assert.notEqual(margin.action, "wait");
});

test("v2: flag off still returns disabled result", () => {
  const r = recommendDispatch({ task: task({ dependsOn: ["d"] }), candidates: [], quota: exhaustedGrok() }, OFF);
  assert.equal(r.status, "disabled");
});

// ---- v3: leader decisions 1-6 and Reality Checker counterexamples (ported) ----
const NO_TH = { ...ON, thresholds: undefined };
const dep = (taskId, state, version = 1) => ({ taskId, state, version });

test("v3 D1/RC CE1a+CE1b: reset equal to deadline (incl. across zones) is not wait", () => {
  const a = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T06:00:00Z", splittable: true }), candidates: [cand("grok")], quota: exhaustedGrok() }, ON);
  assert.notEqual(a.action, "wait");
  const b = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T14:00:00+08:00", splittable: true }), candidates: [cand("grok")], quota: exhaustedGrok() }, ON);
  assert.notEqual(b.action, "wait");
  const c = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T06:00:01Z" }), candidates: [cand("grok")], quota: exhaustedGrok() }, ON);
  assert.equal(c.action, "wait");
});

test("v3 D1: supplied margin makes reset inside the margin not wait", () => {
  const r = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T06:30:00Z", splittable: true }), candidates: [cand("grok")], quota: exhaustedGrok() },
    { ...ON, thresholds: { ...TH, deadlineMarginMs: 30 * 60 * 1000 } });
  assert.notEqual(r.action, "wait");
});

test("v3 D1/D3: missing margin is not assumed 0; no wait and no assign", () => {
  const w = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: exhaustedGrok() }, { ...ON, thresholds: { reserve: TH.reserve } });
  assert.notEqual(w.action, "wait");
  assert.ok(w.reasons.some(x => x.includes("margin is not assumed to be 0")));
  const healthy = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  const a = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: healthy }, { ...ON, thresholds: { reserve: TH.reserve } });
  assert.equal(a.action, "needs_review");
  const b = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: healthy }, NO_TH);
  assert.equal(b.action, "needs_review");
});

test("v3 D4/RC CE1e: numeric time inputs are invalid, ISO-8601 with zone required", () => {
  const quota = exhaustedGrok();
  const secs = recommendDispatch({ task: task({ deadlineAt: 1893499200 }), candidates: [cand("grok")], quota }, ON);
  assert.equal(secs.status, "invalid");
  const ms = recommendDispatch({ task: task({ deadlineAt: 1893499200000 }), candidates: [cand("grok")], quota }, ON);
  assert.equal(ms.status, "invalid");
  const nowNum = recommendDispatch({ task: task(), candidates: [cand("grok")], quota }, { ...ON, now: Date.parse(NOW) });
  assert.equal(nowNum.status, "invalid");
  const snapNum = evaluateQuotaSnapshot(snapshot([pool("p", "subscription", [lead("grok", "m")], [reading({ observedAt: 1893477000000 })])]), ON);
  assert.equal(snapNum.status, "invalid");
  const bad = recommendDispatch({ task: task({ deadlineAt: "2030-01-01 12:00", splittable: true }), candidates: [cand("grok")], quota }, ON);
  assert.equal(bad.deadline.status, "missing");
  assert.notEqual(bad.action, "wait");
});

test("v3 D2/RC CE2b+CE2c: malformed dependsOn fails closed", () => {
  const healthy = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  for (const dependsOn of ["dep-c", [{ taskId: "dep-c", state: "reported" }], ["", "  "], [null], null]) {
    const r = recommendDispatch({ task: task({ dependsOn }), candidates: [cand("grok")], quota: healthy, dependencyStates: { "dep-c": { state: "verified", version: 1 } } }, ON);
    assert.equal(r.action, "wait_on_dependency", JSON.stringify(dependsOn));
    assert.equal(r.needsVerification, true);
    assert.ok(r.dependencyProblems.length > 0);
  }
});

test("v3 D2/RC CE2d+CE2e: conflicting dependency records block regardless of order", () => {
  const healthy = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  const orders = [
    { dependencies: [dep("dep-c", "verified"), dep("dep-c", "reported")] },
    { dependencies: [dep("dep-c", "reported"), dep("dep-c", "verified")] },
    { dependencyStates: { "dep-c": { state: "verified", version: 1 } }, dependencies: [dep("dep-c", "cancelled")] },
    { dependencyStates: { "dep-c": { state: "cancelled", version: 1 } }, dependencies: [dep("dep-c", "verified")] },
    { dependencies: [dep("dep-c", "verified", 1), dep("dep-c", "verified", 2)] },
  ];
  for (const o of orders) {
    const r = recommendDispatch({ task: task({ dependsOn: ["dep-c"] }), candidates: [cand("grok")], quota: healthy, ...o }, ON);
    assert.equal(r.action, "wait_on_dependency", JSON.stringify(o));
  }
  const cancelled = recommendDispatch({ task: task({ dependsOn: ["dep-c"] }), candidates: [cand("grok")], quota: healthy, dependencies: [dep("dep-c", "cancelled")] }, ON);
  assert.equal(cancelled.action, "wait_on_dependency");
});

test("v3 D2: dependency without explicit version is not trusted; identical versioned duplicates are", () => {
  const healthy = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  const noVer = recommendDispatch({ task: task({ dependsOn: ["dep-c"] }), candidates: [cand("grok")], quota: healthy, dependencyStates: { "dep-c": "verified" } }, ON);
  assert.equal(noVer.action, "wait_on_dependency");
  const dup = recommendDispatch({ task: task({ dependsOn: ["dep-c"] }), candidates: [cand("grok")], quota: healthy, dependencies: [dep("dep-c", "verified", 2), dep("dep-c", "verified", 2)] }, ON);
  assert.equal(dup.action, "assign");
});

test("v3 D3/RC CE3a: invalid reserve does not pass", () => {
  const healthy = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 80 })])]);
  const bare = recommendDispatch({ task: task(), candidates: [cand("grok")], quota: healthy }, { ...ON, thresholds: { ...TH, reserve: 20 } });
  assert.equal(bare.thresholds.reserve.status, "invalid");
  assert.notEqual(bare.action, "assign");
  assert.equal(bare.action, "needs_review");
});

test("v3 D5/RC CE4: ranking by skill fit then quota headroom; ties flagged", () => {
  const quota = snapshot([
    pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 30 })]),
    pool("c", "subscription", [lead("claude", "m")], [reading({ remaining: 95 })]),
  ]);
  const fit = recommendDispatch({ task: task({ currentAssignee: null, requiredSkills: ["js", "ts"] }), candidates: [cand("grok", { skills: ["js", "ts"] }), cand("claude", { skills: ["js"] })], quota }, ON);
  assert.equal(fit.action, "assign");
  assert.equal(fit.seat, "grok");
  const head = recommendDispatch({ task: task({ currentAssignee: null }), candidates: [cand("grok"), cand("claude")], quota }, ON);
  assert.equal(head.seat, "claude");
  assert.ok(head.reasons.some(x => x.startsWith("ranked by quota headroom")));
  const t1 = recommendDispatch({ task: task({ currentAssignee: null }), candidates: [cand("claude"), cand("grok")], quota: snapshot([
    pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 50 })]),
    pool("c", "subscription", [lead("claude", "m")], [reading({ remaining: 50 })])]) }, ON);
  const t2 = recommendDispatch({ task: task({ currentAssignee: null }), candidates: [cand("grok"), cand("claude")], quota: snapshot([
    pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 50 })]),
    pool("c", "subscription", [lead("claude", "m")], [reading({ remaining: 50 })])]) }, ON);
  for (const t of [t1, t2]) {
    assert.equal(t.action, "needs_review");
    assert.equal(t.tie, true);
    assert.equal(t.needsHumanChoice, true);
    assert.equal(t.seat, null);
  }
  const mixed = recommendDispatch({ task: task({ currentAssignee: null }), candidates: [cand("grok"), cand("claude")], quota: snapshot([
    pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 50 })]),
    pool("c", "subscription", [lead("claude", "m")], [reading({ unit: "requests", remaining: 50 })])]) }, ON);
  // With a percent reserve, the requests pool is not comparable, so claude is not supported.
  assert.equal(mixed.candidates.find(c => c.seat === "claude").quota.status, "not_comparable");
  assert.equal(mixed.seat, "grok");
});

test("v3 D6: purchase request draft uses awaiting_leo and is not notified or approved", () => {
  const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], [reading({ remaining: 0, resetsAt: "2030-01-02T06:00:00Z" })])]);
  const r = recommendDispatch({ task: task(), candidates: [cand("grok")], quota }, ON);
  assert.equal(r.action, "escalate");
  assert.equal(r.purchaseDraft.status, "awaiting_leo");
  assert.equal(r.purchaseDraft.notified, false);
  assert.equal(r.purchaseDraft.approved, false);
  assert.equal(r.purchaseDraft.submitted, false);
  assert.equal(r.purchaseDraft.purchaseAction, null);
  assert.equal(r.purchaseAction, null);
});

test("v3.1: exhausted weekly window resetting after the deadline prevents wait", () => {
  const short = { windowId: "short", ...reading({ remaining: 0, resetsAt: "2030-01-01T05:00Z" }) };
  const weekly = { windowId: "weekly", ...reading({ remaining: 0, resetsAt: "2030-01-06T04:00Z" }) };
  for (const windows of [[short, weekly], [weekly, short]]) {
    const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], windows)]);
    const r = recommendDispatch({ task: task({ deadlineAt: "2030-01-01T08:00Z" }), candidates: [cand("grok")], quota },
      { ...ON, now: "2030-01-01T04:00Z", thresholds: { ...TH, deadlineMarginMs: 60 * 1000 } });
    assert.equal(r.status, "ok");
    assert.ok(!["wait", "assign", "reassign"].includes(r.action));
    assert.equal(r.waitUntil, undefined);
    assert.ok(r.reasons.some(x => x.includes("pool g window weekly") && x.includes("is not strictly earlier than the deadline")));
  }
});

test("v3.1: when all blocking windows reset in time, wait for the latest reset and recheck", () => {
  const short = { windowId: "short", ...reading({ remaining: 0, resetsAt: "2030-01-01T05:00Z" }) };
  const weekly = { windowId: "weekly", ...reading({ remaining: 0, resetsAt: "2030-01-01T06:00Z" }) };
  for (const windows of [[short, weekly], [weekly, short]]) {
    const quota = snapshot([pool("g", "subscription", [lead("grok", "m")], windows)]);
    const before = structuredClone(quota);
    const input = { task: task({ deadlineAt: "2030-01-01T08:00Z" }), candidates: [cand("grok")], quota };
    const options = { ...ON, now: "2030-01-01T04:00Z", thresholds: { ...TH, deadlineMarginMs: 60 * 1000 } };
    const r = recommendDispatch(input, options);
    assert.equal(r.action, "wait");
    assert.equal(r.waitUntil, "2030-01-01T06:00Z");
    assert.equal(r.recheckAt, r.waitUntil);
    assert.ok(r.reasons.some(x => x.includes("recheck quota at that time")));
    assert.deepEqual(quota, before);
    const after = recommendDispatch(input, { ...options, now: "2030-01-01T06:00Z" });
    assert.ok(!["wait", "assign", "reassign"].includes(after.action));
    assert.equal(after.candidates[0].quota.pools[0].remaining, 0);
  }
});
