# 合成 Email 登入的轉接（portable、不分傳輸、預設關閉）

把既有的 [Email OTP 核心](ACCOUNT-EMAIL-LOGIN.md) 接到既有的 [sign-in 核心](ACCOUNT-SIGNIN.md)。只有一個新模組，兩個核心都沒有修改；**沒有 HTTP route、沒有 UI、沒有真寄信**。HTTP 與合成的寄送畫面是之後的片段。

```
createPortableEmailLogin({ login, signInStore, policy, addresses, environment: "test", now, timeoutMs, enabled })
  .bootstrap()                                                → { browser }
  .send({ browser, csrf, priorToken, email })                 → { status: "accepted" }（一律）
  .finish({ browser, csrf, priorToken, email, code })         → { status: "signed_in", token, csrf } | { status: "failed" }
```

- `login` 是 `createAccountEmailLogin`，由呼叫端建立並**注入假寄送**；這個模組從頭到尾看不到驗證碼，也不寫任何 log。
- `addresses` 是 server 固定的 1–8 個合成 `.invalid` 地址（canonical 拼法）。其他地址得到一樣的回答（send 一律 `accepted`、finish 一律 `failed`），而且**碰不到任何儲存**，不佔寄送或驗證額度。
- `browser` 是 Email 核心簽章的匿名值；`csrf` 必須是同一個值（等於 HTTP 層的 cookie 與 header 雙送）。缺少或不同就在讀任何東西之前拒絕。
- `priorToken` 是目前 session cookie 的原值（沒有或格式不對就當作 null），只以 digest 交給核心；send 與 finish 必須相同。
- `policy` 與 `signInStore` 同 sign-in 核心；`policy: null` 不建立帳號。

## 交接與 session

- Email 核心 `claim` 回傳的 verified 物件只存在這個 process 的記憶體，用與 Google 轉接相同的一次性 handoff（`createProofHandoff`）交給 sign-in；呼叫端傳入的 subject、proof 或其他欄位都不會被採用。
- session token 與 CSRF 是 CSPRNG（各 43 字），DB 只寫 SHA-256 digest；**sign-in 提交成功後**才把原值交給呼叫端去設 cookie。
- 所有拒絕（錯碼、重送、過期、未寄出、別的瀏覽器、prior 不符、sign-in 拒絕）都是同一個 `failed`，不帶任何值。
- 資料庫失敗或 COMMIT 不明會丟出 `E_ACCOUNT_UNAVAILABLE`，不回傳任何 cookie 值。這時驗證碼已用掉；若 sign-in 其實已提交，那個 session 沒有人持有 token，會自然過期。要重新寄碼。
- 新帳號是 pending：沒有 membership，不會成為 owner 或 operator。

## 測試

```sh
node --test test/portable-email-login.test.mjs              # 4，地址與雙送、交接、失敗、設定
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/portable-email-login-pg.integration.mjs  # 8（含父測試），真 PostgreSQL 上兩個核心加轉接
```

Schema：read → sign-in → email，只用專用的合成資料庫。

## 本機合成 HTTP 與假的瀏覽器內信箱（預設關閉）

`createPortableAccountServer` 只有在同時注入 `emailLogin`（本模組）與 `syntheticMailbox`
（`src/portable-email-synthetic-mailbox.mjs`）時才掛上以下 route；否則全部和以前一樣是 404。

| Route | 方法 | 說明 |
| --- | --- | --- |
| `/auth/email/test-login`、`/auth/email/test-login.js` | GET | 標示為「合成 Test Email 登入／合成 Test 信箱（假的）」的頁面與腳本，CSP 與 Google 合成頁相同 |
| `/auth/email/start` | GET（same-origin fetch） | 發簽章的匿名瀏覽器值，寫入**與 Google 合成登入同一個** `__Host-office-google-test` cookie；不寫資料庫 |
| `/auth/email/send` | POST JSON `{email}` | 要求驗證碼；回 202 `{status:"accepted"}`，不論地址是否在白名單 |
| `/auth/email/synthetic-mailbox` | POST（無 body 或 `{}`） | 假的寄送：只對要求它的同一個仍有效的簽名瀏覽器值**且**同一個 prior session 顯示一次驗證碼，之後即消失 |
| `/auth/email/verify` | POST JSON `{email, code}` | 成功 commit 後才發 Secure/HttpOnly session cookie 與 CSRF cookie；拒絕一律 401 `signin_failed`、不發 cookie；未知 commit 或儲存失敗 503、不碰 cookie |

