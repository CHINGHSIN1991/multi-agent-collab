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
| 驗收標準「空的 `DATA_DIR` 啟動後 `schema_migrations` 有紀錄」 | 有紀錄 | 當時表存在但是空的；現在全新的站會有一筆 `001_account_notices.sql` | 這張表記的是已套用的升級檔，而當時 `migrations/` 裡還沒有任何升級檔。測試放了一個假的升級檔來確認「全新的資料庫會把現有升級檔標為已套用」 |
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
| 人類的 Token | 沒有寫要不要支援 | 今天就認 `devices` 表的裝置登入，檢查 `revoked_at` 與 `expires_at` | 濫用情境「停用的成員用原本的 Token」需要人類有 Token。閒置期限與絕對期限後來加上了，見 [devices.md](devices.md) |
| 人類那一列的 `token_hash` | SPEC 當成登入碼 | 不能當 Bearer Token 用 | 不做登入碼（見 [devices.md](devices.md)）。查詢條件寫死 `kind = 'ai'` |
| 限流表滿了怎麼辦 | 只寫「要有大小上限與過期清理」 | 先清過期的，還是滿就丟掉最舊的一項 | 拒絕新的鍵會讓「製造很多鍵」變成擋住所有人的手段。見 [authentication.md](authentication.md) 的「限流」 |
| 限流的設定 | 沒有寫 | 寫死的常數（120 次、60 秒、10,000 個鍵），沒有環境變數 | SPEC §14.2 沒有列對應的環境變數。計數器可以從 `deps.memberLimiter` 換掉 |
| 時間的來源 | 沒有 | `createApp` 收 `deps.now` | 「一分鐘後恢復」與 Token 過期的測試不用真的等 |
| `requireMember(c)` | 沒有 | 新增 | handler 在公開路由上誤用 `c.get('me')` 時回 401，而不是拿到 `undefined` |
| 401 的標頭 | 沒有 | 每個 401 都帶 `WWW-Authenticate: Bearer` | RFC 6750 §3 |
| 單頁應用回退 | 沒有提到 | 不處理任何大小寫的 `/api` | 實測 `/API/me` 會拿到 `index.html` 的 200。它到不了 handler，但計畫要求這類變形不回 200 |
| 測試路由的公開清單 | 沒有 | `createApp` 收 `extraOpenRoutes`，只有測試會傳 | HTTP 骨架的錯誤路徑測試不帶 Token 呼叫 `/api/_test/*`。正式的清單不含它們，列舉路由的測試用沒有測試路由的 app |
| `src/me.js` | 沒有列在產出 | 新增，放 `GET /api/me` | 各功能模組匯出 `register(app, deps)` 的慣例 |

## 密碼登入與首次設定（[plan/day-05-password-first-run.md](../plan/day-05-password-first-run.md)）

