import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers.js';
import { ConfigError, loadConfig } from '../src/config.js';

function assertErrorFormat(res, status, code) {
  assert.equal(res.status, status);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(typeof res.body?.error?.code, 'string');
  assert.equal(typeof res.body?.error?.message, 'string');
  if (code) assert.equal(res.body.error.code, code);
}

test('GET /api/health 只回 { ok: true }', async () => {
  const { call } = createTestApp();
  const res = await call('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
});

test('不存在的路徑回 404 與統一的錯誤格式，不是 Hono 預設的純文字', async () => {
  const { call } = createTestApp();
  assertErrorFormat(await call('GET', '/api/does-not-exist'), 404, 'NOT_FOUND');
  assertErrorFormat(await call('GET', '/nowhere'), 404, 'NOT_FOUND');
});

test('ApiError 轉成對應的狀態碼、錯誤碼與額外欄位', async () => {
  const { call, logs } = createTestApp();
  const res = await call('GET', '/api/_test/api-error');
  assertErrorFormat(res, 409, 'TEST_CONFLICT');
  assert.deepEqual(res.body, { error: { hint: 'extra-field', code: 'TEST_CONFLICT', message: 'conflict for test' } });
  assert.equal(logs.length, 0, 'ApiError 是預期中的錯誤，不寫錯誤日誌');
});

test('readJson：合法的 JSON 物件會被解析', async () => {
  const { call } = createTestApp();
  const res = await call('POST', '/api/_test/echo', { body: { a: 1, 中文: '好' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { got: { a: 1, 中文: '好' } });
});

test('readJson：本文不是 JSON 物件（null、陣列、字串、數字、空的）回 400', async () => {
  const { call } = createTestApp();
  for (const body of ['null', '[1,2]', '"text"', '42', '']) {
    assertErrorFormat(await call('POST', '/api/_test/echo', { body }), 400, 'INVALID_JSON');
  }
});

test('超過上限的本文回 413 與統一的錯誤格式；剛好等於上限則放行', async () => {
  const { call, config } = createTestApp({ env: { MAX_BODY_MB: '1' } });
  assert.equal(config.maxBodyBytes, 1024 * 1024);
  const pad = (total) => `{"p":"${'x'.repeat(total - 8)}"}`;
  assert.equal((await call('POST', '/api/_test/echo', { body: pad(config.maxBodyBytes) })).status, 200);
  assertErrorFormat(await call('POST', '/api/_test/echo', { body: pad(config.maxBodyBytes + 1) }), 413, 'PAYLOAD_TOO_LARGE');
});

test('中介層順序：大小上限在 handler 之前，過大又不合法的 JSON 得到 413 而不是 400', async () => {
  const { call } = createTestApp({ env: { MAX_BODY_MB: '1' } });
  const res = await call('POST', '/api/_test/echo', { body: '{'.repeat(2 * 1024 * 1024) });
  assertErrorFormat(res, 413, 'PAYLOAD_TOO_LARGE');
});

test('大小上限也套用在不存在的 /api 路徑上（在路由比對之前）', async () => {
  const { call } = createTestApp({ env: { MAX_BODY_MB: '1' } });
  const res = await call('POST', '/api/does-not-exist', { body: 'x'.repeat(2 * 1024 * 1024) });
  assertErrorFormat(res, 413, 'PAYLOAD_TOO_LARGE');
});

test('loadConfig：預設值', () => {
  const config = loadConfig({});
  assert.equal(config.host, '127.0.0.1', '預設只綁定本機');
  assert.equal(config.port, 3000);
  assert.equal(config.maxBodyBytes, 26 * 1024 * 1024);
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
    { HEADERS_TIMEOUT_MS: '5' },
    { HEADERS_TIMEOUT_MS: '60000', REQUEST_TIMEOUT_MS: '30000' },
  ];
  for (const env of bad) {
    assert.throws(() => loadConfig(env), ConfigError, JSON.stringify(env));
  }
});
