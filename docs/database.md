# 資料庫

資料庫是 SQLite，用 Node 內建的 `node:sqlite`，檔案在 `DATA_DIR/switch.db`。這份文件說明轉接層的介面、資料表的共通寫法、升級機制，以及幾個實測出來的 `node:sqlite` 行為。

## 檔案

| 檔案 | 意義 |
|---|---|
| [src/db.js](../src/db.js) | 轉接層的契約：介面的說明、參數檢查（`checkStatement`、`checkBatch`）、錯誤類別 `DbError`。不碰資料庫，不匯入 `node:` 模組 |
| [node-db.js](../node-db.js) | Node 版的轉接層：`openDatabase(file)` 包裝 `node:sqlite`；`prepareDataDir()` 處理權限；`runScript()` 與 `setupDatabase()` 給升級機制用 |
| [src/schema.sql](../src/schema.sql) | 最新的完整結構，目前 16 張表、三個觸發器 |
| [src/migrations.js](../src/migrations.js) | `migrate()`：決定要建表還是套用升級檔。SQL 內容由外部傳入，自己不讀檔 |
| [migrations/README.md](../migrations/README.md) | 升級檔的規則。目前有兩個升級檔：`001_account_notices.sql`、`002_recovery_totp_audit.sql` |

`node-db.js` 放在根目錄而不是 `src/`，理由見 [architecture.md](architecture.md) 的「換執行環境」：`src/` 不匯入 `node:` 模組。

## 轉接層的介面

業務程式拿到的 `db` 只有四個方法（加上關閉用的 `close`），全部回傳 Promise：

| 方法 | 回傳 |
|---|---|
| `db.get(sql, params)` | 第一列；查不到回 `null` |
| `db.all(sql, params)` | 所有列的陣列 |
| `db.run(sql, params)` | `{ changes, lastInsertRowid }` |
| `db.batch([{ sql, params }, ...])` | 每個敘述的 `{ changes, lastInsertRowid }`。全部在一個交易內，任何一個失敗就全部還原 |

```js
const me = await db.get('SELECT id, kind FROM participants WHERE token_hash = ?', [hash]);
```

幾個設計上的決定：

- **值只能從 `params` 進去。** 沒有任何把值拼進 SQL 的輔助函式，之後也不要加。`test/abuse/sql.test.js` 會掃描程式碼，樣板字串裡同時有 SQL 與 `${` 就失敗。
- **一開始就是非同步。** `node:sqlite` 是同步的，但 Cloudflare 的 D1 不是。現在就回傳 Promise，之後換執行環境不用改每一個 handler。
- **`batch` 收的是敘述陣列，不是回呼函式。** D1 沒有「開始交易、做一些事、再決定要不要提交」的互動式交易。代價是交易中途不能用程式判斷；「邀請還沒用過才建立成員」這類邏輯要寫進 SQL 的條件裡（做法見 [invites-pairing.md](invites-pairing.md) 的「一次性的競爭條件」）。
- **方法內部沒有 `await`。** 一次呼叫從頭到尾在同一個事件迴圈回合內完成，所以 `batch` 的 `BEGIN` 到 `COMMIT` 之間不會插進別的請求。
- **錯誤一律是 `DbError`**，以 rejected Promise 的形式出現。`err.kind` 是 `unique`、`check`、`foreign_key`、`not_null`、`usage` 或 `other`，handler 可以用它把「名稱重複」轉成 409，不用解析訊息。沒被接住的 `DbError` 會被 `onError` 變成固定的 500，訊息只進日誌。

### 參數檢查

每次呼叫在碰資料庫之前先檢查，不符合的以 `kind: 'usage'` 拒絕：

