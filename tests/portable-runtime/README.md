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

## 選用合成席次任務工具 smoke

使用已建好的同一個固定 runtime 映像（不需要 `preview` target 或場景檔）。

```sh
docker run --rm --pull never --network none --read-only --init \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /var/lib/postgresql/data:size=16m,mode=0700,uid=999,gid=999 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 2 --memory 768m --pids-limit 128 \
  --stop-timeout 22 ai-office-portable-runtime-test:local --synthetic --smoke --office-task-mcp
```

只有完整的 `--synthetic --smoke --office-task-mcp` 會啟用，不能和其他模式組合；其他模式不載入 `office-task-mcp.mjs`，也不多任何 schema、工具或 listener。走完既有 task／MCP 會議 smoke 後，在同一個臨時 PostgreSQL 的獨立合成房 `room-syn-c`（不在背景 worker 的 registry 內）：

- 測試 fixture 為 Dot、Claude、Grok 各建一個自己的 agent grant，並以 fixture issuer 各發一張隨機假憑證；沒有 operator grant，也沒有工具能發或撤銷 grant。
- 既有 loopback `/mcp` binding 另開一個 127.0.0.1 臨時埠實例，明確傳入 `officeTasks`；官方 SDK client 透過它呼叫五個任務工具。
- Dot 建兩個任務分派給 Claude、Grok；兩席各讀自己的 inbox、acknowledge、ACK、start、report。合成推送讓每份 report 只開始一次 acceptance，Dot 讀取、核對、關閉。
- 拒絕：跨席讀寫、主管自行核對、別席 cursor、工具輸入含憑證內容、缺 scope 的唯讀憑證（看不到寫入／ACK 工具）、換發後的舊憑證與 session、別席憑證沿用 session、舊會議憑證呼叫任務工具、席次 session 呼叫會議工具。被拒的請求不改變任務主資料流。
- 撤銷 Claude 的憑證（它仍持有 cursor）後，以 immediate 停止同一個 PG 再啟動（同一 data 目錄、同一 system identifier，不是從備份還原），重建 pool、gate、issuer、會議服務、listener 和 client session。舊 bearer 與舊 session 回 401；換發的新憑證不能用舊 cursor；兩席從最後一次 ACK 接續；推送、recovery、acceptance start 與重送的核對都不重複。

預期依序出現 `runtime_synthetic_ready`、`synthetic_smoke_ready`、`synthetic_mcp_meeting_9_of_9`、`synthetic_office_task_mcp_two_leads_verified`、`synthetic_office_task_mcp_restart_resumed`、`runtime_stopped`，退出碼 0。日誌只有固定狀態，不含 bearer、digest 或 grant 名稱；房間只存 digest。這個 PG 重啟期間，同程序的 API／worker pool 會短暫斷線後重連，和通知 smoke 相同。

不用 Docker 的同一情境（需要 `ROOM_PG_BIN`、非 root 使用者和鎖定的 MCP SDK）：

```sh
ROOM_PG_BIN=/usr/lib/postgresql/17/bin node --test tests/portable-runtime/office-task-mcp.test.mjs       # 2
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test tests/portable-runtime/office-task-mcp.test.mjs  # 2
node --test tests/portable-runtime/office-task-mcp-mode.test.mjs                                          # 4（沒有 pg 套件時 3 + 1 skip）
```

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

## 選用：明確的合成 owner 登入（Chrome 驗收）

沿用同一個 `preview` target（建置步驟同上，需要預渲染場景）。這個模式在同一個一次性 PostgreSQL 建立 `account_synthetic`，種一個固定的合成 owner（subject `synthetic-runtime-owner`）與它的一間房間和一場合成會議。登入走 `/auth/google/test-login` 的合成 Test 登入：server 端的合成 provider、固定 subject、沒有網路、沒有憑證、沒有真 Google。沒有 pending-account 政策，所以只有這個已種好的 owner 能登入。原本的模式都不變。

