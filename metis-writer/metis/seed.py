"""Seed a handful of delivery lines so the one ring runs end to end offline.

All codenames. Dates chosen so that against --now 2026-06-30:
  - CASCADE PO041873-1/-2 (ordered 04-14): long silent -> exceptions
  - HELIX  PO7742        (ordered 06-01): silent -> exception (tighter SLA)
  - CASCADE PO041914-1   (ordered 06-28): only 2 days -> NOT an exception
  - KESTREL 7408251/7409762 (wedge=ship): silent since 06-20/24 but NOT confirm
    exceptions — this supplier's clock is the booking ring, which only starts
    once a committed ready_for_collection sets ready_date.
  - KESTREL 7410355 is ONE PO with THREE lines (item codes 5511931/5511946/
    5511958): the supplier only ever names the PO, so which lines a ready
    notice covers comes from the packing list's item rows (gap #3).
Intaking + approving the PO041873-1 confirmation stops that one clock, leaving
-2 still silent — the partial-confirmation reality, shown honestly.
"""
from .store import Store

LINES = [
    ("CAS-041873-1", "CASCADE", "PO041873", "PO041873-1",
     "Hose connector set", 30, "2026-04-14"),
    ("CAS-041873-2", "CASCADE", "PO041873", "PO041873-2",
     "Extension line 200cm", 10, "2026-04-14"),
    ("HEL-7742",     "HELIX",   "PO7742",   "PO7742",
     "Calibration cartridge", 5, "2026-06-01"),
    ("CAS-041914-1", "CASCADE", "PO041914", "PO041914-1",
     "Luer cap, box", 100, "2026-06-28"),
    # KESTREL refs are stored as the bare numeric core (see profiles.ref_normalize)
    ("KES-7408251",  "KESTREL", "7408251",  "7408251",
     "Airless spray unit", 56, "2026-06-20"),
    ("KES-7409762",  "KESTREL", "7409762",  "7409762",
     "Spray tip set", 120, "2026-06-24"),
    # one PO, three lines; item_code is the 8th field
    ("KES-7410355-1", "KESTREL", "7410355", "7410355-1",
     "Spray tip set", 20, "2026-06-25", "5511931"),
    ("KES-7410355-2", "KESTREL", "7410355", "7410355-2",
     "Extension line 200cm", 40, "2026-06-25", "5511946"),
    ("KES-7410355-3", "KESTREL", "7410355", "7410355-3",
     "Pole clamp", 10, "2026-06-25", "5511958"),
]


def build(path: str):
    st = Store(path)
    st.init_schema()
    for row in LINES:
        st.add_line(*row)
    return st
