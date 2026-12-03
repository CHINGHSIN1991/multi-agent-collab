// 帳號與密碼的規則、密碼雜湊的格式、同時進行的雜湊數量上限。
//
// 這個檔案不匯入 node: 模組。真正算 scrypt 的函式（Node 版在根目錄的 node-password.js，用 node:crypto）
// 由外部傳入：Web Crypto 沒有 scrypt，換執行環境時要換掉的只有那一個函式。
import { base64url, fromBase64url, randomBytes } from './tokens.js';

// ── 帳號 ────────────────────────────────────────────────────────────────────

/** 4 到 30 個字，小寫英數與 . _ -。資料庫的 CHECK 是同一條規則（src/schema.sql 的 credentials）。 */
const USERNAME = /^[a-z0-9._-]{4,30}$/;

/**
 * 保留帳號。只有設了 ADMIN_PASSWORD 的新站會建立它，而且第一次登入就必須改掉。
 * 所以「帳號還是 admin」就等於「還沒改過初始的帳號密碼」，不需要另外一個欄位記這件事。
 */
export const RESERVED_USERNAME = 'admin';

/** 轉成小寫。不符合帳號規則就回 null：這樣的帳號不可能存在。 */
export function normalizeUsername(raw) {
  if (typeof raw !== 'string') return null;
  const username = raw.toLowerCase();
  return USERNAME.test(username) ? username : null;
}

// ── 密碼規則 ────────────────────────────────────────────────────────────────

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

/**
 * 登入時的上限，單位是 JavaScript 字串的長度（UTF-16）。PASSWORD_MAX 個字最多就是這麼長
 * （每個字最多佔兩個單位），更長的一定不是合法的密碼，不用算雜湊就能拒絕。
 */
export const PASSWORD_MAX_UNITS = PASSWORD_MAX * 2;

/** 雜湊與比對之前一律先做：同一個字在不同的鍵盤或輸入法可能送出不同的編碼（NIST SP 800-63B 建議 NFKC）。 */
const normalizePassword = (password) => password.normalize('NFKC');

/**
 * 設定密碼時的檢查（登入時不做，舊密碼不符合新規則也要能登入）。
 *
 * @param {Iterable<string>} commonPasswords 常見密碼清單，全部小寫（src/auth/common-passwords.txt）
 * @returns {{ check(password: string, context?: { username?: string }): string | null, size: number }}
 *   check 回 null 代表可以用，否則回原因：'too_short'｜'too_long'｜'common'｜'same_as_username'
 */
export function createPasswordPolicy(commonPasswords) {
  const common = new Set(commonPasswords);
  return Object.freeze({
    check(password, { username } = {}) {
      if (typeof password !== 'string') return 'too_short';
      if (password.length > PASSWORD_MAX_UNITS) return 'too_long';
      const normalized = normalizePassword(password);
      const length = [...normalized].length; // 以字（碼位）計，不是 UTF-16 的單位
      if (length < PASSWORD_MIN) return 'too_short';
      if (length > PASSWORD_MAX) return 'too_long';
      const lower = normalized.toLowerCase();
      if (common.has(lower)) return 'common';
      if (username && lower === username) return 'same_as_username';
      return null;
    },
    size: common.size,
  });
}

// ── 雜湊的格式 ──────────────────────────────────────────────────────────────

/**
 * 現行參數。OWASP Password Storage Cheat Sheet 對 scrypt 的建議之一：N=2^17、r=8、p=1，一次約佔 128 MiB。
 * 要調高時改這裡：舊的雜湊照它自己記的參數驗證，登入成功後 needsRehash() 為 true 就換成新的。
 */
export const SCRYPT_PARAMS = Object.freeze({ N: 2 ** 17, r: 8, p: 1, keylen: 32 });

const SALT_BYTES = 16;

// 驗證時願意照著算的參數範圍。雜湊字串來自資料庫；資料庫被改過的話，
// 不能讓一個寫著 N=2^30 的字串叫伺服器配置幾十 GB 的記憶體。128 × N × r 是一次雜湊佔的位元組數。
const MAX_SCRYPT_MEMORY = 256 * 1024 * 1024;

const isUint = (text) => /^[1-9][0-9]{0,9}$/.test(text);

/**
 * 解析 `scrypt$N$r$p$鹽$雜湊`（鹽與雜湊是 base64url）。格式不對或參數超出範圍就回 null。
 * 參數寫在字串裡，之後才能調高而不影響已經存在的密碼。
 */
export function parsePasswordHash(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt' || !parts.slice(1, 4).every(isUint)) return null;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = fromBase64url(parts[4]);
  const hash = fromBase64url(parts[5]);
  if (!salt || !hash || salt.length < 8 || hash.length < 16 || hash.length > 64) return null;
  // 用 >=：剛好等於上限的參數，Node 的 maxmem 檢查不會放行，驗證時會丟錯而不是回 false。
  if (N < 2 || (N & (N - 1)) !== 0 || p > 16 || 128 * N * r >= MAX_SCRYPT_MEMORY) return null;
  return { N, r, p, salt, hash };
}

