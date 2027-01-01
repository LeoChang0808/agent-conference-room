# 合成任務 MCP 工具（loopback、預設關閉）

`src/portable-office-task-mcp.mjs` 把 [seat 憑證 gate](ROOM-SEAT-CREDENTIAL.md) 的五個操作做成 MCP 工具。只掛在既有的 loopback `/mcp` binding（`createPortableMeetingMcpHttp`）上，而且只有呼叫端明確傳入 `officeTasks: { gate }` 時才會用到；沒傳時 binding 行為不變。沒有新的 HTTP 端點、真憑證、provider 或通知；唯一使用它的 runtime 模式是明確 opt-in 的合成 smoke（見下方限制）。

| 工具 | scope | 輸入 |
|---|---|---|
| `office_task_write` | `office.task:write` | `ai-office.write.v1` 原樣 |
| `office_task_read` | `office.task:read` | `{ taskId }` |
| `office_event_read` | `office.task:read` | `{ taskId, attempt, eventId }` |
| `office_inbox_read` | `office.inbox:read` | `{ cursor, limit }`，`cursor` 為 null 或本 server 發的值 |
| `office_inbox_ack` | `office.inbox:ack` | `{ ackCursor }` |

## Binding 規則

- `Authorization: Bearer syn-seat_…` 且有 `officeTasks` 時，走 seat 路徑：先 `gate.inspect`（憑證有效、grant 有效）才開或沿用 session，session 綁憑證 digest 與 scope。這個值永遠不交給舊的 `resolveContext`。其他 header 照舊走會議路徑。
- seat session 只註冊它持有的 scope 對應的工具，沒有會議工具；會議 session 也沒有任務工具。沒有 `officeTasks` 時 seat bearer 一律 401。
- 每次工具呼叫都由 gate 在房間鎖內重新判斷；換發、撤銷、grant 撤銷之後，下一個請求就 401。
- 輸入是 strict schema，不能帶 room、seat 或 grant；多餘欄位由 SDK 拒絕，binding 只回公開錯誤文字。
- 工具輸入裡的憑證內容（bearer、bearer 本體、digest、grantRef、gate 或 task model cursor）在寫入前就拒絕，回 `{"code":"E_CREDENTIAL_CONTENT","status":400}`。
- 錯誤：seat 工具只能回固定格式 `{"code":"E_…","status":4xx[,"currentVersion":n]}`，其他一律換成公開錯誤文字。回應不含 bearer、digest、grantRef 或 model cursor。

## 測試

```sh
node --test test/portable-office-task-mcp-http.test.mjs                 # 1，記憶體 store，需鎖定的 MCP SDK
ROOM_PG_BIN=/usr/lib/postgresql/16/bin \
  node --test test/portable-office-task-mcp-http-pg.integration.mjs     # 2（含父測試），真 PostgreSQL、兩個 pool
```

## 限制

- 只有合成 Test；fake bearer 只存在測試 client 記憶體與 server 的 session 記憶體。
- 沒有 operator、grant 發放／撤銷、audit 讀取工具；owner 唯讀看板不變。
- 只接入一個明確 opt-in 的合成 smoke：`--synthetic --smoke --office-task-mcp`（見 [Portable runtime README](../tests/portable-runtime/README.md)），在獨立合成房另開一個 loopback binding 實例。預設 runtime 與其他模式不載入、不掛這些工具。
