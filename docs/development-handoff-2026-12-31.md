# AI Office 開發交接（2026-12-31）

## 基準與環境

- 開發／Test 階段，未發布 1.0.0。Production 保持關閉，沒有部署 Worker、啟用真 Google 或真 Email、公開入口或加購資源。
- Docker 移植開發分支：`feature/docker-structure`，下午交接功能 commit `ba7755a77e0e21c8105a368a58c4558adb66d88f`；晚間最新功能 commit `540e991e5f074b5c1dc36f0a899ebbbdc819127a`。原 Cloudflare `main`／`develop` 維持 `7e38ee3a8e205aff8f548f21be7b1fca617d3239`；兩條路線獨立，沒有 force push 或合併。
- 家用 MacBook Air 為主要開發機；GitHub 保存已驗收的程式碼，不同步本機憑證、資料庫或未提交 worktree。公司機毋須維持本日開發。
- 本次是一次性、本機合成 PostgreSQL runtime（Docker Desktop 29.10.2）。原 Cloudflare Test 18765 與既有 development PG 不屬於此次暫停範圍。互動預覽 8787 已依要求關閉；本次測試容器已正常退出，未留下公開入口。

## 已驗收切片（各自提交）

| Commit | 說明 |
| --- | --- |
| `3f67d05` | 隔離 task/MCP/worker runtime |
| `be18199` | 合成通知生命週期與重送／恢復 |
| `20cc3d0`/`8b8ab85` | 額度來源與預覽、unknown／隔離規則 |
| `aa4c270`/`0c34a04`/`15ef1d6` | 逐席合成 MCP 憑證與 9/9 會議 smoke |
| `7916abb` | Account／Office 同源 shell，工作區及登出界線 |
| `4e53380` | 合成 owner 可讀授權的 Office snapshot |
| `90362c6` | 合成 Email OTP 連接 account sign-in |
| `d9f1f75` | Docker 合成 Account 與 Office 預覽；Google 合成登入、登出與 cookie 已用實際獨立 Chromium 驗收 |
| `042693e` | PostgreSQL 共用登入 admission port/store |
| `cb76aaf` | Google／Email 同交易 admission 接線（預設關閉） |
| `ba7755a` | 明確 opt-in 的合成 Email 登入、共享有效簽名瀏覽器值、cross-method 限流與一次性假信箱；整合 Docker smoke |

### 最終驗收（ba7755a）

- Node 412 pass、1 skip（PG 另用容器實測）；Workerd Account 25/25、Office 33/33；Docker copy graph 1/1。
- PostgreSQL 17.12：pg 8.23.1 driver 和 minimal driver 分別 133/133（共用 admission／交易、OIDC／Email／session、跨方法與假信箱 expiry）。
- 實際隔離 Docker final image：`sha256:84c95fb4c06f491c09a32a3bbe3debaa0620df1c9f0d1bc03fee877cb0164a9b`。default、mcp-credentials、notify、preview、account-shell、account-login、account-login＋email-login 七模式皆退出 0；Email pending 403、owner denial、logout 已實測。
- 先前 Google 合成瀏覽器驗收：獨立 Chromium 149.0.7827.55，登入取得 Secure/Lax cookie、owner workspace 與同源 Office、登出及 reload 拒絕。**下午交接時 B Email 的實際 browser UX 尚未驗收（晚間已補驗，見下節）**，因 8787 使用者預覽已依要求停止。HTTP/Docker smoke 不等於 browser UX 或真正供應商驗收。
- 只有固定 .invalid 合成地址，假信箱僅同一仍有效的簽名瀏覽器與 prior session、一次、60 秒，不寄真信。新 Email account 是 pending，不自動成為 owner。共用 admission 只使用單程序時鐘，不宣稱多主機 clock skew 保證。真正 PostgreSQL 持久部署、外部 Google/OIDC、Email 送達、跨機真帳號、真實三席連線及 Agent 喚醒尚未完成。

## 回到家繼續

```sh
git status --short --branch
git fetch origin
git switch feature/docker-structure
git pull --ff-only origin feature/docker-structure
```

若在另一台電腦且沒有本機分支，可在乾淨 checkout 用 `git switch --track origin/feature/docker-structure`。先檢查未提交變更，不覆寫其他 worktree。依 [Portable runtime README](../tests/portable-runtime/README.md) 使用目前已鎖定的映像與依賴，指定 network-none smoke。需要實際互動驗收時才啟動 loopback 8787，測完關閉；不將合成 mode 對外開放。

