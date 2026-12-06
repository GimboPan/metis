import {Engine} from './engine.js';
import {getSetting,setSetting,persist} from './lib/db.js';
import {initialMessages,followupMessages} from './lib/demo-cases.js';
const cases=[...initialMessages,...followupMessages];
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let selected=0,state=null,busy=false,step=0;
const notes=[
 ['分批数量对得上，到货日还缺失。','200 + 150 = 350。邮件给出的是预计发货日 ETD，Metis 保留原订单，生成补充 ETA 的人工事项。'],
 ['涨价 10%，增加 USD 960。','400 件从 USD 24 涨到 26.40，超过 5% 升级门槛。价格提案等待批准，采购单价暂时保持原值。'],
 ['晚到 26 天，影响客户需求。','新 ETA 为 8 月 10 日，晚于客户 7 月 20 日需求。样机已预留，ATP 为 0，事项升为 critical。'],
 ['批准价格，不代表确认交期。','本步模拟接受涨价，采购价更新为 USD 26.40。供应商尚未提供 ETA，数量与交期仍等待确认。'],
 ['记录新承诺，客户问题仍然开放。','本步模拟记录 8 月 10 日 ETA。客户原需求日保持不变，并生成需要计划员继续处理的客户影响事项。'],
 ['补充 ETA，再审查两批计划。','新增合成回复给出两批发货与到货日期。Metis 从同一入口读取，生成分批审批，尚未更新订单。'],
 ['两批分别保存，总量仍是 350。','批准后保留原采购行。200 件 ETA 6 月 24 日，150 件 ETA 7 月 8 日；汇总 ETA 表示最后一批到货。'],
 ['已有价格决定，交期独立确认。','新增合成回复确认 400 件、已批准单价及 6 月 30 日 ETA。信息一致，Metis 自动记录确认并关闭缺 ETA 跟进。'],
 ['订单记录更新，人的跟进继续。','五封回复均通过 Metis 入口。客户延期事项保留“处理中”，记录下一次复核；没有假设客户问题已经解决。']
];
const nextLabels=['处理 Saxondale 回复','处理 Helix 回复','处理 Brightwater 回复','批准涨价（模拟）','记录延期（模拟审批）','处理 Saxondale 补充 ETA','批准两批到货计划（模拟）','处理 Helix 补充 ETA','记录客户影响跟进'];
const actionLabel={approve_supplier_price:'批准价格（模拟）',approve_supplier_arrival:'记录新 ETA（模拟）',approve_delivery_schedule:'批准分批计划（模拟）',acknowledge:'认领跟进'};
function notify(text){$('notice').textContent=text;clearTimeout(notify.timer);notify.timer=setTimeout(()=>$('notice').textContent='',6000);}
async function run(fn){if(busy)return;busy=true;document.querySelectorAll('#view-aotea button').forEach(b=>b.disabled=true);try{await fn();}catch(e){notify(e.message);}finally{busy=false;document.dispatchEvent(new Event('metis:updated'));renderDemo();}}
function choose(i){selected=i;$('mailText').value=cases[i].text;renderDemo();}
function currentDoc(){return state.documents.find(d=>d.source_key===$('mailText').value.replace(/\r\n/g,'\n').trim());}
export function renderDemo(){
 $('aoteaOnly').hidden=Engine.demoMode()==='normal';$('aoteaContent').hidden=Engine.demoMode()!=='normal';if(Engine.demoMode()!=='normal')return;
 step=Number(getSetting('confirmation_demo_step',0));if(!$('mailText').value)$('mailText').value=cases[selected].text;
 state=Engine.state();
 
 {const notDone=state.documents.filter(d=>{try{return JSON.parse(d.result).unprocessed;}catch{return false;}}).length;$('documentCount').textContent=`${state.documents.length-notDone} 封已处理`+(notDone?` · ${notDone} 封未处理（见待办）`:'');}
 $('caseTabs').innerHTML=cases.map((c,i)=>`<button data-case="${i}" aria-pressed="${i===selected}">${esc(c.label)}</button>`).join('');
 $('caseTitle').textContent=cases[selected].label;
 $('sourceTag').textContent=selected<3?'合成样例':'新增合成补充';
 $('sourceNote').textContent=selected<3?'英文合成回复，用于演示 Metis 如何判断数量、价格和日期的变化。':'仅为展示补充信息后的处理路径而新增。以下 ETA 为合成数据，不代表任何供应商承诺。';
 const doc=currentDoc(),result=doc?JSON.parse(doc.result):null;
 const allAlerts=[...state.alerts.open,...state.alerts.recent];
 $('resultState').textContent=doc?`${doc.id} · ${result?.unprocessed?'未处理':'已识别'}`:'等待处理';
 $('extraction').innerHTML=result?`<div class="extracted"><header><strong>${esc(result.extraction.po_number||'订单未匹配')}</strong><span>${result.extraction.lines.length} 条供应信息</span></header>${result.extraction.vetoed?`<p class="issue">原文含${esc(result.extraction.vetoed.reason)}：「${esc(result.extraction.vetoed.sentence)}」。下列字段只是字面读取，不作为当前事实，也不会提出取值。</p>`:''}${result.extraction.lines.map(l=>`<div class="line-fields${result.extraction.vetoed||result.extraction.issues.length?' unverified':''}"><strong>${esc(l.ref)} × ${esc(l.qty??'数量待补')}</strong><span>${l.unit_price==null?'未提及价格':esc(l.currency)+' '+l.unit_price.toFixed(2)}</span>${l.ready_date&&!l.ship_date?`<span>${result.extraction.vetoed?'字面日期（未采用）':'备妥待提'} · ${esc(l.ready_date)}（未发运）</span>`:`<span>ETD${result.extraction.vetoed?'（未采用）':''} · ${esc(l.ship_date||'未提供')}</span>`}<span>ETA${result.extraction.vetoed?'（未采用）':''} · ${esc(l.arrival_date||'未提供')}</span></div>`).join('')}${result.extraction.issues.length?`<p class="issue">${esc(result.extraction.issues.join(' '))}</p>`:''}${(result.extraction.requested_dates||[]).map(r=>`<p class="issue">${esc(r.raw)}：${esc(r.note)}</p>`).join('')}${(result.extraction.notices||[]).map(n=>`<p class="issue">${esc(n)}</p>`).join('')}</div>`:`<div class="empty"><h3>这封回复会改变什么？</h3><p>先核对订单与物料，再区分价格、发货日和到货日。点击“送入 Metis”，查看实际规则引擎的结果。</p></div>`;
 const relevant=allAlerts.filter(a=>{const p=JSON.parse(a.action_payload||'{}');return p.po_id===cases[selected].po||p.document_id===doc?.id;});
 $('decisions').innerHTML=relevant.map(a=>{
  const p=JSON.parse(a.action_payload||'{}'),done=['done','dismissed'].includes(a.status),taken=a.status==='in_progress';
  return `<article class="decision"><div class="decision-meta ${done?'done':a.priority}">${done?(a.resolution_kind==='rejected'?'已拒绝':'已记录'):taken?'处理中':a.priority==='critical'?'优先处理 · 人工决定':'等待核对'} · ${esc(a.id)}</div><h3>${esc(a.title)}</h3><p>${esc(a.detail)}</p>${done?`<p>${esc(a.resolution||'已处理')}</p>`:taken?`<form class="followup-form" data-followup="${esc(a.id)}"><label for="note-${a.id}">下一步行动 / 结果</label><textarea id="note-${a.id}" name="note" required minlength="10">${esc(a.followup_note||'')}</textarea><label for="date-${a.id}">下次复核</label><input id="date-${a.id}" name="date" type="date" min="2026-06-17" value="${esc(a.followup_due||'2026-06-18')}" required><div class="actions"><button class="btn primary" type="submit">保存跟进</button></div></form>`:`<div class="actions"><button class="btn primary" data-approve="${a.id}">${actionLabel[a.action_type]||'批准模拟更新'}</button></div>${a.action_type!=='acknowledge'?`<details><summary>拒绝这个提案</summary><form data-reject="${a.id}"><label for="reason-${a.id}">记录拒绝理由</label><textarea id="reason-${a.id}" name="reason" required minlength="6" placeholder="例如：请供应商维持原采购订单价格。"></textarea><button type="submit" class="btn secondary">拒绝并保留原订单</button></form></details>`:''}`}</article>`;
 }).join('')+(result&&!relevant.length?`<div class="empty"><h3>${result.autoCount?'已自动记录确认':'无需新增审批'}</h3><p>${result.autoCount?'整封回复都是标准格式，数量、已批准价格及到货日期通过规则检查。可在下方订单表和记录中核对。':'查看订单与审计记录以确认处理结果。'}</p></div>`:'');
 $('orders').innerHTML=['PO-26047','PO-26045','PO-26043'].map(id=>{
 const l=Engine.tracking().lines.find(l=>l.po_id===id),legs=state.deliverySchedules.filter(s=>s.po_id===id),atp=state.inventory.find(s=>s.sku===l.sku)?.atp;
 const pending=state.alerts.open.filter(a=>JSON.parse(a.action_payload||'{}').po_id===id);
 return `<tr><td><strong>${id}</strong><small>${l.sku} · ATP ${atp??'—'}</small></td><td>订购 ${l.qty_ordered}<small>已确认 ${l.qty_confirmed}</small></td><td><strong>${l.purch_currency} ${l.purch_price.toFixed(2)}</strong></td><td>${legs.length?legs.map(s=>`<span class="schedule-leg"><strong>${s.qty} 件</strong> · ETD ${s.ship_date||'待补'}<br>ETA ${s.arrival_date}</span>`).join(''):`${l.promise_date}<small>${l.qty_confirmed>=l.qty_ordered?'供应商承诺 ETA':'原计划到货 · 待确认'}</small>`}</td><td>${pending.length?`<span class="tag">${pending.length} 项人工事项</span>`:`<span class="tag">${l.qty_received>=l.qty_ordered?'已收齐':l.qty_confirmed>=l.qty_ordered?'已确认':'待供应商确认'}</span>`}<small>${l.qty_received>=l.qty_ordered?'收货完成 · 质检另行跟踪':l.qty_confirmed>=l.qty_ordered?'订单确认已记录':'等待供应商完整确认'}</small></td></tr>`;
 }).join('');
 const names={'intake:parsed':'邮件进入 Metis','approve_supplier_price':'批准价格','approve_supplier_arrival':'记录供应商新 ETA','approve_delivery_schedule':'批准分批计划','auto:arrival':'规则确认到货日期','proposal:rejected':'拒绝提案','followup:evidence':'补充证据关闭跟进','followup:started':'认领人工跟进','followup:recorded':'保存人工跟进'};
 $('audit').innerHTML=state.audit.length?state.audit.slice(0,16).map(a=>`<li><time>${esc(a.sim_date)}</time><strong>${esc(names[a.action]||a.action)}</strong><p>${esc(a.detail)}</p></li>`).join(''):'<li>尚无处理记录。第一封邮件进入后，记录会出现在这里。</li>';
 $('stepCount').textContent=`${step} / 9`;$('progressFill').style.width=100*step/9+'%';
 if(step){$('stepTitle').textContent=notes[step-1][0];$('stepNarration').textContent=notes[step-1][1];}
 else{$('stepTitle').textContent='先看信息，再作决定。';$('stepNarration').textContent='三封合成供应商回复。点击下一步，逐封从 Metis 邮件入口处理，再模拟审批与补充交期。';}
 document.querySelectorAll('#view-aotea button').forEach(b=>b.disabled=busy);
 
 $('nextStep').textContent=step<9?'下一步：'+nextLabels[step]:'本轮演示已完成';$('nextStep').disabled=busy||step>=9;
}
function executePending(type,po){const a=Engine.state().alerts.open.find(a=>a.action_type===type&&JSON.parse(a.action_payload).po_id===po);if(!a){const done=Engine.state().alerts.recent.find(a=>a.action_type===type&&JSON.parse(a.action_payload).po_id===po&&a.status==='done');if(done)return {summary:'已手动完成该审批。'};throw Error('此审批已被拒绝或尚未建立；可继续手动操作，或重置后按步骤演示。');}return Engine.execAlert(a.id);}
$('nextStep').onclick=()=>run(async()=>{
 if(step<3){selected=step;$('mailText').value=cases[selected].text;await Engine.intake($('mailText').value);}
 if(step===3){selected=1;$('mailText').value=cases[1].text;executePending('approve_supplier_price','PO-26045');}
 if(step===4){selected=2;$('mailText').value=cases[2].text;executePending('approve_supplier_arrival','PO-26043');}
 if(step===5){selected=3;$('mailText').value=cases[3].text;await Engine.intake($('mailText').value);}
 if(step===6){selected=3;$('mailText').value=cases[3].text;executePending('approve_delivery_schedule','PO-26047');}
 if(step===7){selected=4;$('mailText').value=cases[4].text;await Engine.intake($('mailText').value);}
 if(step===8){selected=2;$('mailText').value=cases[2].text;const a=Engine.state().alerts.open.find(a=>JSON.parse(a.action_payload).followup_kind==='customer_impact');if(!a)throw Error('请先记录延期，建立客户影响事项。');if(a.status==='open')Engine.execAlert(a.id);Engine.recordFollowup(a.id,{note:'演示记录：评估部分先发及加急费用，待供应商和客户确认。',nextDate:'2026-06-18'});}
 step++;setSetting('confirmation_demo_step',String(step));persist();document.dispatchEvent(new Event('metis:updated'));
});
$('processMessage').onclick=()=>run(async()=>{const r=await Engine.intake($('mailText').value);notify(r.duplicate?'这封回复已处理，未重复修改订单。':r.unprocessed?`${r.document_id} 未处理：${r.reason}`:`${r.document_id} 已处理：${r.autoCount} 条自动更新，${r.alerts.length} 项待你决定。`);});
$('restoreMessage').onclick=()=>choose(selected);
$('caseTabs').onclick=e=>{const b=e.target.closest('[data-case]');if(b)choose(Number(b.dataset.case));};
$('decisions').onclick=e=>{const b=e.target.closest('[data-approve]');if(b)run(()=>{const r=Engine.execAlert(b.dataset.approve);notify(r.summary);});};
$('decisions').onsubmit=e=>{e.preventDefault();const f=e.target;run(()=>{if(f.dataset.reject){Engine.rejectAlert(f.dataset.reject,f.elements.reason.value);notify('提案已拒绝，原订单保留。');}else if(f.dataset.followup){Engine.recordFollowup(f.dataset.followup,{note:f.elements.note.value,nextDate:f.elements.date.value});notify('跟进已保存，事项仍在队列中。');}});};
$('resetDemo').onclick=()=>{$('resetConfirm').hidden=false;$('confirmReset').focus();};
$('cancelReset').onclick=()=>{$('resetConfirm').hidden=true;};
$('confirmReset').onclick=()=>run(()=>{Engine.resetDemo();step=0;setSetting('confirmation_demo_step','0');selected=0;$('mailText').value=cases[0].text;$('resetConfirm').hidden=true;window.scrollTo({top:0,behavior:'smooth'});notify('已恢复 Aotea 初始数据。');});
$('exportRun').onclick=()=>{const blob=new Blob([JSON.stringify({project:'Metis Aotea',simulation:true,source:'3 synthetic replies + 2 added synthetic ETA samples',state:Engine.state(),tracking:Engine.tracking(),fulfillment:{...Engine.fulfillmentDemo(),snapshots:Engine.fulfillmentDemo().history.map(h=>({step:h.step,state:Engine.trackingAtStep(h.step)}))}},null,2)],{type:'application/json'});const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='Metis-Aotea-演示记录.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
