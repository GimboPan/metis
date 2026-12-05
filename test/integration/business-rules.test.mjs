// Fix 2 (Codex acceptance, 2026-12): business judgement at the dashboard's real
// entry point, Engine.intake(text) — the same call the Aotea view and /api/intake make.
// Run from project root: node --test test/integration/*.test.mjs
import assert from 'node:assert/strict';
import {before,beforeEach,test} from 'node:test';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const init=require('../../app/vendor/sql-wasm.js');
globalThis.initSqlJs=()=>init({wasmBinary:fs.readFileSync(new URL('../../app/vendor/sql-wasm.wasm',import.meta.url))});
const saved=new Map();globalThis.localStorage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
const {Engine}=await import('../../app/engine.js');
const {q}=await import('../../app/lib/db.js');
before(async()=>Engine.init());beforeEach(()=>Engine.resetDemo());
const lines=()=>JSON.stringify(q.all('SELECT id,status,promise_date,qty_confirmed,purch_price FROM po_lines ORDER BY id'));
async function intake(text){const before=lines();const r=await Engine.intake(text);return {r,x:r.extraction,changed:before!==lines()};}

test('two POs, three deliveries, "PO  " and "PO#": both POs kept with their own deliveries, nothing written',async()=>{
 const {r,x,changed}=await intake('Subject: Delivery update\nDelivery# 20511 for PO  26045 is ready for collection: HX-IR41 qty 400.\nDelivery# 20512 and 20513 for PO#26047: SX-FR20 qty 200 shipped, ETD 2026-06-19.');
 assert.deepEqual(x.po_refs,['PO-26045','PO-26047']);
 assert.deepEqual(x.deliveries,{'PO-26045':['20511'],'PO-26047':['20512','20513']});
 assert.match(x.issues[0],/2 POs in one message \(PO-26045: delivery 20511; PO-26047: delivery 20512, 20513\)/);
 assert.equal(r.autoCount,0);assert.equal(r.alerts[0].action_type,'acknowledge');assert.equal(changed,false);
});
test('"PO:" and "Po_" are POs too; one sentence with bracketed deliveries is paired by position',async()=>{
 const {x,changed}=await intake('Subject: Orders\nGoods for PO:26045 (Delivery# 20511) and Po_26047 (Delivery# 20512, 20513) are ready for collection.');
 assert.deepEqual(x.po_refs,['PO-26045','PO-26047']);
 assert.deepEqual(x.deliveries,{'PO-26045':['20511'],'PO-26047':['20512','20513']});
 assert.equal(changed,false);
});
test('deliveries that cannot be tied to one PO each are flagged for a human',async()=>{
 const {x}=await intake('Subject: Orders\nDeliveries 20511 and 20512 for PO 26045 and PO 26047 are ready for collection.');
 assert(x.issues.some(i=>/cannot be tied to one PO each/.test(i)));
});
test('a single "Po_26045" is PO-26045 (it used to match nothing)',async()=>{
 const {x}=await intake('Subject: Order\nPo_26045 HX-IR41 qty 400 ETA Auckland 2026-06-30.');
 assert.equal(x.po_number,'PO-26045');assert.deepEqual(x.issues,[]);
});
test('ready for collection is kept apart from shipped: a ready date is never an ETD or an ETA',async()=>{
 const {r,x,changed}=await intake('Subject: PO-26047\nSX-FR20 qty 200 ready for collection 2026-06-19.\nSX-FR20 qty 150 shipped 2026-07-03, ETA Auckland 2026-07-08.');
 assert.deepEqual(x.lines.map(l=>[l.qty,l.ready_date,l.ship_date,l.arrival_date]),[[200,'2026-06-19',null,null],[150,null,'2026-07-03','2026-07-08']]);
 assert.match(r.alerts[0].detail,/200 件：备妥待提 2026-06-19（尚未发运），ETA 未提供/);
 assert.equal(changed,false);
 const ready=await intake('Subject: PO-26045\nHX-IR41 qty 400 ready for dispatch 2026-06-25.');
 assert.equal(ready.x.message_type,'ready_notice');assert.equal(ready.x.lines[0].ship_date,null);assert.equal(ready.changed,false);
});
test('commercial invoice and packing slip never change a delivery date (not even "payment due")',async()=>{
 const {x,changed,r}=await intake('Subject: PO-26045 documents\nPlease find the commercial invoice and packing slip for PO-26045.\nCommercial Invoice 88120: HX-IR41 qty 400 unit price USD 24.00. Invoice date 2026-06-20, payment due 2026-07-20.\nPacking slip: HX-IR41 qty 400, delivery 20511.');
 assert.equal(x.message_type,'documents');assert.deepEqual(x.lines,[]);
 assert.deepEqual(x.documents.map(d=>d.kind),['commercial_invoice','packing_slip']);
 assert.match(x.issues.join(' '),/documents never change a delivery date/);
 assert.equal(r.autoCount,0);assert.equal(changed,false);
 const att=await intake('Subject: PO-26045\nHX-IR41 qty 400 ETA Auckland 2026-06-30.\n---ATTACHMENT: CI-88121.pdf---\nCOMMERCIAL INVOICE\nHX-IR41 qty 400 USD 24.00 payment due 2026-08-30\n');
 assert.deepEqual(att.x.lines.map(l=>l.arrival_date),['2026-06-30']);   // the mail's date, not the invoice's
 assert.equal(att.x.documents[0].name,'CI-88121.pdf');
});
test('"apologies for the delay in replying" + a standard 4-week lead time is not a reschedule',async()=>{
 const {r,x,changed}=await intake('Subject: RE: PO-26045\nApologies for the delay in replying. PO-26045 confirmed: HX-IR41 qty 400, standard lead time 4 weeks.');
 assert.equal(x.message_type,'confirmation');assert.equal(x.lead_time_only,true);
 assert.equal(r.alerts[0].action_type,'acknowledge');assert.notEqual(r.alerts[0].action_type,'approve_supplier_arrival');
 assert.equal(changed,false);
});
test('a real delay still proposes a date change (positive case)',async()=>{
 const {r,x,changed}=await intake('Subject: PO-26043 schedule revision\nPO-26043 is delayed.\nBW-TD100 qty 2 revised ETA Auckland 2026-08-10 instead of 2026-07-15.');
 assert.equal(x.message_type,'date_change');assert.equal(r.alerts[0].action_type,'approve_supplier_arrival');assert.equal(changed,false);
});
test('RDD-19/10 is the buyer\'s requested date: not an item, not a promise, year kept unknown',async()=>{
 const {r,x}=await intake('Subject: RE: PO-26045\nPO-26045 confirmed. HX-IR41 qty 400 ETA Auckland 2026-06-30. Noted your RDD-19/10.');
 assert(!x.lines.some(l=>/RDD/.test(l.ref)));assert.deepEqual(x.issues,[]);
 assert.equal(x.requested_dates[0].date,'19/10');assert.equal(x.requested_dates[0].iso,null);
 assert.match(x.requested_dates[0].note,/year not stated/);
 assert.equal(x.lines[0].arrival_date,'2026-06-30');
 const only=await intake('Subject: RE: PO-26045\nPO-26045: HX-IR41 qty 400, RDD-19/10.');
 assert.equal(only.x.lines[0].arrival_date,null);assert.equal(only.r.autoCount,0);assert.equal(only.changed,false);
});