## 下一個工作階段

1. 用實際舊版已核准 Office UI 做 fidelity 基準。現有 Docker Office 是驗收 shell，不是最終 UI。Pin 已驗收舊 UI 的 commit 與可合法使用的精確角色素材，逐步移植原場景、背景、hover 頭頂圓角氣泡、眨眼／會議／工作／沙發、時鐘、季節／透視雲動態、Lite mode、EN/中切換及控制項位置。原 agent 討論內容不翻譯。
2. 真實瀏覽器桌面／手機、相同 viewport／語系，在測試固定時鐘及天氣做畫面比較；保留 Account 登入、工作區與授權範圍、登出和拒絕狀態。不得為了畫面一致復用舊 operator secret 讓瀏覽器越權。
3. 完成真實可攜 Account provider／部署邊界規劃，明確審查 Google OAuth、Email delivery、Account/workspace 隔離、跨機真資料與持久資料庫。未核准前僅保持合成、無對外網路；Production 1.0.0 不提前發布。
4. S3 跨席任務／實作／真通知與喚醒，S4 真額度快照及派工決策。不能把合成的通知、quota、會議 UI 或 avatar 狀態當成真 agent 即時證據。

## 分工與交付

Dot 統籌驗收；Claude Duet 承擔近期帳號與實作，Grok Bot 主席作選擇性檢視，Codex 額度耗盡後不重試／加購，待實際可用額度再調度。每項功能分開 commit/push，先測後合併，同一階段保留實際測試證據。既有 review worktree 與 Codex 額度中斷的未驗收候選留在本機，不視為可上版；不刪除、不提交未驗收候選或 private fixture。

## 12/31 晚間續開發（23:55，Asia/Taipei）

- `31c6c5228af5359e240c51b45f8a757e05c063da`：Email opt-in 合成登入的中英 intro／登出文案；實際 Docker + Chromium 驗證 off/on、假信箱 OTP、pending 隔離及登出；20/20 相關 Node 測試。真 Email 不寄送，真 Google 和帳號連結未啟用。
- `540e991e5f074b5c1dc36f0a899ebbbdc819127a`：恢復 d87eb0e 核准的原版場景與會議板、三角色、頭頂氣泡、動畫、當地時鐘／天氣、Lite 及 EN/中；Dot 原圖僅明確本機唯讀檔案掛載，原 Claude/Grok 向量圖保留。圖檔、憑證不得入 repo 或映像。合成工作區 owner reader 控制原圖及 snapshot，未授權不顯示真資料。
- 最終組合 tree `9d4d8608a4ca26a76ceaf2b17b1772b9a7719132`，Docker image `sha256:82e96e00abaef3b9451ab0efe4951273e8e72aee2519d637796b861c9f185f96`；422 Node pass（1 PG 另驗）、七模式 network-none smoke 退出 0。場景硬化樹的 PG17 pg／minimal 各 45/45，Workerd 本機 Account 6/6、Office 3 組 PASS；不等於正式部署。
- 18 組寬度／語系場景驗證（9 個 viewport × 2 語系），另外在最終組合映像以 1440/375 驗證 hover、Lite／語系重載、401／503／timeout 刷新回 unknown，登出 503 不誤報成功、正常登出拒絕資料。實際合成掛載測試 12 個 raw route／偽造 scope／CSRF 請求，symlink 及非白名單圖資另有單元測試；最終瀏覽器合成 canary 未出現在檢查的 HTML／JS／JSON／headers／storage／cookie，無外部請求。前次實際家機 Dot 原圖 owner／anonymous／pending／logout 驗收亦通過。
- Duet 交付、Grok 以證據進行獨立 review（未直接存取未推送候選，不是 Grok 親自執行測試），Dot 補驗其 P0/P1 清單。兩片已獨立 push，feature 遠端確認；原 main、develop 均保持 7e38ee3。測試容器及隔離 network 已退出；無預覽對外提供、無真 provider 或正式部署。
- 下一步：S3 共享任務溝通區先在既有合成、owner 授權讀區設計一個小切片；保留 loading／empty／unknown／denied／stale、主管自報與 Dot 驗收分離、行動及瀏覽器相容、文字資料不執行。真帳號 provider、永久資料／公開入口與實際 agent 通知喚醒均須另行驗收及核准；S4 剩餘額度來源未接通仍標示未知。Production 1.0.0 未發布。

