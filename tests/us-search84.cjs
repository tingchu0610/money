// node tests/us-search84.cjs. Local HTML and synthetic, intercepted responses only.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
const html=fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
const origin='http://localhost:38854';
const cfg={g:1,sheet:'sim_us84',email:'local@example.invalid',token:'mock',quick:'mock'};
const now='2026-12-17T19:30:00+08:00';
const prices={'US:AAPL':326.57,'US:NVDA':123.28,'US:TSLA':363.56,'TW:2330':2090};
const fx={r:33.12,d:'2026-12-17',at:'2026-12-17T08:30:00.000Z'};
const add=code=>'[data-add="US:'+code+'"]';
const priceMissing=/US\s*\$\s*0(?:\.00)?(?![\d.])|×\s*0(?:\.00)?(?![\d.])|\$\s*0(?:\.00)?(?![\d.])/;
async function setup(browser,{linked=true}={}){
  const ctx=await browser.newContext({viewport:{width:320,height:760},isMobile:true,hasTouch:true,
    timezoneId:'Asia/Taipei',serviceWorkers:'block'});
  const p=await ctx.newPage(),errors=[],requests=[],s={p,requests};
  const meta={usCanLink:linked,usOn:linked,usSource:linked?'TGMCharts':'',us:linked?'2026-12-16':'',
    tw:'2026-12-17',expected:{US:'2026-12-16',TW:'2026-12-17',TWO:'2026-12-17'}};
  const db={ok:true,sheet:cfg.sheet,stock:{v:[],h:{},adj:[],val:[],head:{}},tx:[],
    accounts:[{name:'銀行',currency:'TWD',group:'銀行帳戶',opening:190000}],
    rates:{TWD:1,USD:fx.r},categories:[],members:{},rules:[],splits:[],trips:[],
    features:['stock1','stock2'],prefs:{budget:0},quotes:meta};
  const quote=id=>!prices[id]||(!linked&&id.startsWith('US:'))?null:
    id.startsWith('US:')?{s:'c',p:prices[id],d:'2026-12-16',at:'2026-12-16T21:00:00.000Z'}:
      {s:'c',p:prices[id],d:'2026-12-17',at:'2026-12-17T05:30:00.000Z'};
  p.setDefaultTimeout(5500);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('dialog',async d=>{errors.push(d.message());await d.dismiss()});
  await p.clock.setFixedTime(new Date(now));
  await ctx.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url()),json=payload=>route.fulfill({json:payload});
    if(u.origin!==origin)return route.abort();
    if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
    if(u.pathname==='/config.js')return route.fulfill({contentType:'application/javascript',
      body:"window.LEDGER_CONFIG={api:location.origin,clientId:'mock'}"});
    if(u.pathname!=='/api')return route.abort();
    const body=req.postDataJSON();requests.push(body);
    if(body.action==='list')return json(db);
    if(body.action==='stockSearch'){
      const code=body.q.trim().toUpperCase();
      // A lookup may supply a symbol, but cannot supply any US price or date.
      const us=linked&&/^[A-Z]+$/.test(code);
      const items=['台積電','台積','2330'].includes(code)?
        [{id:'TW:2330',mk:'TW',code:'2330',name:'台積電',cur:'TWD',p:2090,d:'2026-12-17'}]:
        us?[{id:'US:'+code,mk:'US',code,name:'',cur:'USD',p:null,d:''}]:[];
      return json({ok:true,items,us:linked?'':'off',twReady:true})
    }
    if(body.action==='stockQuotes'){
      if(s.failQuotes>0){s.failQuotes--;return route.abort('internetdisconnected')}
      const payload={ok:true,meta,fx,quotes:Object.fromEntries(body.ids.map(id=>[id,quote(id)]))};
      if(s.hold&&body.ids.includes(s.hold.id)){
        const gate=s.hold;s.hold=null;
        await gate.wait;
        return json(payload)
      }
      return json(payload)
    }
    if(body.action==='stockValue'){
      const items={},miss=[];let raw=0;
      for(const h of body.holdings){
        const q=items[h.id]=quote(h.id);
        if(!q){miss.push(h.code);continue}
        raw+=q.p*Number(h.shares)*(h.id.startsWith('US:')?fx.r:1)
      }
      const twd=miss.length?null:Math.round(raw*100)/100;
      return json({ok:true,items,rate:fx.r,fxSrc:'央行',status:miss.length?'待補':'完整',miss,twd,todayTwd:twd})
    }
    errors.push('unexpected request '+body.action);return route.abort()
  });
  await p.addInitScript(data=>{for(const [key,v] of Object.entries(data))localStorage.setItem('ledger.'+key,JSON.stringify(v))},
    {cfg,cache:db,onbDone:true});
  await p.goto(origin+'/#budget');
  await p.click('#stAdd');await p.click('[data-sm=hold]');
  assert.equal(await p.inputValue('#stDate'),'2026-12-17');
  s.finish=async()=>{
    await ctx.close();
    assert.deepEqual(errors,[]);
    assert(!requests.some(r=>/^us(Link|Unlink)|^batch$/.test(r.action)))
  };
  return s
}
async function cleanPanel(p){
  assert.equal(await p.locator('#stSheet [data-us],#stSheet #usLink,#stSheet a[href*="tgmcharts.com/connect"]').count(),0);
  assert.doesNotMatch(await p.innerText('#stSheet'),/授權|連結免費美股|重新連結/);
  for(const sel of ['#stSheet','#stHold','#stRes','#stList','#stRes [data-add]','#stList .hrow']){
    const bad=await p.locator(sel).evaluateAll(rows=>rows.filter(el=>{
      const rect=el.getBoundingClientRect();
      return rect.width&&(rect.left < -1||rect.right>innerWidth+1||el.scrollWidth>el.clientWidth+1)
    }).map(el=>[el.id||el.className,el.clientWidth,el.scrollWidth]));
    assert.deepEqual(bad,[],sel+' overflow at 320px')
  }
}
async function matchQuote(p,code){
  const button=p.locator(add(code)),amount='US$'+prices['US:'+code].toFixed(2);
  await button.filter({hasText:amount}).waitFor();
  const text=await button.innerText();
  assert(text.includes(amount));assert.match(text,/12\/16/);
  await p.locator('#stMeta a[href="https://tgmcharts.com/"]').filter({hasText:'TGMCharts'}).waitFor();
  assert.equal(await p.locator('#stSheet .price-credit').count(),1);
  await cleanPanel(p)
}
async function value(p,twd){
  await p.waitForFunction(v=>document.querySelector('#stList .hsum b')?.textContent===v,'$'+twd.toLocaleString('en-US'));
  assert.equal(await p.locator('#stPrev,#stPrev2').count(),0);
  assert.equal(await p.innerText('#nw'),'$190,000')
}
async function portfolio(browser){
  const s=await setup(browser),{p,requests}=s;
  await p.fill('#stQ','aapl');await matchQuote(p,'AAPL');
  assert.equal(await p.locator('[data-sh]').count(),0);
  assert.equal(requests.filter(r=>r.action==='stockQuotes'&&r.ids.includes('US:AAPL')).length,1);
  await p.click(add('AAPL'));await p.fill('[data-sh="0"]','1');await value(p,10816);
  assert.equal(await p.locator('#stList [data-mp]').count(),0);
  await p.fill('#stQ','nvda');await p.press('#stQ','Enter');
  await p.fill('[aria-label="NVDA 股數"]','1');
  assert.equal(await p.locator('#stList [data-sh]').count(),2);
  assert.equal(await p.inputValue('#stQ'),'');
  await p.fill('#stQ','TSLA');await matchQuote(p,'TSLA');
  await p.click(add('TSLA'));await p.fill('[aria-label="TSLA 股數"]','1');
  await value(p,26940);
  assert.equal(await p.locator('#stList [data-sh]').count(),3);
  assert.equal(await p.locator('#stList [data-mp]').count(),0);
  for(const code of ['AAPL','NVDA','TSLA']){
    const row=p.locator('#stList .hrow').filter({hasText:code});
    assert((await row.innerText()).includes(String(prices['US:'+code])))
  }
  await cleanPanel(p);
  await p.fill('#stQ','台積電');
  const tw=p.locator('[data-add="TW:2330"]');
  await tw.waitFor();assert.match(await tw.innerText(),/台積電/);
  assert.doesNotMatch(await tw.innerText(),/US\$|363\.56/);
  await s.finish()
}
async function outOfOrder(browser){
  const s=await setup(browser),{p}=s;
  let release;
  s.hold={id:'US:AAPL',wait:new Promise(resolve=>{release=resolve})};
  const first=p.waitForRequest(req=>req.url()===origin+'/api'&&req.postDataJSON().action==='stockQuotes'&&req.postDataJSON().ids.includes('US:AAPL'));
  try{
    await p.fill('#stQ','AAPL');await first;
    await p.fill('#stQ','nvda');await matchQuote(p,'NVDA');
  }finally{release()}
  // Waiting for the actual response also handles cancelling an outdated request.
  const reply=await (await first).response();
  if(reply)await reply.finished();
  await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  assert.equal(await p.locator(add('AAPL')).count(),0);
  assert.doesNotMatch(await p.innerText('#stRes'),/326\.57/);
  await matchQuote(p,'NVDA');
  await p.press('#stQ','Enter');await p.fill('[aria-label="NVDA 股數"]','1');
  assert.equal(await p.locator('[data-sh]').count(),1);
  await value(p,Math.round(123.28*33.12));await cleanPanel(p);
  await s.finish()
}
async function networkRetry(browser){
  const s=await setup(browser),{p,requests}=s;
  const calls=code=>requests.filter(r=>r.action==='stockQuotes'&&r.ids.includes('US:'+code)).length;
  const retry=p.locator('#stRes [data-quote-retry]');
  s.failQuotes=1;
  await p.fill('#stQ','AAPL');await matchQuote(p,'AAPL');
  assert.equal(calls('AAPL'),2,'first interruption should trigger one automatic retry');
  assert.doesNotMatch(await p.innerText(add('AAPL')),/沿用/);
  s.failQuotes=Infinity;
  await p.fill('#stQ','');await p.fill('#stQ','aapl');
  // Wait for both attempts to fail, not just the temporary cached price during loading.
  await retry.waitFor();await matchQuote(p,'AAPL');
  assert.equal(calls('AAPL'),4);
  assert.match(await p.innerText(add('AAPL')),/沿用/);
  await p.fill('#stQ','NVDA');
  assert.doesNotMatch(await p.innerText('#stRes'),/AAPL|326\.57/);
  await retry.waitFor();
  assert.equal(calls('NVDA'),2);
  assert.match(await p.innerText(add('NVDA')),/無法查價|暫無報價|待補價格/);
  assert.doesNotMatch(await p.innerText('#stRes'),/AAPL|326\.57|沿用|12\/16|US\$/);
  await cleanPanel(p);
  s.failQuotes=0;
  await retry.click();await matchQuote(p,'NVDA');
  assert.equal(calls('NVDA'),3);
  assert.equal(await retry.count(),0);
  assert.doesNotMatch(await p.innerText('#stRes'),/AAPL|326\.57|沿用/);
  await s.finish()
}
async function unavailable(browser,linked){
  const s=await setup(browser,{linked}),{p}=s,code=linked?'ZZZZ':'AAPL';
  await p.fill('#stQ',code);
  await p.locator(add(code)).waitFor();
  assert.doesNotMatch(await p.innerText('#stRes'),priceMissing);
  await p.click(add(code));await p.fill('[data-sh]','1');
  await p.locator('[data-mp]').waitFor();
  await p.waitForFunction(()=>/待補|待填|未取得|缺價/.test(document.querySelector('.hsum')?.innerText||''));
  assert.doesNotMatch(await p.innerText('#stList'),priceMissing);
  await cleanPanel(p);await s.finish()
}
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    await portfolio(browser);await outOfOrder(browser);await networkRetry(browser);
    await unavailable(browser,true);await unavailable(browser,false);
    console.log('PASS inline US prices, attribution, Enter, 1/3 holdings, TWD totals, stale response, automatic retry, same-symbol cached price, manual retry, manual fallback, Taiwan name, 320px and no authorization prompts')
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
