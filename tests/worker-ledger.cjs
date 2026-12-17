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
 const ids={},protections={};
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
  if(!suffix)return json({developerMetadata:metadata[id]||[],sheets:Object.keys(book).map(title=>({properties:{title,sheetId:sheetId(id,title,book),gridProperties:{columnCount:26}},protectedRanges:(protections[id]||[]).filter(p=>p.range.sheetId===sheetId(id,title,book))}))});
  if(suffix===':batchUpdate'){
   const next=structuredClone(book),rev=structuredClone(metadata[id]||[]);
   const nextIds={...ids[id]},prot=structuredClone(protections[id]||[]);
   for(const r of body.requests) {
    if(r.addProtectedRange){
      const p=r.addProtectedRange.protectedRange;
      if(prot.some(x=>p.protectedRangeId===x.protectedRangeId))return json({error:'duplicate protection id'},400);
      assert.equal(p.warningOnly,true);assert(!p.editors);
      prot.push(p);continue;
    }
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
   Object.assign(book,next);metadata[id]=rev;ids[id]=nextIds;protections[id]=prot;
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
 return {w,ids,protections,metadata,Clock,b:books[BOOK],books,user,hook,requests,api,batch,list,now:v=>ms=Date.parse(v),set,get,putPrice};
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
test('v74 fork is preserved and stops sync for manual review',async()=>{
 const f=await fixture();await f.batch(op('aa',100),op('bb',50,'aa','2026-12-01T11:00:00.000Z'));
 const extra=structuredClone(f.b[V][1]);extra[0]='cc';extra[1]='aa';extra[8]=150;extra[11]='o_cc';f.b[V].push(extra);
 const before=structuredClone(f.b[V]);await assert.rejects(f.list(),{code:'ledger_guard',sheetTab:V});assert.deepEqual(f.b[V],before);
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

async function guardedBook(){
 const f=await fixture();f.b[A][1][6]=10000;
 const spent=expense('lunch','銀行');spent.tx.amt=555;
 f.putPrice('TW','2026-12-16',{'2330':[2000,2020],'0050':[149,150.35]});
 const h=hold('bb',2,0,'2026-12-16T10:00:00.000Z','aa','TW:2330');
 h.v.holdings.push({id:'TW:0050',code:'0050',shares:'1'});
 await f.batch(spent,buy(),h);await f.list();
 assert.equal(f.b[H].length,3);
 assert.equal(f.b[Q].length,2);
 assert.equal(f.b[V][2][8],4190.35);
 return f;
}
test('v80 warnings on headers and entire stock sheets, no duplicate protections or private data in metadata',async()=>{
 const f=await guardedBook(),pr=f.protections[BOOK];
 assert.equal(pr.length,11);
 for(const [i,t] of Object.keys(f.w.HEAD).entries()){
  const rules=pr.filter(p=>p.range.sheetId===i);assert.equal(rules.length,1);
  assert.equal(rules[0].range.endRowIndex,f.w.STOCK_TABS.includes(t)?undefined:1);
  assert.equal(rules[0].warningOnly,true);
 }
 const marker=f.metadata[BOOK][0];
 assert.equal(marker.visibility,'PROJECT');assert.match(marker.metadataValue,/^g1\./);assert.doesNotMatch(marker.metadataValue,/lunch|銀行|2330/);
 const before=f.requests.length;await f.list();await f.list();
 assert.equal(f.requests.slice(before).filter(e=>e.suffix.includes('Update')).length,0);
 f.protections[BOOK].pop();await f.list();assert.equal(f.protections[BOOK].length,11);
});
test('v80 external edits are rejected before writes. Undo and retry the same queued ID exactly once',async()=>{
 const f=await guardedBook(), good=structuredClone(f.b), marker=f.metadata[BOOK][0].metadataValue;
 const later=expense('later','銀行');
 for(const [tab,mutate] of [
  [S,b=>b[S].pop()],[S,b=>b[S][1][6]=-2000],
  [H,b=>b[H].pop()],[H,b=>b[H][1][7]='3'],[H,b=>b[H][1][7]='0'],[H,b=>b[H][1][7]='2.5'],
  [H,b=>b[H].push([...b[H][2]])],[V,b=>b[H].splice(1)],
  [V,b=>b[V][2][0]=''],[V,b=>b[V][2][3]='abc'],[V,b=>b[V].push(b[V].splice(1,1)[0])],
  [V,b=>b[V][1][8]=0],[Q,b=>b[Q].pop()],[Q,b=>b[Q][1][1]='not-a-date'],[Q,b=>b[Q][1][3]=50000],
  [S,b=>b[A][1][0]='不一樣'],[A,b=>b[A][1][6]=9000],[T,b=>b[T].pop()],
  [T,b=>b[T].push([...b[T][1]])],[T,b=>b[T][1][3]=5555],[T,b=>b[T][1][2]='2026-02-30'],
  [T,b=>b[T].forEach(r=>{[r[3],r[4]]=[r[4],r[3]]})],
 ]){
   Object.assign(f.b,structuredClone(good));mutate(f.b);
   const damaged=structuredClone(f.b),n=f.requests.length;
   await assert.rejects(f.batch(later),{code:'ledger_guard',sheetTab:tab,sheetGid:Object.keys(f.w.HEAD).indexOf(tab),status:409});
   assert.equal(f.requests.slice(n).filter(e=>e.suffix.includes('Update')).length,0);
   await assert.rejects(f.list(),{code:'ledger_guard'});
   assert.deepEqual(f.b,damaged);assert.equal(f.metadata[BOOK][0].metadataValue,marker);
 }
 Object.assign(f.b,good);await f.batch(later);const last=await f.batch(later);
 assert.equal(last.tx.filter(t=>t.id==='later').length,1);assert.equal(last.stock.adj.length,1);
});
test('v80 normal notes, rates, manual new transactions, app corrections and archived positions remain usable',async()=>{
 const f=await guardedBook();f.b[T][1][8]='手動備註';f.b[R][1][1]=30;
 f.b[T].push(['','支出','2026/12/16',60,'餐飲','銀行']);
 const r=await f.list();assert.equal(r.tx[0].note,'手動備註');assert(r.tx[1].id);assert.equal(r.rates.USD,30);
 const sell=hold('cc',1,100,'2026-12-16T10:01:00.000Z','bb');sell.v.holdings=[];sell.v.confirmZero=true;
 sell.adjDel=['aa_a0'];
 const z=await f.batch(sell);assert.equal(z.stock.adj.length,0);
 const end=op('dd',0,'cc','2026-12-16T10:02:00.000Z');end.v.mode='archive';
 await f.batch(end);assert.equal((await f.list()).stock.v.at(-1).mode,'archive');
});
test('v80 revision change during read is retried, untrusted data is never accepted by the retry',async()=>{
 const f=await guardedBook();let injected=0;
 f.hook.before=async({suffix,ranges})=>{
   if(!injected&&suffix==='/values:batchGet' && ranges.length===11){injected++;await f.batch(expense('onAnotherPhone','銀行'))}
 };
 const fresh=await f.list();assert.equal(fresh.tx.length,2);assert.equal(injected,1);
 let changed=false;
 f.hook.before=({suffix,ranges})=>{
   if(!changed&&suffix==='/values:batchGet'&&ranges.length===6){changed=true;f.b[S].pop()}
 };
 await assert.rejects(f.batch(expense('new','銀行')),{code:'ledger_guard',sheetTab:S});
 assert(changed);assert.equal(f.b[T].length,3);
});
test('v80 existing invalid dates in a pre-upgrade book stop the first mutation before the baseline',async()=>{
 const f=await guardedBook();f.metadata[BOOK][0].metadataValue='oldversion';
 f.b[Q][1][1]='abc';const before=structuredClone(f.b);
 await assert.rejects(f.batch(expense('new','銀行')),{code:'ledger_guard',sheetTab:Q});
 assert.deepEqual(f.b,before);
});

test('v80 every cached tab detects cleared or reordered headers before accepting a write',async()=>{
 const f=await fixture();await f.list();
 const start=f.requests.length;
 for(const [t,head] of Object.entries(f.w.HEAD)){
   for(const candidate of [head.slice(0,-1),[head[1],head[0],...head.slice(2)]]){
     f.b[t][0]=candidate;
     await assert.rejects(f.batch(expense('new','銀行')),{
       code:f.w.STOCK_TABS.includes(t)?'bad_format':'ledger_guard',sheetTab:t,status:409
     });
     assert.deepEqual(f.b[t][0],candidate);
   }
   f.b[t][0]=head.slice();
 }
 assert.equal(f.requests.slice(start).filter(e=>e.suffix.includes('Update')).length,0);
 assert.equal((await f.batch(expense('new','銀行'))).tx.length,1);
});

test('v80 a replaced sheet with the same headers or a missing sheet cannot reset its binding',async()=>{
 for(const t of [A,H]){
   const f=await fixture();await f.list();
   const initial=f.requests.length;
   const expected={code:t===H?'bad_format':'ledger_guard',sheetTab:t};
   f.ids[BOOK][t]=987654;
   await assert.rejects(f.list(),expected);
   await assert.rejects(f.api('use',{id:BOOK}),expected);
   delete f.b[t];
   await assert.rejects(f.batch(buy()),expected);
   await assert.rejects(f.api('use',{id:BOOK}),expected);
   assert(!f.b[t]);
   assert.equal(f.requests.slice(initial).filter(e=>e.suffix.includes('Update')).length,0);
 }
});

test('v80 stock warnings bind to the alias, retaining user protections and their IDs',async()=>{
 const f=await fixture(),alias=H+'（Maneki Neko）';
 f.b[H]=[['我的研究'],['既有資料']];
 const custom=Object.keys(f.b).indexOf(H),other=Object.keys(f.b).indexOf(V);
 const protectedByUser=[
  {protectedRangeId:1784625200,range:{sheetId:custom},warningOnly:false,description:'private'},
  {protectedRangeId:12,range:{sheetId:other},warningOnly:false,description:'locked'},
  {protectedRangeId:13,range:{sheetId:1,startRowIndex:0,endRowIndex:1},warningOnly:false}
 ];
 f.protections[BOOK]=structuredClone(protectedByUser);
 await f.list();await f.list();
 const after=f.protections[BOOK];
 assert.deepEqual(after.slice(0,3),protectedByUser);
 assert.equal(after.length,12);
 assert.equal(new Set(after.map(p=>p.protectedRangeId)).size,12);
 assert.deepEqual(after.filter(p=>p.range.sheetId===custom),[protectedByUser[0]]);
 assert.deepEqual(f.b[H],[['我的研究'],['既有資料']]);
 const rule=after.find(p=>p.range.sheetId===f.ids[BOOK][alias]);
 assert(rule?.warningOnly);assert.equal(rule.range.endRowIndex,undefined);
 f.b[alias][0][7]='改過的股數';
 await assert.rejects(f.list(),{code:'bad_format',sheetTab:alias});
});

test('v80 only extends a recognized old header prefix, never overwrites an internal gap',async()=>{
 const f=await fixture();
 for(const [t,n] of [[T,9],[A,6],['分類',4],['固定收支',10],[R,2]])f.b[t][0].length=n;
 const prev=structuredClone(f.b[A].slice(1));
 await f.list();
 for(const [t,row] of Object.entries(f.w.HEAD))assert.deepEqual(f.b[t][0],row);
 assert.deepEqual(f.b[A].slice(1),prev);
 const g=await fixture();g.b[A][0][1]='';
 const old=structuredClone(g.b);
 await assert.rejects(g.list(),{code:'ledger_guard',sheetTab:A});
 assert.deepEqual(g.b,old);assert(!g.requests.some(e=>e.suffix.includes('Update')));
});

async function fiveTabBook() {
 const f=await fixture();
 for(const tab of ['分帳','旅伴',...f.w.STOCK_TABS])delete f.b[tab];
 f.b[T][0].length=14;
 f.b[T].push(['old','支出','2026-12-15',80,'餐飲','銀行','','','原始備註']);
 f.set('u:owner',{...f.user,tabs:0});
 return f;
}

test('a pre-split five-tab book gains the six missing tabs without changing saved rows',async()=>{
 const f=await fiveTabBook(),before=structuredClone(f.b);
 const migrated=await f.list();
 assert.equal(migrated.tx.length,1);assert.equal(migrated.tx[0].amt,80);
 for(const tab of Object.keys(before))assert.deepEqual(f.b[tab].slice(1),before[tab].slice(1));
 for(const [tab,head] of Object.entries(f.w.HEAD))assert.deepEqual(f.b[tab][0],head);
 for(const tab of ['分帳','旅伴',...f.w.STOCK_TABS])assert.equal(f.b[tab].length,1);
 const adds=f.requests.filter(x=>x.body.requests?.some(r=>r.addSheet));
 assert.equal(adds.length,1);
 assert.equal(adds[0].body.requests.filter(r=>r.addSheet).length,6);
 assert(adds[0].body.requests.some(r=>r.updateCells?.start.columnIndex===14));
 assert.equal(f.protections[BOOK].length,11);
 const prev=structuredClone(f.b);
 await f.list();assert.deepEqual(f.b,prev);
});

test('pre-split migration retries before and after the one atomic header and sheet update',async()=>{
 for(const stage of ['before','after']){
   const f=await fiveTabBook(),before=structuredClone(f.b);
   f.hook[stage]=({body})=>{
     if(body.requests?.some(r=>r.addSheet)){delete f.hook[stage];return json({},503)}
   };
   await assert.rejects(f.list(),{code:'google_503'});
   if(stage==='before')assert.deepEqual(f.b,before);
   else assert.equal(Object.keys(f.b).length,11);
   await f.list();
   for(const [tab,head] of Object.entries(f.w.HEAD))assert.deepEqual(f.b[tab][0],head);
   assert.deepEqual(f.b[T].slice(1),before[T].slice(1));
 }
});

test('absent split pages require unambiguous legacy evidence even when reselecting the same book',async()=>{
 for(const mutate of [
   f=>{f.b[T][0]=f.w.HEAD[T].slice()},
   f=>{f.b[T][1][14]=50},
   f=>{f.b[T][1][14]='=IF(TRUE,"",1)'},
   f=>{f.b['旅伴']=[f.w.HEAD['旅伴'].slice()]},
   f=>{f.b['分帳']=[f.w.HEAD['分帳'].slice()]},
   f=>{f.b['舊旅伴']=[f.w.HEAD['旅伴'].slice()]},
   f=>{delete f.b[A]},
   f=>{f.set('u:owner',{...f.user,tabs:6})},
   f=>{f.set('u:owner',{...f.user,tabs:0,sheetIdsBy:{[BOOK]:{[T]:0}}})},
   f=>{f.metadata[BOOK]=[{metadataKey:'maneki.ledger.revision',metadataId:1784625093}]},
 ]){
  const f=await fiveTabBook();mutate(f);const prev=structuredClone(f.b);
  await assert.rejects(f.list(),{code:'ledger_guard'});
  await assert.rejects(f.api('use',{id:BOOK}),{code:'ledger_guard'});
  assert.deepEqual(f.b,prev);assert(!f.requests.some(r=>r.suffix.includes('Update')));
 }
});

test('an existing stock book never silently recreates all four removed stock pages',async()=>{
 for(const source of ['legacy version','revision','binding']){
  const f=await fixture();
  if(source!=='legacy version'){
    await f.batch(buy());
    if(source==='revision')f.set('u:owner',{...f.user,tabs:0});
    else f.metadata[BOOK]=[];
  }
  for(const t of f.w.STOCK_TABS)delete f.b[t];
  const start=f.requests.length,prev=structuredClone(f.b);
  await assert.rejects(f.list(),{code:'bad_format'});
  await assert.rejects(f.api('use',{id:BOOK}),{code:'bad_format'});
  assert.deepEqual(f.b,prev);assert(!f.requests.slice(start).some(r=>r.suffix.includes('Update')));
 }
});

test('v80 concurrent protection repair resolves an already-installed range without duplication',async()=>{
 const f=await fixture();await f.list();
 f.protections[BOOK].pop();
 let injected=false;
 f.hook.before=({body})=>{
   const warning=body.requests?.find(q=>q.addProtectedRange)?.addProtectedRange.protectedRange;
   if(warning&&!injected){injected=true;f.protections[BOOK].push(structuredClone(warning))}
 };
 await f.list();await f.list();
 assert(injected);assert.equal(f.protections[BOOK].length,11);
});
