# Tri-Agent Room｜三方 AI 討論室 v0.1

本機工作台，不是三家模型本身，也不會假裝有三位 Agent 回覆。GPT、Claude、Grok 的真實回覆來自使用者手動貼回或明確授權的官方 API 呼叫。

## Mac 啟動

解壓縮 ZIP，開啟終端機，進入資料夾（可把資料夾拖進終端機）。

```sh
cd /path/to/tri-agent-room
python3 --version
python3 app.py
```

使用 Python 3.10+（無第三方套件）。瀏覽器開啟 http://127.0.0.1:8765 。停止服務按 Ctrl+C。若連接埠被占用，改用 `python3 app.py --port 8766`。

## 先用現有訂閱（手動模式，不需要 API key）

1. 建立議題及去識別化共用材料，點選三位 Agent 的「產生 Prompt」。
2. 各自到 GPT、Claude、Grok 的官方聊天視窗，貼上該封包，等待真實回覆，再貼回對應欄位。保留模型名稱（如知道）。初始提案用獨立新對話；不要先把其他模型答案送進去。
3. 三份提案提交後，自動進入交叉審查。新封包包含三份提案；三份審查完成後進入修訂，封包含全部過去階段的回覆。
4. 三份修訂完成後，人類填寫決議與保留異議（不得假裝共識），核准／延後／不採納。可下載完整 Markdown 或 JSON。每案最多九份正式提交、不可覆寫，若需重開請建立新案並引用前案 ID。
5. 手動模式仍須由人確認公司政策與資料授權；不會自動登入、控制網站、掃描本機或操作 Jira、Notion、Git。

## 可選官方 API 接入（逐次明確操作）

非必要。ChatGPT/Codex、Claude/Claude Code、Grok 訂閱與 API 計費/額度並不等同，部分方案可能有 API credits，須核對對應 Console 權限與可用額度；本框架不使用帳號 cookie、登入 token、CLI 或未公開端點。模型 ID 必須由本人從對應 Console 選擇，而非猜測最新模型。

在新終端機工作階段，使用安全的金鑰管理方式將指定金鑰注入對應環境變數，不要把金鑰寫進 shell 歷史、README、JSON、Git 或對話。配置：

| Agent | 金鑰變數 | 模型 ID 變數 | 官方端點 |
|---|---|---|---|
| GPT | OPENAI_API_KEY | OPENAI_MODEL | https://api.openai.com/v1/responses |
| Claude | ANTHROPIC_API_KEY | ANTHROPIC_MODEL | https://api.anthropic.com/v1/messages |
| Grok | XAI_API_KEY | XAI_MODEL | https://api.x.ai/v1/responses |

啟動服務後，先產生並閱讀 Prompt，再點對應 Agent 的「官方 API 呼叫」確認本次外傳與可能計費。每次按鈕只呼叫一家、一次，不自動重試、不自動迴圈、上限 1800 輸出 tokens（Claude max_tokens）。失敗或回應未完整不記錄為已提交；逾時可能已計費，先查 Console，不盲目重送。API 回覆有內容長度上限；手動回覆同樣限制 24,000 字元，封包最大 120,000 字元。未設定環境變數即拒絕 API 模式。這不是硬性金額上限，請另設供應商預算、限額與警示。API 不預設保留（Responses store=false，實際資料政策仍須依各家條款及組織設定確認）。

## 狀態與資料

本機資料預設 data/rooms.json，啟動時載入，提交後原子更新。可使用 --data 路徑。單機單使用者，不是多人的公網伺服器；只監聽 127.0.0.1、檢查 Host/Origin 和本機隨機 session token。無外部 JS 或資產，資料不會因頁面開啟自動外傳。服務應只在受信任帳號中執行，資料未加密，請使用受管裝置磁碟加密並妥善管制資料與匯出。模型回覆視為不受信任資料，不執行其中指令、工具或程式碼。第一階段 prompt 不包含其他模型回答（使用者仍可查看已提交答案）。

架構：HTML/JS 瀏覽器 → Python HTTP server → bounded 三階段狀態機 → JSON store/匯出；手動交換／可選 API adapter。各 Agent 的階段相同，共用上下文固定、不混合並行對話；審查封包只包含已完成階段，避免先到的審查影響後到。最終由人類決策。未提供多人帳密、跨裝置同步、企業 SSO、背景呼叫、全自動合議或模型工具；v0.2 新增 Claude CLI 備案；跨供應商 API 實際權限及相容性尚未 live 驗證。

## 驗證

```sh
python3 -m unittest -v
```

測試包括本機 HTTP 真實入口（建立、九份提交、決策及匯出）、盲提案、越階與重複拒絕、持久化、缺金鑰及三家 adapter 假回應。無付費 API 呼叫，不需要登入或讀取任何實際金鑰。測試內容是合成資料，非真實 agent 討論結果。

## 虛擬會議室與 Agent 連線中心（v0.2）
上方等角視覺化場景根據實際議題階段、提交和模型請求狀態更新。三席是原本的 Dot（GPT）、Claude、Grok Bot；不以一般開發者 API 冒充這些 Agent。Claude 官方 CLI 可本人登入後逐次授權呼叫；Grok Bot 的 MCP OAuth 2.1 遠端整合仍需部署核准的 HTTPS 服務。詳見 `MCP-CONNECTIONS.md`。本機 OAuth 登入按鈕不會收集憑證；既有 Dot 本機橋接與手動匯入不需另一個 GPT OAuth 登入。
