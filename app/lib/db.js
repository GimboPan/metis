// SQLite persistence layer — CLIENT-SIDE port (sql.js / SQLite-WASM).
// Preserves the exact node:sqlite contract the engine speaks: q.get/all/run + helpers.
// The whole engine (extraction, chase, replenishment, drift) reads/writes po_lines
// through this surface. State persists as a base64 SQLite image in localStorage.
//
// Ported from the v1 reference engine (lib/db.js) — node:sqlite/fs/path removed; raw SQL kept verbatim.

// Preserve the original main-project slot. Aotea worlds use independent slots.
const LS_KEY = 'metis2:state:v1';
const MODE_KEY = 'metis2:mode:v1';
let activeMode=['normal','exceptions','batches'].includes(localStorage.getItem(MODE_KEY))?localStorage.getItem(MODE_KEY):'simulation';
export const demoMode=()=>activeMode;
const storageKey=()=>activeMode==='simulation'?LS_KEY:'metis2:aotea:'+activeMode+':v1';
export async function switchDemoMode(mode){
 if(!['simulation','normal','exceptions','batches'].includes(mode))throw Error('未知数据分支。');
 persist();clearTimeout(_saveTimer);const prior=activeMode;activeMode=mode;localStorage.setItem(MODE_KEY,mode);
 try{await initDb();}catch(e){activeMode=prior;localStorage.setItem(MODE_KEY,prior);await initDb();throw e;}
}

const FULFILLMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS shipment_allocations(po_line_id INTEGER,shipment_id TEXT,schedule_id INTEGER,PRIMARY KEY(po_line_id,shipment_id));
CREATE TABLE IF NOT EXISTS batch_demo_history(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT,sim_date TEXT,snapshot TEXT);
CREATE TABLE IF NOT EXISTS receiving_counts(id TEXT PRIMARY KEY, source_ref TEXT, po_line_id INTEGER, shipment_id TEXT, observed_qty INTEGER, final_delivery INTEGER, occurred_on TEXT, body TEXT, UNIQUE(source_ref,po_line_id));
CREATE TABLE IF NOT EXISTS fulfillment_exceptions(id TEXT PRIMARY KEY, kind TEXT, po_line_id INTEGER, shipment_id TEXT, difference_qty INTEGER, status TEXT, alert_id TEXT, source_ref TEXT, body TEXT, created_on TEXT, resolution TEXT);
CREATE TABLE IF NOT EXISTS exception_demo_history(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT,sim_date TEXT,snapshot TEXT);

