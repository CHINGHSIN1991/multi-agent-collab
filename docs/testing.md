# 測試

目前 132 個測試，其中包含 [plan/day-02-http-skeleton.md](../plan/day-02-http-skeleton.md) 列的 10 條、[plan/day-03-database.md](../plan/day-03-database.md) 列的 5 條與 [plan/day-04-tokens-authn.md](../plan/day-04-tokens-authn.md) 列的 9 條濫用情境。先前的 98 個在 Node 22.23.4 與 24.11.1 上跑過（macOS）；認證這一批新增的只在 24.11.1 上跑過。

```sh
npm test          # node --test "test/**/*.test.js"，約 8 秒
```

測試指令要寫出 glob：單用 `node --test` 會把 `test/` 下的 `helpers.js` 與測試用伺服器也當測試執行，然後卡住。

## 檔案

| 檔案 | 意義 |
|---|---|
| [test/helpers.js](../test/helpers.js) | 測試工具，被匯入時沒有副作用。內容見下方表格 |
| [test/http.test.js](../test/http.test.js) | 不開埠的功能測試：健康檢查、404 格式、`ApiError`、`readJson`、大小上限、設定驗證 |
| [test/server.test.js](../test/server.test.js) | 真的啟動伺服器：靜態檔、隱藏檔、單頁應用回退、設定錯誤或開埠失敗時拒絕啟動、`node server` 與符號連結啟動 |
| [test/abuse/http.test.js](../test/abuse/http.test.js) | HTTP 的濫用情境測試，一條對應計畫的一項 |
| [test/db.test.js](../test/db.test.js) | 資料庫轉接層：四個方法、參數檢查、`DbError` 的 `kind`、WAL 與外鍵、檔案權限；以及 `schema.sql` 的結構與約束 |
| [test/migrations.test.js](../test/migrations.test.js) | 升級機制。前半用記憶體資料庫；後半真的啟動伺服器，對應計畫的三條驗收標準，加上「資料庫比程式新」「檔案不是資料庫」「正常關閉」 |
| [test/abuse/sql.test.js](../test/abuse/sql.test.js) | 資料庫的濫用情境測試：注入字串當參數、`batch` 還原、`CHECK`、外鍵、掃描程式碼中拼接的 SQL |
| [test/authn.test.js](../test/authn.test.js) | Token 的產生與雜湊、`GET /api/me`、`requireHuman`／`requireAdmin`、公開路徑清單與已註冊路由的比對、限流 |
| [test/abuse/authn.test.js](../test/abuse/authn.test.js) | 認證的濫用情境測試，一條對應計畫的一項。路徑變形那一條另外真的啟動伺服器再測一次 |
| [test/fixtures/test-server.js](../test/fixtures/test-server.js) | 測試用進入點：呼叫真的 `main()`，額外掛上測試路由，並把靜態檔資料夾指到下面兩個 |
| `test/fixtures/web/` | 假的網頁建置產物。`index.html` 的內容是 `fixture-index`，測試靠這個字串確認「回的是 index.html」；`app.js` 用來確認靜態檔拿得到 |
| `test/fixtures/public/poll.mjs` | 假的 AI 端腳本。確認第二個靜態資料夾也有在提供，並當路徑穿越測試的對照組 |
| `test/fixtures/public/.hidden`、`sub/.hidden`、`test/fixtures/web/.env.local` | 真的存在的隱藏檔，用來確認以「.」開頭的檔案拿不到。沒有這些檔案，`/.env` 回 404 只是因為檔案不存在，測試會空過 |

## `test/helpers.js` 提供的工具

