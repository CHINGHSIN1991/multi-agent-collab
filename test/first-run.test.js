// 新站的第一位管理員：一次性設定碼、ADMIN_PASSWORD 建立的初始帳號與強制改帳密。
// 前半不開埠；後半真的啟動伺服器，對應 plan/day-05-password-first-run.md 的驗收標準。
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { FirstRunError, SETUP_CODE_TTL_MS, prepareFirstRun } from '../src/auth/first-run.js';
import { MUST_CHANGE_ALLOWED } from '../src/auth/credentials.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { hashToken } from '../src/auth/tokens.js';
import { createTestApp, makeTempDir, seedAi, seedHuman, startServer } from './helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const NEW_PASSWORD = 'another-long-passphrase-42';
const T0 = 1_800_000_000_000;

/** 一個全新的站，已經做完啟動時的準備。env 裡有 ADMIN_PASSWORD 就會建立 admin，否則拿到設定碼。 */
async function freshSite(env = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ env, now: () => clock.t });
  const prepare = () => prepareFirstRun({ db: ctx.db, config: ctx.config, passwords: ctx.passwords, now: () => clock.t });
  const firstRun = await prepare();
  const firstAdmin = (body) => ctx.call('POST', '/api/setup/first-admin', { body });
  const login = (username, password, ip = '10.0.0.1') =>
    ctx.call('POST', '/api/auth/password', { body: { username, password }, headers: { 'x-test-ip': ip } });
  return { ...ctx, clock, firstRun, prepare, firstAdmin, login };
}

// ── 設定碼 ──────────────────────────────────────────────────────────────────

test('全新的資料庫：產生設定碼，資料庫只存雜湊，不建立任何帳號', async () => {
  const { firstRun, db } = await freshSite();
  assert.equal(firstRun.kind, 'setup-code');
  assert.match(firstRun.code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(firstRun.expiresAt, T0 + SETUP_CODE_TTL_MS);
  assert.equal(SETUP_CODE_TTL_MS, 15 * 60_000);
  const settings = await db.all('SELECT key, value FROM app_settings');
  assert.equal(settings.length, 1);
  assert.deepEqual(JSON.parse(settings[0].value), { hash: await hashToken(firstRun.code), expiresAt: firstRun.expiresAt });
  assert.ok(!JSON.stringify(settings).includes(firstRun.code));
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 0);
});

test('驗收：用設定碼建立管理員後可以登入；設定碼用過一次就失效', async () => {
  const { firstRun, firstAdmin, login, call, db } = await freshSite();
  const created = await firstAdmin({ code: firstRun.code, username: 'Alice.Admin', password: PASSWORD });
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.body).sort(), ['id', 'username']);
  assert.equal(created.body.username, 'alice.admin'); // 存小寫
  assert.equal(created.headers.get('cache-control'), 'no-store');

  const session = await login('alice.admin', PASSWORD);
  assert.equal(session.status, 200);
  assert.equal(session.body.mustChangeCredentials, false);
  const me = await call('GET', '/api/me', { token: session.body.token });
  assert.deepEqual(
    { id: me.body.id, kind: me.body.kind, name: me.body.name, isAdmin: me.body.isAdmin, mustChangeCredentials: me.body.mustChangeCredentials },
    { id: created.body.id, kind: 'human', name: 'alice.admin', isAdmin: true, mustChangeCredentials: false },
  );
  assert.match(me.body.code, /^[A-HJ-NP-Z2-9]{4}$/);
  assert.equal((await call('GET', '/api/_test/admin-only', { token: session.body.token })).status, 200);

  // 驗收：密碼欄位以 scrypt$ 開頭。設定碼已經從資料庫刪掉。
  assert.match((await db.get('SELECT pwd_hash FROM credentials')).pwd_hash, /^scrypt\$/);
  assert.equal((await db.get('SELECT count(*) AS n FROM app_settings')).n, 0);
  const audit = await db.get("SELECT actor_id, target, ip, result FROM audit_log WHERE event = 'setup.first_admin'");
  assert.deepEqual({ ...audit }, { actor_id: null, target: created.body.id, ip: '127.0.0.1', result: 'ok' });

  const again = await firstAdmin({ code: firstRun.code, username: 'second.admin', password: PASSWORD });
  assert.equal(again.status, 403);
  assert.equal((await db.get("SELECT count(*) AS n FROM participants WHERE kind = 'human'")).n, 1);
});

