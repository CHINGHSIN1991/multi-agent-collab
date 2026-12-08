// 重新驗證密碼：已經登入的人，在做敏感操作之前再證明一次「我知道密碼」。
// 規則（什麼算驗證過、多久算最近）在 authenticate.js 的 requireRecentAuth()；第二因子的那一半在 totp.js。
import { auditStatement } from '../audit.js';
import { ApiError, errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { requireHuman } from './authenticate.js';
import { busyResponse } from './login.js';
import { STEP_UP_THROTTLE, clearStatement, reserveBackoff } from './login-throttle.js';
import { HasherBusyError, PASSWORD_MAX_UNITS } from './password.js';

const passwordKey = (memberId) => `pwd:${memberId}`;

/**
 * 驗證「現在的密碼」。改密碼、改初始帳密、重新驗證都用這一個函式，所以三個地方共用同一個失敗計數：
 * 每位成員連錯 5 次之後開始要等，等待時間每次加倍（STEP_UP_THROTTLE）。先記再驗。
 *
 * 拿著裝置登入不代表知道密碼（它可能是從別處拿到的）。沒有這個計數的話，拿著被偷的登入的人
 * 可以用每位成員的一般限流（每分鐘 120 次）一直猜密碼。
 *
 * @returns {Promise<{ ok: true, row: { username: string, pwd_hash: string } } | { ok: false, response: Response }>}
 *   ok 是 false 時，response 就是要回給用戶端的回應（403 密碼錯、429 要等、503 太忙）。
 *   通過時計數還沒有清掉：呼叫端把 clearPasswordAttempts() 放進自己成功時的那個交易裡。
 */
export async function verifyCurrentPassword(c, { db, hasher, me, password, t }) {
  const attempt = await reserveBackoff(db, passwordKey(me.id), t, STEP_UP_THROTTLE);
  if (!attempt.allowed) {
    c.header('Retry-After', String(attempt.retryAfterSec));
    return { ok: false, response: errorResponse(c, 429, 'TOO_MANY_ATTEMPTS', 'Too many wrong passwords, try again later') };
  }
  const row = await db.get('SELECT username, pwd_hash FROM credentials WHERE participant_id = ?', [me.id]);
  let matches = false;
  try {
    matches = row !== null && typeof password === 'string' && password !== '' && password.length <= PASSWORD_MAX_UNITS && (await hasher.verify(password, row.pwd_hash));
  } catch (err) {
    if (err instanceof HasherBusyError) return { ok: false, response: busyResponse(c) };
    throw err;
  }
  // 回 403 而不是 401：401 會讓用戶端以為登入失效了。
  if (!matches) return { ok: false, response: errorResponse(c, 403, 'WRONG_PASSWORD', 'Current password is incorrect') };
  return { ok: true, row };
}

/** 密碼驗過之後清掉失敗計數的敘述。 */
export const clearPasswordAttempts = (memberId) => clearStatement(passwordKey(memberId));

export function register(app, deps) {
  const { db, passwords, clientIp, now = Date.now } = deps;

  app.post('/api/auth/reauth', async (c) => {
    const me = requireHuman(c);
    const body = await readJson(c);
    const t = now();
    const ip = clientIp(c);
    c.header('Cache-Control', 'no-store');
    // 啟用了第二因子的人，密碼不算重新驗證（理由見 requireRecentAuth）。告訴用戶端該用哪一個端點。
    if (me.totpEnabled) throw new ApiError(409, 'TOTP_REQUIRED', 'Use your authenticator code instead (POST /api/auth/totp)', { method: 'totp' });
    if (typeof body.password !== 'string' || body.password === '') throw new ApiError(400, 'BAD_REQUEST', 'password is required');

    const checked = await verifyCurrentPassword(c, { db, hasher: passwords.hasher, me, password: body.password, t });
    if (!checked.ok) {
      if (checked.response.status === 403) await db.run(...args(auditStatement('reauth', { at: t, actorId: me.id, target: me.deviceId, ip, result: 'fail', detail: 'wrong password' })));
      return checked.response;
    }
    await db.batch([
      // 條件裡再確認一次這位成員沒有第二因子：兩個請求之間剛好啟用的話，這一次不算。
      {
        sql: `UPDATE devices SET auth_at = ? WHERE id = ? AND revoked_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM totp WHERE participant_id = ? AND enabled_at IS NOT NULL)`,
        params: [t, me.deviceId, me.id],
      },
      clearPasswordAttempts(me.id),
      auditStatement('reauth', { at: t, actorId: me.id, target: me.deviceId, ip, result: 'ok', detail: 'password' }),
    ]);
    return c.json({ ok: true, authAt: t });
  });
}

const args = ({ sql, params }) => [sql, params];
