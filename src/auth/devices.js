// 裝置登入：人類每登入一台裝置就有一組 dv_ 開頭的 Token。這個檔案管它的發放、期限、清單與登出。
//
// 兩個期限（SECURITY-REVIEW 的 S-06），兩個都過了才算有效：
//   閒置期限  HUMAN_TOKEN_TTL_HOURS（預設 720 小時＝30 天）沒有用就失效。使用中會往後延。
//   絕對期限  HUMAN_TOKEN_MAX_DAYS（預設 90 天）從登入那一刻起算，到期一定要重新登入。
// 只有閒置期限的話，被偷走的 Token 只要一直有人用就永遠有效。
//
// 資料表的欄位：created_at 是絕對期限的起點；expires_at 是閒置期限的終點，認證時順手往後延
// （見 authenticate.js 的 touchDevice）；revoked_at 有值就是登出了。
import { auditStatement } from '../audit.js';
import { ApiError } from '../errors.js';
import { deviceNoticeStatement } from '../notices.js';
import { TOTP_PENDING_TTL_MS, requireHuman } from './authenticate.js';
import { TOKEN_PREFIX, hashToken, newToken, randId } from './tokens.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** 從設定算出兩個期限（毫秒）。 */
export function deviceLifetime(config) {
  return Object.freeze({ idleMs: config.humanTokenTtlHours * HOUR_MS, maxAgeMs: config.humanTokenMaxDays * DAY_MS });
}

/**
 * 從 User-Agent 標頭猜出「瀏覽器 · 系統」，例如 'Chrome · macOS'。認不出來的部分留空。
 *
 * 這個字串會顯示在裝置清單與配對的確認畫面上。輸出只會是下面這幾個固定的字，
 * 標頭的原文不會被存下來或顯示出來：標頭是對方可以任意填的，原樣顯示等於讓未登入的人決定畫面上的文字。
 * 它仍然是對方自己報的，不能當成證據，只能當成提示。
 */
export function deviceLabel(userAgent) {
  if (typeof userAgent !== 'string') return '';
  const ua = userAgent.slice(0, 512);
  // 順序有意義：Edge 與 Opera 的標頭裡也有 Chrome，Chrome 的標頭裡也有 Safari。
  const browser = /\bEdg(?:e|A|iOS)?\//.test(ua)
    ? 'Edge'
    : /\bOPR\//.test(ua)
      ? 'Opera'
      : /\b(?:Firefox|FxiOS)\//.test(ua)
        ? 'Firefox'
        : /\b(?:Chrome|CriOS)\//.test(ua)
          ? 'Chrome'
          : /\bSafari\//.test(ua)
            ? 'Safari'
            : '';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux|X11/.test(ua)
            ? 'Linux'
            : '';
  return [browser, os].filter(Boolean).join(' · ');
}

/**
 * 產生一組新的裝置登入。只是算出值，還沒有寫進資料庫。
 * token 是原文，只會出現在回給用戶端的那一個回應裡；資料庫只存 tokenHash。
 */
export async function prepareDevice({ t, lifetime, label = '', authAt = t, totpPending = false, passwordResetUntil = 0 }) {
  const token = newToken(TOKEN_PREFIX.device);
  const absoluteExpiresAt = t + lifetime.maxAgeMs;
  return {
    token,
    tokenHash: await hashToken(token),
    deviceId: randId('dev'),
    label,
    createdAt: t,
    // 還沒通過第二因子的登入只有很短的固定期限（見 authenticate.js）；通過之後才換成一般的閒置期限。
    expiresAt: totpPending ? t + TOTP_PENDING_TTL_MS : Math.min(t + lifetime.idleMs, absoluteExpiresAt),
    absoluteExpiresAt,
    // 這次登入有沒有驗證密碼或第二因子（requireRecentAuth() 看這個）。還在等第二因子的不算。
    authAt: totpPending ? 0 : authAt,
    totpPending,
    passwordResetUntil,
  };
}

/**
 * 每一次發出新的裝置登入都要跟著寫的兩筆：稽核紀錄 device.new，以及給本人的安全通知。
 * 兩筆都以「這台裝置真的建立了」為條件，所以可以放在有條件的 INSERT 後面。
 *
 * @param {object} device prepareDevice() 的結果
 * @param {object} context
 * @param {string} context.participantId 這台裝置的主人
 * @param {string} context.ip   這次登入的來源
 * @param {'password'|'invite'|'pair'|'rescue'} context.via 用哪一種方式登入的
 */
export function newDeviceFollowUps(device, { participantId, ip, via }) {
  const { deviceId, createdAt: at, label } = device;
  return [
    // 條件裡同時比對成員：裝置屬於誰由建立它的那個敘述決定，這裡只是照著寫，對不上就不寫。
    auditStatement(
      'device.new',
      { at, actorId: participantId, target: deviceId, ip, result: 'ok', detail: `via ${via}` },
      { sql: 'EXISTS (SELECT 1 FROM devices WHERE id = ? AND participant_id = ?)', params: [deviceId, participantId] },
    ),
    deviceNoticeStatement('device.new', { deviceId, at, detail: { deviceId, label, ip, via } }),
  ];
}

/**
 * 替一位成員發裝置登入要執行的敘述（放進 db.batch()）：建立裝置、稽核紀錄、通知。
 * 成員必須是啟用中的人類才建立，條件寫在 SQL 裡：同一個交易前面的敘述可能是有條件地建立這位成員
 * （用邀請），而且成員可能在「驗完密碼」與「寫入」之間被停用。
 * 回傳的第一個敘述的 changes 是 1 才代表裝置建立了。
 */
