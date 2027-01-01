# MCP Events 簽章投遞與 outbox（G2，選用、預設關閉）

接在 [G1](OFFICE-MCP-EVENTS.md) 之後：把已提交的 Office 完成報告變成不可變的 MCP 事件，用 Standard Webhooks 簽章送到 Dot 訂閱的 callback。**沒有任何真實傳送**：DNS resolver 與 HTTPS transport 都是注入的，測試只用 mock。callback 回 2xx 只代表「收到」，**不是接受、也不是叫醒**；Dot 仍要用自己的憑證拉 inbox 才算開始（與 outbox 的 hint 模式同一條規則）。

```
signWebhook({ keys, id, timestamp, body })                 → "v1,<base64> [v1,<base64>]"
isPublicAddress(address)                                   → boolean
createDestinationGuard({ resolve })                        → { check(url) }            // 連線當下解析、全部公開才通過、釘住位址
createCallbackVerifier({ transport, guard, limits, now, sleep })            → { verify() }   // G1 的 verifier
createCompletionEmitter({ enabled, killSwitch, backend, confirmCommitted, tenant, environment, officeId, roomId, now })
createReplay({ now })                                                        // G1 的 replay hook
createDeliveryWorker({ enabled, killSwitch, backend, secretBox, transport, guard, authority, tenant, …room, limits, now, sleep })   // authority.current({ owner }) → { active, expiresAt, binding }
  → { runOnce(), stats() }
```

transport 介面（mock 以外尚未實作，G3 照此實作，這次沒有改）：`post({ address, family, port: 443, servername, host, path, headers, body, timeoutMs, maxResponseBytes, signal }) → { status, body }`。必須連到 `address`、TLS 驗 `servername`、不跟隨轉址、讀到 `maxResponseBytes + 1` 就停。

## 依文件實作的部分（已讀官方頁面）

- 信封欄位固定順序 `eventId`、`name`、`timestamp`（ISO 8601，UTC）、`data`、`cursor`；一個請求一個事件，body ≤ 262144 bytes（超過在本地就標為 `rejected_too_large`，不送）。
- header：`content-type: application/json`、`webhook-id`（= eventId）、`webhook-timestamp`（Unix 秒）、`webhook-signature`、`x-mcp-subscription-id`。簽章 `v1,` + base64(HMAC-SHA256(key, `id.timestamp.body`))，key 是 `whsec_` 後 base64 解碼的 bytes；已用 Standard Webhooks 規格的測試向量驗證。body 每次都是同一組 bytes；重試保留 eventId，時間與簽章重算。輪替期間兩把 key 都簽（空白分隔）。
- 驗證 challenge：每次新的 256-bit 隨機值、用完即丟；要 2xx 且 JSON body 的 `challenge` 以固定時間比較相同。
- 只用 HTTPS、不跟隨轉址（3xx 視為錯誤），私有／本機／保留位址一律擋，驗證與投遞都在連線當下檢查。timeout ≤ 10 秒。
- 410、413 不重試。

## 文件沒寫、這裡自己決定的（推論，待 Leo 確認）

- **410：** 除了不重試，也把訂閱設為 `suspended`（只限同一 generation），之後的事件不再排入；ChatGPT 下一次 refresh（`events/subscribe`）會以新的 epoch 恢復 `active`，410 前排隊的不再送。
- **404、429、5xx、其他 4xx、3xx、timeout、連線錯誤：** 指數退避重試（`baseBackoffMs × 2^(n-1)`，上限 `maxBackoffMs`），最多 `maxAttempts` 次後 `dead`。文件沒有定義這些狀態碼，也沒有次數。
- **只收 DNS 名稱、只收 443：** 不收 IP 字面值 callback，TLS 才能驗主機名。
- 沒有 `Retry-After` 處理。

## 安全與正確性

