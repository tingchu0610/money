// node --test tests/dolt85.cjs
// Everything here is synthetic. No Sheets, credentials, saved holdings or live API.
'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {webcrypto}=require('node:crypto');
const vm=require('node:vm');
const source=readFileSync(join(__dirname,'..','worker','worker.js'),'utf8').split('export { runQuotes')[0];
const today='2026-12-17T11:30:00.000Z', now=Date.parse(today);
const d1='2026-12-15',d2='2026-12-16',close=d2+'T21:00:00.000Z',before=d2+'T20:59:59.999Z';
const admin={sub:'a',email:'owner@example.invalid'},member={sub:'b',email:'member@example.invalid'};
const plain=x=>JSON.parse(JSON.stringify(x));
class Clock extends Date {
  static now(){return now}
  constructor(...args){super(...(args.length?args:[now]))}
}
function fixture(t){
  const kv=new Map([['fx:hist',JSON.stringify([[d1,32],[d2,33],['2026-12-17',33.12]])]]);
  const reads=[],writes=[],outbound=[];
  const env={DOLT_US:'stage-v85',LEDGER:{
    async get(k){reads.push(k);return kv.get(k)??null},
    async put(k,v){writes.push(k);kv.set(k,v)}
  }};
  const w=vm.runInNewContext(source+
    '\n({quoteAccess,usLink,doltStore,doltEvents,DOLT_INDEX,pxCtx,stockSearch,stockQuotes,valueHold,evalTimes})',
    {Date:Clock,crypto:webcrypto,TextEncoder,btoa,URL,AbortSignal,
      fetch:async()=>{outbound.push(1);throw Error('Network access forbidden')}});
  t.after(()=>assert.equal(outbound.length,0,'quote paths must not contact live providers'));
  const index=()=>JSON.parse(kv.get(w.DOLT_INDEX)||'[]');
  const store=async day=>w.doltStore(env,day,now);
  return {kv,env,w,index,store,reads,writes}
}
// Exercise the actual minimum market size and packed text format without a local seed file.
function market(d=d2,overrides={},count=10000){
  const fixed={AAPL:326.57,NVDA:123.28,TSLA:363.56,MSFT:422.29,QQQ:638.94,SPY:696.15,VOO:639.83,
    'BRK.B':558.17,'ABR$D':20,ABR:77,'A01':1.1,'A1':9,...overrides};
  const rows=Object.entries(fixed).map(([s,v])=>[s,Number(v).toFixed(4)]);
  for(let i=rows.length;i<count;i++)rows.push(['Z'+String(i).padStart(5,'0'),'2.0000']);
  return {d,count,rows}
}
const holding=(symbol,shares='1')=>({id:'US:'+symbol,shares});

test('Dolt stage exposes the same close to the owner, ordinary users and jobs without a private feed',async t=>{
  const {w,env,kv,reads,store}=fixture(t);
  await store(market());
  const privateEnv={...env,TGM_OWNER_EMAIL:admin.email,TGM_KEY:'fake-private',MASSIVE_KEY:'fake-massive'};
  kv.set('px:days:US',JSON.stringify([d2]));
  kv.set('px:d:US:'+d2,JSON.stringify({q:{AAPL:[0,999]}}));
  reads.length=0;
  for(const person of [admin,member,null]){
    const e=await w.quoteAccess(privateEnv,person,!person);
    assert(!e.TGM_KEY&&!e.MASSIVE_KEY&&!e.usCanLink);
    const j=await w.stockQuotes(e,['US:AAPL'],today);
    assert.equal(j.quotes['US:AAPL'].p,326.57);
    assert.equal(j.meta.usOn,true);assert.equal(j.meta.usCanLink,false);
    assert.equal(j.meta.usSource,'DoltHub');assert.equal(j.meta.us,d2);assert.equal(j.meta.usGot,today);
    assert.doesNotMatch(JSON.stringify(j),/fake-private|fake-massive|example\.invalid/);
    if(!person)continue;
    const noKeys={...env,TGM_OWNER_EMAIL:admin.email};
    assert.equal((await w.quoteAccess(noKeys,person)).usCanLink,false);
    for(const action of ['usLinkStart','usLinkCheck','usUnlink'])
      await assert.rejects(w.usLink(noKeys,person,{action}),e=>e.status===403&&e.code==='forbidden');
  }
  assert(!reads.some(k=>/^us:|^px:(days|d):US/.test(k)));
  assert.equal(privateEnv.TGM_KEY,'fake-private');assert.equal(privateEnv.MASSIVE_KEY,'fake-massive')
});

