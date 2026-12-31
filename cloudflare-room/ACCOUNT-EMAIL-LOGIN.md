# Email OTP 登入交易核心（合成、預設關閉）

`src/office-account-email.mjs`：把 `account-email-otp.mjs` 的規則移到 PostgreSQL。沒有任何 Worker、API、runtime 匯入它；**沒有 route**、沒有真寄信、不建立帳號或 session（那是 [sign-in core](ACCOUNT-SIGNIN.md)）。不含帳號連結。與既有的 [delivery 介面](ACCOUNT-EMAIL-DELIVERY.md) 尚未接上。

```
createAccountEmailLogin({ store, deliver, key, secret, origin, source, environment: "test", now, enabled })
  .bootstrap()                                              → { browser }
  .send({ browser, priorTokenHash, email })                 → { status: "accepted" }
  .claim({ browser, priorTokenHash, email, code })          → { status: "verified", … } | { status: "failed" }
```

## 規則（同 D1）

- 只收 canonical 的 `.invalid` 地址。code 8 碼（CSPRNG、無偏），有效 120 秒；DB 只存 `HMAC-SHA256(key, [environment, "login", email, challengeId, code])`。
- `deliver` 回 `true` 之後 challenge 才可用；回其他值、丟錯或逾時就撤回並釋放瀏覽器。
- 每個地址同時只有一個 challenge；另一個瀏覽器送信會取代並釋放原瀏覽器。同一瀏覽器代數同時只能持有一個地址。代數最長 5 分鐘且不超過瀏覽器值的期限，重送與釋放都不延長。
- claim 需要同一瀏覽器、地址、`priorTokenHash`，challenge 已送達、未用、未過期、嘗試少於 3。綁定不符不扣 challenge 嘗試次數，但仍扣窗口額度。
- 每 5 分鐘窗口上限（地址／source／全部）：送信 3／12／30，驗證 8／30／100。`source` 是 server 設定的標籤，不取自 client；單一 source 時實際總量是 12 與 30。
- `send` 正常時一律 `accepted`，包括被限流、格式不符、代數已用。資料庫故障回 `E_ACCOUNT_UNAVAILABLE`；之後的 HTTP 層要一律回 202，避免洩漏。

**等待之後重新判斷時間：** 期限以等到鎖、讀完計數之後的時間為準，剛好到期即失效。send 在此之前過期就不寫任何列（含額度）、不寄；COMMIT 後已過期也不寄，並撤回。claim 過期仍扣一次驗證額度，但不動 challenge 與代數。計數若跨過 5 分鐘窗口，舊計數不授權任何事：不寫、send 回 `accepted`、claim 回 `failed`。判斷之後的寫入與 COMMIT 期間不再重查；sign-in core 會再檢查 proof 的 `expiresAt`。

`verified` 的欄位就是 sign-in core 的 verifier 回傳型式；`proofHash` 由 challenge ID 導出。

## 失敗與未知 COMMIT

code 只在 challenge COMMIT 成功後交給 `deliver`。send 的 COMMIT 不明：沒有寄出，重送會換掉它。claim 的 COMMIT 不明：回 503，可能已消耗；需要新的瀏覽器值與新 code。

## 與 D1 的差異

| D1 | 這裡 |
|---|---|
| 瀏覽器代數與 Google 共用 `account_google_logins`，開代數要先過全域 login admission | 獨立的 `account_email_generations`，**沒有 admission**；代數只在送信通過額度時建立 |
| sign-in 失敗會釋放代數 | claim 成功即用掉 |
| DB 錯誤在 HTTP 層回 202／401 | 丟 `E_ACCOUNT_UNAVAILABLE` |

## 整合前的門檻（本片未做）

1. 與 Google 登入共用的全域 admission（等 OIDC state 片段驗收後整合，避免重複實作）。
2. sign-in 被拒（例如配額已滿）時是否釋放代數。
3. 真 delivery、真地址、金鑰保管與輪替、每來源的真實識別、送信耗時造成的 timing 差異、排程清除。

## 最低資料庫權限（僅說明，沒有授予任何實際權限）

`account_email_generations`、`account_email_challenges`：SELECT、INSERT、UPDATE、DELETE；`account_email_limits`：SELECT、INSERT、DELETE。不需要帳號或 session 權限。能寫 `otp_hash` 的角色仍需要 key 才能偽造可用的 code，但能直接改 `claimed` 等旗標；正式環境應改用受限函式。

## 測試

```sh
node --test test/office-account-email.test.mjs              # 6，設定與輸入規則、假 pool
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-email-pg.integration.mjs  # 25（含父測試），真 PostgreSQL、兩個 pool、重啟、D1 比對
```

Schema：read →（sign-in，只有銜接測試需要）→ `office-account-email-postgres.sql`，只用專用的合成資料庫。

可選的共用登入 admission（`sharedAdmission`，預設關閉）：見 [ACCOUNT-LOGIN-ADMISSION.md](ACCOUNT-LOGIN-ADMISSION.md) 的「接線」；開啟時 send 在同一交易先取共用 gate 再取 `email_otp`，本方法的計數仍保留。上面表格與清單中「沒有 admission」描述的是預設關閉時的行為。
