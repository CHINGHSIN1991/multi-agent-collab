// 帳號密碼登入。邀請在 invites.js，配對在 pairing.js，救援在 rescue.js，第二因子在 totp.js，發裝置登入在 devices.js。
import { auditStatement, ifDeviceExists } from '../audit.js';
import { errorResponse, ApiError } from '../errors.js';
import { readJson } from '../http.js';
import { deviceLabel, deviceLifetime, issueDeviceStatements, loginResponse, prepareDevice } from './devices.js';
import { createLoginThrottle } from './login-throttle.js';
import { HasherBusyError, PASSWORD_MAX_UNITS, RESERVED_USERNAME, normalizeUsername } from './password.js';

/** 雜湊在排隊的太多了：請用戶端晚一點再試，不讓請求無限累積。 */
export function busyResponse(c) {
  c.header('Retry-After', '5');
  return errorResponse(c, 503, 'BUSY', 'The server is busy, try again shortly');
}

export function register(app, deps) {
  const { db, config, passwords, clientIp, logger = console, now = Date.now } = deps;
  const { hasher } = passwords;
  const throttle = deps.loginThrottle ?? createLoginThrottle({ db, ipLimit: config.authFailLimit });
  const lifetime = deviceLifetime(config);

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
      `SELECT c.participant_id, c.pwd_hash, p.kind, p.status, p.name, p.is_admin,
              (SELECT 1 FROM totp t WHERE t.participant_id = p.id AND t.enabled_at IS NOT NULL) AS totp_enabled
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
    // 啟用了第二因子的人：密碼對了只是第一步。發出去的登入標記成「還在等第二因子」，
    // 在 POST /api/auth/totp 通過之前，它除了送代碼與登出以外什麼都不能做（credentials.js 的 sessionGate），十分鐘沒完成就失效。
    const totpPending = row.totp_enabled === 1;
    const device = await prepareDevice({ t, lifetime, label: deviceLabel(c.req.header('User-Agent')), totpPending });
    const results = await db.batch([
      // 裝置放第一個：它的 changes 用來確認真的建立了。成員在驗完密碼之後才被停用的話，這裡建不出來。
      ...issueDeviceStatements(device, { participantId: row.participant_id, ip, via: 'password' }),
      // 後面每一個敘述都以「裝置建立了」為條件：裝置沒建出來就是登入失敗，節流的計數不能歸零，雜湊也不換。
      ...throttle.successStatements({ username, ip, deviceId: device.deviceId }),
      // 條件裡帶舊的雜湊：同時有人改了密碼的話，不要用這次算的蓋掉它。
      ...(rehashed
        ? [
            {
              sql: 'UPDATE credentials SET pwd_hash = ?, updated_at = ? WHERE participant_id = ? AND pwd_hash = ? AND EXISTS (SELECT 1 FROM devices WHERE id = ?)',
              params: [rehashed, t, row.participant_id, row.pwd_hash, device.deviceId],
            },
          ]
        : []),
      // 還在等第二因子的不算登入成功：login.ok 等通過第二因子時才寫（totp.js）。這裡記的是「密碼那一步過了」。
      totpPending
        ? auditStatement('totp.verify', { at: t, actorId: row.participant_id, target: device.deviceId, ip, result: 'ok', detail: 'password accepted, second factor pending' }, ifDeviceExists(device.deviceId))
        : auditStatement('login.ok', { at: t, actorId: row.participant_id, target: username, ip, result: 'ok', detail: `device ${device.deviceId}` }, ifDeviceExists(device.deviceId)),
    ]);
    if (results[0].changes !== 1) {
      // 和第 3 步的「帳號被停用」是同一件事，只是發生在驗完密碼之後：一樣留一筆失敗的紀錄。
      await db.run(...statementArgs(auditStatement('login.fail', { at: t, target: username, ip, result: 'fail', detail: 'account_disabled' })));
      return invalid(c);
    }

    return c.json(
      loginResponse(device, { id: row.participant_id, name: row.name, isAdmin: row.is_admin === 1, mustChangeCredentials: username === RESERVED_USERNAME }),
    );
  });
}

const statementArgs = ({ sql, params }) => [sql, params];
