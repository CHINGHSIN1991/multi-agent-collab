// 邀請連結：管理員發出，收到的人用它建立自己的成員、設定帳號密碼，並登入第一台裝置。
//
// 邀請碼是 32 位元組的亂數，資料庫只存雜湊，只能用一次。它猜不到，所以公開的兩個端點
// （peek 與用邀請）沒有失敗次數的限制，和首次設定碼一樣。
//
// 無效的邀請（不存在、過期、已取消、已用過）對外一律是同一個回應：
// 拿著一條舊連結的人，分不出它是被用掉了、被取消了，還是從來沒有存在過。
import { auditStatement, ifDeviceExists } from '../audit.js';
import { ApiError, errorResponse } from '../errors.js';
import { readJson } from '../http.js';
import { requireAdmin, requireAdminTotp } from './authenticate.js';
import { deviceLabel, deviceLifetime, issueDeviceStatements, loginResponse, prepareDevice } from './devices.js';
import { busyResponse } from './login.js';
import { HasherBusyError, RESERVED_USERNAME, normalizeUsername } from './password.js';
import { hashToken, newMemberCode, newSecret, randId } from './tokens.js';

/** 邀請的有效時間，只有這四種（SPEC §5.2）。沒指定就是 24 小時。 */
export const INVITE_TTL_MS = Object.freeze({ '15m': 15 * 60_000, '1h': 3_600_000, '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000 });
export const INVITE_DEFAULT_TTL = '24h';

export const NAME_MAX = 40;
export const ROLE_MAX = 60;
export const INVITE_PROJECTS_MAX = 50;
/** 清單一次最多回幾筆（最新的在前）。 */
export const INVITE_LIST_MAX = 200;

const SECRET = /^[A-Za-z0-9_-]{43}$/;
const INVITE_ID = /^inv_[A-Za-z0-9_-]{22}$/;
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// 控制字元，以及會改變文字方向或看不見的格式字元（名稱會顯示在別人的畫面上）。
// 格式字元（Cf）裡只放行兩個連接字元：ZWNJ（U+200C）與 ZWJ（U+200D）。波斯文、印度各種文字的正常拼寫要用到它們，
// 很多表情符號（家庭、職業）也是用 ZWJ 把幾個符號接起來的。
const UNSAFE_TEXT = /[\p{Cc}[\p{Cf}--[\u200C\u200D]]\p{Zl}\p{Zp}]/v;
// 連接字元本身看不見，放在拉丁字母或漢字之間可以做出「看起來一樣、其實不同」的名稱（Alice 與 Al<ZWJ>ice）。
// 所以只收它真的有作用的位置：接在文字或表情符號後面、不在結尾，而且前一個字不是下列這些用不到連接字元的文字。
const JOINER_MISUSE = new RegExp(
  [
    '(?<![\\p{L}\\p{M}\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\uFE0F])[\\u200C\\u200D]',
    '(?<=[\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}])[\\u200C\\u200D]',
    '[\\u200C\\u200D]$',
  ].join('|'),
  'u',
);

/** 顯示名稱：去掉頭尾空白、NFC 正規化，1 到 max 個字，不含控制字元。不合規則回 null。 */
export function normalizeDisplayText(value, { min, max }) {
  // 落單的代理字元（不成對的 UTF-16 半個字）不是合法的文字：資料庫會把它存成 U+FFFD，
  // 存進去的就和收到的不一樣，兩個不同的輸入也會變成同一個名稱。
  if (typeof value !== 'string' || value.length > max * 4 || !value.isWellFormed()) return null;
  const text = value.normalize('NFC').trim();
  const length = [...text].length;
  if (length < min || length > max || UNSAFE_TEXT.test(text) || JOINER_MISUSE.test(text)) return null;
  return text;
}

function parseTtl(value) {
  const key = value === undefined ? INVITE_DEFAULT_TTL : value;
  if (typeof key !== 'string' || !Object.hasOwn(INVITE_TTL_MS, key)) {
    throw new ApiError(400, 'INVALID_EXPIRY', 'expiresIn must be one of 15m, 1h, 24h, 7d');
  }
  return INVITE_TTL_MS[key];
}

function inviteStatus(row, t) {
  if (row.used_at !== null) return 'used';
  if (row.revoked_at !== null) return 'cancelled';
  return row.expires_at <= t ? 'expired' : 'pending';
}

export function register(app, deps) {
  const { db, config, passwords, clientIp, now = Date.now } = deps;
  const lifetime = deviceLifetime(config);

  // ── 管理員：建立、列出、重新產生、取消 ──────────────────────────────────────

  // 建立與重新產生會發出「能變成一位新成員」的憑證，所以要有第二因子的管理員才能做。列出與取消只會減少風險，不用。
  app.post('/api/invites', async (c) => {
    const me = requireAdminTotp(c);
    const body = await readJson(c);
    const name = normalizeDisplayText(body.name, { min: 1, max: NAME_MAX });
    if (name === null) throw new ApiError(400, 'INVALID_NAME', 'name must be 1 to 40 characters without control characters');
    const role = body.role === undefined ? '' : normalizeDisplayText(body.role, { min: 0, max: ROLE_MAX });
    if (role === null) throw new ApiError(400, 'INVALID_ROLE', 'role must be at most 60 characters without control characters');
    const ttlMs = parseTtl(body.expiresIn);

    const projects = body.projects ?? [];
    const validList = Array.isArray(projects) && projects.length <= INVITE_PROJECTS_MAX && projects.every((id) => typeof id === 'string' && PROJECT_ID.test(id));
    if (!validList || new Set(projects).size !== projects.length) {
      throw new ApiError(400, 'INVALID_PROJECTS', 'projects must be a list of at most 50 distinct project ids');
    }
    // 專案 ID 當成一個 JSON 參數傳進去，由 json_each 展開：數量不定的值也不需要把任何東西拼進 SQL。
    const projectsJson = JSON.stringify(projects);
    const known = await db.get('SELECT count(*) AS n FROM projects WHERE id IN (SELECT value FROM json_each(?))', [projectsJson]);
    if (known.n !== projects.length) throw new ApiError(400, 'UNKNOWN_PROJECT', 'One of the projects does not exist');

    const t = now();
    const id = randId('inv');
    const code = newSecret();
    const expiresAt = t + ttlMs;
    // 名稱已經有人用了，或另一條還有效的邀請已經預帶了同一個名稱：現在就說，不要等對方打開連結才失敗。
    // 成員的名稱不分大小寫且不能重複，所以兩條同名的邀請只有先用的那一條會成功，另一條永遠用不了。
    // 檢查寫在 INSERT 的條件裡：先查再寫的話，同時送來的兩個請求都會查到「沒有人用」。
    // （邀請發出之後名稱才被別的途徑用掉的情況，用邀請時還會再檢查一次。）
    const [created] = await db.batch([
      {
        sql: `INSERT INTO invites (id, token_hash, name, role, projects, created_by, created_at, expires_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM participants WHERE name = ? COLLATE NOCASE)
                 AND NOT EXISTS (SELECT 1 FROM invites WHERE name = ? COLLATE NOCASE AND used_at IS NULL AND revoked_at IS NULL AND participant_id IS NULL AND expires_at > ?)`,
        params: [id, await hashToken(code), name, role, projectsJson, me.id, t, expiresAt, name, name, t],
      },
      auditStatement('invite.create', { at: t, actorId: me.id, target: id, ip: clientIp(c), result: 'ok' }, { sql: 'EXISTS (SELECT 1 FROM invites WHERE id = ?)', params: [id] }),
    ]);
    if (created.changes !== 1) throw new ApiError(409, 'NAME_TAKEN', 'This name is already in use by a member or a pending invite');
    c.header('Cache-Control', 'no-store');
    // code 是邀請碼的原文，只出現在這個回應裡。path 把它放在 # 後面：瀏覽器不會把那一段送給伺服器，不會留在存取日誌裡。
    return c.json({ id, code, path: `/invite#code=${code}`, name, role, projects, expiresAt }, 201);
  });

  app.get('/api/invites', async (c) => {
    requireAdmin(c);
    const t = now();
    const rows = await db.all(
      'SELECT id, name, role, projects, created_at, expires_at, used_at, used_by, revoked_at FROM invites WHERE participant_id IS NULL ORDER BY created_at DESC, id LIMIT ?',
      [INVITE_LIST_MAX],
    );
    // 明確列出欄位。token_hash 不回：它不是原文，但也沒有任何人需要它。
    return c.json({
      invites: rows.map((r) => ({
        id: r.id,
        name: r.name,
        role: r.role,
        projects: JSON.parse(r.projects),
        status: inviteStatus(r, t),
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        usedAt: r.used_at,
        usedBy: r.used_by,
      })),
    });
  });

  // 換一組新的邀請碼，舊的立刻失效。過期的邀請也可以重新產生（等於延長）；已用過或已取消的不行。
  app.post('/api/invites/:id/regenerate', async (c) => {
    const me = requireAdminTotp(c);
    // 唯一的欄位 expiresIn 可以不填，所以完全不帶本文也可以（和取消一樣）。
    const body = await readJson(c, { allowEmpty: true });
    const ttlMs = parseTtl(body.expiresIn);
    const id = c.req.param('id');
    const t = now();
    const code = newSecret();
    const expiresAt = t + ttlMs;
    // 最後一個條件：過期的邀請重新產生等於讓它復活。它過期的期間如果已經有另一條同名的邀請發出去了，
    // 復活之後就是兩條同名的有效邀請（見建立邀請的說明），所以不讓它復活。
    const [updated] = INVITE_ID.test(id)
      ? await db.batch([
          {
            sql: `UPDATE invites SET token_hash = ?, expires_at = ?
                   WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND participant_id IS NULL
                     AND NOT EXISTS (SELECT 1 FROM invites o WHERE o.id <> invites.id AND o.name = invites.name COLLATE NOCASE
                                        AND o.used_at IS NULL AND o.revoked_at IS NULL AND o.participant_id IS NULL AND o.expires_at > ?)`,
            params: [await hashToken(code), expiresAt, id, t],
          },
          auditStatement(
            'invite.regenerate',
            { at: t, actorId: me.id, target: id, ip: clientIp(c), result: 'ok' },
            { sql: 'EXISTS (SELECT 1 FROM invites WHERE id = ? AND token_hash = ?)', params: [id, await hashToken(code)] },
          ),
        ])
      : [{ changes: 0 }];
    if (updated.changes !== 1) {
      // 邀請本身還在、只是被同名的另一條擋住：說清楚，管理員才知道要取消哪一條。
      const blocked = INVITE_ID.test(id) && (await db.get('SELECT 1 AS found FROM invites WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND participant_id IS NULL', [id]));
      if (blocked) throw new ApiError(409, 'NAME_TAKEN', 'Another pending invite already uses this name');
      throw new ApiError(404, 'NOT_FOUND', 'No such pending invite');
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ id, code, path: `/invite#code=${code}`, expiresAt });
  });

  app.post('/api/invites/:id/cancel', async (c) => {
    const me = requireAdmin(c);
    const id = c.req.param('id');
    const t = now();
    // 稽核紀錄排在前面，條件和取消的 UPDATE 相同（理由見 devices.js 的 revoke）。
    const [, updated] = INVITE_ID.test(id)
      ? await db.batch([
          auditStatement(
            'invite.cancel',
            { at: t, actorId: me.id, target: id, ip: clientIp(c), result: 'ok' },
            { sql: 'EXISTS (SELECT 1 FROM invites WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND participant_id IS NULL)', params: [id] },
          ),
          { sql: 'UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND participant_id IS NULL', params: [t, id] },
        ])
      : [null, { changes: 0 }];
    if (updated.changes !== 1) throw new ApiError(404, 'NOT_FOUND', 'No such pending invite');
    return c.json({ ok: true });
  });

  // ── 公開：看邀請、用邀請 ────────────────────────────────────────────────────

  /** 用邀請碼找出還有效的邀請；找不到、過期、已取消、已用過、格式不對都回 null。 */
  async function findValidInvite(code, t) {
    // 格式不對的值不拿去算雜湊或查資料庫（含 NUL 的字串會讓資料庫轉接層丟錯）。
    if (typeof code !== 'string' || !SECRET.test(code)) return null;
    const row = await db.get('SELECT id, name, expires_at, used_at, revoked_at, participant_id FROM invites WHERE token_hash = ?', [await hashToken(code)]);
    // participant_id 有值的是「替既有成員重設登入」的邀請。這個功能還沒做，這種邀請一律當成無效。
    if (!row || row.used_at !== null || row.revoked_at !== null || row.expires_at <= t || row.participant_id !== null) return null;
    return row;
  }

  // 打開邀請連結時先問一次：還有效嗎、預帶的名稱是什麼。只回這兩件事，不回專案與角色：
  // 連結可能被轉寄、被預覽機器人讀到，專案名稱不該給還沒加入的人看。
  app.post('/api/auth/invite/peek', async (c) => {
    const body = await readJson(c);
    c.header('Cache-Control', 'no-store');
    const invite = await findValidInvite(body.code, now());
    return c.json(invite ? { valid: true, name: invite.name } : { valid: false });
  });

  const invalid = (c) => errorResponse(c, 403, 'INVITE_INVALID', 'This invite is not valid');

  app.post('/api/auth/invite', async (c) => {
    const body = await readJson(c);
    const t = now();
    const ip = clientIp(c);
    c.header('Cache-Control', 'no-store');

    // 1. 先看邀請碼，對了才檢查其他欄位、才算雜湊：沒有邀請的人叫不動 scrypt。
    const invite = await findValidInvite(body.code, t);
    if (!invite) return invalid(c);

    // 2. 帳號與密碼的規則。這裡失敗不會用掉邀請，改一改可以再送。
    //    帳號密碼是必填的：裝置登入最長 90 天，沒有密碼的人到期之後就沒有任何辦法再登入。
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

    // 3. 「標記邀請已用」與「建立成員」在同一個交易裡，條件寫在 SQL 裡。
    //    先查是否用過、再標記的話，兩個同時到達的請求都會查到「還沒用過」。這裡第一個敘述只有在
    //    邀請仍然有效時才建立成員，第二個敘述用 WHERE used_at IS NULL 標記；資料庫一次只執行一個交易，
    //    所以後到的那個請求的第一個敘述一列都建不出來，後面的敘述也跟著什麼都不做。
    const codeHash = await hashToken(body.code);
    const device = await prepareDevice({ t, lifetime, label: deviceLabel(c.req.header('User-Agent')) });
    for (let attempt = 0; ; attempt++) {
      const id = randId('p');
      let results;
      try {
        results = await db.batch([
          {
            sql: `INSERT INTO participants (id, kind, name, code, role, created_at, updated_at)
                  SELECT ?, 'human', name, ?, role, ?, ? FROM invites
                   WHERE id = ? AND token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND participant_id IS NULL`,
            params: [id, newMemberCode(), t, t, invite.id, codeHash, t],
          },
          {
            sql: 'UPDATE invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM participants WHERE id = ?)',
            params: [t, id, invite.id, id],
          },
          {
            sql: 'INSERT INTO credentials (participant_id, username, pwd_hash, updated_at) SELECT id, ?, ?, ? FROM participants WHERE id = ?',
            params: [username, pwdHash, t, id],
          },
          ...issueDeviceStatements(device, { participantId: id, ip, via: 'invite' }),
          auditStatement('invite.use', { at: t, actorId: id, target: invite.id, ip, result: 'ok' }, ifDeviceExists(device.deviceId)),
        ]);
      } catch (err) {
        // 違反唯一約束時整個交易還原，邀請沒有被用掉。可能是帳號、名稱，或顯示用短代碼剛好重複。
        if (err?.kind !== 'unique') throw err;
        if (await db.get('SELECT 1 AS found FROM credentials WHERE username = ?', [username])) throw new ApiError(409, 'USERNAME_TAKEN', 'This username is already in use');
        // 邀請建立之後名稱被別人用掉了。這條邀請不可能成功，要請管理員取消後重發。
        if (await db.get('SELECT 1 AS found FROM participants WHERE name = ?', [invite.name])) throw new ApiError(409, 'NAME_TAKEN', 'The invited name is already in use; ask the admin for a new invite');
        if (attempt < 3) continue; // 短代碼重複：換一個再試
        throw err;
      }
      // 第一個敘述沒有建立成員：邀請在我們檢查之後被用掉、取消或重新產生了。
      if (results[0].changes !== 1 || results[1].changes !== 1) return invalid(c);
      return c.json(loginResponse(device, { id, name: invite.name, isAdmin: false, mustChangeCredentials: false }), 201);
    }
  });
}
