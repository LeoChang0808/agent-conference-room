# 家機 Docker Test 預覽

目前可在 portable Account server 明確設定 `enabled: true` 與 `uiPreview: true`，使用既有的 `/account`、CSS 與 JS。入口只在 `127.0.0.1` 臨時埠。工作區和登出走既有同源 HTTP 路徑，沿用 session cookie、CSRF、房間授權及合成資料限制。未登入時顯示登入方式暫不可用。頁面不核發 session，也不接 Google、Email 或帳號連結。此切片沒有啟動一般使用者可操作的 Docker 預覽。

等 portable Account 登入路由和驗收完成後，在家用 MacBook Air 準備獨立的本機 Test 專案：

1. 使用固定映像，初始化同一測試專案專用的 PostgreSQL 與合成資料。上線前驗證 migrations、read/refresh/logout、登入 admission、Google／Email 與連結的各自開通門檻。每種登入方式開通前維持停用；外部 OAuth、寄信與回呼需要另行核准。
2. 以單一同源入口掛載既有 Office 預覽、Account UI 與 Account API。容器端保留各服務的隔離，由專用本機入口轉發。新增 Docker host port 前先查是否空閒，例如 `lsof -nP -iTCP:18865 -sTCP:LISTEN`。候選入口是 `127.0.0.1:18865`，若已使用就另選。避開 8765、8766、8767、18765。發布只用 Docker 的 IPv4 loopback 對應；保留明確 canonical origin、前端 CSRF 與 cookie 屬性。用實際 Chrome 驗證 `Secure`／`__Host-` cookie 行為，必要時使用受信任的本機 HTTPS。
3. 使用專用瀏覽器 profile。Cookie 依 host 隔離，單換 port 不會隔離 cookie。驗收 signed-out、合成登入、已授權工作區、登出、跨房拒絕與資料庫故障。確認既有服務與 Test 房間不受影響，合成資料有明確標示。
4. 專用 Compose 檔完成並經驗收後，建議以前景執行 `docker compose -p ai-office-local-preview -f <專用預覽檔> up`。結束時按 Ctrl+C，再執行 `docker compose -p ai-office-local-preview -f <專用預覽檔> down`。目前尚未新增該 Compose 檔，既有 smoke 仍是容器內 loopback。驗收需確認預覽關閉後無 host listener，資料庫與既有開發 PG、Cloudflare Test 和 Production 各自隔離。

## 同源 Office 靜態入口

在本機 Account server 同時明確啟用 `enabled`、`uiPreview`、`officeShell` 後，`/` 使用既有 Office 場景與動畫，並連到同源 `/account`。Docker 可由 build 傳入可信預渲染 `sceneSvg`；家機預設由既有 Python 場景產生器讀取。此入口只提供靜態圖像與程式，圖像使用 SVG 內的向量頭像。

`/snapshot` 在此入口回 401，即使瀏覽器有可讀 Account 工作區的 session。下一階段須先有專用的 Account 授權投影，在每次讀取驗證當前 session、合成環境、固定 office/room 及目前 owner membership，並用獨立唯讀查詢投影必要會議與任務欄位。帳號 session 不得換成 operator context，獨立 smoke 的預覽 cookie 也不代表人類登入。帳號對應的額度資料待另行授權與驗收。

`createAccountOfficeOwnerReader` 已提供 Account 資料層的最小 owner-only 讀取。由伺服器固定 Test office 與 room，讀取方只交付 session digest。現有 PostgreSQL source 在主庫的一次唯讀 SELECT 內查 session、account、membership、mapping 與房間投影。頁面資料僅包含合成房間名稱、開關狀態與 revision，沒有即時會議或任務狀態。此介面尚未掛到 HTTP；`/snapshot` 維持拒絕，直到 Office 顯示資料能以同一權威快照讀取。

`createPgAccountOfficeSnapshot` 是下一階段的專用資料讀取介面。它用 PostgreSQL 主庫的一次唯讀 SELECT 查核 Account 權限和固定房間的 `meeting-state`。伺服器須配置該合成房間與 meeting UUID，並提供具備必要 SELECT 權限的專用 pool。結果只包含會議開關、階段、各輪數量和席次狀態；任務與額度仍未知。此版本尚未掛接 `/snapshot`。

## 合成 Google runtime fixture

`tests/portable-runtime/account-login-runtime.mjs` 可接到現有一次性 runtime。呼叫方須傳入隔離 PostgreSQL pool，先套用 room storage schema，且 Account schemas 尚未建立。fixture 套用既有 Account read、sign-in、OIDC schema，預先種入唯一合成 owner identity 與固定 room mapping，再透過既有會議服務建立並提交一則合成 proposal。測試前沒有 browser session。Google Test 控制由 Account server 提供，使用本機合成 provider。會議資料目前只由 fixture 獨立呼叫 Account-authorized reader，HTTP `/snapshot` 仍拒絕。

待 Google HTTP 修正合併後，用既有固定 PG17／Node22 runner、`--network none` 且無 port mapping 執行 `node --test tests/portable-runtime/account-login-runtime.test.mjs`。設定 `ROOM_PG_BIN` 指向 runner 內 PG17 binaries，可用 `ROOM_PG_CLIENT=pg` 或 runner 預設 driver；沒有 Python 時須透過 `OFFICE_PREVIEW_TEST_SCENE` 傳入既有 Office 場景的可信預渲染檔。另一個接線步驟才會將 fixture 加入容器 smoke entry，現有 `--account-shell` 維持原樣。

若後續要在家機瀏覽器看 Docker 預覽，須另建專用容器入口，僅在該容器內綁 `0.0.0.0`，由 Docker 明確發布到 host 的 `127.0.0.1` 新埠。先確認無外部或同 LAN 可達路徑，再用獨立 browser profile 驗證 exact Host／Origin、同源 CSRF 和原有 Secure／HttpOnly cookie。需要 HTTPS 時用受信的本機 TLS。此 fixture 未實作該發布模式。
