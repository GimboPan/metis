// Fix 3 (Codex acceptance, 2026-12): a mail over 16,000 characters is never silently truncated.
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
const lines=()=>JSON.stringify(q.all('SELECT id,status,promise_date,qty_confirmed FROM po_lines ORDER BY id'));

// a fictional Outlook-style thread: the newest reply on top, then ~20k characters of older quoted mails
// that mention another PO and older dates (which must NOT be read as evidence)
function history(n){let h='';for(let i=0;h.length<n;i++)h+=`\nFrom: Orders Desk <orders@helix.example>\nSent: Monday, ${1+i%28} June 2026 09:${String(i%60).padStart(2,'0')}\nTo: Planning <planning@aotea.example>\nSubject: RE: PO-26045\n\nEarlier note ${i}: PO-26047 SX-FR20 qty 350 ETA Ember Quay 2026-05-${String(1+i%28).padStart(2,'0')}. `+'Background text about packaging and labels. '.repeat(8)+'\n';return h;}

test('long thread (>16,000 chars): the newest reply is processed, the unread history is reported, not silently dropped',async()=>{
 const text='Subject: RE: PO-26045\nPO-26045 confirmed: HX-IR41 qty 400 ETA Ember Quay 2026-06-30.\n'+history(20000);
 assert(text.length>16000);
 const r=await Engine.intake(text);
 assert.equal(r.unprocessed,undefined);
 assert.equal(r.extraction.po_number,'PO-26045');assert.deepEqual(r.extraction.issues,[]);
 assert.deepEqual(r.extraction.lines.map(l=>[l.ref,l.arrival_date]),[['HX-IR41','2026-06-30']]);
 assert.match(r.extraction.notices[0],/只读取最新一封.*引用的往来记录 [\d,]+ 字符未读取/);
});
test('a single message over 16,000 chars is logged as NOT processed, with reason, alert and manual route',async()=>{
 const before=lines();
 const text='Subject: PO-26045 full spec sheet\nPO-26045 HX-IR41 qty 400 ETA Ember Quay 2026-07-30.\n'+'Specification paragraph without any reply quoting. '.repeat(400);
 assert(text.length>16000);
 const r=await Engine.intake(text);
 assert.equal(r.unprocessed,true);assert.equal(r.autoCount,0);
 assert.match(r.reason,/超过 16,000 字符上限.*没有读取，也没有截断后猜测/);
 assert.match(r.route,/人工阅读原邮件/);
 assert.equal(lines(),before);                                  // nothing guessed from a truncated part
 const s=Engine.state();
 const doc=s.documents.find(d=>d.id===r.document_id);assert(doc);
 assert.equal(JSON.parse(doc.result).unprocessed,true);
 assert(s.alerts.open.some(a=>a.title===`${r.document_id} 邮件过长，未自动处理`&&/PO-26045 full spec sheet/.test(a.detail)));
 assert(q.get("SELECT * FROM inbox WHERE status='not_processed' AND subject LIKE ?",r.document_id+'%'));
 assert.equal((await Engine.intake(text)).duplicate,true);     // re-sending it does not double anything
 // the manual route works: paste only the reply that matters
 const part=await Engine.intake('Subject: PO-26045\nPO-26045 HX-IR41 qty 400 ETA Ember Quay 2026-07-30.');
 assert.equal(part.extraction.po_number,'PO-26045');assert(part.alerts.some(a=>a.action_type==='approve_supplier_arrival'));
});
