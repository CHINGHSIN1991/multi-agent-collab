// 濫用情境測試：裝置登入、邀請、配對。一條對應 plan/day-06-devices-invites-pairing.md「濫用情境測試」的一項。
import test from 'node:test';
import assert from 'node:assert/strict';
import { OPEN_ROUTES } from '../../src/auth/open-routes.js';
import { PAIRING } from '../../src/auth/pairing.js';
import { DISPLAY_ALPHABET, PAIR_CODE_LENGTH, hashToken } from '../../src/auth/tokens.js';
import { createTestApp, seedHuman } from '../helpers.js';

const PASSWORD = 'correct-horse-battery-7';
const T0 = 1_800_000_000_000;
const DAY = 24 * 3_600_000;

/** 一個 app，裡面有管理員 Root、一般成員 Alice 與 Mallory。時間由 clock 控制。 */
async function setup(options = {}) {
  const clock = { t: T0 };
  const ctx = await createTestApp({ now: () => clock.t, ...options });
  const seed = (name, extra = {}) => seedHuman(ctx.db, { name, at: T0, expiresAt: T0 + 30 * DAY, ...extra });
  const admin = await seed('Root', { isAdmin: true });
  const alice = await seed('Alice');
  const mallory = await seed('Mallory');
  const invite = async (body = { name: 'Bob' }) => (await ctx.call('POST', '/api/invites', { token: admin.token, body })).body;
  const accept = (code, username = 'bobby') => ctx.call('POST', '/api/auth/invite', { body: { code, username, password: PASSWORD } });
  const peek = (code) => ctx.call('POST', '/api/auth/invite/peek', { body: { code } });
  const start = (ip = '10.0.6.1') => ctx.call('POST', '/api/auth/pair/start', { body: {}, headers: { 'x-test-ip': ip, 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0' } });
  const confirm = (token, body) => ctx.call('POST', '/api/devices/pair/confirm', { token, body });
  const claim = (pairId) => ctx.call('POST', '/api/auth/pair/claim', { body: { pairId } });
  return { ...ctx, clock, admin, alice, mallory, invite, accept, peek, start, confirm, claim };
}

/** 回應的全部：狀態碼、所有標頭、本文。比「相同」要比這三樣。 */
const whole = (res) => ({ status: res.status, headers: [...res.headers], text: res.text });

/** 把顯示碼的第一個字換成另一個合法的字：格式正確但不存在的代碼。 */
const mistype = (code) => (code[0] === 'A' ? 'B' : 'A') + code.slice(1);

test('同時送兩個相同邀請碼的請求：只建立一位成員', async () => {
  const { invite, accept, db } = await setup();
  const created = await invite();
  // 不只兩個：同時送 20 個，每個用不同的帳號（同一個帳號的話，後到的會先撞到「帳號重複」，測不到邀請的一次性）。
  const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => accept(created.code, `racer-${i}`)));
  const statuses = responses.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, ...Array(19).fill(403)]);
  for (const res of responses.filter((r) => r.status === 403)) assert.equal(res.body.error.code, 'INVITE_INVALID');

  assert.equal((await db.get("SELECT count(*) AS n FROM participants WHERE name = 'Bob'")).n, 1);
  assert.equal((await db.get('SELECT count(*) AS n FROM credentials')).n, 1);
  assert.equal((await db.get('SELECT count(*) AS n FROM devices')).n, 3 + 1, '三位種子成員各一台，加上新成員的一台');
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'invite.use'")).n, 1);
  // 留下來的帳號就是成功的那個請求的帳號。
  const winner = responses.findIndex((r) => r.status === 201);
  assert.equal((await db.get('SELECT username FROM credentials')).username, `racer-${winner}`);
});

