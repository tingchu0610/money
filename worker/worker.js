/**
 * Maneki Neko — 登入伺服器（Cloudflare Worker）
 *
 * 讓使用者用 Google 帳號登入，資料存在「他自己的」Google 雲端硬碟裡的一份試算表。
 * 只要求 drive.file 權限：App 只碰得到它自己建立、或使用者親手選給它的檔案。
 *
 * 需要的設定（Cloudflare Worker › Settings › Variables）：
 *   GOOGLE_CLIENT_ID      Google OAuth 用戶端 ID
 *   GOOGLE_CLIENT_SECRET  Google OAuth 用戶端密鑰（Secret）
 *   ENC_KEY               32 bytes 的 base64 字串（Secret），用來加密存放的 Google 授權
 *   APP_ORIGIN            App 網址，例如 https://money.example.com
 *   REDIRECT_URI          登入回來的頁面，例如 https://money.example.com/auth.html
 *   DOLT_US               正式站依 APP_ORIGIN 預設使用公開日收盤價。其他站可設為 daily，設 off 可停用。
 *   TGM_OWNER_EMAIL       舊版私人來源。啟用 DoltHub 時不會使用此帳號或其金鑰。
 * KV 命名空間綁定：LEDGER
 * 股價每 15 分鐘檢查一次。備份排程為 0 19 * * *（每天 UTC 19:00＝台北 03:00，每月 1 號做備份）
 */

const VERSION = '2026-12-17.16';
const SCOPE = 'openid email https://www.googleapis.com/auth/drive.file';
const TZ = 'Asia/Taipei';
const TABS_V = 11;
const SESSION_TTL = 400 * 86400;

const TX = '紀錄', ACC = '預算', CAT = '分類', RULE = '固定收支', RATE = '匯率', SPLIT = '分帳', MEM = '旅伴';
// 股票與 ETF：每次儲存一個版本；逐檔時另存那一版的完整持股；行情估值另存；舊帳拆分／交割調整另存（都只在私人帳本）
const FEATURES = ['stock1', 'stock2', 'accountRename'];
const STK = '股票版本', HOLD = '持股明細', VAL = '估值歷史', SADJ = '股票異動', STOCK_TABS = [STK, HOLD, VAL, SADJ];
const HEAD = {
  [TX]: ['id', '類型', '日期', '金額', '分類', '付款方式／轉出', '轉入', '手續費', '店家／備註', '建立時間', '幣別', '匯率（對台幣）', '轉入金額', '待確認', '對方分攤%'],
  [ACC]: ['帳戶名稱', '每月預算', '類型', '顏色', '圖示', '幣別', '期初餘額', '結帳日', '繳款日', '扣款帳戶', '自動記帳關鍵字', '年利率%', '每月還款', '貸款已記到'],
  [CAT]: ['分類名稱', '類型', '圖示', '每月預算', '顏色'],
  [RULE]: ['id', '類型', '金額', '分類', '帳戶／轉出', '轉入', '每月幾號', '備註', '已記到', '暫停', '手續費'],
  [RATE]: ['幣別', '1 單位換台幣', '名稱'],
  [SPLIT]: ['id', '旅行／專案', '日期', '項目', '金額', '幣別', '匯率（對台幣）', '付款人', '分給', '各自金額', '類型', '建立時間'],
  [MEM]: ['旅行／專案', '旅伴'],
  [STK]: ['版本ID', '上一版ID', '組合ID', '生效時間', '方式', '原幣金額', '幣別', '確認匯率', '台幣市值', '股數版本ID', '來源', '操作ID', '狀態', '建立時間'],
  [HOLD]: ['股數版本ID', '組合ID', '標的ID', '市場', '代號', '名稱', '幣別', '股數', '均價', '手動價', '手動價日期', '手動價來源'],
  [VAL]: ['組合ID', '估值時點', '股數版本ID', '台幣市值', '美元匯率', '狀態', '行情', '寫入時間'],
  [SADJ]: ['異動ID', '版本ID', '種類', '日期', '帳戶', '幣別', '金額', '備註', '狀態']
};
const WIDTH = { [TX]: 15, [ACC]: 14, [CAT]: 5, [RULE]: 11, [RATE]: 2, [SPLIT]: 12, [MEM]: 2, [STK]: 14, [HOLD]: 12, [VAL]: 8, [SADJ]: 9 };
// 使用者自己已經有同名、但不是我們的分頁：不動它，改用「名稱（Maneki Neko）」並記住對照（照記帳表分開記）
const ALIAS = new Map();
const nm = (id, t) => ((ALIAS.get(id) || {})[t]) || t;
// 股票分頁只往下新增（appendCells 要用分頁的數字 ID），照記帳表記住
const SHEETID = new Map();
const aliasOf = (u, id) => (u.tabAliasBy && u.tabAliasBy[id]) || (u.tabAliasFor === id ? u.tabAlias : null) || {};
const COL = n => String.fromCharCode(64 + n);
const DEFAULT_ACC = [['現金', '', '現金・電子支付', '', '', 'TWD'], ['我的銀行', '', '銀行帳戶', '', '', 'TWD'], ['我的信用卡', '', '信用卡', '', '', 'TWD']];
const DEFAULT_CAT = [['餐飲', '支出', 'meal'], ['交通', '支出', 'bus'], ['購物', '支出', 'bag'], ['居家', '支出', 'home'], ['娛樂', '支出', 'game'],
  ['旅遊', '支出', 'plane'], ['訂閱', '支出', 'repeat'], ['醫療', '支出', 'med'], ['其他', '支出', 'dots'],
  ['薪資', '收入', 'briefcase'], ['獎金', '收入', 'gift'], ['投資', '收入', 'chart'], ['其他收入', '收入', 'coin']];
const RATE_CUR = [['USD', '美元'], ['JPY', '日圓'], ['EUR', '歐元'], ['CNY', '人民幣'], ['HKD', '港幣'], ['GBP', '英鎊'], ['AUD', '澳幣'], ['KRW', '韓元'], ['SGD', '新加坡幣'], ['CAD', '加幣'], ['THB', '泰銖']];

const KIND_TO = { out: '支出', in: '收入', xfer: '轉帳' };
const KIND_FROM = { '支出': 'out', '收入': 'in', '轉帳': 'xfer', out: 'out', in: 'in', xfer: 'xfer' };
const CUR_RE = /^[A-Z]{3}$/, ICON_RE = /^[a-z0-9-]{1,20}$/, COLOR_RE = /^#[0-9a-fA-F]{6}$/, IMG_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

class AppError extends Error {
  /** @type {string|undefined} */ sheetTab;
  /** @type {number|undefined} */ sheetGid;
  /** @type {string|undefined} */ reason;
  constructor(code, status, msg) { super(msg || code); this.code = code; this.status = status || 400; }
}
function ledgerGuard(tab, message, reason = 'invalid') {
  return Object.assign(new AppError('ledger_guard', 409, message), { sheetTab: tab, reason });
}
function atTab(id, tab, error) {
  const gid = SHEETID.get(id)?.[tab];
  if (Number.isSafeInteger(gid) && gid >= 0) error.sheetGid = gid;
  return error;
}

/* ---------- 小工具 ---------- */
const num = v => { const n = Number(String(v === undefined || v === null ? '' : v).replace(/[,\s$]/g, '')); return isFinite(n) ? n : 0; };
const day = v => { const n = Math.round(num(v)); return n >= 1 && n <= 31 ? n : 0; };
const str = v => String(v === undefined || v === null ? '' : v);
const truthy = v => v === true || str(v).toUpperCase() === 'TRUE';
function dateStr(v) {
  const s = str(v).trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0') : s;
}
function ym(v) { const s = str(v).trim().replace(/\//g, '-'); const m = s.match(/^(\d{4})-(\d{1,2})/); return m ? m[1] + '-' + m[2].padStart(2, '0') : ''; }
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date());
const names = v => str(v).split(/[,，、]/).map(x => x.trim()).filter(Boolean);
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randTok = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
async function sha(s) { return b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
function b64dec(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }

async function aesKey(env) { return crypto.subtle.importKey('raw', b64dec(env.ENC_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']); }
async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(text));
  return b64u(iv) + '.' + b64u(ct);
}
async function open(env, sealed) {
  const [iv, ct] = sealed.split('.');
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64dec(iv) }, await aesKey(env), b64dec(ct)));
}

/* ---------- KV：使用者、登入、捷徑網址 ---------- */
const getJ = async (env, k) => { const v = await env.LEDGER.get(k); return v ? JSON.parse(v) : null; };
const putJ = (env, k, v, ttl) => env.LEDGER.put(k, JSON.stringify(v), ttl ? { expirationTtl: ttl } : undefined);

async function userBySession(env, token) {
  if (!token || typeof token !== 'string') throw new AppError('login', 401);
  const sub = await env.LEDGER.get('s:' + await sha(token));
  if (!sub) throw new AppError('login', 401);
  const u = await getJ(env, 'u:' + sub);
  if (!u) throw new AppError('login', 401);
  return u;
}

/* ---------- Google OAuth ---------- */
async function tokenCall(env, params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (j.error === 'invalid_grant') throw new AppError('reauth', 401); throw new AppError('google_' + (j.error || r.status), 502); }
  return j;
}

// Google 的存取憑證只放在記憶體（每個 Worker 執行個體各自一份），過期或換了執行個體就用 refresh token 再換，不寫 KV
const TOKENS = new Map();
async function accessToken(env, u) {
  const c = TOKENS.get(u.sub);
  if (c && c.exp > Date.now() + 60000) return c.t;
  if (!u.rt) throw new AppError('reauth', 401);
  const j = await tokenCall(env, { grant_type: 'refresh_token', refresh_token: await open(env, u.rt) });
  TOKENS.set(u.sub, { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}

async function exchange(env, body) {
  const code = str(body.code), state = str(body.state);
  if (!code) throw new AppError('no_code');
  const j = await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: env.REDIRECT_URI });
  const claims = JSON.parse(new TextDecoder().decode(b64dec(str(j.id_token).split('.')[1] || 'e30')));
  if (!claims.sub) throw new AppError('no_identity', 502);
  if (claims.aud && claims.aud !== env.GOOGLE_CLIENT_ID) throw new AppError('bad_audience', 502);
  if (!str(j.scope).includes('drive.file')) throw new AppError('need_drive', 400, '需要允許「存取這個 App 建立的檔案」才能存放記帳表');
  const u = (await getJ(env, 'u:' + claims.sub)) || { sub: claims.sub, created: Date.now(), backup: { on: false, last: '' } };
  u.email = claims.email || u.email || '';
  if (claims.email) u.googleEmailVerified = claims.email_verified === true;
  if (j.refresh_token) u.rt = await seal(env, j.refresh_token);
  if (!u.rt) throw new AppError('reauth', 401);
  await putJ(env, 'u:' + u.sub, u);
  TOKENS.set(u.sub, { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
  const token = randTok();
  await env.LEDGER.put('s:' + await sha(token), u.sub, { expirationTtl: SESSION_TTL });
  const res = { ok: true, token, email: u.email, sheet: !!u.sheet };
  if (/^[A-Za-z0-9_-]{16,64}$/.test(state)) await putJ(env, 'n:' + state, res, 600);
  return res;
}

/* ---------- Google Sheets / Drive ---------- */
async function g(token, url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  if (r.status === 401) throw new AppError('reauth', 401);
  if (r.status === 403 || r.status === 404) {
    const t = await r.text();
    throw new AppError('no_access', 403, /notFound|not found/i.test(t) ? '找不到這份記帳表，可能被刪掉了' : '沒有權限開這份記帳表');
  }
  if (!r.ok) throw new AppError('google_' + r.status, 502, (await r.text()).slice(0, 300));
  return r.status === 204 ? {} : r.json();
}
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets/';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const rng = (tab, a, b) => `'${tab}'!${a}:${b}`;

const matchesHeader = (t, row) => HEAD[t].every((h, c) => str(row?.[c]).trim() === h);
const stockTabError = t => Object.assign(new AppError('bad_format', 409, '請確認「' + t + '」分頁和第一列的欄位是否被更動。'), { sheetTab: t, reason: 'layout' });
const tabError = (t, title = t) => STOCK_TABS.includes(t) ? stockTabError(title) :
  ledgerGuard(t, '請確認「' + t + '」分頁和第一列的欄位是否被更動。', 'layout');
const PROTECTION_FIELDS = 'protectedRanges(protectedRangeId,range,unprotectedRanges,warningOnly)';
const TAB_FIELDS = 'sheets(properties(title,sheetId,gridProperties(columnCount)),' + PROTECTION_FIELDS + ')';

// 沿用同一次讀取版本的分頁資料。已經有保護的地方不更改權限，也不影響自訂分頁或共享旅行表。
async function checkBoundTabs(token, id, pages, retry = true, readOnly = false) {
  const bound = SHEETID.get(id), requests = [];
  const byName = new Map((pages || []).map(s => [s.properties.title, s]));
  const taken = new Set((pages || []).flatMap(s => (s.protectedRanges || []).map(p => p.protectedRangeId)));
  for (const [i, t] of Object.keys(HEAD).entries()) {
    const page = byName.get(nm(id, t)), sid = bound?.[t], stock = STOCK_TABS.includes(t);
    if (sid === undefined || !page || page.properties.sheetId !== sid ||
        page.properties.gridProperties?.columnCount < HEAD[t].length) throw tabError(t, nm(id, t));
    if (readOnly) continue;
    const covered = (page.protectedRanges || []).some(p => {
      const r = p.range;
      if (!r || r.startRowIndex || r.startColumnIndex) return false;
      // 保留使用者自己的整頁保護和例外範圍。股票分頁必須涵蓋將來新增的資料列。
      if (r.endRowIndex == null && r.endColumnIndex == null) return true;
      return !stock && (r.endColumnIndex == null || r.endColumnIndex >= HEAD[t].length);
    });
    if (covered) continue;
    // 同時開啟兩台裝置時，相同的保護 ID 只會有一台建立成功。
    let protectedRangeId = 1784625200 + i;
    while (taken.has(protectedRangeId)) protectedRangeId += 100;
    taken.add(protectedRangeId);
    const range = stock ? { sheetId: sid } : { sheetId: sid, startRowIndex: 0, endRowIndex: 1 };
    requests.push({ addProtectedRange: { protectedRange: {
      protectedRangeId, range, warningOnly: true,
      description: stock ? 'Maneki Neko｜請在 App 裡調整股票，以免影響淨資產。' : 'Maneki Neko｜請保留這一列的欄位名稱和順序。'
    } } });
  }
  if (!requests.length) return;
  try {
    await g(token, SHEETS + id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests }) });
  } catch (e) {
    if (e.code !== 'google_400') throw e;
    if (!retry) throw ledgerGuard('', '無法設定試算表的編輯提醒，請確認分頁和保護範圍。', 'protection');
    const meta = await g(token, SHEETS + id + '?fields=' + TAB_FIELDS);
    await checkBoundTabs(token, id, meta.sheets, false);
  }
}

async function ensureTabs(token, id, u, env, force = false) {
  const bound = u.sheetIdsBy?.[id] || {};
  if (!force && u.tabs === TABS_V && u.tabsFor === id && Object.keys(HEAD).every(t => bound[t] !== undefined)) return;
  const meta = await g(token, SHEETS + id + '?fields=sheets(properties(title,sheetId,gridProperties(columnCount))),developerMetadata(metadataId,metadataKey)');
  const have = new Map((meta.sheets || []).map(s => [s.properties.title, s.properties.sheetId]));
  const widths = new Map((meta.sheets || []).map(s => [s.properties.title, s.properties.gridProperties?.columnCount]));
  // 只認完整表頭。若這本帳已經綁定過分頁，名稱、實體 ID 和表頭必須同時符合。
  const previous = aliasOf(u, id), al = {};
  const core = Object.keys(HEAD).filter(t => !STOCK_TABS.includes(t));
  const marked = meta.developerMetadata?.some(x => x.metadataId === REV_ID || x.metadataKey === REV_KEY);
  const lastVersion = u.tabsFor === id ? u.tabs || 0 : 0;
  const missingCore = core.filter(t => !have.has(t));
  for (const t of core) if (bound[t] !== undefined && have.get(t) !== bound[t]) throw tabError(t);
  // 只有分帳功能推出前的五頁舊表才可補齊這一對。單頁遺失、可能改名、
  // 已有綁定或版本記號的表，都不能以空白頁取代原本資料。
  if (missingCore.length && (missingCore.length !== 2 || !missingCore.includes(SPLIT) || !missingCore.includes(MEM) ||
      have.size !== 5 || marked || lastVersion >= 4 || Object.keys(bound).length || Object.keys(previous).length))
    throw tabError(missingCore[0]);
  const candidate = (name, t) => name === t || name === t + '（Maneki Neko）' ||
    (name.startsWith(t + '（Maneki Neko ') && /^\d+）$/.test(name.slice((t + '（Maneki Neko ').length)));
  const look = [...have.keys()].filter(n => core.includes(n) || STOCK_TABS.some(t => candidate(n, t)));
  const headers = new Map();
  if (look.length) {
    const j = await g(token, SHEETS + id + '/values:batchGet?' + look.map(t =>
      'ranges=' + encodeURIComponent(rng(t, 'A1', COL(Math.min(15, widths.get(t) || 15)) + '1'))).join('&') + '&valueRenderOption=UNFORMATTED_VALUE');
    look.forEach((n, i) => headers.set(n, j.valueRanges?.[i]?.values?.[0]));
  }
  for (const t of STOCK_TABS) {
    const saved = previous[t] || t;
    if (bound[t] !== undefined || previous[t]) {
      if ((bound[t] !== undefined && have.get(saved) !== bound[t]) || !matchesHeader(t, headers.get(saved)))
        throw stockTabError(saved);
      if (saved !== t) al[t] = saved;
      continue;
    }
    // 全新帳本或重新登入。中斷後重試時找回已經有完整標題的原分頁或別名。
    const matching = look.filter(n => candidate(n, t) && matchesHeader(t, headers.get(n)));
    if (matching.length > 1) throw stockTabError(t);
    if (matching.length) { if (matching[0] !== t) al[t] = matching[0]; continue; }
    if (have.has(t)) {
      // 既有表頭只壞了一部分時，不把它誤判為同名的自訂分頁。
      const labels = (headers.get(t) || []).map(x => str(x).trim());
      if (HEAD[t].filter(h => labels.includes(h)).length >= 3) throw stockTabError(t);
      let n = t + '（Maneki Neko）', k = 2;
      while (have.has(n)) n = t + '（Maneki Neko ' + k++ + '）';
      al[t] = n;
    }
  }
  // 已有部分股票分頁時，缺頁可能是誤刪。只有未綁定的同名自訂分頁才能改用別名新建。
  const missing = STOCK_TABS.filter(t => !have.has(al[t] || t));
  const lost = missing.find(t => !al[t]);
  if (marked && missing.length) throw stockTabError(missing[0]);
  if (lost && (missing.length !== STOCK_TABS.length || lastVersion >= 7)) throw stockTabError(lost);
  // 只接受舊版已知的欄位順序與末尾尚未加入的欄位。已綁定的表頭不能自動修補。
  const legacyMin = { [TX]: 9, [ACC]: 3, [CAT]: 3, [RULE]: 10, [RATE]: 2 };
  /** @type {Array<{appendDimension?:object,updateCells?:object,addSheet?:object}>} */
  const extend = [];
  for (const t of core) {
    if (missingCore.includes(t)) continue;
    const row = headers.get(t) || [], need = HEAD[t];
    if (matchesHeader(t, row)) continue;
    const c = need.findIndex((h, j) => str(row[j]).trim() !== h);
    if (marked || bound[t] !== undefined || c < (legacyMin[t] || need.length) || row.slice(c).some(x => str(x).trim())) throw tabError(t);
    const sid = have.get(t), width = widths.get(t);
    if (width < need.length) extend.push({ appendDimension: { sheetId: sid, dimension: 'COLUMNS', length: need.length - width } });
    extend.push({ updateCells: { start: { sheetId: sid, rowIndex: 0, columnIndex: c },
      rows: sheetRows([need.slice(c)]), fields: 'userEnteredValue' } });
  }
  if (missingCore.length) {
    const tx = headers.get(TX), start = tx.length + 1, end = Math.min(widths.get(TX) || HEAD[TX].length, HEAD[TX].length);
    if (tx.length > HEAD[TX].indexOf('對方分攤%')) throw tabError(missingCore[0]);
    // 即使分攤欄標題被清空，仍不可忽略其下已有的值或公式。
    if (start <= end) {
      const tail = await g(token, SHEETS + id + '/values/' +
        encodeURIComponent(rng(TX, COL(start) + '2', COL(end))) + '?valueRenderOption=FORMULA');
      if (tail.values?.some(rowPresent)) throw tabError(TX);
    }
  }
  u.tabAliasBy = { ...(u.tabAliasBy || {}), [id]: al }; u.tabAlias = al; u.tabAliasFor = id; ALIAS.set(id, al);
  const keys = Object.keys(u.tabAliasBy); for (const k of keys.slice(0, Math.max(0, keys.length - 20))) delete u.tabAliasBy[k];
  if (extend.length || missingCore.length || missing.length) {
    // 舊欄位擴充和新增分頁及標題一起提交，中斷也不會留下只有一半的升級。
    const taken = new Set(have.values()), requests = extend;
    for (const t of [...missingCore, ...missing]) {
      const properties = { title: nm(id, t), gridProperties: { frozenRowCount: 1 } };
      requests.push({ addSheet: { properties } });
      let sid;
      do { sid = crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff; } while (!sid || taken.has(sid));
      taken.add(sid);
      properties.sheetId = sid;
      have.set(properties.title, sid);
      requests.push({ updateCells: { start: { sheetId: sid, rowIndex: 0, columnIndex: 0 },
        rows: sheetRows([HEAD[t]]), fields: 'userEnteredValue' } });
    }
    await g(token, SHEETS + id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests }) });
    if (missing.length) await seed(token, id, missing);
  }
  // 下一步 ledgerRevision 會再次比對實體分頁，並一併檢查編輯提醒。
  const sids = Object.fromEntries(Object.keys(HEAD).map(t => [t, have.get(nm(id,t))]));
  SHEETID.set(id, sids);
  u.sheetIdsBy = { ...(u.sheetIdsBy || {}), [id]: sids };
  const ks = Object.keys(u.sheetIdsBy); for (const k of ks.slice(0, Math.max(0, ks.length - 20))) delete u.sheetIdsBy[k];
  u.tabs = TABS_V; u.tabsFor = id;
  await putJ(env, 'u:' + u.sub, u);
}

