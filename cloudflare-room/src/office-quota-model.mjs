// AI Office S1: synthetic quota and dispatch data model (contract prototype).
//
// Pure functions only: no I/O, no network, no clock reads (callers inject "now"),
// no mutation of inputs. Synthetic fixtures only. Nothing here reads a real
// account, calls a provider, purchases, bills, assigns a task or notifies anyone.
// Every result is a proposal or a view for Dot/Leo to review.
//
// Spec: docs/ai-office-next-spec.md sections 6, 7, 7.1, 8 and 10 at 2af47e0.

export const QUOTA_SCHEMA = "ai-office.quota.v1";
export const DEMAND_SCHEMA = "ai-office.demand-estimate.v1";
export const PURCHASE_REQUEST_SCHEMA = "ai-office.purchase-request.v1";

// Spec section 9 item 4: the feature flag name is undecided. This name is a
// placeholder for the contract prototype and is not an approved name.
export const QUOTA_MODEL_FLAG = "aiOfficeQuotaModel";

export const BILLING_KINDS = Object.freeze(["subscription", "api", "dot"]);
export const SOURCE_KINDS = Object.freeze(["official", "lead_self_report", "manual_snapshot"]);
export const RESET_KINDS = Object.freeze(["fixed", "rolling", "none", "unknown"]);
export const KNOWN_UNITS = Object.freeze(["percent", "tokens", "requests", "credits"]);
// MVP assignee rule (spec section 1): only the two supervisor seats.
export const SUPERVISOR_SEATS = Object.freeze(["grok", "claude"]);
export const ACTIONS = Object.freeze(["assign", "reassign", "wait", "split", "escalate", "review", "wait_on_dependency", "needs_review"]);
// Spec section 4.3: task.started requires every dependency to be "verified" or
// "closed"; only those two may be shown as passed verification. "reported" is
// "已回報，待核對" and does not count.
export const DEPENDENCY_ACCEPTED_STATES = Object.freeze(["verified", "closed"]);
export const TASK_STATES = Object.freeze(["assigned", "acknowledged", "in_progress", "blocked", "reported", "needs_work", "verified", "closed", "cancelled"]);
// Thresholds the spec leaves undecided (section 6.2 stale limit, section 7
// reserve, deadline margin). They are only used when the caller supplies them.
export const UNDECIDED_THRESHOLDS = Object.freeze(["reserve", "staleTtlMs", "deadlineMarginMs"]);

const CURRENCY_UNIT = /^[A-Z]{3}$/;
const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = v => typeof v === "string" && v.trim().length > 0;
const isNum = v => typeof v === "number" && Number.isFinite(v);
const arr = v => (Array.isArray(v) ? v : []);
const clone = v => (v === undefined ? undefined : structuredClone(v));

