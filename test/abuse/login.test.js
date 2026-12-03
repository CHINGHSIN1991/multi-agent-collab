// 濫用情境測試：密碼登入與首次設定。一條對應 plan/day-05-password-first-run.md「濫用情境測試」的一項。
import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareFirstRun } from '../../src/auth/first-run.js';
import { createPasswordHasher, parsePasswordHash } from '../../src/auth/password.js';
import { nodeKdf } from '../../node-password.js';
import { FAST_SCRYPT, countingKdf, createTestApp, createTestPasswords, seedCredentials, seedHuman } from '../helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const WRONG = 'wrong-horse-battery-99';

/** 一個 app，裡面有帳號 alice。kdf 被包起來計數，才看得出雜湊實際算了幾次。 */
async function setup({ env = {}, hasherOptions = {}, kdfDelayMs = 0 } = {}) {
  const counting = countingKdf({ delayMs: kdfDelayMs });
  const passwords = createTestPasswords({ kdf: counting.kdf, ...hasherOptions });
  const ctx = await createTestApp({ env, passwords });
  const alice = await seedHuman(ctx.db, { name: 'Alice' });
  await seedCredentials(ctx.db, passwords, { participantId: alice.id, username: 'alice', password: PASSWORD });
  const login = (username, password, ip = '10.0.0.1') =>
    ctx.call('POST', '/api/auth/password', { body: { username, password }, headers: { 'x-test-ip': ip } });
  return { ...ctx, alice, login, kdf: counting.state };
}

test('用 admin／admin 登入全新的站：失敗，因為根本沒有這個帳號', async () => {
  const ctx = await createTestApp();
  // 和真的伺服器啟動時做的事一樣：沒設 ADMIN_PASSWORD，所以只產生設定碼，不建立任何帳號。
  const firstRun = await prepareFirstRun({ db: ctx.db, config: ctx.config, passwords: ctx.passwords });
  assert.equal(firstRun.kind, 'setup-code');
  assert.equal((await ctx.db.get('SELECT count(*) AS n FROM participants')).n, 0);
  assert.equal((await ctx.db.get('SELECT count(*) AS n FROM credentials')).n, 0);

  for (const [username, password] of [['admin', 'admin'], ['admin', ''], ['admin', 'password'], ['Admin', 'admin'], ['administrator', 'admin']]) {
    const res = await ctx.call('POST', '/api/auth/password', { body: { username, password } });
    assert.ok([400, 401].includes(res.status), `${username}／${password} → ${res.status}`);
    assert.equal(res.body.token, undefined);
  }
  assert.equal((await ctx.db.get('SELECT count(*) AS n FROM devices')).n, 0);
});

test('GET /api/health 的回應不含任何能判斷「是否已完成首次設定」的欄位', async () => {
  const health = async (ctx) => {
    const res = await ctx.call('GET', '/api/health');
    return { status: res.status, text: res.text, headers: [...res.headers] };
  };
  // 三種狀態：等著用設定碼建立管理員、用 ADMIN_PASSWORD 建了還沒改帳密的 admin、已經設定完成。
  const pending = await createTestApp();
  await prepareFirstRun({ db: pending.db, config: pending.config, passwords: pending.passwords });
  const initial = await createTestApp({ env: { ADMIN_PASSWORD: PASSWORD } });
  assert.equal((await prepareFirstRun({ db: initial.db, config: initial.config, passwords: initial.passwords })).kind, 'admin-created');
  const done = await createTestApp();
  await seedHuman(done.db, { isAdmin: true });
  await prepareFirstRun({ db: done.db, config: done.config, passwords: done.passwords });

  const expected = { status: 200, text: '{"ok":true}', headers: [['content-type', 'application/json']] };
  for (const ctx of [pending, initial, done]) assert.deepEqual(await health(ctx), expected);
});

