/**
 * Maneki Neko：Google Sheet 資料 API
 * App：https://money.doublebearstudio.com
 *
 * 第一次使用：
 *   1. 上方函式選 setup，按「執行」，允許存取。
 *      如果下面的 SHEET_ID 是空的，setup 會在你的 Google 雲端硬碟自動建立一份「Maneki Neko」試算表。
 *   2. 在「執行紀錄」複製連線密鑰。
 *   3. 「部署」→「新增部署作業」→ 類型「網頁應用程式」，執行身分：我／誰可以存取：所有人 → 部署，複製網址。
 *   4. 打開 App，在設定裡貼上網址和密鑰。
 */
const SHEET_ID = '';   // 已經有試算表就填它的 ID；留空的話 setup 會自動建立
const TX_SHEET = '紀錄';
const BUDGET_SHEET = '預算';
const RATE_SHEET = '匯率';
const CAT_SHEET = '分類';
const RULE_SHEET = '固定收支';
const SPLIT_SHEET = '分帳';
const MEMBER_SHEET = '旅伴';
const SPLIT_HEAD = ['id', '旅行／專案', '日期', '項目', '金額', '幣別', '匯率（對台幣）', '付款人', '分給', '各自金額', '類型', '建立時間'];
const MEMBER_HEAD = ['旅行／專案', '旅伴'];
const RULE_HEAD = ['id', '類型', '金額', '分類', '帳戶／轉出', '轉入', '每月幾號', '備註', '已記到', '暫停'];
const TZ = 'Asia/Taipei';
const KIND_TO = { out: '支出', in: '收入', xfer: '轉帳' };
const KIND_FROM = { '支出': 'out', '收入': 'in', '轉帳': 'xfer', out: 'out', in: 'in', xfer: 'xfer' };
const COLS = 15;
const FORMATS = [['@', '@', '@', '#,##0.##;-#,##0.##', '@', '@', '@', '#,##0.##', '@', '0', '@', '0.0000', '#,##0.##', '@', '0']];
const ACC_COLS = 14;
const ACC_HEAD = ['帳戶名稱', '每月預算', '類型', '顏色', '圖示', '幣別', '期初餘額', '結帳日', '繳款日', '扣款帳戶', '自動記帳關鍵字', '年利率%', '每月還款', '貸款已記到'];
const CUR_RE = /^[A-Z]{3}$/;
const ICON_RE = /^[a-z0-9-]{1,20}$/;
const IMG_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/* ---------- 設定 ---------- */

/** 第一次執行：建立（或連上）試算表、產生連線密鑰 */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('SHEET_ID') || SHEET_ID;
  let ss;
  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create('Maneki Neko 記帳');
    ss.setSpreadsheetLocale('zh_TW');
    ss.setSpreadsheetTimeZone(TZ);
    id = ss.getId();
  }
  props.setProperty('SHEET_ID', id);
  ensureTabs_(ss);
  let key = props.getProperty('KEY');
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    props.setProperty('KEY', key);
  }
  Logger.log('試算表：' + ss.getUrl());
  Logger.log('你的連線密鑰（貼到記帳 App 的設定裡）：' + key);
}

/** 想換一組新密鑰時執行，舊的會立即失效 */
function resetKey() {
  PropertiesService.getScriptProperties().deleteProperty('KEY');
  setup();
}

function ss_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID') || SHEET_ID;
  if (!id) throw new Error('請先在 Apps Script 執行 setup');
  return SpreadsheetApp.openById(id);
}
function sheet_(name) { return ss_().getSheetByName(name); }

