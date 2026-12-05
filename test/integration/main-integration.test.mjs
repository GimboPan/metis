// Run from project root: node --test test/integration/*.test.mjs
import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),init=require('../../app/vendor/sql-wasm.js');
globalThis.initSqlJs=()=>init({wasmBinary:fs.readFileSync(new URL('../../app/vendor/sql-wasm.wasm',import.meta.url))});
const saved=new Map();globalThis.localStorage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
const {Engine}=await import('../../app/engine.js');
const {q,persist,getSetting,setSetting,initDb}=await import('../../app/lib/db.js');
await Engine.init();
// Model an existing original-schema world: remove additive columns/tables, keep its business rows.
q.run("UPDATE po_lines SET qty_ordered=qty_ordered+1 WHERE id=1");
setSetting('migration_sentinel','original-user-progress');persist();
const original=q.all('SELECT id,sku,qty_ordered,promise_date FROM po_lines ORDER BY id');
for(const [table,columns] of Object.entries({po_lines:['qty_closed_short','qty_approved_over','original_order_qty','ship_date','request_date','delivered_date','qty_delivered'],alerts:['followup_note','followup_due','resolution_kind'],product_receipts:['po_line_id'],delivery_schedules:['po_line_id','source_document']}))for(const c of columns)q.run(`ALTER TABLE ${table} DROP COLUMN ${c}`);
for(const t of ['fulfillment_events','fulfillment_exceptions','receiving_counts','fulfillment_demo_steps','exception_demo_history','intake_documents'])q.run('DROP TABLE '+t);
persist();
test('original storage slot migrates without losing rows or custom progress',async()=>{await initDb();assert.equal(Engine.demoMode(),'simulation');assert.deepEqual(q.all('SELECT id,sku,qty_ordered,promise_date FROM po_lines ORDER BY id'),original);assert.equal(getSetting('migration_sentinel'),'original-user-progress');assert(q.all('PRAGMA table_info(po_lines)').some(c=>c.name==='qty_closed_short'));});
test('normal, exceptions and main worlds persist independently; reset affects current mode only',async()=>{const main=saved.get('metis2:state:v1');await Engine.setDemoMode('normal');await Engine.intake('PO-26045 all lines confirmed as scheduled.');assert.equal(Engine.state().documents.length,1);await Engine.setDemoMode('exceptions');await Engine.runExceptionStep(1);Engine.reset();assert.equal(Engine.exceptionDemo().done,0);await assert.rejects(()=>Engine.simDay());await Engine.setDemoMode('normal');assert.equal(Engine.state().documents.length,1);await Engine.setDemoMode('simulation');assert.equal(getSetting('migration_sentinel'),'original-user-progress');assert.equal(Engine.state().kpis.skuCount,2009);});
test('generic original PO receives warehouse evidence, short-close approval, and cannot be auto-received by the load generator',async()=>{Engine.reset();const l=q.get("SELECT pl.*,po.supplier_id FROM po_lines pl JOIN purchase_orders po ON po.id=pl.po_id WHERE pl.status='confirmed' AND pl.qty_ordered>=10 LIMIT 1");const x={id:'MAIN-DISPATCH',source_ref:'MAIN-DISPATCH',shipment_id:'MAIN-SHIP',po_id:l.po_id,line_no:l.line_no,sku:l.sku,supplier_id:l.supplier_id,occurred_on:Engine.state().kpis.simDate};Engine.recordFulfillment([{...x,kind:'dispatch',qty:l.qty_ordered}]);Engine.recordReceivingCount({...x,id:'MAIN-COUNT',source_ref:'MAIN-COUNT',observed_qty:l.qty_ordered-2,final_delivery:true,batch_number:'MAIN-BATCH',expiry_date:'2029-12-31'});const a=q.get("SELECT * FROM alerts WHERE action_type='approve_short_close'");assert(a);assert.throws(()=>Engine.dismiss(a.id));const before=q.get('SELECT * FROM po_lines WHERE id=?',l.id);for(let i=0;i<4;i++)await Engine.simWeek();const after=q.get('SELECT * FROM po_lines WHERE id=?',l.id);assert.equal(after.qty_received,before.qty_received);Engine.execAlert(a.id);const row=Engine.tracking().lines.find(r=>r.id===l.id);assert.equal(row.qty_closed_short,2);assert.equal(row.remaining_qty,0);assert.equal(row.fulfillment_status,'short_closed');});

