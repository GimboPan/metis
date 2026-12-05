// 7-scenario regression runner for Metis 2.0 (brief §6.7-#1).
// Re-implements the an earlier ERP simulator order pipeline (processCustomerOrder /
// scanUnconfirmedPOs / processSupplierReply) onto the clone's q.* store + erp.js,
// seeds the Aotea pilot fixtures (customers / POs / SO-10228), and asserts the
// SAME 7 scenario facts against q.* — NOT against the old mock ERP store object.
//
// Lives OUTSIDE app/ — never ships. Run: node test/scenarios.mjs
// Scenario email texts here are desensitized (no real place/person names).

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(__dirname, '..', 'app', 'vendor');
const require = createRequire(import.meta.url);

// --- shims so the real app modules run unmodified in Node (same as harness.mjs) ---
const _m = new Map();
globalThis.localStorage = {
  getItem: (k) => (_m.has(k) ? _m.get(k) : null),
  setItem: (k, v) => { _m.set(k, String(v)); },
  removeItem: (k) => { _m.delete(k); }
};
const realInitSqlJs = require(path.join(VENDOR, 'sql-wasm.js'));
globalThis.initSqlJs = () => realInitSqlJs({ locateFile: (f) => path.join(VENDOR, f) });

const { Engine } = await import('../app/engine.js');
const db = await import('../app/lib/db.js');
const erp = await import('../app/lib/erp.js');
const { q, simDate, setSimDate, addDays, daysBetween, nextSeq, setSetting } = db;

// ------------------------------------------------------------------ helpers

