"use strict";

// Docker preview controller for the legacy approved Office scene (baseline
// d87eb0e). It reads only this origin's /snapshot. Agent discussion content is
// never shown or translated; the page labels everything as synthetic.
// On the Account server's real-seat Test page (body data-board-source="test-seat",
// set only by the server) it reads only /test-seat/board instead: the meeting and
// the synthetic task and quota cards stay unknown or hidden, and the "preview.testSeat.*"
// labels replace every synthetic label, so real-seat data is never called synthetic
// and synthetic data is never called real.
const byId = id => document.getElementById(id);
const agents = [["GPT", "dot"], ["Claude", "claude"], ["Grok", "grok"]];
const quotaSeats = [["dot", "Dot"], ["claude", "Claude Duet"], ["grok", "Grok Bot"]];
const phases = ["proposal", "review", "revision"];
const LOCALE_KEY = "tri-agent-room.locale", LITE_KEY = "tri-agent-room.office-lite";

// Keys shared with the legacy UI copy their legacy values verbatim from
// locales/messages.json (checked by test/portable-office-legacy-scene.test.mjs).
// "preview.*" keys exist only here, so synthetic data is never called real.
const testSeat = document.body?.dataset?.boardSource === "test-seat";
const TEST_SEAT_KEYS = { "preview.badge": "preview.testSeat.badge", "preview.description": "preview.testSeat.description",
  "preview.chipKnown": "preview.testSeat.chip", "preview.chipUnknown": "preview.testSeat.chip", "preview.topic": "preview.testSeat.topic",
  "preview.refreshHint": "preview.testSeat.refreshHint", "preview.boundary": "preview.testSeat.boundary", "board.subtitle": "preview.testSeat.boardSubtitle",
  "board.empty": "preview.testSeat.empty", "board.ready": "preview.testSeat.ready" };
