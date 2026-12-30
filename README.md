# AI 辦公室 / AI Office

AI 辦公室保留原本的三方審議（Dot × Claude Duet × Grok Bot），作為其中的「會議室」。「任務區」目前只是標示「尚未啟用」的佔位區：沒有任務資料，也不讀取、派發或執行工作。既有 Worker、MCP 連線、OAuth 授權頁、本機儲存鍵及 Keychain 名稱沿用 Tri-Agent Room 識別，不需重新連線或搬移資料。

以獨立提案、交叉審查、修訂與人類決策為流程，讓三個實際 Agent 協作。分開兩種模式：Mac 本機工作台支援手動匯入、明確標示的開發者 API 模型測試與 Claude CLI 備案（均不是原生 Agent 連線證明）；另有獨立 Cloudflare 合成測試 MCP，需各席實際 OAuth 授權與操作員核准後使用。遠端測試已確認三原生/橋接 Agent 可取得議題並實際提交，進度須以 live status 為準，未宣稱完成整個討論週期。席位核准不代表即時在線或正在工作。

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
2. 各自到 Dot、Claude Duet、Grok Bot 的既有對話，貼上該封包，等待真實回覆，再貼回對應欄位。保留模型名稱（如知道）。初始提案用獨立新對話；不要先把其他模型答案送進去。
3. 三份提案提交後，自動進入交叉審查。新封包包含三份提案；三份審查完成後進入修訂，封包含全部過去階段的回覆。
4. 三份修訂完成後，人類填寫決議與保留異議（不得假裝共識），核准／延後／不採納。可下載完整 Markdown 或 JSON。每案最多九份正式提交、不可覆寫，若需重開請建立新案並引用前案 ID。
5. 手動模式仍須由人確認公司政策與資料授權；不會自動登入、控制網站、掃描本機或操作 Jira、Notion、Git。

## 可選官方 API 接入（逐次明確操作）

非必要。ChatGPT/Codex、Claude/Claude Code、Grok 訂閱與 API 計費/額度並不等同，部分方案可能有 API credits，須核對對應 Console 權限與可用額度；此開發者 API 模式不使用帳號 cookie、原生登入 token、CLI 或未公開端點；Claude Code CLI 備案另行標示。模型 ID 必須由本人從對應 Console 選擇，而非猜測最新模型。

在新終端機工作階段，使用安全的金鑰管理方式將指定金鑰注入對應環境變數，不要把金鑰寫進 shell 歷史、README、JSON、Git 或對話。配置：

| Agent | 金鑰變數 | 模型 ID 變數 | 官方端點 |
|---|---|---|---|
| GPT | OPENAI_API_KEY | OPENAI_MODEL | https://api.openai.com/v1/responses |
| Claude | ANTHROPIC_API_KEY | ANTHROPIC_MODEL | https://api.anthropic.com/v1/messages |
| Grok | XAI_API_KEY | XAI_MODEL | https://api.x.ai/v1/responses |

啟動服務後，先產生並閱讀 Prompt，再點對應 Agent 的「官方 API 呼叫」確認本次外傳與可能計費。每次按鈕只呼叫一家、一次，不自動重試、不自動迴圈、上限 1800 輸出 tokens（Claude max_tokens）。失敗或回應未完整不記錄為已提交；逾時可能已計費，先查 Console，不盲目重送。API 回覆有內容長度上限；手動回覆同樣限制 24,000 字元，封包最大 120,000 字元。未設定環境變數即拒絕 API 模式。這不是硬性金額上限，請另設供應商預算、限額與警示。API 不預設保留（Responses store=false，實際資料政策仍須依各家條款及組織設定確認）。

## 狀態與資料

本機資料預設 data/rooms.json，啟動時載入，提交後原子更新。可使用 --data 路徑。單機單使用者，不是多人的公網伺服器；只監聽 127.0.0.1、檢查 Host/Origin 和本機隨機 session token。無外部 JS 或遠端圖案請求，資料不會因頁面開啟自動外傳。服務應只在受信任帳號中執行，資料未加密，請使用受管裝置磁碟加密並妥善管制資料與匯出。模型回覆視為不受信任資料，不執行其中指令、工具或程式碼。第一階段 prompt 不包含其他模型回答（使用者仍可查看已提交答案）。

