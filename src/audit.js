// 稽核紀錄（SECURITY-REVIEW 的 S-15）：誰、在什麼時候、從哪裡、對誰、做了什麼、成功與否。
//
// 它和一般日誌不同：一般日誌給除錯用，可以輪替、可以丟；稽核紀錄要完整、不能改、查得到。
//   * 只增不改：資料表上有擋 UPDATE 與 DELETE 的觸發器（src/schema.sql）。
//   * 每一筆都經過這個檔案的 auditStatement()：事件名稱要在清單裡，內容不能長得像憑證。
//   * 和它記錄的那件事寫在同一個交易裡：事情做了就一定有紀錄，沒做成就沒有。
//   * 保留多久：全部留著，不刪。觸發器連這個程式自己都擋，所以沒有「過期就刪」的排程；
//     一筆大約 150 個位元組，被節流擋下的登入不寫，所以成長的速度有上限（見 docs/audit.md）。
import { requireAdmin } from './auth/authenticate.js';
import { ApiError } from './errors.js';

/**
 * 事件清單。新增功能時把事件補進來；不在清單裡的名稱寫不進去（auditStatement 會丟錯）。
 * 命名是「對象.動作」。成功與失敗用 result 欄位分，不另外取名字（login.ok／login.fail 是沿用下來的例外）。
 */
export const AUDIT_EVENTS = Object.freeze([
  // 登入
  'login.ok',
  'login.fail',
  'totp.verify', // 登入的第二步，或重新驗證時輸入代碼
  'reauth', // 用密碼重新驗證
  // 裝置
  'device.new',
  'device.logout',
  'pair.confirm',
  'pair.fail',
  // 憑證
  'password.change',
  'totp.enable',
  'totp.disable',
  'rescue.create', // 主機上的救援腳本產生了連結
  'rescue.use',
  // 新站
  'setup.first_admin',
  'setup.admin_from_env',
  // 邀請
  'invite.create',
  'invite.regenerate',
  'invite.cancel',
  'invite.use',
  // 之後的功能會用到（成員管理）
  'admin.transfer',
  'member.disable',
]);
const EVENTS = new Set(AUDIT_EVENTS);

export const AUDIT_DETAIL_MAX = 200;

