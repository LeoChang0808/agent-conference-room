# AI 辦公室可移植部署架構

**方向已由 Leo 核准，具體技術與實作待 Dot、Leo 及三席審查。** 採 Docker-first／API-first，先抽離核心商業邏輯，建立可移植 API 和 PostgreSQL 資料層，再於 Mac mini 驗收 Compose 端到端。雲端部署依需求另行核准。Repo 基準為 `88fca44`。

現有 Cloudflare S2.5 Phase 1 暫停在隔離、預設關閉的本機驗證版本，尚未部署。現有 CLI 不具建立 Account D1 所需權限。本機 Account 程式碼與 Cloudflare native adapters 保留，既有安全測試轉為 ports 的共用驗收契約。維持現有 Cloudflare Test 與 9/9，不新增 Cloudflare Account D1／Worker、不取得新憑證、不改 Production。

## 現況

| 執行單元 | 職責與依賴 |
| --- | --- |
| 本機 Python Web／Operator | `app.py` 用 `ThreadingHTTPServer` 提供 UI 與本機路由，前端在根目錄。`cloud_status.py` 和 `cloud_operator.py` 從本機伺服器讀取雲端狀態及呼叫 operator 操作。這是一個執行程序，包含多個模組。 [app.py](../app.py) · [cloud_status.py](../cloud_status.py) · [cloud_operator.py](../cloud_operator.py) |
| Cloudflare Auth Worker | `auth.mjs` 處理 GitHub OAuth、agent 席位授權與 token 驗證，使用 Workers OAuth Provider 及 `OAUTH_KV`。 [Auth 入口](../cloudflare-room/src/auth.mjs) · [Auth 設定](../cloudflare-room/wrangler.auth.jsonc) |
| Cloudflare MCP Worker／Room DO | `mcp.mjs` 使用 Agents SDK 與 MCP SDK，透過 `AUTH_SERVER` service binding 驗證 grant。Room Durable Object 負責會議狀態及同實例交易，會議與人類筆記規則在 `core.mjs`、`human.mjs`。DO 是 MCP Worker 的狀態元件。 [MCP 入口](../cloudflare-room/src/mcp.mjs) · [MCP 設定](../cloudflare-room/wrangler.mcp.jsonc) · [會議規則](../cloudflare-room/src/core.mjs) · [人類筆記](../cloudflare-room/src/human.mjs) |
| 獨立 Account Worker／D1 | 開發中的人類帳號與唯讀工作區。Configured Test 範本預設關閉，Google 用 `jose` 驗證，持久化用 D1。Email OTP 與連結有本機合成驗證，configured Test 仍關閉這兩路徑。 [入口](../cloudflare-room/src/account-test-worker.mjs) · [開通門檻](../cloudflare-room/ACCOUNT-TEST.md) · [D1 migrations](../cloudflare-room/migrations/account/) |
| 合成任務、事件、額度 | 任務模型、DO 交易 adapter、合成授權和額度模型已有本機驗證。尚無正式任務、通知或額度服務。 [任務模型](../cloudflare-room/src/office-task-model.mjs) · [交易 adapter](../cloudflare-room/src/office-task-storage.mjs) · [額度模型](../cloudflare-room/src/office-quota-model.mjs) |

因此現有雲端入口為 Auth 和 MCP 兩個 Worker。Account 是下一個獨立入口，KV、D1、DO 都是資料與執行元件。依賴與現有 Wrangler、Node 測試入口見 [package.json](../cloudflare-room/package.json)。

## 目標部署

採模組化單體。前端容器提供頁面與同源路由，API 容器實作人類帳號、agent 授權、MCP、會議、任務、事件、額度和匯出；背景 worker 容器從同一版程式執行通知、outbox 重試與背景匯出。PostgreSQL 為權威資料來源。前端若能由 API 同源提供，首版可合併兩者；API 與背景 worker 可共用一個 OCI image、以不同 command 啟動。

```mermaid
flowchart LR
    P[私網瀏覽器] --> G[TLS 反向代理]
    U[iOS / Android] --> H[受控 HTTPS 人類 API Gateway]
    A[外部 MCP agent] --> M[專用 HTTPS MCP Gateway]
    G --> W[前端]
    W --> API[版本化 Account 與會議 API]
    H --> API
    M --> API
    API --> DB[(PostgreSQL)]
    BG[背景 worker] --> DB
    BG --> N[通知與匯出]
```

