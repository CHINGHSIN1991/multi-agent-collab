// 帳號與密碼的規則、密碼雜湊。登入流程在 test/login.test.js，濫用情境在 test/abuse/login.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import { scrypt } from 'node:crypto';
import { createNodePasswords, loadCommonPasswords, nodeKdf } from '../node-password.js';
import {
  HasherBusyError,
  PASSWORD_MAX_UNITS,
  SCRYPT_PARAMS,
  createPasswordHasher,
  createPasswordPolicy,
  normalizeUsername,
  parsePasswordHash,
} from '../src/auth/password.js';
import { FAST_SCRYPT, countingKdf, createTestPasswords } from './helpers.js';

const GOOD = 'correct-horse-battery-7';

// ── 現行參數（真的 N=2^17，每次約 0.2 秒）─────────────────────────────────────

test('驗收：雜湊以 scrypt$ 開頭並帶著參數；同一個密碼存兩次得到不同的字串', async () => {
  const { hasher } = createNodePasswords();
  const [a, b] = await Promise.all([hasher.hash(GOOD), hasher.hash(GOOD)]);
  assert.match(a, /^scrypt\$131072\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b); // 鹽不同
  assert.ok(!a.includes(GOOD));
  assert.equal(await hasher.verify(GOOD, a), true);
  assert.equal(await hasher.verify(GOOD, b), true);
  assert.equal(await hasher.verify(`${GOOD}x`, a), false);
  assert.equal(hasher.needsRehash(a), false);
  assert.deepEqual({ ...SCRYPT_PARAMS }, { N: 2 ** 17, r: 8, p: 1, keylen: 32 });
});

test('Node 的 crypto.scrypt 預設記憶體上限不夠現行參數用：不調高 maxmem 會丟錯', async () => {
  // 這是 node-password.js 要設 maxmem 的原因。Node 改了預設值的話，這支測試會失敗，提醒回頭看那個設定。
  assert.throws(
    () => scrypt('x', 'salt', 32, { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p }, () => {}),
    (err) => /memory limit|INVALID_SCRYPT_PARAMS/i.test(`${err.code} ${err.message}`),
  );
});

test('現行參數下同時進行的雜湊不超過上限（每次 128 MiB），全部都算得完', async () => {
  const { hasher } = createNodePasswords();
  const hashes = await Promise.all(Array.from({ length: 6 }, () => hasher.hash(GOOD)));
  assert.equal(new Set(hashes).size, 6);
  assert.equal(hasher.stats().peak, 2);
  assert.deepEqual({ active: hasher.stats().active, waiting: hasher.stats().waiting }, { active: 0, waiting: 0 });
});

// ── 格式與參數 ──────────────────────────────────────────────────────────────

test('verify 照雜湊字串自己記的參數計算；參數比現行設定低時 needsRehash 為 true', async () => {
  const old = createPasswordHasher({ kdf: nodeKdf, params: { N: 2 ** 9, r: 8, p: 1, keylen: 32 } });
  const current = createPasswordHasher({ kdf: nodeKdf, params: FAST_SCRYPT });
  const stored = await old.hash(GOOD);
  assert.match(stored, /^scrypt\$512\$8\$1\$/);
  // 現行設定是 N=1024，但舊的雜湊仍然驗得過。
  assert.equal(await current.verify(GOOD, stored), true);
  assert.equal(await current.verify('wrong-password-123', stored), false);
  assert.equal(current.needsRehash(stored), true);
  assert.equal(old.needsRehash(stored), false);
  // 比現行設定高的不用換：之後把參數調低，不會讓已經比較強的雜湊變弱。
  assert.equal(old.needsRehash(await current.hash(GOOD)), false);
  // 金鑰長度不同也要換。
  const short = createPasswordHasher({ kdf: nodeKdf, params: { ...FAST_SCRYPT, keylen: 16 } });
  assert.equal(current.needsRehash(await short.hash(GOOD)), true);
});

