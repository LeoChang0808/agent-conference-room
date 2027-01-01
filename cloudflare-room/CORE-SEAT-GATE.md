# Core seat-gate 內部呼叫（預設關閉、只在本機 Test）

gateway（`edge`＋`core` 網路）只能透過這一段呼叫真席位 Test gate（`core`＋`db` 網路）。三個模組，都不開 socket、不讀 env 或檔案、不呼叫外部：

- `src/office-core-service-identity.mjs`：`createServiceIdentity({ keyId, secret })`（32 bytes HMAC 金鑰，由 server 注入，永不輸出）、`createEphemeralServiceIdentity()`（只給離線 fixture）。
- `src/office-core-seat-gate.mjs`：core 端 `createCoreSeatGateHandler(...)` 與 `createCoreSeatGateNodeListener(handler, { maxBodyBytes, bodyTimeoutMs })`。
- `src/office-core-seat-gate-client.mjs`：gateway 端 `createCoreSeatGateClient(...)`，形狀與 `createOfficeMcpGateway` 要的 `gate` 完全相同。

介面細節與本頁相同，另有一份給 package B 的英文版（放在 project 共用資料夾）。

## Core 端

```
createCoreSeatGateHandler({ enabled, killSwitch, openStore, checkpoint, now, sleep, environment, officeId, roomId,
  gateLimits: { limits, requestsPerMinute, cursorTtlMs }, identity, allowedHost,
  limits: { maxBodyBytes, maxInFlight, callTimeoutMs, clockSkewMs, maxNonces }, log })
  → { handle({ method, path, headers, body }, { signal }), stats() }
```

- `enabled` 不是 `true` 就不建 gate，每個請求 503。`killSwitch()` 不是恰好 `false`（含丟錯）也 503；gate 回來後再讀一次，開啟時扣下答案回 503。
- gate 由本模組自己用 `profile: "test-seat"`、server 指定的房間與 checkpoint 建立（[P1](ROOM-SEAT-AUTHORITY.md)）。憑證、epoch、角色、checkpoint 都由那個 gate 在每個操作、房間鎖內判斷；本模組不做授權決定，也不先 inspect。
- 只收 `POST /internal/seat-gate/v1`。header 恰好是 `host`（須等於 `allowedHost`）、`content-type: application/json`、`x-office-service-key`、`x-office-service-time`、`x-office-service-nonce`（32 hex）、`x-office-service-signature`，可另有 `accept-encoding`；`authorization`、`cookie`、`origin`、`forwarded`、`x-forwarded-*`、`x-real-ip`、`cf-*`、`mcp-*` 等一律 400。
- 簽章：HMAC-SHA256 涵蓋固定標籤、keyId、method、path、時間、nonce 與 body 的 SHA-256。先驗簽章（不是這把金鑰就無法填滿 nonce 表），再查時間（±`clockSkewMs`），nonce 在時間窗內只能用一次；nonce 表滿了回 503。
- body 恰好是 `{ operation: "inspect", bearer }` 或 `{ operation, bearer, input }`（五個操作之一），bearer 必須是 `aot_` 格式；不能有 seat、room、grant、session 或其他欄位。
- 回覆：HTTP 200 加 `{ result }`，或 `{ refused: { code, status[, currentVersion] } }`（gate 自己的代碼；其他錯誤只回 `E_CORE_FAILED`）。傳輸層拒絕只有固定 body：400、401、404、405、413、415、503，504 表示超過 `callTimeoutMs` 或呼叫端離開，**結果未知**。
- **真的有界：** 同時最多 `maxInFlight` 個 gate 呼叫，名額一直佔到 gate 本身結束為止，不是到 HTTP 請求結束。呼叫端斷線、逾時或不理會 abort，都只停止等待，不停止工作，所以未完成的工作永遠不超過上限。
- `log` 只收到 `{ request, status, reason, operation }`。

## Gateway 端

```
createCoreSeatGateClient({ enabled, baseUrl, identity, limits: { timeoutMs, maxOutstanding, maxResponseBytes }, now, random, transport })
  → { inspect(bearer, { signal }), write|readTask|readEvent|readInbox|ackInbox(bearer, input, { signal }), stats() }
```

- `baseUrl` 只能是 `http://host[:port]`（core 網路內），沒有路徑、帳密、query。`transport` 預設 `node:http` 的 `request`，一律 `agent: false`，只送簽過的那幾個 header。
- **不重試。** 傳輸失敗、逾時、abort、非預期回覆：`inspect` 回 `E_CORE_UNAVAILABLE`（503），其他操作回 `E_OUTCOME_UNKNOWN`（504），core 那邊可能已經做完。要確認結果，呼叫端用同一個請求（同 `eventId`）重送：已 commit 的寫入回原結果。
- 已開 `maxOutstanding` 個呼叫時回 `E_CORE_BUSY`（503），不送出。abort 會立刻結束這邊的等待並釋放名額；core 那邊的名額由 core 自己守。
- 錯誤只帶 `code`、`status`、`currentVersion`。

## 限制

- 單一 gateway 與單一 core instance 的設計；nonce 表、名額都在各自記憶體，重啟後清空（時間窗仍限制重放）。
- 金鑰輪替、多把 key、mTLS 都沒做；fixture 金鑰只在一次執行的記憶體或 tmpfs。
- 沒有接入任何 runtime 模式、Docker 或 gateway 程序；接線是 package B。真席位、OAuth、tunnel、網域、部署需要 Leo 另外核准。
- `readInbox` 也有副作用（寫入 gate cursor 與已送達位置），失敗時同樣回 `E_OUTCOME_UNKNOWN`；重讀會從最後 ACK 之後開始。

## 測試

```sh
node --test test/office-core-seat-gate.test.mjs               # 8，記憶體＋127.0.0.1 隨機 port
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-core-seat-gate-pg.integration.mjs   # 5（含父測試），真 PostgreSQL、兩個 pool
```
