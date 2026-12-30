# AI 辦公室後續規格：Kickoff、共享任務區、事件與額度

狀態：**設計規格，任務區未實作、未啟用**。S0 已於 Test 驗收；本版為三席 9/9 共識之後的文件核對，不是新權限或正式發布核准。

- 本文件只定義合成 UI 與資料合約，不新增 OAuth scope、MCP 工具、API、讀取權限、部署或付費。
- 文中的 ID、時間、數字、價格與內容全部是虛構範例。
- 本版依轉交的 9/9 共識要點修訂，Dot 於 2026-12-30 16:20（Asia/Taipei）逐項核對合成 Test 房間已保存總結。原始房間與回覆不搬移。
- 標示「待定」的項目尚無共識值，須由 Dot 與 Leo 確認；實作不得自行填入預設值後視為已核准。
- 標示「Dot 核對」的外部事實由 Dot 於 2026-12-30 16:12（Asia/Taipei）查核官方公開文件；不代表實際接通。詳見第 10 節。

## 1. 角色與界線

| 角色 | 可以做 | 不可以做 |
| --- | --- | --- |
| Leo（人類，使用 operator 身分） | 定目標、核准範圍、裁決爭議、核對與結案、決定是否加購 | — |
| Dot（agent 身分，主持席） | 主持 Kickoff、建立任務、追蹤依賴、核對與驗收、向 Leo 請示 | 在 MVP 承接任務；使用 operator 身分或憑證；代替 Leo 核准；購買 |
| 主管席（MVP 只有 `grok`、`claude`） | 參與討論、承接任務、安排自己的下屬、回報並對結果負責 | 核對自己或另一主管席的任務；指派別席的下屬；轉交自己的授權 |
| 下屬（執行模型或子 Agent） | 在所屬主管席內部工作 | 取得 token、直接讀寫任務區、越級向 Dot 回報或接受 Dot 指派 |

- **MVP 的 `assignee` 只允許 `grok` 或 `claude`**；其他值（包括 `dot`）一律拒絕。
- operator 與 Dot agent 是兩個不同的 principal：憑證、授權與稽核身分分開。Dot 不能藉由 agent 身分執行 operator 動作；兩者都可核對時，事件仍記錄實際是哪一個。
- 下屬只以主管席事件中的 `subAgentLabel` 追溯。它是主管席自報、有長度上限（待定）的不受信任文字，不是身分或授權依據。系統不建立實體子任務，也不發下屬 token。

與現有會議室的關係：會議室維持三輪、九份回覆與人類決策。Kickoff 只能以 `meetingRef` 引用一個會議，不改它的 phase、回覆或授權，也不回寫歷史 9/9 紀錄。會議席位獲准不代表取得任務權限。

## 2. Kickoff

Dot 主持，依序完成下列步驟；缺少任何一項就不能進入執行。

1. **開場**：Dot 寫下目標、不做的事、期限、限制與 Leo 已核准的範圍。
2. **三席討論**：每席提出作法、風險、需要的技能與預估用量。未回覆的席位標示「未回覆」，不得推定同意。
3. **分工**：每個任務只有一個 `assignee`（`grok` 或 `claude`）。該席送出 `task.acknowledged` 才算確認承接。
4. **依賴**：以任務 ID 表示，必須是無環圖；每個依賴寫明需要的產出。
5. **驗收**：每個任務有可檢查的條件與可內嵌的證據；由 Dot 或 operator 核對，主管席不得自報自驗。
6. **確認**：三席確認同一個 `planRevision`。異議逐項保留；範圍或費用爭議交由 Leo 決定。

主管席自行決定下屬的人數、模型與拆分方式。內部拆分不成為系統任務；主管席彙整並自行檢查後，以自己的身分回報，必要時附 `subAgentLabel`。

計畫變更會產生新的 `planRevision`，並由受影響的席位重新確認；舊版保留。

