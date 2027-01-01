# D：source-only durable inbox 待辦訊號（差距分析與最小方案）

原始查閱基準：`feature/docker-structure` @ `720f921`；本修正版 patch 基準 `65e98dc`。本文件只描述現況與最小可實作方案；附帶的 patch 只新增一個**預設關閉、沒有任何 runtime 匯入**的純函式投影與測試，不改 schema、API、工具、scope、runtime、正式資料。**沒有自動喚醒**：首版仍由人手動通知三席各自用自己的憑證 pull。

## 1. 結論（先看這段）

- **任務 handoff 已經有 durable inbox**：每席一個 inbox、游標與 ACK 都在房間交易內，漏看通知時從上次 ACK 重新 pull 就能補回。缺的只是「來源標記」和「一次看完所有待辦」。
- **會議沒有 inbox**：三席要知道「輪到我」只能拿到 requestId 後自己 `office_meeting_read`；Claude／Grok 沒有任何工具能列出房間裡有哪些會議。這是目前真正的缺口，也是手動通知要補的部分。
- **最小方案**：不新增任何記錄，從既有已提交記錄（任務 inbox + N7 會議 thread）即時推導每席的待辦訊號；每個訊號帶 `source: room_committed | fixture | unknown`、穩定的 `signalId`、不帶內容。推導不消耗任何東西，所以重新 pull 一定拿到同一批訊號，直到該席用既有工具真正行動（ACK、提交會議、決議）。
- **本次 patch**：`cloudflare-room/src/office-seat-pending-signals.mjs`（投影）＋ `cloudflare-room/test/office-seat-pending-signals.test.mjs`（10 項）＋本文件。接上 MCP 工具是下一步，屬於 API 表面擴充，需 Leo 另外核准。

## 2. 現有模型摘要（檔案與行號都以 720f921 為準）

### 2.1 任務事件與 inbox（`cloudflare-room/src/office-task-model.mjs`）

| 項目 | 位置 | 內容 |
|---|---|---|
| 事件規則 | L23–40 `RULES` | 每種事件誰能寫、狀態轉移，以及 `requires`（acknowledgement／attention／verification／answer） |
| 觀察交接 | L42–49 `OBSERVED_RULES`；L179–181 provenance | `handoff.observed`／`handoff.accepted` 只有主持方能寫，provenance 固定 `operator_observed`、`authenticated: false`；**不寫 inbox／outbox**（L349） |
| 收件人 | L347–361 `recipientsFor` | 依事件型別與任務決定收件席（含 meeting 產生的 linked task） |
| 寫入 inbox／outbox | L429–440 | 同一交易：`inbox:<席>` 計數器 `{last, delivered, highWater}`、`inbox:<席>:<position>` = `{eventRef, seq, requires}`、`outbox:<seq>:<席>` 停在 `pending` |
| 讀 inbox | L483–495 `readInbox` | `cursor: null` 從 `highWater`（上次 ACK）開始讀，只推進 `delivered`；**沒 ACK 的項目下次還會出現** |
| ACK | L496–505 `ackInbox` | 只有 ACK 會推進 `highWater` |
| 命名空間 | L114–121 `NAMESPACES` | 合成：`office-syn-`／`room-syn-`／`grant-syn-`；真席位 Test：`office-test-`／`room-test-`／`grant-seat-`（只由 seat operator 核發） |

對外工具（`src/office-mcp-gateway.mjs` L71–89）：`office_task_write`、`office_task_read`、`office_event_read`、`office_inbox_read`、`office_inbox_ack`；Dot 另有 `office_task_requests_pending`（L94–97，需 `triageTools: true`）。scope 只有四個（`src/office-room-seat-credential.mjs` L33）：`office.task:read|write`、`office.inbox:read|ack`。

### 2.2 會議 thread（`cloudflare-room/src/office-room-meeting-thread.mjs`）

