# MCP Events 走內部 link 到 core（package K，選用、預設關閉）

gateway 與 core 分開時，MCP Events 的三個方法改成簽章的內部呼叫，讓房間資料庫、事件記錄與 sealing key 都只在 core。gateway 端只有兩個簽章 client，沒有任何資料庫、backend 或金鑰。只有原始碼與離線測試；沒有真的 callback 或對外連線。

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

ops 接線（core 掛 router、gateway 用 client、schema、資料庫權限、sealing key 檔、旗標）見 `/mnt/project-files/tri-agent/k-ops-wiring-plan.md`，另一個 commit。

## 測試

```sh
node --test test/office-mcp-events-core.test.mjs   # 4，Unix socket 在暫存目錄，沒有 TCP port
```