// v3 decision 4: time inputs must be ISO-8601 strings with an explicit zone
// (Z or +HH:MM). Numbers are rejected because epoch seconds and epoch
// milliseconds cannot be told apart reliably. Returns null for anything else.
export const TIME_FORMAT = "ISO-8601 string with explicit zone, e.g. 2030-01-01T04:00:00Z";
export function parseTime(value) {
  if (typeof value !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export function isQuotaModelEnabled(options) {
  return isObj(options) && isObj(options.flags) && options.flags[QUOTA_MODEL_FLAG] === true;
}

// Documented disabled result: returned by every public function unless
// options.flags[QUOTA_MODEL_FLAG] === true. No input is read or changed.
export function disabledResult(operation) {
  return deepFreeze({
    enabled: false,
    status: "disabled",
    operation,
    reason: "AI Office quota model is disabled (feature flag " + QUOTA_MODEL_FLAG + " is off by default).",
    sideEffects: false,
  });
}

function invalid(operation, errors) {
  return deepFreeze({ enabled: true, status: "invalid", operation, errors, sideEffects: false });
}

function resolveNow(options, operation) {
  const now = parseTime(isObj(options) ? options.now : undefined);
  if (now === null) return { error: invalid(operation, ["options.now is required as an " + TIME_FORMAT + "; numbers are rejected; the model never reads the clock"]) };
  return { now, nowIso: new Date(now).toISOString() };
}

export function isKnownUnit(unit) {
  return typeof unit === "string" && (KNOWN_UNITS.includes(unit) || CURRENCY_UNIT.test(unit));
}

// ---------------------------------------------------------------------------
// Caller-supplied thresholds (never defaulted)
// ---------------------------------------------------------------------------

// options.thresholds: {
//   reserve?: { unit, amount },   // same unit as the reading; never converted
//   staleTtlMs?: number,          // used only when a reading has no staleAfter
//   deadlineMarginMs?: number,    // reset must be at least this long before the deadline
// }
function readThresholds(options) {
  const src = isObj(options) && isObj(options.thresholds) ? options.thresholds : {};
  const out = {};
  const r = src.reserve;
  if (r === undefined || r === null) out.reserve = { status: "missing", value: null };
  else if (isObj(r) && isNum(r.amount) && r.amount >= 0 && isKnownUnit(r.unit)) out.reserve = { status: "supplied", value: { unit: r.unit, amount: r.amount } };
  else out.reserve = { status: "invalid", value: null };
  for (const k of ["staleTtlMs", "deadlineMarginMs"]) {
    const v = src[k];
    if (v === undefined || v === null) out[k] = { status: "missing", value: null };
    else if (isNum(v) && v >= 0) out[k] = { status: "supplied", value: v };
    else out[k] = { status: "invalid", value: null };
  }
  out.missing = UNDECIDED_THRESHOLDS.filter(k => out[k].status !== "supplied");
  out.note = "Thresholds left undecided by the spec are used only when supplied by the caller; missing ones are reported, not defaulted.";
  return out;
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

function normalizeReading(raw, index) {
  const r = isObj(raw) ? raw : {};
  const src = isObj(r.source) && SOURCE_KINDS.includes(r.source.kind)
    ? { kind: r.source.kind, label: isStr(r.source.label) ? r.source.label : null }
    : null;
  return {
    readingId: isStr(r.readingId) ? r.readingId : "reading-" + (index + 1),
    unit: isKnownUnit(r.unit) ? r.unit : null,
    limit: isNum(r.limit) ? r.limit : null,
    remaining: isNum(r.remaining) ? r.remaining : null,
    resetsAt: isStr(r.resetsAt) ? r.resetsAt : null,
    resetKind: RESET_KINDS.includes(r.resetKind) ? r.resetKind : "unknown",
    source: src,
    observedAt: isStr(r.observedAt) ? r.observedAt : null,
    staleAfter: isStr(r.staleAfter) ? r.staleAfter : null,
  };
}

// Evaluates one reading. Never estimates: a value is either shown as observed
// (possibly marked stale) or replaced by null with an explicit state.
export function evaluateReading(raw, now, index = 0, staleTtlMs = null) {
  const r = normalizeReading(raw, index);
  const reasons = [];
  const observedMs = parseTime(r.observedAt);
  const staleMs = parseTime(r.staleAfter);
  const resetMs = parseTime(r.resetsAt);
  let state;
  if (r.source === null) { state = "unknown"; reasons.push("missing_source"); }
  else if (r.remaining === null) { state = "unknown"; reasons.push("missing_value"); }
  else if (r.unit === null) { state = "unknown"; reasons.push("missing_unit"); }
  else if (observedMs === null) { state = "unknown"; reasons.push("missing_observed_at"); }
  else if (observedMs > now) { state = "unknown"; reasons.push("observed_at_in_future"); }
  else if (staleMs === null && !(isNum(staleTtlMs) && staleTtlMs >= 0)) { state = "freshness_unknown"; reasons.push("missing_stale_after"); }
  else if (staleMs === null) {
    // Caller supplied a stale TTL; it is applied only because the reading has none.
    if (now >= observedMs + staleTtlMs) reasons.push("past_caller_stale_ttl");
    if (resetMs !== null && resetMs <= now && resetMs > observedMs) reasons.push("reset_passed_without_new_reading");
    state = reasons.length ? "stale" : "known";
  }
  else {
    if (now >= staleMs) reasons.push("past_stale_after");
    // A reset that has passed since the observation means the old reading no
    // longer describes the pool. It is stale, and it is NOT refilled.
    if (resetMs !== null && resetMs <= now && resetMs > observedMs) reasons.push("reset_passed_without_new_reading");
    state = reasons.length ? "stale" : "known";
  }
  const showValue = state === "known" || state === "stale" || state === "freshness_unknown";
  const exhausted = showValue && r.remaining <= 0;
  if (exhausted) reasons.push("exhausted");
  return {
    ...r,
    staleAfterSource: staleMs !== null ? "reading" : (isNum(staleTtlMs) && staleTtlMs >= 0 && observedMs !== null && r.source !== null ? "caller_stale_ttl" : null),
    state,
    exhausted,
    usable: state === "known" && !exhausted,
    displayRemaining: showValue ? r.remaining : null,
    reasons,
  };
}

const STATE_RANK = { known: 0, freshness_unknown: 1, stale: 2, unknown: 3 };

// Multiple windows: every window is kept and shown; the tightest governs.
// "Tightest" = worst state first; among equally usable windows, an exhausted
// window governs; among known windows with the same unit the lowest remaining
// governs; known windows with different units are all kept as governing
// candidates and are never converted or compared.
export function evaluateWindowSet(windows, now, staleTtlMs = null) {
  const evaluated = arr(windows).map((w, i) => {
    const base = isObj(w) ? w : {};
    const readingsRaw = Array.isArray(base.readings) ? base.readings : [base];
    const readings = readingsRaw.map((r, j) => evaluateReading({ ...r, unit: r?.unit ?? base.unit ?? null }, now, j, staleTtlMs));
    // Primary reading: official if present, else the first one. Others are kept.
    const primary = readings.find(r => r.source?.kind === "official") ?? readings[0] ?? evaluateReading({}, now, 0, staleTtlMs);
    const official = readings.filter(r => r.source?.kind === "official");
    const selfReported = readings.filter(r => r.source?.kind === "lead_self_report");
    let disagreement = null;
    if (official.length && selfReported.length) {
      const conflicts = [];
      for (const o of official) for (const s of selfReported) {
        if (o.displayRemaining === null || s.displayRemaining === null) conflicts.push("value_missing_on_one_side");
        else if (o.unit !== s.unit) conflicts.push("different_units");
        else if (o.displayRemaining !== s.displayRemaining) conflicts.push("remaining_differs");
      }
      disagreement = { present: conflicts.length > 0, conflicts: [...new Set(conflicts)] };
    }
    return {
      windowId: isStr(base.windowId) ? base.windowId : "window-" + (i + 1),
      ...primary,
      readings,
      sourceDisagreement: disagreement,
    };
  });
  return { windows: evaluated, governing: govern(evaluated) };
}

function govern(windows) {
  if (!windows.length) return { windowIds: [], state: "unknown", exhausted: false, usable: false, unit: null, remaining: null, comparable: true, reasons: ["no_windows"] };
  const worst = Math.max(...windows.map(w => STATE_RANK[w.state]));
  let candidates = windows.filter(w => STATE_RANK[w.state] === worst);
  const state = candidates[0].state;
  if (state === "known" && candidates.some(w => w.exhausted)) candidates = candidates.filter(w => w.exhausted);
  const units = [...new Set(candidates.map(w => w.unit))];
  const comparable = units.length <= 1 && units[0] !== null;
  if (comparable && candidates.length > 1) {
    const min = Math.min(...candidates.map(w => w.displayRemaining ?? Infinity));
    candidates = candidates.filter(w => (w.displayRemaining ?? Infinity) === min);
  }
  const exhausted = candidates.some(w => w.exhausted);
  const disagreement = windows.some(w => w.sourceDisagreement?.present);
  return {
    windowIds: candidates.map(w => w.windowId),
    state,
    exhausted,
    usable: state === "known" && !exhausted && !disagreement,
    unit: comparable ? units[0] ?? null : null,
    remaining: comparable && candidates.length === 1 ? candidates[0].displayRemaining : (comparable ? candidates[0].displayRemaining : null),
    comparable,
    sourceDisagreement: disagreement,
    reasons: [...new Set([...candidates.flatMap(w => w.reasons), ...(comparable ? [] : ["governing_windows_have_different_units"]), ...(disagreement ? ["self_report_differs_from_official"] : [])])],
  };
}

// ---------------------------------------------------------------------------
// Pools and snapshots
// ---------------------------------------------------------------------------

function normalizeUsedBy(list) {
  return arr(list).filter(isObj).map(u => ({
    seat: isStr(u.seat) ? u.seat : null,
    role: isStr(u.role) ? u.role : null,
    model: isStr(u.model) ? u.model : null,
  }));
}

export function evaluatePool(pool, now, staleTtlMs = null) {
  const p = isObj(pool) ? pool : {};
  const { windows, governing } = evaluateWindowSet(p.windows, now, staleTtlMs);
  return {
    poolId: isStr(p.poolId) ? p.poolId : null,
    billing: BILLING_KINDS.includes(p.billing) ? p.billing : "unknown",
    provider: isStr(p.provider) ? p.provider : null,
    usedBy: normalizeUsedBy(p.usedBy),
    windows,
    governing,
  };
}

function validateSnapshot(snapshot) {
  const errors = [];
  if (!isObj(snapshot)) return ["snapshot must be an object"];
  if (snapshot.schema !== QUOTA_SCHEMA) errors.push("schema must be " + QUOTA_SCHEMA);
  if (snapshot.synthetic !== true) errors.push("synthetic must be true; only synthetic fixtures are accepted");
  if (!Array.isArray(snapshot.pools)) errors.push("pools must be an array");
  const seen = new Set();
  for (const [i, p] of arr(snapshot.pools).entries()) {
    if (!isObj(p) || !isStr(p.poolId)) { errors.push("pools[" + i + "].poolId is required"); continue; }
    if (seen.has(p.poolId)) errors.push("duplicate poolId " + p.poolId + " (a shared pool must be recorded once)");
    seen.add(p.poolId);
    if (!BILLING_KINDS.includes(p.billing)) errors.push("pools[" + i + "].billing must be subscription, api or dot");
    for (const [j, w] of arr(isObj(p) ? p.windows : []).entries()) {
      const readings = isObj(w) && Array.isArray(w.readings) ? w.readings : [w];
      for (const r of readings) {
        if (!isObj(r)) continue;
        for (const k of ["observedAt", "staleAfter", "resetsAt"]) {
          if (typeof r[k] === "number") errors.push("pools[" + i + "].windows[" + j + "]." + k + " is a number; times must be an " + TIME_FORMAT);
        }
      }
    }
  }
  if (isObj(snapshot) && typeof snapshot.asOf === "number") errors.push("asOf is a number; times must be an " + TIME_FORMAT);
  return errors;
}

// View of a quota snapshot at an injected time. Pools are keyed by poolId, so a
// pool shared by several seats/models appears once. Billing kinds are grouped
// separately and remaining values are never summed.
export function evaluateQuotaSnapshot(snapshot, options = {}) {
  const op = "evaluateQuotaSnapshot";
  if (!isQuotaModelEnabled(options)) return disabledResult(op);
  const t = resolveNow(options, op);
  if (t.error) return t.error;
  const errors = validateSnapshot(snapshot);
  if (errors.length) return invalid(op, errors);
  const thresholds = readThresholds(options);
  const pools = snapshot.pools.map(p => evaluatePool(p, t.now, thresholds.staleTtlMs.value));
  const byBilling = Object.fromEntries(BILLING_KINDS.map(k => [k, pools.filter(p => p.billing === k).map(p => p.poolId)]));
  const sharedPools = pools.filter(p => new Set(p.usedBy.map(u => u.seat + "/" + u.role + "/" + u.model)).size > 1).map(p => p.poolId);
  return deepFreeze({
    enabled: true,
    status: "ok",
    schema: QUOTA_SCHEMA,
    synthetic: true,
    evaluatedAt: t.nowIso,
    realtime: false,
    pools,
    byBilling,
    sharedPools,
    totals: null,
    totalsNote: "Remaining values are never summed or converted across pools or units.",
    thresholds,
    sideEffects: false,
  });
}

// Lists each pool that a seat (optionally a role/model) draws from, once each.
export function poolsForUser(snapshot, query, options = {}) {
  const op = "poolsForUser";
  if (!isQuotaModelEnabled(options)) return disabledResult(op);
  const view = evaluateQuotaSnapshot(snapshot, options);
  if (view.status !== "ok") return view;
  const q = isObj(query) ? query : {};
  const ids = [];
  for (const p of view.pools) {
    const hit = p.usedBy.some(u => u.seat === q.seat && (q.role === undefined || u.role === q.role) && (q.model === undefined || u.model === q.model));
    if (hit && !ids.includes(p.poolId)) ids.push(p.poolId);
  }
  return deepFreeze({ enabled: true, status: "ok", seat: q.seat ?? null, poolIds: ids, pools: view.pools.filter(p => ids.includes(p.poolId)), sideEffects: false });
}

// Aggregation across pools: counts pools once per poolId and groups by billing
// kind. It deliberately produces no numeric total.
export function aggregatePools(snapshot, options = {}) {
  const op = "aggregatePools";
  if (!isQuotaModelEnabled(options)) return disabledResult(op);
  const view = evaluateQuotaSnapshot(snapshot, options);
  if (view.status !== "ok") return view;
  const unique = new Map();
  for (const p of view.pools) if (!unique.has(p.poolId)) unique.set(p.poolId, p);
  const groups = Object.fromEntries(BILLING_KINDS.map(k => [k, {
    poolIds: [...unique.values()].filter(p => p.billing === k).map(p => p.poolId),
    states: [...unique.values()].filter(p => p.billing === k).map(p => ({ poolId: p.poolId, state: p.governing.state, exhausted: p.governing.exhausted })),
  }]));
  return deepFreeze({ enabled: true, status: "ok", uniquePoolCount: unique.size, groups, summedRemaining: null, sideEffects: false });
}

// ---------------------------------------------------------------------------
// Units and demand estimates
// ---------------------------------------------------------------------------

export function compareUnits(a, b, options = {}) {
  const op = "compareUnits";
  if (!isQuotaModelEnabled(options)) return disabledResult(op);
  const comparable = isKnownUnit(a) && isKnownUnit(b) && a === b;
  return deepFreeze({ enabled: true, status: "ok", comparable, reason: comparable ? "same_unit" : "different_or_unknown_units_are_not_comparable", sideEffects: false });
}

function validateDemand(d) {
  const errors = [];
  if (!isObj(d)) return ["demand must be an object"];
  if (d.schema !== DEMAND_SCHEMA) errors.push("demand.schema must be " + DEMAND_SCHEMA);
  if (d.synthetic !== true) errors.push("demand.synthetic must be true");
  if (!isObj(d.estimate) || !isKnownUnit(d.estimate.unit)) errors.push("demand.estimate.unit must be a known unit");
  if (!isObj(d.estimate) || !isNum(d.estimate.low) || !isNum(d.estimate.high) || d.estimate.low < 0 || d.estimate.high < d.estimate.low) errors.push("demand.estimate needs 0 <= low <= high");
  return errors;
}

// Places a demand estimate next to a pool reading. Never subtracts, never
// produces a "remaining after work" value. Different units => not comparable.
export function compareDemandToPool(demand, pool, options = {}) {
  const op = "compareDemandToPool";
  if (!isQuotaModelEnabled(options)) return disabledResult(op);
  const t = resolveNow(options, op);
  if (t.error) return t.error;
  const errors = validateDemand(demand);
  if (!isObj(pool)) errors.push("pool must be an object");
  if (errors.length) return invalid(op, errors);
  const thresholds = readThresholds(options);
  const evaluated = evaluatePool(clone(pool), t.now, thresholds.staleTtlMs.value);
  const g = evaluated.governing;
  const base = {
    enabled: true, status: "ok", taskId: demand.taskId ?? null, poolId: evaluated.poolId,
    demand: { unit: demand.estimate.unit, low: demand.estimate.low, high: demand.estimate.high },
    reading: { state: g.state, exhausted: g.exhausted, unit: g.unit, remaining: g.remaining, windowIds: g.windowIds },
    projectedRemaining: null,
    thresholds,
    sideEffects: false,
  };
  if (g.state !== "known" || g.remaining === null) return deepFreeze({ ...base, comparable: false, relation: "reading_not_usable", reasons: g.reasons });
  if (!g.comparable || g.unit !== demand.estimate.unit) return deepFreeze({ ...base, comparable: false, relation: "not_comparable", reasons: ["different_units_are_not_comparable"] });
  let relation;
  if (g.exhausted) relation = "reading_exhausted";
  else if (g.remaining >= demand.estimate.high) relation = "reading_covers_high_estimate";
  else if (g.remaining >= demand.estimate.low) relation = "reading_covers_low_estimate_only";
  else relation = "reading_below_low_estimate";
  return deepFreeze({ ...base, comparable: true, relation, reasons: [] });
}

// ---------------------------------------------------------------------------
// Dispatch recommendation (proposal only)
// ---------------------------------------------------------------------------

// v3 decision 5. Spec section 7 step 3: skill fit first, then deadline,
// dependencies and quota headroom. Dependencies are task-level. Deadline
// capability is task-level too (same deadline for every candidate), so among
// candidates the order is skill fit, preferred skills, then quota headroom.
// Headroom is compared only when every candidate has one known governing
// reading in the same unit. A remaining tie, or headroom that cannot be
// compared, is flagged (tie: true, needsHumanChoice: true).
function headroomOf(c) {
  const ps = c.quota?.pools ?? [];
  if (!ps.length) return null;
  if (ps.some(p => p.state !== "known" || p.remaining === null || p.unit === null)) return null;
  const units = [...new Set(ps.map(p => p.unit))];
  if (units.length !== 1) return null;
  return { unit: units[0], remaining: Math.min(...ps.map(p => p.remaining)) };
}
function rankCandidates(supported, deadlineKnown) {
  const notes = [];
  const groups = new Map();
  for (const c of supported) {
    const key = c.skillFit + "/" + c.preferredMatched;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const [af, ap] = a.split("/").map(Number), [bf, bp] = b.split("/").map(Number);
    return bf - af || bp - ap;
  });
  const ordered = [];
  let tie = false, tiedSeats = [];
  for (const k of keys) {
    const g = groups.get(k);
    if (g.length === 1) { ordered.push(g[0]); continue; }
    const hs = g.map(headroomOf);
    const comparable = hs.every(h => h !== null) && new Set(hs.map(h => h.unit)).size === 1;
    if (!comparable) {
      if (ordered.length === 0) { tie = true; tiedSeats = g.map(c => c.seat); notes.push("quota headroom of " + tiedSeats.join(", ") + " is not comparable (unknown or different units); needs human choice"); }
      ordered.push(...g);
      continue;
    }
    const sorted = g.map((c, i) => ({ c, h: hs[i].remaining })).sort((a, b) => b.h - a.h);
    notes.push("ranked by quota headroom (" + hs[0].unit + "): " + sorted.map(x => x.c.seat + "=" + x.h).join(", "));
    if (ordered.length === 0) {
      const top = sorted.filter(x => x.h === sorted[0].h);
      if (top.length > 1) { tie = true; tiedSeats = top.map(x => x.c.seat); notes.push("tie on skill fit and quota headroom between " + tiedSeats.join(", ") + "; needs human choice"); }
    }
    ordered.push(...sorted.map(x => x.c));
  }
  if (supported.length > 1) notes.push(deadlineKnown ? "deadline capability is task-level and identical for all candidates" : "deadline missing: deadline capability not comparable");
  return { ordered, tie, tiedSeats, notes };
}

// task.dependsOn: [taskId] (array of non-blank strings).
// Records: input.dependencies [{ taskId, state, version }] and/or
// input.dependencyStates { taskId: { state, version } }.
// v3 decision 2, fail closed: a dependency is accepted only if dependsOn is
// well formed and the id has exactly one trustworthy projection: every record
// carries an explicit version, all records agree on state and version, and the
// state is verified or closed. Malformed input, conflicts, missing versions or
// any other state block. Record order never matters.
function dependencyGate(task, input) {
  const base = { acceptedStates: [...DEPENDENCY_ACCEPTED_STATES] };
  if (task.dependsOn === undefined) return { ...base, items: [], unaccepted: [], problems: [], allAccepted: true };
  if (!Array.isArray(task.dependsOn)) {
    return { ...base, items: [], unaccepted: [], problems: ["dependsOn_not_an_array"], allAccepted: false };
  }
  const problems = [];
  const ids = [];
  task.dependsOn.forEach((v, i) => {
    if (typeof v !== "string" || v.trim().length === 0) problems.push("dependsOn[" + i + "]_not_a_non_blank_string");
    else if (!ids.includes(v)) ids.push(v);
  });
  const records = new Map();
  const add = (id, rec, origin) => {
    if (!records.has(id)) records.set(id, []);
    records.get(id).push({ ...rec, origin });
  };
  if (input.dependencyStates !== undefined) {
    if (!isObj(input.dependencyStates)) problems.push("dependencyStates_not_an_object");
    else for (const [k, v] of Object.entries(input.dependencyStates)) add(k, isObj(v) ? { state: v.state, version: v.version } : { state: v, version: undefined }, "dependencyStates");
  }
  if (input.dependencies !== undefined) {
    if (!Array.isArray(input.dependencies)) problems.push("dependencies_not_an_array");
    else input.dependencies.forEach((d, i) => {
      if (!isObj(d) || !isStr(d.taskId)) problems.push("dependencies[" + i + "]_malformed");
      else add(d.taskId, { state: d.state, version: d.version }, "dependencies");
    });
  }
  const items = ids.map(id => {
    const recs = records.get(id) ?? [];
    const reasons = [];
    if (!recs.length) reasons.push("no_record");
    const norm = recs.map(r => ({
      state: typeof r.state === "string" && TASK_STATES.includes(r.state) ? r.state : "unknown",
      version: (typeof r.version === "number" && Number.isFinite(r.version)) || isStr(r.version) ? String(r.version) : null,
    }));
    if (norm.some(r => r.version === null)) reasons.push("missing_explicit_version");
    const distinct = new Set(norm.map(r => r.state + "@" + r.version));
    if (distinct.size > 1) reasons.push("conflicting_records");
    if (norm.some(r => !DEPENDENCY_ACCEPTED_STATES.includes(r.state))) reasons.push("state_not_verified_or_closed");
    const states = [...new Set(norm.map(r => r.state))];
    return { taskId: id, state: states.length === 1 ? states[0] : (states.length ? "conflict" : "unknown"), recordCount: recs.length, accepted: reasons.length === 0, reasons };
  });
  const unaccepted = items.filter(d => !d.accepted).map(d => ({ taskId: d.taskId, state: d.state, reasons: d.reasons }));
  return { ...base, items, unaccepted, problems, allAccepted: problems.length === 0 && unaccepted.length === 0 };
}

function eligibility(candidate, task) {
  const reasons = [];
  if (!SUPERVISOR_SEATS.includes(candidate.seat)) reasons.push("seat_not_allowed_as_assignee");
  const skills = arr(candidate.skills);
  for (const s of arr(task.requiredSkills)) if (!skills.includes(s)) reasons.push("missing_skill:" + s);
  const tools = arr(candidate.tools);
  for (const s of arr(task.requiredTools)) if (!tools.includes(s)) reasons.push("missing_tool:" + s);
  if (arr(task.requiredAuthorizations).length && candidate.authorized !== true) reasons.push("missing_authorization");
  if (candidate.dataBoundaryOk === false) reasons.push("data_boundary_not_met");
  if (task.requiresIndependentReview === true && candidate.independent === false) reasons.push("independent_review_not_met");
  if (candidate.eligible === false) reasons.push("marked_ineligible");
  const fit = arr(task.requiredSkills).length
    ? arr(task.requiredSkills).filter(s => skills.includes(s)).length / task.requiredSkills.length
    : 1;
  const preferred = arr(task.preferredSkills).filter(s => skills.includes(s)).length;
  return { eligible: reasons.length === 0, reasons, skillFit: fit, preferredMatched: preferred };
}

// Quota support for a seat: every subscription/api pool the seat draws from.
// Dot pools are never used for supervisor dispatch. Unknown/stale/freshness
// unknown/exhausted never count as sufficient.
function quotaSupport(seat, pools, demands, task, now, reserve = null) {
  const drawn = pools.filter(p => p.billing !== "dot" && p.usedBy.some(u => u.seat === seat));
  // Subscription and API pools are separate (spec 6.2). If the seat draws from a
  // subscription pool, only subscription pools decide support; an API pool never
  // rescues or spoils it, so a shortage never falls back to paid API.
  const subs = drawn.filter(p => p.billing === "subscription");
  const own = subs.length ? subs : drawn;
  if (!own.length) return { status: "unknown", reasons: ["no_quota_pool_recorded"], pools: [] };
  const details = [];
  let status = "supported";
  const worse = (a, b) => (["supported", "insufficient", "not_comparable", "uncertain", "exhausted"].indexOf(b) > ["supported", "insufficient", "not_comparable", "uncertain", "exhausted"].indexOf(a) ? b : a);
  for (const p of own) {
    const g = p.governing;
    const d = { poolId: p.poolId, billing: p.billing, state: g.state, exhausted: g.exhausted, unit: g.unit, remaining: g.remaining, pendingDemands: [] };
    if (g.exhausted) { d.result = "exhausted"; }
    else if (!g.usable) { d.result = "uncertain"; d.reasons = g.reasons; }
    else if (reserve && reserve.unit === g.unit && g.remaining <= reserve.amount && !demands.some(x => x.taskId === task.taskId && (x.assignee === seat || x.poolId === p.poolId))) {
      d.result = "insufficient"; d.reserve = "at_or_below_reserve";
    }
    else {
      const mine = demands.filter(x => x.taskId === task.taskId && (x.assignee === seat || x.poolId === p.poolId));
      const pending = demands.filter(x => x.taskId !== task.taskId && (x.poolId === p.poolId || (x.poolId === undefined && p.usedBy.some(u => u.seat === x.assignee))));
      d.pendingDemands = pending.map(x => ({ taskId: x.taskId, unit: x.estimate?.unit ?? null, low: x.estimate?.low ?? null, high: x.estimate?.high ?? null }));
      const est = mine[0];
      if (!est) d.result = "supported_no_estimate";
      else if (est.estimate.unit !== g.unit || !g.comparable) d.result = "not_comparable";
      else if (g.remaining < est.estimate.low) d.result = "insufficient";
      else d.result = "supported";
      // Reserve (spec section 7: 保留量待定) is applied only if the caller supplied
      // it and its unit equals the reading unit. It never rewrites remaining.
      if (reserve && d.result !== "insufficient") {
        if (reserve.unit !== g.unit) { d.result = "not_comparable"; d.reserve = "reserve_unit_differs"; }
        else if (g.remaining <= reserve.amount) { d.result = "insufficient"; d.reserve = "at_or_below_reserve"; }
        else d.reserve = "kept";
      }
    }
    if (d.result === "exhausted") status = worse(status, "exhausted");
    else if (d.result === "uncertain") status = worse(status, "uncertain");
    else if (d.result === "not_comparable") status = worse(status, "not_comparable");
    else if (d.result === "insufficient") status = worse(status, "insufficient");
    details.push(d);
  }
  return { status, pools: details };
}

// v3 decision 1: wait only if reset is STRICTLY earlier than deadline - margin.
// marginMs must be an explicit supplied number; there is no default.
function resetOption(seat, pools, deadlineMs, now, marginMs, demands, task, reserve, problems) {
  const drawn = pools.filter(p => p.billing !== "dot" && p.usedBy.some(u => u.seat === seat));
  const subs = drawn.filter(p => p.billing === "subscription");
  // Same separation as quotaSupport: an API pool reset is not a reason to wait
  // when the seat has a subscription pool.
  let latest = null;
  for (const p of (subs.length ? subs : drawn)) {
    if (!p.windows.length) problems.push("pool " + p.poolId + " has no windows; reset unknown, needs verification");
    const seen = new Map();
    for (const w of p.windows) {
      const name = "pool " + p.poolId + " window " + w.windowId;
      const signature = JSON.stringify(w.readings);
      if (seen.has(w.windowId) && seen.get(w.windowId) !== signature) {
        problems.push(name + " has contradictory duplicate records; needs verification");
        continue;
      }
      seen.set(w.windowId, signature);
      // Check every window, not only the governing one: an exhausted window can
      // hide another window that is below demand or reserve.
      const single = { ...p, windows: [w], governing: govern([w]) };
      if (quotaSupport(seat, [single], demands, task, now, reserve).status === "supported") continue;
      const resetMs = parseTime(w.resetsAt);
      if (!w.source) { problems.push(name + " reset has no source; needs verification"); continue; }
      if (resetMs === null) { problems.push(name + " reset is missing, unknown or not comparable; needs verification"); continue; }
      if (w.resetKind === "none" || w.sourceDisagreement?.present || w.readings.some(r =>
        r.resetKind === "none" || (r.resetsAt !== null && parseTime(r.resetsAt) !== resetMs))) {
        problems.push(name + " has contradictory or not comparable reset/quota readings; needs verification");
        continue;
      }
      if (resetMs <= now) { problems.push(name + " reset at " + w.resetsAt + " is not in the future; a new reading is needed"); continue; }
      if (!(resetMs < deadlineMs - marginMs)) {
        problems.push(name + " sourced reset at " + w.resetsAt + " is not strictly earlier than the deadline minus the supplied deadlineMarginMs " + marginMs);
        continue;
      }
      if (!latest || resetMs > parseTime(latest.resetsAt)) {
        latest = { poolId: p.poolId, windowId: w.windowId, resetsAt: w.resetsAt, source: w.source.kind };
      }
    }
    const poolSupport = quotaSupport(seat, [p], demands, task, now, reserve).status;
    // A pool can be not comparable as a whole even when its windows look usable.
    if (p.windows.length && poolSupport !== "supported" && p.windows.every(w =>
      quotaSupport(seat, [{ ...p, windows: [w], governing: govern([w]) }], demands, task, now, reserve).status === "supported")) {
      problems.push("pool " + p.poolId + " is " + poolSupport + " and its blocking reset cannot be determined; needs verification");
    }
  }
  return problems.length ? null : latest;
}

function futureReset(seat, pools, now) {
  const drawn = pools.filter(p => p.billing !== "dot" && p.usedBy.some(u => u.seat === seat));
  const subs = drawn.filter(p => p.billing === "subscription");
  for (const p of (subs.length ? subs : drawn)) for (const w of p.windows) for (const r of w.readings) {
    const resetMs = parseTime(r.resetsAt);
    if (r.source && resetMs !== null && resetMs > now) return { resetsAt: r.resetsAt };
  }
  return null;
}

function purchaseDraft(input, task, reasons, alternatives) {
  const p = isObj(input.purchaseProposal) ? input.purchaseProposal : {};
  const pick = (v, f = isStr) => (f(v) ? v : null);
  const priceKnown = isStr(p.amount) && isStr(p.currency) && isStr(p.priceSource);
  return {
    schema: PURCHASE_REQUEST_SCHEMA,
    synthetic: true,
    draft: true,
    status: "awaiting_leo",
    requiresHumanApproval: true,
    addressedTo: "Leo",
    requestedBy: "dot",
    submitted: false,
    notified: false,
    approved: false,
    taskIds: [task.taskId].filter(isStr),
    reason: reasons.join("; "),
    proposal: {
      item: pick(p.item),
      amount: pick(p.amount),
      currency: pick(p.currency),
      tax: pick(p.tax) ?? "unknown",
      recurring: typeof p.recurring === "boolean" ? p.recurring : null,
      priceSource: pick(p.priceSource),
      priceObservedAt: pick(p.priceObservedAt),
    },
    priceNeedsLeoConfirmation: !priceKnown,
    alternatives,
    ifDeclined: pick(input.ifDeclined),
    decision: null,
    executed: false,
    purchaseAction: null,
  };
}

// input: {
//   task: { taskId, currentAssignee?, requiredSkills?, preferredSkills?, requiredTools?,
//           requiredAuthorizations?, requiresIndependentReview?, deadlineAt?, splittable? },
//   candidates: [{ seat, skills?, tools?, authorized?, dataBoundaryOk?, independent?, eligible? }],
//   quota: <ai-office.quota.v1 snapshot>,
//   demands?: [<ai-office.demand-estimate.v1>],
//   purchaseDecision?: { status: "declined" | "approved" | "expired" | "awaiting_leo" },
//   purchaseProposal?: {...as provided, never invented...},
//   ifDeclined?: string
// }
// Returns a recommendation with reasons. It never assigns, cancels, purchases or notifies.
export function recommendDispatch(input, options = {}) {
  const op = "recommendDispatch";
  if (!isQuotaModelEnabled(options)) return disabledResult(op);
  const t = resolveNow(options, op);
  if (t.error) return t.error;
  const errors = [];
  if (!isObj(input)) errors.push("input must be an object");
  const task = isObj(input?.task) ? input.task : null;
  if (!task || !isStr(task.taskId)) errors.push("task.taskId is required");
  if (!Array.isArray(input?.candidates)) errors.push("candidates must be an array");
  if (task && typeof task.deadlineAt === "number") errors.push("task.deadlineAt is a number; times must be an " + TIME_FORMAT);
  errors.push(...validateSnapshot(input?.quota).map(e => "quota: " + e));
  for (const [i, d] of arr(input?.demands).entries()) errors.push(...validateDemand(d).map(e => "demands[" + i + "]: " + e));
  if (errors.length) return invalid(op, errors);

  const thresholds = readThresholds(options);
  const pools = input.quota.pools.map(p => evaluatePool(p, t.now, thresholds.staleTtlMs.value));
  const demands = arr(input.demands);
  const deadlineMs = parseTime(task.deadlineAt);
  const deadlineKnown = deadlineMs !== null;
  const marginMs = thresholds.deadlineMarginMs.status === "supplied" ? thresholds.deadlineMarginMs.value : null;
  // Thresholds that must be supplied before assign/wait can pass (decision 3).
  const blockingThresholds = ["reserve", "deadlineMarginMs"].filter(k => thresholds[k].status !== "supplied");
  if (thresholds.staleTtlMs.status === "invalid") blockingThresholds.push("staleTtlMs");
  const reserve = thresholds.reserve.status === "supplied" ? thresholds.reserve.value : null;
  const deps = dependencyGate(task, input);
  const current = isStr(task.currentAssignee) ? task.currentAssignee : null;
  const decision = isObj(input.purchaseDecision) ? input.purchaseDecision.status ?? null : null;
  const purchaseDeclined = decision === "declined" || decision === "expired";

  const evaluated = input.candidates.filter(isObj).map(c => {
    const e = eligibility(c, task);
    const q = e.eligible ? quotaSupport(c.seat, pools, demands, task, t.now, reserve) : null;
    return { seat: c.seat ?? null, ...e, quota: q };
  });
  const reasons = [];
  const excluded = evaluated.filter(c => !c.eligible).map(c => ({ seat: c.seat, reasons: c.reasons }));
  for (const x of excluded) reasons.push("excluded " + x.seat + ": " + x.reasons.join(", ") + " (quota never compensates for eligibility)");

  const eligible = evaluated.filter(c => c.eligible);
  // Ranking (spec section 7 step 3): skill fit first, then quota support.
  const rank = c => (c.quota.status === "supported" ? 0 : 1);
  const supported = eligible.filter(c => c.quota.status === "supported");
  const ranking = rankCandidates(supported, deadlineKnown);

  const base = {
    enabled: true, status: "ok", taskId: task.taskId, evaluatedAt: t.nowIso,
    thresholds,
    deadline: { status: deadlineKnown ? "known" : "missing", deadlineAt: deadlineKnown ? task.deadlineAt : null },
    dependencies: deps,
    candidates: evaluated, excluded, executed: false, assignmentChanged: false,
    purchaseAction: null, paidApiFallback: false, purchaseDraft: null, sideEffects: false,
  };
  const done = (action, seat, extra = {}) => deepFreeze({ ...base, action, seat: seat ?? null, reasons, ...extra });

  for (const k of thresholds.missing) reasons.push("threshold " + k + " is " + thresholds[k].status + " (undecided in spec; not defaulted)");
  if (!deadlineKnown) reasons.push("deadline is missing or unknown; no deadline is assumed");

  // Dependencies (spec 4.3): every dependency must be verified or closed before
  // work starts. Unknown or unrecognised states count as not accepted.
  if (!deps.allAccepted) {
    reasons.push("dependencies not accepted" + (deps.unaccepted.length ? ": " + deps.unaccepted.map(d => d.taskId + " (" + d.state + "; " + d.reasons.join(", ") + ")").join(", ") : "") + (deps.problems.length ? "; malformed dependency input: " + deps.problems.join(", ") : "") + "; needs verification; assign/reassign/split are not recommended until each dependency has one trustworthy, explicitly versioned verified or closed projection");
    return done("wait_on_dependency", null, { needsVerification: true, blockedByDependencies: deps.unaccepted.map(d => d.taskId), dependencyProblems: deps.problems });
  }

  const cur = current ? evaluated.find(c => c.seat === current) : null;
  if (cur && cur.eligible) reasons.push("current assignee " + current + " quota status: " + cur.quota.status + " (stale/unknown/exhausted is never treated as sufficient)");
  if (cur && !cur.eligible) reasons.push("current assignee " + current + " is not eligible");

  const supportedNow = ranking.ordered;
  const currentSupported = Boolean(cur && cur.eligible && cur.quota.status === "supported");
  const wantsAssignment = currentSupported || supportedNow.some(c => c.seat !== current);
  if (wantsAssignment) {
    // Decision 1/3: missing deadline or missing/invalid required thresholds
    // never pass silently.
    const blockers = [];
    if (!deadlineKnown) blockers.push("deadline missing or unknown");
    for (const k of blockingThresholds) blockers.push("threshold " + k + " is " + thresholds[k].status);
    if (blockers.length) {
      reasons.push("needs review before assign: " + blockers.join("; ") + "; nothing is assumed");
      return done("needs_review", null, { needsReview: true });
    }
    if (deadlineMs <= t.now) {
      reasons.push("needs review: deadline " + task.deadlineAt + " has passed");
      return done("needs_review", null, { needsReview: true });
    }
    if (marginMs > 0 && deadlineMs - marginMs <= t.now) {
      reasons.push("needs review: supplied deadlineMarginMs " + marginMs + " leaves no time before the deadline");
      return done("needs_review", null, { needsReview: true });
    }
    for (const n of ranking.notes) reasons.push(n);
    if (ranking.tie) {
      reasons.push("tie between " + ranking.tiedSeats.join(", ") + ": needs human choice (not resolved by input order)");
      return done("needs_review", null, { tie: true, needsHumanChoice: true, tiedSeats: ranking.tiedSeats });
    }
    if (currentSupported) {
      reasons.push("current assignee " + current + " is eligible and has a usable reading");
      return done("assign", current, { tie: false });
    }
    const alt = supportedNow.find(c => c.seat !== current);
    if (current === null) {
      reasons.push("assign " + alt.seat + ": eligible, skillFit " + alt.skillFit + ", usable quota reading supports the work");
      return done("assign", alt.seat, { tie: false, proposal: { requiresAcknowledgement: "task.acknowledged" } });
    }
    reasons.push("reassign to " + alt.seat + ": eligible, skillFit " + alt.skillFit + ", usable quota reading supports the work");
    return done("reassign", alt.seat, { tie: false, proposal: { supersedes: task.taskId, requiresAcknowledgement: "task.acknowledged" } });
  }
  reasons.push("reassign not possible: no other eligible supervisor seat has a usable reading that supports the work");

  // Small, stoppable segment is allowed when quota stays unknown (spec section 7).
  const uncertainCurrent = cur && cur.eligible && ["uncertain", "not_comparable"].includes(cur.quota.status);

  // 2. Wait: sourced future reset that still meets the deadline (spec section 7).
  //    A missing deadline cannot show that the reset "仍可趕上期限", so wait is
  //    not recommended and the reason says the deadline is unknown.
  const waitSeat = cur && cur.eligible ? current : eligible[0]?.seat ?? null;
  const waitThresholdBlocked = blockingThresholds.length > 0;
  const canEvaluateWait = Boolean(waitSeat && deadlineKnown && marginMs !== null && !waitThresholdBlocked);
  const waitProblems = [];
  const reset = canEvaluateWait ? resetOption(waitSeat, pools, deadlineMs, t.now, marginMs, demands, task, reserve, waitProblems) : null;
  const lateReset = waitSeat && deadlineKnown && !reset ? futureReset(waitSeat, pools, t.now) : null;
  if (reset) {
    reasons.push("wait for " + waitSeat + ": sourced reset at " + reset.resetsAt + " (" + reset.source + ") is strictly earlier than the deadline " + task.deadlineAt + " minus the supplied deadlineMarginMs " + marginMs + "; latest necessary reset of all blocking windows; recheck quota at that time, as a reset does not refill quota");
    return done("wait", waitSeat, { waitUntil: reset.resetsAt, recheckAt: reset.resetsAt });
  }
  if (!deadlineKnown) reasons.push("wait not evaluated: deadline is missing or unknown, so it cannot be shown that a reset still meets the deadline");
  else if (!canEvaluateWait) reasons.push("wait not evaluated: required threshold missing or invalid (" + blockingThresholds.join(", ") + "); margin is not assumed to be 0");
  else if (waitProblems.length) reasons.push("wait not possible: " + waitProblems.join("; ") + "; falling through to split/escalate");
  else if (lateReset) reasons.push("wait not possible: sourced reset at " + lateReset.resetsAt + " is not strictly earlier than the deadline minus the supplied deadlineMarginMs " + marginMs + "; falling through to split/escalate");
  else reasons.push("wait not possible: no sourced future reset that meets the deadline");

  // 3. Split: only when the task says it can be split into separately verifiable parts.
  const splitSeat = cur && cur.eligible ? current : eligible[0]?.seat ?? null;
  if (task.splittable === true && splitSeat) {
    reasons.push("split: task is splittable into separately verifiable supervisor-seat parts" + (uncertainCurrent ? "; quota is stale/unknown, so only a small segment with an explicit stop point" : ""));
    return done("split", splitSeat, { segmentRequiresStopPoint: Boolean(uncertainCurrent) });
  }
  reasons.push("split not possible: task is not marked splittable or no eligible seat remains");

  // Declined/expired purchase: never re-escalate into a purchase; hold for review.
  if (purchaseDeclined) {
    reasons.push("purchase decision is " + decision + ": no purchase, billing or paid API fallback; Leo/Dot review needed");
    return done("review", null, { purchaseDeclined: true });
  }
  if (decision === "approved") reasons.push("purchase decision approved is recorded only; it triggers no payment and needs a new quota reading before dispatch");

  // 4. Escalate: draft for Leo only.
  reasons.push("escalate: reassign, wait and split are not feasible; only Dot may submit a purchase request to Leo");
  const alternatives = [
    { kind: "reassign", result: "no other eligible supervisor seat has a usable supporting reading" },
    { kind: "wait", result: reset ? "deferred" : "no sourced future reset within the deadline" },
    { kind: "split", result: task.splittable === true ? "no eligible seat" : "task not marked splittable" },
  ];
  return done("escalate", null, { purchaseDraft: purchaseDraft(input, task, reasons, alternatives) });
}
