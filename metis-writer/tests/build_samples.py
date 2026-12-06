"""Regenerate the realistic-shape intake fixtures in samples/ (codename data only).

    python3 tests/build_samples.py

They mirror the SHAPE of typical supplier mail —
multipart MIME, a folded long subject, quoted-printable text, an inline
signature image, a binary PDF document, an HTML-only Outlook reply, an Outlook
.msg — but every name, number and address is a codename/fake. Never put a real
supplier, employer, person, PO or address in here.
"""
import os
import sys
from datetime import datetime, timezone
from email.message import EmailMessage
from email.policy import SMTP

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cfb_writer import write_cfb, msg_tree  # noqa: E402
from pdf_writer import minimal_pdf  # noqa: E402

SAMPLES = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "samples")

READY_PLAIN = """Dear Planning Team

Please find attached documents for order 7408251, packed for sea freight and
ready for shipping from our plant.
Kindly have your forwarder contact the plant directly to arrange pick up.

Shipment details:
Total of 7 pallets - 1178 Kg
5 pallets: 80x120x204 cm

Pick up Ref. No.:  20451

Thank you & Best regards,
Dispatch Desk | Kestrel Coatings
12 Harbour Rd, PO Box 77, Port Kestrel 7712345

From: Planning Team <planning@buyer.example>
Sent: Wednesday, 22 July 2026 3:25 PM
To: orders@kestrel.example
Subject: NEW PO 7409762 - order July

Please confirm the attached order, requested by 20/08/2026.
"""

READY_HTML = (
    "<html><body><p>Dear Planning Team</p>"
    "<p>Please find attached documents for order 7408251, packed for sea freight and "
    "ready for shipping from our plant.<br>Kindly have your forwarder contact the plant "
    "directly to arrange pick up.</p><p><img src=\"cid:logo001\"></p></body></html>")

# a "PDF" whose bytes carry exactly the things that poisoned the extractor in
# format testing: expiry dates, an invoice due date, 7-digit item codes
FAKE_PDF = (b"%PDF-1.4\n% Packing List 20451  PO 7408251\n"
            b"Lot 0866.1911.25 Exp 05/19/2028  Item 5511931  Due 02/10/2026\n%%EOF\n")
FAKE_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64

HTML_ONLY_REPLY = (
    "<html><body><div>Hi team,</div><div>Order 7409762 has now been confirmed "
    "for despatch on 14/9/26.</div><div>Kind regards,<br>Orders | Kestrel Coatings</div>"
    "<hr><div><b>From:</b> Planning Team &lt;planning@buyer.example&gt;<br>"
    "<b>Sent:</b> Thursday, 30 July 2026 12:01<br><b>Subject:</b> NEW PO 7409762</div>"
    "<div>Please confirm you have received PO 7351000 dated 01/07/2026.</div></body></html>")

# gap #2: REAL (parseable) shipping documents carrying every trap that
# poisoned the extractor — a vendor code and item codes as bare 7-digit runs,
# an M/D expiry, an ambiguous D/M-or-M/D due date, invoice vocabulary
PL_PDF = minimal_pdf([
    "PACKING LIST No. 20451",
    "Kestrel Coatings - Plant 2",
    "Customer PO: 7408251",
    "Vendor No. 9900823",
    "Item 5511931 Spray tip set 11 PKT",
    "Item 5511946 Extension line 40 EA",
    "Lot 0866.1911.25 Exp 05/19/2028",
    "Total of 7 pallets",
    "Gross weight: 1178 kg",
    "Net weight: 890 kg",
])
INV_PDF = minimal_pdf([
    "COMMERCIAL INVOICE",
    "Invoice No: 23686",
    "Invoice Date: 18-Aug-2026",
    "Your Order No.: 7408251",
    "Vendor 9900823",
    "Item 5511931 Spray tip set 11 PKT USD 452.10",
    "Payment terms: Net 45 days",
    "Due Date: 02/10/2026",
    "Total amount due USD 4,973.10",
])
COC_PDF = minimal_pdf([
    "CERTIFICATE OF CONFORMANCE",
    "Customer PO 7408251",
    "Product 5511931 Spray tip set",
    "Lot 0866.1911.25 Manufactured 2025-05-19 Exp 2028-05-19",
    "We certify the goods conform to specification.",
])

READY_DOCS_PLAIN = """Dear Planning Team

Please find attached the documents for order 7408251, packed and ready for
shipping from our plant. Kindly have your forwarder contact us to arrange
pick up.

Thank you & Best regards,
Dispatch Desk | Kestrel Coatings
12 Harbour Rd, Port Kestrel 7712345
"""


def build_docs_eml():
    m = EmailMessage()
    m["From"] = "Dispatch Desk <dispatch@kestrel.example>"
    m["To"] = "Planning Team <planning@buyer.example>"
    m["Date"] = "Tue, 18 Aug 2026 14:19:09 +0000"
    m["Subject"] = "Delivery# 20451 / PO# 7408251 - documents attached"
    m.set_content(READY_DOCS_PLAIN)
    for name, data in (("PL20451.pdf", PL_PDF), ("INV23686.pdf", INV_PDF), ("COC_0866.pdf", COC_PDF)):
        m.add_attachment(data, maintype="application", subtype="pdf", filename=name)
    return m.as_bytes(policy=SMTP)

