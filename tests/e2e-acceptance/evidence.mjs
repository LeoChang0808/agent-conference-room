// 三席端到端驗收的證據分級。只做判定，不讀網路、不讀憑證、不寫任何檔案。
//
// 這個工具不能驗證真 provider 連線。它只有兩種自己的結論：
//   "simulated"  本機隔離 fixture 裡的虛構席位、模擬 gate 或模擬收件端跑出來的結果。
//   真連線狀態   永遠是 "unknown"（not-verified）。沒有任何輸入能把它變成 verified。
//
// 外部聲明（--external-claims）只是別人寫的 JSON，屬於 attestation，不是驗證：
//   "external-claim-unverified"  單筆格式完整、沒被任何規則拒絕的外部聲明。只顯示「有人聲明、未驗證」。
//   "rejected"   格式不完整、來源不明、只有 transport ACK、像憑證、時間在未來或不合因果、
//                跨席或重複使用同一個 ID、與合成證據或席位角色矛盾的聲明。
// 只要檔案裡有一筆因重用、時間或矛盾被拒，整份檔案判為 rejected，任何一席都不顯示 claimed。
// 不論聲明內容如何，正式 gate（--require-real）一律拒絕。

export const EVIDENCE = Object.freeze({ SIMULATED: "simulated", CLAIM: "external-claim-unverified", REJECTED: "rejected" });
export const SEATS = Object.freeze(["dot", "claude", "grok"]);
export const AREAS = Object.freeze(["meeting", "dispatch", "execution", "notification", "reconnect", "isolation"]);

export const CLAIM_TRANSPORTS = Object.freeze(["mcp-oauth", "dot-local-bridge", "connector-edge"]);
// 會議與任務的因果順序。同一席的時間必須照這個順序不遞減。
const MEETING_ORDER = Object.freeze(["proposal", "review", "revision", "decision"]);
const TASK_ORDER = Object.freeze(["task.acknowledged", "task.started", "task.reported", "task.verified", "task.closed"]);
// 只代表「讀過／收過」，不足以說明這一席有參與。
const PASSIVE = Object.freeze(["inbox.read", "inbox.ack", "reconnect"]);
const ACTIONS = Object.freeze([...MEETING_ORDER, ...TASK_ORDER, ...PASSIVE]);
const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CREDENTIAL = /(?:\bBearer\s+\S{8,}|\b(?:sk-|xai-|gh[pousr]_)[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|access_token|refresh_token)/i;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
// 聲明層級的角色矛盾：決議與結案只有 Dot 能做。
const ROLE_RULES = Object.freeze({ decision: seat => seat === "dot", "task.closed": seat => seat === "dot" });
// 出現任一個就整份檔案作廢。
const TAINTING = new Set(["ref-reused", "future-time", "non-causal-order", "contradicts-synthetic-evidence", "role-contradiction"]);

/** 一筆本工具自己跑出的檢查。evidence 只能是 simulated。 */
export function simulatedCheck({ id, area, title, ok, detail = "" }) {
  if (typeof id !== "string" || !AREAS.includes(area) || typeof title !== "string" || typeof ok !== "boolean") {
    throw new TypeError("檢查需要 id、area、title 與布林結果");
  }
  return Object.freeze({ id, area, title, result: ok ? "pass" : "fail", evidence: EVIDENCE.SIMULATED, detail: String(detail) });
}

const verdict = (index, seat, action, evidence, reason) => Object.freeze({ index, seat, action, evidence, reason });

/** 單筆格式檢查。回傳 verdict，不回傳原始欄位。 */
function recordShape(record, index, nowMs) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) return verdict(index, null, null, EVIDENCE.REJECTED, "not-an-object");
  let text;
  try { text = JSON.stringify(record); } catch { return verdict(index, null, null, EVIDENCE.REJECTED, "not-json"); }
  if (CREDENTIAL.test(text)) return verdict(index, null, null, EVIDENCE.REJECTED, "credential-like-content");
  const seat = SEATS.includes(record.seat) ? record.seat : null;
  const action = ACTIONS.includes(record.action) ? record.action : null;
  const no = reason => verdict(index, seat, action, EVIDENCE.REJECTED, reason);
  if (!seat || !action) return no("seat-or-action-missing");
  if (record.synthetic === true || record.source === "fixture" || record.source === "simulated") return no("marked-synthetic");
  if (record.source !== "provider") return no("source-not-provider");
  if (!CLAIM_TRANSPORTS.includes(record.transport)) return no("transport-not-allowed");
  if (record.transportAckOnly === true) return no("transport-ack-only");
  if (typeof record.providerEventRef !== "string" || !REF.test(record.providerEventRef) ||
    typeof record.committedRef !== "string" || !REF.test(record.committedRef) ||
    typeof record.observedAt !== "string" || !Number.isFinite(Date.parse(record.observedAt))) return no("provenance-incomplete");
  if (Date.parse(record.observedAt) > nowMs + CLOCK_SKEW_MS) return no("future-time");
  if (ROLE_RULES[action] && !ROLE_RULES[action](seat)) return no("role-contradiction");
  return verdict(index, seat, action, EVIDENCE.CLAIM, "format-ok");
}

