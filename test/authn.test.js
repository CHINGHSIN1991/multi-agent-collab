// Token、認證中介層、每位成員的限流。濫用情境在 test/abuse/authn.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mountStatic } from '../node-server.js';
import { createApp } from '../src/app.js';
import { requireMember } from '../src/auth/authenticate.js';
import { OPEN_ROUTES } from '../src/auth/open-routes.js';
import { loadConfig } from '../src/config.js';
import { TOKEN_PREFIX, hashToken, newToken, randId } from '../src/auth/tokens.js';
import { MEMBER_RATE_LIMIT, createRateLimiter } from '../src/ratelimit.js';
import { TEST_OPEN_ROUTES, createTestApp, createTestPasswords, seedAi, seedHuman } from './helpers.js';

const FIXTURE_WEB = fileURLToPath(new URL('./fixtures/web', import.meta.url));
const FIXTURE_PUBLIC = fileURLToPath(new URL('./fixtures/public', import.meta.url));

// ── tokens.js ───────────────────────────────────────────────────────────────

test('newToken：前綴加 43 個 base64url 字元（32 位元組），每次都不同', () => {
  const seen = new Set();
  for (let i = 0; i < 1000; i++) {
    const token = newToken(TOKEN_PREFIX.ai);
    assert.match(token, /^ai_[A-Za-z0-9_-]{43}$/);
    seen.add(token);
  }
  assert.equal(seen.size, 1000);
  assert.match(newToken(TOKEN_PREFIX.device), /^dv_[A-Za-z0-9_-]{43}$/);
});

test('newToken：不認得的前綴直接丟錯，不產生查不到的 Token', () => {
  for (const prefix of [undefined, '', 'p_', 'AI_', 'dv']) assert.throws(() => newToken(prefix), TypeError, String(prefix));
});

test('hashToken：是 SHA-256 的十六進位（用已知的測試向量比對）', async () => {
  // NIST 的測試向量："abc"
  assert.equal(await hashToken('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const token = newToken(TOKEN_PREFIX.ai);
  assert.equal(await hashToken(token), await hashToken(token));
  assert.notEqual(await hashToken(token), await hashToken(`${token}x`));
  await assert.rejects(() => hashToken(''), TypeError);
  await assert.rejects(() => hashToken(undefined), TypeError);
});

test('randId：前綴、底線、22 個 base64url 字元；前綴不合法就丟錯', () => {
  assert.match(randId('p'), /^p_[A-Za-z0-9_-]{22}$/);
  assert.match(randId('msg'), /^msg_[A-Za-z0-9_-]{22}$/);
  assert.notEqual(randId('p'), randId('p'));
  for (const prefix of ['', 'P', 'p_', 'toolongprefix', 1, undefined]) assert.throws(() => randId(prefix), TypeError, String(prefix));
});

// ── 認證與 GET /api/me ──────────────────────────────────────────────────────

test('驗收：帶有效 Token 呼叫 GET /api/me 回 200 與正確的成員（人類的裝置登入、AI Token 各一）', async () => {
  const { call, db } = await createTestApp();
  const human = await seedHuman(db, { name: 'Alice', isAdmin: true });
  const other = await seedHuman(db, { name: 'Bob' });
  const ai = await seedAi(db, { ownerId: human.id, name: 'PG-bot' });

  const a = await call('GET', '/api/me', { token: human.token });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, {
    id: human.id, kind: 'human', name: 'Alice', code: a.body.code, role: '', roleKey: '', isAdmin: true, ownerId: null, authKind: 'device',
    mustChangeCredentials: false, totpEnabled: true, authAt: a.body.authAt,
  });

  const b = await call('GET', '/api/me', { token: other.token });
  assert.equal(b.body.id, other.id);
  assert.equal(b.body.isAdmin, false);

  const c = await call('GET', '/api/me', { token: ai.token });
  assert.equal(c.status, 200);
  assert.deepEqual(
    { id: c.body.id, kind: c.body.kind, name: c.body.name, ownerId: c.body.ownerId, authKind: c.body.authKind, isAdmin: c.body.isAdmin },
    { id: ai.id, kind: 'ai', name: 'PG-bot', ownerId: human.id, authKind: 'token', isAdmin: false },
  );

  // 回應只有這幾個欄位，裡面沒有任何 Token 或雜湊。
  // （不用 /dv_|ai_/ 這種樣式比對：識別碼是亂數，偶爾會剛好含有這幾個字。）
  const fields = ['authAt', 'authKind', 'code', 'id', 'isAdmin', 'kind', 'mustChangeCredentials', 'name', 'ownerId', 'role', 'roleKey', 'totpEnabled'];
  for (const res of [a, b, c]) {
    assert.deepEqual(Object.keys(res.body).sort(), fields);
    for (const { token } of [human, other, ai]) {
      assert.ok(!res.text.includes(token) && !res.text.includes(token.slice(3)));
      assert.ok(!res.text.includes(await hashToken(token)));
    }
  }
});

test('認證方式的名稱不分大小寫；Token 本身分大小寫', async () => {
  const { call, db } = await createTestApp();
  const { token } = await seedHuman(db);
  for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
    assert.equal((await call('GET', '/api/me', { headers: { authorization: `${scheme} ${token}` } })).status, 200, scheme);
  }
  const flipped = token.slice(0, 10) + (token[10] === 'A' ? 'B' : 'A') + token.slice(11);
  assert.equal((await call('GET', '/api/me', { token: flipped })).status, 401);
});