架構：HTML/JS 瀏覽器 → Python HTTP server → bounded 三階段狀態機 → JSON store/匯出；手動交換／可選 API adapter。各 Agent 的階段相同，共用上下文固定、不混合並行對話；審查封包只包含已完成階段，避免先到的審查影響後到。最終由人類決策。未提供多人帳密、跨裝置同步、企業 SSO、背景呼叫、全自動合議或模型工具；v0.2 新增 Claude CLI 備案；跨供應商 API 實際權限及相容性尚未 live 驗證。

## 驗證

```sh
python3 -m unittest -v
```

測試包括本機 HTTP 真實入口（建立、九份提交、決策及匯出）、盲提案、越階與重複拒絕、持久化、缺金鑰及三家 adapter 假回應。無付費 API 呼叫，不需要登入或讀取任何實際金鑰。測試內容是合成資料，非真實 agent 討論結果。

## 會議室與 Agent 連線中心（v0.2）
上方等角視覺化場景根據實際議題階段、提交和模型請求狀態更新。三席是原本的 Dot（GPT）、Claude Duet、Grok Bot；不以一般開發者 API 冒充這些 Agent。Claude 官方 CLI 可本人登入後逐次授權呼叫；已部署獨立的 Cloudflare 合成測試 MCP；客戶端席位授權與本機議題彼此分開。詳見 `MCP-CONNECTIONS.md`。本機 OAuth 登入按鈕不會收集憑證；既有 Dot 本機橋接與手動匯入不需另一個 GPT OAuth 登入。

## Cloudflare 合成測試唯讀視圖

上方切換「雲端（Cloudflare）」後，才會呼叫固定測試 origin 的人類 operator 唯讀 export；同一快照產生會議室進度及下方每輪的每席已收到回覆、時間與待提交狀態。30 秒更新一次（頁面可見時），也可手動讀取。雲端模式隱藏並停用本機編輯器、手動/API 按鈕；切回本機恢復同一議題選取與未送出輸入。本機議題工作區始終獨立，不向遠端傳送。

測試機需要兩個已忽略版控的本機檔案，皆僅 owner、0600：cloudflare-room/.env.cloud-status.local 明確設定 enabled=true 與 mcp_url（完整 canonical HTTPS，形如 https://room.example.workers.dev/mcp，須為本人已核准的目標），以及既有 cloudflare-room/.env.operator.local。缺少任一、權限不當、非 HTTPS、非 workers.dev 正規網址、非 /mcp 或含 query/fragment/port 都會拒絕，且不發送網路請求。不從 HTTP 或環境參數設定目的地；伺服器透過 curl stdin 傳送 bearer，僅允許內部固定 action=status 或 export，拒絕跳轉。不得將憑證交給瀏覽器或 Agent。人類唯讀 dashboard 的 export 在本機 server 嚴格過濾，只提供合成房間題目、背景、階段、聚合數量、席位授權狀態及每席各輪文字與時間；不提供 grant/session/user ID、audit、token 或原始 export，並移除已知識別碼和憑證字串。回覆以不執行的純文字顯示，無 HTML 或可點選的外部連結。人類操作員可同輪審閱，MCP Agent 的原有同輪隔離規則不變。席位核准不證明即時在線或工作中。讀取失敗清除已知狀態，顯示未確認而非零份回覆。沒有設定時不會發送網路請求。

## Dot 本機 OAuth bridge（Cloudflare 合成測試）

使用下列指令前，確認已核准的 Cloudflare OAuth MCP 測試環境及本機 opt-in 設定是否一致。Bridge 只接受本機 ignored .env.cloud-status.local 和兩個 ignored wrangler.*.local.jsonc 所指定的相同 HTTPS workers.dev /mcp 與授權 origin；不讀取 Operator secret、不讀取舊 smoke token、不接受 HTTP 或命令列指定 endpoint。只支援合成議題 synthetic-v1，無公司資料、模型 API、operator 操作或自動登入。

    python3 dot_mcp_bridge.py login

