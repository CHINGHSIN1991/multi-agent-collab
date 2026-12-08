// 登入失敗的節流。計數存在資料庫的 login_fails 表，重新啟動不會歸零。
//
// 兩個計數，鍵都由程式決定：
//   acct:<帳號>|<IP>  同一組「帳號＋IP」：第 3 次嘗試起，下一次要等，等待時間每次加倍，上限 15 分鐘。
//   ip:<IP>           同一個 IP：10 分鐘內最多 ipLimit 次（AUTH_FAIL_LIMIT），不分帳號。
//
// 為什麼以「帳號＋IP」為單位，而不是連錯幾次就鎖住整個帳號（SECURITY-REVIEW 的 S-07）：
// 鎖帳號等於把「讓你登不進來」的能力交給任何知道你帳號的人。以帳號＋IP 計數時，
// 攻擊者從他的 IP 怎麼打，都只擋到他自己那一組；本人從別的 IP 登入不受影響。
//
// 為什麼先記再驗（reserve() 在驗密碼之前呼叫）：先驗密碼、失敗才加一的話，同時送出的 50 個請求
// 讀到的計數都是 0，全部都會被拿去驗。這裡每個請求先用一個敘述把計數加一並取得結果，
// 資料庫保證這一步是一個一個來的；輪到第 4 個時，第 3 個設下的等待時間已經生效。
// 登入成功再把這次佔用的還回去。
//
// 被擋下的嘗試不計入帳號＋IP 的計數，也不延長等待時間：它們沒有驗到密碼，攻擊者沒有從中得到任何資訊，
// 而等待中多按了幾次的本人不該因此等更久。它們仍然計入 IP 的計數（每一個到達的請求都算）。

export const LOGIN_THROTTLE = Object.freeze({
  /** 第幾次嘗試開始要等。第 3 次本身還會被驗，它之後的下一次要等 baseDelayMs。 */
  delayFrom: 3,
  baseDelayMs: 1000,
  maxDelayMs: 15 * 60_000,
  /** 這麼久沒有再嘗試，帳號＋IP 的計數就重新開始。要遠大於 maxDelayMs，否則「等它歸零」比「等到期」還快。 */
  forgetAfterMs: 24 * 60 * 60_000,
  ipWindowMs: 10 * 60_000,
  /** 清理過期項目的間隔。 */
  purgeEveryMs: 60_000,
});

// 一個敘述完成「檢查是不是還在等待、計數加一、設定下一次的等待時間」。
// 還在等待時 WHERE 不成立，什麼都不改也不回傳列，呼叫端就知道這次被擋下了。
// SET 右邊讀到的都是更新前的值：更新後的計數是 count + 1，等待時間是 base × 2^(更新後的計數 − delayFrom)。
// 參數：鍵、現在、遺忘的時間點（兩次）、delayFrom、最長等待、基本等待、delayFrom − 1、最長等待
const RESERVE_ACCOUNT = `
  INSERT INTO login_fails (key, count, last_at, locked_until) VALUES (?, 1, ?, 0)
  ON CONFLICT (key) DO UPDATE SET
    count = CASE WHEN login_fails.last_at < ? THEN 1 ELSE login_fails.count + 1 END,
    last_at = excluded.last_at,
    locked_until = CASE
      WHEN login_fails.last_at >= ? AND login_fails.count + 1 >= ?
      THEN excluded.last_at + min(?, ? << min(login_fails.count - ?, 30))
      ELSE 0 END
  WHERE login_fails.locked_until <= excluded.last_at
     OR login_fails.locked_until > excluded.last_at + ?
  RETURNING count`;
// 上面 WHERE 的第二個條件：等待的終點比「現在加最長等待」還晚，不可能是正常產生的（系統時鐘被往回調過），當成已經到期。

const LOCKED_UNTIL = 'SELECT locked_until FROM login_fails WHERE key = ?';

