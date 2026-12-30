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

## 僅設計：pending 帳號原子配額（待 Dot 確認）

目的：有效的 Google subject 不能無限建立沒有 membership 的帳號。

- **新表** `account_pending (environment, account_id, created_at, expires_at)`，只列尚無 membership 的帳號。
- **配額**：同時存在的 pending 數上限（`ACCOUNT_PENDING_LIMIT`），以及每個窗口的新建數上限。兩者都要明確設定，沒設就不建新帳號。
- **原子性**：在 `issueLogin` 既有的同一個 batch 內，`INSERT INTO accounts` 的 `WHERE` 加上「pending 有效筆數 < 上限」；`account_pending` 以新 account 存在為條件寫入。identity 與 session 本來就以 account 存在為條件，所以超額時三者都不會寫入，login row 照現有失敗路徑重置。
- **既有帳號**：identity 已存在時不經配額，仍受登入限額約束。
- **核准**：授予 membership 的同一個 batch 刪除 pending 列，釋出名額。
- **過期清理**：只在有新帳號被接納時順帶清理。以永久歷史紀錄證明從未有任何 membership（含已撤銷）且帳號未撤銷為條件，而非只查 active membership，依序刪除 session、link 相關列、identity、account、pending，全部在一個 batch。實際刪除仍未核准，現階段只設計，不在 Worker 啟用。曾有 membership 或已撤銷的帳號不自動刪除，避免撤銷後同一 subject 重新建立。
- **回應**：超額與其他登入失敗看起來相同，不透露帳號是否存在。

待決定：上限值、pending 保存期限、撤銷帳號的保留政策、是否需要依 subject 的冷卻時間。
