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
"""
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


def run_intake(store, email, now, source_name="email"):
    key, key_kind, digest = msgkey.key_for(email)
    with store.transaction():
        prev = store.intake_record(key)
        if prev is not None:
            if key_kind == "message-id" and msgkey.identity(email) != msgkey.identity(
                    {"sender": prev["sender"], "subject": prev["subject"]}):
                return {"extraction": None, "proposals": [], "unmatched": True, "ignored": False,
                        "duplicate": False, "intake": {"msg_key": key, "key_kind": key_kind},
                        "reason": (f"Message-ID already used by a different mail "
                                   f"(first: '{prev['subject']}' from {prev['sender']}, "
                                   f"read as {prev['first_source']}) — needs a human; "
                                   f"nothing written")}
            if prev["outcome"] in ("drafted", "ignored"):
                store.touch_intake(key, source_name, now)
                return _already_read(store, email, prev, key_kind)
            # outcome 'human': fall through and try again with today's data
        res = _run(store, email, now, source_name, key)
        outcome = ("drafted" if res["proposals"] else
                   "ignored" if res.get("ignored") else "human")
        store.save_intake({"msg_key": key, "key_kind": key_kind, "content_sha": digest,
                           "sender": email.get("sender"), "subject": email.get("subject"),
                           "sent_at": email.get("date"), "source": source_name,
                           "outcome": outcome, "reason": res.get("reason"),
                           "event_ids": res["proposals"]}, now)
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


def _run(store, email, now, source_name, msg_key):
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