- L244 `createRoomMeetingThreads`：Dot 開會、三席依 proposal → review → revision 各交一次、Dot 決議；只存在於真席位 Test 房（`office-test-`／`room-test-`）。
- L298 `view`：目前這輪只透露「誰交了」，不透露內容。
- L339 `read` 需要 `requestId`；索引 `meeting-thread-index` 存在但**沒有任何工具讓三席列出**。
- L349–375 `contribute`、L377–402 `decide`：只改 thread 記錄與 log；**不寫 inbox／outbox，不產生任何通知**。
- L129 `readMeetingThread`：完整驗證儲存的 thread（範圍、輪次、log 一致）。
- v2 thread 帶全席 authority pin；core 判斷 `current`／`stale`／`unbound`（L266–286），只有 `current` 才能寫。
- 會議工具（`src/office-meeting-mcp.mjs` L32–57）：`office_meeting_open|read|contribute|decide`，全部要帶 requestId。

### 2.3 既有的通知／提示元件（都預設關閉）

- `ROOM-TASK-SERVICE.md` L17–19：outbox 只做到持久化，重啟後 resync 是客戶端重讀 inbox。
- `ROOM-OUTBOX.md`：派送器只接合成收件端，不喚醒真 agent。
- `OFFICE-MCP-EVENTS*.md`：只給 Dot、只有 `office.completion.ready`、需要 webhook；「2xx 只代表收到，不是叫醒」（DELIVERY 文件開頭），帳號資格與是否真的叫醒都未驗證。
- `src/office-workstream-action-hint.mjs`（N8）：從單一 inbox 項目推導 action hint，只涵蓋 reported／verified／needs_work，不涵蓋會議。
- `src/office-meeting-status.mjs` L92–99：讀不到 core 即時 authority 時標 `unconfirmed`，不當 current。本方案沿用這個原則。

## 3. 差距

| # | 差距 | 影響 | 本方案 |
|---|---|---|---|
| G1 | 會議沒有每席待辦；三席要先知道 requestId | 手動通知必須附 requestId，漏看就卡住 | 從 thread 推導 `meeting_contribution`／`meeting_decision` |
| G2 | 沒有「我現在有哪些待辦」的單一讀法 | 每席要分別讀 inbox、逐一讀會議 | 一次投影兩種來源 |
| G3 | 訊號沒有來源標記 | 合成資料與真席位資料在畫面／回報上可能混淆 | 每個訊號 `source`，fixture 永遠不會變 room_committed |
| G4 | 會議決議後、派工前，Dot 沒有待辦訊號 | Dot 要自己記得 dispatch | **未做**：需要 N3 owner request 狀態，列為未解問題 |
| G5 | owner 待決請求只有 Dot 的 triage 工具 | 已可 pull，非缺口 | 不重複 |
| G6 | 觀察交接（`handoff.observed`）不進 inbox | 正確設計：未驗證的 app 回報不能觸發任何動作 | 不納入；要提示 Dot 作決定需另行設計 |
| G7 | 自動喚醒 | 未驗證 | **不做**；`delivery` 固定 `manual_pull` |

## 4. 最小方案：source-only 待辦訊號

「source-only」＝訊號完全由既有已提交記錄推導，不另存訊號、不新增表格、不寫任何東西。durable 來自原本的記錄：任務 inbox 與會議 thread 本來就在房間交易裡持久化。

### 4.1 輸入（一定要同一個已提交快照）

```
createSeatPendingSignals({ enabled, scope: { environment, officeId, roomId }, recipient: "dot"|"claude"|"grok" })
  .project({
    inbox:    { box, items, events },                                  // 該席的 inbox 計數器、所有未 ACK 項目（最多 50）、對應事件
    meetings: { index, threads: [{ row, authorityStatus, requestOpen }] }   // 每個索引中的會議
  })
```

每列都是 `{ environment, officeId, roomId, record, value }`，由 server 在**同一個房間交易**讀出；`authorityStatus` 是 core 在同一交易的判斷，讀不到就給 `null` 或 `unconfirmed`；`requestOpen` 是 owner request 是否仍待決，不知道就 `null`。scope、收件席都由 server 綁定，不能由請求指定。

### 4.2 輸出

