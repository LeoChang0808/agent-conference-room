# 通知／喚醒驗證（本機隔離 harness 與唯讀判定）

Package D。只新增這個資料夾，沒有改任何既有檔案、`ops/seat-test-runtime`、account／UI 或 package C 的路徑。沒有 socket、沒有外送訊息、沒有帳號或 agent。

| 檔案 | 做什麼 |
|---|---|
| `wake-evidence.mjs` | 唯讀判定：嚴格檢查證據格式後，對一個 durable deliveryId 回 `causal-wake`、`synthetic-causal-wake`（harness 專用，不是通過）、`poll-fallback`、`transport-only`、`not-reached`、`blocked` 或 `rejected`。目前沒有支援任何真實機制，未知或未支援的名稱一律 `blocked`。 |
| `harness.mjs` | 用現行模組（task service、`withPostCommitKick`、hint 模式 background worker、Dot 自己的 recovery 與 execution gate）跑一個房間。只有 bridge 與 Dot host 是模擬的：bridge 的回應就是 transport ACK；Dot 沒有 timer，只因觸發或測試明確呼叫 `poll()` 才開回合。每一步寫進證據。 |
| `wake-cases.mjs` | 共用情境：一次因果喚醒，加上 setup、premature、duplicate（含重啟）、unmatched、只有 ACK、poll 先到、Dot 忙碌、偽造或亂序證據。 |
| `wake.test.mjs` | 記憶體後端跑全部情境，另測 `verify-evidence.mjs`。 |
| `wake-pg.integration.mjs` | 同樣的情境跑在 repo 的私有 PostgreSQL 測試叢集（Unix socket）。 |
| `verify-evidence.mjs` | 實測用的唯讀 CLI：只讀一個證據檔，只有 `causal-wake` 才 exit 0；因為目前沒有支援的真實機制，它現在不會 exit 0。 |
| `ACCEPTANCE-CHECKLIST.md` | 給 Dot 的唯讀驗收清單、目前的 blocker、備案與需要使用者核准的項目。 |

durable event ID 用現行 outbox 的 `syn-delivery:<office>:<room>:dot:<seq>`；hint 只帶 `{ deliveryId, seq }`。驗收就是 Dot 自己的 recovery 交易寫下的 start（加上 receipt 與 ready），所以重送、重放、重啟都只有一份；transport ACK 不寫任何東西，也不被當成驗收。

## 執行

```sh
node --test tests/wake-verification/wake.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/<版本>/bin node --test tests/wake-verification/wake-pg.integration.mjs   # 非 root
```

## 限制

- 目前沒有受支援的 Office→Dot 因果喚醒（見清單）。harness 證明的是判定規則與現行 outbox／inbox 的恰好一次，不是真的 Dot 新回合。
- bridge 與 Dot host 是同程序模擬；時間是邏輯序號，真實跑要用毫秒時間並注意各系統時鐘差。
- 判定只看證據檔；證據是否如實、來自哪裡，要靠清單裡的唯讀來源獨立核對。
- harness 的結果只會是 `synthetic-causal-wake`，不代表任何真實喚醒。
- 只驗一個房間、一個收件者（Dot）。