/** 缺少的分頁自動補上，已有的分頁不動 */
function ensureTabs_(ss) {
  const head = function (sh, values) {
    sh.getRange(1, 1, 1, values.length).setValues([values]).setFontWeight('bold').setBackground('#bfe3ee');
    sh.setFrozenRows(1);
  };
  let sh = ss.getSheetByName(TX_SHEET);
  if (!sh) {
    sh = ss.getSheets().length === 1 && ss.getSheets()[0].getLastRow() === 0 ? ss.getSheets()[0].setName(TX_SHEET) : ss.insertSheet(TX_SHEET);
    if (sh.getMaxColumns() < COLS) sh.insertColumnsAfter(sh.getMaxColumns(), COLS - sh.getMaxColumns());
    head(sh, ['id', '類型', '日期', '金額', '分類', '付款方式／轉出', '轉入', '手續費', '店家／備註', '建立時間', '幣別', '匯率（對台幣）', '轉入金額', '待確認', '對方分攤%']);
    sh.getRange(2, 1, sh.getMaxRows() - 1, COLS).setNumberFormats(Array(sh.getMaxRows() - 1).fill(FORMATS[0]));
  }
  sh = ss.getSheetByName(BUDGET_SHEET);
  if (!sh) {
    sh = ss.insertSheet(BUDGET_SHEET);
    head(sh, ACC_HEAD);
    sh.getRange(2, 1, 3, 6).setValues([
      ['現金', '', '現金・電子支付', '', '', 'TWD'],
      ['我的銀行', '', '銀行帳戶', '', '', 'TWD'],
      ['我的信用卡', '', '信用卡', '', '', 'TWD']]);
  }
  sh = ss.getSheetByName(CAT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CAT_SHEET);
    head(sh, ['分類名稱', '類型', '圖示', '每月預算']);
    const cats = [['餐飲', '支出', 'meal'], ['交通', '支出', 'bus'], ['購物', '支出', 'bag'], ['居家', '支出', 'home'], ['娛樂', '支出', 'game'],
      ['旅遊', '支出', 'plane'], ['訂閱', '支出', 'repeat'], ['醫療', '支出', 'med'], ['其他', '支出', 'dots'],
      ['薪資', '收入', 'briefcase'], ['獎金', '收入', 'gift'], ['投資', '收入', 'chart'], ['其他收入', '收入', 'coin']];
    sh.getRange(2, 1, cats.length, 3).setNumberFormat('@').setValues(cats);
  }
  if (!ss.getSheetByName(RULE_SHEET)) head(ss.insertSheet(RULE_SHEET), RULE_HEAD);
  sh = ss.getSheetByName(RATE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(RATE_SHEET);
    head(sh, ['幣別', '1 單位換台幣', '名稱']);
    const cur = [['USD', '美元'], ['JPY', '日圓'], ['EUR', '歐元'], ['CNY', '人民幣'], ['HKD', '港幣'], ['GBP', '英鎊'],
      ['AUD', '澳幣'], ['KRW', '韓元'], ['SGD', '新加坡幣'], ['CAD', '加幣'], ['THB', '泰銖']];
    sh.getRange(2, 1, cur.length, 3).setValues(cur.map(function (c, i) {
      return [c[0], '=GOOGLEFINANCE("CURRENCY:"&A' + (i + 2) + '&"TWD")', c[1]];
    }));
    sh.getRange(2, 2, cur.length, 1).setNumberFormat('0.0000');
  }
}

/* ---------- API ---------- */

function doGet() {
  return ContentService.createTextOutput('Maneki Neko API 運作中');
}

