// Node 專用：用 node:crypto 算 scrypt，以及從磁碟讀常見密碼清單。
// 規則、雜湊的格式與排隊都在 src/auth/password.js；放在根目錄是因為 src/ 不匯入 node: 模組。
import { scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPasswordHasher, createPasswordPolicy } from './src/auth/password.js';

// Node 的 crypto.scrypt 預設 maxmem 是 32 MiB。現行參數（N=2^17、r=8）要 128 MiB，
// 不調高會丟出 ERR_CRYPTO_INVALID_SCRYPT_PARAMS。src/auth/password.js 不收超過這個數字的參數。
const MAXMEM = 256 * 1024 * 1024;

export const COMMON_PASSWORDS_FILE = fileURLToPath(new URL('./src/auth/common-passwords.txt', import.meta.url));

export const nodeKdf = Object.freeze({
  derive(password, salt, { N, r, p, keylen }) {
    return new Promise((resolve, reject) => {
      // 非同步的版本：在 libuv 的執行緒池上算，不擋住事件迴圈。
      scrypt(password, salt, keylen, { N, r, p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(new Uint8Array(key))));
    });
  },
  // timingSafeEqual 在長度不同時會丟錯。長度不是秘密（寫在雜湊字串裡），先比沒有關係。
  equal: (a, b) => a.length === b.length && timingSafeEqual(a, b),
});

/** 讀常見密碼清單：一行一個，已經是小寫。 */
export function loadCommonPasswords(file = COMMON_PASSWORDS_FILE) {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

/**
 * 建立伺服器用的密碼工具：{ hasher, policy }，交給 createApp() 的 deps.passwords。
 * options 會傳給 createPasswordHasher()（測試用它把 N 調小）。
 */
export function createNodePasswords(options = {}) {
  return Object.freeze({
    hasher: createPasswordHasher({ kdf: nodeKdf, ...options }),
    policy: createPasswordPolicy(loadCommonPasswords()),
  });
}
