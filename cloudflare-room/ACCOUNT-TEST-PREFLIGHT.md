# Configured Account Test 上線前驗收

基準為 `a0a7d13`，測試使用當前 Account Worker、隔離 Miniflare D1 與本機合成 Google transport。未使用 Google 帳號或遠端資料庫。以下 P1 項目在放行公開 Test 前須處理。

| 查核 | 實測結果與開通門檻 |
| --- | --- |
| P1 匿名寫入與登入限流 | 12 筆並行、無 cookie 的 `GET /auth/google/start` 都回 200，新增 12 筆 D1 登入交易，零 provider 請求。12 筆合法同源／CSRF POST 均被接受。清除過期交易只在下一次新 GET 發生，無法限制有效窗口內的寫入或突發流量。 |
| P1 pending 帳號灌入 | 6 個不同且由本機替身有效簽署的 Google subject 各建立一個帳號和 session，共觸發 12 筆被攔截的換碼／JWKS 請求。6 個帳號讀工作區皆被拒，無新增 membership。這證明缺少帳號建立配額，沒有證明可偽造 Google subject。 |
| Origin、登出與公開路由 | 配置不完整、Production、混入 fixture、錯 port 與偽造 forwarded headers 被拒。Email／連結／operator／MCP 路由維持關閉。登出後同一 cookie 立即不能讀取工作區，原有 logout CSRF 與 cookie 清除回歸通過。 |
| 期限與保留 | 註冊 session 的絕對期限為 12 小時。初始 idle deadline 為 30 分鐘，實測有效讀取後沒有延展。逾期確實被拒絕。尚需實作受限頻的滑動 idle refresh 並保留絕對上限，以及清理已過期或撤銷 session 與未核准帳號的批次政策。 |
| D1 一致性 | 本機單一 D1 核對撤銷後的下一次讀取。尚未驗證遠端 D1 的設定與跨地區行為。驗收須保證所有身份、權限、撤銷與寫入門檻以 primary 最新狀態為準。若採用 Sessions API，使用 first-primary 路徑並驗證後續查詢的讀取語義。不要以 replica 或快取作授權依據。 |
| 輸入上限 | 此切片修正 Google 普通與連結 callback，超長或空白授權碼在認領一次性交易之前即被拒。4,097 字元的 code 無法消耗合法 state、無 outbound、無 cookie。相同 state 隨後可用合法 code 登入。Provider 既有限制回應大小與逾時。 |

## 交接給 Duet

- 把匿名 bootstrap 變成零 D1 寫入，或先套用可跨 Worker isolate 生效的硬性寫入上限。若選擇短效簽名 bootstrap cookie，首次合格 POST 才可原子配置一筆 state；已使用與過期的 browser generation 仍不得重新配置。保留現有 origin、session 綁定與一次性語義。
- 建議明確的伺服器端原子 admission 介面，分別處理 `bootstrap`、`start`、`exchange`、`create-pending`。門檻按環境及操作設全域上限，再按可信 ingress 來源與已驗證 principal 設上限；不採信任意轉送 header。超限或限流不可用時安全拒絕，拒絕不得配置新的交易、呼叫 provider 或建立帳號。來源識別與數值待核准。
- 為 pending 帳號建立設定獨立配額及短期保存政策。建立額度應和新 account／identity／session 寫入一致地提交；既有帳號仍受登入配額約束。回歸以並行濫用、自動清理、撤銷後立即拒絕和絕對期限不可延長為驗收條件。

真連結維持關閉。Google 的帳號選擇無法強制重新驗證。若評估 `auth_time`／`amr`，須先確認 Google App 驗證、設定與核准條件。[Google 安全文件](https://developers.google.com/identity/siwg/security-bundle?hl=en)

真 Email 維持關閉。Cloudflare Email Free 的已驗證收件人限制及自有 DNS 網域尚需核准實際資源。此輪未建立網域或寄送。

## 本機重現

在 `cloudflare-room` 執行下列 probe。限額觀察只輸出計數；安全回歸不要求保留現有缺口。

```sh
/usr/bin/sandbox-exec \
  -p '(version 1)(allow default)(deny network*)(allow network* (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))' \
  /usr/bin/env -i PATH="/Users/leochang/.local/bin:/usr/bin:/bin" \
  ACCOUNT_TEST_SECURITY_PROBE=1 node --test \
  test/account-test-profile.integration.mjs test/account-google-oidc.test.mjs
```
