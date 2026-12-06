// 裝置登入：兩個期限、裝置清單、登出、新裝置登入的安全通知。濫用情境在 test/abuse/session.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_TOUCH_INTERVAL_MS, authenticate } from '../src/auth/authenticate.js';
import { deviceLabel } from '../src/auth/devices.js';
import { hashToken } from '../src/auth/tokens.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { createTestApp, seedAi, seedCredentials, seedHuman } from './helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FIREFOX_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';

/** 一個 app，裡面有帳號 alice（還沒有任何裝置以外的登入）。時間由 clock 控制。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  const alice = await seedHuman(ctx.db, { name: 'Alice', at: T0 });
  await seedCredentials(ctx.db, ctx.passwords, { participantId: alice.id, username: 'alice', password: PASSWORD });
  const login = async (userAgent = CHROME_MAC, ip = '10.0.0.1') => {
    const res = await ctx.call('POST', '/api/auth/password', { body: { username: 'alice', password: PASSWORD }, headers: { 'x-test-ip': ip, 'user-agent': userAgent } });
    assert.equal(res.status, 200);
    return res.body;
  };
  const me = (token) => ctx.call('GET', '/api/me', { token });
  const device = async (token) => ({ ...(await ctx.db.get('SELECT * FROM devices WHERE token_hash = ?', [await hashToken(token)])) });
  return { ...ctx, clock, alice, login, me, device };
}

// ── 標籤 ────────────────────────────────────────────────────────────────────

test('deviceLabel：從 User-Agent 猜出「瀏覽器 · 系統」，輸出只會是固定的幾個字', () => {
  const cases = [
    [CHROME_MAC, 'Chrome · macOS'],
    [FIREFOX_WIN, 'Firefox · Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 'Safari · macOS'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', 'Edge · Windows'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', 'Safari · iOS'],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', 'Chrome · Android'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 'Firefox · Linux'],
    ['curl/8.7.1', ''],
    ['', ''],
    [undefined, ''],
    [null, ''],
  ];
  for (const [ua, expected] of cases) assert.equal(deviceLabel(ua), expected, String(ua));
  // 標頭是對方可以任意填的：原文裡的東西不會出現在標籤裡。
  for (const hostile of ['<script>alert(1)</script> Chrome/1 Windows', 'Chrome/1‮evil Windows', `Chrome/1 ${'x'.repeat(100_000)} Windows`]) {
    assert.match(deviceLabel(hostile), /^(Chrome|Chrome · Windows)$/);
  }
});

// ── 兩個期限 ────────────────────────────────────────────────────────────────

test('閒置期限：使用中會往後延；沒用滿 30 天就回 401', async () => {
  const { login, me, device, clock } = await setup();
  const used = await login();
  const idle = await login();
  assert.equal(used.expiresAt, T0 + 30 * DAY);

  clock.t = T0 + 29 * DAY;
  assert.equal((await me(used.token)).status, 200);
  assert.equal((await device(used.token)).expires_at, T0 + 59 * DAY, '期限延到「現在＋30 天」');
  assert.equal((await device(idle.token)).expires_at, T0 + 30 * DAY, '沒用的那一台不變');

  clock.t = T0 + 30 * DAY;
  assert.equal((await me(used.token)).status, 200, '原本的期限已經過了，但中間用過');
  assert.equal((await me(idle.token)).status, 401, '30 天沒用');
});

test('絕對期限：每天都用，滿 90 天還是回 401；閒置期限不會延過它', async () => {
  const { login, me, device, clock } = await setup();
  const session = await login();
  assert.equal(session.absoluteExpiresAt, T0 + 90 * DAY);
  for (let day = 1; day <= 89; day++) {
    clock.t = T0 + day * DAY;
    assert.equal((await me(session.token)).status, 200, `第 ${day} 天`);
  }
  // 第 89 天用過之後，「現在＋30 天」是第 119 天，但存進去的是第 90 天。
  assert.equal((await device(session.token)).expires_at, T0 + 90 * DAY);
  clock.t = T0 + 90 * DAY - 1;
  assert.equal((await me(session.token)).status, 200);
  clock.t = T0 + 90 * DAY;
  assert.equal((await me(session.token)).status, 401);
});

test('HUMAN_TOKEN_TTL_HOURS 與 HUMAN_TOKEN_MAX_DAYS 決定兩個期限；閒置期限不能比絕對期限長', async () => {
  const { login, me, clock } = await setup({ env: { HUMAN_TOKEN_TTL_HOURS: '48', HUMAN_TOKEN_MAX_DAYS: '3' } });
  const session = await login();
  assert.equal(session.expiresAt, T0 + 2 * DAY);
  assert.equal(session.absoluteExpiresAt, T0 + 3 * DAY);
  clock.t = T0 + 2 * DAY - 1;
  assert.equal((await me(session.token)).status, 200);
  clock.t = T0 + 3 * DAY - 1;
  assert.equal((await me(session.token)).status, 200);
  clock.t = T0 + 3 * DAY;
  assert.equal((await me(session.token)).status, 401);

  assert.throws(() => loadConfig({ HUMAN_TOKEN_TTL_HOURS: '49', HUMAN_TOKEN_MAX_DAYS: '2' }), ConfigError);
  // 只設了閒置期限、沒聽過絕對期限的舊設定：訊息裡直接說兩個變數各要改成多少。
  assert.throws(() => loadConfig({ HUMAN_TOKEN_TTL_HOURS: '4320' }), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /HUMAN_TOKEN_MAX_DAYS to 180 or more/);
    assert.match(err.message, /HUMAN_TOKEN_TTL_HOURS to 2160 or less/);
    return true;
  });
  assert.equal(loadConfig({ HUMAN_TOKEN_TTL_HOURS: '4320', HUMAN_TOKEN_MAX_DAYS: '180' }).humanTokenTtlHours, 4320);
  assert.equal(loadConfig({ HUMAN_TOKEN_TTL_HOURS: '48', HUMAN_TOKEN_MAX_DAYS: '2' }).humanTokenMaxDays, 2);
  assert.throws(() => loadConfig({ HUMAN_TOKEN_MAX_DAYS: '0' }), ConfigError);
  assert.equal(loadConfig({}).humanTokenMaxDays, 90);
});

test('last_used_at 最多每 60 秒寫一次', async () => {
  const { login, me, device, clock } = await setup();
  const { token } = await login();
  assert.equal((await device(token)).last_used_at, T0);

  clock.t = T0 + DEVICE_TOUCH_INTERVAL_MS - 1;
  for (let i = 0; i < 5; i++) await me(token);
  assert.equal((await device(token)).last_used_at, T0, '不到 60 秒，不寫');

  clock.t = T0 + DEVICE_TOUCH_INTERVAL_MS;
  await me(token);
  assert.equal((await device(token)).last_used_at, T0 + DEVICE_TOUCH_INTERVAL_MS);
  assert.equal((await device(token)).expires_at, T0 + DEVICE_TOUCH_INTERVAL_MS + 30 * DAY);

  // 時鐘倒退：不把時間往回寫，請求照常通過。
  clock.t = T0 + 1000;
  assert.equal((await me(token)).status, 200);
  assert.equal((await device(token)).last_used_at, T0 + DEVICE_TOUCH_INTERVAL_MS);
});

test('authenticate() 沒有給期限就在組裝時失敗，不會變成「沒有期限」', () => {
  const db = { get: async () => null };
  assert.throws(() => authenticate({ db, openRoutes: [] }), /deviceLifetime is required/);
  assert.throws(() => authenticate({ db, openRoutes: [], deviceLifetime: { idleMs: 1 } }), /deviceLifetime is required/);
  assert.equal(typeof authenticate({ db, openRoutes: [], deviceLifetime: { idleMs: 1, maxAgeMs: 2 } }), 'function');
});

// ── 清單與登出 ──────────────────────────────────────────────────────────────

test('驗收：裝置清單顯示兩台，可以從一台登出另一台', async () => {
  const { login, me, call, clock } = await setup();
  const laptop = await login(CHROME_MAC);
  clock.t = T0 + 5000;
  const phone = await login(FIREFOX_WIN);

  const list = await call('GET', '/api/devices', { token: laptop.token });
  assert.equal(list.status, 200);
  // seedHuman() 也替 Alice 建了一台（沒有標籤），所以一共三台；這裡看登入發的兩台。
  const mine = list.body.devices.filter((d) => d.label !== '');
  assert.deepEqual(
    mine.map((d) => ({ label: d.label, createdAt: d.createdAt, current: d.current })),
    [
      { label: 'Firefox · Windows', createdAt: T0 + 5000, current: false },
      { label: 'Chrome · macOS', createdAt: T0, current: true },
    ],
  );
  assert.deepEqual(Object.keys(mine[0]).sort(), ['absoluteExpiresAt', 'createdAt', 'current', 'expiresAt', 'id', 'label', 'lastUsedAt']);
  assert.equal(mine[0].expiresAt, T0 + 5000 + 30 * DAY);
  assert.equal(mine[0].absoluteExpiresAt, T0 + 5000 + 90 * DAY);
  assert.ok(!JSON.stringify(list.body).includes(phone.token.slice(3)), '清單裡沒有 Token');

  assert.equal((await me(phone.token)).status, 200, '對照組：登出前可以用');
  const out = await call('POST', `/api/devices/${mine[0].id}/logout`, { token: laptop.token });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true });
  assert.equal((await me(phone.token)).status, 401);
  assert.equal((await me(laptop.token)).status, 200, '自己這一台不受影響');

  const after = await call('GET', '/api/devices', { token: laptop.token });
  assert.deepEqual(after.body.devices.filter((d) => d.label !== '').map((d) => d.label), ['Chrome · macOS']);
});

test('裝置清單只有自己的、還有效的裝置', async () => {
  const { login, call, db, clock, alice } = await setup();
  const bob = await seedHuman(db, { name: 'Bob', at: T0 });
  const session = await login();
  await seedHuman(db, { name: 'Carol', at: T0 });
  // Alice 另外有：一台已登出的、一台閒置過期的、一台超過絕對期限的。
  const insert = 'INSERT INTO devices (id, participant_id, token_hash, label, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
  await db.run(insert, ['dev_revoked', alice.id, 'h1', 'revoked', T0, T0, T0 + 30 * DAY, T0]);
  await db.run(insert, ['dev_idle', alice.id, 'h2', 'idle', T0 - 40 * DAY, T0 - 31 * DAY, T0 - DAY, null]);
  await db.run(insert, ['dev_old', alice.id, 'h3', 'old', T0 - 91 * DAY, T0, T0 + 30 * DAY, null]);

  clock.t = T0 + 1;
  const list = await call('GET', '/api/devices', { token: session.token });
  assert.deepEqual(list.body.devices.map((d) => d.id).sort(), [alice.deviceId, (await db.get('SELECT id FROM devices WHERE label = ?', ['Chrome · macOS'])).id].sort());
  const bobs = await call('GET', '/api/devices', { token: bob.token });
  assert.deepEqual(bobs.body.devices.map((d) => d.id), [bob.deviceId]);
});

test('登出別人的裝置、不存在的裝置、已經登出的裝置：同一個 404，而且什麼都沒改', async () => {
  const { login, me, call, db } = await setup();
  const bob = await seedHuman(db, { name: 'Bob', at: T0 });
  const session = await login();
  const other = await login(FIREFOX_WIN);
  const otherId = (await call('GET', '/api/devices', { token: session.token })).body.devices.find((d) => d.label === 'Firefox · Windows').id;

  const post = (id) => call('POST', `/api/devices/${id}/logout`, { token: session.token });
  assert.equal((await post(otherId)).status, 200);
  const responses = [await post(bob.deviceId), await post('dev_AAAAAAAAAAAAAAAAAAAAAA'), await post(otherId), await post('x'), await post('dev_%00')];
  for (const res of responses) {
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: { code: 'NOT_FOUND', message: 'No such device' } });
  }
  assert.equal((await me(bob.token)).status, 200, 'Bob 的裝置還在');
  assert.equal((await me(other.token)).status, 401);
  // 稽核紀錄只有真的登出的那一次。
  const logouts = await db.all("SELECT actor_id, target, detail FROM audit_log WHERE event = 'device.logout'");
  assert.deepEqual(logouts.map((r) => ({ ...r })), [{ actor_id: session.member.id, target: otherId, detail: 'another device' }]);
});

test('POST /api/auth/logout：登出現在這一台，下一個請求就回 401', async () => {
  const { login, me, call, db } = await setup();
  const a = await login();
  const b = await login();
  assert.equal((await me(a.token)).status, 200);
  const out = await call('POST', '/api/auth/logout', { token: a.token });
  assert.equal(out.status, 200);
  assert.equal((await me(a.token)).status, 401);
  assert.equal((await call('POST', '/api/auth/logout', { token: a.token })).status, 401, '已經登出的 Token 連登出都不能再呼叫');
  assert.equal((await me(b.token)).status, 200, '另一台不受影響');
  assert.equal((await call('POST', '/api/auth/logout')).status, 401, '這條路由要登入');
  const row = await db.get("SELECT detail, ip FROM audit_log WHERE event = 'device.logout'");
  assert.deepEqual({ ...row }, { detail: 'this device', ip: '127.0.0.1' });
});

test('AI 的 Token 沒有裝置：清單、登出、通知都回 403 HUMAN_ONLY', async () => {
  const { call, db, alice } = await setup();
  const ai = await seedAi(db, { ownerId: alice.id });
  for (const [method, path, body] of [
    ['GET', '/api/devices'],
    ['POST', `/api/devices/${alice.deviceId}/logout`],
    ['POST', '/api/auth/logout'],
    ['GET', '/api/me/notices'],
    ['POST', '/api/me/notices/read', { upTo: 1 }],
  ]) {
    const res = await call(method, path, { token: ai.token, body });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.body.error.code, 'HUMAN_ONLY');
  }
  assert.equal((await call('GET', '/api/me', { token: alice.token })).status, 200, '主人的裝置沒有被登出');
});

test('還在用初始帳號 admin 的人也可以登出', async () => {
  const { call, db, passwords } = await setup();
  const admin = await seedHuman(db, { name: 'admin', isAdmin: true, at: T0 });
  await seedCredentials(db, passwords, { participantId: admin.id, username: 'admin', password: PASSWORD });
  assert.equal((await call('GET', '/api/devices', { token: admin.token })).status, 403, '對照組：其他路由被擋');
  assert.equal((await call('POST', '/api/auth/logout', { token: admin.token })).status, 200);
  assert.equal((await call('GET', '/api/me', { token: admin.token })).status, 401);
});

// ── 安全通知 ────────────────────────────────────────────────────────────────

test('每次新裝置登入都寫一筆稽核紀錄與一筆給本人的通知；通知只有本人看得到', async () => {
  const { login, call, db, clock, alice } = await setup();
  const bob = await seedHuman(db, { name: 'Bob', at: T0 });
  const first = await login(CHROME_MAC, '10.0.0.7');
  clock.t = T0 + 1000;
  const second = await login(FIREFOX_WIN, '10.0.0.8');

  const audit = await db.all("SELECT actor_id, ip, detail FROM audit_log WHERE event = 'device.new' ORDER BY id");
  assert.deepEqual(audit.map((r) => ({ ...r })), [
    { actor_id: alice.id, ip: '10.0.0.7', detail: 'via password' },
    { actor_id: alice.id, ip: '10.0.0.8', detail: 'via password' },
  ]);

  const list = await call('GET', '/api/me/notices', { token: first.token });
  assert.equal(list.status, 200);
  // 「這台裝置登入了」的那一筆在這台裝置上不算未讀；另一台的那一筆才算。
  assert.equal(list.body.unread, 1);
  assert.deepEqual(list.body.notices.map((n) => n.thisDevice), [false, true]);
  assert.deepEqual(
    list.body.notices.map((n) => ({ at: n.at, kind: n.kind, read: n.read, label: n.detail.label, ip: n.detail.ip, via: n.detail.via })),
    [
      { at: T0 + 1000, kind: 'device.new', read: false, label: 'Firefox · Windows', ip: '10.0.0.8', via: 'password' },
      { at: T0, kind: 'device.new', read: false, label: 'Chrome · macOS', ip: '10.0.0.7', via: 'password' },
    ],
  );
  // 通知裡的 deviceId 就是裝置清單裡的 ID，看到不認得的登入可以直接登出那一台。
  const ids = (await call('GET', '/api/devices', { token: first.token })).body.devices.map((d) => d.id);
  for (const n of list.body.notices) assert.ok(ids.includes(n.detail.deviceId));
  assert.ok(!JSON.stringify(list.body).includes(second.token.slice(3)));

  assert.deepEqual((await call('GET', '/api/me/notices', { token: bob.token })).body, { unread: 0, notices: [] });

  // 標為已讀：只標到指定的編號為止，也只標自己的。
  const [aboutSecond, aboutFirst] = list.body.notices.map((n) => n.id);
  assert.deepEqual((await call('POST', '/api/me/notices/read', { token: bob.token, body: { upTo: 999 } })).body, { ok: true, marked: 0 });
  assert.deepEqual((await call('POST', '/api/me/notices/read', { token: first.token, body: { upTo: aboutFirst } })).body, { ok: true, marked: 0 }, '指定的編號之後的不標');

  // 新登入的那一台不能把「自己登入了」的那一筆標掉：用偷來的密碼登入的人不能替主人把警報關掉。
  const asSecond = await call('GET', '/api/me/notices', { token: second.token });
  assert.equal(asSecond.body.unread, 1, '在第二台上，未讀的是第一台的那一筆');
  assert.deepEqual((await call('POST', '/api/me/notices/read', { token: second.token, body: { upTo: aboutSecond } })).body, { ok: true, marked: 1 }, '只標得到第一台的那一筆');
  const stillThere = await call('GET', '/api/me/notices', { token: first.token });
  assert.equal(stillThere.body.unread, 1, '主人的裝置上，新登入的那一筆還是未讀');
  assert.deepEqual(stillThere.body.notices.map((n) => n.read), [false, true]);

  // 由另一台（主人原本的裝置）來標才標得掉。
  assert.deepEqual((await call('POST', '/api/me/notices/read', { token: first.token, body: { upTo: aboutSecond } })).body, { ok: true, marked: 1 });
  const after = await call('GET', '/api/me/notices', { token: first.token });
  assert.equal(after.body.unread, 0);
  assert.deepEqual(after.body.notices.map((n) => n.read), [true, true]);
  for (const bad of [{}, { upTo: '1' }, { upTo: 0 }, { upTo: 1.5 }, { upTo: 2 ** 60 }]) {
    assert.equal((await call('POST', '/api/me/notices/read', { token: first.token, body: bad })).status, 400, JSON.stringify(bad));
  }
});

test('成員在驗完密碼之後才被停用：不發裝置，回應和密碼錯一樣', async () => {
  // 停用發生在「查到帳號」與「寫入裝置」之間。用一個會在驗密碼時順手停用帳號的 hasher 來重現這個時間點。
  const clock = { t: T0 };
  const real = (await createTestApp()).passwords;
  let db;
  const passwords = {
    policy: real.policy,
    hasher: {
      ...real.hasher,
      verify: async (...args) => {
        const ok = await real.hasher.verify(...args);
        await db.run("UPDATE participants SET status = 'disabled' WHERE name = ?", ['Alice']);
        return ok;
      },
    },
  };
  const ctx = await createTestApp({ now: () => clock.t, passwords });
  db = ctx.db;
  const alice = await seedHuman(db, { name: 'Alice', at: T0 });
  await seedCredentials(db, real, { participantId: alice.id, username: 'alice', password: PASSWORD });

  const res = await ctx.call('POST', '/api/auth/password', { body: { username: 'alice', password: PASSWORD } });
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
  assert.equal((await db.get('SELECT count(*) AS n FROM devices')).n, 1, '只有 seedHuman 建的那一台');
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event IN ('device.new', 'login.ok')")).n, 0);
  assert.equal((await db.get('SELECT count(*) AS n FROM account_notices')).n, 0);
  // 這是一次失敗的登入：留一筆失敗的紀錄，節流的計數也照失敗算（不歸零、不還回去）。
  const fails = await db.all("SELECT target, result, detail FROM audit_log WHERE event = 'login.fail'");
  assert.deepEqual(fails.map((r) => ({ ...r })), [{ target: 'alice', result: 'fail', detail: 'account_disabled' }]);
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', ['acct:alice|127.0.0.1'])).count, 1);
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', ['ip:127.0.0.1'])).count, 1);
});

test('調短 HUMAN_TOKEN_TTL_HOURS 對已經存在的裝置也有作用：閒置期限用現在的設定再算一次', async () => {
  // 同一個資料庫、兩組設定，模擬「改了設定之後重新啟動」。
  const clock = { t: T0 };
  const before = await setup();
  const session = await before.login();
  assert.equal(session.expiresAt, T0 + 30 * DAY, '存進去的終點是用 720 小時算的');
  const after = await createTestApp({ db: before.db, now: () => clock.t, env: { HUMAN_TOKEN_TTL_HOURS: '1' } });
  const me = () => after.call('GET', '/api/me', { token: session.token });

  clock.t = T0 + HOUR - 1;
  assert.equal((await me()).status, 200);
  const listed = (await after.call('GET', '/api/devices', { token: session.token })).body.devices.find((d) => d.current);
  assert.equal(listed.expiresAt, listed.lastUsedAt + HOUR, '清單上的期限也是用現在的設定算的');
  // 閒置滿一小時：存著的 expires_at 還有快 30 天，但已經不能用了，也不會因為這次請求被延長。
  clock.t = listed.lastUsedAt + HOUR;
  assert.equal((await me()).status, 401);
  assert.equal((await before.device(session.token)).last_used_at, listed.lastUsedAt);
});

test('登出會作廢這位成員已確認、還沒被領走的配對', async () => {
  const { login, call, db, alice } = await setup();
  const bob = await seedHuman(db, { name: 'Bob', at: T0 });
  const session = await login();
  const pair = async (token) => {
    const started = (await call('POST', '/api/auth/pair/start', { body: {}, headers: { 'x-test-ip': '10.9.9.9' } })).body;
    const shown = await call('POST', '/api/devices/pair/confirm', { token, body: { code: started.code } });
    assert.equal((await call('POST', '/api/devices/pair/confirm', { token, body: { code: started.code, id: shown.body.id } })).status, 200);
    return started.pairId;
  };
  const claim = (pairId) => call('POST', '/api/auth/pair/claim', { body: { pairId } });
  const mine = await pair(session.token);
  const bobs = await pair(bob.token);
  const unconfirmed = (await call('POST', '/api/auth/pair/start', { body: {}, headers: { 'x-test-ip': '10.9.9.8' } })).body.pairId;

  // 登不出去的請求（別人的裝置）什麼都不作廢。
  assert.equal((await call('POST', `/api/devices/${bob.deviceId}/logout`, { token: session.token })).status, 404);
  assert.equal((await db.get('SELECT count(*) AS n FROM pair_codes')).n, 3);

  // Alice 確認之後覺得不對，登出的是另一台（不是用來確認的那一台）：那筆配對一樣領不到了。
  assert.equal((await call('POST', `/api/devices/${alice.deviceId}/logout`, { token: session.token })).status, 200);
  assert.equal((await claim(mine)).status, 404);
  assert.equal((await db.get('SELECT count(*) AS n FROM devices WHERE participant_id = ?', [alice.id])).n, 2, '沒有多出新的裝置');
  // 別人的配對、還沒有人確認的配對不受影響。
  assert.equal((await claim(unconfirmed)).body.status, 'pending');
  assert.equal((await claim(bobs)).body.status, 'confirmed');
});

