// Node + Playwright/Chrome. Only synthetic dates, accounts and balances. No external requests.
'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const origin='http://localhost:38091';
const source=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
// Expose in-memory fixture helpers only to the intercepted local page.
function setup(){
  const writes=[];
  addOps=ops=>{writes.push(...ops);server=applyOps(server,ops);rebuild()};
  window.sim={
    writes,balances,
    load(input){
      writes.length=0;
      server=fromServer(input,{});rebuild();renderBal();drawTrends();
      return {text:$('nw').textContent,assets:$('nwA').textContent,debt:$('nwL').textContent,
        warning:$('nwFx').textContent,chart:$('nwChart').innerHTML,chartTitle:$('nwNow').textContent,
        chartNote:$('nwCap').textContent,stock:$('stRow')?.textContent,worth:netWorthAt()};
    }
  };
}
const html=source.replace('let txRetry=null;', 'let txRetry=null;window.prepareCapture='+setup+';');
const cfg={g:1,email:'test@example.invalid',token:'demo',quick:'demo',sheet:'local'};
const bank={name:'銀行',group:'銀行帳戶',currency:'TWD',opening:100000};
const card={name:'卡',group:'信用卡',currency:'TWD',opening:-1200};
const loan={name:'房貸',group:'投資・貸款',currency:'TWD',opening:-50000,rate:2,loanPay:500,dueDay:2,payFrom:'銀行',loanDone:'2099-01'};
const used={id:'spent',kind:'out',date:'2025-12-01',amt:150,cat:'餐飲',acc:'卡',cur:'TWD',rate:1};
const db={ok:true,tx:[used],accounts:[bank,card,loan],rates:{TWD:1},categories:[{name:'餐飲',kind:'out',color:2,icon:'meal'}],
  features:['stock1','stock2'],stock:{v:[],h:{},adj:[],val:[]}};
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    const ctx=await browser.newContext({serviceWorkers:'block',timezoneId:'Asia/Taipei',viewport:{width:375,height:812}});
    await ctx.route('**/*',async route=>{
      const u=new URL(route.request().url());
      if(u.origin!==origin)return route.abort();
      if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
      if(u.pathname==='/config.js')return route.fulfill({contentType:'application/javascript',body:"window.LEDGER_CONFIG={api:location.origin,clientId:'test'}"});
      if(u.pathname==='/api')return route.fulfill({json:db});
      return route.abort();
    });
    await ctx.addInitScript(data=>{for(const [k,v] of Object.entries(data))localStorage.setItem('ledger.'+k,JSON.stringify(v))},
      {cfg,cache:db,onbDone:true});
    const p=await ctx.newPage(),errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('dialog',async d=>{errors.push('unexpected dialog: '+d.message());await d.dismiss()});
    p.setDefaultTimeout(3500);
    await p.goto(origin+'/#budget');
    await p.addStyleTag({content:'*{transition:none!important;animation:none!important}'});
    await p.evaluate(async()=>{await sync();prepareCapture()});
    const load=o=>p.evaluate(o=>sim.load(o),{...db,...o});
    const writes=()=>p.evaluate(()=>sim.writes);
    const balances=()=>p.evaluate(()=>sim.balances());
    const label=()=>p.textContent('#balanceLabel'),amount=p.locator('#balanceEdit');
    const save=()=>p.click('.setbal button');
    assert.equal((await load({})).text,'$48,650');
    await p.click('#mAcc2');await p.click('[data-edit="卡"]');
    assert.equal(await label(),'目前未繳金額');
    assert.equal(await amount.inputValue(),'1350');
    for(const width of [320,375]){
      await p.setViewportSize({width,height:812});
      assert(await p.locator('[data-sb]').evaluate(f=>f.scrollWidth<=f.clientWidth+1));
      assert(await p.locator('[data-over-toggle]').evaluate(b=>b.getBoundingClientRect().right<=innerWidth));
    }
    await save();assert.deepEqual(await writes(),[]);
    await amount.fill('1,750');assert.match(await p.textContent('[data-sbp]'),/支出 \$400/);
    await save();assert.equal((await balances()).卡,-1750);
    assert.equal((await writes()).at(-1).tx.kind,'out');
    assert.equal((await writes()).at(-1).tx.amt,400);
    assert.equal(await amount.inputValue(),'1750');
    await amount.fill('-1750');await save();assert.equal((await balances()).卡,-1750);
    await p.click('[data-over-toggle]');
    assert.equal(await label(),'目前溢繳金額');
    assert.equal(await amount.inputValue(),'');
    await amount.fill('50');assert.match(await p.textContent('[data-sbp]'),/收入 \$1,800/);
    await save();assert.equal((await balances()).卡,50);
    assert.equal(await amount.inputValue(),'50');assert.equal(await label(),'目前溢繳金額');
    const count=(await writes()).length;
    await save();assert.equal((await writes()).length,count);
    await p.click('[data-over-toggle]');await amount.fill('200');
    await p.check('[data-sbo]');assert.match(await p.textContent('[data-sbp]'),/欠款 \$1,450/);
    await save();assert.equal((await balances()).卡,-200);
    assert.equal((await writes()).at(-1).opening,-1450);
    await p.click('[data-edit="房貸"]');assert.equal(await label(),'目前剩下的本金');
    assert.equal(await amount.inputValue(),'50000');await amount.fill('30000');await save();
    assert.equal((await balances()).房貸,-30000);
    await p.click('[data-edit="銀行"]');assert.equal(await p.locator('[data-over-toggle]').count(),0);
    await amount.fill('500');await save();assert.equal((await balances()).銀行,500);
    await p.click('#accClose');
    const day='2025-12-03T01:00:00.000Z',hold={id:'h',pid:'main',mode:'hold',at:day,status:'待補',twd:0};
    const stock={...db.stock,v:[hold],h:{h:[{id:'US:AAPL',shares:'1'}]},val:[{hid:'h',at:day,status:'待補',twd:null}]};
    const gap=await load({stock});
    assert.equal(gap.text,'約 $48,650');assert.equal(gap.assets,'約 $100,000');assert.equal(gap.debt,'$51,350');
    assert.equal(gap.worth.incomplete,true);assert.match(gap.warning,/股票.*未計入/);
    assert.match(gap.stock,/尚未計入淨資產/);assert.match(gap.chartTitle,/約 \$48,650/);assert.equal(gap.chart,'');
    const foreign={...bank,name:'外幣帳戶',currency:'USD',opening:-20};
    const noRate=await load({stock,accounts:[...db.accounts,foreign]});
    assert.equal(noRate.text,'約 $48,650');assert.equal(noRate.debt,'約 $51,350');
    assert.match(noRate.warning,/美元匯率/);assert.match(noRate.warning,/負債未計入/);
    assert(Number.isNaN(noRate.worth.net));assert.equal(noRate.worth.knownNet,48650);
    const older={...hold,id:'manual',mode:'manual',at:'2025-12-02T01:00:00.000Z',twd:13000,status:'完整'};
    const prior=await load({stock:{...stock,v:[older,hold]}});
    assert.equal(prior.text,'約 $61,650');assert.match(prior.warning,/沿用上次完整市值/);
    const ready=await load({stock:{...stock,val:[{hid:'h',at:day,status:'完整',twd:12500}]}});
    assert.equal(ready.text,'$61,150');assert.equal(ready.warning,'');assert.equal(ready.worth.incomplete,false);
    assert.deepEqual(await writes(),[]);assert.deepEqual(errors,[]);
    console.log('PASS debt entry, edit/restore, credit overpayment, opening correction, missing market prices and FX, prior valuation, complete recovery');
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
