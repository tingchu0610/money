// Offline integration tests for private US daily quotes. No actual credentials or network.
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const code=fs.readFileSync(path.join(__dirname,'..','worker','worker.js'),'utf8').split('export { runQuotes')[0];
const make=new Function('fetch','Date',code+'\nreturn {api,sha,quoteAccess,watchUs,pxCtx,valueHold,runQuotes,stockQuotes,stockBackfill,stockSave,HEAD,listStock};');
async function setup() {
  let now=Date.parse('2026-12-16T23:35:00Z'), ticks=[], status=200, px=150, day='2026-12-16', approved=false;
  const store=new Map(), secret='tgm_live_'+'0'.repeat(40);
  const LEDGER={async get(k){return store.get(k)??null},async put(k,v){store.set(k,v)},async delete(k){store.delete(k)},
    async list({prefix}){return {list_complete:true,keys:[...store.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name}))}}};
  const owner={sub:'one',email:'owner@example.invalid'}, outsider={sub:'two',email:'someone@example.invalid'};
  const env={TGM_OWNER_EMAIL:owner.email,ENC_KEY:Buffer.alloc(32,9).toString('base64'),LEDGER};
  class Clock extends Date{static now(){return now} constructor(...args){super(...(args.length?args:[now]))}}
  function fake(url,init={}) {
    const json=(v,s=200)=>new Response(JSON.stringify(v),{status:s});
    const u=new URL(url);
    assert.equal(u.origin,'https://tgmcharts.com');
    assert.equal(init.redirect,'manual');
    assert(init.signal instanceof AbortSignal);
    if(u.pathname.endsWith('/device'))return json({device_code:'private-code',user_code:'ABCD-EFGH',interval:5,expires_in:600});
    if(u.pathname.endsWith('/token')){
      assert.equal(init.body.get('device_code'),'private-code');
      return approved?json({api_key:secret}):json({error:'authorization_pending'},400)
    }
    const symbol=u.pathname.split('/').pop();
    ticks.push([url,init.headers?.Authorization===('Bearer '+secret),init.body]);
    if(status!==200)return json({},status);
    return json({symbol,currency:'USD',name:'Example',price:{lastClose:px,lastCloseDate:day,lastCloseStatus:'final',latestPrice:9999}})
  }
  const w=make(fake,Clock);
  for(const u of [owner,outsider]){
    store.set('s:'+await w.sha(u.sub),u.sub);store.set('u:'+u.sub,JSON.stringify(u));
  }
  store.set('fx:hist',JSON.stringify([['2026-12-16',32]]));
  const api=(action,more={},sub='one')=>w.api(env,{session:sub,action,...more},'https://test.invalid');
  return {w,env,store,ticks,api,owner,secret,approve(){approved=true},setStatus(x){status=x},
    setTime(v){now=Date.parse(v)},setDay(v){day=v},
    next(){now+=86400000;px=155;day='2026-12-17'},now:()=>now};
}
test('private device grant, exact ticker, cache, storage isolation, disconnect',async()=>{
  const f=await setup(),{api,env,store,ticks,w,owner,secret}=f;
  await assert.rejects(api('usLinkStart',{},'two'),e=>e.status===403);
  const start=await api('usLinkStart');
  assert.equal(start.code,'ABCD-EFGH');assert(!JSON.stringify(start).includes('private-code'));
  const check=()=>api('usLinkCheck',{ticket:start.ticket});
  assert((await check()).pending);f.approve();assert((await check()).linked);
  assert(![...store.values()].some(x=>x.includes(secret)));
  const ids=['US:AAPL'];
  assert.equal((await api('stockSearch',{q:'AAPL'})).items[0].id,ids[0]);
  assert.equal(ticks.length,0);
  const j=await api('stockQuotes',{ids});
  assert.equal(j.quotes[ids[0]].p,150);assert.equal(j.meta.usSource,'TGMCharts');assert(!JSON.stringify(j).includes(secret));
  const ee=await w.quoteAccess(env,owner), p=w.pxCtx(ee), at=new Date(f.now()).toISOString();
  const v=await w.valueHold(p,[{id:ids[0],shares:'2'}],at,at,0);
  assert.equal(v.twd,9600);
  assert.deepEqual(ticks,[['https://tgmcharts.com/api/v1/summary/AAPL',true,undefined]]);
  const other=await api('stockQuotes',{ids},'two');
  assert.equal(other.quotes[ids[0]],null);assert.equal(other.meta.usCanLink,false);
  await w.watchUs(p,'ledger-id',ids);
  f.next();
  await w.runQuotes(env,Date.parse('2026-12-17T22:15:00Z'));
  assert.equal(ticks.length,2);assert.equal((await api('stockQuotes',{ids})).quotes[ids[0]].p,155);
  const y=await api('stockQuotes',{ids,at});assert.equal(y.quotes[ids[0]].p,150);
  await api('usUnlink');assert.equal((await api('stockQuotes',{ids})).quotes[ids[0]],null);
});
test('TGM refuses bad key and limits calls without discarding last close',async()=>{
  const f=await setup(), {api,env,secret,ticks}=f;env.TGM_KEY=secret;
  const ids=['US:VOO'];
  await api('stockQuotes',{ids});f.next();f.setStatus(429);
  const j=await api('stockQuotes',{ids});assert.equal(j.quotes[ids[0]].p,150);
  assert.match(j.meta.usNotice,/額度/);await api('stockQuotes',{ids:['US:TSLA']});assert.equal(ticks.length,2);
  assert.equal((await api('stockQuotes',{ids},'two')).quotes[ids[0]],null);
  delete env.TGM_OWNER_EMAIL;
  assert.equal((await api('stockQuotes',{ids})).quotes[ids[0]],null);
});
test('new price cannot leak into historical value; valid offline ledger rate survives first sync',async()=>{
  const f=await setup(),{api,env,owner,secret,w}=f;env.TGM_KEY=secret;
  const j=await api('stockQuotes',{ids:['US:BRK.B'],at:'2026-12-15T23:00:00.000Z'});
  assert.equal(j.quotes['US:BRK.B'],null);
  const at='2026-12-15T10:00:00.000Z';
  const v=await w.valueHold(w.pxCtx(await w.quoteAccess(env,owner)),[{id:'US:BRK.B',shares:'10',mp:'100',mpAt:at}],at,at,31,32);
  assert.equal(v.twd,32000);
});
test('a late official close replaces yesterday after a pre-cron lookup, without polling an up-to-date close',async()=>{
  const f=await setup(),{api,env,owner,w,ticks,secret}=f;env.TGM_KEY=secret;
  const ids=['US:AAPL'];
  const ctx=w.pxCtx(await w.quoteAccess(env,owner));
  await w.watchUs(ctx,'my-test-sheet',ids);
  f.setTime('2026-12-17T21:45:00Z');
  await api('stockQuotes',{ids});
  f.setTime('2026-12-17T22:15:00Z');
  await w.runQuotes(env,f.now());
  const early=await api('stockQuotes',{ids});
  assert.match(early.meta.usNotice,/2026-12-16/);
  assert.equal(ticks.length,2);
  f.setDay('2026-12-17');f.setTime('2026-12-17T23:30:00Z');
  await w.runQuotes(env,f.now());
  const done=await api('stockQuotes',{ids});
  assert.equal(done.meta.usNotice,'');assert.equal(done.quotes[ids[0]].d,'2026-12-17');assert.equal(ticks.length,3);
});
test('13 distinct cold symbols use at most 12 calls at once, then continue from cache',async()=>{
  const f=await setup(),{api,env,ticks,secret}=f;env.TGM_KEY=secret;
  const ids=Array.from('ABCDEFGHIJKLM',s=>'US:'+s);
  const first=await api('stockQuotes',{ids});
  assert.match(first.meta.usNotice,/分批/);assert.equal(ticks.length,12);
  const second=await api('stockQuotes',{ids});
  assert.equal(second.meta.usNotice,'');assert.equal(ticks.length,13);
  assert.equal(Object.values(second.quotes).filter(Boolean).length,13);
});
test('revoked grant is reported even when only the pause is cached, no cross-account notices',async()=>{
  const f=await setup(),{api,env,secret,ticks}=f;env.TGM_KEY=secret;
  const ids=['US:AAPL'];
  await api('stockQuotes',{ids});
  f.next();f.setStatus(401);
  const j=await api('stockQuotes',{ids});
  assert.equal(j.meta.usAuthExpired,true);
  assert.equal(j.quotes[ids[0]].p,150);
  assert.equal(j.quotes[ids[0]].stale,true);
  assert.equal(j.quotes[ids[0]].expires,'2026-12-17T22:15:00.000Z');
  const j2=await api('stockQuotes',{ids:[]});
  assert.equal(j2.meta.usAuthExpired,true);
  assert.equal((await api('stockQuotes',{ids},'two')).meta.usAuthExpired,false);
  assert.equal(ticks.length,2);
});
test('third evening attempt fills a late close; later rounds reuse a confirmed date',async()=>{
  const f=await setup(),{api,env,owner,w,ticks,secret}=f;env.TGM_KEY=secret;
  const ids=['US:AAPL'];
  await w.watchUs(w.pxCtx(await w.quoteAccess(env,owner)),'test',ids);
  const tick=async t=>{f.setTime(t);return w.runQuotes(env,f.now())};
  await tick('2026-12-17T22:15:00Z');
  await tick('2026-12-17T23:30:00Z');
  assert.equal(ticks.length,2);
  f.setDay('2026-12-17');
  const log=await tick('2026-12-18T00:45:00Z');
  assert.equal(log.find(r=>r.mk==='US').d,'2026-12-17');
  await tick('2026-12-18T02:00:00Z');
  const result=await api('stockQuotes',{ids});
  assert.equal(result.quotes[ids[0]].d,'2026-12-17');
  assert.equal(result.quotes[ids[0]].stale,false);
  assert.equal(result.meta.expected.US,'2026-12-17');
  assert.equal(ticks.length,3);
});
test('an untrusted redirect is never followed, and last-known prices survive',async()=>{
  const f=await setup(),{api,env,secret,ticks}=f;env.TGM_KEY=secret;
  const ids=['US:AAPL'];await api('stockQuotes',{ids});
  f.next();f.setStatus(302);
  const j=await api('stockQuotes',{ids});
  assert.match(j.meta.usNotice,/無法更新/);
  assert.equal(j.quotes[ids[0]].p,150);assert.equal(ticks.length,2);
});
test('clock-driven expiration excludes weekends and handles New York daylight saving',async()=>{
  const f=await setup(),{api,env,secret}=f;env.TGM_KEY=secret;
  f.setTime('2026-06-05T22:00:00Z');f.setDay('2026-06-05');
  const ids=['US:AAPL'], first=await api('stockQuotes',{ids});
  assert.equal(first.quotes[ids[0]].expires,'2026-06-08T21:15:00.000Z');
  f.setTime('2026-06-08T21:14:00Z');
  const early=await api('stockQuotes',{ids});
  assert.equal(early.quotes[ids[0]].stale,false);assert.equal(early.meta.expected.US,'2026-06-05');
  f.setTime('2026-06-08T21:15:00Z');
  const late=await api('stockQuotes',{ids});
  assert.equal(late.quotes[ids[0]].stale,true);assert.equal(late.meta.expected.US,'2026-06-08');
});
