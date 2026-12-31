# AI Office 開發交接（2026-12-31）

## 基準與環境

- 開發／Test 階段，未發布 1.0.0。Production 保持關閉，沒有部署 Worker、啟用真 Google 或真 Email、公開入口或加購資源。
- Docker 移植開發分支：`feature/docker-structure`，本日最後功能 commit `ba7755a77e0e21c8105a368a58c4558adb66d88f`。原 Cloudflare `main`／`develop` 維持 `7e38ee3a8e205aff8f548f21be7b1fca617d3239`；兩條路線獨立，沒有 force push 或合併。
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
- 先前 Google 合成瀏覽器驗收：獨立 Chromium 149.0.7827.55，登入取得 Secure/Lax cookie、owner workspace 與同源 Office、登出及 reload 拒絕。**最終 B Email 的實際 browser UX 仍未驗收**，因 8787 使用者預覽已依要求停止。HTTP/Docker smoke 不等於 browser UX 或真正供應商驗收。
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
