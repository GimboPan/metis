// Autonomy rules — the L2 layer. Decides, per PO line, whether a supplier's
// reply can be applied automatically or must go to a human.
//
// The dividing line: anything that touches the demand side (an open sales
// order short of stock, or a SKU already below reorder point) goes to a human.
// Zero-judgment confirmations execute themselves and only leave an audit trail.

// ESM port: the source had THREE require('./db') sites — the top-level destructure,
// a lazy `const { nextSeq } = require('./db')` inside create_po, and an inline
// `require('./db').addDays(...)` property access. All folded into this one import.
import { q, simDate, daysBetween, addAlert, audit, event, nextSeq, addDays } from './db.js';
import { resolveRef, learnXref } from './resolve.js';
import { processSupplierMessage, supplierExecutors } from './supplier-message.js';

const AUTO_SLIP_DAYS = 3; // date slip ≤ this with no demand impact → auto-accept

function assessImpact(sku) {
  const reasons = [];
  const m = q.get('SELECT * FROM skus WHERE sku = ?', sku);
  if (!m) return reasons;
  if (m.policy !== 'backorder' && m.on_hand < m.reorder_point) {
    reasons.push(`${sku} already below reorder point (on hand ${m.on_hand} < ROP ${m.reorder_point})`);
  }
  const soLines = q.all("SELECT so_id, qty FROM so_lines WHERE sku = ? AND status = 'open'", sku);
  for (const sl of soLines) {
    if (m.on_hand < sl.qty) reasons.push(`${sku} carries open sales order ${sl.so_id} (needs ${sl.qty}, on hand ${m.on_hand})`);
  }
  return reasons;
}

function bumpStats(supplierId, fields) {
  const sets = Object.keys(fields).map((k) => `${k} = ${k} + ?`).join(', ');
  q.run(`UPDATE supplier_stats SET ${sets} WHERE supplier_id = ?`, ...Object.values(fields), supplierId);
}

function confirmLine(line, qty, date, auto, note) {
  q.run(`UPDATE po_lines SET qty_confirmed = ?, promise_date = ?, status = 'confirmed', last_supplier_touch = ? WHERE id = ?`,
    qty, date, simDate(), line.id);
  event(line.id, date === line.original_promise && qty === line.qty_ordered ? 'confirmed' : 'date_change',
    auto, note || `${line.sku} ×${qty} → ${date}`);
}

export function validIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function splitProblem(line, parts, expectedQty) {
  if (!line || !['ordered', 'confirmed'].includes(line.status)) return 'The original order line is no longer open.';
  if (expectedQty != null && line.qty_ordered !== expectedQty) return 'The original line quantity changed after this proposal was created.';
  if (line.qty_confirmed > 0 && line.qty_confirmed !== line.qty_ordered) return 'The committed quantity differs from the order. Reconcile that quantity change before splitting.';
  const matches = q.all("SELECT id FROM po_lines WHERE po_id = ? AND sku = ? AND status IN ('ordered','confirmed')", line.po_id, line.sku);
  if (matches.length !== 1) return 'Several open lines share this SKU. Match the supplier reply to a specific PO line first.';
  if (line.qty_received > 0 || line.qty_shipped > 0 ||
      q.get('SELECT id FROM product_receipts WHERE po_id = ? AND sku = ? LIMIT 1', line.po_id, line.sku) ||
      q.get('SELECT id FROM delivery_schedules WHERE po_id = ? AND sku = ? LIMIT 1', line.po_id, line.sku)) {
    return 'Shipment or receipt activity already exists. Reconcile the remaining quantity before splitting.';
  }
  if (!Array.isArray(parts) || parts.length < 2) return 'A split needs at least two complete shipment parts.';
  if (parts.some((part) => !part || !Number.isSafeInteger(part.qty) || part.qty <= 0 || !validIsoDate(part.date))) {
    return 'Every split part needs a positive whole quantity and a valid YYYY-MM-DD date.';
  }
  const total = parts.reduce((sum, part) => sum + part.qty, 0);
  if (total !== line.qty_ordered) return `Split quantities total ${total}; the original line is ${line.qty_ordered}. Reconcile the difference first.`;
  return null;
}

