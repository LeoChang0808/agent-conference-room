# Room storage 的 PostgreSQL adapter（合成、預設關閉）

`src/office-room-storage-pg.mjs` 只把 JSON 存進 PostgreSQL 並跑一個 room 交易。scope、key、envelope、損毀規則全部沿用 [portable port](ROOM-STORAGE-PORT.md)。沒有任何 Worker、API 或 Account 匯入它。

`createPgRoomStoragePort({ pool, environment, officeId, roomId, enabled })` → `{ transaction(work) }`

`pool` 由呼叫端注入，node-postgres 形狀：`connect()` 回傳有 `query(text, values)`、`release(destroy)` 的 client。這裡不讀連線字串或 secret。

## Schema

`schema/office-room-storage-postgres.sql` 建 `office_synthetic.room_anchors` 與 `room_records`。只套用到專用的合成資料庫；沒有自動套用，也不是 migration。值欄位是 `json`（保留原文字、鍵順序與跳脫字元），JSON `null` 與「沒有這筆」分開。

## 交易

1. `BEGIN ISOLATION LEVEL READ COMMITTED`，`SET LOCAL synchronous_commit = on` 與三個 timeout（fixture 值，不是核定限額）。
2. anchor `INSERT ... ON CONFLICT DO NOTHING`，再 `SELECT ... FOR UPDATE`。同一 room 依序執行；不同 room 不互鎖。
3. 同一 client 跑完 `work`，再 `COMMIT`；任何失敗走 `ROLLBACK`。一定 `release`。

| 情況 | 結果 |
|---|---|
| 交易中失敗，`ROLLBACK` 成功 | 拋原錯誤，連線歸還 |
| `ROLLBACK` 也失敗 | 拋原錯誤，連線銷毀 |
| `COMMIT` 拋錯 | `E_COMMIT_UNKNOWN`，連線銷毀 |
| `COMMIT` 回應 `ROLLBACK` | `E_NOT_COMMITTED` |

不自動重試。`E_COMMIT_UNKNOWN` 時資料可能已寫入，呼叫端要用冪等 key 重新讀取後才能決定。伺服器明確拒絕的 commit（例如 deferred constraint）也一律回報 unknown。

## 限制

- 只能寫可由 JSON 無損往返的值：拒絕 `NaN`、`Infinity`、`-0`、`BigInt`、`Date`、`Map`、`Set`、`undefined` 欄位、有洞或帶額外屬性的陣列、循環參照。
- port 先做 `structuredClone`，所以 class 實例、symbol 鍵、不可列舉屬性、getter 在進 adapter 前已被攤平或丟掉，無法拒絕。
- 只有 `grant:`、`task:` 有 scope 戳記與損毀偵測（port 的規則）。其他紀錄靠主鍵分房。
- `work` 內不可對同一 room 開第二個交易：會等自己的鎖直到 timeout。
- 同房競爭超過 `lock_timeout` 會失敗，不重試。
- 沒有限制資料庫角色權限、沒有 RLS、沒有連線池設定、沒有容量測試。
- 備份還原、restore epoch、outbox 投遞、Compose、真 API 都不在本片。

## 測試

不需要資料庫（只驗連線紀律，用腳本化的 pool）：

```sh
node --test test/office-room-storage-pg.test.mjs      # 8
```

真 PostgreSQL（13 個共用合約 cases 加 6 個 PG 專用）：

```sh
# 在 cloudflare-room/ 目錄、非 root 使用者
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/office-room-storage-pg.integration.mjs      # 20
# macOS Homebrew：ROOM_PG_BIN="$(brew --prefix postgresql@16)/bin"
# socket 路徑太長時加 TMPDIR=/tmp
```

`ROOM_PG_BIN` 指向含 `initdb`、`pg_ctl` 的目錄。測試自己在暫存目錄建一個新 cluster 與 `office_synthetic_test` 資料庫，只開私有 unix socket、不開 TCP port，結束後刪除；不連任何現有伺服器。重啟 case 用 `pg_ctl -m immediate stop` 再啟動（跳過 checkpoint，走 crash recovery），由測試自動完成。

預設用 `test/support/pg-test-client.mjs`（僅測試用的最小 client，只支援 trust＋unix socket），不需安裝套件。本機若已有 `pg`，可加 `ROOM_PG_CLIENT=pg` 用真 node-postgres 跑同一組。

測試行程若被強制砍掉（例如 timeout），清理不會執行，暫時 cluster 會留著。用 `pg_ctl -D <暫存目錄>/office-pg-*/data -m immediate stop` 停掉再刪目錄。
