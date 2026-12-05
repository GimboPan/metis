// Read-only PO-line dashboard. Missing dates and fulfillment evidence remain unknown.
import {plannedLegs} from './delivery-plan.js';
import {q,simDate,daysBetween} from './db.js';
const ongoing=new Set(['open','snoozed','in_progress']);
const payload=a=>{try{return JSON.parse(a.action_payload||'{}');}catch{return {};}};
export function buildTrackingState(){
 const today=simDate();
 const exceptions=q.all('SELECT * FROM fulfillment_exceptions ORDER BY created_on,id');
 const rows=q.all(`SELECT pl.*,po.supplier_id,po.created_at AS sent_date,s.name AS supplier_name,k.name AS item_name
 FROM po_lines pl JOIN purchase_orders po ON po.id=pl.po_id
 JOIN suppliers s ON s.id=po.supplier_id LEFT JOIN skus k ON k.sku=pl.sku
 ORDER BY po.id,pl.line_no,pl.id`);
 const schedules=q.all('SELECT * FROM delivery_schedules ORDER BY arrival_date,leg,id');
 const receipts=q.all('SELECT * FROM product_receipts ORDER BY receipt_date,id');
 const fulfillment=q.all('SELECT * FROM fulfillment_events ORDER BY occurred_on,id');
 const quality=q.all("SELECT * FROM quality_orders WHERE status='Open'");
 const alerts=q.all('SELECT * FROM alerts ORDER BY created_at DESC,id DESC');
 const documents=q.all('SELECT id,body,extracted FROM intake_documents ORDER BY id');
 const lines=rows.map(l=>{
  const siblings=rows.filter(r=>r.po_id===l.po_id&&r.sku===l.sku);
  const linked=plannedLegs(l);const legs=linked.length?linked:schedules.filter(s=>s.po_line_id==null&&s.po_id===l.po_id&&s.sku===l.sku&&siblings.length===1);
  const gr=receipts.filter(r=>r.po_line_id!=null?r.po_line_id===l.id:r.po_id===l.po_id&&r.sku===l.sku&&siblings.length===1);
  const unmatchedReceipts=receipts.filter(r=>r.po_line_id==null&&r.po_id===l.po_id&&r.sku===l.sku&&siblings.length>1);
  const received=Math.max(l.qty_received||0,gr.reduce((n,r)=>n+(r.received_qty||0),0));
  const delivered=l.qty_delivered??null;
  const evidence=fulfillment.filter(e=>e.po_line_id===l.id);
  const qaPending=quality.filter(o=>gr.some(r=>r.grn===o.grn&&r.sku===o.sku&&r.batch_number===o.batch_number)).reduce((n,o)=>n+o.qty,0);
  const ex=exceptions.filter(e=>e.po_line_id===l.id),shortQty=ex.filter(e=>e.kind==='short').reduce((n,e)=>n+e.difference_qty,0),heldQty=ex.filter(e=>e.kind==='over'&&['pending','return_pending'].includes(e.status)).reduce((n,e)=>n+e.difference_qty,0);
  const inTransit=Math.max(0,(l.qty_shipped||0)-(delivered||0)+(l.qty_approved_over||0)-shortQty);
  const pendingReceipt=Math.max(0,(delivered||0)-received);
  const confirmation=l.qty_approved_over&&l.qty_confirmed+l.qty_approved_over>=l.qty_ordered?'confirmed_with_overage':l.qty_confirmed>=l.qty_ordered?'confirmed':l.qty_confirmed>0?'partial':'awaiting';
  const relatedAlerts=alerts.filter(a=>{const p=payload(a);return p.line_id!=null?p.line_id===l.id:p.po_id===l.po_id&&(!p.sku||p.sku===l.sku);});
  const openAlerts=relatedAlerts.filter(a=>ongoing.has(a.status));
  const sourceDocs=documents.filter(d=>{try{const x=JSON.parse(d.extracted);return x.po_number===l.po_id&&(x.confirm_all||x.lines.some(e=>e.ref===l.sku));}catch{return false;}});
  const eta=confirmation!=='awaiting'?(legs.length?legs.map(s=>s.arrival_date).filter(Boolean).sort().at(-1):l.promise_date):null;
  const lastReceipt=gr.map(r=>r.receipt_date).filter(Boolean).sort().at(-1)||null;
  const complete=received>=l.qty_ordered,shortClosed=!complete&&received+(l.qty_closed_short||0)>=l.qty_ordered;
  const partial=received>0&&!complete;
  const receiptStatus=shortClosed?'short_closed':complete?'received':partial?'partial_receipt':'no_receipt';
  const arrivalStatus=shortClosed?'short_closed':delivered>=l.qty_ordered?'delivered':delivered>0?'partial_delivery':l.delivered_date?'delivered_quantity_unknown':received>0?'receipt_evidence':'unknown';
  const fulfillmentStatus=shortClosed?'short_closed':complete?'received':partial?'partial_receipt':delivered>=l.qty_ordered?'awaiting_receipt':delivered>0?'partial_arrival':l.qty_shipped>0?'in_transit':confirmation==='awaiting'?'awaiting_confirmation':'awaiting_dispatch';
  const late=linked.length?linked.some(s=>s.late):!!(eta&&eta<today&&!complete&&!shortClosed&&(delivered||0)<l.qty_ordered);
  const changed=!!(eta&&l.original_promise&&eta>l.original_promise);
  const missedRequest=!!(eta&&l.request_date&&eta>l.request_date);
  let nextAction,owner,nextDate=null;
  if(openAlerts.length){const priority=[...openAlerts].sort((a,b)=>(a.priority==='critical'?-1:1)-(b.priority==='critical'?-1:1));nextAction=priority[0].title;owner='计划员';nextDate=openAlerts.map(a=>a.followup_due).filter(Boolean).sort()[0]||null;}
  else if(unmatchedReceipts.length){nextAction='收货记录无法唯一关联到订单行';owner='数据核对';}
  else if(shortClosed){nextAction=`少收 ${l.qty_closed_short} 已批准结案；实收 ${received} 件待质检`;owner='质检';}
  else if(complete){nextAction=qaPending?`已收齐；${qaPending} 件待质检放行`:'本行已收齐；后续结算单独跟踪';owner=qaPending?'质检':'—';}
  else if(pendingReceipt){nextAction=`到仓待入账 ${pendingReceipt} 件`+((delivered||0)<l.qty_ordered?`；未到仓 ${l.qty_ordered-(delivered||0)} 件`:'');owner='仓库';}
  else if(late){nextAction='承诺到货日已过，核实实际到仓 / 收货';owner='待核实';}
  else if(confirmation==='awaiting'){nextAction='等待供应商完整确认';owner='等待供应商';}
  else if(partial){nextAction=`剩余 ${l.qty_ordered-received} 件待收货`;owner='跟踪余量';}
  else if(delivered>0||l.delivered_date){nextAction='已有到仓记录，等待正式收货';owner='仓库';nextDate=null;}
  else{nextAction=l.qty_shipped>0?'等待到仓与收货证据':'等待发运 / 到仓证据';owner='等待履约';}
  return {...l,exceptions:ex,held_qty:heldQty,exception_status:ex.map(e=>e.status),fulfillment_status:fulfillmentStatus,fulfillment_events:evidence,qa_pending_qty:qaPending,in_transit_qty:inTransit,pending_receipt_qty:pendingReceipt,confirmed_eta:eta,confirmation,confirmation_recorded_on:confirmation!=='awaiting'?l.last_supplier_touch:null,legs,receipts:gr,unmatched_receipt_count:unmatchedReceipts.length,received_qty:received,remaining_qty:Math.max(0,l.qty_ordered-received-(l.qty_closed_short||0)),last_receipt_date:lastReceipt,delivered_qty:delivered,arrival_status:arrivalStatus,receipt_status:receiptStatus,late,changed,missed_request:missedRequest,change_days:changed?daysBetween(l.original_promise,eta):0,open_alerts:openAlerts,related_alerts:relatedAlerts,documents:sourceDocs,next_action:nextAction,owner,next_date:nextDate};
 });
 return {today,lines,summary:{exceptions:lines.filter(l=>l.exceptions.length).length,short_closed:lines.filter(l=>l.receipt_status==='short_closed').length,orders:new Set(lines.map(l=>l.po_id)).size,lines:lines.length,awaiting:lines.filter(l=>l.confirmation==='awaiting').length,attention:lines.filter(l=>l.open_alerts.length||l.unmatched_receipt_count).length,changed:lines.filter(l=>l.changed).length,overdue:lines.filter(l=>l.late).length,received:lines.filter(l=>l.receipt_status==='received').length,transit:lines.filter(l=>l.in_transit_qty>0).length,partial_arrival:lines.filter(l=>l.arrival_status==='partial_delivery').length,partial_receipt:lines.filter(l=>l.receipt_status==='partial_receipt').length,pending_gr:lines.filter(l=>l.pending_receipt_qty>0).length},suppliers:q.all('SELECT id,name FROM suppliers ORDER BY name')};
}
export function filterTrackingLines(lines,{query='',supplier='',status='all'}={}){
 const term=query.trim().toLowerCase();
 return lines.filter(l=>(!term||[l.po_id,l.sku,l.item_name,l.supplier_name].some(v=>String(v||'').toLowerCase().includes(term)))&&(!supplier||l.supplier_id===supplier)&&(status==='all'||status==='exceptions'&&l.exceptions?.length||status==='short_closed'&&l.receipt_status==='short_closed'||status==='awaiting'&&l.confirmation==='awaiting'||status==='attention'&&(l.open_alerts.length>0||l.unmatched_receipt_count>0)||status==='changed'&&l.changed||status==='overdue'&&l.late||status==='received'&&l.receipt_status==='received'||status==='transit'&&l.in_transit_qty>0||status==='partial_arrival'&&l.arrival_status==='partial_delivery'||status==='partial_receipt'&&l.receipt_status==='partial_receipt'||status==='pending_gr'&&l.pending_receipt_qty>0));
}
