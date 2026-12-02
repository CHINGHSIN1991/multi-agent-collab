# 文件

文件以主題分檔。每完成一段工作，把內容併進對應的主題，不要另開以日期命名的檔案。

目前的進度：一個用 Hono 寫的伺服器骨架，加上 SQLite 資料庫與升級機制。啟動時會建立或升級 `DATA_DIR/switch.db`，但還沒有任何 API 讀寫它。唯一的 API 是 `GET /api/health`，回 `{"ok":true}`；所有錯誤回應都是 `{ "error": { "code", "message" } }`。

| 文件 | 內容 |
|---|---|
| [architecture.md](architecture.md) | 請求經過的三層、中介層順序、每個檔案負責什麼、換執行環境的考量 |
| [configuration.md](configuration.md) | 怎麼執行、環境變數 |
| [database.md](database.md) | 資料庫轉接層的介面、參數檢查、檔案權限、資料表的共通寫法、升級機制 |
| [http-hardening.md](http-hardening.md) | 本文上限、逾時、Host 標頭、路徑穿越、隱藏檔、單頁應用回退、錯誤訊息 |
| [testing.md](testing.md) | 測試檔案、測試工具、容易空過的測試 |
| [dependencies.md](dependencies.md) | 相依套件的取捨、安裝設定、CI |
| [threat-model.md](threat-model.md) | 威脅模型（參與者、信任邊界、STRIDE） |
| [abuse-cases.md](abuse-cases.md) | 濫用情境清單 |
| [plan-deviations.md](plan-deviations.md) | 實作與計畫不同的地方 |
| [known-limitations.md](known-limitations.md) | 待辦與已知限制 |

`index.html` 與 `full.html` 是威脅模型與濫用情境的網頁版，由 `scripts/build-docs-html.mjs` 產生。
