// Entity resolution — map whatever reference a supplier uses to an internal SKU.
// Order: exact SKU → cross-reference table → normalized fuzzy → unresolved
// (unresolved goes to a human once, then the mapping is learned forever).

import { q, simDate } from './db.js';

const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Resolve a supplier's line reference. Returns { sku, via } or { unresolved, candidates }.
function resolveRef(supplierId, ref) {
  if (!ref) return { unresolved: true, candidates: [] };

  // 1. exact internal SKU (and it belongs to this supplier)
  const direct = q.get('SELECT sku FROM skus WHERE sku = ? AND supplier_id = ?', ref, supplierId);
  if (direct) return { sku: direct.sku, via: 'exact' };

  // 2. cross-reference table
  const x = q.get('SELECT sku FROM sku_xref WHERE supplier_id = ? AND supplier_partno = ?', supplierId, ref);
  if (x) return { sku: x.sku, via: 'xref' };

  // 3. normalized comparison against both SKU codes and known part numbers
  const n = norm(ref);
  const skuRows = q.all('SELECT sku FROM skus WHERE supplier_id = ?', supplierId);
  const hitSku = skuRows.find((r) => norm(r.sku) === n);
  if (hitSku) return { sku: hitSku.sku, via: 'fuzzy' };
  const xrefRows = q.all('SELECT supplier_partno, sku FROM sku_xref WHERE supplier_id = ?', supplierId);
  const hitX = xrefRows.find((r) => norm(r.supplier_partno) === n);
  if (hitX) return { sku: hitX.sku, via: 'fuzzy' };

  // 4. unresolved — propose best-guess candidates by trailing-digit proximity
  //    (own-partno suppliers number sequentially, so nearest seeded partno is a strong prior)
  const digits = (ref.match(/\d+/g) || []).join('');
  let candidates = [];
  if (digits) {
    const dnum = Number(digits.slice(-5));
    candidates = xrefRows
      .map((r) => ({ ...r, d: Math.abs(Number((r.supplier_partno.match(/\d+/g) || ['0']).join('').slice(-5)) - dnum) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3)
      .map((r) => r.sku);
  }
  return { unresolved: true, candidates };
}

function learnXref(supplierId, partno, sku, source) {
  q.run(`INSERT INTO sku_xref (supplier_id, supplier_partno, sku, source, learned_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(supplier_id, supplier_partno) DO UPDATE SET sku = excluded.sku, source = excluded.source, learned_at = excluded.learned_at`,
    supplierId, partno, sku, source || 'human', simDate());
}

export { resolveRef, learnXref };