/** 等待中的雜湊已經太多。登入的 handler 把它轉成 503。 */
export class HasherBusyError extends Error {
  constructor() {
    super('too many password hashes are waiting');
    this.name = 'HasherBusyError';
  }
}

/**
 * @param {object} options
 * @param {object} options.kdf  執行環境提供的兩個函式：
 *   derive(passwordBytes, salt, { N, r, p, keylen }) → Promise<Uint8Array>   算 scrypt
 *   equal(a, b) → boolean                                                    固定時間的比對
 * @param {object} [options.params]         新密碼用的參數，預設 SCRYPT_PARAMS（測試傳小的 N，跑得快）
 * @param {number} [options.maxConcurrent]  同時進行的雜湊數量上限
 * @param {number} [options.maxQueue]       排隊等待的上限，超過就丟 HasherBusyError
 *
 * 為什麼要限制同時進行的數量：現行參數下一次雜湊佔 128 MiB。不限制的話，同時送幾十個登入請求
 * 就能用光記憶體。預設是 2 而不是更多：Node 的 crypto.scrypt 跑在 libuv 的執行緒池上，
 * 池子預設只有 4 條執行緒，讀檔也用它；全部拿去算雜湊，靜態檔就送不出去。
 * 排隊也要有上限，否則擋下的只是記憶體，等待的請求還是會無限累積。
 *
 * 這個物件有狀態（排隊的清單），由進入點建立一個、從 deps 傳入，不是模組層級的變數。
 */
export function createPasswordHasher({ kdf, params = SCRYPT_PARAMS, maxConcurrent = 2, maxQueue = 64 }) {
  if (typeof kdf?.derive !== 'function' || typeof kdf?.equal !== 'function') {
    throw new TypeError('createPasswordHasher: kdf must provide derive() and equal()');
  }
  for (const [name, value] of Object.entries({ maxConcurrent, maxQueue })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`createPasswordHasher: ${name} must be a positive integer`);
  }
  const encoder = new TextEncoder();
  let active = 0;
  let peak = 0;
  const waiting = [];

  async function limited(work) {
    if (active >= maxConcurrent) {
      if (waiting.length >= maxQueue) throw new HasherBusyError();
      // 被叫醒時，前一個工作把它的名額直接交過來，所以 active 不用加。
      await new Promise((resolve) => waiting.push(resolve));
    } else {
      active += 1;
      peak = Math.max(peak, active);
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  }

  const derive = (password, salt, { N, r, p, keylen }) =>
    limited(() => kdf.derive(encoder.encode(normalizePassword(password)), salt, { N, r, p, keylen }));

  function checkInput(password) {
    if (typeof password !== 'string' || password.length === 0 || password.length > PASSWORD_MAX_UNITS) {
      throw new TypeError('password must be a non-empty string within the length limit');
    }
  }

  async function hash(password) {
    checkInput(password);
    const salt = randomBytes(SALT_BYTES); // 每個密碼一組：兩個人用同一個密碼，雜湊也不一樣
    const key = await derive(password, salt, params);
    return `scrypt$${params.N}$${params.r}$${params.p}$${base64url(salt)}$${base64url(key)}`;
  }

  async function verify(password, stored) {
    checkInput(password);
    const parsed = parsePasswordHash(stored);
    if (!parsed) return false;
    const key = await derive(password, parsed.salt, { N: parsed.N, r: parsed.r, p: parsed.p, keylen: parsed.hash.length });
    return kdf.equal(key, parsed.hash);
  }

  let dummy;

  return Object.freeze({
    hash,
    verify,
    /**
     * 帳號不存在時也算一次雜湊，回應時間才不會洩漏「這個帳號存不存在」。
     * 比對的對象是一組沒有人知道原文的假雜湊，所以結果一定是 false。
     */
    async verifyDummy(password) {
      // 產生失敗（排隊已滿）時不能把失敗的結果留著：那樣之後每個不存在的帳號都會回 503，
      // 存在的帳號卻回 401，反而變成分辨帳號存不存在的方法。清掉，下次再產生。
      dummy ??= hash(base64url(randomBytes(32))).catch((err) => {
        dummy = undefined;
        throw err;
      });
      await verify(password, await dummy);
      return false;
    },
    /** 存的雜湊參數比現行設定低（或長度不同）。登入成功後若為 true，就用現行參數重新雜湊並存回。 */
    needsRehash(stored) {
      const parsed = parsePasswordHash(stored);
      if (!parsed) return false; // 看不懂的字串驗證不會過，也就沒有重新雜湊的機會
      return parsed.N < params.N || parsed.r < params.r || parsed.p < params.p || parsed.hash.length !== params.keylen;
    },
    /** 測試與監控用：目前進行中、排隊中的數量，以及進行中數量出現過的最大值。 */
    stats: () => ({ active, waiting: waiting.length, peak }),
  });
}