# gap #3: ONE shipment covering TWO POs, one of them a 3-line PO of which only
# two lines ship — the packing list's section headers say which rows are whose
MULTI_PL_PDF = minimal_pdf([
    "PACKING LIST No. 20502",
    "Kestrel Coatings - Plant 2",
    "PO 7409762",
    "Item 5511931 Spray tip set 120 EA",
    "PO 7410355",
    "Item 5511931 Spray tip set 20 EA",
    "Item 5511958 Pole clamp 10 EA",
    "Total of 4 pallets",
    "Gross weight: 640 kg",
])

MULTI_PLAIN = """Dear Planning Team

Please find attached the packing list for orders 7409762 and 7410355, packed
and ready for shipping from our plant. Kindly arrange pick up.

Best regards,
Dispatch Desk | Kestrel Coatings
12 Harbour Rd, Port Kestrel 7712345
"""


def build_multi_eml():
    m = EmailMessage()
    m["From"] = "Dispatch Desk <dispatch@kestrel.example>"
    m["To"] = "Planning Team <planning@buyer.example>"
    m["Date"] = "Mon, 07 Sep 2026 09:02:44 +0000"
    m["Subject"] = "Delivery# 20502 / PO# 7409762 + 7410355 - ready for collection"
    m.set_content(MULTI_PLAIN)
    m.add_attachment(MULTI_PL_PDF, maintype="application", subtype="pdf", filename="PL20502.pdf")
    return m.as_bytes(policy=SMTP)

# gap #4: the forwarder's booking confirmation — names the supplier, carries
# its own 7-digit-ending job no., several labelled dates, an xlsx status report
FWD_BOOKING_PLAIN = """Hi Planning Team,

Booking confirmed: collection from Kestrel Coatings is booked for 20/8/26.
Vessel ETD 25/8/26, ETA Auckland 20/9/26.

Your ref: PO 7408251
Job no: AKL1234567

Kind regards,
Ops | Pelican Freight
"""
FAKE_XLSX = b"PK\x03\x04" + b"\x00" * 64

OWN_PO_PLAIN = """Hi Kestrel team,

Please find attached our new PO 7409762. Kindly confirm receipt and the
dispatch date.

Kind regards,
Planning Team
"""
OWN_PO_PDF = minimal_pdf([
    "PURCHASE ORDER 7409762",
    "Item 5511931 Spray tip set 120 EA",
    "Deliver by 20/08/2026",
    "Terms: this order will be cancelled if goods are not delivered within",
    "14 days of the deliver-by date. Do not ship short without approval.",
])