## 01/01 00:30 S3 規劃檢查點（待核准，未實作）

- Duet 原 session 確認 540e991 及規格 §3、4、8，未改程式；原 Account owner 只有會議讀取權，snapshot 暫時回 task:null、quota:[]。§4.6 要求新讀取範圍另行核准，因此目前沒有執行中的實作或待合併 patch。
- 建議只在隔離 Docker Test，使用同一 owner 授權判斷、同一唯讀交易取得自己映射房間合成任務（最多 20 筆）與事件（最多 50 筆）。白名單欄位；不出內部 grantRef、憑證、原始 audit／inbox/ACK，不能借 operator grant 或以席位推定權限。資料一律純文字，主管自報與 Dot/operator 核對分離；中英、手機單欄，清楚 loading／empty／unknown／過期。
- 建議保留通用 401、畫面以無法確認（包含拒絕或讀取失敗）呈現，避免利用差異錯誤推知房間狀態；不額外呼叫會延長 session 的 workspace API。沿用既有 15 秒 snapshot 新鮮度，僅表示畫面資料過期，不判定任務逾時或 Agent 在線。
- 此提案等待 Leo 核准。正式身份、外部資料、寫入、通知、agent scope、Production、Cloudflare Worker 均不改動。核准後再由 Duet 以獨立 patch 實作、Dot 驗證拒絕所有未授權／跨房／撤銷及真 Docker browser，必要時請 Grok 作獨立 QA；通過才 commit/push。

## 01/01 01:13 S3 唯讀任務看板切片驗收與交接

- Leo 於 00:31 明確核准前節僅限隔離 Docker Test 的自己房間合成資料唯讀範圍；通用 401、15 秒畫面新鮮度（非任務逾期）維持。Duet 結束實作，Dot 獨立驗收並推送功能 commit `3ba4744775b2967540ddb9c8808509590a9b21a9`（tree `6ac41c1c45bf77d88a6370f2ad7747ef54902393`）。
- Duet 三份 patch 2f0b098、21bc138、9174afe 與 Dot 額外 PG 回歸合併成一個完整可驗收功能切片。已授權 owner 讀自己合成房的最多 20 任務、50 事件，白名單且移除 grantRef、未驗證依賴／supersedes 原始 ID 和 needs；只以已選本房任務解析參照，未知有明確中英標示。使用同一唯讀交易且不借用 operator grant。獨立標示主管自報與本次 Dot/operator 核對，前一 attempt 僅時間線，closed 中英顯示。讀取失敗 unknown，只有實際 15 秒畫面過期才 stale，所有詳情清空。synthetic account-login 測試例外開啟、其他模式預設不開。無寫入 API 或 live agent claim。
- 432 Node pass、1 PG 分開驗收；實際 PostgreSQL 17 pg/minimal 各 34/34，內含額外合成跨 office/room 同 taskId/seq、拒絕 production schema、巢狀欄位 canary、未解析參照、撤銷 membership/session、DB 讀取失敗、條件查詢與 no-store 拒絕、確定性排序/截斷，以及讀取不寫庫。Grok 只作證據審查，未直接執行候選程式；其 P0/P1 建議由 Dot 跑獨立測試驗收。
- 最終實際 Docker Test 映像 `sha256:23ff35f292070c12da559578d0102357f91d5d0b43865be84d75df42d528b19e`；七個 network-none smoke 全通過。真 Chromium 1440/375 × zh/en 的合成 owner 2 任務、10 事件、選取與細節、無橫向溢出；強制 401/503/timeout 顯示 loading→unknown；真 15 秒 elapsed expiry stale/清空、登出後瀏覽器 Back 不顯示舊資料。用截取合成 JSON 模擬歷史 attempt、closed 及未知參照呈現，並非實際線上任務。無頁面錯誤或外部請求。測試臨時容器/網路均已停止，沒有留用的 8787 預覽。
- 下一階段可依規格細分 S3 的真工作流程前置設計，逐一處理任務建立/分工、受控讀寫及 inbox/ACK、通知 transport 與可恢復性，真正外部 agent wake-up 待獨立授權與實測；Account 真 Google/Email、正式有狀態部署、真 quota 來源/S4、外部入口與手機端依然未完成。不可將目前的合成資料或動畫當成真實即時狀態。舊 Cloudflare main/develop 保持 7e38ee3；Production 仍關閉，未有 1.0.0 release。

