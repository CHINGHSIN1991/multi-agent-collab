// 改密碼：PUT /api/me/password。
//
// 使用者改密碼往往是因為懷疑帳號被盜，所以改完之後：
//   * 其他裝置全部登出（只留送出請求的這一台）；
//   * 已確認、還沒被領走的配對全部作廢（不然對方還領得到一組新的登入）；
//   * 留一筆通知給本人（改密碼的如果不是本人，他要看得到）。
//
// 要證明的事：
//   * 一般情況：知道舊密碼（先記再驗，每位成員連錯 5 次開始要等）。
//   * 啟用了第二因子的人：另外要在最近幾分鐘內通過第二因子。只知道密碼、只拿著裝置登入都不夠。
//   * 剛用救援連結登入的人：30 分鐘內不用舊密碼（他就是忘了才用救援的）。這個資格記在伺服器的裝置那一列，用一次就沒了。
import { auditStatement } from '../audit.js';
import { ApiError } from '../errors.js';
import { readJson } from '../http.js';
import { noticeStatement } from '../notices.js';
import { requireHuman, requireRecentAuth } from './authenticate.js';
import { busyResponse } from './login.js';
import { HasherBusyError, PASSWORD_MAX_UNITS } from './password.js';
import { clearPasswordAttempts, verifyCurrentPassword } from './reauth.js';

/** 啟用了第二因子的人改密碼之前，要在這幾分鐘內通過第二因子。 */
export const PASSWORD_CHANGE_REAUTH_MINUTES = 15;

export function register(app, deps) {
  const { db, passwords, clientIp, now = Date.now } = deps;
  const { hasher, policy } = passwords;

  app.put('/api/me/password', async (c) => {
    const me = requireHuman(c);
    const body = await readJson(c);
    const t = now();
    const ip = clientIp(c);
    c.header('Cache-Control', 'no-store');
    const { currentPassword, password } = body;
    if (typeof password !== 'string') throw new ApiError(400, 'BAD_REQUEST', 'password is required');
    const viaRescue = me.passwordResetUntil > t;
    if (!viaRescue) {
      if (typeof currentPassword !== 'string' || currentPassword === '') throw new ApiError(400, 'BAD_REQUEST', 'currentPassword is required');
      if (me.totpEnabled) requireRecentAuth(me, PASSWORD_CHANGE_REAUTH_MINUTES, t);
    }

    let row;
    if (viaRescue) {
      row = await db.get('SELECT username, pwd_hash FROM credentials WHERE participant_id = ?', [me.id]);
      if (!row) throw new ApiError(409, 'NO_PASSWORD', 'This account has no password to change');
    } else {
      const checked = await verifyCurrentPassword(c, { db, hasher, me, password: currentPassword, t });
      if (!checked.ok) {
        if (checked.response.status === 403) {
          await db.run(...args(auditStatement('password.change', { at: t, actorId: me.id, target: me.id, ip, result: 'fail', detail: 'wrong current password' })));
        }
        return checked.response;
      }
      row = checked.row;
    }

    // 新密碼的規則。這裡失敗不會改到任何東西，救援的資格也還在。
    const reason = password === currentPassword ? 'unchanged' : policy.check(password, { username: row.username });
    if (reason !== null) throw new ApiError(400, 'WEAK_PASSWORD', 'Password is not acceptable', { reason });
    let pwdHash;
    try {
      // 救援時沒有舊密碼可以比，改拿新密碼去驗舊的雜湊：一樣不能「改成原本那一組」。
      if (viaRescue && password.length <= PASSWORD_MAX_UNITS && (await hasher.verify(password, row.pwd_hash))) {
        throw new ApiError(400, 'WEAK_PASSWORD', 'Password is not acceptable', { reason: 'unchanged' });
      }
      pwdHash = await hasher.hash(password);
    } catch (err) {
      if (err instanceof HasherBusyError) return busyResponse(c);
      throw err;
    }

    // 後面每個敘述都以「密碼真的換成這一組了」為條件。新的雜湊帶著隨機的鹽，不會和別的請求算出來的一樣，
    // 所以「資料庫裡現在是這個雜湊」就代表是這個交易換的。
    const changed = { sql: 'EXISTS (SELECT 1 FROM credentials WHERE participant_id = ? AND pwd_hash = ?)', params: [me.id, pwdHash] };
    const results = await db.batch([
      // 條件裡帶舊的雜湊：同時送來的兩個改密碼請求，只有先執行的那個換得掉。
      // 走救援資格的，條件裡再確認一次資格還在（還沒用掉、還沒過期、這台還沒被登出）。
      viaRescue
        ? {
            sql: `UPDATE credentials SET pwd_hash = ?, updated_at = ? WHERE participant_id = ? AND pwd_hash = ?
                    AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND participant_id = ? AND revoked_at IS NULL AND pwd_reset_until > ?)`,
            params: [pwdHash, t, me.id, row.pwd_hash, me.deviceId, me.id, t],
          }
        : { sql: 'UPDATE credentials SET pwd_hash = ?, updated_at = ? WHERE participant_id = ? AND pwd_hash = ?', params: [pwdHash, t, me.id, row.pwd_hash] },
      {
        sql: `UPDATE devices SET revoked_at = ? WHERE participant_id = ? AND id <> ? AND revoked_at IS NULL
                AND EXISTS (SELECT 1 FROM credentials WHERE participant_id = ? AND pwd_hash = ?)`,
        params: [t, me.id, me.deviceId, me.id, pwdHash],
      },
      {
        sql: `DELETE FROM pair_codes WHERE participant_id = ? AND used_at IS NULL
                AND EXISTS (SELECT 1 FROM credentials WHERE participant_id = ? AND pwd_hash = ?)`,
        params: [me.id, me.id, pwdHash],
      },
      // 救援的資格用一次就沒了。
      {
        sql: 'UPDATE devices SET pwd_reset_until = 0 WHERE id = ? AND EXISTS (SELECT 1 FROM credentials WHERE participant_id = ? AND pwd_hash = ?)',
        params: [me.deviceId, me.id, pwdHash],
      },
      clearPasswordAttempts(me.id),
      auditStatement('password.change', { at: t, actorId: me.id, target: me.id, ip, result: 'ok', detail: viaRescue ? 'after rescue, other devices logged out' : 'other devices logged out' }, changed),
      noticeStatement('password.change', { participantId: me.id, at: t, detail: { deviceId: me.deviceId, ip, viaRescue } }, changed),
    ]);
    if (results[0].changes !== 1) throw new ApiError(409, 'CONFLICT', 'The password was changed by another request; try again');
    return c.json({ ok: true, devicesLoggedOut: results[1].changes });
  });
}

const args = ({ sql, params }) => [sql, params];
