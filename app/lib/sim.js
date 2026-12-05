// World simulator — the load generator that makes the agent measurable.
// Each simulated day: demand draws down stock, the replenishment agent orders,
// suppliers reply in their own voice (clean / slips / splits / qty mismatches /
// unmapped part numbers, per their behavioural profile), the AI inbox processes
// every reply, the chase agent nags the silent ones, goods arrive, scorecards
// and lead-time drift update. Seeded per-day so a reset replays identically.

import { q, simDate, setSimDate, getSetting, addDays, daysBetween, addAlert, audit, nextSeq } from './db.js';
import * as ai from './simulation-ai.js';
import * as rules from './rules.js';
import * as replenish from './replenish.js';
import * as chase from './chase.js';
import * as erp from './erp.js';

function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const dateSeed = (d) => [...d].reduce((s, c) => (s * 31 + c.charCodeAt(0)) >>> 0, 7);

// Deterministic replacement for `ORDER BY RANDOM() LIMIT 1`. SQLite's RANDOM()
// is non-deterministic and breaks "reset → identical replay". Instead we pull
// the candidate rows in a STABLE order (explicit ORDER BY on the key) and pick
// one with the per-day seeded PRNG, so each sim-day replays identically.
function pickRand(rand, rows) {
  if (!rows.length) return undefined;
  return rows[Math.floor(rand() * rows.length)];
}

const DELAY_REASONS = [
  'raw material shortage', 'production backlog', 'QA hold on the lot',
  'capacity constraints this month', 'carrier pickup delay', 'component supplier slipped on us'
];

// ---------- supplier reply generation (each in their own format) ----------

function refFor(rand, sup, sku) {
  if (!sup.uses_own_partno) return sku;
  const x = q.get('SELECT supplier_partno FROM sku_xref WHERE supplier_id = ? AND sku = ?', sup.id, sku);
  if (x) return x.supplier_partno;
  // unmapped catalogue number — fuel for the xref-learning loop
  const prefix = sup.id === 'SUP-02' ? 'MMC' : 'HVO';
  return `${prefix}-${90000 + Math.floor(rand() * 9000)}`;
}

function composeReply(rand, sup, poId, lineSpecs) {
  // lineSpecs: { sku, ref, kind: clean|slip|split|qty, qty, date, parts, reason }
  const pickReason = () => DELAY_REASONS[Math.floor(rand() * DELAY_REASONS.length)];
  const allClean = lineSpecs.every((l) => l.kind === 'clean');

  if (sup.confirm_style === 'terse') {
    if (allClean) {
      return { subject: `RE: ${poId}`, body: `${poId} all lines confirmed as scheduled.` };
    }
    const rows = lineSpecs.map((l) => {
      if (l.kind === 'clean') return `${l.ref} qty ${l.qty} ok for ${l.date}`;
      if (l.kind === 'slip') return `${l.ref} pushed to ${l.date} (${l.reason || pickReason()})`;
      if (l.kind === 'qty') return `${l.ref} only ${l.qty} of ${l.ordered} available, ship ${l.date}`;
      return `${l.ref} qty ${l.parts[0].qty} ship ${l.parts[0].date}, balance qty ${l.parts[1].qty} ship ${l.parts[1].date}`;
    });
    return { subject: `RE: ${poId}`, body: `${poId}:\n` + rows.join('\n') };
  }

  // body_table & own_partno styles share a tabular body
  const rows = [];
  for (const l of lineSpecs) {
    if (l.kind === 'split') {
      rows.push(`${l.ref} | qty ${l.parts[0].qty} | ship ${l.parts[0].date}`);
      rows.push(`${l.ref} | qty ${l.parts[1].qty} | ship ${l.parts[1].date} (balance)`);
    } else if (l.kind === 'slip') {
      rows.push(`${l.ref} | qty ${l.qty} | ship ${l.date} (revised — ${l.reason || pickReason()})`);
    } else if (l.kind === 'qty') {
      rows.push(`${l.ref} | qty ${l.qty} | ship ${l.date}`);
    } else {
      rows.push(`${l.ref} | qty ${l.qty} | ship ${l.date}`);
    }
  }
  return {
    subject: `${poId} order confirmation — ${sup.name}`,
    body: `Hello,\n\nConfirming ${poId}:\n\n${rows.join('\n')}\n\nBest regards,\n${sup.name}`
  };
}