function doPost(e) {
  let p = {};
  try { p = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'bad_json' }); }
  try {
    const key = PropertiesService.getScriptProperties().getProperty('KEY');
    if (!key || p.key !== key) return out_({ ok: false, error: 'auth' });
    if (p.action === 'list') return out_(snapshot_());
    if (p.action === 'quick') {
      const lock = LockService.getScriptLock();
      lock.waitLock(20000);
      try { return out_(quickAdd_(p)); } finally { lock.releaseLock(); }
    }
    if (p.action === 'backup') { setBackup_(!!p.on); return out_(snapshot_()); }
    if (p.action === 'batch') {
      const lock = LockService.getScriptLock();
      lock.waitLock(20000);
      try {
        (p.ops || []).forEach(function (op) {
          if (op.op === 'upsert') upsert_(op.tx);
          else if (op.op === 'delete') del_(op.id);
          else if (op.op === 'budget') upsertAccount_({ name: op.acc, budget: op.amount === undefined ? 0 : op.amount });
          else if (op.op === 'account') upsertAccount_(op);
          else if (op.op === 'accountDelete') deleteAccount_(op.name);
          else if (op.op === 'category') upsertCategory_(op.name, op.kind, op.icon, op.budget);
          else if (op.op === 'categoryDelete') deleteCategory_(op.name, op.kind);
          else if (op.op === 'accountOrder') reorder_(sheet_(BUDGET_SHEET), op.names, function (r) { return String(r[0]).trim(); });
          else if (op.op === 'categoryOrder') reorder_(sheet_(CAT_SHEET), op.keys, function (r) { return (String(r[1]).trim() === '收入' ? 'in' : 'out') + ':' + String(r[0]).trim(); });
          else if (op.op === 'rule') upsertRule_(op.rule);
          else if (op.op === 'ruleDelete') deleteRule_(op.id);
          else if (op.op === 'split') upsertSplit_(op.s);
          else if (op.op === 'splitDelete') deleteSplit_(op.id);
          else if (op.op === 'members') setMembers_(op.tag, op.names);
        });
      } finally { lock.releaseLock(); }
      return out_(snapshot_());
    }
    return out_({ ok: false, error: 'action' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  }
}

function snapshot_() {
  const props = PropertiesService.getScriptProperties();
  return { ok: true, tx: listTx_(), accounts: listAccounts_(), rates: listRates_(), categories: listCategories_(), rules: listRules_(), splits: listSplits_(), members: listMembers_(),
    backup: { on: props.getProperty('BACKUP') === 'on', last: props.getProperty('BACKUP_LAST') || '' } };
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function dateStr_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  const s = String(v || '').trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : s;
}
function num_(v) {
  const n = Number(String(v === undefined || v === null ? '' : v).replace(/[,\s$]/g, ''));
  return isFinite(n) ? n : 0;
}
function day_(v) { const n = Math.round(num_(v)); return n >= 1 && n <= 31 ? n : 0; }

/* ---------- 分頁「紀錄」 ---------- */

function listTx_() {
  const sh = sheet_(TX_SHEET);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const cols = Math.min(COLS, sh.getMaxColumns());
  const rows = sh.getRange(2, 1, last - 1, cols).getValues();
  const res = [];
  rows.forEach(function (r, i) {
    if (!r[1] && !r[3]) return; // 空白列
    let id = String(r[0] || '').trim();
    if (!id) { // 在試算表手動加的列：補上 id
      id = 's' + Date.now().toString(36) + i;
      sh.getRange(i + 2, 1).setNumberFormat('@').setValue(id);
    }
    res.push({
      id: id,
      kind: KIND_FROM[String(r[1]).trim()] || 'out',
      date: dateStr_(r[2]),
      amt: num_(r[3]),
      cat: String(r[4] || ''),
      acc: String(r[5] || ''),
      to: String(r[6] || ''),
      fee: num_(r[7]),
      note: String(r[8] || ''),
      ts: num_(r[9]),
      cur: CUR_RE.test(String(r[10] || '').trim()) ? String(r[10]).trim() : 'TWD',
      rate: num_(r[11]) > 0 ? num_(r[11]) : 1,
      toAmt: num_(r[12]),
      review: r[13] === true || String(r[13]).toUpperCase() === 'TRUE',
      split: Math.max(0, Math.min(100, num_(r[14])))
    });
  });
  return res;
}

function findRow_(sh, id) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return -1;
}

function upsert_(t) {
  if (!t || !t.id) return;
  const sh = sheet_(TX_SHEET);
  const kind = KIND_FROM[t.kind] || 'out';
  const row = [
    String(t.id), KIND_TO[kind], dateStr_(t.date), num_(t.amt), String(t.cat || ''),
    String(t.acc || ''), kind === 'xfer' ? String(t.to || '') : '', kind === 'xfer' ? num_(t.fee) : '',
    String(t.note || ''), num_(t.ts) || Date.now(),
    CUR_RE.test(String(t.cur || '')) ? String(t.cur) : 'TWD',
    num_(t.rate) > 0 ? num_(t.rate) : 1,
    kind === 'xfer' && num_(t.toAmt) ? num_(t.toAmt) : '',
    t.review ? 'TRUE' : '',
    kind === 'out' && num_(t.split) > 0 ? Math.min(100, num_(t.split)) : ''
  ];
  let r = findRow_(sh, t.id);
  if (r < 0) {
    r = sh.getLastRow() + 1;
    if (r > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 200);
  }
  if (sh.getMaxColumns() < COLS) sh.insertColumnsAfter(sh.getMaxColumns(), COLS - sh.getMaxColumns());
  const range = sh.getRange(r, 1, 1, COLS);
  range.setNumberFormats(FORMATS);
  range.setValues([row]);
}