- **post-commit：** emitter 只在 `confirmCommitted({ taskId, officeEventId })` 回 `{ committedAt }`（room 存的那筆 Office 事件的 commit 時間，標準 ISO 8601 UTC）才產生事件；第一次 emit 決定不透明的 128-bit `evt_…`，事件 `timestamp` 就是這個發生時間、不是 emit 時間，所以延遲或重啟後補送也帶原本的 commit 時間（`webhook-timestamp` header 仍是每次送出的時間）；之後同一來源的 emit 都回同一個事件（`duplicate`），不重新排入。沒有符合的訂閱時照樣記錄事件（`unmatched`），日後帶 cursor refresh 可以補送。
- **durable retry：** 每筆投遞 `dlv:<owner digest>:<subscription>:<epoch>:<event>`；claim 在 transaction 內用 `FOR UPDATE SKIP LOCKED` 取得 lease（attempt 先加一），網路呼叫在 transaction 外，結果只有 lease token 還相符才寫回（過期 lease 的舊 worker 被擋下）。lease 至少是 timeout 的 3 倍。重啟後同一 eventId 再送；接收端用 `webhook-id` 去重。
- **送之前兩次檢查：** DNS 查詢前先看一次（省掉明顯無效的查詢）；**DNS 之後、POST 之前**（`postSigned` 的 `prepare`）依序：
  1. `authority.current({ owner })` 必須恰好 active 且 expiresAt 未到，binding 必須等於訂閱的 `seatBinding`（不同就 `seat_changed`，並把同一 generation 的訂閱設為 `invalidated`；DNS 前的第一次檢查也一樣）；
  2. 一個交易內重讀投遞的 lease 與訂閱的擁有者、`state`、期限、`epoch`、`generation`、secrets（簽章用這裡讀到的 secrets，所以輪替中途一定用新 key）；
  3. 讀 kill switch；
  之後不再 await，直接呼叫 transport。任何一項不過就不送：`dropped`（`unsubscribed`、`stale_epoch`、`suspended`、`expired`、`unmatched`、`revoked`、`owner_mismatch`、`secret_unavailable`），kill switch 則把 attempt 還回去，lease 已被接手就什麼都不寫。
- **撤銷與在途的界線：** 在步驟 2 的交易讀到之前 commit 的 unsubscribe、重新訂閱、輪替、過期、暫停或 lease 轉手，在步驟 1 回答之前 authority 已反映的撤銷或 grant 到期，在步驟 3 之前開啟的 kill switch，都會擋下這次送出。之後才發生的，這個請求已在途：只有一個 POST、最長 `timeoutMs`、結果只在同一個 lease 下寫回，而且只影響它送出時的那個 generation。之後的事件不會再送（下一次檢查就擋下）。當機或 ACK 遺失時同一個 eventId 可能再到一次，接收端用 `webhook-id` 去重。
- **舊的完成不影響新世代：** 410 只有在訂閱仍是送出時的 `generation` 才設為 `suspended`；`ackSeq` 只在 epoch 相同時更新。
- **cursor（QA 修正）：** 每個送出的信封裡的 `cursor` 不是這個事件自己的 seq，而是送出前最後那個交易裡讀到的已 commit 前緣：同一 epoch 其他投遞中最小的未完成 seq 減一（這一筆自己算已完成，因為只有對方收下時 cursor 才有意義），再以自己的 seq 為上限。所以 seq 1 還在重試時送出的 seq 2 帶的是 cursor 0，ChatGPT 之後 refresh 或重啟都不會跳過 seq 1。前緣掃描分頁讀取（每頁 1000、最多 10 頁）；掃描在上限停下時不從部分資料推算，信封用已 commit 的 `ackSeq`，完成時也不移動 `ackSeq`。
- **cursor：** 訂閱的 `ackSeq` 永遠不跳過還在等的事件。refresh 帶 cursor 時只補排沒有投遞記錄的事件，已確認的不會重送；落後超過 `maxReplayEvents` 就回 `truncated: true`。
- **租戶隔離：** owner digest 把租戶、房間、Dot 席位放進每個 key 的前綴；worker 只 claim 自己前綴；事件、訂閱、投遞的擁有者任一不符就丟棄；不同租戶用不同的 secret box 金鑰，互相打不開；同一個來源在兩個租戶是兩個不同事件。
- 日誌與 `stats()` 只有數量，沒有 secret、URL、body 或 ID。

