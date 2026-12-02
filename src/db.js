// 資料庫轉接層的「契約」：每個執行環境的轉接層（Node 的在 node-db.js）都要遵守的介面與檢查。
// 這個檔案不碰任何資料庫，也不匯入 node: 模組。
//
// 介面只有四個方法，全部回傳 Promise（node:sqlite 是同步的，但 D1 不是；一開始就統一成非同步）：
//   get(sql, params)   → 第一列，沒有就回 null
//   all(sql, params)   → 所有列的陣列
//   run(sql, params)   → { changes, lastInsertRowid }
//   batch(statements)  → statements 是 [{ sql, params }, ...]；全部在一個交易內，任何一個失敗就全部還原。
//                        回傳每個敘述的 { changes, lastInsertRowid }。
//
// 值只能經由 params 傳入。這裡不提供、之後也不要加任何「把值拼進 SQL」的輔助函式。

/**
 * 轉接層丟出的所有錯誤。kind 讓 handler 不用解析訊息就能分辨常見情況：
 * 'unique'｜'check'｜'foreign_key'｜'not_null'（違反約束）、'usage'（呼叫方式不對）、'other'。
 * 訊息可能含資料表與欄位名稱，只能寫進日誌，不能回給用戶端（onError 會把它變成固定的 500）。
 */
export class DbError extends Error {
  constructor(message, { kind = 'other', cause } = {}) {
    super(message, { cause });
    this.name = 'DbError';
    this.kind = kind;
  }
}

const CONSTRAINTS = [
  ['UNIQUE constraint failed', 'unique'],
  ['CHECK constraint failed', 'check'],
  ['FOREIGN KEY constraint failed', 'foreign_key'],
  ['NOT NULL constraint failed', 'not_null'],
];

/** 把底層丟出的錯誤包成 DbError。用 SQLite 自己的訊息判斷種類，這段文字在 node:sqlite 與 D1 上相同。 */
export function toDbError(err) {
  if (err instanceof DbError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const kind = CONSTRAINTS.find(([text]) => message.includes(text))?.[1] ?? 'other';
  return new DbError(message, { kind, cause: err });
}

// 這些敘述改的是「連線的狀態」而不是資料，而整個程式共用一條連線：
//   - 交易控制：batch 自己管交易。讓它們通過的話，batch 中途的 COMMIT 會讓「全部還原」失效，
//     單獨一個 BEGIN 會讓連線卡在交易裡，之後每個 batch 都失敗。
//   - PRAGMA／ATTACH／DETACH／VACUUM：PRAGMA foreign_keys = OFF 會關掉之後所有請求的外鍵檢查。
//     要讀設定值用表格函式，例如 SELECT * FROM pragma_foreign_keys（它們只能讀）。
//   - EXPLAIN：SQLite 在「準備」敘述時就套用 PRAGMA 的設定，不是執行時。
//     實測 EXPLAIN PRAGMA foreign_keys = OFF 真的會關掉外鍵檢查，所以整個擋掉。
export const TRANSACTION_KEYWORDS = Object.freeze(['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE']);
const CONNECTION_KEYWORDS = ['PRAGMA', 'ATTACH', 'DETACH', 'VACUUM', 'EXPLAIN'];

const QUOTE_END = { "'": "'", '"': '"', '`': '`', '[': ']' };

/**
 * 掃過一段 SQL，跳過註解、字串與加了引號的名稱，回傳：
 *   keyword      第一個字（大寫）；前面的空白、註解、分號都跳過。不是以字母開頭就是 null
 *   placeholders ? 的數量
 *   blank        除了空白、註解、分號之外什麼都沒有
 * 這不是 SQL 解析器，只認得「哪些字元在字串或註解裡」。敘述在哪裡結束由 SQLite 自己判斷（見 node-db.js）。
 */
export function scanSql(sql) {
  let keyword;
  let placeholders = 0;
  let blank = true;
  for (let i = 0; i < sql.length; ) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (ch === ';') {
      i++;
    } else {
      blank = false;
      if (keyword === undefined) keyword = /^[A-Za-z]+/.exec(sql.slice(i, i + 32))?.[0].toUpperCase() ?? null;
      if (ch in QUOTE_END) {
        // 'it''s' 這種重複的引號會被當成兩段相連的字串，結果一樣。
        const end = sql.indexOf(QUOTE_END[ch], i + 1);
        i = end === -1 ? sql.length : end + 1;
      } else if (ch === '?') {
        if (/[0-9]/.test(sql[i + 1] ?? '')) throw new DbError('numbered parameters (?1) are not supported, use plain ?', { kind: 'usage' });
        placeholders++;
        i++;
      } else if ((ch === ':' || ch === '@' || ch === '$') && /[A-Za-z_]/.test(sql[i + 1] ?? '')) {
        throw new DbError(`named parameters (${ch}name) are not supported, use plain ?`, { kind: 'usage' });
      } else if (/[A-Za-z_]/.test(ch)) {
        i += /^[A-Za-z0-9_$]+/.exec(sql.slice(i))[0].length; // 整個字一起跳過，名稱裡的 $ 才不會被當成參數
      } else {
        i++;
      }
    }
  }
  return { keyword: keyword ?? null, placeholders, blank };
}