test('驗收：設定碼過了 15 分鐘就失效', async () => {
  const { firstRun, firstAdmin, clock, db } = await freshSite();
  clock.t = T0 + SETUP_CODE_TTL_MS;
  assert.equal((await firstAdmin({ code: firstRun.code, username: 'alice', password: PASSWORD })).status, 403);
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 0);
  // 對照組：差 1 毫秒還沒過期時，同一個請求會成功。
  clock.t = T0 + SETUP_CODE_TTL_MS - 1;
  assert.equal((await firstAdmin({ code: firstRun.code, username: 'alice', password: PASSWORD })).status, 201);
});

test('重新啟動會換一組新的設定碼，舊的失效', async () => {
  const { firstRun, prepare, firstAdmin, db } = await freshSite();
  const second = await prepare();
  assert.equal(second.kind, 'setup-code');
  assert.notEqual(second.code, firstRun.code);
  assert.equal((await db.get('SELECT count(*) AS n FROM app_settings')).n, 1);
  assert.equal((await firstAdmin({ code: firstRun.code, username: 'alice', password: PASSWORD })).status, 403);
  assert.equal((await firstAdmin({ code: second.code, username: 'alice', password: PASSWORD })).status, 201);
  // 已經有人類成員：之後的啟動什麼都不做。
  assert.deepEqual(await prepare(), { kind: 'ready' });
  assert.equal((await db.get('SELECT count(*) AS n FROM app_settings')).n, 0);
});

test('帳號或密碼不合規則：400，而且不會用掉設定碼', async () => {
  const { firstRun, firstAdmin, db } = await freshSite();
  const { code } = firstRun;
  const cases = [
    [{ code, username: 'admin', password: PASSWORD }, 'USERNAME_RESERVED', undefined],
    [{ code, username: 'ADMIN', password: PASSWORD }, 'USERNAME_RESERVED', undefined],
    [{ code, username: 'abc', password: PASSWORD }, 'INVALID_USERNAME', undefined],
    [{ code, username: 'has space', password: PASSWORD }, 'INVALID_USERNAME', undefined],
    [{ code, password: PASSWORD }, 'INVALID_USERNAME', undefined],
    [{ code, username: 'alice', password: 'short' }, 'WEAK_PASSWORD', 'too_short'],
    [{ code, username: 'alice', password: 'admin' }, 'WEAK_PASSWORD', 'too_short'],
    [{ code, username: 'alice' }, 'WEAK_PASSWORD', 'too_short'],
    [{ code, username: 'alice', password: 'x'.repeat(129) }, 'WEAK_PASSWORD', 'too_long'],
    [{ code, username: 'alice', password: '1qaz2wsx3edc' }, 'WEAK_PASSWORD', 'common'],
    [{ code, username: 'alice.the.admin', password: 'Alice.The.Admin' }, 'WEAK_PASSWORD', 'same_as_username'],
  ];
  for (const [body, errorCode, reason] of cases) {
    const res = await firstAdmin(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, errorCode);
    assert.equal(res.body.error.reason, reason);
  }
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 0);
  assert.equal((await firstAdmin({ code, username: 'alice', password: PASSWORD })).status, 201);
});

test('同時送兩個帶著同一組設定碼的請求：只建立一位管理員', async () => {
  const { firstRun, firstAdmin, db } = await freshSite();
  const results = await Promise.all([
    firstAdmin({ code: firstRun.code, username: 'alice', password: PASSWORD }),
    firstAdmin({ code: firstRun.code, username: 'mallory', password: PASSWORD }),
    firstAdmin({ code: firstRun.code, username: 'alice', password: PASSWORD }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 403, 403]);
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 1);
  assert.equal((await db.get('SELECT count(*) AS n FROM credentials')).n, 1);
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'setup.first_admin'")).n, 1);
  const winner = results.find((r) => r.status === 201);
  assert.equal((await db.get('SELECT username FROM credentials')).username, winner.body.username);
});

// ── ADMIN_PASSWORD ──────────────────────────────────────────────────────────

