// 測試工具。這個檔案被匯入時不能有任何副作用（不開埠、不建檔）。
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';
import { setupDatabase } from '../node-db.js';
import { createApp } from '../src/app.js';
import { requireAdmin, requireHuman } from '../src/auth/authenticate.js';
import { TOKEN_PREFIX, hashToken, newToken, randId } from '../src/auth/tokens.js';
import { loadConfig } from '../src/config.js';
import { ApiError } from '../src/errors.js';
import { readJson } from '../src/http.js';

const TEST_SERVER = fileURLToPath(new URL('./fixtures/test-server.js', import.meta.url));
export const SCHEMA_FILE = fileURLToPath(new URL('../src/schema.sql', import.meta.url));
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

/** 建立一個用完就丟的資料夾。 */
export const makeTempDir = (prefix = 'aigile-test-') => mkdtempSync(join(tmpdir(), prefix));

/**
 * 建立已經套好正式結構的資料庫。不給 dataDir 就是記憶體資料庫，每次呼叫都是新的、互不相干。
 * 用完要 await db.close()。
 */
export async function createTestDb({ dataDir, migrationsDir = MIGRATIONS_DIR } = {}) {
  const { db } = await setupDatabase({ dataDir, schemaFile: SCHEMA_FILE, migrationsDir });
  return db;
}

/**
 * 測試路由裡不需要登入的那幾條（Day 2 的錯誤路徑測試不帶 Token）。
 * 透過 createApp 的 extraOpenRoutes 傳入；正式的公開清單（src/auth/open-routes.js）不含它們。
 */
export const TEST_OPEN_ROUTES = Object.freeze([
  'POST /api/_test/echo',
  'GET /api/_test/api-error',
  'GET /api/_test/throw',
  'GET /api/_test/throw-async',
  'GET /api/_test/reject',
]);

/** 只在測試中存在的路由，用來觸發各種錯誤路徑。 */
export function addTestRoutes(app) {
  // 需要登入。回報「這個請求被認成誰」；?delay= 讓 handler 先等一下，用來測並行的請求會不會互相蓋掉。
  app.get('/api/_test/whoami', async (c) => {
    const delay = Number(c.req.query('delay') ?? 0);
    if (delay > 0) await sleep(delay);
    return c.json({ id: c.get('me').id, name: c.get('me').name });
  });
  app.get('/api/_test/human-only', (c) => c.json({ id: requireHuman(c).id }));
  app.get('/api/_test/admin-only', (c) => c.json({ id: requireAdmin(c).id }));
  app.post('/api/_test/echo', async (c) => c.json({ got: await readJson(c) }));
  app.get('/api/_test/api-error', () => {
    throw new ApiError(409, 'TEST_CONFLICT', 'conflict for test', { hint: 'extra-field' });
  });
  app.get('/api/_test/throw', () => {
    throw new Error('secret-detail-in-sync-error');
  });
  app.get('/api/_test/throw-async', async () => {
    await sleep(5);
    throw new Error('secret-detail-in-async-error');
  });
  app.get('/api/_test/reject', () => Promise.reject('a rejected string, not an Error'));
}

let seedCounter = 0;

/**
 * 直接在資料庫建立一位人類，並給他一台已登入的裝置。回傳 { id, token, deviceId, name }。
 * token 是原文，資料庫裡只有雜湊。登入流程做出來之前（Day 5、6），測試都用這個取得身分。
 */
export async function seedHuman(db, { name, status = 'active', isAdmin = false, expiresAt, revokedAt = null } = {}) {
  const n = ++seedCounter;
  const id = randId('p');
  const deviceId = randId('dev');
  const token = newToken(TOKEN_PREFIX.device);
  const t = Date.now();
  name ??= `human-${n}`;
  await db.batch([
    {
      sql: 'INSERT INTO participants (id, kind, name, code, status, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      params: [id, 'human', name, `H${n}`, status, isAdmin ? 1 : 0, t, t],
    },
    {
      sql: 'INSERT INTO devices (id, participant_id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)',
      params: [deviceId, id, await hashToken(token), t, expiresAt ?? t + 3_600_000, revokedAt],
    },
  ]);
  return { id, token, deviceId, name };
}

/** 直接在資料庫建立一隻 AI 與它的 Token。expiresAt 是 0 代表不會過期。回傳 { id, token, name }。 */
export async function seedAi(db, { ownerId, name, status = 'active', expiresAt = 0 } = {}) {
  const n = ++seedCounter;
  const id = randId('p');
  const token = newToken(TOKEN_PREFIX.ai);
  const t = Date.now();
  name ??= `ai-${n}`;
  await db.run(
    'INSERT INTO participants (id, kind, name, code, owner_id, token_hash, token_expires_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, 'ai', name, `A${n}`, ownerId, await hashToken(token), expiresAt, status, t, t],
  );
  return { id, token, name };
}

