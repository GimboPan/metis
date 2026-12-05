import {initAutopilot} from './autopilot-view.js';
import { Engine } from './engine.js';
import {renderTracking,initTracking} from './tracking-view.js';
import {renderDemo} from './aotea-view.js';
import {renderOperations,initOperations} from './operations-view.js';

/* Metis 2.0 — client-side build (no server; engine runs in-browser) */

let STATE = null;
let dayLogs = [];
let boardFilter = 'all';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pct = (x) => x == null ? '—' : Math.round(x * 100) + '%';

async function api(path, opts) {
  const body = opts && opts.body ? JSON.parse(opts.body) : {};
  if (path === '/api/state') return Engine.state();
  let m;
  if (m = path.match(/^\/api\/alerts\/(.+)\/execute$/)) return Engine.execAlert(m[1]);
  if (m = path.match(/^\/api\/alerts\/(.+)\/dismiss$/)) return Engine.dismiss(m[1]);
  if (m = path.match(/^\/api\/alerts\/(.+)\/snooze$/)) return Engine.snooze(m[1]);
  if (path === '/api/intake') return Engine.intake(body.text);
  if (path === '/api/sim/day') return Engine.simDay();
  if (path === '/api/sim/week') return Engine.simWeek();
  if (path === '/api/replenish/approve-all') return Engine.approveAllReplenish();
  if (path === '/api/reset') return Engine.reset();
  throw new Error('unknown api path: ' + path);
}

function toast(msg) {
  const t = $('toast');
  t.innerHTML = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 4200);
}

function supName(id) {
  const s = (STATE.suppliers || []).find((x) => x.id === id);
  return s ? s.name : (id || '—');
}

// ---------- navigation ----------

function route(){
 const key=location.hash.slice(1)||'dash',view=$('view-'+key)||$('view-dash');
 document.querySelectorAll('.view').forEach(v=>v.classList.toggle('hidden',v!==view));
 document.querySelectorAll('.nav-link').forEach(a=>{const active=a.dataset.view===view.id.slice(5);a.classList.toggle('active',active);a.setAttribute('aria-current',active?'page':'false');});
}
document.querySelectorAll('.nav-link').forEach(a=>{a.href='#'+a.dataset.view;});
window.addEventListener('hashchange',route);route();

// ---------- dashboard ----------

function statusClass(v, warnAt, badAt) {
  if (v >= badAt) return 'bad';
  if (v >= warnAt) return 'warn';
  return 'good';
}

