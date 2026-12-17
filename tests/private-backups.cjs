// Exercise real monthly scheduler, folder isolation, retention and recovery copies offline.
'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'..','worker','worker.js'),'utf8').replace(/^export \{[^}]*\};/m,'').replace('export default {','const worker={');
const mk=new Function('Date','fetch',src+'\nreturn {worker,updateBackup,recoveryCopy,sha,TOKENS,backupNow};');
async function fixture(){
 let ms=Date.parse('2026-12-31T19:00:00Z');
 class Clock extends Date{constructor(...a){super(...(a.length?a:[ms]))}static now(){return ms}}
 let u={sub:'person',sheet:'source',backup:{on:true,last:'2026-12-17'}};
 let folder=null;const copies=[],files=[],trashes=[],s={};
 const db=new Map(),env={LEDGER:{get:async k=>db.get(k),put:async(k,v)=>db.set(k,v),list:async()=>({list_complete:true,keys:[{name:'u:person'}]})}};
 function user(){return JSON.parse(db.get('u:person'))}
 function set(o){db.set('u:person',JSON.stringify(o))}
 set(u);
 const w=mk(Clock,async(url,op)=>{
   const a=new URL(url),p=a.pathname.substring('/drive/v3/files'.length),q=a.searchParams,b=op.body&&JSON.parse(op.body),json=o=>Response.json(o);
   if(a.origin==='https://sheets.googleapis.com'){
     if(a.pathname.endsWith(':copyTo')){
       assert.equal(a.pathname,'/v4/spreadsheets/source/sheets/51:copyTo');assert.equal(b.destinationSpreadsheetId,'new'+copies.length);s.wrote=true;
       return json({sheetId:13});
     }
     if(a.pathname.endsWith(':batchUpdate')){assert.equal(b.requests[1].deleteSheet.sheetId,0);return json({})}
     if(a.pathname.endsWith('values:batchGet'))return json({valueRanges:[{values:[[s.mismatch&&url.includes('/new')?9:1,'=2+2']]}]});
     return json({sheets:[{properties:{sheetId:a.pathname.endsWith('/source')?51:0,title:'紀錄',sheetType:'GRID',index:0}}]});
   }
   assert.equal(a.origin,'https://www.googleapis.com');
   if (!p && !op.method){
     if(q.get('q').includes('manekiFolder'))return json({files:[{id:'shared',shared:true,ownedByMe:true},...(folder?[folder]:[])]});
     return json({files});
   }
   if(op.method==='POST')assert.equal(q.get('ignoreDefaultVisibility'),'true');
   if(!p && op.method==='POST' && b.mimeType.endsWith('folder')){assert.deepEqual(b.parents,['root']);folder={...b,id:'private',ownedByMe:true,shared:false};return json(folder)}
   if(p==='/private')return json({...folder,shared:!!s.changed});
   if(!p && op.method==='POST'){
     assert.deepEqual(b.parents,['private']);
     if(s.denied)return new Response('{}',{status:403});
     s.draft={...b,ownedByMe:true,id:'new'+copies.length,shared:!!s.publicEmpty};return json(s.draft);
   }
   if(s.draft && p==='/'+s.draft.id+'/permissions') return json({permissions:[{id:'org',role:'reader',type:s.publicEmpty}]});
   if(s.draft && p==='/'+s.draft.id+'/permissions/org'&&op.method==='DELETE'){
     assert(!s.wrote);s.draft.shared=false;return new Response(null,{status:204})
   }
   if(s.draft && p==='/'+s.draft.id){
      if(op.method==='PATCH'){const copy={...s.draft,...b};copies.push(copy);files.unshift(copy);if(s.onCopy)s.onCopy();return json(copy)}
      return json(s.draft);
   }
   if(op.method==='PATCH'){assert.deepEqual(b,{trashed:true});trashes.push(p);return json({})}
   throw Error('unexpected Google endpoint');
 });
 w.TOKENS.set(u.sub,{t:'dummy',exp:ms+200*86400000});db.set('s:'+await w.sha('sess'),'person');
 async function cron(){const jobs=[];await w.worker.scheduled({cron:'0 19 * * *'},env,{waitUntil:p=>jobs.push(p)});await Promise.all(jobs)}
 return {w,u,env,user,set,copies,files,s,cron,trashes,day:d=>{ms+=86400000*d}};
}
test('first of Taipei month, duplicate cron, failed job retry, no backups after opting out',async()=>{
 const x=await fixture();x.s.denied=true;await x.cron();assert.equal(x.user().backup.last,'2026-12-17');x.day(1);x.s.denied=false;
 await x.cron();await x.cron();assert.equal(x.user().backup.last,'2027-01-02');assert.equal(x.copies.length,1);
 x.set({...x.u,backup:{on:false}});await x.cron();assert.equal(x.copies.length,1);
});
test('immediate copy required on enable, same month re-enable reuses it; recovery separate',async()=>{
 const x=await fixture();x.set({...x.u,backup:{on:false}});
 x.s.denied=true;await assert.rejects(x.w.updateBackup(x.env,x.user(),true,'sess'),{code:'backup_failed'});assert.equal(x.user().backup.on,false);
 x.s.denied=false;const bk=await x.w.updateBackup(x.env,x.user(),true,'sess');assert.deepEqual(bk,{on:true,last:'2027-01-01'});
 await x.w.updateBackup(x.env,x.user(),false,'sess');await x.w.updateBackup(x.env,x.user(),true,'sess');assert.equal(x.copies.length,1);
 const r=await x.w.recoveryCopy('dummy','source');assert(r.id!==x.copies[0].id);assert.equal(x.copies[1].appProperties.manekiCopy,'recovery-v1');
});
test('never copy to shared folder, never accept when backup fails',async()=>{
 const x=await fixture();x.s.changed=true;await assert.rejects(x.w.recoveryCopy('dummy','source'),{code:'recovery_backup'});assert.equal(x.copies.length,0);
});
test('only rotate generated monthly copies of the current ledger, keep 12 plus all unrelated files',async()=>{
 const x=await fixture(),k=await x.w.sha('maneki-monthly-v1:person:source');
 const f={ownedByMe:true,shared:false,parents:['private'],appProperties:{manekiCopy:'monthly-v1',manekiMonthly:k}};
 for(let i=0;i<13;i++)x.files.push({...f,id:'old'+i});
 x.files.push({...f,id:'source'},{...f,id:'shared',shared:true},{...f,id:'other',appProperties:{...f.appProperties,manekiMonthly:'different'}},{...f,id:'restore',appProperties:{manekiCopy:'recovery-v1'}});
 await x.cron();assert.deepEqual(x.trashes,['/old11','/old12']);assert.equal(x.user().backup.last,'2027-01-01');
});
test('only remove a domain reader from a new empty file, before populating it',async()=>{
 const x=await fixture();x.s.publicEmpty='domain';await x.w.recoveryCopy('dummy','source');assert(x.s.wrote);assert.equal(x.copies[0].shared,false);
 const y=await fixture();y.s.publicEmpty='anyone';await assert.rejects(y.w.recoveryCopy('dummy','source'));assert(!y.s.wrote);
});
test('mismatch between formula snapshots cannot become a restore point or successful backup',async()=>{
 const x=await fixture();x.s.mismatch=true;await x.cron();assert.equal(x.user().backup.last,'2026-12-17');assert.equal(x.copies.length,0);
});
test('a concurrent change of ledger cannot mark the new ledger backed up',async()=>{
 const x=await fixture();x.s.onCopy=()=>x.set({...x.u,sheet:'other'});await x.cron();assert.equal(x.user().sheet,'other');assert.equal(x.user().backup.last,'2026-12-17');
});