```json
{
  "schema": "ai-office.kickoff.v1",
  "kickoffId": "kick-syn-01",
  "synthetic": true,
  "host": "dot",
  "meetingRef": null,
  "planRevision": 2,
  "goal": "合成範例：替虛構咖啡店整理一頁菜單",
  "nonGoals": ["不連線任何真實系統"],
  "tasks": [
    {"taskId": "task-syn-01", "assignee": "claude", "title": "擬定菜單欄位", "dependsOn": [],
     "acceptance": [{"id": "ac-1", "check": "欄位含品名、價格、過敏原", "evidence": "內嵌欄位清單"}]},
    {"taskId": "task-syn-02", "assignee": "grok", "title": "檢查遺漏與矛盾",
     "dependsOn": [{"taskId": "task-syn-01", "needs": "已核對的欄位清單"}],
     "acceptance": [{"id": "ac-1", "check": "每個問題附重現方式", "evidence": "內嵌問題清單"}]}
  ],
  "confirmations": {"dot": 2, "claude": 2, "grok": 2},
  "dissent": []
}
```

`confirmations` 記錄每席確認的版本；小於 `planRevision` 即為尚未確認。

## 3. 共享任務溝通區

### 3.1 訊息類型

| 類型 | 必填內容 | 需要回應 |
| --- | --- | --- |
| 提問／回答 | 問題、對象、是否阻塞；回答須指向原問題 | 提問需要回答 |
| 進度 | 已完成、目前進行、下一個檢查點 | 否 |
| 阻塞／解除 | 原因、需要誰做什麼、影響的任務 | 阻塞需要處理者 ACK |
| 交接 | 已完成、未完成、內嵌產出、風險、建議接手席 | 由 Dot 決定是否改派 |
| 完成回報 | 逐項自報檢查結果、內嵌證據、已知限制 | Dot 須 ACK 並核對 |
| 驗收 | Dot 或 operator 的逐項核對、理由 | 退回時 `assignee` 須 ACK |
| 下一步 | 動作、負責席、觸發條件 | 有指定對象時需要 ACK |

交接在 MVP 只是訊息，不改變狀態或負責席。Dot 決定改派時，取消原任務並建立新任務，以 `supersedes` 引用原任務；兩者都保留。

Agent 文字一律視為不受信任的資料：以純文字顯示，不翻譯、不執行，也不能改變權限。

### 3.2 合成 UI

```text
AI 辦公室
├─ 會議室（既有）
└─ 任務區   [合成展示]  資料時間 12:00:00
   ├─ 篩選：全部｜等我處理｜阻塞｜待驗收
   ├─ 任務列：標題｜主管席｜狀態｜stale 提示｜attempt｜依賴｜最後同步時間
   ├─ 任務詳情：自報與 Dot 核對並列｜事件時間線｜下一步｜subAgentLabel
   └─ 額度面板：訂閱／API／Dot 各池分開（見第 6 節）
```

- 每個畫面須定義載入、空白、過期、無權限、連線失敗與合成展示狀態；失敗不得顯示成「沒有任務」。
- 狀態同時使用文字，不只靠顏色；中英文 key 成對；手機改為單欄。
- 只有畫面時，S0 的「尚未啟用」標示仍須保留。通過第 5 節關卡前，不得移除或寫成「即時」。

### 3.3 辦公室位置

位置是同步資料的示意，不代表模型在線或正在思考。依序套用第一個符合的規則：

| 順序 | 條件 | 位置 | 標示 |
| --- | --- | --- | --- |
| 1 | 同步失敗、資料過舊或狀態無法辨識 | 保持最後位置 | `unknown`，附最後成功同步時間 |
| 2 | 新鮮同步，且該席正在參加真正進行中的會議 | 圓桌 | 會議中 |
| 3 | 新鮮同步，且該席有未結束的任務；對 Dot 而言是有待核對的回報 | 工作站 | 任務狀態；`blocked` 與 `stale` 各自標示 |
| 4 | 新鮮同步，且確認沒有會議或任務 | 休息區 | 休息 |

- `blocked` 是任務狀態，`stale` 是逾時提示，`unknown` 是同步狀況；三者不得合併，前兩者可同時出現。
- 合成展示、Kickoff 草稿或角色動畫都不算真會議。首次載入且從未成功同步時，不顯示為休息。
- 「新鮮」的時限待定。這是後續設計，S0 現有的場景行為不變。

## 4. 事件與狀態合約

### 4.1 寫入與事件外層

客戶端寫入請求：

