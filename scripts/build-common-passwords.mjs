// 產生 src/auth/common-passwords.txt：設定密碼時拿來比對的常見密碼清單。
//
// 來源：SecLists（https://github.com/danielmiessler/SecLists，MIT 授權，Copyright (c) 2018 Daniel Miessler）
//   檔案  Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt
//   版本  commit 081acf4308a0822a92d90fbb044f8393985f00ee
//   內容  外洩資料裡最常出現的 100 萬個密碼，依出現次數由多到少排列
//
// 篩選：密碼規則是 12 到 128 碼，比 12 碼短的本來就會被長度檢查擋下，放進清單沒有用。
// 所以只留 12 碼以上、全部是可見 ASCII 字元的，轉成小寫、去掉重複，取最常見的前 10,000 筆。
// （直接拿「最常見的 1 萬個密碼」來用的話，裡面 12 碼以上的不到一百筆。）
//
// 用法：先下載上面那個檔案，再執行
//   node scripts/build-common-passwords.mjs <下載的檔案>
// 這支腳本不連網路，也不是伺服器執行時會用到的程式。
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const LIMIT = 10_000;
const OUT = fileURLToPath(new URL('../src/auth/common-passwords.txt', import.meta.url));

const source = process.argv[2];
if (!source) {
  console.error('usage: node scripts/build-common-passwords.mjs <xato-net-10-million-passwords-1000000.txt>');
  process.exit(1);
}

const seen = new Set();
for (const line of readFileSync(source, 'utf8').split('\n')) {
  if (seen.size >= LIMIT) break;
  if (!/^[\x21-\x7e]{12,128}$/.test(line)) continue;
  seen.add(line.toLowerCase());
}
if (seen.size < LIMIT) {
  console.error(`only ${seen.size} passwords of 12+ characters found; is this the right file?`);
  process.exit(1);
}
writeFileSync(OUT, `${[...seen].join('\n')}\n`);
console.log(`${OUT}: ${seen.size} passwords`);
