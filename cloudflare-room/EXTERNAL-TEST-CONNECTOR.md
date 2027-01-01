# 外部 Test connector：Grok Bot 與 Claude Duet 接上真席位 Test gateway（package C，預設關閉）

這一片只準備「第一次真的外部 Test」需要的最小東西：一個 edge handler、一個 Claude Duet 用的 OAuth 配對前端、一個本機 operator 指令，和一份 tunnel 設定範例。**沒有網域、沒有 tunnel、沒有對外 port、沒有 provider 登入、沒有發任何 grant 或憑證、沒有對 gateway 的外部連線、沒有部署。** 沒有任何 runtime、server、compose 或 Worker 匯入這些檔案。

| 路徑（全部新增） | 內容 |
|---|---|
| `src/office-connector-edge.mjs` | `createConnectorEdge`：exact Host、exact path 白名單，`/mcp` 原封不動交給既有 gateway；可選的 Duet OAuth 配對前端；`sealPairing`／`openPairing`；記憶體與檔案 pairing store |
| `src/office-connector-pairing-cli.mjs` | 本機 operator 指令 `seal`：把已發好的 seat bearer 用一次性配對碼封起來 |
| `test/office-connector-edge.test.mjs` | 24 個離線測試，用真的 `createOfficeMcpGateway` 加假的 seat gate（同一個假 gate 也回答 edge 的 inspect） |
| `../tests/portable-connector-edge/cloudflared-config.example.yml` | tunnel ingress 範例（佔位主機名 `office-test.example.invalid`，無 tunnel ID、無憑證） |

沒有改任何既有檔案；gateway、seat authority、core adapter、`ops/seat-test-runtime/`、account／UI、outbox／worker／wake 都沒動。需要別人改的地方列在最後「需要的既有檔案變更（未做）」。

## 1. Provider 的要求（查了哪些、哪些沒查證）

### Grok Bot

