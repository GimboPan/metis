"""Attachments as TYPED documents, not as more body text.

Gap #2 from the 2026-12-04 mail-format test. Feeding every attachment's text
into the regex extractor is what poisoned it on realistic mail:
  - COC expiry dates and invoice due dates were read as "conflicting dates"
  - 7-digit item codes and a vendor code were read as extra PO refs
  - the T&C on our own PO PDF ("... will be cancelled ...") turned every
    outgoing PO into a cancellation
  - an attached invoice turned a "ready for shipping" notice into an invoice

So each attachment is first CLASSIFIED (filename, then the document's own
header), and only a supplier order acknowledgement may still speak to the
extractor the old way. Packing lists, invoices and COCs are PARSED into
labelled fields (an expiry is an expiry, a due date is a due date) and
recorded as observed facts in the draft's provenance — never written to state,
never read as a promised date. They feed the receipt/invoice ring later
(gap #6). Our own purchase order is classified so it can be ignored.

Every parsed field is best-effort and labelled; a date that could be read two
ways is kept raw with iso=None rather than guessed.
"""
import re

ORDER_ACK = "order_ack"
PACKING_LIST = "packing_list"
INVOICE = "invoice"
COC = "coc"
PURCHASE_ORDER = "purchase_order"
SCHEDULE = "transport_schedule"     # a forwarder's / carrier's delay or arrival notice (Fix 3)
OTHER = "other"

# shipping documents: their PO refs are cross-checked against the mail
SHIPPING_DOCS = (PACKING_LIST, INVOICE, COC)

# order matters: "confirmation_PO041873.txt" is an acknowledgement, not our PO
_FILENAME_KINDS = [
    (ORDER_ACK, r"confirm|acknowledg|(?:^|[^a-z])oa[\s_\-#]*\d"),
    (PACKING_LIST, r"(?:^|[^a-z])(?:pl|pkl)[\s_\-#]*\d|packing"),
    (INVOICE, r"(?:^|[^a-z])inv[\s_\-#]*\d|invoice"),
    (COC, r"(?:^|[^a-z])(?:coc|cofc|coa)(?:[^a-z]|$)|certificate|conformance|conformity"),
    (PURCHASE_ORDER, r"(?:^|[^a-z])po[\s_\-#]*\d|purchase[\s_\-]*order"),
    (SCHEDULE, r"delay|schedule|arrival[\s_\-]*notice|revised[\s_\-]*eta|sailing"),
]
_HEADER_KINDS = [
    (ORDER_ACK, r"order\s+(?:confirmation|acknowledge?ment)|sales\s+order\s+confirmation"),
    (PACKING_LIST, r"packing\s+(?:list|slip)"),
    (INVOICE, r"(?:commercial\s+|tax\s+|pro-?forma\s+)?invoice"),
    (COC, r"certificate\s+of\s+(?:conformance|conformity|compliance|analysis)"),
    (PURCHASE_ORDER, r"purchase\s+order"),
    (SCHEDULE, r"delay\s+notice|revised\s+(?:schedule|eta|sailing)|schedule\s+change|arrival\s+notice|sailing\s+schedule"),
]


def _title_kind(text):
    """The kind a document's own TITLE states, or None. The title is in the first
    three non-empty lines, or is a line of its own (just the title, upper-case or
    alone) among the first eight: letterheads push "COMMERCIAL INVOICE" down to
    line 4 or 5 (round 3)."""
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    head = "\n".join(lines[:3])
    hits = [(m.start(), kind) for kind, pat in _HEADER_KINDS
            for m in [re.search(pat, head, re.I)] if m]
    first = min(hits)[1] if hits else None
    # a title on a line of its own, anywhere: a letterhead or cover text can push
    # "COMMERCIAL INVOICE" far down (round 3: line 4–5; round 4: line 9)
    alone = []
    for l in lines[3:]:
        for kind, pat in _HEADER_KINDS:
            if re.fullmatch(r"(?:" + pat + r")(?:\s*(?:no\.?|#)?\s*[-:#]?\s*[A-Z0-9-]*)?", l, re.I) and (l.isupper() or len(l) < 40):
                alone.append(kind)
    if first and not alone:
        return first
    if not first and alone:
        return alone[0]
    if first and alone:
        # a money document's title below an acknowledgement / schedule header: the
        # document is (also) an invoice — never read as a delivery promise
        return INVOICE if INVOICE in alone and first != INVOICE else first
    return None


