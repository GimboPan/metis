import {batchStages,batchSkus} from './lib/batch-demo.js';
import {exceptionStages} from './lib/exception-demo.js';
import {Engine} from './engine.js';
import {fulfillmentStages} from './lib/fulfillment-cases.js';
import {fulfillmentLabels} from './lib/fulfillment.js';
import {filterTrackingLines} from './lib/tracking.js';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let filters={query:'',supplier:'',status:'all'},expanded=null,historyStep=null,fulfillmentBusy=false;
const date=d=>d||'未提供';
const names={awaiting:'待确认',partial:'部分确认',confirmed:'已确认',confirmed_with_overage:'确认＋超收获批'};
const fulfillmentNames={awaiting_confirmation:'待供应商确认',awaiting_dispatch:'待发运',in_transit:'在途',partial_arrival:'部分到仓',awaiting_receipt:'到仓待收货',partial_receipt:'部分收货',received:'已收齐',short_closed:'少收结案'};
const statusFilters=[['all','全部'],['exceptions','异常记录'],['short_closed','少收结案'],['awaiting','待确认'],['attention','待人工处理'],['changed','承诺延期'],['overdue','已过 ETA'],['transit','在途'],['partial_arrival','部分到仓'],['partial_receipt','部分收货'],['pending_gr','到仓待入账'],['received','已收齐']];
const exceptionNames={pending:'待人工审批',short_closed:'少收结案',recovery_pending:'少收待追补',over_accepted:'超收已批准',return_pending:'超收待退货',monitoring:'已过 ETA · 待核实',revised_eta:'新 ETA 已记录 · 待到仓',arrived:'延期到货已完成',closed_short:'到仓与取消余量已核销'};
const exceptionLabel=e=>(e.kind==='short'?'少收 '+e.difference_qty:e.kind==='over'?'超收 '+e.difference_qty:'到货延误')+' · '+(exceptionNames[e.status]||e.status);
function detail(l){
 const events=l.related_alerts.map(a=>`<li><strong>${esc(a.title)}</strong><span>${a.status==='done'?'已处理':a.status==='dismissed'?'已关闭':a.status==='in_progress'?'处理中':'待处理'}${a.followup_due?' · 下次复核 '+esc(a.followup_due):''}</span><p>${esc(a.followup_note||a.resolution||a.detail)}</p></li>`).join('');
 return `<div class="line-detail"><div class="detail-heading"><h3>${esc(l.po_id)} / 行 ${l.line_no} · ${esc(l.sku)}</h3><button class="btn secondary" data-close-line="${l.id}">收起详情</button></div><div class="detail-columns"><section><h4>订单与日期依据</h4><dl><dt>供应商</dt><dd>${esc(l.supplier_name)}</dd><dt>PO 发出日期</dt><dd>${date(l.sent_date)}</dd><dt>请求到货日 · Request date</dt><dd>${date(l.request_date)}</dd><dt>原到货计划</dt><dd>${date(l.original_promise)}</dd><dt>当前承诺 ETA</dt><dd>${date(l.confirmed_eta)}${l.changed?' · 比原计划晚 '+l.change_days+' 天':''}</dd><dt>确认记录日</dt><dd>${date(l.confirmation_recorded_on)}</dd><dt>当前采购单价</dt><dd>${esc(l.purch_currency)} ${Number(l.purch_price||0).toFixed(2)}</dd></dl><p class="field-note">请求日由采购方提出；承诺 ETA 由供应商确认。确认记录日是系统中最后一次确认记录的日期。</p></section><section><h4>发运与收货</h4>${l.legs.length?`<ol class="leg-list">${l.legs.map(s=>`<li><strong>第 ${s.leg} 批 · ${s.qty} 件${s.approved_over_qty?' ＋增购 '+s.approved_over_qty:''}</strong><span>ETD ${date(s.ship_date)}<br>ETA ${date(s.arrival_date)}${s.original_arrival_date&&s.original_arrival_date!==s.arrival_date?'<br>原批次 ETA '+s.original_arrival_date:''}</span>${s.received_qty!=null?`<span>已发 ${s.shipped_qty} · 到仓 ${s.arrived_qty} · 已收 ${s.received_qty}<br>待收 ${s.remaining_qty}${s.closed_short_qty?' · 本批取消 '+s.closed_short_qty:''}<br><strong class="${s.late?'warning-text':'status-text'}">${s.late?'本批已过 ETA':fulfillmentNames[s.status]||s.status}</strong></span>`:''}</li>`).join('')}</ol>`:`<dl><dt>预计发货 ETD</dt><dd>${date(l.ship_date)}</dd><dt>已发运数量</dt><dd>${l.qty_shipped||0} 件${l.qty_shipped?'':' · 未记录发运'}</dd></dl>`}<dl><dt>实际到仓数量</dt><dd>${l.delivered_qty==null?'未记录':l.delivered_qty+' 件'}</dd><dt>最近到仓日期</dt><dd>${l.delivered_date||'未记录'}</dd><dt>累计已发货 / 在途</dt><dd>${l.qty_shipped||0} / ${l.in_transit_qty||0} 件</dd><dt>正式收货</dt><dd>${l.received_qty} / ${l.qty_ordered} 件 · 剩余 ${l.remaining_qty} 件</dd><dt>最近收货日期</dt><dd>${l.last_receipt_date||'未记录'}</dd></dl><p class="field-note">履约状态：${fulfillmentNames[l.fulfillment_status]}${l.qa_pending_qty?' · '+l.qa_pending_qty+' 件待质检放行':''}</p>${l.receipts.map(r=>`<p class="field-note">收货单 ${esc(r.grn||r.id)} · ${esc(r.receipt_date)} · ${r.received_qty} 件${r.batch_number?' · 批次 '+esc(r.batch_number):''}</p>`).join('')}${l.fulfillment_events?.length?`<details class="source-evidence"><summary>查看 ${l.fulfillment_events.length} 条履约证据</summary><ul class="fulfillment-events">${l.fulfillment_events.map(e=>`<li><strong>${e.occurred_on} · ${fulfillmentLabels[e.kind]} ${e.qty}</strong><span>${esc(e.shipment_id)}</span><small>${esc(e.source_ref)}</small></li>`).join('')}</ul></details>`:''}<p class="field-note">预计到货不代表实际到仓；仓库收货也不代表质检放行。无交付证据时保留“未记录”。</p></section><section><h4>下一步与处理记录</h4>${(l.exceptions||[]).map(e=>`<p class="exception-label">${esc(exceptionLabel(e))}</p><p class="field-note">${esc(e.source_ref)} · ${esc(e.resolution||"等待人工决定；订单保留当前批准数量。")}</p>`).join('')}<p class="next-action">${esc(l.next_action)}</p><p class="field-note">${esc(l.owner)}${l.next_date?' · 下次复核 '+esc(l.next_date):''}</p>${events?`<ul class="line-events">${events}</ul>`:'<p class="field-note">当前没有关联的人工事项。</p>'}${l.documents.length?`<details class="source-evidence"><summary>查看 ${l.documents.length} 封已处理来源邮件</summary>${l.documents.map(d=>`<p>${esc(d.id)}</p><pre>${esc(d.body)}</pre>`).join('')}</details>`:'<p class="field-note">数据依据：当前分支的初始订单。</p>'}</section></div></div>`;
}
function renderRow(l){
 const eta=l.confirmed_eta?`${l.confirmed_eta}${l.legs.length?'<small>最后一批到货</small>':''}${l.changed?`<small class="warning-text">比原计划晚 ${l.change_days} 天</small>`:''}${l.late?`<small class="warning-text">${l.legs.some(s=>s.late)?l.legs.filter(s=>s.late).map(s=>'第 '+s.leg+' 批逾期').join('、'):'ETA 已过 · 待核实'}</small>`:''}`:`<span class="muted">待确认</span><small>原计划 ${date(l.original_promise)}</small>`;
 const arrival=l.delivered_qty!=null?`到仓 ${l.delivered_qty} 件`:l.delivered_date?'到仓日期已记录':l.received_qty?'已有收货记录':'到仓未记录';
 return `<tr class="po-row ${expanded===l.id?'selected-row':''}"><td data-label="PO / 行"><button class="po-link" id="line-toggle-${l.id}" data-line="${l.id}" aria-expanded="${expanded===l.id}" aria-controls="line-detail-${l.id}">${esc(l.po_id)}</button><small>行 ${l.line_no} · ${expanded===l.id?'收起详情':'查看详情'}</small></td><td data-label="Item / 供应商"><strong>${esc(l.sku)}</strong><small>${esc(l.item_name)}</small><small>${esc(l.supplier_name)}</small></td><td data-label="Qty"><strong>${l.qty_ordered}</strong><small>确认 ${l.qty_confirmed}</small><small>已发 ${l.qty_shipped||0}</small><small>待收 ${l.remaining_qty}</small>${l.qty_closed_short?`<small>已取消余量 ${l.qty_closed_short}</small>`:''}${l.qty_approved_over?`<small>原订购 ${l.original_order_qty} · 增购 ${l.qty_approved_over}</small>`:''}</td><td data-label="Request date">${date(l.request_date)}</td><td data-label="Supply confirmation"><span class="status-text ${l.confirmation==='awaiting'?'pending-text':''}">${names[l.confirmation]}</span><small>${l.qty_confirmed} / ${l.qty_ordered}</small>${l.qty_approved_over?`<small>另有超收批准 ${l.qty_approved_over}</small>`:''}</td><td data-label="确认记录日">${date(l.confirmation_recorded_on)}</td><td data-label="预计发货 ETD">${l.legs.length?l.legs.map(s=>`<span class="compact-leg">${s.ship_date||'未提供'}<small>${s.qty} 件</small></span>`).join(''):date(l.ship_date)}</td><td data-label="承诺到货 ETA">${eta}</td><td data-label="Delivered / 收货"><span class="${l.receipt_status==='received'?'status-text':''}">${fulfillmentNames[l.fulfillment_status]}</span><small>${arrival}</small><small>收货 ${l.received_qty} / ${l.qty_ordered}</small>${l.held_qty?`<small class="warning-text">另代管 ${l.held_qty} · 未入采购库存</small>`:''}${(l.exceptions||[]).map(e=>`<small class="exception-label">${esc(exceptionLabel(e))}</small>`).join('')}${l.last_receipt_date?`<small>${l.last_receipt_date}</small>`:''}</td><td data-label="下一步"><span class="${l.open_alerts.length?'warning-text':''}">${esc(l.next_action)}</span>${l.next_date?`<small>复核 ${l.next_date}</small>`:''}</td></tr><tr class="detail-row" id="line-detail-${l.id}" ${expanded!==l.id?'hidden':''}><td colspan="10">${expanded===l.id?detail(l):''}</td></tr>`;
}
export function renderTracking(){
 const bulk=Engine.demoMode()==='simulation',ex=Engine.demoMode()==='exceptions',batch=Engine.demoMode()==='batches',live=Engine.tracking(),demo=batch?Engine.batchDemo():ex?Engine.exceptionDemo():Engine.fulfillmentDemo();
 if(historyStep!==null&&!demo.history.some(h=>(ex||batch?h.id:h.step)===historyStep))historyStep=null;
 const board=historyStep===null?live:batch?Engine.batchSnapshot(historyStep):ex?Engine.exceptionSnapshot(historyStep):Engine.trackingAtStep(historyStep),visible=filterTrackingLines(board.lines,filters);
 $('batchPanel').hidden=!batch;$('normalFulfillment').hidden=ex||bulk||batch;$('exceptionPanel').hidden=!ex;$('mailDemoLink').hidden=ex||bulk||batch;
 document.querySelectorAll('[data-demo-mode]').forEach(b=>{b.setAttribute('aria-pressed',String(b.dataset.demoMode===Engine.demoMode()));b.disabled=fulfillmentBusy;});
 $('modeNote').textContent=batch?'分批复验 · 独立保存，可逐步回看':bulk?'原有大规模模拟与试点数据；Aotea 分支独立保存':ex?'异常分支 · 正常履约记录保留':'正常分支 · 异常演练单独保存';
 if(batch)renderBatches(demo,live,board);else if(ex)renderExceptions(demo,live,board);else if(!bulk)renderFulfillment(demo,live);
 $('operationsMount').hidden=historyStep!==null;
 $('trackingSummary').textContent=`${board.summary.orders} 张 PO · ${board.summary.lines} 条采购行 · ${historyStep===null?'模拟日':'历史快照'} ${board.today}`;
 $('trackingFilters').innerHTML=statusFilters.map(([key,label])=>`<button data-status="${key}" aria-pressed="${filters.status===key}">${label}<span>${key==='all'?board.summary.lines:(board.summary[key]??0)}</span></button>`).join('');
 const supplierOptions='<option value="">全部供应商</option>'+board.suppliers.map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
 if($('supplierFilter').innerHTML!==supplierOptions){$('supplierFilter').innerHTML=supplierOptions;$('supplierFilter').value=filters.supplier;}
 $('trackingCount').textContent=`显示 ${visible.length} / ${board.lines.length} 条采购行`;
 $('trackingRows').innerHTML=visible.map(renderRow).join('');
 $('trackingEmpty').hidden=visible.length>0;
 $('trackingTable').hidden=visible.length===0;
 $('historyBanner').hidden=historyStep===null;
 $('historyBanner').textContent=historyStep===null?'':`正在回看${batch?'分批快照':ex?'异常快照':'步骤'} ${historyStep} · ${board.today}。下方表格、筛选与详情来自当时快照；当前订单未回退。`;
 $('trackingDataNote').textContent=`${board.lines.filter(l=>!l.request_date).length} 条采购行未提供请求到货日；${board.lines.filter(l=>!l.delivered_date&&l.delivered_qty==null&&!l.received_qty).length} 条未记录实际到仓或收货。${historyStep===null?'所有状态读取同一份 Metis 本地模拟数据。':'此页展示该步骤保存的模拟快照。'}`;
}
function renderFulfillment(demo,live){
 const n=historyStep===null?demo.done:historyStep,shown=n?fulfillmentStages[n-1]:null;
 $('fulfillmentProgress').textContent=`${demo.done} / ${demo.total} 已执行`;
 $('fulfillmentStageTitle').textContent=shown?`${historyStep===null?'已执行':'回看'}第 ${n} 步 · ${shown.title}`:'从已确认订单开始';
 $('fulfillmentNarration').textContent=shown?`${shown.date} · ${shown.note}`:'按实际业务顺序录入模拟单据：发货 → 到仓 → 仓库收货。共 17 步，覆盖全部 8 条采购行。';
 const ready=live.lines.every(l=>l.confirmation==='confirmed');
 const b=$('nextFulfillment');b.textContent=demo.next?'下一步：'+demo.next.title:'本轮履约演示已完成';b.disabled=fulfillmentBusy||historyStep!==null||!demo.next||!ready;
 $('fulfillmentHint').textContent=historyStep!==null?'回看不会改变订单。返回当前结果后可继续执行。':!ready?'请先到“Aotea 讲解”完成邮件确认与审批。':demo.next?`${demo.next.date} · 本步处理 ${demo.next.events.length} 条模拟记录。`:'8 条采购行的发货、到仓与收货记录已保存，可回看任一步。';
 $('fulfillmentHistory').innerHTML='<option value="live">当前实时结果</option>'+demo.history.map(h=>`<option value="${h.step}">${h.step} · ${h.sim_date} · ${esc(h.title)}</option>`).join('');
 $('fulfillmentHistory').value=historyStep===null?'live':String(historyStep);
 $('fulfillmentHistory').disabled=fulfillmentBusy||!demo.history.length;
 $('returnLive').hidden=historyStep===null;
 const shownDocs=shown?.events||[];$('fulfillmentEvidence').hidden=!shownDocs.length;
 $('fulfillmentDocuments').innerHTML=shownDocs.map(e=>`<li><strong>${fulfillmentLabels[e.kind]} · ${esc(e.po_id)} / 行 ${e.line_no} · ${esc(e.sku)} × ${e.qty}</strong><small>${esc(e.source_ref)} · ${e.occurred_on}</small></li>`).join('');
}
function clearFilters(){filters={query:'',supplier:'',status:'all'};$('poSearch').value='';$('supplierFilter').value='';}
export function initTracking(){
 initExceptions();initBatches();
 $('nextFulfillment').onclick=()=>{
  if(fulfillmentBusy||historyStep!==null)return;
  fulfillmentBusy=true;
  try{const n=Engine.fulfillmentDemo().done+1;Engine.runFulfillmentStep(n);clearFilters();$('fulfillmentMessage').textContent=`第 ${n} 步已入账，看板已更新。`;document.dispatchEvent(new Event('metis:updated'));}
  catch(e){$('fulfillmentMessage').textContent='未更新：'+e.message;}
  finally{fulfillmentBusy=false;renderTracking();}
 };
 $('fulfillmentHistory').onchange=e=>{$('fulfillmentMessage').textContent='';historyStep=e.target.value==='live'?null:Number(e.target.value);expanded=null;renderTracking();};
 $('returnLive').onclick=()=>{historyStep=null;renderTracking();};

 $('poSearch').oninput=e=>{filters.query=e.target.value;renderTracking();};
 $('supplierFilter').onchange=e=>{filters.supplier=e.target.value;renderTracking();};
 $('trackingFilters').onclick=e=>{const b=e.target.closest('[data-status]');if(b){filters.status=b.dataset.status;renderTracking();$('trackingFilters').querySelector(`[data-status="${filters.status}"]`).focus();}};
 $('clearTracking').onclick=()=>{filters={query:'',supplier:'',status:'all'};$('poSearch').value='';$('supplierFilter').value='';renderTracking();$('poSearch').focus();};
 $('trackingRows').onclick=e=>{const b=e.target.closest('[data-line],[data-close-line]');if(!b)return;const id=Number(b.dataset.line||b.dataset.closeLine);expanded=expanded===id?null:id;renderTracking();$(`line-toggle-${id}`).focus();};

}

