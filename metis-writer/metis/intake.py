"""The pipeline: email -> extraction -> DRAFT event proposal.

It NEVER commits, and — after the red-team pass — it now ENFORCES the honesty
contract before it proposes. It routes to a human (never a silent bad write)
whenever:
  - the extractor flagged it (ambiguous/conflicting date, multiple refs,
    unknown supplier, cancellation, no message_type)
  - overall confidence is below CONFIDENCE_FLOOR
  - a specific line_ref matches no known line (no silent fall-back to a sibling)
  - a bare PO ref matches more than one line (ambiguous — human disambiguates)
    ...unless the supplier only ever names POs (profile ref_level="po") and
    a packing list's item rows say WHICH lines (gap #3), or the message is a
    whole-PO confirmation / date change

One mail may now propose SEVERAL drafts (several POs, or several lines of one
PO). Resolution is all-or-nothing: every target line is resolved before any
draft is written, so a mail is either fully drafted or fully handed to a human
— never half-applied.

Idempotent by MESSAGE, not by file (msgkey.py). Every reading is recorded in
intake_log in the same transaction as its drafts:
  - a message already drafted or ignored is never processed again: reading it
    again (renamed, moved, after a restart, as .msg instead of .eml) returns
    the first result — the same event ids, with their current states — and
    writes nothing. A draft that was approved, rejected or undone stays that
    way; a re-read can't reopen it.
  - a message that went to a human (unknown PO, no profile, ambiguity) is
    read again on the next import, so once the missing data is added it can
    draft. Each attempt is counted.
  - a NEW message — same subject, same PO, different Message-ID or content —
    is a new message and is processed normally.
  - two imports racing each other serialise on the database write lock; a
    crash mid-way rolls back the drafts and the ledger row together.

When "same message?" cannot be answered by the key alone, the mail is HELD
for a human, never silently merged and never drafted again (Codex acceptance
rounds 2 and 3):
  - a Message-ID that comes back with different business facts (it was
    "ready", now "shipped 24/09"; qty 8 is now 80; another item on the
    packing slip), or with a different sender / subject: recorded under its
    own ledger row (`<key>#conflict:…`, `<key>#reuse:…`);
  - a mail with the same sender, subject and sending minute as one already
    read under another key (the .eml and .msg exports, an ID-less and an ID'd
    export, two ID-less mails seconds apart with one text). Two mails whose
    sending SECONDS differ and whose facts differ are two messages;
  - a database written before message keys existed: an earlier event of the
    same kind and equivalent payload on the line (a status step — ready,
    shipped, booked — whatever its payload). A file name is never evidence.
A hold is sticky: reading the mail again returns the hold, counted, until a
person runs `metis release <key> --as new|same`. A ledger written by an
earlier version is found under the key that version used (msgkey.legacy_keys).
"""

import json
import re

from . import documents, msgkey, profiles
from . import extract as _extract

CONFIDENCE_FLOOR = 0.6

# only these types map to a writer action; cancellation / invoice -> human
KIND_FOR_TYPE = {
    "confirmation": "confirmed",
    "reschedule": "date_change",
    "ready_notice": "ready_for_collection",   # EXW wedge: ready -> booking clock starts
    "shipment_notice": "shipped",
    # forwarder (gap #4)
    "booking_confirmation": "booked",
    "transit_update": "transit_update",
}

# a forwarder speaks about a SHIPMENT: its event lands only on lines already in
# the shipping pipeline — never on a line the supplier has not said is ready
FWD_FROM_STATUS = {
    "booked": ("ready_for_collection", "booked"),
    "shipped": ("ready_for_collection", "booked", "in_transit"),
    "transit_update": ("booked", "in_transit"),
}


def _human(reason):
    return {"extraction": None, "proposals": [], "unmatched": True, "reason": reason}


