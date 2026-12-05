// receipt.js — "Receipt & Settlement" (7th view). The v5 receipt-side engine
// (rebuild / calcItems / calcShips / calcActions / calcInvoicePayment) ported to read
// the unified SQLite store instead of 4 uploaded CSVs. NO DEMO_RAW — the 4 logical
// tables are derived fresh from our own synthetic sim, so it is inherently red-line clean.
//
// TODAY is injected from the sim clock (simDate()) so GR-SLA / aging are deterministic.

import { q, simDate, daysBetween, addDays } from './db.js';

const up = (s) => String(s || '').toUpperCase().trim();
// deterministic small hash (stable forwarder/mode pick — no Math.random)
const hash = (s) => { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const FORWARDERS = ['Tasman Freight', 'Southern Cross Logistics', 'Harbourline Cargo', 'Anchor Forwarding'];

// ---------- build the 4 logical tables from the store (replaces rebuild() + loadFromSeed) ----------
function buildModel(TODAY) {
  // POS ← po_lines (the order universe)
  const lines = q.all(`
    SELECT pl.*, po.created_at AS po_created, po.supplier_id, s.name AS supplier, s.currency_code
    FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
    JOIN suppliers s ON s.id = po.supplier_id`);
  const skuName = {};
  for (const r of q.all('SELECT sku, name FROM skus')) skuName[r.sku] = r.name;

  const POS = lines.map((p) => ({
    po: p.po_id, sup: up(p.supplier), item: p.sku, desc: skuName[p.sku] || '',
    qty: p.qty_ordered, rd: p.po_created
  }));

  // GRS ← product_receipts
  const GRS = q.all('SELECT po_id, sku, good_qty, receipt_date FROM product_receipts')
    .map((g) => ({ po: g.po_id, item: g.sku, qg: g.good_qty, rd: g.receipt_date }));

  // SHIPS ← confirmed/received po_lines + deterministic freight overlay.
  // A line that's confirmed or received has "shipped"; delivered when received (or promise passed).
  const SHIPS = lines.filter((l) => l.status === 'confirmed' || l.status === 'received').map((l) => {
    const h = hash(l.po_id + l.sku);
    const fwd = FORWARDERS[h % FORWARDERS.length];
    const fr = (h >> 3) % 2 ? 'SEA' : 'AIR';
    const received = l.status === 'received';
    // delivered if received, or if promise date has passed (in-transit arrives ~on promise)
    const arrived = received || (l.promise_date && l.promise_date <= TODAY);
    const dv = received ? (q.get('SELECT receipt_date FROM product_receipts WHERE po_id = ? AND sku = ?', l.po_id, l.sku)?.receipt_date || l.promise_date)
      : (arrived ? l.promise_date : null);
    const etd = addDays(l.promise_date || l.po_created, -Math.max(7, (l.lead_time_days || 14) / 2 | 0));
    return {
      sid: l.shipment_id || `SH-${l.po_id}-${l.line_no}`,
      inv: `INV-${l.po_id}-${l.line_no}`,
      sup: up(l.supplier), fr, fwd, po: l.po_id, item: l.sku,
      qs: l.qty_confirmed || l.qty_ordered,
      etd, eta: l.promise_date || '', dv,
      price: l.purch_price ?? null, ccy: l.currency_code || 'NZD',
      fstatus: received ? 'Delivered' : (arrived ? 'Arrived' : 'In transit')
    };
  });

  return { POS, GRS, SHIPS };
}

function grLookup(GRS) {
  const m = {};
  for (const g of GRS) m[g.po + '|' + g.item] = (m[g.po + '|' + g.item] || 0) + g.qg;
  return m;
}

// ---------- calcItems: open qty by item, split NS / GIT / Delivered-pending-GR ----------
function calcItems({ POS, GRS, SHIPS }) {
  const grM = grLookup(GRS);
  const im = {};
  for (const p of POS) {
    const k = p.sup + '|' + p.item;
    const gr = grM[p.po + '|' + p.item] || 0;
    const open = Math.max(0, p.qty - gr);
    if (!im[k]) im[k] = { sup: p.sup, item: p.item, desc: p.desc, totalPO: 0, totalGR: 0, totalOpen: 0, git: 0, del: 0, ns: 0 };
    im[k].totalPO += p.qty; im[k].totalGR += gr; im[k].totalOpen += open;
  }
  for (const s of SHIPS) {
    const k = s.sup + '|' + s.item;
    if (!im[k]) continue;
    const gr = grM[s.po + '|' + s.item] || 0;
    const openShip = Math.max(0, s.qs - gr);
    if (openShip === 0) continue;
    if (!s.dv) im[k].git += openShip; else im[k].del += openShip;
  }
  Object.values(im).forEach((i) => { i.ns = Math.max(0, i.totalOpen - i.git - i.del); });
  return Object.values(im).filter((i) => i.totalOpen > 0).sort((a, b) => b.totalOpen - a.totalOpen);
}

// ---------- calcShips: aggregate by shipment, GR %, status, SLA age ----------
function calcShips({ GRS, SHIPS }, TODAY) {
  const grM = grLookup(GRS);
  const sm = {};
  for (const s of SHIPS) {
    if (!sm[s.sid]) sm[s.sid] = { id: s.sid, sup: s.sup, fr: s.fr, fwd: s.fwd, etd: s.etd, eta: s.eta, dv: s.dv, fstatus: s.fstatus, pos: new Set(), items: [], totS: 0, totGR: 0, totOpen: 0, discrepancies: [] };
    const m = sm[s.sid];
    m.pos.add(s.po);
    const gr = Math.min(grM[s.po + '|' + s.item] || 0, s.qs);
    const open = Math.max(0, s.qs - gr);
    const diff = gr - s.qs;
    const line = { po: s.po, item: s.item, qs: s.qs, gr, open, diff };
    m.items.push(line); m.totS += s.qs; m.totGR += gr; m.totOpen += open;
    if (s.dv && diff !== 0) m.discrepancies.push(line);
  }
  return Object.values(sm).map((m) => {
    m.pos = [...m.pos];
    m.grPct = m.totS > 0 ? Math.round(m.totGR / m.totS * 100) : 0;
    if (m.grPct === 100) m.st = 'GR';
    else if (!m.dv) m.st = 'GIT';
    else {
      m.daysSinceDeliv = daysBetween(m.dv, TODAY);
      if (m.grPct > 0) m.st = 'PARTIAL';
      else m.st = m.daysSinceDeliv > 14 ? 'OVERDUE' : 'DELIVERED';
    }
    return m;
  }).sort((a, b) => String(a.eta || '2999').localeCompare(String(b.eta || '2999')));
}

// ---------- calcActions: GR-SLA escalation ladder + discrepancies ----------
function calcActions(ships, TODAY) {
  const actions = [];
  for (const s of ships) {
    if (s.st === 'GR') continue;
    if (s.st === 'GIT') {
      if (s.eta) {
        const dToEta = daysBetween(TODAY, s.eta);
        if (dToEta < 0) actions.push({ pri: 'MED', ship: s.id, sup: s.sup, issue: `在途但已过 ETA ${Math.abs(dToEta)} 天`, action: `联系 ${s.fwd} 追踪 ${s.id}` });
      }
      continue;
    }
    const d = s.daysSinceDeliv || 0;
    const noGR = s.grPct === 0;
    if (noGR && d > 14) actions.push({ pri: 'HIGH', ship: s.id, sup: s.sup, days: d, issue: `已到货 ${d} 天 — 零收货,超 7 天 SLA ${d - 7} 天`, action: `升级:立即催仓库收货 ${s.pos.join(', ')}` });
    else if (noGR && d > 7) actions.push({ pri: 'HIGH', ship: s.id, sup: s.sup, days: d, issue: `已到货 ${d} 天 — 未收货,超 7 天 SLA`, action: `每日跟进仓库 GR:${s.pos.join(', ')}` });
    else if (noGR && d > 3) actions.push({ pri: 'MED', ship: s.id, sup: s.sup, days: d, issue: `已到货 ${d} 天 — 未收货,SLA 剩 ${7 - d} 天`, action: `提醒仓库:${s.pos.join(', ')} 第 7 天前收货` });
    else if (noGR) actions.push({ pri: 'LOW', ship: s.id, sup: s.sup, days: d, issue: `已到货 ${d} 天,SLA 窗口内`, action: `监控,预计 ${7 - d} 天内收货` });
    if (s.discrepancies.length && s.grPct > 0) {
      const short = s.discrepancies.filter((x) => x.diff < 0);
      if (short.length) actions.push({ pri: 'HIGH', ship: s.id, sup: s.sup, days: d, issue: `收货差异:${short.length} 项短收`, action: `与仓库核对:实物在库未入账,或跨 PO 入错` });
    }
  }
  return actions.sort((a, b) => ({ HIGH: 0, MED: 1, LOW: 2 }[a.pri] - { HIGH: 0, MED: 1, LOW: 2 }[b.pri]));
}

// ---------- calcInvoicePayment: PAYABLE / HOLD / PENDING (one short line holds the invoice) ----------
function calcInvoicePayment({ GRS, SHIPS }) {
  const shipped = {}, received = {};
  for (const s of SHIPS) { const k = s.po + '|' + s.item; shipped[k] = (shipped[k] || 0) + s.qs; }
  for (const g of GRS) { const k = g.po + '|' + g.item; received[k] = (received[k] || 0) + g.qg; }
  const inv = {};
  for (const s of SHIPS) {
    const key = s.inv || '(no invoice #)';
    if (!inv[key]) inv[key] = { inv: key, sup: s.sup, ccy: s.ccy, pos: new Set(), lines: [], amount: 0 };
    const m = inv[key];
    m.pos.add(s.po);
    const k = s.po + '|' + s.item;
    const shipTot = shipped[k] || 0, recvTot = received[k] || 0;
    m.lines.push({ po: s.po, item: s.item, qs: s.qs, recv: recvTot, short: Math.max(0, shipTot - recvTot), complete: recvTot > 0 && recvTot >= shipTot });
    m.amount += (s.price || 0) * s.qs;
  }
  return Object.values(inv).map((m) => {
    m.pos = [...m.pos];
    m.shortLines = m.lines.filter((l) => !l.complete);
    const anyRecv = m.lines.some((l) => l.recv > 0);
    m.status = m.shortLines.length === 0 ? 'PAYABLE' : (!anyRecv ? 'PENDING' : 'HOLD');
    m.totQs = m.lines.reduce((a, l) => a + l.qs, 0);
    return m;
  }).sort((a, b) => ({ HOLD: 0, PENDING: 1, PAYABLE: 2 }[a.status] - { HOLD: 0, PENDING: 1, PAYABLE: 2 }[b.status]));
}

// ---------- the 5 new KPIs (§6.6) ----------
function receiptKpis(items, ships, invoices, TODAY) {
  const delivered = ships.filter((s) => s.dv);
  const grHit = delivered.filter((s) => s.grPct === 100 && daysBetween(s.dv, TODAY) <= 7).length;
  const grSlaHit = delivered.length ? Math.round(grHit / delivered.length * 100) : null;
  const breaches = ships.filter((s) => s.st === 'OVERDUE' || (s.dv && s.grPct < 100 && daysBetween(s.dv, TODAY) > 7)).length;
  const autoPass = invoices.length ? Math.round(invoices.filter((i) => i.status === 'PAYABLE').length / invoices.length * 100) : null;
  const wcHold = invoices.filter((i) => i.status !== 'PAYABLE').reduce((a, i) => a + i.amount, 0);
  const pendingGR = delivered.filter((s) => s.grPct < 100);
  const ages = pendingGR.map((s) => daysBetween(s.dv, TODAY)).sort((a, b) => a - b);
  const avgGR = ages.length ? +(ages.reduce((a, b) => a + b, 0) / ages.length).toFixed(1) : 0;
  const p90GR = ages.length ? ages[Math.min(ages.length - 1, Math.floor(ages.length * 0.9))] : 0;
  return { grSlaHit, breaches, autoPass, wcHold: Math.round(wcHold), avgGR, p90GR, deliveredCount: delivered.length, pendingGRCount: pendingGR.length };
}

// ---------- public: everything the view renders from ----------
export function buildReceiptState() {
  const TODAY = simDate();
  const model = buildModel(TODAY);
  const items = calcItems(model);
  const ships = calcShips(model, TODAY);
  const actions = calcActions(ships, TODAY);
  const invoices = calcInvoicePayment(model);
  const kpis = receiptKpis(items, ships, invoices, TODAY);
  return { today: TODAY, items, ships, actions, invoices, kpis };
}
