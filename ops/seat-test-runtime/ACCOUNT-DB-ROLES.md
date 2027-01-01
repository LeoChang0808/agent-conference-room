# 最小權限的資料庫角色（core 與選用的 Account 服務）

Package F。bootstrap superuser `seat_test` 只留給 operator；runtime 的 core 和選用的 Account 服務各有自己的登入角色與密碼檔。程式在 `db-roles.mjs`，測試在 `db-roles-pg.integration.mjs`。只在 fixture 上跑過，沒有在任何真實資料庫授權。

## 角色

| 角色 | 誰用 | 可以 | 不可以 |
|---|---|---|---|
| `seat_test` | operator（init、migrate、bind、seat、roles） | 全部（bootstrap superuser） | 不掛給 core、gateway 或 account |
| `seat_core` | core | `office_synthetic.room_anchors`、`room_records` 讀寫 | 任何 `account_synthetic` 表；建表、暫存表、別的資料庫 |
| `seat_account` | 選用的 Account 服務 | Account 讀取需要的表（accounts、memberships、offices、sessions、workspace mappings、room projections、test-seat 綁定）SELECT；`account_sessions` 只能 UPDATE `idle_expires_at`、`revoked_at`，而且只能往前（refresh、revoke）；accounts、memberships、workspace mappings、room projections 只能鎖（`FOR SHARE`），不能改；`room_records` 只經 row-level security 看得到；E 的 `account_synthetic.consume_owner_claim` 存在時可 EXECUTE | 寫 `room_records`、讀 `room_anchors`、刪或新增 session、改 session 的帳號或到期、把撤銷的 session 改回來、改 accounts 或 memberships、建表、暫存表、別的資料庫 |

`seat_account` 在 `room_records` 只看得到：房間已在 `account_test_seat_rooms` 綁定，而且 record 是 `task:<id>`、`event:<n>` 或 `seat-generation`（只用來確認房間已初始化；內容只有 generation 與 intent）。`seat-credential:*`、grants、cursor、receipt 等 authority 與 digest 紀錄都看不到。superuser 擁有者不受 row-level security 影響。

兩個角色都是 LOGIN、NOSUPERUSER、NOCREATEDB、NOCREATEROLE、NOREPLICATION、NOBYPASSRLS、NOINHERIT，有連線上限，不屬於任何角色。資料庫 `office_seat_test`、`postgres`、`template1` 與 schema `public` 對 PUBLIC 撤銷 CONNECT／TEMPORARY；兩個角色只能連 `office_seat_test`。密碼只以 SCRAM-SHA-256 verifier 傳給伺服器，明文不進 SQL 或 log。

## 鎖與 session 的守門 trigger

refresh 與 logout 的 store 用 `SELECT ... FOR SHARE` 鎖 accounts、memberships、mappings、room projections，用 `FOR UPDATE` 鎖 session；PostgreSQL 要求被鎖的表至少有一欄 UPDATE 權限。所以 `seat_account` 在這四張表只有 `environment` 一欄的 UPDATE，另有 `BEFORE UPDATE` trigger（`WHEN current_user = 'seat_account'`）一律以 42501 拒絕它的任何修改；`account_sessions` 的 trigger 只允許：沒撤銷的 session 把 idle 期限往後延（不超過到期），或寫入撤銷時間；撤銷後不能再改，其他欄位都不能改。trigger 函式由 operator 擁有、PUBLIC 不能執行；SECURITY DEFINER 函式（例如 E 的）以擁有者身分執行，不受這些 trigger 影響。

## 有效權限檢查（fail closed）

