// Run from project root: node --test test/integration/*.test.mjs
import assert from 'node:assert/strict';
import {before,beforeEach,test} from 'node:test';
import fs from 'node:fs';
import {createRequire} from 'node:module';
fs.mkdirSync(new URL('../evidence/',import.meta.url),{recursive:true});
const require=createRequire(import.meta.url);
const init=require('../../app/vendor/sql-wasm.js');
globalThis.initSqlJs=()=>init({wasmBinary:fs.readFileSync(new URL('../../app/vendor/sql-wasm.wasm',import.meta.url))});
const saved=new Map();globalThis.localStorage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
const {Engine}=await import('../../app/engine.js');
const {q,initDb,persist,getDb}=await import('../../app/lib/db.js');
const {initialMessages:messages,followupMessages:followups}=await import('../../app/lib/demo-cases.js');
before(async()=>Engine.init());beforeEach(()=>Engine.resetDemo());
const po=id=>q.get('SELECT * FROM po_lines WHERE po_id=?',id);
const snapshot=()=>JSON.stringify(q.all('SELECT * FROM po_lines ORDER BY id'));
const process=i=>Engine.intake(messages[i].text);

test('all three original Aotea PO identifiers and alphanumeric SKUs parse through Engine.intake',async()=>{
 for(let i=0;i<3;i++){const r=await process(i);assert.equal(r.extraction.po_number,messages[i].po);assert.equal(r.extraction.issues.length,0);assert(r.extraction.lines.length);}
 assert.equal(Engine.state().documents.length,3);
});
test('ship dates never become arrival dates; PO and stock remain unchanged',async()=>{
 const before=snapshot();const r=await process(0);assert.deepEqual(r.extraction.lines.map(l=>l.ship_date),['2026-06-19','2026-07-03']);assert(r.extraction.lines.every(l=>l.arrival_date===null));assert.equal(snapshot(),before);assert.equal(r.alerts[0].action_type,'acknowledge');
});
test('10% price increase creates a USD 960 proposal without updating price/date/qty',async()=>{
 const before=snapshot();const r=await process(1);const a=r.alerts[0];assert.equal(a.action_type,'approve_supplier_price');const p=JSON.parse(a.action_payload);assert.equal(p.new_price,26.4);assert.equal(p.delta,960);assert(Math.abs(p.increase_pct-10)<1e-8);assert.equal(r.autoCount,0);assert.equal(snapshot(),before);
});
test('price approval updates only approved price and creates a missing ETA follow-up',async()=>{
 const r=await process(1);Engine.execAlert(r.alerts[0].id);const line=po('PO-26045');assert.equal(line.purch_price,26.4);assert.equal(line.qty_confirmed,0);assert.equal(line.status,'ordered');assert.equal(line.promise_date,'2026-06-30');assert(Engine.state().alerts.open.some(a=>JSON.parse(a.action_payload).followup_kind==='missing_eta'));
});
test('rejecting price retains the original price, quantity and date',async()=>{
 const r=await process(1);const before=snapshot();Engine.rejectAlert(r.alerts[0].id,'供应商需维持原订单价格。');assert.equal(snapshot(),before);assert.equal(q.get('SELECT resolution_kind FROM alerts WHERE id=?',r.alerts[0].id).resolution_kind,'rejected');
});
test('pending price cannot be bypassed by a blanket confirmation',async()=>{
 await process(1);const r=await Engine.intake('PO-26045 all lines confirmed as scheduled.');assert.equal(r.autoCount,0);assert.equal(po('PO-26045').status,'ordered');
});
test('arrival delay uses ATP zero and never changes the customer promise',async()=>{
 const r=await process(2);const a=r.alerts[0],p=JSON.parse(a.action_payload);assert.equal(a.priority,'critical');assert.equal(p.impact.available,0);assert.equal(p.impact.demands[0].so_id,'SO-10228');Engine.execAlert(a.id);assert.equal(po('PO-26043').promise_date,'2026-08-10');assert.equal(q.get("SELECT requested_date FROM so_lines WHERE so_id='SO-10228'").requested_date,'2026-07-20');assert(Engine.state().alerts.open.some(a=>JSON.parse(a.action_payload).followup_kind==='customer_impact'));
});
test('later ETA evidence via native intake leads to separate ETD/ETA delivery legs with conserved order qty',async()=>{
 const initial=await process(0);const r=await Engine.intake(followups[0].text);assert.equal(r.alerts[0].action_type,'approve_delivery_schedule');assert.equal(q.all('SELECT * FROM delivery_schedules').length,0);Engine.execAlert(r.alerts[0].id);const legs=Engine.state().deliverySchedules;assert.deepEqual(legs.map(l=>[l.qty,l.ship_date,l.arrival_date]),[[200,'2026-06-19','2026-06-24'],[150,'2026-07-03','2026-07-08']]);assert.equal(po('PO-26047').qty_ordered,350);assert.equal(po('PO-26047').qty_confirmed,350);assert.equal(po('PO-26047').promise_date,'2026-07-08');assert.equal(q.get('SELECT status FROM alerts WHERE id=?',initial.alerts[0].id).status,'done');
});
test('approved price and later arrival confirmation are independent native messages',async()=>{
 const r=await process(1);Engine.execAlert(r.alerts[0].id);const next=await Engine.intake(followups[1].text);assert.equal(next.autoCount,1);assert.equal(po('PO-26045').purch_price,26.4);assert.equal(po('PO-26045').qty_confirmed,400);assert.equal(po('PO-26045').promise_date,'2026-06-30');
});
test('exact input replay is idempotent across persistence and approvals',async()=>{
 const r=await process(1);Engine.execAlert(r.alerts[0].id);persist();await initDb();const before=Engine.state();const duplicate=await process(1);assert(duplicate.duplicate);assert.equal(duplicate.document_id,r.document_id);assert.equal(Engine.state().documents.length,before.documents.length);assert.equal(Engine.state().alerts.open.length,before.alerts.open.length);
});
test('stale approval is rejected without a partial write or completed alert',async()=>{
 const r=await process(1);q.run("UPDATE po_lines SET qty_ordered=450 WHERE po_id='PO-26045'");const before=snapshot();assert.throws(()=>Engine.execAlert(r.alerts[0].id),/审批依据已变化/);assert.equal(snapshot(),before);assert.equal(q.get('SELECT status FROM alerts WHERE id=?',r.alerts[0].id).status,'open');
});
test('invalid calendar dates, reversed ETD/ETA, mismatched totals and currency stay for review',async()=>{
 const bad=[
 'PO-26047\nSX-FR20 qty 350 ETA 2026-02-30',
 'PO-26047\nSX-FR20 qty 350 ETD 2026-07-10 ETA 2026-07-09',
 'PO-26047\nSX-FR20 qty 200 ETD 2026-06-19 ETA 2026-06-24\nSX-FR20 qty 100 ETD 2026-07-03 ETA 2026-07-08',
 'PO-26045\nHX-IR41 qty 400 unit price GBP 26.40 ETA 2026-06-30'];
 const before=snapshot();for(const text of bad){const r=await Engine.intake(text);assert.equal(r.autoCount,0);assert(r.alerts.every(a=>a.action_type==='acknowledge'));assert.equal(snapshot(),before);}
});
test('cancellation, multiple PO references and ambiguous dates cannot confirm orders',async()=>{
 for(const text of ['CANCEL PO-26045. Previously all confirmed.','PO-26045 and PO-26047 all lines confirmed.','PO-26045\nHX-IR41 qty 400 ETA 03/04/26']){const before=snapshot();const r=await Engine.intake(text);assert.equal(r.autoCount,0);assert.equal(snapshot(),before);}
});
test('manager walkthrough records all native inputs, approvals and final state',async()=>{
 const stages=[];const capture=(step,result)=>stages.push({step,result,state:Engine.state()});
 capture('initial',null);
 for(const m of messages)capture(m.id,await Engine.intake(m.text));
 const price=Engine.state().alerts.open.find(a=>a.action_type==='approve_supplier_price');capture('approve_price',Engine.execAlert(price.id));
 const delay=Engine.state().alerts.open.find(a=>a.action_type==='approve_supplier_arrival');capture('approve_delay',Engine.execAlert(delay.id));
 for(const m of followups)capture(m.id,await Engine.intake(m.text));
 const schedule=Engine.state().alerts.open.find(a=>a.action_type==='approve_delivery_schedule');capture('approve_schedule',Engine.execAlert(schedule.id));
 const remaining=Engine.state().alerts.open;assert.equal(remaining.length,1);assert.equal(JSON.parse(remaining[0].action_payload).followup_kind,'customer_impact');
 Engine.execAlert(remaining[0].id);Engine.recordFollowup(remaining[0].id,{note:'演示记录：评估部分先发及加急费用，待供应商和客户确认。',nextDate:'2026-06-18'});capture('customer_followup',null);
 assert.equal(Engine.state().documents.length,5);assert.equal(Engine.state().deliverySchedules.length,2);assert.equal(po('PO-26045').purch_price,26.4);assert.equal(po('PO-26043').promise_date,'2026-08-10');
 fs.writeFileSync(new URL('../evidence/native-walkthrough.json',import.meta.url),JSON.stringify({inputs:'3 synthetic supplier messages + 2 explicitly synthetic ETA follow-ups',entry:'Engine.intake only; no direct processConfirmation calls',stages},null,2));
 fs.writeFileSync(new URL('../evidence/final.sqlite',import.meta.url),getDb().export());
});