test('驗收：資料庫裡找不到任何 Token 原文，只有雜湊', async () => {
  const { db } = await createTestApp();
  const human = await seedHuman(db);
  const ai = await seedAi(db, { ownerId: human.id });
  const dump = JSON.stringify([await db.all('SELECT * FROM participants'), await db.all('SELECT * FROM devices')]);
  for (const token of [human.token, ai.token]) {
    assert.ok(!dump.includes(token), 'Token 原文出現在資料庫裡');
    assert.ok(!dump.includes(token.slice(3)), 'Token 去掉前綴的部分出現在資料庫裡');
    // 對照組：雜湊確實在裡面，所以上面不是因為搜錯地方才找不到。
    assert.ok(dump.includes(await hashToken(token)));
  }
});

test('人類那一列的 token_hash 不能當 Bearer Token 用（只有 AI 的可以）', async () => {
  const { call, db } = await createTestApp();
  const human = await seedHuman(db);
  const stray = newToken(TOKEN_PREFIX.ai);
  await db.run('UPDATE participants SET token_hash = ? WHERE id = ?', [await hashToken(stray), human.id]);
  assert.equal((await call('GET', '/api/me', { token: stray })).status, 401);
});

test('requireHuman、requireAdmin：不符回 403，符合才放行', async () => {
  const { call, db } = await createTestApp();
  const admin = await seedHuman(db, { isAdmin: true });
  const human = await seedHuman(db);
  const ai = await seedAi(db, { ownerId: admin.id });

  assert.equal((await call('GET', '/api/_test/human-only', { token: human.token })).body.id, human.id);
  const aiHuman = await call('GET', '/api/_test/human-only', { token: ai.token });
  assert.equal(aiHuman.status, 403);
  assert.equal(aiHuman.body.error.code, 'HUMAN_ONLY');

  assert.equal((await call('GET', '/api/_test/admin-only', { token: admin.token })).body.id, admin.id);
  const notAdmin = await call('GET', '/api/_test/admin-only', { token: human.token });
  assert.equal(notAdmin.status, 403);
  assert.equal(notAdmin.body.error.code, 'ADMIN_ONLY');
  // 管理員名下的 AI 不是管理員。
  assert.equal((await call('GET', '/api/_test/admin-only', { token: ai.token })).body.error.code, 'HUMAN_ONLY');
  // 沒登入的人在認證那一層就被擋下，到不了這些檢查。
  assert.equal((await call('GET', '/api/_test/admin-only')).status, 401);
});

