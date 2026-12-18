// Run node tests/stock-panel.cjs with Playwright and Chrome installed.
// Every request is intercepted. No Google account, network or quote service required.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const app = path.join(__dirname,'..','index.html');
// Expose only test fixtures inside this intercepted, offline document.
const html = require('node:fs').readFileSync(app,'utf8').replace('let st=null;',`let st=null;
  window.caseStock={
    valuation:()=>svNow(),
    net:(date,amount)=>netWorthAt(date,amount).net,
    split:()=>stAdjDraft().find(x=>x.kind==='split')?.amt,
    reprice(){st.sv.rate=31;st.sv.twd=24800;drawStock()},
    invest(){accounts[0].group='投資・貸款'},
    addYen(){accounts.push({name:'日圓',currency:'JPY'})},
    mismatch(){let msg;adjAmtOk('US$20','日圓',s=>msg=s,'交割金額');return msg},
    quota(){server.quotes={...server.quotes,usNotice:'美股免費額度已用完。',usAuthExpired:false};drawUsLink()}
  };`);
const root = 'http://localhost:38851';
const cfg = {g:1, email:'test@example.invalid', sheet:'local-1', token:'mock', quick:'mock'};
const current = '2026-12-16T10:00:00.000Z', yesterday = '2026-12-15T15:59:59.999Z';
const holding = shares => ({id:'TW:2330',mk:'TW',name:'台積電',code:'2330',shares:String(shares)});
const base = {pid:'main',mode:'hold',status:'完整',cur:'TWD'};
const history = {v:[{...base,id:'a',at:yesterday,twd:1800},{...base,id:'b',at:current,twd:9000}],
  h:{a:[holding(2)],b:[holding(9)]},adj:[],val:[],head:{main:'b'}};
const meta = {usOn:true,usSource:'TGMCharts',us:'2026-12-15',tw:'2026-12-16'};
const fx = {d:'2026-12-15',r:30,at:'2026-12-15T08:30:00.000Z'};