- **家中 Mac mini／地端**：macOS 透過 Linux VM runtime 執行 Linux 容器；Linux 主機則直接使用容器 runtime。Docker Compose 作為共用本機／地端編排。CI 建置 `linux/arm64` 和 `linux/amd64` OCI images，先驗證原生 arm64 上的 Node、Python、依賴、健康檢查及性能。資料庫可用私網 managed PostgreSQL 或本機持久 volume；本機 volume 需要異機備份與還原演練。驗收主機重開機後 VM runtime 自動啟動、容器重啟、磁碟滿與斷電後恢復。Mac mini 負責服務與資料，可呼叫已核准的外部模型服務，沒有本機模型推論部署要求。[Docker 多平台映像](https://docs.docker.com/build/building/multi-platform/)
- **AWS／其他雲端**：同一組 OCI images 可用 ECS/Fargate 加 RDS PostgreSQL，或用同等容器與資料庫服務。AWS 任務定義、網路、secret 與 managed DB 是部署適配層，Compose 僅作本機／地端編排與 CI。架構切換須驗證資料庫版本、可用區故障與 restore，這輪不建立 AWS 資源或估價。[AWS Fargate](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/AWS_Fargate.html)
- **網路**：管理 UI 與 DB 留在私網，DB 不對外監聽。Grok／Claude SaaS 必須能從各自 provider 連到專用 HTTPS MCP gateway；家用 VPN 只證明私網端可連。可選 Cloudflare Tunnel 或反向代理，公開路徑只涵蓋已核准的 MCP、必要 OAuth discovery／callback，並限制轉送來源、速率與請求大小。啟用公開入口、域名及 OAuth callback 需另行核准。家中 LAN 與外部 agent 的可達性、可用時間及故障恢復都是驗收條件。[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)

## API-first 與多客戶端

- 既有 Web UI 是第一個客戶端，iOS／Android 納入後續方向。原生與跨平台方案留待三席評審。共用版本化 REST/JSON 應用 API，以 OpenAPI 定義輸入、輸出、錯誤、分頁及授權。現有 cookie 路由保留為 Web 相容 adapter。Agent 仍走獨立 MCP transport 與 seat grant。
- Web 和 App 共用人類帳號、office membership、RBAC 與撤銷政策。Web 用 HttpOnly cookie 加 Origin／CSRF 驗證。App 用系統瀏覽器走 OAuth/OIDC authorization code + PKCE，驗證 state、nonce、回呼與 client audience。App 為 public client，無 operator secret 或 client secret，原身分供應商 token 留在伺服器。App 只安全保存自身短效 session 所需資料，refresh 憑證用 Keychain／Keystore，須輪替、防重放並支援裝置別撤銷。
- APNs／FCM 為可選背景通知 adapter。Push 只帶不透明事件識別或喚醒訊號，內容與授權狀態由 API 確認。Deep link 對應固定 App route，打開後重新檢查登入、資源與 office 權限。離線後、前景恢復或收到通知時以 delta／opaque cursor 重新同步。重複通知按事件去重，inbox ACK 走已授權 API，可重試且不能因 push 送達便自動 ACK。游標失效回到權威快照，避免跳過撤銷、刪除或未讀事件。
- API 演進以相容變更為主，各版訂明最低支援客戶端與棄用窗口。手機只用有效的 HTTPS，Test 與 Production 分離 API 網域、OAuth client／callback、session 和 push 憑證。私人 beta 優先採已核准的私網／受控存取；未來公開 gateway、App 發布和推播權限另行核准。此階段只凍結契約，不開發 App 或安裝 SDK。

## 核心、Ports 與 Adapters

| 邊界 | 可保留的契約與移植工作 |
| --- | --- |
| Humans、agents、MCP | 讓 office membership、人類角色、agent seat grant、operator 能力各自有型別與授權邊界。Google OIDC 的 `jose` 驗證器及 `iss + sub` 身分契約可重用；Workers OAuth Provider 綁定、Agents handler、KV/token 生命週期、service binding 與 Worker 路由，改由 OAuth issuer、grant store、MCP transport 及 HTTP adapters 實作。保留 MCP 工具名稱、錯誤和授權快照。 |
| Meeting、human notes、task、event | 抽出會議狀態機、內容規則、任務 transitions、冪等與事件合約。Room DO 的交易、routing 和持久狀態，以及 D1 SQL／binding，各自替換為 room transaction、account/session repository 等 ports 的 PostgreSQL 實作。`human.mjs` 的 storage 呼叫須過 adapter。 |
| Quota、notifications、exports | 額度先維持來源讀數與估計的現有區分。通知由 outbox 到可選 transport，目的地能力、重試和 ACK 測試可替換。匯出與附件經 authorization 與 object/file-store port，使用持久 volume 或相容物件儲存，只開白名單中繼資料與短效存取。 |
| Python UI／operator | 現有 HTML 與視覺可沿用；先以同源 API adapter 提供必要功能。Python 本機 HTTP server 與 operator 配置各自抽離，保留已授權的管理流程與相容路由，operator 憑證只在獨立管理邊界。 |

## 交易與遷移

- 所有 room-keyed writes 都帶 `environment + officeId + roomId`。PostgreSQL 交易先以該 room 的 anchor row lock 序列化，所有寫入入口遵守同一鎖順序。測試多 API replica 的競爭、重試與跨 room 並行。任務以 CAS 核對版本，以唯一鍵保存 `taskId + attempt + eventId` 及 scope／內容摘要。同交易提交事件、任務、各席 inbox、outbox 與冪等紀錄，拒收 audit 保持獨立順序。
- Session 和 grant 的有效性、撤銷及會員資格讀主庫；旋轉、撤銷與高風險寫入的授權檢查遵守明確交易邊界。Outbox 來源為 DB，worker 用 lease 或 `FOR UPDATE SKIP LOCKED` 領取，假設至少一次傳遞，接收端以事件識別去重，ACK 與進度須持久化。Redis 可選作快取或非權威限流輔助，停用或遺失不得擴大授權或破壞交易。
- PostgreSQL migrations 版本化，另有 schema 相容與回復測試。先用合成 snapshot 演練。如果未來核准真實遷移，授權 operator 先匯出版本化 manifest、每房筆數和雜湊、事件與 revision 範圍、引用完整性及附件清單。匯入隔離 DB 後再比對。資料轉移採明確停寫窗口或審核過的差異追趕；切換前保留原系統備份和寫入所有權。切換後已有新寫入時，先停寫、保留差異並核對再回復。
- 不直接搬 Cloudflare KV 中的 token、refresh token、session 或 agent grant。新 issuer／audience／redirect URI 各自註冊，重登、核准並驗證撤銷。避免將人類身分與 agent 權限綁為同一帳號。現有 Test 9/9 此階段不讀取、不重整、不回寫。任何後續接入須另行授權並由 operator 核對前後雜湊。
- Secret 依環境在 runtime 注入，家用端用受限 secret 檔或核准的 vault，雲端用同等 secret store。映像、版控、trace、匯出及瀏覽器不含 secret。TLS 由核准 gateway 終止，服務從靜態設定核對 issuer／origin；只信任已知代理的轉送資訊。健康檢查區分存活與 DB/migration readiness；追蹤 request ID、outbox 積壓與最近備份成功時間，避免記錄 token 或私人內容。

## 分段驗收

| 階段 | Go 條件 | No-Go |
| --- | --- | --- |
| 現在，已核准 Docker-first／API-first | Cloudflare Phase 1 暫停且未部署。保留 native adapters 與本機 Account 代碼，把合成安全測試整理為可共用的 port contract。 | 以先部署 Cloudflare Account 作前置，或需新 Cloudflare 資源、憑證、讀寫原 Test 9/9 或變更 Production。 |
| S3 前的契約凍結與 TDD | Dot／Leo 審核 domain ports、HTTP/MCP、事件 schema、授權 scope、外部通知與匯出格式。從 OpenAPI 與 port 並行寫契約測試。用相同資料驗證 Web cookie／CSRF 與 App PKCE stub 的 office 政策一致；覆蓋錯環境、跨 office deep link、refresh 重放／撤銷、重複通知、游標失效及離線 ACK 重試。相同 fixtures 驗證 Cloudflare 與 PostgreSQL 的錯誤、版本與交易行為。 | 新 storage 或 runtime 破壞舊 Web／App API 相容性、撤銷即時性或寫入原子性，或手機驗收須停用 TLS 驗證。 |
| Mac mini Compose E2E，v1.0.0 前 | CI 在全新 DB 起服務，執行 migrations、登入、會議、agent 操作、跨 office 拒絕、版本競爭、重送、outbox 重試／ACK、備份還原。Mac mini 驗證 arm64、LAN、已核准 SaaS ingress、重啟與恢復時間；驗證多客戶端合約，私人 beta 才可考慮。雲端演練排在此後，須另行核准。 | 任一資料核對、跨平台權限、負載、備份還原、可達性或安全回復演練失敗。真流量切換需另獲 Leo 核准。 |

主要風險是 Cloudflare 的授權／DO 語義移植後出現偏差、家用網路可用性不足、切換時雙邊寫入，以及把合成驗收當成真 SaaS 可達。本案暫不拆分每個業務模組為服務，也不部署環境、安裝 Mac mini 軟體、購買資源或搬遷既有資料。

## 架構反例審查與第一個切片（2026-12-31）

Grok Bot 主管依 Dot 提供的設計做低耗用文字審查，未讀此 ADR／最新程式碼、未進行實測；以下為 Dot 納入的設計門檻，並非已通過的測試。保留現有 Test 9/9，不啟用遠端新服務。

| 優先 | 不變式與驗收反例 |
| --- | --- |
| P0 | 外部只准精確核准的 MCP、OAuth discovery／授權路由；禁止以萬用 `/oauth/*` 或 `/.well-known/*` 直接轉送，管理 UI、內部 API、metrics、DB 與 Docker socket 均不公開。測偽造 Host/Origin、DNS rebinding、錯誤路徑與無權限。未核准的公網驗證不執行。 |
| P0 | MCP OAuth discovery、issuer、resource/audience、callback、PKCE 與 seat/room grant 保持分離。測錯 audience、錯 callback、跨 seat/room、撤銷後新請求拒絕；已進行連線/stream 的撤銷語義另設明確截止、取消與重新驗證行為，不以一次成功握手當持久授權。 |
| P0 | 同 room 交易內檢查 grant、版本、冪等與寫入 inbox/outbox，狀態與事件不可部分可見。測多實例並行 CAS、同鍵不同內容、故障回滾、重啟、outbox 送達後未標記即故障；接收端去重。 |
| P0 | 還原舊備份不得復活撤銷 grant/token 或重送先前已投遞訊息。保護不隨單次還原回退的安全 checkpoint、撤銷 tombstone、restore epoch 和事件 high-water；若無可信 checkpoint，還原後維持授權與投遞關閉，強制重授權並對帳，而非猜測。測 T0 備份、T1 撤銷＋投遞、再還原 T0 的反例。 |
| P1 | Web cookie 及 native bearer session 不互相替代，只有明確 adapter；App 用系統瀏覽器＋PKCE、secure storage、裝置撤銷。推播只是喚醒提示，測遺失、偽造、重複通知，離線同步 cursor 過期與 CAS／冪等重送。任何可造成越權的錯誤升級 P0。 |

第一個可獨立驗收切片：先凍結 room-scoped storage port 的 `transaction(work)` / record `get` / `put` 契約，將 v2 的 synthetic partition、鍵及 envelope 驗證抽至不依賴 Cloudflare/Node 特殊 runtime 的共用核心；以原有 Cloudflare DO fixture 與平台中立測試合約確認行為不變，保留舊 v1。下一片才做 PostgreSQL adapter 與 migrations、真獨立 PG 交易/重啟測試，確認 rollback/serialization/復原；之後才接 API／OAuth 或公開入口。純記憶體或 fake pool 測試不能代替真 PostgreSQL；合成 local workerd 不能代替真部署。

## 分工與交付規則

- Dot 主持每一階段的 Kickoff、派工、獨立驗收與整合；Claude Duet 主管安排功能實作，Codex 依需求做本機整合、測試與工具化，Grok Bot 主管做低耗用的架構／風險複審。主管自行調度下屬，不越級、不自行加購或擴權。
- 每個功能／切片在獨立工作區驗收，通過該階段合約再個別 commit 和 push；未驗收的功能不發布。設計方向與實際部署證據分開記錄。

## 三席需決策的問題

1. **Dot** 確認 S3 前必須凍結哪些 API、事件和權限快照，並定義 rollback 的寫入歸屬及 9/9 驗收責任。
2. **Claude Duet** 提出最小 Node／Python 移植邊界、跨 DO／PostgreSQL 的鎖與重送測試，以及 arm64、備份排程和可接受的資料復原時間。
3. **Grok Bot** 核對 Grok／Claude SaaS 的 MCP HTTPS、OAuth discovery／callback、網路來源、重連需求。若私網無法觸達，提出最少公開路徑與獨立撤銷方案。
4. **Leo 與 Dot** 核准 Mac mini 的管理範圍、是否使用 managed DB、備份目的地、服務可用時段與可接受停機，並決定是否授權公開網域或雲端資源。
