# 架構

伺服器怎麼分層、每個檔案負責什麼，以及這樣切分的理由。

## 請求經過的三層

一個請求從進來到回應，會依序經過三層：

```
用戶端
  │
  ▼
Node 的 HTTP 伺服器（逾時、Host 檢查）        ← node-server.js
  │
  ▼
Hono app（大小上限 → 認證 → 限流 → 路由）      ← src/app.js
  │
  ├─ /api/* → handler。沒登入回 401；登入後找不到路由回 JSON 的 404
  └─ 其他   → 靜態檔 → 單頁應用回退 → 404     ← node-server.js 的 mountStatic
```

最重要的切分：**`src/app.js` 只管業務邏輯，`node-server.js` 只管組裝與啟動，`server.js` 只是呼叫 `main()` 的進入點。**

啟動的順序是：讀設定 → 開啟並升級資料庫 → 新站的準備（產生設定碼，或用 `ADMIN_PASSWORD` 建立初始帳號，見 [login.md](login.md)）→ 開埠。前三步任何一步失敗，程序印出一行原因並以代碼 1 結束，不會開埠。

`createApp()` 不開埠、不碰檔案系統，資料庫等相依物件由外部傳入；沒傳 `config`、`db`、`passwords` 或 `clientIp` 會在組裝時就丟錯。這帶來兩個好處：

- 大部分測試可以用 `app.request()` 直接呼叫，不用真的開埠，跑得快。
- 之後要換執行環境（例如 Cloudflare Workers）時，只要換進入點，`src/` 不用動。

## 中介層的順序

`app.use` 的註冊順序就是執行順序，也就是安全邊界的順序。順序寫在 [src/app.js](../src/app.js) 的註解裡：

| 順序 | 中介層 | 放在這個位置的理由 | 狀態 |
|---|---|---|---|
| 0 | 把非 `Error` 的例外包成 `Error` | 確保所有錯誤都走 `onError` 這一個出口。不是安全邊界 | 已實作 |
| 1 | 請求大小上限 | 之後每一層都可能讀本文，要在任何人讀之前擋掉過大的請求；未認證的請求也要擋 | 已實作 |
| 2 | 安全標頭 | 在認證之前，401、403、429 的回應才會也帶著標頭 | Day 8 |
| 3 | 認證 | 預設拒絕：只有公開清單裡的路由不用 Token；通過後 `c.set('me', 成員)`。見 [authentication.md](authentication.md) | 已實作 |
| 4 | 限流 | 在認證之後，才有成員 ID 可以計數 | 已實作 |
| 5 | 登入了但還不能用 | 只通過密碼、還沒通過第二因子的登入，以及還在用初始帳號 `admin` 的人，都只能呼叫少數幾條路由。在認證之後才知道是誰。見 [recovery.md](recovery.md) | 已實作 |
| 6 | handler | | |

## 伺服器程式的檔案

