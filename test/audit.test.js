// 稽核紀錄：只增不改、內容不含憑證、事件清單、查詢。濫用情境在 test/abuse/recovery.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUDIT_DETAIL_MAX, AUDIT_EVENTS, AUDIT_PAGE_MAX, assertNoSecrets, auditStatement, ifDeviceExists } from '../src/audit.js';
import { hashToken, newPairCode, newSecret, newToken, randId, TOKEN_PREFIX } from '../src/auth/tokens.js';
import { formatBackupCode, newBackupCode, newTotpSecret, otpauthUrl } from '../src/auth/totp.js';
import { createTestApp, createTestDb, seedAi, seedHuman } from './helpers.js';

const T0 = 1_800_000_000_000;
const SRC = fileURLToPath(new URL('../src', import.meta.url));

async function setup() {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t });
  const admin = await seedHuman(ctx.db, { name: 'Root', isAdmin: true, at: T0 });
  const alice = await seedHuman(ctx.db, { name: 'Alice', at: T0 });
  const write = (event, fields) => {
    const statement = auditStatement(event, { at: clock.t, result: 'ok', ...fields });
    return ctx.db.run(statement.sql, statement.params);
  };
  const query = (params = {}, token = admin.token) => ctx.call('GET', `/api/admin/audit?${new URLSearchParams(params)}`, { token });
  return { ...ctx, clock, admin, alice, write, query };
}

// ── 寫入 ────────────────────────────────────────────────────────────────────

test('auditStatement：事件要在清單裡、結果只有 ok 與 fail、時間要合法', () => {
  const ok = auditStatement('login.ok', { at: T0, actorId: 'p_x', target: 'alice', ip: '10.0.0.1', result: 'ok', detail: 'device dev_abc' });
  assert.deepEqual(ok.params, [T0, 'login.ok', 'p_x', 'alice', '10.0.0.1', 'ok', 'device dev_abc']);
  assert.match(ok.sql, /^INSERT INTO audit_log /);
  assert.throws(() => auditStatement('login.okay', { at: T0, result: 'ok' }), /unknown event/);
  assert.throws(() => auditStatement('login.ok', { at: T0, result: 'yes' }), TypeError);
  assert.throws(() => auditStatement('login.ok', { at: 0, result: 'ok' }), TypeError);
  assert.throws(() => auditStatement('login.ok', { at: T0, result: 'ok', detail: 'x '.repeat(AUDIT_DETAIL_MAX) }), /too long/);
  assert.throws(() => auditStatement('login.ok', { at: T0, result: 'ok', detail: 7 }), TypeError);
  assert.throws(() => auditStatement('login.ok', { at: T0, result: 'ok' }, { sql: 'EXISTS (SELECT 1)' }), TypeError);
  // 計畫列的事件都在清單裡。
  for (const event of ['login.ok', 'login.fail', 'device.new', 'device.logout', 'password.change', 'rescue.use', 'invite.create', 'invite.use', 'totp.enable', 'totp.disable', 'admin.transfer', 'member.disable']) {
    assert.ok(AUDIT_EVENTS.includes(event), event);
  }
  assert.equal(new Set(AUDIT_EVENTS).size, AUDIT_EVENTS.length);
});

test('有條件的寫入：條件成立才寫', async () => {
  const db = await createTestDb();
  const human = await seedHuman(db);
  const when = (deviceId) => auditStatement('device.new', { at: T0, actorId: human.id, target: deviceId, result: 'ok' }, ifDeviceExists(deviceId));
  await db.batch([when(human.deviceId), when('dev_AAAAAAAAAAAAAAAAAAAAAA')]);
  assert.deepEqual((await db.all('SELECT target FROM audit_log')).map((r) => r.target), [human.deviceId]);
  await db.close();
});

