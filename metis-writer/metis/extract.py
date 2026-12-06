"""The reader — email -> structured fields, calibrated by supplier profile.

Deliberately survives the four traps that broke the simulator:
  1. data lives in ATTACHMENTS, not just the body — but since the 2026-12-04
     mail-format test, attachments are TYPED first (documents.py): only an
     order acknowledgement is read like body text; packing lists, invoices
     and COCs are parsed into labelled fields and only cross-check the ref
  2. dates as D/M/YY  (21/4/26)  alongside a header M/D/YYYY  (4/21/2026)
  3. line refs like  PO041873-1  (not a clean PO-YYYY-NNNN)
  4. no clean message_type -> it must be inferred

And — after a red-team pass — it now REFUSES to be confidently wrong. Anything it
can't read unambiguously sets `needs_human=True` with a reason, and `intake`
turns that into "route to a human" instead of a plausible-looking bad draft:
  - a genuinely ambiguous date (03/04/26)          -> flag, don't guess
  - two conflicting dates                            -> flag
  - more than one distinct PO ref                    -> flag
  - a cancellation quoting an old confirmation        -> flag (never 'confirmed')
This is a DETERMINISTIC regex/keyword extractor with per-field confidence, and a
plug point: swap `extract()` for an LLM extractor later; the writer downstream
neither knows nor cares which produced the draft.
"""
import re
from dataclasses import dataclass, field

from . import documents, profiles

# cancellation is checked FIRST and dominates — a cancel that quotes an old
# "confirmed ... ready for dispatch" must never be read as a confirmation.
# ready_notice is distinct from shipment_notice: EXW "ready for collection"
# means nothing has moved yet — OUR side owes a booking, so it must not be
# read as "shipped".
TYPE_HINTS = {          # regexes, counted on the lower-cased, neutralised text
    "confirmation": ["confirm", "acknowledg", "we can supply", "order accepted"],
    "ready_notice": ["ready for collection", "ready for shipping", "ready for pick",
                     "arrange pick up", "arrange pickup", "arrange collection"],
    "shipment_notice": ["dispatch", "shipped", "shipment", r"\basn\b", "collected",
                         r"\bawb\b", "tracking"],
    "reschedule": ["reschedul", "delay", "delayed", "revised", "new date",
                   r"\bpush(?:ed|ing)?\s+(?:back|out)\b", r"\bslip(?:s|ped|ping|page)?\b"],
    "invoice": ["invoice", "amount due", "payable"],
}
# Phrases whose WORDS would otherwise vote for the wrong type (Codex
# acceptance 2026-12): "packing slip" is a document, not a slip in the date;
# "apologies for the delay in replying" is about the reply, not the goods;
# "ready for dispatch" means ready, NOT dispatched; a standard lead time is
# not a date. Each is replaced before scoring.
_NEUTRAL = [
    (r"packing\s+(?:slip|list)s?", " packdoc "),
    (r"(?:(?:apolog\w*|sorry)\s+(?:for\s+)?(?:the\s+|my\s+|our\s+)?)?"
     r"(?:delay(?:ed)?|late(?:ness)?)\s+(?:in\s+)?(?:repl\w*|respon\w*|getting\s+back|answer\w*|coming\s+back)",
     " apology "),
    (r"(?:sorry|apolog\w*)\s+for\s+the\s+(?:late|slow|delayed)\s+(?:reply|response|answer)", " apology "),
    # "ready for dispatch", "ready to ship", "ready to be shipped / dispatched / collected"
    (r"ready\s+(?:for|to)\s+(?:be\s+)?(?:(?:load(?:ed)?|pack(?:ed)?|label(?:l?ed)?|palleti[sz]ed|picked)\s+(?:and|&)\s+)?"
     r"(?:dispatch(?:ed)?|despatch(?:ed)?|ship(?:ped|ping)?|sent|collected|picked\s+up)\b",
     " ready for collection "),
    (r"packed\s+and\s+ready\b", " ready for collection "),
]
LEAD_TIME = re.compile(r"\b(?:standard|usual|normal|quoted|current)?\s*lead[\s-]*times?\b"
                       r"|\b\d+\s*(?:-\s*\d+\s*)?(?:weeks?|wks?)\b|\b(?:two|three|four|five|six|eight)\s+weeks?\b", re.I)
# the BUYER's requested delivery date, quoted back by the supplier: never a
# supplier promise, and "RDD-19/10" is not an item code. The year is often
# missing; then the date is kept raw, never completed by guessing.
REQUESTED = re.compile(
    r"\b(?:(?:buyer'?s?\s+)?requested\s+(?:delivery\s+|arrival\s+)?(?:date|ETA)(?:\s*\(\s*RDD\s*\))?(?:\s+(?:was|is))?"
    r"|RDD|requested\s+by|your\s+required\s+date|required\s+by)"
    r"\s*[-:#=]?\s*(\d{4}[/.\-]\d{1,2}[/.\-]\d{1,2}|\d{1,2}[/.\-]\d{1,2}(?:[/.\-]\d{2,4})?)(?![/.\-]?\d)", re.I)
# word-bounded: "avoid storage charges" is not a "void", and a cancellation
# CLAUSE in our own PO's T&C no longer reaches here at all (see documents.py)
CANCEL_HINTS = [r"\bcancel", r"\bwithdr[ae]w", r"\bdo not ship", r"\bdo not dispatch",
                r"\bvoid(?:ed)?\b", r"\brescind"]

# a line that is ONLY a sign-off: everything after it is the signature block,
# whose job titles ("Dispatch Desk"), postcodes and phone runs are not data.
# Bare "Thanks," is deliberately absent — it opens real messages too.
_SIGNOFF = re.compile(
    r"^(?:(?:many\s+)?thanks?(?:\s+you)?\s*(?:&|and)?\s*)?(?:(?:kind|best|warm|warmest)\s+)?regards"
    r"|^(?:cheers|sincerely|yours\s+(?:sincerely|faithfully|truly)|best\s+wishes)[\s,.!]*$", re.I)