test('Stock search and quotes preserve class suffixes, dollar signs and leading zeros',async t=>{
  const {w,env,store,index,reads}=fixture(t);
  await store(market());
  for(const [q,id,p] of [['abr$d','US:ABR$D',20],['ABR','US:ABR',77],['brk-b','US:BRK.B',558.17],
      ['brk.b','US:BRK.B',558.17],['A01','US:A01',1.1],['A1','US:A1',9]]){
    const match=(await w.stockSearch(env,q)).items.find(x=>x.id===id);
    assert(match,q);assert.equal(match.p,p);assert.equal(match.d,d2)
  }
  reads.length=0;
  const {quotes}=await w.stockQuotes(env,['us:abr$d','US:BRK-B','US:A01','US:A1','US:BRK','US:BRK.B','US:BAD/ID'],today);
  assert.equal(quotes['US:ABR$D'].p,20);
  assert.equal(quotes['US:BRK-B'].p,558.17);
  assert.equal(quotes['US:BRK.B'].p,558.17);
  assert.equal(quotes['US:A01'].p,1.1);assert.equal(quotes['US:A1'].p,9);
  assert.equal(quotes['US:BRK'],null);assert(!Object.hasOwn(quotes,'US:BAD/ID'));
  assert.equal(reads.filter(k=>k===index()[0].key).length,1,'only one market file read for the batch');
  assert.equal((await w.valueHold(w.pxCtx(env),[holding('ABR$D','1.5')],today)).twd,993.6)
});

test('Closes are selected at the New York close, never from a future session',async t=>{
  const {w,env,store,index}=fixture(t);
  await store(market());
  assert.equal((await w.stockQuotes(env,['US:AAPL'],before)).quotes['US:AAPL'],null);
  await store(market(d1,{AAPL:300}));
  assert.deepEqual(index().map(x=>x.d),[d1,d2]);
  const ctx=w.pxCtx(env);
  const all=await w.doltEvents(ctx,'AAPL',before,close);
  assert.deepEqual(plain(all.map(x=>[x.d,x.at,x.p,x.s])),[[d1,d1+'T21:00:00.000Z',300,'c'],[d2,close,326.57,'c']]);
  const times=await w.evalTimes(ctx,[holding('AAPL')],[today,close,before,'2026-12-15T20:59:00.000Z'],before,0);
  assert.deepEqual(plain(times.map(x=>x.twd)),[null,9900,10776.81,10816]);
  assert.equal(times[1].items['US:AAPL'].d,d1);
  assert.equal(times[2].items['US:AAPL'].d,d2);
  assert.equal(times[2].rate,33);assert.equal(times[3].rate,33.12);
  const early=await w.stockQuotes(env,['US:AAPL'],before);
  assert.equal(early.quotes['US:AAPL'].p,300);assert.equal(early.fx.r,33);
  assert.equal((await w.stockQuotes(env,['US:AAPL'],close)).quotes['US:AAPL'].p,326.57)
});