function isPlainValue(value) {
  if (value === null) return true;
  if (typeof value === 'bigint') return value >= -MAX_SAFE && value <= MAX_SAFE;
  if (typeof value === 'string') return !value.includes('\0');
  if (typeof value === 'number') return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  return value instanceof Uint8Array;
}
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function describe(value) {
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'string') return 'a string containing NUL';
  return value === undefined ? 'undefined' : typeof value;
}

/**
 * 檢查一個敘述的形狀，回傳參數陣列。
 * 轉接層在碰資料庫之前一定先過這一關，原因是 node:sqlite 對下面幾種錯誤不會報錯：
 *   - 參數是一般物件：被當成「具名參數」。空物件 {} 不報錯，? 綁成 NULL；其他物件丟出看不懂的錯誤。
 *   - 參數比 ? 少：沒給的 ? 綁成 NULL。
 *   - NaN：存成 NULL。
 *   - 含 NUL 字元（\0）的字串：整串存進去，但讀回來與 length() 都只到 NUL 為止。
 *     於是資料庫裡的值與程式看到的值不一樣，唯一性檢查與顯示都可能被騙過。
 *   - 超出 ±(2^53 − 1) 的整數（number 或 bigint）：存得進去，之後讀那一列就丟錯。
 * 另外拒絕會改變連線狀態的敘述（見上面的說明）。
 */
export function checkStatement(sql, params = []) {
  if (typeof sql !== 'string') {
    throw new DbError('sql must be a non-empty string', { kind: 'usage' });
  }
  const { keyword, placeholders, blank } = scanSql(sql);
  if (blank) {
    throw new DbError('sql must be a non-empty string', { kind: 'usage' });
  }
  if (TRANSACTION_KEYWORDS.includes(keyword)) {
    throw new DbError(`${keyword} is not allowed: use batch() for transactions`, { kind: 'usage' });
  }
  if (CONNECTION_KEYWORDS.includes(keyword)) {
    throw new DbError(`${keyword} is not allowed: it changes the connection that every request shares`, { kind: 'usage' });
  }
  if (!Array.isArray(params)) {
    throw new DbError('params must be an array', { kind: 'usage' });
  }
  if (params.length !== placeholders) {
    throw new DbError(`sql has ${placeholders} placeholder(s) but ${params.length} param(s) were given`, { kind: 'usage' });
  }
  params.forEach((value, i) => {
    if (!isPlainValue(value)) {
      throw new DbError(
        `param ${i + 1} must be null, a string without NUL, a finite number, an integer within ±(2^53 − 1) or a Uint8Array, got ${describe(value)} (use 0/1 for booleans)`,
        { kind: 'usage' },
      );
    }
  });
  return params;
}

/** 升級檔裡的一個敘述：不能自己控制交易（每個檔案已經包在一個交易裡）。PRAGMA 在這裡是允許的。 */
export function checkScriptStatement(sql) {
  const { keyword } = scanSql(sql);
  if (TRANSACTION_KEYWORDS.includes(keyword)) {
    throw new DbError(`script must not contain BEGIN, COMMIT or ROLLBACK (found ${keyword})`, { kind: 'usage' });
  }
}

/** 檢查 batch 的參數，回傳 [{ sql, params }, ...]。 */
export function checkBatch(statements) {
  if (!Array.isArray(statements)) {
    throw new DbError('batch expects an array of { sql, params }', { kind: 'usage' });
  }
  return statements.map((statement, i) => {
    if (statement === null || typeof statement !== 'object' || Array.isArray(statement)) {
      throw new DbError(`batch statement ${i + 1} must be { sql, params }`, { kind: 'usage' });
    }
    return { sql: statement.sql, params: checkStatement(statement.sql, statement.params) };
  });
}
