// 新站的第一位管理員（SECURITY-REVIEW 的 S-01）。
//
// 沒有預設帳號。資料庫裡沒有任何人類成員時，啟動的程式二選一：
//   * 沒設 ADMIN_PASSWORD：產生一次性的設定碼，雜湊存資料庫，原文只印在終端機。
//     拿得到主機輸出的人用它呼叫 POST /api/setup/first-admin 建立管理員。
//   * 設了 ADMIN_PASSWORD：建立帳號 admin。第一次登入後必須同時改掉帳號與密碼，
//     改完之前只能呼叫 GET /api/me 與 POST /api/me/credentials（見 credentials.js）。
import { auditStatement } from '../audit.js';
import { ApiError, errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { busyResponse } from './login.js';
import { HasherBusyError, RESERVED_USERNAME, normalizeUsername } from './password.js';
import { hashToken, newMemberCode, newSecret, randId } from './tokens.js';

export const SETUP_CODE_TTL_MS = 15 * 60_000;

// 設定碼放在 app_settings 的這一個鍵，值是 JSON：{ hash, expiresAt }。同時只會有一組。
const SETUP_KEY = 'first_admin_setup';

const ANY_HUMAN = "SELECT 1 AS found FROM participants WHERE kind = 'human' LIMIT 1";

/** 啟動時設定有問題（ADMIN_PASSWORD 太弱）。進入點印出原因並以代碼 1 結束。訊息裡不放密碼本身。 */
export class FirstRunError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FirstRunError';
  }
}

/**
 * 啟動時呼叫一次，在開埠之前。
 *
 * @returns {Promise<{ kind: 'ready' } | { kind: 'setup-code', code: string, expiresAt: number } | { kind: 'admin-created' }>}
 *   ready：已經有人類成員，什麼都不用做。
 *   setup-code：code 是設定碼的原文，由進入點印在終端機。每次啟動都換一組新的，舊的失效。
 *   admin-created：用 ADMIN_PASSWORD 建立了帳號 admin。
 */
export async function prepareFirstRun({ db, config, passwords, now = Date.now }) {
  if (await db.get(ANY_HUMAN)) {
    // 已經設定完成：ADMIN_PASSWORD 不再有任何作用，也不留著沒用到的設定碼。
    await db.run('DELETE FROM app_settings WHERE key = ?', [SETUP_KEY]);
    return { kind: 'ready' };
  }
  const t = now();

  if (config.adminPassword !== null) {
    const reason = passwords.policy.check(config.adminPassword, { username: RESERVED_USERNAME });
    if (reason !== null) {
      throw new FirstRunError(`ADMIN_PASSWORD is not acceptable (${reason}); use 12 to 128 characters that are not a common password`);
    }
    const id = randId('p');
    await db.batch([
      {
        sql: `INSERT INTO participants (id, kind, name, code, is_admin, created_at, updated_at)
              SELECT ?, 'human', ?, ?, 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM participants WHERE kind = 'human')`,
        params: [id, RESERVED_USERNAME, newMemberCode(), t, t],
      },
      {
        sql: 'INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) VALUES (?, ?, ?, ?)',
        params: [id, RESERVED_USERNAME, await passwords.hasher.hash(config.adminPassword), t],
      },
      { sql: 'DELETE FROM app_settings WHERE key = ?', params: [SETUP_KEY] },
      auditStatement('setup.admin_from_env', { at: t, target: id, result: 'ok' }),
    ]);
    return { kind: 'admin-created' };
  }

  const code = newSecret();
  const expiresAt = t + SETUP_CODE_TTL_MS;
  await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [
    SETUP_KEY,
    JSON.stringify({ hash: await hashToken(code), expiresAt }),
  ]);
  return { kind: 'setup-code', code, expiresAt };
}

export function register(app, deps) {
  const { db, passwords, clientIp, now = Date.now } = deps;

  // 沒帶設定碼、設定碼錯、過期、已經用過、站早就設定完成：同一個回應。
  // 匿名訪客從這個端點分不出「這個站還沒設定」與「已經設定好了」。
  const forbidden = (c) => errorResponse(c, 403, 'SETUP_FORBIDDEN', 'Setup is not available');

  app.post('/api/setup/first-admin', async (c) => {
    const body = await readJson(c);
    const t = now();
    c.header('Cache-Control', 'no-store');

    // 1. 先看設定碼，對了才檢查其他欄位、才算雜湊：沒有設定碼的人叫不動 scrypt。
    //    設定碼是 256 位元的亂數，猜不到，所以這裡沒有失敗次數的限制。
    if (typeof body.code !== 'string' || body.code.length === 0 || body.code.length > 200) return forbidden(c);
    const setting = await db.get('SELECT value FROM app_settings WHERE key = ?', [SETUP_KEY]);
    if (!setting) return forbidden(c);
    const pending = JSON.parse(setting.value);
    // 比的是雜湊，不是原文：回應時間洩漏不了設定碼。
    if (pending.expiresAt <= t || pending.hash !== (await hashToken(body.code))) return forbidden(c);

    // 2. 帳號與密碼的規則。這裡失敗不會用掉設定碼，改一改可以再送。
    const username = normalizeUsername(body.username);
    if (username === null) throw new ApiError(400, 'INVALID_USERNAME', 'Username must be 4 to 30 characters: letters, digits, dot, underscore or hyphen');
    if (username === RESERVED_USERNAME) throw new ApiError(400, 'USERNAME_RESERVED', 'This username is reserved');
    const reason = passwords.policy.check(body.password, { username });
    if (reason !== null) throw new ApiError(400, 'WEAK_PASSWORD', 'Password is not acceptable', { reason });

    let pwdHash;
    try {
      pwdHash = await passwords.hasher.hash(body.password);
    } catch (err) {
      if (err instanceof HasherBusyError) return busyResponse(c);
      throw err;
    }

    // 3. 「用掉設定碼」與「建立管理員」在同一個交易裡，而且條件寫在 SQL 裡：
    //    設定碼還在（值和剛才讀到的一字不差）、而且還沒有任何人類成員，才建立。
    //    同時送來的兩個請求都能通過上面的檢查，但只有先執行的那個建得成，另一個的每個敘述都改不到任何東西。
    const id = randId('p');
    const [inserted] = await db.batch([
      {
        sql: `INSERT INTO participants (id, kind, name, code, is_admin, created_at, updated_at)
              SELECT ?, 'human', ?, ?, 1, ?, ?
               WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?)
                 AND NOT EXISTS (SELECT 1 FROM participants WHERE kind = 'human')`,
        params: [id, username, newMemberCode(), t, t, SETUP_KEY, setting.value],
      },
      {
        sql: 'INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM participants WHERE id = ?)',
        params: [id, username, pwdHash, t, id],
      },
      { sql: 'DELETE FROM app_settings WHERE key = ? AND EXISTS (SELECT 1 FROM participants WHERE id = ?)', params: [SETUP_KEY, id] },
      {
        sql: `INSERT INTO audit_log (at, event, actor_id, target, ip, result, detail)
              SELECT ?, 'setup.first_admin', NULL, ?, ?, 'ok', '' WHERE EXISTS (SELECT 1 FROM participants WHERE id = ?)`,
        params: [t, id, clientIp(c), id],
      },
    ]);
    if (inserted.changes !== 1) return forbidden(c);

    return c.json({ id, username }, 201);
  });
}
