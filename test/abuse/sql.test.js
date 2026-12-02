// 濫用情境測試：資料庫。一條對應 plan/day-03-database.md「濫用情境測試」的一項。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDb } from '../helpers.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = 1_800_000_000_000;
const INSERT_PARTICIPANT = 'INSERT INTO participants (id, kind, name, code, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)';

test("把 '; DROP TABLE participants; -- 當作參數值：原樣存入，資料表還在", async () => {
  const db = await createTestDb();
  const payloads = [
    "'; DROP TABLE participants; --",
    "x' OR '1'='1",
    '"; DELETE FROM participants; --',
    "Robert'); DROP TABLE participants;--",
    '\\',
    '%_?',
  ];
  for (const [i, payload] of payloads.entries()) {
    await db.run(INSERT_PARTICIPANT, [`p_${i}`, 'human', payload, `code-${i}`, null, NOW, NOW]);
  }
  for (const [i, payload] of payloads.entries()) {
    // 讀回來一字不差；用它當查詢條件也只會找到那一列，不會變成「恆真」。
    assert.equal((await db.get('SELECT name FROM participants WHERE id = ?', [`p_${i}`])).name, payload);
    assert.deepEqual((await db.all('SELECT id FROM participants WHERE name = ?', [payload])).map((r) => r.id), [`p_${i}`]);
  }
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, payloads.length);
  await db.close();
});

test('含 NUL 字元的字串：轉接層拒絕，不寫進資料庫', async () => {
  // node:sqlite 會把整串（含 NUL 之後的部分）存進去，讀回來卻只到 NUL 為止。
  // 「alice\0x」與「alice」在資料庫裡是兩個不同的值，在程式與畫面上卻長得一樣。
  const db = await createTestDb();
  const isUsage = (err) => err.kind === 'usage' && /NUL/.test(err.message);
  await assert.rejects(db.run(INSERT_PARTICIPANT, ['p_a', 'human', 'alice\u0000x', 'ca', null, NOW, NOW]), isUsage);
  await assert.rejects(db.get('SELECT id FROM participants WHERE name = ?', ['alice\u0000']), isUsage);
  await assert.rejects(db.batch([{ sql: INSERT_PARTICIPANT, params: ['p_a', 'human', '\u0000', 'ca', null, NOW, NOW] }]), isUsage);
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 0);
  await db.close();
});

test('SQL 字串後面接第二個敘述：整個呼叫被拒絕，兩個敘述都不執行', async () => {
  // node:sqlite 的 prepare 只取第一個敘述，後面的安靜地丟掉。轉接層更進一步，整個拒絕：
  // 就算有人不小心把輸入拼進 SQL，也沒辦法靠分號追加 DROP TABLE。參數化仍然是唯一的防線。
  const db = await createTestDb();
  await db.run(INSERT_PARTICIPANT, ['p_a', 'human', 'A', 'ca', null, NOW, NOW]);
  await assert.rejects(
    db.run('UPDATE participants SET role = ? WHERE id = ?; DROP TABLE participants', ['x', 'p_a']),
    (err) => err.kind === 'usage' && /exactly one statement/.test(err.message),
  );
  assert.equal((await db.get('SELECT role FROM participants WHERE id = ?', ['p_a'])).role, '');
  await db.close();
});

test('batch 的第二個敘述失敗：第一個敘述的寫入不存在', async () => {
  const db = await createTestDb();
  await db.run(INSERT_PARTICIPANT, ['p_before', 'human', 'Before', 'c0', null, NOW, NOW]);
  await assert.rejects(
    db.batch([
      { sql: INSERT_PARTICIPANT, params: ['p_1', 'human', 'First', 'c1', null, NOW, NOW] },
      { sql: 'UPDATE participants SET role = ? WHERE id = ?', params: ['changed', 'p_before'] },
      { sql: INSERT_PARTICIPANT, params: ['p_2', 'robot', 'Second', 'c2', null, NOW, NOW] }, // 違反 CHECK
      { sql: INSERT_PARTICIPANT, params: ['p_3', 'human', 'Third', 'c3', null, NOW, NOW] },
    ]),
    (err) => err.kind === 'check',
  );
  const rows = await db.all('SELECT id, role FROM participants ORDER BY id');
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ id: 'p_before', role: '' }]);
  // 還原之後資料庫照常可用。
  await db.run(INSERT_PARTICIPANT, ['p_1', 'human', 'First', 'c1', null, NOW, NOW]);
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 2);
  await db.close();
});

test("違反 CHECK 的寫入（kind = 'robot'）：被資料庫拒絕", async () => {
  const db = await createTestDb();
  // 對照組：同樣的敘述，kind 合法時寫得進去。
  await db.run(INSERT_PARTICIPANT, ['p_ok', 'human', 'Ok', 'c0', null, NOW, NOW]);
  await assert.rejects(db.run(INSERT_PARTICIPANT, ['p_bad', 'robot', 'Bad', 'c1', null, NOW, NOW]), (err) => err.kind === 'check');
  await assert.rejects(db.run('UPDATE participants SET kind = ? WHERE id = ?', ['robot', 'p_ok']), (err) => err.kind === 'check');
  assert.deepEqual((await db.all('SELECT id, kind FROM participants')).map((r) => ({ ...r })), [{ id: 'p_ok', kind: 'human' }]);
  await db.close();
});

