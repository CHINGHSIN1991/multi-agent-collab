import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { authenticate } from './auth/authenticate.js';
import { register as registerAudit } from './audit.js';
import { register as registerCredentials, sessionGate } from './auth/credentials.js';
import { deviceLifetime, register as registerDevices } from './auth/devices.js';
import { register as registerFirstRun } from './auth/first-run.js';
import { register as registerInvites } from './auth/invites.js';
import { register as registerLogin } from './auth/login.js';
import { OPEN_ROUTES } from './auth/open-routes.js';
import { register as registerPairing } from './auth/pairing.js';
import { register as registerPasswordChange } from './auth/password-change.js';
import { register as registerReauth } from './auth/reauth.js';
import { register as registerRescue } from './auth/rescue.js';
import { register as registerTotp } from './auth/totp.js';
import { errorResponse, registerErrorHandlers } from './errors.js';
import { register as registerMe } from './me.js';
import { register as registerNotices } from './notices.js';
import { MEMBER_RATE_LIMIT, createRateLimiter, memberRateLimit } from './ratelimit.js';

/**
 * 建立 Hono 實例。資料庫等相依物件由外部傳入，測試時可以替換。
 *
 * @param {object} deps
 * @param {object} deps.config   loadConfig() 的結果
 * @param {object} deps.db       資料庫轉接層
 * @param {object} deps.passwords  { hasher, policy }：密碼雜湊與密碼規則（Node 版由 node-password.js 建立）
 * @param {(c) => string} deps.clientIp 取得用戶端 IP。沒有預設值：給一個固定的字串當預設，
 *        所有人就共用同一組登入失敗計數，任何人都能讓全站登不進來。
 * @param {object} [deps.logger] 有 error() 的物件，預設 console
 * @param {() => number} [deps.now] 目前時間（毫秒），預設 Date.now；測試用它快轉
 * @param {object} [deps.memberLimiter] 每位成員的限流計數器，預設是程序記憶體內的 createRateLimiter()
 * @param {object} [deps.loginThrottle] 登入失敗的節流，預設是存在資料庫的 createLoginThrottle()
 * @param {object} [deps.pairing] 配對的期限與上限，預設是 src/auth/pairing.js 的 PAIRING；測試用它調小
 * @param {string[]} [deps.extraOpenRoutes] 只給測試用：額外不需要登入的路由（test/helpers.js 的 /api/_test/*）。
 *        正式的清單是 src/auth/open-routes.js，要公開一條路由就改那個檔案，不要從這裡傳。
 */
export function createApp(deps) {
  const { config, db, logger = console, now = Date.now, extraOpenRoutes = [] } = deps;
  // 認證每個請求都要查資料庫。沒有 db 就在組裝時失敗，不要等到第一個帶 Token 的請求才變成 500。
  if (!config) throw new TypeError('createApp: deps.config is required');
  if (typeof db?.get !== 'function') throw new TypeError('createApp: deps.db is required');
  if (typeof deps.passwords?.hasher?.verify !== 'function' || typeof deps.passwords?.policy?.check !== 'function') {
    throw new TypeError('createApp: deps.passwords is required');
  }
  if (typeof deps.clientIp !== 'function') throw new TypeError('createApp: deps.clientIp is required');
  const memberLimiter = deps.memberLimiter ?? createRateLimiter({ ...MEMBER_RATE_LIMIT, now });
  const app = new Hono();

  registerErrorHandlers(app, { logger });

  // 0. 把「丟出來的不是 Error」的情況（throw 'x'、Promise.reject(null)）包成 Error。
  //    Hono 只把 Error 交給 onError，其他的會繞過它，變成轉接層回的空白 500。
  //    這一層不是安全邊界，只是確保所有錯誤都走同一個出口。
  app.use('*', async (c, next) => {
    try {
      await next();
    } catch (thrown) {
      throw thrown instanceof Error ? thrown : new Error('non-Error value thrown', { cause: thrown });
    }
  });

  // ── 中介層：註冊順序就是執行順序，也就是安全邊界的順序。不要調換。──
  //
  // 1. 請求大小上限 —— 最前面。之後每一層都可能讀本文，
  //    要在任何人讀之前先擋掉過大的請求，未認證的請求也一樣要擋。
  //    用小的 JSON 上限，不是上傳用的 maxBodyBytes：分塊傳輸的本文會被緩衝到上限才拒絕，
  //    而這一層在認證之前。Day 28 的上傳路由要讓這一層依路徑跳過，自己在認證之後掛大的上限。
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: config.maxJsonBodyBytes,
      onError: (c) => errorResponse(c, 413),
    }),
  );
  // 2. 安全標頭（Day 8）—— 在認證之前，401／403／429 的回應才會也帶著標頭。
  // 3. 認證 —— 預設拒絕：/api/* 底下只有列在 OPEN_ROUTES 的路由不用 Token。通過後 c.set('me', 成員)。
  //    所有 API 路由都要註冊在 /api/ 底下、而且在這一行之後，才會被這一層涵蓋。
  app.use('/api/*', authenticate({ db, openRoutes: [...OPEN_ROUTES, ...extraOpenRoutes], deviceLifetime: deviceLifetime(config), now }));
  // 4. 限流 —— 在認證之後，才有成員 ID 可以計數。
  //    （登入等未認證端點的限流以 IP 計數，Day 5、Day 8 處理。）
  app.use('/api/*', memberRateLimit(memberLimiter));
  // 5. 「登入了但還不能用」的兩種狀態：只通過密碼、還沒通過第二因子的登入；還在用初始帳號 admin 的人。
  //    兩種都只能呼叫少數幾條路由。在認證之後才知道是誰。
  app.use('/api/*', sessionGate());
  // 6. handler。

  // ── 路由。各功能模組匯出 register(app, deps)，在這裡依序掛上。──
  // handler 一律用 app.get()／app.post() 等有明確方法的寫法，不用 app.all()：認證是依方法與樣式判斷公開與否的。
  app.get('/api/health', (c) => c.json({ ok: true }));
  registerMe(app, deps);
  registerLogin(app, deps);
  registerFirstRun(app, deps);
  registerCredentials(app, deps);
  registerDevices(app, deps);
  registerInvites(app, deps);
  registerPairing(app, deps);
  registerNotices(app, deps);
  registerReauth(app, deps);
  registerPasswordChange(app, deps);
  registerRescue(app, deps);
  registerTotp(app, deps);
  registerAudit(app, deps);

  return app;
}
