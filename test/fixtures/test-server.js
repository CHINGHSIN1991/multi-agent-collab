// 測試用進入點：真的 node-server.js 的 main()，加上 test/helpers.js 的測試路由與測試用的靜態檔資料夾。
// 由 test/helpers.js 的 startServer() 以子程序啟動。
import { fileURLToPath } from 'node:url';
import { main } from '../../node-server.js';
import { addTestRoutes } from '../helpers.js';

main({
  configureApp: addTestRoutes,
  webRoot: fileURLToPath(new URL('./web', import.meta.url)),
  publicRoot: fileURLToPath(new URL('./public', import.meta.url)),
});
