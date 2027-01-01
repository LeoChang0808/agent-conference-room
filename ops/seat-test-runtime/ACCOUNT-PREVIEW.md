# 主機本機瀏覽器預覽（預設關閉，待核准）

讓 owner 之後能在**自己電腦**的瀏覽器打開 Account 頁面的轉接層。已接進 runtime，但預設關閉：compose.json 裡沒有任何 port，開關都是 `"false"`；只有 `compose.account-preview.json`（預設不套用）會發布主機 port。沒有實際綁過主機 port、沒有登入。檔案：`account-preview.mjs`、`account-preview.test.mjs`、`compose.account-preview.json`，以及下面「接線」列出的既有檔案。

## 形狀

```
瀏覽器 ──http://127.0.0.1:<port>──▶ 主機 loopback ──▶ account-preview 容器（preview 網路）
        ──Unix socket（account-link 記憶體 volume，0600）──▶ account 容器內的 relay ──▶ 127.0.0.1:8090（Account server）
```

- **Account 容器維持私有**：仍然只在 `db` 網路、沒有 port、server 只綁自己的 127.0.0.1。它只多掛一個記憶體 volume `account-link`，裡面的 relay socket 把連線原樣接到 127.0.0.1:8090。
- **preview 容器**是主機唯一碰得到的東西：只在新的 `preview` 網路（發布 port 需要非 internal 網路；override 關掉 IP masquerade，讓它不能往外連，這點沒在這裡驗證過），不在 `db` 或 `edge`。compose 只發布到主機的 `127.0.0.1:<port>`，沒有 LAN、沒有 0.0.0.0。
- **port 必須明確給**（`AI_OFFICE_ACCOUNT_PREVIEW_PORT`，沒給 compose 直接拒絕），1024–65535，不能是 8787、18765、8765。開關 `AI_OFFICE_ACCOUNT_PREVIEW_ENABLED` 預設 `false`，不是 `"true"` 就 `E_PREVIEW_DISABLED`。
- **監聽位址**只能是 loopback，或 preview 容器自己那張網卡的位址（像 gateway 用自己的別名位址）；`0.0.0.0`、`::` 與其他位址一律 `E_PREVIEW_ADDRESS`。

## 轉接層的規則

- 先檢查請求格式，有任何模糊就拒絕，而且一律在碰到 relay 之前：
  - Host、Origin、Content-Length、Content-Type、Cookie、Sec-Fetch-Site／Mode／Dest／User、x-account-claim、x-account-csrf 只能各出現一次（重複 400）。
  - 任何 `Transfer-Encoding`（包括 chunked、和 Content-Length 同時出現）400。
  - `Expect`（包括 `100-continue`）417：server 在送出 100 Continue 之前就回絕，handler 本身也會拒絕。
  - 只收 HTTP/1.1；GET、HEAD 帶非零 body 400；Content-Length 必須是不含正負號、不以 0 開頭的十進位數。
  - 路徑只接受 origin-form：單一 `/` 開頭、可見 ASCII、合法的 `%XX`，沒有 `.`／`..` 段（含編碼），最長 2048；absolute-form、`*`、反斜線、`#` 都 400。CONNECT 與 Upgrade 直接斷線。
- Host 必須剛好是 `127.0.0.1:<port>`（`localhost`、LAN 位址、別的 port 都 421）。
- 有 Origin 就必須剛好是 `http://127.0.0.1:<port>`；POST 一定要有。Fetch Metadata 說 `cross-site` 或 `same-site`（例如本機其他 port 的網頁）一律 403。
- 只收 GET、HEAD、POST；POST 要有 Content-Length，body 最多 64 KiB；路徑必須以單一 `/` 開頭。
- 往上游只帶白名單 header；`Forwarded`、`X-Forwarded-*` 等丟掉。Host 與 Origin 改寫成 Account server 自己的 `127.0.0.1:8090`，所以它原本的精確檢查不用改。
- 回應原樣傳回：`Set-Cookie`（`__Host-`、`Secure`、`HttpOnly`、`SameSite=Lax`）**不修改**；只有指向 Account 自己 origin 的 `Location` 改成 preview 的 origin。
- 上游連不到回 502，逾時 504；不記錄 body、cookie 或 header。

## 接線（預設關閉）

1. `compose.json`：新 service `account-preview`（profile `account-preview`，`AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "false"`，**沒有 port**，只在 `preview` 網路，只掛 `account-link`，健康檢查 `ready account-preview`，等 account healthy）。新網路 `preview` 在這裡是 `internal: true`。新記憶體 volume `account-link`（tmpfs、999、0700），只有 account 與 account-preview 掛。account 多了 `AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "false"` 與 `account-link`，網路仍只有 `db`。
2. `compose.account-preview.json`（核准後才由使用者自己套）：只加三樣東西：兩個 service 的開關改成 `${AI_OFFICE_ACCOUNT_PREVIEW_ENABLED:-false}`（套了也還是關，要再明確設 `true`），preview 的 port `127.0.0.1:<port>:<port>`（沒給 port 就拒絕），以及 `preview` 網路改成非 internal（發布 port 需要）並關掉 IP masquerade。
3. `account.mjs`：Account server 啟動後，只有開關剛好是 `"true"` 才啟動 relay（`/account-link/http.sock`，0600）；關閉時先關 relay 再關 server。
4. `account-preview.mjs`：`runPreview`：開關與 port 先檢查（不查 DNS），再查 `account-preview` 別名，位址必須是這個容器自己的網卡，才在那個位址與明確 port 上監聽，ready 後等到收到停止訊號。
5. `role.mjs`：新角色 `account-preview`，`ready account-preview`。`layout.mjs`：`accountLink`、`PREVIEW`。
6. `Dockerfile`／`Dockerfile.dockerignore`：COPY `account-preview.mjs`，建立 999、0700 的 `/account-link`。
7. `ops.mjs`：`account preview start|stop`，只用一般的 compose.json（所以會以 `E_PREVIEW_DISABLED` 失敗、不發布 port，這是預期）；`stop` 與 `account stop` 也會停 account-preview。`ops.mjs` 永遠不套 `compose.account-preview.json`。

