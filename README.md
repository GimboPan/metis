# Metis

**Your supply pilot in the AI era.**

Metis is a personal R&D project: an AI co-pilot for the purchase-order
lifecycle — from the moment a PO is placed, through supplier confirmation,
ready-for-collection, freight booking and transit, to receipt and settlement.
It reads the messages that move a PO forward, proposes what should change, and
lets a human approve every change.

> **中文简介** — Metis（墨提斯）是一个个人研发项目：采购订单全生命周期的 AI 副驾。
> 它读懂推动一张 PO 往前走的每一封消息（供应商确认、备货、货代订舱、在途、收货），
> 提出该改什么，由人逐条批准。原则是"副驾，不是自动驾驶"：读不准就交给人，
> 永不自己发送，永不直接写 ERP。

## Principles

- **Co-pilot, not autopilot.** Every write is a *draft* first. A human approves,
  rejects or undoes it; nothing commits on its own.
- **Refuse to be confidently wrong.** An ambiguous date, a second PO the message
  doesn't explain, a document that disagrees with the mail — any of these routes
  to a human instead of producing a plausible-looking bad update.
- **A closed format for automatic writes.** The dashboard reads any wording,
  but changes an order line on its own only when every line of the newest
  message is in a closed format: a fact line
  (`PO-26045 HX-IR41 qty 400 [confirmed] [ETD …] ETA [Place] 2026-06-21`), a PO
  line ("all lines confirmed as scheduled"), a greeting or sign-off from a fixed
  list, or a header. Anything else is a one-click approval showing the sentence
  it came from. A sentence that asks, negates, withdraws, sets a condition or a
  range, or calls a value provisional or old is a follow-up with no proposed
  value — for dates, prices and split schedules alike.
- **Silence is an exception.** A PO nobody has confirmed, or goods ready for
  collection that nobody has booked, surfaces on its own once its window passes.
- **Every change is traceable.** State is replayed from an event log; each event
  records where it came from, who approved it, and can be reversed exactly.
- **Offline by default.** No mailbox, ERP or cloud connection; the browser demo
  makes zero network requests.

## What's in this repository

| Path | What it is |
| --- | --- |
| [`app/`](app/) | Browser demo. A client-side engine (SQLite in WebAssembly via sql.js, saved to `localStorage`) with a full world simulator: suppliers, SKUs, POs, supplier replies, receipts. Views: overview, action centre, PO tracking board, background autopilot, guided walkthrough, open orders, receipt & settlement, suppliers, inbox, audit log, and a "reality check" view on where rule-based extraction stops being reliable on messy message formats. |
| [`server/`](server/), [`runtime/`](runtime/) | A local background service that keeps working POs on a simulated clock with the browser closed: confirmation SLAs, chasers, approvals that resume after restart. Binds to `127.0.0.1` only. |
| [`metis-writer/`](metis-writer/) | The writer: message → extraction → **draft event** → human approval → committed, reversible write. Pure Python standard library. Reads standard mail files (`.eml`, Outlook `.msg`), types attachments (packing list, invoice, certificate, our own PO), handles one message covering several POs or several lines, and knows *who* is speaking (supplier, freight forwarder, or ourselves). See its [README](metis-writer/README.md). |
| [`test/`](test/) | Headless harness, integration and background-service tests, and a browser verification script. Test runs write their synthetic evidence to `test/evidence/` and screenshots to `test/shots/` (both git-ignored). Never shipped. |

## Quick start

**Browser demo** — any static server works:

```bash
cd app && python3 -m http.server 8777
```

Then open <http://localhost:8777/>.

**Background service** (Node; developed on Node 24) — on macOS double-click
`启动Metis.command`, or:

```bash
node server/control.mjs start
```

Then open <http://127.0.0.1:8770/#autopilot>. Stop it with `停止Metis后台.command`
or `node server/control.mjs stop`. `METIS_PORT`, `METIS_DATA_DIR` and
`METIS_DAY_MS` (demo speed) can be overridden.

**Writer** (Python 3.9+, no dependencies; `pdfplumber` is used for PDF text if
installed):

```bash
cd metis-writer
python3 -m metis.cli init
python3 -m metis.cli intake samples/mail_ready_kestrel.eml
python3 -m metis.cli drafts
python3 -m metis.cli approve 1 --by you
python3 -m metis.cli exceptions
```

## Tests

```bash
# writer
cd metis-writer && python3 -m unittest discover -s tests

# app + background service
node --test test/integration/*.test.mjs test/background/*.test.mjs

# engine harness (determinism, persistence, storage size)
node test/harness.mjs
```

## Honest limits

- It is a **local, single-user** system. It is not connected to a real mailbox,
  ERP, carrier or warehouse, and has no multi-user permissions.
- Extraction is **deterministic rules**, calibrated per supplier as data
  (reference formats, date conventions, which silence matters). There is a plug
  point for a language-model extractor; the writer downstream doesn't care which
  produced the draft.
- The simulator's headline automation rate is a statistic of the simulation,
  not a claim about production. The demo shows why: a near-100% "touchless"
  figure only becomes honest once the human works the exception queue.

## Data

Every company, person, product, PO number and message in this repository is
**fictional or synthetic**, written under codenames. Runtime databases
(`runtime/data/`, `metis-writer/data/`, `app/data/`) are git-ignored and never
committed.

## Licence

No licence has been chosen yet — all rights reserved. Third-party code bundled
in `app/vendor/` (sql.js, Chart.js) keeps its own MIT licence.