const approvalLabels={approve_short_close:'批准取消余量 50（模拟）',approve_over_receipt:'批准增购 20（模拟）',approve_supplier_arrival:'批准新 ETA（模拟）'};
function renderExceptions(demo,live,board){
 const readonly=historyStep!==null,stage=demo.done?exceptionStages[demo.done-1]:null;
 $('exceptionNarration').textContent=readonly?`历史快照 · ${board.today}。此处的数量、异常与处理结果均为当时记录。`:`${demo.done} / ${demo.total} 步 · ${stage?stage.title+'。'+stage.note:'先发运，再观察部分收货、最终差异、延误与人的决定。'}`;
 const waiting=live.lines.flatMap(l=>l.open_alerts).filter(a=>a.action_type.startsWith('approve_')).length;
 const b=$('nextException');b.textContent=readonly?'历史快照 · 只读':demo.next?'下一步：'+demo.next.title:'异常单据已全部处理';b.disabled=fulfillmentBusy||readonly||!demo.next||demo.done===6&&waiting>0;
 $('exceptionHint').textContent=readonly?'回看期间不能批准、拒绝或推进。':demo.done===6&&waiting?`还有 ${waiting} 个提案待决定；请使用下方审批按钮。`:demo.next?`${demo.next.date} · 录入模拟凭据后自动运行规则。`:'物流场景已跑完；人工跟进和质检仍需各自完成。';
 $('exceptionHistory').innerHTML='<option value="live">当前实时结果</option>'+demo.history.map(h=>`<option value="${h.id}">${h.id} · ${h.sim_date} · ${esc(h.title)}</option>`).join('');$('exceptionHistory').value=readonly?String(historyStep):'live';$('exceptionHistory').disabled=fulfillmentBusy||!demo.history.length;$('exceptionLive').hidden=!readonly;
 const cases=[['HX-CA16','少收','500 件订单先收 450；最终交完才判少收 50。'],['HX-GK08','超收','400 件订单点收 420；额外 20 件审批前代管。'],['BW-TD100','到货延误','原 ETA 7 月 15 日；客户需求 7 月 20 日。']];
 $('exceptionCases').innerHTML=cases.map(([sku,label,note])=>{
  const l=board.lines.find(l=>l.sku===sku),exceptions=l.exceptions||[],approvals=l.open_alerts.filter(a=>a.action_type.startsWith('approve_')),followups=l.open_alerts.filter(a=>a.action_type==='acknowledge');
  return `<article class="exception-case" data-exception-sku="${sku}"><div class="exception-case-title"><h3>${label}<span>${l.po_id} / 行 ${l.line_no} · ${sku}</span></h3><p>${exceptions.length?exceptions.map(e=>esc(exceptionLabel(e))).join('<br>'):fulfillmentNames[l.fulfillment_status]}</p></div><div class="exception-case-body"><p>${note}</p><p><strong>已收 ${l.received_qty} / ${l.qty_ordered}</strong> · 待收 ${l.remaining_qty}${l.qty_closed_short?' · 已取消余量 '+l.qty_closed_short:''}${l.held_qty?' · 另代管 '+l.held_qty:''}${l.qty_approved_over?' · 含获批超收 '+l.qty_approved_over:''}${sku==='BW-TD100'?' · 当前 ETA '+date(l.confirmed_eta):''}</p>${exceptions.map(e=>`<p class="field-note">${esc(e.source_ref)} · ${esc(e.resolution||(e.kind==='delay'?'Metis 已自动记录缺少到仓证据，等待核实新 ETA。':'Metis 已自动记录证据与差异，等待人工决定。'))}</p>`).join('')}${approvals.map(a=>`<div class="exception-decision"><p>${esc(a.detail)}</p>${readonly?'<p class="field-note">当时待审批 · 历史快照不可操作</p>':`<button class="btn primary" data-ex-approve="${a.id}" ${fulfillmentBusy?'disabled':''}>${approvalLabels[a.action_type]||'批准提案（模拟）'}</button><details><summary>拒绝并记录后续安排</summary><form data-ex-reject="${a.id}"><p data-form-error role="alert"></p><label for="ex-reason-${a.id}">拒绝理由（至少 6 个字符）</label><textarea id="ex-reason-${a.id}" name="reason" required minlength="6" placeholder="说明追补、退货或重新协商的安排"></textarea><button class="btn secondary" type="submit">拒绝提案（模拟）</button></form></details>`}</div>`).join('')}${followups.map(a=>`<div class="exception-followup"><p><strong>${esc(a.title)}</strong></p><p class="field-note">${esc(a.followup_note||a.detail)}${a.followup_due?' · 下次复核 '+esc(a.followup_due):''}</p>${readonly?'':a.status==='in_progress'?`<details><summary>记录后续跟进</summary><form data-ex-followup="${a.id}"><p data-form-error role="alert"></p><label for="ex-note-${a.id}">下一步行动</label><textarea id="ex-note-${a.id}" name="note" minlength="10" required>${esc(a.followup_note||'')}</textarea><label for="ex-date-${a.id}">下次复核</label><input id="ex-date-${a.id}" type="date" name="date" min="${live.today}" value="${a.followup_due&&a.followup_due>=live.today?a.followup_due:live.today}" required><button class="btn secondary" type="submit">保存跟进</button></form></details>`:`<button class="btn secondary" data-ex-approve="${a.id}">认领跟进（不发送邮件）</button>`}</div>`).join('')}</div></article>`;
 }).join('');
}
async function runExceptionAction(fn,form=null){
 if(fulfillmentBusy||historyStep!==null)return;fulfillmentBusy=true;
 const buttons=[...document.querySelectorAll('#exceptionPanel button,[data-demo-mode]')].map(b=>({b,disabled:b.disabled}));buttons.forEach(({b})=>b.disabled=true);let failed=false;
 try{const result=await fn();$('exceptionMessage').textContent=result?.summary||'已保存；看板与审计记录已更新。';document.dispatchEvent(new Event('metis:updated'));}
 catch(e){failed=true;const message='未更新：'+e.message;$('exceptionMessage').textContent=message;if(form)form.querySelector('[data-form-error]').textContent=message;}
 finally{fulfillmentBusy=false;buttons.forEach(({b,disabled})=>b.disabled=disabled);if(!(failed&&form))renderTracking();}
}