test('沒有設定碼就呼叫 first-admin：回 403。已經有管理員後再呼叫：回 403，而且兩者相同', async () => {
  const body = { username: 'mallory', password: PASSWORD };
  const post = (ctx, extra) => ctx.call('POST', '/api/setup/first-admin', { body: { ...body, ...extra } });

  const pending = await createTestApp();
  const { code } = await prepareFirstRun({ db: pending.db, config: pending.config, passwords: pending.passwords });
  const noCode = await post(pending, {});
  const wrongCode = await post(pending, { code: code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A') });
  const emptyCode = await post(pending, { code: '' });
  const notString = await post(pending, { code: { $ne: null } });
  const hugeCode = await post(pending, { code: 'x'.repeat(500_000) });
  assert.equal((await pending.db.get('SELECT count(*) AS n FROM participants')).n, 0);

  // 已經有管理員的站：拿第一次的設定碼再來，或拿任何東西來，都一樣。
  assert.equal((await post(pending, { code })).status, 201);
  const reused = await post(pending, { code, username: 'mallory2' });
  const done = await createTestApp();
  await seedHuman(done.db, { isAdmin: true });
  const afterSetup = await post(done, { code });

  for (const res of [noCode, wrongCode, emptyCode, notString, hugeCode, reused, afterSetup]) {
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { error: { code: 'SETUP_FORBIDDEN', message: 'Setup is not available' } });
    assert.deepEqual([...res.headers], [...noCode.headers]);
  }
  assert.equal((await pending.db.get("SELECT count(*) AS n FROM participants WHERE kind = 'human'")).n, 1);
});

test('同時送 50 個錯誤密碼的請求：計數是 50 不是 1，而且只有前 3 個被拿去驗', async () => {
  const { login, db, kdf } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  const before = kdf.calls;
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => login('alice', `${WRONG}-${i}`)));
  // 每一個請求都被記到了：先驗密碼、失敗才加一的寫法，這裡會是 1（大家讀到的都是 0）。
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', ['ip:10.0.0.1'])).count, 50);
  // 帳號＋IP 這一組只記被拿去驗的那幾次；第 3 次設下等待之後，其餘 47 個連雜湊都沒算。
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', ['acct:alice|10.0.0.1'])).count, 3);
  assert.equal(kdf.calls - before, 3);
  const statuses = results.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 401).length, 3);
  assert.equal(statuses.filter((s) => s === 429).length, 47);

  // 同一批裡混著一個正確的密碼也一樣：排在第 3 個之後的不會被驗。
  const second = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  const mixed = await Promise.all(Array.from({ length: 50 }, (_, i) => second.login('alice', i === 49 ? PASSWORD : WRONG)));
  assert.equal(mixed[49].status, 429);
  assert.equal(mixed.filter((r) => r.status === 200).length, 0);

  // 每個 IP 的上限同樣是先記再判斷：上限 10 時，50 個同時到的請求只有 10 個被拿去驗。
  const third = await setup(); // AUTH_FAIL_LIMIT 預設 10
  const calls = third.kdf.calls;
  const spread = await Promise.all(Array.from({ length: 50 }, (_, i) => third.login(`user${i}`, WRONG)));
  assert.equal(spread.filter((r) => r.status === 401).length, 10);
  assert.equal(spread.filter((r) => r.status === 429).length, 40);
  assert.equal(third.kdf.calls - calls, 10 + 1, '10 次驗證，加上第一次用到時產生假雜湊的那一次');
});

test('從 IP A 對某帳號連錯 20 次後，本人從 IP B 用正確密碼登入：成功', async () => {
  const { login } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  let rejected = 0;
  for (let i = 0; i < 20; i++) rejected += (await login('alice', WRONG, '203.0.113.5')).status === 429 ? 1 : 0;
  assert.equal(rejected, 17, '攻擊者自己從第 4 次起就被擋下');
  assert.equal((await login('alice', PASSWORD, '203.0.113.5')).status, 429, '從攻擊者的 IP，正確的密碼也進不來');
  // 本人在別的 IP：完全不受影響，第一次就成功。
  const owner = await login('alice', PASSWORD, '198.51.100.7');
  assert.equal(owner.status, 200);
  assert.match(owner.body.token, /^dv_/);

  // 用預設的每 IP 上限再做一次：攻擊者的 IP 被擋，本人的 IP 照樣登入。
  const second = await setup();
  for (let i = 0; i < 20; i++) await second.login('alice', WRONG, '203.0.113.5');
  assert.equal((await second.login('alice', PASSWORD, '198.51.100.7')).status, 200);
});

test('存在與不存在的帳號：登入失敗的回應相同，雜湊各算一次，回應時間相近', async () => {
  // kdf 每次多等 30 毫秒：如果不存在的帳號沒有算雜湊，兩者的平均會差到 30 毫秒左右。
  const { login, kdf } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' }, kdfDelayMs: 30 });
  const timed = async (username, ip) => {
    const calls = kdf.calls;
    const started = performance.now();
    const res = await login(username, WRONG, ip);
    return { res, ms: performance.now() - started, hashes: kdf.calls - calls };
  };
  await timed('nobody', '10.9.0.0'); // 第一次會順便產生假雜湊，不列入比較

  const existing = [];
  const missing = [];
  for (let i = 1; i <= 8; i++) {
    existing.push(await timed('alice', `10.9.1.${i}`)); // 每次換 IP，才不會被節流擋下
    missing.push(await timed(`ghost${i}`, `10.9.2.${i}`));
  }
  const reference = existing[0].res;
  for (const { res, hashes } of [...existing, ...missing]) {
    assert.equal(res.status, 401);
    assert.equal(res.text, reference.text);
    assert.deepEqual([...res.headers], [...reference.headers]);
    assert.equal(hashes, 1);
  }
  const average = (list) => list.reduce((sum, item) => sum + item.ms, 0) / list.length;
  const gap = Math.abs(average(existing) - average(missing));
  assert.ok(gap < 15, `平均相差 ${gap.toFixed(1)} 毫秒（存在 ${average(existing).toFixed(1)}、不存在 ${average(missing).toFixed(1)}）`);
  // 對照組：這個量法分得出「有沒有算雜湊」。
  assert.ok(average(existing) > 25, `存在的帳號平均只花 ${average(existing).toFixed(1)} 毫秒，kdf 的延遲沒有生效`);
});

