# 真席位 Test 的 MCP gateway（只有 handler、預設關閉）

`src/office-mcp-gateway.mjs` 是公開路徑上的 MCP 過濾層，只給真席位 Test 用。它只是 request handler：**不開 socket、不綁 port、沒有網域、不讀 token、不呼叫任何 provider**，也沒有資料庫憑證。沒有任何 runtime、server 或 Worker 匯入它。憑證與任務的判斷全部交給注入的 seat gate（`inspect` 加五個任務操作），gateway 本身不做授權決定。

```
createOfficeMcpGateway({ enabled, killSwitch, gate, allowedHost, bearerPattern, limits, now, sleep, log, random })
  → { handle({ method, path, headers, body }), sessionCount(), stats() }
createGatewayNodeListener(gateway, { maxBodyBytes, bodyTimeoutMs, maxHeaderCount }) → (req, res) => …
```

- `gate`：`inspect(bearer) → { seat, scopes }` 與 `write`、`readTask`、`readEvent`、`readInbox`、`ackInbox(bearer, input)`，和 [seat 憑證 gate](ROOM-SEAT-CREDENTIAL.md) 同一介面。真席位的 gate（`aot_` 前綴、Test 命名空間）是 P1；gateway 在另一個程序時，gate 要經過 core 網路的內部呼叫，這段還沒做。
- `allowedHost`、`bearerPattern`（必須是 `^…$`、無 flag）和全部 `limits` 由 server 給，沒有預設值；上限見 `GATEWAY_LIMIT_BOUNDS`。
- `enabled` 不是 `true`，或 `killSwitch()` 回傳的不是恰好 `false`（包括丟錯），一律 503，不碰 gate，並清掉所有 session。kill switch 在請求開始時讀，**每次 gate 呼叫回來後也再讀一次**：這時已開啟就回 503、不建 session、不把 gate 的回答交出去。開關放在資料庫之外（例如 env 或檔案），由 server 決定。
- `stats()` 只回數量（session、進行中的請求、未知憑證佔用的名額、限流表大小），沒有任何 key、digest 或 session ID。

## 每個請求的順序

1. kill switch。
2. 路徑必須恰好是 `/mcp`（沒有 query、結尾斜線或編碼變體），否則 404。只收 `POST`、`DELETE`；`GET`（SSE 串流）回 405 `Allow: POST, DELETE`，**相容性未定**；其他方法 405。
3. header：有 `Origin` 就 403。只接受固定清單（`host`、`authorization`、`content-type`、`content-length`、`accept`、`accept-encoding`、`accept-language`、`user-agent`、`sec-fetch-mode`、`mcp-session-id`、`mcp-protocol-version`），以及 edge 會加、一律忽略也不記錄的 `cf-*`、`cdn-loop`、`x-forwarded-for`、`x-forwarded-proto`、`forwarded`、`via`、`true-client-ip`、`x-real-ip`；其他（含 `cookie`、method override）400。`Host` 不符 421。`Authorization: Bearer` 格式不符 401。
4. **未知憑證的名額：** 沒有有效 session 的憑證（包括還沒開 session 的有效憑證）要先佔一個失敗驗證名額才能問 gate；這分鐘已失敗的次數加上正在問的數量達到 `failedAuthPerMinute` 就 429，不問 gate、也不進限流表。所以同時湧入的未知 token 最多只有這麼多個到達 gate。inspect 成功就立刻歸還名額；失敗才算一次失敗。已有 session 的憑證不受這個名額影響。
5. 每個憑證同時進行中的請求最多 `maxPendingPerCredential` 個，超過 429；每分鐘請求數另有上限。限流表本身最多 `failedAuthPerMinute + maxSessions` 個憑證，超過的新憑證 429。
6. **每個請求都先 `gate.inspect`**，有 `callTimeoutMs` 上限（逾時 504）。失敗就 401，並結束那個憑證的所有 session。
7. body：`Content-Type: application/json`（415）、`Accept` 同時有 `application/json` 與 `text/event-stream`（406）、不可空、不可超過 `maxBodyBytes`（413）、必須是合法 UTF-8 JSON（-32700）、恰好一個 JSON-RPC 2.0 物件，只有 `jsonrpc`、`id`、`method`、`params`，`id` 為字串或整數（批次、client 回應、其他欄位都 -32600）。
8. JSON-RPC 與 session：
   - `initialize` 不帶 session，開一個綁定該憑證 digest 的 session（128-bit 隨機 ID，放在 `Mcp-Session-Id` 回應 header）。要求的協定版本在 `GATEWAY_PROTOCOL_VERSIONS` 內就沿用，否則回最新的一個。
   - 之後每個請求都要帶同一個 session ID 與協定版本 header；別的憑證拿這個 session 也是 404。
   - 只接受 `notifications/initialized`、`ping`、`tools/list`、`tools/call`；其他方法 -32601，其他 notification 400。`notifications/initialized` 之前的 tools 呼叫 -32600。
   - `DELETE` 結束 session。session 總數、每個憑證的數量、閒置時間與最長壽命都有上限。
