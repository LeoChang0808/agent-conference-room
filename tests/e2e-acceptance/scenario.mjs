// 三席端到端驗收情境：會議提案／審查／修訂／決議 → 分派 → 執行回報與獨立驗證 → 通知 → 斷線重連。
// 每一項檢查都是 simulated 證據（見 evidence.mjs）；這裡沒有任何真 provider。
import { isDeepStrictEqual } from "node:util";
import { createMemoryTransactionFixture } from "../../cloudflare-room/src/office-task-model.mjs";
import { createRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-port.mjs";
import { createRoomTaskService } from "../../cloudflare-room/src/office-room-task-service.mjs";
import { createRoomOutboxDispatcher, createSyntheticRecipientSink } from "../../cloudflare-room/src/office-room-outbox.mjs";
import { createMeetingDispatch, dispatchPlanFor, dispatchTasksOf } from "../../cloudflare-room/src/office-room-meeting-dispatch.mjs";
import { simulatedCheck } from "./evidence.mjs";
import { createWorld, HOUR, OTHER_ROOM, PHASES, ROOM, SEATS, START, TASK_LIMITS } from "./fixture.mjs";

export const REQUEST = "5e0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
// 本次合成執行用到的 ID 片段。外部聲明的 ref 裡出現這些，就是拿模擬資料冒充真紀錄。
export const SYNTHETIC_MARKERS = Object.freeze([REQUEST, ROOM.officeId, ROOM.roomId, OTHER_ROOM.roomId,
  "office-syn-e2e", "room-syn-e2e", "grant-seat-e2e", "grant-syn-", "fixture-bearer", "syn-delivery"]);
const acceptance = [{ id: "c1", check: "A fictional check", evidence: "Inline fictional evidence" }];
const stream = (id, owner, verifier, extra = {}) => ({ id, owner, verifier, title: "Synthetic " + id, acceptance, ...extra });
// 三個工作流：Dot 協調、Dot 底下 Codex 實作（不是第四席）、Claude 自己負責的一項。每項由另一席獨立驗證。
export const PLAN = Object.freeze([
  stream("ws-coord", "dot", "claude"),
  stream("ws-impl", "dot", "grok", { delegate: "codex" }),
  stream("ws-lead", "claude", "dot"),
]);
const CONTENT = {
  proposal: seat => ({ text: `${seat} synthetic proposal`, evidence: `${seat} fictional evidence`, uncertainty: `${seat} open doubt` }),
  review: seat => ({ reviews: SEATS.filter(other => other !== seat).map(of => ({ of, text: `${seat} reviews ${of}` })) }),
  revision: seat => ({ text: `${seat} synthetic revision`, unresolved: seat === "grok" ? ["Fictional naming preference"] : [] }),
};
const DECISION = { requestId: REQUEST, summary: "Synthetic plan: Dot coordinates, Codex implements under Dot, Claude leads one item",
  evidence: [{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "revision" }, { seat: "grok", phase: "review" }],
  workstreams: PLAN };
const report = { checklist: [{ criterionId: "c1", selfReported: "pass", inlineEvidence: "Fictional inline note" }], limitations: [] };
const verification = (reportEventId, result = "pass") => ({ schema: "ai-office.verification.v1", synthetic: true, reportEventId,
  checks: [{ criterionId: "c1", result, method: "Independent fictional inspection" }] });
const write = (taskId, attempt, eventId, expectedVersion, type, payload = {}) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt, eventId, expectedVersion, type, payload });
const code = promise => promise.then(() => "ok", error => error?.code ?? error?.message ?? String(error));
const taskIdOf = ordinal => `tr-${REQUEST}-${ordinal}`;

