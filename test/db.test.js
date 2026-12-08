// 資料庫轉接層（node-db.js、src/db.js）與 schema.sql 的結構。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, prepareDataDir, DB_FILE } from '../node-db.js';
import { DbError, scanSql } from '../src/db.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { createTestApp, createTestDb, makeTempDir } from './helpers.js';

const NOW = 1_800_000_000_000;
const human = (id, name = id) => ({
  sql: 'INSERT INTO participants (id, kind, name, code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  params: [id, 'human', name, `code-${id}`, NOW, NOW],
});
const isUsageError = (err) => err instanceof DbError && err.kind === 'usage';
const modeOf = (path) => statSync(path).mode & 0o777;
const posixOnly = { skip: process.platform === 'win32' ? 'Windows 沒有 POSIX 檔案權限' : false };

test('轉接層只對外提供 get、all、run、batch（加上 close）', async () => {
  const db = openDatabase();
  assert.deepEqual(Object.keys(db).sort(), ['all', 'batch', 'close', 'get', 'run']);
  assert.ok(Object.isFrozen(db));
  await db.close();
});

test('run、get、all 的基本行為', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  assert.deepEqual(await db.run('INSERT INTO t (v) VALUES (?)', ['a']), { changes: 1, lastInsertRowid: 1 });
  assert.deepEqual(await db.run('INSERT INTO t (v) VALUES (?)', ['b']), { changes: 1, lastInsertRowid: 2 });
  assert.deepEqual({ ...(await db.get('SELECT id, v FROM t WHERE v = ?', ['b'])) }, { id: 2, v: 'b' });
  assert.equal(await db.get('SELECT id FROM t WHERE v = ?', ['none']), null, '查不到回 null，不是 undefined');
  assert.deepEqual((await db.all('SELECT v FROM t ORDER BY id')).map((r) => r.v), ['a', 'b']);
  assert.deepEqual(await db.all('SELECT v FROM t WHERE v = ?', ['none']), []);
  // UPDATE 的影響列數：之後「用掉邀請」這類操作靠它判斷有沒有搶到。
  assert.equal((await db.run('UPDATE t SET v = ? WHERE v = ?', ['z', 'none'])).changes, 0);
  assert.equal((await db.run('UPDATE t SET v = ?', ['z'])).changes, 2);
  await db.close();
});

test('參數可以是 null、字串、數字、bigint、Uint8Array', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (a, b, c, d, e)');
  await db.run('INSERT INTO t VALUES (?, ?, ?, ?, ?)', [null, '文字', 1.5, 7n, new Uint8Array([1, 2, 3])]);
  const row = await db.get('SELECT * FROM t');
  assert.equal(row.a, null);
  assert.equal(row.b, '文字');
  assert.equal(row.c, 1.5);
  assert.equal(row.d, 7);
  assert.deepEqual([...row.e], [1, 2, 3]);
  await db.close();
});

test('四個方法都回傳 Promise；錯誤是 rejected Promise，不會同步丟出', async () => {
  const db = openDatabase();
  const calls = [
    () => db.get('SELECT * FROM no_such_table'),
    () => db.all('SELECT * FROM no_such_table'),
    () => db.run('INSERT INTO no_such_table VALUES (1)'),
    () => db.batch([{ sql: 'INSERT INTO no_such_table VALUES (1)' }]),
    () => db.get(42),
    () => db.batch('not an array'),
  ];
  for (const call of calls) {
    const result = call(); // 同步丟出的話，測試會在這一行失敗
    assert.ok(result instanceof Promise);
    await assert.rejects(result, DbError);
  }
  await db.close();
});