## 01/01 02:11 S3 合成任務生命週期、雙主管與復原驗收

- `3ad5b4beb9986aefe858a13f144f539b5571d3f7`（Duet patch 3387544，tree 27c1c3e）：同一合成任務走分派、主管自報、operator 退回重做、第二 attempt、模擬通知送達失敗及恢復、Dot 核對、關閉、inbox ACK／重放；17 個拒絕案例只寫 audit。獨立記憶體 2/2、PG17 pg/minimal 各 3/3、Node 434 pass（1 PG 另驗）。
- `e105dd2af5bc32c840553b89eeaf11454276ab0d`（Duet patch cc39a4c，tree 915e7fb）：Claude/Grok 合成席各自實行完整任務，跨席操作拒絕、Dot 分別核對；撤銷持有 cursor 的主管後實際 PG crash restart、重建 gate/context，撤銷席讀取/ACK/重送皆拒絕，另一席從未 ACK 項目恢復，start/verification 不重複。獨立記憶體 4/4、PG17 pg/minimal 各 5/5（含父測試）、Node 436 pass（1 PG 另驗）。兩片皆是測試與文件，沒有改 runtime 或新授權。
- Grok 在公開已推 branch 作 read-only 靜態審查與契約提案，未執行測試、未修改程式。Duet 提交測試與獨立權限提案。Dot 已獨立驗收及分開 push；main/develop 原 Cloudflare 基線不變。8787 已依 Leo 指示關閉；無部署、真 Agent 或真通知，也未開 Production。

## 02:11 獨立合成席授權提案（歷史：02:34 已核准）

- 建議獨立 Test-only MCP 工具 `office_task_write/read`、`office_event_read`、`office_inbox_read/ack`，分別綁 `office.task:write/read`、`office.inbox:read/ack`；只有既有 task model 才能決定角色、房間、事件與 attempt，身份不可由 client 參數指定。Dot 可建立（內含分派）、核對、要求重做、關閉或取消別席工作；Grok/Claude 只讀寫自己的已分派任務及自己的 inbox/ACK。Owner 保持原唯讀權，operator 仅測試 fixture，不可經 MCP 建立／撤銷 grant。既有 meeting scopes/tools 不變且不能升級。無對外 HTTP 或 ingress。
- 合成憑證只在獨立暫時 PG，隨機 fake bearer 僅在測試 client 記憶體、DB 只存 digest；每席每房最多一張有效，期限建議最長 1h、換發不延長原 Grant；cursor 最長 15 分鐘，綁 grant/epoch/recipient/room/purpose，拒絕跨域及過期，從 last ACK 重讀而不跳過。撤銷必須在 operation 同一交易／鎖邊界有效；不得僅於 resolver 驗證後放行 stale credential。覆蓋雙 pool 撤銷與 commit race、重放、舊 scope、default-off 無 schema/tool、回應與 log 無 bearer/digest/grantRef/internal records；限流及 audit 容量於孤立合成測試明訂有界值。驗收不得將 fake credentials 稱為真實 agent 身份。
- 真實 provider、永久資料、外部 agent manual-pull、備份復原 quarantine（獨立可信 revocation/checkpoint、epoch、receipt reconciliation）、真通知及喚醒另行設計與驗證核准。先完成最小三席協作，再擴展 S4 dashboard/mobile；不提前 Production。待 Leo 核准上述合成席讀寫範圍才進入實作。


## 01/01 03:45 S3 合成三席獨立權限驗收

