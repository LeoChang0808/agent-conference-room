# 逐席合成憑證與 grant gate（合成、預設關閉）

`src/office-room-seat-credential.mjs`。Leo 於 2027-01-01 02:34（Asia/Taipei）核准的 S3 合成三席獨立範圍。只有 Test、`office-syn-*`／`room-syn-*`；沒有 Worker、新 route、runtime 模式、真憑證、provider 或通知。MCP 工具見 [PORTABLE-OFFICE-TASK-MCP.md](PORTABLE-OFFICE-TASK-MCP.md)。

真席位 Test（`profile: "test-seat"`、`aot_` bearer、外部 checkpoint）見 [ROOM-SEAT-AUTHORITY.md](ROOM-SEAT-AUTHORITY.md)；預設的合成 profile 行為不變。

- `createSyntheticSeatCredentialIssuer(config)`：**只給測試 fixture**。`issue({ seat, grantRef, scopes, ttlMs })`、`revoke({ seat })`。
- `createSeatCredentialTaskGate(config)`：`write`、`readTask`、`readEvent`、`readInbox`、`ackInbox`，各收 `(bearer, input)`；另有 `inspect(bearer)` 給 transport 判斷能否開或沿用 session，不授權任何操作。

`config` 為 `{ openStore, environment, officeId, roomId, now, enabled }`，gate 另需 `limits`（task model 全部限額）、`requestsPerMinute` 與 `cursorTtlMs`。

## Scope

| scope | 操作 |
|---|---|
| `office.task:read` | `readTask`、`readEvent` |
| `office.task:write` | `write` |
| `office.inbox:read` | `readInbox` |
| `office.inbox:ack` | `ackInbox` |

scope 只決定能呼叫哪個操作。角色仍由 task model 決定：Dot 建立（含分派給 Claude／Grok）、核對、退回、關閉、取消；主管席只碰自己被分派的任務、目前 attempt 與自己的 inbox。operator 不能拿 seat 憑證；這裡沒有發 grant 或撤銷 grant 的入口。舊的 `room:read`、`room:submit` 不能放進 seat 憑證，舊會議 bearer 在這裡一律 401。

## 憑證

- bearer 是隨機假值（`syn-seat_` 加 32 bytes base64url），只回給同一程序的合成 client。房間只存 SHA-256 digest。
- 紀錄放在同一個 room 分割區：`seat-credential:<digest>`、`seat-credential-active:<seat>`、`seat-credential-index`、`seat-rate:<seat>`。所以憑證、grant 與任務在同一個交易、同一把 room 鎖下判斷。PG 版落在暫時的合成 `office_synthetic.room_records`；owner 看板的查詢只選 `task:`、`event:`，讀不到這些紀錄。
- 每席每房同時一張。`issue` 在同一交易撤銷前一張，`epoch` 加一。期限 = min(`now + ttlMs`, grant 到期)，`ttlMs` 最多 1 小時；換發不會超過原 grant。
- grant 必須是該席、本房、有效、agent。撤銷或過期的 grant 不能再發。
- `seat-credential-index` 列出本房發過的所有 digest（含已撤銷），每房最多 `MAX_ROOM_CREDENTIALS`（64）張，滿了就不再發。

## 拒絕憑證內容

請求在交給 task model 之前，先複製成純 JSON（accessor、非一般 prototype、非有限數字一律 400 `E_INVALID_REQUEST`，不會執行 getter）。接著在操作交易內、房間鎖下掃描每個字串與 key（含 taskId、eventId 等 ID；只略過 `readInbox.cursor`、`ackInbox.ackCursor`，它們必須是 gate cursor，另外驗證）。符合以下任一就回 400 `E_CREDENTIAL_CONTENT`，整個交易不提交：沒有事件、audit、rate 計數，也不回傳原值。

- 含 `syn-seat_`、`syn-cur_`、`grant-syn-`，或 task model cursor（`ack_`／`page_` 加 UUID），不分大小寫
- 任何 43 字元的 base64url 片段，加上 `syn-seat_` 前綴後的 digest 在本房 index 裡（去掉前綴的 bearer 本體，也包括夾在較長字串中的）
- 任何 64 字元的十六進位片段（不分大小寫）在本房 index 裡

一般內容照常接受，例如別的 SHA-256 雜湊或長度相同的隨機字串。這條規則只在 seat gate；task model 本身不變，經由舊路徑的寫入規則與之前相同。已接受的 key 用含憑證內容的 payload 重送，一樣回 `E_CREDENTIAL_CONTENT`，不會用已存結果回應。

## 判斷順序

