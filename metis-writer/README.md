# Metis Writer — one ring, end to end

The single **automated writer** the graveyard (Virtual Voyage v1–v5) never had.
Not another ledger you feed by hand — a running pipe that turns a supplier
email into a **human-approved, reversible, fully-provenanced** state write.

```
supplier email  →  extract  →  DRAFT line-event  →  human approves  →  committed write
                                             ↘  (never auto-commits)
```

Plus **two silence detectors, chosen per supplier** (the profile's `wedge` key
decides which ring even applies): the **confirm ring** — any open line past its
supplier's confirm SLA with no acknowledgement is an exception — and the
**booking ring** for EXW ready-for-collection suppliers — goods declared ready
with no forwarder booking inside 48h is an exception. Kestrel Coatings
(codename) is the EXW calibration reference: 7-digit refs in three spellings
(`PO 7408251` / `Order 7408251` / bare) normalized to one, Outlook `From:/Sent:`
reply chains sliced to the latest message, and `<ref> of 56 <product>` quantity
phrasing caught.

Pure Python standard library. No network. No dependencies. Runs tonight.

## Why this shape

Every prior tracker died of the same cause: **state that a human had to keep
true by hand.** So this skeleton builds *only* the load-bearing 10% the sim
faked away — a trusted writer — and defers the other five rings on purpose.

Design laws (in `metis/store.py`):
1. `delivery_lines` is **derived** — only `_recompute()` (replay of committed
   events) ever mutates it.
2. `propose()` writes a **draft** and nothing else. A draft has zero effect.
3. `approve()` is the **only** draft→committed path, and records who + when.
4. `undo()` reverses any committed event exactly (state is a pure function of
   the committed log).
5. **Deterministic**: replay is in `event_id` order, no wall-clock. You pass
   `--now` so runs reproduce.

## Run it

```bash
cd metis-writer
python3 tests/test_writer.py          # safety + calibration + mail-file + typed-document + multi-PO + party + idempotency tests

python3 -m metis.cli init                                   # seed 6 lines (3 suppliers)
python3 -m metis.cli exceptions                             # silence = exception
python3 -m metis.cli intake samples/sample_confirmation.eml # reads, does NOT write
python3 -m metis.cli intake samples/mail_ready_kestrel.msg   # Outlook .msg / MIME .eml too
python3 -m metis.cli drafts                                 # the pending draft
python3 -m metis.cli show 1                                 # provenance
python3 -m metis.cli approve 1 --by Gimbo                   # the one committed write
python3 -m metis.cli exceptions                             # that clock stopped
python3 -m metis.cli undo 1                                 # exact reversal
python3 -m metis.cli log CAS-041873-1                       # audit trail
python3 -m metis.cli inbox                                  # every message read, and what became of it
```

The bundled sample email carries the four traps that broke the simulator:
data in an **attachment**, a header date `4/21/2026` (recognised as the US
ordering) alongside a body/attachment `21/4/26` that agree on 21 Apr, the line
ref `PO041873-1`, and no clean message_type (inferred). `sample_unmatched.eml`
shows an unknown ref routed to a human instead of a silent bad write.

**The human is the gate, not the confidence score.** After an adversarial
red-team pass, `intake` refuses to propose — and routes to a human — whenever a
date is genuinely ambiguous (`03/04/26`), two dates conflict, more than one PO
ref appears, a message is a cancellation, the supplier is unknown, a specific
line ref matches nothing, a bare PO covers several lines, or overall confidence
is below the floor. It never silently drafts against a sibling line. Always read
the provenance (`show <id>`) before approving.

## Layout

| File | Role |
|---|---|
| `metis/store.py` | **The trusted writer** — event-sourced SQLite; propose/approve/reject/undo + provenance |
| `metis/extract.py` | The reader — email → fields, per-field confidence; survives the four traps |
| `metis/profiles.py` | Supplier calibration **as data** (ref format, date convention, confirm SLA, Incoterm) |
| `metis/timer.py` | The silence detector (`confirm T+SLA` = exception) |
| `metis/intake.py` | Pipeline: extract → **draft** proposal (never commits); idempotent per message |
| `metis/msgkey.py` | Which message is this? Message-ID, else a content digest — never the file name |
| `metis/emailfmt.py` | Offline email loader — **swap for Outlook here** |
| `metis/cli.py` | Runnable CLI |
| `metis/documents.py` | Attachment typing + PL/INV/COC field parsing (observed only) |
| `tests/test_writer.py` | Proves the safety properties |

