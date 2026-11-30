# 待辦與已知限制

- 分塊傳輸的本文會被緩衝到上限才拒絕（見 [http-hardening.md](http-hardening.md)）。`/api/*` 的上限已降到 1 MB；Day 28 加上傳路由時要依路徑改用 `MAX_BODY_MB`，而且只能在認證之後。
- 不合法 `Host` 的 400 回應本文是空的，不是統一的錯誤格式。
- CI 設定檔還沒有在 GitHub 上實際跑過。
- `test/helpers.js` 的記憶體資料庫等 Day 3。
- 單頁應用回退不支援含非 ASCII 字元的網址，也不支援最後一段含「.」的路由，Day 15、16 視需要放寬。
