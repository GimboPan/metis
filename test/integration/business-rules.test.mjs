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
 const {x}=await intake('Subject: Order\nPo_26045 HX-IR41 qty 400 ETA Ember Quay 2026-06-30.');
 assert.equal(x.po_number,'PO-26045');assert.deepEqual(x.issues,[]);
});
test('ready for collection is kept apart from shipped: a ready date is never an ETD or an ETA',async()=>{
 const {r,x,changed}=await intake('Subject: PO-26047\nSX-FR20 qty 200 ready for collection 2026-06-19.\nSX-FR20 qty 150 shipped 2026-07-03, ETA Ember Quay 2026-07-08.');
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
 const att=await intake('Subject: PO-26045\nHX-IR41 qty 400 ETA Ember Quay 2026-06-30.\n---ATTACHMENT: CI-88121.pdf---\nCOMMERCIAL INVOICE\nHX-IR41 qty 400 USD 24.00 payment due 2026-08-30\n');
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
 const {r,x,changed}=await intake('Subject: PO-26043 schedule revision\nPO-26043 is delayed.\nBW-TD100 qty 2 revised ETA Ember Quay 2026-08-10 instead of 2026-07-15.');
 assert.equal(x.message_type,'date_change');assert.equal(r.alerts[0].action_type,'approve_supplier_arrival');assert.equal(changed,false);
});
test('RDD-19/10 is the buyer\'s requested date: not an item, not a promise, year kept unknown',async()=>{
 const {r,x}=await intake('Subject: RE: PO-26045\nPO-26045 confirmed. HX-IR41 qty 400 ETA Ember Quay 2026-06-30. Noted your RDD-19/10.');
 assert(!x.lines.some(l=>/RDD/.test(l.ref)));assert.deepEqual(x.issues,[]);
 assert.equal(x.requested_dates[0].date,'19/10');assert.equal(x.requested_dates[0].iso,null);
 assert.match(x.requested_dates[0].note,/year not stated/);
 assert.equal(x.lines[0].arrival_date,'2026-06-30');
 const only=await intake('Subject: RE: PO-26045\nPO-26045: HX-IR41 qty 400, RDD-19/10.');
 assert.equal(only.x.lines[0].arrival_date,null);assert.equal(only.r.autoCount,0);assert.equal(only.changed,false);
});

// Round 2 (Codex acceptance 2026-12-06): counter-examples that wrote a wrong order line.
test('"P.O. No." is a PO too: a second PO is never dropped and its ETA never lands on the first',async()=>{
 const {r,x,changed}=await intake('Subject: Fixture note\nDelivery# 83140 for PO#26045, Delivery# 83141 and 83142 for P.O. No. 26047.\nHX-IR41 qty 400 ETA 2026-06-21.');
 assert.deepEqual(x.po_refs,['PO-26045','PO-26047']);
 assert.deepEqual(x.deliveries,{'PO-26045':['83140'],'PO-26047':['83141','83142']});
 assert.equal(r.autoCount,0);assert.equal(changed,false);
});
test('a PO marker that cannot be read sends the whole message to a human',async()=>{
 const {r,x,changed}=await intake('Subject: Fixture note\nPO-26045 HX-IR41 qty 400 ETA 2026-06-21. Balance on P.O. ref QZ-91 to follow.');
 assert(x.issues.some(i=>/A PO reference could not be read/.test(i)));
 assert.equal(r.autoCount,0);assert.equal(changed,false);
 // a marker with no number names no order (round 3) — but "balance … to follow" is off the whitelist
 const vague=await intake('Subject: Fixture note\nPO-26045 HX-IR41 qty 400 ETA 2026-06-21. Balance on P.O. ref to follow.');
 assert(!vague.x.issues.some(i=>/A PO reference could not be read/.test(i)));
 assert.equal(vague.r.autoCount,0);assert.equal(vague.changed,false);
 const intro=await intake('Subject: Fixture note\nPurchase Order PO-26045: HX-IR41 qty 400 ETA 2026-06-30.');
 assert(!intro.x.issues.some(i=>/could not be read/.test(i)));     // "Purchase Order PO-…" is one reference
});
test('"ready to be shipped on" is a ready date, never a ship date — with or without an ETA',async()=>{
 const {x,changed}=await intake('Subject: Fixture note\nPO-26045 HX-IR41 qty 400 is ready to be shipped on 2026-07-11.');
 assert.deepEqual(x.lines.map(l=>[l.ready_date,l.ship_date]),[['2026-07-11',null]]);assert.equal(changed,false);
 const eta=await intake('Subject: Fixture note\nPO-26045 HX-IR41 qty 400 is ready to be shipped on 2026-06-20, ETA 2026-06-30.');
 assert.deepEqual(eta.x.lines.map(l=>[l.ready_date,l.ship_date,l.arrival_date]),[['2026-06-20',null,'2026-06-30']]);
 assert.equal(q.get('SELECT ship_date FROM po_lines WHERE id=4').ship_date,null);
});
test('a delivery offered to "either PO A or PO B" stays unassigned',async()=>{
 const {x,changed}=await intake('Subject: Fixture note\nDelivery# 83140 is ready for collection under either PO#26045 or Po_26047. Please verify which order.');
 assert.deepEqual(x.deliveries,{'PO-26045':[],'PO-26047':[]});assert.deepEqual(x.unassigned_deliveries,['83140']);
 assert(x.issues.some(i=>/83140 is offered to more than one PO/.test(i)));assert.equal(changed,false);
});
test('"Delivery-83140" and "Delivery DN-83140" keep their batch numbers; an unreadable one is reported',async()=>{
 for(const t of ['Delivery-83140 for PO:26045 is ready.\nDelivery-83141 and 83142 for Po_26047 are ready.',
                 'Delivery DN-83140 for PO:26045 is ready.\nDelivery DN-83141 and DN-83142 for Po_26047 are ready.']){
  const {x}=await intake('Subject: Fixture note\n'+t);
  assert.deepEqual(x.deliveries,{'PO-26045':['83140'],'PO-26047':['83141','83142']});
 }
 const odd=await intake('Subject: Fixture note\nDelivery DNX/83140 for PO:26045 is ready.\nDelivery 83141 for Po_26047 is ready.');
 assert(odd.x.issues.some(i=>/delivery number could not be read/.test(i)));
});
