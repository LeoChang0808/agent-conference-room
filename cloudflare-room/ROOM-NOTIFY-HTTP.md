# 合成通知的 loopback HTTP transport

`createRoomNotificationHttp` 預設關閉。明確啟用後只綁定 `127.0.0.1` 臨時埠，接受固定 `POST /synthetic-notify`。環境、office、room 與收件者在建立時固定，呼叫不能指定目的 URL 或 principal。每個 instance 生成記憶體內的 256-bit HMAC 金鑰，涵蓋固定範圍、方法、路徑和 canonical JSON 的 deliveryId、position、seq、issuedAt 與每次發送新產生的 128-bit nonce。金鑰與簽章不寫入日誌或 URL。HTTP body 上限 512 bytes，不接受 Origin 或非純 JSON，簽章使用固定時間比較。收件端要求時間戳早於五秒期限且不得在未來，並以 nonce 確認請求仍對應本程序進行中的那次送出。同毫秒重送仍有不同 nonce，舊封包無法接手新的 callback。持久去重維持以 deliveryId 為準。

單一房間 worker 可注入 `channel.transport`。HTTP 接收通過驗證後才呼叫 worker 已綁定的 `receive`，由原有交易重查 grant、已提交事件與持久收據。對應 worker 的 lease／abort 仍由既有 callback 管理。直接 fixture `channel.send` 則使用建立時固定的 sink。請把 transport timeout 設在 worker delivery timeout 以內。先停止並等待 worker，再關閉通道，最後才能關閉資料庫 pool。通道關閉禁止開始新的 callback、關閉 HTTP 連線，並最多等待已進入的 callback 一秒。若回 `E_NOTIFY_NOT_DRAINED`，表示交易可能仍在進行。保留 pool，待 callback 結束後可再次等待 `close()`。超時不代表回滾，關閉或取消後也不回成功。

回覆遺失後，重新送同一 deliveryId 只會讀回一份既有 receipt。合法重送仍需當下授權。HTTP 204 只代表合成 sink 成功，沒有 Dot／Claude／Grok 真實喚醒、接受任務或開始執行的證據。此 transport 未接入現行 runtime、provider、MCP 或公開 webhook。

從 `cloudflare-room` 執行：

```sh
node --test test/office-room-notify-http.test.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=pg node --test test/office-room-notify-http-pg.integration.mjs
ROOM_PG_BIN=/usr/lib/postgresql/17/bin ROOM_PG_CLIENT=minimal node --test test/office-room-notify-http-pg.integration.mjs
```

共用案例實際透過 HTTP 送出合成通知，包括錯誤簽章／範圍、過期、撤銷、收據寫入後等到發送端逾時、重送去重、worker marker 和關閉。PG 使用獨立臨時叢集及私有 Unix socket。

另有 loopback 測試以固定時鐘重放前一個封包，驗證同毫秒的新投遞不受影響，且第二個房間及 instance 不會接收舊封包。關閉測試刻意掛住 callback，驗證期限、拒絕新投遞及稍後排空。
