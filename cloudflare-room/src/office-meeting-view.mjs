// Task B2 (N7), default off and not mounted anywhere: the owner's read-only presentation of one meeting thread's status
// (office-meeting-status.mjs) and of the tasks linked to its workstreams. It shows only what is committed:
//   - the phase, and in a round which seats have submitted and which have not (never "online", "typing" or presence);
//   - the core's authority label for this read: current, stale or unbound. Stale and unbound threads are history only
//     and can't lead to new work (docs/n7-meeting-authority.md); the label is shown, never acted on;
//   - Dot's decision as the chair's decision, never as a consensus, with the cited evidence and every seat's open
//     disagreements;
//   - each workstream with owner, independent verifier, and for Dot either Codex delegation or Dot's own work/coordination
//     (docs/n7-dot-workstreams.md);
//   - for a workstream linked to a task, that task's own state and last event from the board, and the verifier's check
//     kept apart from the task's state (a closed task is not a passed check, and a check by anyone else is named so).
// The discussion's text is never shown (design open question 5). Anything outside the exact shape shows as unknown.
// Text is set with textContent only.
//
// Labels follow the Office page's i18n (portable-office-preview/preview.js): the same locales ("zh-TW", "en"), the
// same {name} placeholders, and the same wording for the keys it shares (the phase names, "unknown"). Task states use
// the owner page's own wording (account-ui.mjs).

import { checkOwnerMeetingStatus, MEETING_ROUNDS, MEETING_SEATS } from "./office-meeting-status.mjs";

export const MEETING_VIEW_LOCALES = Object.freeze(["zh-TW", "en"]);
export const SEAT_NAMES = Object.freeze({ dot: "Dot", claude: "Claude Duet", grok: "Grok Bot" });
const TASK_STATES = ["assigned", "acknowledged", "in_progress", "blocked", "reported", "verified", "needs_work", "closed", "cancelled"];

