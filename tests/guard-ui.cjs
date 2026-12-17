// Run with node tests/guard-ui.cjs. Chrome and Playwright are required.
// All app, Sheets, and quote requests are intercepted. No server or Google account.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const origin = 'http://localhost:38539';
const sheet = 'demo_book_guard_00000000000001';
const other = 'demo_book_guard_00000000000002';
const sheetUrl = id => 'https://docs.google.com/spreadsheets/d/' + id + '/edit';
const cfg = { g:1, email:'tester@example.invalid', sheet, sheetUrl:sheetUrl(sheet), quick:'demo', token:'mock' };
const at = '2026-12-17T07:00:00.000Z';
const fixture = {
  ok:true, sheet, sheetUrl:sheetUrl(sheet), quick:'demo',
  accounts:[{name:'銀行', currency:'TWD', group:'銀行帳戶', opening:10000}],
  categories:[{name:'餐飲', kind:'out', icon:'meal', color:0}],
  tx:[{id:'expense', kind:'out', date:'2026-12-17', amt:555, acc:'銀行', cur:'TWD', cat:'餐飲'}],
  features:['stock1', 'stock2', 'accountRename'], rates:{TWD:1}, prefs:{noTrips:true},
  stock:{
    v:[{id:'s1', pid:'main', at, mode:'hold', twd:14848.81, status:'完整'}],
    h:{s1:[{id:'TW:2330', shares:'2'}, {id:'US:AAPL', shares:'1'}]},
    val:[{hid:'s1', pid:'main', at, twd:14848.81, status:'完整'}],
    adj:[{id:'split', vid:'s1', date:'2026-12-17', acc:'銀行', amt:-3000, cur:'TWD', kind:'split'}],
    head:{main:'s1'}
  }
};
const secondBook = {...fixture, sheet:other, sheetUrl:sheetUrl(other), tx:[],
  stock:{v:[], h:{}, val:[], adj:[], head:{}}};
const reason = '「持股明細」少了 1 筆資料，請核對試算表。';
const net = '$21,294';

async function sandbox(browser, initial='ok') {
  const ctx = await browser.newContext({serviceWorkers:'block', timezoneId:'Asia/Taipei',
    isMobile:true, hasTouch:true, viewport:{width:375, height:812}});
  const db = structuredClone(fixture), requests = [], errors = [];
  const state = {mode:initial, requests, ctx};
  await ctx.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== origin) return route.abort();
    if (u.pathname === '/' || u.pathname === '/index.html') return route.fulfill({contentType:'text/html', body:html});
    if (u.pathname === '/config.js') return route.fulfill({contentType:'application/javascript',
      body:"window.LEDGER_CONFIG={api:location.origin,clientId:'mock'}"});
    if (u.pathname !== '/api') return route.abort();
    const {action, sheet:id, ops=[]} = req.postDataJSON();
    requests.push({action, sheet:id, ops});
    if (id === other && action === 'list') return route.fulfill({json:secondBook});
    if (id !== sheet || !['list','batch'].includes(action)) {
      errors.push('Unexpected request ' + action + ' ' + id);
      return route.abort();
    }
    if (state.mode === 'offline') return route.abort('internetdisconnected');
    if (state.mode === 'partial') return route.fulfill({json:{ok:true, tx:[], accounts:[]}});
    if (state.mode === 'wrongBook') return route.fulfill({json:secondBook});
    if (state.mode === 'malformedAck') return route.fulfill({json:{...db,done:state.ack}});
    if (state.mode !== 'ok' && !(state.mode === 'batchOnly' && action === 'list')) {
      // Neither a forged acknowledgement nor a partial response may replace trusted data.
      return route.fulfill({status:409,json:{ok:false, error:state.mode==='bad_format'?'bad_format':'ledger_guard',
        message:reason, sheetTab:'持股明細', sheetGid:0, done:ops.map(op=>op.oid), accounts:[], tx:[], stock:secondBook.stock}});
    }
    for (const op of ops) {
      if (op.op !== 'upsert') errors.push('Unexpected operation ' + op.op);
      else if (!db.tx.some(t=>t.id===op.tx.id)) db.tx.push(op.tx);
    }
    return route.fulfill({json:{...db, done:ops.map(op=>op.oid), rejected:[]}});
  });
  await ctx.addInitScript(c => {
    if (!localStorage.getItem('ledger.cfg')) {
      localStorage.setItem('ledger.cfg', JSON.stringify(c));
      localStorage.setItem('ledger.onbDone','true');
    }
  }, cfg);
  state.tab = async () => {
    const p = await ctx.newPage();
    p.setDefaultTimeout(4000);
    p.on('pageerror', e => errors.push(e.message));
    await p.clock.install({time:new Date('2026-12-17T09:10:00.000Z')});
    await p.goto(origin+'/#budget');
    await p.addStyleTag({content:'*{transition:none!important;animation:none!important}'});
    return p;
  };
  state.finish = async () => {
    await ctx.close();
    assert.deepEqual(errors, []);
  };
  return state;
}

