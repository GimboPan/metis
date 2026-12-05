// erp.js — ERP-tail capabilities lifted from an earlier ERP simulator (erp-sim / pipeline.js /
// extract.js), rewritten from the mock ERP store in-memory store to the clone's sql.js store.
// All functions are pure over q.* except processInvoice, which also writes vendor_invoices
// + raises a dispute alert on EXCEPTION. No fs/process/network.

import { q, addAlert, audit, addDays, simDate } from './db.js';

// ---------- ATP / FEFO (from the earlier simulator's atpBatches / allocateFEFO) ----------

// Available-to-promise batches for a SKU: only QA-Released, ATP = physical − reserved > 0,
// sorted FEFO (earliest expiry first; null expiry sorts last).
export function atpBatches(sku) {
  return q.all(
    `SELECT * FROM inventory_batches
     WHERE sku = ? AND qa_status = 'Released' AND (physical_qty - reserved) > 0 AND (expiry_date IS NULL OR expiry_date >= ?)
     ORDER BY COALESCE(expiry_date, '9999-12-31') ASC, id ASC`, sku, simDate()
  ).map((b) => ({ ...b, ATP: b.physical_qty - b.reserved }));
}

// Greedily allocate qty across FEFO batches → { plan:[{batch_number,qty,expiry_date}], shortage }.
export function allocateFEFO(sku, qty) {
  const plan = [];
  let remaining = qty;
  for (const b of atpBatches(sku)) {
    if (remaining <= 0) break;
    const take = Math.min(b.ATP, remaining);
    plan.push({ batch_number: b.batch_number, qty: take, expiry_date: b.expiry_date });
    remaining -= take;
  }
  return { plan, shortage: remaining };
}

// Reserve qty FEFO against a SKU's batches (mutates inventory_batches.reserved). Returns shortage.
export function reserveFEFO(sku, qty) {
  const { plan, shortage } = allocateFEFO(sku, qty);
  for (const a of plan) {
    q.run('UPDATE inventory_batches SET reserved = reserved + ? WHERE sku = ? AND batch_number = ?',
      a.qty, sku, a.batch_number);
  }
  return { plan, shortage };
}

// Physically consume qty FEFO (deduct physical_qty AND release the matching reserved),
// earliest-expiry first. Returns shortage. Used by demand drawdown + SO shipping.
export function consumeFEFO(sku, qty) {
  let remaining = qty;
  // consume from saleable (Released) batches, earliest expiry first
  const batches = q.all(
    `SELECT * FROM inventory_batches
     WHERE sku = ? AND qa_status = 'Released' AND physical_qty > 0
     ORDER BY COALESCE(expiry_date, '9999-12-31') ASC, id ASC`, sku);
  for (const b of batches) {
    if (remaining <= 0) break;
    const take = Math.min(b.physical_qty, remaining);
    q.run('UPDATE inventory_batches SET physical_qty = physical_qty - ?, reserved = MAX(0, reserved - ?) WHERE id = ?',
      take, take, b.id);
    remaining -= take;
  }
  syncOnHand(sku);
  return remaining; // shortage
}

// Keep skus.on_hand = SUM(physical_qty) (the derived cache contract).
export function syncOnHand(sku) {
  const r = q.get('SELECT COALESCE(SUM(physical_qty),0) AS n FROM inventory_batches WHERE sku = ?', sku);
  q.run('UPDATE skus SET on_hand = ? WHERE sku = ?', r.n, sku);
  return r.n;
}

// ---------- trade-agreement price (from the earlier simulator's agreementPrice) ----------
export function agreementPrice(sku) {
  const r = q.get('SELECT price FROM sku_price_agreements WHERE sku = ?', sku);
  return r ? r.price : null;
}