// 固定視窗：locked_until 是這個視窗結束的時間。視窗結束了（或終點晚得不合理）就從 1 重新開始。
// 參數：鍵、現在、新視窗的終點
const RESERVE_IP = `
  INSERT INTO login_fails (key, count, last_at, locked_until) VALUES (?, 1, ?, ?)
  ON CONFLICT (key) DO UPDATE SET
    count = CASE
      WHEN login_fails.locked_until <= excluded.last_at OR login_fails.locked_until > excluded.locked_until THEN 1
      ELSE login_fails.count + 1 END,
    locked_until = CASE
      WHEN login_fails.locked_until <= excluded.last_at OR login_fails.locked_until > excluded.locked_until THEN excluded.locked_until
      ELSE login_fails.locked_until END,
    last_at = excluded.last_at
  RETURNING count, locked_until`;

const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));

/**
 * 「連錯幾次之後，下一次要等，等待時間每次加倍」的計數，存在 login_fails。和登入的帳號＋IP 計數是同一個敘述；
 * 重新驗證密碼（鍵 pwd:<成員 ID>）與第二因子的代碼（鍵 totp:<成員 ID>）也用它。
 * 一樣是先記再驗：呼叫端先呼叫這個函式，allowed 是 false 就不驗；驗過了再用 clearStatement() 清掉。
 *
 * @param {object} settings { delayFrom, baseDelayMs, maxDelayMs, forgetAfterMs }，意義同 LOGIN_THROTTLE
 * @returns {Promise<{ allowed: boolean, retryAfterSec: number }>}
 */
export async function reserveBackoff(db, key, t, { delayFrom, baseDelayMs, maxDelayMs, forgetAfterMs }) {
  const forgetBefore = t - forgetAfterMs;
  const reserved = await db.get(RESERVE_ACCOUNT, [key, t, forgetBefore, forgetBefore, delayFrom, maxDelayMs, baseDelayMs, delayFrom - 1, maxDelayMs]);
  if (reserved) return { allowed: true, retryAfterSec: 0 };
  const blocked = await db.get(LOCKED_UNTIL, [key]);
  // 兩個敘述之間那一列被清掉的機率極低；真的發生就當成等一秒。
  return { allowed: false, retryAfterSec: seconds((blocked?.locked_until ?? t + 1000) - t) };
}

/** 驗證成功後清掉 reserveBackoff() 的計數（放進 db.batch() 或 db.run()）。 */
export function clearStatement(key) {
  return { sql: 'DELETE FROM login_fails WHERE key = ?', params: [key] };
}

/**
 * 已登入的人再驗一次密碼或第二因子時的節流：每位成員連錯 5 次之後開始要等。
 * 以成員為單位而不是成員＋IP：會打到這裡的人已經拿著那位成員的裝置登入（或他的密碼），換 IP 不該讓他多猜幾次。
 * 代價是拿著被偷的登入的人可以讓本人在重新驗證時要等（最長 15 分鐘）；登入本身不受影響。
 */
export const STEP_UP_THROTTLE = Object.freeze({ delayFrom: 5, baseDelayMs: 1000, maxDelayMs: 15 * 60_000, forgetAfterMs: 24 * 60 * 60_000 });

/**
 * 固定視窗的計數，存在 login_fails：把 key 的計數加一，回傳 { count, locked_until }（locked_until 是視窗結束的時間）。
 * 和登入的每 IP 計數是同一個敘述；配對確認的失敗次數也用它（鍵是 pair:<成員 ID>）。
 * 一樣是「先記再做」：呼叫端先呼叫這個函式，count 超過上限就不做後面的事；成功了再用 releaseStatement() 還回去。
 */
export function reserveFixedWindow(db, key, t, windowMs) {
  return db.get(RESERVE_IP, [key, t, t + windowMs]);
}