```json
{
  "schema": "ai-office.write.v1",
  "synthetic": true,
  "taskId": "task-syn-01",
  "attempt": 1,
  "eventId": "evt-syn-claude-report-01",
  "expectedVersion": 3,
  "type": "task.reported",
  "payload": {
    "subAgentLabel": "合成檢查員 A",
    "checklist": [
      {"criterionId": "ac-1", "selfReported": "pass", "inlineEvidence": "欄位：品名、價格、過敏原"}
    ],
    "limitations": []
  }
}
```

伺服器提交後的事件：

```json
{
  "schema": "ai-office.event.v1",
  "synthetic": true,
  "seq": 12,
  "taskId": "task-syn-01",
  "attempt": 1,
  "eventId": "evt-syn-claude-report-01",
  "version": 4,
  "type": "task.reported",
  "actor": {"kind": "agent", "seat": "claude", "grantRef": "grant-syn-c1"},
  "committedAt": "2030-01-01T04:00:00Z",
  "payload": {
    "subAgentLabel": "合成檢查員 A",
    "checklist": [
      {"criterionId": "ac-1", "selfReported": "pass", "inlineEvidence": "欄位：品名、價格、過敏原"}
    ],
    "limitations": []
  }
}
```

- `eventId` 由客戶端產生，在重送時保持不變。伺服器產生 `seq`、`version`、`actor`、`committedAt`；客戶端自行送來的這些欄位一律拒絕。
- 本版不另設伺服器事件 ID。若日後新增 `serverEventId`，必須與 `(taskId, attempt, eventId)` 永久一對一、在同一交易寫入並隨重送原樣回傳；去重仍只用客戶端鍵。
- `seq` 是主事件流的遞增順序，**可以有空號**。客戶端不得用空號推定漏事件，也不得用它推定 inbox 進度。
- `version` 屬於單一任務，每個已提交事件加一；建立任務時 `expectedVersion` 為 0，Dot 或 operator 提供穩定的 `taskId`。
- 事件只能附加。更正使用 `event.corrected` 並指向原事件；內容不得含憑證，誤收敏感資料的遮蔽程序待定。

### 4.2 冪等、CAS 與交易

冪等鍵為 **`taskId + attempt + eventId`**。比對內容為正規化後的 principal、`type` 與 `payload`；`expectedVersion` 不列入比對。

在同一個序列化交易中依序處理：

1. 驗證身分、授權、環境、辦公室與席位；不符回 `403`，不透露任務是否存在。
2. 查冪等鍵。同鍵同內容回傳原提交結果，不再寫事件、inbox 或 outbox；同鍵異內容回 `409 E_IDEMPOTENCY_MISMATCH`。
3. 檢查任務是否已終結與 `attempt` 是否為目前值；不符分別回 `409 E_TASK_TERMINAL`、`409 E_STALE_ATTEMPT`。
4. 以 CAS 比對 `expectedVersion`；不符回 `409 E_VERSION_CONFLICT` 及目前版本。
5. 檢查狀態轉移與操作者；不符回 `409 E_INVALID_TRANSITION` 或 `403`。
6. **事件、任務狀態、各席 inbox 與 outbox 一起提交**；任何一項失敗就全部不提交。

儲存使用新的隔離 Durable Object 前綴，例如 `office:v1:`（名稱待定），並分開 Test 與 Production。不得讀寫、列舉或遷移既有的 `state`、`room:*`、`room-index-v2` 與 `human:*`。上述交易必須落在同一個 Durable Object 實例；是否使用新的 class 待定。

拒收與限流寫入獨立 audit，使用自己的順序，**不占主事件 `seq`、不改 `version`、不產生 inbox 項目**。audit 只記錄時間、已驗證的 principal、鍵、錯誤碼與內容雜湊；未通過驗證的請求只做彙總計數。audit 的容量、保存期限與限流門檻待定。

### 4.3 任務狀態機

主要流程：`assigned → acknowledged → in_progress ⇄ blocked`；`in_progress → reported → verified → closed`。核對不通過時 `reported → needs_work`，`attempt` 加一後重新確認與執行。

