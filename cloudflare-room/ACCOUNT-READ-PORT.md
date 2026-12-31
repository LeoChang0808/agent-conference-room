# Account read port（合成、預設關閉）

人類帳號、session、membership 的**唯讀**面。沒有任何 Worker、API 或 runtime 匯入它，沒有 route。

| 檔案 | 內容 |
|---|---|
| `src/office-account-read.mjs` | 平台中立的 repository 與授權規則 |
| `src/office-account-read-pg.mjs` | PostgreSQL 快照來源（注入 pool） |
| `schema/office-account-read-postgres.sql` | 隔離的 `account_synthetic` schema，不會自動套用 |

```
createAccountReadRepository({ source, environment: "test", now, timeoutMs, enabled })
  .readSession({ tokenHash })                              → { accountId } | null
  .readWorkspace({ tokenHash, accountId, officeId, roomId }) → { status: "unauthenticated" | "forbidden" | "ok", workspace? }
```

`source.read({ environment, tokenHash, officeId, roomId, signal })` 只回傳**同一個快照**裡、以完整 key 取得的列；授權規則只在 repository。environment 與時鐘由 server 在建立時決定。

## 授權語意

與 `account-workspace-read.mjs`（D1）相同：session 與 account 未撤銷、兩個期限都 `> now`；該 office 的 membership 未撤銷、workspace mapping 指向該房間、projection 是 `synthetic`。角色不影響讀取。`test/office-account-read.test.mjs` 用同一份資料，對每個明確的 session × office × room 組合和原本的 D1 查詢比對（SQLite 執行，不是 D1）。

刻意較嚴格的地方：

- office、room、account 三者都必填。D1 route 在未帶參數時會挑第一個已核准房間，這裡不支援。
- office、room、account 的 id 要是非空、200 字以內、不含 NUL 或不成對 surrogate 的字串。呼叫端傳入的不合格 id 視為不存在；儲存裡讀出的 account id 或 mapping room id 不合格時視為資料損壞（503）。D1 沒有這個限制。
- 期限在**快照回來之後**判斷，讀取途中到期就拒絕。repository 記住看過的最大時間，時鐘倒退不會讓 session 復活；時鐘往前跳再退回時，會持續用較大的時間（偏向拒絕），直到重建或時鐘追上。D1 用請求進入時的時間。
- 只接受 `test` environment。

## 失敗一律拒絕

儲存不可用、逾時（`timeoutMs`，預設 3 秒；PostgreSQL 另有 2 秒 statement／lock timeout）、列的形狀不對、時鐘不可用：丟 `E_ACCOUNT_UNAVAILABLE`（503），不帶 driver 訊息或 cause。standby（replica）的讀取也拒絕，因為它可能落後於撤銷。`enabled` 不是 `true`：`E_ACCOUNT_DISABLED`，不碰儲存。

逾時只放棄等待：已在執行的查詢由資料庫 timeout 結束；`pool.connect()` 請設 `connectionTimeoutMillis`。

## 連線錯誤

`node-postgres` 在連線中斷時，可能在查詢已失敗、甚至 release 之後才對 client 發出 `error`。來源在借出期間掛 listener；要銷毀的連線保留 listener。pool 本身的 `error` listener 由 pool 的擁有者掛。

## 沒做的部分，以及為什麼不能接 route

- **Idle 延展：** D1 的 `GET /api/workspace` 在同一個 batch 內以條件式 `UPDATE` 移動 idle 期限（見 [ACCOUNT-SESSION-IDLE.md](ACCOUNT-SESSION-IDLE.md)）。這個 port 完全不寫。用它服務該 route 會讓使用中的 session 在 30 分鐘後失效；另外用第二個交易補寫，會放寬「寫入時重新檢查撤銷、membership、mapping」的保證。所以**該 route 保持停用**，等 write adapter 把條件式寫入和讀取放進同一個交易。
- **登入、logout、CSRF、帳號連結、pending quota：** 都是寫入，仍只有 D1 實作。
- **撤銷時點：** 快照之後才 commit 的撤銷，下一次讀取才看得到；任何寫入都不能沿用這次讀取的結果。
- **Seat grant：** account 與 agent seat 是分開的授權。回傳值不能當成 room gate 的 context，schema 也沒有 seat 欄位。
- **唯讀角色：** 部署時應另給只有 `SELECT` 的資料庫角色；adapter 用 `READ ONLY` 交易，但角色是最後一道限制。schema 檔不建立角色。
- 沒有 readiness 檢查；schema 缺失時讀取回 503。

## 測試

```sh
node --test test/office-account-read.test.mjs                 # 16，記憶體、D1 查詢比對、斷線與時鐘回歸
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-read-pg.integration.mjs     # 15（含父測試），真 PostgreSQL、獨立 pool、重啟與中斷
# 計畫內重啟會關閉並重建所有 pool；中斷測試沿用中斷前的 pool。
```

`ROOM_PG_CLIENT=pg` 改用已安裝的 `node-postgres`。
