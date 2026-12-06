# 文件

文件以主題分檔。每完成一段工作，把內容併進對應的主題，不要另開以日期命名的檔案。

目前的進度：一個用 Hono 寫的伺服器骨架，加上 SQLite 資料庫與升級機制、Token 認證與每位成員的限流、帳號密碼登入、新站的第一位管理員、裝置登入的期限與登出、邀請連結、裝置配對。`/api/` 底下的路由預設都要帶 `Authorization: Bearer <token>`，公開的只有七條。所有錯誤回應都是 `{ "error": { "code", "message" } }`。

| API | 需要登入 | 用途 |
|---|---|---|
| `GET /api/health` | 否 | 回 `{"ok":true}` |
| `POST /api/auth/password` | 否 | 帳號密碼登入，成功回一組裝置登入 |
| `POST /api/setup/first-admin` | 否，但要帶啟動時印在終端機的設定碼 | 建立第一位管理員 |
| `GET /api/me` | 是 | 目前成員的基本資料 |
| `POST /api/me/credentials` | 是 | 改掉初始帳號 `admin` 的帳號與密碼 |
| `GET /api/devices` | 是，人類 | 自己還有效的裝置 |
| `POST /api/devices/:id/logout`、`POST /api/auth/logout` | 是，人類 | 登出自己的某一台、登出現在這一台 |
| `GET /api/me/notices`、`POST /api/me/notices/read` | 是，人類 | 給本人的安全通知（新裝置登入） |
| `GET｜POST /api/invites`、`POST /api/invites/:id/regenerate`、`/cancel` | 是，管理員 | 邀請連結的管理 |
| `POST /api/auth/invite/peek`、`POST /api/auth/invite` | 否，但要帶邀請碼 | 看邀請是否有效；用邀請建立成員並登入 |
| `POST /api/auth/pair/start`、`POST /api/auth/pair/claim` | 否 | 新裝置發起配對、領取登入 |
| `POST /api/devices/pair/confirm` | 是，人類 | 已登入的裝置輸入新裝置上的顯示碼並確認 |

新站啟動後會在終端機印出一次性的設定連結，用它建立第一位管理員。之後由管理員發邀請連結建立其他成員；已經登入的人可以用配對讓另一台裝置登入。

| 文件 | 內容 |
|---|---|
| [architecture.md](architecture.md) | 請求經過的三層、中介層順序、每個檔案負責什麼、換執行環境的考量 |
| [configuration.md](configuration.md) | 怎麼執行、環境變數 |
| [authentication.md](authentication.md) | Token 的格式與儲存、認證中介層、公開路徑清單、每位成員的限流 |
| [login.md](login.md) | 帳號與密碼的規則、密碼雜湊、登入、登入失敗的節流、新站的第一位管理員、稽核紀錄 |
| [devices.md](devices.md) | 裝置登入的閒置期限與絕對期限、裝置清單、登出、新裝置登入的安全通知 |
| [invites-pairing.md](invites-pairing.md) | 邀請連結、一次性憑證的競爭條件、裝置配對（反向流程）與它的上限、攻擊者會怎麼做 |
| [database.md](database.md) | 資料庫轉接層的介面、參數檢查、檔案權限、資料表的共通寫法、升級機制 |
| [http-hardening.md](http-hardening.md) | 本文上限、逾時、Host 標頭、路徑穿越、隱藏檔、單頁應用回退、錯誤訊息 |
| [testing.md](testing.md) | 測試檔案、測試工具、容易空過的測試 |
| [dependencies.md](dependencies.md) | 相依套件的取捨、安裝設定、CI |
| [threat-model.md](threat-model.md) | 威脅模型（參與者、信任邊界、STRIDE） |
| [abuse-cases.md](abuse-cases.md) | 濫用情境清單 |
| [plan-deviations.md](plan-deviations.md) | 實作與計畫不同的地方 |
| [known-limitations.md](known-limitations.md) | 待辦與已知限制 |

`index.html` 與 `full.html` 是威脅模型與濫用情境的網頁版，由 `scripts/build-docs-html.mjs` 產生。
