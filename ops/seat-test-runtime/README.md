# 真席位 Test 的常駐執行包（Docker、只在內部網路）

這是給第一個可用 Test 用的常駐版本，不是再一個 tmpfs fixture：資料庫、checkpoint、祕密和 kill switch 都放在各自的持久 named volume，停掉、重開機都還在。啟動、停止、發席位都要有人下指令；沒有自動發席位、沒有對外 port、沒有出口連線，gateway 預設關閉。既有的 `tests/` 與 `cloudflare-room/` 檔案都沒有改。

## 容器

| 容器 | 網路 | 做什麼 |
|---|---|---|
| `postgres` | `db` | PostgreSQL 17.12（固定 digest），資料在 `pgdata` volume。只有 `seat_test` 一個使用者；網路連線只接受 `db` 網段並要 scram 密碼。 |
| `core` | `db` | 讀設定、資料庫密碼和 link 金鑰，在 `/link/core.sock`（Unix socket，0600）提供 package A 的內部 seat gate。不在任何 gateway 碰得到的網路上。 |
| `mcp-gateway` | `edge`（別名 `mcp-edge`） | P2 gateway，只在 `edge` 網路的 `mcp-edge:8080` 聽；經 socket 問 core。`AI_OFFICE_GATEWAY_ENABLED` 預設 `"false"`，這時每個請求都 503。 |
| `operator` | `db` | 只在 `operator` profile，`run --rm` 一次一個指令：init、kill switch、發／撤席位、reconcile、reset-all。Docker logging 關閉（`driver: none`）。 |
| `probe` | `edge` | 只給測試用（`probe` profile），從 stdin 收 fixture bearer，經 gateway 跑固定檢查。Docker logging 關閉。 |
| `account` | `db` | 選用（`account` profile），package B 的 owner 任務區（見下方「Account 服務」）。預設關閉，只在容器自己的 127.0.0.1 聽，沒有登入入口。 |

兩個網路都是 `internal: true`。core 和 gateway 沒有共用網路，之間只有 `link` 這個記憶體型 volume 裡的 Unix socket。所有容器以 UID 999、唯讀根檔案系統、`cap_drop: ALL`、`no-new-privileges`、`restart: "no"` 執行，沒有 `ports`、`expose`、`env_file`。

## core 與 gateway 之間

選 Unix domain socket 邊界，不做 TLS：bearer 只經過 socket 檔，從不上任何網路，所以不需要加密傳輸。socket 目錄 0700、socket 0600、兩邊都是 UID 999；路徑上有別的東西（不是自己留下的 socket）就拒絕啟動（`E_SOCKET_PATH_TAKEN`），權限不對也拒絕（`E_SOCKET_UNSAFE`）。package A 的 HMAC 簽章仍然在，用來認 gateway 身分和防重放，不是用來保密。

## Volume

| volume | 寫 | 讀 | 內容 |
|---|---|---|---|
| `pgdata` | postgres、operator（init） | | 資料庫。備份只備這個。 |
| `checkpoint` | operator | core（唯讀） | 設定、P1 checkpoint、operator lock。不在資料庫備份裡。 |
| `db-secret` | operator（init） | 只有 operator | bootstrap superuser `seat_test` 的密碼，0600。 |
| `db-core-secret` | operator（init 或 `roles migrate`） | core（唯讀） | core 自己的角色 `seat_core` 的密碼，0600。 |
| `db-account-secret` | operator（`account roles`） | account（唯讀） | Account 服務角色 `seat_account` 的密碼，0600。 |
| `link-secret` | operator（init） | core、gateway（唯讀） | service identity（keyId 與 32 bytes secret），0600。 |
| `control` | operator | core、gateway（唯讀） | kill switch：有 `kill` 檔就停，讀不到目錄也當作停。init 時就打開。 |
| `link` | core | gateway | 記憶體型（`size=1m,uid=999,gid=999,mode=0700`），只放 socket。 |

映像在 `USER 999` 前先建好 `/state`、`/secrets/db`、`/secrets/db-core`、`/secrets/db-account`、`/secrets/link`、`/control`、`/link`、`/backup/from`、`/backup/to`（999 擁有、0700），所以新的 named volume 一開始就是 owner-only。祕密檔只寫一次（`wx`、0600、fsync）；讀的時候用 `O_NOFOLLOW` 開檔，最後一段是連結就直接拒絕（同一個擁有者的連結也不跟），再檢查是一般檔案、權限沒開給別人、擁有者是自己、只有一個連結。