| 檔案 | 意義 |
|---|---|
| [server.js](../server.js) | 進入點，只呼叫 `main()`。不判斷「是不是被直接執行」：那種判斷在 `node server` 或經由符號連結啟動時會失敗，程序以代碼 0 結束卻沒有開埠 |
| [node-server.js](../node-server.js) | Node 專用的組裝與啟動。`start(config, { db })` 建立 app、掛靜態檔、設定逾時並開埠，回傳 Node 的 HTTP 伺服器物件。`main()` 讀設定、開啟並升級資料庫、做新站的準備，再呼叫 `start()`；設定不合法、資料庫有問題或開埠失敗就印出一行原因並以代碼 1 結束。用戶端 IP 的取得（`socketAddress`）也在這裡收到 SIGINT、SIGTERM 時先停止收請求，再關資料庫。重複 `Host` 標頭的檢查、靜態檔與單頁應用回退（`mountStatic`、`isSpaPath`）也在這裡 |
| [src/app.js](../src/app.js) | `createApp(deps)`：建立 Hono 實例，依固定順序掛中介層與路由。各功能模組都匯出 `register(app, deps)`，在這裡依序掛上 |
| [src/errors.js](../src/errors.js) | `ApiError(status, code, message, extra)` 與統一的錯誤格式。`onError` 把 `ApiError` 轉成對應的狀態碼，其他例外一律回固定的 500，細節只寫進日誌。`notFound` 把 Hono 預設的純文字 404 換成 JSON |
| [src/http.js](../src/http.js) | `readJson(c)`：包住 `c.req.json()`，解析失敗或本文不是 JSON 物件時回 400 `INVALID_JSON`。所有 handler 都用它讀本文，不直接呼叫 `c.req.json()`。`allowEmpty` 讓「所有欄位都可以不填」的路由接受完全沒有本文的請求 |
| [src/auth/tokens.js](../src/auth/tokens.js) | `newToken(prefix)`、`hashToken(token)`、`randId(prefix)`、`newSecret()`、`newPairCode()`。只用 Web Crypto |
| [src/auth/authenticate.js](../src/auth/authenticate.js) | 認證中介層（含裝置登入的兩個期限），以及 `requireMember`、`requireHuman`、`requireAdmin`、`requireAdminTotp`、`requireRecentAuth` |
| [src/auth/open-routes.js](../src/auth/open-routes.js) | 不需要登入的路由清單。要公開一條路由只能改這裡 |
| [src/auth/password.js](../src/auth/password.js) | 帳號與密碼的規則、雜湊字串的格式、`createPasswordHasher()`（同時進行的雜湊數量上限）。不算 scrypt 本身 |
| [node-password.js](../node-password.js) | Node 專用：用 `node:crypto` 算 scrypt，讀常見密碼清單。`createNodePasswords()` 的結果就是 `deps.passwords` |
| [src/auth/login.js](../src/auth/login.js)、[src/auth/login-throttle.js](../src/auth/login-throttle.js) | `POST /api/auth/password` 與登入失敗的節流。後者的固定視窗計數也給配對確認用，遞增等待的計數也給重新驗證與第二因子用 |
| [src/auth/first-run.js](../src/auth/first-run.js) | `prepareFirstRun()`（啟動時呼叫）與 `POST /api/setup/first-admin` |
| [src/auth/credentials.js](../src/auth/credentials.js) | `sessionGate()`（「登入了但還不能用」的中介層）與 `POST /api/me/credentials` |
| [src/auth/reauth.js](../src/auth/reauth.js)、[src/auth/password-change.js](../src/auth/password-change.js) | 用密碼重新驗證、改密碼。見 [recovery.md](recovery.md) |
| [src/auth/rescue.js](../src/auth/rescue.js)、[scripts/admin-rescue.js](../scripts/admin-rescue.js) | 主機救援：產生連結的函式與 `POST /api/auth/rescue`；後者是在主機上執行的腳本 |
| [src/auth/totp.js](../src/auth/totp.js) | 第二因子：TOTP、備用碼、設定與驗證的路由。見 [two-factor.md](two-factor.md) |
| [src/auth/devices.js](../src/auth/devices.js) | 發裝置登入（三種登入方式共用）、裝置的標籤、`GET /api/devices`、登出。見 [devices.md](devices.md) |
| [src/auth/invites.js](../src/auth/invites.js) | 邀請連結：管理員的建立、清單、重新產生、取消；公開的 peek 與用邀請。見 [invites-pairing.md](invites-pairing.md) |
| [src/auth/pairing.js](../src/auth/pairing.js) | 配對：新裝置發起、已登入的裝置確認、新裝置領取 |
| [src/notices.js](../src/notices.js) | 給本人的安全通知：寫入的敘述、`GET /api/me/notices`、`POST /api/me/notices/read` |
| [src/audit.js](../src/audit.js) | 稽核紀錄：事件清單、`auditStatement()`、不含憑證的檢查、`GET /api/admin/audit`。見 [audit.md](audit.md) |
| [src/ratelimit.js](../src/ratelimit.js) | `createRateLimiter()`（固定視窗、有大小上限）與以成員為鍵的中介層 |
| [src/me.js](../src/me.js) | `GET /api/me` |
| [src/config.js](../src/config.js) | `loadConfig(env)`：集中讀環境變數，驗證型別與範圍，不合法就丟 `ConfigError`，不默默改用預設值 |
| [node-db.js](../node-db.js) | Node 專用的資料庫轉接層，包裝 `node:sqlite`。也負責資料夾與檔案的權限、讀升級檔 |
| [src/db.js](../src/db.js) | 資料庫轉接層的契約：四個方法的定義、參數檢查、`DbError` |
| [src/migrations.js](../src/migrations.js)、[src/schema.sql](../src/schema.sql)、`migrations/` | 升級機制、最新的完整結構、升級檔 |

其他檔案：

| 檔案 | 意義 |
|---|---|
| `web/dist/index.html` | 測試頁，讓 `node server.js` 開起來時首頁有東西。Day 15 會被建置出的網頁取代 |
| `public/.gitkeep` | 讓空的 `public/` 資料夾能進版控。AI 端腳本 Day 21 之後才放進來 |

