# 家機 Docker Test 預覽

目前可在 portable Account server 明確設定 `enabled: true` 與 `uiPreview: true`，使用既有的 `/account`、CSS 與 JS。入口只在 `127.0.0.1` 臨時埠。工作區和登出走既有同源 HTTP 路徑，沿用 session cookie、CSRF、房間授權及合成資料限制。未注入合成 Google handler 時，頁面顯示登入方式暫不可用；注入後顯示「合成 Test 登入」。Email、真 Google 與帳號連結仍未開通。此切片沒有啟動一般使用者可操作的 Docker 預覽。

等 portable Account 登入路由和驗收完成後，在家用 MacBook Air 準備獨立的本機 Test 專案：

1. 使用固定映像，初始化同一測試專案專用的 PostgreSQL 與合成資料。上線前驗證 migrations、read/refresh/logout、登入 admission、Google／Email 與連結的各自開通門檻。每種登入方式開通前維持停用；外部 OAuth、寄信與回呼需要另行核准。
2. 以單一同源入口掛載既有 Office 預覽、Account UI 與 Account API。容器端保留各服務的隔離，由專用本機入口轉發。新增 Docker host port 前先查是否空閒，例如 `lsof -nP -iTCP:18865 -sTCP:LISTEN`。候選入口是 `127.0.0.1:18865`，若已使用就另選。避開 8765、8766、8767、18765。發布只用 Docker 的 IPv4 loopback 對應；保留明確 canonical origin、前端 CSRF 與 cookie 屬性。用實際 Chrome 驗證 `Secure`／`__Host-` cookie 行為，必要時使用受信任的本機 HTTPS。
3. 使用專用瀏覽器 profile。Cookie 依 host 隔離，單換 port 不會隔離 cookie。驗收 signed-out、合成登入、已授權工作區、登出、跨房拒絕與資料庫故障。確認既有服務與 Test 房間不受影響，合成資料有明確標示。
4. 專用 Compose 檔完成並經驗收後，建議以前景執行 `docker compose -p ai-office-local-preview -f <專用預覽檔> up`。結束時按 Ctrl+C，再執行 `docker compose -p ai-office-local-preview -f <專用預覽檔> down`。目前尚未新增該 Compose 檔，既有 smoke 仍是容器內 loopback。驗收需確認預覽關閉後無 host listener，資料庫與既有開發 PG、Cloudflare Test 和 Production 各自隔離。

## 同源 Office 靜態入口

在本機 Account server 同時明確啟用 `enabled`、`uiPreview`、`officeShell` 後，`/` 使用既有 Office 場景與動畫，並連到同源 `/account`。Docker 可由 build 傳入可信預渲染 `sceneSvg`；家機預設由既有 Python 場景產生器讀取。此入口只提供靜態圖像與程式，圖像使用 SVG 內的向量頭像。

`/snapshot` 預設回 401，即使瀏覽器有可讀 Account 工作區的 session。明確注入與伺服器 office/room 一致的 `createPgAccountOfficeSnapshot` 後，路由只將 session digest 交給 reader。主庫的一次唯讀 SELECT 驗證 session、合成環境、目前 owner membership、固定 mapping 與 `meeting-state`；reader 還驗證伺服器設定的 meeting UUID。只回會議開關、階段、各輪數量和席次狀態，任務與額度仍未知。未登入、等待核准、權限降低、撤銷或資料不可用時不顯示會議狀態。獨立 Office smoke 與未注入 reader 的 Account shell 沿用原有路徑。

## 合成 Google runtime fixture

`tests/portable-runtime/account-login-runtime.mjs` 可接到現有一次性 runtime。呼叫方須傳入隔離 PostgreSQL pool，先套用 room storage schema，且 Account schemas 尚未建立。fixture 套用既有 Account read、sign-in、OIDC schema，預先種入唯一合成 owner identity 與固定 room mapping，再透過既有會議服務建立並提交一則合成 proposal。測試前沒有 browser session。Google Test 控制由 Account server 提供，使用本機合成 provider。fixture 明確注入 owner reader。合成登入後，從 Account 的「前往辦公室」開啟 Office 可讀固定會議；Office 的「帳號與登出」回到 Account。登出後重新進入 Office，會議會回到未知。

用既有固定 PG17／Node22 runner、`--network none` 且無 port mapping 執行 `node --test tests/portable-runtime/account-login-runtime.test.mjs`。設定 `ROOM_PG_BIN` 指向 runner 內 PG17 binaries，可用 `ROOM_PG_CLIENT=pg` 或 runner 預設 driver；沒有 Python 時須透過 `OFFICE_PREVIEW_TEST_SCENE` 傳入既有 Office 場景的可信預渲染檔。另一個接線步驟才會將 fixture 加入容器 smoke entry，現有 `--account-shell` 維持原樣。

若後續要在家機瀏覽器看 Docker 預覽，須另建專用容器入口，僅在該容器內綁 `0.0.0.0`，由 Docker 明確發布到 host 的 `127.0.0.1` 新埠。先確認無外部或同 LAN 可達路徑，再用獨立 browser profile 驗證 exact Host／Origin、同源 CSRF 和原有 Secure／HttpOnly cookie。需要 HTTPS 時用受信的本機 TLS。此 fixture 未實作該發布模式。