- Leo 02:34 核准僅隔離的合成 Test 三席權限（四 scopes、五 MCP tools，無實際 Agent 或真憑證）。Duet 主管分兩片實作，Grok 主席在 e318546 做靜態 QA，未執行測試；Dot 重現憑證原文／digest／grantRef 被任務內容回傳的缺陷，退回修正。
- A `b4f831f5cb3be17f79b296d83cea1fd700aca7ed`（修訂 8584e0c，tree `3d081034c59cffa98791de2068e90eaaeed8f330`）：預設關閉的持久合成逐席憑證、房間交易內的 credential／grant／scope／role／rate 限制；同房最多 64 張合成歷史憑證，任一席只有一張有效，最長 1h 且不得超過 grant 到期。測試拒絕 5 個額外原樣 canary（bearer、digest、grantRef、bearer body、uppercase digest），不存原始 bearer；PG17 pg/minimal 各 10/10，Node 444 pass、1 PG 另驗。編碼、切片或混淆的憑證不是完整 DLP 問題已解決，不可接真實憑證或敏感資料。
- B `c3d6835a21daeab2fa0ade56ec1bde340b3c0958`（Duet B'' 477cecf，原 tree 8c12bf2；Dot 僅另修測試 ID 前綴，最終 tree `b89af973ffc1e9cc2a4e4a4e31922c86d4fc241d`）：既有 loopback /mcp binding 顯式 opt-in，五個 task/inbox 工具與原三個會議工具／scope 隔離，禁止 client 選 room、seat 或 grant；保留既有 owner 唯讀。cursor 在同一交易內綁定 seat/grant/credential epoch、room、position、purpose、generation，<=15 分鐘，重讀不延長原期限；過期重讀保留未 ACK 項目，新 generation 與舊不同；舊 token 不復活。拒絕 accessor，先複製純資料。每席每 room 每目的每 inbox position 僅一個 slot（不是整庫清理機制）。沒有新增 HTTP 路徑、runtime 模式、通知或任何真實 Agent 權限。
- 驗收：鎖定 MCP SDK 2.6.0，Node 全套 446 pass、1 PG 另驗；實際 PG17 pg 8.23.1 及 minimal 各 13/13（兩個 test suite，含父測試）。Duet 自報 PG16 初次 MCP 測試偶發失敗；Dot 在 PG17 重現：隨機 bearer body 可能以 - 或 _ 開頭，SDK 先拒絕不合法 taskId，測試誤期待 domain error。測試修正 alphanumeric 前綴使資料進入正確安全 gate；產品拒絕並無越權。修正後兩種 PG17 driver 各追加 10 次 MCP PG 完整測試（每次 2/2），全通過。沒有將 PG16 原因宣稱已實際在 PG16 驗證。
- Docker 本機新映像 `sha256:8612a8cf5f963bf398430d0021538078793f9fcc21b7281d627e6d4e6d218a0b`：標準無網路 build 的 npm ci 未完成，停止該次 build；在一次性追蹤原始碼副本中僅替換 Dockerfile 的依賴安裝 stage 為原已驗收鎖定映像（SDK client/server 2.6.0、pg 8.23.1、zod 4.6.7），其餘 pinned PG base、copy graph 及預覽 target 照原 Dockerfile 建置，不改 repo Dockerfile／依賴鎖。Network-none default、mcp-credentials、notify、preview、account-shell、account-login、email-login 七模式各退出 0、runtime_stopped。這是既有模式回歸；B 工具尚未接線 runtime mode，實際 B 工具由隔離記憶體／PG17 官方 SDK loopback 測試。沒有啟動 8787 互動預覽，沒有真外部通知、真 Agent 或正式部署。
- A/B 分開 commit/push，main/develop 保持 7e38ee3。下一步優先規劃受控的 runtime 測試接線與最小私有 manual pull，以獨立可信的 restore/quarantine/revocation checkpoint、隔離 credentials、真 identity/authorization、接入能力和 user 批准為前提；先完成可用的三席交接，再做實際喚醒通知（hint-only 送達與 wake 分開驗證）、S4 真額度 dashboard、mobile。現在只證明合成三席 task/inbox 及隔離；未連上真 Grok/Duet/Dot，也不能稱為正式可用。Production 1.0.0 仍關閉，後續另行核准。

## 2027-01-01 10:25 Taipei — S3 isolated synthetic runtime accepted