const amount = p => p.locator('#nw').innerText();
const pendingOps = p => p.evaluate(() => pending());
const cache = p => p.evaluate(() => JSON.parse(localStorage.getItem('ledger.cache')));
const guard = p => p.locator('#ledgerGuard');
async function waitForBalance(p, expected=net) {
  await p.waitForFunction(value => document.getElementById('nw').textContent === value, expected);
  assert(await p.isVisible('#nw'));
}
async function expense(p, value) {
  await p.click('#add');
  await p.click('[data-a="銀行"]');
  await p.fill('#fAmt',String(value));
  await p.fill('#fNote','模擬支出');
  await p.click('#save');
  await p.locator('#scrim').waitFor({state:'hidden'});
}
async function retry(p) {
  await p.click('#guardRetry');
  await p.waitForFunction(() => document.getElementById('ledgerGuard').hidden ||
    !document.getElementById('guardRetry').disabled);
}
async function checkNoAutoUpload(p, requests) {
  const count = requests.length;
  await p.evaluate(async () => {
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    await sync();
  });
  await p.clock.fastForward(10000);
  assert.equal(requests.length, count, 'a guarded ledger must not retry automatically');
}
async function holdAndRecover(browser) {
  const s = await sandbox(browser), p = await s.tab();
  await waitForBalance(p);
  const trusted = await cache(p);
  assert.ok(trusted.at);
  assert.equal(await guard(p).isVisible(), false);
  s.mode = 'invalid';
  await p.evaluate(() => sync());
  await guard(p).waitFor();
  assert.match(await p.innerText('#guardMessage'), /持股明細/);
  assert.match(await p.innerText('#guardMeta'), /17:10/);
  assert.equal(await p.getAttribute('#guardSheet','target'),'_blank');
  assert.equal(await p.getAttribute('#guardSheet','href'), cfg.sheetUrl+'#gid=0');
  assert.match(await p.innerText('#guardSheet'), /查看試算表/);
  assert.match(await p.innerText('#guardRetry'), /重新檢查/);
  for (const width of [320,375]) {
    await p.setViewportSize({width,height:760});
    assert(await guard(p).evaluate(el => el.scrollWidth <= el.clientWidth));
    for (const id of ['#guardRetry','#guardSheet']) {
      const rect = await p.locator(id).boundingBox();
      assert(rect && rect.x >= 0 && rect.x + rect.width <= width && rect.height >= 40);
    }
  }
  const count = s.requests.length;
  await expense(p,350);
  const [draft] = await pendingOps(p);
  assert.equal(draft.tx.amt,350);
  assert.equal(draft.ownerSheet,sheet);
  assert.equal(draft.ownerEmail,cfg.email);
  assert.equal(await amount(p),net);
  assert.deepEqual(await cache(p), trusted);
  assert.match(await p.innerText('#guardMeta'), /1\s*筆待同步/);
  assert.equal(s.requests.length, count);
  await checkNoAutoUpload(p,s.requests);
  await p.reload();
  await guard(p).waitFor();
  assert.equal(await amount(p),net);
  assert.deepEqual(await pendingOps(p), [draft]);
  assert.deepEqual(await cache(p), trusted);
  assert.equal(s.requests.length,count);
  await retry(p);
  assert.deepEqual(s.requests.slice(count).map(r=>r.action), ['list']);
  assert(await guard(p).isVisible());
  s.mode = 'offline';
  await retry(p);
  assert(await guard(p).isVisible());
  assert.equal(await amount(p),net);
  assert.deepEqual(await pendingOps(p), [draft]);
  assert.deepEqual(s.requests.slice(count).map(r=>r.action), ['list','list']);
  s.mode = 'partial';
  await retry(p);
  assert(await guard(p).isVisible());
  assert.deepEqual(await cache(p), trusted);
  assert.deepEqual(await pendingOps(p), [draft]);
  assert.deepEqual(s.requests.slice(count).map(r=>r.action), ['list','list','list']);
  s.mode = 'ok';
  await retry(p);
  await guard(p).waitFor({state:'hidden'});
  await waitForBalance(p,'$20,944');
  assert.deepEqual(await pendingOps(p), []);
  assert.deepEqual(s.requests.slice(count).map(r=>r.action), ['list','list','list','list','batch']);
  assert.deepEqual(s.requests.at(-1).ops,[draft]);
  await p.reload();
  await waitForBalance(p,'$20,944');
  assert.equal(s.requests.filter(r=>r.action==='batch').length,1);
  assert.equal((await cache(p)).tx.filter(t=>t.id===draft.tx.id).length,1);
  await s.finish();
}

