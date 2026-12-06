// 稽核紀錄：目前只有「產生一筆 INSERT」這一個函式，給登入、首次設定、裝置、邀請與配對用。
// 完整的模組（查詢、擋 UPDATE／DELETE 的觸發器、檢查 detail 不含憑證）在 Day 7。

/**
 * 回傳寫一筆稽核紀錄的敘述，放進 db.batch() 或直接 db.run(sql, params)。
 * 回傳敘述而不是自己寫入，是為了讓它能和它記錄的那件事在同一個交易裡。
 *
 * detail 不得含 Token、密碼、代碼的原文。target 放帳號或成員 ID，不放使用者隨手輸入的字串
 * （有人會把密碼打在帳號欄）。
 *
 * @param {string} event   例 'login.ok'、'login.fail'
 * @param {object} fields
 * @param {number} fields.at
 * @param {string|null} [fields.actorId] 操作者；未登入時是 null
 * @param {string|null} [fields.target]  被操作的對象
 * @param {string} [fields.ip]
 * @param {'ok'|'fail'} fields.result
 * @param {string} [fields.detail]
 * @param {string} [fields.ifDevice] 裝置 ID。有給的話，這台裝置存在才寫入。
 *        用在「同一個交易裡，前面的敘述有條件地建立了裝置」的流程（用邀請、領取配對）：
 *        batch 中途不能用程式判斷，所以「前面有沒有成功」要寫成 SQL 的條件。
 */
export function auditStatement(event, { at, actorId = null, target = null, ip = '', result, detail = '', ifDevice }) {
  if (ifDevice !== undefined) {
    return {
      sql: `INSERT INTO audit_log (at, event, actor_id, target, ip, result, detail)
            SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?)`,
      params: [at, event, actorId, target, ip, result, detail, ifDevice],
    };
  }
  return {
    sql: 'INSERT INTO audit_log (at, event, actor_id, target, ip, result, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
    params: [at, event, actorId, target, ip, result, detail],
  };
}
