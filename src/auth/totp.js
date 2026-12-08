// 第二因子：TOTP（RFC 6238，建立在 RFC 4226 的 HOTP 上）與一次性的備用碼。
//
// TOTP 是「共享的密鑰＋現在的時間」算出來的 6 位數，每 30 秒換一組。它防的是密碼外洩：
// 知道密碼的人沒有密鑰，算不出代碼。它防不了即時的釣魚（假網站把你剛輸入的代碼馬上轉送出去）。
//
// 計畫寫的是用 node:crypto 的 HMAC；這裡用 Web Crypto（crypto.subtle），因為 src/ 不匯入 node: 模組。
// 演算法相同，用 RFC 4226 附錄 D 與 RFC 6238 附錄 B 的測試向量驗證（test/totp.test.js）。
import { auditStatement } from '../audit.js';
import { ApiError, errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { noticeStatement } from '../notices.js';
import { requireHuman, requireRecentAuth } from './authenticate.js';
import { deviceLifetime } from './devices.js';
import { STEP_UP_THROTTLE, clearStatement, reserveBackoff } from './login-throttle.js';
import { DISPLAY_ALPHABET, hashToken, randomBytes } from './tokens.js';

export const TOTP_STEP_MS = 30_000;
export const TOTP_DIGITS = 6;
/** 密鑰的長度：20 位元組（160 位元），和 HMAC-SHA1 的輸出一樣長（RFC 4226 §4 的建議）。 */
export const TOTP_SECRET_BYTES = 20;
/** 接受前後各幾個時間窗。1 代表前一個、現在、後一個：容許手機時鐘差 30 秒，以及輸入時剛好換窗。 */
export const TOTP_WINDOW = 1;
export const BACKUP_CODE_COUNT = 10;
export const BACKUP_CODE_LENGTH = 10;
/** 設定、停用第二因子之前，要在這幾分鐘內重新驗證過。 */
export const TOTP_SETUP_REAUTH_MINUTES = 15;
export const TOTP_DISABLE_REAUTH_MINUTES = 5;
export const TOTP_ISSUER = 'Aigile Switch';

// ── base32（RFC 4648，不含補位的 =）：驗證器 App 收的密鑰格式 ────────────────

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** base32 轉回位元組。不是合法的 base32 就回 null。 */
export function base32Decode(text) {
  if (typeof text !== 'string' || !/^[A-Z2-7]+$/.test(text)) return null;
  const out = new Uint8Array(Math.floor((text.length * 5) / 8));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const ch of text) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out[index++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return out;
}

// ── HOTP 與 TOTP ────────────────────────────────────────────────────────────

/**
 * HOTP（RFC 4226 §5.3）：HMAC-SHA1(密鑰, 8 位元組的計數器)，動態截取出 31 位元，取十進位的最後幾位。
 *
 * @param {Uint8Array} key
 * @param {number} counter 非負整數
 * @returns {Promise<string>} 固定長度的數字字串，前面補 0（代碼是字串，不是數字：'012345' 轉成數字就少一位）
 */
export async function hotp(key, counter, digits = TOTP_DIGITS) {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new TypeError('hotp: counter must be a non-negative integer');
  const message = new Uint8Array(8);
  const view = new DataView(message.buffer);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter % 2 ** 32);
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, message));
  // 最後一個位元組的低 4 位元決定從哪裡取 4 個位元組；最高位元遮掉，避免有號數的問題。
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) * 2 ** 24 + mac[offset + 1] * 2 ** 16 + mac[offset + 2] * 2 ** 8 + mac[offset + 3]) % 10 ** digits;
  return String(binary).padStart(digits, '0');
}

/** 時間 t（毫秒）落在第幾個時間窗。 */
export const totpStep = (t) => Math.floor(t / TOTP_STEP_MS);

/** 時間 t 的代碼。 */
export function totpAt(key, t) {
  return hotp(key, totpStep(t));
}

// 兩個等長字串是否相同。每個字元都比，不在第一個不同的地方就停：回應時間不透露「前幾位對了」。
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * 驗證一組代碼。回傳它對應的時間窗（整數），都不符合回 null。
 * 前一個、現在、後一個時間窗都算一遍、都比一遍，不提早結束。
 * 只接受比 afterStep 新的時間窗：同一組代碼（或更舊的）不能再用一次。
 */
export async function verifyTotp(key, code, t, { afterStep = 0 } = {}) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const current = totpStep(t);
  let matched = null;
  for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step++) {
    if (step < 0) continue;
    const same = sameText(await hotp(key, step), code);
    if (same && step > afterStep && matched === null) matched = step;
  }
  return matched;
}

export function newTotpSecret() {
  return base32Encode(randomBytes(TOTP_SECRET_BYTES));
}

