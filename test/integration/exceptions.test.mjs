// Run from project root: node --test test/integration/*.test.mjs
import assert from 'node:assert/strict';
import {before,beforeEach,test} from 'node:test';
import fs from 'node:fs';import {createRequire} from 'node:module';
fs.mkdirSync(new URL('../evidence/',import.meta.url),{recursive:true});
const require=createRequire(import.meta.url),init=require('../../app/vendor/sql-wasm.js');
globalThis.initSqlJs=()=>init({wasmBinary:fs.readFileSync(new URL('../../app/vendor/sql-wasm.wasm',import.meta.url))});
const saved=new Map();globalThis.localStorage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
const {Engine}=await import('../../app/engine.js');const {q,setSimDate,simDate,initDb,getDb}=await import('../../app/lib/db.js');const {countInput}=await import('../../app/lib/exception-demo.js');const {atpBatches}=await import('../../app/lib/erp.js');
before(async()=>Engine.init({world:'aotea'}));beforeEach(async()=>{await Engine.setDemoMode('exceptions');Engine.resetDemo();});
const line=sku=>Engine.tracking().lines.find(l=>l.sku===sku),pending=type=>q.get("SELECT * FROM alerts WHERE action_type=? AND status='open'",type),dump=()=>JSON.stringify(['po_lines','fulfillment_events','fulfillment_exceptions','receiving_counts','product_receipts','inventory_batches','quality_orders','alerts','audit'].map(t=>q.all('SELECT * FROM '+t)));
async function through(n){for(let i=1;i<=n;i++)await Engine.runExceptionStep(i);}
test('partial count is not shortage; final count opens approval without duplicate receipt; approval cancels only missing quantity',async()=>{
 await through(2);assert.equal(line('HX-CA16').received_qty,450);assert.equal(line('HX-CA16').exceptions.length,0);assert.equal(line('HX-CA16').remaining_qty,50);
 await Engine.runExceptionStep(3);assert.equal(line('HX-CA16').received_qty,450);assert.equal(line('HX-CA16').remaining_qty,50);assert.equal(line('HX-CA16').in_transit_qty,0);assert(pending('approve_short_close'));
 Engine.execAlert(pending('approve_short_close').id);assert.equal(line('HX-CA16').qty_ordered,500);assert.equal(line('HX-CA16').received_qty,450);assert.equal(line('HX-CA16').qty_closed_short,50);assert.equal(line('HX-CA16').remaining_qty,0);assert.equal(line('HX-CA16').receipt_status,'short_closed');assert.equal(Engine.tracking().summary.received,0);
});
test('over receipt posts only 400 before approval, holds 20, then transfers exactly once without fabricating supplier dispatch',async()=>{
 const atp=atpBatches('HX-GK08').reduce((n,b)=>n+b.ATP,0);await through(4);const a=pending('approve_over_receipt');assert(a);assert.equal(line('HX-GK08').qty_ordered,400);assert.equal(line('HX-GK08').received_qty,400);assert.equal(line('HX-GK08').held_qty,20);assert.equal(line('HX-GK08').qa_pending_qty,400);
 Engine.execAlert(a.id);const l=line('HX-GK08');assert.equal(l.qty_ordered,420);assert.equal(l.original_order_qty,400);assert.equal(l.qty_confirmed,400);assert.equal(l.qty_shipped,400);assert.equal(l.delivered_qty,420);assert.equal(l.received_qty,420);assert.equal(l.held_qty,0);assert.equal(l.qa_pending_qty,420);assert.equal(l.confirmation,'confirmed_with_overage');assert.equal(atpBatches('HX-GK08').reduce((n,b)=>n+b.ATP,0),atp);
 const before=dump();assert.throws(()=>Engine.execAlert(a.id));assert.equal(dump(),before);
});
test('rejected shortage keeps 50 open; rejected overage keeps 20 in custody and a real follow-up',async()=>{await through(4);Engine.rejectAlert(pending('approve_short_close').id,'供应商需要补足缺少的五十件。');Engine.rejectAlert(pending('approve_over_receipt').id,'没有追加采购需求，请安排退回。');assert.equal(line('HX-CA16').remaining_qty,50);assert.equal(line('HX-CA16').exceptions[0].status,'recovery_pending');assert.equal(line('HX-GK08').qty_ordered,400);assert.equal(line('HX-GK08').held_qty,20);assert.equal(line('HX-GK08').exceptions[0].status,'return_pending');assert.equal(q.all("SELECT * FROM alerts WHERE action_type='acknowledge' AND status='open'").length,2);});
test('arrival monitor deduplicates and never invents actuals; native ETA approval accepts in-transit revision while retaining customer commitment',async()=>{
 await through(6);const l=line('BW-TD100'),a=pending('approve_supplier_arrival');assert(a);assert.equal(a.priority,'critical');assert.equal(l.promise_date,'2026-07-15');assert.equal(l.delivered_qty,null);assert.equal(l.received_qty,0);const before=dump();Engine.monitorArrival([l.id]);assert.equal(dump(),before);Engine.execAlert(a.id);assert.equal(line('BW-TD100').promise_date,'2026-07-25');assert.equal(line('BW-TD100').delivered_qty,null);assert.equal(q.get("SELECT requested_date FROM so_lines WHERE so_id='SO-10228'").requested_date,'2026-07-20');assert(line('BW-TD100').open_alerts.some(a=>JSON.parse(a.action_payload).followup_kind==='customer_impact'));
});
test('conflicting counts, invalid values, stale approval are atomic',async()=>{
 await through(3);const valid=countInput('HX-CA16',450,true,'COUNT-BX-FINAL'),before=dump();assert(Engine.recordReceivingCount(valid).duplicate);assert(Engine.recordReceivingCount({...valid,id:'OTHER'}).duplicate);
 for(const bad of [{...valid,observed_qty:451},{...valid,observed_qty:-1},{...valid,supplier_id:'OTHER'},{...valid,occurred_on:'2026-02-30'},{...valid,occurred_on:'2027-01-01'}])assert.throws(()=>Engine.recordReceivingCount(bad));assert.equal(dump(),before);
 const a=pending('approve_short_close');q.run('UPDATE po_lines SET purch_price=purch_price+1 WHERE id=?',line('HX-CA16').id);const changed=dump();assert.throws(()=>Engine.execAlert(a.id),/依据已变化/);assert.equal(dump(),changed);assert.equal(pending('approve_short_close').id,a.id);
});
test('seven event stages, three explicit approvals, snapshots and reload preserve separate normal demo',async()=>{
 await Engine.setDemoMode('normal');Engine.resetDemo();q.run("UPDATE po_lines SET purch_price=27 WHERE po_id='PO-26045'");await Engine.setDemoMode('exceptions');Engine.resetDemo();await through(6);await assert.rejects(()=>Engine.runExceptionStep(7),/待审/);
 for(const t of ['approve_short_close','approve_over_receipt','approve_supplier_arrival'])Engine.execAlert(pending(t).id);
 await Engine.runExceptionStep(7);assert.equal(Engine.exceptionDemo().done,7);assert.equal(Engine.exceptionDemo().history.length,11);assert.equal(line('BW-TD100').received_qty,2);assert.equal(line('BW-TD100').exceptions[0].status,'arrived');assert.equal(line('BW-TD100').open_alerts.length,1);assert.equal(line('BW-TD100').qa_pending_qty,2);assert.equal(line('HX-CA16').received_qty,450);assert.equal(line('HX-GK08').received_qty,420);assert.equal(q.get("SELECT status FROM purchase_orders WHERE id='PO-26048'").status,'closed_short');
 const history=Engine.exceptionDemo().history.map(h=>({...h,state:Engine.exceptionSnapshot(h.id)}));assert.equal(history[4].state.lines.find(l=>l.sku==='HX-GK08').held_qty,20);await initDb();assert.equal(Engine.exceptionDemo().done,7);assert.equal(line('HX-GK08').received_qty,420);
 fs.writeFileSync(new URL('../evidence/exceptions-walkthrough.json',import.meta.url),JSON.stringify({synthetic:true,entry:'Metis Engine: receiving count / arrival monitor / native supplier intake / explicit approval',history},null,2));fs.writeFileSync(new URL('../evidence/exceptions-final.sqlite',import.meta.url),getDb().export());
 await Engine.setDemoMode('normal');assert.equal(line('HX-IR41').purch_price,27);assert.equal(Engine.exceptionDemo().done,0);await Engine.setDemoMode('exceptions');assert.equal(line('HX-GK08').received_qty,420);
});

test('short-closed line rejects late receipt evidence; rejected ETA retains customer impact; tab preference cannot redirect persistence',async()=>{
 await through(6);Engine.execAlert(pending('approve_short_close').id);const l=line('HX-CA16'),before=dump();
 assert.throws(()=>Engine.recordFulfillment([{id:'LATE-BX',source_ref:'LATE-BX',kind:'arrival',po_id:l.po_id,line_no:l.line_no,sku:l.sku,supplier_id:l.supplier_id,shipment_id:'EX-SHIP-HX-CA16',qty:50,occurred_on:simDate()}]),/少收结案/);assert.equal(dump(),before);
 Engine.rejectAlert(pending('approve_supplier_arrival').id,'请供应商提出能够满足客户需求的方案。');assert.equal(line('BW-TD100').promise_date,'2026-07-15');assert(line('BW-TD100').open_alerts.some(a=>JSON.parse(a.action_payload).followup_kind==='customer_impact'));
 localStorage.setItem('metis:aotea:mode','normal');assert.equal(Engine.demoMode(),'exceptions');Engine.recordReceivingCount(countInput('HX-CA16',450,true,'COUNT-BX-FINAL'));await initDb();assert.equal(line('HX-CA16').qty_closed_short,50);
});