test('違反外鍵的寫入（AI 的 owner_id 指向不存在的成員）：被拒絕', async () => {
  const db = await createTestDb();
  await db.run(INSERT_PARTICIPANT, ['p_owner', 'human', 'Owner', 'c0', null, NOW, NOW]);
  // 對照組：所屬人類存在時寫得進去。
  await db.run(INSERT_PARTICIPANT, ['p_ai', 'ai', 'Helper', 'c1', 'p_owner', NOW, NOW]);
  const isForeignKey = (err) => err.kind === 'foreign_key';
  await assert.rejects(db.run(INSERT_PARTICIPANT, ['p_ai2', 'ai', 'Orphan', 'c2', 'p_nobody', NOW, NOW]), isForeignKey);
  await assert.rejects(db.run('UPDATE participants SET owner_id = ? WHERE id = ?', ['p_nobody', 'p_ai']), isForeignKey);
  // 還有 AI 掛在名下的人類不能被刪掉。
  await assert.rejects(db.run('DELETE FROM participants WHERE id = ?', ['p_owner']), isForeignKey);
  assert.equal((await db.get('SELECT count(*) AS n FROM participants')).n, 2);
  await db.close();
});

// ── 程式碼掃描：沒有任何一處把變數拼進 SQL ──────────────────────────────────

// 看起來像 SQL 的樣板字串。用「兩個關鍵字的組合」判斷，避免把含有 update、select 的英文訊息當成 SQL。
const SQL_SHAPE =
  /\b(?:select\b[\s\S]*\bfrom|insert\s+(?:or\s+\w+\s+)?into|update\b[\s\S]*\bset|delete\s+from|(?:create|alter|drop)\s+(?:table|index|unique\s+index|trigger|view)|pragma\s+\w+)\b/i;
const TEMPLATE_LITERAL = /`(?:[^`\\]|\\[\s\S])*`/g;

/** 回傳原始碼中「樣板字串、長得像 SQL、而且含有 ${」的片段。 */
export function findInterpolatedSql(source) {
  return (source.match(TEMPLATE_LITERAL) ?? []).filter((literal) => literal.includes('${') && SQL_SHAPE.test(literal));
}

function sourceFiles() {
  const files = readdirSync(ROOT)
    .filter((name) => /\.m?js$/.test(name))
    .map((name) => join(ROOT, name));
  for (const dir of ['src', 'scripts']) {
    for (const entry of readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.m?js$/.test(entry.name)) files.push(join(entry.parentPath, entry.name));
    }
  }
  return files;
}

test('掃描器的對照組：抓得到拼接的 SQL，不會誤判一般的樣板字串', () => {
  const caught = [
    'db.get(`SELECT * FROM participants WHERE name = \'${name}\'`)',
    'db.run(`UPDATE participants SET role = ${role} WHERE id = ?`, [id])',
    'db.run(`insert into t values (${v})`)',
    'db.run(`DELETE FROM ${table} WHERE id = ?`, [id])',
    'db.all(`SELECT id\n  FROM participants\n  WHERE id IN (${ids.join(",")})`)',
    'handle.exec(`PRAGMA user_version = ${n}`)',
    'handle.exec(`DROP TABLE ${name}`)',
  ];
  for (const source of caught) assert.equal(findInterpolatedSql(source).length, 1, source);
  const ignored = [
    'db.get(`SELECT * FROM participants WHERE name = ?`, [name])', // 樣板字串但沒有內插
    "db.get('SELECT * FROM participants WHERE name = ?', [name])",
    'throw new Error(`${name} must be between ${min} and ${max}`)',
    'console.log(`[db] applied migration ${name}`)',
    'console.error(`cannot update ${file}: select another one`)',
  ];
  for (const source of ignored) assert.deepEqual(findInterpolatedSql(source), [], source);
});

test('程式碼中沒有任何一處用 ${ 把變數拼進 SQL', () => {
  const files = sourceFiles();
  // 對照組：確定真的掃到了會下 SQL 的檔案，不是掃了一個空清單。
  const names = files.map((file) => relative(ROOT, file));
  for (const expected of ['node-db.js', join('src', 'migrations.js'), join('src', 'db.js')]) {
    assert.ok(names.includes(expected), `沒有掃到 ${expected}`);
  }
  const offenders = [];
  for (const file of files) {
    for (const literal of findInterpolatedSql(readFileSync(file, 'utf8'))) {
      offenders.push(`${relative(ROOT, file)}: ${literal.slice(0, 120)}`);
    }
  }
  assert.deepEqual(offenders, []);
});
