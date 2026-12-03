import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupDatabase } from './node-db.js';
import { createNodePasswords } from './node-password.js';
import { createApp } from './src/app.js';
import { FirstRunError, prepareFirstRun } from './src/auth/first-run.js';
import { errorBody } from './src/errors.js';
import { ConfigError, loadConfig } from './src/config.js';
import { MigrationError } from './src/migrations.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

// 有任何一段以「.」開頭。要傳解碼後的路徑，/%2eenv 才擋得到。
const hasDotSegment = (path) => /(?:^|[\/\\])\./.test(path);

// 未解碼、不含查詢字串的請求路徑。c.req.path 已經解碼，看不出原本有沒有 %。
function rawPath(c) {
  const url = c.env?.incoming?.url;
  if (typeof url !== 'string') return c.req.path;
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

/**
 * 這個路徑可不可以回退到 index.html。條件故意訂得很嚴，否則 /.env、/..%2f..%2fetc/passwd
 * 這類路徑（它們也「沒有副檔名」）會拿到 200。
 * 已知限制：含 % 的網址（非 ASCII 字元）與最後一段含「.」的路由（/p/v1.2）不回退。
 */
export function isSpaPath(path, raw = path) {
  if (raw.includes('%') || /\\|\/\//.test(raw) || /\\|\/\//.test(path)) return false;
  if (hasDotSegment(path)) return false;
  return !/\.[A-Za-z0-9]+$/.test(path.slice(path.lastIndexOf('/') + 1));
}

/**
 * 掛上靜態檔與單頁應用的回退。只有 webRoot 與 publicRoot 裡的檔案拿得到。
 * 一定要在所有 API 路由之後呼叫。
 */
export function mountStatic(app, { webRoot, publicRoot }) {
  // 不分大小寫：/API/me 不是 API 路由（Hono 的比對分大小寫），但也不該回退到 index.html 拿到 200。
  const isApi = (c) => /^\/api(?:\/|$)/i.test(c.req.path);
  const notApi = (handler) => (c, next) => (isApi(c) ? next() : handler(c, next));
  // serveStatic 只擋「.」與「..」兩種段，不擋隱藏檔（.env、.DS_Store）。
  const staticFile = (root) => {
    const serve = serveStatic({ root });
    return (c, next) => (isApi(c) || hasDotSegment(c.req.path) ? next() : serve(c, next));
  };

  // serveStatic 自己會拒絕含 ..、反斜線、連續斜線，以及解碼後仍含 % 的路徑（落到下一層，最後變成 404）。
  // test/abuse/http.test.js 的路徑穿越測試就是在驗證這件事。
  app.use('*', staticFile(webRoot));
  app.use('*', staticFile(publicRoot));

  // 單頁應用的回退：符合 isSpaPath() 的網頁路徑回 index.html，由前端路由處理。
  const spaIndex = serveStatic({ root: webRoot, path: 'index.html' });
  app.get(
    '*',
    notApi((c, next) => (isSpaPath(c.req.path, rawPath(c)) ? spaIndex(c, next) : next())),
  );
}

/**
 * 組裝並啟動伺服器。回傳 Node 的 http.Server。
 *
 * @param {object} config loadConfig() 的結果
 * @param {object} [options]
 * @param {object} [options.logger]
 * @param {object} options.db             資料庫轉接層，必填（main() 會開好傳進來）
 * @param {object} options.passwords      密碼雜湊與規則，必填（createNodePasswords() 的結果）
 * @param {string} [options.webRoot]      建置出的網頁，預設 web/dist
 * @param {string} [options.publicRoot]   AI 端腳本，預設 public
 * @param {(app) => void} [options.configureApp] 測試用：在靜態檔之前加掛路由
 * @param {string[]} [options.extraOpenRoutes]   測試用：見 createApp()
 */
export function start(config, options = {}) {
  const { logger = console, db, passwords, webRoot = `${ROOT}web/dist`, publicRoot = `${ROOT}public`, configureApp, extraOpenRoutes } = options;

  const app = createApp({ config, logger, db, passwords, clientIp: socketAddress, extraOpenRoutes });
  configureApp?.(app);
  mountStatic(app, { webRoot, publicRoot });

  return serve({
    fetch: (request, env) => (hasDuplicateHost(env?.incoming) ? duplicateHostResponse() : app.fetch(request, env)),
    port: config.port,
    hostname: config.host,
    // 逾時是 Node HTTP 伺服器層級的設定，框架不會替你設。
    // 沒有它們，攻擊者可以用很慢的速度送標頭或本文，長時間佔住連線（Slowloris）。
    serverOptions: {
      headersTimeout: config.headersTimeoutMs,
      requestTimeout: config.requestTimeoutMs,
      connectionsCheckingInterval: config.connectionsCheckIntervalMs,
    },
  });
}

// 用戶端 IP：目前就是連線本身的位址，不看任何轉送標頭（X-Forwarded-For 是用戶端可以自己填的）。
// 前面有反向代理時，這裡拿到的會是代理的位址；怎麼信任代理在 Day 8 處理。
function socketAddress(c) {
  return getConnInfo(c).remote.address ?? 'unknown';
}

// RFC 9112 §3.2：帶多個 Host 標頭的請求必須回 400。Node 不會擋，只會留下第一個；
// 前面有反向代理時，兩邊對「哪個 Host 才算數」看法不同就是請求走私的起點。
// （Host 不合法或 HTTP/1.1 不帶 Host，轉接層與 Node 自己會回 400。）
function hasDuplicateHost(incoming) {
  const raw = incoming?.rawHeaders;
  if (!raw) return false;
  let count = 0;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'host' && ++count > 1) return true;
  }
  return false;
}