## 整合計畫（審查通過後才做，現在沒有改任何既有檔案）

1. **P2 gateway（`src/office-mcp-gateway.mjs`）**，新增選填參數 `events`（G1 instance，每個 gateway instance 一個租戶）：
   - `initialize`：`capabilities: { tools: {}, ...(events?.capability(seen) ? { events: {} } : {}) }`（第 286 行）。
   - 第 301 行的方法白名單加上 `events/list`、`events/subscribe`、`events/unsubscribe`：同樣要求 session 已 initialized，交給 `events.handle({ principal: seen, method, params })`，把 `{ result }`／`{ error }` 原樣包成 JSON-RPC 回應；principal 就是這次請求 `gate.inspect` 的結果，不另外驗證。
   - `events/subscribe` 會同步等 callback 驗證（≤ 10 秒），要確認 gateway 的 `callTimeoutMs` 足夠，並把這段算進每個憑證進行中的請求上限。
   - 日誌原因加 `events:list`、`events:subscribe`、`events:unsubscribe`、`events:callback_error`。
2. **core authority（package I 已做，新檔）**：`src/office-mcp-events-seat-authority.mjs` 在 core 端直接讀 P1 記錄（`testSeatRecords`）與 checkpoint，回 `{ active, expiresAt, binding }`；G1 與 G2 共用，跑在 core 程序內，不需要改 A 的 wire format。gateway 端的 principal 與確切憑證重查見 [OFFICE-MCP-EVENTS-INTEGRATION.md](OFFICE-MCP-EVENTS-INTEGRATION.md)。
3. **outbox（`office-room-worker.mjs` hint 模式）**：Lead 報告 commit 後的 post-commit kick 旁邊多呼叫 `emitter.emit({ taskId, officeEventId })`；`confirmCommitted` 讀 task model 確認該事件已提交。失敗只記錄，不影響 outbox 與 Dot 的輪詢。
4. **runtime（C 的 connector edge 或 portable runtime）**：建立 PG backend、secret box 金鑰（每租戶一把，tmpfs 檔案唯讀掛載，不進 env、不進 log）、真 transport（`https.request({ host: address, servername, lookup 不用, agent: false, maxRedirects: 0 })`，限制 response 大小）、`dns.promises.lookup(host, { all: true })` resolver、定時 `runOnce()`。
5. **wake 驗證（`tests/wake-verification/`）**：把「MCP Events webhook」加入支援機制清單是另一個要審查的變更；判定仍然是 Dot 用自己憑證拉取才算叫醒，webhook 2xx 只算 hint 已送達。
6. 真正上線還需要 Leo 另外核准：公開 callback 以外的任何網路、ChatGPT 端的 plugin／帳號資格、每個租戶的 Dot 席位與金鑰。個人帳號目前不連接、不遷移。

## 未做、未定

- 真 HTTPS transport 與 DNS resolver（只有介面與 mock；沒有開 port、沒有連線測試）。
- 帳號資格、ChatGPT 是否真的依事件叫醒 Dot：未驗證。
- `dlv`／`evt` 記錄沒有清理；`maxReplayEvents` 以外的歷史視為已截斷。
- 單一投遞一次只有一個 worker 在送；lease 過期時可能重複送出同一個 eventId（接收端去重）。

## 測試

```sh
node --test test/office-mcp-events-delivery.test.mjs                                                    # 24
ROOM_PG_BIN=/usr/lib/postgresql/16/bin node --test test/office-mcp-events-delivery-pg.integration.mjs     # 1 組 21 子項，非 root
```