function renderDash() {
  const k = STATE.kpis;
  $('simDate').textContent = k.simDate;
  $('enginePill').textContent = '本地规则模式';
 $('worldLabel').textContent={simulation:`主项目模拟 · ${STATE.suppliers.length} 供应商 / ${STATE.kpis.skuCount} SKU`,normal:'Aotea · 正常履约分支',exceptions:'Aotea · 异常演练分支',batches:'Aotea · 分批复验分支'}[Engine.demoMode()];
 $('btnDay').disabled=$('btnWeek').disabled=Engine.demoMode()!=='simulation';
 $('btnDay').hidden=$('btnWeek').hidden=Engine.demoMode()!=='simulation';
  $('badgeQueue').textContent = k.alertsOpen ? k.alertsOpen : '';

  $('heroRate').textContent = k.touchlessWeek == null ? '— %' : Math.round(k.touchlessWeek * 100) + '%';
  $('heroCaveat').textContent = k.alertsOpen ? `* 队列里还有 ${k.alertsOpen} 项例外没处理 —— 处理后这个数才诚实` : '';
  $('heroStat').textContent = `${k.autoWeek} / ${k.processedWeek} 行`;

  // trend line
  const pts = STATE.touchless.filter((p) => p.rate != null);
  const svg = $('trendSvg');
  if (pts.length >= 2) {
    const xs = (i) => 10 + (i / (pts.length - 1)) * 540;
    const ys = (r) => 82 - r * 70;
    const path = pts.map((p, i) => `${i ? 'L' : 'M'}${xs(i).toFixed(1)},${ys(p.rate).toFixed(1)}`).join(' ');
    const last = pts[pts.length - 1];
    svg.innerHTML =
      `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
         <stop offset="0" stop-color="#9fe870" stop-opacity="0.4"/><stop offset="1" stop-color="#9fe870" stop-opacity="0"/>
       </linearGradient></defs>
       <path d="${path} L${xs(pts.length - 1)},90 L10,90 Z" fill="url(#g)"/>
       <path d="${path}" fill="none" stroke="#9fe870" stroke-width="2.5" stroke-linecap="round"/>
       <circle cx="${xs(pts.length - 1)}" cy="${ys(last.rate)}" r="4" fill="#9fe870"/>`;
    $('trendFrom').textContent = pts[0].date;
    $('trendTo').textContent = `${last.date} · ${pct(last.rate)}`;
  } else {
    svg.innerHTML = '';
    $('trendFrom').textContent = '推进几天后出现趋势';
    $('trendTo').textContent = '';
  }

  const kpis = [
    { label: '待审例外', value: k.alertsOpen, cls: k.alertsOpen ? (STATE.alerts.open.some((a) => a.priority === 'critical') ? 'bad' : 'warn') : 'good', foot: '行动中心队列中等待你的决定' },
    { label: '待确认行', value: k.linesOrdered, cls: statusClass(k.linesOrdered, 40, 80), foot: '已下单、供应商尚未确认' },
    { label: '已确认待收', value: k.linesConfirmed, cls: 'good', foot: '带承诺日期,等待收货' },
    { label: '本周处理行', value: k.processedWeek, cls: 'good', foot: `自动 ${k.autoWeek} · 人工 ${k.processedWeek - k.autoWeek}` },
    { label: '开放 PO', value: k.posOpen, cls: 'good', foot: `本周新增 ${k.newLinesWeek} 行` },
    { label: '低于再订货点', value: k.belowRop, cls: statusClass(k.belowRop, 15, 40), foot: '补货扫描每日清这个数' },
    { label: '已学映射', value: k.xrefLearned, cls: 'good', foot: '人解析一次,永久直通' },
    { label: 'SKU 总数', value: k.skuCount.toLocaleString(), cls: '', foot: `${STATE.suppliers.length} 家供应商 · 当前分支` }
  ];
  $('kpiGrid').innerHTML = kpis.map((x) => `
    <div class="kpi">
      <div class="kpi-label">${x.label}</div>
      <div class="kpi-value ${x.cls}">${x.value}</div>
      <div class="kpi-foot">${x.foot}</div>
    </div>`).join('');

  $('autoWeek').textContent = k.autoWeek;

  const ICONS = { confirmed: ['✓', 'good'], date_change: ['↻', 'warn'] };
  $('autoFeed').innerHTML = (STATE.autoFeed || []).slice(0, 14).map((e) => {
    const [icon, cls] = ICONS[e.kind] || ['•', 'info'];
    return `<div class="row">
      <div class="row-mark ${cls}">${icon}</div>
      <div class="row-main">
        <div class="row-title">${esc(e.sku || '')} <span class="pill dim">${esc(e.po_id || '')}</span></div>
        <div class="row-meta">${esc(e.detail)}</div>
      </div>
      <div class="row-end">${esc(e.sim_date)}</div>
    </div>`;
  }).join('') || '<div class="empty-note">推进时间后,自动写回的行会出现在这里。</div>';

  if (dayLogs.length) {
    $('dayLog').innerHTML = dayLogs.slice(0, 60).map((l) =>
      l.startsWith('—') ? `<div class="log-day">${esc(l)}</div>` : `<div class="log-line">${esc(l)}</div>`
    ).join('');
  }
}

// ---------- action queue ----------

