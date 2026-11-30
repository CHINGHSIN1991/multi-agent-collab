import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { fileURLToPath } from 'node:url';
import { createApp } from './src/app.js';
import { errorBody } from './src/errors.js';
import { ConfigError, loadConfig } from './src/config.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

/**
 * 掛上靜態檔與單頁應用的回退。只有 webRoot 與 publicRoot 裡的檔案拿得到。
 * 一定要在所有 API 路由之後呼叫。
 */
export function mountStatic(app, { webRoot, publicRoot }) {
  const notApi = (handler) => (c, next) => (c.req.path.startsWith('/api/') || c.req.path === '/api' ? next() : handler(c, next));

  // serveStatic 自己會拒絕含 %、..、反斜線、連續斜線的路徑（落到下一層，最後變成 404）。
  // test/abuse/http.test.js 的路徑穿越測試就是在驗證這件事。
  app.use('*', notApi(serveStatic({ root: webRoot })));
  app.use('*', notApi(serveStatic({ root: publicRoot })));

  // 單頁應用的回退：沒有副檔名的網頁路徑回 index.html，由前端路由處理。
  // 條件故意訂得很嚴：路徑裡有「.」「%」「\」或連續斜線就不回退，直接 404。
  // 否則 /.env、/..%2f..%2fetc/passwd 這類路徑（它們也「沒有副檔名」）會拿到 200。
  const spaIndex = serveStatic({ root: webRoot, path: 'index.html' });
  app.get(
    '*',
    notApi((c, next) => (/[.%\\]|\/\//.test(c.req.path) ? next() : spaIndex(c, next))),
  );
}

/**
 * 組裝並啟動伺服器。回傳 Node 的 http.Server。
 *
 * @param {object} config loadConfig() 的結果
 * @param {object} [options]
 * @param {object} [options.logger]
 * @param {string} [options.webRoot]      建置出的網頁，預設 web/dist
 * @param {string} [options.publicRoot]   AI 端腳本，預設 public
 * @param {(app) => void} [options.configureApp] 測試用：在靜態檔之前加掛路由
 */
export function start(config, options = {}) {
  const { logger = console, webRoot = `${ROOT}web/dist`, publicRoot = `${ROOT}public`, configureApp } = options;

  const app = createApp({ config, logger, db: null });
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

/** 讀設定並啟動；設定不合法時印出原因並以代碼 1 結束。 */
export function main(options) {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[config] ${err.message}`);
    process.exit(1);
  }
  const server = start(config, options);
  server.on('listening', () => {
    const { address, port } = server.address();
    console.log(`listening on http://${address.includes(':') ? `[${address}]` : address}:${port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  }
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
