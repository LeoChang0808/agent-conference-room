// 本機隔離的合成三席房間。只用記憶體，不開 socket、不讀環境變數或檔案、不碰任何帳號或 provider。
//
// 真模組（不改動，直接 import）：
//   office-room-storage-port      房間分區與紀錄格式檢查
//   office-room-meeting-thread    提案／審查／修訂／Dot 決議
//   office-room-meeting-dispatch  決議 → 工作分派（同一交易、恰好一次）
//   office-task-model（經 office-room-task-service）
//                                 會議連結任務的建立、執行、回報、獨立驗證、結案、inbox 通知
//   office-room-outbox            合成房間的推送通知、失敗重試
//
// 模擬（fixture 自己扮演，結果一律是 simulated 證據）：
//   席位 gate（inspect／authority）  真系統是 P1 seat credential gate＋PostgreSQL checkpoint
//   席位 grant 紀錄                   真系統只由 seat operator 發出；這裡直接寫入記憶體分區
//   N3 owner request 表（requestOpen／decideRequest）
//   推送收件端（createSyntheticRecipientSink 或一個故意失敗的收件端）
//   「重啟」＝只保留已提交紀錄、重建所有伺服器端物件
import { createMemoryTransactionFixture } from "../../cloudflare-room/src/office-task-model.mjs";
import { createRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-port.mjs";
import { createRoomMeetingThreads, readCurrentMeetingDecisionForDispatch, readMeetingThread }
  from "../../cloudflare-room/src/office-room-meeting-thread.mjs";
import { createMeetingDispatch } from "../../cloudflare-room/src/office-room-meeting-dispatch.mjs";
import { createRoomTaskService } from "../../cloudflare-room/src/office-room-task-service.mjs";

export const SEATS = Object.freeze(["dot", "claude", "grok"]);
export const PHASES = Object.freeze(["proposal", "review", "revision"]);
export const ROOM = Object.freeze({ environment: "test", officeId: "office-test-e2e-synthetic", roomId: "room-test-e2e-synthetic" });
export const OTHER_ROOM = Object.freeze({ environment: "test", officeId: "office-test-e2e-synthetic", roomId: "room-test-e2e-other" });
export const START = Date.parse("2030-01-01T00:00:00Z");
export const HOUR = 3600000;
export const RW = Object.freeze(["office.task:read", "office.task:write"]);
// Fixture 值，不是核准的正式限制。
export const TASK_LIMITS = Object.freeze({ maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000,
  maxPageSize: 50, maxAuditEntries: 500 });

const meetingRecordCheck = (value, partition, id) => readMeetingThread(value, partition, id) === value;

/**
 * 一個房間世界。所有「伺服器端」物件都可以用 rebuild() 換新；restart() 只留已提交資料。
 * owner request 表（N3 替身）放在同一個記憶體模擬的帳號側，restart 時一併保留。
 */
export function createWorld({ room = ROOM, faults = {} } = {}) {
  let memory = createMemoryTransactionFixture();
  let account = { pending: new Set(), decisions: new Map() };
  const clock = { value: START };
  const now = () => clock.value;
  // 席位 gate 替身：bearer 只是記憶體裡的不透明字串，不是 token。
  const seatsByBearer = new Map();
  let generation = 1;
  const epochs = { dot: 1, claude: 1, grok: 1 };

  // faults 只給自我測試用，正常執行永遠是空物件。
  const live = seat => seat && (faults.ignoreRevocation || !seat.revoked) && now() < seat.expiresAt;
  const inspect = async bearer => {
    const seat = seatsByBearer.get(bearer);
    if (!live(seat) || seat.room !== room.roomId) return null;
    return { seat: seat.seat, scopes: [...seat.scopes] };
  };
  const authority = async () => ({ generation, epochs: Object.fromEntries(SEATS.map(seat => [seat,
    [...seatsByBearer.values()].some(entry => entry.seat === seat && entry.room === room.roomId && live(entry)) ? epochs[seat] : null])) });

  const openPort = (scope = room) => createRoomStoragePort({ storage: memory, ...scope, enabled: true,
    meetingRecordCheck, meetingTaskRecords: true });

  /** 一次房間交易：meeting thread、dispatch 與任務模型共用同一個 roomTx。 */
  const runInRoom = (work, scope = room) => openPort(scope).transaction(async roomTx => {
    const decisionsCopy = new Map(account.decisions);
    const tx = {
      get: roomTx.get, put: roomTx.put, inspect, authority, roomTx,
      requestOpen: async id => account.pending.has(id) && !decisionsCopy.has(id),
      // N3 decide 函式的替身：同一請求同一 planHash 回 replayed，不同則 conflict。
      decideRequest: async ({ requestId, planHash, taskIds }) => {
        if (!account.pending.has(requestId)) return { outcome: "not_found" };
        const found = faults.forgetDecisions ? undefined : decisionsCopy.get(requestId);
        if (found) return found.planHash === planHash ? { outcome: "replayed", taskIds: found.taskIds, decidedAt: found.decidedAt }
          : { outcome: "conflict" };
        decisionsCopy.set(requestId, { planHash, taskIds: [...taskIds], decidedAt: now() });
        return { outcome: "decided", taskIds, decidedAt: now() };
      },
      // P1 gate 內部 createMeetingTask 的替身外殼：裡面是真的任務模型與真的決議證明。
      createMeetingTask: async (bearer, input, heldTx) => {
        const who = seatsByBearer.get(bearer);
        if (!live(who) || who.seat !== "dot") throw Object.assign(new Error("E_FORBIDDEN"), { code: "E_FORBIDDEN", status: 403 });
        const proofTx = { get: heldTx.get, inspect, authority };
        const initial = await readCurrentMeetingDecisionForDispatch({ scope: room, requestId: input.requestId, bearer, tx: proofTx });
        const model = createRoomTaskService({ ...room, now, limits: TASK_LIMITS, enabled: true, namespace: "test-seat",
          meetingTasks: true, meetingOnlyCreation: true,
          openStore: () => ({ transaction: step => step(heldTx) }),
          meetingDecisionReader: async (inner, id) => {
            if (inner !== heldTx || id !== input.requestId) throw Object.assign(new Error("E_FORBIDDEN"), { code: "E_FORBIDDEN", status: 403 });
            return readCurrentMeetingDecisionForDispatch({ scope: room, requestId: id, bearer, tx: proofTx, expected: initial });
          } });
        return model.createMeetingTask(principalOf(who), input);
      },
    };
    const result = await work(tx);
    account = { pending: account.pending, decisions: decisionsCopy };
    return result;
  });

  function principalOf(entry) {
    return { ...room, grantRef: entry.grantRef, kind: "agent", seat: entry.seat };
  }

  /** 伺服器端物件：每次 rebuild 都是新的實例，就像重啟後的伺服器。 */
  function servers() {
    return {
      threads: createRoomMeetingThreads({ runInRoom, ...room, now, enabled: true, authorityRequired: true }),
      dispatch: createMeetingDispatch({ runInRoom, ...room, enabled: true }),
      tasks: createRoomTaskService({ ...room, now, limits: TASK_LIMITS, enabled: true, namespace: "test-seat",
        meetingTasks: true, meetingOnlyCreation: true, openStore: scope => openPort(scope) }),
    };
  }

  const world = {
    room, clock, account: () => account, snapshot: () => memory.snapshot(),
    ...servers(),
    bearers: {},
    /** 虛構席位：在 gate 替身登記 bearer，並在房間寫入對應的 grant 紀錄（fixture 限定）。 */
    async seat(seat, { name = seat, scopes = RW, expiresAt = now() + 12 * HOUR, inRoom = room } = {}) {
      const bearer = `fixture-bearer-${name}-${seatsByBearer.size + 1}`;
      const grantRef = `grant-seat-e2e-${name}`;
      seatsByBearer.set(bearer, { seat, scopes, expiresAt, revoked: false, grantRef, room: inRoom.roomId });
      if (inRoom.roomId === room.roomId) {
        await openPort().transaction(async tx => {
          if (await tx.get("grant:" + grantRef) === undefined) await tx.put("grant:" + grantRef, { kind: "agent", seat, expiresAt, revoked: false });
        });
      }
      world.bearers[name] = bearer;
      return bearer;
    },
    principal: name => principalOf(seatsByBearer.get(world.bearers[name])),
    async revoke(name) {
      const entry = seatsByBearer.get(world.bearers[name]);
      entry.revoked = true;
      await openPort().transaction(async tx => {
        const grant = await tx.get("grant:" + entry.grantRef);
        await tx.put("grant:" + entry.grantRef, { ...grant, revoked: true });
      });
    },
    bumpEpoch(seat) { epochs[seat] += 1; },
    openRequest(requestId) { account.pending.add(requestId); },
    /** 像當機重啟：只有已提交的房間紀錄與 owner request 表留下，伺服器端物件全部重建。 */
    async restart() {
      const committed = memory.snapshot();
      memory = createMemoryTransactionFixture();
      await memory.transaction(async tx => { for (const [key, value] of Object.entries(committed)) await tx.put(key, value); });
      account = { pending: new Set(account.pending), decisions: new Map(account.decisions) };
      Object.assign(world, servers());
    },
    rebuild() { Object.assign(world, servers()); },
    runInRoom,
  };
  return world;
}