// ── 公開路徑清單 ────────────────────────────────────────────────────────────

/** 把樣式換成一個實際的路徑：:id → x，* → x。 */
const samplePath = (pattern) => pattern.replace(/:[A-Za-z0-9_]+\??(\{[^}]*\})?/g, 'x').replace(/\*/g, 'x');

/** 對每一條已註冊的 API 路由不帶 Token 呼叫一次，回傳「回應不是 401」的那些（'方法 樣式'）。 */
async function routesOpenWithoutToken(app) {
  const routes = app.routes.filter((r) => r.method !== 'ALL' && r.path.startsWith('/api/'));
  const open = [];
  for (const { method, path } of routes) {
    const init = { method };
    if (!['GET', 'HEAD'].includes(method)) Object.assign(init, { body: '{}', headers: { 'content-type': 'application/json' } });
    const res = await app.request(samplePath(path), init);
    if (res.status !== 401) open.push(`${method} ${path}`);
  }
  return { open: [...new Set(open)].sort(), checked: routes.length };
}

test('不帶 Token 也不回 401 的路由，剛好等於公開路徑清單', async () => {
  // 和 node-server.js 的 start() 用同樣的方式組裝：createApp() 加上靜態檔，沒有測試路由。
  const { app } = await createTestApp({ testRoutes: false });
  mountStatic(app, { webRoot: FIXTURE_WEB, publicRoot: FIXTURE_PUBLIC });

  const { open, checked } = await routesOpenWithoutToken(app);
  assert.deepEqual(open, [...OPEN_ROUTES].sort());
  // 對照組：真的有檢查到需要登入的路由，不是清單剛好是空的。
  assert.ok(checked > OPEN_ROUTES.length, `只檢查了 ${checked} 條路由`);
  assert.ok(app.routes.some((r) => r.method === 'GET' && r.path === '/api/me'));
});

test('路由的註冊方式符合認證中介層的假設', async () => {
  const { app } = await createTestApp({ testRoutes: false });
  mountStatic(app, { webRoot: FIXTURE_WEB, publicRoot: FIXTURE_PUBLIC });
  for (const { method, path } of app.routes) {
    if (method === 'ALL') {
      // 方法是 ALL 的只能是涵蓋整個範圍的中介層。/api/ 底下的 handler 用 app.all() 註冊的話，
      // 認證在判斷「接下來是哪條路由」時會跳過它。
      assert.ok(['/*', '/api/*'].includes(path), `ALL ${path}：handler 請用 app.get()／app.post() 等註冊`);
    } else if (path !== '/*') {
      // 所有 API 路由都在 /api/ 底下；註冊在別處的路由不會經過認證。（GET /* 是單頁應用的回退。）
      assert.ok(path.startsWith('/api/'), `${method} ${path} 不在 /api/ 底下，不會經過認證`);
    }
  }
  // 認證、限流、「先改初始帳密」排在所有 API 路由之前。
  const firstHandler = app.routes.findIndex((r) => r.method !== 'ALL');
  assert.equal(app.routes.slice(0, firstHandler).filter((r) => r.path === '/api/*').length, 4, '大小上限、認證、限流、先改初始帳密');
});

test('對照組：多開一條公開路由時，上面的檢查抓得到', async () => {
  const { app } = await createTestApp(); // 含測試路由，其中幾條是公開的
  const { open } = await routesOpenWithoutToken(app);
  assert.deepEqual(open, [...OPEN_ROUTES, ...TEST_OPEN_ROUTES].sort());
  assert.notDeepEqual(open, [...OPEN_ROUTES].sort());
});

test('公開清單裡的每一項都是「方法 /api/…」的格式，而且真的有這條路由', async () => {
  const { app } = await createTestApp({ testRoutes: false });
  const registered = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
  for (const entry of OPEN_ROUTES) {
    assert.match(entry, /^(GET|POST|PUT|PATCH|DELETE) \/api\/\S+$/, entry);
    assert.ok(registered.has(entry), `${entry} 在公開清單裡，但沒有這條路由`);
  }
});