/**
 * 整份外部聲明的判定。records 是已解析的陣列；syntheticMarkers 是本次合成執行用過的 ID 片段
 * （房間、請求、任務、grant、fixture bearer），出現在聲明的 ref 裡就代表拿模擬資料冒充。
 * 回傳 { status, records, seats }。status 只可能是 none / claimed-unverified / rejected。
 */
export function judgeExternalClaims(records, { now = Date.now(), syntheticMarkers = [] } = {}) {
  if (!Array.isArray(records) || records.length === 0) return Object.freeze({ status: "none", records: [], seats: seatClaims([]) });
  let judged = records.map((record, index) => recordShape(record, index, now));
  const reject = (index, reason) => {
    const old = judged[index];
    if (old.evidence === EVIDENCE.CLAIM) judged[index] = verdict(index, old.seat, old.action, EVIDENCE.REJECTED, reason);
  };
  // 與合成證據矛盾：ref 裡有本次合成執行的 ID。
  const markers = syntheticMarkers.filter(marker => typeof marker === "string" && marker.length >= 6).map(marker => marker.toLowerCase());
  judged.forEach((entry, index) => {
    if (entry.evidence !== EVIDENCE.CLAIM) return;
    const refs = [records[index].providerEventRef, records[index].committedRef].join(" ").toLowerCase();
    if (markers.some(marker => refs.includes(marker))) reject(index, "contradicts-synthetic-evidence");
  });
  // 重用：同一個 providerEventRef 或 committedRef 出現兩次以上（跨席或同席），全部拒絕。
  for (const field of ["providerEventRef", "committedRef"]) {
    const seen = new Map();
    records.forEach((record, index) => {
      if (judged[index].seat === null || typeof record?.[field] !== "string") return;
      seen.set(record[field], [...(seen.get(record[field]) ?? []), index]);
    });
    for (const indexes of seen.values()) if (indexes.length > 1) indexes.forEach(index => reject(index, "ref-reused"));
  }
  // 因果順序：同一席在同一條順序上，後面的動作時間不能早於前面的動作。
  for (const seat of SEATS) for (const order of [MEETING_ORDER, TASK_ORDER]) {
    const mine = judged.map((entry, index) => ({ entry, index, at: Date.parse(records[index]?.observedAt) }))
      .filter(({ entry }) => entry.evidence === EVIDENCE.CLAIM && entry.seat === seat && order.includes(entry.action));
    for (const a of mine) for (const b of mine) {
      if (order.indexOf(a.entry.action) < order.indexOf(b.entry.action) && a.at > b.at) {
        reject(a.index, "non-causal-order");
        reject(b.index, "non-causal-order");
      }
    }
  }
  const tainted = judged.some(entry => TAINTING.has(entry.reason));
  if (tainted) judged = judged.map(entry => entry.evidence === EVIDENCE.CLAIM
    ? verdict(entry.index, entry.seat, entry.action, EVIDENCE.REJECTED, "file-tainted") : entry);
  const seats = seatClaims(judged);
  const anyClaim = Object.values(seats).some(seat => seat.claim === "claimed-unverified");
  return Object.freeze({ status: tainted ? "rejected" : anyClaim ? "claimed-unverified" : "rejected", records: judged, seats });
}

/** 每一席：真連線永遠 unknown；外部聲明最多是 claimed-unverified，且要有實際參與的動作，不能只有 inbox 讀取。 */
function seatClaims(judged) {
  return Object.fromEntries(SEATS.map(seat => {
    const claims = judged.filter(entry => entry.seat === seat && entry.evidence === EVIDENCE.CLAIM);
    const active = claims.filter(entry => !PASSIVE.includes(entry.action));
    return [seat, { connectivity: "unknown",
      claim: active.length > 0 ? "claimed-unverified" : claims.length > 0 ? "passive-only" : "none",
      claimedActions: [...new Set(claims.map(entry => entry.action))].sort(),
      rejected: judged.filter(entry => entry.seat === seat && entry.evidence === EVIDENCE.REJECTED).length }];
  }));
}

/** 總結：模擬檢查、真連線（永遠 not-verified）、外部聲明（只顯示，不計分）三欄分開。 */
export function summarize(checks, claims = judgeExternalClaims([])) {
  for (const check of checks) {
    if (check.evidence !== EVIDENCE.SIMULATED) throw new TypeError("本工具的檢查只能是 simulated：" + check.id);
  }
  const failed = checks.filter(check => check.result !== "pass");
  const byArea = Object.fromEntries(AREAS.map(area => {
    const mine = checks.filter(check => check.area === area);
    return [area, { total: mine.length, passed: mine.filter(check => check.result === "pass").length }];
  }));
  return Object.freeze({
    simulated: { total: checks.length, passed: checks.length - failed.length, failed: failed.map(check => check.id), byArea,
      verdict: failed.length === 0 ? "synthetic-pass" : "synthetic-fail" },
    realProvider: { verdict: "not-verified", seats: Object.fromEntries(SEATS.map(seat => [seat, { connectivity: "unknown" }])),
      note: "本工具無法驗證真 provider 連線；模擬結果與外部聲明都不算。" },
    externalClaims: { status: claims.status, seats: claims.seats,
      note: "外部聲明是 attestation，未經驗證，不計入任何通過判定。" },
  });
}
