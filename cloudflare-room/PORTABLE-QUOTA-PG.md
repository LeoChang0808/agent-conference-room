# Portable PostgreSQL 額度讀取

此切片預設關閉，只支援合成 Test。呼叫端先固定 office、公司／個人工作區、內部 account、provider connection、provider、seat、計費種類與額度池。可信 resolver 必須將傳入的不透明 context 解析成完全相同的範圍，否則回 unknown，且不查資料庫。預覽或 dispatch 不會自動使用這個模組。

一個 view 只讀一個已授權的池，最多八個時間窗，每窗每來源一筆。使用 S1 的 `evaluateWindowSet` 判定未知、時效未知、過期、耗盡與來源分歧。保留原時間戳與時區、計量單位和重置種類。重置後無新讀數仍過期。官方 fixture、自報與人工 fixture 各自顯示，所有來源標為合成，且沒有可供跨池加總或派工的結果。時效由來源提供，沒有隱含 TTL。

缺少可用資料、持久化資料不合法、權限拒絕或查詢失敗均回 unknown。不存在的數值不會以零或滿額替代。每筆 JSON 上限 1 KiB，查詢最多回傳 25 筆（含超限偵測）。讀取前與查詢完成且歸還 checkout 後各取樣可信時鐘。無效或倒退的讀值回 unknown，較晚的讀取不會把過期資料恢復成可用。連線取得與查詢 deadline 由注入的 pool 或資料庫配置，呼叫端應設定有界期限。查詢或釋放失敗會回 unknown，每個 checkout 只呼叫一次 release，避免在 driver 已歸還連線後重複釋放。Schema 由驗收程式明確建立在臨時資料庫。

本片未提供寫入 API。只有測試程式直接寫入 fixture，尚未定義正式觀測入庫、更新競爭與來源校驗策略。沒有接入 provider、公司或個人真實帳號，也沒有購買、付費 API 轉用或派工操作。

從 `cloudflare-room` 執行：

```sh
node --test test/office-quota-model.test.mjs test/office-quota-pg.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test test/office-quota-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal node --test test/office-quota-pg.integration.mjs
```

真 PG 測試使用既有私有 Unix socket harness，驗證精確身分隔離、來源、重啟讀回、同一 pool 的停庫與恢復，以及壞資料拒絕。各 driver 預期四個測試（含父測試）。
