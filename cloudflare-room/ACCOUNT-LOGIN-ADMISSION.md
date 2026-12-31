# 共用登入 admission（合成、預設關閉、尚未接線）

`src/office-account-login-admission.mjs` 與 `src/office-account-login-admission-pg.mjs`：Google OIDC 與 Email OTP 兩種合成登入**共用**的名額與瀏覽器 generation。目前 Google 與 Email 各有自己的 ledger（`account_oidc_admissions` 與 Email 的計數），兩者加起來可以超過單一上限；這個模組是之後把兩者收斂到一個 server scope 上限的 port。

**尚未接線**：沒有任何 core、Worker、HTTP route、runtime 匯入它；[Google](ACCOUNT-OIDC-LOGIN.md)、[Email](ACCOUNT-EMAIL-LOGIN.md)、[sign-in](ACCOUNT-SIGNIN.md) core 都沒改。不寄信、不呼叫 provider、不建立帳號或 session、不授予任何權限。

```
createAccountLoginAdmission({ store, limit, environment: "test", now, timeoutMs, enabled, newAdmissionId })
  .admit({ method: "google" | "email", browserHash, bootstrapExpiry })
      → { status: "admitted", admissionId, expiresAt } | { status: "stale" | "busy" | "limited" }
  .purge()
```

- `enabled` 必須是 `true`，否則 `E_ACCOUNT_DISABLED`；`environment` 只接受 `"test"`；`limit`（1–999999）與 `timeoutMs`（1–10000）必須明確。
- `browserHash` 是 server 驗過簽章的匿名 browser 值的 SHA-256 hex；`bootstrapExpiry` 是呼叫端用 `readBootstrap` 讀出的期限。本模組不讀簽章、不存原值。
- `newAdmissionId` 預設 `randomUUID`，只為測試注入；格式不對或丟錯都是 `E_ACCOUNT_UNAVAILABLE`。

## 規則

- **共用上限**：任意 `LOGIN_MS`（5 分鐘）窗口內，兩種方法合計最多 `limit` 次 admission（同一瀏覽器再次 admission 也算）。每個 slot 從 admission 時刻起算 `LOGIN_MS`。
- **一個 generation 一種方法**：瀏覽器第一次被 admit 時綁定方法，期限 `min(at + LOGIN_MS, bootstrapExpiry)`，永不延長，也永不超過 browser 值。
- 狀態：
  - `stale`：browser 值無效或已過期（輸入檢查、拿到鎖後、計數後各判一次）。優先於其他結果。
  - `busy`：同一瀏覽器有**另一種方法**的有效 generation。到期後另一種方法才能綁定（仍不超過 browser 值，所以同一 browser 值只有在時鐘偏差窗口內才可能換方法）。
  - **同一方法**在 generation 有效期間再次 admit：回 `admitted`、再佔一個 slot，generation 期限不變。是否允許該方法重開（OIDC 的 release 後重開、Email 重送）仍由方法自己的 core 判斷；共用 gate 只管名額與方法隔離。
  - `limited`：共用窗口已滿。
- 拒絕不寫任何列。
- **期限**：所有判斷用 `monotonicClock`，在每次 await 之後重新取時間（拿到鎖後、計數後）。寫入用計數後的那一刻蓋章；gate 持有期間沒有其他 admission，較早時刻的計數只會較大，因此不會因跨窗口而多放。
- **失敗**：重複的 `admission_id` 違反主鍵，整個交易回滾、什麼都不寫，回 `E_ACCOUNT_UNAVAILABLE`。COMMIT 結果不明也是 `E_ACCOUNT_UNAVAILABLE`：可能已寫入，該瀏覽器的 generation 已綁定該方法，等到期即可。逾時同樣 fail closed。
- **清理**：過期超過 60 秒（`SKEW_MS`）的 slot 與 generation，在下一次成功 admission 或 `purge()` 時刪除。**沒有排程**。

## PostgreSQL

`schema/office-account-admission-postgres.sql`（在 `office-account-read-postgres.sql` 之後套用，不會自動套用）：

- `account_synthetic.account_login_admissions(environment, admission_id, method, browser_hash, expires_at)`，主鍵 `(environment, admission_id)`。
- `account_synthetic.account_login_generations(environment, browser_hash, method, expires_at)`，主鍵 `(environment, browser_hash)`。
- CHECK：`environment = 'test'`、method 只能 `google`／`email`、digest 為 64 位小寫 hex、id 格式、期限為正。

所有 admission 由每個 environment 一把 advisory lock（`hashtext('account_synthetic.login_admission')`、`hashtext(environment)`）排序；generation 的 UPSERT 在 SQL 裡重複一次規則（有效的 generation 不換方法、不延長），違反時交易失敗。admission 角色只需兩張表的 `SELECT, INSERT, DELETE`（generation 另加 `UPDATE`）。

## 鎖順序（給之後的接線）

**共用 gate 永遠最先**，然後才是方法自己的鎖（`account_synthetic.oidc_open` 或 Email 的鎖），最後是列鎖。持有方法鎖時不可再等共用 gate，否則兩種方法互等會死鎖。

## 之後怎麼接（未做）

最小安全接法：方法 core 的 open／send 在**同一個交易**裡先取共用 gate 並呼叫同樣的 decide，再取自己的鎖；方法 core 拒絕時整個交易回滾（共用 slot 也不寫）。在共用 gate 有家機真 PG 證據之前，不要拿掉方法自己的 ledger；先並存（兩個上限都要過），驗證跨方法 concurrency／TTL／duplicate id 後再考慮移除。分開的兩個交易（先 admit 再開 state）會在中間失敗時白佔 slot，只能當保守的過渡。

## 測試

- `node --test test/office-account-login-admission.test.mjs`：設定與預設關閉、輸入、方法綁定、等鎖／計數後時鐘跨期限、蓋章時刻、共用上限、id 錯誤／重複、store 失敗與逾時。
- `ROOM_PG_BIN=<bin> node --test test/office-account-login-admission-pg.integration.mjs`（可加 `ROOM_PG_CLIENT=pg`）：兩個 pool 混合兩種方法同時 admission 恰好 `limit` 個、拒絕不寫；窗口邊界（+299999 limited、+300000 admitted）；跨方法 busy、到期後可換、generation 不超過 browser 值；同一瀏覽器兩種方法同時只綁一種；另一 session 持有 gate 時時鐘跨過期限 → stale、零寫入；計數期間跨過期限 → stale；store 自身拒絕改綁／延長；重複 id；COMMIT 前後遺失；gate 逾時；清理；重啟後仍有效；角色權限與 CHECK。
