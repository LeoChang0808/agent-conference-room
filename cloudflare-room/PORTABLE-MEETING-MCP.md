# 可移植合成會議 MCP

`createPortableMeetingMcp` 接收固定的 Test office／room partition、會議服務、可信 context source 與該來源核發的不透明 agent context。呼叫端負責生命週期與 transport，adapter 不啟動 listener。這個切片只在官方 SDK 2.6.0 的 in-memory transport 驗證，不接入現行 HTTP、Cloudflare、OAuth、真帳號或 provider。

| Tool | Scope | Arguments |
| --- | --- | --- |
| `request_access` | `room:read` | `roomId` |
| `get_packet` | `room:read` | `roomId` |
| `submit` | `room:submit` | `roomId`, `phase`, `text` |

工具清單依建連時的 scope 註冊，應在 scope 變更後建立新連線。每次呼叫仍重新檢查 context、scope 及固定分割區，會議交易重新檢查房間內核准、有效期限和撤銷狀態。所有 `roomId` 都須明確提供會議 UUID，與服務的 storage partition ID 分開。舊 `synthetic-v1` 缺省不適用。Schema 拒絕額外欄位，operator 工具不公開。

成功回應維持單段 JSON text。預期的會議拒絕以 MCP tool error 回傳，內部故障使用固定訊息。輸入格式錯誤及未知工具由 SDK 處理。

```sh
node --test test/portable-meeting-mcp.test.mjs
```

從 `cloudflare-room` 執行，沿用專案既有 SDK 與 zod。測試涵蓋 MCP 初始化、列工具、呼叫、權限與雙房隔離，以及合成三輪 9/9。真 PG 上的 MCP transport 尚未驗收。
