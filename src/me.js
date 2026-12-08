// 「我」：目前登入的成員自己的資料。
import { requireMember } from './auth/authenticate.js';

export function register(app) {
  // 明確列出要回的欄位，不把資料庫的列整個丟出去（裡面有 token_hash）。
  app.get('/api/me', (c) => {
    const me = requireMember(c);
    return c.json({
      id: me.id,
      kind: me.kind,
      name: me.name,
      code: me.code,
      role: me.role,
      roleKey: me.roleKey,
      isAdmin: me.isAdmin,
      ownerId: me.ownerId,
      authKind: me.authKind,
      // true：還在用初始帳號 admin，除了改帳號密碼以外的 API 都會回 403 MUST_CHANGE_CREDENTIALS。
      mustChangeCredentials: me.mustChangeCredentials,
      // 有沒有啟用第二因子，以及這台裝置最後一次驗證密碼或第二因子的時間（0＝沒有）。
      // 用戶端用後者判斷做敏感操作之前要不要先請使用者重新驗證；真正的檢查在伺服器（requireRecentAuth）。
      totpEnabled: me.totpEnabled,
      authAt: me.authAt,
    });
  });
}
