"""Which message is this? — the key that makes intake idempotent.

A mail file can be renamed, moved, exported twice or read again after a
restart; none of that makes it a new message. The key never looks at the file
name or path.

Strategy, in order:

1. **Message-ID** (RFC 5322 header in .eml; PR_INTERNET_MESSAGE_ID or the
   transport headers in Outlook .msg) when it looks like a real one
   (``local@domain``, no spaces). Key = ``mid:<id>``. The same mail saved as
   .eml and as .msg shares it, so the two exports deduplicate against each
   other. The domain part is compared case-insensitively (DNS names are);
   the local part is kept exactly as written.

2. **No reliable Message-ID** (drafts, some exports, the demo text format):
   a content digest. Key = ``sha:<sha256>`` over sender address, the sending
   moment (UTC, to the second — two mails a minute apart are two mails), subject,
   body (whitespace-normalised) and every attachment's name + byte digest.
   Consequences, stated plainly:
     - a byte-identical resend with no Message-ID and no date is treated as the
       same message (nothing distinguishes it); the first result is returned
       and nothing is written twice;
     - the same mail exported as .eml AND .msg without a Message-ID may not
       match, because the two exporters render the body differently. intake
       then sees a mail with the same sender, subject and sending minute as
       one already read, and holds it for a human instead of drafting again
       ("near duplicate"); the hold stays until a person releases it.

A Message-ID that comes back with DIFFERENT business content (the facts the
extractor read: type, refs, dates, batches, quantity, line, document item
rows) is a conflict, not a duplicate:
it is recorded for a human and nothing is written. The same facts in a
different rendering (.eml vs .msg) are the same message.

Alongside the key we keep a ``content`` digest. If a Message-ID comes back
with a different sender or subject, the ID was reused (it happens with some
gateways): that is refused as a conflict for a human, never silently treated
as the old message or as a new one.
"""
import hashlib
import re

_MID = re.compile(r"^[^\s<>@]+@[^\s<>@]+$")
_ADDR = re.compile(r"[\w.+'-]+@[\w-]+(?:\.[\w-]+)+")


def normalise_message_id(raw):
    if not raw:
        return None
    mid = str(raw).strip().strip("<>").strip()
    if not _MID.match(mid):
        return None
    local, domain = mid.rsplit("@", 1)
    return local + "@" + domain.lower()


def sender_address(sender):
    m = _ADDR.search(sender or "")
    return m.group(0).lower() if m else (sender or "").strip().lower()


def _ws(s):
    return re.sub(r"\s+", " ", s or "").strip()


def content_digest(email, moment=None):
    h = hashlib.sha256()
    moment = (email.get("sent") or email.get("date") or "") if moment is None else moment
    for part in (sender_address(email.get("sender")), moment,
                 _ws(email.get("subject")), _ws(email.get("body"))):
        h.update(part.encode("utf-8", "replace") + b"\x00")
    atts = sorted((a.get("filename") or "").lower() + ":" +
                  (a.get("sha256") or hashlib.sha256((a.get("text") or "").encode("utf-8", "replace")).hexdigest())
                  for a in email.get("attachments") or [])
    for a in atts:
        h.update(a.encode("utf-8") + b"\x00")
    return h.hexdigest()


def key_for(email):
    """(key, kind, content_digest). kind is 'message-id' or 'content'."""
    digest = content_digest(email)
    mid = normalise_message_id(email.get("message_id"))
    if mid:
        return "mid:" + mid, "message-id", digest
    return "sha:" + digest, "content", digest


def digest_forms(email):
    """This mail's content digest as every version so far computed it: today's
    (sending second), round 2's (sending minute), and the first ledger's (date).
    A stored digest in this set means the same bytes."""
    sent, date = email.get("sent") or "", email.get("date") or ""
    out = {content_digest(email), content_digest(email, sent[:16] + ("Z" if len(sent) > 16 else "")),
           content_digest(email, date)}
    return out


def legacy_keys(email):
    """Keys an earlier version gave this mail: Message-ID with the domain as
    written (before domains were case-folded), and the content digests above."""
    out = []
    raw = str(email.get("message_id") or "").strip().strip("<>").strip()
    if raw and _MID.match(raw):
        out.append("mid:" + raw)
    elif not normalise_message_id(email.get("message_id")):
        out += ["sha:" + d for d in sorted(digest_forms(email))]
    return out


def identity(email):
    """What must agree for two mails sharing a Message-ID to be the same one."""
    return sender_address(email.get("sender")), _ws(email.get("subject")).lower()
