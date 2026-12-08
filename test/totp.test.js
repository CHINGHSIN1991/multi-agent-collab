// 第二因子：TOTP 的演算法（用 RFC 的測試向量）、設定與啟用、登入的第二步、備用碼、停用。濫用情境在 test/abuse/recovery.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOTP_PENDING_TTL_MS } from '../src/auth/authenticate.js';
import { hashToken } from '../src/auth/tokens.js';
import {
  BACKUP_CODE_COUNT,
  TOTP_STEP_MS,
  base32Decode,
  base32Encode,
  hotp,
  newBackupCode,
  newTotpSecret,
  normalizeBackupCode,
  otpauthUrl,
  totpAt,
  totpStep,
  verifyTotp,
} from '../src/auth/totp.js';
import { createTestApp, seedCredentials, seedHuman, totpCode } from './helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const T0 = 1_800_000_000_000; // 剛好是一個時間窗的開頭（30 秒的倍數）
const MIN = 60_000;
const DAY = 24 * 3_600_000;
const ascii = (text) => new TextEncoder().encode(text);

/** 一個 app，裡面有帳號 alice（沒有第二因子）。時間由 clock 控制。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  const alice = await seedHuman(ctx.db, { name: 'Alice', at: T0, expiresAt: T0 + 30 * DAY });
  await seedCredentials(ctx.db, ctx.passwords, { participantId: alice.id, username: 'alice', password: PASSWORD });
  const login = (ip = '10.0.7.1') => ctx.call('POST', '/api/auth/password', { body: { username: 'alice', password: PASSWORD }, headers: { 'x-test-ip': ip } });
  /** 走完設定與啟用，回傳 { secret, backupCodes }。之後 clock 往前一個時間窗，讓下一組代碼是新的。 */
  const enable = async (token = alice.token) => {
    const started = await ctx.call('POST', '/api/me/totp/setup', { token });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const enabled = await ctx.call('POST', '/api/me/totp/enable', { token, body: { code: await totpCode(started.body.secret, clock.t) } });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    clock.t += TOTP_STEP_MS;
    return { secret: started.body.secret, backupCodes: enabled.body.backupCodes };
  };
  const verify = (token, code) => ctx.call('POST', '/api/auth/totp', { token, body: { code } });
  return { ...ctx, clock, alice, login, enable, verify };
}

// ── 演算法 ──────────────────────────────────────────────────────────────────

test('HOTP：RFC 4226 附錄 D 的測試向量', async () => {
  const key = ascii('12345678901234567890');
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  for (let counter = 0; counter < expected.length; counter++) assert.equal(await hotp(key, counter), expected[counter], `counter ${counter}`);
  await assert.rejects(() => hotp(key, -1), TypeError);
  await assert.rejects(() => hotp(key, 1.5), TypeError);
});

test('TOTP：RFC 6238 附錄 B 的測試向量（SHA-1、8 位數）', async () => {
  const key = ascii('12345678901234567890');
  const vectors = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'], // 計數器超過 32 位元
  ];
  for (const [seconds, code] of vectors) assert.equal(await hotp(key, totpStep(seconds * 1000), 8), code, String(seconds));
  // 6 位數的代碼是 8 位數的後 6 位，前面的 0 要留著（代碼是字串）。
  assert.equal(await totpAt(key, 1111111109 * 1000), '081804');
});

test('base32：RFC 4648 的測試向量，轉得回來；密鑰是 20 位元組', () => {
  for (const [plain, encoded] of [['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']]) {
    assert.equal(base32Encode(ascii(plain)), encoded);
    assert.deepEqual(base32Decode(encoded), ascii(plain));
  }
  for (const bad of ['', 'mzxw6', 'MZXW6=', 'MZXW1', 7, null]) assert.equal(base32Decode(bad), null, String(bad));
  const secret = newTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(secret).length, 20);
  assert.notEqual(newTotpSecret(), secret);
});