| 項目 | 計畫 | 實際 | 原因 |
|---|---|---|---|
| scrypt 的位置 | `src/auth/password.js` 呼叫 `crypto.scrypt` | 呼叫 `node:crypto` 的程式在根目錄的 `node-password.js`；`src/auth/password.js` 放規則、格式與排隊，算雜湊的函式由外部傳入 | `src/` 不匯入 `node:` 模組（見 [architecture.md](architecture.md)） |
| 同時進行的雜湊 | 例如 4 個 | 2 個 | `crypto.scrypt` 跑在 libuv 的執行緒池上，預設只有 4 條，讀檔也用它 |
| 排不進去的請求 | 其餘排隊 | 排隊上限 64，超過回 503 `BUSY` | 只限制同時進行的數量，等待的請求還是會無限累積 |
| 密碼長度的單位 | 12–128 碼 | 12–128 個字（Unicode 碼位），雜湊前先做 NFKC 正規化 | 位元組或 UTF-16 單位會讓中文、表情符號的長度算起來不直覺；不正規化的話換輸入法會登不進來 |
| 密碼規則 | 長度與常見密碼清單 | 另外不能和帳號相同 | 清單裡不會有每個人自己的帳號 |
| 常見密碼清單 | 放 1 萬筆 | 從最常見的 100 萬筆裡取 12 碼以上的前 1 萬筆 | 最常見的 1 萬筆裡 12 碼以上的不到一百筆，其餘都已經被長度規則擋下。見 [login.md](login.md) |
| 失敗訊息 | 固定為「帳號或密碼錯誤」 | 錯誤碼 `INVALID_CREDENTIALS`，訊息是英文的 `Incorrect username or password` | 其他錯誤訊息都是英文，顯示用的文字由前端依錯誤碼翻譯 |
| 等待時間 | 第 3 次失敗起加倍，上限 15 分鐘 | 同，起始值定為 1 秒；24 小時沒有再嘗試就重新開始 | 計畫沒有寫起始值與何時歸零 |
| 被擋下的嘗試 | 沒有寫 | 不計入帳號＋IP 的計數，不延長等待時間；計入 IP 的計數 | 一開始做成「也計入」，測試發現等待中多按幾次就從 1 秒跳到 64 秒 |
| 「同時送 50 個錯誤密碼：計數為 50」 | 沒有說是哪一個計數 | IP 的計數是 50；帳號＋IP 的計數是 3，而且只有 3 個被拿去驗 | 上一項的結果。測試另外斷言雜湊實際只算了 3 次，這才是「繞不過計數」的證據 |
| 每個 IP 的上限 | 總失敗上限 | 每個到達的嘗試都先算一次，登入成功再還回去 | 先記再驗：只算失敗的話要等驗完才知道，同時到達的請求就繞得過去 |
| 格式不合法的帳號 | 沒有寫 | 只以 IP 計數，不算雜湊 | `login_fails` 的鍵不能是任意長的字串；這種帳號不可能存在，回應快一點不洩漏什麼 |
| 很長的密碼 | 送 1 MB：在雜湊之前被長度檢查擋下 | 1 MB 在本文大小上限就回 413；另外用 900 KB 測長度檢查 | `/api/*` 的本文上限是 1 MB，在認證之前 |
| 用戶端 IP | 沒有寫怎麼取得 | `createApp` 收 `deps.clientIp`，Node 版回連線的位址；沒有預設值 | 正確地信任代理是 Day 8 的工作。見 [login.md](login.md) 的「目前的『IP』是什麼」 |
| 設定碼存在哪裡 | 雜湊存資料庫 | `app_settings` 表的 `first_admin_setup`，值是 `{ hash, expiresAt }` | 同時只會有一組，不需要另一張表 |
| 設定連結 | 印在終端機 | 設定碼放在網址的 `#` 後面；每次啟動換一組新的 | `#` 後面的部分不會送給伺服器，不會留在存取日誌裡。過期後要有辦法拿到新的 |
| `first-admin` 成功之後 | 沒有寫 | 回 201，不順便登入 | 驗收標準是「建立管理員後可以登入」，登入只有一條路比較好測 |
| 「強制首次改帳密」怎麼記 | 沒有寫 | 帳號還叫 `admin` 就是還沒改 | `admin` 是保留帳號，改帳密時一定會換掉。不需要新增欄位，也就不需要升級檔 |
| 改掉初始帳密的 API | 沒有列 | `POST /api/me/credentials` 與一個掛在認證之後的中介層 | 計畫只說「強制首次改帳密」。一般的改密碼在 Day 7 |
| `ADMIN_PASSWORD` 的檢查 | 不得為 `admin` 或少於 12 碼 | 另外要通過常見密碼清單 | 和其他途徑設定密碼的規則一致 |
| 開放註冊預設關閉 | 今天做 | 沒有做任何事 | 還沒有註冊的端點（Day 11）。沒有端點就是關閉 |
| 稽核紀錄 | 直接寫表 | 新增 `src/audit.js`，目前只有產生 `INSERT` 的 `auditStatement()` | 登入、首次設定、改帳密三處都要寫，而且要和它記錄的事放在同一個交易裡 |
| 裝置登入的期限 | 沒有寫 | 新增設定 `HUMAN_TOKEN_TTL_HOURS`（預設 720），照 SPEC §5.1 | 後來它成為閒置期限，另外加了絕對期限，見 [devices.md](devices.md) |
| 回應時間的測試 | 取多次平均 | kdf 每次多等 30 毫秒，比兩組的平均；另外斷言兩者各算一次雜湊 | 真實的時間差太小，量不穩。數次數才是可靠的斷言 |
| 「記憶體用量有界」的測試 | 量程序的記憶體 | 斷言同時進行的雜湊不超過上限 | 常駐記憶體的數字受垃圾回收影響；每次雜湊的用量是固定的，數量有界就是用量有界 |
| `newSecret()`、`newMemberCode()` | 沒有 | 加在 `src/auth/tokens.js` | 設定碼不是 Bearer Token，不能用有前綴的 `newToken()`；建立成員需要顯示用的短代碼 |

