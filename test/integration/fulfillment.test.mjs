// Run from project root: node --test test/integration/*.test.mjs
import assert from 'node:assert/strict';
import {before,beforeEach,test} from 'node:test';
import fs from 'node:fs';
import {createRequire} from 'node:module';
fs.mkdirSync(new URL('../evidence/',import.meta.url),{recursive:true});
const require=createRequire(import.meta.url),init=require('../../app/vendor/sql-wasm.js');
globalThis.initSqlJs=()=>init({wasmBinary:fs.readFileSync(new URL('../../app/vendor/sql-wasm.wasm',import.meta.url))});
const saved=new Map();globalThis.localStorage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
const {Engine}=await import('../../app/engine.js');const {q,setSimDate,simDate,initDb,getDb}=await import('../../app/lib/db.js');
const {initialMessages,followupMessages}=await import('../../app/lib/demo-cases.js');const {fulfillmentStages}=await import('../../app/lib/fulfillment-cases.js');
const {atpBatches}=await import('../../app/lib/erp.js');
before(async()=>Engine.init());beforeEach(()=>Engine.resetDemo());
async function confirm(){for(const m of initialMessages)await Engine.intake(m.text);for(const t of ['approve_supplier_price','approve_supplier_arrival']){const a=Engine.state().alerts.open.find(a=>a.action_type===t);Engine.execAlert(a.id);}const r=await Engine.intake(followupMessages[0].text);Engine.execAlert(r.alerts[0].id);await Engine.intake(followupMessages[1].text);}
const line=(po,sku)=>Engine.tracking().lines.find(l=>l.po_id===po&&(!sku||l.sku===sku));
const dump=()=>JSON.stringify([q.all('SELECT * FROM po_lines'),q.all('SELECT * FROM fulfillment_events'),q.all('SELECT * FROM product_receipts'),q.all('SELECT * FROM inventory_batches'),q.all('SELECT * FROM quality_orders')]);
test('fulfillment cannot start before supplier confirmation and does not modify initial state',()=>{const b=dump();assert.throws(()=>Engine.runFulfillmentStep(1),/先完成/);assert.equal(dump(),b);assert.equal(simDate(),'2026-06-17');assert.equal(Engine.fulfillmentDemo().history.length,0);});
test('full 17-step fulfillment through Engine yields partial arrival, partial receipt, independent multi-item status and all eight lines complete',async()=>{
 await confirm();const customerDate=q.get("SELECT requested_date FROM so_lines WHERE so_id='SO-10228'").requested_date;const stages=[];
 for(let i=1;i<=17;i++){
  Engine.runFulfillmentStep(i);const b=Engine.tracking();stages.push({step:i,title:fulfillmentStages[i-1].title,state:b});
  const np=line('PO-26047');
  if(i===1){assert.equal(np.qty_shipped,200);assert.equal(np.fulfillment_status,'in_transit');assert.equal(np.delivered_qty,null);assert.equal(np.received_qty,0);}
  if(i===2){assert.equal(np.fulfillment_status,'partial_arrival');assert.equal(np.pending_receipt_qty,200);assert.equal(np.received_qty,0);}
  if(i===3){assert.equal(np.receipt_status,'partial_receipt');assert.equal(np.remaining_qty,150);assert.equal(np.qa_pending_qty,200);}
  if(i===7){const bx=line('PO-26048','HX-CA16'),dr=line('PO-26048','HX-GK08');assert.equal(bx.received_qty,300);assert.equal(bx.delivered_qty,500);assert.equal(bx.pending_receipt_qty,200);assert.equal(dr.receipt_status,'received');assert.equal(q.get("SELECT status FROM purchase_orders WHERE id='PO-26048'").status,'open');}
  if(i===8){assert.equal(np.qty_shipped,350);assert.equal(np.in_transit_qty,150);assert.equal(np.received_qty,200);}
  if(i===10){assert.equal(np.delivered_qty,350);assert.equal(np.pending_receipt_qty,150);assert.equal(np.received_qty,200);assert.equal(np.late,false);}
  if(i===11){assert.equal(np.received_qty,350);assert.equal(np.last_receipt_date,'2026-07-09');assert.equal(np.legs.length,2);}
 }
 const b=Engine.tracking();assert.equal(b.summary.received,8);assert.equal(b.summary.lines,8);assert.equal(q.all("SELECT * FROM purchase_orders WHERE status='received'").length,7);assert(b.lines.every(l=>l.qty_shipped===l.qty_ordered&&l.delivered_qty===l.qty_ordered&&l.received_qty===l.qty_ordered&&l.remaining_qty===0&&l.qa_pending_qty===l.qty_ordered));
 assert.equal(line('PO-26045').purch_price,26.4);assert.equal(q.get("SELECT requested_date FROM so_lines WHERE so_id='SO-10228'").requested_date,customerDate);assert.equal(b.summary.attention,1);assert.equal(atpBatches('BW-TD100').reduce((n,r)=>n+r.ATP,0),0);
 assert.equal(Engine.fulfillmentDemo().history.length,18);assert.equal(Engine.trackingAtStep(3).lines.find(l=>l.po_id==='PO-26047').received_qty,200);assert.equal(line('PO-26047').received_qty,350);
 await initDb();assert.equal(Engine.fulfillmentDemo().done,17);assert.equal(Engine.tracking().summary.received,8);
 fs.writeFileSync(new URL('../evidence/fulfillment-walkthrough.json',import.meta.url),JSON.stringify({synthetic:true,entry:'Engine.runFulfillmentStep -> applyFulfillmentEvents',stages},null,2));fs.writeFileSync(new URL('../evidence/fulfillment-final.sqlite',import.meta.url),getDb().export());
});
test('event IDs and source-document keys are idempotent; conflicting duplicate evidence fails',async()=>{await confirm();Engine.runFulfillmentStep(1);const e=fulfillmentStages[0].events[0],b=dump();assert(Engine.recordFulfillment([e])[0].duplicate);assert(Engine.recordFulfillment([{...e,id:'DIFFERENT-EVENT'}])[0].duplicate);assert.equal(dump(),b);assert.throws(()=>Engine.recordFulfillment([{...e,qty:201}]),/冲突/);assert.throws(()=>Engine.recordFulfillment([{...e,id:'DIFFERENT-EVENT',qty:201}]),/冲突/);assert.equal(dump(),b);assert(Engine.runFulfillmentStep(1).duplicate);});
test('over-shipping, receipt without arrival, wrong supplier/line and future dates roll back',async()=>{
 await confirm();setSimDate('2026-06-25');const e=fulfillmentStages[0].events[0];
 for(const bad of [{...e,qty:351},{...e,supplier_id:'OTHER'},{...e,line_no:2},{...e,occurred_on:'2026-02-30'},{...e,occurred_on:'2026-06-26'},fulfillmentStages[2].events[0]]){const b=dump();assert.throws(()=>Engine.recordFulfillment([bad]));assert.equal(dump(),b);}
});
test('multi-line failure is atomic and cannot steal another shipment receipt capacity',async()=>{
 await confirm();setSimDate('2026-06-25');const dispatch=fulfillmentStages[0].events[0],arrival=fulfillmentStages[1].events[0],receipt=fulfillmentStages[2].events[0];const before=dump();assert.throws(()=>Engine.recordFulfillment([dispatch,{...arrival,qty:201}]));assert.equal(dump(),before);
 Engine.recordFulfillment([dispatch,arrival]);const after=dump();assert.throws(()=>Engine.recordFulfillment([{...receipt,shipment_id:'OTHER-SHIP'}]));assert.equal(dump(),after);assert.throws(()=>Engine.recordFulfillment([{...receipt,qty:201}]));assert.equal(dump(),after);
});
test('receipt replay cannot duplicate stock, GRN, QA or decrease open quantity twice',async()=>{
 await confirm();for(let i=1;i<=3;i++)Engine.runFulfillmentStep(i);const b=dump(),onOrder=q.get("SELECT on_order FROM skus WHERE sku='SX-FR20'").on_order;Engine.recordFulfillment(fulfillmentStages[2].events);assert.equal(dump(),b);assert.equal(q.get("SELECT on_order FROM skus WHERE sku='SX-FR20'").on_order,onOrder);assert.equal(q.get("SELECT good_qty FROM product_receipts WHERE sku='SX-FR20'").good_qty,0);assert.equal(atpBatches('SX-FR20').reduce((n,r)=>n+r.ATP,0),60);
});
test('out-of-order steps and failed demo stages retain the previous clock/history',async()=>{await confirm();assert.throws(()=>Engine.runFulfillmentStep(2),/按顺序/);const day=simDate();q.run("UPDATE po_lines SET qty_ordered=100,qty_confirmed=100 WHERE po_id='PO-26047'");assert.throws(()=>Engine.runFulfillmentStep(1),/超过/);assert.equal(simDate(),day);assert.equal(Engine.fulfillmentDemo().history.length,0);});

