// 邀請連結：建立、列出、重新產生、取消、看邀請、用邀請。濫用情境在 test/abuse/session.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { INVITE_TTL_MS } from '../src/auth/invites.js';
import { hashToken } from '../src/auth/tokens.js';
import { createTestApp, seedAi, seedCredentials, seedHuman } from './helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const T0 = 1_800_000_000_000;
const DAY = 24 * 3_600_000;
const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 一個 app，裡面有管理員 Root 與一般成員 Alice。時間由 clock 控制。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  // 種子裝置的閒置期限預設只有一小時；這裡的測試會把時間快轉好幾天。
  const admin = await seedHuman(ctx.db, { name: 'Root', isAdmin: true, at: T0, expiresAt: T0 + 30 * DAY });
  const alice = await seedHuman(ctx.db, { name: 'Alice', at: T0, expiresAt: T0 + 30 * DAY });
  const invite = async (body = { name: 'Bob' }) => {
    const res = await ctx.call('POST', '/api/invites', { token: admin.token, body });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };
  const accept = (code, extra = {}, headers = {}) =>
    ctx.call('POST', '/api/auth/invite', { body: { code, username: 'bobby', password: PASSWORD, ...extra }, headers: { 'user-agent': CHROME_MAC, 'x-test-ip': '10.0.3.1', ...headers } });
  const peek = (code) => ctx.call('POST', '/api/auth/invite/peek', { body: { code } });
  return { ...ctx, clock, admin, alice, invite, accept, peek };
}

test('驗收：邀請連結能建立新成員並登入；第二次使用失敗', async () => {
  const { invite, accept, peek, call, db, admin } = await setup();
  const created = await invite({ name: 'Bob', role: 'Backend' });
  assert.match(created.code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.path, `/invite#code=${created.code}`);
  assert.deepEqual({ ...created, code: '', path: '' }, { id: created.id, code: '', path: '', name: 'Bob', role: 'Backend', projects: [], expiresAt: T0 + DAY });

  assert.deepEqual((await peek(created.code)).body, { valid: true, name: 'Bob' });

  const joined = await accept(created.code);
  assert.equal(joined.status, 201);
  assert.equal(joined.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(joined.body).sort(), ['absoluteExpiresAt', 'expiresAt', 'member', 'mustChangeCredentials', 'token', 'totpRequired']);
  assert.match(joined.body.token, /^dv_[A-Za-z0-9_-]{43}$/);
  assert.equal(joined.body.member.name, 'Bob');
  assert.equal(joined.body.member.isAdmin, false);
  assert.equal(joined.body.mustChangeCredentials, false);

  // 拿到的裝置登入真的能用，而且是一位新的、不是管理員的人類。
  const me = await call('GET', '/api/me', { token: joined.body.token });
  assert.equal(me.status, 200);
  assert.deepEqual(
    { id: me.body.id, kind: me.body.kind, name: me.body.name, role: me.body.role, isAdmin: me.body.isAdmin },
    { id: joined.body.member.id, kind: 'human', name: 'Bob', role: 'Backend', isAdmin: false },
  );
  assert.notEqual(me.body.id, admin.id);
  // 設定的帳號密碼之後可以用來登入。
  const login = await call('POST', '/api/auth/password', { body: { username: 'bobby', password: PASSWORD } });
  assert.equal(login.status, 200);
  assert.equal(login.body.member.id, me.body.id);

  // 第二次使用：失敗，而且沒有多建立任何東西。
  const again = await accept(created.code, { username: 'bobby2' });
  assert.equal(again.status, 403);
  assert.deepEqual(again.body, { error: { code: 'INVITE_INVALID', message: 'This invite is not valid' } });
  assert.deepEqual((await peek(created.code)).body, { valid: false });
  assert.equal((await db.get("SELECT count(*) AS n FROM participants WHERE name = 'Bob'")).n, 1);
  assert.equal((await db.get('SELECT count(*) AS n FROM credentials')).n, 1);
});

