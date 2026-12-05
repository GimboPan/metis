// Headless Node harness for Metis 2.0 Phase-1 verification.
// Lives OUTSIDE app/ — never ships. Shims localStorage + sql.js so the real
// app/engine.js runs unmodified in Node. Run: node test/harness.mjs
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(__dirname, '..', 'app', 'vendor');
const require = createRequire(import.meta.url);

// --- localStorage shim (Map-backed, mimics the browser Storage contract) ---
function makeLocalStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _raw: m,
  };
}
globalThis.localStorage = makeLocalStorage();

// --- sql.js shim: wrap real initSqlJs, force a filesystem locateFile ---
const realInitSqlJs = require(path.join(VENDOR, 'sql-wasm.js'));
globalThis.initSqlJs = () => realInitSqlJs({ locateFile: (f) => path.join(VENDOR, f) });

const { Engine } = await import('../app/engine.js');
const erp = await import('../app/lib/erp.js');
const { q } = await import('../app/lib/db.js');

const pct = (r) => (r == null ? 'n/a' : (r * 100).toFixed(2) + '%');
const boardHash = (s) => JSON.stringify(s.poBoard);

async function freshRun(weeks) {
  Engine.reset();
  for (let i = 0; i < weeks; i++) await Engine.simWeek();
  return Engine.state();
}

