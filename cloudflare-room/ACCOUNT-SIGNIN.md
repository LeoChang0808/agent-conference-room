# Account sign-in core（合成、預設關閉）

把 **server 已驗證** 的 identity 變成 session；identity 是新的就建立 pending account。規則沿用 D1 的 `account-session-write.mjs`。沒有任何 Worker、API、runtime 匯入它，**沒有 route**；Google OIDC callback 與 Email OTP 是另外的片段。相關：[read](ACCOUNT-READ-PORT.md)、[refresh](ACCOUNT-REFRESH.md)、[logout](ACCOUNT-LOGOUT.md)。

```
createAccountSignIn({ store, verifier, environment: "test", now, policy, timeoutMs, enabled })
  .signIn({ proof, tokenHash, csrfHash }) → { status }
```

## 身分只來自 verifier

`verifier.verify(proof)` 是注入的 server 端元件，回傳 `null` 或 `{ provider, issuer, subject, proofHash, expiresAt, priorTokenHash? }`。request 裡任何 email、account、subject 欄位都不看。

- `google` 的 issuer 固定 `https://accounts.google.com`；`email` 固定 `email`，subject 必須是 canonical 的 `.invalid` 合成地址。
- `proofHash`／digest 都是 64 個小寫 hex；`expiresAt` 必須晚於現在，且不超過 5 分鐘（鎖齊後判斷）。
- `priorTokenHash` 是 server 在登入開始時記下的舊 session；新 session 寫入成功才撤銷它。
- 只收 digest。原始 token、CSRF、code、proof 不儲存、不 log。
- 本片**沒有**正式的 verifier；測試用的在 `test/support/account-signin.mjs`。

## 結果

| status | 條件 | 寫入 |
|---|---|---|
| `signed_in` | 新建（account＋creation＋identity＋session＋proof 紀錄）、既有帳號重用（session＋紀錄），或完全相同請求重送（不寫） | 同左 |
| `unauthenticated` | 沒有有效 proof、格式不對 | 無 |
| `replayed` | proof 已用過，且不是完全相同的請求，或該 session 已失效 | 無 |
| `forbidden` | account 已撤銷，或舊 session 已撤銷 | 無 |
| `limited` | pending 存量或時間窗口已滿，或沒有 policy | 無 |

HTTP 層**不可**讓瀏覽器分辨後四種。其他失敗一律 `E_ACCOUNT_UNAVAILABLE`（503）。

- **冪等：** COMMIT 結果不明時，用同一 proof、同一組 digest 重送即可。
- **不自動授權：** 不建立 membership、seat 或任何 grant；新帳號讀房間得 403。
- **Pending 上限：** `stock` 是該 environment 中未撤銷且從未有 membership 的帳號數；`window` 是 `windowMs` 內建立紀錄數。核准會釋放 stock，不會縮短 window。既有 identity 兩者都不佔。`policy: null` 不建立任何帳號。範圍與 D1 `pendingPolicy` 相同：`stock`、`window` 為 1–9,999,999；`windowMs` 為 1–9,999,999,000 毫秒（D1 的 1–9,999,999 秒）；超出就在建立 service 時拒絕，不會縮短。沒有核准過任何產品數值。
- session 12 小時，idle 30 分鐘。

## 交易

與 refresh 共用交易與連線處理。每個 environment 一把 `pg_advisory_xact_lock`，**所有** sign-in 依序執行，所以配額與 proof 紀錄不會競態；接著 session → account（與 refresh／logout 同順序）。排隊超過 2 秒的 lock timeout 會回 503。

## 與 D1 的差異

| D1 | 這裡 |
|---|---|
| 以 `account_google_logins` 的登入狀態防重放，重送一律失敗 | 獨立的 proof 紀錄；完全相同的重送回 `signed_in` |
| 回傳 true／false | 分五種狀態 |
| identity 來自 OIDC／OTP 流程 | 來自注入的 verifier（流程尚未移植） |
| 登入狀態開啟另有全域限流 | 本片沒有開啟限流；屬於之後的 flow 片段 |
| D1 寫入天然序列化 | advisory lock 序列化 |

## 最低資料庫權限（僅說明，沒有授予任何實際權限）

`SELECT`：accounts、account_identities、account_sessions、account_creations、account_sign_ins、account_memberships。`INSERT`：前五個。`UPDATE(revoked_at)` on sessions；`UPDATE(environment)` on accounts（僅為 `FOR SHARE`）。

## 正式上線前的門檻

- 此角色能插入任意 session 與 identity，等於可冒充任何帳號：必須只給登入元件，最好改用受限的 `SECURITY DEFINER` 函式。
- 撤銷不可復活（trigger 或函式）、proof 紀錄與 creation 紀錄的清除與保存期限、advisory lock 的吞吐上限、正式 verifier、登入開始的限流、真實配額數值、稽核，都未做。

## 測試

```sh
node --test test/office-account-signin.test.mjs              # 5，輸入規則與假 pool
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-signin-pg.integration.mjs  # 22（含父測試），真 PostgreSQL、兩個 pool、重啟、D1 比對
```

Schema：先套 `office-account-read-postgres.sql`，再套 `office-account-signin-postgres.sql`，只用專用的合成資料庫。