/** 新分頁：寫標題列和預設內容 */
async function seed(token, id, tabs) {
  const data = tabs.map(t => ({ range: rng(nm(id, t), 'A1', COL(HEAD[t].length) + '1'), values: [HEAD[t]] }));
  if (tabs.includes(ACC)) data.push({ range: rng(ACC, 'A2', 'F4'), values: DEFAULT_ACC });
  if (tabs.includes(CAT)) data.push({ range: rng(CAT, 'A2', 'C' + (DEFAULT_CAT.length + 1)), values: DEFAULT_CAT });
  if (tabs.includes(RATE)) data.push({ range: rng(RATE, 'A2', 'C' + (RATE_CUR.length + 1)), values: RATE_CUR.map((c, i) => [c[0], `=GOOGLEFINANCE("CURRENCY:"&A${i + 2}&"TWD")`, c[1]]) });
  await g(token, SHEETS + id + '/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) });
}

/** 連接現有的表之前先只讀表頭：不是 Maneki Neko 的記帳表就停下，不動那份表 */
async function checkFormat(token, id) {
  let head = [];
  try {
    const j = await g(token, SHEETS + id + '/values/' + encodeURIComponent(rng(TX, 'A1', COL(WIDTH[TX]) + '1')));
    head = ((j.values || [])[0] || []).map(v => str(v).trim());
  } catch (e) { if (!/^google_400/.test(e.code || '')) throw e; }   // 400＝沒有「紀錄」分頁
  // 前 9 欄（id 到 店家／備註）是每一版都有的；後面的欄位舊表可能沒有，連接時會補
  const need = HEAD[TX].slice(0, 9);
  if (!need.every((h, i) => head[i] === h)) throw new AppError('bad_format', 400, '這份表的格式不符，請改選 Maneki Neko 記帳表，或建立新的記帳表');
}

async function createSheet(token) {
  const ss = await g(token, SHEETS.slice(0, -1), { method: 'POST', body: JSON.stringify({
    properties: { title: 'Maneki Neko 記帳', locale: 'zh_TW', timeZone: TZ },
    sheets: Object.keys(HEAD).map(t => ({ properties: { title: t, gridProperties: { frozenRowCount: 1 } } }))
  }) });
  await seed(token, ss.spreadsheetId, Object.keys(HEAD));
  return ss.spreadsheetId;
}

/** 表頭與資料在同一次讀取中核對，回傳第 2 列起的固定欄寬資料。 */
async function readTabs(token, id, tabs, render = 'UNFORMATTED_VALUE') {
  const q = tabs.map(t => 'ranges=' + encodeURIComponent(rng(nm(id, t), 'A1', COL(HEAD[t].length)))).join('&');
  let j;
  try {
    j = await g(token, SHEETS + id + '/values:batchGet?' + q + '&valueRenderOption=' + render + '&dateTimeRenderOption=FORMATTED_STRING&majorDimension=ROWS');
  } catch (e) {
    if (e.code !== 'google_400') throw e;
    const t = tabs.find(t => e.message.includes(nm(id, t)));
    if (t) throw atTab(id,t,tabError(t, nm(id, t)));
    throw ledgerGuard('', '找不到原來的記帳欄位，請確認分頁名稱和欄位順序。', 'layout');
  }
  const out = {};
  tabs.forEach((t, i) => {
    const rows = j.valueRanges?.[i]?.values || [];
    if (!matchesHeader(t, rows[0])) throw atTab(id,t,tabError(t, nm(id, t)));
    out[t] = rows.slice(1).map(r => {
      const a = r.slice(0, WIDTH[t]); while (a.length < WIDTH[t]) a.push(''); return a;
    });
  });
  return out;
}
const sigOf = rows => { const a = rows.map(r => JSON.stringify(r)); while (a.length && /^\[(""|,)*\]$/.test(a[a.length - 1])) a.pop(); return a.join('\n'); };
/** 讀整份記帳表，記下每個分頁讀到時的樣子（寫回前用來比對有沒有被別台裝置改過） */
async function load(token, id, only) {
  const tabs = only || Object.keys(HEAD), got = await readTabs(token, id, tabs);
  const m = { id, dirty: new Set(), sig: {} };
  for (const t of tabs) { m[t] = got[t]; m[t + '#'] = got[t].length; m.sig[t] = sigOf(got[t]); }
  return m;
}
/** 寫回前再讀一次要改的分頁：內容（不只是 id）和剛剛讀到的不一樣，就代表別台裝置或有人手動改過 */
async function changedSince(token, m) {
  const tabs = [...new Set([...m.dirty, ...(m.watch || [])])]; if (!tabs.length) return false;
  const now = await readTabs(token, m.id, tabs);
  return tabs.some(t => sigOf(now[t]) !== m.sig[t]);
}
// Sheets 的 metadataId 在同一試算表內唯一。只刪除本次讀到的舊值，並在同一個
// 原子 batchUpdate 建立相同 ID 的新值。別台搶先改過時，舊值已不符，重複 ID
// 會使整批失敗（第一次兩台同時建立亦同）。不在 KV 持有鎖，不寫入帳戶資料。
// Only hashes are stored in PROJECT metadata on this spreadsheet. Each digest is
// replaced atomically with its own data, so a second device sees the same reference.
// Quote changes, formatting, notes and budgets are not a new ledger revision by themselves.
const GUARDED = [ACC, TX, STK, HOLD, VAL, SADJ];
const hasCell = v => str(v).trim() !== '';
const rowPresent = r => r.some(hasCell);
const validDay = v => {
  if (!/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(str(v).trim())) return false;
  const d = dateStr(v), ms = Date.parse(d + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10) === d;
};
const validTime = v => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(str(v)) &&
  validDay(str(v).slice(0,10)) && Number.isFinite(Date.parse(v)) && str(v).slice(11,13) < '24';
const numericCell = v => typeof v === 'number' ? Number.isFinite(v) :
  /^-?\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(str(v).trim()) && Number.isFinite(Number(str(v).replace(/[,$]/g,'')));
const failCell = (m, t, i, label) => {
  throw atTab(m.id,t,ledgerGuard(nm(m.id,t), '「' + nm(m.id,t) + '」第 ' + (i+2) + ' 列' + label + '，請核對後再試。', 'row'));
};
function validateLedger(m) {
  const accounts = new Map(), versions = new Map(), heads = new Map(), pairs = new Set(), moves = new Map();
  const rows = (t, check) => {
    const seen = new Set();
    (m[t] || []).forEach((r,i) => {
      if (!rowPresent(r)) return;
      const required = (ok, text) => { if (!ok) failCell(m,t,i,text); };
      const key = check(r,i,required,str(r[0]).trim());
      if (key !== undefined) { required(key && !seen.has(key),'的名稱或編號重複或空白'); seen.add(key); }
    });
  };
  rows(ACC, (r,i,ok,name) => {
    const cur = str(r[5]).trim() || 'TWD';
    ok(CUR_RE.test(cur),'的幣別不正確');
    ok(!hasCell(r[6]) || numericCell(r[6]),'的期初餘額不是數字');
    accounts.set(name,cur);
    return name;
  });
  rows(TX, (r,i,ok,id) => {
    const kind = KIND_FROM[str(r[1]).trim()], from = str(r[5]).trim(), to = str(r[6]).trim();
    ok(['in','out','xfer'].includes(kind),'的交易類型不正確');
    ok(validDay(r[2]),'的日期不正確');
    ok(numericCell(r[3]) && [7,11,12,14].every(c => !hasCell(r[c]) || numericCell(r[c])),'的金額或匯率不正確');
    ok(!hasCell(r[10]) || CUR_RE.test(str(r[10]).trim()),'的幣別不正確');
    // Older versions keep history for deleted accounts. A brand-new manual
    // transaction must have a matching account before the App assigns an ID.
    if (!id && !truthy(r[13])) ok(accounts.has(from) && (kind !== 'xfer' || accounts.has(to)),'找不到對應的帳戶');
    if (from && accounts.has(from) && hasCell(r[10])) ok(accounts.get(from) === str(r[10]).trim(),'的帳戶幣別不符');
    return id || undefined;
  });
  for (const t of [RULE, SPLIT]) rows(t, (r,i,ok,id) => {
    if (t === SPLIT) ok(validDay(r[2]) && numericCell(r[4]),'的日期或金額不正確');
    else ok(numericCell(r[2]),'的金額不正確');
    return id || undefined;
  });
  const operations = new Set();
  rows(STK, (r,i,ok,id) => {
    const prev = str(r[1]).trim(), pid = str(r[2]).trim(), mode = str(r[4]).trim(), oid = str(r[11]).trim();
    ok(pid && id && oid && !operations.has(oid),'的版本或操作編號有誤');
    operations.add(oid);
    ok(prev === (heads.get(pid) || ''),'與上一版接不起來，請還原原本的順序');
    ok(validTime(r[3]),'的生效時間不正確');
    ok(['手填','逐檔','封存'].includes(mode) && ['完整','待補'].includes(r[12]),'的計算方式或狀態不正確');
    ok((r[12] === '待補' && !hasCell(r[8])) || (numericCell(r[8]) && num(r[8]) >= 0),'的台幣市值不正確');
    if (mode === '手填') {
      ok(['USD','TWD'].includes(r[6]) && numericCell(r[5]) && numericCell(r[7]) && num(r[7]) > 0 &&
        Math.abs(r2(num(r[5]) * (r[6] === 'USD' ? num(r[7]) : 1)) - num(r[8])) < 0.005,'的市值和原幣金額不符');
    } else if (mode === '逐檔') ok(str(r[9]).trim() === id,'的持股編號不符');
    versions.set(id,{pid,at:r[3],mode,i,twd:num(r[8]),count:0});
    heads.set(pid,id);
    return id;
  });
  rows(HOLD, (r,i,ok,id) => {
    const version = versions.get(id), symbol = str(r[2]).trim(), mk = symbol.split(':')[0], sh = str(r[7]).trim();
    ok(version?.mode === '逐檔' && version.pid === r[1],'找不到對應的股票版本');
    ok(SYM_RE.test(symbol) && mk === r[3] && symbol.split(':')[1] === str(r[4]) &&
      r[6] === (mk === 'US' ? 'USD' : 'TWD'),'的股票代號或幣別不符');
    ok(/^\d+(\.\d+)?$/.test(sh) && Number(sh)>0 && Number.isFinite(Number(sh)) &&
      decPlaces(sh) <= (mk === 'US' ? 6 : 0),'的股數不正確');
    ok((!hasCell(r[8]) || numericCell(r[8]) && num(r[8])>=0) &&
      (!hasCell(r[9]) || numericCell(r[9]) && num(r[9])>0 && (validDay(r[10]) || validTime(r[10]))),'的價格或日期不正確');
    version.count++;
    return id + '|' + symbol;
  });
  for (const v of versions.values()) if (v.mode === '逐檔' && !v.count && v.twd > 0)
    failCell(m,STK,v.i,'缺少對應的持股明細');
  rows(VAL, (r,i,ok,pid) => {
    const version=versions.get(str(r[2]).trim());
    ok(version?.mode === '逐檔' && version.pid === pid,'找不到對應的持股版本');
    ok(validTime(r[1]) && r[1] >= version.at,'的估值時間不正確');
    ok(['完整','待補'].includes(r[5]) && ((r[5] === '待補' && !hasCell(r[3])) ||
      numericCell(r[3]) && num(r[3])>=0) && (!hasCell(r[4]) || numericCell(r[4]) && num(r[4])>0),'的估值或匯率不正確');
    return r[2] + '|' + r[1];
  });
  rows(SADJ, (r,i,ok,id) => {
    const fix = r[2] === '更正';
    ok(versions.has(str(r[1]).trim()) && (fix || ['拆分','交割'].includes(r[2])) && ['有效','更正'].includes(r[8]),'的異動或版本不完整');
    ok(validDay(r[3]) && numericCell(r[6]) && (fix ? num(r[6])===0 : r[2]==='拆分' ? num(r[6])<0 : num(r[6])!==0),'的日期或金額不正確');
    if (fix) { ok(moves.has(r[7]) && !pairs.has(r[7]),'找不到要更正的異動'); pairs.add(r[7]); }
    else moves.set(id,{r,i});
    return id;
  });
  for (const [id,{r,i}] of moves) if (r[8] === '有效' && !pairs.has(id) && accounts.get(str(r[4]).trim()) !== r[5])
    failCell(m,SADJ,i,'的帳戶或幣別與「預算」不符');
}
const guardColumns = t => t === ACC ? [0,2,5,6] : t === TX ? [0,1,2,3,5,6,7,10,11,12,14] : HEAD[t].map((_,i)=>i);
async function ledgerDigests(m) {
  return Promise.all(GUARDED.map(async t => {
    const cols = guardColumns(t);
    const rows = m[t].filter(r => rowPresent(r) && (t !== TX || hasCell(r[0]))).map(r =>
      JSON.stringify(cols.map(c => str(r[c]))));
    if (t !== STK) rows.sort();
    return rows.length + '-' + await sha(rows.join('\n'));
  }));
}
async function verifyLedger(m, rev) {
  validateLedger(m);
  if (!rev.value.startsWith('g1.')) { m.firstGuard = true; return; }
  const old = rev.value.split('.').slice(2), current = await ledgerDigests(m);
  for (let j=0; j<GUARDED.length; j++) if (old[j] !== current[j]) {
    const tab = nm(m.id, GUARDED[j]);
    const delta = parseInt(old[j],10) - parseInt(current[j],10);
    const msg = delta > 0 ? '少了 ' + delta + ' 筆資料' : '與上次同步的資料不同';
    throw atTab(m.id,GUARDED[j],ledgerGuard(tab, '「' + tab + '」' + msg + '，請先還原變更。', 'changed'));
  }
}
// The previous values remain on the device with its existing cache. Sign the
// complete recovery payload, including the note and category of a deleted row.
// The older g1 digests alone only authenticate the columns used for accounting.
const noBaseline = () => new AppError('recovery_base',409,'此裝置沒有這一版的核對資料。請用最近同步的裝置查看，或在 Google 試算表的版本記錄還原。');
const staleReview = () => new AppError('recovery_stale',409,'預覽已過期或試算表有新變更，請重新檢查。');
const unsafeReview = () => new AppError('recovery_blocked',409,'無法安全比對這些列，請在 Google 試算表的版本記錄核對或還原。');
const baselineDigest = (u,rev,rows) => sha(JSON.stringify(['ledger-base-v1',u.sub,u.sheet,rev,rows]));
async function recoverySnapshot(env,m,u) {
  const snap = snapshot(m,u), rev = m.revision?.value;
  if (!env.ENC_KEY || m.id !== u.sheet || !rev?.startsWith('g1.')) return snap;
  const rows = {};
  for (const t of GUARDED) {
    const keep = guardColumns(t);
    rows[t] = m[t].map(r => t === ACC ? r.map((v,c) => keep.includes(c) ? v : '') : r);
  }
  // Do not fill browser storage with long histories of market quotes.
  if (JSON.stringify(rows).length > 1000000) {
    for (const t of STOCK_TABS) delete rows[t];
    if (JSON.stringify(rows).length > 1000000) return snap;
  }
  const proof = await seal(env, await baselineDigest(u,rev,rows));
  return { ...snap, guardBase:{rows,proof} };
}

async function verifiedBaseline(env,u,rev,base,m) {
  if (!rev.startsWith('g1.') || !base?.rows || typeof base.proof !== 'string' || base.proof.length>256)
    throw noBaseline();
  const digest = await baselineDigest(u,rev,base.rows);
  if (await open(env,base.proof).catch(()=>null) !== digest) throw noBaseline();
  const prev = { ...m, ...base.rows };
  if ((await ledgerDigests(prev)).join('.') !== rev.split('.').slice(2).join('.')) throw noBaseline();
  return prev;
}

// Match by identity even if the sheet was sorted. Never use row indices supplied
// by a client for writes. Changed keys and structural edits need version history.
function reviewIndex(t,table) {
  const index = new Map();
  table.forEach((r,i) => {
    if (!rowPresent(r)) return;
    const cols = t === HOLD ? [0,2] : t === VAL ? [2,1] : [0];
    const key = JSON.stringify(cols.map(c=>str(r[c]).trim()));
    if (cols.some(c=>!hasCell(r[c])) || index.has(key)) throw unsafeReview();
    index.set(key,{r,i});
  });
  return index;
}
function ledgerDiff(prev,m) {
  const rows = [], cells = [], removed = [];
  let restoreReason = '', acceptReason = '';
  const show = v => str(v).length>200 ? str(v).slice(0,196)+'…' : str(v);
  const accounts = new Map(m[ACC].filter(rowPresent).map(r=>[str(r[0]).trim(),str(r[5]).trim()||'TWD']));
  for (const t of GUARDED) {
    const old = reviewIndex(t,prev[t]), now = reviewIndex(t,m[t]);
    if (t === STK && JSON.stringify([...old.keys()]) !== JSON.stringify([...now.keys()])) throw unsafeReview();
    const cols = guardColumns(t);
    for (const key of new Set([...old.keys(),...now.keys()])) {
      const a = old.get(key), b = now.get(key);
      const kind = !a ? 'add' : !b ? 'remove' : 'edit';
      const diff = cols.filter(c=>str(a?.r[c]) !== str(b?.r[c]));
      if (!diff.length) continue;
      const fields = diff.map(c=>({name:HEAD[t][c],before:show(a?.r[c]),after:show(b?.r[c])}));
      const source = (b || a).r;
      const context = show(t===TX ? [source[2],source[5],source[4],(source[10]||'TWD')+' '+source[3]].filter(hasCell).join(' · ') :
        t===HOLD ? source[2] : t===STK ? source[3] : t===VAL ? source[1] : t===SADJ ? source[3] : source[0]);
      rows.push({tab:nm(m.id,t),row:(b || a).i+2,kind,fields,context});
      if (fields.some(x=>x.before===x.after)) throw unsafeReview();
      if (rows.length>150 || cells.length>500) throw unsafeReview();
      if (t !== TX && kind !== 'edit') throw unsafeReview();
      if (t !== TX && (t !== ACC || diff.some(c=>c!==6)))
        acceptReason = '帳戶設定和股票版本請在 App 裡調整。';
      if (kind === 'remove') removed.push(a.r);
      if (kind === 'add') restoreReason = '為避免誤刪新增的交易，請到試算表的版本記錄核對。';
      if (kind === 'edit') for (const c of diff) cells.push({t,i:b.i,c,v:a.r[c]});
      if (t === TX && b) {
        const r = b.r, from = str(r[5]), to = str(r[6]), xfer = KIND_FROM[str(r[1])] === 'xfer';
        const cur = str(r[10]).trim()||'TWD';
        if ((!accounts.has(from) && !(truthy(r[13]) && !from && !xfer)) ||
            (accounts.has(from) && accounts.get(from)!==cur) ||
            (xfer && (!accounts.has(to) || to===from || (accounts.get(to)!==cur && num(r[12])<=0))))
          acceptReason = '交易的帳戶或幣別不符，請先修正試算表。';
        if ((hasCell(r[11]) && num(r[11])<=0) || num(r[7])<0 || num(r[14])<0 || num(r[14])>100)
          acceptReason = '匯率、手續費或分攤比例不正確。';
      }
    }
  }
  if (!rows.length) throw staleReview();
  if (removed.length && rows.some(row=>row.kind==='add')) throw unsafeReview();
  try { validateLedger(m); } catch(e) {
    if (e.code !== 'ledger_guard') throw e;
    acceptReason = e.message;
  }
  return {rows,cells,removed,acceptReason,restoreReason};
}
async function recoveryState(token,id,rev,m,base,session) {
  const formulas = await readTabs(token,id,GUARDED,'FORMULA');
  const hash = await sha(JSON.stringify(['ledger-review-v1',session,id,rev,base.proof,GUARDED.map(t=>m[t]),formulas]));
  return {hash,formulas};
}
async function reviewLedger(env,u,body) {
  const id = u.sheet, token = await accessToken(env,u), base = body.guardBase;
  const revision = await ledgerRevision(token,id,true), rev = revision.value;
  const m = await load(token,id);
  const prev = await verifiedBaseline(env,u,rev,base,m);
  const {rows,cells,removed,acceptReason,restoreReason} = ledgerDiff(prev,m);
  const {hash,formulas} = await recoveryState(token,id,rev,m,base,body.session);
  const formula = cells.some(({t,i,c})=>str(formulas[t][i]?.[c]).startsWith('=')) ||
    rows.some(r=>r.kind==='add' && formulas[TX][r.row-2]?.some(v=>str(v).startsWith('=')));
  const reason = formula ? '變更的儲存格含公式，請在試算表中核對或還原。' : acceptReason || restoreReason;
  const canAccept = !formula && !acceptReason, canRestore = !formula && !restoreReason;
  if (body.action === 'ledgerPreview') {
    const preview = await seal(env,hash+'|'+(Date.now()+5*60*1000));
    return {ok:true,rows,preview,canAccept,canRestore,reason};
  }
  const restore = body.action === 'ledgerRestore';
  if (!(restore ? canRestore : canAccept)) throw new AppError('recovery_blocked',409,reason);
  const stamp = typeof body.preview === 'string' && body.preview.length<256 ?
    await open(env,body.preview).catch(()=>null) : null;
  const [expected,until] = (stamp || '').split('|');
  if (expected !== hash || !(Number(until)>Date.now())) throw staleReview();
  const backup = await recoveryCopy(token,id);
  if (!backup?.id || backup.id===id) throw new AppError('recovery_backup',502,'備份沒有完成，尚未變更帳本。');
  // A Drive copy may take seconds. Check again after copying, before issuing
  // the single atomic metadata+cell update. Do not retry a stale preview.
  const current = await userBySession(env,body.session);
  if (current.sheet!==id || current.sub!==u.sub || Date.now()>=Number(until)) throw staleReview();
  const fresh = await load(token,id);
  if ((await recoveryState(token,id,rev,fresh,base,body.session)).hash!==hash ||
      (await ledgerRevision(token,id,true)).value!==rev) throw staleReview();
  const next = {...fresh,revision,recovery:null};
  if (restore) {
    for (const {t,i,c,v} of cells) next[t][i][c] = v;
    next[TX].push(...removed);
    next.recovery = {cells,removed};
    await verifyLedger(next,revision);
  }
  if (!await saveRevision(token,next)) throw staleReview();
  await verifyLedger(await load(token,id),revision);
  return {ok:true,backupId:backup.id};
}

const REV_ID = 1784625093, REV_KEY = 'maneki.ledger.revision';
async function ledgerRevision(token, id, readOnly = false) {
  const fields = 'developerMetadata(metadataId,metadataKey,metadataValue,visibility),sheets(properties(title,sheetId,gridProperties(rowCount,columnCount)),' + PROTECTION_FIELDS + ')';
  const meta = await g(token, SHEETS + id + '?fields=' + fields);
  await checkBoundTabs(token,id,meta.sheets,true,readOnly);
  const old = (meta.developerMetadata || []).find(x => x.metadataId === REV_ID);
  if (old && (old.metadataKey !== REV_KEY || old.visibility !== 'PROJECT' || !old.metadataValue))
    throw new AppError('revision_conflict', 409, '這份記帳表的版本識別碼已被使用，尚未寫入');
  const sheets = new Map((meta.sheets || []).map(s => [s.properties.title, s.properties]));
  return { value: old ? old.metadataValue : '', sheets };
}
const cellV = v => v === '' || v === undefined || v === null ? {} : typeof v === 'number' ? { userEnteredValue: { numberValue: v } } : { userEnteredValue: { stringValue: String(v) } };
const sheetRows = rows => rows.map(row => ({ values: row.map(cellV) }));
async function saveRevision(token, m) {
  const rev = m.revision, key = { metadataId: REV_ID, metadataKey: REV_KEY, visibility: 'PROJECT' };
  const requests = [];
  if (rev.value) requests.push({ deleteDeveloperMetadata: { dataFilter: { developerMetadataLookup: { ...key, metadataValue: rev.value } } } });
  validateLedger(m);
  const metadataValue = ['g1',randTok(18),...await ledgerDigests(m)].join('.');
  requests.push({ createDeveloperMetadata: { developerMetadata: { ...key, metadataValue, location: { spreadsheet: true } } } });
  const tab = t => {
    const sh = rev.sheets.get(nm(m.id, t));
    if (!sh) throw new AppError('busy', 409, '找不到記帳分頁，請檢查記帳表');
    if (sh.sheetId !== SHEETID.get(m.id)?.[t]) throw ledgerGuard(nm(m.id,t),'「'+nm(m.id,t)+'」已被替換，請先還原原本的分頁。','id');
    return sh;
  };
  const update = (t, i, rows) => {
    if (!rows.length) return;
    const sh = tab(t), start = { sheetId: sh.sheetId, rowIndex: i + 1, columnIndex: 0 };
    const size = sh.gridProperties && sh.gridProperties.rowCount;
    if (size && start.rowIndex + rows.length > size)
      requests.push({ appendDimension: { sheetId: sh.sheetId, dimension: 'ROWS', length: start.rowIndex + rows.length - size } });
    requests.push({ updateCells: { start, rows: sheetRows(rows), fields: 'userEnteredValue' } });
  };
  for (const t of m.dirty) {
    const rows = m[t].slice();
    while (rows.length < m[t + '#']) rows.push(Array(WIDTH[t]).fill(''));
    // Don't replace unchanged rows or formulas when only one transaction changed.
    const previous = (m.sig[t] || '').split('\n');
    let start = -1;
    for (let j=0; j<=rows.length; j++) {
      if (j<rows.length && JSON.stringify(rows[j]) !== previous[j]) { if (start<0) start=j; }
      else if (start>=0) { update(t,start,rows.slice(start,j)); start=-1; }
    }
  }
  for (const { t, i } of m.cells || []) if (!m.dirty.has(t)) update(t, i, [m[t][i]]);
  // Only the specific edited cells can be restored. Recovered transactions go
  // after the last row with data, including any side columns outside our schema.
  if (m.recovery) {
    const raw = v => typeof v === 'boolean' ? {userEnteredValue:{boolValue:v}} : cellV(v);
    for (const {t,i,c,v} of m.recovery.cells) requests.push({updateCells:{
      start:{sheetId:tab(t).sheetId,rowIndex:i+1,columnIndex:c},
      rows:[{values:[raw(v)]}],fields:'userEnteredValue'
    }});
    if (m.recovery.removed.length) requests.push({appendCells:{
      sheetId:tab(TX).sheetId,fields:'userEnteredValue',rows:m.recovery.removed.map(r=>({values:r.map(raw)}))
    }});
  }
  for (const t of [HOLD, SADJ, VAL, STK]) {
    const i = (m.appFrom || {})[t];
    if (i !== undefined && !m.dirty.has(t) && m[t].length > i)
      requests.push({ appendCells: { sheetId: tab(t).sheetId, fields: 'userEnteredValue', rows: sheetRows(m[t].slice(i)) } });
  }
  try {
    await g(token, SHEETS + m.id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests }) });
  } catch (e) {
    if (['google_400','google_409'].includes(e.code) && (await ledgerRevision(token, m.id)).value !== rev.value) return false;
    throw e;
  }
  m.firstGuard = false;
  m.revision.value = metadataValue;
  m.appended = Object.keys(m.appFrom || {}).length > 0;
  for (const t of m.dirty) { m[t + '#'] = m[t].length; m.sig[t] = sigOf(m[t]); }
  m.cells = []; m.appFrom = {}; m.dirty.clear();
  return true;
}
async function save(token, m) {
  // 股票分頁：只往下新增（同一個請求一起成功或一起失敗），不整頁覆寫，兩台同時寫也不會互相蓋掉
  const app = Object.entries(m.appFrom || {}).map(([t, i]) => [t, m[t].slice(i)]).filter(([, rows]) => rows.length);
  if (app.length) {
    const sids = SHEETID.get(m.id) || {};
    if (app.some(([t]) => sids[t] === undefined)) throw new AppError('busy', 409, '記帳表正在更新，等一下會自動再送');
    // 先寫明細和異動，版本列最後（版本列沒寫進去，前面的列也不會被算進去）
    const order = [HOLD, SADJ, VAL, STK];
    app.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
    await g(token, SHEETS + m.id + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: app.map(([t, rows]) => ({ appendCells: { sheetId: sids[t], fields: 'userEnteredValue', rows: rows.map(r => ({ values: r.map(cellV) })) } })) }) });
    m.appFrom = {}; m.appended = true;
  }
  const cells = m.cells || []; m.cells = [];
  if (!m.dirty.size && !cells.length) return;
  const data = cells.filter(c => !m.dirty.has(c.t)).map(c => ({ range: rng(nm(m.id, c.t), 'A' + (c.i + 2), COL(WIDTH[c.t]) + (c.i + 2)), values: [m[c.t][c.i].map(v => v === undefined || v === null ? '' : v)] }));
  for (const t of m.dirty) {
    const rows = m[t].map(r => r.map(v => v === undefined || v === null ? '' : v));
    for (let k = rows.length; k < m[t + '#']; k++) rows.push(Array(WIDTH[t]).fill(''));
    if (rows.length) data.push({ range: rng(nm(m.id, t), 'A2', COL(WIDTH[t]) + (rows.length + 1)), values: rows });
  }
  if (data.length) await g(token, SHEETS + m.id + '/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data }) });
  for (const t of m.dirty) { m[t + '#'] = m[t].length; m.sig[t] = sigOf(m[t]); }
  m.dirty.clear();
}
// 新增的列先放進 m（同一批後面的操作看得到），寫入時只把 appFrom 之後的列往下附加
const addRow = (m, t, row) => { m.appFrom = m.appFrom || {}; if (m.appFrom[t] === undefined) m.appFrom[t] = m[t].length; m[t].push(row); };
const setRow = (m, t, i) => { if (m.appFrom && m.appFrom[t] !== undefined && i >= m.appFrom[t]) return; (m.cells = m.cells || []).push({ t, i }); };
const pendingWrites = m => !!(m.firstGuard || m.dirty.size || Object.keys(m.appFrom || {}).length || (m.cells || []).length);
/** 讀 → 套用 → 確認沒被別人改過 → 寫。別台裝置剛好同時寫，就重讀重套；連續 3 次都撞到，就先不寫，讓 App 留著稍後再送 */
async function withSheet(token, id, apply, only, guard = false) {
  for (let k = 0; k < 3; k++) {
    const rev = guard ? await ledgerRevision(token, id) : null;
    const m = await load(token, id, only);
    if (rev) {
      m.revision = rev;
      try { await verifyLedger(m,rev); }
      catch (e) {
        // An App write may land between the metadata and value reads.
        if (e.code === 'ledger_guard' && (await ledgerRevision(token,id)).value !== rev.value) continue;
        throw e;
      }
    }
    const res = await apply(m);
    listTx(m);   // 沒有 id 的列先補上 id，一起比對、一起寫
    if (!pendingWrites(m)) return { m, res };
    // 再讀關鍵欄位，防止初次建立核對基準或重算估值時誤採中途變更。
    if (guard) m.watch = new Set([...GUARDED,...(m.watch || [])]);
    if (!(await changedSince(token, m))) return { m, res };
  }
  throw new AppError('busy', 409, '另一台裝置正在同步，等一下會自動再送');
}

