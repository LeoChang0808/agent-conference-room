# 真通知／喚醒驗收清單（唯讀）

這份清單給 Dot 在之後「經使用者核准的真實驗」時照做。清單本身只讀：讀資料庫、讀 Dot 自己的執行紀錄、讀 bridge 的送出紀錄，再用 `verify-evidence.mjs` 判定。它不送任何訊息、不建任何 route、不碰任何帳號。

## 目前的結論：沒有受支援的因果喚醒（blocker）

- Dot 是 ChatGPT 對話（GPT）。依 repo 既有的官方需求紀錄（`docs/development-handoff-2026-12-31.md`），ChatGPT 的事件觸發任務只在**支援的已連線 app 事件**（Gmail、Slack、GitHub PR）上啟動，不接受任意的 Office webhook；Grok Bot MCP 不支援 subscriptions。2027-01-01 重新讀取 OpenAI 說明頁失敗（網站回錯），所以這一點沒有在今天重新確認。
- 因此 **Office 的 durable event 目前沒有受支援的方式直接讓 Dot 開新回合**。任何真實跑出來的結果，現在只可能是 `blocked E_NO_SUPPORTED_WAKE` 或 `poll-fallback`。
- 先前一次經核准的自寄 Gmail 實驗，Gmail 觸發比信件實際送達更早出現，所以時間先後不能當因果；觸發內容必須帶著 deliveryId 才能對上。

### 備案（現在就能用，但不叫喚醒）

Dot 手動或排程拉自己的 inbox（用 Dot 自己的 grant 跑 recovery 與 execution gate）。資料庫保證每份 report 只有一份 receipt／start／ready，所以正確性不靠喚醒；判定一律是 `poll-fallback`，不能寫成 wake。

### 受支援路徑的可能形狀（需要使用者逐項核准，本包不做）

post-commit kick → hint（只有 `{ deliveryId, seq }`）→ bridge 在一個**支援的已連線 app** 產生一個事件 → Dot 的事件觸發任務開回合 → Dot 用自己的 grant 拉 inbox。需要使用者決定並核准：

1. 用哪一個 app 與哪一個帳號（GitHub／Slack／Gmail 三選一），以及專用的 Test 目的地（例如專用 repo、頻道或信箱），不混用正式資料。
2. bridge 的送出憑證：範圍最小、存在 source 與對話以外；每個 durable delivery 最多送一則無害訊息，內容只有不透明的 deliveryId，不含任務內容。
3. 在 Dot 建立那個事件觸發任務，並把驗收期間 Dot 其他的排程任務停用或完整記錄。
4. Dot 拉 Office inbox 的通道與 per-seat 短期憑證（package C 的外部入口），以及預設關閉、可隨時關掉的開關。
5. 允許做下面的負面測試（會多送幾則同樣無害的訊息）。

bridge 的 API 回應（例如 2xx）只記為 transport ACK，**永遠不算驗收**。

## 驗收前（setup）

- [ ] Office 在 Test 房間，Dot 的 grant 有效（否則判定 `blocked E_SETUP_GRANT`）。
- [ ] 已核准並註冊的觸發機制名稱寫進 `setup.wake`，`setup.triggerRegistered: true`；沒有就寫 `"none"`。`"simulated"` 只給本機 harness，判定永遠是 `synthetic-causal-wake`，不是通過。
- [ ] 目前**沒有**任何真實機制被判定器支援（`REAL_MECHANISMS` 是空的），所以任何機制名稱都會得到 `blocked E_UNSUPPORTED_WAKE`，CLI 不可能 exit 0。要加一個機制，必須先驗證並經使用者核准，再以一個經審查的程式修改加進清單。
- [ ] 記下 Dot 所有排程任務與時間；驗收窗內不得有排程回合，否則要記成 `schedule` 回合。
- [ ] 驗收開始時 Dot 沒有進行中的回合（閒置）。

## 要收集的證據（全部唯讀）

建一個 `ai-office.wake-evidence.v1` JSON（格式見 `wake-evidence.mjs` 開頭），時間用 epoch 毫秒，依時間排序。欄位嚴格檢查：缺欄位、多欄位、型別不對都直接 `rejected`。頂層要有 `room: { officeId, roomId }`，每個 commit 的 deliveryId 必須正好是這個房間與 seq 組成的 `syn-delivery:<office>:<room>:dot:<seq>`。每個 commit 的 seq、每個 trigger 的 triggerId、每個 turnId 都只能出現一次；一個 trigger 只能開一個回合；每個回合恰好一個 `pull` 與一個 `turn-end`。