const catalog = {
  "zh-TW": {
    "nav.title": "AI 辦公室", "nav.subtitle": "Dot × Claude Duet × Grok Bot　會議室：獨立提案 → 交叉審查 → 修訂 → 人類決策",
    "nav.language": "介面語言", "room.aria": "AI 辦公室的三方會議室", "room.kicker": "AI 辦公室", "room.title": "會議室",
    "room.lite": "精簡模式", "room.liteHint": "減少場景動畫與視覺效果", "common.refresh": "重新整理", "common.unknown": "狀態未知",
    "room.seats": "3 席", "room.notConfirmed": "無法確認遠端狀態",
    "room.progress": "{count} / 9 份回覆（各輪 {proposal} / {review} / {revision}）", "room.unknownProgress": "— / 9 份回覆（未知）",
    "seat.dotRole": "綜合提案", "seat.claudeRole": "架構審查", "seat.grokRole": "批判觀點",
    "seat.approved": "已核准席位（非即時在線證明）", "seat.pending": "等待操作員核准", "seat.notRequested": "尚未收到申請",
    "seat.revoked": "授權已撤銷", "seat.expired": "席位授權已逾時", "seat.closed": "房間已關閉", "seat.notOpen": "房間尚未開啟",
    "phase.proposal": "獨立提案", "phase.review": "交叉審查", "phase.revision": "修訂立場", "phase.awaiting": "等待人類決策",
    "svg.proposal": "獨立提案", "svg.review": "交叉審查", "svg.revision": "修訂立場", "svg.decision": "人類決策",
    "svg.closed": "未開放／結案", "svg.unknown": "狀態未確認", "svg.entrance": "入口", "svg.lab": "協作實驗室",
    "svg.roundtable": "AI 圓桌", "svg.seatsRounds": "3 席 / 3 輪", "svg.studio": "AI 工作室", "avatar.label": "{name} 示意角色",
    "preview.badge": "Docker Test · 合成資料", "preview.description": "合成會議 · 只示意階段 · 不是真實進度",
    "preview.chipKnown": "DOCKER TEST · 合成", "preview.chipUnknown": "DOCKER TEST · 未確認",
    "preview.topic": "合成會議：不顯示議題或討論內容", "preview.refreshHint": "重新讀取這個合成預覽的快照",
    "preview.task": "任務與通知", "preview.quota": "合成額度讀數", "preview.accountLink": "帳號與登出",
    "preview.conn.simulated": "Agent 連線：模擬（合成會議，不是真實連線）", "preview.conn.unknown": "Agent 連線：未知（沒有在線資料）",
    "preview.seat.grantUnknown": "席位授權：未驗證",
    "preview.seat.grant": "席位授權：{state} · {time} 查核",
    "preview.seat.grant.valid": "有效",
    "preview.seat.grant.expired": "已逾期",
    "preview.seat.grant.revoked": "已撤銷",
    "preview.seat.grant.not_issued": "未發放",
    "preview.seat.mcp": "最近成功的原生 MCP 操作：{time}（歷史紀錄）",
    "preview.seat.mcpUnknown": "最近成功的原生 MCP 操作：無可驗證紀錄",
    "preview.seat.boardUnknown": "任務紀錄：未取得來源",
    "preview.seat.board": "看板任務：{states}",
    "preview.seat.noTasks": "本次看板未列出任務",
    "preview.seat.lastEvent": "看板最近事件：{event} · {time}",
    "preview.seat.noEvents": "本次看板未列出此席事件",
    "board.source.real": "資料來源：真實座席紀錄（只讀，非在線證明）", "board.source.simulated": "資料來源：模擬（合成資料）",
    "board.source.unknown": "資料來源：未知（目前沒有有效讀取）",
    "preview.boundary": "真實 Agent 連線與額度未知。動畫只示意合成會議階段。",
    "preview.testSeat.badge": "Test · 真實座席 · 只讀", "preview.testSeat.description": "會議狀態未接入這個 Test · 只讀任務區",
    "preview.testSeat.chip": "TEST · 會議未接入", "preview.testSeat.topic": "不顯示會議議題或討論內容",
    "preview.testSeat.refreshHint": "重新讀取這間 Test 房間的任務區",
    "preview.testSeat.boundary": "Agent 是否在線與額度未知。任務區只讀取這間 Test 房間目前的紀錄。",
    "preview.testSeat.boardSubtitle": "Test 真實座席 · 只讀 · 不是正式環境", "preview.testSeat.empty": "這間 Test 房間目前沒有任務。",
    "preview.testSeat.ready": "任務 {count} 項，事件 {events} 筆。",
    "board.title": "任務區", "board.subtitle": "合成展示 · 尚未啟用 · 只讀", "board.list": "任務列", "board.detail": "任務詳情",
    "board.timeline": "事件時間線", "board.loading": "正在讀取任務資料",
    "board.unknown": "無法確認任務資料。未登入、沒有權限或讀取失敗都會顯示這個訊息，不代表沒有任務。",
    "board.stale": "資料已超過 15 秒，現在無法確認。上次成功讀取：{time}",
    "board.none": "這個預覽沒有任務區資料，不代表沒有任務。", "board.damaged": "任務資料無法確認，不代表沒有任務。",
    "board.empty": "這個合成房間目前沒有任務。", "board.ready": "合成任務 {count} 項，事件 {events} 筆。",
    "board.truncatedTasks": "只顯示前 20 項任務。", "board.truncatedEvents": "只顯示最近 50 筆事件。",
    "board.readAt": "資料時間 {time}", "board.assignee": "主責席", "board.state": "狀態", "board.attempt": "Attempt",
    "board.depends": "依賴", "board.lastEvent": "最後事件", "board.noDepends": "無", "board.self": "主管自報",
    "board.dotCheck": "Dot 核對", "board.operatorCheck": "operator 核對", "board.notReported": "尚未回報",
    "board.notChecked": "尚未核對", "board.outside": "不在已讀取的最近事件內", "board.evidence": "證據",
    "board.noEvents": "已讀取的事件中沒有這個任務的紀錄。", "board.reportedPending": "已回報，待核對",
    "board.previousAttempt": "前一次 attempt {attempt}", "board.unknownRef": "無法確認的任務參照", closed: "已結案",
    "board.pass": "通過", "board.fail": "未通過", "board.result.unknown": "無法判定",
    "event.task.created": "建立任務", "event.task.acknowledged": "確認接單", "event.task.started": "開始",
    "event.task.blocked": "受阻", "event.task.unblocked": "解除受阻", "event.task.reported": "完成回報（自報）",
    "event.task.verified": "核對通過", "event.task.needs_work": "退回修正", "event.task.closed": "結案", "event.task.cancelled": "取消",
    "event.question.asked": "提問", "event.question.answered": "回答", "event.progress.posted": "進度",
    "event.handoff.proposed": "交接", "event.next_step.set": "下一步", "event.event.corrected": "更正",
    "event.handoff.observed": "觀察到的交接（在它自己的 app 回報，非 Office 登入）", "event.handoff.accepted": "觀察交接的核對決定",
    unavailable: "無法確認狀態", checking: "正在讀取", instance: "本次讀取", unknown: "未知", criteria: "驗收項目數",
    state: "任務狀態", notification: "通知狀態", noTask: "目前無指定任務",
    window: "時間窗", five_hour: "5 小時", daily: "每日", weekly: "每週", monthly: "每月", stateLabel: "本次讀取狀態", remaining: "觀測餘額", source: "來源",
    observed: "量測時間", reset: "重置", freshness: "讀數有效至", subscription: "訂閱", api: "API", dot: "Dot 池",
    company: "公司測試", personal: "個人測試", known: "有讀數", freshness_unknown: "時效未知", stale: "已過期",
    exhausted: "已耗盡", official: "合成官方 fixture", lead_self_report: "合成自報", manual_snapshot: "合成人工快照",
    fixed: "固定", rolling: "滾動", none: "無",
    assigned: "已指派", acknowledged: "已確認", in_progress: "進行中", blocked: "受阻", reported: "已回報",
    verified: "已驗收", needs_work: "需修正", cancelled: "已取消", not_applicable: "不適用",
    waiting: "等待合成通知", received: "合成通知已收到", ready: "合成驗收已就緒",
  },
  en: {
    "nav.title": "AI Office", "nav.subtitle": "Dot × Claude Duet × Grok Bot · Meeting room: Propose → Review → Revise → Human decision",
    "nav.language": "Interface language", "room.aria": "AI Office three-agent meeting room", "room.kicker": "AI OFFICE", "room.title": "Meeting room",
    "room.lite": "Lite mode", "room.liteHint": "Reduce scene motion and visual effects", "common.refresh": "Refresh", "common.unknown": "Status unknown",
    "room.seats": "3 seats", "room.notConfirmed": "Unable to verify remote status",
    "room.progress": "{count} / 9 replies (rounds {proposal} / {review} / {revision})", "room.unknownProgress": "— / 9 replies (unknown)",
    "seat.dotRole": "Synthesis & proposal", "seat.claudeRole": "Architecture review", "seat.grokRole": "Critical perspective",
    "seat.approved": "Approved seat (not proof of live presence)", "seat.pending": "Awaiting operator approval", "seat.notRequested": "No request received",
    "seat.revoked": "Authorization revoked", "seat.expired": "Seat authorization expired", "seat.closed": "Room closed", "seat.notOpen": "Room not opened",
    "phase.proposal": "Independent proposal", "phase.review": "Peer review", "phase.revision": "Revised positions", "phase.awaiting": "Awaiting human decision",
    "svg.proposal": "PROPOSALS", "svg.review": "PEER REVIEW", "svg.revision": "REVISION", "svg.decision": "HUMAN DECISION",
    "svg.closed": "CLOSED", "svg.unknown": "UNKNOWN", "svg.entrance": "ENTRANCE", "svg.lab": "COLLABORATION LAB",
    "svg.roundtable": "AI ROUNDTABLE", "svg.seatsRounds": "3 SEATS / 3 ROUNDS", "svg.studio": "AI / STUDIO", "avatar.label": "{name} illustrative avatar",
    "preview.badge": "Docker Test · Synthetic data", "preview.description": "Synthetic meeting · Phase illustration only · Not live progress",
    "preview.chipKnown": "DOCKER TEST · SYNTHETIC", "preview.chipUnknown": "DOCKER TEST · UNVERIFIED",
    "preview.topic": "Synthetic meeting: topic and discussion are not shown", "preview.refreshHint": "Read this synthetic preview's snapshot again",
    "preview.task": "Task and notification", "preview.quota": "Synthetic quota readings", "preview.accountLink": "Account and sign-out",
    "preview.conn.simulated": "Agent connection: simulated (synthetic meeting, not a real connection)", "preview.conn.unknown": "Agent connection: unknown (no presence data)",
    "preview.seat.grantUnknown": "Seat grant: unverified",
    "preview.seat.grant": "Seat grant: {state} · checked {time}",
    "preview.seat.grant.valid": "Valid",
    "preview.seat.grant.expired": "Expired",
    "preview.seat.grant.revoked": "Revoked",
    "preview.seat.grant.not_issued": "Not issued",
    "preview.seat.mcp": "Last successful native MCP operation: {time} (history)",
    "preview.seat.mcpUnknown": "Last successful native MCP operation: no verified record",
    "preview.seat.boardUnknown": "Task records: source unavailable",
    "preview.seat.board": "Board tasks: {states}",
    "preview.seat.noTasks": "No tasks in this board read",
    "preview.seat.lastEvent": "Latest board event: {event} · {time}",
    "preview.seat.noEvents": "No seat events in this board read",
    "board.source.real": "Source: real-seat records (read-only, not proof of presence)", "board.source.simulated": "Source: simulated (synthetic data)",
    "board.source.unknown": "Source: unknown (no valid read right now)",
    "preview.boundary": "Real agent connections and quotas are unknown. Animation illustrates the synthetic meeting phase.",
    "preview.testSeat.badge": "Test · Real seats · Read-only", "preview.testSeat.description": "Meeting status isn't connected to this Test · Read-only task board",
    "preview.testSeat.chip": "TEST · MEETING NOT CONNECTED", "preview.testSeat.topic": "Meeting topic and discussion are not shown",
    "preview.testSeat.refreshHint": "Read this Test room's task board again",
    "preview.testSeat.boundary": "Agent presence and quotas are unknown. The task board reads this Test room's current records only.",
    "preview.testSeat.boardSubtitle": "Test real seats · Read-only · Not production", "preview.testSeat.empty": "This Test room has no tasks.",
    "preview.testSeat.ready": "{count} tasks, {events} events.",
    "board.title": "Task board", "board.subtitle": "Synthetic demo · Not enabled · Read-only", "board.list": "Tasks", "board.detail": "Task details",
    "board.timeline": "Event timeline", "board.loading": "Reading task data",
    "board.unknown": "Task data can't be confirmed. Signed out, no access and a failed read all show this message; it doesn't mean there are no tasks.",
    "board.stale": "The data is over 15 seconds old and can't be confirmed now. Last successful read: {time}",
    "board.none": "This preview has no task board data; it doesn't mean there are no tasks.", "board.damaged": "Task data can't be confirmed; it doesn't mean there are no tasks.",
    "board.empty": "This synthetic room has no tasks.", "board.ready": "{count} synthetic tasks, {events} events.",
    "board.truncatedTasks": "Only the first 20 tasks are shown.", "board.truncatedEvents": "Only the latest 50 events are shown.",
    "board.readAt": "Read at {time}", "board.assignee": "Assignee", "board.state": "State", "board.attempt": "Attempt",
    "board.depends": "Depends on", "board.lastEvent": "Last event", "board.noDepends": "None", "board.self": "Lead self-report",
    "board.dotCheck": "Dot check", "board.operatorCheck": "Operator check", "board.notReported": "Not reported yet",
    "board.notChecked": "Not checked yet", "board.outside": "Not in the latest events read", "board.evidence": "Evidence",
    "board.noEvents": "The events read have no record for this task.", "board.reportedPending": "Reported, awaiting check",
    "board.previousAttempt": "Previous attempt {attempt}", "board.unknownRef": "Unconfirmed task reference", closed: "Closed",
    "board.pass": "Pass", "board.fail": "Fail", "board.result.unknown": "Undetermined",
    "event.task.created": "Task created", "event.task.acknowledged": "Acknowledged", "event.task.started": "Started",
    "event.task.blocked": "Blocked", "event.task.unblocked": "Unblocked", "event.task.reported": "Reported (self-report)",
    "event.task.verified": "Check passed", "event.task.needs_work": "Sent back", "event.task.closed": "Closed", "event.task.cancelled": "Cancelled",
    "event.question.asked": "Question", "event.question.answered": "Answer", "event.progress.posted": "Progress",
    "event.handoff.proposed": "Handoff", "event.next_step.set": "Next step", "event.event.corrected": "Correction",
    "event.handoff.observed": "Observed handoff (reported in its own app, not an Office sign-in)", "event.handoff.accepted": "Decision on observed handoff",
    unavailable: "Status unavailable", checking: "Reading snapshot", instance: "Read from", unknown: "Unknown", criteria: "Acceptance criteria",
    state: "Task state", notification: "Notification", noTask: "No designated task",
    window: "Window", five_hour: "5-hour", daily: "Daily", weekly: "Weekly", monthly: "Monthly", stateLabel: "Status at read time", remaining: "Observed remaining", source: "Source",
    observed: "Observed at", reset: "Reset", freshness: "Reading valid until", subscription: "Subscription", api: "API", dot: "Dot pool",
    company: "Company test", personal: "Personal test", known: "Known", freshness_unknown: "Freshness unknown", stale: "Stale",
    exhausted: "Exhausted", official: "Synthetic official fixture", lead_self_report: "Synthetic self-report", manual_snapshot: "Synthetic manual snapshot",
    fixed: "Fixed", rolling: "Rolling", none: "None",
    assigned: "Assigned", acknowledged: "Acknowledged", in_progress: "In progress", blocked: "Blocked", reported: "Reported",
    verified: "Verified", needs_work: "Needs work", cancelled: "Cancelled", not_applicable: "Not applicable",
    waiting: "Waiting for synthetic notification", received: "Synthetic notification received", ready: "Synthetic acceptance ready",
  },
};
const seatLabels = { approved: "seat.approved", pending: "seat.pending", not_requested: "seat.notRequested",
  revoked: "seat.revoked", expired: "seat.expired", closed: "seat.closed" };
