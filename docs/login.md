# 密碼登入與首次設定

人類怎麼拿到裝置登入：帳號密碼登入、登入失敗的節流、新站的第一位管理員。拿到 Token 之後的事（認證中介層、每位成員的限流）見 [authentication.md](authentication.md)。

邀請連結與配對還沒做，所以目前除了第一位管理員以外沒有辦法建立其他帳號。

## 檔案

| 檔案 | 意義 |
|---|---|
| [src/auth/password.js](../src/auth/password.js) | 帳號與密碼的規則、雜湊字串的格式、同時進行的雜湊數量上限 |
| [node-password.js](../node-password.js) | Node 專用：用 `node:crypto` 算 scrypt、讀常見密碼清單。放在根目錄是因為 `src/` 不匯入 `node:` 模組 |
| [src/auth/common-passwords.txt](../src/auth/common-passwords.txt) | 常見密碼清單，1 萬筆。由 [scripts/build-common-passwords.mjs](../scripts/build-common-passwords.mjs) 產生 |
| [src/auth/login.js](../src/auth/login.js) | `POST /api/auth/password` |
| [src/auth/login-throttle.js](../src/auth/login-throttle.js) | 登入失敗的計數與等待時間 |
| [src/auth/first-run.js](../src/auth/first-run.js) | 啟動時的準備（設定碼或初始帳號）、`POST /api/setup/first-admin` |
| [src/auth/credentials.js](../src/auth/credentials.js) | 初始帳號的強制改帳密：中介層與 `POST /api/me/credentials` |
| [src/audit.js](../src/audit.js) | 產生一筆稽核紀錄的 `INSERT` |

## 帳號與密碼的規則

| 項目 | 規則 |
|---|---|
| 帳號 | 4 到 30 個字，英數與 `. _ -`，存小寫。登入時不分大小寫。資料庫的 `CHECK` 是同一條規則 |
| 保留帳號 | `admin`。只有設了 `ADMIN_PASSWORD` 的新站會建立它，其他途徑都不能把帳號設成 `admin` |
| 密碼長度 | 12 到 128 個字。以字（Unicode 碼位）計，不是位元組 |
| 常見密碼 | 轉成小寫後在常見密碼清單裡的不收 |
| 與帳號相同 | 不收（不分大小寫） |

- 規則只在**設定**密碼時檢查。登入時不檢查，之後把規則改嚴，舊密碼仍然登得進來。
- 不要求大小寫與符號的組合，也不要求定期更換。依據是 NIST SP 800-63B：長度與禁止清單比組合規則有用。
- 密碼在雜湊之前先做 Unicode 的 NFKC 正規化。同一個字在不同的鍵盤或輸入法可能送出不同的編碼，不正規化的話，換一台裝置就登不進來。

### 常見密碼清單

