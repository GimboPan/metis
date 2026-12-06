// Acceptance rounds 3–4 (2026-12): an order line changes without a human only when every line of
// the newest message is in the closed format; wording that changes what a value means (question,
// negation, withdrawal, condition, range, provisional or old value) gets a follow-up with no value.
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
const H='Subject: Fixture note\n',REF='PO-26045 HX-IR41 qty 400';
const actions=r=>r.alerts.map(a=>a.action_type);

test('canonical shapes still write without a human',async()=>{
 for(const text of [REF+' confirmed. ETA 2026-06-21.',REF+' confirmed. ETA 2026-06-21.\nThank you for your purchase order.',
   'Hello,\n\nConfirming PO-26045:\n\nHX-IR41 | qty 400 | ETA 2026-06-21\n\nBest regards,\nFixture Supplier',
   REF+' confirmed for delivery on 2026-06-30.','PO-26045\nHX-IR41 qty 400 unit price USD 24.00 ETD 2026-06-14 ETA Ember Quay 2026-06-21']){
  const {r,changed}=await intake(H+text);Engine.resetDemo();
  assert.equal(r.autoCount,1,text);assert.equal(changed,true,text);
 }
});
test('words that change what a date means: nothing written, no value proposed',async()=>{
 for(const text of ['PO-26045\nCurrent arrival is unknown.\n> HX-IR41 qty 400 ETA 2026-06-21.',
   'PO-26045\nHX-IR41 qty 400 not ready to ship. Previous ETA 2026-06-21 withdrawn.',
   REF+' confirmed. ETA 2026-06-21.\nOld ETA was later.',
   // acceptance round 3 counter-examples
   REF+' confirmed. ETA after 2026-06-21.',REF+' confirmed. ETA not before 2026-06-21.',
   'Illustration only. Please disregard the figures below.\n'+REF+' confirmed. ETA 2026-06-21.',
   'PO-26045\nAre all lines confirmed as scheduled?','PO-26045\nAre all lines confirmed as scheduled',
   REF+' confirmed. ETA 2026-06-21.\nDate: The date above is withdrawn.',
   'PO-26045\nHX-IR41 qty 400 Previous ETA 2026-09-24 withdrawn.',
   'PO-26045\nHX-IR41 qty 400 at unit price USD 30.00. This price is withdrawn. ETA 2026-06-21.',
   'PO-26045\nHX-IR41 qty 400 confirmed. ETA 2026-06-21.\n---ATTACHMENT: correction-note.txt---\nThe schedule in the email is withdrawn. Current ETA TBC.',
   'PO-26045\nHX-IR41 qty 400 confirmed ETA 2026-06-21.\nPlease treat these figures as provisional.',
   REF+' confirmed. ETA 2026-06-21.\nCorrection follows.\n> HX-IR41 qty 400 ETA 2026-06-27.',
   REF+' will be ready on 2026-06-20 only upon receipt of your deposit, ETA 2026-06-30.']){
  const {r,x,changed}=await intake(H+text);
  assert.equal(r.autoCount,0,text);assert.equal(changed,false,text);
  assert.deepEqual([...new Set(actions(r))],['acknowledge'],text);
  assert(x.vetoed||x.issues.length,text);
  for(const a of r.alerts){const p=JSON.parse(a.action_payload);assert.equal(p.arrival_date,undefined,text);assert.equal(p.new_price,undefined,text);}
 }
});
test('a ready notice with an ETA is an approval: the ready date is never the ship date',async()=>{
 for(const text of [REF+' is ready to be loaded and shipped on 2026-06-20, ETA 2026-06-30.',REF+' is ready to ship on 2026-06-20, ETA 2026-06-30.']){
  const {r,x,changed}=await intake(H+text);
  assert.equal(changed,false,text);assert.deepEqual(actions(r),['approve_supplier_arrival'],text);
  const p=JSON.parse(r.alerts[0].action_payload);assert.equal(p.arrival_date,'2026-06-30');assert.equal(p.ship_date,null);assert(!x.lines.some(l=>l.ship_date),text);
 }
});
test('closed format, round 4: quoted history, neutral subjects and table cells still write; courtesy lines do not veto',async()=>{
 for(const text of [REF+' confirmed. ETA 2026-06-21.\n'+'> Superseded packing notes from fixture archive.\n'.repeat(410),
   'PO-26045\nHX-IR41 | qty | 400 | ETA 2026-06-21',
   'Hello,\n\n'+REF+' confirmed. ETA 2026-06-21.\n\nIf you have any questions, please do not hesitate to contact us.\n\nBest regards,\nFixture Supplier']){
  const {r,changed}=await intake(H+text);Engine.resetDemo();
  assert.equal(r.autoCount,1,text.slice(0,80));assert.equal(changed,true);
 }
 const {r}=await intake('Subject: ETA confirmation for PO-26045\n'+REF+' confirmed. ETA 2026-06-21.');assert.equal(r.autoCount,1);
 Engine.resetDemo();
 const other=await intake(H+REF+' confirmed. ETA 2026-06-21.\nWe appreciate your business this season.');
 assert.equal(other.r.autoCount,0);assert.deepEqual(actions(other.r),['approve_supplier_arrival']);
});
test('a delivery tied to an order we cannot read, or ruled out, is never given to the readable one',async()=>{
 const {x}=await intake(H+'Delivery# 83142 for PO#QZ-91, not for PO#26045.\nDelivery# 83141 for PO#26047.');
 assert.deepEqual(x.deliveries['PO-26045'],[]);assert(!Object.values(x.deliveries).flat().includes('83142'));
});
test('buyer dates are kept as buyer dates; a date is never a delivery number',async()=>{
 const rdd=await intake(H+REF+" confirmed. Buyer's requested ETA (RDD) = 2026-06-21.");
 assert.equal(rdd.x.requested_dates[0].iso,'2026-06-21');assert.equal(rdd.x.lines[0].arrival_date,null);
 const your=await intake(H+REF+' confirmed. Your RDD = 2026-10-19.');
 assert.equal(your.x.requested_dates[0].iso,'2026-10-19');
 const del=await intake(H+REF+' confirmed for delivery 2026-06-30.');
 assert.deepEqual(del.x.deliveries,{'PO-26045':[]});
});
test('a format difference alone becomes a one-click approval with the value shown',async()=>{
 const {r,changed}=await intake(H+'PO-26045: HX-IR41 x 400, arriving 2026-06-21');
 assert.equal(r.autoCount,0);assert.equal(changed,false);
 assert.deepEqual(actions(r),['approve_supplier_arrival']);assert.match(r.alerts[0].detail,/2026-06-21/);
});
test('order lists and suffixes are not read as the first order',async()=>{
 for(const [text,re] of [['For PO-26045 and 26047.\nHX-IR41 qty 400 ETA 2026-06-21.',/more than one order/],
   ['For PO-26045/A only.\nHX-IR41 qty 400 ETA 2026-06-21.',/suffix/]]){
  const {r,x,changed}=await intake(H+text);
  assert(x.issues.some(i=>re.test(i)),text);assert.equal(r.autoCount,0);assert.equal(changed,false);
 }
});
test('"either" joins orders only when it names them',async()=>{
 const {x}=await intake(H+'Delivery# 83140 for PO#26045 is ready for collection at either gate.\nDelivery# 83141 for PO#26047 is ready for collection.');
 assert.deepEqual(x.deliveries,{'PO-26045':['83140'],'PO-26047':['83141']});assert.deepEqual(x.unassigned_deliveries,[]);
});
