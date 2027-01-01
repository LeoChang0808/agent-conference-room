// Read-only judge of one wake run. It takes an evidence record (what the Office
// database, the transport and Dot's own run history show) and decides, for one
// durable delivery, whether Dot was woken causally by that delivery, reached it
// only by polling, or neither. It reads nothing and writes nothing, and it cannot
// check where the evidence came from: that stays an independent review.
//
// Evidence ("ai-office.wake-evidence.v1"), validated strictly (no missing or extra fields):
//   room:   { officeId, roomId }                           the Test room; deliveryIds must be this room's
//   setup:  { wake, dotGrantActive, triggerRegistered }    wake: "none", "simulated" (harness only) or a mechanism name
//   events: time-ordered entries, each { t (ms), kind, ... }:
//     commit     { deliveryId, seq }                       durable inbox position committed for Dot
//     transport  { deliveryId, ack }                       a hint or bridge send; ack is the transport's answer
//     trigger    { triggerId, deliveryId | null, source }  what reached Dot; source "event" | "schedule" | "manual"
//     turn-start { turnId, triggerId | null, cause, idle } cause "event" | "schedule" | "manual"; idle = no turn was running
//     pull       { turnId, started: [seq], ready: [seq] }  Dot's own recovery and gate results in that turn (one per turn)
//     turn-end   { turnId }                                one per turn
//   final:  { receipts: { seq: n }, starts: { seq: n }, readies: { seq: n } }  read from the database after the run
//
// Verdicts: "causal-wake" (the only real pass), "synthetic-causal-wake" (the same
// shape from the local harness; never a real pass), "poll-fallback",
// "transport-only", "not-reached", "blocked" (setup or no supported mechanism),
// "rejected" (malformed, incomplete, duplicated or contradictory evidence).
// Transport acknowledgement never counts.
//
// No real mechanism is supported yet (see ACCEPTANCE-CHECKLIST.md): any wake
// name other than "none" and "simulated" is blocked unless the caller passes it
// in `mechanisms`, and the CLI passes none. Adding one is a reviewed code change
// made only after the mechanism is verified and approved.

