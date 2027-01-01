# PostgreSQL 合約驗收

從 repo 根目錄執行。需要 Docker Engine 和 Compose v2。映像建置使用固定 digest 的 Node 22.24.0 與 PostgreSQL 17.12，並由 lockfile 安裝 pg 8.23.1。首次建置需要可取得官方映像及 npm 公開套件，執行測試時容器沒有網路。

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml config
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml build pg
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never minimal
```

每個服務依序執行 room storage、task service、outbox、recovery、worker、PG HTTP、runtime 與 meeting 八份整合測試。每份測試各自建立暫時的 PostgreSQL 叢集和合成資料庫，透過容器內私有 Unix socket 連線。每個服務預期通過 96 個測試並以退出碼 0 結束，其中 room storage 20 個，task service 9 個，outbox 19 個，recovery 14 個，worker 15 個，PG HTTP 5 個，runtime 10 個，meeting 4 個，均含父測試。`pg` 使用 node-postgres，`minimal` 使用 repo 內的測試 client。`contract` profile 需明確選取服務才會執行。容器以 UID/GID 999 執行，使用唯讀根檔案系統和 tmpfs。

可用同一 image 分別執行 storage 假 pool、task wiring，outbox、recovery 與 worker 記憶體測試，以及 loopback HTTP 、runtime 和 meeting 記憶體測試，預期分別通過 8、3、19、14、14、7、7 和 3 個。

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-storage-pg.test.mjs
```

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-task-pg.test.mjs
```

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-outbox.test.mjs
```

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-recovery.test.mjs
```

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-worker.test.mjs
```

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/portable-api-server.test.mjs
```

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/portable-runtime.test.mjs
```

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-meeting.test.mjs
```

預設指令不含 post-commit kick 與 hint 模式的測試（[ROOM-WORKER.md](../../cloudflare-room/ROOM-WORKER.md)），要明確指定。記憶體版預期 9 個，PG 版在 `pg` 與 `minimal` 各預期 10 個（含父測試）：

```sh
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-kick.test.mjs
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never pg cloudflare-room/test/office-room-kick-pg.integration.mjs
docker compose --env-file /dev/null -f tests/portable-pg/compose.yaml run --rm --no-deps --pull never minimal cloudflare-room/test/office-room-kick-pg.integration.mjs
```
