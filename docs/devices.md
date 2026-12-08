# 裝置登入與安全通知

人類每登入一台裝置，就拿到一組 `dv_` 開頭的 Token，存在 `devices` 表（只存雜湊）。四種登入方式——帳號密碼（[login.md](login.md)）、邀請、配對（[invites-pairing.md](invites-pairing.md)）、主機救援（[recovery.md](recovery.md)）——成功時發的都是這種 Token，回應的欄位也相同。這份文件說明它的期限、裝置清單、登出，以及每次新裝置登入留給本人的通知。Token 的格式與認證中介層見 [authentication.md](authentication.md)。

## 檔案

| 檔案 | 內容 |
|---|---|
| [src/auth/devices.js](../src/auth/devices.js) | 發裝置登入（`prepareDevice`、`issueDeviceStatements`、`newDeviceFollowUps`）、`deviceLabel()`、`GET /api/devices`、兩個登出端點 |
| [src/auth/authenticate.js](../src/auth/authenticate.js) | 認證時檢查兩個期限，並更新 `last_used_at` |
| [src/notices.js](../src/notices.js) | 安全通知的寫入與 `GET /api/me/notices`、`POST /api/me/notices/read` |
| [migrations/001_account_notices.sql](../migrations/001_account_notices.sql) | 新增 `account_notices` 表 |

## 兩個期限

SPEC 的寫法是「720 小時，使用中自動展延」，沒有上限。被偷走的 Token 只要有人一直用，就永遠有效（SECURITY-REVIEW 的 S-06）。現在有兩個期限，兩個都沒過才算有效：

| 期限 | 設定 | 預設 | 從哪裡起算 | 會不會延長 |
|---|---|---|---|---|
| 閒置期限 | `HUMAN_TOKEN_TTL_HOURS` | 720 小時（30 天） | 最後一次使用 | 會，每次使用往後延 |
| 絕對期限 | `HUMAN_TOKEN_MAX_DAYS` | 90 天 | 登入的那一刻 | 不會 |

兩者防的事不同。閒置期限處理「忘在某台電腦上的登入」；絕對期限讓「被偷走而且一直有人在用的 Token」有一個終點。閒置期限不能設得比絕對期限長，否則拒絕啟動。

**用配對換一台新裝置來重新起算絕對期限，現在要先重新驗證。** 配對會發出一台 `created_at` 是現在的新裝置。只要求「已登入」的話，偷到 Token 的人可以自己發起、自己確認、自己領取，把 90 天一直延續下去。所以確認配對（綁定那一步）要求這台裝置在 15 分鐘內驗證過密碼或第二因子；配對來的新裝置本身不算驗證過，不能再拿去確認下一筆（見 [recovery.md](recovery.md)）。同時知道密碼（或第二因子）的攻擊者仍然做得到，但那時候他本來就能直接登入。

資料表的欄位：

| 欄位 | 意義 |
|---|---|
| `created_at` | 絕對期限的起點 |
| `last_used_at` | 最後一次使用的時間 |
| `expires_at` | 閒置期限的終點。使用中會往後延，但存進去的值不超過 `created_at` 加絕對期限 |
| `revoked_at` | 有值就是已經登出 |
| `auth_at` | 這台最後一次驗證密碼或第二因子的時間，重新驗證看這個。0＝沒有（配對來的） |
| `totp_pending` | 1＝只通過了密碼，還沒通過第二因子。這種登入只有 10 分鐘，不出現在裝置清單，見 [two-factor.md](two-factor.md) |
| `pwd_reset_until` | 救援登入後，到這個時間之前可以不帶舊密碼設新密碼 |

認證時的判斷（`findByDeviceToken`）：

1. `revoked_at` 有值，或 `expires_at` 已過 → 401。
2. `last_used_at` 加閒置期限已過 → 401。這是同一個期限用**現在的設定**再算一次。`expires_at` 是寫入當時的設定算的；出事之後把 `HUMAN_TOKEN_TTL_HOURS` 調短並重新啟動，已經閒置很久的裝置存著的終點還在很久以後，只看它的話調短對這些裝置沒有作用。調長則要等裝置下一次使用才會反映到 `expires_at`。
3. `created_at` 加絕對期限已過 → 401。這一條直接從 `created_at` 算，不靠 `expires_at`：就算 `expires_at` 因為程式錯誤或資料被改而延過頭，這一條照樣擋得住。
4. 通過後，距離上次寫入滿 60 秒才更新 `last_used_at` 與 `expires_at`（`touchDevice`）。每個請求都寫的話，讀取的請求也會變成資料庫寫入。

更新是一個有條件的 `UPDATE`：新的 `expires_at` 是 `min(現在＋閒置期限, created_at＋絕對期限)`，條件是 `last_used_at` 至少在 60 秒之前。同時到達的幾個請求只有一個真的寫入；系統時鐘倒退時不會把時間往回寫。

這幾種 401 和其他認證失敗的回應完全相同，分不出是登出、閒置還是到期。

`authenticate()` 的期限沒有預設值，漏傳會在組裝時丟錯。有預設值的話，漏傳會讓期限變成 `NaN`，所有比較都是 false，等於沒有期限。

## 登入成功的回應

```json
{
  "token": "dv_…",
  "expiresAt": 1802592000000,
  "absoluteExpiresAt": 1807776000000,
  "member": { "id": "p_…", "name": "Alice", "isAdmin": false },
  "mustChangeCredentials": false,
  "totpRequired": false
}
```