test('資料庫只存邀請碼的雜湊；稽核紀錄與通知裡沒有邀請碼、密碼、Token', async () => {
  const { invite, accept, db, admin } = await setup();
  const created = await invite();
  const joined = await accept(created.code);
  const row = await db.get('SELECT token_hash, used_at, used_by, created_by FROM invites WHERE id = ?', [created.id]);
  assert.deepEqual({ ...row }, { token_hash: await hashToken(created.code), used_at: T0, used_by: joined.body.member.id, created_by: admin.id });

  const dump = JSON.stringify([
    await db.all('SELECT * FROM invites'),
    await db.all('SELECT * FROM audit_log'),
    await db.all('SELECT * FROM account_notices'),
    await db.all('SELECT * FROM devices'),
    await db.all('SELECT * FROM credentials'),
  ]);
  for (const secret of [created.code, PASSWORD, joined.body.token, joined.body.token.slice(3)]) assert.ok(!dump.includes(secret));

  const events = await db.all('SELECT event, actor_id, target, ip, result, detail FROM audit_log ORDER BY id');
  const deviceId = (await db.get('SELECT id FROM devices WHERE token_hash = ?', [await hashToken(joined.body.token)])).id;
  assert.deepEqual(events.map((r) => ({ ...r })), [
    { event: 'invite.create', actor_id: admin.id, target: created.id, ip: '127.0.0.1', result: 'ok', detail: '' },
    { event: 'device.new', actor_id: joined.body.member.id, target: deviceId, ip: '10.0.3.1', result: 'ok', detail: 'via invite' },
    { event: 'invite.use', actor_id: joined.body.member.id, target: created.id, ip: '10.0.3.1', result: 'ok', detail: '' },
  ]);
  const notice = await db.get('SELECT participant_id, kind, detail FROM account_notices');
  assert.equal(notice.participant_id, joined.body.member.id);
  assert.deepEqual(JSON.parse(notice.detail), { deviceId, label: 'Chrome · macOS', ip: '10.0.3.1', via: 'invite' });
});

test('建立邀請：只有管理員可以；欄位不合規則回 400，名稱已經有人用回 409', async () => {
  const { call, db, admin, alice } = await setup();
  const ai = await seedAi(db, { ownerId: admin.id });
  const post = (body, token = admin.token) => call('POST', '/api/invites', { token, body });

  assert.equal((await post({ name: 'Bob' }, alice.token)).body.error.code, 'ADMIN_ONLY');
  assert.equal((await post({ name: 'Bob' }, ai.token)).body.error.code, 'HUMAN_ONLY');
  assert.equal((await call('POST', '/api/invites', { body: { name: 'Bob' } })).status, 401);
  assert.equal((await call('GET', '/api/invites', { token: alice.token })).status, 403);

  await db.run('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)', ['proj_1', 'One', T0]);
  const bad = [
    [{}, 'INVALID_NAME'],
    [{ name: '' }, 'INVALID_NAME'],
    [{ name: '   ' }, 'INVALID_NAME'],
    [{ name: 'x'.repeat(41) }, 'INVALID_NAME'],
    [{ name: 'Bob\u0000' }, 'INVALID_NAME'],
    [{ name: 'Bob\nAdmin' }, 'INVALID_NAME'],
    [{ name: 'Bob‮gnp.exe' }, 'INVALID_NAME'],
    [{ name: 'Bob\ud800' }, 'INVALID_NAME'], // 落單的代理字元
    [{ name: 'Bo\u200Db' }, 'INVALID_NAME'], // 拉丁字母之間的連接字元：看不見，只能用來做出長得一樣的名稱
    [{ name: 'Bob\u200B' }, 'INVALID_NAME'],
    [{ name: '\u200DBob' }, 'INVALID_NAME'],
    [{ name: '\u0645\u06CC\u200C' }, 'INVALID_NAME'], // 連接字元在結尾
    [{ name: ['Bob'] }, 'INVALID_NAME'],
    [{ name: 'Bob', role: 'x'.repeat(61) }, 'INVALID_ROLE'],
    [{ name: 'Bob', role: 7 }, 'INVALID_ROLE'],
    [{ name: 'Bob', expiresIn: '30d' }, 'INVALID_EXPIRY'],
    [{ name: 'Bob', expiresIn: 900000 }, 'INVALID_EXPIRY'],
    [{ name: 'Bob', expiresIn: 'constructor' }, 'INVALID_EXPIRY'],
    [{ name: 'Bob', projects: 'proj_1' }, 'INVALID_PROJECTS'],
    [{ name: 'Bob', projects: ['proj_1', 'proj_1'] }, 'INVALID_PROJECTS'],
    [{ name: 'Bob', projects: [{ id: 'proj_1' }] }, 'INVALID_PROJECTS'],
    [{ name: 'Bob', projects: ["x' OR '1'='1"] }, 'INVALID_PROJECTS'],
    [{ name: 'Bob', projects: Array.from({ length: 51 }, (_, i) => `p${i}`) }, 'INVALID_PROJECTS'],
    [{ name: 'Bob', projects: ['proj_1', 'proj_nope'] }, 'UNKNOWN_PROJECT'],
  ];
  for (const [body, code] of bad) {
    const res = await post(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, code, JSON.stringify(body));
  }
  // 名稱不分大小寫地比對現有成員。
  const taken = await post({ name: 'alice' });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, 'NAME_TAKEN');
  assert.equal((await db.get('SELECT count(*) AS n FROM invites')).n, 0);

  // 對照組：合法的寫得進去，名稱會去掉頭尾空白。
  const ok = await post({ name: '  Bob  ', role: ' QA ', projects: ['proj_1'], expiresIn: '7d' });
  assert.equal(ok.status, 201);
  assert.deepEqual({ name: ok.body.name, role: ok.body.role, projects: ok.body.projects, expiresAt: ok.body.expiresAt }, { name: 'Bob', role: 'QA', projects: ['proj_1'], expiresAt: T0 + 7 * DAY });
  // 正常拼寫會用到連接字元的文字與表情符號收得進去：波斯文的 ZWNJ、用 ZWJ 接起來的表情符號。
  for (const name of ['\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645', 'Dev \u{1F469}\u200D\u{1F4BB}', '\u0915\u094D\u200D\u0937']) {
    const res = await post({ name });
    assert.equal(res.status, 201, name);
    assert.equal(res.body.name, name);
  }
});

