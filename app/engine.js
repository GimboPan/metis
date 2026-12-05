import {batchDemoState,batchSnapshot,saveBatchSnapshot,validateBatchStep,applyBatchStage,batchMessages} from './lib/batch-demo.js';
import {reconcileSavedPlans} from './lib/delivery-plan.js';
import {receiveCount,exceptionExecutors,rejectReceiptException,monitorArrival,reconcileArrivalExceptions} from './lib/exceptions.js';
import {exceptionDemoState,exceptionSnapshot,saveExceptionSnapshot,validateExceptionStep,applyExceptionStage,delayMessage} from './lib/exception-demo.js';
// engine.js — the in-browser replacement for server.js.
// Boots sql.js + seed, then exposes the 8 endpoint bodies as direct method calls.
// app.js's api() dispatches to these instead of HTTP. Every mutation persists to localStorage.

import { initDb, persist, q, simDate, audit, resetDb, transaction, nextSeq, addAlert, demoMode, switchDemoMode } from './lib/db.js';
import { buildSeed } from './lib/seed.js';
import { loadAotea } from './lib/aotea.js';
import { applyFulfillmentEvents } from './lib/fulfillment.js';
import { fulfillmentDemoState, trackingAtStep, runFulfillmentStep } from './lib/fulfillment-demo.js';
import { buildTrackingState } from './lib/tracking.js';
import { buildState } from './lib/state.js';
import * as ai from './lib/ai.js';
import * as rules from './lib/rules.js';
import * as sim from './lib/sim.js';
import { buildReceiptState } from './lib/receipt.js';