function generateSupplierReplies(rand, today, log) {
  const pos = q.all(`
    SELECT po.*, COUNT(pl.id) AS waiting, MAX(pl.chase_count) AS max_chase
    FROM purchase_orders po JOIN po_lines pl ON pl.po_id = po.id AND pl.status = 'ordered'
    WHERE po.status = 'open' GROUP BY po.id`);

  let emails = 0;
  for (const po of pos) {
    const sup = q.get('SELECT * FROM suppliers WHERE id = ?', po.supplier_id);
    const p = Math.min(0.95, 1 / sup.avg_response_days + 0.3 * (po.max_chase || 0));
    if (rand() > p) continue;

    let lines = q.all("SELECT * FROM po_lines WHERE po_id = ? AND status = 'ordered'", po.id);
    // slow partial responders only address some lines
    if (sup.avg_response_days > 4 && lines.length > 2) {
      lines = lines.filter(() => rand() < 0.6);
      if (!lines.length) continue;
    }

    const specs = lines.map((l) => {
      const ref = refFor(rand, sup, l.sku);
      if (rand() < sup.reliability) {
        return { sku: l.sku, ref, kind: 'clean', qty: l.qty_ordered, date: l.promise_date };
      }
      const r = rand();
      if (r < 0.5) { // date slip +3..+21
        const slip = 3 + Math.floor(rand() * 19);
        return { sku: l.sku, ref, kind: 'slip', qty: l.qty_ordered, date: addDays(l.original_promise, slip), reason: DELAY_REASONS[Math.floor(rand() * DELAY_REASONS.length)] };
      }
      if (r < 0.7 && l.qty_ordered >= 10) { // split
        const q1 = Math.max(1, Math.floor(l.qty_ordered * (0.4 + rand() * 0.3)));
        return { sku: l.sku, ref, kind: 'split', parts: [{ qty: q1, date: l.promise_date }, { qty: l.qty_ordered - q1, date: addDays(l.promise_date, 7 + Math.floor(rand() * 14)) }] };
      }
      if (r < 0.85) { // qty mismatch (short or MOQ round-up)
        const short = rand() < 0.7;
        const qn = short ? Math.max(1, Math.floor(l.qty_ordered * (0.5 + rand() * 0.4))) : l.qty_ordered + Math.floor(rand() * 3 + 1) * 5;
        return { sku: l.sku, ref, kind: 'qty', qty: qn, ordered: l.qty_ordered, date: l.promise_date };
      }
      return null; // line silently omitted — stays awaiting, chase will catch it
    }).filter(Boolean);

    if (!specs.length) continue;
    const mail = composeReply(rand, sup, po.id, specs);
    q.run('INSERT INTO inbox (sim_date, channel, supplier_id, subject, body) VALUES (?, ?, ?, ?, ?)',
      today, 'po_confirmation', sup.id, mail.subject, mail.body);
    emails++;
  }
  if (emails) log.push(`📥 ${emails} 封供应商回复到达收件箱`);
  return emails;
}

// ---------- inbox auto-processing (the agent at work) ----------

async function processInbox(log) {
  const pending = q.all("SELECT * FROM inbox WHERE status = 'pending'");
  let auto = 0, review = 0;
  for (const item of pending) {
    try {
      const { data, engine } = await ai.extract(item.body);
      const out = rules.processConfirmation(data, { source: 'inbox' });
      auto += out.autoCount;
      review += out.alerts.length;
      const result = `${out.autoCount} 行自动写回` + (out.alerts.length ? `;${out.alerts.length} 项待审 (${out.notes.join('; ')})` : '');
      q.run("UPDATE inbox SET status = 'processed', engine = ?, result = ? WHERE id = ?", engine, result, item.id);
    } catch (err) {
      q.run("UPDATE inbox SET status = 'processed', engine = 'error', result = ? WHERE id = ?", String(err.message), item.id);
    }
  }
  if (pending.length) log.push(`🤖 处理 ${pending.length} 封:${auto} 行自动写回,${review} 项进人工队列`);
  return { auto, review };
}

// ---------- demand, shipping of sales, receiving ----------

