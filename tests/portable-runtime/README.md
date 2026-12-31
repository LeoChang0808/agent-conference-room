# Portable runtime 合成驗收

這個 Compose 專案用於操作和驗收合成 API、背景 worker、MCP 會議室與 PostgreSQL。在同一容器內，Node 管理一個暫時的 PostgreSQL 子程序，只用專屬 Unix socket。HTTP 只綁定容器內的 127.0.0.1 臨時埠。容器無網路、無 host port、無 bind mount 或憑證，資料只留在 tmpfs，停止即清除。API、worker 和 MCP 會議室各使用獨立 pool，連線目的地由本程序建立，不從環境讀取 DSN。映像預設只啟動 health，明確選用 `synthetic-test` profile 才會啟動合成模式。

從 repo 根目錄執行。

```sh
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml --profile synthetic-test config
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml --profile synthetic-test build runtime
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml --profile synthetic-test up -d --wait --wait-timeout 35
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml --profile synthetic-test ps
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml --profile synthetic-test stop runtime
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml --profile synthetic-test logs runtime
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml --profile synthetic-test down
```

預期啟動後 healthy，日誌出現 `runtime_synthetic_ready`，停止後出現 `runtime_stopped`，退出碼為 0。Compose stop 使用 SIGTERM。可在重新啟動後另驗證 SIGINT，將 stop 指令改成 `kill -s SIGINT runtime`，然後用 `wait runtime` 等待退出，再取日誌及清除。

一次性 smoke 用自己的全新暫時資料庫走 create → acknowledge → start → report，等待 worker 寫入對應 report 的 `ready:` marker，接著用官方 SDK client 依序讓三個預先核發的合成席次請求存取。Smoke 程式內的 operator 只核准這三個 registry grant，再走 proposal、review、revision 三輪並讀回 9/9 與 `awaiting_human`。最後關閉 MCP session、HTTP、worker、pools 和 PostgreSQL。

```sh
docker compose --env-file /dev/null -f tests/portable-runtime/compose.yaml run --rm --no-deps --pull never runtime --synthetic --smoke
```

預期日誌依序出現 `runtime_synthetic_ready`、`synthetic_smoke_ready`、`synthetic_mcp_meeting_9_of_9`、`runtime_stopped`，退出碼為 0。Marker 只證明合成 worker 已達可執行狀態。重複與遺漏 hint 的覆蓋由既有 runtime 合約套件提供。

## 邊界

- 首次建置需要取得已鎖定 digest 的 Node 與 PostgreSQL 映像，以及 runtime lockfile 的 npm 套件。Lockfile 只收錄既有 PG runner 的 14 個鎖定套件與 Cloudflare lockfile 的 15 個 MCP 相關套件，固定 SDK client/server 2.6.0 和 zod 4.6.7。沒有套件版本更新。執行期沒有網路。安裝使用 `npm ci --ignore-scripts --omit=optional --no-audit --no-fund`。
- PostgreSQL 使用同 UID 之私有 socket 的合成 trust 設定，從新資料目錄起步。初始化只對該臨時 instance 執行 schema 與 seed。沒有持久化資料保留、外接資料庫、真實登入或 provider callback。
- Readiness 要求真 PostgreSQL schema；健康檢查在容器內請求兩個 API endpoint，並確認 MCP listener 對 GET 正確回 405。MCP 的授權與會議讀寫由一次性 smoke 驗證。健康模式的 `/readyz` 為 503。所有行程日誌均為固定狀態；容器關閉先停止 MCP listener 和 session，再停止 worker 與 task HTTP，關閉 pool 後才停止 PostgreSQL。若階段失敗或外層期限耗盡，行程以非零碼退出。容器與其 tmpfs 可安全丟棄。