def _facts(ex, v=2):
    """The business facts a reading produced: what a reused Message-ID, or a mail
    that looks like one already read, is compared on. v2 (round 3) adds what a
    line would receive: quantity, line, and every document item row (item, qty, PO).
    An attachment with no item rows (a logo, a slip without a table) is not a fact."""
    if ex is None:
        return None
    f = {"party": ex.party, "type": ex.message_type, "refs": sorted(ex.refs),
         "date": ex.promised_date, "transit": ex.transit,
         "deliveries": {k: sorted(v) for k, v in ex.deliveries.items()}}
    if v >= 2:
        f.update({"v": 2, "qty": ex.qty, "line": ex.line_ref,
                  "rows": sorted(json.dumps([d["kind"], row], sort_keys=True) for d in ex.documents
                                 for row in d.get("fields", {}).get("lines", []))})
    return json.dumps(f, sort_keys=True)


def _same_facts(ex, stored):
    """Compare with what was stored, in the shape it was stored in."""
    if stored is None:
        return False          # read before facts were recorded: cannot tell -> a human decides
    v = json.loads(stored).get("v", 1)
    if v < 2:
        return False          # v1 recorded no quantity, line or item rows: cannot confirm (round 4)
    return _facts(ex, v) == stored


def _record(email, key, key_kind, digest, source_name, res, outcome=None):
    return {"msg_key": key, "key_kind": key_kind, "content_sha": digest,
            "sender": email.get("sender"), "subject": email.get("subject"),
            "sent_at": email.get("sent") or email.get("date"), "source": source_name,
            "outcome": outcome or ("drafted" if res["proposals"] else
                                   "ignored" if res.get("ignored") else "human"),
            "reason": res.get("reason"), "event_ids": res["proposals"],
            "facts": _facts(res.get("extraction"))}


def _states(store, ids):
    return ", ".join(f"#{i} {store.event(i)['state']}" for i in ids) or "no drafts"


def _held(store, email, now, source_name, key, key_kind, digest, ex, reason):
    """Record an identity hold under its own ledger row and return it. A hold is
    sticky: reading the same mail again returns the hold (counted), never a
    draft, until a human runs `metis release` on it. Nothing is written."""
    res = {"extraction": ex, "proposals": [], "unmatched": True, "ignored": False, "reason": reason}
    prev = store.intake_record(key)
    if prev is None:
        store.save_intake(_record(email, key, key_kind, digest, source_name, res, "held"), now)
    else:
        store.touch_intake(key, source_name, now)
    res["duplicate"] = False
    res["held"] = True
    res["intake"] = {"msg_key": key, "key_kind": key_kind,
                     "attempt": (prev["attempts"] + 1) if prev else 1, "retry_of_human": False}
    return res


def live_reason(store, text):
    """A stored reason names drafts as they were ("#1 draft"); show each as it is now."""
    def now_state(m):
        ev = store.event(int(m.group(1)))
        return f"#{m.group(1)} {ev['state'] if ev else m.group(2)}"
    return re.sub(r"#(\d+) (draft|approved|rejected|reversed|superseded)\b", now_state, text or "")


def _still_held(store, email, now, source_name, rec, key_kind):
    store.touch_intake(rec["msg_key"], source_name, now)
    rec = {**rec, "reason": live_reason(store, rec["reason"])}
    return {"extraction": _extract.extract(email), "proposals": [], "unmatched": True, "ignored": False,
            "duplicate": False, "held": True,
            "reason": (f"still held for a human (first held {rec['first_seen']}): "
                       f"{(rec['reason'] or '').removesuffix('; nothing written')} — release it with "
                       f"`metis release {rec['msg_key']} --as new|same`; nothing written"),
            "intake": {"msg_key": rec["msg_key"], "key_kind": key_kind,
                       "attempt": rec["attempts"] + 1, "retry_of_human": False}}


_IDENTITY_REASON = re.compile(r"same sender with the same subject|Message-ID already used|same Message-ID as|"
                              r"may already have been read|Message-ID differing only|probably the same mail")


def _identity_human(rec):
    """A row an earlier version left 'human' for an IDENTITY question (is this the mail
    already read?). Retrying it would draft again; it becomes a hold instead (round 4)."""
    return rec["outcome"] == "human" and bool(_IDENTITY_REASON.search(rec.get("reason") or ""))