- `params` 必須是陣列，長度等於 SQL 裡 `?` 的數量。只支援 `?`，不支援 `?1`、`:name` 這類編號或具名參數。
- 每個值只能是 `null`、不含 NUL 的字串、有限的數字、`bigint` 或 `Uint8Array`。整數（`number` 或 `bigint`）必須在 ±(2^53 − 1) 之內。布林值請用 `0`／`1`。
- 一次呼叫只能有一個敘述。多個敘述用 `batch`。
- 不收會改變連線狀態的敘述（見下一節）。

這些檢查是因為 `node:sqlite` 在下面幾種情況不會報錯，或是報的錯看不出原因（Node 22.23.4 與 24.11.1 實測）：

| 傳入的值 | `node:sqlite` 的行為 |
|---|---|
| 一般物件 | 當成具名參數。空物件 `{}` 不報錯，`?` 綁成 `NULL`；`{ id: 1 }` 丟出 `Unknown named parameter 'id'` |
| `NaN` | 存成 `NULL` |
| 參數比 `?` 少 | 沒給的 `?` 綁成 `NULL`。`UPDATE … SET token_hash = ? WHERE id = ?` 少給一個就安靜地什麼都沒改 |
| 超出 ±(2^53 − 1) 的整數，例如 `2 ** 60` 或 `2n ** 60n` | 存得進去，但之後讀到那一列就丟出 `Value is too large to be represented as a JavaScript number`，那張表的列表查詢全部失敗 |
| 一個字串裡有多個敘述 | 只執行第一個，後面的被安靜地忽略，回報成功 |
| 含 NUL 字元的字串，例如 `'alice\0x'` | 整串存進去（9 個位元組），但讀回來與 `length()` 都只到 NUL 為止。資料庫裡的值與程式看到的值不一樣，唯一性檢查與顯示都可能被騙過 |

`?` 的數量由 [src/db.js](../src/db.js) 的 `scanSql` 數出來，它會跳過字串、註解與加了引號的名稱。「後面還有沒有第二個敘述」由 SQLite 自己判斷：`prepare()` 之後比對它實際取用的那一段（`sourceSQL`）與原本的字串。

### 不收的敘述

整個程式共用一條連線，所以會改變「連線狀態」的敘述在 `get`、`all`、`run`、`batch` 都被拒絕（`kind: 'usage'`）。判斷方式是看敘述的第一個字，前面的空白、註解與分號會先跳過。

| 敘述 | 原因 |
|---|---|
| `BEGIN`、`COMMIT`、`END`、`ROLLBACK`、`SAVEPOINT`、`RELEASE` | 交易由 `batch` 管理。`batch` 中途的 `COMMIT` 會讓「全部還原」失效；單獨一個 `BEGIN` 會讓連線卡在交易裡，之後每個 `batch` 都失敗 |
| `PRAGMA`、`ATTACH`、`DETACH`、`VACUUM` | `PRAGMA foreign_keys = OFF` 會關掉之後所有請求的外鍵檢查，直到重啟 |
| `EXPLAIN` | SQLite 在準備敘述時就套用 `PRAGMA` 的設定。實測 `EXPLAIN PRAGMA foreign_keys = OFF` 真的會關掉外鍵檢查 |

要讀設定值時用表格函式。實測 `foreign_keys`、`defer_foreign_keys`、`ignore_check_constraints`、`writable_schema`、`query_only`、`journal_mode` 這幾個都不能用它寫入：

```js
await db.get('SELECT foreign_keys FROM pragma_foreign_keys');
```

## 連線設定

每次開啟都會設定（[node-db.js](../node-db.js) 的 `openDatabase`）：

| 設定 | 理由 |
|---|---|
| `PRAGMA foreign_keys = ON` | SQLite 的外鍵檢查是每條連線的設定，預設關閉 |
| `PRAGMA journal_mode = WAL` | 讀取不擋寫入，寫入不擋讀取。記憶體資料庫沒有 WAL |
| `PRAGMA busy_timeout = 5000` | 另一個程序正在寫入時等最多 5 秒，不立刻失敗。救援腳本（`scripts/admin-rescue.js`）會在伺服器開著的時候同時開這個檔案 |

