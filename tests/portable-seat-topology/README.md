# 真席位 Test 的 fixture 拓樸（Docker、只在內部網路）

一組可以實際跑起來的 Test 拓樸，給 fixture 整合用：四個容器、三個 `internal: true` 網路、沒有對外 port、沒有出口、沒有 DNS 設定、tunnel、OAuth 或真 token。既有 8 個 runtime 模式、`tests/portable-runtime`、`tests/portable-pg` 與 `tests/portable-gateway` 都沒有改。

| 容器 | 網路 | 做什麼 |
|---|---|---|
| `postgres` | `db` | PostgreSQL 17.12（固定 digest），資料在 tmpfs。每次啟動產生隨機密碼，只給 `synthetic` 這個使用者；網路連線只接受 `db` 網段並要密碼。 |
| `core` | `core`（別名 `core-gate`）、`db` | 建 server 選定的 Test 房間 `office-test-fixture`／`room-test-fixture`，在自己的 tmpfs 放 checkpoint 與 lock，跑本機 seat operator，每席發一張 1 小時的 fixture 憑證，用 P1 gate 自我檢查三席（各自讀自己的任務、讀不到別人的、Grok 換發後舊的立刻失效），再把 bearer 交給 harness。有 package A 時，在 `core` 網路的 `core-gate:8081` 提供內部 seat gate。 |
| `mcp-gateway` | `edge`（別名 `mcp-edge`）、`core` | P2 gateway，只在 `edge` 網路的 `mcp-edge:8080` 聽。有 package A 時經 `core` 網路問 core；沒有時每個請求都 fail closed。 |
| `harness` | `edge` | 只碰得到 gateway。先確認 `postgres`、`core-gate` 解析不到、TEST-NET 位址 192.0.2.1 連不出去，再用三張 fixture bearer 走 gateway，最後測 kill switch。 |

交接檔都在記憶體型 volume（`type: tmpfs`，`size=1m,uid=999,gid=999,mode=0700`），專案停掉就消失；每個檔只寫一次（`wx`、0600），讀的一方掛唯讀：

| volume | 寫 | 讀 | 內容 |
|---|---|---|---|
| `db-handoff` | postgres | core | 這次的資料庫密碼 |
| `service-handoff` | core | gateway | 這次的 service identity（keyId 與 32 bytes secret），只有接上 package A 時才產生 |
| `seat-handoff` | core | harness | 三張 fixture bearer（資料庫與 checkpoint 只有 digest） |
| `control` | harness | core、gateway | kill switch：有 `kill` 檔就停（讀不到目錄也當作停） |

所有容器以 UID 999、唯讀根檔案系統、`cap_drop: ALL`、`no-new-privileges` 執行，都在 `seat-fixture` profile 下，不指定 profile 什麼都不會啟動。輸出只有固定 marker，錯誤只印代碼。

## 與 package A 的接線

`wiring.mjs` 用計算出的路徑載入 A 的三個模組（`office-core-seat-gate.mjs`、`office-core-seat-gate-client.mjs`、`office-core-service-identity.mjs`），三個都在才接上，缺任何一個就不接。本 patch 的基準 5916c4b 沒有這三個檔，所以：

- 映像裡沒有 A 的模組，拓樸以**未接線**模式跑：core 不開內部 port，gateway 的 gate 一律回 `E_CORE_UNAVAILABLE`，三席都是 401。harness 驗的是 fail closed，不是任務流程。
- A 合併之後，要在 `Dockerfile` 的 `ENV HOME` 前加三行，在 `Dockerfile.dockerignore` 加三行（`topology.test.mjs` 會在 A 的檔案出現後要求這六行）：

```
COPY cloudflare-room/src/office-core-seat-gate.mjs cloudflare-room/src/office-core-seat-gate.mjs
COPY cloudflare-room/src/office-core-seat-gate-client.mjs cloudflare-room/src/office-core-seat-gate-client.mjs
COPY cloudflare-room/src/office-core-service-identity.mjs cloudflare-room/src/office-core-service-identity.mjs
```
```
!cloudflare-room/src/office-core-seat-gate.mjs
!cloudflare-room/src/office-core-seat-gate-client.mjs
!cloudflare-room/src/office-core-service-identity.mjs
```

接上之後 harness 改走三席流程：三席各開 MCP session、各看到五個工具；Dot 替 Claude、Grok 各建一個任務；各自讀得到自己的、讀別人的得到 `E_FORBIDDEN`；Claude ack 後重送同一事件得到相同結果、同 ID 不同內容被拒；Claude 讀 inbox 並 ACK，Grok 拿 Claude 的 cursor 被拒；帶 `roomId` 的輸入被 gateway 拒絕。

## 從 repo 根目錄執行（需要 Docker Engine 與 Compose v2）

建置需要取得固定 digest 的官方映像並依既有 `tests/portable-pg` lockfile 安裝 pg 8.23.1；執行時容器沒有出口。

```sh
docker compose -f tests/portable-seat-topology/compose.json --profile seat-fixture config -q
docker compose -f tests/portable-seat-topology/compose.json --profile seat-fixture build
docker compose -f tests/portable-seat-topology/compose.json --profile seat-fixture up \
  --abort-on-container-exit --exit-code-from harness
docker compose -f tests/portable-seat-topology/compose.json --profile seat-fixture down -v
```

`up` 預期退出碼 0。未接線時各容器依序印出：`seat_topology_postgres_ready`；`seat_topology_core_three_seats_checked`、`seat_topology_core_adapter_unwired`、`seat_topology_core_ready`；`seat_topology_gateway_ready_unwired`；harness 的 `seat_topology_isolated`、`seat_topology_gateway_boundary`、`seat_topology_gateway_unwired_fail_closed`、`seat_topology_kill_switch`、`seat_topology_smoke_passed`、`seat_topology_harness_stopped`。接上 A 時改為 `seat_topology_core_adapter_serving`、`seat_topology_gateway_ready_wired`、`seat_topology_three_seats_verified`。`down -v` 只移除這個 compose 專案自己的容器、網路與記憶體型 volume。

## 不用 Docker 的測試

```sh
node --test tests/portable-seat-topology/topology.test.mjs   # 5：compose、網路、volume、Dockerfile 複製圖
node --test tests/portable-seat-topology/roles.test.mjs      # 7：交接檔、kill switch、A 的載入、未接線 gateway
ROOM_PG_BIN=/usr/lib/postgresql/17/bin \
  node --test tests/portable-seat-topology/core-pg.integration.mjs  # 5（含父測試），非 root
```

`core-pg.integration.mjs` 在本機起 postgres 角色（只開 socket、不開 TCP），用 repo 內的最小 PG client 跑 core 角色，再把 harness 的三席流程直接打在 gateway handler 與真的 P1 gate 上（不經 A 的傳輸）。它不是 Docker 拓樸。

## 限制

- 未接線時拓樸只證明隔離與 fail closed，不證明任務流程經過網路。
- 沒有測到：容器內別名解析是否只回該網路的位址（bind 用的就是它）、internal 網路上 Docker 內建 DNS 是否轉送外部名稱（harness 不查任何外部名稱）、healthcheck 時序、`down` 時各角色的 SIGTERM 行為。
- 撤銷、checkpoint 隔離、還原、重放的完整情境在 P1 與 A 的測試裡；這個拓樸的 harness 只做 rotation（core 自我檢查）、kill switch 和重放同一事件。
- fixture 憑證在 tmpfs 交接檔裡是原文；只在這個專案的記憶體 volume，專案停掉就沒了。