export function issueDeviceStatements(device, { participantId, ip, via }) {
  return [
    {
      sql: `INSERT INTO devices (id, participant_id, token_hash, label, created_at, last_used_at, expires_at, auth_at, totp_pending)
            SELECT ?, id, ?, ?, ?, ?, ?, ?, ? FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'`,
      params: [device.deviceId, device.tokenHash, device.label, device.createdAt, device.createdAt, device.expiresAt, device.authAt, device.totpPending ? 1 : 0, participantId],
    },
    ...newDeviceFollowUps(device, { participantId, ip, via }),
  ];
}

/** 登入成功的回應本文。三種登入方式（密碼、邀請、配對）回的欄位相同。 */
export function loginResponse(device, member) {
  return {
    token: device.token,
    // 閒置期限的終點：到這個時間都沒有再用就失效。使用中會往後延，但不會超過 absoluteExpiresAt。
    expiresAt: device.expiresAt,
    absoluteExpiresAt: device.absoluteExpiresAt,
    member: { id: member.id, name: member.name, isAdmin: member.isAdmin },
    mustChangeCredentials: member.mustChangeCredentials,
    // true：這組登入只通過了密碼。在 POST /api/auth/totp 送出代碼之前，其他 API 都回 403 SECOND_FACTOR_REQUIRED。
    totpRequired: device.totpPending,
  };
}

const DEVICE_ID = /^dev_[A-Za-z0-9_-]{22}$/;

export function register(app, deps) {
  const { db, config, clientIp, now = Date.now } = deps;
  const { idleMs, maxAgeMs } = deviceLifetime(config);

  // 登出一台裝置。條件裡有 participant_id：別人的裝置和不存在的裝置一樣改不到任何一列。
  // 稽核紀錄和登出在同一個交易裡，而且排在前面，條件和登出的 UPDATE 相同（這一台是我的、還沒登出）：
  // 排在後面的話，條件只能寫「這一台已經登出了」，重複送來的請求也會符合，就多寫一筆。
  //
  // 登出的同時，把這位成員「已確認、還沒被領走」的配對全部作廢。登出常常是「我剛剛好像確認了不該確認的東西」
  // 或「這組登入被偷了」的反應；不作廢的話，對方在配對到期之前（5 分鐘）仍然領得到一組新的登入，登出就白做了。
  // 作廢的是這位成員的全部，不只是被登出的那一台確認的：使用者不一定記得是用哪一台確認的。
  // 代價是正在進行的正常配對也要重來一次。
  async function revoke(c, me, deviceId, detail) {
    const t = now();
    const [, , revoked] = await db.batch([
      auditStatement(
        'device.logout',
        { at: t, actorId: me.id, target: deviceId, ip: clientIp(c), result: 'ok', detail },
        { sql: 'EXISTS (SELECT 1 FROM devices WHERE id = ? AND participant_id = ? AND revoked_at IS NULL)', params: [deviceId, me.id] },
      ),
      {
        sql: `DELETE FROM pair_codes
               WHERE participant_id = ? AND used_at IS NULL
                 AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND participant_id = ? AND revoked_at IS NULL)`,
        params: [me.id, deviceId, me.id],
      },
      { sql: 'UPDATE devices SET revoked_at = ? WHERE id = ? AND participant_id = ? AND revoked_at IS NULL', params: [t, deviceId, me.id] },
    ]);
    return revoked.changes === 1;
  }

  // 自己還有效的裝置。還在等第二因子的不列（它還不算登入，十分鐘內沒完成就失效）。已登出、已過期的也不列：它們已經不能用了，留在清單上只會讓人看不出哪幾台要處理。
  app.get('/api/devices', async (c) => {
    const me = requireHuman(c);
    const t = now();
    const rows = await db.all(
      `SELECT id, label, created_at, last_used_at, expires_at FROM devices
        WHERE participant_id = ? AND revoked_at IS NULL AND totp_pending = 0 AND expires_at > ? AND max(last_used_at, created_at) > ? AND created_at > ?
        ORDER BY created_at DESC, id`,
      [me.id, t, t - idleMs, t - maxAgeMs],
    );
    return c.json({
      devices: rows.map((r) => ({
        id: r.id,
        label: r.label,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
        // 和認證時的判斷一致：存下來的 expires_at、用現在的設定算的閒置期限、絕對期限，三個取最早的。
        expiresAt: Math.min(r.expires_at, Math.max(r.last_used_at, r.created_at) + idleMs, r.created_at + maxAgeMs),
        absoluteExpiresAt: r.created_at + maxAgeMs,
        current: r.id === me.deviceId,
      })),
    });
  });

  // 從一台裝置登出另一台（也可以是現在這一台）。
  app.post('/api/devices/:id/logout', async (c) => {
    const me = requireHuman(c);
    const id = c.req.param('id');
    // 不是自己的、不存在的、已經登出的：同一個 404，分不出別人有沒有這個 ID 的裝置。
    if (!DEVICE_ID.test(id) || !(await revoke(c, me, id, id === me.deviceId ? 'this device' : 'another device'))) {
      throw new ApiError(404, 'NOT_FOUND', 'No such device');
    }
    return c.json({ ok: true });
  });

  // 登出現在這一台。Token 存在資料庫，所以登出是立刻生效的：下一個請求就查不到有效的裝置。
  app.post('/api/auth/logout', async (c) => {
    const me = requireHuman(c);
    await revoke(c, me, me.deviceId, 'this device');
    return c.json({ ok: true });
  });
}