test('同一個名稱同時只能有一條有效的邀請；同時建立也只有一條成功', async () => {
  const { call, invite, accept, admin, clock, db } = await setup();
  const post = (body) => call('POST', '/api/invites', { token: admin.token, body });
  const first = await invite({ name: 'Alex', expiresIn: '15m' });
  const second = await post({ name: 'alex' });
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, 'NAME_TAKEN');

  // 同時送出 10 個：檢查寫在 INSERT 的條件裡，不是先查再寫。
  const burst = await Promise.all(Array.from({ length: 10 }, () => post({ name: 'Casey' })));
  assert.deepEqual(burst.map((r) => r.status).sort(), [201, ...Array(9).fill(409)]);
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'invite.create'")).n, 2, '沒建立的不留紀錄');

  // 過期、取消之後，名稱可以再用來發新的邀請。
  clock.t = T0 + 16 * 60_000;
  const replacement = await post({ name: 'Alex' });
  assert.equal(replacement.status, 201);
  // 過期的那一條不能再重新產生：它復活就會有兩條同名的有效邀請。取消新的那一條之後才可以。
  const blocked = await call('POST', `/api/invites/${first.id}/regenerate`, { token: admin.token, body: {} });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'NAME_TAKEN');
  assert.equal((await accept(first.code)).status, 403);
  assert.equal((await call('POST', `/api/invites/${replacement.body.id}/cancel`, { token: admin.token })).status, 200);
  assert.equal((await call('POST', `/api/invites/${first.id}/regenerate`, { token: admin.token, body: {} })).status, 200);
});

