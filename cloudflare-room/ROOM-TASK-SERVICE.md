# Room task service（合成、預設關閉）

`src/office-room-task-service.mjs` 把 S1 `room-v2` task model 和 trusted-context gate 放在一處，不依賴任何 backend。規則仍在 task model 與 [storage port](ROOM-STORAGE-PORT.md)，沒有改。

| fixture | store |
|---|---|
| `office-room-task-fixture.mjs`、`office-room-auth-task-fixture.mjs` | Durable Object room |
| `office-room-task-pg-fixture.mjs` | [PostgreSQL adapter](ROOM-STORAGE-PG.md) |

- scope 只給一次，store 由同一組 scope 開出來。pool／storage 由 server 注入。
- gate 只有 `write`、`readTask`、`readEvent`、`readInbox`、`ackInbox`；grant 建立與撤銷只在測試用的 service 上。
- context 只說「呼叫者是誰」。grant 是否有效，由同一個 room 交易內的紀錄決定。
- event、task 狀態、seq、冪等紀錄、inbox、outbox 在同一交易寫入。
- 領域拒絕（版本衝突、payload 不符等）只提交 audit 紀錄。儲存故障什麼都不提交。
- `E_COMMIT_UNKNOWN` 時用同一個請求（同 `eventId`）重送：已提交就回原結果，沒提交就執行一次。

## 只做到持久化

outbox 紀錄停在 `pending`，**沒有任何推送**。派送器、at-least-once、接收端去重、安全的通知 connector 都是後續切片。重啟後的 resync 是客戶端重新讀 inbox。

## 限制

- context source 是合成替身，只在同一個 process 有效；重啟後要重新發。沒有 token、OAuth、session。
- gate 層的拒絕不留 audit、不受 rate limit。
- 沒有 rate gate、stale 期限；limits 是呼叫端給的 fixture 值，不是核定限額。
- 同一房間的所有呼叫（含讀取）依序排隊。

## 測試

```sh
node --test test/office-room-task-pg.test.mjs            # 3，不需資料庫
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-task-pg.integration.mjs   # 9，真 PostgreSQL
```

### S3 端到端合成生命週期

`test/contracts/room-lifecycle-cases.mjs` 把 gate、[outbox](ROOM-OUTBOX.md) push、Dot [execution gate](ROOM-RECOVERY.md) 與兩席 inbox 串成同一個任務：create → ack → start → 自報 → push 失敗 → operator `needs_work` → attempt 2 → push 恢復（只啟動目前的 report）→ Dot 核對 → operator close → 兩席 inbox 分頁、ACK 與重放。每次拒絕都核對主事件流不變、只多一筆對應代碼的 audit；其他情境：撤銷主管席並讓 grant 到期；Grok 與 Claude 各自走自己的任務與 inbox、彼此拒絕，Dot 核對兩者；主管席持有 cursor 時撤銷，資料庫 crash 重啟並重建 server 後，被撤銷者讀取、ACK、重放全被拒，另一席只從未 ACK 的項目續接，start 與核對都不重複。只用既有測試專用 grant 與合成接收端，不改 src，沒有 route、通知或憑證。

```sh
node --test test/office-room-lifecycle.test.mjs             # 4，記憶體（restart 只重建 store）
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-lifecycle-pg.integration.mjs # 5（含父測試），真 PostgreSQL、兩個獨立 pool、immediate stop 重啟
```

PostgreSQL 的前置條件、暫時 cluster 與清理方式見 [ROOM-STORAGE-PG.md](ROOM-STORAGE-PG.md)。

### 觀察到的手動交接（Test、預設關閉）

`src/office-room-observed-handoff.mjs` 是本機 Test 的匯入邊界：Dot 或 operator 在 Duet／Grok 自己的 app 看到的回報，寫進同一個 room 任務板。只有建立 service／gate 時給 `observedHandoffs: true`（限 room-v2 Test）才有兩個事件型別；seat MCP 工具、runtime 與所有 smoke 模式都沒有開，`EVENT_TYPES` 不變。

- **誰寫：** 只有主持方（Dot 或 operator）的 principal，走既有 room 交易與鎖。事件的 actor 永遠是主持方；回報的主管席只是 payload 資料，provenance 固定為 `operator_observed`／`agent_app`／`authenticated: false`，`observer` 必須是寫入者。沒有新的 seat grant，也不冒充任何席次。
- **`handoff.observed`：** `receiptId`（`rcpt-…`）就是 eventId。同樣內容重送回原結果；內容不同回 `E_IDEMPOTENCY_MISMATCH`；同一個 ID 用在別的任務或 attempt 回 `E_RECEIPT_SCOPE`（room 內 `observed-receipt:<id>` 記錄任務、attempt 與 payload SHA-256）。`receiptId` 最長 `maxIdLength - 4`，留給 `acc-` 前綴；更長的在寫入前就回 `E_INVALID_REQUEST`（只留 audit），所以每筆存下的觀察都能被決定。
- **`handoff.accepted`：** 主持方對某一筆觀察的獨立決定。eventId 必須是 `acc-<receiptId>`（每筆觀察只有一個決定），同一 attempt，artifact SHA-256 要相同，自己的 checks 要涵蓋每個驗收條件；`accepted` 需要全部 pass，`rejected` 需要至少一項不是 pass。
- **不動狀態：** 兩種事件都不改任務狀態、不寫 inbox／outbox，所以不會核對、結案或排入任何通知。只有觀察證據的任務要怎麼結案，另外決定。
- **ID 命名空間：** 開啟 `observedHandoffs` 時，新的一般事件（含 `task.created`，不論主管席或主持方）不能用 `rcpt-` 或 `acc-rcpt-` 開頭的 eventId，回 400 `E_RESERVED_EVENT_ID`（只留 audit）；只比對這兩個小寫前綴。檢查在冪等紀錄之後，所以開啟前已存的一般事件照樣可以同內容重送、回原結果，內容不同仍是 `E_IDEMPOTENCY_MISMATCH`。主持方若撞上這種舊紀錄，記錄觀察或決定時回 409 `E_RECEIPT_ID_TAKEN`，不改任何紀錄；用新的 receipt ID 重記同一個交接即可。主管席照舊拿到 `E_IDEMPOTENCY_MISMATCH`。已存的 receipt 不會被同 ID 的一般事件覆寫。關閉 `observedHandoffs` 時行為完全不變。
- **Owner 任務板：** 仍唯讀；allowlist 認得兩種 payload，actor 若是主管席、provenance 被改或 observer 不符，整個任務板顯示無法確認。

```sh
node --test test/office-room-observed-handoff.test.mjs             # 12，記憶體（含 gate 與 owner 任務板投影）
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-observed-handoff-pg.integration.mjs # 11（含父測試），真 PostgreSQL、兩個 pool、immediate stop 重啟
```