def _answer(store, email, now, source_name, rec, key_kind, digest):
    """Answer from a ledger row that is this mail (same key, or same content under another key)."""
    if _identity_human(rec):
        store.hold_intake(rec["msg_key"], now)
        rec = store.intake_record(rec["msg_key"])
    if rec["outcome"] == "held":
        return _still_held(store, email, now, source_name, rec, key_kind)
    if rec["outcome"] in ("drafted", "ignored"):
        store.touch_intake(rec["msg_key"], source_name, now)
        return _already_read(store, email, rec, key_kind)
    return _process(store, email, now, source_name, rec["msg_key"], key_kind, digest, rec)


def _same_content(store, forms, key, key_kind, own_only):
    """A row of these very bytes under ANOTHER key — the mail exported without its Message-ID,
    a conflict / reused-ID row of this key, a key an earlier version gave it. Its decision stands.
    With `own_only` (this key already has a row) only this key's own conflict / reuse rows count.
    Two different Message-IDs are two messages even with the same text: that is left to the
    near-duplicate check, which asks a human."""
    base = key.split("#")[0]
    for r in store.intake_records():
        if r["msg_key"] == key or r["content_sha"] not in forms:
            continue
        if own_only and r["msg_key"].split("#")[0] != base:
            continue
        if (key_kind == "message-id" and r["key_kind"] == "message-id"
                and r["msg_key"].split("#")[0] != base):
            continue
        return r
    return None


def _minute(sent):
    return (sent or "")[:16]


def _near_duplicate(store, email, key, key_kind, ex):
    """A mail already read under another key with the same sender, subject and
    sending minute: probably the same message in another rendering or export.
    Not a near duplicate when:
      - both carry Message-IDs that differ beyond letter case (two messages);
      - both carry the sending second, the seconds differ AND the facts differ
        (a real follow-up a minute later).
    Otherwise a human links it — including a mail with a Message-ID whose twin
    was read without one, and two ID-less mails seconds apart with one text."""
    sent = email.get("sent")
    if not sent:
        return None
    me = msgkey.identity(email)
    for r in store.intake_records():
        if (r["msg_key"] == key or "#" in r["msg_key"] or _minute(r["sent_at"]) != _minute(sent)
                or msgkey.identity({"sender": r["sender"], "subject": r["subject"]}) != me):
            continue
        if (key_kind == "message-id" and r["key_kind"] == "message-id"
                and r["msg_key"].lower() != key.lower()):
            continue
        seconds = len(sent) > 17 and len(r["sent_at"] or "") > 17
        if seconds and sent != r["sent_at"] and not _same_facts(ex, r["facts"]):
            continue
        return r
    return None


def _find_prev(store, email, key):
    """The ledger row for this message — under today's key or, after an upgrade,
    under the key an earlier version gave it."""
    prev = store.intake_record(key)
    if prev is not None:
        return prev
    for old in msgkey.legacy_keys(email):
        if old != key:
            prev = store.intake_record(old)
            if prev is not None:
                return prev
    if key.startswith("mid:"):
        # "mid:Case93@FIXTURE.EXAMPLE" written before domains were case-folded (round 4)
        for r in store.intake_records():
            if (r["key_kind"] == "message-id" and "#" not in r["msg_key"]
                    and "mid:" + (msgkey.normalise_message_id(r["msg_key"][4:]) or "") == key):
                return r
    return None