def classify_detail(att):
    """(kind, conflict). A filename can lie ("confirmation-83140.pdf" holding a
    COMMERCIAL INVOICE): when the document's own title names another kind, the
    title wins and the disagreement is returned for a human (round 2)."""
    kind = classify(att)
    title = _title_kind(att.get("text"))
    if title and title != kind:
        return title, {"filename": kind, "title": title}
    return kind, None


def classify(att) -> str:
    name = (att.get("filename") or "").lower()
    for kind, pat in _FILENAME_KINDS:
        if re.search(pat, name):
            return kind
    # no telling filename: the document's TITLE decides — the earliest header
    # phrase wins, since an invoice also says "Purchase Order No" further down
    head = (att.get("text") or "")[:600]
    hits = [(m.start(), kind) for kind, pat in _HEADER_KINDS
            for m in [re.search(pat, head, re.I)] if m]
    return min(hits)[1] if hits else OTHER


# ---------------------------------------------------------------- refs
# "Orders 7409762 and 7410355", "PO# 7408251 / 7409762": a bare ref that
# continues a list started by a prefixed one is prefixed too (gap #3)
_LIST_JOIN = re.compile(r"^\s*(?:,|/|&|\+|and|or)\s*$", re.I)


# "P.O. No. 7409762", "Purchase Order Number 7409762": the label sits just before a bare ref
_LABEL_BEFORE = re.compile(r"(?:\bP\.?\s?O(?![a-z])\.?|\bpurchase\s+order|\border)\s*(?:no\.?|number|nr\.?|ref\.?|#)?\s*[:#_\-]?\s*$", re.I)


def find_refs(text, prof):
    """[(normalized ref, prefixed?)] in text, per the supplier's ref format."""
    ref_re = re.compile(prof["ref_regex"], re.I)
    out, prev_end, prev_prefixed = [], None, False
    text = text or ""
    for m in ref_re.finditer(text):
        r = m.group(0)
        prefixed = bool(re.match(r"\s*(?:PO|ORDER)", r, re.I)) or bool(_LABEL_BEFORE.search(text[max(0, m.start() - 30):m.start()]))
        if not prefixed and prev_prefixed and _LIST_JOIN.match(text[prev_end:m.start()]):
            prefixed = True
        norm = re.sub(r"\s+", "", r).upper()
        if prof.get("ref_normalize") == "numeric-core":
            norm = re.sub(r"^(?:PO|ORDERS?)[_#:]*", "", norm)
        out.append((norm, prefixed))
        prev_end, prev_prefixed = m.end(), prefixed
    return out


# "Customer PO No.: 7408251" / "Your Order Number 7408251" / "P.O. # 7408251"
# / "Your ref: 7408251" / "Your ref: PO 7408251" -> "PO 7408251", so a labelled ref in a document counts as prefixed
_PO_LABEL = re.compile(
    r"\b(?:(?:customer\s+|your\s+|cust\.?\s+)?(?:p\.\s?o\.?|purchase\s+order|order|po)"
    r"|(?:your|customer|client)\s+ref(?:erence)?\.?)"
    r"\s*(?:no\.?|number|ref\.?|#)?\s*[:#]?\s*(?:PO\s*[:#]?\s*)?(?=\d)", re.I)


def doc_po_refs(text, prof):
    """Only LABELLED refs count in a document: a bare 7-digit run there is an
    item code, a vendor code or a postcode far more often than a PO."""
    if not prof:
        return []
    labelled = _PO_LABEL.sub("PO ", text or "")
    refs = []
    for norm, prefixed in find_refs(labelled, prof):
        if prefixed and norm not in refs:
            refs.append(norm)
    return refs


# ---------------------------------------------------------------- dates
_MONTHS = {m: i + 1 for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}
_MON = r"(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?"
DATE_TOKEN = (r"(?:\d{1,4}[/.\-]\d{1,2}[/.\-]\d{2,4}"
              rf"|\d{{1,2}}[\s\-]{_MON}[\s\-,]*\d{{2,4}}"
              rf"|{_MON}\s+\d{{1,2}},?\s+\d{{4}})")