const stageLabels = { proposal: "svg.proposal", review: "svg.review", revision: "svg.revision", awaiting_human: "svg.decision" };

const stored = key => { try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; } };
const store = (key, value) => { try { globalThis.localStorage?.setItem(key, value); } catch { /* Preference only. */ } };
let locale = Object.hasOwn(catalog, stored(LOCALE_KEY)) ? stored(LOCALE_KEY) : "zh-TW";
let lite = stored(LITE_KEY) === "true";
let current = null, checking = false, settled = false, expiry, motion = null, generation = 0;
// The last phase a read actually returned. When a read expires or fails, the
// avatars finish the walk that read started and then stay there; no new
// movement starts until a fresh read. Every label meanwhile says unknown.
let motionPhase = null;
// Task board: the last successful read time only labels staleness; nothing from
// an expired read is shown. The selection is local and never sent anywhere.
// `expired` is set only by the 15-second timer of a successful read; a refresh,
// a failed read (401, 503, timeout) or a new success clears it.
let lastReadAt = null, expired = false, selectedTask = null;
const seatNames = { dot: "Dot", claude: "Claude Duet", grok: "Grok Bot" };
const tr = (key, args = {}) => {
  if (testSeat && Object.hasOwn(TEST_SEAT_KEYS, key)) key = TEST_SEAT_KEYS[key];
  const value = Object.hasOwn(catalog[locale], key) ? catalog[locale][key] : catalog[locale].unknown;
  return value.replace(/\{([a-zA-Z]\w*)\}/g, (match, name) => Object.hasOwn(args, name) ? String(args[name]) : match);
};
const all = selector => Array.from(document.querySelectorAll?.(selector) ?? []);
const scene = () => document.querySelector(".room-scene > svg");

