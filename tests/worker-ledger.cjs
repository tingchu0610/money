// Run with node --test tests/worker-ledger.cjs (Node 22+).
// Local fixtures only. Simulate Sheets atomic subrequests, including revision conflicts.
'use strict';
const test=require('node:test');
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const src=name=>fs.readFileSync(path.join(__dirname,'..',name),'utf8');
const js=src('worker/worker.js').replace('export default {','const worker = {').replace(/^export \{[^}]+\};/m,'');
const mk=new Function('fetch','Date',js+'\nreturn {VERSION,HEAD,TABS_V,STOCK_TABS,DEFAULT_ACC,api,sha,TOKENS,txRow};');
const BOOK='financial_fixture_A_123456789',OTHER='financial_fixture_B_123456789';
const A='預算', R='匯率', V='股票版本', H='持股明細', S='股票異動', Q='估值歷史', T='紀錄';

const json=(o,s=200)=>new Response(JSON.stringify(o),{status:s});
const op=(id,amt,base='',at='2026-12-16T09:00:00.000Z',adj=[])=>({oid:'o_'+id,op:'stockSave',v:{id,pid:'main',mode:'manual',amt:String(amt),cur:'TWD',rate:'1',at},base,adj});
const hold=(id,n,mp,at,base='',sym='TW:9999')=>{const z=op(id,0,base,at);Object.assign(z.v,{mode:'hold',holdings:[{id:sym,mk:sym.split(':')[0],code:sym.split(':')[1],shares:String(n),mp:String(mp||''),mpDate:mp?'2026-12-16':''}]});return z};
const adj=(id,n,kind='settle',acc='銀行')=>({kind,id,acc,date:'2026-12-16',amt:n});
function gate(){let resolve;let wait=new Promise(res=>resolve=res);return {wait,resolve}}
async function fixture(){
 let ms=Date.parse('2026-12-16T11:00:00.000Z');
 class Clock extends Date{constructor(...args){super(...(args.length?args:[ms]))}static now(){return ms}}
 const kv=new Map(),set=(k,v)=>kv.set(k,JSON.stringify(v)),get=k=>JSON.parse(kv.get(k)||'null');
 const LEDGER={get:async k=>kv.get(k)??null,put:async(k,v)=>kv.set(k,v),delete:async k=>kv.delete(k)};
 const books={},hook={},requests=[],metadata={};
 const ids={};
 function sheetId(id,title,book){return ids[id]?.[title]??Object.keys(book).indexOf(title)}
 function coords(range){const m=/^'([^']+)'!([A-Z])(\d+):([A-Z])(\d*)$/.exec(range);assert(m,'unmocked range '+range);return [m[1],m[2].charCodeAt(0)-65,+m[3]-1,m[4].charCodeAt(0)-64,+m[5]||undefined]}
 function read(b,range){
  const [s,c,r,end,last]=coords(range);if(!b[s])throw Error('missing tab '+s);
  const out=b[s].slice(r,last).map(row=>{const a=row.slice(c,end);while(a.length&&(a.at(-1)===''||a.at(-1)==null))a.pop();return a.map(v=>v??'')});
  while(out.length&&!out.at(-1).length)out.pop();return out;
 }
 function put(b,{range,values}){const [s,c,r]=coords(range);assert(b[s]);for(const [i,row] of values.entries()){const a=b[s][r+i]||(b[s][r+i]=[]);for(const [j,v] of row.entries())if(v!==null)a[c+j]=v}}
 async function localOnly(url,opt={}){
  const u=new URL(url),body=opt.body?JSON.parse(opt.body):{},pth=decodeURIComponent(u.pathname);
  assert.equal(u.host,'sheets.googleapis.com','no non-Sheets calls in mock');
  const m=/^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(pth);assert(m,'unexpected route');
  const [,id,suffix]=m,book=books[id];assert(book,'unmocked book');
  const evt={id,suffix,book,body,ranges:u.searchParams.getAll('ranges')};requests.push(evt);
  const skip=await hook.before?.(evt);if(skip)return skip;
  if(!suffix)return json({developerMetadata:metadata[id]||[],sheets:Object.keys(book).map(title=>({properties:{title,sheetId:sheetId(id,title,book),gridProperties:{columnCount:26}}}))});
  if(suffix===':batchUpdate'){
   const next=structuredClone(book),rev=structuredClone(metadata[id]||[]);
   const nextIds={...ids[id]};
   for(const r of body.requests) {
    if(r.addSheet){
      const {title:t,sheetId:sid}=r.addSheet.properties;assert(!next[t]);
      if(sid!==undefined){assert(!Object.keys(next).some(k=>(nextIds[k]??Object.keys(next).indexOf(k))===sid));nextIds[t]=sid}
      next[t]=[];continue;
    }
    if(r.deleteDeveloperMetadata){
      const look=r.deleteDeveloperMetadata.dataFilter.developerMetadataLookup;
      const i=rev.findIndex(v=>Object.keys(look).every(k=>v[k]===look[k]));
      if(i>=0)rev.splice(i,1);continue;
    }
    if(r.createDeveloperMetadata){
      const key=r.createDeveloperMetadata.developerMetadata;
      assert(key.location.spreadsheet===true&&key.visibility==='PROJECT');
      if(rev.some(x=>x.metadataId===key.metadataId))return json({error:'duplicate metadata id'},400);
      rev.push(key);continue;
    }
    const a=r.appendCells||r.updateCells;assert(a,'unexpected mock request');
    const sheet=Object.keys(next).find((n,i)=>(nextIds[n]??i)===(a.start?.sheetId??a.sheetId));assert(next[sheet]);
    const rows=a.rows.map(row=>row.values.map(c=>c.userEnteredValue?.numberValue??c.userEnteredValue?.stringValue??''));
    if(a.start)rows.forEach((x,i)=>{const index=a.start.rowIndex+i;const row=next[sheet][index]??=[];row.splice(a.start.columnIndex,x.length,...x)});
    else next[sheet].push(...rows);
   }
   Object.assign(book,next);metadata[id]=rev;ids[id]=nextIds;
   const after=await hook.after?.(evt);return after||json({});
  }
  if(suffix.startsWith('/values/'))return json({values:read(book,suffix.slice(8))});
  if(suffix==='/values:batchGet')return json({valueRanges:evt.ranges.map(r=>({values:read(book,r)}))});
  if(suffix==='/values:batchUpdate'){
   for(const d of body.data)put(book,d);
   const after=await hook.after?.(evt);return after||json({});
  }
  throw Error('unexpected request '+suffix);
 }
 const w=mk(localOnly,Clock);
 for(const k of [BOOK,OTHER]){const b=books[k]=Object.fromEntries(Object.entries(w.HEAD).map(([t,h])=>[t,[h.slice()]]));b[A].push(['銀行','','銀行帳戶','','','TWD',0],['券商','','投資・貸款','','','TWD',0]);b[R].push(['USD',32])}
 const user={sub:'owner',email:'owner@example.invalid',sheet:BOOK,tabs:7,tabsFor:BOOK,trips:[]};
 set('u:owner',user);kv.set('s:'+await w.sha('local'),'owner');w.TOKENS.set('owner',{t:'mock',exp:Clock.now()+9999999999});
 const api=(action,data={})=>w.api({LEDGER},structuredClone({action,session:'local',...data}),'https://local.invalid',{});
 const batch=(...ops)=>api('batch',{sheet:BOOK,ops,supportsTxReview:true}),list=()=>api('list',{sheet:BOOK});
 const putPrice=(mk,d,q)=>{set('px:d:'+mk+':'+d,{q});set('px:days:'+mk,[...new Set([...(get('px:days:'+mk)||[]),d])].sort())};
 return {w,ids,Clock,b:books[BOOK],books,user,hook,requests,api,batch,list,now:v=>ms=Date.parse(v),set,get,putPrice};
}


