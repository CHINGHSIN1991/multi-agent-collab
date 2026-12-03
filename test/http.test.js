import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, seedHuman } from './helpers.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { ApiError } from '../src/errors.js';

function assertErrorFormat(res, status, code) {
  assert.equal(res.status, status);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(typeof res.body?.error?.code, 'string');
  assert.equal(typeof res.body?.error?.message, 'string');
  if (code) assert.equal(res.body.error.code, code);
}

test('GET /api/health 只回 { ok: true }', async () => {
  const { call } = await createTestApp();
  const res = await call('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
});

test('不存在的路徑回 404 與統一的錯誤格式，不是 Hono 預設的純文字', async () => {
  const { call, db } = await createTestApp();
  const { token } = await seedHuman(db);
  assertErrorFormat(await call('GET', '/api/does-not-exist', { token }), 404, 'NOT_FOUND');
  assertErrorFormat(await call('GET', '/nowhere'), 404, 'NOT_FOUND');
  // 沒登入時，/api/ 底下不存在的路徑和存在的一樣回 401：未登入的人分不出哪些路徑存在。
  assertErrorFormat(await call('GET', '/api/does-not-exist'), 401, 'UNAUTHORIZED');
});

test('ApiError 轉成對應的狀態碼、錯誤碼與額外欄位', async () => {
  const { call, logs } = await createTestApp();
  const res = await call('GET', '/api/_test/api-error');
  assertErrorFormat(res, 409, 'TEST_CONFLICT');
  assert.deepEqual(res.body, { error: { hint: 'extra-field', code: 'TEST_CONFLICT', message: 'conflict for test' } });
  assert.equal(logs.length, 0, 'ApiError 是預期中的錯誤，不寫錯誤日誌');
});

test('readJson：合法的 JSON 物件會被解析', async () => {
  const { call } = await createTestApp();
  const res = await call('POST', '/api/_test/echo', { body: { a: 1, 中文: '好' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { got: { a: 1, 中文: '好' } });
});

test('readJson：本文不是 JSON 物件（null、陣列、字串、數字、空的）回 400', async () => {
  const { call } = await createTestApp();
  for (const body of ['null', '[1,2]', '"text"', '42', '']) {
    assertErrorFormat(await call('POST', '/api/_test/echo', { body }), 400, 'INVALID_JSON');
  }
});

test('超過上限的本文回 413 與統一的錯誤格式；剛好等於上限則放行', async () => {
  const { call, config } = await createTestApp({ env: { MAX_JSON_BODY_KB: '64' } });
  assert.equal(config.maxJsonBodyBytes, 64 * 1024);
  const pad = (total) => `{"p":"${'x'.repeat(total - 8)}"}`;
  assert.equal((await call('POST', '/api/_test/echo', { body: pad(config.maxJsonBodyBytes) })).status, 200);
  assertErrorFormat(await call('POST', '/api/_test/echo', { body: pad(config.maxJsonBodyBytes + 1) }), 413, 'PAYLOAD_TOO_LARGE');
});

test('中介層順序：大小上限在 handler 之前，過大又不合法的 JSON 得到 413 而不是 400', async () => {
  const { call } = await createTestApp();
  const res = await call('POST', '/api/_test/echo', { body: '{'.repeat(2 * 1024 * 1024) });
  assertErrorFormat(res, 413, 'PAYLOAD_TOO_LARGE');
});

test('大小上限也套用在不存在的 /api 路徑上（在路由比對之前）', async () => {
  const { call } = await createTestApp();
  const res = await call('POST', '/api/does-not-exist', { body: 'x'.repeat(2 * 1024 * 1024) });
  assertErrorFormat(res, 413, 'PAYLOAD_TOO_LARGE');
});

test('/api 的上限是小的 JSON 上限，不是上傳用的 MAX_BODY_MB：預設 1 MB，把 MAX_BODY_MB 調大也不會放寬', async () => {
  const { call, config } = await createTestApp({ env: { MAX_BODY_MB: '100' } });
  assert.equal(config.maxJsonBodyBytes, 1024 * 1024);
  const res = await call('POST', '/api/_test/echo', { body: `{"p":"${'x'.repeat(1024 * 1024)}"}` });
  assertErrorFormat(res, 413, 'PAYLOAD_TOO_LARGE');
});

test('loadConfig：預設值', () => {
  const config = loadConfig({});
  assert.equal(config.host, '127.0.0.1', '預設只綁定本機');
  assert.equal(config.port, 3000);
  assert.equal(config.maxBodyBytes, 26 * 1024 * 1024);
  assert.equal(config.maxJsonBodyBytes, 1024 * 1024);
  assert.ok(Object.isFrozen(config));
});

test('loadConfig：不合法的值拒絕啟動，不默默用預設值', () => {
  const bad = [
    { PORT: 'abc' },
    { PORT: '70000' },
    { PORT: '-1' },
    { PORT: '3000abc' },
    { PORT: '1e3' },
    { PORT: '30.5' },
    { MAX_BODY_MB: '0' },
    { MAX_BODY_MB: '26MB' },
    { HOST: 'local host' },
    { HOST: 'http://x/' },
    { HOST: '999.999.999.999' },
    { HOST: '1.2.3' },
    { HOST: '::zz' },
    { HOST: '-bad.example' },
    { MAX_JSON_BODY_KB: '0' },
    { MAX_JSON_BODY_KB: '2048', MAX_BODY_MB: '1' },
    { HEADERS_TIMEOUT_MS: '5' },
    { HEADERS_TIMEOUT_MS: '60000', REQUEST_TIMEOUT_MS: '30000' },
  ];
  for (const env of bad) {
    assert.throws(() => loadConfig(env), ConfigError, JSON.stringify(env));
  }
});

test('loadConfig：合法的 HOST（IPv4、IPv6、主機名稱）都接受', () => {
  for (const HOST of ['127.0.0.1', '0.0.0.0', '::', '::1', 'fe80::1', 'localhost', 'my-host.example.com']) {
    assert.equal(loadConfig({ HOST }).host, HOST);
  }
});

test('ApiError：5xx 會寫進日誌，4xx 不會', async () => {
  const { app, call, logs } = await createTestApp({ openRoutes: ['GET /api/_test/unavailable'] });
  app.get('/api/_test/unavailable', () => {
    throw new ApiError(503, 'DB_UNAVAILABLE', 'Service unavailable');
  });
  const res = await call('GET', '/api/_test/unavailable');
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: { code: 'DB_UNAVAILABLE', message: 'Service unavailable' } });
  assert.equal(logs.length, 1);
  assert.match(logs[0][0], /GET \/api\/_test\/unavailable/);
  assert.equal(logs[0][1].code, 'DB_UNAVAILABLE');

  await call('GET', '/api/_test/api-error');
  assert.equal(logs.length, 1, '409 不寫日誌');
});

test('ApiError：狀態碼不是 400–599 的整數時，建構時就丟 RangeError；handler 裡寫錯會變成有紀錄的 500', async () => {
  for (const status of [200, 302, 399, 600, 404.5, '404', NaN, undefined]) {
    assert.throws(() => new ApiError(status, 'X'), RangeError, String(status));
  }
  assert.equal(new ApiError(400, 'X').status, 400);
  assert.equal(new ApiError(599, 'X').status, 599);

  const { app, call, logs } = await createTestApp({ openRoutes: ['GET /api/_test/bad-status'] });
  app.get('/api/_test/bad-status', () => {
    throw new ApiError(200, 'NOT_AN_ERROR');
  });
  const res = await call('GET', '/api/_test/bad-status');
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: { code: 'INTERNAL', message: 'Internal server error' } });
  assert.equal(logs.length, 1);
});
