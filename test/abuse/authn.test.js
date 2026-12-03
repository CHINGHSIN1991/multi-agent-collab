// 認證的濫用情境測試。每一條對應 plan/day-04-tokens-authn.md「濫用情境測試」的一項。
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { TOKEN_PREFIX, hashToken, newToken } from '../../src/auth/tokens.js';
import { MEMBER_RATE_LIMIT, createRateLimiter } from '../../src/ratelimit.js';
import { createTestApp, createTestDb, makeTempDir, rawPathRequest, seedAi, seedHuman, startServer } from '../helpers.js';

/** 回應的全部：狀態碼、所有標頭、本文。用來比對兩個回應是不是完全相同。 */
const whole = (res) => ({ status: res.status, headers: [...res.headers.entries()].sort(), text: res.text });

describe('濫用情境：認證（不開埠）', () => {
  test('沒帶標頭、標頭格式錯、Token 不存在：都回 401，回應內容完全相同', async () => {
    const { call, db } = await createTestApp();
    const human = await seedHuman(db);
    const ai = await seedAi(db, { ownerId: human.id });
    // 對照組：Token 是有效的，下面的 401 不是因為整條路徑壞了。
    assert.equal((await call('GET', '/api/me', { token: human.token })).status, 200);
    assert.equal((await call('GET', '/api/me', { token: ai.token })).status, 200);

    const reference = whole(await call('GET', '/api/me'));
    assert.equal(reference.status, 401);
    assert.deepEqual(JSON.parse(reference.text), { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });

    const valid = human.token;
    const headerValues = {
      空字串: '',
      只有方式: 'Bearer',
      方式加空白: 'Bearer ',
      兩個空白: `Bearer  ${valid}`,
      用定位字元分隔: `Bearer\t${valid}`,
      沒有方式: valid,
      別的方式: `Basic ${valid}`,
      'Token 方式': `Token ${valid}`,
      後面多一段: `Bearer ${valid} extra`,
      後面多一個字元: `Bearer ${valid}x`,
      少一個字元: `Bearer ${valid.slice(0, -1)}`,
      同一個標頭送兩次: `Bearer ${valid}, Bearer ${valid}`,
      前面有空白以外的字: `x Bearer ${valid}`,
      沒有前綴: `Bearer ${valid.slice(3)}`,
      不認得的前綴: `Bearer xx_${valid.slice(3)}`,
      '人類的 Token 換成 AI 的前綴': `Bearer ai_${valid.slice(3)}`,
      'AI 的 Token 換成裝置的前綴': `Bearer dv_${ai.token.slice(3)}`,
      '格式正確但不存在（裝置）': `Bearer ${newToken(TOKEN_PREFIX.device)}`,
      '格式正確但不存在（AI）': `Bearer ${newToken(TOKEN_PREFIX.ai)}`,
      雜湊值本身: `Bearer ${await hashToken(valid)}`,
      非常長: `Bearer dv_${'A'.repeat(8000)}`,
      'SQL 注入字串': "Bearer ' OR '1'='1",
    };
    for (const [name, authorization] of Object.entries(headerValues)) {
      assert.deepEqual(whole(await call('GET', '/api/me', { headers: { authorization } })), reference, name);
    }
    // 不存在的路徑也是同一個回應：未登入的人分不出哪些路徑存在。
    assert.deepEqual(whole(await call('GET', '/api/no-such-route')), reference);
    assert.equal(new Headers(reference.headers).get('www-authenticate'), 'Bearer');
  });

  test('Token 放在 ?token=（或 cookie、本文、別的標頭）：回 401', async () => {
    const { call, db } = await createTestApp();
    const { token } = await seedHuman(db);
    assert.equal((await call('GET', '/api/me', { token })).status, 200);

    for (const query of [`token=${token}`, `access_token=${token}`, `authorization=Bearer%20${token}`, `Authorization=${token}`]) {
      assert.equal((await call('GET', `/api/me?${query}`)).status, 401, query);
    }
    const elsewhere = [
      { cookie: `token=${token}` },
      { cookie: `Authorization=Bearer ${token}` },
      { 'x-authorization': `Bearer ${token}` },
      { 'x-api-key': token },
      { 'proxy-authorization': `Bearer ${token}` },
    ];
    for (const headers of elsewhere) assert.equal((await call('GET', '/api/me', { headers })).status, 401, JSON.stringify(Object.keys(headers)));
    assert.equal((await call('POST', '/api/me', { body: { token, access_token: token } })).status, 401);
  });

  test('停用（或已刪除）的成員用原本的 Token：回 401；裝置已登出或過期也是', async () => {
    const { call, db } = await createTestApp();
    const reference = whole(await call('GET', '/api/me'));
    for (const status of ['disabled', 'deleted']) {
      const human = await seedHuman(db);
      assert.equal((await call('GET', '/api/me', { token: human.token })).status, 200, `${status}：停用前`);
      await db.run('UPDATE participants SET status = ? WHERE id = ?', [status, human.id]);
      assert.deepEqual(whole(await call('GET', '/api/me', { token: human.token })), reference, status);
      // 恢復之後又可以用：確認剛才擋下來的原因就是狀態。
      await db.run('UPDATE participants SET status = ? WHERE id = ?', ['active', human.id]);
      assert.equal((await call('GET', '/api/me', { token: human.token })).status, 200, `${status}：恢復後`);
    }

    const revoked = await seedHuman(db);
    assert.equal((await call('GET', '/api/me', { token: revoked.token })).status, 200);
    await db.run('UPDATE devices SET revoked_at = ? WHERE id = ?', [Date.now(), revoked.deviceId]);
    assert.deepEqual(whole(await call('GET', '/api/me', { token: revoked.token })), reference, '已登出的裝置');

    const expired = await seedHuman(db);
    assert.equal((await call('GET', '/api/me', { token: expired.token })).status, 200);
    await db.run('UPDATE devices SET expires_at = ? WHERE id = ?', [Date.now() - 1, expired.deviceId]);
    assert.deepEqual(whole(await call('GET', '/api/me', { token: expired.token })), reference, '過期的裝置');
  });

  test('所屬人類被停用後，他的 AI 用自己的 Token：回 401；別人的 AI 不受影響', async () => {
    const { call, db } = await createTestApp();
    const owner = await seedHuman(db);
    const bystander = await seedHuman(db);
    const ai = await seedAi(db, { ownerId: owner.id });
    const otherAi = await seedAi(db, { ownerId: bystander.id });
    assert.equal((await call('GET', '/api/me', { token: ai.token })).status, 200);

    const reference = whole(await call('GET', '/api/me'));
    for (const status of ['disabled', 'deleted']) {
      await db.run('UPDATE participants SET status = ? WHERE id = ?', [status, owner.id]);
      assert.deepEqual(whole(await call('GET', '/api/me', { token: ai.token })), reference, status);
      assert.equal((await call('GET', '/api/me', { token: otherAi.token })).status, 200, status);
    }
    await db.run('UPDATE participants SET status = ? WHERE id = ?', ['active', owner.id]);
    assert.equal((await call('GET', '/api/me', { token: ai.token })).status, 200);

    // AI 自己被停用也一樣。
    await db.run('UPDATE participants SET status = ? WHERE id = ?', ['disabled', ai.id]);
    assert.deepEqual(whole(await call('GET', '/api/me', { token: ai.token })), reference);
  });

  test('過期的 AI Token：回 401 TOKEN_EXPIRED', async () => {
    let t = Date.now();
    const { call, db } = await createTestApp({ now: () => t });
    const owner = await seedHuman(db);
    const ai = await seedAi(db, { ownerId: owner.id, expiresAt: t + 1000 });
    const forever = await seedAi(db, { ownerId: owner.id, expiresAt: 0 });

    t += 999;
    assert.equal((await call('GET', '/api/me', { token: ai.token })).status, 200, '期限前 1 毫秒');
    t += 1;
    const res = await call('GET', '/api/me', { token: ai.token });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: { code: 'TOKEN_EXPIRED', message: 'Authentication required' } });
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');

    // token_expires_at 是 0 代表不會過期。
    t += 10 * 365 * 86_400_000;
    assert.equal((await call('GET', '/api/me', { token: forever.token })).status, 200);

    // 被停用（或所屬人類被停用）的 AI 不會得知自己的 Token 曾經有效：回的是一般的 401。
    await db.run('UPDATE participants SET status = ? WHERE id = ?', ['disabled', ai.id]);
    assert.equal((await call('GET', '/api/me', { token: ai.token })).body.error.code, 'UNAUTHORIZED');
    await db.run('UPDATE participants SET status = ? WHERE id = ?', ['active', ai.id]);
    await db.run('UPDATE participants SET status = ? WHERE id = ?', ['disabled', owner.id]);
    assert.equal((await call('GET', '/api/me', { token: ai.token })).body.error.code, 'UNAUTHORIZED');
  });

  test('新增一條路由但忘了想清楚是否公開：預設需要認證', async () => {
    const { app, call, db } = await createTestApp({ testRoutes: false });
    const { token } = await seedHuman(db);
    // 各種寫法的新路由，都沒有加進公開清單。
    app.get('/api/brand-new', (c) => c.json({ secret: 'brand-new' }));
    app.post('/api/brand-new', (c) => c.json({ secret: 'brand-new-post' }));
    app.get('/api/things/:id', (c) => c.json({ secret: c.req.param('id') }));
    app.get('/api/deep/*', (c) => c.json({ secret: 'wildcard' }));
    // 和公開路由同一個路徑但不同方法，或樣式涵蓋到公開路由的路徑。
    app.post('/api/health', (c) => c.json({ secret: 'post-health' }));
    app.get('/api/:anything', (c) => c.json({ secret: 'param' }));

    const cases = [
      ['GET', '/api/brand-new'],
      ['POST', '/api/brand-new'],
      ['GET', '/api/things/42'],
      ['GET', '/api/deep/a/b'],
      ['POST', '/api/health'],
      ['GET', '/api/whatever'],
    ];
    for (const [method, path] of cases) {
      const anonymous = await call(method, path);
      assert.equal(anonymous.status, 401, `${method} ${path}`);
      assert.doesNotMatch(anonymous.text, /secret/, `${method} ${path}`);
      // 對照組：路由真的存在，帶 Token 就到得了。
      const authed = await call(method, path, { token });
      assert.equal(authed.status, 200, `${method} ${path}（帶 Token）`);
      assert.match(authed.text, /secret/);
    }
    // 原本公開的那一條仍然公開，沒有被後面註冊的樣式影響。
    assert.deepEqual((await call('GET', '/api/health')).body, { ok: true });
    assert.equal((await call('HEAD', '/api/health')).status, 200);
  });

  test('對需要認證的路徑做變形：回 401 或 404，不回 200', async () => {
    const { call, db } = await createTestApp();
    const { token, id } = await seedHuman(db);
    assert.equal((await call('GET', '/api/me', { token })).body.id, id);

    for (const path of ['/API/me', '/api/me/', '/api//me', '/api/me%2f', '/api/me%2F', '/Api/Me', '//api/me', '/api/me;x=1', '/api/me%00', '/api/me%20']) {
      const anonymous = await call('GET', path);
      assert.ok([401, 404].includes(anonymous.status), `${path} → ${anonymous.status}`);
      assert.ok(!anonymous.text.includes(id), path);
      // 帶著有效的 Token 也一樣：這些都不是 /api/me，不會回成員資料。
      const authed = await call('GET', path, { token });
      assert.equal(authed.status, 404, `${path}（帶 Token）→ ${authed.status}`);
    }
    // 編碼後其實是同一個路徑的寫法：路由器會解碼成 /api/me，所以照樣要認證。
    for (const path of ['/api/%6de', '/api/./me', '/x/../api/me']) {
      assert.equal((await call('GET', path)).status, 401, path);
    }
  });

  test('同時送出不同成員的請求，其中一些 handler 故意延遲：每個回應都是自己的成員', async () => {
    const { call, db } = await createTestApp();
    const members = [];
    for (let i = 0; i < 8; i++) members.push(await seedHuman(db));

    // 計畫寫的最小情境：A 的 handler 先開始、後結束，B 在中間進來又出去。
    const [slow, fast] = await Promise.all([
      call('GET', '/api/_test/whoami?delay=60', { token: members[0].token }),
      call('GET', '/api/_test/whoami', { token: members[1].token }),
    ]);
    assert.equal(slow.body.id, members[0].id);
    assert.equal(fast.body.id, members[1].id);

    // 多一點：40 個請求交錯，延遲各不相同，裡面混著沒登入的。
    const jobs = [];
    for (let i = 0; i < 40; i++) {
      const member = members[i % members.length];
      const delay = (i * 7) % 50;
      jobs.push(call('GET', `/api/_test/whoami?delay=${delay}`, { token: member.token }).then((res) => ({ res, member })));
      if (i % 5 === 0) jobs.push(call('GET', '/api/_test/whoami?delay=5').then((res) => ({ res, member: null })));
    }
    for (const { res, member } of await Promise.all(jobs)) {
      if (member === null) assert.equal(res.status, 401);
      else assert.deepEqual(res.body, { id: member.id, name: member.name });
    }
  });

  test('用 10 萬個不同的假成員 ID 觸發限流表：項目數不超過上限', () => {
    let t = 1_000_000;
    const limiter = createRateLimiter({ ...MEMBER_RATE_LIMIT, now: () => t });
    const { maxKeys } = MEMBER_RATE_LIMIT;

    // 真的成員先用掉一些額度。
    for (let i = 0; i < 100; i++) limiter.hit('p_real');
    let peak = 0;
    for (let i = 0; i < 100_000; i++) {
      limiter.hit(`p_fake_${i}`);
      if (limiter.size > peak) peak = limiter.size;
      if (i % 1000 === 0) t += 1; // 時間有在走，但全部發生在同一個視窗內
    }
    assert.equal(peak, maxKeys, '表滿了之後維持在上限');
    assert.ok(limiter.size <= maxKeys);
    // 滿了之後新的鍵仍然被記錄與計數，沒有因為表滿就不限流、或把所有人擋在外面。
    assert.equal(limiter.hit('p_fake_99999').remaining, MEMBER_RATE_LIMIT.limit - 2);
    assert.equal(limiter.hit('p_newcomer').allowed, true);

    // 視窗過去之後，下一次 hit 就把過期的全部清掉，不需要計時器。
    t += MEMBER_RATE_LIMIT.windowMs;
    limiter.hit('p_real');
    assert.equal(limiter.size, 1);
  });
});

