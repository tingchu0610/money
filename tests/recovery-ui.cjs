// Run with node tests/recovery-ui.cjs. Uses synthetic data and a local-only request interceptor.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const html = fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
const origin='http://localhost:38251';
const cfg={g:1,email:'demo@example.invalid',sheet:'demo_ledger_83',sheetUrl:'https://docs.google.com/spreadsheets/d/demo_ledger_83/edit',token:'mock',quick:'mock'};
const base={proof:'opaque',rows:{紀錄:[['x','支出','2026-12-17',55]]}};
const current={ok:true,sheet:cfg.sheet,guardBase:base,
  accounts:[{name:'銀行',currency:'TWD',group:'銀行帳戶',opening:10000}],
  categories:[{name:'餐飲',kind:'out',icon:'meal',color:0}],
  tx:[{id:'x',kind:'out',date:'2026-12-17',amt:55,cat:'餐飲',acc:'銀行',cur:'TWD'}],
  features:['stock1','stock2','accountRename'],prefs:{noTrips:true},rates:{TWD:1},
  stock:{v:[],h:{},val:[],adj:[],head:{}}};
const change={ok:false,error:'ledger_guard',reason:'changed',message:'「紀錄」與上次同步的資料不同，請先還原變更。',sheetTab:'紀錄',sheetGid:0};
const unsafe='<img src=x onerror=alert(1)>';
const preview={ok:true,canAccept:true,canRestore:true,reason:'',preview:'stamp',
  rows:[{tab:'紀錄',kind:'edit',row:5,context:'2026-12-17 · 銀行 · 餐飲 · TWD 66',fields:[{name:'金額',before:'55',after:'66'}]},
    {tab:'紀錄',kind:'remove',row:7,fields:[{name:'付款方式／轉出',before:'銀行',after:''}]},
    {tab:unsafe,context:unsafe,kind:'edit',row:10,fields:[{name:unsafe,before:unsafe,after:'a'.repeat(200)}]}]};
