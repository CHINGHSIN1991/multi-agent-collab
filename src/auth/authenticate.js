// 認證：拿著 Token 的請求 → 認出是哪位成員。
import { matchedRoutes } from 'hono/route';
import { ApiError, errorResponse } from '../errors.js';
import { RESERVED_USERNAME } from './password.js';
import { TOKEN_BODY_LENGTH, TOKEN_PREFIX, hashToken } from './tokens.js';

// 只收「Bearer、一個空白、一組格式正確的 Token」。認證方式的名稱不分大小寫（RFC 9110 §11.1）。
// 格式不對的值不會被拿去算雜湊或查資料庫；同一個標頭送兩次會被合併成「a, b」，也過不了這裡。
const BEARER = new RegExp(
  `^[Bb][Ee][Aa][Rr][Ee][Rr] ((?:${Object.values(TOKEN_PREFIX).join('|')})[A-Za-z0-9_-]{${TOKEN_BODY_LENGTH}})$`,
);

/**
 * 沒帶標頭、格式錯、Token 不存在、成員或所屬人類被停用、裝置已登出、閒置太久或超過絕對期限：全部回這一個回應，
 * 狀態碼、標頭、本文都相同，從外面分不出是哪一種。
 */
function unauthorized(c, code) {
  return errorResponse(c, 401, code); // WWW-Authenticate 由 errorResponse 加上
}

/**
 * 接下來會執行的那條路由，格式是「方法 樣式」，例如 'POST /api/auth/:method'；沒有就回 null。
 *
 * 用 Hono 自己的比對結果，不另外解析請求路徑：自己寫的第二套比對和路由器的看法只要有一點不同
 * （大小寫、結尾斜線、%2f），就會出現「中介層認為是公開路徑、路由器卻交給另一個 handler」的繞過。
 *
 * app.use() 註冊的中介層方法是 ALL，跳過它們，取後面第一條有明確方法的路由。
 * 所以 /api/* 底下的 handler 一律用 app.get()／app.post() 等註冊，不用 app.all()（test/authn.test.js 會檢查）。
 * HEAD 請求在 Hono 裡是以 GET 比對的，這裡拿到的方法也是 GET。
 */
export function upcomingRoute(c) {
  const routes = matchedRoutes(c);
  for (let i = c.req.routeIndex + 1; i < routes.length; i++) {
    if (routes[i].method !== 'ALL') return `${routes[i].method} ${routes[i].path}`;
  }
  return null;
}

/**
 * 只通過密碼那一步的登入可以存在多久。這段時間內它只能用來送第二因子的代碼（見 credentials.js 的 sessionGate）。
 */
export const TOTP_PENDING_TTL_MS = 10 * 60_000;

/** 裝置的 last_used_at 最多多久寫一次。每個請求都寫的話，讀取的請求也會變成資料庫寫入。 */
export const DEVICE_TOUCH_INTERVAL_MS = 60_000;

// 兩個查詢的欄位清單各寫一次，不抽成共用的字串再拼進去：SQL 裡不出現 ${（test/abuse/sql.test.js 會掃）。
async function findByDeviceToken(db, hash, now, lifetime) {
  const row = await db.get(
    `SELECT p.id, p.kind, p.name, p.code, p.role, p.role_key, p.status, p.is_admin, p.owner_id, d.id AS device_id, d.created_at, d.last_used_at, d.expires_at, d.revoked_at, d.auth_at, d.totp_pending, d.pwd_reset_until, c.username,
            (SELECT 1 FROM totp t WHERE t.participant_id = p.id AND t.enabled_at IS NOT NULL) AS totp_enabled
       FROM devices d JOIN participants p ON p.id = d.participant_id
       LEFT JOIN credentials c ON c.participant_id = p.id
      WHERE d.token_hash = ?`,
    [hash],
  );
  if (!row || row.kind !== 'human' || row.status !== 'active') return null;
  // 閒置期限：expires_at 是它的終點，使用中會往後延（touchDevice）。
  if (row.revoked_at !== null || row.expires_at <= now) return null;
  // 同一個期限再用現在的設定算一次。expires_at 是寫入當時的設定算的：出事之後把 HUMAN_TOKEN_TTL_HOURS 調短，
  // 已經閒置很久的裝置存著的終點還在很久以後，只看它的話，調短對這些裝置沒有作用。
  // last_used_at 最多晚 DEVICE_TOUCH_INTERVAL_MS 才寫，所以這裡最多早一分鐘判定閒置，和最短一小時的期限比可以忽略。
  // last_used_at 是 0 代表建立之後還沒有記錄過使用，從建立時間起算。
  if (Math.max(row.last_used_at, row.created_at) + lifetime.idleMs <= now) return null;
  // 絕對期限：直接從 created_at 算，不靠 expires_at。就算 expires_at 被延過頭，這一條照樣擋得住。
  if (row.created_at + lifetime.maxAgeMs <= now) return null;
  // 只通過密碼、還沒通過第二因子的登入：從建立起算的固定期限，用得再勤也不延長。
  if (row.totp_pending === 1) {
    if (row.created_at + TOTP_PENDING_TTL_MS <= now) return null;
  } else {
    await touchDevice(db, row, now, lifetime);
  }
  // 帳號還是 admin：用 ADMIN_PASSWORD 建立的初始帳號，還沒改過帳號與密碼（見 credentials.js）。
  return { row, authKind: 'device', deviceId: row.device_id, mustChangeCredentials: row.username === RESERVED_USERNAME };
}

