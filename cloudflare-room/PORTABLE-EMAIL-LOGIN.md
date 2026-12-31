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

## 未做

HTTP route、合成寄送畫面、與 Google 共用的 login admission（目前兩個核心各自有額度表）、真寄信、稽核。
