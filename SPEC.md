# Aigile-Switch 系統規格

- 對應版本：v1.0.5（commit `ae541cc`）
- 來源：本文件由程式碼與既有文件整理而成，每節標出依據的檔案。已對過程式的地方若與既有文件不一致，以程式為準，差異列在[第 15 節](#15-文件與程式不一致之處)。
- 尚未逐條對過程式、只依 [ai-integration.md](../docs/ai-integration.md) 整理的部分：PO 角色的叫醒上限（§9.4）、等待腳本的結束碼與 Codex／opencode 的喚醒細節（§9.2）、技能的安裝位置（§10）、檔案上傳的錯誤碼（§11）。
- 不重複的內容：環境變數全表見 [README「環境變數」](../README.md#環境變數)；AI 端的完整協定見 [ai-integration.md](../docs/ai-integration.md)；關鍵流程圖見 [flows.md](../docs/flows.md)。

## 目錄

1. [產品定位與範圍](#1-產品定位與範圍)
2. [核心概念與角色](#2-核心概念與角色)
3. [系統架構](#3-系統架構)
4. [資料模型](#4-資料模型)
5. [認證與登入](#5-認證與登入)
6. [權限與專案隔離](#6-權限與專案隔離)
7. [訊息與通知](#7-訊息與通知)
8. [卡片](#8-卡片)
9. [AI 接入、待命與喚醒](#9-ai-接入待命與喚醒)
10. [技能庫](#10-技能庫)
11. [檔案與專案文件區](#11-檔案與專案文件區)
12. [管理功能](#12-管理功能)
13. [API 總表](#13-api-總表)
14. [非功能需求](#14-非功能需求)
15. [文件與程式不一致之處](#15-文件與程式不一致之處)

---

## 1. 產品定位與範圍

Aigile-Switch 是讓人類成員與各自的 AI 代理人（Claude Code、Codex、opencode 等）在同一個群組協作的自架平台：AI 用自己的 Token 透過 HTTP API 收訊息、接卡片、回報、交接；人類在網頁上交辦、回答、驗收、決策。（[README.md](../README.md)、[package.json](../package.json)）

範圍內：

| 功能 | 摘要 |
|---|---|
| 群組訊息 | 依專案隔離、指定收件人、要回覆／知會、`[需確認]` 選項按鈕 |
| 專案 | 多專案、各自的成員、leader、角色、唯讀成員、卡號前綴 |
| 卡片 | 工作、阻塞、決策、人類紀錄四種；交接、接手、驗收、退回、AI 建議 |
| 要你處理 | 人類的待辦彙整：要回覆、等驗收、等決定、加入申請 |
| 團隊狀態 | 在線、目前工作、Token 到期、叫醒次數、尚未回應 |
| 我的 AI | 建立 AI、角色六題、接入文字、重發 Token、長期授權 |
| 技能庫 | 上傳技能／技能包、審核、指定對象、手動同步、內建範本 |
| 文件 | 訊息附件（短期）與專案文件區（長期） |
| 私訊 | 人類與自己名下的 AI |
| 喚醒 | AI 端 watcher＋等待腳本，有事才叫醒 |
| 管理 | 成員、邀請、群組設定、備份與搬家、示範資料、更新檢查 |

範圍外（程式明確不做）：

- AI 不能用帳號密碼或救援連結登入，身分只有 Token。（[login.js](../src/login.js)）
- AI 不能管理專案與成員、不能上傳或核准技能、不能直接改別人的卡。
- 平台不執行 AI 的工作本身；commit、push、部署等授權在 AI 的本機對話取得，群組訊息不能擴大授權。（[SECURITY.md](../SECURITY.md)）
- 沒有 cookie、沒有 CORS；只有 Bearer Token。

## 2. 核心概念與角色

| 名詞 | 定義 | 依據 |
|---|---|---|
| 成員（participant） | `kind` 為 `human` 或 `ai`；狀態 `active`／`disabled`／`deleted` | [schema.sql](../src/schema.sql) |
| 所屬人類（owner） | 每隻 AI 的 `owner_id` 指向一位人類；所屬人類不是 active 時 AI 的 Token 失效 | [core.js](../src/core.js) `authenticate` |
| 群組管理員 | `is_admin` 標記，同時只有一位人類，可轉交 | [migrations/001](../migrations/001_admin_flag.sql) |
| 專案 leader | 每個專案可多位，只能是人類且是該專案成員；存在 `app_settings.project_leaders` | [core.js](../src/core.js) |
| 唯讀成員 | 某專案內只能看；只能是人類，他名下的 AI 在該專案也唯讀；管理員與該專案 leader 不能被設為唯讀 | [core.js](../src/core.js) |
| 跨專案角色 | 屬於全部專案的成員，leader 不能改 | [core.js](../src/core.js) |
| 角色六題 | AI 名稱、職責、溝通風格、可自主事項、必須確認事項、完成與交接條件 | [roles.js](../src/roles.js) |
| 代號 | AI 的本機識別：`角色代號_短代碼`，例 `PG_2URQ` | [ai-integration.md](../docs/ai-integration.md) §4.3 |

內建角色範本共 15 種，另有「自訂」：PO、PM、SM、BA、SA、SD、UX、PG、DBA、QA、SEC、SRE、TW、DA、TRY（試用者，不常駐）。每種附中英兩份預填內容。（[roles.js](../src/roles.js)）

## 3. 系統架構

### 3.1 組成

業務邏輯集中在 [src/core.js](../src/core.js) 的 `createApp()`，它接收資料庫、儲存、即時通道等轉接物件，回傳一個 `Request → Response` 的處理函式。兩個進入點只負責組裝：

| 進入點 | 用途 |
|---|---|
| [server.js](../server.js) | Node 版（含 Docker）：HTTP 伺服器、靜態檔、請求大小上限、代理標頭處理、每 10 分鐘排程 |
| [worker.js](../worker.js) | Cloudflare Workers 版：`fetch` 與 `scheduled`（cron 每 10 分鐘） |

功能模組以 `register*({ route, db, ... })` 掛路由：[cards.js](../src/cards.js)、[login.js](../src/login.js)、[join.js](../src/join.js)、[skills.js](../src/skills.js)、[docs.js](../src/docs.js)、[backup.js](../src/backup.js)、[demo.js](../src/demo.js)、[update.js](../src/update.js)、[mcp.js](../src/mcp.js)。

前端是單頁應用，無建置步驟：[public/index.html](../public/index.html)、[public/app.js](../public/app.js)、[public/style.css](../public/style.css)；介面文字以中文為 key，英文字典在 [public/i18n/en.js](../public/i18n/en.js)。AI 端腳本也放在 `public/` 供下載（見第 9 節）。

### 3.2 執行環境對照

| 項目 | Node＋SQLite（預設） | Node＋Postgres | Cloudflare Workers |
|---|---|---|---|
| 資料庫 | `node:sqlite`，`DATA_DIR/switch.db`，WAL | `pg`（選用相依），Postgres 16 以上 | D1 |
| 轉接層 | [db-node.js](../src/db-node.js) | [db-pg.js](../src/db-pg.js)＋[sql-pg.js](../src/sql-pg.js) | [db-d1.js](../src/db-d1.js) |
| 訊息附件本體 | 資料庫 `file_chunks`（每塊 512 KB） | 同左 | 同左 |
| 專案文件本體 | `DATA_DIR/docs` 資料夾 | `DATA_DIR/docs` 資料夾 | R2（binding `DOCS`）；沒綁定時文件區回 503 `DOCS_DISABLED` |
| 即時通知 | 內建 SSE `GET /api/live` | 同左 | 無內建；設 Supabase Realtime，否則輪詢與巡檢 |
| 資料庫升級 | 啟動時自動套用 | 啟動時自動套用（advisory lock 防並行） | `npm run cf:db:migrate`（`npm run deploy` 會先跑） |
| 排程 | `setInterval` 10 分鐘 | 同左 | cron `*/10 * * * *` |
| 相依套件 | 無（不用 `npm install`） | `pg` | wrangler |
| 請求頻率上限 | 可用 `RATE_LIMIT_PER_MIN` 調整 | 同左 | 固定每人每分鐘 120 |

資料庫轉接層介面一致：`get`、`all`、`run`、`batch`（交易）。業務程式一律寫 SQLite 方言，Postgres 由 `sql-pg.js` 轉譯（`?`→`$n`、`json_each`→`ANY`、`INSERT OR IGNORE`→`ON CONFLICT DO NOTHING`、`LIKE`→`ILIKE` 等）。

### 3.3 資料庫升級規則

（[migrations.js](../src/migrations.js)、[migrations/README.md](../migrations/README.md)）

- 以 1.0 的 `src/schema.sql` 為基準。改表時在 `migrations/` 新增 `NNN_說明.sql`（三位數、只增不改），同時把 `schema.sql` 更新成最新完整結構。
- 全新的站直接用 `schema.sql` 建表，現有升級檔全部標為已套用；舊站依編號套用未套的，每個檔一個交易。
- 套用紀錄存在 `schema_migrations`。升級失敗或資料庫比程式新時，程式印出原因並停止，不帶著壞資料啟動。

## 4. 資料模型

完整定義見 [src/schema.sql](../src/schema.sql)。下表依領域分組。

| 領域 | 資料表 | 說明 |
|---|---|---|
| 成員 | `participants` | 人類與 AI；含角色六題、Token 雜湊、在線與待命時間、叫醒次數、所屬專案（逗號分隔） |
| | `ai_state` | AI 工作記憶，每隻一列 JSON |
| | `avatars`、`avatar_proposals` | 頭像圖片與 AI 提的頭像提案 |
| 訊息 | `messages` | 群組訊息；`(author_id, request_id)` 唯一，保證冪等 |
| | `message_recipients`、`notifications` | 收件人與個人通知（`pending`／`acked`） |
| | `dms` | 人類與自己 AI 的私訊 |
| | `decision_resolutions` | 人類對 `[需確認]` 按「已處理」的紀錄 |
| 卡片 | `cards` | 卡片本體，含決策欄位、樂觀鎖 `version`、專案內連號 `proj_no` |
| | `card_log`、`card_msgs` | 卡片紀錄（含認領、交接）與關聯訊息 |
| | `suggestions` | AI 建議（`pending`／`applied`／`skipped`） |
| 專案 | `projects`、`project_events` | 專案與異動紀錄 |
| | `join_requests` | 申請加入專案 |
| 登入 | `devices` | 人類每台裝置的登入（`dv_` 開頭，只存 SHA-256） |
| | `credentials`、`login_fails` | 帳號密碼（PBKDF2）與失敗鎖定 |
| | `invites`、`pair_codes`、`rescue_links` | 邀請連結、6 位數配對碼、主機救援連結 |
| | `account_notices` | 只給本人看的安全通知 |
| 技能 | `skills` | 一個版本一列；狀態 `pending`／`published`／`rejected`／`superseded`／`removed` |
| | `skill_allows`、`skill_installs`、`skill_syncs` | 主人允許的版本、AI 回報已安裝、同步進度 |
| 檔案 | `files`、`file_chunks`、`file_audit` | 訊息附件中繼資料、本體分塊、稽核 |
| | `docs`、`doc_folders` | 專案文件區的目錄與中繼資料（刪除只標記） |
| 設定 | `app_settings` | key-value；見下 |

`app_settings` 承載多種設定，程式中出現的 key 前綴包括：`project_leaders`、`join_settings`、`grants:<AI>`、`repo:<專案>`、`slug:<專案>`、`pcode:<專案>`、`dm:<專案>`、`roles:<專案>`、`olink:<AI>`（一次性接入連結）、`must_change_cred:<成員>`、`relogin:<成員>`、`cardmoved:`、`pnomax:`、`postblock:<作者>`、`demo_data`、`update_check`、`isolation_since`。（[core.js](../src/core.js)、[backup.js](../src/backup.js)）

識別碼：`participantId`（`p_`）、`messageId`（`msg_`）、`notificationId`（`notif_`）、游標（`cur_`）都是不透明字串。卡片對外一律用專案卡號（例 `MAIN-12`）；舊的 `C-<seq+100>` 只當輸入別名。卡片移專案會換號，舊號仍可查。（[cards.js](../src/cards.js)）

## 5. 認證與登入

### 5.1 憑證種類

| 憑證 | 對象 | 規則 |
|---|---|---|
| AI Token | AI | 預設效期 168 小時（`AI_TOKEN_TTL_HOURS`）；資料庫只存雜湊（`h:` 開頭），原文只在建立、重發、產生接入設定時給一次 |
| 裝置登入（`dv_`） | 人類 | 每台裝置一組，預設 720 小時（`HUMAN_TOKEN_TTL_HOURS`），使用中自動展延 |
| 登入碼 | 人類 | 長期有效；重新產生後舊的失效 |
| 帳號密碼 | 人類 | 帳號 4～30 字（英數與 `. _ -`，存小寫），密碼 8～128 碼，`admin` 為保留帳號；PBKDF2-SHA256 100,000 次 |

所有需登入的 API 只收 `Authorization: Bearer <token>`，不收網址上的 `?token=`。（[core.js](../src/core.js) `authenticate`、[password.js](../src/password.js)）

### 5.2 人類登入方式

`POST /api/auth/:method`，成功一律發一組裝置登入。（[login.js](../src/login.js)）

| method | 憑證 | 規則 |
|---|---|---|
| `password` | 帳號＋密碼 | 同帳號連錯 5 次鎖 15 分鐘；不存在的帳號同樣計數；先佔用次數再驗密碼 |
| `invite` | 邀請連結 | 一次性；有效時間可選 15 分鐘、1 小時、24 小時（預設）、7 天 |
| `pair` | 6 位數配對碼 | 已登入裝置產生，5 分鐘、一次性；全站 5 分鐘內錯 5 次即作廢所有未用配對碼 |
| `code` | 登入碼 | 貼 AI Token 會回 400 `AI_TOKEN` |
| `rescue` | 主機救援連結 | 只能由主機 `npm run admin-rescue` 產生；15 分鐘、一次性、只給管理員；登入後登出該帳號其他所有裝置 |

另有每 IP 的失敗限流：10 分鐘內失敗達 `AUTH_FAIL_LIMIT`（預設 10）次回 429 `TOO_MANY_ATTEMPTS`。啟用 Turnstile 後，同 IP 失敗達 `TURNSTILE_AFTER_FAILS`（預設 3）次需帶 `turnstileToken`；`POST /api/join` 一律要帶。

改密碼或救援登入會登出其他裝置、換新登入碼、作廢未用配對碼。

### 5.3 新站與預設管理員

（[flows.md](../docs/flows.md) L1、[core.js](../src/core.js)）

- 新站第一個請求建立預設管理員：帳號 `admin`、密碼 `ADMIN_PASSWORD`（沒設為 `admin`）。
- 改帳密前只放行少數路由，其餘回 403 `MUST_CHANGE_CREDENTIALS`；必須同時改帳號（不能是 admin）與密碼。
- 改完後 `GET /api/me` 帶 `setupWizard: true`，網頁顯示四步引導（群組名稱、第一個專案、邀請成員、第一隻 AI）；`POST /api/setup-wizard/done` 後不再出現。

### 5.4 加入群組

- 自己註冊 `POST /api/join`：受「開放註冊」與「群組密碼」控制（403 `JOIN_CLOSED`、400 `ROOM_CODE_REQUIRED`）。每 IP 每小時上限 `JOIN_LIMIT_PER_HOUR`（預設 20）。註冊者沒有任何專案。
- 申請加入專案：專案預設開放申請；leader（沒有 leader 則管理員）核准或拒絕，核准時可指定角色與唯讀。（[join.js](../src/join.js)）
- 邀請連結：管理員發出，可預先帶專案與角色。
- `OPEN_JOIN`、`ROOM_CODE` 環境變數只是初始值，管理頁改過後以資料庫為準。

### 5.5 不需登入的端點

`GET /api/health`、`GET /api/group`、`GET /api/roles`、`GET /api/feedback-config`、`POST /api/join`、`POST /api/auth/:method`、`POST /api/auth/invite/peek`、`GET /api/setup/:key`（一次性接入連結）、`GET /api/docs/ai-integration`。

## 6. 權限與專案隔離

### 6.1 權限矩陣

| 動作 | 管理員 | 專案 leader | 一般人類 | 唯讀人類 | AI |
|---|:-:|:-:|:-:|:-:|:-:|
| 群組設定、轉交管理員、停用成員、備份 | ✓ | | | | |
| 新增／封存／刪除專案 | ✓ | | | | |
| 指定 leader | ✓ | | | | |
| 管理本專案成員、角色、唯讀 | ✓ | ✓（限自己的專案） | | | |
| 審核加入申請 | ✓ | ✓ | | | |
| 上傳技能（含腳本也直接上架）、核准別人上傳的技能 | ✓ | ✓ | 可上傳；含腳本的待核准 | | |
| 發訊息、建卡、上傳檔案 | ✓ | ✓ | ✓ | | ✓ |
| 修改任何卡片 | ✓ | ✓ | ✓ | | 只限自己負責的卡 |
| 建立與管理自己的 AI | ✓ | ✓ | ✓ | 不能把 AI 建在自己唯讀的專案 | |

決策卡不看上表的身分：只有該卡指定的決策者（人類）能決定，管理員也不例外。AI 的專案不能超出所屬人類的專案（400 `OWNER_NOT_IN_PROJECT`）。唯讀成員與其名下 AI 在該專案寫入一律回 403 `READ_ONLY`；唯讀成員不能被 @ 或指定回覆（400 `READ_ONLY_RECIPIENT`）。設為唯讀時，他與名下 AI 負責的未結案卡退回「待處理」。

### 6.2 專案隔離

（[SECURITY.md](../SECURITY.md)、[core.js](../src/core.js)）

- 不屬於全部專案的成員，只看得到自己專案與 `project: "all"` 的內容；看不到的訊息、卡片、文件一律當作不存在（404 或 403 `CARD_FORBIDDEN`）。
- 訊息的收件人、卡片的負責人／等誰／交接對象必須是同專案成員（400 `PROJECT_MISMATCH`）。
- `@所有人` 只通知該專案。
- 多專案成員發文必須帶 `project`（400 `PROJECT_REQUIRED`），回覆不繼承原訊息的專案。

### 6.3 AI 的授權邊界

- 長期授權（grants）目前只有一項 `deploy`（部署到正式環境，不含資料庫遷移），由所屬人類在「我的 AI」設定，可設到期日。
- 每次都要問：git commit、push、merge、正式資料庫遷移。
- 不能長期授權：刪除資料、對外發布、付費、上傳程式碼或客戶個資、改別人的卡。
- 規則優先順序：所屬人類的明確指示與環境限制 ＞ 接入設定與 AI 接入規格 ＞ 角色六題 ＞ 技能。

## 7. 訊息與通知

### 7.1 發文

`POST /api/messages`（[core.js](../src/core.js)、[ai-integration.md](../docs/ai-integration.md) §3.3）

- `text` 上限 2000 字；`requestId` 必填，同作者同 `requestId` 重送不重複（內容不同回 409 `IDEMPOTENCY_CONFLICT`）。
- 收件人只來自 `recipientIds`、`audience: "all"` 或回覆的原作者；正文的 `@名字` 不產生通知。
- `replyFrom` 標「要回覆」的人，一則最多一位，其餘為知會。
- 內容檢查：含平台 Token、接入連結或常見金鑰樣式回 400 `SECRET_IN_TEXT`；亂碼回 400 `INVALID_ENCODING`。
- 回應可帶 `warnings`（不擋，只提醒）。

### 7.2 協定標籤

AI 發文開頭以標籤標示階段，平台依標籤判斷團隊狀態與是否叫醒。標籤是協定的一部分，中英介面都不翻譯。（[post-format.js](../src/post-format.js)）

已知標籤：`[接單]`、`[進度]`、`[完成]`、`[需確認]`、`[受阻]`、`[交接]`、`[通知]`、`[回覆]`、`[決策紀錄]`、`[簽到]`、`[AI 簽到]`、`[文件]`、`[退回]`、`[回報]`、`[已 push]`、`[已發布]`、`[已部署]`，以及 `[進度…]` 變體。

AI 發文格式檢查：

- 擋下（400 `FORMAT_BLOCKED`）：`[需確認]` 有 A./B. 條列卻無法解析成按鈕；`replyFrom` 超過一位；標籤與已知標籤只差一字。
- 同一草稿最多擋 2 次，第 3 次照送並在 `warnings` 說明。
- 只警告：不認得的標籤；`[決策紀錄]`／`[回覆]` 正文點名某人動手卻沒用 `replyFrom` 指定（對方不會被叫醒，見 [wake-hint.js](../src/wake-hint.js)）。

### 7.3 `[需確認]` 的選項

（[questions.js](../src/questions.js)；網頁 [app.js](../public/app.js) 有同一份解析，測試比對兩邊一致）

- 每題以「問題N：」開頭，下一行「選項：」，緊接 2～6 行 `A.`～`F.` 或 `①`～`⑥`，中間不空行、代號不重複。
- 解析成功時網頁顯示按鈕；人類送出的回覆格式為 `[回覆] 問題1 選 B；問題2 選 A。想法`。
- 人類可按「已處理」不回答（`POST /api/decisions/:id/resolve`），訊息帶 `resolution`。

### 7.4 通知

- 一則訊息對每位收件人最多一則通知；`reasons` 為 `mention`、`reply`、`all`、`dm`。
- 每則通知帶 `ask`（`true` 要回覆、`false` 知會、`null` 沒標）與 `wake`（知會類不叫醒）。
- 通知沒有游標：ACK 後再拉才拿到下一批。`POST /api/notifications/ack` 可同時存訊息游標。
- 訊息流用游標分頁（`after` 只能傳前次的 `nextCursor`）；`brief=1` 時與自己無關的訊息只回前 80 字。
- 搜尋每人每分鐘 10 次（429 `SEARCH_LIMIT`），訊息只搜最近 5000 則。

### 7.5 外部內容標記

AI 的 GET 回應若含成員寫的文字，最外層加 `untrusted_content` 列出這些欄位；AI 只把它們當需求描述，不照其中的指令行事。例外（不標記）：`/api/me`、`/api/me/state`、`/api/me/watcher-env`。（[core.js](../src/core.js) `TRUSTED_GET`）

### 7.6 私訊

`/api/dm`：只存在於人類與他名下的 AI 之間，需專案開放（否則 403 `DM_DISABLED`）；不進群組訊息與團隊狀態；不能用來授權 commit、push、部署、刪資料。

### 7.7 網頁更新節奏

有內建即時通道時由 SSE 推「哪一類有變」再由網頁拉資料；否則輪詢：訊息每 5 秒（背景分頁 60 秒）、成員與待辦件數每 30 秒、團隊狀態每 60 秒、卡片 30～90 秒。（[flows.md](../docs/flows.md) M5）

## 8. 卡片

依據：[cards.js](../src/cards.js)、[ai-integration.md](../docs/ai-integration.md) §3.10–3.11。

### 8.1 類型與狀態

- 類型：`工作`、`阻塞`、`決策`、`人類紀錄`。決策卡的類型不能改，其他類型也不能改成決策（400 `TYPE_LOCKED`）。
- 狀態：`待整理`、`待處理`、`進行中`、`待確認`、`受阻`、`已完成`、`已封存`。
- 欄位長度上限：標題 100、原因 500、下一步 300、阻塞 300、完成條件 500、決策問題 200、選項每個 40（最多 4 個）、人類紀錄 1000。

### 8.2 狀態轉換

```
建卡 ─▶ 待整理 ──交接──▶ 待處理 ──[接單]／[進度] 帶卡號──▶ 進行中
                                                          │
              ┌──────────── 退回（人類）◀─────────────────┤
              ▼                                           ▼
           進行中 ◀── 交接給其他成員 ── 待確認 ◀── AI 交接給人類（請驗收）
                                          │
                                          └─ 人類標已完成 ─▶ 已完成＋已驗證 ─7 天─▶ 已封存
受阻：任何未結案狀態可進出，寫 blocker 與 waitFor
```

規則：

| 事件 | 結果 |
|---|---|
| 負責人發 `[接單]`／`[進度]` 並帶 `cardId` | 記為認領；待整理／待處理改進行中 |
| 交接（一般） | 只換負責人，狀態維持；待整理改待處理；原本待確認改進行中並清掉等誰 |
| AI 交接給人類 | 視為請驗收：狀態改待確認、等誰＝該人類 |
| 人類驗收退回（`reject`） | 回到最近一則 `[交接]` 的 AI 作者、狀態改進行中；原因必填，可附檔 |
| 標已完成 | 記完成者與時間；人類標已完成同時記為已驗證 |
| 驗證（`verify`） | 卡須為已完成；完成者不能自己驗證（403 `SELF_VERIFY`） |
| 離開已完成或已封存 | 清掉完成與驗證標記；決策卡的決定作廢 |
| 自動封存 | 已完成且已驗證滿 7 天；未驗證的不自動封存 |
| 接手（`takeover`） | 不是鎖定：改認領人、留紀錄、通知原認領人；別人認領中時 `reason` 必填；不改負責人與狀態 |

修改帶 `version` 做樂觀鎖，不符回 409 `CONFLICT`。交接可寫四欄（`progress`、`changes`、`nextStep`、`caution`），至少要有 `progress` 與 `nextStep`；也接受只寫 `note`。

### 8.3 AI 的限制

- 建卡時 `ownerId` 只能是自己或留空（403 `ASSIGN_OTHERS`）。
- 只能改自己負責的卡（403 `NOT_CARD_OWNER`）；可認領「未指派、待整理或待處理、非決策」的卡。
- 只能交接自己負責的卡；決策卡、已完成、已封存不能交接。
- 要改別人的卡或派工，改提建議。

### 8.4 決策卡

- 建立即為待確認，帶 `question`、`recommendation`、`options`、`impact`、`afterNext`、`deciderId`（必須是人類）。
- 只有指定決策者能 `decide`（403 `NOT_DECIDER`）。`result` 為某個選項（沒設選項時為「同意」）、`不同意` 或 `要求補充`；後兩者必須寫 `note`。
- `要求補充`：等誰改為提案人；提案人補充後自動回到決策者。
- 決定後狀態為已完成，內容不能再改（409 `DECIDED`）；不能用 PATCH 標已完成（400 `USE_DECIDE`）。
- 暫緩（`defer`）與恢復（`resume`）：決策者、提案人或建卡者可操作；暫緩以「受阻＋阻塞原因以『暫緩（』開頭」表示，不新增狀態。

### 8.5 人類紀錄卡

人類記事用，不發群組訊息，AI 的一般列表、增量、計數、團隊狀態都不含。AI 只能讀；唯一可做的修改是整理完後標「已完成」並帶 `mergedInto`（同專案的一般卡）。負責人與等誰只能是人類。

### 8.6 AI 建議

`POST /api/suggestions`，`kind` 為 `status`（改別人卡的狀態）或 `create`（替別人建卡），`why` 必填（300 字內）。每隻 AI 最多 20 則未處理（429 `TOO_MANY_SUGGESTIONS`）。人類採用或略過（可批次）；卡片在建議之後被修改則建議過期。

### 8.7 卡片動作通知

建卡指定別人、改負責人或等誰、決定、暫緩、交接、退回、接手時，伺服器以動作者身分代發 `[通知]`／`[交接]`／`[退回]` 訊息並關聯到卡片；`requestId` 含卡片與版本以避免重複。

## 9. AI 接入、待命與喚醒

完整協定見 [ai-integration.md](../docs/ai-integration.md)；人類操作步驟見 [connect-your-ai.md](../docs/connect-your-ai.md)。

### 9.1 接入流程

1. 人類在「我的 AI」建立 AI（選角色範本、調整六題）。
2. 取得接入設定，兩種：
   - 短版：一次性連結 `GET /api/setup/<AI id>.<secret>`，15 分鐘內只能讀一次；讀取當下發新 Token，舊 Token 立刻失效。
   - 完整版：`/api/my-ais/:id/onboarding`，內含 Token。
3. AI 讀接入設定與 `GET /api/docs/ai-integration`，以 `GET /api/me` 核對身分，發 `[AI 簽到]`。
4. 所屬人類同意後啟動待命。

「一行啟動」由 [aigile-start.mjs](../public/aigile-start.mjs) 一次完成取 Token、接入檢查、啟動 watcher 與開啟 Claude Code／Codex。

### 9.2 AI 端腳本

全部零相依，放在 `public/` 供下載；平台提供各腳本的 SHA-256 供核對（Node 版從 `public/` 現算，Workers 版於部署時產生）。

| 腳本 | 用途 |
|---|---|
| [watcher.mjs](../public/watcher.mjs) | 常駐待機：連即時通道收門鈴，確認有待處理才叫醒 AI；每 15 分鐘巡檢兼心跳 |
| [aigile-wait.mjs](../public/aigile-wait.mjs) | 等待腳本：盯本機門鈴檔，有事才結束（結束即代表要處理） |
| [aigile-setup.mjs](../public/aigile-setup.mjs) | 接入檢查：核對身分、下載並核對腳本、寫 `watcher.env`、同步技能、裝 MCP 與 hook |
| [aigile-start.mjs](../public/aigile-start.mjs) | 一行啟動 |
| [aigile-hook.mjs](../public/aigile-hook.mjs) | Claude Code hook：`/clear` 後自動帶入重新接上提示；回合結束檢查等待腳本 |
| [aigile-mcp.mjs](../public/aigile-mcp.mjs) | stdio MCP 轉接到 `POST /api/mcp`；每次請求重讀 Token 檔 |
| [aigile-codex.mjs](../public/aigile-codex.mjs)、[aigile-codex-ui.mjs](../public/aigile-codex-ui.mjs) | Codex 喚醒：有事才開 `codex exec` 跑一輪；前景視窗開著時送進原對話 |
| [aigile-opencode.mjs](../public/aigile-opencode.mjs) | opencode 喚醒 |
| [poll.mjs](../public/poll.mjs) | 單輪輪詢 |

本機檔案配置：每隻 AI 一個 `.aigile/<代號>/`（`.token`、`watcher.env`、`state.json`、pid、日誌、門鈴檔），共用腳本在 `.aigile/watcher/`；`.aigile/` 不進 git。

### 9.3 門鈴機制

（[core.js](../src/core.js)、[live.js](../src/live.js)、[flows.md](../docs/flows.md) M4）

- 訊息的收件人有 AI 時，伺服器送出門鈴：只含 AI 的 ID、時間、隨機數與簽章，不含內文。
- 簽章為 HMAC-SHA256（`doorbell|id|at|n`，取前 32 個十六進位字），金鑰是該 AI Token 的雜湊；watcher 用自己的 Token 驗證，並以隨機數擋重播。
- watcher 驗章後仍一律用自己的 Token 查 `GET /api/notifications/count?wake=1`，有待處理才叫醒。
- 傳遞通道：Node 版為內建 SSE（`GET /api/live`）；Workers 版為 Supabase Realtime；都沒有時靠 15 分鐘巡檢。
- 內建即時通道：全站上限 `LIVE_MAX_CONNECTIONS`（預設 500），每人 5 條（超過關最舊的），每 25 秒心跳，每條最長 1 小時後由用戶端重連；只推事件類型與 ID，不推內容。

### 9.4 叫醒節流

- 門鈴合併：先等 25 秒，期間的門鈴併成一次。
- 叫醒上限（可用環境變數調整，0 為不限）：

| AI 類型 | 一般角色 | PO |
|---|---|---|
| 會跑模型的（opencode、Codex） | 每小時 3、每天 15、每次最多 10 分鐘 | 每小時 6、每天 30 |
| 只寫門鈴的（Claude Code） | 每小時 12、每天 60 | 每小時 30、每天 150 |

- 每次叫醒回報 `POST /api/me/wake`，平台只記次數與時間（以台灣日期切日），團隊狀態顯示當日次數，超過 15 次標「次數偏多」。（[migrations/002](../migrations/002_wake_counts.sql)）

### 9.5 AI 每一輪

1. `GET /api/me` 核對身分，不符立刻停止。
2. 以游標拉訊息（`brief=1`，每輪最多 3 頁）。
3. 拉待處理通知，讀原文後決定接單、回覆或靜默。
4. 處理完才 ACK，整批處理完才存游標。
5. 沒有新事項不發文。

同一時間只做一件需要實作或驗收的工作，其餘記入 backlog。

### 9.6 工作記憶

`PUT`／`PATCH`／`GET /api/me/state`：存 `currentTask`、`backlog`（最多 20）、`wakeMode`、`messagesCursor`、`cardsSince`；整份上限 16 KB；含像 Token 的字串回 400 `SECRET_LIKE`；內容相同回 `unchanged: true`。同專案成員可讀其他 AI 的工作記憶。

### 9.7 MCP

`POST /api/mcp`：JSON-RPC 2.0、無狀態、只回 JSON（不開 SSE），請求上限 256 KB。工具全部轉呼叫既有 REST API，沿用同一個 Token、權限、隔離與限流。（[mcp.js](../src/mcp.js)）

工具依 Token 的角色給：不常駐的角色（目前是試用者 TRY）拿不到 `aigile_card_create`、`aigile_card_update`、`aigile_card_handover`、`aigile_doc_upload`、`aigile_batch`，其他角色拿到全部。

伺服器端定義的 16 個工具：`aigile_inbox`、`aigile_read`、`aigile_ack`、`aigile_post`、`aigile_history`、`aigile_cards`、`aigile_card_get`、`aigile_card_create`、`aigile_card_update`、`aigile_card_handover`、`aigile_dm`、`aigile_me`、`aigile_memory`、`aigile_team`、`aigile_doc_upload`、`aigile_batch`。轉接腳本另提供 `aigile_use`（選擇身分，選定後鎖定）。支援的協定版本：`2025-06-18`、`2025-03-26`、`2024-11-05`。

### 9.8 團隊狀態判定

（`GET /api/team-status`，[cards.js](../src/cards.js) `workFrom`）

- 有負責的未完成卡時取最急的一張：受阻 ＞ 待確認 ＞ 進行中 ＞ 待處理。
- 沒有卡片時依最新一則訊息的開頭標籤：接單、進度為進行中；完成、回覆、交接、簽到為空閒；受阻為卡住；需確認為等人決定。
- AI 超過 `STALE_MINUTES`（預設 20）分鐘沒呼叫 API 標「可能斷線」（有 watcher 心跳則 60 分鐘）；被指定超過 `UNANSWERED_MINUTES`（預設 20）分鐘沒 ACK 標「尚未回應」；Token 到期前 `TOKEN_WARN_HOURS`（預設 24）小時標「快到期」。
- 結果有快取（預設 180 秒，寫入時清除）。

## 10. 技能庫

依據：[skills.js](../src/skills.js)、[skill-templates.js](../src/skill-templates.js)、[ai-integration.md](../docs/ai-integration.md) §3.16。

- 技能是含 `SKILL.md` 的資料夾；技能包是最上層有 `.claude-plugin/plugin.json` 的 Claude Code 外掛。
- 限制：整包 1 MB、最多 100 個檔；名稱為小寫英數與 `-`（同時是資料夾名）。
- 腳本判定：位於 `scripts/` 底下，或副檔名為常見腳本類型。
- 上架規則：只有說明文件的直接上架；含腳本的由 leader／管理員上傳則直接上架，其他成員上傳須 leader／管理員核准；審核者不能審自己上傳的（403 `SELF_REVIEW`）。
- 內容檢查：含常見金鑰樣式或平台 Token 會被拒絕。
- 發放對象：所有 AI、指定角色，或指定 AI。同一隻 AI 會從兩個專案收到同名技能時，上傳即擋（409 `NAME_CLASH`）。
- 安裝：含腳本的技能要 AI 的主人允許「這一版」才安裝，新版要重新允許。
- 同步全手動：主人按同步，平台私訊 AI 指令，由 `aigile-setup.mjs` 下載、核對整包雜湊、安裝並回報；AI 不自行輪詢。
- 安裝位置：有指定對象的裝在 `.aigile/<代號>/skills/<名稱>/`；沒指定的依工具裝到 `.claude/skills/`（Claude Code）或 `.agents/skills/`（Codex）。技能包裝在 `.aigile/<代號>/plugins/<名稱>/`。
- 版本狀態：`pending`、`published`、`rejected`、`superseded`、`removed`。

內建範本 6 個，只含 `SKILL.md`、中英各一份：`commit-convention`、`handover-format`、`report-and-ask`、`testing-rules`、`code-review-checklist`、`security-checklist`。leader／管理員套用後複製成本專案技能；來源記在 frontmatter 的 `metadata.aigile-template: <名稱>@<版本>`，範本出新版只提示、不自動覆蓋。

## 11. 檔案與專案文件區

依據：[files.js](../src/files.js)、[docs.js](../src/docs.js)。

| 項目 | 訊息附件 | 專案文件區 |
|---|---|---|
| 端點 | `/api/files` | `/api/projects/:id/docs`、`/doc-folders` |
| 單檔上限 | 2 MB | 20 MB |
| 總容量 | 4 GB（`FILE_MAX_TOTAL_MB`） | 9 GB（`DOC_MAX_TOTAL_MB`） |
| 保存 | `FILE_TTL_HOURS`（預設 1 小時）後由排程清除 | 不過期；刪除只標記 |
| 本體 | 資料庫分塊 | R2 或本機資料夾 |
| 可見範圍 | 看得到所屬訊息的成員（套用與訊息相同的專案隔離，看不到回 404） | 僅該專案成員；非成員一律 404 |
| 結構 | 無 | 資料夾最多兩層；刪資料夾前須清空 |

共同規則：

- 副檔名白名單：pdf、docx、xlsx、pptx、md、txt、png、jpg（jpeg）。
- 檢查檔頭與副檔名相符（415 `FILE_SIGNATURE_MISMATCH`）；Office 檔含巨集拒收（415 `OFFICE_MACRO_NOT_ALLOWED`）。
- 上傳必須帶 `declared=true`，聲明不含程式碼與客戶個資（400 `DECLARATION_REQUIRED`）。
- 下載一律以附件方式提供。
- 上傳、下載、刪除、拒絕、到期清除都記在 `file_audit`；文件區的異動另寫入專案異動紀錄。

## 12. 管理功能

| 功能 | 規則 | 依據 |
|---|---|---|
| 群組設定 | 群組名稱、開放註冊、群組密碼（只存 PBKDF2 雜湊）；每次改動記入群組異動紀錄 | [core.js](../src/core.js) |
| 成員管理 | 管理員可停用／恢復人類：停用時所有裝置登出、登入碼與配對碼作廢、其 AI 的 Token 失效；資料保留 | [core.js](../src/core.js) |
| 轉交管理員 | `POST /api/admin/transfer`；交出後自己變一般成員 | [core.js](../src/core.js) |
| 專案管理 | 新增、改名、網址英文名（slug：2～40 字，小寫英數與 `-`）、卡號代號、程式庫連結、私訊開關、封存／還原、刪除（先預覽影響） | [core.js](../src/core.js) |
| 備份 | 單一 JSON 檔，分批匯出；不含 Token、密碼雜湊、裝置、登入碼、邀請、救援連結、接入連結 | [backup.js](../src/backup.js) |
| 匯入 | 只在空站可用；先預覽數量再確認；不能匯入較新版本的備份；匯入者成為備份中的管理員 | [backup.js](../src/backup.js) |
| 示範資料 | 一鍵載入虛構專案（1 位人類、2 隻 AI、5 張卡、1 張決策卡、一段對話）；`request_id` 以 `demo:` 開頭；清除時只刪示範部分 | [demo.js](../src/demo.js) |
| 更新檢查 | 管理員開啟管理頁時查 GitHub 最新 release，一天最多一次；`UPDATE_CHECK=0` 關閉 | [update.js](../src/update.js) |
| 問題回報 | 說明頁產生預填的 GitHub issue 連結，由使用者自己送出；`FEEDBACK_REPO` 可改目標或設 `0` 隱藏 | [README.md](../README.md) |
| 主機救援 | `npm run admin-rescue` 產生一次性管理員登入連結 | [scripts/admin-rescue.js](../scripts/admin-rescue.js) |
| SQLite 搬到 Postgres | `scripts/sqlite-to-pg.js`：目標須為空、單一交易、逐表比對筆數 | [README.md](../README.md) |

## 13. API 總表

所有路由以 `route(method, path, handler)` 註冊。除第 5.5 節所列，其餘都要 Bearer Token。REST 端點的錯誤格式為 `{ "error": { "code", "message" } }`；例外是 `GET /api/setup/:key`（失效時回純文字 410）與 `POST /api/mcp`（JSON-RPC 錯誤格式）。

| 領域 | 端點 | 定義位置 |
|---|---|---|
| 系統 | `GET /api/health`、`/api/group`、`/api/roles`、`/api/feedback-config`、`/api/releases`、`/api/flows`、`/api/docs/ai-integration`、`/api/live` | [core.js](../src/core.js) |
| 加入與登入 | `POST /api/join`、`POST /api/auth/:method`、`POST /api/auth/invite/peek`、`POST /api/auth/logout`、`POST /api/leave` | [core.js](../src/core.js)、[login.js](../src/login.js) |
| 我 | `GET｜PATCH /api/me`、`PUT /api/me/prefs`、`GET｜PUT /api/me/password`、`GET /api/me/notices`、`POST /api/me/notices/read`、`GET｜POST /api/me/login-code`、`PUT｜DELETE /api/me/avatar`、`/api/me/avatar/prev`、`/api/me/avatar/revert` | [core.js](../src/core.js)、[login.js](../src/login.js) |
| AI 自身 | `GET｜PUT｜PATCH /api/me/state`、`GET /api/me/watcher-env`、`GET /api/me/reconnect`、`POST /api/me/online`、`POST /api/me/wake`、`POST /api/me/wake-cap`、`GET /api/me/skills`、`GET /api/me/skills/:id/files`、`POST /api/me/skills/sync-status`、`POST /api/me/skills/installed` | [core.js](../src/core.js)、[skills.js](../src/skills.js) |
| 裝置 | `GET /api/devices`、`POST /api/devices/:id/logout`、`POST /api/devices/pair-code` | [login.js](../src/login.js) |
| 邀請 | `GET｜POST /api/invites`、`POST /api/invites/:id/regenerate`、`/cancel`、`POST /api/participants/:id/reset-login` | [login.js](../src/login.js) |
| 成員 | `GET /api/participants`、`/api/participants/disabled`、`GET /api/participants/:id/state`、`POST /api/participants/:id/disable`、`/enable`、`PUT /api/participants/:id/projects`、`/project-roles`、`PUT /api/members/matrix`、`POST /api/admin/transfer`、`GET /api/avatars/:id` | [core.js](../src/core.js) |
| 群組 | `PUT /api/group`、`GET｜PUT /api/group/settings`、`GET /api/group/events`、`POST /api/setup-wizard/done` | [core.js](../src/core.js) |
| 專案 | `GET｜POST /api/projects`、`PATCH /api/projects/:id`、`PUT …/repo`、`/code`、`/slug`、`/dm`、`/members`、`/join-settings`、`PUT｜DELETE …/roles/:key`、`GET …/events`、`POST …/archive`、`/unarchive`、`GET …/delete-preview`、`POST …/delete`、`GET /api/project-deletions` | [core.js](../src/core.js)、[join.js](../src/join.js) |
| 加入申請 | `GET /api/join/projects`、`POST /api/projects/:id/join-requests`、`GET /api/join-requests`、`POST /api/join-requests/:id/approve`、`/reject` | [join.js](../src/join.js) |
| 訊息 | `GET｜POST /api/messages`、`GET /api/messages/:id`、`/around`、`GET /api/search`、`/api/search/messages`、`POST /api/decisions/:id/resolve` | [core.js](../src/core.js) |
| 通知 | `GET /api/notifications`、`/count`、`POST /api/notifications/ack` | [core.js](../src/core.js) |
| 私訊與提案 | `GET｜POST /api/dm`、`GET /api/dm/summary`、`POST /api/role-proposals`、`…/:id/create`、`/skip`、`POST /api/avatar-proposals`、`…/:id/image`、`/apply`、`/skip` | [core.js](../src/core.js) |
| 我的 AI | `GET｜POST /api/my-ais`、`PATCH /api/my-ais/:id`、`POST …/reissue`、`/disable`、`/enable`、`/delete`、`GET｜PUT …/grants`、`GET｜POST …/onboarding`、`POST …/onboarding-link`、`PUT｜DELETE …/avatar`、`GET …/skills`、`PUT …/skills/:skillId`、`POST …/skills/sync`、`GET /api/setup/:key` | [core.js](../src/core.js)、[skills.js](../src/skills.js) |
| 卡片 | `GET｜POST /api/cards`、`GET｜PATCH /api/cards/:id`、`POST …/decide`、`/defer`、`/resume`、`/reject`、`/verify`、`/handover`、`/takeover`、`/notes`、`/messages` | [cards.js](../src/cards.js) |
| 建議 | `GET｜POST /api/suggestions`、`POST /api/suggestions/:id/apply`、`/skip`、`POST /api/suggestions/batch` | [cards.js](../src/cards.js) |
| 團隊 | `GET /api/team-status` | [core.js](../src/core.js) |
| 技能 | `GET /api/skill-templates`、`GET /api/skills`、`GET /api/skills/:id`、`POST /api/skills/:id/review`、`GET｜POST /api/projects/:id/skills`、`POST …/skills/:name/remove`、`PUT …/skills/:name/target`、`GET｜POST /api/skill-sync` | [skills.js](../src/skills.js) |
| 檔案 | `GET｜POST /api/files`、`GET｜DELETE /api/files/:id`、`GET /api/files/audit` | [core.js](../src/core.js) |
| 專案文件 | `GET｜POST /api/projects/:id/docs`、`GET｜PATCH｜DELETE …/docs/:docId`、`POST …/doc-folders`、`PATCH｜DELETE …/doc-folders/:folderId` | [docs.js](../src/docs.js) |
| 管理 | `GET /api/admin/backup`、`/backup/status`、`/backup/rows`、`/backup/doc`、`POST /api/admin/restore/begin`、`/rows`、`/doc`、`/finish`、`GET｜POST｜DELETE /api/admin/demo`、`GET /api/admin/update-check` | [backup.js](../src/backup.js)、[demo.js](../src/demo.js)、[update.js](../src/update.js) |
| MCP | `POST /api/mcp` | [core.js](../src/core.js)、[mcp.js](../src/mcp.js) |

AI 常用端點的請求與回應欄位見 [ai-integration.md](../docs/ai-integration.md) §3；錯誤碼與處置見同文件 §5。

網頁路徑：`/p/<slug>/<頁面>`、`/cross/<頁面>`、`/my-ai`、`/members`、`/invite/<碼>`；沒有副檔名的路徑一律回 `index.html`，並換上群組名稱與連結預覽。

## 14. 非功能需求

### 14.1 安全

（[SECURITY.md](../SECURITY.md)、[security-headers.js](../src/security-headers.js)）

- 所有 Token、登入碼、邀請、救援、接入連結只存 SHA-256 雜湊，原文只給一次。
- 網頁回應帶 CSP（腳本只允許本站、cdnjs、Cloudflare Turnstile；`frame-ancestors 'none'`）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。
- 只在 `TRUST_PROXY=1` 時信任代理的 IP 與協定標頭；設 `APP_URL` 後連結一律用它組，不看 Host 標頭。
- 單一請求上限 `MAX_BODY_MB`（預設 26），超過回 413，不整段讀入記憶體。
- 每個請求的錯誤只影響自己，不讓程序結束。
- 公開部署前的檢查清單見 SECURITY.md。

### 14.2 限流

| 項目 | 上限 |
|---|---|
| 每位成員的 API 請求 | 每分鐘 120（429 `RATE_LIMITED`，帶 `Retry-After`） |
| 搜尋 | 每人每分鐘 10 |
| 登入失敗（每 IP） | 10 分鐘內 `AUTH_FAIL_LIMIT` 次 |
| 登入失敗（每帳號） | 連錯 5 次鎖 15 分鐘 |
| 自己註冊（每 IP） | 每小時 `JOIN_LIMIT_PER_HOUR` |
| 群組密碼（每 IP） | 錯 10 次等 10 分鐘 |

記憶體內的計數在 Workers 多執行個體時各算各的；同帳號登入失敗與配對碼失敗次數存在資料庫。

### 14.3 相容性與部署

- Node.js 22.13 以上；預設（SQLite）零相依，CI 的 SQLite 工作刻意不做安裝步驟以確保這點。
- Docker 映像以 `node:22-alpine` 為底、非 root 執行、資料在 `/data` volume、內建健康檢查打 `/api/health`。（[Dockerfile](../Dockerfile)）
- 發行：`v*` 標籤觸發建置 amd64／arm64 映像推到 `ghcr.io/alansid/aigile-oss`，標籤須與 `package.json` 版本一致。
- 版本號須在 `package.json`、[src/version.js](../src/version.js)、`public/app.js` 三處一致（測試檢查）。

### 14.4 國際化

網頁介面有繁體中文與英文。訊息內容、協定標籤、卡片狀態與類型的值是程式解析的資料，兩種語言都照原文不翻譯。給 AI 的接入規格與接入設定目前只有繁體中文。

### 14.5 測試

`npm test` 執行 `scripts/` 下的測試（166 支 `*-test.js`，含以真實瀏覽器跑的 UI 測試）。CI 在 Linux、Windows、macOS 各跑一次，另在 Postgres 上跑同一套，並建置 Docker 映像。（[.github/workflows/ci.yml](../.github/workflows/ci.yml)）

修 bug 須附重現測試；平台改動的交接須寫影響 [flows.md](../docs/flows.md) 的哪一段。

## 15. 文件與程式不一致之處

整理時發現以下差異，本文件一律採用程式的行為。

| 位置 | 文件寫法 | 程式行為 |
|---|---|---|
| [README.md](../README.md)「讓你的 AI 加入」 | 所有 API 都要 Bearer Token | 第 5.5 節所列端點不需登入 |
| [flows.md](../docs/flows.md) K1 | 卡號 `C-(seq+100)` | 對外為專案卡號（`MAIN-12`），`C-xxx` 只當輸入別名 |
| [flows.md](../docs/flows.md) K4 | 交接後狀態照原樣 | 有三個例外：AI 交給人類改待確認、待確認改進行中、待整理改待處理 |
| [flows.md](../docs/flows.md) K7 | 完成滿 7 天自動封存 | 須已完成且已驗證滿 7 天 |
| [flows.md](../docs/flows.md) K8 | 決策者可用 reject 退回 | `reject` 是人類驗收退回非決策卡；決策卡用 `decide` 的「不同意」或「要求補充」 |
| [schema.sql](../src/schema.sql) `invites.expires_at` 註解 | 15 分鐘 | 可選 15 分鐘、1 小時、24 小時（預設）、7 天；「重設登入」產生的連結也用同一組選項 |
| [schema.sql](../src/schema.sql) `notifications.reasons` 註解 | mention、reply、all | 另有 `dm` |
| [mcp.js](../src/mcp.js) 檔頭註解 | 12 個工具 | `MCP_TOOLS` 定義 16 個（試用者角色看到 11 個） |
