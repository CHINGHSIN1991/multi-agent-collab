// 進入點。不判斷「是不是被直接執行」：比對 process.argv[1] 的寫法在 `node server`
// 或經由符號連結啟動時會失敗，程序以代碼 0 結束卻沒有開埠。
import { main } from './node-server.js';

main();
