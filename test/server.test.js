// 真的啟動伺服器的測試：專門測 app.request() 測不到的東西（進入點、靜態檔、設定錯誤時的行為）。
// 逾時與大本文的串流行為在 test/abuse/http.test.js。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rawPathRequest, startServer } from './helpers.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER_JS = fileURLToPath(new URL('../server.js', import.meta.url));

let server;
before(
  async () => {
    server = await startServer();
  },
  { timeout: 15_000 },
);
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

test('單頁應用回退：中間的段可以有「.」（/p/v1.2/cards），查詢字串裡的 % 不影響', async () => {
  for (const path of ['/p/v1.2/cards', '/p/my.project/cards/3', '/p/demo?q=%20a%2Fb', '/?next=%2Fp%2Fdemo']) {
    const res = await rawPathRequest(server.port, path);
    assert.equal(res.status, 200, path);
    assert.match(res.text, /fixture-index/, path);
  }
});

test('單頁應用回退：路徑本身含 %（編碼過）就不回退，回 404', async () => {
  for (const path of ['/a%20b', '/p/%E4%B8%AD', '/p/%E4%B8%AD/cards', '/p%2Fdemo', '/%70/demo']) {
    const res = await rawPathRequest(server.port, path);
    assert.equal(res.status, 404, path);
    assert.equal(JSON.parse(res.text).error.code, 'NOT_FOUND', path);
  }
});

test('隱藏檔：靜態檔資料夾裡以「.」開頭的檔案拿不到，也不回退', async () => {
  for (const file of ['public/.hidden', 'public/sub/.hidden', 'web/.env.local']) {
    assert.ok(existsSync(new URL(`./fixtures/${file}`, import.meta.url)), `缺少測試用的隱藏檔 test/fixtures/${file}`);
  }
  const paths = ['/.hidden', '/sub/.hidden', '/.env.local', '/%2ehidden', '/%2Ehidden', '/sub/%2ehidden', '/sub/./.hidden', '/.hidden/', '/.hidden?x=1'];
  for (const path of paths) {
    const res = await rawPathRequest(server.port, path);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(res.text, /fixture-hidden-file/, path);
    assert.equal(JSON.parse(res.text).error.code, 'NOT_FOUND', path);
  }
});

test('回退不涵蓋 /api：不存在的 API 路徑回 JSON 的錯誤，不是 index.html', async () => {
  // /api 與它底下的路徑未登入時一律 401（不論存不存在）。Hono 的 /api/* 也涵蓋 /api 本身。
  for (const [path, status, code] of [
    ['/api', 401, 'UNAUTHORIZED'],
    ['/api/', 401, 'UNAUTHORIZED'],
    ['/api/nope', 401, 'UNAUTHORIZED'],
    ['/api/p/demo', 401, 'UNAUTHORIZED'],
    // 大小寫不同的不是 API 路由，但也不回退到 index.html。
    ['/API', 404, 'NOT_FOUND'],
    ['/API/nope', 404, 'NOT_FOUND'],
    ['/Api/p/demo', 404, 'NOT_FOUND'],
  ]) {
    const res = await fetch(`${server.origin}${path}`);
    assert.equal(res.status, status, path);
    assert.equal((await res.json()).error.code, code, path);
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

test('開埠失敗（埠已被佔用）：印一行原因並以代碼 1 結束，不是一整段堆疊', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'aigile-data-'));
  const run = spawnSync(process.execPath, [SERVER_JS], {
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(server.port), DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: 10_000,
  });
  rmSync(dataDir, { recursive: true, force: true });
  assert.equal(run.status, 1);
  // node:sqlite 載入時會在 stderr 印一段 ExperimentalWarning，所以只比對我們自己印的那一行，並確認沒有堆疊。
  assert.match(run.stderr, /^\[server\] cannot listen on 127\.0\.0\.1:\d+: EADDRINUSE$/m);
  assert.doesNotMatch(run.stderr, /^\s+at /m);
});

test('HOST 長得像 IP 卻不是合法的 IP：設定階段就拒絕（結束代碼 1）', () => {
  const run = spawnSync(process.execPath, [SERVER_JS], {
    env: { PATH: process.env.PATH, HOST: '999.999.999.999', PORT: '0' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^\[config\] HOST is not a valid address/m);
});

test('進入點：`node server`（不帶副檔名）與經由符號連結啟動，都真的有開埠', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aigile-entry-'));
  const link = join(dir, 'release');
  symlinkSync(REPO_ROOT, link, 'dir');
  const variants = [
    { args: ['server'], cwd: REPO_ROOT },
    { args: [join(link, 'server.js')] },
    { args: [join(link, 'server')] },
  ];
  try {
    for (const options of variants) {
      const s = await startServer({}, options);
      try {
        const res = await fetch(`${s.origin}/api/health`);
        assert.equal(res.status, 200, JSON.stringify(options.args));
      } finally {
        await s.stop();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('正式的 public/ 資料夾：/.gitkeep 拿不到', async () => {
  const s = await startServer({}, { args: [SERVER_JS] });
  try {
    const res = await rawPathRequest(s.port, '/.gitkeep');
    assert.equal(res.status, 404);
  } finally {
    await s.stop();
  }
});

test('startServer：子程序一直沒印出 listening 時，在期限內失敗並砍掉子程序', async () => {
  const started = Date.now();
  await assert.rejects(
    startServer({}, { args: ['-e', 'setInterval(() => {}, 1000)'], startTimeoutMs: 300 }),
    /did not print the listening line within 300 ms/,
  );
  assert.ok(Date.now() - started < 5000);
});
