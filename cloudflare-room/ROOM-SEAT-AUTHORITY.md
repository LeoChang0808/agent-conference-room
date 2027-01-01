# 真席位 Test 授權與外部 checkpoint（預設關閉、只在本機）

`src/office-room-seat-authority.mjs`、`src/office-room-seat-operator-cli.mjs`。Leo 於 2027-01-01 12:00（Asia/Taipei）核准的 P1。只有程式與離線測試：沒有真 grant、憑證、route、provider、網路或部署。閘道與 Docker 拓樸是另一個 patch（P2），只透過既有 gate 介面接上。

## Namespace

| | 合成 fixture（不變） | 真席位 Test |
|---|---|---|
| office／room | `office-syn-*`／`room-syn-*` | `office-test-*`／`room-test-*` |
| grant | `grant-syn-*`，測試 service 的 `putGrant` | `grant-seat-*`，只由 seat operator 建立 |
| bearer／cursor | `syn-seat_`／`syn-cur_` | `aot_`／`aot-cur_` |
| 憑證紀錄 | `synthetic: true` | `synthetic: false` |

- 一個分割區只屬於一類；storage port 拒絕別類的 grant 紀錄，task model（`namespace: "test-seat"`，限 room-v2 Test）只認自己那類的 grant 名稱，測試 service 的 `putGrant`／`revokeGrant` 在真席位房間直接拒絕。
- 真席位 gate：`createSeatCredentialTaskGate({ ..., profile: "test-seat", checkpoint })`。同樣五個操作、同樣 scope 與角色（Dot 主持；Claude／Grok 只碰自己的任務）；兩類互不接受對方的 bearer、cursor、grant，內容掃描同時擋兩類的前綴。
- 任務資料本身仍是 `synthetic: true` 的 Test 資料（虛構、無業務內容）；不同的是身分來源。

## Operator（本機終端）

`createSeatOperator({ openStore, environment, officeId, roomId, now, checkpoint, lockPath, lockWaitMs, enabled })`：`init`、`issue({ seat, ttlMs })`、`revoke({ seat })`、`reconcile()`、`resetAll()`。`runSeatOperatorCommand(args, { operator, stdout, stderr })` 是命令列介面（連線設定由呼叫端負責，這裡不建 pool）。

- `issue`：Dot、Claude、Grok 各一張，`ttlMs` 最多 24 小時；grant 與憑證同時到期。換發會撤銷該席前一張與其 grant。bearer 只出現在回傳值（命令列印一次），資料庫與 checkpoint 只有 digest。
- 同時只有一個 operator：`lockPath` 以獨佔建立（`wx`）取得，最多等 `lockWaitMs`（上限 60 秒），逾時回 `E_OPERATOR_BUSY`。程序崩潰留下的 lock 會讓所有變更被拒，需人工確認沒有 operator 在跑後刪除，再執行 `reconcile`。

## 外部 checkpoint

一個放在資料庫與其備份之外的小檔：房間綁定、credential generation、`committed`／`pending`、變更意圖（操作、席次，以及每次變更新抽的 128-bit 隨機 ID），以及對其餘欄位的 SHA-256 封印。寫入是「新檔 → fsync → rename → 目錄 fsync」。

每次變更的順序：
1. 持有 lock；checkpoint 必須是 `committed` 且等於房間的 generation，否則什麼都不改。
2. 先把 checkpoint 寫成 `pending`（generation + 1）並 fsync，才碰資料庫。
3. 一個房間交易套用變更並寫入 generation + 1 與同一個變更意圖（含同一個隨機 ID），對第 1 步讀到的 generation 做 compare-and-set。
4. 把 checkpoint 寫成 `committed`。

gate 在**每個請求**、房間鎖內讀 checkpoint（沒有快取）：只有 `committed` 且等於房間 generation 才受理，否則回 503 `E_QUARANTINED`，不寫任何東西（沒有 rate 計數或 audit）。所以：

| 情況 | 結果 | 解除 |
|---|---|---|
| 第 2 步之後崩潰或結果未知 | 全部隔離 | 房間的 generation 與意圖 ID 都和 pending 相同：`reconcile` 記為已套用。其他一律維持隔離，用 `resetAll` |
| 房間比 pending 少一代（真的在 commit 前中斷，或已 commit 後資料庫被還原） | 全部隔離，兩者無法區分，pending 不會被倒回 | `resetAll` 後重新發給每一席 |
| checkpoint 遺失、損毀、被改、屬於別的房間 | 全部隔離 | `resetAll` |
| 資料庫被還原成較舊版本（checkpoint 較新） | 全部隔離，舊版裡仍有效的憑證也不受理 | `resetAll` |
| checkpoint 被換回較舊版本（資料庫較新） | 全部隔離 | `resetAll` |

`resetAll` 撤銷此房發過的每一張憑證與 grant，兩邊都跳到比雙方見過的 generation 更大的一代，之後重新 `issue`。

## 限制

- 不處理 OAuth、provider 端如何保存 bearer、閘道、tunnel 或網域；那些需要 Leo 另行核准。
- 一房最多發 64 張（沿用 index 上限），`resetAll` 不清 index；滿了要換房間。
- 崩潰後 `reconcile` 判定「已套用」的 `issue`，新 bearer 從未顯示過，等同作廢；該席要再 `issue`。
- 真的在 commit 前中斷也要 `resetAll`：代價是所有席次重新發憑證，換來的是被撤銷的憑證不會因還原而復活。
- 時鐘由呼叫端注入；checkpoint 與 lock 只在同一台主機的檔案系統上有意義，沒有跨主機協調。
- 真席位 gate 拒絕 `syn-seat_` bearer 是雙重防護：即使格式放行，真席位房間裡也不會有合成憑證的 digest。

## 測試

```sh
node --test test/office-room-seat-authority.test.mjs               # 11，記憶體
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-seat-authority-pg.integration.mjs   # 14（含父測試），真 PostgreSQL、兩個 pool、8 個並行 operator 程序、繞過 lock 的競態
```