```
{ schema: "ai-office.seat-pending-signals.v1", recipient, delivery: "manual_pull",
  complete, more, counts: { room_committed, fixture, unknown }, signals: [...] }
```

| kind | 欄位 | 何時出現 |
|---|---|---|
| `meeting_contribution` | requestId、phase、version | 會議在某一輪，而該席這輪還沒交 |
| `meeting_decision` | requestId、phase、version | 三輪都交齊、待 Dot 決議（只給 Dot） |
| `task_inbox` | position、seq、taskId、attempt、eventId、type、requires | 該席 inbox 從上次 ACK 之後的每一格 |
| `unreadable` | area（`task_inbox`／`meeting`）、requestId（有的話） | 記錄損毀、不屬於本房、數量對不上 |

不回傳：議題文字、任務標題、payload、會議內容、grant 名稱、ack／page 游標、bearer。來源無法確認的任務項目只回 position、seq、requires，不重複它的事件識別碼。

### 4.3 來源標記規則

| source | 條件 |
|---|---|
| `fixture` | 房間屬合成命名空間（`office-syn-`／`room-syn-`），且各列彼此一致、事件 grant 屬 `grant-syn-`。**永遠不會升為 room_committed** |
| `room_committed` | 房間屬真席位 Test（`office-test-`／`room-test-`），且：任務項目與事件一致、事件 grant 屬 `grant-seat-`；會議是 v2、core 判斷 `current`、owner request 仍待決 |
| `unknown` | 其他一切：事件缺少或對不上（`event_unconfirmed`）、authority 不是 current（含 stale、unbound、unconfirmed、未問、v1 thread，`authority_not_current`）、request 不是確定待決（`request_not_open`）、格式損毀（`malformed`，以 `unreadable` 表示） |

`room_committed` 只代表「與房間內已提交記錄一致」，不代表事件 actor 身分已驗證、grant/席位目前仍有效、快照具最新性、任何 provider／人／agent 已確認或已叫醒。任何 `unknown`（包含缺少／對不上事件、stale／未確認 authority、request 非確定待決）或有未讀取分頁時皆為 `complete: false`；此欄位不是現時權限或 freshness 證明。

### 4.4 重新 pull 語意

- 投影是純函式：同一個已提交狀態永遠得到同一組 `signalId`（由 schema、房間、收件席、種類與識別欄位雜湊，不含 source 與 version）。
- 讀取不消耗任何東西：`office_inbox_read` 只推進 `delivered`，訊號照樣存在；只有該席 `office_inbox_ack` 才會讓任務訊號消失。
- 會議訊號在該席交了這輪、或會議往前走時消失；其他席交件不改變我的訊號 ID。
- 未 ACK 超過 50 格時 `more: true`、`complete: false`；ACK 後下一次 pull 接著出現後面的格子。
- 因此漏掉通知、當機、重開都只需要再 pull 一次；沒有「已通知」狀態會遺失。

### 4.5 授權邊界

- 不新增 scope、工具、路由、記錄、表格；不改 grant、席位、憑證。
- 投影本身不做授權判斷；未來接線時必須沿用既有 gate：讀任務 inbox 需要 `office.inbox:read`，讀會議需要 `office.task:read`，且只投影呼叫者自己的席位（收件席由 gate 判斷的 seat 決定）。
- 訊號不是權限：真正行動仍走 `office_inbox_ack`、`office_meeting_contribute`、`office_meeting_decide`，各自在交易內重新驗證 grant 與 authority。
- 不接 Gmail、Webhook、真實 Agent，不對外連線，不讀 env／檔案／secret。

## 5. 分階段

| 階段 | 內容 | 需要核准 |
|---|---|---|
| P0（本 patch） | 純函式投影＋離線測試，沒有任何 runtime 匯入 | 僅 code review |
| P1 | 唯讀工具 `office_pending_read`：gateway 依既有 scope 組出同一交易的快照，呼叫投影；core 提供 authority 判斷與 request 狀態 | **要**：這是 API 表面擴充（新工具，不新 scope） |
| P2 | 真實 Test 驗證：人手動通知三席「請 pull」；每席 pull → 行動 → 再 pull 確認訊號消失；故意漏通知一次，確認重新 pull 補回 | Leo 安排 |
| 不做 | 自動喚醒、Webhook、Gmail、真實 Agent 連線 | — |