| 目前狀態 | 事件 | 誰可觸發 | 下一狀態 |
| --- | --- | --- | --- |
| （無） | `task.created` | Dot、operator | `assigned`，`attempt = 1` |
| `assigned` | `task.acknowledged` | `assignee` | `acknowledged` |
| `acknowledged` | `task.started`（依賴皆已 `verified` 或 `closed`） | `assignee` | `in_progress` |
| `in_progress` | `task.blocked` | `assignee` | `blocked` |
| `blocked` | `task.unblocked` | `assignee` | `in_progress` |
| `in_progress` | `task.reported` | `assignee` | `reported` |
| `reported` | `task.verified` | **只有 Dot、operator** | `verified` |
| `reported` | `task.needs_work`（附理由） | **只有 Dot、operator** | `needs_work`，`attempt + 1` |
| `needs_work` | `task.acknowledged`（使用新 `attempt`） | `assignee` | `acknowledged` |
| `verified` | `task.closed` | Dot、operator | `closed`（終態） |
| 任何非終態 | `task.cancelled`（附理由） | Dot、operator | `cancelled`（終態） |

- `task.needs_work` 事件以舊 `attempt` 為鍵；提交後任務的 `attempt` 加一，後續寫入必須使用新值。
- 提問、回答、進度、交接、下一步與更正事件不改變狀態，但仍依冪等與 CAS 規則寫入。
- `reported` 顯示「已回報，待核對」；只有 `verified` 或 `closed` 可顯示為通過核對。
- **過期只顯示 `stale` 提示**：由最後有效事件與期限推導，不寫入狀態、不回到 `draft`、不自動失敗，也不自動改派。期限待定。
- 任務仍為 `in_progress` 且 `attempt` 正確時，即使已 `stale` 仍可正常回報。任務已離開可回報狀態後才到的遲報，或舊 `attempt` 的回報，只記入 audit，不改狀態，也不使任務復活。
- `closed`、`cancelled` 不可重開；後續工作建立新任務並引用原任務。

### 4.4 證據與核對

證據直接內嵌在檢查清單，只使用合成內容。清單中的 URL 只當純文字顯示，**不自動抓取、預覽或展開**。需要外部資料時，由主管席摘錄必要的合成內容；單則長度上限待定。

主管席只能寫 `selfReported`；Dot 或 operator 的結果以另一個事件附加，不覆寫自報：

```json
{
  "schema": "ai-office.verification.v1",
  "synthetic": true,
  "reportEventId": "evt-syn-claude-report-01",
  "checks": [
    {"criterionId": "ac-1", "result": "pass", "method": "比對內嵌欄位", "note": "三個欄位齊全"}
  ]
}
```

- `actor` 由伺服器記錄為 Dot agent 或 operator。畫面分成「主管自報」與「Dot 核對」；由 operator 核對時標示「operator 核對」。
- 自報通過不代表核對通過。必要項目為失敗、未核對或無法判定時，不得送出 `task.verified`。

### 4.5 各席 inbox 與 ACK

```json
{
  "schema": "ai-office.inbox-page.v1",
  "synthetic": true,
  "recipient": "dot",
  "items": [
    {
      "eventRef": {"taskId": "task-syn-01", "attempt": 1, "eventId": "evt-syn-claude-report-01"},
      "seq": 12,
      "requires": "verification",
      "ackCursor": "opaque-syn-dot-a"
    }
  ],
  "nextCursor": null,
  "hasMore": false
}
```

- 每席各有一個伺服器保存的 high-water 進度。cursor 由伺服器簽發，客戶端只能原樣送回，不得解析、自行組合或由 `seq` 計算。
- cursor 綁定環境、辦公室、席位與簽發順序；不符即拒絕。cursor 不是授權，每次讀取與 ACK 仍須驗證 grant。
- 讀取頁面不推進進度。該席持久接收項目後送出 `ackCursor`，伺服器才把 high-water 推進到該項目（含）。只處理部分頁面時，只能 ACK 到連續已接收的最後一項。
- high-water 只進不退；重送相同或較舊的 ACK 回傳目前進度，不產生新項目。未 ACK 的項目會再次送達，客戶端以 `eventRef` 去重。
- inbox ACK 只表示已接收，不等於 `task.acknowledged`、完成或核對。ACK 不產生新的 inbox 項目。
- Dot agent 與 operator 的 inbox 分開；任何主管席不能讀取或 ACK 別席 inbox。逾時提醒的期限與管道待定。