/* ---------- 讀成 App 需要的格式 ---------- */
function listTx(m) {
  return m[TX].filter(r => str(r[1]) || str(r[3])).map((r, i) => {
    if (!str(r[0]).trim()) { r[0] = 's' + Date.now().toString(36) + i; m.dirty.add(TX); }
    return { id: str(r[0]).trim(), kind: KIND_FROM[str(r[1]).trim()] || 'out', date: dateStr(r[2]), amt: num(r[3]), cat: str(r[4]), acc: str(r[5]), to: str(r[6]),
      fee: num(r[7]), note: str(r[8]), ts: num(r[9]), cur: CUR_RE.test(str(r[10]).trim()) ? str(r[10]).trim() : 'TWD', rate: num(r[11]) > 0 ? num(r[11]) : 1,
      toAmt: num(r[12]), review: truthy(r[13]), split: Math.max(0, Math.min(100, num(r[14]))) };
  });
}
function listAccounts(m) {
  return m[ACC].filter(r => str(r[0]).trim()).map(r => ({
    name: str(r[0]).trim(), budget: Math.max(0, num(r[1])), group: str(r[2]).trim() || '其他', color: COLOR_RE.test(str(r[3]).trim()) ? str(r[3]).trim() : '',
    img: IMG_RE.test(str(r[4])) ? str(r[4]) : '', currency: CUR_RE.test(str(r[5]).trim()) ? str(r[5]).trim() : 'TWD', opening: num(r[6]),
    stmtDay: day(r[7]), dueDay: day(r[8]), payFrom: str(r[9]).trim(), keys: str(r[10]).trim(), rate: Math.max(0, num(r[11])), loanPay: Math.max(0, num(r[12])), loanDone: ym(r[13]) }));
}
const colorIdx = v => { const s = str(v).trim(); return /^\d{1,2}$/.test(s) && Number(s) < 16 ? Number(s) : null; };
function listCats(m) {
  return m[CAT].filter(r => str(r[0]).trim()).map(r => ({ name: str(r[0]).trim(), kind: str(r[1]).trim() === '收入' ? 'in' : 'out', icon: ICON_RE.test(str(r[2]).trim()) ? str(r[2]).trim() : 'tag', budget: Math.max(0, num(r[3])), color: colorIdx(r[4]) }));
}
function listRules(m) {
  return m[RULE].filter(r => str(r[0]).trim()).map(r => ({ id: str(r[0]).trim(), kind: KIND_FROM[str(r[1]).trim()] || 'out', amt: num(r[2]), cat: str(r[3]), acc: str(r[4]),
    to: str(r[5]), day: day(r[6]) || 1, note: str(r[7]), done: ym(r[8]), paused: truthy(r[9]), fee: Math.max(0, num(r[10])) }));
}
function listRates(m) {
  const res = { TWD: 1 };
  m[RATE].forEach(r => { const c = str(r[0]).trim().toUpperCase(), v = Number(r[1]); if (CUR_RE.test(c) && isFinite(v) && v > 0) res[c] = v; });
  return res;
}
function listSplits(m) {
  return m[SPLIT].filter(r => str(r[0]).trim()).map(r => {
    let shares = null; try { const o = JSON.parse(str(r[9])); if (o && typeof o === 'object') shares = o; } catch (e) {}
    const cur = CUR_RE.test(str(r[5]).trim()) ? str(r[5]).trim() : 'TWD';
    return { id: str(r[0]).trim(), tag: str(r[1]).trim(), date: dateStr(r[2]), item: str(r[3]), amt: num(r[4]), cur, rate: cur === 'TWD' ? 1 : num(r[6]),
      payer: str(r[7]).trim(), among: names(r[8]), shares, kind: str(r[10]).trim() === '還款' ? 'settle' : 'exp', ts: num(r[11]) };
  });
}
function listMembers(m) { const o = {}; m[MEM].forEach(r => { const t = str(r[0]).trim(); if (t) o[t] = names(r[1]); }); return o; }
/** 回給 App 的估值歷史只要：每一版每個月（台北）最後一筆，加上最近 5 筆。完整的還在試算表裡 */
function thinStock(st) {
  const keep = new Set(), by = {};
  st.val.forEach((x, i) => { (by[x.hid] = by[x.hid] || []).push(i); });
  for (const idx of Object.values(by)) { const mon = {}; for (const i of idx) mon[localDate('Asia/Taipei', Date.parse(st.val[i].at)).slice(0, 7)] = i; for (const i of Object.values(mon)) keep.add(i); for (const i of idx.slice(-5)) keep.add(i); }
  return { ...st, val: st.val.filter((x, i) => keep.has(i)) };
}
function snapshot(m, u) {
  const stock = thinStock(listStock(m));
  // v74 回填歷史後可能留下分叉，不能自動判斷是舊資料還是衝突，保留原列供核對。
  if (new Set(m[STK].map(r => str(r[0]).trim()).filter(Boolean)).size > stock.v.length)
    m.warn = '試算表有未採用的股票版本，原列仍保留。若曾用舊測試版，請先核對股票市值。';
  return { ok: true, tx: listTx(m), accounts: listAccounts(m), rates: listRates(m), categories: listCats(m), rules: listRules(m), splits: listSplits(m), members: listMembers(m),
    backup: { on: !!(u.backup && u.backup.on), last: (u.backup && u.backup.last) || '' }, prefs: { budget: (u.prefs && u.prefs.budget) || 0, noTrips: !!(u.prefs && u.prefs.noTrips) },
    stock, features: FEATURES, ...(m.warn ? { warn: m.warn } : {}) };
}

/* ---------- 股票與 ETF ---------- */
const MODE_TO = { manual: '手填', hold: '逐檔', archive: '封存' }, MODE_FROM = { '手填': 'manual', '逐檔': 'hold', '封存': 'archive' };
const ADJ_TO = { split: '拆分', settle: '交割' }, ADJ_FROM = { '拆分': 'split', '交割': 'settle' };
const SYM_RE = /^(?:(?:TW|TWO):[A-Z0-9][A-Z0-9.-]{0,11}|US:[A-Z0-9][A-Z0-9.$-]{0,11})$/;
const dec = v => { const n = Number(v); return isFinite(n) ? n : NaN; };
const decPlaces = v => { const s = str(v); const i = s.indexOf('.'); return i < 0 ? 0 : s.length - i - 1; };
const r2 = n => Math.round(n * 100) / 100;
/** 定點相乘：股數、單價、匯率都換成整數再乘，最後才換回（避免浮點誤差） */
function mulFix(...xs) {
  let p = 1n, sc = 0;
  for (const x of xs) { const s = str(x).trim(); if (!/^\d+(\.\d+)?$/.test(s)) return NaN; const [a, b = ''] = s.split('.'); p *= BigInt(a + b); sc += b.length; }
  const den = 10n ** BigInt(sc), q = p * 100n / den, rem = p * 100n % den;   // 取到分，四捨五入
  return Number(q + (rem * 2n >= den ? 1n : 0n)) / 100;
}
/* 版本是一條鏈：照「寫進表的先後」，每一版的上一版ID 必須是當時的最後一版才算數。
   兩台同時用同一個基準，先寫進去的有效，後面那份（連同它的明細、交割）都不算。估值照生效時間排。 */
function listStock(m) {
  const head = {}, seen = new Set(), all = [];
  m[STK].forEach((r, w) => { const id = str(r[0]).trim(); if (!id || seen.has(id)) return; seen.add(id);
    const x = { id, prev: str(r[1]).trim(), pid: str(r[2]).trim() || 'main', at: str(r[3]).trim(), mode: MODE_FROM[str(r[4]).trim()] || 'manual', amt: num(r[5]), cur: str(r[6]).trim() || 'TWD',
      rate: num(r[7]) || 1, fx: num(r[7]) || 0, twd: str(r[8]).trim() === '' && str(r[12]).trim() === '待補' ? 0 : num(r[8]), hid: str(r[9]).trim(), src: str(r[10]).trim(), oid: str(r[11]).trim(), status: str(r[12]).trim() || '完整', made: num(r[13]), w };
    if (x.prev !== (head[x.pid] || '')) return; head[x.pid] = id; all.push(x); });
  const ok = new Set(all.map(x => x.id));
  const v = all.sort((a, b) => a.at === b.at ? a.w - b.w : (a.at < b.at ? -1 : 1));
  const h = {};
  const hseen = new Set();
  const effectiveTime = new Map(v.map(x => [x.id, x.at]));
  for (const r of m[HOLD]) { const hid = str(r[0]).trim(); if (!hid || !ok.has(hid)) continue;
    const hk = hid + '|' + str(r[2]).trim().toUpperCase(); if (hseen.has(hk)) continue; hseen.add(hk);   // 同一個請求被重送兩次：明細只算一次
    (h[hid] = h[hid] || []).push({ id: str(r[2]).trim(), market: str(r[3]).trim(), code: str(r[4]), name: str(r[5]), cur: str(r[6]).trim() || 'TWD', shares: str(r[7]).trim(),
      avg: str(r[8]).trim(), mp: str(r[9]).trim(), mpDate: str(r[10]).trim().slice(0, 10), mpAt: /T/.test(str(r[10])) ? str(r[10]).trim() : str(r[9]).trim() ? effectiveTime.get(hid) || '' : '', mpSrc: str(r[11]).trim() }); }
  // 同一個（版本、時點）有好幾列：以最後寫的為準
  const lastOf = new Map(); m[VAL].forEach((r, i) => { if (str(r[1]).trim() && ok.has(str(r[2]).trim())) lastOf.set(str(r[2]).trim() + '|' + str(r[1]).trim(), i); });
  const val = m[VAL].filter((r, i) => lastOf.get(str(r[2]).trim() + '|' + str(r[1]).trim()) === i).map(r => ({ pid: str(r[0]).trim() || 'main', at: str(r[1]).trim(), hid: str(r[2]).trim(), twd: str(r[3]).trim() === '' ? null : num(r[3]),
    fx: num(r[4]) || 0, status: str(r[5]).trim(), q: str(r[6]) })).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
  // 更正：同一版一起寫入的「更正」列（備註欄是被更正的異動ID），或舊版直接標「更正」
  const live = r => { const vid = str(r[1]).trim(); return vid === '' || ok.has(vid); };
  const voided = new Set(m[SADJ].filter(r => str(r[2]).trim() === '更正' && live(r)).map(r => str(r[7]).trim()));
  const aseen = new Set();
  const adj = m[SADJ].filter(r => { const id = str(r[0]).trim(); if (!id || aseen.has(id)) return false; aseen.add(id); return ADJ_FROM[str(r[2]).trim()] && str(r[8]).trim() !== '更正' && ok.has(str(r[1]).trim()) && !voided.has(id); })
    .map(r => ({ id: str(r[0]).trim(), vid: str(r[1]).trim(), kind: ADJ_FROM[str(r[2]).trim()], date: dateStr(r[3]), acc: str(r[4]).trim(), cur: str(r[5]).trim() || 'TWD', amt: num(r[6]), note: str(r[7]) }));
  return { v, h, val, adj, head };
}
const latestStock = (st, pid) => { const id = st.head[pid || 'main']; return id ? st.v.find(x => x.id === id) || null : null; };
const adjAccounts = m => new Set(listStock(m).adj.map(x => x.acc));
/** 某個帳戶到某天的餘額（原幣）：期初＋紀錄＋股票異動。拆分前用來確認拆出的金額不超過帳戶裡的錢 */
function balanceOf(m, acc, date, skip) {
  const a = listAccounts(m).find(x => x.name === acc); if (!a) return NaN;
  const rates = listRates(m), cur = a.currency || 'TWD'; let b = num(a.opening);
  for (const t of listTx(m)) { if (t.date > date) continue; const v = num(t.amt);
    if (t.kind === 'out' && t.acc === acc) b -= v; else if (t.kind === 'in' && t.acc === acc) b += v;
    else if (t.kind === 'xfer') { if (t.acc === acc) b -= v + num(t.fee);
      if (t.to === acc) { const tc = t.cur || 'TWD'; b += num(t.toAmt) > 0 ? num(t.toAmt) : tc === cur ? v : (rates[tc] || (tc === 'TWD' ? 1 : 0)) * v / ((cur === 'TWD' ? 1 : rates[cur]) || Infinity); } } }
  for (const x of listStock(m).adj) if (x.acc === acc && x.date <= date && !(skip && skip.has(x.id))) b += x.amt;
  return b;
}
const isLoanAcc = a => a.group === '投資・貸款' && num(a.rate) > 0 && num(a.loanPay) > 0;
/** 檢查並寫入一次「股票與 ETF」的儲存。不合格就記在 m.rejected，不影響同一批的其他紀錄 */
function stockSave(m, op) {
  op._ok = false; op._new = false;
  const rej = (code, msg) => { (m.rejected = m.rejected || []).push({ oid: str(op.oid), code, message: msg }); };
  const v = op.v || {}, oid = str(op.oid);
  if (!oid || !v.id || !/^[A-Za-z0-9_-]{2,40}$/.test(str(v.id))) return rej('bad_stock', '股票資料不完整');
  const st = listStock(m), pid = str(v.pid) || 'main', cur = latestStock(st, pid);
  // 已經寫過（回覆中斷後重送）：不重複。版本、明細、異動是同一個請求寫的，版本在就代表整組都在；但被排在後面的那份仍是衝突
  if (m[STK].some(r => str(r[11]).trim() === oid || str(r[0]).trim() === str(v.id))) {
    if (!st.v.some(x => x.id === str(v.id) && x.oid === oid) || st.v.some(x => x.prev === str(v.id) && x.src === '撤回')) return rej('stock_conflict', '股票與 ETF 在另一台裝置改過了，請重新打開確認');
    op._ok = true; op._twd = num((m[STK].find(r => str(r[0]).trim() === str(v.id)) || [])[8]); return; }
  if (str(op.base || '') !== (cur ? cur.id : '')) return rej('stock_conflict', '股票與 ETF 在另一台裝置改過了，請重新打開確認');
  const mode = ['manual', 'hold', 'archive'].includes(v.mode) ? v.mode : '';
  if (!mode) return rej('bad_stock', '不認識的計算方式');
  const at = str(v.at); if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(at) || Date.parse(at) > Date.now() + 10 * 60000) return rej('bad_stock', '盤點時間不對');
  let amt = 0, cy = 'TWD', rate = 1, twd = 0, status = '完整', rows = [];
  if (mode === 'manual') {
    amt = dec(v.amt); cy = v.cur === 'USD' ? 'USD' : 'TWD'; rate = cy === 'TWD' ? 1 : dec(v.rate);
    if (!(amt >= 0) || amt > 1e13 || decPlaces(v.amt) > 2) return rej('bad_amount', '請輸入 0 以上的有效金額');
    if (!(rate > 0) || rate > 1000) return rej('bad_rate', '沒有有效的美元匯率，請改填台幣');
    twd = r2(cy === 'TWD' ? amt : mulFix(str(v.amt), str(v.rate)));
  } else if (mode === 'hold') {
    const list = Array.isArray(v.holdings) ? v.holdings : [], seen = new Set();
    if (list.length > 300) return rej('bad_stock', '持股太多了');
    for (const x of list) {
      const id = str(x.id).toUpperCase(), mk = id.split(':')[0], sh = str(x.shares).trim();
      if (!SYM_RE.test(id)) return rej('bad_symbol', '不認識的股票代號');
      if (seen.has(id)) return rej('dup_symbol', '同一檔股票出現兩次，請合併成總股數'); seen.add(id);
      if (!/^\d+(\.\d+)?$/.test(sh) || !(Number(sh) > 0) || (mk !== 'US' && decPlaces(sh) > 0) || decPlaces(sh) > 6) return rej('bad_shares', id.split(':')[1] + ' 的股數不對');
      const ccy = mk === 'US' ? 'USD' : 'TWD';
      const mp = str(x.mp).trim(); if (mp && !(/^\d+(\.\d+)?$/.test(mp) && Number(mp) > 0 && decPlaces(mp) <= 6)) return rej('bad_price', id.split(':')[1] + ' 的手動價不對');
      const avg = str(x.avg).trim(); if (avg && !(/^\d+(\.\d+)?$/.test(avg) && decPlaces(avg) <= 6)) return rej('bad_price', id.split(':')[1] + ' 的均價不對');
      rows.push([str(v.id), pid, id, mk, str(x.code || id.split(':')[1]), str(x.name).slice(0, 60), ccy, sh, avg, mp, mp ? (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(str(x.mpAt)) && str(x.mpAt) <= new Date(Date.now() + 6e5).toISOString() ? str(x.mpAt) : at) : '', mp ? str(x.mpSrc).slice(0, 40) || '手動' : '']);
    }
    // 市值以伺服器這次算的為準（op._val 由 api 依行情和手動價先算好）；有缺價就是「待補」，不拿少一檔的合計當市值
    const sv = op._val || { twd: null, status: list.length ? '待補' : '完整', rate: 0 };
    twd = sv.twd === null ? 0 : sv.twd; status = list.length ? sv.status : '完整'; rate = sv.rate || 0; amt = twd;
    if (!list.length && v.confirmZero !== true) return rej('need_confirm', '要把股票市值改成 0，請確認');
  }
  const adj = Array.isArray(op.adj) ? op.adj : [], accs = listAccounts(m), adjRows = [];
  // 更正（刪除）之前的拆分或交割：和這一版一起生效
  const dels = (Array.isArray(op.adjDel) ? op.adjDel : []).map(str), skip = new Set(dels);
  for (const id of dels) if (!st.adj.some(x => x.id === id)) return rej('stock_conflict', '要更正的拆分或交割已經不在了，請重新打開確認');
  // 估值不完整（缺價或缺匯率）時不能同時動帳戶的錢：股票沒入帳，錢卻先扣了
  if ((adj.length || dels.length) && mode === 'hold' && status !== '完整') return rej('need_price', '還有股票缺價格或美元匯率，不能同時拆分、交割或更正；請先補單價');
  for (const x of adj) {
    const kind = x.kind === 'split' ? 'split' : x.kind === 'settle' ? 'settle' : '', a = accs.find(y => y.name === str(x.acc)), d = dateStr(x.date), n = dec(x.amt);
    if (!kind || !a || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !isFinite(n) || n === 0 || decPlaces(x.amt) > 2 || !/^[A-Za-z0-9_-]{2,40}$/.test(str(x.id))) return rej('bad_adj', '交割或拆分的資料不完整');
    if (str(x.cur || 'TWD') !== (a.currency || 'TWD')) return rej('adj_currency', '「' + a.name + '」的幣別是 ' + (a.currency || 'TWD') + '，和你填的不同，請重新打開確認金額');
    if (a.group === '信用卡' || isLoanAcc(a)) return rej('bad_adj', '「' + a.name + '」是信用卡或貸款，不能用來拆分或交割');
    if (kind === 'split') { if (n > 0) return rej('bad_adj', '拆分金額不對'); const b = balanceOf(m, a.name, d, skip); if (!(b >= -n - 0.005)) return rej('bad_adj', '「' + a.name + '」裡沒有那麼多錢可以分出來'); }
    if (m[SADJ].some(r => str(r[0]).trim() === str(x.id))) return rej('bad_adj', '交割或拆分的編號重複了');
    adjRows.push([str(x.id), str(v.id), ADJ_TO[kind], d, a.name, a.currency || 'TWD', n, str(x.note).slice(0, 60), '有效']);
  }
  for (const [k, id] of dels.entries()) { const t = st.adj.find(x => x.id === id); adjRows.push([str(v.id) + 'c' + k, str(v.id), '更正', t.date, t.acc, t.cur, 0, id, '有效']); }
  for (const r of rows) addRow(m, HOLD, r);
  for (const r of adjRows) addRow(m, SADJ, r);
  addRow(m, STK, [str(v.id), cur ? cur.id : '', pid, at, MODE_TO[mode], mode === 'manual' ? amt : mode === 'archive' ? 0 : twd, mode === 'manual' ? cy : 'TWD', mode === 'hold' ? (rate || '') : rate,
    mode === 'hold' && status !== '完整' && !twd ? '' : twd, mode === 'hold' ? str(v.id) : '', mode === 'hold' ? '行情' : '手動', oid, status, Date.now()]);
  op._ok = true; op._new = true; op._twd = mode === 'hold' && status !== '完整' && !twd ? 0 : twd;
}

/* ---------- 行情（第二階段） ----------
 * 來源（都在伺服器抓，App 不直接連）：
 *   台股上市 TWSE OpenAPI STOCK_DAY_ALL、上櫃 TPEx OpenAPI 每日收盤：免費，政府資料開放授權，每天收盤後一次（含開盤價和收盤價）
 *   美元匯率 中央銀行 新台幣/美元 銀行間收盤匯率：免費，每營業日 16:00 後
 *   私用美股 TGMCharts：僅單一已授權帳號、逐檔官方收盤。選配 Massive 日檔另依其授權。
 * KV：px:d:<市場>:<日期> 一天一份（全部代號的開盤、收盤）、px:days:<市場> 有資料的日期、fx:hist 匯率、px:log 最近的抓取紀錄
 * 每筆價格的「生效時間」用交易所當地的開盤、收盤時間，不是抓到的時間 */
const PX_TZ = { TW: 'Asia/Taipei', TWO: 'Asia/Taipei', US: 'America/New_York' };
const PX_T = { TW: ['09:00', '13:30'], TWO: ['09:00', '13:30'], US: ['09:30', '16:00'] };
const US_EARLY = { '2026-11-27': '13:00', '2026-12-24': '13:00', '2027-11-26': '13:00' };   // 美股提早收盤日（每年要補）
const PX_KEEP = 500;
const pxFormats = new Map();
function pxFormat(tz) {
  if (!pxFormats.has(tz)) pxFormats.set(tz, {
    offset: new Intl.DateTimeFormat('en-US',{ timeZone:tz, timeZoneName:'shortOffset' }),
    date: new Intl.DateTimeFormat('sv-SE',{ timeZone:tz }),
    time: new Intl.DateTimeFormat('en-GB',{ timeZone:tz, hour:'2-digit', minute:'2-digit', hourCycle:'h23' }),
    day: new Intl.DateTimeFormat('en-US',{ timeZone:tz, weekday:'short' })
  });
  return pxFormats.get(tz);
}
function tzOff(tz, ms) {
  const v = pxFormat(tz).offset.formatToParts(ms).find(x => x.type === 'timeZoneName').value;
  const mm = v.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/); return mm ? (mm[1] === '-' ? -1 : 1) * (Number(mm[2]) * 60 + Number(mm[3] || 0)) : 0;
}
/** 某地某日某時刻 → UTC ISO（處理夏令時間） */
function zonedISO(d, hm, tz) { const g = Date.parse(d + 'T' + hm + ':00Z'); let t = g - tzOff(tz, g) * 60000; t = g - tzOff(tz, t) * 60000; return new Date(t).toISOString(); }
const EV = new Map();
const evAt = (mk, d, s) => { const k = mk + d + s; if (!EV.has(k)) EV.set(k, zonedISO(d, s === 'o' ? PX_T[mk][0] : (mk === 'US' && US_EARLY[d]) || PX_T[mk][1], PX_TZ[mk])); return EV.get(k); };
const fxAtT = d => evAt('FX', d, 'c');
PX_T.FX = ['16:00', '16:00']; PX_TZ.FX = 'Asia/Taipei';
const localDate = (tz, ms) => pxFormat(tz).date.format(ms);
const localHM = (tz, ms) => pxFormat(tz).time.format(ms);
const isWeekday = (tz, ms) => !['Sat', 'Sun'].includes(pxFormat(tz).day.format(ms));
// 休市日也可能沿用前一個收盤價。估值時點與報價日分開，避免把舊價標為今天的價格。
const PX_PUBLISH = { TW:'14:00', TWO:'14:00', US:'17:15', FX:'16:30' };
function quoteWeekday(day, step) {
  const d = new Date(day + 'T12:00:00Z');
  do { d.setUTCDate(d.getUTCDate() + step); } while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
}
function expectedQuote(mk, ms) {
  const zone = PX_TZ[mk], d = localDate(zone, ms);
  return isWeekday(zone, ms) && localHM(zone, ms) >= PX_PUBLISH[mk] ? d : quoteWeekday(d, -1);
}
function quoteInfo(mk, px, t) {
  if (px.s === 'm') return { ...px, stale:false, expires:'' };
  const k = 'expiry:' + mk + px.d + px.s;
  if (!EV.has(k)) EV.set(k, zonedISO(px.s === 'o' ? px.d : quoteWeekday(px.d, 1), PX_PUBLISH[mk], PX_TZ[mk]));
  const expires = EV.get(k);
  return { ...px, stale:t >= expires, expires };
}
/* 美股免費模式只給指定的私用帳號。身分來自 Google 登入工作階段，不接受前端自報。
 * 授權只在伺服器交換；讀取官方日收盤，絕不把股數、金額或帳戶送給行情商。 */
// Cloudflare Workers 舊相容日期不接受 redirect:error。外部請求一律限制 HTTPS、等待時間並拒絕轉址。
async function marketFetch(url, init = {}, timeout = 9000) {
  if (new URL(url).protocol !== 'https:') throw new Error('行情來源必須使用 HTTPS');
  const r = await fetch(url, { ...init, redirect:'manual', signal:AbortSignal.timeout(timeout) });
  if (r.redirected || (r.status >= 300 && r.status < 400)) throw new Error('行情來源發生轉址');
  return r;
}
const TGM_API = 'https://tgmcharts.com/api/v1';
// 只讀固定的公開美股資料集。開關只採用 Worker 設定，不採用請求標頭或使用者的帳號。
// post-no-preference/stocks https://www.dolthub.com/repositories/post-no-preference/stocks
// 僅擷取日收盤及代號，轉為按日查詢。選材與編排依 https://creativecommons.org/licenses/by-sa/4.0/
const hasDolt = env => env.DOLT_US === 'daily' || env.DOLT_US === 'stage-v85' ||
  (env.DOLT_US == null && env.APP_ORIGIN === 'https://money.doublebearstudio.com');
