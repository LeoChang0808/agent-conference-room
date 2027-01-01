# 三席端到端 Test 驗收工具（離線、合成資料）

只新增這個資料夾，沒有改任何既有 API、會議核心、relay、DNS writer、Dockerfile、manifest 或部署設定。不開 socket、不讀環境變數或憑證、不呼叫任何 provider，也不需要 `npm install`（只用 Node 內建模組與 repo 內的 `cloudflare-room/src`）。

## 執行

```sh
node --test tests/e2e-acceptance/acceptance.test.mjs     # 自動測試（含自我測試與對抗案例）
node tests/e2e-acceptance/run.mjs                        # 逐項印出結果與摘要
node tests/e2e-acceptance/run.mjs --json /tmp/e2e.json   # 另存 JSON 報告（不覆寫既有檔案，權限 0600）
```

exit code：`0` 合成情境全過；`1` 合成情境有失敗；`2` 用了 `--require-real`（一律拒絕）；`64` 參數或檔案錯誤。

## 這個工具能證明什麼、不能證明什麼

- 它自己跑出的每一項結果都是 `simulated`：記憶體 fixture、虛構席位、模擬 gate。
- **真 provider 連線永遠是 `unknown`，總結永遠是 `not-verified`。** 沒有任何輸入能改變這一點。
- `--require-real` 保留只是為了明確拒絕：它不跑情境，直接 exit `2` 並說明原因。正式的真連線 gate 必須是另一個能實際驗證的流程，不是這個工具。
- `--provider-evidence`（v1）已移除，使用會 exit `64`。

## 外部聲明（`--external-claims`，只顯示、不計分）

外部聲明是別人寫的 JSON（attestation），**不是驗證**。工具只做格式與一致性分級，結果放在報告的 `externalClaims` 欄位，最多顯示 `claimed-unverified`，永遠不影響 exit code 或真連線判定。

被拒的情況（`rejected`）：

- 格式不完整、來源不是 `provider`、通道不在清單（`mcp-oauth`、`dot-local-bridge`、`connector-edge`）、只有 transport ACK、標成 synthetic/fixture。
- 含類似憑證的內容（整筆拒絕，不回顯）。
- `observedAt` 在未來（允許 5 分鐘時鐘誤差）。
- 同一席的動作時間不合因果（例如審查早於提案、回報早於開始）。
- 同一個 `providerEventRef` 或 `committedRef` 出現兩次以上（跨席或同席重用）。
- ref 裡出現本次合成執行的 ID（請求、任務、grant、房間、fixture bearer），代表拿模擬資料冒充。
- 角色矛盾：非 Dot 聲稱決議或結案。

只要有一筆因重用、時間、因果或矛盾被拒，**整份檔案作廢**，任何一席都不顯示 claimed。只有 `inbox.read`／`inbox.ack`／`reconnect` 的席位顯示 `passive-only`，不算參與。

讀檔規則：只接受非 symlink 的一般檔案（`lstat` 檢查加 `O_NOFOLLOW` 開檔），依實際讀到的位元組設 256 KiB 上限，必須是合法 UTF-8 的 `{ "records": [...] }`、最多 1000 筆；任何錯誤都只回同一句泛用訊息，不帶檔案內容或解析細節。

```json
{ "records": [ { "seat": "claude", "action": "proposal", "source": "provider", "transport": "mcp-oauth",
  "providerEventRef": "…", "committedRef": "…", "observedAt": "2026-12-31T10:00:00Z" } ] }
```

**不要在聲明檔放 token 或任何憑證。**

## 覆蓋範圍（25 項合成檢查，全部 simulated）

- **會議**：Dot 開會、提案盲提交（晚到席位 pending、同輪內容不外洩）、重複或越階被拒、審查、修訂、只有 Dot 決議且引用三席並保留異議、決議重放與衝突。
- **分派**：依決議一次建立三個穩定任務 ID（Dot 協調、Dot 底下 Codex 實作、Claude 負責一項），重送不寫入，非 Dot／計畫不符／直接 `task.created` 被拒，第一筆寫入後故障與提交前席位權限變動都整批回滾。
- **執行**：負責席 ack／start／report，非 `codex` 的子代理標籤被拒，無關席位看不到任務，只有指定 verifier 能驗證（自驗、錯 report、未驗證結案被拒），退回後 attempt 2 重做再驗證，Dot 結案。
- **通知**：三席 inbox 收到該收的事件與 `requires`，ACK 後不重送，每則 inbox 都有 outbox 紀錄；合成房間推送：收件端失敗重試、恢復後送達一次、重複收件被識別、重啟後不重送。
- **重連**：重啟（只剩已提交資料、伺服器物件全換）後狀態一致，重送已提交寫入回原事件，撤銷的席位被拒、重新授權接續同一 inbox，過期席位被拒、新授權可讀。
- **隔離**：別房間席位讀不到、所有寫入在合成 Test 分區、類似憑證內容寫不進任務、執行期間沒有 `fetch` 呼叫。**`isolation.no-fetch` 只攔 `globalThis.fetch`，不是完整的對外連線（egress）證明**；`node:http`、`net` 等其他途徑沒有攔。

## 哪些是真模組，哪些是模擬

真模組（直接 import，未修改）：`office-room-storage-port`、`office-room-meeting-thread`、`office-room-meeting-dispatch`、`office-task-model`（經 `office-room-task-service`）、`office-room-outbox`。

模擬（fixture 扮演）：席位 gate（`inspect`／`authority`，真系統是 P1 seat credential gate＋PostgreSQL checkpoint）、test-seat grant 紀錄（真系統只由 seat operator 發出）、N3 owner request 表（`requestOpen`／`decideRequest`）、推送收件端、以記憶體複製代替的「重啟」。

## 沒有驗證的（需要另外的、經核准的真測）

- 任何真 provider（Dot／Claude Duet／Grok Bot 原生連線）的實際提交、讀取或喚醒。
- PostgreSQL 後端、真 seat credential gate、真 N3 函式、HTTP／MCP 路由、Docker 映像、edge／relay／DNS。
- 真實的非同步喚醒（見 `tests/wake-verification/`）。
- 完整的對外連線隔離。
- Owner Web 看板的顯示（另一個工作處理）。

`fixtureFaults`（`ignoreRevocation`、`forgetDecisions`）只給自我測試用，證明檢查遇到壞掉的 gate 或 N3 會失敗，正常執行不會打開。