def run_intake(store, email, now, source_name="email"):
    key, key_kind, digest = msgkey.key_for(email)
    forms = msgkey.digest_forms(email)
    with store.transaction():
        prev = _find_prev(store, email, key)
        if prev is None or prev["content_sha"] not in forms:
            # these bytes already have a row under another key (an ID-less export of a held
            # mail, a conflict / reused-ID row, a key from an earlier version): answer from it
            same = _same_content(store, forms, prev["msg_key"] if prev else key, key_kind, prev is not None)
            if same is not None:
                return _answer(store, email, now, source_name, same, key_kind, digest)

        if prev is None:
            ex = _extract.extract(email)
            twin = _near_duplicate(store, email, key, key_kind, ex)
            if twin is not None:
                return _held(store, email, now, source_name, key, key_kind, digest, ex,
                             ("a Message-ID differing only in letter case, and " if key_kind == "message-id"
                              and twin["msg_key"].lower() == key.lower() else "") +
                             f"a mail from the same sender with the same subject, sent the same minute "
                             f"({email.get('sent')}), was already read as {twin['first_source']} "
                             f"({twin['outcome']}; its drafts: {_states(store, twin['event_ids'])}) — "
                             f"probably the same mail in another format or export; a human links or "
                             f"releases it; nothing written")
            return _process(store, email, now, source_name, key, key_kind, digest, None)

        if prev["outcome"] == "held" or _identity_human(prev):
            return _answer(store, email, now, source_name, prev, key_kind, digest)
        if key_kind == "message-id" and msgkey.identity(email) != msgkey.identity(
                {"sender": prev["sender"], "subject": prev["subject"]}):
            return _held(store, email, now, source_name, f"{key}#reuse:{digest[:16]}", key_kind, digest,
                         _extract.extract(email),
                         f"Message-ID already used by a different mail (first: '{prev['subject']}' from "
                         f"{prev['sender']}, read as {prev['first_source']}) — needs a human; nothing written")
        if prev["content_sha"] not in forms:
            # the bytes differ: another rendering of the same mail, or the ID reused with new facts?
            ex = _extract.extract(email)
            if not _same_facts(ex, prev["facts"]):
                why = ("it was read before this version recorded what a mail said, so the two cannot be "
                       "compared" if prev["facts"] is None else
                       "it was read by an earlier version that did not record quantities or item rows, so "
                       "the two cannot be fully compared" if json.loads(prev["facts"]).get("v", 1) < 2 else
                       "but it says something different now")
                return _held(store, email, now, source_name, f"{key}#conflict:{digest[:16]}", key_kind,
                             digest, ex,
                             f"same Message-ID as the mail first read as {prev['first_source']} "
                             f"({prev['first_seen']}, {prev['outcome']}; its drafts: "
                             f"{_states(store, prev['event_ids'])}), {why} — a human decides which is "
                             f"right; nothing written")
        if prev["outcome"] in ("drafted", "ignored"):
            store.touch_intake(prev["msg_key"], source_name, now)
            return _already_read(store, email, prev, key_kind)
        # outcome 'human' (missing order / profile): the same mail, tried again with today's data
        return _process(store, email, now, source_name, prev["msg_key"], key_kind, digest, prev)


def _process(store, email, now, source_name, key, key_kind, digest, prev):
    # a human released this mail as a NEW message: the identity questions are answered
    released = bool(prev and (prev.get("reason") or "").startswith("released by a human as a new message"))
    res = _run(store, email, now, source_name, key, released)
    store.save_intake(_record(email, key, key_kind, digest, source_name, res,
                              "held" if res.get("hold") else None), now)
    if res.get("hold"):
        res["held"] = True
    res["duplicate"] = False
    res["intake"] = {"msg_key": key, "key_kind": key_kind,
                     "attempt": (prev["attempts"] + 1) if prev else 1,
                     "retry_of_human": prev is not None}
    return res


def _already_read(store, email, prev, key_kind):
    events = []
    for eid in prev["event_ids"]:
        ev = store.event(eid)
        events.append({"event_id": eid, "line_id": ev["line_id"], "kind": ev["kind"],
                       "state": ev["state"]})
    where = f"first read {prev['first_seen']} as {prev['first_source']}"
    if prev["outcome"] == "drafted":
        states = ", ".join(f"#{e['event_id']} {e['state']}" for e in events)
        reason = f"already read ({where}) — its drafts: {states}; nothing written again"
    else:
        reason = f"already read ({where}) — {prev['reason']}"
    return {"extraction": _extract.extract(email), "proposals": list(prev["event_ids"]),
            "events": events, "unmatched": False, "ignored": prev["outcome"] == "ignored",
            "duplicate": True, "reason": reason,
            "intake": {"msg_key": prev["msg_key"], "key_kind": key_kind,
                       "attempt": prev["attempts"] + 1, "first": where}}