test('內容長得像憑證就拒絕：Token、一次性密鑰、雜湊、TOTP 密鑰與代碼、配對碼、備用碼', async () => {
  const pairCode = newPairCode();
  const secrets = {
    'device token': newToken(TOKEN_PREFIX.device),
    'AI token': newToken(TOKEN_PREFIX.ai),
    'token without prefix': newToken(TOKEN_PREFIX.device).slice(3),
    'invite / rescue / pairing secret': newSecret(),
    'token hash': await hashToken('x'),
    'password hash': 'scrypt$16384$8$1$c2FsdA$aGFzaA',
    'TOTP secret': newTotpSecret(),
    'TOTP setup URL': otpauthUrl({ secret: 'MZXW6YTBOI', account: 'a' }),
    'TOTP code': '012345',
    'pairing code as shown': `${pairCode.slice(0, 4)}-${pairCode.slice(4)}`,
    'backup code': formatBackupCode(newBackupCode()),
  };
  for (const [what, secret] of Object.entries(secrets)) {
    for (const text of [secret, `device ${secret}`, `code=${secret};`, `${secret} was used`]) {
      assert.throws(() => assertNoSecrets(text), TypeError, `${what}: ${text.slice(0, 20)}…`);
      assert.throws(() => auditStatement('login.fail', { at: T0, result: 'fail', detail: text }), TypeError, what);
      // target 放的是帳號，帳號裡有六個數字很平常，所以六位數只在 detail 檢查。
      if (what !== 'TOTP code') assert.throws(() => auditStatement('login.fail', { at: T0, result: 'fail', target: text }), TypeError, what);
    }
  }
  // 錯誤訊息裡不放內容本身（它會進日誌）。
  try {
    assertNoSecrets(secrets['device token']);
  } catch (err) {
    assert.ok(!err.message.includes(secrets['device token'].slice(3, 20)));
  }
});

test('正常的內容不會被誤判：識別碼、IP、帳號、程式裡實際寫的每一種 detail', () => {
  // 識別碼是亂數，偶爾會剛好含有六個連續的數字或一長串大寫字母；先拿掉識別碼再檢查，所以怎麼抽都不會誤判。
  for (let i = 0; i < 5000; i++) {
    const id = randId(['p', 'dev', 'inv', 'pair', 'resc'][i % 5]);
    assertNoSecrets(`device ${id}, second factor skipped, other devices logged out`);
    assertNoSecrets(id, 'target');
  }
  assertNoSecrets('dev_123456AAAAAAAAAAAAAAAA', 'target'); // 剛好含六個數字的識別碼
  const fine = [
    '',
    'via password',
    'via rescue',
    'new device from 203.0.113.254',
    'new device from 2001:db8:85a3:8d3:1319:8a2e:370:7348',
    'new device from unknown',
    'wrong_password',
    'no_such_account',
    'account_disabled',
    'password accepted, second factor pending',
    'second factor, backup code',
    'initial credentials replaced after rescue',
    'this device',
    'bind',
    'a.very-long_username.with-30ch', // 帳號最長 30 個字
    'abcdefghijklmnopqrstuvwxyz1234', // 30 個字、沒有分隔符號
    'p_AbCdEfGhIjKlMnOpQrStUv',
    '2026 members, 12345 rows, 1234567 bytes',
  ];
  for (const text of fine) {
    assertNoSecrets(text);
    assertNoSecrets(text, 'target');
  }
  for (const username of ['emp123456', '123456', 'a.20261206-b']) assertNoSecrets(username, 'target');
});