test('呼叫方式不對：在碰資料庫之前就拒絕（DbError，kind 為 usage）', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (v)');
  await assert.rejects(db.run(undefined), isUsageError);
  // get 與 all 也一樣先檢查：不能讓 node:sqlite 先看到形狀不對的 SQL。
  await assert.rejects(db.get(42), isUsageError);
  await assert.rejects(db.all(null), isUsageError);
  await assert.rejects(db.get('SELECT * FROM t WHERE v = ?', [{}]), isUsageError);
  await assert.rejects(db.all('SELECT * FROM t WHERE v = ?', 'x'), isUsageError);
  await assert.rejects(db.run(''), isUsageError);
  await assert.rejects(db.run(['INSERT INTO t VALUES (1)']), isUsageError);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', 'x'), isUsageError, 'params 必須是陣列');
  // 對照組：node:sqlite 把一般物件當成具名參數，不報錯，結果綁成 NULL。轉接層要自己擋。
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', [{ v: 1 }]), isUsageError);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', [undefined]), isUsageError);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', [true]), /use 0\/1 for booleans/);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', [NaN]), isUsageError);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', [Infinity]), isUsageError);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', [new Date()]), isUsageError);
  await assert.rejects(db.batch([['INSERT INTO t VALUES (1)']]), isUsageError);
  await assert.rejects(db.batch([null]), isUsageError);
  assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 0, '以上沒有任何一個寫入成功');
  await db.close();
});

test('batch：全部成功就一起提交，回傳每個敘述的結果', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  const results = await db.batch([
    { sql: 'INSERT INTO t (v) VALUES (?)', params: ['a'] },
    { sql: 'INSERT INTO t (v) VALUES (?)', params: ['b'] },
    { sql: 'UPDATE t SET v = v || ?', params: ['!'] },
    { sql: 'DELETE FROM t WHERE v = ?', params: ['none'] },
  ]);
  assert.deepEqual(
    results.map((r) => r.changes),
    [1, 1, 2, 0],
  );
  assert.equal(results[1].lastInsertRowid, 2);
  assert.deepEqual((await db.all('SELECT v FROM t ORDER BY id')).map((r) => r.v), ['a!', 'b!']);
  assert.deepEqual(await db.batch([]), []);
  await db.close();
});

test('batch：其中一個敘述的形狀不對時，前面的敘述也不會執行', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (v)');
  await assert.rejects(
    db.batch([{ sql: 'INSERT INTO t VALUES (?)', params: ['a'] }, { sql: 'INSERT INTO t VALUES (?)', params: [{}] }]),
    isUsageError,
  );
  assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 0);
  // 失敗之後連線沒有卡在交易裡，下一個 batch 照常運作。
  await db.batch([{ sql: 'INSERT INTO t VALUES (?)', params: ['ok'] }]);
  assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 1);
  await db.close();
});

test('違反約束的錯誤帶有 kind，handler 不用解析訊息', async () => {
  const db = await createTestDb();
  await db.batch([human('p_a', 'Alice')]);
  const kindOf = (promise) => promise.then(() => 'no error', (err) => err.kind);
  assert.equal(await kindOf(db.batch([human('p_b', 'ALICE')])), 'unique', '名稱不分大小寫');
  assert.equal(await kindOf(db.run('UPDATE participants SET kind = ? WHERE id = ?', ['robot', 'p_a'])), 'check');
  assert.equal(await kindOf(db.run('UPDATE participants SET name = ? WHERE id = ?', [null, 'p_a'])), 'not_null');
  assert.equal(
    await kindOf(db.run('INSERT INTO devices (id, participant_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', ['d1', 'p_none', 'h', NOW, NOW + 1])),
    'foreign_key',
  );
  assert.equal(await kindOf(db.get('SELECT * FROM no_such_table')), 'other');
  await db.close();
});