test('有效時間只有 15 分鐘、1 小時、24 小時、7 天四種；到期的那一毫秒就失效', async () => {
  const { invite, peek, accept, clock } = await setup();
  assert.deepEqual(INVITE_TTL_MS, { '15m': 900_000, '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 });
  for (const [expiresIn, ms] of Object.entries(INVITE_TTL_MS)) {
    clock.t = T0;
    const created = await invite({ name: `Guest ${expiresIn}`, expiresIn });
    assert.equal(created.expiresAt, T0 + ms);
    clock.t = T0 + ms - 1;
    assert.deepEqual((await peek(created.code)).body, { valid: true, name: `Guest ${expiresIn}` });
    clock.t = T0 + ms;
    assert.deepEqual((await peek(created.code)).body, { valid: false });
    assert.equal((await accept(created.code, { username: `guest.${expiresIn}` })).status, 403);
  }
});

test('peek 只回「有效與否、預帶的名稱」，不回專案、角色、建立者', async () => {
  const { invite, peek, db } = await setup();
  await db.run('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)', ['proj_secret', 'Secret Launch', T0]);
  const created = await invite({ name: 'Bob', role: 'Spy', projects: ['proj_secret'] });
  const res = await peek(created.code);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.text, '{"valid":true,"name":"Bob"}');
  // 格式不對的邀請碼：一樣是 valid: false，不是 400 或 500。
  for (const code of [undefined, '', 'short', 'x'.repeat(43) + '\u0000', { $ne: null }, created.code + 'A', created.id]) {
    const bad = await peek(code);
    assert.equal(bad.status, 200, JSON.stringify(code));
    assert.deepEqual(bad.body, { valid: false });
  }
});

test('用邀請時帳號或密碼不合規則：回 400，邀請沒有被用掉', async () => {
  const { invite, accept, peek, db, passwords, alice } = await setup();
  await seedCredentials(db, passwords, { participantId: alice.id, username: 'alice', password: PASSWORD });
  const created = await invite();
  const bad = [
    [{ username: 'ab' }, 400, 'INVALID_USERNAME'],
    [{ username: undefined }, 400, 'INVALID_USERNAME'],
    [{ username: 'admin' }, 400, 'USERNAME_RESERVED'],
    [{ password: 'short' }, 400, 'WEAK_PASSWORD'],
    [{ password: undefined }, 400, 'WEAK_PASSWORD'],
    [{ password: 'bobby' }, 400, 'WEAK_PASSWORD'],
    [{ username: 'ALICE' }, 409, 'USERNAME_TAKEN'],
  ];
  for (const [extra, status, code] of bad) {
    const res = await accept(created.code, extra);
    assert.equal(res.status, status, JSON.stringify(extra));
    assert.equal(res.body.error.code, code, JSON.stringify(extra));
  }
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 2, '沒有多出成員');
  assert.equal((await db.get('SELECT count(*) AS n FROM devices')).n, 2, '沒有多出裝置');
  assert.deepEqual((await peek(created.code)).body, { valid: true, name: 'Bob' });
  assert.equal((await accept(created.code)).status, 201, '改對之後同一條邀請還能用');
});

test('邀請建立之後名稱被別人用掉：回 409 NAME_TAKEN，邀請沒有被用掉', async () => {
  const { invite, accept, db } = await setup();
  const created = await invite({ name: 'Bob' });
  await seedHuman(db, { name: 'BOB', at: T0 });
  const res = await accept(created.code);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'NAME_TAKEN');
  assert.equal((await db.get('SELECT used_at FROM invites WHERE id = ?', [created.id])).used_at, null);
  assert.equal((await db.get('SELECT count(*) AS n FROM credentials')).n, 0);
});

test('重新產生：舊的邀請碼立刻失效，新的可以用；過期的也可以重新產生', async () => {
  const { invite, accept, peek, call, admin, alice, clock, db } = await setup();
  const created = await invite({ name: 'Bob', expiresIn: '15m' });
  const regenerate = (id, body = {}, token = admin.token) => call('POST', `/api/invites/${id}/regenerate`, { token, body });

  assert.equal((await regenerate(created.id, {}, alice.token)).status, 403);
  // 唯一的欄位可以不填，所以完全不帶本文也可以，有效時間是預設的 24 小時。不是 JSON 的本文還是 400。
  const bare = await call('POST', `/api/invites/${created.id}/regenerate`, { token: admin.token });
  assert.equal(bare.status, 200);
  assert.equal(bare.body.expiresAt, T0 + DAY);
  assert.equal((await call('POST', `/api/invites/${created.id}/regenerate`, { token: admin.token, body: [] })).status, 400);
  clock.t = T0 + 2 * DAY; // 已經過期
  assert.deepEqual((await peek(created.code)).body, { valid: false });
  const renewed = await regenerate(created.id, { expiresIn: '1h' });
  assert.equal(renewed.status, 200);
  assert.deepEqual(Object.keys(renewed.body).sort(), ['code', 'expiresAt', 'id', 'path']);
  assert.equal(renewed.body.id, created.id);
  assert.equal(renewed.body.expiresAt, clock.t + 3_600_000);
  assert.notEqual(renewed.body.code, created.code);

  assert.deepEqual((await peek(created.code)).body, { valid: false });
  assert.deepEqual((await peek(renewed.body.code)).body, { valid: true, name: 'Bob' });
  assert.equal((await accept(created.code)).status, 403);
  assert.equal((await accept(renewed.body.code)).status, 201);

  // 已經用過的、不存在的、ID 格式不對的：404。有效時間不對：400。
  for (const id of [created.id, 'inv_AAAAAAAAAAAAAAAAAAAAAA', 'nope']) {
    const res = await regenerate(id);
    assert.equal(res.status, 404, id);
    assert.equal(res.body.error.code, 'NOT_FOUND');
  }
  assert.equal((await regenerate(created.id, { expiresIn: 'forever' })).status, 400);
  assert.deepEqual((await db.all("SELECT event FROM audit_log WHERE event LIKE 'invite.%' ORDER BY id")).map((r) => r.event), ['invite.create', 'invite.regenerate', 'invite.regenerate', 'invite.use']);
});

