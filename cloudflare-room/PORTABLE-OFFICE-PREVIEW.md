# Portable Office 唯讀預覽

「Docker Test · 合成資料」頁面沿用 `office_scene.py` 產生的辦公室與既有 `OfficeMotion`。畫面支援繁中、英文，動畫只示意本次讀取的合成會議階段。現行 18765／8765 維持原 Cloudflare Test 設定。預覽的重新讀取僅查詢自身 listener，沒有啟動容器、切換後端或從測試驗收紀錄推論在線狀態。

預覽預設不啟用，無自動啟動入口。測試以可信的同源 cookie resolver、固定合成 operator 和 room/task 範圍注入。HTTP 只綁定 `127.0.0.1` 臨時埠，拒絕外部 Origin、錯 Host、寫入方法和查詢參數。公開給頁面的資料限輪次、各輪計數、座席核准狀態、固定任務狀態、驗收項目數、合成通知標記、該 listener 的不透明識別與本次讀取時間。真 agent 連線及額度一律未知。失敗一律回 unavailable，不回傳上次成功結果。網頁最多保留一次讀取 15 秒，更新與離開頁面時先清除。

瀏覽器可從其他站點或其他 localhost port 頂層導覽至無資料的 `GET /`，前提是符合原 Host 與 Origin 檢查，且 Fetch Metadata 標明 `navigate`、`document`。iframe 與跨來源 asset／snapshot 仍拒絕，snapshot 仍需要同源頁面與可信 cookie。

會議狀態讀自既有會議服務，任務與標記在同一 room transaction 內讀取並核對同一份 report。兩組讀取各自有交易，沒有聯合一致性保證。預覽不改動業務資料，也不消耗 inbox 游標。保留持久狀態的來源是合成資料庫中已有的 meeting/task/receipt 記錄。

從 `cloudflare-room` 執行：

```sh
node --test test/portable-office-preview.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test test/portable-office-preview-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal node --test test/portable-office-preview-pg.integration.mjs
```

PG 測試使用既有臨時叢集、私有 Unix socket 及同一個預覽 listener，測試正常讀取、停庫後 unknown、重啟後恢復真資料。未實跑前，不能據此宣稱某個 Docker instance 在線。程式未接入既有 runtime、Compose、真帳號或 provider。

## 在沒有 Python 的 PG runner 驗收

從家機 repo 根目錄生成完整場景。產物只供當次驗收。

```sh
scene_dir=$(mktemp -d /tmp/office-preview-svg.XXXXXX)
python3 -B -c 'from office_scene import render_office; print(render_office())' > "$scene_dir/scene.svg"
```

在既有 PG runner 的 room、task、meeting 與 recovery 測試檔案之外，只需另帶下列檔案。沿用既有的 `test/support/runtime-settings.mjs`、`test/support/runtime-client.mjs`、`test/support/pg-test-cluster.mjs` 與 SQL schema。

- repo 根目錄的 `office_motion.js`
- `cloudflare-room/src/portable-office-preview.mjs`
- `cloudflare-room/src/portable-office-preview/index.html`、`preview.js`
- `cloudflare-room/test/support/office-preview-scenario.mjs`
- `cloudflare-room/test/portable-office-preview-pg.integration.mjs`
- 家機生成的 `scene.svg`。可選擇只帶原 repo 已核准的 `data/design-avatars/dot.png`，其餘資料檔無需複製。

在隔離 runner 的 repo 根目錄執行。將 `scene.svg` 放在該 runner 的 `/tmp/scene.svg`。

```sh
OFFICE_PREVIEW_TEST_SCENE=/tmp/scene.svg ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg \
  node --test cloudflare-room/test/portable-office-preview-pg.integration.mjs
OFFICE_PREVIEW_TEST_SCENE=/tmp/scene.svg ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal \
  node --test cloudflare-room/test/portable-office-preview-pg.integration.mjs
```

若帶入原圖，可在上述指令加上 `OFFICE_PREVIEW_TEST_DOT_PNG=/tmp/dot.png`。兩個 fixture 路徑只由測試 harness 讀取，服務只接收受信任的 `sceneSvg` 字串與可選的 `dotPng` bytes。嵌入的 inline SVG 必須來自家機既有產生器。PNG 需符合 magic、IHDR 及 2 MiB 限制，僅在固定同源 `/avatars/dot.png` 提供。省略圖片時顯示原 SVG 內的向量 Dot，且不請求 PNG。省略場景檔時，家機模式仍會呼叫既有 Python 產生器。