function alertCard(a,resolved){
 const id=esc(a.id),proposal=a.action_type.startsWith('approve_'),taken=a.status==='in_progress';
 let controls='';
 if(resolved)controls=`<p class="alert-resolution"><b>${a.resolution_kind==='rejected'?'已拒绝':'处理记录'}：</b>${esc(a.resolution||'未执行业务操作')}</p>`;
 else if(taken)controls=`<p>处理中 · ${esc(a.followup_note||'待记录下一步')}${a.followup_due?' · 下次复核 '+esc(a.followup_due):''}</p><form class="queue-form" data-followup="${id}"><label for="qn-${id}">下一步行动 / 结果（至少 10 字）</label><textarea id="qn-${id}" name="note" minlength="10" maxlength="2000" required>${esc(a.followup_note||'')}</textarea><label for="qd-${id}">下次复核</label><input id="qd-${id}" name="date" type="date" min="${STATE.kpis.simDate}" value="${a.followup_due>=STATE.kpis.simDate?a.followup_due:STATE.kpis.simDate}"><label><input name="complete" type="checkbox"> 已完成跟进，并以以上文字记录结果</label><button class="btn sm primary">保存跟进</button><p data-error role="alert"></p></form>`;
 else controls=`<div class="alert-actions"><button class="btn sm primary act-exec" data-id="${id}">${a.action_type==='acknowledge'?'认领人工跟进':'批准并执行（本地）'}</button><button class="btn sm ghost act-snooze" data-id="${id}">${a.status==='snoozed'?'取消搁置':'搁置'}</button>${!proposal?`<button class="btn sm ghost act-dismiss" data-id="${id}">忽略</button>`:''}</div>${proposal?`<details><summary>拒绝提案并记录理由</summary><form class="queue-form" data-reject="${id}"><label for="qr-${id}">拒绝理由（至少 6 字）</label><textarea id="qr-${id}" name="reason" minlength="6" required></textarea><button class="btn sm ghost">拒绝提案</button><p data-error role="alert"></p></form></details>`:''}`;
 return `<div class="alert-item"><div class="alert-row"><div class="status-dot ${a.priority}"></div><div class="alert-body"><div class="alert-title">${esc(a.title)}</div><div class="alert-source">${esc(a.source)} · ${esc(a.created_at)} · ${id}</div><div class="alert-detail">${esc(a.detail)}</div>${controls}</div></div></div>`;
}

function renderQueue() {
  const open = STATE.alerts.open;
  $('queueCount').textContent = open.length ? ` ${open.length}` : ' 0';
  const groups = [['critical', 'Critical — 触碰需求侧'], ['medium', 'Medium — 需要判断'], ['low', 'Low']];
  $('alertQueue').innerHTML = open.length
    ? groups.map(([p, label]) => {
        const items = open.filter((a) => a.priority === p);
        return items.length ? `<div class="prio-group"><div class="prio-head">${label} · ${items.length}</div>${items.map((a) => alertCard(a, false)).join('')}</div>` : '';
      }).join('')
    : '<div class="card"><div class="empty-note">队列是空的 — agent 正在自己消化全部流量。推进时间制造一些例外试试。</div></div>';

  $('alertRecent').innerHTML = STATE.alerts.recent.map((a) => alertCard(a, true)).join('')
    || '<div class="empty-note">还没有已处理的例外。</div>';

  document.querySelectorAll('.act-exec').forEach((b) => b.onclick = () => doAlert(b.dataset.id, 'execute'));
  document.querySelectorAll('.act-snooze').forEach((b) => b.onclick = () => doAlert(b.dataset.id, 'snooze'));
  document.querySelectorAll('.act-dismiss').forEach((b) => b.onclick = () => doAlert(b.dataset.id, 'dismiss'));
}

async function doAlert(id, action) {
  try {
    const r = await api(`/api/alerts/${id}/${action}`, { body: '{}' });
    if (action === 'execute') toast(`<b>已记录</b> — ${esc(r.summary)}`);
    await refresh();
  } catch (e) { toast(`出错:${esc(e.message)}`); }
}

// ---------- PO line board ----------

const LINE_PILL = { ordered: ['待确认', 'warn'], confirmed: ['已确认', 'good'], received: ['已收货', 'dim'] };

