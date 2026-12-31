# Portable Account HTTP adapter（本機合成、預設關閉）

`src/portable-account-server.mjs`：既有兩條 Account 路由在 loopback 上的版本，合約沿用 `account-worker.mjs`。沒有任何 runtime 匯入它；沒有登入、provider 或憑證。

```
createPortableAccountServer({ enabled, scope: { officeId, roomId }, reader, refresher, logouter, requestTimeoutMs })
  → { start(), close() }          // start 只綁 127.0.0.1 的暫時 port
```

| 路由 | 結果 |
|---|---|
| `GET /api/workspace` | 200 workspace／401／403／503。讀取與 idle 延展走 [refresh](ACCOUNT-REFRESH.md) |
| `POST /auth/logout` | 204（清兩個 cookie）／401／403／503。走 [logout](ACCOUNT-LOGOUT.md) |

其他：`enabled` 非 `true` 時全部 404；錯方法 405；有 body 400。另外注入登入服務時才有的合成 Test 登入路由，見 [PORTABLE-GOOGLE-LOGIN.md](PORTABLE-GOOGLE-LOGIN.md)。

- **Host** 必須等於 `127.0.0.1:<port>`。帶 `Origin` 時必須等於 server origin；`POST` 一定要帶。
- **來意**（兩條路由，在呼叫任何 service 前判斷；不符回 403）。因為讀房間會延展 idle 期限，帶著 cookie 的連結或跨站請求不能觸發它：
  - 帶任何 `Sec-Fetch-*`：必須剛好一個 `Sec-Fetch-Site: same-origin` 和一個 `Sec-Fetch-Dest: empty`；`Mode` 若有只能是 `cors`／`same-origin`；不得有 `Sec-Fetch-User`。重複、大小寫不同、缺一都拒絕。
  - 完全沒有 metadata：必須帶精確 `Origin`（程式化的 synthetic client）。兩者都沒有就拒絕。
  - 這擋的是瀏覽器裡的跨站情境；非瀏覽器程式可以自行填 header，身分仍只靠 session cookie。同源頁面自己發起的 fetch 會延展。
- **上限** `maxActive`（預設 16，超過回 503、不清 cookie；算到 service 工作結束為止）、`maxConnections`（預設 64，超過直接斷線）。
- **Cookie** `__Host-office-account-test`，剛好一個、43 字 base64url。server 只把 SHA-256 digest 交給 service；不寫任何 log。
- **帳號** 只來自已驗證的 session。request 的其他 header、query 不影響身分。
- **房間** 由 server 固定一間。query 只能省略，或完全等於 `?officeId=…&roomId=…`；其他寫法在 session 有效時回 403、無效時 401，且不讀房間、不延展。
- **CSRF** `X-Account-CSRF` 為 43 字，digest 由 logout service 逐位置比對。
- **503** 代表結果可能不明（含 COMMIT 不明、逾時），**絕不清 cookie**。重送 logout：已生效得 401，否則完成。逾時後不會再開始新的寫入，但已開始的交易可能完成。

與 D1 的差異（刻意更嚴）：D1 未帶參數時挑該帳號第一個已核准房間，這裡是 server 固定一間（其他帳號得 403）；D1 接受單一 `officeId`、任意順序、百分號編碼與多餘參數，這裡都拒絕；帶 body 回 400；D1 接受沒有 `Origin` 也沒有 metadata 的 `GET`（包含直接開網址），這裡一律 403，比對測試因此讓每個請求帶明確的 `Origin`；錯 Host／Origin 回 403（D1 以 URL origin 回 404）。

## 合成 Email OTP 登入（預設關閉）

只有注入 `emailLogin` 與 `syntheticMailbox` 時才有 `/auth/email/*`；否則 404。細節、假的瀏覽器內信箱與限制見
PORTABLE-EMAIL-LOGIN.md。它沿用 Google 合成登入的簽章瀏覽器 cookie，不另建 cookie 機制；不宣稱跨方法隔離。

## 正式上線前的門檻（未做，也沒有授予任何權限）

1. **DB 層不可復活：** 欄位權限擋不住把 `revoked_at` 改回 `NULL`。需 trigger 禁止清除撤銷，或受限的 `SECURITY DEFINER` 函式。
2. 列鎖用的 `environment` 欄 `UPDATE` 權限要收窄。
3. 登入流程（Google／Email 的 synthetic flow 是下一片，本片沒有）、session 簽發、TLS 與對外入口、速率限制、稽核。

## 測試

```sh
node --test test/portable-account-server.test.mjs              # 11，真 loopback HTTP、記憶體資料
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/portable-account-server-pg.integration.mjs  # 10（含父測試），真 loopback HTTP + 真 PostgreSQL
```

`test/portable-account-server-d1.test.mjs`（1）對同一串請求比較原始 `account-worker.mjs`（跑在 SQLite 上，不是 D1）的狀態碼、body、cookie；需要 `jose`。

Cookie 帶 `Secure`，純 HTTP 的 loopback 上瀏覽器不一定會保存；測試用 client 自行帶 header。
