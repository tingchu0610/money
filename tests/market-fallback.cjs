// node --test tests/market-fallback.cjs
// Offline. Simulate official responses, the Taipei clock and KV's same-key write limit.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {gzipSync} = require('node:zlib');
const fs = require('node:fs'), path = require('node:path');
const src = fs.readFileSync(path.join(__dirname,'..','worker','worker.js'),'utf8').split('export { runQuotes')[0];
const make = new Function('Date','fetch',src+'\nreturn {fetchTw,runQuotes,pxCtx,pxWatch,stockQuotes,stockSearch};');
const today='2026-12-17', roc='1151217', prior='1151216', next='1151218';
const feeds = {
  TW:{
    primary:'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL',
    csv:'https://www.twse.com.tw/exchangeReport/STOCK_DAY_ALL?response=open_data',
    header:'日期,證券代號,證券名稱,成交股數,成交金額,開盤價,最高價,最低價,收盤價,漲跌價差,成交筆數',
    code:'2330',fund:'00400A',src:'TWSE-CSV',open:1050,close:1075
  },
  TWO:{
    primary:'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes',
    csv:'https://www.tpex.org.tw/web/stock/aftertrading/otc_quotes_no1430/stk_wn1430_result.php?l=zh-tw&se=EW&o=data',
    header:'資料日期,代號,名稱,收盤,漲跌,開盤,最高,最低,成交股數,成交金額,成交筆數,最後買價,最後賣價,發行股數,次日漲停價,次日跌停價',
    code:'6488',fund:'00411A',src:'TPEx-CSV',open:310,close:312.5
  }
};
const code=(mk,i)=>i===0?feeds[mk].code:i===1?feeds[mk].fund:mk==='TWO'&&i===849?'020011':String(7000+i);
const name=i=>i===1?'基金測試':'測試公司';
const json=(mk,date=roc,count=850)=>()=>Response.json(Array.from({length:count},(_,i)=>{
  const {open,close}=feeds[mk];
  return mk==='TW'
    ? {Date:date,Code:code(mk,i),Name:name(i),OpeningPrice:open,ClosingPrice:close}
    : {Date:date,SecuritiesCompanyCode:code(mk,i),CompanyName:name(i),Open:open,Close:close};
}));
function csv(mk,{date=roc,count=850,mixed=false,truncate=false}={}) {
  const {header,open,close}=feeds[mk];
  const rows=Array.from({length:count},(_,i)=>{
    const fields=[mixed&&i%2?prior:date,code(mk,i),name(i)];
    if(mk==='TW') fields.push(18869174,207132290,open,close,open,'1,075.00',25,3403);
    else fields.push(close,'+2.50',open,close,open,4652000,42599060,381,312,312.5,473576000,99999.95,0.01);
    return fields.map(x=>'"'+x+'"').join(',');
  });
  const body='\uFEFF'+header+'\r\n'+rows.join('\r\n');
  return ()=>new Response(truncate?body.slice(0,-4):body+'\r\n',{headers:{'Content-Type':'text/csv;charset=utf-8'}});
}
const unavailable=()=>new Response('unavailable',{status:503});
const timeout=()=>{throw new DOMException('timeout','TimeoutError')};
function harness() {
  let now=Date.parse(today+'T06:00:00Z');
  class Clock extends Date {
    static now(){return now}
    constructor(...args){super(...(args.length?args:[now]))}
  }
  const data=new Map(), writes=new Map(), routes=new Map(), calls=[], collisions=[];
  const env={LEDGER:{
    async get(k){return data.get(k)||null},
    async put(k,v){
      if(now-writes.get(k)<1000){collisions.push(k);throw Error('KV write rate limited') }
      data.set(k,v);writes.set(k,now);
    },
    async delete(k){data.delete(k)}
  }};
  const w=make(Clock,async (url,init={})=>{
    calls.push(String(url));
    return (routes.get(String(url))||unavailable)(init);
  });
  return {
    w,env,calls,collisions,
    serve(mk,primary,backup){routes.set(feeds[mk].primary,primary);routes.set(feeds[mk].csv,backup)},
    route:(url,handler)=>routes.set(url,handler),
    get:k=>JSON.parse(data.get(k)||'null'),
    later(minutes=15){now+=minutes*60_000},
    fetch:mk=>w.fetchTw(env,mk,now),
    run:()=>w.runQuotes(env,now)
  };
}