test('看不懂或參數離譜的雜湊字串：驗證直接失敗，不去算', async () => {
  const { kdf, state } = countingKdf();
  const hasher = createPasswordHasher({ kdf, params: FAST_SCRYPT });
  const good = await hasher.hash(GOOD);
  const [, n, r, p, salt, hash] = good.split('$');
  const bad = [
    '',
    'admin',
    GOOD,
    `pbkdf2$${n}$${r}$${p}$${salt}$${hash}`,
    `scrypt$${n}$${r}$${p}$${salt}`, // 少一段
    `scrypt$${n}$${r}$${p}$${salt}$${hash}$extra`,
    `scrypt$1000$${r}$${p}$${salt}$${hash}`, // N 不是 2 的次方
    `scrypt$0$${r}$${p}$${salt}$${hash}`,
    `scrypt$-1024$${r}$${p}$${salt}$${hash}`,
    `scrypt$1e3$${r}$${p}$${salt}$${hash}`,
    `scrypt$1073741824$8$1$${salt}$${hash}`, // N=2^30：照著算要 1 TiB
    `scrypt$${n}$4096$1$${salt}$${hash}`, // r 太大，同樣是記憶體
    `scrypt$262144$8$1$${salt}$${hash}`, // 剛好 256 MiB：Node 的 maxmem 不放行，照著算會丟錯
    `scrypt$${n}$${r}$1000$${salt}$${hash}`, // p 太大，是時間
    `scrypt$${n}$${r}$${p}$not base64!$${hash}`,
    `scrypt$${n}$${r}$${p}$${salt}$`, // 沒有雜湊
    null,
    undefined,
    12345,
  ];
  const before = state.calls;
  for (const stored of bad) {
    assert.equal(parsePasswordHash(stored), null, String(stored));
    assert.equal(await hasher.verify(GOOD, stored), false, String(stored));
    assert.equal(hasher.needsRehash(stored), false, String(stored));
  }
  assert.equal(state.calls, before, '沒有任何一個被拿去算');
  // 對照組：格式正確的那一個驗得過。
  assert.equal(await hasher.verify(GOOD, good), true);
});

test('密碼先做 NFKC 正規化：同一個字的不同編碼算出同一個雜湊', async () => {
  const { hasher } = createTestPasswords();
  const composed = 'café-au-lait-2026'; // é 是一個碼位
  const decomposed = 'café-au-lait-2026'; // e 加上結合用的重音符號
  assert.notEqual(composed, decomposed);
  const stored = await hasher.hash(composed);
  assert.equal(await hasher.verify(decomposed, stored), true);
  assert.equal(await hasher.verify('cafe-au-lait-2026', stored), false);
});

test('hash 與 verify 不收空字串、非字串、長到不可能是密碼的輸入', async () => {
  const { kdf, state } = countingKdf();
  const hasher = createPasswordHasher({ kdf, params: FAST_SCRYPT });
  const stored = await hasher.hash(GOOD);
  const before = state.calls;
  for (const input of ['', null, undefined, 123, 'x'.repeat(PASSWORD_MAX_UNITS + 1), 'x'.repeat(1_000_000)]) {
    await assert.rejects(() => hasher.hash(input), TypeError);
    await assert.rejects(() => hasher.verify(input, stored), TypeError);
  }
  assert.equal(state.calls, before);
});

test('nodeKdf.equal：內容相同才是 true，長度不同不丟錯', () => {
  assert.equal(nodeKdf.equal(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3)), true);
  assert.equal(nodeKdf.equal(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 4)), false);
  assert.equal(nodeKdf.equal(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2)), false);
});

// ── 同時進行的數量 ──────────────────────────────────────────────────────────

test('同時進行的雜湊不超過 maxConcurrent，其餘排隊，先到的先做', async () => {
  const { kdf, state } = countingKdf({ delayMs: 5 });
  const hasher = createPasswordHasher({ kdf, params: FAST_SCRYPT, maxConcurrent: 3, maxQueue: 100 });
  const order = [];
  await Promise.all(Array.from({ length: 20 }, (_, i) => hasher.hash(GOOD).then(() => order.push(i))));
  assert.equal(state.calls, 20);
  assert.equal(state.peak, 3);
  assert.equal(hasher.stats().peak, 3);
  assert.deepEqual(order.slice().sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i));
  assert.deepEqual({ active: hasher.stats().active, waiting: hasher.stats().waiting }, { active: 0, waiting: 0 });
});

test('排隊也有上限：超過就丟 HasherBusyError，排隊中的照樣做完，之後恢復正常', async () => {
  const { kdf, state } = countingKdf({ delayMs: 20 });
  const hasher = createPasswordHasher({ kdf, params: FAST_SCRYPT, maxConcurrent: 1, maxQueue: 2 });
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => hasher.hash(GOOD)));
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'rejected', 'rejected']);
  for (const r of results.slice(3)) assert.ok(r.reason instanceof HasherBusyError);
  assert.equal(state.calls, 3, '被拒絕的沒有進到 kdf');
  assert.equal(state.peak, 1);
  // 一個工作失敗（kdf 丟錯）也要把名額還回去，不然之後全部卡住。
  const failing = createPasswordHasher({ kdf: { derive: async () => Promise.reject(new Error('boom')), equal: nodeKdf.equal }, maxConcurrent: 1 });
  await assert.rejects(() => failing.hash(GOOD), /boom/);
  await assert.rejects(() => failing.hash(GOOD), /boom/);
  assert.equal(failing.stats().active, 0);
  assert.match(await hasher.hash(GOOD), /^scrypt\$/);
});