let worldOptions = {};
async function seatedWorld() {
  const w = createWorld(worldOptions);
  for (const seat of SEATS) await w.seat(seat);
  w.openRequest(REQUEST);
  return w;
}
async function meetingThrough(w, last = "revision") {
  await w.threads.open(w.bearers.dot, { requestId: REQUEST, agenda: "Plan a fictional synthetic request" });
  for (const phase of PHASES.slice(0, PHASES.indexOf(last) + 1)) for (const seat of SEATS) {
    await w.threads.contribute(w.bearers[seat], { requestId: REQUEST, phase, content: CONTENT[phase](seat) });
  }
}
const plannedTasks = w => dispatchTasksOf(dispatchPlanFor(REQUEST, DECISION_FROM(w)));

/** 執行整個情境，回傳 simulated 檢查清單。不丟例外；失敗寫進 detail。 */
export async function runScenario({ log = () => {}, fixtureFaults } = {}) {
  // fixtureFaults 只給自我測試：故意弄壞 fixture，確認檢查真的會失敗。
  worldOptions = fixtureFaults ? { faults: fixtureFaults } : {};
  const checks = [];
  let stop = false;
  async function check(id, area, title, body) {
    if (stop) { checks.push(simulatedCheck({ id, area, title, ok: false, detail: "skipped: an earlier required step failed" })); return; }
    let ok = false, detail = "";
    try { const out = await body(); ok = out === true; detail = typeof out === "string" ? out : ok ? "" : "check returned " + String(out); }
    catch (error) { detail = error?.code ? `${error.code}: ${error.message}` : String(error?.stack ?? error); }
    checks.push(simulatedCheck({ id, area, title, ok, detail }));
    log(`${ok ? "PASS" : "FAIL"} [simulated] ${id} ${title}${detail && !ok ? " — " + detail : ""}`);
    return ok;
  }
  const required = ok => { if (ok === false) stop = true; };

  // 隔離：執行期間任何 fetch 呼叫都算失敗。只攔 fetch，不攔 node:http／net 等其他途徑。
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error("Network is not allowed in the offline acceptance run"); };
  try {
    const w = await seatedWorld();

    // ── 會議 ─────────────────────────────────────────────
    required(await check("meeting.open", "meeting", "Dot 開會；非 Dot 或未開的 owner request 被拒", async () => {
      if (await code(w.threads.open(w.bearers.claude, { requestId: REQUEST, agenda: "x" })) !== "E_FORBIDDEN") return "non-Dot open not refused";
      const unknown = "11111111-1111-4111-8111-111111111111";
      if (await code(w.threads.open(w.bearers.dot, { requestId: unknown, agenda: "x" })) !== "E_UNKNOWN_REQUEST") return "unknown request not refused";
      const opened = await w.threads.open(w.bearers.dot, { requestId: REQUEST, agenda: "Plan a fictional synthetic request" });
      return opened.phase === "proposal" && opened.authorityStatus === "current";
    }));
    required(await check("meeting.proposal.blind", "meeting", "提案輪盲提交：晚到席位顯示 pending，同輪他席內容不外洩", async () => {
      for (const seat of ["claude", "grok"]) await w.threads.contribute(w.bearers[seat], { requestId: REQUEST, phase: "proposal", content: CONTENT.proposal(seat) });
      const seen = await w.threads.read(w.bearers.grok, { requestId: REQUEST });
      if (seen.phase !== "proposal") return "phase advanced before Dot";
      if (!isDeepStrictEqual(seen.submitted, ["claude", "grok"])) return "pending seat not visible";
      if (Object.hasOwn(seen.contributions, "proposal")) return "current-round content disclosed";
      const done = await w.threads.contribute(w.bearers.dot, { requestId: REQUEST, phase: "proposal", content: CONTENT.proposal("dot") });
      return done.phase === "review";
    }));
    required(await check("meeting.proposal.immutable", "meeting", "同席重複不同內容、越階提交被拒，不寫入", async () => {
      const before = w.snapshot();
      const changed = await code(w.threads.contribute(w.bearers.claude, { requestId: REQUEST, phase: "proposal", content: { ...CONTENT.proposal("claude"), text: "changed" } }));
      const early = await code(w.threads.contribute(w.bearers.claude, { requestId: REQUEST, phase: "revision", content: CONTENT.revision("claude") }));
      const replay = await w.threads.contribute(w.bearers.claude, { requestId: REQUEST, phase: "proposal", content: CONTENT.proposal("claude") });
      return changed === "E_ALREADY_SUBMITTED" && early === "E_WRONG_PHASE" && replay.replayed === true && isDeepStrictEqual(w.snapshot(), before);
    }));
    required(await check("meeting.review", "meeting", "審查輪：每席審另外兩席，看得到完整提案", async () => {
      const packet = await w.threads.read(w.bearers.claude, { requestId: REQUEST });
      if (Object.keys(packet.contributions.proposal).sort().join() !== "claude,dot,grok") return "completed proposals not visible";
      let last;
      for (const seat of SEATS) last = await w.threads.contribute(w.bearers[seat], { requestId: REQUEST, phase: "review", content: CONTENT.review(seat) });
      return last.phase === "revision";
    }));
    required(await check("meeting.revision", "meeting", "修訂輪：三席完成後進入待決議", async () => {
      let last;
      for (const seat of SEATS) last = await w.threads.contribute(w.bearers[seat], { requestId: REQUEST, phase: "revision", content: CONTENT.revision(seat) });
      return last.phase === "awaiting_decision";
    }));
    required(await check("meeting.decision", "meeting", "只有 Dot 可決議；決議引用三席、保留異議；重放相同、改內容衝突", async () => {
      if (await code(w.threads.decide(w.bearers.grok, DECISION)) !== "E_FORBIDDEN") return "non-Dot decision not refused";
      const decided = await w.threads.decide(w.bearers.dot, DECISION);
      const seats = new Set(decided.decision.evidence.map(entry => entry.seat));
      if (seats.size !== 3) return "decision does not cite all three seats";
      if (!decided.decision.unresolved.some(entry => entry.seat === "grok" && entry.items.length === 1)) return "unresolved dissent dropped";
      const replay = await w.threads.decide(w.bearers.dot, DECISION);
      const conflict = await code(w.threads.decide(w.bearers.dot, { ...DECISION, summary: "A different plan" }));
      return replay.replayed === true && conflict === "E_DECISION_CONFLICT";
    }));
    await check("meeting.cross-room", "isolation", "別房間的席位讀不到本房會議", async () => {
      const outsider = await w.seat("claude", { name: "claude-elsewhere", inRoom: OTHER_ROOM });
      return await code(w.threads.read(outsider, { requestId: REQUEST })) === "E_FORBIDDEN";
    });

    // ── 分派 ─────────────────────────────────────────────
    let dispatched;
    required(await check("dispatch.atomic", "dispatch", "Dot 依決議一次分派三個穩定任務 ID，owner／verifier 與決議一致", async () => {
      const tasks = plannedTasks(w);
      dispatched = await w.dispatch.dispatch(w.bearers.dot, { requestId: REQUEST, tasks });
      const ids = dispatched.tasks.map(task => task.taskId);
      const expected = [1, 2, 3].map(taskIdOf);
      const owners = dispatched.tasks.map(task => `${task.assignee}/${task.verifier}`);
      return dispatched.replayed === false && isDeepStrictEqual(ids, expected) &&
        isDeepStrictEqual(owners, ["dot/claude", "dot/grok", "claude/dot"]);
    }));
    required(await check("dispatch.replay", "dispatch", "同一分派重送：回同樣 ID、不新增任何紀錄", async () => {
      const before = w.snapshot();
      const again = await w.dispatch.dispatch(w.bearers.dot, { requestId: REQUEST, tasks: plannedTasks(w) });
      return again.replayed === true && isDeepStrictEqual(again.tasks, dispatched.tasks) && isDeepStrictEqual(w.snapshot(), before);
    }));
    await check("dispatch.refusals", "dispatch", "非 Dot、計畫不符、直接 task.created 都被拒且不寫入", async () => {
      const before = w.snapshot();
      const tasks = plannedTasks(w);
      const wrongActor = await code(w.dispatch.dispatch(w.bearers.claude, { requestId: REQUEST, tasks }));
      const mismatch = await code(w.dispatch.dispatch(w.bearers.dot, { requestId: REQUEST, tasks: tasks.slice(0, 2) }));
      const direct = await code(w.tasks.write(w.principal("dot"), write("t-direct", 1, "e0", 0, "task.created",
        { title: "Direct", assignee: "claude", acceptance, dependsOn: [] })));
      const sameAudit = Object.keys(w.snapshot()).filter(key => !key.includes(":audit")).every(key => isDeepStrictEqual(w.snapshot()[key], before[key]));
      return wrongActor === "E_FORBIDDEN" && mismatch === "E_PLAN_MISMATCH" && direct === "E_MEETING_ONLY_CREATION" && sameAudit
        ? true : `wrongActor=${wrongActor} mismatch=${mismatch} direct=${direct} sameExceptAudit=${sameAudit}`;
    });
    await check("dispatch.rollback", "dispatch", "第一筆任務寫入後故障、或提交前席位權限變動：整批回滾", async () => {
      const fault = await seatedWorld(), stale = await seatedWorld();
      for (const world of [fault, stale]) {
        await meetingThrough(world);
        await world.threads.decide(world.bearers.dot, DECISION);
      }
      const faulty = createMeetingDispatch({ runInRoom: fault.runInRoom, ...fault.room, enabled: true,
        faults: { afterTask: ordinal => { if (ordinal === 1) throw Object.assign(new Error("E_FAULT"), { code: "E_FAULT" }); } } });
      const before = fault.snapshot();
      const tasks = dispatchTasksOf(dispatchPlanFor(REQUEST, DECISION_FROM(fault)));
      const faultCode = await code(faulty.dispatch(fault.bearers.dot, { requestId: REQUEST, tasks }));
      const faultClean = isDeepStrictEqual(fault.snapshot(), before) && fault.account().decisions.size === 0;
      stale.bumpEpoch("grok");
      const staleBefore = stale.snapshot();
      const staleCode = await code(stale.dispatch.dispatch(stale.bearers.dot, { requestId: REQUEST, tasks }));
      const staleClean = isDeepStrictEqual(stale.snapshot(), staleBefore) && stale.account().decisions.size === 0;
      return faultCode === "E_FAULT" && faultClean && staleCode === "E_MEETING_AUTHORITY_STALE" && staleClean
        ? true : `fault=${faultCode}/${faultClean} stale=${staleCode}/${staleClean}`;
    });

    // ── 執行、回報、獨立驗證 ─────────────────────────────
    const events = {};
    const run = async (seat, taskId, attempt, eventId, version, type, payload) => {
      const out = await w.tasks.write(w.principal(seat), write(taskId, attempt, eventId, version, type, payload));
      events[`${taskId}:${eventId}`] = out.event.seq;
      return out;
    };
    required(await check("execution.report", "execution", "各負責席 ack／start／report；Dot 的 Codex 項目只能標 codex", async () => {
      for (const [seat, ordinal, extra] of [["dot", 1, {}], ["dot", 2, { subAgentLabel: "codex" }], ["claude", 3, {}]]) {
        const id = taskIdOf(ordinal);
        await run(seat, id, 1, "ack", 1, "task.acknowledged", extra);
        await run(seat, id, 1, "start", 2, "task.started", extra);
        await run(seat, id, 1, "report", 3, "task.reported", { ...report, ...extra });
      }
      const fourthSeat = await code(w.tasks.write(w.principal("dot"), write(taskIdOf(1), 1, "note", 4, "progress.posted",
        { done: "x", current: "y", nextCheckpoint: "z", subAgentLabel: "gpt-extra" })));
      return fourthSeat === "E_FORBIDDEN" ? true : "a non-codex sub-agent label on a Dot task was accepted: " + fourthSeat;
    }));
    await check("execution.visibility", "execution", "無關席位讀不到別人的任務", async () =>
      await code(w.tasks.readTask(w.principal("grok"), { taskId: taskIdOf(3) })) === "E_FORBIDDEN");
    required(await check("execution.verify", "execution", "只有指定 verifier 能驗證；自驗、錯 report、未驗證結案被拒；退回後第二次嘗試再驗證", async () => {
      const self = await code(w.tasks.write(w.principal("claude"), write(taskIdOf(3), 1, "self", 4, "task.verified", verification("report"))));
      const wrongVerifier = await code(w.tasks.write(w.principal("grok"), write(taskIdOf(1), 1, "v", 4, "task.verified", verification("report"))));
      const wrongReport = await code(w.tasks.write(w.principal("claude"), write(taskIdOf(1), 1, "v", 4, "task.verified", verification("nope"))));
      if (self !== "E_FORBIDDEN" || wrongVerifier !== "E_FORBIDDEN" || wrongReport !== "E_REPORT_MISMATCH") return `self=${self} wrongVerifier=${wrongVerifier} wrongReport=${wrongReport}`;
      await run("claude", taskIdOf(1), 1, "verify", 4, "task.verified", verification("report"));
      // Grok 退回 Codex 項目：attempt 2 重做、重報，再驗證。
      const back = await run("grok", taskIdOf(2), 1, "rework", 4, "task.needs_work", { reason: "Fictional gap", reportEventId: "report",
        checks: verification("report", "fail").checks });
      if (back.task.attempt !== 2 || back.task.state !== "needs_work") return "rework did not advance the attempt";
      await run("dot", taskIdOf(2), 2, "ack2", 5, "task.acknowledged", { subAgentLabel: "codex" });
      await run("dot", taskIdOf(2), 2, "start2", 6, "task.started", { subAgentLabel: "codex" });
      await run("dot", taskIdOf(2), 2, "report2", 7, "task.reported", { ...report, subAgentLabel: "codex" });
      await run("grok", taskIdOf(2), 2, "verify2", 8, "task.verified", verification("report2"));
      const unverifiedClose = await code(w.tasks.write(w.principal("dot"), write(taskIdOf(3), 1, "close", 4, "task.closed", {})));
      if (unverifiedClose !== "E_INVALID_TRANSITION") return "closing an unverified task was not refused: " + unverifiedClose;
      await run("dot", taskIdOf(3), 1, "verify", 4, "task.verified", verification("report"));
      return true;
    }));
    required(await check("execution.close", "execution", "Dot 在獨立驗證後結案", async () => {
      for (const [ordinal, attempt, version] of [[1, 1, 5], [2, 2, 9], [3, 1, 5]]) {
        await run("dot", taskIdOf(ordinal), attempt, "close", version, "task.closed", {});
      }
      const states = await Promise.all([1, 2, 3].map(async ordinal => (await w.tasks.readTask(w.principal("dot"), { taskId: taskIdOf(ordinal) })).state));
      return states.every(state => state === "closed") ? true : "states " + states.join(",");
    }));

    // ── 通知（inbox 與推送）─────────────────────────────
    const inboxBefore = {};
    required(await check("notification.inbox", "notification", "每席 inbox 收到自己該處理的事件，需要回應的項目標對；ACK 後不重複", async () => {
      for (const seat of SEATS) {
        const page = await w.tasks.readInbox(w.principal(seat), { cursor: null, limit: 50 });
        inboxBefore[seat] = page.items.length;
        if (page.items.length === 0) return seat + " inbox empty";
        const last = page.items.at(-1);
        const ack = await w.tasks.ackInbox(w.principal(seat), { ackCursor: last.ackCursor });
        if (ack.pending !== 0) return seat + " still pending after ack";
        const again = await w.tasks.readInbox(w.principal(seat), { cursor: null, limit: 50 });
        if (again.items.length !== 0) return seat + " re-delivered after ack";
      }
      // 驗證要求只給指定 verifier：Claude 驗證任務 1，所以 Claude 的 inbox 有 requires=verification。
      const snap = w.snapshot();
      const requires = seat => Object.entries(snap).filter(([key]) => new RegExp(`:inbox:${seat}:\\d+$`).test(key)).map(([, value]) => (value.value ?? value).requires);
      return requires("claude").includes("verification") && requires("grok").includes("verification") && requires("dot").includes("verification")
        ? true : "verification requests missing";
    }));
    await check("notification.outbox-records", "notification", "每則 inbox 事件都有對應的待推送 outbox 紀錄", async () => {
      const snap = Object.keys(w.snapshot());
      for (const seat of SEATS) {
        const inbox = snap.filter(key => new RegExp(`:inbox:${seat}:\\d+$`).test(key)).length;
        const outbox = snap.filter(key => new RegExp(`:outbox:\\d+:${seat}$`).test(key)).length;
        if (inbox !== outbox) return `${seat}: inbox ${inbox} vs outbox ${outbox}`;
      }
      return true;
    });
    await check("notification.push-retry", "notification", "合成房間推送：收件端失敗會重試，恢復後恰好送達一次", pushScenario);

    // ── 斷線重連 ─────────────────────────────────────────
    const committed = w.snapshot();
    required(await check("reconnect.restart", "reconnect", "重啟後（只剩已提交資料、伺服器物件全換）會議、任務、inbox 狀態一致", async () => {
      await w.restart();
      if (!isDeepStrictEqual(w.snapshot(), committed)) return "restart changed committed data";
      const thread = await w.threads.read(w.bearers.claude, { requestId: REQUEST });
      const task = await w.tasks.readTask(w.principal("claude"), { taskId: taskIdOf(3) });
      const inbox = await w.tasks.readInbox(w.principal("claude"), { cursor: null, limit: 50 });
      return thread.phase === "decided" && task.state === "closed" && inbox.items.length === 0;
    }));
    await check("reconnect.replay", "reconnect", "重連後重送已提交的寫入：回原事件，不產生新序號", async () => {
      const before = w.snapshot();
      const again = await w.tasks.write(w.principal("dot"), write(taskIdOf(1), 1, "close", 5, "task.closed", {}));
      const dispatchAgain = await w.dispatch.dispatch(w.bearers.dot, { requestId: REQUEST, tasks: plannedTasks(w) });
      return again.event.seq === events[`${taskIdOf(1)}:close`] && dispatchAgain.replayed === true && isDeepStrictEqual(w.snapshot(), before);
    });
    await check("reconnect.revoked-and-reseated", "reconnect", "撤銷的席位被拒；重新授權後接續同一 inbox，不重複", async () => {
      await w.revoke("grok");
      const refused = await code(w.tasks.readInbox(w.principal("grok"), { cursor: null, limit: 50 }));
      const threadRefused = await code(w.threads.read(w.bearers.grok, { requestId: REQUEST }));
      await w.seat("grok", { name: "grok-2" });
      const page = await w.tasks.readInbox(w.principal("grok-2"), { cursor: null, limit: 50 });
      return refused === "E_FORBIDDEN" && threadRefused === "E_FORBIDDEN" && page.items.length === 0
        ? true : `refused=${refused} thread=${threadRefused} items=${page.items.length}`;
    });
    await check("reconnect.expired", "reconnect", "過期的席位被拒；新授權可重新讀取", async () => {
      w.clock.value = START + 13 * HOUR;
      const expired = await code(w.tasks.readTask(w.principal("claude"), { taskId: taskIdOf(3) }));
      await w.seat("claude", { name: "claude-2" });
      const task = await w.tasks.readTask(w.principal("claude-2"), { taskId: taskIdOf(3) });
      return expired === "E_FORBIDDEN" && task.state === "closed";
    });

    // ── 隔離 ─────────────────────────────────────────────
    await check("isolation.partition", "isolation", "所有寫入都在合成 Test 分區內", async () => {
      const prefix = `office:v2:test:${w.room.officeId}:${w.room.roomId}:`;
      const keys = Object.keys(w.snapshot());
      return keys.length > 0 && keys.every(key => key.startsWith(prefix));
    });
    await check("isolation.credential-content", "isolation", "像憑證的內容不能寫進任務", async () => {
      const fresh = await seatedWorld();
      await meetingThrough(fresh);
      await fresh.threads.decide(fresh.bearers.dot, DECISION);
      await fresh.dispatch.dispatch(fresh.bearers.dot, { requestId: REQUEST, tasks: dispatchTasksOf(dispatchPlanFor(REQUEST, DECISION_FROM(fresh))) });
      const leak = await code(fresh.tasks.write(fresh.principal("claude"), write(taskIdOf(3), 1, "ack", 1, "task.acknowledged",
        { note: "Bearer " + "x".repeat(24) })));
      return leak === "E_CREDENTIAL_CONTENT";
    });
    // 只攔 globalThis.fetch；不是完整的對外連線（egress）證明。
    await check("isolation.no-fetch", "isolation", "執行期間沒有 fetch 呼叫（不是完整 egress 證明）", async () => fetchCalls === 0);
  } finally {
    globalThis.fetch = realFetch;
  }
  return checks;
}