## 裝置登入、邀請、配對（[plan/day-06-devices-invites-pairing.md](../plan/day-06-devices-invites-pairing.md)）

| 項目 | 計畫 | 實際 | 原因 |
|---|---|---|---|
| 檔案的切分 | 邀請與配對放在 `src/auth/login.js` | 各自一個檔案：`src/auth/invites.js`、`src/auth/pairing.js`；`login.js` 只留密碼登入 | 三種登入方式加起來超過 500 行；共用的「發裝置登入」集中在 `devices.js` |
| `devices` 加 `created_at`、`last_used_at` | 今天加 | 兩欄在建表時就有了，沒有新增 | 資料庫那一批已經照反向流程與兩個期限建表 |
| `account_notices` | 寫一筆通知 | 這張表原本不存在：新增第一個升級檔 `001_account_notices.sql`，並加上 `GET /api/me/notices`、`POST /api/me/notices/read` | 沒有讀取的 API，通知就沒有人看得到 |
| 第一個升級檔 | 沒有提到 | 另外加了「舊結構＋全部升級檔＝`schema.sql`」的測試與 `test/fixtures/schema-baseline.sql` | [known-limitations.md](known-limitations.md) 原本記著「加第一個升級檔時要補上」 |
| 兩個期限的設定 | 閒置 30 天、絕對 90 天 | 閒置沿用 `HUMAN_TOKEN_TTL_HOURS`（預設 720 小時），絕對是新的 `HUMAN_TOKEN_MAX_DAYS`（預設 90）；前者比後者長就拒絕啟動 | 計畫沒有說要不要能設定。沿用既有的變數，預設值剛好就是 30 天 |
| `devices.expires_at` | 沒有提到 | 意義改成「閒置期限的終點」，存的值不超過絕對期限；絕對期限另外從 `created_at` 直接算 | 升級機制還不能刪欄位。絕對期限不靠一個會被更新的欄位 |
| 登入的回應 | 沒有提到 | 多一個 `absoluteExpiresAt`；`expiresAt` 現在是閒置期限的終點 | 用戶端要知道什麼時候一定得重新登入 |
| 「邀請已用」與「建立成員」的順序 | 用 `UPDATE ... WHERE used_at IS NULL` 並檢查影響列數 | 先有條件地建立成員，再用 `UPDATE ... WHERE used_at IS NULL` 標記，兩個的影響列數都檢查 | `batch` 不是互動式交易，而且 `invites.used_by` 是指向成員的外鍵。見 [invites-pairing.md](invites-pairing.md) |
| 用邀請時的帳號密碼 | 沒有提到 | 必填 | 裝置登入最長 90 天，沒有密碼的人到期後沒有任何辦法再登入 |
| 新成員的名稱 | 沒有提到 | 用邀請預帶的名稱，受邀的人不能改 | 名稱的修改屬於成員管理（Day 11） |
| 邀請預帶的專案 | 可預帶專案與角色 | 角色寫進成員；專案只檢查存在、存在邀請裡，用邀請時還不會加入 | 專案成員的資料表在 Day 9 |
| `GET /api/invites` | 沒有列 | 新增 | 重新產生與取消要帶邀請的 ID，管理員要有地方查 |
| 重新產生的有效時間 | 沒有提到 | 本文帶 `expiresIn`，沒帶就是 24 小時；過期的邀請也可以重新產生 | 沒有存原本選的有效時間 |
| 無效邀請的狀態碼 | 回應內容相同 | 用邀請回 403 `INVITE_INVALID`，peek 回 200 `{ valid: false }` | 和首次設定碼無效時的 403 一致 |
| 邀請連結的網址 | 沒有提到 | 回應給 `code` 與 `path`（`/invite#code=…`），不給完整網址 | 伺服器還不知道自己對外的網址（Day 8 的 `APP_URL`）。放在 `#` 後面不會留在存取日誌裡 |
| 重設登入（`invites.participant_id`） | 沒有列在要做的事 | 不做；這種邀請一律當成無效 | 威脅模型的 G-1 要在這裡決定。見 [threat-model.md](threat-model.md) 的 5.4 |
| 確認的兩個步驟 | 先回傳發起資訊，使用者再按一次確認才綁定 | 同一個端點：只帶 `code` 回資訊，帶 `code` 與第一步回傳的 `id` 才綁定 | 綁定的一定是使用者看過資訊的那一筆；沒有先取得資訊的用戶端拿不到 `id` |
| 確認的失敗次數 | 每位成員每 5 分鐘最多錯 5 次 | 同，而且先記再查；看資訊那一步也計數；格式不對的代碼不計數 | 看資訊那一步本身就能用來試代碼。同時送 50 個錯的只有 5 個被查 |
| 配對的期限 | 5 分鐘有效 | 從發起到領走一共 5 分鐘，確認不會延長 | 一個期限比較好推理 |
| 「未完成的配對」 | 沒有定義 | 還沒被領走、也還沒過期；已確認但沒領走的也算 | 它還佔著一組顯示碼 |
| 顯示碼的儲存 | 沒有提到 | 存原文 | 要用它查詢；它不是憑證，5 分鐘失效。領取要的配對 ID 只存雜湊 |
| IP 概略位置 | 確認畫面顯示瀏覽器、IP 概略位置、時間 | 回 IP 本身、從 `User-Agent` 猜的固定用字、發起時間 | 沒有地理位置的資料庫，零相依的原則下不加。標頭原文不存不顯示，見 [devices.md](devices.md) |
| 過期的配對 | 沒有提到 | 每次發起時順手刪掉 | 沒有排程（Day 20），而表的大小要有上限 |
| 稽核事件 | 新裝置登入寫 `audit_log` | `device.new`、`device.logout`、`invite.create`／`regenerate`／`cancel`／`use`、`pair.confirm`、`pair.fail` | 名稱照 Day 7 預定的事件清單，多出來的那幾個到時候補進常數 |
| `auditStatement()` | 沒有提到 | 多一個 `ifDevice` 選項；有幾筆稽核紀錄是直接寫在各模組的 `INSERT … SELECT` | 它們要以同一個交易裡前面的結果為條件。Day 7 整理稽核模組時一起收 |
| 「先改初始帳密」的放行清單 | 沒有提到 | 加了 `POST /api/auth/logout` | 任何人都應該能登出 |
| 登出與配對 | 沒有提到 | 登出任何一台裝置，會作廢這位成員所有已確認、還沒被領走的配對 | 確認了不該確認的配對之後，登出是最直接的反應；不作廢的話對方 5 分鐘內仍然領得到登入。使用者不一定記得是用哪一台確認的，所以不只作廢那一台確認的 |
| 重複送出的確認 | 沒有提到 | 同一個人再送一次綁定，回應和第一次相同，不算失敗 | 連按兩下、逾時後重送是正常的用戶端行為 |
| 通知的已讀 | 沒有提到 | 「這台裝置登入了」的那一筆，那台裝置自己標不掉，也不算進它自己的未讀數；回應多一個 `thisDevice` | 用偷來的密碼登入的人不能替主人把警報關掉。本人在自己剛登入的那一台上不該一直看到一則標不掉的未讀 |
| 閒置期限的判斷 | 閒置 30 天 | 除了存下來的 `expires_at`，認證時再用現在的設定從 `last_used_at` 算一次 | 把 `HUMAN_TOKEN_TTL_HOURS` 調短要對已經存在的裝置有作用 |
| 閒置期限比絕對期限長的設定 | 沒有提到 | 仍然拒絕啟動，不自動調整；錯誤訊息說兩個變數各要改成多少 | 兩個期限都是安全設定，要放寬哪一個由管理的人決定；`config.js` 的原則是不默默改用別的值 |
| 同名的邀請 | 沒有提到 | 同一個名稱同時只能有一條有效的邀請；被同名邀請擋住的過期邀請重新產生時回 409 | 成員名稱不能重複，第二條永遠用不了 |
| 名稱可以用的字元 | 沒有提到 | 格式字元只放行 ZWNJ 與 ZWJ，而且只在會用到它們的文字或表情符號後面；落單的代理字元不收 | 整類擋掉會拒絕波斯文、印度各種文字與很多表情符號；整類放行又能做出看起來一樣的名稱 |
| `regenerate` 的本文 | 沒有提到 | 可以完全不帶本文（`readJson` 的 `allowEmpty`）；其他 POST 仍然要是 JSON 物件 | 它唯一的欄位可以不填 |
| `test/abuse/session.test.js` 的內容 | 9 條 | 9 條，其中「同時送兩個」實際送 20 個、另外加了同 IP 50 個與 300 個 IP 的並行測試 | 兩個請求不一定撞得到空隙 |
