# Day 2 筆記 — HTTP 骨架、錯誤格式、測試工具

對應計畫：[plan/day-02-http-skeleton.md](../plan/day-02-http-skeleton.md)。這份筆記記錄 Day 2 實際做了什麼、每個檔案的用途，以及過程中確認過的知識點。

## 1. 今天做出了什麼

一個用 Hono 寫的伺服器骨架：能接請求、回 JSON、出錯不會整個當掉，加上之後每天都要用的測試工具。

- 目前唯一的 API 是 `GET /api/health`，回 `{"ok":true}`。
- 所有錯誤回應都是 `{ "error": { "code", "message" } }`。
- 30 個測試在 Node 22 與 24 上通過，其中包含計畫列的 10 條濫用情境。
- 伺服器只有 `hono` 與 `@hono/node-server` 兩個相依套件。

### 怎麼執行

```sh
npm ci            # 只照 package-lock.json 安裝
npm test          # 跑全部測試，約 7 秒
npm start         # 啟動伺服器，預設 http://127.0.0.1:3000
curl localhost:3000/api/health
```

## 2. 架構

一個請求從進來到回應，會依序經過三層：

```
用戶端
  │
  ▼
Node 的 HTTP 伺服器（逾時、Host 檢查）        ← server.js
  │
  ▼
Hono app（大小上限 → 路由 → 錯誤處理）        ← src/app.js
  │
  ├─ /api/* → handler，找不到就回 JSON 的 404
  └─ 其他   → 靜態檔 → 單頁應用回退 → 404     ← server.js 的 mountStatic
```

最重要的切分：**`src/app.js` 只管業務邏輯，`server.js` 只管組裝與啟動。**

`createApp()` 不開埠、不碰檔案系統，資料庫等相依物件由外部傳入。這帶來兩個好處：

- 大部分測試可以用 `app.request()` 直接呼叫，不用真的開埠，跑得快。
- 之後要換執行環境（例如 Cloudflare Workers）時，只要換進入點，`src/` 不用動。

### 中介層的順序

`app.use` 的註冊順序就是執行順序，也就是安全邊界的順序。順序寫在 [src/app.js](../src/app.js) 的註解裡：

| 順序 | 中介層 | 放在這個位置的理由 | 狀態 |
|---|---|---|---|
| 0 | 把非 `Error` 的例外包成 `Error` | 確保所有錯誤都走 `onError` 這一個出口。不是安全邊界 | 已實作 |
| 1 | 請求大小上限 | 之後每一層都可能讀本文，要在任何人讀之前擋掉過大的請求；未認證的請求也要擋 | 已實作 |
| 2 | 安全標頭 | 在認證之前，401、403、429 的回應才會也帶著標頭 | Day 8 |
| 3 | 認證 | 預設拒絕；通過後 `c.set('me', 成員)` | Day 4 |
| 4 | 限流 | 在認證之後，才有成員 ID 可以計數 | Day 4 |
| 5 | handler | | |

## 3. 每個檔案的意義

### 伺服器程式

| 檔案 | 意義 |
|---|---|
| [server.js](../server.js) | 進入點。`start(config)` 建立 app、掛靜態檔、設定逾時並開埠，回傳 Node 的 HTTP 伺服器物件。`main()` 讀設定，不合法就印出原因並以代碼 1 結束。重複 `Host` 標頭的檢查、靜態檔與單頁應用回退（`mountStatic`）也在這裡 |
| [src/app.js](../src/app.js) | `createApp(deps)`：建立 Hono 實例，依固定順序掛中介層與路由。之後每天的功能模組都匯出 `register(app, deps)`，在這裡依序掛上 |
| [src/errors.js](../src/errors.js) | `ApiError(status, code, message, extra)` 與統一的錯誤格式。`onError` 把 `ApiError` 轉成對應的狀態碼，其他例外一律回固定的 500，細節只寫進日誌。`notFound` 把 Hono 預設的純文字 404 換成 JSON |
| [src/http.js](../src/http.js) | `readJson(c)`：包住 `c.req.json()`，解析失敗或本文不是 JSON 物件時回 400 `INVALID_JSON`。所有 handler 都用它讀本文，不直接呼叫 `c.req.json()` |
| [src/config.js](../src/config.js) | `loadConfig(env)`：集中讀環境變數，驗證型別與範圍，不合法就丟 `ConfigError`，不默默改用預設值 |

