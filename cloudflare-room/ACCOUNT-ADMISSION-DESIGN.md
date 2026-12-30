# Account admission 設計

對應 `ACCOUNT-TEST-PREFLIGHT.md` 的兩項 P1。限額數值與可信來源識別仍待核准。

## 已實作：匿名 bootstrap、全域限額、防重播

- **匿名 bootstrap 零寫入。** `GET /auth/google/start` 只回傳簽名值（到期時間、隨機數、HMAC），同時作為 cookie 與 CSRF。金鑰由既有 `ACCOUNT_GOOGLE_CLIENT_SECRET` 以專用標籤做 HMAC，沒有新增設定。帶有效 cookie 的 GET 只做唯讀查詢。
- **未簽名不碰 D1。** 偽造、改動或另一種 base64 拼法的值，start 與 callback 都在查 D1 前拒絕。過期 bootstrap 不得開啟 state；已開啟的 callback 另由 D1 login row 的期限與一次性 claim 限制。
- **全域限額。** 每次「開啟 login state」占 `account_login_admissions` 一格，5 分鐘滑動窗口。條件式 `INSERT` 與 login row 寫入在同一個 D1 batch，所有 isolate 共用。超限回 429，不寫任何列。
- **限額涵蓋下游。** 換碼需要已開啟的 state，每個 state 只能認領一次，所以每個已接納 state 最多發動一次換碼（JWKS 驗證可能另有請求）；這不是 callback wall-clock 窗口的獨立限流。換碼失敗後重開 state 要再占一格。
- **防重播。** login row 保留至少到簽名值到期；用過的 generation 不能重開或重新配置。
- **必須明確設定。** `ACCOUNT_LOGIN_ADMISSION_LIMIT` 沒設或格式錯誤時，configured Test 的 start 回 503。僅本機 fixture 有預設值 1000。
- **部署前置。** 需先套用 migration `0007_login_admission.sql`；沒套用時 start 失敗關閉。

已知缺口：只有全域限額，單一攻擊者可占滿窗口，讓其他人 5 分鐘內無法登入。依來源限額需要核准的可信 ingress 識別，不採用任意請求 header。匿名 GET 與合法 cookie 的唯讀查詢、callback 對已簽名值的查詢不受限額。

## 已實作：pending 帳號原子配額

有效的 Google subject 不能無限建立沒有 membership 的帳號。建帳號只發生在 `src/account-session-write.mjs` 的那一個 D1 batch。

- **存量上限** `ACCOUNT_PENDING_STOCK_LIMIT`：直接數 `accounts` 中未撤銷、且從未有任何 membership 列的帳號。新表之前建立、沒被追蹤的帳號一樣計入。撤銷過的 membership 也算「曾有」。
- **窗口上限** `ACCOUNT_PENDING_WINDOW_LIMIT` 與 `ACCOUNT_PENDING_WINDOW_SECONDS`：數 `account_creations` ledger。核准、撤銷或日後清理都不刪 ledger，不會提前釋放。
- **顯式設定**：configured Test 三者缺一或格式錯誤，就不建任何新帳號。僅本機 fixture 有預設值（1000、1000、86400）。
- **原子性**：account、ledger、identity、session 在同一個 batch；超額或任何一句失敗時全部不寫，既有 session 不受影響。
- **既有身分**：不占配額，仍受 login admission 限制。已撤銷帳號的 identity 保留，所以不能重新建立，也拿不到 session。
- **競態**：同一個新 identity 的兩次登入只建一個帳號、記一筆 ledger。
- **回應**：超額與其他登入失敗相同。換碼仍會發生，次數受 login admission 限制。
- **部署前置**：先套用 migration `0008_pending_quota.sql`。沒套用時所有登入都失敗，既有身分也是。

沒有自動核准。上限數值待核准。

## 僅設計：retention（沒有任何刪除程式）

- **永久保留**：任何曾有 membership（含已撤銷）的帳號，以及任何 `revoked_at` 非空的帳號。不能只查有效 membership。
- **前提**：目前以 membership 列是否存在判斷「曾有」。撤銷必須是寫 `revoked_at`，不能刪列。若日後有刪列的路徑，要先加永久標記，才能啟用任何帳號清理。
- **可清理對象**：只有未撤銷、從無 membership、且超過待核准保存期限的帳號。刪除順序為 session、link 相關列、identity、account，全部在一個 batch，條件在刪除當下重新檢查。
- **ledger**：只能刪除早於目前窗口的列；若窗口可能調長，保留期要取允許的最大值。

待決定：上限值、窗口長度、pending 保存期限、撤銷帳號的保留政策、是否需要依 subject 的冷卻時間。