資料庫的細節見 [database.md](database.md)，設定項目見 [configuration.md](configuration.md)，測試的檔案見 [testing.md](testing.md)。

## Web 標準的 Request／Response

Hono 建立在 Fetch API 的 `Request` 與 `Response` 上。handler 收到的 `c.req.raw` 是標準的 `Request`，回傳的是標準的 `Response`。業務邏輯只依賴這兩個介面，所以同一份程式能在 Node、Cloudflare Workers、Bun 上跑；`@hono/node-server` 的工作就是把 Node 的 `IncomingMessage` 轉成 `Request`。

## Hono 的 Context

- `c.req`：讀請求（`c.req.path`、`c.req.header()`、`c.req.json()`）。
- `c.json(data, status)`：回應。
- `c.set()`／`c.get()`：在中介層之間傳值。認證通過的成員就是用它傳給 handler 的。

## 相依注入

`createApp(deps)` 接收資料庫、設定、日誌、時間（`deps.now`）、限流計數器（`deps.memberLimiter`）、密碼雜湊與規則（`deps.passwords`）、取得用戶端 IP 的函式（`deps.clientIp`）、配對的上限（`deps.pairing`，測試用），而不是自己建立或直接讀全域的。測試可以換成記憶體資料庫與收集用的 logger，並把時間快轉；換執行環境時換一組轉接物件就好。handler 透過 `deps.db` 的 `get`、`all`、`run`、`batch` 存取資料庫。

## 換執行環境：Cloudflare Workers

計畫把 Cloudflare 列為 31 天後的延伸。目前的切分已經把兩種執行環境分開：到時候是加一個 `worker.js` 進入點，不是重寫。

| 檔案 | 在 Workers 上 |
|---|---|
| `src/app.js`、`src/errors.js`、`src/http.js`、`src/auth/`、`src/me.js`、`src/notices.js`、`src/audit.js` | 可以直接用。沒有碰任何 Node API（Token 的亂數與雜湊用 Web Crypto） |
| `node-password.js` | Node 專用，不搬。Web Crypto 沒有 scrypt：另外提供一個有 `derive()` 與 `equal()` 的物件給 `createPasswordHasher()`，常見密碼清單改成建置時打包 |
| `src/ratelimit.js` | 介面可以沿用，實作要換：程序記憶體內的計數在 Workers 上無效。把另一個有 `hit(key)` 的物件從 `deps.memberLimiter` 傳入 |
| `src/db.js`、`src/migrations.js`、`src/schema.sql` | 可以直接用。`migrate()` 的 SQL 內容與「執行整份腳本」的能力都由外部傳入 |
| `node-db.js` | Node 專用，不搬。另外寫一個包裝 D1 的轉接層，遵守 `src/db.js` 的介面 |
| `src/config.js` | 可以直接用。把 Workers 的 `env` 傳進 `loadConfig(env)`；`HOST`、`PORT` 與逾時用不到 |
| `server.js`、`node-server.js` | Node 專用，不搬。另外寫 `worker.js` |
| 靜態檔與回退 | 改用 Cloudflare 的靜態資產功能。它只吃一個資料夾，`web/dist` 與 `public/` 要在建置時合併 |

後續功能要留意的事：

- **資料庫**：`node:sqlite` 是同步的，Cloudflare 的 D1 是非同步的，也沒有互動式交易。所以轉接層的四個方法都回傳 Promise，`batch` 收的是敘述陣列而不是回呼函式。D1 的升級通常在部署時用 wrangler 執行，不是在啟動時。
- **限流**：放在程序記憶體裡的計數器在 Workers 上無效。計數表不是模組層級的 `Map`，而是從 `deps` 傳入的物件，中介層一律 `await limiter.hit(key)`；Day 8 以 IP 計數時照同樣的方式做。
- **Day 23 即時通道**：長連線在 Workers 上要用 Durable Objects，差異最大。
- **Day 20 排程、Day 28 檔案**：分別換成 cron 觸發與 R2，同樣透過 `deps` 傳入。
- **密碼雜湊**：Workers 有 CPU 時間與記憶體的限制，現行參數（一次 128 MiB）很可能用不了，要另外選演算法或參數。雜湊字串帶著參數，所以兩邊的資料可以並存。尚未實測。
- **用戶端 IP**：`deps.clientIp` 在 Node 上讀連線的位址，在 Workers 上要換成平台提供的來源。

守住一個原則就好：`src/` 裡不直接 `import` 任何 `node:` 開頭的模組，需要的東西一律由 `deps` 傳入。
