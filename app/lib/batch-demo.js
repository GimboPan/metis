// Synthetic Aotea regression walkthrough. Calls the same native intake / approval / receipt paths as ordinary use.
import {q,simDate,setSimDate,getSetting,setSetting,demoMode} from './db.js';
import {buildTrackingState} from './tracking.js';
import {applyFulfillmentEvents} from './fulfillment.js';
import {receiveCount,monitorArrival,reconcileArrivalExceptions} from './exceptions.js';
import {fulfillmentStages} from './fulfillment-cases.js';
import {followupMessages,initialMessages} from './demo-cases.js';
export const batchStages=[
 {date:'2026-06-17',title:'读取供应商确认与分批计划',note:'三条采购行各分两批；价格、调色机延期和分批计划进入人工审批。请逐项决定后继续。'},
 {date:'2026-06-19',title:'三条采购行首批发货',note:'SX-FR20 发 200、HX-CA16 发 250、HX-GK08 发 200；每份凭据绑定明确交付批次。'},
 {date:'2026-06-25',title:'首批延误，末批尚未到期',note:'SX-FR20 首批 ETA 6 月 24 日已过，单独报告延误。末批 ETA 7 月 8 日不会掩盖首批风险。'},
 {date:'2026-06-26',title:'首批实收与两项差异',note:'SX-FR20 收 200，首批延误关闭；HX-CA16 收 230，少 20；HX-GK08 实物 220，多 20 待批准。'},
 {date:'2026-06-27',title:'已收 200，余下 150 改期',note:'供应商给 SX-FR20 第 2 批报新 ETA 7 月 12 日。批准仅更新余量，总 ETA 随批次汇总。'},
 {date:'2026-07-03',title:'第二批继续发货',note:'少收与超收仅影响首批。三条采购行第二批分别发运 150、250、200，原确认与实际发货保持独立。'},
 {date:'2026-07-08',title:'少收、超收两条行完成',note:'HX-CA16 累计收 480，取消 20，少收结案；HX-GK08 累计收 420，含获批增购 20。'},
 {date:'2026-07-09',title:'按批准后的余量 ETA 继续监控',note:'SX-FR20 首批已收 200，尾批 150 在途；新 ETA 为 7 月 12 日，没有沿用旧日期误报。'},
 {date:'2026-07-12',title:'SX-FR20 尾批到仓并收齐',note:'收货量从 200 变为 350，两个批次分别保留实际凭据，总 ETA 与末批一致。'},
 {date:'2026-08-11',title:'补齐其余五条采购行凭据',note:'回放原正常履约中的其余五行按原演练日期生成的合成单据。最终 7 行收齐、1 行少收结案；客户跟进与质检仍单独保留。'}
];
export const batchSkus=['SX-FR20','HX-CA16','HX-GK08'];
export function batchMessages(n){if(n===1)return [followupMessages[0].text,'PO-26045\nHX-IR41 qty 400 unit price USD 26.40 ETA Auckland 2026-06-30',initialMessages[2].text,'PO-26048\nHX-CA16 qty 250 ETD 2026-06-19 ETA 2026-06-26\nHX-CA16 qty 250 ETD 2026-07-03 ETA 2026-07-08\nHX-GK08 qty 200 ETD 2026-06-19 ETA 2026-06-26\nHX-GK08 qty 200 ETD 2026-07-03 ETA 2026-07-08'];if(n===5)return ['PO-26047\nSX-FR20 leg 2 qty 150 revised ETA Auckland 2026-07-12 instead of 2026-07-08'];return [];}
export function batchDemoState(){const done=Number(getSetting('batch_demo_step',0));return {done,total:batchStages.length,next:batchStages[done]||null,history:q.all('SELECT id,title,sim_date FROM batch_demo_history ORDER BY id')};}
export function batchSnapshot(id){const r=q.get('SELECT snapshot FROM batch_demo_history WHERE id=?',id);if(!r)throw Error('该批次快照不存在。');return JSON.parse(r.snapshot);}
export function saveBatchSnapshot(title){if(demoMode()==='batches')q.run('INSERT INTO batch_demo_history(title,sim_date,snapshot) VALUES(?,?,?)',title,simDate(),JSON.stringify(buildTrackingState()));}
export function validateBatchStep(n){
 const s=batchDemoState();if(demoMode()!=='batches')throw Error('请先进入 Aotea 分批复验。');
 if(!Number.isInteger(n)||n<1||n>s.total)throw Error('复验步骤无效。');if(n<=s.done)return false;if(n!==s.done+1)throw Error('请按顺序执行下一步。');
 if(simDate()>s.next.date)throw Error('当前日期已越过此步；请在导出后重置本分支。');
 if([2,5,6].includes(n)&&q.get("SELECT id FROM alerts WHERE action_type LIKE 'approve_%' AND status IN ('open','snoozed')"))throw Error('请先处理下方待审提案，再继续下一步。');
 if(n===1&&q.get('SELECT id FROM fulfillment_events LIMIT 1'))throw Error('本分支已有履约凭据，请导出后重置再运行演练。');
 return true;
}
const lines=()=>q.all("SELECT pl.*,po.supplier_id FROM po_lines pl JOIN purchase_orders po ON po.id=pl.po_id WHERE pl.sku IN ('SX-FR20','HX-CA16','HX-GK08')");
function doc(l,leg,kind,qty,date){const id=`BATCH-${l.sku}-${leg}-${kind}`;return {id,source_ref:id,po_id:l.po_id,line_no:l.line_no,sku:l.sku,supplier_id:l.supplier_id,shipment_id:`BATCH-${l.sku}-${leg}`,schedule_leg:leg,kind,qty,occurred_on:date,batch_number:`B-${l.sku}-${leg}`,expiry_date:'2028-12-31'};}
export function applyBatchStage(n,commitMessages){
 if(!validateBatchStep(n))return {duplicate:true};
 if(n===1)saveBatchSnapshot('初始 Aotea 订单');
 const s=batchStages[n-1];setSimDate(s.date);commitMessages();const ls=lines();
 if(n===2||n===6)for(const l of ls){const leg=n===2?1:2,qty=l.sku==='SX-FR20'?(leg===1?200:150):l.sku==='HX-CA16'?250:200;applyFulfillmentEvents([doc(l,leg,'dispatch',qty,s.date)]);}
 if(n===3||n===8)monitorArrival(ls.map(l=>l.id));
 if(n===4||n===7||n===9)for(const l of ls){
  if(n===7&&l.sku==='SX-FR20'||n===9&&l.sku!=='SX-FR20')continue;
  const leg=n===4?1:2,qty=l.sku==='SX-FR20'?(leg===1?200:150):l.sku==='HX-CA16'?(leg===1?230:250):(leg===1?220:200);
  receiveCount({...doc(l,leg,'count',qty,s.date),observed_qty:qty,final_delivery:true});
 }
 if(n===10)for(const stage of fulfillmentStages){const events=stage.events.filter(e=>!batchSkus.includes(e.sku));if(events.length)applyFulfillmentEvents(events);}
 reconcileArrivalExceptions();setSetting('batch_demo_step',n);saveBatchSnapshot(s.title);return {step:n,duplicate:false};
}
