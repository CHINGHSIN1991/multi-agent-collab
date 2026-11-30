# 與計畫不同的地方

實作和 [plan/](../plan/README.md) 不一致的地方，以及原因。新增項目時在「計畫」一欄標明是哪一天的計畫。

## HTTP 骨架（[plan/day-02-http-skeleton.md](../plan/day-02-http-skeleton.md)）

| 項目 | 計畫 | 實際 | 原因 |
|---|---|---|---|
| 測試指令 | `node --test` | `node --test "test/**/*.test.js"` | 單用 `node --test` 會把 `test/` 下的 `helpers.js` 與測試用伺服器也當測試執行，然後卡住 |
| 單頁應用回退 | 沒有副檔名就回退 | 原始路徑含 `%`、`\`、`//`，有以「.」開頭的段，或最後一段有副檔名，就不回退 | 見 [http-hardening.md](http-hardening.md) 的「單頁應用回退」 |
| 隱藏檔 | 沒有 | 以「.」開頭的檔案不提供 | 見 [http-hardening.md](http-hardening.md) 的「隱藏檔」 |
| 本文上限 | 一個上限（26 MB） | `/api/*` 用 1 MB，26 MB 留給上傳路由 | 見 [http-hardening.md](http-hardening.md) 的「本文大小上限」 |
| 進入點 | `server.js` 一個檔案 | `server.js` 只呼叫 `main()`，程式在 `node-server.js` | `node server` 與符號連結啟動時不會安靜結束 |
| `readJson` | 只處理解析失敗 | 另外要求本文是 JSON 物件 | 本文是 `null` 時，handler 寫 `body.xxx` 會丟例外變成 500 |
| 記憶體資料庫 | `test/helpers.js` 建立 | `db` 目前是 `null` | 資料庫轉接層是 Day 3 的工作 |
| 重複 `Host` 檢查 | 沒有 | `node-server.js` 回 400 | 實測發現 Node 不會擋 |
| 非 `Error` 例外的處理 | 沒有 | 第 0 層中介層 | 實測發現會繞過 `onError` |
| `CONNECTIONS_CHECK_INTERVAL_MS` | 沒有 | 新增的設定 | Node 預設 30 秒才檢查一次逾時 |