`/tmp` 是 root 擁有的 1777 tmpfs，不能直接當工作目錄。各角色在裡面用自己的 UID 建 `/tmp/seat-run`（0700），PostgreSQL 的本機 socket、init 時的暫存密碼檔和 health check 的 ready 標記都在這裡；`ready <role>` 除了標記存在，也檢查這個目錄和標記是 owner-only、不是連結。

資料目錄 `/var/lib/postgresql/data` 在映像裡是 999 擁有的 1777。init 只在它是空的時候，由擁有者自己改成 0700 再跑 initdb；之後每次啟動都要求它是自己擁有、不是連結、權限剛好 0700，不然 `E_STATE_UNSAFE`，不會啟動。資料庫、checkpoint、設定和祕密檔裡都沒有原始 bearer，只有 digest。

## 資料庫角色

core 不再用 bootstrap superuser：它以 `seat_core` 登入，只能讀寫 room 表；選用的 Account 服務以 `seat_account` 登入，只看得到已綁定房間的任務與事件投影。細節、遷移與限制見 [ACCOUNT-DB-ROLES.md](ACCOUNT-DB-ROLES.md)。**既有安裝**：更新後先跑一次 `roles migrate`，不然 core 會以 `E_CORE_ROLE_MISSING` 拒絕啟動。`stop`（與 `restart`）也會停掉選用的 Account 服務。

## 操作（在主機上）

```sh
node ops/seat-test-runtime/ops.mjs build
node ops/seat-test-runtime/ops.mjs init --office office-test-<名> --room room-test-<名>
node ops/seat-test-runtime/ops.mjs start        # up -d --wait postgres core mcp-gateway
node ops/seat-test-runtime/ops.mjs stop
node ops/seat-test-runtime/ops.mjs restart
node ops/seat-test-runtime/ops.mjs status
node ops/seat-test-runtime/ops.mjs kill on|off|status
node ops/seat-test-runtime/ops.mjs seat issue dot|claude|grok <1-24 小時> --out <新檔案的絕對路徑>
node ops/seat-test-runtime/ops.mjs seat revoke dot|claude|grok
node ops/seat-test-runtime/ops.mjs reconcile
node ops/seat-test-runtime/ops.mjs reset-all
```

`--project <名>` 可以放在最前面換 compose 專案名（預設 `ai-office-seat-test`）。`ops.mjs` 每個指令只對應一個固定的 `docker compose` 參數組，不會 `down`、不會刪 volume、不會發布 port。`init` 印 `initialized <office> <room>; kill switch on; no seat issued`；第二次 init 回 `refused E_ALREADY_INITIALIZED`；房間名不是 `office-test-*`／`room-test-*` 回 `refused E_ROOM_INVALID`。`seat issue` 不把 bearer 印在任何地方：operator 容器的 Docker logging 關閉，`ops.mjs` 在記憶體裡讀它的輸出，把 bearer 只寫一次到 `--out` 指定的新檔（0600，用 `O_EXCL|O_NOFOLLOW` 建立）。檔案已存在、是連結，或所在目錄不是自己的、別人可寫，都在發席位之前就拒絕（`refused E_OUT_EXISTS`／`E_OUT_UNSAFE`）。終端機只看到到期時間和「bearer written once to …」。把 bearer 交給席位的 provider 之後，這個檔案由使用者自己處理。

就算 `kill off`，gateway 也要另外把 `AI_OFFICE_GATEWAY_ENABLED` 設成 `"true"`（`compose.gateway-enabled.json` 這個 override）才會收請求；這一步留給之後使用者核准。gateway 只在內部 `edge` 網路，本包不做任何對外入口。

## 備份、還原與隔離

