// 配對：讓一台還沒登入的新裝置，靠一台已登入的裝置登入同一個帳號。
//
// 流程和 SPEC 相反（SECURITY-REVIEW 的 S-07）。SPEC 是已登入的裝置產生 6 位數、新裝置輸入，
// 所以「猜代碼」的端點不需要登入，還得靠「全站錯 5 次就作廢所有配對碼」來擋，結果任何人都能讓全站不能配對。
// 這裡是：
//   1. 新裝置  POST /api/auth/pair/start        拿到配對 ID（密鑰，自己留著）與 8 碼顯示碼（顯示在畫面上）
//   2. 已登入  POST /api/devices/pair/confirm   輸入顯示碼 → 先看到新裝置的資訊 → 再送一次才綁定
//   3. 新裝置  POST /api/auth/pair/claim        拿配對 ID 來問；已確認就領到裝置登入，只能領一次
// 輸入代碼的是已登入的那一方，所以未登入的人沒有任何端點可以猜顯示碼。
//
// 換了設計，攻擊者的做法也跟著換：
//   * 預先佔位：大量呼叫 start，等某個人打錯顯示碼時剛好打成攻擊者的那一組。
//     擋法：顯示碼有 31^8 種；同時存在的配對每個 IP 最多 3 筆、全站最多 200 筆。機率的計算在 docs/threat-model.md。
//   * 釣魚：攻擊者自己發起配對，再騙受害者替他輸入代碼。
//     擋法只有確認畫面：綁定之前一定先回傳新裝置的瀏覽器、IP、發起時間，由人判斷。無法完全消除。
import { auditStatement } from '../audit.js';
import { ApiError, errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { requireHuman, requireRecentAuth } from './authenticate.js';
import { deviceLabel, deviceLifetime, loginResponse, newDeviceFollowUps, prepareDevice } from './devices.js';
import { releaseStatement, reserveFixedWindow } from './login-throttle.js';
import { RESERVED_USERNAME } from './password.js';
import { DISPLAY_ALPHABET, PAIR_CODE_LENGTH, hashToken, newPairCode, newSecret, randId } from './tokens.js';

export const PAIRING = Object.freeze({
  /** 一筆配對從發起到領走的期限。 */
  ttlMs: 5 * 60_000,
  /** 同一個 IP 同時最多幾筆還沒完成的配對。 */
  perIp: 3,
  /** 全站同時最多幾筆還沒完成的配對。 */
  global: 200,
  /** 每位成員在一個視窗內可以輸入幾次錯的顯示碼。 */
  confirmFails: 5,
  confirmWindowMs: 5 * 60_000,
  /** 確認（綁定）之前，要在這幾分鐘內驗證過密碼或第二因子。 */
  confirmReauthMinutes: 15,
});

const SECRET = /^[A-Za-z0-9_-]{43}$/;
const PAIR_ROW_ID = /^pair_[A-Za-z0-9_-]{22}$/;
const DISPLAY_CODE = new RegExp(`^[${DISPLAY_ALPHABET}]{${PAIR_CODE_LENGTH}}$`);

/** 'K7QM2XWD' → 'K7QM-2XWD'，給人看的寫法。 */
export const formatPairCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

/**
 * 使用者輸入的顯示碼 → 資料庫裡的寫法。大小寫、空白、連字號都不計較；其餘不合規則的回 null。
 * 字元表裡沒有 0、O、1、I、L，所以打了這些字的一定不對，不用查資料庫。
 */
export function normalizePairCode(value) {
  if (typeof value !== 'string' || value.length > 32) return null;
  const code = value.replace(/[\s-]/g, '').toUpperCase();
  return DISPLAY_CODE.test(code) ? code : null;
}

// 「還沒完成」：還沒被領走、也還沒過期。已確認但還沒領走的也算，它還佔著一組顯示碼。
// 兩個上限與「顯示碼沒有和現有的重複」都寫在同一個 INSERT 的條件裡：先數再寫的話，
// 同時到達的請求數到的都是舊的數字，全部都會寫進去。
// 參數：id、配對 ID 的雜湊、顯示碼、IP、標籤、建立時間、期限、IP、現在、每 IP 上限、現在、全站上限、顯示碼、現在
const START = `
  INSERT INTO pair_codes (id, pair_hash, code, ip, label, created_at, expires_at)
  SELECT ?, ?, ?, ?, ?, ?, ?
   WHERE (SELECT count(*) FROM pair_codes WHERE ip = ? AND used_at IS NULL AND expires_at > ?) < ?
     AND (SELECT count(*) FROM pair_codes WHERE used_at IS NULL AND expires_at > ?) < ?
     AND NOT EXISTS (SELECT 1 FROM pair_codes WHERE code = ? AND used_at IS NULL AND expires_at > ?)`;

// 新裝置的登入只有在「這筆配對已確認、還沒領走、還沒過期、確認的人仍然是啟用中的人類」時才建立。
// 成員是誰由資料庫裡那一列決定，不是由領取的請求指定。
// 參數：裝置 ID、Token 雜湊、建立時間、最後使用時間、閒置期限、配對的列 ID、配對 ID 的雜湊、現在
const CLAIM_DEVICE = `
  INSERT INTO devices (id, participant_id, token_hash, label, created_at, last_used_at, expires_at)
  SELECT ?, pc.participant_id, ?, pc.label, ?, ?, ?
    FROM pair_codes pc JOIN participants p ON p.id = pc.participant_id
   WHERE pc.id = ? AND pc.pair_hash = ? AND pc.confirmed_at IS NOT NULL AND pc.used_at IS NULL AND pc.expires_at > ?
     AND p.kind = 'human' AND p.status = 'active'`;

const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));

