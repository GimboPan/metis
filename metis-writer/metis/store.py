"""The trusted writer — event-sourced SQLite state store.

Design laws (these are the whole point):
  1. delivery_lines is DERIVED. It is only ever mutated by _recompute(), which
     replays committed, non-reversed events. No other code writes to it.
  2. propose() writes a DRAFT event and touches nothing else. A draft has zero
     effect on state — fail-safe by construction.
  3. approve() is the ONLY path from draft -> committed, and it records who and
     when. commit != propose.
  4. undo() reverses any committed event by marking it reversed and replaying;
     because state is a pure function of the committed event log, undo is exact.
  5. Determinism: state is replayed in event_id order with no wall-clock. The
     caller passes `now` (ISO date) so runs are reproducible.
"""
import json
import sqlite3
from contextlib import contextmanager
from datetime import date

SCHEMA = """
CREATE TABLE IF NOT EXISTS delivery_lines (
    line_id       TEXT PRIMARY KEY,
    supplier_id   TEXT NOT NULL,
    po_ref        TEXT NOT NULL,
    line_ref      TEXT NOT NULL,
    description   TEXT,
    item_code     TEXT,                    -- supplier item code; maps packing-list rows to lines
    qty_ordered   INTEGER,
    order_date    TEXT NOT NULL,          -- ISO; when the PO was placed (confirm-timer origin)
    status        TEXT NOT NULL DEFAULT 'open',   -- DERIVED: open|confirmed|ready_for_collection|booked|in_transit
    promised_date TEXT,                    -- DERIVED
    ready_date    TEXT,                    -- DERIVED; EXW ready-for-collection (booking-timer origin)
    etd           TEXT,                    -- DERIVED; forwarder's departure date (gap #4)
    eta           TEXT,                    -- DERIVED; forwarder's arrival date (gap #4)
    updated_at    TEXT
);

CREATE TABLE IF NOT EXISTS line_events (
    event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    line_id      TEXT NOT NULL REFERENCES delivery_lines(line_id),
    kind         TEXT NOT NULL,            -- confirmed|date_change|ready_for_collection|booked|shipped|transit_update|reversal
    payload      TEXT NOT NULL DEFAULT '{}',
    state        TEXT NOT NULL DEFAULT 'draft',  -- draft|committed|rejected|reversed
    provenance   TEXT NOT NULL DEFAULT '{}',     -- where this came from (source, field, confidence)
    reverses     INTEGER,                  -- event_id this reversal cancels
    reject_reason TEXT,
    approver     TEXT,
    created_at   TEXT NOT NULL,            -- sim 'now' at propose time
    decided_at   TEXT                      -- 'now' at approve/reject/undo time
);

-- one row per MESSAGE read (not per file): the idempotency ledger. Written in
-- the same transaction as the message's drafts, so it is never ahead of or
-- behind them. See msgkey.py for how the key is built.
CREATE TABLE IF NOT EXISTS intake_log (
    msg_key      TEXT PRIMARY KEY,          -- mid:<Message-ID> | sha:<content digest>
    key_kind     TEXT NOT NULL,             -- message-id | content
    content_sha  TEXT NOT NULL,
    sender       TEXT,
    subject      TEXT,
    sent_at      TEXT,
    first_source TEXT,                      -- file name it was first read from (display only)
    last_source  TEXT,
    outcome      TEXT NOT NULL,             -- drafted | human | ignored
    reason       TEXT,                      -- why a human / why ignored
    event_ids    TEXT NOT NULL DEFAULT '[]',
    attempts     INTEGER NOT NULL DEFAULT 1,
    first_seen   TEXT NOT NULL,
    last_seen    TEXT NOT NULL,
    facts        TEXT                       -- the business facts read (round 2): a reused ID with other facts is a conflict
);
"""

