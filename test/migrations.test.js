// 升級機制（src/migrations.js）。前半不開埠，後半真的啟動伺服器，對應計畫的三條驗收標準。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DB_FILE, openDatabase, readMigrationFiles, runScript } from '../node-db.js';
import { MigrationError, checkMigrationFiles, migrate } from '../src/migrations.js';
import { MIGRATIONS_DIR, SCHEMA_FILE, makeTempDir, startServer } from './helpers.js';

const SCHEMA = readFileSync(SCHEMA_FILE, 'utf8');
const NOW = 1_800_000_000_000;

/** 對同一個資料庫重複呼叫 migrate()，每次可以換一組升級檔。 */
function harness(db = openDatabase()) {
  const run = (files, schemaSql = SCHEMA) =>
    migrate({ db, runScript: (sql, statements) => runScript(db, sql, statements), schemaSql, files, now: () => NOW });
  const applied = async () => (await db.all('SELECT name FROM schema_migrations ORDER BY name')).map((r) => r.name);
  const tableExists = async (name) => (await db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", [name])) !== null;
  return { db, run, applied, tableExists };
}

const ADD_NOTE = { name: '001_add_note.sql', sql: "ALTER TABLE projects ADD COLUMN note TEXT NOT NULL DEFAULT '';" };
const ADD_MARKS = { name: '002_marks.sql', sql: 'CREATE TABLE marks (n INTEGER NOT NULL) STRICT;\nINSERT INTO marks VALUES (1);' };

test('全新的資料庫：執行 schema.sql，升級檔只標為已套用、不執行', async () => {
  const h = harness();
  const result = await h.run([ADD_MARKS, ADD_NOTE]);
  assert.deepEqual(result, { fresh: true, applied: [], version: 2 });
  assert.deepEqual(await h.applied(), ['001_add_note.sql', '002_marks.sql']);
  assert.ok(await h.tableExists('participants'));
  assert.equal(await h.tableExists('marks'), false, '升級檔被執行了；全新的資料庫應該只執行 schema.sql');
  assert.equal((await h.db.get('SELECT applied_at FROM schema_migrations LIMIT 1')).applied_at, NOW);
  await h.db.close();
});

// 升級檔出現之前的 schema.sql，原樣留著。舊的站就是從這個結構一路套用 migrations/ 升上來的。
const BASELINE_SCHEMA = readFileSync(new URL('./fixtures/schema-baseline.sql', import.meta.url), 'utf8');

/**
 * 資料庫的結構：每個物件的 SQL，去掉註解、把連續的空白併成一個、拿掉逗號與括號旁邊的空白。註解與排版不同不算結構不同。
 * 逗號與括號旁邊的空白要拿掉，是因為 ALTER TABLE ADD COLUMN 之後 SQLite 存的文字是「原文＋換行＋, 新欄位)」，
 * 和手寫在 schema.sql 裡的排版不會一樣。
 */
async function structure(db) {
  const rows = await db.all("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name");
  return rows.map((r) => ({ type: r.type, name: r.name, table: r.tbl_name, sql: (r.sql ?? '').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').replace(/ ?([,()]) ?/g, '$1').trim() }));
}

test('舊的結構套用全部升級檔之後，和全新的站執行 schema.sql 得到的結構相同', async () => {
  const files = readMigrationFiles(MIGRATIONS_DIR);
  assert.ok(files.length >= 1, '沒有讀到任何升級檔');

  const upgraded = harness();
  await upgraded.run([], BASELINE_SCHEMA);
  // 對照組：升級之前兩邊真的不一樣，否則「相同」可能只是因為升級檔什麼都沒做。
  const fresh = harness();
  await fresh.run(files);
  assert.notDeepEqual(await structure(upgraded.db), await structure(fresh.db));

  const result = await upgraded.run(files, BASELINE_SCHEMA);
  assert.deepEqual(result.applied, files.map((f) => f.name));
  assert.deepEqual(await structure(upgraded.db), await structure(fresh.db));
  assert.deepEqual(await upgraded.applied(), await fresh.applied());
  await upgraded.db.close();
  await fresh.db.close();
});

test('全新的資料庫、沒有任何升級檔：版本是 0', async () => {
  const h = harness();
  assert.deepEqual(await h.run([]), { fresh: true, applied: [], version: 0 });
  assert.deepEqual(await h.applied(), []);
  await h.db.close();
});

test('既有的資料庫：依編號套用還沒套用的，再跑一次不會重複套用', async () => {
  const h = harness();
  await h.run([]);
  // 清單故意倒著給：順序由編號決定，不是由傳入的順序決定。
  assert.deepEqual(await h.run([ADD_MARKS, ADD_NOTE]), { fresh: false, applied: ['001_add_note.sql', '002_marks.sql'], version: 2 });
  assert.equal((await h.db.get('SELECT count(*) AS n FROM marks')).n, 1);
  assert.deepEqual(await h.run([ADD_NOTE, ADD_MARKS]), { fresh: false, applied: [], version: 2 });
  assert.equal((await h.db.get('SELECT count(*) AS n FROM marks')).n, 1, '002 被套用了兩次');
  // 之後再多一個檔，只套用新的那個。
  const third = { name: '003_more.sql', sql: 'INSERT INTO marks VALUES (2);' };
  assert.deepEqual(await h.run([ADD_NOTE, ADD_MARKS, third]), { fresh: false, applied: ['003_more.sql'], version: 3 });
  assert.equal((await h.db.get('SELECT count(*) AS n FROM marks')).n, 2);
  await h.db.close();
});

test('升級檔失敗：那個檔案整個還原（包括它前面已經成功的敘述），先前的檔案保持已套用', async () => {
  const h = harness();
  await h.run([]);
  await h.db.run('INSERT INTO app_settings (key, value) VALUES (?, ?)', ['keep', 'me']);
  const broken = {
    name: '002_broken.sql',
    sql: "CREATE TABLE half_done (n INTEGER);\nINSERT INTO half_done VALUES (1);\nUPDATE app_settings SET value = 'changed';\nINSERT INTO no_such_table VALUES (1);",
  };
  const after = { name: '003_after.sql', sql: 'CREATE TABLE never (n INTEGER);' };
  await assert.rejects(h.run([ADD_NOTE, broken, after]), (err) => {
    assert.ok(err instanceof MigrationError);
    assert.match(err.message, /migration 002_broken\.sql failed and was rolled back: .*no_such_table/);
    return true;
  });
  assert.deepEqual(await h.applied(), ['001_add_note.sql'], '001 在自己的交易裡已經提交');
  assert.equal(await h.tableExists('half_done'), false, '失敗的檔案前半段沒有還原');
  assert.equal(await h.tableExists('never'), false, '失敗之後不該繼續執行後面的檔案');
  assert.equal((await h.db.get('SELECT value FROM app_settings WHERE key = ?', ['keep'])).value, 'me');
  // 修好之後（實際上是換一個新的檔）可以從中斷的地方繼續。
  assert.deepEqual((await h.run([ADD_NOTE, ADD_MARKS, after])).applied, ['002_marks.sql', '003_after.sql']);
  await h.db.close();
});

test('資料庫比程式新（套用過這版程式沒有的升級檔）：拒絕，而且什麼都不改', async () => {
  const h = harness();
  await h.run([ADD_NOTE, ADD_MARKS]);
  await assert.rejects(h.run([ADD_NOTE]), (err) => {
    assert.ok(err instanceof MigrationError);
    assert.match(err.message, /database is newer than this program.*002_marks\.sql/);
    return true;
  });
  // 就算同時有還沒套用的檔，也不套用。
  await assert.rejects(h.run([ADD_NOTE, { name: '003_x.sql', sql: 'CREATE TABLE x (n INTEGER);' }]), MigrationError);
  assert.equal(await h.tableExists('x'), false);
  await h.db.close();
});

test('有資料表但沒有 schema_migrations：不當成全新的資料庫，直接拒絕', async () => {
  const h = harness();
  await h.db.run('CREATE TABLE someone_elses (n INTEGER)');
  await assert.rejects(h.run([]), /has tables but no schema_migrations/);
  assert.equal(await h.tableExists('participants'), false);
  await h.db.close();
});

test('schema.sql 本身有錯：整個還原，資料庫仍然是空的', async () => {
  const h = harness();
  await assert.rejects(h.run([], 'CREATE TABLE a (n INTEGER);\nCREATE TABLE b (oops'), /cannot create the schema/);
  assert.equal(await h.tableExists('a'), false);
  await h.db.close();
});

test('升級檔自己寫了 BEGIN、COMMIT 或 ROLLBACK：在執行那個敘述之前中止，整個檔案還原', async () => {
  const h = harness();
  await h.run([]);
  const scripts = [
    'CREATE TABLE c (n INTEGER);\nCOMMIT;',
    // 審查時重現過的情境：先提交再重開交易，事後看起來「還在交易裡」，前半卻已經留在資料庫。
    'CREATE TABLE c (n INTEGER); COMMIT; BEGIN; CREATE TABLE d (n INTEGER); SELECT nosuch;',
    'CREATE TABLE c (n INTEGER); /* 註解 */ commit; begin; CREATE TABLE d (n INTEGER);',
    'CREATE TABLE c (n INTEGER);\nEND;\nBEGIN;',
    'CREATE TABLE c (n INTEGER); ROLLBACK;',
    'CREATE TABLE c (n INTEGER); SAVEPOINT s;',
    'BEGIN; CREATE TABLE c (n INTEGER);',
  ];
  for (const sql of scripts) {
    await assert.rejects(h.run([{ name: '001_commits.sql', sql }]), /must not contain BEGIN, COMMIT or ROLLBACK/, sql);
    assert.equal(await h.tableExists('c'), false, `資料表 c 留在資料庫裡：${sql}`);
    assert.equal(await h.tableExists('d'), false);
    assert.deepEqual(await h.applied(), []);
  }
  // 中止之後連線沒有卡在交易裡：正常的升級檔照樣套用。
  assert.deepEqual((await h.run([ADD_MARKS.name === '002_marks.sql' ? { ...ADD_MARKS, name: '001_marks.sql' } : ADD_MARKS])).applied, ['001_marks.sql']);
  await h.db.close();
});

test('升級檔裡的觸發器（本體有 BEGIN…END 與分號）、字串裡的分號、結尾的註解：照常執行', async () => {
  const h = harness();
  await h.run([]);
  const sql = [
    '-- 開頭的註解',
    'CREATE TABLE marks (n INTEGER NOT NULL, note TEXT NOT NULL) STRICT;',
    'CREATE TRIGGER marks_copy AFTER INSERT ON marks WHEN new.n < 100 BEGIN',
    "  INSERT INTO marks VALUES (new.n + 100, 'copy; COMMIT;');",
    '  UPDATE marks SET note = note WHERE n = CASE WHEN new.n > 0 THEN new.n ELSE 0 END;',
    'END;',
    "INSERT INTO marks VALUES (1, 'a;b -- 不是註解');",
    '/* 結尾的註解 */ ;',
  ].join('\n');
  assert.deepEqual((await h.run([{ name: '001_trigger.sql', sql }])).applied, ['001_trigger.sql']);
  assert.deepEqual(
    (await h.db.all('SELECT n, note FROM marks ORDER BY n')).map((r) => ({ ...r })),
    [{ n: 1, note: 'a;b -- 不是註解' }, { n: 101, note: 'copy; COMMIT;' }],
  );
  await h.db.close();
});

test('升級後留下違反外鍵的資料：整個還原', async () => {
  const h = harness();
  await h.run([]);
  // 對照組：外鍵檢查開著的時候，這一列本來就寫不進去；升級檔把檢查延後才寫得進去。
  const orphan = "INSERT INTO devices (id, participant_id, token_hash, created_at, expires_at) VALUES ('d1', 'p_nobody', 'h', 1, 2);";
  await assert.rejects(h.db.run(orphan.replace(';', '')), (err) => err.kind === 'foreign_key');
  await assert.rejects(h.run([{ name: '001_orphan.sql', sql: `PRAGMA defer_foreign_keys = ON;\n${orphan}` }]), /violating foreign keys.*devices/);
  assert.equal((await h.db.get('SELECT count(*) AS n FROM devices')).n, 0);
  assert.deepEqual(await h.applied(), []);
  await h.db.close();
});

test('檔名規則：三位數編號、小寫說明；編號重複或內容是空的都拒絕', () => {
  const ok = (name) => ({ name, sql: 'SELECT 1;' });
  assert.deepEqual(
    checkMigrationFiles([ok('010_b.sql'), ok('002_add_user_nickname.sql'), ok('001_a1.sql')]).map((f) => f.name),
    ['001_a1.sql', '002_add_user_nickname.sql', '010_b.sql'],
  );
  for (const bad of ['1_a.sql', '0001_a.sql', '001-a.sql', '001_A.sql', '001_.sql', '001_a.SQL', '001_a b.sql', 'a_001.sql', '001_a.sql.bak', '../001_a.sql']) {
    assert.throws(() => checkMigrationFiles([ok(bad)]), /file name is not valid/, bad);
  }
  assert.throws(() => checkMigrationFiles([ok('001_a.sql'), ok('001_b.sql')]), /share number 001/);
  assert.throws(() => checkMigrationFiles([{ name: '001_a.sql', sql: '  \n' }]), /is empty/);
});

test('正式的 migrations/ 資料夾：檔名都合規則，而且全新的資料庫建得起來', async () => {
  const files = readMigrationFiles(MIGRATIONS_DIR);
  assert.doesNotThrow(() => checkMigrationFiles(files));
  const h = harness();
  const result = await h.run(files);
  assert.equal(result.fresh, true);
  assert.deepEqual(await h.applied(), files.map((f) => f.name).sort());
  await h.db.close();
});

test('readMigrationFiles：只讀 *.sql，資料夾不存在當成沒有升級檔', () => {
  const dir = makeTempDir();
  try {
    writeFileSync(join(dir, '002_b.sql'), 'SELECT 2;');
    writeFileSync(join(dir, '001_a.sql'), 'SELECT 1;');
    writeFileSync(join(dir, 'README.md'), '# not a migration');
    assert.deepEqual(readMigrationFiles(dir), [
      { name: '001_a.sql', sql: 'SELECT 1;' },
      { name: '002_b.sql', sql: 'SELECT 2;' },
    ]);
    assert.deepEqual(readMigrationFiles(join(dir, 'missing')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 真的啟動伺服器 ──────────────────────────────────────────────────────────

/** 一組暫存的 DATA_DIR 與升級檔資料夾。 */
function workspace() {
  const dataDir = makeTempDir('aigile-data-');
  const migrationsDir = makeTempDir('aigile-migrations-');
  return {
    dataDir,
    env: { DATA_DIR: dataDir, TEST_MIGRATIONS_DIR: migrationsDir },
    addMigration: (name, sql) => writeFileSync(join(migrationsDir, name), sql),
    /** 伺服器停下來之後，直接開資料庫檔查看內容。 */
    async inspect(fn) {
      const h = harness(openDatabase(join(dataDir, DB_FILE)));
      try {
        return await fn(h);
      } finally {
        await h.db.close();
      }
    },
    cleanup() {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(migrationsDir, { recursive: true, force: true });
    },
  };
}

/** 啟動、確認有在回應、再用 SIGTERM 正常關閉。回傳啟動時印出的內容。 */
async function runOnce(env) {
  const server = await startServer(env);
  try {
    assert.equal((await fetch(`${server.origin}/api/health`)).status, 200);
  } finally {
    await server.stop('SIGTERM');
  }
  return server.stdout();
}

/** 預期伺服器拒絕啟動，回傳帶有 exitCode、stderr 的錯誤。 */
async function expectRefusal(env) {
  let refusal = null;
  try {
    const server = await startServer(env);
    await server.stop();
  } catch (err) {
    refusal = err;
  }
  assert.ok(refusal, '伺服器應該拒絕啟動，但它開起來了');
  assert.equal(refusal.exitCode, 1);
  assert.doesNotMatch(refusal.stderr, /^\s+at /m, '印出了堆疊，應該只印一行原因');
  return refusal;
}

test('既有的 DATA_DIR 權限太寬：拒絕啟動並說明怎麼修，不改它的權限', { skip: process.platform === 'win32' ? 'Windows 沒有 POSIX 檔案權限' : false }, async () => {
  const ws = workspace();
  try {
    chmodSync(ws.dataDir, 0o755);
    const refusal = await expectRefusal(ws.env);
    assert.match(refusal.stderr, /^\[db\] cannot open the database in .*accessible by other users \(mode 0755\).*chmod 700/m);
    assert.equal(statSync(ws.dataDir).mode & 0o777, 0o755);
    assert.equal(existsSync(join(ws.dataDir, DB_FILE)), false);
  } finally {
    ws.cleanup();
  }
});

test('驗收：空的 DATA_DIR 啟動後有 switch.db，且 schema_migrations 有紀錄', async () => {
  const ws = workspace();
  try {
    ws.addMigration('001_already_in_schema.sql', 'CREATE TABLE should_not_run (n INTEGER);');
    assert.equal(existsSync(join(ws.dataDir, DB_FILE)), false);
    const stdout = await runOnce(ws.env);
    assert.match(stdout, /^\[db\] created a new database in /m);
    assert.ok(existsSync(join(ws.dataDir, DB_FILE)));
    await ws.inspect(async (h) => {
      assert.deepEqual(await h.applied(), ['001_already_in_schema.sql']);
      assert.ok(await h.tableExists('participants'));
      assert.equal(await h.tableExists('should_not_run'), false);
    });
  } finally {
    ws.cleanup();
  }
});

test('驗收：加一個升級檔，重啟後被套用一次；再重啟不會重複套用', async () => {
  const ws = workspace();
  try {
    await runOnce(ws.env); // 第一次啟動：建立資料庫
    ws.addMigration('001_test.sql', 'CREATE TABLE test_marks (n INTEGER NOT NULL) STRICT;\nINSERT INTO test_marks VALUES (1);');

    assert.match(await runOnce(ws.env), /^\[db\] applied migration 001_test\.sql$/m);
    await ws.inspect(async (h) => {
      assert.deepEqual(await h.applied(), ['001_test.sql']);
      assert.equal((await h.db.get('SELECT count(*) AS n FROM test_marks')).n, 1);
    });

    const third = await runOnce(ws.env);
    assert.doesNotMatch(third, /\[db\]/, '第三次啟動不該再動資料庫');
    await ws.inspect(async (h) => {
      assert.equal((await h.db.get('SELECT count(*) AS n FROM test_marks')).n, 1);
    });
  } finally {
    ws.cleanup();
  }
});

test('驗收：會失敗的升級檔：程序以代碼 1 結束，資料庫內容與升級前相同', async () => {
  const ws = workspace();
  try {
    await runOnce(ws.env);
    await ws.inspect((h) => h.db.run('INSERT INTO app_settings (key, value) VALUES (?, ?)', ['group_name', 'before']));
    const dump = () => ws.inspect((h) => h.db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'));
    const schemaBefore = await dump();

    ws.addMigration('001_broken.sql', "CREATE TABLE half_done (n INTEGER);\nUPDATE app_settings SET value = 'after';\nSELECT * FROM no_such_table;");
    const refusal = await expectRefusal(ws.env);
    assert.match(refusal.stderr, /^\[db\] migration 001_broken\.sql failed and was rolled back: .*no_such_table/m);
    assert.doesNotMatch(refusal.stdout, /listening on/);

    assert.deepEqual(await dump(), schemaBefore);
    await ws.inspect(async (h) => {
      assert.deepEqual(await h.applied(), []);
      assert.equal((await h.db.get('SELECT value FROM app_settings WHERE key = ?', ['group_name'])).value, 'before');
    });
  } finally {
    ws.cleanup();
  }
});

test('資料庫比程式新：程序以代碼 1 結束並說明原因', async () => {
  const ws = workspace();
  try {
    await runOnce(ws.env);
    await ws.inspect((h) => h.db.run('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)', ['007_from_the_future.sql', NOW]));
    const refusal = await expectRefusal(ws.env);
    assert.match(refusal.stderr, /^\[db\] the database is newer than this program.*007_from_the_future\.sql/m);
  } finally {
    ws.cleanup();
  }
});

test('DATA_DIR 裡的 switch.db 不是資料庫：程序以代碼 1 結束，不覆蓋那個檔案', async () => {
  const ws = workspace();
  try {
    const file = join(ws.dataDir, DB_FILE);
    writeFileSync(file, 'this is not a sqlite database, just some text that is long enough to not look like one\n'.repeat(50));
    const before = readFileSync(file, 'utf8');
    const refusal = await expectRefusal(ws.env);
    assert.match(refusal.stderr, /^\[db\] cannot open the database in /m);
    assert.equal(readFileSync(file, 'utf8'), before);
  } finally {
    ws.cleanup();
  }
});

test('正常關閉（SIGTERM）：結束代碼 0，WAL 已經寫回主檔', async () => {
  const ws = workspace();
  try {
    const server = await startServer(ws.env);
    await server.stop('SIGTERM');
    assert.equal(server.child.exitCode, 0);
    assert.equal(existsSync(join(ws.dataDir, `${DB_FILE}-wal`)), false, '-wal 檔還在，表示資料庫沒有被正常關閉');
  } finally {
    ws.cleanup();
  }
});
