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
| 重複 `Host` 檢查 | 沒有 | `node-server.js` 回 400 | 實測發現 Node 不會擋 |
| 非 `Error` 例外的處理 | 沒有 | 第 0 層中介層 | 實測發現會繞過 `onError` |
| `CONNECTIONS_CHECK_INTERVAL_MS` | 沒有 | 新增的設定 | Node 預設 30 秒才檢查一次逾時 |

## 資料庫與升級機制（[plan/day-03-database.md](../plan/day-03-database.md)）

| 項目 | 計畫 | 實際 | 原因 |
|---|---|---|---|
| 轉接層的位置 | `src/db.js` 包裝 `node:sqlite` | 包裝 `node:sqlite` 的程式在根目錄的 `node-db.js`；`src/db.js` 只放介面、參數檢查與 `DbError` | `src/` 不匯入 `node:` 模組（見 [architecture.md](architecture.md)） |
| `src/migrations.js` | 自己讀 `schema.sql` 與升級檔 | SQL 內容由進入點讀好傳進來；讀檔在 `node-db.js` | 同上 |
| 四個方法的回傳值 | 沒有規定 | 全部回傳 Promise | D1 是非同步的，現在不統一，之後要改每一個 handler |
| 型別檢查 | 靠 `CHECK` | 每張表都是 `STRICT`，另外加 `CHECK` | `STRICT` 直接讓資料庫拒絕型別不對的值，不用每個欄位各寫一條 `CHECK` |
| 參數檢查 | 只接受 SQL 字串與參數陣列 | 另外拒絕物件、布林值、`NaN`、含 NUL 的字串、超出 ±(2^53 − 1) 的整數、數量與 `?` 不符的參數、一個字串裡的多個敘述 | 實測發現 `node:sqlite` 對這些情況不報錯，結果與預期不同。見 [database.md](database.md) |
| 可以執行的敘述 | 沒有限制 | 轉接層不收交易控制敘述與 `PRAGMA`、`ATTACH`、`DETACH`、`VACUUM`、`EXPLAIN` | 整個程式共用一條連線；這些敘述會讓 `batch` 的還原失效，或關掉外鍵檢查 |
| `DATA_DIR` 的權限 | 設為 `0700` | 只對新建立的資料夾設 `0700`；既有的資料夾權限太寬就拒絕啟動 | 自動 `chmod` 使用者給的既有路徑，可能把其他人鎖在共用資料夾外面 |
| `DbError` 與 `kind` | 沒有 | 新增 | handler 需要分辨「名稱重複」與其他錯誤，不該解析訊息 |
| 外鍵檢查 | 沒有 | 每個升級檔提交前跑 `PRAGMA foreign_key_check` | 升級檔可以延後外鍵檢查，寫進違反外鍵的資料 |
| 不認得的資料庫 | 沒有 | 有資料表但沒有 `schema_migrations` 時拒絕啟動 | 當成全新的來建表會失敗在一半，當成既有的又沒有紀錄可以比對 |
| `DATA_DIR` 的預設值 | 沒有寫 | 程式所在資料夾的 `data/` | 見 [configuration.md](configuration.md) |
| Node 版本 | 22 | 22.16 以上 | `node:sqlite` 從 22.13 起不用加旗標，但轉接層用到 22.16 才有的 `database.isTransaction` |
| 驗收標準「空的 `DATA_DIR` 啟動後 `schema_migrations` 有紀錄」 | 有紀錄 | 表存在，但目前是空的 | 這張表記的是已套用的升級檔，而 `migrations/` 裡還沒有任何升級檔。測試放了一個假的升級檔來確認「全新的資料庫會把現有升級檔標為已套用」 |
| `createTestApp()` | 同步 | 回傳 Promise | 建立記憶體資料庫要跑升級機制，而它是非同步的 |
| 分塊傳輸的 413 測試 | 一次 | 連線被關掉而沒有回應時最多重試兩次，每次印一行 | 測試檔變多之後，原本就存在的競態開始偶爾出現。見 [known-limitations.md](known-limitations.md) |
| `participants` 的欄位 | 照 SPEC | 只有到 Day 11 會用到的欄位 | 還用不到的欄位等用到那天再用升級檔加，順便實際走一次升級流程 |
