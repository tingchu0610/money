// Optional smoke test. Public TWSE/TPEx/CBC only. All caches are local and in memory.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const src=fs.readFileSync(path.join(__dirname,'..','worker','worker.js'),'utf8').split('export { runQuotes')[0];
const w=new Function(src+'\nreturn {fetchTw,fetchFx,stockSearch,stockQuotes,valueHold,pxCtx,stockBackfill};')();
const map=new Map(),env={LEDGER:{get:async k=>map.get(k)||null,put:async(k,v)=>map.set(k,v),delete:async k=>map.delete(k)}};
(async()=>{
 for(const mk of ['TW','TWO','FX']){
   const r=mk==='FX'?await w.fetchFx(env):await w.fetchTw(env,mk);
   console.log(mk,r.ok,r.d,r.n,r.err||'');assert(r.ok);
 }
 const now=new Date().toISOString(),ids=['TW:2330','TW:0050','TWO:6488'];
 const q=await w.stockQuotes(env,ids,now);
 assert(q.fx?.r>0);
 let total=0;
 for(const id of ids){
   const item=(await w.stockSearch(env,id.split(':')[1])).items.find(s=>s.id===id);
   assert(item && item.p>0 && q.quotes[id]?.p>0);
   const quote=q.quotes[id], mk=id.split(':')[0];
   assert.equal(quote.stale,now>=quote.expires);
   assert.match(q.meta.expected[mk],/^\d{4}-\d\d-\d\d$/);
   console.log(id,item.name,quote.d,quote.s,quote.stale?'prior close':'current',quote.expires);
   total+=q.quotes[id].p;
 }
 const v=await w.valueHold(w.pxCtx(env),ids.map(id=>({id,shares:'1'})),now,now,0);
 assert.equal(v.twd,Math.round(total*100)/100);
 assert.equal(v.dates.TW,q.quotes['TW:2330'].d);
 assert.equal(v.dates.TWO,q.quotes['TWO:6488'].d);
 assert.match(v.q,/^報價 TW=/);
 console.log('PASS automatic stock lookup and valuation without manual prices, FX date',q.fx.d);
})().catch(e=>{console.error(e);process.exitCode=1});