const read=p=>p.evaluate(()=>({cache:JSON.parse(localStorage.getItem('ledger.cache')),ops:pending(),guard:ledgerGuard()}));
async function setup(browser,width=375,old=false){
  const context=await browser.newContext({viewport:{width,height:740},isMobile:true,hasTouch:true,timezoneId:'Asia/Taipei',serviceWorkers:'block'});
  const errors=[],requests=[],data=structuredClone(current);
  if(old)delete data.guardBase;
  const s={requests,mode:'normal',preview,change};
  await context.addInitScript(c=>{
    if(localStorage.getItem('ledger.cfg'))return;
    localStorage.setItem('ledger.cfg',JSON.stringify(c));
    localStorage.setItem('ledger.onbDone','true')
  },cfg);
  await context.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(u.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
    if(u.pathname==='/config.js')return route.fulfill({contentType:'application/javascript',body:"window.LEDGER_CONFIG={api:location.origin,clientId:'mock'}"});
    if(u.pathname!=='/api')return route.abort();
    const r=req.postDataJSON();
    requests.push(r);
    if(r.sheet!==cfg.sheet||r.session!==cfg.token){errors.push('wrong book');return route.abort()}
    if(/^ledger/.test(r.action)){
      if(s.delay)await s.delay;
      if(s.error)return route.fulfill({status:409,json:{ok:false,error:s.error,message:'已過期，請重新檢查。'}});
      if(s.offline)return route.abort('internetdisconnected');
      if(r.action==='ledgerPreview')return route.fulfill({json:s.preview});
      if(!['ledgerRestore','ledgerAccept'].includes(r.action)){errors.push(r.action);return route.abort()}
      if(s.badAck)return route.fulfill({json:{ok:true}});
      if(r.action==='ledgerAccept')data.tx[0].amt=66;
      s.mode='normal';data.guardBase={proof:'fresh',rows:{}};
      return route.fulfill({json:{ok:true,backupId:'daily_83'}})
    }
    if(!['list','batch'].includes(r.action)){errors.push(r.action);return route.abort()}
    if(s.mode!=='normal')return route.fulfill({status:409,json:s.change});
    for(const op of r.ops||[])data.tx.push(op.tx);
    return route.fulfill({json:{...data,done:(r.ops||[]).map(o=>o.oid),rejected:[]}})
  });
  const p=await context.newPage();s.p=p;s.context=context;
  p.setDefaultTimeout(5000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('dialog',async d=>{errors.push(d.message());await d.dismiss()});
  await p.goto(origin+'/#budget');
  await p.waitForFunction(()=>!!JSON.parse(localStorage.getItem('ledger.cache'))?.at);
  s.pause=async(reason='changed')=>{
    s.mode='paused';s.change={...s.change,reason};
    await p.evaluate(()=>sync());await p.waitForSelector('#ledgerGuard')
  };
  s.done=async()=>{await context.close();assert.deepEqual(errors,[])};
  return s
}
async function draft(p){
  await p.click('#add');await p.click('[data-a="銀行"]');await p.fill('#fAmt','111');await p.fill('#fNote','模擬紀錄');await p.click('#save');
  await p.waitForSelector('#scrim',{state:'hidden'});
  assert.equal((await read(p)).ops.length,1)
}
async function open(p){
  await p.click('#guardPreview');await p.waitForSelector('#guardReview')
}
async function approve(browser,restore,width){
  const s=await setup(browser,width),p=s.p;
  await s.pause(restore?'row':'changed');await draft(p);
  const before=await read(p);assert.deepEqual(before.cache.guardBase,base);
  assert.equal(s.requests.length,2);
  await p.reload();await p.waitForSelector('#guardPreview');
  await open(p);
  assert.deepEqual(s.requests.at(-1),{action:'ledgerPreview',sheet:cfg.sheet,session:'mock',guardBase:base});
  assert.equal(await p.locator('#guardRows img').count(),0);
  assert.match(await p.innerText('#guardRows'),/55 → 66/);
  assert.match(await p.innerText('#guardRows'),/銀行 · 餐飲/);
  assert.match(await p.innerText('#guardRows'),/原第 7 列/);
  assert.ok((await p.innerText('#guardRows')).includes(unsafe));
  assert.equal(await p.isDisabled('#guardApply'),true);
  await p.click(restore?'#guardRestore':'#guardAccept');
  assert.match(await p.innerText('#guardConfirm'),restore?/底部/:/全部變更/);
  for(const id of ['#ledgerGuard','#guardRows','#guardApply']){
    const box=p.locator(id);
    assert(await box.evaluate(el=>el.scrollWidth<=el.clientWidth),id+' overflow');
    const rect=await box.boundingBox();
    assert(rect&&rect.x>=0&&rect.x+rect.width<=width&&rect.height>=40)
  }
  await p.click('#guardApply');
  await p.waitForSelector('#guardResult a');
  assert.equal(await p.getAttribute('#guardResult a','href'),'https://docs.google.com/spreadsheets/d/daily_83/edit');
  assert.equal(await p.isVisible('#guardReview'),false);
  assert.equal(await p.isVisible('#guardPreview'),false);
  assert.deepEqual(await read(p),before);
  await p.evaluate(()=>sync());
  assert.equal(s.requests.length,4);
  assert.deepEqual(s.requests.at(-1),{action:restore?'ledgerRestore':'ledgerAccept',session:'mock',sheet:cfg.sheet,guardBase:base,preview:'stamp'});
  await p.click('#guardRetry');await p.waitForSelector('#ledgerGuard',{state:'hidden'});
  assert.deepEqual(s.requests.slice(4).map(r=>r.action),['list','batch']);
  assert.deepEqual(s.requests.at(-1).ops,before.ops);
  const after=await read(p);
  assert.equal(after.cache.tx[0].amt,restore?55:66);
  assert.equal(after.cache.guardBase.proof,'fresh');
  assert.equal(after.cache.tx.length,2);assert.deepEqual(after.ops,[]);
  await s.done()
}

