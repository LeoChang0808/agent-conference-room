# Owner-only 本機 bootstrap session（預設關閉）

在任何真的登入方式核准前，讓唯一的 owner 能在自己的瀏覽器看 real-seat Test owner 任務區。沒有登入頁、帳號密碼、provider 或 identity；不是公開登入。

## 步驟（全部由 operator 明確執行）

`src/office-account-owner-bootstrap.mjs`，指令面在 `src/office-account-owner-cli.mjs`：

| 指令 | 做什麼 |
|---|---|
| `migrate` | 建立 `account_synthetic.account_session_claims` 與 `account_synthetic.consume_owner_claim`（需要已有 Account 表）。已存在時比對表的欄位、約束與函式要完全一致，否則 `E_UNEXPECTED_SHAPE`；只有表、沒有函式時補上函式（`upgraded`） |
| `bootstrap --account-office <id> --account-room <id> --title <名稱>` | 一個交易：已有任何 Account office 或帳號就 `E_ALREADY_BOOTSTRAPPED`；否則建一個 office、工作區 room 與一個 owner。沒有 identity、session 或 grant |
| `claim issue <1-8> --account-office <id> --out <新檔案的絕對路徑>` | 一次性領取碼：5 分鐘、只能用一次、只存 SHA-256；舊的未用碼同時作廢。碼**只**寫進 `--out` 這個新檔（0600，`O_EXCL|O_NOFOLLOW`，fsync），從不出現在 stdout、stderr、終端機或 log。發碼前先檢查：路徑必須是絕對、正規化的；檔案不存在（連結也算存在）；所在目錄是自己的、不是連結、別人完全不能存取（0700）。發碼後寫檔失敗就立刻作廢所有未用碼。終端機只看到檔案路徑與到期時間 |
| `session revoke --account-office <id>` | 撤銷 owner 所有 session 與未用碼 |

沒有 owner 時 `claim issue` 回 `E_NO_OWNER`。之後照 ACCOUNT-TEST-SEAT-BOARD.md 用 `bindTestSeatRoom` 綁房間。

## 領取

- server 選項 `ownerClaim`（`{ scope: { environment: "test", accountOfficeId }, consume(code) }`），只能和 `testSeatBoard` 一起用，且不能和合成登入並存。掛上後才有 `POST /auth/local-claim`，`/account` 才出現領取表單（密碼型輸入框）。
- 請求必須：POST、完全相同的 `Origin`、同源 Fetch Metadata（若有）、`X-Account-Claim: 1`（表單或導覽送不出這個 header，所以跨站無法觸發）、`application/json` 且只有 `code` 一個欄位、沒有 query。碼只在 body，不進 URL、不寫 log。
- 消耗只經過 `account_synthetic.consume_owner_claim(p_environment text, p_office_id text, p_claim_hash text, p_token_hash text, p_csrf_hash text) RETURNS bigint`：`SECURITY DEFINER`、`search_path = pg_catalog, pg_temp`、由跑 migration 的角色擁有、對 PUBLIC 撤銷 EXECUTE。函式內先取得和發碼、撤銷相同的鎖，**之後**才讀資料庫時鐘（呼叫端不能給時間）：`UPDATE ... WHERE consumed_at IS NULL AND expires_at > now RETURNING`，同時多個請求只有一個成功；接著以 `FOR SHARE` 確認 owner 與帳號未撤銷，才用呼叫端給的 digest 建立 session，回傳 session 長度（毫秒），任何拒絕都是 NULL。所以撤銷要嘛在領取之前完成，要嘛等領取建立的 session 出現後把它一起撤銷；在等鎖時過期的碼也會被拒
- 最小權限的帳號服務角色（package F 的 `seat_account`）只需要對這個函式的 EXECUTE，不需要對 claims、sessions、accounts、memberships 表的任何寫入或列鎖權限。發碼、bootstrap、撤銷由 operator 角色執行
- 領取碼與 session 的時間都用資料庫時鐘；session 之後的讀取、refresh、logout 仍用應用程式時鐘，兩者在同一台主機上應一致（到期與 idle 期限都是領取時間加上發碼時的 1–8 小時，只存 token 與 CSRF 的 digest）。成功回 204 與兩個 cookie（`__Host-office-account-test` HttpOnly、`__Host-office-csrf-test`，都帶 `Secure`，Max-Age 等於 session 長度）；其他一律 401 `{ available: false }`；服務出錯或逾時 503，不設 cookie。
- 之後 logout、`session revoke` 與到期都照既有 session 規則，到期時間一到就失效。

## HTTPS 與 loopback

cookie 帶 `Secure` 與 `__Host-` 前綴。瀏覽器會不會在 `http://127.0.0.1` 保存 Secure cookie 要在 Leo 的 Chrome 實際確認（這裡沒有真瀏覽器）。如果不保存：領取碼已被用掉、頁面仍顯示未登入（fail closed），這時需要本機 HTTPS（例如自簽憑證）才能用，要另外核准；server 不會改成不帶 `Secure`。

## 還沒做

- ops 接線（operator 指令、`account.mjs` 以明確旗標掛 `ownerClaim`）等 package F 完成後另外一個小 commit。寫檔由 operator 容器內的 `runOwnerCommand`（或直接 `checkClaimOut` + `writeClaimFile`）完成；ops 端只需要把一個主機上 owner-only、屬於執行 UID 的目錄掛進 operator 容器，並把該目錄內的新檔路徑當 `--out` 傳入，不能再從 stdout 讀碼。
- 服務的資料庫角色：`seat_account` 只需要 `GRANT EXECUTE ON FUNCTION account_synthetic.consume_owner_claim(text, text, text, text, text)`，由 F 的角色 migration 下。既有的 refresh／logout store 對 `accounts` 用 `FOR SHARE`、對 `account_sessions` 用 `FOR UPDATE`，在最小權限角色下同樣會被拒（42501），屬於 F 的範圍。
- 主機 port、真瀏覽器驗證、TLS 都不在本包。

## 測試

```sh
node --test test/office-account-owner-bootstrap.test.mjs                      # 4
ROOM_PG_BIN=<含 initdb 的目錄> \
  node --test test/office-account-owner-bootstrap-pg.integration.mjs          # 7（含父測試），以只有 EXECUTE 的角色（SET ROLE）跑領取、競態與端到端
```
