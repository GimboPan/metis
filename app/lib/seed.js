// Seed generator — 10 suppliers (each with a behavioural playbook),
// 2000 SKUs (200 per supplier), part-number cross-references, customers,
// open sales orders and an initial PO book so day 0 isn't empty.
// Deterministic PRNG so resets are reproducible.

import { q, setSetting, nextSeq, simDate, addDays, audit } from './db.js';
import { buildAoteaPilot } from './pilot.js';

// mulberry32 — deterministic
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SUPPLIERS = [
  { id: 'SUP-01', prefix: 'AX', name: 'Apex Fastening Supply',      style: 'body_table', own: 0, chase: 3, resp: 1.2, rel: 0.92, lead: 14,
    hint: 'Confirms with a clean line table: SKU | qty | ship date. Uses our SKU codes.' },
  { id: 'SUP-02', prefix: 'MM', name: 'Meridian Metal Components', style: 'own_partno', own: 1, chase: 4, resp: 2.0, rel: 0.85, lead: 21,
    hint: 'References their own part numbers (MMC-NNNNN). "Ship week" means the week goods leave their dock.' },
  { id: 'SUP-03', prefix: 'CD', name: 'Cascade Drive Systems',           style: 'terse',      own: 0, chase: 3, resp: 3.8, rel: 0.74, lead: 28,
    hint: 'Terse one-line replies. Frequently slips dates; a bare date in the reply is the NEW promise date.' },
  { id: 'SUP-04', prefix: 'BR', name: 'BlueRidge Resins',    style: 'body_table', own: 0, chase: 4, resp: 1.8, rel: 0.90, lead: 18,
    hint: 'Reliable confirmer. Occasional MOQ rounding — confirmed qty may exceed ordered qty.' },
  { id: 'SUP-05', prefix: 'LS', name: 'Lakeshore Steel',     style: 'body_table', own: 0, chase: 4, resp: 2.6, rel: 0.78, lead: 24,
    hint: 'Often splits lines into partial shipments: two qty/date pairs for one SKU is a split, not a duplicate.' },
  { id: 'SUP-06', prefix: 'PH', name: 'Pinnacle Hardware',  style: 'body_table', own: 0, chase: 3, resp: 1.4, rel: 0.88, lead: 12,
    hint: 'Fast, clean confirmations using our SKU codes.' },
  { id: 'SUP-07', prefix: 'RW', name: 'Redwood Woodcare',       style: 'terse',      own: 0, chase: 5, resp: 5.2, rel: 0.72, lead: 30,
    hint: 'Slow responder — most lines only confirm after a chase. Replies are short and often partial.' },
  { id: 'SUP-08', prefix: 'SS', name: 'Summit Safety Supplies',  style: 'body_table', own: 0, chase: 3, resp: 1.1, rel: 0.93, lead: 10,
    hint: 'Very reliable; same-day or next-day confirmations.' },
  { id: 'SUP-09', prefix: 'HV', name: 'Harborview Valves',    style: 'own_partno', own: 1, chase: 4, resp: 2.8, rel: 0.82, lead: 26,
    hint: 'Uses their catalogue numbers (HVO-NNNNN). New catalogue items appear without warning — expect unmapped part numbers.' },
  { id: 'SUP-10', prefix: 'FL', name: 'Frontier Lubricants',       style: 'terse',      own: 0, chase: 5, resp: 5.8, rel: 0.62, lead: 32,
    hint: 'Chaotic: qty mismatches, missing dates, needs repeated chasing. Treat every reply with suspicion.' }
];

const CATEGORIES = [
  ['Epoxy Adhesive', 'mL'], ['Silicone Sealant', 'mL'], ['Hex Bolt', 'mm'], ['Masking Tape', 'mm'],
  ['Wood Primer', 'L'], ['Sanding Disc', 'grit'], ['Cable Tie', 'mm'], ['Chemical Anchor', 'mL'],
  ['Expanding Foam', 'mL'], ['Spray Lubricant', 'mL'], ['Cutting Disc', 'mm'], ['Thread Locker', 'mL'],
  ['Contact Adhesive', 'L'], ['Hose Clamp', 'mm'], ['Duct Tape', 'm'], ['Drill Bit', 'mm'],
  ['Wall Plug', 'mm'], ['Concrete Patch', 'kg'], ['Deck Oil', 'L'], ['Fastener Kit', 'pack']
];

