// Replenishment scan (lightweight MRP) — runs daily on the simulated clock.
// Min-Max: below reorder point → order up to max. Forecast: coverage shorter
// than lead time + 1 week → order 8 weeks of demand. Buy-to-Backorder: an open
// SO line with no linked PO → order it.
//
// L2 autonomy: a standard-quantity suggestion for a known supplier is
// zero-judgment → the PO creates itself. Anomalies (high value, BTO) queue.

import { q, simDate, addAlert, audit } from './db.js';
import { EXECUTORS } from './rules.js';

const AUTO_VALUE_LIMIT = 20000; // per-PO cost above this → human approval
const DAILY_LINE_CAP = 60;      // safety valve so a backlog never floods the book

function scan() {
  const needs = []; // {sku row, qty, why, urgency}

  // SKUs already sitting on an open suggestion must not re-suggest daily
  const pendingSkus = new Set();
  for (const a of q.all("SELECT action_payload FROM alerts WHERE status IN ('open','snoozed','in_progress') AND action_type = 'create_po'")) {
    for (const l of (JSON.parse(a.action_payload).lines || [])) pendingSkus.add(l.sku);
  }

  const skus = q.all("SELECT * FROM skus WHERE policy IN ('minmax','forecast')");
  for (const m of skus) {
    if (pendingSkus.has(m.sku)) continue;
    const position = m.on_hand + m.on_order;
    if (m.policy === 'minmax') {
      if (position < m.reorder_point) {
        const qty = Math.max(m.moq, Math.ceil((m.max_level - position) / m.moq) * m.moq);
        needs.push({ m, qty, why: `Min-Max:库存位置 ${position} < ROP ${m.reorder_point}`, urgency: position / Math.max(1, m.reorder_point) });
      }
    } else if (m.weekly_demand > 0) {
      const coverDays = position / (m.weekly_demand / 7);
      if (coverDays < m.lead_time_days + 7) {
        const qty = Math.max(m.moq, Math.ceil((m.weekly_demand * 8) / m.moq) * m.moq);
        needs.push({ m, qty, why: `Forecast:覆盖 ${Math.round(coverDays)}d < 交期 ${m.lead_time_days}d + 7d`, urgency: coverDays / (m.lead_time_days + 7) });
      }
    }
  }

  // BTO: open SO lines on backorder SKUs with no PO yet
  const btoLines = q.all(`SELECT sl.*, s.moq, s.cost, s.supplier_id FROM so_lines sl
    JOIN skus s ON s.sku = sl.sku
    WHERE sl.status = 'open' AND sl.po_linked = 0 AND s.policy = 'backorder'`);

  needs.sort((a, b) => a.urgency - b.urgency);
  const taken = needs.slice(0, DAILY_LINE_CAP);
  const skipped = needs.length - taken.length;

  // group by supplier
  const bySupplier = new Map();
  for (const n of taken) {
    if (!bySupplier.has(n.m.supplier_id)) bySupplier.set(n.m.supplier_id, []);
    bySupplier.get(n.m.supplier_id).push(n);
  }

  let autoPOs = 0, autoLines = 0, queued = 0;

  for (const [supplierId, group] of bySupplier) {
    const value = group.reduce((s, n) => s + n.qty * n.m.cost, 0);
    const sup = q.get('SELECT name FROM suppliers WHERE id = ?', supplierId);
    if (value <= AUTO_VALUE_LIMIT) {
      const summary = EXECUTORS.create_po({ supplier_id: supplierId, lines: group.map((n) => ({ sku: n.m.sku, qty: n.qty })), source: 'mrp' });
      audit('ai-agent', 'auto:replenish', `${summary} 触发:${group.map((n) => `${n.m.sku}(${n.why})`).slice(0, 3).join('; ')}${group.length > 3 ? ` 等 ${group.length} 行` : ''}。金额 $${value.toFixed(0)} ≤ 自动阈值。`);
      autoPOs++; autoLines += group.length;
    } else {
      addAlert({
        priority: 'medium',
        title: `补货建议 $${(value / 1000).toFixed(1)}k — ${sup ? sup.name : supplierId}`,
        source: 'Replenishment Agent',
        detail: `${group.length} 行建议采购,成本 $${value.toFixed(0)} 超过自动阈值 $${AUTO_VALUE_LIMIT}。` +
          group.slice(0, 4).map((n) => `${n.m.sku} ×${n.qty}(${n.why})`).join('; ') + (group.length > 4 ? ' …' : ''),
        recommendation: '批准则按建议数量创建 PO 并进入确认跟催。',
        action: { type: 'create_po', payload: { supplier_id: supplierId, lines: group.map((n) => ({ sku: n.m.sku, qty: n.qty })), source: 'mrp' } }
      });
      queued++;
    }
  }

  // BTO always goes to a human (it commits supply against a specific customer order)
  for (const bl of btoLines) {
    const qty = Math.max(bl.moq, Math.ceil(bl.qty / bl.moq) * bl.moq);
    const sup = q.get('SELECT name FROM suppliers WHERE id = ?', bl.supplier_id);
    addAlert({
      priority: 'medium',
      title: `BTO 采购 — ${bl.sku} ×${qty}(${bl.so_id})`,
      source: 'Replenishment Agent',
      detail: `客户订单 ${bl.so_id} 需要 ${bl.sku} ×${bl.qty}(Buy-to-Backorder,MOQ ${bl.moq} → 建议 ${qty}),供应商 ${sup ? sup.name : bl.supplier_id}。`,
      recommendation: '批准则创建对单 PO;该客户行将标记为已挂钩。',
      action: { type: 'create_po', payload: { supplier_id: bl.supplier_id, lines: [{ sku: bl.sku, qty }], source: 'bto', so_line_id: bl.id } }
    });
    q.run('UPDATE so_lines SET po_linked = 1 WHERE id = ?', bl.id);
    queued++;
  }

  return { autoPOs, autoLines, queued, skipped };
}

export { scan, AUTO_VALUE_LIMIT };