test('One share each of AAPL, NVDA, TSLA converts using the latest available FX, with cents per holding',async t=>{
  const {w,env,store,kv}=fixture(t);
  await store(market());
  const basket=['AAPL','NVDA','TSLA'].map(code=>holding(code));
  const j=await w.stockQuotes(env,basket.map(x=>x.id),today);
  assert.deepEqual(basket.map(x=>j.quotes[x.id].p),[326.57,123.28,363.56]);
  assert.equal(j.fx.r,33.12);assert.equal(j.fx.d,'2026-12-17');
  const v=await w.valueHold(w.pxCtx(env),basket,today,today,41);
  assert.equal(v.status,'完整');assert.equal(v.rate,33.12);
  assert.equal(v.fxSrc,'央行 2026-12-17');assert.equal(v.twd,26940.14);
  assert.equal(v.miss.length,0);assert.equal(v.old.length,0);
  kv.delete('fx:hist');
  const noFx=await w.valueHold(w.pxCtx(env),basket,close,close,0);
  assert.equal(noFx.status,'待補');assert.equal(noFx.twd,null);
  assert.deepEqual(plain(noFx.miss),['美元匯率']);
  // The Dec 16 New York close falls on Dec 17 Taipei time. A ledger rate
  // may only fill in for that local day, not the previous New York close.
  assert.equal((await w.valueHold(w.pxCtx(env),basket,close,close,41)).rate,41);
  await store(market(d1));
  const earlier=d1+'T21:00:00.000Z';
  const past=await w.valueHold(w.pxCtx(env),basket,earlier,earlier,41);
  assert.equal(past.twd,null);assert.deepEqual(plain(past.miss),['美元匯率'])
});

test('A missing symbol, an older quote and a not-yet-replicated day are distinguished',async t=>{
  const {w,env,store,kv,index}=fixture(t);
  await store(market(d1,{AAPL:300,OLD:11}));
  await store(market());
  const both=await w.stockQuotes(env,['US:OLD','US:MISSING','US:AAPL'],today);
  assert.equal(both.quotes['US:MISSING'],null);
  assert.equal(both.quotes['US:OLD'].d,d1);assert.equal(both.quotes['US:OLD'].p,11);
  assert.equal(both.quotes['US:OLD'].stale,true);
  assert.equal(both.quotes['US:AAPL'].stale,false);
  const v=await w.valueHold(w.pxCtx(env),[holding('OLD'),holding('MISSING')],today);
  assert.equal(v.twd,null);assert.equal(v.status,'待補');
  assert.deepEqual(plain(v.miss),['MISSING']);assert.deepEqual(plain(v.old),['OLD']);
  kv.delete(index().at(-1).key);
  const ctx=w.pxCtx(env);
  const fallback=await w.valueHold(ctx,[holding('AAPL')],today);
  assert.equal(fallback.items['US:AAPL'].p,300);
  assert.equal(fallback.items['US:AAPL'].d,d1);assert.equal(fallback.items['US:AAPL'].stale,true);
  assert(ctx.gaps.get('US').has(d2))
});

test('An overlapping later lookup cannot erase an earlier day’s valid fallback',async t=>{
  const {w,env,store,index}=fixture(t);
  const days=['2026-12-09','2026-12-10','2026-12-11','2026-12-14',d1,d2];
  for(const d of days)await store(market(d,d===days[0]?{OLD:12}:{}));
  assert.equal(index().length,6);
  const first=d1+'T21:00:00.000Z';
  const alone=await w.doltEvents(w.pxCtx(env),'OLD',first,first,[first]);
  assert.equal(alone.length,1);assert.equal(alone[0].d,days[0]);assert.equal(alone[0].p,12);
  // Dec 16 looks back to Dec 10. Dec 15 must still be able to see Dec 9,
  // even though the two lookups share four sessions with no quote for OLD.
  const together=await w.doltEvents(w.pxCtx(env),'OLD',first,close,[first,close]);
  assert.deepEqual(plain(together),plain(alone));
  const [v]=await w.evalTimes(w.pxCtx(env),[holding('OLD')],[first,close],first);
  assert.equal(v.items['US:OLD'].d,days[0]);assert.equal(v.twd,384)
});