const CUSTOMERS = [
  { id: 'CUST-01', name: 'Harbour City Construction' },
  { id: 'CUST-02', name: 'Northgate Joinery' },
  { id: 'CUST-03', name: 'Riverton Boatbuilders' },
  { id: 'CUST-04', name: 'Lakeland Engineering' },
  { id: 'CUST-05', name: 'St. Aubyn Property Services' },
  { id: 'CUST-06', name: 'Westmere Fit-Out Group' }
];

function buildSeed() {
  const rand = rng(20260612);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const ri = (min, max) => Math.floor(min + rand() * (max - min + 1));
  const today = simDate();

  setSetting('po_seq', 1001);
  setSetting('so_seq', 5001);
  setSetting('alert_seq', 1);
  // Pin sim_start to a fixed date so the demo never depends on wall-clock.
  // (Source set this to `today`; the client-side demo hardcodes the seed date.)
  setSetting('sim_start', '2026-06-12');

  for (const s of SUPPLIERS) {
    q.run(`INSERT INTO suppliers (id, name, email, confirm_style, uses_own_partno, chase_after_days, avg_response_days, reliability, lead_time_master, prompt_hint, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.id, s.name, s.name.toLowerCase().replace(/[^a-z]+/g, '.') + '@example.com',
      s.style, s.own, s.chase, s.resp, s.rel, s.lead, s.hint, '');
    q.run('INSERT INTO supplier_stats (supplier_id) VALUES (?)', s.id);
  }
  for (const c of CUSTOMERS) q.run('INSERT INTO customers (id, name) VALUES (?, ?)', c.id, c.name);

  // ----- 2000 SKUs: 200 per supplier -----
  const insSku = `INSERT INTO skus (sku, name, supplier_id, policy, price, cost, on_hand, on_order, reorder_point, max_level, moq, weekly_demand, lead_time_days)
                  VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`;
  const insXref = 'INSERT INTO sku_xref (supplier_id, supplier_partno, sku, source, learned_at) VALUES (?, ?, ?, ?, ?)';

  for (const s of SUPPLIERS) {
    for (let i = 0; i < 200; i++) {
      const sku = `${s.prefix}-${1001 + i}`;
      const [cat, unit] = pick(CATEGORIES);
      const name = `${cat} ${ri(2, 60)}${unit} ${pick(['Std', 'Pro', 'Plus', 'Eco', 'XL', 'Mini'])}`;
      const r = rand();
      const policy = r < 0.5 ? 'minmax' : r < 0.8 ? 'forecast' : 'backorder';
      // weekly demand: many slow movers, few fast movers (≈ avg 4/wk over replenished SKUs)
      const demand = policy === 'backorder' ? 0 : Math.round(Math.pow(rand(), 2) * 14 * 10) / 10;
      const lead = s.lead + ri(-2, 4);
      const rop = policy === 'backorder' ? 0 : Math.max(2, Math.round((demand * lead) / 7 + demand * 0.8));
      const maxLevel = policy === 'backorder' ? 0 : rop + Math.max(10, Math.round(demand * 8));
      const moq = pick([1, 5, 10, 10, 20, 25, 50]);
      const cost = Math.round((2 + rand() * 180) * 100) / 100;
      const price = Math.round(cost * (1.3 + rand() * 0.5) * 100) / 100;
      // most stock healthy (1.0–2.5 × ROP); ~6% already below ROP to seed day-1 suggestions
      const onHand = policy === 'backorder' ? 0
        : rand() < 0.06 ? ri(0, Math.max(1, rop - 1))
        : Math.round(rop * (1.0 + rand() * 1.5));
      q.run(insSku, sku, name, s.id, policy, price, cost, onHand, rop, maxLevel, moq, demand, lead);

      // P2: materialize stock as inventory_batches (the source of truth);
      // skus.on_hand stays = SUM(physical_qty) so the derived-cache contract holds from day 0.
      if (onHand > 0) {
        const nB = rand() < 0.4 ? 2 : 1;
        let rem = onHand;
        for (let b = 0; b < nB; b++) {
          const qbt = b === nB - 1 ? rem : Math.max(1, Math.round(onHand * (0.3 + rand() * 0.3)));
          rem -= qbt;
          const exp = addDays(today, (6 + ri(0, 24)) * 30);
          q.run("INSERT INTO inventory_batches (sku, batch_number, expiry_date, physical_qty, reserved, qa_status) VALUES (?, ?, ?, ?, 0, 'Released')",
            sku, `${s.prefix}B${1001 + i}-${b + 1}`, exp, qbt);
          if (rem <= 0) break;
        }
      }
      // trade-agreement baseline = list price (price-variance reference for 3-way match)
      q.run('INSERT OR IGNORE INTO sku_price_agreements (sku, price) VALUES (?, ?)', sku, price);

      // cross-reference for own-partno suppliers: 85% pre-mapped, 15% unmapped (xref learning fuel)
      if (s.own && rand() < 0.85) {
        const partno = `${s.prefix === 'MM' ? 'MMC' : 'HVO'}-${80000 + i * 7 + ri(0, 6)}`;
        q.run(insXref, s.id, partno, sku, 'seed', today);
      }
    }
  }

  // ----- open sales orders (demand-side context for impact assessment) -----
  const allSkus = q.all('SELECT sku, price, policy, supplier_id FROM skus');
  for (let i = 0; i < 18; i++) {
    const soId = nextSeq('so_seq', 'SO-2026-');
    const cust = pick(CUSTOMERS);
    q.run('INSERT INTO sales_orders (id, customer_id, created_at, status) VALUES (?, ?, ?, ?)',
      soId, cust.id, addDays(today, -ri(1, 10)), 'open');
    const nLines = ri(1, 4);
    for (let l = 0; l < nLines; l++) {
      const sk = pick(allSkus);
      // order qty sized to stock so fulfilment can actually flow;
      // backorder SKUs order arbitrary qty (they exist to drive BTO purchasing)
      const m = q.get('SELECT on_hand FROM skus WHERE sku = ?', sk.sku);
      const qty = sk.policy === 'backorder' ? ri(5, 40) : Math.max(2, Math.round(m.on_hand * (0.1 + rand() * 0.3)));
      q.run('INSERT INTO so_lines (so_id, sku, qty, price, requested_date, status, po_linked) VALUES (?, ?, ?, ?, ?, ?, ?)',
        soId, sk.sku, qty, sk.price, addDays(today, ri(5, 25)), 'open', sk.policy === 'backorder' ? 0 : 1);
    }
  }

  // ----- initial PO book: ~12 POs / ~80 lines in mixed states -----
  for (const s of SUPPLIERS) {
    const nPOs = s.id === 'SUP-07' || s.id === 'SUP-10' ? 2 : 1; // slow suppliers carry more open paper
    for (let p = 0; p < nPOs; p++) {
      const poId = nextSeq('po_seq', 'PO-2026-');
      const createdAt = addDays(today, -ri(1, 8));
      q.run('INSERT INTO purchase_orders (id, supplier_id, created_at, source, status) VALUES (?, ?, ?, ?, ?)',
        poId, s.id, createdAt, 'mrp', 'open');
      const mySkus = allSkus.filter((k) => k.supplier_id === s.id && k.policy !== 'backorder');
      const nLines = ri(4, 9);
      for (let l = 0; l < nLines; l++) {
        const sk = pick(mySkus);
        const skuRow = q.get('SELECT * FROM skus WHERE sku = ?', sk.sku);
        const qty = Math.max(skuRow.moq, Math.ceil(ri(10, 80) / skuRow.moq) * skuRow.moq);
        const promise = addDays(createdAt, skuRow.lead_time_days);
        const confirmed = rand() < 0.45; // some already confirmed, rest awaiting → chase fuel
        q.run(`INSERT INTO po_lines (po_id, line_no, sku, qty_ordered, qty_confirmed, promise_date, original_promise, status, last_supplier_touch, purch_price, purch_currency, shipment_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          poId, l + 1, sk.sku, qty, confirmed ? qty : 0, promise, promise,
          confirmed ? 'confirmed' : 'ordered', confirmed ? addDays(createdAt, 1) : null,
          skuRow.cost, skuRow.purch_currency || 'NZD', `SH-${poId}-${l + 1}`);
        q.run('UPDATE skus SET on_order = on_order + ? WHERE sku = ?', qty, sk.sku);
      }
    }
  }

  // ----- Aotea pilot overlay: 9 fixed SKUs + 3 vendors + short-dated batches -----
  buildAoteaPilot();

  audit('system', 'seed', 'Database seeded: 10 suppliers + 3 pilot vendors, 2000+9 SKUs, inventory batches, cross-references, 18 open SOs, initial PO book.');
}

export { buildSeed, SUPPLIERS };