/** 把 reserveFixedWindow() 佔用的一次還回去（放進 db.batch() 或 db.run()）。 */
export function releaseStatement(key) {
  return { sql: 'UPDATE login_fails SET count = max(count - 1, 0) WHERE key = ?', params: [key] };
}

/**
 * @param {object} options
 * @param {object} options.db
 * @param {number} options.ipLimit  同一個 IP 在一個視窗內可以嘗試幾次（AUTH_FAIL_LIMIT）
 * @param {object} [options.settings]
 */
export function createLoginThrottle({ db, ipLimit, settings = LOGIN_THROTTLE }) {
  const { delayFrom, baseDelayMs, maxDelayMs, forgetAfterMs, ipWindowMs, purgeEveryMs } = settings;
  // 上次清理的時間。只是省掉多餘的 DELETE，不是安全邊界：多個執行個體各記各的也沒關係。
  let purgedAt = 0;

  const accountKey = (username, ip) => `acct:${username}|${ip}`; // 帳號規則不含「|」，兩段不會混在一起
  const ipKey = (ip) => `ip:${ip}`;

  return Object.freeze({
    /**
     * 記下一次嘗試，並回報這一次可不可以拿去驗密碼。在驗密碼之前呼叫。
     *
     * @param {object} attempt
     * @param {string|null} attempt.username 已經正規化的帳號；格式不合法（不可能存在）時傳 null，只以 IP 計數。
     *        這樣資料表的鍵只會是「合法格式的帳號＋IP」，不會被任意長的字串塞滿。
     * @param {string} attempt.ip
     * @param {number} attempt.t  現在的時間
     * @returns {Promise<{ allowed: boolean, retryAfterSec: number }>}
     */
    async reserve({ username, ip, t }) {
      if (t - purgedAt >= purgeEveryMs || t < purgedAt) {
        purgedAt = t;
        await db.run('DELETE FROM login_fails WHERE last_at < ? AND locked_until < ?', [t - forgetAfterMs, t]);
      }
      let waitMs = 0;
      const perIp = await reserveFixedWindow(db, ipKey(ip), t, ipWindowMs);
      if (perIp.count > ipLimit) waitMs = perIp.locked_until - t;

      if (username !== null) {
        const account = await reserveBackoff(db, accountKey(username, ip), t, { delayFrom, baseDelayMs, maxDelayMs, forgetAfterMs });
        if (!account.allowed) waitMs = Math.max(waitMs, account.retryAfterSec * 1000);
      }
      return { allowed: waitMs <= 0, retryAfterSec: waitMs > 0 ? seconds(waitMs) : 0 };
    },

    /**
     * 登入成功時要一起執行的敘述（放進 db.batch()）：清掉這組帳號＋IP 的計數，並把 IP 計數裡這次佔用的還回去。
     *
     * 都以「這台裝置真的建立了」為條件：密碼對了不等於登入成功，成員可能在驗完密碼之後、寫入之前被停用。
     * 那時候裝置建不出來，回應是 401，這次嘗試就該照失敗算，計數不能歸零。
     *
     * @param {object} success
     * @param {string} success.deviceId 同一個交易裡、排在這些敘述前面建立的裝置
     */
    successStatements({ username, ip, deviceId }) {
      return [
        { sql: 'DELETE FROM login_fails WHERE key = ? AND EXISTS (SELECT 1 FROM devices WHERE id = ?)', params: [accountKey(username, ip), deviceId] },
        { sql: 'UPDATE login_fails SET count = max(count - 1, 0) WHERE key = ? AND EXISTS (SELECT 1 FROM devices WHERE id = ?)', params: [ipKey(ip), deviceId] },
      ];
    },

    /** 測試用：讀出某一組的計數。 */
    async peek({ username, ip }) {
      const key = username === undefined ? ipKey(ip) : accountKey(username, ip);
      return db.get('SELECT count, locked_until FROM login_fails WHERE key = ?', [key]);
    },
  });
}