function startMotion() {
  try {
    motion = globalThis.OfficeMotion?.create(scene(), { lite }) ?? null;
  } catch {
    // Animation is optional. Controls and live reads remain available.
    motion = null;
  }
}

function stopMotion() {
  const previous = motion;
  motion = null;
  try { previous?.stop?.(); }
  catch { /* Optional animation teardown must not interrupt state clearing. */ }
}

// Seat badges reuse the scene's own vector portraits (no image file, no markup
// strings): clone the portrait core and leave out the blink overlays.
function seatAvatars() {
  try {
    for (const [agent] of agents) {
      const slot = document.querySelector(`.seat-avatar[data-avatar="${agent}"]`);
      const portrait = document.querySelector(`#avatar-${agent} .avatar-portrait`);
      if (!slot || !portrait || slot.firstChild) continue;
      const badge = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      badge.setAttribute("class", "native-avatar");
      badge.setAttribute("viewBox", "0 0 68 68");
      badge.setAttribute("aria-hidden", "true");
      for (const child of portrait.children) {
        const name = child.getAttribute("class") ?? "";
        if (child.localName === "clipPath" || /\bavatar-eye-(?:open|blink)\b/.test(name)) continue;
        badge.append(child.cloneNode(true));
      }
      slot.append(badge);
    }
  } catch { /* Badges are decorative. */ }
}

