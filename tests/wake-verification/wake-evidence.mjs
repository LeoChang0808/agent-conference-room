// Read-only judge of one wake run. It takes an evidence record (what the Office
// database, the transport and Dot's own run history show) and decides, for one
// durable delivery, whether Dot was woken causally by that delivery, reached it
// only by polling, or neither. It reads nothing and writes nothing.
//
// Evidence ("ai-office.wake-evidence.v1"):
//   setup:  { wake: "none" | "simulated" | "<supported mechanism>", dotGrantActive, triggerRegistered }
//   events: time-ordered entries, each { t (ms), kind, ... }:
//     commit     { deliveryId, seq }                       durable inbox position committed for Dot
//     transport  { deliveryId, ack }                       a hint or bridge send; ack is the transport's answer
//     trigger    { triggerId, deliveryId | null, source }  what reached Dot; source "event" | "schedule" | "manual"
//     turn-start { turnId, triggerId | null, cause, idle } cause "event" | "schedule" | "manual"; idle = no turn was running
//     pull       { turnId, started: [seq], ready: [seq] }  Dot's own recovery and gate results in that turn
//     turn-end   { turnId }
//   final:  { receipts: { seq: n }, starts: { seq: n }, readies: { seq: n } }  read from the database after the run
//
// Verdicts: "causal-wake" (the only pass), "poll-fallback", "transport-only",
// "not-reached", "blocked" (setup), "rejected" (the evidence contradicts itself
// or shows a second or premature effect). Transport acknowledgement never counts.

export const SCHEMA = "ai-office.wake-evidence.v1";
const KINDS = new Set(["commit", "transport", "trigger", "turn-start", "pull", "turn-end"]);
const CAUSES = new Set(["event", "schedule", "manual"]);

function shape(evidence) {
  const problems = [];
  if (evidence?.schema !== SCHEMA) problems.push("E_SCHEMA");
  if (!Array.isArray(evidence?.events)) problems.push("E_EVENTS");
  let last = -Infinity;
  for (const entry of evidence?.events ?? []) {
    if (!KINDS.has(entry?.kind) || !Number.isFinite(entry?.t)) { problems.push("E_ENTRY"); continue; }
    if (entry.t < last) problems.push("E_ORDER");
    last = entry.t;
    if (entry.kind === "turn-start" && !CAUSES.has(entry.cause)) problems.push("E_CAUSE");
    if (entry.kind === "trigger" && !CAUSES.has(entry.source)) problems.push("E_SOURCE");
  }
  return problems;
}