test('earlier arrival approval cannot bypass a later pending price proposal',async()=>{
 const date=await Engine.intake('PO-26045\nHX-IR41 qty 400 ETA 2026-07-15');
 const price=await process(1);const before=snapshot();
 assert.throws(()=>Engine.execAlert(date.alerts[0].id),/待审价格/);assert.equal(snapshot(),before);
 assert.equal(q.get('SELECT status FROM alerts WHERE id=?',date.alerts[0].id).status,'open');
 Engine.execAlert(price.alerts[0].id);assert.equal(po('PO-26045').purch_price,26.4);
 assert.throws(()=>Engine.execAlert(date.alerts[0].id),/审批依据已变化/);
});
test('earlier schedule approval cannot bypass a later pending price proposal',async()=>{
 const schedule=await Engine.intake(followups[0].text);
 await Engine.intake('PO-26047\nSX-FR20 qty 350 revised unit price GBP 31.00');
 const before=snapshot();assert.throws(()=>Engine.execAlert(schedule.alerts[0].id),/待审价格/);
 assert.equal(snapshot(),before);assert.equal(Engine.state().deliverySchedules.length,0);
});
test('currency symbols are parsed; unreadable or mismatched price formats never confirm silently',async()=>{
 const common=await Engine.intake('PO-26045\nHX-IR41 qty 400 revised unit price USD $26.40 ETA 2026-06-30');
 assert.equal(common.alerts[0].action_type,'approve_supplier_price');assert.equal(JSON.parse(common.alerts[0].action_payload).new_price,26.4);
 for(const text of ['PO-26045\nHX-IR41 qty 400 revised unit price $26.40 ETA 2026-06-30','PO-26045\nHX-IR41 qty 400 new unit price USD twenty-six ETA 2026-06-30','PO-26045\nHX-IR41 qty 400 new unit price USD £26.40 ETA 2026-06-30']){
  const before=snapshot();const r=await Engine.intake(text);assert.equal(r.autoCount,0);assert(r.extraction.issues.length>0);assert.equal(snapshot(),before);
 }
});
test('negated blanket confirmations cannot match the affirmative substring',async()=>{
 for(const text of ['PO-26045 not all lines confirmed as scheduled.','PO-26045 cannot confirm all lines.','PO-26045 never confirmed as scheduled.']){
  const before=snapshot();const r=await Engine.intake(text);assert.equal(r.autoCount,0);assert(r.extraction.issues.length);assert.equal(snapshot(),before);
 }
});