1. 同步：功能旗標、bearer 格式、digest。格式錯 401，不開交易。
2. lookup 交易：只用來找出 seat 與 grantRef，不做決定。
3. 操作交易（room 鎖內）：憑證存在、未撤銷、未過期、仍是該席 active 那張、含該操作的 scope；固定一分鐘視窗計數；接著 task model 在同一交易檢查 grant 與角色規則。
4. 輸出移除 `actor.grantRef`。回應不含 bearer、digest 或 grantRef。

| 情況 | 結果 | 寫入 |
|---|---|---|
| 未知、撤銷、換發後舊的、過期的憑證 | 401 `E_UNAUTHENTICATED` | 無 |
| 缺 scope | 403 `E_FORBIDDEN` | 無 |
| 超過每分鐘上限 | 429 `E_RATE_LIMITED` | 無 |
| grant 撤銷或過期 | 403 `E_FORBIDDEN`（task model） | 只有 audit-count |
| 領域拒絕 | 原代碼 | audit（滿了只計 overflow，仍拒絕） |

lookup 之後才撤銷、換發、過期或撤 grant，操作交易一樣拒絕（沒有 resolver-only TOCTOU）。

## Inbox cursor

gate 不把 task model 的 cursor 交出去，改發自己的 `syn-cur_<a|p><position>g<generation>_<mac>`：`a` 是 ack、`p` 是 page，position 是該席 inbox 位置，generation 是該格的世代，mac 是由 bearer、office、room、用途、位置與世代算出的 SHA-256。房間只存一格 `seat-cursor:<seat>:<ack|page>:<position>`，內容是世代、task model cursor、grantRef、憑證 epoch 與到期時間，不存 token。

- 發 cursor 和讀取／ACK 在同一個交易，用同一次時鐘讀數；沒有第二個交易的空窗。
- 同一憑證下，格子還沒到期時重讀會拿到同一個 cursor，到期時間不變；重讀不會延長壽命。
- 格子到期、或憑證換發後再讀，該格世代加一、重新計時，發出新的 cursor；舊 token 的世代不再相符，永遠被拒，不會因重讀而復活。每席紀錄最多是 inbox 位置數的兩倍，世代只覆寫同一格。
- 到期 = min(該世代首次發出時間 + `cursorTtlMs`, 憑證到期)，`cursorTtlMs` 最多 15 分鐘。
- 使用時在操作交易內：mac 不符（別席、換發前、偽造）、用途不符、格子不存在、世代不符、epoch 或 grantRef 不符一律 403 `E_CURSOR_REJECTED`；仍是目前世代但已過期回 409 `E_CURSOR_EXPIRED`。都不寫入。撤銷後先回 401。
- 讀 cursor 欄位之前，整個輸入先複製成純 JSON；getter 不會被執行。未知的 bearer 仍先回 401。
- 過期或換發後以 `cursor: null` 重讀，從最後一次 ACK 之後開始，不跳過未 ACK 的項目。重送相同或較舊的 ACK 不前進。

## 有界的 fixture 值

`requestsPerMinute` 1–60、`maxAuditEntries` 1–500、`ttlMs` 1–3,600,000、`cursorTtlMs` 1–900,000，呼叫端必須明確給值，超過就 TypeError。這是合成 Test fixture，不代表正式政策。

## 限制

- active 指標與 revoked 旗標是雙重檢查；正常寫入路徑下兩者一致，測試沒有單獨覆蓋指標不一致的損毀情況。
- 時鐘由呼叫端注入，沒有防倒退。每個操作交易內，憑證期限、scope 與 rate 視窗用同一次讀數；task model 檢查 grant 時再讀一次，只會更晚、更嚴。
- 只偵測原樣與大小寫變化的 digest、原樣的 bearer 本體；經過編碼（base64、URL 編碼、插入空白或零寬字元）的形式偵測不到。
- 重送已提交的事件會回原結果，但仍要通過當下的憑證、scope、rate 與 grant 檢查；舊 attempt 的新寫入回 `E_STALE_ATTEMPT`。
- lookup 多一次交易（多一次 room 鎖）。
- 沒有清理過期憑證或 rate 紀錄；cursor 格子有上限（inbox 位置數的兩倍），但不清理。
- 只偵測帶 `syn-cur_` 前綴的 gate cursor；去掉前綴的 mac 片段偵測不到（它只對產生它的那張憑證有效）。

## 測試

```sh
node --test test/office-room-seat-credential.test.mjs               # 9，記憶體（restart 只重建 store）
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-seat-credential-pg.integration.mjs   # 11（含父測試），真 PostgreSQL、兩個 pool、immediate stop 重啟、雙 pool 撤銷鎖競態
```
