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

## 選用 MCP 憑證 smoke

使用已建好的同一個固定 runtime 映像。

```sh
docker run --rm --pull never --network none --read-only --init \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /var/lib/postgresql/data:size=16m,mode=0700,uid=999,gid=999 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 2 --memory 768m --pids-limit 128 \
  --stop-timeout 22 ai-office-portable-runtime-test:local --synthetic --smoke --mcp-credentials
```

此模式在這次的臨時 PostgreSQL 初始化獨立憑證 schema。三個固定合成席次各自使用隨機 bearer，只有 digest 和授權綁定寫入資料庫。既有 SDK 透過 loopback 走完三輪 9/9，再撤銷一個 digest，驗證同一 MCP session 的下一個工具請求回 401、另一席仍可列工具，且完整房間紀錄相同。預期出現 `synthetic_smoke_ready`、`synthetic_mcp_meeting_9_of_9`、`synthetic_mcp_credential_revoked`、`runtime_stopped`，退出碼 0。此選項只可搭配 `--synthetic --smoke`，使用合成身份且沒有對外入口。

## 選用通知 smoke

使用已建好的同一個固定 runtime 映像。此模式不需預覽場景或 Compose 部署。

```sh
docker run --rm --pull never --network none --read-only --init \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /var/lib/postgresql/data:size=16m,mode=0700,uid=999,gid=999 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 2 --memory 768m --pids-limit 128 \
  --stop-timeout 22 ai-office-portable-runtime-test:local --synthetic --smoke --notify
```

這個選項讓 worker 用固定合成房間與 Dot 席次，透過容器內臨時 loopback HTTP 傳送提示。Smoke 驗證 report 確實收到 HTTP 確認，並從同一 PostgreSQL 讀回對應的 receipt、acceptance-start 和 ready 記錄。重送不得改變這三筆記錄。接著停止這次的臨時 PG，要求傳送失敗，重啟同一 PG 後在原通道重送，再比對同一組持久記錄。預期出現 `synthetic_notification_receipt_replayed`、`synthetic_notification_receipt_recovered` 與 `runtime_stopped`，退出碼 0。HTTP 204 只代表本機合成接收端確認，沒有喚醒實際 agent。

停止時依序等待 worker 停止、通知通道 drain、pool 關閉，再停止 PG。worker 或通道逾時會以失敗退出，由一次性容器清理剩餘程序，避免在仍有收據操作時先關 pool。既有模式不啟動這個通知通道。

## 邊界

- 首次建置需要取得已鎖定 digest 的 Node 與 PostgreSQL 映像，以及 runtime lockfile 的 npm 套件。Lockfile 只收錄既有 PG runner 的 14 個鎖定套件與 Cloudflare lockfile 的 15 個 MCP 相關套件，固定 SDK client/server 2.6.0 和 zod 4.6.7。沒有套件版本更新。執行期沒有網路。安裝使用 `npm ci --ignore-scripts --omit=optional --no-audit --no-fund`。
- PostgreSQL 使用同 UID 之私有 socket 的合成 trust 設定，從新資料目錄起步。初始化只對該臨時 instance 執行 schema 與 seed。沒有持久化資料保留、外接資料庫、真實登入或 provider callback。
- Readiness 要求真 PostgreSQL schema；健康檢查在容器內請求兩個 API endpoint，並確認 MCP listener 對 GET 正確回 405。MCP 的授權與會議讀寫由一次性 smoke 驗證。健康模式的 `/readyz` 為 503。所有行程日誌均為固定狀態；容器關閉先停止 MCP listener 和 session，再停止 worker 與 task HTTP，關閉 pool 後才停止 PostgreSQL。若階段失敗或外層期限耗盡，行程以非零碼退出。容器與其 tmpfs 可安全丟棄。

## 選用 Office 預覽 smoke

預設映像與既有 Compose 流程仍不啟動預覽。另行建置 `preview` target，再指定 `--synthetic --smoke --preview` 才會開啟有限的 loopback 預覽。從家機 repo 根目錄執行，BuildKit 的 named context 只放既有場景產生器輸出的 SVG。普通 Compose build 不需要此 context。

