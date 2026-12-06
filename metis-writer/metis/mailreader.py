"""Mail-file intake — RFC 822 .eml and Outlook .msg -> the pipeline's email dict.

Gap #1 from the 2026-12-04 full-lifecycle test: the old loader only read the
demo `---BODY---` format, so a standard MIME .eml came through with an EMPTY body
and a truncated (folded) subject, and an Outlook .msg could not be read at all.
Nothing downstream ever saw the mail.

This module turns either format into the same contract the rest of the
pipeline already uses:

    {subject, sender, to, date, body, attachments: [{filename, content_type, text}]}

`date` is the mail's own sent date as ISO (or None) and `to` the To + Cc
recipients as one string (gap #4: an outgoing mail is matched to a supplier by
who it went to) — both optional, ignored by anything that doesn't ask.

Deliberately still standard-library only (no deps, offline):
  - .eml via `email` with policy.default (unfolds headers, decodes charsets,
    quoted-printable and base64)
  - .msg via a small read-only OLE compound-file reader (below)

Attachment policy: text/* attachments carry their text. PDFs carry their
text IF the optional `pdfplumber` package is installed (nothing else needs
it; without it a PDF keeps its filename and an EMPTY text, exactly as
before). Other binaries (xlsx, images) keep filename and type, empty text.
Reading PDF text is safe only because of gap #2's fix: attachments are typed
by documents.py and a packing list / invoice / COC is never scanned like
body text again (raw PDF text in the extractor is what poisoned it in
format testing — expiry dates as promised dates, item codes as POs).
Inline signature images are dropped entirely: they are noise, not documents.
"""
import email
import hashlib
import html
import io
import logging
import re
import struct
from datetime import datetime, timedelta, timezone
from email import policy
from email.utils import parsedate_to_datetime

CFB_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"


# ---------------------------------------------------------------- helpers
def html_to_text(h: str) -> str:
    """Good-enough HTML -> text that keeps line structure, so Outlook's
    "From: / Sent:" reply headers still land on their own lines and the
    extractor's thread slicer can cut at them."""
    h = re.sub(r"(?is)<(script|style|head).*?</\1>", "", h or "")
    h = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</tr>|</li>|<hr[^>]*>", "\n", h)
    h = re.sub(r"(?i)</t[dh]>", " | ", h)
    h = re.sub(r"<[^>]+>", "", h)
    h = html.unescape(h).replace("\xa0", " ")
    h = re.sub(r"[ \t]+", " ", h)
    h = re.sub(r" *\n *", "\n", h)
    return re.sub(r"\n{3,}", "\n\n", h).strip()


def _nl(text):
    return (text or "").replace("\r\n", "\n").replace("\r", "\n").strip()


def _iso(dt):
    return dt.date().isoformat() if dt else None


def _sent(dt):
    """The sending moment in UTC, to the second: part of a message's identity
    when it has no Message-ID (two mails a minute apart are two mails). intake
    compares the minute to find a mail that may be the same one exported twice
    (.eml header and .msg submit time can differ by seconds)."""
    if not dt:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _decode_text_part(part) -> str:
    try:
        return part.get_content()
    except (LookupError, UnicodeDecodeError, KeyError):
        raw = part.get_payload(decode=True) or b""
        return raw.decode(part.get_content_charset() or "utf-8", errors="replace")


def pdf_reader_available() -> bool:
    try:
        import pdfplumber  # noqa: F401
        return True
    except ImportError:
        return False


MAX_PDF_PAGES = 50


def pdf_text(raw: bytes, max_pages: int = MAX_PDF_PAGES) -> str:
    return pdf_read(raw, max_pages)[0]