def _iso(y, m, d):
    from datetime import date
    try:
        return date(y, m, d).isoformat()
    except ValueError:
        return None


def _year(y):
    return y if y > 99 else 2000 + y


def read_date(tok):
    """{'raw', 'iso'} — iso is None unless the token has exactly ONE reading.
    Documents don't follow the supplier's body convention (a COC can be M/D
    while the mails are D/M), so no preference is applied: ambiguous stays raw."""
    raw = tok.strip()
    low = raw.lower()
    m = re.match(r"(\d{1,2})[\s\-]([a-z]+)\.?[\s\-,]*(\d{2,4})$", low)
    if m and m.group(2)[:3] in _MONTHS:
        return {"raw": raw, "iso": _iso(_year(int(m.group(3))), _MONTHS[m.group(2)[:3]], int(m.group(1)))}
    m = re.match(r"([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$", low)
    if m and m.group(1)[:3] in _MONTHS:
        return {"raw": raw, "iso": _iso(int(m.group(3)), _MONTHS[m.group(1)[:3]], int(m.group(2)))}
    p = re.split(r"[/.\-]", raw)
    if len(p) != 3 or not all(x.isdigit() for x in p):
        return {"raw": raw, "iso": None}
    a, b, c = (int(x) for x in p)
    if len(p[0]) == 4:
        return {"raw": raw, "iso": _iso(a, b, c)}
    isos = {x for x in (_iso(_year(c), b, a), _iso(_year(c), a, b)) if x}
    return {"raw": raw, "iso": isos.pop() if len(isos) == 1 else None}


def _labelled_date(text, label):
    m = re.search(rf"(?:{label})\s*[:#]?\s*({DATE_TOKEN})", text, re.I)
    return read_date(m.group(1)) if m else None


# ---------------------------------------------------------------- fields
_UOM = r"PKTS?|PKS?|PACKS?|EA|EACH|BX|BOX(?:ES)?|CS|CASES?|CTNS?|CARTONS?|PCS|PC|UNITS?|SETS?"
_LINE = re.compile(
    rf"^\s*(?:item\s*[:#]?\s*)?([A-Z0-9][A-Z0-9.\-/]*\d[A-Z0-9.\-/]*)\b.*?"
    rf"\b(\d{{1,6}}(?:[.,]\d+)?)\s*({_UOM})\b", re.I)


def _num(s):
    s = s.replace(",", "")
    try:
        f = float(s)
    except ValueError:
        return None
    return int(f) if f.is_integer() else f


def _lines(text, prof=None):
    """Item rows -> [{item, qty, uom, po}]. `po` (gap #3) is the PO the row
    belongs to: a labelled PO on the row itself ("PO 7408251  5511931 ... 11
    PKT"), else the last PO section header above it ("Customer PO: 7408251"),
    else None. A header naming two POs at once resets it to None — the row
    could be either, and a guess is worse than a gap."""
    out, current = [], None
    for raw in (text or "").splitlines():
        on_line = doc_po_refs(raw, prof) if prof else []
        rest = raw
        if on_line:
            # drop the labelled PO token(s) so the item code is the first token left
            rest = re.sub(r"\bPO\s+\S+", " ", _PO_LABEL.sub("PO ", raw)).strip()
        m = _LINE.match(rest)
        if m and not re.match(r"(?i)lot|exp|order", m.group(1)):
            po = on_line[0] if len(on_line) == 1 else (None if on_line else current)
            out.append({"item": m.group(1), "qty": _num(m.group(2)),
                        "uom": m.group(3).upper(), "po": po})
        elif on_line:
            current = on_line[0] if len(on_line) == 1 else None
    return out


def _lots(text):
    out = []
    for line in (text or "").splitlines():
        m = re.search(r"\blot\s*(?:no\.?|number|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9.\-/]*)", line, re.I)
        if not m:
            continue
        e = re.search(rf"(?:exp(?:iry)?(?:\s+date)?|use\s+by|best\s+before)\.?\s*[:#]?\s*({DATE_TOKEN})",
                      line, re.I)
        out.append({"lot": m.group(1), "expiry": read_date(e.group(1)) if e else None})
    return out