def _run(store, email, now, source_name, msg_key, released=False):
    ex = _extract.extract(email)
    base = {"extraction": ex, "proposals": [], "unmatched": False, "reason": None,
            "ignored": False}

    # gap #4: our own mail is never evidence of an event; a forwarder quote is
    # not a booking (the booking ring keeps counting until one is confirmed)
    if ex.party == "own":
        return _own_mail(store, ex, base)
    if ex.party == "forwarder" and not ex.needs_human and ex.message_type == "quote":
        return {**base, "ignored": True,
                "reason": "forwarder quote — nothing to write; the booking clock keeps "
                          "running until a booking is confirmed"}

    if ex.needs_human:
        return {**base, "unmatched": True, "reason": "; ".join(ex.reasons)}
    if not ex.po_ref:
        return {**base, "unmatched": True, "reason": "no PO reference extracted — needs a human"}

    kind = KIND_FOR_TYPE.get(ex.message_type)
    if kind is None:
        if ex.message_type == "invoice":
            docs = ", ".join(f"{d['filename']} ({d['kind']})" for d in ex.documents) or "none attached"
            return {**base, "unmatched": True,
                    "reason": (f"invoice / shipping documents only — documents never change a delivery "
                               f"date, so nothing is written (documents: {docs}) — a human files them")}
        return {**base, "unmatched": True,
                "reason": f"'{ex.message_type}' has no automatic writer action — needs a human"}

    # a ready notice legitimately may carry NO date — the event date is simply
    # the day the mail arrived. Don't let the zero date-confidence sink it;
    # every other zero (ref, supplier, type) still blocks as before.
    conf = dict(ex.confidence)
    if kind == "ready_for_collection" and not ex.promised_date:
        conf.pop("date", None)
    if ex.party == "forwarder":
        conf.pop("date", None)       # forwarder dates are labelled, checked in extract
    floor_conf = min(conf.values()) if conf else 0.0
    if floor_conf < CONFIDENCE_FLOOR:
        if conf.get("date") == 0.0 and min(v for k, v in conf.items() if k != "date") >= CONFIDENCE_FLOOR:
            why = ("it gives a lead time, not a date" if ex.lead_time_only else
                   "it states no ship / ready / delivery date")
            if ex.requested:
                why += (f"; {ex.requested[0]['raw']} is our requested date quoted back, "
                        f"not their promise")
            return {**base, "unmatched": True,
                    "reason": f"nothing to write for {kind.replace('_', ' ')}: {why} — needs a human"}
        return {**base, "unmatched": True,
                "reason": f"confidence {floor_conf} below floor {CONFIDENCE_FLOOR} — needs a human"}

    targets, reason = _resolve_targets(store, ex, kind)
    if reason:
        return {**base, "unmatched": True, "reason": reason}

    payload = {}
    if ex.promised_date:
        payload["promised_date"] = ex.promised_date
    if kind == "ready_for_collection":
        # the booking clock starts at the stated ready date, else at receipt day
        payload = {"ready_date": ex.promised_date or now}
    if kind == "shipped" and ex.party == "supplier":
        # the supplier's "shipped on <date>" is a departure date, not a delivery promise
        payload = {"etd": ex.promised_date} if ex.promised_date else {}
    if ex.party == "forwarder":
        payload = {k: v for k, v in ex.transit.items()
                   if k in ("etd", "eta") or (kind == "booked" and k in ("pickup_date", "booking_ref"))}
        if kind == "transit_update" and not (payload.get("etd") or payload.get("eta")):
            return {**base, "unmatched": True,
                    "reason": "forwarder transit update with no readable ETD/ETA — needs a human"}

    provenance = {
        "source": source_name,
        "message_key": msg_key,
        "extractor": "regex-v0",
        "party": ex.party if ex.party == "supplier" else f"forwarder:{ex.forwarder_id}",
        "message_type": ex.message_type,
        "raw_ref": ex.line_ref,
        "raw_date_source": ex.evidence.get("date"),
        # where a forwarder's ETA came from: the mail, or a notice's own line
        "eta_source": ex.evidence.get("eta"),
        # only the newest message is read; the size of what was left unread
        "thread": ex.evidence.get("thread"),
        "observed_qty": ex.qty,          # recorded, NOT written to state
        # typed attachments (packing list lines/weights, invoice terms/due
        # date, COC lots/expiry): observed facts for the receipt/invoice ring,
        # NOT written to state
        "documents": [d for d in ex.documents if d["kind"] != "other"],
        "confidence": ex.confidence,
        # the buyer's requested dates the supplier quoted back: observed, never written
        "buyer_requested_dates": ex.requested,
        # the floor actually applied (a ready notice's absent date excluded)
        "min_confidence": floor_conf,
    }
    if len(targets) > 1:
        provenance["batch"] = {"refs": ex.refs, "lines": [ln["line_id"] for ln, _ in targets]}
    legacy = [] if released else _legacy_twins(store, targets, kind, payload, source_name)
    if legacy:
        return {**base, "unmatched": True, "hold": True,
                "reason": ("this mail may already have been read before this version recorded message "
                           "keys: " + "; ".join(legacy) + " — a human links it to that decision or "
                           "discards it; nothing written")}
    for line, extra in targets:
        dl = ex.deliveries.get(line["po_ref"]) or ex.deliveries.get(line["line_ref"])
        if dl:
            extra = {**extra, "delivery_refs": dl}       # the supplier's own batch numbers
        open_drafts = store.pending_drafts(line["line_id"])
        if open_drafts:
            # another message already has a draft waiting on this line: the
            # reviewer should see both side by side, not approve blind
            extra = {**extra, "pending_drafts_on_line": open_drafts}
        event_id = store.propose(line["line_id"], kind, payload, {**provenance, **extra}, now)
        base["proposals"].append(event_id)
    return base