@dataclass
class Extraction:
    supplier_id: str = None
    message_type: str = None
    po_ref: str = None
    line_ref: str = None
    promised_date: str = None
    qty: int = None
    confidence: dict = field(default_factory=dict)
    evidence: dict = field(default_factory=dict)
    reasons: list = field(default_factory=list)   # why a human is needed
    needs_human: bool = False
    documents: list = field(default_factory=list)  # typed attachments, observed only
    refs: list = field(default_factory=list)       # every distinct ref the mail is about (gap #3)
    party: str = "supplier"                        # who sent it: supplier | forwarder | own (gap #4)
    forwarder_id: str = None
    transit: dict = field(default_factory=dict)    # forwarder facts: etd, eta, pickup_date, booking_ref
    requested: list = field(default_factory=list)  # buyer's requested dates quoted back (RDD) — never a promise
    deliveries: dict = field(default_factory=dict) # PO ref -> the supplier's delivery/batch numbers for it
    lead_time_only: bool = False                   # "standard lead time four weeks", no date

    def flag(self, reason):
        self.needs_human = True
        self.reasons.append(reason)

    @property
    def min_confidence(self):
        return min(self.confidence.values()) if self.confidence else 0.0


def _latest_message(text):
    """Cut an Outlook-style reply chain down to the LATEST message only.

    Outlook quotes previous messages as header blocks ("From: ... / Sent: ...")
    or an "-----Original Message-----" divider — not as ">" prefixes. Refs and
    dates below the first such divider belong to OLD messages and used to
    false-flag "conflicting dates" / "multiple refs" on real threads.
    """
    lines = (text or "").splitlines()
    for i, line in enumerate(lines):
        s = line.strip()
        if re.match(r"^-+\s*Original Message\s*-+$", s, re.I) or re.match(r"^On\s.+\bwrote:$", s, re.I):
            return "\n".join(lines[:i])
        if re.match(r"^From:\s*\S", s, re.I):
            lookahead = [l.strip() for l in lines[i + 1:i + 5]]
            if any(re.match(r"^(Sent|Date):\s*\S", l, re.I) for l in lookahead):
                return "\n".join(lines[:i])
    return text or ""


def _strip_signature(text):
    lines = (text or "").splitlines()
    for i, line in enumerate(lines):
        s = line.strip()
        if i > 0 and len(s) <= 40 and _SIGNOFF.match(s):
            return "\n".join(lines[:i])
    return text or ""


def _all_text(email, docs=None):
    """What the extractor may READ: the subject, the latest message without its
    signature, and a supplier's order acknowledgement. Packing lists, invoices,
    COCs and our own PO are typed documents (documents.py) — they are parsed
    and cross-checked, never scanned for type, dates or refs like body text."""
    parts = [("subject", email.get("subject", "")),
             # ">" quoted lines are earlier messages: no ref, qty or date of this one (round 3)
             ("body", _strip_signature(_unquoted(_latest_message(email.get("body", "")))))]
    for att, doc in zip(email.get("attachments", []), docs or []):
        if doc["kind"] == documents.ORDER_ACK:
            # an acknowledgement's payment / invoice dates are terms, not a delivery promise.
            # Only the words from the payment label on go: "Delivery date: 24/09/2026
            # Payment terms: net 30" keeps its delivery date (round 3).
            text = "\n".join(l[:m.start()] if (m := _DOC_DATE_ROW.search(l)) else l
                             for l in (att.get("text") or "").splitlines())
            parts.append((f"attachment:{att.get('filename', '?')}", text))
    return parts


_DATE_ROLE = re.compile(r"\b(?:deliver\w*|ship\w*|dispatch\w*|despatch\w*|ready|collect\w*|pick\s*-?\s*up|eta|etd"
                        r"|arriv\w*|due|available|depart\w*|sail\w*|promis\w*|confirm\w*|lead\s*time|in\s+stock"
                        r"|delay\w*|revised|resched\w*)\b|交货|发货|到货", re.I)
_DOC_DATE_ROW = re.compile(r"\b(?:payment\s+(?:due|terms|date|by)|due\s+date|invoice\s+date|amount\s+due|payable"
                           r"|pay\s+(?:by|before|on)|settle\w*|deadline|balance\s+(?:due|payable))\b", re.I)
# a PO marker followed by digits; checked against the refs actually read (round 2)
_PO_MARK = re.compile(r"(?:\bP\.?\s?O(?![a-z])\.?|\bpurchase\s+order\b)\s*(?:no\.?|number|nr\.?|ref\.?)?\s*[-#:_]?\s*"
                      r"((?:[A-Z]{1,4}[-/]?)?\d[\d\-/]{1,})", re.I)


def _unread_po_marks(ex, parts):
    """A number written after "PO"/"P.O."/"purchase order" that no ref was read
    from is an order the mail names and we would otherwise silently drop."""
    read = {re.sub(r"\D", "", r) for r in ex.refs} | {re.sub(r"\D", "", r.split("-")[0]) for r in ex.refs}
    for where, text in parts:
        for m in _PO_MARK.finditer(_unquoted(text or "")):
            digits = re.sub(r"\D", "", m.group(1))
            if digits not in read:
                ex.flag(f"{where} names PO \"{m.group(0).strip()}\", which could not be read as a PO "
                        f"of this supplier — a human checks which orders the mail is about")
                return


# ---- the fact-sentence gate (acceptance round 3) ----
# A sentence that states a fact (a ref, a date, ready / shipped / ETA / confirmed …)
# AND carries a word that can turn it around — a negation, a condition, an old or
# a not-yet-known value — is not read: the whole mail goes to a human with that
# sentence, and no value is proposed. Reading such sentences correctly is not
# attempted on purpose: each new phrasing would be one more rule to get wrong.
_FACT_WORD = re.compile(r"\b(?:ready|ship\w*|dispatch\w*|despatch\w*|deliver\w*|eta|etd|collect\w*|confirm\w*"
                        r"|arriv\w*|available|depart\w*|sail\w*)\b|\d{1,4}[/.\-]\d{1,2}[/.\-]\d{2,4}", re.I)
