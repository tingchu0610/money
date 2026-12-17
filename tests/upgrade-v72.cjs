// Node 22+. Run from the repository root. Requires the v72 Git history. No external access.
// Read source and simulate a test spreadsheet in memory. No real book or credentials are used.
'use strict';
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const root=path.resolve(process.argv[2]||'.');
const read=n=>fs.readFileSync(path.join(root,n),'utf8').replace(/\r\n?/g,'\n');
const test=read('tests/worker-ledger.cjs').split("test('reject wrong user")[0];
const {fixture,expense,buy,race,fx,rename,A,json}=new Function('require','__dirname',test+'\nreturn {fixture,expense,buy,race,fx,rename,A,json}')(require,path.join(root,'tests'));
const before=cp.execFileSync('git',['show','b11c4fd6e200c906490b8882702d1be165be9af3:index.html'],{cwd:root,encoding:'utf8'}).replace(/\r\n?/g,'\n');
const now=read('index.html');
function section(src,start,end) {
 const i=src.indexOf(start), k=src.indexOf(end,i+start.length);
 if(i<0||k<0)throw Error('Source changed. Check '+start);
 return src.slice(i,k);
}
const buildLegacy=new Function('accounts','tx',
 "let editAcc='',lastAcc='',rules=[],pending;const accInfo=n=>accounts.find(a=>a.name===n),addOps=ops=>pending=ops.map((o,i)=>({...o,oid:'old-'+i}));\n"+
 section(before,'function renameAccount(from,to)','// drag to reorder:')+"\nrenameAccount('銀行','新銀行');return pending");
const worth=new Function('snap',
 "const {accounts,tx,stock:stk}=snap,ALLACC=accounts.map(a=>a.name),rates={TWD:1,...snap.rates},curOf=n=>accounts.find(a=>a.name===n)?.currency||'TWD',todayStr=()=> '2026-12-16',stToday=todayStr;\n"+
 section(now,'function balances(cut)','const ymd=d=>')+"\nreturn netWorthAt('2026-12-16',snap.stock.v.at(-1)?.twd||0)");
const balance=snap=>worth(snap).net;
function check(name,pass,data) {
 console.log(pass?'PASS':'FAIL',name,JSON.stringify(data));
 if(!pass)process.exitCode=1;
}
async function oldBook(){
 const f=await fixture();const u={...f.user,tabs:6};f.set('u:owner',u);
 for(const key of f.w.STOCK_TABS)delete f.b[key];return f;
}
(async()=>{
 const f=await fixture();
 f.b[A][1][6]=10000;
 const old=await f.batch(expense('entry','銀行'));
 const pending=buildLegacy(old.accounts,old.tx);
 const changed=expense('entry','銀行');changed.tx.amt=555;
 const newer=await f.batch(changed,buy());
 let rejection='';
 try{const r=await f.batch(...pending);rejection=r.rejected.map(x=>x.code).join(',')}catch(e){rejection=e.code||e.message}
 const after=await f.list();
 check('v72-rename-after-new-stock',balance(after)===balance(newer)&&after.tx[0].amt===555,
 {actions:pending.map(x=>x.op),opening:after.accounts.map(a=>[a.name,a.opening]),updatedAmount:after.tx[0].amt,expectedNet:balance(newer),actualNet:balance(after),rejection});
 for(const [label,op] of [['currency',fx],['rename',rename()]]){
   const g=await fixture();let response;
   try{[response]=await race(g,[expense('late','銀行')],[op])}catch(e){if(!e.code)throw e;response={rejected:[{code:e.code}]}}
   const s=await g.list(),net=balance(s);
   check('late-expense-'+label,s.tx.length===0&&!!response.rejected?.length||s.tx.length===1&&net===-450&&s.accounts.some(a=>a.name===s.tx[0].acc && a.currency==='TWD'),
    {storedTx:s.tx.map(t=>[t.acc,t.amt,t.cur]),accounts:s.accounts.map(a=>[a.name,a.currency]),rejected:response.rejected?.map(r=>r.code),net});
 }
 for(const failOnce of [false,true]){
   const h=await oldBook(),original=structuredClone(h.b);let injected=false;
   if(failOnce)h.hook.before=({suffix})=>{if(!injected&&suffix==='/values:batchUpdate'){injected=true;return json({error:'temporary'},503)}};
   try{await h.list()}catch(e){if(e.code!=='google_503')throw e}
   await h.list();
   const extra=Object.keys(h.b).filter(k=>!(k in original));
   const kept=Object.keys(original).every(k=>JSON.stringify(h.b[k])===JSON.stringify(original[k]));
   check(failOnce?'migration-retry':'migration-clean',kept&&injected===failOnce&&extra.length===4,{kept,injected,extra});
 }
 const usd={accounts:[{name:'美元存款',currency:'USD',opening:100}],stock:{adj:[],v:[]},tx:[]};
 const valid=worth({...usd,rates:{USD:32}}),missing=worth({...usd,rates:{}});
 // Accept an unavailable total or an explicit incomplete valuation. Adapt to the final UI contract.
 check('missing-usd-fx',valid.net===3200&&(!Number.isFinite(missing.net)||missing.incomplete===true||
   !!missing.missingRates?.includes('USD')||!!missing.staleRates?.includes('USD')),{valid,missing});
})().catch(e=>{console.error(e);process.exitCode=2});