test('取消：邀請立刻失效；已用過、已取消、不存在的回 404', async () => {
  const { invite, accept, peek, call, admin, alice, db } = await setup();
  const created = await invite();
  const cancel = (id, token = admin.token) => call('POST', `/api/invites/${id}/cancel`, { token });
  assert.equal((await cancel(created.id, alice.token)).status, 403);
  assert.deepEqual((await peek(created.code)).body, { valid: true, name: 'Bob' }, '對照組：取消前有效');

  assert.deepEqual((await cancel(created.id)).body, { ok: true });
  assert.deepEqual((await peek(created.code)).body, { valid: false });
  assert.equal((await accept(created.code)).status, 403);
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 2);

  for (const id of [created.id, 'inv_AAAAAAAAAAAAAAAAAAAAAA', 'nope']) assert.equal((await cancel(id)).status, 404, id);
  assert.equal((await call('POST', `/api/invites/${created.id}/regenerate`, { token: admin.token, body: {} })).status, 404, '取消的不能重新產生');
  const used = await invite({ name: 'Carol' });
  assert.equal((await accept(used.code, { username: 'carol' })).status, 201);
  assert.equal((await cancel(used.id)).status, 404, '用過的不能取消');
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'invite.cancel'")).n, 1);
});

test('清單：列出每一條邀請的狀態，不含邀請碼與雜湊', async () => {
  const { invite, accept, call, admin, clock } = await setup();
  const pending = await invite({ name: 'Pending', expiresIn: '7d' });
  clock.t = T0 + 1;
  const used = await invite({ name: 'Used', expiresIn: '7d' });
  clock.t = T0 + 2;
  const cancelled = await invite({ name: 'Cancelled', expiresIn: '7d' });
  clock.t = T0 + 3;
  const expired = await invite({ name: 'Expired', expiresIn: '15m' });
  const joined = await accept(used.code, { username: 'used.one' });
  await call('POST', `/api/invites/${cancelled.id}/cancel`, { token: admin.token });
  clock.t = T0 + DAY;

  const list = await call('GET', '/api/invites', { token: admin.token });
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.invites.map((i) => ({ id: i.id, name: i.name, status: i.status, usedBy: i.usedBy })),
    [
      { id: expired.id, name: 'Expired', status: 'expired', usedBy: null },
      { id: cancelled.id, name: 'Cancelled', status: 'cancelled', usedBy: null },
      { id: used.id, name: 'Used', status: 'used', usedBy: joined.body.member.id },
      { id: pending.id, name: 'Pending', status: 'pending', usedBy: null },
    ],
  );
  assert.deepEqual(Object.keys(list.body.invites[0]).sort(), ['createdAt', 'expiresAt', 'id', 'name', 'projects', 'role', 'status', 'usedAt', 'usedBy']);
  for (const secret of [pending.code, used.code, cancelled.code, expired.code]) assert.ok(!list.text.includes(secret));
  assert.doesNotMatch(list.text, /[0-9a-f]{64}/, '回應裡沒有雜湊');
});

test('綁定既有成員的邀請（重設登入，還沒做）：一律當成無效，不能用來登入成那位成員', async () => {
  const { accept, peek, db, admin, alice } = await setup();
  const code = 'R'.repeat(43);
  await db.run('INSERT INTO invites (id, token_hash, name, participant_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
    'inv_RRRRRRRRRRRRRRRRRRRRRR', await hashToken(code), 'Alice', alice.id, admin.id, T0, T0 + DAY,
  ]);
  assert.deepEqual((await peek(code)).body, { valid: false });
  assert.equal((await accept(code)).status, 403);
  assert.equal((await db.get('SELECT count(*) AS n FROM devices WHERE participant_id = ?', [alice.id])).n, 1);
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 2);
});
