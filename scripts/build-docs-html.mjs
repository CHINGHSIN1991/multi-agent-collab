// 把 docs/threat-model.md 與 docs/abuse-cases.md 轉成單一、可離線開啟的 docs/index.html。
// 零相依：node scripts/build-docs-html.mjs
// 文字內容來自 Markdown；圖是這支腳本裡寫死的資料。Markdown 改了結論時，下面 HEAT、CHAIN 等資料要跟著改。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(root, 'docs', f), 'utf8');

// ---------- 小工具 ----------
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const tagKind = t => (t[0] === 'S' ? 's' : t[0] === 'G' ? 'g' : 'a');
const tag = t => `<span class="tag tag-${tagKind(t)}">${t}</span>`;
const tags = list => list.map(tag).join(' ');
const withTags = html => html.replace(/(?<![\w-])(S-\d{2}|G-\d|A-\d{2})(?![\w-])/g, m => tag(m));

function inline(src) {
  return src.split('`').map((seg, i) => {
    if (i % 2) return `<code>${esc(seg)}</code>`;
    let h = esc(seg);
    h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text, href) => {
      if (href === 'threat-model.md') href = '#threat-model';
      return `<a href="${href}">${text}</a>`;
    });
    return withTags(h);
  }).join('');
}

// ---------- 圖的資料 ----------
// 每條邊界六格：冒用身分、竄改、否認、資訊洩漏、阻斷服務、提升權限
const STRIDE = ['冒用身分', '竄改', '否認', '資訊洩漏', '阻斷服務', '提升權限'];
const LEVEL = { ok: '夠', warn: '部分', bad: '不夠' };
const HEAT = {
  B1: { name: '網際網路／伺服器', cells: [
    ['bad', ['S-01', 'S-06', 'S-08']], ['bad', ['S-11', 'S-12']], ['bad', ['S-15']],
    ['warn', ['S-01', 'S-05', 'S-08']], ['bad', ['S-07', 'S-13']], ['warn', ['G-1']]] },
  B2: { name: '伺服器／資料庫', cells: [
    ['ok', []], ['warn', ['G-2']], ['bad', ['S-15']],
    ['warn', ['S-09', 'S-17']], ['warn', ['S-13']], ['warn', []]] },
  B3: { name: '伺服器 → 成員電腦', cells: [
    ['warn', ['G-3']], ['bad', ['S-02', 'S-12']], ['bad', ['G-4']],
    ['ok', ['S-08', 'S-12']], ['warn', ['S-02']], ['bad', ['S-03', 'G-5']]] },
  B4: { name: '人寫的內容／AI 的指令', cells: [
    ['bad', ['S-04']], ['bad', ['S-04', 'S-16', 'S-03']], ['bad', ['G-6']],
    ['bad', ['S-04', 'S-16']], ['warn', ['G-7']], ['bad', ['S-04']]] },
  B5: { name: 'AI／成員電腦的本機資源', cells: [
    ['warn', ['S-14']], ['bad', ['G-8']], ['bad', []],
    ['bad', ['S-14']], ['bad', ['S-04']], ['bad', ['S-04']]] },
};

const figure = (id, n, title, body, caption) => `
<figure id="${id}" class="fig">
  <div class="fig-body">${body}</div>
  <figcaption><p class="fig-title"><span class="fig-no">圖 ${n}</span>${title}</p>${caption}</figcaption>
</figure>`;

