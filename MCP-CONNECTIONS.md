# Agent 連線設計（v0.2）

實際三席：**Dot (GPT)、Claude、Grok Bot**。不要用 Codex 或 Grok Build 的模型呼叫冒充現有 Agent。原始 API adapter 僅保留為明確標示的獨立模型測試選項。

## 已實作
- 本機會議室視覺化：以實際議題階段、已提交回覆、實際進行中的請求呈現，不製造假的信號。
- 連線中心：Dot 由目前對話操作本機討論室。Claude、Grok Bot 可按鈕開啟 Mac 原生 App 由本人登入；不讀取、儲存、轉送原生 App 憑證。
- 安全區分：可開啟 App、原生登入、OAuth/MCP 授權、成功提交回覆是不同狀態。

## 遠端測試連接與界線（2026-12-30）
Grok Bot 官方支援 remote Streamable HTTP MCP 與 OAuth 2.1 + PKCE，從 Bot 雲端呼叫，不能直接連入 Mac 的 127.0.0.1。
Claude Platform OAuth 支援 OIDC 登入與獨立的 linked billing；消費方案／原生 Claude 登入不等同第三方推理授權。可評估 Claude 的自訂連接器 MCP。
ChatGPT 開源應用的 Sign in with ChatGPT 可向符合資格方案取得推理許可，但不授權存取或呼叫已存在的 Dot 對話，故此房間不以通用 GPT 代替 Dot。

已建立獨立 Cloudflare 合成測試 HTTPS 端點，以標準 MCP OAuth 2.1 client 授權流程公開最小權限（讀取當前已核准議題封包、提交該 Agent 當前階段回覆）。不同 Agent 各自同意授權、不同 client/connection、各自可撤銷；安全保存 refresh token，HTTPS、PKCE、state、短期 token、資源校驗與稽核。不得把本機 UI 或資料庫直接公開；不用 browser cookies 或私有 token。未驗證成功的 Agent 標示未配對。

確認資料治理、使用者批准與最小合成測試後才可啟用，不能因開啟原生 App 宣稱成功串接。

官方文件：
- https://docs.grok.com/grok-bot/mcp
- https://platform.claude.com/docs/en/manage-claude/oauth-apps/overview
- https://code.claude.com/docs/en/legal-and-compliance
- https://developers.openai.com/siwc/token-sharing-open-source

## Claude CLI Bridge（已實作）
Leo 指定 Claude 使用官方 Claude Code CLI。連線中心以實際 `claude auth status` 判斷本人是否已登入，按鈕只啟動原生 `claude auth login --claudeai`，使用者自行完成登入。若確認使用者自己的 OAuth 訂閱登入，可逐次明確確認後以原版 CLI 非互動模式提交同輪封包；隔離工作目錄、停用工具及 MCP、排除 API key 環境變數，不取用或轉存 Claude 的 token。不在產品內重做 Claude.ai OAuth。未登入或回覆失敗不得合成或冒充；Grok Bot MCP 的實際席位授權仍須獨立完成；已有獨立的合成測試 HTTPS endpoint。

## 2026-12-30 更新：Claude Duet 為優先
Anthropic 已於 2026-12-10 宣布 Claude Duet 結束研究預覽，Pro/Max/Ultra/Team 在支援地區可使用，與 Claude 共用方案用量。Duet 是獨立的雲端主動式 Agent，且承接 Claude 帳號的 connectors；官方文件沒有證明此自訂 room connector 在 Leo 的帳號已可用。優先以 Dot / Claude Duet / Grok Bot 三席設計，Claude Code CLI 作為明確標示的備案。不可將 CLI 回覆標記為 Duet。Duet 和 Grok Bot 使用獨立的合成測試 HTTPS MCP 站點，須由各 Agent 各自授權，不能公開現有 localhost。
- https://claude.com/resources/articles/claude-duet
- https://support.claude.com/en/articles/17631495-get-started-with-claude-duet

## 已部署測試狀態的唯讀視圖
實際 Cloudflare 合成測試房間與本機 room store 分開。選擇上方 Cloudflare 測試視圖才讀取 owner 以 0600、ignored 本機 opt-in 檔案明確設定的固定 MCP origin 的人類 operator status/export，沒有任何遠端寫入、模型呼叫或席位批准。Cloudflare 模式使用單一唯讀 export 過濾後的快照同時呈現核准狀態、三輪提交數量與各席回覆和時間，移除 grant/session/user ID、audit、token 和憑證內容，不傳出原始 export。下方本機工作區在雲端模式隱藏及停用，切回恢復本機內容。人類可同輪審閱，MCP Agent 原有同輪隔離不變。原生 App/CLI 狀態僅描述本機接入能力，不能證明遠端連線。

### 雲端多議題（需另行啟用操作員寫入）
新雲端議題需明確 roomId，原三個合成測試席位的核准不會延伸。使用者已確認上傳建立草稿、開放申請、逐席核准是分開的步驟。用各席「複製接入指示」手動送給對應原生 Agent，Agent 自行 request_access 後操作員核准；不要宣稱已自動派發或在線。既有無 roomId MCP 客戶端固定指向 synthetic-v1。未另行啟用 owner-only 的寫入 opt-in 時，依本文件原先唯讀流程操作。