_RISKY = re.compile(r"\bnot\b|n't\b|\bnever\b|\bno\s+longer\b|\bno\s+(?:eta|etd|date|confirmation)\b|\bunable\b"
                    r"|\bcannot\b|\bunknown\b|\btb[acd]\b|\bto\s+be\s+(?:advised|confirmed|determined)\b|\bpending\b"
                    r"|\bunconfirmed\b|\bwithdrawn\b|\bsuperseded\b|\bvoid\b|\bprevious(?:ly)?\b|\bformer(?:ly)?\b"
                    r"|\bif\b|\bunless\b|\bsubject\s+to\b|\bprovided\s+that\b|\bmaybe\b|\bpossibly\b|\bhopefully\b"
                    r"|\btentative\w*|待定|未定|未确认"
                    # round 4: questions, more conditions, ranges, withdrawals, examples, old values
                    r"|\?|^\s*(?:can|could|is|are|has|have|do|does|did|shall|should|may)\s+(?:you|we|it|the|this|these|that|po|order|all|they|goods)\b"
                    r"|\bwhether\b|\blet\s+(?:me|us)\s+know\s+if\b|\bplease\s+(?:advise|confirm)\s+(?:if|whether)\b"
                    r"|\benquir\w*|\binquir\w*|\bquery\b"
                    r"|\bupon\b|\bonly\s+(?:after|once|when)\b|\bonce\s+(?:we|you|the|payment|deposit)\b|\bconditional\w*|\bdepend\w*"
                    r"|\b(?:after|before|until|till|between|no\s+earlier\s+than|no\s+later\s+than|earliest|latest)\s+(?:the\s+)?\d"
                    r"|\b(?:at\s+the\s+)?(?:earliest|latest)\b"
                    r"|\bdisregard\w*|\bignore\s+(?:the|that|this|my|our)\b|\bcancel\w*|\bretract\w*|\bcorrection\b|\bcorrected\b|\berratum\b"
                    r"|\billustrat\w*|\bfor\s+example\b|\be\.g\.|\bhypothetical\w*|\bprovisional\w*|\bindicative\b|\bplaceholder\b"
                    r"|\boriginal\w*|\bprior\b|\bold\b|\bearlier\b", re.I | re.M)
# courtesy phrases that carry those words without changing any fact
_COURTESY = re.compile(r"\b(?:please\s+)?(?:do\s+not|don't)\s+hesitate\b[^.]*|\b(?:let\s+(?:me|us)\s+know|contact\s+(?:me|us))"
                       r"\s+if\s+you\s+(?:have|need|require)\b[^.]*|\bif\s+you\s+(?:have|need)\s+any\b[^.]*|\bif\s+(?:any|there\s+are\s+any)\s+"
                       r"(?:questions|issues)\b[^.]*|\bthank\s+you\s+for\s+your\s+(?:order|purchase\s+order|enquiry|inquiry)\b[^.]*", re.I)


_ALWAYS = re.compile(r"\b(?:disregard\w*|withdr\w*|retract\w*|correction|corrected|erratum|superseded|illustrat\w*"
                     r"|hypothetical\w*|provisional\w*|placeholder)\b", re.I)
_DATE_TOK = re.compile(r"\d{1,4}[/.\-]\d{1,2}[/.\-]\d{2,4}|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}", re.I)
# a forwarder's "ETA TBA" is read by _labelled_dates (no ETA, nothing borrowed): not a risk there
_LABEL_TBA = re.compile(r"\b(?:ETA|ETD)\s*[:\-]?\s*(?:is\s+)?(?:tba|tbc|to\s+be\s+(?:advised|confirmed))\b", re.I)


def _gate(ex, parts, prof, forwarder=False):
    """Flag the first fact sentence of the newest message that carries a risky word.
    An order acknowledgement's lines are checked too, but only lines that carry a
    date: its terms and conditions ("if goods are not received…") state no date."""
    for i, (where, text) in enumerate(parts):
        for sent in _sentences([(where, text)]):
            if i >= 2 and not _DATE_TOK.search(sent):
                continue
            plain = _COURTESY.sub(" ", sent)
            if forwarder:
                plain = _LABEL_TBA.sub(" ", plain)
            m = _RISKY.search(plain)
            # a withdrawal or correction changes the facts around it even when its own
            # sentence names none ("Please disregard that date.", "Correction follows.")
            a = _ALWAYS.search(plain)
            if a and i < 2:
                m = a
            elif not (m and (_FACT_WORD.search(plain) or (prof and documents.find_refs(plain, prof)))):
                m = None
            if m:
                ex.flag(f"\"{sent.strip()[:140]}\" says \"{m.group(0)}\" — a negated, conditional, old or "
                        f"not-yet-known statement is not read as a fact; a human reads it; nothing proposed")
                return


def _unquoted(text):
    """Drop reply-quoted lines so a cancellation quoting an old confirm scores as cancel."""
    return "\n".join(l for l in (text or "").splitlines() if not l.lstrip().startswith(">"))


def _sentences(parts):
    for _, text in parts:
        # "Delivery No. 83140", "P.O. No. 7409762": an abbreviation's full stop ends no sentence
        for chunk in re.split(r"(?<=[.!?])(?<![Nn]o\.)(?<![Nn]r\.)(?<!Ref\.)(?<!ref\.)(?<!\bO\.)(?<!\bo\.)\s+|\n",
                              _unquoted(text)):
            if chunk.strip():
                yield chunk


