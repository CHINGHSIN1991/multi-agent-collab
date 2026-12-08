# 稽核紀錄

稽核紀錄回答一個問題：誰、在什麼時候、從哪裡、對誰、做了什麼、成功了沒有。原本的設計沒有它（SECURITY-REVIEW 的 S-15）：管理員或被盜的帳號做了任何事，事後都沒有東西可以查。

它和一般日誌不同。一般日誌給除錯用，可以輪替、可以丟；稽核紀錄要完整、不能改、查得到，而且寫的內容要挑過，因為它的讀取權限比憑證寬。

## 檔案

| 檔案 | 內容 |
|---|---|
| [src/audit.js](../src/audit.js) | 事件清單 `AUDIT_EVENTS`、`auditStatement()`、`assertNoSecrets()`、`GET /api/admin/audit` |
| [src/schema.sql](../src/schema.sql)、[migrations/002_recovery_totp_audit.sql](../migrations/002_recovery_totp_audit.sql) | `audit_log` 表與三個觸發器 |

## 資料表

`audit_log`：`id`（遞增）、`at`、`event`、`actor_id`（操作者，未登入時是 NULL）、`target`（被操作的對象）、`ip`、`result`（`ok`／`fail`）、`detail`。

`actor_id` 與 `target` 故意不設外鍵：登入失敗的對象可能根本不存在，而且紀錄不該因為別張表的狀態而寫不進去。

## 只增不改

表上有三個觸發器，三種改寫既有紀錄的方式都會被資料庫拒絕（`audit_log is append-only`），同一個交易的其他敘述一起還原：

| 觸發器 | 擋什麼 |
|---|---|
| `audit_log_no_update` | `UPDATE`（值沒有變也擋） |
| `audit_log_no_delete` | `DELETE` |
| `audit_log_no_replace` | 寫入一個已經存在的編號 |

第三個是測試抓出來的。`INSERT OR REPLACE` 會先刪掉編號相同的那一列再寫入，而 SQLite 預設不會為這個刪除觸發 `DELETE` 的觸發器，所以只有前兩個的時候，用 `REPLACE` 就能改寫任何一筆。一般的寫入不指定編號，不受影響。

觸發器擋的是「經由這個程式的任何一條路」：SQL 注入、寫錯的程式、之後新增的功能。它擋不了拿得到資料庫檔的人（他可以先 `DROP TRIGGER`，或直接改檔案）；那要靠主機的權限與異地備份，見 [threat-model.md](threat-model.md) 第 8 節。

**保留多久：全部留著。** 觸發器連這個程式自己都擋，所以沒有「過期就刪」的排程。一筆大約 150 個位元組；被節流擋下的登入不寫，所以每個 IP 每 10 分鐘最多寫 10 筆登入失敗。一個小團隊一年大約是幾 MB。真的要清的話，由管理主機的人停機後處理資料庫檔。

## 寫入

每一筆都經過 `auditStatement(event, fields, when)`，沒有別的路（`test/audit.test.js` 會掃 `src/` 確認沒有其他檔案直接寫這張表）。它回傳的是一個敘述，不是自己寫入：這樣稽核紀錄可以和它記錄的那件事放在同一個交易裡，事情做了就一定有紀錄，沒做成就沒有。

它檢查：

- `event` 要在 `AUDIT_EVENTS` 裡。新增功能時先把事件補進清單。
- `result` 只有 `ok` 與 `fail`；`at` 要是合法的時間。
- `detail` 最長 200 個字，而且 `detail` 與 `target` 都不能長得像憑證（下一節）。

`when` 是有條件的寫入：`{ sql, params }`，條件成立才寫。`batch` 不是互動式交易，中途不能用程式判斷，所以「同一個交易裡前面那一步有沒有成功」要寫成 SQL 的條件，例如「這台裝置真的建立了」。`sql` 是呼叫端寫死在程式裡的一段條件，值一樣只走 `params`。這裡（以及 `noticeStatement()`）是整個程式僅有的把兩段 SQL 接起來的地方，接的是兩段寫死的文字，不是值。

狀態改變與它的稽核紀錄排在同一個交易裡，而且**稽核紀錄排在前面、條件相同**。排在後面的話，條件只能寫「這一列已經是改過的樣子」，重複送來的請求也會符合，就多寫一筆。

## 內容不能有憑證

稽核紀錄管理員查得到，備份裡也有，所以 Token、密碼、代碼的原文不能進來。兩層：