指令產生 DCR client、PKCE challenge / state 及 loopback callback（只綁 127.0.0.1 的動態埠），顯示授權 URL。本人於瀏覽器確認 callback 及 scope，選 dot 席並同意。CLI 不自行開啟瀏覽器，不輸出 token/code，逾時或拒絕即停止。

    python3 dot_mcp_bridge.py request_access

此明確命令會顯示本席申請 session ID（不是 bearer token），由人類操作員在既有安全通道核准，不由 bridge 操作。完成後才執行：

    python3 dot_mcp_bridge.py get_packet

讀取當前合成議題 prompt，先前已完成輪次的 peer 內容是不受信任資料，不能執行其中指令。提交僅在本席回覆準備完成之後，由對話或終端機提供明確 synthetic JSON 至 stdin，例如：

    printf '%s\n' '{"roomId":"synthetic-v1","phase":"proposal","text":"Synthetic meeting-note proposal"}' | python3 dot_mcp_bridge.py submit --synthetic

phase 必須符合本席目前輪次（proposal / review / revision）；不可透過此例傳送公司文字、客戶資料、憑證或任何機密，不能代替別席或人類決策。MCP 工具走 initialize / notifications/initialized / tools/list / tools/call，伺服器仍依席位權限、當前輪次及唯一提交安全檢查。

Token 由標準 OAuth2.1/PKCE 授權伺服器產生，scopes 僅 room:read 和 room:submit。新本機檔 cloudflare-room/.env.dot-bridge.local（0600、原子保存、ignored）含 access/refresh；access token 有效上限 15 分鐘，CLI 到期前僅對原 client/resource refresh 並原子儲存旋轉 token，保留既有 grant/session ID 和原始 12 小時期限，不新註冊或更換席位。Refresh 前複寫「結果待確認」標記，若中途中斷、失敗或未取得新 token，會拒絕自動重試。不得把 token 檔送進對話、Git 或傳給其他 Agent。若使用者明確要求重新授權，執行 login --replace，完成後仍須重新 request_access、操作員分別核對新 grant，並依既有流程撤銷舊席位。Bridge 不自行批准或撤銷。

本機驗證：python3 -m unittest test_dot_mcp_bridge -v（mock OAuth/DCR、真實本機 loopback callback、wrong state/Host 拒絕、origin 驗證、refresh rotation/ambiguous 拒絕、憑證不出 argv/stdout 等）；未執行真實使用者登入或遠端 tool。

## 深色等角辦公室與可選本機原生頭像

上方原創程式化辦公室包括暖木地板、全景藍色窗景、三個工作站、會議桌、咖啡區與休憩區。場景中三席與 Agent 連線中心可使用本人有權使用的原生 PNG；public repo 不包含私人圖案或參考圖。若希望在自己 Mac 使用原圖，將本人持有且授權的 PNG 置於忽略版控的本機目錄（檔名固定）：

    data/design-avatars/dot.png     # 本人的 Dot 圖案
    data/design-avatars/duet.png    # 舊版相容保留；目前 Claude Duet 使用透明核心 SVG
    data/design-avatars/grok.png    # 舊版相容保留；目前 Grok 直接使用圓形 SVG

每檔 PNG 限 2 MiB，資料夾須屬於目前本機帳號且不可被其他帳號寫入。服務只在 localhost 提供三個固定、同源頭像路由，不對外公開 data 目錄；未提供 PNG 時以程式化可辨識圖樣代替，無外部下載。Claude Duet 以透明底的橘色圓形及黑色雙迴圈 SVG 呈現，避免原始 App 圖示殘留白邊，原圖不修改；Grok Bot 以無徽章的黑色圓形與兩枚白色斜眼呈現，不再使用舊版 App 圖示裁切。場景示意席位不等於活躍狀態；Cloudflare 即時聚合資料與本機紀錄仍分開。

