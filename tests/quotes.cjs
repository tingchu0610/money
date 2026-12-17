// Run node tests/quotes.cjs. IDs correspond to the stock review cases.
// Pure offline tests. Quotes, ledger history, clock, API and KV are local fixtures.
// [BUG] compares with intended behavior and flags a regression or outstanding issue.
// [OBS] reports measured behavior without assuming deployment quotas or cost.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const read = file => fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const js = read('worker/worker.js').split('export { runQuotes')[0];
const html = read('index.html');
function section(start,end) {
  const a=html.indexOf(start), b=html.indexOf(end,a);
  assert(a>0 && b>a,start);
  return html.slice(a,b);
}
const a='2026-12-15', b='2026-12-16', t=b+'T10:00:00.000Z', old=a+'T12:00:00.000Z';
let now=t, calls=[], net;
class Clock extends Date {
  static now(){return Date.parse(now)}
  constructor(...args){super(...(args.length?args:[Clock.now()]))}
}
const mockFetch=async url=>{
  calls.push(url);
  assert(net,'Unexpected fetch blocked: '+url);
  let data=net(url);
  // 安全檢查會拒收過小的全市場資料，補入不影響測試標的的模擬代號。
  if (Array.isArray(data) && /twse|tpex/.test(url) && data[0]) {
    const key=data[0].Code?'Code':'SecuritiesCompanyCode';
    data=data.concat(Array.from({length:550},(_,i)=>({...data[0],[key]:String(8000+i)})));
  }
  return {ok:true,json:async()=>data};
};
const w=vm.runInNewContext(js+'\n({runQuotes,pxCtx,pxStore,pxWatch,valueHold,stockBackfill,stockSave,doOp,listStock,stockQuotes,stockSearch,evAt,HEAD,VAL,STK,HOLD,ACC,VERSION,fetchFx,fetchTw,seedOfficial,expectedQuote,marketFetch})',{Date:Clock,fetch:mockFetch,URL,AbortSignal});

