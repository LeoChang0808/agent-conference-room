# MCP Events 的 DNS resolver 與 HTTPS transport（G3，離線、沒有接線）

填上 [G2](OFFICE-MCP-EVENTS-DELIVERY.md) 留下注入的兩個介面：`resolve(hostname, { signal })` 與 `transport.post(request)`。**沒有任何模組匯入這個檔案**，它自己不開 socket、不讀 proxy 環境變數、不寫日誌。要用它，要另外做一個經審查的接線步驟，用真的 `dns.promises.lookup` 和 `tls.connect` 建起來。

```
createPublicResolver({ lookup, limits: { timeoutMs ≤ 2000, maxAnswers ≤ 16 }, sleep })
  → resolve(hostname, { signal }) → [{ address, family }]
createPinnedHttpsTransport({ connect, limits, sleep[, env] })
  → { post({ address, family, port, servername, host, path, headers, body, timeoutMs, maxResponseBytes, signal }) → { status, body }, stats() }
limits = { connectTimeoutMs ≤ 5000, timeoutMs ≤ 10000, maxRequestBytes = 262144, maxResponseBytes ≤ 65536,
           maxHeaderBytes ≤ 16384, maxHeaderCount ≤ 64, maxInFlight ≤ 16 }   // 全部必填，沒有預設
```

錯誤一律是帶 `reason` 的 Error，reason 只會是 G2 的 `timeout`、`unreachable`、`tls`、`blocked_address`、`response_too_large`。回應只交出 status 和有上限的 body。

## Resolver

- `lookup` 注入：正式環境是 `dns.promises.lookup`，用系統的 resolver，呼叫時帶 `{ all: true, order: "verbatim" }`，不用 DNS-over-HTTPS 或第三方。測試用表格。
- 主機名用 G1 的 `callbackUrl` 規則（小寫 DNS 名稱、不可 IP 字面值、不可結尾點、拒絕 `localhost`、`.local`、`.internal` 等）。不合格就 `blocked_address`，而且根本不查。
- 有時限（`sleep` 加 `signal`）、最多 `maxAnswers` 筆；空的、太多、格式不對、family 不符或出錯就 `unreachable`，逾時 `timeout`。
- 回傳**全部**答案（IPv6 正規化），由 G2 的 `createDestinationGuard` 判斷：每一筆都要公開才通過。所以公開與私有混合的 rebinding 答案、IPv4-mapped、NAT64（兩段）、6to4、Teredo、文件用位址、metadata 位址、ULA 全部擋下（測試逐一驗證）。沒有 cache，每次都重查。

## Transport

- **連到釘住的 IP，TLS 驗原本的主機名。** 給 `connect` 的選項固定為：`host` 是釘住的位址、`port: 443`、`servername` 是 callback 主機名、`rejectUnauthorized: true`、Node 自己的 `checkServerIdentity`、`minVersion: "TLSv1.2"`、ALPN 只有 `http/1.1`、`autoSelectFamily: false`、`agent: false`，`lookup` 一被呼叫就丟錯（不可能有第二次 DNS 查詢）。transport 從不傳 `ca`：正式環境用系統的 CA。建構時多給任何選項（例如 `ca`、`rejectUnauthorized`）都拒絕，`NODE_TLS_REJECT_UNAUTHORIZED=0` 時拒絕建構。
- **連上之後再檢查一次：** `authorized === true`、協定是 TLS 1.2 或 1.3、ALPN 是 http/1.1 或沒有協商；`remoteAddress` 正規化後必須等於釘住的位址而且是公開位址，否則關掉 socket（`tls` 或 `blocked_address`）。
- **送出前的檢查（不符就不連線）：** 位址公開且 family 相符、port 443、`servername` 是合格主機名且等於 `host`；header 恰好是 G2 那五個，值不含 CR/LF/NUL、長度 ≤ 1024；path 以 `/` 開頭、≤ 2048、只有可見 ASCII；body 是 Buffer、≤ 262144 bytes。
- **請求：** 手寫 HTTP/1.1，`POST <path>`，`host`、G2 的五個 header、`content-length`、`user-agent: ai-office-mcp-events/1`、`accept: application/json`、`connection: close`。沒有 `accept-encoding`、沒有 `transfer-encoding`。body 就是簽章的那組 bytes，一次寫完。
- **沒有 proxy、沒有重用、不跟隨轉址：** 不讀 `HTTP(S)_PROXY`、`NO_PROXY`、`NODE_USE_ENV_PROXY`（測試在行程裡設了也沒有影響）。一次交換就關 socket。3xx 原樣回傳 status（G2 轉成 `redirect`），`Location` 不讀。
- **回應上限：** 狀態列加 header 超過 `maxHeaderBytes` 或行數超過 `maxHeaderCount` 就 `response_too_large`；跳過一次 `100 Continue`，其他 1xx 或第二次 100 都是 `unreachable`；`content-encoding` 不是 identity、同時有 `content-length` 與 `transfer-encoding`、重複的 `content-length`、格式錯誤、沒回應就關線都是 `unreachable`。body 依 content-length、chunked 或關線讀取，讀到 `min(maxResponseBytes, limits.maxResponseBytes) + 1` bytes 就停並關掉 socket（即使對方還在送），G2 把多出來的那一個 byte 轉成 `response_too_large`。
- **時間：** 連線加 TLS 握手 ≤ `connectTimeoutMs`，整個交換 ≤ `min(timeoutMs, limits.timeoutMs)`；`signal` 中止立刻結束。都回 `timeout`。
- **`maxInFlight`** 從連線開始算到 socket 真的 `close` 為止，不是 promise 結束就算；對方不理會關閉時，名額一直被占著（有測試）。

