// Explicit synthetic dispatch / arrival / goods-receipt events. Never infer actuals from ETA.
import {q,simDate,audit,event} from './db.js';
import {linkShipment} from './delivery-plan.js';
import {syncOnHand} from './erp.js';
const kinds=new Set(['dispatch','arrival','receipt']);
export const fulfillmentLabels={dispatch:'已发货',arrival:'已到仓',receipt:'已收货',approved_over_receipt:'获批超收转入账'};
const validDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&!isNaN(Date.parse(d))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const ref=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
function normalized(x){
 if(!x||!kinds.has(x.kind)||!ref(x.id)||!ref(x.source_ref)||!ref(x.shipment_id)||!ref(x.po_id)||!ref(x.sku)||!ref(x.supplier_id))throw Error('履约单据缺少有效编号、类型或来源。');
 if(!Number.isSafeInteger(x.line_no)||x.line_no<1||!Number.isSafeInteger(x.qty)||x.qty<=0)throw Error('行号与数量必须是正整数。');
 if(!validDate(x.occurred_on)||x.occurred_on>simDate())throw Error('履约日期无效或晚于当前模拟日。');
 if(x.kind==='receipt'&&(!ref(x.batch_number)||!validDate(x.expiry_date)||x.expiry_date<x.occurred_on))throw Error('收货需要有效批次及未过期日期。');
 if(x.schedule_leg!=null&&(!Number.isSafeInteger(x.schedule_leg)||x.schedule_leg<1))throw Error('交付批次必须为正整数。');
 return {...(x.schedule_leg?{schedule_leg:x.schedule_leg}:{}),id:x.id,kind:x.kind,source_ref:x.source_ref,source_type:'metis_local_fulfillment',shipment_id:x.shipment_id,po_id:x.po_id,line_no:x.line_no,sku:x.sku,supplier_id:x.supplier_id,qty:x.qty,occurred_on:x.occurred_on,batch_number:x.kind==='receipt'?x.batch_number:null,expiry_date:x.kind==='receipt'?x.expiry_date:null};
}
// Caller owns transaction + persistence, so a multi-line document is all-or-nothing.
export function applyFulfillmentEvents(inputs){
 if(!Array.isArray(inputs)||!inputs.length||inputs.length>100)throw Error('每次需提交 1–100 条履约记录。');
 return inputs.map(input=>{
  const x=normalized(input),body=JSON.stringify(x),sameId=q.get('SELECT * FROM fulfillment_events WHERE id=?',x.id);
  if(sameId){if(sameId.body!==body)throw Error('同一履约事件编号的内容发生冲突。');return {id:x.id,duplicate:true};}
  const lines=q.all('SELECT pl.*,po.supplier_id,po.created_at AS sent_date FROM po_lines pl JOIN purchase_orders po ON po.id=pl.po_id WHERE pl.po_id=? AND pl.line_no=? AND pl.sku=?',x.po_id,x.line_no,x.sku);
  if(lines.length!==1||lines[0].supplier_id!==x.supplier_id)throw Error('PO、行号、物料或供应商无法唯一匹配。');
  const l=lines[0];if(x.occurred_on<l.sent_date)throw Error('履约日期早于 PO 发出日期。');
  const sameSource=q.get('SELECT * FROM fulfillment_events WHERE kind=? AND source_ref=? AND po_line_id=?',x.kind,x.source_ref,l.id);
  if(sameSource){const prior=JSON.parse(sameSource.body);prior.id=x.id;if(JSON.stringify(prior)!==body)throw Error('同一来源单据的数量或日期发生冲突。');return {id:sameSource.id,duplicate:true};}
  const shipmentEvents=q.all('SELECT * FROM fulfillment_events WHERE po_line_id=? AND shipment_id=?',l.id,x.shipment_id);
  const total=kind=>shipmentEvents.filter(e=>e.kind===kind).reduce((n,e)=>n+e.qty,0);
  const lastDate=kind=>shipmentEvents.filter(e=>e.kind===kind).map(e=>e.occurred_on).sort().at(-1);
  const globalLast=q.get('SELECT MAX(occurred_on) AS d FROM fulfillment_events WHERE po_line_id=?',l.id)?.d;
  if(globalLast&&x.occurred_on<globalLast)throw Error('本演示按发生顺序处理；请先核对倒序履约记录。');
  const leg=linkShipment(l,x);
  const pending=q.all("SELECT action_payload FROM alerts WHERE action_type LIKE 'approve_%' AND status IN ('open','snoozed')").some(a=>{const p=JSON.parse(a.action_payload||'{}');const same=p.line_id!=null?p.line_id===l.id:p.po_id===l.po_id&&(!p.sku||p.sku===l.sku);return same&&(!p.schedule_id||p.schedule_id===leg?.id)&&(!p.shipment_id||p.shipment_id===x.shipment_id);});
  if(q.get("SELECT id FROM fulfillment_exceptions WHERE po_line_id=? AND shipment_id=? AND status='short_closed'",l.id,x.shipment_id)||l.status==='short_closed')throw Error('采购行已有少收结案；迟到货物需重新审批，不能自动收货。');
  if(q.get('SELECT id FROM receiving_counts WHERE po_line_id=? AND shipment_id=? AND final_delivery=1',l.id,x.shipment_id))throw Error('本发运批次已最终点收；新证据需人工核对。');
  if(x.kind==='dispatch'){
   if(pending||l.qty_confirmed+(l.qty_approved_over||0)<l.qty_ordered)throw Error('请先完成该采购行的确认及待审变更。');
   if(l.qty_shipped+x.qty>l.qty_confirmed)throw Error('累计发货量超过已确认数量。');
   q.run('UPDATE po_lines SET qty_shipped=qty_shipped+? WHERE id=?',x.qty,l.id);
  }else if(x.kind==='arrival'){
   if(total('arrival')+x.qty>total('dispatch')||!lastDate('dispatch')||x.occurred_on<lastDate('dispatch'))throw Error('到仓数量或日期与本批发货记录不一致。');
   if((l.qty_delivered||0)+x.qty>l.qty_shipped+(l.qty_approved_over||0))throw Error('累计到仓量超过累计发货量。');
   q.run('UPDATE po_lines SET qty_delivered=COALESCE(qty_delivered,0)+?,delivered_date=? WHERE id=?',x.qty,x.occurred_on,l.id);
  }else{
   if(total('receipt')+x.qty>total('arrival')||!lastDate('arrival')||x.occurred_on<lastDate('arrival'))throw Error('收货数量或日期与本批到仓记录不一致。');
   if(l.qty_received+x.qty>l.qty_ordered)throw Error('累计收货量超过订单数量。');
   postReceipt(l,x);
  }
  q.run('INSERT INTO fulfillment_events(id,kind,source_ref,shipment_id,po_line_id,qty,occurred_on,body) VALUES(?,?,?,?,?,?,?,?)',x.id,x.kind,x.source_ref,x.shipment_id,l.id,x.qty,x.occurred_on,body);
  event(l.id,'fulfillment:'+x.kind,true,`${x.source_ref} · ${x.shipment_id} · ${x.qty}`);
  audit('Aotea synthetic document','fulfillment:'+x.kind,`${x.po_id} / ${x.line_no} ${x.sku} · ${fulfillmentLabels[x.kind]} ${x.qty} · ${x.occurred_on} · ${x.source_ref}`);
  return {id:x.id,duplicate:false,po_line_id:l.id,kind:x.kind,qty:x.qty};
 });
}