// ── 限流 ────────────────────────────────────────────────────────────────────

test('驗收：第 121 次請求回 429 並帶 Retry-After，一分鐘後恢復', async () => {
  let t = Date.now();
  const { call, db } = await createTestApp({ now: () => t });
  const alice = await seedHuman(db);
  const bob = await seedHuman(db);

  for (let i = 1; i <= 120; i++) {
    const res = await call('GET', '/api/me', { token: alice.token });
    assert.equal(res.status, 200, `第 ${i} 次`);
  }
  t += 20_000;
  const blocked = await call('GET', '/api/me', { token: alice.token });
  assert.equal(blocked.status, 429);
  assert.deepEqual(blocked.body, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
  assert.equal(blocked.headers.get('retry-after'), '40');

  // 以成員為單位：別人不受影響。
  assert.equal((await call('GET', '/api/me', { token: bob.token })).status, 200);
  // 公開路由不在這裡計數。
  assert.equal((await call('GET', '/api/health', { token: alice.token })).status, 200);

  t += 39_999;
  assert.equal((await call('GET', '/api/me', { token: alice.token })).status, 429, '視窗結束前 1 毫秒');
  t += 1;
  assert.equal((await call('GET', '/api/me', { token: alice.token })).status, 200, '剛好滿一分鐘');
});

test('限流算的是已認證的請求：同一位成員的兩種身分（兩台裝置）共用額度，401 的請求不計數', async () => {
  let t = Date.now();
  const { call, db } = await createTestApp({ now: () => t });
  const alice = await seedHuman(db);
  const second = newToken(TOKEN_PREFIX.device);
  await db.run('INSERT INTO devices (id, participant_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', [
    randId('dev'), alice.id, await hashToken(second), t, t + 3_600_000,
  ]);
  for (let i = 0; i < 200; i++) assert.equal((await call('GET', '/api/me', { token: newToken(TOKEN_PREFIX.device) })).status, 401);
  for (let i = 0; i < 60; i++) {
    assert.equal((await call('GET', '/api/me', { token: alice.token })).status, 200);
    assert.equal((await call('GET', '/api/me', { token: second })).status, 200);
  }
  assert.equal((await call('GET', '/api/me', { token: second })).status, 429);
  // 不存在的路徑（404）也算一次請求：先認證、再限流、才到路由。
  assert.equal((await call('GET', '/api/nope', { token: alice.token })).status, 429);
});

test('createRateLimiter：固定視窗的邊界、remaining、retryAfterSec', () => {
  let t = 1_000_000;
  const limiter = createRateLimiter({ limit: 3, windowMs: 10_000, maxKeys: 100, now: () => t });
  assert.deepEqual(limiter.hit('a'), { allowed: true, remaining: 2, retryAfterSec: 10 });
  t += 2500;
  assert.deepEqual(limiter.hit('a'), { allowed: true, remaining: 1, retryAfterSec: 8 }); // 7.5 秒無條件進位
  assert.deepEqual(limiter.hit('a'), { allowed: true, remaining: 0, retryAfterSec: 8 });
  assert.deepEqual(limiter.hit('a'), { allowed: false, remaining: 0, retryAfterSec: 8 });
  assert.equal(limiter.hit('b').allowed, true, '別的鍵各算各的');
  t += 7499;
  assert.deepEqual(limiter.hit('a'), { allowed: false, remaining: 0, retryAfterSec: 1 });
  t += 1;
  // 視窗從第一次請求起算 10 秒整；新的視窗從這一次請求開始。
  assert.deepEqual(limiter.hit('a'), { allowed: true, remaining: 2, retryAfterSec: 10 });
  // 固定視窗的已知性質：視窗交界前後可以連續打出接近兩倍上限的請求。
});

test('createRateLimiter：被擋下的請求不會延長視窗，也不會讓計數繼續增加', () => {
  let t = 0;
  const limiter = createRateLimiter({ limit: 2, windowMs: 1000, maxKeys: 10, now: () => t });
  limiter.hit('a');
  limiter.hit('a');
  for (let i = 0; i < 1000; i++) {
    t = 999;
    assert.equal(limiter.hit('a').allowed, false);
  }
  t = 1000;
  assert.equal(limiter.hit('a').allowed, true);
});

test('createRateLimiter：系統時鐘往回調之後，不會把人擋住整段倒退的時間', () => {
  let t = 10_000_000;
  const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, maxKeys: 100, now: () => t });
  limiter.hit('old'); // 倒退前建立的項目，排在表的最前面
  t -= 3_600_000; // 時鐘往回調一小時
  limiter.hit('b');
  limiter.hit('b');
  assert.equal(limiter.hit('b').allowed, false);
  t += 59_999;
  assert.equal(limiter.hit('b').allowed, false, '視窗還沒結束');
  t += 1;
  // 'old' 的到期時間還在一小時後，擋住了 sweep()；'b' 仍然要在自己的視窗結束時恢復。
  assert.deepEqual(limiter.hit('b'), { allowed: true, remaining: 1, retryAfterSec: 60 });
  // 倒退前的鍵：到期時間晚得不合理，直接重新計數，不會等一小時。
  assert.deepEqual(limiter.hit('old'), { allowed: true, remaining: 1, retryAfterSec: 60 });
  // 不合理的項目也會被清掉，不會一直佔著位置。
  limiter.hit('stuck');
  t -= 3_600_000;
  limiter.hit('c');
  assert.equal(limiter.size, 1);
});