## 需要改 G2 的地方（沒改，交給 G session）

1. **`postSigned` 把 transport 丟出的 `blocked_address` 和 `response_too_large` 變成 `unreachable`。** 現在 catch 只保留 `timeout` 和 `tls`。所以 socket 連到別的位址、header 太大，G2 看到的是 `unreachable`（仍然不送、照樣重試，只是原因不精確）。建議 `src/office-mcp-events-delivery.mjs` 的 `postSigned` catch 改成：
   ```js
   return { reason: ["timeout", "tls", "blocked_address", "response_too_large"].includes(error?.reason) ? error.reason : "unreachable" };
   ```
   body 超過上限那條路不受影響（transport 回 cap + 1 bytes，G2 自己判斷）。
2. **G2 的 13 個 delivery cases 沒辦法換 transport 重跑。** `test/contracts/mcp-events-delivery-cases.mjs` 裡每個 case 都用 `harness(backend())`，固定用 `mockTransport()`。建議讓 case 的參數多一個 `transport` 工廠：`run({ backend, transport })`，每個 `harness(backend(), …)` 多傳 `transport: transport?.()`，而 mock 的 `sent`／`script` 由一個包住真 transport 的 adapter 提供。這裡改用 G2 的 `createDestinationGuard`、`createCallbackVerifier`、`postSigned` 加上這個 transport 做端對端測試（驗證 challenge、簽章涵蓋線上 bytes、redirect、太大、TLS、204）。

## 未做、未定

- 沒有真的 DNS、沒有連線到任何地方、沒有系統 CA 的實測；正式 runtime 要確認映像檔有系統 CA store。
- 對外網路、是否經過 proxy（若只能走 proxy，要另外設計 CONNECT 到釘住的 IP、TLS 仍端對端）、接到 outbox／gateway／runtime，都要 Leo 另外核准。
- 測試用的 TLS 1.1 伺服器：只確認交換不會成功，沒有斷言原因一定是 `tls`（本機 OpenSSL 的安全等級可能先擋下）。

## 測試

```sh
node --test test/office-mcp-events-transport.test.mjs   # 17，需要 openssl；不開 port、不連網路
```

測試開始時用 openssl 在暫存目錄產生一次性的 CA 與四張憑證（正確名稱、錯誤名稱、過期、自簽），結束就刪掉，從不寫進專案目錄或 commit。TLS 跑在 `duplexPair()` 的記憶體串流上：伺服端是 `TLSSocket({ isServer: true })`，客戶端是 `tls.connect({ socket })`，測試自己的 connect 包裝加上測試 CA 和模擬的 `remoteAddress`。