for(const [mk,f] of Object.entries(feeds)){
  test(mk+' valid current JSON requires no backup or redundant writes',async()=>{
    const h=harness();
    h.serve(mk,json(mk),unavailable);
    assert.equal((await h.fetch(mk)).ok,true);
    assert.equal((await h.fetch(mk)).ok,true);
    assert.deepEqual(h.calls,[f.primary,f.primary]);
    assert.deepEqual(h.collisions,[]);
    assert.equal(h.get('px:meta:'+mk+':'+today).done,today);
  });

  for(const [reason,primary] of [
    ['timeout',timeout],['HTTP 503',unavailable],['stale JSON',json(mk,prior)],
    ['short JSON',json(mk,roc,20)],['invalid JSON',()=>new Response('<html>offline</html>')]
  ]) test(mk+' accepts current full-market CSV after '+reason,async()=>{
    const h=harness();
    h.serve(mk,primary,csv(mk));
    const r=await h.fetch(mk);
    assert.equal(r.ok,true,r.err);assert.equal(r.d,today);
    assert.equal(r.fallback,true);assert.equal(r.src,f.src);
    assert.equal(h.calls[0],f.primary);assert.equal(h.calls.at(-1),f.csv);
    const file=h.get('px:d:'+mk+':'+today);
    assert.equal(file.src,f.src);assert.equal(Object.keys(file.q).length,850);
    assert.deepEqual(file.q[f.code],[f.open,f.close,'測試公司']);
    assert.equal(file.q[f.fund][2],'基金測試');
    const fund=(await h.w.stockSearch(h.env,f.fund)).items.find(x=>x.id===mk+':'+f.fund);
    assert.equal(fund.p,f.close);
  });

  for(const [reason,backup] of [
    ['both feeds unavailable',unavailable],['mixed dates',csv(mk,{mixed:true})],
    ['partial market',csv(mk,{count:50})],['future date',csv(mk,{date:next})],
    ['truncated CSV row',csv(mk,{truncate:true})],['invalid CSV',()=>new Response('<html>blocked</html>')]
  ]) test(mk+' rejects '+reason+' without marking a full day',async()=>{
    const h=harness();
    h.serve(mk,unavailable,backup);
    const r=await h.fetch(mk);
    assert.equal(r.ok,false);
    assert(h.calls.includes(f.csv));
    assert.equal(h.get('px:days:'+mk),null);
    assert.equal(h.get('px:d:'+mk+':'+today),null);
    assert.equal(h.get('px:meta:'+mk+':'+today),null);
  });

  test(mk+' older feeds cannot undo a completed day or its search index',async()=>{
    const h=harness();
    h.serve(mk,json(mk),unavailable);
    assert.equal((await h.fetch(mk)).ok,true);
    const key='px:d:'+mk+':'+today, snapshot=h.get(key);
    h.later(60);
    h.serve(mk,json(mk,prior),csv(mk,{date:prior}));
    assert.equal((await h.fetch(mk)).ok,false);
    assert.deepEqual(h.get(key),snapshot);
    assert.equal(h.get('px:days:'+mk).at(-1),today);
    assert.equal((await h.w.stockSearch(h.env,f.code)).items[0].d,today);
  });

  test(mk+' rejects a shorter snapshot even when cutting at a valid row after 600 symbols',async()=>{
    const h=harness(), yesterday='2026-12-16';
    h.serve(mk,json(mk,prior),csv(mk,{date:prior}));
    const stale=await h.fetch(mk);
    assert.equal(stale.ok,false);
    assert.deepEqual(h.get('px:days:'+mk),[yesterday]);
    h.later();
    h.serve(mk,unavailable,csv(mk,{count:600}));
    assert.equal((await h.fetch(mk)).ok,false);
    assert.equal(h.get('px:d:'+mk+':'+today),null);
    assert.deepEqual(h.get('px:days:'+mk),[yesterday]);
    h.later();
    h.serve(mk,unavailable,csv(mk));
    assert.equal((await h.fetch(mk)).ok,true);
    assert.deepEqual(h.get('px:days:'+mk),[yesterday,today]);
  });
}