// Shared posting primitive. Caller validates receipt capacity or an approved overage, inside a transaction.
export function postReceipt(l,x){
 q.run('INSERT INTO product_receipts(grn,receipt_date,po_id,shipment_id,sku,received_qty,good_qty,batch_number,expiry_date,location,po_line_id) VALUES(?,?,?,?,?,?,0,?,?,?,?)',x.source_ref,x.occurred_on,l.po_id,x.shipment_id,l.sku,x.qty,x.batch_number,x.expiry_date,'Auckland-QA',l.id);
 q.run("INSERT INTO inventory_batches(sku,batch_number,expiry_date,physical_qty,reserved,qa_status,location,note) VALUES(?,?,?,?,0,'Quarantine','Auckland-QA',?)",l.sku,x.batch_number,x.expiry_date,x.qty,'Metis 收货凭据；待质检，未放行');
 q.run("INSERT INTO quality_orders(qo,grn,sku,batch_number,qty,status) VALUES(?,?,?,?,?,'Open')",'QA-'+x.id,x.source_ref,l.sku,x.batch_number,x.qty);
 q.run("UPDATE po_lines SET qty_received=qty_received+?,status=CASE WHEN qty_received+?>=qty_ordered THEN 'received' WHEN qty_received+?+COALESCE(qty_closed_short,0)>=qty_ordered THEN 'short_closed' ELSE status END WHERE id=?",x.qty,x.qty,x.qty,l.id);
 q.run('UPDATE skus SET on_order=MAX(0,on_order-?) WHERE sku=?',x.qty,l.sku);syncOnHand(l.sku);
 syncPurchaseStatus(l.po_id);
}
export function syncPurchaseStatus(po){
 const rows=q.all('SELECT * FROM po_lines WHERE po_id=?',po);
 if(rows.every(l=>l.qty_received>=l.qty_ordered))q.run("UPDATE purchase_orders SET status='received' WHERE id=?",po);
 else if(rows.every(l=>l.qty_received+(l.qty_closed_short||0)>=l.qty_ordered))q.run("UPDATE purchase_orders SET status='closed_short' WHERE id=?",po);
}
