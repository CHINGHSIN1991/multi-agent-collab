// 配對：新裝置發起、已登入的裝置確認、新裝置領取。濫用情境在 test/abuse/session.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PAIRING, formatPairCode, normalizePairCode } from '../src/auth/pairing.js';
import { DISPLAY_ALPHABET, hashToken, newPairCode } from '../src/auth/tokens.js';
import { createTestApp, seedAi, seedHuman } from './helpers.js';

const T0 = 1_800_000_000_000;
const DAY = 24 * 3_600_000;
const FIREFOX_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';

/** 一個 app，裡面有 Alice 與 Bob，各有一台已登入的裝置。時間由 clock 控制。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  const alice = await seedHuman(ctx.db, { name: 'Alice', at: T0, expiresAt: T0 + 30 * DAY });
  const bob = await seedHuman(ctx.db, { name: 'Bob', at: T0, expiresAt: T0 + 30 * DAY });
  const start = (ip = '10.0.4.1', userAgent = FIREFOX_WIN) => ctx.call('POST', '/api/auth/pair/start', { body: {}, headers: { 'x-test-ip': ip, 'user-agent': userAgent } });
  const confirm = (token, body, ip = '10.0.4.9') => ctx.call('POST', '/api/devices/pair/confirm', { token, body, headers: { 'x-test-ip': ip } });
  const claim = (pairId, ip = '10.0.4.1') => ctx.call('POST', '/api/auth/pair/claim', { body: { pairId }, headers: { 'x-test-ip': ip } });
  /** 走完「輸入顯示碼 → 看到資訊 → 確認」兩步。 */
  const confirmBoth = async (token, code) => {
    const shown = await confirm(token, { code });
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    return confirm(token, { code, id: shown.body.id });
  };
  return { ...ctx, clock, alice, bob, start, confirm, claim, confirmBoth };
}