test('one scheduled tick updates watched TW and TWO with no same-key KV collision',async()=>{
  const h=harness(), ids=['TW:2330','TWO:6488'];
  await h.w.pxWatch(h.env,h.w.pxCtx(h.env),ids);
  h.later();
  h.serve('TW',json('TW'),unavailable);
  h.serve('TWO',timeout,csv('TWO'));
  const log=await h.run();
  assert.deepEqual(h.collisions,[]);
  for(const [i,mk] of ['TW','TWO'].entries()){
    const f=feeds[mk],r=log.find(v=>v.mk===mk);
    assert.equal(r.ok,true,r.err);assert.equal(r.d,today);
    if(mk==='TWO'){assert.equal(r.fallback,true);assert.equal(r.src,f.src)}
    assert.equal(h.get('px:meta:'+mk+':'+today).done,today);
    const byMarket=h.get(mk==='TWO'?'px:w:TWO':'px:w');
    assert.deepEqual(byMarket.s[ids[i]],[[today,f.open,f.close]]);
  }
  const q=await h.w.stockQuotes(h.env,ids);
  assert.equal(q.quotes[ids[0]].p,feeds.TW.close);
  assert.equal(q.quotes[ids[1]].p,feeds.TWO.close);
  h.later();
  assert.deepEqual(await h.run(),[]);
});

test('one market outage leaves the other complete and retries only the missing day',async()=>{
  const h=harness();
  h.serve('TW',json('TW'),unavailable);
  h.serve('TWO',unavailable,unavailable);
  const log=await h.run();
  assert.equal(log.find(v=>v.mk==='TW').ok,true);
  assert.equal(log.find(v=>v.mk==='TWO').ok,false);
  h.serve('TWO',unavailable,csv('TWO'));
  h.later();
  const retry=await h.run();
  assert.deepEqual(retry.map(v=>[v.mk,v.ok,v.src]),[['TWO',true,'TPEx-CSV']]);
  assert.equal(h.calls.filter(x=>x===feeds.TW.primary).length,1);
});

test('legacy shared watch history survives splitting TPEx writes from TWSE writes',async()=>{
  const h=harness(), yesterday='2026-12-16', old=[yesterday,300,305];
  await h.env.LEDGER.put('px:w',JSON.stringify({
    s:{'TW:2330':[[yesterday,1030,1040]],'TWO:6488':[old]},
    t:{'TW:2330':yesterday,'TWO:6488':yesterday}
  }));
  h.later();
  h.serve('TW',json('TW'),unavailable);
  h.serve('TWO',unavailable,csv('TWO'));
  const log=await h.run();
  assert.deepEqual(h.collisions,[]);
  assert.equal(log.filter(x=>x.ok).length,2);
  const expected=[old,[today,feeds.TWO.open,feeds.TWO.close]];
  assert.deepEqual(h.get('px:w:TWO').s,{'TWO:6488':expected});
  const ctx=h.w.pxCtx(h.env);
  assert.deepEqual((await ctx.w('TWO')).s['TWO:6488'],expected);
  assert.deepEqual((await ctx.w('TW')).s['TW:2330'],[[yesterday,1030,1040],[today,1050,1075]]);
});

