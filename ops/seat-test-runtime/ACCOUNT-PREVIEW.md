# 主機本機瀏覽器預覽（預設關閉，待核准）

讓 owner 之後能在**自己電腦**的瀏覽器打開 Account 頁面的轉接層。本包只有來源與離線測試：沒有接線、沒有實際綁主機 port、沒有登入。檔案：`account-preview.mjs`、`account-preview.test.mjs`、`compose.account-preview.json`（預設不套用）。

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

- Host 必須剛好是 `127.0.0.1:<port>`（`localhost`、LAN 位址、別的 port 都 421）。
- 有 Origin 就必須剛好是 `http://127.0.0.1:<port>`；POST 一定要有。Fetch Metadata 說 `cross-site` 或 `same-site`（例如本機其他 port 的網頁）一律 403。
- 只收 GET、HEAD、POST；POST 要有 Content-Length，body 最多 64 KiB；路徑必須以單一 `/` 開頭。
- 往上游只帶白名單 header；`Forwarded`、`X-Forwarded-*` 等丟掉。Host 與 Origin 改寫成 Account server 自己的 `127.0.0.1:8090`，所以它原本的精確檢查不用改。
- 回應原樣傳回：`Set-Cookie`（`__Host-`、`Secure`、`HttpOnly`、`SameSite=Lax`）**不修改**；只有指向 Account 自己 origin 的 `Location` 改成 preview 的 origin。
- 上游連不到回 502，逾時 504；不記錄 body、cookie 或 header。

## 需要別人改的共用檔（本包沒有動）

1. `account.mjs`：在 `runAccount` 裡 Account server 啟動後，`startAccountRelay({ socketPath: paths.accountLink, targetPort: ACCOUNT_PORT })`，並在關閉時 `close()`；只在 `/account-link` 存在（套用了 override）時才啟動。
2. `layout.mjs`：`accountLink: join(root, "account-link/http.sock")`。
3. `role.mjs`：新角色 `account-preview`：讀 env，查 `account-preview` 別名在 preview 網路上的 IPv4 當 `listenAddress` 與 `interfaceAddress`，呼叫 `startPreview({ env, listenAddress, interfaceAddress, upstream: { socketPath: "/account-link/http.sock", port: 8090 } })`；`ready account-preview` 走既有的 ready 標記。
4. `Dockerfile`／`Dockerfile.dockerignore`：COPY `account-preview.mjs`；建立 `/account-link`（999 擁有、0700）讓新 volume 繼承。
5. `ops.mjs`：`account preview start|stop`，start 用 `-f compose.json -f compose.account-enabled.json -f compose.account-preview.json --profile account-preview up -d --wait account-preview`，port 從呼叫者環境讀；一般 `stop` 也要停 `account-preview`。
6. `runtime.test.mjs`：graph／compose 測試會因為新檔案與新 role 而需要更新。

## 使用前要核准的事項

1. 套用 `compose.account-preview.json`，並選一個專用的主機 port。
2. 發布到主機 `127.0.0.1:<port>`（新的本機暴露）。
3. 確認 Leo 的瀏覽器在 `http://127.0.0.1` 會保存 `Secure` 的 `__Host-` cookie（Chrome 與 Firefox 把 127.0.0.1 當安全來源，但沒在這裡實測）；如果不行，要另外核准本機 TLS，本包不做任何繞過。
4. 登入方式仍然是 H 的一次性 claim 檔；本包沒有新增任何登入。

## 測試

```sh
node --test ops/seat-test-runtime/account-preview.test.mjs
```

全部用暫存目錄的 Unix socket：假 Account server、relay、preview handler 與 client 都不開 TCP port。涵蓋 port／位址檢查、預設關閉、Host／Origin／Fetch Metadata／方法／大小的拒絕（被拒的請求都沒到上游）、header 白名單、Host／Origin 改寫、`Set-Cookie` 原樣、`Location` 對應、上游不在、relay 權限，以及 override 的形狀。

## 限制

- 沒有接線，沒有在 Docker 裡跑過；`enable_ip_masquerade=false` 的效果、Docker 發布到 127.0.0.1 的行為、瀏覽器的 Secure cookie 都沒在這裡驗證。
- 一次只服務一個 owner，沒有 TLS；只給本機使用。
