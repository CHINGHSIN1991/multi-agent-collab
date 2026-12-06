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

export function register(app, deps) {
  const { db, now = Date.now } = deps;

  // 最新的在前面。只回自己的：查詢條件是 c.get('me').id，沒有任何參數可以指定別人。
  app.get('/api/me/notices', async (c) => {
    const me = requireHuman(c);
    const rows = await db.all('SELECT id, at, kind, detail, read_at FROM account_notices WHERE participant_id = ? ORDER BY id DESC LIMIT ?', [me.id, NOTICE_PAGE]);
    const unread = await db.get('SELECT count(*) AS n FROM account_notices WHERE participant_id = ? AND read_at IS NULL', [me.id]);
    return c.json({
      unread: unread.n,
      notices: rows.map((r) => ({ id: r.id, at: r.at, kind: r.kind, detail: JSON.parse(r.detail), read: r.read_at !== null })),
    });
  });

  // 把編號小於等於 upTo 的通知標為已讀。帶編號而不是「全部」：讀取之後才出現的通知不會被順便標掉。
  app.post('/api/me/notices/read', async (c) => {
    const me = requireHuman(c);
    const { upTo } = await readJson(c);
    if (!Number.isSafeInteger(upTo) || upTo < 1) throw new ApiError(400, 'BAD_REQUEST', 'upTo must be a notice id');
    const result = await db.run('UPDATE account_notices SET read_at = ? WHERE participant_id = ? AND read_at IS NULL AND id <= ?', [now(), me.id, upTo]);
    return c.json({ ok: true, marked: result.changes });
  });
}