- 備份：`stop` 之後用映像的 `copy-data` 把 `pgdata` 複製到一個新的 volume（來源掛在 `/backup/from` 唯讀，目標掛在 `/backup/to`）。目標 volume 從映像的掛載點繼承 999 擁有、0700；它必須是空的。只複製自己擁有、owner-only 的目錄和一般檔案，遇到連結、FIFO 或權限開給別人的檔案就停（`E_STATE_UNSAFE`）；每個檔案和目錄都 fsync，結束時目標是 0700。沒有 root、沒有 chmod 別人的東西、沒有任意路徑參數。checkpoint、祕密和 kill switch 不在備份裡。

```sh
docker run --rm --network none --log-driver none --read-only --tmpfs /tmp:size=16m,mode=1777 --user 999:999 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -v <專案>_pgdata:/backup/from:ro -v <新的備份 volume>:/backup/to ai-office-seat-test-runtime:local copy-data
```
- 還原比較舊的資料庫後，checkpoint 的 generation 比資料庫新，P1 gate 把每個席位擋下（全部 401，隔離）。
- 解除隔離：`reset-all`，再重新 `seat issue` 三席。舊任務還讀得到，舊 bearer 仍然無效。

## 給 Dot 的 Docker 檢查

```sh
node ops/seat-test-runtime/docker-recovery.mjs
```

它用隨機專案名 `ai-office-ops-test-<8 hex>`，照順序 build、init、start、確認 gateway 關閉時全部 503、`kill off`、發三席、跑三席流程（各讀自己的、跨席 `E_FORBIDDEN`）、重開後還讀得到、停機備份 `pgdata` 到另一個測試 volume、撤 Grok、還原到第三個測試 volume、確認全部被擋、`reset-all`、重發、流程與舊任務都通過、kill on 時 503、off 後恢復。這個測試專案（也只有它）用 `compose.gateway-enabled.json` 開 gateway。它發的 bearer 只屬於這個用完即丟的 Test 房間：operator 和 probe 的 Docker logging 關閉，bearer 只留在腳本記憶體，經 stdin 給 probe，不印出來。任何一步失敗（或按 Ctrl-C）時，它會 `stop` 這個專案的服務（不是 `down`，不刪 volume），再 exit 1。

預期 marker 依序是：`seat_runtime_test_project …`、`seat_runtime_init_ok`、`seat_runtime_three_seats_ok`、`seat_runtime_restart_ok`、`seat_runtime_restore_quarantined`、`seat_runtime_reset_reissue_ok`、`seat_runtime_kill_switch_ok`、`seat_runtime_docker_passed`。失敗時印 `seat_runtime_docker_failed …` 或 `seat_runtime_check_failed …`，停掉服務，exit 1；備份步驟成功時會有 `copy-data` 自己的 `seat_runtime_copy_data_done`（被腳本讀取，不另外印）。

腳本不刪任何東西，最後一行 `seat_runtime_test_volumes_kept` 列出它留下的測試 volume，清不清理由 Dot 決定。

## 本機測試

```sh
node --test ops/seat-test-runtime/runtime.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/<版本>/bin node --test ops/seat-test-runtime/runtime-pg.integration.mjs   # 非 root
```

`runtime.test.mjs` 不需要 Docker：檢查 owner-only 檔案（含同擁有者連結、FIFO）、kill switch 檔、socket 權限、`/tmp/seat-run` 與 ready 健康檢查、資料目錄權限、`copy-data`、`ops.mjs` 的參數組與 bearer 寫檔（只用假 bearer）、compose 拓樸、logging 關閉與 volume 掛載、Dockerfile 複製清單、恢復腳本失敗時 stop 而且不刪東西。`runtime-pg.integration.mjs` 在真的 PostgreSQL 上照映像的樣子（1777 的 `/tmp` 和資料掛載點）跑 init、發席、重開、用 `copy-data` 備份還原並隔離、reset-all、kill switch，但用 repo 的最小 PG client（socket trust），沒有走密碼 TCP 登入。

## 限制

- 這次交付時 Docker、PostgreSQL 17 和 `pg` 8.23.1 的密碼 TCP 登入都沒有在這裡跑過（這台沒有 Docker daemon，只有 PostgreSQL 16）；`docker compose config` 有驗過。
- 沒有做 TLS／mTLS；邊界是同一台主機上的 Unix socket，core 和 gateway 必須在同一個 Docker 主機。
- 單一實例，沒有高可用或自動備份排程。
- package B 的 owner 任務區只以選用、預設關閉的 `account` 服務接上（見下方）；唯一拿得到 session 的方式是 owner 的一次性本機領取碼（package H，另外預設關閉）。服務只聽容器內的 127.0.0.1，沒有主機 port，所以主機上的瀏覽器目前還連不到它。
- 對外入口、真的 provider 授權和公開 Test gateway 都不在本包，留待使用者核准。