async function errors(browser){
  const s=await setup(browser),p=s.p;
  await s.pause();await draft(p);
  const before=await read(p);
  for(const [mode,error] of [['error','recovery_base'],['offline',true],['preview',{...preview,rows:[]}]]){
    const saved=s[mode];s[mode]=error;
    await p.click('#guardPreview');await p.waitForSelector('#guardResult');
    assert.equal(await p.isVisible('#guardApply'),false);
    if(mode==='error')assert.match(await p.innerText('#guardHelp'),/版本記錄/);
    assert.deepEqual(await read(p),before);s[mode]=saved
  }
  s.preview={...preview,canAccept:false,reason:'金額格式有誤'};
  await open(p);assert.equal(await p.isVisible('#guardAccept'),false);
  assert.match(await p.innerText('#guardReason'),/金額/);
  await p.click('#guardRestore');await p.click('#guardPreview');
  s.preview={...preview,canRestore:false};
  await open(p);assert.equal(await p.isVisible('#guardRestore'),false);
  assert.equal(await p.isDisabled('#guardApply'),true);
  await p.click('#guardPreview');
  s.preview={...preview,canAccept:false,canRestore:false};
  await open(p);assert.equal(await p.isVisible('#guardApply'),false);
  await p.click('#guardPreview');s.preview=preview;
  for(const [mode,error] of [['error','recovery_stale'],['error','recovery_backup'],['offline',true],['badAck',true]]){
    await open(p);await p.click('#guardAccept');
    s[mode]=error;
    await p.click('#guardApply');await p.waitForSelector('#guardResult');
    assert.equal(await p.isVisible('#guardApply'),false);
    assert.equal(await p.isVisible('#guardPreview'),true);
    assert.equal(await p.locator('#guardResult a').count(),0);
    assert.deepEqual(await read(p),before);
    s[mode]=null
  }
  assert.equal(s.requests.filter(r=>r.action==='batch').length,0);
  await s.done()
}
async function stale(browser,apply){
  const s=await setup(browser),p=s.p;
  await s.pause();await draft(p);
  const before=await read(p);
  if(apply){await open(p);await p.click('#guardRestore')}
  let resolve;s.delay=new Promise(done=>resolve=done);
  const started=p.waitForRequest(origin+'/api');
  await p.click(apply?'#guardApply':'#guardPreview');await started;
  assert.equal(await p.isDisabled('#guardRetry'),true);
  if(apply)assert.equal(await p.isDisabled('#guardApply'),true);
  const peer=await s.context.newPage();await peer.goto(origin+'/#budget');await peer.waitForSelector('#ledgerGuard');
  const reply=p.waitForResponse(origin+'/api');
  if(apply){
    await peer.evaluate(c=>localStorage.setItem('ledger.cfg',JSON.stringify({...c,sheet:'other'})),cfg);
    await p.waitForSelector('#ledgerGuard',{state:'hidden'})
  }else{
    await peer.evaluate(()=>pauseLedger({sheetTab:'其他',reason:'layout'}));
    await p.waitForSelector('#guardPreview',{state:'hidden'})
  }
  resolve();await (await reply).finished();await p.evaluate(()=>sync());
  assert.equal(await p.isVisible('#guardReview'),false);
  assert.equal(await p.isVisible('#guardResult'),false);
  assert.equal(await p.locator('#guardRows article').count(),0);
  const after=await read(p);
  assert.deepEqual(after.cache,before.cache);
  assert.deepEqual(after.ops,before.ops);
  assert.equal(s.requests.filter(r=>r.action==='batch').length,0);
  await s.done()
}
async function fallback(browser){
  for(const old of [false,true]){
    const s=await setup(browser,320,old),p=s.p;
    await s.pause(old?'changed':'layout');
    assert.match(await p.innerText('#guardHelp'),/查看版本記錄/);
    assert.equal(await p.isVisible('#guardHelp'),true);
    assert.equal(await p.isVisible('#guardPreview'),false);
    await s.done()
  }
}
(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try{
    await approve(browser,false,320);
    await approve(browser,true,375);
    await errors(browser);
    await stale(browser,false);
    await stale(browser,true);
    await fallback(browser);
    console.log('PASS ledger diff, XSS, accept/restore, explicit retry and single draft upload, bad ACK, stale preview, backup failure, offline, changed account, old cache, 320/375px')
  }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