- Recovered original Duet C/D downloads after network reconnection. SHA-256 C `39493b567cd57dad42bd38aa0011a856ad8cece1473a1ba484362a7453c90365`; D `202f5dc8cd4fde48408b1b8831aa6cc0f6194442169bac0c2d5a4f851541b219`. Applied separately on `3568ada`; trees `ebd567085f246e35cb9968d17511040d42cdca23`, `8980e2541e8fc6c2df1f7abaed1a89cf7e440985` matched Duet. No code modifications required.
- Separate commits `e7e2da4ebcb125dcf71ef989c51fca3db21245f4` (smoke module + test), `447fcdbe7d0a68e8355b7e82bb6a4247aae6fd25` (opt-in runtime/copy graph/test/docs), fast-forwarded and pushed to `feature/docker-structure` only. Main/develop remain at `7e38ee3a8e205aff8f548f21be7b1fca617d3239`.
- Actual PG17.12 container with locked MCP client/server 2.6.0, pg 8.23.1, zod 4.6.7: each driver pg/minimal 6/6 tests, including same-cluster immediate stop/start, two leads lifecycle, invalid mode before DB, cross-seat, resume, revocation, credential boundary and other-room isolation. Full existing Node suite 446 pass, 1 PG gate skipped (covered separately). Exact source-only tree, previously verified dependency image reused in build-only temporary Dockerfile, not a fresh dependency install. Preview image `ai-office-s3c-final:local` SHA `a0bf85432f720ee797a82f48b1789bdb44b923e6109b201008674d0863299e68`. Seven existing modes and new isolated `--synthetic --smoke --office-task-mcp` passed, new mode three additional repetitions passed, four partial/mixed/duplicate mode checks rejected with exact exit 1 before DB; no surviving candidate containers. No host port, no network, no real agent access or deploy. This is not backup restore, external notification, or real wake/resume evidence. Failure during setup and SIGTERM timing was not independently exercised in this checkpoint.
- MVP next step: a minimal real-seat Test-only harmless artifact handoff, subject to explicit authorization and fail-closed security review. Real authenticated identities separate from synthetic fixture grants, precise least scope, expiry, revocation and replay-safe durable receipt; quarantine on restore, external checkpoint/fresh grant required. Prefer private/manual pull first; no public ingress or real business data, no paid spend beyond explicit authorization. Record manual retrieval, delivery hint, and actual Dot resume/acceptance separately. Do not claim a 2xx hint is wake-up. Use one small harmless artifact for Duet and independent Grok QA; verify actual receipt and acceptance without Leo relaying files. Quota: verify current actual workspace/model/surface, included weekly usage vs prepaid credit, cap/auto-top-up separately before assigning; routine first-party review preferred, never infer live credit from purchase receipts. Production and 8787 remain off until explicit acceptance.

## 2027-01-01 10:32 Taipei — actual three-seat manual Test handoff

- Leo approved one harmless Test task with existing Duet and Grok accounts, no new access, public endpoint, extra paid usage or Production. Task `AO-REAL-20270101-01`: fictional 3-row inventory CSV. Duet supervisor delivered actual CSV in the desktop app at 10:31 (minute precision), completed; no tools/delegation self-reported, exact charge basis unknown. Dot manually retrieved it and sent only the fictional artifact and criteria to the existing Grok Bot supervisor at 10:31:59; Grok returned completed/PASS at 10:32:06, independently calculated 36, 28, 10 credits and totals 24 units/74 credits, blank total unit credits. Grok self-reported no tools/delegation/external calls, model/charge basis unknown; desktop account meter before dispatch 78% used (rounded), not a billing receipt.
- Dot independently parsed and checked 5/5 criteria and wrote/read back the ignored local Test evidence record for the same task ID; CSV canonical SHA-256 `14cd3a2c616391eb32b5099f8c76801f3774d5220108b4fa5e71ea21ea8fbcd4`. No user relay or agent re-dispatch. Actual app-to-Dot pull accepted; not a direct AI Office MCP session, not durable domain task/inbox commit, not automatic notification or wake/resume, not deploy or real provider authorization. No real business data. No synthetic actor presented as authenticated external seat. Next: design minimal explicit Test operator-mediated task/receipt route with provenance (manual vs verified provider), replay-safe receipt identity and valid state transitions, and narrow real-seat/wake authorization separately. Production unchanged.

## 2027-01-01 11:02 Taipei — observed handoff Test receipts accepted