/** 給驗證器 App 掃描的網址（Key URI Format）。account 會顯示在 App 裡，用來分辨是哪個帳號。 */
export function otpauthUrl({ secret, account, issuer = TOTP_ISSUER }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_STEP_MS / 1000) });
  return `otpauth://totp/${label}?${query}`;
}

// ── 備用碼 ──────────────────────────────────────────────────────────────────

/** 一組備用碼，例如 'K7QM2XWD4P'（顯示成 K7QM2-XWD4P）。31^10 種，約 50 位元；每個字元一樣常出現（丟掉重抽）。 */
export function newBackupCode() {
  let code = '';
  while (code.length < BACKUP_CODE_LENGTH) {
    for (const b of randomBytes(BACKUP_CODE_LENGTH * 2)) {
      if (b < 248 && code.length < BACKUP_CODE_LENGTH) code += DISPLAY_ALPHABET[b % DISPLAY_ALPHABET.length];
    }
  }
  return code;
}

export const formatBackupCode = (code) => `${code.slice(0, 5)}-${code.slice(5)}`;

const BACKUP_CODE = new RegExp(`^[${DISPLAY_ALPHABET}]{${BACKUP_CODE_LENGTH}}$`);

/** 使用者輸入的備用碼 → 資料庫裡雜湊之前的寫法。大小寫、空白、連字號都不計較；不合規則回 null。 */
export function normalizeBackupCode(value) {
  if (typeof value !== 'string' || value.length > 32) return null;
  const code = value.replace(/[\s-]/g, '').toUpperCase();
  return BACKUP_CODE.test(code) ? code : null;
}

// ── 路由 ────────────────────────────────────────────────────────────────────