test('過期、已取消、已用過的邀請：回應內容相同（和從來不存在的也相同）', async () => {
  const { invite, accept, peek, call, admin, clock } = await setup();
  const expired = await invite({ name: 'Expired', expiresIn: '15m' });
  const cancelled = await invite({ name: 'Cancelled', expiresIn: '7d' });
  const used = await invite({ name: 'Used', expiresIn: '7d' });
  const control = await invite({ name: 'Control', expiresIn: '7d' });
  await call('POST', `/api/invites/${cancelled.id}/cancel`, { token: admin.token });
  assert.equal((await accept(used.code, 'used.one')).status, 201);
  clock.t = T0 + 16 * 60_000;
  // 對照組：同一個時間點，有效的邀請看得到；否則「全部相同」可能只是因為什麼邀請都失效了。
  assert.deepEqual((await peek(control.code)).body, { valid: true, name: 'Control' });

  const codes = [expired.code, cancelled.code, used.code, 'Z'.repeat(43)];
  const accepted = [];
  const peeked = [];
  for (const code of codes) {
    accepted.push(whole(await accept(code, 'someone.new')));
    peeked.push(whole(await peek(code)));
  }
  for (const res of accepted) assert.deepEqual(res, accepted[0]);
  for (const res of peeked) assert.deepEqual(res, peeked[0]);
  assert.equal(accepted[0].status, 403);
  assert.equal(accepted[0].text, '{"error":{"code":"INVITE_INVALID","message":"This invite is not valid"}}');
  assert.equal(peeked[0].text, '{"valid":false}');
  // 連帳號密碼不合規則時也一樣：邀請無效的人不會先看到 400。
  const sloppy = await call('POST', '/api/auth/invite', { body: { code: used.code, username: 'x', password: 'x' } });
  assert.deepEqual(whole(sloppy), accepted[0]);
});

test('把裝置的 created_at 改成 91 天前：即使昨天才用過也回 401', async () => {
  const { call, db, alice, mallory } = await setup();
  const me = (token) => call('GET', '/api/me', { token });
  const age = (deviceId, days) =>
    db.run('UPDATE devices SET created_at = ?, last_used_at = ?, expires_at = ? WHERE id = ?', [T0 - days * DAY, T0 - DAY, T0 + 29 * DAY, deviceId]);

  // 對照組：89 天前建立、昨天用過 → 還能用。
  await age(mallory.deviceId, 89);
  assert.equal((await me(mallory.token)).status, 200);

  // 91 天前建立、昨天用過、閒置期限還有 29 天 → 絕對期限已過。
  await age(alice.deviceId, 91);
  const res = await me(alice.token);
  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
  // 被拒絕的請求不會把期限往後延。
  assert.equal((await db.get('SELECT last_used_at FROM devices WHERE id = ?', [alice.deviceId])).last_used_at, T0 - DAY);
});

test('登出後用同一個裝置 Token：回 401', async () => {
  const { call, alice, mallory } = await setup();
  assert.equal((await call('GET', '/api/me', { token: alice.token })).status, 200, '對照組：登出前可以用');
  assert.equal((await call('POST', '/api/auth/logout', { token: alice.token })).status, 200);
  for (const [method, path] of [['GET', '/api/me'], ['GET', '/api/devices'], ['POST', '/api/auth/logout'], ['GET', '/api/me/notices']]) {
    assert.equal((await call(method, path, { token: alice.token })).status, 401, `${method} ${path}`);
  }
  assert.equal((await call('GET', '/api/me', { token: mallory.token })).status, 200, '別人不受影響');
});

test('未登入的人沒有任何端點可以猜顯示碼：pair/confirm 需要認證', async () => {
  const { start, call, db, app } = await setup();
  const started = await start();
  const code = started.body.code;

  const anonymous = await call('POST', '/api/devices/pair/confirm', { body: { code } });
  assert.equal(anonymous.status, 401);
  assert.ok(!OPEN_ROUTES.includes('POST /api/devices/pair/confirm'));

  // 把顯示碼塞進每一條公開路由可能讀的欄位：沒有一條會回出這筆配對的資訊，也沒有一條會確認它。
  const row = await db.get('SELECT id, ip FROM pair_codes');
  for (const route of OPEN_ROUTES) {
    const [method, path] = route.split(' ');
    assert.ok(app.routes.some((r) => r.method === method && r.path === path), `對照組：${route} 真的存在`);
    const body = method === 'GET' ? undefined : { code, pairId: code, id: row.id, username: code, password: code };
    const res = await call(method, path, { body });
    assert.ok(!res.text.includes(row.id), `${route} 回出了配對的列 ID`);
    assert.doesNotMatch(res.text, /"device"|"label"|"confirmed"/, route);
  }
  const after = await db.get('SELECT confirmed_at, participant_id FROM pair_codes WHERE id = ?', [row.id]);
  assert.deepEqual({ ...after }, { confirmed_at: null, participant_id: null });
});

