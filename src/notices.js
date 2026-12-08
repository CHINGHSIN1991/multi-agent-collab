// 帳號的安全通知：只給本人看的紀錄，例如「有新的裝置登入了你的帳號」。
// 寫入的一定是伺服器；本人只能讀與標為已讀，沒有刪除或修改的 API。
//
// 它和稽核紀錄記的是同一件事，但對象不同：稽核紀錄給管理員查，通知給帳號的主人看。
// 帳號被別人登入時，最先有機會發現的人是主人自己。
import { requireHuman } from './auth/authenticate.js';
import { ApiError } from './errors.js';
import { readJson } from './http.js';

/** 一次最多回幾筆。 */
export const NOTICE_PAGE = 50;

/**
 * 回傳寫一筆通知的敘述，放進 db.batch()。收件人是這台裝置的主人，而且裝置存在才寫入：
 * 「發裝置登入」在同一個交易裡可能是有條件的（邀請已經被用掉、配對已經被領走），
 * 那時候裝置沒有建立，這一筆也不會寫。
 *
 * @param {string} kind 例 'device.new'
 * @param {object} fields
 * @param {string} fields.deviceId
 * @param {number} fields.at
 * @param {object} [fields.detail] 會存成 JSON。不得含 Token、密碼、代碼的原文。
 */
export function deviceNoticeStatement(kind, { deviceId, at, detail = {} }) {
  return {
    sql: 'INSERT INTO account_notices (participant_id, at, kind, detail) SELECT participant_id, ?, ?, ? FROM devices WHERE id = ?',
    params: [at, kind, JSON.stringify(detail), deviceId],
  };
}

/**
 * 回傳寫一筆通知給指定成員的敘述。when 和 auditStatement() 的一樣：有給的話條件成立才寫，
 * sql 是呼叫端寫死的一段條件，值只走 params。
 *
 * @param {string} kind 例 'password.change'
 * @param {object} fields
 * @param {string} fields.participantId 收件人
 * @param {number} fields.at
 * @param {object} [fields.detail] 會存成 JSON。不得含 Token、密碼、代碼的原文。
 * @param {{ sql: string, params: unknown[] }} [when]
 */
export function noticeStatement(kind, { participantId, at, detail = {} }, when) {
  const params = [participantId, at, kind, JSON.stringify(detail)];
  if (when === undefined) return { sql: 'INSERT INTO account_notices (participant_id, at, kind, detail) VALUES (?, ?, ?, ?)', params };
  return { sql: 'INSERT INTO account_notices (participant_id, at, kind, detail) SELECT ?, ?, ?, ? WHERE ' + when.sql, params: [...params, ...when.params] };
}

export function register(app, deps) {
  const { db, now = Date.now } = deps;

  // 「這台裝置登入了」的通知，那台裝置自己不能標為已讀，也不算進它自己的未讀數。
  // 通知是要給帳號的主人看的。用偷來的密碼或騙來的配對登入的人，如果能用剛拿到的那組登入把通知標掉，
  // 主人下次打開只會看到「0 則未讀」，唯一給本人的警報就沒了。所以這一筆要由另一台裝置來標。
  // 對本人來說，「我剛剛在這台登入了」本來就不是需要處理的消息，所以在這台上不算未讀；在他的其他裝置上照常是未讀。
  // 下面兩個查詢最後的條件就是這件事，各寫一次（SQL 不用字串拼接）。

  // 最新的在前面。只回自己的：查詢條件是 c.get('me').id，沒有任何參數可以指定別人。
  app.get('/api/me/notices', async (c) => {
    const me = requireHuman(c);
    const rows = await db.all('SELECT id, at, kind, detail, read_at FROM account_notices WHERE participant_id = ? ORDER BY id DESC LIMIT ?', [me.id, NOTICE_PAGE]);
    const unread = await db.get(
      `SELECT count(*) AS n FROM account_notices
        WHERE participant_id = ? AND read_at IS NULL AND NOT (kind = 'device.new' AND json_extract(detail, '$.deviceId') IS ?)`,
      [me.id, me.deviceId],
    );
    return c.json({
      unread: unread.n,
      notices: rows.map((r) => {
        const detail = JSON.parse(r.detail);
        // thisDevice：這一筆講的就是現在這台裝置。這台不能把它標為已讀。
        return { id: r.id, at: r.at, kind: r.kind, detail, read: r.read_at !== null, thisDevice: r.kind === 'device.new' && detail.deviceId === me.deviceId };
      }),
    });
  });

  // 把編號小於等於 upTo 的通知標為已讀。帶編號而不是「全部」：讀取之後才出現的通知不會被順便標掉。
  app.post('/api/me/notices/read', async (c) => {
    const me = requireHuman(c);
    const { upTo } = await readJson(c);
    if (!Number.isSafeInteger(upTo) || upTo < 1) throw new ApiError(400, 'BAD_REQUEST', 'upTo must be a notice id');
    const result = await db.run(
      `UPDATE account_notices SET read_at = ?
        WHERE participant_id = ? AND read_at IS NULL AND id <= ? AND NOT (kind = 'device.new' AND json_extract(detail, '$.deviceId') IS ?)`,
      [now(), me.id, upTo, me.deviceId],
    );
    return c.json({ ok: true, marked: result.changes });
  });
}