const DOLT_INDEX = 'dolt85:US:index', DOLT_LIMIT = 18000;
const doltSymbol = s => /^[A-Z0-9][A-Z0-9.$-]{0,11}$/.test(s);
const doltAlias = s => /^BRK-[AB]$/.test(s) ? s.replace('-', '.') : s;
function doltDate(d, now) {
  if (!/^\d{4}-\d\d-\d\d$/.test(d)) return false;
  const t = Date.parse(d+'T12:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0,10)===d &&
    isWeekday('America/New_York',t) && evAt('US',d,'c') <= new Date(now).toISOString();
}
async function doltSQL(sql) {
  const url='https://www.dolthub.com/api/v2/databases/post-no-preference/stocks/sql?ref=master&limit='+DOLT_LIMIT+'&timeout_ms=55000&q='+encodeURIComponent(sql);
  const r=await marketFetch(url,{headers:{Accept:'application/json'}},65000);
  if(!r.ok)throw new Error('HTTP '+r.status);
  if(Number(r.headers.get('content-length'))>1600000)throw new Error('oversize');
  const s=await r.text();
  if(s.length>1600000)throw new Error('oversize');
  const j=JSON.parse(s)?.data;
  if(j?.status!=='success'||!Array.isArray(j.rows))throw new Error('query');
  return j.rows;
}
// 以日期和代號讀取行情。不接受客戶端提供 SQL 或持股清單，查詢時不回傳使用者資訊。
async function doltReadDay(d, now) {
  if(!doltDate(d,now))throw new Error('date');
  const [totals,rows]=await Promise.all([
    doltSQL("SELECT COUNT(*) FROM ohlcv WHERE date='"+d+"'"),
    doltSQL("SELECT act_symbol, close FROM ohlcv WHERE date='"+d+"' ORDER BY act_symbol LIMIT "+DOLT_LIMIT)
  ]);
  const count=Number(totals[0]?.[0]);
  if(!count)return null;
  if(!Number.isInteger(count)||count<9000||count>=DOLT_LIMIT)throw new Error('count');
  return {d,rows,count};
}
async function doltStore(env,day,now) {
  const {d,rows,count}=day;
  if(!hasDolt(env)||!doltDate(d,now)||!Array.isArray(rows)||rows.length!==count||count<9000||count>=DOLT_LIMIT)throw new Error('incomplete');
  const names=new Set(), parts=['\n'];
  for(const row of rows){
    if(!Array.isArray(row)||row.length!==2)throw new Error('row');
    const [code,raw]=row;
    if(typeof code!=='string'||(typeof raw!=='number'&&(typeof raw!=='string'||!/^\d+(?:\.\d+)?$/.test(raw))))throw new Error('row');
    const price=Number(raw);
    if(!doltSymbol(code)||names.has(code)||!(price>0)||!Number.isFinite(price)||price>=1e9)throw new Error('row');
    names.add(code);parts.push(code+'='+price+'\n');
  }
  if(!['AAPL','NVDA','MSFT','SPY','QQQ','VOO'].every(k=>names.has(k)))throw new Error('missing');
  const before=(await getJ(env,DOLT_INDEX))||[];
  if(before.at(-1)?.n && count < before.at(-1).n*0.94)throw new Error('short');
  const packed=parts.join(''), key='dolt85:US:'+d+':'+(await sha(packed)).slice(0,18);
  const record={d,n:count,key,got:new Date(now).toISOString()};
  // 先存新檔再公布索引。KV 的跨節點傳播可能延遲，仍保留前一日可用檔案。
  await env.LEDGER.put(key,packed,{expirationTtl:430*86400});
  const history=(await getJ(env,DOLT_INDEX))||[];
  const days=history.filter(x=>x.d!==d).concat(record).sort((a,b)=>a.d.localeCompare(b.d)).slice(-260);
  await putJ(env,DOLT_INDEX,days);
  return {mk:'US',src:'DoltHub',ok:true,d,n:count,expected:expectedQuote('US',now),fresh:d>=expectedQuote('US',now)};
}
async function doltDaily(env,now,force=false) {
  if(!hasDolt(env))return;
  const local=localDate(TZ,now), hm=localHM(TZ,now), target=quoteWeekday(local,-1);
  const index=await getJ(env,DOLT_INDEX)||[], latest=index.at(-1);
  // 美股通常次日台灣 13:30 左右發布。紐約週五收盤於台灣週六取得。
  if(!force&&latest?.d>=target&&!await env.LEDGER.get('dolt85:catchup'))return;
  if(!force&&latest&&(hm<'13:35'||(hm>='16:00'&&!hm.endsWith(':00'))))return;
  if(!force&&await env.LEDGER.get('dolt85:retry:'+target))return;
  let d=target;
  try{
    // 休市或中斷數日後先找最新可用日，後續排程再補缺日。
    // 只用公開提交記錄判斷可能已公布的日期，實際價格與筆數各自由行情表核對。
    const changes=await doltSQL('SELECT message FROM dolt_log LIMIT 18');
    const valid=[...new Set(changes.map(r=>/^ohlcv (\d{4}-\d\d-\d\d) update\b/.exec(String(r[0]))?.[1])
      .filter(x=>x&&x<=target&&doltDate(x,now)))].sort().reverse();
    if(!valid.length)valid.push(target);
    const pending=valid.filter(x=>!index.some(y=>y.d===x)&&(!index.length||x>index[0].d));
    if(force)d=valid[0];
    else if(pending.length){
      d=pending[0];
      if(index.length&&pending.length>1)await putJ(env,'dolt85:catchup',true,86400);
      else if(await env.LEDGER.get('dolt85:catchup'))await env.LEDGER.delete('dolt85:catchup');
    }else{
      await putJ(env,'dolt85:retry:'+target,true,hm>='16:00'?3300:780);
      return {mk:'US',src:'DoltHub',ok:true,d:latest?.d||'',expected:target,n:latest?.n||0,fresh:false};
    }
    const data=await doltReadDay(d,now);
    if(!data)throw new Error('empty');
    return await doltStore(env,data,now);
  }catch(e){
    const reason=/^(date|query|oversize|count|missing|row|empty|short|incomplete|HTTP \d{3})$/.test(e.message)?e.message:'unavailable';
    return {mk:'US',src:'DoltHub',ok:false,expected:target,d:latest?.d||'',n:latest?.n||0,primaryIssue:reason,fresh:false};
  }
}
async function doltEvents(ctx,symbol,from,to,needs) {
  const code=doltAlias(symbol), wanted=new Set(), days=await ctx.doltIndex(), out=[];
  if(!doltSymbol(code))return out;
  function pick(t){
    let lo=0,hi=days.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(evAt('US',days[mid].d,'c')<=t)lo=mid+1;else hi=mid}
    if(lo)wanted.add(lo-1)
  }
  if(needs?.length){for(const t of needs)pick(t)}
  else {pick(from);pick(to);if(from!==to)days.forEach(({d},i)=>{const t=evAt('US',d,'c');if(t>=from&&t<=to)wanted.add(i)})}
  const seen=new Map();
  for(const i of [...wanted].sort((a,b)=>b-a)){
    for(let j=i;j>=Math.max(0,i-4);j--){
      if(seen.get(j))break;
      if(seen.has(j))continue;
      seen.set(j,false);
      const file=await ctx.doltFile(days[j]);
      if(!file)continue;
      const marker='\n'+code+'=', pos=file.indexOf(marker);
      if(pos===-1)continue;
      const start=pos+marker.length, price=Number(file.slice(start,file.indexOf('\n',start)));
      const d=days[j].d;
      if(price>0&&Number.isFinite(price)){
        seen.set(j,true);
        out.push({at:evAt('US',d,'c'),d,p:price,s:'c'});
        break;
      }
    }
  }
  return out.sort((a,b)=>a.at.localeCompare(b.at));
}
const tgmOwner = env => str(env.TGM_OWNER_EMAIL).trim().toLowerCase();
const tgmAllowed = (env, u) => !!tgmOwner(env) && u?.googleEmailVerified !== false && tgmOwner(env) === str(u && u.email).trim().toLowerCase();
const tgmSlot = async env => 'us:link:' + await sha(tgmOwner(env));
async function quoteAccess(env, user, cron = false) {
  // 每個請求各自建立設定，避免在共享 env 上留下上一位使用者的授權。
  const e = { ...env, LEDGER: env.LEDGER, TGM_KEY: '', usCanLink: false };
  if (hasDolt(env)) return { ...e, MASSIVE_KEY:'', usCanLink:false };
  if (!tgmOwner(env) || (!cron && !tgmAllowed(env, user))) return e;
  e.usCanLink = !env.TGM_KEY;
  let key = str(env.TGM_KEY).trim();
  if (!key) {
    const rec = await getJ(env, await tgmSlot(env));
    if (rec && (cron || rec.sub === user.sub)) key = await open(env, rec.sealed);
  }
  if (key) {
    e.TGM_KEY = key; e.MASSIVE_KEY = '';
    e.usScope = (await sha(tgmOwner(env) + ':' + key)).slice(0, 24);
  }
  return e;
}
async function usLink(env, u, body) {
  if (hasDolt(env) || !tgmAllowed(env, u) || env.TGM_KEY) throw new AppError('forbidden', 403);
  const slot = await tgmSlot(env);
  if (body.action === 'usUnlink') {
    await env.LEDGER.delete(slot);
    return { ok: true, linked: false };
  }
  if (body.action === 'usLinkStart') {
    const r = await marketFetch(TGM_API + '/keys/device', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Maneki Neko' }) });
    if (!r.ok) throw new AppError('us_link', 503, '目前無法取得授權碼，請稍後再試');
    const j = await r.json(), code = str(j.user_code);
    if (typeof j.device_code !== 'string' || !j.device_code || !/^[A-Z0-9-]{6,24}$/.test(code)) throw new AppError('us_link', 502);
    const expires = Date.now() + Math.min(600, Number(j.expires_in) || 600) * 1000;
    const ticket = await seal(env, JSON.stringify({ type: 'us-link', sub: u.sub, expires, device: j.device_code }));
    return { ok: true, code, ticket, expires, interval: Math.max(5, Number(j.interval) || 5) };
  }
  let t;
  try { t = JSON.parse(await open(env, str(body.ticket))); } catch (_) {}
  if (!t || t.type !== 'us-link' || !t.device || t.sub !== u.sub || !(t.expires > Date.now()))
    throw new AppError('us_expired', 400, '授權碼已失效，請重新連結');
  const r = await marketFetch(TGM_API + '/keys/device/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: t.device }) });
  const j = await r.json();
  if (j.error === 'authorization_pending' || j.error === 'slow_down') return { ok: true, pending: true, slow: j.error === 'slow_down' };
  if (!r.ok || !/^tgm_live_[A-Za-z0-9_-]{20,160}$/.test(str(j.api_key)))
    throw new AppError('us_link', 400, '沒有取得授權，請重新連結或改用手填');
  await putJ(env, slot, { sub: u.sub, sealed: await seal(env, j.api_key) });
  return { ok: true, linked: true };
}
const TGM_ID = /^US:[A-Z][A-Z0-9.-]{0,11}$/;
const tgmPending = new Map();
async function getUsClose(ctx, id, now, cacheOnly = false) {
  const env = ctx.env, code = id.slice(3), key = 'us:quote:' + env.usScope + ':' + code;
  const old = await getJ(env, key) || { series: [] };
  if (cacheOnly) return old;
  const ny = 'America/New_York', d = localDate(ny, now), after = isWeekday(ny, now) && localHM(ny, now) >= '17:15';
  const latest = old.series.at(-1);
  // 盤前／盤中查過的上個交易日收盤，不應擋住今天的第一輪盤後更新。
  const checkedAfter = old.checked && localDate(ny, old.checked) === d && localHM(ny, old.checked) >= '17:15';
  // 舊版沒有記錄失敗次數，暫時連線失敗一律等一小時。保留 404、停牌與額度限制。
  const retryAt = old.retry && old.failures == null && old.notice === '美股行情暫時無法更新，稍後自動重試。'
    ? old.retry - 3600000 + 45000 : old.retry;
  // 故障退避到期後允許再次查詢，不讓上一次成功的 checked（盤前最長 16 小時）蓋掉重試時點。
  if (retryAt ? retryAt > now : old.checked && ((now - old.checked < 3600000 && (!after || checkedAfter)) ||
      (latest && latest[0] >= d && !old.notice) || (latest && !after && now - old.checked < 16 * 3600000))) {
    if (old.notice) ctx.usNotice = old.notice;
    return old;
  }
  if (ctx.usStopped) return old;
  if (!ctx.usBlock) ctx.usBlock = getJ(env, 'us:pause:' + env.usScope);
  const pause = await ctx.usBlock;
  if (pause && pause.until > now) {
    ctx.usNotice = pause.notice; ctx.usAuthExpired = !!pause.auth;
    ctx.usStopped = true; return old;
  }
  if (tgmPending.has(key)) return tgmPending.get(key);
  if (!ctx.usQuota) {
    ctx.usNotice ||= '美股分批查價中，稍後會再更新。';
    return old;
  }
  ctx.usQuota--;
  const request = (async () => {
    let r, j, transient=false, retryAfter=0;
    try {
      // 兩次加短暫等待以原本約 7 秒為限。只重試行情 GET，不重送授權交換或錯誤資料。
      for (const [attempt,timeout] of [4500,2200].entries()) {
        r=undefined; transient=false;
        try {
          r = await marketFetch(TGM_API + '/summary/' + encodeURIComponent(code), {
            headers: { Accept: 'application/json', Authorization: 'Bearer ' + env.TGM_KEY }
          }, timeout);
          if (r.ok) { j=await r.json(); break; }
          const hint = r.headers?.get('Retry-After')?.trim() || '';
          if (hint) retryAfter = Math.max(0,Math.ceil(/^\d+$/.test(hint) ? Number(hint) : (Date.parse(hint)-now)/1000)) || 0;
          transient = r.status===408 || (r.status>=500 && r.status<600);
          r.body?.cancel().catch(()=>{});
        } catch (err) {
          transient = ['AbortError','TimeoutError','TypeError','NetworkError'].includes(err?.name) ||
            err?.retryable===true || /network connection lost|connection reset|fetch failed|timed out/i.test(err?.message);
        }
        if (!transient || attempt || retryAfter || ctx.usStopped || !ctx.usQuota) break;
        await new Promise(resolve=>setTimeout(resolve,200));
        if (ctx.usStopped || !ctx.usQuota) break;
        ctx.usQuota--;
      }
      if (ctx.usStopped && !j) return old;
      if (r && (r.status === 429 || r.status === 401 || r.status === 403)) {
        ctx.usStopped = true; ctx.usAuthExpired = r.status !== 429;
        const secs = Math.max(ctx.usAuthExpired ? 3600 : 60,retryAfter || 3600);
        ctx.usNotice = ctx.usAuthExpired ? '美股授權失效，請重新連結。' : '美股免費額度已用完，稍後自動重試。';
        const pause = { notice: ctx.usNotice, auth: ctx.usAuthExpired, until: now + secs * 1000 };
        ctx.usBlock = Promise.resolve(pause);
        await putJ(env, 'us:pause:' + env.usScope, pause, secs);
        return old;
      }
      if (r?.ok && j) {
        const p = j.price || {}, day = p.lastCloseDate;
        const close = typeof p.lastClose==='number' ? p.lastClose :
          typeof p.lastClose==='string' && /^\d+(\.\d+)?$/.test(p.lastClose) ? Number(p.lastClose) : NaN;
        if (typeof j.symbol==='string' && j.symbol.toUpperCase() === code && j.currency === 'USD' &&
            typeof day==='string' && /^\d{4}-\d\d-\d\d$/.test(day) && isWeekday(ny,Date.parse(day+'T12:00:00Z')) &&
            day <= d && new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) === day &&
            Number.isFinite(close) && close > 0 && Date.parse(evAt('US', day, 'c')) <= now) {
          const series = old.series.filter(x => x[0] !== day);
          series.push([day, 0, close]); series.sort((a, b) => a[0].localeCompare(b[0]));
          const val = { name: str(j.name).slice(0, 60), checked: now, series: series.slice(-PX_KEEP) };
          const expected = str(p.expectedCloseDate);
          if (latest && day < latest[0]) { ctx.usNotice='美股來源仍是舊行情，稍後自動重試。'; return old; }
          if (p.lastCloseStatus === 'pending' || (after && (day < d || expected && expected !== d))) {
            val.notice = '美股目前使用 ' + day + ' 的收盤價，休市或行情尚未公布時會沿用上次價格。';
          }
          if (p.lastCloseStatus === 'inactive' || p.lastCloseStatus === 'unavailable') {
            val.notice = code + ' 目前沒有新行情，請確認最後報價日期。'; val.retry = now + 86400000;
          }
          if (val.notice) ctx.usNotice = val.notice;
          await putJ(env, key, val, 180 * 86400);
          return val;
        }
      }
    } catch (_) { /* 不把含有請求資訊的錯誤寫到 log */ }
    ctx.usNotice = r && r.status === 404 ? code + ' 暫無收盤價，請確認代號。' : '美股行情暫時無法更新，稍後自動重試。';
    // 仍連不上就保留原始報價日、收盤價和取得時間。下一次查詢或排程依次等待 45、90、180 秒，最長 15 分鐘。
    const failures = transient ? Math.min(6,(old.failures||0)+1) : 0;
    const wait = failures ? Math.min(900,45*2**(failures-1)) : r?.status===404 ? 86400 : 3600;
    await putJ(env, key, { ...old, notice:ctx.usNotice, failures, retry:now+Math.max(wait,retryAfter)*1000 }, 180 * 86400);
    return old;
  })();
  tgmPending.set(key, request);
  try { return await request; } finally { tgmPending.delete(key); }
}
async function usSeries(ctx, id, now = Date.now(), cacheOnly = false) {
  if (!ctx.env.TGM_KEY || !TGM_ID.test(id)) return [];
  if (!ctx.us.has(id)) ctx.us.set(id, getUsClose(ctx, id, now, cacheOnly));
  const v = await ctx.us.get(id);
  for (const x of v.series) ctx.usDays.add(x[0]);
  if (v.checked > (ctx.usGot || 0)) ctx.usGot = v.checked;
  return v.series;
}
async function warmUs(ctx, ids, now = Date.now(), cacheOnly = false) {
  if (!ctx.env.TGM_KEY) return;
  const tickers = [...new Set(ids)].filter(id => TGM_ID.test(id));
  for (let i = 0; i < tickers.length; i += 4)
    await Promise.all(tickers.slice(i, i+4).map(id => usSeries(ctx, id, now, cacheOnly)));
}
// 只追蹤指定帳號各本帳仍持有的代號。收盤後輪流抓取，沒有登入時也能補價。
async function watchUs(ctx, sheet, ids) {
  const env = ctx.env;
  if (!env.TGM_KEY) return;
  const key = 'us:watch:' + env.usScope + ':' + (await sha(sheet)).slice(0, 20);
  const watch = [...new Set(ids)].filter(id => TGM_ID.test(id)).sort();
  const prev = await getJ(env, key), today = localDate('Asia/Taipei', Date.now());
  if (!watch.length) { if (prev) await env.LEDGER.delete(key); return; }
  if (prev && prev.day === today && prev.watch.join(',') === watch.join(',')) return;
  await putJ(env, key, { day: today, watch }, 120 * 86400);
}
async function scheduledUs(env, now) {
  const e = await quoteAccess(env, null, true);
  if (!e.TGM_KEY) return;
  const ids = new Set(), prefix = 'us:watch:' + e.usScope + ':';
  let cursor;
  do {
    const page = await e.LEDGER.list({ prefix, cursor, limit: 50 });
    for (const k of page.keys) {
      const w = await getJ(e, k.name);
      for (const id of w?.watch || []) ids.add(id);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  const hm = localHM('America/New_York', now).split(':').map(Number);
  const slot = (hm[0] - 17) * 4 + Math.floor(hm[1] / 15) - 1;
  // 每輪每批最多 12 檔。17:15 起輪詢到紐約當天 23:45，兩輪間隔至少 75 分鐘，
  // 只對仍缺當天收盤價的代號補抓。每個排程日最多 27 批，不另開次日的舊輪次。
  const round = Math.max(5, Math.ceil(ids.size / 12));
  if (!ids.size || slot < 0 || slot >= 27 || (slot % round) * 12 >= ids.size) return;
  const start = (slot % round) * 12, sorted = [...ids].sort();
  // 不同帳本合計超過單日容量時輪替起點，避免永遠只更新字母較前面的代號。
  const offset = ids.size > 324 ? (Math.floor(Date.parse(localDate('America/New_York',now)) / 86400000) * 324) % ids.size : 0;
  const ctx = pxCtx(e);
  await warmUs(ctx, sorted.slice(offset).concat(sorted.slice(0, offset)).slice(start, start + 12), now);
  const dates = (await Promise.all(ctx.us.values())).map(x => x.series.at(-1)?.[0] || '').sort();
  const expected = localDate('America/New_York', now);
  const fresh = !ctx.usNotice && dates.length > 0 && dates.every(d => d === expected);
  return { mk:'US', src:'TGMCharts', d:dates[0] || '', expected, fresh, ok:fresh, n:ctx.us.size, note:fresh ? '' : '部分收盤價待更新' };
}
/** 一次請求裡共用的行情讀取（同一份只讀一次） */
function pxCtx(env) {
  // 讀取失敗會丟出錯誤（不當成「沒有資料」），呼叫的地方就不會寫回空的、也不會把完整估值降成待補
  const c = new Map(), get = k => { if (!c.has(k)) { const p = getJ(env, k); p.catch(() => c.delete(k)); c.set(k, p); } return c.get(k); };
  const ctx = { env, budget: 60, gaps: new Map(), us:new Map(), usDays:new Set(), usQuota:12,
    // 相同日期的全市場檔只算一次，讀取上限不等同當日沒有成交。
    async market(mk, d) {
      const k = 'px:d:' + mk + ':' + d;
      if (!c.has(k)) {
        if (ctx.budget <= 0) {
          if (!ctx.gaps.has(mk)) ctx.gaps.set(mk, new Set());
          ctx.gaps.get(mk).add(d); return null;
        }
        ctx.budget--;
      }
      return get(k);
    },
    doltIndex: async () => await get(DOLT_INDEX)||[],
    async doltFile(entry) {
      const k=entry.key;
      if(!c.has(k)){
        if(ctx.budget<=0){if(!ctx.gaps.has('US'))ctx.gaps.set('US',new Set());ctx.gaps.get('US').add(entry.d);return null}
        ctx.budget--;
        c.set(k,env.LEDGER.get(k))
      }
      const file=await c.get(k);
      if(!file){
        if(!ctx.gaps.has('US'))ctx.gaps.set('US',new Set());
        ctx.gaps.get('US').add(entry.d)
      }
      return file;
    },
    days: async mk => mk==='US' && hasDolt(env) ? (await ctx.doltIndex()).map(x=>x.d) : mk === 'US' && env.TGM_KEY ? [...ctx.usDays].sort() : (await get('px:days:' + mk)) || [], day: (mk, d) => get('px:d:' + mk + ':' + d), fx: async () => (await get('fx:hist')) || [],
    revisions: async mk => (await get('px:rev:' + mk)) || [],
    w: async mk => (mk==='TWO' && await get('px:w:TWO')) || (await get('px:w')) || { s: {}, t: {} } };
  return ctx;
}
/* 有人持有的代號：每檔一串最近的 [日期, 開盤, 收盤]（上櫃另存），估值只讀這一份，不用每次讀整天的全市場清單 */
const PX_W = 260;
/** 某一檔的價格事件（生效時間由小到大）。有追蹤序列就用序列；沒有（新加入、補登很久以前）才讀當天全市場清單 */
async function eventsFor(ctx, id, tMin, tMax, needs) {
  const [mk, code] = id.split(':'), out = [];
  if (mk==='US' && hasDolt(ctx.env)) return doltEvents(ctx,code,tMin,tMax,needs);
  if (mk === 'US' && ctx.env.TGM_KEY) {
    for (const [d, , p] of await usSeries(ctx, id)) out.push({ at: evAt('US', d, 'c'), p, d, s: 'c' });
    return out;
  }
  if (mk === 'US' && !ctx.env.MASSIVE_KEY) return [];
  const series = (await ctx.w(mk)).s?.[id] || [], byDay = new Map(series.map(x => [x[0], x]));
  const days = await ctx.days(mk), want = new Set();
  function pick(t) {
    let lo = 0, hi = days.length;
    while (lo < hi) { const mid = (lo+hi) >>> 1; if (evAt(mk, days[mid], 'o') <= t) lo = mid+1; else hi = mid; }
    for (let i = lo-1; i >= Math.max(0,lo-4); i--) {
      if (byDay.has(days[i])) break;
      want.add(days[i]);
    }
  }
  if (needs?.length) for (const t of needs) pick(t);
  else { pick(tMin); for (const d of days) if (!byDay.has(d) && evAt(mk,d,'o') <= tMax && evAt(mk,d,'c') >= tMin) want.add(d); }
  for (const d of [...want].sort().reverse()) {
    const q = (await ctx.market(mk, d))?.q?.[code];
    if (q) byDay.set(d, [d, q[0], q[1]]);
  }
  for (const [d, o, c] of byDay.values()) {
    if (o > 0) out.push({ at: evAt(mk,d,'o'), p:o, d, s:'o' });
    if (c > 0) out.push({ at: evAt(mk,d,'c'), p:c, d, s:'c' });
  }
  return out.sort((a,b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
}
const pnum = v => { const n = Number(str(v).replace(/,/g, '')); return isFinite(n) && n > 0 ? n : 0; };
/** 某檔股票在某個時間點的最後一筆價格（只往前找） */
async function priceAt(ctx, id, t) { const ev = await eventsFor(ctx, id, t, t); let p = null; for (const e of ev) if (e.at <= t) p = e; return p ? quoteInfo(id.split(':')[0], p, t) : null; }
async function fxAt(ctx, t) { const h = await ctx.fx(); for (let i = h.length - 1; i >= 0; i--) if (fxAtT(h[i][0]) <= t) return quoteInfo('FX', { r: h[i][1], d: h[i][0], at: fxAtT(h[i][0]) }, t); return null; }
/** 一版持股在多個時間點的台幣市值（預覽、儲存、補歷史都用這一個，規則才會一致）
 *  價格：該時點之前最後一筆行情。手動價從盤點時點（verAt）起生效，之後有更新的行情才換成行情。
 *  美元匯率：該時點之前最近的央行收盤匯率（10 天內）；沒有時，只有「今天」的估值可以用帳本的 USD 匯率，過去的不用今天的匯率補。
 *  任何一檔缺價或缺匯率就是「待補」，不拿少一檔的合計當市值。 */
async function evalTimes(ctx, list, times, verAt, ledgerUsd, verRate) {
  times = [...times].sort(); if (!times.length) return [];
  const tMin = times[0], tMax = times[times.length - 1], hs = [];
  for (const x of list) { const id = str(x.id).toUpperCase(); hs.push({ x, id, ok: SYM_RE.test(id), ev: SYM_RE.test(id) ? await eventsFor(ctx, id, tMin, tMax, times) : [], k: -1 }); }
  const fx = hs.some(h => h.ok && h.id.startsWith('US:')) ? (await ctx.fx()).map(([d, r]) => ({ at: fxAtT(d), r, d })) : [];
  const today = localDate('Asia/Taipei', Date.now()); let fk = -1;
  return times.map(t => {
    let sum = 0, miss = [], rate = 0, fxSrc = '', q = [], items = {}, old = [], dates = {};
    while (fk + 1 < fx.length && fx[fk + 1].at <= t) fk++;
    for (const h of hs) {
      const code = h.id.split(':')[1] || h.id; if (!h.ok) { miss.push(code); continue; }
      while (h.k + 1 < h.ev.length && h.ev[h.k + 1].at <= t) h.k++;
      let px = h.k >= 0 ? h.ev[h.k] : null;
      const mp = str(h.x.mp).trim(), mpAt = str(h.x.mpAt || verAt || t);
      if (mp && pnum(mp) && mpAt <= t && (!px || px.at <= mpAt)) px = { p: pnum(mp), at: mpAt, s: 'm', d: localDate('Asia/Taipei', Date.parse(mpAt)) };
      if (!px) { miss.push(code); continue; }
      const sh = str(h.x.shares).trim(); let v;
      if (h.id.startsWith('US:')) {
        const f = fk >= 0 && Date.parse(t) - Date.parse(fx[fk].at) < 10 * 864e5 ? fx[fk] : null;
        // 央行收盤匯率（10 天內）＞儲存時確認的匯率（之後的時點沿用）＞帳本匯率（只限今天）
        if (f) { rate = f.r; fxSrc = '央行 ' + f.d; } else if (verRate > 0 && verAt && t >= verAt) { rate = verRate; fxSrc = '儲存時的匯率 ' + localDate('Asia/Taipei', Date.parse(verAt)).slice(5); }
        else if (ledgerUsd > 0 && localDate('Asia/Taipei', Date.parse(t)) === today) { rate = ledgerUsd; fxSrc = '帳本匯率（今天）'; }
        else { miss.push('美元匯率'); continue; }
        v = mulFix(sh, str(px.p), str(rate));
      } else v = mulFix(sh, str(px.p));
      if (!isFinite(v)) { miss.push(code); continue; }
      const mk = h.id.split(':')[0], item = quoteInfo(mk, px, t);
      sum += v; items[h.id] = item;
      if (item.stale) old.push(code);
      if (px.s !== 'm' && (!dates[mk] || px.d < dates[mk])) dates[mk] = px.d;
      if (list.length <= 20) q.push(code + '=' + px.p + (px.s === 'm' ? '手動' : (px.s === 'c' ? '收' : '開') + px.d.slice(5)));
    }
    const ok = !miss.length; miss = [...new Set(miss)];
    const labels = Object.keys(dates).sort().map(mk => mk + '=' + dates[mk]);
    const stamp = labels.length ? '報價 ' + labels.join(' ') + '；' : '';
    return { t, twd: ok ? r2(sum) : null, status: ok ? '完整' : '待補', rate, fxSrc, miss, items, dates, q: stamp + (ok ? '' : '缺 ' + miss.join('、') + (q.length ? '；' : '')) + (old.length ? '沿用舊價 ' + old.join('、') + '；' : '') + q.join(' '), old };
  });
}
async function valueHold(ctx, list, t, verAt, ledgerUsd, confirmedRate) { return (await evalTimes(ctx, list, [t], verAt || t, ledgerUsd, confirmedRate))[0]; }
/** 逐檔的估值歷史：每次同步重算最近一段（從上次寫到的前 3 天、已更正的交易日內，加上還是「待補」的點和版本本身的時點）。
 *  行情晚到或更正時，同一個（版本、時點）那一列直接改，不重複追加；每一列都用當時有效的那一版股數。 */
async function stockBackfill(ctx, m, ledgerUsd) {
  const st = listStock(m), out = [], nowMs = Date.now(), now = new Date(nowMs).toISOString();
  const have = new Map(); m[VAL].forEach(r => have.set(str(r[2]).trim() + '|' + str(r[1]).trim(), r));
  for (const pid of new Set(st.v.map(v => v.pid))) {
    const vs = st.v.filter(v => v.pid === pid);
    for (let i = 0; i < vs.length && out.length < 400; i++) {
      const v = vs[i], hs = st.h[v.id] || []; if (v.mode !== 'hold' || !hs.length) continue;
      const end = i + 1 < vs.length ? vs[i + 1].at : now;
      // 目前持有的代號已在同步前更新。已賣出的部位只讀快取，避免不必要的查詢。
      if (ctx.env.TGM_KEY) await warmUs(ctx, hs.map(h => h.id), nowMs, true);
      // 要算的時點：版本本身、這一版生效期間每個交易日的開盤和收盤（從日期索引來，不用讀行情）、美股的匯率時點
      const all = new Set([v.at]), mks = new Set(hs.map(x => str(x.id).toUpperCase().split(':')[0]));
      for (const mk of mks) { if (!PX_T[mk]) continue; for (const d of await ctx.days(mk)) for (const s of (mk === 'US' && (ctx.env.TGM_KEY||hasDolt(ctx.env)) ? ['c'] : ['o','c'])) { const a = evAt(mk, d, s); if (a > v.at && a < end && a <= now) all.add(a); } }
      if (mks.has('US')) for (const [d] of await ctx.fx()) { const a = fxAtT(d); if (a > v.at && a < end && a <= now) all.add(a); }
      // 已經完整寫過的舊時點不再算；最近 3 天和還是待補的每次都重算（行情晚到、更正）
      const mine = new Map(st.val.filter(x => x.hid === v.id).map(x => [x.at, x])), lastAt = [...mine.keys()].sort().pop() || '';
      const recent = lastAt ? new Date(Date.parse(lastAt) - 3 * 864e5).toISOString() : '';
      const changes = new Set();
      for (const mk of mks) {
        if (mk === 'US' && ctx.env.TGM_KEY) continue;
        for (const d of await ctx.revisions(mk)) for (const k of ['o','c']) changes.add(evAt(mk,d,k));
      }
      const need = [...all].filter(t => { const o = mine.get(t); return !o || o.status !== '完整' || t >= recent || changes.has(t); }).sort().slice(-(400 - out.length));
      if (!need.length) continue;
      const res = await evalTimes(ctx, hs, need, v.at, ledgerUsd, v.fx);
      const blocked = new Set();
      for (const mk of mks) if (ctx.gaps.has(mk)) {
        let j = 0; const ds = await ctx.days(mk);
        for (const t of need) {
          while (j < ds.length && evAt(mk, ds[j], mk==='US'&&hasDolt(ctx.env)?'c':'o') <= t) j++;
          if (j && ctx.gaps.get(mk).has(ds[j-1])) blocked.add(t);
        }
      }
      for (const r of res) {
        if (blocked.has(r.t)) continue;
        if (out.length >= 400) break;
        const row = [pid, r.t, v.id, r.twd === null ? '' : r.twd, r.rate || '', r.status, r.q.slice(0, 500), Date.now()], old = have.get(v.id + '|' + r.t);
        if (r.status !== '完整' && old && str(old[5]).trim() === '完整') continue;   // 不拿缺資料的結果蓋掉已經完整的
        if (r.status !== '完整' && r.t === v.at && v.status === '完整') continue;
        if (old) {
          if (str(old[5]).trim() !== r.status || Math.abs(num(old[3]) - num(row[3])) > 0.005 ||
              (str(old[3]).trim() === '') !== (row[3] === '') || num(old[4]) !== num(row[4]) || str(old[6]) !== row[6]) out.push(row);
          continue;
        }
        // 自動行情保留第一筆報價日，即使與盤點總額相同，首頁仍能判斷沿用舊價。
        if (!Object.keys(r.dates).length && r.t === v.at && r.status === v.status && Math.abs(num(v.twd) - num(row[3])) < 0.005) continue;
        out.push(row);
      }
    }
  }
  return out;
}
/** 現在有人持有的代號加進追蹤清單（第一次加入時，用最近 10 個交易日的清單補上序列）；每天的排程只更新這些代號 */
// 上市、上櫃在同一秒更新時，分開寫入。舊版共用的歷史序列在第一次更新時沿用。
async function readWatch(env,key) {
  const w=await getJ(env,key);
  if (w || key==='px:w') return w;
  const prev=await getJ(env,'px:w');
  const keep=obj=>Object.fromEntries(Object.entries(obj||{}).filter(([id])=>id.startsWith('TWO:')));
  return prev && {s:keep(prev.s),t:keep(prev.t)};
}
async function pxWatch(env,ctx,ids) {
  for (const two of [false,true]) {
    const group=ids.filter(id=>id.startsWith('TWO:')===two);
    if (group.length) await updateWatch(env,ctx,group,two?'px:w:TWO':'px:w');
  }
}
async function updateWatch(env,ctx,ids,key) {
  // 排程可能剛更新清單，不能用上一次讀取到的舊副本覆寫。
  const w = (await readWatch(env,key)) || {}; w.s = w.s || {}; w.t = w.t || {}; let dirty = false; const day = localDate('Asia/Taipei', Date.now());
  for (const id of new Set(ids)) {
    if (!SYM_RE.test(id) || (id.startsWith('US:') && !env.MASSIVE_KEY)) continue; const [mk, code] = id.split(':');
    if (w.t[id] !== day) { w.t[id] = day; dirty = true; }
    if (w.s[id]) continue;
    const ser = [], days = (await ctx.days(mk)).slice(-10);
    for (const d of days) { const f = await ctx.day(mk, d), q = f && f.q && f.q[code]; if (q) ser.push([d, q[0], q[1]]); }
    w.s[id] = ser; dirty = true;
  }
  // 120 天沒人用的代號拿掉
  const old = localDate('Asia/Taipei', Date.now() - 120 * 864e5);
  for (const id of Object.keys(w.t)) if (w.t[id] < old) { delete w.t[id]; delete w.s[id]; dirty = true; }
  if (dirty) await env.LEDGER.put(key, JSON.stringify(w));
}
/** 搜尋代號或名稱：台股用最近一天的全部清單，免費美股僅比對代號，加入後才會取價 */
async function stockSearch(env, raw) {
  const q = str(raw).trim().toUpperCase().slice(0, 20), ctx = pxCtx(env), out = [];
  if (!q) return { ok: true, items: [] };
  for (const mk of ['TW', 'TWO']) {
    const ds = await ctx.days(mk), d = ds[ds.length - 1], f = d && await ctx.day(mk, d); if (!f) continue;
    for (const [code, x] of Object.entries(f.q || {})) {
      const nm = str(x[2]), sc = code === q ? 0 : code.startsWith(q) ? 1 : nm.toUpperCase().includes(q) ? 2 : -1;
      if (sc >= 0) out.push({ sc, id: mk + ':' + code, mk, code, name: nm, cur: 'TWD', p: x[1] || x[0] || null, d });
    }
  }
  let us = '';
  // 只有含英文字母的才查美股；台股代號（純數字）不送出去
  if (!hasDolt(env) && env.MASSIVE_KEY && /[A-Z]/.test(q) && !/^\d{4,6}[A-Z]?$/.test(q) && /^[A-Z0-9 .\-&]{1,20}$/.test(q)) {
    try {
      const r = await marketFetch((env.MASSIVE_BASE || 'https://api.massive.com') + '/v3/reference/tickers?market=stocks&active=true&limit=10&search=' + encodeURIComponent(q) + '&apiKey=' + env.MASSIVE_KEY);
      if (r.ok) { const j = await r.json(), ds = await ctx.days('US'), d = ds[ds.length - 1], f = d && await ctx.day('US', d);
        for (const x of j.results || []) { const tk = str(x.ticker).toUpperCase(); if (!SYM_RE.test('US:' + tk)) continue; const p = f && f.q && f.q[tk];
          out.push({ sc: tk === q ? 0 : tk.startsWith(q) ? 1 : 2, id: 'US:' + tk, mk: 'US', code: tk, name: str(x.name).slice(0, 60), cur: 'USD', p: p ? (p[1] || p[0]) : null, d: p ? d : '' }); } }
      else us = r.status === 429 ? '美股搜尋太頻繁，請稍後再試' : '美股搜尋暫時不能用';
    } catch (e) { us = '美股搜尋暫時不能用'; }
  } else if (hasDolt(env)) {
    const code=doltAlias(q);
    if (/^[A-Z]/.test(code)&&doltSymbol(code)) {
      const price=await priceAt(ctx,'US:'+code,new Date().toISOString());
      out.push({sc:0,id:'US:'+code,mk:'US',code,name:'',cur:'USD',p:price?.p||null,d:price?.d||''});
    }
  } else if (env.TGM_KEY) {
    if (TGM_ID.test('US:' + q)) out.push({ sc: 0, id: 'US:' + q, mk:'US', code:q, name:'', cur:'USD', p:null, d:'' });
  } else if (!env.MASSIVE_KEY) us = 'off';
  out.sort((a, b) => a.sc - b.sc || a.code.length - b.code.length || (a.code < b.code ? -1 : 1));
  return { ok: true, items: out.slice(0, 20).map(({ sc, ...x }) => x), us, twReady: !!(await ctx.days('TW')).length };
}
/** 給 App 顯示：幾檔股票現在的價格、匯率和資料日期 */
async function stockQuotes(env, ids, at) {
  const ctx = pxCtx(env), now = /^\d{4}-\d{2}-\d{2}T/.test(str(at)) && str(at) < new Date().toISOString() ? str(at) : new Date().toISOString(), out = {};
  const symbols = (Array.isArray(ids) ? ids : []).slice(0, 300);
  await warmUs(ctx, symbols);
  for (const id of symbols) { const k = str(id).toUpperCase(); if (SYM_RE.test(k)) out[k] = await priceAt(ctx, k, now); }
  return { ok: true, quotes: out, fx: await fxAt(ctx, now), meta: await quoteMeta(env, ctx) };
}
async function quoteMeta(env, ctx) {
  ctx = ctx || pxCtx(env); const last = async mk => (await ctx.days(mk)).at(-1) || '', fx = await ctx.fx();
  const g = {};
  for (const mk of ['TW','TWO','US','FX']) {
    if (mk === 'US' && !env.MASSIVE_KEY) continue;
    const d = mk === 'FX' ? fx.at(-1)?.[0] : await last(mk);
    if (d) g[mk] = await getJ(env, 'px:meta:' + mk + ':' + d);
  }
  if (env.TGM_KEY) {
    const pause = await (ctx.usBlock || getJ(env, 'us:pause:' + env.usScope));
    if (pause && pause.until > Date.now()) {
      ctx.usNotice = pause.notice; ctx.usAuthExpired = !!pause.auth;
    }
  }
  const daily=hasDolt(env)?(await ctx.doltIndex()).at(-1):null;
  const now = Date.now(), expected = Object.fromEntries(Object.keys(PX_PUBLISH).map(mk => [mk,expectedQuote(mk, now)]));
  return { expected, tw: await last('TW'), two: await last('TWO'), us: hasDolt(env) ? (daily?.d||'') : (env.TGM_KEY || env.MASSIVE_KEY) ? await last('US') : '', fx: fx.length ? fx[fx.length - 1][0] : '', fxRate: fx.length ? fx[fx.length - 1][1] : 0,
    twGot: (g.TW || {}).got || '', twoGot: (g.TWO || {}).got || '', usGot: hasDolt(env) ? (daily?.got||'') : ctx.usGot ? new Date(ctx.usGot).toISOString() : env.MASSIVE_KEY ? (g.US || {}).got || '' : '', fxGot: (g.FX || {}).got || '', usOn: hasDolt(env)||!!(env.TGM_KEY || env.MASSIVE_KEY),
    usSource: hasDolt(env) ? 'DoltHub' : env.TGM_KEY ? 'TGMCharts' : env.MASSIVE_KEY ? 'Massive' : '',
    usAuthExpired: !!ctx.usAuthExpired, usCanLink: !hasDolt(env)&&!!env.usCanLink, usNotice: ctx.usNotice || '', after: '盤後更新' };
}
/** 記下每個來源最後一次「取得」的時間（和市場日期分開） */
async function pxMeta(env, mk, d, done) {
  // 不同市場在同一輪更新也不會爭寫同一個 KV key。
  await putJ(env, 'px:meta:' + mk + ':' + d, { d, got:new Date().toISOString(), ...(done ? {done:d} : {}) }, 800 * 86400);
}
/* ---- 排程抓行情（每 15 分鐘檢查一次，到了該抓的時間、還沒有那天的資料才抓） ---- */
function rocDate(v) {
  const s = str(v).trim().replace(/[^\d/]/g, '');
  let m = s.match(/^(\d{2,3})\/?(\d{2})\/?(\d{2})$/); if (m && s.length <= 9 && !/^\d{8}$/.test(s)) return (Number(m[1]) + 1911) + '-' + m[2] + '-' + m[3];
  m = s.match(/^(\d{4})\/?(\d{2})\/?(\d{2})$/); return m ? m[1] + '-' + m[2] + '-' + m[3] : '';
}
async function pxStore(env, mk, d, q, src) {
  const fileKey = 'px:d:' + mk + ':' + d;
  const before = await getJ(env, fileKey);
  if (!before || JSON.stringify(before.q) !== JSON.stringify(q)) {
    if (before) await markRevision(env, mk, d);
    await putJ(env, fileKey, { d, src, got: new Date().toISOString(), q });
  }
  // 追蹤中的代號：把這一天的開盤、收盤加進（或更正）它們的序列
  const key=mk==='TWO'?'px:w:TWO':'px:w';
  const w = await readWatch(env,key);   // 讀不到會丟出錯誤，不會寫回空的
  if (w && w.s) { let dirty = false;
    for (const [id, ser] of Object.entries(w.s)) { const [m2, code] = id.split(':'); if (m2 !== mk || !q[code]) continue;
      const row = [d, q[code][0], q[code][1]], i = ser.findIndex(x => x[0] === d);
      if (i >= 0) { if (ser[i][1] !== row[1] || ser[i][2] !== row[2]) { ser[i] = row; dirty = true; } } else { ser.push(row); ser.sort((a, b) => a[0] < b[0] ? -1 : 1); if (ser.length > PX_W) ser.splice(0, ser.length - PX_W); dirty = true; } }
    if (dirty) await env.LEDGER.put(key, JSON.stringify(w)); }
  const days = (await getJ(env, 'px:days:' + mk)) || [];
  if (!days.includes(d)) { days.push(d); days.sort(); const drop = days.splice(0, Math.max(0, days.length - PX_KEEP));
    await env.LEDGER.put('px:days:' + mk, JSON.stringify(days)); for (const x of drop) await env.LEDGER.delete('px:d:' + mk + ':' + x); }
  await pxMeta(env, mk, d, true);   // 每一步都成功才標「這一天完成」
}
async function markRevision(env, mk, day) {
  const key = 'px:rev:' + mk, days = (await getJ(env, key)) || [];
  await putJ(env, key, [...new Set([...days, day])].slice(-24), 60 * 86400);
}
async function seedOfficial(env, body, ctx = null) {
  const ids = Array.isArray(body.ids) ? body.ids.slice(0,300).map(String) : [];
  const tw = body.action === 'stockSearch' ? !/^[A-Za-z][A-Za-z.-]*$/.test(str(body.q).trim()) : false;
  const sources = ['TW','TWO'].filter(m => tw || ids.some(x => x.startsWith(m + ':')));
  if (ids.some(x => x.startsWith('US:'))) sources.push('FX');
  for (const mk of sources) {
    try {
      const latest = (await getJ(env, mk === 'FX' ? 'fx:hist' : 'px:days:' + mk))?.at(-1);
      const expected = expectedQuote(mk, Date.now());
      const key = 'px:seed:' + mk + ':' + expected;
      // 不只空庫。排程中斷、休假後尚未補到最近交易日時，使用者查詢也可補抓。
      if ((mk === 'FX' ? latest?.[0] : latest) >= expected || await env.LEDGER.get(key)) continue;
      await putJ(env, key, true, 300);
      const background = !!latest && !!ctx?.waitUntil;
      const job = mk === 'FX' ? fetchFx(env) : fetchTw(env,mk,Date.now(),background);
      if (latest && ctx?.waitUntil) ctx.waitUntil(job.catch(()=>{}));
      else {
        const first=await job;
        // 首次開啟時沒有任何上櫃行情。先回傳其他搜尋結果，再用背景時限補一次。
        // 限制在網路失敗，不重送明確的 HTTP 限流、拒絕或無效資料。
        if (mk==='TWO' && ctx?.waitUntil && !first.ok && 'primaryIssue' in first && 'err' in first &&
            [first.primaryIssue,first.err].every(x=>x==='timeout'||x==='unavailable')) {
          ctx.waitUntil(fetchTw(env,mk,Date.now(),true).then(recordMarket).catch(()=>{}));
        }
      }
    } catch (_) { /* 查詢可用手動價或已存行情，排程會再試 */ }
  }
}
// 只重試公開的 GET。憑證交換和計費 API 不重送，逾時也不會清空先前的行情。
async function officialData(url, limits=[5000,4000]) {
  for (const timeout of limits) {
    try {
      const r = await marketFetch(url, { headers:{Accept:'application/json'} }, timeout);
      if (!r.ok) return {err:'HTTP '+r.status};
      return {data:await r.json()};
    } catch (e) {
      if (timeout === limits.at(-1) || !['TimeoutError','AbortError','TypeError'].includes(e.name)) throw e;
    }
  }
}
// 政府資料開放平台 11549、11371。備援是另一條每日整批發佈管道，請求不含持股或帳本資訊。
const TW_FEEDS = {
  TW: ['TWSE', 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL',
    'https://www.twse.com.tw/exchangeReport/STOCK_DAY_ALL?response=open_data',
    '日期,證券代號,證券名稱,成交股數,成交金額,開盤價,最高價,最低價,收盤價,漲跌價差,成交筆數'],
  TWO: ['TPEx', 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes',
    'https://www.tpex.org.tw/web/stock/aftertrading/otc_quotes_no1430/stk_wn1430_result.php?l=zh-tw&se=EW&o=data',
    '資料日期,代號,名稱,收盤,漲跌,開盤,最高,最低,成交股數,成交金額,成交筆數,最後買價,最後賣價,發行股數,次日漲停價,次日跌停價']
};
function twCSVLine(line) {
  const row = [], re = /(?:^|,)("(?:""|[^"])*"|[^",]*)/gy;
  let i=0;
  while (i < line.length) {
    const m=re.exec(line);
    if (!m || re.lastIndex<=i) throw Error('format');
    const x=m[1]; row.push(x.startsWith('"') ? x.slice(1,-1).replace(/""/g,'"') : x);
    i=re.lastIndex;
  }
  return row;
}
function twCSV(mk, text) {
  const [head,...lines] = text.trim().split(/\r?\n/), header=TW_FEEDS[mk][3];
  if (twCSVLine(head).join(',')!==header) throw Error('format');
  const size=header.split(',').length;
  return lines.map(line=>{
    const r=twCSVLine(line);
    if (r.length!==size) throw Error('format');
    return {Date:r[0],Code:r[1],Name:r[2],Open:r[5],Close:r[mk==='TW'?8:3]};
  });
}
function twSnapshot(mk, arr, now) {
  if (!Array.isArray(arr) || arr.length<500) throw Error('partial');
  const ks = Object.keys(arr[0]), pick = (...res) => { for (const re of res) { const k = ks.find(k => re.test(k)); if (k) return k; } return ''; };
  const kD = pick(/^date$/i, /日期/), kC = pick(/^code$/i, /SecuritiesCompanyCode/i, /代號/), kN = pick(/^name$/i, /CompanyName/i, /名稱/),
    kO = pick(/^OpeningPrice$/i, /^open/i, /開盤/), kCl = pick(/^ClosingPrice$/i, /^close$/i, /^clos/i, /收盤/);
  if (!kD || !kC || !kO || !kCl) throw Error('format');
  const date=arr[0][kD], d=rocDate(date), ms=Date.parse(d+'T00:00:00Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10)!==d ||
      d>localDate(PX_TZ[mk],now) || [0,6].includes(new Date(ms).getUTCDay())) throw Error('date');
  const q={}; let traded=0, count=0;
  for (const x of arr) {
    if (x[kD]!==date) throw Error('date');
    const code=str(x[kC]).trim().toUpperCase();
    if (!/^[0-9A-Z]{4,6}$/.test(code)) continue;
    if (q[code]) throw Error('duplicate');
    const o=pnum(x[kO]), c=pnum(x[kCl]);
    if (o && c) traded++;
    q[code]=[o,c,str(x[kN]).trim().slice(0,30)]; count++;
  }
  // 全市場正常都有數百檔以上成交。無成交的代號保留給搜尋，估值不採用零價。
  if (traded<500 || traded<count*.7) throw Error('partial');
  return {d,q,count,traded};
}
/** @returns {Promise<{src:string,err?:string,d?:string,q?:Object,count?:number,traded?:number}>} */
async function readTW(env, mk, csv, now=Date.now(), background=false) {
  const [name,api,url]=TW_FEEDS[mk], src=name+(csv?'-CSV':'');
  const slow=background && mk==='TWO';
  try {
    let arr;
    if (csv) {
      const res=await marketFetch(url,{headers:{Accept:'text/csv, application/csv, */*'}},slow?6500:4500);
      if (!res.ok) return {src,err:'HTTP '+res.status};
      arr=twCSV(mk,await res.text());
    } else {
      const custom=mk==='TW'?env.TWSE_URL:env.TPEX_URL;
      const result=await officialData(custom||api,slow?[8000,5000]:[1800,1300]);
      if (result.err) return {src,err:result.err};
      arr=result.data;
    }
    return {src,...twSnapshot(mk,arr,now)};
  } catch(e) {
    const err=['TimeoutError','AbortError'].includes(e.name)?'timeout':
      ['format','partial','date','duplicate'].includes(e.message)?e.message:'unavailable';
    return {src,err};
  }
}
// 僅讀取本專案從櫃買中心 OpenAPI 及政府開放資料 CSV 交叉核對的整批快取。
// 固定位置，不支援前端傳入網址，也不將持股或識別資料送到 GitHub。
const TPEX_COPY = 'https://raw.githubusercontent.com/tingchu0610/money/market-tpex/tpex.json';
async function readTpexCopy(expected, minimum, background) {
  const r=await marketFetch(TPEX_COPY,{headers:{Accept:'application/json'}},background?4500:1800);
  if (!r.ok || Number(r.headers.get('content-length'))>512000) throw Error('copy_unavailable');
  const raw=await r.text();
  if (raw.length>512000) throw Error('copy_size');
  const data=JSON.parse(raw), q=data?.quotes, count=data?.count;
  if (data?.v!==1 || data.market!=='TWO' || data.source!=='TPEx' || data.day!==expected ||
      data.dataset!=='https://data.gov.tw/dataset/11371' || data.license!=='https://data.gov.tw/license' ||
      !q || typeof q!=='object' || Array.isArray(q) || count!==Object.keys(q).length ||
      count<Math.max(800,minimum) || count>5000) throw Error('copy_invalid');
  let traded=0;
  for (const [id,row] of Object.entries(q)) {
    if (!/^\d{4}[0-9A-Z]{0,2}$/.test(id) || !Array.isArray(row) || row.length!==3) throw Error('copy_symbol');
    const [o,c,n]=row;
    if (!(o===0 && c===0) && !(Number.isFinite(o) && Number.isFinite(c) && o>0 && c>0 && o<1e6 && c<1e6))
      throw Error('copy_price');
    if (typeof n!=='string' || !n.trim() || n.length>30 || /[<>\x00-\x1f]/.test(n)) throw Error('copy_name');
    if (c) traded++;
  }
  if (traded<count*.7) throw Error('copy_partial');
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(q)));
  if (Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')!==data.digest) throw Error('copy_digest');
  return {d:expected,q,count,traded,src:'TPEx-cache'};
}
async function fetchTw(env, mk, now=Date.now(), background=false) {
  const expected=expectedQuote(mk,now), days=(await getJ(env,'px:days:'+mk))||[], latest=days.at(-1);
  const prior=latest && await getJ(env,'px:d:'+mk+':'+latest);
  const minimum=prior?.q ? Object.keys(prior.q).length*.9 : 0;
  let best, primaryIssue='', issue='';
  for (const csv of [false,true]) {
    const r=await readTW(env,mk,csv,now,background);
    issue=r.err || (r.count<minimum?'partial':latest && r.d<latest?'older':r.d<expected?'stale':'');
    if (!csv) primaryIssue=issue;
    if (issue && issue!=='stale') continue;
    if (!best || r.d>best.d) best=r;
    if (!issue) break;
  }
  const info={mk,expected,primaryIssue,fallback:!!primaryIssue};
  // 僅在兩條直連均缺預期日行情時補缺。已完成的官方行情不會被快取回寫。
  if (mk==='TWO' && (!best || best.d<expected) && (!latest || latest<expected) &&
      ![primaryIssue,issue].some(reason=>/^HTTP (401|403|429)$/.test(reason))) {
    try {
      const copy=await readTpexCopy(expected,minimum,background);
      if (!(await getJ(env,'px:d:TWO:'+expected))?.q) best=copy;
    } catch (_) { /* 發佈尚未完成時保留原價及日期，下次再試。 */ }
  }
  if (!best) return {...info,ok:false,err:issue,fresh:false};
  const {d,q,src,count,traded}=best, fresh=d>=expected;
  const status={...info,src,d,count,traded,ok:fresh,fresh};
  // 尚未發布今日收盤時可初始化空庫，但不得把前一日誤報為今天或覆寫較新的資料。
  if (!fresh && latest===d) return {...status,n:0,same:true};
  const old=latest===d?prior:await getJ(env,'px:d:'+mk+':'+d);
  if (old?.q && Object.keys(old.q).length===count && Object.keys(q).every(k=>{
    const a=old.q[k],b=q[k]; return a && a[0]===b[0] && a[1]===b[1] && a[2]===b[2];
  })) {
    const meta=await getJ(env,'px:meta:'+mk+':'+d);
    if (meta?.done===d && days.includes(d)) return {...status,n:0,same:true};
    await pxStore(env,mk,d,old.q,old.src||src);
    return {...status,n:0,repaired:true};
  }
  await pxStore(env,mk,d,q,src);
  return {...status,n:count,fixed:!!old};
}
async function fetchFx(env) {
  const { data, err } = await officialData(env.CBC_FX_URL || 'https://cpx.cbc.gov.tw/api/OpenData/FTDOpenData_Day');
  if (err) return { mk:'FX', ok:false, err };
  const j = Array.isArray(data) ? data : Object.values(data || {}).find(Array.isArray) || [];
  const today = localDate(PX_TZ.FX, Date.now());
  const recs = j.map(x => /** @type {[string, number]} */ ([rocDate(x['日期'] || x.Date || x.date), pnum(x.NTD_USD || x['NTD/USD'])])).filter(x => x[0] && x[0] <= today && x[1] > 5 && x[1] < 100 &&
    Number.isFinite(Date.parse(x[0])) && new Date(x[0]).toISOString().slice(0,10) === x[0]);
  if (!recs.length) return { mk: 'FX', ok: false, err: '沒有匯率' };
  const prev = new Map((await getJ(env, 'fx:hist')) || []), h = new Map(prev);
  for (const [d, v] of recs) h.set(d, v);
  // 央行回傳全歷史。只比對保留的 800 筆，不能把每次丟掉的早期紀錄當成新行情。
  const all = [...h.entries()].sort((a,b) => a[0].localeCompare(b[0])).slice(-800);
  const d = all.at(-1)[0], added = all.filter(([day,v]) => prev.get(day)!==v).length;
  if (added) await env.LEDGER.put('fx:hist', JSON.stringify(all));
  if (added || !await getJ(env,'px:meta:FX:'+d)) await pxMeta(env,'FX',d);
  const expected=expectedQuote('FX', Date.now());
  return { mk:'FX', ok:true, d, expected, fresh:d>=expected, n:added, same:!added };
}
async function fetchUs(env, d) {
  const r = await marketFetch((env.MASSIVE_BASE || 'https://api.massive.com') + '/v2/aggs/grouped/locale/us/market/stocks/' + d + '?adjusted=false&apiKey=' + env.MASSIVE_KEY);
  if (!r.ok) return { mk: 'US', ok: false, err: 'HTTP ' + r.status, d };
  const j = await r.json(), q = {};
  for (const x of j.results || []) { const tk = str(x.T).toUpperCase(); if (SYM_RE.test('US:' + tk)) q[tk] = [pnum(x.o), pnum(x.c)]; }
  if (!Object.keys(q).length) return { mk: 'US', ok: true, d, n: 0, none: true };
  await pxStore(env, 'US', d, q, 'Massive'); return { mk: 'US', ok: true, d, n: Object.keys(q).length };
}
// 只留市場、日期、資料來源與結果，不記錄帳本、持股、金鑰或使用者資料。
function recordMarket(row) {
  const {mk,ok,src,d,expected,fresh,primaryIssue}=row;
  console.log('market',JSON.stringify({mk,ok,src,d,expected,fresh,primaryIssue}));
}
async function runQuotes(env, nowMs) {
  nowMs = nowMs || Date.now(); const log = [], T = 'Asia/Taipei', N = 'America/New_York';
  const safe = async f => { try { return await f(); } catch (_) { return { ok: false, err: '行情更新失敗，稍後重試' }; } };
  if (isWeekday(T, nowMs) && localHM(T, nowMs) >= '14:00') {
    const d = localDate(T, nowMs), hm = localHM(T,nowMs);
    // 各來源獨立處理，某一市場索引讀取失敗仍可補其他市場。
    for (const mk of ['TW', 'TWO']) {
      const r = await safe(async () => {
        if ((await getJ(env,'px:meta:' + mk + ':' + d))?.done === d) {
          if (hm < '18:00' && hm.endsWith(':00')) return fetchTw(env,mk,nowMs,true);
          return;
        }
        const have = await getJ(env,'px:d:' + mk + ':' + d);
        if (!have?.q) return fetchTw(env,mk,nowMs,true);
        await pxStore(env, mk, d, have.q, have.src || mk);
        return { ok:true, d, repaired:true };
      });
      if (r) log.push({ ...r, mk });
    }
    if (hm >= '16:30') {
      const r = await safe(async () => {
        const h = await getJ(env,'fx:hist');
        if (hm < '18:00' || !h?.length || h.at(-1)[0] < d || !await getJ(env,'px:meta:FX:'+d)) return fetchFx(env);
      });
      if (r) log.push({ ...r, mk:'FX' });
    }
  }
  if(hasDolt(env)){
    const daily=await safe(()=>doltDaily(env,nowMs));
    if(daily)log.push({...daily,mk:'US',src:'DoltHub'});
  }else if (tgmOwner(env) && isWeekday(N, nowMs) && localHM(N, nowMs) >= '17:15') {
    const r = await safe(() => scheduledUs(env, nowMs));
    if (r && (r.n || !r.ok)) log.push({ ...r, mk:'US' });
  }
  if (!hasDolt(env) && env.MASSIVE_KEY) {
    // 美股：收盤後抓當天；免費方案當天的資料可能晚一點才有，所以也補最近兩個交易日
    const cands = []; for (let k = 0; k < 4 && cands.length < 3; k++) { const ms = nowMs - k * 864e5; if (isWeekday(N, ms) && (k > 0 || localHM(N, ms) >= '20:15')) cands.push(localDate(N, ms)); }   // 免費方案的當天資料美東 20:15 後才有
    let calls = 0;
    for (const d of cands) {
      if (calls >= 2 || await env.LEDGER.get('px:none:US:' + d)) continue;
      const have = await getJ(env, 'px:d:US:' + d);
      if (have?.q) {
        const days = await getJ(env, 'px:days:US') || [];
        const meta = await getJ(env,'px:meta:US:' + d);
        if (!days.includes(d) || meta?.done !== d) {
          const repair = await safe(async () => { await pxStore(env,'US',d,have.q,have.src || 'Massive'); return { ok:true, mk:'US', d, repaired:true }; });
          log.push(repair);
        }
        continue;
      }
      const r = await safe(() => fetchUs(env, d)); calls++; r.mk = 'US'; log.push(r);
      if (r.none) {
        // 晚到的報價不能因為前一晚的空回覆被永久當作休市。
        await env.LEDGER.put('px:none:US:' + d, '1', { expirationTtl: d === localDate(N, nowMs) ? 3600 : 6 * 3600 });
      }
    }
  }
  if (log.length) { const l = ((await getJ(env, 'px:log')) || []).concat(log.map(x => ({ at: new Date(nowMs).toISOString(), ...x }))).slice(-40); await env.LEDGER.put('px:log', JSON.stringify(l)); }
  return log;
}

/* ---------- 寫入 ---------- */
function upsertRow(m, t, key, row, match) {
  const i = m[t].findIndex(match || (r => str(r[0]).trim() === key));
  if (i >= 0) m[t][i] = row; else m[t].push(row);
  m.dirty.add(t);
}
function removeRow(m, t, match) { const n = m[t].length; m[t] = m[t].filter(r => !match(r)); if (m[t].length !== n) m.dirty.add(t); }
function txRow(t) {
  const kind = KIND_FROM[t.kind] || 'out';
  return [str(t.id), KIND_TO[kind], dateStr(t.date), num(t.amt), str(t.cat), str(t.acc), kind === 'xfer' ? str(t.to) : '', kind === 'xfer' ? num(t.fee) : '',
    str(t.note), num(t.ts) || Date.now(), CUR_RE.test(str(t.cur)) ? str(t.cur) : 'TWD', num(t.rate) > 0 ? num(t.rate) : 1,
    kind === 'xfer' && num(t.toAmt) ? num(t.toAmt) : '', t.review ? 'TRUE' : '', kind === 'out' && num(t.split) > 0 ? Math.min(100, num(t.split)) : ''];
}
function account(m, a) {
  const name = str(a.name).trim(); if (!name) return;
  let r = m[ACC].find(x => str(x[0]).trim() === name);
  if (!r) { r = [name, '', '', '', '', '', '', '', '', '', '', '', '', '']; m[ACC].push(r); }
  const has = k => a[k] !== undefined && a[k] !== null;
  if (a.group) r[2] = str(a.group);
  if (has('budget')) r[1] = Math.max(0, Math.round(num(a.budget))) || '';
  if (has('color')) r[3] = COLOR_RE.test(str(a.color)) ? str(a.color) : '';
  if (has('img')) r[4] = IMG_RE.test(str(a.img)) && str(a.img).length < 45000 ? str(a.img) : '';
  if (has('currency')) r[5] = CUR_RE.test(str(a.currency)) ? str(a.currency) : 'TWD';
  if (has('opening')) r[6] = Math.round(num(a.opening) * 100) / 100;
  if (has('stmtDay')) r[7] = day(a.stmtDay) || '';
  if (has('dueDay')) r[8] = day(a.dueDay) || '';
  if (has('payFrom')) r[9] = str(a.payFrom).trim();
  if (has('keys')) r[10] = str(a.keys).trim();
  if (has('rate')) r[11] = Math.max(0, num(a.rate)) || '';
  if (has('loanPay')) r[12] = Math.max(0, Math.round(num(a.loanPay) * 100) / 100) || '';
  if (has('loanDone')) r[13] = ym(a.loanDone);
  m.dirty.add(ACC);
}
function category(m, o) {
  const name = str(o.name).trim(); if (!name) return;
  const k = o.kind === 'in' ? '收入' : '支出';
  let r = m[CAT].find(x => str(x[0]).trim() === name && str(x[1]).trim() === k);
  if (!r) { r = [name, k, 'tag', '', '']; m[CAT].push(r); }
  if (o.icon !== undefined && o.icon !== null) r[2] = ICON_RE.test(str(o.icon)) ? str(o.icon) : 'tag';
  if (o.budget !== undefined && o.budget !== null) r[3] = Math.max(0, Math.round(num(o.budget))) || '';
  if (o.color !== undefined) { const c = colorIdx(o.color); r[4] = c === null ? '' : c; }
  m.dirty.add(CAT);
}
function reorder(m, t, order, keyOf) {
  if (!Array.isArray(order)) return;
  const pos = new Map(order.map((k, i) => [str(k), i]));
  m[t] = m[t].map((r, i) => ({ r, p: pos.has(keyOf(r)) ? pos.get(keyOf(r)) : 1e6 + i })).sort((a, b) => a.p - b.p).map(x => x.r);
  m.dirty.add(t);
}
// 以本輪重讀的帳戶與幣別確認待傳紀錄。舊版沒有轉入幣別時，只接受明確的同幣轉帳。
function txAccountsMatch(m, tx) {
  (m.watch = m.watch || new Set()).add(ACC);
  const cur = name => {
    const matches = m[ACC].filter(r => str(r[0]).trim() === name);
    return name && matches.length === 1 ? str(matches[0][5]).trim() || 'TWD' : '';
  };
  const xfer = KIND_FROM[tx.kind] === 'xfer';
  if (!tx.acc) return !xfer && tx.review === true;
  const from = cur(tx.acc);
  if (!from || from !== (tx.cur || 'TWD')) return false;
  if (!xfer) return true;
  const to = cur(tx.to);
  if (!to || tx.acc === tx.to) return false;
  return tx.toCur ? tx.toCur === to : from === to && !num(tx.toAmt);
}
/** 套用一個操作，並記下來（寫完要讀回來確認） */
function doOp(m, op) {
  if (op.op === 'upsert' && op.tx && !txAccountsMatch(m, op.tx)) {
    const message = '帳戶或幣別已變更，請重新確認這筆紀錄的帳戶和金額。';
    if (!op.oid) throw new AppError('tx_account_changed', 409, message);
    (m.rejected = m.rejected || []).push({ oid: str(op.oid), code: 'tx_account_changed', message });
    return;
  }
  (m.applied = m.applied || []).push(op);
  applyOp(m, op);
}
/** 這批操作寫完後，表上應該是什麼樣子：id → 金額（或「已刪除」） */
/** 股票：寫完重讀。同一個基準被兩台同時用了，只有先寫進去的那份有效；這次的被排在後面就告訴 App 是衝突（它保留草稿） */
async function stockVerify(token, m) {
  const tabs = GUARDED, got = await readTabs(token, m.id, tabs);
  // Never replace the device's good snapshot with a partially edited readback.
  try { await verifyLedger({ ...m, ...got }, m.revision); }
  catch (e) {
    if (e.code !== 'ledger_guard') throw e;
    const newer = await ledgerRevision(token, m.id);
    if (newer.value === m.revision.value || !newer.value.startsWith('g1.')) throw e;
    await verifyLedger({ ...m, ...got }, newer);
    m.revision = newer;
  }
  for (const t of tabs) { m[t] = got[t]; m[t + '#'] = got[t].length; m.sig[t] = sigOf(got[t]); }
  const st = listStock(m), okIds = new Set(st.v.map(v => v.id));
  for (const op of m.applied || []) if (op.op === 'stockSave' && op._ok && op._new && op.v && !okIds.has(str(op.v.id))) {
    op._ok = false; (m.rejected = m.rejected || []).push({ oid: str(op.oid), code: 'stock_conflict', message: '股票與 ETF 在另一台裝置改過了，請重新打開確認' });
  }
  // 一般帳戶與股票異動已在同一版一起成功或一起重試，絕不以一個空持股版本補償。
  // 若使用者在 App 以外手動改了表，需要告知，不再自行改動原表。
  const accs = listAccounts(m);
  if (st.adj.some(x => !accs.some(a => a.name === x.acc && a.currency === x.cur)))
    m.warn = '股票交割和帳戶名稱或幣別不符，請先核對試算表';
}
function expectOf(ops) {
  const e = { [TX]: new Map(), [SPLIT]: new Map(), [STK]: new Map() };
  for (const op of ops || []) {
    if (op.op === 'upsert' && op.tx && op.tx.id) e[TX].set(str(op.tx.id), num(op.tx.amt));
    else if (op.op === 'delete') e[TX].set(str(op.id), null);
    else if (op.op === 'split' && op.s && op.s.id && str(op.s.tag).trim()) e[SPLIT].set(str(op.s.id), num(op.s.amt));
    else if (op.op === 'splitDelete') e[SPLIT].set(str(op.id), null);
    else if (op.op === 'stockSave' && op._ok && op.v && op.v.id) e[STK].set(str(op.v.id), num(op._twd));
  }
  return e;
}
function landed(rows, e) {
  for (const t of [TX, SPLIT, STK]) for (const [id, amt] of e[t]) {
    const r = (rows[t] || []).find(r => str(r[0]).trim() === id);
    if (amt === null ? r : (!r || Math.abs(num(r[t === TX ? 3 : t === STK ? 8 : 4]) - amt) > 0.005)) return false;
  }
  return true;
}
/** 讀 → 套用 → 寫 → 讀回來確認自己的每一筆都在。另一台裝置剛好同時寫、把這次的蓋掉了，就重新套用再寫；確認了才回「成功」 */
async function commit(token, id, apply, only) {
  for (let k = 0; k < 4; k++) {
    const { m, res } = await withSheet(token, id, apply, only, true);
    if (!pendingWrites(m)) return { m, res };
    if (m.revision) { if (!(await saveRevision(token, m))) continue; }
    else await save(token, m);
    if (m.appended) await stockVerify(token, m);
    const e = expectOf(m.applied), tabs = [TX, SPLIT].filter(t => e[t].size);
    // 同批有收支和股票時，stockVerify 已讀回股票頁。只檢查收支結果會誤判股票未寫入。
    if (!tabs.length || landed({ [STK]: m[STK], ...await readTabs(token, id, tabs) }, e)) return { m, res };
  }
  throw new AppError('busy', 409, '另一台裝置正在同步，等一下會自動再送');
}

// v72 的改名佇列結尾為 accountOrder + accountDelete。v76–77 還會在前面插入 stockAdjRename。
// 將整組舊快照轉成一次改名，避免離線期間新增的交易、交割與帳戶設定被蓋掉。
function lastMatchingIndex(rows, match) { for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i])) return i; return -1; }
function groupedRenames(ops) {
  const out = [];
  for (let i = 0; i < ops.length; i++) {
    const marked = ops[i].op === 'stockAdjRename';
    const order = ops[i + (marked ? 1 : 0)], end = ops[i + (marked ? 2 : 1)];
    const tail = order?.op === 'accountOrder' && Array.isArray(order.names) && end?.op === 'accountDelete';
    if (!marked && (!tail || order.names.includes(end.name))) { out.push(ops[i]); continue; }
    const from = marked ? ops[i].from : end.name;
    const start = lastMatchingIndex(out, x => x.op === 'account' && x.name && x.group && x.currency &&
      (marked ? x.name === ops[i].to : x.opening !== undefined && order.names.includes(x.name)));
    // 單純排序後刪除與改名無關。
    if (!marked && start < 0) { out.push(ops[i]); continue; }
    const to = out[start]?.name;
    const moves = x => x.op === 'budget' && x.acc === to ||
      x.op === 'upsert' && x.tx && (x.tx.acc === to || x.tx.to === to) ||
      x.op === 'rule' && x.rule && (x.rule.acc === to || x.rule.to === to) ||
      x.op === 'account' && x.payFrom === to;
    if (!tail || start < 0 || end.name !== from || from === to || !order.names.includes(to) ||
        !out.slice(start + 1).every(moves))
      throw new AppError('account_conflict', 409, '舊版帳戶改名資料不完整，請先核對原帳戶');
    const { opening, currency } = out[start];
    out.splice(start, out.length - start, { op: 'accountRename', from, to, currency, opening, oid: end.oid, legacy: true });
    i += marked ? 2 : 1;
  }
  return out;
}
function renameAccount(m, op) {
  const from = str(op.from).trim(), to = str(op.to).trim();
  const rows = m[ACC].filter(r => str(r[0]).trim() === from);
  const row = rows[0];
  const exists = m[ACC].some(r => str(r[0]).trim() === to) || m[TX].some(r => r[5] === to || r[6] === to);
  if (!from || !to || to.length > 30 || rows.length !== 1 || exists ||
      str(row[5] || 'TWD') !== str(op.currency || 'TWD') ||
      (op.opening !== undefined && Math.abs(num(row[6]) - num(op.opening)) > 0.005)) {
    if (op.legacy) throw new AppError('account_conflict', 409, '舊版的改名與現有帳戶衝突，請核對帳戶後重試');
    m.blockAfter = str(op.oid);
    (m.rejected = m.rejected || []).push({ oid: m.blockAfter, code: 'account_conflict',
      message: exists ? '「' + to + '」已存在或有舊紀錄，沒有覆蓋原帳戶' : '「' + from + '」已變更，請重新確認帳戶名稱' });
    return;
  }
  m.watch = new Set([ACC, TX, RULE, SADJ, ...(m.watch || [])]);
  row[0] = to; m.dirty.add(ACC);
  for (const r of m[ACC]) if (str(r[9]).trim() === from) r[9] = to;
  for (const [tab, cols] of Object.entries({[TX]: [5,6], [RULE]: [4,5], [SADJ]: [4]}))
    m[tab].forEach((r, i) => {
      let touched = false;
      for (const c of cols) if (str(r[c]).trim() === from) { r[c] = to; touched = true; }
      if (touched) setRow(m, tab, i);
    });
}
function applyOp(m, op) {
  switch (op && op.op) {
    case 'upsert': if (op.tx && op.tx.id) upsertRow(m, TX, str(op.tx.id), txRow(op.tx)); break;
    case 'delete': removeRow(m, TX, r => str(r[0]).trim() === str(op.id)); break;
    case 'budget': account(m, { name: op.acc, budget: op.amount === undefined ? 0 : op.amount }); break;
    case 'account': {
      // 有股票拆分或交割的帳戶不能改幣別：那些金額是用原本的幣別記的
      const cur0 = (listAccounts(m).find(a => a.name === str(op.name).trim()) || {}).currency;
      if (op.currency !== undefined) m.watch = new Set([SADJ, TX, ...(m.watch || [])]);
      if (op.currency !== undefined && cur0 && str(op.currency) !== cur0 &&
          (listAccounts(m).some(a => a.name === str(op.name).trim() && a.opening) || m[TX].some(r => r[5] === op.name || r[6] === op.name))) {
        (m.rejected = m.rejected || []).push({ oid: str(op.oid), code: 'acc_has_stock', message: '帳戶已有餘額或紀錄，不能直接改幣別' });
        break;
      }
      if (op.currency !== undefined && cur0 && (CUR_RE.test(str(op.currency)) ? str(op.currency) : 'TWD') !== cur0 && adjAccounts(m).has(str(op.name).trim())) {
        (m.rejected = m.rejected || []).push({ oid: str(op.oid), code: 'acc_has_stock', message: '「' + str(op.name).trim() + '」有股票拆分或交割，不能改幣別' });
        break;
      }
      account(m, op); break;
    }
    case 'accountRename': renameAccount(m, op); break;
    case 'accountDelete':
      (m.watch = m.watch || new Set()).add(SADJ);
      if (adjAccounts(m).has(str(op.name).trim())) { (m.rejected = m.rejected || []).push({ oid: str(op.oid), code: 'acc_has_stock', message: '「' + str(op.name).trim() + '」有股票拆分或交割，不能刪除；請先在「股票與 ETF › 更多」更正' }); break; }
      removeRow(m, ACC, r => str(r[0]).trim() === str(op.name).trim()); break;
    case 'category': category(m, op); break;
    case 'categoryDelete': removeRow(m, CAT, r => str(r[0]).trim() === str(op.name).trim() && str(r[1]).trim() === (op.kind === 'in' ? '收入' : '支出')); break;
    case 'accountOrder': reorder(m, ACC, op.names, r => str(r[0]).trim()); break;
    case 'categoryOrder': reorder(m, CAT, op.keys, r => (str(r[1]).trim() === '收入' ? 'in' : 'out') + ':' + str(r[0]).trim()); break;
    case 'rule': {
      const u = op.rule; if (!u || !u.id) break; const kind = KIND_FROM[u.kind] || 'out';
      upsertRow(m, RULE, str(u.id), [str(u.id), KIND_TO[kind], num(u.amt), str(u.cat), str(u.acc), kind === 'xfer' ? str(u.to) : '', day(u.day) || 1, str(u.note), ym(u.done), u.paused ? 'TRUE' : '', kind === 'xfer' && num(u.fee) > 0 ? num(u.fee) : '']);
      break;
    }
    case 'ruleDelete': removeRow(m, RULE, r => str(r[0]).trim() === str(op.id)); break;
    case 'split': {
      const x = op.s; if (!x || !x.id || !str(x.tag).trim()) break; const cur = CUR_RE.test(str(x.cur)) ? str(x.cur) : 'TWD';
      upsertRow(m, SPLIT, str(x.id), [str(x.id), str(x.tag).trim(), dateStr(x.date), str(x.item), num(x.amt), cur, cur === 'TWD' ? 1 : num(x.rate), str(x.payer).trim(),
        (x.among || []).map(str).join(','), x.shares ? JSON.stringify(x.shares) : '', x.kind === 'settle' ? '還款' : '花費', num(x.ts) || Date.now()]);
      break;
    }
    case 'splitDelete': removeRow(m, SPLIT, r => str(r[0]).trim() === str(op.id)); break;
    case 'stockSave': stockSave(m, op); break;
    case 'stockAdjDelete': m[SADJ].forEach((r, i) => { if (str(r[0]).trim() === str(op.id) && str(r[8]).trim() !== '更正') { r[8] = '更正'; setRow(m, SADJ, i); } }); break;   // 舊版 App 送的：只改那一格狀態 //
    case 'valAppend':
    case 'valUpsert': for (const r of op.rows || []) { const i = lastMatchingIndex(m[VAL], x => str(x[2]).trim() === str(r[2]) && str(x[1]).trim() === str(r[1]));
      if (i < 0) addRow(m, VAL, r); else if (op.op === 'valUpsert') { m[VAL][i] = r; setRow(m, VAL, i); } } break;
    case 'members': {
      const tag = str(op.tag).trim(); if (!tag) break; const list = (op.names || []).map(str).map(x => x.trim()).filter(Boolean);
      if (!list.length) removeRow(m, MEM, r => str(r[0]).trim() === tag); else upsertRow(m, MEM, tag, [tag, list.join(',')]);
      break;
    }
  }
}

