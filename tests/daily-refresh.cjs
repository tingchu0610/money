// node --test tests/daily-refresh.cjs
// The real scheduled handler runs against a synthetic clock, network and KV.
// Nothing touches an account, a Google spreadsheet or a deployed Worker.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(__dirname,'..','worker','worker.js'),'utf8')
  .replace(/^export \{[^}]*\};/m,'').replace('export default {','const worker = {');
const make = new Function('Date','fetch',src + '\nreturn {worker,quoteAccess,pxCtx,watchUs,pxWatch,seal,tgmSlot,HEAD,stockSave,stockBackfill,doOp,listStock};');
const IDs = ['TW:2330','TWO:6488','US:AAPL'];
const holdings = IDs.map((id,i)=>({id,shares:['2','3','1'][i]}));
const minute = 60000;
const at = (d,hm) => Date.parse(d+'T'+hm+':00Z');
const iso = n => new Date(n).toISOString();

async function simulation(days,nyPublish,{retryAfter,regressedDay,extraWatch=[]}={}) {
  let now = at(days[0],'05:45');
  class Clock extends Date {
    static now() { return now; }
    constructor(...args) { super(...(args.length?args:[now])); }
  }
  const records = new Map(), requests = [], unexpected = [];
  const LEDGER = {
    async get(k) {
      const item=records.get(k);
      return item && item.until>now ? item.value : null;
    },
    async put(k,value,opts={}) {
      records.set(k,{value,until:now+(opts.expirationTtl || Infinity)*1000});
    },
    async delete(k) { records.delete(k); },
    async list({prefix}) {
      return {keys:[...records].filter(([name,r])=>name.startsWith(prefix)&&r.until>now)
        .map(([name])=>({name})),list_complete:true};
    }
  };
  const owner={sub:'offline-test',email:'offline@example.invalid'};
  const env={LEDGER,TGM_OWNER_EMAIL:owner.email,ENC_KEY:Buffer.alloc(32,1).toString('base64')};
  // A real encrypted grant path, with a deliberately unusable test string.
  const offline='synthetic-local-grant';
  const network=async (url,init={})=>{
    const u=new URL(url), json=x=>Response.json(x);
    const day=now>=at(days[1],'00:00')?1:0, date=days[day];
    const roc=String(+date.slice(0,4)-1911)+date.slice(5).replace('-','');
    const note = mk => requests.push([mk,iso(now)]);
    // Both full-market endpoints reject partial responses (<500 valid closes).
    const fill=(row,key)=>json(Array.from({length:600},(_,i)=>
      i ? {...row,[key]:String(7000+i)} : row));
    if(u.hostname==='openapi.twse.com.tw'){
      note('TW');
      return fill({Date:roc,Code:'2330',Name:'上市測試',OpeningPrice:100+10*day,ClosingPrice:105+10*day},'Code');
    }
    if(u.hostname==='www.tpex.org.tw' && u.pathname.includes('tpex_mainboard_quotes')){
      note('TWO');
      return fill({Date:roc,SecuritiesCompanyCode:'6488',CompanyName:'上櫃測試',Open:50+10*day,Close:55+10*day},'SecuritiesCompanyCode');
    }
    if(u.hostname==='cpx.cbc.gov.tw'){
      note('FX');
      return json([{Date:date,NTD_USD:30+day}]);
    }
    const symbol=u.pathname.split('/').at(-1);
    if(u.hostname==='tgmcharts.com'&&u.pathname==='/api/v1/summary/'+symbol&&
      (symbol==='AAPL'||extraWatch.includes('US:'+symbol))&&
      init.headers?.Authorization==='Bearer '+offline&&!init.body&&!u.search){
      note('US');
      if(symbol!=='AAPL')return json({symbol,currency:'USD',price:{lastClose:25,lastCloseDate:date,lastCloseStatus:'final'}});
      if(retryAfter && now===at(days[1],nyPublish))
        return new Response('{}',{status:429,headers:{'Retry-After':String(retryAfter)}});
      if(regressedDay && now===at(days[1],nyPublish))
        return json({symbol:'AAPL',currency:'USD',price:{lastClose:25,lastCloseDate:regressedDay,lastCloseStatus:'final'}});
      // Day 2 returns yesterday's close during the first scheduled attempt.
      const ready=now>=at(days[1],nyPublish)+75*minute;
      return json({symbol:'AAPL',currency:'USD',price:{lastClose:ready?210:200,
        lastCloseDate:days[ready?1:0],lastCloseStatus:'final',latestPrice:9999}});
    }
    unexpected.push(u.hostname+u.pathname);
    throw Error('unexpected fixture request');
  };
  const w=make(Clock,network);
  await LEDGER.put(await w.tgmSlot(env),JSON.stringify({sub:owner.sub,sealed:await w.seal(env,offline)}));
  const privateEnv=await w.quoteAccess(env,owner), init=w.pxCtx(privateEnv);
  await w.watchUs(init,'simulated-book',IDs);
  if(extraWatch.length)await w.watchUs(init,'other-simulated-book',extraWatch);
  await w.pxWatch(privateEnv,init,IDs);
  const book={dirty:new Set(),...Object.fromEntries(Object.keys(w.HEAD).map(t=>[t,[]]))};
  const op={oid:'daily_fixture',base:'',v:{mode:'hold',id:'daily',pid:'main',holdings,at:iso(at(days[0],'00:30'))}};
  w.stockSave(book,op);
  assert.equal(op._ok,true);book.appFrom={};
  // Simulate all fifteen-minute ticks. No app lookup can repair a missed quote.
  async function runUntil(t) {
    while(now<=t){
      const jobs=[];
      await w.worker.scheduled({cron:'*/15 * * * *',scheduledTime:now},env,{waitUntil:p=>jobs.push(p)});
      assert(jobs.length);await Promise.all(jobs);
      now+=15*minute;
    }
    assert.deepEqual(unexpected,[]);
  }
  // stockBackfill consumes only the prices the scheduled handler has stored.
  async function sync() {
    const n=requests.length;
    const rows=await w.stockBackfill(w.pxCtx(privateEnv),book,0);
    assert.equal(requests.length,n,'valuation unexpectedly fetched a missing quote');
    w.doOp(book,{op:'valUpsert',rows});book.appFrom={};book.cells=[];
    return w.listStock(book).val;
  }
  return {runUntil,sync,calls:mk=>requests.filter(r=>r[0]===mk).map(r=>r[1]),
    get:async k=>JSON.parse(await LEDGER.get(k)),requests};
}

