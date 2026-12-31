# Room-scoped storage port（合成 v2）

`src/office-room-storage-port.mjs` 是可移植核心：純 JavaScript、沒有任何 import。原 `office-room-storage-fixture.mjs` 只再匯出它，規則只有一份。它只給測試用、預設關閉，沒有 Worker 業務入口匯入它，也**不授權任何呼叫者**。

## 介面

`createRoomStoragePort({ storage, environment, officeId, roomId, enabled })` → `{ transaction(work) }`，`work` 拿到 `{ get(record), put(record, value) }`。

- **scope**：只接受 `environment="test"`、`office-syn-*`、`room-syn-*`，由伺服器決定。呼叫者只給 record 名稱，不給 key。
- **key**：`office:v2:test:<officeId>:<roomId>:<record>`。不讀、不遷移、不 fallback 到 `office:v1`。
- **開關**：`enabled` 不是 `true` 時回 `E_FEATURE_DISABLED`（403），不碰儲存。
- **`get`**：不存在回 `undefined`，讀取不建立任何資料。`grant:`、`task:` 紀錄若損毀、裸值或屬於別的 scope／名稱，拋錯並讓整個交易失敗。
- **`put`**：第一個 await 之前複製值；拒絕 `undefined`；`grant:`、`task:` 先驗值，且不覆寫損毀的舊紀錄。
- **失敗**：任何一次失敗操作都讓該次交易失敗，即使 `work` 吞掉錯誤或沒有 await。交易結束後 handle 失效。
- **重跑**：backend 可能重跑 `work`，所以 `work` 不可有交易外的副作用。

## 範圍與限制

- 只有 `grant:`、`task:` 有 envelope 與值檢驗。`seq`、`event:`、`idem:`、`inbox:`、`outbox:`、cursor、audit **原樣儲存**：沒有 scope 戳記，也偵測不到損毀。
- 值應為 JSON 資料。核心不強制；`Date`、`Map` 這類值在不同 backend 可能不同。
- 本次唯一的行為收緊：原本非 `grant:`／`task:` 的紀錄可寫入 `undefined`，現在拒絕。

## Backend adapter 必須保證

1. `transaction(work)` 對同一 room 可序列化：並行的讀改寫不遺失更新。
2. 全部寫入原子提交；`work` 拋錯就全部不提交，不可有部分可見。
3. 交易內讀得到自己的寫入。
4. `get` 對不存在的 key 回 `undefined`；回傳值修改後不影響已存資料。
5. 回報成功的提交在重啟後仍在。

## 合約測試

- `test/contracts/room-storage-port-programs.mjs`：可移植的交易程式（Node 與 workerd 共用）。
- `test/contracts/room-storage-port-cases.mjs`：13 個共用 cases。新 adapter 提供 driver（`run`、`probe`、`seed`、`snapshot`、`restart`）即可跑同一組。
- 記憶體版只檢查核心邏輯，`restart` 是空操作，不能代表真資料庫。Durable Object 版用兩個 Worker isolate 接一個 SQLite object。

分層：這組測 **storage port**。「同 key 同／異 payload」在這裡是以交易程式示範可序列化性；task model 的冪等、CAS、inbox／outbox 規則仍由 `office-room-task-fixture` 的測試負責，沒有重寫。

## 僅設計與合約（沒有 PostgreSQL，也沒有實作）

- **CAS 與冪等**：版本比對、冪等查詢、事件與寫入在同一個 room 交易。PostgreSQL adapter 預計以 room anchor row lock 序列化，所有寫入入口同一鎖順序。
- **Rollback**：serialization 衝突可重跑整個 `work`；重跑前不得保留任何部分寫入。
- **Outbox**：與狀態同交易寫入；投遞為至少一次。送出後、標記前故障會重送，接收端以 `(room, seq, recipient)` 去重。
- **撤銷 gate**：grant 在同一交易內讀取；撤銷是同一 room 序列中的寫入，寫入結果只會在撤銷之前或之後。
- **Restore epoch**：還原舊備份不得復活已撤銷的 grant 或重送已投遞訊息。需要不隨資料庫一起回退的 checkpoint（restore epoch、撤銷 tombstone、事件 high-water）。沒有可信 checkpoint 時，授權與投遞保持關閉，重新授權並對帳。
