"""Proves the safety properties that are the entire point of the writer.

Run:  python -m unittest -v   (from the metis-writer/ dir)
"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from metis import seed, intake, timer, msgkey  # noqa: E402
from metis.emailfmt import parse_file, parse_text   # noqa: E402


def _email(body, subject="Cascade confirm", sender="orders@cascade.example"):
    return parse_text(f"Subject: {subject}\nFrom: {sender}\n---BODY---\n{body}\n")

HERE = os.path.dirname(os.path.abspath(__file__))
SAMPLES = os.path.join(os.path.dirname(HERE), "samples")
NOW = "2026-06-30"


class WriterSafety(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.db = os.path.join(self.tmp, "t.db")
        self.st = seed.build(self.db)

    def tearDown(self):
        self.st.close()

    # 1. a draft has ZERO effect on state -- fail-safe by construction
    def test_propose_does_not_mutate_state(self):
        before = self.st.line("CAS-041873-1")["status"]
        eid = self.st.propose("CAS-041873-1", "confirmed",
                              {"promised_date": "2026-04-21"},
                              {"source": "unit"}, NOW)
        self.assertEqual(self.st.event(eid)["state"], "draft")
        self.assertEqual(self.st.line("CAS-041873-1")["status"], before)  # unchanged

    # 2. propose refuses without provenance
    def test_no_provenance_refused(self):
        with self.assertRaises(ValueError):
            self.st.propose("CAS-041873-1", "confirmed", {}, {}, NOW)

    # 3. approve is the only path to a state change, and records who
    def test_approve_commits_and_records(self):
        eid = self.st.propose("CAS-041873-1", "confirmed",
                              {"promised_date": "2026-04-21"},
                              {"source": "unit"}, NOW)
        ln = self.st.approve(eid, "Gimbo", NOW)
        self.assertEqual(ln["status"], "confirmed")
        self.assertEqual(ln["promised_date"], "2026-04-21")
        self.assertEqual(self.st.event(eid)["approver"], "Gimbo")

    # 4. undo of a committed event is exact
    def test_undo_reverses(self):
        eid = self.st.propose("CAS-041873-1", "confirmed",
                              {"promised_date": "2026-04-21"},
                              {"source": "unit"}, NOW)
        self.st.approve(eid, "Gimbo", NOW)
        ln = self.st.undo(eid, NOW)
        self.assertEqual(ln["status"], "open")          # back to baseline
        self.assertIsNone(ln["promised_date"])
        self.assertEqual(self.st.event(eid)["state"], "reversed")

    # 5. state is deterministic: same committed log -> same derived state
    def test_determinism(self):
        db2 = os.path.join(self.tmp, "t2.db")
        st2 = seed.build(db2)
        for st in (self.st, st2):
            e = st.propose("CAS-041873-1", "confirmed",
                          {"promised_date": "2026-04-21"}, {"source": "u"}, NOW)
            st.approve(e, "x", NOW)
        self.assertEqual(self.st.line("CAS-041873-1"),
                         {**st2.line("CAS-041873-1")})
        st2.close()

    # 6. intake NEVER commits -- it only ever leaves drafts
    def test_intake_never_auto_commits(self):
        email = parse_file(os.path.join(SAMPLES, "sample_confirmation.eml"))
        res = intake.run_intake(self.st, email, NOW)
        self.assertTrue(res["proposals"])
        for eid in res["proposals"]:
            self.assertEqual(self.st.event(eid)["state"], "draft")
        self.assertEqual(self.st.line("CAS-041873-1")["status"], "open")

    # 6b. intake routes an unknown ref to a human instead of guessing
    def test_intake_unmatched_routes_to_human(self):
        email = parse_file(os.path.join(SAMPLES, "sample_unmatched.eml"))
        res = intake.run_intake(self.st, email, NOW)
        self.assertTrue(res["unmatched"])
        self.assertEqual(res["proposals"], [])

    # 7. the silence timer fires for the silent line, not the recent one,
    #    and stops once the line is confirmed
    def test_silence_timer(self):
        ex = {e["line_id"]: e for e in
              [dict(x, line_id=x["po"]) for x in timer.confirm_exceptions(self.st, NOW)]}
        pos = {x["po"] for x in timer.confirm_exceptions(self.st, NOW)}
        self.assertIn("PO041873-1", pos)         # ordered 04-14, long silent
        self.assertNotIn("PO041914-1", pos)      # ordered 06-28, within SLA
        # confirm PO041873-1 -> it leaves the exception list
        email = parse_file(os.path.join(SAMPLES, "sample_confirmation.eml"))
        r = intake.run_intake(self.st, email, NOW)
        self.st.approve(r["proposals"][0], "Gimbo", NOW)
        pos2 = {x["po"] for x in timer.confirm_exceptions(self.st, NOW)}
        self.assertNotIn("PO041873-1", pos2)


    # --- red-team regressions -------------------------------------------------

    # 8. bogus kind and empty date_change are refused at the gate
    def test_kind_and_payload_validation(self):
        with self.assertRaises(ValueError):
            self.st.propose("CAS-041873-1", "delete_line", {}, {"s": 1}, NOW)
        with self.assertRaises(ValueError):
            self.st.propose("CAS-041873-1", "date_change", {}, {"s": 1}, NOW)

    # 9. a reversal tombstone cannot itself be undone
    def test_undo_of_reversal_refused(self):
        e = self.st.propose("CAS-041873-1", "confirmed",
                            {"promised_date": "2026-04-21"}, {"s": 1}, NOW)
        self.st.approve(e, "G", NOW)
        self.st.undo(e, NOW)                      # inserts reversal event #2
        with self.assertRaises(ValueError):
            self.st.undo(e + 1, NOW)              # undoing the tombstone must fail

    # 10. replay honours the human's most-recent APPROVAL, not propose order
    def test_decision_order_replay(self):
        d1 = self.st.propose("CAS-041873-1", "date_change",
                            {"promised_date": "2026-05-20"}, {"s": 1}, NOW)
        d2 = self.st.propose("CAS-041873-1", "date_change",
                            {"promised_date": "2026-05-01"}, {"s": 1}, NOW)
        self.st.approve(d2, "G", "2026-06-01")    # approved first...
        self.st.approve(d1, "G", "2026-06-02")    # ...but this is the later decision
        self.assertEqual(self.st.line("CAS-041873-1")["promised_date"], "2026-05-20")

    # 11. an ambiguous date routes to a human instead of a confident guess
    def test_ambiguous_date_routes_to_human(self):
        res = intake.run_intake(self.st, _email("Confirm PO041873-1 ready 03/04/26."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("ambiguous", res["reason"])

    # 12. a line_ref that matches nothing does NOT fall back to a sibling
    def test_wrong_lineref_routes_to_human(self):
        res = intake.run_intake(self.st, _email("Confirm PO041873-7 ready 21/4/26."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertEqual(res["proposals"], [])

    # 13. a bare PO covering multiple lines is ambiguous -> human
    def test_bare_po_multiline_routes_to_human(self):
        res = intake.run_intake(self.st, _email("Confirm PO041873 ready 21/4/26."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("lines", res["reason"])

    # 14. a cancellation is never read as a confirmation
    def test_cancellation_routes_to_human(self):
        res = intake.run_intake(
            self.st, _email("Please CANCEL PO041873-1 in full. Do not dispatch."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertEqual(res["proposals"], [])
        self.assertEqual(self.st.line("CAS-041873-1")["status"], "open")


def _kestrel(body, subject="Order 7408251"):
    return _email(body, subject=subject, sender="dispatch@kestrel.example")


class EXWShipRingCalibration(unittest.TestCase):
    """The per-supplier calibration that turned the real-thread 弹开 into 接住:
    7-digit refs in three spellings, ref normalization, ready-for-collection
    vocabulary, Outlook thread slicing, '<ref> of N' qty, and the 48h booking
    ring for a wedge=ship supplier."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    # 15. the full EXW-supplier sample: ready notice -> ready_for_collection
    #     draft (NOT 'shipped'), one ref despite two spellings, qty from
    #     "of 56", date from the latest message only
    def test_ready_sample_end_to_end(self):
        email = parse_file(os.path.join(SAMPLES, "sample_ready_kestrel.eml"))
        res = intake.run_intake(self.st, email, NOW)
        ex = res["extraction"]
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(ex.message_type, "ready_notice")
        self.assertEqual(ex.line_ref, "7408251")
        self.assertEqual(ex.qty, 56)                      # "of 56", not 80x120x112
        ev = self.st.event(res["proposals"][0])
        self.assertEqual(ev["kind"], "ready_for_collection")
        ln = self.st.approve(ev["event_id"], "Gimbo", NOW)
        self.assertEqual(ln["status"], "ready_for_collection")
        self.assertEqual(ln["ready_date"], "2026-07-14")  # 14/7/26, DMY

    # 16. PO 7408251 == Order 7408251 == Po_7408251 — no "multiple refs" flag
    def test_ref_spellings_normalize_to_one(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7408251 is ready for collection. Reference Po_7408251 "
            "on the booking. PO 7408251 packed, 56 units."), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertNotIn("multiple", str(res["reason"]))

    # 17. a bare 7-digit ref works too
    def test_bare_ref(self):
        res = intake.run_intake(self.st, _kestrel(
            "7409762 ready for collection, please arrange pickup. 120 units.",
            subject="ready for collection"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        ev = self.st.event(res["proposals"][0])
        self.assertEqual(ev["line_id"], "KES-7409762")

    # 18. a ready notice with NO date still drafts — ready_date = receipt day
    def test_ready_without_date_defaults_to_now(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7408251 of 56 spray units is ready for shipping, arrange pick up."), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        ln = self.st.approve(res["proposals"][0], "Gimbo", NOW)
        self.assertEqual(ln["ready_date"], NOW)

    # 19. Outlook From:/Sent: quote blocks are cut — the old message's
    #     conflicting date and old ref never pollute the extraction
    def test_outlook_thread_sliced(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7408251 ready for collection from 14/7/26.\n"
            "\n"
            "From: Planning Team\n"
            "Sent: Tuesday, 2 June 2026\n"
            "Subject: RE: order\n"
            "Please confirm 7351000 for 28/5/26."), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        ex = res["extraction"]
        self.assertEqual(ex.message_type, "ready_notice")   # not 'confirmation'
        self.assertEqual(ex.line_ref, "7408251")            # not 7351000
        self.assertEqual(ex.promised_date, "2026-07-14")    # not 2026-05-28

    # 20. the booking ring: ready + 48h silence = exception; booking clears it;
    #     and wedge=ship means KESTREL never fires CONFIRM exceptions
    def test_booking_ring_silence(self):
        self.assertNotIn("KESTREL",
                         {e["line_id"][:7] for e in timer.confirm_exceptions(self.st, NOW)})
        eid = self.st.propose("KES-7408251", "ready_for_collection",
                              {"ready_date": "2026-06-26"}, {"source": "unit"}, NOW)
        self.st.approve(eid, "Gimbo", "2026-06-26")
        self.assertEqual(timer.booking_exceptions(self.st, "2026-06-27"), [])  # within 48h
        late = timer.booking_exceptions(self.st, NOW)                          # 4 days
        self.assertEqual([e["line_id"] for e in late], ["KES-7408251"])
        self.assertEqual(late[0]["ring"], "booking")
        b = self.st.propose("KES-7408251", "booked", {}, {"source": "unit"}, NOW)
        self.st.approve(b, "Gimbo", NOW)
        self.assertEqual(timer.booking_exceptions(self.st, NOW), [])           # clock stopped

    # 21b. a bare 7-digit number in a signature (postcode/phone fragment) must
    #      not fight the prefixed ref — prefixed evidence outranks bare digits
    def test_signature_postcode_not_a_second_ref(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7408251 of 56 spray units is ready for shipping, arrange pick up.\n"
            "Pick up address: 29 Harbour St, Seabird 4215550, Aotearoa."), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(res["extraction"].line_ref, "7408251")

    # 21. undo of the ready event restores the baseline (ready_date cleared)
    def test_ready_undo_exact(self):
        eid = self.st.propose("KES-7408251", "ready_for_collection",
                              {"ready_date": "2026-06-26"}, {"source": "unit"}, NOW)
        self.st.approve(eid, "Gimbo", NOW)
        ln = self.st.undo(eid, NOW)
        self.assertEqual(ln["status"], "open")
        self.assertIsNone(ln["ready_date"])


class MailFileIntake(unittest.TestCase):
    """Gap #1 from the 2026-12-04 mail-format test: the loader only read the
    demo `---BODY---` format, so a standard .eml arrived with an EMPTY body and
    a truncated subject and a .msg could not be read at all. Fixtures are
    codename-only, realistic-shape mails built by tests/build_samples.py."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    def _read(self, name):
        return parse_file(os.path.join(SAMPLES, name))

    # 24. multipart MIME .eml: full folded subject, decoded body, sent date,
    #     inline signature image dropped, an unparseable PDF kept by name, empty text
    def test_eml_fields(self):
        e = self._read("mail_ready_kestrel.eml")
        self.assertTrue(e["subject"].endswith("documents attached for collection booking"))
        self.assertEqual(e["sender"], "Dispatch Desk <dispatch@kestrel.example>")
        self.assertEqual(e["date"], "2026-08-18")
        self.assertIn("ready for shipping", e["body"])
        self.assertNotIn("\r", e["body"])
        self.assertEqual([a["filename"] for a in e["attachments"]], ["PL20451.pdf"])
        self.assertEqual(e["attachments"][0]["text"], "")

    # 25. end to end: the real-shape ready notice drafts ready_for_collection
    #     on the right line — the quoted old PO, the signature's bare 7-digit
    #     number and the PDF's expiry/due dates and item codes do not interfere
    def test_eml_end_to_end(self):
        e = self._read("mail_ready_kestrel.eml")
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        ex = res["extraction"]
        self.assertEqual(ex.message_type, "ready_notice")
        self.assertEqual(ex.line_ref, "7408251")
        ev = self.st.event(res["proposals"][0])
        self.assertEqual((ev["kind"], ev["line_id"]), ("ready_for_collection", "KES-7408251"))
        import json
        self.assertEqual(json.loads(ev["payload"])["ready_date"], "2026-08-18")   # the mail's own day

    # 26. HTML-only Outlook reply: tags become lines, so the From:/Sent: quote
    #     block is still cut and only the latest message is read
    def test_html_only_reply_sliced(self):
        e = self._read("mail_htmlonly_kestrel.eml")
        self.assertNotRegex(e["body"], r"</?(div|b|br|hr|html|body)\b")
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        ex = res["extraction"]
        self.assertEqual(ex.message_type, "confirmation")
        self.assertEqual(ex.line_ref, "7409762")            # not the quoted 7351000
        self.assertEqual(ex.promised_date, "2026-09-14")    # not the quoted 01/07/2026

    # 27. Outlook .msg: same contract as .eml — subject, sender, sent date from
    #     the property stream, body, a >4 KiB attachment (regular sectors) and
    #     a text attachment that IS read; inline image dropped
    def test_msg_fields_and_end_to_end(self):
        e = self._read("mail_ready_kestrel.msg")
        self.assertEqual(e["subject"], "Sets from plant - Delivery# 20451 / PO# 7408251 - Sea Freight")
        self.assertEqual(e["sender"], "Dispatch Desk <dispatch@kestrel.example>")
        self.assertEqual(e["date"], "2026-08-18")
        self.assertIn("ready for shipping", e["body"])
        names = {a["filename"]: a["text"] for a in e["attachments"]}
        self.assertEqual(set(names), {"PL20451.pdf", "note.txt"})
        self.assertEqual(names["PL20451.pdf"], "")
        self.assertEqual(names["note.txt"], "Pallets are stackable.")
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(self.st.event(res["proposals"][0])["line_id"], "KES-7408251")

    # 28. a damaged .msg is refused loudly (ValueError -> CLI "refused"), never half-read
    def test_damaged_msg_refused(self):
        from metis.emailfmt import parse_bytes
        with open(os.path.join(SAMPLES, "mail_ready_kestrel.msg"), "rb") as f:
            data = f.read()
        with self.assertRaises(ValueError):
            parse_bytes(data[:700])

    # 29. the demo format is still sniffed as demo — old samples unchanged
    def test_demo_format_still_read(self):
        e = self._read("sample_ready_kestrel.eml")
        self.assertEqual(e["subject"], "Order 7408251 - ready for shipping")
        self.assertNotIn("date", e)

    # 30. CLI: intake without --now uses the mail's own sent date
    def test_cli_now_defaults_to_sent_date(self):
        import contextlib
        import io
        from metis import cli
        old_db = cli.DB
        cli.DB = os.path.join(self.tmp, "cli.db")
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                cli.main(["init"])
                cli.main(["intake", os.path.join(SAMPLES, "mail_ready_kestrel.eml")])
            st = cli._store()
            ev = st.events(state="draft")[0]
            self.assertEqual(ev["created_at"], "2026-08-18")
            st.close()
        finally:
            cli.DB = old_db


def _with_atts(body, atts, subject="Order 7408251", sender="dispatch@kestrel.example"):
    """demo-format mail with text attachments: [(filename, text), ...]"""
    raw = f"Subject: {subject}\nFrom: {sender}\n---BODY---\n{body}\n"
    for name, text in atts:
        raw += f"---ATTACHMENT: {name}---\n{text}\n"
    return parse_text(raw)


INV_TEXT = """COMMERCIAL INVOICE
Invoice No: 23686
Invoice Date: 18-Aug-2026
Your Order No.: 7408251
Vendor 9900823
Item 5511931 Spray tip set 11 PKT USD 452.10
Payment terms: Net 45 days  -  amount due is payable by the due date
Due Date: 02/10/2026
Total amount due USD 4,973.10"""

PO_TEXT = """PURCHASE ORDER 7409762
Item 5511931 Spray tip set 120 EA  required 20/08/2026
Terms: this order will be cancelled if goods are not delivered within
14 days of the deliver-by date. Do not ship short without approval."""


class TypedAttachments(unittest.TestCase):
    """Gap #2 from the 2026-12-04 mail-format test: attachment text poisoned
    the extractor (expiry/due dates -> conflicting dates, item & vendor codes
    -> extra PO refs, our PO's T&C -> cancellation, an attached invoice ->
    'invoice'). Attachments are now typed documents; only an order
    acknowledgement is read like body text."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    # 31. classification: filename first, else the document's own title
    def test_classify(self):
        from metis import documents as D
        cases = [("PL20451.pdf", "", D.PACKING_LIST), ("INV23686.pdf", "", D.INVOICE),
                 ("COC_0866.pdf", "", D.COC), ("PO7409762.pdf", "", D.PURCHASE_ORDER),
                 ("confirmation_PO041873.txt", "", D.ORDER_ACK),
                 ("scan001.pdf", "TAX INVOICE\nPurchase Order No 7408251", D.INVOICE),
                 ("scan002.pdf", "CERTIFICATE OF CONFORMANCE\ninvoice 23686", D.COC),
                 ("image001.png", "", D.OTHER), ("note.txt", "Pallets are stackable.", D.OTHER)]
        for name, text, kind in cases:
            self.assertEqual(D.classify({"filename": name, "text": text}), kind, name)

    # 32. THE poison case: a ready notice with an invoice attached stays a
    #     ready notice; the invoice's due date, item code and vendor code do
    #     not become conflicting dates / extra refs
    def test_attached_invoice_does_not_poison(self):
        res = intake.run_intake(self.st, _with_atts(
            "Order 7408251 is ready for shipping from 14/7/26, please arrange pick up.",
            [("INV23686.pdf", INV_TEXT)]), NOW)
        ex = res["extraction"]
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(ex.message_type, "ready_notice")
        self.assertEqual(ex.line_ref, "7408251")
        self.assertEqual(ex.promised_date, "2026-07-14")
        inv = ex.documents[0]["fields"]
        self.assertEqual(inv["po_refs"], ["7408251"])          # labelled ref only
        self.assertEqual(inv["invoice_date"]["iso"], "2026-08-18")
        self.assertIsNone(inv["due_date"]["iso"])             # 02/10/2026: two readings, kept raw
        self.assertEqual((inv["currency"], inv["total"], inv["terms_days"]), ("USD", 4973.10, 45))
        self.assertEqual(inv["lines"], [{"item": "5511931", "qty": 11, "uom": "PKT", "po": "7408251"}])
        prov = __import__("json").loads(self.st.event(res["proposals"][0])["provenance"])
        self.assertEqual([d["kind"] for d in prov["documents"]], ["invoice"])

    # 33. our own PO attached (its T&C say "will be cancelled", "do not ship")
    #     to a supplier's confirmation: a confirmation, never a cancellation
    def test_po_terms_not_a_cancellation(self):
        res = intake.run_intake(self.st, _with_atts(
            "We confirm order 7409762, dispatch date 14/9/26.",
            [("PO7409762.pdf", PO_TEXT)], subject="RE: NEW PO 7409762"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(res["extraction"].message_type, "confirmation")
        self.assertEqual(res["extraction"].promised_date, "2026-09-14")   # not 20/08/2026

    # 34. "avoid" is not "void" — cancel vocabulary is word-bounded now
    def test_avoid_is_not_void(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7408251 is ready for collection, please book promptly to avoid storage charges."), NOW)
        self.assertEqual(res["extraction"].message_type, "ready_notice")
        self.assertFalse(res["unmatched"], res["reason"])

    # 35. a genuine cancellation still dominates
    def test_real_cancellation_still_caught(self):
        res = intake.run_intake(self.st, _kestrel(
            "Please cancel order 7408251, it was confirmed for 14/7/26 but is no longer needed."), NOW)
        self.assertEqual(res["extraction"].message_type, "cancellation")
        self.assertTrue(res["unmatched"])

    # 36. signature block cut at the sign-off: a bare-ref body no longer fights
    #     the bare postcode, and "Dispatch Desk" adds no shipment vocabulary
    def test_signature_block_ignored(self):
        res = intake.run_intake(self.st, _kestrel(
            "7409762 ready for collection, please arrange pickup.\n\n"
            "Kind regards,\nDispatch Desk | Kestrel Coatings\nPort Kestrel 7712345",
            subject="ready for collection"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(res["extraction"].line_ref, "7409762")
        self.assertEqual(res["extraction"].message_type, "ready_notice")

    # 37. a mail that names no PO but attaches a packing list that does:
    #     the document's LABELLED ref is a fallback (just over the floor)
    def test_ref_fallback_from_packing_list(self):
        res = intake.run_intake(self.st, _with_atts(
            "Please find attached documents, goods are ready for shipping. "
            "Kindly arrange pick up.",
            [("PL20451.pdf", "PACKING LIST\nCustomer PO: 7408251\nVendor No. 9900823\n"
                             "Item 5511931 Spray tip set 11 PKT")], subject="documents attached"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        ex = res["extraction"]
        self.assertEqual(ex.line_ref, "7408251")              # not item 5511931 / vendor 9900823
        self.assertEqual(ex.confidence["ref"], 0.7)
        self.assertTrue(ex.evidence["ref"].startswith("attachment:PL20451.pdf"))

    # 38. the mail says one PO, its packing list another -> a human looks
    def test_document_ref_mismatch_routes_to_human(self):
        res = intake.run_intake(self.st, _with_atts(
            "Order 7408251 is ready for shipping, please arrange pick up.",
            [("PL20451.pdf", "PACKING LIST\nCustomer PO: 7409762\nItem 5511931 11 PKT")]), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("references PO 7409762", res["reason"])

    # 39. a packing list covering two POs with no PO in the mail -> a human
    def test_multi_po_documents_route_to_human(self):
        res = intake.run_intake(self.st, _with_atts(
            "Documents attached, ready for shipping.",
            [("PL20451.pdf", "PACKING LIST\nPO 7408251\nPO 7409762")], subject="documents"), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("several POs", res["reason"])

    # 40. real PDF bytes end to end (needs the optional pdfplumber): three
    #     typed documents, a clean ready draft, nothing from the PDFs in state
    @unittest.skipUnless(__import__("metis.mailreader", fromlist=["x"]).pdf_reader_available(),
                         "pdfplumber not installed")
    def test_real_pdf_documents_end_to_end(self):
        e = parse_file(os.path.join(SAMPLES, "mail_ready_docs_kestrel.eml"))
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        ex = res["extraction"]
        kinds = {d["filename"]: d for d in ex.documents}
        self.assertEqual({k: d["kind"] for k, d in kinds.items()},
                         {"PL20451.pdf": "packing_list", "INV23686.pdf": "invoice", "COC_0866.pdf": "coc"})
        pl = kinds["PL20451.pdf"]["fields"]
        self.assertEqual((pl["doc_no"], pl["gross_kg"], pl["pallets"]), ("20451", 1178, 7))
        self.assertEqual(pl["lots"][0]["expiry"]["iso"], "2028-05-19")   # M/D, unambiguous
        self.assertEqual(kinds["COC_0866.pdf"]["fields"]["manufactured"]["iso"], "2025-05-19")
        ln = self.st.approve(res["proposals"][0], "Gimbo", e["date"])
        self.assertEqual((ln["status"], ln["ready_date"]), ("ready_for_collection", "2026-08-18"))
        self.assertIsNone(ln["promised_date"])                # no document date leaked into state

    # 41. without pdfplumber a PDF is simply unread — the mail still flows
    def test_without_pdf_reader_pdf_is_unread(self):
        from unittest import mock
        with mock.patch.dict(sys.modules, {"pdfplumber": None}):
            e = parse_file(os.path.join(SAMPLES, "mail_ready_docs_kestrel.eml"))
        self.assertTrue(all(a["text"] == "" for a in e["attachments"]))
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual([d["read"] for d in res["extraction"].documents], [False] * 3)


def _prov(st, eid):
    return __import__("json").loads(st.event(eid)["provenance"])


class MultiPOAndLines(unittest.TestCase):
    """Gap #3 from the 2026-12-04 mail-format test: one mail about several
    POs, and a supplier that names a multi-line PO by its number only, were
    both refused outright. Now each PO / line is resolved — all or nothing —
    and WHICH lines of a PO a ready notice covers comes from the packing
    list's item rows, never from a guess."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    def _lines_of(self, res):
        return sorted(self.st.event(e)["line_id"] for e in res["proposals"])

    # 42. one sentence about two POs -> a draft for each, same ready date
    def test_two_pos_one_statement(self):
        res = intake.run_intake(self.st, _kestrel(
            "Orders 7408251 and 7409762 are ready for shipping from 14/7/26, please arrange pick up."), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(self._lines_of(res), ["KES-7408251", "KES-7409762"])
        for e in res["proposals"]:
            self.assertEqual(__import__("json").loads(self.st.event(e)["payload"]),
                             {"ready_date": "2026-07-14"})
            self.assertEqual(_prov(self.st, e)["batch"]["refs"], ["7408251", "7409762"])

    # 43. "A is ready. B will follow" -> B is NOT ready: a human, no drafts
    def test_second_po_without_own_statement(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7408251 is ready for shipping, please arrange pick up. "
            "Order 7409762 will follow next week."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("nothing of its own about 7409762", res["reason"])
        self.assertEqual(res["proposals"], [])

    # 44. different statements about different POs -> a human
    def test_different_statements_per_po(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7408251 is ready for shipping. Order 7409762 is delayed to 1/9/26."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("different things", res["reason"])

    # 45. POs listed in the subject, the statement in the body -> covers both
    def test_subject_lists_pos_body_states(self):
        res = intake.run_intake(self.st, _kestrel(
            "Goods are packed and ready for shipping, please arrange pick up.",
            subject="PO# 7408251 / 7409762"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(self._lines_of(res), ["KES-7408251", "KES-7409762"])

    # 46. all or nothing: one unknown PO stops the whole mail, no partial drafts
    def test_unknown_po_blocks_whole_mail(self):
        res = intake.run_intake(self.st, _kestrel(
            "Orders 7408251 and 3299999 are ready for shipping, please arrange pick up."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("3299999", res["reason"])
        self.assertEqual(self.st.events(), [])

    # 47. the mail mentions two POs, the packing list covers one -> a human
    def test_po_not_covered_by_document(self):
        res = intake.run_intake(self.st, _with_atts(
            "Orders 7408251 and 7409762 are ready for shipping, please arrange pick up.",
            [("PL20451.pdf", "PACKING LIST\nCustomer PO: 7408251\nItem 5511931 Spray tip set 56 EA")]), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("no attached document covers it", res["reason"])

    # 48. a 3-line PO named by number only + a packing list listing 2 items:
    #     drafts for exactly those 2 lines; the 3rd untouched and recorded
    def test_multiline_po_lines_from_packing_list(self):
        res = intake.run_intake(self.st, _with_atts(
            "Order 7410355 is ready for shipping, please arrange pick up.",
            [("PL20480.pdf", "PACKING LIST\nCustomer PO: 7410355\n"
                             "Item 5511931 Spray tip set 11 PKT\n"
                             "Item 5511946 Extension line 40 EA")], subject="Order 7410355"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(self._lines_of(res), ["KES-7410355-1", "KES-7410355-2"])
        p1 = next(_prov(self.st, e) for e in res["proposals"]
                  if self.st.event(e)["line_id"] == "KES-7410355-1")
        self.assertEqual((p1["observed_line_qty"], p1["observed_uom"]), (11, "PKT"))
        self.assertEqual(p1["po_lines_not_in_document"], ["KES-7410355-3"])

    # 49. the same ready notice WITHOUT a packing list -> which lines? a human
    def test_multiline_po_ready_without_document(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7410355 is ready for shipping, please arrange pick up.", subject="Order 7410355"), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("covers 3 lines and no packing list", res["reason"])

    # 50. a confirmation of the PO by number is a whole-PO statement
    def test_multiline_po_confirmation_covers_all_lines(self):
        res = intake.run_intake(self.st, _kestrel(
            "Order 7410355 has been confirmed for despatch on 14/9/26.", subject="RE: NEW PO 7410355"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(self._lines_of(res), ["KES-7410355-1", "KES-7410355-2", "KES-7410355-3"])
        for e in res["proposals"]:
            self.assertIn("whole PO 7410355", _prov(self.st, e)["applies_to"])

    # 51. a packing-list item that is not on the PO -> a human
    def test_packing_list_item_not_on_po(self):
        res = intake.run_intake(self.st, _with_atts(
            "Order 7410355 is ready for shipping, please arrange pick up.",
            [("PL20480.pdf", "PACKING LIST\nCustomer PO: 7410355\nItem 2899999 Mystery part 5 EA")],
            subject="Order 7410355"), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("2899999, which is not on PO 7410355", res["reason"])

    # 52. a line-level supplier confirming two lines in one sentence -> two drafts;
    #     its bare PO is still ambiguous (test 13 unchanged)
    def test_line_level_refs_fan_out(self):
        res = intake.run_intake(self.st, _email("Confirm PO041873-1 and PO041873-2 ready 21/4/26."), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(self._lines_of(res), ["CAS-041873-1", "CAS-041873-2"])

    # 53. packing-list rows take the PO of the section header above them, or
    #     their own; a header naming two POs leaves rows unattributed
    def test_row_po_attribution(self):
        from metis import documents as D, profiles
        prof = profiles.get("KESTREL")
        rows = D._lines("PO 7409762\nItem 5511931 Set 120 EA\nPO 7410355 5511958 Clamp 10 EA\n"
                        "PO 7408251 / PO 7410355\nItem 5511946 Line 40 EA", prof)
        self.assertEqual([(r["item"], r["po"]) for r in rows],
                         [("5511931", "7409762"), ("5511958", "7410355"), ("5511946", None)])

    # 54. real PDF, one shipment for two POs (one of them 2 of 3 lines),
    #     end to end through approval
    @unittest.skipUnless(__import__("metis.mailreader", fromlist=["x"]).pdf_reader_available(),
                         "pdfplumber not installed")
    def test_real_multi_po_packing_list_end_to_end(self):
        e = parse_file(os.path.join(SAMPLES, "mail_ready_multi_kestrel.eml"))
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(self._lines_of(res), ["KES-7409762", "KES-7410355-1", "KES-7410355-3"])
        for eid in res["proposals"]:
            self.st.approve(eid, "Gimbo", e["date"])
        status = {ln["line_id"]: ln["status"] for ln in self.st.lines()}
        self.assertEqual(status["KES-7410355-2"], "open")          # not on the packing list
        self.assertEqual(status["KES-7410355-1"], "ready_for_collection")
        self.assertEqual(status["KES-7409762"], "ready_for_collection")

    # 55. a pre-gap-3 database (no item_code column) is migrated in place
    def test_old_database_migrated(self):
        import sqlite3
        from metis.store import Store
        path = os.path.join(self.tmp, "old.db")
        db = sqlite3.connect(path)
        db.executescript("CREATE TABLE delivery_lines (line_id TEXT PRIMARY KEY, supplier_id TEXT, "
                         "po_ref TEXT, line_ref TEXT, description TEXT, qty_ordered INTEGER, "
                         "order_date TEXT, status TEXT, promised_date TEXT, ready_date TEXT, updated_at TEXT);")
        db.close()
        st = Store(path)
        cols = {r["name"] for r in st.db.execute("PRAGMA table_info(delivery_lines)")}
        st.close()
        self.assertIn("item_code", cols)


def _fwd(body, subject="Shipment update"):
    return _email(body, subject=subject, sender="Ops <ops@pelican-freight.example>")


def _own(body, subject="RE: order", to="orders@kestrel.example"):
    return parse_text(f"Subject: {subject}\nFrom: Planning Team <planning@buyer.example>\n"
                      f"To: {to}\n---BODY---\n{body}\n")


BOOKING = ("Booking confirmed: collection from Kestrel Coatings is booked for 20/8/26.\n"
           "Vessel ETD 25/8/26, ETA Auckland 20/9/26.\nYour ref: PO 7408251\nJob no: AKL1234567")


class PartiesForwarderAndOwn(unittest.TestCase):
    """Gap #4 from the 2026-12-04 mail-format test: there was no party model.
    The forwarder (booked / departed / ETA) could write nothing — its mail
    names the supplier, so it was misread as a SUPPLIER mail — and our own
    outgoing PO came out as "unknown supplier" (its T&C even read as a
    cancellation). The sender now decides how a mail is read."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    def _commit(self, line_id, kind, payload, day="2026-08-18"):
        eid = self.st.propose(line_id, kind, payload, {"source": "unit"}, day)
        return self.st.approve(eid, "Gimbo", day)

    def _ready(self, *line_ids):
        for lid in line_ids:
            self._commit(lid, "ready_for_collection", {"ready_date": "2026-08-18"})

    # 56. our outgoing new PO (T&C full of "cancelled" / "do not ship"): ours,
    #     not a supplier mail, not a cancellation — nothing written
    def test_outgoing_po_is_ours_and_ignored(self):
        e = parse_file(os.path.join(SAMPLES, "mail_outgoing_po.eml"))
        self.assertEqual(e["to"], "Orders <orders@kestrel.example>, Purchasing <purchasing@buyer.example>")
        res = intake.run_intake(self.st, e, e["date"])
        ex = res["extraction"]
        self.assertTrue(res["ignored"])
        self.assertFalse(res["unmatched"])
        self.assertEqual((ex.party, ex.supplier_id, ex.message_type, ex.refs),
                         ("own", "KESTREL", "outgoing_po", ["7409762"]))
        self.assertEqual(self.st.events(), [])

    # 57. an outgoing PO the tracker has never heard of -> a human adds it
    def test_outgoing_po_unknown_to_tracker(self):
        res = intake.run_intake(self.st, _own(
            "Please find attached our new PO 3277777, kindly confirm.", subject="NEW PO 3277777"), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("3277777 is not in the tracker", res["reason"])

    # 58. our own forward of a supplier's ready notice is still OUR mail:
    #     the supplier's words inside it are not drafted a second time
    def test_our_forward_of_supplier_mail_ignored(self):
        res = intake.run_intake(self.st, _own(
            "Hi, please arrange collection.\n\nFrom: Dispatch <dispatch@kestrel.example>\n"
            "Sent: Tuesday, 18 August 2026\nOrder 7408251 is ready for shipping.",
            subject="FW: Order 7408251 ready", to="ops@pelican-freight.example"), NOW)
        self.assertTrue(res["ignored"])
        self.assertEqual(self.st.events(), [])

    # 59. the real own domain is supplied at run time, never committed
    def test_own_domain_from_environment(self):
        from unittest import mock
        from metis import profiles
        self.assertEqual(profiles.detect_party("me@realco.example")[0], None)
        with mock.patch.dict(os.environ, {"METIS_OWN_DOMAINS": "@realco.example"}):
            self.assertEqual(profiles.detect_party("Me <me@realco.example>")[0], "own")

    # 60. forwarder booking after the ready notice -> booked, with ETD/ETA,
    #     pickup date and booking ref; the job no.'s digits are not a PO; the
    #     booking ring is cleared on approval
    def test_forwarder_booking_end_to_end(self):
        self._ready("KES-7408251")
        self.assertEqual(len(timer.booking_exceptions(self.st, "2026-08-25")), 1)
        e = parse_file(os.path.join(SAMPLES, "mail_forwarder_booking.eml"))
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        ex = res["extraction"]
        self.assertEqual((ex.party, ex.forwarder_id, ex.supplier_id, ex.refs),
                         ("forwarder", "PELICAN", "KESTREL", ["7408251"]))
        ev = self.st.event(res["proposals"][0])
        self.assertEqual((ev["line_id"], ev["kind"]), ("KES-7408251", "booked"))
        self.assertEqual(__import__("json").loads(ev["payload"]),
                         {"etd": "2026-08-25", "eta": "2026-09-20",
                          "pickup_date": "2026-08-20", "booking_ref": "AKL1234567"})
        self.assertEqual(_prov(self.st, ev["event_id"])["party"], "forwarder:PELICAN")
        ln = self.st.approve(ev["event_id"], "Gimbo", e["date"])
        self.assertEqual((ln["status"], ln["etd"], ln["eta"]), ("booked", "2026-08-25", "2026-09-20"))
        self.assertEqual(timer.booking_exceptions(self.st, "2026-08-25"), [])

    # 61. forwarder says booked but the supplier never said ready -> a human
    def test_forwarder_booking_before_ready_routes_to_human(self):
        res = intake.run_intake(self.st, _fwd(BOOKING), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("record the supplier's ready notice first", res["reason"])

    # 62. revised ETA on a booked line: eta moves, status stays booked
    def test_forwarder_eta_revision(self):
        self._ready("KES-7408251")
        self._commit("KES-7408251", "booked", {"eta": "2026-09-15"})
        res = intake.run_intake(self.st, _fwd(
            "Please note the ETA is revised from 15/9/26 to 22/9/26 due to a vessel delay.\n"
            "Your ref: PO 7408251"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        ev = self.st.event(res["proposals"][0])
        self.assertEqual(ev["kind"], "transit_update")
        ln = self.st.approve(ev["event_id"], "Gimbo", "2026-08-26")   # decided after the booking
        self.assertEqual((ln["status"], ln["eta"]), ("booked", "2026-09-22"))

    # 63. departed -> shipped / in transit; supplier inferred from the labelled
    #     ref alone when the mail never names it
    def test_forwarder_departed_supplier_inferred(self):
        self._ready("KES-7408251")
        res = intake.run_intake(self.st, _fwd(
            "Your shipment has departed the origin port on board, ETA 20/9/26.\n"
            "Customer ref: PO 7408251"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        ex = res["extraction"]
        self.assertEqual((ex.supplier_id, ex.confidence["supplier"]), ("KESTREL", 0.75))
        ln = self.st.approve(res["proposals"][0], "Gimbo", "2026-08-26")   # decided after the ready
        self.assertEqual((ln["status"], ln["eta"]), ("in_transit", "2026-09-20"))

    # 64. a forwarder quote is not a booking: nothing written, clock keeps running
    def test_forwarder_quote_ignored(self):
        self._ready("KES-7408251")
        res = intake.run_intake(self.st, _fwd(
            "Please find our quotation for the collection from Kestrel Coatings, "
            "your ref PO 7408251. Rates valid 14 days."), NOW)
        self.assertTrue(res["ignored"])
        self.assertIn("booking clock keeps running", res["reason"])
        self.assertEqual(len(timer.booking_exceptions(self.st, "2026-08-25")), 1)

    # 65. a multi-line PO: the booking lands on the lines that are ready, the
    #     open one is left alone and recorded
    def test_forwarder_booking_multiline_po(self):
        self._ready("KES-7410355-1", "KES-7410355-3")
        res = intake.run_intake(self.st, _fwd(
            "Collection from Kestrel Coatings is booked for 20/8/26. Your ref: PO 7410355"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        lines = sorted(self.st.event(e)["line_id"] for e in res["proposals"])
        self.assertEqual(lines, ["KES-7410355-1", "KES-7410355-3"])
        self.assertEqual(_prov(self.st, res["proposals"][0])["po_lines_not_in_shipment"],
                         ["KES-7410355-2"])

    # 66. an ambiguous ETA is flagged, never guessed
    def test_forwarder_ambiguous_eta(self):
        self._ready("KES-7408251")
        res = intake.run_intake(self.st, _fwd(
            "Collection from Kestrel Coatings booked. ETA 03/04/27. Your ref: PO 7408251"), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("ambiguous eta", res["reason"])

    # 67. "ETA TBA" does not borrow the next date on the line
    def test_forwarder_eta_tba(self):
        self._ready("KES-7408251")
        res = intake.run_intake(self.st, _fwd(
            "Booking confirmed, ETA TBA, collection booked for 20/8/26. Your ref: PO 7408251"), NOW)
        self.assertFalse(res["unmatched"], res["reason"])
        self.assertEqual(res["extraction"].transit.get("pickup_date"), "2026-08-20")
        self.assertNotIn("eta", res["extraction"].transit)

    # 68. without a label nothing in a forwarder mail is a PO
    def test_forwarder_bare_numbers_not_refs(self):
        res = intake.run_intake(self.st, _fwd(
            "Booking confirmed for Kestrel Coatings, job AKL7408251, container MSKU7408251."), NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("names no PO of ours", res["reason"])

    # 69. .msg recipients are read; an older database gains etd/eta in place
    def test_msg_recipients_and_migration(self):
        e = parse_file(os.path.join(SAMPLES, "mail_ready_kestrel.msg"))
        self.assertEqual(e["to"], "Planning Team <planning@buyer.example>")
        import sqlite3
        from metis.store import Store
        path = os.path.join(self.tmp, "old.db")
        db = sqlite3.connect(path)
        db.executescript("CREATE TABLE delivery_lines (line_id TEXT PRIMARY KEY, supplier_id TEXT, "
                         "po_ref TEXT, line_ref TEXT, description TEXT, item_code TEXT, qty_ordered INTEGER, "
                         "order_date TEXT, status TEXT, promised_date TEXT, ready_date TEXT, updated_at TEXT);")
        db.close()
        st = Store(path)
        cols = {r["name"] for r in st.db.execute("PRAGMA table_info(delivery_lines)")}
        st.close()
        self.assertTrue({"etd", "eta"} <= cols)

    # 70. undo of a forwarder event restores the line exactly (eta cleared)
    def test_forwarder_event_undo_exact(self):
        self._ready("KES-7408251")
        eid = self.st.propose("KES-7408251", "booked", {"eta": "2026-09-20"}, {"source": "unit"}, NOW)
        self.st.approve(eid, "Gimbo", NOW)
        ln = self.st.undo(eid, NOW)
        self.assertEqual((ln["status"], ln["eta"]), ("ready_for_collection", None))


class IdempotentIntake(unittest.TestCase):
    """Fix 1 (Codex acceptance, 2026-12): importing the same mail twice used to
    double every draft (3 -> 6 for the multi-PO sample). Intake is now keyed
    on the MESSAGE (Message-ID, else a content digest), never the file."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.path = os.path.join(self.tmp, "t.db")
        self.st = seed.build(self.path)

    def tearDown(self):
        self.st.close()

    def _count(self, state=None):
        return len(self.st.events(state=state))

    def _copy(self, name, to):
        import shutil
        dst = os.path.join(self.tmp, to)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy(os.path.join(SAMPLES, name), dst)
        return dst

    def _read(self, path):
        e = parse_file(path)
        return intake.run_intake(self.st, e, e["date"], source_name=os.path.basename(path))

    # 71. the reported bug: same multi-PO mail, renamed and moved -> still 3 drafts
    @unittest.skipUnless(__import__("metis.mailreader", fromlist=["x"]).pdf_reader_available(),
                         "pdfplumber not installed")
    def test_multi_po_reimport_renamed_and_moved(self):
        first = self._read(self._copy("mail_ready_multi_kestrel.eml", "in/a.eml"))
        self.assertEqual(len(first["proposals"]), 3)
        again = self._read(self._copy("mail_ready_multi_kestrel.eml", "elsewhere/other-name.eml"))
        self.assertTrue(again["duplicate"])
        self.assertEqual(again["proposals"], first["proposals"])          # the first result
        self.assertEqual([e["state"] for e in again["events"]], ["draft"] * 3)
        self.assertEqual(self._count("draft"), 3)
        self.assertEqual(self.st.intake_record(again["intake"]["msg_key"])["attempts"], 2)

    # 72. a restart (new process = new connection) still recognises it; .msg too
    def test_reimport_after_restart_msg(self):
        src = os.path.join(SAMPLES, "mail_ready_kestrel.msg")
        first = self._read(src)
        self.assertEqual(len(first["proposals"]), 1)
        self.assertEqual(first["intake"]["key_kind"], "content")         # sample has no Message-ID
        self.st.close()
        from metis.store import Store
        self.st = Store(self.path)
        again = self._read(self._copy("mail_ready_kestrel.msg", "x/y.msg"))
        self.assertTrue(again["duplicate"])
        self.assertEqual(again["proposals"], first["proposals"])
        self.assertEqual(self._count(), 1)

    # 73. the same mail exported as .eml and as .msg shares its Message-ID
    def test_eml_and_msg_share_message_id(self):
        sys.path.insert(0, HERE)
        import build_samples as bs
        from email.message import EmailMessage
        from email.policy import SMTP
        mid = "<20260818141909.4471@mail.kestrel.example>"
        m = EmailMessage()
        m["From"] = "Dispatch Desk <dispatch@kestrel.example>"
        m["To"] = "planning@buyer.example"
        m["Date"] = "Tue, 18 Aug 2026 14:19:09 +0000"
        m["Subject"] = "Sets from plant - Delivery# 20451 / PO# 7408251 - Sea Freight"
        m["Message-ID"] = mid
        m.set_content(bs.READY_PLAIN)
        eml = os.path.join(self.tmp, "a.eml")
        with open(eml, "wb") as f:
            f.write(m.as_bytes(policy=SMTP))
        msg = os.path.join(self.tmp, "a.msg")
        with open(msg, "wb") as f:
            f.write(bs.build_msg(message_id=mid))
        first = self._read(eml)
        self.assertEqual(first["intake"]["key_kind"], "message-id")
        again = self._read(msg)
        self.assertTrue(again["duplicate"], again["reason"])
        self.assertEqual(self._count(), 1)

    # 74. a reused Message-ID on a different mail is a conflict for a human
    def test_reused_message_id_is_a_conflict(self):
        a = parse_text("Subject: Order 7408251\nFrom: dispatch@kestrel.example\n"
                       "Message-ID: <same@kestrel.example>\n---BODY---\n"
                       "Order 7408251 is ready for collection.\n")
        b = parse_text("Subject: Order 7409762\nFrom: dispatch@kestrel.example\n"
                       "Message-ID: <same@kestrel.example>\n---BODY---\n"
                       "Order 7409762 is ready for collection.\n")
        self.assertEqual(len(intake.run_intake(self.st, a, NOW)["proposals"]), 1)
        res = intake.run_intake(self.st, b, NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("Message-ID already used", res["reason"])
        self.assertEqual(self._count(), 1)

    # 75. a NEW mail with the same subject and PO is processed, and the
    #     reviewer is told a draft from the earlier mail is still waiting
    def test_new_mail_same_subject_same_po_is_processed(self):
        r1 = intake.run_intake(self.st, _kestrel("Order 7408251 is ready for collection."), NOW)
        r2 = intake.run_intake(self.st, _kestrel(
            "Order 7408251 is ready for collection. Pick up ref 20452."), NOW)
        self.assertFalse(r2["duplicate"])
        self.assertEqual(len(r2["proposals"]), 1)
        prov = json.loads(self.st.event(r2["proposals"][0])["provenance"])
        self.assertEqual(prov["pending_drafts_on_line"], r1["proposals"])
        self.assertEqual(self._count("draft"), 2)

    # 76. sent to a human for a missing order line -> retried once it exists
    def test_human_routed_mail_retries_after_data_fixed(self):
        mail = _kestrel("Order 7499001 is ready for collection.", subject="Order 7499001")
        r1 = intake.run_intake(self.st, mail, NOW)
        self.assertTrue(r1["unmatched"])
        self.assertEqual(self.st.intake_record(r1["intake"]["msg_key"])["outcome"], "human")
        self.st.add_line("KES-7499001", "KESTREL", "7499001", "7499001", "spray tip set", 10, "2026-06-20")
        r2 = intake.run_intake(self.st, mail, NOW)
        self.assertFalse(r2["unmatched"], r2["reason"])
        self.assertTrue(r2["intake"]["retry_of_human"])
        self.assertEqual(len(r2["proposals"]), 1)
        r3 = intake.run_intake(self.st, mail, NOW)                    # now it is drafted: no more
        self.assertTrue(r3["duplicate"])
        rec = self.st.intake_record(r1["intake"]["msg_key"])
        self.assertEqual((rec["outcome"], rec["attempts"]), ("drafted", 3))
        self.assertEqual(self._count(), 1)

    # 77. approved / rejected / undone drafts are never reopened by a re-read
    def test_decided_drafts_not_reopened(self):
        mail = _kestrel("Orders 7408251 and 7409762 are ready for collection.")
        r1 = intake.run_intake(self.st, mail, NOW)
        a, b = r1["proposals"]
        self.st.approve(a, "fixture-reviewer", NOW)
        self.st.reject(b, "wrong", NOW)
        before = {ln["line_id"]: (ln["status"], ln["ready_date"]) for ln in self.st.lines()}
        r2 = intake.run_intake(self.st, mail, NOW)
        self.assertTrue(r2["duplicate"])
        self.assertEqual({e["state"] for e in r2["events"]}, {"committed", "rejected"})
        self.st.undo(a, NOW)
        r3 = intake.run_intake(self.st, mail, NOW)
        self.assertEqual([e["state"] for e in r3["events"]], ["reversed", "rejected"])
        self.assertEqual(self._count("draft"), 0)
        self.assertEqual(self.st.line("KES-7408251")["status"], "open")   # undo held
        self.assertEqual(before["KES-7409762"], (self.st.line("KES-7409762")["status"],
                                                 self.st.line("KES-7409762")["ready_date"]))

    # 78. a crash between two drafts of one mail leaves nothing; retry is clean
    def test_interrupted_intake_rolls_back(self):
        mail = _kestrel("Orders 7408251 and 7409762 are ready for collection.")
        real, calls = self.st.propose, []

        def boom(*a, **k):
            calls.append(1)
            if len(calls) == 2:
                raise RuntimeError("power cut")
            return real(*a, **k)
        self.st.propose = boom
        with self.assertRaises(RuntimeError):
            intake.run_intake(self.st, mail, NOW)
        self.st.propose = real
        self.assertEqual(self._count(), 0)                 # not one of two
        self.assertEqual(self.st.intake_records(), [])     # and no ledger row
        r = intake.run_intake(self.st, mail, NOW)
        self.assertEqual(len(r["proposals"]), 2)
        self.assertEqual(self._count(), 2)

    # 79. eight processes-worth of connections import the same mail at once
    def test_concurrent_imports_write_once(self):
        import threading
        from metis.store import Store
        mail = _kestrel("Orders 7408251 and 7409762 are ready for collection.")
        n, barrier, out, errs = 8, threading.Barrier(8), [], []

        def worker():
            st = Store(self.path)
            try:
                barrier.wait()
                out.append(intake.run_intake(st, dict(mail), NOW))
            except Exception as e:      # noqa: BLE001 — surfaced below
                errs.append(e)
            finally:
                st.close()
        ts = [threading.Thread(target=worker) for _ in range(n)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.assertEqual(errs, [])
        self.assertEqual(sum(1 for r in out if not r["duplicate"]), 1)
        self.assertEqual(self._count("draft"), 2)
        self.assertEqual(self._count("committed"), 0)              # nothing auto-commits
        self.assertEqual({ln["status"] for ln in self.st.lines()}, {"open"})


class BusinessRules(unittest.TestCase):
    """Fix 2 (Codex acceptance, 2026-12), writer entry point: multi-PO mail with
    each PO's own delivery numbers; ready is not shipped; documents never move
    a date; an apology for a slow reply is not a delay; the buyer's RDD is not
    the supplier's promise."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    def _run(self, body, subject="Kestrel delivery"):
        return intake.run_intake(self.st, _kestrel(body, subject=subject), NOW)

    def _drafts(self, res):
        out = {}
        for eid in res["proposals"]:
            ev = self.st.event(eid)
            out[ev["line_id"]] = (ev["kind"], json.loads(ev["payload"]),
                                  json.loads(ev["provenance"]).get("delivery_refs"))
        return out

    # 80. two POs, three deliveries, spelled "PO  " / "PO#": both POs, each its own deliveries
    def test_two_pos_three_deliveries_double_space_and_hash(self):
        res = self._run("Delivery# 20511 for PO  7408251 is ready for collection.\n"
                        "Delivery# 20512 and Delivery# 20513 for PO#7409762 are ready for collection.")
        d = self._drafts(res)
        self.assertEqual(d["KES-7408251"][2], ["20511"])
        self.assertEqual(d["KES-7409762"][2], ["20512", "20513"])
        self.assertEqual({v[0] for v in d.values()}, {"ready_for_collection"})

    # 81. "PO:" / "Po_" in one sentence, deliveries in brackets after each PO
    def test_two_pos_colon_underscore_one_sentence(self):
        res = self._run("Goods for PO:7408251 (Delivery# 20511) and Po_7409762 "
                        "(Delivery# 20512, 20513) are ready for collection.")
        d = self._drafts(res)
        self.assertEqual((d["KES-7408251"][2], d["KES-7409762"][2]), (["20511"], ["20512", "20513"]))

    # 82. deliveries that can't be tied to one PO -> a human, nothing written
    def test_ambiguous_delivery_assignment_goes_to_human(self):
        for body in ("Deliveries 20511 and 20512 for PO 7408251 and PO 7409762 are ready for collection.",
                     "Orders 7408251 and 7409762 are ready for collection. Delivery# 20514 also packed."):
            res = self._run(body)
            self.assertTrue(res["unmatched"], body)
            self.assertIn("which delivery numbers belong to which PO", res["reason"])
        self.assertEqual(self.st.events(), [])

    # 83. ready vs shipped stay apart: "ready for dispatch" is ready, a mixed mail is a human
    def test_ready_for_dispatch_is_not_shipped(self):
        d = self._drafts(self._run("Order 7408251 is ready for dispatch.", subject="Order 7408251"))
        self.assertEqual(d["KES-7408251"][0], "ready_for_collection")
        res = self._run("Delivery# 20511 for PO 7408251 is ready for collection.\n"
                        "Delivery# 20512 for PO 7409762 has shipped today.")
        self.assertTrue(res["unmatched"])
        self.assertIn("7408251=ready_notice, 7409762=shipment_notice", res["reason"])

    # 84. commercial invoice + packing slip: no date change, whatever dates they carry
    def test_invoice_and_packing_slip_never_change_a_date(self):
        res = intake.run_intake(self.st, _with_atts(
            "Please find attached the commercial invoice and packing slip for order 7408251.",
            [("CI-88120.txt", "COMMERCIAL INVOICE No 88120\nPO 7408251\n"
                              "Invoice date 20/08/2026  Due date 19/09/2026\nTotal USD 4,210.00"),
             ("packing-slip-20511.txt", "PACKING SLIP Delivery 20511\nPO 7408251\n"
                                        "Ship date 21/08/2026\n5511931 10 EA")]), NOW)
        self.assertTrue(res["unmatched"])
        self.assertEqual(res["extraction"].message_type, "invoice")
        self.assertIn("documents never change a delivery date", res["reason"])
        # with a shipping statement in the body the documents still don't move the date
        res = intake.run_intake(self.st, _with_atts(
            "Order 7408251 has shipped 20/08/2026. Packing slip attached.",
            [("packing-slip-20511.txt", "PACKING SLIP\nPO 7408251\nDelivery date 30/09/2026")]), NOW)
        self.assertEqual(res["extraction"].message_type, "shipment_notice")
        self.assertEqual([e["kind"] for e in self.st.events()], ["shipped"])
        self.assertNotIn("2026-09-30", self.st.events()[0]["payload"])     # the slip's date moved nothing

    # 85. "apologies for the delay in replying" + a standard lead time: not a reschedule
    def test_apology_and_lead_time_is_not_a_delay(self):
        res = self._run("Apologies for the delay in replying.\n"
                        "Order 7408251 is confirmed with our standard lead time of four weeks.",
                        subject="RE: Order 7408251")
        self.assertEqual(res["extraction"].message_type, "confirmation")
        self.assertTrue(res["unmatched"])
        self.assertIn("lead time, not a date", res["reason"])
        d = self._drafts(self._run("Sorry for the late reply. Order 7408251 confirmed, standard lead "
                                   "time 4 weeks, ready 21/09/2026.", subject="RE: Order 7408251"))
        self.assertEqual(d["KES-7408251"][:2], ("confirmed", {"promised_date": "2026-09-21"}))

    # 86. ...and a real delay is still a reschedule (the positive case)
    def test_real_delay_is_a_reschedule(self):
        d = self._drafts(self._run("Unfortunately order 7408251 is delayed due to a raw material "
                                   "shortage. The new ready date is 21/09/2026.",
                                   subject="RE: Order 7408251"))
        self.assertEqual(d["KES-7408251"][:2], ("date_change", {"promised_date": "2026-09-21"}))

    # 87. RDD-19/10 is OUR requested date: no promise, no item, year not invented
    def test_rdd_is_buyers_requested_date(self):
        res = self._run("Order 7408251 confirmed. Noted your RDD-19/10, we will do our best.",
                        subject="RE: Order 7408251")
        self.assertTrue(res["unmatched"])
        self.assertIn("RDD-19/10 is our requested date", res["reason"])
        rq = res["extraction"].requested[0]
        self.assertEqual((rq["date"], rq["iso"]), ("19/10", None))
        self.assertIn("year not stated", rq["note"])
        # with the supplier's own date beside it, the supplier's date is the one drafted
        res = self._run("Order 7408251 confirmed, ready 21/09/2026. Your RDD-19/10/2026 noted.",
                        subject="RE: Order 7408251")
        d = self._drafts(res)
        self.assertEqual(d["KES-7408251"][1], {"promised_date": "2026-09-21"})
        prov = json.loads(self.st.event(res["proposals"][0])["provenance"])
        self.assertEqual(prov["buyer_requested_dates"][0]["iso"], "2026-10-19")


PDF_OK = __import__("metis.mailreader", fromlist=["x"]).pdf_reader_available()

DELAY_NOTICE = [
    "DELAY NOTICE  -  Pelican Freight (fictional)",
    "Shipment EMQ1234567   Your ref: PO 7408251",
    "Port of loading: Port Kestrel",
    "Port of discharge: Ember Quay",
    "Leg 1  Port Kestrel -> Cinder Reach   ETD 02 Sep 2026   ETA 14 Sep 2026",
    "Leg 2  Cinder Reach -> Ember Quay   ETD 19 Sep 2026   ETA 06 Oct 2026 (was 28 Sep 2026)",
    "Reason: connecting vessel omitted the Cinder Reach call; cargo rolled to the next sailing.",
]


def _thread_history(n):
    """fictional Outlook-quoted history, ~n chars, full of OLD dates and another PO"""
    h, i = "", 0
    while len(h) < n:
        h += (f"\nFrom: Dispatch Desk <dispatch@kestrel.example>\nSent: Monday, {1 + i % 28} June 2026 09:00\n"
              f"To: Planning Team <planning@buyer.example>\nSubject: RE: Order 7408251\n\n"
              f"Earlier note {i}: order 7409762 was expected {1 + i % 28}/06/2026. "
              + "Background about pallet labels and packaging. " * 8 + "\n")
        i += 1
    return h


class LongMailAndEvidence(unittest.TestCase):
    """Fix 3 (Codex acceptance, 2026-12): a thread over 16,000 characters and a
    multi-leg delay notice PDF. Nothing is truncated silently, the ETA taken is
    the DESTINATION port's, it carries its source line, and no date is guessed."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    def _booked(self, lid="KES-7408251"):
        for kind, payload in (("ready_for_collection", {"ready_date": "2026-08-18"}),
                              ("booked", {"etd": "2026-09-02"})):
            self.st.approve(self.st.propose(lid, kind, payload, {"source": "unit"}, NOW), "fixture-reviewer", NOW)

    def _fwd_mail(self, pdf_lines, body="Please see the attached delay notice for your shipment.\n"
                                         "Your ref: PO 7408251", name="delay-notice-EMQ1234567.pdf"):
        from email.message import EmailMessage
        from email.policy import SMTP
        sys.path.insert(0, HERE)
        from pdf_writer import minimal_pdf
        m = EmailMessage()
        m["From"] = "Ops <ops@pelican-freight.example>"
        m["To"] = "planning@buyer.example"
        m["Date"] = "Fri, 11 Sep 2026 08:00:00 +0000"
        m["Subject"] = "Delay notice - your ref PO 7408251"
        m.set_content(body)
        m.add_attachment(minimal_pdf(pdf_lines), maintype="application", subtype="pdf", filename=name)
        path = os.path.join(self.tmp, "fwd.eml")
        with open(path, "wb") as f:
            f.write(m.as_bytes(policy=SMTP))
        e = parse_file(path)
        return intake.run_intake(self.st, e, e["date"], source_name="fwd.eml")

    # 88. the destination-port ETA, not the transhipment leg's or the old value, with its source line
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_delay_pdf_takes_destination_eta_with_source(self):
        self._booked()
        res = self._fwd_mail(DELAY_NOTICE)
        self.assertFalse(res["unmatched"], res["reason"])
        ev = self.st.event(res["proposals"][0])
        self.assertEqual((ev["kind"], json.loads(ev["payload"])), ("transit_update", {"eta": "2026-10-06"}))
        prov = json.loads(ev["provenance"])
        self.assertIn("delay-notice-EMQ1234567.pdf line 6", prov["eta_source"])
        self.assertIn("(destination Ember Quay)", prov["eta_source"])
        doc = next(d for d in prov["documents"] if d["kind"] == "transport_schedule")
        self.assertEqual([(l["to"], l["eta"]["iso"]) for l in doc["fields"]["legs"]],
                         [("Cinder Reach", "2026-09-14"), ("Ember Quay", "2026-10-06")])
        self.assertEqual(self.st.line("KES-7408251")["eta"], None)          # still a draft

    # 89. a destination ETA that could be D/M or M/D is not guessed
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_delay_pdf_ambiguous_eta_goes_to_human(self):
        self._booked()
        lines = DELAY_NOTICE[:5] + ["Leg 2  Cinder Reach -> Ember Quay   ETD 19 Sep 2026   ETA 06/10/2026"]
        res = self._fwd_mail(lines)
        self.assertTrue(res["unmatched"])
        self.assertIn("could be D/M or M/D", res["reason"])
        self.assertEqual(self.st.events(state="draft"), [])

    # 90. no destination port -> no leg's ETA is ours; the buyer is told why
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_delay_pdf_without_destination_goes_to_human(self):
        self._booked()
        res = self._fwd_mail([l for l in DELAY_NOTICE if not l.startswith("Port of discharge")])
        self.assertTrue(res["unmatched"])
        self.assertIn("states no destination port", res["reason"])
        self.assertIn("delay-notice-EMQ1234567.pdf", res["reason"])

    # 91. the mail and the notice disagree on the ETA -> a human
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_mail_and_notice_disagree(self):
        self._booked()
        res = self._fwd_mail(DELAY_NOTICE, body="Revised ETA 30 Sep 2026, see attached delay notice.\n"
                                                "Your ref: PO 7408251")
        self.assertTrue(res["unmatched"])
        self.assertIn("mail says ETA 2026-09-30 but delay-notice-EMQ1234567.pdf line 6", res["reason"])

    # 92. a PDF read only in part is flagged, never treated as read
    def test_partly_read_pdf_is_flagged(self):
        e = _kestrel("Order 7408251 is ready for collection.")
        e["attachments"] = [{"filename": "PL20451.pdf", "text": "PACKING LIST\nPO 7408251",
                             "read_note": "only the first 50 of 64 PDF pages were read"}]
        res = intake.run_intake(self.st, e, NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("PL20451.pdf: only the first 50 of 64 PDF pages were read", res["reason"])
        from metis import mailreader
        if PDF_OK:
            sys.path.insert(0, HERE)
            from pdf_writer import minimal_pdf
            text, note = mailreader.pdf_read(minimal_pdf(["page one"]), max_pages=0)
            self.assertEqual(note, "only the first 0 of 1 PDF pages were read")

    # 93. a supplier's delay notice moves the arrival, not the promise: a human, told what it says
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_supplier_delay_notice_goes_to_human_with_its_eta(self):
        sys.path.insert(0, HERE)
        from pdf_writer import minimal_pdf
        from metis.mailreader import pdf_text
        e = _kestrel("Order 7408251 is delayed, please see the attached schedule.")
        e["attachments"] = [{"filename": "revised-schedule.pdf", "text": pdf_text(minimal_pdf(DELAY_NOTICE))}]
        res = intake.run_intake(self.st, e, NOW)
        self.assertTrue(res["unmatched"])
        self.assertIn("destination ETA 06 Oct 2026 (Ember Quay, line 6)", res["reason"])
        self.assertEqual(self.st.events(), [])

    # 94. a thread over 16,000 characters: the newest reply is read, the quoted history is
    #     reported (not silently dropped) and its old dates / other PO change nothing
    def test_long_thread_reads_newest_and_reports_history(self):
        from email.message import EmailMessage
        from email.policy import SMTP
        m = EmailMessage()
        m["From"] = "Dispatch Desk <dispatch@kestrel.example>"
        m["To"] = "planning@buyer.example"
        m["Date"] = "Tue, 18 Aug 2026 14:19:09 +0000"
        m["Subject"] = "RE: Order 7408251"
        body = "Dear Planning Team\n\nOrder 7408251 is ready for collection.\n\nBest regards,\nDispatch Desk\n"
        m.set_content(body + _thread_history(20000))
        path = os.path.join(self.tmp, "long.eml")
        with open(path, "wb") as f:
            f.write(m.as_bytes(policy=SMTP))
        e = parse_file(path)
        self.assertGreater(len(e["body"]), 16000)
        res = intake.run_intake(self.st, e, e["date"])
        self.assertFalse(res["unmatched"], res["reason"])
        ev = self.st.event(res["proposals"][0])
        self.assertEqual((ev["line_id"], ev["kind"]), ("KES-7408251", "ready_for_collection"))
        th = json.loads(ev["provenance"])["thread"]
        self.assertGreater(th["quoted_history_not_read"], 16000)
        self.assertEqual(th["chars"], th["newest_message_chars"] + th["quoted_history_not_read"])



class RoundTwoEvidenceRoles(unittest.TestCase):
    """Codex acceptance round 2 (2026-12-06): each counter-example that drafted a
    wrong date or dropped a PO / batch number, now routed correctly."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    def _run(self, body, subject="Kestrel delivery", atts=None):
        e = _with_atts(body, atts, subject=subject) if atts else _kestrel(body, subject=subject)
        return intake.run_intake(self.st, e, NOW)

    def _drafts(self, res):
        out = {}
        for eid in res["proposals"]:
            ev = self.st.event(eid)
            out[ev["line_id"]] = (ev["kind"], json.loads(ev["payload"]),
                                  json.loads(ev["provenance"]).get("delivery_refs"))
        return out

    # 95. "P.O. No. 7409762" is the second PO: both POs keep their own deliveries
    def test_po_no_spelling_is_a_po(self):
        d = self._drafts(self._run("Delivery# 83140 for PO#7408251 is ready for collection.\n"
                                   "Delivery# 83141 and 83142 for P.O. No. 7409762 are ready for collection."))
        self.assertEqual((d["KES-7408251"][2], d["KES-7409762"][2]), (["83140"], ["83141", "83142"]))

    # 96. a PO the supplier format can't read is never dropped silently
    def test_unreadable_po_marker_goes_to_a_human(self):
        res = self._run("PO 7408251 is ready for collection. PO 740825 will follow next week.")
        self.assertTrue(res["unmatched"])
        self.assertIn('names PO "PO 740825"', res["reason"])
        self.assertEqual(self.st.events(), [])

    # 97. "Delivery No." / "Delivery-" / "DN-" keep their numbers; either/or stays unassigned
    def test_delivery_spellings_and_either_or(self):
        for body in ("Delivery No. 83140 for PO:7408251 is ready for collection.\n"
                     "Delivery No. 83141 and 83142 for Po_7409762 are ready for collection.",
                     "Delivery-83140 for PO:7408251 is ready for collection.\n"
                     "Delivery DN-83141 and DN-83142 for Po_7409762 are ready for collection."):
            st = seed.build(":memory:")
            res = intake.run_intake(st, _kestrel(body), NOW)
            got = {st.event(e)["line_id"]: json.loads(st.event(e)["provenance"]).get("delivery_refs")
                   for e in res["proposals"]}
            self.assertEqual(got, {"KES-7408251": ["83140"], "KES-7409762": ["83141", "83142"]}, body)
            st.close()
        res = self._run("Delivery# 83140 is ready for collection under either PO#7408251 or Po_7409762. "
                        "Please verify which order.")
        self.assertTrue(res["unmatched"])
        self.assertIn("83140 is offered to more than one PO", res["reason"])
        self.assertEqual(res["extraction"].evidence["unassigned_deliveries"], ["83140"])
        self.assertEqual(self.st.events(), [])

    # 98. "ready to be shipped on" is ready, not shipped; a supplier's shipped date is an ETD
    def test_ready_to_be_shipped_and_shipped_payload(self):
        d = self._drafts(self._run("PO 7408251 is ready to be shipped on 21/09/2026."))
        self.assertEqual(d["KES-7408251"][:2], ("ready_for_collection", {"ready_date": "2026-09-21"}))
        st = seed.build(":memory:")
        res = intake.run_intake(st, _kestrel("PO:7408251 shipped on 23/09/2026."), NOW)
        self.assertEqual(json.loads(st.event(res["proposals"][0])["payload"]), {"etd": "2026-09-23"})
        st.close()

    # 99. a COMMERCIAL INVOICE named "confirmation-…": the title wins, a human checks,
    #     and the payment due date is never a promise
    def test_invoice_named_like_confirmation(self):
        res = self._run("PO 7408251 confirmed. Please see attached documents.",
                        atts=[("confirmation-83140.pdf", "COMMERCIAL INVOICE\nPO 7408251\nPayment due 28/11/2026"),
                              ("packing-slip-83140.pdf", "PACKING SLIP\nPO 7408251")])
        self.assertTrue(res["unmatched"])
        self.assertIn("named like a order acknowledgement but its title says invoice", res["reason"])
        self.assertEqual(self.st.events(), [])

    # 100. "On … wrote:" + ">" quoted history: its old date is not this mail's promise
    def test_quoted_history_date_is_not_read(self):
        body = ("PO 7408251 confirmed. Date to be advised.\nOn Monday the fixture desk wrote:\n"
                "> Former estimate was 17/02/2026.\n" + "> Packaging details.\n" * 870)
        res = self._run(body)
        self.assertTrue(res["unmatched"])
        self.assertNotIn("2026-02-17", json.dumps(res["extraction"].__dict__, default=str))
        self.assertGreater(res["extraction"].evidence["thread"]["quoted_history_not_read"], 16000)

    # 101. "RDD-2026-10-19" (year first) is our requested date, never their promise
    def test_year_first_rdd(self):
        res = self._run("PO 7408251 confirmed. Your RDD-2026-10-19.")
        self.assertTrue(res["unmatched"])
        self.assertEqual(res["extraction"].requested[0]["iso"], "2026-10-19")
        d = self._drafts(self._run("PO 7408251 confirmed for 24/09/2026. Your RDD-2026-10-19.",
                                   subject="Kestrel delivery 2"))
        self.assertEqual(d["KES-7408251"][:2], ("confirmed", {"promised_date": "2026-09-24"}))

    # 102. delay notice: TBC / TBA / an old value / two destination ports -> a human, no date taken
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_schedule_pending_old_and_two_ports(self):
        legs = ["DELAY NOTICE", "Your ref: PO 7408251", "Port of discharge: Ember Quay",
                "Leg 1  Lantern Bay -> Cinder Reach   ETD 14 Oct 2026   ETA 22 Oct 2026",
                "Leg 2  Cinder Reach -> Ember Quay   ETD 23 Oct 2026"]
        cases = {
            "not known yet": legs + ["Destination ETA: TBC. Next review: 12 Nov 2026"],
            "not known yet (line 7": legs + ["Previous destination ETA: 02 Nov 2026",
                                             "Revised destination ETA: TBA"],
            "more than one destination port": legs[:3] + ["Port of discharge: Cinder Reach"] + legs[3:-1]
                                              + [legs[-1] + " ETA 09 Nov 2026"],
        }
        for why, lines in cases.items():
            t = LongMailAndEvidence(methodName="runTest")
            t.tmp, t.st = self.tmp, seed.build(":memory:")
            t._booked()
            n = len(t.st.events())
            res = t._fwd_mail(lines)
            self.assertTrue(res["unmatched"], why)
            self.assertIn(why, res["reason"])
            self.assertEqual(len(t.st.events()), n, why)
            t.st.close()
        t = LongMailAndEvidence(methodName="runTest")
        t.tmp, t.st = self.tmp, seed.build(":memory:")
        t._booked()
        res = t._fwd_mail(legs[:2] + ["Discharge port (POD) = Ember Quay"] + legs[3:]
                          + ["Destination ETA: 09 Nov 2026 (was 02 Nov 2026)"])
        self.assertEqual(json.loads(t.st.event(res["proposals"][0])["payload"]), {"eta": "2026-11-09"})
        t.st.close()


class RoundTwoIdentity(unittest.TestCase):
    """Codex acceptance round 2: "is this the same message?" cases the key alone
    answered wrongly. Each now either deduplicates or stops for a human — a
    decided draft never comes back, a new fact is never swallowed."""

    SENDER, SUBJECT = "dispatch@kestrel.example", "Fixture bulletin"

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.st = seed.build(os.path.join(self.tmp, "t.db"))

    def tearDown(self):
        self.st.close()

    def _eml(self, name, body, mid=None, date="Fri, 18 Sep 2026 10:00:00 +0000"):
        from email.message import EmailMessage
        from email.policy import SMTP
        m = EmailMessage()
        m["Subject"], m["From"], m["To"], m["Date"] = self.SUBJECT, self.SENDER, "planning@buyer.example", date
        if mid:
            m["Message-ID"] = mid
        m.set_content(body)
        path = os.path.join(self.tmp, name)
        with open(path, "wb") as f:
            f.write(m.as_bytes(policy=SMTP))
        return path

    def _msg(self, name, body, mid=None):
        from datetime import datetime, timezone
        sys.path.insert(0, HERE)
        from cfb_writer import write_cfb, msg_tree
        clock = datetime(2026, 9, 18, 10, tzinfo=timezone.utc)
        ft = int((clock - datetime(1601, 1, 1, tzinfo=timezone.utc)).total_seconds() * 10**7)
        path = os.path.join(self.tmp, name)
        with open(path, "wb") as f:
            f.write(write_cfb(msg_tree(self.SUBJECT, "Fixture Desk", self.SENDER, body, ft, [], message_id=mid)))
        return path

    def _read(self, path):
        e = parse_file(path)
        return intake.run_intake(self.st, e, e["date"], source_name=os.path.basename(path))

    def _states(self):
        return sorted(e["state"] for e in self.st.events())

    # 103. same Message-ID, same sender and subject, but it now says "shipped": a conflict, not a duplicate
    def test_reused_id_with_new_facts_is_held(self):
        self._read(self._eml("a.eml", "PO 7408251 is ready for collection.", mid="<A@fixture.example>"))
        res = self._read(self._eml("b.eml", "PO 7408251 shipped on 24/09/2026.", mid="<A@fixture.example>"))
        self.assertTrue(res["unmatched"])
        self.assertFalse(res["duplicate"])
        self.assertIn("says something different now", res["reason"])
        self.assertEqual(self._states(), ["draft"])
        held = self.st.intake_records(outcome="human")
        self.assertEqual(len(held), 1)
        self.assertEqual(held[0]["last_source"], "b.eml")
        self.assertIn("#conflict:", held[0]["msg_key"])
        self._read(self._eml("b2.eml", "PO 7408251 shipped on 24/09/2026.", mid="<A@fixture.example>"))
        self.assertEqual(self.st.intake_records(outcome="human")[0]["attempts"], 2)   # counted, not re-decided

    # 104. no Message-ID, same text, sent the same day at 10:00 and 17:40: two messages
    def test_no_id_same_day_different_time_is_new(self):
        self._read(self._eml("am.eml", "PO 7408251 is ready for collection."))
        res = self._read(self._eml("pm.eml", "PO 7408251 is ready for collection.",
                                   date="Fri, 18 Sep 2026 17:40:00 +0000"))
        self.assertFalse(res["duplicate"])
        self.assertEqual(len(res["proposals"]), 1)
        self.assertEqual(json.loads(self.st.event(res["proposals"][0])["provenance"])["pending_drafts_on_line"], [1])

    # 105. Message-ID domain case is ignored; a left side differing only in case is asked about
    def test_message_id_case(self):
        first = self._read(self._eml("a.eml", "PO 7408251 is ready for collection.", mid="<Mix81@FIXTURE.EXAMPLE>"))
        self.st.reject(first["proposals"][0], "fixture decision", NOW)
        again = self._read(self._msg("a.msg", "PO 7408251 is ready for collection.", mid="Mix81@fixture.example"))
        self.assertTrue(again["duplicate"])
        self.assertEqual([e["state"] for e in again["events"]], ["rejected"])
        case = self._read(self._msg("b.msg", "PO 7408251 is ready for collection.", mid="mix81@fixture.example"))
        self.assertTrue(case["unmatched"])
        self.assertIn("differing only in letter case", case["reason"])
        self.assertEqual(self._states(), ["rejected"])

    # 106. no Message-ID, .eml then a .msg rendered slightly differently, the first already rejected
    def test_near_duplicate_after_decision_is_held(self):
        first = self._read(self._eml("a.eml", "PO 7408251 is ready for collection."))
        self.st.reject(first["proposals"][0], "fixture decision", NOW)
        res = self._read(self._msg("a.msg", "PO 7408251 is ready for collection.\n[inline logo]"))
        self.assertTrue(res["unmatched"])
        self.assertIn("#1 rejected", res["reason"])
        self.assertIn("same minute", res["reason"])
        self.assertEqual(self._states(), ["rejected"])

    # 107. a database written before message keys existed: replaying its mail never reopens a decision
    def test_pre_upgrade_events_are_not_redrafted(self):
        e = parse_file(os.path.join(SAMPLES, "mail_ready_kestrel.eml"))
        legacy = self.st.propose("KES-7408251", "ready_for_collection", {"ready_date": e["date"]},
                                 {"source": "mail_ready_kestrel.eml", "extractor": "regex-v0"}, e["date"])
        self.st.reject(legacy, "fixture decision", e["date"])
        res = intake.run_intake(self.st, e, e["date"], source_name="renamed.eml")
        self.assertTrue(res["unmatched"])
        self.assertIn("before this version recorded message keys", res["reason"])
        self.assertIn(f"event #{legacy}", res["reason"])
        self.assertEqual(self._states(), ["rejected"])


class RoundThreeGate(unittest.TestCase):
    """Codex acceptance round 3: drafts come only from sentences Metis reads
    safely. A fact sentence with a negation, a condition, an old or a
    not-yet-known value goes to a human with that sentence, no value proposed;
    quoted (">") lines never supply a ref, qty or date."""

    setUp, tearDown = RoundTwoEvidenceRoles.setUp, RoundTwoEvidenceRoles.tearDown
    _run, _drafts = RoundTwoEvidenceRoles._run, RoundTwoEvidenceRoles._drafts

    def _held(self, body, why, **kw):
        res = self._run(body, **kw)
        self.assertTrue(res["unmatched"], body)
        self.assertEqual(res["proposals"], [], body)
        self.assertIn(why, res["reason"], body)
        return res

    # 108. negated / not-yet-known / conditional fact sentences: no draft, the sentence quoted
    def test_risky_fact_sentence(self):
        self._held("PO 7408251 is not ready to be shipped. We will advise when it is ready.", 'says "not"')
        self._held("PO 7408251 can ship on 21/09/2026 if you confirm the artwork.", 'says "if"')
        self._held("PO 7408251 delivery date is still pending, previously 24/09/2026.", "not read as a fact")
        # a courtesy line carries the same words without touching a fact
        d = self._drafts(self._run("PO 7408251 is ready for collection.\n"
                                   "Please do not hesitate to contact us if you have any questions about PO 7408251."))
        self.assertEqual(d["KES-7408251"][0], "ready_for_collection")

    # 109. quoted history supplies no PO, quantity or date
    def test_quoted_lines_are_not_evidence(self):
        for body in ("PO 7408251 is ready for collection.\n> Previous PO 7409762 was ready for collection.",
                     "PO 7408251 is ready for collection.\n> Qty 800 was quoted previously."):
            res = self._run(body)
            self.assertEqual(list(self._drafts(res)), ["KES-7408251"], body)
            self.assertIsNone(res["extraction"].qty, body)

    # 110. buyer dates with "=", ready-to-be-loaded-and-shipped, shipped + ETA only, a date is no batch
    def test_roles_round_three(self):
        self._held("PO 7408251 confirmed. Your RDD = 2026-10-19.", "our requested date")
        d = self._drafts(self._run("PO 7408251 is ready to be loaded and shipped on 21/09/2026."))
        self.assertEqual(d["KES-7408251"][:2], ("ready_for_collection", {"ready_date": "2026-09-21"}))
        self._held("PO 7408251 shipped. ETA 24/09/2026.", "not the ship date")
        d = self._drafts(self._run("PO 7408251 confirmed for delivery 2026-09-24."))
        self.assertEqual(d["KES-7408251"], ("confirmed", {"promised_date": "2026-09-24"}, None))

    # 111. order lists: an unreadable code is an order; bare "or" joins orders; "either gate" does not
    def test_order_lists(self):
        self._held("Delivery# 83140 for PO#7408251 and Delivery# 83141 for PO#QZ-91 are ready for collection.",
                   'names PO "PO#QZ-91"')
        res = self._held("Delivery# 83140 is ready for collection under PO#7408251 or Po_7409762.",
                         "offered to more than one PO")
        self.assertEqual(res["extraction"].evidence["unassigned_deliveries"], ["83140"])
        d = self._drafts(self._run("Delivery# 83140 for PO#7408251 is ready for collection at either gate.\n"
                                   "Delivery# 83141 for PO#7409762 is ready for collection."))
        self.assertEqual({k: v[2] for k, v in d.items()}, {"KES-7408251": ["83140"], "KES-7409762": ["83141"]})

    # 112. an invoice title under a letterhead; a payment clause on the delivery-date line
    def test_documents_round_three(self):
        pdf = lambda rows: [("confirmation-83140.pdf", "\n".join(rows))]
        self._held("PO 7408251 confirmed. Please see attached.", "its title says invoice",
                   atts=pdf(["Fixture Billing Desk", "Fixture export copy", "Customer copy",
                             "COMMERCIAL INVOICE", "Pay by: 28/11/2026"]))
        d = self._drafts(self._run("PO 7408251 confirmed. Please see attached.",
                                   atts=pdf(["ORDER CONFIRMATION", "Delivery date: 24/09/2026   Payment terms: net 30"])))
        self.assertEqual(d["KES-7408251"][:2], ("confirmed", {"promised_date": "2026-09-24"}))

    # 113. delay notice clauses: revised replaces, a pending revised value blocks, every port counts
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_schedule_clauses(self):
        head = ["DELAY NOTICE", "Your ref: PO 7408251", "Port of discharge: Ember Quay"]
        leg = "Leg 2 Cinder Reach -> Ember Quay ETD 23 Oct 2026 ETA 09 Nov 2026"
        held = {"not known yet": [leg, "Revised destination ETA: not yet confirmed. Next review: 12 Nov 2026"],
                "not known yet (line 4": ["Destination ETA: 02 Nov 2026; revised destination ETA: TBC"],
                "more than one destination port": [leg, "Port of discharge Cinder Reach"],
                "more than one destination port (": ["Port of discharge: Ember Quay / Cinder Reach",
                                                     "Destination ETA: 09 Nov 2026"]}
        taken = {"same line": ["Previous destination ETA: 02 Nov 2026; revised destination ETA: 09 Nov 2026"],
                 "replaces TBC": ["Destination ETA: TBC", "Revised destination ETA: 09 Nov 2026"]}
        for why, rows in list(held.items()) + list(taken.items()):
            t = LongMailAndEvidence(methodName="runTest")
            t.tmp, t.st = self.tmp, seed.build(":memory:")
            t._booked()
            rows = (head if not rows[0].startswith("Port of discharge:") else head[:2]) + rows
            res = t._fwd_mail(rows)
            if why in held:
                self.assertTrue(res["unmatched"], why)
                self.assertIn(why, res["reason"])
            else:
                self.assertEqual(json.loads(t.st.event(res["proposals"][0])["payload"]), {"eta": "2026-11-09"}, why)
            t.st.close()


class RoundThreeIdentity(unittest.TestCase):
    """Codex acceptance round 3: a hold is sticky until a human releases it; a
    reused Message-ID compares quantities, lines and document rows; sending
    seconds tell two mails apart; an upgraded database finds its old keys."""

    SENDER, SUBJECT = RoundTwoIdentity.SENDER, RoundTwoIdentity.SUBJECT
    setUp, tearDown = RoundTwoIdentity.setUp, RoundTwoIdentity.tearDown
    _eml, _msg, _read, _states = RoundTwoIdentity._eml, RoundTwoIdentity._msg, RoundTwoIdentity._read, RoundTwoIdentity._states
    READY = "PO 7408251 is ready for collection."

    # 114. a held near-duplicate stays held on every re-read; `release --as same` files it, nothing drafted
    def test_hold_is_sticky_until_released(self):
        first = self._read(self._eml("a.eml", self.READY))
        self.st.reject(first["proposals"][0], "fixture", NOW)
        copy = self._msg("a.msg", self.READY + "\n[inline logo]")
        for _ in range(3):
            res = self._read(copy)
            self.assertTrue(res.get("held"), res["reason"])
            self.assertEqual(res["proposals"], [])
        self.assertEqual(self._states(), ["rejected"])
        key = res["intake"]["msg_key"]
        self.assertEqual([r["outcome"] for r in self.st.intake_records("human")], ["held"])
        with self.st.transaction():
            self.assertEqual(self.st.release_intake(key, "ignored", "linked", NOW), 1)
        again = self._read(copy)
        self.assertTrue(again["duplicate"])
        self.assertEqual(self._states(), ["rejected"])

    # 115. `release --as new` reads it as its own message on the next import
    def test_release_as_new(self):
        self._read(self._eml("a.eml", self.READY))
        res = self._read(self._eml("b.eml", self.READY, date="Fri, 18 Sep 2026 10:00:40 +0000"))
        self.assertTrue(res.get("held"))
        with self.st.transaction():
            self.st.release_intake(res["intake"]["msg_key"], "human", "a second notice", NOW)
        self.assertEqual(len(self._read(self._eml("b.eml", self.READY, date="Fri, 18 Sep 2026 10:00:40 +0000"))["proposals"]), 1)

    # 116. seconds apart: same text -> held; new facts -> a new message
    def test_sending_seconds(self):
        self._read(self._eml("a.eml", self.READY, date="Fri, 18 Sep 2026 10:00:03 +0000"))
        same = self._read(self._eml("b.eml", self.READY, date="Fri, 18 Sep 2026 10:00:59 +0000"))
        self.assertTrue(same.get("held"))
        new = self._read(self._eml("c.eml", "PO 7408251 shipped on 24/09/2026.", date="Fri, 18 Sep 2026 10:00:31 +0000"))
        self.assertEqual(len(new["proposals"]), 1, new["reason"])

    # 117. same Message-ID: a changed quantity is a conflict; a reused ID is its own row; replaying the first is the first
    def test_reused_id_details(self):
        mid = "<L503@fixture.example>"
        self._read(self._eml("q8.eml", self.READY + " Qty 8.", mid=mid))
        q80 = self._read(self._eml("q80.eml", self.READY + " Qty 80.", mid=mid))
        self.assertTrue(q80.get("held"))
        self.assertIn("says something different", q80["reason"])
        other = self._eml("other.eml", self.READY, mid=mid)
        with open(other, "rb") as f:
            raw = f.read().replace(self.SUBJECT.encode(), b"Other fixture bulletin")
        with open(other, "wb") as f:
            f.write(raw)
        self.assertIn("already used by a different mail", self._read(other)["reason"])
        outcomes = sorted(r["outcome"] for r in self.st.intake_records())
        self.assertEqual(outcomes, ["drafted", "held", "held"])
        mid2 = "<L504@fixture.example>"
        unknown = self._eml("u.eml", "PO 7724189 is ready for collection.", mid=mid2)
        self._read(unknown)
        self.assertTrue(self._read(self._eml("k.eml", self.READY, mid=mid2)).get("held"))
        back = self._read(unknown)
        self.assertFalse(back.get("duplicate"))
        self.assertIn("7724189", back["reason"])

    # 118. an export with a Message-ID of a mail first read without one: the same bytes, so the
    # first reading's decision stands (round 4: answered as already read, never drafted again)
    def test_id_and_no_id_exports(self):
        first = self._read(self._eml("a.eml", self.READY))
        self.st.reject(first["proposals"][0], "fixture", NOW)
        again = self._read(self._msg("a.msg", self.READY, mid="<X1@fixture.example>"))
        self.assertTrue(again.get("held") or again["duplicate"])
        self.assertFalse(again["proposals"] and not again["duplicate"])
        self.assertEqual(self._states(), ["rejected"])

    # 119. upgrades: an a9514df "shipped" payload, a ledger keyed by the date-era digest, a row with no facts
    def test_upgrades(self):
        path = self._eml("s.eml", "PO 7408251 shipped on 24/09/2026.")
        old = self.st.propose("KES-7408251", "shipped", {"promised_date": "2026-09-24"}, {"source": "s.eml"}, NOW)
        self.st.reject(old, "fixture", NOW)
        self.assertIn("this mail may already have been read", self._read(path)["reason"])
        self.assertEqual(self._states(), ["rejected"])

        self.st.close()
        self.st = seed.build(os.path.join(self.tmp, "t2.db"))
        e = parse_file(path)
        ev = self.st.propose("KES-7408251", "shipped", {"etd": "2026-09-24"},
                             {"source": "s.eml", "message_key": "sha:old"}, NOW)
        self.st.reject(ev, "fixture", NOW)
        with self.st.transaction():
            legacy = "sha:" + msgkey.content_digest(e, e["date"])
            self.st.save_intake({"msg_key": legacy, "key_kind": "content", "content_sha": legacy[4:],
                                 "outcome": "drafted", "event_ids": [ev], "source": "s.eml"}, NOW)
        self.assertTrue(self._read(path)["duplicate"])

        mid = "<L9@fixture.example>"
        ready = parse_file(self._eml("r.eml", self.READY, mid=mid))
        with self.st.transaction():
            self.st.save_intake({"msg_key": "mid:L9@fixture.example", "key_kind": "message-id",
                                 "content_sha": msgkey.content_digest(ready, ready["date"]), "sender": self.SENDER,
                                 "subject": self.SUBJECT, "outcome": "drafted", "event_ids": [], "source": "r.eml"}, NOW)
        res = self._read(self._eml("r2.eml", "PO 7408251 shipped on 24/09/2026.", mid=mid))
        self.assertTrue(res.get("held"))
        self.assertIn("cannot be compared", res["reason"])

    # 120. a file name is not evidence: a new confirmation under an old export name drafts
    def test_filename_is_not_evidence(self):
        old = self.st.propose("KES-7408251", "confirmed", {"promised_date": "2026-09-25"}, {"source": "c.eml"}, NOW)
        self.st.reject(old, "fixture", NOW)
        res = self._read(self._eml("c.eml", "PO 7408251 confirmed for 28/09/2026.", mid="<N1@fixture.example>"))
        self.assertEqual(len(res["proposals"]), 1, res["reason"])


class RoundFourWriter(unittest.TestCase):
    """Codex acceptance round 4: questions, conditions, ranges, withdrawals and dates
    with another purpose never become drafts; delay notices read every clause of a
    line; one mail's bytes keep one decision across exports, holds and upgrades."""

    setUp, tearDown = RoundTwoEvidenceRoles.setUp, RoundTwoEvidenceRoles.tearDown
    _run, _drafts = RoundTwoEvidenceRoles._run, RoundTwoEvidenceRoles._drafts
    _held = RoundThreeGate._held

    # 121. a question, a condition, a range, a withdrawal, a date for something else: no draft
    def test_not_a_statement(self):
        for body, why in [
                ("Can you confirm whether PO 7408251 has shipped on 24/09/2026?", "Can you"),
                ("PO 7408251 would be ready for collection on 24/09/2026 only upon receipt of your deposit.", "upon"),
                ("PO 7408251 confirmed. Our next progress review is on 24/09/2026.", "without saying"),
                ("PO 7408251 confirmed for delivery on 24/09/2026. Please disregard that date.", "disregard"),
                ("Please let us know if PO 7408251 is ready for collection on 24/09/2026.", "let us know if"),
                ("PO 7408251 will be ready for collection only after 24/09/2026.", "only after"),
                ("PO 7408251 confirmed. The date of your original order is 24/09/2026.", "original")]:
            self._held(body, why)
        self._held("Could you confirm whether PO 7408251 has been shipped?", "enquiry",
                   subject="Dispatch enquiry for 24/09/2026")
        # the plain statements still draft
        d = self._drafts(self._run("PO 7408251 confirmed for delivery on 24/09/2026."))
        self.assertEqual(d["KES-7408251"][:2], ("confirmed", {"promised_date": "2026-09-24"}))
        d = self._drafts(self._run("PO 7408251 is ready for collection.\nIf you have any questions, "
                                   "please let us know if you need anything else."))
        self.assertEqual(d["KES-7408251"][0], "ready_for_collection")

    # 122. an acknowledgement's own lines are checked; an invoice title far down wins
    def test_attachment_lines(self):
        pdf = lambda rows: [("confirmation-fixture.pdf", "\n".join(rows))]
        self._held("PO 7408251 confirmed. See attached.", "not",
                   atts=pdf(["ORDER CONFIRMATION", "Delivery date: 24/09/2026 (not confirmed).",
                             "Final delivery date to follow."]))
        self._held("PO 7408251 confirmed. See attached.", "its title says invoice",
                   atts=pdf(["Fixture billing copy"] * 8 + ["COMMERCIAL INVOICE", "Settlement deadline: 28/11/2026."]))
        # terms and conditions with no date do not hold an acknowledgement
        d = self._drafts(self._run("PO 7408251 confirmed. See attached.",
                                   atts=pdf(["ORDER CONFIRMATION", "Delivery date: 24/09/2026",
                                             "If goods are not received in good order, notify us within 7 days."])))
        self.assertEqual(d["KES-7408251"][:2], ("confirmed", {"promised_date": "2026-09-24"}))

    # 123. delay notice: same-line and after-leg revisions, withdrawn ETA, changed port, partial cover
    @unittest.skipUnless(PDF_OK, "pdfplumber not installed")
    def test_schedule_round_four(self):
        head = ["DELAY NOTICE", "Your ref: PO 7408251", "Port of discharge: Ember Quay"]
        leg = "Leg 2 Cinder Reach -> Ember Quay ETD 23 Oct 2026 ETA 09 Nov 2026"
        held = {"not known yet": ["Destination ETA: 02 Nov 2026. Revised destination ETA: TBC."],
                "not known yet (line 4": [leg + "; revised destination ETA: TBC"],
                "not known yet (line 4: \"Destination ETA: 09 Nov": ["Destination ETA: 09 Nov 2026 (withdrawn). Current estimate to follow."],
                "more than one destination port": [leg, "Discharge port is now Cinder Reach.", "ETA Cinder Reach: 17 Nov 2026"]}
        taken = {"2026-11-09": ["Destination ETA: 02 Nov 2026, revised destination ETA: 09 Nov 2026"],
                 "2026-11-17": [leg + "; revised destination ETA: 17 Nov 2026"]}
        for why, rows in list(held.items()) + list(taken.items()):
            t = LongMailAndEvidence(methodName="runTest")
            t.tmp, t.st = self.tmp, seed.build(":memory:")
            t._booked()
            res = t._fwd_mail(head + rows)
            if why in held:
                self.assertTrue(res["unmatched"], why)
                self.assertIn(why, res["reason"])
            else:
                self.assertEqual(json.loads(t.st.event(res["proposals"][0])["payload"]), {"eta": why}, rows)
            t.st.close()


class RoundFourIdentity(unittest.TestCase):
    """Codex acceptance round 4: a held, released or decided mail keeps its answer when
    the same bytes come back under another key; upgrades turn old identity questions
    into holds and find Message-IDs written with another domain case."""

    SENDER, SUBJECT = RoundTwoIdentity.SENDER, RoundTwoIdentity.SUBJECT
    setUp, tearDown = RoundTwoIdentity.setUp, RoundTwoIdentity.tearDown
    _eml, _msg, _read, _states = RoundTwoIdentity._eml, RoundTwoIdentity._msg, RoundTwoIdentity._read, RoundTwoIdentity._states
    READY = "PO 7408251 is ready for collection."

    def _reuse_pair(self):
        self._read(self._eml("a.eml", self.READY, mid="<R4@fixture.example>"))
        self.SUBJECT = "Sailing fixture"
        b = self._eml("b.eml", "PO 7408251 shipped on 24/09/2026.", mid="<R4@fixture.example>")
        b_no_id = self._eml("b-no-id.eml", "PO 7408251 shipped on 24/09/2026.")
        held = self._read(b)
        self.assertTrue(held.get("held"))
        return b, b_no_id, held["intake"]["msg_key"]

    def _release(self, key, as_):
        with self.st.transaction():
            self.assertEqual(self.st.release_intake(
                key, "human" if as_ == "new" else "ignored",
                ("released by a human as a new message: t" if as_ == "new" else
                 "linked by a human to the mail already read: t"), NOW), 1)

    # 124. the ID-less copy of a held / released mail follows that mail
    def test_copy_follows_the_decision(self):
        b, b_no_id, key = self._reuse_pair()
        self.assertTrue(self._read(b_no_id).get("held"))                 # still held
        self._release(key, "same")
        self.assertTrue(self._read(b_no_id)["duplicate"])
        self.assertEqual(self._states(), ["draft"])

    def test_copy_after_release_as_new(self):
        b, b_no_id, key = self._reuse_pair()
        self._release(key, "new")
        new = self._read(b)
        self.assertEqual(len(new["proposals"]), 1)
        self.st.reject(new["proposals"][0], "fixture", NOW)
        again = self._read(b_no_id)
        self.assertTrue(again["duplicate"])
        self.assertIn("rejected", again["reason"])
        self.assertEqual(sorted(self._states()), ["draft", "rejected"])

    # 125. upgrades: an old identity question stays a question; a domain written in capitals
    def test_upgrade_identity_rows(self):
        e = parse_file(self._eml("x.eml", self.READY))
        key, _, digest = msgkey.key_for(e)
        with self.st.transaction():
            self.st.save_intake({"msg_key": key, "key_kind": "content", "content_sha": digest, "outcome": "human",
                                 "reason": "no Message-ID, and a mail from the same sender with the same subject, "
                                           "sent the same minute, was already read", "event_ids": [],
                                 "source": "x.eml"}, NOW)
        self.assertTrue(self._read(self._eml("x.eml", self.READY)).get("held"))
        first = self.st.propose("KES-7409762", "ready_for_collection", {"ready_date": "2026-09-18"},
                                {"source": "o.eml", "message_key": "mid:Up7@FIXTURE.EXAMPLE"}, NOW)
        self.st.reject(first, "fixture", NOW)
        o = parse_file(self._eml("o.eml", "PO 7409762 is ready for collection.", mid="<Up7@FIXTURE.EXAMPLE>"))
        with self.st.transaction():
            self.st.save_intake({"msg_key": "mid:Up7@FIXTURE.EXAMPLE", "key_kind": "message-id",
                                 "content_sha": msgkey.content_digest(o), "sender": self.SENDER,
                                 "subject": self.SUBJECT, "outcome": "drafted", "event_ids": [first],
                                 "source": "o.eml"}, NOW)
        res = self._read(self._msg("o.msg", "PO 7409762 is ready for collection.", mid="Up7@fixture.example"))
        self.assertFalse(res["proposals"] and not res["duplicate"], res["reason"])


class LocalRun(unittest.TestCase):
    """Running on your own mail: a supplier profile from a local (git-ignored) file,
    an empty database, and your PO lines added one by one."""

    def test_local_profile_and_lines(self):
        import contextlib
        import io
        import tempfile
        from metis import cli, profiles
        tmp = tempfile.mkdtemp()
        prof = os.path.join(tmp, "profiles.json")
        with open(prof, "w") as f:
            json.dump({"suppliers": {"OSPREY": {**profiles.PROFILES["KESTREL"], "name": "Osprey Fixtures",
                                                "match": ["osprey-fixture"]}},
                       "own_domains": ["@ourdesk.example"]}, f)
        saved = (dict(profiles.PROFILES), list(profiles.LOCAL_OWN), cli.DB)
        try:
            profiles.load_local(prof)
            self.assertEqual(profiles.detect_party("Me <me@ourdesk.example>")[0], "own")
            cli.DB = os.path.join(tmp, "own.db")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                cli.main(["init", "--empty"])
                cli.main(["add-line", "OSP-7712001", "OSPREY", "7712001", "12", "2026-09-01", "--desc", "Fixture unit"])
                with self.assertRaises(SystemExit):
                    cli.main(["add-line", "X-1", "NOBODY", "1", "1", "2026-09-01"])
            from metis.store import Store
            st = Store(cli.DB)
            self.assertEqual([l["line_id"] for l in st.lines()], ["OSP-7712001"])
            from email.message import EmailMessage
            m = EmailMessage()
            m["From"], m["To"], m["Subject"] = "Dispatch <dispatch@osprey-fixture.example>", "me@ourdesk.example", "Order 7712001"
            m["Date"] = "Fri, 18 Sep 2026 10:00:00 +0000"
            m.set_content("PO 7712001 is ready for collection.")
            path = os.path.join(tmp, "r.eml")
            with open(path, "wb") as f:
                f.write(bytes(m))
            res = intake.run_intake(st, parse_file(path), NOW, "r.eml")
            self.assertEqual(st.event(res["proposals"][0])["kind"], "ready_for_collection")
            st.close()
        finally:
            profiles.PROFILES.clear(); profiles.PROFILES.update(saved[0])
            profiles.LOCAL_OWN[:] = saved[1]; cli.DB = saved[2]


if __name__ == "__main__":
    unittest.main(verbosity=2)