test('驗收：兩台裝置完成配對，新裝置拿到自己的裝置登入', async () => {
  const { start, confirm, claim, call, alice, db } = await setup();

  // 1. 新裝置發起：拿到配對 ID（自己留著）與顯示碼（給人看）。
  const started = await start();
  assert.equal(started.status, 201);
  assert.equal(started.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(started.body).sort(), ['code', 'expiresAt', 'pairId']);
  assert.match(started.body.pairId, /^[A-Za-z0-9_-]{43}$/);
  assert.match(started.body.code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.equal(started.body.expiresAt, T0 + 5 * 60_000);
  assert.deepEqual((await claim(started.body.pairId)).body, { status: 'pending', expiresAt: T0 + 5 * 60_000 });

  // 2. 已登入的裝置輸入顯示碼：先看到新裝置的資訊，這時還沒有綁定。
  const shown = await confirm(alice.token, { code: started.body.code });
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.body, {
    id: shown.body.id,
    confirmed: false,
    device: { label: 'Firefox · Windows', ip: '10.0.4.1', startedAt: T0 },
    expiresAt: T0 + 5 * 60_000,
  });
  assert.match(shown.body.id, /^pair_[A-Za-z0-9_-]{22}$/);
  assert.equal((await claim(started.body.pairId)).body.status, 'pending', '只看資訊不會綁定');

  // 再送一次、帶上剛才看到的那一筆的 id，才綁定。
  const bound = await confirm(alice.token, { code: started.body.code, id: shown.body.id });
  assert.equal(bound.status, 200);
  assert.deepEqual(bound.body, { id: shown.body.id, confirmed: true });

  // 3. 新裝置領取：拿到自己的裝置登入，身分是確認的那個人。
  const claimed = await claim(started.body.pairId);
  assert.equal(claimed.status, 200);
  assert.deepEqual(Object.keys(claimed.body).sort(), ['absoluteExpiresAt', 'expiresAt', 'member', 'mustChangeCredentials', 'status', 'token', 'totpRequired']);
  assert.equal(claimed.body.status, 'confirmed');
  assert.match(claimed.body.token, /^dv_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(claimed.body.token, alice.token);
  assert.deepEqual(claimed.body.member, { id: alice.id, name: 'Alice', isAdmin: false });
  const me = await call('GET', '/api/me', { token: claimed.body.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.id, alice.id);

  // 裝置清單顯示兩台，新的那一台帶著發起時的標籤。
  const list = await call('GET', '/api/devices', { token: alice.token });
  assert.deepEqual(list.body.devices.map((d) => ({ label: d.label, current: d.current })).sort((a, b) => a.label.localeCompare(b.label)), [
    { label: '', current: true },
    { label: 'Firefox · Windows', current: false },
  ]);

  // 只能領一次。
  const again = await claim(started.body.pairId);
  assert.equal(again.status, 404);
  assert.equal((await db.get('SELECT count(*) AS n FROM devices WHERE participant_id = ?', [alice.id])).n, 2);
});

test('資料庫只存配對 ID 的雜湊；稽核紀錄與通知記下確認與新裝置，不含配對 ID、顯示碼、Token', async () => {
  const { start, confirmBoth, claim, db, alice } = await setup();
  const started = await start();
  await confirmBoth(alice.token, started.body.code);
  const claimed = await claim(started.body.pairId, '10.0.4.2');

  const row = await db.get('SELECT * FROM pair_codes');
  assert.equal(row.pair_hash, await hashToken(started.body.pairId));
  assert.deepEqual(
    { participant_id: row.participant_id, confirmed_at: row.confirmed_at, used_at: row.used_at, ip: row.ip, label: row.label },
    { participant_id: alice.id, confirmed_at: T0, used_at: T0, ip: '10.0.4.1', label: 'Firefox · Windows' },
  );

  const deviceId = (await db.get('SELECT id FROM devices WHERE token_hash = ?', [await hashToken(claimed.body.token)])).id;
  const events = await db.all('SELECT event, actor_id, target, ip, result, detail FROM audit_log ORDER BY id');
  assert.deepEqual(events.map((r) => ({ ...r })), [
    // 確認的人與他的 IP；detail 是新裝置發起時的 IP。
    { event: 'pair.confirm', actor_id: alice.id, target: row.id, ip: '10.0.4.9', result: 'ok', detail: 'new device from 10.0.4.1' },
    // 新裝置領取時的 IP。
    { event: 'device.new', actor_id: alice.id, target: deviceId, ip: '10.0.4.2', result: 'ok', detail: 'via pair' },
  ]);
  const notice = await db.get('SELECT participant_id, kind, detail FROM account_notices');
  assert.equal(notice.participant_id, alice.id);
  assert.equal(notice.kind, 'device.new');
  assert.deepEqual(JSON.parse(notice.detail), { deviceId, label: 'Firefox · Windows', ip: '10.0.4.2', via: 'pair' });

  const code = started.body.code.replace('-', '');
  const dump = JSON.stringify([await db.all('SELECT * FROM audit_log'), await db.all('SELECT * FROM account_notices'), await db.all('SELECT * FROM devices'), await db.all('SELECT * FROM login_fails')]);
  for (const secret of [started.body.pairId, code, started.body.code, claimed.body.token.slice(3)]) assert.ok(!dump.includes(secret));
});

test('顯示碼：8 個不易混淆的字元；輸入時大小寫、空白、連字號都不計較', () => {
  assert.equal(DISPLAY_ALPHABET.length, 31);
  assert.doesNotMatch(DISPLAY_ALPHABET, /[01OIL]/);
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const code = newPairCode();
    assert.match(code, /^[A-HJKMNP-Z2-9]{8}$/);
    seen.add(code);
  }
  assert.equal(seen.size, 500);
  assert.equal(formatPairCode('K7QM2XWD'), 'K7QM-2XWD');

  for (const typed of ['K7QM2XWD', 'K7QM-2XWD', 'k7qm-2xwd', ' k7qm 2xwd ', 'K7-QM-2X-WD']) assert.equal(normalizePairCode(typed), 'K7QM2XWD', typed);
  for (const bad of ['', 'K7QM2XW', 'K7QM2XWDD', 'K7QM2XW0', 'K7QM2XWO', 'K7QM2XW1', 'K7QM2XWI', 'K7QM2XWL', 'K7QM2XW\u0000', 'K7QM2XW%', '12345678'.repeat(8), null, undefined, 12345678, ['K7QM2XWD']]) {
    assert.equal(normalizePairCode(bad), null, String(bad));
  }
});

test('確認：格式不對的代碼回 400 而且不算一次嘗試；輸入的寫法不同也認得', async () => {
  const { start, confirm, alice, db } = await setup();
  const started = await start();
  for (const body of [{}, { code: '' }, { code: 'K7QM2XW0' }, { code: 12345678 }, { code: 'K7QM2XW\u0000' }, { code: 'x'.repeat(5000) }]) {
    const res = await confirm(alice.token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'INVALID_CODE');
  }
  for (const id of ['', 'nope', 7, null, 'pair_\u0000']) {
    const res = await confirm(alice.token, { code: started.body.code, id });
    assert.equal(res.status, 400, JSON.stringify(id));
    assert.equal(res.body.error.code, 'BAD_REQUEST');
  }
  assert.equal((await db.get('SELECT count(*) AS n FROM login_fails')).n, 0);
  assert.equal((await db.get('SELECT count(*) AS n FROM audit_log')).n, 0);

  const typed = ` ${started.body.code.toLowerCase().replace('-', ' ')} `;
  const shown = await confirm(alice.token, { code: typed });
  assert.equal(shown.status, 200);
  assert.equal(shown.body.device.ip, '10.0.4.1');
});

test('確認要登入，而且只有人類可以', async () => {
  const { start, confirm, call, db, alice } = await setup();
  const started = await start();
  const anonymous = await call('POST', '/api/devices/pair/confirm', { body: { code: started.body.code } });
  assert.equal(anonymous.status, 401);
  const ai = await seedAi(db, { ownerId: alice.id });
  const asAi = await confirm(ai.token, { code: started.body.code });
  assert.equal(asAi.status, 403);
  assert.equal(asAi.body.error.code, 'HUMAN_ONLY');
  assert.equal((await db.get('SELECT confirmed_at FROM pair_codes')).confirmed_at, null);
});

test('錯的代碼回 404；綁定要帶第一步回傳的 id，帶別筆的 id 綁不了', async () => {
  const { start, confirm, claim, alice } = await setup();
  const mine = await start('10.0.4.1');
  const other = await start('10.0.4.2');
  const wrong = mine.body.code.startsWith('A') ? `B${mine.body.code.slice(1)}` : `A${mine.body.code.slice(1)}`;

  const miss = await confirm(alice.token, { code: wrong });
  assert.equal(miss.status, 404);
  assert.deepEqual(miss.body, { error: { code: 'PAIR_NOT_FOUND', message: 'No pairing with this code; check the code on the new device' } });

  const shownMine = await confirm(alice.token, { code: mine.body.code });
  const shownOther = await confirm(alice.token, { code: other.body.code });
  // 看的是 A 的資訊，卻拿 B 的 id（或反過來）去綁：兩個都要對得上才行。
  assert.equal((await confirm(alice.token, { code: mine.body.code, id: shownOther.body.id })).status, 404);
  assert.equal((await confirm(alice.token, { code: other.body.code, id: shownMine.body.id })).status, 404);
  assert.equal((await confirm(alice.token, { code: mine.body.code, id: 'pair_AAAAAAAAAAAAAAAAAAAAAA' })).status, 404);
  assert.equal((await claim(mine.body.pairId)).body.status, 'pending');
  assert.equal((await claim(other.body.pairId)).body.status, 'pending');

  assert.equal((await confirm(alice.token, { code: mine.body.code, id: shownMine.body.id })).status, 200);
  assert.equal((await claim(mine.body.pairId)).body.status, 'confirmed');
  assert.equal((await claim(other.body.pairId)).body.status, 'pending', '另一筆不受影響');
});

test('一筆配對只能被確認一次：第二個人看不到它，也綁不了', async () => {
  const { start, confirm, confirmBoth, claim, alice, bob, db } = await setup();
  const started = await start();
  const shownToBob = await confirm(bob.token, { code: started.body.code }); // Bob 先看到了資訊
  assert.equal((await confirmBoth(alice.token, started.body.code)).status, 200);

  assert.equal((await confirm(bob.token, { code: started.body.code })).status, 404);
  assert.equal((await confirm(bob.token, { code: started.body.code, id: shownToBob.body.id })).status, 404);
  // Alice 自己再送一次（連按兩下、逾時後重送）：結果和第一次相同，不是錯誤，也不多寫一筆紀錄。
  const again = await confirm(alice.token, { code: started.body.code, id: shownToBob.body.id });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { id: shownToBob.body.id, confirmed: true });
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'pair.fail' AND actor_id = ?", [alice.id])).n, 0);
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', [`pair:${alice.id}`])).count, 0, '重送不佔用失敗額度');
  assert.equal((await claim(started.body.pairId)).body.member.id, alice.id);
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'pair.confirm'")).n, 1);
});

