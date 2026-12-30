# AI 辦公室 Account 規格（S2.5）

狀態為待審查的設計。Leo 已同意在 S2 安全整合完成並驗收後、S3 前加入 Account，支援個人 Google 登入與一般 Email 一次性驗證碼（OTP）登入。首個安全驗收成果是同一位獲准使用者在兩台裝置各自登入，看到同一間合成 Test 房間的唯讀投影。Leo 要的既有工作區跨裝置存取，須另外通過 S3 前的既有 Test 房間唯讀關卡。

## 現況與最小實作

- 本機 [cloud_status.py](../cloud_status.py) 從伺服器端以固定讀操作呼叫 `/operator`。[cloud_operator.py](../cloud_operator.py) 以獨立本機設定執行房間操作和人類筆記操作。瀏覽器沒有 operator secret。
- [Auth Worker](../cloudflare-room/src/auth.mjs) 用 GitHub OAuth 辨識既有擁有者，之後仍須 operator 核准指定 agent 席位的 grant。[MCP Worker](../cloudflare-room/src/mcp.mjs) 驗證 OAuth grant 和環境，再依 scope 提供 `request_access`、`get_packet`、`submit`。`/operator` 另走服務端憑證。
- 建議新增獨立、預設關閉的 Account Worker，從同一 HTTPS origin 提供頁面、登入和 API，使用環境專屬 D1 保存 account、membership、登入交易、session 與合成房間唯讀投影。首版用 seed 產生一間固定 Test 房間，兩台裝置讀同一資料來源及 revision。Account Worker 不綁定現有 Room DO，不呼叫 `/operator`，不持有 operator secret。這份獨立 seed 投影只用於 S2.5A/B 安全驗收，與現有 AI 辦公室共享房間分開。既有房間串接須另行核准並通過下列唯讀驗收。保留既有本機 UI、OAuth、MCP 及 operator 路徑。[Cloudflare bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/)
- 建議以 `GET /api/workspace` 提供允許欄位，例如合成房間名稱、狀態和 revision。伺服器從有效 membership 和已核准的 workspace mapping 解析目標。首版不提供匯出、任意 room lookup、留言或任務寫入。

## Google OIDC 與共用瀏覽器 session