## 舊版核准場景（fidelity 基準 `d87eb0e`）

基準固定為 `d87eb0eeaca0f48ed77e872b2c83bc51a7dfd45c`（Rename workspace AI Office and retain the existing meeting room）。它是 repo 根目錄 `index.html`、`office_scene.py`、`office_motion.js`、`i18n.js`、`locales/messages.json` 最後一次修改的 commit，包含 `21196cf` 移除頭像外框、`1e41d11` 置中頭頂氣泡、`26fa120` 柔和積雲與 `6e30318` 時鐘／季節窗景；同時是原 Cloudflare `main`／`develop`（`7e38ee3`）與 `feature/docker-structure` 的共同祖先。這幾個檔案在三者之間沒有差異。

預覽頁沿用同一個 `office_scene.py` 輸出與未修改的 `office_motion.js`，並從舊版頁面逐行複製會議室場景的樣式：深色工作室配色、會議室標頭、右側 board（手機改在下方）、頭像位置（座位／會議桌／沙發）與行走、眨眼、idle／工作／討論動作、頭頂圓角氣泡（hover／鍵盤 focus／點按）、場景內右上角的精簡模式與重新整理圖示、570px 以下的控制列保留區、`EN / 中` 語言切換與本機偏好（`tri-agent-room.locale`、`tri-agent-room.office-lite`）。只有 Cloud 詳情、總結筆記、管理員與連線中心等 operator 專用區塊不在這個切片。`test/portable-office-legacy-scene.test.mjs` 檢查舊版樣式逐行存在、共用訊息與 `locales/messages.json` 相同，以及場景內 `data-i18n` 標籤都能翻譯。

與舊版刻意不同之處：
- 標示一律為合成：`Docker Test · 合成資料`、`DOCKER TEST · 合成／未確認`，說明文字改為「合成會議 · 只示意階段 · 不是真實進度」。舊版的「真實進度」與 Cloudflare 標示不出現。
- 不顯示議題、上下文或任何 agent 討論內容，也不翻譯它們；snapshot 本來就只有階段、各輪計數與座席狀態。
- 座席卡的小頭像由瀏覽器複製場景內的向量頭像（不含眨眼層），不用 PNG。
- 沒有 30 秒自動輪詢；仍是手動重新讀取、15 秒到期。

## 選用的本機 Dot 頭像

Repo、Docker build context、映像與 patch 都不含任何頭像圖檔。基準 `d87eb0e` 的三個核准頭像是：Dot 用本機 PNG（`office_scene.py` 註解「Dot alone uses its PNG」），Claude Duet 與 Grok Bot 是無外框的向量核心（`9ee95c9`、`82086d5`、`bfebc6a`）。所以只有 `dot.png` 是可掛載的原圖；沒有掛載時，Dot 顯示場景內的向量版。

本機 Chrome 驗收要看 Dot 原圖時，在 `--account-login` 模式把只含 `dot.png` 的目錄唯讀掛到 `/run/ai-office-avatars`。runtime 只讀這一個固定路徑，以 `O_NOFOLLOW` 讀到 EOF（一般檔案、最多 2 MiB），server 再檢查 PNG magic／IHDR。檔案無效時 server 不啟動；沒有 owner snapshot reader 時不接受掛載。

`/avatars/dot.png` 的存取：
- 先過其他 Office 檔案同樣的 Host／Origin／Fetch metadata 檢查（同源 image、只接受 GET、無 body、精確路徑、無 query）。
- 再用與 `/snapshot` 相同的 owner reader 判斷：有效 session、owner 角色、未撤銷、對應到固定房間。匿名、格式錯誤、pending（新 Email 帳號）、viewer、已撤銷、其他帳號或登出後的 cookie 一律回同樣的 401 `{ available: false }`。
- 200 回應帶 `Cache-Control: no-store`、`Cross-Origin-Resource-Policy: same-origin`、`Vary: Cookie`，不設 cookie。
- 單獨的 Office 預覽（非 Account 模式）同樣只給 trusted snapshot 接受的 viewer。

