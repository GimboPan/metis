const $=id=>document.getElementById(id),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date=s=>s?s.slice(0,10):'待安排';
const clock=s=>s?new Date(s).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'未记录';
const jobNames={supplier_message:'读取供应商确认',chase:'确认超时跟催',send:'模拟邮箱发送',dispatch:'接收发货通知',count:'接收仓库点收'};
let session=null,latest=null,busy=false,reading=false,connected=false;
async function request(url,data){
 if(data&&!session){const r=await fetch('/api/background/session',{cache:'no-store'});if(!r.ok)throw Error('后台服务未连接，请运行主项目启动器。');session=(await r.json()).token;}
 const r=await fetch('/api/background/'+url,{method:data?'POST':'GET',cache:'no-store',headers:data?{'Content-Type':'application/json','X-Metis-Session':session}:{},body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(6000)});
 let body;try{body=await r.json();}catch{throw Error('当前是旧静态服务，请运行更新后的“启动Metis.command”。');}
 if(!r.ok){if(r.status===403)session=null;throw Error(body.error||'后台请求未完成');}return body;
}
function stableHTML(id,text){const el=$(id);if(!el.contains(document.activeElement)&&el.innerHTML!==text)el.innerHTML=text;}
function render(){
 if(!latest)return;const s=latest,pending=s.alerts.filter(a=>a.action_type.startsWith('approve_')),unread=s.notifications.filter(n=>!n.seen_wall);
 $('backgroundBadge').textContent=pending.length||'';
 $('autoConnection').textContent=connected?'后台服务已连接':'后台未连接 · 以下为上次读取结果';
 $('autoConnection').className=connected?'auto-connection':'auto-connection warning-text';
 $('autoStatus').textContent=!s.run?'准备接管 Aotea 的三张 PO':s.run.status==='received'?'三张 PO 已完成收货':pending.length?`${pending.length} 项等待你的决定，其他订单继续运行`:'后台正在跟进订单';
 $('autoClock').textContent=s.run?`模拟时间 ${date(s.sim_time)} · 1 模拟日 = ${s.run.day_ms/1000} 秒 · 最近后台检查 ${clock(s.run.last_tick_wall)}`:'启动后自动接收确认、执行跟催，并按审批结果继续。';
 $('startAutopilot').hidden=!!s.run;$('startAutopilot').disabled=busy||!connected;
 $('autoRead').hidden=!unread.length;$('autoRead').textContent=`标记 ${unread.length} 条通知已读`;
 $('autoNotices').textContent=unread.length?`你离开期间有 ${unread.length} 条新通知，待决定事项列在下方。`:'待办与通知由后台保存，重新打开页面后继续显示。';
 const complete=s.lines.filter(l=>l.remaining_qty===0).length,waiting=s.jobs.filter(j=>j.status==='queued').length;
 $('autoCounts').textContent=s.run?`${s.orders.length} 张 PO · ${complete} 条已收齐 · ${pending.length} 项待审批 · ${waiting} 项后台任务`:'Aotea 合成数据 · 不发送真实邮件或写入外部 ERP';
 stableHTML('autoApprovals',s.alerts.length?s.alerts.map(a=>{
  const p=JSON.parse(a.action_payload),approval=a.action_type.startsWith('approve_'),taken=a.status==='in_progress';
  return `<article class="auto-decision"><div><h3>${esc(a.title)}</h3><p>${esc(a.detail||'请核对业务影响后记录下一步。')}</p><small>${approval?'批准后由后台继续执行':'此项需要人工判断，收货完成不会自动关闭客户问题'}</small></div><div class="auto-decision-actions">${approval?`<button class="btn primary" data-auto-decision="${esc(a.id)}" data-choice="approve">批准 · ${esc(p.po_id)}</button><details><summary>拒绝并说明原因</summary><form data-auto-form="${esc(a.id)}" data-choice="reject"><label for="auto-reason-${a.id}">拒绝理由</label><textarea id="auto-reason-${a.id}" name="reason" minlength="6" maxlength="2000" required></textarea><button class="btn secondary">拒绝并保留原计划</button></form></details>`:taken?`<details><summary>记录人工处理结果</summary><form data-auto-form="${esc(a.id)}" data-choice="followup"><label for="auto-reason-${a.id}">已完成的具体处理（至少 10 字）</label><textarea id="auto-reason-${a.id}" name="reason" minlength="10" maxlength="2000" required></textarea><button class="btn secondary">记录结果并关闭跟进</button></form></details>`:`<button class="btn secondary" data-auto-decision="${esc(a.id)}" data-choice="take">认领跟进 · ${esc(p.po_id)}</button>`}</div></article>`;
 }).join(''):'<p class="auto-empty">当前没有需要你的决定。确认、跟催与已批准订单由后台继续处理。</p>');
 stableHTML('autoRows',s.lines.map(l=>{
  const jobs=s.jobs.filter(j=>j.po_id===l.po_id&&j.status==='queued'),blocked=s.alerts.some(a=>a.action_type.startsWith('approve_')&&JSON.parse(a.action_payload).po_id===l.po_id);
  const status=blocked?'等待审批':l.remaining_qty===0?'已收齐':l.in_transit_qty?'在途':l.qty_confirmed>=l.qty_ordered?'已确认':'等待供应商确认';
  const next=blocked?'你决定后，后台继续':l.remaining_qty===0?`${l.qa_pending_qty} 件待质检`:jobs[0]?`${jobNames[jobs[0].kind]} · ${date(jobs[0].due_sim)}`:'等待回复或人工跟进';
  return `<tr><td><strong>${esc(l.po_id)}</strong><small>${esc(l.sku)} · ${esc(l.supplier_name)}</small></td><td>${l.qty_ordered}<small>确认 ${l.qty_confirmed} · 已发 ${l.qty_shipped}</small></td><td>${esc(l.purch_currency)} ${l.purch_price.toFixed(2)}<small>ETA ${date(l.confirmed_eta||l.promise_date)}</small></td><td><strong>${l.received_qty} / ${l.qty_ordered}</strong><small>待收 ${l.remaining_qty}</small></td><td><strong class="${blocked?'warning-text':''}">${status}</strong><small>${esc(next)}</small></td></tr>`;
 }).join('')||'<tr><td colspan="5">开始接管后，这里显示三张 PO 的实时状态。</td></tr>');
 const failed=s.jobs.filter(j=>j.status==='failed');
 stableHTML('autoFailures',failed.map(j=>`<div class="auto-failure"><p>${esc(j.po_id)} · ${jobNames[j.kind]}：${esc(j.last_error)}</p><button class="btn secondary" data-auto-retry="${esc(j.id)}">重新处理任务</button></div>`).join(''));
 stableHTML('autoTimeline',s.logs.map(l=>`<li><time>${date(l.sim_time)}<small>记录于 ${clock(l.wall_time)}</small></time><div><strong>${esc(l.po_id||'后台服务')}</strong><p>${esc(l.detail)}</p></div></li>`).join('')||'<li>后台启动后，处理记录会自动出现在这里。</li>');
 stableHTML('autoMessages',s.outbox.map(m=>`<tr><td>${esc(m.po_id)}</td><td>${m.kind==='reminder'?'确认跟催':'接受确认'}</td><td>${m.status==='sent'?'模拟邮箱已接收':'等待发送 / 重试'}</td><td>${esc(m.provider_receipt||'尚无回执')}</td></tr>`).join('')||'<tr><td colspan="4">尚无发送记录；只有收到模拟邮箱回执后才标记已发送。</td></tr>');
 $('view-autopilot').querySelectorAll('button').forEach(b=>b.disabled=b.id==='autoReconnect'?busy:busy||!connected);
 if(location.hash==='#autopilot'){
  $('worldLabel').textContent='Aotea · 后台持久数据';$('enginePill').textContent=connected?'后台持续运行':'后台未连接';$('simDate').textContent=date(s.sim_time);$('btnDay').hidden=$('btnWeek').hidden=true;
 }
}
async function poll(){if(reading)return;reading=true;try{latest=await request('state');connected=true;render();$('autoOffline').hidden=!latest.service.last_error;if(latest.service.last_error){$('autoOfflineText').textContent='后台处理暂未完成：'+latest.service.last_error+'。请检查服务日志后重新连接。';$('autoConnection').textContent='后台需要检查';}}catch(e){connected=false;$('autoConnection').textContent='后台未连接';$('autoOffline').hidden=false;$('autoOfflineText').textContent=/fetch|network|abort|timeout/i.test(e.message||'')?'后台连接已中断。请运行主项目“启动Metis.command”，然后重新连接。':e.message||'后台连接已中断，请重新连接。';if(latest)render();}finally{reading=false;}}
async function mutate(action,data){if(busy)return;busy=true;render();$('autoFeedback').textContent='正在提交…';try{await request(action,data);$('autoFeedback').textContent=action==='decision'?'决定已保存，后台会继续处理可执行的任务。':'已保存。';}catch(e){$('autoFeedback').textContent=(/fetch|network|abort|timeout/i.test(e.message||'')?'请求结果尚未确认，请重新连接':e.message)+'。请查看当前状态后再操作。';}finally{busy=false;await poll();render();}}
export function initAutopilot(){
 $('view-autopilot').innerHTML=`<div class="tracking-heading"><div><h1>PO 发出后，<span>持续接管。</span></h1><p id="autoCounts">连接后台服务…</p></div><a class="btn secondary" href="#tracking">查看本地演练看板</a></div><p class="tracking-intro">后台接收确认、按时跟催、等待必要审批，再继续履约。关闭浏览器后仍运行；待决定事项会在你回来时显示。</p><section class="auto-service" aria-labelledby="autoStatus"><span id="autoConnection" class="auto-connection">正在连接</span><h2 id="autoStatus">正在读取后台进度</h2><p id="autoClock"></p><button id="startAutopilot" class="btn primary" disabled>开始 Aotea 自动接管</button></section><div id="autoOffline" class="auto-failure" hidden><p id="autoOfflineText"></p><button id="autoReconnect" class="btn secondary">重新连接</button></div><div class="auto-notice"><p id="autoNotices"></p><button id="autoRead" class="btn secondary" hidden>标记通知已读</button></div><p id="autoFeedback" role="status" aria-live="polite"></p><section aria-labelledby="autoDecisionTitle"><h2 id="autoDecisionTitle">需要你的决定</h2><div id="autoApprovals"></div><div id="autoFailures"></div></section><section class="auto-progress" aria-labelledby="autoProgressTitle"><h2 id="autoProgressTitle">采购行进度</h2><div class="table-scroll" tabindex="0" role="region" aria-label="后台采购行进度表"><table><thead><tr><th>PO / Item</th><th>数量</th><th>采购价 / ETA</th><th>实收 / 订购</th><th>当前状态 / 下一步</th></tr></thead><tbody id="autoRows"></tbody></table></div></section><details class="auto-history" open><summary>后台处理记录</summary><ol id="autoTimeline"></ol></details><details class="auto-history"><summary>模拟邮箱发送回执</summary><div class="table-scroll"><table><thead><tr><th>PO</th><th>用途</th><th>结果</th><th>模拟回执</th></tr></thead><tbody id="autoMessages"></tbody></table></div></details><p class="auto-footnote">本轮使用独立的 Aotea 合成 PO、模拟邮箱和仓库事件。没有真实邮件发送或外部 ERP 写入。收货进入待质检；客户影响需单独跟进。Mac 关机或睡眠时暂停，服务恢复后处理到期任务。</p><button id="autoExport" class="btn secondary">导出后台接管记录</button>`;
 $('startAutopilot').onclick=()=>mutate('start',{});$('autoRead').onclick=()=>mutate('seen',{});$('autoReconnect').onclick=()=>{session=null;poll();};
 $('autoApprovals').onclick=e=>{const b=e.target.closest('[data-auto-decision]');if(b)mutate('decision',{id:b.dataset.autoDecision,choice:b.dataset.choice,request_id:crypto.randomUUID()});};
 $('autoApprovals').onsubmit=e=>{const f=e.target.closest('[data-auto-form]');if(!f)return;e.preventDefault();mutate('decision',{id:f.dataset.autoForm,choice:f.dataset.choice,reason:f.elements.reason.value,request_id:crypto.randomUUID()});};
 $('autoFailures').onclick=e=>{const b=e.target.closest('[data-auto-retry]');if(b)mutate('retry',{id:b.dataset.autoRetry});};
 $('autoExport').onclick=async()=>{try{const data=await request('export'),url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='Metis-Aotea-后台接管记录.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){$('autoFeedback').textContent=e.message;}};
 window.addEventListener('hashchange',()=>{if(location.hash==='#autopilot')poll();else document.dispatchEvent(new Event('metis:updated'));});poll();setInterval(poll,2000);
}