/**
 * 記下「這台裝置剛剛用過」，並把閒置期限往後延。距離上次寫入不到 DEVICE_TOUCH_INTERVAL_MS 就不寫。
 * 新的終點是「現在＋閒置期限」，但不超過「建立時間＋絕對期限」：兩個值在同一個敘述裡取小的。
 * 條件 last_used_at <= ? 讓同時到達的幾個請求只有一個真的寫入，也讓時鐘倒退時不會把時間往回寫。
 */
async function touchDevice(db, row, now, lifetime) {
  if (now - row.last_used_at < DEVICE_TOUCH_INTERVAL_MS) return;
  await db.run('UPDATE devices SET last_used_at = ?, expires_at = min(?, created_at + ?) WHERE id = ? AND last_used_at <= ? AND revoked_at IS NULL', [
    now,
    now + lifetime.idleMs,
    lifetime.maxAgeMs,
    row.device_id,
    now - DEVICE_TOUCH_INTERVAL_MS,
  ]);
}

async function findByAiToken(db, hash, now) {
  // kind = 'ai'：人類那一列的 token_hash 即使有值也不能當 Bearer Token 用。
  const row = await db.get(
    `SELECT p.id, p.kind, p.name, p.code, p.role, p.role_key, p.status, p.is_admin, p.owner_id, p.token_expires_at, o.kind AS owner_kind, o.status AS owner_status
       FROM participants p JOIN participants o ON o.id = p.owner_id
      WHERE p.token_hash = ? AND p.kind = 'ai'`,
    [hash],
  );
  if (!row || row.status !== 'active') return null;
  if (row.owner_kind !== 'human' || row.owner_status !== 'active') return null;
  // 先確認成員與所屬人類都還有效才看期限：被停用的 AI 不會從回應得知自己的 Token 曾經有效。
  // token_expires_at 是 0 代表不會過期。
  if (row.token_expires_at !== 0 && row.token_expires_at <= now) return { expired: true };
  return { row: { ...row, auth_at: 0, totp_pending: 0, pwd_reset_until: 0, totp_enabled: null }, authKind: 'token', deviceId: null, mustChangeCredentials: false };
}

/**
 * 認證中介層。掛在 app.use('/api/*', …)，所有 API 路由之前。
 *
 * 預設拒絕：只有「接下來要執行的路由」列在 openRoutes 裡才不需要 Token。
 * 找不到路由的路徑（/api/nope）也回 401，未登入的人分不出哪些路徑存在。
 *
 * 通過後 c.set('me', 成員)。成員放在這個請求自己的 Context 上，不是模組層級的變數：
 * 伺服器同時處理很多請求，共用的「目前使用者」會被別的請求蓋掉。
 *
 * @param {object} options
 * @param {object} options.db
 * @param {readonly string[]} options.openRoutes  '方法 樣式' 的清單
 * @param {{ idleMs: number, maxAgeMs: number }} options.deviceLifetime 裝置登入的閒置期限與絕對期限（devices.js 的 deviceLifetime()）
 * @param {() => number} [options.now]
 */
