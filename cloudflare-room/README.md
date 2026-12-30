# Tri-Agent Room v0.2 | Cloudflare MCP 測試 prototype

**尚未部署，也沒有真實 Dot / Claude Duet / Grok Bot 已連線。** 這是一個可放在原本本機工作台旁邊的獨立遠端共同議題服務，先驗證身份、授權、討論與撤銷。沒有同步原 v0.1 本機資料、文件、公司系統或模型 API。兩支 Cloudflare Workers、官方 Workers OAuth Provider 1.5.0、Agents 0.38.1 與 MCP Server SDK 2.6.0，SQLite Durable Object。

## 架構與操作

- Auth Worker：官方 OAuth authorization server、metadata、DCR（也支援 CIMD）、PKCE、token endpoint；以 GitHub OAuth 確認單一 owner 數字 GitHub ID。每客戶端每次授權顯示名稱、domain（DCR 名稱不可信）、callback host、scope，owner 選 dot / claude / grok 之一並明確同意。官方 library 負責一次性瀏覽器綁定 consent / upstream state。GitHub access token 不存到 props、不回傳、不做任何 GitHub write。
- Resource Worker：官方 OAuthResourceServer 驗證 token、audience、scope 及 MCP Streamable HTTP。/mcp 唯一模型入口。request_access、get_packet 需 room:read；submit 需 room:submit；沒有批准、匯出、關閉、公司資料存取或任何模型工具執行能力。
- SQLite DO：唯一合成議題 synthetic-v1，預設未開啟；owner 用獨立 operator route 開啟及逐 session approval。以 server-issued grantId + seat + userId + approvedAt 鎖定，不接受 Agent 自行指定席位。同席只能有一 approved session。OAuth token 15 分鐘，session 硬性 12 小時；撤銷或關閉在每次 DO 工具呼叫即拒絕，即使 token 尚未過期。
- 階段 proposal / review / revision，各 3 份。只回傳之前完整階段；同輪答案（包含本席）不出現在 packet，本席只知道自己是否已提交。DO storage transaction 避免競態重複；九份後 awaiting_human。人類在 local 工作台審查 export、決策後 close，模型不能宣告共識或決策。
- Operator route /operator：獨立、不在 MCP 提供，須至少 32 字元高熵 OPERATOR_SECRET（請用隨機產生）。POST JSON，拒絕帶 Origin 的瀏覽器請求。status 只有 metadata，export 返回全部回覆 / audit，均須此 secret。Audit 成功操作，不記 token；未授權拒絕不寫 audit。無匿名議題資料。

OAuth 用戶是人類 owner，不是對 GPT/Claude/Grok 品牌認證。席位由 owner 在 consent 頁選定，再於 operator step 核准 grant ID。重新登入產生新 grant，不能自動取代舊 grant。檢查實際 callback domain，不要只依 client 宣稱名稱。各 Agent request_access 回報 grant ID 和 seat，收到實際已知 Agent 回報後，owner 比對、核准。沒有模型轉發或 provider 自動排程，caller 自行發起 MCP tool。

## 本機驗證：不需帳號或正式憑證

Node.js 22+（本次 Node 24.24.0），npm。在解壓資料夾執行：

    npm ci
    npm test
    WRANGLER_SEND_METRICS=false CI=1 npm run check
    npm run test:integration

check 只 dry-run bundle，絕不 deploy，在 /tmp/tri-auth-check 和 /tmp/tri-mcp-check 建 bundle。core 4 項測試；兩個 Workerd/Miniflare 真實本機 runtime 測試：
- Resource Worker 真實 OAuthResourceServer / initialize / initialized / tools/list / tools/call、metadata、無 token 401、wrong-audience 401、read-only scope、不核准不能讀、SQLite DO 併發重複拒絕，9份合成回覆、close 後拒絕。模擬 auth service validation。
- Auth Worker 真實 OAuthAuthorizationServer + DCR + consent + S256 PKCE code exchange，GitHub 上游及 owner 用 mock。真實由本機 library 簽出的 OAuth token 經 service binding 驗證後進 Resource Worker，operator 批准、讀取、提交、撤銷後拒絕；authorization-code replay 拒絕。未實際 GitHub 登入、未部署。
- 不代表真實三客戶端 OAuth 互通、Cloudflare 帳號資源、GitHub app、本機 Dot bridge 或正式網路已確認。

## 正式測試部署前提（不要直接部署預設 config）