for(const [season,days,publish,close] of [
  ['winter',['2026-12-17','2026-12-18'],'22:15','21:00'],
  ['summer',['2026-06-04','2026-06-05'],'21:15','20:00']
]) test('scheduled two-day TWSE, TPEx, USD and TGM closes, delayed US report and weekend ('+season+')',async()=>{
  const f=await simulation(days,publish);
  const [a,b]=days;
  await f.runUntil(at(a,'05:45'));
  assert.equal(f.requests.length,0);
  await f.runUntil(at(a,'06:00')); // Taiwan 14:00
  for(const mk of ['TW','TWO'])assert.deepEqual(await f.get('px:days:'+mk),[a]);
  await f.runUntil(at(a,publish)-15*minute);
  assert.deepEqual(f.calls('US'),[]);
  await f.runUntil(at(a,publish));
  assert.deepEqual(f.calls('US'),[iso(at(a,publish))]);
  await f.runUntil(at(b,publish));
  for (const mk of ['TW','TWO']) assert.deepEqual(await f.get('px:days:'+mk),days);
  assert.deepEqual(await f.get('fx:hist'),[[a,30],[b,31]]);
  const early=await f.sync();
  assert.equal(early.at(-1).twd,2*115+3*65+200*31);
  assert(early.at(-1).q.includes('US='+a));
  assert(!early.some(v=>v.at===iso(at(b,close))));
  await f.runUntil(at(b,publish)+75*minute);
  const values=await f.sync();
  const closes=values.filter(v=>days.some(d=>v.at===iso(at(d,close))));
  assert.deepEqual(closes.map(v=>v.twd),[2*105+3*55+200*30,2*115+3*65+210*31]);
  assert.deepEqual(closes.map(v=>v.status),['完整','完整']);
  assert.equal(values.find(v=>v.at===iso(at(b,'01:00'))).twd,2*110+3*60+200*30);
  assert.equal(values.find(v=>v.at===iso(at(b,'05:30'))).twd,2*115+3*65+200*30);
  assert.equal(new Set(values.map(v=>v.at)).size,values.length);
  assert.deepEqual((await f.sync()).map(v=>v.twd),values.map(v=>v.twd));
  await f.runUntil(at(b,'00:00')+3*86400000+5*3600000); // Monday 13:00 Taipei
  assert.deepEqual(f.calls('US'),[iso(at(a,publish)),iso(at(b,publish)),iso(at(b,publish)+75*minute)]);
  for(const mk of ['TW','TWO','FX'])assert(f.calls(mk).every(t=>t.slice(0,10)<=b));
});