test('預先佔位攻擊：每個 IP 與全站的上限在同時到達的請求下仍然生效；打錯一碼剛好命中的機率', async () => {
  const { start, db } = await setup();
  // 同一個 IP 同時送 50 個：先數再寫的話，50 個請求數到的都是 0。
  const sameIp = await Promise.all(Array.from({ length: 50 }, () => start('10.9.9.9')));
  assert.equal(sameIp.filter((r) => r.status === 201).length, PAIRING.perIp);
  assert.equal(sameIp.filter((r) => r.status === 429).length, 50 - PAIRING.perIp);

  // 換很多個 IP：每個 IP 都沒超過自己的上限，全站的上限擋下其餘的。
  const manyIps = await Promise.all(Array.from({ length: 300 }, (_, i) => start(`10.8.${Math.floor(i / 250)}.${i % 250}`)));
  assert.equal(manyIps.filter((r) => r.status === 201).length, PAIRING.global - PAIRING.perIp);
  assert.equal((await db.get('SELECT count(*) AS n FROM pair_codes')).n, PAIRING.global);
  const blocked = manyIps.find((r) => r.status === 429);
  assert.equal(blocked.body.error.code, 'TOO_MANY_PAIRINGS');
  assert.equal(blocked.headers.get('retry-after'), '300');
  // 顯示碼彼此不重複，而且都只用字元表裡的字。
  const codes = await db.all('SELECT code FROM pair_codes');
  assert.equal(new Set(codes.map((r) => r.code)).size, PAIRING.global);

  // 機率（寫進 docs/threat-model.md 的數字就是這裡算的）：
  // 攻擊者佔滿全站 200 筆。受害者打錯一個字，得到的是和正確代碼差一個字的 8 × 30 = 240 種之一。
  // 攻擊者的代碼是伺服器亂數產生的，他選不了；200 筆裡有任何一筆落在那 240 種之內的機率不超過 200 × 240 ÷ 31^8。
  const space = DISPLAY_ALPHABET.length ** PAIR_CODE_LENGTH;
  const neighbours = PAIR_CODE_LENGTH * (DISPLAY_ALPHABET.length - 1);
  assert.equal(space, 852_891_037_441);
  assert.equal(neighbours, 240);
  const perTypo = (PAIRING.global * neighbours) / space;
  assert.ok(perTypo < 6e-8, `打錯一個字剛好命中的機率是 ${perTypo}`);
  assert.ok(perTypo > 5e-8);
  // 隨便亂打一組（不是差一個字）命中的機率：200 ÷ 31^8。
  assert.ok(PAIRING.global / space < 2.4e-10);
});