test('verifyTotp：接受前後各一個時間窗；用過的時間窗與更舊的不再接受；代碼要是 6 位數的字串', async () => {
  const key = base32Decode(newTotpSecret());
  const step = totpStep(T0);
  const at = (offset) => hotp(key, step + offset);
  assert.equal(await verifyTotp(key, await at(0), T0), step);
  assert.equal(await verifyTotp(key, await at(-1), T0), step - 1);
  assert.equal(await verifyTotp(key, await at(1), T0), step + 1);
  assert.equal(await verifyTotp(key, await at(-2), T0), null);
  assert.equal(await verifyTotp(key, await at(2), T0), null);
  // 時間窗的最後一毫秒還是同一個時間窗。
  assert.equal(await verifyTotp(key, await at(0), T0 + TOTP_STEP_MS - 1), step);
  // 不能重放：這個時間窗用過了，同一組代碼與前一組都不收，下一組可以。
  assert.equal(await verifyTotp(key, await at(0), T0, { afterStep: step }), null);
  assert.equal(await verifyTotp(key, await at(-1), T0, { afterStep: step }), null);
  assert.equal(await verifyTotp(key, await at(1), T0, { afterStep: step }), step + 1);
  for (const bad of [Number(await at(0)), '12345', '1234567', '12345a', ' 123456', '', null, undefined, {}]) {
    assert.equal(await verifyTotp(key, bad, T0), null, JSON.stringify(bad));
  }
});

test('otpauth 網址：驗證器 App 讀得到密鑰、發行者、帳號與參數', () => {
  const url = new URL(otpauthUrl({ secret: 'MZXW6YTBOI', account: 'alice.b' }));
  assert.equal(url.protocol, 'otpauth:');
  assert.equal(url.host, 'totp');
  assert.equal(decodeURIComponent(url.pathname), '/Aigile Switch:alice.b');
  assert.deepEqual(Object.fromEntries(url.searchParams), { secret: 'MZXW6YTBOI', issuer: 'Aigile Switch', algorithm: 'SHA1', digits: '6', period: '30' });
});

test('備用碼：10 個不易混淆的字元；輸入時大小寫、空白、連字號都不計較', () => {
  const codes = Array.from({ length: 200 }, newBackupCode);
  for (const code of codes) assert.match(code, /^[A-HJKMNP-Z2-9]{10}$/);
  assert.equal(new Set(codes).size, 200);
  assert.equal(normalizeBackupCode('k7qm2-xwd4p'), 'K7QM2XWD4P');
  assert.equal(normalizeBackupCode(' K7QM2 XWD4P '), 'K7QM2XWD4P');
  for (const bad of ['K7QM2-XWD4', 'K7QM2-XWD4PP', 'K7QM2-XWD40', '123456', '', null, 7]) assert.equal(normalizeBackupCode(bad), null, String(bad));
});

// ── 設定與啟用 ──────────────────────────────────────────────────────────────