// 長得像憑證的內容。稽核紀錄的讀取權限比憑證寬（管理員查得到、備份裡也有），所以原文不能進來。
// 樣式故意訂得窄：誤判會讓正常的請求變成 500。識別碼（前綴加 22 個字元）、IP、帳號（最長 30 個字）都不會符合。
const IDENTIFIER = /(?<![A-Za-z0-9_-])[a-z]{1,8}_[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;
const SECRET_SHAPES = [
  [/[A-Za-z0-9_-]{32,}/, 'a long random string (token, code or hash)'],
  [/scrypt\$/, 'a password hash'],
  [/otpauth:/i, 'a TOTP setup URL'],
  [/(?<![A-Za-z0-9])[A-Z2-7]{16,}(?![A-Za-z0-9])/, 'a base32 secret'],
  // 只檢查 detail，不檢查 target：target 會放帳號，而帳號裡有六個數字很平常（員工編號）。
  [/(?<!\d)\d{6}(?!\d)/, 'a one-time code', 'detail-only'],
  [/(?<![A-Za-z0-9])[A-HJKMNP-Z2-9]{4,5}-[A-HJKMNP-Z2-9]{4,5}(?![A-Za-z0-9])/, 'a pairing or backup code'],
];

/**
 * 檢查一段要寫進稽核紀錄的文字不像憑證，像就丟錯。回傳原本的文字。
 * 這是最後一道：呼叫端本來就不該把 Token、密碼、代碼傳進來。它抓的是「之後有人不小心傳了」。
 * 密碼沒有固定的樣子，這裡認不出來；靠的是 detail 只放程式自己寫的固定字串與識別碼，不放使用者輸入的內容。
 */
export function assertNoSecrets(text, field = 'detail') {
  if (typeof text !== 'string') throw new TypeError(`audit: ${field} must be a string`);
  // 識別碼（randId()：前綴、底線、22 個亂數字元）先拿掉再檢查。它們不是憑證，但亂數裡偶爾會剛好出現
  // 六個連續的數字或一長串大寫字母；不拿掉的話，每幾千個請求就有一個因為誤判變成 500。
  const rest = text.replace(IDENTIFIER, ' ');
  for (const [shape, what, scope] of SECRET_SHAPES) {
    if (scope === 'detail-only' && field !== 'detail') continue;
    // 訊息裡不放內容本身：這個錯誤會進日誌。
    if (shape.test(rest)) throw new TypeError(`audit: ${field} looks like ${what}; credentials must not be written to the audit log`);
  }
  return text;
}

const INSERT = 'INSERT INTO audit_log (at, event, actor_id, target, ip, result, detail) VALUES (?, ?, ?, ?, ?, ?, ?)';
const INSERT_WHEN = 'INSERT INTO audit_log (at, event, actor_id, target, ip, result, detail) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ';

/**
 * 回傳寫一筆稽核紀錄的敘述，放進 db.batch() 或交給 db.run()。
 * 回傳敘述而不是自己寫入，是為了讓它能和它記錄的那件事在同一個交易裡。
 *
 * @param {string} event   AUDIT_EVENTS 裡的名稱
 * @param {object} fields
 * @param {number} fields.at
 * @param {string|null} [fields.actorId] 操作者；未登入時是 null
 * @param {string|null} [fields.target]  被操作的對象：帳號或識別碼。不放使用者隨手輸入的字串（有人會把密碼打在帳號欄）
 * @param {string} [fields.ip]
 * @param {'ok'|'fail'} fields.result
 * @param {string} [fields.detail] 程式自己寫的固定字串與識別碼。不得含 Token、密碼、代碼的原文
 * @param {{ sql: string, params: unknown[] }} [when] 有給的話，條件成立才寫入。
 *        batch 不是互動式交易，中途不能用程式判斷，所以「同一個交易裡前面那一步有沒有成功」要寫成 SQL 的條件。
 *        sql 是呼叫端寫死在程式裡的一段條件（例如 'EXISTS (SELECT 1 FROM devices WHERE id = ?)'），值一樣只能走 params。
 *        這是整個程式唯一把兩段 SQL 接起來的地方；接的是兩段寫死的文字，不是值。
 */
export function auditStatement(event, { at, actorId = null, target = null, ip = '', result, detail = '' }, when) {
  if (!EVENTS.has(event)) throw new TypeError(`audit: unknown event ${JSON.stringify(event)}; add it to AUDIT_EVENTS first`);
  if (result !== 'ok' && result !== 'fail') throw new TypeError('audit: result must be "ok" or "fail"');
  if (!Number.isSafeInteger(at) || at <= 0) throw new TypeError('audit: at must be a timestamp');
  if (typeof ip !== 'string') throw new TypeError('audit: ip must be a string');
  assertNoSecrets(detail);
  if (detail.length > AUDIT_DETAIL_MAX) throw new TypeError('audit: detail is too long');
  if (target !== null) assertNoSecrets(target, 'target');
  if (actorId !== null && typeof actorId !== 'string') throw new TypeError('audit: actorId must be a string or null');
  const params = [at, event, actorId, target, ip, result, detail];
  if (when === undefined) return { sql: INSERT, params };
  if (typeof when?.sql !== 'string' || !Array.isArray(when.params)) throw new TypeError('audit: when must be { sql, params }');
  return { sql: INSERT_WHEN + when.sql, params: [...params, ...when.params] };
}

/** 常用的條件：這台裝置存在才寫。用在「同一個交易裡，前面的敘述有條件地建立了裝置」的流程。 */
export const ifDeviceExists = (deviceId) => ({ sql: 'EXISTS (SELECT 1 FROM devices WHERE id = ?)', params: [deviceId] });

// ── 查詢 ────────────────────────────────────────────────────────────────────

export const AUDIT_PAGE_DEFAULT = 50;
export const AUDIT_PAGE_MAX = 200;

const MEMBER_ID = /^p_[A-Za-z0-9_-]{22}$/;
const INTEGER = /^\d{1,16}$/;

function readInteger(c, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = c.req.query(name);
  if (raw === undefined) return null;
  const value = INTEGER.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new ApiError(400, 'BAD_REQUEST', `${name} is not valid`);
  return value;
}

export function register(app, deps) {
  const { db } = deps;

  // 只給管理員。篩選條件都是可以不給的；沒給的那一項在 SQL 裡是「? IS NULL」，敘述本身固定不變。
  // 分頁用編號當游標（before），不用 OFFSET：翻頁的同時有新的紀錄寫進來，OFFSET 會讓同一筆出現兩次。
  app.get('/api/admin/audit', async (c) => {
    requireAdmin(c);
    const event = c.req.query('event') ?? null;
    if (event !== null && !EVENTS.has(event)) throw new ApiError(400, 'BAD_REQUEST', 'event is not a known audit event');
    const actor = c.req.query('actor') ?? null;
    if (actor !== null && !MEMBER_ID.test(actor)) throw new ApiError(400, 'BAD_REQUEST', 'actor must be a member id');
    const result = c.req.query('result') ?? null;
    if (result !== null && result !== 'ok' && result !== 'fail') throw new ApiError(400, 'BAD_REQUEST', 'result must be ok or fail');
    const from = readInteger(c, 'from');
    const to = readInteger(c, 'to');
    const before = readInteger(c, 'before', { min: 1 });
    const limit = readInteger(c, 'limit', { min: 1, max: AUDIT_PAGE_MAX }) ?? AUDIT_PAGE_DEFAULT;

    // 多取一筆，用來知道後面還有沒有。
    const rows = await db.all(
      `SELECT id, at, event, actor_id, target, ip, result, detail FROM audit_log
        WHERE (? IS NULL OR event = ?) AND (? IS NULL OR actor_id = ?) AND (? IS NULL OR result = ?)
          AND (? IS NULL OR at >= ?) AND (? IS NULL OR at < ?) AND (? IS NULL OR id < ?)
        ORDER BY id DESC LIMIT ?`,
      [event, event, actor, actor, result, result, from, from, to, to, before, before, limit + 1],
    );
    const page = rows.slice(0, limit);
    c.header('Cache-Control', 'no-store');
    return c.json({
      // 明確列出欄位。
      entries: page.map((r) => ({ id: r.id, at: r.at, event: r.event, actorId: r.actor_id, target: r.target, ip: r.ip, result: r.result, detail: r.detail })),
      // 下一頁帶 before=這個值；null 代表沒有更舊的了。
      nextBefore: rows.length > limit ? page[page.length - 1].id : null,
    });
  });
}
