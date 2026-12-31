# 可移植合成會議室

`office-room-meeting-service.mjs` 把原有 `core.mjs` 的會議規則接到 room-v2 transaction port。每個合成 Test 分割區有一筆具範圍封套的 `meeting-state`，並各自持有核心所產生的會議 UUID。外層 office、room 與環境由服務設定決定，操作須帶該筆會議的明確 UUID。沒有舊版缺省房間或資料回退。

受信任的測試程式核發不透明的 operator 與 agent context。只有合成 operator 可初始化、開房、核准、撤銷及關房。Agent 可呼叫 `request_access`、`get_packet`、`submit`，並沿用核心的 scope、grant 時限和房間內二次核准。封套損毀、權限錯誤和核心拒絕讓交易回滾。測試 context 只在原本核發來源存活，重啟後須重新核發。

沿用舊核心的同席重送行為。每階段只接受一次，重送相同文字也回 409。第九份回覆後停在 `awaiting_human`，同輪內容仍不出現在 agent packet 中。

```sh
node --test test/core.test.mjs test/office-room-meeting.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test test/office-room-meeting-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal node --test test/office-room-meeting-pg.integration.mjs
```

讀取時驗證已完成的輪次各有三席、活動輪未滿、未到輪次為空。關房可保留未完成的合法前綴或完整 9/9，所有 grant 都必須已撤銷。同一席最多一個 approved grant。這些是狀態快照與開關房邊界的檢查，無法證明歷史 audit 的每一步都正確或驗出內容一致的資料竄改。

PG 驗收使用私有 Unix socket 的暫時叢集及兩個獨立 pool，預期每種 driver 四個測試（含父測試）。本片預設關閉，尚未接入人類備註、全域 catalog、MCP/OAuth、HTTP、runtime 或現行 Cloudflare 房間。
