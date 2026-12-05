// Run from project root: node --test test/integration/*.test.mjs
import assert from 'node:assert/strict';
import { before, beforeEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Exercise the shipped browser engine and bundled SQLite WASM, not a mock database.
const base = new URL('../../app/', import.meta.url);
const vendor = fileURLToPath(new URL('vendor/sql-wasm.js', base));
const vendorModule = { exports: {} };
new Function('module', 'exports', 'require', '__dirname', '__filename', readFileSync(vendor, 'utf8'))(
  vendorModule, vendorModule.exports, createRequire(import.meta.url), path.dirname(vendor), vendor);
const wasmBinary = readFileSync(new URL('vendor/sql-wasm.wasm', base));
globalThis.initSqlJs = (options) => vendorModule.exports({ ...options, wasmBinary });
const saved = new Map();
globalThis.localStorage = {
  getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, value),
  removeItem: (key) => saved.delete(key)
};
const { initDb, resetDb, q, addAlert, setSimDate, persist, getDb } = await import(new URL('lib/db.js', base));
const { processConfirmation } = await import(new URL('lib/rules.js', base));
const { Engine } = await import(new URL('engine.js', base));
const chase = await import(new URL('lib/chase.js', base));

before(async () => { await initDb(); });
beforeEach(() => {
  resetDb();
  setSimDate('2026-06-12');
  q.run("INSERT INTO suppliers (id,name,chase_after_days,lead_time_master) VALUES ('SYNTH','Synthetic vendor',2,10)");
  q.run("INSERT INTO supplier_stats (supplier_id) VALUES ('SYNTH')");
  q.run("INSERT INTO skus (sku,name,supplier_id,policy,on_hand,on_order,reorder_point,cost) VALUES ('TEST-1','Synthetic item','SYNTH','minmax',12,30,20,12.5)");
  q.run("INSERT INTO purchase_orders (id,supplier_id,created_at,status) VALUES ('PO-TEST','SYNTH','2026-06-01','open')");
  addLine(30, 1);
});
function addLine(qty, lineNo) {
  return q.run(`INSERT INTO po_lines (po_id,line_no,sku,qty_ordered,promise_date,original_promise,purch_price,purch_currency,shipment_id)
    VALUES ('PO-TEST',?,'TEST-1',?,'2026-06-15','2026-06-15',12.5,'NZD',?)`, lineNo, qty, `SH-TEST-${lineNo}`).lastInsertRowid;
}
const originalLine = () => q.get('SELECT * FROM po_lines WHERE line_no = 1');
const orderRows = () => q.all('SELECT * FROM po_lines ORDER BY id');
const reply = (lines) => processConfirmation({ po_number: 'PO-TEST', lines });
const split = (parts = [10, 20]) => reply(parts.map((qty, i) => ({ ref: 'TEST-1', qty, promise_date: `2026-06-${15 + i}` })));
const snapshot = () => JSON.stringify({ lines: orderRows(), sku: q.get("SELECT * FROM skus WHERE sku = 'TEST-1'"), receipts: q.all('SELECT * FROM product_receipts'), events: q.all('SELECT * FROM line_events') });
function followupAlert() {
  return addAlert({ priority: 'critical', title: 'Synthetic supplier follow-up', source: 'Test', detail: 'Three chases need a human response.', recommendation: 'Contact the supplier.', action: { type: 'acknowledge', payload: { line_id: originalLine().id } } });
}

test('same SKU on two PO lines goes to reconciliation, never an inferred split or auto-update', () => {
  addLine(80, 2);
  const before = snapshot();
  const result = split([30, 80]);
  assert.equal(result.autoCount, 0);
  assert.equal(result.alerts.length, 1);
  assert.equal(result.alerts[0].action_type, 'acknowledge');
  assert.match(result.alerts[0].detail, /lines 1 \(×30\), 2 \(×80\)/);
  assert.equal(snapshot(), before);
  const single = reply([{ ref: 'TEST-1', qty: 30, promise_date: '2026-06-15' }]);
  assert.equal(single.autoCount, 0);
  assert.equal(single.alerts[0].action_type, 'acknowledge');
  assert.equal(snapshot(), before);
});