function renderBoard() {
  let rows = STATE.poBoard;
  if (boardFilter === 'ordered') rows = rows.filter((r) => r.status === 'ordered');
  if (boardFilter === 'confirmed') rows = rows.filter((r) => r.status === 'confirmed');
  if (boardFilter === 'slipped') rows = rows.filter((r) => r.promise_date !== r.original_promise);
  if (boardFilter === 'chased') rows = rows.filter((r) => r.chase_count > 0 && r.status === 'ordered');

  $('boardTitle').textContent = `${rows.length} 行`;
  $('boardMeta').textContent = `待确认 ${STATE.kpis.linesOrdered} · 已确认 ${STATE.kpis.linesConfirmed}(展示前 200)`;

  $('boardTable').innerHTML = `
    <tr><th>PO</th><th>SKU</th><th>供应商</th><th>数量</th><th>承诺日期</th><th>状态</th><th>催</th></tr>` +
    rows.slice(0, 200).map((r) => {
      const [label, cls] = LINE_PILL[r.status] || [r.status, 'dim'];
      const slipped = r.promise_date !== r.original_promise;
      return `<tr>
        <td>${esc(r.po_id)}<div class="sub">${esc(r.po_created)} · ${r.source}</div></td>
        <td>${esc(r.sku)}<div class="sub">${esc(r.sku_name || '')}</div></td>
        <td>${esc(r.supplier_name)}</td>
        <td>${r.qty_confirmed || 0}/${r.qty_ordered}</td>
        <td>${esc(r.promise_date || '—')}${slipped ? `<div class="sub" style="color:var(--warn)">原 ${esc(r.original_promise)}</div>` : ''}</td>
        <td><span class="pill ${cls}">${label}</span></td>
        <td>${r.chase_count ? `<span class="pill ${r.chase_count >= 3 ? 'danger' : 'warn'}">×${r.chase_count}</span>` : ''}</td>
      </tr>`;
    }).join('');
}

document.querySelectorAll('#boardFilters .chan-tab').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('#boardFilters .chan-tab').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    boardFilter = b.dataset.f;
    renderBoard();
  });
});

// ---------- suppliers ----------

const STYLE_LABEL = { body_table: '表格式确认', own_partno: '自有物料号', terse: '一句话式回复' };

function renderSuppliers() {
  $('supplierGrid').innerHTML = STATE.suppliers.map((s) => {
    const accuracy = s.confirmations + s.promise_changes
      ? Math.round((s.confirmations / (s.confirmations + s.promise_changes)) * 100) : null;
    const bar = (v, warnAt, badAt) => v == null ? 'good' : v < badAt ? 'danger' : v < warnAt ? 'warn' : 'good';
    return `<div class="sup-card">
      <div class="sup-head">
        <div class="row-mark ${s.drift ? 'danger' : 'good'}">${esc(s.id.slice(-2))}</div>
        <div>
          <div class="sup-name">${esc(s.name)}</div>
          <div class="sup-loc">${STYLE_LABEL[s.style] || s.style} · 跟催阈值 ${s.chase_after_days}d</div>
        </div>
      </div>
      <div class="sup-stat"><div class="lab"><span>响应速度</span><b>${s.avg_response == null ? '—' : s.avg_response + ' 天'}</b></div></div>
      <div class="sup-stat">
        <div class="lab"><span>OTIF(对原承诺)</span><b>${s.otif == null ? '—' : s.otif + '%'}</b></div>
        <div class="hbar"><div class="${bar(s.otif, 85, 60)}" style="width:${s.otif || 0}%"></div></div>
      </div>
      <div class="sup-stat">
        <div class="lab"><span>承诺准确率</span><b>${accuracy == null ? '—' : accuracy + '%'}</b></div>
        <div class="hbar"><div class="${bar(accuracy, 80, 55)}" style="width:${accuracy || 0}%"></div></div>
      </div>
      <div class="sup-stat"><div class="lab"><span>实测交期 vs 主数据</span>
        <b>${s.lead_actual == null ? '—' : s.lead_actual + 'd'} / ${s.lead_master}d
        ${s.drift ? '<span class="pill danger" style="margin-left:6px">漂移</span>' : ''}</b></div></div>
      <div class="sup-stat"><div class="lab"><span>跟催 / 升级</span><b>${s.chases_sent} / ${s.escalations}</b></div></div>
      <div class="sup-stat"><div class="lab"><span>在途行(待确认/已确认)</span><b>${s.lines_waiting} / ${s.lines_confirmed}</b></div></div>
      <div class="sup-hint">${esc(s.hint)}</div>
    </div>`;
  }).join('');
}

