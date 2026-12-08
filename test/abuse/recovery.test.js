// 濫用情境測試：稽核紀錄、改密碼、救援、第二因子、重新驗證。一條對應 plan/day-07-recovery-audit.md「濫用情境測試」的一項。
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOTP_PENDING_ALLOWED } from '../../src/auth/credentials.js';
import { STEP_UP_THROTTLE } from '../../src/auth/login-throttle.js';
import { RescueError, createRescueLink } from '../../src/auth/rescue.js';
import { TOTP_STEP_MS } from '../../src/auth/totp.js';
import { createTestApp, seedCredentials, seedHuman, totpCode } from '../helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const NEW_PASSWORD = 'a-different-passphrase-9';
const WRONG_PASSWORD = 'not-the-right-password-3';
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 24 * 3_600_000;

/** 一個 app：管理員 root（有第二因子）、一般成員 alice 與 mallory，各有帳號密碼與一台已登入的裝置。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  const seed = async (name, username, extra = {}) => {
    const human = await seedHuman(ctx.db, { name, at: T0, expiresAt: T0 + 30 * DAY, ...extra });
    await seedCredentials(ctx.db, ctx.passwords, { participantId: human.id, username, password: PASSWORD });
    return human;
  };
  const admin = await seed('Root', 'root', { isAdmin: true });
  const alice = await seed('Alice', 'alice');
  const mallory = await seed('Mallory', 'mallory');
  const login = (username, password = PASSWORD, ip = '10.0.9.1') => ctx.call('POST', '/api/auth/password', { body: { username, password }, headers: { 'x-test-ip': ip } });
  const totp = (token, code) => ctx.call('POST', '/api/auth/totp', { token, body: { code } });
  return { ...ctx, clock, admin, alice, mallory, login, totp };
}

test('對 audit_log 執行 UPDATE 或 DELETE：被資料庫拒絕，紀錄原封不動', async () => {
  const { db, login } = await setup();
  await login('alice', WRONG_PASSWORD);
  await login('alice');
  const before = (await db.all('SELECT * FROM audit_log ORDER BY id')).map((r) => ({ ...r }));
  assert.ok(before.length >= 3);

  const attempts = [
    ['UPDATE audit_log SET detail = ?', ['tampered']],
    ["UPDATE audit_log SET result = 'ok' WHERE result = 'fail'", []],
    ['UPDATE audit_log SET at = at WHERE id = ?', [before[0].id]], // 值沒變也一樣擋
    ['DELETE FROM audit_log', []],
    ['DELETE FROM audit_log WHERE id = ?', [before[0].id]],
    // 用取代的方式改寫既有的一列。REPLACE 會先刪再寫，而且不觸發 DELETE 的觸發器，要另外擋。
    ['INSERT OR REPLACE INTO audit_log (id, at, event, result) VALUES (?, ?, ?, ?)', [before[0].id, T0, 'login.ok', 'ok']],
    ['REPLACE INTO audit_log (id, at, event, result) VALUES (?, ?, ?, ?)', [before[1].id, T0, 'login.ok', 'ok']],
    ['INSERT INTO audit_log (id, at, event, result) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET detail = ?', [before[0].id, T0, 'login.ok', 'ok', 'tampered']],
  ];
  for (const [sql, params] of attempts) {
    await assert.rejects(() => db.run(sql, params), /append-only/, sql);
    // 放在交易裡也一樣，而且同一個交易的其他敘述一起還原。
    await assert.rejects(() => db.batch([{ sql: "INSERT INTO app_settings (key, value) VALUES ('probe', 'x')", params: [] }, { sql, params }]), /append-only/, sql);
  }
  assert.deepEqual((await db.all('SELECT * FROM audit_log ORDER BY id')).map((r) => ({ ...r })), before);
  assert.equal(await db.get("SELECT 1 AS found FROM app_settings WHERE key = 'probe'"), null);
  // 對照組：新增照常可以。
  await login('alice', WRONG_PASSWORD);
  assert.equal((await db.get('SELECT count(*) AS n FROM audit_log')).n, before.length + 1);
});

test('一般成員呼叫 GET /api/admin/audit：回 403，看不到任何一筆', async () => {
  const { call, alice, admin } = await setup();
  for (const path of ['/api/admin/audit', `/api/admin/audit?actor=${alice.id}`, '/api/admin/audit?limit=1']) {
    const res = await call('GET', path, { token: alice.token });
    assert.equal(res.status, 403, path);
    assert.deepEqual(res.body, { error: { code: 'ADMIN_ONLY', message: 'Only the group admin can do this' } });
  }
  assert.equal((await call('GET', '/api/admin/audit')).status, 401);
  assert.equal((await call('GET', '/api/admin/audit', { token: admin.token })).status, 200);
});

test('稽核紀錄與通知裡搜尋這個測試用過的所有密碼、Token 與代碼：找不到', async () => {
  const { call, login, totp, clock, admin, alice, db } = await setup();
  const secrets = new Set([PASSWORD, NEW_PASSWORD, WRONG_PASSWORD, admin.token, alice.token, admin.totpSecret]);
  const keep = (...values) => values.forEach((v) => secrets.add(v));

  // 把今天的每一種操作都做一遍，成功與失敗都做。
  await login('alice', WRONG_PASSWORD);
  await login('nobody.here', WRONG_PASSWORD);
  const session = (await login('alice')).body;
  keep(session.token);
  await call('POST', '/api/auth/reauth', { token: session.token, body: { password: WRONG_PASSWORD } });
  await call('POST', '/api/auth/reauth', { token: session.token, body: { password: PASSWORD } });
  // 第二因子：設定、啟用（錯一次）、登入的第二步（錯一次）、備用碼。
  const started = (await call('POST', '/api/me/totp/setup', { token: session.token })).body;
  keep(started.secret, started.otpauthUrl);
  await call('POST', '/api/me/totp/enable', { token: session.token, body: { code: '000000' } });
  const enableCode = await totpCode(started.secret, clock.t);
  const backupCodes = (await call('POST', '/api/me/totp/enable', { token: session.token, body: { code: enableCode } })).body.backupCodes;
  assert.equal(backupCodes.length, 10);
  keep(enableCode, ...backupCodes, ...backupCodes.map((c) => c.replace('-', '')));
  clock.t += TOTP_STEP_MS;
  const second = (await login('alice')).body;
  keep(second.token);
  await totp(second.token, '000000');
  const loginCode = await totpCode(started.secret, clock.t);
  keep(loginCode);
  assert.equal((await totp(second.token, loginCode)).status, 200);
  assert.equal((await totp(session.token, backupCodes[0])).status, 200);
  // 配對：發起、確認、領取。
  const pair = (await call('POST', '/api/auth/pair/start', { body: {} })).body;
  keep(pair.pairId, pair.code, pair.code.replace('-', ''));
  await call('POST', '/api/devices/pair/confirm', { token: second.token, body: { code: 'ABCD-EFGH' } });
  const shown = await call('POST', '/api/devices/pair/confirm', { token: second.token, body: { code: pair.code } });
  assert.equal((await call('POST', '/api/devices/pair/confirm', { token: second.token, body: { code: pair.code, id: shown.body.id } })).status, 200);
  const claimed = (await call('POST', '/api/auth/pair/claim', { body: { pairId: pair.pairId } })).body;
  keep(claimed.token);
  // 改密碼（錯一次）、登出、停用第二因子。
  await call('PUT', '/api/me/password', { token: second.token, body: { currentPassword: WRONG_PASSWORD, password: NEW_PASSWORD } });
  assert.equal((await call('PUT', '/api/me/password', { token: second.token, body: { currentPassword: PASSWORD, password: NEW_PASSWORD } })).status, 200);
  assert.equal((await call('POST', '/api/me/totp/disable', { token: second.token })).status, 200);
  await call('POST', '/api/auth/logout', { token: second.token });
  // 邀請與救援（管理員）。
  const invite = (await call('POST', '/api/invites', { token: admin.token, body: { name: 'Bob' } })).body;
  keep(invite.code);
  const joined = (await call('POST', '/api/auth/invite', { body: { code: invite.code, username: 'bobby', password: PASSWORD } })).body;
  keep(joined.token);
  const link = await createRescueLink({ db, now: () => clock.t });
  keep(link.code);
  const rescued = (await call('POST', '/api/auth/rescue', { body: { code: link.code } })).body;
  keep(rescued.token);
  await call('POST', '/api/auth/rescue', { body: { code: link.code } });

  // 驗收：稽核紀錄查得到今天做的每一件事。
  const audit = await db.all('SELECT * FROM audit_log ORDER BY id');
  const seen = new Set(audit.map((r) => `${r.event} ${r.result}`));
  for (const expected of [
    'login.ok ok', 'login.fail fail', 'reauth ok', 'reauth fail', 'totp.enable ok', 'totp.enable fail', 'totp.verify ok', 'totp.verify fail', 'totp.disable ok',
    'device.new ok', 'device.logout ok', 'pair.confirm ok', 'pair.fail fail', 'password.change ok', 'password.change fail',
    'invite.create ok', 'invite.use ok', 'rescue.create ok', 'rescue.use ok',
  ]) {
    assert.ok(seen.has(expected), `稽核紀錄裡沒有 ${expected}`);
  }

  // 每一個用過的秘密（含去掉前綴的 Token）都不在稽核紀錄與通知裡。
  const haystack = JSON.stringify([audit, await db.all('SELECT * FROM account_notices')]);
  secrets.delete(undefined);
  assert.ok(secrets.size >= 30, `只收集到 ${secrets.size} 個秘密`);
  for (const secret of secrets) {
    assert.equal(typeof secret, 'string');
    assert.ok(!haystack.includes(secret), `找到了：${secret.slice(0, 6)}…`);
    if (/^(dv|ai)_/.test(secret)) assert.ok(!haystack.includes(secret.slice(3)), 'Token 去掉前綴的部分');
  }
  // 對照組：這個搜尋找得到真的在裡面的東西。
  assert.ok(haystack.includes(alice.id) && haystack.includes('wrong_password'));
});

test('改密碼時不帶舊密碼、或帶錯的：失敗，密碼沒有變，其他裝置沒有被登出', async () => {
  const { call, login, alice, db } = await setup();
  const other = (await login('alice')).body.token;
  const before = await db.get('SELECT pwd_hash, updated_at FROM credentials WHERE participant_id = ?', [alice.id]);
  const change = (body) => call('PUT', '/api/me/password', { token: alice.token, body });

  for (const body of [{ password: NEW_PASSWORD }, { currentPassword: '', password: NEW_PASSWORD }, { currentPassword: null, password: NEW_PASSWORD }, { currentPassword: 7, password: NEW_PASSWORD }]) {
    const res = await change(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'BAD_REQUEST');
  }
  for (const currentPassword of [WRONG_PASSWORD, NEW_PASSWORD, `${PASSWORD} `, 'x'.repeat(5000)]) {
    const res = await change({ currentPassword, password: NEW_PASSWORD });
    assert.equal(res.status, 403, currentPassword.slice(0, 20));
    assert.equal(res.body.error.code, 'WRONG_PASSWORD');
  }
  assert.deepEqual(await db.get('SELECT pwd_hash, updated_at FROM credentials WHERE participant_id = ?', [alice.id]), before);
  assert.equal((await call('GET', '/api/me', { token: other })).status, 200);
  assert.equal((await login('alice', NEW_PASSWORD, '10.0.9.2')).status, 401);
  // 沒有登入的人、別人的登入，都改不到 Alice 的密碼。
  assert.equal((await call('PUT', '/api/me/password', { body: { currentPassword: PASSWORD, password: NEW_PASSWORD } })).status, 401);
});

test('救援連結用第二次：失敗（同時送 20 個也只有一個成功）；對非管理員帳號產生救援連結：拒絕', async () => {
  const { call, db, clock } = await setup();
  const rescue = (code) => call('POST', '/api/auth/rescue', { body: { code } });
  const link = await createRescueLink({ db, now: () => clock.t });
  const results = await Promise.all(Array.from({ length: 20 }, () => rescue(link.code)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, ...Array(19).fill(403)]);
  assert.equal((await rescue(link.code)).status, 403, '之後再用也不行');
  assert.equal((await db.get("SELECT count(*) AS n FROM devices WHERE auth_at = ? AND pwd_reset_until > 0", [clock.t])).n, 1);
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'rescue.use'")).n, 1);
  // 贏的那一個還在登入狀態：其他 19 個請求沒有把它登出。
  const winner = results.find((r) => r.status === 200).body.token;
  assert.equal((await call('GET', '/api/me', { token: winner })).status, 200);

  for (const username of ['alice', 'mallory', 'nobody.here']) {
    await assert.rejects(() => createRescueLink({ db, username, now: () => clock.t }), RescueError, username);
  }
  assert.equal((await db.get('SELECT count(*) AS n FROM rescue_links WHERE used_at IS NULL')).n, 0);
  // 沒有任何 API 能產生救援連結：這個功能只在主機上的腳本裡。
  const { app } = await createTestApp({ testRoutes: false });
  assert.deepEqual(app.routes.filter((r) => /rescue/.test(r.path)).map((r) => `${r.method} ${r.path}`), ['POST /api/auth/rescue']);
});

test('同一組 TOTP 代碼在 30 秒內用兩次：第二次失敗（同時送出的也只有一個成功）', async () => {
  const { login, totp, clock, admin } = await setup();
  const first = (await login('root')).body.token;
  const second = (await login('root')).body.token;
  const code = await totpCode(admin.totpSecret, clock.t);
  assert.equal((await totp(first, code)).status, 200);
  const replay = await totp(second, code);
  assert.equal(replay.status, 403);
  assert.equal(replay.body.error.code, 'WRONG_CODE');
  clock.t += 29_000; // 還在同一個時間窗
  assert.equal((await totp(second, code)).status, 403);
  // 前一個時間窗的代碼也不行：已經用過比它新的了。
  assert.equal((await totp(second, await totpCode(admin.totpSecret, clock.t - TOTP_STEP_MS))).status, 403);

  // 下一個時間窗的代碼，同時送 10 次：只有一個通過。
  clock.t = T0 + TOTP_STEP_MS;
  const next = await totpCode(admin.totpSecret, clock.t);
  // 每個登入用不同的 IP：同一個 IP 同時登入 10 次會先撞到每個 IP 的登入上限。
  const sessions = await Promise.all(Array.from({ length: 10 }, async (_, i) => (await login('root', PASSWORD, `10.0.10.${i}`)).body.token));
  assert.ok(sessions.every((token) => typeof token === 'string'));
  const results = await Promise.all(sessions.map((token) => totp(token, next)));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  // 其餘的不是「代碼不對」就是被節流擋下（前面已經錯了幾次）。
  assert.ok(results.every((r) => [200, 403, 429].includes(r.status)), results.map((r) => r.status).join());
});

test('TOTP 連錯 5 次：進入延遲，等待中連對的代碼也不驗；別人不受影響', async () => {
  const { login, totp, clock, admin, alice, call, db } = await setup();
  const session = (await login('root')).body.token;
  const right = await totpCode(admin.totpSecret, clock.t);
  const wrong = right === '111111' ? '222222' : '111111';
  for (let i = 0; i < STEP_UP_THROTTLE.delayFrom; i++) assert.equal((await totp(session, wrong)).status, 403, `第 ${i + 1} 次`);
  const blocked = await totp(session, right);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, 'TOO_MANY_ATTEMPTS');
  assert.equal(blocked.headers.get('retry-after'), '1');
  // 換一組登入（同一位成員）也一樣要等：計數是以成員為單位的。備用碼共用同一個計數。
  const another = (await login('root', PASSWORD, '10.0.9.77')).body.token;
  assert.equal((await totp(another, right)).status, 429);
  assert.equal((await totp(another, 'ABCDE-FGHJK')).status, 429);
  // 格式不對的不算一次嘗試。
  assert.equal((await totp(session, '12345')).status, 400);
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', [`totp:${admin.id}`])).count, 5);

  // 等過了才驗；再錯一次，等待時間加倍。
  clock.t += 1000;
  assert.equal((await totp(session, wrong)).status, 403);
  assert.equal((await totp(session, right)).headers.get('retry-after'), '2');
  clock.t += 2000;
  assert.equal((await totp(session, await totpCode(admin.totpSecret, clock.t))).status, 200);
  assert.equal(await db.get('SELECT 1 AS found FROM login_fails WHERE key = ?', [`totp:${admin.id}`]), null, '通過之後計數清掉');
  // 管理員被擋的期間，別人的登入與重新驗證照常。
  assert.equal((await call('POST', '/api/auth/reauth', { token: alice.token, body: { password: PASSWORD } })).status, 200);
});

test('已啟用 TOTP 的帳號，只通過密碼那一步時拿到的憑證不能呼叫任何其他 API', async () => {
  const { app, call, login, totp, clock, admin } = await setup({ testRoutes: false });
  const session = (await login('root')).body;
  assert.equal(session.totpRequired, true);
  assert.deepEqual([...TOTP_PENDING_ALLOWED].sort(), ['POST /api/auth/logout', 'POST /api/auth/totp']);

  // 把這個 app 註冊的每一條 API 路由都打一次。除了公開的路由（不看 Token）與放行的兩條，全部是同一個 403。
  const routes = app.routes.filter((r) => r.method !== 'ALL' && r.path.startsWith('/api/'));
  assert.ok(routes.length >= 25, `只檢查了 ${routes.length} 條路由`);
  let blocked = 0;
  for (const { method, path } of routes) {
    const route = `${method} ${path}`;
    if (TOTP_PENDING_ALLOWED.includes(route)) continue;
    const url = path.replace(/:\w+/g, 'dev_AAAAAAAAAAAAAAAAAAAAAA');
    const withToken = await call(method, url, { token: session.token, body: method === 'GET' ? undefined : {} });
    const withoutToken = await call(method, url, { body: method === 'GET' ? undefined : {} });
    if (withoutToken.status !== 401) continue; // 公開的路由：有沒有 Token 都一樣，不是這組憑證的能力
    assert.equal(withToken.status, 403, route);
    assert.deepEqual(withToken.body, { error: { code: 'SECOND_FACTOR_REQUIRED', message: 'Enter the code from your authenticator app first' } }, route);
    blocked += 1;
  }
  assert.ok(blocked >= 18, `只擋了 ${blocked} 條`);
  // 不存在的路徑也一樣（預設拒絕），讀自己的資料也不行。
  assert.equal((await call('GET', '/api/nope', { token: session.token })).status, 403);
  assert.equal((await call('GET', '/api/me', { token: session.token })).body.error.code, 'SECOND_FACTOR_REQUIRED');
  // 對照組：通過第二因子之後就可以了。
  assert.equal((await totp(session.token, await totpCode(admin.totpSecret, clock.t))).status, 200);
  assert.equal((await call('GET', '/api/me', { token: session.token })).status, 200);
  assert.equal((await call('GET', '/api/devices', { token: session.token })).status, 200);
});

test('距上次驗證超過 N 分鐘時做敏感操作：回 403 REAUTH_REQUIRED', async () => {
  const { call, totp, clock, admin, alice, db } = await setup();
  const reauthRequired = (res, method) => {
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'REAUTH_REQUIRED');
    assert.equal(res.body.error.method, method);
  };
  const startPairing = async (token) => {
    const started = (await call('POST', '/api/auth/pair/start', { body: {} })).body;
    const shown = await call('POST', '/api/devices/pair/confirm', { token, body: { code: started.code } });
    assert.equal(shown.status, 200, '只看資訊的那一步不用重新驗證');
    return { ...started, id: shown.body.id };
  };
  const bind = (token, pairing) => call('POST', '/api/devices/pair/confirm', { token, body: { code: pairing.code, id: pairing.id } });

  // 剛好滿 15 分鐘：過期。差一毫秒：還可以。
  clock.t = T0 + 15 * MIN;
  const pairing = await startPairing(alice.token);
  reauthRequired(await bind(alice.token, pairing), 'password');
  reauthRequired(await call('POST', '/api/me/totp/setup', { token: alice.token }), 'password');
  reauthRequired(await call('PUT', '/api/me/password', { token: admin.token, body: { currentPassword: PASSWORD, password: NEW_PASSWORD } }), 'totp');
  reauthRequired(await call('POST', '/api/me/totp/disable', { token: admin.token }), 'totp');
  assert.equal((await db.get('SELECT count(*) AS n FROM pair_codes WHERE confirmed_at IS NOT NULL')).n, 0);
  clock.t -= 1;
  assert.equal((await bind(alice.token, pairing)).status, 200);

  // 偷到裝置登入的人不能靠自我配對換一台新的：配對來的裝置沒有驗證過，要再確認別的配對得先驗一次。
  const claimed = (await call('POST', '/api/auth/pair/claim', { body: { pairId: pairing.pairId } })).body;
  assert.equal((await call('GET', '/api/me', { token: claimed.token })).body.authAt, 0);
  const chained = await startPairing(claimed.token);
  reauthRequired(await bind(claimed.token, chained), 'password');
  reauthRequired(await call('POST', '/api/me/totp/setup', { token: claimed.token }), 'password');

  // 啟用了第二因子的人：密碼不算；通過代碼之後才可以。時鐘倒退也不會讓舊的驗證「變新」。
  clock.t = T0 + 20 * MIN;
  assert.equal((await call('POST', '/api/auth/reauth', { token: admin.token, body: { password: PASSWORD } })).status, 409);
  reauthRequired(await call('POST', '/api/me/totp/disable', { token: admin.token }), 'totp');
  assert.equal((await totp(admin.token, await totpCode(admin.totpSecret, clock.t))).status, 200);
  clock.t -= 10 * MIN; // 現在比驗證的時間還早
  reauthRequired(await call('POST', '/api/me/totp/disable', { token: admin.token }), 'totp');
  clock.t += 10 * MIN;
  assert.equal((await call('POST', '/api/me/totp/disable', { token: admin.token })).status, 200);
});