CREATE TABLE IF NOT EXISTS fulfillment_events (
 id TEXT PRIMARY KEY, kind TEXT, source_ref TEXT, shipment_id TEXT,
 po_line_id INTEGER, qty INTEGER, occurred_on TEXT, body TEXT,
 UNIQUE(kind,source_ref,po_line_id)
);
CREATE TABLE IF NOT EXISTS fulfillment_demo_steps (
 step INTEGER PRIMARY KEY, title TEXT, sim_date TEXT, snapshot TEXT
);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS intake_documents (id TEXT PRIMARY KEY, source_key TEXT UNIQUE, body TEXT, extracted TEXT, result TEXT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS suppliers (
  id TEXT PRIMARY KEY, name TEXT, email TEXT,
  confirm_style TEXT,
  uses_own_partno INTEGER DEFAULT 0,
  chase_after_days INTEGER,
  avg_response_days REAL,
  reliability REAL,
  lead_time_master INTEGER,
  prompt_hint TEXT,
  notes TEXT,
  -- P2 (ERP merge): FX + due-date inputs
  currency_code TEXT DEFAULT 'NZD', payment_terms_days INTEGER DEFAULT 30,
  lead_months_air REAL, lead_months_sea REAL, country TEXT, is_pilot INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS supplier_stats (
  supplier_id TEXT PRIMARY KEY,
  responses INTEGER DEFAULT 0, total_response_days REAL DEFAULT 0,
  confirmations INTEGER DEFAULT 0, promise_changes INTEGER DEFAULT 0,
  chases_sent INTEGER DEFAULT 0, escalations INTEGER DEFAULT 0,
  otif_hits INTEGER DEFAULT 0, otif_total INTEGER DEFAULT 0,
  lead_samples TEXT DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS skus (
  sku TEXT PRIMARY KEY, name TEXT, supplier_id TEXT,
  policy TEXT,
  price REAL, cost REAL,
  on_hand INTEGER, on_order INTEGER DEFAULT 0,
  reorder_point INTEGER, max_level INTEGER, moq INTEGER,
  weekly_demand REAL, lead_time_days INTEGER,
  -- P2 (ERP merge): on_hand is now a derived cache = SUM(inventory_batches.physical_qty)
  purch_currency TEXT DEFAULT 'NZD', sales_price_nzd REAL, coverage_group TEXT, is_pilot INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_skus_supplier ON skus(supplier_id);

CREATE TABLE IF NOT EXISTS sku_xref (
  supplier_id TEXT, supplier_partno TEXT, sku TEXT,
  source TEXT, learned_at TEXT,
  PRIMARY KEY (supplier_id, supplier_partno)
);

CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, name TEXT);

CREATE TABLE IF NOT EXISTS sales_orders (
  id TEXT PRIMARY KEY, customer_id TEXT, created_at TEXT, status TEXT,
  -- P2 (ERP merge): supplier-delay cascade revises the SO ship date
  revised_date TEXT
);
CREATE TABLE IF NOT EXISTS so_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  so_id TEXT, sku TEXT, qty INTEGER, price REAL,
  requested_date TEXT, status TEXT DEFAULT 'open', po_linked INTEGER DEFAULT 0,
  -- P2 (ERP merge): ATP-shortfall split survives a round-trip
  allocations TEXT, ship_now INTEGER, backorder_qty INTEGER, backorder_cover TEXT,
  -- P2 (ERP merge): BTO back-to-back links the SO line to its purchase order
  linked_po TEXT
);
CREATE INDEX IF NOT EXISTS idx_so_lines_sku ON so_lines(sku);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id TEXT PRIMARY KEY, supplier_id TEXT, created_at TEXT,
  source TEXT,
  status TEXT DEFAULT 'open'
);
CREATE TABLE IF NOT EXISTS po_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id TEXT, line_no INTEGER, sku TEXT,
  qty_ordered INTEGER,
  qty_confirmed INTEGER DEFAULT 0,
  qty_shipped INTEGER DEFAULT 0,
  qty_received INTEGER DEFAULT 0,
  promise_date TEXT, original_promise TEXT,
  status TEXT DEFAULT 'ordered',
  last_supplier_touch TEXT,
  chase_count INTEGER DEFAULT 0, last_chased TEXT,
  -- P2 (ERP merge): split-confirmation remainder + buy-side fields
  delivery_remainder INTEGER DEFAULT 0, purch_price REAL, purch_currency TEXT, shipment_id TEXT, ship_date TEXT, request_date TEXT, delivered_date TEXT, qty_delivered INTEGER, qty_closed_short INTEGER DEFAULT 0, qty_approved_over INTEGER DEFAULT 0, original_order_qty INTEGER
);
CREATE INDEX IF NOT EXISTS idx_po_lines_po ON po_lines(po_id);
CREATE INDEX IF NOT EXISTS idx_po_lines_status ON po_lines(status);

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY, priority TEXT, title TEXT, source TEXT,
  detail TEXT, recommendation TEXT,
  action_type TEXT, action_payload TEXT,
  status TEXT DEFAULT 'open',
  auto INTEGER DEFAULT 0,
  created_at TEXT, resolved_at TEXT, resolution TEXT,
  followup_note TEXT, followup_due TEXT, resolution_kind TEXT
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT, sim_date TEXT, actor TEXT, action TEXT, detail TEXT
);

CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sim_date TEXT, channel TEXT, supplier_id TEXT,
  subject TEXT, body TEXT,
  status TEXT DEFAULT 'pending',
  engine TEXT, result TEXT
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sim_date TEXT, supplier_id TEXT, kind TEXT,
  subject TEXT, body TEXT
);

CREATE TABLE IF NOT EXISTS line_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sim_date TEXT, po_line_id INTEGER, kind TEXT, auto INTEGER, detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_line_events_date ON line_events(sim_date);