export const SCHEMA = "ai-office.wake-evidence.v1";
export const REAL_MECHANISMS = Object.freeze([]);
const CAUSES = ["event", "schedule", "manual"];
const ID = /^[A-Za-z0-9:._-]{1,200}$/;
const ROOM = { officeId: /^office-[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/, roomId: /^room-[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/ };

const isSeq = value => Number.isSafeInteger(value) && value >= 1;
const isId = value => typeof value === "string" && ID.test(value);
const exactKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const seqList = value => Array.isArray(value) && value.length <= 1000 && value.every(isSeq) && new Set(value).size === value.length;
const FIELDS = {
  commit: [["deliveryId", isId], ["seq", isSeq]],
  transport: [["deliveryId", isId], ["ack", v => typeof v === "boolean"]],
  trigger: [["triggerId", isId], ["deliveryId", v => v === null || isId(v)], ["source", v => CAUSES.includes(v)]],
  "turn-start": [["turnId", isId], ["triggerId", v => v === null || isId(v)], ["cause", v => CAUSES.includes(v)],
    ["idle", v => typeof v === "boolean"]],
  pull: [["turnId", isId], ["started", seqList], ["ready", seqList]],
  "turn-end": [["turnId", isId]],
};
const counts = value => exactKeys(value, Object.keys(value ?? {})) &&
  Object.entries(value).every(([seq, n]) => /^[1-9][0-9]{0,15}$/.test(seq) && Number.isSafeInteger(n) && n >= 0);

/** Strict shape check; returns the first problem code or null. */
function shapeProblem(evidence) {
  if (!exactKeys(evidence, ["schema", "room", "setup", "events", "final"]) || evidence.schema !== SCHEMA) return "E_SCHEMA";
  if (!exactKeys(evidence.room, ["officeId", "roomId"]) || !ROOM.officeId.test(evidence.room.officeId) ||
    !ROOM.roomId.test(evidence.room.roomId)) return "E_ROOM";
  const setup = evidence.setup;
  if (!exactKeys(setup, ["wake", "dotGrantActive", "triggerRegistered"]) || !isId(setup.wake) ||
    typeof setup.dotGrantActive !== "boolean" || typeof setup.triggerRegistered !== "boolean") return "E_SETUP";
  if (!exactKeys(evidence.final, ["receipts", "starts", "readies"]) || !counts(evidence.final.receipts) ||
    !counts(evidence.final.starts) || !counts(evidence.final.readies)) return "E_FINAL";
  if (!Array.isArray(evidence.events) || evidence.events.length > 10000) return "E_EVENTS";
  let last = -Infinity;
  for (const entry of evidence.events) {
    const fields = FIELDS[entry?.kind];
    if (!fields || !exactKeys(entry, ["t", "kind", ...fields.map(([name]) => name)]) || !Number.isFinite(entry.t) ||
      !fields.every(([name, valid]) => valid(entry[name]))) return "E_ENTRY";
    if (entry.t < last) return "E_ORDER";
    last = entry.t;
  }
  return null;
}

const reject = (code, notes = [], tally = {}) => ({ verdict: "rejected", code, notes, counts: tally });

/** Judges the delivery `deliveryId`. Returns { verdict, code?, notes[], counts }. */
export function judgeWake(evidence, deliveryId, { mechanisms = REAL_MECHANISMS } = {}) {
  const problem = shapeProblem(evidence);
  if (problem) return reject(problem);
  if (!isId(deliveryId)) return reject("E_DELIVERY_ID");
  const { room, setup, events, final } = evidence;
  const deliveryIdOf = seq => `syn-delivery:${room.officeId}:${room.roomId}:dot:${seq}`;
  const notes = [];

  // Commits: each one names its own room and seq, once.
  const commits = events.filter(e => e.kind === "commit");
  for (const c of commits) if (c.deliveryId !== deliveryIdOf(c.seq)) return reject("E_COMMIT_MISMATCH", [`commit ${c.deliveryId}`]);
  if (new Set(commits.map(c => c.seq)).size !== commits.length) return reject("E_COMMIT_REPEATED");
  const bySeq = new Map(commits.map(c => [c.seq, c]));
  const byId = new Map(commits.map(c => [c.deliveryId, c]));

  // Triggers: unique ids.
  const triggers = events.filter(e => e.kind === "trigger");
  if (new Set(triggers.map(e => e.triggerId)).size !== triggers.length) return reject("E_TRIGGER_REPEATED");
  const triggerById = new Map(triggers.map(e => [e.triggerId, e]));

  // Turns: unique ids, exactly one pull and one end each, in order; an event turn names an existing event trigger.
  const turns = new Map();
  for (const e of events) {
    if (e.kind === "turn-start") {
      if (turns.has(e.turnId)) return reject("E_TURN_REUSED");
      if (e.cause === "event" && e.triggerId === null) return reject("E_TURN_CAUSE", [`event turn ${e.turnId} names no trigger`]);
      if (e.triggerId !== null) {
        const trigger = triggerById.get(e.triggerId);
        if (!trigger || trigger.t > e.t || trigger.source !== e.cause) return reject("E_TURN_CAUSE", [`turn ${e.turnId}`]);
      }
      turns.set(e.turnId, { start: e, pull: null, end: null });
    } else if (e.kind === "pull" || e.kind === "turn-end") {
      const turn = turns.get(e.turnId);
      if (!turn || turn.end) return reject("E_TURN_ORPHAN", [`${e.kind} for ${e.turnId}`]);
      if (e.kind === "pull") {
        if (turn.pull) return reject("E_DUPLICATE_OBSERVATION", [`second pull in ${e.turnId}`]);
        turn.pull = e;
      } else {
        if (!turn.pull) return reject("E_INCOMPLETE_TURN", [`turn ${e.turnId} ended without a pull`]);
        turn.end = e;
      }
    }
  }
  for (const [turnId, turn] of turns) if (!turn.pull || !turn.end) return reject("E_INCOMPLETE_TURN", [`turn ${turnId}`]);
  const usedTriggers = [...turns.values()].map(turn => turn.start.triggerId).filter(Boolean);
  if (new Set(usedTriggers).size !== usedTriggers.length) return reject("E_TRIGGER_REPEATED", ["one trigger started two turns"]);

  const tally = {
    commits: byId.has(deliveryId) ? 1 : 0,
    transports: events.filter(e => e.kind === "transport" && e.deliveryId === deliveryId).length,
    acks: events.filter(e => e.kind === "transport" && e.deliveryId === deliveryId && e.ack === true).length,
    triggers: triggers.filter(e => e.deliveryId === deliveryId).length,
  };

  // Durable effects: after their commit, once each, in one turn, and matching the database exactly.
  const startedIn = new Map(), readyIn = new Map();
  for (const [turnId, turn] of turns) {
    for (const [list, seen, label] of [[turn.pull.started, startedIn, "started"], [turn.pull.ready, readyIn, "ready"]]) {
      for (const seq of list) {
        const origin = bySeq.get(seq);
        if (!origin) return reject("E_UNMATCHED_EFFECT", [`turn ${turnId} ${label} unknown seq ${seq}`], tally);
        if (turn.start.t < origin.t) return reject("E_PREMATURE_ACCEPT", [`turn ${turnId} began before seq ${seq} committed`], tally);
        if (seen.has(seq)) return reject("E_DUPLICATE_EFFECT", [`seq ${seq} ${label} twice`], tally);
        seen.set(seq, turnId);
      }
    }
  }
  for (const [seq, turnId] of readyIn) {
    if (startedIn.get(seq) !== turnId) return reject("E_READY_MISMATCH", [`seq ${seq} ready outside the turn that started it`], tally);
  }
  for (const field of ["receipts", "starts", "readies"]) {
    for (const [seq, n] of Object.entries(final[field])) {
      if (n > 1) return reject("E_DUPLICATE_EFFECT", [`${field} for seq ${seq}: ${n}`], tally);
      if (n === 1 && !bySeq.has(Number(seq))) return reject("E_UNMATCHED_EFFECT", [`${field} for uncommitted seq ${seq}`], tally);
    }
  }
  for (const seq of bySeq.keys()) {
    const observed = [final.receipts[seq] ?? 0, final.starts[seq] ?? 0, final.readies[seq] ?? 0];
    const inTurns = [startedIn.has(seq) ? 1 : 0, startedIn.has(seq) ? 1 : 0, readyIn.has(seq) ? 1 : 0];
    if (observed.join() !== inTurns.join()) {
      return reject("E_FINAL_MISMATCH", [`seq ${seq}: database receipt/start/ready ${observed.join("/")}, turns ${inTurns.join("/")}`], tally);
    }
  }

  // Signals that name nothing committed (or arrive before their commit) never count.
  for (const e of events) {
    if ((e.kind === "trigger" && e.deliveryId !== null) || e.kind === "transport") {
      const origin = byId.get(e.deliveryId);
      if (!origin) notes.push(`unmatched ${e.kind} ${e.kind === "trigger" ? e.triggerId : e.deliveryId}`);
      else if (e.t < origin.t) {
        if (e.kind === "transport") return reject("E_PREMATURE_TRANSPORT", [`transport for ${e.deliveryId} before its commit`], tally);
        notes.push(`premature trigger ${e.triggerId}`);
      }
    }
  }

  if (!setup.dotGrantActive) return { verdict: "blocked", code: "E_SETUP_GRANT", notes, counts: tally };
  const synthetic = setup.wake === "simulated";
  const real = setup.wake !== "none" && !synthetic;
  if (real && !mechanisms.includes(setup.wake)) {
    return { verdict: "blocked", code: "E_UNSUPPORTED_WAKE", notes: [...notes, `mechanism ${setup.wake} is not supported`], counts: tally };
  }
  const wakeConfigured = (synthetic || real) && setup.triggerRegistered;
  const commit = byId.get(deliveryId);
  if (!commit) return { verdict: "not-reached", code: "E_NO_COMMIT", notes, counts: tally };
  const turnId = startedIn.get(commit.seq);
  const accepted = turnId === undefined ? null : turns.get(turnId);

  if (!accepted) {
    if (tally.acks) return { verdict: "transport-only", code: "E_ACK_IS_NOT_ACCEPTANCE", notes, counts: tally };
    return { verdict: wakeConfigured ? "not-reached" : "blocked", code: wakeConfigured ? "E_NOT_ACCEPTED" : "E_NO_SUPPORTED_WAKE",
      notes, counts: tally };
  }
  if (!readyIn.has(commit.seq)) return reject("E_READY_MISSING", [`seq ${commit.seq} started but not ready`], tally);
  const start = accepted.start;
  if (start.cause !== "event") {
    notes.push(`seq ${commit.seq} was first accepted in a ${start.cause} turn`);
    return { verdict: "poll-fallback", code: wakeConfigured ? "E_NOT_CAUSAL" : "E_NO_SUPPORTED_WAKE", notes, counts: tally };
  }
  if (!wakeConfigured) return { verdict: "blocked", code: "E_NO_SUPPORTED_WAKE", notes, counts: tally };
  const trigger = triggerById.get(start.triggerId);
  if (trigger.source !== "event" || trigger.deliveryId !== deliveryId || trigger.t < commit.t) {
    notes.push(`turn ${turnId} is not tied to a post-commit trigger for ${deliveryId}`);
    return reject("E_UNMATCHED_TRIGGER", notes, tally);
  }
  const overlapping = [...turns.values()].some(other => other !== accepted && other.start.t <= start.t && other.end.t > start.t);
  if (start.idle !== true || overlapping) {
    notes.push(`turn ${turnId} started while Dot was busy`);
    return { verdict: "poll-fallback", code: "E_NOT_IDLE", notes, counts: tally };
  }
  const rival = [...turns.values()].find(other => other !== accepted && other.start.cause !== "event" &&
    other.start.t >= commit.t && other.start.t <= start.t);
  if (rival) {
    notes.push(`a ${rival.start.cause} turn ${rival.start.turnId} ran between commit and wake`);
    return { verdict: "poll-fallback", code: "E_POLL_IN_WINDOW", notes, counts: tally };
  }
  return { verdict: synthetic ? "synthetic-causal-wake" : "causal-wake", notes,
    counts: { ...tally, turn: turnId, trigger: trigger.triggerId } };
}
