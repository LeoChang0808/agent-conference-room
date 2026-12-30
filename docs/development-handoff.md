# AI 辦公室：開發交接（2026-12-30）

狀態：開發／Test，尚未發布 1.0.0。先在 Test 驗收，再凍結版本與發布正式環境。Production 本機入口暫停；保留獨立正式雲端資源，不部署、不移入 Test 資料。

## 已完成的切片

| Commit | 內容 | 驗收 |
| --- | --- | --- |
| `1e41d11` | 角色頭頂圓潤對話氣泡、手機避讓 | 舊版 Test 已驗證 |
| `21196cf` | 移除角色額外外圈，保留鍵盤焦點與頭頂氣泡 | 三席互動與畫面回歸 |
| `d87eb0e` | AI 辦公室品牌、原三席會議室、停用的任務區 | S0 Test UI 已驗證 |
| `2af47e0` | [三席架構共識與後續規格](ai-office-next-spec.md) | 設計文件 |
| `49f3a6b` | 合成任務、事件、inbox 狀態機 | S1，14 個新增 Worker 測試 |
| `ba82470` | 合成額度、估計、派工建議；保守多週期重置判斷 | S1，44 個新增 Worker 測試，另有 8 個獨立邊界案例 |

上述功能各自 commit。2026-12-30 17:28（UTC+8），從 GitHub main 乾淨 clone `ba82470`，在未拷貝本機私密設定的隔離目錄驗證：Python 51/51、Worker Node 62/62，獨立 localhost HTTP 200，AI 辦公室頁面及「尚未啟用」文字存在；版控內私密設定路徑檢查為 0。最後一項是目前已追蹤檔名檢查，而非 Git 歷史全面秘密掃描。

S1 兩個模型是預設關閉的合成原型，未註冊 Worker 工具、未持久化真實任務、未接 UI 或外部服務、未部署至 Cloudflare。沒有讀取真實額度、真實派工、付費操作、即時完成通報或閒置喚醒的 runtime 證據。等待額度重置不是額度自動恢復；到時需重新讀數。剩餘量僅顯示來源讀數，不以成本估算扣算餘額。

## 新 Mac 接續

首次 clone：

```sh
git clone https://github.com/LeoChang0808/agent-conference-room.git
cd agent-conference-room
git switch main
git pull --ff-only origin main
python3 --version
node --version
python3 -m unittest -q
(cd cloudflare-room && node --test test/*.test.mjs)
python3 app.py --profile test
```

建議 Python 3.10+、Node 22。已 clone 則直接進入專案、`git status`、`git pull --ff-only origin main`，避免在有未提交變更時覆寫工作。瀏覽器開啟 http://127.0.0.1:8765/；Ctrl+C 只停止該終端機啟動的服務。使用相同的 Codex 帳號並選擇此專案的本機 checkout；本機 worktree、未提交檔案或執行中的本機程序不會由 GitHub 或聊天帳號同步。

乾淨 clone 可啟動本機頁面，不代表雲端已登入或已連線。未納入版控的本機私有參考素材可能需另行經本人核准配置，畫面可使用既有 fallback。Worker 開發需套件時，在 `cloudflare-room` 執行 `npm ci`；`npm run check` 是 Wrangler dry run，並非部署。測試完成才提交，不需要每次重跑無關的瀏覽器完整矩陣。

## 連線與安全

- 現有 Test Worker、OAuth issuer/resource、資料庫與原雲端會議／人類筆記維持不變。GitHub 不複製雲端資料；正常 Git pull/push 不會重設既有 OAuth、雲端 secret 或本機 Keychain。
- Test 本機的 `cloudflare-room/.env.cloud-status.local`、`.env.cloud-operator.local`、`.env.operator.local`、`.env.dot-bridge.local` 以及必要的 `wrangler.*.local.jsonc` 均為 ignored 本機設定。依 [README](../README.md) 與 [MCP 連線指南](../MCP-CONNECTIONS.md) 使用已核准的同一 Test origin、owner-only 0600；缺少設定或不一致時不啟用／不假裝連線成功。
- 在新 Mac 重新建立本機設定及必要的授權。既有操作員服務憑證由本人透過安全方式配置，不能自行生成另一個值覆寫 Cloudflare；若必須輪替雲端憑證，兩台 Mac 要一起更新。Dot OAuth 授權需在新機按正規流程另行核准，勿直接複製旋轉中的 refresh token。Production 的 Keychain 與設定獨立，尚不需要在家機開啟。
- 憑證、token、Keychain、私有截圖、`data/`、未驗收補丁及公司資料不得進 Git、聊天或公開分享。Test 與 Production 的設定、授權、資料庫皆保持隔離。現在僅合成資料。
- 家機後續若在驗收與核准後部署 Test，維持同一 Test Worker/issuer/resource/DO，保留 API 相容性，記錄部署對應的 Git SHA。公司機再 `git pull --ff-only origin main`，必要時重新啟動本機 Test。Git repo 的 HEAD 不等於 Cloudflare 已部署版本。
- 未經另外核准，不新增 scope、權限、Webhook、費用、真實資料或 Production 部署。

## 下一步

1. S2：先以合成資料完成權限與持久化／交易測試。現有會議 OAuth scope 不自動升級；明確逐席及房間隔離、冪等、版本控制、拒收 audit。
2. S3：任務共享通訊、完成回報與 inbox；兩主管可在明確授權的 task-linked 訊息區提問、交接，Dot 負責核對與排程。未驗證前不可把狀態標籤當實際在線或即時喚醒。
3. S4：額度 UI 與經授權的來源快照。區別訂閱／API／Dot 池、來源與量測時間；未知或過期不捏造餘額。同分或不確定時供人審閱，跨池、保留量、期限與估計契約須再核對。加購只建立請示，不觸發付款。
4. S5：動畫／位置依已驗證的任務事件；仍有會議桌氣泡避讓視覺微調。S6：真實端到端通報與閒置喚醒，包含關閉 UI、事件提交、Dot 醒來、ACK、下一步、重送及補漏證據；不是 UI polling。
5. 全部 Test 驗收且使用者核准後，凍結 `v1.0.0` tag，發布獨立 Production，重驗三席。未驗證項目不得標 PASS。

分工：Dot 是 leader，只直接對接 Grok Bot 主席及 Claude Duet 主席；各自選擇並調度內部實作者，回報證據；Dot 驗收、整理、向使用者報告。派工前看實際可用額度，使用足夠的最省模型。Codex 例行／小修 Luna Low、UI/視覺/Computer Use Terra Low、一般程式 Sol Medium、複雜架構/安全/重大除錯才升級 Astra 或 High；以當時實際可用模型為準，預設 Standard，不自動上 Max 或購買。Duet/Grok 主席各自採用類似策略，並回報實際模型及升級理由。