test('verifyDummy：排隊已滿時丟 HasherBusyError，但不會把失敗留著；之後照常回 false', async () => {
  // 假雜湊在第一次用到時才產生。那一次如果剛好排不進去，失敗的結果不能被記住：
  // 否則之後每個不存在的帳號都回 503、存在的回 401，從回應就分得出帳號存不存在。
  const { kdf, state } = countingKdf({ delayMs: 20 });
  const hasher = createPasswordHasher({ kdf, params: FAST_SCRYPT, maxConcurrent: 1, maxQueue: 1 });
  const busy = [hasher.hash(GOOD), hasher.hash(GOOD)]; // 一個進行中，一個排隊
  await assert.rejects(() => hasher.verifyDummy(GOOD), HasherBusyError);
  await assert.rejects(() => hasher.verifyDummy(GOOD), HasherBusyError);
  await Promise.all(busy);
  const before = state.calls;
  assert.equal(await hasher.verifyDummy(GOOD), false);
  assert.equal(state.calls, before + 2, '產生假雜湊一次，比對一次');
  assert.equal(await hasher.verifyDummy(GOOD), false);
  assert.equal(state.calls, before + 3, '之後每次只算一次');
});

test('createPasswordHasher：沒有 kdf 或上限不是正整數時直接丟錯', () => {
  assert.throws(() => createPasswordHasher({}), TypeError);
  assert.throws(() => createPasswordHasher({ kdf: { derive() {} } }), TypeError);
  for (const bad of [0, -1, 1.5, Number.NaN, '2']) {
    assert.throws(() => createPasswordHasher({ kdf: nodeKdf, maxConcurrent: bad }), RangeError);
    assert.throws(() => createPasswordHasher({ kdf: nodeKdf, maxQueue: bad }), RangeError);
  }
});

// ── 規則 ────────────────────────────────────────────────────────────────────

test('帳號：4 到 30 個字的英數與 . _ -，轉成小寫；其他的回 null', () => {
  assert.equal(normalizeUsername('Alice'), 'alice');
  assert.equal(normalizeUsername('a.b_c-9'), 'a.b_c-9');
  assert.equal(normalizeUsername('ABCD'), 'abcd');
  assert.equal(normalizeUsername('x'.repeat(30)), 'x'.repeat(30));
  const invalid = ['abc', 'x'.repeat(31), '', 'has space', ' alice', 'alice ', 'ali|ce', "ali'ce", 'ali\u0000ce', 'ａｌｉｃｅ', 'alicé', null, undefined, 42, ['alice']];
  for (const raw of invalid) assert.equal(normalizeUsername(raw), null, JSON.stringify(raw));
});

test('密碼：12 到 128 個字，不在常見密碼清單裡，不能和帳號相同', () => {
  const { policy } = createTestPasswords();
  assert.equal(policy.check(GOOD), null);
  assert.equal(policy.check('x7!kQ2#vLp9z'), null); // 剛好 12
  assert.equal(policy.check('x7!kQ2#vLp9'), 'too_short'); // 11
  assert.equal(policy.check('Zq'.repeat(64)), null); // 剛好 128
  assert.equal(policy.check(`${'Zq'.repeat(64)}!`), 'too_long'); // 129
  assert.equal(policy.check('x'.repeat(1_000_000)), 'too_long');
  for (const raw of ['', null, undefined, 123456789012, {}]) assert.equal(policy.check(raw), 'too_short', String(raw));
  // 長度以字計：12 個表情符號在 JavaScript 是 24 個單位，但算 12 個字。
  assert.equal(policy.check('🔑'.repeat(11)), 'too_short');
  assert.equal(policy.check('🔑🔐🔒🔓'.repeat(3)), null);
  // 和帳號相同（不分大小寫）。
  assert.equal(policy.check('alice.the.admin', { username: 'alice.the.admin' }), 'same_as_username');
  assert.equal(policy.check('Alice.The.Admin', { username: 'alice.the.admin' }), 'same_as_username');
  assert.equal(policy.check('alice.the.admin', { username: 'bob.the.admin' }), null);
});

test('常見密碼清單：1 萬筆、全部是 12 碼以上的小寫，比對不分大小寫', () => {
  const list = loadCommonPasswords();
  assert.equal(list.length, 10_000);
  assert.equal(new Set(list).size, 10_000);
  for (const entry of list) assert.match(entry, /^[\x21-\x7e]{12,128}$/);
  assert.ok(list.every((entry) => entry === entry.toLowerCase()));

  const { policy } = createTestPasswords();
  assert.equal(policy.size, 10_000);
  for (const common of ['1qaz2wsx3edc', '1QAZ2WSX3EDC', 'q1w2e3r4t5y6', list[9_999], list[5_000].toUpperCase()]) {
    assert.equal(policy.check(common), 'common', common);
  }
  // 對照組：清單是空的時候，同樣的密碼過得了。
  assert.equal(createPasswordPolicy([]).check('1qaz2wsx3edc'), null);
});
