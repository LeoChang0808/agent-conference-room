# MCP Events 接到 gateway 與 runtime（package I，選用、預設關閉）

把 G1／G2／G3 接到真席位 Test 的 gateway 與 core 端。只有原始碼與離線測試：沒有真的 callback、對外連線、tunnel、金鑰、host port、憑證或 grant。帳號資格與 ChatGPT 是否真的叫醒 Dot 仍未驗證。

```
createOfficeMcpGateway({ ..., events })                      // 唯一改到的既有檔；沒給 events 時行為與 5c2578e 完全相同（有測試逐位元比對）
createOfficeMcpEventsRoute({ events, binding })             // gateway 端：principal = inspect 結果 + server 自己的 tenant/房間
createEventsSeatAuthority({ enabled, openStore, checkpoint, tenant, …room, now })   // core 端，不帶 bearer
createCommittedReportCheck(...) / createCompletionSource(...)                        // post-commit 來源與重啟補送
createOfficeMcpEventsRuntime({ ..., transport, resolve, sealingKey, eventsBackend })  // 組合；transport 與 resolver 一定要注入
```

## 信任邊界

- **principal 只來自 server：** gateway 照常驗證請求並 `inspect` bearer；route 只取 `seat`、`scopes`、`expiresAt`，再疊上 server 設定的 `tenant`、`environment`、`officeId`、`roomId`。請求內容（包括 inspect 結果裡多出的欄位）無法指定租戶或房間。一個 gateway／runtime instance 只服務一個租戶與一個房間。
- **確切憑證：** `events/subscribe` 與 `events/unsubscribe` 在 challenge 後與 owner 鎖內各做「authority → 同一 bearer 再 inspect → authority」。P1 的 inspect 只有在這把憑證未撤銷、未過期、且仍是 Dot 目前 active 的那把（digest 與 epoch 相同）時才通過；前後兩次 binding 相同代表中間沒有重發。所以舊憑證被撤銷、新憑證有效時，舊 bearer 的請求一律被拒（有測試：在重查前一刻重發 Dot）。
- **seat binding：** core 端 authority 由 Dot 目前 active 憑證的 epoch 與 grant 推出不透明的 `sb_…`，不回傳 bearer、digest、grant 或 epoch。訂閱記住 binding；重發、撤銷或換 grant 後 binding 改變或 authority 變成 inactive，投遞就 `seat_changed`（並把該 generation 的訂閱設成 `invalidated`）或 `revoked`，之後不再排入事件。用新憑證重新訂閱會得到新 epoch，舊 epoch 的排隊投遞永遠不送。其他席位（Claude、Grok）的憑證變動不影響 Dot 的 binding。
- **checkpoint：** authority 和 P1 gate 用同一個外部 checkpoint fence；checkpoint 不是 committed 或 generation 不符時一律 inactive。
- **在途界線：** 同 G2：送出前最後一次 authority 與交易檢查之後才發生的撤銷，只會有那一個已在途的 POST（≤ timeoutMs），結果只寫回同一個 lease 與同一個 generation。

## post-commit 與重啟

