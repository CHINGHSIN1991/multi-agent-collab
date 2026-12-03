// 錯誤格式：所有 REST 錯誤回應都是 { "error": { "code", "message" } }（SPEC §13）。
// 給用戶端的訊息固定且不含內部細節；完整的錯誤只寫進伺服器日誌。

const STATUS_CODES = {
  400: ['BAD_REQUEST', 'Bad request'],
  401: ['UNAUTHORIZED', 'Authentication required'],
  403: ['FORBIDDEN', 'Forbidden'],
  404: ['NOT_FOUND', 'Not found'],
  405: ['METHOD_NOT_ALLOWED', 'Method not allowed'],
  409: ['CONFLICT', 'Conflict'],
  413: ['PAYLOAD_TOO_LARGE', 'Request body too large'],
  429: ['RATE_LIMITED', 'Too many requests'],
};

export class ApiError extends Error {
  /**
   * @param {number} status HTTP 狀態碼（400–599）
   * @param {string} code 給程式判斷用的錯誤碼，例如 'INVALID_JSON'
   * @param {string} [message] 給人看的訊息；會原樣回給用戶端，不要放內部細節
   * @param {object} [extra] 額外欄位，會併進 error 物件（不能蓋掉 code 與 message）
   */
  constructor(status, code, message, extra) {
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new RangeError(`ApiError status must be an integer between 400 and 599, got ${status}`);
    }
    super(message ?? STATUS_CODES[status]?.[1] ?? code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function errorBody(code, message, extra) {
  return { error: { ...extra, code, message } };
}

export function errorResponse(c, status, code, message, extra) {
  const [defaultCode, defaultMessage] = STATUS_CODES[status] ?? ['ERROR', 'Error'];
  // RFC 6750 §3：401 要說明用哪一種認證。寫在這裡，不論 401 是從中介層回的還是 handler 丟 ApiError 來的都有。
  if (status === 401) c.header('WWW-Authenticate', 'Bearer');
  return c.json(errorBody(code ?? defaultCode, message ?? defaultMessage, extra), status);
}

export function registerErrorHandlers(app, { logger = console } = {}) {
  app.notFound((c) => errorResponse(c, 404));

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      // 4xx 是預期中的錯誤，不寫日誌。
      if (err.status >= 500) logger.error(`[error] ${c.req.method} ${c.req.path}`, err);
      return errorResponse(c, err.status, err.code, err.message, err.extra);
    }
    // Hono 自己丟的 HTTPException（例如內建中介層）：只取狀態碼，
    // 不用它附帶的回應或訊息，格式才會一致。
    const status = err?.status;
    if (err?.name === 'HTTPException' && Number.isInteger(status) && status >= 400 && status < 500) {
      return errorResponse(c, status);
    }
    // 其他一律視為程式錯誤：細節只進日誌，用戶端只拿到固定訊息。
    logger.error(`[error] ${c.req.method} ${c.req.path}`, err);
    return errorResponse(c, 500, 'INTERNAL', 'Internal server error');
  });
}