test('US quota cooldown retains the prior close, never announces it as updated, then recovers unattended',async()=>{
  const days=['2026-12-17','2026-12-18'], publish='22:15', [a,b]=days;
  const first=at(a,publish), throttled=at(b,publish);
  const f=await simulation(days,publish,{retryAfter:7200});
  const usLog=async()=> (await f.get('px:log')).filter(r=>r.mk==='US');
  await f.runUntil(throttled);
  assert.deepEqual(f.calls('US'),[iso(first),iso(throttled)]);
  const denied=(await usLog()).at(-1);
  assert.equal(denied.at,iso(throttled));
  assert.equal(denied.ok,false);
  await f.runUntil(throttled+75*minute);
  assert.deepEqual(f.calls('US'),[iso(first),iso(throttled)],'Retry-After must prevent new calls');
  const stale=await f.sync();
  assert.equal(stale.at(-1).twd,2*115+3*65+200*31);
  assert(stale.at(-1).q.includes('US='+a));
  assert(!stale.some(v=>v.at===iso(at(b,'21:00'))));
  assert(!(await usLog()).some(r=>r.at>=iso(throttled)&&r.ok),
    'A cached prior close is not confirmation of the current trading day');
  await f.runUntil(throttled+150*minute);
  assert.deepEqual(f.calls('US'),[iso(first),iso(throttled),iso(throttled+150*minute)]);
  const recovered=(await usLog()).at(-1);
  assert.equal(recovered.ok,true);assert.equal(recovered.d,b);
  const final=await f.sync();
  assert.equal(final.at(-1).twd,2*115+3*65+210*31);
  assert.equal(final.filter(v=>v.at===iso(at(b,'21:00'))).length,1);
});

test('TGM reply older than the cached close does not mark the new day successful',async()=>{
  const days=['2026-12-17','2026-12-18'], publish='22:15', [a,b]=days;
  const f=await simulation(days,publish,{regressedDay:'2026-12-16'});
  await f.runUntil(at(b,publish));
  const log=async()=> (await f.get('px:log')).filter(r=>r.mk==='US').at(-1);
  const last=await log();
  assert.equal(last.at,iso(at(b,publish)));
  assert.equal(last.ok,false);
  const kept=(await f.sync()).at(-1);
  assert(kept.q.includes('US='+a));
  assert.equal(kept.twd,2*115+3*65+200*31);
  await f.runUntil(at(b,publish)+75*minute);
  const next=await log();
  assert.equal(next.ok,true);assert.equal(next.d,b);
  assert.equal((await f.sync()).at(-1).twd,2*115+3*65+210*31);
});

test('two watchlists with overlapping US tickers schedule each close once across successive batches',async()=>{
  const days=['2026-12-17','2026-12-18'], publish='22:15', first=at(days[0],publish);
  const extraWatch=['US:AAPL',...Array.from('ABCDEFGHIJKL',s=>'US:T'+s)];
  const f=await simulation(days,publish,{extraWatch});
  await f.runUntil(first);
  assert.equal(f.calls('US').length,12);
  await f.runUntil(first+15*minute);
  assert.equal(f.calls('US').length,13);
  await f.runUntil(first+165*minute);
  assert.equal(f.calls('US').length,13,'confirmed symbols must not be fetched again');
  assert.equal((await f.sync()).at(-1).twd,2*105+3*55+200*30);
});
