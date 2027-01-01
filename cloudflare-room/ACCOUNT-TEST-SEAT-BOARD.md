# Real-seat Test owner task board（唯讀）

讓既有 Account 的 owner，用既有 cookie 與 workspace membership，唯讀查看綁定到該 workspace 的那一個 real-seat Test room（`office-test-*`/`room-test-*`）目前的 task 與 event 狀態。預設關閉；既有 `/snapshot`、UI、語系與 synthetic preview 都不變。

## 介面

- `src/office-account-test-seat-board.mjs`
  - `createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId, officeId, roomId, now, timeoutMs, enabled })` 回傳 `{ scope, read(tokenHash) }`。`officeId`/`roomId` 只接受 `office-test-*`/`room-test-*`，synthetic 名稱在建構時就丟 TypeError。`enabled !== true` 時 `read` 一律回 `{ available: false }`，不碰資料庫。
  - `projectTestSeatBoard({ taskRows, eventRows, scope })` 沿用 `projectTaskBoard` 的白名單投影，輸出 `{ environment: "test", namespace: "test-seat", tasks, events, truncated }`，不含 `synthetic` 欄位。
- `src/portable-account-server.mjs` 新增選項 `testSeatBoard`（reader），只在提供時掛上 `GET /test-seat/board`；`scope.accountOfficeId` 必須等於 server 的 `officeId`，否則建構失敗。
- `schema/office-account-test-seat-board-postgres.sql` 新增 `account_synthetic.account_test_seat_rooms`：每個 Account office 最多綁一個 real-seat Test room，每個 real-seat room 也最多屬於一個 Account office（`UNIQUE (environment, office_id, room_id)`），CHECK 只允許 `office-test-*`/`room-test-*`，外鍵指向 `account_offices`。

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

## 接入既有 Account／Office 頁面（預設關閉）

### 明確的 migration 與綁定（`src/office-account-test-seat-setup.mjs`）

三個都是 operator 手動呼叫的單一交易，沒有任何 server、runtime 或 Worker 匯入這個模組，也都不建立、修改或授予帳號、membership、session、座席憑證或房間 grant。

1. `migrateTestSeatBoard({ pool })`：在**已經有** `account_synthetic` Account 表與 `office_synthetic.room_records` 的同一個 database 裡，套用 `schema/office-account-test-seat-board-postgres.sql`。缺任一者回 `E_PREREQUISITE`，什麼都不建。表已存在時逐項比對欄位型別、collation、NOT NULL 與六條具名約束，必須完全一致（`present`），多一條、少一條或可為 NULL 都回 `E_UNEXPECTED_SHAPE`。第一版（沒有房間唯一鍵）的表是唯一可升級的舊形狀：沒有任何房間被綁兩次才加上唯一鍵（`upgraded`）；有重複就回 `E_DUPLICATE_ROOM`，不刪除、不改綁、不加鍵，留給人處理。用 advisory lock 與 5 秒 statement/lock timeout。不下 GRANT：runtime 的 DB 角色對新表只需要 `SELECT`，由 operator 依既有權限慣例另外設定。
2. `bindTestSeatRoom({ pool, environment: "test", accountOfficeId, officeId, roomId })`：Account office 必須已存在（否則 `E_NO_ACCOUNT_OFFICE`）；房間必須是 P1 operator 已 `init` 過的 real-seat Test 房（`seat-generation` 紀錄存在，否則 `E_NO_REAL_SEAT_ROOM`）；只看存在與否，不讀任何座席值。已綁同一間回 `present`；已綁別間回 `E_BOUND_ELSEWHERE`；房間已屬於別的 Account office 回 `E_ROOM_BOUND_ELSEWHERE`（資料庫唯一鍵也擋）。不會改綁，改綁需要人工處理。表不是目前形狀時回 `E_MIGRATION_REQUIRED`。synthetic 名稱在參數驗證就被拒。
3. `checkTestSeatBinding(...)`：唯讀、不需 session，回 `{ bound }`；只有綁定列存在、且 P1 房的 `seat-generation` 仍在時才是 `true`。表不是目前形狀時丟 `E_MIGRATION_REQUIRED`。給啟動時的健康檢查：server 設定的 office 與 room 必須正好是綁定的那一對，否則不要啟動。

### Server 與頁面