def _doc_no(name, text, file_pat, text_label):
    m = re.search(file_pat, (name or "").lower())
    if m:
        return m.group(1)
    m = re.search(rf"(?:{text_label})\s*(?:no\.?|number|#)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-/]*)", text or "", re.I)
    return m.group(1) if m else None


def _packing_list(att, text, prof):
    w = re.search(r"gross\s*(?:weight|wt\.?)?\s*[:=]?\s*([\d.,]+)\s*kg", text, re.I)
    p = re.search(r"\b(\d{1,3})\s*(?:pallets?|plts?)\b", text, re.I)
    return {"doc_no": _doc_no(att.get("filename"), text, r"(?:pl|pkl)[\s_\-#]*(\d+)", r"packing\s+(?:list|slip)"),
            "po_refs": doc_po_refs(text, prof),
            "gross_kg": _num(w.group(1)) if w else None,
            "pallets": int(p.group(1)) if p else None,
            "lines": _lines(text, prof),
            "lots": _lots(text)}


def _invoice(att, text, prof):
    totals = re.findall(
        r"total(?:\s+amount)?(?:\s+due)?(?:\s+payable)?\s*[:#]?\s*(USD|NZD|AUD|EUR|GBP|ILS|\$|€|£)?\s*([\d,]+\.\d{2})",
        text, re.I)
    cur, amount = totals[-1] if totals else (None, None)     # the grand total is the last one
    t = re.search(r"(?:payment\s+)?terms?\s*[:#]?\s*(?:net\s*\+?\s*(\d{1,3})|(\d{1,3})\s*days)", text, re.I)
    return {"doc_no": _doc_no(att.get("filename"), text, r"inv[\s_\-#]*(\d+)", r"invoice"),
            "po_refs": doc_po_refs(text, prof),
            "invoice_date": _labelled_date(text, r"invoice\s+date|date\s+of\s+invoice"),
            "due_date": _labelled_date(text, r"due\s+date|payment\s+due|due\s+by|due"),
            "currency": (cur or None) and cur.upper(),
            "total": _num(amount) if amount else None,
            "terms_days": int(t.group(1) or t.group(2)) if t else None,
            "lines": _lines(text, prof)}


def _coc(att, text, prof):
    return {"po_refs": doc_po_refs(text, prof),
            "lots": _lots(text),
            "manufactured": _labelled_date(text, r"(?:date\s+of\s+)?manufacture(?:d)?(?:\s+date)?|mfg\.?(?:\s+date)?")}


_PORT = r"([A-Z][A-Za-z.'\-]*(?:[ \t][A-Z][A-Za-z.'\-]*){0,3})"
_DEST = re.compile(r"\b(?:port\s+of\s+discharge|discharge\s+port|final\s+destination|destination(?:\s+port)?|POD)\b"
                   r"(?:\s*\(POD\))?\s*[:=\-]\s*" + _PORT, re.I)
# "Port of discharge Cinder Reach": the same label with no separator (round 3)
_DEST_BARE = re.compile(r"\b(?:port\s+of\s+discharge|discharge\s+port)\b[ \t]+(?!ETA\b|ETD\b|is\b|was\b)" + _PORT, re.I)
# "Discharge port is now Cinder Reach", "destination changed to …": a new destination (round 4)
_DEST_CHANGE = re.compile(r"\b(?:port\s+of\s+discharge|discharge\s+port|final\s+destination|destination(?:\s+port)?|POD)\b"
                          r"\s+(?:is\s+now|has\s+(?:been\s+)?changed\s+to|changed\s+to|is\s+changed\s+to|will\s+(?:now\s+)?be|now)\s+" + _PORT, re.I)
# a value withdrawn on the notice, or one still to come
_WITHDRAWN = re.compile(r"\b(?:withdrawn|cancel\w*|void|no\s+longer\s+valid|disregard\w*|superseded)\b|\bto\s+follow\b", re.I)
# "Ember Quay / Cinder Reach", "Ember Quay or Cinder Reach": a second port in the same field
_PORT_MORE = re.compile(r"\s*(?:/|&|,|\bor\b|\band\b)\s*" + _PORT, re.I)
# a destination label we could see but not read ("POD Ember Quay" with no separator)
_DEST_WORD = re.compile(r"\b(?:port\s+of\s+discharge|discharge\s+port|final\s+destination|POD)\b", re.I)
# "Destination ETA: TBC", "Revised destination ETA: TBA", "ETA to be advised": not known yet
_PENDING = re.compile(r"^\s*[:\-=]?\s*(?:is\s+)?(?:still\s+)?(?:tba|tbc|tbd|to\s+be\s+(?:advised|confirmed|determined)|pending|unknown"
                      r"|not\s+(?:yet\s+)?(?:confirmed|known|available|advised|fixed)|unconfirmed|待定|待确认|未定|未确认|待通知)", re.I)
