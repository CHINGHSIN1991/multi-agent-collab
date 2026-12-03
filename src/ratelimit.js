// 固定視窗的計數器。不綁定鍵的意義：今天的鍵是成員 ID，Day 8 會用同一個實作以 IP 計數。
//
// 這個檔案沒有模組層級的狀態。計數表屬於 createRateLimiter() 回傳的物件，由 createApp() 建立或從 deps 傳入；
// 換執行環境（例如 Workers，程序記憶體不共用）時，換一個有同樣 hit() 的物件就好。
// 呼叫端一律 await hit()，所以替代的實作可以是非同步的。
import { errorResponse } from './errors.js';

/**
 * @param {object} options
 * @param {number} options.limit     一個視窗內允許的次數
 * @param {number} options.windowMs  視窗長度
 * @param {number} options.maxKeys   計數表最多記幾個鍵
 * @param {() => number} [options.now] 目前時間（毫秒）；測試用它快轉，不用真的等一分鐘
 *
 * 記憶體的上限與清理（SECURITY-REVIEW 的 S-13）：
 *   * 每個鍵的視窗長度相同，而且視窗重新開始時會把那一項移到最後面，
 *     所以 Map 的順序就是到期的順序，過期的項目一定排在最前面。
 *     每次 hit() 從前面清掉已過期的，不需要計時器，成本是「這次清掉幾項」。
 *   * 上面那個順序只在時鐘不倒退時成立。系統時鐘被往回調（NTP 校時、手動修正）之後，
 *     調整前建立的項目排在前面卻還沒到期，會擋住後面項目的清理。所以：
 *       - hit() 拿到項目後自己再看一次它過期了沒，不只依賴 sweep()；
 *       - 到期時間比「現在加一個視窗」還晚的項目不可能是正常產生的，一律當成過期。
 *     這樣時鐘倒退最多讓某個鍵的視窗變成不到兩倍長，不會讓人被擋住整段倒退的時間。
 *   * 清完還是滿的（一個視窗內出現超過 maxKeys 個不同的鍵）就丟掉最舊的一項，再放新的。
 *     被丟掉的鍵等於提早重新計數。選擇丟舊的而不是拒絕新的：拒絕新的鍵會讓「製造很多鍵」
 *     變成擋住其他所有人的手段。代價是能製造 maxKeys 個鍵的人可以沖掉自己的計數，
 *     但他本來就能用那麼多個鍵各打滿一次上限，沒有多拿到什麼。
 */
export function createRateLimiter({ limit, windowMs, maxKeys, now = Date.now }) {
  for (const [name, value] of Object.entries({ limit, windowMs, maxKeys })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`createRateLimiter: ${name} must be a positive integer`);
  }
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const table = new Map();

  // 已經到期，或到期時間晚得不合理（時鐘倒退過）。
  const stale = (entry, t) => entry.resetAt <= t || entry.resetAt > t + windowMs;

  function sweep(t) {
    for (const [key, entry] of table) {
      if (!stale(entry, t)) break;
      table.delete(key);
    }
  }

  return {
    /**
     * 記一次，並回報這一次能不能放行。
     * @param {string} key
     * @returns {{ allowed: boolean, remaining: number, retryAfterSec: number }}
     *   retryAfterSec：這個視窗還有幾秒結束（無條件進位，至少 1）。
     */
    hit(key) {
      if (typeof key !== 'string' || key.length === 0) throw new TypeError('rate limiter key must be a non-empty string');
      const t = now();
      sweep(t);
      let entry = table.get(key);
      if (entry && stale(entry, t)) {
        table.delete(key);
        entry = undefined;
      }
      if (!entry) {
        while (table.size >= maxKeys) table.delete(table.keys().next().value);
        entry = { count: 0, resetAt: t + windowMs };
        table.set(key, entry);
      }
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - t) / 1000));
      // 超過上限後不再往上加：計數不會因為一直被打而無限成長。
      if (entry.count >= limit) return { allowed: false, remaining: 0, retryAfterSec };
      entry.count += 1;
      return { allowed: true, remaining: limit - entry.count, retryAfterSec };
    },
    /** 目前記了幾個鍵（測試與監控用）。 */
    get size() {
      return table.size;
    },
  };
}

/** SPEC §14.2：每位成員每分鐘 120 次。 */
export const MEMBER_RATE_LIMIT = Object.freeze({ limit: 120, windowMs: 60_000, maxKeys: 10_000 });

/**
 * 以成員為單位的限流中介層。一定要掛在認證之後：鍵是 c.get('me').id。
 * 公開路由（沒有 me）不在這裡計數，它們以 IP 計數（Day 8）。
 */
export function memberRateLimit(limiter) {
  return async function rateLimit(c, next) {
    const me = c.get('me');
    if (!me) return next();
    const result = await limiter.hit(me.id);
    if (!result.allowed) {
      c.header('Retry-After', String(result.retryAfterSec));
      return errorResponse(c, 429);
    }
    return next();
  };
}