### 相依套件與安裝設定

| 檔案 | 意義 |
|---|---|
| [package.json](../package.json) | 只列 `hono` 與 `@hono/node-server`，版本寫死（不用 `^`）。`"type": "module"` 表示全專案用 ES 模組 |
| `package-lock.json` | 鎖定實際安裝的版本與雜湊。`npm ci` 只照它安裝，內容對不上就失敗 |
| [.npmrc](../.npmrc) | `ignore-scripts=true`：套件的安裝腳本不執行。`save-exact=true`：之後新增的套件也不帶 `^` |
| [.gitignore](../.gitignore) | 加了 `node_modules/` |

### 測試

| 檔案 | 意義 |
|---|---|
| [test/helpers.js](../test/helpers.js) | 測試工具，被匯入時沒有副作用。內容見下方表格 |
| [test/http.test.js](../test/http.test.js) | 不開埠的功能測試：健康檢查、404 格式、`ApiError`、`readJson`、大小上限、設定驗證 |
| [test/server.test.js](../test/server.test.js) | 真的啟動伺服器：靜態檔、單頁應用回退、設定錯誤時拒絕啟動 |
| [test/abuse/http.test.js](../test/abuse/http.test.js) | 濫用情境測試，對應計畫的每一條 |
| [test/fixtures/test-server.js](../test/fixtures/test-server.js) | 測試用進入點：呼叫真的 `main()`，額外掛上測試路由，並把靜態檔資料夾指到下面兩個 |
| `test/fixtures/web/` | 假的網頁建置產物。`index.html` 的內容是 `fixture-index`，測試靠這個字串確認「回的是 index.html」；`app.js` 用來確認靜態檔拿得到 |
| `test/fixtures/public/poll.mjs` | 假的 AI 端腳本。確認第二個靜態資料夾也有在提供，並當路徑穿越測試的對照組 |

`test/helpers.js` 提供的工具：

| 函式 | 用途 |
|---|---|
| `createTestApp({ env, db })` | 建立不開埠的 app，回傳 `{ app, call, logs, config }`。`logs` 收集錯誤日誌，可以用來斷言 |
| `call(method, path, { token, body, headers })` | 底下是 `app.request()`。回傳 `{ status, headers, body, text }` |
| `startServer(env)` | 以子程序啟動真的伺服器，埠由作業系統挑。提供 `alive()`、`rssMb()`、`stderr()`、`stop()` |
| `rawPathRequest(port, path)` | 用 `http.request` 送出原樣的路徑，不經過正規化 |
| `rawSocket(port, payload)` | 用原始 socket 送一段位元組，用來送 `http` 模組不肯送的東西 |
| `addTestRoutes(app)` | 掛上只在測試中存在的 `/api/_test/*` 路由，用來觸發各種錯誤路徑 |

測試用自己的 fixtures 而不是 `web/dist`，因為 `web/dist` 在 Day 15 之後是建置產物，內容會變。

### 其他

| 檔案 | 意義 |
|---|---|
| `web/dist/index.html` | 計畫要求的測試頁，讓 `node server.js` 開起來時首頁有東西。Day 15 會被建置出的網頁取代 |
| `public/.gitkeep` | 讓空的 `public/` 資料夾能進版控。AI 端腳本 Day 21 之後才放進來 |
| [.github/workflows/ci.yml](../.github/workflows/ci.yml) | 在 Node 22 與 24 上跑 `npm ci`、檢查 `node_modules` 只有兩項、跑測試。尚未實際在 GitHub 上跑過 |