function commitIntake(data,key,engine){
      data.document_id=nextSeq('document_seq','DOC-',3);
      const out=rules.processConfirmation(data,{source:'manual'});
      const result={extraction:data,engine,...out,document_id:data.document_id,duplicate:false};
      q.run('INSERT INTO intake_documents(id,source_key,body,extracted,result) VALUES(?,?,?,?,?)',data.document_id,key,key,JSON.stringify(data),JSON.stringify(result));
      q.run("INSERT INTO inbox(sim_date,channel,subject,body,status,engine,result) VALUES(?,'supplier_reply',?,?,?, ?,?)",simDate(),data.document_id,key,out.alerts.length?'review':'processed',engine,`${out.autoCount} updates; ${out.alerts.length} review items`);
      audit('supplier intake','intake:parsed',`${data.document_id} ${data.po_number||'unmatched'}: ${out.autoCount} automatic updates, ${out.alerts.length} review items`);
      return result;
}
export const Engine = {
  async init({ world = 'simulation' } = {}) {
    await initDb();                                   // load sql.js + open DB (localStorage or fresh)
    if (!q.get('SELECT id FROM suppliers LIMIT 1')) { // first run → seed (10 suppliers / 2000 SKUs)
      if (world === 'aotea' || demoMode() !== 'simulation') loadAotea(); else buildSeed();
    }
    rules.reconcileSavedSplitAlerts();reconcileSavedPlans();
    persist();
  },

  batchDemo:batchDemoState,
  batchSnapshot,
  async runBatchStep(n){
    if(!validateBatchStep(n))return {duplicate:true};
    const messages=await Promise.all(batchMessages(n).map(async key=>({key,...await ai.extract(key)})));
    const r=transaction(()=>applyBatchStage(n,()=>{for(const {key,data,engine} of messages){if(!q.get('SELECT id FROM intake_documents WHERE source_key=?',key))commitIntake(data,key,engine);}}));persist();return r;
  },
  demoMode,
  async setDemoMode(mode){await switchDemoMode(mode);if(!q.get('SELECT id FROM suppliers LIMIT 1')){if(mode==='simulation')buildSeed();else loadAotea();}rules.reconcileSavedSplitAlerts();reconcileSavedPlans();persist();return this.tracking();},
  exceptionDemo:exceptionDemoState,
  exceptionSnapshot,
  recordReceivingCount(x){const r=transaction(()=>{const result=receiveCount(x);reconcileArrivalExceptions();return result;});persist();return r;},
  monitorArrival(ids){const r=transaction(()=>monitorArrival(ids));persist();return r;},
  async runExceptionStep(n){if(!validateExceptionStep(n))return {duplicate:true};if(n===6)await this.intake(delayMessage);const r=applyExceptionStage(n);persist();return r;},
  state() { return buildState(); },
  tracking() { return buildTrackingState(); },
  fulfillmentDemo() { return fulfillmentDemoState(); },
  trackingAtStep(step) { return trackingAtStep(step); },
  recordFulfillment(events) { const result=transaction(()=>{const r=applyFulfillmentEvents(events);reconcileArrivalExceptions();return r;});persist();return result; },
  runFulfillmentStep(step) { const result=runFulfillmentStep(step);persist();return result; },

  receiptState() { return buildReceiptState(); },   // P2: Receipt & Settlement (7th view)

  async intake(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 16000) throw new Error('请输入 1–16,000 字符的合成供应商回复。');
    const key = text.replace(/\r\n/g,'\n').trim();
    const existing = q.get('SELECT * FROM intake_documents WHERE source_key=?',key);
    if (existing) return {...JSON.parse(existing.result),duplicate:true};
    const {data,engine}=await ai.extract(key);
    const output=transaction(()=>{
      return commitIntake(data,key,engine);
    });
    persist();return output;
  },

  resetDemo() { loadAotea();persist();return this.state(); },

  rejectAlert(id,reason) {
    const row=q.get('SELECT * FROM alerts WHERE id=?',id);
    if(!row||!['open','snoozed'].includes(row.status))throw Error('该事项已处理。');
    if(typeof reason!=='string'||reason.trim().length<6)throw Error('请记录至少六个字符的拒绝理由。');
    transaction(()=>{
      const proposal=JSON.parse(row.action_payload||'{}');
      rejectReceiptException(proposal,reason.trim());
      if(['approve_supplier_arrival','approve_remaining_arrival'].includes(row.action_type)&&proposal.impact?.demands.length)addAlert({priority:'critical',title:proposal.po_id+' 客户影响仍需跟进',source:'Rejected ETA follow-up',detail:proposal.impact.detail+'；新 ETA 提案已拒绝，需重新协商。',action:{type:'acknowledge',payload:{line_id:proposal.line_id,po_id:proposal.po_id,followup_kind:'customer_impact'}}});
      q.run("UPDATE alerts SET status='dismissed',resolution_kind='rejected',resolution=?,resolved_at=? WHERE id=?",reason.trim(),simDate(),id);
      audit('planner (simulation)','proposal:rejected',`${id}: ${reason.trim()}`);saveExceptionSnapshot('人工拒绝：'+row.title);saveBatchSnapshot('人工拒绝：'+row.title);
    });persist();return {kind:'rejected'};
  },

  execAlert(id) {
    const alert = q.get('SELECT * FROM alerts WHERE id = ?', id);
    if (!alert) throw new Error('alert not found');
    if (alert.status !== 'open' && alert.status !== 'snoozed') throw new Error('This item is no longer awaiting approval. Check its current follow-up status.');
    if (alert.action_type === 'acknowledge') {
      const summary = 'Taken for human follow-up. No message was sent and no business action was executed.';
      transaction(() => {
        q.run("UPDATE alerts SET status = 'in_progress', resolution = ?, resolution_kind = 'followup_started' WHERE id = ?", summary, id);
        audit('you (follow-up owner)', 'followup:started', `${id} "${alert.title}" — ownership recorded; outcome still pending.`);saveExceptionSnapshot('人工认领：'+alert.title);
      });
      persist();
      return { summary, kind: 'followup_started' };
    }
    const exec = exceptionExecutors[alert.action_type] || rules.EXECUTORS[alert.action_type];
    if (!exec) throw new Error('This action is not supported. Leave the exception open for review.');
    const summary = transaction(() => {
      const result = exec(JSON.parse(alert.action_payload || '{}'));
      q.run("UPDATE alerts SET status = 'done', resolved_at = ?, resolution = ?, resolution_kind = 'simulation_executed' WHERE id = ?", simDate(), result, alert.id);
      audit('you (approved) · simulation', alert.action_type, `${alert.id} "${alert.title}" → ${result}`);
      reconcileArrivalExceptions();saveExceptionSnapshot('人工批准：'+alert.title);saveBatchSnapshot('人工批准：'+alert.title);
      return result;
    });
    persist();
    return { summary, kind: 'simulation_executed' };
  },

  recordFollowup(id, { note, nextDate, complete = false } = {}) {
    const alert = q.get('SELECT * FROM alerts WHERE id = ?', id);
    if (!alert || alert.status !== 'in_progress' || alert.action_type !== 'acknowledge') {
      throw new Error('Take ownership of this follow-up before recording an outcome.');
    }
    const cleanNote = typeof note === 'string' ? note.trim() : '';
    if (cleanNote.length < 10 || cleanNote.length > 2000) throw new Error('Record a specific follow-up or outcome in 10–2,000 characters.');
    const closing = complete === true;
    if (!closing && (!rules.validIsoDate(nextDate) || nextDate < simDate())) {
      throw new Error('Choose a next follow-up date on or after the simulated date.');
    }
    const summary = closing
      ? `Closed with a manually recorded outcome: ${cleanNote}`
      : `Follow-up recorded: ${cleanNote} Next review: ${nextDate}.`;
    const kind = closing ? 'followup_closed' : 'followup_recorded';
    transaction(() => {
      q.run(`UPDATE alerts SET status = ?, followup_note = ?, followup_due = ?, resolution = ?, resolution_kind = ?, resolved_at = ? WHERE id = ?`,
        closing ? 'done' : 'in_progress', cleanNote, closing ? null : nextDate,
        summary, kind, closing ? simDate() : null, id);
      audit('you (manual record)', closing ? 'followup:closed' : 'followup:recorded', `${id} "${alert.title}" — ${summary} No external action was performed by this demo.`);saveExceptionSnapshot('人工跟进：'+alert.title);
    });
    persist();
    return { summary, kind };
  },

  dismiss(id) {
    const row=q.get('SELECT * FROM alerts WHERE id=?',id);
    if(!row||!['open','snoozed'].includes(row.status))throw Error('此事项不能直接忽略。');
    if(row.action_type.startsWith('approve_'))throw Error('审批提案必须批准或说明理由后拒绝。');
    q.run("UPDATE alerts SET status = 'dismissed', resolved_at = ?, resolution_kind = 'dismissed' WHERE id = ?", simDate(), id);
    audit('you', 'dismiss', `${id} dismissed; no action taken.`);
    persist();
    return { ok: true };
  },

  snooze(id) {
    const a = q.get('SELECT status FROM alerts WHERE id = ?', id);
    if (!a) throw new Error('not found');
    if (!['open', 'snoozed'].includes(a.status)) throw new Error('Use the next follow-up date for an item already in progress.');
    q.run('UPDATE alerts SET status = ? WHERE id = ?', a.status === 'snoozed' ? 'open' : 'snoozed', id);
    persist();
    return { ok: true };
  },

  approveAllReplenish() {
    const open = q.all("SELECT * FROM alerts WHERE status = 'open' AND action_type = 'create_po'");
    const results = [];
    for (const alert of open) {
      const summary = rules.EXECUTORS.create_po(JSON.parse(alert.action_payload));
      q.run("UPDATE alerts SET status = 'done', resolved_at = ?, resolution = ? WHERE id = ?", simDate(), summary, alert.id);
      audit('you (batch-approved) · ai-agent (executed)', 'create_po', `${alert.id} → ${summary}`);
      results.push(summary);
    }
    persist();
    return { approved: results.length, results };
  },

  async simDay() { if(demoMode()!=='simulation')throw Error('Aotea 请使用演练步骤推进日期。'); const log = await sim.advanceDay();transaction(()=>monitorArrival(q.all('SELECT id FROM po_lines').map(l=>l.id)));persist(); return { log }; },
  async simWeek() { if(demoMode()!=='simulation')throw Error('Aotea 请使用演练步骤推进日期。'); const log=[];for(let i=0;i<7;i++){const result=await this.simDay();log.push(...result.log);} persist(); return { log }; },

  reset() { resetDb(); if(demoMode()==='simulation')buildSeed();else loadAotea(); persist(); return { ok: true }; }
};

// Debug/test handle — harmless; lets the engine be driven from the browser console or tests.
if (typeof window !== 'undefined') window.MetisEngine = Engine;