# status steps: the same goods are not made ready / shipped / booked twice. An old reading of
# a step may be a different step today (round 4: "ready to be shipped" was once read as shipped).
_STEPS = ("ready_for_collection", "shipped", "booked")


def _legacy_twins(store, targets, kind, payload, source_name):
    """Events written before message keys existed (no message_key in their
    provenance) that may be this mail's earlier reading: same kind on the same
    line and an equivalent payload — or, for a status step (ready, shipped,
    booked), any earlier one, since the same step does not happen twice. A
    file name is never evidence (round 3: a new mail exported under an old
    name is a new mail). In a database written by this version a new message
    is told apart by its key, never by its wording."""
    out = []
    for line, _ in targets:
        for ev in store.events(line["line_id"]):
            if ev["kind"] != kind and not (kind in _STEPS and ev["kind"] in _STEPS):
                continue
            prov = json.loads(ev["provenance"] or "{}")
            if "message_key" in prov or prov.get("source") in (None, "unit"):
                continue
            old = json.loads(ev["payload"] or "{}")
            if kind == "shipped" and "promised_date" in old and "etd" not in old:
                old = {"etd": old["promised_date"]}      # how a9514df recorded "shipped on <date>"
            if old == payload or (kind in _STEPS and ev["kind"] in _STEPS):
                out.append(f"event #{ev['event_id']} on {line['line_id']} ({ev['state']}, "
                           f"{ev['kind']} {json.dumps(old, sort_keys=True)}, read from {prov.get('source')})")
    return out


def _doc_items(ex, po):
    """(filename, [item rows]) of the first shipping document that lists item
    rows for this PO — packing list preferred over invoice, never merged (the
    same rows would count twice). A row with no PO of its own belongs to po
    only when the document, or failing that the mail, is about this PO alone."""
    for kind in (documents.PACKING_LIST, documents.INVOICE):
        for d in ex.documents:
            if d["kind"] != kind:
                continue
            doc_pos = d["fields"].get("po_refs", [])
            rows = []
            for row in d["fields"].get("lines", []):
                owner = row.get("po")
                if owner is None:
                    owner = (doc_pos[0] if len(doc_pos) == 1
                             else ex.refs[0] if not doc_pos and len(ex.refs) == 1 else None)
                if owner == po:
                    rows.append(row)
            if rows:
                return d["filename"], rows
    return None, []