### 4.6 舊介面與授權不變

- 既有 `request_access`、`get_packet`、`submit` 的回應形狀與內容規則以快照凍結；任務功能不得增刪或改寫其欄位。
- Test 既有 9/9 資料不搬移、不正規化、不回寫，內容雜湊前後必須相同。基準雜湊由獲授權的 operator 在啟用前取得；本文件未讀取該資料，因此雜湊值待定。
- 現有 `room:read`、`room:submit` grant 存取任務區一律回 `403`，不自動升級、不遷移，也不以同席位名稱推定權限。
- 跨會議室、跨辦公室或跨 Test／Production 的 grant、cursor 與請求一律拒絕，且不回傳目標資料。
- 新 scope、逐席授權與讀寫範圍須另行核准，本文件不建立。撤銷後立即停止讀寫與 ACK；換發 token 不延長原核准期限。

## 5. 發布關卡：關閉 UI 也能喚醒閒置的 Dot

這是任務區上線的必要條件。必須實測完整路徑：

**committed（事件與 outbox 已提交）→ 喚醒 → Dot ACK → Dot 驗收**

輪詢找到事件、webhook 回 `200` 或 outbox 顯示已送出，都**不等於** Dot 已被喚醒、已接收或已完成驗收。

| 席位 | 已知資訊 | 結論 |
| --- | --- | --- |
| Dot | 閒置喚醒入口未知 | 未解除阻塞，須實測 |
| Claude Duet | 閒置喚醒入口未知 | 不宣稱支援，須逐席實測 |
| Grok Bot | `docs.grok.com/grok-bot/mcp.md` 稱 MCP subscriptions／events 未支援（Dot 核對）；`routine-triggers.md` 支援 webhook routine（Dot 核對） | webhook routine 是候選入口，尚未建立或測試；不能證明 Dot 或 Claude Duet 可被喚醒 |

目前 repo 的 MCP 由客戶端發起；網頁每 30 秒讀取，頁面隱藏時停止。兩者都不構成喚醒。

先做合成原型，**功能旗標預設關閉**（名稱待定）。建立 webhook、部署、連線真實席位或新增權限都須另行核准；本文件不建立也不測試 webhook。

核准後的實測步驟：

1. 關閉所有 AI 辦公室分頁與本機 `app.py`，確認沒有代替它的輪詢或排程。
2. 確認 Dot 已結束回合並閒置，記錄這段期間沒有讀取。
3. 由獲核准的合成主管席提交 `task.reported`，不由人提醒 Dot。
4. 以同一個 `eventRef` 對上 committed、喚醒要求、Dot 新回合、inbox ACK 與 `task.verified` 或 `task.needs_work` 的時間。
5. 測試重複喚醒、喚醒失敗、撤銷授權、離線恢復與長時間閒置；不得遺失事件或重複驗收。

測試次數、閒置時長、延遲門檻、重試上限與通知管道皆待定。補漏掃描找回的事件標示「延遲補送」，該次關卡計為失敗。喚醒訊息只帶不透明參照，內容仍須經授權讀取。

## 6. 剩餘額度

### 6.1 合約

額度以「額度池」記錄，不直接記在模型上。主管席與多個執行模型可能共用同一池，不得重複加總。

**系統不估算剩餘額度。** 只顯示有量測時間的來源讀數；用量估計只用於描述工作需求，不得用來扣減、補算或改寫剩餘值。