const rename=(from='銀行',to='新銀行')=>({oid:'rename',op:'accountRename',from,to,currency:'TWD'});
const buy=(id='aa',base='')=>op(id,3000,base,undefined,[{...adj(id+'_a0',-3000),cur:'TWD'}]);
const fx={op:'account',name:'銀行',oid:'fx',currency:'USD'};
const expense=(id,name)=>({oid:id,op:'upsert',tx:{id,kind:'out',date:'2026-12-16',amt:450,cat:'餐飲',acc:name,cur:'TWD'}});
const race=async(f,delayed,first)=>{
 await f.list();
 const seen=gate(),release=gate();
 f.hook.before=async({body})=>{if(!body.requests?.some(r=>r.createDeveloperMetadata))return;delete f.hook.before;seen.resolve();await release.wait};
 const task=f.batch(...delayed);
 await Promise.race([seen.wait,task.then(()=>assert.fail('no guarded write'))]);
 const fast=await f.batch(...first);release.resolve();
 return [await task,fast];
};
test('reject wrong user or sheet before opening the workbook',async()=>{
 const f=await fixture();
 for(const owner of [{ownerSheet:OTHER,ownerEmail:f.user.email},{ownerSheet:BOOK,ownerEmail:'other@example.invalid'}])
   await assert.rejects(f.batch({...buy(),...owner}),{code:'sheet_changed'});
 assert.equal(f.requests.length,0);
 const ok=await f.batch({...buy(),ownerSheet:BOOK,ownerEmail:f.user.email});assert.equal(ok.stock.adj.length,1);
});
test('simultaneous first writes and a retried order only apply once',async()=>{
 const f=await fixture(),b=buy();await race(f,[b],[b]);await f.batch(b);
 assert.equal(f.b[V].length,2);assert.equal(f.b[S].length,2);
});
test('settlement first blocks overlapping currency change',async()=>{
 const f=await fixture();const [late]=await race(f,[fx],[buy()]);assert.equal(late.rejected[0].code,'acc_has_stock');
 assert.equal(f.b[A][1][5],'TWD');assert.equal(f.b[S].length,2);
});
test('currency first rejects both settlements instead of writing a compensating empty version',async()=>{
 const f=await fixture();const [late]=await race(f,[buy(),buy('bb','aa')],[fx]);
 assert.equal(late.rejected.length,2);assert.equal(f.b[V].length,1);assert.equal(f.b[S].length,1);
 assert.equal(f.b[A][1][5],'USD');
});
test('existing holdings and original settlement survive a rejected correction',async()=>{
 const f=await fixture();const h=hold('aa',20,100,'2026-12-15T08:00:00.000Z');h.adj=[{...adj('aa_a0',-2000,'settle','券商'),cur:'TWD'}];
 await f.batch(h);const b={...buy('bb','aa'),adjDel:['aa_a0']};
 const [late]=await race(f,[b],[fx]);assert.equal(late.rejected[0].code,'adj_currency');
 assert.equal(late.stock.h.aa[0].shares,'20');assert.equal(late.stock.adj[0].id,'aa_a0');assert.equal(late.stock.v.length,1);
 assert.equal((await f.batch(b)).rejected[0].code,'adj_currency');
});
test('rename carries records, settings, prior and just-arrived settlements',async()=>{
 const f=await fixture();f.b[A][1][6]=10000;f.b[A][2][9]='銀行';f.b['固定收支'].push(['abc','支出',1,'餐飲','銀行']);
 await f.batch(expense('lunch','銀行'));
 const [late]=await race(f,[rename()],[buy()]);
 assert.equal(late.stock.adj[0].acc,'新銀行');assert.equal(late.tx[0].acc,'新銀行');assert.equal(late.rules[0].acc,'新銀行');
 assert.equal(late.accounts[1].payFrom,'新銀行');assert.equal(late.accounts[0].opening,10000);
 const g=await fixture();const same=await g.batch(buy(),rename());assert.equal(same.stock.adj[0].acc,'新銀行');
});
test('rename cannot overwrite an existing account or recreate an account after another rename',async()=>{
 const f=await fixture();f.b[A][1][6]=10000;f.b[A][2][6]=20000;
 const result=await f.batch(rename('銀行','券商'),expense('later','券商'));
 assert.deepEqual(result.rejected.map(x=>x.code),['account_conflict','rename_blocked']);assert.deepEqual(result.done,['rename']);
 assert.deepEqual(result.accounts.map(x=>x.opening),[10000,20000]);assert.equal(result.tx.length,0);
 const [late]=await race(f,[rename()],[rename('銀行','分店')]);
 assert.equal(late.rejected[0].code,'account_conflict');assert.deepEqual(late.accounts.map(x=>x.name),['分店','券商']);
});
test('a custom stock tab with data only in O4 stays intact',async()=>{
 const f=await fixture();f.b[V]=[[],[],[],[...Array(14).fill(''),'private']];const custom=structuredClone(f.b[V]);
 const ok=await f.batch(buy());assert.deepEqual(f.b[V],custom);assert.equal(ok.stock.v.length,1);
});
test('mixed account and stock writes remain atomic on transient failure',async()=>{
 const f=await fixture();await f.list();
 const edit={op:'account',name:'銀行',opening:10000,oid:'opening'};
 f.hook.before=({body})=>{if(body.requests?.some(r=>r.appendCells)){assert(body.requests.some(r=>r.updateCells));return json({message:'failed'},503)}};
 await assert.rejects(f.batch(edit,buy()),{code:'google_503'});
 assert.equal(f.b[V].length,1);assert.equal(f.b[A][1][6],0);delete f.hook.before;await f.batch(edit,buy());
 assert.equal(f.b[V].length,2);assert.equal(f.b[A][1][6],10000);
});
test('legacy expanded rename keeps current records, not the offline snapshot',async()=>{
 const legacy=[{op:'account',oid:'a',name:'新銀行',currency:'TWD',group:'銀行帳戶',opening:0},
   expense('legacy','新銀行'),{op:'stockAdjRename',oid:'b',from:'銀行',to:'新銀行'},
   {op:'accountOrder',oid:'c',names:['新銀行','券商']},{op:'accountDelete',oid:'d',name:'銀行'}];
 const f=await fixture();const x=expense('legacy','銀行');x.tx.amt=555;await f.batch(x,buy());
 const result=await f.batch(...legacy);
 assert.equal(result.tx[0].amt,555);assert.equal(result.stock.adj[0].acc,'新銀行');
 assert.deepEqual(result.done,legacy.map(o=>o.oid));
 const g=await fixture();await g.batch({op:'account',name:'新銀行',currency:'TWD',opening:900,oid:'other'});
 await assert.rejects(g.batch(...legacy),{code:'account_conflict'});
 assert.equal((await g.list()).accounts.length,3);
});
test('no write on mismatched currencies in old offline orders; a legacy unscoped TWD order still works',async()=>{
 const f=await fixture();await f.batch(fx);const old=buy();delete old.adj[0].cur;
 assert.equal((await f.batch(old)).rejected[0].code,'adj_currency');
 const g=await fixture();assert.equal((await g.batch(old)).stock.adj.length,1);
});
test('v74 fork is preserved and surfaced for manual review',async()=>{
 const f=await fixture();await f.batch(op('aa',100),op('bb',50,'aa','2026-12-01T11:00:00.000Z'));
 const extra=structuredClone(f.b[V][1]);extra[0]='cc';extra[1]='aa';extra[8]=150;extra[11]='o_cc';f.b[V].push(extra);
 const before=structuredClone(f.b[V]),res=await f.list();assert.match(res.warn,/未採用/);assert.deepEqual(f.b[V],before);
});

