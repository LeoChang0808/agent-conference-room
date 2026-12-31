# Account session refresh（合成、預設關閉）

核准的 workspace 讀取加上**條件式 idle 延展**，在同一個 PostgreSQL 交易。沒有任何 Worker、API、runtime 匯入它，**沒有接 route**。唯讀面見 [ACCOUNT-READ-PORT.md](ACCOUNT-READ-PORT.md)，D1 行為見 [ACCOUNT-SESSION-IDLE.md](ACCOUNT-SESSION-IDLE.md)。

```
createAccountSessionRefresh({ store, environment: "test", now, timeoutMs, enabled })
  .readWorkspaceAndRefresh({ tokenHash, accountId, officeId, roomId })
  → { status: "unauthenticated" | "forbidden" | "ok", workspace? }
```

- 授權判斷用唯讀 repository 的同一組函式；門檻常數直接取自 `account-workspace-read.mjs`。
- 只有 `ok` 才可能寫：`min(now + 30 分鐘, absolute)`，只往前；增加不到 5 分鐘不寫，到達 absolute 的最後一步例外。
- 唯一寫入的欄位是 `idle_expires_at`。呼叫端不能指定時間、期限、角色或 environment。

## 鎖與隔離

`READ COMMITTED`，只在 primary。依固定順序上鎖：session（`FOR UPDATE`）→ account → membership → mapping → room（`FOR SHARE`）。

- 對已鎖列的撤銷或變更會等本次 commit；已先 commit 的變更，鎖定讀取會看到新值。
- **時鐘在取得所有鎖之後才讀**，用不倒退的值；等鎖期間到期就拒絕。
- 同一 session 的並行 refresh 由 session 列鎖排隊。
- 之後任何寫入端要用相同順序；反向順序會造成 deadlock，PostgreSQL 中止其中一方（本側回 503、不寫入）。

## 失敗

lock／statement timeout 各 2 秒、整體 `timeoutMs`（預設 3 秒）、standby、COMMIT 非 `COMMIT`、連線中斷：一律 `E_ACCOUNT_UNAVAILABLE`（503），不帶細節，不重試。放棄等待後不再送出寫入或 COMMIT。

**COMMIT 結果不明**（送出 COMMIT 後斷線或逾時）時，延展可能已生效但呼叫端收到 503。延展本身只往前且有上限，重送安全。

## 資料庫角色

需要各表 `SELECT`、`account_sessions(idle_expires_at)` 的 `UPDATE`。PostgreSQL 要求列鎖的表至少有一個欄位的 `UPDATE` 權限；測試授予其他四表的 `environment` 欄。這個欄位受主鍵與外鍵限制，但仍是權限，正式部署前需審查（可改用 `SECURITY DEFINER` 函式收窄）。schema 檔不建立角色。

## 沒做

- **Logout／撤銷：** 可分開，留到下一片。
- **登入、CSRF、帳號連結、pending quota：** 仍只有 D1。
- Route 接入另需 HTTP adapter、cookie → `tokenHash`、`accountId` 來源，以及 D1「未帶 office／room 參數」的行為決定。
- 時鐘來自應用程式；多 instance 時鐘偏快者可能多延展偏差值（仍不超過 absolute）。

## 測試

```sh
node --test test/office-account-refresh.test.mjs              # 10，記憶體、D1 batch 比對、假 pool
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-refresh-pg.integration.mjs  # 23（含父測試），真 PostgreSQL、兩個 pool
```
