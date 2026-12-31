"use strict";

const byId = id => document.getElementById(id);
const phases = ["proposal", "review", "revision"];
const seats = [["dot", "Dot"], ["claude", "Claude Duet"], ["grok", "Grok Bot"]];
const text = {
  zh: {
    badge: "Docker Test · 合成資料", title: "AI 辦公室", refresh: "重新讀取", meeting: "會議進度", task: "任務與通知",
    unavailable: "無法確認狀態", checking: "正在讀取", instance: "本次讀取", unknown: "未知", criteria: "驗收項目數",
    state: "任務狀態", notification: "通知狀態", noTask: "目前無指定任務",
    boundary: "真實 Agent 連線與額度未知。動畫只示意合成會議階段。",
    proposal: "提案", review: "審查", revision: "修訂", awaiting_human: "等待人工決策", closed: "已關閉", idle: "未開啟",
    approved: "已核准", pending: "待核准", revoked: "已撤銷", expired: "已到期", not_requested: "未申請",
    assigned: "已指派", acknowledged: "已確認", in_progress: "進行中", blocked: "受阻", reported: "已回報",
    verified: "已驗收", needs_work: "需修正", cancelled: "已取消", not_applicable: "不適用",
    waiting: "等待合成通知", received: "合成通知已收到", ready: "合成驗收已就緒",
  },
  en: {
    badge: "Docker Test · Synthetic data", title: "AI Office", refresh: "Refresh", meeting: "Meeting progress", task: "Task and notification",
    unavailable: "Status unavailable", checking: "Reading snapshot", instance: "Read from", unknown: "Unknown", criteria: "Acceptance criteria",
    state: "Task state", notification: "Notification", noTask: "No designated task",
    boundary: "Real agent connections and quotas are unknown. Animation illustrates the synthetic meeting phase.",
    proposal: "Proposal", review: "Review", revision: "Revision", awaiting_human: "Awaiting human decision", closed: "Closed", idle: "Not open",
    approved: "Approved", pending: "Pending", revoked: "Revoked", expired: "Expired", not_requested: "Not requested",
    assigned: "Assigned", acknowledged: "Acknowledged", in_progress: "In progress", blocked: "Blocked", reported: "Reported",
    verified: "Verified", needs_work: "Needs work", cancelled: "Cancelled", not_applicable: "Not applicable",
    waiting: "Waiting for synthetic notification", received: "Synthetic notification received", ready: "Synthetic acceptance ready",
  },
};

let locale = "zh", current = null, checking = false, expiry;
const tr = key => Object.hasOwn(text[locale], key) ? text[locale][key] : text[locale].unknown;
let motion = null, generation = 0;

function startMotion() {
  try {
    motion = globalThis.OfficeMotion?.create(document.querySelector(".scene > svg"));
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

function entries(id, list) {
  const nodes = list.flatMap(([label, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = label;
    dd.textContent = String(value);
    return [dt, dd];
  });
  byId(id).replaceChildren(...nodes);
}

function render() {
  document.documentElement.lang = locale === "zh" ? "zh-Hant" : "en";
  document.title = tr("title");
  for (const [id, key] of [["badge", "badge"], ["title", "title"], ["refresh", "refresh"], ["meeting-heading", "meeting"],
    ["task-heading", "task"], ["boundary", "boundary"]]) byId(id).textContent = tr(key);
  for (const language of ["zh", "en"]) byId(language).setAttribute("aria-pressed", String(locale === language));
  const room = current?.meeting, task = current?.task;
  const phase = room ? room.open || room.phase === "closed" ? room.phase : "idle" : null;
  byId("phase").textContent = tr(phase ?? "unknown");
  byId("instance").textContent = current
    ? `${tr("instance")} ${current.instance} · ${new Date(current.checkedAt).toLocaleString(document.documentElement.lang)}`
    : tr(checking ? "checking" : "unavailable");
  const stage = byId("svg-stage");
  if (stage) stage.textContent = tr(phase ?? "unknown");
  entries("rounds", phases.map(key => [tr(key), room ? `${room.counts[key]} / 3` : tr("unknown")]));
  entries("seats", seats.map(([key, label]) => [label, tr(room?.seats[key] ?? "unknown")]));
  entries("task", task ? [[tr("state"), tr(task.state)], [tr("criteria"), task.criteria], [tr("notification"), tr(task.notification)]]
    : [[tr("state"), tr(current ? "noTask" : "unknown")]]);
  try { motion?.setPhase(phase); }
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
    if (requestGeneration === generation) { checking = false; render(); }
  }
}
for (const language of ["zh", "en"]) byId(language).addEventListener("click", () => { locale = language; render(); });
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
startMotion();
void refresh();