export function register(app, deps) {
  const { db, config, clientIp, now = Date.now } = deps;
  const settings = deps.pairing ?? PAIRING;
  const lifetime = deviceLifetime(config);
  const run = ({ sql, params }) => db.run(sql, params);

  // ── 1. 新裝置發起 ───────────────────────────────────────────────────────────

  app.post('/api/auth/pair/start', async (c) => {
    await readJson(c); // 目前沒有欄位，但本文仍然要是 JSON 物件，和其他 POST 一致
    const t = now();
    const ip = clientIp(c);
    c.header('Cache-Control', 'no-store');
    // 過期的配對已經沒有任何用處（領取時也會檢查期限），順手清掉，表的大小就不會超過上限太多。
    await db.run('DELETE FROM pair_codes WHERE expires_at <= ?', [t]);

    const id = randId('pair');
    const pairId = newSecret();
    const pairHash = await hashToken(pairId);
    const expiresAt = t + settings.ttlMs;
    // 標籤是從 User-Agent 猜的固定用字（見 devices.js 的 deviceLabel），不是標頭原文。
    const label = deviceLabel(c.req.header('User-Agent'));
    // 顯示碼和現有的重複時換一組再試。重複的機率極低，試三次都失敗就一定是撞到上限。
    for (let attempt = 0; attempt < 3; attempt++) {
      const code = newPairCode();
      const inserted = await db.run(START, [id, pairHash, code, ip, label, t, expiresAt, ip, t, settings.perIp, t, settings.global, code, t]);
      if (inserted.changes === 1) {
        // pairId 只出現在這個回應裡，新裝置自己留著，之後拿它來領登入。code 是要顯示在畫面上給人看的。
        return c.json({ pairId, code: formatPairCode(code), expiresAt }, 201);
      }
    }
    // 每個 IP 的上限與全站的上限回同一個回應。Retry-After 是「這個用戶端最早什麼時候有空位」：
    // 撞到的是自己 IP 的上限時，要等的是自己最早的那一筆過期，不是全站最早的那一筆（那一筆過期了，這個 IP 還是滿的）。
    const busy = await db.get(
      `SELECT (SELECT count(*) FROM pair_codes WHERE ip = ? AND used_at IS NULL AND expires_at > ?) AS mine,
              (SELECT min(expires_at) FROM pair_codes WHERE ip = ? AND used_at IS NULL AND expires_at > ?) AS mine_at,
              (SELECT min(expires_at) FROM pair_codes WHERE used_at IS NULL AND expires_at > ?) AS any_at`,
      [ip, t, ip, t, t],
    );
    const freeAt = (busy.mine >= settings.perIp ? busy.mine_at : busy.any_at) ?? t + settings.ttlMs;
    c.header('Retry-After', String(seconds(freeAt - t)));
    return errorResponse(c, 429, 'TOO_MANY_PAIRINGS', 'Too many pairings in progress, try again later');
  });

  // ── 2. 已登入的裝置確認 ─────────────────────────────────────────────────────

  // 兩段式，同一個端點：
  //   { code }      → 回傳新裝置的資訊（id、瀏覽器、IP、發起時間），什麼都不改
  //   { code, id }  → 綁定。id 是第一段回傳的值，所以綁定的一定是使用者看過資訊的那一筆
  // 兩段都要先佔用一次失敗額度再查：第一段本身就能用來試顯示碼對不對。
  app.post('/api/devices/pair/confirm', async (c) => {
    const me = requireHuman(c);
    const body = await readJson(c);
    const code = normalizePairCode(body.code);
    // 格式不對的代碼不可能存在，不算一次嘗試，也不查資料庫。
    if (code === null) throw new ApiError(400, 'INVALID_CODE', 'code must be the 8 characters shown on the new device');
    const binding = body.id !== undefined;
    if (binding && (typeof body.id !== 'string' || !PAIR_ROW_ID.test(body.id))) throw new ApiError(400, 'BAD_REQUEST', 'id must be the value returned by the first step');
    const t = now();
    const ip = clientIp(c);
    c.header('Cache-Control', 'no-store');
    // 綁定會發出一組新的裝置登入，絕對期限從頭算起。只要求「已登入」的話，偷到裝置登入的人可以
    // 自己發起、自己確認、自己領取，每 90 天換一台新的，絕對期限就形同虛設（SECURITY-REVIEW 的 S-06）。
    // 所以綁定之前要在最近幾分鐘內驗證過密碼或第二因子；只看資訊的那一步不用。
    if (binding) requireRecentAuth(me, settings.confirmReauthMinutes, t);

    // 失敗次數以成員為單位，存在資料庫：攻擊者打錯再多次，被限制的只有他自己，別人的配對不受影響。
    const failKey = `pair:${me.id}`;
    const window = await reserveFixedWindow(db, failKey, t, settings.confirmWindowMs);
    if (window.count > settings.confirmFails) {
      c.header('Retry-After', String(seconds(window.locked_until - t)));
      return errorResponse(c, 429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes, try again later');
    }
    const notFound = async () => {
      await run(auditStatement('pair.fail', { at: t, actorId: me.id, ip, result: 'fail', detail: binding ? 'bind' : 'lookup' }));
      return errorResponse(c, 404, 'PAIR_NOT_FOUND', 'No pairing with this code; check the code on the new device');
    };

    if (!binding) {
      const row = await db.get(
        'SELECT id, label, ip, created_at, expires_at FROM pair_codes WHERE code = ? AND confirmed_at IS NULL AND used_at IS NULL AND expires_at > ?',
        [code, t],
      );
      if (!row) return notFound();
      await run(releaseStatement(failKey)); // 找到了：把佔用的那一次還回去
      // 這些欄位就是確認畫面要顯示的內容。label 與 ip 都是新裝置那一端的，使用者要自己判斷是不是他的裝置。
      return c.json({ id: row.id, confirmed: false, device: { label: row.label, ip: row.ip, startedAt: row.created_at }, expiresAt: row.expires_at });
    }

    // 新裝置那一端的 IP 要記進稽核紀錄（配對的列過期就刪了，之後查不到）。先讀出來，寫入時再用和綁定相同的條件確認一次。
    const pending = await db.get('SELECT ip FROM pair_codes WHERE id = ? AND code = ? AND confirmed_at IS NULL AND used_at IS NULL AND expires_at > ?', [body.id, code, t]);
    // 稽核紀錄與「把佔用的那一次還回去」排在綁定之前，條件和綁定的 UPDATE 相同（理由見 devices.js 的 revoke）。
    const [, , bound] = await db.batch([
      auditStatement(
        'pair.confirm',
        { at: t, actorId: me.id, target: body.id, ip, result: 'ok', detail: `new device from ${pending?.ip ?? ''}` },
        { sql: 'EXISTS (SELECT 1 FROM pair_codes WHERE id = ? AND code = ? AND confirmed_at IS NULL AND used_at IS NULL AND expires_at > ?)', params: [body.id, code, t] },
      ),
      {
        sql: `UPDATE login_fails SET count = max(count - 1, 0)
               WHERE key = ? AND EXISTS (SELECT 1 FROM pair_codes WHERE id = ? AND code = ? AND confirmed_at IS NULL AND used_at IS NULL AND expires_at > ?)`,
        params: [failKey, body.id, code, t],
      },
      {
        sql: 'UPDATE pair_codes SET participant_id = ?, confirmed_at = ? WHERE id = ? AND code = ? AND confirmed_at IS NULL AND used_at IS NULL AND expires_at > ?',
        params: [me.id, t, body.id, code, t],
      },
    ]);
    if (bound.changes === 1) return c.json({ id: body.id, confirmed: true });
    // 沒有綁到：可能是同一個請求送了第二次（連按兩下、逾時後重送），第一次已經綁定了。
    // 這筆配對如果已經是我確認的、還沒過期，結果和第一次相同：回成功，把佔用的那一次還回去，不記成失敗。
    // 條件裡有 participant_id = 我：別人確認過的配對，對我來說仍然是「沒有這筆」。
    const mine = await db.get('SELECT 1 AS found FROM pair_codes WHERE id = ? AND code = ? AND participant_id = ? AND confirmed_at IS NOT NULL AND expires_at > ?', [
      body.id,
      code,
      me.id,
      t,
    ]);
    if (!mine) return notFound();
    await run(releaseStatement(failKey));
    return c.json({ id: body.id, confirmed: true });
  });

  // ── 3. 新裝置領取 ───────────────────────────────────────────────────────────

  // 配對 ID 不對、不存在、已過期、已領走：同一個 404，分不出這筆配對存不存在。
  const noSuchPairing = (c) => errorResponse(c, 404, 'PAIR_NOT_FOUND', 'No such pairing');

  app.post('/api/auth/pair/claim', async (c) => {
    const body = await readJson(c);
    const t = now();
    c.header('Cache-Control', 'no-store');
    // 配對 ID 是 256 位元的亂數，猜不到，所以這裡沒有失敗次數的限制。
    if (typeof body.pairId !== 'string' || !SECRET.test(body.pairId)) return noSuchPairing(c);
    const pairHash = await hashToken(body.pairId);
    const row = await db.get(
      `SELECT pc.id, pc.label, pc.expires_at, pc.confirmed_at, pc.used_at, p.id AS member_id, p.name, p.is_admin, c.username
         FROM pair_codes pc LEFT JOIN participants p ON p.id = pc.participant_id LEFT JOIN credentials c ON c.participant_id = p.id
        WHERE pc.pair_hash = ?`,
      [pairHash],
    );
    if (!row || row.used_at !== null || row.expires_at <= t) return noSuchPairing(c);
    // 還沒有人確認：新裝置繼續等，過幾秒再問一次。
    if (row.confirmed_at === null) return c.json({ status: 'pending', expiresAt: row.expires_at });

    // 「建立裝置」與「標記已領走」在同一個交易裡，條件寫在 SQL 裡（理由同 invites.js）：
    // 同時送來的兩個領取請求，只有先執行的那個建得出裝置。
    // authAt: 0 —— 配對來的裝置沒有驗證過密碼或第二因子。要做敏感操作（包括再替別的裝置確認配對）得自己驗一次。
    const device = await prepareDevice({ t, lifetime, label: row.label, authAt: 0 });
    const [created] = await db.batch([
      { sql: CLAIM_DEVICE, params: [device.deviceId, device.tokenHash, t, t, device.expiresAt, row.id, pairHash, t] },
      { sql: 'UPDATE pair_codes SET used_at = ? WHERE id = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM devices WHERE id = ?)', params: [t, row.id, device.deviceId] },
      ...newDeviceFollowUps(device, { participantId: row.member_id, ip: clientIp(c), via: 'pair' }),
    ]);
    if (created.changes !== 1) return noSuchPairing(c);
    return c.json({
      status: 'confirmed',
      ...loginResponse(device, { id: row.member_id, name: row.name, isAdmin: row.is_admin === 1, mustChangeCredentials: row.username === RESERVED_USERNAME }),
    });
  });
}
