// 人類的登入。目前只有帳號密碼；邀請與配對在 Day 6，救援在 Day 7。
import { auditStatement } from '../audit.js';
import { errorResponse, ApiError } from '../errors.js';
import { readJson } from '../http.js';
import { createLoginThrottle } from './login-throttle.js';
import { HasherBusyError, PASSWORD_MAX_UNITS, RESERVED_USERNAME, normalizeUsername } from './password.js';
import { TOKEN_PREFIX, hashToken, newToken, randId } from './tokens.js';

const HOUR_MS = 3_600_000;

/**
 * 發一組裝置登入。回傳原文（只在這裡出現一次）與要放進 db.batch() 的敘述；資料庫只存雜湊。
 * 完整的裝置管理（閒置期限、絕對期限、裝置清單、登出）在 Day 6。
 */
export async function issueDevice({ participantId, t, ttlMs }) {
  const token = newToken(TOKEN_PREFIX.device);
  const deviceId = randId('dev');
  const expiresAt = t + ttlMs;
  return {
    token,
    deviceId,
    expiresAt,
    statement: {
      sql: 'INSERT INTO devices (id, participant_id, token_hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      params: [deviceId, participantId, await hashToken(token), t, t, expiresAt],
    },
  };
}

/** 雜湊在排隊的太多了：請用戶端晚一點再試，不讓請求無限累積。 */
export function busyResponse(c) {
  c.header('Retry-After', '5');
  return errorResponse(c, 503, 'BUSY', 'The server is busy, try again shortly');
}

export function register(app, deps) {
  const { db, config, passwords, clientIp, logger = console, now = Date.now } = deps;
  const { hasher } = passwords;
  const throttle = deps.loginThrottle ?? createLoginThrottle({ db, ipLimit: config.authFailLimit });

  // 帳號不存在、密碼錯、帳號被停用：同一個回應，分不出是哪一種。
  const invalid = (c) => errorResponse(c, 401, 'INVALID_CREDENTIALS', 'Incorrect username or password');

  app.post('/api/auth/password', async (c) => {
    const body = await readJson(c);
    // 少了欄位是請求寫錯，不是一次登入嘗試：回 400，不計數。
    if (typeof body.username !== 'string' || typeof body.password !== 'string' || body.username === '' || body.password === '') {
      throw new ApiError(400, 'BAD_REQUEST', 'username and password are required');
    }
    const { password } = body;
    const username = normalizeUsername(body.username);
    const ip = clientIp(c);
    const t = now();
    // 登入的回應裡有 Token（或「這個 IP 被擋了」），都不該被任何一層快取。
    c.header('Cache-Control', 'no-store');

    // 1. 先記下這次嘗試，再驗密碼。
    const attempt = await throttle.reserve({ username, ip, t });
    if (!attempt.allowed) {
      c.header('Retry-After', String(attempt.retryAfterSec));
      return errorResponse(c, 429, 'TOO_MANY_ATTEMPTS', 'Too many login attempts, try again later');
    }

    // 2. 不可能對的輸入：格式不合法的帳號、長到不可能是密碼的字串。不算雜湊，直接當成失敗。
    //    這兩種情況和帳號存不存在無關，所以回應比較快也不洩漏什麼。
    if (username === null || password.length > PASSWORD_MAX_UNITS) {
      await db.run(...statementArgs(auditStatement('login.fail', { at: t, ip, result: 'fail', detail: 'malformed' })));
      return invalid(c);
    }

    // 3. 驗密碼。帳號不存在時也算一次雜湊，回應時間才和帳號存在時相近。
    const row = await db.get(
      `SELECT c.participant_id, c.pwd_hash, p.kind, p.status, p.name, p.is_admin
         FROM credentials c JOIN participants p ON p.id = c.participant_id
        WHERE c.username = ?`,
      [username],
    );
    let matches;
    try {
      matches = row ? await hasher.verify(password, row.pwd_hash) : await hasher.verifyDummy(password);
    } catch (err) {
      if (err instanceof HasherBusyError) return busyResponse(c);
      throw err;
    }
    if (!matches || row.kind !== 'human' || row.status !== 'active') {
      const detail = !row ? 'no_such_account' : !matches ? 'wrong_password' : 'account_disabled';
      // 帳號存在才記下帳號：不存在的「帳號」是使用者隨手輸入的字串，可能就是他打錯欄位的密碼。
      await db.run(...statementArgs(auditStatement('login.fail', { at: t, target: row ? username : null, ip, result: 'fail', detail })));
      return invalid(c);
    }

    // 4. 成功。存的雜湊參數比現行設定低就順便換掉：這是唯一拿得到密碼原文的時刻。
    //    換不成（雜湊在排隊的太多）不影響這次登入，下次再換。
    let rehashed = null;
    if (hasher.needsRehash(row.pwd_hash)) {
      try {
        rehashed = await hasher.hash(password);
      } catch (err) {
        if (!(err instanceof HasherBusyError)) logger.error('[login] cannot rehash the password', err);
      }
    }
    const device = await issueDevice({ participantId: row.participant_id, t, ttlMs: config.humanTokenTtlHours * HOUR_MS });
    await db.batch([
      ...throttle.successStatements({ username, ip }),
      device.statement,
      // 條件裡帶舊的雜湊：同時有人改了密碼的話，不要用這次算的蓋掉它。
      ...(rehashed
        ? [{ sql: 'UPDATE credentials SET pwd_hash = ?, updated_at = ? WHERE participant_id = ? AND pwd_hash = ?', params: [rehashed, t, row.participant_id, row.pwd_hash] }]
        : []),
      auditStatement('login.ok', { at: t, actorId: row.participant_id, target: username, ip, result: 'ok', detail: `device ${device.deviceId}` }),
    ]);

    return c.json({
      token: device.token,
      expiresAt: device.expiresAt,
      member: { id: row.participant_id, name: row.name, isAdmin: row.is_admin === 1 },
      mustChangeCredentials: username === RESERVED_USERNAME,
    });
  });
}

const statementArgs = ({ sql, params }) => [sql, params];