# --- how each committed event mutates a line during replay -------------------
def _apply(line: dict, kind: str, payload: dict) -> dict:
    if kind == "confirmed":
        line["status"] = "confirmed"
        if payload.get("promised_date"):
            line["promised_date"] = payload["promised_date"]
    elif kind == "date_change":
        line["status"] = "confirmed"
        line["promised_date"] = payload.get("promised_date") or line["promised_date"]
    elif kind == "ready_for_collection":       # EXW: goods ready, WE owe a booking
        line["status"] = "ready_for_collection"
        line["ready_date"] = payload.get("ready_date") or line["ready_date"]
    elif kind == "booked":                     # forwarder booking made -> clock stops
        line["status"] = "booked"
        _transit_dates(line, payload)
    elif kind == "shipped":
        line["status"] = "in_transit"
        _transit_dates(line, payload)
    elif kind == "transit_update":             # forwarder revises ETD/ETA; status unchanged
        _transit_dates(line, payload)
    elif kind == "reversal":
        pass  # tombstone only; the reversed event is already skipped in replay
    return line


def _transit_dates(line, payload):
    for k in ("etd", "eta"):
        if payload.get(k):
            line[k] = payload[k]


class Store:
    def __init__(self, path: str):
        # autocommit mode: every multi-statement write is wrapped explicitly in
        # transaction() (BEGIN IMMEDIATE), so two processes can't interleave
        # and a crash mid-write leaves nothing half-done
        self.db = sqlite3.connect(path, timeout=30, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")  # enforce the schema's REFERENCES
        self._in_tx = False
        self._migrate()

    @contextmanager
    def transaction(self):
        """One atomic unit. Takes the database write lock up front, so the
        check-then-write inside (e.g. "has this message been read?") cannot
        race another process. Nested calls join the outer transaction."""
        if self._in_tx:
            yield
            return
        self.db.execute("BEGIN IMMEDIATE")
        self._in_tx = True
        try:
            yield
        except BaseException:
            self.db.execute("ROLLBACK")
            raise
        else:
            self.db.execute("COMMIT")
        finally:
            self._in_tx = False

    def _migrate(self):
        """Bring an older database up to date in place (item_code, etd, eta)."""
        cols = {r["name"] for r in self.db.execute("PRAGMA table_info(delivery_lines)")}
        if not cols:
            return
        for col in ("item_code", "etd", "eta"):        # gap #3, gap #4
            if col not in cols:
                self.db.execute(f"ALTER TABLE delivery_lines ADD COLUMN {col} TEXT")
        self.db.executescript(SCHEMA)                  # adds intake_log to older DBs
        ilog = {r["name"] for r in self.db.execute("PRAGMA table_info(intake_log)")}
        if "facts" not in ilog:
            self.db.execute("ALTER TABLE intake_log ADD COLUMN facts TEXT")

    def close(self):
        self.db.close()

    def init_schema(self):
        self.db.executescript(SCHEMA)

    # --- seed / read ---------------------------------------------------------
    def add_line(self, line_id, supplier_id, po_ref, line_ref, description,
                 qty_ordered, order_date, item_code=None):
        self.db.execute(
            "INSERT INTO delivery_lines(line_id,supplier_id,po_ref,line_ref,"
            "description,item_code,qty_ordered,order_date,status,promised_date,updated_at) "
            "VALUES(?,?,?,?,?,?,?,?,'open',NULL,?)",
            (line_id, supplier_id, po_ref, line_ref, description, item_code, qty_ordered,
             order_date, order_date),
        )

    def lines(self):
        return [dict(r) for r in self.db.execute(
            "SELECT * FROM delivery_lines ORDER BY line_id")]

    def line(self, line_id):
        r = self.db.execute("SELECT * FROM delivery_lines WHERE line_id=?",
                            (line_id,)).fetchone()
        return dict(r) if r else None

    def match_line(self, po_ref, line_ref=None):
        """Return (line, None) or (None, reason). Never silently substitutes a
        sibling line: a specific line_ref that isn't found routes to a human, and
        a bare PO with multiple lines is ambiguous, not a guess."""
        if line_ref and line_ref != po_ref:
            r = self.db.execute("SELECT * FROM delivery_lines WHERE line_ref=?",
                                (line_ref,)).fetchone()
            if r:
                return dict(r), None
            return None, f"line {line_ref} matches no known delivery line — needs a human"
        rows = [dict(x) for x in self.db.execute(
            "SELECT * FROM delivery_lines WHERE po_ref=? ORDER BY line_id", (po_ref,))]
        if not rows:
            return None, f"{po_ref} matches no known delivery line — needs a human"
        if len(rows) > 1:
            return None, f"{po_ref} covers {len(rows)} lines — specify which — needs a human"
        return rows[0], None

    def lines_for_po(self, po_ref):
        return [dict(x) for x in self.db.execute(
            "SELECT * FROM delivery_lines WHERE po_ref=? ORDER BY line_id", (po_ref,))]

    def events(self, line_id=None, state=None):
        q, args = "SELECT * FROM line_events", []
        conds = []
        if line_id:
            conds.append("line_id=?"); args.append(line_id)
        if state:
            conds.append("state=?"); args.append(state)
        if conds:
            q += " WHERE " + " AND ".join(conds)
        q += " ORDER BY event_id"
        return [dict(r) for r in self.db.execute(q, args)]

    def event(self, event_id):
        r = self.db.execute("SELECT * FROM line_events WHERE event_id=?",
                            (event_id,)).fetchone()
        return dict(r) if r else None

    # --- the writer ----------------------------------------------------------
    PROPOSABLE_KINDS = ("confirmed", "date_change", "ready_for_collection",
                        "booked", "shipped", "transit_update")

    def propose(self, line_id, kind, payload, provenance, now):
        """Write a DRAFT event. Touches nothing else. Fail-safe: no state change."""
        if not self.line(line_id):
            raise ValueError(f"unknown line {line_id}")
        if kind not in self.PROPOSABLE_KINDS:
            raise ValueError(f"refusing to propose unknown kind '{kind}'")
        if kind == "date_change" and not payload.get("promised_date"):
            raise ValueError("date_change needs a promised_date")
        if kind == "transit_update" and not (payload.get("etd") or payload.get("eta")):
            raise ValueError("transit_update needs an etd or an eta")
        if kind == "ready_for_collection" and not payload.get("ready_date"):
            raise ValueError("ready_for_collection needs a ready_date")
        if not provenance:
            raise ValueError("refusing to propose without provenance")
        cur = self.db.execute(
            "INSERT INTO line_events(line_id,kind,payload,state,provenance,created_at) "
            "VALUES(?,?,?, 'draft', ?, ?)",
            (line_id, kind, json.dumps(payload), json.dumps(provenance), now),
        )
        return cur.lastrowid

    def approve(self, event_id, approver, now):
        with self.transaction():
            ev = self.event(event_id)
            if not ev:
                raise ValueError(f"no event {event_id}")
            if ev["state"] != "draft":
                raise ValueError(f"event {event_id} is '{ev['state']}', not draft")
            self.db.execute(
                "UPDATE line_events SET state='committed', approver=?, decided_at=? "
                "WHERE event_id=?", (approver, now, event_id))
            self._recompute(ev["line_id"], now)
        return self.line(ev["line_id"])

    def reject(self, event_id, reason, now):
        with self.transaction():
            ev = self.event(event_id)
            if not ev:
                raise ValueError(f"no event {event_id}")
            if ev["state"] != "draft":
                raise ValueError(f"event {event_id} is '{ev['state']}', not draft")
            self.db.execute(
                "UPDATE line_events SET state='rejected', reject_reason=?, decided_at=? "
                "WHERE event_id=?", (reason, now, event_id))

    def undo(self, event_id, now, reason="undo"):
        with self.transaction():
            ev = self.event(event_id)
            if not ev:
                raise ValueError(f"no event {event_id}")
            if ev["state"] != "committed":
                raise ValueError(f"can only undo a committed event; {event_id} is '{ev['state']}'")
            if ev["kind"] == "reversal":
                raise ValueError("a reversal is an audit tombstone and cannot itself be undone")
            # append an audit tombstone, mark the target reversed, replay
            self.db.execute(
                "INSERT INTO line_events(line_id,kind,payload,state,provenance,reverses,created_at,decided_at) "
                "VALUES(?, 'reversal', '{}', 'committed', ?, ?, ?, ?)",
                (ev["line_id"], json.dumps({"reason": reason}), event_id, now, now))
            self.db.execute(
                "UPDATE line_events SET state='reversed', decided_at=? WHERE event_id=?",
                (now, event_id))
            self._recompute(ev["line_id"], now)
        return self.line(ev["line_id"])

    # --- derivation (the ONLY mutator of delivery_lines) ---------------------
    def _recompute(self, line_id, now):
        row = self.line(line_id)
        if not row:
            return
        # baseline = the seeded order facts, nothing acknowledged yet.
        # Replay in DECISION order (decided_at) so the human's most recent
        # approval wins even if it was proposed earlier; event_id breaks ties.
        state = {"status": "open", "promised_date": None, "ready_date": None,
                 "etd": None, "eta": None}
        rows = self.db.execute(
            "SELECT kind, payload FROM line_events WHERE line_id=? AND state='committed' "
            "ORDER BY decided_at, event_id", (line_id,))
        for ev in rows:
            _apply(state, ev["kind"], json.loads(ev["payload"]))
        self.db.execute(
            "UPDATE delivery_lines SET status=?, promised_date=?, ready_date=?, etd=?, eta=?, "
            "updated_at=? WHERE line_id=?",
            (state["status"], state["promised_date"], state["ready_date"], state["etd"],
             state["eta"], now, line_id))

    # --- the intake ledger (idempotency) -------------------------------------
    def intake_record(self, msg_key):
        r = self.db.execute("SELECT * FROM intake_log WHERE msg_key=?", (msg_key,)).fetchone()
        if not r:
            return None
        d = dict(r)
        d["event_ids"] = json.loads(d["event_ids"])
        return d

    def intake_records(self, outcome=None):
        q, args = "SELECT * FROM intake_log", []
        if outcome == "human":
            q += " WHERE outcome IN ('human','held')"      # both wait on a person
        elif outcome:
            q += " WHERE outcome=?"; args.append(outcome)
        q += " ORDER BY first_seen, rowid"
        out = []
        for r in self.db.execute(q, args):
            d = dict(r)
            d["event_ids"] = json.loads(d["event_ids"])
            out.append(d)
        return out

    def save_intake(self, rec, now):
        """Insert a message's first reading, or update a retried one."""
        prev = self.intake_record(rec["msg_key"])
        if prev is None:
            self.db.execute(
                "INSERT INTO intake_log(msg_key,key_kind,content_sha,sender,subject,sent_at,"
                "first_source,last_source,outcome,reason,event_ids,attempts,first_seen,last_seen,facts) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)",
                (rec["msg_key"], rec["key_kind"], rec["content_sha"], rec.get("sender"),
                 rec.get("subject"), rec.get("sent_at"), rec.get("source"), rec.get("source"),
                 rec["outcome"], rec.get("reason"), json.dumps(rec.get("event_ids") or []), now, now,
                 rec.get("facts")))
        else:
            self.db.execute(
                "UPDATE intake_log SET outcome=?, reason=?, event_ids=?, attempts=attempts+1, "
                "last_source=?, last_seen=?, facts=? WHERE msg_key=?",
                (rec["outcome"], rec.get("reason"), json.dumps(rec.get("event_ids") or []),
                 rec.get("source"), now, rec.get("facts"), rec["msg_key"]))

    def release_intake(self, msg_key, outcome, reason, now):
        """A human decided a held mail: 'human' = read it again as its own
        message on the next import; 'ignored' = it was the mail already read."""
        self.db.execute("UPDATE intake_log SET outcome=?, reason=?, last_seen=? WHERE msg_key=? AND outcome='held'",
                        (outcome, reason, now, msg_key))
        return self.db.execute("SELECT changes()").fetchone()[0]

    def hold_intake(self, msg_key, now):
        """An earlier version left an identity question as 'human'; it becomes a sticky hold."""
        self.db.execute("UPDATE intake_log SET outcome='held', last_seen=? WHERE msg_key=? AND outcome='human'",
                        (now, msg_key))

    def touch_intake(self, msg_key, source, now):
        """A duplicate reading: count it, change nothing else."""
        self.db.execute("UPDATE intake_log SET attempts=attempts+1, last_source=?, last_seen=? "
                        "WHERE msg_key=?", (source, now, msg_key))

    def pending_drafts(self, line_id):
        return [r["event_id"] for r in self.db.execute(
            "SELECT event_id FROM line_events WHERE line_id=? AND state='draft' ORDER BY event_id",
            (line_id,))]