## 6. 測試點

已實作（`node --test cloudflare-room/test/office-seat-pending-signals.test.mjs`，10 項，不需資料庫；任務列由真的 task model 產生，會議列由真的 N7 thread core 產生）：

1. 預設關閉（不讀輸入）；只接受 dot／claude／grok 與明確的合成或真席位 Test 房；production、混用命名空間、多餘欄位都拒絕建構。
2. 合成房：任務訊號標 `fixture`；未 ACK 的 `readInbox` 後重新投影得到同一個 `signalId`；ACK 後消失；輸出不含游標、標題、grant。
3. 真席位房：一致的列標 `room_committed`；事件 grant 換成 `grant-syn-`、事件缺少、eventId 對不上都變 `unknown`（`event_unconfirmed`），且 signalId 不變、不重複事件識別碼。
4. 損毀或不屬本房的 inbox 列（多欄位、別的房、位置顛倒、數量短少、計數器不一致、別席的計數器、假游標、未知 requires、重複事件、缺少會議欄位）都收斂成一個 `unreadable`，`complete: false`，不外洩內容。
5. 未 ACK 超過 50 格：只回 50 格、`more: true`；ACK 後下一次接著回第 51、52 格。
6. 會議：開會後三席各有一個 `room_committed` 的 proposal 待辦；Claude 交件後只有 Claude 的消失、Grok 的 ID 不變；三輪交齊後只有 Dot 有 `meeting_decision`；決議後沒有訊號。
7. 會議：authority 為 stale／unbound／unconfirmed／null、v1 thread 都是 `unknown`（`authority_not_current`）；request 為 false／null 是 `unknown`（`request_not_open`）。
8. 會議：竄改的 thread、缺少 thread、別的房、非法 authority 值、合成房出現會議都收斂成 `unreadable`。
9. 輸出不含議題、標題、grant、游標、bearer；結果深度凍結；輸入不被修改；不同席位同一會議的 signalId 不同。
10. 混合已提交與未知事件：同一批訊號 ID 保持穩定，但 `complete: false`；所有未知 evidence 須重新讀來源。

P1 接線時要加的測試（尚未實作）：

- gateway 只在旗標開啟時列出工具；沒有 `office.inbox:read` 或 `office.task:read` 的席位回 `-32601`／403；收件席只能是 gate 判斷的 seat，參數不能指定。
- 快照與 authority、request 狀態在同一個房間交易讀取；讀取途中撤銷 grant 的情境。
- 真 PostgreSQL（pg／minimal 兩種 driver）：immediate stop 重啟後 signalId 不變；兩個 pool 同時 ACK 與投影。
- 撤銷席位後 pull 被拒；另一席不受影響。
- 真實 Test（P2）：三席手動通知、漏一次通知後重新 pull 補回、回報中明示「手動 pull，非自動喚醒」。

## 7. 未解問題

1. Dot 的「決議後待 dispatch」訊號需要 N3 owner request 的狀態（`decideRequest` 是否已 decided）；要納入就得在同一交易讀 request 表，請決定是否放進 P1。
2. 觀察交接（`handoff.observed`）是否要對 Dot 產生「待你決定接受／拒絕」的訊號？目前刻意不進 inbox；若要，建議仍只給 Dot、來源固定 `unknown`。
3. 舊的合成會議服務（`office-room-meeting-service.mjs`，`meeting-state` 記錄）不在本方案；合成房的會議目前一律視為沒有。
4. 來源標示已改為 `room_committed` ／ `fixture` ／ `unknown`，避免暗示外部確認；P1 接線仍必須獨立處理授權及 freshness。
5. 50 格上限沿用 gateway 的 inbox 分頁上限；是否需要另一個數值請確認。
6. P1 的 authority 判斷：core 的 `authorityStatus` 目前是 thread core 內部函式；接線時要由 core 在同一交易提供，gateway 端不能自行判斷。