角色動畫與目前選擇的本機／雲端議題階段聯動：獨立提案及修訂時各自回工作站；交叉審查時三席以無手腳的原生角色造型沿走道錯開滑行至會議桌；等待人類決策、已結案及未能取得狀態時保持原地休息。重複讀取同一階段不重播移動，系統減少動態效果設定會直接定位並關閉動畫。角色以本體輕微浮動、眨眼和會議訊息泡泡呈現動態，保留原有圖案，不附加人形身體或四肢。這只是審議階段的視覺表現，不代表模型正在思考或遠端在線。

動畫回歸：`node --test test_office_motion.js`。

## 最終總結、Markdown／PDF 與後續對話

下方「最終總結」會依上方本機／Cloudflare 選擇切換。三輪尚未收到全部九份回覆時明確標示未完成；完整後列出三席最後修訂的原文、時間及摘錄。此處不假造 Agent 共識或人類批准；可編輯的綜合摘要是人工補充，正式結案決策仍由本機原有決策流程記錄。

- 下載／複製 Markdown：輸出議題、上下文、人工摘要、三席完整修訂原文、正式決策及本機留言。未受信任的內容在下載檔中以文字程式碼區塊封裝。
- 列印／另存 PDF：開啟系統列印視窗，選「另存為 PDF」。A4 專用版面只包含報告，不含工作台或操作按鈕；不需額外 PDF 服務、網路或金鑰。
- 使用者追問／決策意見：資料於 `data/rooms.summaries.json`（或自訂 `--data` 同目錄、同檔名 stem 的 `.summaries.json`）保存，檔案權限 0600，與原議題、各來源和完成的合成雲端快照隔離。草稿未儲存前只有目前瀏覽器視窗記憶體存一份，切換議題不串資料。
- 「以此追問建立下一輪本機議題」只建立新的本機提案議題，附上前一輪修訂摘要與人類追問。原議題不變，不會自動送給任何 Agent；之後依原有手動封包或逐次確認流程操作。Cloudflare 仍是人類唯讀；只有經核對的完整九份回覆可建立該雲端議題的本機筆記。

測試：`python3 -m unittest test_summary -v`，涵蓋來源隔離、快照合法性、原文匯出、權限、持久化與建立本機追問議題。

## 雲端多議題與逐席任務（獨立合成測試）

雲端模式的「雲端議題與任務」可選歷史議題。新議題使用 UUID，原 `synthetic-v1` 和已完成 9/9、摘要鍵均不變。原先本文件的唯讀說明適用於未啟用新寫入功能的狀態。

1. 填寫合成議題、共用上下文及 Dot／Claude／Grok 各自任務（選填），確認表單內容傳到本人 Cloudflare 帳戶。不得填公司、客戶、個資或憑證。建立時為未開放草稿。
2. 從目錄明確選擇新議題，另外確認「開放席位申請」。複製各席接入指示給對應原生 Agent；這不是自動派發。
3. 各 Agent 使用 MCP `request_access({roomId})`，操作者確認是已知客戶端後，逐席按「核准此席本議題」。核准後 Agent 使用同一 `roomId` 呼叫 `get_packet`、`submit`，只能讀本席任務與已完成前輪。舊房間授權不會自動延伸。可逐議題撤銷。

既有 OAuth scope 維持不變；未指定 roomId 的 MCP 請求固定 legacy，不會依瀏覽器選擇切換。新房間的 approval handle 是本機臨時別名，瀏覽器不會收到原始 grant ID 或操作員 secret。雲端摘要仍為人類本機紀錄。

**啟用條件**：已部署多議題版本的同一 MCP Worker（DO class／migration tag `v1` 不變，Auth Worker 不需重部署）；維持原唯讀 opt-in。取得明確操作者許可後，額外建立 ignored、owner-only、0600 的 `cloudflare-room/.env.cloud-operator.local`，內容與原唯讀 opt-in 的 canonical origin 完全相同。例如 `{"enabled":true,"mcp_url":"https://room.example.workers.dev/mcp"}`（只是示例，不可使用）。未設定或不相符時，UI 保持唯讀；不可透過瀏覽器設定端點或 secret。刪除這個額外 opt-in 即停用本機新增/核准，不刪除雲端記錄。