test('a checked split partitions the original quantity and preserves price, stock and receipts', () => {
  const alert = split().alerts[0];
  assert.equal(alert.action_type, 'apply_split');
  assert.equal(orderRows().length, 1);
  const result = Engine.execAlert(alert.id);
  assert.equal(result.kind, 'simulation_executed');
  const rows = orderRows();
  assert.deepEqual(rows.map((line) => line.qty_ordered), [10, 20]);
  assert.equal(rows.reduce((sum, line) => sum + line.qty_confirmed, 0), 30);
  assert(rows.every((line) => line.purch_price === 12.5 && line.purch_currency === 'NZD'));
  assert.equal(new Set(rows.map((line) => line.shipment_id)).size, 2);
  assert.equal(q.get("SELECT on_order FROM skus WHERE sku = 'TEST-1'").on_order, 30);
  assert.equal(q.get("SELECT on_hand FROM skus WHERE sku = 'TEST-1'").on_hand, 12);
  assert.equal(q.all('SELECT * FROM product_receipts').length, 0);
  assert.throws(() => Engine.execAlert(alert.id), /no longer awaiting/);
});

test('known aliases for a single SKU form one checked split, not repeated independent updates', () => {
  q.run("INSERT INTO sku_xref (supplier_id,supplier_partno,sku) VALUES ('SYNTH','ALT-1','TEST-1')");
  const result = reply([
    { ref: 'TEST-1', qty: 10, promise_date: '2026-06-15' },
    { ref: 'ALT-1', qty: 20, promise_date: '2026-06-16' }
  ]);
  assert.equal(result.alerts.length, 1);
  assert.equal(result.autoCount, 0);
  assert.equal(result.alerts[0].action_type, 'apply_split');
});

test('invalid split totals and incomplete dates/quantities become follow-up without order writes', () => {
  const invalid = [
    [{ qty: 30, date: '2026-06-15' }, { qty: 80, date: '2026-06-16' }],
    [{ qty: 0, date: '2026-06-15' }, { qty: 30, date: '2026-06-16' }],
    [{ qty: -10, date: '2026-06-15' }, { qty: 40, date: '2026-06-16' }],
    [{ qty: 10.5, date: '2026-06-15' }, { qty: 19.5, date: '2026-06-16' }],
    [{ qty: 10, date: '2026-02-30' }, { qty: 20, date: '2026-06-16' }],
    [{ qty: 10, date: null }, { qty: 20, date: '2026-06-16' }]
  ];
  const before = snapshot();
  for (const parts of invalid) {
    const result = reply(parts.map(({ qty, date }) => ({ ref: 'TEST-1', qty, promise_date: date })));
    assert.equal(result.alerts[0].action_type, 'acknowledge');
    assert.equal(snapshot(), before);
  }
});

test('a stale saved split cannot bypass quantity validation or be marked complete', () => {
  const alert = addAlert({ priority: 'medium', title: 'Old split', source: 'Test', detail: 'Legacy proposal',
    action: { type: 'apply_split', payload: { line_id: originalLine().id, parts: [{ qty: 30, date: '2026-06-15' }, { qty: 80, date: '2026-06-16' }] } } });
  const before = snapshot();
  assert.throws(() => Engine.execAlert(alert.id), /Split blocked.*total 110/);
  assert.equal(snapshot(), before);
  assert.equal(q.get('SELECT status FROM alerts WHERE id = ?', alert.id).status, 'open');
  assert.equal(q.all('SELECT * FROM audit').length, 0);
});