1. 同源 `POST /auth/google/start` 檢查 Origin 和 CSRF。在伺服器產生不可預測的 `state`、`nonce` 和 PKCE verifier，保存與瀏覽器短效登入 cookie、環境、client、固定 callback 綁定的登入交易。採 Authorization Code + PKCE `S256`，只請求 `openid`。不請求 email、profile、離線授權或 Gmail，不查詢 userinfo。回跳僅用預設的站內路徑。[Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect) · [Google Web Server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)
2. `GET /auth/google/callback` 須比對同一瀏覽器的登入 cookie、`state` 和交易期限，並原子消耗交易。重複或並行 callback 最多一個能繼續。用環境專屬 client、伺服器端 secret、原 verifier 及完全相符的 redirect URI 在後端換 code。換碼失敗需重新登入。瀏覽器只走 callback 和乾淨的站內 redirect，不取得 token 或 client secret。不要記錄 callback query、code、token、cookie 或 secret，回應使用 `Cache-Control: no-store` 和 `Referrer-Policy: no-referrer`。[Google Web Server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) · [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
3. 使用已審查且支援 Workers 的 OIDC library，依固定 Google discovery 設定和 JWKS 驗證 `id_token` 簽章、允許的演算法、`iss`、環境專屬 `aud`、`exp` 及本次 `nonce`，必要時驗證 `azp`。金鑰未知或驗證失敗時拒絕登入。僅接受 Google 文件列出的兩種 issuer 字串，驗證後映射為 `https://accounts.google.com`。以正規化 `(iss, sub)` 唯一關聯內部 `accountId`，相同 email 或網域不能關聯帳號或授權。驗證完成後丟棄 Google tokens，保留最少帳號識別欄位。[Google OIDC claims](https://developers.google.com/identity/openid-connect/reference)
4. Google 或 Email 驗證成功後均由同一服務依 account 狀態簽發 session。每次登入生成新的 opaque session ID，伺服器只存其雜湊。用環境專屬 host-only `__Host-` cookie，設定 `Secure`、`HttpOnly`、`SameSite=Lax`、`Path=/`，省略 `Domain`。裝置間共用帳號及 membership，各自持有 session。建議登入交易 5 分鐘、session 閒置 30 分鐘、絕對期限 12 小時，待 Leo 核准。期限和撤銷以伺服器查詢為準。工作區與登入回應皆 `no-store`，不得進共享快取。
5. 同源 `POST /auth/logout` 須通過精確 Origin 與綁定 session 的 CSRF token 驗證，撤銷該 session 並刪除 cookie。撤銷帳號可讓其所有裝置 session 失效，撤銷 membership 後下一次請求即拒絕該 office。授權查詢讀主庫，不使用 replica、快取或 cookie 中的角色作授權。儲存或驗證不可用時拒絕存取。後續所有寫入沿用同源 POST 與 CSRF 檢查。

## Email OTP 與登入方式連結

1. Email 採 passwordless OTP。先移除輸入首尾空白、驗證地址格式，網域統一為小寫 ASCII（國際化網域用 IDNA）。保留 local part 的大小寫、句點與加號等原字元，避免推測供應商的別名規則。只有成功驗證收件權後，才可把正規化地址標為已驗證，並在該環境作為 Email 登入識別。登入成功仍須有效 office membership。
2. 同源 `POST /auth/email/start` 與 `POST /auth/email/verify` 使用 Origin 與 CSRF 驗證。發送入口對已存在、未知、未核准或被個別限流的地址回相同訊息和狀態，並避免可辨識帳號狀態的時間差。驗證失敗也以同樣的泛用回應處理，不透露地址、帳號或 membership 是否存在。
3. 伺服器用安全亂數均勻產生 OTP。伺服器只存帶環境專屬祕密金鑰的 HMAC 驗證摘要，不存明碼，並將 challenge 綁定環境、用途、正規化地址及發起的瀏覽器。使用安全比較與原子條件更新，成功只可消耗一次，並行驗證只允許一筆成功。新碼發出時使同一地址及用途的舊碼失效。建議 8 位數、5 分鐘有效、每個 challenge 最多 5 次錯誤，另按地址、來源與環境限制發送、重發及累積驗證嘗試，重發不重置累積限制。數值待核准。驗證成功發新 session，淘汰原登入交易及暫用 cookie，避免 session fixation。
4. Test、Production 的 OTP 金鑰、challenge store、限流命名空間與寄送設定各自獨立。本機只用合成地址、合成碼與記憶體寄送替身，不使用公司信箱或既有憑證。任何環境都不得在 application log、trace、analytics 或錯誤回應記錄 Email 地址、OTP 或能用來重放的 challenge 資料。
5. Google `(iss, sub)` 與已驗證的 Email 地址為分開的登入識別，均指向內部 `accountId`。兩者共用使用者資料、office membership、RBAC 和 session。即使 Google 顯示同一已驗證地址，也禁止以地址自動關聯或合併。使用者必須已有有效 session，從帳號設定主動發起，針對本次連結重新驗證既有身份與待連結身份（Google OIDC 與 Email OTP 各一次）。將兩份短效、單次使用的證明綁定原 session、環境、帳號和連結交易，通過 CSRF 檢查及資料庫唯一性檢查後原子消耗並建立關聯，再更新 session ID。若新識別已屬另一 account，拒絕連結，不合併帳號或移轉 membership。任何帳號合併政策需另行核准。

## 帳號、租戶與環境

- 建議以 `account`、`office`、`office_membership(officeId, accountId, role, status)` 管理關聯，資源與查詢皆帶 office 範圍。每次由 session 解析 `accountId`，核對當前有效 membership 與目標 room 所屬 office。只回傳獲准資料，外部帳號或猜中的 room ID 都不得取得內容或存在性資訊。
- `owner` 預留管理該 office 成員和角色，`member` 預留經核准的人類留言或特定任務操作，`viewer` 只讀。首版三種角色的工作區能力均為讀取，成員管理走另行核准的受控流程。首次登入可建立無權限的 pending account，由長期識別碼核准首位 owner 與 Test membership，禁止以第一個登入者、email 比對或 email domain 自動授權。
- `user`、`agent`、`operator` 保有獨立身份及授權入口。Google session 不簽發 agent grant，不呼叫 agent MCP 工具或 operator 路徑。現有 GitHub grant 或 operator 憑證也不能取得 Account session。後續若引入人類任務寫入，由新授權檢查按動作核准，保留 `user` actor、office、冪等鍵與版本檢查。
- Test 與 Production 各有 HTTPS origin、Google OAuth client ID/secret、完全相符的 redirect URI、應用信任範圍（Account session issuer/origin）、cookie 名稱/session store、資料庫與部署身分。兩者共用 Google 上游 issuer 值，各自只接受自己的 client audience，且不沿用現有 MCP issuer。啟動時缺失、混用或配置不明即關閉；Production 初期保持關閉。

## 階段與驗收門檻

| 階段 | 可驗收條件 |
| --- | --- |
| S2.5A 本機合成 | 使用 stub OIDC 和合成資料，驗證錯誤簽章、issuer、audience、過期、nonce、state、PKCE、跨瀏覽器 callback、重送和並行換碼、登入失敗與 session fixation。驗證 cookie 屬性、登出、單一與全裝置撤銷、逾期、跨環境 session、跨 origin CSRF、缺席／撤銷 membership 及不可用時拒絕。 |
| S2.5A Email／連結合成 | 使用寄送替身驗證正規化、已知與未知地址回應一致、錯碼與過期、單次使用、重發撤銷、並行重放、寄送／嘗試限流、跨瀏覽器與跨環境拒絕、登出與 session fixation。相同地址無法自動連結，缺少任一新鮮證明、既有 session、CSRF 或遇已綁定身份時均拒絕且資料不變；完成雙方重驗後，兩種登入才取得同一 account 和 membership，皆遵守原 RBAC 與撤銷規則。檢查寄送替身僅接觸合成地址，日誌、trace 與對外回應皆無地址或 OTP。 |
| S2.5B Test 唯讀 | 經 Leo 核准後，用兩台裝置以同一核准 Google 帳號各自登入，看見同一合成房間的相同識別碼與 revision。登出後直接呼叫 API 回 `401`；外部帳號、混用 client／session 或猜測其他 office/room 皆被拒絕且無資料。驗證各角色寫入不可達，檢查頁面、瀏覽器網路和回應無 token、operator secret 或私人欄位。 |
| S2.5B Email OTP 實寄驗收 | 另經 Leo 核准後，只向該 Test 專用且由測試方控制的收件信箱寄送。先核對供應商、寄件網域驗證、送達回報與隱私設定。驗收實際收信與 OTP 登入成功，過期碼及重放均拒絕，寄送與驗證嘗試均受限流，地址和 OTP 不出現在日誌。Google 登入與 Email OTP 分別通過驗收後，再用有效 session 發起連結並重新驗證雙方。兩台裝置各用一種登入方式，須得到同一 account 並讀到同一授權合成房間及 revision。 |
| S2.5 既有 Test 房間唯讀（S3 前） | 經 Leo 另行核准後，以獨立授權的伺服器端唯讀介面投影同一間既有 Test 房間，只提供核准欄位及來源 room ID／revision。兩台裝置須讀到同一既有 room ID 和 revision，並與來源核對。未登入或未獲該 office／房間授權者須被拒絕。Viewer 的瀏覽器與後端均不持有 operator 憑證。接入前後以舊客戶端驗證 MCP 三工具回應及 operator 相容性，並由獲授權的 operator 取得並核對既有 Test 9/9 雜湊。由 Dot 驗收且 Leo 核准後，才標記既有工作區跨裝置驗收完成，再進入 S3。 |
| S2.5C 後續分流 | 另行核准邀請、撤銷、角色管理與每個 user account 的工作區分流。人類留言、任務寫入各自獨立切片，先驗證雙租戶讀寫隔離、作者歸屬、撤權後拒絕及與 S2 的交易／冪等相容，再進入 S3。 |

## 回復、遷移與待核准事項

- 以獨立部署、入口旗標和獨立 DB 上線。回復時先關閉入口、callback 和工作區 API，再撤銷 Account sessions；保留可稽核的 Account 資料，依核准的保存期限處理。既有 Worker/客戶端無須回復。首版只建立新 schema 與合成 seed，不遷舊資料。未來若遷移，先核准備份和隔離演練，檢查帳號關聯衝突、office/room 錯綁及舊寫入仍在發生的風險。遇未能核對的資料即停止，不以 email 合併，不以回滾覆寫新資料。
- 需 Leo 核准 Test/Production 網域及 callback、OAuth consent screen 類型與測試帳號、Google Cloud OAuth Client 建立、初始 owner/membership 核准流程、session 與資料保存政策、Test 資源與啟用範圍。client secret 由獲授權人員放入對應環境的 Worker secrets，禁止透過訊息、Git 或前端傳遞。Production、真實資料、寫入、新 scope 及費用各自再核准。Email 真實寄送另需 Leo 核准郵件供應商、寄件網域驗證（含供應商要求的 DNS 設定）、專用憑證、限流與費用上限、測試收件人及保存政策。核准與驗證前不開啟真實寄送，也不把合成測試當成送達驗收。
- 免費方案可行性待確認。按預估登入量、每次授權的主庫讀取、DB 寫入與保留量，核對 Workers/D1 當前限額、Google OAuth 測試限制與上線條件，再確認資源與費用上限。超限應有可驗收的安全失敗行為，不自動升級。[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

本切片只新增規格，未接入既有房間，未建立 OAuth Client、開通郵件服務、發送外部郵件、讀取個人或公司 Gmail、收集憑證、動用既有 Test/Production 資料、修改 runtime、部署或付費。