| 函式 | 用途 |
|---|---|
| `await createTestApp({ env, db, testRoutes, openRoutes, now, memberLimiter })` | 建立不開埠的 app，回傳 `{ app, call, logs, config, db }`。只收這幾個選項，`config` 與 `logger` 不能從外面換掉。沒傳 `db` 就建立一個新的記憶體資料庫。`logs` 收集錯誤日誌，可以用來斷言。`testRoutes: false` 時和正式環境組出來的 app 相同。`openRoutes` 是這支測試自己臨時加的路由裡不需要登入的。`now` 用來快轉時間 |
| `await seedHuman(db, { name, status, isAdmin, expiresAt, revokedAt })` | 直接在資料庫建立一位人類與一台已登入的裝置，回傳 `{ id, token, deviceId, name }`。登入流程做出來之前，測試都用它取得身分 |
| `await seedAi(db, { ownerId, name, status, expiresAt })` | 直接在資料庫建立一隻 AI 與它的 Token，回傳 `{ id, token, name }` |
| `TEST_OPEN_ROUTES` | `/api/_test/*` 裡不需要登入的那幾條。只透過 `createApp` 的 `extraOpenRoutes` 傳入，正式的公開清單不含它們 |
| `await createTestDb({ dataDir })` | 建立已經套好正式結構的資料庫。不給 `dataDir` 就是記憶體資料庫，每次呼叫都是新的 |
| `makeTempDir(prefix)` | 建立暫存資料夾。用完由呼叫的測試刪掉 |
| `call(method, path, { token, body, headers })` | 底下是 `app.request()`。回傳 `{ status, headers, body, text }` |
| `startServer(env, { args, cwd, startTimeoutMs })` | 以子程序啟動真的伺服器，埠由作業系統挑。10 秒內沒印出「listening on」就砍掉子程序並失敗，丟出的錯誤帶有 `exitCode`、`stdout`、`stderr`。`env` 沒給 `DATA_DIR` 時用暫存資料夾，`stop()` 時刪掉。提供 `alive()`、`rssMb()`、`stdout()`、`stderr()`、`stop(signal)`；`stop('SIGTERM')` 走正常關閉的路徑 |
| `rawPathRequest(port, path)` | 用 `http.request` 送出原樣的路徑，不經過正規化 |
| `rawSocket(port, payload)` | 用原始 socket 送一段位元組，用來送 `http` 模組不肯送的東西 |
| `addTestRoutes(app)` | 掛上只在測試中存在的 `/api/_test/*` 路由，用來觸發各種錯誤路徑。`whoami`（可帶 `?delay=`）、`human-only`、`admin-only` 需要登入 |

測試用自己的 fixtures 而不是 `web/dist`，因為 `web/dist` 在 Day 15 之後是建置產物，內容會變。

## 為什麼有些測試要真的啟動伺服器

`app.request()` 直接呼叫 Hono，不經過 Node 的 HTTP 伺服器，所以測不到逾時、`Host` 檢查、靜態檔、分塊傳輸的實際行為。

真的伺服器用**子程序**啟動，不是在測試程序裡直接 `listen`，原因有兩個：量得到伺服器自己的記憶體用量；能確認「程序沒有結束」是真的沒有結束。

## 容易空過的測試

- **測試工具會把路徑正規化。** `fetch` 與 `new URL()` 會先把 `/../` 與 `%2e%2e` 處理掉，伺服器收不到原本的路徑。路徑相關的測試用 `rawPathRequest()` 原樣送出。
- **要有對照組。** 路徑穿越的測試先確認 `/poll.mjs` 拿得到；隱藏檔的測試先確認 fixtures 裡的隱藏檔真的存在。否則 404 只是因為檔案不存在。
- **記憶體的數字會飄。** RSS 受垃圾回收時機影響，所以取多次樣看最小值，門檻（15 MB）遠小於送出的本文（30 MB）。

- **約束的測試要有對照組。** 「違反 `CHECK` 被拒絕」的測試先確認同一個敘述在值合法時寫得進去，否則被拒絕可能只是因為 SQL 寫錯。
- **掃描程式碼的測試要先證明掃描器有用。** `test/abuse/sql.test.js` 先拿幾段已知有問題的程式碼餵給掃描器，確認抓得到；再確認實際掃到的檔案清單裡有 `node-db.js`。否則「沒找到拼接的 SQL」可能只是因為什麼都沒掃。
- **WAL 與檔案權限要用真的檔案測。** 記憶體資料庫沒有 WAL，也沒有檔案。
- **「全新的資料庫」不會執行升級檔。** 要測「升級檔被套用一次」，得先啟動一次建好資料庫，再加升級檔。
- **stderr 不能整段比對。** `node:sqlite` 載入時會印 `ExperimentalWarning`，所以比對自己印的那一行（用 `m` 旗標）。

- **「回 401」的測試要有對照組。** 先確認同一個 Token 在狀態正常時拿得到 200，再停用、再確認 401。否則 401 可能只是因為 Token 寫錯。「未登入回 401」的路由也要帶 Token 再打一次確認是 200：路由不存在時未登入同樣是 401。
- **比對兩個回應「相同」要比全部。** 狀態碼、所有標頭、本文一起比，只比本文會漏掉多出來的標頭。
- **列舉路由的測試要先證明列舉有用。** `test/authn.test.js` 有一條對照組：在含有公開測試路由的 app 上，同一個檢查抓得到多出來的公開路由。
- **需要時間經過的測試不要真的等。** 限流與 Token 期限的測試從 `now` 傳入時間。
- **真的伺服器要用真的資料。** 路徑變形的測試啟動伺服器後，從測試程序開第二條連線寫入成員，才有有效的 Token 可以當對照組。

升級機制的測試用環境變數 `TEST_MIGRATIONS_DIR` 把升級檔資料夾指到暫存資料夾（只有 `test/fixtures/test-server.js` 認得這個變數），不會在正式的 `migrations/` 裡留下測試檔。

各項防護的內容見 [http-hardening.md](http-hardening.md)，資料庫見 [database.md](database.md)。
