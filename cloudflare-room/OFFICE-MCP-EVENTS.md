# MCP Events 訂閱協定（G1，選用、預設關閉）

讓 Dot 的 Test 席位用 MCP Events 訂閱「AI Office 完成報告已提交」事件，之後由簽章 webhook 叫醒，而不是輪詢。依據 OpenAI 的 [MCP Events 文件](https://developers.openai.com/plugins/build/mcp-events)（2027-01-01 讀取）。**帳號是否有資格、ChatGPT 是否真的會因此叫醒 Dot，都還沒驗證。**

沒有任何 runtime、gateway、server 或 Worker 匯入這些檔案。不開 socket、不讀 env／檔案／secret、不對外連線。

```
createOfficeMcpEvents({ enabled, killSwitch, backend, secretBox, verifier, authority, replay?, tenant, environment, officeId, roomId, limits, now })
  → { capability(principal), handle({ principal, method, params }), stats(), owner }
createSecretBox(key32)                 → { seal(secret, subscriptionId), open(sealed, subscriptionId) }   // AES-256-GCM
createMemoryEventsBackend()            // src/office-mcp-events-store.mjs，單元測試用
createPgEventsBackend({ pool })        // src/office-mcp-events-store-pg.mjs + schema/office-mcp-events-postgres.sql
```

## 行為

- **租戶（帳號）隔離：** 每個 instance 只服務 server 指定的一個 `tenant`（`tenant-*`，例如公司 workspace 與個人帳號各一個）和一個 Test 房，各自有獨立的 Dot 席位、secret box 金鑰、verifier、配額與投遞權限。擁有者 key 是 `owner.<tenant>.<environment>.<office>.<room>.dot`；訂閱 ID、驗證快取、配額索引都由它推出，secret 封裝綁定訂閱 ID，所以一個租戶看不到、不能重用、refresh 或刪除另一個租戶的訂閱。principal 若帶 `tenant`，必須與 instance 相同，否則視同不存在。讀到擁有者不符的記錄一律失敗（`-32603`），不會沿用。目前只給既有已授權的帳號；沒有連接或遷移任何真實個人帳號。

- **principal 由 server 組成，不從請求推導：** seat gate `inspect` 的結果（`seat`、`scopes`、`expiresAt`，後者來自 C 的 P1 patch）加上 server 自己的綁定（`tenant`、`environment`、`officeId`、`roomId`）。每個欄位都必須存在且等於這個 instance 的設定，缺任何一個、值不同、`expiresAt` 已過，都視同不存在（`-32601`），不呼叫 verifier 或 authority。只有 `seat: "dot"` 且 scope 含 `office.inbox:read` 可以用。
- **live grant 與確切憑證（package I）：** `authority.current({ owner })`（不帶 bearer，回 `{ active: true, expiresAt, binding }`，binding 隨 Dot 憑證重發或 grant 更換而變）在送 challenge 前問一次。challenge 後、以及寫入的 owner 交易內，各做一次「authority → `revalidate()`（gateway 用同一個 bearer 再 inspect）→ authority」：兩次 binding 相同，才代表這個請求的確切憑證就是目前有效的那一把，所以舊憑證不會因為有新的有效憑證而被放行。`unsubscribe` 也在 owner 交易內做同樣檢查。任何一步失敗都回 `-32601`，什麼都不寫。訂閱期限取 `min(要求的 TTL, live expiresAt, principal.expiresAt, 重查的 expiresAt)`；記錄存 `seatBinding`，binding 不同的 refresh 一律換新 epoch。見 [OFFICE-MCP-EVENTS-INTEGRATION.md](OFFICE-MCP-EVENTS-INTEGRATION.md)。
- **其餘：**其他人、功能關閉、kill switch 不是恰好 `false`（含丟錯）時：`capability()` 回 `undefined`（initialize 不宣告 `events`），三個方法都回 `-32601`。訂閱的擁有者是「這個房間的 Dot 席位」，不是某一把憑證，所以 ChatGPT 換 token 後 refresh 仍是同一個訂閱。
- **capability：** 回 `{}`，由 gateway 併進 initialize 結果的 `capabilities.events`。
- **`events/list`：** 一個事件 `office.completion.ready`，`delivery: ["webhook"]`；`inputSchema` 只允許選填的 `taskId`；`payloadSchema` 只有 `taskId`、`officeEventId` 兩個識別碼，不帶任務內容（Dot 要自己用憑證去讀）。只有一頁，`cursor` 非 null 就 `-32602`。
- **`events/subscribe`：** `params` 只收 `name`、`arguments`、`delivery`（恰好 `mode: "webhook"`、`url`、`secret`）、`cursor`、`ttlMs`、`_meta`。
  - `url`：https、DNS 主機名（不收 IP 字面值，TLS 才能驗名稱）、只收 443、無帳密、無 fragment、≤ 2048、已正規化，`localhost`、`.local`、`.internal` 等名稱直接拒絕。**實際位址是否公開在每次連線時由 G2 再查。**
  - `secret`：`whsec_` + 標準 base64，解碼 24–64 bytes（文件規定）。存入前用 `secretBox` 封裝並綁定訂閱 ID，資料庫裡沒有明文；方法回應、`stats()` 都不含 secret。
  - 訂閱 ID：`sub_` + SHA-256（principal、callback URL、事件名、canonical JSON 的 arguments），固定可重算（文件規定）。
  - 先驗證 callback：成功驗證快取 `verificationCacheMs`，快取 key 綁定 principal、URL **和被驗證的那把 secret**（文件規定「有上限的時間」，數值未定）。換新 secret 一定會用新 secret 重新驗證；驗證失敗時舊記錄完全不變。沒有快取就呼叫 `verifier.verify({ subscriptionId, url, secret })`（G2 提供）。失敗回 `-32015` `CallbackEndpointError`，`data.reason` 只會是固定類別（`challenge_failed`、`timeout`、`unreachable`、`blocked_address`、`redirect`、`http_status`、`response_too_large`、`tls`），什麼都不存。驗證後再讀一次 kill switch。
  - `ttlMs`：省略用預設；太小拉到下限、太大壓到上限；`null`（不過期）**不批准**，給上限並回非 null 的 `refreshBefore`（文件允許伺服器不給不過期）。
  - 同一身分再訂閱就是 refresh：更新期限；新 secret 取代舊的，舊 secret 保留 `rotationMs` 供 G2 雙簽（文件規定輪替時兩把都簽）。
  - **generation 與 epoch：** 每次 subscribe `generation` 加一（`gen:<id>` 在 unsubscribe 後仍保留，所以不會重來）。仍 active、未過期的訂閱 refresh 時沿用 `epoch`，排隊中的投遞繼續；新建、unsubscribe 後重新訂閱、410 後或過期後恢復，都換新的 `epoch` 並從 head 開始，舊 epoch 排隊的投遞永遠不送。cursor 內含 epoch；別的 epoch 的 cursor 回 `truncated: true`、不重放。
  - 回應 `{ id, refreshBefore, cursor, truncated }`。cursor 是不透明的 `cur_…`，代表已確認送達的序號。帶 cursor 時交給 G2 的 `replay` 把之後還沒送的事件排進佇列；沒有 replay 時，落後 head 就回 `truncated: true`。超過 head 的 cursor `-32602`。
  - 每個擁有者最多 `maxSubscriptionsPerOwner` 個；到上限時先清掉索引裡已消失或已過期的訂閱，仍超過才 `-32602`（`data.reason: "subscription_limit"`），refresh 不受影響。
- **`events/unsubscribe`：** 用原本的 `name`、`arguments`、`delivery.url` 算出 ID 刪除，回 `{}`；不存在也回 `{}`（冪等，文件規定）。
- 儲存層壞掉或記錄損毀只回 `-32603`，不帶細節。

## 封存的 callback URL（sealed URL mode，選用、預設不用）

真的 Dot callback 上線前必須改用這個模式；預設仍是原本只給合成 Test fixture 用的 `test_plaintext`（ops 的 events runtime 明確設定它，既有記錄不遷移）。

- `createOfficeMcpEvents`、`createDeliveryWorker`、`createOfficeMcpEventsRuntime` 多一個 `callbackUrlMode`：`"test_plaintext"` 或 `"sealed"`，其他值拒絕建構。
- **sealed：** 訂閱記錄不存 `url`，只存 `urlMode: "sealed"` 與 `sealedUrl`（同一個 secret box 的 AES-256-GCM，AAD 與簽章 secret 分開：`office-mcp-events.callback-url.v1`、owner、訂閱 ID）。資料庫、日誌、`stats()` 都沒有明文 URL；驗證快取的 key 是含 secret 的單向雜湊，值只有 `{ until }`。訂閱 ID 仍是 principal、URL、事件名、arguments 的確定性雜湊，所以同一 URL 的 refresh 是同一個訂閱（每次重新封存，nonce 不同）。
- **打開的時機：** 投遞時在第一次 authority 與 kill switch 檢查之後、DNS 查詢之前才解開，並且必須是合格的 callback URL、重算的訂閱 ID 必須等於記錄的 ID；DNS 釘住之後、POST 之前的那個交易裡，從重讀的記錄再解開一次，必須是同一個 URL。打不開（竄改、換成別的密文、別的 owner 或訂閱的密文、另一個模式的記錄、sealed 旁邊還有明文 `url`）就 `dropped`（`url_unavailable`），不查 DNS、不送。refresh 遇到打不開或另一個模式的既有記錄回 `-32603`，記錄原封不動（不遷移、不覆寫）。
- **驗證 challenge（兩種模式都適用）：** challenge 前先確認這次請求的確切憑證與 kill switch；DNS 釘住之後、送出 challenge 之前再確認一次（verifier 的 `beforeSend`），途中被撤銷就什麼都不送、回 `-32601`、不存任何東西。

## 與 G2 的約定（同一個 backend）

| key | 擁有者 | 內容 |
|---|---|---|
| `sub:<id>` | G1 | `{ id, owner, name, arguments, url, secrets:[{ sealed, until }], state, generation, epoch, createdAt, refreshedAt, expiresAt, ackSeq }`；G2 只讀，或寫回 `state: "suspended"`（收到 410）與 `ackSeq`（送達進度） |
| `gen:<id>` | G1 | `{ generation }`，unsubscribe 後保留 |
| `own:<owner>` | G1 | `{ ids }` |
| `vfy:<digest>` | G1 | `{ until }`，digest 含 owner、URL、secret |
| `seq:<owner>` | G2 | `{ seq }`；G1 只讀 |
| `evt:`、`src:`、`dlv:` | G2 | 見 [OFFICE-MCP-EVENTS-DELIVERY.md](OFFICE-MCP-EVENTS-DELIVERY.md) |

backend 介面（兩種實作相同）：`transaction(work)`，`tx.get/put/delete/list(prefix, limit[, after])/due/lock`；PostgreSQL 版在 READ COMMITTED 下用 `FOR UPDATE`、`FOR UPDATE SKIP LOCKED` 與 advisory lock。

## 未做、未定

- 文件裡 `events/list` 回應的外層欄位名稱沒有完整看到，這裡用 `events`；MCP 2.0 的 `server/discover` 宣告方式沒有實作。
- 不批准不過期的訂閱；快取時間、上限數值都是待核准的測試值。
- authority 呼叫在 owner 交易內等待（PG 交易最多 5 秒 statement／10 秒 idle）；實作要有自己的逾時。
- 沒有 scope `office.events:subscribe`：沿用 `office.inbox:read`，加新 scope 要改 P1 席位權限，須另外核准。
- 只有 webhook；沒有 gateway 接線（見整合計畫）。

## 測試

```sh
node --test test/office-mcp-events.test.mjs                                              # 21，不需資料庫
ROOM_PG_BIN=/usr/lib/postgresql/16/bin node --test test/office-mcp-events-pg.integration.mjs   # 1 組 21 子項，非 root
```
