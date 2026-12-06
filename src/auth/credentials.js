// 初始帳號（admin）的強制改帳密。一般的改密碼（PUT /api/me/password）在 Day 7。
import { auditStatement } from '../audit.js';
import { ApiError, errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { requireHuman, upcomingRoute } from './authenticate.js';
import { busyResponse } from './login.js';
import { HasherBusyError, PASSWORD_MAX_UNITS, RESERVED_USERNAME, normalizeUsername } from './password.js';

/** 帳號還是 admin 的人只能呼叫這幾條路由（'方法 樣式'，和公開路徑清單同一種寫法）。 */
export const MUST_CHANGE_ALLOWED = Object.freeze(['GET /api/me', 'POST /api/me/credentials', 'POST /api/auth/logout']);

/**
 * 中介層，掛在認證之後。用 ADMIN_PASSWORD 建立的 admin 帳號在改掉帳號與密碼之前，
 * 除了 MUST_CHANGE_ALLOWED 以外的路由一律回 403 MUST_CHANGE_CREDENTIALS。
 * 和認證一樣是預設拒絕：之後新增的路由不用另外記得擋。
 */
export function mustChangeGate(allowedRoutes = MUST_CHANGE_ALLOWED) {
  const allowed = new Set(allowedRoutes);
  return async function mustChange(c, next) {
    if (!c.get('me')?.mustChangeCredentials) return next();
    const route = upcomingRoute(c);
    if (route !== null && allowed.has(route)) return next();
    return errorResponse(c, 403, 'MUST_CHANGE_CREDENTIALS', 'Change the initial username and password first');
  };
}

export function register(app, deps) {
  const { db, passwords, clientIp, now = Date.now } = deps;
  const { hasher, policy } = passwords;

  app.post('/api/me/credentials', async (c) => {
    const me = requireHuman(c);
    // 只給「還在用初始帳號」的人用。其他人改密碼走 Day 7 的端點（要重新驗證、要登出其他裝置）。
    if (!me.mustChangeCredentials) throw new ApiError(409, 'NOT_REQUIRED', 'Credentials have already been changed');
    const body = await readJson(c);
    const { currentPassword, password } = body;
    if (typeof currentPassword !== 'string' || currentPassword === '' || typeof password !== 'string') {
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
    // 回 403 而不是 401：401 會讓用戶端以為登入失效了。猜測次數受每位成員的限流（每分鐘 120 次）限制。
    const row = await db.get('SELECT pwd_hash FROM credentials WHERE participant_id = ? AND username = ?', [me.id, RESERVED_USERNAME]);
    let pwdHash;
    try {
      const matches = row !== null && currentPassword.length <= PASSWORD_MAX_UNITS && (await hasher.verify(currentPassword, row.pwd_hash));
      if (!matches) throw new ApiError(403, 'WRONG_PASSWORD', 'Current password is incorrect');
      pwdHash = await hasher.hash(password);
    } catch (err) {
      if (err instanceof HasherBusyError) return busyResponse(c);
      throw err;
    }

    const t = now();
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
        auditStatement('password.change', { at: t, actorId: me.id, target: username, ip: clientIp(c), result: 'ok', detail: 'initial credentials replaced' }),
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