test('驗收：設定、用驗證器的代碼啟用，之後密碼登入要過第二步才能用', async () => {
  const { call, login, verify, clock, alice, db } = await setup();
  assert.deepEqual((await call('GET', '/api/me/totp', { token: alice.token })).body, { enabled: false, enabledAt: null, setupPending: false, backupCodesLeft: 0 });

  // 1. 設定：拿到密鑰與給 App 掃的網址。這時候還沒啟用，登入不用第二步。
  const started = await call('POST', '/api/me/totp/setup', { token: alice.token });
  assert.equal(started.status, 200);
  assert.equal(started.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(started.body).sort(), ['algorithm', 'digits', 'otpauthUrl', 'periodSeconds', 'secret']);
  assert.match(started.body.secret, /^[A-Z2-7]{32}$/);
  const url = new URL(started.body.otpauthUrl);
  assert.equal(url.searchParams.get('secret'), started.body.secret);
  assert.equal(decodeURIComponent(url.pathname), '/Aigile Switch:alice');
  assert.equal((await call('GET', '/api/me/totp', { token: alice.token })).body.setupPending, true);
  assert.equal((await login()).body.totpRequired, false);

  // 2. 啟用：代碼錯不啟用；對了才啟用，並拿到 10 組備用碼。
  const wrong = await call('POST', '/api/me/totp/enable', { token: alice.token, body: { code: '000000' === (await totpCode(started.body.secret, clock.t)) ? '000001' : '000000' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'WRONG_CODE');
  const code = await totpCode(started.body.secret, clock.t);
  const enabled = await call('POST', '/api/me/totp/enable', { token: alice.token, body: { code } });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.enabled, true);
  assert.equal(enabled.body.backupCodes.length, BACKUP_CODE_COUNT);
  for (const backup of enabled.body.backupCodes) assert.match(backup, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
  assert.deepEqual((await call('GET', '/api/me/totp', { token: alice.token })).body, { enabled: true, enabledAt: T0, setupPending: false, backupCodesLeft: 10 });
  assert.equal((await call('GET', '/api/me', { token: alice.token })).body.totpEnabled, true);

  // 3. 密碼登入：拿到的登入還不能用。
  const session = await login();
  assert.equal(session.status, 200);
  assert.equal(session.body.totpRequired, true);
  assert.equal(session.body.expiresAt, T0 + TOTP_PENDING_TTL_MS, '還在等第二因子的登入只有十分鐘');
  const blocked = await call('GET', '/api/me', { token: session.body.token });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'SECOND_FACTOR_REQUIRED');
  // 用來啟用的那一組代碼不能再拿來登入。
  assert.equal((await verify(session.body.token, code)).status, 403);

  // 4. 下一個時間窗的代碼：通過，登入可以用了。
  clock.t += TOTP_STEP_MS;
  const passed = await verify(session.body.token, await totpCode(started.body.secret, clock.t));
  assert.equal(passed.status, 200);
  assert.deepEqual(passed.body, { ok: true, authAt: clock.t, backupCodesLeft: 10 });
  const me = await call('GET', '/api/me', { token: session.body.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.authAt, clock.t);
  // 期限換成一般的閒置期限：十分鐘之後還能用。
  clock.t += TOTP_PENDING_TTL_MS + MIN;
  assert.equal((await call('GET', '/api/me', { token: session.body.token })).status, 200);

  // 稽核紀錄：登入成功是在通過第二因子時才寫的。
  const events = (await db.all("SELECT event, result, detail FROM audit_log WHERE event IN ('login.ok', 'totp.enable', 'totp.verify') ORDER BY id")).map((r) => `${r.event} ${r.result} ${r.detail}`);
  assert.deepEqual(events, [
    'login.ok ok ' + events[0].split(' ').slice(2).join(' '), // 啟用之前的那次登入
    'totp.enable fail wrong code',
    'totp.enable ok ',
    'totp.verify ok password accepted, second factor pending',
    'totp.verify fail login, totp',
    'totp.verify ok login, totp',
    'login.ok ok second factor, totp',
  ]);
});

test('資料庫裡備用碼只存雜湊；密鑰與備用碼只在設定、啟用的回應出現一次', async () => {
  const { call, enable, alice, db } = await setup();
  const { secret, backupCodes } = await enable();
  const stored = await db.all('SELECT code_hash, used_at FROM totp_backup_codes WHERE participant_id = ?', [alice.id]);
  assert.deepEqual(stored.map((r) => r.code_hash).sort(), (await Promise.all(backupCodes.map((c) => hashToken(c.replace('-', ''))))).sort());
  const everything = JSON.stringify({
    codes: stored,
    audit: await db.all('SELECT * FROM audit_log'),
    notices: await db.all('SELECT * FROM account_notices'),
    status: (await call('GET', '/api/me/totp', { token: alice.token })).body,
    me: (await call('GET', '/api/me', { token: alice.token })).body,
  });
  assert.ok(!everything.includes(secret));
  for (const backup of backupCodes) assert.ok(!everything.includes(backup) && !everything.includes(backup.replace('-', '')));
  // 通知：本人看得到「第二因子被啟用了」。
  const notices = (await call('GET', '/api/me/notices', { token: alice.token })).body.notices;
  assert.deepEqual(notices.map((n) => n.kind), ['totp.enable']);
});

test('設定要先重新驗證；已經啟用的不會被換掉；重新設定會換一組密鑰', async () => {
  const { call, enable, clock, alice, db } = await setup();
  // 距離上次驗證超過 15 分鐘：要先重新驗證（沒有第二因子的人用密碼）。
  clock.t = T0 + 16 * MIN;
  const stale = await call('POST', '/api/me/totp/setup', { token: alice.token });
  assert.equal(stale.status, 403);
  assert.deepEqual(stale.body.error, { method: 'password', maxAgeMinutes: 15, code: 'REAUTH_REQUIRED', message: 'Confirm your identity again to do this' });
  assert.equal((await call('POST', '/api/auth/reauth', { token: alice.token, body: { password: PASSWORD } })).status, 200);

  const first = await call('POST', '/api/me/totp/setup', { token: alice.token });
  const second = await call('POST', '/api/me/totp/setup', { token: alice.token });
  assert.notEqual(first.body.secret, second.body.secret);
  // 舊的那一組作廢了。
  assert.equal((await call('POST', '/api/me/totp/enable', { token: alice.token, body: { code: await totpCode(first.body.secret, clock.t) } })).status, 403);
  assert.equal((await db.get('SELECT count(*) AS n FROM totp')).n, 1);
  for (const bad of [{}, { code: 123456 }, { code: '12345' }, { code: 'abcdef' }]) {
    assert.equal((await call('POST', '/api/me/totp/enable', { token: alice.token, body: bad })).status, 400, JSON.stringify(bad));
  }

  await enable();
  const again = await call('POST', '/api/me/totp/setup', { token: alice.token });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'TOTP_ALREADY_ENABLED');
  assert.equal((await call('POST', '/api/me/totp/enable', { token: alice.token, body: { code: '123456' } })).body.error.code, 'TOTP_NOT_PENDING');
});

// ── 備用碼、重新驗證、停用 ──────────────────────────────────────────────────

test('備用碼可以代替代碼，每一組只能用一次', async () => {
  const { login, verify, enable, call } = await setup();
  const { backupCodes } = await enable();
  const first = (await login()).body.token;
  const used = await verify(first, backupCodes[0].toLowerCase());
  assert.equal(used.status, 200);
  assert.equal(used.body.backupCodesLeft, 9);
  assert.equal((await call('GET', '/api/me', { token: first })).status, 200);

  const second = (await login()).body.token;
  assert.equal((await verify(second, backupCodes[0])).status, 403, '用過的備用碼');
  assert.equal((await verify(second, 'ABCDE-FGHJK')).status, 403, '不存在的備用碼');
  assert.equal((await verify(second, backupCodes[1])).status, 200);
  for (const bad of [{}, { code: 123456 }, { code: '12345' }, { code: 'not a code' }, { code: null }]) {
    assert.equal((await verify(second, bad.code)).status, 400, JSON.stringify(bad));
  }
});

test('啟用了第二因子的人：密碼不算重新驗證，要用代碼；沒啟用的人不能呼叫 POST /api/auth/totp', async () => {
  const { call, verify, enable, clock, alice } = await setup();
  assert.equal((await verify(alice.token, '123456')).body.error.code, 'TOTP_NOT_ENABLED');
  const { secret } = await enable();
  const withPassword = await call('POST', '/api/auth/reauth', { token: alice.token, body: { password: PASSWORD } });
  assert.equal(withPassword.status, 409);
  assert.deepEqual(withPassword.body.error, { method: 'totp', code: 'TOTP_REQUIRED', message: 'Use your authenticator code instead (POST /api/auth/totp)' });

  clock.t = T0 + 20 * MIN;
  const stale = await call('POST', '/api/me/totp/disable', { token: alice.token });
  assert.equal(stale.status, 403);
  assert.equal(stale.body.error.code, 'REAUTH_REQUIRED');
  assert.equal(stale.body.error.method, 'totp');
  assert.equal((await verify(alice.token, await totpCode(secret, clock.t))).status, 200);
  assert.equal((await call('GET', '/api/me', { token: alice.token })).body.authAt, clock.t);
});

test('停用：要在 5 分鐘內通過第二因子；停用後密鑰與備用碼都刪掉，登入不再要第二步', async () => {
  const { call, login, verify, enable, clock, alice, db } = await setup();
  const { secret } = await enable();
  const disable = () => call('POST', '/api/me/totp/disable', { token: alice.token });
  clock.t = T0 + 5 * MIN; // 啟用時算驗證過一次，剛好滿 5 分鐘：過期
  assert.equal((await disable()).body.error.code, 'REAUTH_REQUIRED');
  assert.equal((await verify(alice.token, await totpCode(secret, clock.t))).status, 200);
  clock.t += 5 * MIN - 1;
  assert.deepEqual((await disable()).body, { ok: true });
  assert.equal((await db.get('SELECT count(*) AS n FROM totp')).n, 0);
  assert.equal((await db.get('SELECT count(*) AS n FROM totp_backup_codes')).n, 0);
  assert.equal((await disable()).body.error.code, 'TOTP_NOT_ENABLED');
  assert.equal((await login()).body.totpRequired, false);
  assert.deepEqual((await db.all("SELECT event, result FROM audit_log WHERE event = 'totp.disable'")).map((r) => ({ ...r })), [{ event: 'totp.disable', result: 'ok' }]);
  assert.deepEqual((await call('GET', '/api/me/notices', { token: alice.token })).body.notices.map((n) => n.kind).slice(0, 2), ['device.new', 'totp.disable']);
});

test('還在等第二因子的登入：十分鐘沒完成就失效，用得再勤也不延長；不出現在裝置清單', async () => {
  const { call, login, verify, enable, clock, alice } = await setup();
  const { secret } = await enable();
  const start = clock.t;
  const pending = (await login()).body.token;
  assert.equal((await call('GET', '/api/devices', { token: alice.token })).body.devices.length, 1, '只有原本那一台');
  // 一直送錯的代碼也不會讓它活久一點。
  clock.t = start + TOTP_PENDING_TTL_MS - 1;
  assert.equal((await verify(pending, '12345')).status, 400);
  clock.t = start + TOTP_PENDING_TTL_MS;
  assert.equal((await verify(pending, await totpCode(secret, clock.t))).status, 401);
  // 可以登出。
  const other = (await login()).body.token;
  assert.equal((await call('POST', '/api/auth/logout', { token: other })).status, 200);
  assert.equal((await verify(other, await totpCode(secret, clock.t))).status, 401);
});

test('管理員沒有啟用第二因子：不能建立或重新產生邀請（403 TOTP_SETUP_REQUIRED）；啟用之後可以', async () => {
  const clock = { t: T0 };
  const { call, db, passwords } = await createTestApp({ now: () => clock.t });
  const admin = await seedHuman(db, { name: 'Root', isAdmin: true, totp: false, at: T0 });
  await seedCredentials(db, passwords, { participantId: admin.id, username: 'root', password: PASSWORD });
  const create = () => call('POST', '/api/invites', { token: admin.token, body: { name: 'Bob' } });
  const refused = await create();
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'TOTP_SETUP_REQUIRED');
  assert.equal((await call('POST', '/api/invites/inv_AAAAAAAAAAAAAAAAAAAAAA/regenerate', { token: admin.token })).body.error.code, 'TOTP_SETUP_REQUIRED');
  // 讀取類的管理功能不受影響。
  assert.equal((await call('GET', '/api/invites', { token: admin.token })).status, 200);
  assert.equal((await call('GET', '/api/admin/audit', { token: admin.token })).status, 200);

  const started = await call('POST', '/api/me/totp/setup', { token: admin.token });
  assert.equal((await call('POST', '/api/me/totp/enable', { token: admin.token, body: { code: await totpCode(started.body.secret, clock.t) } })).status, 200);
  assert.equal((await create()).status, 201);
});
