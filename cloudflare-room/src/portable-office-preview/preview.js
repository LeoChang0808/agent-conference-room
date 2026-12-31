"use strict";

// Docker preview controller for the legacy approved Office scene (baseline
// d87eb0e). It reads only this origin's /snapshot. Agent discussion content is
// never shown or translated; the page labels everything as synthetic.
const byId = id => document.getElementById(id);
const agents = [["GPT", "dot"], ["Claude", "claude"], ["Grok", "grok"]];
const quotaSeats = [["dot", "Dot"], ["claude", "Claude Duet"], ["grok", "Grok Bot"]];
const phases = ["proposal", "review", "revision"];
const LOCALE_KEY = "tri-agent-room.locale", LITE_KEY = "tri-agent-room.office-lite";

// Keys shared with the legacy UI copy their legacy values verbatim from
// locales/messages.json (checked by test/portable-office-legacy-scene.test.mjs).
// "preview.*" keys exist only here, so synthetic data is never called real.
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
    "preview.boundary": "真實 Agent 連線與額度未知。動畫只示意合成會議階段。",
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
    "preview.boundary": "Real agent connections and quotas are unknown. Animation illustrates the synthetic meeting phase.",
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
const tr = (key, args = {}) => {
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
  if (source.dataset) source.dataset.source = room ? "cloud" : "unavailable";
  for (const [agent, seat] of agents) {
    const state = room?.seats?.[seat] ?? "unknown";
    const row = byId("seat-" + agent);
    if (row.dataset) row.dataset.state = state;
    byId("state-" + agent).textContent = tr(seatLabels[state] ?? "common.unknown");
    try { motion?.setAvatarState?.(agent, state); }
    catch { stopMotion(); }
  }
  byId("instance").textContent = current
    ? `${tr("instance")} ${current.instance} · ${new Date(current.checkedAt).toLocaleString(locale === "en" ? "en-GB" : "zh-TW", { hour12: false })}`
    : tr(checking ? "checking" : "unavailable");
  entries(byId("task"), task ? [[tr("state"), tr(task.state)], [tr("criteria"), task.criteria], [tr("notification"), tr(task.notification)]]
    : [[tr("state"), tr(current ? "noTask" : "unknown")]]);
  quotaCards(current?.quota);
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
  clearTimeout(expiry);
  render();
  try {
    const response = await fetch("/snapshot", { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(2500) });
    if (response.ok) {
      const data = await response.json();
      if (requestGeneration === generation && data.available === true) {
        current = data;
        expiry = setTimeout(() => { current = null; render(); }, 15000);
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
seatAvatars();
startMotion();
void refresh();
