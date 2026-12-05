// pilot.js — the "Aotea pilot" overlay: 9 hand-curated SKUs + 3 vendors + their
// short-dated batches, injected as a FIXED, non-PRNG set alongside the generated
// 10×200 world. The clone PRNG must never clobber these (distinct BW-/SX-/HX- codes).
//
// Structure (codes, batch numbers, qtys, expiries, prices) is lifted verbatim from
// an earlier ERP simulator/master.js so the 7 scenario facts assert green. Human-readable
// vendor/place labels are SCRUBBED to clean fictional names (none are asserted).

import { q, addDays } from './db.js';

// 3 pilot vendors — names are fictional (real ones scrubbed); codes/currency/terms kept.
const VENDORS = [
  { id: 'VEND-US01', name: 'Brightwater Bonding Inc',  country: 'US', ccy: 'USD', terms: 30, air: 2.0, sea: 2.5, prefix: 'PV-US' },
  { id: 'VEND-UK01', name: 'Saxondale Sealants Ltd', country: 'UK', ccy: 'GBP', terms: 60, air: 1.5, sea: 2.5, prefix: 'PV-UK' },
  { id: 'VEND-KR01', name: 'Helix Anchoring Co',        country: 'IL', ccy: 'USD', terms: 30, air: 1.5, sea: null, prefix: 'PV-KR' }
];

// policy map: BTO→backorder, FCST→forecast, MM→minmax
const SKUS = [
  { sku: 'BW-TD100', name: 'Automatic tint dispenser',        vendor: 'VEND-US01', cov: 'BTO',  ccy: 'USD', purch: 2800.00, moq: 1,    sell: 8500.00, demMo: 2,    leadMo: 2.0 },
  { sku: 'BW-EP40', name: 'Structural epoxy cartridge 400mL',           vendor: 'VEND-US01', cov: 'FCST', ccy: 'USD', purch: 6.50,    moq: 1000, sell: 18.90,   demMo: 3449, leadMo: 2.5 },
  { sku: 'BW-PR25', name: 'Bonding primer 250mL',                   vendor: 'VEND-US01', cov: 'FCST', ccy: 'USD', purch: 2.10,    moq: 1000, sell: 6.50,    demMo: 2495, leadMo: 2.5 },
  { sku: 'SX-SL30',  name: 'Silicone sealant 300mL',            vendor: 'VEND-UK01', cov: 'FCST', ccy: 'GBP', purch: 1.80,    moq: 2000, sell: 7.20,    demMo: 4070, leadMo: 2.5 },
  { sku: 'SX-HP29',  name: 'Hybrid polymer sealant 290mL',   vendor: 'VEND-UK01', cov: 'FCST', ccy: 'GBP', purch: 3.20,    moq: 1000, sell: 11.50,   demMo: 1479, leadMo: 2.5 },
  { sku: 'SX-FR20', name: 'Fire-rated sealant kit',              vendor: 'VEND-UK01', cov: 'MM',   ccy: 'GBP', purch: 28.00,   moq: 50,   sell: 95.00,   demMo: 201,  leadMo: 1.5, min: 300, max: 510 },
  { sku: 'HX-CA16', name: 'Chemical anchor capsule M16',             vendor: 'VEND-KR01', cov: 'FCST', ccy: 'USD', purch: 11.00,   moq: 500,  sell: 32.00,   demMo: 1013, leadMo: 1.5 },
  { sku: 'HX-IR41', name: 'Injection anchor resin 410mL',        vendor: 'VEND-KR01', cov: 'MM',   ccy: 'USD', purch: 24.00,   moq: 200,  sell: 68.00,   demMo: 394,  leadMo: 1.5, min: 590, max: 1180 },
  { sku: 'HX-GK08', name: 'Anchor installation kit',          vendor: 'VEND-KR01', cov: 'MM',   ccy: 'USD', purch: 38.00,   moq: 100,  sell: 105.00,  demMo: 289,  leadMo: 1.5, min: 420, max: 820 }
];

