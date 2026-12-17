// Offline browser regressions. Run with node tests/sync-drafts.cjs and Playwright + Chrome installed.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
// Install controlled balance and account fixtures inside the page's block scope.
function simulateFX(){
  server=fromServer({...server,rates:{}},server);rebuild();renderBal();drawTrends();
  const stale=[$('nw').textContent,$('nwFx').textContent,$('nwCap').textContent,netWorthAt().net];
  server.rateHistory={};rebuild();renderBal();drawTrends();
  const missing=[$('nw').textContent,$('nwFx').textContent,$('nwChart').innerHTML,$('balBody').textContent];
  accounts.find(a=>a.name==='美元').opening=-500;
  return {stale,missing,liability:netWorthAt().incomplete}
}
function simulateHints(){
  const card={name:'卡',group:'信用卡',opening:-1200,currency:'TWD',stmtDay:1};accounts.push(card);
  const hints=[billLine('卡',billInfo('卡',-1200)),loanHint('銀行',1,'現金')];
  ACC.push(['信用卡',['卡']]);editAcc='卡';drawAccList();
  hints.push($('accList').textContent,document.querySelector('[data-sb="卡"] input').value);
  return hints
}
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace('let txRetry=null;',
  `let txRetry=null;window.txConflicts=()=>txConflicts();window.simulateFX=${simulateFX};window.simulateHints=${simulateHints};`);
const origin = 'http://localhost:38531';
const cfg = {g:1, token:'test', quick:'test', email:'test@example.invalid', sheet:'A'};
const db = {ok:true, tx:[], accounts:[
  {name:'銀行',group:'銀行帳戶',currency:'TWD',opening:100000},
  {name:'美元',group:'銀行帳戶',currency:'USD',opening:500},
  {name:'現金',group:'現金・電子支付',currency:'TWD',opening:20000}
], categories:[{name:'餐飲',kind:'out',color:2,icon:'meal'}], rates:{USD:30,TWD:1},
  features:['stock1','stock2','accountRename'],stock:{v:[],h:{},val:[],adj:[]},members:{台中:['小米','豆豆']}};

