// 主機救援：管理員忘了密碼、遺失驗證器、所有裝置都登出了，還進得來的最後一條路。
//
// 復原的路徑是最弱的一環：攻擊者不用破解密碼，只要走得通復原流程。這條路的安全性完全來自
// 「只有能在主機上執行程式、讀得到資料庫檔的人才產生得了連結」——那個人本來就能直接改資料庫。
// 沒有任何 API 能產生救援連結；createRescueLink() 只被 scripts/admin-rescue.js 呼叫。
//
//   * 只給管理員：一般成員由管理員處理（成員管理），不經過主機。
//   * 15 分鐘、只能用一次；產生新的會讓舊的作廢。
//   * 用了之後：其他裝置全部登出、未領走的配對作廢，30 分鐘內可以不帶舊密碼設新密碼。
//   * 會略過第二因子（否則遺失驗證器就永遠進不來），所以一定寫稽核紀錄、留通知給本人。
import { auditStatement, ifDeviceExists } from '../audit.js';
import { errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { deviceNoticeStatement } from '../notices.js';
import { deviceLabel, deviceLifetime, loginResponse, newDeviceFollowUps, prepareDevice } from './devices.js';
import { RESERVED_USERNAME, normalizeUsername } from './password.js';
import { hashToken, newSecret, randId } from './tokens.js';

export const RESCUE_TTL_MS = 15 * 60_000;
/** 救援登入之後，多久之內可以不帶舊密碼設新密碼。 */
export const RESCUE_PASSWORD_WINDOW_MS = 30 * 60_000;

const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** 救援腳本要印給操作的人看的錯誤（沒有管理員、指定的帳號不是管理員）。 */
export class RescueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RescueError';
  }
}

/**
 * 產生一條救援連結的代碼。只給主機上的腳本用，不要接到任何路由上。
 *
 * @param {object} options
 * @param {object} options.db
 * @param {string} [options.username] 有給的話必須是管理員的帳號，否則拒絕（確認操作的人知道自己在救誰）
 * @param {string} [options.createdBy] 主機使用者@主機名稱，記在 rescue_links.created_by
 * @param {() => number} [options.now]
 * @returns {Promise<{ code: string, expiresAt: number, name: string, username: string|null }>}
 */
export async function createRescueLink({ db, username, createdBy = '', now = Date.now }) {
  const admin = await db.get(
    `SELECT p.id, p.name, c.username FROM participants p LEFT JOIN credentials c ON c.participant_id = p.id
      WHERE p.is_admin = 1 AND p.kind = 'human' AND p.status = 'active'`,
  );
  if (!admin) throw new RescueError('there is no active administrator to rescue');
  if (username !== undefined) {
    const wanted = normalizeUsername(username);
    // 不說那個帳號存不存在：分辨得出來的話，這支腳本就成了列舉帳號的工具。
    if (wanted === null || wanted !== admin.username) throw new RescueError('rescue links are only for the administrator, and that username is not the administrator');
  }
  const t = now();
  const id = randId('resc');
  const code = newSecret();
  const expiresAt = t + RESCUE_TTL_MS;
  await db.batch([
    // 同時只有一條有效的：舊的沒用掉的全部作廢。
    { sql: 'DELETE FROM rescue_links WHERE participant_id = ? AND used_at IS NULL', params: [admin.id] },
    {
      sql: 'INSERT INTO rescue_links (id, token_hash, participant_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      // created_by 是主機回報的字串，只留看得懂的字元與合理的長度。
      params: [id, await hashToken(code), admin.id, String(createdBy).replace(/[^A-Za-z0-9._@-]/g, '').slice(0, 100), t, expiresAt],
    },
    // 這一筆沒有操作者（不是經由登入做的），也沒有 IP。是誰在主機上執行的記在 rescue_links.created_by。
    auditStatement('rescue.create', { at: t, target: admin.id, result: 'ok', detail: `link ${id}` }),
  ]);
  return { code, expiresAt, name: admin.name, username: admin.username ?? null };
}

