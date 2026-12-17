// Local Sheets simulator shared with worker-ledger.cjs. No network, no real keys.
'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'worker-ledger.cjs'),'utf8')
  .split("test('reject wrong user")[0]
  .replace("'Date',js+","'Date',js.replace('await recoveryCopy(token,id)', 'await fetch.recoveryCopy(token,id)')+")
  .replace("const w=mk(localOnly,Clock);", "localOnly.recoveryCopy=(token,id)=>hook.copy(token,id);const w=mk(localOnly,Clock);")
  .replace("w.api({LEDGER}", "w.api({LEDGER,ENC_KEY:Buffer.alloc(32,42).toString('base64')}");
const {fixture,expense,buy,BOOK,OTHER,A,T,V}=new Function('require','__dirname',source+
  '\nreturn {fixture,expense,buy,BOOK,OTHER,A,T,V}')(require,__dirname);

async function setup(storeStock=false){
  const f=await fixture();
  const x=expense('first','銀行'),y=expense('second','銀行');
  x.tx.note='先前備註'; y.tx.amt=500;
  const {guardBase}=await f.batch(x,y,...(storeStock?[buy()]:[]));
  assert(guardBase?.proof);
  const copies=[];
  f.hook.copy=async(token,id)=>{
    assert.equal(token,'mock');assert.equal(id,BOOK);
    copies.push(structuredClone(f.b));
    return {id:'copy'+copies.length};
  };
  f.requests.length=0;
  const review=(data={})=>f.api('ledgerPreview',{sheet:BOOK,guardBase,...data});
  const decide=(preview,action='ledgerAccept',data={})=>f.api(action,{sheet:BOOK,guardBase,preview,...data});
  const writes=()=>f.requests.filter(x=>x.suffix===':batchUpdate');
  return {...f,copies,guardBase,review,decide,writes};
}

test('preview fields and accept only change the revision, not values',async()=>{
  const f=await setup();
  f.b[T][1][2]='2026-12-15';f.b[T][1][3]=700;f.b[T][1][5]='券商';
  f.b[T][1][8]='新備註';
  const changed=structuredClone(f.b);
  await assert.rejects(f.list(),{code:'ledger_guard'});
  const p=await f.review();
  assert(p.canAccept&&p.canRestore);
  assert.deepEqual(p.rows,[{tab:T,row:2,kind:'edit',context:'2026-12-15 · 券商 · 餐飲 · TWD 700',fields:[
    {name:'日期',before:'2026-12-16',after:'2026-12-15'},
    {name:'金額',before:'450',after:'700'},
    {name:'付款方式／轉出',before:'銀行',after:'券商'}
  ]}]);
  assert.equal(f.copies.length,0);assert.equal(f.writes().length,0);
  const done=await f.decide(p.preview);
  assert.equal(done.backupId,'copy1');
  assert.deepEqual(f.copies,[changed]);assert.deepEqual(f.b,changed);
  assert.equal(f.writes().length,1);
  assert.deepEqual(f.writes()[0].body.requests.map(r=>Object.keys(r)[0]),['deleteDeveloperMetadata','createDeveloperMetadata']);
  const ok=await f.list();assert.equal(ok.tx[0].amt,700);assert.equal(ok.tx[0].note,'新備註');
  await assert.rejects(f.decide(p.preview),{code:'recovery_base'});
  assert.equal(f.copies.length,1);
});