async function main() {
  await Engine.init();

  // ---- 1. Pure-sim touchless over 14 days (no human actioning) ----
  let s = await freshRun(2);
  const pureTouchless = s.kpis.touchlessWeek;
  console.log('\n=== PURE SIM (reset + 1week x2, no queue worked) ===');
  console.log('  sim_date        :', s.kpis.simDate);
  console.log('  touchlessWeek   :', pct(pureTouchless), `(raw ${pureTouchless})`);
  console.log('  autoWeek        :', s.kpis.autoWeek);
  console.log('  processedWeek   :', s.kpis.processedWeek, '(manual =', s.kpis.processedWeek - s.kpis.autoWeek, ')');
  console.log('  alertsOpen      :', s.kpis.alertsOpen);
  console.log('  touchless series:', s.touchless.map((p) => (p.rate == null ? '·' : Math.round(p.rate * 100))).join(' '));

  // ---- 2. Determinism: two clean runs must be byte-identical ----
  const a = await freshRun(2);
  const b = await freshRun(2);
  const detTouchless = a.kpis.touchlessWeek === b.kpis.touchlessWeek;
  const detBoard = boardHash(a) === boardHash(b);
  console.log('\n=== DETERMINISM (§5.9-#8: two clean reset+1week x2) ===');
  console.log('  touchlessWeek equal:', detTouchless, `(${pct(a.kpis.touchlessWeek)} vs ${pct(b.kpis.touchlessWeek)})`);
  console.log('  poBoard equal      :', detBoard);

  // ---- 3. Worked-queue: does working exceptions move touchless? ----
  // Measure WITHIN the same 7-day window so the human (manual) events are in-window.
  Engine.reset();
  await Engine.simWeek();
  const before = Engine.state();
  const open = before.alerts.open.slice();
  let worked = 0;
  const byType = {};
  for (const al of open) {
    byType[al.action_type] = (byType[al.action_type] || 0) + 1;
    try { Engine.execAlert(al.id); worked++; } catch (e) { /* some not executable */ }
  }
  const after = Engine.state(); // read immediately — no extra simWeek, events stay in-window
  console.log('\n=== WORKED QUEUE (reset, 1week, execAlert all open, read same-week) ===');
  console.log('  open alerts before  :', open.length, '| executed:', worked);
  console.log('  alert action_types  :', JSON.stringify(byType));
  console.log('  touchlessWeek before:', pct(before.kpis.touchlessWeek), `(auto ${before.kpis.autoWeek}/${before.kpis.processedWeek})`);
  console.log('  touchlessWeek after :', pct(after.kpis.touchlessWeek), `(auto ${after.kpis.autoWeek}/${after.kpis.processedWeek})`);
  console.log('  manual after        :', after.kpis.processedWeek - after.kpis.autoWeek, '/ processed', after.kpis.processedWeek);

  // ---- 3b. ERP capabilities (§6.7 #2/#3/#4) against the Aotea pilot overlay ----
  Engine.reset();
  const checks = [];
  const ck = (name, pass, got) => checks.push({ name, pass, got });

  // agreementPrice (trade-agreement price)
  ck('agreementPrice BW-TD100 = 8500', erp.agreementPrice('BW-TD100') === 8500, erp.agreementPrice('BW-TD100'));

  // ATP = physical − reserved, Released only (SC3 fact: SX-FR20 ATP 60)
  const atp = erp.atpBatches('SX-FR20');
  const atpTotal = atp.reduce((s, b) => s + b.ATP, 0);
  ck('ATP SX-FR20 = 60 (B5470 160−100)', atpTotal === 60, atpTotal);

  // FEFO allocation: 80 → 60 from B5470 + shortage 20 (SC3)
  const alloc = erp.allocateFEFO('SX-FR20', 80);
  ck('FEFO SX-FR20 ×80 → B5470 ×60, shortage 20',
    alloc.plan.length === 1 && alloc.plan[0].batch_number === 'B5470' && alloc.plan[0].qty === 60 && alloc.shortage === 20,
    JSON.stringify(alloc));

  // FEFO short-expiry priority (SC6 fact: L23901 first for BW-PR25)
  const allocExt = erp.allocateFEFO('BW-PR25', 3500);
  ck('FEFO BW-PR25 picks short-expiry L23901 first',
    allocExt.plan[0].batch_number === 'L23901' && allocExt.plan[0].qty === 3000 && allocExt.plan[1].batch_number === 'L24005',
    JSON.stringify(allocExt.plan.map(p => p.batch_number)));

  // derived on_hand = SUM(physical_qty)
  const skuRow = q.get("SELECT on_hand FROM skus WHERE sku = 'SX-FR20'");
  const batSum = q.get("SELECT COALESCE(SUM(physical_qty),0) AS n FROM inventory_batches WHERE sku = 'SX-FR20'").n;
  ck('on_hand SX-FR20 derived = SUM(batches) = 160', skuRow.on_hand === batSum && batSum === 160, `${skuRow.on_hand}/${batSum}`);

  // 3-way match EXCEPTION (SC7 shape): invoice price > PO price beyond tolerance
  // set up a confirmed PO line + GRN, then invoice high.
  q.run("INSERT INTO purchase_orders (id, supplier_id, created_at, source, status) VALUES ('PO-90001','VEND-UK01','2026-06-12','mrp','open')");
  q.run("INSERT INTO po_lines (po_id, line_no, sku, qty_ordered, qty_confirmed, promise_date, original_promise, status, purch_price, purch_currency, shipment_id) VALUES ('PO-90001',1,'SX-FR20',150,150,'2026-06-20','2026-06-20','confirmed',28.0,'GBP','SH-90001-1')");
  q.run("INSERT INTO product_receipts (grn, receipt_date, po_id, shipment_id, sku, received_qty, good_qty, batch_number, expiry_date, location) VALUES ('GRN-90001','2026-06-21','PO-90001','SH-90001-1','SX-FR20',150,150,'SX-FR20-GRN-90001','2027-12-01','MAIN')");
  const inv = erp.processInvoice({ invoice_number: 'AL-3415', po_id: 'PO-90001', shipment_id: 'SH-90001-1', sku: 'SX-FR20', qty: 150, unit_price: 29.5, currency: 'GBP', amount: 4425, invoice_date: '2026-07-12' });
  ck('3-way EXCEPTION amtVar 225 > tol 50, netPayable 4200, due 2026-09-10',
    inv.executed.verdict === 'EXCEPTION' && inv.executed.amtVar === 225 && inv.executed.netPayable === 4200 && inv.executed.dueDate === '2026-09-10',
    JSON.stringify(inv.executed));

  console.log('\n=== ERP CAPABILITIES (§6.7 #2/#3/#4 + SC3/SC6/SC7 facts) ===');
  for (const c of checks) console.log(`  ${c.pass ? '✓' : '✗ FAIL'}  ${c.name}` + (c.pass ? '' : `  [got: ${c.got}]`));
  const erpPass = checks.every(c => c.pass);

  // ---- 4. localStorage quota after 28 sim days (§5.9-#10) ----
  Engine.reset();
  for (let i = 0; i < 4; i++) await Engine.simWeek();
  const raw = globalThis.localStorage.getItem('metis2:state:v1');
  const decodedMB = (raw.length * 0.75) / 1e6;
  console.log('\n=== QUOTA (§5.9-#10: reset + 1week x4 = 28 days) ===');
  console.log('  b64 length      :', raw.length);
  console.log('  decoded MB      :', decodedMB.toFixed(3), decodedMB < 5 ? '✓ < 5MB' : '✗ OVER 5MB');

  // ---- 5. Persistence roundtrip (re-open from same localStorage) ----
  const persisted = Engine.state();
  await Engine.init(); // re-open from saved bytes (simulates reload)
  const reopened = Engine.state();
  const persistOk = persisted.kpis.simDate === reopened.kpis.simDate && boardHash(persisted) === boardHash(reopened);
  console.log('\n=== PERSISTENCE roundtrip (re-init from saved bytes) ===');
  console.log('  sim_date kept   :', persisted.kpis.simDate, '==', reopened.kpis.simDate);
  console.log('  board kept      :', persistOk);

  console.log('\n--- SUMMARY ---');
  console.log('  pinned T (pure-sim touchlessWeek) =', pct(pureTouchless), `[raw ${pureTouchless}]`);
  console.log('  determinism:', detTouchless && detBoard ? 'PASS' : 'FAIL');
  console.log('  quota     :', decodedMB < 5 ? 'PASS' : 'FAIL', `(${decodedMB.toFixed(3)} MB)`);
  console.log('  persistence:', persistOk ? 'PASS' : 'FAIL');
}

main().catch((e) => { console.error('HARNESS ERROR:', e); process.exit(1); });