function addMonths(iso, m) { return addDays(iso, Math.round(m * 30)); }
function workingDaysSince(from, to) {
  let n = 0;
  const d = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  while (d < end) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

const item = (sku) => q.get('SELECT * FROM skus WHERE sku = ?', sku);
const vendor = (id) => q.get('SELECT * FROM suppliers WHERE id = ?', id);
const poById = (id) => q.get('SELECT * FROM purchase_orders WHERE id = ?', id);

function findCustomer(text) {
  for (const c of q.all('SELECT * FROM customers')) {
    if (c.name && text.includes(c.name)) return c;
  }
  return null;
}

// Aotea Activities route into the clone's alerts table (brief §6.2-#10): Type→action_type,
// RequiresHuman→not-auto. Carries an executable action_payload to keep one-click-execute UX.
function addActivity(type, summary, detail, requiresHuman) {
  return db.addAlert({
    priority: requiresHuman ? 'medium' : 'low',
    title: summary,
    source: 'Order Pipeline',
    detail,
    recommendation: requiresHuman ? '人工复核后发出。' : '',
    action: { type, payload: {} },
    auto: requiresHuman ? 0 : 1
  });
}

function inboundFor(sku) {
  return q.all(
    `SELECT po.id AS po, pl.qty_ordered AS qty, pl.promise_date AS eta
     FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id
     WHERE pl.sku = ? AND pl.status = 'ordered'
     ORDER BY pl.promise_date ASC`, sku);
}

function openSOsNeeding(sku) {
  return q.all("SELECT * FROM so_lines WHERE sku = ? AND COALESCE(backorder_qty,0) > 0", sku);
}

function createSalesOrder({ customer, lines, requestedDate, status }) {
  const id = nextSeq('aotea_so', 'SO-', 5);
  q.run('INSERT INTO sales_orders (id, customer_id, created_at, status) VALUES (?, ?, ?, ?)',
    id, customer.id, simDate(), status);
  for (const l of lines) {
    q.run(`INSERT INTO so_lines
      (so_id, sku, qty, price, requested_date, status, allocations, ship_now, backorder_qty, backorder_cover)
      VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      id, l.ItemNumber, l.OrderedSalesQuantity, l.SalesPrice, requestedDate || null,
      JSON.stringify(l.Allocations || []), l.ShipNow ?? null, l.BackorderQty ?? null, l.BackorderCover ?? null);
  }
  return { SalesOrderNumber: id, SalesOrderStatus: status, Lines: lines.map((l) => ({ ...l })) };
}

function createPurchaseOrder({ vendorId, sku, qty, price, currency, planned }) {
  const id = nextSeq('aotea_po', 'PO-', 5);
  q.run("INSERT INTO purchase_orders (id, supplier_id, created_at, source, status) VALUES (?, ?, ?, 'bto', 'open')",
    id, vendorId, simDate());
  q.run(`INSERT INTO po_lines
    (po_id, line_no, sku, qty_ordered, promise_date, original_promise, status, purch_price, purch_currency)
    VALUES (?, 1, ?, ?, ?, ?, 'ordered', ?, ?)`,
    id, sku, qty, planned, planned, price, currency);
  return { PurchaseOrderNumber: id };
}

// ------------------------------------------------------------------ pipeline

function processCustomerOrder(text, today) {
  const x = erpExtractHospitalOrder(text);
  const findings = [];
  const customer = findCustomer(text);
  if (!customer) {
    findings.push({ level: 'critical', text: '客户无法匹配客户主数据 — 转人工' });
    return { x, findings, executed: null };
  }
  const soLines = [];
  const backToBack = [];
  let priority = 'low';

  for (const l of x.lines) {
    const it = item(l.sku);
    if (!it) { findings.push({ level: 'critical', text: `${l.sku}:物料主数据不存在` }); priority = 'critical'; continue; }
    const agreed = erp.agreementPrice(l.sku);
    if (l.unit_price != null && agreed != null && Math.abs(l.unit_price - agreed) > agreed * 0.005) {
      findings.push({ level: 'critical', text: `${l.sku}:价格差异 — 报 $${l.unit_price.toFixed(2)},贸易协议价 $${agreed.toFixed(2)} → 按协议价同步,差异函复客户` });
      priority = 'critical';
    }

    if (it.coverage_group === 'BTO') {
      const v = vendor(it.supplier_id);
      const eta = addMonths(today, v ? (v.lead_months_air || 2) : 2);
      findings.push({ level: 'low', text: `${l.sku} 为 BTO 按单采购 → 背靠背 PO 至 ${it.supplier_id},预计交期 ${eta}` });
      soLines.push({ ItemNumber: l.sku, OrderedSalesQuantity: l.qty, SalesPrice: agreed, Allocations: [], DeliveryMode: 'BTO' });
      backToBack.push({ it, qty: l.qty, eta });
      continue;
    }

    const { plan, shortage } = erp.allocateFEFO(l.sku, l.qty);
    if (shortage > 0) {
      const shipNow = l.qty - shortage;
      const inbound = inboundFor(l.sku)[0] || null;
      findings.push({
        level: 'medium',
        text: `${l.sku}:ATP 仅 ${shipNow}/${l.qty} → 建议先发 ${shipNow},backorder ${shortage}` +
          (inbound ? `,由在途 ${inbound.po}(${inbound.qty} 件,ETA ${inbound.eta || '待确认'})到货后释放` : ',无在途覆盖 → 需紧急采购')
      });
      if (priority !== 'critical') priority = 'medium';
      soLines.push({ ItemNumber: l.sku, OrderedSalesQuantity: l.qty, SalesPrice: agreed, Allocations: plan, ShipNow: shipNow, BackorderQty: shortage, BackorderCover: inbound ? inbound.po : null });
    } else {
      const short = plan.length && plan[0].expiry_date && plan[0].expiry_date < addMonths(today, 4);
      findings.push({ level: 'low', text: `${l.sku}:ATP 充足,FEFO 分配 ${plan.map((p) => `${p.batch_number}×${p.qty}`).join(' + ')}` + (short ? `(优先发短效期批次 ${plan[0].batch_number})` : '') });
      soLines.push({ ItemNumber: l.sku, OrderedSalesQuantity: l.qty, SalesPrice: agreed, Allocations: plan });
    }
  }

  const hasBackorder = soLines.some((l) => l.BackorderQty > 0);
  const so = createSalesOrder({
    customer, lines: soLines, requestedDate: x.requested_date,
    status: backToBack.length || hasBackorder ? 'Backorder' : 'Open'
  });

  let po = null;
  if (backToBack.length) {
    const b = backToBack[0];
    po = createPurchaseOrder({ vendorId: b.it.supplier_id, sku: b.it.sku, qty: b.qty, price: b.it.cost, currency: b.it.purch_currency, planned: b.eta });
    q.run('UPDATE so_lines SET linked_po = ? WHERE so_id = ? AND sku = ?', po.PurchaseOrderNumber, so.SalesOrderNumber, b.it.sku);
    so.Lines.forEach((ln) => { if (ln.DeliveryMode === 'BTO') ln.LinkedPO = po.PurchaseOrderNumber; });
  }

  if (findings.some((f) => f.level === 'critical')) {
    addActivity('customer_quote_back', `${so.SalesOrderNumber} 价格差异函 → ${customer.name}`,
      '订单已按贸易协议价受理;贵院 PO 单价与协议价不一致,请确认。', true);
  }
  if (hasBackorder) {
    addActivity('customer_backorder_notice', `${so.SalesOrderNumber} 部分发运通知 → ${customer.name}`,
      soLines.filter((l) => l.BackorderQty > 0).map((l) => `${l.ItemNumber} 先发 ${l.ShipNow},余 ${l.BackorderQty} 由 ${l.BackorderCover} 到货后补发`).join('; '), true);
  }

  return { x, findings, priority, executed: { so, po } };
}

function scanUnconfirmedPOs(today) {
  // scoped to Aotea pilot vendors so the regression is deterministic (mirrors the Aotea world)
  const pos = q.all(`SELECT DISTINCT po.id, po.created_at FROM purchase_orders po
    JOIN suppliers s ON s.id = po.supplier_id
    JOIN po_lines pl ON pl.po_id = po.id
    WHERE s.is_pilot = 1 AND pl.status = 'ordered'`);
  const chased = [];
  for (const p of pos) {
    const wd = workingDaysSince(p.created_at, today);
    if (wd >= 5) {
      const lines = q.all('SELECT * FROM po_lines WHERE po_id = ?', p.id);
      addActivity('po_chase_email', `跟催 ${p.id}(发出已 ${wd} 个工作日)`,
        `Please confirm ${p.id} (${lines.map((l) => `${l.sku}×${l.qty_ordered}`).join(', ')}) with line-level delivery dates.`, false);
      chased.push({ po: p.id, workingDays: wd });
    }
  }
  return chased;
}

function processSupplierReply(text, today) {
  const x = erpExtractSupplierReply(text);
  const findings = [];
  const po = x.po_number ? poById(x.po_number) : null;
  if (!po) {
    findings.push({ level: 'critical', text: `供应商邮件无法匹配在册 PO(${x.po_number || '无引用'})→ 转人工` });
    return { x, findings, executed: null };
  }
  const lines = q.all('SELECT * FROM po_lines WHERE po_id = ?', po.id);
  const line0 = lines[0];

  if (x.kind === 'confirmed') {
    const eta = x.new_eta || line0.original_promise;
    q.run("UPDATE po_lines SET status = 'confirmed', qty_confirmed = qty_ordered, promise_date = ?, last_supplier_touch = ? WHERE po_id = ?",
      eta, today, po.id);
    findings.push({ level: 'low', text: `${po.id} 确认成功,ConfirmedDeliveryDate=${eta} 已回写(跟催后确认,计慢确认)` });
    return { x, findings, priority: 'low', executed: { po: po.id, eta } };
  }

  if (x.kind === 'split') {
    const totalOrdered = lines.reduce((s, l) => s + l.qty_ordered, 0);
    const totalSched = x.schedule.reduce((s, e) => s + e.qty, 0);
    if (totalSched !== totalOrdered) findings.push({ level: 'medium', text: `分批合计 ${totalSched} ≠ 订购量 ${totalOrdered} → 转人工核对` });
    x.schedule.forEach((e, i) => {
      q.run('INSERT INTO delivery_schedules (po_id, sku, qty, ship_date, leg) VALUES (?, ?, ?, ?, ?)',
        po.id, line0.sku, e.qty, e.date, i + 1);
    });
    q.run("UPDATE po_lines SET status = 'confirmed', qty_confirmed = qty_ordered, promise_date = ?, delivery_remainder = 1, last_supplier_touch = ? WHERE po_id = ?",
      x.schedule[0].date, today, po.id);

    const it = item(line0.sku);
    const atp = erp.atpBatches(it.sku).reduce((s, b) => s + b.ATP, 0);
    const monthlyDemand = +(it.weekly_demand * 4.33).toFixed(0);
    const monthsCover = ((atp + x.schedule[0].qty) / Math.max(1, monthlyDemand)).toFixed(1);
    findings.push({ level: 'low', text: `分批可接受:首批 ${x.schedule[0].qty}@${x.schedule[0].date} 覆盖约 ${monthsCover} 个月 → PO 行保持 Delivery remainder,各批分别 GRN` });

    for (const s of openSOsNeeding(it.sku)) {
      findings.push({ level: 'medium', text: `${s.so_id} 的 backorder ${s.backorder_qty} 件可由首批覆盖 → 首批 GRN 当日自动释放发货` });
    }
    return { x, findings, priority: 'low', executed: { po: po.id, schedule: x.schedule } };
  }

  if (x.kind === 'delayed') {
    const oldEta = line0.promise_date || line0.original_promise;
    const slip = daysBetween(oldEta, x.new_eta);
    findings.push({ level: 'medium', text: `${po.id} 交期 ${oldEta} → ${x.new_eta}(+${slip} 天)${x.reason ? `,原因:${x.reason}` : ''}` });

    let priority = 'medium';
    const linkedLine = q.get('SELECT * FROM so_lines WHERE linked_po = ?', po.id);
    const linked = linkedLine ? q.get('SELECT * FROM sales_orders WHERE id = ?', linkedLine.so_id) : null;
    if (linked && linkedLine.requested_date && linkedLine.requested_date < x.new_eta) {
      const late = daysBetween(linkedLine.requested_date, x.new_eta);
      priority = 'critical';
      findings.push({ level: 'critical', text: `下游冲击:${linked.id}(承诺 ${linkedLine.requested_date})将迟 ${late} 天` });
    }

    q.run('UPDATE po_lines SET promise_date = ? WHERE po_id = ?', x.new_eta, po.id);
    if (linked) {
      const revised = addDays(x.new_eta, 2);
      q.run('UPDATE sales_orders SET revised_date = ? WHERE id = ?', revised, linked.id);
      addActivity('customer_delay_notice', `${linked.id} 延期通知`, `供应商排产延误,安装预计推迟至 ${revised};建议评估借用样机过渡。`, true);
      addActivity('expedite_evaluation', `${po.id} 加急评估`, '已请供应商评估部分先发 / 更快航班;升级计划员谈判。', true);
    }
    return { x, findings, priority, executed: { po: po.id, oldEta, newEta: x.new_eta, slip } };
  }

  findings.push({ level: 'medium', text: `回复类型无法判定(${x.kind})→ 转人工` });
  return { x, findings, priority: 'medium', executed: null };
}

// ------------------------------------------------------------------ extraction (ported from extract.js)

const SKU_RE = /\b((?:BW|SX|HX)-[A-Z0-9]{2,5})\b/;
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;
const money = (s) => Number(String(s).replace(/,/g, ''));

function erpExtractHospitalOrder(text) {
  const lines = [];
  for (const raw of text.split('\n')) {
    const sku = raw.match(SKU_RE);
    if (!sku) continue;
    const qty = raw.match(/qty[:\s]*([\d,]+)/i);
    const price = raw.match(/NZD\s*([\d,]+(?:\.\d+)?)/i);
    const date = raw.match(DATE_RE);
    lines.push({ sku: sku[1], qty: qty ? money(qty[1]) : null, unit_price: price ? money(price[1]) : null, requested_date: date ? date[1] : null });
  }
  const headerDate = text.match(/(?:by|deliver(?:y)? by|required by|installation by)\s*(\d{4}-\d{2}-\d{2})/i);
  return { channel: 'hospital_order', requested_date: headerDate ? headerDate[1] : (lines.find((l) => l.requested_date) || {}).requested_date || null, lines };
}

function erpExtractSupplierReply(text) {
  const po = text.match(/\b(PO-\d{5})\b/);
  const lower = text.toLowerCase();
  const schedule = [];
  const schedRe = /([\d,]+)\s*units?\s*(?:on|by|ship(?:ping)?\s*)\s*(\d{4}-\d{2}-\d{2})/gi;
  let m;
  while ((m = schedRe.exec(text)) !== null) schedule.push({ qty: money(m[1]), date: m[2] });
  let kind = 'unclear';
  if (schedule.length >= 2 || /remaining|balance|split|partial/i.test(text)) kind = 'split';
  else if (/(slip|delay|push|revised|now eta|moved)/i.test(lower)) kind = 'delayed';
  else if (/confirm/i.test(lower)) kind = 'confirmed';
  const etaM = text.match(/ETA[^\d]*(\d{4}-\d{2}-\d{2})/i);
  const dates = text.match(new RegExp(DATE_RE.source, 'g')) || [];
  const reasonM = text.match(/(?:due to|because of|owing to)\s+([^\n.]+)/i);
  return { channel: 'supplier_reply', po_number: po ? po[1] : null, kind, new_eta: etaM ? etaM[1] : (kind === 'delayed' ? dates[dates.length - 1] || null : null), schedule, reason: reasonM ? reasonM[1].trim() : null };
}

// ------------------------------------------------------------------ fixtures

function seedFixtures() {
  // sequence pins so created SO/PO numbers continue the Aotea book (cosmetic; asserts don't depend on them)
  setSetting('aotea_so', 10243);
  setSetting('aotea_po', 26050);

  const customers = [
    ['CUST-001', 'Auckland Site Services'],
    ['CUST-002', 'Wellington Joinery Works'],
    ['CUST-003', 'Christchurch Civil Contractors']
  ];
  for (const [id, name] of customers) q.run('INSERT OR REPLACE INTO customers (id, name) VALUES (?, ?)', id, name);

  // Pre-existing Aotea POs (only those the scenarios touch). status maps: Confirmed→line 'confirmed', Sent→line 'ordered'.
  // PO-26043: BTO back-to-back for SO-10228 (Wellington 2 dispensers), confirmed ETA 2026-07-15.
  q.run("INSERT OR REPLACE INTO purchase_orders (id, supplier_id, created_at, source, status) VALUES ('PO-26043','VEND-US01','2026-05-18','bto','open')");
  q.run("INSERT INTO po_lines (po_id, line_no, sku, qty_ordered, qty_confirmed, promise_date, original_promise, status, purch_price, purch_currency) VALUES ('PO-26043',1,'BW-TD100',2,2,'2026-07-15','2026-07-15','confirmed',2800.0,'USD')");
  // PO-26045: sent 2026-06-01 to VEND-KR01, unconfirmed (HX-IR41 ×400), planned 2026-06-30.
  q.run("INSERT OR REPLACE INTO purchase_orders (id, supplier_id, created_at, source, status) VALUES ('PO-26045','VEND-KR01','2026-06-01','mrp','open')");
  q.run("INSERT INTO po_lines (po_id, line_no, sku, qty_ordered, promise_date, original_promise, status, purch_price, purch_currency) VALUES ('PO-26045',1,'HX-IR41',400,'2026-06-30','2026-06-30','ordered',24.0,'USD')");
  // PO-26047: sent 2026-06-08 to VEND-UK01, unconfirmed (SX-FR20 ×350), planned 2026-06-25. Covers SC3 backorder.
  q.run("INSERT OR REPLACE INTO purchase_orders (id, supplier_id, created_at, source, status) VALUES ('PO-26047','VEND-UK01','2026-06-08','mrp','open')");
  q.run("INSERT INTO po_lines (po_id, line_no, sku, qty_ordered, promise_date, original_promise, status, purch_price, purch_currency) VALUES ('PO-26047',1,'SX-FR20',350,'2026-06-25','2026-06-25','ordered',28.0,'GBP')");

  // SO-10228: Wellington back-to-back, promised 2026-07-20, linked to PO-26043.
  q.run("INSERT OR REPLACE INTO sales_orders (id, customer_id, created_at, status) VALUES ('SO-10228','CUST-002','2026-05-15','Backorder')");
  q.run("INSERT INTO so_lines (so_id, sku, qty, price, requested_date, status, linked_po) VALUES ('SO-10228','BW-TD100',2,8500.0,'2026-07-20','open','PO-26043')");
}

// ------------------------------------------------------------------ run

const checks = [];
const ck = (name, pass, got) => checks.push({ name, pass, got });

await Engine.init();
Engine.reset();          // fresh seed (generic world + Aotea pilot overlay)
seedFixtures();          // Aotea customers / POs / SO-10228

// --- SC1: BTO back-to-back (Christchurch, 1 dispenser) ---
setSimDate('2026-06-12');
const sc1 = processCustomerOrder(
  `From: procurement, Christchurch Civil Contractors\n\nChristchurch Civil Contractors would like to order:\n- BW-TD100 Automatic tint dispenser, qty: 1 @ NZD 8,500.00\nRequired for site installation by 2026-08-15.`,
  '2026-06-12');
const sc1so = q.get('SELECT * FROM so_lines WHERE so_id = ?', sc1.executed.so.SalesOrderNumber);
ck('SC1 SO status Backorder', sc1.executed.so.SalesOrderStatus === 'Backorder', sc1.executed.so.SalesOrderStatus);
ck('SC1 back-to-back PO to VEND-US01', !!sc1.executed.po && poById(sc1.executed.po.PurchaseOrderNumber).supplier_id === 'VEND-US01', sc1.executed.po && sc1.executed.po.PurchaseOrderNumber);
ck('SC1 SO line LinkedPO persisted', sc1so.linked_po === sc1.executed.po.PurchaseOrderNumber, sc1so.linked_po);
ck('SC1 trade-agreement price 8500', sc1so.price === 8500, sc1so.price);

// --- SC2: chase + next-day confirm (PO-26045) ---
setSimDate('2026-06-12');
scanUnconfirmedPOs('2026-06-12');
const chase = q.all("SELECT * FROM alerts WHERE action_type = 'po_chase_email'");
ck('SC2 chase raised for PO-26045', chase.some((a) => a.title.includes('PO-26045')), chase.map((a) => a.title));
setSimDate('2026-06-13');
processSupplierReply(
  `From: orders, supplier\nWe confirm PO-26045 in full: 400 units of HX-IR41, ETA Auckland 2026-06-30.`,
  '2026-06-13');
const po45 = q.get("SELECT * FROM po_lines WHERE po_id = 'PO-26045'");
ck('SC2 PO-26045 status Confirmed', po45.status === 'confirmed', po45.status);
ck('SC2 ConfirmedDeliveryDate 2026-06-30', po45.promise_date === '2026-06-30', po45.promise_date);

// --- SC3: shortage split + backorder (Auckland, fire-rated sealant 80) ---
setSimDate('2026-06-15');
const sc3 = processCustomerOrder(
  `From: orders, Auckland Site Services\n\nAuckland Site Services needs, deliver by 2026-06-20:\n- SX-FR20 Fire-rated sealant kit, qty: 80 @ NZD 95.00`,
  '2026-06-15');
const sc3so = q.get('SELECT * FROM so_lines WHERE so_id = ?', sc3.executed.so.SalesOrderNumber);
ck('SC3 SO Backorder', sc3.executed.so.SalesOrderStatus === 'Backorder', sc3.executed.so.SalesOrderStatus);
ck('SC3 ship 60 / backorder 20', sc3so.ship_now === 60 && sc3so.backorder_qty === 20, `${sc3so.ship_now}/${sc3so.backorder_qty}`);
ck('SC3 backorder cover PO-26047', sc3so.backorder_cover === 'PO-26047', sc3so.backorder_cover);
ck('SC3 customer_backorder_notice activity', q.all("SELECT 1 FROM alerts WHERE action_type='customer_backorder_notice'").length > 0, '');

// --- SC4: split confirm (PO-26047: 200@06-19 + 150@07-03) ---
setSimDate('2026-06-16');
const sc4 = processSupplierReply(
  `From: exports, supplier\nWe confirm PO-26047 but split shipment only: we can ship 200 units on 2026-06-19 and the remaining 150 units on 2026-07-03, both by air.`,
  '2026-06-16');
const ds47 = q.all("SELECT * FROM delivery_schedules WHERE po_id = 'PO-26047'");
const po47 = q.get("SELECT * FROM po_lines WHERE po_id = 'PO-26047'");
ck('SC4 two delivery schedules', ds47.length === 2, ds47.length);
ck('SC4 PO Confirmed + DeliveryRemainder', po47.status === 'confirmed' && po47.delivery_remainder === 1, `${po47.status}/${po47.delivery_remainder}`);
ck('SC4 recognises SC3 backorder covered by first leg', sc4.findings.some((f) => f.text.includes('backorder') && f.text.includes('首批')), sc4.findings.map((f) => f.text));

// --- SC5: delay cascade (PO-26043 → SO-10228) ---
setSimDate('2026-06-17');
const sc5 = processSupplierReply(
  `From: scheduling, supplier\nDue to a component shortage on the dispenser line, PO-26043 (2 units BW-TD100) has slipped. Revised ETD 2026-08-03, new ETA Auckland 2026-08-10.`,
  '2026-06-17');
const po43 = q.get("SELECT * FROM po_lines WHERE po_id = 'PO-26043'");
const so10228 = q.get("SELECT * FROM sales_orders WHERE id = 'SO-10228'");
ck('SC5 slip = 26 days', sc5.executed.slip === 26, sc5.executed.slip);
ck('SC5 priority critical (breaks SO-10228 07-20)', sc5.priority === 'critical', sc5.priority);
ck('SC5 PO new date 2026-08-10', po43.promise_date === '2026-08-10', po43.promise_date);
ck('SC5 SO-10228 revised 2026-08-12', so10228.revised_date === '2026-08-12', so10228.revised_date);
ck('SC5 delay + expedite activities', q.all("SELECT 1 FROM alerts WHERE action_type='customer_delay_notice'").length > 0 && q.all("SELECT 1 FROM alerts WHERE action_type='expedite_evaluation'").length > 0, '');

// --- SC6: price variance + FEFO short-expiry (Wellington, extension sets 800) ---
setSimDate('2026-06-18');
const sc6 = processCustomerOrder(
  `From: supplies, Wellington Joinery Works\n\nWellington Joinery Works orders, deliver by 2026-06-25:\n- BW-PR25 Bonding primer 250mL, qty: 800 @ NZD 5.90`,
  '2026-06-18');
const sc6so = q.get('SELECT * FROM so_lines WHERE so_id = ?', sc6.executed.so.SalesOrderNumber);
const sc6alloc = JSON.parse(sc6so.allocations || '[]');
ck('SC6 price variance captured (5.90 vs 6.50)', sc6.findings.some((f) => f.text.includes('价格差异')), '');
ck('SC6 synced to agreement price 6.50', sc6so.price === 6.5, sc6so.price);
ck('SC6 FEFO picks short-expiry L23901 first', sc6alloc[0] && sc6alloc[0].batch_number === 'L23901', sc6alloc[0] && sc6alloc[0].batch_number);
ck('SC6 customer_quote_back activity', q.all("SELECT 1 FROM alerts WHERE action_type='customer_quote_back'").length > 0, '');

// --- SC7: 3-way invoice EXCEPTION on PO-26047 tail (AL-3415) ---
setSimDate('2026-07-12');
q.run("INSERT INTO product_receipts (grn, receipt_date, po_id, shipment_id, sku, received_qty, good_qty, batch_number, expiry_date, location) VALUES ('GRN-5538','2026-07-10','PO-26047','SH-26047-2','SX-FR20',150,150,'B5530','2027-06-30','A-03-2')");
const sc7 = erp.processInvoice({ invoice_number: 'AL-3415', po_id: 'PO-26047', shipment_id: 'SH-26047-2', sku: 'SX-FR20', qty: 150, unit_price: 29.5, currency: 'GBP', amount: 4425, invoice_date: '2026-07-12' }, '2026-07-12');
const vi = q.get("SELECT * FROM vendor_invoices WHERE invoice_number = 'AL-3415'");
ck('SC7 verdict EXCEPTION, amtVar 225', sc7.executed.verdict === 'EXCEPTION' && sc7.executed.amtVar === 225, JSON.stringify(sc7.executed));
ck('SC7 net payable 4200, payment on hold', vi.net_payable === 4200 && vi.payment_status.includes('hold'), `${vi.net_payable}/${vi.payment_status}`);
ck('SC7 due date 2026-09-10 (Saxondale 60-day terms)', sc7.executed.dueDate === '2026-09-10', sc7.executed.dueDate);
ck('SC7 invoice_dispute alert raised', q.all("SELECT 1 FROM alerts WHERE title LIKE '%AL-3415%'").length > 0, '');

// ------------------------------------------------------------------ report

console.log('\n=== 7-SCENARIO RE-ASSERT (brief §6.7-#1, against q.* store) ===');
let pass = 0;
let cur = '';
for (const c of checks) {
  const sc = c.name.slice(0, 3);
  if (sc !== cur) { cur = sc; console.log(''); }
  console.log(`  ${c.pass ? '✓' : '✗ FAIL'}  ${c.name}` + (c.pass ? '' : `   [got: ${c.got}]`));
  if (c.pass) pass++;
}
console.log(`\n  ${pass}/${checks.length} assertions green`);
if (pass !== checks.length) process.exit(1);
