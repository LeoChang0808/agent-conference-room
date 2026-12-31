# Google 登入的 state 與 admission（合成、預設關閉）

`src/office-account-oidc.mjs`：把 D1 流程中「開始登入」與「callback 單次認領」移到 PostgreSQL。沒有任何 Worker、API、runtime 匯入它；**沒有 route**、沒有真 Google、不建立帳號或 session（那是 [sign-in core](ACCOUNT-SIGNIN.md)）。Email OTP 與帳號連結不在此。

```
createAccountGoogleLogin({ store, provider, secret, origin, clientId, admissionLimit, environment: "test", now, enabled })
  .bootstrap()                                      → { browser }
  .start({ browser, priorTokenHash })               → { status: "opened", location } | "stale" | "busy" | "limited"
  .complete({ browser, priorTokenHash, callback })  → { status: "verified", … } | { status: "failed" }
  .purge()
```

- `origin` 只接受 `https://…invalid`；redirect URI 固定 `origin + /auth/google/callback`。
- `provider` 由呼叫端注入（`authorizationUrl`、`exchangeAndVerify`），須與 `clientId`、redirect URI 一致。issuer 不是 `https://accounts.google.com` 或 subject 格式不對即失敗。
- `browser` 是沿用 D1 的簽章匿名值；沒簽章的值碰不到資料庫。它等於原流程的 cookie 與 CSRF header；Origin／CSRF 檢查屬於之後的 HTTP 層。
- `priorTokenHash` 必須由 server 從目前的 session cookie 算出，兩步要相同。

## 流程與狀態

1. **start**：取名額並寫入 state（一個交易）。資料庫只存 browser、state、prior 的 digest；verifier 與 nonce 是暫存明文。等鎖與計數都可能跨過期限，所以 browser 值在拿到鎖後再驗一次；計數之後再取一次時間，browser 值與被釋放的列都要在那一刻仍有效，否則回 `stale`、不寫入；寫入的時間也用這一刻。
2. **claim**（`complete` 內）：browser、state、prior、client、redirect 全部相符、未過期、未認領才成功；同一交易內**抹掉** verifier 與 nonce，之後只存在記憶體。不符的嘗試不寫入，也不會燒掉正確的 state。
3. 交易外呼叫 provider（逾時視為失敗）。
4. **settle**：成功標記 `consumed`（到期前不能再開）；失敗釋放，可以開新的 state，舊 state 永遠無效。到期時間不延長。

名額：任意 `LOGIN_MS`（5 分鐘）窗口內，全部瀏覽器最多 `admissionLimit` 次開啟（重開也算）。所有開啟由每個 environment 的 advisory lock 排序。

過期的秘密與舊列，在下一次成功開啟或 `purge()` 時清掉（過期即抹秘密，再過 60 秒刪列）；**沒有排程**，沒有流量也沒有呼叫 `purge` 時會留著。

`verified` 的欄位（provider、issuer、subject、`proofHash`＝state digest、expiresAt、priorTokenHash）就是 sign-in core 的 verifier 回傳型式。

## 失敗

拒絕一律 `failed`；資料庫失敗是 `E_ACCOUNT_UNAVAILABLE`。COMMIT 結果不明時不會換 token：claim 可能已生效，該瀏覽器要等到期（最多 5 分鐘）。

## 與 D1 的差異

| D1 | 這裡 |
|---|---|
| verifier／nonce 保留到 session 寫入 | claim 時就抹掉 |
| 只比 state、browser、prior | 另外比 client ID 與 redirect URI |
| `session_hash` 與 session 同一批寫入 | `consumed` 旗標；session 由 sign-in core 以 proof 紀錄保證單次 |
| 清理只刪列 | 過期先抹秘密，另有 `purge()` |

已 `consumed` 但 sign-in 失敗時（例如配額已滿），該瀏覽器代數用掉了；D1 會釋放讓它重試。之後接 sign-in 的片段要決定是否比照。

## 最低資料庫權限（僅說明，沒有授予任何實際權限）

`account_oidc_logins`：SELECT、INSERT、UPDATE、DELETE；`account_oidc_admissions`：SELECT、INSERT、DELETE。不需要任何帳號或 session 的權限。

## 正式上線前的門檻

verifier／nonce 是明文暫存（備份與複寫也會帶到）、排程清除、bootstrap 簽章金鑰的保管與輪替、每來源限流、真 provider 設定與真 origin、稽核、真實的名額數值，都未做。

## 測試

```sh
node --test test/office-account-oidc.test.mjs              # 6，設定與輸入規則、假 pool、期限跨等待
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-oidc-pg.integration.mjs  # 23（含父測試），真 PostgreSQL、兩個 pool、重啟、D1 比對
```

Schema 順序：read → （sign-in，只有銜接測試需要）→ `office-account-oidc-postgres.sql`，只用專用的合成資料庫。

可選的共用登入 admission（`sharedAdmission`，預設關閉）：見 [ACCOUNT-LOGIN-ADMISSION.md](ACCOUNT-LOGIN-ADMISSION.md) 的「接線」；開啟時同一交易先取共用 gate 再取 `oidc_open`，本方法的名額仍保留。開啟時角色另需 `account_login_admissions` 的 SELECT、INSERT、DELETE 與 `account_login_generations` 的 SELECT、INSERT、UPDATE、DELETE。
