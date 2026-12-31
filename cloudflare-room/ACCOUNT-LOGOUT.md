# Account session logout（合成、預設關閉）

撤銷**一個** session。沒有任何 Worker、API、runtime 匯入它，**沒有接 route**。相關：[唯讀](ACCOUNT-READ-PORT.md)、[延展](ACCOUNT-REFRESH.md)。

```
createAccountLogout({ store, environment: "test", now, timeoutMs, enabled })
  .logout({ tokenHash, accountId, csrfHash }) → { status: "logged_out" | "forbidden" | "unauthenticated" }
```

| 狀態 | D1 route | 條件 | 寫入 |
|---|---|---|---|
| `logged_out` | 204 | session 有效、屬於該 account、CSRF digest 相符 | 該列 `revoked_at` |
| `forbidden` | 403 | session 有效，CSRF 證明不符或格式不對 | 無 |
| `unauthenticated` | 401 | 不存在、過期、idle、已撤銷、account 停用、account 不符 | 無 |

- 只收兩個 digest（64 個小寫 hex）。原始 token／CSRF 值不進這一層，不寫 log。CSRF 比對逐位置走完；token digest 由資料庫索引查找。
- 重複呼叫回 `unauthenticated`，不改第一次的撤銷時間；沒有任何路徑會清除 `revoked_at`。
- 其他裝置、同帳號的其他 session 不受影響。**沒有** bulk／global revocation；需要明確政策後另做。
- 比 D1 多要求 `accountId` 相符（server 由 `readSession` 取得）。

## 交易

與 refresh 共用同一段程式：`READ COMMITTED`、只在 primary、session `FOR UPDATE` → account `FOR SHARE`、鎖齊後讀不倒退時鐘、listener／destroy 處理、2 秒 lock／statement timeout、放棄等待後不再寫入或 COMMIT。

- refresh 先拿到鎖：延展完成，再撤銷。
- logout 先拿到鎖：等待中的 refresh 看到已撤銷，拒絕且不寫。

## Commit 結果不明

送出 COMMIT 時斷線或逾時，回 503；撤銷可能已生效也可能沒有。重送即可確定：已生效回 `unauthenticated`，未生效則完成撤銷。之後的 HTTP adapter **不應**在 503 時清掉 cookie 並宣稱已登出；重送得到 401 時才視為已登出。

## 最低資料庫權限（僅說明，沒有授予任何實際權限）

| 權限 | 原因 |
|---|---|
| `SELECT` on `account_sessions`、`accounts` | 授權判斷 |
| `UPDATE(revoked_at)` on `account_sessions` | 撤銷 |
| `UPDATE(environment)` on `accounts` | PostgreSQL 列鎖需要某欄的 `UPDATE` |

正式環境前要處理：

- 欄位權限不能限制寫入的值，這個角色在 SQL 層仍能把 `revoked_at` 改回 `NULL`。需要資料庫 trigger 禁止清除撤銷，或改由受限的 `SECURITY DEFINER` 函式寫入。
- `accounts.environment` 的 `UPDATE` 只為列鎖，同樣建議用函式收窄。
- 稽核紀錄、撤銷資料的保存期限、bulk revocation 政策都未定。

## 下一步（本片之外）

logout 驗收後：Account HTTP adapter（cookie → digest、Origin／CSRF header、狀態碼），以及 Google／Email 的 synthetic 登入流程。

## 測試

```sh
node --test test/office-account-logout.test.mjs              # 8，記憶體、D1 REVOKE 比對、假 pool
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-logout-pg.integration.mjs  # 17（含父測試），真 PostgreSQL、兩個 pool
```