// batches verbatim (item, batch, expiry, physical, reserved [, qa, serial, note])
const BATCHES = [
  ['BW-TD100', 'SN-77012', null,         1,    1, 'Released', 'SN-77012', 'demo unit, non-saleable'],
  ['BW-EP40', 'L24118', '2027-08-31', 5200, 0],
  ['BW-EP40', 'L24139', '2027-11-30', 3000, 0],
  ['BW-PR25', 'L23901', '2026-08-31', 3000, 0],   // short expiry → FEFO priority
  ['BW-PR25', 'L24005', '2026-12-31', 6500, 0],
  ['BW-PR25', 'L24102', '2027-03-31', 5000, 0],
  ['SX-SL30',  'B5521', '2027-02-28', 4000, 0],
  ['SX-SL30',  'B5544', '2027-06-30', 5000, 0],
  ['SX-HP29',  'B5490', '2026-11-30', 2100, 0],
  ['SX-FR20', 'B5470', '2027-01-31',  160, 100],  // 100 reserved → ATP 60
  ['HX-CA16', 'H8810', '2027-04-30', 2100, 0],
  ['HX-IR41', 'H8795', '2026-08-31',  150, 0],     // short expiry → FEFO priority
  ['HX-IR41', 'H8841', '2027-02-28',  550, 0],
  ['HX-GK08', 'H8760', '2026-09-30',  180, 0],
  ['HX-GK08', 'H8802', '2027-01-31',  240, 0]
];

const POLICY = { BTO: 'backorder', FCST: 'forecast', MM: 'minmax' };

export function buildAoteaPilot() {
  for (const v of VENDORS) {
    q.run(`INSERT OR REPLACE INTO suppliers
      (id, name, email, confirm_style, uses_own_partno, chase_after_days, avg_response_days, reliability,
       lead_time_master, prompt_hint, notes, currency_code, payment_terms_days, lead_months_air, lead_months_sea, country, is_pilot)
      VALUES (?, ?, ?, 'body_table', 0, 5, 2.0, 0.88, ?, '', 'Aotea pilot vendor', ?, ?, ?, ?, ?, 1)`,
      v.id, v.name, v.name.toLowerCase().replace(/[^a-z]+/g, '.') + '@example.com',
      Math.round((v.air || 2) * 30.4), v.ccy, v.terms, v.air, v.sea, v.country);
    q.run('INSERT OR IGNORE INTO supplier_stats (supplier_id) VALUES (?)', v.id);
  }

  for (const s of SKUS) {
    const weekly = +(s.demMo / 4.33).toFixed(1);
    const lead = Math.round(s.leadMo * 30.4);
    const policy = POLICY[s.cov];
    const rop = policy === 'minmax' ? s.min : policy === 'forecast' ? Math.max(2, Math.round(weekly * (lead / 7) + weekly)) : 0;
    const maxLevel = policy === 'minmax' ? s.max : policy === 'forecast' ? rop + Math.round(weekly * 8) : 0;
    q.run(`INSERT OR REPLACE INTO skus
      (sku, name, supplier_id, policy, price, cost, on_hand, on_order, reorder_point, max_level, moq,
       weekly_demand, lead_time_days, purch_currency, sales_price_nzd, coverage_group, is_pilot)
      VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      s.sku, s.name, s.vendor, policy, s.sell, s.purch, rop, maxLevel, s.moq, weekly, lead, s.ccy, s.sell, s.cov);
    q.run('INSERT OR REPLACE INTO sku_price_agreements (sku, price) VALUES (?, ?)', s.sku, s.sell);
  }

  for (const [sku, batch, exp, phys, resv, qa, serial, note] of BATCHES) {
    q.run(`INSERT INTO inventory_batches (sku, batch_number, expiry_date, physical_qty, reserved, qa_status, serial, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      sku, batch, exp, phys, resv, qa || 'Released', serial || null, note || null);
  }

  // sync derived on_hand cache for the 9 pilot SKUs
  for (const s of SKUS) {
    const r = q.get('SELECT COALESCE(SUM(physical_qty),0) AS n FROM inventory_batches WHERE sku = ?', s.sku);
    q.run('UPDATE skus SET on_hand = ? WHERE sku = ?', r.n, s.sku);
  }
}