def _check_multi_po(ex, parts, prof, docs):
    """A mail about SEVERAL POs (gap #3) may draft for each of them — but only
    when it says the SAME thing about every one. Each PO's own sentences are
    typed separately:
      - none of them carries its own statement -> the mail's statement covers
        them all ("Orders A and B are ready", "PO# A / B" + "goods ready")
      - some do and some don't ("A is ready. B will follow next week")
        -> a human, never a guess that B is ready too
      - they disagree ("A is ready. B is delayed to 1/9") -> a human
    And when shipping documents name POs, every PO the mail mentions must be
    covered by one, or it is an incidental mention, not part of the shipment."""
    own = {}
    for ref in ex.refs:
        mine = [s for s in _sentences(parts)
                if ref in {n for n, _ in documents.find_refs(s, prof)}]
        own[ref] = _detect_type([("s", " ".join(mine))])[0] if mine else None
    stated = {r: t for r, t in own.items() if t}
    if stated and len(stated) < len(own):
        silent = [r for r in own if not own[r]]
        ex.flag(f"mail is about several POs but says nothing of its own about "
                f"{', '.join(silent)} — needs a human")
    elif len(set(stated.values())) > 1:
        ex.flag("mail says different things about different POs: "
                + ", ".join(f"{r}={t}" for r, t in stated.items()))
    doc_pos = {r for d in docs if d["kind"] in documents.SHIPPING_DOCS
               for r in d["fields"].get("po_refs", [])}
    if doc_pos:
        uncovered = [r for r in ex.refs if r.split("-")[0] not in doc_pos and r not in doc_pos]
        if uncovered:
            ex.flag(f"PO {', '.join(uncovered)} is mentioned but no attached document covers it")


def _detect_type(parts):
    # collapse whitespace so a hint phrase split across a wrapped line
    # ("ready for\nshipping") still counts
    joined = re.sub(r"\s+", " ", " ".join(_unquoted(t) for _, t in parts)).lower()
    if any(re.search(h, joined) for h in CANCEL_HINTS):
        return "cancellation", 0.9
    for pat, repl in _NEUTRAL:
        joined = re.sub(pat, repl, joined)
    scores = {t: sum(len(re.findall(h, joined)) for h in hints) for t, hints in TYPE_HINTS.items()}
    best = max(scores, key=scores.get)
    if scores[best] == 0:
        return None, 0.3
    total = sum(scores.values())
    return best, round(0.5 + 0.5 * scores[best] / total, 2)


def _history(ex, email):
    """Only the newest message of a thread is evidence. How much quoted history
    was left unread is recorded, so a long thread is never cut silently."""
    body = email.get("body", "") or ""
    latest = _unquoted(_latest_message(body))
    ex.evidence["thread"] = {"chars": len(body), "newest_message_chars": len(latest),
                             "quoted_history_not_read": len(body) - len(latest)}


def _unread_parts(ex):
    """A document read only in part is never treated as read: the reviewer is
    told which file and what was skipped. (A PDF with no text at all stays
    'not read' as before — only a PARTIAL read can mislead.)"""
    for d in ex.documents:
        note = d.get("read_note") or ""
        if note.startswith("only the first"):
            ex.flag(f"attachment {d['filename']}: {note} — open it; nothing was guessed from the rest")


def _schedule_docs(ex):
    return [d for d in ex.documents if d["kind"] == documents.SCHEDULE]


def _requested_dates(ex, where, text, prof):
    """Record and blank out the buyer's requested dates ("RDD-19/10", "requested
    by 20/08/2026"). With no year the ISO date stays None: the uncertainty is
    kept, not resolved by guessing a year."""
    def keep(m):
        raw = m.group(1)
        iso, note = None, "buyer's requested delivery date — not a supplier promise"
        if len(re.split(r"[/.\-]", raw)) == 2:
            note += "; year not stated, so no calendar date is assumed"
        else:
            r = parse_token(raw, prof["date_format"])
            if r and not r[1]:
                iso = r[0]
            elif r:
                note += "; D/M vs M/D ambiguous"
        ex.requested.append({"raw": m.group(0).strip(), "date": raw, "iso": iso,
                             "where": where, "note": note})
        return " " * len(m.group(0))
    return REQUESTED.sub(keep, text)


# "Delivery# 20511", "Delivery No. 20512, 20513", "deliveries 20512 & 20513"
# "Delivery-20511", "Delivery DN-20511" (round 2)
_DELIVERY = re.compile(r"\bdeliver(?:y|ies)\s*(?:no\.?|number|ref\.?|#)?\s*[-:#]?\s*(?:DN[-\s]?)?(\d{4,8})\b(?![-/.]\d)", re.I)
_DELIVERY_MORE = re.compile(r"\s*(?:,|and|&|\+|/)\s*(?:deliver(?:y|ies)\s*(?:no\.?|number|#)?\s*[-:#]?\s*)?"
                            r"(?:DN[-\s]?)?(\d{4,8})\b(?![-/.]\d)", re.I)
# a delivery marker followed by something numeric: if _DELIVERY did not read it,
# a batch number exists that we could not tie to anything — reported, not dropped
# (an upper-case prefix like "DNX/" only; "delivery in 2 weeks" or a date is not one)
_DELIVERY_MARK = re.compile(r"\b[Dd]eliver(?:y|ies)\s*(?:[Nn][Oo]\.?|[Nn]umber|[Rr]ef\.?|#)?\s*[-:#]?\s*"
                            r"(?:[A-Z]{1,4}[-/.\s]?)?\d{4,}(?![\d/.\-]?\d)(?!-\d)")
# "under either PO A or PO B", "please verify which order": offered to two POs, owned by neither
# ("at either gate" is not about orders; "PO A or PO B" is, with or without "either")
_EITHER = re.compile(r"\beither\b(?=[^.\n]{0,40}?\b(?:p\.?o|order|purchase)(?![a-z]))|\bverify\s+which\b|\bnot\s+sure\s+which\b"
                     r"|\bwhich\s+(?:po|order)\b|\b(?:p\.?o\.?|order)\s*[-#:_]?\s*\d+\s+or\s+(?:p\.?o|order|\d)", re.I)