function demandTick(rand, today, log) {
  const movers = q.all("SELECT sku, on_hand, weekly_demand FROM skus WHERE weekly_demand > 0");
  let units = 0;
  for (const m of movers) {
    const lambda = m.weekly_demand / 7;
    // cheap poisson-ish draw
    let draw = Math.floor(lambda);
    if (rand() < lambda - draw) draw++;
    if (draw > 0) {
      // P2: consume FEFO from inventory_batches (earliest expiry first); on_hand re-synced inside.
      const shortage = erp.consumeFEFO(m.sku, draw);
      units += draw - shortage;
    }
  }

  // a couple of new sales orders a day (sometimes BTO — fuels the BTO pipeline)
  const nSO = rand() < 0.65 ? 1 : 2;
  for (let i = 0; i < nSO; i++) {
    const soId = nextSeq('so_seq', 'SO-2026-');
    // Deterministic pick (was ORDER BY RANDOM() LIMIT 1): stable id order + seeded rng.
    const cust = pickRand(rand, q.all('SELECT id FROM customers ORDER BY id'));
    q.run('INSERT INTO sales_orders (id, customer_id, created_at, status) VALUES (?, ?, ?, ?)', soId, cust.id, today, 'open');
    const wantBto = rand() < 0.35;
    // Deterministic pick (was ORDER BY RANDOM() LIMIT 1): stable sku order + seeded rng.
    const sk = wantBto
      ? pickRand(rand, q.all("SELECT * FROM skus WHERE policy = 'backorder' ORDER BY sku"))
      : pickRand(rand, q.all("SELECT * FROM skus WHERE policy != 'backorder' ORDER BY sku"));
    const soQty = sk.policy === 'backorder' ? 5 + Math.floor(rand() * 35) : Math.max(2, Math.round(sk.on_hand * (0.1 + rand() * 0.3)));
    q.run('INSERT INTO so_lines (so_id, sku, qty, price, requested_date, status, po_linked) VALUES (?, ?, ?, ?, ?, ?, ?)',
      soId, sk.sku, soQty, sk.price, addDays(today, 7 + Math.floor(rand() * 21)), 'open', sk.policy === 'backorder' ? 0 : 1);
  }

  // ship sales orders whose date has come and stock allows
  const due = q.all("SELECT sl.*, s.on_hand FROM so_lines sl JOIN skus s ON s.sku = sl.sku WHERE sl.status = 'open' AND sl.requested_date <= ?", today);
  let shipped = 0;
  for (const sl of due) {
    if (sl.on_hand >= sl.qty) {
      erp.consumeFEFO(sl.sku, sl.qty); // P2: FEFO drawdown; on_hand re-synced inside
      q.run("UPDATE so_lines SET status = 'shipped' WHERE id = ?", sl.id);
      shipped++;
    }
  }
  q.run("UPDATE sales_orders SET status = 'closed' WHERE id NOT IN (SELECT DISTINCT so_id FROM so_lines WHERE status = 'open') AND status = 'open'");
  log.push(`🛒 需求消耗 ${units} 件,${shipped} 个客户行发货`);
}

function receiveGoods(today, log) {
  // hidden truth the drift agent is meant to discover: unreliable suppliers
  // deliver days after the date they confirmed (lag ≈ (1-reliability) × 12)
  const lagOf = {};
  for (const s of q.all('SELECT id, reliability FROM suppliers')) {
    lagOf[s.id] = Math.max(0, Math.round((1 - s.reliability) * 14) - 1);
  }
  const due = q.all(`
    SELECT pl.*, po.created_at AS po_created, po.supplier_id
    FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
    WHERE pl.status = 'confirmed' AND pl.promise_date <= ? AND NOT EXISTS (SELECT 1 FROM fulfillment_events f WHERE f.po_line_id=pl.id) AND NOT EXISTS (SELECT 1 FROM fulfillment_exceptions e WHERE e.po_line_id=pl.id AND e.kind IN ('short','over'))`, today)
    .filter((l) => addDays(l.promise_date, lagOf[l.supplier_id] || 0) <= today);
  let lines = 0;
  for (const l of due) {
    const recvQty = l.qty_confirmed || l.qty_ordered;
    q.run("UPDATE po_lines SET qty_received = ?, status = 'received' WHERE id = ?", recvQty, l.id);
    // P2: receive → GRN row + new batch (the bulk world auto-passes QA; the pilot/receipt
    // layer demonstrates the explicit Quarantine→QA-release gate). on_hand re-synced from batches.
    const grn = nextSeq('grn_seq', 'GRN-');
    const batchNo = `${l.sku}-${grn}`;
    const exp = addDays(today, 540);
    q.run(`INSERT INTO product_receipts (grn, receipt_date, po_id, shipment_id, sku, received_qty, good_qty, batch_number, expiry_date, location, po_line_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'MAIN', ?)`,
      grn, today, l.po_id, l.shipment_id || null, l.sku, recvQty, recvQty, batchNo, exp, l.id);
    q.run(`INSERT INTO inventory_batches (sku, batch_number, expiry_date, physical_qty, reserved, qa_status, location)
           VALUES (?, ?, ?, ?, 0, 'Released', 'MAIN')`, l.sku, batchNo, exp, recvQty);
    q.run('UPDATE skus SET on_order = MAX(0, on_order - ?) WHERE sku = ?', recvQty, l.sku);
    erp.syncOnHand(l.sku);
    const onTime = daysBetween(l.original_promise, today) <= 2; // OTIF vs original promise, 2-day grace
    const stats = q.get('SELECT lead_samples FROM supplier_stats WHERE supplier_id = ?', l.supplier_id);
    const samples = JSON.parse(stats.lead_samples);
    samples.push(daysBetween(l.po_created, today));
    q.run('UPDATE supplier_stats SET otif_total = otif_total + 1, otif_hits = otif_hits + ?, lead_samples = ? WHERE supplier_id = ?',
      onTime ? 1 : 0, JSON.stringify(samples.slice(-30)), l.supplier_id);
    lines++;
  }
  q.run(`UPDATE purchase_orders SET status = 'received' WHERE status = 'open' AND id NOT IN
         (SELECT DISTINCT po_id FROM po_lines WHERE status IN ('ordered','confirmed'))`);
  if (lines) log.push(`📦 收货 ${lines} 行入库`);
}

