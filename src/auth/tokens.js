// Token 與識別碼的產生、Token 的雜湊。只用 Web Crypto（globalThis.crypto），不匯入 node: 模組。

const encoder = new TextEncoder();

export function base64url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** base64url 轉回位元組。不是合法的 base64url 就回 null。 */
export function fromBase64url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

/**
 * Token 的前綴決定去哪張表查，所以每種 Token 都有、而且互不相同：
 *   ai_ → participants.token_hash（AI Token）
 *   dv_ → devices.token_hash（人類的裝置登入）
 * 沒有前綴的話，亂數剛好以「dv_」開頭的 AI Token（機率 1/64³）會被拿去查錯的表。
 */
export const TOKEN_PREFIX = Object.freeze({ ai: 'ai_', device: 'dv_' });

/** 前綴之後的長度：32 位元組轉成 base64url 是 43 個字元。 */
export const TOKEN_BODY_LENGTH = 43;

/**
 * 產生一組新的 Token：前綴加上 32 位元組（256 位元）的密碼學安全亂數。
 * 原文只在產生的當下回給持有人一次；資料庫只存 hashToken() 的結果。
 */
export function newToken(prefix) {
  if (!Object.values(TOKEN_PREFIX).includes(prefix)) {
    throw new TypeError(`newToken: unknown prefix ${JSON.stringify(prefix)}`);
  }
  return prefix + base64url(randomBytes(32));
}

/**
 * SHA-256，回傳 64 個十六進位字元。
 * Token 是 256 位元的亂數，無法被暴力猜測，所以不需要密碼用的慢雜湊（密碼見 Day 5）。
 */
export async function hashToken(token) {
  if (typeof token !== 'string' || token.length === 0) throw new TypeError('hashToken: token must be a non-empty string');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/**
 * 產生不透明的識別碼，例如 randId('p') → 'p_3q2-7wEzr0mKcA1bXyZ9Lg'。
 * 16 位元組（128 位元）的亂數：識別碼不是憑證，但猜不到可以少一條列舉的路。
 */
export function randId(prefix) {
  if (typeof prefix !== 'string' || !/^[a-z]{1,8}$/.test(prefix)) {
    throw new TypeError(`randId: prefix must be 1–8 lowercase letters, got ${JSON.stringify(prefix)}`);
  }
  return `${prefix}_${base64url(randomBytes(16))}`;
}

/**
 * 一次性的密鑰（首次設定碼等）：32 位元組的亂數，43 個 base64url 字元。
 * 它不是 Bearer Token，沒有前綴，認證中介層不認它。和 Token 一樣只存 hashToken() 的結果。
 */
export function newSecret() {
  return base64url(randomBytes(32));
}

// 顯示用短代碼的字元：去掉長得像的 0／O、1／I／L。
const MEMBER_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * 成員的顯示用短代碼，例如 '2URQ'。只是給人看的，不是憑證；participants.code 有唯一約束，撞到就再產生一次。
 * 字元表有 31 個，直接取餘數會讓前面幾個字元稍微常出現一點（256 不是 31 的倍數），對顯示用的代碼沒有影響。
 */
export function newMemberCode() {
  return Array.from(randomBytes(4), (b) => MEMBER_CODE_ALPHABET[b % MEMBER_CODE_ALPHABET.length]).join('');
}