function matchingAlert(po, supplier, sku, detail, reason) {
  return addAlert({
    priority: 'medium', title: `${sku} needs line reconciliation — ${po.id}`,
    source: 'Procurement Agent', detail: `${supplier.name}: ${detail} ${reason}`,
    recommendation: 'Take ownership, confirm the supplier’s intended PO line and quantities, then record the follow-up outcome. This alert does not change an order.',
    action: { type: 'acknowledge', payload: { po_id: po.id, sku } }
  });
}

// Previously saved proposals must pass the same checks as new ones. Keep the
// exception and its history, but turn an unsafe proposal into a follow-up task.
export function reconcileSavedSplitAlerts() {
  const pending = q.all("SELECT * FROM alerts WHERE action_type = 'apply_split' AND status IN ('open','snoozed')");
  let blocked = 0;
  for (const alert of pending) {
    let payload, problem;
    try {
      payload = JSON.parse(alert.action_payload || '{}');
      const line = q.get('SELECT * FROM po_lines WHERE id = ?', payload.line_id);
      problem = splitProblem(line, payload.parts, payload.expected_qty);
    } catch {
      problem = 'The saved proposal is incomplete and needs manual reconciliation.';
    }
    if (!problem) continue;
    q.run(`UPDATE alerts SET title = ?, detail = ?, recommendation = ?, action_type = 'acknowledge', action_payload = ? WHERE id = ?`,
      'Split proposal needs reconciliation', `Earlier split proposal blocked: ${problem} Original proposal: ${alert.detail}`,
      'Take ownership, reconcile the intended PO line and shipment quantities, then record the outcome. No order was changed.',
      JSON.stringify({ line_id: payload?.line_id ?? null }), alert.id);
    audit('simulation validation', 'proposal:blocked', `${alert.id}: ${problem} Existing order data retained.`);
    blocked++;
  }
  return blocked;
}

// ---------- main pipeline: one supplier reply → line updates / alerts ----------

