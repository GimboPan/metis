// Offline, deterministic supplier-message reader. Dates retain their business role.
// Unknown or ambiguous formats become issues; no LLM or network is used.
// "PO-26045", "PO  26045", "PO#26045", "PO:26045", "Po_26045", "P.O. No. 26045", "PO Number 26045",
// "Purchase Order 26045" are one PO (Codex acceptance 2026-12, round 2).
const PO_MARK = String.raw`(?:\bP\.?[ \t]?O(?![a-z])\.?|\bpurchase[ \t]+order\b)`;
const PO = new RegExp(PO_MARK+String.raw`(?:[ \t]*(?:no\.?|number|nr\.?)(?![a-z]))?[ \t]*[-#:_]?[ \t]*(\d{4}-\d{4}|\d{5,7})(-\d+)?\b`,'gi');
// Every PO marker in the text. A marker that PO could not read is an order the mail names
// that we would otherwise silently drop — the whole message then goes to a human.
const PO_MARKS = new RegExp(PO_MARK,'gi');
const poId = m => 'PO-'+m[1]+(m[2]||'');
// Item codes. RDD/ETA/ETD/INV… are labels, not items; "RDD-19/10" is a date.
const REF = /\b(?!(?:PO|SH|RDD|ETA|ETD|ETR|INV|CI|PL|DN|ASN)-)([A-Z]{2,6}-[A-Z0-9]{1,8})\b(?![/.]\d)/g;
// The BUYER's requested delivery date quoted back. Never a supplier promise; with no year it stays raw.
const REQUESTED = /\b(?:(?:buyer'?s?\s+)?requested\s+(?:delivery\s+|arrival\s+)?(?:date|ETA)(?:\s*\(\s*RDD\s*\))?(?:\s+(?:was|is))?|RDD|requested\s+by|required\s+by)\s*[-:#=]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[/.]\d{1,2}(?:[/.]\d{2,4})?)(?![/.]?\d)/gi;
// Rows that belong to a commercial invoice / packing slip: evidence, never a schedule.
const DOC_ROW = /^\s*(?:[-*\u2022]\s*)?(?:commercial\s+invoice|invoice|packing\s+(?:slip|list)|pro-?\s*forma)\b|\b(?:invoice\s+date|payment\s+due|due\s+date|amount\s+due|payment\s+terms)\b/i;
const DOC_KIND = t => /packing\s+(?:slip|list)/i.test(t)?'packing_slip':'commercial_invoice';
// "ready for dispatch", "ready to ship", "ready to be shipped / dispatched / collected": READY, not moved.
const READY_PHRASE = /ready\s+(?:for|to)\s+(?:be\s+)?(?:(?:load(?:ed)?|pack(?:ed)?|label(?:l?ed)?|palleti[sz]ed?|picked)\s+(?:and|&)\s+)?(?:dispatch(?:ed)?|despatch(?:ed)?|ship(?:ped|ping)?|sent|collected|picked\s+up)\b/gi;
// Phrases whose words would vote for the wrong type: a packing slip is not a schedule slip,
// "delay in replying" is about the reply, "ready for dispatch" is ready (not dispatched).
const NEUTRAL = [[/packing\s+(?:slip|list)s?/gi,' packdoc '],
 [/(?:(?:apolog\w*|sorry)\s+(?:for\s+)?(?:the\s+|my\s+|our\s+)?)?(?:delay(?:ed)?|late(?:ness)?)\s+(?:in\s+)?(?:repl\w*|respon\w*|getting\s+back|answer\w*)/gi,' apology '],
 [/(?:sorry|apolog\w*)\s+for\s+the\s+(?:late|slow|delayed)\s+(?:reply|response)/gi,' apology '],
 [READY_PHRASE,' ready for collection ']];
// "Delivery# 83140", "Delivery No. 83140", "Delivery-83140", "Delivery DN-83140", "deliveries 83141 and DN-83142"
const DELIVERY = /\bdeliver(?:y|ies)\s*(?:no\.?|number|ref\.?|#)?\s*[-:#]?\s*(?:DN[-\s]?)?(\d{4,8})\b(?![-/.]\d)((?:\s*(?:,|and|&|\+|\/)\s*(?:deliver(?:y|ies)\s*(?:no\.?|#)?\s*[-:#]?\s*)?(?:DN[-\s]?)?\d{4,8}\b(?![-/.]\d))*)/gi;
// A delivery marker followed by something numeric. If DELIVERY did not read it, a batch number
// exists that we could not tie to anything: it is reported, never dropped.
// (an upper-case prefix like "DNX/" only; "delivery in 2 weeks" or a date is not one)
const DELIVERY_MARKS = /\b[Dd]eliver(?:y|ies)\s*(?:[Nn][Oo]\.?|[Nn]umber|[Rr]ef\.?|#)?\s*[-:#]?\s*(?:[A-Z]{1,4}[-/.\s]?)?\d{4,}(?![\d/.\-]?\d)(?!-\d)/g;
// "under either PO A or PO B", "please verify which order": a batch offered to two POs is
// unassigned, not shared.
const EITHER = /\beither\b(?=[^.\n]{0,40}?\b(?:P\.?O|order|purchase)(?![a-z]))|\bverify\s+which\b|\bnot\s+sure\s+which\b|\bwhich\s+(?:PO|order)\b|\b(?:P\.?O\.?|order)\s*[-#:_]?\s*\d+\s+or\s+(?:P\.?O\.?|order|\d)/i;
const ISO = /\b\d{4}-\d{2}-\d{2}\b/g;
const CONFIRM_ALL = /all (?:lines )?confirmed|confirmed as scheduled|all on schedule|confirm(?:ing)? all/i;
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s+'T00:00:00Z')) && new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const number = s => Number(s.replace(/,/g,''));
function dates(raw) {
  const found=[];
  for(const m of raw.matchAll(ISO)) {
    const before=raw.slice(0,m.index);
    const context=before.slice(-90);
    if(/\b(?:invoice(?:\s+date)?|payment\s+due|due\s+date|amount\s+due|payable|paid)\W*(?:on|by)?\s*$/i.test(context)){found.push({date:m[0],role:'document',valid:validDate(m[0])});continue;}
    // "ready for dispatch / to ship" is a READY date — the goods have not moved
    const ctx=context.replace(READY_PHRASE,'ready');
    const roles=[...ctx.matchAll(/\b(ETA|arrival|arrive|arriving|delivery(?!\s*(?:no\.?|number|ref\.?|#)?\s*[-:#]?\s*(?:DN[-\s]?)?\d)|deliver|due|promise|ETD|ship|shipping|shipped|dispatch|dispatched|despatched|depart|departure|departed|sailed|sailing|ready|collection|collect|pick\s*up)\b/gi)];
    const word=roles.at(-1)?.[1].toLowerCase().replace(/\s+/g,' ');
    const historical=/\b(instead of|was|originally|previously|old)\s*$/i.test(context)||/\b(?:previous|prior|old|original|earlier|former)\s+(?:ETA|ETD|date|delivery(?:\s+date)?|arrival(?:\s+date)?|ship(?:ping)?\s+date)\W*$/i.test(context);
    const role=historical?'previous':/^(etd|ship|shipping|shipped|dispatch|dispatched|despatched|depart|departure|departed|sailed|sailing)$/.test(word||'')?'ship':/^(ready|collection|collect|pick ?up)$/.test(word||'')?'ready':word?'arrival':'unknown';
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
// Which supplier delivery (batch) numbers belong to which PO, read by position in each row:
// "Delivery 1 for PO A", "PO A (Delivery 1, 2)", "Delivery 1 / PO A + B" (one delivery, both POs).
// Anything else, or a delivery with no PO while the mail names several, is ambiguous.
function deliveriesByPo(rows,refs){
  const byPo=Object.fromEntries(refs.map(r=>[r,[]]));let ambiguous=false;const unassigned=[],unread=[],foreign=[];
  for(const raw of rows){
    const read=[...raw.matchAll(DELIVERY)].length,marks=[...raw.matchAll(DELIVERY_MARKS)].length;
    if(marks>read){ambiguous=true;unread.push(raw.trim().slice(0,120));}
    // "Delivery 83142 for PO#QZ-91" (an order we cannot read) or "… not for PO 26045": the batch
    // belongs to no order we know — never to the readable one in the same row.
    if(read&&(unreadPoMarks(raw).length||/\bnot\s+(?:for|to|under|against)\b/i.test(raw))){ambiguous=true;foreign.push(raw.trim().slice(0,120));continue;}
    const toks=[];
    for(const m of raw.matchAll(PO)){const id=poId(m).toUpperCase();if(toks.at(-1)?.[1]!=='P'||toks.at(-1)[2]!==id)toks.push([m.index,'P',id]);}
    for(const m of raw.matchAll(DELIVERY)){toks.push([m.index,'D',m[1]]);for(const n of (m[2]||'').matchAll(/\d{4,8}/g))toks.push([m.index+1,'D',n[0]]);}
    if(!toks.some(t=>t[1]==='D'))continue;
    if(refs.length>1&&EITHER.test(raw)){ambiguous=true;for(const t of toks)if(t[1]==='D'&&!unassigned.includes(t[2]))unassigned.push(t[2]);continue;}
    toks.sort((a,b)=>a[0]-b[0]);
    const runs=[];for(const [,k,v] of toks){if(runs.at(-1)?.[0]===k){if(!runs.at(-1)[1].includes(v))runs.at(-1)[1].push(v);}else runs.push([k,[v]]);}
    let pairs=null;
    if(runs.every(r=>r[0]==='D'))pairs=refs.length===1?runs[0][1].map(d=>[d,refs]):null;
    else if(runs.length%2===0){pairs=[];for(let i=0;i<runs.length;i+=2){const [k1,a]=runs[i],[k2,b]=runs[i+1];if(k1===k2){pairs=null;break;}const [ds,ps]=k1==='D'?[a,b]:[b,a];if(ps.length!==1&&ds.length!==1){pairs=null;break;}pairs.push(...ds.map(d=>[d,ps]));}}
    if(!pairs){ambiguous=true;continue;}
    for(const [d,ps] of pairs)for(const p of ps){if(!byPo[p])byPo[p]=[];if(!byPo[p].includes(d))byPo[p].push(d);}
  }
  return {byPo,ambiguous,unassigned,unread,foreign};
}
// PO markers ("P.O.", "PO", "purchase order") that no PO reference was read from. A marker that
// just introduces the next one ("Purchase Order PO-26045") is not counted.
function unreadPoMarks(text){
  const spans=[...text.matchAll(PO)].map(m=>[m.index,m.index+m[0].length]);
  const out=[];
  for(const m of text.matchAll(PO_MARKS)){
    if(spans.some(([a,b])=>m.index>=a&&m.index<b))continue;
    const next=text.slice(m.index+m[0].length,m.index+m[0].length+6);
    if(new RegExp('^[\\s:#-]*'+PO_MARK,'i').test(next))continue;
    // "thank you for your purchase order." names no order: only a marker followed by a
    // number or code ("PO#QZ-91", "P.O. AB/91") is an order we failed to read.
    const tail=text.slice(m.index+m[0].length,m.index+m[0].length+16);
    if(!/^\s*(?:no\.?|number|nr\.?|ref\.?)?\s*[-#:_]?\s*[A-Z0-9][A-Z0-9\/._-]{0,10}?\d/i.test(tail))continue;
    out.push(text.slice(m.index,m.index+24).replace(/\s+/g,' ').trim());
  }
  return out;
}
// The newest message of a pasted thread, and how much quoted history follows it. Quoted
// history is old evidence: it is never read, and the caller reports that it was not.
// Thread markers: "On … wrote:", "-----Original Message-----", or an Outlook "From:/Sent:" block
// after the newest message has started (a paste may itself begin with Subject:/From: headers).
export function splitThread(text){
  const t=text.replace(/\r\n/g,'\n');const rows=t.split('\n');
  let started=false,cut=-1;
  for(let i=0;i<rows.length;i++){
    const r=rows[i].trim();
    if(!started){if(r&&!/^(subject|from|to|cc|sent|date):/i.test(r))started=true;else continue;}
    if(/^On .+wrote:$/i.test(r)||/^-+\s*Original Message\s*-+$/i.test(r)){cut=i;break;}
    if(/^From:\s*\S/i.test(r)&&rows.slice(i+1,i+5).some(l=>/^(Sent|Date):\s*\S/i.test(l.trim()))){cut=i;break;}
  }
  const latest=cut<0?t:rows.slice(0,cut).join('\n');
  return {latest,historyChars:cut<0?0:t.length-latest.length};
}
// ---- Auto-write: a closed format, not free text (acceptance rounds 3–4) ----
// Reading free text is never complete: every phrase rule invites the next phrasing. So an order
// line changes without a human only when EVERY line of the newest message is one of these shapes
// and nothing in it vetoes (below). Any other line, however harmless it looks, makes the change a
// one-click approval instead.
//   fact line : [PO-26045[:]] HX-IR41 qty 400 [confirmed] [unit price USD 26.40] [ETD 2026-06-14] ETA [Place] 2026-06-21
//               (also "| qty 400 |" table cells and "confirmed for delivery [on] 2026-06-21")
//   PO line   : "PO-26045", "PO-26045:", "Confirming PO-26045:", "PO-26045 all lines confirmed as scheduled."
//   courtesy  : a greeting or sign-off from a fixed list; after the sign-off, a signature of
//               capitalised words with no digits ("Fixture Supplier").
//   header    : "Subject: …" (vetted with the body), "From:/To:/Cc:" with an address, "Sent:/Date:" with a date.
// Keywords are matched case-insensitively; a place name after ETA must be one or two Capitalised
// words that are not date words — "ETA after 2026-06-21" is not "ETA Ember Quay 2026-06-21".
const ci = w => w.replace(/[a-z]/gi,c=>`[${c.toUpperCase()}${c.toLowerCase()}]`);
const ISO_D = String.raw`\d{4}-\d{2}-\d{2}`;
const ID = String.raw`${ci('po')}-\d{4,7}(?:-\d+)?`;
const NOT_PLACE = String.raw`(?!(?:After|Before|Not|No|From|By|On|Around|About|Approx\w*|Until|Earliest|Latest|Between|Circa|Estimated|Expected|Was|Previous|Prior|Old|Revised|Tb[acd]|Pending)\b)`;
const PLACE = String.raw`(?:\s+${NOT_PLACE}[A-Z][a-z]+(?:\s+${NOT_PLACE}[A-Z][a-z]+)?)?`;
const CANON_FACT = new RegExp(String.raw`^(?:${ID}\s*:?\s+)?[A-Z]{2,6}-[A-Z0-9]{1,8}\s*\|?\s*${ci('qty')}\s*\|?\s*\d{1,7}(?:\s+${ci('confirmed')})?`+
  String.raw`(?:\s*[|,.]?\s*(?:${ci('unit')}\s+${ci('price')}\s+)?(?:USD|GBP|NZD|EUR)\s*[$£€]?\s*\d+(?:\.\d{1,4})?)?`+
  String.raw`(?:\s*[|,.]?\s*ETD\s*:?\s*${ISO_D})?`+
  String.raw`\s*[|,.]?\s*(?:ETA${PLACE}\s*:?|${ci('for')}\s+${ci('delivery')}(?:\s+${ci('on')})?)\s+${ISO_D}\s*\.?$`);
const CANON_PO = new RegExp(String.raw`^(?:(?:we\s+)?confirm(?:ing)?\s+)?${ID}\s*:?(?:\s+(?:is\s+)?(?:confirmed|all\s+lines\s+confirmed(?:\s+as\s+scheduled)?|confirmed\s+as\s+scheduled))?\s*\.?$`,'i');
const GREETING = /^(?:hi|hello|dear\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|dear\s+(?:sir|madam|team|all)|good\s+(?:morning|afternoon|day)|hi\s+[A-Z][a-z]+)\s*[,.!]?$/i;
const SIGNOFF = /^(?:best(?:\s+regards)?|kind\s+regards|regards|warm\s+regards|many\s+thanks|thanks|thank\s+you|cheers|sincerely|yours\s+sincerely|yours\s+faithfully)\s*[,.!]?$/i;
const THANKS = /^(?:thank\s+you|thanks)\s+for\s+your\s+(?:purchase\s+order|order|business)\s*[.!]?$/i;
const HEADER_OK = /^(?:(?:from|to|cc):\s*.*@\S+|(?:sent|date):\s*(?:(?:mon|tue|wed|thu|fri|sat|sun)\w*,?\s+)?\d[\w\s,:+-]*)$/i;
function autoWhitelist(latest){
  const blocked=[];let facts=0,signed=false;
  for(const raw of latest.split('\n')){
    const r=raw.trim();if(!r)continue;
    if(/^subject:/i.test(r))continue;               // read by veto() with the body
    if(HEADER_OK.test(r))continue;
    if(CANON_FACT.test(r)){facts++;continue;}
    if(CANON_PO.test(r)||GREETING.test(r)||THANKS.test(r)||!r.replace(COURTESY,'').replace(/[\s,.!;:-]/g,''))continue;
    if(SIGNOFF.test(r)){signed=true;continue;}
    if(signed&&/^(?:[A-Z][\w&'.-]*)(?:\s+[A-Z][\w&'.-]*){0,4}$/.test(r)&&!/\d/.test(r))continue;
    blocked.push(r.slice(0,160));
  }
  return {ok:!blocked.length,blocked,facts};
}
// ---- Wording that changes what a value means (acceptance round 4) ----
// Nothing is written without a human any more; the question is only whether Metis may PROPOSE a
// value. A sentence that carries a fact (a date, quantity, order, item, price, or words pointing at
// them) and also asks, negates, withdraws, conditions, bounds, or calls a value provisional or old
// gets a follow-up with no value. Courtesy lines are removed first ("if you have any questions…").
const COURTESY = /\b(?:if\s+you\s+(?:have|need|require)\s+(?:any\s+)?(?:further\s+)?(?:questions?|queries|assistance|help|information|anything)[^.!?\n]*|please\s+(?:do\s+not|don't)\s+hesitate[^.!?\n]*|let\s+(?:me|us)\s+know\s+if\s+you\s+(?:have|need)[^.!?\n]*|(?:thank\s+you|thanks)\s+for\s+your\s+(?:order|purchase\s+order|business|patience)[^.!?\n]*|we\s+look\s+forward[^.!?\n]*)/gi;
const FACT_WORD = /\d|\b(?:P\.?O|order|item|line|qty|quantity|units?|pcs|price|cost|date|dates|eta|etd|delivery|deliver\w*|arriv\w*|ship\w*|dispatch\w*|despatch\w*|ready|collect\w*|confirm\w*|schedule\w*|figures?|values?|above|below|these|this|it)\b/i;
const VETO = [
 [/\?/,'问句'],
 [/^\s*(?:are|is|has|have|can|could|will|would|do|does|did|shall|should|may)\s/i,'问句'],
 [/\b(?:whether|let\s+us\s+know\s+if|please\s+advise\s+if|enquir\w*|inquir\w*|query|queries)\b/i,'问句'],
 [/\b(?:not|never|no\s+longer|unknown|unable|cannot|can't|won't|isn't|aren't|wasn't|weren't|don't|doesn't|didn't)\b/i,'否定'],
 [/\b(?:withdr\w*|cancel\w*|disregard\w*|ignore|void\w*|supersed\w*|retract\w*|scrap\w*|correction|corrected|erratum)\b/i,'撤回或更正'],
 [/\b(?:provisional\w*|tentative\w*|indicative|illustrat\w*|for\s+example|e\.g\.|example|sample|hypothetical\w*|placeholder|dummy)\b|\b(?:approx\w*|around|about|circa|roughly)\s*\d|~\s*\d/i,'暂定或示例值'],
 [/\b(?:if|unless|provided\s+(?:that|we|you)|subject\s+to|upon|conditional\w*|depending|depends|only\s+(?:after|once|when)|once\s+(?:we|you|the|payment|deposit))\b/i,'条件'],
 [/\b(?:after|before|earliest|latest|no\s+earlier\s+than|no\s+later\s+than|until|till|between|from|by|within)\s+(?:the\s+)?(?:\d|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:this|next|end\s+of)\b|week|month|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|\b(?:at\s+the\s+)?(?:earliest|latest)\b/i,'日期范围而非确切日期'],
 [/\b(?:tb[acd]|to\s+be\s+(?:advised|confirmed|determined)|pending|unconfirmed|awaiting)\b/i,'待定值'],
 [/\b(?:previous\w*|prior|old|original\w*|earlier|former\w*)\b/i,'旧值'],
];
const ALWAYS_VETO = /\b(?:withdr\w*|cancel\w*|disregard\w*|supersed\w*|retract\w*|correction|corrected|erratum|illustrat\w*|hypothetical\w*|placeholder|dummy|provisional\w*|tentative\w*|indicative)\b/i;
// Attachments are documents (invoice, packing list); only a note that corrects the mail matters here.
const ATT_VETO = /\b(?:withdr\w*|cancel\w*|disregard\w*|supersed\w*|correction|corrected|amend\w*|revis\w*)\b/i;
function sentences(text){return text.split('\n').filter(r=>!/^\s*(?:from|to|cc|sent|date):/i.test(r)||/^\s*date:\s*[a-z]/i.test(r)&&!/^\s*date:\s*(?:mon|tue|wed|thu|fri|sat|sun)/i.test(r)).flatMap(r=>r.replace(/^\s*subject:\s*/i,'').split(/(?<=[.!?;])\s+/)).map(t=>t.trim()).filter(Boolean);}
export function veto(mailPart,attParts=[]){
  for(const raw of sentences(mailPart)){
    const t=raw.replace(COURTESY,' ');
    // A withdrawal, correction or "illustration only" changes the facts around it, even in a
    // sentence that names none of them ("Correction follows.", "Illustration only.").
    if(ALWAYS_VETO.test(t))return {reason:/illustrat|example|sample|hypothetical|placeholder|dummy|provisional|tentative|indicative/i.test(t)?'暂定或示例值':'撤回或更正',sentence:raw.slice(0,200)};
    if(!FACT_WORD.test(t))continue;
    // "Arrival dates are not provided." says a value is ABSENT (the missing-ETA path handles it);
    // it negates no value, so it does not veto — unless the sentence itself carries a date.
    if(!/\d/.test(t)&&/\b(?:dates?|ETA|ETD|eta|etd)\b[^.]*\b(?:is|are)\s+not\s+(?:yet\s+)?(?:provided|available|known|given|stated)\b/i.test(t)&&!/\?/.test(t))continue;
    for(const [re,reason] of VETO)if(re.test(t))return {reason,sentence:raw.slice(0,200)};
  }
  for(const a of attParts){const hit=sentences(a).find(t=>ATT_VETO.test(t));if(hit)return {reason:'附件中的撤回或更正',sentence:hit.slice(0,200)};}
  return null;
}
// "PO-26045/A", "PO-26045-B": a suffix the reader cannot carry. "PO-26045 and 26047": a list.
function poShapes(text){
  const out=[];
  for(const m of text.matchAll(PO)){
    const after=text.slice(m.index+m[0].length,m.index+m[0].length+24);
    if(/^(?:\/[A-Za-z0-9]|-[A-Za-z]|[A-Za-z])/.test(after))out.push(`PO reference "${text.slice(m.index,m.index+m[0].length+3).trim()}…" has a suffix that cannot be read — a human must check which order; nothing was written.`);
    else if(/^\s*(?:,|&|\+|\/|\band\b|\bor\b)\s*(?:no\.?\s*|#\s*)?\d{4,7}\b/i.test(after))out.push(`"${text.slice(m.index,m.index+m[0].length+14).replace(/\s+/g,' ').trim()}…" names more than one order — a human must split it per PO; nothing was written.`);
  }
  return out;
}
export async function extract(text) {
  // Lines quoted with ">" are earlier messages: never read as current evidence.
  const split=splitThread(text).latest;
  const quoted=split.split('\n').filter(r=>/^\s*>/.test(r));
  const full=split.split('\n').filter(r=>!/^\s*>/.test(r)).join('\n');
  // a "---ATTACHMENT: name---" section is a document: kept as evidence, never read as schedule lines
  const [mailPart,...attParts]=full.split(/\n-{3}\s*ATTACHMENT:\s*/i);
  const documents=attParts.map(a=>{const [name,...rest]=a.split('\n');return {kind:DOC_KIND(name+' '+rest.join(' ')),name:name.replace(/-{3}\s*$/,'').trim(),text:rest.join('\n').trim()};});
  const requested=[];
  const body=mailPart.replace(REQUESTED,(m,d)=>{const year=/^\d{4}-|[/.]\d{2,4}$/.test(d)&&d.split(/[/.-]/).length===3;requested.push({raw:m.trim(),date:d,iso:/^\d{4}-\d{2}-\d{2}$/.test(d)&&validDate(d)?d:null,note:"Buyer's requested delivery date quoted back — not a supplier promise"+(year?'':'; year not stated, no calendar date assumed')});return ' '.repeat(m.length);});
  const refs=[...new Set([...body.matchAll(PO)].map(m=>poId(m).toUpperCase()))];
  const issues=[];
  const delivery=deliveriesByPo(body.split('\n'),refs);
  if(refs.length>1)issues.push(`${refs.length} POs in one message (${refs.map(r=>r+(delivery.byPo[r]?.length?': delivery '+delivery.byPo[r].join(', '):': no delivery number')).join('; ')}) — split it per PO; nothing was written.`);
  else if(!refs.length)issues.push('No supported PO reference found.');
  issues.push(...poShapes(body));
  const unreadPo=unreadPoMarks(body);
  if(unreadPo.length)issues.push(`A PO reference could not be read ("${unreadPo[0]}…"); the message may be about ${refs.length?'more orders than '+refs.join(', '):'an order we cannot identify'} — a human must check; nothing was written.`);
  if(delivery.unassigned.length)issues.push(`Delivery ${delivery.unassigned.join(', ')} is offered to more than one PO (${refs.join(' or ')}) — unassigned until a human decides.`);
  if(delivery.foreign.length)issues.push(`"${delivery.foreign[0]}" ties a delivery to an order Metis cannot read or rules one out — the delivery stays unassigned until a human decides; nothing was written.`);
  if(delivery.unread.length)issues.push(`A delivery number could not be read in "${delivery.unread[0]}" — a human must assign it.`);
  if(delivery.ambiguous&&refs.length>1&&!delivery.unassigned.length&&!delivery.unread.length&&!delivery.foreign.length)issues.push('Delivery numbers cannot be tied to one PO each; a human must assign them.');
  if(/\b(cancel(?:led|lation)?|(?:not|never)\s+(?:all\s+)?(?:lines?\s+)?confirmed|(?:cannot|can't|unable to|do not|don't)\s+confirm|unconfirmed|no confirmation)\b/i.test(body))issues.push('Cancellation or negation requires human review.');
  if(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(body))issues.push('Ambiguous date format; use an explicit YYYY-MM-DD date.');
  const docRows=body.split('\n').filter(r=>DOC_ROW.test(r)&&!/^\s*(subject|from|to|sent):/i.test(r));
  for(const r of docRows)documents.push({kind:DOC_KIND(r),name:null,text:r.trim()});
  const scheduleText=body.split('\n').filter(r=>!DOC_ROW.test(r)).join('\n');
  const allRefs=[...new Set([...scheduleText.matchAll(REF)].filter(m=>!/(?:\bP\.?[ \t]?O\.?|\bpurchase[ \t]+order)[ \t]*(?:no\.?|number|nr\.?|ref\.?)?[ \t]*[-#:_]?[ \t]*$/i.test(scheduleText.slice(0,m.index))).map(m=>m[1]))];
  const lines=[];let current=null;
  for(const raw of body.split('\n')) {
    if(/^\s*(subject|from|to|sent):/i.test(raw))continue;
    if(DOC_ROW.test(raw))continue;              // invoice / packing slip rows: evidence only
    // "PO#QZ-91" is an order code we cannot read, not an item
    const rowRefs=[...raw.matchAll(REF)].filter(m=>!/(?:\bP\.?[ \t]?O\.?|\bpurchase[ \t]+order)[ \t]*(?:no\.?|number|nr\.?|ref\.?)?[ \t]*[-#:_]?[ \t]*$/i.test(raw.slice(0,m.index))).map(m=>m[1]).filter(r=>!r.startsWith('PO-')&&!r.startsWith('SH-'));
    if(rowRefs.length>1){issues.push('Multiple item references on a single line need review.');continue;}
    if(rowRefs.length)current=rowRefs[0];
    const sku=current||(allRefs.length===1?allRefs[0]:null);
    const qtyMatches=[...raw.matchAll(/\b(?:qty\s*[:|]?\s*|quantity\s*[:|]?\s*|x\s*|only\s+)(\d[\d,]*(?:\.\d+)?)|\b(\d[\d,]*(?:\.\d+)?)\s*units?\b/gi)];
    if(qtyMatches.length>1){issues.push('Multiple quantities in one sentence need separate shipment lines.');continue;}
    const qty=qtyMatches[0]?number(qtyMatches[0][1]||qtyMatches[0][2]):null;
    const ds=dates(raw);const ps=price(raw);
    if(/\b(?:price|pricing)\b/i.test(raw)&&/[0-9$£€]/.test(raw)&&!ps)issues.push('An explicit price could not be read; review before confirming.');
    if(ds.some(d=>!d.valid))issues.push('Invalid calendar date.');
    if(ds.some(d=>d.role==='unknown'))issues.push('A date has no explicit ship/arrival role.');
    if(ds.some(d=>d.role==='document'))issues.push('A document date (invoice / payment due) was ignored for the schedule.');
    if(ps?.issue)issues.push(ps.issue);
    if(!sku){if(qty!=null||ps||ds.length)issues.push('Fields could not be assigned to an item.');continue;}
    if(!rowRefs.length&&qty==null&&!ds.length&&!ps)continue;
    let line=lines.at(-1);
    if(rowRefs.length || qty!=null || !line || line.ref!==sku){line={ref:sku,qty,ship_date:null,arrival_date:null,ready_date:null,unit_price:null,currency:null,evidence:[]};lines.push(line);}
    const leg=raw.match(/\b(?:leg|batch)\s*#?\s*(\d+)\b|第\s*(\d+)\s*批/i);
    if(leg)line.schedule_leg=Number(leg[1]||leg[2]);
    if(qty!=null)line.qty=qty;
    for(const d of ds){if(!d.valid||!['ship','arrival','ready'].includes(d.role))continue;const k=d.role+'_date';if(line[k]&&line[k]!==d.date)issues.push('Conflicting dates for one shipment.');line[k]=d.date;}
    if(ps&&!ps.issue){if(line.unit_price!=null&&line.unit_price!==ps.unit_price)issues.push('Conflicting prices for one item.');Object.assign(line,ps);}
    line.evidence.push(raw.trim());
  }
  if(/\b(?:price|pricing)\b/i.test(scheduleText)&&!lines.some(l=>l.unit_price!=null))issues.push('Price wording is present without an interpretable price.');
  const confirmAll=CONFIRM_ALL.test(body)&&!lines.length;
  let typed=scheduleText;for(const [re,to] of NEUTRAL)typed=typed.replace(re,to);
  const readyOnly=lines.length&&lines.every(l=>l.ready_date&&!l.ship_date&&!l.arrival_date);
  const message_type=!lines.length&&!confirmAll&&documents.length?'documents':lines.some(l=>l.unit_price!=null)&&/price|价/i.test(typed)?'confirmation_with_price':/split|partial|remaining|balance/i.test(typed)?'split_confirmation':/\bdelay(?:ed|s)?\b|\bslip(?:s|ped|page)?\b|revised ETA|\breschedul/i.test(typed)?'date_change':readyOnly||/ready for collection|ready for pick ?up|packed and ready/i.test(typed)&&!lines.some(l=>l.ship_date)?'ready_notice':'confirmation';
  const data={schema_version:2,po_number:refs.length===1?refs[0]:null,po_refs:refs,deliveries:delivery.byPo,unassigned_deliveries:delivery.unassigned,confirm_all:confirmAll,message_type,lines,documents,requested_dates:requested,lead_time_only:!lines.some(l=>l.ship_date||l.arrival_date||l.ready_date)&&/\blead[\s-]*times?\b|\b\d+\s*weeks?\b|\b(?:two|three|four|five|six|eight)\s+weeks?\b/i.test(scheduleText),issues:[...new Set(issues)],source_text:body};
  data.vetoed=veto(mailPart,attParts);
  data.whitelist=autoWhitelist(mailPart);
  if(confirmAll)data.confirm_evidence=body.split('\n').find(r=>CONFIRM_ALL.test(r))?.trim()||null;
  data.quoted_history_chars=quoted.join('\n').length;
  if(!lines.length&&!confirmAll)data.issues.push(documents.length?`Documents only (${[...new Set(documents.map(d=>d.kind.replace('_',' ')))].join(', ')}): documents never change a delivery date; nothing was written.`:'No complete item lines were extracted.');
  return {data,engine:'offline-rules-v2'};
}
export const hasKey=false;
export const MODEL='offline-rules-v2';