function duplicateHostResponse() {
  return Response.json(errorBody('BAD_REQUEST', 'Bad request'), { status: 400 });
}

/**
 * 讀設定、開啟並升級資料庫、啟動伺服器。
 * 設定不合法、資料庫開不了或升級失敗時，印出一行原因並以代碼 1 結束：不帶著壞掉的狀態開埠。
 *
 * @param {object} [options] start() 的選項，另外加上：
 * @param {string} [options.migrationsDir] 升級檔資料夾，預設 migrations（測試用）
 */
export async function main(options = {}) {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[config] ${err.message}`);
    process.exit(1);
  }

  // DATA_DIR 沒設時放在程式旁邊的 data/，不是工作目錄：否則從別的資料夾啟動會安靜地建出一個空的新站。
  const dataDir = config.dataDir === null ? `${ROOT}data` : resolve(config.dataDir);
  let db;
  try {
    const result = await setupDatabase({
      dataDir,
      schemaFile: `${ROOT}src/schema.sql`,
      migrationsDir: options.migrationsDir ?? `${ROOT}migrations`,
    });
    db = result.db;
    if (result.migration.fresh) console.log(`[db] created a new database in ${dataDir}`);
    for (const name of result.migration.applied) console.log(`[db] applied migration ${name}`);
  } catch (err) {
    // 升級失敗的訊息是我們自己寫的；其他錯誤（資料夾沒有權限、檔案不是資料庫）只印訊息，不印堆疊。
    const reason = err instanceof Error ? err.message : String(err);
    console.error(err instanceof MigrationError ? `[db] ${reason}` : `[db] cannot open the database in ${dataDir}: ${reason}`);
    process.exit(1);
  }

  // 新站：沒有任何人類成員時，產生一次性的設定碼，或用 ADMIN_PASSWORD 建立初始帳號。在開埠之前做完。
  const passwords = options.passwords ?? createNodePasswords();
  let firstRun;
  try {
    firstRun = await prepareFirstRun({ db, config, passwords });
  } catch (err) {
    console.error(err instanceof FirstRunError ? `[setup] ${err.message}` : `[setup] cannot prepare the first administrator: ${err instanceof Error ? err.message : String(err)}`);
    await db.close().catch(() => {});
    process.exit(1);
  }

  const server = start(config, { ...options, db, passwords });
  server.on('error', (err) => {
    console.error(`[server] cannot listen on ${config.host}:${config.port}: ${err.code ?? err.message}`);
    process.exit(1);
  });
  server.on('listening', () => {
    const { address, port } = server.address();
    const origin = `http://${address.includes(':') ? `[${address}]` : address}:${port}`;
    // 設定碼只印在這裡，印在「listening on」之前：看得到主機輸出的人才拿得到。
    // 放在網址的 # 後面：瀏覽器不會把這一段送給伺服器，所以不會留在存取日誌裡。
    if (firstRun.kind === 'setup-code') {
      console.log(
        `[setup] no administrator yet. Create one within 15 minutes (the link works once):\n` +
          `[setup]   ${origin}/setup#code=${firstRun.code}\n` +
          `[setup] Restart the server to get a new link.`,
      );
    } else if (firstRun.kind === 'admin-created') {
      console.log('[setup] created the account "admin" from ADMIN_PASSWORD. It must change its username and password at first login.');
    }
    console.log(`listening on ${origin}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      // 先停止收請求，再關資料庫：關閉時 SQLite 會把 WAL 的內容寫回主檔。
      server.close(async () => {
        try {
          await db.close();
        } catch (err) {
          // 關不乾淨（例如資料夾變成不能寫）也只印一行，不留下未處理的 rejection 與堆疊。
          console.error(`[db] cannot close the database cleanly: ${err instanceof Error ? err.message : String(err)}`);
          process.exit(1);
        }
        process.exit(0);
      });
      server.closeAllConnections();
    });
  }
  return server;
}
