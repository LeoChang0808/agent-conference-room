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
