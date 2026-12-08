// 初始帳號（admin）的強制改帳密，以及擋住「登入了但還不能用」的中介層。一般的改密碼在 password-change.js。
import { auditStatement } from '../audit.js';
import { ApiError, errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { requireHuman, upcomingRoute } from './authenticate.js';
import { busyResponse } from './login.js';
import { HasherBusyError, RESERVED_USERNAME, normalizeUsername } from './password.js';
import { clearPasswordAttempts, verifyCurrentPassword } from './reauth.js';

/** 帳號還是 admin 的人只能呼叫這幾條路由（'方法 樣式'，和公開路徑清單同一種寫法）。 */
export const MUST_CHANGE_ALLOWED = Object.freeze(['GET /api/me', 'POST /api/me/credentials', 'POST /api/auth/logout']);

/**
 * 只通過密碼、還沒通過第二因子的登入只能呼叫這兩條路由：送出代碼，以及登出。
 * 連 GET /api/me 都不行：在通過第二因子之前，這組登入不代表任何人。
 */
export const TOTP_PENDING_ALLOWED = Object.freeze(['POST /api/auth/totp', 'POST /api/auth/logout']);

/**
 * 中介層，掛在認證之後。兩種「登入了但還不能用」的狀態都在這裡擋，而且都是預設拒絕：
 * 之後新增的路由不用另外記得擋。
 *
 *   1. 只通過密碼、還沒通過第二因子（totpPending）：除了 TOTP_PENDING_ALLOWED 一律回 403 SECOND_FACTOR_REQUIRED。
 *   2. 用 ADMIN_PASSWORD 建立的 admin 帳號還沒改掉帳號與密碼：除了 MUST_CHANGE_ALLOWED 一律回 403 MUST_CHANGE_CREDENTIALS。
 */
export function sessionGate({ mustChangeAllowed = MUST_CHANGE_ALLOWED, totpPendingAllowed = TOTP_PENDING_ALLOWED } = {}) {
  const mustChange = new Set(mustChangeAllowed);
  const totpPending = new Set(totpPendingAllowed);
  return async function gate(c, next) {
    const me = c.get('me');
    if (!me?.totpPending && !me?.mustChangeCredentials) return next();
    const route = upcomingRoute(c);
    if (me.totpPending) {
      if (route !== null && totpPending.has(route)) return next();
      return errorResponse(c, 403, 'SECOND_FACTOR_REQUIRED', 'Enter the code from your authenticator app first');
    }
    if (route !== null && mustChange.has(route)) return next();
    return errorResponse(c, 403, 'MUST_CHANGE_CREDENTIALS', 'Change the initial username and password first');
  };
}

export function register(app, deps) {
  const { db, passwords, clientIp, now = Date.now } = deps;
  const { hasher, policy } = passwords;

  app.post('/api/me/credentials', async (c) => {
    const me = requireHuman(c);
    // 只給「還在用初始帳號」的人用。其他人改密碼走 PUT /api/me/password。
    if (!me.mustChangeCredentials) throw new ApiError(409, 'NOT_REQUIRED', 'Credentials have already been changed');
    const body = await readJson(c);
    const { currentPassword, password } = body;
    const t = now();
    // 剛用救援連結登入的人不用帶現在的密碼：他就是忘了才用救援的。沒有這一條的話，
    // 還在用初始帳號的管理員救援之後會卡住——這個端點是他唯一能呼叫的，而它要他不知道的密碼。
    const viaRescue = me.passwordResetUntil > t;
    if ((!viaRescue && (typeof currentPassword !== 'string' || currentPassword === '')) || typeof password !== 'string') {
      throw new ApiError(400, 'BAD_REQUEST', 'currentPassword, username and password are required');
    }
    const username = normalizeUsername(body.username);
    if (username === null) throw new ApiError(400, 'INVALID_USERNAME', 'Username must be 4 to 30 characters: letters, digits, dot, underscore or hyphen');
    // 帳號與密碼要一起改：只改密碼的話，帳號名稱仍然是所有人都猜得到的 admin。
    if (username === RESERVED_USERNAME) throw new ApiError(400, 'USERNAME_RESERVED', 'This username is reserved');
    const reason = password === currentPassword ? 'unchanged' : policy.check(password, { username });
    if (reason !== null) throw new ApiError(400, 'WEAK_PASSWORD', 'Password is not acceptable', { reason });
    c.header('Cache-Control', 'no-store');

    // 拿著裝置登入不代表知道密碼（Token 可能是從別處拿到的），所以要再驗一次現在的密碼。
    // 和改密碼、重新驗證共用同一個失敗計數（reauth.js）。
    let row;
    if (viaRescue) {
      row = await db.get('SELECT username, pwd_hash FROM credentials WHERE participant_id = ?', [me.id]);
    } else {
      const checked = await verifyCurrentPassword(c, { db, hasher, me, password: currentPassword, t });
      if (!checked.ok) return checked.response;
      row = checked.row;
    }
    if (!row || row.username !== RESERVED_USERNAME) throw new ApiError(409, 'NOT_REQUIRED', 'Credentials have already been changed');
    let pwdHash;
    try {
      pwdHash = await hasher.hash(password);
    } catch (err) {
      if (err instanceof HasherBusyError) return busyResponse(c);
      throw err;
    }

    let updated;
    try {
      [updated] = await db.batch([
        {
          sql: 'UPDATE credentials SET username = ?, pwd_hash = ?, updated_at = ? WHERE participant_id = ? AND username = ? AND pwd_hash = ?',
          params: [username, pwdHash, t, me.id, RESERVED_USERNAME, row.pwd_hash],
        },
        // 初始密碼寫在環境變數裡，可能有別人看過。用它登入的其他裝置一律登出，只留現在這一台。
        {
          sql: 'UPDATE devices SET revoked_at = ? WHERE participant_id = ? AND id <> ? AND revoked_at IS NULL',
          params: [t, me.id, me.deviceId],
        },
        // 登出裝置時，連同這位成員已確認、還沒被領走的配對一起作廢（理由見 devices.js 的 revoke）。
        // 還在用初始帳號的登入目前確認不了配對（被「先改初始帳密」擋著），所以這裡現在刪不到東西；
        // 留著是為了讓「登出裝置」在每一個地方都帶著同一個效果，不依賴那個前提一直成立。
        {
          sql: `DELETE FROM pair_codes
                 WHERE participant_id = ? AND used_at IS NULL
                   AND EXISTS (SELECT 1 FROM credentials WHERE participant_id = ? AND username = ? AND pwd_hash = ?)`,
          params: [me.id, me.id, username, pwdHash],
        },
        // 救援的資格用一次就沒了。
        {
          sql: 'UPDATE devices SET pwd_reset_until = 0 WHERE id = ? AND EXISTS (SELECT 1 FROM credentials WHERE participant_id = ? AND username = ? AND pwd_hash = ?)',
          params: [me.deviceId, me.id, username, pwdHash],
        },
        clearPasswordAttempts(me.id),
        auditStatement(
          'password.change',
          { at: t, actorId: me.id, target: username, ip: clientIp(c), result: 'ok', detail: viaRescue ? 'initial credentials replaced after rescue' : 'initial credentials replaced' },
          { sql: 'EXISTS (SELECT 1 FROM credentials WHERE participant_id = ? AND username = ? AND pwd_hash = ?)', params: [me.id, username, pwdHash] },
        ),
      ]);
    } catch (err) {
      if (err?.kind === 'unique') throw new ApiError(409, 'USERNAME_TAKEN', 'This username is already in use');
      throw err;
    }
    // 同時送來的兩個請求：後到的那個改不到任何一列（帳號已經不是 admin）。
    if (updated.changes !== 1) throw new ApiError(409, 'NOT_REQUIRED', 'Credentials have already been changed');
    return c.json({ ok: true, username });
  });
}
