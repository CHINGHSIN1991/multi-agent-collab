# 設定與執行

## 怎麼執行

```sh
npm ci            # 只照 package-lock.json 安裝
npm test          # 跑全部測試，約 8 秒
npm start         # 啟動伺服器，預設 http://127.0.0.1:3000，資料放在 ./data
curl localhost:3000/api/health
```

## 環境變數

全部由 [src/config.js](../src/config.js) 讀取。

| 環境變數 | 預設值 | 範圍 | 說明 |
|---|---|---|---|
| `HOST` | `127.0.0.1` | IPv4、IPv6 或主機名稱 | 預設只綁定本機。要對外提供時明確設定。長得像 IP 的值必須是合法的 IP（`999.999.999.999` 會被拒絕） |
| `PORT` | `3000` | 0–65535 | 0 代表由作業系統挑（測試用） |
| `MAX_JSON_BODY_KB` | `1024` | 1–1048576 | 所有 `/api/*` 請求的本文上限（認證之前就套用），超過回 413。不能大於下一項 |
| `MAX_BODY_MB` | `26` | 1–1024 | 上傳路由的本文上限。Day 28 才有上傳路由，目前沒有任何路由使用 |
| `HEADERS_TIMEOUT_MS` | `15000` | 1000–600000 | 收完全部標頭的期限 |
| `REQUEST_TIMEOUT_MS` | `120000` | 1000–3600000 | 收完整個請求的期限。不能小於上一項 |
| `CONNECTIONS_CHECK_INTERVAL_MS` | `5000` | 100–60000 | 多久檢查一次上面兩個期限 |
| `DATA_DIR` | 程式所在資料夾的 `data/` | 路徑，最長 1024 字，不含控制字元 | 資料庫 `switch.db` 所在的資料夾。不存在會自動建立，權限設為 `0700`。已經存在時必須屬於執行伺服器的使用者，而且群組與其他人沒有任何權限，否則拒絕啟動（伺服器不會改既有資料夾的權限）。相對路徑以啟動時的工作目錄為準 |

數值只接受純十進位整數。`3000abc`、`1e3`、`30.5` 都會被拒絕，因為 `parseInt('3000abc')` 會回 3000、`Number('1e3')` 會回 1000，打錯字的設定會在沒人知道的情況下生效。

`DATA_DIR` 沒設時的預設位置是程式旁邊的 `data/`，不是工作目錄。否則從別的資料夾啟動，伺服器會安靜地建出一個空的新站。`data/` 已經在 `.gitignore` 裡。

設定不合法、資料庫開不了或升級失敗、開埠失敗（例如埠被佔用）時，伺服器印出一行原因並以代碼 1 結束。

## 需要的 Node 版本

Node 22.16 以上（`package.json` 的 `engines`）。依 [Node 22 的 `node:sqlite` 文件](https://nodejs.org/docs/latest-v22.x/api/sqlite.html)：這個模組從 22.13 起不用加旗標，而 [node-db.js](../node-db.js) 用到的 `database.isOpen` 與 `database.isTransaction` 分別在 22.15 與 22.16 加入。少了後者，失敗的交易不會還原。我實際跑過的是 22.23.4 與 24.11.1，沒有在 22.16 上跑過。

啟動時 stderr 會出現一段 `ExperimentalWarning: SQLite is an experimental feature`。這是 Node 印的：`node:sqlite` 在 22 與 24 仍標為實驗性功能。伺服器照常運作。