核准後的啟動方式（本包沒有執行過）：

```sh
AI_OFFICE_ACCOUNT_PREVIEW_ENABLED=true AI_OFFICE_ACCOUNT_PREVIEW_PORT=<專用 port> \
  docker compose -f compose.json -f compose.account-enabled.json -f compose.account-preview.json \
  -p ai-office-seat-test --profile seat-test --profile account --profile account-preview up -d --wait account-preview
```

## Cookie 與同一台電腦上的其他服務

`__Host-` cookie 綁的是主機名稱，**不分 port**：瀏覽器會把 `127.0.0.1` 的 cookie 送給 `127.0.0.1` 上任何 port 的服務，任何 port 上的網頁也能寫入同名的 `127.0.0.1` cookie。所以：

- 合成 Test 一律用**全新、專用的瀏覽器設定檔**（例如 Chrome 新的 profile，或 Firefox `-P` 新設定檔），只開這個預覽，不登入其他東西、不開其他 `127.0.0.1` 頁面，用完就關。
- 同一台電腦上其他在 `127.0.0.1` 監聽的服務（開發伺服器、其他工具）在那個設定檔裡都看得到這個 session cookie，也能蓋掉它。預覽期間不要在那個設定檔打開它們。
- Origin 仍然精確到 port，所以其他 port 的網頁不能對預覽送出寫入請求（Origin 或 Fetch Metadata 會擋下）；但 cookie 本身沒有 port 隔離，這是瀏覽器的規則，本包無法改。
- 可能的改進：專用的 `*.localhost` 主機名稱（例如 `ai-office-test.localhost`）會有自己的 cookie。只有在不改 DNS 或 hosts 檔、瀏覽器自己把它解析到 loopback 並當作安全來源的情況下才考慮；這裡**沒有驗證**（Safari 的行為尤其不確定），所以目前不採用，也不做任何繞過。

## 使用前要核准的事項

1. 套用 `compose.account-preview.json`，並選一個專用的主機 port。
2. 發布到主機 `127.0.0.1:<port>`（新的本機暴露）。
3. 確認 Leo 的瀏覽器在 `http://127.0.0.1` 會保存 `Secure` 的 `__Host-` cookie（Chrome 與 Firefox 把 127.0.0.1 當安全來源，但沒在這裡實測）；如果不行，要另外核准本機 TLS，本包不做任何繞過。
4. 用全新專用的瀏覽器設定檔（見上一節）。
5. 登入方式仍然是 H 的一次性 claim 檔；本包沒有新增任何登入。

## 測試

```sh
node --test ops/seat-test-runtime/account-preview.test.mjs
```

全部用暫存目錄的 Unix socket：假 Account server、relay、preview handler 與 client 都不開 TCP port。被拒的請求用原始 socket 送出，而且從不送出被拒請求的 body，所以各平台讀到的回應一致（macOS 上的 EPIPE 就是舊測試在 server 已回絕後還在寫 70000 bytes 的 body）。涵蓋上面每一種格式攻擊、 port／位址檢查、預設關閉、Host／Origin／Fetch Metadata／方法／大小的拒絕（被拒的請求都沒到上游）、header 白名單、Host／Origin 改寫、`Set-Cookie` 原樣、`Location` 對應、上游不在、relay 權限，以及 override 的形狀。接線後另外涵蓋：relay 到 Account 的 24 個同時請求各拿到自己的回應；關閉時閒置連線立刻斷、socket 檔移除、之後預覽回 502；前一次當掉留下的 stale socket 會被取代，路徑上是一般檔案則拒絕；relay 只撥 127.0.0.1:8090，其他一律只走 Unix socket（測試攔下任何 TCP 連線）；開關與 port 的順序；以及用假 port 18790 離線跑 `docker compose config`（不需要 daemon），確認只有 preview 綁 127.0.0.1、Account 仍只在 db。
- 「不能往外連」只在離線層面證明：測試中沒有任何 TCP 撥出，compose 裡 preview 只在自己的網路且關掉 masquerade；實際 Docker 網路行為要 Dot 的 Docker QA 確認。

## 限制

- 沒有在 Docker 裡跑過（Dot 會另外做 Docker QA，主機啟用前要再核准）；`enable_ip_masquerade=false` 的效果、Docker 發布到 127.0.0.1 的行為、瀏覽器的 Secure cookie 都沒在這裡驗證。
- 一次只服務一個 owner，沒有 TLS；只給本機使用。
