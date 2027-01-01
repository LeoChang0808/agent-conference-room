# MCP Events 走內部 link 到 core（package K，選用、預設關閉）

gateway 與 core 分開時，MCP Events 的三個方法改成簽章的內部呼叫，讓房間資料庫、事件記錄與 sealing key 都只在 core。gateway 端只有兩個簽章 client，沒有任何資料庫、backend 或金鑰。已有離線測試及隔離 Docker 合成流程驗收；沒有真的外部 callback、真實 Agent 授權或對外連線。

```
core:    createCoreEventsHandler({ enabled, killSwitch, identity, allowedHost, limits, inspect, route, now, sleep, log })
         createCoreLinkRouter({ [CORE_SEAT_GATE_PATH]: seatGate, [CORE_EVENTS_PATH]: events })   // 同一個 link socket
gateway: createCoreEventsClient({ enabled, baseUrl, identity, limits, now, random, transport })   // = gateway 的 events 選項
test:    createSyntheticCallback({ hosts })   // 同時是 resolver 與 transport；不開 socket、不解析、不送出
```

- **協議：** `POST /internal/mcp-events/v1`，和 seat-gate 協議相同的服務簽章（method、path、時間、一次性 nonce、body）、時間窗、nonce 快取與固定 header；path 在簽章內，所以兩個路徑的請求不能互換。body 恰好 `{ method, bearer, params }`，`method` 只能是 `events/list`、`events/subscribe`、`events/unsubscribe`；不能帶 seat、tenant、房間、grant 或 session。
- **core 自己驗：** core 用自己的真席位 Test gate inspect 這個 bearer，再由 route 疊上 core 自己的 tenant 與房間組成 principal，並把「同一 bearer 再 inspect」交給 G1 做確切憑證重查。gateway 先前的 inspect 不被採信：gateway 檢查後才被撤銷或重發的憑證，在 core 一律 `-32601`。
- **回應：** 200 `{ result }` 或 `{ error }`（JSON-RPC 錯誤，只留 code、短 message、固定格式的 reason），bearer 在 core 驗不過是 `{ refused }`（gateway 轉成 `-32601`）；傳輸層拒絕同 seat-gate 協議。core 或 link 不可用時 gateway 回固定的 `-32603`，一次 subscribe 可能已完成也可能沒有（同一身分重送是冪等的）。
- **gateway 只宣告：** capability 只給 Dot 的 inspect 結果；是否真的能用由 core 與 G1 決定。gateway 把請求的 bearer 交給這個 client（和工具呼叫一樣送到 core）。
- **合成 callback：** Test runtime 用它代替 resolver 與 transport，完全沒有 egress。它回應驗證 challenge、以 200 收下事件並保留有上限的收據（id、訂閱、時間、body），未設定的名稱解析失敗。它回的位址只是通過公開位址檢查的標籤，從不連線。
- `log` 只有 `{ request, status, reason, method }`。

ops 接線見 [events.mjs](../ops/seat-test-runtime/events.mjs)、[compose.events-enabled.json](../ops/seat-test-runtime/compose.events-enabled.json) 與 [roles.mjs](../ops/seat-test-runtime/roles.mjs)。預設 compose 不啟用 Events。必須由 operator 明確套用選用 override、啟用固定 tenant 與虛構 callback host；資料庫仍在 internal 網路，gateway 不持有 DB 或 sealing key。真實 provider、外部網路與 callback 不在本階段的授權範圍。

## 測試

```sh
node --test test/office-mcp-events-core.test.mjs   # 4，Unix socket 在暫存目錄，沒有 TCP port
```


## 隔離 Docker 驗收紀錄（2027-01-01）

驗收版本：`8012a91572bccca6d5811b5ae2f85ef884e8d7e4`（Docker feature branch）。測試專案全新獨立，僅使用虛構識別，所有網路均 internal，無主機發布 port；映像使用已驗證之鎖定依賴快取，建置無網路。

| 項目 | 結果 |
| --- | --- |
| PostgreSQL 17 兩種 driver | 各 171 通過、1 項 Git history 專用測試略過 |
| Home Mac Node 完整回歸 | 675 通過、0 失敗、1 項保留 gate |
| Docker 啟用與重複啟用 | 固定 tenant、sealing key 與受限 seat_core；Postgres、core、gateway healthy |
| Docker 內 HTTP MCP | 虛構 Dot 可訂閱；虛構 Claude 訂閱拒絕；Dot 建立任務、Claude ACK／start／report 成功 |
| 自動投遞 | 實際 runtime 投遞迴圈（未手動 tick），合成 callback 產生唯一 durable acknowledged 紀錄 |

驗收後停止測試容器並確認 kill switch on。這份結果只證明 Docker 合成流程可運作，不是外部 provider 接入、真實 webhook 收件、Dot 被喚醒或正式上線的證明；這些仍需獨立證據。Production 保持關閉。
