# 合成會議 MCP 的 loopback HTTP transport

`createPortableMeetingMcpHttp` 預設不啟動。明確啟用後，`start()` 在 `127.0.0.1` 臨時埠提供單一路徑 `/mcp`，由官方 MCP SDK Web Standard Streamable HTTP transport 處理協議。支援 JSON POST 和 DELETE 結束 session，GET 回 405，無 SSE 訂閱或續傳。Host 必須是實際 loopback 位置，Origin 若出現必須完全同源。

- 授權 resolver 接收 opaque header，只透過可信 server 設定回傳合成 context。每次 POST／DELETE 依環境、office、房間與 scope 驗證。Session 繫結核發的 context 與 scope，不能單獨授權。撤銷 resolver 的授權立即拒絕新請求；撤銷會議內 grant 由既有交易檢查工具操作。
- 限制單一 JSON 物件、64 KiB body、8 KiB headers、四秒 HTTP 期限、同時 16 個請求和 16 個 session。Session 有五分鐘絕對期限，下一次初始化時回收過期項目。逾時向 resolver 與 SDK 傳遞 abort；已進入交易的工作仍依底層交易規則結束，逾時不等同回滾。
- 新連線須重新完成 SDK 初始化。DELETE 或監聽器關閉清理 session。錯誤使用固定訊息，不回傳 validator 提示或私有例外。正常成功結果保留原工具的 JSON text，以及 SDK 的 JSON-RPC 對應 ID。
- 此入口沒有公開監聽、operator 工具、OAuth、真憑證或 provider。真部署前仍需另行設計真實身分、外部 ingress 與資源治理。

從 `cloudflare-room` 使用現有依賴執行。PG 版本沿用現有臨時叢集 harness，只使用容器內或本機私有 Unix socket。

```sh
node --test test/portable-meeting-mcp-http.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test test/portable-meeting-mcp-http-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal node --test test/portable-meeting-mcp-http-pg.integration.mjs
```

現有 SDK 為 `@modelcontextprotocol/server@2.6.0`、`@modelcontextprotocol/client@2.6.0` 與 `zod@4.6.7`，來源與傳遞依賴見 repo 的 `cloudflare-room/package-lock.json`。獨立 Docker runner 未接入此 transport。