WAL 模式下資料庫是三個檔案：`switch.db`、`switch.db-wal`、`switch.db-shm`。最近的寫入可能還在 `-wal` 裡，所以**備份不能只複製 `switch.db`**。伺服器正常關閉（SIGINT、SIGTERM）時會把 `-wal` 寫回主檔並刪掉它。備份功能在 Day 29。

## 檔案權限

啟動時 `prepareDataDir()` 把 `DATA_DIR` 設成 `0700`、`switch.db` 設成 `0600`，同一台主機上的其他使用者讀不到。

- 資料夾不存在時由程式建立。`mkdir` 給的權限會被 umask 削掉，所以建立之後再 `chmod` 一次。
- **既有的資料夾不會被改權限。** `DATA_DIR` 是使用者給的路徑，設成 `.`、家目錄或共用資料夾時，自動 `chmod` 會把其他人鎖在外面。群組或其他人有任何權限，或資料夾屬於別的使用者時，伺服器拒絕啟動，訊息裡有要執行的 `chmod 700 <路徑>`。以 root 執行時不檢查擁有者。
- 既有的 `switch.db` 權限太寬時會被收緊成 `0600`。
- 資料庫檔由程式先建立再交給 SQLite。讓 SQLite 自己建的話，權限是 `0644` 扣掉 umask。
- `-wal` 與 `-shm` 由 SQLite 建立，權限會跟主檔相同（測試有確認）。
- Windows 沒有這套權限，`chmod` 在那裡沒有作用。

## 資料表的共通寫法

完整定義與每個欄位的說明在 [src/schema.sql](../src/schema.sql)。

| 寫法 | 理由 |
|---|---|
| 每張表都是 `STRICT` | 欄位宣告成 `INTEGER` 就只收整數。沒有 `STRICT` 時，SQLite 會把轉不成數字的字串原樣存進 `INTEGER` 欄位（型別親和性） |
| 時間是 `INTEGER`，Unix 毫秒 | 就是 `Date.now()`。可以直接比大小。`0` 代表「從來沒有」，`NULL` 代表「還沒發生」 |
| 布林值是 `INTEGER` 加 `CHECK (x IN (0, 1))` | SQLite 沒有布林型別 |
| 列舉值用 `CHECK (x IN (...))` | 例如 `participants.kind` 只能是 `human` 或 `ai` |
| Token、邀請碼、救援碼只有 `*_hash` 欄位 | 資料庫外洩時拿不到能用的憑證 |
| 指向別張表的欄位都有 `REFERENCES` | 例外是 `audit_log`：登入失敗的對象可能不存在，紀錄也不該因為別張表而寫不進去 |

應用程式檢查過的規則，資料庫再檢查一次。應用程式的檢查可能漏掉一條路徑，或被之後的修改繞過；資料庫的約束是每一筆寫入都會經過的最後一道。目前由資料庫把關的規則：

- AI 一定有所屬人類，人類一定沒有。
- 管理員只能是人類，而且同時只有一位（部分唯一索引）。
- 帳號是 4 到 30 個字的小寫英數與 `. _ -`。
- 同一個人對同一個專案同時只能有一筆等待中的加入申請。
- 邀請、配對、救援連結的到期時間晚於建立時間。

## 與 SPEC 的資料模型不同的地方