-- ===================== P2: ERP-tail native schema extension =====================
-- inventory_batches is the SOURCE OF TRUTH for stock; skus.on_hand is a synced
-- derived cache = SUM(physical_qty). Unlocks ATP, FEFO, QA, expiry.
CREATE TABLE IF NOT EXISTS inventory_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT, batch_number TEXT, expiry_date TEXT,
  physical_qty INTEGER DEFAULT 0, reserved INTEGER DEFAULT 0,
  qa_status TEXT DEFAULT 'Released',           -- 'Released' | 'Quarantine'
  landed_unit_nzd REAL, location TEXT, serial TEXT, note TEXT
);
CREATE INDEX IF NOT EXISTS idx_batches_sku ON inventory_batches(sku);

-- trade-agreement contract price (price-variance baseline for 3-way match)
CREATE TABLE IF NOT EXISTS sku_price_agreements (sku TEXT PRIMARY KEY, price REAL);

-- split confirmations: one PO line → many ship legs
CREATE TABLE IF NOT EXISTS delivery_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id TEXT, sku TEXT, qty INTEGER, ship_date TEXT, arrival_date TEXT, leg INTEGER, po_line_id INTEGER, source_document TEXT, original_arrival_date TEXT
);

-- goods receipts (GRN): "received" now writes a GRN row + a Quarantine batch
CREATE TABLE IF NOT EXISTS product_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  grn TEXT, receipt_date TEXT, po_id TEXT, shipment_id TEXT, sku TEXT,
  received_qty INTEGER, good_qty INTEGER, batch_number TEXT, expiry_date TEXT, location TEXT, po_line_id INTEGER
);

-- vendor invoices (driven by processInvoice 3-way match)
CREATE TABLE IF NOT EXISTS vendor_invoices (
  invoice_number TEXT PRIMARY KEY, vendor TEXT, po_id TEXT, shipment_id TEXT, sku TEXT,
  currency TEXT, amount REAL, match_result TEXT, variance REAL,
  net_payable REAL, payment_status TEXT, due_date TEXT
);

