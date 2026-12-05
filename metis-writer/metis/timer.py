"""The confirm ring's silence detector — 'silence = exception'.

An open (unconfirmed) delivery line that has sat past its supplier's confirm SLA
with no acknowledgement is, by definition, an exception. A committed 'confirmed'
event moves the line out of 'open' and stops its clock. Pure function of time +
state, zero judgement — the one ring that is safe to run unattended.
"""
from datetime import date

from . import profiles


def _days(a_iso, b_iso):
    return (date.fromisoformat(a_iso) - date.fromisoformat(b_iso)).days


def confirm_exceptions(store, now):
    """Return open lines whose silence has breached the confirm SLA, worst first.

    Per-supplier calibration decides which ring is even the wedge: a supplier
    whose wedge is the SHIP ring (EXW ready-for-collection) is not judged by
    confirm silence — its clock is booking_exceptions() below.
    """
    out = []
    for ln in store.lines():
        if ln["status"] != "open":
            continue
        prof = profiles.get(ln["supplier_id"]) or {}
        if prof.get("wedge", "confirm") != "confirm":
            continue
        sla = prof.get("confirm_sla_days", 5)
        silent = _days(now, ln["order_date"])
        if silent > sla:
            out.append({
                "ring": "confirm",
                "line_id": ln["line_id"],
                "supplier": prof.get("name", ln["supplier_id"]),
                "po": ln["line_ref"],
                "days_silent": silent,
                "sla": sla,
                "over_by": silent - sla,
            })
    out.sort(key=lambda x: x["days_silent"], reverse=True)
    return out


def booking_exceptions(store, now):
    """The EXW ship ring's silence detector — ready with no booking = exception.

    A committed 'ready_for_collection' starts the clock at ready_date; a
    committed 'booked' (or 'shipped') moves the line out of the state and stops
    it. Pure function of time + state, same contract as confirm_exceptions.
    """
    out = []
    for ln in store.lines():
        if ln["status"] != "ready_for_collection" or not ln["ready_date"]:
            continue
        prof = profiles.get(ln["supplier_id"]) or {}
        sla = prof.get("booking_sla_days", 2)
        silent = _days(now, ln["ready_date"])
        if silent > sla:
            out.append({
                "ring": "booking",
                "line_id": ln["line_id"],
                "supplier": prof.get("name", ln["supplier_id"]),
                "po": ln["line_ref"],
                "days_silent": silent,
                "sla": sla,
                "over_by": silent - sla,
            })
    out.sort(key=lambda x: x["days_silent"], reverse=True)
    return out