來源是 [SecLists](https://github.com/danielmiessler/SecLists)（MIT 授權）的 `xato-net-10-million-passwords-1000000.txt`，版本釘在 commit `081acf4308a0822a92d90fbb044f8393985f00ee`。它是外洩資料裡最常出現的 100 萬個密碼，依出現次數排列。

清單只留 12 碼以上、全部是可見 ASCII 字元的，轉成小寫、去掉重複，取最前面的 1 萬筆。原因：比 12 碼短的密碼本來就會被長度規則擋下。直接用「最常見的 1 萬個密碼」的話，裡面 12 碼以上的不到一百筆，等於沒有清單。

授權條款的全文在 [src/auth/common-passwords.LICENSE](../src/auth/common-passwords.LICENSE)。清單在啟動時讀進記憶體（140 KB）。要更新時重新下載來源檔，執行 `node scripts/build-common-passwords.mjs <檔案>`。

## 密碼雜湊

存進 `credentials.pwd_hash` 的字串：

```
scrypt$131072$8$1$<鹽，base64url>$<雜湊，base64url>
       N      r p
```

- **演算法是 scrypt**，參數 N=2^17、r=8、p=1，鹽 16 位元組，輸出 32 位元組。SPEC 原本是 PBKDF2-SHA256 100,000 次（SECURITY-REVIEW 的 S-09）。scrypt 除了算得慢，每次還要佔 128 MiB 記憶體，用顯示卡大量平行猜測的成本高很多。
- **每個密碼一組隨機的鹽。** 兩個人用同一個密碼，雜湊也不一樣；攻擊者不能預先算好對照表，也不能一次算出所有用同一個密碼的人。
- **參數寫在字串裡。** 驗證時照字串自己記的參數算，所以之後調高參數不影響已經存在的密碼。登入成功時，存的參數若比現行設定低，就用現行參數重新雜湊並存回（這是唯一拿得到密碼原文的時刻）。要調高時改 `src/auth/password.js` 的 `SCRYPT_PARAMS`。
- **驗證時願意照著算的參數有上限。** 雜湊字串來自資料庫；資料庫被改過的話，不能讓一個寫著 N=2^30 的字串叫伺服器配置 1 TiB 的記憶體。一次要用到 256 MiB 以上的參數直接當成驗證失敗。
- **比對用固定時間的函式**（`crypto.timingSafeEqual`）。
- Node 的 `crypto.scrypt` 預設的記憶體上限是 32 MiB，用現行參數會丟出錯誤，所以 `node-password.js` 把 `maxmem` 設成 256 MiB。有一支測試確認「不調高就會丟錯」，Node 改了預設值時會提醒回頭看這個設定。
- 在開發用的機器上實測，一次雜湊約 0.2 秒。

### 同時進行的數量

一次雜湊佔 128 MiB。不限制的話，同時送幾十個登入請求就能用光記憶體。`createPasswordHasher()` 做兩層限制：

| 限制 | 預設 | 超過時 |
|---|---|---|
| 同時進行的雜湊 | 2 | 排隊，先到的先做 |
| 排隊等待的數量 | 64 | 回 503 `BUSY`，帶 `Retry-After: 5` |

同時進行的數量是 2 而不是更多，是因為 Node 的 `crypto.scrypt` 跑在 libuv 的執行緒池上。池子預設只有 4 條執行緒，讀檔也用它；全部拿去算雜湊的話，靜態檔就送不出去。

排隊也要有上限：只限制同時進行的數量，擋下的只是記憶體，等待的請求還是會無限累積，每一個都要等前面全部做完。

這個物件有狀態（排隊的清單），由進入點建立一個，從 `deps.passwords` 傳進 `createApp()`，不是模組層級的變數。

## 登入

`POST /api/auth/password`，不需要 Token。

```sh
curl -X POST localhost:3000/api/auth/password \
  -H 'content-type: application/json' \
  -d '{"username":"alice","password":"..."}'
```

| 情況 | 回應 |
|---|---|
| 成功 | 200 `{ token, expiresAt, absoluteExpiresAt, member: { id, name, isAdmin }, mustChangeCredentials }` |
| 少了欄位、型別不對、不是 JSON | 400。不算一次登入嘗試 |
| 密碼錯、帳號不存在、帳號被停用 | 401 `INVALID_CREDENTIALS`，訊息固定是 `Incorrect username or password`。帳號在驗完密碼之後才被停用也一樣：照失敗算，節流的計數不歸零，寫一筆 `login.fail` |
| 這組帳號＋IP 還在等待，或這個 IP 超過上限 | 429 `TOO_MANY_ATTEMPTS`，帶 `Retry-After` |
| 等著算雜湊的請求太多 | 503 `BUSY`，帶 `Retry-After: 5` |

成功時發一組新的裝置登入（`dv_` 開頭）。它有閒置期限（`HUMAN_TOKEN_TTL_HOURS`，預設 720 小時）與絕對期限（`HUMAN_TOKEN_MAX_DAYS`，預設 90 天），細節與裝置的標籤、清單、登出見 [devices.md](devices.md)。Token 原文只出現在這個回應裡，資料庫只存雜湊。所有回應都帶 `Cache-Control: no-store`。

一個請求的處理順序：

1. 檢查本文的形狀。不對就回 400。
2. **先記下這次嘗試**（見下一節）。被擋下就回 429，不驗密碼。
3. 帳號的格式不合法，或密碼長到不可能是密碼（超過 256 個 UTF-16 單位）：直接當成失敗，不算雜湊。這兩種情況和帳號存不存在無關。
4. 查帳號，驗密碼。**帳號不存在時也算一次雜湊**（對一組沒有人知道原文的假雜湊），回應時間才和帳號存在時相近。
5. 成功：發裝置登入、清掉這組的失敗計數、視需要重新雜湊、寫稽核紀錄與給本人的通知，全部在一個交易內。裝置的寫入以「成員仍然是啟用中的人類」為條件：在驗完密碼之後才被停用的人，這一步建不出裝置，回應和密碼錯一樣。

### 不洩漏帳號是否存在

從三個地方都可能分辨出帳號存不存在，三個都要顧到：

| 來源 | 做法 |
|---|---|
| 錯誤訊息 | 密碼錯、帳號不存在、帳號被停用回同一個回應，狀態碼、標頭、本文都相同 |
| 回應時間 | 帳號不存在時也算一次雜湊 |
| 節流的行為 | 不存在的帳號同樣計數、同樣會被要求等待 |

## 登入失敗的節流

計數存在資料庫的 `login_fails` 表，重新啟動不會歸零。有兩個計數：

| 計數 | 鍵 | 規則 |
|---|---|---|
| 帳號＋IP | `acct:<帳號>\|<IP>` | 前 3 次直接驗。第 3 次之後要等 1 秒才能再試，之後每失敗一次加倍（2、4、8…秒），上限 15 分鐘。24 小時沒有再嘗試就重新開始 |
| IP | `ip:<IP>` | 10 分鐘內最多 `AUTH_FAIL_LIMIT` 次（預設 10），不分帳號。固定視窗，從這個 IP 的第一次嘗試起算 |

登入成功時，帳號＋IP 的計數清掉，IP 的計數把這次佔用的還回去。所以成功的登入不佔 IP 的額度。

### 為什麼不鎖帳號

SPEC 的做法是同一個帳號連錯 5 次鎖 15 分鐘（SECURITY-REVIEW 的 S-07）。這等於把「讓你登不進來」的能力交給任何知道你帳號的人：他每 15 分鐘送 5 次錯的密碼，你就永遠登不進來。

以帳號＋IP 計數時，攻擊者從他的 IP 怎麼打，擋到的都只是他自己那一組；本人從別的 IP 登入完全不受影響。代價是攻擊者換 IP 就能多猜幾次，這由密碼的長度與每個 IP 的上限來擋。

### 為什麼先記再驗

如果先驗密碼、失敗才把計數加一，同時送出的 50 個請求讀到的計數都是 0，全部都會被拿去驗，計數形同虛設。

所以每個請求在驗密碼**之前**，先用一個 SQL 敘述完成三件事：檢查是不是還在等待、把計數加一、設定下一次的等待時間。資料庫保證這一步是一個一個來的。輪到第 4 個請求時，第 3 個設下的等待時間已經生效。實測同時送 50 個錯誤的密碼：只有前 3 個被拿去算雜湊，其餘 47 個回 429。

被擋下的嘗試不計入帳號＋IP 的計數，也不延長等待時間。它們沒有驗到密碼，攻擊者沒有從中得到任何資訊；而等待中多按了幾次的本人不該因此等更久。它們仍然計入 IP 的計數。

### 資料表不會被塞滿

- 帳號的格式不合法時（不可能存在），只以 IP 計數，不產生帳號＋IP 的項目。所以鍵只會是「合法格式的帳號＋IP」，不會是任意長的字串。
- 超過 24 小時沒動的項目，在之後的登入嘗試時清掉（最多每分鐘清一次）。
- 等待的終點比「現在加最長等待」還晚的項目當成已經到期：系統時鐘被往回調時，不會有人被擋住整段倒退的時間。

### 目前的「IP」是什麼

連線本身的位址（`node-server.js` 的 `socketAddress`），不看 `X-Forwarded-For` 這類標頭，因為那是用戶端可以自己填的。**伺服器放在反向代理後面時，所有人的 IP 都是代理的位址**：每個 IP 的上限會變成全站的上限，任何人連錯 10 次就能讓全站 10 分鐘內無法登入。怎麼信任代理在 Day 8 處理，在那之前不要放在代理後面對外提供。

`createApp()` 的 `deps.clientIp` 沒有預設值，沒傳就在組裝時丟錯。給一個固定的字串當預設，會安靜地變成上面說的情況。

## 新站的第一位管理員

SPEC 的做法是新站自動建立帳號 `admin`，沒設 `ADMIN_PASSWORD` 時密碼也是 `admin`，而且公開的健康檢查會回報這個站還在用預設帳密（SECURITY-REVIEW 的 S-01）。掃描器打一次健康檢查就知道哪個站可以直接登入。

這裡沒有預設帳號。資料庫裡沒有任何人類成員時，伺服器啟動後二選一：

### 沒設 `ADMIN_PASSWORD`：一次性的設定連結

啟動時在終端機印出：

```
[setup] no administrator yet. Create one within 15 minutes (the link works once):
[setup]   http://127.0.0.1:3000/setup#code=fXv3…（43 個字元）
[setup] Restart the server to get a new link.
listening on http://127.0.0.1:3000
```

拿得到主機輸出的人才拿得到設定碼。網頁還沒做，目前用 `curl`：

```sh
curl -X POST localhost:3000/api/setup/first-admin \
  -H 'content-type: application/json' \
  -d '{"code":"<# 後面 code= 的值>","username":"alice","password":"..."}'
```

成功回 201 `{ id, username }`，之後用這組帳號密碼登入。

- 設定碼是 32 位元組的亂數。資料庫只存它的 SHA-256（`app_settings` 表的 `first_admin_setup`），原文只印在終端機。
- 15 分鐘有效，只能用一次。每次啟動都換一組新的，舊的失效；過期了就重新啟動。
- 設定碼放在網址的 `#` 後面。瀏覽器不會把這一段送給伺服器，所以它不會出現在存取日誌或 `Referer` 裡。
- 沒帶設定碼、設定碼錯、過期、用過、站早就設定完成，都回同一個 403 `SETUP_FORBIDDEN`。匿名訪客分不出這個站設定了沒。
- 先看設定碼，對了才檢查帳號密碼、才算雜湊。帳號或密碼不合規則回 400，不會用掉設定碼。
- 「用掉設定碼」與「建立管理員」在同一個交易裡，條件寫在 SQL 裡。同時送來兩個帶著同一組設定碼的請求，只有一個建得成。
- `GET /api/health` 在任何狀態下都只回 `{"ok":true}`。

### 設了 `ADMIN_PASSWORD`：初始帳號

啟動時建立帳號 `admin`，密碼是 `ADMIN_PASSWORD`。這是給無法看終端機輸出的部署方式用的。

- `ADMIN_PASSWORD` 不符合密碼規則（少於 12 碼、在常見密碼清單裡）時，伺服器拒絕啟動。錯誤訊息裡不會印出密碼本身。
- 這個環境變數只在資料庫裡沒有任何人類成員時有作用。站設定好之後應該把它從環境裡拿掉。
- 用 `admin` 登入後，回應的 `mustChangeCredentials` 是 `true`。改掉帳號與密碼之前，只能呼叫 `GET /api/me` 與 `POST /api/me/credentials`，其他的 API 一律回 403 `MUST_CHANGE_CREDENTIALS`。這是一個掛在認證之後的中介層，和認證一樣是預設拒絕，之後新增的路由不用另外記得擋。
- 「還沒改過」的判斷方式是帳號還叫 `admin`。`admin` 是保留帳號，改帳密時必須換掉，所以不需要另外一個欄位記這件事。

`POST /api/me/credentials`，本文是 `{ currentPassword, username, password }`：

| 情況 | 回應 |
|---|---|
| 成功 | 200 `{ ok: true, username }`。用初始密碼登入的其他裝置全部登出，只留送出請求的這一台 |
| 新帳號是 `admin` | 400 `USERNAME_RESERVED`。帳號與密碼要一起改，只改密碼的話帳號仍然是所有人都猜得到的 `admin` |
| 新密碼不合規則，或和現在的相同 | 400 `WEAK_PASSWORD`，`reason` 是 `too_short`、`too_long`、`common`、`same_as_username` 或 `unchanged` |
| 現在的密碼不對 | 403 `WRONG_PASSWORD`。不是 401：401 會讓用戶端以為登入失效了 |
| 新帳號已經有人用 | 409 `USERNAME_TAKEN` |
| 呼叫的人不是還在用初始帳號 | 409 `NOT_REQUIRED` |

## 稽核紀錄

登入成功與失敗、建立第一位管理員、改掉初始帳密，都寫進 `audit_log`：

| 事件 | 什麼時候 | `target` | `detail` |
|---|---|---|---|
| `login.ok` | 登入成功 | 帳號 | `device <裝置 ID>` |
| `device.new` | 發了一台新的裝置登入（密碼、邀請、配對都會寫，見 [devices.md](devices.md)） | 裝置 ID | `via password` |
| `login.fail` | 密碼被驗過而且失敗，或輸入不可能是對的 | 帳號；帳號不存在時是 `NULL` | `wrong_password`、`no_such_account`、`account_disabled`、`malformed` |
| `setup.first_admin` | 用設定碼建立了管理員 | 成員 ID | |
| `setup.admin_from_env` | 用 `ADMIN_PASSWORD` 建立了初始帳號 | 成員 ID | |
| `password.change` | 改掉了初始帳密 | 新帳號 | |

- 不存在的「帳號」不記下來。有人會把密碼打在帳號欄，而一組密碼的格式很可能剛好也是合法的帳號。代價是從稽核紀錄看不出攻擊者試了哪些不存在的帳號，只看得到來源 IP 與次數。
- `detail` 分得出「帳號不存在」與「密碼錯」，回應分不出。目前沒有任何 API 讀得到這張表；查詢的 API 在 Day 7，只給管理員。
- 被節流擋下的嘗試（429）不寫稽核紀錄，否則未登入的人可以無限制地寫入這張表。
- 成功的那幾筆和它記錄的事在同一個交易裡。