/** Judges the delivery `deliveryId`. Returns { verdict, code?, notes[], counts }. */
export function judgeWake(evidence, deliveryId) {
  const notes = [];
  const problems = shape(evidence);
  if (problems.length) return { verdict: "rejected", code: problems[0], notes: [...new Set(problems)], counts: {} };
  const setup = evidence.setup ?? {};
  const events = evidence.events;
  const commits = events.filter(e => e.kind === "commit");
  const commit = commits.filter(e => e.deliveryId === deliveryId);
  const known = new Map(commits.map(e => [e.deliveryId, e]));
  const bySeq = new Map(commits.map(e => [e.seq, e]));
  const turns = new Map();
  for (const e of events) {
    if (e.kind === "turn-start") {
      if (turns.has(e.turnId)) return { verdict: "rejected", code: "E_TURN_REUSED", notes, counts: {} };
      turns.set(e.turnId, { start: e, pulls: [], end: null });
    } else if (e.kind === "pull" || e.kind === "turn-end") {
      const turn = turns.get(e.turnId);
      if (!turn || e.t < turn.start.t || turn.end) return { verdict: "rejected", code: "E_TURN_ORPHAN", notes, counts: {} };
      if (e.kind === "pull") turn.pulls.push(e); else turn.end = e;
    }
  }
  const counts = {
    commits: commit.length,
    transports: events.filter(e => e.kind === "transport" && e.deliveryId === deliveryId).length,
    acks: events.filter(e => e.kind === "transport" && e.deliveryId === deliveryId && e.ack === true).length,
    triggers: events.filter(e => e.kind === "trigger" && e.deliveryId === deliveryId).length,
  };

  // Every durable effect must follow its own commit, and happen once.
  const startedIn = new Map();
  for (const [turnId, turn] of turns) {
    for (const pull of turn.pulls) {
      for (const seq of pull.started) {
        const origin = bySeq.get(seq);
        if (!origin) return { verdict: "rejected", code: "E_UNMATCHED_EFFECT", notes: [`turn ${turnId} started unknown seq ${seq}`], counts };
        if (turn.start.t < origin.t) return { verdict: "rejected", code: "E_PREMATURE_ACCEPT", notes: [`turn ${turnId} began before seq ${seq} committed`], counts };
        if (startedIn.has(seq)) return { verdict: "rejected", code: "E_DUPLICATE_EFFECT", notes: [`seq ${seq} started twice`], counts };
        startedIn.set(seq, turnId);
      }
    }
  }
  for (const [field, code] of [["receipts", "E_DUPLICATE_EFFECT"], ["starts", "E_DUPLICATE_EFFECT"], ["readies", "E_DUPLICATE_EFFECT"]]) {
    for (const [seq, n] of Object.entries(evidence.final?.[field] ?? {})) {
      if (n > 1) return { verdict: "rejected", code, notes: [`${field} for seq ${seq}: ${n}`], counts };
    }
  }
  for (const [seq, turnId] of startedIn) {
    if ((evidence.final?.starts?.[seq] ?? 0) !== 1) {
      return { verdict: "rejected", code: "E_FINAL_MISMATCH", notes: [`turn ${turnId} started seq ${seq} but the database shows ${evidence.final?.starts?.[seq] ?? 0}`], counts };
    }
  }

  // Signals that name nothing committed (or arrive before their commit) never count.
  for (const e of events) {
    if (e.kind === "trigger" && e.deliveryId !== null) {
      const origin = known.get(e.deliveryId);
      if (!origin) notes.push(`unmatched trigger ${e.triggerId}`);
      else if (e.t < origin.t) notes.push(`premature trigger ${e.triggerId}`);
    }
    if (e.kind === "transport") {
      const origin = known.get(e.deliveryId);
      if (!origin) notes.push(`unmatched transport for ${e.deliveryId}`);
      else if (e.t < origin.t) return { verdict: "rejected", code: "E_PREMATURE_TRANSPORT", notes: [`transport for ${e.deliveryId} before its commit`], counts };
    }
  }

  if (setup.dotGrantActive !== true) return { verdict: "blocked", code: "E_SETUP_GRANT", notes, counts };
  if (commit.length !== 1) return { verdict: commit.length ? "rejected" : "not-reached", code: commit.length ? "E_COMMIT_REPEATED" : "E_NO_COMMIT", notes, counts };
  const { seq } = commit[0];
  const turnId = startedIn.get(seq);
  const accepted = turnId === undefined ? null : turns.get(turnId);
  const wakeSupported = typeof setup.wake === "string" && setup.wake !== "none" && setup.triggerRegistered === true;

  if (!accepted) {
    if (counts.acks) return { verdict: "transport-only", code: "E_ACK_IS_NOT_ACCEPTANCE", notes, counts };
    return { verdict: wakeSupported ? "not-reached" : "blocked", code: wakeSupported ? "E_NOT_ACCEPTED" : "E_NO_SUPPORTED_WAKE", notes, counts };
  }
  const start = accepted.start;
  if (start.cause !== "event") {
    notes.push(`seq ${seq} was first accepted in a ${start.cause} turn`);
    return { verdict: "poll-fallback", code: wakeSupported ? "E_NOT_CAUSAL" : "E_NO_SUPPORTED_WAKE", notes, counts };
  }
  if (!wakeSupported) return { verdict: "blocked", code: "E_NO_SUPPORTED_WAKE", notes, counts };
  const trigger = events.find(e => e.kind === "trigger" && e.triggerId === start.triggerId);
  if (!trigger || trigger.source !== "event" || trigger.deliveryId !== deliveryId || trigger.t < commit[0].t || start.t < trigger.t) {
    notes.push(`turn ${turnId} is not tied to a post-commit trigger for ${deliveryId}`);
    return { verdict: "rejected", code: "E_UNMATCHED_TRIGGER", notes, counts };
  }
  // Idle means: Dot said so, and no other turn overlapped this turn's start.
  const overlapping = [...turns.values()].some(other => other !== accepted && other.start.t <= start.t &&
    (other.end === null || other.end.t > start.t));
  if (start.idle !== true || overlapping) {
    notes.push(`turn ${turnId} started while Dot was busy`);
    return { verdict: "poll-fallback", code: "E_NOT_IDLE", notes, counts };
  }
  // A schedule or manual turn between commit and this turn that could have pulled makes causality unprovable.
  const rival = [...turns.values()].find(other => other !== accepted && other.start.cause !== "event" &&
    other.start.t >= commit[0].t && other.start.t <= start.t);
  if (rival) {
    notes.push(`a ${rival.start.cause} turn ${rival.start.turnId} ran between commit and wake`);
    return { verdict: "poll-fallback", code: "E_POLL_IN_WINDOW", notes, counts };
  }
  return { verdict: "causal-wake", notes, counts: { ...counts, turn: turnId, trigger: trigger.triggerId } };
}