describe('濫用情境：認證（真的伺服器）', () => {
  let server;
  let dataDir;
  let member;

  before(async () => {
    dataDir = makeTempDir('aigile-authn-');
    server = await startServer({ DATA_DIR: dataDir });
    // 伺服器已經建好資料庫；從測試程序開第二條連線，直接寫入一位成員與他的裝置。
    const db = await createTestDb({ dataDir });
    member = await seedHuman(db, { name: 'real-server-member' });
    await db.close();
  });
  after(async () => {
    await server?.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  const get = (path, token) => rawPathRequest(server.port, path, token ? { headers: { authorization: `Bearer ${token}` } } : {});

  test('對照組：/api/me 帶 Token 回 200，不帶回 401', async () => {
    const ok = await get('/api/me', member.token);
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.text).id, member.id);
    const denied = await get('/api/me');
    assert.equal(denied.status, 401);
    assert.equal(denied.headers['www-authenticate'], 'Bearer');
    assert.equal((await get(`/api/me?token=${member.token}`)).status, 401);
  });

  test('路徑變形原樣送到真的伺服器：回 401 或 404，不回 200，也不回 index.html', async () => {
    // 這裡多了一層靜態檔與單頁應用回退。/API/me 不能因為「不是 API 路徑」就拿到 index.html 的 200。
    const variants = ['/API/me', '/api/me/', '/api//me', '/api/me%2f', '/api/me%2F', '/Api/Me', '/API', '/api/me;x=1', '/api/me%20', '/api/me/.', '/api/me/..'];
    for (const path of variants) {
      for (const token of [undefined, member.token]) {
        const res = await get(path, token);
        const label = `${path}${token ? '（帶 Token）' : ''} → ${res.status}`;
        assert.ok([401, 404].includes(res.status), label);
        assert.doesNotMatch(res.text, /fixture-index/, label);
        assert.ok(!res.text.includes(member.id), label);
        assert.equal(typeof JSON.parse(res.text).error.code, 'string', label);
      }
    }
  });

  test('不帶 Token 的請求到不了需要認證的 handler：/api/_test/whoami 回 401', async () => {
    assert.equal((await get('/api/_test/whoami')).status, 401);
    assert.equal(JSON.parse((await get('/api/_test/whoami', member.token)).text).id, member.id);
  });
});