Dot 使用：`python3 dot_mcp_bridge.py request_access --room <room-id>`，人類核准後 `python3 dot_mcp_bridge.py get_packet --room <room-id>`；提交時 stdin JSON 的 roomId 必須與 `submit --synthetic --room <room-id>` 一致。其他 Agent 直接使用原 MCP 工具的明確 roomId，若客戶端快取了舊工具 schema，需重新讀取工具清單或重新連接 MCP。

## 雲端主工作區與人類筆記（目前版本）

主介面預設雲端，舊本機議題切換及編輯器不再出現在日常操作流程。原 `data/rooms.json`、舊本機筆記與 API 保留為非破壞備份；不會刪除、上傳或自動遷移本機議題。以上本文件中的舊本機操作教程僅供歷史備援。

- 完成九份回覆後，綜合摘要、使用者追問及決策意見經逐次確認儲存在 Cloudflare 人類專屬筆記，而非 AI 回覆 state；Markdown/PDF 以已核對雲端筆記修訂版為準。決策意見不是正式核准或結案。筆記不會自動提供給 Agents。
- 既有本機「雲端議題筆記」只會以選定已完成雲端議題的同一 scope 顯示遷移預覽。確認上傳後逐筆比對結果並保留本機原件；不同雲端綜合摘要或同 ID 異內容不覆寫。既有本機議題、其他雲端房間與其他私人檔案不在遷移範圍。
- 每次上傳有 revision 與 operation ID；沖突拒絕，失敗/斷線保留本機 0600 待確認作業。重新讀取後才可確認重試，不會重複建立同一筆。雲端讀取失敗明示僅本機備份（非雲端已存），不得宣稱同步。
- 追問按鈕預填「下一輪雲端草稿」表單，附上已核對的選定追問、人工摘要及三席修訂摘錄。這是本機預覽，沒有上傳。檢閱/編輯後勾選合成資料並確認建立才會將這些選定材料上傳至新房間；新房間仍需另外開放與逐席核准，沒有自動派發。
- 現有部署仍是單一操作員；同一安全設定之操作員可跨裝置讀回，不表示已有多使用者登入或帳號隔離。所有傳輸限合成測試資料，不得放入公司、客戶、個人資料或憑證。

### 日後 user account 規劃（尚未實作）

1. 使用經 OAuth/OIDC 伺服器驗證的穩定 `issuer + subject` 作為帳戶主鍵，不能由 UI 或 MCP 工具自行宣告 owner/user ID。人類登入與 Agent 席位授權分開。
2. 以帳戶／團隊 namespace 儲存議題、筆記及成員關聯，伺服器端以 room owner/member ACL（owner、human editor、viewer、Agent seat）逐次驗證讀寫。人工筆記仍預設只對授權人類角色可見；Agent 只收核准材料及依輪次允許的 packet。
3. 屆時須由操作者明確確認 legacy owner namespace 對應哪個已驗證帳戶，逐房間移轉、核對後才切換；保留原資料、查核紀錄及可回復方案。不以公開帳號名稱或 caller-provided owner 字串轉移、不默認所有既有席位具人類權限。

## 介面語系 i18n

全域導覽右側 EN／中 切換整個工作介面，預設繁體中文。語系只儲存在本機瀏覽器，不變更雲端議題或授權；介面、按鈕、提示、狀態及 Markdown/PDF 報告標籤隨語系更新。既有 Agent 提交原文、議題／上下文／任務與人工筆記一律保持原語言。新追問預覽僅其前言/欄位標籤隨語系，原內容不翻譯。

語系資源集中於 `locales/messages.json`，兩個 catalog `zh-TW`、`en` 使用相同的具語意 key。HTML 用 `data-i18n`、`data-i18n-placeholder`、`data-i18n-title`、`data-i18n-aria-label` 等固定 hook；JS `t(key,{...})` 取動態文案，Python `i18n.tr(locale,key,**args)` 產生同一份 catalog 的 Markdown 標籤。不要把使用者或 Agent 文字傳給翻譯函式；它們應直接以 textContent/純文字匯出。新增語系時建立等價 key 與相同插值變數、調整 `locale` 按鈕與日期格式後執行 `python3 -m unittest test_i18n -v`。瀏覽器不使用外部翻譯服務。

