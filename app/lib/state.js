// Read-model — lifted verbatim from the v1 reference engine's server.js (buildState + touchlessSeries).
// Pure functions over q.*; every view renders from buildState()'s shape, so it must match
// the original exactly. Only change vs source: ESM imports + ai.hasKey/ai.MODEL → named imports.

import { q, simDate, addDays } from './db.js';
import { hasKey, MODEL } from './ai.js';

export function touchlessSeries(days = 14) {
  const today = simDate();
  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = addDays(today, -i);
    const row = q.get(`SELECT
        SUM(CASE WHEN auto = 1 THEN 1 ELSE 0 END) AS auto,
        SUM(CASE WHEN auto = 0 THEN 1 ELSE 0 END) AS manual
      FROM line_events WHERE sim_date = ? AND kind IN ('confirmed','date_change')`, d);
    const auto = row.auto || 0, manual = row.manual || 0;
    series.push({ date: d, auto, manual, rate: auto + manual ? auto / (auto + manual) : null });
  }
  return series;
}

export function buildState() {
  const today = simDate();
  const weekAgo = addDays(today, -6);

  const week = q.get(`SELECT
      SUM(CASE WHEN auto = 1 THEN 1 ELSE 0 END) AS auto,
      SUM(CASE WHEN auto = 0 THEN 1 ELSE 0 END) AS manual
    FROM line_events WHERE sim_date >= ? AND kind IN ('confirmed','date_change')`, weekAgo);
  const autoWeek = week.auto || 0, manualWeek = week.manual || 0;

  const newLinesWeek = q.get(`SELECT COUNT(*) AS n FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id WHERE po.created_at >= ?`, weekAgo).n;

  const kpis = {
    simDate: today,
    skuCount: q.get('SELECT COUNT(*) AS n FROM skus').n,
    belowRop: q.get("SELECT COUNT(*) AS n FROM skus WHERE policy != 'backorder' AND on_hand + on_order < reorder_point").n,
    posOpen: q.get("SELECT COUNT(*) AS n FROM purchase_orders WHERE status = 'open'").n,
    linesOrdered: q.get("SELECT COUNT(*) AS n FROM po_lines WHERE status = 'ordered'").n,
    linesConfirmed: q.get("SELECT COUNT(*) AS n FROM po_lines WHERE status = 'confirmed'").n,
    newLinesWeek,
    processedWeek: autoWeek + manualWeek,
    autoWeek,
    touchlessWeek: autoWeek + manualWeek ? autoWeek / (autoWeek + manualWeek) : null,
    alertsOpen: q.get("SELECT COUNT(*) AS n FROM alerts WHERE status IN ('open','snoozed','in_progress')").n,
    xrefLearned: q.get("SELECT COUNT(*) AS n FROM sku_xref WHERE source = 'human'").n
  };

  const suppliers = q.all(`
    SELECT s.*, st.responses, st.total_response_days, st.confirmations, st.promise_changes,
           st.chases_sent, st.escalations, st.otif_hits, st.otif_total, st.lead_samples,
           (SELECT COUNT(*) FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
            WHERE po.supplier_id = s.id AND pl.status = 'ordered') AS lines_waiting,
           (SELECT COUNT(*) FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
            WHERE po.supplier_id = s.id AND pl.status = 'confirmed') AS lines_confirmed
    FROM suppliers s JOIN supplier_stats st ON st.supplier_id = s.id`)
    .map((s) => {
      const samples = JSON.parse(s.lead_samples || '[]').slice(-10);
      const leadActual = samples.length >= 3 ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : null;
      return {
        id: s.id, name: s.name, style: s.confirm_style, hint: s.prompt_hint,
        chase_after_days: s.chase_after_days, lead_master: s.lead_time_master,
        lead_actual: leadActual, drift: leadActual != null && leadActual >= s.lead_time_master + 5,
        avg_response: s.responses ? Math.round((s.total_response_days / s.responses) * 10) / 10 : null,
        confirmations: s.confirmations, promise_changes: s.promise_changes,
        chases_sent: s.chases_sent, escalations: s.escalations,
        otif: s.otif_total ? Math.round((s.otif_hits / s.otif_total) * 100) : null,
        lines_waiting: s.lines_waiting, lines_confirmed: s.lines_confirmed
      };
    });

  const poBoard = q.all(`
    SELECT pl.*, po.supplier_id, po.created_at AS po_created, po.source, s.name AS supplier_name,
           k.name AS sku_name
    FROM po_lines pl
    JOIN purchase_orders po ON po.id = pl.po_id
    JOIN suppliers s ON s.id = po.supplier_id
    LEFT JOIN skus k ON k.sku = pl.sku
    WHERE pl.status IN ('ordered','confirmed')
    ORDER BY pl.status = 'ordered' DESC, pl.promise_date ASC
    LIMIT 400`);

  return {
    documents:q.all('SELECT * FROM intake_documents ORDER BY id'),
    deliverySchedules:q.all('SELECT * FROM delivery_schedules ORDER BY po_id,leg'),
    inventory:q.all("SELECT sku, SUM(physical_qty) physical, SUM(reserved) reserved, SUM(CASE WHEN qa_status='Released' AND (expiry_date IS NULL OR expiry_date>=?) THEN MAX(0,physical_qty-reserved) ELSE 0 END) atp FROM inventory_batches GROUP BY sku",today),
    ai: { hasKey, model: MODEL },
    kpis,
    touchless: touchlessSeries(14),
    alerts: {
      open: q.all("SELECT * FROM alerts WHERE status IN ('open','snoozed','in_progress') ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, created_at DESC LIMIT 120"),
      recent: q.all("SELECT * FROM alerts WHERE status IN ('done','dismissed') ORDER BY resolved_at DESC LIMIT 20")
    },
    autoFeed: q.all(`SELECT le.*, pl.sku, pl.po_id FROM line_events le LEFT JOIN po_lines pl ON pl.id = le.po_line_id
                     WHERE le.auto = 1 AND le.kind != 'chased' ORDER BY le.id DESC LIMIT 40`),
    suppliers,
    poBoard,
    inbox: q.all('SELECT * FROM inbox ORDER BY id DESC LIMIT 40'),
    outbox: q.all('SELECT * FROM outbox ORDER BY id DESC LIMIT 25'),
    audit: q.all('SELECT * FROM audit ORDER BY id DESC LIMIT 80')
  };
}