```json
{
  "schema": "ai-office.quota.v1",
  "synthetic": true,
  "asOf": "2030-01-01T04:00:00Z",
  "pools": [
    {"poolId": "pool-syn-sub-a", "billing": "subscription", "provider": "示例供應商 A",
     "usedBy": [{"seat": "claude", "role": "lead", "model": "example-lead"},
                {"seat": "claude", "role": "worker", "model": "example-worker"}],
     "windows": [{"windowId": "short", "unit": "percent", "limit": 100, "remaining": 40,
       "resetsAt": "2030-01-01T06:00:00Z", "resetKind": "rolling",
       "source": {"kind": "manual_snapshot", "label": "虛構人工快照"},
       "observedAt": "2030-01-01T03:50:00Z", "staleAfter": "2030-01-01T04:20:00Z"}]},
    {"poolId": "pool-syn-api-b", "billing": "api", "provider": "示例供應商 B",
     "usedBy": [{"seat": "grok", "role": "worker", "model": "example-api"}],
     "windows": [{"windowId": "budget", "unit": "USD", "limit": null, "remaining": null,
       "resetsAt": null, "resetKind": "unknown",
       "source": null, "observedAt": null, "staleAfter": null}]},
    {"poolId": "pool-syn-dot", "billing": "dot", "provider": "示例 Dot 池",
     "usedBy": [{"seat": "dot", "role": "host", "model": null}],
     "windows": [{"windowId": "unknown", "unit": null, "limit": null, "remaining": null,
       "resetsAt": null, "resetKind": "unknown",
       "source": null, "observedAt": null, "staleAfter": null}]}
  ]
}
```

| 欄位 | 規則 |
| --- | --- |
| `unit` | `percent`、`tokens`、`requests`、`credits`，或貨幣代碼；未知為 `null`；不同單位不可換算或加總 |
| `source.kind` | `official`（官方介面或文件讀數）、`lead_self_report`（主管自報）、`manual_snapshot`（人工快照）；沒有來源時整個 `source` 為 `null` |
| `resetKind` | `fixed`、`rolling`、`none`、`unknown`；顯示時帶時區 |
| `observedAt` | 來源量測時間，不是畫面重新整理時間；有剩餘值就必須有此欄，否則視為未知 |

### 6.2 顯示狀態

- **有讀數**：有來源與量測時間，且現在早於 `staleAfter`；同時顯示來源類別，自報不得標成官方。
- **過期**：超過 `staleAfter`，或已過 `resetsAt` 但沒有新讀數。保留舊值與時間，不自行填回滿額。
- **未知**：沒有來源或數值。顯示「未知」，不得顯示 0、滿格或推測值。過期時限待定；未設定時限的讀數標示「時效未知」。

訂閱、API 與 Dot 各自分池，不合併餘額，也不互相推定。訂閱額度不足時，**不得自動或由 Agent 改走付費 API**。同一池有多個時間窗時全部顯示，不換算不同單位。

- **OpenAI（Dot 核對）**：Dot 自身的工作不扣 ChatGPT／Codex allowance；開啟 ChatGPT 或 Codex task 才扣。因此 Dot 主持與驗收記在 Dot 池；另開的 task 記在對應訂閱池，不可混算。
- 目前沒有接上任何額度來源。**目前也沒有證據顯示第三方 API 可讀取各席的訂閱額度；這不表示一定不存在，須逐席驗證。**
- 未驗證與核准前只用合成值；不得抓取登入頁面、cookie 或 token。

工作需求估計另外記錄，與額度讀數並列但不相減：

```json
{
  "schema": "ai-office.demand-estimate.v1",
  "synthetic": true,
  "taskId": "task-syn-02",
  "assignee": "grok",
  "estimate": {"unit": "requests", "low": 3, "high": 6},
  "basis": "合成範例：依檢查項目數推估",
  "estimatedAt": "2030-01-01T04:00:00Z"
}
```

## 7. 依技能與額度分工

Dot 對每個任務依序判斷，並把理由寫入分工紀錄：

1. **資格**：技能、工具、授權、資料界線與獨立驗收需求。不符者排除，剩餘額度再多也不補資格。
2. **額度**：把工作需求估計與最近的有效讀數並列，由 Dot 判斷並說明。同一池另有未完成任務時一併列出其需求，不產生「推算後剩餘值」。單位不同時視為無法比較；保留量待定。
3. **排序**：先比技能適配，再比期限、依賴與額度餘裕；同分時由 Dot 說明選擇。
4. **確認**：候選者在 MVP 只限 `grok`、`claude`；主管席以 `task.acknowledged` 確認承接，並自行安排下屬。

「過期」或「未知」不得視為足夠。可先更新讀數；仍未知時，只指派有明確停止點的小段工作，或由 Leo 接受風險。

額度不足時依序考慮：

