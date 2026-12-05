// One relationship between planned legs and actual shipments; line ETA is derived.
import {q,simDate,audit} from './db.js';
export function planRows(line){
 return q.all('SELECT * FROM delivery_schedules WHERE po_line_id=? ORDER BY leg,id',line.id);
}
export function plannedLegs(line){
 return planRows(line).map(s=>{
  const shipments=q.all('SELECT shipment_id FROM shipment_allocations WHERE schedule_id=? AND po_line_id=?',s.id,line.id).map(x=>x.shipment_id);
  const events=q.all('SELECT * FROM fulfillment_events WHERE po_line_id=?',line.id).filter(e=>shipments.includes(e.shipment_id));
  const ex=q.all("SELECT * FROM fulfillment_exceptions WHERE po_line_id=? AND kind IN ('short','over')",line.id).filter(e=>shipments.includes(e.shipment_id));
  const sum=k=>events.filter(e=>e.kind===k).reduce((n,e)=>n+e.qty,0);
  const closed=ex.filter(e=>e.status==='short_closed').reduce((n,e)=>n+e.difference_qty,0),over=sum('approved_over_receipt');
  const arrived=sum('arrival')+over,received=sum('receipt')+over,remaining=Math.max(0,s.qty+over-received-closed),arrivalRemaining=Math.max(0,s.qty+over-arrived-closed);
  return {...s,shipments,shipped_qty:sum('dispatch'),arrived_qty:arrived,received_qty:received,closed_short_qty:closed,approved_over_qty:over,remaining_qty:remaining,arrival_remaining:arrivalRemaining,late:!!(s.arrival_date&&s.arrival_date<simDate()&&arrivalRemaining>0),status:remaining===0?(closed?'short_closed':'received'):received>0?'partial_receipt':arrived>0?'awaiting_receipt':sum('dispatch')>0?'in_transit':'awaiting_dispatch'};
 });
}
export function syncPlanSummary(lineId){
 const row=q.get('SELECT MAX(arrival_date) AS eta FROM delivery_schedules WHERE po_line_id=?',lineId);
 if(row?.eta)q.run('UPDATE po_lines SET promise_date=? WHERE id=?',row.eta,lineId);
}
export function linkShipment(line,x){
 const legs=plannedLegs(line);if(!legs.length){if(x.schedule_leg)throw Error('该行没有分批计划，不能指定交付批次。');return null;}
 const bound=q.get('SELECT schedule_id FROM shipment_allocations WHERE po_line_id=? AND shipment_id=?',line.id,x.shipment_id);
 if(bound){const s=legs.find(s=>s.id===bound.schedule_id);if(!s||x.schedule_leg&&s.leg!==x.schedule_leg)throw Error('发运批次已绑定其他交付批次。');if(x.kind==='dispatch'&&s.shipped_qty+x.qty>s.qty)throw Error('发货量超过本交付批次确认量。');return s;}
 if(x.kind!=='dispatch')throw Error('本发运批次尚未关联交付计划；请先核对发货凭据。');
 const candidates=legs.filter(s=>(!x.schedule_leg||s.leg===x.schedule_leg)&&s.qty-s.shipped_qty>=x.qty);
 if(candidates.length!==1)throw Error('无法唯一匹配交付批次，请在凭据中指定正确的交付批次。');
 const s=candidates[0];q.run('INSERT INTO shipment_allocations(po_line_id,shipment_id,schedule_id) VALUES(?,?,?)',line.id,x.shipment_id,s.id);return s;
}
export function planFingerprint(line){return JSON.stringify({qty:line.qty_ordered,price:line.purch_price,currency:line.purch_currency,legs:plannedLegs(line).map(s=>[s.id,s.qty,s.ship_date,s.arrival_date,s.shipped_qty,s.arrived_qty,s.received_qty,s.closed_short_qty,s.approved_over_qty])});}
// Existing histories: only link when quantity capacity identifies one leg. Never guess by date.
export function reconcileSavedPlans(){
 for(const s of q.all('SELECT * FROM delivery_schedules WHERE po_line_id IS NULL')){
  const ls=q.all('SELECT id FROM po_lines WHERE po_id=? AND sku=?',s.po_id,s.sku);if(ls.length===1)q.run('UPDATE delivery_schedules SET po_line_id=? WHERE id=?',ls[0].id,s.id);
 }
 for(const l of q.all('SELECT * FROM po_lines WHERE id IN (SELECT po_line_id FROM delivery_schedules WHERE po_line_id IS NOT NULL)')){
  q.run('UPDATE delivery_schedules SET original_arrival_date=COALESCE(original_arrival_date,arrival_date) WHERE po_line_id=?',l.id);
  const groups=q.all("SELECT shipment_id,SUM(qty) AS qty,MIN(occurred_on) AS day FROM fulfillment_events WHERE po_line_id=? AND kind='dispatch' GROUP BY shipment_id ORDER BY day,shipment_id",l.id);
  for(const x of groups){if(q.get('SELECT schedule_id FROM shipment_allocations WHERE po_line_id=? AND shipment_id=?',l.id,x.shipment_id))continue;
   const options=plannedLegs(l).filter(s=>s.qty-s.shipped_qty>=x.qty);
   if(options.length===1)q.run('INSERT INTO shipment_allocations(po_line_id,shipment_id,schedule_id) VALUES(?,?,?)',l.id,x.shipment_id,options[0].id);
  }
  const eta=planRows(l).map(s=>s.arrival_date).sort().at(-1);
  if(eta&&eta!==l.promise_date){syncPlanSummary(l.id);audit('Metis · plan reconciliation','plan:summary',`${l.po_id}/${l.sku} 总 ETA 按分批计划校正为 ${eta}；凭据与历史快照保留。`);}
 }
}
