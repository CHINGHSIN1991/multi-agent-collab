import { ApiError } from './errors.js';

/**
 * 讀取 JSON 本文。所有 handler 都用這個函式，不直接呼叫 c.req.json()：
 * 不合法的 JSON 會讓 c.req.json() 丟出 SyntaxError，沒處理就會落到 onError 變成 500。
 *
 * 本文必須是 JSON 物件。null、陣列、字串、數字都拒絕，
 * handler 才能放心寫 body.xxx 而不會因為 body 是 null 而丟例外。
 *
 * @param {object} [options]
 * @param {boolean} [options.allowEmpty] 完全沒有本文時當成 {}。只給「所有欄位都可以不填」的路由用。
 */
export async function readJson(c, { allowEmpty = false } = {}) {
  let body;
  try {
    // Hono 會記住讀過的本文，所以先讀文字再解析 JSON 不會讀兩次。
    if (allowEmpty && (await c.req.text()) === '') return {};
    body = await c.req.json();
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'INVALID_JSON', 'Request body must be a JSON object');
  }
  return body;
}