def _deliveries(ex, parts, prof):
    """Which of the supplier's delivery (batch) numbers belong to which PO.
    Kept per PO for the reviewer. A sentence that names several POs is read by
    position ("Delivery A for PO 1 and Delivery B for PO 2", "PO 1 (Delivery
    A) and PO 2 (Delivery B, C)", "Delivery A / PO 1 + 2" = one delivery for
    both); any other arrangement, or a delivery number tied to no PO while the
    mail is about several, goes to a human."""
    pos_of = {}
    refs = set(ex.refs)
    for s in _sentences(parts):
        seq = []
        for m in re.finditer(prof["ref_regex"], s, re.I):
            hit = documents.find_refs(m.group(0), prof)
            if hit and hit[0][0] in refs:
                if not (seq and seq[-1] == ("P", hit[0][0])):
                    seq.append(("P", hit[0][0]))
        ds = []
        for m in _DELIVERY.finditer(s):
            ds.append((m.start(), m.group(1)))
            end = m.end()
            while True:
                more = _DELIVERY_MORE.match(s, end)
                if not more:
                    break
                ds.append((more.start(1), more.group(1)))
                end = more.end()
        ds = [(i, d) for i, d in ds if d not in refs]
        if len(_DELIVERY_MARK.findall(s)) > len(_DELIVERY.findall(s)):
            ex.flag(f"a delivery number could not be read in \"{s.strip()[:120]}\" — needs a human")
        if not ds:
            continue
        if len(ex.refs) > 1 and _EITHER.search(s):
            un = ex.evidence.setdefault("unassigned_deliveries", [])
            un += [d for _, d in ds if d not in un]
            ex.flag(f"delivery {', '.join(d for _, d in ds)} is offered to more than one PO "
                    f"(\"{s.strip()[:120]}\") — unassigned until a human decides")
            continue
        p_pos = [(m.start(), find[0][0]) for m in re.finditer(prof["ref_regex"], s, re.I)
                 for find in [documents.find_refs(m.group(0), prof)] if find and find[0][0] in refs]
        tokens = sorted([(i, "D", d) for i, d in ds] + [(i, "P", r) for i, r in p_pos])
        runs = []
        for _, kind, val in tokens:
            if runs and runs[-1][0] == kind:
                if val not in runs[-1][1]:
                    runs[-1][1].append(val)
            else:
                runs.append((kind, [val]))
        pairs = _pair_runs(runs, ex.refs)
        if pairs is None:
            if len(ex.refs) > 1:
                ex.flag("can't tell which delivery numbers belong to which PO in "
                        f"\"{s.strip()[:120]}\" — needs a human")
            continue
        for d, pos in pairs:
            pos_of.setdefault(d, set()).update(pos)
    for d, pos in pos_of.items():
        for p in pos:
            ex.deliveries.setdefault(p, [])
            if d not in ex.deliveries[p]:
                ex.deliveries[p].append(d)


def _pair_runs(runs, all_refs):
    """[(delivery, {PO,..})] from alternating runs of D(eliveries)/P(Os), or None."""
    if all(k == "D" for k, _ in runs):
        return [(d, {all_refs[0]}) for d in runs[0][1]] if len(all_refs) == 1 else None
    if len(runs) == 2:
        (k1, a), (k2, b) = runs
        ds, ps = (a, b) if k1 == "D" else (b, a)
        if len(ps) == 1 or len(ds) == 1:          # "D1, D2 for PO" / "D for PO 1 + 2"
            return [(d, set(ps)) for d in ds]
        return None
    if len(runs) % 2:                             # an unpaired run at either end
        return None
    out = []
    for i in range(0, len(runs), 2):
        (k1, a), (k2, b) = runs[i], runs[i + 1]
        if k1 == k2:
            return None
        ds, ps = (a, b) if k1 == "D" else (b, a)
        if len(ps) != 1 and len(ds) != 1:
            return None
        out += [(d, set(ps)) for d in ds]
    return out


def _to_date(y, m, d):
    from datetime import date
    try:
        return date(y, m, d).isoformat()
    except ValueError:
        return None


def _interpretations(tok):
    """Every valid calendar reading of a token, tagged DMY / MDY / YMD."""
    p = re.split(r"[/.\-]", tok)
    if len(p) != 3:
        return []
    try:
        a, b, c = (int(x) for x in p)
    except ValueError:
        return []
    out = []
    if len(p[0]) == 4:                      # year-first, unambiguous
        iso = _to_date(a, b, c)
        return [(iso, "YMD")] if iso else []
    y = c if c > 99 else 2000 + c
    for order, mo, d in (("DMY", b, a), ("MDY", a, b)):
        iso = _to_date(y, mo, d)
        if iso:
            out.append((iso, order))
    return out


def parse_token(tok, fmt):
    """Return (iso, ambiguous) preferring the supplier's format, else None."""
    interps = _interpretations(tok)
    if not interps:
        return None
    isos = {i[0] for i in interps}
    pref = [i for i in interps if i[1] == fmt]
    chosen = pref[0][0] if pref else interps[0][0]
    return chosen, (len(isos) > 1)