test('5 分鐘有效：過期後確認與領取都回 404，已確認但沒領走的也一樣', async () => {
  const { start, confirm, confirmBoth, claim, alice, clock, db } = await setup();
  const neverConfirmed = await start('10.0.4.1');
  const confirmed = await start('10.0.4.2');
  const shown = await confirm(alice.token, { code: neverConfirmed.body.code });
  assert.equal((await confirmBoth(alice.token, confirmed.body.code)).status, 200);

  clock.t = T0 + PAIRING.ttlMs - 1;
  assert.equal((await claim(neverConfirmed.body.pairId)).status, 200, '對照組：期限前一毫秒還在');
  clock.t = T0 + PAIRING.ttlMs;
  assert.equal((await confirm(alice.token, { code: neverConfirmed.body.code })).status, 404);
  assert.equal((await confirm(alice.token, { code: neverConfirmed.body.code, id: shown.body.id })).status, 404);
  assert.equal((await claim(neverConfirmed.body.pairId)).status, 404);
  assert.equal((await claim(confirmed.body.pairId)).status, 404);
  assert.equal((await db.get('SELECT count(*) AS n FROM devices')).n, 2, '沒有發出任何新的裝置登入');
});

test('確認的人在領取之前被停用：領不到裝置登入', async () => {
  const { start, confirmBoth, claim, alice, db } = await setup();
  const started = await start();
  await confirmBoth(alice.token, started.body.code);
  await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", [alice.id]);
  const res = await claim(started.body.pairId);
  assert.equal(res.status, 404);
  assert.equal((await db.get('SELECT count(*) AS n FROM devices WHERE participant_id = ?', [alice.id])).n, 1);
  assert.equal((await db.get('SELECT used_at FROM pair_codes')).used_at, null);
});