test('v72 unmarked account rename moves the current rows and settlements once, not old snapshots',async()=>{
 const f=await fixture();f.b[A][1][6]=10000;
 const old=expense('entry','新銀行');
 const changed=expense('entry','銀行');changed.tx.amt=555;
 await f.batch(changed,buy());
 const pending=[{op:'account',oid:'r0',name:'新銀行',group:'銀行帳戶',currency:'TWD',opening:10000},old,
  {op:'accountOrder',oid:'r1',names:['新銀行','券商']},{op:'accountDelete',oid:'r2',name:'銀行'}];
 const saved=await f.batch(...pending);
 assert.deepEqual(saved.accounts.map(a=>[a.name,a.opening]),[['新銀行',10000],['券商',0]]);
 assert.deepEqual(saved.tx.map(x=>[x.acc,x.amt]),[['新銀行',555]]);
 assert.deepEqual(saved.stock.adj.map(x=>[x.acc,x.amt]),[['新銀行',-3000]]);
 assert.deepEqual(saved.done,pending.map(x=>x.oid));
 const stable=structuredClone(f.b);
 await assert.rejects(f.batch(...pending),{code:'account_conflict'});assert.deepEqual(f.b,stable);
});

const transfer=(id,toCur='TWD')=>({oid:id,op:'upsert',tx:{id,kind:'xfer',date:'2026-12-16',amt:320,cur:'TWD',acc:'銀行',to:'券商',toCur,...(toCur==='USD'?{toAmt:10}:{})}});
test('retry after a concurrent account rename or currency change rejects only the delayed transaction',async()=>{
 for(const [item,change] of [
   [expense('out','銀行'),fx],[expense('out','銀行'),rename()],
   [transfer('from'),rename()],[transfer('to'),rename('券商','他行')],
   [transfer('from'),fx],[transfer('to'),{...fx,name:'券商'}]
 ]){
   const f=await fixture();const [res]=await race(f,[item],[change]);
   assert.deepEqual(res.rejected.map(x=>[x.oid,x.code]),[[item.oid,'tx_account_changed']]);
   assert.deepEqual(res.done,[item.oid]);assert.equal(res.tx.length,0);assert.equal(f.b[T].length,1);
 }
 const g=await fixture();
 const mixed=await g.batch(expense('ok','銀行'),expense('bad','不存在'));
 assert.deepEqual(mixed.tx.map(x=>x.id),['ok']);assert.deepEqual(mixed.rejected.map(x=>x.oid),['bad']);
});
test('v72-v78 cannot silently drop a rejected transaction or write half the batch',async()=>{
 const f=await fixture();
 await f.batch(fx);
 await assert.rejects(f.api('batch',{sheet:BOOK,ops:[expense('ok','券商'),expense('late','銀行')]}),{code:'tx_account_changed',status:409});
 assert.equal(f.b[T].length,1);
 const current=await f.batch(expense('ok','券商'),expense('late','銀行'));
 assert.deepEqual(current.tx.map(x=>x.id),['ok']);assert.deepEqual(current.rejected.map(x=>x.oid),['late']);
});