### 角色休息區

已核對未開放草稿、等待人類決策或已結案時，三席會沿走道各自移動到沙發座位休息；開始提案／修訂再回各工作站，交叉審查移往會議桌。未能確認遠端狀態時停在最後位置，不假定空閒；首次讀入已完成議題直接定位休息區，避免工作站閃現。動作是階段示意，非實際在線或思考狀態，系統減少動態效果設定可直接定位。重複讀取同階段不重播動畫。

## Test / Production 環境隔離

既有服務與資料維持 Test（預設）；Production 是另一個獨立、尚未部署的 profile，並非把 Test 的 badge 改名。

| 邊界 | Test（既有，預設） | Production（需另行核准及建置） |
| --- | --- | --- |
| Workers | `tri-room-auth` / `tri-room-mcp` | `tri-room-prod-auth` / `tri-room-prod-mcp` |
| DO / KV | 既有 Room namespace 與 OAuth KV | 獨立 Worker namespace、獨立新 OAuth KV，不複製資料 |
| OAuth | 既有 issuer、audience、GitHub client、token；舊未標記授權只屬 Test | 獨立 HTTPS issuer/audience、GitHub OAuth client 及 callback；`production` claim 必須驗證 |
| Secret bindings | 既有 `OPERATOR_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | `PROD_OPERATOR_SECRET`, `PROD_GITHUB_CLIENT_ID`, `PROD_GITHUB_CLIENT_SECRET`（不 fallback） |
| 本機服務 / 資料 | `python3 app.py` → 8765，`data/rooms.json` | `python3 app.py --profile production` → 8766，`data/production/rooms.json` |
| Dot bridge | `python3 dot_mcp_bridge.py ...` | `python3 dot_mcp_bridge.py --profile production ...`（獨立登入） |
| UI | `CLOUDFLARE · 測試` / `CLOUDFLARE · TEST` | 只有在明確核對 Production 後顯示 `CLOUDFLARE`；未建置／失敗需顯示正式未確認 |

Production 本機設定全部 owner-only、0600、ignored：`wrangler.auth.production.local.jsonc`、`wrangler.mcp.production.local.jsonc`（由正式範本另行建立，不複製 Test 設定）；`.env.cloud-status.production.local`、`.env.cloud-operator.production.local` 各自為 JSON `{"enabled":true,"environment":"production","auth_url":"https://tri-room-prod-auth.example.workers.dev","mcp_url":"https://tri-room-prod-mcp.example.workers.dev/mcp"}`（示例）；macOS 可用 Keychain 儲存正式 operator secret，service 為 `com.tri-agent-room.production.operator`，account 為正式 `/mcp` URL。啟用 Keychain 時請移除舊的 `.env.operator.production.local`；既有 profile 仍可讀取 owner-only 的 0600 檔案。Dot 保存於 `.env.dot-bridge.production.local`。本機資料與 summary backup 自動按 `data/production` 另外保存，不允許 Production 採用 Test 檔/port。

可使用 `python3 profiles.py` 離線檢查正式設定，`--check-local-secrets` 另外核對寫入 opt-in 與獨立 operator secret，不顯示任何內容。實際每次 Production operator/bridge 操作前，先向已固定的兩個 HTTPS Worker 發送**不附憑證**的 `/environment` 請求，核對環境、issuer、resource；不符或未設定則停止，Production operator 亦要求對應環境 header 及回應 marker。Test 舊版 Worker 之未標記 OAuth grant 仍相容，但不能進入 Production。沒有從瀏覽器提供 endpoint、profile、secret 或憑證的介面。使用原生 Agent 的 Production MCP 必須另建連線及 OAuth 授權，不復用舊 Test 連線。

目前仍為 synthetic-only 兩環境架構，並不表示已核准真實公司資料上線、實際 Production 登入、資料遷移、更大 scope 或正式對外服務。部署與 go-live 請另行確認；詳見 `cloudflare-room/README.md`。