先跑無網路 smoke（login → workspace → Office snapshot → logout，全在容器內 loopback）：

```sh
docker run --rm --pull never --network none --read-only --init \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /var/lib/postgresql/data:size=16m,mode=0700,uid=999,gid=999 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 2 --memory 768m --pids-limit 128 \
  --stop-timeout 22 ai-office-portable-preview-test:local --synthetic --smoke --account-login
```

預期依序出現 `runtime_synthetic_ready`、`synthetic_smoke_ready`、`synthetic_mcp_meeting_9_of_9`、`synthetic_account_login_workspace_office_logout`、`runtime_stopped`，退出碼 0。

### 給本機 Chrome 的互動模式

只在 host 的 `127.0.0.1:8787` 發布，沒有 PG port。用一個關閉 NAT 的專用 bridge 網路，以減少外連。合成 provider 不呼叫外部服務；不要視關閉 NAT 為完整 egress 防火牆。Docker Desktop 29.10.2 實測 --internal 網路無法發布此 host port，故下例僅發布 loopback，並且不掛載任何實際資料或憑證：

```sh
docker network create --driver bridge -o com.docker.network.bridge.enable_ip_masquerade=false ai-office-login-test
docker run -d --name ai-office-login-test --pull never --network ai-office-login-test -p 127.0.0.1:8787:8787 \
  --read-only --init \
  --tmpfs /tmp:size=256m,mode=1777 \
  --tmpfs /var/lib/postgresql/data:size=16m,mode=0700,uid=999,gid=999 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 2 --memory 768m --pids-limit 128 \
  --stop-timeout 22 ai-office-portable-preview-test:local --synthetic --account-login
docker logs ai-office-login-test   # 等到出現 synthetic_account_login_ready
```

Account server 仍只綁容器內的 `127.0.0.1:8787`，Host 必須剛好是 `127.0.0.1:8787`、Origin 必須剛好是 `http://127.0.0.1:8787`；容器內另有一個只轉送位元組的 relay，從容器自己的網路介面接到同一個 port，不讀、不改、不記錄內容。用 `localhost` 開會因 Host 不符被拒，請一律用 `127.0.0.1`。

### 選用：合成 Email OTP 登入（預設關閉）

同一個 `preview` image，改用 `--synthetic --account-login --email-login`（互動）或 `--synthetic --smoke --account-login --email-login`（network-none smoke，不寄信）；其他模式都不開 Email。Email 模式接上 Google／Email 共用 login admission（單一程序時鐘，無多主機偏移保證）。
除了上面的 Google 合成登入，另掛 `/auth/email/test-login`：只接受 `pending-person@account-runtime.invalid`，
寄送是明確標示的**假**「合成 Test 信箱」（process 記憶體、只給同一仍有效的簽名瀏覽器與 prior session、一次、60 秒），不寄出任何 Email。
登入後是新的 pending 帳號：工作區 403、Office snapshot 未知，不會成為 owner。兩種登入共用同一個簽章瀏覽器 cookie；
Google／Email 共用 PostgreSQL admission gate 與交易鎖；原有各方法限流仍保留。日誌另有 `synthetic_email_login_ready`。2026-12-31 已在隔離 Docker network-none smoke 實測（pending 403、owner denial、logout）；互動瀏覽器驗收仍待完成。

Chrome：`docker run ... ai-office-portable-preview-test:local --synthetic --account-login --email-login`（其他參數同上），開
`http://127.0.0.1:8787/auth/email/test-login`，輸入上面的地址→「寄送驗證碼（合成）」→「開啟合成 Test 信箱」→
把顯示的 8 位數填入→「登入」→ 轉到 `/account`；再按「開啟合成 Test 信箱」應顯示空的。

Chrome 驗收（建議用新的訪客或無痕視窗，避免其他 cookie）：

