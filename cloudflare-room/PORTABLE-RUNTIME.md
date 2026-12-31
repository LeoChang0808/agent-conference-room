# Portable runtime（本機合成、預設只開 health）

`src/portable-runtime.mjs` 是 Node 的組裝點：[loopback API](PORTABLE-HTTP.md)、[背景 worker](ROOM-WORKER.md)、PostgreSQL room port。它不加業務規則，沒有任何程序預設匯入它。

```
createPortableRuntime({ enabled, pool, workerPool, ownsPools, registry, contexts, resolveContext,
  taskLimits, workerLimits, now, random, sleep, transport, startTimeoutMs, stopTimeoutMs })
  → { start(), stop({ abort }), status() }
```

| 輸入 | 說明 |
|---|---|
| `enabled` | 只有 `true` 才啟用 operations 與 worker；否則只有 `/healthz`、`/readyz`（503），不碰 pool |
| `pool` / `workerPool` | 注入；API 與 readiness 用前者，worker 用後者（預設同一個） |
| `ownsPools` | `true`：`stop()` 與啟動失敗時由 runtime `end()`。否則呼叫端在 `stop()` resolve 之後自己關 |
| `registry` | server 給定的房間清單（`officeId`、`roomId`、`grantRef`），API 與 worker 共用 |
| `contexts` / `resolveContext` | 合成身分：server 端核發的 opaque context 與 Authorization 值的對照，由測試 harness 提供 |
| `taskLimits` / `workerLimits` | 呼叫端給值，沒有預設 |

## Lifecycle

`new → starting → running → stopping → stopped`；啟動失敗是 `failed`。`start()` 只能一次。

1. **startup：** 只做設定檢查，不連線。
2. **readiness：** `enabled` 時先檢查實際 schema，`startTimeoutMs` 內沒通過就丟 `E_NOT_READY`，不監聽、不啟動 worker。不做 migration。
3. **running：** 綁 `127.0.0.1` 暫時 port，啟動 worker loop。之後 DB 中斷：`/readyz` 503、請求 500、worker 退避重試，恢復後繼續。
4. **stop：** worker 停止（`abort: true` 改用 `worker.abort()`）與 HTTP drain 同時進行，之後才關 owned pool。

`stop()` 每個階段最多等 `stopTimeoutMs`，超過丟 `E_STOP_TIMEOUT`（`stage` 為 `worker`／`http`／`pools`）。**逾時不會取消底層工作**，行程可能還活著，需由外層終止。

runtime 會在收到的 pool 上掛一個忽略 `error` 事件的 listener（`node-postgres` 閒置連線中斷時需要）。

## 沒有文件化上限的部分由呼叫端負責

- 請求內的 DB 呼叫靠 adapter 的 lock／statement timeout（各 5 秒）。`pool.connect()` 本身沒有上限：真 pool 請設 `connectionTimeoutMillis`，HTTP client 請設自己的 deadline。
- 測試中，`call()` 每個請求 8 秒。

## 限制

- 身分、registry、grant 全是合成的；沒有登入、憑證、TLS、public port。
- grant 由呼叫端事先建立；到期或撤銷後該房 worker 只會退避重試。
- 投遞仍是合成 sink；`ready:` 只代表可執行，沒有喚醒或執行任何東西。
- 單一 Node 行程；沒有訊號處理（`SIGTERM` 由呼叫端接到 `stop()`）、metrics、log。
- 不是部署用入口；Compose 打包未做。

## 測試

```sh
node --test test/portable-runtime.test.mjs              # 7，不需 DB
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/portable-runtime-pg.integration.mjs  # 10（含父測試），真 PostgreSQL + 真 loopback HTTP
```

PG 測試的最後一項另開一個 Node 行程跑完整流程（`test/support/runtime-smoke.mjs`），確認 `stop()` 後行程自己結束。`ROOM_PG_CLIENT=pg` 改用已安裝的 `node-postgres`。