## 4. 設定項目

全部由 [src/config.js](../src/config.js) 讀取。

| 環境變數 | 預設值 | 範圍 | 說明 |
|---|---|---|---|
| `HOST` | `127.0.0.1` | | 預設只綁定本機。要對外提供時明確設定 |
| `PORT` | `3000` | 0–65535 | 0 代表由作業系統挑（測試用） |
| `MAX_BODY_MB` | `26` | 1–1024 | 單一請求的本文上限，超過回 413 |
| `HEADERS_TIMEOUT_MS` | `15000` | 1000–600000 | 收完全部標頭的期限 |
| `REQUEST_TIMEOUT_MS` | `120000` | 1000–3600000 | 收完整個請求的期限。不能小於上一項 |
| `CONNECTIONS_CHECK_INTERVAL_MS` | `5000` | 100–60000 | 多久檢查一次上面兩個期限 |

數值只接受純十進位整數。`3000abc`、`1e3`、`30.5` 都會被拒絕，因為 `parseInt('3000abc')` 會回 3000、`Number('1e3')` 會回 1000，打錯字的設定會在沒人知道的情況下生效。

## 5. 相關知識

### Web 標準的 Request／Response

Hono 建立在 Fetch API 的 `Request` 與 `Response` 上。handler 收到的 `c.req.raw` 是標準的 `Request`，回傳的是標準的 `Response`。業務邏輯只依賴這兩個介面，所以同一份程式能在 Node、Cloudflare Workers、Bun 上跑；`@hono/node-server` 的工作就是把 Node 的 `IncomingMessage` 轉成 `Request`。

### Hono 的 Context

- `c.req`：讀請求（`c.req.path`、`c.req.header()`、`c.req.json()`）。
- `c.json(data, status)`：回應。
- `c.set()`／`c.get()`：在中介層之間傳值。Day 4 會用它傳遞已認證的成員。

### 框架的預設行為要逐一確認

以下都是實測的結果，不是文件上讀來的：

| 情況 | 預設行為 | 處理方式 |
|---|---|---|
| 路徑不存在 | 回純文字 `404 Not Found` | `app.notFound` 換成 JSON |
| `c.req.json()` 遇到不合法的 JSON | 丟出 `SyntaxError`，落到 `onError` 變成 500 | 一律用 `readJson(c)` |
| handler 丟出的不是 `Error`（例如 `Promise.reject('字串')`） | 繞過 `onError`，轉接層回空白的 500 | 最外層的中介層把它包成 `Error` |
| 對 `GET` 路由送 `DELETE` | 當成路徑不存在，回 404 | 不用處理，格式已經一致 |
| 沒設本文上限 | 不限制 | `bodyLimit` 中介層 |
| 帶兩個 `Host` 標頭 | Node 只留第一個，照常處理 | `server.js` 檢查並回 400 |
| `Host` 不合法 | 轉接層回 400，本文是空的 | 不處理。這個回應在進 Hono 之前就產生，所以不是統一的錯誤格式 |
| 逾時多久檢查一次 | Node 預設 30 秒 | 開成設定，預設 5 秒 |

### 串流讀取與大小上限

不能先把整個本文讀進記憶體再檢查長度，因為讀完的時候記憶體已經被佔了。`Content-Length` 也不能完全相信：它可以不帶（改用分塊傳輸），也可以說謊。

`hono/body-limit` 的做法分兩種情況：

- **帶 `Content-Length`**：只看標頭，超過就立刻拒絕，完全不讀本文。實測送 30 MB，伺服器記憶體沒有變化。
- **分塊傳輸**：邊讀邊累積，累積到超過上限才拒絕。實測送 30 MB，伺服器記憶體從約 61 MB 漲到約 153 MB。

第二種情況是一個待處理的風險：預設上限 26 MB 套在認證之前，幾個並行的未認證請求就能吃掉不少記憶體。建議之後改成 JSON 路由用小上限（例如 1 MB），只有上傳路由（Day 28）用 26 MB。這條測試目前只記錄數字，沒有設門檻。