test('ADMIN_PASSWORD 是 admin 或少於 12 碼：設定階段就拒絕，訊息裡沒有密碼本身', () => {
  for (const value of ['admin', 'Sh0rt-s3cr!', 'x'.repeat(11), 'y'.repeat(129)]) {
    assert.throws(
      () => loadConfig({ ADMIN_PASSWORD: value }),
      (err) => err instanceof ConfigError && /ADMIN_PASSWORD/.test(err.message) && !err.message.includes(value),
      value,
    );
  }
  assert.equal(loadConfig({}).adminPassword, null);
  assert.equal(loadConfig({ ADMIN_PASSWORD: '' }).adminPassword, null);
  assert.equal(loadConfig({ ADMIN_PASSWORD: PASSWORD }).adminPassword, PASSWORD);
});

test('ADMIN_PASSWORD 在常見密碼清單裡：啟動時拒絕，不建立帳號，訊息裡沒有密碼本身', async () => {
  const ctx = await createTestApp({ env: { ADMIN_PASSWORD: '1qaz2wsx3edc' } });
  await assert.rejects(
    () => prepareFirstRun({ db: ctx.db, config: ctx.config, passwords: ctx.passwords }),
    (err) => err instanceof FirstRunError && /ADMIN_PASSWORD/.test(err.message) && !err.message.includes('1qaz2wsx3edc'),
  );
  assert.equal((await ctx.db.get('SELECT count(*) AS n FROM participants')).n, 0);
});

test('設了 ADMIN_PASSWORD 的新站：建立帳號 admin，登入後只能看自己與改帳密', async () => {
  const { firstRun, login, call, db, prepare } = await freshSite({ ADMIN_PASSWORD: PASSWORD });
  assert.deepEqual(firstRun, { kind: 'admin-created' });
  assert.equal((await db.get('SELECT count(*) AS n FROM app_settings')).n, 0, '沒有設定碼');
  assert.match((await db.get('SELECT pwd_hash FROM credentials WHERE username = ?', ['admin'])).pwd_hash, /^scrypt\$/);
  assert.deepEqual(await prepare(), { kind: 'ready' }, '第二次啟動不會再建一次');

  const session = await login('admin', PASSWORD);
  assert.equal(session.status, 200);
  assert.equal(session.body.mustChangeCredentials, true);
  const token = session.body.token;

  const me = await call('GET', '/api/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.body.mustChangeCredentials, true);
  assert.equal(me.body.isAdmin, true);
  // 其他的路由（包括管理員專用的、不存在的）一律 403。
  for (const [method, path] of [['GET', '/api/_test/whoami'], ['GET', '/api/_test/admin-only'], ['GET', '/api/_test/human-only'], ['GET', '/api/nope'], ['POST', '/api/me']]) {
    const res = await call(method, path, { token, body: method === 'POST' ? {} : undefined });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.deepEqual(res.body, { error: { code: 'MUST_CHANGE_CREDENTIALS', message: 'Change the initial username and password first' } });
  }
  assert.deepEqual([...MUST_CHANGE_ALLOWED], ['GET /api/me', 'POST /api/me/credentials', 'POST /api/auth/logout']);
  // 公開路由不受影響；沒登入的人看到的還是 401。
  assert.equal((await call('GET', '/api/health', { token })).status, 200);
  assert.equal((await call('GET', '/api/_test/whoami')).status, 401);
});

test('改掉初始帳密：要現在的密碼、新帳號不能是 admin、新密碼要合規則；改完後恢復正常', async () => {
  const { login, call, db } = await freshSite({ ADMIN_PASSWORD: PASSWORD });
  const first = (await login('admin', PASSWORD)).body.token;
  const other = (await login('admin', PASSWORD, '10.0.0.2')).body.token; // 另一台用初始密碼登入的裝置
  const change = (body, token = first) => call('POST', '/api/me/credentials', { token, body });

  const rejected = [
    [{ currentPassword: PASSWORD, username: 'root.admin' }, 400, 'BAD_REQUEST'],
    [{ username: 'root.admin', password: NEW_PASSWORD }, 400, 'BAD_REQUEST'],
    [{ currentPassword: PASSWORD, username: 'admin', password: NEW_PASSWORD }, 400, 'USERNAME_RESERVED'],
    [{ currentPassword: PASSWORD, username: 'x', password: NEW_PASSWORD }, 400, 'INVALID_USERNAME'],
    [{ currentPassword: PASSWORD, username: 'root.admin', password: PASSWORD }, 400, 'WEAK_PASSWORD'], // 沒有換
    [{ currentPassword: PASSWORD, username: 'root.admin', password: 'tooshort' }, 400, 'WEAK_PASSWORD'],
    [{ currentPassword: PASSWORD, username: 'root.admin', password: '1qaz2wsx3edc' }, 400, 'WEAK_PASSWORD'],
    [{ currentPassword: 'not-the-password-1', username: 'root.admin', password: NEW_PASSWORD }, 403, 'WRONG_PASSWORD'],
    [{ currentPassword: 'x'.repeat(5000), username: 'root.admin', password: NEW_PASSWORD }, 403, 'WRONG_PASSWORD'],
  ];
  for (const [body, status, code] of rejected) {
    const res = await change(body);
    assert.equal(res.status, status, JSON.stringify(body).slice(0, 120));
    assert.equal(res.body.error.code, code);
  }
  assert.equal((await change({ currentPassword: PASSWORD, username: 'root.admin', password: PASSWORD })).body.error.reason, 'unchanged');
  assert.equal((await db.get('SELECT username FROM credentials')).username, 'admin', '被拒絕的請求什麼都沒改');

  const ok = await change({ currentPassword: PASSWORD, username: 'Root.Admin', password: NEW_PASSWORD });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true, username: 'root.admin' });

  // 這一台恢復正常，另一台被登出。
  assert.equal((await call('GET', '/api/_test/admin-only', { token: first })).status, 200);
  assert.equal((await call('GET', '/api/me', { token: first })).body.mustChangeCredentials, false);
  assert.equal((await call('GET', '/api/me', { token: other })).status, 401);
  // 舊的帳號與密碼都不能用了。
  assert.equal((await login('admin', PASSWORD, '10.0.1.1')).status, 401);
  assert.equal((await login('root.admin', PASSWORD, '10.0.1.2')).status, 401);
  const relogin = await login('root.admin', NEW_PASSWORD, '10.0.1.3');
  assert.equal(relogin.status, 200);
  assert.equal(relogin.body.mustChangeCredentials, false);
  // 這個端點只給還在用初始帳號的人用。
  assert.equal((await change({ currentPassword: NEW_PASSWORD, username: 'again.admin', password: PASSWORD })).status, 409);
  const audit = await db.get("SELECT actor_id, target, result FROM audit_log WHERE event = 'password.change'");
  assert.deepEqual({ ...audit }, { actor_id: (await call('GET', '/api/me', { token: first })).body.id, target: 'root.admin', result: 'ok' });
  assert.ok(!JSON.stringify(await db.all('SELECT * FROM audit_log')).includes(NEW_PASSWORD));
});