function entries(node, list) {
  const nodes = list.flatMap(([label, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = label;
    dd.textContent = String(value);
    return [dt, dd];
  });
  node.replaceChildren(...nodes);
}

function quotaCards(cards = []) {
  const root = byId("quota");
  const displays = quotaSeats.flatMap(([seat, name]) => {
    const configured = cards.filter(card => card.seat === seat);
    return configured.length ? configured.map(card => ({ name, ...card })) : [{ name, windows: [] }];
  });
  const date = value => value ?? tr("unknown"); // Preserve the source zone.
  root.replaceChildren(...displays.map(({ name, billing, workspace, windows }) => {
    const article = document.createElement("article"), title = document.createElement("h3");
    article.className = "card";
    title.textContent = billing ? `${name} · ${tr(billing)} · ${tr(workspace)}` : name;
    article.append(title);
    if (!windows.length) {
      const missing = document.createElement("p");
      missing.textContent = tr("unknown");
      article.append(missing);
    }
    for (const [index, { label, readings }] of windows.entries()) {
      const heading = document.createElement("h4");
      heading.textContent = label ? tr(label) : `${tr("window")} ${index + 1}`;
      article.append(heading);
      for (const reading of readings) {
        const list = document.createElement("dl");
        entries(list, [[tr("stateLabel"), tr(reading.state === "known" && reading.exhausted ? "exhausted" : reading.state)],
          [tr("remaining"), reading.remaining === null ? tr("unknown") : `${reading.remaining} ${reading.unit}`],
          [tr("source"), tr(reading.source)], [tr("observed"), date(reading.observedAt)],
          [tr("freshness"), date(reading.staleAfter)],
          [tr("reset"), `${tr(reading.resetKind)} · ${date(reading.resetsAt)}`]]);
        article.append(list);
      }
    }
    return article;
  }));
}


const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (className) node.className = className;
  return node;
};
const when = value => { try { return new Date(value).toLocaleString(locale === "en" ? "en-GB" : "zh-TW", { hour12: false }); } catch { return String(value); } };
const actorName = actor => actor?.kind === "operator" ? "operator" : seatNames[actor?.seat] ?? tr("unknown");
const taskState = state => tr(state === "reported" ? "board.reportedPending" : state);
const resultLabel = value => tr(value === "unknown" ? "board.result.unknown" : "board." + value);
function pairs(node, list) {
  const dl = el("dl");
  for (const [label, value] of list) dl.append(el("dt", label), el("dd", value));
  node.append(dl);
}
// Payload values are shown as plain text lines; nothing is parsed, linked or fetched.
function payloadText(value, depth = 0) {
  if (Array.isArray(value)) return value.map(item => payloadText(item, depth + 1)).join("\n");
  if (value !== null && typeof value === "object") {
    // A reference the server could not resolve in this room is shown only as unknown.
    if (value.kind === "unknown") return "  ".repeat(depth) + tr("board.unknownRef");
    if (value.kind === "task") value = Object.fromEntries(Object.entries(value).filter(([key]) => key !== "kind"));
    return Object.entries(value).map(([key, item]) => "  ".repeat(depth) + key + ": " +
      (item !== null && typeof item === "object" ? "\n" + payloadText(item, depth + 1) : String(item))).join("\n");
  }
  return "  ".repeat(depth) + String(value);
}
function ownerSeatRow(seat) {
  const activity = current?.board?.seatActivity;
  return activity?.source === "committed-room-task-records" ? activity.seats?.[seat] : null;
}