## Account 服務（選用、預設關閉）

package B 的 real-seat Test owner 任務區（`cloudflare-room/ACCOUNT-TEST-SEAT-BOARD.md`）和房間用同一個 PostgreSQL database（`office_seat_test`）。三道關：

1. 自己的 compose profile `account`，`start` 不會帶它。
2. `AI_OFFICE_ACCOUNT_ENABLED` 在 compose 裡是 `"false"`；不是剛好 `"true"` 就拒絕啟動（`E_ACCOUNT_DISABLED`）。打開要套 `compose.account-enabled.json`，這一步留給使用者核准，`ops.mjs` 永遠不會套。
3. 啟動時 `checkTestSeatBinding` 必須確認：這個 runtime 的房間綁到設定的 Account office，而且 P1 房間（`seat-generation`）還在；否則 `E_NOT_BOUND`。綁定表不是目前形狀時 `E_MIGRATION_REQUIRED`。

```sh
node ops/seat-test-runtime/ops.mjs account migrate
node ops/seat-test-runtime/ops.mjs account bind --account-office <Account office> --account-room <Account 工作區 room>
node ops/seat-test-runtime/ops.mjs account start      # 預設設定下會以 E_ACCOUNT_DISABLED 失敗，這是預期
node ops/seat-test-runtime/ops.mjs account stop
```

- `account migrate`：database 裡沒有 Account read schema 時在一個交易內建立，然後跑綁定表的 migration（見 B 的文件）。印 `account schema created|present; binding table created|present|upgraded`。
- `account bind`：Account office 必須已經存在；這個包不建立任何帳號、office、membership 或 session，所以在 owner 核准前這一步會回 `refused E_NO_ACCOUNT_OFFICE`。成功時把這一對寫進 `/state/account.json`（0600，只寫一次；之後要換另一對回 `E_ACCOUNT_CONFIGURED`）。
- 服務掛載 `checkpoint`（唯讀，讀設定與 account.json）和 `db-account-secret`（唯讀，以 `seat_account` 登入），只在 `db` 網路，沒有 `ports`。server 只綁容器內的 `127.0.0.1:8090`，其他容器和主機都連不到。
- 沒有合成登入、合成會議 snapshot 或頭像（server 也拒絕混用）。沒開領取時 `/account` 說明這裡不提供登入。
- Office 頁需要預先產生的場景：映像裡沒有 Python 產生器。把場景檔唯讀掛在 `/run/ai-office-scene/scene.svg` 時才有 Office 頁；沒掛就只有 `/account`、`/api/workspace`、`/auth/logout` 和 `/test-seat/board`。場景檔以 `O_NOFOLLOW` 讀，必須是一般檔案、別人不能寫、最多 2 MiB。
- owner 本機 bootstrap 與一次性領取見下一節（package H）。

### Owner 本機領取（package H，預設關閉）

E 的程式（`cloudflare-room/ACCOUNT-OWNER-BOOTSTRAP.md`）接進 runtime。每一步都是明確的 operator 指令，以 bootstrap superuser 跑；服務只以 `seat_account` 呼叫 E 的 `consume_owner_claim`。

```sh
node ops/seat-test-runtime/ops.mjs account migrate
node ops/seat-test-runtime/ops.mjs owner migrate                  # claims 表與 consume 函式
node ops/seat-test-runtime/ops.mjs owner bootstrap --account-office <id> --account-room <id> --title <名稱>   # 唯一 owner，只能一次
node ops/seat-test-runtime/ops.mjs account bind --account-office <同上> --account-room <同上>
node ops/seat-test-runtime/ops.mjs account roles                  # seat_account，含這個函式的 EXECUTE
node ops/seat-test-runtime/ops.mjs owner claim issue <1-8 小時> --out <新檔案的絕對路徑>
node ops/seat-test-runtime/ops.mjs owner session revoke           # 這個 office 所有 owner session 與未用碼
```