async function check(browser,stock,exercise){
  const ctx=await browser.newContext({viewport:{width:390,height:860},isMobile:true,hasTouch:true,timezoneId:'Asia/Taipei',serviceWorkers:'block'});
  const page=await ctx.newPage(),errors=[],saved=[],links=[];
  const db={ok:true,stock,tx:[],accounts:[{name:'銀行',currency:'TWD',group:'銀行帳戶',opening:190000}],
    rates:{TWD:1,USD:30},categories:[],members:{},rules:[],splits:[],trips:[],features:['stock1','stock2'],prefs:{budget:0},quotes:meta};
  page.setDefaultTimeout(4500);
  page.on('pageerror',e=>errors.push(e.message));
  await page.clock.install({time:new Date(current)});
  await ctx.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url()),json=o=>route.fulfill({json:o});
    if(u.origin!==root)return route.abort();
    if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
    if(u.pathname==='/config.js')return route.fulfill({contentType:'application/javascript',body:"window.LEDGER_CONFIG={api:location.origin,clientId:'mock'}"});
    if(u.pathname!=='/api')return route.abort();
    const body=req.postDataJSON(),past=body.at&&body.at<=yesterday;
    if(/^us(Link|Unlink)/.test(body.action))links.push(body.action);
    if(body.action==='usLinkStart')return json({ok:true,code:'ABCD-EFGH',ticket:'local',expires:Date.parse(current)+600000,interval:5});
    if(body.action==='usLinkCheck'){Object.assign(meta,{usOn:true,usSource:'TGMCharts'});return json({ok:true,linked:true})}
    if(body.action==='usUnlink'){Object.assign(meta,{usOn:false,usSource:''});return json({ok:true,linked:false})}
    const quote=id=>id.startsWith('US:')?{s:'c',p:200,d:'2026-12-15',at:'2026-12-15T21:00:00.000Z'}:
      {s:'c',p:past?900:1000,d:past?'2026-12-15':'2026-12-16',at:past?'2026-12-15T05:30:00.000Z':'2026-12-16T05:30:00.000Z'};
    if(body.action==='stockSearch')return json({ok:true,items:[{id:'US:AAPL',code:'AAPL',mk:'US',name:'Apple'}]});
    if(body.action==='stockQuotes')return json({ok:true,meta,fx,quotes:Object.fromEntries(body.ids.map(id=>[id,quote(id)]))});
    if(body.action==='stockValue'){
      const h=body.holdings[0],usd=h.id.startsWith('US:'),px=quote(h.id),rate=usd?30:1;
      return json({ok:true,status:'完整',miss:[],items:{[h.id]:px},rate,fxSrc:'央行',twd:px.p*rate*h.shares,todayTwd:(usd?200:1000)*rate*h.shares})
    }
    if(body.action==='batch'){saved.push(...body.ops);return json({...db,done:body.ops.map(o=>o.oid)})}
    return json(db)
  });
  await page.addInitScript(data=>{for(const [k,v] of Object.entries(data))localStorage.setItem('ledger.'+k,JSON.stringify(v))},{cfg,cache:db,onbDone:true});
  try{
    await page.goto(root+'/#budget');
    await page.locator('#stRow,#stAdd').click();
    assert.equal(await page.locator('#stPrev,#stPrevL,#stPrev2').count(),0);
    await exercise(page,saved,links);
    assert.deepEqual(errors,[]);
  }finally{await ctx.close()}
}
(async()=>{
  const b=await chromium.launch({channel:'chrome',headless:true});
  try{
    await check(b,history,async(p,saved)=>{
      await p.click('#stMoreS');await p.fill('#stDate','2026-12-15');
      assert.equal(await p.inputValue('[data-sh]'),'2');
      await p.waitForFunction(()=>caseStock.valuation()?.twd===1800);
      assert.equal(await p.innerText('.hsum b'),'$1,800');
      assert.equal(await p.evaluate(()=>caseStock.net('2026-12-15',caseStock.valuation().twd)),191800);
      assert.equal(await p.innerText('#nw'),'$199,000');
      assert.equal(await p.locator('#stSheet .price-credit').count(),0);
      await p.fill('#stDate','2026-12-16');assert.equal(await p.inputValue('[data-sh]'),'9');
      await p.fill('[data-sh]','7');await p.fill('#stDate','2026-12-15');
      assert.equal(await p.inputValue('[data-sh]'),'7');
      await p.waitForFunction(()=>caseStock.valuation()?.twd===6300);
      assert.equal(await p.evaluate(()=>caseStock.net('2026-12-15',caseStock.valuation().twd)),196300);
      await p.click('#stSave');await p.waitForTimeout(350);
      assert.equal(saved.find(o=>o.op==='stockSave').v.holdings[0].shares,'7')
    });
    await check(b,{...history,v:[history.v[0]],head:{main:'a'}},async p=>{
      await p.click('#stMoreS');await p.fill('#stDate','2026-12-15');
      await p.waitForFunction(()=>caseStock.valuation()?.twd===1800);
      assert.equal(await p.evaluate(()=>caseStock.net('2026-12-15',caseStock.valuation().twd)),191800);
      assert.equal(await p.evaluate(()=>caseStock.net(undefined,caseStock.valuation().todayTwd)),192000)
    });
    await check(b,{...history,v:[{...base,id:'later',mode:'manual',amt:80000,twd:80000,at:current}],
      adj:[{id:'old',kind:'settle',date:'2026-12-16',acc:'銀行',amt:-80000,cur:'TWD'}],head:{main:'later'}},async(p,saved)=>{
      await p.fill('#stAmt','70000');
      await p.click('#stMoreS');await p.fill('#stDate','2026-12-15');
      await p.click('[data-adjdel]');
      assert.equal(await p.evaluate(()=>caseStock.net('2026-12-15',70000)),260000);
      await p.click('#stSet');await p.fill('#stSetAmt','75000');
      assert.match(await p.innerText('#stSetNote'),/2026-12-16/);
      assert.equal(await p.innerText('#nw'),'$190,000');
      await p.click('#stSave');await p.waitForTimeout(350);
      const op=saved.find(o=>o.op==='stockSave');
      assert.equal(op.v.twd,70000);assert.equal(op.adj[0].amt,-75000);
      assert.equal(190000+80000+op.adj[0].amt,195000);
      assert.equal(op.adj[0].date,'2026-12-16');assert.deepEqual(op.adjDel,['old'])
    });
    await check(b,{v:[],h:{},adj:[],val:[],head:{}},async(p,saved)=>{
      await p.click('[data-sm=hold]');await p.fill('#stQ','AAPL');await p.click('[data-add="US:AAPL"]');
      await p.fill('[data-sh]','4');
      await p.waitForFunction(()=>caseStock.valuation()?.twd===24000);
      assert.equal(await p.evaluate(()=>caseStock.net(undefined,caseStock.valuation().twd)),214000);
      assert.equal(await p.locator('[data-mp]').count(),0);
      assert.match(await p.innerText('#stMetaD summary'),/美股/);
      assert.doesNotMatch(await p.innerText('#stMetaD summary'),/台股/);
      assert.equal(await p.locator('#stMeta a').getAttribute('href'),'https://tgmcharts.com/');
      await p.click('#stSave');await p.waitForTimeout(350);
      const v=saved.find(o=>o.op==='stockSave').v;
      assert.equal(v.fx,30);assert.equal(v.twd,24000);assert.ok(v.fxAt);assert.equal(v.holdings[0].mp,undefined)
    });
    const manual={v:[{...base,id:'m',mode:'manual',amt:1000,cur:'USD',rate:32,twd:32000,at:yesterday}],h:{},adj:[],val:[],head:{main:'m'}};
    await check(b,manual,async(p,saved)=>{
      await p.click('#stMoreS');await p.fill('#stDate','2026-12-15');
      assert.match(await p.innerText('#stFx'),/32 台幣.*沿用原盤點匯率/);
      await p.click('#stSave');await p.waitForTimeout(350);
      assert.equal(saved[0].v.rate,'32');assert.equal(saved[0].v.twd,32000);
    });
    await check(b,manual,async(p,saved)=>{
      await p.click('[data-sm=hold]');await p.fill('#stQ','AAPL');await p.click('[data-add="US:AAPL"]');
      await p.fill('[data-sh]','4');
      await p.waitForFunction(()=>caseStock.valuation()?.twd===24000);
      assert.equal(await p.evaluate(()=>caseStock.net(undefined,caseStock.valuation().twd)),214000);
      await p.click('#stSave');
      assert.match(await p.innerText('#stSwitch'),/24,000/);
      await p.evaluate(()=>caseStock.reprice());
      await p.click('#stSave');assert.match(await p.innerText('#stSwitch'),/24,800/);
      assert.equal(saved.length,0);await p.click('#stSave');await p.waitForTimeout(350);
      assert.equal(saved[0].v.twd,24800);
    });
    await check(b,{v:[],h:{},adj:[],val:[],head:{}},async p=>{
      await p.evaluate(()=>caseStock.invest());
      await p.fill('#stAmt','60000');await p.click('[data-ov="1"]');
      assert.equal(await p.evaluate(()=>caseStock.net(undefined,60000)+caseStock.split()),190000);
      assert.match(await p.innerText('#stOverlap .ovn'),/130,000/);
      assert.equal(await p.evaluate(()=>stockQuoteCaption({val:{q:'報價 TW=2026-12-15；2330=100收12-15'}},{expected:{TW:'2026-12-16'}})),'沿用 12/15 收盤價，稍後自動重試');
      const quote=await p.evaluate(()=>stockQuoteCaption({val:{q:'報價 US=2026-12-15；AAPL=200收12-15'}},{expected:{US:'2026-12-15'}}));
      assert.equal(quote,'依 12/15 收盤價估算');
      await p.evaluate(()=>caseStock.addYen());
      assert.match(await p.evaluate(()=>caseStock.mismatch()),/請填日圓金額/);
    });
    async function manage(p){
      assert.equal(await p.locator('#stScrim #usLink,#stScrim [data-us]').count(),0);
      await p.click('#stCancel');await p.click('#gear');await p.click('#usAdmin > summary');
    }
    await check(b,{v:[],h:{},adj:[],val:[],head:{}},async(p,_,links)=>{
      await p.click('[data-sm=hold]');
      assert.equal(await p.locator('#stScrim [data-us]').count(),0);
      await p.click('#stCancel');await p.click('#gear');
      assert.equal(await p.isVisible('#usAdmin'),false);
      assert.equal(await p.locator('[data-us]').count(),0);
      assert.deepEqual(links,[]);
    });
    Object.assign(meta,{usCanLink:true,usAuthExpired:true,usNotice:'美股授權失效，請重新連結。'});
    await check(b,{v:[],h:{},adj:[],val:[],head:{}},async p=>{
      await p.click('[data-sm=hold]');
      await manage(p);
      assert.match(await p.innerText('#usLink'),/重新連結/);
      assert.doesNotMatch(await p.innerText('#usLink'),/已連結/);
      await p.evaluate(()=>caseStock.quota());
      assert.doesNotMatch(await p.innerText('#usLink'),/重新連結/);
    });
    Object.assign(meta,{usOn:false,usSource:'',usCanLink:true,usAuthExpired:false,usNotice:''});
    await check(b,{v:[],h:{},adj:[],val:[],head:{}},async(p,_,links)=>{
      await p.click('[data-sm=hold]');await p.fill('#stQ','AAPL');
      assert.deepEqual(links,[]);
      await manage(p);await p.click('[data-us=start]');
      const auth=p.locator('#usLink a');
      assert.equal(await auth.getAttribute('href'),'https://tgmcharts.com/connect?code=ABCD-EFGH');
      await auth.evaluate(el=>el.addEventListener('click',e=>e.preventDefault(),{once:true}));
      await auth.click();
      assert.doesNotMatch(await p.innerText('#usLink'),/前往授權/);
      await p.evaluate(()=>{
        Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true});
        document.dispatchEvent(new Event('visibilitychange'))
      });
      await p.evaluate(()=>{window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('pageshow'))});
      await p.clock.fastForward(5200);await p.locator('[data-us=remove]').waitFor();
      assert.match(await p.innerText('#usLink'),/已連結/);
      assert.doesNotMatch(await p.innerText('#usLink'),/前往授權/);
      await p.evaluate(()=>{delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))});
      await p.click('[data-us=remove]');
      await p.locator('[data-us=start]').waitFor();
      assert.deepEqual(links,['usLinkStart','usLinkCheck','usUnlink']);
    });
    await check(b,{v:[],h:{},adj:[],val:[],head:{}},async(p,_,links)=>{
      await manage(p);await p.click('[data-us=start]');await p.locator('[data-us=visit]').waitFor();
      await p.clock.fastForward(610000);
      await p.locator('[data-us=start]').waitFor();
      assert.match(await p.innerText('#usLink'),/過期/);
      assert.deepEqual(links,['usLinkStart']);
    });
    await check(b,{v:[],h:{},adj:[],val:[],head:{}},async(p,_,links)=>{
      await manage(p);await p.click('[data-us=start]');await p.locator('[data-us=visit]').waitFor();
      await p.evaluate(c=>{
        localStorage.setItem('ledger.cfg',JSON.stringify({...c,token:'new-session'}));
        window.dispatchEvent(new Event('focus'))
      },cfg);
      await p.clock.fastForward(6000);
      assert.equal(await p.isVisible('#usAdmin'),false);
      assert.equal(await p.locator('[data-us=visit]').count(),0);
      assert.deepEqual(links,['usLinkStart']);
    });
    console.log('PASS historical manual FX, changed quote confirmation, first split, expired key, stale close dates, stock date, unsaved shares, unchanged net worth before save, USD lookup, attribution and FX snapshot, private link and disconnect')
  }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