/* ---------- 自動記帳（iPhone 捷徑） ---------- */
/* 從通知或 Apple Pay 讀金額和幣別：先找幣別記號或「消費／金額」後面的數字，避開日期、時間和卡號 */
/** @type {Array<[string, RegExp]>} */
const CUR_WORDS = [['TWD', /NT\$|TWD|新台幣|台幣|新臺幣|臺幣/i], ['JPY', /JPY|日圓|日幣|日元|円|¥|￥/i], ['USD', /US\$|USD|美元|美金/i], ['EUR', /EUR|歐元|€/i],
  ['GBP', /GBP|英鎊|£/i], ['HKD', /HK\$|HKD|港幣/i], ['KRW', /KRW|韓元|韓圜|₩/i], ['CNY', /CNY|RMB|人民幣/i], ['SGD', /SGD|S\$|新加坡幣/i],
  ['THB', /THB|泰銖|฿/i], ['AUD', /AUD|A\$|澳幣/i], ['CAD', /CAD|C\$|加幣/i]];
// 餘額、額度、累計、序號後面的數字不是這筆的金額
const BALANCE = /(?:可用餘額|帳戶餘額|餘額|可用額度|信用額度|剩餘額度|額度|累計|累積|本期應繳|應繳總額|最低應繳|交易序號|交易編號|授權碼|授權號碼|序號)[^\d\n]{0,8}(?:NT\$|US\$|\$|[A-Z]{3})?\s*[\d,]+(?:\.\d+)?/gi;
const noBalance = s => str(s).replace(BALANCE, ' ');
function parseMoney(v) {
  if (typeof v === 'number') return { amt: v, cur: '' };
  let s = str(v).replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  s = s.replace(/(\d),(?=\d{3}\b)/g, '$1');
  s = s.replace(/\d{1,4}[\/\-.]\d{1,2}[\/\-.]\d{1,4}|\d{1,2}\/\d{1,2}(?!\d)|\d{1,2}:\d{2}(?::\d{2})?/g, ' ');           // 日期、時間
  s = s.replace(/(?:末四碼|末4碼|卡號末?|尾號|後四碼|\*{2,}|[xX]{2,})[^\d]{0,4}\d{4}/g, ' ');                          // 卡號
  s = noBalance(s);
  const num = '(\\d+(?:\\.\\d+)?)';
  const m = s.match(new RegExp('(?:NT\\$|US\\$|HK\\$|S\\$|A\\$|C\\$|TWD|JPY|USD|EUR|GBP|HKD|KRW|CNY|RMB|SGD|THB|AUD|CAD|新台幣|新臺幣|台幣|臺幣|日圓|日幣|美元|美金|歐元|英鎊|港幣|人民幣|¥|￥|€|£|₩|฿|\\$)\\s*' + num, 'i'))
    || s.match(new RegExp(num + '\\s*(?:元|圓|円|日圓|日幣|美元|美金|歐元|港幣|人民幣|韓元|泰銖|TWD|JPY|USD|EUR|HKD|KRW|CNY)', 'i'))
    || s.match(new RegExp('(?:消費|金額|刷卡|扣款|支付|付款)[^\\d]{0,8}' + num))
    || s.match(new RegExp(num));
  if (!m) return { amt: 0, cur: '' };
  // 先看金額本身帶的幣別（例如「USD 100」），沒有才看前後幾個字
  const after = s.slice(m.index + m[0].length, m.index + m[0].length + 4), around = s.slice(Math.max(0, m.index - 6), m.index + m[0].length + 6);
  const hit = CUR_WORDS.find(([, re]) => re.test(m[0])) || CUR_WORDS.find(([, re]) => re.test(after)) || CUR_WORDS.find(([, re]) => re.test(around));
  return { amt: Number(m[1]), cur: hit ? hit[0] : '' };
}
function parseAmount(v) { return parseMoney(v).amt; }
/** 卡片的識別：Apple Pay 的卡名，或通知裡的末四碼 */
function cardKey(card, text) {
  const c = str(card).trim().toLowerCase().replace(/\s+/g, ' ');
  if (c) return 'card:' + c;
  const m = str(text).match(/(?:末四碼|末4碼|卡號末?|尾號|後四碼|\*{2,}|[xX]{2,})[^\d]{0,4}(\d{4})/);
  return m ? 'last4:' + m[1] : '';
}
// 不是「消費成功」的通知：刷卡失敗、驗證碼、促銷活動（例如「單筆消費滿 3000 元」）
const NOT_PURCHASE = /失敗|未成功|不成功|未完成|未通過|不通過|未核准|拒絕|婉拒|交易取消|取消交易|已取消|驗證碼|認證碼|OTP|動態密碼|一次性密碼|(?:單筆|累積|累計|消費|刷)\s*滿\s*(?:NT\$|\$)?\s*[\d,]+|優惠活動|活動期間/i;
// 退款：記成負數（退款），一樣放在待確認
const REFUND = /退款|刷退|退刷|退貨|沖銷|沖正|取消消費|消費退回/;
const TXREF = /(?:交易序號|交易編號|授權碼|授權號碼|序號)[:：\s]*([A-Za-z0-9]{4,20})/;
const TWD_AMT = /(?:NT\$|TWD|新台幣|新臺幣|台幣|臺幣)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:TWD|新台幣|新臺幣|台幣|臺幣)/i;
function quickAdd(m, p, u) {
  const text = str(p.text), card = str(p.card), given = p.amount !== undefined && p.amount !== '';
  if (!given && NOT_PURCHASE.test(text)) return { ok: true, skipped: 'not_purchase', message: '這則看起來不是消費成功的通知，沒有記' };
  const refund = !given && REFUND.test(text), rm = text.match(TXREF), ref = rm ? rm[1] : '';
  const money = parseMoney(given ? p.amount : text);
  let amt = money.amt;
  if (!(amt > 0)) return { ok: false, error: 'no_amount', message: '沒有找到金額，這筆沒有記' };
  const accounts = listAccounts(m), hay = (card + ' ' + text).toLowerCase();
  const hit = l => l.some(k => k && k.length >= 2 && hay.includes(k.toLowerCase()));
  const pick = l => { if (!l.length) return ''; const c = l.filter(a => a.group === '信用卡'); return (/信用卡|刷卡|card/i.test(hay) && c.length ? c[0] : l[0]).name; };
  // 先看學過的卡（你之前在 App 裡幫這張卡選過帳戶），再用關鍵字
  const key = cardKey(card, text), learned = u && u.cardMap && key ? u.cardMap[key] : '';
  const acc = (learned && accounts.some(a => a.name === learned) ? learned : '') || pick(accounts.filter(a => hit(a.keys.split(/[,，、\s]+/)))) || pick(accounts.filter(a => hit([a.name])));
  let merchant = str(p.merchant).trim();
  if (!merchant && text) {
    const mm = text.match(/(?:特店|商店|店家|商戶|消費地點|消費商店)(?:名稱)?[:：\s]*([^\s,，。\n]{2,30})/) || text.match(/於([^\d\s,，。\n][^\s,，。\n]{1,20}?)(?:消費|刷卡)/);
    merchant = mm ? mm[1] : '';
  }
  const all = listTx(m);
  let cat = '其他';
  for (let i = all.length - 1; i >= 0; i--) if (merchant && all[i].kind === 'out' && all[i].note === merchant && all[i].cat) { cat = all[i].cat; break; }
  const d = today(), now = Date.now();
  // 先換成帳戶的幣別，再跟之前的紀錄比對（不然 USD 25 和已經換好的 NT$800 會被當成兩筆）
  const cur = (accounts.find(a => a.name === acc) || {}).currency || 'TWD', rates = listRates(m);
  let fx = '';
  if (money.cur && money.cur !== cur) {
    const tw = cur === 'TWD' ? noBalance(text).match(TWD_AMT) : null, twAmt = tw ? Number(str(tw[1] || tw[2]).replace(/,/g, '')) : 0;
    if (twAmt > 0) { fx = '（' + money.cur + ' ' + money.amt + '）'; amt = twAmt; }          // 通知裡同時有台幣實扣金額：用台幣
    else if (rates[money.cur] && (cur === 'TWD' || rates[cur])) { fx = '（' + money.cur + ' ' + money.amt + '）'; amt = Math.round(money.amt * rates[money.cur] / (cur === 'TWD' ? 1 : rates[cur]) * 100) / 100; }
    else return { ok: false, error: 'no_rate', message: '沒有 ' + money.cur + ' 的匯率，這筆沒有記，請在 App 手動記' };
  }
  // 同一筆消費常會來兩次（Apple Pay 自動化＋銀行 LINE 通知）：
  // 30 分鐘內同金額、帳戶不衝突、店家沒有對不上 → 當成同一筆，只把缺的補上；其他同金額的 → 照記但標「可能重複」讓人確認
  const shop = n => str(n).replace(/^【可能重複】/, '').replace(/（[A-Z]{3} [\d.]+）$/, '').trim().toLowerCase();
  const shopOk = t => !merchant || !shop(t.note) || shop(t.note).includes(merchant.toLowerCase()) || merchant.toLowerCase().includes(shop(t.note));
  if (refund) amt = -Math.abs(amt);
  const refs = (u && u.qrefs) || {};
  const same = t => t.kind === 'out' && Math.abs(t.amt - amt) < 0.005 && (!acc || !t.acc || t.acc === acc) && t.ts > 0;
  // 兩則都有交易序號：序號一樣才是同一筆、不一樣就是兩筆
  const refOk = t => !ref || !refs[t.id] || refs[t.id] === ref;
  const near = all.filter(t => same(t) && shopOk(t) && refOk(t) && now - t.ts >= 0 && now - t.ts < 30 * 60000).pop();
  // 兩則都沒有店名、也沒有相同的交易序號：證據不夠，不悄悄丟掉，照記並標「可能重複」
  const weak = near && !merchant && !shop(near.note) && !(ref && refs[near.id] === ref);
  if (near && !weak) {
    const fix = {};
    if (acc && !near.acc) fix.acc = acc;
    if (merchant && !shop(near.note)) fix.note = merchant + fx;
    if (Object.keys(fix).length) doOp(m, { op: 'upsert', tx: { ...near, ...fix } });
    return { ok: true, skipped: 'duplicate', message: '這筆剛剛記過了，沒有重複記' + (fix.acc ? '（補上了' + fix.acc + '）' : fix.note ? '（補上了店家）' : '') };
  }
  const maybe = weak || all.some(t => same(t) && refOk(t) && now - t.ts < 6 * 3600000);
  // 備註只放店家；找不到店家就留空，不把通知原文（可能有卡號、餘額）寫進表
  const tx = { id: 'q' + now.toString(36) + Math.random().toString(36).slice(2, 5) + (key ? '_' + b64u(new TextEncoder().encode(key).slice(0, 60)) : ''), kind: 'out', date: d, amt, cat, acc, note: ((maybe ? '【可能重複】' : '') + (refund ? '退款 ' : '') + merchant + fx).trim(), ts: now, cur, rate: cur === 'TWD' ? 1 : (rates[cur] || 1), review: true };
  doOp(m, { op: 'upsert', tx });
  return { ok: true, id: tx.id, ref, added: { amount: amt, account: acc || '（未辨識）', category: cat, note: tx.note },
    message: (refund ? '已記退款 ' : '已記帳 ') + (cur === 'TWD' ? '$' : cur + ' ') + Math.abs(amt) + (tx.note ? '・' + tx.note : '') + '（' + (acc || '帳戶待選') + '，到 App 確認）' };
}