function processConfirmation(x, opts = {}) {
  if (x.schema_version === 2) return processSupplierMessage(x);
  const out = { autoCount: 0, alerts: [], notes: [] };

  const po = x.po_number ? q.get('SELECT * FROM purchase_orders WHERE id = ?', x.po_number) : null;
  if (!po) {
    out.alerts.push(addAlert({
      priority: 'medium',
      title: 'Unmatched vendor email',
      source: 'Procurement Agent',
      detail: `Email could not be matched to any open PO (extracted reference: ${x.po_number || 'none'}).`,
      recommendation: 'Acknowledge and hand to the buyer for manual matching.',
      action: { type: 'acknowledge', payload: {} }
    }));
    out.notes.push('PO unmatched');
    return out;
  }

  const supplier = q.get('SELECT * FROM suppliers WHERE id = ?', po.supplier_id);
  const openLines = q.all("SELECT * FROM po_lines WHERE po_id = ? AND status IN ('ordered','confirmed')", po.id);
  bumpStats(supplier.id, { responses: 1, total_response_days: Math.max(0, daysBetween(po.created_at, simDate())) });

  // Case 1 — blanket confirmation: every awaiting line confirms at original promise. Zero judgment → auto.
  if (x.confirm_all) {
    let n = 0;
    for (const line of openLines.filter((l) => l.status === 'ordered')) {
      confirmLine(line, line.qty_ordered, line.promise_date, true);
      n++;
    }
    bumpStats(supplier.id, { confirmations: n });
    out.autoCount += n;
    out.notes.push(`blanket confirmation: ${n} lines auto-confirmed`);
    audit('ai-agent', 'auto:confirm_all', `${po.id} — ${supplier.name} blanket confirmation; ${n} lines auto-written.`);
    return out;
  }

  // Group known aliases by SKU, but never infer a PO line from the SKU alone
  // when that SKU appears on more than one open line.
  const byRef = new Map();
  for (const l of (x.lines || [])) {
    if (!l.ref) continue;
    const resolved = resolveRef(supplier.id, l.ref);
    const key = resolved.sku || `unresolved:${l.ref}`;
    if (!byRef.has(key)) byRef.set(key, { ref: l.ref, res: resolved, entries: [] });
    byRef.get(key).entries.push(l);
  }

  for (const { ref, res, entries } of byRef.values()) {

    // 2a — unknown part number → xref learning queue (human resolves once, learned forever)
    if (res.unresolved) {
      const guess = res.candidates[0] || null;
      const e = entries[0];
      const canApplyGuess = guess && entries.length === 1 && openLines.filter((line) => line.sku === guess).length === 1;
      out.alerts.push(addAlert({
        priority: 'medium',
        title: `Unknown part number ${ref} — ${supplier.name}`,
        source: 'Resolution Agent',
        detail: `The reply for ${po.id} references unmapped part number "${ref}" (qty ${e.qty ?? '?'}, date ${e.promise_date ?? '?'}).` +
          (res.candidates.length ? ` Candidates: ${res.candidates.join(', ')}.` : ''),
        recommendation: canApplyGuess
          ? `Approve to learn the mapping ${ref} → ${guess} and apply this line's confirmation; this part number goes touchless from now on.`
          : 'Take ownership and establish the internal SKU and exact PO line before recording a follow-up outcome. No order change can be inferred from this reply.',
        action: canApplyGuess
          ? { type: 'learn_xref', payload: { supplier_id: supplier.id, partno: ref, sku: guess, po_id: po.id, qty: e.qty, new_date: e.promise_date } }
          : { type: 'acknowledge', payload: {} }
      }));
      out.notes.push(`unknown part number ${ref}`);
      continue;
    }

    const matches = openLines.filter((l) => l.sku === res.sku);
    if (matches.length > 1) {
      out.alerts.push(matchingAlert(po, supplier, res.sku,
        `Open PO lines ${matches.map((line) => `${line.line_no} (×${line.qty_ordered})`).join(', ')} share this SKU.`,
        'The reply does not identify which order line each quantity belongs to.'));
      out.notes.push(`${res.sku} ambiguous PO line; no order changes`);
      continue;
    }
    const line = matches[0];
    if (!line) { out.notes.push(`${res.sku} not on ${po.id}`); continue; }

    // 2b — split shipment (two entries, one SKU) → human
    if (entries.length > 1) {
      const parts = entries.map((e) => ({ qty: e.qty, date: e.promise_date }));
      const problem = splitProblem(line, parts);
      if (problem) {
        out.alerts.push(matchingAlert(po, supplier, line.sku,
          `The proposed parts are ${entries.map((e) => `${e.qty ?? '?'} on ${e.promise_date ?? '?'}`).join(' + ')}.`, problem));
        out.notes.push(`${line.sku} invalid split; no order changes`);
        continue;
      }
      out.alerts.push(addAlert({
        priority: 'medium',
        title: `${line.sku} split shipment — ${po.id}`,
        source: 'Procurement Agent',
        detail: `${supplier.name} splits ${line.sku} ×${line.qty_ordered} into: ` +
          entries.map((e) => `${e.qty ?? '?'} on ${e.promise_date ?? '?'}`).join(' + ') + '.',
        recommendation: 'Approve the checked split in the browser simulation. The total order quantity stays unchanged; both dates enter tracking.',
        action: { type: 'apply_split', payload: { line_id: line.id, expected_qty: line.qty_ordered, parts } }
      }));
      bumpStats(supplier.id, { promise_changes: 1 });
      out.notes.push(`${line.sku} split`);
      continue;
    }

    const e = entries[0];
    const qty = e.qty ?? line.qty_ordered;
    const date = e.promise_date || line.promise_date;
    const slip = daysBetween(line.original_promise, date);

    // 2c — qty mismatch → human
    if (qty !== line.qty_ordered) {
      const impact = qty < line.qty_ordered ? assessImpact(line.sku) : [];
      out.alerts.push(addAlert({
        priority: impact.length ? 'critical' : 'medium',
        title: `${line.sku} qty mismatch — ${po.id}`,
        source: 'Procurement Agent',
        detail: `Ordered ${line.qty_ordered}; ${supplier.name} commits ${qty} (${date}).` +
          (impact.length ? ' Impact: ' + impact.join('; ') : '') +
          (x.reason ? ` Reason: "${x.reason}"` : ''),
        recommendation: qty > line.qty_ordered
          ? 'Likely MOQ rounding. Approve to write back the committed qty.'
          : 'Short supply. Approve to write back the committed qty; the gap enters the next replenishment scan.',
        action: { type: 'apply_line_change', payload: { line_id: line.id, qty_confirmed: qty, new_date: date } }
      }));
      out.notes.push(`${line.sku} qty mismatch`);
      continue;
    }

    // 2d — date slip
    if (slip !== 0) {
      const impact = assessImpact(line.sku);
      bumpStats(supplier.id, { promise_changes: 1 });
      if (slip <= AUTO_SLIP_DAYS && impact.length === 0) {
        confirmLine(line, qty, date, true, `${line.sku} rescheduled ${line.original_promise} → ${date} (+${slip}d, no demand impact)`);
        out.autoCount++;
        audit('ai-agent', 'auto:date_change', `${po.id} ${line.sku} slipped +${slip}d, no demand impact — auto-accepted.`);
      } else {
        out.alerts.push(addAlert({
          priority: impact.length ? 'critical' : 'medium',
          title: `${line.sku} reschedule ${slip > 0 ? '+' : ''}${slip}d — ${po.id}`,
          source: 'Procurement Agent',
          detail: `${supplier.name} moves ${line.sku} from ${line.original_promise} to ${date}.` +
            (impact.length ? ' Impact: ' + impact.join('; ') + '.' : ' No direct demand impact yet.') +
            (x.reason ? ` Reason: "${x.reason}"` : ''),
          recommendation: impact.length
            ? 'Approve to record the new promise date in the simulation. Contacting affected customers and assessing expedite or re-source options remain separate human follow-up.'
            : 'Approve to write back the new promise date.',
          action: { type: 'update_line_promise', payload: { line_id: line.id, new_date: date, qty } }
        }));
        out.notes.push(`${line.sku} reschedule +${slip}d for review`);
      }
      continue;
    }

    // 2e — clean line confirm → auto
    confirmLine(line, qty, date, true);
    bumpStats(supplier.id, { confirmations: 1 });
    out.autoCount++;
  }

  if (out.autoCount) audit('ai-agent', 'auto:confirm', `${po.id} — ${out.autoCount} zero-judgment confirmations auto-written.`);
  return out;
}

