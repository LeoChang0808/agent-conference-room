# Account Email OTP delivery adapter

`src/account-email-delivery.mjs` 把既有的 `deliver({ environment, purpose, email, code })` 介面接到 Cloudflare Email Sending 的 structured binding：`env.EMAIL.send({ to, from, subject, text })`，成功回傳 `messageId`。

**目前沒有任何 Worker 匯入這個模組**，沒有新增 route 或 binding，configured Test 的 Email 與帳號連結仍然關閉。

已核對官方 structured send 介面、回傳的 `messageId` 與 verified destination 綁定設定。驗收只用本機替身，真實 provider 的送達和錯誤回傳仍待測。[Workers Email Sending API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) · [Send bindings](https://developers.cloudflare.com/email-service/configuration/send-bindings/)

## 伺服器端設定

缺少或不合法時一律不寄送。設定在建立 adapter 時讀一次。

| 名稱 | 要求 |
|---|---|
| `ACCOUNT_EMAIL_DELIVERY_ENABLED` | 必須是 `"1"` |
| `ACCOUNT_ENVIRONMENT` | 必須是 `"test"` |
| `ACCOUNT_EMAIL_SENDER` | 單一固定寄件地址 |
| `ACCOUNT_EMAIL_ALLOWED_RECIPIENTS` | 逗號分隔的完整地址，1 到 10 個，不含空白與萬用字元 |
| `EMAIL` | 有 `send` 方法的 binding |

## 行為

- 只接受剛好四個自有字串鍵的呼叫：`environment="test"`、`purpose="login"`、allowlist 內的 `email`、8 位數字 `code`。多任何欄位（含 `cc`、`bcc`、`replyTo`、`from`）就拒絕。
- 收件人比對完全一致，不做大小寫或空白正規化。
- 寄件人、主旨、內文由伺服器固定。
- 只有拿到含非空白字元的字串 `messageId` 才回 `true`。拒收、超額、逾時、例外與異常回傳都回 `false`。
- 每次呼叫最多送一次，不重試，不記錄 OTP、地址或 binding 錯誤。
- 逾時 10 秒（未核准數值）。測試覆寫的期限須是計時器支援範圍內的正整數，否則拒絕寄送。send 無法取消：回 `false` 之後信仍可能被接受並寄到，屆時信中的代碼已失效。

**accepted 不等於進收件匣。** `messageId` 只表示服務接收了請求，之後仍可能退信、延遲或進垃圾郵件。

## 啟用前要另外完成（本切片未做）

1. **OTP 地址 canonicalization**：現有 `canonicalEmail` 只接受 `.invalid`。真地址規則要另定，且要和 allowlist 的寫法一致。
2. **HMAC key**：取代本機 fixture key 的正式 secret、保存與輪換。
3. **限流**：可信 ingress 來源，加上 source、recipient 與總量的原子限流。不可採用任意請求 header。adapter 本身不限制呼叫次數。
4. **真收件驗收**：兩台裝置的真實 inbox 收信並 redeem。
5. **真遠端設定**：寄件網域、DNS、binding 與環境值，需另行核准。
6. **方案限制**：Free 方案只能寄給 verified destination。binding 端另設收件人 allowlist，與本模組的 allowlist 各自把關。
7. **接線**：Worker 匯入、route、以及 configured Test 開關，需另一個切片。