function ownerGrantLabel(row) {
  if (!["valid", "expired", "revoked", "not_issued"].includes(row?.grantState) || !Number.isFinite(Date.parse(row.grantCheckedAt))) {
    return tr("preview.seat.grantUnknown");
  }
  return tr("preview.seat.grant", { state: tr("preview.seat.grant." + row.grantState), time: when(row.grantCheckedAt) });
}

function renderSeatRecords(agent, row) {
  const node = byId("seat-records-" + agent);
  if (!testSeat || !node) return;
  node.hidden = false;
  const mcp = el("div", Number.isFinite(Date.parse(row?.lastNativeSuccessAt))
    ? tr("preview.seat.mcp", { time: when(row.lastNativeSuccessAt) }) : tr("preview.seat.mcpUnknown"));
  if (!Array.isArray(row?.taskStates)) {
    node.replaceChildren(mcp, el("div", tr("preview.seat.boardUnknown")));
    return;
  }
  const tasks = row.taskStates.length
    ? tr("preview.seat.board", { states: row.taskStates.map(({ state, count }) => `${taskState(state)} × ${count}`).join(" · ") })
    : tr("preview.seat.noTasks");
  const latest = row.lastTaskEvent;
  const event = latest
    ? tr("preview.seat.lastEvent", { event: tr("event." + latest.type), time: when(latest.committedAt) })
    : tr("preview.seat.noEvents");
  node.replaceChildren(mcp, el("div", tasks), el("div", event));
}

