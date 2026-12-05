// Chase scheduler — the agent that does the half of a buyer's day that is
// "any update on our PO?". Runs daily: unconfirmed lines older than the
// supplier's playbook threshold get chased (one consolidated email per
// supplier, never one per line). Third chase with no reply → escalate to human.

import { q, simDate, addDays, daysBetween, addAlert, audit, event } from './db.js';

const RECHASE_GAP_DAYS = 2; // don't nag the same line two days running
const ESCALATE_AT = 3;

function run() {
  const today = simDate();
  const rows = q.all(`
    SELECT pl.*, po.created_at AS po_created, po.supplier_id
    FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
    WHERE pl.status = 'ordered'`);

  const bySupplier = new Map();
  for (const l of rows) {
    const sup = q.get('SELECT * FROM suppliers WHERE id = ?', l.supplier_id);
    if (daysBetween(l.po_created, today) <= sup.chase_after_days) continue;
    if (l.last_chased && daysBetween(l.last_chased, today) < RECHASE_GAP_DAYS) continue;
    if (l.chase_count >= ESCALATE_AT) continue; // already in human hands
    if (!bySupplier.has(sup.id)) bySupplier.set(sup.id, { sup, lines: [] });
    bySupplier.get(sup.id).lines.push(l);
  }

  let emails = 0, chasedLines = 0, escalations = 0;

  for (const { sup, lines } of bySupplier.values()) {
    const byPo = new Map();
    for (const l of lines) {
      if (!byPo.has(l.po_id)) byPo.set(l.po_id, []);
      byPo.get(l.po_id).push(l);
    }
    const body =
      `Hi ${sup.name},\n\nCould you please confirm the following open lines:\n\n` +
      [...byPo.entries()].map(([poId, ls]) =>
        `${poId}:\n` + ls.map((l) => `  - ${l.sku} ×${l.qty_ordered} (ordered ${l.po_created}, awaiting confirmation${l.chase_count ? `, reminder #${l.chase_count + 1}` : ''})`).join('\n')
      ).join('\n\n') +
      `\n\nPlease reply with promise dates per line.\nThanks,\nProcurement (automated follow-up)`;

    q.run('INSERT INTO outbox (sim_date, supplier_id, kind, subject, body) VALUES (?, ?, ?, ?, ?)',
      today, sup.id, 'chase', `Follow-up: ${[...byPo.keys()].join(', ')} confirmation`, body);
    emails++;

    for (const l of lines) {
      const newCount = l.chase_count + 1;
      q.run('UPDATE po_lines SET chase_count = ?, last_chased = ? WHERE id = ?', newCount, today, l.id);
      event(l.id, 'chased', true, `第 ${newCount} 次跟催 ${sup.name}`);
      chasedLines++;

      if (newCount >= ESCALATE_AT) {
        addAlert({
          priority: 'critical',
          title: `升级:${l.sku} 三催未确认 — ${l.po_id}`,
          source: 'Chase Agent',
          detail: `${sup.name} 对 ${l.po_id} 上的 ${l.sku} ×${l.qty_ordered} 已 ${newCount} 次跟催无回应(下单于 ${l.po_created},原承诺 ${l.original_promise || '—'})。`,
          recommendation: '需要人工介入:打电话给供应商,或评估转单到备选供应商。',
          action: { type: 'acknowledge', payload: { line_id: l.id } }
        });
        q.run('UPDATE supplier_stats SET escalations = escalations + 1 WHERE supplier_id = ?', sup.id);
        escalations++;
      }
    }
    q.run('UPDATE supplier_stats SET chases_sent = chases_sent + 1 WHERE supplier_id = ?', sup.id);
  }

  if (emails) audit('ai-agent', 'chase', `跟催 ${emails} 家供应商 / ${chasedLines} 行${escalations ? `;${escalations} 行升级人工` : ''}。`);
  return { emails, chasedLines, escalations };
}

export { run, ESCALATE_AT };
