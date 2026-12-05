import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {openStore} from '../../server/store.mjs';import {Runtime} from '../../server/runtime.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'metis-background-test-')),file=path.join(dir,'state.sqlite');
const store=await openStore(file);let now=1793444400000;
const runtime=new Runtime(store,{now:()=>now,dayMs:1000});
const q=store.q,step=async days=>{now+=days*1000;await runtime.tick();await runtime.tick();};
const state=()=>runtime.state(),line=po=>state().lines.find(l=>l.po_id===po);
const approvals=()=>state().alerts.filter(a=>a.action_type.startsWith('approve_'));
const approve=po=>{const a=approvals().find(a=>JSON.parse(a.action_payload).po_id===po);return runtime.decide(a.id,{choice:'approve',request_id:'request-'+a.id});};
runtime.start();
const scenario=process.argv[2];
if(scenario==='start'){
 assert(runtime.start().duplicate);assert.equal(state().orders.length,3);assert.equal(q.get('SELECT COUNT(*) n FROM ap_log WHERE kind=?','po_sent').n,3);assert(state().orders.every(o=>o.sent_sim.startsWith('2026-06-17')));
}else if(scenario==='gates'){
 await step(1);assert.equal(approvals().length,2);assert.equal(line('PO-26045').purch_price,24);assert.equal(line('PO-26043').promise_date,'2026-07-15');assert.equal(state().notifications.length,2);
 await step(3);assert.equal(line('PO-26045').received_qty,0);assert.equal(line('PO-26047').received_qty,0);await step(1);await step(4);assert.equal(line('PO-26047').received_qty,350);assert.equal(approvals().length,2);assert.equal(state().outbox.filter(x=>x.kind==='reminder').length,1);
}else if(scenario==='approval-resume'){
 await step(1);approve('PO-26045');approve('PO-26043');await step(5);assert.equal(approvals().length,0);assert.equal(line('PO-26045').purch_price,26.4);assert.equal(line('PO-26043').promise_date,'2026-08-10');
 assert(state().jobs.some(j=>j.kind==='count'&&j.po_id==='PO-26045'));await step(60);
 assert(state().lines.every(l=>l.received_qty===l.qty_ordered));assert.equal(state().run.status,'received');assert(state().lines.every(l=>l.qa_pending_qty===l.received_qty));
 assert(state().alerts.some(a=>a.title.includes('客户影响')));const before=JSON.stringify(state().outbox);await step(100);assert.equal(JSON.stringify(state().outbox),before);assert.equal(state().sim_time,store.getSetting('ap_finished_sim'));
}else if(scenario==='chase'){
 await step(3);assert.equal(state().outbox.filter(o=>o.kind==='reminder'&&o.status==='sent').length,1);assert.equal(line('PO-26047').qty_confirmed,0);
 await step(1);assert.equal(line('PO-26047').qty_confirmed,350);await step(5);assert.equal(q.get("SELECT chases FROM ap_orders WHERE po_id='PO-26047'").chases,1);assert(!state().jobs.some(j=>j.kind==='chase'&&j.po_id==='PO-26047'&&j.status==='queued'));
}else if(scenario==='retry'){
 runtime.failSend=()=>true;await step(3);await step(.6);await step(.6);assert(state().jobs.some(j=>j.kind==='send'&&j.status==='failed'));assert.equal(q.get("SELECT chases FROM ap_orders WHERE po_id='PO-26047'").chases,0);assert.equal(q.get('SELECT COUNT(*) n FROM ap_receipts').n,0);
 runtime.failSend=()=>false;const job=state().jobs.find(j=>j.kind==='send'&&j.status==='failed');runtime.retry(job.id);await runtime.tick();assert.equal(q.get('SELECT COUNT(*) n FROM ap_receipts').n,1);assert.equal(q.get("SELECT chases FROM ap_orders WHERE po_id='PO-26047'").chases,1);
}else if(scenario==='replay'){
 await step(4);const out=state().outbox.find(x=>x.kind==='reminder');q.run("UPDATE ap_outbox SET status='pending' WHERE id=?",out.id);q.run("UPDATE ap_jobs SET status='running' WHERE id=?",'send:'+out.id);store.persist();
 const resumed=new Runtime(store,{now:()=>now,dayMs:1000});await resumed.tick();assert.equal(q.get('SELECT COUNT(*) n FROM ap_receipts WHERE id=?',out.id).n,1);assert.equal(q.get('SELECT chases FROM ap_orders WHERE po_id=?',out.po_id).chases,1);assert.equal(q.get("SELECT COUNT(*) n FROM ap_jobs WHERE id='mail:after-chase'").n,1);
}else if(scenario==='decision-idempotency'){
 await step(1);const a=approvals().find(a=>a.action_type==='approve_supplier_price'),body={choice:'approve',request_id:'same-request-123'};const first=runtime.decide(a.id,body);assert.deepEqual(runtime.decide(a.id,body),first);assert.equal(q.get("SELECT COUNT(*) n FROM line_events WHERE kind='price_approved'").n,1);assert.throws(()=>runtime.decide(a.id,{...body,choice:'reject'}),/冲突/);
}else if(scenario==='rejection'){
 await step(1);const a=approvals().find(a=>a.action_type==='approve_supplier_price');runtime.decide(a.id,{choice:'reject',reason:'请供应商维持原订单价格。',request_id:'rejected-request'});await step(20);assert.equal(line('PO-26045').purch_price,24);assert.equal(line('PO-26045').received_qty,0);assert(state().alerts.some(a=>a.title.includes('拒绝后待重新协商')));assert(!state().outbox.some(o=>o.po_id==='PO-26045'&&o.kind==='accepted'));
}else if(scenario==='notification'){
 await step(1);assert.equal(state().notifications.filter(n=>!n.seen_wall).length,2);runtime.seen();await step(1);assert.equal(state().notifications.filter(n=>!n.seen_wall).length,0);assert.equal(approvals().length,2);assert.equal(state().notifications.length,2);
}else if(scenario==='persistence'){
 await step(1);store.persist();await store.initDb();const resumed=new Runtime(store,{now:()=>now});assert.equal(resumed.state().orders.length,3);assert.equal(resumed.state().alerts.filter(a=>a.action_type.startsWith('approve_')).length,2);assert.equal(resumed.state().notifications.length,2);assert(fs.readFileSync(file).subarray(0,15).toString().startsWith('SQLite format 3'));
}else throw Error('Unknown scenario');
console.log('PASS '+scenario);process.exit(0);