已查證（官方文件）：
- [docs.grok.com/grok-bot/mcp](https://docs.grok.com/grok-bot/mcp)（2026-12-31 版）：遠端用 Streamable HTTP（舊 SSE 只是後備）；認證支援 **OAuth 2.1 + PKCE + refresh token**（預先註冊的 client ID／secret，或 Dynamic Client Registration）、Client ID Metadata Document，以及 **「Static bearer tokens and custom HTTP headers」，透過 custom connector headers 設定**。token 留在 connector 後端，不進 Bot 的電腦。請求從公布的固定 egress IP 發出（頁面連到一份 IP 清單，清單本身我沒讀）。subscriptions／webhooks 尚未支援。
- [docs.grok.com/grok/connectors](https://docs.grok.com/grok/connectors)：在 grok.com/connectors 按 New Connector → Custom，輸入 MCP server URL；server 必須在公開網路上可達。Grok Business／Enterprise 要 team admin 先在 cloud console 佈建。
- [docs.grok.com/grok/connectors/custom-mcp-tunneling](https://docs.grok.com/grok/connectors/custom-mcp-tunneling)：localhost 與私有位址會被拒；Cloudflare Tunnel 可用於 Streamable HTTP；tunnel 只負責可達性，OAuth 或 API key 仍在 Grok 裡完成。

沒查證：Grok Bot 的 MCP client 實際送哪些 header（gateway 的 header 白名單很嚴）、會不會帶 `Origin`、用哪個協定版本、會不會試 `GET /mcp`；OAuth 的 redirect URI 官方沒寫（只有非官方論壇討論）；Leo 的 Grok 方案能不能加 custom connector 與自訂 header。

### Claude Duet

已查證（官方文件）：
- [Get started with Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)：Duet 跑在帳號上，「the memory, skills, and connectors you've set up in Claude are there from your first message」；Pro／Max／Ultra／Team。頁面沒有提 custom connector。
- [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/add-unlisted.md)：Free／Pro／Max／Ultra 在 Customize > Connectors 自己加；Team／Enterprise 由 Owner 加。認證選項：Sign in now／Sign in when needed／No sign-in；OAuth client 可選 Claude 的 CIMD、自動註冊（DCR）或 **Use your own OAuth client（輸入 client ID，secret 可空）**。**Request headers（固定 bearer）是 beta，只開放少數組織**；看不到那一區就是沒有。加好之後不能改認證設定，要刪掉重加。
- [Authentication for connectors](https://claude.com/docs/connectors/building/authentication.md)：同一套認證用在 claude.ai、Desktop、mobile、Claude Code、Cowork。要點：
  - 沒認證時必須回 **401** 並在 `WWW-Authenticate: Bearer resource_metadata="…"` 指向 RFC 9728 protected resource metadata；`resource` 必須等於使用者輸入的 URL（含路徑）；只用 `authorization_servers` 的第一個。
  - authorization server 要有 RFC 8414 metadata；必須支援 **S256 PKCE** 並在 metadata 宣告。
  - hosted apps 的 redirect URI 固定為 **`https://claude.ai/api/mcp/auth_callback`**（Claude Code 用 loopback，不在本設計範圍）。
  - `/token` 必須吃 `application/x-www-form-urlencoded`；discovery／token 端點 10 秒內要回。
  - 只在有 refresh token 時才會主動續期（到期前 5 分鐘，或收到 401 時）；不支援 `client_credentials`。
  - Anthropic 的連線來源是 `160.79.104.0/21`。
- [MCP tunnels](https://claude.com/docs/connectors/mcp-tunnels/overview)：只給 Enterprise（申請制），**不適用** Leo 的帳號，所以 Duet 也需要公開 HTTPS 主機名。

沒查證：Leo 的帳號是否看得到 Request headers；沒有 refresh token 時 Duet 在 token 到期後的實際行為（預期是要求重新連線）；Duet 呼叫 connector 時送的 header、協定版本、會不會試 `GET /mcp`。專案紀錄顯示 Leo 之前確實在 Duet 用過自訂的 Tri-Agent Room Test connector（OAuth），這是過去的實際使用，不是文件。

## 2. 選擇

- **Grok Bot：固定 per-seat bearer header。** `Authorization: Bearer aot_…`，由本機 operator 發（既有 seat authority，最長 24 小時，第一次 Test 建議 2–4 小時），Leo 自己貼進 Grok 的 custom connector header。gateway 一行都不用改，edge 只做 Host／path 白名單。OAuth 前端關閉。
- **Claude Duet：最小 OAuth 配對前端，只給 Claude 席位和 Claude 的 hosted client。** 文件上 Pro／Max 帳號的 custom connector 只有 OAuth 可用（固定 header 是限量 beta），所以 Duet 需要 OAuth。做法刻意縮到最小：
  - **只有一種 client**：一個固定 client ID（Leo 在 Claude 的「Use your own OAuth client」輸入），redirect URI 寫死為 `CLAUDE_HOSTED_REDIRECT_URI`（`https://claude.ai/api/mcp/auth_callback`），設定裡不能換 redirect URI 或 seat（多給欄位就建構失敗）。**沒有 DCR 註冊端點，也不支援 CIMD**（CIMD 需要我們的 server 主動去抓 client 的 URL，是一條外部連線）。Claude Code 的 loopback 與其他任何 redirect 都拒絕。
  - **不在網路上發憑證。** access token 就是 operator 已在本機發好的 Claude 席位 `aot_` bearer。operator 用 `office-connector-pairing-cli.mjs seal` 把它以 AES-256-GCM 封起來，金鑰由一次性配對碼（`aop_` + 128 bit）經 HKDF 導出，AAD 綁定 seat、client ID 和到期時間。記錄裡沒有明文 bearer，也沒有配對碼的 digest；配對碼只印在 operator 終端機一次，Leo 在 consent 頁輸入。
  - **記錄上的 "claude" 不算數，由可信的 seat gate 決定。** edge 注入 core gate 的 `inspect`（與 gateway 用的同一個 client）。發 authorization code 之前、換 token 時，各問一次：必須是現在有效的憑證、`seat === "claude"`、恰好四個 seat scope、帶 gate 自己的到期時間且至少還有 60 秒。不符、撤銷、換發、未知、逾時（`callTimeoutMs`）或 gate 丟錯，一律不發；不小心封進 Dot 或 Grok 的 bearer 會被拒，配對照樣作廢。`expires_in` 用 gate 的到期時間，不用 operator 填的。
  - **scope 不虛報。** 憑證實際有四個 scope，所以授權請求只能不帶 scope 或恰好要這四個（順序不拘）；要更少或多要（例如 `offline_access`）都拒絕。token 回的 `scope` 就是這四個。
  - **配對只能用一次，而且只有一個贏家。** 讀取與消耗在程序內排隊，一次一個；store 的 `consume(id, handle)` 只有在移除的正是剛讀到的那一份時才回 true。檔案 store 先把檔案原子地 rename 到旁邊，再核對 ID、dev、inode、birth time、大小和修改時間；任何一項不同（中途被替換或還原）就回 false，檔案留在旁邊不刪除。消耗過的 ID 記到它到期為止，還原回來的舊配對不會再被接受。兩個同時送出的正確配對碼只有一個拿到 code。
  - 配對最長 15 分鐘；錯誤次數達上限也作廢。authorization code 60 秒、只能用一次（錯的嘗試也會花掉它）。只收 S256。
  - **沒有 refresh token。** 到期或撤銷後，operator 重新 issue、重新 seal，Leo 在 Claude 按 Reconnect。
  - 如果 Leo 的 Claude 帳號其實看得到 Request headers，Duet 也可以改用和 Grok 一樣的固定 header，OAuth 前端保持關閉。

## 3. 路徑與主機白名單

edge 只認一個小寫主機名（沒有 port），`Host` 不符 421；只處理 tunnel edge 用 HTTPS 收到的請求（`X-Forwarded-Proto` 必須是 `https`，否則 400）。路徑一律逐字比對，不解碼，不接受結尾斜線；只有 `GET /authorize` 可以帶 query。其他一律 404。

| 路徑 | 方法 | 階段 1（Grok） | 階段 2（加 Duet） | 處理 |
|---|---|---|---|---|
| `/mcp` | POST、DELETE（GET 由 gateway 回 405） | ✓ | ✓ | 原封不動交給既有 gateway；OAuth 開啟時在 gateway 的 401 加上 `resource_metadata` 指標 |
| `/.well-known/oauth-protected-resource/mcp` | GET | – | ✓ | RFC 9728 metadata：`resource` = `https://<host>/mcp`，唯一的 authorization server = `https://<host>` |
| `/.well-known/oauth-authorization-server` | GET | – | ✓ | RFC 8414 metadata：只有 `code`、`authorization_code`、`S256`、`none`；無註冊端點、無 `offline_access` |
| `/authorize` | GET（帶 query）、POST（表單） | – | ✓ | consent 頁；POST 必須帶本頁的 `Origin`，`Sec-Fetch-Site` 若有必須是 `same-origin` |
| `/token` | POST（form-urlencoded） | – | ✓ | 拒絕帶 `Origin` 或 `Authorization` 的請求 |

consent 頁：CSP `default-src 'none'; form-action 'self' https://claude.ai; frame-ancestors 'none'; base-uri 'none'`，`X-Frame-Options: DENY`，`Referrer-Policy: no-referrer`，無 script、無外部資源、無 cookie。錯的 client ID 或 redirect URI 只顯示錯誤頁，絕不轉址。OAuth 路由另有每分鐘請求上限；`/mcp` 用 gateway 自己的限制。

日誌只有 `{ request, status, reason }`，不含任何 header、query、表單、code、state、bearer 或 body。kill switch 每個請求都讀（丟錯也算開啟），開啟時 503 並清掉所有進行中的授權狀態；`enabled` 與 `oauth.enabled` 都必須恰好是 `true`。

## 4. TLS 與網路

- TLS 在 Cloudflare edge 結束，最低 TLS 1.2、Always Use HTTPS。cloudflared 從主機**往外**連 Cloudflare（QUIC／TLS，port 7844），主機不開任何對外 port、不做路由器轉埠。
- cloudflared 到 edge 是 docker 內部 `edge` 網路上的 HTTP（`http://office-connector-edge:8790`）；範例裡沒有 `noTLSVerify`、不關 HTTP/2、不降級。如果之後改成 origin 也走 TLS，必須用 `caPool` 加 `originServerName`，不能用 `noTLSVerify`。
- ingress 只有一條 hostname + path 正規式規則，其他全部 `http_status:404`（見範例檔，測試會核對正規式和 `EDGE_PATHS` 完全一致）。
- 建議的 Cloudflare WAF 自訂規則（Leo 在自己的 Cloudflare 帳號設定，動作 Block）：
  - 階段 1：`(http.host eq "<HOST>" and http.request.uri.path ne "/mcp")`
  - 階段 2：`(http.host eq "<HOST>" and not http.request.uri.path in {"/mcp" "/authorize" "/token" "/.well-known/oauth-protected-resource/mcp" "/.well-known/oauth-authorization-server"})`
  - 可選的縱深防禦：`/mcp` 與 `/token` 只允許 Anthropic `160.79.104.0/21` 和 Grok 公布的 egress IP。`/authorize` 是 Leo 的瀏覽器開的，不能限 IP。Grok 的 IP 清單我沒有讀，要先確認。
  - 這個主機名要避免 Cloudflare 的 bot 挑戰頁（provider 的伺服器過不了），具體設定未查證。

## 5. 上線步驟（每一步都要 Leo 先核准，見第 7 節）

階段 1，Grok Bot：
1. 接線（別人的程序，見最後一節）：gateway 行程裡用 `createConnectorEdge` 包住 gateway，`allowedHost` 和 `publicHost` 都設成同一個 Test 主機名，`oauth` 不給。edge、gateway 的 enable 旗標仍是 false。
2. Leo 建一個 named tunnel 和一個 Test 主機名，ingress 用範例的階段 1 規則，加上 WAF 規則。
3. operator 在本機 `issue` Grok 席位（例如 4 小時），bearer 只印一次。
4. 打開 gateway 與 edge 旗標、關掉 kill switch、啟動 tunnel。
5. Leo 在 grok.com/connectors 新增 Custom connector：URL `https://<HOST>/mcp`，header `Authorization: Bearer <bearer>`。
6. 由 Dot 建一個無害的 Test 任務指派給 Grok，看 Grok 讀到並回報。記錄第一次請求被拒的原因（header、協定版本、GET），不要臨時放寬。

階段 2，Claude Duet：
1. 選一個 client ID（例如 `aioffice-duet-test`），在 edge 設定 `oauth: { enabled: true, clientId, pairings: createFilePairingStore("<path>"), inspect: coreGateClient.inspect, limits }` 並給 `sleep`；tunnel 換成階段 2 規則和 WAF 規則。**前提：seat gate 的 inspect 要回 `expiresAt`（見第 8 節），否則 edge 一律拒絕、不發 token。**
2. operator `issue` Claude 席位，把 bearer 寫進 0600 檔，然後：
   `node src/office-connector-pairing-cli.mjs seal --client-id <ID> --bearer-file <bearer 檔> --bearer-expires-at <issue 回傳的到期時間 ISO> --out <pairing 檔> --code-out <配對碼檔> --ttl-minutes 10`
   bearer 檔必須是 operator 自己擁有、恰好 0600、只有一個 link、不是符號連結的一般檔；`--out` 所在目錄必須是 operator 擁有且只有 owner 能進（沒有 group/other 權限）。指令絕不覆寫。配對碼只寫進 `--code-out`：一個新建的 0600 檔（O_EXCL、不跟隨符號連結、寫完 fsync 檔案與目錄），所在目錄必須與 `--out` 的目錄完全分離（不可互為父子目錄或符號連結別名），同樣是 operator 擁有且只有 owner 能進；已存在的檔或不安全的目錄一律拒絕。配對碼絕不出現在 stdout、stderr 或 log，終端機只顯示配對碼檔的路徑與到期時間。若 pairing 檔寫入失敗，配對碼檔會被刪掉。配對碼檔不可掛進 edge（edge 若能列出該目錄就拒絕啟動），用完由 operator 自己刪。pairing 檔與目錄也必須由 edge 行程的使用者擁有（同樣的 0600／owner-only 規則），edge 用過就移除它。bearer 檔由 operator 自己刪。指令本身無法判斷 bearer 屬於哪個席位，由 edge 問 gate。
3. Leo 在 Claude 的 Customize > Connectors > Add custom connector：URL `https://<HOST>/mcp`、Sign in now、Use your own OAuth client、輸入 client ID、secret 留空。按 Connect，在 consent 頁輸入配對碼。
4. 由 Dot 建一個 Test 任務指派給 Claude，從 Duet 叫它處理。

撤銷：operator `revoke` 該席，下一個請求就 401（Duet 會要求重新連線，pairing 不在時 consent 頁回 409）。停止：edge／gateway 旗標、kill switch、停掉 tunnel，任一個單獨就夠。

## 6. 風險與缺口

- **Claude connector 是整個帳號共用的**：Leo 的任何 Claude 對話只要開著這個 connector，都以 Claude 席位的身分動作。建議只在 Duet 開啟、其他對話關掉，並維持只有 Test 資料。
- **header 白名單**：gateway 拒絕清單外的 header（400）。provider 實際送的 header 沒查證；第一次連線若被拒，要記下 header 名稱再由 gateway 擁有者改白名單，不在 edge 偷偷刪 header。
- **協定版本**：gateway 只認 `2025-06-18`、`2025-11-25`；client 若要更新的版本，gateway 回 `2025-11-25`，client 接不接受未查證。
- **`GET /mcp`**：gateway 回 405；規格允許，但兩個 client 的實際反應未查證。
- **沒有 refresh token**：每次 bearer 到期（最長 24 小時）Leo 都要重新配對。這是刻意的（不在網路上發憑證），代價是操作次數。
- **OAuth 狀態在單一程序記憶體裡**：多個 edge 實例之間不共享，重啟會清掉進行中的授權（Leo 重按 Connect 即可）。
- **pairing 檔的擺放**：operator 寫、edge 讀和刪，兩邊要共用一個目錄；哪個 volume、哪個 uid，屬於 runtime 擁有者的決定。
- **token 端點不驗證 client secret**（public client + PKCE，這是 Claude 文件對 CIMD／DCR 的預期）。保護來自一次性配對碼、S256、單次 code、exact redirect URI，以及兩次可信 gate 檢查。
- **單一贏家只在一個 edge 程序內加上檔案 rename 保證。** 多個 edge 程序共用同一個 pairing 檔時，rename 仍只讓一個成功；消耗過的 ID 清單不跨程序、重啟就清空（配對本身最長 15 分鐘）。
- **檔案身分比對**靠 dev、inode、birth time、大小、修改時間；不支援 birth time 的檔案系統上，刪掉再寫同內容、同時間、又重用同一 inode 的替換理論上分不出來（ext4、tmpfs 有 birth time）。
- **`X-Forwarded-Proto` 本身不是證明。** edge 只把它當防呆；真正的保證要靠部署讓 tunnel 成為唯一能連到 edge 的對象（第二步的 runtime 接線處理）。
- Grok 的 OAuth 沒有做；官方沒寫 redirect URI，固定 header 已經足夠。
- 沒有做 Dot 自己席位的外部接入（Dot 的執行環境另定）。

## 7. 需要 Leo 核准的事（目前一項都沒做）

1. **Cloudflare**：在你的 Cloudflare 帳號建一個 named tunnel、一個 Test 主機名（DNS 記錄），套用上面的 ingress 與 WAF 規則；要不要加 IP 限制。tunnel token 由你或你指定的人保管。
2. **Grok Bot 席位**：初始化 real-seat Test room，為 Grok 發一張 Test 憑證（建議 2–4 小時），由你自己貼進 Grok 的 custom connector header；確認用的是 Grok Bot 的哪個介面、你的方案能加 custom connector。
3. **Claude Duet 席位**：打開 OAuth 配對前端（新增四條公開路徑與一個 consent 頁），決定 client ID；為 Claude 發一張 Test 憑證並封成配對碼，由你自己在 Claude 加 custom connector 並在 consent 頁輸入。或者，如果你的 Claude 看得到 Request headers，改用固定 header、不開 OAuth。
4. **Connector 使用範圍**：Claude connector 只在 Duet 使用；兩個 connector 都只碰虛構 Test 資料，任務只由 Dot 建。
5. **用量**：provider 呼叫只用各方案內含額度，不另外付費。
6. **停止開關與 checkpoint**：誰持有 kill switch、外部 checkpoint 檔放哪（沿用 real-seat brief 的第 6 項）。
7. **放寬 header 白名單或協定版本**（只有在第一次連線實際被拒時才需要）：屬於 gateway 程式碼的變更，需要另外核准和審查。
8. **seat gate 的 inspect 多回 `expiresAt`**（第 8 節的一行變更）：P1 共用檔，要由擁有者改並審查；Duet 的 OAuth 在這之前一律拒絕。

## 8. 需要的既有檔案變更（未做，交給擁有者）

- **gateway 的執行環境**（`ops/seat-test-runtime/` 或 `tests/portable-seat-topology/` 的 gateway role）：
  ```js
  const gateway = createOfficeMcpGateway({ ...existing, allowedHost: PUBLIC_HOST });
  const edge = createConnectorEdge({ enabled: EDGE_ENABLED === true, killSwitch, publicHost: PUBLIC_HOST, gateway, now, log,
    oauth: DUET_OAUTH_ENABLED === true ? { enabled: true, seat: "claude", clientId, redirectUri: CLAUDE_HOSTED_REDIRECT_URI,
      pairings: createFilePairingStore(PAIRING_PATH), limits: OAUTH_LIMITS } : undefined });
  http.createServer(createGatewayNodeListener(edge, listenerLimits)).listen(8790, "<edge 網路介面>");
  ```
  服務名 `office-connector-edge`，只在 `edge` 網路（加上既有連到 core 的網路），沒有 `ports`。cloudflared 放在停用的 profile、沒有 token。Dockerfile 要多 COPY 兩個新檔。
- **`src/office-mcp-gateway.mjs`**：階段 1、2 都不需要改。只有第一次實測被拒時，才可能要加 header 或協定版本（第 7 節第 7 項）。
- **seat gate 的 `inspect`（`src/office-room-seat-credential.mjs`，P1 的共用檔）**：要多回一個欄位，Duet 才能用。現在回 `{ seat, scopes }`；需要改成
  ```js
  return Object.freeze({ seat: value.seat, scopes: Object.freeze(SEAT_SCOPES.filter(s => value.scopes.includes(s))),
    expiresAt: Math.min(value.expiresAt, grant.expiresAt) });
  ```
  core adapter 與 client 原樣轉傳 `result`，gateway 只看 `seat`、`scopes`，所以其他地方不用動；要補一個測試確認欄位存在且等於兩者較小值。沒改之前 edge 的 OAuth 一律拒絕（fail closed），Grok 的固定 header 不受影響。
- **seat authority／operator CLI**：不需要改；`issue` 已回傳 `expiresAt`，直接給 `seal` 用（只當封裝上限，真正的到期由 gate 決定）。

## 測試

```sh
cd cloudflare-room
node --test test/office-connector-edge.test.mjs   # 24，不需資料庫、套件、網路或 socket
```

涵蓋：並行的同一配對碼只有一個 code、程序內讀取與消耗不重疊、store 輸掉消耗競爭或被還原時 fail closed、Dot／Grok／未知／撤銷／scope 少或多／沒有到期時間／快到期／seat 答錯的 bearer 都拿不到 code、inspect 進行中開 kill switch 或撤銷或換席、inspect 逾時、檔案 store 的權限（0600、owner-only 目錄、硬連結、符號連結）與替換偵測、建構檢查（任意 redirect URI 與 seat 欄位被拒）、預設關閉與 kill switch（不碰 gateway）、Host／HTTPS／路徑白名單（含編碼、斜線、query 變體）、Grok 固定 bearer 經 edge 由真 gateway 開 session、gateway 自己的 Origin／cookie／GET 拒絕仍然有效、OAuth 開啟時 401 的 metadata 指標、兩份 metadata 的確切內容、完整 Duet 配對流程（consent → 302 帶 code/state/iss → PKCE 換 token → 用拿到的 bearer 開 gateway session）、錯誤 client／redirect 不轉址、弱請求（plain、缺 challenge、錯 resource、`offline_access`、重複參數）、CSRF、錯配對碼燒掉 pairing、各種到期、token 端點的 PKCE／client／redirect／grant type／瀏覽器呼叫、速率、封裝與解封、檔案 store 權限與連結、operator 指令、gateway Node listener 服務 edge（含無 body 的瀏覽器 GET）、tunnel 範例的正規式與 `EDGE_PATHS` 一致。

## Dot（ChatGPT）的 OAuth client（package J，預設關閉，只有原始碼）

同一個 edge 可以另外設定一個 Dot 席位的 client，和 Claude 的完全分開。設計依據 `dot-test-oauth-design.md`；OpenAI 端的要求來自 Leo 對 OpenAI 文件的摘要，這裡**沒有重新查證**，也沒有註冊任何 client。

```js
createConnectorEdge({ ..., room: { tenant, officeId, roomId },             // 這個 edge 的 gateway 服務的 Test 房，由 server 決定
  dotOauth: { enabled: true, clientId, redirectUri, pairings, inspect, limits, room: { tenant, officeId, roomId } } })
```

- **client 與 callback 都來自設定。** `redirectUri` 必須是註冊時拿到的確切值（https、沒有 query／fragment／port／userinfo），而且主機必須是 `chatgpt.com` 或 `openai.com`（含子網域）；程式裡沒有寫死任何 OpenAI callback。授權與換 token 時逐字比對。沒有動態註冊、沒有 CIMD、沒有 refresh token。
- **席位、租戶、房間固定在 server 設定。** `dotOauth.room` 必須等於 edge 的 `room`，否則建構失敗。請求裡帶的 `seat`、`tenant`、`room` 參數一律忽略；client ID 決定一切，別的租戶的 client ID 就是未知的 client（400，不轉址）。
- **不共用 Claude 的任何東西。** client ID、pairing store（同一個物件或同一個檔案路徑都拒絕）、封裝記錄（AAD 綁 seat：Claude 的記錄打不開 Dot 的，反之亦然）、authorization code（code 綁定發出它的 client，用另一個 client 的 ID 換就 `invalid_grant`，而且在問 gate 之前就拒絕）。兩個 client 同時設定時 limits 必須相同。
- **可信的 seat 檢查：** 發 code 前與換 token 時，core gate 的 `inspect` 必須回 `seat === "dot"`、恰好四個 scope、`expiresAt` 至少 60 秒後（P1 b70b790 的欄位）。Claude、Grok、operator 的 bearer、撤銷、快到期都拒絕，配對照樣作廢。
- **操作：** `node src/office-dot-pairing-cli.mjs seal --client-id <ID> --bearer-file <Dot bearer 檔> --bearer-expires-at <ISO> --out <私有目錄>/dot-pairing.json --code-out <另一個私有目錄>/dot-code.json`，規則與 Claude 的指令相同（配對碼只寫進檔案），只是記錄封給 seat dot。
- **Claude 行為不變：** `test/office-connector-edge-claude-golden.test.mjs` 用固定的 Claude-only 腳本，比對所有回應與日誌的 SHA-256，數值是在 5c2578e（改動之前）錄下的；原有 24 個 Claude 測試一字未改照樣通過。

未做：`ops/connector-edge/edge.mjs` 的 Dot 環境變數接線；ChatGPT 端是否用 public client（`token_endpoint_auth_methods_supported: ["none"]`）或一定要 client secret、是否送 `resource`、scope 格式，都未驗證；Secure MCP Tunnel 下瀏覽器授權頁怎麼走（設計文件的選項 A）也未定。

```sh
node --test test/office-dot-oauth.test.mjs                   # 7，只用虛構設定
node --test test/office-connector-edge-claude-golden.test.mjs # 1，Claude 逐位元組不變
```