def build_forwarder_eml():
    m = EmailMessage()
    m["From"] = "Ops <ops@pelican-freight.example>"
    m["To"] = "Planning Team <planning@buyer.example>"
    m["Date"] = "Wed, 19 Aug 2026 10:05:00 +0000"
    m["Subject"] = "Booking confirmation - Kestrel Coatings - Job AKL1234567"
    m.set_content(FWD_BOOKING_PLAIN)
    m.add_attachment(FAKE_XLSX, maintype="application",
                     subtype="vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                     filename="Weekly status report.xlsx")
    return m.as_bytes(policy=SMTP)


def build_own_po_eml():
    m = EmailMessage()
    m["From"] = "Planning Team <planning@buyer.example>"
    m["To"] = "Orders <orders@kestrel.example>"
    m["Cc"] = "Purchasing <purchasing@buyer.example>"
    m["Date"] = "Wed, 22 Jul 2026 03:25:00 +0000"
    m["Subject"] = "NEW PO 7409762 - order July"
    m.set_content(OWN_PO_PLAIN)
    m.add_attachment(OWN_PO_PDF, maintype="application", subtype="pdf", filename="PO7409762.pdf")
    return m.as_bytes(policy=SMTP)


def build_eml():
    m = EmailMessage()
    m["From"] = "Dispatch Desk <dispatch@kestrel.example>"
    m["To"] = "Planning Team <planning@buyer.example>"
    m["Date"] = "Tue, 18 Aug 2026 14:19:09 +0000"
    m["Subject"] = ("Sets from plant - Buyer Pty Ltd - Delivery# 20451 / PO# 7408251 - "
                    "Sea Freight - documents attached for collection booking")
    m.set_content(READY_PLAIN, cte="quoted-printable")
    m.add_alternative(READY_HTML, subtype="html")
    m.get_payload()[1].add_related(FAKE_PNG, maintype="image", subtype="png", cid="<logo001>")
    m.add_attachment(FAKE_PDF, maintype="application", subtype="pdf", filename="PL20451.pdf")
    return m.as_bytes(policy=SMTP.clone(max_line_length=78))


def build_html_only():
    m = EmailMessage()
    m["From"] = "Orders <orders@kestrel.example>"
    m["To"] = "planning@buyer.example"
    m["Date"] = "Thu, 30 Jul 2026 07:40:06 +0000"
    m["Subject"] = "RE: NEW PO 7409762"
    m.set_content(HTML_ONLY_REPLY, subtype="html")
    return m.as_bytes(policy=SMTP)


def build_msg(message_id=None):
    sent = datetime(2026, 8, 18, 14, 19, 9, tzinfo=timezone.utc)
    ft = int((sent - datetime(1601, 1, 1, tzinfo=timezone.utc)).total_seconds() * 10_000_000)
    tree = msg_tree(
        subject="Sets from plant - Delivery# 20451 / PO# 7408251 - Sea Freight",
        sender_name="Dispatch Desk", sender_email="dispatch@kestrel.example",
        body=READY_PLAIN.replace("\n", "\r\n"), submit_filetime=ft,
        attachments=[("image001.png", "image/png", FAKE_PNG, "image001.png@01DD"),
                     ("PL20451.pdf", "application/pdf", FAKE_PDF * 120, None),   # > 4096 B: regular sectors
                     ("note.txt", "text/plain", b"Pallets are stackable.", None)],
        recipients=[("Planning Team", "planning@buyer.example")],
        message_id=message_id)
    return write_cfb(tree)


DELAY_NOTICE_LINES = [
    "DELAY NOTICE  -  Pelican Freight (fictional)",
    "Shipment EMQ1234567   Your ref: PO 7408251",
    "Port of loading: Port Kestrel",
    "Port of discharge: Ember Quay",
    "Leg 1  Port Kestrel -> Cinder Reach   ETD 02 Sep 2026   ETA 14 Sep 2026",
    "Leg 2  Cinder Reach -> Ember Quay   ETD 19 Sep 2026   ETA 06 Oct 2026 (was 28 Sep 2026)",
    "Reason: connecting vessel omitted the Cinder Reach call; cargo rolled to the next sailing.",
]


def build_delay_notice_eml():
    """forwarder mail whose only ETA is inside a multi-leg delay-notice PDF"""
    m = EmailMessage()
    m["From"] = "Ops <ops@pelican-freight.example>"
    m["To"] = "planning@buyer.example"
    m["Date"] = "Fri, 11 Sep 2026 08:00:00 +0000"
    m["Message-ID"] = "<delay-EMQ1234567.20260911@pelican-freight.example>"
    m["Subject"] = "Delay notice - your ref PO 7408251"
    m.set_content("Please see the attached delay notice for your shipment.\nYour ref: PO 7408251\n")
    m.add_attachment(minimal_pdf(DELAY_NOTICE_LINES), maintype="application", subtype="pdf",
                     filename="delay-notice-EMQ1234567.pdf")
    return m.as_bytes(policy=SMTP)


def build_long_thread_eml():
    """a reply on top of ~20,000 characters of quoted Outlook history (old dates, another PO)"""
    m = EmailMessage()
    m["From"] = "Dispatch Desk <dispatch@kestrel.example>"
    m["To"] = "planning@buyer.example"
    m["Date"] = "Tue, 18 Aug 2026 14:19:09 +0000"
    m["Message-ID"] = "<long-thread-7408251.20260818@kestrel.example>"
    m["Subject"] = "RE: Order 7408251"
    hist, i = "", 0
    while len(hist) < 20000:
        hist += (f"\nFrom: Dispatch Desk <dispatch@kestrel.example>\nSent: Monday, {1 + i % 28} June 2026 09:00\n"
                 f"To: Planning Team <planning@buyer.example>\nSubject: RE: Order 7408251\n\n"
                 f"Earlier note {i}: order 7409762 was expected {1 + i % 28}/06/2026. "
                 + "Background about pallet labels and packaging. " * 8 + "\n")
        i += 1
    m.set_content("Dear Planning Team\n\nOrder 7408251 is ready for collection.\n\nBest regards,\n"
                  "Dispatch Desk\n" + hist)
    return m.as_bytes(policy=SMTP)


if __name__ == "__main__":
    for name, data in (("mail_ready_kestrel.eml", build_eml()),
                       ("mail_htmlonly_kestrel.eml", build_html_only()),
                       ("mail_ready_kestrel.msg", build_msg()),
                       ("mail_ready_docs_kestrel.eml", build_docs_eml()),
                       ("mail_ready_multi_kestrel.eml", build_multi_eml()),
                       ("mail_forwarder_booking.eml", build_forwarder_eml()),
                       ("mail_outgoing_po.eml", build_own_po_eml()),
                       ("mail_forwarder_delay_notice.eml", build_delay_notice_eml()),
                       ("mail_long_thread_kestrel.eml", build_long_thread_eml())):
        with open(os.path.join(SAMPLES, name), "wb") as f:
            f.write(data)
        print(f"wrote samples/{name} ({len(data)} bytes)")
