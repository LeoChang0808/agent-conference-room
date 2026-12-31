# 合成 Test 登入（portable、loopback、預設關閉）

把既有的 [Google 登入 state 核心](ACCOUNT-OIDC-LOGIN.md) 接到既有的 [sign-in 核心](ACCOUNT-SIGNIN.md)，掛在 [portable Account HTTP](PORTABLE-ACCOUNT-HTTP.md) 上。**這不是 Google 登入**：provider 是 server 自己持有的合成替身，沒有網路、沒有憑證、沒有外部跳轉。兩個核心都沒有修改。

```
createSyntheticGoogleProvider({ subject: "synthetic-…", now, maxPending })   // server 端合成 provider
createPortableGoogleLogin({ login, signInStore, policy, environment: "test", now, timeoutMs, enabled })
  .bootstrap() / .start({ browser, priorToken }) / .finish({ browser, priorToken, callback })
createPortableAccountServer({ …, googleLogin, syntheticProvider, loginOrigin: "https://….invalid" })
```

三個參數都給才掛路由；少一個就不掛（404），格式不對就在建立時拒絕。原本的 `/api/workspace`、`/auth/logout`、`/snapshot` 行為不變。

## 流程（瀏覽器看到的）

| 步驟 | 路由 | 條件 |
|---|---|---|
| 1 | `GET /auth/google/test-login`（＋`.js`） | 一般導覽；頁面寫明「合成 Test 登入，不是 Google」 |
| 2 | `GET /auth/google/start` | 同源 fetch。回 `{ csrf }` 並設 `__Host-office-google-test`（簽章匿名值，5 分鐘，HttpOnly）。不寫 DB |
| 3 | `POST /auth/google/start` | 同源 fetch、精確 `Origin`、`X-Account-CSRF` 等於該 cookie。回同源的 `location` |
| 4 | `GET /auth/google/synthetic-authorize?…` | 同源導覽；合成同意頁，一個表單按鈕 |
| 5 | `POST /auth/google/synthetic-authorize` | 精確 `Origin`、同源導覽、帶登入 cookie、body 只有一個 `state`，而且是**開始這個 state 的同一個 browser 與 prior session**。合成 provider 發一次性 code，303 到 callback |
| 6 | `GET /auth/google/callback?state&code` | 同源導覽、帶登入 cookie。成功提交後 303 `/account` 並設 session cookie |

- **身分只來自 server：** subject 由 provider 設定固定；callback 的其他 query 參數（例如 `sub`、`email`）一律不用。state 核心回傳的 verified 物件只存在這個 process 的記憶體，交給 sign-in 的 verifier 時用一次性的 `WeakSet` 核對，瀏覽器送的任何值都不會成為 proof。
- **綁定：** browser 值、state、PKCE（S256）、nonce、client、redirect URI、prior session，全部沿用 state 核心；合成 provider 的 code 是 CSPRNG、60 秒、只能用一次，綁定該次請求的 nonce 與 challenge，錯的嘗試也會燒掉 code。
- **Session：** token 與 CSRF 是 CSPRNG（各 43 字），DB 只寫 SHA-256 digest。sign-in **提交成功後**才設 `__Host-office-account-test`（HttpOnly）與 `__Host-office-csrf-test`，同時清掉登入 cookie。屬性與 D1 相同：`Path=/; Secure; SameSite=Lax`。
- **同意綁定：** `POST /auth/google/start` 成功後，server 把 state 綁到該 browser 值與 prior session 的 SHA-256 digest（只存在 provider 的記憶體，隨該請求一起在 5 分鐘內過期，只能綁一次）。同意時兩個 digest 都要相同；不符、未綁定、過期都回同一個失敗導覽，**而且不動那個 state**，原 browser 仍可完成。
- **失敗頁：** 只有剛好 `GET /account?signin=failed` 會顯示合成 Test 登入未完成與重新開始的連結（同樣只在注入登入服務時）；其他 query 照舊 404，沒有任何可帶入的跳轉目標。
- **錯誤等價：** callback 的所有拒絕（重放、別的瀏覽器、竄改 state／code、過期、prior 不符、sign-in 拒絕）都是同一個 `303 /account?signin=failed`，不帶 Set-Cookie。結果不明（DB 失敗、COMMIT 不明、逾時）是 503，不設也不清任何 cookie；這時 proof 已用掉，要重新開始。
- **沒有 open redirect：** 只有固定路徑；provider 的授權網址必須以固定的 `https://oidc-synthetic.invalid/authorize?` 開頭，才換成同源的同意頁，其他一律 503。
- **不授權：** 新帳號是 pending，沒有 membership，讀房間得 403；不會成為 owner 或 operator。

## loopback 與 `.invalid` 的對應

state 核心只接受 `https://….invalid` origin，用來簽 browser 值與組 redirect URI。HTTP 層先確認 Host 剛好是 `127.0.0.1:<port>`、路徑剛好是 `/auth/google/callback`，再把 `loginOrigin + 原始路徑與 query` 原樣交給核心。這是唯一的對應，不改 query、不接受別的路徑或 host。

## 真 Chrome 上的限制（未驗）

Cookie 都帶 `Secure` 與 `__Host-` 前綴。Chrome 把 `http://127.0.0.1` 視為安全來源，但是否在純 HTTP 的 loopback 上保存 `Secure` cookie，**這裡沒有用真瀏覽器驗過**。若家機 Chrome 不保存，不放寬 cookie；最短的安全路徑是 loopback 上的本機 TLS（例如 `https://127.0.0.1` 自簽憑證，只綁 loopback），屬於部署設定，需另外核准。

## 測試

```sh
node --test test/portable-google-login.test.mjs              # 6，合成 provider（含同意綁定）、交接給 sign-in、設定、location 對應
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/portable-google-login-pg.integration.mjs  # 14（含父測試），真 loopback HTTP + 真 PostgreSQL，瀏覽器以 cookie jar 模擬
```

Schema：read → sign-in → oidc，只用專用的合成資料庫。

## 正式上線前的門檻（未做，也沒有授予任何權限）

真 Google provider 與憑證、對外入口與 TLS、Google OAuth 設定、帳號連結、Email OTP 的 HTTP、稽核、登入開始以外的限流，都不在這片。Account UI（`/account`）沒有改，登入入口是 `/auth/google/test-login`。