function renderBoard() {
  const status = byId("board-status"), grid = byId("board-grid"), list = byId("board-list");
  const detail = byId("board-detail"), timeline = byId("board-timeline"), time = byId("board-time");
  if (!status) return;
  const board = current?.board;
  let state, message;
  if (!current) {
    state = checking ? "loading" : expired ? "stale" : "unknown";
    message = state === "loading" ? tr("board.loading")
      : state === "stale" ? tr("board.stale", { time: when(lastReadAt) }) + " " + tr("board.unknown") : tr("board.unknown");
  } else if (board === undefined) { state = "unknown"; message = tr("board.none"); }
  else if (board.available !== true) { state = "unknown"; message = tr("board.damaged"); }
  else if (!board.tasks.length) { state = "empty"; message = tr("board.empty"); }
  else {
    state = "ready";
    message = [tr("board.ready", { count: board.tasks.length, events: board.events.length }),
      ...(board.truncated?.tasks ? [tr("board.truncatedTasks")] : []), ...(board.truncated?.events ? [tr("board.truncatedEvents")] : [])].join(" ");
  }
  status.textContent = message;
  status.setAttribute("data-state", state);
  // One of three sources, never inferred: a valid read on the real-seat page is "real", a valid
  // read on the synthetic page is "simulated", anything else (loading, failed, stale, damaged) is "unknown".
  const source = state === "ready" || state === "empty" ? testSeat ? "real" : "simulated" : "unknown";
  const sourceNode = byId("board-source");
  if (sourceNode) { sourceNode.textContent = tr("board.source." + source); sourceNode.setAttribute("data-source", source); }
  time.textContent = current ? tr("board.readAt", { time: when(current.checkedAt) }) : "";
  const ready = state === "ready";
  grid.hidden = !ready;
  if (!ready) { list.replaceChildren(); detail.replaceChildren(); timeline.replaceChildren(); return; }
  const tasks = board.tasks, events = board.events;
  if (!tasks.some(task => task.taskId === selectedTask)) selectedTask = tasks[0].taskId;
  list.replaceChildren(...tasks.map(task => {
    const item = el("li"), button = el("button", undefined, "secondary");
    button.type = "button";
    button.setAttribute("aria-pressed", String(task.taskId === selectedTask));
    button.append(el("span", task.title), el("small", `${seatNames[task.assignee]} · ${taskState(task.state)} · ${tr("board.attempt")} ${task.attempt}`));
    button.addEventListener("click", () => { selectedTask = task.taskId; renderBoard(); });
    item.append(button);
    return item;
  }));
  const task = tasks.find(entry => entry.taskId === selectedTask);
  const own = events.filter(event => event.taskId === task.taskId);
  detail.replaceChildren(el("h4", task.title));
  pairs(detail, [[tr("board.assignee"), seatNames[task.assignee]], [tr("board.state"), taskState(task.state)],
    [tr("board.attempt"), task.attempt],
    [tr("board.depends"), task.dependsOn.length ? task.dependsOn.map(dep => dep.kind === "task" ? `${dep.taskId}: ${dep.needs}` : tr("board.unknownRef")).join("; ") : tr("board.noDepends")],
    [tr("board.lastEvent"), when(task.lastEventAt)]]);
  // The lead's self-report and the Dot or operator check stay separate; one never stands in for the other.
  // Current only: the exact report of the current attempt, and a check of that
  // report in the same attempt by Dot or the operator. Older checks appear in the
  // timeline, labelled as a previous attempt, and never beside the current one.
  const report = task.reportEventId ? own.find(event => event.type === "task.reported" &&
    event.eventId === task.reportEventId && event.attempt === task.attempt && event.actor.seat === task.assignee) : undefined;
  const review = report && own.find(event => ["task.verified", "task.needs_work"].includes(event.type) &&
    event.attempt === task.attempt && event.payload.reportEventId === report.eventId &&
    (event.actor.kind === "operator" || event.actor.seat === "dot"));
  const criteria = el("div", undefined, "board-criteria");
  for (const criterion of task.acceptance) {
    const card = el("div", undefined, "board-criterion");
    card.append(el("strong", `${criterion.id} · ${criterion.check}`));
    const self = report?.payload.checklist.find(item => item.criterionId === criterion.id);
    const checked = review?.payload.checks?.find(item => item.criterionId === criterion.id);
    const checker = review ? tr(review.actor.kind === "operator" ? "board.operatorCheck" : "board.dotCheck") : tr("board.dotCheck");
    pairs(card, [[tr("board.evidence"), criterion.evidence],
      [tr("board.self"), self ? `${resultLabel(self.selfReported)} · ${self.inlineEvidence}`
        : tr(task.reportEventId && !report ? "board.outside" : "board.notReported")],
      [checker, checked ? [resultLabel(checked.result), checked.method, checked.note].filter(Boolean).join(" · ") : tr("board.notChecked")]]);
    criteria.append(card);
  }
  detail.append(criteria);
  timeline.replaceChildren(...(own.length ? own.map(event => {
    const item = el("li");
    item.append(el("strong", tr("event." + event.type)), el("small", ` · ${actorName(event.actor)} · ${when(event.committedAt)}` +
      (event.attempt < task.attempt ? ` · ${tr("board.previousAttempt", { attempt: event.attempt })}` : "")));
    const { schema, synthetic, ...shown } = event.payload;
    const text = payloadText(shown);
    if (text) item.append(el("pre", text));
    return item;
  }) : [el("li", tr("board.noEvents"))]));
}
function applyLocale() {
  document.documentElement.lang = locale;
  document.title = tr("nav.title");
  // Write only changed text so the board's aria-live region is not re-announced.
  for (const node of all("[data-i18n]")) {
    const text = tr(node.dataset.i18n);
    if (node.textContent !== text) node.textContent = text;
  }
  for (const attr of ["title", "aria-label", "aria-description"]) {
    for (const node of all(`[data-i18n-${attr}]`)) node.setAttribute(attr, tr(node.getAttribute(`data-i18n-${attr}`)));
  }
  for (const button of all("[data-locale]")) button.setAttribute("aria-pressed", String(button.dataset.locale === locale));
  for (const [id, name] of [["GPT", "Dot (GPT)"], ["Claude", "Claude Duet"], ["Grok", "Grok Bot"]]) {
    byId("avatar-" + id)?.setAttribute("aria-label", tr("avatar.label", { name }));
  }
}