/* ---------- Drive copies. Never inherit domain-wide sharing from the ledger. ---------- */
const COPY_FOLDER = 'Maneki Neko 備份', COPY_FIELDS = 'id,shared,ownedByMe,parents,trashed';
const privateOwnerCopy = x => !!x?.id && x.ownedByMe === true && x.shared === false && !x.trashed;
const backupFailure = () => new AppError('backup_failed',502,'無法在 Google 雲端硬碟建立私人備份，請確認權限與剩餘空間。');
async function privateCopyFolder(token) {
  const mimeType = 'application/vnd.google-apps.folder';
  const q = "trashed=false and 'me' in owners and mimeType='" + mimeType + "' and appProperties has { key='manekiFolder' and value='private-v1' }";
  const found = await g(token, DRIVE + '?q=' + encodeURIComponent(q) + '&fields=files(' + COPY_FIELDS + ')');
  const existing = (found.files || []).find(privateOwnerCopy);
  if (existing) return existing;
  const folder = await g(token, DRIVE + '?ignoreDefaultVisibility=true&fields=' + COPY_FIELDS, {
    method:'POST', body:JSON.stringify({name:COPY_FOLDER, mimeType, parents:['root'], appProperties:{manekiFolder:'private-v1'}})
  });
  if (!privateOwnerCopy(folder)) throw backupFailure();
  return folder;
}
// A Drive copy of an existing Workspace file can carry domain visibility.
// Start empty, verify access before populating and compare formulas before promotion.
async function privateLedgerCopy(token,id,folder,name,properties) {
  const parent=await g(token,DRIVE+'/'+folder.id+'?fields='+COPY_FIELDS);
  if(!privateOwnerCopy(parent)||parent.id!==folder.id) throw backupFailure();
  const file=await g(token,DRIVE+'?ignoreDefaultVisibility=true&fields='+COPY_FIELDS,{
    method:'POST',body:JSON.stringify({name:'Maneki Neko 建立中 '+today(),mimeType:'application/vnd.google-apps.spreadsheet',parents:[folder.id]})
  });
  if(!file.id||file.id===id||file.id===folder.id||!file.ownedByMe||!file.parents?.includes(folder.id))throw backupFailure();
  const live=DRIVE+'/'+file.id;
  // Only the empty file just created by this request may be restricted.
  if(file.shared===true){
    const a=await g(token,live+'/permissions?fields=permissions(id,type,role,deleted,permissionDetails(inherited))');
    const others=(a.permissions||[]).filter(x=>x.role!=='owner'&&!x.deleted);
    if(others.length!==1||others[0].type!=='domain'||others[0].role!=='reader'||!others[0].id||others[0].permissionDetails?.some(p=>p.inherited))throw backupFailure();
    await g(token,live+'/permissions/'+encodeURIComponent(others[0].id),{method:'DELETE'});
  }
  async function check(){
    const actual=await g(token,live+'?fields='+COPY_FIELDS);
    if(!privateOwnerCopy(actual)||actual.id!==file.id||!actual.parents?.includes(folder.id)) throw backupFailure();
  }
  await check();
  const fields='?fields=properties(locale,timeZone),sheets(properties(sheetId,title,index,sheetType,hidden))';
  const [book,blank]=await Promise.all([id,file.id].map(k=>g(token,SHEETS+k+fields)));
  const tabs=book.sheets?.map(s=>s.properties).sort((a,b)=>a.index-b.index);
  if(!tabs?.length||tabs.length>35||tabs.some(p=>p.sheetType!=='GRID')||blank.sheets?.length!==1)throw backupFailure();
  const vacant=blank.sheets[0].properties.sheetId;
  const requests=[];
  const tmp='ManekiNeko_'+randTok(10);
  for(let i=0;i<tabs.length;i+=3){
    const results=await Promise.all(tabs.slice(i,i+3).map(t=>g(token,SHEETS+id+'/sheets/'+t.sheetId+':copyTo',{
      method:'POST',body:JSON.stringify({destinationSpreadsheetId:file.id})
    })));
    for (const copy of results) {
      if(!Number.isInteger(copy.sheetId)||copy.sheetId===vacant)throw backupFailure();
      requests.push({updateSheetProperties:{properties:{sheetId:copy.sheetId,title:tmp+requests.length},fields:'title'}});
    }
  }
  requests.push({deleteSheet:{sheetId:vacant}});
  if(book.properties?.locale && book.properties?.timeZone)
    requests.push({updateSpreadsheetProperties:{properties:{locale:book.properties.locale,timeZone:book.properties.timeZone},fields:'locale,timeZone'}});
  tabs.forEach((t,i)=>requests.push({updateSheetProperties:{properties:{sheetId:requests[i].updateSheetProperties.properties.sheetId,title:t.title,index:i,hidden:!!t.hidden},fields:'title,index,hidden'}}));
  await g(token,SHEETS+file.id+':batchUpdate',{method:'POST',body:JSON.stringify({requests})});
  const q=tabs.map(t=>'ranges='+encodeURIComponent("'"+t.title.replace(/'/g,"''")+"'")).join('&');
  const compare=async k=>{
    const r=await g(token,SHEETS+k+'/values:batchGet?valueRenderOption=FORMULA&dateTimeRenderOption=SERIAL_NUMBER&'+q);
    if(r.valueRanges?.length!==tabs.length)throw backupFailure();
    return sha(JSON.stringify(r.valueRanges.map(v=>v.values||[])));
  };
  const [before,after]=await Promise.all([id,file.id].map(compare));
  if(before!==after)throw backupFailure();
  await check();
  const copy=await g(token,live+'?fields='+COPY_FIELDS,{method:'PATCH',body:JSON.stringify({name,appProperties:properties})});
  if(!privateOwnerCopy(copy)||copy.id!==file.id||!copy.parents?.includes(folder.id))throw backupFailure();
  return copy;
}
async function recoveryCopy(token,id) {
  try {
    const stamp = today()+' '+localHM(TZ,Date.now()).replace(':','時')+'分';
    return await privateLedgerCopy(token,id,await privateCopyFolder(token),'Maneki Neko 還原點 '+stamp,{manekiCopy:'recovery-v1'});
  } catch (e) {
    if (e.code==='reauth') throw e;
    throw new AppError('recovery_backup',502,'無法建立私人還原點，尚未變更帳本。請確認 Google 雲端硬碟權限與剩餘空間。');
  }
}
// Only rotate this app's own monthly copies for this exact ledger. Never select
// files by a name prefix. Recovery points and hand-made copies are independent.
async function backupNow(env,u,stamp=today()) {
  const token=await accessToken(env,u), folder=await privateCopyFolder(token);
  const scope=await sha('maneki-monthly-v1:'+u.sub+':'+u.sheet);
  const q = "'"+folder.id+"' in parents and trashed=false and 'me' in owners and mimeType='application/vnd.google-apps.spreadsheet' and appProperties has { key='manekiMonthly' and value='"+scope+"' }";
  const list = await g(token, DRIVE+'?q='+encodeURIComponent(q)+'&orderBy=createdTime%20desc&pageSize=100&fields=files('+COPY_FIELDS+',appProperties)');
  const previous=(list.files||[]).filter(f=>privateOwnerCopy(f)&&f.id!==u.sheet&&f.appProperties?.manekiMonthly===scope&&f.appProperties?.manekiCopy==='monthly-v1'&&f.parents?.includes(folder.id));
  let copy=previous.find(f=>f.appProperties.stamp?.slice(0,7)===stamp.slice(0,7));
  if (!copy) copy=await privateLedgerCopy(token,u.sheet,folder,'Maneki Neko 備份 '+stamp,{manekiMonthly:scope,manekiCopy:'monthly-v1',stamp});
  for(const f of previous.filter(x=>x.id!==copy.id).slice(11)) {
    // A failed rotation must never invalidate a successful backup.
    try { await g(token,DRIVE+'/'+f.id+'?fields=id',{method:'PATCH',body:JSON.stringify({trashed:true})}); }
    catch (_) { console.log('monthly rotation deferred'); }
  }
  return copy.appProperties?.stamp||stamp;
}
async function updateBackup(env,u,on,session) {
  let last=u.backup?.last||'';
  if (on) {
    try { last=await backupNow(env,u); }
    catch(e) { if(e.code==='reauth')throw e; throw backupFailure(); }
  }
  const key='u:'+u.sub;
  const cur=session?await userBySession(env,session):await getJ(env,key);
  if (!cur || cur.sub!==u.sub || cur.sheet!==u.sheet || (!session && !cur.backup?.on)) {
    if(session) throw new AppError('switched',409,'帳本已切換，請重新確認備份狀態。');
    return;
  }
  cur.backup={on,last};
  await putJ(env,key,cur);
  return cur.backup;
}
async function runBackups(env) {
  const stamp=today();
  // At 03:00 Taipei on the 1st, retry through the 7th only after missed runs.
  if (Number(stamp.slice(8))>7) return;
  let cursor;
  do {
    const page = await env.LEDGER.list({prefix:'u:',cursor});
    for(const k of page.keys) {
      try {
        const u=await getJ(env,k.name);
        if (u?.sheet && u.backup?.on && u.backup.last?.slice(0,7)!==stamp.slice(0,7)) {
          await updateBackup(env,u,true,null);
        }
      } catch (e) { console.log('monthly backup failed', e.code==='reauth'?'reauth':'retry'); }
    }
    cursor=page.list_complete?null:page.cursor;
  } while(cursor);
}

/* ---------- 共享旅行：旅伴用自己的 Google 帳號加入，一起記同一份分帳 ----------
 * 分帳表建在「發起人」的雲端硬碟（App 建立的檔案，drive.file 讀寫得到）。
 * 其他旅伴不需要那份檔案的權限：伺服器確認他是成員後，用發起人的授權幫他讀寫。
 * KV：t:<旅行id> = { id, tag, owner, ownerEmail, sheet, invite, people:[{name, sub?, email?, joined?}] }
 *     i:<邀請碼> = 旅行id；使用者 u.trips = [旅行id…]
 * 每個人在 App 裡看到自己是「我」，表裡存的是真名。 */
const TS = '分帳', TM = '旅伴';
const T_HEAD = { [TS]: HEAD[SPLIT], [TM]: ['名字', 'Google 帳號', '加入時間'] };
const ME = '我';
const cleanName = v => str(v).trim().replace(/[,，、#\s]+/g, '').slice(0, 12);
const meOf = (t, sub) => (t.people.find(p => p.sub === sub) || {}).name || '';
function toLocal(x, me) {
  const f = n => n === me ? ME : n;
  return { ...x, payer: f(x.payer), among: x.among.map(f), shares: x.shares ? Object.fromEntries(Object.entries(x.shares).map(([k, v]) => [f(k), v])) : null };
}
function toSheet(x, me) {
  const f = n => n === ME ? me : str(n).trim();
  return { ...x, payer: f(x.payer), among: (x.among || []).map(f), shares: x.shares ? Object.fromEntries(Object.entries(x.shares).map(([k, v]) => [f(k), v])) : null };
}
const splitRow = x => { const cur = CUR_RE.test(str(x.cur)) ? str(x.cur) : 'TWD';
  return [str(x.id), str(x.tag).trim(), dateStr(x.date), str(x.item), num(x.amt), cur, cur === 'TWD' ? 1 : num(x.rate), str(x.payer).trim(),
    (x.among || []).map(str).join(','), x.shares ? JSON.stringify(x.shares) : '', x.kind === 'settle' ? '還款' : '花費', num(x.ts) || Date.now()]; };

async function ownerToken(env, t) {
  const o = await getJ(env, 'u:' + t.owner);
  if (!o) throw new AppError('trip_gone', 410, '發起人已經不在了');
  return accessToken(env, o);
}
async function tripRows(token, t) {
  const j = await g(token, SHEETS + t.sheet + '/values/' + encodeURIComponent(rng(TS, 'A2', 'L')) + '?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING');
  return (j.values || []).map(r => { const a = r.slice(0, 12); while (a.length < 12) a.push(''); return a; });
}
async function writePeople(env, t, token) {
  token = token || await ownerToken(env, t);
  const rows = t.people.map(p => [p.name, p.email || '', p.joined ? new Date(p.joined).toISOString().slice(0, 10) : '']);
  await g(token, SHEETS + t.sheet + '/values:batchClear', { method: 'POST', body: JSON.stringify({ ranges: [rng(TM, 'A2', 'C')] }) });
  if (rows.length) await g(token, SHEETS + t.sheet + '/values/' + encodeURIComponent(rng(TM, 'A2', 'C' + (rows.length + 1))) + '?valueInputOption=RAW', { method: 'PUT', body: JSON.stringify({ values: rows }) });
}
/** 舊版加入時會把分帳表的檢視權開給旅伴；現在旅伴只在 App 裡看。退出、暫停、刪除時把這些檢視權收回（只收「檢視者」，不動擁有者） */
async function revokeRead(token, t, emails) {
  const want = new Set((emails || []).filter(Boolean).map(e => e.toLowerCase()));
  if (!want.size || !t.sheet) return true;
  try {
    const j = await g(token, DRIVE + '/' + t.sheet + '/permissions?fields=permissions(id,emailAddress,role)');
    for (const p of j.permissions || []) if (p.role === 'reader' && p.emailAddress && want.has(p.emailAddress.toLowerCase())) await g(token, DRIVE + '/' + t.sheet + '/permissions/' + p.id, { method: 'DELETE' });
    return true;
  } catch (e) { return false; }
}
/** 一個人看到的這趟旅行：自己是「我」 */
async function tripView(env, t, sub) {
  const me = meOf(t, sub);
  const base = { id: t.id, tag: t.tag, owner: t.owner === sub, ownerEmail: t.ownerEmail, invite: t.invite, me,
    people: t.people.filter(p => p.name !== me).map(p => ({ name: p.name, email: p.email || '', joined: !!p.sub })),
    sheetUrl: 'https://docs.google.com/spreadsheets/d/' + t.sheet + '/edit' };
  try {
    const rows = await tripRows(await ownerToken(env, t), t);
    const splits = listSplits({ [SPLIT]: rows }).map(x => ({ ...toLocal(x, me), tag: t.tag, trip: t.id }));
    return { ...base, splits };
  } catch (e) { return { ...base, splits: [], broken: e.message || 'error' }; }
}
async function myTrips(env, u) {
  const out = [], keep = [];
  for (const id of u.trips || []) {
    const t = await getJ(env, 't:' + id);
    if (!t || !t.people.some(p => p.sub === u.sub)) continue;
    keep.push(id); if (!t.stopped) out.push(t);
  }
  if (keep.length !== (u.trips || []).length) { u.trips = keep; await putJ(env, 'u:' + u.sub, u); }
  return Promise.all(out.map(t => tripView(env, t, u.sub)));
}
/** 把旅行的分帳和旅伴併進個人快照，App 不用分兩套顯示 */
async function withTrips(env, u, snap) {
  const trips = await myTrips(env, u);
  const tags = new Set(trips.map(t => t.tag));
  snap.splits = snap.splits.filter(x => !tags.has(x.tag)).concat(...trips.map(t => t.splits));
  for (const t of trips) { snap.members[t.tag] = t.people.map(p => p.name); delete t.splits; }
  snap.trips = trips;
  snap.paused = Object.keys(u.paused || {});
  return snap;
}
/** 套用某趟旅行的 ops（split / splitDelete / members）。旅行暫停了或已經不是成員，就存進自己的分帳，不丟掉 */
async function tripOps(env, u, id, ops, m) {
  const t = (u.trips || []).includes(id) ? await getJ(env, 't:' + id) : null;
  const me = t && !t.stopped ? meOf(t, u.sub) : '';
  if (!me) throw new AppError('trip_paused', 409, '這趟的共享暫停了，等一下再試');
  const token = await ownerToken(env, t);
  let rows = null, people = false;
  for (const op of ops) {
    if (op.op === 'members') {
      const want = (op.names || []).map(cleanName).filter(n => n && n !== ME && n !== me);
      const next = t.people.filter(p => p.sub || want.includes(p.name));
      for (const n of want) if (!next.some(p => p.name === n)) next.push({ name: n });
      t.people = next; people = true; continue;
    }
    if (!rows) rows = await tripRows(token, t);
    if (op.op === 'split' && op.s && op.s.id) {
      const x = toSheet({ ...op.s, tag: t.tag }, me);
      for (const n of [x.payer, ...x.among]) if (n && !t.people.some(p => p.name === n)) { t.people.push({ name: n }); people = true; }
      const row = splitRow(x), i = rows.findIndex(r => str(r[0]).trim() === str(x.id));
      if (i >= 0) { rows[i] = row; await g(token, SHEETS + t.sheet + '/values/' + encodeURIComponent(rng(TS, 'A' + (i + 2), 'L' + (i + 2))) + '?valueInputOption=RAW', { method: 'PUT', body: JSON.stringify({ values: [row] }) }); }
      else { rows.push(row); await g(token, SHEETS + t.sheet + '/values/' + encodeURIComponent(rng(TS, 'A1', 'L1')) + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', { method: 'POST', body: JSON.stringify({ values: [row] }) }); }
    }
    if (op.op === 'splitDelete') {
      const i = rows.findIndex(r => str(r[0]).trim() === str(op.id));
      if (i >= 0) { rows[i] = rows[i].map(() => ''); await g(token, SHEETS + t.sheet + '/values:batchClear', { method: 'POST', body: JSON.stringify({ ranges: [rng(TS, 'A' + (i + 2), 'L' + (i + 2))] }) }); }
    }
  }
  if (people) { await putJ(env, 't:' + t.id, t); await writePeople(env, t, token); }
}
/** 把自己表裡同名的分帳改名成私人的（#日本 → #日本-舊），不會被當成那一趟 */
function renameLocal(m, tag, avoid) {
  const used = new Set([...listSplits(m).map(x => x.tag), ...Object.keys(listMembers(m)), ...(avoid || [])]); let nt = tag + '-舊', k = 2; while (used.has(nt)) nt = tag + '-舊' + k++;
  for (const r of m[SPLIT]) if (str(r[1]).trim() === tag) { r[1] = nt; m.dirty.add(SPLIT); }
  for (const r of m[MEM]) if (str(r[0]).trim() === tag) { r[0] = nt; m.dirty.add(MEM); }
  return nt;
}
/** 每次同步：
 *  1. 暫停期間記的、明確標記要送去某一趟的分帳（u.pendTrip），那趟恢復後送過去；暫停期間刪的共享分帳（u.pendDel）也補刪
 *  2. 自己表裡還有和某趟共享旅行同名、但沒有標記的分帳：改名成私人的，不送出去
 *  3. 自己發起的旅行，之前沒收回成功的試算表檢視權，再試一次 */
async function tripTags(env, u) { const o = []; for (const id of u.trips || []) { const t = await getJ(env, 't:' + id); if (t) o.push(t.tag); } return o; }
async function reconcileTrips(env, u, m, token) {
  let changed = false;
  const avoid = await tripTags(env, u);
  for (const id of u.trips || []) {
    const t = await getJ(env, 't:' + id);
    if (!t || t.stopped || !meOf(t, u.sub)) continue;
    const pend = listSplits(m).filter(x => u.pendTrip && u.pendTrip[x.id] === id), dels = (u.pendDel && u.pendDel[id]) || [];
    if (pend.length || dels.length) {
      await tripOps(env, u, id, [...pend.map(s => ({ op: 'split', s })), ...dels.map(x => ({ op: 'splitDelete', id: x }))]);
      const ids = new Set(pend.map(x => x.id)); removeRow(m, SPLIT, r => ids.has(str(r[0]).trim()));
      for (const x of ids) delete u.pendTrip[x]; if (u.pendDel) delete u.pendDel[id]; changed = true;
    }
    if (listSplits(m).some(x => x.tag === t.tag) || listMembers(m)[t.tag]) renameLocal(m, t.tag, avoid);
  }
  for (const id of [...new Set([...(u.trips || []), ...Object.values(u.paused || {})])]) {
    const t = await getJ(env, 't:' + id);
    if (!t || t.owner !== u.sub || !(t.revokePend || []).length) continue;
    if (await revokeRead(token, t, t.revokePend)) { delete t.revokePend; await putJ(env, 't:' + t.id, t); }
  }
  if (changed) await putJ(env, 'u:' + u.sub, u);
}
/** 發起：把個人表裡這趟的分帳搬到一份新的共享分帳表 */
async function tripShare(env, u, token, m, body) {
  const tag = str(body.tag).trim().replace(/^#/, '');
  if (!tag) throw new AppError('bad_tag');
  for (const id of u.trips || []) { const o = await getJ(env, 't:' + id); if (o && o.tag === tag && o.people.some(p => p.sub === u.sub)) throw new AppError('already', 409, '#' + tag + ' 已經在共享了'); }
  const old = u.paused && u.paused[tag] ? await getJ(env, 't:' + u.paused[tag]) : null;
  if (old && old.owner === u.sub) {
    try { await tripResume(env, u, token, m, old); return; } catch (e) { if (!(e instanceof AppError) || e.code !== 'no_access') throw e; }
  }
  if (u.paused) delete u.paused[tag];
  const me = cleanName(body.name) || cleanName(u.email.split('@')[0]) || '發起人';
  const local = listSplits(m).filter(x => x.tag === tag), names = (listMembers(m)[tag] || []).map(cleanName).filter(n => n && n !== me && n !== ME);
  const ss = await g(token, SHEETS.slice(0, -1), { method: 'POST', body: JSON.stringify({
    properties: { title: 'Maneki Neko 分帳・' + tag, locale: 'zh_TW', timeZone: TZ },
    sheets: Object.keys(T_HEAD).map(x => ({ properties: { title: x, gridProperties: { frozenRowCount: 1 } } })) }) });
  const t = { id: randTok(9), tag, owner: u.sub, ownerEmail: u.email, sheet: ss.spreadsheetId, invite: randTok(12), created: Date.now(),
    people: [{ name: me, sub: u.sub, email: u.email, joined: Date.now() }, ...names.map(name => ({ name }))] };
  const rows = local.map(x => splitRow(toSheet(x, me)));
  for (const x of local.map(x => toSheet(x, me))) for (const n of [x.payer, ...x.among]) if (n && !t.people.some(p => p.name === n)) t.people.push({ name: n });
  const data = Object.keys(T_HEAD).map(x => ({ range: rng(x, 'A1', COL(T_HEAD[x].length) + '1'), values: [T_HEAD[x]] }));
  if (rows.length) data.push({ range: rng(TS, 'A2', 'L' + (rows.length + 1)), values: rows });
  await g(token, SHEETS + t.sheet + '/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data }) });
  await writePeople(env, t, token);
  await putJ(env, 't:' + t.id, t); await env.LEDGER.put('i:' + t.invite, t.id);
  u.trips = [...(u.trips || []), t.id]; await putJ(env, 'u:' + u.sub, u);
  removeRow(m, SPLIT, r => str(r[1]).trim() === tag); removeRow(m, MEM, r => str(r[0]).trim() === tag);
}
/** 恢復共享：同一份表、同一個邀請連結，之前加入的旅伴自動又看得到 */
async function tripResume(env, u, token, m, t) {
  const me = meOf(t, u.sub);
  const local = listSplits(m).filter(x => x.tag === t.tag).map(x => toSheet(x, me));
  for (const n of [...(listMembers(m)[t.tag] || []), ...local.flatMap(x => [x.payer, ...x.among])].map(cleanName))
    if (n && n !== ME && !t.people.some(p => p.name === n)) t.people.push({ name: n });
  // 合併兩邊：共享表裡的（包括暫停前一刻旅伴剛加的）＋自己表裡的（暫停期間改的以自己為準），去掉暫停期間刪掉的
  const shared = await tripRows(token, t), del = new Set(((u.pausedDel || {})[t.id]) || []), byId = new Map();
  for (const r of shared) if (str(r[0]).trim()) byId.set(str(r[0]).trim(), r);
  for (const x of local) byId.set(str(x.id), splitRow(x));
  for (const d of del) byId.delete(d);
  const rows = [...byId.values()];
  while (rows.length < shared.length) rows.push(Array(12).fill(''));
  if (rows.length) await g(token, SHEETS + t.sheet + '/values/' + encodeURIComponent(rng(TS, 'A2', 'L' + (rows.length + 1))) + '?valueInputOption=RAW', { method: 'PUT', body: JSON.stringify({ values: rows }) });
  if (u.pausedDel) delete u.pausedDel[t.id];
  delete t.stopped; await putJ(env, 't:' + t.id, t); await writePeople(env, t, token);
  delete u.paused[t.tag]; u.trips = [...(u.trips || []).filter(x => x !== t.id), t.id]; await putJ(env, 'u:' + u.sub, u);
  removeRow(m, SPLIT, r => str(r[1]).trim() === t.tag); removeRow(m, MEM, r => str(r[0]).trim() === t.tag);
}
async function tripByCode(env, code) {
  const id = /^[A-Za-z0-9_-]{8,32}$/.test(str(code)) ? await env.LEDGER.get('i:' + code) : null;
  const t = id ? await getJ(env, 't:' + id) : null;
  if (!t) throw new AppError('bad_invite', 404, '這個邀請連結已經失效，請發起人重新傳一次');
  if (t.stopped) throw new AppError('paused', 409, '發起人暫停了 #' + t.tag + ' 的共享，等他恢復後再打開這個連結');
  return t;
}
async function tripJoin(env, u, m, body) {
  const t = await tripByCode(env, body.code);
  if (t.people.some(p => p.sub === u.sub)) return t;
  const name = cleanName(body.name);
  if (!name || name === ME) throw new AppError('bad_name', 400, '請輸入你的名字');
  const p = t.people.find(x => x.name === name);
  if (p && p.sub) throw new AppError('name_taken', 409, '「' + name + '」已經有人用了，換一個名字');
  if (p) Object.assign(p, { sub: u.sub, email: u.email, joined: Date.now() }); else t.people.push({ name, sub: u.sub, email: u.email, joined: Date.now() });
  await putJ(env, 't:' + t.id, t);
  u.trips = [...(u.trips || []).filter(x => x !== t.id), t.id]; await putJ(env, 'u:' + u.sub, u);
  const token = await ownerToken(env, t);
  await writePeople(env, t, token);
  // 自己原本也有同名的分帳：使用者選「一起放進去」才搬；沒選就改名留在自己的帳，不會分享出去
  const mine = listSplits(m).filter(x => x.tag === t.tag);
  if (mine.length && body.merge === true) { await tripOps(env, u, t.id, mine.map(s => ({ op: 'split', s }))); removeRow(m, SPLIT, r => str(r[1]).trim() === t.tag); removeRow(m, MEM, r => str(r[0]).trim() === t.tag); }
  else if (mine.length || listMembers(m)[t.tag]) t.renamed = renameLocal(m, t.tag, await tripTags(env, u));
  return t;
}
/** 成員退出：名字和紀錄留著；發起人停止共享：分帳搬回自己的表，其他人看不到了 */
async function tripLeave(env, u, m, body) {
  const t = await getJ(env, 't:' + str(body.trip)); if (!t) return;
  if (t.owner !== u.sub) {
    const p = t.people.find(x => x.sub === u.sub), email = p && p.email;
    if (p) { delete p.sub; delete p.email; delete p.joined; }
    let ok = true;
    try { const ot = await ownerToken(env, t); await writePeople(env, t, ot); ok = await revokeRead(ot, t, [email]); } catch (e) { ok = false; }
    if (!ok && email) { t.revokePend = [...new Set([...(t.revokePend || []), email])]; m.warn = '已退出。舊版開給你的分帳試算表檢視權限還沒收回，發起人下次打開 App 時會自動再試'; }
    await putJ(env, 't:' + t.id, t);
  } else {
    const me = meOf(t, u.sub), token = await accessToken(env, u);
    const list = listSplits({ [SPLIT]: await tripRows(token, t) }).map(x => toLocal(x, me));
    for (const x of list) applyOp(m, { op: 'split', s: { ...x, tag: t.tag } });
    const others = t.people.map(p => p.name).filter(n => n !== me);
    applyOp(m, { op: 'members', tag: t.tag, names: others });
    // 先確定分帳已經寫進自己的表（而且沒有撞到別台裝置），才改成「暫停」；寫失敗就整個不暫停
    if (await changedSince(token, m)) throw new AppError('busy', 409, '另一台裝置正在同步，等一下再按一次');
    await save(token, m);
    t.stopped = Date.now(); await putJ(env, 't:' + t.id, t);
    u.paused = { ...(u.paused || {}), [t.tag]: t.id };
    const emails = t.people.filter(p => p.sub !== u.sub).map(p => p.email).filter(Boolean);
    if (!(await revokeRead(token, t, emails))) { t.revokePend = emails; await putJ(env, 't:' + t.id, t); m.warn = '已暫停共享。舊版開給旅伴的分帳試算表檢視權限還沒收回，下次打開 App 會自動再試'; }
  }
  u.trips = (u.trips || []).filter(x => x !== t.id); await putJ(env, 'u:' + u.sub, u);
}

/* ---------- API ---------- */
async function quickUrl(env, u, origin) {
  if (!u.qt) { u.qt = randTok(18); await env.LEDGER.put('q:' + u.qt, u.sub); await putJ(env, 'u:' + u.sub, u); }
  return origin + '/quick/' + u.qt;
}

async function api(env, body, origin, ctx) {
  const u = await userBySession(env, body.session);
  if (u.sheet) { ALIAS.set(u.sheet, aliasOf(u, u.sheet)); if (u.sheetIdsBy && u.sheetIdsBy[u.sheet]) SHEETID.set(u.sheet, u.sheetIdsBy[u.sheet]); }
  const a = body.action;
  if (['ledgerPreview','ledgerAccept','ledgerRestore'].includes(a)) {
    if (!u.sheet || body.sheet !== u.sheet || !u.sheetIdsBy?.[u.sheet] || body.ops !== undefined)
      throw new AppError('sheet_changed',409,'帳本已切換，請回到原本的記帳表重新檢查。');
    return reviewLedger(env, u, body);
  }
  // 舊客戶端只有 body.sheet；新版每筆都在建立時綁定帳號和記帳表。
  // 在選表、初始化或任何寫入之前核對，來源不符時不回 done。
  if (['list', 'batch', 'tripShare', 'tripJoin', 'tripLeave'].includes(a)) {
    const mismatch = op => op && (op.ownerSheet !== undefined || op.ownerEmail !== undefined) &&
      (!u.sheet || !u.email || op.ownerSheet !== u.sheet || str(op.ownerEmail).toLowerCase() !== str(u.email).toLowerCase());
    if ((body.sheet && str(body.sheet) !== u.sheet) || (Array.isArray(body.ops) && body.ops.some(mismatch)))
      throw new AppError('sheet_changed', 409, '這些變更屬於另一份記帳表，已保留在原帳本');
  }
  if (a === 'logout') { await env.LEDGER.delete('s:' + await sha(body.session)); return { ok: true }; }
  if (a === 'forget') {
    if (tgmAllowed(env,u)) await env.LEDGER.delete(await tgmSlot(env));
    // 旅行：自己發起的整趟從伺服器刪掉（分帳表還在自己的雲端硬碟）；別人發起的只拿掉自己的帳號和 email
    for (const id of [...new Set([...(u.trips || []), ...Object.values(u.paused || {})])]) {
      const t = await getJ(env, 't:' + id); if (!t) continue;
      if (t.owner === u.sub) {
        try { await revokeRead(await accessToken(env, u), t, t.people.filter(p => p.sub !== u.sub).map(p => p.email)); } catch (e) {}
        await env.LEDGER.delete('t:' + id); if (t.invite) await env.LEDGER.delete('i:' + t.invite);
      } else {
        const pp = t.people.find(x => x.sub === u.sub), email = pp && pp.email;
        if (pp) { delete pp.sub; delete pp.email; delete pp.joined; await putJ(env, 't:' + id, t); }
        try { const ot = await ownerToken(env, t); await writePeople(env, t, ot); if (!(await revokeRead(ot, t, [email])) && email) { t.revokePend = [...new Set([...(t.revokePend || []), email])]; await putJ(env, 't:' + id, t); } } catch (e) {}
      }
    }
    await env.LEDGER.delete('s:' + await sha(body.session));
    if (u.qt) await env.LEDGER.delete('q:' + u.qt);
    TOKENS.delete(u.sub); await env.LEDGER.delete('a:' + u.sub); await env.LEDGER.delete('u:' + u.sub);
    if (u.rt) { try { await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: await open(env, u.rt) }) }); } catch (e) {} }
    return { ok: true };
  }
  if (a === 'me') return { ok: true, email: u.email, sheet: u.sheet || '', sheetUrl: u.sheet ? 'https://docs.google.com/spreadsheets/d/' + u.sheet + '/edit' : '', quick: u.sheet ? await quickUrl(env, u, origin) : '', backup: u.backup || { on: false, last: '' } };
  if (a === 'quickReset') { if (u.qt) await env.LEDGER.delete('q:' + u.qt); u.qt = ''; return { ok: true, quick: await quickUrl(env, u, origin) }; }
  if (['usLinkStart','usLinkCheck','usUnlink'].includes(a)) return usLink(env, u, body);
  if (['stockSearch','stockQuotes','stockValue','create','use','batch','list','tripShare','tripJoin','tripLeave'].includes(a)) {
    try { env = await quoteAccess(env, u); }
    catch (_) { env = { ...env, LEDGER: env.LEDGER, TGM_KEY:'', usCanLink: tgmAllowed(env,u) }; }
  }
  // 新的測試環境尚未跑過排程，也能在第一次查詢時取得最近交易日的官方行情。
  if (a === 'stockSearch' || a === 'stockQuotes') await seedOfficial(env, body, ctx);
  if (a === 'stockSearch') return await stockSearch(env, body.q);
  if (a === 'stockQuotes') return await stockQuotes(env, body.ids, body.at);
  const token = await accessToken(env, u);
  if (a === 'token') return { ok: true, access_token: token };
  if (a === 'create' || a === 'use') {
    const id = a === 'create' ? await createSheet(token) : str(body.id).trim();
    if (!/^[A-Za-z0-9_-]{20,}$/.test(id)) throw new AppError('bad_sheet');
    if (a === 'use') await checkFormat(token, id);
    const keep = u.sheet; await ensureTabs(token, id, u, env, true);
    // 全部讀取成功才切換；讀失敗就還是連著原本的表
    let m;
    try { ({ m } = await commit(token, id, () => {})); }
    catch (e) { u.sheet = keep; u.tabs = 0; await putJ(env, 'u:' + u.sub, u); throw e; }
    u.sheet = id; await putJ(env, 'u:' + u.sub, u);
    const snap = await recoverySnapshot(env,m,u);
    return { ...snap, quotes: await quoteMeta(env).catch(() => null), sheet: id, sheetUrl: 'https://docs.google.com/spreadsheets/d/' + id + '/edit', quick: await quickUrl(env, u, origin) };
  }
  if (!u.sheet) throw new AppError('no_sheet', 409, '還沒有記帳表');
  if (a !== 'stockValue') await ensureTabs(token, u.sheet, u, env);
  // 逐檔試算：和儲存用同一套規則（價格、手動價、匯率），App 的預覽直接用這個結果
  if (a === 'stockValue') {
    const hs = (Array.isArray(body.holdings) ? body.holdings : []).slice(0, 300), t = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(str(body.at)) && str(body.at) <= new Date(Date.now() + 6e5).toISOString() ? str(body.at) : new Date().toISOString();
    const pc = pxCtx(env), now = new Date().toISOString();
    const ids = hs.map(x => str(x?.id).toUpperCase());
    await warmUs(pc, ids);
    let usd = 0;
    if (ids.some(id => id.startsWith('US:')&&SYM_RE.test(id))) {
      // 有當時有效的官方匯率就完全不讀表。需要帳本匯率時才讀取最新值。
      const f = await fxAt(pc, t), f2 = await fxAt(pc, now);
      if (!f || Date.parse(t)-Date.parse(f.at)>=10*864e5 || !f2 || Date.now()-Date.parse(f2.at)>=10*864e5)
        usd = listRates({ [RATE]: (await readTabs(token, u.sheet, [RATE]))[RATE] }).USD || 0;
    }
    const r = await valueHold(pc, hs, t, t, usd);
    const current = localDate(TZ, Date.parse(t)) === localDate(TZ, Date.now()) ? r : await valueHold(pc, hs, now, t, usd, r.rate);
    return { ok:true, at:t, twd:r.twd, todayTwd:current.twd, status:r.status, miss:r.miss, items:r.items, rate:r.rate, fxSrc:r.fxSrc, usNotice:pc.usNotice || '' };
  }
  if (a === 'tripPeek') {
    const t = await tripByCode(env, body.code);
    const mineN = t.people.some(p => p.sub === u.sub) ? 0 : listSplits({ [SPLIT]: (await readTabs(token, u.sheet, [SPLIT]))[SPLIT] }).filter(x => x.tag === t.tag).length;
    return { ok: true, tag: t.tag, mine: mineN, ownerEmail: t.ownerEmail, member: t.people.some(p => p.sub === u.sub), open: t.people.filter(p => !p.sub).map(p => p.name), taken: t.people.filter(p => p.sub).map(p => p.name) };
  }
  if (['list', 'batch', 'tripShare', 'tripJoin', 'tripLeave'].includes(a)) {
    const ops = Array.isArray(body.ops) ? body.ops : [], rejected = [];
    // 股票資料只進自己的帳本：帶著旅行的股票操作一律拒絕；不認識的操作也不套用
    const KNOWN = ['upsert', 'delete', 'budget', 'account', 'accountDelete', 'accountRename', 'category', 'categoryDelete', 'accountOrder', 'categoryOrder', 'rule', 'ruleDelete', 'split', 'splitDelete', 'members', 'stockSave', 'stockAdjDelete', 'stockAdjRename'];
    for (const op of ops) if (op && (!KNOWN.includes(op.op) || (op.trip && /^stock/.test(op.op)))) rejected.push({ oid: str(op.oid), code: 'bad_op', message: '這個操作不能用' });
    const bad = new Set(rejected.map(x => x.oid)), mine = groupedRenames(ops.filter(op => op && !op.trip && !bad.has(str(op.oid)) && KNOWN.includes(op.op)));
    // 自動記的紀錄 id 尾巴帶著是哪張卡；你在 App 裡幫它選了帳戶，就記住「這張卡 → 這個帳戶」（有變才寫，很少寫）
    let learnt = false;
    for (const op of mine) {
      const id = op && op.op === 'upsert' && op.tx ? str(op.tx.id) : '', acc = op && op.tx ? str(op.tx.acc).trim() : '';
      const m = id.match(/^q[0-9a-z]+_([A-Za-z0-9_-]+)$/);
      if (!m || !acc) continue;
      let key = ''; try { key = new TextDecoder().decode(b64dec(m[1])); } catch (e) {}
      if (!/^(card:|last4:)/.test(key)) continue;
      u.cardMap = u.cardMap || {};
      if (u.cardMap[key] !== acc) { u.cardMap[key] = acc; learnt = true; }
    }
    if (learnt) { const ks = Object.keys(u.cardMap); for (const k of ks.slice(0, Math.max(0, ks.length - 200))) delete u.cardMap[k]; delete u.pend; await putJ(env, 'u:' + u.sub, u); }
    const tripOpsBy = {}, live = {}, fallback = [];
    // 被拒絕的操作不再往下走（不會因為旅行已暫停就落到自己的帳本）
    for (const op of ops) if (op && op.trip && !bad.has(str(op.oid)) && KNOWN.includes(op.op)) (tripOpsBy[op.trip] = tripOpsBy[op.trip] || []).push(op);
    let uDirty = false;
    for (const [id, tops] of Object.entries(tripOpsBy)) {
      const t = (u.trips || []).includes(id) ? await getJ(env, 't:' + id) : null, me = t ? meOf(t, u.sub) : '';
      if (t && me && !t.stopped) { live[id] = tops; continue; }
      for (const op of tops) {
        const { trip, oid, ...o } = op;
        if (t && me) {
          // 發起人暫停中：先存進自己的分帳，並記住這筆要送去哪一趟（只看這個記號，不看名稱）；恢復後自動送過去
          if (o.op === 'split' && o.s && o.s.id) { u.pendTrip = { ...(u.pendTrip || {}), [str(o.s.id)]: id }; fallback.push(o); }
          else if (o.op === 'splitDelete') {
            if (u.pendTrip && u.pendTrip[str(o.id)]) { delete u.pendTrip[str(o.id)]; fallback.push(o); }
            else { u.pendDel = u.pendDel || {}; u.pendDel[id] = [...new Set([...(u.pendDel[id] || []), str(o.id)])]; }   // 共享表裡的那筆：恢復後再刪
          }
          uDirty = true;
        } else if (o.op === 'split' || o.op === 'splitDelete') fallback.push(o);   // 已經不是成員：分帳留在自己的帳（只有分帳操作可以這樣回退）
      }
    }
    // 發起人暫停期間在自己的帳刪掉的分帳，記下來，恢復時不會又從共享表冒出來
    const paused = u.paused || {}, delMark = {};
    // 逐檔儲存：先用伺服器的行情算好那個時間點的市值（App 算的只當預覽）
    const ctxq = pxCtx(env), holdOps = mine.filter(op => op.op === 'stockSave' && op.v && op.v.mode === 'hold' && Array.isArray(op.v.holdings));
    // 帳本的 USD 匯率：只有「今天」的估值、而且央行匯率還沒有時才用
    let usd = 0; try { usd = listRates({ [RATE]: (await readTabs(token, u.sheet, [RATE]))[RATE] }).USD || 0; } catch (e) {}
    for (const op of holdOps) {
      try {
        const v = op.v, at = str(v.at), hs = v.holdings.filter(x => x && SYM_RE.test(str(x.id).toUpperCase())).slice(0,300);
        await warmUs(ctxq, hs.map(x => str(x.id).toUpperCase()));
        // 離線盤點在首次上傳前可能跨日，保留當時確認且日期相符的換算率。
        const saved = Number(v.fx), captured = Date.parse(v.fxAt);
        const useFx = saved > 5 && saved < 100 && Math.abs(Date.parse(at) - captured) < 600000 && captured <= Date.now() + 600000;
        op._val = await valueHold(ctxq, hs, at, at, usd, useFx ? saved : 0);
      }
      catch (e) { throw new AppError('busy', 503, '行情暫時讀不到，等一下會自動再送'); }
    }
    const apply = m => {
      m.applied = [];
      for (const raw of [...mine, ...fallback]) {
        const { oid, ...op } = raw;
        if (op.op === 'splitDelete') { const r = m[SPLIT].find(r => str(r[0]).trim() === str(op.id)), tg = r && str(r[1]).trim(); if (tg && paused[tg]) (delMark[paused[tg]] = delMark[paused[tg]] || new Set()).add(str(op.id)); }
        doOp(m, ['upsert', 'stockSave', 'account', 'accountDelete', 'accountRename'].includes(op.op) ? raw : op);
        if (m.blockAfter) break;   // 後面的紀錄可能依賴新帳戶名稱，不能照寫
      }
      // 舊前端不認識交易待確認草稿，不能以 done 讓它刪除未獲接受的紀錄。
      if (body.supportsTxReview !== true) {
        const stale = m.rejected?.find(r => r.code === 'tx_account_changed');
        if (stale) throw new AppError(stale.code, 409, stale.message);
      }
    };
    // 寫完讀回來確認；另一台裝置剛好同時寫入時，重新讀再套用，不會蓋掉它的紀錄
    let { m } = await commit(token, u.sheet, apply);
    rejected.push(...(m.rejected || []));
    const blocked = new Set();
    if (m.blockAfter) {
      const i = ops.findIndex(x => x && x.oid === m.blockAfter);
      for (const x of ops.slice(i + 1)) if (x && x.oid) {
        blocked.add(x.oid);
        rejected.push({ oid: x.oid, code: 'rename_blocked', message: '改名沒有完成，請確認後續紀錄的帳戶' });
      }
    }
    // 逐檔的估值歷史：有新的開盤、收盤或匯率就補寫（另外一次寫入，不影響上面的紀錄）
    try {
      const st0 = listStock(m), effective = st0.v.filter(v => v.pid === 'main' && v.at <= new Date().toISOString()).at(-1);
      const live = st0.v.filter(v => v.mode === 'hold' && (v.id === effective?.id || st0.val.some(x => x.hid === v.id && x.at > new Date(Date.now() - 60 * 864e5).toISOString())));
      const activeIds = effective?.mode === 'hold' ? (st0.h[effective.id] || []).map(x => x.id) : [];
      await watchUs(ctxq, u.sheet, activeIds);
      await warmUs(ctxq, activeIds);
      if (live.length) await pxWatch(env, ctxq, live.flatMap(v => (st0.h[v.id] || []).map(x => str(x.id).toUpperCase())));
      const vr = await stockBackfill(ctxq, m, usd);
      if (vr.length) m = (await commit(token, u.sheet, m2 => { m2.applied = []; doOp(m2, { op: 'valUpsert', rows: vr }); })).m;
    } catch (e) { if (['ledger_guard','bad_format'].includes(e.code)) throw e; console.log('backfill', e && e.message); }
    for (const [id, set] of Object.entries(delMark)) { u.pausedDel = u.pausedDel || {}; u.pausedDel[id] = [...new Set([...(u.pausedDel[id] || []), ...set])]; uDirty = true; }
    if (uDirty) await putJ(env, 'u:' + u.sub, u);
    for (const [id, tops] of Object.entries(live)) {
      const pending = tops.filter(x => !blocked.has(x.oid));
      if (pending.length) await tripOps(env, u, id, pending.map(({ oid, ownerEmail, ownerSheet, ...o }) => o));
    }
    await reconcileTrips(env, u, m, token);
    /** @type {{joined?:string,renamed?:string,warn?:string}} */ let extra = {};
    if (a === 'tripShare') await tripShare(env, u, token, m, body);
    if (a === 'tripJoin') { const t = await tripJoin(env, u, m, body); extra = { joined: t.tag, renamed: t.renamed || '' }; }
    if (a === 'tripLeave') await tripLeave(env, u, m, body);
    const snap = await withTrips(env, u, await recoverySnapshot(env,m,u));
    await save(token, m);
    if (m.warn) extra.warn = m.warn;
    // 這次確實處理完的操作編號：App 只從待傳清單移除這些
    // done：這次處理完的操作（被拒絕的也算處理完，另外放在 rejected 讓 App 告訴使用者）
    return { ...snap, ...extra, quotes: await quoteMeta(env, ctxq).catch(() => null), done: ops.map(o => o && o.oid).filter(id => id && !blocked.has(id)), rejected };
  }
  if (a === 'prefs') {   // 每月總預算等小設定，存在使用者記錄（不寫進記帳表）
    const pr = { ...(u.prefs || {}) };
    if (body.budget !== undefined) { const b = Math.max(0, Math.round(num(body.budget))); pr.budget = b > 1e10 ? 0 : b; }
    if (body.noTrips !== undefined) pr.noTrips = !!body.noTrips;
    u.prefs = pr;
    await putJ(env, 'u:' + u.sub, u);
    return { ok: true, prefs: u.prefs };
  }
  if (a === 'backup') {
    if (typeof body.on!=='boolean' || (body.sheet!==undefined && body.sheet!==u.sheet)) throw new AppError('switched',409,'帳本已切換，請重新確認。');
    return {ok:true,backup:await updateBackup(env,u,body.on,body.session)};
  }
  throw new AppError('bad_action');
}

async function quick(env, qt, body) {
  const sub = await env.LEDGER.get('q:' + qt);
  if (!sub) throw new AppError('bad_link', 404, '這個自動記帳網址已經失效，請到 App 的捷徑設定教學重新複製');
  const u = await getJ(env, 'u:' + sub);
  if (!u || !u.sheet) throw new AppError('no_sheet', 409, '還沒有記帳表');
  const token = await accessToken(env, u);
  ALIAS.set(u.sheet, aliasOf(u, u.sheet)); if (u.sheetIdsBy && u.sheetIdsBy[u.sheet]) SHEETID.set(u.sheet, u.sheetIdsBy[u.sheet]);
  await ensureTabs(token, u.sheet, u, env);
  // App 剛好同時在同步時，重新讀再記，不會互相蓋掉
  // 捷徑也須通過與 App 相同的完整性檢查。
  const { res } = await commit(token, u.sheet, m => quickAdd(m, body, u));
  // 通知裡有交易序號：記下來，下一則同金額的通知用它判斷是不是同一筆
  if (res && res.ref && res.id) { const cur = await getJ(env, 'u:' + u.sub); if (cur) { const q = cur.qrefs || {}; q[res.id] = res.ref; const ks = Object.keys(q); for (const k of ks.slice(0, Math.max(0, ks.length - 100))) delete q[k]; cur.qrefs = q; await putJ(env, 'u:' + u.sub, cur); } }
  if (res) { delete res.id; delete res.ref; }
  return res;
}

export { runQuotes, zonedISO, valueHold, evalTimes, pxCtx, stockBackfill, evAt };
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = { 'Access-Control-Allow-Origin': env.APP_ORIGIN || '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
    if (env.DEV_ORIGIN && req.headers.get('Origin') === env.DEV_ORIGIN) cors['Access-Control-Allow-Origin'] = env.DEV_ORIGIN;
    const reply = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      if (url.pathname === '/' && req.method === 'GET') return new Response('Maneki Neko 登入伺服器運作中 · 版本 ' + VERSION, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      if (url.pathname === '/auth/poll') {
        const n = url.searchParams.get('n') || '';
        const v = /^[A-Za-z0-9_-]{16,64}$/.test(n) ? await getJ(env, 'n:' + n) : null;
        if (!v) return reply({ ok: false, pending: true });
        await env.LEDGER.delete('n:' + n);
        return reply(v);
      }
      if (req.method !== 'POST') return reply({ ok: false, error: 'not_found' }, 404);
      let body = {};
      try { body = JSON.parse(await req.text() || '{}'); } catch (e) { return reply({ ok: false, error: 'bad_json' }, 400); }
      if (url.pathname === '/auth/exchange') return reply(await exchange(env, body));
      if (url.pathname === '/api') return reply(await api(env, body, url.origin, ctx));
      const qm = url.pathname.match(/^\/quick\/([A-Za-z0-9_-]{16,64})$/);
      if (qm) return reply(await quick(env, qm[1], body));
      return reply({ ok: false, error: 'not_found' }, 404);
    } catch (e) {
      if (e instanceof AppError) return reply({ ok: false, error: e.code, message: e.message !== e.code ? e.message : undefined, sheetTab:e.sheetTab, sheetGid:e.sheetGid, reason:e.reason }, e.status);
      console.log('error', e && e.stack || e);
      return reply({ ok: false, error: 'server', message: '伺服器出錯了，稍後再試' }, 500);
    }
  },
  // 兩個排程：每天 19:00 UTC 備份；每 15 分鐘檢查行情（沒到時間或已經有資料就什麼都不做）
  async scheduled(event, env, ctx) {
    if (event?.cron === '*/15 * * * *') {
      ctx.waitUntil(runQuotes(env).then(rows => rows.forEach(recordMarket)));
    } else if (event?.cron === '0 19 * * *') ctx.waitUntil(runBackups(env));
  }
};