`Content-Length` 說謊（宣稱很小、實際很大）時，Node 的解析器只讀宣稱的長度，多出來的位元組被當成下一個請求，不合法就回 400 並關閉連線。

### 路徑穿越

把路徑處理交給框架不等於不用測。測試時有兩個容易忽略的地方：

1. **測試工具會幫倒忙。** `fetch` 與 `new URL()` 會先把 `/../` 與 `%2e%2e` 正規化掉，伺服器根本收不到原本的路徑，測試會空過。所以路徑穿越的測試用 `http.request({ path })` 原樣送出。
2. **要有對照組。** 測試先確認 `/poll.mjs` 拿得到（回 200），證明靜態檔確實有在提供，之後的 404 才有意義。

`serveStatic` 自己會拒絕含 `%`、`..`、反斜線、連續斜線的路徑。測試涵蓋 21 種寫法，包括雙重編碼（`%252e`）、過長編碼（`%c0%af`）、空位元組（`%00`）。

### 單頁應用回退的陷阱

計畫寫的規則是「沒有副檔名、不是 `/api/` 開頭的路徑回 `index.html`」。照字面實作會出問題：`/.env` 與 `/..%2f..%2fetc/passwd` 也「沒有副檔名」，會拿到 200。內容雖然只是 `index.html`，但掃描工具會把 200 當成檔案存在。

所以實際的規則比計畫嚴：路徑裡有 `.`、`%`、`\` 或連續斜線就不回退，直接 404。代價是含非 ASCII 字元的網址（瀏覽器會編碼成 `%XX`）不會回退，Day 15、16 若需要再放寬。

有一個符合預期但乍看奇怪的結果：`/../../etc/passwd` 會回 200 與 `index.html`。因為網址正規化之後是 `/etc/passwd`，對伺服器來說這是一個普通的網頁路徑。

### 錯誤訊息的兩個讀者

- **給用戶端的**：固定且不含內部細節。未預期的例外一律回 `{"error":{"code":"INTERNAL","message":"Internal server error"}}`，不含堆疊、檔案路徑或原始錯誤訊息。
- **給維運的**：完整的錯誤物件寫進伺服器日誌（stderr）。

`ApiError` 是預期中的錯誤，它的 `message` 會原樣回給用戶端，所以寫的時候不要放內部細節。`extra` 可以附加欄位，但不能蓋掉 `code` 與 `message`。

### 慢速攻擊

攻擊者用很慢的速度送標頭或本文（例如一秒一個位元組），每條連線都能長時間佔住伺服器的資源，這類攻擊稱為 Slowloris。對策是逾時，而且是 Node HTTP 伺服器層級的設定，框架不會替你設：

- `headersTimeout`：收完標頭的期限，超過回 408 並關閉連線。
- `requestTimeout`：收完整個請求的期限。
- `connectionsCheckingInterval`：多久檢查一次。實際切斷的時間最多會晚這麼久。

### Host 標頭

RFC 9112 規定，帶多個 `Host` 標頭的請求必須回 400。前面有反向代理時，代理與後端對「哪個 `Host` 才算數」看法不同，就是請求走私的起點。目前系統還沒有用 `Host` 做任何判斷，Day 8 設定 `APP_URL` 之後連結也不看它，這項檢查是預先把門關上。

### 相依套件的取捨

用框架省下路由與請求處理的程式碼，換來兩個要追蹤更新與安全公告的套件。對策有三項：

- 版本寫死，不用 `^`。
- 提交 `package-lock.json`，一律用 `npm ci`。
- `.npmrc` 設 `ignore-scripts=true`，套件的安裝腳本不會在你的電腦或 CI 上執行。

### 相依注入

`createApp(deps)` 接收資料庫、設定、日誌，而不是自己建立。測試可以換成記憶體資料庫與收集用的 logger；換執行環境時換一組轉接物件就好。

### 為什麼有些測試要真的啟動伺服器

`app.request()` 直接呼叫 Hono，不經過 Node 的 HTTP 伺服器，所以測不到逾時、`Host` 檢查、靜態檔、分塊傳輸的實際行為。

真的伺服器用**子程序**啟動，不是在測試程序裡直接 `listen`，原因有兩個：量得到伺服器自己的記憶體用量；能確認「程序沒有結束」是真的沒有結束。

## 6. 與計畫不同的地方

| 項目 | 計畫 | 實際 | 原因 |
|---|---|---|---|
| 測試指令 | `node --test` | `node --test "test/**/*.test.js"` | 單用 `node --test` 會把 `test/` 下的 `helpers.js` 與測試用伺服器也當測試執行，然後卡住 |
| 單頁應用回退 | 沒有副檔名就回退 | 路徑含 `.`、`%`、`\`、`//` 就不回退 | 見「單頁應用回退的陷阱」 |
| `readJson` | 只處理解析失敗 | 另外要求本文是 JSON 物件 | 本文是 `null` 時，handler 寫 `body.xxx` 會丟例外變成 500 |
| 記憶體資料庫 | `test/helpers.js` 建立 | `db` 目前是 `null` | 資料庫轉接層是 Day 3 的工作 |
| 重複 `Host` 檢查 | 沒有 | `server.js` 回 400 | 實測發現 Node 不會擋 |
| 非 `Error` 例外的處理 | 沒有 | 第 0 層中介層 | 實測發現會繞過 `onError` |
| `CONNECTIONS_CHECK_INTERVAL_MS` | 沒有 | 新增的設定 | Node 預設 30 秒才檢查一次逾時 |

