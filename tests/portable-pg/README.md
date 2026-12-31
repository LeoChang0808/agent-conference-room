# PostgreSQL 合約驗收

從 repo 根目錄執行。需要 Docker Engine 和 Compose v2。映像建置使用固定 digest 的 Node 22.24.0 與 PostgreSQL 17.12，並由 lockfile 安裝 pg 8.23.1。首次建置需要可取得官方映像及 npm 公開套件，執行測試時容器沒有網路。

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml config
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml build pg
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never minimal
```

兩條測試使用同一 runner image，各自建立暫時的 PostgreSQL 叢集和合成資料庫，透過容器內私有 Unix socket 連線。每次預期通過 13 個共用合約案例、6 個 PostgreSQL 案例及 1 個父測試，退出碼為 0。`pg` 使用 node-postgres，`minimal` 使用 repo 內的測試 client。`contract` profile 需明確選取服務才會執行。容器以 UID/GID 999 執行，使用唯讀根檔案系統和 tmpfs。

可用同一 image 額外執行假 pool 單元測試，預期 8 個通過。

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-storage-pg.test.mjs
```