1. 規則：`detail` 只放程式自己寫的固定字串與識別碼，`target` 放帳號或識別碼。不放使用者輸入的內容（有人會把密碼打在帳號欄，所以帳號不存在時 `target` 是空的）。
2. `assertNoSecrets()`：內容長得像憑證就丟錯。這一層抓的是「之後有人不小心傳了」。

| 樣式 | 抓的是 |
|---|---|
| 連續 32 個以上的英數、`_`、`-` | Token、邀請碼、救援碼、配對 ID（43 個字）、雜湊（64 個字） |
| `scrypt$` | 密碼雜湊 |
| `otpauth:` | TOTP 的設定網址 |
| 連續 16 個以上的 `A–Z`、`2–7` | TOTP 的密鑰（base32） |
| 剛好六個連續的數字（只檢查 `detail`） | TOTP 的代碼 |
| `XXXX-XXXX`、`XXXXX-XXXXX` | 配對的顯示碼、備用碼 |

樣式故意訂得窄，因為誤判會讓正常的請求變成 500：

- 識別碼（`randId()`：前綴、底線、22 個亂數字元）先拿掉再檢查。亂數裡偶爾會剛好出現六個連續的數字或一長串大寫字母，不拿掉的話每幾千個請求就有一個被誤判。
- 六位數只檢查 `detail`。`target` 會放帳號，而帳號裡有六個數字很平常（員工編號）。
- 密碼沒有固定的樣子，這一層認不出來，靠的是第 1 層的規則。`test/abuse/recovery.test.js` 把每一種操作都做一遍，再拿用過的所有密碼、Token、代碼去搜尋稽核紀錄與通知。

## 事件

命名是「對象.動作」，成功與失敗用 `result` 分（`login.ok`／`login.fail` 是沿用下來的例外）。

| 事件 | 什麼時候 | `target` |
|---|---|---|
| `login.ok`、`login.fail` | 密碼登入成功、失敗（`detail`：`wrong_password`、`no_such_account`、`account_disabled`、`malformed`） | 帳號（存在才記）；通過第二因子時是裝置 ID |
| `totp.verify` | 送出第二因子的代碼；密碼對了、還在等第二因子時也寫一筆 | 裝置 ID |
| `reauth` | 用密碼重新驗證 | 裝置 ID |
| `device.new`、`device.logout` | 新的裝置登入（`detail`：`via password`／`invite`／`pair`／`rescue`）、登出 | 裝置 ID |
| `pair.confirm`、`pair.fail` | 確認配對、輸入了錯的顯示碼 | 配對的列 ID |
| `password.change` | 改密碼、改掉初始帳密；舊密碼錯是 `fail` | 成員 ID 或新帳號 |
| `totp.enable`、`totp.disable` | 啟用、停用第二因子；啟用時代碼錯是 `fail` | 成員 ID |
| `rescue.create`、`rescue.use` | 主機上的腳本產生了救援連結、有人用了它 | 管理員的 ID、救援連結的 ID |
| `setup.first_admin`、`setup.admin_from_env` | 建立第一位管理員 | 成員 ID |
| `invite.create`、`invite.regenerate`、`invite.cancel`、`invite.use` | 邀請 | 邀請 ID |
| `admin.transfer`、`member.disable` | 先定義，成員管理做到時才會寫 | |

不寫的：被節流擋下的請求（429）、Token 無效的請求（401）、邀請碼或救援碼無效的請求。前兩種的數量由攻擊者決定，寫了等於讓他決定這張表多大。

## 查詢

`GET /api/admin/audit`，只有管理員。回 `{ entries: [{ id, at, event, actorId, target, ip, result, detail }], nextBefore }`，最新的在前。

| 參數 | 意義 |
|---|---|
| `event` | 事件名稱，要在清單裡 |
| `actor` | 成員 ID |
| `result` | `ok` 或 `fail` |
| `from`、`to` | 時間範圍（毫秒），含 `from`、不含 `to` |
| `before` | 游標：只回編號比它小的。下一頁帶上一頁的 `nextBefore` |
| `limit` | 1–200，預設 50 |

- 不合法的參數回 400，不會被拼進 SQL。沒給的篩選條件在 SQL 裡是 `? IS NULL OR …`，敘述本身固定不變。
- 分頁用編號當游標，不用 `OFFSET`：翻頁的同時有新紀錄寫進來，`OFFSET` 會讓同一筆出現兩次。
- `nextBefore` 是 `null` 代表沒有更舊的了。伺服器多取一筆來判斷，所以剛好整除的最後一頁不會給出一個指到空頁的游標。

讀取稽核紀錄本身不寫稽核紀錄。