// Optional test-only TPEx mirror. Never send a portfolio, user identity or credentials.
const mirrorUrl='https://raw.githubusercontent.com/maxhse/tw-stock-data/main/data/ohlcv/2026/2026-12-17.json.gz';
const key='px:d:TWO:'+today, meta='px:meta:TWO:'+today;
const row=[315,320,310,317,12000,3792000,212];
function mirror({date=today,count=850,price=row,modify=()=>{}}={}) {
  const tpex=Object.fromEntries(Array.from({length:count},(_,i)=>[code('TWO',i),price]));
  modify(tpex);
  const bytes=gzipSync(JSON.stringify({date,tpex}));
  return ()=>new Response(bytes,{headers:{'Content-Type':'application/gzip'}});
}
async function seeded({enabled='1',handler=mirror()}={}) {
  const h=harness();
  h.serve('TWO',json('TWO',prior),csv('TWO',{date:prior}));
  await h.fetch('TWO');
  assert.deepEqual(h.get('px:days:TWO'),['2026-12-16']);
  h.later();
  h.calls.length=0;
  h.env.TWO_TEST_MIRROR=enabled;
  h.serve('TWO',unavailable,unavailable);
  h.route(mirrorUrl,handler);
  return h;
}
test('mirror requires explicit test setting, an existing official snapshot and a TPEx outage',async()=>{
  for(const enabled of ['', '0', 'true']) {
    const h=await seeded({enabled});
    assert.equal((await h.fetch('TWO')).ok,false);
    assert.deepEqual(h.calls,[feeds.TWO.primary,feeds.TWO.csv]);
  }
  const blank=harness();
  blank.env.TWO_TEST_MIRROR='1';
  blank.route(mirrorUrl,mirror());
  assert.equal((await blank.fetch('TWO')).ok,false);
  assert.deepEqual(blank.calls,[feeds.TWO.primary,feeds.TWO.csv]);
  const h=await seeded();
  h.serve('TWO',unavailable,csv('TWO'));
  assert.equal((await h.fetch('TWO')).src,'TPEx-CSV');
  assert.deepEqual(h.calls,[feeds.TWO.primary,feeds.TWO.csv]);
  h.serve('TW',unavailable,unavailable);
  h.calls.length=0;
  assert.equal((await h.fetch('TW')).ok,false);
  assert.deepEqual(h.calls,[feeds.TW.primary,feeds.TW.csv]);
});

for(const stale of [false,true]) test('mirror after '+(stale?'stale':'unavailable')+' official feeds accepts only previously listed symbols with prices',async()=>{
  let request;
  const reply=mirror({modify:tpex=>{
    delete tpex['020011']; // Some instruments are absent entirely.
    tpex['7002']=[null,null,null,null,0,0,0];
    tpex['9999']=row; // A mirror cannot introduce instruments.
  }});
  const h=await seeded({handler:init=>{request=init;return reply()}});
  if(stale)h.serve('TWO',json('TWO',prior),csv('TWO',{date:prior}));
  const r=await h.fetch('TWO');
  assert.deepEqual(h.calls,[feeds.TWO.primary,feeds.TWO.csv,mirrorUrl]);
  assert.equal(request.method||'GET','GET');assert(!request.body);
  assert(!new Headers(request.headers).has('Authorization'));
  assert.equal(r.ok,true,r.err);assert.equal(r.d,today);
  assert.equal(r.src,'TPEx-mirror');assert.equal(r.provisional,true);
  assert.equal(h.get(meta).provisional,true);
  const file=h.get(key);
  assert.equal(file.src,'TPEx-mirror');
  assert.deepEqual(file.q['6488'],[315,317,'測試公司']);
  assert.deepEqual(file.q['00411A'],[315,317,'基金測試']);
  assert.equal(file.q['9999'],undefined);
  // The official symbol list may still be searchable. Neither absence nor
  // a null bar may generate a price or advance the date of a quote.
  assert(!file.q['020011']?.[0]&&!file.q['020011']?.[1]);
  assert(!file.q['7002']?.[0]&&!file.q['7002']?.[1]);
  const {quotes,meta:summary}=await h.w.stockQuotes(h.env,['TWO:6488','TWO:020011','TWO:7002']);
  assert.equal(summary.twoProvisional,true);
  assert.equal(quotes['TWO:6488'].p,317);
  for(const id of ['TWO:020011','TWO:7002']){
    assert.equal(quotes[id]?.d,'2026-12-16');
    assert.equal(quotes[id]?.p,312.5);
    const item=(await h.w.stockSearch(h.env,id.split(':')[1])).items.find(x=>x.id===id);
    assert(item?.p==null||(item.d==='2026-12-16'&&item.p===312.5));
  }
});