test('已登入的攻擊者錯 5 次 pair/confirm：只有他自己被限制，其他人的配對不受影響', async () => {
  const { start, confirm, claim, db, alice, mallory, clock } = await setup();
  const victims = await start('10.0.6.1');
  const wrong = mistype(victims.body.code);

  for (let i = 1; i <= 5; i++) assert.equal((await confirm(mallory.token, { code: wrong })).status, 404, `第 ${i} 次`);
  // 第 6 次起回 429，連正確的代碼也不查：被限制期間不能再拿這個端點試任何代碼。
  const blocked = await confirm(mallory.token, { code: victims.body.code });
  assert.equal(blocked.status, 429);
  assert.deepEqual(blocked.body, { error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many wrong codes, try again later' } });
  assert.equal(blocked.headers.get('retry-after'), '300');

  // 全站的配對沒有被作廢（SPEC 的做法會作廢）：受害者照常完成配對。
  assert.equal((await claim(victims.body.pairId)).body.status, 'pending');
  const shown = await confirm(alice.token, { code: victims.body.code });
  assert.equal(shown.status, 200);
  assert.equal((await confirm(alice.token, { code: victims.body.code, id: shown.body.id })).status, 200);
  assert.equal((await claim(victims.body.pairId)).body.member.id, alice.id);
  // Alice 的計數沒有被 Mallory 影響，成功的確認也不留下計數。
  assert.equal((await db.get('SELECT count FROM login_fails WHERE key = ?', [`pair:${alice.id}`])).count, 0);

  // 同時送出也繞不過去：視窗過後 Mallory 同時送 50 個錯的，只有 5 個真的被拿去查。
  clock.t = T0 + PAIRING.confirmWindowMs;
  const failsBefore = (await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'pair.fail'")).n;
  const burst = await Promise.all(Array.from({ length: 50 }, () => confirm(mallory.token, { code: wrong })));
  assert.equal(burst.filter((r) => r.status === 404).length, 5);
  assert.equal(burst.filter((r) => r.status === 429).length, 45);
  assert.equal((await db.get("SELECT count(*) AS n FROM audit_log WHERE event = 'pair.fail'")).n - failsBefore, 5);
});

test('攻擊者開了一個配對並誘騙受害者輸入代碼：確認之前 API 一定先回新裝置的資訊', async () => {
  const { start, confirm, claim, alice, db } = await setup();
  // Mallory 在自己的機器上發起配對，把顯示碼傳給 Alice：「幫我輸入一下這個代碼」。
  const attackers = await start('203.0.113.66');

  // 只帶代碼的請求永遠不會綁定，只會回資訊。資訊裡有發起那一端的瀏覽器、IP、時間。
  for (let i = 0; i < 3; i++) {
    const shown = await confirm(alice.token, { code: attackers.body.code });
    assert.equal(shown.status, 200);
    assert.equal(shown.body.confirmed, false);
    assert.deepEqual(shown.body.device, { label: 'Firefox · Linux', ip: '203.0.113.66', startedAt: T0 });
  }
  assert.equal((await db.get('SELECT confirmed_at FROM pair_codes')).confirmed_at, null);
  assert.equal((await claim(attackers.body.pairId)).body.status, 'pending');

  // 綁定必須帶第一步回傳的 id：沒有先拿過資訊的用戶端猜不到這個值，所以沒辦法跳過確認畫面直接綁定。
  for (const id of ['pair_AAAAAAAAAAAAAAAAAAAAAA', 'pair_BBBBBBBBBBBBBBBBBBBBBB']) {
    assert.equal((await confirm(alice.token, { code: attackers.body.code, id })).status, 404);
  }
  assert.equal((await claim(attackers.body.pairId)).body.status, 'pending');
  // 剩下的風險：Alice 看了資訊還是按了確認。這擋不住，寫在 docs/threat-model.md 的已知剩餘風險。
});

test('沒帶正確配對 ID 的 pair/claim：回 404，不洩漏配對是否存在', async () => {
  const { start, confirm, claim, call, alice, clock, db } = await setup();
  const pending = await start('10.0.6.1');
  const confirmed = await start('10.0.6.2');
  const used = await start('10.0.6.3');
  for (const p of [confirmed, used]) {
    const shown = await confirm(alice.token, { code: p.body.code });
    await confirm(alice.token, { code: p.body.code, id: shown.body.id });
  }
  assert.equal((await claim(used.body.pairId)).status, 200);
  const row = await db.get('SELECT id, pair_hash, code FROM pair_codes WHERE pair_hash = ?', [await hashToken(confirmed.body.pairId)]);

  // 對照組：正確的配對 ID 看得到狀態。
  assert.equal((await claim(pending.body.pairId)).body.status, 'pending');

  const guesses = [
    'Z'.repeat(43), // 格式正確但不存在
    used.body.pairId, // 已經領走
    row.id, // 配對的列 ID（確認的那一方看得到）不是配對 ID
    row.pair_hash, // 資料庫裡的雜湊也不是
    row.code, // 顯示碼更不是
    confirmed.body.pairId.slice(0, -1), // 少一個字
    `${confirmed.body.pairId}A`,
    `${confirmed.body.pairId.slice(0, -1)}\u0000`,
    '',
    undefined,
    null,
    { $ne: null },
    [confirmed.body.pairId],
  ];
  const responses = [];
  for (const pairId of guesses) responses.push(whole(await call('POST', '/api/auth/pair/claim', { body: { pairId } })));
  for (const res of responses) assert.deepEqual(res, responses[0]);
  assert.equal(responses[0].status, 404);
  assert.equal(responses[0].text, '{"error":{"code":"PAIR_NOT_FOUND","message":"No such pairing"}}');

  // 過期的也是同一個回應；上面那些錯的嘗試沒有讓已確認的那一筆被領走或作廢。
  assert.equal((await db.get('SELECT used_at FROM pair_codes WHERE id = ?', [row.id])).used_at, null);
  clock.t = T0 + PAIRING.ttlMs;
  assert.deepEqual(whole(await claim(confirmed.body.pairId)), responses[0]);
  assert.deepEqual(whole(await claim(pending.body.pairId)), responses[0]);
});
