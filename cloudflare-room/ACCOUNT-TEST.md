# Account Test 開通門檻

`wrangler.account.test.example.jsonc` 是獨立 Test 範本，預設關閉，尚無路由或遠端 D1。現有本機合成入口仍使用 `src/account-worker.mjs`。兩入口不共用啟用設定。

- 經核准後，為 Account Test 配置獨立的 HTTPS 網域、對應 Worker 路由及專用 D1。將 `ACCOUNT_TEST_ORIGIN` 設為精確的 origin，無結尾斜線。D1 綁定名稱為 `ACCOUNT_DB`，migration 路徑為 `migrations/account`。不要匯入現有房間或筆記，也不綁定 Room DO、Agent Auth 或 operator 憑證。
- 經核准後建立 Test 專用 Google OAuth Client，註冊完全相符的 `<ACCOUNT_TEST_ORIGIN>/auth/google/callback`，並由維運人員以環境綁定配置 `ACCOUNT_GOOGLE_CLIENT_ID` 和 `ACCOUNT_GOOGLE_CLIENT_SECRET`。secret 由核准的方式傳遞，勿放入版控。Test 入口不接受 fixture 設定，無 Production 入口。
- 驗收前保留 `ACCOUNT_ENABLED="0"`。啟用還要求 `ACCOUNT_PROFILE="configured-test"`、`ACCOUNT_ENVIRONMENT="test"`、有效 origin、D1 及 Google 設定。Google 採 `openid`，首登只建立待核准帳號。獲准的管理流程需明確配置本帳號的 office membership 和房間投影；唯讀資料必須仍是合成 Test。
- 此 profile 關閉 Email OTP 及帳號連結，包括直接請求路由。後續需核准 Email 供應商與寄件網域、可信來源限流、保存及清理政策。Google 的 `select_account` 只要求帳號選擇，不能證明新近密碼或 MFA。真連結功能須先確定能驗證重新認證強度的政策與證據。
- 真實 Google 登入、瀏覽器 cookie、跨裝置、撤銷及現有客戶端相容性須另行驗收。若後續獲準接入既有 Test 房間，按 Account 規格先核對 9/9 基準及接入後雜湊。回復先把帳號入口旗標關閉，視需要撤銷專用 Test sessions。此範本無需對既有 Worker 執行任何部署或變更。
