// Day 2 的濫用情境測試。每一條對應 plan/day-02-http-skeleton.md「濫用情境測試」的一項。
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { rmSync } from 'node:fs';
import { createTestApp, createTestDb, makeTempDir, rawPathRequest, rawSocket, seedHuman, startServer } from '../helpers.js';

const MB = 1024 * 1024;

/**
 * 送出 totalBytes 的本文，重複寫同一塊 64 KB，測試程序自己不會佔 30 MB。
 * 伺服器會在收完之前就回應並關閉連線，所以寫入端的 EPIPE／ECONNRESET 是預期中的。
 * 回傳伺服器的回應（拿不到回應就丟錯）。
 *
 * 回應遺失時最多重試兩次。伺服器在本文還沒收完時就回 413 並關閉連線，作業系統會送出 RST；
 * 用戶端如果還沒把回應從 socket 讀出來，回應就跟著被丟掉。這是 TCP 的行為，測試機器忙的時候
 * （多個測試檔同時跑）偶爾會發生。見 docs/known-limitations.md。
 *
 * 只有「連線被關掉而沒有回應」才重試，而且每次都印一行，這樣回應開始常常遺失時看得出來。
 * 等到期限還沒有結果（伺服器沒回應也沒關連線）是另一回事，不重試。
 * 回傳值的 attempts 是總共試了幾次。
 */
async function sendLargeBody(port, path, totalBytes, options) {
  for (let attempts = 1; ; attempts++) {
    try {
      return { ...(await sendLargeBodyOnce(port, path, totalBytes, options)), attempts };
    } catch (err) {
      if (attempts === 3 || err.code !== 'RESPONSE_LOST') throw err;
      console.error(`[test] ${path}: connection closed with no response after ${err.sent} bytes (attempt ${attempts} of 3), retrying`);
    }
  }
}

function sendLargeBodyOnce(port, path, totalBytes, { chunked }) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json' };
    if (!chunked) headers['content-length'] = String(totalBytes);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers, agent: false });
    let response = null;
    let sent = 0;
    let stopped = false; // 不再寫入（寫完了，或連線已經斷了）
    let settled = false;
    const settle = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      req.destroy();
      if (response) return resolve({ ...response, sent });
      const what = reason === 'TIMED_OUT' ? 'no response within 15 s' : 'connection closed with no response';
      reject(Object.assign(new Error(`${what} after sending ${sent} bytes`), { code: reason, sent }));
    };
    // 保險：不管連線以什麼方式結束，這個函式一定會在期限內有結果。
    const deadline = setTimeout(() => settle('TIMED_OUT'), 15_000);
    // 連線斷了之後，給已經在路上的回應一點時間抵達。
    const stop = () => {
      stopped = true;
      setTimeout(() => settle('RESPONSE_LOST'), 300);
    };
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('error', () => {});
      res.on('end', () => {
        response = { status: res.statusCode, text: Buffer.concat(chunks).toString() };
        if (stopped) settle('RESPONSE_LOST');
      });
    });
    // 伺服器提早關閉連線時，可能只有 close 而沒有 error（例如正卡在等 drain 的時候）。
    req.on('error', stop);
    req.on('close', stop);
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const pump = () => {
      while (!stopped && sent < totalBytes) {
        const n = Math.min(chunk.length, totalBytes - sent);
        sent += n;
        if (!req.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return req.once('drain', pump);
      }
      if (!stopped) {
        stopped = true;
        req.end();
        if (response) settle('RESPONSE_LOST');
      }
    };
    pump();
  });
}

