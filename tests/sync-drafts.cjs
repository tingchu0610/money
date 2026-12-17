// Offline browser regressions. Run with node tests/sync-drafts.cjs and Playwright + Chrome installed.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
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
    const requests=[],errors=[];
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
        const rejected=ops.map(o=>({oid:o.oid,code:rename?(o.op==='accountRename'?'account_conflict':'rename_blocked'):'stock_conflict'}));
        return r.fulfill({json:{...db,rejected,done:rejected.filter(o=>o.code!=='rename_blocked').map(o=>o.oid)}});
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
    assert.deepEqual(errors,[]);
    console.log('OK balances, FX, split, two-tab routing, three conflict drafts, rename hold');
  } finally {await browser.close()}
}
test().catch(e=>{console.error(e);process.exitCode=1});