test('restore by ID after sorting; preserve new notes, category, other columns and other sheets',async()=>{
  const f=await setup();
  const r=f.b[T][1];r[2]='2026-12-15';r[3]=600;r[5]='券商';r[8]='新備註';r[4]='外食';r[15]='其他資料';
  [f.b[T][1],f.b[T][2]]=[f.b[T][2],f.b[T][1]];
  f.b[A][1][6]=800;f.b[A][1][1]=9000;
  const p=await f.review(), before=structuredClone(f.b), target=structuredClone(f.b);
  assert.equal(p.rows.find(x=>x.tab===T).row,3);
  target[T][2][2]='2026-12-16';target[T][2][3]=450;target[T][2][5]='銀行';target[A][1][6]=0;
  await f.decide(p.preview,'ledgerRestore');
  assert.deepEqual(f.copies,[before]);assert.deepEqual(f.b,target);
  const updates=f.writes()[0].body.requests.filter(x=>x.updateCells);
  assert.equal(updates.length,4);assert(updates.every(x=>x.updateCells.rows[0].values.length===1));
  assert.equal((await f.list()).tx[1].amt,450);
});

test('restore a deleted row with its original note by appending, never overwriting another transaction',async()=>{
  const f=await setup();
  const old=f.b[T].splice(1,1)[0];
  const p=await f.review();assert(p.canRestore);assert.equal(p.rows[0].kind,'remove');
  assert.equal(p.rows[0].row,2);
  await f.decide(p.preview,'ledgerRestore');
  assert.equal(f.b[T][1][0],'second');assert.deepEqual(f.b[T][2],old);
  assert.equal((await f.list()).tx[1].note,'先前備註');
});

test('explicitly accepting a deleted row preserves the deletion and backs up the external sheet',async()=>{
  const f=await setup();f.b[T].splice(1,1);
  const p=await f.review();await f.decide(p.preview);
  assert.deepEqual(f.b,f.copies[0]);assert.equal((await f.list()).tx.length,1);
});

test('empty, forged or cross-book baselines rejected before backup',async()=>{
  const f=await setup();f.b[T].splice(1,1);
  const tampered=structuredClone(f.guardBase);tampered.rows[T][0][8]='被偽造的備註';
  for(const candidate of [null,{},tampered,{...f.guardBase,proof:'bad'}])
    await assert.rejects(f.review({guardBase:candidate}),{code:'recovery_base'});
  await assert.rejects(f.review({sheet:OTHER}),{code:'sheet_changed'});
  await assert.rejects(f.review({sheet:''}),{code:'sheet_changed'});
  await assert.rejects(f.review({ops:[]}),{code:'sheet_changed'});
  assert.equal(f.writes().length+f.copies.length,0);
});

test('preview is bound to the latest values, expires, and cannot be guessed',async()=>{
  const f=await setup();f.b[T][1][3]=601;
  const p=await f.review();
  await assert.rejects(f.decide('bad'),{code:'recovery_stale'});
  f.b[T][1][8]='改動';
  await assert.rejects(f.decide(p.preview),{code:'recovery_stale'});
  const p2=await f.review();f.now('2026-12-16T11:06:00.000Z');
  await assert.rejects(f.decide(p2.preview),{code:'recovery_stale'});
  assert.equal(f.writes().length+f.copies.length,0);
});

test('no mutation if copy failed, returned original id, or the sheet changed during the copy',async()=>{
  for(const mode of ['copy','original','sheet','user']){
    const f=await setup();f.b[T][1][3]=601;const p=await f.review();
    f.hook.copy=async()=>{
      if(mode==='copy')return null;
      if(mode==='original')return {id:BOOK};
      if(mode==='sheet')f.b[T][1][3]=602;
      if(mode==='user')f.set('u:owner',{...f.get('u:owner'),sheet:OTHER});
      return {id:'copy'};
    };
    await assert.rejects(f.decide(p.preview,'ledgerRestore'),{code:['copy','original'].includes(mode)?'recovery_backup':'recovery_stale'});
    assert.equal(f.writes().length,0);assert.notEqual(f.b[T][1][3],450);
  }
});

test('invalid amount, account name typo or missing date cannot be accepted but can be restored',async()=>{
  for(const [i,v] of [[3,'x'],[5,'未知銀行'],[2,'']]){
    const f=await setup();f.b[T][1][i]=v;
    const p=await f.review();assert(!p.canAccept&&p.canRestore);
    await assert.rejects(f.decide(p.preview),{code:'recovery_blocked'});
    assert.equal(f.copies.length,0);
    await f.decide(p.preview,'ledgerRestore');assert.equal((await f.list()).tx[0].amt,450);
  }
});