function del_(id) {
  const sh = sheet_(TX_SHEET);
  const r = findRow_(sh, id);
  if (r > 0) sh.deleteRow(r);
}

/* ---------- 分頁「預算」＝帳戶清單 ----------
 * A 帳戶名稱、B 每月預算、C 類型、D 顏色、E 圖示、F 幣別、G 期初餘額、H 結帳日、I 繳款日、J 扣款帳戶、K 自動記帳關鍵字 */

function findAccountRow_(sh, name) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const names = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < names.length; i++) if (String(names[i][0]).trim() === name) return i + 2;
  return -1;
}

function listAccounts_() {
  const sh = sheet_(BUDGET_SHEET);
  const last = sh.getLastRow();
  if (last < 2) return [];
  const res = [];
  const cols = Math.min(ACC_COLS, sh.getMaxColumns());
  sh.getRange(2, 1, last - 1, cols).getValues().forEach(function (r) {
    const name = String(r[0] || '').trim();
    if (!name) return;
    const img = String(r[4] || '');
    res.push({
      name: name,
      budget: Math.max(0, num_(r[1])),
      group: String(r[2] || '').trim() || '其他',
      color: COLOR_RE.test(String(r[3] || '').trim()) ? String(r[3]).trim() : '',
      img: IMG_RE.test(img) ? img : '',
      currency: CUR_RE.test(String(r[5] || '').trim()) ? String(r[5]).trim() : 'TWD',
      opening: num_(r[6]),
      stmtDay: day_(r[7]),
      dueDay: day_(r[8]),
      payFrom: String(r[9] || '').trim(),
      keys: String(r[10] || '').trim(),
      rate: Math.max(0, num_(r[11])),
      loanPay: Math.max(0, num_(r[12])),
      loanDone: ym_(r[13])
    });
  });
  return res;
}

/** a = { name, group?, budget?, color?, img?, currency?, opening?, stmtDay?, dueDay?, payFrom?, keys?, rate?, loanPay?, loanDone? }；沒給的欄位不動 */
function upsertAccount_(a) {
  const name = String(a.name || '').trim();
  if (!name) return;
  const sh = sheet_(BUDGET_SHEET);
  if (sh.getMaxColumns() < ACC_COLS) sh.insertColumnsAfter(sh.getMaxColumns(), ACC_COLS - sh.getMaxColumns());
  let r = findAccountRow_(sh, name);
  if (r < 0) {
    r = sh.getLastRow() + 1;
    if (r > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 20);
    sh.getRange(r, 1).setNumberFormat('@').setValue(name);
  }
  const has = function (k) { return a[k] !== undefined && a[k] !== null; };
  const text = function (col, v) { sh.getRange(r, col).setNumberFormat('@').setValue(v); };
  if (a.group) text(3, String(a.group));
  if (has('budget')) sh.getRange(r, 2).setValue(Math.max(0, Math.round(num_(a.budget))) || '');
  if (has('color')) text(4, COLOR_RE.test(String(a.color)) ? String(a.color) : '');
  if (has('img')) { const img = String(a.img); text(5, IMG_RE.test(img) && img.length < 45000 ? img : ''); }
  if (has('currency')) text(6, CUR_RE.test(String(a.currency)) ? String(a.currency) : 'TWD');
  if (has('opening')) sh.getRange(r, 7).setValue(Math.round(num_(a.opening) * 100) / 100);
  if (has('stmtDay')) sh.getRange(r, 8).setValue(day_(a.stmtDay) || '');
  if (has('dueDay')) sh.getRange(r, 9).setValue(day_(a.dueDay) || '');
  if (has('payFrom')) text(10, String(a.payFrom).trim());
  if (has('keys')) text(11, String(a.keys).trim());
  if (has('rate') || has('loanPay') || has('loanDone')) {
    const h = sh.getRange(1, 12, 1, 3);
    if (!String(h.getValues()[0][0] || '').trim()) h.setValues([ACC_HEAD.slice(11)]);
  }
  if (has('rate')) sh.getRange(r, 12).setValue(Math.max(0, num_(a.rate)) || '');
  if (has('loanPay')) sh.getRange(r, 13).setValue(Math.max(0, Math.round(num_(a.loanPay) * 100) / 100) || '');
  if (has('loanDone')) text(14, ym_(a.loanDone));
}