未授權時 `<image>` 載入失敗，畫面維持向量 Dot。沒有掛載時該路徑為 404，HTML 也不引用它。日誌只在有掛載時多一行 `synthetic_office_local_portrait_mounted`。

## 讀取過期或失敗時的動畫

讀取在 15 秒後過期，或重新讀取失敗時，所有文字、座席與氣泡狀態都改為未知；頭像會走完上一次讀取開始的路線，停在那裡，不再開始新的移動，直到下一次成功讀取。這段期間只保留 idle 動作，不顯示工作或討論手勢，也不代表在線。

## Owner 唯讀合成任務區（S3，只在隔離 Test 模式）

Leo 於 2026-12-31 00:31（Asia/Taipei）核准：在隔離的 Docker Test 中，owner 可唯讀自己對應房間的合成任務與事件。預設關閉；只有 `tests/portable-runtime/account-login-runtime.mjs` 以 `taskBoard: true` 開啟，fixture 用既有任務模型種兩個合成任務（Claude Duet 自報後 Dot 核對、Grok Bot 受阻）。

- **授權與範圍：** 與會議讀取同一條 SQL、同一個 READ ONLY 交易。只有會議列通過所有 owner 條件（有效 session、帳號未撤銷、owner、membership 未撤銷、對應房間、合成房、主庫）時，才另外選出該房間 `task:*` 最多 21 筆與 `event:*` 最新 51 筆（多讀 1 筆只用來標示截斷）。不讀 grant、inbox、ACK、audit、idempotency、cursor 等任何其他紀錄，也不借用 operator grant。
- **欄位白名單：** `office-account-task-board.mjs` 逐欄複製任務與各事件類型的 payload；任何未列欄位、別房 envelope、記錄名不符或順序錯誤都讓任務區變成未知（會議仍可讀）。事件的 `actor.grantRef` 只用來確認格式，不輸出。
- **HTTP：** `/snapshot` 的 401／403、`no-store`、Host／Origin 檢查都不變。無權限與讀取失敗仍是同一個不透明 401，頁面一律顯示「無法確認」，不另呼叫 `/api/workspace`，也沒有可區分的 403。
- **畫面：** 任務列、詳情（「主管自報」與「Dot 核對」／「operator 核對」分欄）與事件時間線，全部以 `textContent` 顯示純文字，網址不連結也不抓取。狀態有載入、空白、未知、無任務區資料、資料損壞與過期；過期只用既有的 15 秒 snapshot 期限，不推定任務逾期或 agent 在線。中英文成對，860px 以下單欄。尚無篩選器。

## 合成額度卡片

呼叫端可選擇注入 `quota`，預設無額度來源。每個預覽只接受一種工作區（公司合成或個人合成），最多九張固定卡片，同一座席和計費種類只配置一個池。每張卡透過既有 PG view 驗證伺服器所持的不透明 context 與完整範圍。瀏覽器無法指定 provider、帳號、scope 或時間窗。只回傳觀測餘額、來源種類、量測與重置時間、時效、座席和計費種類。未綁定的 Dot、Claude Duet 或 Grok Bot 仍各顯示一張未知卡，沒有預設工作區、計費種類或數值。每張已設定的卡可提供最多八個私有時間窗 ID 的 `windowLabels` 對照，只接受 `five_hour`、`daily`、`weekly` 和 `monthly`。未指定的時間窗依序編號。回應中沒有原始 ID 或來源備註。值是觀測證據，過期值仍標為已過期。

額度支線只等待有限時間，每張卡同時最多一個讀取。無資料、授權拒絕、逾時或 quota 表不可用時，額度卡顯示未知，會議與任務仍可讀回。PG 測試透過既有入庫介面建立不同帳號與來源的合成讀數，再暫時移走 quota 表驗證局部失效，同一 listener 的會議和任務應正常。獨立 PG runner 另需 `schema/office-quota-postgres.sql`、`src/office-quota-pg.mjs` 與 `src/office-quota-model.mjs`。現有 runtime 和 Docker 配置維持原接線，尚未啟用額度。
