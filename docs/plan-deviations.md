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

## Token 與認證（[plan/day-04-tokens-authn.md](../plan/day-04-tokens-authn.md)）

| 項目 | 計畫 | 實際 | 原因 |
|---|---|---|---|
| 公開路徑清單的內容 | 對應 SPEC §5.5 的全部端點 | 只有 `GET /api/health` | 計畫同時要求「不回 401 的路由集合剛好等於清單」，而其他端點還沒做。先列進去的話，之後有人在那個路徑註冊路由就會意外變成公開的。做到那天再加 |
| 中介層怎麼比對公開路徑 | 比對一份「方法＋路徑樣式」的清單 | 清單的格式相同，但比對的對象是 Hono 選出的下一條路由（`matchedRoutes()`），不是請求路徑 | 不寫第二套路徑比對。見 [authentication.md](authentication.md) 的「公開路徑清單」 |
| `/api/` 底下不存在的路徑 | 沒有規定 | 未登入回 401，登入後才回 404 | 預設拒絕的結果。未登入的人分不出哪些路徑存在。原本斷言 404 的三個測試跟著改了 |
| `newToken()` | 沒有參數，沒有前綴 | `newToken(prefix)`，AI Token 以 `ai_` 開頭，裝置登入以 `dv_` 開頭 | 前綴決定查哪張表。AI Token 沒有前綴的話，有 1/64³ 的機率剛好以 `dv_` 開頭而查錯表。SPEC 沒有規定 AI Token 的格式 |
| `hashToken()` | 沒有規定同步或非同步 | 非同步 | `src/` 不匯入 `node:crypto`，Web Crypto 的 `digest()` 是非同步的 |
| 雜湊的格式 | SPEC 寫 `h:` 開頭 | 64 個十六進位字元，沒有前綴 | 欄位名稱已經是 `token_hash`，而且從來不存原文，不需要用前綴區分 |
| 人類的 Token | 沒有寫要不要支援 | 今天就認 `devices` 表的裝置登入，檢查 `revoked_at` 與 `expires_at` | 濫用情境「停用的成員用原本的 Token」需要人類有 Token。閒置期限與絕對期限留給 Day 6 |
| 人類那一列的 `token_hash` | SPEC 當成登入碼 | 不能當 Bearer Token 用 | Day 6 決定不做登入碼。查詢條件寫死 `kind = 'ai'` |
| 限流表滿了怎麼辦 | 只寫「要有大小上限與過期清理」 | 先清過期的，還是滿就丟掉最舊的一項 | 拒絕新的鍵會讓「製造很多鍵」變成擋住所有人的手段。見 [authentication.md](authentication.md) 的「限流」 |
| 限流的設定 | 沒有寫 | 寫死的常數（120 次、60 秒、10,000 個鍵），沒有環境變數 | SPEC §14.2 沒有列對應的環境變數。計數器可以從 `deps.memberLimiter` 換掉 |
| 時間的來源 | 沒有 | `createApp` 收 `deps.now` | 「一分鐘後恢復」與 Token 過期的測試不用真的等 |
| `requireMember(c)` | 沒有 | 新增 | handler 在公開路由上誤用 `c.get('me')` 時回 401，而不是拿到 `undefined` |
| 401 的標頭 | 沒有 | 每個 401 都帶 `WWW-Authenticate: Bearer` | RFC 6750 §3 |
| 單頁應用回退 | 沒有提到 | 不處理任何大小寫的 `/api` | 實測 `/API/me` 會拿到 `index.html` 的 200。它到不了 handler，但計畫要求這類變形不回 200 |
| 測試路由的公開清單 | 沒有 | `createApp` 收 `extraOpenRoutes`，只有測試會傳 | HTTP 骨架的錯誤路徑測試不帶 Token 呼叫 `/api/_test/*`。正式的清單不含它們，列舉路由的測試用沒有測試路由的 app |
| `src/me.js` | 沒有列在產出 | 新增，放 `GET /api/me` | 各功能模組匯出 `register(app, deps)` 的慣例 |
