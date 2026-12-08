# 重新驗證、改密碼、主機救援

復原的路徑是最弱的一環：攻擊者不用破解密碼，只要走得通復原流程。這份文件說明登入之後「再證明一次是本人」的機制，以及密碼忘了、驗證器遺失之後怎麼回來。第二因子本身見 [two-factor.md](two-factor.md)。

## 檔案

| 檔案 | 內容 |
|---|---|
| [src/auth/authenticate.js](../src/auth/authenticate.js) | `requireRecentAuth()`、`requireAdminTotp()` |
| [src/auth/reauth.js](../src/auth/reauth.js) | `POST /api/auth/reauth`、`verifyCurrentPassword()`（三個地方共用的密碼驗證與節流） |
| [src/auth/password-change.js](../src/auth/password-change.js) | `PUT /api/me/password` |
| [src/auth/rescue.js](../src/auth/rescue.js) | `createRescueLink()`、`POST /api/auth/rescue` |
| [scripts/admin-rescue.js](../scripts/admin-rescue.js) | 主機上執行的救援腳本（`npm run admin-rescue`） |
| [src/auth/credentials.js](../src/auth/credentials.js) | `sessionGate()`：擋住「登入了但還不能用」的登入 |

## 重新驗證

登入狀態不等於可以做任何事。裝置登入可以放 90 天，而它可能是被偷走的。所以敏感操作另外要求「這台裝置最近幾分鐘內驗證過」，否則回 403 `REAUTH_REQUIRED`：

```json
{ "error": { "code": "REAUTH_REQUIRED", "message": "…", "method": "password", "maxAgeMinutes": 15 } }
```

`method` 告訴用戶端該請使用者輸入什麼。驗證的時間記在 `devices.auth_at`，是每台裝置各自的。

| 這位成員 | 什麼算驗證過 |
|---|---|
| 沒有啟用第二因子 | 用密碼登入、用邀請設定密碼、`POST /api/auth/reauth` 再輸入一次密碼 |
| 啟用了第二因子 | 只有通過 TOTP 或備用碼（登入的第二步，或 `POST /api/auth/totp`） |
| 兩者都算 | 救援登入 |

- **啟用了第二因子的人，密碼不算。** 否則偷到裝置登入又知道密碼的人，可以用密碼把第二因子關掉。對這些人呼叫 `POST /api/auth/reauth` 回 409 `TOTP_REQUIRED`。
- **配對來的裝置不算驗證過**（`auth_at` 是 0）。它沒有輸入過密碼或代碼。
- 時鐘倒退不會讓舊的驗證變新：驗證時間比現在晚的也不算。

目前要求重新驗證的操作：

| 操作 | 多久之內 |
|---|---|
| 確認配對（綁定那一步） | 15 分鐘 |
| 設定第二因子 | 15 分鐘 |
| 停用第二因子 | 5 分鐘 |
| 改密碼（啟用了第二因子的人） | 15 分鐘 |

確認配對要重新驗證，是為了關掉 S-06 留下的洞：綁定會發出一組新的裝置登入，絕對期限從頭算起。只要求「已登入」的話，偷到裝置登入的人可以自己發起、自己確認、自己領取，每 90 天換一台新的。現在他還需要密碼或第二因子；換到的新裝置也沒有驗證過，不能再拿去確認下一筆。

### `POST /api/auth/reauth`

本文 `{ "password": "…" }`，回 `{ ok, authAt }`。密碼錯回 403 `WRONG_PASSWORD`（不是 401，那會讓用戶端以為登入失效了）。

密碼的驗證有自己的節流，改密碼、改初始帳密、重新驗證三個地方共用：**每位成員連錯 5 次之後開始要等**，等待時間從 1 秒起每次加倍，最長 15 分鐘（`STEP_UP_THROTTLE`，和登入用同一個敘述，先記再驗）。等待中回 429，連對的密碼也不驗。

以成員為單位而不是成員＋IP：會打到這裡的人已經拿著那位成員的裝置登入，換 IP 不該讓他多猜幾次。代價是拿著被偷的登入的人可以讓本人在重新驗證時要等；登入本身不受影響（它以帳號＋IP 計）。

## 改密碼

`PUT /api/me/password`，本文 `{ "currentPassword": "…", "password": "…" }`，回 `{ ok, devicesLoggedOut }`。

使用者改密碼往往是因為懷疑帳號被盜，所以成功之後在同一個交易裡：

- 其他裝置全部登出，只留送出請求的這一台。它們的下一個請求回 401。
- 這位成員已確認、還沒被領走的配對全部作廢。
- 寫一筆稽核紀錄 `password.change`，留一筆通知給本人。