# a value that replaces the earlier ones on the notice
_NEW_LABEL = re.compile(r"\b(?:revised|updated|current|new|latest|amended)\b", re.I)
# a value that is history, not the current one
_OLD_LABEL = re.compile(r"\b(?:previous|prior|old|original|former|superseded)\b", re.I)
_LEG = re.compile(_PORT + r"\s*(?:->|→|=>|\bto\b)\s*" + _PORT, re.I)
_OLD = re.compile(r"\((?:was|prev(?:iously)?|orig(?:inally)?|old)[^)]*\)|\b(?:was|previously|originally)\s+"
                  + DATE_TOKEN, re.I)


def _same_port(a, b):
    return re.sub(r"[^a-z]", "", (a or "").lower()) == re.sub(r"[^a-z]", "", (b or "").lower())


def _schedule(att, text, prof):
    """A delay / arrival notice with several legs. What matters to the buyer is
    the ETA at OUR destination port: never the first leg's ETA (a transhipment
    port), never an old value "(was …)". Every date keeps its source line.
    destination_eta is set only when the document agrees with itself; else
    `problem` says why a human must read it. Dates are never guessed: a D/M vs
    M/D token stays raw (read_date)."""
    dests = []
    def add(port):
        port = port.strip().rstrip(".,;:")
        if re.fullmatch(r"(?i)tb[acd]|unknown|pending|n/?a", port):
            return                                 # "POD: TBD" names no port (the ETA check reports it)
        if not any(_same_port(port, d) for d in dests):
            dests.append(port)
    for rx in (_DEST, _DEST_BARE, _DEST_CHANGE):
        for m in rx.finditer(text):
            add(m.group(1))
            end = m.end()
            while (more := _PORT_MORE.match(text, end)) and "\n" not in text[end:more.end()]:
                add(more.group(1))
                end = more.end()
    dest = dests[0] if len(dests) == 1 else None
    legs, cands, pending, unread_dest, unread_eta = [], [], [], [], []
    if not dests:
        unread_dest = [l.strip() for l in text.splitlines() if _DEST_WORD.search(l)]
    for n, raw in enumerate(text.splitlines(), 1):
        line = _OLD.sub(" ", raw)
        etd = re.search(r"\bETD\b\s*[:\-]?\s*(" + DATE_TOKEN + ")", line, re.I)
        eta = re.search(r"\bETA\b\s*[:\-]?\s*(" + DATE_TOKEN + ")", line, re.I)
        leg = _LEG.search(line.split("ETD")[0].split("ETA")[0]) if (etd or eta) else None
        if leg:
            item = {"from": leg.group(1).strip(), "to": leg.group(2).strip(),
                    "etd": read_date(etd.group(1)) if etd else None,
                    "eta": read_date(eta.group(1)) if eta else None,
                    "line_no": n, "line": raw.strip()}
            legs.append(item)
            if dest and item["eta"] and _same_port(item["to"], dest):
                cands.append((item["eta"], n, raw.strip(), False))
            # the rest of the line after the leg can revise it ("…ETA 09 Nov; revised
            # destination ETA: TBC") — it is read like any other line (round 4)
            line = line[(eta or etd).end():]
            if not line.strip():
                continue
        # "Destination ETA: 3 Oct 2026" / "ETA Ember Quay: 3 Oct 2026". The date must
        # follow the label directly: "Destination ETA: TBC. Next review: 12 Nov" has none.
        # One line may hold several clauses ("Previous destination ETA: 02 Nov;
        # revised destination ETA: TBC"): each is read on its own (round 3).
        if _WITHDRAWN.search(line) and re.search(r"\b(?:ETA|arrival|estimate|date)\b", line, re.I):
            # "Destination ETA: 09 Nov 2026 (withdrawn)", "Current estimate to follow"
            pending.append((n, raw.strip(), True))
            continue
        for clause in re.split(r";|\s\|\s|(?<=\S)[.,]\s+(?=(?:revised|updated|current|new|latest|amended|previous|prior|old|original|destination|final|POD|ETA)\b)", line, flags=re.I):
            label = re.search(r"\b(?:destination|final|POD)\s+ETA\b", clause, re.I)
            if not label and dest:
                label = re.search(r"\bETA\s+(?:at\s+)?" + re.escape(dest) + r"\b", clause, re.I)
            if not label:
                continue
            if _OLD_LABEL.search(clause[:label.start()]):
                continue                               # "Previous destination ETA: …" is history
            new = bool(_NEW_LABEL.search(clause[:label.start()]))
            rest = clause[label.end():]
            if _PENDING.match(rest):
                pending.append((n, raw.strip(), new))
                continue
            lab = re.match(r"\s*[:\-=]?\s*(?:is\s+(?:now\s+)?)?(" + DATE_TOKEN + ")", rest, re.I)
            if lab:
                cands.append((read_date(lab.group(1)), n, raw.strip(), new))
            else:
                unread_eta.append((n, raw.strip()))
    fields = {"po_refs": doc_po_refs(text, prof) if prof else [], "destination": dest, "destinations": dests,
              "legs": legs, "destination_eta": None, "problem": None}
    if len(dests) > 1:
        fields["problem"] = ("the notice names more than one destination port (" + ", ".join(dests)
                             + "), so no ETA can be taken as ours")
    elif not dest and unread_dest:
        fields["problem"] = (f"the destination port could not be read (\"{unread_dest[0][:80]}\"), "
                             "so no leg's ETA can be taken as ours")
    elif not dest:
        fields["problem"] = "the notice states no destination port, so no leg's ETA can be taken as ours"
    elif unread_eta:
        n, raw = unread_eta[0]
        fields["problem"] = (f"a destination ETA is stated but its value could not be read (line {n}: "
                             f"\"{raw[:80]}\"); no other date is taken in its place")
    elif any(p[2] for p in pending) or (pending and not any(c[3] for c in cands)):
        # a revised value still pending, or a pending value nothing revised replaces
        n, raw, _ = next((p for p in pending if p[2]), pending[0])
        fields["problem"] = (f"the destination ETA is not known yet (line {n}: \"{raw[:80]}\"); "
                             "no other date in the notice is taken in its place")
    elif not cands:
        fields["problem"] = f"no ETA at the destination ({dest}) could be found"
    if fields["problem"]:
        return fields
    if any(c[3] for c in cands):
        cands = [c for c in cands if c[3]]       # "Revised destination ETA" replaces the rest
    if any(c[0]["iso"] is None for c in cands):
        bad = next(c for c in cands if c[0]["iso"] is None)
        fields["problem"] = f"destination ETA '{bad[0]['raw']}' (line {bad[1]}) could be D/M or M/D"
    elif len({c[0]["iso"] for c in cands}) > 1:
        fields["problem"] = ("the notice gives different destination ETAs: "
                             + ", ".join(f"{c[0]['raw']} (line {c[1]})" for c in cands))
    else:
        eta, n, raw, _ = cands[0]
        fields["destination_eta"] = {"iso": eta["iso"], "raw": eta["raw"], "line_no": n, "line": raw}
    return fields


def parse(att, prof=None):
    """One attachment -> {filename, kind, read, fields}. `read` is False when the
    attachment carried no text (binary we could not or did not read)."""
    kind, conflict = classify_detail(att)
    text = att.get("text") or ""
    fields = {}
    if text:
        if kind == PACKING_LIST:
            fields = _packing_list(att, text, prof)
        elif kind == INVOICE:
            fields = _invoice(att, text, prof)
        elif kind == COC:
            fields = _coc(att, text, prof)
        elif kind == SCHEDULE:
            fields = _schedule(att, text, prof)
        elif kind in (ORDER_ACK, PURCHASE_ORDER):
            fields = {"po_refs": doc_po_refs(text, prof)}
    out = {"filename": att.get("filename"), "kind": kind, "read": bool(text), "fields": fields}
    if conflict:
        out["kind_conflict"] = conflict
    if att.get("read_note"):
        out["read_note"] = att["read_note"]
    return out
