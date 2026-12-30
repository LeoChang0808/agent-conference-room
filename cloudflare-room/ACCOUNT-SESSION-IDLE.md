# Account session idle 延展

## 行為

- 只有 `GET /api/workspace` 成功回傳已核准的合成工作區時，才把 idle deadline 移到 `min(now + 30 分鐘, absolute expiry)`。
- 絕對期限（註冊時起 12 小時）不會被改寫。
- **節流**：新期限比原期限多不到 5 分鐘時不寫；唯一例外是最後一步到達絕對期限。5 分鐘是 fixture 數值，尚未核准。因此最後一次讀取之後，實際 idle 時間介於 25 到 30 分鐘。
- **同一個 batch**：延展的 `UPDATE` 自己重新檢查 session、account 未撤銷且未逾期，以及該房間的 membership、mapping、room。讀取在同一個 batch 內。
- 未登入、未核准、跨房、參數重複、其他方法與路由、logout 之後，都不延展。`UPDATE` 失敗時整個 batch 失敗，回 503。
- `UPDATE` 不寫 `revoked_at`，已撤銷的 session 不會復活。

逾期判斷使用請求進入時的 Worker 時間，與既有的讀取授權相同；在期限前一刻進入的請求可能在期限後才執行。

## 部署門檻（尚未驗證）

只驗證了本機 D1 的語義。啟用遠端 Test 前，需在實際 D1 設定上確認：撤銷 session、account 或 membership 之後，下一次讀取與延展一定讀到最新狀態（primary）。若啟用 read replication 或 Sessions API，授權讀取必須走 `first-primary`，且要另行驗收。

## retention（僅設計，沒有任何刪除程式）

- 可清理：已超過 absolute expiry、已超過 idle deadline，或已撤銷的 session。idle 逾期不能再延展，因此不會復活。
- 清理需在刪除當下重新檢查條件，並先處理參照該 session 的 link 相關列，全部在一個 batch。
- 撤銷紀錄的保留天數、批次大小與觸發方式待核准。帳號的 retention 見 `ACCOUNT-ADMISSION-DESIGN.md`。