test('送很長的密碼字串：在雜湊之前就被擋下', async () => {
  const { login, kdf } = await setup({ env: { AUTH_FAIL_LIMIT: '10000' } });
  const before = kdf.calls;
  // 整個請求超過 1 MB：在認證之前的大小上限就回 413，進不到 handler。
  const oversized = await login('alice', 'x'.repeat(1024 * 1024));
  assert.equal(oversized.status, 413);
  // 小於本文上限但長到不可能是密碼（上限 128 個字）：當成一次失敗的登入，不算雜湊。
  for (const [i, length] of [257, 1000, 900 * 1024].entries()) {
    const res = await login('alice', 'x'.repeat(length), `10.8.0.${i}`);
    assert.equal(res.status, 401, `長度 ${length}`);
    assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
  }
  // 很長的帳號也一樣。
  assert.equal((await login('a'.repeat(900 * 1024), PASSWORD, '10.8.0.9')).status, 401);
  assert.equal(kdf.calls, before, '沒有任何一次進到 kdf');
  // 對照組：256 個單位（128 個字的上限）以內的會被拿去驗。
  await login('alice', 'x'.repeat(256), '10.8.0.10');
  assert.equal(kdf.calls, before + 1);
  // 首次設定的端點也一樣：設定碼不對時不看密碼；長密碼不會被拿去算。
  const fresh = await createTestApp({ passwords: createTestPasswords({ kdf: countingKdf().kdf }) });
  const { code } = await prepareFirstRun({ db: fresh.db, config: fresh.config, passwords: fresh.passwords });
  const weak = await fresh.call('POST', '/api/setup/first-admin', { body: { code, username: 'alice', password: 'x'.repeat(900 * 1024) } });
  assert.equal(weak.status, 400);
  assert.equal(weak.body.error.reason, 'too_long');
  assert.equal((await fresh.db.get('SELECT count(*) AS n FROM participants')).n, 0);
});

test('同時送 100 個登入請求：同時進行的雜湊不超過上限，排不進去的回 503，沒有請求被丟下', async () => {
  // 每個請求來自不同的 IP、打不同的帳號，所以節流不會擋，100 個全部走到雜湊那一步。
  const { login, kdf, passwords } = await setup({ kdfDelayMs: 2, hasherOptions: { maxConcurrent: 2, maxQueue: 40 } });
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => login(i === 0 ? 'alice' : `user${i}`, i === 0 ? PASSWORD : WRONG, `10.7.${i}.1`)));
  const count = (status) => results.filter((r) => r.status === status).length;
  assert.equal(kdf.peak, 2, '同時進行的雜湊');
  assert.equal(passwords.hasher.stats().peak, 2);
  assert.equal(count(200) + count(401) + count(503), 100);
  assert.ok(count(503) >= 50, `只有 ${count(503)} 個被請回去`);
  assert.ok(count(200) + count(401) <= 2 + 40 + 1, '做完的不超過「進行中＋排隊上限」（加上產生假雜湊的那一個名額）');
  for (const res of results.filter((r) => r.status === 503)) {
    assert.deepEqual(res.body, { error: { code: 'BUSY', message: 'The server is busy, try again shortly' } });
    assert.equal(res.headers.get('retry-after'), '5');
  }
  assert.equal(results[0].status, 200, '最先到的那個正確的密碼登入成功');
  // 做完之後沒有卡住的名額，之後的登入正常。
  assert.deepEqual({ active: passwords.hasher.stats().active, waiting: passwords.hasher.stats().waiting }, { active: 0, waiting: 0 });
  assert.equal((await login('alice', PASSWORD, '10.7.200.1')).status, 200);
});

test('把資料庫裡的雜湊參數改低：登入成功後雜湊被自動更新成現行參數', async () => {
  const { login, db, alice, passwords } = await setup();
  // 用比現行設定（測試是 N=1024）低的參數算一個雜湊，直接寫進資料庫，模擬參數調高之前建立的帳號。
  const old = createPasswordHasher({ kdf: nodeKdf, params: { ...FAST_SCRYPT, N: 2 ** 8 } });
  const weak = await old.hash(PASSWORD);
  await db.run('UPDATE credentials SET pwd_hash = ? WHERE participant_id = ?', [weak, alice.id]);
  const stored = async () => (await db.get('SELECT pwd_hash FROM credentials WHERE participant_id = ?', [alice.id])).pwd_hash;
  assert.equal(parsePasswordHash(await stored()).N, 256);

  // 密碼錯的時候不更新（沒有拿到正確的原文）。
  assert.equal((await login('alice', WRONG)).status, 401);
  assert.equal(await stored(), weak);

  assert.equal((await login('alice', PASSWORD)).status, 200);
  const upgraded = await stored();
  assert.notEqual(upgraded, weak);
  assert.equal(parsePasswordHash(upgraded).N, FAST_SCRYPT.N);
  assert.equal(passwords.hasher.needsRehash(upgraded), false);
  // 新的雜湊驗得過同一個密碼；再登入一次不會再換。
  assert.equal((await login('alice', PASSWORD)).status, 200);
  assert.equal(await stored(), upgraded);
  assert.equal((await login('alice', WRONG)).status, 401);
});