def extract(email):
    # WHO sent it decides how it is read (gap #4) — before any content is
    # matched, because a forwarder's mail and our own PO both NAME the supplier
    role, info = profiles.detect_party(email.get("sender", ""))
    if role == "own":
        return _extract_own(email)
    if role == "forwarder":
        return _extract_forwarder(email, *info)
    # supplier detection may look at everything (a name is a name wherever it
    # appears); the FIELDS below come only from what _all_text lets through
    seen = [email.get("sender", ""), email.get("subject", ""),
            _latest_message(email.get("body", ""))]
    seen += [a.get("text", "") for a in email.get("attachments", [])]
    sid, prof = profiles.detect_supplier(" ".join(seen))
    docs = [documents.parse(a, prof) for a in email.get("attachments", [])]
    parts = _all_text(email, docs)
    ex = Extraction(supplier_id=sid, documents=docs)
    _history(ex, email)
    if not prof:
        ex.confidence["supplier"] = 0.0
        ex.flag("unknown supplier — no profile matched")
        return ex
    ex.confidence["supplier"] = 0.9

    ex.message_type, ex.confidence["message_type"] = _detect_type(parts)
    if ex.message_type is None:
        ex.flag("no message_type could be inferred")

    # --- refs (subject + latest body + an order acknowledgement) ---
    # ref_normalize="numeric-core": "PO 7408251" / "Order 7408251" / "Po_7408251"
    # and bare "7408251" are the SAME order — strip the prefix before dedup so
    # two spellings in one email don't false-flag "multiple refs".
    refs = []   # (norm, where, prefixed)
    for where, text in parts:
        for norm, prefixed in documents.find_refs(text, prof):
            hit = next((x for x in refs if x[0] == norm), None)
            if hit is None:
                refs.append((norm, where, prefixed))
            elif prefixed and not hit[2]:
                refs[refs.index(hit)] = (norm, hit[1], True)
    # PREFIXED evidence outranks bare digits: a real signature can carry a bare
    # 7-digit postcode/phone fragment. If any ref was written with a PO/Order
    # prefix, drop the bare-only candidates instead of flagging multiple refs.
    # (An email with ONLY bare refs still works — nothing to outrank.)
    if len({r[0] for r in refs}) > 1 and any(r[2] for r in refs):
        refs = [r for r in refs if r[2]]

    # shipping documents speak only through LABELLED refs ("Customer PO:
    # 7408251"), and only as a cross-check or a fallback — never as a vote
    doc_refs = []   # (norm, "attachment:<file> (<kind>)")
    for d in docs:
        if d["kind"] in documents.SHIPPING_DOCS:
            for r in d["fields"].get("po_refs", []):
                doc_refs.append((r, f"attachment:{d['filename']} ({d['kind']})"))
    mail_refs = {r[0] for r in refs}
    if mail_refs:
        for r, where in doc_refs:
            if r not in mail_refs:
                ex.flag(f"{where.split(':', 1)[1]} references PO {r}, "
                        f"which the mail does not mention")
    elif doc_refs:
        if len({r for r, _ in doc_refs}) > 1:
            ex.flag("attachments reference several POs: "
                    + ", ".join(sorted({r for r, _ in doc_refs})))
        refs = [(doc_refs[0][0], doc_refs[0][1], True)]

    if not refs:
        ex.confidence["ref"] = 0.0
        ex.flag("no PO ref found")
    else:
        ex.refs = [r[0] for r in refs]
        if len(ex.refs) > 1:
            _check_multi_po(ex, parts, prof, docs)
        full, where, _ = refs[0]
        ex.line_ref = full
        ex.po_ref = full.split("-")[0]
        ex.evidence["ref"] = where
        # a ref only a document states is real but second-hand: just over the floor
        ex.confidence["ref"] = (0.7 if where.startswith("attachment:") and not mail_refs
                                else 0.9 if "-" in full else 0.75)

    if ex.refs:
        _deliveries(ex, parts, prof)
    _unread_po_marks(ex, parts)
    _gate(ex, parts, prof)
    for d in docs:
        if d.get("kind_conflict"):
            c = d["kind_conflict"]
            name = lambda k: k.replace("_ack", " acknowledgement").replace("_", " ")
            ex.flag(f"attachment {d['filename']} is named like a {name(c['filename'])} but its title says "
                    f"{name(c['title'])} — read as {name(d['kind'])}; a human checks before anything is written")

    # --- dates (reconcile / flag the D-M vs M-D trap) ---
    parsed = []
    for where, text in parts:
        # reply-quoted lines (">") are old messages: never a date of this one
        text = _requested_dates(ex, where, _unquoted(text or ""), prof)
        if LEAD_TIME.search(text):
            ex.lead_time_only = True
        for tm in re.finditer(r"\d{1,4}[/.\-]\d{1,2}[/.\-]\d{2,4}", text or ""):
            tok = tm.group(0)
            r = parse_token(tok, prof["date_format"])
            if r:
                parsed.append((r[0], where, tok, r[1], text[max(0, tm.start() - 40):tm.start()]))
    if parsed:
        isos = {p[0] for p in parsed}
        ex.promised_date = parsed[0][0]
        ex.evidence["date"] = parsed[0][1]
        if len(isos) > 1:
            ex.confidence["date"] = 0.3
            ex.flag(f"conflicting dates {sorted(isos)}")
        elif any(p[3] for p in parsed):
            ex.confidence["date"] = 0.4
            ex.flag(f"ambiguous date format ({parsed[0][2]}) — could be D/M or M/D")
        else:
            ex.confidence["date"] = 0.9
        # round 4: a date counts only in a sentence that says what it is for. "Our next
        # progress review is on 24/09" or "the date of your order is 24/09" is no promise.
        for iso, where, tok, _amb, _pre in parsed:
            text = next((t for w, t in parts if w == where), "")
            sent = next((c for c in _sentences([(where, text)]) if tok in c), "")
            if not _DATE_ROLE.search(sent):
                ex.flag(f"\"{sent.strip()[:140]}\" gives {tok} without saying it is a delivery, ship, "
                        f"ready or arrival date — a human reads it; nothing proposed")
                break
        # "shipped. ETA 24/09": the only date is an arrival, not the ship date (round 3)
        if (ex.message_type == "shipment_notice"
                and re.search(r"\b(?:eta|arriv\w*|deliver\w*|due)\b[^.\d]{0,24}$", parsed[0][4], re.I)):
            ex.flag(f"says shipped, but the date it gives ({parsed[0][2]}) is an arrival / delivery date, "
                    f"not the ship date — a human records it")
    else:
        ex.confidence["date"] = 0.0
    ex.lead_time_only = ex.lead_time_only and not parsed

    # --- qty (explicit cue only; never grab item-code / dimension digits) ---
    # "<ref> of 56 <product>" is a common supplier phrasing ("Order 7408251 of 56
    # Airless Spray Units is ready...") — the qty follows the ref, not a qty label.
    alltext = " ".join(t for _, t in parts)
    qm = (re.search(r"(?:qty|quantity|units?)\s*[:=]?\s*(\d{1,5})", alltext, re.I)
          or re.search(r"(?:po|order)[\s_#:]*\d{4,}\s+of\s+(\d{1,5})\b", alltext, re.I)
          or re.search(r"(\d{1,5})\s*(?:units|pcs|pieces|ea)\b", alltext, re.I))
    if qm:
        ex.qty = int(qm.group(1))
        ex.confidence["qty"] = 0.7

    for d in _schedule_docs(ex):
        f = d["fields"]
        said = (f"destination ETA {f['destination_eta']['raw']} ({f['destination']}, line "
                f"{f['destination_eta']['line_no']})" if f.get("destination_eta") else f.get("problem"))
        ex.flag(f"attached transport schedule {d['filename']}: {said} — a delay notice moves the "
                f"arrival, not the supplier's promise date; a human decides")
    _unread_parts(ex)
    return ex