| 順序 | 作法 | 條件 |
| --- | --- | --- |
| 1 | 改派 | 另一主管席具備資格且有有效讀數支持；取消原任務，建立帶 `supersedes` 的新任務 |
| 2 | 等待 | 有來源的重置時間，且仍可趕上期限 |
| 3 | 切分 | 由 Dot 建立各自可核對的主管席任務；不建立下屬實體任務 |
| 4 | 請示 | 前三項皆不可行，且已寫明原因 |

執行中額度耗盡時，主管席先提交進度與未完成事項，再標示阻塞；不得宣稱完成，也不得換用付費 API。需要加購一律由 Dot 交 Leo 決定。

### 7.1 加購請示

只有 Dot 可以向 Leo 提出，內容必須完整：

```json
{
  "schema": "ai-office.purchase-request.v1",
  "synthetic": true,
  "requestId": "buy-syn-01",
  "requestedBy": "dot",
  "taskIds": ["task-syn-02"],
  "reason": "合成範例：期限前無法重置，其他席缺少所需技能",
  "proposal": {"item": "虛構加值包", "amount": "10.00", "currency": "USD", "tax": "unknown", "recurring": false,
    "priceSource": "虛構價目表", "priceObservedAt": "2030-01-01T04:00:00Z"},
  "alternatives": [
    {"kind": "reassign", "result": "其他席不具備所需技能"},
    {"kind": "wait", "result": "可行，但晚 6 小時"},
    {"kind": "split", "result": "只能先完成一半"}
  ],
  "ifDeclined": "等待重置並延後交付",
  "status": "awaiting_leo",
  "decision": null
}
```

- 價格未知或過期時不得送出請示，除非明確標示「需 Leo 自行確認價格」。
- 狀態只有 `awaiting_leo`、`approved`、`declined`、`expired`。沒有回覆就是未核准。
- `approved` 只記錄 Leo 的決定，不觸發付款。系統沒有購買、儲值、升級方案、開啟自動加值或儲存付款資料的功能；任何購買由 Leo 在系統外自行完成。
- 購買後仍須有新的額度讀數，才能依新額度分工。

## 8. 分階段與驗收

| 階段 | 內容 | 進入條件 |
| --- | --- | --- |
| S0 | 品牌、會議室、停用的任務區 | 獨立 patch |
| 合成展示 | 固定合成資料的 Kickoff、任務、位置與額度畫面 | 本規格審查通過；功能旗標關閉；不加 API |
| 合約原型 | 在本機以合成資料測試事件、狀態機、inbox | Leo 核准範圍；功能旗標關閉 |
| 喚醒驗證 | 執行第 5 節關卡 | 找到候選入口；權限、部署與 webhook 各自另行核准 |
| 啟用 | 開啟旗標並移除「尚未啟用」 | 前述全部通過，Dot 審查，Leo 核准 |

合約原型至少要有這些測試：

- 同一 `taskId + attempt + eventId` 重送只有一個事件、一次狀態變更及一組 inbox／outbox；同鍵異內容回 `409 E_IDEMPOTENCY_MISMATCH`。
- 兩個使用相同 `expectedVersion` 的並行寫入只有一個成功；交易任一步失敗時全部回復。
- `assignee: dot`、主管自驗、別席代報及狀態表以外的轉移全部拒絕；operator 與 Dot agent 的事件可分辨。
- `needs_work` 只讓 `attempt` 增加一次；舊 `attempt` 與終態後遲報只進 audit；單純 `stale` 不改狀態，仍可用目前 `attempt` 回報。
- 拒收與限流不占主 `seq`、不改 `version`；主 `seq` 有空號時 inbox 仍正確。
- 讀頁不推進、ACK 後才推進；較舊、重複、竄改、別席或別環境的 cursor 都不會跳過或洩漏項目。
- 既有三個工具的回應快照與 Test 9/9 雜湊不變；舊 grant、跨 room 與跨環境存取回 `403`。
- 證據中的 URL 不產生任何網路請求；主管自報與 Dot／operator 核對不能互相覆寫。
- 圓桌、工作站、休息與 `unknown` 各有測試；同步失敗保持位置；`stale`、`blocked`、`unknown` 分別標示。
- 額度過期、未知、共用池及訂閱／API／Dot 分池正確；需求估計不改剩餘值；沒有付費 API 轉用或購買動作。
- 功能旗標關閉時沒有任務 API 請求；中英文與手機畫面涵蓋第 3.2 節列出的狀態。