test('POST /api/me/credentials：一般成員回 409，AI 回 403，沒登入回 401；新帳號被別人用了回 409', async () => {
  const { login, call, db, passwords } = await freshSite({ ADMIN_PASSWORD: PASSWORD });
  const human = await seedHuman(db, { name: 'Bob', expiresAt: T0 + 3_600_000 });
  await db.run('INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?, ?, ?, ?)', [human.id, 'bob.b', await passwords.hasher.hash(PASSWORD), T0]);
  const ai = await seedAi(db, { ownerId: human.id });
  const body = { currentPassword: PASSWORD, username: 'someone.new', password: NEW_PASSWORD };
  assert.equal((await call('POST', '/api/me/credentials', { body })).status, 401);
  const asHuman = await call('POST', '/api/me/credentials', { token: human.token, body });
  assert.equal(asHuman.status, 409);
  assert.equal(asHuman.body.error.code, 'NOT_REQUIRED');
  const asAi = await call('POST', '/api/me/credentials', { token: ai.token, body });
  assert.equal(asAi.status, 403);
  assert.equal(asAi.body.error.code, 'HUMAN_ONLY');

  const token = (await login('admin', PASSWORD)).body.token;
  const taken = await call('POST', '/api/me/credentials', { token, body: { ...body, username: 'Bob.B' } });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, 'USERNAME_TAKEN');
  assert.equal((await call('GET', '/api/me', { token })).body.mustChangeCredentials, true);
});

// ── 真的啟動伺服器 ──────────────────────────────────────────────────────────