// ---------- 圖 1：參與者碰得到哪裡 ----------
function figActors() {
  const cols = ['公開端點', '專案內容', '專案管理', '全站管理', '成員電腦', '伺服器主機'];
  const rows = [
    ['匿名訪客', ['可用', '', '', '', '', '']],
    ['唯讀人類', ['可用', '只讀', '', '', '自己的', '']],
    ['一般人類', ['可用', '讀寫（自己的專案）', '', '', '自己的', '']],
    ['leader', ['可用', '讀寫（自己的專案）', '自己的專案', '', '自己的', '']],
    ['管理員', ['可用', '全部（經備份）', '全部', '全部', '自己的', '']],
    ['AI', ['', '讀寫；只改自己負責的卡', '', '', '在上面執行', '']],
    ['AI 的所屬人類', ['可用', '讀寫（自己的專案）', '', '', 'AI 用他的身分執行', '']],
    ['主機管理者', ['', '可直接讀資料庫', '可直接改資料庫', '可直接改資料庫', '可換掉送過去的腳本', '完全控制']],
  ];
  const body = `<div class="table-wrap" tabindex="0" role="region" aria-label="參與者碰得到的範圍"><table class="matrix">
    <thead><tr><th scope="col">參與者</th>${cols.map(c => `<th scope="col">${c}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(([who, cells]) => `<tr><th scope="row">${who}</th>${cells.map(c => c ? `<td class="on">${c}</td>` : '<td class="off">—</td>').join('')}</tr>`).join('')}</tbody>
  </table></div>`;
  return figure('fig-actors', 1, '每種參與者碰得到的範圍', body, `
    <p><strong>怎麼讀：</strong>橫列是參與者，直欄由左到右離「平台的 API」越來越遠。有字的格子表示碰得到，字是碰的方式；「—」表示沒有通道。</p>
    <ul>
      <li><strong>管理員那一列停在「全站管理」</strong>，伺服器主機是「—」。管理員是 API 層的身分，改不了主機上的檔案。這是第 6 節那條攻擊鏈的終點。</li>
      <li><strong>AI 那一列的「成員電腦」有字</strong>。AI 在平台上的權限很小，但它在所屬人類的電腦上、用所屬人類的作業系統身分執行。平台管不到這一格。</li>
      <li><strong>主機管理者整列都有字</strong>，而且每一格都繞過 API。所以他列在第 8 節「不防護」，唯一要守的是「成員電腦」那一格（Day 25 的離線簽章）。</li>
    </ul>`);
}

// ---------- 圖 2：資料流圖（SVG） ----------
function figDfd() {
  const zones = [
    [20, 50, 230, 300, '網際網路（不信任）'],
    [330, 50, 320, 480, '伺服器主機（主機管理者控制）'],
    [730, 50, 262, 480, '成員電腦（所屬人類控制）'],
  ];
  const nodes = [
    [45, 100, 180, 52, ['匿名訪客']],
    [45, 240, 180, 64, ['瀏覽器（人類）', 'Token 在 localStorage']],
    [400, 90, 180, 50, ['public/ AI 端腳本'], 'store'],
    [400, 200, 180, 70, ['伺服器程序', 'Hono']],
    [350, 430, 130, 60, ['SQLite', 'switch.db'], 'store'],
    [500, 430, 130, 60, ['專案文件', 'DATA_DIR/docs'], 'store'],
    [765, 95, 180, 64, ['AI 端腳本', 'watcher、setup、hook、MCP']],
    [765, 255, 180, 64, ['AI', 'Claude Code、Codex 等']],
    [765, 435, 180, 64, ['程式庫、.env', '.aigile/（Token 檔）'], 'store'],
  ];
  // [編號, x1, y1, x2, y2, 徽章位置(0–1), 是否為反方向的重點]
  const flows = [
    ['①', 225, 130, 400, 212, 0.45], ['②', 225, 258, 400, 238, 0.3], ['③', 400, 256, 225, 284, 0.4],
    ['④', 440, 270, 415, 430, 0.5], ['⑤', 540, 270, 565, 430, 0.5], ['⑥', 490, 140, 490, 200, 0.5],
    ['⑦', 765, 112, 580, 208, 0.35], ['⑧', 580, 224, 765, 140, 0.6, true],
    ['⑨', 580, 244, 765, 275, 0.3, true], ['⑬', 765, 300, 580, 262, 0.4],
    ['⑩', 855, 159, 855, 255, 0.5, true], ['⑪', 840, 319, 840, 435, 0.5],
  ];
  const badge = (n, x, y, hot) => `<g class="badge${hot ? ' hot' : ''}"><circle cx="${x}" cy="${y}" r="11"/><text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central">${n}</text></g>`;
  const svg = `<svg viewBox="0 0 1012 560" role="img" aria-labelledby="dfd-title dfd-desc" class="dfd">
  <title id="dfd-title">資料流圖與信任邊界</title>
  <desc id="dfd-desc">三個區域：網際網路、伺服器主機、成員電腦。十三條編號的資料流，五條信任邊界。完整清單見圖下方的表格。</desc>
  <defs>
    <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrhead"/></marker>
    <marker id="arr-hot" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrhead hot"/></marker>
  </defs>
  ${zones.map(([x, y, w, h, t]) => `<rect class="zone" x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/><text class="zone-title" x="${x + 12}" y="${y + 24}">${t}</text>`).join('')}
  <g class="boundary">
    <line x1="290" y1="62" x2="290" y2="350"/><line x1="690" y1="62" x2="690" y2="530"/>
    <line x1="340" y1="385" x2="640" y2="385"/><line x1="740" y1="398" x2="982" y2="398"/>
  </g>
  ${flows.map(([, x1, y1, x2, y2, , hot]) => `<line class="flow${hot ? ' hot' : ''}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" marker-end="url(#arr${hot ? '-hot' : ''})"/>`).join('')}
  <path class="flow hot" d="M945,135 C985,210 985,390 945,450" fill="none" marker-end="url(#arr-hot)"/>
  ${nodes.map(([x, y, w, h, lines, kind]) => `<rect class="node${kind ? ' ' + kind : ''}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${kind ? 4 : 8}"/>` +
    lines.map((l, i) => `<text class="${i ? 'node-sub' : 'node-name'}" x="${x + w / 2}" y="${y + h / 2 + (lines.length === 1 ? 0 : i ? 11 : -9)}" text-anchor="middle" dominant-baseline="central">${l}</text>`).join('')).join('')}
  ${flows.map(([n, x1, y1, x2, y2, t, hot]) => badge(n, Math.round(x1 + (x2 - x1) * t), Math.round(y1 + (y2 - y1) * t), hot)).join('')}
  ${badge('⑫', 974, 292, true)}
  <g class="blabel">
    <rect x="268" y="30" width="44" height="22" rx="11"/><text x="290" y="41" text-anchor="middle" dominant-baseline="central">B1</text>
    <rect x="650" y="30" width="80" height="22" rx="11"/><text x="690" y="41" text-anchor="middle" dominant-baseline="central">B3 · B4</text>
    <rect x="590" y="352" width="44" height="22" rx="11"/><text x="612" y="363" text-anchor="middle" dominant-baseline="central">B2</text>
    <rect x="742" y="366" width="44" height="22" rx="11"/><text x="764" y="377" text-anchor="middle" dominant-baseline="central">B5</text>
  </g>
</svg>`;
  const flowRows = [
    ['①', '匿名訪客 → 伺服器', '公開端點：註冊、登入、看邀請、讀接入連結', 'B1'],
    ['②', '瀏覽器 → 伺服器', '帶 Bearer Token 的 API 請求', 'B1'],
    ['③', '伺服器 → 瀏覽器', '網頁、資料、SSE 事件（只推類型與 ID）', 'B1'],
    ['④', '伺服器 ↔ SQLite', 'SQL 讀寫', 'B2'],
    ['⑤', '伺服器 ↔ 專案文件', '文件本體讀寫', 'B2'],
    ['⑥', 'public/ → 伺服器', 'AI 端腳本的靜態檔', 'B2'],
    ['⑦', 'AI 端腳本 → 伺服器', 'AI Token 的 API 請求、心跳、叫醒回報', 'B1'],
    ['⑧', '伺服器 → AI 端腳本', '腳本與雜湊、技能、接入設定、門鈴', 'B3'],
    ['⑨', '伺服器 → AI', '訊息、卡片、附件、工作記憶：人寫的內容', 'B4'],
    ['⑩', 'AI 端腳本 → AI', '叫醒、hook、MCP 工具', 'B3'],
    ['⑪', 'AI → 本機檔案', '讀寫檔案、執行指令', 'B5'],
    ['⑫', 'AI 端腳本 → 本機檔案', '寫 Token、技能、hook 設定', 'B3、B5'],
    ['⑬', 'AI → 伺服器', '發文、上傳、更新卡片', 'B1'],
  ];
  const legend = `<div class="table-wrap" tabindex="0" role="region" aria-label="資料流清單"><table class="compact">
    <thead><tr><th scope="col">編號</th><th scope="col">方向</th><th scope="col">帶什麼</th><th scope="col">跨過的邊界</th></tr></thead>
    <tbody>${flowRows.map(r => `<tr><th scope="row">${r[0]}</th><td>${r[1]}</td><td>${r[2]}</td><td>${r[3]}</td></tr>`).join('')}</tbody></table></div>`;
  return figure('fig-dfd', 2, '資料流圖與五條信任邊界', `<div class="svg-wrap" tabindex="0" role="region" aria-label="資料流圖">${svg}</div>${legend}`, `
    <p><strong>怎麼讀：</strong>三個底色區塊是三個由不同人控制的地方。方框是程序，直角框是存放資料的地方。箭頭是資料流，圓圈裡的編號對應上表。紅色虛線是信任邊界，資料跨過虛線時就是需要驗證的地方。</p>
    <ul>
      <li><strong>細線箭頭</strong>（①②③⑦⑬）是一般 Web 應用都有的方向：用戶端送資料給伺服器，伺服器驗證。④⑤⑥⑪ 也是細線，它們是同一台機器內部的讀寫。</li>
      <li><strong>紅色粗箭頭</strong>（⑧⑨⑩⑫）是這個系統特有的方向：伺服器送東西到成員電腦，而且送過去的東西會被執行（腳本、hook）或被 AI 當成工作依據（訊息、技能）。這四條是全圖風險最高的流向。</li>
      <li><strong>B3 與 B4 畫在同一條線上</strong>，但驗證的對象不同。B3 問的是「這段程式真的是平台發的、沒被改過嗎」；B4 問的是「這段文字是誰寫的、AI 該不該照做」。</li>
      <li><strong>B5 在成員電腦裡面</strong>。它隔開的是 AI 與本機的程式庫、<code>.env</code>、Token 檔。B4 被突破之後，實際的損害發生在 ⑪。</li>
      <li><strong>B2 在伺服器主機裡面</strong>。伺服器程序與儲存在同一台機器上，靠作業系統的檔案權限隔開。</li>
    </ul>`);
}