| 類型 | 來源 | 欄位 |
|---|---|---|
| `commit` | 資料庫 `event:<seq>` 的 `committedAt`；deliveryId 是 `syn-delivery:<office>:<room>:dot:<seq>` | `deliveryId`、`seq` |
| `transport` | bridge 自己的送出紀錄 | `deliveryId`、`ack`（API 是否成功） |
| `trigger` | Dot 事件觸發任務的執行紀錄（觸發來源、時間、事件內容裡的 deliveryId） | `triggerId`、`deliveryId`（讀不到就 `null`）、`source`（`event`／`schedule`／`manual`） |
| `turn-start`／`turn-end` | Dot 的回合紀錄 | `turnId`、`triggerId`、`cause`、`idle` |
| `pull` | Dot 那一輪 recovery／gate 回傳的 seq | `turnId`、`started`、`ready` |
| `final` | 資料庫 `receipt:<seq>:dot`、`start:…`、`ready:…` 的數量（依 value 的 `seq`） | `receipts`、`starts`、`readies` |

唯讀查詢（Test 房間）：

```sql
SELECT record, value::text FROM office_synthetic.room_records
 WHERE environment = 'test' AND office_id = $1 AND room_id = $2
   AND (record LIKE 'event:%' OR record LIKE 'receipt:%' OR record LIKE 'start:%' OR record LIKE 'ready:%');
```

## 判定

```sh
node tests/wake-verification/verify-evidence.mjs <evidence.json> <deliveryId>
```

只有 `causal-wake`（exit 0）算通過，條件全部成立：

- [ ] 該 deliveryId 恰好一個 commit。
- [ ] 一個 `source: "event"` 的 trigger，deliveryId 相同，時間在 commit 之後。
- [ ] Dot 因為這個 trigger 開回合（`cause: "event"`、`triggerId` 對上），開始時閒置，沒有其他回合重疊。
- [ ] commit 到這個回合之間沒有排程或手動回合。
- [ ] 這個 seq 第一次、也是唯一一次 start 發生在這個回合，同一個回合的 pull 也列出它的 ready。
- [ ] 資料庫的 receipt、start、ready 對這個 seq **都剛好是 1**，而且和回合紀錄一致（缺 receipt 或 ready、多一筆、或資料庫有沒有 commit 的 seq，都是 `rejected`）。
- [ ] 判定器不能確認證據的來源；每個欄位仍要對照清單裡的唯讀來源獨立核對。

## 負面案例（實測時各做一次，結果都不得推進任務）

- [ ] **Setup**：沒有註冊觸發 → `blocked`；Dot grant 撤銷 → `blocked E_SETUP_GRANT`，沒有任何 start。
- [ ] **Premature**：commit 之前先送一個觸發 → Dot 那一輪 `started: []`；只有這個觸發時不得判成 wake。transport 早於 commit → `rejected E_PREMATURE_TRANSPORT`。
- [ ] **Duplicate**：同一個 deliveryId 重送觸發、重放舊觸發、重啟後再觸發 → 後面每一輪 `started: []`，start 仍然 1。
- [ ] **Unmatched**：別的房間或不存在的 deliveryId、沒有 deliveryId 的觸發 → 沒有 start；證據若宣稱有 start → `rejected E_UNMATCHED_EFFECT`。
- [ ] **ACK 不是驗收**：Dot 離線時 bridge 收到 2xx → `transport-only E_ACK_IS_NOT_ACCEPTANCE`；之後靠拉取補上 → `poll-fallback`。
- [ ] **Poll 不是 wake**：排程回合先拉到 → `poll-fallback E_NOT_CAUSAL`；Dot 忙碌時觸發 → `poll-fallback E_NOT_IDLE`。

## 不算數的東西

HTTP 2xx、app 通知、連線中的 stream、合成讀取、同程序模擬（`synthetic-causal-wake`）、時間上剛好接近、排程回合、Leo 轉貼的訊息。