// ---------- lead-time drift (weekly) ----------

function driftCheck(log) {
  for (const sup of q.all('SELECT * FROM suppliers')) {
    const stats = q.get('SELECT lead_samples FROM supplier_stats WHERE supplier_id = ?', sup.id);
    const samples = JSON.parse(stats.lead_samples).slice(-10);
    if (samples.length < 5) continue;
    const avg = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
    if (avg < sup.lead_time_master + 5) continue;
    const existing = q.get("SELECT id FROM alerts WHERE status IN ('open','snoozed','in_progress') AND action_type = 'update_lead_time' AND action_payload LIKE ?", `%${sup.id}%`);
    if (existing) continue;
    addAlert({
      priority: 'medium',
      title: `交期漂移:${sup.name} 实测 ${avg}d vs 主数据 ${sup.lead_time_master}d`,
      source: 'Drift Agent',
      detail: `近 ${samples.length} 次收货的实际交期平均 ${avg} 天,主数据仍是 ${sup.lead_time_master} 天 — 再订货点系统性偏低,会反复触发缺货风险。`,
      recommendation: `批准则把主数据交期更新为 ${avg} 天,该供应商全部 SKU 的交期基准同步调整。`,
      action: { type: 'update_lead_time', payload: { supplier_id: sup.id, new_days: avg } }
    });
    log.push(`📈 漂移侦测:${sup.name} ${sup.lead_time_master}d → 实测 ${avg}d,已提议更新主数据`);
  }
}

// P2: age out expired batches (FEFO's reason for being). Write off physical_qty past
// expiry, re-sync the affected SKUs' on_hand cache.
function expireBatches(today, log) {
  const dead = q.all("SELECT id, sku, physical_qty FROM inventory_batches WHERE expiry_date IS NOT NULL AND expiry_date < ? AND physical_qty > 0", today);
  if (!dead.length) return;
  const skus = new Set();
  let units = 0;
  for (const b of dead) { q.run('UPDATE inventory_batches SET physical_qty = 0, reserved = 0 WHERE id = ?', b.id); units += b.physical_qty; skus.add(b.sku); }
  for (const sku of skus) erp.syncOnHand(sku);
  log.push(`⏳ 批次过期注销 ${units} 件(${skus.size} SKU)`);
}

// ---------- the day loop ----------

async function advanceDay() {
  const today = addDays(simDate(), 1);
  setSimDate(today);
  const rand = rng(dateSeed(today));
  const log = [`— ${today} —`];

  expireBatches(today, log);
  demandTick(rand, today, log);

  const rep = replenish.scan();
  if (rep.autoPOs || rep.queued) {
    log.push(`🧮 补货扫描:${rep.autoLines} 行自动下单(${rep.autoPOs} 张 PO)` +
      (rep.queued ? `,${rep.queued} 项建议待审` : '') + (rep.skipped ? `,${rep.skipped} 行超出当日上限顺延` : ''));
  }

  generateSupplierReplies(rand, today, log);
  await processInbox(log);

  const ch = chase.run();
  if (ch.emails) log.push(`📤 跟催 ${ch.emails} 家供应商 / ${ch.chasedLines} 行` + (ch.escalations ? `,${ch.escalations} 行升级人工` : ''));

  receiveGoods(today, log);

  const start = getSetting('sim_start', today);
  if (daysBetween(start, today) % 7 === 0) driftCheck(log);

  return log;
}

async function advanceDays(n) {
  const logs = [];
  for (let i = 0; i < n; i++) logs.push(...await advanceDay());
  return logs;
}

export { advanceDay, advanceDays };