function render() {
  applyLocale();
  const accountLink = byId("account-link");
  if (accountLink) accountLink.textContent = tr("preview.accountLink");
  const room = current?.meeting, task = current?.task;
  const phase = room ? room.open || room.phase === "closed" ? room.phase : "idle" : null;
  byId("phase").textContent = room
    ? room.open ? tr(room.phase === "awaiting_human" ? "phase.awaiting" : "phase." + room.phase)
      : tr(room.phase === "closed" ? "seat.closed" : "seat.notOpen")
    : tr("room.notConfirmed");
  const stage = byId("svg-stage");
  if (stage) stage.textContent = tr(room ? room.open ? stageLabels[room.phase] ?? "svg.unknown" : "svg.closed" : "svg.unknown");
  const total = room ? phases.reduce((sum, key) => sum + room.counts[key], 0) : 0;
  const progress = byId("board-progress");
  if (progress?.style) progress.style.width = (room ? total / 9 * 100 : 0) + "%";
  byId("board-count").textContent = room ? tr("room.progress", { count: total, ...room.counts }) : tr("room.unknownProgress");
  const source = byId("meeting-source");
  source.textContent = tr(room ? "preview.chipKnown" : "preview.chipUnknown");
  source.setAttribute("title", tr("preview.badge"));
  const button = byId("refresh");
  button.disabled = checking;
  button.setAttribute("aria-busy", String(checking));
  // The preview's meeting is always synthetic, so a read is "synthetic", never "cloud" or real.
  if (source.dataset) source.dataset.source = room ? "synthetic" : "unavailable";
  for (const [agent, seat] of agents) {
    const state = room?.seats?.[seat] ?? "unknown";
    const row = byId("seat-" + agent);
    if (row.dataset) row.dataset.state = state;
    const authority = testSeat ? ownerSeatRow(seat) : null;
    byId("state-" + agent).textContent = testSeat ? ownerGrantLabel(authority) : tr(seatLabels[state] ?? "common.unknown");
    renderSeatRecords(agent, authority);
    // No source reports live presence, so a seat is never shown as really connected:
    // simulated only while a synthetic meeting read is current, otherwise unknown.
    const connection = room && !testSeat ? "simulated" : "unknown";
    const conn = byId("conn-" + agent);
    if (conn) { conn.textContent = tr("preview.conn." + connection); conn.setAttribute("data-source", connection); }
    try { motion?.setAvatarState?.(agent, state); }
    catch { stopMotion(); }
  }
  byId("instance").textContent = current
    ? `${tr("instance")} ${current.instance} · ${new Date(current.checkedAt).toLocaleString(locale === "en" ? "en-GB" : "zh-TW", { hour12: false })}`
    : tr(checking ? "checking" : "unavailable");
  entries(byId("task"), task ? [[tr("state"), tr(task.state)], [tr("criteria"), task.criteria], [tr("notification"), tr(task.notification)]]
    : [[tr("state"), tr(current ? "noTask" : "unknown")]]);
  quotaCards(current?.quota);
  try { renderBoard(); }
  catch { byId("board-grid")?.setAttribute("hidden", ""); }
  // Like the legacy page, portraits appear once the first read has settled.
  const roomScene = document.querySelector(".room-scene");
  if (settled) roomScene?.removeAttribute("data-awaiting-first-snapshot");
  // Without a current read, desk and discussion gestures fall back to idle.
  roomScene?.setAttribute("data-snapshot", current ? "read" : "unknown");
  if (phase !== null) motionPhase = phase;
  try { motion?.setPhase(motionPhase); }
  catch { stopMotion(); }
}

async function refresh() {
  if (checking) return;
  const requestGeneration = ++generation;
  checking = true;
  current = null;
  expired = false;
  clearTimeout(expiry);
  render();
  try {
    const response = await fetch(testSeat ? "/test-seat/board" : "/snapshot", { cache: "no-store", credentials: "same-origin",
      signal: AbortSignal.timeout(2500) });
    if (response.ok) {
      const data = await response.json();
      if (requestGeneration === generation && data.available === true) {
        // The real-seat board carries no meeting, task card or quota; those stay unknown.
        current = testSeat ? { available: true, meeting: null, task: null, quota: [], instance: "test-seat", checkedAt: data.checkedAt,
          board: data.board?.namespace === "test-seat" && Array.isArray(data.board.tasks) && Array.isArray(data.board.events)
            ? { available: true, tasks: data.board.tasks, events: data.board.events, truncated: data.board.truncated, seatActivity: data.board.seatActivity }
            : { available: false } } : data;
        lastReadAt = data.checkedAt;
        expiry = setTimeout(() => { current = null; expired = true; render(); }, 15000);
      }
    }
  } catch {
    // Replace any previous result with unknown.
  } finally {
    if (requestGeneration === generation) { checking = false; settled = true; render(); }
  }
}

function setLite(next) {
  lite = next;
  byId("office-lite").setAttribute("aria-pressed", String(lite));
  store(LITE_KEY, String(lite));
  try { motion?.setLite?.(lite); }
  catch { stopMotion(); }
}

for (const button of all("[data-locale]")) {
  button.addEventListener("click", () => {
    if (!Object.hasOwn(catalog, button.dataset.locale)) return;
    locale = button.dataset.locale;
    store(LOCALE_KEY, locale);
    render();
  });
}
byId("office-lite").setAttribute("aria-pressed", String(lite));
byId("office-lite").addEventListener("click", () => setLite(!lite));
byId("refresh").addEventListener("click", refresh);
if (testSeat) document.addEventListener?.("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  // A read initiated before foreground return cannot replace this fresh one.
  generation++;
  checking = false;
  void refresh();
});
window.addEventListener("pagehide", () => {
  generation++;
  checking = false;
  clearTimeout(expiry);
  current = null;
  render();
  stopMotion();
});
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  startMotion();
  void refresh();
});
// The synthetic task, notification and quota cards have no real-seat source.
if (testSeat) document.querySelector(".preview-details")?.setAttribute("hidden", "");
seatAvatars();
startMotion();
void refresh();