test('檔案資料庫：開啟後是 WAL 模式，外鍵檢查是開的', async () => {
  const dir = makeTempDir();
  try {
    const db = openDatabase(prepareDataDir(dir));
    // 轉接層不收 PRAGMA；讀設定值用只能讀的表格函式。
    assert.equal((await db.get('SELECT journal_mode FROM pragma_journal_mode')).journal_mode, 'wal');
    assert.equal((await db.get('SELECT foreign_keys FROM pragma_foreign_keys')).foreign_keys, 1);
    assert.equal((await db.get('SELECT timeout FROM pragma_busy_timeout')).timeout, 5000);
    await db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('記憶體資料庫：外鍵檢查也是開的（WAL 對記憶體資料庫沒有作用）', async () => {
  const db = openDatabase();
  assert.equal((await db.get('SELECT foreign_keys FROM pragma_foreign_keys')).foreign_keys, 1);
  assert.equal((await db.get('SELECT journal_mode FROM pragma_journal_mode')).journal_mode, 'memory');
  await db.close();
});

test('權限：資料夾 0700，資料庫檔與 -wal、-shm 都是 0600', posixOnly, async () => {
  const parent = makeTempDir();
  const dir = join(parent, 'nested', 'data'); // 還不存在，連同上層一起建立
  const oldUmask = process.umask(0o022); // 常見的 umask；確認結果不是靠 umask 剛好湊出來的
  try {
    const file = prepareDataDir(dir);
    assert.equal(file, join(dir, DB_FILE));
    const db = openDatabase(file);
    await db.run('CREATE TABLE t (v)');
    await db.run('INSERT INTO t VALUES (?)', ['x']);
    assert.equal(modeOf(dir), 0o700);
    assert.equal(modeOf(file), 0o600);
    // 對照組：這兩個檔案真的存在，不然下面兩行會因為 ENOENT 失敗而不是因為權限。
    assert.ok(existsSync(`${file}-wal`) && existsSync(`${file}-shm`));
    assert.equal(modeOf(`${file}-wal`), 0o600);
    assert.equal(modeOf(`${file}-shm`), 0o600);
    await db.close();
  } finally {
    process.umask(oldUmask);
    rmSync(parent, { recursive: true, force: true });
  }
});

test('權限：既有的資料夾權限太寬時拒絕啟動，不擅自改它的權限', posixOnly, () => {
  // DATA_DIR 是使用者給的路徑。設成 .、家目錄或共用資料夾時，自動 chmod 會把別人鎖在外面。
  const dir = makeTempDir();
  try {
    for (const mode of [0o775, 0o750, 0o701]) {
      chmodSync(dir, mode);
      assert.throws(() => prepareDataDir(dir), /accessible by other users.*chmod 700/);
      assert.equal(modeOf(dir), mode, '資料夾的權限被改了');
      assert.equal(existsSync(join(dir, DB_FILE)), false, '在被拒絕的資料夾裡建了檔案');
    }
    // 對照組：照訊息說的做之後就能啟動。
    chmodSync(dir, 0o700);
    assert.equal(prepareDataDir(dir), join(dir, DB_FILE));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('權限：既有的資料庫檔權限太寬時，啟動時收緊成 0600', posixOnly, () => {
  const dir = makeTempDir();
  try {
    writeFileSync(join(dir, DB_FILE), '');
    chmodSync(join(dir, DB_FILE), 0o644);
    prepareDataDir(dir);
    assert.equal(modeOf(dir), 0o700);
    assert.equal(modeOf(join(dir, DB_FILE)), 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DATA_DIR 指到一個檔案而不是資料夾：丟出錯誤', () => {
  const dir = makeTempDir();
  try {
    writeFileSync(join(dir, 'a-file'), 'x');
    assert.throws(() => prepareDataDir(join(dir, 'a-file')));
    mkdirSync(join(dir, 'ok'), { mode: 0o700 });
    assert.doesNotThrow(() => prepareDataDir(join(dir, 'ok')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('檔案不是 SQLite 資料庫：丟出 DbError，而且不留下開著的連線', () => {
  const dir = makeTempDir();
  try {
    const file = join(dir, 'not-a-db');
    writeFileSync(file, 'this is definitely not a sqlite database file, just some text.\n'.repeat(40));
    assert.throws(() => openDatabase(file), (err) => err instanceof DbError && /not a database/.test(err.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('交易控制敘述一律拒絕：連線不會卡在交易裡，batch 不會被中途提交', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (v INTEGER)');
  for (const sql of ['BEGIN', 'begin immediate', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT s', 'RELEASE s', '/* x */ COMMIT', ';COMMIT', '-- x\n  BEGIN']) {
    for (const call of [() => db.run(sql), () => db.get(sql), () => db.all(sql), () => db.batch([{ sql }])]) {
      await assert.rejects(call(), isUsageError, sql);
    }
  }
  // 審查時重現過的情境：batch 中途的 COMMIT 讓前後的寫入都留了下來。
  await assert.rejects(
    db.batch([
      { sql: 'INSERT INTO t VALUES (?)', params: [1] },
      { sql: 'COMMIT' },
      { sql: 'INSERT INTO t VALUES (?)', params: [2] },
      { sql: 'INSERT INTO nosuch VALUES (1)' },
    ]),
    isUsageError,
  );
  assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 0);
  // 被拒絕之後 batch 照常運作（沒有「cannot start a transaction within a transaction」）。
  await db.batch([{ sql: 'INSERT INTO t VALUES (?)', params: [3] }]);
  assert.deepEqual((await db.all('SELECT v FROM t')).map((r) => r.v), [3]);
  await db.close();
});

test('PRAGMA、ATTACH、DETACH、VACUUM、EXPLAIN 一律拒絕：業務程式關不掉外鍵檢查', async () => {
  const db = await createTestDb();
  for (const sql of ['PRAGMA foreign_keys = OFF', 'pragma foreign_keys', '/* x */ PRAGMA foreign_keys = OFF', "ATTACH DATABASE ':memory:' AS other", 'DETACH DATABASE other', 'VACUUM',
    // PRAGMA 在準備敘述時就生效，所以包在 EXPLAIN 裡面一樣會關掉外鍵檢查。
    'EXPLAIN PRAGMA foreign_keys = OFF', 'EXPLAIN QUERY PLAN PRAGMA foreign_keys = OFF', 'explain SELECT 1']) {
    for (const call of [() => db.run(sql), () => db.get(sql), () => db.all(sql), () => db.batch([{ sql }])]) {
      await assert.rejects(call(), isUsageError, sql);
    }
  }
  assert.equal((await db.get('SELECT foreign_keys FROM pragma_foreign_keys')).foreign_keys, 1);
  // 表格函式不能拿來寫設定。
  for (const name of ['foreign_keys', 'defer_foreign_keys', 'ignore_check_constraints', 'writable_schema', 'query_only']) {
    // 樣板字串裡沒有值，只有上面這幾個寫死的名稱。
    await assert.rejects(db.get('SELECT * FROM pragma_' + name + "('1')"), DbError, name);
  }
  assert.equal((await db.get('SELECT foreign_keys FROM pragma_foreign_keys')).foreign_keys, 1);
  const orphan = db.run('INSERT INTO devices (id, participant_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', ['d1', 'p_none', 'h', NOW, NOW + 1]);
  await assert.rejects(orphan, (err) => err.kind === 'foreign_key');
  await db.close();
});

test('參數數量與 ? 的數量不同：拒絕，不讓沒給的 ? 變成 NULL', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (a, b)');
  await assert.rejects(db.run('INSERT INTO t (a, b) VALUES (?, ?)', [2]), /2 placeholder\(s\) but 1 param/);
  await assert.rejects(db.run('INSERT INTO t (a, b) VALUES (?, ?)'), isUsageError);
  await assert.rejects(db.run('INSERT INTO t (a, b) VALUES (?, ?)', [1, 2, 3]), isUsageError);
  await assert.rejects(db.get('SELECT a FROM t WHERE a = ? OR b IS ?', [1]), isUsageError);
  await assert.rejects(db.all('SELECT a FROM t', [1]), isUsageError);
  await assert.rejects(db.batch([{ sql: 'INSERT INTO t (a, b) VALUES (?, ?)', params: [1] }]), isUsageError);
  // 具名與編號參數不支援：數量沒辦法用同一套規則核對。
  await assert.rejects(db.get('SELECT a FROM t WHERE a = :a', [1]), /named parameters/);
  await assert.rejects(db.get('SELECT a FROM t WHERE a = ?1', [1]), /numbered parameters/);
  assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 0);
  // 字串、註解、加引號的名稱裡的 ? 不算，否則合法的 SQL 會被擋下來。
  await db.run('CREATE TABLE "odd?" ("col?" TEXT, [why?] TEXT, `q?` TEXT)');
  await db.run(`INSERT INTO "odd?" ("col?", [why?], \`q?\`) VALUES ('a?b', 'it''s ? :x', ?) -- ? 註解\n /* ? */`, ['v']);
  assert.deepEqual({ ...(await db.get('SELECT * FROM "odd?" WHERE "col?" = ?', ['a?b'])) }, { 'col?': 'a?b', 'why?': "it's ? :x", 'q?': 'v' });
  await db.close();
});

test('scanSql：第一個字、? 的數量、是不是空的', () => {
  assert.deepEqual(scanSql('  -- c\n /* c */ ; select ?, ? from t'), { keyword: 'SELECT', placeholders: 2, blank: false });
  assert.deepEqual(scanSql("SELECT '?', \"?\", [?], `?`, x$y FROM t -- ?"), { keyword: 'SELECT', placeholders: 0, blank: false });
  assert.deepEqual(scanSql(' ;; -- only\n/* comments */ '), { keyword: null, placeholders: 0, blank: true });
  assert.deepEqual(scanSql(''), { keyword: null, placeholders: 0, blank: true });
  assert.deepEqual(scanSql("'x' ?"), { keyword: null, placeholders: 1, blank: false });
  assert.equal(scanSql('pragma_table_list').keyword, 'PRAGMA', '底線之後不算在第一個字裡');
});

test('超出 ±(2^53 − 1) 的整數：拒絕寫入，否則之後讀那一列會丟錯', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (a INTEGER) STRICT');
  for (const value of [2n ** 60n, -(2n ** 60n), 2n ** 53n, 2 ** 53, 2 ** 60, -(2 ** 53)]) {
    await assert.rejects(db.run('INSERT INTO t (a) VALUES (?)', [value]), isUsageError, String(value));
  }
  await db.run('INSERT INTO t (a) VALUES (?)', [Number.MAX_SAFE_INTEGER]);
  await db.run('INSERT INTO t (a) VALUES (?)', [BigInt(Number.MIN_SAFE_INTEGER)]);
  assert.deepEqual((await db.all('SELECT a FROM t ORDER BY a')).map((r) => r.a), [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
  await db.close();
});

test('一個字串裡有多個敘述：拒絕，第一個敘述也不執行', async () => {
  const db = openDatabase();
  await db.run('CREATE TABLE t (a INTEGER)');
  await db.batch([1, 2, 3].map((n) => ({ sql: 'INSERT INTO t VALUES (?)', params: [n] })));
  const multi = /exactly one statement/;
  await assert.rejects(db.run('DELETE FROM t WHERE a = 1; DELETE FROM t'), multi);
  await assert.rejects(db.get('SELECT a FROM t; SELECT 2'), multi);
  await assert.rejects(db.all('SELECT a FROM t; DELETE FROM t'), multi);
  await assert.rejects(db.batch([{ sql: 'DELETE FROM t WHERE a = ?; DELETE FROM t', params: [1] }]), multi);
  assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 3);
  // 結尾的分號、空白與註解不算第二個敘述；觸發器本體裡的分號也不算。
  assert.equal((await db.run('DELETE FROM t WHERE a = 1; -- done\n /* really */ ;')).changes, 1);
  await db.run('CREATE TRIGGER trg AFTER DELETE ON t BEGIN INSERT INTO t VALUES (9); INSERT INTO t VALUES (10); END;');
  await db.close();
});

test('loadConfig：DATA_DIR 沒設是 null（由進入點決定預設位置），含控制字元就拒絕', () => {
  assert.equal(loadConfig({}).dataDir, null);
  assert.equal(loadConfig({ DATA_DIR: '' }).dataDir, null);
  assert.equal(loadConfig({ DATA_DIR: '/var/lib/aigile data' }).dataDir, '/var/lib/aigile data');
  assert.throws(() => loadConfig({ DATA_DIR: '/tmp/a\nb' }), ConfigError);
  assert.throws(() => loadConfig({ DATA_DIR: 'x'.repeat(1025) }), ConfigError);
});

test('createTestApp：每次都有一個已建好結構、互不相干的記憶體資料庫', async () => {
  const a = await createTestApp();
  const b = await createTestApp();
  await a.db.batch([human('p_a')]);
  assert.equal((await a.db.get('SELECT count(*) AS n FROM participants')).n, 1);
  assert.equal((await b.db.get('SELECT count(*) AS n FROM participants')).n, 0);
});

// ── schema.sql ──────────────────────────────────────────────────────────────

const TABLES = [
  'account_notices',
  'app_settings',
  'audit_log',
  'credentials',
  'devices',
  'invites',
  'join_requests',
  'login_fails',
  'pair_codes',
  'participants',
  'project_events',
  'projects',
  'rescue_links',
  'schema_migrations',
  'totp',
  'totp_backup_codes',
];

test('schema.sql：計畫列的 13 張表加上後來新增的（通知、第二因子）都在，而且全部是 STRICT', async () => {
  const db = await createTestDb();
  const rows = await db.all("SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name");
  assert.deepEqual(rows.map((r) => r.name), TABLES);
  assert.deepEqual(rows.filter((r) => r.strict !== 1).map((r) => r.name), [], '這些表不是 STRICT');
  await db.close();
});

test('schema.sql：STRICT 讓 INTEGER 欄位不收字串（沒有 STRICT 時 SQLite 會原樣存進去）', async () => {
  const db = await createTestDb();
  // 對照組：一般的表收得下。
  await db.run('CREATE TABLE loose (n INTEGER)');
  await db.run('INSERT INTO loose VALUES (?)', ['abc']);
  assert.equal((await db.get('SELECT typeof(n) AS t FROM loose')).t, 'text');
  await assert.rejects(
    db.run('INSERT INTO participants (id, kind, name, code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['p_x', 'human', 'X', 'cx', 'abc', NOW]),
    /cannot store TEXT value in INTEGER column/,
  );
  await db.close();
});

test('schema.sql：AI 一定有所屬人類，人類一定沒有；管理員只能是人類，而且同時只有一位', async () => {
  const db = await createTestDb();
  const insert = 'INSERT INTO participants (id, kind, name, code, owner_id, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
  const isCheck = (err) => err.kind === 'check';
  await db.run(insert, ['p_h1', 'human', 'H1', 'c1', null, 1, NOW, NOW]);
  await db.run(insert, ['p_h2', 'human', 'H2', 'c2', null, 0, NOW, NOW]);
  await db.run(insert, ['p_ai', 'ai', 'AI', 'c3', 'p_h1', 0, NOW, NOW]);
  await assert.rejects(db.run(insert, ['p_x', 'ai', 'X', 'cx', null, 0, NOW, NOW]), isCheck, '沒有所屬人類的 AI');
  await assert.rejects(db.run(insert, ['p_x', 'human', 'X', 'cx', 'p_h1', 0, NOW, NOW]), isCheck, '有所屬人類的人類');
  await assert.rejects(db.run(insert, ['p_x', 'ai', 'X', 'cx', 'p_h1', 1, NOW, NOW]), isCheck, 'AI 當管理員');
  await assert.rejects(db.run('UPDATE participants SET is_admin = 1 WHERE id = ?', ['p_h2']), (err) => err.kind === 'unique', '第二位管理員');
  // 轉交管理員：在一個 batch 內先放下再接手。
  await db.batch([
    { sql: 'UPDATE participants SET is_admin = 0 WHERE id = ?', params: ['p_h1'] },
    { sql: 'UPDATE participants SET is_admin = 1 WHERE id = ?', params: ['p_h2'] },
  ]);
  assert.deepEqual((await db.all('SELECT id FROM participants WHERE is_admin = 1')).map((r) => r.id), ['p_h2']);
  await db.close();
});

test('schema.sql：帳號格式、狀態值、布林值由資料庫再檢查一次', async () => {
  const db = await createTestDb();
  await db.batch([human('p_a'), human('p_b')]);
  const isCheck = (err) => err.kind === 'check';
  const cred = 'INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?, ?, ?, ?)';
  await db.run(cred, ['p_a', 'alice.w_1-x', 'scrypt$x', NOW]);
  for (const bad of ['abc', 'Alice', 'has space', 'semi;colon', 'a'.repeat(31), '中文帳號名稱']) {
    await assert.rejects(db.run(cred, ['p_b', bad, 'scrypt$x', NOW]), isCheck, bad);
  }
  await assert.rejects(db.run('UPDATE participants SET status = ? WHERE id = ?', ['banned', 'p_a']), isCheck);
  await assert.rejects(db.run('UPDATE participants SET is_admin = ? WHERE id = ?', [2, 'p_a']), isCheck);
  await assert.rejects(
    db.run('INSERT INTO audit_log (at, event, result) VALUES (?, ?, ?)', [NOW, 'login.ok', 'maybe']),
    isCheck,
  );
  await assert.rejects(
    db.run('INSERT INTO invites (id, token_hash, name, projects, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['i1', 'h', 'N', 'not json', 'p_a', NOW, NOW + 1]),
    isCheck,
  );
  await db.close();
});