test('Bad market files cannot write data or replace the published index',async t=>{
  const {w,env,store,kv,writes}=fixture(t);
  const day=market();
  await store(day);
  const original=[...kv];
  writes.length=0;
  const altered=(i,code,p)=>({...day,rows:day.rows.with(i,[code,p])});
  for(const invalid of [
    {...day,count:day.count+1}, market(d2,{},8999), market(d2,{},9300),
    {...day,d:'2026-12-17'}, {...day,d:'2026-12-13'}, {...day,d:'2026-02-30'},
    altered(0,'OTHER',2),altered(1,'AAPL',400),altered(0,'AAPL',0),altered(0,'AAPL',-1),
    altered(0,'AAPL','NaN'),altered(0,'AAPL','Infinity'),altered(0,'AAPL','1000000000'),
    altered(0,'AAPL',true),altered(0,'AAPL',[33]),altered(0,'AAPL','0x20'),
    altered(0,'AAPL','1e2'),altered(20,['AAPL'],5),altered(20,321,5),
    {...day,rows:day.rows.with(20,['ZZZZ',12,'extra'])},{...day,rows:day.rows.with(20,'Q1')},
    altered(20,'INVALID\nCODE',33),altered(20,'BRK.B=0',1),altered(20,'',10)
  ])await assert.rejects(store(invalid));
  assert.deepEqual(writes,[]);assert.deepEqual([...kv],original);
  assert.equal((await w.stockQuotes(env,['US:AAPL'],today)).quotes['US:AAPL'].p,326.57)
});

test('Production uses daily closes for all accounts without a provider login, also when a private key exists',async t=>{
  const {w,env,store,reads}=fixture(t);
  await store(market());
  const prod={...env,APP_ORIGIN:'https://money.doublebearstudio.com',TGM_OWNER_EMAIL:admin.email,TGM_KEY:'not-used',MASSIVE_KEY:'not-used'};
  delete prod.DOLT_US;
  for (const user of [member,admin]) {
    const e=await w.quoteAccess(prod,user);
    assert.equal(e.TGM_KEY,'');assert.equal(e.MASSIVE_KEY,'');
    const j=await w.stockQuotes(e,['US:AAPL'],today);
    assert.equal(j.quotes['US:AAPL'].p,326.57);
    assert.equal(j.meta.usSource,'DoltHub');assert.equal(j.meta.usCanLink,false);
    assert.equal((await w.stockSearch(e,'AAPL')).items[0].p,326.57);
  }
  assert(!reads.some(k=>k.startsWith('us:link:')));
  const disabled=await w.quoteAccess({...prod,DOLT_US:'off',MASSIVE_KEY:''},member);
  assert.equal((await w.stockQuotes(disabled,['US:AAPL'],today)).quotes['US:AAPL'],null);
});

test('Other installations require an explicit switch even if KV is physically shared',async t=>{
  const {w,env,store,reads,writes}=fixture(t);
  await store(market());
  writes.length=0;reads.length=0;
  for(const DOLT_US of [undefined,'','stage','true','production']){
    const e=await w.quoteAccess({...env,DOLT_US},member);
    const j=await w.stockQuotes(e,['US:AAPL'],today);
    assert.equal(j.quotes['US:AAPL'],null);
    assert.equal(j.meta.us,'');assert.equal(j.meta.usSource,'');assert.equal(j.meta.usOn,false);
    assert.equal((await w.stockSearch(e,'AAPL')).items.length,0);
    const v=await w.valueHold(w.pxCtx(e),[holding('AAPL')],today);
    assert.equal(v.twd,null);
    await assert.rejects(w.doltStore(e,market(),now));
  }
  assert(!reads.some(k=>k.startsWith('dolt85:')));assert.deepEqual(writes,[])
});
