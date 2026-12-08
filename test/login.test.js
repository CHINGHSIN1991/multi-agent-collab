// 帳號密碼登入與失敗次數的節流。濫用情境在 test/abuse/login.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginThrottle, LOGIN_THROTTLE } from '../src/auth/login-throttle.js';
import { hashToken } from '../src/auth/tokens.js';
import { createTestApp, createTestDb, seedCredentials, seedHuman } from './helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const WRONG = 'wrong-horse-battery-99';
const T0 = 1_800_000_000_000;

/** 建立一個 app，裡面有一位帳號是 alice 的成員。now 由回傳的 clock 控制。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  const alice = await seedHuman(ctx.db, { name: 'Alice', at: T0 });
  await seedCredentials(ctx.db, ctx.passwords, { participantId: alice.id, username: 'alice', password: PASSWORD });
  const login = (username, password, ip = '10.0.0.1') =>
    ctx.call('POST', '/api/auth/password', { body: { username, password }, headers: { 'x-test-ip': ip } });
  return { ...ctx, clock, alice, login };
}

// ── 登入 ────────────────────────────────────────────────────────────────────

test('帳號密碼正確：發一組裝置登入，拿它呼叫 GET /api/me 回 200', async () => {
  const { login, call, db, alice } = await setup();
  const res = await login('alice', PASSWORD);
  assert.equal(res.status, 200);
  assert.match(res.body.token, /^dv_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(res.body).sort(), ['absoluteExpiresAt', 'expiresAt', 'member', 'mustChangeCredentials', 'token', 'totpRequired']);
  assert.deepEqual(res.body.member, { id: alice.id, name: 'Alice', isAdmin: false });
  assert.equal(res.body.mustChangeCredentials, false);
  assert.equal(res.body.expiresAt, T0 + 720 * 3_600_000); // 閒置期限：HUMAN_TOKEN_TTL_HOURS 預設 720
  assert.equal(res.body.absoluteExpiresAt, T0 + 90 * 24 * 3_600_000); // 絕對期限：HUMAN_TOKEN_MAX_DAYS 預設 90
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const me = await call('GET', '/api/me', { token: res.body.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.id, alice.id);
  assert.equal(me.body.authKind, 'device');

  // 資料庫只有雜湊；整個資料庫裡找不到 Token 原文與密碼原文。
  const device = await db.get('SELECT token_hash, expires_at, revoked_at FROM devices WHERE token_hash = ?', [await hashToken(res.body.token)]);
  assert.deepEqual({ ...device }, { token_hash: await hashToken(res.body.token), expires_at: res.body.expiresAt, revoked_at: null });
  const dump = JSON.stringify([
    await db.all('SELECT * FROM devices'),
    await db.all('SELECT * FROM credentials'),
    await db.all('SELECT * FROM audit_log'),
    await db.all('SELECT * FROM login_fails'),
  ]);
  assert.ok(!dump.includes(res.body.token) && !dump.includes(res.body.token.slice(3)));
  assert.ok(!dump.includes(PASSWORD));
});

test('每次登入發的是不同的裝置；HUMAN_TOKEN_TTL_HOURS 是閒置期限，這麼久沒用就回 401', async () => {
  const { login, call, clock } = await setup({ env: { HUMAN_TOKEN_TTL_HOURS: '2' } });
  const a = await login('alice', PASSWORD);
  const b = await login('alice', PASSWORD);
  assert.notEqual(a.body.token, b.body.token);
  assert.equal(a.body.expiresAt, T0 + 2 * 3_600_000);
  // a 在期限前一毫秒用了一次，期限往後延；b 一直沒用。（延長與絕對期限的細節在 test/devices.test.js。）
  clock.t = T0 + 2 * 3_600_000 - 1;
  assert.equal((await call('GET', '/api/me', { token: a.body.token })).status, 200);
  clock.t = T0 + 2 * 3_600_000;
  assert.equal((await call('GET', '/api/me', { token: a.body.token })).status, 200);
  assert.equal((await call('GET', '/api/me', { token: b.body.token })).status, 401);
  clock.t = T0 + 4 * 3_600_000 - 1;
  assert.equal((await call('GET', '/api/me', { token: a.body.token })).status, 401);
});

test('帳號不分大小寫，密碼分大小寫', async () => {
  const { login } = await setup();
  assert.equal((await login('ALICE', PASSWORD)).status, 200);
  assert.equal((await login('Alice', PASSWORD)).status, 200);
  assert.equal((await login('alice', PASSWORD.toUpperCase())).status, 401);
});

test('密碼錯、帳號不存在、帳號被停用：同一個 401 INVALID_CREDENTIALS', async () => {
  const { login, db, passwords } = await setup();
  const bob = await seedHuman(db, { name: 'Bob', status: 'disabled' });
  await seedCredentials(db, passwords, { participantId: bob.id, username: 'bob.b', password: PASSWORD });

  const wrong = await login('alice', WRONG, '10.0.1.1');
  const missing = await login('nobody', PASSWORD, '10.0.1.2');
  const disabled = await login('bob.b', PASSWORD, '10.0.1.3'); // 密碼是對的
  for (const res of [wrong, missing, disabled]) {
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: { code: 'INVALID_CREDENTIALS', message: 'Incorrect username or password' } });
    assert.deepEqual([...res.headers], [...wrong.headers]);
  }
  assert.equal((await db.get('SELECT count(*) AS n FROM devices WHERE participant_id = ?', [bob.id])).n, 1, '沒有發新的裝置登入');
});

test('少了欄位或型別不對：400，不算一次登入嘗試', async () => {
  const { call, db } = await setup();
  const bodies = [{}, { username: 'alice' }, { password: PASSWORD }, { username: '', password: PASSWORD }, { username: 'alice', password: '' }];
  bodies.push({ username: ['alice'], password: PASSWORD }, { username: 'alice', password: 12345678901234 }, { username: null, password: null });
  for (const body of bodies) {
    const res = await call('POST', '/api/auth/password', { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'BAD_REQUEST');
  }
  assert.equal((await call('POST', '/api/auth/password', { body: 'not json' })).status, 400);
  assert.equal((await db.get('SELECT count(*) AS n FROM login_fails')).n, 0);
  assert.equal((await db.get('SELECT count(*) AS n FROM audit_log')).n, 0);
});

test('每次登入成功與失敗都寫入 audit_log，內容不含密碼', async () => {
  const { login, db, alice } = await setup();
  await login('alice', WRONG, '10.0.2.1');
  await login('nobody', WRONG, '10.0.2.2');
  await login('not a valid username!', WRONG, '10.0.2.3');
  const ok = await login('alice', PASSWORD, '10.0.2.4');
  const rows = (await db.all('SELECT at, event, actor_id, target, ip, result, detail FROM audit_log ORDER BY id')).map((r) => ({ ...r }));
  assert.deepEqual(rows.slice(0, 3), [
    { at: T0, event: 'login.fail', actor_id: null, target: 'alice', ip: '10.0.2.1', result: 'fail', detail: 'wrong_password' },
    // 不存在的「帳號」不記下來：有人會把密碼打在帳號欄，而密碼的格式很可能剛好也是合法的帳號。
    { at: T0, event: 'login.fail', actor_id: null, target: null, ip: '10.0.2.2', result: 'fail', detail: 'no_such_account' },
    { at: T0, event: 'login.fail', actor_id: null, target: null, ip: '10.0.2.3', result: 'fail', detail: 'malformed' },
  ]);
  // 登入成功寫兩筆：發了一台新的裝置（device.new，三種登入方式都有），以及這次密碼登入本身（login.ok）。
  assert.equal(rows.length, 5);
  const deviceId = (await db.get('SELECT id FROM devices WHERE token_hash = ?', [await hashToken(ok.body.token)])).id;
  assert.deepEqual(rows[3], { at: T0, event: 'device.new', actor_id: alice.id, target: deviceId, ip: '10.0.2.4', result: 'ok', detail: 'via password' });
  assert.deepEqual(rows[4], { at: T0, event: 'login.ok', actor_id: alice.id, target: 'alice', ip: '10.0.2.4', result: 'ok', detail: `device ${deviceId}` });
  // 把密碼打在帳號欄：它的格式是合法的帳號，但不會出現在稽核紀錄裡。
  await login(PASSWORD, 'whatever-was-typed-1', '10.0.2.5');
  const dump = JSON.stringify(await db.all('SELECT * FROM audit_log'));
  assert.ok(!dump.includes(WRONG) && !dump.includes(PASSWORD) && !dump.includes(ok.body.token));
});

// ── 同一組帳號＋IP 的遞增等待 ───────────────────────────────────────────────

test('同一組帳號＋IP：前 3 次直接驗，之後每失敗一次等待時間加倍，上限 15 分鐘', async () => {
  const { login, clock } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  for (let i = 1; i <= 3; i++) assert.equal((await login('alice', WRONG)).status, 401, `第 ${i} 次`);

  // 第 3 次之後要等 1 秒，之後是 2、4、8…秒。等待期間回 429，而且密碼對了也一樣。
  const expected = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900, 900];
  for (const [i, waitSec] of expected.entries()) {
    const blocked = await login('alice', i % 2 ? WRONG : PASSWORD);
    assert.equal(blocked.status, 429, `第 ${i + 4} 次之前`);
    assert.equal(blocked.body.error.code, 'TOO_MANY_ATTEMPTS');
    assert.equal(blocked.headers.get('retry-after'), String(waitSec));
    assert.equal(blocked.headers.get('cache-control'), 'no-store');
    // 差 1 毫秒還不行。
    clock.t += waitSec * 1000 - 1;
    assert.equal((await login('alice', WRONG)).status, 429);
    clock.t += 1;
    assert.equal((await login('alice', WRONG)).status, 401, `等了 ${waitSec} 秒之後`);
  }
});

test('被擋下的嘗試不計入帳號＋IP 的計數，也不延長等待時間', async () => {
  const { login, clock, db } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  for (let i = 0; i < 3; i++) await login('alice', WRONG);
  for (let i = 0; i < 5; i++) {
    const res = await login('alice', WRONG);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '1');
  }
  const row = await db.get('SELECT count, locked_until FROM login_fails WHERE key = ?', ['acct:alice|10.0.0.1']);
  assert.deepEqual({ ...row }, { count: 3, locked_until: T0 + 1000 });
  // 它們仍然計入 IP 的計數：3 次被驗的加 5 次被擋下的。
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', ['ip:10.0.0.1'])).count, 8);
  // 到期後的下一次是第 4 次，它之後要等 2 秒，不是更久。
  clock.t += 1000;
  assert.equal((await login('alice', WRONG)).status, 401);
  assert.equal((await login('alice', WRONG)).headers.get('retry-after'), '2');
});

test('登入成功就清掉那一組的計數；等待期滿後用正確的密碼登入也可以', async () => {
  const { login, clock, db } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  await login('alice', WRONG);
  await login('alice', WRONG);
  assert.equal((await login('alice', PASSWORD)).status, 200);
  assert.equal(await db.get('SELECT count FROM login_fails WHERE key = ?', ['acct:alice|10.0.0.1']), null);
  // 重新從頭算：又可以連錯 3 次才開始等。
  for (let i = 0; i < 3; i++) assert.equal((await login('alice', WRONG)).status, 401);
  assert.equal((await login('alice', PASSWORD)).status, 429);
  clock.t += 1000;
  assert.equal((await login('alice', PASSWORD)).status, 200);
  assert.equal((await login('alice', PASSWORD)).status, 200);
});

test('計數以帳號＋IP 為單位：換一個帳號或換一個 IP 都是另一組', async () => {
  const { login, db, passwords } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  const carol = await seedHuman(db, { name: 'Carol' });
  await seedCredentials(db, passwords, { participantId: carol.id, username: 'carol', password: PASSWORD });
  for (let i = 0; i < 4; i++) await login('alice', WRONG, '10.0.3.1');
  assert.equal((await login('alice', PASSWORD, '10.0.3.1')).status, 429);
  assert.equal((await login('alice', PASSWORD, '10.0.3.2')).status, 200, '同帳號、別的 IP');
  assert.equal((await login('carol', PASSWORD, '10.0.3.1')).status, 200, '同 IP、別的帳號');
  // 大小寫不同的寫法是同一個帳號，不能拿來換一組新的計數。
  assert.equal((await login('ALICE', PASSWORD, '10.0.3.1')).status, 429);
});

test('24 小時沒有再嘗試，那一組的計數重新開始', async () => {
  const { login, clock } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  for (let i = 0; i < 3; i++) await login('alice', WRONG);
  clock.t += LOGIN_THROTTLE.forgetAfterMs - 1;
  // 還沒滿 24 小時：這是第 4 次，它之後要等 2 秒。
  assert.equal((await login('alice', WRONG)).status, 401);
  assert.equal((await login('alice', WRONG)).headers.get('retry-after'), '2');
  clock.t += LOGIN_THROTTLE.forgetAfterMs + 1;
  for (let i = 0; i < 3; i++) assert.equal((await login('alice', WRONG)).status, 401, '重新開始後又有 3 次');
  assert.equal((await login('alice', WRONG)).status, 429);
});

// ── 每個 IP 的上限 ──────────────────────────────────────────────────────────

test('同一個 IP 在 10 分鐘內最多嘗試 AUTH_FAIL_LIMIT 次，不分帳號；視窗結束後恢復', async () => {
  const { login, clock } = await setup({ env: { AUTH_FAIL_LIMIT: '5' } });
  for (let i = 0; i < 5; i++) assert.equal((await login(`user${i}`, WRONG)).status, 401);
  const blocked = await login('user5', WRONG);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, 'TOO_MANY_ATTEMPTS');
  assert.equal(blocked.headers.get('retry-after'), '600');
  // 這個 IP 被擋住時，正確的密碼也進不來；別的 IP 不受影響。
  clock.t += 60_000;
  const still = await login('alice', PASSWORD);
  assert.equal(still.status, 429);
  assert.equal(still.headers.get('retry-after'), '540');
  assert.equal((await login('alice', PASSWORD, '10.0.0.2')).status, 200);
  // 視窗是固定的：從這個 IP 的第一次嘗試起算 10 分鐘，被擋下的嘗試不會延長它。
  clock.t = T0 + LOGIN_THROTTLE.ipWindowMs - 1;
  assert.equal((await login('alice', PASSWORD)).status, 429);
  clock.t = T0 + LOGIN_THROTTLE.ipWindowMs;
  assert.equal((await login('alice', PASSWORD)).status, 200);
});

test('登入成功不佔用 IP 的額度：同一個 IP 可以一直成功登入', async () => {
  const { login, db } = await setup({ env: { AUTH_FAIL_LIMIT: '3' } });
  for (let i = 0; i < 10; i++) assert.equal((await login('alice', PASSWORD)).status, 200);
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', ['ip:10.0.0.1'])).count, 0);
  // 失敗的才佔：兩次失敗之後還剩一次。
  await login('alice', WRONG);
  await login('nobody', WRONG);
  assert.equal((await login('alice', PASSWORD)).status, 200);
  await login('nobody', WRONG);
  assert.equal((await login('alice', PASSWORD)).status, 429);
});

// ── 節流本身 ────────────────────────────────────────────────────────────────

test('login_fails 的鍵只有「合法格式的帳號＋IP」與 IP；過期的項目會被清掉', async () => {
  const { login, clock, db } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  await login('x'.repeat(31), WRONG); // 太長，不可能是帳號
  await login("alice' OR '1'='1", WRONG);
  await login('y'.repeat(100_000), WRONG);
  await login('nobody', WRONG);
  const keys = async () => (await db.all('SELECT key FROM login_fails ORDER BY key')).map((r) => r.key);
  assert.deepEqual(await keys(), ['acct:nobody|10.0.0.1', 'ip:10.0.0.1']);

  // 超過 24 小時沒動的項目，在之後任何一次登入嘗試時清掉。
  clock.t += LOGIN_THROTTLE.forgetAfterMs + 60_000;
  await login('alice', WRONG, '10.0.0.9');
  assert.deepEqual(await keys(), ['acct:alice|10.0.0.9', 'ip:10.0.0.9']);
});

test('系統時鐘往回調：不會被擋住整段倒退的時間', async () => {
  const db = await createTestDb();
  const throttle = createLoginThrottle({ db, ipLimit: 3 });
  const attempt = (t) => throttle.reserve({ username: 'alice', ip: '10.0.0.1', t });
  for (let i = 0; i < 6; i++) await attempt(T0);
  assert.equal((await attempt(T0)).allowed, false);
  // 時鐘倒退一天。原本的等待終點比「現在加最長等待」還晚，當成已經到期。
  const earlier = T0 - 24 * 3_600_000;
  assert.equal((await attempt(earlier)).allowed, true);
  await db.close();
});

test('createLoginThrottle.peek：讀得到帳號＋IP 與 IP 的計數', async () => {
  const db = await createTestDb();
  const throttle = createLoginThrottle({ db, ipLimit: 10 });
  await throttle.reserve({ username: 'alice', ip: '10.0.0.1', t: T0 });
  await throttle.reserve({ username: null, ip: '10.0.0.1', t: T0 });
  assert.equal((await throttle.peek({ username: 'alice', ip: '10.0.0.1' })).count, 1);
  assert.equal((await throttle.peek({ ip: '10.0.0.1' })).count, 2);
  assert.equal(await throttle.peek({ username: 'bob', ip: '10.0.0.1' }), null);
  await db.close();
});