test('split execution rechecks changed quantities and fulfillment activity', () => {
  const alert = split().alerts[0];
  q.run('UPDATE po_lines SET qty_ordered = 40 WHERE id = ?', originalLine().id);
  assert.throws(() => Engine.execAlert(alert.id), /quantity changed/);
  q.run('UPDATE po_lines SET qty_ordered = 30, qty_received = 5 WHERE id = ?', originalLine().id);
  const before = snapshot();
  assert.throws(() => Engine.execAlert(alert.id), /Shipment or receipt activity/);
  assert.equal(snapshot(), before);
  assert.equal(q.get('SELECT status FROM alerts WHERE id = ?', alert.id).status, 'open');
});

test('a split cannot overwrite a short confirmation or existing receipt schedule', () => {
  q.run('UPDATE po_lines SET qty_confirmed = 10, status = ? WHERE id = ?', 'confirmed', originalLine().id);
  assert.equal(split().alerts[0].action_type, 'acknowledge');
  q.run('UPDATE po_lines SET qty_confirmed = 30 WHERE id = ?', originalLine().id);
  q.run("INSERT INTO delivery_schedules (po_id,sku,qty,arrival_date) VALUES ('PO-TEST','TEST-1',30,'2026-06-15')");
  const before = snapshot();
  assert.equal(split().alerts[0].action_type, 'acknowledge');
  assert.equal(snapshot(), before);
});

test('taking ownership remains in the queue; only an explicit recorded outcome closes it', () => {
  const alert = followupAlert();
  const before = snapshot();
  assert.equal(Engine.execAlert(alert.id).kind, 'followup_started');
  let state = Engine.state();
  assert.equal(state.alerts.open.find((row) => row.id === alert.id).status, 'in_progress');
  assert.equal(state.kpis.alertsOpen, 1);
  assert.equal(snapshot(), before);
  assert.throws(() => Engine.recordFollowup(alert.id, { note: 'done', complete: true }), /10–2,000/);
  assert.throws(() => Engine.recordFollowup(alert.id, { note: 'Waiting for a supplier reply.', nextDate: '2026-06-11' }), /next follow-up date/);
  assert.throws(() => Engine.recordFollowup(alert.id, { note: 'Waiting for a supplier reply.', nextDate: '2026-02-30' }), /next follow-up date/);
  assert.equal(Engine.recordFollowup(alert.id, { note: 'Recorded a simulated call; response is still pending.', nextDate: '2026-06-13' }).kind, 'followup_recorded');
  state = Engine.state();
  assert.equal(state.kpis.alertsOpen, 1);
  assert.equal(state.alerts.open[0].followup_due, '2026-06-13');
  assert.equal(Engine.recordFollowup(alert.id, { note: 'Recorded the simulated outcome after checking the supplier response.', complete: true }).kind, 'followup_closed');
  state = Engine.state();
  assert.equal(state.kpis.alertsOpen, 0);
  assert.equal(state.alerts.recent[0].resolution_kind, 'followup_closed');
  assert.equal(snapshot(), before);
  assert(state.audit.every((row) => !row.actor.includes('executed')));
});

test('a chase escalation in progress is not regenerated and cannot be snoozed as a fresh task', () => {
  q.run('UPDATE po_lines SET chase_count = 2, last_chased = ? WHERE id = ?', '2026-06-08', originalLine().id);
  chase.run();
  const alert = q.get("SELECT * FROM alerts WHERE source = 'Chase Agent'");
  assert(alert);
  Engine.execAlert(alert.id);
  setSimDate('2026-06-20');
  chase.run();
  assert.equal(q.all("SELECT * FROM alerts WHERE source = 'Chase Agent'").length, 1);
  assert.throws(() => Engine.snooze(alert.id), /next follow-up date/);
});