## What this deliberately does NOT do yet

- **No mailbox.** `emailfmt.parse_file` reads sample files. Real use = replace
  it with an Outlook reader (win32com "方案A" or a lighter IMAP/Graph "方案B").
  The pipeline downstream is unchanged.
- **No LLM.** Extraction is deterministic regex/keyword. `extract()` is a plug
  point — drop an LLM extractor in behind the same interface; the writer neither
  knows nor cares which produced the draft.
- **One ring.** Only Confirm (+ its silence timer). Ship/receive/reconcile/close
  are the north star, added *after* this ring earns its keep on real data.
- **No accuracy claim.** Confidence scores are heuristic. A "95% correct on
  N emails" number needs a labelled golden set (the trust stage).

## Run it on your own mail (local only)

Your suppliers, POs and mail never go into this repository. Keep them in a
folder outside it and point Metis there:

```bash
mkdir -p ~/metis-local && cd metis-writer
export METIS_DB=~/metis-local/metis.db              # your database, not the demo one
export METIS_PROFILES=~/metis-local/profiles.json   # your supplier profiles
python3 -m metis.cli init --empty                   # no demo lines
python3 -m metis.cli add-line ACM-1234567 ACME 1234567 56 2026-06-20 --desc "what was ordered"
python3 -m metis.cli intake ~/metis-local/mail/01-confirmation.msg   # one file at a time, oldest first
python3 -m metis.cli drafts && python3 -m metis.cli show 1
python3 -m metis.cli approve 1 --by me --now 2026-06-24      # or reject 1 --reason "…"
python3 -m metis.cli exceptions --now 2026-06-30
python3 -m metis.cli inbox                                    # every mail read, and what became of it
```