```sh
scene_dir=$(mktemp -d /tmp/ai-office-runtime-scene.XXXXXX)
python3 -B -c 'from office_scene import render_office; print(render_office())' > "$scene_dir/scene.svg"
docker build --target preview --build-context office_scene="$scene_dir" \
  -f tests/portable-runtime/Dockerfile -t ai-office-portable-preview-test:local .
rm -f "$scene_dir/scene.svg"
rmdir "$scene_dir"
```

使用既有核准的映像與 npm lock/cache。此 target 不安裝 Python，也不帶入任何 `data/`。Dot PNG 未納入此基準的追蹤檔案，容器使用原 SVG 的向量 fallback。若未提供預渲染場景，預覽模式會在初始化資料庫前失敗。

```sh
docker run --rm --pull never --network none --read-only --init \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /var/lib/postgresql/data:size=16m,mode=0700,uid=999,gid=999 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 2 --memory 768m --pids-limit 128 \
  --stop-timeout 22 ai-office-portable-preview-test:local --synthetic --smoke --preview
```

程序只為這次 smoke 生成記憶體中的合成 cookie。它不會出現在 URL、HTML、磁碟或日誌，也沒有公開的 cookie 核發入口。先檢查無 cookie、錯 cookie 與跨 Origin 拒絕，再以固定 viewer 讀取實際初始狀態。任務 worker 寫入 ready 且官方 MCP client 完成三輪後，驗證同一預覽 instance 的實際 9/9 和任務 readiness。只有預覽模式會對同一臨時 PG 建立 quota schema。入庫走合成 quota 介面，驗證 Dot 的 5 小時讀數與已耗盡自報、Claude 的每週過期讀數、Grok 的未知，以及公司／另一帳號讀數不外露。Smoke 暫時移走 quota 表，要求同一 listener 仍能讀會議和任務，而三席的額度都顯示未知。表復原後重新讀取額度。最後刻意停止該次臨時 PG，檢查 HTTP 503 unknown；重啟同一資料庫後確認同一 listener 回到真資料。預期出現 `synthetic_office_quota_preview_recovered`、`synthetic_office_preview_recovered`、`runtime_stopped` 並以 0 退出。SIGTERM／SIGINT 沿用同一清理路徑，先關預覽，再關 MCP、task runtime、pools 和 PG。

此 smoke 沒有 host port，不提供外部瀏覽器 URL。可用預渲染檔和家機既有 SDK 執行較小的記憶體後端回歸。

```sh
OFFICE_PREVIEW_TEST_SCENE=/path/to/scene.svg node --test tests/portable-runtime/office-preview.test.mjs
```

## 選用 Account／Office 同源 shell smoke

沿用上面的 `preview` target 與預渲染場景。使用同一組隔離參數，將容器參數換成 `--synthetic --smoke --account-shell`：

```sh
docker run --rm --pull never --network none --read-only --init \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /var/lib/postgresql/data:size=16m,mode=0700,uid=999,gid=999 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 2 --memory 768m --pids-limit 128 \
  --stop-timeout 22 ai-office-portable-preview-test:local --synthetic --smoke --account-shell
```

走完既有 task/MCP smoke 後，程式在同一個一次性 PostgreSQL 初始化獨立的 `account_synthetic` schema。另一個容器內 loopback listener 在同一 origin 提供 `/` 和 `/account`。驗證匿名工作區與 snapshot 都回 401；用程序記憶體中的合成 cookie 讀工作區、驗證缺少 CSRF 時登出被拒，再驗證合規登出會撤銷 session。帶合成 cookie 的 snapshot 仍回 401。資料庫只寫 session 和 CSRF digest，原值只由 smoke HTTP client 使用。沒有瀏覽器發放入口。預期日誌包含 `synthetic_account_shell_read_logout` 與 `runtime_stopped`，退出碼 0。這個模式不啟動獨立的 Office 資料預覽或登入流程。