test('legacy and v79 transfers validate destination currency and preserve correct transfer amounts',async()=>{
 const f=await fixture(), tw=transfer('tw');delete tw.tx.toCur;
 const old=await f.batch(tw);assert.equal(old.tx[0].amt,320);assert.equal(old.rejected.length,0);
 const g=await fixture();await g.batch({...fx,name:'券商'});
 const usd=transfer('us','USD'), unknown=transfer('old','USD');delete unknown.tx.toCur;
 const mixed=await g.batch(usd,unknown,transfer('tw'),{op:'upsert',oid:'same',tx:{...tw.tx,id:'same',to:'銀行'}});
 assert.deepEqual(mixed.tx.map(x=>[x.id,x.toAmt]),[['us',10]]);
 assert.deepEqual(mixed.rejected.map(x=>x.oid),['old','tw','same']);
 const h=await fixture();
 const reviewed=await h.batch({op:'upsert',oid:'q',tx:{...expense('q','').tx,review:true}});
 assert.equal(reviewed.tx[0].review,true);assert.equal(reviewed.tx[0].acc,'');
});

test('v72 migration retries a lost addSheet response or failed seed without duplicate tabs',async()=>{
 for(const problem of ['seed','response']){
   const f=await fixture();for(const t of f.w.STOCK_TABS)delete f.b[t];
   f.set('u:owner',{...f.user,tabs:6});const before=structuredClone(f.b);
   let failed=false;
   f.hook[problem==='seed'?'before':'after']=({body,suffix})=>{
     if(!failed&&(problem==='seed'?suffix==='/values:batchUpdate':body.requests?.some(r=>r.addSheet))){
       failed=true;return json({message:'interrupted'},503)
     }
   };
   await assert.rejects(f.list(),{code:'google_503'});assert.equal(failed,true);
   await f.list();await f.list();
   for(const [tab,rows] of Object.entries(before))assert.deepEqual(f.b[tab],rows);
   assert.deepEqual(Object.keys(f.b).filter(t=>!(t in before)),f.w.STOCK_TABS);
   for(const t of f.w.STOCK_TABS)assert.deepEqual(f.b[t],[f.w.HEAD[t]]);
   assert.equal((await f.batch(buy())).stock.adj.length,1);
 }
});
test('all four custom tab names survive interrupted setup, cached alias damage and sheet ID replacement',async()=>{
 const f=await fixture();
 for(const t of f.w.STOCK_TABS)f.b[t]=[[],[],[],[...Array(14).fill(''),'private']];
 const before=structuredClone(f.b);
 f.hook.before=({suffix})=>{if(suffix==='/values:batchUpdate'){delete f.hook.before;return json({},503)}};
 await assert.rejects(f.list(),{code:'google_503'});await f.list();await f.batch(buy());
 for(const t of f.w.STOCK_TABS)assert.deepEqual(f.b[t],before[t]);
 const alias=V+'（Maneki Neko）';assert.equal(Object.keys(f.b).length,Object.keys(before).length+4);
 const good=structuredClone(f.b[alias]); f.b[alias]=[['user sheet'],['private']];
 const damaged=structuredClone(f.b);
 await assert.rejects(f.batch(op('bb',55,'aa')),{code:'bad_format'});
 await assert.rejects(f.api('use',{id:BOOK}),{code:'bad_format'});
 assert.deepEqual(f.b,damaged);
 f.b[alias]=good;f.ids[BOOK][alias]++;
 await assert.rejects(f.api('use',{id:BOOK}),{code:'bad_format'});assert.deepEqual(f.b[alias],good);
});