// ---------- inbox ----------

function mailRow(m, isOut) {
  const id = `mail-${isOut ? 'o' : 'i'}-${m.id}`;
  return `<div class="mail-item" onclick="document.getElementById('${id}').classList.toggle('hidden')">
    <div class="mail-head">
      <div class="row-mark ${isOut ? 'info' : m.engine === 'error' ? 'danger' : 'good'}">${isOut ? '→' : '✉'}</div>
      <div class="row-main">
        <div class="row-title">${esc(m.subject)}</div>
        <div class="row-meta">${esc(isOut ? supName(m.supplier_id) : (m.supplier_id ? supName(m.supplier_id) : '手工'))} · ${esc(m.sim_date)}
          ${!isOut && m.engine ? ` · <span class="pill ${m.engine === 'claude' ? 'good' : 'dim'}">${esc(m.engine)}</span>` : ''}</div>
        ${!isOut && m.result ? `<div class="row-meta" style="color:var(--green)">${esc(m.result)}</div>` : ''}
      </div>
    </div>
    <pre class="mail-body hidden" id="${id}">${esc(m.body)}</pre>
  </div>`;
}

function renderInbox() {
  $('engineNote').textContent = STATE.ai.hasKey ? `Claude 提取(${STATE.ai.model})` : '本地规则提取 · 可粘贴主题与正文；未连接真实邮箱或在线模型';
  $('inboxMeta').textContent = `最近 ${STATE.inbox.length} 封`;
  $('inboxList').innerHTML = STATE.inbox.map((m) => mailRow(m, false)).join('') || '<div class="empty-note">还没有来件,推进时间。</div>';
  $('outboxList').innerHTML = STATE.outbox.map((m) => mailRow(m, true)).join('') || '<div class="empty-note">还没有跟催件。</div>';
  renderSamples();
}

function renderSamples() {
  // build always-valid samples from current open lines
  const ordered = STATE.poBoard.filter((r) => r.status === 'ordered');
  const chips = [];
  if (ordered.length) {
    const a = ordered[0];
    chips.push(['整单确认', `${a.po_id} all lines confirmed as scheduled.`]);
    chips.push(['改期 +14 天', `Hello,\n\nConfirming ${a.po_id}:\n\n${a.sku} | qty ${a.qty_ordered} | ship ${shiftDate(a.original_promise, 14)} (revised — production backlog)\n\nBest regards,\n${a.supplier_name}`]);
    if (a.qty_ordered >= 10) {
      const q1 = Math.floor(a.qty_ordered / 2);
      chips.push(['分批发货', `Hello,\n\nConfirming ${a.po_id}:\n\n${a.sku} | qty ${q1} | ship ${a.original_promise}\n${a.sku} | qty ${a.qty_ordered - q1} | ship ${shiftDate(a.original_promise, 10)} (balance)\n\nBest regards,\n${a.supplier_name}`]);
    }
    chips.push(['未知物料号', `Hello,\n\nConfirming ${a.po_id}:\n\nZZX-99999 | qty ${a.qty_ordered} | ship ${a.original_promise}\n\nBest regards,\n${a.supplier_name}`]);
  }
  $('sampleChips').innerHTML = chips.map(([label], i) => `<button class="sample-chip" data-i="${i}">${label}</button>`).join('');
  document.querySelectorAll('.sample-chip').forEach((b) => b.onclick = () => { $('intakeText').value = chips[b.dataset.i][1]; });
}