def pdf_read(raw: bytes, max_pages: int = MAX_PDF_PAGES):
    """(text, note) of a PDF via the optional pdfplumber. note is None when the
    whole document was read; otherwise it says what was NOT read — a PDF past
    the page cap is never cut silently. A PDF it cannot open (damaged,
    encrypted, not really a PDF, no pdfplumber) gives "" and a note: the
    attachment counts as unread, it never stops the mail."""
    try:
        import pdfplumber
    except ImportError:
        return "", "PDF not read: pdfplumber is not installed"
    logging.getLogger("pdfminer").setLevel(logging.ERROR)
    try:
        with pdfplumber.open(io.BytesIO(raw)) as pdf:
            total = len(pdf.pages)
            text = "\n".join((p.extract_text() or "") for p in pdf.pages[:max_pages]).strip()
            note = (f"only the first {max_pages} of {total} PDF pages were read"
                    if total > max_pages else None)
            return text, note
    except Exception:   # pdfminer raises a zoo of its own types on bad input
        return "", "PDF could not be opened (damaged, encrypted or not a PDF)"


def _attachment_text(ctype, name, raw_or_part):
    """(text, note) for a non-inline attachment; raw_or_part is bytes (.msg) or
    a MIME part. note says what was not read (see pdf_read), else None."""
    is_pdf = ctype == "application/pdf" or (name or "").lower().endswith(".pdf")
    if isinstance(raw_or_part, (bytes, bytearray)):
        if is_pdf:
            return pdf_read(bytes(raw_or_part))
        if ctype.startswith("text/") or re.search(r"\.(txt|csv)$", name or "", re.I):
            return bytes(raw_or_part).decode("utf-8", "replace"), None
        return "", None
    part = raw_or_part
    if is_pdf:
        return pdf_read(part.get_payload(decode=True) or b"")
    if part.get_content_maintype() == "text":
        text = _decode_text_part(part)
        return (html_to_text(text) if ctype == "text/html" else text), None
    return "", None


# ---------------------------------------------------------------- .eml
def _is_inline_image(part) -> bool:
    return (part.get_content_maintype() == "image"
            and (part.get_content_disposition() != "attachment" or part.get("Content-ID")))


def read_eml(data: bytes) -> dict:
    m = email.message_from_bytes(data, policy=policy.default)
    try:
        dt = parsedate_to_datetime(m["Date"]) if m["Date"] else None
    except (TypeError, ValueError):
        dt = None
    date, sent = _iso(dt), _sent(dt)

    body = ""
    part = m.get_body(preferencelist=("plain", "html"))
    if part is not None:
        body = _decode_text_part(part)
        if part.get_content_type() == "text/html":
            body = html_to_text(body)

    attachments = []
    for att in m.iter_attachments():
        if _is_inline_image(att):
            continue
        ctype = att.get_content_type()
        name = att.get_filename() or ("attached-message.eml" if ctype == "message/rfc822" else "unnamed")
        text, note = _attachment_text(ctype, name, att)
        raw = att.get_payload(decode=True) if ctype != "message/rfc822" else None
        if raw is None:
            raw = att.as_bytes()
        attachments.append({"filename": name, "content_type": ctype, "text": text,
                            "read_note": note, "sha256": hashlib.sha256(raw).hexdigest()})

    return {"subject": str(m["Subject"] or "").strip(),
            "sender": str(m["From"] or "").strip(),
            "to": ", ".join(str(m[h]).strip() for h in ("To", "Cc") if m[h]),
            "date": date,
            "sent": sent,
            "message_id": str(m["Message-ID"] or "").strip() or None,
            "body": _nl(body),
            "attachments": attachments}