// ---------- 3-way invoice match (from pipeline.js processInvoice) ----------
// invoice {invoice_number, po_id, shipment_id, sku, qty, unit_price, currency, amount, invoice_date}
export function processInvoice(inv, today = simDate()) {
  const findings = [];
  const po = q.get('SELECT * FROM purchase_orders WHERE id = ?', inv.po_id);
  if (!po) {
    findings.push({ level: 'critical', text: `发票引用的 ${inv.po_id} 不存在 → 转人工` });
    return { findings, executed: null };
  }
  const vendor = q.get('SELECT * FROM suppliers WHERE id = ?', po.supplier_id);
  const poLine = q.get('SELECT * FROM po_lines WHERE po_id = ? AND sku = ?', inv.po_id, inv.sku);
  const poPrice = poLine ? (poLine.purch_price ?? 0) : 0;

  // GRN good qty matched by shipment + sku
  const grns = q.all('SELECT * FROM product_receipts WHERE shipment_id = ? AND sku = ?', inv.shipment_id, inv.sku);
  const goodQty = grns.reduce((s, g) => s + (g.good_qty || 0), 0);

  const amount = inv.amount ?? (inv.qty != null && inv.unit_price != null ? inv.qty * inv.unit_price : 0);
  const qtyVar = inv.qty - goodQty;
  const amtVar = +(amount - goodQty * poPrice).toFixed(2);
  const tolerance = Math.max(50, +(amount * 0.01).toFixed(2));
  const verdict = Math.abs(amtVar) <= tolerance ? 'PASS' : 'EXCEPTION';

  findings.push({
    level: verdict === 'PASS' ? 'low' : 'critical',
    text: `三方核对:发票 ${inv.qty}×${inv.currency || ''} ${(inv.unit_price || 0).toFixed(2)} = ${amount.toFixed(2)} | PO 确认价 ${(poPrice || 0).toFixed(2)} | GRN 良品 ${goodQty} → 数量差 ${qtyVar},金额差 ${amtVar.toFixed(2)},容差 ±${tolerance.toFixed(2)} → ${verdict}`
  });

  const dueDate = addDays(inv.invoice_date || today, vendor ? (vendor.payment_terms_days || 30) : 30);
  let netPayable = amount;
  if (verdict === 'EXCEPTION') {
    netPayable = +(amount - amtVar).toFixed(2);
    findings.push({ level: 'medium', text: `争议金额 ${inv.currency || ''} ${amtVar.toFixed(2)} → 生成争议草稿,hold 付款,净应付 ${netPayable.toFixed(2)}` });
    addAlert({
      priority: 'critical',
      title: `发票争议 ${inv.invoice_number} — ${vendor ? vendor.name : po.supplier_id}`,
      source: 'AP Agent',
      detail: `发票 ${inv.invoice_number} 三方核对 EXCEPTION:金额差 ${inv.currency || ''} ${amtVar.toFixed(2)} 超过容差 ${tolerance.toFixed(2)}(发票价 ${(inv.unit_price || 0).toFixed(2)} vs PO 确认价 ${(poPrice || 0).toFixed(2)})。`,
      recommendation: `批准则发出 credit note 请求,hold 付款,净应付 ${inv.currency || ''} ${netPayable.toFixed(2)}。`,
      action: { type: 'acknowledge', payload: { invoice: inv.invoice_number } }
    });
  }

  q.run(`INSERT OR REPLACE INTO vendor_invoices
    (invoice_number, vendor, po_id, shipment_id, sku, currency, amount, match_result, variance, net_payable, payment_status, due_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    inv.invoice_number, vendor ? vendor.id : po.supplier_id, inv.po_id, inv.shipment_id, inv.sku,
    inv.currency || 'NZD', amount, verdict, amtVar, netPayable,
    verdict === 'PASS' ? `scheduled ${dueDate}` : `on hold → 待 credit note,原到期 ${dueDate}`, dueDate);

  audit('ap-agent', 'invoice:3way', `${inv.invoice_number} → ${verdict}(差 ${amtVar}, 容差 ${tolerance})`);
  return { findings, priority: verdict === 'PASS' ? 'low' : 'critical', executed: { verdict, amtVar, tolerance, netPayable, dueDate, goodQty } };
}

// ---------- deterministic extraction (from extract.js, pure regex) ----------
const SKU_RE = /\b((?:BW|SX|HX)-[A-Z0-9]{2,5})\b/;
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;
const PO_RE = /\b(PO-\d{5})\b/;
const INV_RE = /Invoice\s*(?:no\.?|number|#)?\s*[:\s]\s*([A-Z]{2}-\d{4})/i;
const SHP_RE = /\b(SH-\d{5}-\d)\b/;
const CCY_RE = /\b(GBP|USD|NZD|EUR)\b/;
const parseMoney = (s) => Number(String(s).replace(/,/g, ''));

export function extractSupplierInvoice(text) {
  const inv = text.match(INV_RE), po = text.match(PO_RE), shp = text.match(SHP_RE), sku = text.match(SKU_RE);
  const qm = text.match(/([\d,]+)\s*units?/i);
  const pm = text.match(/@\s*(?:GBP|USD|NZD|EUR)?\s*([\d,]+(?:\.\d+)?)/);
  const ccy = text.match(CCY_RE);
  const total = text.match(/(?:total|amount)\s*[:\s]*(?:GBP|USD|NZD|EUR)?\s*([\d,]+(?:\.\d+)?)/i);
  const qv = qm ? parseMoney(qm[1]) : null, pv = pm ? parseMoney(pm[1]) : null;
  return {
    invoice_number: inv ? inv[1] : null, po_number: po ? po[1] : null, shipment: shp ? shp[1] : null,
    sku: sku ? sku[1] : null, qty: qv, unit_price: pv, currency: ccy ? ccy[1] : null,
    amount: total ? parseMoney(total[1]) : (qv != null && pv != null ? qv * pv : null),
    invoice_date: (text.match(/dated?\s*[:\s]*(\d{4}-\d{2}-\d{2})/i) || [])[1] || null
  };
}