test('程式裡沒有任何一處繞過稽核模組直接寫 audit_log', () => {
  const offenders = [];
  for (const entry of readdirSync(SRC, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const file = join(entry.parentPath, entry.name);
    if (file.endsWith(join('src', 'audit.js'))) continue;
    if (/\b(?:INTO|UPDATE|FROM)\s+audit_log\b/i.test(readFileSync(file, 'utf8'))) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

// ── 只增不改 ────────────────────────────────────────────────────────────────

test('升級後的舊資料庫也有擋 UPDATE 與 DELETE 的觸發器', async () => {
  const db = await createTestDb();
  const triggers = await db.all("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' ORDER BY name");
  assert.deepEqual(triggers.map((r) => ({ ...r })), [
    { name: 'audit_log_no_delete', tbl_name: 'audit_log' },
    { name: 'audit_log_no_replace', tbl_name: 'audit_log' },
    { name: 'audit_log_no_update', tbl_name: 'audit_log' },
  ]);
  await db.close();
});

// ── 查詢 ────────────────────────────────────────────────────────────────────

test('GET /api/admin/audit：最新的在前，欄位固定，可以依事件、成員、結果、時間篩選', async () => {
  const { write, query, clock, admin, alice } = await setup();
  await write('login.ok', { actorId: alice.id, target: 'alice', ip: '10.0.0.1', detail: 'device dev_x' });
  clock.t = T0 + 1000;
  await write('login.fail', { target: 'alice', ip: '10.0.0.2', result: 'fail', detail: 'wrong_password' });
  clock.t = T0 + 2000;
  await write('device.logout', { actorId: alice.id, target: alice.deviceId, ip: '10.0.0.1', detail: 'this device' });
  clock.t = T0 + 3000;
  await write('invite.create', { actorId: admin.id, target: 'inv_x' });

  const all = await query();
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(all.body).sort(), ['entries', 'nextBefore']);
  assert.equal(all.body.nextBefore, null);
  assert.deepEqual(all.body.entries.map((e) => e.event), ['invite.create', 'device.logout', 'login.fail', 'login.ok']);
  assert.deepEqual(all.body.entries[3], { id: all.body.entries[3].id, at: T0, event: 'login.ok', actorId: alice.id, target: 'alice', ip: '10.0.0.1', result: 'ok', detail: 'device dev_x' });
  assert.deepEqual(all.body.entries[2].actorId, null);

  const events = async (params) => (await query(params)).body.entries.map((e) => e.event);
  assert.deepEqual(await events({ event: 'login.fail' }), ['login.fail']);
  assert.deepEqual(await events({ actor: alice.id }), ['device.logout', 'login.ok']);
  assert.deepEqual(await events({ result: 'fail' }), ['login.fail']);
  assert.deepEqual(await events({ from: String(T0 + 1000), to: String(T0 + 3000) }), ['device.logout', 'login.fail'], 'from 含、to 不含');
  assert.deepEqual(await events({ actor: alice.id, event: 'login.ok', result: 'ok' }), ['login.ok']);
  assert.deepEqual(await events({ actor: admin.id, event: 'login.ok' }), []);
});

test('GET /api/admin/audit：用編號當游標分頁，翻頁的同時有新紀錄也不會重複或漏掉', async () => {
  const { write, query, alice } = await setup();
  for (let i = 0; i < 7; i++) await write('login.ok', { actorId: alice.id, detail: `n ${i}` });
  const first = await query({ limit: '3' });
  assert.deepEqual(first.body.entries.map((e) => e.detail), ['n 6', 'n 5', 'n 4']);
  assert.equal(first.body.nextBefore, first.body.entries[2].id);
  await write('login.ok', { actorId: alice.id, detail: 'newer' }); // 翻頁中途寫進來的
  const second = await query({ limit: '3', before: String(first.body.nextBefore) });
  assert.deepEqual(second.body.entries.map((e) => e.detail), ['n 3', 'n 2', 'n 1']);
  const third = await query({ limit: '3', before: String(second.body.nextBefore) });
  assert.deepEqual(third.body.entries.map((e) => e.detail), ['n 0']);
  assert.equal(third.body.nextBefore, null);
  // 剛好整除的最後一頁：不會多給一個指到空頁的游標。
  const exact = await query({ limit: '4', before: String(first.body.entries[2].id) });
  assert.equal(exact.body.entries.length, 4);
  assert.equal(exact.body.nextBefore, null);
});

test('GET /api/admin/audit：只有管理員；篩選條件不合法回 400，不會被拼進 SQL', async () => {
  const { query, call, alice, admin, db } = await setup();
  const ai = await seedAi(db, { ownerId: admin.id });
  assert.equal((await query({}, alice.token)).body.error.code, 'ADMIN_ONLY');
  assert.equal((await query({}, ai.token)).body.error.code, 'HUMAN_ONLY');
  assert.equal((await call('GET', '/api/admin/audit')).status, 401);
  const bad = [
    { event: 'login.okay' },
    { event: "login.ok' OR '1'='1" },
    { actor: 'alice' },
    { actor: "p_x' OR 1=1 --" },
    { result: 'maybe' },
    { from: 'yesterday' },
    { from: '-1' },
    { to: '1e3' },
    { before: '0' },
    { before: '1.5' },
    { limit: '0' },
    { limit: String(AUDIT_PAGE_MAX + 1) },
    { limit: '99999999999999999999' },
  ];
  for (const params of bad) {
    const res = await query(params);
    assert.equal(res.status, 400, JSON.stringify(params));
    assert.equal(res.body.error.code, 'BAD_REQUEST');
  }
  assert.equal((await query({ limit: String(AUDIT_PAGE_MAX) })).status, 200);
});
