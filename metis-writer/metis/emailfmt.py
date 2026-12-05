"""Tiny offline email loader for the demo.

A sample file looks like:

    Subject: ...
    From: ...
    ---BODY---
    ...free text...
    ---ATTACHMENT: filename.txt---
    ...attachment text...

Mail files: parse_file() now also reads standard RFC 822 .eml and Outlook .msg
files (see mailreader.py), sniffed by content. The rest of the pipeline is
unchanged — it only needs {subject, sender, body, attachments:[{filename,text}]}
(a mail file also carries an ISO `date`).
"""
import re
import struct

from . import mailreader


def parse_text(raw: str) -> dict:
    subject, sender, to, message_id = "", "", "", None
    attachments = []
    body_lines = []
    cur = None            # None=headers, 'body', or attachment index
    att_name = None
    for line in raw.splitlines():
        if cur is None and line.lower().startswith("subject:"):
            subject = line.split(":", 1)[1].strip(); continue
        if cur is None and line.lower().startswith("from:"):
            sender = line.split(":", 1)[1].strip(); continue
        if cur is None and line.lower().startswith("to:"):
            to = line.split(":", 1)[1].strip(); continue
        if cur is None and line.lower().startswith("message-id:"):
            message_id = line.split(":", 1)[1].strip() or None; continue
        if line.strip() == "---BODY---":
            cur = "body"; continue
        m = re.match(r"---ATTACHMENT:\s*(.*?)\s*---$", line.strip())
        if m:
            att_name = m.group(1)
            attachments.append({"filename": att_name, "text": ""})
            cur = "att"; continue
        if cur == "body":
            body_lines.append(line)
        elif cur == "att":
            attachments[-1]["text"] += line + "\n"
    return {
        "subject": subject,
        "sender": sender,
        "to": to,
        "message_id": message_id,
        "body": "\n".join(body_lines).strip(),
        "attachments": attachments,
    }


def parse_bytes(data: bytes) -> dict:
    """Any supported mail, sniffed by content: Outlook .msg, real RFC 822
    .eml, or the demo `---BODY---` format. Same dict contract for all three."""
    kind = mailreader.sniff(data)
    if kind == "msg":
        try:
            return mailreader.read_msg(data)
        except (ValueError, struct.error, IndexError, KeyError) as e:
            # a damaged export must be REFUSED loudly, never half-read
            raise ValueError(f"unreadable Outlook .msg ({type(e).__name__}) — needs a human") from e
    if kind == "eml":
        return mailreader.read_eml(data)
    # errors='replace' so a latin-1/windows-1252 demo file routes to a human,
    # never a hard crash mid-run.
    return parse_text(data.decode("utf-8", errors="replace"))


def parse_file(path: str) -> dict:
    with open(path, "rb") as f:
        return parse_bytes(f.read())
