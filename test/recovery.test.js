// 帳號復原：重新驗證、改密碼、主機救援。濫用情境在 test/abuse/recovery.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DB_FILE } from '../node-db.js';
import { prepareFirstRun } from '../src/auth/first-run.js';
import { RESCUE_PASSWORD_WINDOW_MS, RESCUE_TTL_MS, RescueError, createRescueLink } from '../src/auth/rescue.js';
import { hashToken } from '../src/auth/tokens.js';
import { createTestApp, createTestDb, makeTempDir, seedCredentials, seedHuman, totpCode } from './helpers.js';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../scripts/admin-rescue.js', import.meta.url));
const PASSWORD = 'correct-horse-battery-7';
const NEW_PASSWORD = 'a-different-passphrase-9';
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 24 * 3_600_000;

/** 一個 app：管理員 root（有第二因子）與一般成員 alice，各有帳號密碼與一台已登入的裝置。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  const admin = await seedHuman(ctx.db, { name: 'Root', isAdmin: true, at: T0, expiresAt: T0 + 30 * DAY });
  await seedCredentials(ctx.db, ctx.passwords, { participantId: admin.id, username: 'root', password: PASSWORD });
  const alice = await seedHuman(ctx.db, { name: 'Alice', at: T0, expiresAt: T0 + 30 * DAY });
  await seedCredentials(ctx.db, ctx.passwords, { participantId: alice.id, username: 'alice', password: PASSWORD });
  const login = (username = 'alice', password = PASSWORD, ip = '10.0.8.1') => ctx.call('POST', '/api/auth/password', { body: { username, password }, headers: { 'x-test-ip': ip } });
  const me = (token) => ctx.call('GET', '/api/me', { token });
  const changePassword = (token, body) => ctx.call('PUT', '/api/me/password', { token, body });
  const rescueLink = (options = {}) => createRescueLink({ db: ctx.db, now: () => clock.t, createdBy: 'ops@host', ...options });
  const rescue = (code, ip = '10.0.8.9') => ctx.call('POST', '/api/auth/rescue', { body: { code }, headers: { 'x-test-ip': ip, 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0' } });
  return { ...ctx, clock, admin, alice, login, me, changePassword, rescueLink, rescue };
}

// ── 重新驗證 ────────────────────────────────────────────────────────────────

test('POST /api/auth/reauth：密碼對了更新這台裝置的驗證時間；錯了回 403，不是 401', async () => {
  const { call, me, clock, alice, db } = await setup();
  clock.t = T0 + 60 * MIN - 1;
  assert.equal((await me(alice.token)).body.authAt, T0);
  const wrong = await call('POST', '/api/auth/reauth', { token: alice.token, body: { password: 'not-the-password-1' } });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'WRONG_PASSWORD');
  assert.equal((await me(alice.token)).body.authAt, T0);
  const ok = await call('POST', '/api/auth/reauth', { token: alice.token, body: { password: PASSWORD } });
  assert.deepEqual(ok.body, { ok: true, authAt: clock.t });
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal((await me(alice.token)).body.authAt, clock.t);
  for (const bad of [{}, { password: '' }, { password: 7 }]) {
    assert.equal((await call('POST', '/api/auth/reauth', { token: alice.token, body: bad })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual((await db.all("SELECT result, detail FROM audit_log WHERE event = 'reauth' ORDER BY id")).map((r) => `${r.result} ${r.detail}`), ['fail wrong password', 'ok password']);
});

test('密碼的重新驗證有自己的節流：連錯 5 次之後要等，等待中連對的密碼也不驗', async () => {
  const { call, clock, alice, db } = await setup();
  const attempt = (password) => call('POST', '/api/auth/reauth', { token: alice.token, body: { password } });
  for (let i = 0; i < 5; i++) assert.equal((await attempt(`wrong-password-number-${i}`)).status, 403);
  const blocked = await attempt(PASSWORD);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, 'TOO_MANY_ATTEMPTS');
  assert.equal(blocked.headers.get('retry-after'), '1');
  // 改密碼用的是同一個計數。
  assert.equal((await call('PUT', '/api/me/password', { token: alice.token, body: { currentPassword: PASSWORD, password: NEW_PASSWORD } })).status, 429);
  clock.t += 1000;
  assert.equal((await attempt(PASSWORD)).status, 200);
  assert.equal(await db.get('SELECT 1 AS found FROM login_fails WHERE key = ?', [`pwd:${alice.id}`]), null, '成功之後計數清掉');
  // 密碼登入不受這個計數影響（它以帳號＋IP 計）。
});

// ── 改密碼 ──────────────────────────────────────────────────────────────────

test('驗收：改密碼後，其他裝置的下一個請求回 401；送出請求的這一台還能用', async () => {
  const { login, me, changePassword, call, alice, db } = await setup();
  const laptop = (await login()).body.token;
  const phone = (await login()).body.token;
  // 一筆已確認、還沒被領走的配對。
  const started = (await call('POST', '/api/auth/pair/start', { body: {} })).body;
  const shown = await call('POST', '/api/devices/pair/confirm', { token: phone, body: { code: started.code } });
  assert.equal((await call('POST', '/api/devices/pair/confirm', { token: phone, body: { code: started.code, id: shown.body.id } })).status, 200);

  const changed = await changePassword(laptop, { currentPassword: PASSWORD, password: NEW_PASSWORD });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body, { ok: true, devicesLoggedOut: 2 });
  assert.equal(changed.headers.get('cache-control'), 'no-store');

  assert.equal((await me(laptop)).status, 200);
  assert.equal((await me(phone)).status, 401);
  assert.equal((await me(alice.token)).status, 401);
  assert.equal((await call('POST', '/api/auth/pair/claim', { body: { pairId: started.pairId } })).status, 404, '未領走的配對作廢了');
  assert.equal((await login('alice', PASSWORD)).status, 401);
  assert.equal((await login('alice', NEW_PASSWORD)).status, 200);

  // 稽核紀錄與給本人的通知；資料庫裡沒有密碼原文。
  const audit = await db.all("SELECT actor_id, result, detail FROM audit_log WHERE event = 'password.change'");
  assert.deepEqual(audit.map((r) => ({ ...r })), [{ actor_id: alice.id, result: 'ok', detail: 'other devices logged out' }]);
  const notices = (await call('GET', '/api/me/notices', { token: laptop })).body.notices;
  const notice = notices.find((n) => n.kind === 'password.change');
  assert.deepEqual(Object.keys(notice.detail).sort(), ['deviceId', 'ip', 'viaRescue']);
  assert.equal(notice.detail.viaRescue, false);
  const dump = JSON.stringify([await db.all('SELECT * FROM credentials'), await db.all('SELECT * FROM audit_log'), await db.all('SELECT * FROM account_notices')]);
  assert.ok(!dump.includes(PASSWORD) && !dump.includes(NEW_PASSWORD));
});

test('改密碼：新密碼要符合規則，不能和舊的相同；失敗時什麼都沒改', async () => {
  const { changePassword, me, alice, db } = await setup();
  const other = await seedHuman(db, { name: 'Other', at: T0 });
  const before = await db.get('SELECT pwd_hash FROM credentials WHERE participant_id = ?', [alice.id]);
  const cases = [
    [{ currentPassword: PASSWORD, password: 'short' }, 'too_short'],
    [{ currentPassword: PASSWORD, password: 'passwordpassword' }, 'common'],
    [{ currentPassword: PASSWORD, password: PASSWORD }, 'unchanged'],
  ];
  for (const [body, reason] of cases) {
    const res = await changePassword(alice.token, body);
    assert.equal(res.status, 400, reason);
    assert.deepEqual({ code: res.body.error.code, reason: res.body.error.reason }, { code: 'WEAK_PASSWORD', reason });
  }
  assert.equal((await changePassword(alice.token, { currentPassword: PASSWORD })).status, 400);
  assert.deepEqual(await db.get('SELECT pwd_hash FROM credentials WHERE participant_id = ?', [alice.id]), before);
  assert.equal((await me(alice.token)).status, 200);
  // 沒有帳號密碼的人（只靠配對或種子資料）沒有密碼可以改。
  assert.equal((await changePassword(other.token, { currentPassword: PASSWORD, password: NEW_PASSWORD })).status, 403);
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'password.change' AND result = 'ok'")).n, 0);
});

test('同時送出兩個改密碼的請求：只有一個成功，密碼是成功的那一組', async () => {
  const { changePassword, login, alice } = await setup();
  const candidates = ['first-new-passphrase-1', 'second-new-passphrase-2'];
  const results = await Promise.all(candidates.map((password) => changePassword(alice.token, { currentPassword: PASSWORD, password })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const winner = candidates[results.findIndex((r) => r.status === 200)];
  const loser = candidates.find((c) => c !== winner);
  assert.equal((await login('alice', winner)).status, 200);
  assert.equal((await login('alice', loser, '10.0.8.2')).status, 401);
});

test('啟用了第二因子的人改密碼：除了舊密碼，還要在 15 分鐘內通過第二因子', async () => {
  const { changePassword, call, clock, admin } = await setup();
  clock.t = T0 + 15 * MIN;
  const stale = await changePassword(admin.token, { currentPassword: PASSWORD, password: NEW_PASSWORD });
  assert.equal(stale.status, 403);
  assert.deepEqual({ code: stale.body.error.code, method: stale.body.error.method }, { code: 'REAUTH_REQUIRED', method: 'totp' });
  assert.equal((await call('POST', '/api/auth/totp', { token: admin.token, body: { code: await totpCode(admin.totpSecret, clock.t) } })).status, 200);
  // 通過第二因子之後還是要舊密碼。
  assert.equal((await changePassword(admin.token, { currentPassword: 'not-the-password-1', password: NEW_PASSWORD })).status, 403);
  assert.equal((await changePassword(admin.token, { currentPassword: PASSWORD, password: NEW_PASSWORD })).status, 200);
});

// ── 主機救援 ────────────────────────────────────────────────────────────────

test('createRescueLink：只給管理員；資料庫只存雜湊；產生新的會讓舊的作廢', async () => {
  const { rescueLink, rescue, db, admin } = await setup();
  const first = await rescueLink();
  assert.match(first.code, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual({ ...first, code: '' }, { code: '', expiresAt: T0 + RESCUE_TTL_MS, name: 'Root', username: 'root' });
  assert.equal(RESCUE_TTL_MS, 15 * MIN);
  const rows = await db.all('SELECT token_hash, participant_id, created_by, expires_at, used_at FROM rescue_links');
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ token_hash: await hashToken(first.code), participant_id: admin.id, created_by: 'ops@host', expires_at: T0 + RESCUE_TTL_MS, used_at: null }]);
  assert.ok(!JSON.stringify([rows, await db.all('SELECT * FROM audit_log')]).includes(first.code));

  // 帳號有給的話要是管理員的：一般成員、不存在的帳號、格式不對的，都是同一個拒絕。
  assert.equal((await rescueLink({ username: 'ROOT' })).username, 'root');
  for (const username of ['alice', 'nobody.here', 'x', '']) {
    await assert.rejects(() => rescueLink({ username }), (err) => err instanceof RescueError && /only for the administrator/.test(err.message), username);
  }
  // 第二條產生之後，第一條作廢。
  assert.equal((await db.get('SELECT count(*) AS n FROM rescue_links')).n, 1);
  assert.equal((await rescue(first.code)).status, 403);
  assert.deepEqual((await db.all("SELECT event, actor_id, target FROM audit_log WHERE event = 'rescue.create'")).map((r) => ({ ...r })), Array(2).fill({ event: 'rescue.create', actor_id: null, target: admin.id }));
});

test('沒有啟用中的管理員：不產生連結', async () => {
  const db = await createTestDb();
  await assert.rejects(() => createRescueLink({ db }), /no active administrator/);
  await seedHuman(db, { name: 'Root', isAdmin: true, status: 'disabled' });
  await assert.rejects(() => createRescueLink({ db }), /no active administrator/);
  assert.equal((await db.get('SELECT count(*) AS n FROM rescue_links')).n, 0);
  await db.close();
});

test('救援登入：略過第二因子、登出其他裝置、作廢配對，30 分鐘內不用舊密碼就能設新密碼', async () => {
  const { rescueLink, rescue, login, me, changePassword, call, clock, admin, db } = await setup();
  // 管理員原本的登入：一台已登入的，一台還在等第二因子的。
  const pending = (await login('root')).body;
  assert.equal(pending.totpRequired, true);
  const link = await rescueLink();
  clock.t = T0 + RESCUE_TTL_MS - 1;

  const rescued = await rescue(link.code);
  assert.equal(rescued.status, 200);
  assert.equal(rescued.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(rescued.body).sort(), ['absoluteExpiresAt', 'expiresAt', 'member', 'mustChangeCredentials', 'passwordResetUntil', 'token', 'totpRequired']);
  assert.equal(rescued.body.totpRequired, false, '救援不等第二因子');
  assert.equal(rescued.body.passwordResetUntil, clock.t + RESCUE_PASSWORD_WINDOW_MS);
  assert.deepEqual(rescued.body.member, { id: admin.id, name: 'Root', isAdmin: true });
  const token = rescued.body.token;
  assert.equal((await me(token)).status, 200);
  assert.equal((await me(admin.token)).status, 401, '其他裝置登出了');
  assert.equal((await me(pending.token)).status, 401);

  // 稽核紀錄與通知。
  const audit = (await db.all("SELECT event, actor_id, ip FROM audit_log WHERE event IN ('rescue.use', 'device.new') AND at = ? ORDER BY id", [clock.t])).map((r) => ({ ...r }));
  assert.deepEqual(audit, [
    { event: 'rescue.use', actor_id: admin.id, ip: '10.0.8.9' },
    { event: 'device.new', actor_id: admin.id, ip: '10.0.8.9' },
  ]);
  const notices = (await call('GET', '/api/me/notices', { token })).body.notices;
  assert.deepEqual(notices.slice(0, 2).map((n) => n.kind).sort(), ['device.new', 'rescue.use']);

  // 不用舊密碼、也不用第二因子就能設新密碼；這個資格用一次就沒了。
  assert.equal((await changePassword(token, { password: 'short' })).status, 400);
  assert.equal((await changePassword(token, { password: PASSWORD })).body.error.reason, 'unchanged');
  const changed = await changePassword(token, { password: NEW_PASSWORD });
  assert.equal(changed.status, 200);
  assert.equal((await db.get("SELECT detail FROM audit_log WHERE event = 'password.change'")).detail, 'after rescue, other devices logged out');
  assert.equal((await changePassword(token, { password: 'yet-another-passphrase-3' })).status, 400, '第二次要帶舊密碼');
  // 救援登入算驗證過：可以停用遺失的驗證器。
  assert.deepEqual((await call('POST', '/api/me/totp/disable', { token })).body, { ok: true });
  const session = await login('root', NEW_PASSWORD);
  assert.equal(session.status, 200);
  assert.equal(session.body.totpRequired, false);
});

test('不帶舊密碼設新密碼的資格只有 30 分鐘', async () => {
  const { rescueLink, rescue, changePassword, clock } = await setup();
  const token = (await rescue((await rescueLink()).code)).body.token;
  clock.t = T0 + RESCUE_PASSWORD_WINDOW_MS;
  assert.equal((await changePassword(token, { password: NEW_PASSWORD })).status, 400);
  clock.t -= 1;
  assert.equal((await changePassword(token, { password: NEW_PASSWORD })).status, 200);
});

test('無效的救援連結：過期、格式不對、不存在、那個人不再是啟用中的管理員，回應都相同', async () => {
  const { rescueLink, rescue, clock, admin, db } = await setup();
  const expired = await rescueLink();
  clock.t = T0 + RESCUE_TTL_MS;
  const responses = [await rescue(expired.code), await rescue('A'.repeat(43)), await rescue('short'), await rescue(undefined), await rescue(7)];
  const demoted = await rescueLink();
  await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", [admin.id]);
  responses.push(await rescue(demoted.code));
  for (const res of responses) {
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: { code: 'RESCUE_INVALID', message: 'This rescue link is not valid' } });
  }
  assert.equal((await db.get("SELECT count(*) AS n FROM devices WHERE created_at >= ?", [T0 + 1])).n, 0);
});

test('還在用初始帳號 admin 的管理員救援之後，可以不帶舊密碼改掉帳號與密碼', async () => {
  const clock = { t: T0 };
  const ctx = await createTestApp({ env: { ADMIN_PASSWORD: PASSWORD }, now: () => clock.t });
  await prepareFirstRun({ db: ctx.db, config: ctx.config, passwords: ctx.passwords, now: () => clock.t });
  const link = await createRescueLink({ db: ctx.db, now: () => clock.t });
  const rescued = await ctx.call('POST', '/api/auth/rescue', { body: { code: link.code } });
  assert.equal(rescued.body.mustChangeCredentials, true);
  const token = rescued.body.token;
  // 他唯一能呼叫的就是改帳密；沒有救援資格的話，它要的是他不知道的密碼。
  assert.equal((await ctx.call('PUT', '/api/me/password', { token, body: { password: NEW_PASSWORD } })).body.error.code, 'MUST_CHANGE_CREDENTIALS');
  const changed = await ctx.call('POST', '/api/me/credentials', { token, body: { username: 'real.admin', password: NEW_PASSWORD } });
  assert.equal(changed.status, 200);
  assert.equal((await ctx.call('GET', '/api/me', { token })).body.mustChangeCredentials, false);
  assert.equal((await ctx.call('POST', '/api/auth/password', { body: { username: 'real.admin', password: NEW_PASSWORD } })).status, 200);
});

// ── 救援腳本 ────────────────────────────────────────────────────────────────

/** 在暫存資料夾建立一個真的資料庫檔，裡面有管理員 root 與成員 alice。 */
async function siteOnDisk() {
  const dataDir = makeTempDir('aigile-rescue-');
  const db = await createTestDb({ dataDir });
  const ctx = await createTestApp({ db });
  const admin = await seedHuman(db, { name: 'Root', isAdmin: true });
  await seedCredentials(db, ctx.passwords, { participantId: admin.id, username: 'root', password: PASSWORD });
  const alice = await seedHuman(db, { name: 'Alice' });
  await seedCredentials(db, ctx.passwords, { participantId: alice.id, username: 'alice', password: PASSWORD });
  const script = (args = [], env = {}) => run(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, DATA_DIR: dataDir, ...env } });
  return { ...ctx, dataDir, admin, alice, script, cleanup: async () => (await db.close(), rmSync(dataDir, { recursive: true, force: true })) };
}