function initExceptions(){
 document.querySelectorAll('[data-demo-mode]').forEach(b=>b.onclick=async()=>{if(fulfillmentBusy||b.dataset.demoMode===Engine.demoMode())return;fulfillmentBusy=true;renderTracking();try{await Engine.setDemoMode(b.dataset.demoMode);historyStep=null;expanded=null;clearFilters();location.hash='#tracking';$('exceptionMessage').textContent='';document.dispatchEvent(new Event('metis:updated'));}catch(e){$('notice').textContent=e.message;}finally{fulfillmentBusy=false;renderTracking();}});
 $('nextException').onclick=()=>runExceptionAction(()=>Engine.runExceptionStep(Engine.exceptionDemo().done+1));
 $('exceptionHistory').onchange=e=>{historyStep=e.target.value==='live'?null:Number(e.target.value);expanded=null;$('exceptionMessage').textContent='';renderTracking();};
 $('exceptionLive').onclick=()=>{historyStep=null;renderTracking();};
 $('exceptionCases').onclick=e=>{const b=e.target.closest('[data-ex-approve]');if(b)runExceptionAction(()=>Engine.execAlert(b.dataset.exApprove));};
 $('exceptionCases').onsubmit=e=>{e.preventDefault();const f=e.target,reason=f.elements.reason?.value,note=f.elements.note?.value,date=f.elements.date?.value;runExceptionAction(()=>f.dataset.exReject?Engine.rejectAlert(f.dataset.exReject,reason):Engine.recordFollowup(f.dataset.exFollowup,{note,nextDate:date}),f);};
 $('resetExceptions').onclick=()=>{$('exceptionResetConfirm').hidden=false;$('confirmExceptionReset').focus();};$('cancelExceptionReset').onclick=()=>{$('exceptionResetConfirm').hidden=true;};
 $('confirmExceptionReset').onclick=()=>{historyStep=null;runExceptionAction(()=>{Engine.resetDemo();expanded=null;clearFilters();$('exceptionResetConfirm').hidden=true;return {summary:'仅异常分支已重置；正常履约记录保留。'};});};
 $('exportExceptions').onclick=()=>{const data={simulation:true,mode:Engine.demoMode(),tracking:Engine.tracking(),state:Engine.state(),history:Engine.exceptionDemo().history.map(h=>({...h,state:Engine.exceptionSnapshot(h.id)}))},url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='Metis-Aotea-异常演练记录.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
}

function renderBatches(demo,live,board){
 const readonly=historyStep!==null,stage=demo.done?batchStages[demo.done-1]:null;
 $('batchNarration').textContent=readonly?`历史快照 · ${board.today}。表格、批次状态和审批均为当时记录。`:`${demo.done} / ${demo.total} 步 · ${stage?stage.title+'。'+stage.note:'从供应商回复开始，逐步观察三条分批采购行，再完成其余五行。'}`;
 const approvals=board.lines.flatMap(l=>l.open_alerts).filter(a=>a.action_type.startsWith('approve_'));
 const waiting=live.lines.flatMap(l=>l.open_alerts).filter(a=>a.action_type.startsWith('approve_')).length;
 const blocked=[1,4,5].includes(demo.done)&&waiting>0;
 $('nextBatch').textContent=readonly?'历史快照 · 只读':demo.next?'下一步：'+demo.next.title:'分批复验已完成';$('nextBatch').disabled=fulfillmentBusy||readonly||!demo.next||blocked;
 $('batchHint').textContent=readonly?'回看不会回退订单；返回当前状态后可继续。':blocked?`还有 ${waiting} 项提案，请在下方逐项决定。`:demo.next?demo.next.date+' · 处理下一组模拟证据':'7 行收齐、1 行少收结案；待质检与客户跟进独立保留。';
 $('batchHistory').innerHTML='<option value="live">当前实时结果</option>'+demo.history.map(h=>`<option value="${h.id}">${h.id} · ${h.sim_date} · ${esc(h.title)}</option>`).join('');$('batchHistory').value=readonly?String(historyStep):'live';$('batchHistory').disabled=fulfillmentBusy||!demo.history.length;$('batchLive').hidden=!readonly;
 $('batchSummary').innerHTML=batchSkus.map(sku=>{const l=board.lines.find(l=>l.sku===sku);return `<div class="batch-summary-row"><div><button class="po-link" data-batch-line="${l.id}">${esc(l.sku)}</button><small>${esc(l.po_id)} · 总 ETA ${date(l.confirmed_eta)}</small><strong>${l.late?'有批次逾期':fulfillmentNames[l.fulfillment_status]}</strong></div><div><strong>实收 ${l.received_qty} / ${l.qty_ordered}</strong><small>待收 ${l.remaining_qty}${l.qty_closed_short?' · 取消 '+l.qty_closed_short:''}${l.qty_approved_over?' · 获批增购 '+l.qty_approved_over:''}${l.held_qty?' · 代管 '+l.held_qty:''}</small></div><div>${l.legs.length?l.legs.map(s=>`<p class="${s.late?'warning-text':''}">第 ${s.leg} 批 · ETA ${s.arrival_date} · 已收 ${s.received_qty} / ${s.qty+s.approved_over_qty}${s.closed_short_qty?' · 取消 '+s.closed_short_qty:''} · ${s.late?'已逾期':fulfillmentNames[s.status]}</p>`).join(''):'等待分批计划批准'}</div></div>`;}).join('');
 $('batchApprovals').innerHTML=approvals.length?'<h3>需要你的决定</h3>'+approvals.map(a=>`<article class="batch-approval"><h4>${esc(a.title)}</h4><p>${esc(a.detail)}</p>${readonly?'<p class="field-note">当时待审批 · 历史快照不可操作</p>':`<button class="btn primary" data-batch-approve="${a.id}" ${fulfillmentBusy?'disabled':''}>批准并继续 · ${esc(JSON.parse(a.action_payload).sku||'订单')}</button><details><summary>拒绝并保留当前计划</summary><form data-batch-reject="${a.id}"><label for="batch-reason-${a.id}">拒绝理由（至少 6 字）</label><textarea id="batch-reason-${a.id}" name="reason" minlength="6" required></textarea><button class="btn secondary">拒绝提案</button><p role="alert" data-error></p></form></details>`}</article>`).join(''):'';
}
function initBatches(){
 const run=async fn=>{if(fulfillmentBusy||historyStep!==null)return;fulfillmentBusy=true;renderTracking();try{await fn();$('batchMessage').textContent='已处理，看板与批次状态已更新。';document.dispatchEvent(new Event('metis:updated'));}catch(e){$('batchMessage').textContent='未完成：'+e.message;}finally{fulfillmentBusy=false;renderTracking();}};
 $('nextBatch').onclick=()=>run(()=>Engine.runBatchStep(Engine.batchDemo().done+1));
 $('batchApprovals').onclick=e=>{const b=e.target.closest('[data-batch-approve]');if(b)run(()=>Engine.execAlert(b.dataset.batchApprove));};
 $('batchApprovals').onsubmit=e=>{const f=e.target.closest('[data-batch-reject]');if(!f)return;e.preventDefault();const id=f.dataset.batchReject,reason=f.elements.reason.value;if(historyStep===null)run(()=>Engine.rejectAlert(id,reason));};
 $('batchHistory').onchange=e=>{historyStep=e.target.value==='live'?null:Number(e.target.value);expanded=null;$('batchMessage').textContent='';renderTracking();};
 $('batchLive').onclick=()=>{historyStep=null;renderTracking();};
 $('batchSummary').onclick=e=>{const b=e.target.closest('[data-batch-line]');if(!b)return;expanded=Number(b.dataset.batchLine);clearFilters();renderTracking();$(`line-toggle-${expanded}`).focus();$(`line-detail-${expanded}`).scrollIntoView({block:'center'});};
 $('resetBatches').onclick=()=>{$('batchResetConfirm').hidden=false;};$('cancelBatchReset').onclick=()=>{$('batchResetConfirm').hidden=true;};
 $('confirmBatchReset').onclick=()=>{historyStep=null;run(()=>{Engine.reset();expanded=null;clearFilters();$('batchResetConfirm').hidden=true;});};
 $('exportBatches').onclick=()=>{const data={simulation:true,mode:Engine.demoMode(),tracking:Engine.tracking(),history:Engine.batchDemo().history.map(h=>({...h,state:Engine.batchSnapshot(h.id)}))},url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='Metis-Aotea-分批复验记录.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
}