test('同時存在的配對有上限：每個 IP 3 筆，全站另有上限；領走或過期就有空位', async () => {
  const { start, confirmBoth, claim, alice, clock, db } = await setup({ pairing: { ...PAIRING, global: 5 } });
  const mine = [];
  for (let i = 0; i < 3; i++) {
    clock.t = T0 + i * 1000;
    const res = await start('10.0.5.1');
    assert.equal(res.status, 201);
    mine.push(res.body);
  }
  clock.t = T0 + 10_000;
  const fourth = await start('10.0.5.1');
  assert.equal(fourth.status, 429);
  assert.deepEqual(fourth.body, { error: { code: 'TOO_MANY_PAIRINGS', message: 'Too many pairings in progress, try again later' } });
  assert.equal(fourth.headers.get('retry-after'), '290', '最早的一筆還有 290 秒過期');
  assert.equal((await start('10.0.5.2')).status, 201, '別的 IP 不受影響');
  // Retry-After 看的是自己 IP 的配對：別的 IP 有一筆更早過期的，對這個 IP 沒有幫助。
  await db.run('UPDATE pair_codes SET expires_at = ? WHERE ip = ?', [clock.t + 2000, '10.0.5.2']);
  assert.equal((await start('10.0.5.1')).headers.get('retry-after'), '290');
  await db.run('UPDATE pair_codes SET expires_at = ? WHERE ip = ?', [T0 + 10_000 + PAIRING.ttlMs, '10.0.5.2']);

  // 領走一筆 → 那個 IP 又可以發起一筆。
  await confirmBoth(alice.token, mine[0].code);
  assert.equal((await start('10.0.5.1')).status, 429, '已確認但還沒領走的仍然佔著位子');
  assert.equal((await claim(mine[0].pairId)).status, 200);
  assert.equal((await start('10.0.5.1')).status, 201);

  // 全站上限（這個測試調成 5）：現在有 10.0.5.1 的 3 筆與 10.0.5.2 的 1 筆。
  assert.equal((await start('10.0.5.3')).status, 201);
  const overGlobal = await start('10.0.5.4');
  assert.equal(overGlobal.status, 429);
  assert.deepEqual(overGlobal.body, fourth.body, '兩種上限回同一個回應');

  // 過期之後全部清掉，表不會一直長大。
  clock.t = T0 + 10_000 + PAIRING.ttlMs;
  assert.equal((await start('10.0.5.4')).status, 201);
  assert.equal((await db.get('SELECT count(*) AS n FROM pair_codes')).n, 1);
});

test('預設的上限：每個 IP 3 筆、全站 200 筆、5 分鐘、每位成員 5 次錯誤、確認前 15 分鐘內要驗證過', () => {
  assert.deepEqual({ ...PAIRING }, { ttlMs: 300_000, perIp: 3, global: 200, confirmFails: 5, confirmWindowMs: 300_000, confirmReauthMinutes: 15 });
});
