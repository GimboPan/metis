"""Metis Writer CLI — run the one ring by hand tonight.

  python -m metis.cli init
  python -m metis.cli intake samples/sample_confirmation.eml --now 2026-06-30
  python -m metis.cli intake some-mail.eml     # or .msg; now = its sent date
  python -m metis.cli drafts
  python -m metis.cli show 1
  python -m metis.cli approve 1 --by Gimbo --now 2026-06-30
  python -m metis.cli exceptions --now 2026-06-30
  python -m metis.cli lines
  python -m metis.cli undo 1 --now 2026-06-30
  python -m metis.cli log CAS-041873-1
  python -m metis.cli inbox                    # every message read, and what became of it

`--now` is explicit so every run is reproducible. In real use, pass today.
"""
import argparse
import json
import os
import sys

from . import seed, intake, timer
from .store import Store
from .emailfmt import parse_file

# METIS_DB keeps a real run's database apart from the demo one (both git-ignored under data/)
DB = os.environ.get("METIS_DB") or os.path.join(os.path.dirname(os.path.dirname(__file__)), "data", "metis.db")
TODAY = "2026-06-30"   # pinned default so the demo is deterministic


def _store():
    if not os.path.exists(DB):
        sys.exit("no database — run `python -m metis.cli init` first")
    return Store(DB)


def cmd_init(a):
    os.makedirs(os.path.dirname(os.path.abspath(DB)), exist_ok=True)
    if os.path.exists(DB):
        os.remove(DB)
    if getattr(a, "empty", False):
        st = Store(DB)
        st.init_schema()
        print(f"empty database -> {DB}  (add your lines with `add-line`)")
        return
    st = seed.build(DB)
    print(f"seeded {len(st.lines())} delivery lines -> {DB}")
    cmd_lines(a, st)


def cmd_add_line(a):
    """One delivery line of a real PO, for a local run. The supplier must be a profile
    (a codename one, or yours in the local profiles file)."""
    from . import profiles
    if not profiles.get(a.supplier):
        raise ValueError(f"no supplier profile '{a.supplier}' — add it to {profiles._local_path()}")
    st = _store()
    with st.transaction():
        st.add_line(a.line_id, a.supplier, a.po_ref, a.line_ref or a.po_ref, a.desc, a.qty,
                    a.order_date, a.item_code)
    print(f"added {a.line_id}: {a.supplier} PO {a.po_ref} / {a.line_ref or a.po_ref}, qty {a.qty}, "
          f"ordered {a.order_date}")


def _doc_summary(d):
    """one line of the typed fields a human would check first (observed only)."""
    f = d["fields"]
    bits = []
    if f.get("po_refs"):
        bits.append("PO " + "/".join(f["po_refs"]))
    if f.get("doc_no"):
        bits.append(f"no {f['doc_no']}")
    for ln in f.get("lines", [])[:3]:
        bits.append(f"{ln['item']} {ln['qty']} {ln['uom']}")
    if f.get("gross_kg") is not None:
        bits.append(f"{f['gross_kg']} kg")
    if f.get("total") is not None:
        bits.append(f"{f.get('currency') or ''} {f['total']}".strip())
    if f.get("destination") or f.get("legs"):
        bits.append(f"{len(f.get('legs', []))} legs, destination {f.get('destination') or '?'}")
        de = f.get("destination_eta")
        bits.append(f"destination ETA {de['iso']} (line {de['line_no']})" if de else f"no ETA taken: {f.get('problem')}")
    if f.get("terms_days"):
        bits.append(f"net {f['terms_days']}")
    for k in ("invoice_date", "due_date"):
        if f.get(k):
            bits.append(f"{k.split('_')[0]} {f[k]['iso'] or f[k]['raw'] + '?'}")
    for lot in f.get("lots", [])[:2]:
        exp = lot["expiry"]
        bits.append(f"lot {lot['lot']}" + (f" exp {exp['iso'] or exp['raw'] + '?'}" if exp else ""))
    return ("  [" + "; ".join(bits) + "]") if bits else ""


