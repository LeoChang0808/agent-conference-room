# 暫時性的 owner 本機 bootstrap session（計畫）

> 已實作的是選項 B（一次性本機領取碼）：程式在 `cloudflare-room/ACCOUNT-OWNER-BOOTSTRAP.md`（package E），runtime 接線見 README「Owner 本機領取」（package H）。指令名稱與本計畫不同：`owner bootstrap`、`owner claim issue`、`owner session revoke`。以下保留原始計畫。

目的：在任何真的登入方式（Google、Email）核准之前，讓唯一的 owner（Leo）能在自己電腦的瀏覽器看 owner 任務區。這不是假的登入，也不是公開登入：沒有登入頁、沒有帳號密碼、沒有 provider，任何網路上的人都碰不到。本文件只是計畫，程式裡沒有任何一步；每一步都要先核准。

## 目前的狀態

- `account` 服務預設關閉，只綁容器內 127.0.0.1，沒有任何登入路由。
- `account bind` 需要已存在的 Account office；這個包不建立帳號、office、membership 或 session。
- 所以現在沒有任何瀏覽器能拿到 session，任務區只會顯示「無法確認」。

## 建議做法

1. **建立唯一 owner（一次）**：新 operator 指令 `account owner-bootstrap --account-office <id> --account-room <id> --title <名稱>`，在一個交易裡建立 Account office、工作區 projection 與 mapping、一個本機帳號和它的 owner membership。已有任何 office 或帳號就拒絕。不建立任何 identity 列（沒有 Google／Email 連結），所以沒有任何登入方式能對應到它。之後才跑既有的 `account bind`。
2. **發一個短期 session**：`account session issue --hours <1-8> --out <新檔案的絕對路徑>`。隨機 43 字 cookie 與 CSRF，只把 SHA-256 存進 `account_sessions`（到期與 idle 期限都是發出時間加上指定時數）。cookie 只寫一次到 `--out`（0600，`O_EXCL|O_NOFOLLOW`，目錄必須是自己的、別人不能寫），和 `seat issue` 的 bearer 走同一條路：operator 容器 Docker logging 關閉，終端機不顯示。`account session revoke` 撤銷這個 owner 的所有 session。
3. **只開到主機 loopback**：目前 server 只綁容器內 127.0.0.1，主機也連不到。要讓主機瀏覽器看到，必須改成在容器介面聽、compose 加 `127.0.0.1:<主機 port>:8090`，並讓 Host 檢查接受那個主機 port。這是新的對外暴露（只到本機 loopback），要單獨核准。
4. **把 cookie 放進瀏覽器**，兩個選項擇一，都要核准：
   - A（沒有新路由）：使用者自己在 DevTools 加 cookie。麻煩，但 server 不多任何入口。
   - B（一次性本機領取）：`--out` 檔裡放一次性領取碼（5 分鐘、只能用一次、只存 digest）；只有 loopback 的 `POST /auth/local-claim` 驗證後設 cookie。這等於一條私有的登入路由，風險比 A 高，需要明確同意與測試。
5. **Cookie 與 TLS**：`__Host-` cookie 必須帶 `Secure`。要先在 Leo 的 Chrome 上確認 `http://127.0.0.1` 會保存 Secure cookie；不行的話需要本機 TLS（自簽憑證），這又是另一個核准項。

## 使用前要先核准的事項

1. 建立真實的 owner 帳號紀錄（本機、沒有 identity），以及綁定哪一個 real-seat Test 房間。
2. 套用 `compose.account-enabled.json`，打開 `account` 服務。
3. 發布 `account` 服務到主機 `127.0.0.1`（哪個 port）。
4. cookie 的放法（A 或 B），以及 session 最長時數。
5. 若 Chrome 在 http loopback 不保存 Secure cookie：是否用本機 TLS。
6. 撤銷與關閉程序：`account session revoke`、`account stop`、把 `AI_OFFICE_ACCOUNT_ENABLED` 改回 `"false"`。

## 建議一起做的加固

- `account` 服務目前和 core 一樣用 `seat_test` 這個資料庫使用者。建議另建權限較小的角色：Account 表與綁定表、`room_records` 只讀，`account_sessions` 只能更新 idle 期限與撤銷。這是權限變更，要另外核准，本包沒有做。
- session 不寫任何 log；只保留發出與撤銷的時間。
- 真的登入方式核准後，移除 bootstrap 指令與（若採用）本機領取路由。