let day=b;
const ui=vm.runInNewContext(
  section('const dayEnd=', 'const latestV=')+
  section('function stockAt(cut)', '// 淨資產：')+
  section('const stToday=', '\n')+'\n'+
  section('const shOk=', 'function stHoldInit(')+
  section('const stAt=', 'async function stQuotes(')+
  section('let stVT=', 'function stValue(')+
  section('const svNow=', 'function drawHold(')+
  '\nlet stk, st, rates; ({at(data,t){stk=data;return stockAt(t)},preview(data,fx={}){st=data;rates=fx;return stHoldTotal()}})',
  {Date:Clock,$:()=>({value:day})}
);
function env() {
  const map=new Map(), gets=[],puts=[];
  return {gets,puts,LEDGER:{async get(key){gets.push(key);return map.get(key)||null},async put(key,v){puts.push([key,Buffer.byteLength(v)]);map.set(key,v)},async delete(key){map.delete(key)}},
    write(key,v){map.set(key,JSON.stringify(v))},read(key){return JSON.parse(map.get(key)||'null')},
    quote(mk,date,q){
      const key='px:days:'+mk;
      this.write(key,[...new Set([...(this.read(key)||[]),date])].sort());
      this.write('px:d:'+mk+':'+date,{q});
    }
  };
}
function sheet() {
  return {...Object.fromEntries(Object.keys(w.HEAD).map(k=>[k,[]])),dirty:new Set()};
}
function flush(m) {
  // v77 addRow appends to the current view immediately. Simulate a successful write.
  m.appFrom={};m.cells=[];
}
const holding=(id,extra={})=>({id,mk:id.split(':')[0],code:id.split(':')[1],shares:'1',...extra});
async function version(e,m,id,at,holdings,usd=0,adj=[]) {
  const op={oid:'op'+id,v:{id,mode:'hold',at,holdings},adj,base:w.listStock(m).head.main||'',_val:await w.valueHold(w.pxCtx(e),holdings,at,at,usd)};
  w.stockSave(m,op);assert(op._ok,JSON.stringify(m.rejected));flush(m);return op;
}
async function sync(e,m,usd=0) {
  const ctx=w.pxCtx(e), st=w.listStock(m);
  const live=st.v.filter(v=>v.mode==='hold'&&(v.id===st.head[v.pid]||st.val.some(x=>x.hid===v.id&&x.at>new Clock(Clock.now()-60*864e5).toISOString())));
  if(live.length)await w.pxWatch(e,ctx,live.flatMap(v=>(st.h[v.id]||[]).map(x=>x.id)));
  const rows=await w.stockBackfill(ctx,m,usd);
  w.doOp(m,{op:'valUpsert',rows});flush(m);
  return rows.length;
}
const result=(m,at)=>ui.at(w.listStock(m),at);
const tw=holding('TW:2330'), two=holding('TWO:6488'), manual=holding('US:AAPL',{mp:'100',mpDate:b,shares:'2'}),apple=holding('US:AAPL',{shares:'10'});
const tally={OK:0,BUG:0,OBS:0};
function report(name,actual,expected) {
  const type=expected===undefined?'OBS':JSON.stringify(actual)===JSON.stringify(expected)?'OK':'BUG';
  tally[type]++;
  console.log('['+type+'] '+name+' | actual '+JSON.stringify(actual)+(type==='OBS'?'':' | expected '+JSON.stringify(expected)));
}
async function main(){
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TWO',a,{6488:[30,40]});e.quote('TWO',b,{6488:[45,50]});
    await version(e,m,'v1',old,[tw,two]);await sync(e,m);
    const before=result(m).twd;
    await w.pxStore(e,'TW',b,{2330:[110,120]},'mock');
    const changes=await sync(e,m);
    report('12 Late TWSE + TPEx, values before/after, updates and rows including initial price date',[before,result(m).twd,changes,m[w.VAL].length],[150,170,2,3]);
    report('12 Unchanged prices do not duplicate',await sync(e,m),0);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[80,90]});
    await version(e,m,'v1',b+'T06:00:00.000Z',[holding(tw.id,{shares:'100'})]);await sync(e,m);
    const before=result(m).twd;
    await w.pxStore(e,'TW',b,{2330:[110,120]},'mock');await sync(e,m);
    report('12 Late closing price at version start',[before,result(m).twd],[9000,12000]);
  }
  {
    const e=env(),m=sheet();e.MASSIVE_KEY='mock';
    e.quote('US','2026-12-14',{AAPL:[95,100]});e.write('fx:hist',[[a,32],[b,32]]);
    await version(e,m,'v1',old,[apple]);await sync(e,m);const before=result(m).twd;
    await w.pxStore(e,'US',a,{AAPL:[150,200]},'mock');await sync(e,m);
    report('12 Late US market after FX',[before,result(m).twd],[32000,64000]);
  }
  {
    const e=env(),m=sheet();
    m[w.ACC].push(['broker',0,'銀行帳戶','','','TWD',100000]);
    await version(e,m,'v1',b+'T09:00:00.000Z',[manual],30,[{id:'settle1',date:b,kind:'settle',acc:'broker',amt:-6000,cur:'TWD'}]);
    await sync(e,m,30);
    const net=()=>100000+w.listStock(m).adj.reduce((s,x)=>s+x.amt,0)+result(m).twd;
    report('03 Same-day USD ledger fallback with settlement',[result(m).twd,net()],[6000,100000]);
    now=b+'T16:01:00.000Z';await sync(e,m,30);
    report('03 After Taipei midnight, no new quotes or cash activity',[result(m).twd,net()],[6000,100000]);
    report('03 Saved version and recomputed status',[w.listStock(m).v[0].status,w.listStock(m).val[0]?.status||'none',result(m).st]);
    now=t;
    report('03 Do not apply current ledger USD to a new backdated entry',(await w.valueHold(w.pxCtx(e),[manual],old,old,30)).twd,null);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TW',b,{2330:[110,120]});
    const mp=holding(tw.id,{mp:'160',mpDate:b,mpAt:t}), j=await w.stockQuotes(e,[tw.id]);
    const preview=ui.preview({q:j.quotes,hold:[mp],fx:j.fx});
    report('11 Same-day manual price preview and server',[preview.twd,(await w.valueHold(w.pxCtx(e),[mp],t)).twd],[160,160]);
    day=a;const past=await w.stockQuotes(e,[tw.id],old);
    report('11 Backdated automatic price preview',ui.preview({q:past.quotes,hold:[tw],fx:past.fx}).twd,100);
    report('11 Exclude today manual price from yesterday', (await w.valueHold(w.pxCtx(e),[mp],old)).twd,100);day=b;
    const retained=holding(tw.id,{mp:'160',mpDate:a,mpAt:old});
    await version(e,m,'v1',old,[retained]);await sync(e,m);
    const before=result(m).twd;
    const hs=w.listStock(m).h.v1;
    await version(e,m,'v2',b+'T09:00:00.000Z',hs);await sync(e,m);
    report('11 Untouched v77 manual price stays superseded after resave',[before,result(m).twd],[120,120]);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TW',b,{2330:[110,120]});
    await version(e,m,'v1',old,[tw]);await sync(e,m);
    const op={oid:'opv2',v:{id:'v2',mode:'archive',at:b+'T06:00:00.000Z'},base:'v1'};
    w.stockSave(m,op);assert(op._ok);flush(m);
    await version(e,m,'v3',b+'T07:00:00.000Z',[two]);await sync(e,m);
    report('01 Archived portfolio stays excluded from new missing-price version',result(m).twd,0);
  }
  {
    const e=env();
    let c=120,fx='32';
    net=url=>url.includes('twse') ? [{Date:'1151216',Code:'2330',Name:'A',OpeningPrice:'110',ClosingPrice:String(c)}]
      :url.includes('tpex') ? [{Date:'1151216',SecuritiesCompanyCode:'6488',CompanyName:'B',Open:'45',Close:'50'}]
      :[{'日期':'20261216',NTD_USD:fx}];
    await w.runQuotes(e,Clock.now());
    const j=await w.stockQuotes(e,[tw.id,two.id]);
    report('17 TWSE, TPEx & CBC mocked field mapping',[j.quotes[tw.id].p,j.quotes[two.id].p,j.fx.r],[120,50,32]);
    c=123;fx='33';calls=[];
    await w.runQuotes(e,Clock.now()+3600000);
    report('12 Same-day source revisions after another scheduled tick',[calls.length,e.read('px:d:TW:'+b).q['2330'][1],e.read('fx:hist')[0][1]]);
    await w.fetchFx(e);
    report('12 Explicit CBC poll adopts corrected rate',e.read('fx:hist')[0][1],33);
  }
  {
    const e=env();
    const put=e.LEDGER.put;let fail=true;
    e.LEDGER.put=async(key,v)=>{if(key==='px:days:TW'&&fail){fail=false;throw Error('mock interrupted write')}await put(key,v)};
    await w.runQuotes(e,Clock.now());await w.runQuotes(e,Clock.now()+900000);
    const j=await w.stockQuotes(e,[tw.id,two.id]);
    report('12 Interrupted index write after day data, next tick should repair it',[!!e.read('px:d:TW:'+b),j.meta.tw,j.quotes[tw.id]?.p||null],[true,b,123]);
  }
  {
    const e=env();e.MASSIVE_KEY='mock';
    net=url=>url.includes('/reference/')?{results:[{ticker:'AAPL',name:'Apple'}]}:{results:[{T:'AAPL',o:99,c:100}]};
    calls=[];
    await w.runQuotes(e,Date.parse('2026-12-16T01:00:00.000Z'));
    const before=calls.filter(url=>url.includes('/'+a+'?')).length;
    await w.runQuotes(e,Date.parse('2026-12-16T01:15:00.000Z'));
    const after=calls.filter(url=>url.includes('/'+a+'?')).length;
    report('17 Massive current US session requests at 20:00 and 20:15 ET',[before,after],[0,1]);
    report('17 New York summer, winter, listed early close',[w.evAt('US','2026-06-01','c'),w.evAt('US',a,'c'),w.evAt('US','2026-11-27','c')],['2026-06-01T20:00:00.000Z','2026-12-15T21:00:00.000Z','2026-11-27T18:00:00.000Z']);
    report('17 Massive field mapping, simulated only',(await w.stockSearch(e,'AAPL')).items[0].p,100);
    calls=[];for(const s of ['2','23','233','2330','00','0050','00400A'])await w.stockSearch(e,s);
    report('18 Six numeric TW searches plus one ETF symbol do not invoke Massive',calls.length,0);
    const j=await w.stockQuotes({LEDGER:e.LEDGER},['US:AAPL']);
    report('18 Old US cache hidden after key removal',[j.meta.usOn,j.quotes['US:AAPL']?.p||null,j.meta.us],[false,null,'']);
    net=undefined;
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TWO',b,{6488:[30,40]});
    e.write('fx:hist',[[a,30],[b,32]]);
    const j=await w.stockQuotes(e,[tw.id,two.id],old);
    report('17 Separate TWSE/TPEx latest source dates',[j.meta.tw,j.meta.two],[a,b]);
    const sv=await w.valueHold(w.pxCtx(e),[manual],old,old,0);
    report('17 Historical USD supplied for resolved valuation vs latest metadata',[j.fx.r,sv.rate,j.meta.fxRate],[30,30,32]);
    const usd=holding('US:AAPL',{mp:'100',shares:'2',mpDate:a,mpAt:old});
    const fallback=ui.preview({q:{},hold:[usd],fx:{r:32,d:b,at:w.evAt('FX',b,'c')}});
    day=a;
    const stale=ui.preview({q:{},hold:[usd],fx:{r:32,d:b,at:w.evAt('FX',b,'c')}});
    report('17 Pending quote request on date change can reuse tomorrow USD in local estimate',[fallback.twd,stale.twd],[6400,null]);
    day=b;
  }
  {
    const e=env(),m=sheet();
    const initial='2026-11-30';
    e.quote('TW',initial,{2330:[90,100]});
    await version(e,m,'v1',initial+'T12:00:00.000Z',[tw]);await sync(e,m);
    for(const i of [1,2,3,4,7,8,9,10,11,14,15,16])await w.pxStore(e,'TW','2026-12-'+String(i).padStart(2,'0'),{9999:[1,1]},'mock');
    await sync(e,m);
    report('17 Last quote absent for 12 market days; show stale, not normal',[result(m).twd,result(m).old],[100,true]);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TWO',a,{6488:[45,50]});
    await version(e,m,'v1',old,[tw,two]);await sync(e,m);
    const put=e.LEDGER.put;let fail=true;
    e.LEDGER.put=async(key,v)=>{if(key==='px:w'&&fail){fail=false;throw Error('mock interrupted sequence write')}await put(key,v)};
    net=url=>url.includes('twse') ? [{Date:'1151216',Code:'2330',Name:'A',OpeningPrice:'110',ClosingPrice:'120'}]
      :url.includes('tpex') ? [{Date:'1151216',SecuritiesCompanyCode:'6488',CompanyName:'B',Open:'55',Close:'60'}]
      :[{'日期':'20261216',NTD_USD:'32'}];
    await w.runQuotes(e,Clock.now());await w.runQuotes(e,Clock.now()+900000);await sync(e,m);
    const search=(await w.stockSearch(e,'2330')).items[0]?.p;
    const j=await w.stockQuotes(e,[tw.id,two.id]);
    report('12 Interrupted watched-series update: search, valuation quote and combined total',[search,j.quotes[tw.id]?.p,result(m).twd],[120,120,180]);
    net=undefined;
  }
  const workdays=n=>{
    const ds=[];for(let k=0;ds.length<n;k++){const d=new Date(Date.parse(b)-k*864e5);if(d.getUTCDay()%6)ds.unshift(d.toISOString().slice(0,10))}return ds;
  };
  {
    const e=env(),m=sheet(),days=workdays(130);
    for(const [i,d] of days.entries())e.quote('TW',d,{2330:[i+1,i+1]});
    await version(e,m,'v1',days[0]+'T12:00:00.000Z',[tw]);
    await sync(e,m);const first=result(m).twd;
    await sync(e,m);const second=result(m).twd;
    const historical=result(m,days[109]+'T12:00:00.000Z').twd;
    report('13 Long absence 130 market days: first and second current value, historical at day 110',[first,second,historical],[130,130,110]);
    const watched=days.slice(-80).map((d,i)=>[d,i+51,i+51]);
    e.write('px:w',{s:{[tw.id]:watched},t:{[tw.id]:b}});
    report('13 Older quote still in daily KV before watched 80-day window',(await w.stockQuotes(e,[tw.id],days[0]+'T12:00:00.000Z')).quotes[tw.id]?.p||null,1);
  }
  {
    const e=env(),m=sheet(),days=workdays(45);
    const hs=Array.from({length:300},(_,i)=>holding('TW:'+(1000+i)));
    const q=Object.fromEntries(hs.map(x=>[x.code,[90,100]]));
    for(const d of days)e.quote('TW',d,q);
    await version(e,m,'v1',days[0]+'T12:00:00.000Z',hs);
    e.gets.length=0;
    const start=performance.now();await sync(e,m);
    report('13 Offline synthetic 300 stocks, 45 days: KV reads, watch bytes, rows, Node ms',[e.gets.length,e.puts.find(([k])=>k==='px:w')?.[1],m[w.VAL].length,Math.round(performance.now()-start)]);
    report('13 300 stocks after initial sync',result(m).twd,30000);
    e.gets.length=0;const start2=performance.now();const changed=await sync(e,m);
    report('13 Next unchanged sync: KV reads, changed rows, Node ms',[e.gets.length,changed,Math.round(performance.now()-start2)]);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});
    e.write('px:w',{t:{[two.id]:b},s:{[two.id]:[[a,45,50]]}});
    await version(e,m,'v1',old,[tw]);
    const get=e.LEDGER.get;
    e.LEDGER.get=async k=>{if(k==='px:w')throw Error('Mock temporary KV read failure');return get(k)};
    await assert.rejects(sync(e,m), /Mock temporary/); // caller catches worker.js:1402
    report('12 Single watched-list read failure must not delete unrelated series',!!e.read('px:w').s[two.id],true);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});
    await version(e,m,'v1',old,[tw]);await sync(e,m);
    const get=e.LEDGER.get;
    e.LEDGER.get=async k=>{if(k==='px:w'||k==='px:days:TW')throw Error('Mock KV read outage');return get(k)};
    const before=result(m).twd;await assert.rejects(sync(e,m), /Mock KV read outage/);
    const after=result(m).twd;e.LEDGER.get=get;await sync(e,m);
    report('12 Temporary KV outage with existing complete version: before, during, after',[before,after,result(m).twd],[100,100,100]);
  }
  {
    const e=env(),m=sheet();
    await version(e,m,'v1',b+'T09:00:00.000Z',[manual],30);await sync(e,m,30);
    const before=result(m).twd;
    await sync(e,m,31);
    report('03 Later ledger-rate change preserves a previously confirmed time',[before,result(m,b+'T09:00:00.000Z').twd],[6000,6000]);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TW',b,{2330:[100,120]});
    await version(e,m,'v1',old,[tw]);await sync(e,m);
    const before=result(m).twd;
    const duplicate=m[w.VAL].at(-1).slice();duplicate[3]=110;
    m[w.VAL].push(duplicate); // Same version and timestamp appended twice in a simulated stale-reader race.
    await sync(e,m);await sync(e,m);
    report('12 Two pre-existing rows at one timestamp should converge after repeated sync',[before,result(m).twd],[120,120]);
  }
  // v77 boundary probes. Dates are simulated exchange sessions, not an exchange calendar.
  for(const n of [16,15]) {
    const e=env(),m=sheet(),days=workdays(4), hs=Array.from({length:n},(_,i)=>holding('TW:'+(1000+i)));
    for(const d of days)e.quote('TW',d,Object.fromEntries(hs.map(x=>[x.code,[90,100]])));
    const val=await w.valueHold(w.pxCtx(e),hs,t,t,0);
    const reads=e.gets.filter(k=>k.startsWith('px:d:')).length;
    const quotes=await w.stockQuotes(e,hs.map(x=>x.id),t);
    m[w.ACC].push(['broker',0,'銀行帳戶','','','TWD',100000]);
    const op={oid:'op1',v:{id:'v1',mode:'hold',at:t,holdings:hs},adj:[{id:'settle1',date:b,kind:'settle',acc:'broker',amt:-n*100,cur:'TWD'}],base:'',_val:val};
    w.stockSave(m,op);
    report('13 Fresh '+n+' symbols with four identical days, total, omissions, distinct reads, quoted names and settlement',[val.twd,val.miss,reads,Object.values(quotes.quotes).filter(Boolean).length,m.rejected?.[0]?.code||'ok'],[n*100,[],4,n,'ok']);
  }
  for (const [len,count] of [[130,1],[261,1],[365,1],[480,1],[100,2],[130,3],[45,3]]) {
    const e=env(),m=sheet(),days=workdays(len),hs=Array.from({length:count},(_,i)=>holding('TW:'+(1000+i)));
    for (const [i,d] of days.entries())e.quote('TW',d,Object.fromEntries(hs.map(x=>[x.code,[i+1,i+1]])));
    const at=i=>days[i-1]+'T12:00:00.000Z';
    await version(e,m,'v1',at(1),hs);
    await sync(e,m);const first=result(m).twd;
    const wanted=[2,Math.floor(len/2),len-10,len-1,len];
    const changed=[];
    for(let i=0;i<15;i++)changed.push(await sync(e,m));
    const settled=w.listStock(m).val;
    const lost=settled.filter(x=>x.status!=='完整').length;
    report('13 '+len+' days x '+count+' stocks after 16 syncs, first total, day '+wanted.join('/')+' and missing rows',[first,wanted.map(i=>result(m,at(i)).twd),lost],[len*count,wanted.map(i=>i*count),0]);
    if(lost||changed.at(-1))report('13 History writes for next 15 syncs and total rows',[changed,settled.length]);
  }
  {
    const e=env(),m=sheet(),days=workdays(300);
    for (const [i,d] of days.entries())e.quote('TW',d,{2330:[i+1,i+1]});
    e.write('px:w',{s:{[tw.id]:days.slice(-260).map((d,i)=>[d,i+41,i+41])},t:{[tw.id]:b}});
    await version(e,m,'v1',days[0]+'T12:00:00.000Z',[tw]);
    const first=await sync(e,m);await sync(e,m);await sync(e,m);
    report('13 Prior to 260-day watched history, one symbol, 300 days: backfill day 20 / day 300',[result(m,days[19]+'T12:00:00.000Z').twd,result(m).twd],[20,300]);
  }
  {
    // New FX observation starts after a fully valued version. Removing quote access prevents revaluation.
    const e=env(),m=sheet();e.MASSIVE_KEY='mock';
    e.quote('US','2026-12-14',{AAPL:[95,100]});e.write('fx:hist',[[a,32]]);
    m[w.ACC].push(['broker',0,'銀行帳戶','','','TWD',100000]);
    await version(e,m,'v1',old,[apple],0,[{id:'settle1',date:a,kind:'settle',acc:'broker',amt:-32000,cur:'TWD'}]);
    await sync(e,m);
    const initial=result(m).twd;
    delete e.MASSIVE_KEY;e.write('fx:hist',[[a,32],[b,32]]);await sync(e,m);
    const unavailable=result(m);
    const net=()=>100000+w.listStock(m).adj.reduce((s,x)=>s+x.amt,0)+result(m).twd;
    report('03/12 Disabled US source and new FX observation, preserve full initial valuation', [initial,unavailable.twd,unavailable.st,net()],[32000,32000,'stale',100000]);
    e.MASSIVE_KEY='mock';await sync(e,m);
    report('03/12 Re-enabled US source restores net assets',net(),100000);
  }
  {
    const e=env();e.MASSIVE_KEY='mock';
    net=url=>({results:[{T:'AAPL',o:99,c:100}]});
    const put=e.LEDGER.put;let fail=true;
    e.LEDGER.put=async(key,v)=>{if(key==='px:days:US'&&fail){fail=false;throw Error('mock US index failure')}await put(key,v)};
    await w.runQuotes(e,Date.parse('2026-12-16T01:15:00.000Z'));
    await w.runQuotes(e,Date.parse('2026-12-16T01:30:00.000Z'));
    const j=await w.stockQuotes(e,[apple.id]);
    report('12 US day file written, days index failed, following tick should repair',[!!e.read('px:d:US:'+a),j.meta.us,j.quotes[apple.id]?.d],[true,a,a]);net=undefined;
  }
  {
    const e=env();
    let c=120,fx='32';
    net=url=>url.includes('twse') ? [{Date:'1151216',Code:'2330',Name:'A',OpeningPrice:'110',ClosingPrice:String(c)}]
      :url.includes('tpex') ? [{Date:'1151216',SecuritiesCompanyCode:'6488',CompanyName:'B',Open:'45',Close:'50'}]
      :[{'日期':'20261216',NTD_USD:fx}];
    const tick=hm=>w.runQuotes(e,Date.parse(b+'T'+hm+':00+08:00'));
    calls=[];await tick('13:45');const t0=calls.length;
    await tick('14:00');const t1=calls.length;await tick('16:15');const t2=calls.length;
    await tick('16:30');const t3=calls.length;fx='33';c=123;await tick('16:45');const t4=calls.length;
    report('12 Market lag and CBC correction polling at 13:45 14:00 16:15 16:30 16:45 Taipei',[t0,t1,t2,t3,t4,e.read('fx:hist')[0][1]],[0,2,2,3,4,33]);
    await tick('17:00');
    report('12 TWSE same-day correction after a successful initial retrieval is polled at the next hour',e.read('px:d:TW:'+b).q['2330'][1],123);
    net=undefined;
  }
  {
    // Exercise the stockValue fallback with a local Sheets stub.
    const branch=js.slice(js.indexOf("if (a === 'stockValue') {"),js.indexOf("if (a === 'tripPeek') {"));
    assert(branch.includes('const pc = pxCtx(env)'));
    const probe=vm.runInNewContext(js+'\n(async (env, body, readTabs)=>{const a="stockValue",u={sub:"demo",sheet:"mock"},token="";'+branch+'})',{Date:Clock,fetch:mockFetch});
    let accesses=0, rate=30;
    const e=env(),m=sheet(),peek=async()=>probe(e,{holdings:[manual],at:t},async()=>{accesses++;return {'匯率':[['USD',rate]]}});
    const first=await peek();rate=31;
    const shown=await peek();await version(e,m,'v1',t,[manual],rate);
    report('18 Always refresh ledger if no CBC',[first.twd,accesses],[6000,2]);
    report('18 No CBC: exchange rate changes between previews. Current preview vs persisted value',[shown.twd,result(m).twd],[6200,6200]);
    now=b+'T10:11:00.000Z';const fresh=await peek();now=t;
    report('18 Updated estimate after ten minutes',[fresh.twd,accesses],[6200,3]);
  }
  {
    // First-day refresh for this symbol overlaps the cron job. Simulate the exact order of a paused caller.
    const e=env(),m=sheet();e.quote('TW',a,{2330:[90,100]});
    e.write('px:w',{s:{[tw.id]:[[a,90,100]]},t:{[tw.id]:a}});
    await version(e,m,'v1',old,[tw]);
    const app=w.pxCtx(e);await app.w();
    await w.pxStore(e,'TW',b,{2330:[110,120]},'mock');
    const current=(await w.stockQuotes(e,[tw.id])).quotes[tw.id].p;
    await w.pxWatch(e,app,[tw.id]);await sync(e,m);await sync(e,m);
    const search=(await w.stockSearch(e,'2330')).items[0].p;
    const j=await w.stockQuotes(e,[tw.id]);
    report('12 First app watch refresh overlaps cron, day marked done and search has 120; persisted quote and value should agree',[current,search,e.read('px:meta:TW:'+b).done,j.quotes[tw.id].p,result(m).twd],[120,120,b,120,120]);
  }
  {
    const e=env(),m=sheet(),days=workdays(10);
    for(const d of days)e.quote('TW',d,{2330:[90,100]});
    await version(e,m,'v1',days[0]+'T12:00:00.000Z',[tw]);await sync(e,m);
    const when=i=>days[i]+'T12:00:00.000Z';
    await w.pxStore(e,'TW',days[1],{2330:[90,101]},'correction');
    await w.pxStore(e,'TW',days[8],{2330:[90,108]},'correction');
    await sync(e,m);await sync(e,m);
    const prior=(await w.stockQuotes(e,[tw.id],when(1))).quotes[tw.id].p;
    report('12 Corrected daily data already in KV; lookup and ledger day 2, ledger day 9 from ten sessions',[prior,result(m,when(1)).twd,result(m,when(8)).twd],[101,101,108]);
  }
  {
    const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TW',b,{2330:[110,120]});
    const x=holding(tw.id,{mp:'160',mpDate:a,mpAt:old});
    await version(e,m,'v1',old,[x]); // date-only v76 cell format
    m[w.HOLD][0][10]=a;await sync(e,m);
    const prior=result(m).twd, raw=w.listStock(m).h.v1[0];
    // index.html:1622 supplies stAt() when a legacy row has no time.
    await version(e,m,'v2',t,[{...raw,mpAt:raw.mpAt||t}]);await sync(e,m);
    report('11 Legacy v76 row with date-only manual price, after untouched resave',[prior,result(m).twd],[120,120]);
  }
  {
    // One nonempty sheet contains a fully settled stock and no other stock. A fresh, unresolved timestamp appears.
    const e=env(),m=sheet(),days=workdays(6),at=days[0]+'T12:00:00.000Z';
    e.quote('TW',days[0],{2330:[90,100]});
    await version(e,m,'v1',at,[tw]);await sync(e,m);
    const ready=result(m).twd;
    // Maintenance temporarily hides this symbol's series; daily files are still present.
    e.write('px:w',{s:{},t:{}});
    for(const d of days.slice(1))e.quote('TW',d,{9999:[90,100]});
    await sync(e,m);
    report('12 One halted symbol in a six-day history after series eviction',[ready,result(m).twd],[100,100]);
  }
  {
    // 23:30 ET returns no rows, the provider has the day's result five hours later.
    const e=env();e.MASSIVE_KEY='mock';let available=false;
    net=url=>url.includes('/'+a+'?')&&!available ? {results:[]} : {results:[{T:'AAPL',o:99,c:100}]};
    await w.runQuotes(e,Date.parse('2026-12-16T04:30:00.000Z'));
    available=true;calls=[];
    await w.runQuotes(e,Date.parse('2026-12-16T09:30:00.000Z'));
    report('12 Late US contingency: 23:30 ET empty response, repeat retrieval attempts next morning, latest US session',[!!(await e.LEDGER.get('px:none:US:'+a)),calls.filter(s=>s.includes('/'+a+'?')).length,(await w.stockQuotes(e,[apple.id])).meta.us]);
    net=undefined;
  }
  {
    // A single offline batch shares one price context across its stock operations, worker.js:1378-83.
    const e=env(),days=workdays(4),hs=Array.from({length:4},(_,i)=>holding('TW:'+(1100+i)));
    for(const d of days)e.quote('TW',d,Object.fromEntries(hs.map(x=>[x.code,[90,100]])));
    const ctx=w.pxCtx(e), ops=[];
    for(let i=1;i<=4;i++){
      const batch=hs.map(x=>({...x,shares:String(i)}));
      const when=b+'T08:0'+i+':00.000Z';
      ops.push((await w.valueHold(ctx,batch,when,when,0)).twd);
    }
    report('13 Four offline updates of four fresh holdings, same four KV dates, pre-save worker totals',ops,[400,800,1200,1600]);
  }
  {
    now=t;const e=env(),m=sheet();
    e.quote('TW',a,{2330:[90,100]});e.quote('TWO',b,{6488:[40,50]});
    await version(e,m,'v1',t,[tw,two]);await sync(e,m);
    const first=w.listStock(m).val[0];
    assert.match(first.q,/^報價 TW=2026-12-15 TWO=2026-12-16；沿用舊價 2330/);
    const latest=await w.stockQuotes(e,[tw.id,two.id]);
    report('Oldest quote dates per market, single stale symbol despite no newer local TW cache',
      [latest.meta.expected.TW,latest.quotes[tw.id].stale,latest.quotes[two.id].stale,latest.quotes[tw.id].expires],
      [b,true,false,'2026-12-16T06:00:00.000Z']);
    await w.pxStore(e,'TW',b,{2330:[99,100]},'mock');
    await sync(e,m);
    const next=w.listStock(m).val[0];
    report('Same price, new date repairs the status without a duplicate or a value change',
      [next.twd,next.q.includes('TW='+b),next.q.includes('沿用舊價'),m[w.VAL].length],[150,true,false,1]);
    const ver=await w.valueHold(w.pxCtx(e),[tw,two],t,t,0);
    report('Per-symbol price metadata reaches the stock preview',
      [ver.items[tw.id].d,ver.items[tw.id].stale,ver.items[two.id].expires],[b,false,'2026-12-17T06:00:00.000Z']);
  }
  {
    const e=env();e.quote('TWO',a,{6488:[10,50]});
    net=url=>[{Date:'1151216',SecuritiesCompanyCode:'6488',CompanyName:'B',Open:'45',Close:'55'}];
    calls=[];await w.seedOfficial(e,{action:'stockQuotes',ids:[two.id]});
    await w.seedOfficial(e,{action:'stockQuotes',ids:[two.id]});
    report('Stale TPEx cache can recover on demand without waiting for a future cron',
      [calls.length,calls[0].endsWith('/tpex_mainboard_quotes'),(await w.stockQuotes(e,[two.id])).quotes[two.id].p],[1,true,55]);
    const source=net;let tries=0;
    net=url=>{if (!tries++) throw Object.assign(new Error('mock timeout'),{name:'TimeoutError'});return source(url)};
    const retried=await w.fetchTw(e,'TWO');
    report('One bounded retry for a public read timeout',[tries,retried.ok],[2,true]);
    net=source;
    const damaged=env();damaged.write('px:d:TWO:'+b,{q:e.read('px:d:TWO:'+b).q});
    await w.fetchTw(damaged,'TWO');
    report('Same payload repairs an interrupted day index',damaged.read('px:days:TWO'),[b]);
    net=()=>[{Date:'1151216',SecuritiesCompanyCode:'6488',Open:'-',Close:'-'}];
    const empty=await w.fetchTw(e,'TWO');
    report('An empty close feed cannot replace an existing market file',[empty.ok,e.read('px:d:TWO:'+b).q[6488][1]],[false,55]);
    net=()=>[{Date:'1151299',SecuritiesCompanyCode:'6488',Open:'12',Close:'13'}];
    report('Reject malformed trading dates',(await w.fetchTw(e,'TWO')).ok,false);
    await assert.rejects(w.marketFetch('http://test.invalid/api'),/HTTPS/);
  }
  {
    const e=env(),get=e.LEDGER.get;
    e.LEDGER.get=async key=>{if(key.startsWith('px:meta:TW:'))throw Error('TW outage');return get(key)};
    net=url=>url.includes('tpex')?[{Date:'1151216',SecuritiesCompanyCode:'6488',Open:'45',Close:'50'}]:[{Date:'20261216',NTD_USD:'32'}];
    const log=await w.runQuotes(e,Clock.now());
    report('A failed TW index read cannot stop TPEx or FX',
      [log.find(r=>r.mk==='TW').ok,log.find(r=>r.mk==='TWO').d,log.find(r=>r.mk==='FX').d],[false,b,b]);
    const history=Array.from({length:900},(_,i)=>({Date:new Date(Clock.now()-864e5*i).toISOString().slice(0,10),NTD_USD:'32'}));
    net=()=>history;await w.fetchFx(e);const before=e.puts.length;const repeat=await w.fetchFx(e);
    report('CBC history trims old days without repeated writes',[repeat.d,repeat.same,e.read('fx:hist').length,e.puts.length-before],[b,true,800,0]);
    net=undefined;
  }
  console.log('Totals',tally);
  assert.equal(tally.BUG,0,'Quote regression');
}
main().catch(e=>{console.error(e);process.exitCode=1});