def cmd_intake(a):
    st = _store()
    email = parse_file(a.file)
    # explicit --now wins; else the mail's own sent date; else the pinned demo day
    now = a.now or email.get("date") or TODAY
    res = intake.run_intake(st, email, now, source_name=os.path.basename(a.file))
    ex = res["extraction"]
    print(f"\n  read: {os.path.basename(a.file)}  (now={now})")
    print(f"  from={email.get('sender') or '-'}  sent={email.get('date') or '-'}")
    print(f"  subject={email.get('subject') or '-'}")
    if email.get("attachments"):
        print("  attachments: " + ", ".join(
            f"{x['filename']}{'' if x.get('text') else ' (not read)'}" for x in email["attachments"]))
    if ex is not None:
        if ex.party != "supplier":
            print(f"  party={ex.party}{':' + ex.forwarder_id if ex.forwarder_id else ''}"
                  + (f"  transit={ex.transit}" if ex.transit else ""))
        print(f"  supplier={ex.supplier_id}  type={ex.message_type}  "
              f"ref={'+'.join(ex.refs) or ex.line_ref}  date={ex.promised_date}  qty={ex.qty}")
        th = ex.evidence.get("thread") or {}
        if th.get("quoted_history_not_read"):
            print(f"  read the newest message only ({th['newest_message_chars']:,} chars); "
                  f"quoted history not read: {th['quoted_history_not_read']:,} chars")
        if ex.evidence.get("eta"):
            print(f"  eta from: {ex.evidence['eta']}")
        for d in ex.documents:
            print(f"  doc: {d['filename']} -> {d['kind']}"
                  + ("" if d["read"] else " (not read)")
                  + (f" ({d['read_note']})" if d.get("read_note") else "") + _doc_summary(d))
        if ex.party != "own":
            print(f"  min confidence: {ex.min_confidence}")
        for r in ex.reasons:
            print(f"    flag: {r}")
    if res.get("duplicate"):
        print(f"\n  >> ALREADY READ — {res['reason']}")
        for e in res.get("events", []):
            print(f"     #{e['event_id']} {e['kind']} on {e['line_id']}: {e['state']}")
        print("     (same message: renamed, moved or re-exported files are recognised.)\n")
        return
    if res.get("ignored"):
        print(f"\n  >> NOTHING TO WRITE — {res['reason']}\n")
        return
    if res["unmatched"]:
        print(f"\n  >> NOT WRITTEN — {res['reason']}")
        if res.get("held"):
            print(f"     (held: which message this is needs a person. Re-importing changes nothing until\n"
                  f"      `metis release {res['intake']['msg_key']} --as new|same`.)\n")
        else:
            print("     (nothing auto-commits; a human decides. It is listed in `inbox`;\n"
                  "      importing it again after fixing the data retries it.)\n")
        return
    for eid in res["proposals"]:
        ev = st.event(eid)
        print(f"\n  >> DRAFT #{eid} proposed (state={ev['state']}): "
              f"{ev['kind']} on {ev['line_id']}  payload={ev['payload']}")
    print("     review with `drafts`, then `approve <id>` or `reject <id>`.\n")


def cmd_drafts(a):
    st = _store()
    d = st.events(state="draft")
    if not d:
        print("no pending drafts.")
        return
    print(f"{'#':>3}  {'line':14} {'kind':11} {'conf':>5}  payload")
    for ev in d:
        prov = json.loads(ev["provenance"])
        print(f"{ev['event_id']:>3}  {ev['line_id']:14} {ev['kind']:11} "
              f"{prov.get('min_confidence',''):>5}  {ev['payload']}")


def cmd_show(a):
    st = _store()
    ev = st.event(a.id)
    if not ev:
        sys.exit(f"no event {a.id}")
    print(json.dumps({**ev, "payload": json.loads(ev["payload"]),
                      "provenance": json.loads(ev["provenance"])},
                     indent=2, ensure_ascii=False))


def cmd_approve(a):
    st = _store()
    ln = st.approve(a.id, a.by, a.now)
    print(f"committed #{a.id} by {a.by}.  {ln['line_id']} -> "
          f"status={ln['status']} promised={ln['promised_date']}")


def cmd_reject(a):
    st = _store()
    st.reject(a.id, a.reason or "", a.now)
    print(f"rejected #{a.id}.")


def cmd_undo(a):
    st = _store()
    ln = st.undo(a.id, a.now)
    print(f"reversed #{a.id}.  {ln['line_id']} -> "
          f"status={ln['status']} promised={ln['promised_date']}")


def cmd_release(a):
    """A held mail (identity unclear) waits for a person: --as new reads it as its
    own message on the next import; --as same files it as the mail already read."""
    st = _store()
    with st.transaction():
        n = st.release_intake(a.key, "human" if a.as_ == "new" else "ignored",
                              (f"released by a human as a new message: {a.note}" if a.as_ == "new" else
                               f"linked by a human to the mail already read: {a.note}"), a.now)
    if not n:
        raise ValueError(f"no held mail with key {a.key} (see `metis inbox --outcome held`)")
    print(f"released {a.key} as {a.as_}." + (" Import the file again to read it." if a.as_ == "new" else ""))


def cmd_lines(a, st=None):
    st = st or _store()
    print(f"{'line':14} {'sup':8} {'status':20} {'ordered':11} {'promised':11} {'eta':11} desc")
    for ln in st.lines():
        print(f"{ln['line_id']:14} {ln['supplier_id']:8} {ln['status']:20} "
              f"{ln['order_date']:11} {str(ln['promised_date'] or '-'):11} "
              f"{str(ln.get('eta') or '-'):11} {ln['description']}")