/** 'yyyy-MM' 文字或日期 → 'yyyy-MM'，其他回傳 '' */
function ym_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM');
  const s = String(v || '').trim();
  return /^\d{4}-\d{2}$/.test(s) ? s : '';
}

function deleteAccount_(name) {
  const sh = sheet_(BUDGET_SHEET);
  const r = findAccountRow_(sh, String(name || '').trim());
  if (r > 0) sh.deleteRow(r);
}

/* ---------- 分頁「匯率」：A 幣別代碼、B 1 單位換多少台幣（GOOGLEFINANCE 自動更新） ---------- */

function listRates_() {
  const res = { TWD: 1 };
  const sh = sheet_(RATE_SHEET);
  if (!sh) return res;
  const last = sh.getLastRow();
  if (last < 2) return res;
  sh.getRange(2, 1, last - 1, 2).getValues().forEach(function (r) {
    const c = String(r[0] || '').trim().toUpperCase(), v = Number(r[1]);
    if (CUR_RE.test(c) && isFinite(v) && v > 0) res[c] = v;
  });
  return res;
}

/* ---------- 分頁「分類」：A 分類名稱、B 類型（支出／收入）、C 圖示代碼 ---------- */

function listCategories_() {
  const sh = sheet_(CAT_SHEET);
  if (!sh) return null;
  const last = sh.getLastRow();
  if (last < 2) return [];
  const res = [];
  sh.getRange(2, 1, last - 1, Math.min(4, sh.getMaxColumns())).getValues().forEach(function (r) {
    const name = String(r[0] || '').trim();
    if (!name) return;
    const icon = String(r[2] || '').trim();
    res.push({ name: name, kind: String(r[1]).trim() === '收入' ? 'in' : 'out', icon: ICON_RE.test(icon) ? icon : 'tag', budget: Math.max(0, num_(r[3])) });
  });
  return res;
}

function findCategoryRow_(sh, name, kind) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const rows = sh.getRange(2, 1, last - 1, 2).getValues();
  const k = kind === 'in' ? '收入' : '支出';
  for (let i = 0; i < rows.length; i++) if (String(rows[i][0]).trim() === name && String(rows[i][1]).trim() === k) return i + 2;
  return -1;
}

function upsertCategory_(name, kind, icon, budget) {
  name = String(name || '').trim();
  if (!name) return;
  const sh = sheet_(CAT_SHEET);
  if (!sh) return;
  let r = findCategoryRow_(sh, name, kind);
  if (r < 0) {
    r = sh.getLastRow() + 1;
    if (r > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 20);
    sh.getRange(r, 1, 1, 2).setNumberFormat('@').setValues([[name, kind === 'in' ? '收入' : '支出']]);
  }
  if (icon !== undefined && icon !== null) sh.getRange(r, 3).setNumberFormat('@').setValue(ICON_RE.test(String(icon)) ? String(icon) : 'tag');
  if (budget !== undefined && budget !== null) {
    if (sh.getMaxColumns() < 4) sh.insertColumnsAfter(sh.getMaxColumns(), 4 - sh.getMaxColumns());
    if (!sh.getRange(1, 4).getValue()) sh.getRange(1, 4).setValue('每月預算');
    sh.getRange(r, 4).setValue(Math.max(0, Math.round(num_(budget))) || '');
  }
}

function deleteCategory_(name, kind) {
  const sh = sheet_(CAT_SHEET);
  if (!sh) return;
  const r = findCategoryRow_(sh, String(name || '').trim(), kind);
  if (r > 0) sh.deleteRow(r);
}

