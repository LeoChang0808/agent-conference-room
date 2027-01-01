# Poll recovery 與模擬的 acceptance execution gate（合成、預設關閉）

`src/office-room-recovery.mjs`，只給 Dot。沒有 Worker、route、provider 或憑證；**不喚醒也不執行任何東西**。

- `createDotReportRecovery(config).reconcile()`
- `createDotExecutionGate(config).prepare()`
- `createDotRecoveryProbe(config).pending()`：唯讀，給 worker 的 [hint 模式](ROOM-WORKER.md#hint-模式與-post-commit-kick預設關閉)。回 `null` 或 recovery 游標之後最新一格的 `{ deliveryId, seq }`；不寫入，所以不會產生 receipt、start 或 ready。

`config` 為 `{ openStore, environment, officeId, roomId, grantRef, now, limits: { batchSize }, enabled }`。房間與 grant 由 server 固定，呼叫不帶參數。回傳 `{ seqs, more }`。

## 語意

| | push（`sink.receive`） | poll recovery |
|---|---|---|
| 依據 | 投遞訊息（只是提示） | 持久 inbox，不看 dispatch 狀態 |
| 投遞期限 | 過期就拒絕 | 沒有期限；仍有效的 report 照樣接受 |
| grant 撤銷／到期 | 拒絕 | 拒絕 |
| receipt 與 start | 共用同一段 `accept()` | 同左 |

「仍有效」= task 狀態是 `reported`，且 `reportEventId`、`attempt` 與該事件相同。

兩條路都在 room 交易內寫，所以並行、重送、commit 回覆遺失都只有一份 receipt 和 start。recovery 不讀也不改 `ackInbox` 進度：讀過不等於接受。

gate 之後在同一交易內重新檢查 grant 和 task，才寫 `ready:<task>:<attempt>:<eventId>`。已決定或被取代的工作不寫。尚未被接受的 report 會讓游標停在它前面。

## 游標

`recovery-cursor:dot`、`execution-cursor:dot` 各記最後一格的 `position` 與 `seq`，與該批寫入同一交易。每次只複核錨點一格：序號要相同，且該格確實已處理完。缺紀錄和 `null` 分開：`null` 是損毀。

## 限制

- 錨點只有一格。游標被改到另一個看起來完整的位置、或資料庫被還原時，偵測不到更早被略過的格子。restore epoch 未做。
- 任何損毀讓該批停住，需人工處理。
- marker 寫入後才撤銷或取代，marker 不會消失。真正執行的元件開始前必須自己再檢查；本片沒有這個元件，也沒有「已執行／完成」狀態。
- 沒有排程器、退避或喚醒。誰、多久呼叫 `reconcile()`／`prepare()` 未定，所以沒有任何時間上的保證。
- inbox 與 marker 只增不減，沒有清理。

## 測試

```sh
node --test test/office-room-recovery.test.mjs             # 14，記憶體
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-recovery-pg.integration.mjs # 14（含父測試），真 PostgreSQL、兩個獨立 pool
```