# ---------------------------------------------------------------- .msg
class _CFB:
    """Minimal read-only OLE2 compound file reader — just enough for .msg."""
    END = 0xFFFFFFFA                      # any id >= this ends a chain

    def __init__(self, data: bytes):
        if data[:8] != CFB_MAGIC:
            raise ValueError("not an OLE compound file")
        self.d = data
        self.ss = 1 << struct.unpack_from("<H", data, 30)[0]
        self.mss = 1 << struct.unpack_from("<H", data, 32)[0]
        n_fat = struct.unpack_from("<I", data, 44)[0]
        dir_start = struct.unpack_from("<I", data, 48)[0]
        self.cutoff = struct.unpack_from("<I", data, 56)[0]
        minifat_start = struct.unpack_from("<I", data, 60)[0]
        difat_start, n_difat = struct.unpack_from("<II", data, 68)
        difat = list(struct.unpack_from("<109I", data, 76))
        per = self.ss // 4
        s = difat_start
        for _ in range(n_difat):
            vals = struct.unpack_from(f"<{per}I", self._sec(s))
            difat += vals[:-1]
            s = vals[-1]
        self.fat = []
        for sid in difat[:n_fat]:
            self.fat += struct.unpack_from(f"<{per}I", self._sec(sid))
        self.minifat = []
        if minifat_start < self.END:
            mf = self._chain(minifat_start)
            self.minifat = list(struct.unpack_from(f"<{len(mf) // 4}I", mf))
        dirdata = self._chain(dir_start)
        self.entries = []
        for i in range(len(dirdata) // 128):
            e = dirdata[i * 128:(i + 1) * 128]
            nlen = struct.unpack_from("<H", e, 64)[0]
            left, right, child = struct.unpack_from("<III", e, 68)
            self.entries.append({
                "name": e[:max(nlen - 2, 0)].decode("utf-16-le", "replace"),
                "type": e[66], "left": left, "right": right, "child": child,
                "start": struct.unpack_from("<I", e, 116)[0],
                "size": struct.unpack_from("<I", e, 120)[0]})
        root = self.entries[0]
        self.ministream = (self._chain(root["start"])[:root["size"]]
                           if root["start"] < self.END else b"")

    def _sec(self, sid):
        o = 512 + sid * self.ss
        return self.d[o:o + self.ss]

    def _chain(self, start):
        out, s, guard = [], start, 0
        while s < self.END and guard <= len(self.fat):
            out.append(self._sec(s))
            s = self.fat[s]
            guard += 1
        return b"".join(out)

    def read(self, e):
        if e["size"] < self.cutoff:
            out, s, guard = [], e["start"], 0
            while s < self.END and guard <= len(self.minifat):
                o = s * self.mss
                out.append(self.ministream[o:o + self.mss])
                s = self.minifat[s]
                guard += 1
            return b"".join(out)[:e["size"]]
        return self._chain(e["start"])[:e["size"]]

    def children(self, idx):
        res, stack, seen = [], [self.entries[idx]["child"]], set()
        while stack:
            i = stack.pop()
            if i >= len(self.entries) or i in seen:
                continue
            seen.add(i)
            res.append(i)
            stack += [self.entries[i]["left"], self.entries[i]["right"]]
        return res


def _msg_props(cfb, idx):
    """Variable-length MAPI properties of one storage: {'0037': 'subject', ...}."""
    props, fixed = {}, b""
    for i in cfb.children(idx):
        e = cfb.entries[i]
        if e["type"] != 2:
            continue
        if e["name"] == "__properties_version1.0":
            fixed = cfb.read(e)
        elif e["name"].startswith("__substg1.0_"):
            tag, raw = e["name"][12:], cfb.read(e)
            if tag.endswith("001F"):
                props[tag[:4]] = raw.decode("utf-16-le", "replace").rstrip("\x00")
            elif tag.endswith("001E"):
                props[tag[:4]] = raw.decode("cp1252", "replace").rstrip("\x00")
            else:
                props[tag[:4]] = raw
    return props, fixed


def _filetime(fixed: bytes, header_len: int, prop_ids):
    """Find a PT_SYSTIME property in the fixed-length property stream."""
    for off in range(header_len, len(fixed) - 15, 16):
        tag = struct.unpack_from("<I", fixed, off)[0]
        if (tag & 0xFFFF) == 0x0040 and (tag >> 16) in prop_ids:
            ft = struct.unpack_from("<Q", fixed, off + 8)[0]
            if ft:
                return datetime(1601, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=ft // 10)
    return None


def read_msg(data: bytes) -> dict:
    cfb = _CFB(data)
    p, fixed = _msg_props(cfb, 0)

    body = p.get("1000") if isinstance(p.get("1000"), str) else ""
    if not body:
        h = p.get("1013")
        if isinstance(h, bytes):
            h = h.decode("utf-8", "replace")
        body = html_to_text(h) if h else ""

    dt = None
    headers = p.get("007D")
    if isinstance(headers, str):
        m = re.search(r"(?im)^Date:\s*(.+)$", headers)
        if m:
            try:
                dt = parsedate_to_datetime(m.group(1).strip())
            except (TypeError, ValueError):
                dt = None
    if dt is None:   # PR_CLIENT_SUBMIT_TIME, then PR_MESSAGE_DELIVERY_TIME
        dt = _filetime(fixed, 32, {0x0039, 0x0E06})
    date, sent = _iso(dt), _sent(dt)

    name = p.get("0C1A", "") if isinstance(p.get("0C1A"), str) else ""
    addr = next((p[k] for k in ("5D01", "0C1F", "0065") if isinstance(p.get(k), str) and "@" in p[k]), "")
    sender = f"{name} <{addr}>" if addr else name

    recips = []
    for i in cfb.children(0):
        e = cfb.entries[i]
        if e["type"] == 1 and e["name"].startswith("__recip_version1.0_"):
            rp, _ = _msg_props(cfb, i)
            name = rp.get("3001") if isinstance(rp.get("3001"), str) else ""
            addr = next((rp[k] for k in ("39FE", "3003") if isinstance(rp.get(k), str) and "@" in rp[k]), "")
            recips.append(f"{name} <{addr}>" if addr else name)
    if not any(recips) and isinstance(p.get("0E04"), str):
        recips = [p["0E04"]]                       # PR_DISPLAY_TO: names only

    attachments = []
    for i in cfb.children(0):
        e = cfb.entries[i]
        if e["type"] != 1 or not e["name"].startswith("__attach_version1.0_"):
            continue
        ap, _ = _msg_props(cfb, i)
        fname = next((ap[k] for k in ("3707", "3704", "3001") if isinstance(ap.get(k), str) and ap[k]), "unnamed")
        ctype = ap.get("370E") if isinstance(ap.get("370E"), str) else ""
        content_id = ap.get("3712") if isinstance(ap.get("3712"), str) else ""
        if content_id and (ctype.startswith("image/") or re.search(r"\.(png|jpe?g|gif)$", fname, re.I)):
            continue      # inline signature image
        raw = ap.get("3701") if isinstance(ap.get("3701"), bytes) else b""
        text, note = _attachment_text(ctype, fname, raw)
        attachments.append({"filename": fname, "content_type": ctype or "application/octet-stream",
                            "text": text, "read_note": note, "sha256": hashlib.sha256(raw).hexdigest()})

    # PR_INTERNET_MESSAGE_ID, else the Message-ID line of the transport headers
    message_id = p.get("1035") if isinstance(p.get("1035"), str) else None
    if not message_id and isinstance(headers, str):
        m = re.search(r"(?im)^Message-ID:\s*(\S+)", headers)
        message_id = m.group(1) if m else None

    subject = p.get("0037", "") if isinstance(p.get("0037"), str) else ""
    return {"subject": subject.strip(), "sender": sender.strip(),
            "to": ", ".join(r for r in recips if r).strip(), "date": date, "sent": sent,
            "message_id": (message_id or "").strip() or None,
            "body": _nl(body), "attachments": attachments}


# ---------------------------------------------------------------- dispatch
def sniff(data: bytes) -> str:
    """'msg' | 'demo' | 'eml' — decided from content, not the file extension."""
    if data[:8] == CFB_MAGIC:
        return "msg"
    head = data[:65536].decode("utf-8", "replace")
    if re.search(r"(?m)^---BODY---\s*$", head):
        return "demo"
    return "eml"
