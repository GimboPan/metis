// Warehouse counts are evidence, not permission to change the PO. All mutations run inside Engine transactions.
import {q,simDate,addAlert,audit,event,daysBetween} from './db.js';
import {plannedLegs} from './delivery-plan.js';
import {applyFulfillmentEvents,postReceipt,syncPurchaseStatus} from './fulfillment.js';
const active="('open','snoozed','in_progress')";
const validDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const ref=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(s);
const fingerprint=l=>JSON.stringify([l.qty_ordered,l.qty_confirmed,l.qty_shipped,l.qty_received,l.qty_delivered,l.qty_closed_short,l.qty_approved_over,l.purch_price,l.purch_currency,l.promise_date]);
function followup(l,title,detail,kind,extra={}){return addAlert({priority:'critical',title,detail,source:'Fulfillment exception',action:{type:'acknowledge',payload:{line_id:l.id,po_id:l.po_id,sku:l.sku,followup_kind:kind,...extra}}});}
export function receiveCount(input){
 const x={id:input?.id,source_ref:input?.source_ref,po_id:input?.po_id,line_no:input?.line_no,sku:input?.sku,supplier_id:input?.supplier_id,shipment_id:input?.shipment_id,observed_qty:input?.observed_qty,final_delivery:input?.final_delivery,occurred_on:input?.occurred_on,batch_number:input?.batch_number,expiry_date:input?.expiry_date};
 if(!['id','source_ref','po_id','sku','supplier_id','shipment_id','batch_number'].every(k=>ref(x[k]))||!Number.isSafeInteger(x.line_no)||x.line_no<1||!Number.isSafeInteger(x.observed_qty)||x.observed_qty<0||typeof x.final_delivery!=='boolean'||!validDate(x.occurred_on)||x.occurred_on>simDate()||!validDate(x.expiry_date)||x.expiry_date<x.occurred_on)throw Error('仓库点收凭据无效；需明确累计数量、是否本批交完、日期和批次。');
 const l=q.get('SELECT pl.*,po.supplier_id FROM po_lines pl JOIN purchase_orders po ON po.id=pl.po_id WHERE pl.po_id=? AND pl.line_no=? AND pl.sku=?',x.po_id,x.line_no,x.sku);
 if(!l||l.supplier_id!==x.supplier_id)throw Error('PO、行号、物料或供应商无法唯一匹配。');
 const body=JSON.stringify(x),existing=q.get('SELECT * FROM receiving_counts WHERE id=? OR (source_ref=? AND po_line_id=?)',x.id,x.source_ref,l.id);
 if(existing){const old=JSON.parse(existing.body);old.id=x.id;if(JSON.stringify(old)!==body)throw Error('点收来源编号冲突。');return {duplicate:true,id:existing.id};}
 if(q.get("SELECT id FROM fulfillment_exceptions WHERE po_line_id=? AND shipment_id=? AND status='over_accepted'",l.id,x.shipment_id)||q.get("SELECT id FROM receiving_counts WHERE po_line_id=? AND shipment_id=? AND final_delivery=1",l.id,x.shipment_id))throw Error('本批已完成最终点收；新证据需人工核对。');
 const ev=q.all('SELECT * FROM fulfillment_events WHERE po_line_id=? AND shipment_id=?',l.id,x.shipment_id);
 const sum=k=>ev.filter(e=>e.kind===k).reduce((s,e)=>s+e.qty,0),expected=sum('dispatch');
 if(!expected||x.occurred_on<ev.map(e=>e.occurred_on).sort().at(-1)||x.observed_qty<sum('arrival')||x.observed_qty<sum('receipt'))throw Error('点收数量或日期与本批已有履约证据矛盾。');
 if(q.get("SELECT id FROM fulfillment_exceptions WHERE po_line_id=? AND shipment_id=? AND kind IN ('short','over') AND status='pending'",l.id,x.shipment_id))throw Error('该行已有待审收货差异。');
 const accepted=Math.min(x.observed_qty,expected,l.qty_ordered-l.qty_received+sum('receipt'));
 const actual=(kind,qty)=>({...x,id:x.id+'-'+kind,source_ref:x.source_ref+'-'+kind,kind,qty});
 const events=[];if(accepted>sum('arrival'))events.push(actual('arrival',accepted-sum('arrival')));if(accepted>sum('receipt'))events.push(actual('receipt',accepted-sum('receipt')));
 if(events.length)applyFulfillmentEvents(events);
 q.run('INSERT INTO receiving_counts(id,source_ref,po_line_id,shipment_id,observed_qty,final_delivery,occurred_on,body) VALUES(?,?,?,?,?,?,?,?)',x.id,x.source_ref,l.id,x.shipment_id,x.observed_qty,x.final_delivery?1:0,x.occurred_on,body);
 const diff=x.observed_qty-expected;
 // An unfinished unloading/count is normal partial receipt. No short-close is inferred.
 if(diff>0||diff<0&&x.final_delivery){
  const kind=diff>0?'over':'short',qty=Math.abs(diff),current=q.get('SELECT * FROM po_lines WHERE id=?',l.id),id='EX-'+x.id;
  const title=kind==='short'?`${l.po_id} / ${l.sku} 少收 ${qty}，结案待批准`:`${l.po_id} / ${l.sku} 超收 ${qty}，增购待批准`;
  const detail=kind==='short'?`本批已交完：发货 ${expected}，实收 ${x.observed_qty}。已自动入账 ${accepted}；差额 ${qty} 保持待收。批准仅取消该余量，不伪造收货。`:`实物 ${x.observed_qty}，本批发货 ${expected}。已自动入账 ${accepted}；超出 ${qty} 单独代管。增购金额 ${l.purch_currency} ${(qty*l.purch_price).toFixed(2)}，批准前订单和采购库存不增加。`;
  const a=addAlert({priority:'critical',title,detail,source:'Warehouse count',action:{type:kind==='short'?'approve_short_close':'approve_over_receipt',payload:{exception_id:id,line_id:l.id,po_id:l.po_id,sku:l.sku,shipment_id:x.shipment_id,fingerprint:receiptFingerprint(current,x.shipment_id),fingerprint_version:2}}});
  q.run('INSERT INTO fulfillment_exceptions(id,kind,po_line_id,shipment_id,difference_qty,status,alert_id,source_ref,body,created_on) VALUES(?,?,?,?,?,?,?,?,?,?)',id,kind,l.id,x.shipment_id,qty,'pending',a.id,x.source_ref,body,simDate());
 }
 audit('Metis · warehouse rules','receiving:count',`${x.source_ref}: ${x.po_id}/${x.line_no} 累计点收 ${x.observed_qty}；${x.final_delivery?'本批交完':'仍可续收'}；本批正式收货 ${accepted}`);
 return {duplicate:false,id:x.id,accepted,exception:diff>0||diff<0&&x.final_delivery};
}
function receiptFingerprint(l,shipment){return JSON.stringify([l.qty_ordered-(l.qty_approved_over||0),l.purch_price,l.purch_currency,q.all('SELECT id,kind,qty,occurred_on FROM fulfillment_events WHERE po_line_id=? AND shipment_id=? ORDER BY id',l.id,shipment)]);}
function guarded(p){
 const e=q.get('SELECT * FROM fulfillment_exceptions WHERE id=?',p.exception_id),l=q.get('SELECT * FROM po_lines WHERE id=?',p.line_id);
 if(!e||e.status!=='pending'||e.po_line_id!==l?.id||(p.fingerprint_version===2?receiptFingerprint(l,e.shipment_id):fingerprint(l))!==p.fingerprint)throw Error('审批依据已变化或已经处理；请重新核对仓库差异。');
 return {e,l,x:JSON.parse(e.body)};
}
export const exceptionExecutors={
 approve_short_close(p){
  const {e,l}=guarded(p);if(e.kind!=='short'||e.difference_qty>l.qty_ordered-l.qty_received)throw Error('少收结案数量不符。');
  q.run("UPDATE po_lines SET qty_closed_short=qty_closed_short+?,status=CASE WHEN qty_received+qty_closed_short+?>=qty_ordered THEN 'short_closed' ELSE status END WHERE id=?",e.difference_qty,e.difference_qty,l.id);
  q.run('UPDATE skus SET on_order=MAX(0,on_order-?) WHERE sku=?',e.difference_qty,l.sku);syncPurchaseStatus(l.po_id);
  const result=`人工批准取消余量 ${e.difference_qty}；实收仍为 ${l.qty_received} / ${l.qty_ordered}，少收结案，不计为收齐。`;
  q.run("UPDATE fulfillment_exceptions SET status='short_closed',resolution=? WHERE id=?",result,e.id);event(l.id,'exception:short_closed',false,result);return result;
 },
 approve_over_receipt(p){
  const {e,l,x}=guarded(p);if(e.kind!=='over')throw Error('超收审批类型不符。');
  q.run('UPDATE po_lines SET original_order_qty=COALESCE(original_order_qty,qty_ordered),qty_ordered=qty_ordered+?,qty_approved_over=qty_approved_over+?,qty_delivered=COALESCE(qty_delivered,0)+? WHERE id=?',e.difference_qty,e.difference_qty,e.difference_qty,l.id);
  q.run('UPDATE skus SET on_order=on_order+? WHERE sku=?',e.difference_qty,l.sku);
  const posted={...x,id:e.id+'-approved',source_ref:e.id+'-GRN',qty:e.difference_qty,occurred_on:simDate()};
  postReceipt(l,posted);
  q.run('INSERT INTO fulfillment_events(id,kind,source_ref,shipment_id,po_line_id,qty,occurred_on,body) VALUES(?,?,?,?,?,?,?,?)',posted.id,'approved_over_receipt',posted.source_ref,x.shipment_id,l.id,e.difference_qty,simDate(),JSON.stringify({...posted,arrival_evidence:x.source_ref,arrived_on:x.occurred_on,approval_alert:e.alert_id}));
  const result=`人工批准增购 ${e.difference_qty}（${l.purch_currency} ${(e.difference_qty*l.purch_price).toFixed(2)}）；代管转正式收货并进入待质检。原供应商确认 ${l.qty_confirmed}、发货 ${l.qty_shipped} 保留。`;
  q.run("UPDATE fulfillment_exceptions SET status='over_accepted',resolution=? WHERE id=?",result,e.id);event(l.id,'exception:over_accepted',false,result);return result;
 }
};
export function rejectReceiptException(p,reason){
 if(!p.exception_id)return;
 const {e,l}=guarded(p),short=e.kind==='short',status=short?'recovery_pending':'return_pending';
 q.run('UPDATE fulfillment_exceptions SET status=?,resolution=? WHERE id=?',status,reason,e.id);
 followup(l,short?`${l.po_id} 追补 ${e.difference_qty} 件`:`${l.po_id} 代管 ${e.difference_qty} 件待退货`,reason+'；需要后续供应/退货凭据，不能自动结案。',short?'short_recovery':'over_return');
}
export function monitorArrival(lineIds){
 const results=[];
 reconcileArrivalExceptions();
 for(const id of lineIds){
  const l=q.get('SELECT * FROM po_lines WHERE id=?',id);if(!l)throw Error('监控采购行不存在。');
  if(!l.qty_confirmed)continue;
  const legs=plannedLegs(l),targets=legs.length?legs.map(s=>({eta:s.arrival_date,remaining:s.arrival_remaining,schedule_id:s.id,leg:s.leg})): [{eta:l.promise_date,remaining:l.qty_ordered-(l.qty_delivered||0)-(l.qty_closed_short||0)}];
  for(const t of targets){
   if(!t.eta||t.eta>=simDate()||t.remaining<=0)continue;
   const key=`LATE-${l.id}-${t.schedule_id?'LEG'+t.schedule_id+'-':''}${t.eta}`;if(q.get('SELECT id FROM fulfillment_exceptions WHERE id=?',key))continue;
   const label=t.leg?`第 ${t.leg} 批`:'',a=followup(l,`${l.po_id} ${label}到货延误 ${daysBetween(t.eta,simDate())} 天，需核实`,`${l.sku} ${label}已过 ETA ${t.eta}，仍缺 ${t.remaining} 件到仓证据。未自动改期或收货。`,'arrival_delay',{schedule_id:t.schedule_id});
   q.run('INSERT INTO fulfillment_exceptions(id,kind,po_line_id,difference_qty,status,alert_id,source_ref,body,created_on) VALUES(?,?,?,?,?,?,?,?,?)',key,'delay',id,t.remaining,'monitoring',a.id,'CLOCK-'+simDate(),JSON.stringify({...t,detected_on:simDate()}),simDate());
   audit('Metis · arrival monitor','exception:late',`${l.po_id}/${l.sku} ${label}: ETA ${t.eta} 已过，未到仓 ${t.remaining}。`);results.push(key);
  }
 }
 return results;
}
export function reconcileArrivalExceptions(){
 for(const e of q.all("SELECT * FROM fulfillment_exceptions WHERE kind='delay' AND status!='arrived' AND status!='closed_short'")){
  const l=q.get('SELECT * FROM po_lines WHERE id=?',e.po_line_id),old=JSON.parse(e.body),leg=old.schedule_id?plannedLegs(l).find(s=>s.id===old.schedule_id):null;
  if(old.schedule_id&&!leg)continue;
  const complete=leg?leg.arrival_remaining===0:(l.qty_delivered||0)+(l.qty_closed_short||0)>=l.qty_ordered;
  const eta=leg?leg.arrival_date:l.promise_date;
  if(complete||eta!==old.eta){
   const short=complete&&(leg?leg.closed_short_qty:l.qty_closed_short)>0;
   const status=complete?(short?'closed_short':'arrived'):'revised_eta',message=complete?(short?'本批到仓及获批取消余量已核销。':'实际到仓凭据已收到。'):`本批新 ETA ${eta} 已记录，继续监控实际到仓。`;
   if(e.status!==status)q.run('UPDATE fulfillment_exceptions SET status=?,resolution=? WHERE id=?',status,message,e.id);
   q.run("UPDATE alerts SET status='done',resolved_at=?,resolution_kind='evidence_received',resolution=? WHERE id=? AND status IN "+active,simDate(),message,e.alert_id);
  }
 }
}