# ============================================================ other parties
# gap #4: the forwarder writes booked / shipped / ETD / ETA; our own outgoing
# mail is recognised as ours instead of an "unknown supplier".

FWD_TYPE_HINTS = {
    "booking_confirmation": ["booking confirm", "booking is confirmed", "has been booked",
                             "have booked", "we booked", "is booked", "booked for collection",
                             "collection booked", "pick up booked", "pickup booked",
                             "collection arranged", "pick up arranged", "pickup arranged",
                             "collection is scheduled", "collection scheduled",
                             "pick up scheduled", "pickup scheduled"],
    "shipment_notice": ["departed", "has sailed", "sailed", "on board", "loaded on",
                        "has left", "now in transit", "shipped"],
    "transit_update": ["revised eta", "eta revised", "new eta", "eta has changed",
                       "eta changed", "updated eta", "eta update", "eta is now", "eta now",
                       "delayed", "delay", "rolled"],
    "quote": ["quote", "quotation", "our rates", "rate for"],
}
_FWD_LABELS = {
    "etd": r"\bETD\b|estimated\s+(?:time\s+of\s+)?departure|departure\s+date|sailing\s+date",
    "eta": r"\bETA\b|estimated\s+(?:time\s+of\s+)?arrival|arrival\s+date",
    "pickup_date": r"\b(?:collection|pick\s?-?up)(?:\s+date)?(?:\s+(?:is\s+)?(?:booked|scheduled|arranged))?"
                   r"(?:\s+(?:for|on))?",
}
_ANY_LABEL = re.compile("|".join(f"(?:{v})" for v in _FWD_LABELS.values()), re.I)
_TBA = re.compile(r"^\s*[:#]?\s*(?:is\s+)?(?:tba|tbc|to\s+be\s+(?:advised|confirmed))\b", re.I)


def _body_parts(email):
    return [("subject", email.get("subject", "")),
            ("body", _strip_signature(_unquoted(_latest_message(email.get("body", "")))))]


def _read_any_date(tok, fmt):
    """(iso, ambiguous) — numeric tokens per the party's convention (flagged if
    two readings), month-name tokens unambiguous; None if unreadable."""
    r = parse_token(tok, fmt)
    if r:
        return r
    d = documents.read_date(tok)
    return (d["iso"], False) if d["iso"] else None


def _labelled_dates(ex, text, fmt):
    """ETD / ETA / pickup: each read only from right after its own label, up to
    the next label — a forwarder mail legitimately carries several dates, so
    the supplier path's "two dates = conflict" rule does not apply here. Two
    DIFFERENT values for the same label still do. "ETA revised from X to Y"
    -> Y. "ETA TBA" -> nothing."""
    for key, label in _FWD_LABELS.items():
        found = set()
        for m in re.finditer(label, text, re.I):
            tail = text[m.end():m.end() + 80].split("\n")[0]
            if _TBA.match(tail):
                continue
            nxt = _ANY_LABEL.search(tail)
            if nxt and nxt.start() > 0:
                tail = tail[:nxt.start()]
            rev = re.search(rf"from\s+({documents.DATE_TOKEN})\s+to\s+({documents.DATE_TOKEN})", tail, re.I)
            toks = [rev.group(2)] if rev else re.findall(documents.DATE_TOKEN, tail, re.I)[:1]
            for tok in toks:
                r = _read_any_date(tok, fmt)
                if not r:
                    continue
                if r[1]:
                    ex.flag(f"ambiguous {key} ({tok}) — could be D/M or M/D")
                found.add(r[0])
        if len(found) > 1:
            ex.flag(f"conflicting {key} values {sorted(found)}")
        elif found:
            ex.transit[key] = found.pop()


_BOOKING_REF = re.compile(
    r"\b(?:booking|job|HBL|house\s+bill)\s*(?:no\.?|number|ref(?:erence)?\.?|#)?\s*[:#]?\s*"
    r"([A-Z]{0,5}[-\s]?\d{4,}[A-Z0-9]*)", re.I)


def _supplier_from_refs(text):
    """No supplier named: whose LABELLED PO refs does the text carry?"""
    hits = [(sid, documents.doc_po_refs(text, prof)) for sid, prof in profiles.PROFILES.items()]
    hits = [(sid, refs) for sid, refs in hits if refs]
    return hits[0][0] if len(hits) == 1 else None