function DECISION_FROM(world) {
  const key = Object.keys(world.snapshot()).find(name => name.endsWith(":meeting-thread:" + REQUEST));
  return world.snapshot()[key].value.decision;
}

/** 合成房間（office-syn-*）的推送通知：失敗 → 重試 → 送達一次；重啟後不重送。 */
async function pushScenario() {
  let memory = createMemoryTransactionFixture();
  const clock = { value: START };
  const scope = { environment: "test", officeId: "office-syn-e2e", roomId: "room-syn-e2e" };
  const openStore = () => s => createRoomStoragePort({ storage: memory, ...s });
  const base = () => ({ openStore: openStore(), ...scope, now: () => clock.value, enabled: true });
  const service = createRoomTaskService({ ...base(), limits: TASK_LIMITS });
  const dot = await service.putGrant({ grantRef: "grant-syn-dot", kind: "agent", seat: "dot", expiresAt: START + HOUR });
  await service.putGrant({ grantRef: "grant-syn-claude", kind: "agent", seat: "claude", expiresAt: START + HOUR });
  await service.write(dot, write("t-push", 1, "e0", 0, "task.created", { title: "Synthetic push", assignee: "claude", acceptance, dependsOn: [] }));
  const push = () => ({ ...base(), recipient: "claude", grantRef: "grant-syn-claude",
    limits: { batchSize: 50, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000 } });
  const sink = () => createSyntheticRecipientSink(push());
  const down = await createRoomOutboxDispatcher(push()).runOnce(() => { throw new Error("Synthetic recipient down"); });
  if (!(down.length === 1 && down[0].state === "retry")) return "first failure not marked retry: " + JSON.stringify(down);
  const up = await createRoomOutboxDispatcher(push()).runOnce(message => sink().receive(message));
  if (!(up.length === 1 && up[0].state === "delivered")) return "recovery not delivered: " + JSON.stringify(up);
  const duplicate = await sink().receive({ deliveryId: `syn-delivery:${scope.officeId}:${scope.roomId}:claude:1`, position: 1, seq: 1 });
  if (duplicate.duplicate !== true) return "duplicate receipt not detected";
  // 重啟：新記憶體只含已提交紀錄，新 dispatcher 不重送。
  const committed = memory.snapshot();
  memory = createMemoryTransactionFixture();
  await memory.transaction(async tx => { for (const [key, value] of Object.entries(committed)) await tx.put(key, value); });
  const after = await createRoomOutboxDispatcher(push()).runOnce(message => sink().receive(message));
  return after.length === 0 ? true : "re-delivered after restart: " + JSON.stringify(after);
}
