// node --test tests/dolt-schedule85.cjs
// Run the cron handler with local market data and a synthetic KV.
'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const src=fs.readFileSync(path.join(__dirname,'..','worker','worker.js'),'utf8').split('export { runQuotes')[0];
const nyDate='2026-12-18'; // Friday US, next-day publication on Saturday in Taiwan
function lab(){
  let now=Date.parse('2026-12-19T05:45:00Z');
  class Clock extends Date{static now(){return now}constructor(...a){super(...(a.length?a:[now]))}}
  const ttl=new Map(),kv=new Map(),calls=[],env={DOLT_US:'stage-v85',TGM_OWNER_EMAIL:'admin@example.invalid',TGM_KEY:'not-for-use',MASSIVE_KEY:'not-for-use',
    LEDGER:{get:async k=>ttl.get(k)<=now?null:kv.get(k),delete:async k=>kv.delete(k),
      put:async(k,v,o)=>{ttl.set(k,o?.expirationTtl?now+o.expirationTtl*1000:Infinity);kv.set(k,v)}}};
  const rows=['AAPL','MSFT','NVDA','SPY','QQQ','VOO'].map(code=>[code,'125.7700']);
  while(rows.length<10030)rows.push(['S'+rows.length,'3.0000']);
  const state={dates:[nyDate],outage:'',size:rows.length};
  const mock=async (url,init)=>{
    const u=new URL(url),q=u.searchParams.get('q');calls.push({url,init,q});
    const response=(rows,status='success')=>new Response(JSON.stringify({data:{status,rows}}),{status:200});
    if(q.startsWith('SELECT message'))return response(state.dates.map(d=>['ohlcv '+d+' update']));
    if(state.outage==='http')return new Response(null,{status:503});
    if(state.outage==='offline')throw new TypeError('offline');
    if(q.startsWith('SELECT COUNT'))return response([[String(state.size)]]);
    return response(rows,state.outage||'success')
  };
  const engine=vm.runInNewContext(src+'\n({doltDaily,runQuotes,DOLT_INDEX,quoteAccess,stockQuotes})',
    {URL,Date:Clock,crypto:webcrypto,TextEncoder,btoa,AbortSignal,fetch:mock,Response});
  const stored=()=>JSON.parse(kv.get(engine.DOLT_INDEX)||'[]').map(x=>x.d);
  const daily=at=>{now=Date.parse(at);return engine.doltDaily(env,now)};
  return {kv,calls,env,rows,state,engine,stored,daily}
}
test('Production cron loads an empty market cache on the first tick without credentials',async()=>{
  const {env,calls,engine,stored}=lab();
  env.APP_ORIGIN='https://money.doublebearstudio.com';
  delete env.DOLT_US;
  const at=Date.parse('2026-12-19T12:30:00Z');
  const log=await engine.runQuotes(env,at);
  assert.equal(log[0].src,'DoltHub');assert.equal(log[0].ok,true);
  assert.deepEqual(stored(),[nyDate]);assert.equal(calls.length,3);
  await engine.runQuotes(env,at+900000);
  assert.equal(calls.length,3);
});
test('Saturday Taiwan run ingests US Friday closes once and does not leak keys, users or positions',async()=>{
  const {env,calls,engine,stored}=lab();
  const at=Date.parse('2026-12-19T05:45:00Z');
  const log=await engine.runQuotes(env,at);
  assert.equal(log.length,1);assert.equal(log[0].ok,true);
  assert.equal(log[0].n,10030);assert.equal(log[0].src,'DoltHub');assert.equal(log[0].fresh,true);
  assert.deepEqual(stored(),[nyDate]);assert.equal(calls.length,3);
  for(const {url,init} of calls){
    const u=new URL(url);
    assert.equal(u.origin,'https://www.dolthub.com');assert.equal(u.pathname,'/api/v2/databases/post-no-preference/stocks/sql');
    assert.equal(u.searchParams.get('ref'),'master');assert.match(u.searchParams.get('q'),/^SELECT /);
    assert.equal(init.redirect,'manual');assert.deepEqual(Object.keys(init.headers),['Accept']);
    assert.doesNotMatch(url,/key|admin|user|sheet|AAPL|account|NVDA|shares|watch/i)
  }
  await engine.runQuotes(env,at+15*60000);assert.equal(calls.length,3);
  assert.equal((await engine.runQuotes(env,at+86400000)).length,0);assert.equal(calls.length,3)
});
test('Late release: return prior data with its date until the next confirmed day arrives',async()=>{
  const {env,engine,stored,daily,calls,state}=lab();
  state.dates=['2026-12-17'];
  await daily('2026-12-18T05:45:00Z');
  assert.deepEqual(stored(),['2026-12-17']);
  await daily('2026-12-19T05:30:00Z');assert.equal(calls.length,3);
  const lag=await daily('2026-12-19T05:45:00Z');assert.equal(lag.fresh,false);
  const previous=await engine.stockQuotes(await engine.quoteAccess(env,{email:'second@example.invalid'}),['US:AAPL'],'2026-12-19T05:45:00.000Z');
  assert.equal(previous.quotes['US:AAPL'].d,'2026-12-17');
  assert.equal(previous.quotes['US:AAPL'].stale,true);
  assert.deepEqual(stored(),['2026-12-17']);
  state.dates.unshift(nyDate);
  assert.equal((await daily('2026-12-19T06:00:00Z')).ok,true);
  assert.deepEqual(stored(),['2026-12-17',nyDate])
});
test('A timeout inside HTTP 200, dropped response, 503 or short market must not displace a good day',async()=>{
  const {stored,state,daily}=lab();state.dates=['2026-12-17'];
  await daily('2026-12-18T05:45:00Z');state.dates.unshift(nyDate);
  for(const fault of ['row_limit','timeout','offline','http','short']){
    state.outage=fault==='short'?'':fault;if(fault==='short')state.size++;
    const r=await daily('2026-12-19T05:45:00Z');
    assert(!r.ok);assert.equal(r.d,'2026-12-17');assert.deepEqual(stored(),['2026-12-17'])
  }
  state.size--;
  assert.equal((await daily('2026-12-19T06:00:00Z')).ok,true);
  assert.deepEqual(stored(),['2026-12-17',nyDate])
});
test('When several sessions were missed, publish the current one before backfilling the gap',async()=>{
  const {stored,daily,state}=lab();
  state.dates=['2026-12-16'];await daily('2026-12-17T05:45:00Z');
  state.dates=['2026-12-18','2026-12-17','2026-12-16'];
  await daily('2026-12-19T05:45:00Z');assert.deepEqual(stored(),['2026-12-16','2026-12-18']);
  await daily('2026-12-19T06:00:00Z');assert.deepEqual(stored(),['2026-12-16','2026-12-17','2026-12-18'])
});