async function test() {
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try {
    const ctx=await browser.newContext({serviceWorkers:'block',timezoneId:'Asia/Taipei',viewport:{width:390,height:844}});
    const requests=[],errors=[];let rejectTx=false;
    await ctx.route('**/*',async r=>{
      const u=new URL(r.request().url());
      if(u.origin!==origin)return r.abort();
      if(u.pathname==='/')return r.fulfill({contentType:'text/html',body:html});
      if(u.pathname==='/config.js')return r.fulfill({contentType:'application/javascript',body:"window.LEDGER_CONFIG={api:location.origin,clientId:'test'}"});
      if(u.pathname!=='/api')return r.abort();
      const {action,ops=[],sheet}=r.request().postDataJSON();
      if(action==='batch'){
        requests.push({ops,sheet});
        const rename=ops.some(o=>o.op==='accountRename');
        const rejected=ops.filter(o=>!o.tx?.id.startsWith('retry')||rejectTx).map(o=>({oid:o.oid,code:rejectTx?'tx_account_changed':rename?(o.op==='accountRename'?'account_conflict':'rename_blocked'):'stock_conflict'}));
        return r.fulfill({json:{...db,rejected,done:ops.filter(o=>!rejected.some(r=>r.oid===o.oid&&r.code==='rename_blocked')).map(o=>o.oid)}});
      }
      return r.fulfill({json:db});
    });
    await ctx.addInitScript(data=>{
      if(localStorage.getItem('ledger.onbDone'))return;
      for(const[k,v]of Object.entries(data))localStorage.setItem('ledger.'+k,JSON.stringify(v));
    },{cfg,cache:db,onbDone:true});
    async function tab(){
      const p=await ctx.newPage();p.setDefaultTimeout(4000);
      p.on('pageerror',e=>errors.push(e.message));
      await p.goto(origin+'/#budget');await p.addStyleTag({content:'*{transition:none!important;animation:none!important}'});await p.evaluate(()=>sync());
      return p;
    }
    const p=await tab(),second=await tab();await p.bringToFront();
    const change=sheet=>second.evaluate(({db,sheet})=>gUse({...db,sheet,sheetUrl:'#',quick:'test'}),{db,sheet});
    assert.equal(await p.evaluate(()=>Number.isNaN(balanceAmount('1,2'))&&balanceAmount('1,200')===1200),true);
    await p.click('#add');await p.click('[data-k="xfer"]');
    await p.selectOption('#fFrom','美元');await p.selectOption('#fTo','銀行');
    await p.fill('#fAmt','100');await p.fill('#fRate','31');await p.fill('#fToAmt','3088');await p.fill('#fFee','1');
    await p.keyboard.press('Escape');await p.click('#add');
    assert.deepEqual(await p.evaluate(()=>['fFrom','fTo','fRate','fToAmt','fFee'].map(id=>document.getElementById(id).value)),['美元','銀行','31','3088','1']);
    await p.evaluate(()=>document.getElementById('cancel').click());
    await p.click('#add');await p.click('[data-a="現金"]');await p.fill('#fAmt','660');await p.fill('#fNote','晚餐 #台中');
    await p.click('#moreSum');await p.click('#fTs');await p.click('[data-tsp="小米"]');await p.keyboard.press('Escape');await p.click('#add');
    assert.equal(await p.isChecked('#fTs'),true);
    assert.deepEqual(await p.locator('[data-tsp][aria-pressed="true"]').allTextContents(),['我','豆豆']);await p.evaluate(()=>document.getElementById('cancel').click());
    await second.bringToFront();await change('B');
    await p.evaluate(()=>addOps([{op:'upsert',tx:{id:'test',date:'2026-12-11',kind:'out',amt:450,acc:'現金',cat:'餐飲',note:'午餐'}}]));
    await second.evaluate(()=>sync());
    assert.equal(await second.evaluate(()=>pending().length),0);
    assert.equal(await p.evaluate(()=>pending().length),1);
    assert.equal(requests.length,0);
    await change('A');await second.evaluate(()=>sync());
    assert.equal(requests.length,1);
    assert.equal(requests[0].sheet,'A');
    assert.equal(requests[0].ops[0].ownerSheet,'A');
    assert.equal(requests[0].ops[0].ownerEmail,cfg.email);
    await second.evaluate(async()=>{
      addOps([1000,2000,3000].map((amt,i)=>({op:'stockSave',base:'',v:{id:'s'+i,pid:'main',mode:'manual',amt,at:new Date().toISOString(),twd:amt},adj:[],ui:{mode:'manual',amt:String(amt)}})));
      await sync();
    });
    assert.deepEqual(await second.evaluate(()=>stockDrafts().map(d=>d.ui.amt)),['1000','2000','3000']);
    await second.bringToFront();await change('B');assert.equal(await second.evaluate(()=>stockDrafts().length),0);
    await change('A');await second.evaluate(()=>openStock());assert.equal(await second.inputValue('#stAmt'),'1000');
    await second.click('#stDrop');assert.equal(await second.inputValue('#stAmt'),'2000');await second.click('#stCancel');
    await second.evaluate(async()=>{
      addOps([{op:'accountRename',from:'銀行',to:'新銀行',currency:'TWD'},{op:'upsert',tx:{id:'blocked',date:'2026-12-11',kind:'out',amt:450,acc:'新銀行',cat:'餐飲'}}]);
      await sync();await sync();
    });
    assert.deepEqual(await second.evaluate(()=>[pending().length,readyPending().length]),[1,0]);
    assert.equal(requests.length,3);
    rejectTx=true;
    await second.evaluate(async()=>{
      addOps([{op:'upsert',tx:{id:'retry1',date:'2026-12-11',kind:'xfer',amt:450,cur:'TWD',acc:'舊帳戶',to:'美元',toAmt:14.87,cat:'轉帳'}}]);
      await sync();
    });
    assert.equal(requests.at(-1).ops[0].tx.toCur,'USD');
    assert.equal(await second.evaluate(()=>txConflicts().length),1);
    await change('B');assert.equal(await second.evaluate(()=>txConflicts().length),0);
    await change('A');await second.evaluate(()=>reviewTxConflict());
    assert.equal(await second.inputValue('#fFrom'),'');
    assert.equal(await second.inputValue('#fTo'),'');
    assert.equal(await second.inputValue('#fAmt'),'450');
    await second.click('#cancel');assert.equal(await second.evaluate(()=>txConflicts().length),1);
    rejectTx=false;
    await second.evaluate(()=>reviewTxConflict());
    await second.selectOption('#fFrom','銀行');await second.selectOption('#fTo','美元');await second.click('#save');
    await second.evaluate(()=>sync());
    assert.equal(requests.at(-1).ops[0].tx.id,'retry1');
    assert.equal(requests.at(-1).ops[0].tx.acc,'銀行');
    assert.equal(requests.at(-1).ops[0].tx.toAmt,14.87);
    assert.equal(await second.evaluate(()=>txConflicts().length),0);
    const fx=await second.evaluate(()=>simulateFX());
    assert.match(fx.stale[0],/^約 /);assert.match(fx.stale[1],/美元沿用/);assert.match(fx.stale[2],/美元沿用/);assert.equal(fx.stale[3],135000);
    assert.equal(fx.missing[0],'約 $120,000');assert.match(fx.missing[1],/待補美元匯率.*未計入/);assert.equal(fx.missing[2],'');assert.match(fx.missing[3],/待補匯率/);assert.equal(fx.liability,true);
    const hints=await second.evaluate(()=>simulateHints());
    assert.match(hints[0],/設定繳款日才會提醒/);assert.match(hints[1],/下次自動記帳日.*本月不會自動補記/);
    assert.match(hints[2],/目前未繳金額.*改填溢繳/s);assert.equal(hints[3],'1200');
    assert.deepEqual(errors,[]);
    console.log('OK FX missing, dated FX fallback, chart, loans, credit sign, transaction retry, balances, split, two-tab routing, three conflict drafts, rename hold');
  } finally {await browser.close()}
}
test().catch(e=>{console.error(e);process.exitCode=1});
