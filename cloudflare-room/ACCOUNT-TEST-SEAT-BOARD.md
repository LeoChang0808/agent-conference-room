# Real-seat Test owner task board（唯讀）

讓既有 Account 的 owner，用既有 cookie 與 workspace membership，唯讀查看綁定到該 workspace 的那一個 real-seat Test room（`office-test-*`/`room-test-*`）目前的 task 與 event 狀態。預設關閉；既有 `/snapshot`、UI、語系與 synthetic preview 都不變。

## 介面

- `src/office-account-test-seat-board.mjs`
  - `createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId, officeId, roomId, now, timeoutMs, enabled })` 回傳 `{ scope, read(tokenHash) }`。`officeId`/`roomId` 只接受 `office-test-*`/`room-test-*`，synthetic 名稱在建構時就丟 TypeError。`enabled !== true` 時 `read` 一律回 `{ available: false }`，不碰資料庫。
  - `projectTestSeatBoard({ taskRows, eventRows, scope })` 沿用 `projectTaskBoard` 的白名單投影，輸出 `{ environment: "test", namespace: "test-seat", tasks, events, truncated }`，不含 `synthetic` 欄位。
- `src/portable-account-server.mjs` 新增選項 `testSeatBoard`（reader），只在提供時掛上 `GET /test-seat/board`；`scope.accountOfficeId` 必須等於 server 的 `officeId`，否則建構失敗。
- `schema/office-account-test-seat-board-postgres.sql` 新增 `account_synthetic.account_test_seat_rooms`：每個 Account office 最多綁一個 real-seat Test room，CHECK 只允許 `office-test-*`/`room-test-*`，外鍵指向 `account_offices`。

## 讀取規則

- 一個 READ ONLY 交易、單一語句，statement/lock timeout 2 秒，拒絕 standby。
- 條件：cookie digest 對到未撤銷、未過期（含 idle）的 session；帳號未撤銷；在 `accountOfficeId` 有未撤銷的 **owner** membership；該 office 的綁定列正好是 reader 設定的 office 與 room。
- 只讀 `room_records` 中該 room 的 `task:` 與 `event:` 列（各取上限加一以判斷 truncated），不讀 seat credential、grant、inbox、audit、idempotency 或 generation。
- 查詢後再以第二次時鐘確認 session 仍有效，房間必須與設定相同。任何失敗、逾時或資料毀損都回 `{ available: false }`。
- HTTP：只接受 GET（其他 405）、Fetch-Metadata 不符 403、帶 body 400、無 cookie 或非 owner 401 `{ available: false }`，忙碌或 reader 丟錯 503。成功回 `{ available: true, board: { environment, namespace, tasks, events, truncated }, checkedAt }`。
- 不回傳 role、grant、bearer、digest 或任何 `synthetic` 宣稱。member、viewer、別的 workspace 的 owner、已撤銷或過期者、以 seat bearer 當 cookie 者，都得到同一個不透明的 401。

## 測試

- `test/office-account-test-seat-board.test.mjs`：設定驗證、預設關閉、SQL 參數與唯讀、投影不洩漏。
- `test/portable-account-server-test-seat-board.test.mjs`：路由預設不存在、owner 只拿到白名單欄位、其他情況 401/403/405/400/503、逾時。
- `test/office-account-test-seat-board-pg.integration.mjs`（需 `ROOM_PG_BIN`）：真實 PostgreSQL，Account 表與 room storage 在同一個 database，假的本機帳號列，task 由真實 P1 operator 與 real-seat gate 寫入。驗證 owner 只看到綁定房間、新寫入立即可見、無機密外洩、其他身分一律 unknown、synthetic room 不能綁定或設定、讀取不寫入。

## 限制

- reader 用一句 SQL 同時讀 Account 表、綁定表與 `room_records`，三者必須在同一個 database。Package A 的 runtime 使用 `office_seat_test`，掛載時要把 Account schema 與綁定表放進同一個 database（或另做拆分），屬於之後的小步驟。
- 綁定列由 operator 另行寫入，本 package 不提供寫入工具。
- 目前只有 JSON 路由，既有 UI 不顯示這塊看板。
- schema 名稱 `account_synthetic` 沿用既有命名，表內資料仍為 Test。
