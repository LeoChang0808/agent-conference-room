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
