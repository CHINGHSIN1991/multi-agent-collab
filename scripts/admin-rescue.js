// 主機救援：替管理員產生一條一次性的登入連結。用法：
//
//   npm run admin-rescue                      救目前的管理員
//   npm run admin-rescue -- <帳號>            同上，但先確認這個帳號就是管理員（不是就拒絕）
//   npm run admin-rescue -- --origin https://switch.example.com
//
// 這支腳本直接開資料庫檔，不經過伺服器、不需要任何登入。它的安全性就是主機的權限：
// 能執行它的人本來就讀得到（也改得了）整個資料庫。連結 15 分鐘有效，只能用一次，只給管理員。
// 伺服器可以開著（SQLite 會讓兩邊輪流寫）。規則在 src/auth/rescue.js。
import { existsSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DB_FILE, openDatabase } from '../node-db.js';
import { RescueError, createRescueLink } from '../src/auth/rescue.js';
import { ConfigError, loadConfig } from '../src/config.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function fail(message) {
  console.error(`[rescue] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { username: undefined, origin: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--origin') {
      options.origin = argv[++i];
      if (!options.origin || !/^https?:\/\/[^\s/]+$/.test(options.origin)) fail('--origin needs a value like https://switch.example.com (no trailing slash)');
    } else if (arg.startsWith('-')) {
      fail(`unknown option ${arg}`);
    } else if (options.username === undefined) {
      options.username = arg;
    } else {
      fail('too many arguments');
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    fail(err.message);
  }
  // 和伺服器找資料庫的方式相同：DATA_DIR，沒設就是程式旁邊的 data/（不是工作目錄）。
  const dataDir = config.dataDir === null ? join(ROOT, 'data') : resolve(config.dataDir);
  const file = join(dataDir, DB_FILE);
  // 不建立資料庫：檔案不在就是找錯地方了。讓 SQLite 自己開的話，它會安靜地建出一個空的。
  if (!existsSync(file)) fail(`no database at ${file}; set DATA_DIR to the directory the server uses`);

  let db;
  try {
    db = openDatabase(file);
  } catch (err) {
    fail(`cannot open ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    let who = 'unknown';
    try {
      who = `${userInfo().username}@${hostname()}`;
    } catch {}
    const link = await createRescueLink({ db, username: options.username, createdBy: who });
    const origin = options.origin ?? `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}`;
    const minutes = Math.round((link.expiresAt - Date.now()) / 60_000);
    // 代碼放在 # 後面：瀏覽器不會把那一段送給伺服器，不會留在存取日誌裡。
    console.log(`[rescue] one-time login link for the administrator "${link.name}"${link.username ? ` (username ${link.username})` : ''}:`);
    console.log(`[rescue]   ${origin}/rescue#code=${link.code}`);
    console.log(`[rescue] It works once, within ${minutes} minutes. Using it logs out every other device of that account,`);
    console.log('[rescue] skips two-factor authentication, and allows setting a new password for 30 minutes.');
    if (options.origin === undefined) console.log('[rescue] The address above is where the server listens; pass --origin to print the public address instead.');
  } catch (err) {
    if (err instanceof RescueError) fail(err.message);
    // 例如資料庫是別的程式建的、結構對不上。只印訊息，不印堆疊。
    fail(`cannot create the link: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await db.close().catch(() => {});
  }
}

main();
