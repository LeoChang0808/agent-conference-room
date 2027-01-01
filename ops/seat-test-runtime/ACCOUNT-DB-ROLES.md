# 最小權限的資料庫角色（core 與選用的 Account 服務）

Package F。bootstrap superuser `seat_test` 只留給 operator；runtime 的 core 和選用的 Account 服務各有自己的登入角色與密碼檔。程式在 `db-roles.mjs`，測試在 `db-roles-pg.integration.mjs`。只在 fixture 上跑過，沒有在任何真實資料庫授權。

## 角色

| 角色 | 誰用 | 可以 | 不可以 |
|---|---|---|---|
| `seat_test` | operator（init、migrate、bind、seat、roles） | 全部（bootstrap superuser） | 不掛給 core、gateway 或 account |
| `seat_core` | core | `office_synthetic.room_anchors`、`room_records` 讀寫 | 任何 `account_synthetic` 表；建表、暫存表、別的資料庫 |
| `seat_account` | 選用的 Account 服務 | Account 讀取需要的表（accounts、memberships、offices、sessions、workspace mappings、room projections、test-seat 綁定）SELECT；`account_sessions` 只能 UPDATE `idle_expires_at`、`revoked_at`（refresh、revoke）；`room_records` 只經 row-level security 看得到 | 寫 `room_records`、讀 `room_anchors`、刪或新增 session、改 session 的帳號或到期、建表、暫存表、別的資料庫 |

`seat_account` 在 `room_records` 只看得到：房間已在 `account_test_seat_rooms` 綁定，而且 record 是 `task:<id>`、`event:<n>` 或 `seat-generation`（只用來確認房間已初始化；內容只有 generation 與 intent）。`seat-credential:*`、grants、cursor、receipt 等 authority 與 digest 紀錄都看不到。superuser 擁有者不受 row-level security 影響。

兩個角色都是 LOGIN、NOSUPERUSER、NOCREATEDB、NOCREATEROLE、NOREPLICATION、NOBYPASSRLS、NOINHERIT，有連線上限，不屬於任何角色。資料庫 `office_seat_test`、`postgres`、`template1` 與 schema `public` 對 PUBLIC 撤銷 CONNECT／TEMPORARY；兩個角色只能連 `office_seat_test`。密碼只以 SCRAM-SHA-256 verifier 傳給伺服器，明文不進 SQL 或 log。

## 遷移（明確的 operator 指令）

- 新安裝：`init` 建立 `seat_core` 與它的密碼檔；pg_hba 的 TCP 行列出三個角色。
- 既有安裝：`node ops/seat-test-runtime/ops.mjs roles migrate`。第一次寫 `db-core-secret` 的密碼檔（只寫一次，不顯示），建立或檢查 `seat_core`，把 pg_hba 從 init 時的原樣換成新行，再 reload。pg_hba 不是原樣就拒絕（`E_HBA_UNEXPECTED`），不會改。
- Account（預設關閉）：`account migrate`、`account bind` 之後，`node ops/seat-test-runtime/ops.mjs account roles`，寫 `db-account-secret` 的密碼檔並建立或檢查 `seat_account`。沒跑之前 Account 服務以 `E_ACCOUNT_ROLE_MISSING` 拒絕啟動。
- 每次都在一個交易與 advisory lock 內：角色已存在但屬性不同、屬於別的角色、或多了清單以外的權限（表、欄、schema、資料庫），都回 `E_ROLE_UNSAFE`，整個回滾，不會替你撤銷；`room_records` 上有清單以外的 policy 回 `E_POLICY_UNEXPECTED`。重跑是冪等的。

## 行為改變

- **core 需要自己的角色**：沒有 `db-core-secret` 的密碼檔時 core 以 `E_CORE_ROLE_MISSING` 拒絕啟動，不會退回 superuser。既有安裝更新後要先跑一次 `roles migrate`。
- core 與 account 不再掛 `db-secret`（superuser 密碼）。
- `ops.mjs stop`（與 `restart`）也會停掉 Account 服務；`restart` 只重新啟動 runtime，Account 仍要自己 `account start`。從不 `down`、不刪 volume。

## 給 package E 的接縫

`account_synthetic.account_session_claims` 存在時，`account roles` 會再給 `seat_account`：該表 SELECT 與 UPDATE（`consumed_at`），以及 `account_sessions` INSERT。表不存在就略過並回報 `claims grants absent`；E 的 migrate 之後重跑 `account roles` 即可。bootstrap、claim issue、session revoke 仍由 operator（`seat_test`）執行。E 的 claim 檔要放在一個 runtime UID 擁有、0700 的掛載目錄；本包沒有加這個掛載。

## 測試

```sh
ROOM_PG_BIN=/usr/lib/postgresql/<版本>/bin node --test ops/seat-test-runtime/db-roles-pg.integration.mjs   # 非 root
```

以各角色身分實際登入，檢查看得到與看不到的資料、每個被拒的寫入，以及 verifier 和 PostgreSQL 自己算的一致。

## 限制

- fixture 用 socket trust 登入（最小 client 沒有 SCRAM）；`pg` 8.23.1 經 TCP 的 SCRAM 登入、PostgreSQL 17、Docker 都沒有在這裡跑過。
- row-level security 的 policy 查 `account_test_seat_rooms`；綁定是 operator 做的，`seat_account` 不能改。
- 單一叢集只給這個 runtime 用；撤銷 `postgres`、`template1` 的 PUBLIC CONNECT 是整個叢集的設定。