export function register(app, deps) {
  const { db, config, clientIp, now = Date.now } = deps;
  const lifetime = deviceLifetime(config);
  const run = ({ sql, params }) => db.run(sql, params);
  const throttleKey = (me) => `totp:${me.id}`;

  // 代碼錯、代碼剛用過、備用碼用過了：同一個回應。
  const wrongCode = (c) => errorResponse(c, 403, 'WRONG_CODE', 'The code is not correct');
  const tooMany = (c, attempt) => {
    c.header('Retry-After', String(attempt.retryAfterSec));
    return errorResponse(c, 429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes, try again later');
  };

  app.get('/api/me/totp', async (c) => {
    const me = requireHuman(c);
    const row = await db.get('SELECT enabled_at FROM totp WHERE participant_id = ?', [me.id]);
    const left = await db.get('SELECT count(*) AS n FROM totp_backup_codes WHERE participant_id = ? AND used_at IS NULL', [me.id]);
    c.header('Cache-Control', 'no-store');
    // 密鑰不在這裡回：它只在設定的那一個回應裡出現一次。
    return c.json({ enabled: row?.enabled_at != null, enabledAt: row?.enabled_at ?? null, setupPending: row != null && row.enabled_at === null, backupCodesLeft: left.n });
  });

  // 第一步：產生密鑰。這時候還沒有啟用，要用它算出一組代碼送到 enable 才算。
  // 要先重新驗證：拿著被偷的裝置登入的人不該能替帳號綁上他自己的驗證器。
  app.post('/api/me/totp/setup', async (c) => {
    const me = requireHuman(c);
    const t = now();
    c.header('Cache-Control', 'no-store');
    // 已經啟用的不會被安靜地換掉：要先停用（停用要通過現在的第二因子）。
    if (me.totpEnabled) throw new ApiError(409, 'TOTP_ALREADY_ENABLED', 'Two-factor authentication is already enabled; disable it first');
    requireRecentAuth(me, TOTP_SETUP_REAUTH_MINUTES, t);
    const secret = newTotpSecret();
    const saved = await db.run(
      `INSERT INTO totp (participant_id, secret, created_at) VALUES (?, ?, ?)
       ON CONFLICT (participant_id) DO UPDATE SET secret = excluded.secret, created_at = excluded.created_at, last_step = 0
        WHERE totp.enabled_at IS NULL`,
      [me.id, secret, t],
    );
    // 兩個請求之間剛好被另一個請求啟用了。
    if (saved.changes !== 1) throw new ApiError(409, 'TOTP_ALREADY_ENABLED', 'Two-factor authentication is already enabled; disable it first');
    const account = (await db.get('SELECT username FROM credentials WHERE participant_id = ?', [me.id]))?.username ?? me.name;
    // secret 只出現在這個回應裡。重新呼叫會換一組新的，舊的作廢。
    return c.json({ secret, otpauthUrl: otpauthUrl({ secret, account }), digits: TOTP_DIGITS, periodSeconds: TOTP_STEP_MS / 1000, algorithm: 'SHA1' });
  });

  // 第二步：送出驗證器算出的代碼，對了才啟用，同時拿到備用碼。
  app.post('/api/me/totp/enable', async (c) => {
    const me = requireHuman(c);
    const body = await readJson(c);
    const t = now();
    c.header('Cache-Control', 'no-store');
    if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) throw new ApiError(400, 'INVALID_CODE', 'code must be the 6 digits shown in the authenticator app, as a string');
    const pending = await db.get('SELECT secret FROM totp WHERE participant_id = ? AND enabled_at IS NULL', [me.id]);
    if (!pending) throw new ApiError(409, 'TOTP_NOT_PENDING', 'Call setup first');

    const attempt = await reserveBackoff(db, throttleKey(me), t, STEP_UP_THROTTLE);
    if (!attempt.allowed) return tooMany(c, attempt);
    const step = await verifyTotp(base32Decode(pending.secret), body.code, t);
    if (step === null) {
      await run(auditStatement('totp.enable', { at: t, actorId: me.id, target: me.id, ip: clientIp(c), result: 'fail', detail: 'wrong code' }));
      return wrongCode(c);
    }

    const codes = Array.from({ length: BACKUP_CODE_COUNT }, newBackupCode);
    const hashes = await Promise.all(codes.map(hashToken));
    // 後面每個敘述都以「這一次真的啟用了」為條件：密鑰相同、enabled_at 是這個請求寫的時間。
    //（同一毫秒內兩個請求都通過檢查的話，後到的那個會多寫一份紀錄，但備用碼是先刪再寫，最後留下的只有一組。）
    const mark = [me.id, pending.secret, t, step];
    const enabled = { sql: 'EXISTS (SELECT 1 FROM totp WHERE participant_id = ? AND secret = ? AND enabled_at = ? AND last_step = ?)', params: mark };
    const [updated] = await db.batch([
      // last_step 記下剛才驗的那個時間窗：用來啟用的那組代碼不能再拿去登入。
      { sql: 'UPDATE totp SET enabled_at = ?, last_step = ? WHERE participant_id = ? AND secret = ? AND enabled_at IS NULL', params: [t, step, me.id, pending.secret] },
      {
        sql: 'DELETE FROM totp_backup_codes WHERE participant_id = ? AND EXISTS (SELECT 1 FROM totp WHERE participant_id = ? AND secret = ? AND enabled_at = ? AND last_step = ?)',
        params: [me.id, ...mark],
      },
      ...hashes.map((hash) => ({
        sql: `INSERT INTO totp_backup_codes (code_hash, participant_id)
              SELECT ?, ? WHERE EXISTS (SELECT 1 FROM totp WHERE participant_id = ? AND secret = ? AND enabled_at = ? AND last_step = ?)`,
        params: [hash, me.id, ...mark],
      })),
      // 剛驗過第二因子：這台裝置算是重新驗證過了。
      {
        sql: 'UPDATE devices SET auth_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM totp WHERE participant_id = ? AND secret = ? AND enabled_at = ? AND last_step = ?)',
        params: [t, me.deviceId, ...mark],
      },
      {
        sql: 'DELETE FROM login_fails WHERE key = ? AND EXISTS (SELECT 1 FROM totp WHERE participant_id = ? AND secret = ? AND enabled_at = ? AND last_step = ?)',
        params: [throttleKey(me), ...mark],
      },
      auditStatement('totp.enable', { at: t, actorId: me.id, target: me.id, ip: clientIp(c), result: 'ok' }, enabled),
      noticeStatement('totp.enable', { participantId: me.id, at: t, detail: { deviceId: me.deviceId, ip: clientIp(c) } }, enabled),
    ]);
    if (updated.changes !== 1) throw new ApiError(409, 'TOTP_NOT_PENDING', 'Call setup first');
    // 備用碼的原文只出現在這個回應裡；資料庫只存雜湊。
    return c.json({ enabled: true, backupCodes: codes.map(formatBackupCode) });
  });

  // 停用。要在最近幾分鐘內通過第二因子（或是救援登入）：只知道密碼、只拿著裝置登入都不夠。
  app.post('/api/me/totp/disable', async (c) => {
    const me = requireHuman(c);
    const t = now();
    if (!me.totpEnabled) throw new ApiError(409, 'TOTP_NOT_ENABLED', 'Two-factor authentication is not enabled');
    requireRecentAuth(me, TOTP_DISABLE_REAUTH_MINUTES, t);
    const ip = clientIp(c);
    const stillEnabled = { sql: 'EXISTS (SELECT 1 FROM totp WHERE participant_id = ? AND enabled_at IS NOT NULL)', params: [me.id] };
    // 稽核紀錄與通知排在刪除之前，條件相同（理由見 devices.js 的 revoke）。
    const results = await db.batch([
      auditStatement('totp.disable', { at: t, actorId: me.id, target: me.id, ip, result: 'ok' }, stillEnabled),
      noticeStatement('totp.disable', { participantId: me.id, at: t, detail: { deviceId: me.deviceId, ip } }, stillEnabled),
      { sql: 'DELETE FROM totp_backup_codes WHERE participant_id = ?', params: [me.id] },
      { sql: 'DELETE FROM totp WHERE participant_id = ? AND enabled_at IS NOT NULL', params: [me.id] },
    ]);
    if (results[3].changes !== 1) throw new ApiError(409, 'TOTP_NOT_ENABLED', 'Two-factor authentication is not enabled');
    return c.json({ ok: true });
  });

  // 送出第二因子的代碼。兩個用途，同一個端點：
  //   * 登入的第二步：密碼那一步拿到的登入（totpRequired）在這裡通過之後才能用。
  //   * 重新驗證：已經登入的人做敏感操作之前再驗一次。
  // code 是 6 位數（TOTP）或一組備用碼。
  app.post('/api/auth/totp', async (c) => {
    const me = requireHuman(c);
    const body = await readJson(c);
    const t = now();
    const ip = clientIp(c);
    c.header('Cache-Control', 'no-store');
    if (!me.totpEnabled) throw new ApiError(409, 'TOTP_NOT_ENABLED', 'Two-factor authentication is not enabled');
    const isTotp = typeof body.code === 'string' && /^\d{6}$/.test(body.code);
    const backup = isTotp ? null : normalizeBackupCode(body.code);
    // 格式不對的不可能是對的，不算一次嘗試。
    if (!isTotp && backup === null) throw new ApiError(400, 'INVALID_CODE', 'code must be 6 digits or a backup code, as a string');

    // 先記再驗（理由同 login-throttle.js）：同時送出的一百個猜測，只有前幾個真的被驗。
    const attempt = await reserveBackoff(db, throttleKey(me), t, STEP_UP_THROTTLE);
    if (!attempt.allowed) return tooMany(c, attempt);

    // 「用掉」是一個有條件的 UPDATE，改到一列才算通過。同時送來的兩個相同代碼，只有先執行的那個改得到。
    let used = false;
    if (isTotp) {
      const row = await db.get('SELECT secret, last_step FROM totp WHERE participant_id = ? AND enabled_at IS NOT NULL', [me.id]);
      const step = row ? await verifyTotp(base32Decode(row.secret), body.code, t, { afterStep: row.last_step }) : null;
      if (step !== null) {
        const consumed = await db.run('UPDATE totp SET last_step = ? WHERE participant_id = ? AND enabled_at IS NOT NULL AND secret = ? AND last_step < ?', [step, me.id, row.secret, step]);
        used = consumed.changes === 1;
      }
    } else {
      const consumed = await db.run('UPDATE totp_backup_codes SET used_at = ? WHERE code_hash = ? AND participant_id = ? AND used_at IS NULL', [t, await hashToken(backup), me.id]);
      used = consumed.changes === 1;
    }
    const how = isTotp ? 'totp' : 'backup code';
    if (!used) {
      await run(auditStatement('totp.verify', { at: t, actorId: me.id, target: me.deviceId, ip, result: 'fail', detail: me.totpPending ? `login, ${how}` : how }));
      return wrongCode(c);
    }

    const results = await db.batch([
      // 通過了：這組登入可以用了，也算重新驗證過。期限從「還在等第二因子」的十分鐘換成一般的閒置期限。
      {
        sql: 'UPDATE devices SET totp_pending = 0, auth_at = ?, last_used_at = ?, expires_at = min(?, created_at + ?) WHERE id = ? AND revoked_at IS NULL',
        params: [t, t, t + lifetime.idleMs, lifetime.maxAgeMs, me.deviceId],
      },
      clearStatement(throttleKey(me)),
      auditStatement('totp.verify', { at: t, actorId: me.id, target: me.deviceId, ip, result: 'ok', detail: me.totpPending ? `login, ${how}` : how }),
      ...(me.totpPending ? [auditStatement('login.ok', { at: t, actorId: me.id, target: me.deviceId, ip, result: 'ok', detail: `second factor, ${how}` })] : []),
    ]);
    if (results[0].changes !== 1) return wrongCode(c);
    const left = await db.get('SELECT count(*) AS n FROM totp_backup_codes WHERE participant_id = ? AND used_at IS NULL', [me.id]);
    return c.json({ ok: true, authAt: t, backupCodesLeft: left.n });
  });
}