/* ---------- 排序：依 App 傳來的順序重排資料列（沒列到的留在最後） ---------- */

function reorder_(sh, order, keyOf) {
  if (!sh || !Array.isArray(order)) return;
  const last = sh.getLastRow();
  if (last < 3) return;
  const cols = sh.getLastColumn();
  const range = sh.getRange(2, 1, last - 1, cols);
  const rows = range.getValues();
  const pos = {};
  order.forEach(function (k, i) { pos[String(k)] = i; });
  const keyed = rows.map(function (r, i) { const k = keyOf(r); return { r: r, p: k in pos ? pos[k] : 1e6 + i }; });
  keyed.sort(function (a, b) { return a.p - b.p; });
  range.setValues(keyed.map(function (x) { return x.r; }));
}

/* ---------- 分頁「固定收支」：每月自動記一筆 ----------
 * A id、B 類型、C 金額、D 分類、E 帳戶／轉出、F 轉入、G 每月幾號、H 備註、I 已記到（YYYY-MM）、J 暫停 */

function ruleSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(RULE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(RULE_SHEET);
    sh.getRange(1, 1, 1, RULE_HEAD.length).setValues([RULE_HEAD]).setFontWeight('bold').setBackground('#bfe3ee');
    sh.setFrozenRows(1);
  }
  return sh;
}

function listRules_() {
  const sh = sheet_(RULE_SHEET);
  if (!sh) return [];
  const last = sh.getLastRow();
  if (last < 2) return [];
  const res = [];
  sh.getRange(2, 1, last - 1, RULE_HEAD.length).getValues().forEach(function (r) {
    const id = String(r[0] || '').trim();
    if (!id) return;
    const done = r[8] instanceof Date ? Utilities.formatDate(r[8], TZ, 'yyyy-MM') : String(r[8] || '').trim();
    res.push({ id: id, kind: KIND_FROM[String(r[1]).trim()] || 'out', amt: num_(r[2]), cat: String(r[3] || ''), acc: String(r[4] || ''),
      to: String(r[5] || ''), day: day_(r[6]) || 1, note: String(r[7] || ''), done: /^\d{4}-\d{2}$/.test(done) ? done : '',
      paused: r[9] === true || String(r[9]).toUpperCase() === 'TRUE' });
  });
  return res;
}

function upsertRule_(u) {
  if (!u || !u.id) return;
  const sh = ruleSheet_();
  const kind = KIND_FROM[u.kind] || 'out';
  const row = [String(u.id), KIND_TO[kind], num_(u.amt), String(u.cat || ''), String(u.acc || ''), kind === 'xfer' ? String(u.to || '') : '',
    day_(u.day) || 1, String(u.note || ''), /^\d{4}-\d{2}$/.test(String(u.done || '')) ? String(u.done) : '', u.paused ? true : ''];
  let r = findRow_(sh, u.id);
  if (r < 0) {
    r = sh.getLastRow() + 1;
    if (r > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 20);
  }
  sh.getRange(r, 1, 1, RULE_HEAD.length).setNumberFormats([['@', '@', '#,##0.##', '@', '@', '@', '0', '@', '@', '@']]).setValues([row]);
}

function deleteRule_(id) {
  const sh = sheet_(RULE_SHEET);
  if (!sh) return;
  const r = findRow_(sh, id);
  if (r > 0) sh.deleteRow(r);
}

/* ---------- 分頁「分帳」「旅伴」：和旅伴分開算的共同花費，不算進個人帳 ---------- */

function tabWith_(name, head, color) {
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground(color);
    sh.setFrozenRows(1);
  }
  return sh;
}

function names_(v) {
  return String(v || '').split(/[,，、]/).map(function (x) { return x.trim(); }).filter(function (x) { return x; });
}