// ---------- executors (run on human approval) ----------

const EXECUTORS = {
  ...supplierExecutors,
  update_line_promise(p) {
    const line = q.get('SELECT * FROM po_lines WHERE id = ?', p.line_id);
    if (!line || !['ordered', 'confirmed'].includes(line.status)) throw new Error('The order line is no longer open. Review the current order first.');
    if (!validIsoDate(p.new_date)) throw new Error('A valid promise date is required.');
    confirmLine(line, p.qty ?? line.qty_ordered, p.new_date, false);
    return `${line.sku} promise date ${line.promise_date} → ${p.new_date} written back to ERP.`;
  },

  apply_line_change(p) {
    const line = q.get('SELECT * FROM po_lines WHERE id = ?', p.line_id);
    if (!line || !['ordered', 'confirmed'].includes(line.status)) throw new Error('The order line is no longer open. Review the current order first.');
    if (!Number.isSafeInteger(p.qty_confirmed) || p.qty_confirmed <= 0 || !validIsoDate(p.new_date || line.promise_date)) {
      throw new Error('A positive whole quantity and valid promise date are required.');
    }
    confirmLine(line, p.qty_confirmed, p.new_date || line.promise_date, false, `${line.sku} qty adjusted ${line.qty_ordered} → ${p.qty_confirmed}`);
    const gap = line.qty_ordered - p.qty_confirmed;
    if (gap > 0) q.run('UPDATE skus SET on_order = on_order - ? WHERE sku = ?', gap, line.sku);
    return `${line.sku} written back at committed qty ${p.qty_confirmed}` + (gap > 0 ? `; gap of ${gap} released into the replenishment scan.` : '.');
  },

  apply_split(p) {
    const line = q.get('SELECT * FROM po_lines WHERE id = ?', p.line_id);
    const problem = splitProblem(line, p.parts, p.expected_qty);
    if (problem) throw new Error(`Split blocked: ${problem}`);
    const parts = p.parts;
    const [first, ...rest] = parts;
    // Partition the original quantity; do not add the remaining parts on top of it.
    q.run('UPDATE po_lines SET qty_ordered = ? WHERE id = ?', first.qty, line.id);
    confirmLine(line, first.qty, first.date, false, `${line.sku} split part 1 ×${first.qty} → ${first.date}`);
    let n = q.get('SELECT MAX(line_no) AS n FROM po_lines WHERE po_id = ?', line.po_id).n;
    for (const part of rest) {
      n++;
      const inserted = q.run(`INSERT INTO po_lines (po_id, line_no, sku, qty_ordered, qty_confirmed, promise_date, original_promise, status, last_supplier_touch, purch_price, purch_currency, shipment_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?)`,
        line.po_id, n, line.sku, part.qty, part.qty, part.date, line.original_promise, simDate(),
        line.purch_price, line.purch_currency, `SH-${line.po_id}-${n}`);
      event(inserted.lastInsertRowid, 'confirmed', false, `${line.sku} split part ×${part.qty} → ${part.date}`);
    }
    return `${line.sku} split into ${parts.length} parts in the simulation; total ${line.qty_ordered} unchanged: ` + parts.map((x) => `×${x.qty} ${x.date}`).join(' + ');
  },

  learn_xref(p) {
    const matches = p.po_id
      ? q.all("SELECT * FROM po_lines WHERE po_id = ? AND sku = ? AND status IN ('ordered','confirmed')", p.po_id, p.sku)
      : [];
    if (p.po_id && matches.length !== 1) throw new Error('Match this reference to one open PO line before applying it.');
    learnXref(p.supplier_id, p.partno, p.sku, 'human');
    let applied = '';
    if (p.po_id) {
      const line = matches[0];
      if (line) {
        confirmLine(line, p.qty ?? line.qty_ordered, p.new_date || line.promise_date, false, `${line.sku} confirmation applied via learned xref`);
        applied = `; confirmation applied to the ${p.sku} line on ${p.po_id}`;
      }
    }
    return `Mapping learned: ${p.partno} → ${p.sku} (touchless from now on)${applied}.`;
  },

  create_po(p) {
    const poId = nextSeq('po_seq', 'PO-2026-');
    q.run('INSERT INTO purchase_orders (id, supplier_id, created_at, source, status) VALUES (?, ?, ?, ?, ?)',
      poId, p.supplier_id, simDate(), p.source || 'mrp', 'open');
    let n = 0;
    for (const l of p.lines) {
      n++;
      const m = q.get('SELECT * FROM skus WHERE sku = ?', l.sku);
      const promise = addDays(simDate(), m ? m.lead_time_days : 21);
      q.run(`INSERT INTO po_lines (po_id, line_no, sku, qty_ordered, promise_date, original_promise, status, purch_price, purch_currency, shipment_id)
             VALUES (?, ?, ?, ?, ?, ?, 'ordered', ?, ?, ?)`,
        poId, n, l.sku, l.qty, promise, promise, m ? m.cost : null, m ? m.purch_currency : 'NZD', `SH-${poId}-${n}`);
      q.run('UPDATE skus SET on_order = on_order + ? WHERE sku = ?', l.qty, l.sku);
    }
    const sup = q.get('SELECT name FROM suppliers WHERE id = ?', p.supplier_id);
    return `${poId} created — ${n} lines to ${sup ? sup.name : p.supplier_id}; confirmation chasing scheduled.`;
  },

  update_lead_time(p) {
    const sup = q.get('SELECT * FROM suppliers WHERE id = ?', p.supplier_id);
    if (!sup) throw new Error('Vendor not found.');
    q.run('UPDATE suppliers SET lead_time_master = ? WHERE id = ?', p.new_days, p.supplier_id);
    q.run('UPDATE skus SET lead_time_days = lead_time_days + ? WHERE supplier_id = ?', p.new_days - sup.lead_time_master, p.supplier_id);
    return `${sup.name} master lead time ${sup.lead_time_master}d → ${p.new_days}d; lead-time and reorder-point baselines adjusted for all this vendor's SKUs.`;
  },

  acknowledge() {
    throw new Error('This alert needs a recorded human follow-up; taking ownership does not execute a business action.');
  }
};

export { processConfirmation, assessImpact, EXECUTORS, AUTO_SLIP_DAYS };