def _resolve_targets(store, ex, kind):
    """[(line, provenance extras)] for every line this mail speaks about, or
    (None, reason) — nothing partial."""
    prof = profiles.get(ex.supplier_id) or {}
    if ex.party == "forwarder":
        return _forwarder_targets(store, ex, kind)
    targets = []
    for full in ex.refs:
        po = full.split("-")[0]
        if prof.get("ref_level", "line") != "po" or full != po:
            line, reason = store.match_line(po, full)
            if not line:
                return None, reason
            targets.append((line, {}))
            continue
        lines = store.lines_for_po(po)
        if not lines:
            return None, f"{po} matches no known delivery line — needs a human"
        if len(lines) == 1:
            targets.append((lines[0], {}))
            continue
        fname, rows = _doc_items(ex, po)
        if rows:
            by_item = {ln.get("item_code"): ln for ln in lines if ln.get("item_code")}
            hit = {}
            for row in rows:
                ln = by_item.get(row["item"])
                if ln is None:
                    return None, f"{fname} lists item {row['item']}, which is not on PO {po} — needs a human"
                if ln["line_id"] in hit:
                    return None, f"{fname} lists item {row['item']} twice for PO {po} — needs a human"
                hit[ln["line_id"]] = (ln, {"observed_line_qty": row["qty"], "observed_uom": row["uom"],
                                           "lines_from": fname})
            left = [ln["line_id"] for ln in lines if ln["line_id"] not in hit]
            for ln, extra in hit.values():
                # the lines the document does NOT list are left alone: a
                # partial shipment, recorded so the reviewer sees it
                targets.append((ln, {**extra, "po_lines_not_in_document": left} if left else extra))
        elif kind in ("confirmed", "date_change"):
            # a confirmation of "order 7410355" is a statement about the whole PO
            for ln in lines:
                targets.append((ln, {"applies_to": f"whole PO {po} ({len(lines)} lines) — the mail names the PO only"}))
        else:
            return None, (f"{po} covers {len(lines)} lines and no packing list says which are "
                          f"{kind.replace('_', ' ')} — needs a human")
    seen, unique = set(), []
    for ln, extra in targets:
        if ln["line_id"] not in seen:
            seen.add(ln["line_id"])
            unique.append((ln, extra))
    return unique, None


def _forwarder_targets(store, ex, kind):
    allowed = FWD_FROM_STATUS[kind]
    targets = []
    for full in ex.refs:
        po = full.split("-")[0]
        if full != po:
            line, reason = store.match_line(po, full)
            if not line:
                return None, reason
            lines = [line]
        else:
            lines = store.lines_for_po(po)
            if not lines:
                return None, f"{po} matches no known delivery line — needs a human"
        moving = [ln for ln in lines if ln["status"] in allowed]
        if not moving:
            states = ", ".join(sorted({ln["status"] for ln in lines}))
            return None, (f"forwarder says {kind.replace('_', ' ')} for {po}, but none of its lines "
                          f"is {' / '.join(allowed)} (they are: {states}) — record the supplier's "
                          f"ready notice first, or a human decides")
        rest = [ln["line_id"] for ln in lines if ln not in moving]
        for ln in moving:
            targets.append((ln, {"po_lines_not_in_shipment": rest} if rest else {}))
    return targets, None


def _own_mail(store, ex, base):
    if ex.message_type == "outgoing_po":
        missing = [r for r in ex.refs if not store.lines_for_po(r.split("-")[0])]
        if missing:
            return {**base, "unmatched": True,
                    "reason": f"our outgoing PO {', '.join(missing)} is not in the tracker — "
                              f"a human should add it"}
    about = f" about {', '.join(ex.refs)}" if ex.refs else ""
    to = f" to {ex.supplier_id}" if ex.supplier_id else ""
    return {**base, "ignored": True,
            "reason": f"our own outgoing mail{to}{about} — nothing we say is a supplier or "
                      f"forwarder event, so nothing is written"}