- Duet delivered original 432d282 and follow-up c7e9c3d; SHA-256 `cc8e7649f4a1720089ff497134cd78ad102091e3c2278f45cd40467b2f12317e` and `63f001f4d9d75abac585eb7216900b7ac691a3fe7420eb7fed7cce6a6549f69e`; exact applied trees `0f8b42fd83ebb1181cef8078d5f5964a5c1fe38b` and `0be3ace64bc2ae4de3d99f532d327fc3e7289443`. Separate accepted commits 0e191c6 and `e4970951f9ded6c08ca31f9d2657a1c758c9c775` pushed only to feature/docker-structure; main/develop frozen 7e38ee3.
- Default-off isolated Test service records an observer-attributed manual handoff with explicit unauthenticated provider provenance, scope-bound receipt ID and hash, idempotent replay, independent acceptance event (no task-state transition or outbox). Host only; owner board remains read-only. Length boundary independently identified and fixed: max receipt length is maxIdLength minus 4. Existing ordinary-event ID collision is documented and tested as recoverable via new receipt; reserve namespace for new writes before real use. No live import endpoint or authenticated provider identity.
- Actual Node 457 pass / 1 separately gated; actual PostgreSQL 17.12 pg and minimal drivers each 10/10, including dual-pool collision, restart and exact-length tests. Cached locked dependency image stage reused (not fresh npm ci), disposable source-only build; image `ai-office-observed-final:local` SHA `0bbe804616329292bdada0335e1e69ca504653011ffd16ae1d57b7024a57ddd5`, all eight isolated network-none smoke modes exit 0. No external service, host port, live data or deployment. Not actual wake.
- Grok supervisor independent design checklist AO-WAKE-QA-01 at 10:56 (direct, no tools/delegation, exact model/charge unknown): native outbound completion unknown; app notice and HTTP ACK are not real wake. Require previously idle Dot new turn causally triggered by a durable event, without scheduled poll, one verified acceptance; disconnect/commit before transport, transport ACK before Dot pull, PG restart, replay and revoked/rotated credentials denied. Duet independently proposes post-commit event-driven process hint with fallback and separate authenticated report retrieval/start. Actual host wake/real authorization remain unresolved; don't treat a synthetic read or connected stream as waking Dot. Production remains off, no 8787 preview or old port changes.

## 2027-01-01 11:32 Taipei — reserved receipt namespace and synthetic event kick accepted

