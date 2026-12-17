// node --test tests/fx-round84.cjs — pure arithmetic, no browser, API, Drive or real ledger.
'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const read=file=>fs.readFileSync(path.resolve(__dirname,'..',file),'utf8');
const html=read('index.html'),src=read('worker/worker.js').split('export { runQuotes')[0];
const day='2026-12-17',now=day+'T10:00:00.000Z';
class Clock extends Date {
  constructor(...args){super(...(args.length?args:[now]))}
  static now(){return Date.parse(now)}
}
const w=vm.runInNewContext(src+'\n({mulFix,valueHold})',{Date:Clock});
function part(start,end='\n'){
  const a=html.indexOf(start),b=html.indexOf(end,a);
  assert(a>=0&&b>a,start);
  return html.slice(a,b);
}
function panel(st,rates={},amount=''){
  const ui=[
    part('const money='),part('const CUR_PFX=','const fmtIn='),part('const stToday='),
    part('function stManualRate(','function stAdjDraft('),part('const shOk=','function stHoldInit('),
    part('const svNow=','function drawHold('),'({stMul,stNew,stHoldTotal,money})'
  ].join('\n');
  return vm.runInNewContext(ui,{Date:Clock,st,rates,stAt:()=>now,stVKey:()=>'current',effV:()=>null,
    $:key=>({value:key==='stAmt'?amount:day})});
}
function row(code,shares,mp,mk='US'){
  return {id:mk+':'+code,code,mk,shares,mp};
}
function compare(hold,rate){
  const fx={r:rate,d:day,at:day+'T08:00:00.000Z'};
  const ctx={env:{},fx:async()=>[[day,rate]],days:async()=>[],w:async()=>({s:{}})};
  const canonical=hold.map(x=>({...x,shares:x.shares.replaceAll(',','')}));
  const local=panel({hold,fx}).stHoldTotal();
  return w.valueHold(ctx,canonical,now,now,0).then(server=>{
    assert.equal(server.status,'完整');
    assert.equal(local.twd,server.twd);
    return local.twd;
  });
}
test('fixed-point half cents match the Worker for the original currency and the TWD conversion',()=>{
  const ui=panel({});
  for(const [a,b,c] of [['0.1','10.05','31.921'],['0.125','100.72','31.751'],['0.000001','1.000001','32.351'],['1','0.005','1'],['5','31.003','1']]){
    assert.equal(ui.stMul(a,b),w.mulFix(a,b));
    assert.equal(ui.stMul(a,b,c),w.mulFix(a,b,c));
  }
  assert.equal(ui.stMul('0.1','10.05'),1.01);
  assert.equal(ui.stMul('0.1','10.05','31.921'),32.08); // Do not first round USD 1.005 to 1.01.
});
test('manual total in USD rounds to cents before displaying whole TWD',()=>{
  const ui=panel({cur:'USD'},{USD:31.003},'US$5.00');
  assert.equal(ui.stNew(),155.02);
  assert.equal(ui.stNew(),w.mulFix('5','31.003'));
  assert.equal(panel({cur:'USD'},{USD:31.003},'USD 1,000.25').stNew(),w.mulFix('1000.25','31.003'));
  assert.equal(panel({cur:'TWD'},{},'NT$1,200.25').stNew(),1200.25);
  assert.equal(panel({cur:'USD',savedRate:{r:31.003,date:day}},{USD:30},'5').stNew(),155.02);
  assert.equal(panel({cur:'USD'},{USD:31},'0').stNew(),0);
  assert(Number.isNaN(panel({cur:'USD'},{},'5').stNew()));
  assert(Number.isNaN(panel({cur:'USD'},{USD:31},'not a number').stNew()));
});
test('each instrument is converted to TWD cents before summing, even when the UI shows whole dollars',async()=>{
  const total=await compare([row('AAA','0.125','100.72'),row('BBB','0.125','100.72')],31.751);
  assert.equal(total,799.5);
  assert.equal(panel({}).money(total),'$800');
  await compare([row('AAA','0.000001','281.11'),row('BBB','1,234.567891','127.02'),row('2330','385','100.123456','TW'),row('6488','555','231.005','TWO')],32.151);
});
test('missing rates and prices stay pending, and the confirmed preview still takes priority',()=>{
  const hold=[row('AAA','1','5')];
  const noFx=panel({hold}).stHoldTotal();
  assert(Number.isNaN(noFx.twd));assert.equal(noFx.miss[0],'美元匯率');
  assert(Number.isNaN(panel({hold:[row('AAA','1','')]},{USD:31.003}).stHoldTotal().twd));
  assert.equal(panel({hold},{USD:31.003}).stHoldTotal().twd,155.02);
  assert.equal(panel({hold,sv:{key:'current',status:'完整',twd:156.05}}).stHoldTotal().twd,156.05);
  assert.equal(panel({hold,sv:{key:'old',status:'完整',twd:156.05}},{USD:31.003}).stHoldTotal().twd,155.02);
});
