# 真席位 Test 的拓撲樣板（不可執行的 stub）

`compose.json` 只描述之後的網路分隔，現在不能、也不會啟動任何東西。它是 JSON 格式（Compose 接受），所以測試不需要 YAML 套件就能逐欄檢查。

- **三個網路都是 `internal: true`：** `edge`（gateway）、`core`（gateway 與 runtime）、`db`（runtime 與 PostgreSQL）。gateway 和 PostgreSQL 沒有共用網路。
- **沒有 tunnel：** 沒有 `cloudflared` 服務、token、網域或對外出口。要接 tunnel 時 `edge` 必須改成可以出站，那是另外核准的一步。
- **沒有對外 port：** 任何服務都沒有 `ports`、`expose`、`network_mode` 或主機掛載。
- **全部在 `topology-stub` profile 下、`pull_policy: never`：** gateway 與 runtime 的 image 名稱結尾是 `:unbuilt`，本片沒有建置它們；gateway 的 `AI_OFFICE_GATEWAY_ENABLED` 固定為 `"false"`。
- **PostgreSQL：** 和既有合約測試相同的固定 digest 映像，資料在具名 volume `office-test-pg`。本樣板沒有設定任何資料庫密碼或驗證方式，所以照樣也起不來。

從 repo 根目錄：

```sh
node --test tests/portable-gateway/topology.test.mjs                               # 4
docker compose -f tests/portable-gateway/compose.json --profile topology-stub config  # 只做語法與合併檢查，不建置、不啟動
```
