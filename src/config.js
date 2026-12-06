// 集中讀環境變數。數值不合法就丟 ConfigError，由進入點拒絕啟動；
// 不默默改用預設值，否則打錯字的設定會在沒人知道的情況下失效。

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function readInt(env, name, { def, min, max }) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  // 只接受純十進位整數。Number('1e3')、Number('0x10')、parseInt('30abc') 都會「成功」，所以不用它們。
  if (!/^\d{1,15}$/.test(raw)) {
    throw new ConfigError(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

// 不用 node:net 的 isIP()：src/ 不匯入 node: 模組（之後要能在 Workers 上跑）。
function isIp(raw) {
  if (!raw.includes(':')) return /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(raw);
  try {
    new URL(`http://[${raw}]/`); // 借 URL 的解析器驗證 IPv6
    return true;
  } catch {
    return false;
  }
}

function readHost(env, name, def) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  // IPv4、IPv6 或主機名稱會用到的字元；擋掉空白、斜線、控制字元等明顯的錯字。
  if (!/^[A-Za-z0-9.:_-]{1,255}$/.test(raw)) {
    throw new ConfigError(`${name} is not a valid address, got ${JSON.stringify(raw)}`);
  }
  // 長得像 IP 的必須真的是 IP（999.999.999.999 過得了上面的檢查，但綁不上去）；其餘當成主機名稱。
  const looksLikeIp = /^[\d.]+$/.test(raw) || raw.includes(':');
  const validHostname = /^(?!-)[A-Za-z0-9_-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9_-]{1,63}(?<!-))*\.?$/.test(raw);
  if (looksLikeIp ? !isIp(raw) : !validHostname) {
    throw new ConfigError(`${name} is not a valid address, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

function readDir(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  // 路徑幾乎什麼字元都可以有，這裡只擋一定是錯字的：控制字元與過長的值。
  if (raw.length > 1024 || /[\0-\x1f\x7f]/.test(raw)) {
    throw new ConfigError(`${name} is not a valid path`);
  }
  return raw;
}

// 密碼不經過 readInt／readHost 那種「把收到的值印出來」的錯誤訊息：它會進日誌。
function readAdminPassword(env) {
  const raw = env.ADMIN_PASSWORD;
  if (raw === undefined || raw === '') return null;
  // 這裡只擋長度；常見密碼清單的比對在啟動時做（src/auth/first-run.js），一樣會拒絕啟動。
  const length = [...raw].length;
  if (length < 12 || length > 128) {
    throw new ConfigError('ADMIN_PASSWORD must be 12 to 128 characters (the value is not shown here)');
  }
  return raw;
}

export function loadConfig(env = process.env) {
  const maxBodyMb = readInt(env, 'MAX_BODY_MB', { def: 26, min: 1, max: 1024 });
  const config = {
    // 預設只綁定本機。要對外提供時明確設 HOST=0.0.0.0（或放在反向代理後面，見 Day 8）。
    host: readHost(env, 'HOST', '127.0.0.1'),
    // 0 代表由作業系統挑一個空的埠（測試用）。
    port: readInt(env, 'PORT', { def: 3000, min: 0, max: 65535 }),
    // 所有 /api/* 的本文上限，認證之前就套用，所以要小。
    maxJsonBodyBytes: readInt(env, 'MAX_JSON_BODY_KB', { def: 1024, min: 1, max: 1024 * 1024 }) * 1024,
    // 上傳路由的本文上限（Day 28），只能套在認證之後。
    maxBodyBytes: maxBodyMb * 1024 * 1024,
    // 收完全部標頭的期限。
    headersTimeoutMs: readInt(env, 'HEADERS_TIMEOUT_MS', { def: 15_000, min: 1000, max: 600_000 }),
    // 收完整個請求（含本文）的期限。
    requestTimeoutMs: readInt(env, 'REQUEST_TIMEOUT_MS', { def: 120_000, min: 1000, max: 3_600_000 }),
    // Node 多久檢查一次上面兩個期限。實際切斷的時間最多會晚這麼久。
    // 資料庫（之後還有上傳的文件）所在的資料夾。null 代表沒設，由進入點決定預設位置：
    // 預設值是相對於程式所在的資料夾，而 src/ 不碰檔案系統。相對路徑以啟動時的工作目錄為準。
    dataDir: readDir(env, 'DATA_DIR'),
    connectionsCheckIntervalMs: readInt(env, 'CONNECTIONS_CHECK_INTERVAL_MS', { def: 5000, min: 100, max: 60_000 }),
    // 同一個 IP 在 10 分鐘內可以嘗試登入幾次，超過回 429。
    authFailLimit: readInt(env, 'AUTH_FAIL_LIMIT', { def: 10, min: 1, max: 10_000 }),
    // 裝置登入的閒置期限：這麼久沒有用就失效。使用中會往後延，但不超過下面的絕對期限。
    humanTokenTtlHours: readInt(env, 'HUMAN_TOKEN_TTL_HOURS', { def: 720, min: 1, max: 8760 }),
    // 裝置登入的絕對期限：從登入那一刻起算，到期一定要重新登入，不管中間用得多勤（SECURITY-REVIEW 的 S-06）。
    humanTokenMaxDays: readInt(env, 'HUMAN_TOKEN_MAX_DAYS', { def: 90, min: 1, max: 365 }),
    // 只在資料庫裡還沒有任何人類成員時有作用：建立帳號 admin，第一次登入必須改掉帳號與密碼。
    // null 代表沒設：不建立任何帳號，啟動時印一次性的設定連結。
    adminPassword: readAdminPassword(env),
  };
  if (config.headersTimeoutMs > config.requestTimeoutMs) {
    throw new ConfigError('HEADERS_TIMEOUT_MS must not be greater than REQUEST_TIMEOUT_MS');
  }
  if (config.humanTokenTtlHours > config.humanTokenMaxDays * 24) {
    // 訊息裡直接說要改成多少：只設了 HUMAN_TOKEN_TTL_HOURS 的舊設定會在這裡第一次被擋下來，
    // 而 HUMAN_TOKEN_MAX_DAYS 是他們沒看過的變數。不自動把其中一個調到合法：兩個期限都是安全設定，
    // 要由管理的人決定是把絕對期限放寬，還是把閒置期限縮短。
    const days = Math.ceil(config.humanTokenTtlHours / 24);
    throw new ConfigError(
      `HUMAN_TOKEN_TTL_HOURS (${config.humanTokenTtlHours}, the idle limit) must not be longer than HUMAN_TOKEN_MAX_DAYS (${config.humanTokenMaxDays} days, the absolute limit). ` +
        `Set HUMAN_TOKEN_MAX_DAYS to ${days} or more` +
        `, or lower HUMAN_TOKEN_TTL_HOURS to ${config.humanTokenMaxDays * 24} or less`,
    );
  }
  if (config.maxJsonBodyBytes > config.maxBodyBytes) {
    throw new ConfigError('MAX_JSON_BODY_KB must not be greater than MAX_BODY_MB');
  }
  return Object.freeze(config);
}