/**
 * 建立測試用的 app，不開埠。沒傳 db 就建立一個新的記憶體資料庫。
 * testRoutes: false 時和正式環境組出來的 app 完全一樣（沒有 /api/_test/*，公開清單只有正式的那一份）。
 * openRoutes：這支測試自己臨時加的路由裡不需要登入的（'方法 樣式'）。
 * now、memberLimiter 交給 createApp()。只收列出來的選項：config、db、logger 不能從外面換掉，
 * 回傳的 logs 與 config 才一定是這個 app 實際在用的。
 */
export async function createTestApp({ env = {}, db, testRoutes = true, openRoutes = [], now, memberLimiter } = {}) {
  db ??= await createTestDb();
  const logs = [];
  const logger = { error: (...args) => logs.push(args) };
  const config = loadConfig(env);
  const extraOpenRoutes = [...(testRoutes ? TEST_OPEN_ROUTES : []), ...openRoutes];
  const app = createApp({ config, db, logger, now, memberLimiter, extraOpenRoutes });
  if (testRoutes) addTestRoutes(app);

  /** call('POST', '/api/x', { token, body, headers }) → { status, headers, body, text } */
  async function call(method, path, { token, body, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    if (token) init.headers.authorization = `Bearer ${token}`;
    if (body !== undefined) {
      const raw = typeof body === 'string' || body instanceof Uint8Array;
      init.body = raw ? body : JSON.stringify(body);
      if (!raw) init.headers['content-type'] ??= 'application/json';
    }
    const res = await app.request(path, init);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, body: json, text };
  }

  return { app, call, logs, config, db };
}

/**
 * 以子程序真的啟動伺服器（埠由作業系統挑）。
 * 用子程序而不是同程序，才量得到伺服器自己的記憶體，也才能確認「程序沒有結束」。
 * 在 startTimeoutMs 內沒印出「listening on」就砍掉子程序並失敗。
 * env 沒給 DATA_DIR 時用一個暫存資料夾，stop() 時刪掉；否則測試會在專案裡建出 data/。
 */
export async function startServer(env = {}, { args = [TEST_SERVER], cwd, startTimeoutMs = 10_000 } = {}) {
  const ownDataDir = env.DATA_DIR === undefined ? makeTempDir('aigile-data-') : null;
  const removeDataDir = () => ownDataDir && rmSync(ownDataDir, { recursive: true, force: true });
  const child = spawn(process.execPath, args, {
    cwd,
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0', ...(ownDataDir ? { DATA_DIR: ownDataDir } : {}), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  let exit = null;
  child.on('exit', (code, signal) => (exit = { code, signal }));
  const port = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`server did not print the listening line within ${startTimeoutMs} ms. stdout: ${stdout} stderr: ${stderr}`));
    }, startTimeoutMs);
    const done = (fn, value) => {
      clearTimeout(deadline);
      fn(value);
    };
    child.stdout.on('data', (d) => {
      stdout += d;
      const m = stdout.match(/listening on http:\/\/[^\s]*:(\d+)/);
      if (m) done(resolve, Number(m[1]));
    });
    child.on('exit', (code) => done(reject, new Error(`server exited with ${code} before listening: ${stderr}`)));
    child.on('error', (err) => done(reject, err));
  }).catch((err) => {
    removeDataDir();
    // 啟動失敗時把結束代碼與輸出掛在錯誤上，「應該拒絕啟動」的測試會用到。
    throw Object.assign(err, { exitCode: exit?.code ?? null, stdout, stderr });
  });
  return {
    port,
    child,
    origin: `http://127.0.0.1:${port}`,
    stderr: () => stderr,
    stdout: () => stdout,
    alive: () => child.exitCode === null && child.signalCode === null,
    /** 伺服器程序的常駐記憶體，單位 MB。 */
    rssMb: () => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim()) / 1024,
    /** 預設直接砍掉。傳 'SIGTERM' 可以走正常關閉的路徑（會關資料庫）。 */
    stop: (signal = 'SIGKILL') =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', resolve);
        child.kill(signal);
      }).then(removeDataDir),
  };
}

/**
 * 用 http.request 送請求，路徑原樣送出。
 * fetch 與 new URL() 會先把 /../ 與 %2e%2e 正規化掉，路徑穿越的測試不能用它們。
 */
export function rawPathRequest(port, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * 用原始 socket 送出一段位元組，收到連線關閉或逾時為止。
 * 回傳 { text, status, closed, ms }。用來送 http 模組不肯送的東西（不合法的標頭等）。
 */
export function rawSocket(port, payload, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    const finish = (closed) => {
      clearTimeout(timer);
      socket.destroy();
      const m = text.match(/^HTTP\/1\.1 (\d{3})/);
      resolve({ text, status: m ? Number(m[1]) : null, closed, ms: Date.now() - started });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on('connect', () => payload && socket.write(payload));
    socket.on('data', (d) => (text += d));
    socket.on('close', () => finish(true));
    socket.on('error', () => {});
  });
}