`expiresAt` 是閒置期限的終點（會隨著使用往後延），`absoluteExpiresAt` 是一定要重新登入的時間。Token 原文只出現在這個回應裡。

## 裝置的標籤

`devices.label` 是從 `User-Agent` 標頭猜出來的「瀏覽器 · 系統」，例如 `Chrome · macOS`。`deviceLabel()` 的輸出只會是幾個固定的字（Chrome、Firefox、Safari、Edge、Opera；Windows、macOS、Linux、iOS、Android），認不出來就留空。

標頭的原文不存、不顯示。這個標籤會出現在裝置清單與配對的確認畫面上，而標頭是對方可以任意填的；原樣顯示等於讓未登入的人決定畫面上出現什麼文字。標籤仍然是對方自己報的，只能當提示，不能當證據。

## 裝置清單與登出

| API | 說明 |
|---|---|
| `GET /api/devices` | 自己還有效的裝置：`id`、`label`、`createdAt`、`lastUsedAt`、`expiresAt`、`absoluteExpiresAt`、`current`（是不是現在這一台）。已登出與已過期的不列 |
| `POST /api/devices/:id/logout` | 登出自己的某一台（可以是現在這一台）。不帶本文 |
| `POST /api/auth/logout` | 登出現在這一台。不帶本文 |

三條都要登入，而且只有人類能用（AI 的 Token 回 403 `HUMAN_ONLY`）。

- 登出的 `UPDATE` 條件裡有 `participant_id = 自己`。別人的裝置、不存在的 ID、已經登出的裝置，都改不到任何一列，回同一個 404。
- 登出的同時，這位成員「已確認、還沒被領走」的配對全部作廢（同一個交易）。登出常常是「我剛剛確認了不該確認的配對」或「這組登入被偷了」的反應；不作廢的話，對方在 5 分鐘內仍然領得到一組新的登入。作廢的是這位成員的全部，不只是被登出的那一台確認的；正在進行的正常配對也要重來一次。
- 登出立刻生效：Token 存在資料庫，下一個請求就查不到有效的裝置。這是不用 JWT 的理由之一——無狀態的 Token 在到期之前撤銷不了。
- `POST /api/auth/logout` 列在「先改初始帳密」的放行清單裡：還在用初始帳號 `admin` 的人也要能登出。

## 發裝置登入

三種登入方式共用 `src/auth/devices.js` 的函式，所以每一次發出新的裝置登入，一定會在同一個交易裡多寫兩筆：

| 寫到哪裡 | 內容 |
|---|---|
| `audit_log` | 事件 `device.new`，`actor_id` 是成員、`target` 是裝置 ID、`ip` 是這次登入的來源、`detail` 是 `via password`／`via invite`／`via pair`／`via rescue` |
| `account_notices` | 給本人的通知，`kind` 是 `device.new`，`detail` 是 `{ deviceId, label, ip, via }` |

裝置的 `INSERT` 是有條件的：成員必須是啟用中的人類（配對另外要求那筆配對已確認、還沒領走）。稽核紀錄與通知又以「這台裝置真的建立了」為條件。`batch` 不是互動式交易，中途不能用程式判斷，所以這些「前一步成功才做」的關係都寫成 SQL 的條件。呼叫端看第一個敘述的 `changes` 是不是 1。

一個實際的例子：成員在「驗完密碼」與「寫入裝置」之間被停用。裝置建不出來，回應和密碼錯一樣，稽核紀錄與通知也不會寫。

## 安全通知

`account_notices` 是只給本人看的紀錄。它和稽核紀錄記的是同一件事，但對象不同：稽核紀錄給管理員查，通知給帳號的主人看。帳號被別人登入時，最先有機會發現的是主人自己。

| API | 說明 |
|---|---|
| `GET /api/me/notices` | 自己最新的 50 筆，最新的在前：`{ unread, notices: [{ id, at, kind, detail, read, thisDevice }] }` |
| `POST /api/me/notices/read` | 本文 `{ "upTo": 編號 }`，把編號小於等於它的標為已讀，回 `{ ok, marked }` |

- 寫入的一定是伺服器。沒有新增、修改、刪除通知的 API。
- 查詢條件是 `c.get('me').id`，沒有任何參數可以指定別人。
- 標為已讀要帶編號而不是「全部」：讀取之後才出現的通知不會被順便標掉。
- 通知裡的 `deviceId` 就是裝置清單裡的 ID。看到不認得的登入，可以直接登出那一台。
- **「這台裝置登入了」的那一筆，那台裝置自己標不掉。** 用偷來的密碼或騙來的配對登入的人，如果能用剛拿到的登入把通知標為已讀，主人下次只會看到 0 則未讀。所以這一筆（`thisDevice: true`）要由另一台裝置來標；在那台裝置自己的 `unread` 裡也不計入，因為對本人來說「我剛剛在這台登入了」不是需要處理的消息。
- 這擋不住登入兩次、讓兩台互相標掉的人。那時候留下的是兩筆稽核紀錄，以及裝置清單上多出來的兩台。

目前有五種：`device.new`（新裝置登入）、`password.change`、`rescue.use`、`totp.enable`、`totp.disable`。「自己標不掉」只適用於 `device.new`。

## 不做登入碼

SPEC §5.1 的「登入碼」是一組長期有效、可以直接拿來登入的字串，等同一組永不過期的密碼（S-06）。這裡不做：邀請連結與配對已經涵蓋「不輸入密碼就登入一台裝置」的用途。`POST /api/auth/code`、`GET｜POST /api/me/login-code` 都不存在；`participants.token_hash` 在人類那一列永遠不會被當成憑證。