def cmd_exceptions(a):
    st = _store()
    ex = timer.confirm_exceptions(st, a.now) + timer.booking_exceptions(st, a.now)
    if not ex:
        print("no silence exceptions. every line is within its ring's SLA.")
        return
    print(f"SILENCE = EXCEPTION  (as at {a.now})")
    print(f"{'ring':8} {'line':14} {'supplier':18} {'silent':>7} {'sla':>4} {'over':>5}")
    for e in ex:
        print(f"{e['ring']:8} {e['po']:14} {e['supplier']:18} {e['days_silent']:>5}d "
              f"{e['sla']:>4} {e['over_by']:>4}d")


def cmd_log(a):
    st = _store()
    evs = st.events(line_id=a.line_id)
    if not evs:
        print("no events for that line.")
        return
    print(f"audit trail for {a.line_id}:")
    for ev in evs:
        prov = json.loads(ev["provenance"])
        tail = (f"by {ev['approver']}" if ev["approver"] else
                (f"reason={ev['reject_reason']}" if ev["reject_reason"] else ""))
        print(f"  #{ev['event_id']} {ev['kind']:11} {ev['state']:9} "
              f"src={prov.get('source','-')} @{ev['created_at']} {tail}")


def cmd_inbox(a):
    st = _store()
    recs = st.intake_records(a.outcome)
    if not recs:
        print("no messages read yet." if not a.outcome else f"no messages with outcome '{a.outcome}'.")
        return
    print(f"{'outcome':8} {'tries':>5}  {'sent':10}  {'file':28} subject / reason")
    for r in recs:
        print(f"{r['outcome']:8} {r['attempts']:>5}  {(r['sent_at'] or '-')[:10]:10}  "
              f"{(r['last_source'] or '-')[:28]:28} {r['subject'] or '-'}")
        if r["outcome"] == "drafted":
            print(f"{'':27}drafts: " + ", ".join(f"#{i}" for i in r["event_ids"]))
        elif r["reason"]:
            print(f"{'':27}{intake.live_reason(st, r['reason'])}")
        if r["outcome"] == "held":
            print(f"{'':27}key: {r['msg_key']}  (metis release <key> --as new|same)")


def main(argv=None):
    p = argparse.ArgumentParser(prog="metis")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add_now(sp):
        sp.add_argument("--now", default=TODAY, help="ISO date; reproducible runs")

    sp = sub.add_parser("init"); sp.add_argument("--empty", action="store_true",
                                                 help="no demo lines: for your own POs (add-line)")
    sp.set_defaults(fn=cmd_init)
    sp = sub.add_parser("add-line", help="add one delivery line of your own PO")
    sp.add_argument("line_id"); sp.add_argument("supplier"); sp.add_argument("po_ref")
    sp.add_argument("qty", type=int); sp.add_argument("order_date")
    sp.add_argument("--line-ref", default=None); sp.add_argument("--desc", default="")
    sp.add_argument("--item-code", default=None); sp.set_defaults(fn=cmd_add_line)
    sp = sub.add_parser("intake"); sp.add_argument("file")
    sp.add_argument("--now", default=None, help="ISO date; default = the mail's own sent date")
    sp.set_defaults(fn=cmd_intake)
    sub.add_parser("drafts").set_defaults(fn=cmd_drafts)
    sp = sub.add_parser("show"); sp.add_argument("id", type=int); sp.set_defaults(fn=cmd_show)
    sp = sub.add_parser("approve"); sp.add_argument("id", type=int)
    sp.add_argument("--by", default="human"); add_now(sp); sp.set_defaults(fn=cmd_approve)
    sp = sub.add_parser("reject"); sp.add_argument("id", type=int)
    sp.add_argument("--reason", default=""); add_now(sp); sp.set_defaults(fn=cmd_reject)
    sp = sub.add_parser("undo"); sp.add_argument("id", type=int); add_now(sp); sp.set_defaults(fn=cmd_undo)
    sub.add_parser("lines").set_defaults(fn=cmd_lines)
    sp = sub.add_parser("exceptions"); add_now(sp); sp.set_defaults(fn=cmd_exceptions)
    sp = sub.add_parser("log"); sp.add_argument("line_id"); sp.set_defaults(fn=cmd_log)
    sp = sub.add_parser("release", help="decide a held mail: a new message, or the same one")
    sp.add_argument("key"); sp.add_argument("--as", dest="as_", choices=("new", "same"), required=True)
    sp.add_argument("--note", default=""); add_now(sp); sp.set_defaults(fn=cmd_release)
    sp = sub.add_parser("inbox")
    sp.add_argument("--outcome", choices=("drafted", "human", "held", "ignored"),
                    help="human = everything waiting on a person, held included")
    sp.set_defaults(fn=cmd_inbox)

    a = p.parse_args(argv)
    try:
        a.fn(a)
    except (ValueError, FileNotFoundError) as e:
        sys.exit(f"refused: {e}")


if __name__ == "__main__":
    main()