test('createApp：沒有 db、config、passwords 或 clientIp 時在組裝階段就丟錯', () => {
  const config = loadConfig({});
  assert.throws(() => createApp({ config }), /deps\.db is required/);
  assert.throws(() => createApp({ config, db: null }), /deps\.db is required/);
  assert.throws(() => createApp({ db: { get() {} } }), /deps\.config is required/);
  const db = { get() {} };
  const passwords = createTestPasswords();
  assert.throws(() => createApp({ config, db, clientIp: () => '127.0.0.1' }), /deps\.passwords is required/);
  // 沒有預設的 IP：給固定值的話，所有人會共用同一組登入失敗計數。
  assert.throws(() => createApp({ config, db, passwords }), /deps\.clientIp is required/);
});

test('handler 自己丟出的 401 也帶 WWW-Authenticate，和認證中介層回的完全相同', async () => {
  const { app, call } = await createTestApp({ openRoutes: ['GET /api/_test/open-needs-member'] });
  app.get('/api/_test/open-needs-member', (c) => c.json({ id: requireMember(c).id }));
  const fromHandler = await call('GET', '/api/_test/open-needs-member');
  const fromMiddleware = await call('GET', '/api/me');
  assert.equal(fromHandler.status, 401);
  assert.equal(fromHandler.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual([...fromHandler.headers.entries()].sort(), [...fromMiddleware.headers.entries()].sort());
  assert.equal(fromHandler.text, fromMiddleware.text);
});

test('createRateLimiter：參數與鍵不合法就丟錯', () => {
  const ok = { limit: 1, windowMs: 1, maxKeys: 1 };
  for (const bad of [{ limit: 0 }, { limit: 1.5 }, { windowMs: -1 }, { maxKeys: 0 }, { maxKeys: Infinity }, { limit: '5' }]) {
    assert.throws(() => createRateLimiter({ ...ok, ...bad }), RangeError, JSON.stringify(bad));
  }
  const limiter = createRateLimiter(ok);
  for (const key of ['', undefined, null, 5]) assert.throws(() => limiter.hit(key), TypeError, String(key));
});

test('SPEC §14.2 的數字：每位成員每分鐘 120 次', () => {
  assert.equal(MEMBER_RATE_LIMIT.limit, 120);
  assert.equal(MEMBER_RATE_LIMIT.windowMs, 60_000);
});
