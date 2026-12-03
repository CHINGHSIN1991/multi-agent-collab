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
    });
  });
}
