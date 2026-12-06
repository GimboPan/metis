// All native email decisions and approval executors share these functions.
import {q,simDate,daysBetween,addAlert,audit,event,getSetting} from './db.js';
import {resolveRef} from './resolve.js';
import {plannedLegs,planRows,planFingerprint,syncPlanSummary} from './delivery-plan.js';
import {atpBatches} from './erp.js';
const valid=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const money=n=>Math.round(n*100)/100;
const active="('open','snoozed','in_progress')";
function guard(line,p,{inTransit=false}={}){
 if(!line||!['ordered','confirmed'].includes(line.status))throw Error('订单行已关闭，请重新核对。');
 if(line.qty_ordered!==p.expected_qty||line.purch_price!==p.expected_price||line.promise_date!==p.expected_date)throw Error('审批依据已变化，请重新处理供应商回复。');
 if(line.qty_received||line.qty_shipped&&!inTransit)throw Error('订单已有发运或收货，须核对剩余数量。');
}
const evidence=(line,doc)=>({line_id:line.id,po_id:line.po_id,sku:line.sku,expected_qty:line.qty_ordered,expected_price:line.purch_price,expected_date:line.promise_date,document_id:doc});
function alert(x,po,line,title,detail,type='acknowledge',payload={},critical=false){return addAlert({priority:critical?'critical':'medium',title,detail,source:'Supplier message',recommendation:type==='acknowledge'?'记录跟进，获得明确证据后再处理。':'检查来源和影响后，批准或拒绝这次模拟更新。',action:{type,payload:{... (line?evidence(line,x.document_id):{po_id:po?.id,document_id:x.document_id}),...payload}}});}
export function demandImpact(line,date){
 const available=atpBatches(line.sku).reduce((s,b)=>s+b.ATP,0);
 const demands=q.all("SELECT so_id,qty,requested_date FROM so_lines WHERE sku=? AND status='open'",line.sku);
 const total=demands.reduce((s,d)=>s+d.qty,0);
 const risky=demands.filter(d=>d.requested_date&&date>d.requested_date&&available<total);
 return {available,demands:risky,detail:risky.map(d=>`${d.so_id} 需求 ${d.qty}，ATP ${available}；需求日 ${d.requested_date}，到货晚 ${daysBetween(d.requested_date,date)} 天`).join('；')};
}
function pendingPrice(line){return q.all(`SELECT * FROM alerts WHERE action_type='approve_supplier_price' AND status IN ${active}`).some(a=>JSON.parse(a.action_payload).line_id===line.id);}
function closeDateFollowups(line,doc){
 for(const a of q.all(`SELECT * FROM alerts WHERE action_type='acknowledge' AND status IN ${active}`)){
  const p=JSON.parse(a.action_payload||'{}');
  if(p.line_id===line.id&&p.followup_kind==='missing_eta'){
   q.run("UPDATE alerts SET status='done',resolved_at=?,resolution_kind='evidence_received',resolution=? WHERE id=?",simDate(),`到货日期已由 ${doc} 提供并记录。`,a.id);
   audit('supplier evidence','followup:evidence',`${a.id} closed by ${doc}`);
  }
 }
}
function writeArrival(line,p,auto){
 q.run("UPDATE po_lines SET qty_confirmed=?,promise_date=?,status='confirmed',last_supplier_touch=? WHERE id=?",p.qty,p.arrival_date,simDate(),line.id);
 if(p.ship_date)q.run('UPDATE po_lines SET ship_date=? WHERE id=?',p.ship_date,line.id);
 event(line.id,'date_change',auto,`${p.document_id}: ETA ${p.arrival_date}; ETD ${p.ship_date||'unknown'}`);
 closeDateFollowups(line,p.document_id);
}
function remainingFingerprint(line){return JSON.stringify([line.qty_ordered,line.qty_confirmed,line.qty_shipped,line.qty_received,line.qty_delivered,line.qty_closed_short,line.qty_approved_over,line.promise_date,line.purch_price]);}
function proposeRemainder(x,po,line,entries,out){
 const legs=plannedLegs(line),updates=[],used=new Set();
 const fail=detail=>out.alerts.push(alert(x,po,line,`${po.id} 剩余批次需核对`,detail));
 if(pendingPrice(line)){fail('先处理待审价格，再核对剩余交付计划。');return;}
 if(entries.some(e=>e.schedule_leg!=null&&(!Number.isSafeInteger(e.schedule_leg)||e.schedule_leg<1)||!Number.isSafeInteger(e.qty)||e.qty<=0||!valid(e.arrival_date)||e.ship_date&&(!valid(e.ship_date)||e.ship_date>e.arrival_date)||e.unit_price!=null&&(money(e.unit_price)!==money(line.purch_price)||e.currency!==line.purch_currency))){fail('请提供剩余数量、明确 ETA 和一致价格；价格变化需单独核对。');return;}
 for(const e of entries){
  if(legs.length){
   const candidates=legs.filter(s=>s.arrival_remaining>0&&s.arrival_remaining===e.qty&&(!e.schedule_leg||e.schedule_leg===s.leg));
   if(candidates.length!==1||used.has(candidates[0]?.id)){fail('请按尚未到仓的批次提供剩余数量与 ETA，例如 SX-FR20 leg 2 qty 150 ETA 2026-07-12。整行回复不能覆盖分批计划。');return;}
   const leg=candidates[0];used.add(leg.id);
   if(leg.shipped_qty&&e.ship_date&&e.ship_date!==leg.ship_date){fail('该批已发运；改期不能重写已接受的 ETD，请仅提供新 ETA。');return;}
   const actual=q.get("SELECT MAX(occurred_on) AS day FROM fulfillment_events WHERE po_line_id=? AND kind='dispatch' AND shipment_id IN (SELECT shipment_id FROM shipment_allocations WHERE schedule_id=?)",line.id,leg.id)?.day;
   if(e.arrival_date<(actual||e.ship_date||leg.ship_date||'0000')){fail('新 ETA 不能早于本批发货日期。');return;}
   updates.push({...e,schedule_id:leg.id,leg:leg.leg,previous_eta:leg.arrival_date});
  }else{
   const remaining=line.qty_ordered-Math.max(line.qty_delivered||0,line.qty_received||0)-(line.qty_closed_short||0);
   if(entries.length!==1||e.qty!==remaining||remaining<=0||e.schedule_leg){fail(`请提供尚未到仓的余量 ${remaining} 件，已到仓和收货部分保留。`);return;}
   const actual=q.get("SELECT MAX(occurred_on) AS day FROM fulfillment_events WHERE po_line_id=? AND kind='dispatch'",line.id)?.day;
   if(e.arrival_date<(actual||e.ship_date||line.ship_date||'0000')){fail('新 ETA 不能早于发货日期。');return;}
   updates.push({...e,previous_eta:line.promise_date});
  }
 }
 if(updates.every(e=>e.arrival_date===e.previous_eta&&(!e.ship_date||legs.find(s=>s.id===e.schedule_id)?.ship_date===e.ship_date))){out.notes.push('已接受的批次日期未变，保留原计划。');return;}
 const pending=q.all(`SELECT action_payload FROM alerts WHERE action_type='approve_remaining_arrival' AND status IN ${active}`).some(a=>JSON.parse(a.action_payload).line_id===line.id);
 if(pending){fail('已有余量改期待审；请先批准或拒绝，再提交新的批次日期。');return;}
 const impacts=updates.flatMap(e=>demandImpact(line,e.arrival_date).demands),impact={demands:impacts,detail:updates.map(e=>demandImpact(line,e.arrival_date).detail).filter(Boolean).join('；')};
 out.alerts.push(alert(x,po,line,`${po.id} 剩余批次改期待批准`,updates.map(e=>`${e.leg?'第 '+e.leg+' 批':'剩余'} ${e.qty} 件：ETA ${e.previous_eta} → ${e.arrival_date}`).join('；')+'。已到仓 / 已收货数量及其他批次保持原记录。'+impact.detail,'approve_remaining_arrival',{updates,schedule_id:updates.length===1?updates[0].schedule_id:null,plan_fingerprint:legs.length?planFingerprint(line):null,remainder_fingerprint:legs.length?null:remainingFingerprint(line),impact},!!impacts.length));
}
// Acceptance round 4. A message whose wording may change what a value means (ai.js VETO: a
// question, negation, withdrawal, condition, range, provisional or earlier value) gets a follow-up
// with NO proposed value. A change is written without a human only when every line of the newest
// message is in the closed format (ai.js autoWhitelist); anything else is a one-click approval
// showing what was read and from which sentence.
const closedFormat=x=>!!(x.whitelist?.ok&&!x.vetoed);
function proposeArrival(x,po,line,e,title,out,critical=false,impact=demandImpact(line,e.arrival_date)){
 const said=e.evidence?.length?` 原文：「${e.evidence.slice(0,2).join('」「')}」。`:'';
 out.alerts.push(alert(x,po,line,title,`读到：${e.qty} 件，ETA ${e.arrival_date}${e.ship_date?'，ETD '+e.ship_date:''}${e.ready_date&&!e.ship_date?'，备妥待提 '+e.ready_date+'（尚未发运，不记为发运日）':''}。${said}${impact.detail||''}核对原文后批准；批准前订单不变。`,'approve_supplier_arrival',{qty:e.qty,arrival_date:e.arrival_date,ship_date:e.ship_date||null,ready_date:e.ready_date||null,impact},critical));
}
export function processSupplierMessage(x, options={}){
 const out={autoCount:0,alerts:[],notes:[]};
 const po=q.get('SELECT * FROM purchase_orders WHERE id=?',x.po_number);
 if(x.issues?.length||!po){out.alerts.push(alert(x,po,null,'邮件需要核对',(!po?'无法匹配订单。 ':'')+(x.issues||[]).join(' ')));return out;}
 if(x.vetoed){out.alerts.push(alert(x,po,null,`${po.id} 回复需人工阅读`,`原文含${x.vetoed.reason}：「${x.vetoed.sentence}」。这类措辞可能改变日期、数量或价格的含义，Metis 不提出取值，订单未改动。`,'acknowledge',{followup_kind:'off_pattern'}));return out;}
 const open=q.all("SELECT * FROM po_lines WHERE po_id=? AND status IN ('ordered','confirmed')",po.id);
 if(x.confirm_all){
  // Explicit "as scheduled" means the original schedule, unless a price decision is pending.
  for(const line of open){if(pendingPrice(line)&&!options.priceApproved){out.alerts.push(alert(x,po,line,'涨价待决，暂不确认','请先处理待审价格。'));continue;}
   if(!valid(line.promise_date)){out.alerts.push(alert(x,po,line,'到货日期待补','订单没有可确认的日期。'));continue;}
   if(planRows(line).length){syncPlanSummary(line.id);out.notes.push('已有分批确认，保留每批日期及履约记录。');continue;}
   if(line.qty_received||line.qty_delivered){out.notes.push('已部分履约，完整确认不重写已有记录。');continue;}
   if(closedFormat(x)){writeArrival(line,{qty:line.qty_ordered,arrival_date:line.promise_date,document_id:x.document_id},true);out.autoCount++;continue;}
   proposeArrival(x,po,line,{qty:line.qty_ordered,arrival_date:line.promise_date,ship_date:null,evidence:x.confirm_evidence?[x.confirm_evidence]:[]},`${po.id} 整单按原计划确认待批准`,out);
  }return out;
 }
 const groups=new Map();
 for(const e of x.lines){const resolved=resolveRef(po.supplier_id,e.ref);if(!resolved.sku){out.alerts.push(alert(x,po,null,`物料 ${e.ref} 无法匹配`,'请确认供应商物料与内部 SKU 的对应关系。'));continue;}
  if(!groups.has(resolved.sku))groups.set(resolved.sku,[]);groups.get(resolved.sku).push(e);
 }
 for(const [sku,entries] of groups){
  const matches=open.filter(l=>l.sku===sku);
  if(matches.length!==1){out.alerts.push(alert(x,po,null,`${sku} 订单行不唯一`,'请提供明确订单行，未更新任何该物料订单行。'));continue;}
  const line=matches[0];
  if(planRows(line).length||line.qty_received||line.qty_delivered){proposeRemainder(x,po,line,entries,out);continue;}
  if(entries.some(e=>!Number.isSafeInteger(e.qty)||e.qty<=0)||entries.reduce((s,e)=>s+e.qty,0)!==line.qty_ordered){out.alerts.push(alert(x,po,line,`${po.id} 数量需核对`,'各批必须为正整数，合计必须等于原订购量。'));continue;}
  if(entries.some(e=>e.ship_date&&!valid(e.ship_date)||e.arrival_date&&!valid(e.arrival_date)||e.ready_date&&!valid(e.ready_date)||e.ship_date&&e.arrival_date&&e.ship_date>e.arrival_date)){out.alerts.push(alert(x,po,line,'发货 / 到货日期矛盾','到货不能早于发货；无有效日期不写入。'));continue;}
  const priced=entries.filter(e=>e.unit_price!=null);
  if(priced.some(e=>!Number.isFinite(e.unit_price)||e.unit_price<=0||e.currency!==line.purch_currency)||new Set(priced.map(e=>e.unit_price)).size>1){out.alerts.push(alert(x,po,line,'价格或币种需核对','新旧币种须一致，单价须有效且同一订单行的单价一致。'));continue;}
  const change=priced.find(e=>money(e.unit_price)!==money(line.purch_price));
  if(change){
   if(pendingPrice(line)&&!options.priceApproved){out.alerts.push(alert(x,po,line,'已有待审价格提案','先处理原价格提案，再提交后续变更。'));continue;}
   const increase=line.purch_price>0?(change.unit_price/line.purch_price-1)*100:null;
   const threshold=Number(getSetting('price_review_pct',5));
   const delta=money((change.unit_price-line.purch_price)*line.qty_ordered);
   out.alerts.push(alert(x,po,line,`${po.id} 价格变更待批准`,`${line.purch_currency} ${line.purch_price.toFixed(2)} → ${change.unit_price.toFixed(2)}；${increase==null?'无可比基价':increase.toFixed(1)+'%'}；订单金额变化 ${line.purch_currency} ${delta.toFixed(2)}。${increase>threshold?'超过 '+threshold+'% 升级门槛。':'本演示所有价格变更均需人工决定。'}批准前保留原价。`,'approve_supplier_price',{new_price:change.unit_price,currency:change.currency,delta,increase_pct:increase,entries,closed:closedFormat(x)},increase>threshold));continue;
  }
  if(pendingPrice(line)&&!options.priceApproved){out.alerts.push(alert(x,po,line,'涨价待决，暂不确认','本次交期信息不绕过待审价格。'));continue;}
  if(entries.some(e=>!e.arrival_date)){
   out.alerts.push(alert(x,po,line,`${po.id} 到货日期待补`,entries.map(e=>`${e.qty} 件：${e.ready_date&&!e.ship_date?`备妥待提 ${e.ready_date}（尚未发运）`:`ETD ${e.ship_date||'未提供'}`}，ETA ${e.arrival_date||'未提供'}`).join('；')+'。发货日、备妥日都不会写成到货日。'+(x.lead_time_only?'只给了标准提前期，没有日期。':''),'acknowledge',{followup_kind:'missing_eta',entries}));continue;
  }
  if(entries.length>1){
   if(entries.some(e=>e.schedule_leg!=null)&&(entries.some(e=>!Number.isSafeInteger(e.schedule_leg)||e.schedule_leg<1)||new Set(entries.map(e=>e.schedule_leg)).size!==entries.length)){out.alerts.push(alert(x,po,line,'分批编号需核对','请给每个批次提供唯一正整数编号，或全部不填。'));continue;}
   if(q.get('SELECT id FROM delivery_schedules WHERE po_line_id=?',line.id)){out.alerts.push(alert(x,po,line,'已有分批计划需核对','新回复不能直接覆盖已接受的分批。'));continue;}
   out.alerts.push(alert(x,po,line,`${po.id} 分批计划待批准`,entries.map(e=>`${e.qty} 件：ETD ${e.ship_date||'未提供'} → ETA ${e.arrival_date}`).join('；')+'。合计 '+line.qty_ordered+' 件，分别保存。','approve_delivery_schedule',{entries}));continue;
  }
  const e=entries[0],impact=demandImpact(line,e.arrival_date),slip=daysBetween(line.original_promise,e.arrival_date);
  if(slip>3||impact.demands.length)proposeArrival(x,po,line,e,`${po.id} 交期变更需判断（ETA ${line.promise_date} → ${e.arrival_date}，变化 ${slip} 天）`,out,impact.demands.length>0,impact);
  else if(closedFormat(x)){writeArrival(line,{...evidence(line,x.document_id),...e},true);out.autoCount++;audit('supplier rules','auto:arrival',`${x.document_id} ${po.id} ETA ${e.arrival_date}`);}
  else proposeArrival(x,po,line,e,`${po.id} 到货日期待批准`,out,false,impact);
 }
 return out;
}
export const supplierExecutors={
 approve_remaining_arrival(p){
  const line=q.get('SELECT * FROM po_lines WHERE id=?',p.line_id);
  if(!line||!['ordered','confirmed'].includes(line.status)||pendingPrice(line))throw Error('订单已关闭或存在待审价格，请重新核对余量。');
  if(p.plan_fingerprint?planFingerprint(line)!==p.plan_fingerprint:remainingFingerprint(line)!==p.remainder_fingerprint)throw Error('审批依据已变化，请重新提交剩余批次改期。');
  for(const e of p.updates){
   if(!valid(e.arrival_date))throw Error('新 ETA 无效。');
   if(e.schedule_id)q.run('UPDATE delivery_schedules SET arrival_date=?,ship_date=COALESCE(?,ship_date),source_document=? WHERE id=? AND po_line_id=?',e.arrival_date,e.ship_date,p.document_id,e.schedule_id,line.id);
   else q.run('UPDATE po_lines SET promise_date=? WHERE id=?',e.arrival_date,line.id);
  }
  syncPlanSummary(line.id);q.run('UPDATE po_lines SET last_supplier_touch=? WHERE id=?',simDate(),line.id);
  event(line.id,'remaining_eta_approved',false,`${p.document_id}: ${p.updates.map(e=>(e.leg?'第 '+e.leg+' 批 ':'余量 ')+e.qty+' @ '+e.arrival_date).join('; ')}`);
  if(p.impact?.demands.length)addAlert({priority:'critical',title:`${line.po_id} 客户影响仍需跟进`,source:'Planner follow-up',detail:p.impact.detail,action:{type:'acknowledge',payload:{line_id:line.id,po_id:line.po_id,followup_kind:'customer_impact'}}});
  return '剩余批次 ETA 已更新；总 ETA 已重新汇总，已收货与其他批次记录保留。';
 },
 approve_supplier_price(p){
  const line=q.get('SELECT * FROM po_lines WHERE id=?',p.line_id);guard(line,p);
  if(p.currency!==line.purch_currency||!Number.isFinite(p.new_price)||p.new_price<=0)throw Error('价格或币种无效。');
  q.run('UPDATE po_lines SET purch_price=? WHERE id=?',money(p.new_price),line.id);
  event(line.id,'price_approved',false,`${p.document_id}: ${p.currency} ${line.purch_price} → ${p.new_price}`);
  // Price approval is distinct from confirming an arrival; route any accompanying schedule again.
  const next=processSupplierMessage({schema_version:2,document_id:p.document_id,po_number:line.po_id,issues:[],whitelist:{ok:!!p.closed},lines:p.entries.map(e=>({...e,unit_price:p.new_price}))}, {priceApproved:true});
  return `${line.po_id} 采购价已批准为 ${p.currency} ${p.new_price.toFixed(2)}。交期独立处理。${next.alerts.length} 个后续事项。`;
 },
 approve_supplier_arrival(p){
  const line=q.get('SELECT * FROM po_lines WHERE id=?',p.line_id);guard(line,p,{inTransit:true});
  if(planRows(line).length)throw Error('已有分批计划，请按剩余批次重新提交改期。');
  if((line.qty_delivered||0)>0)throw Error('已有实际到仓证据，请核对剩余批次的交期。');
  if(pendingPrice(line))throw Error('仍有待审价格，暂不能批准交期或分批；请先处理价格并重新核对提案。');
  if(!valid(p.arrival_date)||p.ship_date&&(!valid(p.ship_date)||p.ship_date>p.arrival_date)||p.qty!==line.qty_ordered)throw Error('数量或日期无效。');
  writeArrival(line,p,false);
  if(p.impact?.demands.length)addAlert({priority:'critical',title:`${line.po_id} 客户影响仍需跟进`,source:'Planner follow-up',detail:p.impact.detail,recommendation:'记录加急、替代供应或客户沟通的决定；更新交期并未解决需求缺口。',action:{type:'acknowledge',payload:{line_id:line.id,po_id:line.po_id,followup_kind:'customer_impact',document_id:p.document_id}}});
  return `${line.po_id} ETA 已记录为 ${p.arrival_date}；客户承诺未修改。`;
 },
 approve_delivery_schedule(p){
  const line=q.get('SELECT * FROM po_lines WHERE id=?',p.line_id);guard(line,p);
  if(pendingPrice(line))throw Error('仍有待审价格，暂不能批准交期或分批；请先处理价格并重新核对提案。');
  if(q.get('SELECT id FROM delivery_schedules WHERE po_line_id=?',line.id))throw Error('已有交货计划，请重新核对。');
  if(p.entries.length<2||p.entries.some(e=>!Number.isSafeInteger(e.qty)||e.qty<=0||!valid(e.arrival_date)||e.ship_date&&(!valid(e.ship_date)||e.ship_date>e.arrival_date))||p.entries.reduce((n,e)=>n+e.qty,0)!==line.qty_ordered)throw Error('分批数量或日期无效。');
  for(const [i,e] of p.entries.entries())q.run('INSERT INTO delivery_schedules(po_id,po_line_id,sku,qty,ship_date,arrival_date,leg,source_document,original_arrival_date) VALUES(?,?,?,?,?,?,?,?,?)',line.po_id,line.id,line.sku,e.qty,e.ship_date,e.arrival_date,e.schedule_leg||i+1,p.document_id,e.arrival_date);
  // Summary ETA means final completion; individual legs carry each arrival.
  const completion=p.entries.map(e=>e.arrival_date).sort().at(-1);
  q.run("UPDATE po_lines SET qty_confirmed=qty_ordered,promise_date=?,delivery_remainder=1,status='confirmed',last_supplier_touch=? WHERE id=?",completion,simDate(),line.id);
  event(line.id,'schedule_approved',false,`${p.document_id}: ${p.entries.map(e=>e.qty+'@'+e.arrival_date).join('; ')}`);
  closeDateFollowups(line,p.document_id);
  return `${line.po_id} ${p.entries.length} 批计划已记录，订购总量 ${line.qty_ordered} 不变；最后一批 ETA ${completion}。`;
 }
};
