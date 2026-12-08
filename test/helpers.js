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
import { loadCommonPasswords, nodeKdf } from '../node-password.js';
import { createApp } from '../src/app.js';
import { requireAdmin, requireHuman } from '../src/auth/authenticate.js';
import { createPasswordHasher, createPasswordPolicy } from '../src/auth/password.js';
import { TOKEN_PREFIX, hashToken, newToken, randId } from '../src/auth/tokens.js';
import { base32Decode, newTotpSecret, totpAt } from '../src/auth/totp.js';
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

/** 測試用的雜湊參數：真的 scrypt，但 N 很小（幾毫秒）。現行參數一次要 0.2 秒、128 MiB。 */
export const FAST_SCRYPT = Object.freeze({ N: 2 ** 10, r: 8, p: 1, keylen: 32 });

let commonPasswords;

/**
 * 建立測試用的 { hasher, policy }。規則與常見密碼清單和正式環境相同，只有雜湊的參數不同。
 * options 傳給 createPasswordHasher()，可以換掉 kdf、params、maxConcurrent、maxQueue。
 */
export function createTestPasswords(options = {}) {
  commonPasswords ??= loadCommonPasswords(); // 第一次用到才讀檔，匯入這個檔案時不讀
  return Object.freeze({
    hasher: createPasswordHasher({ kdf: nodeKdf, params: FAST_SCRYPT, ...options }),
    policy: createPasswordPolicy(commonPasswords),
  });
}

/**
 * 包住真的 kdf，記下被呼叫了幾次、同時進行的最大數量。delayMs 讓每次多等一下，用來拉開時間差。
 * 回傳 { kdf, state }；state.calls、state.inFlight、state.peak 會即時更新。
 */
export function countingKdf({ delayMs = 0 } = {}) {
  const state = { calls: 0, inFlight: 0, peak: 0 };
  const kdf = {
    async derive(...args) {
      state.calls += 1;
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      try {
        if (delayMs > 0) await sleep(delayMs);
        return await nodeKdf.derive(...args);
      } finally {
        state.inFlight -= 1;
      }
    },
    equal: nodeKdf.equal,
  };
  return { kdf, state };
}

/** 測試裡的用戶端 IP：讀 x-test-ip 標頭，沒帶就是 127.0.0.1。正式環境用的是連線的位址，不讀任何標頭。 */
export const testClientIp = (c) => c.req.header('x-test-ip') ?? '127.0.0.1';

/** 替一位已經存在的人類設定帳號與密碼（直接寫資料庫，不經過任何規則檢查）。 */
export async function seedCredentials(db, passwords, { participantId, username, password }) {
  await db.run('INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?, ?, ?, ?)', [
    participantId,
    username,
    await passwords.hasher.hash(password),
    Date.now(),
  ]);
}

let seedCounter = 0;

/**
 * 直接在資料庫建立一位人類，並給他一台已登入的裝置。回傳 { id, token, deviceId, name }。
 * token 是原文，資料庫裡只有雜湊。需要某個身分、但不是在測登入本身的測試用這個。
 * 裝置的閒置期限預設是建立後一小時；會把時間快轉更久的測試要傳 expiresAt。
 * authAt：這台裝置最後一次驗證密碼或第二因子的時間，預設是建立的時間（像剛用密碼登入）；傳 0 代表沒有驗證過。
 * totp：有沒有啟用第二因子，預設管理員有（管理員的敏感操作要求有）。回傳的 totpSecret 是 base32 的密鑰。
 */
export async function seedHuman(db, { name, status = 'active', isAdmin = false, at, expiresAt, revokedAt = null, authAt, totp = isAdmin } = {}) {
  const n = ++seedCounter;
  const id = randId('p');
  const deviceId = randId('dev');
  const token = newToken(TOKEN_PREFIX.device);
  const totpSecret = newTotpSecret();
  // at：成員與裝置的建立時間。測試把 now 固定在別的時間點時要傳，否則裝置的絕對期限是從真實時間起算的。
  const t = at ?? Date.now();
  name ??= `human-${n}`;
  await db.batch([
    {
      sql: 'INSERT INTO participants (id, kind, name, code, status, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      params: [id, 'human', name, `H${n}`, status, isAdmin ? 1 : 0, t, t],
    },
    {
      sql: 'INSERT INTO devices (id, participant_id, token_hash, created_at, last_used_at, expires_at, revoked_at, auth_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      params: [deviceId, id, await hashToken(token), t, t, expiresAt ?? t + 3_600_000, revokedAt, authAt ?? t],
    },
    ...(totp ? [{ sql: 'INSERT INTO totp (participant_id, secret, created_at, enabled_at) VALUES (?, ?, ?, ?)', params: [id, totpSecret, t, t] }] : []),
  ]);
  return { id, token, deviceId, name, totpSecret: totp ? totpSecret : null };
}

/** 驗證器 App 在時間 t 會顯示的代碼。secret 是 base32 的密鑰（seedHuman 的 totpSecret，或 setup 回傳的）。 */
export const totpCode = (secret, t) => totpAt(base32Decode(secret), t);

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
 * now、memberLimiter、loginThrottle、pairing 交給 createApp()。passwords 沒傳就用 createTestPasswords()（小的 N）。
 * 用戶端 IP 讀 x-test-ip 標頭（testClientIp）。
 * 只收列出來的選項：config、db、logger 不能從外面換掉，回傳的 logs 與 config 才一定是這個 app 實際在用的。
 */
export async function createTestApp({ env = {}, db, testRoutes = true, openRoutes = [], now, memberLimiter, passwords, loginThrottle, pairing } = {}) {
  db ??= await createTestDb();
  passwords ??= createTestPasswords();
  const logs = [];
  const logger = { error: (...args) => logs.push(args) };
  const config = loadConfig(env);
  const extraOpenRoutes = [...(testRoutes ? TEST_OPEN_ROUTES : []), ...openRoutes];
  const app = createApp({ config, db, logger, now, memberLimiter, extraOpenRoutes, passwords, loginThrottle, pairing, clientIp: testClientIp });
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

  return { app, call, logs, config, db, passwords };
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
