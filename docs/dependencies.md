# 相依套件與 CI

伺服器只有 `hono` 與 `@hono/node-server` 兩個相依套件。資料庫用 Node 內建的 `node:sqlite`，不是套件，所以需要 Node 22.16 以上（原因見 [configuration.md](configuration.md)）。

## 取捨

用框架省下路由與請求處理的程式碼，換來兩個要追蹤更新與安全公告的套件。對策有三項：

- 版本寫死，不用 `^`。
- 提交 `package-lock.json`，一律用 `npm ci`。
- `.npmrc` 設 `ignore-scripts=true`，套件的安裝腳本不會在你的電腦或 CI 上執行。

## 檔案

| 檔案 | 意義 |
|---|---|
| [package.json](../package.json) | 只列 `hono` 與 `@hono/node-server`，版本寫死（不用 `^`）。`"type": "module"` 表示全專案用 ES 模組 |
| `package-lock.json` | 鎖定實際安裝的版本與雜湊。`npm ci` 只照它安裝，內容對不上就失敗 |
| [.npmrc](../.npmrc) | `ignore-scripts=true`：套件的安裝腳本不執行。`save-exact=true`：之後新增的套件也不帶 `^` |
| [.gitignore](../.gitignore) | 加了 `node_modules/` |
| [.github/workflows/ci.yml](../.github/workflows/ci.yml) | 在 Node 22 與 24 上跑 `npm ci`、檢查 `node_modules` 只有兩項、跑測試。第三方 action 釘在完整的 commit SHA。尚未實際在 GitHub 上跑過 |

CI 另外檢查 `node_modules` 裡只有 `hono` 與 `@hono` 兩項，多裝了套件就會失敗。

## 第三方資料

| 檔案 | 來源 | 授權 |
|---|---|---|
| [src/auth/common-passwords.txt](../src/auth/common-passwords.txt) | [SecLists](https://github.com/danielmiessler/SecLists) 的 `Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt`，commit `081acf4308a0822a92d90fbb044f8393985f00ee`，經 [scripts/build-common-passwords.mjs](../scripts/build-common-passwords.mjs) 篩選 | MIT，Copyright (c) 2018 Daniel Miessler。全文在 [src/auth/common-passwords.LICENSE](../src/auth/common-passwords.LICENSE) |

這是資料，不是程式：伺服器只把它讀成一個字串的集合來比對。它不是 npm 套件，不會自動更新。篩選的方式見 [login.md](login.md) 的「常見密碼清單」。
