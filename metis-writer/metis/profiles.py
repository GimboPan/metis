"""Supplier profiles as DATA, not code.

The moat is the per-supplier calibration (ref formats, date conventions,
Incoterm-driven SLAs). Keeping it here as data is what lets a second supplier
become a new dict entry instead of a code edit -- the config-as-data test.

All names here are CODENAMES. No real supplier, employer, or person appears.
"""

PROFILES = {
    "CASCADE": {
        "name": "Cascade Drive Systems",           # codename
        "match": ["cascade"],                 # sender/subject/body keywords
        "ref_regex": r"PO\s?0?\d{5,6}(?:-\d+)?(?!\d)",  # PO041873 / PO041873-1, not truncated typos
        "ref_normalize": "verbatim",          # store refs exactly as written (spaces stripped)
        "ref_level": "line",                  # writes PO041873-1: a bare PO is ambiguous
        "date_format": "DMY",                 # body dates read as D/M/YY
        "wedge": "confirm",                   # which ring is this supplier's wedge
        "confirm_sla_days": 5,                # silence = exception at T+5
        "incoterm": "DAP",
        "ship_complete": False,
    },
    "HELIX": {
        "name": "Helix Anchoring",           # codename
        "match": ["helix"],
        "ref_regex": r"PO\s?\d{4,6}(?:-\d+)?(?!\d)",
        "ref_normalize": "verbatim",
        "ref_level": "line",
        "date_format": "DMY",
        "wedge": "confirm",
        "confirm_sla_days": 3,                # tighter SLA -> different behaviour by DATA alone
        "incoterm": "EXW",
        "ship_complete": False,
    },
    # EXW ready-for-collection supplier — the wedge is the SHIP ring, not Confirm:
    # "ready for collection" starts a booking clock; silence past booking_sla_days
    # (48h) is the exception. Refs are 7-digit, written as "PO 7408251" /
    # "Order 7408251" / "Po_7408251" or bare "7408251" — all the same order, so
    # they normalize to the numeric core before dedup.
    "KESTREL": {
        "name": "Kestrel Coatings",            # codename
        "match": ["kestrel"],
        "ref_regex": r"(?:(?:PO|ORDERS?)[\s_#:]*)?(?<![\d-])\d{7}(?!\d)",
        "ref_normalize": "numeric-core",      # PO 7408251 == Order 7408251 == 7408251
        # only ever names the PO, never a line: on a multi-line PO, WHICH lines
        # a message covers comes from the packing list's item rows (gap #3)
        "ref_level": "po",
        "date_format": "DMY",
        "wedge": "ship",                      # confirm silence is NOT this supplier's wedge
        "confirm_sla_days": 5,
        "booking_sla_days": 2,                # EXW ready -> booking within 48h, else exception
        "incoterm": "EXW",
        "ship_complete": False,
    },
}


# --- the other parties on a PO's mail (gap #4) -------------------------------
# Who SENT a mail decides how it is read, before any content is looked at: a
# forwarder's mail names the supplier ("collection from Kestrel Coatings") and
# our own outgoing PO names it too — content-matching alone made the first a
# "supplier" mail and the second an "unknown supplier".
#
# OWN = our own mailbox(es). Codename domain only in this repo; add the real
# domain(s) at run time with  METIS_OWN_DOMAINS=@realdomain.example  so no real
# employer token is ever committed.
OWN = {"name": "Our planning team", "match": ["@buyer.example"]}

FORWARDERS = {
    "PELICAN": {
        "name": "Pelican Freight",            # codename
        "match": ["pelican"],                 # matched on the SENDER only
        "date_format": "DMY",                 # NZ forwarder: 20/9/26
    },
}


def own_match():
    import os
    extra = [x.strip().lower() for x in os.environ.get("METIS_OWN_DOMAINS", "").split(",") if x.strip()]
    return [m.lower() for m in OWN["match"]] + extra


def detect_party(sender: str):
    """('own', OWN) | ('forwarder', (fid, profile)) | (None, None) — sender only."""
    low = (sender or "").lower()
    if any(m in low for m in own_match()):
        return "own", OWN
    for fid, prof in FORWARDERS.items():
        if any(kw in low for kw in prof["match"]):
            return "forwarder", (fid, prof)
    return None, None


def detect_supplier(text: str):
    """Return (supplier_id, profile) by matching keywords, else (None, None)."""
    low = (text or "").lower()
    for sid, prof in PROFILES.items():
        if any(kw in low for kw in prof["match"]):
            return sid, prof
    return None, None


def get(supplier_id):
    return PROFILES.get(supplier_id)