function listSplits_() {
  const sh = sheet_(SPLIT_SHEET);
  if (!sh) return [];
  const last = sh.getLastRow();
  if (last < 2) return [];
  const res = [];
  sh.getRange(2, 1, last - 1, SPLIT_HEAD.length).getValues().forEach(function (r) {
    const id = String(r[0] || '').trim();
    if (!id) return;
    let shares = null;
    try { const o = JSON.parse(String(r[9] || '')); if (o && typeof o === 'object') shares = o; } catch (err) {}
    const cur = CUR_RE.test(String(r[5] || '').trim()) ? String(r[5]).trim() : 'TWD';
    res.push({ id: id, tag: String(r[1] || '').trim(), date: dateStr_(r[2]), item: String(r[3] || ''), amt: num_(r[4]), cur: cur,
      rate: cur === 'TWD' ? 1 : (num_(r[6]) || 0), payer: String(r[7] || '').trim(), among: names_(r[8]), shares: shares,
      kind: String(r[10] || '').trim() === '還款' ? 'settle' : 'exp', ts: num_(r[11]) });
  });
  return res;
}

function upsertSplit_(x) {
  if (!x || !x.id || !String(x.tag || '').trim()) return;
  const sh = tabWith_(SPLIT_SHEET, SPLIT_HEAD, '#f5dfe1');
  const cur = CUR_RE.test(String(x.cur || '')) ? String(x.cur) : 'TWD';
  const row = [String(x.id), String(x.tag).trim(), dateStr_(x.date), String(x.item || ''), num_(x.amt), cur, cur === 'TWD' ? 1 : num_(x.rate),
    String(x.payer || '').trim(), (x.among || []).map(String).join(','), x.shares ? JSON.stringify(x.shares) : '',
    x.kind === 'settle' ? '還款' : '花費', num_(x.ts) || Date.now()];
  let r = findRow_(sh, x.id);
  if (r < 0) {
    r = sh.getLastRow() + 1;
    if (r > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 20);
  }
  sh.getRange(r, 1, 1, SPLIT_HEAD.length).setNumberFormats([['@', '@', '@', '@', '#,##0.##', '@', '0.####', '@', '@', '@', '@', '0']]).setValues([row]);
}

function deleteSplit_(id) {
  const sh = sheet_(SPLIT_SHEET);
  if (!sh) return;
  const r = findRow_(sh, id);
  if (r > 0) sh.deleteRow(r);
}

function listMembers_() {
  const sh = sheet_(MEMBER_SHEET);
  const res = {};
  if (!sh || sh.getLastRow() < 2) return res;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) {
    const tag = String(r[0] || '').trim();
    if (tag) res[tag] = names_(r[1]);
  });
  return res;
}

/** names 空白＝刪掉這個旅行的旅伴設定 */
function setMembers_(tag, names) {
  tag = String(tag || '').trim();
  if (!tag) return;
  const sh = tabWith_(MEMBER_SHEET, MEMBER_HEAD, '#f5dfe1');
  const list = (names || []).map(String).map(function (x) { return x.trim(); }).filter(function (x) { return x; });
  let r = findRow_(sh, tag);
  if (!list.length) { if (r > 0) sh.deleteRow(r); return; }
  if (r < 0) {
    r = sh.getLastRow() + 1;
    if (r > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 20);
  }
  sh.getRange(r, 1, 1, 2).setNumberFormat('@').setValues([[tag, list.join(',')]]);
}

/* ---------- 自動記帳（iPhone 捷徑呼叫） ----------
 * 傳入 { action:'quick', key, amount?, merchant?, card?, text? }
 * amount 可以是數字或「NT$1,234」這種文字；沒有 amount 時從 text 裡找金額。
 * 用帳戶名稱和「自動記帳關鍵字」比對 card 和 text 來決定帳戶；分類沿用同一店家上次的分類。
 * 記進來的紀錄標成「待確認」，在 App 裡確認。 */
function parseAmount_(v) {
  if (typeof v === 'number') return v;
  const s = String(v || '').replace(/,/g, '');
  const m = s.match(/(?:NT\$|TWD|\$|新台幣|台幣|金額[:：]?)\s*(\d+(?:\.\d+)?)/i) || s.match(/(\d+(?:\.\d+)?)\s*元/) || s.match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : 0;
}