範例 example.invalid、空 owner ID、全零 KV namespace 均是 placeholder。Leo/既有管理員另行核准以下設定：
1. Cloudflare 測試帳號及可能費用、Worker 名稱/網域、KV namespace、DO migration 已核准。以正式 HTTPS 網域指定 Auth 的 ISSUER，兩份 config 的 MCP_SERVER_URL（完整唯一 /mcp URL），Resource AUTH_SERVER_URL、AUTH_SERVER service 名稱；兩環境一致。不使用真實公司 project。
2. 建立 GitHub OAuth App（read:user；callback URL = ISSUER + /callback）；owner 用 GitHub 官方 /user 數字 ID 驗證，不使用名稱。設定 OWNER_GITHUB_ID，以正式 secret store 配置 GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET；不要把 credential 放在聊天、文件、source 或 Git。OPERATOR_SECRET 同樣透過 secret store 設定，至少 32 字元高熵，與 OAuth secret 無關。不要給模型。
3. 正式部署前核對 Cloudflare OAuth Provider / SDK 版本及安全更新，禁止 mock binding。兩 Worker dry-run 只證明打包；先部署 Auth，再部署 Resource，完全授權後才執行。
4. 客戶端以實際 HTTPS MCP URL 登入，從 401 protected metadata 索引至 Auth metadata/authorize/token。官方 UI 確認 callback domain/身份與 seat。Dot 本機 bridge、Claude Duet（或 CLI fallback）、Grok Bot 連線及權限仍分別待確認；本 prototype 不操作客戶端。若 client 不支援 DCR / CIMD / token scopes / Streamable HTTP / OAuth，停止並查正式文件，禁止關閉 OAuth 或使用 browser cookies。
5. client 先 request_access，取得 session/seat/pending；Leo 比對已知 session ID，批准才可 get_packet。核准 session 和 OAuth consent 是不同層級。DO 撤銷即拒絕功能，OAuth server token/grant 仍由官方 library 管理。停測 close 並依管理政策撤銷 GitHub OAuth app access、移除 Worker/KV/DO 資料（均尚未執行）。

## Operator CLI

已核准部署後，使用 local terminal安全 credential manager 注入環境變數 TRI_OPERATOR_SECRET。不要把秘密貼進 terminal history。BASE 為 Resource Worker HTTPS origin，不包含 /mcp。Python 3 標準函式庫：

    python3 room_operator_cli.py https://your-test-resource.example open
    python3 room_operator_cli.py https://your-test-resource.example status
    python3 room_operator_cli.py https://your-test-resource.example approve ACTUAL-SESSION-ID
    python3 room_operator_cli.py https://your-test-resource.example revoke ACTUAL-SESSION-ID
    python3 room_operator_cli.py https://your-test-resource.example export > synthetic-results.json
    python3 room_operator_cli.py https://your-test-resource.example close

Operator secret 不出現在命令參數，僅送至明確指定 HTTPS host、禁止跳轉。export 含 session grant IDs、user ID、回覆和 audit，仍須管制。不要放進公開文件。

## 限制與官方資料

無品牌證明、無 agent 轉發、無公司資料、無多人 RBAC、無本機 JSON 自動上傳、無 production 保留期限或成本保證。服務只允許固定合成議題，但不能偵測所有 Agent 自行貼進回覆的敏感字串；請只用乾淨測試 workspace、不得提交客戶資料、源碼、機密或金鑰。安全稽核、Cloudflare 實際公開部署、真實瀏覽器 OAuth 和客戶端相容性未完成。官方資料（查閱 2026-12-30）：
- https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/
- https://developers.cloudflare.com/agents/model-context-protocol/guides/securing-mcp-server/
- https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/

## 多議題安全模型（v0.3 MCP 資源 Worker）

- 保留既有 `state` key (`synthetic-v1`) 和 `Room` DO class。新增 `room-index-v2` 與 `room:<UUID>` storage key，建立在同一 SQLite transaction 中完成；每個房間的 rounds/grants/audit 分離。無 migration 或清資料步驟；不得更換 DO namespace / binding 或 migration tag。至多 24 個新測試房間。
- Operator `list_rooms` 僅摘要；`create_room` 接受 title（180 chars）、context（8,000 chars）、tasks（dot/claude/grok 各 1,200 chars）、`synthetic:true,confirm:true`。新房間未開放。`open` 另需 roomId 及 `confirm:true`；`approve` 另需 roomId、正確 pending grantId 及 `confirm:true`。`revoke` 僅本房間。Operator 獨立 secret，拒絕 Origin；原 CLI 預設仍指 legacy。
- MCP `request_access`、`get_packet` 的 optional roomId 未填永遠是 synthetic-v1，其他房間必須明確指明。`submit` 必須指定 roomId 與當前 phase。OAuth authenticated grant 不等於房間核准；同一 OAuth session 可以逐房間申請，但不能自動讀取別房間。各席只能看到本席 task；同輪盲審不變。
- 驗證／部署：`npm test && npm run check && npm run test:integration`（全為本地／dry-run）。在正式變更核准後才使用原本已授權的 ignored `wrangler.mcp.local.jsonc` 部署 Resource Worker；不需要 Auth Worker 重部署、DO migration、登出或重簽 existing token。部署前後可由 operator read export 確認舊房間九份完整回覆及相同 phase（不要公開 export）。先驗證目錄，才啟用本機獨立 0600 `.env.cloud-operator.local`。部署及新實際任務皆未自動執行。

## Cloudflare 人類專屬筆記（single operator）