test('unknown actions and missing order lines cannot be reported as executed', () => {
  const unknown = addAlert({ priority: 'medium', title: 'Unknown', source: 'Test', detail: '', action: { type: 'not_supported', payload: {} } });
  assert.throws(() => Engine.execAlert(unknown.id), /not supported/);
  assert.equal(q.get('SELECT status FROM alerts WHERE id = ?', unknown.id).status, 'open');
  const missing = addAlert({ priority: 'medium', title: 'Stale date change', source: 'Test', detail: '', action: { type: 'update_line_promise', payload: { line_id: 999999, new_date: '2026-06-20' } } });
  assert.throws(() => Engine.execAlert(missing.id), /no longer open/);
  assert.equal(q.get('SELECT status FROM alerts WHERE id = ?', missing.id).status, 'open');
});

test('fixed guide scenario routes a seven-day delay with demand impact to a person', () => {
  q.run("UPDATE po_lines SET qty_ordered = 40 WHERE id = ?", originalLine().id);
  q.run("INSERT INTO sales_orders (id,status) VALUES ('SO-TEST','open')");
  q.run("INSERT INTO so_lines (so_id,sku,qty,requested_date,status) VALUES ('SO-TEST','TEST-1',18,'2026-06-18','open')");
  const result = reply([{ ref: 'TEST-1', qty: 40, promise_date: '2026-06-22' }]);
  assert.equal(result.autoCount, 0);
  assert.equal(result.alerts[0].priority, 'critical');
  assert.equal(result.alerts[0].action_type, 'update_line_promise');
  assert.match(result.alerts[0].detail, /below reorder point/);
  assert.match(result.alerts[0].detail, /SO-TEST/);
  assert.equal(originalLine().promise_date, '2026-06-15');
});

test('old saved worlds migrate additively and unsafe pending splits become explicit follow-up', async () => {
  const oldDone = followupAlert();
  q.run("UPDATE alerts SET status = 'done', resolution = 'Acknowledged — no system change.' WHERE id = ?", oldDone.id);
  const oldSplit = addAlert({ priority: 'medium', title: 'Old split', source: 'Test', detail: '30 split into 30 + 80',
    action: { type: 'apply_split', payload: { line_id: originalLine().id, parts: [{ qty: 30, date: '2026-06-15' }, { qty: 80, date: '2026-06-16' }] } } });
  const before = snapshot();
  for (const column of ['followup_note', 'followup_due', 'resolution_kind']) getDb().run(`ALTER TABLE alerts DROP COLUMN ${column}`);
  persist();
  await Engine.init();
  assert.equal(snapshot(), before);
  assert.equal(q.get('SELECT resolution_kind FROM alerts WHERE id = ?', oldDone.id).resolution_kind, 'acknowledged_legacy');
  const current = q.get('SELECT * FROM alerts WHERE id = ?', oldSplit.id);
  assert.equal(current.status, 'open');
  assert.equal(current.action_type, 'acknowledge');
  assert.match(current.detail, /Earlier split proposal blocked/);
  assert.equal(q.all('SELECT * FROM suppliers').length, 1);
  const audits = q.all('SELECT * FROM audit').length;
  await Engine.init();
  assert.equal(q.all('SELECT * FROM audit').length, audits, 'migration is idempotent');
});

test('follow-up notes and dates survive a browser-world reload', async () => {
  const alert = followupAlert();
  Engine.execAlert(alert.id);
  Engine.recordFollowup(alert.id, { note: 'Simulated supplier follow-up is waiting for a response.', nextDate: '2026-06-14' });
  await Engine.init();
  const restored = Engine.state().alerts.open.find((row) => row.id === alert.id);
  assert.equal(restored.status, 'in_progress');
  assert.equal(restored.followup_due, '2026-06-14');
  assert.match(restored.followup_note, /waiting for a response/);
});

test('the shipped synthetic world initializes and advances with the new checks', async () => {
  resetDb();
  await Engine.init();
  const before = Engine.state();
  assert(before.kpis.skuCount >= 2000);
  await Engine.simDay();
  assert(Engine.state().kpis.simDate > before.kpis.simDate);
});