- `createPortableAccountServer({ uiPreview: true, officeShell: true, testSeatBoard })` 時，Office 頁 `/` 的 `<body>` 會帶 `data-board-source="test-seat"`，頁面改讀 `/test-seat/board`，不讀 `/snapshot`。沒有 `testSeatBoard` 時頁面與之前逐字相同（模板只多一個 body 佔位，關閉時還原成 `<body>`）。
- **不與合成資料混用：** 提供 `testSeatBoard` 時若同時有合成 Google／Email 登入、合成 `ownerSnapshot` 或頭像，建構直接丟 TypeError。所以 real-seat 資料不可能透過假登入取得，也不會和合成會議放在同一頁。
- **`/account`：** 顯示「本機 Test。這裡不提供任何登入……帳號工作區仍是合成資料。」，有「前往辦公室」連結，沒有任何登入入口；`/auth/google/*`、`/auth/email/*` 都是 404。
- **畫面：** 沿用同一個場景、動畫、精簡模式、重新整理與 `EN / 中`。會議區顯示「會議狀態未接入這個 Test」並維持未知（頭像只做 idle）；合成任務卡與額度卡隱藏。任務區標示「Test 真實座席 · 只讀 · 不是正式環境」，所有原本的「合成」標籤在這個模式下改用 `preview.testSeat.*` 文案，不會出現「合成」也不會出現「真實進度」。未登入、非 owner、讀取失敗、namespace 不符或資料毀損都顯示「無法確認，不代表沒有任務」；15 秒過期規則不變。

### 給 Package A 的接縫（A 只需要接線，不需要改這些檔案）

在 A 的 runtime（`ops/seat-test-runtime/`，本 package 不碰）掛載時：

1. 同一個 PostgreSQL database 要同時有 room storage、`office-account-read-postgres.sql` 與綁定表（A 目前用 `office_seat_test`，就在那裡套 Account schema 後跑 `migrateTestSeatBoard`）。
2. operator 依序：`operator.init()`（P1）→ 建 Account office 與 owner（另外核准的步驟，本 package 不做）→ `bindTestSeatRoom`。
3. 啟動時 `checkTestSeatBinding` 必須回 `bound: true`，否則不啟動。
4. `createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId, officeId, roomId, now, enabled: true })`。
5. `createPortableAccountServer({ enabled: true, uiPreview: true, officeShell: true, scope: { officeId: accountOfficeId, roomId: <Account 工作區 room> }, testSeatBoard: reader, reader, refresher, logouter, sceneSvg })`，**不要**傳 `googleLogin`、`emailLogin`、`ownerSnapshot`、`dotPng`。listener 只綁 127.0.0.1，不發布 host port。
6. 在正式的登入方式核准前，沒有任何瀏覽器能取得 session；所以這一步之後頁面只會顯示「無法確認」，這是預期行為。

### Localhost 測試 harness

`test/support/test-seat-board-harness.mjs` 只給測試用，沒有指令入口，不會自行啟動：依序跑 migration、種假的本機帳號列、用真實 P1 operator 建房、綁定、在 127.0.0.1 暫時 port 啟動 server。cookie 是由名稱衍生的固定測試值，只交還給呼叫的測試，不印出。

```sh
node --test test/portable-account-test-seat-page.test.mjs                      # 5，頁面與 server
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-test-seat-ui-pg.integration.mjs              # 6（含父測試），真 PostgreSQL
```

兩者和其他預覽測試一樣，透過 `test/support/office-preview-scenario.mjs` 讀 `OFFICE_PREVIEW_TEST_SCENE` 指定的預先產生場景檔（產生方式見 PORTABLE-OFFICE-PREVIEW.md），所以沒有 Python 的 PG runner 也能跑；沒設時才呼叫既有的 Python 產生器。

## 限制

- reader 用一句 SQL 同時讀 Account 表、綁定表與 `room_records`，三者必須在同一個 database；migration 會檢查並拒絕。
- 沒有登入方式：在正式登入核准前，瀏覽器拿不到 session，頁面只會顯示「無法確認」。測試以假的 session 列與固定 cookie 驗證。
- 真實瀏覽器（Chrome）沒有在這裡跑過；頁面邏輯以假 DOM 測試，HTTP 以真 loopback 與真 PostgreSQL 測試。
- 不提供改綁或解除綁定的工具；不下 DB GRANT。
- 形狀比對以 PostgreSQL 16／17 的 `pg_get_constraintdef` 輸出為準；若日後版本改變輸出（例如把 NOT NULL 也列成約束），migration 會保守地回 `E_UNEXPECTED_SHAPE`，不會放行。
- 會議狀態沒有 real-seat 來源，維持未知；合成任務與額度卡在這個模式下隱藏。
- schema 名稱 `account_synthetic` 沿用既有命名，表內資料仍為 Test。