function shiftDate(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

$('btnIntake').addEventListener('click', async () => {
  const text = $('intakeText').value.trim();
  if (!text) return;
  $('btnIntake').disabled = true;
  $('intakeResult').textContent = '处理中…';
  try {
    const r = await api('/api/intake', { body: JSON.stringify({ text }) });
    $('intakeResult').textContent = r.unprocessed ? `未处理 · ${r.reason} ${r.route}` : `${r.engine} · ${r.autoCount} 行自动写回` + (r.alerts.length ? ` · ${r.alerts.length} 项进队列` : '');
    await refresh();
  } catch (e) { $('intakeResult').textContent = '出错:' + e.message; }
  $('btnIntake').disabled = false;
});

// ---------- audit ----------

function renderAudit() {
  $('auditList').innerHTML = STATE.audit.map((a) => `
    <div class="audit-row">
      <div class="audit-ts">${esc(a.sim_date)}</div>
      <div class="audit-main">
        <div class="audit-actor">${esc(a.actor)} · ${esc(a.action)}</div>
        <div class="audit-detail">${esc(a.detail)}</div>
      </div>
    </div>`).join('') || '<div class="empty-note">暂无记录。</div>';
}

// ---------- receipt & settlement (7th view) ----------

const RC_CHARTS = {};
function rcChart(id, cfg) {
  if (typeof Chart === 'undefined') return;          // graceful if Chart.js absent
  if (RC_CHARTS[id]) { RC_CHARTS[id].destroy(); }
  RC_CHARTS[id] = new Chart($(id).getContext('2d'), cfg);
}

function renderReceipt() {
 const board=Engine.tracking();$('rcToday').textContent=board.today;
 $('actualReceipts').innerHTML='<div class="table-scroll"><table><thead><tr><th>PO / 行 / Item</th><th>正式收货 / 订购量</th><th>实际到仓</th><th>待质检</th><th>最近收货日期</th></tr></thead><tbody>'+board.lines.filter(l=>l.received_qty||l.delivered_qty).map(l=>`<tr><td>${esc(l.po_id)} / ${l.line_no}<div>${esc(l.sku)}</div></td><td>${l.received_qty} / ${l.qty_ordered}${l.qty_closed_short?` · 取消余量 ${l.qty_closed_short}`:''}${l.held_qty?` · 另代管 ${l.held_qty}`:''}</td><td>${l.delivered_qty??'未记录'}</td><td>${l.qa_pending_qty}</td><td>${l.last_receipt_date||'未记录'}</td></tr>`).join('')+'</tbody></table></div>'+(board.lines.some(l=>l.received_qty||l.delivered_qty)?'':'<p>当前没有实际到仓或收货记录；ETA 已过不会自动生成凭据。</p>');
 $('legacyReceipt').hidden=Engine.demoMode()!=='simulation';if(Engine.demoMode()!=='simulation')return;

  const rc = Engine.receiptState();
  const k = rc.kpis;
  $('rcToday').textContent = rc.today;

  const kpis = [
    { label: 'GR-SLA 命中率', value: k.grSlaHit == null ? '—' : k.grSlaHit + '%', cls: k.grSlaHit == null ? '' : (k.grSlaHit >= 90 ? 'good' : k.grSlaHit >= 70 ? 'warn' : 'bad'), foot: `已交付 ${k.deliveredCount} 票,7 天内收齐占比` },
    { label: 'SLA 违约 / 升级', value: k.breaches, cls: k.breaches ? (k.breaches > 3 ? 'bad' : 'warn') : 'good', foot: '超 7 天未收齐的票数' },
    { label: '对账自动通过率', value: k.autoPass == null ? '—' : k.autoPass + '%', cls: k.autoPass == null ? '' : (k.autoPass >= 80 ? 'good' : 'warn'), foot: '发票无 SHORT/HOLD,直接 PAYABLE' },
    { label: 'HOLD 占用资金', value: '$' + (k.wcHold || 0).toLocaleString(), cls: k.wcHold ? 'warn' : 'good', foot: '未收齐而压住的发票金额' },
    { label: '收货周期 均值 / p90', value: `${k.avgGR} / ${k.p90GR}d`, cls: k.p90GR > 7 ? 'warn' : 'good', foot: `待收货 ${k.pendingGRCount} 票,到货→收齐天数` }
  ];
  $('rcKpiGrid').innerHTML = kpis.map((x) => `
    <div class="kpi"><div class="kpi-label">${x.label}</div>
      <div class="kpi-value ${x.cls}">${x.value}</div>
      <div class="kpi-foot">${x.foot}</div></div>`).join('');

  // stage doughnut (NS / GIT / Delivered-pending-GR)
  const ns = rc.items.reduce((a, i) => a + i.ns, 0);
  const git = rc.items.reduce((a, i) => a + i.git, 0);
  const del = rc.items.reduce((a, i) => a + i.del, 0);
  rcChart('rcChartStage', {
    type: 'doughnut',
    data: { labels: ['未发', '在途 GIT', '已到货待收货'], datasets: [{ data: [ns, git, del], backgroundColor: ['#3a3d36', '#38c8ff', '#ffd11a'], borderWidth: 0 }] },
    options: { plugins: { legend: { labels: { color: '#f5f5f0' } } }, cutout: '62%' }
  });

  // aging buckets for delivered-pending-GR
  const buckets = [0, 0, 0, 0]; // 0-3,4-7,8-14,>14
  rc.ships.filter((s) => s.dv && s.grPct < 100).forEach((s) => {
    const d = s.daysSinceDeliv || 0;
    buckets[d <= 3 ? 0 : d <= 7 ? 1 : d <= 14 ? 2 : 3]++;
  });
  rcChart('rcChartAging', {
    type: 'bar',
    data: { labels: ['0–3', '4–7', '8–14', '>14'], datasets: [{ data: buckets, backgroundColor: ['#9fe870', '#ffd11a', '#ff9f1a', '#ff7a82'], borderWidth: 0 }] },
    options: { plugins: { legend: { display: false } }, scales: { x: { ticks: { color: '#a3a59f' }, grid: { display: false } }, y: { ticks: { color: '#a3a59f' }, grid: { color: '#23241f' } } } }
  });

  const PRI = { HIGH: 'bad', MED: 'warn', LOW: 'good' };
  $('rcActions').innerHTML = rc.actions.length ? rc.actions.slice(0, 30).map((a) => `
    <div class="row">
      <div class="row-mark ${PRI[a.pri] || 'info'}">${a.pri}</div>
      <div class="row-main"><div class="row-title">${esc(a.ship)} <span class="pill dim">${esc(a.sup)}</span></div>
        <div class="row-meta">${esc(a.issue)} — ${esc(a.action)}</div></div>
      ${a.days != null ? `<div class="row-end">${a.days}d</div>` : ''}
    </div>`).join('') : '<div class="empty-note">没有待处理的收货行动 —— 都在 SLA 窗口内。</div>';

  const ST = { PAYABLE: 'good', HOLD: 'bad', PENDING: 'warn' };
  $('rcInvoices').innerHTML = rc.invoices.slice(0, 40).map((m) => `
    <div class="row">
      <div class="row-mark ${ST[m.status]}">${m.status === 'PAYABLE' ? '✓' : m.status === 'HOLD' ? '!' : '·'}</div>
      <div class="row-main"><div class="row-title">${esc(m.inv)} <span class="pill dim">${esc(m.sup)}</span> <span class="pill ${ST[m.status] === 'good' ? '' : ST[m.status] === 'bad' ? 'warn' : 'dim'}">${m.status}</span></div>
        <div class="row-meta">PO ${esc(m.pos.join(', '))} · ${m.totQs} 件 · ${esc(m.ccy)} ${(m.amount || 0).toLocaleString()}${m.shortLines.length ? ` · ${m.shortLines.length} 行未收齐` : ''}</div></div>
    </div>`).join('') || '<div class="empty-note">暂无发票。</div>';
}

// ---------- honesty layer (P1–P5 backlog, static content) ----------

const BACKLOG = [
  ['已接入', 'PO 引用、采购变更与履约跟踪', '供应商输入统一匹配 PO 与物料；价格、数量及重大交期变更进入审批，发货 ETD 与到货 ETA 分开记录。看板按采购行显示发货、到仓、点收和异常。'],
  ['P2', '会说本地日期方言', '解析澳式 D/M/YY 与 D/M/YYYY,默认日在前,归一化到唯一的内部标准。'],
  ['P3', '识别消息类型', '引入 message_type —— 确认 / 发货通知 / 改期 / 发票 / 其他 —— 让发货通知走「在途更新」而不是确认路径。'],
  ['已接入', '主题与正文一起识别', '可将主题及正文一起粘贴到收件箱；本地规则对未知格式保留人工核对，不代替真实邮箱连接。'],
  ['P5', '打开附件', '加一条本地、保护隐私的附件取文路径,让发票/订舱 PDF 成为一等数据。']
];
function renderHonesty() {
  const el = $('honestyBacklog');
  if (!el) return;
  el.innerHTML = BACKLOG.map(([id, title, body]) => `
    <div class="row">
      <div class="row-mark info">${id}</div>
      <div class="row-main"><div class="row-title">${title}</div><div class="row-meta">${esc(body)}</div></div>
    </div>`).join('');
}
renderHonesty();

// ---------- sim controls ----------

async function advance(days) {
  $('btnDay').disabled = $('btnWeek').disabled = true;
  try {
    const r = await api(days === 1 ? '/api/sim/day' : '/api/sim/week', { body: '{}' });
    dayLogs = [...r.log.slice().reverse(), ...dayLogs];
    toast(`<b>+${days} 天</b> — 详情见总览的模拟日志`);
    await refresh();
  } catch (e) { toast('出错:' + esc(e.message)); }
  $('btnDay').disabled = $('btnWeek').disabled = Engine.demoMode()!=='simulation';
}
$('btnDay').addEventListener('click', () => advance(1));
$('btnWeek').addEventListener('click', () => advance(7));

$('btnApproveRepl').addEventListener('click', async () => {
  const r = await api('/api/replenish/approve-all', { body: '{}' });
  toast(r.approved ? `<b>已批准 ${r.approved} 项补货建议</b> — PO 已创建并进入跟催` : '队列里没有补货建议');
  await refresh();
});

$('btnReset').addEventListener('click', async () => {
  if (!confirm('仅重置当前数据分支？该分支的本地进度将清零，其他分支保留。')) return;
  await api('/api/reset', { body: '{}' });
  dayLogs = [];
  $('dayLog').innerHTML = '<div class="empty-note">世界已重置。点「＋1 天」开始。</div>';
  await refresh();
  toast('<b>已重置</b> — 当前分支已恢复初始数据');
});

// ---------- refresh loop ----------

async function refresh() {
  STATE = await api('/api/state');
  renderDash();
  renderQueue();
  renderBoard();
  renderSuppliers();
  renderInbox();
  renderAudit();
  renderReceipt();
  renderTracking();renderOperations();renderDemo();
}

$('alertQueue').addEventListener('submit',async e=>{e.preventDefault();const f=e.target;if(!f.matches('.queue-form'))return;try{if(f.dataset.reject)Engine.rejectAlert(f.dataset.reject,f.elements.reason.value);else Engine.recordFollowup(f.dataset.followup,{note:f.elements.note.value,nextDate:f.elements.date.value,complete:f.elements.complete.checked});await refresh();}catch(error){f.querySelector('[data-error]').textContent=error.message;}});
document.addEventListener('metis:updated',refresh);
initTracking();initOperations();initAutopilot();
Engine.init().then(refresh).catch((e) => toast('加载失败:' + esc(e.message)));