async function batchFailure(browser) {
  const s = await sandbox(browser), p = await s.tab();
  await waitForBalance(p);
  const trusted = await cache(p);
  s.mode = 'batchOnly';
  await expense(p,100);
  await guard(p).waitFor();
  const [first] = await pendingOps(p);
  assert.equal(first.tx.amt,100);
  assert.deepEqual(await cache(p),trusted);
  assert.equal(await amount(p),net);
  await retry(p);
  await guard(p).waitFor();
  assert.deepEqual(s.requests.slice(-2).map(r=>r.action),['list','batch']);
  assert.deepEqual(await pendingOps(p),[first]);
  assert.equal(await amount(p),net);
  await checkNoAutoUpload(p,s.requests);
  s.mode = 'wrongBook';
  const before = s.requests.length;
  await retry(p);
  assert.equal(s.requests.length,before+1);
  assert.equal(s.requests.at(-1).action,'list');
  assert.deepEqual(await cache(p),trusted);
  assert(await guard(p).isVisible());
  s.mode = 'malformedAck';
  for (const ack of [undefined, 'not-an-array', [], ['unrelated']]) {
    s.ack = ack;
    await retry(p);
    assert.deepEqual(s.requests.slice(-2).map(r=>r.action),['list','batch']);
    assert.deepEqual(await pendingOps(p),[first]);
    assert(await guard(p).isVisible(), 'bad acknowledgment should not resume sync, got '+JSON.stringify(ack));
    assert.deepEqual(await cache(p),trusted);
  }
  s.mode = 'invalid';
  const sibling = await s.tab();
  await guard(sibling).waitFor();
  await expense(sibling,50);
  assert.equal((await pendingOps(sibling)).length,2);
  assert.equal(await amount(sibling),net);
  await sibling.evaluate(book=>gUse(book),secondBook);
  await waitForBalance(sibling,'$10,000');
  assert.equal(await guard(sibling).isVisible(),false);
  assert.deepEqual(await pendingOps(sibling),[]);
  await sibling.evaluate(()=>sync());
  assert.equal(s.requests.at(-1).sheet,other);
  assert.equal(s.requests.at(-1).action,'list');
  assert.equal((await pendingOps(p)).length,2);
  await checkNoAutoUpload(p,s.requests);
  assert.equal(s.requests.some(r=>r.sheet===other && r.ops.length),false);
  await s.finish();
}

