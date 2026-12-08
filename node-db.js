// Node 專用的資料庫轉接層：包裝 node:sqlite。介面與檢查規則定義在 src/db.js。
// 放在根目錄而不是 src/，因為 src/ 不匯入 node: 模組（見 docs/architecture.md）。
// 需要 Node 22.16 以上：用到 database.isTransaction（22.16 加入）與 isOpen（22.15 加入）。
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DbError, checkBatch, checkScriptStatement, checkStatement, scanSql, toDbError } from './src/db.js';
import { migrate } from './src/migrations.js';

export const DB_FILE = 'switch.db';

// 轉接物件 → 底層連線。業務程式只拿得到轉接物件，碰不到 exec()。
const handles = new WeakMap();

// 準備好的敘述會被快取。SQL 都是寫死的字串，數量有限；上限只是防止意外。
const STATEMENT_CACHE_MAX = 500;

/**
 * 開啟資料庫，回傳只有 get／all／run／batch／close 的轉接物件。
 *
 * @param {string} [file] 檔案路徑；預設 ':memory:'（測試用）
 */
export function openDatabase(file = ':memory:') {
  const handle = new DatabaseSync(file);
  try {
    // 外鍵檢查在 SQLite 是「每條連線」的設定，預設關閉，所以每次開啟都要設。
    handle.exec('PRAGMA foreign_keys = ON');
    // 另一個程序（例如救援腳本 scripts/admin-rescue.js）正在寫入時，等它最多 5 秒，而不是立刻失敗。
    handle.exec('PRAGMA busy_timeout = 5000');
    // WAL：讀取不擋寫入、寫入不擋讀取。記憶體資料庫沒有 WAL，這行對它沒有作用。
    // 檔案不是 SQLite 資料庫時，錯誤在這一行才出現（開檔是延後的）。
    handle.exec('PRAGMA journal_mode = WAL');
  } catch (err) {
    handle.close(); // 不留一條開著的連線給呼叫端
    throw toDbError(err);
  }

  const cache = new Map();
  const prepare = (sql) => {
    let statement = cache.get(sql);
    if (!statement) {
      statement = handle.prepare(sql);
      // prepare() 只取第一個敘述，後面的被安靜地丟掉。sourceSQL 是它實際取用的那一段，
      // 後面還有東西就拒絕，不然「UPDATE …; INSERT INTO audit_log …」會只做前半而回報成功。
      const source = statement.sourceSQL;
      if (!sql.startsWith(source) || !scanSql(sql.slice(source.length)).blank) {
        throw new DbError('sql must contain exactly one statement (use batch() for several)', { kind: 'usage' });
      }
      if (cache.size >= STATEMENT_CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(sql, statement);
    }
    return statement;
  };
  const runOne = (sql, params) => {
    const { changes, lastInsertRowid } = prepare(sql).run(...params);
    return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
  };
  // 第二道防線：checkStatement 已經擋掉交易控制敘述。萬一還是有敘述開了交易，還原並報錯，
  // 不讓連線帶著一個沒人會結束的交易繼續服務。
  const single = (work) => {
    try {
      const result = work();
      if (handle.isTransaction) {
        handle.exec('ROLLBACK');
        throw new DbError('statement left a transaction open; it was rolled back', { kind: 'usage' });
      }
      return result;
    } catch (err) {
      throw toDbError(err);
    }
  };

  // 每個方法都是 async：檢查失敗與資料庫錯誤一律變成 rejected Promise，不會同步丟出。
  // 方法內部沒有 await，所以一次呼叫從頭到尾在同一個事件迴圈回合內完成，別的請求插不進來。
  const db = Object.freeze({
    async get(sql, params) {
      return single(() => {
        const checked = checkStatement(sql, params); // 先檢查，再碰資料庫
        return prepare(sql).get(...checked) ?? null;
      });
    },
    async all(sql, params) {
      return single(() => {
        const checked = checkStatement(sql, params);
        return prepare(sql).all(...checked);
      });
    },
    async run(sql, params) {
      return single(() => runOne(sql, checkStatement(sql, params)));
    },
    async batch(statements) {
      try {
        const checked = checkBatch(statements); // 全部檢查完才開始交易
        // IMMEDIATE：一開始就取得寫入鎖。預設的 DEFERRED 可能在交易中途才發現別人正在寫而失敗。
        handle.exec('BEGIN IMMEDIATE');
        try {
          const results = checked.map(({ sql, params }) => {
            const result = runOne(sql, params);
            // 第二道防線：交易被中途結束的話，前面的寫入已經還原不了，至少不要繼續做下去。
            if (!handle.isTransaction) throw new DbError('a statement ended the transaction inside batch()', { kind: 'usage' });
            return result;
          });
          handle.exec('COMMIT');
          return results;
        } catch (err) {
          if (handle.isTransaction) handle.exec('ROLLBACK');
          throw err;
        }
      } catch (err) {
        throw toDbError(err);
      }
    },
    async close() {
      cache.clear();
      if (handle.isOpen) handle.close();
    },
  });
  handles.set(db, { handle, prepare });
  return db;
}

/**
 * 在一個交易內執行一整份 SQL 腳本（可以有多個敘述），接著執行 statements，最後檢查外鍵。
 * 任何一步失敗就全部還原。只給升級機制用：腳本沒有參數，絕對不能拿來跑含有使用者輸入的 SQL。
 *
 * 腳本一個敘述一個敘述執行：prepare() 只取第一個敘述，sourceSQL 告訴我們它取到哪裡，
 * 所以敘述的邊界是 SQLite 自己判斷的（不能自己用分號切：觸發器的 BEGIN…END 裡面就有分號）。
 * 每個敘述執行之前先檢查不是 BEGIN／COMMIT／ROLLBACK。不用 exec() 整份執行，
 * 因為「COMMIT; BEGIN;」會在中途提交前半，事後才發現就來不及還原了。
 */
export async function runScript(db, sql, statements = []) {
  const opened = handles.get(db);
  try {
    if (!opened) throw new DbError('runScript needs a database opened by openDatabase()', { kind: 'usage' });
    if (typeof sql !== 'string') throw new DbError('script must be a string', { kind: 'usage' });
    const { handle, prepare } = opened;
    const checked = checkBatch(statements);
    handle.exec('BEGIN IMMEDIATE');
    try {
      let rest = sql;
      while (!scanSql(rest).blank) {
        // 不快取：下一個敘述可能要用到這一個敘述剛建立的資料表，所以執行完才準備下一個。
        const statement = handle.prepare(rest);
        const source = statement.sourceSQL;
        if (source.length === 0 || !rest.startsWith(source)) throw new DbError('cannot split the script into statements');
        checkScriptStatement(source);
        statement.run();
        if (!handle.isTransaction) throw new DbError('script ended the transaction', { kind: 'usage' });
        rest = rest.slice(source.length);
      }
      for (const statement of checked) prepare(statement.sql).run(...statement.params);
      const broken = handle.prepare('PRAGMA foreign_key_check').all();
      if (broken.length > 0) {
        throw new DbError(`script leaves ${broken.length} row(s) violating foreign keys (first: table ${broken[0].table})`, {
          kind: 'foreign_key',
        });
      }
      handle.exec('COMMIT');
    } catch (err) {
      if (handle.isTransaction) handle.exec('ROLLBACK');
      throw err;
    }
  } catch (err) {
    throw toDbError(err);
  }
}

/**
 * 準備資料夾與資料庫檔的權限，回傳資料庫檔的路徑。
 * 資料夾 0700、檔案 0600：同一台主機上的其他使用者讀不到（裡面有 Token 雜湊與所有訊息）。
 * Windows 沒有這套權限，這些檢查在那裡略過。
 *
 * 只對「這次建立的」資料夾設權限。既有的資料夾不動它：DATA_DIR 是使用者給的路徑，
 * 設成 .、家目錄或共用資料夾時，自動 chmod 會把別人鎖在外面。權限太寬就拒絕啟動，由使用者自己決定。
 */
export function prepareDataDir(dataDir) {
  // recursive 的 mkdir 回傳它建立的第一層路徑；什麼都沒建立（已經存在）回 undefined。
  const created = mkdirSync(dataDir, { recursive: true, mode: 0o700 }) !== undefined;
  const stat = statSync(dataDir);
  if (!stat.isDirectory()) throw new Error(`${dataDir} is not a directory`);
  if (created) {
    chmodSync(dataDir, 0o700); // mkdir 的 mode 會被 umask 削掉，再設一次
  } else if (process.platform !== 'win32') {
    const uid = process.getuid();
    if (uid !== 0 && stat.uid !== uid) {
      throw new Error(`the directory is owned by another user (uid ${stat.uid}); DATA_DIR must belong to the user running the server`);
    }
    if ((stat.mode & 0o077) !== 0) {
      const mode = (stat.mode & 0o777).toString(8).padStart(4, '0');
      throw new Error(`the directory is accessible by other users (mode ${mode}); use a dedicated directory and run: chmod 700 ${dataDir}`);
    }
  }
  const file = join(dataDir, DB_FILE);
  // 由我們先建立檔案：讓 SQLite 自己建的話，權限會是 0644 再扣掉 umask。
  // -wal 與 -shm 兩個檔案由 SQLite 建立，權限會跟主檔相同。
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  return file;
}

/** 讀資料夾裡的 *.sql，回傳 [{ name, sql }]。檔名規則由 src/migrations.js 檢查。資料夾不存在視為沒有升級檔。 */
export function readMigrationFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
}

/**
 * 開啟資料庫並升級到最新。任何一步失敗都會丟出例外，而且不會留下開著的連線。
 *
 * @param {object} options
 * @param {string} [options.dataDir]      沒給就用記憶體資料庫（測試用）
 * @param {string} options.schemaFile     src/schema.sql
 * @param {string} options.migrationsDir  migrations/
 * @returns {Promise<{ db, migration: { fresh, applied, version } }>}
 */
export async function setupDatabase({ dataDir, schemaFile, migrationsDir }) {
  const db = openDatabase(dataDir === undefined ? ':memory:' : prepareDataDir(dataDir));
  try {
    const migration = await migrate({
      db,
      runScript: (sql, statements) => runScript(db, sql, statements),
      schemaSql: readFileSync(schemaFile, 'utf8'),
      files: readMigrationFiles(migrationsDir),
    });
    return { db, migration };
  } catch (err) {
    await db.close();
    throw err;
  }
}