def _extract_forwarder(email, fid, fprof):
    """The forwarder's statements are about a SHIPMENT: booked, departed, ETA
    moved. Its mail is full of numbers that are not our POs (its job/booking
    no., container, HBL — "AKL1234567" ends in 7 digits), so only LABELLED
    refs count ("Your ref: PO 7408251"), and dates count only under a label."""
    parts = _body_parts(email)
    text = "\n".join(t for _, t in parts)
    seen = text + " " + " ".join(a.get("text", "") for a in email.get("attachments", []))
    sid, prof = profiles.detect_supplier(seen)
    inferred = False
    if not prof:
        sid = _supplier_from_refs(text)
        prof, inferred = profiles.get(sid), True
    ex = Extraction(supplier_id=sid, party="forwarder", forwarder_id=fid)
    _history(ex, email)
    ex.documents = [documents.parse(a, prof) for a in email.get("attachments", [])]
    if not prof:
        ex.confidence["supplier"] = 0.0
        ex.flag(f"forwarder mail ({fprof['name']}) — can't tell whose PO it is")
        return ex
    ex.confidence["supplier"] = 0.75 if inferred else 0.9

    joined = re.sub(r"\s+", " ", _unquoted(text)).lower()
    if any(re.search(h, joined) for h in CANCEL_HINTS):
        ex.message_type, ex.confidence["message_type"] = "cancellation", 0.9
        ex.flag("forwarder mail mentions a cancellation — needs a human")
    else:
        scores = {t: sum(joined.count(h) for h in hs) for t, hs in FWD_TYPE_HINTS.items()}
        best = max(scores, key=scores.get)
        if scores[best] == 0:
            ex.confidence["message_type"] = 0.3
            ex.flag("forwarder mail: no booking / departure / ETA statement found")
        else:
            ex.message_type = best
            ex.confidence["message_type"] = round(0.5 + 0.5 * scores[best] / sum(scores.values()), 2)

    labelled = documents._PO_LABEL.sub("PO ", text)
    for norm, prefixed in documents.find_refs(labelled, prof):
        if prefixed and norm not in ex.refs:
            ex.refs.append(norm)
    if not ex.refs:
        ex.confidence["ref"] = 0.0
        ex.flag("forwarder mail names no PO of ours (only labelled refs count)")
    else:
        ex.line_ref, ex.po_ref = ex.refs[0], ex.refs[0].split("-")[0]
        ex.evidence["ref"] = "subject/body (labelled)"
        ex.confidence["ref"] = 0.75

    _gate(ex, parts, prof, forwarder=True)
    _labelled_dates(ex, text, fprof.get("date_format", "DMY"))
    if ex.transit.get("eta"):
        ex.evidence["eta"] = "subject/body (labelled)"
    _schedule_eta(ex)
    b = _BOOKING_REF.search(text)
    if b:
        ex.transit["booking_ref"] = re.sub(r"\s+", "", b.group(1)).upper()
    _unread_parts(ex)
    return ex


def _schedule_eta(ex):
    """Fix 3: the destination-port ETA from an attached delay / arrival notice
    (documents._schedule), with the line it came from. Used only when the mail
    body gives no ETA of its own; a disagreement, or a notice that can't name
    one destination ETA, goes to a human with the notice's own reason."""
    for d in _schedule_docs(ex):
        f = d["fields"]
        if not d["read"]:
            ex.flag(f"attached notice {d['filename']} could not be read "
                    f"({d.get('read_note') or 'no text'}) — open it")
            continue
        if f.get("po_refs") and ex.refs and not set(f["po_refs"]) & set(ex.refs):
            ex.flag(f"{d['filename']} is about PO {', '.join(f['po_refs'])}, not the mail's "
                    f"{', '.join(ex.refs)}")
            continue
        if f.get("po_refs") and ex.refs and set(ex.refs) - set(f["po_refs"]):
            ex.flag(f"{d['filename']} covers PO {', '.join(f['po_refs'])} only, but the mail also names "
                    f"{', '.join(sorted(set(ex.refs) - set(f['po_refs'])))} — its ETA is not shared; a human assigns it")
            continue
        de = f.get("destination_eta")
        if not de:
            ex.flag(f"{d['filename']}: {f['problem']} — needs a human")
            continue
        if ex.transit.get("eta") and ex.transit["eta"] != de["iso"]:
            ex.flag(f"mail says ETA {ex.transit['eta']} but {d['filename']} line {de['line_no']} "
                    f"says destination ETA {de['iso']}")
            continue
        ex.transit["eta"] = de["iso"]
        ex.evidence["eta"] = (f"attachment:{d['filename']} line {de['line_no']}: "
                              f"\"{de['line']}\" (destination {f['destination']})")


_NEW_PO = re.compile(r"\bnew\s+(?:po|order)\b|\bpurchase\s+order\b|"
                     r"please\s+(?:find|see)\s+(?:the\s+)?attached\s+(?:po|order)\b", re.I)


def _extract_own(email):
    """Our own outgoing mail. Nothing WE say is evidence of a supplier or
    forwarder event — so it is never drafted. It is read only to say which
    supplier and POs it is about, and whether it is a NEW PO (an outgoing PO
    the tracker has never heard of is a data gap a human should close)."""
    parts = _body_parts(email)
    text = "\n".join(t for _, t in parts)
    sid, prof = profiles.detect_supplier(email.get("to", ""))
    if not prof:
        seen = text + " " + " ".join(a.get("text", "") for a in email.get("attachments", []))
        sid, prof = profiles.detect_supplier(seen)
    ex = Extraction(supplier_id=sid, party="own")
    ex.documents = [documents.parse(a, prof) for a in email.get("attachments", [])]
    is_po = (bool(_NEW_PO.search(text))
             or any(d["kind"] == documents.PURCHASE_ORDER for d in ex.documents))
    ex.message_type = "outgoing_po" if is_po else "outgoing"
    if prof:
        labelled = documents._PO_LABEL.sub("PO ", text)
        for norm, prefixed in documents.find_refs(labelled, prof):
            if prefixed and norm not in ex.refs:
                ex.refs.append(norm)
        for d in ex.documents:
            if d["kind"] == documents.PURCHASE_ORDER:
                for r in d["fields"].get("po_refs", []):
                    if r not in ex.refs:
                        ex.refs.append(r)
    if ex.refs:
        ex.line_ref, ex.po_ref = ex.refs[0], ex.refs[0].split("-")[0]
    return ex