1. 開 `http://127.0.0.1:8787/account`：看到「未登入」狀態和「合成 Test 登入」連結。
2. 開 `http://127.0.0.1:8787/`：Office 畫面顯示無法讀取資料（未登入時 `/snapshot` 是 401）。
3. 開 `http://127.0.0.1:8787/auth/google/test-login`，按「以合成 Test 身分登入」，在同意頁按「繼續」，應回到 `/account` 並顯示房間「Synthetic owner workspace」。
4. DevTools → Application → Cookies → `http://127.0.0.1:8787`：應有 `__Host-office-account-test`（HttpOnly、Secure、SameSite=Lax）與 `__Host-office-csrf-test`（Secure、非 HttpOnly），`__Host-office-google-test` 已清除。若沒有這兩個 cookie，代表 Chrome 沒有在 HTTP loopback 上保存 Secure cookie，請記錄 Chrome 版本並停止，不要放寬 cookie。
5. 回到 `/`：Office 顯示合成會議（proposal 階段、Dot 已核准）。
6. 在 `/account` 按登出：回到未登入；再開 `/` 時 Office 又回到無法讀取。
7. 失敗頁：直接開 `http://127.0.0.1:8787/account?signin=failed` 應看到「合成 Test 登入未完成」與重新開始連結。

Office 畫面是舊版核准場景（基準 `d87eb0e`，見 [PORTABLE-OFFICE-PREVIEW.md](../../cloudflare-room/PORTABLE-OFFICE-PREVIEW.md)）。另外檢查：右上 `EN / 中` 切換場景標籤與 board 文字；場景內「精簡模式」停止動畫、重新載入後保留；滑鼠移到頭像或用 Tab 聚焦時，頭頂出現圓角氣泡；登入後合成會議在提案階段，三個頭像走到各自的工作桌（只示意階段，不代表在線）。

選用：要看本機的 Dot 原圖時（Claude Duet 和 Grok Bot 的核准頭像本來就是向量），先把圖複製到一個只放這個檔案的暫時目錄（不要掛整個 `data/`），讓容器的 uid 999 可讀，再在上面的 `docker run` 加上唯讀掛載。不加這行時頁面只用向量頭像。原圖只給登入中的合成 owner；未登入、pending Email 帳號或登出後請求 `/avatars/dot.png` 會得到 401，畫面維持向量 Dot。

```sh
portrait_dir=$(mktemp -d /tmp/ai-office-portrait.XXXXXX)
cp /path/to/dot.png "$portrait_dir/dot.png" && chmod 755 "$portrait_dir" && chmod 644 "$portrait_dir/dot.png"
# 加在 docker run 參數中：
#   --mount type=bind,src="$portrait_dir",dst=/run/ai-office-avatars,readonly
# 測完：
rm -f "$portrait_dir/dot.png" && rmdir "$portrait_dir"
```

任務區（只讀、合成）：登入後 Office 下方顯示兩個合成任務；選「Synthetic menu outline」可看到主管自報與 Dot 核對分開兩欄，時間線最新在上。登出或未登入時只顯示「無法確認任務資料…不代表沒有任務」。15 秒後顯示資料已過期，按重新整理再讀一次。

停止與清理（資料都在 tmpfs，停止即消失）：

```sh
docker stop -t 22 ai-office-login-test
docker logs ai-office-login-test | tail -1   # 預期 runtime_stopped
docker rm ai-office-login-test
docker network rm ai-office-login-test
```

沒有 restart policy，不是常駐服務；`docker rm` 之後不留任何容器、網路或資料。

家機驗收（Docker Desktop 29.10.2、獨立 Chromium 149.0.7827.55）：實際 127.0.0.1 port publish、錯 Host 403、匿名 401；無預植 cookie 的正常登入取得兩個 Secure/Lax cookie、授權 workspace 與 Office proposal、登出清除 cookie 並重新載入顯示未知。Docker smoke（account-login、account-shell、preview、notify、mcp-credentials、default）均通過，已清理一次性容器及網路。這不是實際 Google、Email 或外部代理連線的驗收。