export function authenticate({ db, openRoutes, deviceLifetime, now = Date.now }) {
  // 沒有預設值：漏傳的話絕對期限會變成 NaN，所有比較都是 false，等於沒有期限。
  if (!Number.isSafeInteger(deviceLifetime?.idleMs) || !Number.isSafeInteger(deviceLifetime?.maxAgeMs)) {
    throw new TypeError('authenticate: deviceLifetime is required');
  }
  const open = new Set(openRoutes);

  return async function authenticateRequest(c, next) {
    const route = upcomingRoute(c);
    if (route !== null && open.has(route)) return next();

    // 只讀 Authorization 標頭。不讀網址上的 ?token=（會留在日誌、瀏覽紀錄、Referer 裡），不讀 cookie。
    const token = BEARER.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!token) return unauthorized(c);

    // 用雜湊當查詢條件。比對的是雜湊值而不是 Token 原文，回應時間洩漏不了原文，不需要另外做定時比對。
    const hash = await hashToken(token);
    const t = now();
    const found = token.startsWith(TOKEN_PREFIX.device) ? await findByDeviceToken(db, hash, t, deviceLifetime) : await findByAiToken(db, hash, t);
    if (!found) return unauthorized(c);
    if (found.expired) return unauthorized(c, 'TOKEN_EXPIRED');

    const { row } = found;
    c.set(
      'me',
      Object.freeze({
        id: row.id,
        kind: row.kind,
        name: row.name,
        code: row.code,
        role: row.role,
        roleKey: row.role_key,
        isAdmin: row.is_admin === 1,
        ownerId: row.owner_id,
        authKind: found.authKind, // 'device'（人類的裝置登入）或 'token'（AI Token）
        deviceId: found.deviceId,
        mustChangeCredentials: found.mustChangeCredentials,
        // 以下四項只對人類的裝置登入有意義（AI 的都是 0／false）。
        authAt: row.auth_at, // 這台裝置最後一次驗證密碼或第二因子的時間，requireRecentAuth() 用
        totpPending: row.totp_pending === 1, // 只通過了密碼，還沒通過第二因子
        totpEnabled: row.totp_enabled === 1,
        passwordResetUntil: row.pwd_reset_until, // 救援登入後，到這個時間之前可以不帶舊密碼設新密碼
      }),
    );
    return next();
  };
}

/** 取得已認證的成員。在公開路由上呼叫（沒有 me）會回 401，而不是讓 handler 拿到 undefined。 */
export function requireMember(c) {
  const me = c.get('me');
  if (!me) throw new ApiError(401, 'UNAUTHORIZED');
  return me;
}

/** 只有人類能做的操作。不符就丟 403 HUMAN_ONLY。 */
export function requireHuman(c) {
  const me = requireMember(c);
  if (me.kind !== 'human') throw new ApiError(403, 'HUMAN_ONLY', 'Only a human member can do this');
  return me;
}

/** 只有群組管理員能做的操作。不符就丟 403 ADMIN_ONLY。 */
export function requireAdmin(c) {
  const me = requireHuman(c);
  if (!me.isAdmin) throw new ApiError(403, 'ADMIN_ONLY', 'Only the group admin can do this');
  return me;
}

/**
 * 敏感操作要有第二因子的管理員才能做（SECURITY-REVIEW 的 S-06）。還沒啟用 TOTP 的管理員回 403 TOTP_SETUP_REQUIRED。
 * 管理員的密碼外洩時，沒有第二因子的話，對方直接就是管理員。
 */
export function requireAdminTotp(c) {
  const me = requireAdmin(c);
  if (!me.totpEnabled) throw new ApiError(403, 'TOTP_SETUP_REQUIRED', 'The admin must enable two-factor authentication first');
  return me;
}

/**
 * 重新驗證（step-up）：這台裝置在最近 minutes 分鐘內驗證過密碼或第二因子才放行，否則丟 403 REAUTH_REQUIRED。
 * 登入狀態不等於可以做任何事：裝置登入可以放 90 天，而它可能是被偷走的。
 *
 * 什麼算「驗證過」（都記在 devices.auth_at）：
 *   * 沒有啟用 TOTP 的成員：用密碼登入、用邀請設定密碼、POST /api/auth/reauth 再輸入一次密碼。
 *   * 啟用了 TOTP 的成員：只有通過 TOTP 或備用碼（POST /api/auth/totp）。密碼不算——
 *     否則偷到裝置登入又知道密碼的人，可以用密碼把第二因子關掉。
 *   * 救援登入算（它本來就是用來在遺失驗證器時進來的）。配對來的裝置不算，要自己驗一次。
 * 回應裡的 method 告訴用戶端該請使用者輸入什麼。
 *
 * @param {object} me 已認證的成員
 * @param {number} minutes
 * @param {number} t 現在的時間
 */
export function requireRecentAuth(me, minutes, t) {
  if (me.authKind === 'device' && me.authAt > 0 && me.authAt > t - minutes * 60_000 && me.authAt <= t) return;
  throw new ApiError(403, 'REAUTH_REQUIRED', 'Confirm your identity again to do this', { method: me.totpEnabled ? 'totp' : 'password', maxAgeMinutes: minutes });
}