// Keys shared with the Office page keep its exact wording; the test compares them with preview.js.
export const MEETING_VIEW_CATALOG = Object.freeze({
  "zh-TW": Object.freeze({
    "phase.proposal": "獨立提案", "phase.review": "交叉審查", "phase.revision": "修訂立場", "common.unknown": "狀態未知", unknown: "未知",
    "room.title": "會議室",
    "meeting.heading": "需求討論", "meeting.agenda": "議程（Dot 提出）", "meeting.phase": "目前階段",
    "meeting.awaitingDecision": "三席已完成三輪，等待 Dot（主持）決定", "meeting.decided": "Dot（主持）已決定",
    "meeting.rounds": "各輪提交", "meeting.roundDone": "{phase}：三席都已提交", "meeting.roundOpen": "{phase}：{count} / 3 席已提交",
    "meeting.roundLater": "{phase}：尚未開始", "meeting.roundStopped": "{phase}：{count} / 3 席已提交，不會再繼續",
    "meeting.submitted": "已提交：{seats}", "meeting.notSubmitted": "尚未提交：{seats}", "meeting.none": "無",
    "meeting.noPresence": "只顯示已寫入的提交，不代表任何席位是否在線。",
    "authority.label": "席位授權",
    "authority.current": "讀取時三席授權都有效（只是顯示，不代表可以據此動作）",
    "authority.stale": "討論開始後有席位的憑證變了；這個討論只留作紀錄，不能再產生新工作，需要重新提出需求",
    "authority.unbound": "這個討論在記錄席位授權之前開始；只留作紀錄，不能產生新工作",
    "meeting.decision": "Dot 的決定（主持人決定，不代表三席一致同意）", "meeting.summary": "摘要", "meeting.decidedAt": "決定時間",
    "meeting.evidence": "引用的依據", "meeting.evidenceItem": "{seat}・{phase}",
    "meeting.unresolved": "仍有的分歧", "meeting.unresolvedNone": "{seat}：沒有列出分歧", "meeting.unresolvedItem": "{seat}：{text}",
    "meeting.workstreams": "分工", "meeting.owner": "負責", "meeting.verifier": "獨立驗收",
    "meeting.codex": "由 Dot 交給 Codex 實作（Codex 不是第四席，不投票）", "meeting.coordination": "Dot 自己的工作或協調，沒有交給 Codex 實作",
    "meeting.acceptance": "驗收項目 {count} 項",
    "meeting.noTasks": "目前看到的分工都還沒有連到任務。",
    "meeting.unknown": "無法確認這個討論的狀態，不代表沒有討論。",
    "exec.none": "任務：這裡看不到連到這項分工的任務",
    "exec.missing": "任務 {task}：不在目前的任務板裡，狀態未知",
    "exec.boardUnknown": "任務 {task}：讀不到任務板，狀態未知",
    "exec.state": "任務狀態：{state}", "exec.last": "最近事件：{event}・{at}", "exec.noEvent": "最近事件：沒有",
    "exec.checkNone": "驗收者核對：還沒有",
    "exec.checkVerifier": "驗收者核對：{seat} 已核對通過・{at}",
    "exec.checkOther": "核對：由 {seat} 核對通過，但不是指定的驗收者 {verifier}・{at}",
    "exec.checkSelf": "核對：由負責的 {seat} 自己核對，不算獨立驗收・{at}",
    "exec.checkOperator": "核對：由 operator 記錄，不是指定的驗收者 {verifier}・{at}",
    "state.assigned": "已指派", "state.acknowledged": "已確認", "state.in_progress": "進行中", "state.blocked": "受阻",
    "state.reported": "已回報，待核對", "state.verified": "已驗收", "state.needs_work": "需修正", "state.closed": "已結案", "state.cancelled": "已取消",
    "event.task.verified": "核對通過", "event.other": "任務事件",
  }),
  en: Object.freeze({
    "phase.proposal": "Independent proposal", "phase.review": "Peer review", "phase.revision": "Revised positions",
    "common.unknown": "Status unknown", unknown: "Unknown", "room.title": "Meeting room",
    "meeting.heading": "Request discussion", "meeting.agenda": "Agenda (from Dot)", "meeting.phase": "Current phase",
    "meeting.awaitingDecision": "All three seats finished all three rounds; waiting for Dot's decision as chair",
    "meeting.decided": "Dot decided as chair",
    "meeting.rounds": "Submissions by round", "meeting.roundDone": "{phase}: all three seats submitted",
    "meeting.roundOpen": "{phase}: {count} / 3 seats submitted", "meeting.roundLater": "{phase}: not started",
    "meeting.roundStopped": "{phase}: {count} / 3 seats submitted; it will not continue",
    "meeting.submitted": "Submitted: {seats}", "meeting.notSubmitted": "Not yet submitted: {seats}", "meeting.none": "none",
    "meeting.noPresence": "Only stored submissions are shown; nothing here says whether a seat is online.",
    "authority.label": "Seat authority",
    "authority.current": "All three seats' authority was valid when this was read (shown only; it permits nothing)",
    "authority.stale": "A seat's credential changed after this discussion began; it is kept as history, can't lead to new work, and needs a fresh request",
    "authority.unbound": "This discussion began before seat authority was recorded; it is kept as history and can't lead to new work",
    "meeting.decision": "Dot's decision (the chair's decision, not a claim that all three seats agree)", "meeting.summary": "Summary",
    "meeting.decidedAt": "Decided at", "meeting.evidence": "Evidence cited", "meeting.evidenceItem": "{seat} · {phase}",
    "meeting.unresolved": "Disagreements still open", "meeting.unresolvedNone": "{seat}: none listed", "meeting.unresolvedItem": "{seat}: {text}",
    "meeting.workstreams": "Workstreams", "meeting.owner": "Owner", "meeting.verifier": "Independent verifier",
    "meeting.codex": "Delegated by Dot to Codex for implementation (Codex is not a fourth seat and does not vote)",
    "meeting.coordination": "Dot's own work or coordination, not delegated to Codex",
    "meeting.acceptance": "{count} acceptance criteria",
    "meeting.noTasks": "None of these workstreams is linked to a task yet.",
    "meeting.unknown": "This discussion's state can't be confirmed; that doesn't mean there is none.",
    "exec.none": "Task: no task linked to this workstream in this view",
    "exec.missing": "Task {task}: not in the current task board, state unknown",
    "exec.boardUnknown": "Task {task}: the task board couldn't be read, state unknown",
    "exec.state": "Task state: {state}", "exec.last": "Last event: {event} · {at}", "exec.noEvent": "Last event: none",
    "exec.checkNone": "Verifier's check: not yet",
    "exec.checkVerifier": "Verifier's check: passed by {seat} · {at}",
    "exec.checkOther": "Check: passed by {seat}, who is not the named verifier {verifier} · {at}",
    "exec.checkSelf": "Check: by the owner {seat} on their own work, not an independent check · {at}",
    "exec.checkOperator": "Check: recorded by the operator, not the named verifier {verifier} · {at}",
    "state.assigned": "Assigned", "state.acknowledged": "Acknowledged", "state.in_progress": "In progress", "state.blocked": "Blocked",
    "state.reported": "Reported, awaiting check", "state.verified": "Verified", "state.needs_work": "Needs work", "state.closed": "Closed",
    "state.cancelled": "Cancelled",
    "event.task.verified": "Check passed", "event.other": "Task event",
  }),
});

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function translator(locale) {
  const table = MEETING_VIEW_CATALOG[MEETING_VIEW_LOCALES.includes(locale) ? locale : "zh-TW"];
  return (key, args = {}) => (Object.hasOwn(table, key) ? table[key] : table.unknown)
    .replace(/\{([a-zA-Z]\w*)\}/g, (match, name) => Object.hasOwn(args, name) ? String(args[name]) : match);
}
const clock = (value, locale) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(locale === "en" ? "en-GB" : "zh-TW", { hour12: false, timeZone: "UTC" }) + " UTC" : "";
};