export function register(app, deps) {
  const { db, config, clientIp, now = Date.now } = deps;
  const lifetime = deviceLifetime(config);

  // 代碼不對、過期、用過了、那個人已經不是啟用中的管理員：同一個回應。
  const invalid = (c) => errorResponse(c, 403, 'RESCUE_INVALID', 'This rescue link is not valid');

  app.post('/api/auth/rescue', async (c) => {
    const body = await readJson(c);
    const t = now();
    const ip = clientIp(c);
    c.header('Cache-Control', 'no-store');
    // 代碼是 256 位元的亂數，猜不到，所以這裡沒有失敗次數的限制。格式不對的不算雜湊、不查資料庫。
    if (typeof body.code !== 'string' || !SECRET.test(body.code)) return invalid(c);
    const codeHash = await hashToken(body.code);
    const link = await db.get(
      `SELECT r.id, r.participant_id, r.expires_at, r.used_at, p.name, p.kind, p.status, p.is_admin, c.username
         FROM rescue_links r JOIN participants p ON p.id = r.participant_id LEFT JOIN credentials c ON c.participant_id = p.id
        WHERE r.token_hash = ?`,
      [codeHash],
    );
    if (!link || link.used_at !== null || link.expires_at <= t || link.kind !== 'human' || link.status !== 'active' || link.is_admin !== 1) return invalid(c);

    // 救援登入算是驗證過（authAt），而且不等第二因子：它就是用來在遺失驗證器時進來的。
    const device = await prepareDevice({ t, lifetime, label: deviceLabel(c.req.header('User-Agent')), passwordResetUntil: t + RESCUE_PASSWORD_WINDOW_MS });
    const memberId = link.participant_id;
    // 第一個敘述只有在連結仍然有效、那個人仍然是啟用中的管理員時才建立裝置（條件在 SQL 裡，理由同 invites.js）；
    // 後面每個敘述都以「這台裝置建立了」為條件。同時送來的 20 個請求只有一個建得出來。
    const [created] = await db.batch([
      {
        sql: `INSERT INTO devices (id, participant_id, token_hash, label, created_at, last_used_at, expires_at, auth_at, pwd_reset_until)
              SELECT ?, p.id, ?, ?, ?, ?, ?, ?, ?
                FROM rescue_links r JOIN participants p ON p.id = r.participant_id
               WHERE r.id = ? AND r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > ?
                 AND p.kind = 'human' AND p.status = 'active' AND p.is_admin = 1`,
        params: [device.deviceId, device.tokenHash, device.label, t, t, device.expiresAt, device.authAt, device.passwordResetUntil, link.id, codeHash, t],
      },
      { sql: 'UPDATE rescue_links SET used_at = ?, used_device = ? WHERE id = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM devices WHERE id = ?)', params: [t, device.deviceId, link.id, device.deviceId] },
      // 其他還沒用掉的救援連結一起作廢。
      { sql: 'DELETE FROM rescue_links WHERE participant_id = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM devices WHERE id = ?)', params: [memberId, device.deviceId] },
      // 需要救援，通常代表不確定現在是誰拿著這個帳號的登入：其他裝置全部登出，未領走的配對作廢。
      {
        sql: 'UPDATE devices SET revoked_at = ? WHERE participant_id = ? AND id <> ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM devices WHERE id = ?)',
        params: [t, memberId, device.deviceId, device.deviceId],
      },
      { sql: 'DELETE FROM pair_codes WHERE participant_id = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM devices WHERE id = ?)', params: [memberId, device.deviceId] },
      auditStatement('rescue.use', { at: t, actorId: memberId, target: link.id, ip, result: 'ok', detail: `device ${device.deviceId}, second factor skipped, other devices logged out` }, ifDeviceExists(device.deviceId)),
      ...newDeviceFollowUps(device, { participantId: memberId, ip, via: 'rescue' }),
      deviceNoticeStatement('rescue.use', { deviceId: device.deviceId, at: t, detail: { deviceId: device.deviceId, ip } }),
    ]);
    if (created.changes !== 1) return invalid(c);
    return c.json({
      ...loginResponse(device, { id: memberId, name: link.name, isAdmin: true, mustChangeCredentials: link.username === RESERVED_USERNAME }),
      // 到這個時間之前，PUT /api/me/password 可以不帶舊密碼。
      passwordResetUntil: device.passwordResetUntil,
    });
  });
}
