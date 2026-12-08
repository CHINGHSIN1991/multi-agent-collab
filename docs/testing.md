# 測試

目前 281 個測試，其中包含 [plan/day-02-http-skeleton.md](../plan/day-02-http-skeleton.md) 列的 10 條、[plan/day-03-database.md](../plan/day-03-database.md) 列的 5 條、[plan/day-04-tokens-authn.md](../plan/day-04-tokens-authn.md) 列的 9 條、[plan/day-05-password-first-run.md](../plan/day-05-password-first-run.md) 列的 9 條與 [plan/day-06-devices-invites-pairing.md](../plan/day-06-devices-invites-pairing.md) 列的 9 條濫用情境。最早的 98 個在 Node 22.23.4 與 24.11.1 上跑過（macOS）；認證、登入、裝置與邀請配對這幾批新增的只在 24.11.1 上跑過。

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
| [test/password.test.js](../test/password.test.js) | 帳號與密碼的規則、雜湊的格式與參數、同時進行的數量上限、常見密碼清單。其中三條用現行參數（N=2^17）真的算 |
| [test/login.test.js](../test/login.test.js) | `POST /api/auth/password`、稽核紀錄、帳號＋IP 的遞增等待、每個 IP 的上限 |
| [test/first-run.test.js](../test/first-run.test.js) | 設定碼、`POST /api/setup/first-admin`、`ADMIN_PASSWORD` 與強制改帳密。後半真的啟動伺服器，對應計畫的三條驗收標準 |
| [test/abuse/login.test.js](../test/abuse/login.test.js) | 密碼登入與首次設定的濫用情境測試，一條對應計畫的一項 |
| [test/devices.test.js](../test/devices.test.js) | 裝置的標籤、閒置期限與絕對期限、`last_used_at` 的寫入頻率、裝置清單、兩個登出端點、安全通知 |
| [test/invites.test.js](../test/invites.test.js) | 邀請的建立與欄位檢查、四種有效時間、peek、用邀請、重新產生、取消、清單。第一條對應計畫的驗收標準 |
| [test/pairing.test.js](../test/pairing.test.js) | 顯示碼的格式、發起、兩段式確認、領取、期限、數量上限。第一條對應計畫的驗收標準 |
| [test/abuse/session.test.js](../test/abuse/session.test.js) | 裝置、邀請、配對的濫用情境測試，一條對應計畫的一項。預先佔位那一條順便算出寫進威脅模型的機率 |
| [test/audit.test.js](../test/audit.test.js) | 稽核紀錄的寫入檢查、長得像憑證的內容、不會誤判的內容、沒有別的檔案直接寫這張表、查詢與分頁 |
| [test/totp.test.js](../test/totp.test.js) | HOTP 與 TOTP 的 RFC 測試向量、base32、設定與啟用、登入的第二步、備用碼、停用、管理員要有第二因子 |
| [test/recovery.test.js](../test/recovery.test.js) | 重新驗證與它的節流、改密碼、救援連結、救援登入。最後兩條真的執行 `scripts/admin-rescue.js` |
| [test/abuse/recovery.test.js](../test/abuse/recovery.test.js) | 稽核、改密碼、救援、第二因子、重新驗證的濫用情境測試，一條對應計畫的一項 |
| `test/fixtures/schema-baseline.sql` | 第一個升級檔出現之前的 `schema.sql`，原樣留著。`test/migrations.test.js` 用它確認「舊結構加上全部升級檔」等於現在的 `schema.sql`。**不要改它** |
| [test/fixtures/test-server.js](../test/fixtures/test-server.js) | 測試用進入點：呼叫真的 `main()`，額外掛上測試路由，並把靜態檔資料夾指到下面兩個 |
| `test/fixtures/web/` | 假的網頁建置產物。`index.html` 的內容是 `fixture-index`，測試靠這個字串確認「回的是 index.html」；`app.js` 用來確認靜態檔拿得到 |
| `test/fixtures/public/poll.mjs` | 假的 AI 端腳本。確認第二個靜態資料夾也有在提供，並當路徑穿越測試的對照組 |
| `test/fixtures/public/.hidden`、`sub/.hidden`、`test/fixtures/web/.env.local` | 真的存在的隱藏檔，用來確認以「.」開頭的檔案拿不到。沒有這些檔案，`/.env` 回 404 只是因為檔案不存在，測試會空過 |

## `test/helpers.js` 提供的工具