/**
 * Which task each workstream is linked to: [{ workstreamId, taskId }], at most one task per workstream. This is an
 * input shape only; the link itself comes from the dispatch that creates the tasks (task C2), not from this view.
 * Returns a Map, or null when the shape is wrong or names a workstream the decision does not have.
 */
function linksOf(executions, workstreams) {
  if (executions === undefined) return new Map();
  if (!Array.isArray(executions) || executions.length > workstreams.length) return null;
  const ids = new Set(workstreams.map(w => w.id)), map = new Map();
  for (const link of executions) {
    if (!exact(link, ["workstreamId", "taskId"]) || !ids.has(link.workstreamId) || map.has(link.workstreamId) ||
      typeof link.taskId !== "string" || !ID.test(link.taskId)) return null;
    map.set(link.workstreamId, link.taskId);
  }
  return new Set(map.values()).size === map.size ? map : null;
}

function execution(tr, locale, item, taskId, board) {
  if (taskId === undefined) return [tr("exec.none")];
  if (board === null) return [tr("exec.boardUnknown", { task: taskId })];
  const task = board.tasks.find(entry => entry?.taskId === taskId);
  if (!task || !TASK_STATES.includes(task.state) || !Number.isSafeInteger(task.attempt)) return [tr("exec.missing", { task: taskId })];
  const own = board.events.filter(event => event?.taskId === taskId).sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt));
  const last = own[0];
  const check = own.find(event => event.type === "task.verified" && event.attempt === task.attempt);
  const lines = [task.title, tr("exec.state", { state: tr("state." + task.state) }),
    last ? tr("exec.last", { event: tr(last.type === "task.verified" ? "event.task.verified" : "event.other"), at: clock(last.committedAt, locale) })
      : tr("exec.noEvent")];
  if (!check) lines.push(tr("exec.checkNone"));
  else {
    const at = clock(check.committedAt, locale), seat = check.actor?.kind === "agent" ? check.actor.seat : null;
    lines.push(seat === null ? tr("exec.checkOperator", { verifier: SEAT_NAMES[item.verifier], at })
      : seat === item.verifier ? tr("exec.checkVerifier", { seat: SEAT_NAMES[seat], at })
        : seat === item.owner ? tr("exec.checkSelf", { seat: SEAT_NAMES[seat], at })
          : tr("exec.checkOther", { seat: SEAT_NAMES[seat] ?? tr("unknown"), verifier: SEAT_NAMES[item.verifier], at }));
  }
  return lines;
}

/**
 * A plain, language-resolved presentation: { state: "unknown", heading, lines } or
 * { state, heading, agenda, phase, authority, rounds, pending, decision }. Pure; nothing is fetched.
 * `executions` is the optional [{ workstreamId, taskId }] list and `board` the owner's task board projection
 * ({ tasks, events }) or null when it couldn't be read.
 */