- Lead 的 `task.reported` 和 Dot 的 inbox 記錄在同一個 Office 交易裡 commit。`createCompletionSource` 從事件 backend 裡的游標（`swp:`，記位置與那個位置上的確切項目：seq、taskId、attempt、eventId）往後讀 Dot 的 inbox，只對 `task.reported` 呼叫 G2 emitter；emitter 再用 `createCommittedReportCheck`（讀 `task:` 與 `idem:` 記錄）確認確實已 commit，並取得該事件存的 `committedAt` 當作 MCP 事件的 `timestamp`。
- 同一份報告不論由 post-commit kick、定時 sweep 或重啟後的 sweep 處理，都只會有一個 eventId（emitter 以來源去重）。**QA 修正（attempt）：** sweep 把 inbox 項目的確切 attempt 一起交給 emitter；`createCommittedReportCheck` 只看那個 attempt 的 idempotency 記錄，並回答較低的 attempt 是否已用同一個 event id 報告過。第一個用這個 id 報告的 attempt 沿用原本（v1）的來源身分，所以修正前已產生的事件不會再產生一次；rework 後的 attempt 重用同一個 id 時有自己的（v2）身分，不再被當成重複而漏掉通知。payload、事件名稱都沒變。超過 32 個 attempt 或超過任務目前 attempt 的，一律不算已 commit。**QA 修正（來源損毀）：** 已存在的來源指標只有在指向這個完成報告自己的事件時才算重複：事件存在、擁有者與事件名稱相同、`data` 恰好是這個 task 與 Office 事件、`timestamp` 等於這次 commit 時間、以 seq 建了索引、指標沒有多餘欄位，新事件另外記錄 `source` 並必須相符（修正前的舊事件沒有這個欄位，照其餘欄位判斷，身分不變）。不符就回 `source_damaged`：不算重複、不產生新事件，sweep 停在它之前、游標不越過。exact attempt 的檢查把 idempotency 記錄分成不存在、已提交的報告、同 attempt 的其他事件、損毀四種；自己或較低 attempt 的記錄損毀時回 `{ damaged: true }`，emitter 一樣回 `source_damaged`，絕不從損毀的證據推論 firstAttempt。Office commit 後、emit 前當機，只會延到下一次 sweep。游標只越過已處理的位置；游標指的位置不再是完全相同的項目（還原，即使重用了同一個 seq），或游標格式不對，就 fail closed，不 emit。
- `runtime.tick()` = 一次 sweep + 一次投遞；`start()` 每 `intervalMs` 跑一次，`kick()` 立刻喚醒（給 outbox 的 post-commit kick 呼叫）。重啟只要用同一個事件 backend 建新的 runtime：游標、事件、投遞 lease 都是持久的。PostgreSQL 測試重啟資料庫後，同一 eventId 只送一次。

## ops 接線計畫（沒有做，要和 H 協調）

`ops/seat-test-runtime/` 目前沒改。之後的接線（另一個變更）：
1. core 容器：建 PG 事件 backend（`schema/office-mcp-events-postgres.sql`，同一資料庫）、authority、source、emitter、worker；sealing key 由 operator 產生，放 owner-only 0600 檔，唯讀掛載，不進 env 或 log。
2. gateway 容器：`createOfficeMcpGateway({ ..., events: route })`。G1 handler 需要讀寫事件 backend 並送 callback 驗證，所以要嘛 gateway 容器也連 PG 並持有 sealing key，要嘛在 core adapter 協議加 events 操作（改 A 的檔）。兩者都要另外核准；目前測試把兩端放在同一程序。
3. 真 transport／resolver：G3 的 pinned transport 與 `dns.promises.lookup`；需要核准對外 egress 路徑與 runtime 映像裡的 CA。
4. outbox 的 post-commit kick 呼叫 `runtime.kick()`。
5. 「內部合成 Docker」：沒有做（這裡沒有 Docker daemon）。建議的形狀：compose 裡加一個只在內部網路、不對外的假 callback 服務（只回 challenge、驗簽章、記錄 webhook-id），resolver 固定指向它；它是內網位址，所以必須用測試專用的 resolver／guard 設定，不能放寬正式的公開位址檢查。

## 未做、未定

- gateway 與 G1 在不同容器時的事件 backend／secret 位置（見上面第 2 點）。
- 一次 subscribe 會有多次 core 呼叫加最長 10 秒的 callback 驗證，gateway 的 `callTimeoutMs` 要夠大（測試用 20 秒）。
- 真 egress、帳號資格、真實叫醒：未驗證，也沒有做。

## 測試

```sh
node --test test/office-mcp-events-integration.test.mjs     # 12（含 base gateway 逐位元比對；clone 沒有 5c2578e 時該項 skip）
node --test test/office-mcp-events.test.mjs test/office-mcp-events-delivery.test.mjs test/office-mcp-events-transport.test.mjs test/office-mcp-gateway.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/16/bin node --test test/office-mcp-events-integration-pg.integration.mjs test/office-mcp-events-pg.integration.mjs test/office-mcp-events-delivery-pg.integration.mjs   # 非 root
```