-- ISO-13485 QA gate (batch released to saleable stock only after QA)
CREATE TABLE IF NOT EXISTS quality_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qo TEXT, grn TEXT, sku TEXT, batch_number TEXT, qty INTEGER,
  status TEXT DEFAULT 'Open', released_by TEXT, released_date TEXT
);
`;

// ---------- WASM + persistence plumbing ----------

let SQL = null;   // sql.js module (loaded once)
let db = null;    // current Database handle (re-assignable; resetDb swaps it)

function u8ToB64(u8) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}
function b64ToU8(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

// Initialise sql.js (async, once) and open the DB from localStorage or fresh.
// MUST be awaited before any q.* / helper call.
export async function initDb() {
  if (!SQL) {
    SQL = await globalThis.initSqlJs({
      locateFile: (f) => new URL('../vendor/' + f, import.meta.url).href
    });
  }
  const saved = localStorage.getItem(storageKey());
  if (saved) {
    db = new SQL.Database(b64ToU8(saved));
  } else {
    db = new SQL.Database();
    db.run(SCHEMA);
  }
  db.run(FULFILLMENT_SCHEMA);
  db.run('CREATE TABLE IF NOT EXISTS intake_documents (id TEXT PRIMARY KEY, source_key TEXT UNIQUE, body TEXT, extracted TEXT, result TEXT)');
  for (const [table, column, type] of [['po_lines','qty_closed_short','INTEGER DEFAULT 0'],['po_lines','qty_approved_over','INTEGER DEFAULT 0'],['po_lines','original_order_qty','INTEGER'],['po_lines','ship_date','TEXT'],['po_lines','request_date','TEXT'],['po_lines','delivered_date','TEXT'],['po_lines','qty_delivered','INTEGER'],['product_receipts','po_line_id','INTEGER'],['delivery_schedules','po_line_id','INTEGER'],['delivery_schedules','source_document','TEXT'],['delivery_schedules','original_arrival_date','TEXT']]) {
    const known = new Set(db.exec('PRAGMA table_info('+table+')')[0].values.map(r=>r[1]));
    if (!known.has(column)) db.run('ALTER TABLE '+table+' ADD COLUMN '+column+' '+type);
  }
  // Additive migration: retain a returning visitor's simulated world and history.
  const columns = new Set(db.exec('PRAGMA table_info(alerts)')[0].values.map((row) => row[1]));
  for (const column of ['followup_note', 'followup_due', 'resolution_kind']) {
    if (!columns.has(column)) db.run(`ALTER TABLE alerts ADD COLUMN ${column} TEXT`);
  }
  db.run("UPDATE alerts SET resolution_kind = 'acknowledged_legacy' WHERE action_type = 'acknowledge' AND status = 'done' AND resolution_kind IS NULL");
  return db;
}

let _saveTimer = null;
export function persist() {
  if (!db) return;
  localStorage.setItem(storageKey(), u8ToB64(db.export()));
}
function scheduleSave() {
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(persist, 150);
}

function lastInsertRowid() {
  const r = db.exec('SELECT last_insert_rowid() AS id');
  return r.length ? r[0].values[0][0] : 0;
}

// ---------- the contract: q.get / q.all / q.run ----------
// Identical signatures to the node:sqlite original (variadic positional params).

export const q = {
  get: (sql, ...p) => {
    const st = db.prepare(sql);
    try { st.bind(p); return st.step() ? st.getAsObject() : undefined; }
    finally { st.free(); }
  },
  all: (sql, ...p) => {
    const st = db.prepare(sql);
    const out = [];
    try { st.bind(p); while (st.step()) out.push(st.getAsObject()); return out; }
    finally { st.free(); }
  },
  run: (sql, ...p) => {
    db.run(sql, p);
    const res = { changes: db.getRowsModified(), lastInsertRowid: lastInsertRowid() };
    scheduleSave();
    return res;
  }
};

// ---------- tiny helpers (ported verbatim from node:sqlite db.js) ----------

export function getSetting(key, fallback = null) {
  const row = q.get('SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : fallback;
}
export function setSetting(key, value) {
  q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}
export function nextSeq(key, prefix, pad = 4) {
  const n = Number(getSetting(key, '1'));
  setSetting(key, n + 1);
  return `${prefix}${String(n).padStart(pad, '0')}`;
}

export function simDate() { return getSetting('sim_date', '2026-06-12'); }
export function setSimDate(d) { setSetting('sim_date', d); }
export function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}

export function audit(actor, action, detail) {
  // node:sqlite used new Date().toISOString() for `ts`; keep a wall-clock-free stable stamp
  // so determinism (reset → replay) holds. Use sim_date for ts too.
  q.run('INSERT INTO audit (ts, sim_date, actor, action, detail) VALUES (?, ?, ?, ?, ?)',
    simDate(), simDate(), actor, action, detail);
}

export function addAlert(a) {
  const id = nextSeq('alert_seq', 'AL-');
  q.run(`INSERT INTO alerts (id, priority, title, source, detail, recommendation, action_type, action_payload, status, auto, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, a.priority, a.title, a.source, a.detail, a.recommendation || '',
    a.action ? a.action.type : 'acknowledge', JSON.stringify(a.action ? a.action.payload || {} : {}),
    a.status || 'open', a.auto ? 1 : 0, simDate());
  return q.get('SELECT * FROM alerts WHERE id = ?', id);
}

export function event(po_line_id, kind, auto, detail) {
  q.run('INSERT INTO line_events (sim_date, po_line_id, kind, auto, detail) VALUES (?, ?, ?, ?, ?)',
    simDate(), po_line_id, kind, auto ? 1 : 0, detail || '');
}

export function resetDb() {
  db = new SQL.Database();
  db.run(SCHEMA);
  db.run(FULFILLMENT_SCHEMA);
  localStorage.removeItem(storageKey());
}

export function getDb() { return db; }
export const DB_PATH = LS_KEY;

// Keep an alert update and its audit trail atomic if an executor rejects stale input.
export function transaction(fn) {
  db.run('BEGIN');
  try {
    const result = fn();
    db.run('COMMIT');
    return result;
  } catch (error) {
    db.run('ROLLBACK');
    throw error;
  }
}