test('duplicate ids, ambiguous changes and formulas never trigger automatic writes',async()=>{
  for(const [i,v] of [[0,'second'],[0,'newid'],[0,''],[3,'=42+1']]){
    const f=await setup();f.b[T][1][i]=v;
    if(i===0)await assert.rejects(f.review(),{code:'recovery_blocked'});
    else {
      const p=await f.review();assert(!p.canRestore&&!p.canAccept);
      await assert.rejects(f.decide(p.preview,'ledgerRestore'),{code:'recovery_blocked'});
    }
    assert.equal(f.writes().length+f.copies.length,0);
  }
});

test('stock edits can be recovered from a valid prior row, never blindly adopted',async()=>{
  const f=await setup(true);const value=f.b[V][1][8];f.b[V][1][8]=789;
  const p=await f.review();assert(!p.canAccept&&p.canRestore);
  assert.equal(p.rows[0].tab,V);await f.decide(p.preview,'ledgerRestore');
  assert.equal(f.b[V][1][8],value);await f.list();
});

test('CAS mismatch in final Sheets batch aborts recovery without a second attempt',async()=>{
  const f=await setup();f.b[T][1][3]=599;const p=await f.review();
  f.hook.before=async({body})=>{
    if(body.requests?.some(r=>r.createDeveloperMetadata))f.metadata[BOOK][0].metadataValue='g1.newer';
  };
  await assert.rejects(f.decide(p.preview,'ledgerRestore'),{code:'recovery_stale'});
  assert.equal(f.copies.length,1);assert.equal(f.writes().length,1);assert.equal(f.b[T][1][3],599);
});

test('serialized device cache works after reload and does not store account icons',async()=>{
  const f=await setup();
  f.b[A][1][4]='data:image/png;base64,private';
  const {guardBase}=JSON.parse(JSON.stringify(await f.list()));
  assert(!JSON.stringify(guardBase).includes('data:image'));
  await assert.rejects(f.review({guardBase}),{code:'recovery_stale'});
  f.b[T][1][3]=455;
  const p=await f.review({guardBase});await f.decide(p.preview,'ledgerRestore',{guardBase});
  assert.equal(f.b[T][1][3],450);assert.equal(f.b[A][1][4],'data:image/png;base64,private');
});

test('an older legitimate snapshot cannot authorize reverting a newer App write',async()=>{
  const f=await setup();await f.batch(expense('third','銀行'));
  f.b[T][1][3]=999;
  await assert.rejects(f.review(),{code:'recovery_base'});
  assert.equal(f.copies.length,0);
});

test('rows with a new identifier require explicit adoption and cannot be removed from the App',async()=>{
  const f=await setup();f.b[T].push(['appScript','支出','2026-12-15',330,'餐飲','銀行']);
  const p=await f.review();assert(p.canAccept&&!p.canRestore);
  assert.equal(p.rows[0].kind,'add');
  await assert.rejects(f.decide(p.preview,'ledgerRestore'),{code:'recovery_blocked'});
  await f.decide(p.preview);assert.equal((await f.list()).tx.length,3);
});

test('preview never silently rewrites missing protection ranges or replaced tabs',async()=>{
  const f=await setup();f.b[T][1][3]=900;
  f.protections[BOOK]=[];
  await f.review();assert.equal(f.writes().length,0);
  f.ids[BOOK][T]=4000;
  await assert.rejects(f.review(),{code:'ledger_guard'});
  assert.equal(f.writes().length+f.copies.length,0);
});

test('deleted or renamed account cannot silently orphan linked transactions',async()=>{
  const f=await setup();f.b[A][1][0]='改名';
  await assert.rejects(f.review(),{code:'recovery_blocked'});
  assert.equal(f.writes().length+f.copies.length,0);
});