test('驗收：執行救援腳本得到連結，用它登入並設新密碼（伺服器開著的同時執行）', async () => {
  const site = await siteOnDisk();
  try {
    const { stdout } = await site.script(['--origin', 'https://switch.example.com']);
    const match = stdout.match(/^\[rescue\] {3}https:\/\/switch\.example\.com\/rescue#code=([A-Za-z0-9_-]{43})$/m);
    assert.ok(match, stdout);
    assert.match(stdout, /administrator "Root" \(username root\)/);
    assert.match(stdout, /within 15 minutes/);

    const rescued = await site.call('POST', '/api/auth/rescue', { body: { code: match[1] } });
    assert.equal(rescued.status, 200);
    assert.equal((await site.call('PUT', '/api/me/password', { token: rescued.body.token, body: { password: NEW_PASSWORD } })).status, 200);
    assert.equal((await site.call('GET', '/api/me', { token: site.admin.token })).status, 401);
    // 是誰在主機上執行的，記在救援連結那一列。
    assert.match((await site.db.get('SELECT created_by FROM rescue_links')).created_by, /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/);
  } finally {
    await site.cleanup();
  }
});

test('救援腳本：帳號不是管理員就拒絕；找不到資料庫時不會建立一個新的', async () => {
  const site = await siteOnDisk();
  try {
    assert.match((await site.script(['root'])).stdout, /rescue#code=/);
    for (const args of [['alice'], ['nobody.here']]) {
      await assert.rejects(() => site.script(args), (err) => err.code === 1 && /only for the administrator/.test(err.stderr) && !/rescue#code=/.test(err.stdout), args[0]);
    }
    await assert.rejects(() => site.script(['--frobnicate']), (err) => err.code === 1 && /unknown option/.test(err.stderr));
    await assert.rejects(() => site.script(['--origin', 'not a url']), (err) => err.code === 1);
    assert.equal((await site.db.get('SELECT count(*) AS n FROM rescue_links')).n, 1);

    const empty = makeTempDir('aigile-rescue-empty-');
    try {
      await assert.rejects(() => site.script([], { DATA_DIR: empty }), (err) => err.code === 1 && /no database at/.test(err.stderr));
      assert.equal(existsSync(join(empty, DB_FILE)), false, '腳本建立了一個空的資料庫');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    await site.cleanup();
  }
});