- `owner claim issue` 與 `owner session revoke` 只作用在 `account bind` 綁定的 office；沒綁定回 `E_NOT_BOUND`。
- 領取碼不經過任何輸出：`ops.mjs` 用新的容器名稱跑 `owner-claim` 服務（operator 的同一個映像與入口、Docker logging 關閉、只掛 `checkpoint` 與 `db-secret` 唯讀、`/claims` 是這個容器自己的匿名 volume）。operator 把碼以 `O_EXCL|O_NOFOLLOW`、0600 寫進 `/claims/claim`；`ops.mjs` 用 `docker cp` 把這一個檔案複製到 `--out` 旁邊一個新的 0700 目錄，檢查它是自己的一般檔案、只有一行碼，再以 0600、`O_EXCL`、不跟連結寫到 `--out`，刪掉暫存複本，最後 `docker rm -v <這個容器的 ID>`（不用 `-f`）並確認它已不在，所以 Docker 裡不留任何複本。同名容器已存在時在發碼前就拒絕（`E_CLAIM_CONTAINER_EXISTS`），不碰它。跑完後用 `docker container inspect` 確認這個名稱的容器正是這次建立的：名稱、compose project、`owner-claim` service、one-off，以及這次的隨機 nonce label（`ai-office.owner-claim-nonce`）都相符，之後只用它的完整 ID 複製與刪除；不相符就不讀也不刪（`E_CLAIM_CONTAINER_MISMATCH`）。刪除失敗或刪完還在時不寫 `--out`，回 `E_CLAIM_CLEANUP_FAILED` 並列出容器 ID（ID 不是祕密），請手動 `docker rm -v <ID>` 後再發新碼。「不存在」只認 Docker 自己回的 `No such container`；daemon 沒開、權限不足或子程序錯誤都算無法確認：發碼前就停（`E_DOCKER_UNKNOWN`），跑完後無法確認時不讀、不刪、不寫（`E_CLAIM_CONTAINER_UNKNOWN`），刪除後無法確認已不在也算刪除失敗。複製時本機的暫存目錄或複製失敗，已確認的容器仍會以 ID 刪除。`--out` 已存在、目錄不是自己的或別人可寫，在發碼前就拒絕。發碼後任何一步失敗都回 `refused E_CLAIM_NOT_DELIVERED`；那個碼不在任何人拿得到的地方，5 分鐘後過期，再發一個新的就會作廢它。
- 服務的領取路由（`POST /auth/local-claim`）另外一道關：`AI_OFFICE_ACCOUNT_CLAIM` 在 compose 裡是 `"false"`，不是剛好 `"true"` 就沒有這條路由。打開要再套 `compose.account-claim.json`（和 `compose.account-enabled.json` 一樣留給使用者核准，`ops.mjs` 不會套）。打開時 E 的函式必須是審過的形狀（`checkConsumeFunction` 回 `current`），否則 `E_CLAIM_UNAVAILABLE`、不啟動。
- 領取碼 5 分鐘、只能用一次、只有最新的有效；session 1 到 8 小時，只存 digest。登出、撤銷、到期都照 E 與 F 的規則；refresh 與 logout 以 `seat_account` 跑，受 F 的守門 trigger 限制。
- 限制：服務沒有主機 port（本包不加），主機的瀏覽器還不能領取；要讓 owner 在自己的瀏覽器用，需要另外核准一個只綁 loopback 的轉接方式。`docker cp`、匿名 volume 與 `docker rm -v` 沒有在這裡用真的 Docker 跑過，只有假的 spawn 測試。

測試（不需 Docker）：

```sh
node --test ops/seat-test-runtime/runtime.test.mjs
OFFICE_PREVIEW_TEST_SCENE=<預先產生的 scene.svg> ROOM_PG_BIN=/usr/lib/postgresql/<版本>/bin \
  node --test ops/seat-test-runtime/account-pg.integration.mjs   # 非 root；沒設場景時略過 Office 頁那一步
ROOM_PG_BIN=/usr/lib/postgresql/<版本>/bin node --test ops/seat-test-runtime/owner-claim-pg.integration.mjs   # 非 root；H 的合併測試
```