遷移只授與清單上的權限，然後在同一個交易裡查每個角色**實際上**能做什麼：經由自己、PUBLIC 或任何 membership，在每張表、view、sequence、欄位、schema、函式、資料庫上。和清單不完全一樣就整個回滾：`E_EFFECTIVE_PRIVILEGE`（例如有人 `GRANT SELECT ON office_synthetic.room_anchors TO PUBLIC`）、`E_GRANT_OPTION`（角色或 PUBLIC 有 grant option）、`E_OWNERSHIP`（角色擁有任何物件或 default ACL）、`E_POLICY_UNEXPECTED`（`room_records` 上有清單外的 policy、既有 policy 的角色／指令／條件和本模組會建立的不同（用 PostgreSQL 自己的 deparse 比對），或有人關掉 row-level security）、`E_FUNCTION_UNSAFE`（hook 函式不是 SECURITY DEFINER、沒有固定 search_path、不是 superuser 擁有、PUBLIC 可執行，或同名有多個）。別人做的較寬授權只回報，不會被這裡撤銷；唯一移除的 PUBLIC 預設是這個叢集資料庫的 CONNECT／TEMPORARY 與 schema public 的權限，那裡沒有資料。

## 遷移（明確的 operator 指令）

- 新安裝：`init` 建立 `seat_core` 與它的密碼檔；pg_hba 的 TCP 行列出三個角色。
- 既有安裝：`node ops/seat-test-runtime/ops.mjs roles migrate`。第一次寫 `db-core-secret` 的密碼檔（只寫一次，不顯示），建立或檢查 `seat_core`，把 pg_hba 從 init 時的原樣換成新行，再 reload。pg_hba 不是原樣就拒絕（`E_HBA_UNEXPECTED`），不會改。
- Account（預設關閉）：`account migrate`、`account bind` 之後，`node ops/seat-test-runtime/ops.mjs account roles`，寫 `db-account-secret` 的密碼檔並建立或檢查 `seat_account`。沒跑之前 Account 服務以 `E_ACCOUNT_ROLE_MISSING` 拒絕啟動。
- 每次都在一個交易與 advisory lock 內；角色已存在但屬性不同或屬於別的角色回 `E_ROLE_UNSAFE`，其他見上節。重跑是冪等的。

## 行為改變

- **core 需要自己的角色**：沒有 `db-core-secret` 的密碼檔時 core 以 `E_CORE_ROLE_MISSING` 拒絕啟動，不會退回 superuser。既有安裝更新後要先跑一次 `roles migrate`。
- core 與 account 不再掛 `db-secret`（superuser 密碼）。
- `ops.mjs stop`（與 `restart`）也會停掉 Account 服務；`restart` 只重新啟動 runtime，Account 仍要自己 `account start`。從不 `down`、不刪 volume。

## 給 package E 的接縫

`ACCOUNT_FUNCTIONS` 目前列 `account_synthetic.consume_owner_claim`。它存在而且符合上面的條件時，`account roles` 只給 `seat_account` 這個函式的 EXECUTE（回報實際簽章），沒有 claims 表或 `account_sessions` INSERT 的權限；不存在就回報 `functions none`。E 的 migrate 之後重跑 `account roles` 即可。bootstrap、claim issue、session revoke 仍由 operator（`seat_test`）執行。E 的 claim 檔要放在一個 runtime UID 擁有、0700 的掛載目錄；package H 以 `owner-claim` 服務自己的匿名 `/claims` volume 做到（見 README「Owner 本機領取」）。

## 測試

```sh
ROOM_PG_BIN=/usr/lib/postgresql/<版本>/bin node --test ops/seat-test-runtime/db-roles-pg.integration.mjs   # 非 root
```

以各角色身分實際登入，檢查看得到與看不到的資料、每個被拒的寫入、以 `seat_account` 跑真的 refresh 與 logout store（含它們的鎖）、hook 函式，以及各種較寬授權（PUBLIC 表／欄／schema／sequence／函式／view、grant option、擁有權、改過的 policy、關掉的 RLS）都會 fail closed 而且原樣留著；verifier 和 PostgreSQL 自己算的一致。

## 限制

- fixture 用 socket trust 登入（最小 client 沒有 SCRAM）；`pg` 8.23.1 經 TCP 的 SCRAM 登入、PostgreSQL 17、Docker 都沒有在這裡跑過。
- row-level security 的 policy 查 `account_test_seat_rooms`；綁定是 operator 做的，`seat_account` 不能改。
- 單一叢集只給這個 runtime 用；撤銷 `postgres`、`template1` 的 PUBLIC CONNECT 是整個叢集的設定。