- 只有原 operator secret 可呼叫 `human_get`、`human_write`、`human_migrate`。房間必須完成九份回覆；現有 AI `state` / `room:<UUID>` 不變。獨立 storage key `human:owner-v1:<roomId>`；owner namespace 是部署固定值，請求不得自帶 ownerId。MCP 不提供任何人類筆記讀寫、批准或匯出工具，原 export 也不包含人類筆記。
- `human_write` 需 `roomId,kind,text,opId,expectedRevision,confirm:true,synthetic:true`；kind 為 synthesis/question/decision（意見，非批准）。CAS revision 防衝突，opId hash 防重複；前一版綜合摘要保留於同一有界筆記 key。原議題不自動結案。至多 100 筆留言、120 次寫入、80KB 筆記資料。
- `human_migrate` 需同一完成房間的精確 record（synthesis、notes）、expectedRevision 及兩個明確確認。相同內容可冪等重試，衝突不覆寫，不複製本機一般議題。呼叫方核對每筆結果後仍保留本機備份。未確認寫入持續留在本機待確認佇列。
- 不需新 namespace、DO class 或 migration tag；部署同一 MCP Resource Worker，Auth Worker 無變更。正式操作前後核對既有 AI export byte-for-byte 與 9/9。現階段無多使用者登入：未來用可信驗證帳戶 subject 與每房間 ACL，獨立 owner/member namespace，再做明確 legacy owner mapping、核對遷移與權限回收；不可由 HTTP 任意指定 owner ID。

## Test / Production 獨立部署範本（尚未部署 Production）

- Test 既有名稱 `tri-room-auth`, `tri-room-mcp`、已建立的 DO binding/namespace、OAuth KV 和 9/9 不可重建。原 `wrangler.*.jsonc` 明確標記 `ENVIRONMENT=test`；未標記舊設定視為 Test，以保留既有授權。正式範本 `wrangler.auth.production.jsonc`, `wrangler.mcp.production.jsonc` 使用**不同 Worker 名稱** `tri-room-prod-auth`, `tri-room-prod-mcp`，Production MCP service binding 指向正式 Auth；因此同名 DO class 也是另一個 namespace。正式 KV ID 以 `11111111111111111111111111111111` 為無效待更換佔位值，不能部署。
- 待本人明確核准部署後：在本人 Cloudflare 帳戶建立全新的正式 OAuth KV namespace（不可使用 Test ID），另註冊 GitHub OAuth App（正式 callback `https://tri-room-prod-auth.<account>.workers.dev/callback`，不同 client ID/secret），新建高熵且與 Test 不同的 operator secret。使用 ignored `wrangler.auth.production.local.jsonc`, `wrangler.mcp.production.local.jsonc` 及正式 canonical hosts，正確設定 OWNER_GITHUB_ID 與 ENVIRONMENT；不可複製或外傳 Test secret。正式 Auth Worker secret binding 使用 `PROD_GITHUB_CLIENT_ID` / `PROD_GITHUB_CLIENT_SECRET`，正式 MCP 使用 `PROD_OPERATOR_SECRET`。沒有 Test binding fallback。
- 核對 `npm run check` 與 `npm run test:integration`（兩組 Miniflare fixture 隔離、四份範本 dry-run）；另外 `python3 profiles.py`（從 repo 根目錄）本機驗證新 KV、Worker/服務 binding、auth issuer/resource 與 profile、不同 Test 目的地。**正式建置前需人工檢查 Cloudflare 已存在的 namespace、GitHub client 及 Worker，避免重建同名資源**；不得採用佔位值。
- 正式部署步驟（未執行）：以本人授權指定帳戶部署新的 Auth Worker，設定其獨立 secret 與 KV；再部署新的 MCP Worker（首次 `v1` SQLite DO migration 僅建立正式 namespace，不能改 Test migration/binding），設定獨立 secret。部署命令在已核准、確認目的地後才使用 `wrangler deploy --config wrangler.auth.production.local.jsonc` 與 `wrangler deploy --config wrangler.mcp.production.local.jsonc`。不改原 Test。先以無 bearer `/environment` 核對兩端 metadata，再驗證 OAuth discovery/PKCE、錯誤 audience 及 Test credential 拒絕、正式空房間狀態與授權流程。未有實際正式外部憑證，未驗證 Production 真實帳戶/原生客戶端。
- Production Worker API 要求 `X-Tri-Room-Environment: production`（operator）和 `environment:production`（OAuth principal），Test 未標記舊 principal 只在 Test 接受。正式 worker 成功 operator 回應須有 `environment:production`。不暴露秘密／token 的 `/environment` 只提供環境及公開 issuer/resource 驗證資訊。禁止把 Test 資料或舊 grant 移轉；人類筆記與房間各在新 DO namespace，不共用舊資料。
- 仍限制 synthetic-only，沒有新 OAuth scopes、真實公司資料、外部公開存取或自動派發。正式 go-live 需另明確核准資料治理、帳戶 ACL、備援及實際 client 授權。

參考： [Wrangler environments](https://developers.cloudflare.com/workers/wrangler/environments/)、[Durable Objects environments](https://developers.cloudflare.com/durable-objects/reference/environments/)、[KV environments](https://developers.cloudflare.com/kv/reference/environments/)。