async function firstSync(browser) {
  const s = await sandbox(browser,'bad_format'), p = await s.tab();
  await guard(p).waitFor();
  assert.equal(await p.isVisible('#nw'),false, 'an unverified first load must not show zero as net assets');
  assert.equal((await cache(p))?.at || 0,0);
  await checkNoAutoUpload(p,s.requests);
  s.mode = 'ok';
  await retry(p);
  await guard(p).waitFor({state:'hidden'});
  await waitForBalance(p);
  assert.deepEqual(s.requests.map(r=>r.action),['list','list']);
  await s.finish();
}

async function accountIsolation(browser) {
  const s = await sandbox(browser), p = await s.tab();
  await waitForBalance(p);
  s.mode = 'invalid';
  await p.evaluate(() => sync());
  await guard(p).waitFor();
  await expense(p,150);
  const [original] = await pendingOps(p);
  // Simulate a login changing in another window. Even a shared spreadsheet ID
  // cannot let a new account reuse another person's pending writes or cache.
  await p.evaluate(c=>localStorage.setItem('ledger.cfg',JSON.stringify(c)),
    {...cfg,email:'other@example.invalid',token:'other-mock'});
  await p.reload();
  await guard(p).waitFor();
  assert.equal(await p.isVisible('#nw'),false);
  assert.deepEqual(await pendingOps(p),[]);
  await p.evaluate(c=>localStorage.setItem('ledger.cfg',JSON.stringify(c)),cfg);
  await p.reload();
  await guard(p).waitFor();
  assert.deepEqual(await pendingOps(p),[original]);
  assert.equal(s.requests.some(r=>r.action==='batch'),false);
  await s.finish();
}

async function twoTabs(browser,lateError) {
  const s = await sandbox(browser), p = await s.tab();
  await waitForBalance(p);
  const sibling = await s.tab();
  await waitForBalance(sibling);
  s.mode = 'invalid';
  await p.evaluate(()=>sync());
  await guard(sibling).waitFor();
  await expense(sibling,350);
  const [draft] = await pendingOps(p);
  assert.equal(await amount(p),net);
  // Hold the old list response while another tab rechecks and then sends the
  // same book's pending expense. Neither the UI nor cache should roll back.
  let release;
  const gate = new Promise(resolve=>{release=resolve});
  await p.route(origin+'/api',async route=>{
    assert.equal(route.request().postDataJSON().action,'list');
    await gate;
    if (lateError) return route.fulfill({status:409,json:{ok:false,error:'ledger_guard',message:reason,sheetTab:'持股明細'}});
    await route.fulfill({json:fixture});
  },{times:1});
  const started = p.waitForRequest(origin+'/api');
  const delayed = p.evaluate(()=>sync(true));
  await started;
  try {
    s.mode = 'ok';
    await sibling.clock.fastForward(5000);
    await retry(sibling);
    await waitForBalance(sibling,'$20,944');
    await guard(p).waitFor({state:'hidden'});
    await waitForBalance(p,'$20,944');
  } finally {
    release();
    await delayed;
  }
  assert.equal(await amount(p),'$20,944');
  assert.equal(await guard(p).isVisible(),false);
  assert.equal(await guard(sibling).isVisible(),false);
  assert.equal((await cache(p)).tx.filter(t=>t.id===draft.tx.id).length,1);
  assert.deepEqual(await pendingOps(p), []);
  assert.deepEqual(s.requests.filter(r=>r.action==='batch').map(r=>r.ops), [[draft]]);
  await s.finish();
}

(async()=>{
  const browser = await chromium.launch({channel:'chrome', headless:true});
  try {
    await holdAndRecover(browser);
    await batchFailure(browser);
    await firstSync(browser);
    await accountIsolation(browser);
    await twoTabs(browser,false);
    await twoTabs(browser,true);
    console.log('PASS frozen totals, drafts, reload, manual retry, offline and batch failures, book and account isolation, unverified first sync, mobile width, two-tab recovery');
  } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exitCode=1});
