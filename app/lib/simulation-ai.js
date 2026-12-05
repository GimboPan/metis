// AI extraction layer — supplier confirmation emails → line-level structured data.
// CLIENT-SIDE DEMO PORT: the Claude branch is removed entirely. The only extraction
// is the deterministic regex parser (demo mode) that handles every format the
// simulator produces. No API key, no network, zero egress.
//
// Ported from the v1 reference engine (lib/ai.js) — Anthropic SDK / extractWithClaude / buildContext /
// SCHEMA / client machinery deleted; fallbackExtract + REF_RE + DATE_RE kept verbatim.

// ---------- demo-mode parser (the ONLY extraction in the demo) ----------

const REF_RE = /\b([A-Z]{2,3}-\d{4,6})\b/;
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

function fallbackExtract(text) {
  const poM = text.match(/\bPO-\d{4}-\d{4}\b/);
  const lower = text.toLowerCase();
  const confirmAll = /(all (lines )?confirmed|confirmed as scheduled|all on schedule|confirm(ing)? all)/.test(lower);

  const lines = [];
  for (const raw of text.split('\n')) {
    const refM = raw.match(REF_RE);
    if (!refM || /^PO-/.test(refM[1])) continue;
    const dateM = raw.match(DATE_RE);
    const qtyM = raw.match(/(?:qty\s*|x\s*|only\s+)(\d{1,6})\b/i);
    lines.push({
      ref: refM[1],
      qty: qtyM ? Number(qtyM[1]) : null,
      promise_date: dateM ? dateM[1] : null,
      note: /push|delay|slip|revis/i.test(raw) ? 'delayed' : /only/i.test(raw) ? 'partial qty' : null
    });
  }

  let reason = null;
  const reasonM = text.match(/\(([^)]+)\)/);
  if (reasonM && /short|delay|backlog|capacity|hold|strike|material/i.test(reasonM[1])) reason = reasonM[1];

  return {
    po_number: poM ? poM[0] : null,
    confirm_all: confirmAll && lines.length === 0,
    lines,
    reason
  };
}

export async function extract(text) {
  return { data: fallbackExtract(text), engine: 'demo' };
}

export const hasKey = false;
export const MODEL = 'demo';