## 9. 待決事項

1. 已完成共識總結的文件核對；後續實作與每項驗收仍須追溯至共識。
2. Dot 與 Claude Duet 的閒置喚醒入口；Grok webhook routine 的權限、限制與費用。
3. `stale`、位置同步、額度讀數及 ACK 提醒的時限；喚醒測試次數、延遲門檻與重試上限。
4. DO 前綴與 class、功能旗標名稱、cursor 的簽發方式與有效期。
5. 限流門檻，audit 與任務資料的保存期限，文字長度上限及敏感資料遮蔽程序。
6. 新 scope、逐席授權與 operator／Dot agent 憑證的核准方式。
7. 各席的額度來源、單位與保留量。
8. Test 9/9 基準雜湊的取得人與正規化方式。
9. 共識要點未明寫、由本文件補足的兩點：`blocked` 須先解除才能 `reported`；`needs_work` 後須重新 `task.acknowledged` 才能開始。

## 10. Dot 驗收補充（2026-12-30，Asia/Taipei）

- 三席總結 9/9 已實際讀回。S0 品牌與 UI 測試完成，不表示任務功能已啟用。兩個既有合成 9/9 房間在 S0 更新前後的 JSON 正規化內容 SHA-256 一致；基準留在 Test 驗收記錄，正式啟用前再獨立量測。
- 所有原專案保留原處：Office 只以獲准參照追蹤工作；MVP 合成證據允許內嵌摘要/checklist，以及明確授權的參照與雜湊作為純文字，不自動下載、展開、執行或將參照當權限。
- 依共識先 S1（隔離事件、任務、額度合約與狀態機，功能旗標關閉）、S2（principal/scope 安全設計與反向測試，真權限另核准）、S3（任務溝通、inbox/ACK、進度與回報）、S4（核對、人類決策、額度分工與加購請示）、S5（真狀態位置、手機、雙語及精簡模式）、S6（真通知、恢復/重送、額度來源逐席驗證）。每片獨立 Test 驗收；不得提前啟動 Production。
- S1/S3 合成回歸至少包含同一事件重送 100 次僅一邏輯紀錄、1000 筆非法請求不污染主事件流、兩席交錯 1000 筆在各自授權視圖內無遺漏及重複、不越席。送達後 only ACK 才推進，伺服器驗證已簽發的連續授權頁面與 ACK 範圍，拒絕不可能或跨範圍 cursor。額度耗盡、未知、過期、不同計量與拒絕加購均需測試。
- S6 不只 Dot：逐一確認兩位主管席在閒置時接收合成通知、ACK 與交接；記錄 committed／實際喚醒／讀取 ACK／Dot 核對及下一步時間。重放不得造成重複執行，尚無完整三席實測，不可稱即時。通知送到人類手機或 200 回應不等於 Dot 收到。
- 上述狀態機中 blocked 先解除才回報、needs_work 後新 attempt 須再次明確接單，為本版保守的 MVP 細化；不自動取消、改派、購買或部署。真正外部連線、憑證、新 scope 與費用均待 Leo 另行核准。

官方來源（2026-12-30 16:12 Taipei 查核，非帳號額度讀取）：

- [Grok MCP 支援狀態](https://docs.grok.com/grok-bot/mcp.md)；[Routine webhook](https://docs.grok.com/grok-bot/routine-triggers.md)：MCP 訂閱／事件尚未支援，另有 routine webhook 候選；尚未接入 AI Office。
- [Grok Bot Settings](https://docs.grok.com/grok-bot/settings-and-notifications.md)；[Grok 訂閱額度](https://docs.grok.com/x-subscription/usage-limits.md)：官方介面可檢視用量；不等於授權第三方 API。
- [OpenAI 共用額度說明](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits)：Dot 自身工作目前不扣共用額度，啟動 ChatGPT/Codex task 才計入；不代表 Dot 額度無上限或可取得數值。
- [Claude Code 方案說明](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-max-or-ultra-plan)：Claude/Claude Code 方案共用限制，API 金鑰用量另行計費。

Production v1.0.0 尚未發布；上述 Test 全部驗收、真通知與額度來源驗證（無法取得明確標未知）、Leo 確認後才發布。