- Independent A and B worktrees from `0ef411a`. A original patch SHA-256 `24648ff18105e1f421678da521e171c0e0e117dc2c841bc62431b0bf6e5a1334`, original applied tree `7967d05450ca8c8d6c910b71a1c0555741d68911`; accepted commit `4dd274e2fe7cc0cd7adb945d5936adbc35c8cd3c`. New ordinary events cannot squat rcpt-/acc-rcpt- when the flag is on; historical exact replay and flag-off behavior remain, legacy ID collision is recoverable without overwrite. Actual Node 458 pass/1 gated, PG17 both drivers 11/11.
- B original patch SHA-256 `387ba274da9724eaa1ca557b3b71ac7872d00fae2c7134dd2a286c68b477e9a2`, original tree `36ee06bd6b212e10491d3342fcbf3340e4b72aa3`; no shared modified files with A. Combined tree `bb5379ebf603c3cc1a0b634c9864b1346633e26f`. Accepted commit `5707054b0273974db524301502cfbea136e26254`, separate push; main/develop frozen 7e38ee3. Default-off local postcommit kick/coalescing/backoff/recovery and read-only hint probe; no writes from hint ACK, simulated receiver uses its own fixture grant to record work. Delivery IDs are synthetic, not production opaque secret references. Real transport must use an opaque reference and bound/cancellable adapter; no claim a same-process simulation is real host wake.
- Actual combined Node 467 pass/1 separately gated; real PostgreSQL 17.12 pg/minimal both 36/36 for new kick, legacy worker, and observed handoff integration tests. Combined preview image `ai-office-kick-final:local` SHA `af4e1282b23218a1b1d3f0f529370fa1ef8de280c11f0f1fe5b646bd769446e5`; cached locked dependency stage, not fresh npm ci; all eight network-none Docker smoke modes exit 0. No service exposure, live grant, real provider, actual wake, or deployment.
- Official provider requirements: [Grok Bot MCP](https://docs.grok.com/grok-bot/mcp) supports remote Streamable HTTP and tool calls but not MCP subscriptions; stdio executes on Bot cloud, not Mac. [Claude remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) requires reachable HTTPS/443 from Anthropic's cloud or supported tunnel; local Desktop configuration is not equivalent to cloud Duet. [ChatGPT event-triggered tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt) document supported connected-app events (Gmail, Slack, GitHub PR), not an arbitrary Office webhook. Need separately authorized narrow Test gateway and per-seat credential isolation, no credential in chat or source. True wake must show a new idle Dot turn caused by the event with polls excluded; missed-event recovery and replay only one business effect. Production remains OFF.

## 2027-01-01 12:42 Taipei — isolated Test authority and disabled MCP gateway accepted

- Duet coordinated two nonoverlapping worktrees from b418702. P2 gateway/topology accepted in `51bf530` and pending-race fix `5d5f84ded21711387a3a0b6310a67c5bb1bf7f50`. P1 authority accepted in `f8f2291` and no-rewind/intent binding fix `9c52a307994980ae20cc602b82a2283ae0b31dc2`. Independent validation found pending inspect vs kill switch, concurrent unknown-auth budget bypass, and committed revoke with lost acknowledgement plus older DB restore resurrecting an old fixture credential; all repaired and tested. Never rewind pending checkpoint on generation mismatch: quarantine and reset/reissue. Exact mutation intent ID is required for reconciliation. These are fictional Test fixtures, not real provider grants.
- Combined accepted tree `fc8be01ac020b91b60a3a844a5bdfafad03f8bc0`: Node 497 pass / 1 separately gated, P1 memory 11/11, P2 gateway/topology 23/23, actual PostgreSQL 17.12 pg and minimal each 25/25 for authority and credential regressions; Docker Compose static validation passed. Cached locked dependency image stage reused; new source-only preview image `ai-office-p1p2-final:local` SHA `6f2ea4f5e745077daf90c8d9d9be40d244bf68557235357f06dcd206777b2fae`, eight old isolated synthetic smoke modes exit 0. New gateway and operator modules were tested separately, not wired into this runtime image. No live service or tunnel started.
- Gateway/authority remain disabled and separately tested. Next: local-only authenticated core-to-gateway adapter and isolated runnable fixture topology, prove direct three-seat protocol and recovery without real grants or published ports; only after acceptance request scoped real-seat connectivity, credentials and provider configuration. Gateway timeout is unknown outcome, not rollback; actual adapter must bound outstanding calls and use exact event replay. GET/SSE/provider compatibility unresolved. Strictly no real account/OAuth, public gateway or deployment without explicit approval.
- One approved self-addressed synthetic wake experiment produced a Gmail event-driven turn before the scheduled email's observed later delivery; not proof of delivered-message causal wake. Watch stopped; no ongoing email bridge. Keep polling until durable real Office task event causes a new idle Dot turn and exactly one acceptance, then prove reconnect/replay; premature/unmatched signals never advance a task. Production remains OFF; main/develop unchanged 7e38ee3, all accepted commits pushed only feature/docker-structure.

## 2027-01-01 13:22 Taipei — authenticated internal adapter and real Docker fixture topology

- A original `100831c` tree `638ae040a47425cf54939ff113cf6038431100f9`, B original `d27e273` tree `0c8af8cadaf08bf8c7f1d63acd19fca978f9c833`; independently applied and verified, disjoint. Accepted A `b738f8e`, B `1842e84`; integration `4135dee8ad2a7c8a3ec952cdf3ffe1c3c753a540` adds three module COPY/allowlist entries and fixes encoded file-URL paths on working directories with spaces. Combined tree `8c5c731a2c8f716595a4594d6108d39cf6bf9830`.
- Actual home validation: Node 505 pass / 1 gated; targeted gateway/core/roles/topology 20/20; real PG17.12 pg/minimal each 10/10 (B uses repository minimal client internally). Cached locked dependency stage reused, source-only actual topology image `sha256:b64fde5ba4c4e89ad00b5a0981a3a9d58a2b63c05a7fef7dcbdae7c651758fde`. Unique Compose project: four real containers, all three internal-only networks; verified startup/readiness, gateway boundary, three fixture seats through actual HTTP gateway/core/PG, separate roles, replay/cross-seat rejection and stop switch. Harness and all roles exit 0; the unique disposable test project containers, networks, tmpfs handoff volumes removed. No host-published ports or real data/token/agent.
- This is the first actual multi-container **fixture** integration, not persistent operational Test deployment or real provider connection. A is single-instance, HMAC request authentication, bounded outstanding core work, unknown outcome not automatic retry; nonce memory, no mTLS/key rotation, must be hardened before real provider ingress. Internal network alone not sufficient for real data confidentiality. B remains ephemeral fixture. Next: persistent local-only Test runtime, independently durable checkpoint and owner/task board with explicit default-off external path; actual gateway/provider credentials, OAuth and wake need their own scoped authorization. No preview ports changed, Production OFF. Main/develop frozen, three separate commits pushed to feature/docker-structure.
