# 認證與限流

「拿著 Token 的請求 → 認出是哪位成員」這一段，以及每位成員的請求頻率上限。人類怎麼拿到 Token 見 [login.md](login.md)（帳號密碼）與 [invites-pairing.md](invites-pairing.md)（邀請、配對），裝置登入的期限與登出見 [devices.md](devices.md)；AI 的 Token 要到 Day 21 才有發放的流程，測試直接寫進資料庫。

## Token

| 種類 | 前綴 | 存在哪裡 | 誰用 |
|---|---|---|---|
| 裝置登入 | `dv_` | `devices.token_hash` | 人類，每台裝置一組 |
| AI Token | `ai_` | `participants.token_hash`（只認 `kind = 'ai'` 的列） | AI |

- 產生：前綴加上 32 位元組的亂數（`crypto.getRandomValues`），轉成 base64url，共 46 個字元。
- 儲存：資料庫只存 SHA-256 的十六進位。原文只在產生時給持有人一次。
- 前綴決定去哪張表查。兩種 Token 都有前綴，是因為沒有前綴的亂數有 1/64³ 的機率剛好以 `dv_` 開頭，會被拿去查錯的表。
- Token 用 SHA-256 就夠，是因為它本身是 256 位元的亂數，無法暴力猜測。密碼是人選的，要用慢雜湊。
- `randId('p')` 產生 `p_` 加 22 個字元的識別碼（128 位元的亂數）。識別碼不是憑證。

三個函式都在 [src/auth/tokens.js](../src/auth/tokens.js)，只用 Web Crypto，所以 `hashToken()` 是非同步的。

## 認證中介層

[src/auth/authenticate.js](../src/auth/authenticate.js)，用 `app.use('/api/*', …)` 掛在所有 API 路由之前。

一個請求的判斷順序：

1. 接下來要執行的路由在公開清單裡 → 放行，不看 Token。
2. 讀 `Authorization` 標頭，必須是 `Bearer`、一個空白、一組格式正確的 Token。`Bearer` 不分大小寫（RFC 9110 §11.1），其餘一字不差：多一個空白、同一個標頭送兩次（會被合併成 `a, b`）都不收。格式不對的值不會被拿去算雜湊或查資料庫。不讀網址參數、cookie、本文。
3. 算出雜湊，依前綴查 `devices` 或 `participants`。
4. 檢查狀態（見下表）。通過就 `c.set('me', 成員)`。

| 情況 | 回應 |
|---|---|
| 沒帶標頭、格式錯、Token 不存在 | 401 `UNAUTHORIZED` |
| 成員不是 `active` | 401 `UNAUTHORIZED` |
| 裝置登入對應的成員不是人類 | 401 `UNAUTHORIZED` |
| AI 的所屬人類不是 `active`（或不是人類） | 401 `UNAUTHORIZED` |
| 裝置已登出（`revoked_at`）、閒置太久（`expires_at`）或超過絕對期限（從 `created_at` 起算） | 401 `UNAUTHORIZED` |
| AI Token 過期（`token_expires_at` 不是 0 且已過） | 401 `TOKEN_EXPIRED` |
| `/api/` 底下不存在的路徑，沒帶有效的 Token | 401 `UNAUTHORIZED` |

除了 `TOKEN_EXPIRED`，上面每一種 401 的狀態碼、標頭、本文都完全相同，從回應分不出是哪一種。每個 401 都帶 `WWW-Authenticate: Bearer`（由 `errorResponse` 加上，所以 handler 丟出的 401 也有）。

另外有一種 401 不是認證中介層回的：登入端點在帳號或密碼錯時回 401 `INVALID_CREDENTIALS`（見 [login.md](login.md)）。它同樣帶 `WWW-Authenticate: Bearer`。用戶端要看 `code` 分辨「Token 無效」與「密碼錯」，不能只看狀態碼。先檢查成員與所屬人類的狀態，才看 Token 的期限：被停用的 AI 拿到的是一般的 401，不會得知自己的 Token 曾經有效。

`c.get('me')` 是一個凍結的物件：`id`、`kind`、`name`、`code`、`role`、`roleKey`、`isAdmin`、`ownerId`、`authKind`（`device` 或 `token`）、`deviceId`、`mustChangeCredentials`（還在用初始帳號 `admin`，見 [login.md](login.md)），以及重新驗證與第二因子用的 `authAt`、`totpPending`、`totpEnabled`、`passwordResetUntil`（見 [recovery.md](recovery.md)）。它放在這個請求自己的 Context 上，不放在模組層級的變數：伺服器同時處理很多請求，共用的「目前使用者」會被別的請求蓋掉。

handler 取成員用這三個函式，不直接讀 `c.get('me')`：

| 函式 | 不符時 |
|---|---|
| `requireMember(c)` | 401（在公開路由上誤用時，不會拿到 `undefined`） |
| `requireHuman(c)` | 403 `HUMAN_ONLY` |
| `requireAdmin(c)` | 403 `ADMIN_ONLY` |

## 公開路徑清單

[src/auth/open-routes.js](../src/auth/open-routes.js) 是一個寫死的陣列，目前有七條：`GET /api/health`、`POST /api/auth/password`、`POST /api/setup/first-admin`、`POST /api/auth/invite/peek`、`POST /api/auth/invite`、`POST /api/auth/pair/start`、`POST /api/auth/pair/claim`。輸入配對顯示碼的 `POST /api/devices/pair/confirm` 與登出的 `POST /api/auth/logout` 雖然和登入有關，但都要登入，不在清單裡。`/api/` 底下的路由預設都要認證，只有清單裡的不用。