- 三個 POST 都在讀 body、呼叫任何服務或資料庫之前檢查：Fetch Metadata 為 same-origin fetch、Origin 完全等於本 server、
  `X-Account-CSRF` 等於 cookie 中的簽章瀏覽器值。Host 檢查、`/api/workspace`、`/auth/logout`、`/snapshot` 不變。
- 假信箱只存在 process 記憶體：以瀏覽器值與 prior session 的 SHA-256 digest 為鍵，TTL 預設 60 秒（上限 120 秒）、
  最多 64 筆，取出即刪。綁定來自 server 自己的 send 請求（`AsyncLocalStorage`），不是來自訊息內容。Email 核心的
  `deliver` 只有在綁定存在、環境為 `test`、地址為 `.invalid` 時才回 true。
- 驗證碼只出現在 POST 回應的 JSON body；不在任何 URL、query、redirect、`Location`，也不記錄。沒有寄出任何 Email、沒有 SMTP 或供應商。
- 共用：若同時啟用 Google 與 Email，兩個核心必須用同一個簽章 secret 與同一個 `.invalid` origin，於是兩邊接受同一個瀏覽器值
  （測試以 Google `/auth/google/start` 發的值完成 Email send）。**這不代表跨方法隔離**：兩個方法仍各自計額度，
  共用跨方法 admission 是另一個尚未接受的 patch（A）。在 A 被接受之前，Email 合成登入應維持關閉，只在明確的本機 Test 模式開啟。
- 新帳號為 pending，沒有自動 owner/operator。

## 測試（HTTP）

```sh
node --test test/portable-email-synthetic-mailbox.test.mjs                  # 2，綁定、一次性、TTL、上限
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/portable-email-login-http-pg.integration.mjs             # 10（含父測試），真 loopback HTTP + 真 PostgreSQL
ROOM_PG_BIN=<含 initdb 的目錄> \
  OFFICE_PREVIEW_TEST_SCENE=<預渲染 scene.svg> \
  node --test ../tests/portable-runtime/email-login-runtime.test.mjs        # 3，--email-login 組裝、同瀏覽器跨方法、smoke（不需 python3）
```

## 整合修正（Patch C）

- Email opt-in runtime 套用 `office-account-admission-postgres.sql`，Google 與 Email 兩個 core 皆收
  `sharedAdmission: { limit: 8 }`，兩個 PG store 皆 `sharedAdmission: true`。兩者使用同一個單一程序的
  合成時鐘（`Date.now`）；**不提供任何多主機時鐘偏移保證**。預設模式與 `--account-login`（僅 Google）不變，
  不接 shared admission。
- `GET /auth/google/start` 與 `GET /auth/email/start`：若瀏覽器已持有本 core 自己驗證為簽章有效且仍存活的
  共用 bootstrap cookie，原值沿用（不重發 Set-Cookie、不延長期限）；缺少、無效、偽造或過期才簽發新值；
  登入成功時照舊清除。因此一般瀏覽器切換方法會落在同一個 digest，由 shared admission 拒絕第二種方法
  （Google 409 `login_in_progress`；Email 一律 202 但不產生代碼）。
- Email 在 shared gate 拒絕時沿用舊有行為：只花費方法本地的寄送預算計數，這只是速率計數器，
  shared admission 與 challenge 皆零寫入（runtime 測試斷言）。
- `/account` 只在 Email opt-in 時顯示「合成 Test Email 登入（不寄出真實郵件）」／
  "Synthetic Test Email sign-in (no real email is sent)" 連結，無真實 provider。
- 新 smoke 模式 `--synthetic --smoke --account-login --email-login`：Google owner 流程後，Email 寄送 →
  合成信箱 → 驗證 → pending 工作區 403、owner Office／meeting 讀取拒絕 → 登出；不寄任何信。

## 未做

真寄信、稽核、多主機時鐘偏移保證。