export function presentMeeting(status, { locale = "zh-TW", executions, board = null } = {}) {
  const tr = translator(locale);
  const checked = checkOwnerMeetingStatus(status);
  const unknown = Object.freeze({ state: "unknown", heading: tr("meeting.heading"), lines: [tr("meeting.unknown")] });
  if (!checked) return unknown;
  const links = checked.decision === null ? (executions === undefined ? new Map() : null) : linksOf(executions, checked.decision.workstreams);
  if (links === null || (board !== null && !(exact(board, ["tasks", "events"]) && Array.isArray(board.tasks) && Array.isArray(board.events)))) return unknown;
  const names = seats => seats.length ? seats.map(seat => SEAT_NAMES[seat]).join(locale === "en" ? ", " : "、") : tr("meeting.none");
  const live = checked.authorityStatus === "current";
  const current = MEETING_ROUNDS.indexOf(checked.phase);
  const phaseLabel = current !== -1 ? tr("phase." + checked.phase) : tr(checked.phase === "decided" ? "meeting.decided" : "meeting.awaitingDecision");
  const rounds = MEETING_ROUNDS.map((phase, index) => current === -1 || index < current ? tr("meeting.roundDone", { phase: tr("phase." + phase) })
    : index === current ? tr(live ? "meeting.roundOpen" : "meeting.roundStopped", { phase: tr("phase." + phase), count: checked.submitted.length })
      : tr("meeting.roundLater", { phase: tr("phase." + phase) }));
  const pending = current === -1 ? null : {
    submitted: tr("meeting.submitted", { seats: names(checked.submitted) }),
    // A thread that can't continue has no seat it is waiting for.
    ...(live ? { notSubmitted: tr("meeting.notSubmitted", { seats: names(MEETING_SEATS.filter(seat => !checked.submitted.includes(seat))) }) } : {}),
    note: tr("meeting.noPresence"),
  };
  const d = checked.decision;
  const decision = d === null ? null : {
    heading: tr("meeting.decision"),
    labels: { evidence: tr("meeting.evidence"), unresolved: tr("meeting.unresolved"), workstreams: tr("meeting.workstreams") },
    summary: d.summary,
    decidedAt: tr("meeting.decidedAt") + " " + clock(d.decidedAt, locale),
    evidence: d.evidence.map(item => tr("meeting.evidenceItem", { seat: SEAT_NAMES[item.seat], phase: tr("phase." + item.phase) })),
    unresolved: d.unresolved.flatMap(({ seat, items }) => items.length
      ? items.map(text => tr("meeting.unresolvedItem", { seat: SEAT_NAMES[seat], text })) : [tr("meeting.unresolvedNone", { seat: SEAT_NAMES[seat] })]),
    workstreams: d.workstreams.map(item => ({
      title: item.title,
      owner: tr("meeting.owner") + ": " + SEAT_NAMES[item.owner],
      verifier: tr("meeting.verifier") + ": " + SEAT_NAMES[item.verifier],
      ...(item.owner === "dot" ? { delegate: tr(item.delegate === "codex" ? "meeting.codex" : "meeting.coordination") } : {}),
      acceptance: tr("meeting.acceptance", { count: item.acceptance.length }),
      execution: execution(tr, locale, item, links.get(item.id), board),
    })),
    ...(links.size === 0 ? { notStarted: tr("meeting.noTasks") } : {}),
  };
  return Object.freeze({ state: checked.phase, heading: tr("meeting.heading"), agenda: { label: tr("meeting.agenda"), text: checked.agenda },
    phase: { label: tr("meeting.phase"), text: phaseLabel },
    authority: { label: tr("authority.label"), status: checked.authorityStatus, text: tr("authority." + checked.authorityStatus) },
    rounds: { label: tr("meeting.rounds"), items: rounds }, pending, decision });
}

/** Renders a presentation into `container` (a DOM element) with textContent only; replaces its children. */
export function renderMeeting(document, container, presentation) {
  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  };
  const list = (items, tag = "ul") => { const node = el(tag); node.append(...items.map(item => el("li", item))); return node; };
  const nodes = [el("h3", presentation.heading)];
  if (presentation.state === "unknown") {
    nodes.push(...presentation.lines.map(line => el("p", line, "meeting-unknown")));
    container.replaceChildren(...nodes);
    return;
  }
  nodes.push(el("p", presentation.agenda.label + ": " + presentation.agenda.text), el("p", presentation.phase.label + ": " + presentation.phase.text),
    el("p", presentation.authority.label + ": " + presentation.authority.text, "meeting-authority-" + presentation.authority.status),
    el("h4", presentation.rounds.label), list(presentation.rounds.items));
  if (presentation.pending) {
    nodes.push(el("p", presentation.pending.submitted));
    if (presentation.pending.notSubmitted) nodes.push(el("p", presentation.pending.notSubmitted));
    nodes.push(el("p", presentation.pending.note, "meeting-note"));
  }
  const d = presentation.decision;
  if (d) {
    nodes.push(el("h4", d.heading), el("p", d.summary), el("p", d.decidedAt), el("h5", d.labels.evidence), list(d.evidence),
      el("h5", d.labels.unresolved), list(d.unresolved), el("h5", d.labels.workstreams));
    const streams = el("ol");
    streams.append(...d.workstreams.map(item => {
      const li = el("li");
      li.append(el("strong", item.title), el("small", item.owner), el("small", item.verifier), ...(item.delegate ? [el("small", item.delegate)] : []),
        el("small", item.acceptance), list(item.execution));
      return li;
    }));
    nodes.push(streams);
    if (d.notStarted) nodes.push(el("p", d.notStarted, "meeting-note"));
  }
  container.replaceChildren(...nodes);
}