const post = (origin, path, body) =>
  fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('驗收：全新的資料夾啟動後終端機印出設定連結，用它建立管理員後可以登入；重新啟動不再印', async () => {
  const dataDir = makeTempDir('aigile-first-run-');
  let server = await startServer({ DATA_DIR: dataDir });
  try {
    const link = server.stdout().match(/^\[setup\] {3}(http:\/\/127\.0\.0\.1:(\d+)\/setup#code=([A-Za-z0-9_-]{43}))$/m);
    assert.ok(link, server.stdout());
    assert.equal(Number(link[2]), server.port);
    assert.ok(server.stdout().indexOf('[setup]') < server.stdout().indexOf('listening on'), '連結印在 listening 之前');
    assert.ok(!server.stderr().includes(link[3]));
    const code = link[3];

    // 這時還沒有任何帳號：admin／admin 進不來，健康檢查看不出這個站還沒設定。
    assert.equal((await post(server.origin, '/api/auth/password', { username: 'admin', password: 'admin' })).status, 401);
    assert.equal(await (await fetch(`${server.origin}/api/health`)).text(), '{"ok":true}');
    // 連結指到的頁面由單頁應用處理；# 後面的設定碼不會送到伺服器。
    assert.equal((await fetch(`${server.origin}/setup`)).status, 200);

    assert.equal((await post(server.origin, '/api/setup/first-admin', { username: 'alice', password: PASSWORD })).status, 403);
    const created = await post(server.origin, '/api/setup/first-admin', { code, username: 'alice', password: PASSWORD });
    assert.equal(created.status, 201);
    assert.equal((await post(server.origin, '/api/setup/first-admin', { code, username: 'bob.b', password: PASSWORD })).status, 403);

    // 真的伺服器用的是現行參數（N=2^17）與連線的位址。
    const session = await post(server.origin, '/api/auth/password', { username: 'alice', password: PASSWORD });
    assert.equal(session.status, 200);
    const { token } = await session.json();
    const me = await (await fetch(`${server.origin}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.deepEqual({ name: me.name, isAdmin: me.isAdmin, mustChangeCredentials: me.mustChangeCredentials }, { name: 'alice', isAdmin: true, mustChangeCredentials: false });
    assert.equal((await post(server.origin, '/api/auth/password', { username: 'alice', password: 'wrong-horse-battery-99' })).status, 401);

    await server.stop('SIGTERM');
    server = await startServer({ DATA_DIR: dataDir });
    assert.ok(!server.stdout().includes('[setup]'), server.stdout());
    assert.equal((await post(server.origin, '/api/auth/password', { username: 'alice', password: PASSWORD })).status, 200);
  } finally {
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ADMIN_PASSWORD 太弱：拒絕啟動（結束代碼 1），輸出裡沒有密碼本身', async () => {
  for (const [value, pattern] of [['Sh0rt-s3cr!', /^\[config\] ADMIN_PASSWORD must be 12 to 128 characters/m], ['1qaz2wsx3edc', /^\[setup\] ADMIN_PASSWORD is not acceptable \(common\)/m]]) {
    await assert.rejects(
      // 萬一真的啟動了，先把它停掉再讓斷言失敗，不留下子程序。
      () => startServer({ ADMIN_PASSWORD: value }).then((server) => server.stop()),
      (err) => {
        assert.equal(err.exitCode, 1, value);
        assert.match(err.stderr, pattern);
        assert.ok(!err.stderr.includes(value) && !err.stdout.includes(value), '密碼被印出來了');
        assert.ok(!err.stdout.includes('listening on'));
        return true;
      },
    );
  }
});

test('設了合格的 ADMIN_PASSWORD：啟動時建立 admin 並印出提示，不印設定連結；登入後被要求改帳密', async () => {
  const server = await startServer({ ADMIN_PASSWORD: PASSWORD });
  try {
    assert.match(server.stdout(), /^\[setup\] created the account "admin" from ADMIN_PASSWORD\./m);
    assert.ok(!server.stdout().includes('#code=') && !server.stdout().includes(PASSWORD) && !server.stderr().includes(PASSWORD));
    assert.equal((await post(server.origin, '/api/auth/password', { username: 'admin', password: 'admin' })).status, 401);
    const session = await (await post(server.origin, '/api/auth/password', { username: 'admin', password: PASSWORD })).json();
    assert.equal(session.mustChangeCredentials, true);
    const headers = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
    assert.equal((await fetch(`${server.origin}/api/_test/whoami`, { headers })).status, 403);
    const changed = await fetch(`${server.origin}/api/me/credentials`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ currentPassword: PASSWORD, username: 'root.admin', password: NEW_PASSWORD }),
    });
    assert.equal(changed.status, 200);
    assert.equal((await fetch(`${server.origin}/api/_test/whoami`, { headers })).status, 200);
  } finally {
    await server.stop();
  }
});
