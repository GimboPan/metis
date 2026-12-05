import {q,simDate,setSimDate,getSetting,setSetting,transaction,demoMode} from './db.js';
import {buildTrackingState} from './tracking.js';
import {applyFulfillmentEvents} from './fulfillment.js';
import {receiveCount,monitorArrival,reconcileArrivalExceptions} from './exceptions.js';
export const exceptionStages=[
 {title:'发运三条演练采购行',date:'2026-06-28',note:'HX-CA16 500、HX-GK08 400、BW-TD100 2。只记录发货，不推定到仓。'},
 {title:'先收 450：正常部分收货',date:'2026-07-01',note:'HX-CA16 500 件中先点收 450；本批尚未交完，Metis 自动入账，不提少收结案。'},
 {title:'本批交完：识别少收 50',date:'2026-07-01',note:'最终点收仍为 450。Metis 保留已收数量，提出少收结案审批；拒绝则保留余量并追补。'},
 {title:'点收 420：识别超收 20',date:'2026-07-01',note:'HX-GK08 订购 400、实物 420。自动接收订单内 400；20 件代管，增购或退货需要人工决定。'},
 {title:'ETA 已过：识别到货延误',date:'2026-07-16',note:'BW-TD100 原承诺 7 月 15 日，仍无到仓记录。Metis 自动建立异常，等待新 ETA；时钟推进不会伪造收货。'},
 {title:'供应商回复：新 ETA 7 月 25 日',date:'2026-07-16',note:'从 Metis 邮件入口读取回复；晚于客户 7 月 20 日需求，升级人工审批。请在下方决定三个提案，再继续。'},
 {title:'凭实际到仓单完成延误跟踪',date:'2026-07-25',note:'BW-TD100 实际到仓并收货 2 台。物流异常关闭，待质检与客户影响跟进继续保留。'}
];
export const delayMessage='Subject: PO-26043 arrival update after dispatch\nPO-26043 is delayed.\nBW-TD100 qty 2 revised ETA Auckland 2026-07-25 instead of 2026-07-15.';
export function targetLines(){return q.all("SELECT pl.*,po.supplier_id FROM po_lines pl JOIN purchase_orders po ON po.id=pl.po_id WHERE pl.po_id='PO-26048' OR pl.po_id='PO-26043' ORDER BY pl.po_id,pl.line_no");}
export function countInput(sku,observed,final,id){const l=targetLines().find(l=>l.sku===sku);return {id,source_ref:id,po_id:l.po_id,line_no:l.line_no,sku:l.sku,supplier_id:l.supplier_id,shipment_id:'EX-SHIP-'+sku,observed_qty:observed,final_delivery:final,occurred_on:'2026-07-01',batch_number:'EX-BATCH-'+sku,expiry_date:'2029-12-31'};}
function logistics(l,kind,qty,date){return {id:`EX-${l.sku}-${kind}`,source_ref:`EX-DOC-${l.sku}-${kind}`,po_id:l.po_id,line_no:l.line_no,sku:l.sku,supplier_id:l.supplier_id,shipment_id:'EX-SHIP-'+l.sku,kind,qty,occurred_on:date,batch_number:'EX-BATCH-'+l.sku,expiry_date:'2029-12-31'};}
export function saveExceptionSnapshot(title){if(demoMode()==='exceptions')q.run('INSERT INTO exception_demo_history(title,sim_date,snapshot) VALUES(?,?,?)',title,simDate(),JSON.stringify(buildTrackingState()));}
export function exceptionDemoState(){const done=Number(getSetting('exception_demo_step',0));return {done,total:exceptionStages.length,next:exceptionStages[done]||null,history:q.all('SELECT id,title,sim_date FROM exception_demo_history ORDER BY id')};}
export function exceptionSnapshot(id){const r=q.get('SELECT snapshot FROM exception_demo_history WHERE id=?',id);if(!r)throw Error('该快照不存在。');return JSON.parse(r.snapshot);}
export function validateExceptionStep(n){const s=exceptionDemoState();if(demoMode()!=='exceptions')throw Error('请先进入异常演练分支。');if(!Number.isInteger(n)||n<1||n>s.total)throw Error('演练步骤无效。');if(n<=s.done)return false;if(n!==s.done+1)throw Error('请按顺序处理。');if(simDate()>s.next.date)throw Error('模拟日期已越过本步；请重置异常分支。');if(n===7&&q.all("SELECT * FROM alerts WHERE action_type LIKE 'approve_%' AND status IN ('open','snoozed')").length)throw Error('请先在下方批准或拒绝三个待审提案。');return true;}
export function applyExceptionStage(n){
 if(!validateExceptionStep(n))return {duplicate:true};
 return transaction(()=>{
  if(n===1)saveExceptionSnapshot('初始 Aotea 订单');
  const s=exceptionStages[n-1];setSimDate(s.date);const ls=targetLines();
  if(n===1)applyFulfillmentEvents(ls.map(l=>logistics(l,'dispatch',l.qty_ordered,s.date)));
  if(n===2)receiveCount(countInput('HX-CA16',450,false,'COUNT-BX-PART'));
  if(n===3)receiveCount(countInput('HX-CA16',450,true,'COUNT-BX-FINAL'));
  if(n===4)receiveCount(countInput('HX-GK08',420,true,'COUNT-DR-FINAL'));
  if(n===5)monitorArrival(ls.filter(l=>l.sku==='BW-TD100').map(l=>l.id));
  if(n===7){const l=ls.find(l=>l.sku==='BW-TD100');applyFulfillmentEvents(['arrival','receipt'].map(k=>logistics(l,k,2,s.date)));reconcileArrivalExceptions();}
  setSetting('exception_demo_step',n);saveExceptionSnapshot(s.title);return {step:n,duplicate:false};
 });
}