for(const [issue,handler] of [
  ['wrong trading date',mirror({date:'2026-12-16'})],
  ['under 90% of known symbols despite extra tickers',mirror({count:764,modify:t=>{t['9999']=row;t['9998']=row}})],
  ['under 90% of valid prices despite a null bar',mirror({count:765,modify:t=>{t['6488']=[null,null,null,null,0,0,0]}})],
  ['high below close',mirror({price:[315,316,310,317,12000,3792000,212]})],
  ['low above open',mirror({price:[315,320,316,317,12000,3792000,212]})],
  ['partly missing OHLC for one symbol',mirror({modify:t=>{t['6488']=[315,null,310,317,12000,3792000,212]}})],
  ['no trades',mirror({price:[null,null,null,null,0,0,0]})],
  ['broken gzip',()=>new Response(new Uint8Array([31,139,8,0,1]))]
]) test('mirror rejects '+issue+' and keeps the official prior close',async()=>{
  const h=await seeded({handler});
  const result=await h.fetch('TWO');
  assert.equal(h.calls.at(-1),mirrorUrl);
  assert.equal(result.ok,false);
  assert.equal(h.get(key),null);assert.equal(h.get(meta),null);
  assert.deepEqual(h.get('px:days:TWO'),['2026-12-16']);
  const item=(await h.w.stockSearch(h.env,'6488')).items[0];
  assert.equal(item.d,'2026-12-16');assert.equal(item.p,312.5);
});

test('mirror accepts exactly 90% coverage of a previous official universe',async()=>{
  const h=await seeded({handler:mirror({count:765})});
  const result=await h.fetch('TWO');
  assert.equal(result.ok,true,result.err);
  assert.equal(Object.values(h.get(key).q).filter(v=>v[0]>0&&v[1]>0).length,765);
});

test('mirror cannot replace a completed official day when both official feeds later go offline',async()=>{
  const h=await seeded();
  h.serve('TWO',json('TWO'),unavailable);
  assert.equal((await h.fetch('TWO')).ok,true);
  const official=h.get(key);
  h.later();
  h.serve('TWO',unavailable,unavailable);
  await h.fetch('TWO');
  assert(!h.calls.includes(mirrorUrl));
  assert.deepEqual(h.get(key),official);
  assert(!h.get(meta).provisional);
});

for(const samePrice of [false,true]) test('15-minute official retry replaces provisional '+(samePrice?'identical':'changed')+' prices',async()=>{
  const h=await seeded({handler:mirror({price:samePrice?[310,320,300,312.5,100,31000,20]:row})});
  h.serve('TW',json('TW'),unavailable);
  const first=(await h.run()).find(x=>x.mk==='TWO');
  assert.equal(first.provisional,true);
  assert.equal(h.get(meta).provisional,true);
  h.later();
  h.calls.length=0;
  h.serve('TWO',json('TWO'),unavailable);
  const second=(await h.run()).find(x=>x.mk==='TWO');
  assert.deepEqual(h.calls,[feeds.TWO.primary]);
  assert.equal(second.ok,true);assert(!second.provisional);
  assert(!h.get(meta).provisional);
  assert(!(await h.w.stockQuotes(h.env,['TWO:6488'])).meta.twoProvisional);
  assert.equal(h.get(key).src,'TPEx');
  assert.deepEqual(h.get(key).q['6488'],[310,312.5,'測試公司']);
  assert.deepEqual(h.get('px:days:TWO'),['2026-12-16',today]);
  assert.deepEqual(h.collisions,[]);
  h.later();
  assert.deepEqual(await h.run(),[]);
});