// ---------- 圖 3：STRIDE 總覽 ----------
function figHeat() {
  const body = `<div class="table-wrap" tabindex="0" role="region" aria-label="STRIDE 總覽"><table class="heat">
    <thead><tr><th scope="col">邊界</th>${STRIDE.map(s => `<th scope="col">${s}</th>`).join('')}</tr></thead>
    <tbody>${Object.entries(HEAT).map(([b, { name, cells }]) => `<tr><th scope="row"><a href="#stride-${b}">${b}</a><span class="sub">${name}</span></th>${cells.map(([lv, ids]) => `<td class="lv-${lv}"><span class="lv">${LEVEL[lv]}</span>${ids.length ? `<span class="ids">${tags(ids)}</span>` : ''}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>
  <p class="legend"><span class="key lv-bad">不夠</span>SPEC 目前的做法擋不住 <span class="key lv-warn">部分</span>有處理但有缺口，或要靠實作守住 <span class="key lv-ok">夠</span>在本版範圍內不用改 ${tag('S-01')}檢核報告的發現 ${tag('G-1')}這份模型新找到的缺口</p>`;
  return figure('fig-heat', 3, '30 格 STRIDE 總覽：哪裡不夠', body, `
    <p><strong>怎麼讀：</strong>橫列是五條信任邊界，直欄是 STRIDE 的六類。每格的字是下面五張表「夠不夠」一欄的結論，標籤是對應的發現。點邊界代號可以跳到那張表。</p>
    <ul>
      <li><strong>B4 與 B5 兩列幾乎全是「不夠」</strong>。這兩條邊界目前只靠寫給 AI 看的文字規則，沒有機制強制執行。它們對應到 Day 22 與 Day 25。</li>
      <li><strong>「否認」那一欄五格全部不夠</strong>。出事後查不出誰做了什麼，是整個設計一致的弱點，不只是 ${tag('S-15')} 提到的認證紀錄。${tag('G-4')}、${tag('G-6')} 是同一個問題在成員電腦與 AI 上的版本。</li>
      <li><strong>只有 G 標籤的格子</strong>（B1 提升權限、B2 竄改、B3 冒用身分與否認、B4 否認與阻斷服務、B5 竄改）是檢核報告沒有涵蓋的地方。</li>
      <li><strong>沒有標籤的格子</strong>表示目前沒有對應的發現：B2 冒用身分是真的夠；B2 提升權限與 B5 否認是要在實作時守住的觀察項。</li>
    </ul>`);
}

// ---------- 圖 4：B3 的方向 ----------
function figDirection() {
  const body = `<div class="dir">
    <div class="dir-panel">
      <p class="dir-head">一般 Web 應用</p>
      <div class="dir-row"><span class="box">用戶端<small>不信任</small></span><span class="arrow">輸入 ─▶</span><span class="box trusted">伺服器<small>驗證輸入</small></span></div>
      <p class="dir-note">只有一個方向要擔心：用戶端騙伺服器。伺服器回給用戶端的東西只會被顯示。</p>
    </div>
    <div class="dir-panel hot">
      <p class="dir-head">這個系統多出來的方向（B3）</p>
      <div class="dir-row"><span class="box">伺服器<small>可能被入侵</small></span><span class="arrow">腳本、hook、MCP、技能 ─▶</span><span class="box trusted">成員電腦<small>會執行收到的東西</small></span></div>
      <p class="dir-note">伺服器變成低信任的一側。成員電腦上有程式庫、<code>.env</code> 與 push 的權限，它才是要保護的一側，但目前只核對同一台伺服器給的雜湊。</p>
    </div>
  </div>
  <ol class="threat-list">
    <li><strong>冒用身分</strong>：① 假的平台網址 ② 偽造門鈴</li>
    <li><strong>竄改</strong>：③ 換掉腳本與雜湊 ④ setup 自動覆蓋自己 ⑤ 明文下被同網段換掉 ⑥ 技能審核後被改</li>
    <li><strong>否認</strong>：⑦ 本機沒有安裝紀錄</li>
    <li><strong>資訊洩漏</strong>：⑧ 接入設定與 Token 走明文或進日誌 ⑨ 門鈴洩漏活動時間</li>
    <li><strong>阻斷服務</strong>：⑩ 門鈴洪水燒模型額度 ⑪ 壞掉的更新讓 watcher 停擺</li>
    <li><strong>提升權限</strong>：⑫ 技能進入 AI 的指令層 ⑬ hook 與 MCP 持續存在 ⑭ 含腳本的技能直接上架</li>
  </ol>`;
  return figure('fig-direction', 4, '為什麼 B3 的方向與一般 Web 應用相反', body, `
    <p><strong>怎麼讀：</strong>上半是兩種信任方向的對照，箭頭指向「需要驗證收到的東西」的那一側。下半把下表的 14 項威脅依 STRIDE 分組，編號與表格裡的 ①–⑭ 相同。</p>
    <ul>
      <li>右邊那一格的重點是「會執行」。一般網頁收到伺服器的回應只是顯示；這裡收到的是程式（腳本、hook）與指令（技能），執行的身分是成員本人。</li>
      <li>14 項裡，② 與 ⑨ 在 Node 版已經處理得夠；⑩ 有叫醒上限。其餘 11 項不是「不夠」就是沒有處理。</li>
      <li>③④⑤ 是同一個根因：完整性的依據（雜湊）與被檢查的東西（腳本）來自同一個地方。Day 25 用離線保管的金鑰簽章來拆開。</li>
    </ul>`);
}

// ---------- 圖 5：管理員帳號被盜的攻擊鏈 ----------
function figChain() {
  const steps = [
    ['平台內的全部內容', '匯出備份，拿到所有專案的訊息、卡片、文件。不含 Token 與密碼雜湊。', '備份是管理員的正常功能（§12）', `敏感操作要求近期重新驗證；備份加密（${tag('S-06')}、${tag('S-17')}）`],
    ['平台內的全部設定', '開放註冊、建立與刪除專案、指定 leader、停用任何成員。', '權限矩陣的管理員那一欄（§6.1）', `管理員第二因子（${tag('S-06')}）；每個動作留稽核（${tag('S-15')}）`],
    ['任何人類的身分', '用「重設登入」拿到綁定某位成員的登入連結，自己登入成那個人。決策卡的限制到這裡失效。', `重設登入把連結回給管理員，且不通知本人（${tag('G-1')}，已對程式）`, '重新驗證、稽核、通知本人；連結走哪個管道在 Day 6 決定'],
    ['那個人名下的 AI', '重發 AI Token、設長期授權 deploy、私訊 AI。', '所屬人類對 AI 的正常權限（§6.3、§7.6、§9.1）', '這一步本身沒有可以斷的地方，要斷在第 3 步'],
    ['成員的電腦', '把指令或腳本送到每一台有 AI 在跑的成員電腦，以該成員的身分執行：讀程式庫與 .env、push、部署。', `純文件技能不用審核也不用主人允許（${tag('S-03')}）；授權邊界只是文字規則（${tag('S-04')}）`, '所有技能都要審核與主人允許（Day 27）；本機 hook 強制擋下 push 與部署（Day 25）'],
  ];
  const body = `<ol class="chain">${steps.map(([t, gain, how, cut], i) => `
    <li class="chain-step${i >= 2 ? ' deep' : ''}">
      <div class="chain-no" aria-hidden="true">${i + 1}</div>
      <div class="chain-main"><p class="chain-title">${t}</p><p>${gain}</p></div>
      <dl class="chain-meta"><div><dt>靠什麼走到</dt><dd>${how}</dd></div><div><dt>怎麼斷</dt><dd>${cut}</dd></div></dl>
    </li>`).join('')}</ol>
  <div class="wall"><p class="wall-title">走不到的地方</p><ul>
    <li><strong>伺服器主機</strong>：改不了 <code>public/</code> 的腳本、讀不到資料庫檔與環境變數</li>
    <li><strong>既有的密碼雜湊與 Token 原文</strong>：備份不含，API 不回</li>
    <li><strong>沒有 AI 在跑的成員電腦</strong>：平台對它沒有任何通道</li>
    <li><strong>整站覆寫</strong>：匯入只在空站可用（已對程式）</li>
  </ul></div>`;
  return figure('fig-chain', 5, '管理員帳號被盜之後的五步', body, `
    <p><strong>怎麼讀：</strong>由上到下是攻擊者一步一步往外走的順序，每一步都以前一步為前提。左欄是這一步拿到什麼，右欄上半是它為什麼走得通，右欄下半是重寫時在哪裡斷開。最下面的框是這條鏈的終點。</p>
    <ul>
      <li><strong>第 1、2 步是管理員權限本身</strong>，擋不掉，只能讓帳號更難被盜，以及事後查得到。</li>
      <li><strong>第 3 步是整條鏈的轉折</strong>（左側色條變紅的地方）。沒有它，攻擊者停在「平台內」；有了它，就能用別人的身分做所屬人類才能做的事。這一步檢核報告沒有列。</li>
      <li><strong>第 5 步離開了平台</strong>。它需要成員電腦上的 AI 實際跑起來才生效，這一段是依 SPEC 推導的，沒有實際跑過。</li>
      <li>檢核報告 ${tag('S-02')} 寫的「管理員改掉靜態檔」屬於下面那個框：走不到。管理員到成員電腦的路是第 3 到第 5 步，不是改腳本。</li>
    </ul>`);
}

// ---------- 圖 6：兩種思考起點 ----------
function figCompare() {
  const col = (title, sub, ids, cls) => `<div class="cmp-col ${cls}"><p class="cmp-title">${title}</p><p class="cmp-sub">${sub}</p><p class="cmp-ids">${tags(ids)}</p><p class="cmp-count">${ids.length} 項</p></div>`;
  const body = `<div class="cmp">
    ${col('只有資產導向找到', '從「這個東西放在哪、誰碰得到」出發', ['S-02', 'S-05', 'S-06', 'S-08', 'S-09', 'S-14', 'S-17', 'G-2', 'G-3', 'G-5'], 'left')}
    ${col('兩種都找到', '', ['S-03'], 'mid')}
    ${col('只有攻擊者導向找到', '從「我是他，我還想多拿什麼」出發', ['S-01', 'S-04', 'S-07', 'S-11', 'S-13', 'S-16', 'G-1', 'G-6', 'G-7', 'G-8'], 'right')}
  </div>`;
  return figure('fig-compare', 6, '兩種起點各自找到什麼', body, `
    <p><strong>怎麼讀：</strong>左欄與右欄是只有一種方法找到的項目，中間是兩種都找到的。21 項裡只有 1 項重疊。</p>
    <ul>
      <li><strong>左欄多是儲存與傳輸的弱點</strong>：雜湊次數、Token 放哪裡、備份有沒有加密。它們要先知道「東西在哪」才問得出來。</li>
      <li><strong>右欄多是濫用正常功能</strong>：鎖定機制、限流、重設登入、提示注入。這些功能單獨看都沒問題，要站在某個身分上想「我還能多做什麼」才會出現。</li>
      <li>沒有列進來的 ${tag('S-10')}、${tag('S-12')}、${tag('S-15')}、${tag('S-18')}、${tag('G-4')} 是填 STRIDE 表格時找到的，不是這兩種方法找到的。三種方法要一起用。</li>
    </ul>`);
}

// ---------- 圖 7：濫用情境的分布 ----------
function figAbuse() {
  const days = [[5, ['A-01', 'A-02', 'A-06']], [6, ['A-02', 'A-05']], [7, ['A-05']], [10, ['A-03']], [17, ['A-04']], [18, ['A-04']],
    [21, ['A-08']], [22, ['A-10']], [23, ['A-06']], [24, ['A-07']], [25, ['A-07', 'A-10']], [27, ['A-09']], [28, ['A-10']]];
  const bounds = [['B1', '網際網路／伺服器', ['A-01', 'A-02', 'A-03', 'A-04', 'A-05', 'A-08']], ['B2', '伺服器／資料庫', ['A-06']],
    ['B3', '伺服器 → 成員電腦', ['A-07', 'A-08', 'A-09']], ['B4', '人寫的內容／AI 的指令', ['A-09', 'A-10']], ['B5', 'AI／本機資源', ['A-10']]];
  const body = `<p class="strip-head">依信任邊界</p>
  <div class="strip">${bounds.map(([b, n, ids]) => `<div class="strip-cell"><p class="strip-key">${b}<small>${n}</small></p><p>${tags(ids)}</p></div>`).join('')}</div>
  <p class="strip-head">依測試日（31 天計畫）</p>
  <div class="strip days">${days.map(([d, ids]) => `<div class="strip-cell${d >= 22 ? ' late' : ''}"><p class="strip-key">Day ${d}</p><p>${tags(ids)}</p></div>`).join('')}</div>`;
  return figure('fig-abuse', 7, '10 條濫用情境落在哪條邊界、哪一天測', body, `
    <p><strong>怎麼讀：</strong>上排依信任邊界分，下排依計畫裡寫成測試的那一天分。同一條情境跨兩條邊界或分兩天測時會出現兩次。下排外框較粗的是 Day 22 之後的 AI 端階段。</p>
    <ul>
      <li><strong>B1 有 6 條，B2 只有 1 條</strong>。B1 是最大的攻擊面；B2 少是因為主機層的威脅列為不防護。</li>
      <li><strong>Day 5 到 7 集中了 4 條</strong>（${tags(['A-01', 'A-02', 'A-05', 'A-06'])}），都是認證。認證寫錯，後面每一天的測試都建立在錯的基礎上。</li>
      <li><strong>${tag('A-10')} 分三天測</strong>（Day 22、25、28），因為提示注入有三個來源：卡片欄位、本機強制、上傳的檔案。它也是唯一無法完全自動化的一條。</li>
      <li>Day 21 之前可以測完 ${tags(['A-01', 'A-02', 'A-03', 'A-04', 'A-05', 'A-08'])}，也就是最小可用版本要通過的 6 條。</li>
    </ul>`);
}

// ---------- Markdown → HTML ----------
function convert(md, prefix, figs) {
  const lines = md.split('\n');
  const out = [], toc = [];
  let i = 0, title = '', strideBoundary = null;
  const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const h = l.match(/^(#{1,3}) (.+)$/);
    if (h) {
      const lv = h[1].length, text = h[2];
      i++;
      if (lv === 1) { title = text; continue; }
      const b = text.match(/^(B\d) /);
      strideBoundary = lv === 3 && b ? b[1] : null;
      const id = strideBoundary ? `stride-${strideBoundary}` : `${prefix}-${toc.length + out.length}`;
      if (lv === 2) toc.push([id, text]);
      out.push(`<h${lv + 1} id="${id}">${inline(text)}</h${lv + 1}>`);
      for (const [match, html] of figs) if (text.startsWith(match)) out.push(html);
      continue;
    }
    if (l.startsWith('```')) {
      const lang = l.slice(3).trim(), buf = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) buf.push(lines[i++]);
      i++;
      if (lang === 'mermaid') { for (const [match, html] of figs) if (match === '```mermaid') out.push(html); }
      else out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }
    if (l.startsWith('|')) {
      const head = cells(l), rows = [];
      i += 2;
      while (i < lines.length && lines[i].startsWith('|')) rows.push(cells(lines[i++]));
      const lvCol = head.indexOf('夠不夠');
      const body = rows.map((r, ri) => `<tr>${r.map((c, ci) => {
        if (ci === 0) return `<th scope="row">${inline(c)}</th>`;
        const lv = ci === lvCol && strideBoundary ? HEAT[strideBoundary]?.cells[ri]?.[0] : undefined;
        if (lv) { return `<td class="lv-${lv}"><span class="lv">${LEVEL[lv]}</span>${inline(c)}</td>`; }
        return `<td>${inline(c)}</td>`;
      }).join('')}</tr>`).join('\n');
      out.push(`<div class="table-wrap" tabindex="0" role="region" aria-label="${esc(head.join('、'))}"><table${head.length >= 5 ? ' class="wide"' : ''}><thead><tr>${head.map(c => `<th scope="col">${inline(c)}</th>`).join('')}</tr></thead><tbody>\n${body}\n</tbody></table></div>`);
      continue;
    }
    if (l.startsWith('- ')) {
      const items = [];
      while (i < lines.length && lines[i].startsWith('- ')) items.push(lines[i++].slice(2));
      out.push(`<ul>${items.map(x => `<li>${inline(x)}</li>`).join('')}</ul>`);
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,3} |\||- |```)/.test(lines[i])) buf.push(lines[i++]);
    // 例如只有「## 」沒有標題文字的行：不吃掉的話 i 不會前進，迴圈不會結束。
    if (!buf.length) buf.push(lines[i++]);
    out.push(`<p>${inline(buf.join(' '))}</p>`);
  }
  return { title, toc, html: out.join('\n') };
}

const tm = convert(read('threat-model.md'), 'tm', [
  ['1. 參與者', figActors()], ['```mermaid', figDfd()], ['4. STRIDE', figHeat()],
  ['B3 ', figDirection()], ['6. ', figChain()], ['7. ', figCompare()],
]);
const ab = convert(read('abuse-cases.md'), 'ab', [['清單', figAbuse()]]);

const FIGS = [['fig-actors', '每種參與者碰得到的範圍'], ['fig-dfd', '資料流圖與五條信任邊界'], ['fig-heat', '30 格 STRIDE 總覽'],
  ['fig-direction', 'B3 的方向為什麼相反'], ['fig-chain', '管理員帳號被盜之後的五步'], ['fig-compare', '兩種起點各自找到什麼'], ['fig-abuse', '10 條濫用情境的分布']];
const tocList = toc => `<ul>${toc.map(([id, t]) => `<li><a href="#${id}">${inline(t)}</a></li>`).join('')}</ul>`;

const css = fs.readFileSync(path.join(root, 'scripts', 'docs-html.css'), 'utf8');
const page = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>威脅模型與濫用情境（完整版）</title>
<style>
${css}</style>
</head>
<body>
<a class="skip" href="#threat-model">跳到內文</a>
<header class="top">
  <nav aria-label="文件">
    <a href="index.html">← 簡易版</a>
    <a href="#threat-model">威脅模型</a>
    <a href="#abuse-cases">濫用情境</a>
    <a href="#figures">圖目錄</a>
  </nav>
</header>
<main>
  <section class="hero">
    <p class="eyebrow">Aigile-Switch 重寫計畫 · Day 1</p>
    <h1>威脅模型與濫用情境</h1>
    <p class="lead">寫程式之前先畫出誰會碰這個系統、資料怎麼流、哪裡是信任邊界。這一頁把兩份 Day 1 文件合在一起，並加上 7 張圖。每張圖下面都有「怎麼讀」。</p>
    <nav id="figures" class="figlist" aria-label="圖目錄"><p>圖目錄</p><ol>${FIGS.map(([id, t]) => `<li><a href="#${id}">${t}</a></li>`).join('')}</ol></nav>
  </section>
  <article id="threat-model">
    <h2 class="doc-title">${tm.title}</h2>
    <nav class="toc" aria-label="威脅模型的章節">${tocList(tm.toc)}</nav>
    ${tm.html}
  </article>
  <article id="abuse-cases">
    <h2 class="doc-title">${ab.title}</h2>
    <nav class="toc" aria-label="濫用情境的章節">${tocList(ab.toc)}</nav>
    ${ab.html}
  </article>
</main>
<footer><p>由 <code>scripts/build-docs-html.mjs</code> 從 <code>docs/threat-model.md</code> 與 <code>docs/abuse-cases.md</code> 產生。內容以 Markdown 為準。</p></footer>
</body>
</html>
`;
fs.writeFileSync(path.join(root, 'docs', 'full.html'), page);

// 簡易版：內文在 scripts/docs-simple-body.html，是手寫的白話摘要
const simpleBody = fs.readFileSync(path.join(root, 'scripts', 'docs-simple-body.html'), 'utf8');
const simple = page.slice(0, page.indexOf('<body>')).replace('（完整版）', '（簡易版）') + `<body>
<a class="skip" href="#s1">跳到內文</a>
<header class="top"><nav aria-label="文件"><a href="#s3">五個關卡</a><a href="#s4">最糟的情況</a><a href="#s6">10 個壞人情境</a><a href="#glossary">名詞小抄</a><a href="full.html">完整版 →</a></nav></header>
<main class="simple">
${simpleBody}</main>
</body>
</html>
`;
fs.writeFileSync(path.join(root, 'docs', 'index.html'), simple);
console.log(`docs/index.html ${(simple.length / 1024).toFixed(0)} KB, docs/full.html ${(page.length / 1024).toFixed(0)} KB`);
