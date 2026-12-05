// Run from project root: node --test test/integration/*.test.mjs
import assert from 'node:assert/strict';
import {before,beforeEach,test} from 'node:test';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),init=require('../../app/vendor/sql-wasm.js');
globalThis.initSqlJs=()=>init({wasmBinary:fs.readFileSync(new URL('../../app/vendor/sql-wasm.wasm',import.meta.url))});
const saved=new Map();globalThis.localStorage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
const {Engine}=await import('../../app/engine.js');
const {q,initDb,persist}=await import('../../app/lib/db.js');
const {filterTrackingLines}=await import('../../app/lib/tracking.js');
const {initialMessages,followupMessages}=await import('../../app/lib/demo-cases.js');
before(async()=>Engine.init());beforeEach(()=>Engine.resetDemo());
const line=id=>Engine.tracking().lines.find(l=>l.po_id===id);
test('dashboard covers every PO line, preserves absent request/actual dates, and uses no planned date as confirmation',()=>{
 const b=Engine.tracking();assert.equal(b.summary.orders,7);assert.equal(b.summary.lines,8);assert.equal(b.lines.filter(l=>l.po_id==='PO-26048').length,2);
 assert(b.lines.every(l=>l.request_date===null&&l.delivered_date===null&&l.arrival_status==='unknown'));
 const unconfirmed=line('PO-26045');assert.equal(unconfirmed.confirmation,'awaiting');assert.equal(unconfirmed.confirmed_eta,null);assert.equal(unconfirmed.confirmation_recorded_on,null);assert.equal(unconfirmed.original_promise,'2026-06-30');assert.equal(unconfirmed.next_date,null);
});
test('pending price and approved price remain separate from supplier delivery confirmation',async()=>{
 const r=await Engine.intake(initialMessages[1].text);assert.equal(line('PO-26045').open_alerts[0].action_type,'approve_supplier_price');assert.equal(line('PO-26045').purch_price,24);
 Engine.execAlert(r.alerts[0].id);assert.equal(line('PO-26045').purch_price,26.4);assert.equal(line('PO-26045').confirmation,'awaiting');
 await Engine.intake(followupMessages[1].text);const l=line('PO-26045');assert.equal(l.confirmed_eta,'2026-06-30');assert.equal(l.confirmation,'confirmed');assert.equal(l.confirmation_recorded_on,'2026-06-17');assert.equal(l.open_alerts.length,0);assert.equal(l.documents.length,2);
});
test('split line preserves quantity and separate ETD/ETA legs; request date stays independent',async()=>{
 const r=await Engine.intake(followupMessages[0].text);Engine.execAlert(r.alerts[0].id);
 q.run("UPDATE po_lines SET request_date='2026-06-26' WHERE po_id='PO-26047'");const l=line('PO-26047');assert.equal(l.qty_ordered,350);assert.equal(l.legs.reduce((n,x)=>n+x.qty,0),350);assert.equal(l.legs[0].ship_date,'2026-06-19');assert.equal(l.legs[0].arrival_date,'2026-06-24');assert.equal(l.confirmed_eta,'2026-07-08');assert.equal(l.request_date,'2026-06-26');assert(l.missed_request);assert.equal(l.received_qty,0);
});
test('actual arrival does not invent warehouse receipt; received lines remain on board and receipt dates come from records',()=>{
 const l=line('PO-26045');q.run("UPDATE po_lines SET qty_delivered=400,delivered_date='2026-06-17' WHERE id=?",l.id);
 assert.equal(line(l.po_id).arrival_status,'delivered');assert.equal(line(l.po_id).receipt_status,'no_receipt');assert.equal(line(l.po_id).last_receipt_date,null);
 q.run("INSERT INTO product_receipts(id,po_id,sku,receipt_date,received_qty,good_qty,po_line_id) VALUES(101,?,?, '2026-06-18',200,180,?)",l.po_id,l.sku,l.id);
 assert.equal(line(l.po_id).receipt_status,'partial_receipt');assert.equal(line(l.po_id).remaining_qty,200);
 q.run("INSERT INTO product_receipts(id,po_id,sku,receipt_date,received_qty,good_qty,po_line_id) VALUES(102,?,?, '2026-06-19',200,200,?)",l.po_id,l.sku,l.id);
 q.run("UPDATE po_lines SET status='received',qty_received=400 WHERE id=?",l.id);const done=line(l.po_id);assert.equal(done.received_qty,400);assert.equal(done.last_receipt_date,'2026-06-19');assert.equal(done.receipt_status,'received');assert.equal(Engine.tracking().summary.lines,8);assert.equal(Engine.tracking().summary.received,1);
});
test('duplicate SKU on same PO never receives the same ambiguous receipt twice',()=>{
 const l=line('PO-26045');q.run("INSERT INTO po_lines(po_id,line_no,sku,qty_ordered) VALUES(?,2,?,100)",l.po_id,l.sku);
 q.run("INSERT INTO product_receipts(id,po_id,sku,receipt_date,received_qty) VALUES(103,?,?, '2026-06-17',100)",l.po_id,l.sku);
 const matches=Engine.tracking().lines.filter(x=>x.po_id===l.po_id);assert(matches.every(x=>x.received_qty===0&&x.unmatched_receipt_count===1));
});
test('search, supplier, human attention and fulfilled filters compose without mutating data',async()=>{
 const r=await Engine.intake(initialMessages[2].text);Engine.execAlert(r.alerts[0].id);const b=Engine.tracking();const l=line('PO-26043');
 assert.equal(filterTrackingLines(b.lines,{query:'BW-TD100',supplier:l.supplier_id,status:'attention'}).length,1);
 assert.equal(filterTrackingLines(b.lines,{query:'PO-26048'}).length,2);
 assert.equal(filterTrackingLines(b.lines,{query:'does-not-exist'}).length,0);
 assert.equal(filterTrackingLines(b.lines,{status:'changed'}).length,1);
 assert.equal(filterTrackingLines(b.lines,{status:'received'}).length,0);
 assert.equal(Engine.tracking().lines.length,8);
});
test('older saved database adds nullable tracking fields without losing approved orders',async()=>{
 const r=await Engine.intake(initialMessages[1].text);Engine.execAlert(r.alerts[0].id);
 for(const c of ['request_date','delivered_date','qty_delivered'])q.run(`ALTER TABLE po_lines DROP COLUMN ${c}`);
 q.run('ALTER TABLE product_receipts DROP COLUMN po_line_id');persist();await initDb();
 assert.equal(line('PO-26045').purch_price,26.4);assert.equal(line('PO-26045').request_date,null);assert.equal(Engine.tracking().summary.lines,8);assert.equal(Engine.state().documents.length,1);
});

