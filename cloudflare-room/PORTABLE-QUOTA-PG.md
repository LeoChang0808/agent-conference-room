# Portable PostgreSQL 額度讀取

此切片預設關閉，只支援合成 Test。呼叫端先固定 office、公司／個人工作區、內部 account、provider connection、provider、seat、計費種類與額度池。可信 resolver 必須將傳入的不透明 context 解析成完全相同的範圍，否則回 unknown，且不查資料庫。預覽或 dispatch 不會自動使用這個模組。

一個 view 只讀一個已授權的池，最多八個時間窗，每窗每來源一筆。使用 S1 的 `evaluateWindowSet` 判定未知、時效未知、過期、耗盡與來源分歧。保留原時間戳與時區、計量單位和重置種類。重置後無新讀數仍過期。官方 fixture、自報與人工 fixture 各自顯示，所有來源標為合成，且沒有可供跨池加總或派工的結果。時效由來源提供，沒有隱含 TTL。

缺少可用資料、持久化資料不合法、權限拒絕或查詢失敗均回 unknown。不存在的數值不會以零或滿額替代。每筆 JSON 上限 1 KiB，查詢最多回傳 25 筆（含超限偵測）。讀取前與查詢完成且歸還 checkout 後各取樣可信時鐘。無效或倒退的讀值回 unknown，較晚的讀取不會把過期資料恢復成可用。連線取得與查詢 deadline 由注入的 pool 或資料庫配置，呼叫端應設定有界期限。查詢或釋放失敗會回 unknown，每個 checkout 只呼叫一次 release，避免在 driver 已歸還連線後重複釋放。Schema 由驗收程式明確建立在臨時資料庫。

## 合成讀數入庫

`createSyntheticQuotaPgIngest` 預設關閉。呼叫端指定一個 pool 與來源類別，可信 resolver 同時核對讀取側完整範圍及 `sourceKind`。輸入只接受 `{ windowId, reading }`，其中 reading 使用已定義的讀數欄位，不接受來源、身分或任意附加欄位。測試 context 是唯一授權來源，自報無法宣稱官方。

入庫時間戳轉成 UTC，精度上限為毫秒。等效時區表示與物件欄位順序不影響重送判定。觀測時間不得晚於可信時鐘，新入庫需符合呼叫端明訂的 `maxObservationAgeMs`。比已存讀數更早、或同時間不同內容會拒絕。完全相同的已存讀數只回 `unchanged`，即使它已超過新資料的入庫時限。

同一完整 pool 範圍的所有來源共用 PostgreSQL 交易鎖，鎖內再次檢查授權並驗證全池讀數。任一時間窗或來源損毀都會拒絕寫入該池。不同來源各存一筆最新值，八窗上限跨來源計算。此限制由合成入庫介面維護，驗收用的直接 SQL fixture 可繞過介面，因此讀取仍檢查上限。入庫交易使用 2 秒鎖期限、3 秒語句期限和 5 秒閒置交易期限。連線取得期限由注入的 pool 設定。提交結果不明時回 `unavailable`，可用完全相同讀數確認，介面不自動再執行。

此切片沒有 HTTP、provider、公司或個人真實帳號，沒有購買、付費 API 轉用或派工操作。合成 schema 沒有變動，也不會遷移舊資料。

從 `cloudflare-room` 執行：

```sh
node --test test/office-quota-model.test.mjs test/office-quota-pg.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test test/office-quota-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal node --test test/office-quota-pg.integration.mjs
```

真 PG 測試使用既有私有 Unix socket harness，驗證精確身分隔離、來源、重啟讀回、同一 pool 的停庫與恢復，壞資料拒絕、並行入庫、來源隔離、故障回滾及重啟後重送。各 driver 預期八個測試（含父測試）。