## 7. 之後部署到 Cloudflare Workers 的考量

計畫把 Cloudflare 列為 31 天後的延伸。今天的切分已經把兩種執行環境分開：到時候是加一個 `worker.js` 進入點，不是重寫。

| 今天的檔案 | 在 Workers 上 |
|---|---|
| `src/app.js`、`src/errors.js`、`src/http.js` | 可以直接用。沒有碰任何 Node API |
| `src/config.js` | 可以直接用。把 Workers 的 `env` 傳進 `loadConfig(env)`；`HOST`、`PORT` 與逾時用不到 |
| `server.js` | Node 專用，不搬。另外寫 `worker.js` |
| 靜態檔與回退 | 改用 Cloudflare 的靜態資產功能。它只吃一個資料夾，`web/dist` 與 `public/` 要在建置時合併 |

之後幾天要留意的事：

- **Day 3 資料庫**：`node:sqlite` 是同步的，Cloudflare 的 D1 是非同步的，也沒有互動式交易。轉接層的 `get`、`all`、`run`、`batch` 從第一天就要回傳 Promise，否則之後要改每一個 handler。
- **Day 4、8 限流**：放在程序記憶體裡的計數器在 Workers 上無效。計數要走轉接介面，不要用模組層級的 `Map`。
- **Day 23 即時通道**：長連線在 Workers 上要用 Durable Objects，差異最大。
- **Day 20 排程、Day 28 檔案**：分別換成 cron 觸發與 R2，同樣透過 `deps` 傳入。
- **Day 5 密碼雜湊**：Workers 有 CPU 時間限制，參數可能要另外調。尚未實測。

守住一個原則就好：`src/` 裡不直接 `import` 任何 `node:` 開頭的模組，需要的東西一律由 `deps` 傳入。

## 8. 待辦與已知限制

- 分塊傳輸的大本文會被緩衝到上限才拒絕（見第 5 節）。建議 Day 4 或 Day 28 改成依路由設定上限。
- 不合法 `Host` 的 400 回應本文是空的，不是統一的錯誤格式。
- CI 設定檔還沒有在 GitHub 上實際跑過。
- `test/helpers.js` 的記憶體資料庫等 Day 3。
- 單頁應用回退不支援含非 ASCII 字元的網址，Day 15、16 視需要放寬。
