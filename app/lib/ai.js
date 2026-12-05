// Offline, deterministic supplier-message reader. Dates retain their business role.
// Unknown or ambiguous formats become issues; no LLM or network is used.
const PO = /\bPO[- ]?(?:\d{4}-\d{4}|\d{5,7})(?:-\d+)?\b/gi;
const REF = /\b(?!PO-|SH-)([A-Z]{2,6}-[A-Z0-9]{1,8})\b/g;
const ISO = /\b\d{4}-\d{2}-\d{2}\b/g;
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s+'T00:00:00Z')) && new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const number = s => Number(s.replace(/,/g,''));
function dates(raw) {
  const found=[];
  for(const m of raw.matchAll(ISO)) {
    const before=raw.slice(0,m.index);
    const context=before.slice(-90);
    const roles=[...context.matchAll(/\b(ETA|arrival|arrive|arriving|delivery|deliver|due|promise|ETD|ship|shipping|dispatch|depart|departure)\b/gi)];
    const word=roles.at(-1)?.[1].toLowerCase();
    const historical=/\b(instead of|was|originally|previously|old)\s*$/i.test(context);
    const role=historical?'previous':/^(etd|ship|shipping|dispatch|depart|departure)$/.test(word||'')?'ship':word?'arrival':'unknown';
    found.push({date:m[0],role,valid:validDate(m[0])});
  }
  return found;
}
function price(raw) {
  // Previous prices are evidence, not the proposal. Keep the text before "instead of".
  const active=raw.split(/\binstead of\b|\bpreviously\b/i)[0];
  const matches=[...active.matchAll(/\b(USD|GBP|NZD|EUR)\s*[$£€]?\s*([\d,]+(?:\.\d+)?)/gi)];
  if(!matches.length)return null;
  if(/\b(?:GBP\s*[$€]|EUR\s*[$£]|(?:USD|NZD)\s*[£€])/i.test(active))return {issue:'Currency code and symbol disagree.'};
  if(matches.length>1)return {issue:'Multiple prices in one line need review.'};
  return {currency:matches[0][1].toUpperCase(),unit_price:number(matches[0][2])};
}
export async function extract(text) {
  const body=text.replace(/\r\n/g,'\n').split(/\n(?:On .+wrote:|[- ]*Original Message[- ]*)/i)[0];
  const refs=[...new Set([...body.matchAll(PO)].map(m=>m[0].toUpperCase().replace(/^PO[- ]?/,'PO-')))];
  const issues=[];
  if(refs.length!==1)issues.push(refs.length?'Multiple PO references need review.':'No supported PO reference found.');
  if(/\b(cancel(?:led|lation)?|(?:not|never)\s+(?:all\s+)?(?:lines?\s+)?confirmed|(?:cannot|can't|unable to|do not|don't)\s+confirm|unconfirmed|no confirmation)\b/i.test(body))issues.push('Cancellation or negation requires human review.');
  if(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(body))issues.push('Ambiguous date format; use an explicit YYYY-MM-DD date.');
  const allRefs=[...new Set([...body.matchAll(REF)].map(m=>m[1]).filter(r=>!r.startsWith('PO-')&&!r.startsWith('SH-')))];
  const lines=[];let current=null;
  for(const raw of body.split('\n')) {
    if(/^\s*(subject|from|to|sent):/i.test(raw))continue;
    const rowRefs=[...raw.matchAll(REF)].map(m=>m[1]).filter(r=>!r.startsWith('PO-')&&!r.startsWith('SH-'));
    if(rowRefs.length>1){issues.push('Multiple item references on a single line need review.');continue;}
    if(rowRefs.length)current=rowRefs[0];
    const sku=current||(allRefs.length===1?allRefs[0]:null);
    const qtyMatches=[...raw.matchAll(/\b(?:qty\s*:?\s*|quantity\s*:?\s*|x\s*|only\s+)(\d[\d,]*(?:\.\d+)?)|\b(\d[\d,]*(?:\.\d+)?)\s*units?\b/gi)];
    if(qtyMatches.length>1){issues.push('Multiple quantities in one sentence need separate shipment lines.');continue;}
    const qty=qtyMatches[0]?number(qtyMatches[0][1]||qtyMatches[0][2]):null;
    const ds=dates(raw);const ps=price(raw);
    if(/\b(?:price|pricing)\b/i.test(raw)&&/[0-9$£€]/.test(raw)&&!ps)issues.push('An explicit price could not be read; review before confirming.');
    if(ds.some(d=>!d.valid))issues.push('Invalid calendar date.');
    if(ds.some(d=>d.role==='unknown'))issues.push('A date has no explicit ship/arrival role.');
    if(ps?.issue)issues.push(ps.issue);
    if(!sku){if(qty!=null||ps||ds.length)issues.push('Fields could not be assigned to an item.');continue;}
    if(!rowRefs.length&&qty==null&&!ds.length&&!ps)continue;
    let line=lines.at(-1);
    if(rowRefs.length || qty!=null || !line || line.ref!==sku){line={ref:sku,qty,ship_date:null,arrival_date:null,unit_price:null,currency:null,evidence:[]};lines.push(line);}
    const leg=raw.match(/\b(?:leg|batch)\s*#?\s*(\d+)\b|第\s*(\d+)\s*批/i);
    if(leg)line.schedule_leg=Number(leg[1]||leg[2]);
    if(qty!=null)line.qty=qty;
    for(const d of ds){if(!d.valid||!['ship','arrival'].includes(d.role))continue;const k=d.role+'_date';if(line[k]&&line[k]!==d.date)issues.push('Conflicting dates for one shipment.');line[k]=d.date;}
    if(ps&&!ps.issue){if(line.unit_price!=null&&line.unit_price!==ps.unit_price)issues.push('Conflicting prices for one item.');Object.assign(line,ps);}
    line.evidence.push(raw.trim());
  }
  if(/\b(?:price|pricing)\b/i.test(body)&&!lines.some(l=>l.unit_price!=null))issues.push('Price wording is present without an interpretable price.');
  const confirmAll=/all (?:lines )?confirmed|confirmed as scheduled|all on schedule|confirm(?:ing)? all/i.test(body)&&!lines.length;
  const data={schema_version:2,po_number:refs.length===1?refs[0]:null,confirm_all:confirmAll,message_type:lines.some(l=>l.unit_price!=null)&&/price|价/i.test(body)?'confirmation_with_price':/split|partial|remaining|balance/i.test(body)?'split_confirmation':/delay|slip|revised ETA/i.test(body)?'date_change':'confirmation',lines,issues:[...new Set(issues)],source_text:body};
  if(!lines.length&&!confirmAll)data.issues.push('No complete item lines were extracted.');
  return {data,engine:'offline-rules-v2'};
}
export const hasKey=false;
export const MODEL='offline-rules-v2';