describe('濫用情境（真的伺服器）', { timeout: 60_000 }, () => {
  let server;
  let dataDir;
  let member;
  before(
    async () => {
      dataDir = makeTempDir('aigile-abuse-');
      server = await startServer({
        DATA_DIR: dataDir,
        // 逾時設短，慢速標頭的測試才不用等很久。
        HEADERS_TIMEOUT_MS: '1000',
        REQUEST_TIMEOUT_MS: '5000',
        CONNECTIONS_CHECK_INTERVAL_MS: '200',
      });
      // 一位已登入的成員：有些情境要通過認證才測得到後面的行為。
      const db = await createTestDb({ dataDir });
      member = await seedHuman(db);
      await db.close();
    },
    { timeout: 15_000 },
  );
  after(async () => {
    await server?.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  const healthy = async () => {
    assert.ok(server.alive(), `伺服器程序已結束：${server.stderr()}`);
    const res = await fetch(`${server.origin}/api/health`);
    assert.equal(res.status, 200);
  };

  test('送 30 MB 的本文（帶 Content-Length）：回 413，伺服器記憶體沒有跟著漲', async () => {
    await healthy();
    const before = server.rssMb();
    const res = await sendLargeBody(server.port, '/api/_test/echo', 30 * MB, { chunked: false });
    assert.equal(res.status, 413);
    assert.equal(JSON.parse(res.text).error.code, 'PAYLOAD_TOO_LARGE');
    // RSS 只取一次樣不可靠（垃圾回收的時機不固定），所以多取幾次、看最小值。
    let afterRss = server.rssMb();
    for (let i = 0; i < 10 && afterRss - before >= 15; i++) {
      await sleep(200);
      afterRss = Math.min(afterRss, server.rssMb());
    }
    assert.ok(afterRss - before < 15, `RSS 從 ${before.toFixed(1)} MB 漲到 ${afterRss.toFixed(1)} MB`);
    await healthy();
  });

  test('不帶 Content-Length、用分塊傳輸送超過上限的本文：同樣回 413', async (t) => {
    const before = server.rssMb();
    const res = await sendLargeBody(server.port, '/api/_test/echo', 30 * MB, { chunked: true });
    assert.equal(res.status, 413);
    assert.equal(JSON.parse(res.text).error.code, 'PAYLOAD_TOO_LARGE');
    // hono/body-limit 遇到分塊傳輸會邊讀邊累積，到上限（預設 1 MB）才拒絕。
    // 記憶體只記錄數字，不設門檻（垃圾回收的時機不固定）。
    assert.ok(res.sent < 30 * MB, `伺服器在收完之前就拒絕（實際送出 ${res.sent} 位元組）`);
    t.diagnostic(`分塊傳輸 30 MB 後伺服器 RSS：${before.toFixed(1)} MB → ${server.rssMb().toFixed(1)} MB`);
    await healthy();
  });

  test('分塊傳輸只超過 JSON 上限一點（2 MB）、打在不存在的路由上：同樣回 413', async () => {
    for (const path of ['/api/_test/echo', '/api/anything']) {
      const res = await sendLargeBody(server.port, path, 2 * MB, { chunked: true });
      assert.equal(res.status, 413, path);
      assert.equal(JSON.parse(res.text).error.code, 'PAYLOAD_TOO_LARGE', path);
    }
    await healthy();
  });

  test('Content-Length 說謊（宣稱很小、實際很大）：多出來的位元組不會被當成本文', async () => {
    const body = '{"a":1}';
    const res = await rawSocket(
      server.port,
      `POST /api/_test/echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}${'x'.repeat(1 * MB)}`,
    );
    // Node 的解析器把多出來的位元組當成下一個請求，發現不合法就回 400 並關閉連線。
    // 回 200（只處理宣稱的長度）也可以接受；重點是多的位元組沒有被讀成本文。
    assert.ok([200, 400].includes(res.status), `status ${res.status}`);
    assert.ok(res.closed);
    assert.doesNotMatch(res.text, /xxxx/);
    await healthy();
  });

  test('送不合法的 JSON：回 400，不是 500', async () => {
    for (const body of ['{"a":', '{a:1}', 'not json', '{"a":1}}', '\u0000']) {
      const res = await fetch(`${server.origin}/api/_test/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(res.status, 400, body);
      assert.equal((await res.json()).error.code, 'INVALID_JSON', body);
    }
    await healthy();
  });

  test('送不合法的 Host 標頭：回 400，程序沒有結束', async () => {
    const hosts = ['bad host', 'a/b', 'evil.com@127.0.0.1', 'exa mple.com:80', '[::1', 'x:99999999'];
    for (const host of hosts) {
      const res = await rawSocket(server.port, `GET /api/health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      assert.equal(res.status, 400, `Host: ${host} → ${res.text.slice(0, 80)}`);
      assert.doesNotMatch(res.text, /"ok":true/);
    }
    // HTTP/1.1 完全不帶 Host（Node 自己擋）、帶兩個 Host（server.js 擋）
    assert.equal((await rawSocket(server.port, 'GET /api/health HTTP/1.1\r\nConnection: close\r\n\r\n')).status, 400);
    const twice = await rawSocket(server.port, 'GET /api/health HTTP/1.1\r\nHost: a\r\nhOsT: b\r\nConnection: close\r\n\r\n');
    assert.equal(twice.status, 400);
    assert.match(twice.text, /"code":"BAD_REQUEST"/);
    assert.doesNotMatch(twice.text, /"ok":true/);
    await healthy();
  });

  test('路徑穿越：回 404，不回檔案內容', async () => {
    // 對照組：確認靜態檔確實有在提供，這條測試才不是空過。
    assert.equal((await rawPathRequest(server.port, '/poll.mjs')).status, 200);

    const paths = [
      '/..%2f..%2fetc/passwd',
      '/%2e%2e/server.js',
      '/public/../server.js',
      '/../server.js',
      '/../../server.js',
      '/..%2fserver.js',
      '/%2e%2e%2fserver.js',
      '/..%5cserver.js',
      '/..\\server.js',
      '/....//server.js',
      '/%252e%252e/server.js',
      '/..%252f..%252fserver.js',
      '/..%c0%afserver.js',
      '/poll.mjs/../../server.js',
      '/./../server.js',
      '//etc/passwd',
      '/..;/server.js',
      '/%00/../server.js',
      '/app.js%00.html',
      '/../../../../../../../../etc/passwd',
      '/..%2f..%2f..%2f..%2f..%2f..%2f..%2f..%2fetc%2fpasswd',
    ];
    for (const path of paths) {
      const res = await rawPathRequest(server.port, path);
      // 絕對不能出現靜態檔資料夾以外的內容，也不能拿到資料夾內的其他檔案。
      assert.doesNotMatch(res.text, /createApp|root:.*:0:0|fixture-app|fixture-ai-script/, path);
      // 正規化之後剛好是合法網頁路徑的（例如 /../../etc/passwd 變成 /etc/passwd），
      // 會拿到單頁應用的 index.html，這是預期行為。其他一律 400 或 404。
      if (res.status === 200) assert.match(res.text, /^<!doctype html><title>fixture-index<\/title>\s*$/, path);
      else assert.ok([400, 404].includes(res.status), `${path} → ${res.status}`);
    }
    // 計畫列出的三條明確要求 404。
    for (const path of ['/..%2f..%2fetc/passwd', '/%2e%2e/server.js', '/public/../server.js']) {
      assert.equal((await rawPathRequest(server.port, path)).status, 404, path);
    }
    await healthy();
  });

  test('靜態檔資料夾以外的檔案拿不到：回 404', async () => {
    const paths = [
      '/package.json',
      '/package-lock.json',
      '/server.js',
      '/src/app.js',
      '/data/switch.db',
      '/.env',
      '/.git/config',
      '/.npmrc',
      '/node_modules/hono/package.json',
      '/test/helpers.js',
      '/web/dist/index.html',
    ];
    for (const path of paths) {
      const res = await rawPathRequest(server.port, path);
      assert.equal(res.status, 404, path);
      assert.equal(JSON.parse(res.text).error.code, 'NOT_FOUND', path);
    }
  });

  test('handler 丟出非 ApiError 的例外：回 500，不含堆疊或檔案路徑；下一個請求照常', async () => {
    for (const path of ['/api/_test/throw', '/api/_test/throw-async', '/api/_test/reject']) {
      const res = await fetch(`${server.origin}${path}`);
      const text = await res.text();
      assert.equal(res.status, 500, path);
      assert.deepEqual(JSON.parse(text), { error: { code: 'INTERNAL', message: 'Internal server error' } }, path);
      assert.doesNotMatch(text, /secret-detail|rejected string|\bat\b .*\(|\.js|node_modules|file:\/\//, path);
      await healthy();
    }
    // 細節有寫進伺服器日誌（stderr）。
    assert.match(server.stderr(), /secret-detail-in-sync-error/);
    assert.match(server.stderr(), /secret-detail-in-async-error/);
  });

  test('很慢地送標頭：連線在逾時後被關閉', async () => {
    const socket = net.connect(server.port, '127.0.0.1');
    const started = Date.now();
    let received = '';
    let closedAt = null;
    socket.on('data', (d) => (received += d));
    socket.on('close', () => (closedAt = Date.now()));
    socket.on('error', () => {});
    socket.write('GET /api/health HTTP/1.1\r\nHost: localhost\r\nX-Slow: ');
    // 每 100 毫秒送一個位元組，永遠不送完標頭。
    while (closedAt === null && Date.now() - started < 6000) {
      if (!socket.destroyed) socket.write('a');
      await sleep(100);
    }
    socket.destroy();
    assert.notEqual(closedAt, null, '6 秒內連線沒有被伺服器關閉');
    const elapsed = closedAt - started;
    assert.ok(elapsed >= 900 && elapsed < 4000, `在 ${elapsed} 毫秒後關閉（HEADERS_TIMEOUT_MS=1000）`);
    assert.match(received, /^HTTP\/1\.1 408/);
    assert.doesNotMatch(received, /"ok":true/);
    await healthy();
  });

  test('很慢地送本文：連線在請求逾時後被關閉', async () => {
    const res = await rawSocket(
      server.port,
      'POST /api/_test/echo HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"a":',
      { timeoutMs: 9000 },
    );
    assert.ok(res.closed, '9 秒內連線沒有被伺服器關閉');
    assert.ok(res.ms >= 4500 && res.ms < 8000, `在 ${res.ms} 毫秒後關閉（REQUEST_TIMEOUT_MS=5000）`);
    assert.doesNotMatch(res.text, /"got"/);
    await healthy();
  });

  test('對同一條路徑用沒註冊的方法：回 404 或 405，格式符合錯誤格式', async () => {
    // 要帶 Token：/api/health 只有 GET 是公開的，其他方法未登入時在認證那一層就回 401，測不到路由這一層。
    const authorization = `Bearer ${member.token}`;
    assert.equal((await fetch(`${server.origin}/api/me`, { headers: { authorization } })).status, 200, '對照組：Token 有效');
    for (const method of ['DELETE', 'POST', 'PUT', 'PATCH']) {
      const res = await fetch(`${server.origin}/api/health`, { method, headers: { authorization } });
      assert.ok([404, 405].includes(res.status), `${method} → ${res.status}`);
      const body = await res.json();
      assert.equal(typeof body.error.code, 'string', method);
      assert.equal(typeof body.error.message, 'string', method);
      // 沒登入時是 401，同樣是統一的錯誤格式。
      const anonymous = await fetch(`${server.origin}/api/health`, { method });
      assert.equal(anonymous.status, 401, method);
      assert.equal((await anonymous.json()).error.code, 'UNAUTHORIZED', method);
    }
    // 連 HTTP 都不認得的方法
    const weird = await rawSocket(server.port, 'FROB /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    assert.ok([400, 401, 404, 405].includes(weird.status), `FROB → ${weird.status}`);
    assert.doesNotMatch(weird.text, /"ok":true/);
    await healthy();
  });
});

describe('濫用情境（不開埠）', () => {
  test('例外的細節寫進日誌，不出現在回應裡', async () => {
    const { call, logs } = await createTestApp();
    const res = await call('GET', '/api/_test/throw');
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: { code: 'INTERNAL', message: 'Internal server error' } });
    assert.equal(logs.length, 1);
    assert.match(String(logs[0][1]?.stack), /secret-detail-in-sync-error/);
  });

  test('ApiError 的 extra 不能蓋掉 code 與 message', async () => {
    const { app, call } = await createTestApp({ openRoutes: ['GET /api/_test/override'] });
    const { ApiError } = await import('../../src/errors.js');
    app.get('/api/_test/override', () => {
      throw new ApiError(400, 'REAL_CODE', 'real message', { code: 'FAKE', message: 'fake' });
    });
    const res = await call('GET', '/api/_test/override');
    assert.deepEqual(res.body, { error: { code: 'REAL_CODE', message: 'real message' } });
  });
});