`profiles.json` holds the same keys as the codename profiles in
`metis/profiles.py` (copy KESTREL's and change name, match, ref_regex, wedge):

```json
{"suppliers":  {"ACME": {"name": "…", "match": ["a word every supplier mail has, e.g. its domain"],
                          "ref_regex": "(?:(?:PO|ORDERS?)[\\s_#:]*)?(?<![\\d-])\\d{7}(?!\\d)",
                          "ref_normalize": "numeric-core", "ref_level": "po", "date_format": "DMY",
                          "wedge": "ship", "confirm_sla_days": 5, "booking_sla_days": 2,
                          "incoterm": "EXW", "ship_complete": false}},
 "forwarders": {"FWD": {"name": "…", "match": ["forwarder domain"], "date_format": "DMY"}},
 "own_domains": ["@your-company-domain"]}
```

`metis-writer/local/` is git-ignored if you prefer to keep the file there.
Delete the folder when you are done.

## Privacy

All names are codenames (Cascade Drive Systems, Helix Anchoring). No real supplier,
employer, person, or ERP code appears. Keep it that way: before wiring real
data, keep the store private/local and never commit real tokens.


## Mail-file intake (added 2026-12-04)

`parse_file()` sniffs the content and reads three formats into the same dict:
standard RFC 822 **.eml** (multipart, folded headers, quoted-printable/base64,
HTML-only bodies), Outlook **.msg** (a small read-only OLE reader in
`metis/mailreader.py`), and the original demo `---BODY---` format. A mail file
also carries its sent `date`; `intake` without `--now` uses it.

Attachments: text attachments are read; PDFs are read **only if** the
optional `pdfplumber` is installed (otherwise filename only — nothing else
needs it); xlsx and images keep their filename. A damaged .msg is refused,
never half-read. Fixtures are codename-only and regenerate with
`python3 tests/build_samples.py`.

## Typed attachments (added 2026-12-04, gap #2)

Raw attachment text poisoned extraction in format testing (expiry and due
dates as "conflicting dates", item/vendor codes as extra PO refs, our own
PO's T&C as a cancellation, an attached invoice turning a ready notice into
an "invoice"). Now:

- The extractor reads only the **subject**, the **latest message with its
  signature cut at the sign-off**, and a supplier **order acknowledgement**.
- `metis/documents.py` classifies every attachment (filename, else the
  document's own title) as `packing_list` / `invoice` / `coc` /
  `purchase_order` / `order_ack` / `other`, and parses the shipping documents
  into labelled fields: PL lines (item, qty, UoM), lots + expiry, gross kg,
  pallets; invoice no/date, due date, currency, total, net terms; COC lots,
  expiry, manufacture date. A date with two readings stays raw (`iso=None`).
- Those fields go into the draft's provenance as `documents` — **observed,
  never written to state**, never a promised date. They are the input for the
  receipt/invoice ring (gap #6).
- A shipping document's **labelled** PO ref ("Customer PO: …") is a
  cross-check: if it names a PO the mail does not, a human looks; if the mail
  names none, it is a fallback at confidence 0.7. Bare 7-digit runs in a
  document never count.
- Cancel vocabulary is word-bounded ("avoid" is not "void").

## Several POs, several lines (added 2026-12-04, gap #3)

One mail may now propose **several drafts** — all or nothing: every target
line is resolved first, and if any one can't be, the whole mail goes to a
human and nothing is drafted.

- **Several POs in one mail**: each PO's own sentences are typed separately.
  The mail drafts for all of them only when it says the same thing about each
  ("Orders 7409762 and 7410355 are ready", or POs in the subject + one
  statement in the body). "A is ready. B will follow next week" or "A is ready.
  B is delayed" -> a human. If shipping documents name POs, every PO the mail
  mentions must be covered by one. A bare number that continues a prefixed
  list ("PO# 7408251 / 7409762") counts as a ref.
- **Multi-line PO named by number only** (profile `ref_level: "po"`, e.g.
  KESTREL): which lines a ready/shipped notice covers comes from the packing
  list's (else invoice's) **item rows**, matched to `delivery_lines.item_code`.
  Rows take the PO of their own label or of the section header above them.
  Lines not on the document are left alone and recorded as
  `po_lines_not_in_document` (a partial shipment). Per-line observed qty + UoM
  go in provenance (not state). No document -> a human. A confirmation or date
  change of the PO applies to all its lines (`applies_to` in provenance).
  Line-level suppliers (`ref_level: "line"`) keep the old rule: a bare PO with
  several lines is ambiguous.
- `delivery_lines.item_code` is new; an older database is migrated in place.
  Re-run `init` to get the seeded 3-line PO `7410355`.

## Who sent it: supplier, forwarder, or us (added 2026-12-04, gap #4)

The **sender** now decides how a mail is read, before any content is matched
(a forwarder's mail and our own PO both *name* the supplier, which used to
make the first a "supplier" mail and the second an "unknown supplier").

- **Our own mail** (`profiles.OWN`; codename `@buyer.example` in the repo —
  add the real domain at run time with `METIS_OWN_DOMAINS=@yourdomain`, never
  commit it): never drafted — nothing we say is evidence of a supplier or
  forwarder event. Recognised as `outgoing_po` / `outgoing`, matched to a
  supplier by its **To/Cc** (now read from .eml, .msg and the demo format).
  An outgoing PO the tracker has never heard of goes to a human to add.
- **Forwarder** (`profiles.FORWARDERS`, e.g. codename PELICAN): its own type
  vocabulary — booking confirmed -> `booked`, departed/on board -> `shipped`,
  revised ETA/delay -> new kind `transit_update`; a quote writes nothing (the
  booking clock keeps running). Dates count only under their **label** (ETD,
  ETA, collection/pick-up; "revised from X to Y" -> Y; "TBA" -> none), so
  several dates are normal but two values for one label, or a D/M-vs-M/D
  ETA, go to a human. Only **labelled** refs count ("Your ref: PO 7408251") —
  its job/container numbers are not POs. The supplier comes from the text, or
  failing that from whose labelled PO refs it carries.
- A forwarder event lands only on lines **already in the shipping pipeline**
  (booked <- ready/booked; shipped <- ready/booked/in transit; transit update
  <- booked/in transit). None there -> a human ("record the supplier's ready
  notice first"). Other lines of the PO are left alone and recorded.
- `delivery_lines` gains derived `etd` / `eta` (older databases migrated in
  place); `booked` may carry `pickup_date` / `booking_ref` in its payload.


## Reading the same mail twice (added 2026-12-06)

Intake is idempotent **per message, not per file**. Every reading is recorded
in `intake_log`, in the same SQLite transaction as that message's drafts.

- **The key** (`metis/msgkey.py`): the Message-ID (`.eml` header; Outlook
  `.msg` PR_INTERNET_MESSAGE_ID or its transport headers) when it looks like
  a real one, so a `.eml` and a `.msg` export of one mail match (the domain
  part compared case-insensitively). Without a reliable Message-ID: a SHA-256
  over sender address, the sending moment (UTC, to the second), subject, body
  (whitespace-normalised) and each attachment's name and byte digest. The file
  name and path are never part of it, so renaming, moving or a restart change
  nothing.
- **No Message-ID, limits stated:** a byte-identical resend with no date can't
  be told apart from the original, so it counts as the same message (nothing
  is written twice). A `.eml` and a `.msg` export of the same mail *without* a
  Message-ID may not match, because the exporters render the body differently.
  The second export then has the same sender, subject and sending minute as a
  mail already read, so it is held for a human to link ("near duplicate") —
  it never drafts again, even after the first was approved or rejected. The
  same holds for an export *with* a Message-ID of a mail first read without
  one, and for two ID-less mails seconds apart with one text. Two mails whose
  sending seconds differ *and* whose facts differ are two messages.
- **A hold is sticky.** Reading a held mail again returns the hold (counted),
  never a draft, until a person decides:
  `python3 -m metis.cli release <key> --as new` (read it as its own message on
  the next import) or `--as same` (file it as the mail already read).
  `inbox --outcome held` lists them with their keys; `--outcome human` lists
  everything waiting on a person, holds included.
- **Already drafted or ignored:** reading it again returns the first result
  (same event ids with their *current* states) and writes nothing. An
  approved, rejected or undone draft stays that way; a re-read never reopens it.
- **Went to a human** (unknown PO, missing profile, ambiguity): the next import
  tries again, so once the missing order line or profile is added it can
  draft. Attempts are counted.
- **A new mail** with the same subject and PO is a new message and is
  processed normally. If a draft from an earlier mail is still waiting on the
  same line, the new draft says so in its provenance.
- **A Message-ID reused** by a mail with a different sender or subject goes to
  a human as a conflict. So does the same Message-ID with *different business
  facts* — type, refs, date, batches, quantity, line, and the item rows of any
  attached document ("ready" became "shipped 24/09"; qty 8 became 80; the
  packing slip names another item). Each conflict gets its own ledger row
  (`<key>#conflict:…` / `<key>#reuse:…`) and nothing is written; replaying the
  first mail still answers as the first mail. The same facts in another
  rendering (`.eml` vs `.msg`) are the same message.
- **Upgrading an older database:** a ledger written by an earlier version is
  found under the key that version used (the Message-ID as written; the
  date- and minute-era content digests). A ledger row with no recorded facts
  whose mail now reads differently is held (it cannot be compared). Events
  written before message keys existed carry none: a mail whose draft would
  repeat one on the same line — same kind and an equivalent payload (an old
  `shipped {promised_date}` equals `shipped {etd}`), or any earlier ready /
  shipped / booked step — is held for a human to link. A file name is never
  evidence: a new confirmation exported under an old file name drafts.
- **Concurrency and crashes:** each import holds the database write lock
  (`BEGIN IMMEDIATE`) from the "seen it?" check to the last draft, so
  parallel imports serialise. A crash rolls back the drafts and the ledger
  row together, so there is never a half-drafted mail, and the retry is clean.
  `approve`, `reject` and `undo` are now single transactions too.
- `python3 -m metis.cli inbox [--outcome human]` lists every message read:
  outcome, attempts, file, and for the ones a human must handle, the reason.

## Business rules hardened (added 2026-12-06)

The same four rules are enforced at both entry points (writer `intake`, and
the dashboard's `Engine.intake` in `app/lib/ai.js`, a separate parser):

- **Several POs, several deliveries.** `PO  7408251` (two spaces), `PO#`,
  `PO:` and `Po_` are all POs. Each PO keeps the supplier's own delivery
  numbers (`delivery_refs` in the draft's provenance), read by position:
  "Delivery A for PO 1", "PO 1 (Delivery A, B)", or "Delivery A / PO 1 + 2"
  (one delivery for both). Any other arrangement goes to a human. The writer
  then drafts each PO; the dashboard, which works one PO per message, lists
  both POs and their deliveries and writes nothing.
- **Ready is not shipped.** "Ready for collection / dispatch / to ship" is a
  ready notice, never a shipment. A mail saying one PO is ready and another
  has shipped goes to a human.
- **Documents never move a date.** A commercial invoice or packing slip
  (attached, or pasted as rows) is evidence only. "Packing slip" no longer
  votes for "slip" (reschedule), and "payment due" is not an arrival date.
- **An apology is not a delay.** "Apologies for the delay in replying" and a
  standard lead time ("four weeks") are not a reschedule, and a lead time is
  not a date. A real delay ("delayed ... new ready date 21/09/2026") still is.
- **RDD is ours.** "RDD-19/10" (or "requested by …") is the buyer's requested
  date quoted back. It is not an item code, never a supplier promise, and with
  no year it stays raw (`iso: null`). Kept as `buyer_requested_dates`.

Second acceptance round (same day), each a counter-example that drafted a
wrong date or dropped a PO:

- `P.O. No. 7409762`, `PO Number`, `Purchase Order` are POs too, and a PO
  marker whose number can't be read sends the whole mail to a human (on the
  dashboard this used to put the second PO's ETA on the first).
- "Ready to be shipped / dispatched on <date>" is a ready date. A supplier's
  "shipped on <date>" is drafted as `etd`, never as a promised date.
- `Delivery No. 83140`, `Delivery-83140`, `DN-83140` keep their numbers; a
  batch offered to "either PO A or PO B" stays unassigned; an unreadable batch
  number is reported.
- An attachment's own title outranks its file name: `confirmation-1.pdf`
  titled COMMERCIAL INVOICE is an invoice, and the disagreement goes to a
  human. A payment-due line is never a promise.
- "On … wrote:" ends the newest message; `>` lines are never read for dates.
- `RDD-2026-10-19` (year first) is ours too.

## Long mail and attachment evidence (added 2026-12-06)

- **Long threads.** Only the newest message of a thread is evidence (as
  before). The writer now records how much quoted history it did *not* read
  (`thread` in provenance; the CLI prints it), so a long thread is never cut
  silently. The dashboard (`Engine.intake`) used to refuse any paste over
  16,000 characters with an error and keep nothing. Now, if the newest message
  fits, only that is read and the unread history is reported. If the newest
  message alone is over 16,000 characters, nothing is read or guessed from a
  cut-off part: the mail is logged as **not processed** (document, inbox row
  `not_processed`, an alert with the reason, and the manual route: read it, or
  paste just the reply that matters).
- **Delay notices** (`documents.py`, kind `transport_schedule`): a
  multi-leg delay or arrival notice is read leg by leg. The ETA taken is the
  one at the stated destination port (`Port of discharge` / `Final
  destination`): never a transhipment leg's, never an old "(was …)" value. It
  keeps its source (`eta_source`: file, line number, the line itself). No
  destination, no ETA at it, a D/M-vs-M/D date, two different destination
  ETAs, or a mail that disagrees with the notice: all go to a human, with
  that reason. A supplier's (not a forwarder's) delay notice moves the
  arrival, not the promise, so it goes to a human with the ETA it states.
  Also to a human (second round): a destination ETA that is not known yet
  ("TBC", "TBA", "to be advised" — a "next review" date is never taken in its
  place), a value labelled previous / old / original, and two different
  discharge ports. "Discharge port (POD) = X" is read as the destination.
- **PDF page cap.** PDFs are read up to 50 pages. A longer one is flagged
  ("only the first 50 of N pages were read") and goes to a human. It is never
  treated as fully read.
- Samples: `samples/mail_forwarder_delay_notice.eml` and
  `samples/mail_long_thread_kestrel.eml` (fictional; regenerate with
  `tests/build_samples.py`).

## Round 3: draft only from sentences read safely (added 2026-12-06)

After two acceptance rounds in which each fixed phrasing was followed by a new
one, the reader stops trying to interpret risky sentences at all:

- **The fact-sentence gate** (`extract._gate`). A sentence in the subject or
  newest message that states a fact (a PO, a date, ready / shipped / ETA /
  confirmed …) *and* carries a word that can turn it around — not, never,
  unknown, TBC, to be advised, pending, previous, former, withdrawn, if,
  unless, subject to … — sends the whole mail to a human with that sentence
  quoted. No value is proposed. Courtesy lines ("do not hesitate to contact
  us if …") are ignored; an order acknowledgement's T&C are never scanned.
- **Quoted lines are not evidence.** `>` lines supply no PO, quantity or date
  (supplier and forwarder mail alike).
- **Order lists.** A labelled order code that is not one of the supplier's
  POs ("PO#QZ-91") stops the mail; a batch offered to "PO A or PO B" is
  unassigned like "either … or"; "at either gate" is not about orders.
- **Roles.** "ready to be loaded and shipped" is ready; "shipped. ETA 24/09"
  gives no ship date and goes to a human; "Your RDD = …", "Buyer's requested
  ETA (RDD) = …" are buyer dates; "for delivery 2026-09-24" is a date, never
  batch number 2026.
- **Documents.** An invoice title below a letterhead (line 4 or 5) still wins
  over a "confirmation" file name. A payment clause on the delivery-date line
  ("Delivery date: 24/09/2026 Payment terms: net 30") is cut from its label
  on; the delivery date stays.
- **Delay notices, clause by clause.** "Previous destination ETA: 02 Nov;
  revised destination ETA: 09 Nov" → 09 Nov. A revised / current value
  replaces plain and leg values; a revised value still pending (TBC, not yet
  confirmed, 待定) blocks; a destination ETA whose value can't be read blocks.
  Every destination-port declaration counts, including "Port of discharge
  Cinder Reach" (no colon) and "Ember Quay / Cinder Reach" in one field.


## Round 4: one answer per mail, and no draft from a question (added 2026-12-07)

- **Not a statement, not a draft.** A sentence that asks ("Can you confirm
  whether…", "Dispatch enquiry for 24/09"), sets a condition ("only upon
  receipt of your deposit", "only after 24/09"), withdraws ("Please disregard
  that date.", "Correction follows."), or calls a value original / prior goes
  to a human with that sentence quoted. Withdrawal words count even in a
  sentence that names no fact. Courtesy lines ("If you have any questions…")
  are still ignored.
- **A date must say what it is for.** "Our next progress review is on
  24/09/2026" names no delivery, ship, ready or arrival: no draft.
- **An acknowledgement's own lines are checked.** Lines with a date in an
  order acknowledgement go through the same gate ("Delivery date: 24/09/2026
  (not confirmed)." → human); its terms and conditions, which carry no date,
  do not. A standalone "COMMERCIAL INVOICE" title anywhere in a file named
  like a confirmation makes it an invoice; "Settlement deadline" and similar
  payment labels are terms, never a delivery date.
- **Delay notices, every clause.** Clauses split on "." and "," before a
  label as well as ";"; the rest of a leg line is read after the leg
  ("…ETA 09 Nov 2026; revised destination ETA: 17 Nov 2026" → 17 Nov). A
  withdrawn ETA or "current estimate to follow" blocks. "Discharge port is
  now Cinder Reach" is a second destination. A notice that covers only one of
  the mail's POs gives its ETA to none of them.
- **One mail, one answer.** The same bytes under another key — exported
  without its Message-ID, a conflict / reused-ID row, an earlier version's key,
  a Message-ID domain written in capitals — answer from that row: still held,
  already read (with each draft's current state), or linked. An earlier
  version's identity question left as "human" becomes a hold, never a retry
  that drafts. A mail an earlier version may have read as a different status
  step (ready vs shipped) is held with that old decision shown, until
  `metis release … --as new`. Stored facts without quantities (v1) can no
  longer vouch that a changed mail says the same thing.
