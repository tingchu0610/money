// node tests/dolt-ui85.cjs. All app requests are intercepted and use synthetic data.
'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const html=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
const url='http://localhost:38855';
const repo='https://www.dolthub.com/repositories/post-no-preference/stocks';
const license='https://creativecommons.org/licenses/by-sa/4.0/';
const cfg={g:1,email:'ordinary@example.invalid',sheet:'test_dolt',quick:'mock',token:'mock'};
const today='2026-12-17T19:30:00+08:00';
const fx={r:33.12,d:'2026-12-17',at:'2026-12-17T08:30:00.000Z'};
const close=(p,d='2026-12-16',stale=false)=>({p,d,s:'c',at:d+'T21:00:00.000Z',stale});
const quotes={'US:AAPL':close(326.57),'US:BRK.B':close(500),'US:XXX$A':close(21.77),
  'US:OLD':close(100,'2026-12-15',true)};
const option=code=>'[data-add="US:'+code+'"]';

async function scenario(browser,exercise){
  const ctx=await browser.newContext({serviceWorkers:'block',timezoneId:'Asia/Taipei',isMobile:true,hasTouch:true,
    viewport:{width:320,height:760}});
  const p=await ctx.newPage(),errors=[],requests=[],saved=[];
  const meta={usOn:true,usCanLink:false,usSource:'DoltHub',us:'2026-12-16',tw:'2026-12-17',
    expected:{US:'2026-12-16',TW:'2026-12-17'}};
  const db={ok:true,sheet:cfg.sheet,stock:{v:[],h:{},adj:[],val:[],head:{}},tx:[],accounts:[
    {name:'銀行',currency:'TWD',group:'銀行帳戶',opening:190000},
    {name:'信用卡',currency:'TWD',group:'信用卡',opening:-1000}],
    rates:{TWD:1,USD:fx.r},categories:[],members:{},rules:[],splits:[],trips:[],
    features:['stock1','stock2'],prefs:{budget:0},quotes:meta};
  p.setDefaultTimeout(5000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('dialog',async d=>{errors.push(d.message());await d.dismiss()});
  await p.clock.setFixedTime(new Date(today));
  await ctx.route('**/*',async route=>{
    const request=route.request(),u=new URL(request.url()),json=value=>route.fulfill({json:value});
    if(u.origin!==url)return route.abort();
    if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
    if(u.pathname==='/config.js')return route.fulfill({contentType:'application/javascript',
      body:"window.LEDGER_CONFIG={api:location.origin,clientId:'mock'}"});
    if(u.pathname!=='/api')return route.abort();
    const b=request.postDataJSON();requests.push(b);
    if(b.action==='list')return json(db);
    if(b.action==='stockQuotes'){
      const values=Object.fromEntries(b.ids.map(id=>[id,quotes[id]||null]));
      return json({ok:true,meta,fx,quotes:values})
    }
    if(b.action==='stockValue'){
      const items={},miss=[];let total=0;
      for(const {id,code,shares} of b.holdings){
        const q=items[id]=quotes[id]||null;
        if(!q){miss.push(code);continue}
        total+=q.p*Number(shares)*fx.r
      }
      const twd=miss.length?null:Math.round(total*100)/100;
      return json({ok:true,items,miss,status:miss.length?'待補':'完整',twd,todayTwd:twd,rate:fx.r,fxSrc:'央行'})
    }
    if(b.action==='batch'){
      for(const op of b.ops){
        if(op.op!=='stockSave'){errors.push(op.op);continue}
        const {holdings,...v}=op.v;saved.push(op.v);
        db.stock={v:[v],h:{[v.id]:holdings},adj:[],head:{main:v.id},
          val:[{pid:'main',hid:v.id,at:v.at,twd:v.twd,status:v.status,q:'報價 US=2026-12-16；AAPL=326.57收12-16'}]}
      }
      return json({...db,done:b.ops.map(x=>x.oid),rejected:[]})
    }
    errors.push('unexpected request '+b.action);return route.abort()
  });
  await p.addInitScript(data=>{
    for(const [key,value] of Object.entries(data))localStorage.setItem('ledger.'+key,JSON.stringify(value))
  },{cfg,cache:db,onbDone:true});
  try{
    await p.goto(url+'/#budget');
    await p.waitForFunction(()=>document.getElementById('nw').textContent==='$189,000');
    await p.click('#gear');await noLink(p);
    assert.equal(await p.isVisible('#usAdmin'),false);
    await p.click('#setClose');await p.click('#stAdd');await p.click('[data-sm=hold]');
    assert.equal(await p.innerText('#stQHint'),'美股收盤價於次日更新');
    assert.equal(await p.locator('#stSheet .price-credit').count(),0);
    assert.equal(await p.locator('#stPrev,#stPrev2,#stPrevL').count(),0);
    await noLink(p);await exercise(p,requests,saved);
    await noLink(p);assert.deepEqual(errors,[]);
    assert(!requests.some(r=>r.action==='stockSearch'||r.action.startsWith('usLink')))
  }finally{await ctx.close()}
}

async function noLink(p){
  assert.equal(await p.locator('[data-us],a[href*="tgmcharts.com"]').count(),0);
  assert.doesNotMatch(await p.innerText('body'),/授權|重新連結|連結免費美股|TGMCharts/);
  const overflow=await p.locator('#stSheet,#stRes,#stHold,#stList,.hrow,.price-credit,#nwSource,#nwCap').evaluateAll(els=>
    els.filter(el=>{
      const rect=el.getBoundingClientRect();
      return rect.width&&(rect.left < -1||rect.right>innerWidth+1||el.scrollWidth>el.clientWidth+1)
    }).map(el=>[el.id||el.className,el.clientWidth,el.scrollWidth]));
  assert.deepEqual(overflow,[],'320px layout')
}
async function credit(p,selector){
  const node=p.locator(selector+' .price-credit');
  await node.waitFor();
  if(selector==='#stMeta')assert.equal(await p.locator('#stSheet .price-credit').count(),1);
  assert.match(await node.innerText(),/收盤資料擷取自/);
  assert.equal(await node.getByText('DoltHub',{exact:true}).getAttribute('href'),repo);
  assert.equal(await node.getByText('CC BY-SA 4.0',{exact:true}).getAttribute('href'),license);
  await noLink(p)
}
async function preview(p,input,code,amount){
  await p.fill('#stQ',input);const item=p.locator(option(code));
  await item.filter({hasText:'US$'+amount}).waitFor();
  assert.match(await item.innerText(),/收盤/);await credit(p,'#stMeta')
}
async function portfolio(p,requests,saved){
  await preview(p,'aapl','AAPL','326.57');
  assert.match(await p.innerText(option('AAPL')),/12\/16/);
  assert.deepEqual(requests.filter(r=>r.action==='stockQuotes').map(r=>r.ids),[['US:AAPL']]);
  await p.click(option('AAPL'));await p.fill('[data-sh]','1');await credit(p,'#stMeta');
  assert.equal(await p.locator('[data-mp]').count(),0);
  await p.waitForFunction(()=>document.querySelector('.hsum b')?.textContent==='$10,816');
  assert.equal(await p.innerText('#nw'),'$189,000');
  await p.click('#stMetaD summary');
  assert.match(await p.innerText('#stMetaD'),/隔天下午.*台灣時間.*沿用/);
  await p.click('#stMetaD summary');
  await p.waitForFunction(()=>document.querySelector('#stMetaD')?.textContent.includes('央行'));
  await p.click('#stSave');
  await p.waitForFunction(()=>localStorage.getItem('ledger.cache')&&JSON.parse(localStorage.getItem('ledger.cache')).stock.v.length===1);
  assert.equal(saved.length,1);assert.equal(saved[0].holdings[0].id,'US:AAPL');
  assert.equal(saved[0].fx,33.12);assert.equal(saved[0].twd,10816);
  assert.equal(await p.innerText('#nw'),'$199,816');
  assert.equal(await p.innerText('#nwA'),'$200,816');
  assert.equal(await p.innerText('#nwL'),'$1,000');
  await credit(p,'#nwSource');
  await p.click('nav [data-v="stats"]');await credit(p,'#nwCap');
  assert.match(await p.innerText('#nwNow'),/199,816/)
}
async function symbols(p,requests){
  await preview(p,'brk-b','BRK.B','500.00');
  await p.press('#stQ','Enter');
  await p.fill('[aria-label="BRK.B 股數"]','1');
  await p.waitForFunction(()=>document.querySelector('.hsum b')?.textContent==='$16,560');
  await preview(p,'BRK.B','BRK.B','500.00');await p.click(option('BRK.B'));
  assert.equal(await p.locator('[data-sh]').count(),1);
  await preview(p,'xxx$a','XXX$A','21.77');
  await p.press('#stQ','Enter');await p.fill('[aria-label="XXX$A 股數"]','1');
  await p.waitForFunction(()=>document.querySelector('.hsum b')?.textContent==='$17,281');
  assert.equal(await p.locator('[data-sh]').count(),2);
  const ids=requests.filter(r=>r.action==='stockQuotes').flatMap(r=>r.ids);
  assert(ids.includes('US:BRK.B')&&ids.includes('US:XXX$A')&&!ids.includes('US:BRK-B'))
}
async function oneSource(p){
  await preview(p,'AAPL','AAPL','326.57');
  await p.click(option('AAPL'));await p.fill('[data-sh]','1');
  await preview(p,'BRK.B','BRK.B','500.00');
  await p.fill('#stQ','');await credit(p,'#stMeta');
  await preview(p,'BRK.B','BRK.B','500.00');
  await p.click('[data-rm="0"]');
  assert.equal(await p.locator('#stList .hrow').count(),0);
  await credit(p,'#stMeta');
  await p.fill('#stQ','');
  assert.equal(await p.locator('#stSheet .price-credit').count(),0);
  await p.fill('#stQ','ZZZZ');await p.locator(option('ZZZZ')).waitFor();
  assert.equal(await p.locator('#stSheet .price-credit').count(),0);
  await p.click('#stCancel');assert.equal(await p.innerText('#nw'),'$189,000')
}
async function gaps(p){
  await preview(p,'OLD','OLD','100.00');
  assert.match(await p.innerText(option('OLD')),/沿用 12\/15/);
  await p.click(option('OLD'));await p.fill('[data-sh]','1');
  await p.waitForFunction(()=>document.querySelector('.hsum b')?.textContent==='$3,312');
  assert.match(await p.innerText('#stMetaD summary'),/沿用 12\/15/);
  await p.fill('#stQ','ZZZZ');await p.locator(option('ZZZZ')).waitFor();
  assert.doesNotMatch(await p.innerText('#stRes'),/US\$|沿用|100\.00|12\/15/);
  await p.click(option('ZZZZ'));await p.fill('[aria-label="ZZZZ 股數"]','1');
  await p.locator('[data-mp="1"]').waitFor();
  await p.waitForFunction(()=>/待補/.test(document.querySelector('.hsum b')?.textContent||''));
  assert.doesNotMatch(await p.innerText('.hsum'),/\$0/);
  await credit(p,'#stMeta')
}
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    for(const run of [portfolio,symbols,gaps,oneSource])await scenario(browser,run);
    console.log('PASS DoltHub direct search, closing date, USD/TWD, net worth, BRK-B, $ symbol, stale/missing, credits, no authorization, 320px')
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