| 情況 | 回應 |
|---|---|
| 沒帶 `currentPassword` | 400 |
| 舊密碼錯 | 403 `WRONG_PASSWORD`，寫一筆失敗的稽核紀錄 |
| 連錯太多次 | 429 `TOO_MANY_ATTEMPTS` |
| 啟用了第二因子、15 分鐘內沒有通過 | 403 `REAUTH_REQUIRED` |
| 新密碼不合規則，或和舊的相同 | 400 `WEAK_PASSWORD`，`reason` 是原因（`unchanged`、`too_short`、`common`…） |
| 同時有另一個請求也在改 | 409 `CONFLICT`。`UPDATE` 的條件裡帶舊的雜湊，只有先執行的那個換得掉 |

後面的敘述（登出、作廢配對、稽核、通知）都以「密碼真的換成這一組了」為條件。新的雜湊帶著隨機的鹽，不會和別的請求算出來的一樣，所以「資料庫裡現在是這個雜湊」就代表是這個交易換的。

## 主機救援

管理員忘了密碼、遺失驗證器、所有裝置都登出了，還進得來的最後一條路。

```
npm run admin-rescue
npm run admin-rescue -- <帳號>            先確認這個帳號就是管理員
npm run admin-rescue -- --origin https://switch.example.com
```

腳本直接開資料庫檔，不經過伺服器，不需要任何登入，印出一條連結（`/rescue#code=…`）。伺服器可以開著。

**它的安全性完全來自「要能在主機上執行程式、讀得到資料庫檔」。** 那個人本來就能直接改資料庫。沒有任何 API 能產生救援連結；`createRescueLink()` 只被這支腳本呼叫。

- 只給管理員。有給帳號時，那個帳號不是管理員就拒絕，而且不說那個帳號存不存在。一般成員由管理員處理，不經過主機。
- 15 分鐘有效，只能用一次。資料庫只存雜湊。產生新的會讓舊的作廢。
- 腳本找資料庫的方式和伺服器相同（`DATA_DIR`，沒設就是程式旁邊的 `data/`）。檔案不在就報錯，不會建立一個空的。
- 是誰在主機上執行的（`使用者@主機名稱`）記在 `rescue_links.created_by`；稽核紀錄寫 `rescue.create`。

### `POST /api/auth/rescue`

本文 `{ "code": "…" }`，公開路由。成功時回應和其他登入相同，另外多一個 `passwordResetUntil`。同一個交易裡：

- 建立一組新的裝置登入，**不等第二因子**。否則遺失驗證器就永遠進不來。
- 其他裝置全部登出、未領走的配對作廢、其他還沒用掉的救援連結作廢。
- 寫稽核紀錄 `rescue.use` 與 `device.new`，留兩筆通知給本人。略過第二因子是這條路的代價，所以一定留下痕跡。

救援登入之後：

- **30 分鐘內可以不帶舊密碼設新密碼**（`PUT /api/me/password` 只帶 `password`）。這個資格記在伺服器的裝置那一列（`pwd_reset_until`），用一次就沒了。
- 算是驗證過，所以可以停用遺失的驗證器，再重新設定一組。
- 還在用初始帳號 `admin` 的管理員，`POST /api/me/credentials` 同樣可以不帶舊密碼。沒有這一條的話他會卡住：那是他唯一能呼叫的端點，而它要他不知道的密碼。

代碼不對、過期、用過了、那個人已經不是啟用中的管理員：同一個 403 `RESCUE_INVALID`。裝置的 `INSERT` 只有在連結仍然有效、那個人仍然是啟用中的管理員時才成立（條件在 SQL 裡，產生時與使用時各檢查一次），同時送來的 20 個請求只有一個成功。

代碼是 256 位元的亂數，所以這個端點沒有失敗次數的限制。

## 管理員要有第二因子

`requireAdminTotp()`：還沒啟用第二因子的管理員回 403 `TOTP_SETUP_REQUIRED`。目前套用在會發出「能變成一位新成員」的憑證的操作：

- `POST /api/invites`
- `POST /api/invites/:id/regenerate`

列出與取消邀請、查稽核紀錄不用：它們不會增加任何人的權限。之後的成員管理（停用成員、轉交管理員）做到時要套用。

## 「登入了但還不能用」

`sessionGate()` 掛在認證與限流之後，擋兩種狀態，都是預設拒絕（之後新增的路由不用另外記得擋）：

| 狀態 | 可以呼叫的 | 其他一律 |
|---|---|---|
| 只通過密碼、還沒通過第二因子 | `POST /api/auth/totp`、`POST /api/auth/logout` | 403 `SECOND_FACTOR_REQUIRED` |
| 還在用初始帳號 `admin` | `GET /api/me`、`POST /api/me/credentials`、`POST /api/auth/logout` | 403 `MUST_CHANGE_CREDENTIALS` |