| 項目 | SPEC | 這裡 | 原因 |
|---|---|---|---|
| 成員的所屬專案 | `participants.projects`，逗號分隔 | 沒有這一欄。Day 9 用 `project_members` 表 | 計畫 Day 9：關聯表才能用外鍵與索引 |
| 密碼雜湊 | PBKDF2 | 欄位只規定非空字串 | 計畫 Day 5 改用 scrypt |
| `pair_codes` | 已登入裝置產生 6 位數配對碼 | 新裝置發起：配對 ID 的雜湊、顯示碼、發起來源 | 計畫 Day 6 的反向流程 |
| `login_fails` | 以帳號為鍵 | 以程式決定的 `key` 為鍵 | 計畫 Day 5 要同時以「帳號＋IP」與 IP 計數 |
| 時間欄位 | 有的是 ISO 字串，有的是整數 | 全部是整數毫秒 | 一致，而且能直接比大小 |
| `audit_log` | 沒有 | 新增 | SECURITY-REVIEW 的 S-15 |
| `devices.expires_at` | 到期時間，使用中展延，沒有上限 | 閒置期限的終點；絕對期限另外從 `created_at` 算 | SECURITY-REVIEW 的 S-06。見 [devices.md](devices.md) |
| `account_notices` | 有，沒有列出欄位 | `participant_id`、`at`、`kind`、`detail`（JSON）、`read_at` | 第一個升級檔 `001_account_notices.sql` 加的 |
| `devices` | 有 | 多三欄：`auth_at`、`totp_pending`、`pwd_reset_until` | 第二個升級檔用 `ALTER TABLE ADD COLUMN` 加的。見 [recovery.md](recovery.md) |
| `totp`、`totp_backup_codes` | 沒有 | 新增 | 第二因子。`totp.secret` 是唯一以可還原的形式存放的秘密，見 [two-factor.md](two-factor.md) |
| `audit_log` 的觸發器 | 沒有 | `audit_log_no_update`、`audit_log_no_delete`、`audit_log_no_replace` | 只增不改，見 [audit.md](audit.md) |

`participants` 目前只有到 Day 11 會用到的欄位。角色六題、頭像、待命時間、叫醒次數等到用到的那一天再用升級檔加上。

## 升級機制

規則與各種情況的行為寫在 [migrations/README.md](../migrations/README.md)。這裡說明實作上的幾個重點。

- **全新的資料庫只執行 `schema.sql`**，升級檔全部標為已套用但不執行。所以改結構時兩邊都要改，漏了其中一邊，新站與舊站的結構就會不同。
- **每個升級檔一個交易**，「執行腳本」與「在 `schema_migrations` 記一筆」一起提交。不會出現「執行了但沒記錄」或反過來的狀態。
- **升級檔一個敘述一個敘述執行**（`runScript`）。敘述的邊界由 SQLite 判斷：`prepare()` 只取第一個敘述，`sourceSQL` 說明它取到哪裡，執行完再準備下一個。不能自己用分號切開，因為觸發器的 `BEGIN…END` 裡面就有分號。這條路沒有參數，只能跑程式庫裡的檔案；業務程式拿到的 `db` 物件上沒有這個方法。
- **升級檔裡的 `BEGIN`、`COMMIT`、`ROLLBACK` 在執行之前就被擋下。** 整份用 `exec()` 執行的話，`COMMIT; BEGIN;` 會在中途提交前半，事後檢查「還在不在交易裡」看不出來，也來不及還原。`PRAGMA` 在升級檔裡是允許的。
- **提交之前跑 `PRAGMA foreign_key_check`**，有資料違反外鍵就整個還原。
- **`schema.sql` 與升級檔要對得起來。** `test/fixtures/schema-baseline.sql` 是第一個升級檔出現之前的 `schema.sql`。`test/migrations.test.js` 從它開始套用 `migrations/` 裡全部的升級檔，再和直接執行 `schema.sql` 的結果比對每一張表、每一個索引的定義（去掉註解與多餘的空白之後）。只改了其中一邊，這個測試就會失敗。
- **在開埠之前完成。** 資料庫開不了、升級失敗、資料庫比程式新時，伺服器印出一行 `[db] …` 並以代碼 1 結束。

啟動時會印出做了什麼；沒有東西要做就不印：

```
[db] created a new database in /path/to/data
[db] applied migration 001_add_nickname.sql
```