| 函式 | 用途 |
|---|---|
| `await createTestApp({ env, db, testRoutes, openRoutes, now, memberLimiter, passwords, loginThrottle, pairing })` | 建立不開埠的 app，回傳 `{ app, call, logs, config, db, passwords }`。沒傳 `passwords` 就用 `createTestPasswords()`。用戶端 IP 讀 `x-test-ip` 標頭，沒帶就是 `127.0.0.1`。只收這幾個選項，`config` 與 `logger` 不能從外面換掉。沒傳 `db` 就建立一個新的記憶體資料庫。`logs` 收集錯誤日誌，可以用來斷言。`testRoutes: false` 時和正式環境組出來的 app 相同。`openRoutes` 是這支測試自己臨時加的路由裡不需要登入的。`now` 用來快轉時間 |
| `await seedHuman(db, { name, status, isAdmin, at, expiresAt, revokedAt })` | 直接在資料庫建立一位人類與一台已登入的裝置，回傳 `{ id, token, deviceId, name }`。`at` 是成員與裝置的建立時間（預設是真實的現在），`expiresAt` 是裝置的閒置期限（預設是建立後一小時）。需要某個身分、但不是在測登入本身的測試用它 |
| `await seedAi(db, { ownerId, name, status, expiresAt })` | 直接在資料庫建立一隻 AI 與它的 Token，回傳 `{ id, token, name }` |
| `createTestPasswords(options)` | 建立 `{ hasher, policy }`。規則與常見密碼清單和正式環境相同，雜湊用真的 scrypt，但 N=2^10（幾毫秒）。`options` 可以換掉 `kdf`、`params`、`maxConcurrent`、`maxQueue` |
| `countingKdf({ delayMs })` | 包住真的 kdf，回傳 `{ kdf, state }`。`state.calls` 是被呼叫的次數，`state.peak` 是同時進行的最大數量。`delayMs` 讓每次多等一下 |
| `await seedCredentials(db, passwords, { participantId, username, password })` | 替一位已經存在的人類設定帳號與密碼。直接寫資料庫，不經過規則檢查 |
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

- **「沒有算雜湊」要數次數，不要量時間。** 長密碼、被節流擋下的請求、看不懂的雜湊字串，測試都用 `countingKdf()` 斷言 kdf 被呼叫了幾次。
- **「計數是對的」不代表「擋得住」。** 同時送 50 個錯誤密碼的測試除了看計數是 50，還要看實際只有 3 個被拿去驗。只看計數的話，「全部都驗了、計數也都加了」的寫法也會通過。
- **會被別的限制先擋下的測試，測到的是那個限制。** 1 MB 的密碼在本文大小上限就回 413，進不到登入的程式；所以另外用 900 KB 測。同一個 IP 送 100 個登入請求，第 11 個起就被每個 IP 的上限擋下；所以每個請求用不同的 IP，才走得到雜湊的排隊。
- **比回應時間的測試要有對照組。** 「存在與不存在的帳號回應時間相近」的測試讓 kdf 每次多等 30 毫秒，並確認存在的帳號平均超過 25 毫秒：這個量法分得出有沒有算雜湊，「相近」才有意義。
- **「應該拒絕啟動」的測試要處理它真的啟動了的情況。** `startServer()` 成功時要先 `stop()` 再讓斷言失敗，否則子程序留著，整個測試檔不會結束。
- **種子資料的時間要跟著測試的時鐘。** `seedHuman()` 的時間預設從真實時間起算（管理員預設有第二因子，回傳的 `totpSecret` 配合 `totpCode()` 可以算出代碼；`authAt` 預設是建立的時間）；測試把 `now` 固定在別的時間點時要傳 `at`，否則裝置的絕對期限是從另一個時間算的，結果會隨著執行測試的日期改變。會把時間快轉超過一小時的測試還要傳 `expiresAt`，否則種子裝置中途就閒置過期，後面的請求回 401。

- **同時到達的請求要用不同的值才測得到一次性。** 同時用同一條邀請的 20 個請求各用不同的帳號：帳號相同的話，後到的會先撞到「帳號重複」，測到的是唯一約束，不是邀請只能用一次。
- **「全部回應相同」要有一個不同的對照組。** 過期、已取消、已用過的邀請回應相同的測試，在同一個時間點先確認一條有效的邀請看得到；否則「相同」可能只是因為所有邀請都失效了。
- **期限的測試要讓另一個期限不成立。** 「91 天前建立的裝置回 401」把閒置期限設成還有 29 天，401 才一定是絕對期限造成的；另外有一台 89 天前建立的當對照組。
- **「擋掉 UPDATE 與 DELETE」要把每一種改寫的寫法都試過。** 只測 `UPDATE` 與 `DELETE` 的時候，兩個觸發器看起來就夠了。多試了 `INSERT OR REPLACE` 才發現它會先刪再寫，而且不觸發 `DELETE` 的觸發器。
- **「這組憑證什麼都不能做」要列舉，不要挑幾條。** 只通過密碼的登入那一條把 app 註冊的每一條路由都打一次，並用「不帶 Token 也不回 401」分出公開的路由。之後新增的路由自動被檢查到。
- **搜尋「找不到秘密」的測試要先確認收集到了秘密、也找得到該在的東西。** 那一條先斷言收集到 30 個以上，最後用成員 ID 當對照組；否則一個空的清單也會通過。
- **同時送出的登入要用不同的 IP。** 同一個 IP 同時登入 10 次會先撞到每個 IP 的登入上限，拿不到 Token 的請求回的是 401，看起來像是別的問題。
- **改到狀態的敘述要測重複送出。** 登出同一台裝置兩次的測試抓到過一個錯：稽核紀錄的條件寫成「這一台已經登出了」，重複的請求也符合，多寫了一筆。

升級機制的測試用環境變數 `TEST_MIGRATIONS_DIR` 把升級檔資料夾指到暫存資料夾（只有 `test/fixtures/test-server.js` 認得這個變數），不會在正式的 `migrations/` 裡留下測試檔。

各項防護的內容見 [http-hardening.md](http-hardening.md)，資料庫見 [database.md](database.md)。
