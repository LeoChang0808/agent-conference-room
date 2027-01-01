# Room background worker（合成、預設關閉）

`src/office-room-worker.mjs` 只做編排：依序呼叫既有的 [dispatcher](ROOM-OUTBOX.md)、[poll recovery 與 execution gate](ROOM-RECOVERY.md)。它們的語意沒有改。沒有任何 Worker、server 或程序匯入它；投遞只到合成 sink，`ready:` marker 只代表「可執行」，**沒有喚醒或執行任何東西**。

```
createRoomBackgroundWorker({ openStore, registry, now, sleep, random, limits, transport, hints, enabled })
  → { tick({ signal }), run({ signal, maxTicks, onTick }), stop(), abort(), kick(room) }
```

- `registry`：server 給定的 1–100 個 `{ officeId, roomId, grantRef }`，呼叫時不能指定房間。
- `sleep(ms, signal)`：到時間或 signal 中止時結束（resolve 或 reject 都可以）。
- `transport(message, receive, signal)`：測試用接縫，預設直接呼叫合成 sink。
- `enabled` 不是 `true` 時，`tick`／`run` 不讀、不寫、不投遞、不 sleep。

## 一次 tick

1. 取已到期的房間，最久沒服務的優先，最多 `maxRooms` 間，一間一間跑。
2. 每間依序 push → recovery → gate，各最多 `batchSize`。
3. 排下一次時間：
   - 成功：還有積壓用 `minDelayMs`，否則 `idleIntervalMs`。
   - 失敗：上限 `min(maxBackoffMs, baseBackoffMs × 2^(n-1))`，實際取上限的 50%–100%。成功一次歸零。

| 房間結果 | 意義 |
|---|---|
| `ok` | 三步完成 |
| `failed: E_UNDELIVERED` | 有投遞沒成功；recovery 與 gate 照跑 |
| `failed: <code>` | 某步丟錯（如 `E_FORBIDDEN`、`E_OUTBOX_CORRUPT`），該房後續步驟不跑 |
| `aborted` | 中途中止，不改排程 |

一間房失敗不影響其他房。撤銷或損毀的房間不會被移除，只以最大 backoff 重試。

## 停止

- `stop()`：目前這間做完，不再開始下一間；resolve 時沒有進行中的 tick。
- `abort()`（或 `run`／`tick` 的 signal）：不再開始下一步或下一個投遞，不再等 transport。已開啟的交易自然結束，已領的 lease 仍會 release，因此**會消耗一次 attempt**；recovery 是後盾。
- 投遞超過 `deliveryTimeoutMs`（須小於 lease）就放棄；之後 transport 再呼叫 `receive` 會被拒絕。
- 關閉順序：`await worker.stop()`，再關 pool。

## 多 instance

到期時間與失敗次數只存在各自的記憶體，重啟後全部立即到期。instance 之間不協調，重複由 room 交易內的 lease、receipt、marker、游標擋下；代價是多做的讀取與鎖等待。

## 限制

- 房間循序處理：`maxRooms` 大、transport 慢時，一次 tick 可能很長。沒有時間保證。
- DB 呼叫沒有 worker 層的 timeout（PostgreSQL adapter 有自己的）。
- registry 固定，增減房間要重建 instance。
- 沒有 metrics、告警、dead letter 處理；limits 是呼叫端給的值，不是核定限額。
- 未在 workerd 執行過；只用到 `AbortController`、`AbortSignal.any`。

## 未來才做

- **Secure ingress：** 誰能觸發 tick、registry 與 grant 從哪裡來（需 server 端驗證身分），目前沒有任何 route 或 token。
- **真 provider：** transport 換成真投遞時，需要驗證回呼的身分、防重放、provider 端冪等 key（`deliveryId`），以及憑證管理。
- **真執行：** 執行端要在開始前再檢查 grant 與 task，並需要自己的 claim／完成狀態。

## Hint 模式與 post-commit kick（預設關閉）

建立 worker 時給 `hints(hint, signal)` 才是 hint 模式；沒給就是上面的原行為，`kick()` 回 `not-hint-mode`。現行 runtime 與 smoke 模式都沒有給。

- **一次 pass：** 只做唯讀的 `createDotRecoveryProbe().pending()`：在同一交易檢查 Dot 的 grant、讀 inbox 與 `recovery-cursor:dot`（核對錨點序號）。Dot 的 inbox 有 recovery 游標之後的格子，就送一個 hint `{ deliveryId, seq }`（最新那格），最多等 `deliveryTimeoutMs`。
- **hint 不寫任何東西：** 這個模式不建 dispatcher、sink、recovery 或 gate，沒有 lease、receipt、start 或 ready。接收端回應（如 HTTP 2xx）只代表「hint 送到」，不是 receipt、start，也不是喚醒。工作只在 Dot 自己拉 inbox（[poll recovery 與 execution gate](ROOM-RECOVERY.md)，用 Dot 自己的 grant）時才記錄，所以每份 report 仍只有一份 receipt、start、ready。
- **`withPostCommitKick(gateOrService, kick)`：** `write` 成功回來（已 commit）或回 `E_COMMIT_UNKNOWN` 之後呼叫 `kick()`；其他錯誤不呼叫。kick 失敗不會傳給寫入者，寫入結果原樣回傳。房間由 server 綁在 `kick` 裡，請求不能指定。
- **`kick({ officeId, roomId })`：** 同步、不讀 DB、不丟錯。把 registry 內的房間設為立即到期並叫醒正在 sleep 的 `run` 迴圈，回 `kicked`／`coalesced`。未啟用 `disabled`、停止後 `stopped`、不在 registry `unknown-room`、失敗退避中 `backoff`（不縮短退避）。
- **合併與下限：** 迴圈 sleep 期間或 tick 進行中的多次 kick 只叫醒一次；tick 進行中到的 kick 讓該房間在 `minDelayMs` 後再跑一次，因為 probe 可能沒看到那次 commit。兩次 tick 之間永遠至少 `minDelayMs`。
- **恢復：** kick 或 hint 遺失、接收端斷線或掛住，只會延後：房間照常在 `idleIntervalMs`（仍有待處理就重送 hint）或退避後重試；Dot 自己的 poll 也能補。DB 仍是唯一依據；hint 可重複、可重放，Dot 的 recovery 交易去重。
- **失敗碼：** hint 丟錯或逾時為 `failed: E_HINT_UNDELIVERED`；`E_FORBIDDEN`、`E_OUTBOX_CORRUPT` 同原模式，什麼都不送。

**這證明了什麼、沒證明什麼：** 測試用模擬的 Dot 接收端（沒有自己的 timer）證明：commit 後的 kick 讓睡著的迴圈在 interval 之前送出 hint，閒置的模擬 Dot 因 hint 開一輪、自己拉 inbox，恰好一份 start；hint 回應本身不寫任何紀錄；kick 遺失、hint 失敗或逾時、接收端斷線再連上、worker 中途中止、PG immediate 重啟、兩個 instance、重放舊 hint 都只有一份 start。**沒有**真的 host、真的 Dot 新回合、provider、route、憑證或網路；hint 只在同一程序內。真 host wake 另需授權與實測。

## 測試

```sh
node --test test/office-room-kick.test.mjs               # 9，記憶體
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-kick-pg.integration.mjs   # 10（含父測試），真 PostgreSQL、兩個獨立 pool、immediate stop 重啟
node --test test/office-room-worker.test.mjs             # 14，記憶體
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-worker-pg.integration.mjs # 15（含父測試），真 PostgreSQL、兩個獨立 pool
```