function quickAdd_(p) {
  const text = String(p.text || '');
  const card = String(p.card || '');
  const amt = parseAmount_(p.amount !== undefined && p.amount !== '' ? p.amount : text);
  if (!(amt > 0)) return { ok: false, error: 'no_amount', message: '沒有找到金額，這筆沒有記' };
  const accounts = listAccounts_();
  const hay = (card + ' ' + text).toLowerCase();
  // 先比對「自動記帳關鍵字」（例如卡號末四碼），再比對帳戶名稱；提到信用卡時優先找信用卡
  const hit = function (list) { return list.filter(function (k) { return k && k.length >= 2 && hay.indexOf(k.toLowerCase()) >= 0; }).length > 0; };
  const byKey = accounts.filter(function (a) { return hit(String(a.keys || '').split(/[,，、\s]+/)); });
  const byName = accounts.filter(function (a) { return hit([a.name]); });
  const pick = function (list) { if (!list.length) return ''; const cards = list.filter(function (a) { return a.group === '信用卡'; }); return (/信用卡|刷卡|card/i.test(hay) && cards.length ? cards[0] : list[0]).name; };
  const acc = pick(byKey) || pick(byName);
  let merchant = String(p.merchant || '').trim();
  if (!merchant && text) {
    const m = text.match(/(?:特店|商店|店家|商戶|消費地點|消費商店)(?:名稱)?[:：\s]*([^\s,，。\n]{2,30})/) || text.match(/於([^\d\s,，。\n][^\s,，。\n]{1,20}?)(?:消費|刷卡)/);
    merchant = m ? m[1] : '';
  }
  const all = listTx_();
  let cat = '其他';
  for (let i = all.length - 1; i >= 0; i--) {
    if (merchant && all[i].kind === 'out' && all[i].note === merchant && all[i].cat) { cat = all[i].cat; break; }
  }
  const today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const now = Date.now();
  const dup = all.some(function (t) {
    return t.kind === 'out' && t.date === today && Math.abs(t.amt - amt) < 0.005 && (!acc || t.acc === acc) && now - t.ts < 15 * 60 * 1000;
  });
  if (dup) return { ok: true, skipped: 'duplicate', message: '這筆剛剛記過了，沒有重複記' };
  const cur = (accounts.filter(function (a) { return a.name === acc; })[0] || {}).currency || 'TWD';
  const rates = listRates_();
  const tx = { id: 'q' + now.toString(36), kind: 'out', date: today, amt: amt, cat: cat, acc: acc, note: merchant || text.slice(0, 30),
    ts: now, cur: cur, rate: cur === 'TWD' ? 1 : (rates[cur] || 1), review: true };
  upsert_(tx);
  return { ok: true, added: { amount: amt, account: acc || '（未辨識）', category: cat, note: tx.note },
    message: '已記帳 ' + (cur === 'TWD' ? '$' : cur + ' ') + amt + (tx.note ? '・' + tx.note : '') + '（' + (acc || '帳戶待選') + '，到 App 確認）' };
}

/* ---------- 每月自動備份：在雲端硬碟「Maneki Neko 備份」資料夾複製一份，保留最近 12 份 ---------- */
function setBackup_(on) {
  const props = PropertiesService.getScriptProperties();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'monthlyBackup') ScriptApp.deleteTrigger(t); });
  if (on) {
    ScriptApp.newTrigger('monthlyBackup').timeBased().onMonthDay(1).atHour(3).inTimezone(TZ).create();
    props.setProperty('BACKUP', 'on');
    monthlyBackup();
  } else {
    props.setProperty('BACKUP', 'off');
  }
}

function monthlyBackup() {
  const ss = ss_();
  const it = DriveApp.getFoldersByName('Maneki Neko 備份');
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder('Maneki Neko 備份');
  const stamp = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  DriveApp.getFileById(ss.getId()).makeCopy('Maneki Neko 備份 ' + stamp, folder);
  const files = [];
  const fi = folder.getFiles();
  while (fi.hasNext()) { const f = fi.next(); if (f.getName().indexOf('Maneki Neko 備份') === 0) files.push(f); }
  files.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
  files.slice(12).forEach(function (f) { f.setTrashed(true); });
  PropertiesService.getScriptProperties().setProperty('BACKUP_LAST', stamp);
}