9. 工具：只有五個任務工具，名稱、操作、scope 與 `portable-office-task-mcp.mjs` 相同（有測試比對）。清單依這次 `inspect` 回的 scope 決定。輸入在送 gate 前先做嚴格檢查（不能多欄位，不能帶 room、seat、grant）；不合格回 `E_INVALID_REQUEST`，gate 完全沒被呼叫。gate 丟的錯只留固定的 `code`、`status`、`currentVersion`，其他一律 `E_DENIED`。gate 在操作時回 `E_UNAUTHENTICATED` 則 401 並結束 session。

## 逾時、kill switch 與未知的結果

- 每個 gate 呼叫都收到 `{ signal }`。gateway 不再等（逾時）時會 abort 這個 signal，gate 能用就用；**abort 不代表回滾**，gate 那邊可能已經 commit。
- 工具呼叫逾時回 504，kill switch 在工具呼叫進行中被開啟則回 503；兩者 body 都是 `{"error":"Outcome unknown"}`，不交出 gate 的回答。
- gateway **不會自動重試**。要確認結果，由 client 用同一個請求（同 `eventId`）重送：已 commit 的寫入由 task model 以冪等方式回原結果，沒 commit 的就執行一次；讀取本來就沒有副作用。
- kill switch 不會中斷已經在 gate 內的呼叫，只擋掉它的回應和之後所有請求。

回應都是一般 JSON，加 `Cache-Control: no-store` 與 `X-Content-Type-Options: nosniff`，沒有 CORS header，也從不回串流。拒絕時 body 只有 `{"error":"Request refused"}`（或 JSON-RPC 錯誤碼）。

## 日誌

`log` 只收到 `{ request, status, reason }`：遞增的請求編號、HTTP 狀態和固定的原因字串（例如 `origin`、`rate`、`tool:office_task_read`）。不含任何 header、bearer、session ID、body、JSON-RPC id 或 gate 結果。

## Node listener

`createGatewayNodeListener` 只把 Node 的 `(req, res)` 接到 `handle`，自己不 listen；誰建 server、綁哪裡由呼叫端決定。它拒絕 `Transfer-Encoding`（411）、缺 `Content-Length`（411）、宣告超過上限（413）、實際 body 多於或少於宣告（400，多送的部分一到就停）、讀取逾時（408）、header 太多或 `authorization`、`host`、`content-type`、`mcp-session-id` 等重複（400）。

## 未做、未定

- `GET /mcp` 的 SSE 串流與伺服器主動通知：不支援，某個 provider 需不需要還不知道。
- header 清單很嚴格；真 provider 的 client 可能送清單外的 header，要實測後再決定是否放寬。
- 協定版本 header 必填，沒有回退到舊版行為。
- 限流、session、名額都在單一程序記憶體裡；多個 gateway instance 之間不共享。
- 未知憑證的名額是全域共用的：在限額內的未知 token 洪水會讓還沒開 session 的有效席位暫時拿不到名額（已開 session 的席位不受影響），直到下一分鐘。
- gate 到 core 的內部呼叫、真席位 gate（P1）、tunnel、網域、憑證發放都不在這一片；上線需要 Leo 另外核准。

## 測試

```sh
node --test test/office-mcp-gateway.test.mjs   # 19，不需資料庫、套件或網路
```
