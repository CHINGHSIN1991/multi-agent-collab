// 真的啟動伺服器的測試：專門測 app.request() 測不到的東西（進入點、靜態檔、設定錯誤時的行為）。
// 逾時與大本文的串流行為在 test/abuse/http.test.js。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const SERVER_JS = fileURLToPath(new URL('../server.js', import.meta.url));

let server;
before(async () => {
  server = await startServer();
});
after(() => server?.stop());

test('真的伺服器：GET /api/health 回 {"ok":true}', async () => {
  const res = await fetch(`${server.origin}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"ok":true}');
});

test('靜態檔：web/dist 與 public/ 兩個資料夾的檔案都拿得到', async () => {
  const app = await fetch(`${server.origin}/app.js`);
  assert.equal(app.status, 200);
  assert.match(app.headers.get('content-type'), /javascript/);
  assert.match(await app.text(), /fixture-app/);

  const script = await fetch(`${server.origin}/poll.mjs`);
  assert.equal(script.status, 200);
  assert.match(await script.text(), /fixture-ai-script/);
});

test('單頁應用回退：沒有副檔名的網頁路徑回 index.html', async () => {
  for (const path of ['/', '/p/demo/cards', '/my-ai', '/invite/AbC123']) {
    const res = await fetch(`${server.origin}${path}`);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /^text\/html/, path);
    assert.match(await res.text(), /fixture-index/, path);
  }
});

test('回退不涵蓋 /api：不存在的 API 路徑回 JSON 的 404，不是 index.html', async () => {
  for (const path of ['/api', '/api/', '/api/nope', '/api/p/demo']) {
    const res = await fetch(`${server.origin}${path}`);
    assert.equal(res.status, 404, path);
    assert.equal((await res.json()).error.code, 'NOT_FOUND', path);
  }
});

test('回退只處理 GET：對網頁路徑送 POST 回 404', async () => {
  const res = await fetch(`${server.origin}/p/demo/cards`, { method: 'POST', body: 'x' });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'NOT_FOUND');
});

test('有副檔名但不存在的檔案回 404，不回 index.html', async () => {
  const res = await fetch(`${server.origin}/missing.js`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error.code, 'NOT_FOUND');
});

test('設定不合法時 server.js 拒絕啟動（結束代碼 1，並說明原因）', () => {
  const run = spawnSync(process.execPath, [SERVER_JS], {
    env: { PATH: process.env.PATH, PORT: 'not-a-number' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /PORT must be an integer/);
});
