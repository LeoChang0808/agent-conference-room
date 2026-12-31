# Outbox 派送與接收端去重（合成、預設關閉）

`src/office-room-outbox.mjs` 用既有的 room-v2 [storage port](ROOM-STORAGE-PORT.md) 把 outbox 紀錄派送到一個合成的接收端。沒有 Worker、route、provider、憑證或網路；**不會喚醒任何真的 agent**。

`createRoomOutboxDispatcher(config)`、`createSyntheticRecipientSink(config)`，`config` 為 `{ openStore, environment, officeId, roomId, recipient, grantRef, now, limits, enabled }`。房間與收件者在建立時由 server 固定，呼叫時不能指定。

## 流程

1. 一個 report commit 時，task model 在同一交易寫入 event、inbox、outbox。
2. `claim()`：單一交易內檢查 grant，從游標後最多掃 `batchSize` 格 inbox。每格必須有一致的 event、idem、outbox。可領的格子寫入 lease 與 attempt token。
3. `runOnce(deliver)` 在交易**外**呼叫 `deliver({ deliveryId, position, seq })`。成功就 `ack`，失敗就 `release`。
4. sink `receive(message)`：單一交易內再檢查 grant，從房間重讀事件，寫 receipt；Dot 收到仍待驗收的 report 時，同時寫唯一的 `start:` marker。
5. `ack`：必須完整匹配派送 ID、位置、序號、attempt、token，首次確認還需要有效 lease 與 receipt。相同 tuple 可重送已完成的 ACK。

`deliveryId` = `syn-delivery:<office>:<room>:<recipient>:<seq>`，重送不變。

## 新增的 record 名稱

| 名稱 | 內容 |
|---|---|
| `dispatch-cursor:<recipient>` | 前面已結束的 inbox 格數 |
| `dispatch:<seq>:<recipient>` | `leased`／`delivered`／`dead`、attempt、token、lease 期限 |
| `receipt:<seq>:<recipient>` | 接收端收據 |
| `start:<task>:<attempt>:<eventId>` | acceptance task 開始 marker |

S1 的 `outbox:` 紀錄不改，狀態維持 `pending`；派送狀態另存。

## 保證與邊界

- 投遞至少一次。receipt 與 start marker 在 room 交易內各最多一份。
- 放棄（`attempts`、`expired`）只停止推送；事件仍在 inbox，由定期 poll 取得。**poll 路徑沒有接到 sink**，被放棄的 report 不會自動產生 start marker。
- 讀到損毀紀錄時，該交易停止且不寫入。非零游標每次僅驗證錨點一格，核對已提交事件與終態 dispatch，`delivered` 另需 receipt。任意資料庫損毀或還原可能影響更早的位置，單一錨點無法證明整段前綴完整。還原世代（restore epoch）留待後續。
- report 重送若已有 receipt 且該次 report 仍待驗收，須有同一交易留下的 start marker。已決定或被取代的 report 可沒有 marker，但存在時仍核對其身分、範圍、序號、派送 ID 與 receipt 時間。這些紀錄只代表合成接收端已寫入，未驗證真實 provider callback。
- 同一批前面的 lease 未結束時，游標不前進，後面超出 `batchSize` 的格子要等。
- grant 在 `claim` 與 `receive` 各檢查一次；`ack`、`release` 只是記帳，不再檢查。

**無法避免的 in-flight 邊界：**
- `claim` 之後、`receive` 之前撤銷：`receive` 拒絕。
- `receive` commit 之後撤銷：marker 已存在。實際執行 acceptance 的元件開始前必須自己再檢查授權，本片沒有這個元件。
- 真 provider 一旦送出訊息就收不回；這裡沒有真 provider。
- lease 過期後舊 worker 仍可能送達。sink 以 receipt 去重；舊 lease 的 ACK 被拒。若該格已因次數用盡標為 `dead`，遲到的送達仍可能在期限內寫入 receipt，紀錄停在 `dead`。

## 未做

排程器（誰、多久跑一次哪些房間）、重試退避（`release` 後立即可再領）、dead letter 查詢、清理舊紀錄、真 provider callback、MCP route、通知 connector。limits 是呼叫端給的 fixture 值，不是核定限額。

## 測試

共用情境在 `test/contracts/room-outbox-cases.mjs`，時鐘由測試控制。

```sh
node --test test/office-room-outbox.test.mjs             # 19，記憶體
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-outbox-pg.integration.mjs # 19（含父測試），真 PostgreSQL、兩個獨立 pool
```

PostgreSQL 前置條件見 [ROOM-STORAGE-PG.md](ROOM-STORAGE-PG.md)。
