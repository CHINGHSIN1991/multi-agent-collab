// 資料庫升級。規則寫在 migrations/README.md。
//
// 這個檔案不讀檔、不碰 node: 模組：schema.sql 的內容與升級檔清單由進入點讀好傳進來，
// 「在一個交易內執行一整份腳本」的能力也由外部傳入（Node 版是 node-db.js 的 runScript）。

/** 三位數編號、底線、小寫英數與底線的說明。例：001_add_nickname.sql */
export const MIGRATION_NAME = /^(\d{3})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;

export class MigrationError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

/** 檢查升級檔清單，回傳依編號排序的 [{ name, sql }]。檔名不合規則、編號重複、內容是空的都算錯。 */
export function checkMigrationFiles(files) {
  const byNumber = new Map();
  for (const file of files) {
    const match = MIGRATION_NAME.exec(file.name);
    if (!match) {
      throw new MigrationError(`migration file name is not valid: ${file.name} (expected NNN_description.sql, e.g. 001_add_nickname.sql)`);
    }
    if (byNumber.has(match[1])) {
      throw new MigrationError(`two migration files share number ${match[1]}: ${byNumber.get(match[1]).name} and ${file.name}`);
    }
    if (typeof file.sql !== 'string' || file.sql.trim() === '') {
      throw new MigrationError(`migration file is empty: ${file.name}`);
    }
    byNumber.set(match[1], file);
  }
  return [...byNumber.keys()].sort().map((number) => byNumber.get(number));
}

const numberOf = (name) => Number(MIGRATION_NAME.exec(name)?.[1] ?? 0);
const MARK_SQL = 'INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)';

/**
 * 把資料庫升級到這版程式的結構。
 *
 * - 全新的資料庫（沒有任何資料表）：執行 schema.sql，把現有升級檔全部標為已套用
 *   （schema.sql 已經是包含它們的最新結構）。
 * - 既有的資料庫：依編號套用還沒套過的，每個檔一個交易，連同「標為已套用」一起提交。
 * - 資料庫套過這版程式沒有的升級檔（資料庫比程式新），或任何一步失敗：丟 MigrationError，
 *   由進入點印出原因並結束程序。不帶著對不上的結構啟動。
 *
 * @param {object} options
 * @param {object} options.db          資料庫轉接層
 * @param {(sql: string, statements: object[]) => Promise<void>} options.runScript
 *        在一個交易內執行整份腳本與後面的敘述，失敗就全部還原
 * @param {string} options.schemaSql   schema.sql 的內容
 * @param {{ name: string, sql: string }[]} [options.files] 升級檔
 * @param {() => number} [options.now]
 * @returns {Promise<{ fresh: boolean, applied: string[], version: number }>}
 */
export async function migrate({ db, runScript, schemaSql, files = [], now = Date.now }) {
  const sorted = checkMigrationFiles(files);
  const tables = await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'");

  if (tables.length === 0) {
    const at = now();
    try {
      await runScript(
        schemaSql,
        sorted.map((file) => ({ sql: MARK_SQL, params: [file.name, at] })),
      );
    } catch (err) {
      throw new MigrationError(`cannot create the schema: ${err.message}`, { cause: err });
    }
    return { fresh: true, applied: [], version: Math.max(0, ...sorted.map((file) => numberOf(file.name))) };
  }

  // 有資料表卻沒有升級紀錄：不是我們建的資料庫，或紀錄被刪了。不能當成全新的來處理。
  if (!tables.some((table) => table.name === 'schema_migrations')) {
    throw new MigrationError('the database has tables but no schema_migrations table; refusing to touch it');
  }

  const applied = (await db.all('SELECT name FROM schema_migrations')).map((row) => row.name);
  const known = new Set(sorted.map((file) => file.name));
  const unknown = applied.filter((name) => !known.has(name)).sort();
  if (unknown.length > 0) {
    throw new MigrationError(
      `the database is newer than this program: it has migrations this version does not include (${unknown.join(', ')}). ` +
        'Start it with the newer version, or restore a backup.',
    );
  }

  const done = new Set(applied);
  const newlyApplied = [];
  for (const file of sorted) {
    if (done.has(file.name)) continue;
    try {
      await runScript(file.sql, [{ sql: MARK_SQL, params: [file.name, now()] }]);
    } catch (err) {
      throw new MigrationError(
        `migration ${file.name} failed and was rolled back: ${err.message}. The database is unchanged from before this file.`,
        { cause: err },
      );
    }
    newlyApplied.push(file.name);
  }
  return {
    fresh: false,
    applied: newlyApplied,
    version: Math.max(0, ...applied.map(numberOf), ...newlyApplied.map(numberOf)),
  };
}
