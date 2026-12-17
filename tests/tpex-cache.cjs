// node --test tests/tpex-cache.cjs — synthetic dates, public feeds, GitHub cache and KV only.
'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const src=fs.readFileSync(path.join(__dirname,'..','worker','worker.js'),'utf8').split('export { runQuotes')[0];
const make=new Function('fetch','Date',src+'\nreturn {fetchTw,seedOfficial,stockSearch,runQuotes,readTpexCopy,TPEX_COPY};');
const day='2026-12-17',now=Date.parse(day+'T07:30:00Z');
const header='資料日期,代號,名稱,收盤,漲跌,開盤,最高,最低,成交股數,成交金額,成交筆數,最後買價,最後賣價,發行股數,次日漲停價,次日跌停價';
function data(date='1151217') {
  const json=Array.from({length:900},(_,i)=>({
    Date:date,SecuritiesCompanyCode:i===0?'6488':i===1?'00411A':String(7000+i),CompanyName:'測試'+i,
    Open:i===2?'----':'531',Close:i===2?'----':'533'
  }));
  const csv=[header,...json.map(r=>[r.Date,r.SecuritiesCompanyCode,r.CompanyName,r.Close,'2',r.Open,...Array(10).fill('0')].map(s=>'"'+s+'"').join(','))].join('\r\n');
  return {json,csv};
}
async function sample() {
  const {verify}=await import('../tools/tpex-cache.mjs'),{json,csv}=data();
  return verify(json,csv,now);
}
function harness({copy,primary,alt,status=503}={}) {
  const kv=new Map(),calls=[];
  const env={LEDGER:{get:async k=>kv.get(k)||null,put:async(k,v)=>kv.set(k,v),delete:async k=>kv.delete(k)}};
  class Clock extends Date {
    static now(){return now}
    constructor(...args){super(...(args.length?args:[now]))}
  }
  const w=make(async(url,opt)=>{
    calls.push({url,opt});
    if(url===w.TPEX_COPY)return Response.json(copy);
    if(primary && url.endsWith('tpex_mainboard_quotes'))return Response.json(primary);
    if(alt && url.includes('stk_wn1430_result.php'))return new Response(alt);
    if(!status)throw new DOMException('timeout','TimeoutError');
    return new Response('unavailable',{status});
  },Clock);
  return {w,env,kv,calls,get:k=>JSON.parse(kv.get(k)||'null')};
}

test('producer requires full, matching official CSV + JSON data, current market close, no extraneous fields',async()=>{
  const {verify}=await import('../tools/tpex-cache.mjs'),{json,csv}=data();
  const out=verify(json,csv,now),prior=data('1151216');
  assert.equal(out.day,day); assert.equal(out.count,900);
  assert.deepEqual(out.quotes['00411A'],[531,533,'測試1']);
  assert.deepEqual(out.quotes['7002'],[0,0,'測試2']);
  assert.equal(out.digest,crypto.createHash('sha256').update(JSON.stringify(out.quotes)).digest('hex'));
  assert.equal(verify(prior.json,prior.csv,now),null);
  assert.equal(verify(json,csv,Date.parse(day+'T05:59:00Z')),null);
  assert.throws(()=>verify(json,csv.replace('"531"','"530"'),now));
  assert.throws(()=>verify(json,csv.replace('"1151217"','"1151216"'),now));
  assert.throws(()=>verify(json.slice(0,700),csv,now));
  assert.throws(()=>verify(json,csv.slice(0,-4),now));
  assert.throws(()=>verify(json.map(r=>({...r,Open:'n/a'})),csv,now));
  assert.throws(()=>verify(json.map(r=>({...r,SecuritiesCompanyCode:'6488'})),csv,now));
});

test('one public snapshot repairs a real scheduled timeout with no portfolio or account data in request',async()=>{
  const h=harness({copy:await sample(),status:0});
  h.kv.set('px:meta:TW:'+day,JSON.stringify({done:day}));
  h.kv.set('px:w:TWO',JSON.stringify({s:{'TWO:6488':[]},t:{}}));
  const result=await h.w.runQuotes(h.env,now);
  const r=result.find(x=>x.mk==='TWO');
  assert.deepEqual([r.ok,r.primaryIssue,r.src,r.d,r.count,r.traded],[true,'timeout','TPEx-cache',day,900,899]);
  const last=h.calls.at(-1);
  assert.equal(last.url,'https://raw.githubusercontent.com/tingchu0610/money/market-tpex/tpex.json');
  assert.deepEqual(last.opt.headers,{Accept:'application/json'});
  assert(!last.opt.body);assert.equal(last.opt.redirect,'manual');
  assert.deepEqual(h.get('px:days:TWO'),[day]);
  assert.deepEqual(h.get('px:w:TWO').s['TWO:6488'],[[day,531,533]]);
  assert.equal(h.get('px:meta:TWO:'+day).done,day);
  assert.equal((await h.w.stockSearch(h.env,'6488')).items[0].p,533);
  assert.equal((await h.w.stockSearch(h.env,'00411A')).items[0].p,533);
  const prev=h.calls.length;
  await h.w.runQuotes(h.env,now+900000);
  assert.equal(h.calls.length,prev);
});

test('recovers from stale official feeds, never requests a cache for TWSE or if official CSV/JSON succeeds',async()=>{
  const copy=await sample(),today=data(),old=data('1151216');
  for(const [primary,alt,src] of [[old.json,old.csv,'TPEx-cache'],[old.json,today.csv,'TPEx-CSV'],[today.json,today.csv,'TPEx']]){
    const h=harness({copy,primary,alt});
    const result=await h.w.fetchTw(h.env,'TWO',now);
    assert.equal(result.src,src);
    assert.equal(h.calls.some(c=>c.url===h.w.TPEX_COPY),src==='TPEx-cache');
  }
  const h=harness({copy});
  await h.w.fetchTw(h.env,'TW',now);
  assert(h.calls.every(c=>c.url!==h.w.TPEX_COPY));
});

test('never overwrites an existing close or clears the last market when remote is stale',async()=>{
  const copy=await sample(), h=harness({copy});
  const previous={d:day,src:'TPEx',q:{6488:[100,105,'既有']}};
  h.kv.set('px:d:TWO:'+day,JSON.stringify(previous));
  await h.w.fetchTw(h.env,'TWO',now);
  assert.deepEqual(h.get('px:d:TWO:'+day),previous);
  h.kv.set('px:days:TWO',JSON.stringify([day]));
  await h.w.fetchTw(h.env,'TWO',now+86400000);
  assert.deepEqual(h.get('px:days:TWO'),[day]);
  assert.equal(h.get('px:meta:TWO:2026-12-18'),null);
});

test('cache rejects wrong date, source, hash, wrong market, invalid names and prices, and partial markets',async()=>{
  const base=await sample();
  for(const change of [
    x=>x.day='2026-12-16',x=>x.day='2026-12-18',x=>x.market='TW',x=>x.source='other',x=>x.dataset='other',
    x=>x.license='',x=>x.quotes['6488'][1]=1,x=>x.count--,x=>x.quotes['6488'][1]=-1,x=>x.quotes['6488'][2]='<img>',
    x=>x.quotes['6488'][1]=0,x=>x.quotes['6488'][1]=1e7,x=>x.quotes['6488'][0]='531',x=>x.quotes['00411A']=null,
    x=>x.quotes['6488'][2]='x'.repeat(512001),x=>x.quotes=Object.fromEntries(Object.keys(x.quotes).map(k=>[k,[0,0,'X']]))
  ]){
    const copy=structuredClone(base);change(copy);
    const h=harness({copy});
    assert.equal((await h.w.fetchTw(h.env,'TWO',now)).ok,false);
    assert.equal(h.get('px:days:TWO'),null);
    assert.equal(h.get('px:d:TWO:'+day),null);
  }
  const h=harness({copy:base});
  await assert.rejects(h.w.readTpexCopy(day,901,false));
});