每一項是「方法＋註冊時的樣式」，例如之後的 `POST /api/setup/:key`。中介層比對的是 **Hono 路由器自己選出的下一條路由**（`hono/route` 的 `matchedRoutes()`），不是自己再解析一次請求路徑。原因：自己寫的第二套比對只要和路由器的看法有一點不同（大小寫、結尾斜線、`%2f`），就會出現「中介層認為公開、路由器卻交給另一個 handler」的繞過。之後有公開的樣式（例如 `POST /api/setup/:key`）與要登入的固定路徑重疊時，也是照實際會執行的那一條判斷。登入的路由用明確的路徑註冊（`POST /api/auth/password`、`POST /api/auth/invite`…），不是 SPEC 寫的 `POST /api/auth/:method`，清單上看得出公開的是哪幾種登入方式；`/api/auth/` 底下也因此可以有要登入的路由（`POST /api/auth/logout`）。

`HEAD` 請求在 Hono 裡是以 `GET` 比對的，所以清單裡的 `GET /api/health` 也讓 `HEAD /api/health` 不用 Token；不需要、也不能另外列一條 `HEAD`。

這個做法依賴三件事，都有測試守著（[test/authn.test.js](../test/authn.test.js)）：

- 不帶 Token 也不回 401 的路由集合，必須剛好等於公開清單。測試從 `app.routes` 列出所有路由逐一呼叫，新增的路由自動被涵蓋。
- 所有 API 路由都註冊在 `/api/` 底下，而且用 `app.get()`、`app.post()` 等有明確方法的寫法。`app.all()` 註冊的 handler 方法是 `ALL`，和中介層分不出來，判斷時會被跳過。
- 清單裡的每一項都真的有對應的路由。SPEC §5.5 的其他端點做到那天才加：先列一條還不存在的，之後有人在那個路徑註冊路由就會意外變成公開的。

實測過的路徑變形（未登入）：

| 路徑 | 結果 | 原因 |
|---|---|---|
| `/api/me/`、`/api//me`、`/api/me%2f` | 401 | 符合 `/api/*`，但沒有對應的路由 |
| `/api/%6de`、`/api/./me` | 401 | 解碼或正規化後就是 `/api/me` |
| `/API/me` | 404 | Hono 的比對分大小寫，它不是 API 路由。原本會落到單頁應用回退拿到 `index.html` 的 200，現在回退不處理任何大小寫的 `/api` |

帶著有效的 Token 時：第一列的三種寫法回 404，不會回成員資料；第二列的寫法本來就是 `/api/me`，回 200；第三列仍然是 404。

## 限流

[src/ratelimit.js](../src/ratelimit.js)。每位成員每分鐘 120 次，超過回 429 `RATE_LIMITED` 並帶 `Retry-After`（這個視窗還有幾秒結束）。

- **固定視窗**：成員的第一個請求開始一個 60 秒的視窗，視窗內計數，時間到整個歸零。被擋下的請求不延長視窗。已知的性質：在視窗交界前後可以連續打出接近兩倍上限的請求；以這裡的用途（擋失控的腳本）可以接受。
- **位置**：掛在認證之後，鍵是 `c.get('me').id`。同一位成員的多台裝置共用額度。401 的請求不計數；公開路由不在這裡計數。登入端點有自己的節流（見 [login.md](login.md)），其他公開端點之後以 IP 計數。帶著有效 Token 打不存在的路徑（404）照樣算一次。
- **大小上限與清理**（SECURITY-REVIEW 的 S-13）：計數表最多記 10,000 個鍵。每個鍵的視窗一樣長，所以表的順序就是到期的順序，每次請求順手從最前面清掉過期的，不需要計時器。清完還是滿的就丟掉最舊的一項，再放新的。
- **時鐘倒退**：「表的順序就是到期的順序」只在時鐘不倒退時成立。所以取出項目時會再檢查一次它過期了沒；到期時間比「現在加一個視窗」還晚的項目一律當成過期。系統時鐘被往回調時，一個鍵的視窗最多變成不到兩倍長，不會被擋住整段倒退的時間。
- **為什麼丟舊的而不是拒絕新的**：拒絕新的鍵，「製造很多鍵」就變成擋住其他所有人的手段。丟舊的代價是能製造 10,000 個鍵的人可以沖掉自己的計數，但他本來就能用那麼多個鍵各打滿一次上限。這個理由和鍵是什麼無關，之後以 IP 當鍵時同樣成立。
- **不是模組層級的狀態**：計數表屬於 `createRateLimiter()` 回傳的物件，由 `createApp()` 建立，或從 `deps.memberLimiter` 傳入。中介層一律 `await limiter.hit(key)`，所以換執行環境時可以換成非同步的實作。
- 時間由 `deps.now` 提供，測試用它快轉，不用真的等一分鐘。

計數存在程序記憶體，重新啟動就歸零；多個執行個體時各算各的。

## `GET /api/me`

回自己的基本資料：`id`、`kind`、`name`、`code`、`role`、`roleKey`、`isAdmin`、`ownerId`、`authKind`、`mustChangeCredentials`、`totpEnabled`、`authAt`（這台裝置最後一次驗證密碼或第二因子的時間）。欄位是明確列出來的，不是把資料庫的列整個回出去。
