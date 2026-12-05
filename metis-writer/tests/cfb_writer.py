"""Test-only: write a minimal Outlook .msg (OLE2 compound file, v3, 512-byte
sectors) so the .msg reader can be tested against a committed, codename-only
fixture instead of a real mailbox export. Standard library only.

Scope: exactly what a .msg needs — a root storage holding streams, plus
attachment sub-storages holding streams. Streams < 4096 bytes go in the mini
stream (as the spec requires); larger ones in regular sectors. Siblings are
chained through the right-pointer, which every reader accepts.
"""
import struct

SS, MSS, CUTOFF = 512, 64, 4096
FREE, END, FATSECT, NOSTREAM = 0xFFFFFFFF, 0xFFFFFFFE, 0xFFFFFFFD, 0xFFFFFFFF
MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"


def _pad(b, n):
    return b + b"\x00" * ((-len(b)) % n)


def _nsec(nbytes, size):
    return (nbytes + size - 1) // size


def write_cfb(tree):
    """tree = {"stream name": bytes, "storage name": {...}, ...} -> file bytes."""
    entries = [{"name": "Root Entry", "type": 5, "data": None, "kids": []}]

    def add(node, parent_idx):
        for name, val in node.items():
            idx = len(entries)
            if isinstance(val, dict):
                entries.append({"name": name, "type": 1, "data": None, "kids": []})
                entries[parent_idx]["kids"].append(idx)
                add(val, idx)
            else:
                entries.append({"name": name, "type": 2, "data": bytes(val), "kids": []})
                entries[parent_idx]["kids"].append(idx)
    add(tree, 0)

    # mini stream (small streams) and big streams
    mini, minifat = b"", []
    for e in entries:
        d = e["data"]
        if d is not None and len(d) < CUTOFF:
            n = max(_nsec(len(d), MSS), 1) if d else 0
            e["start"] = len(minifat) if d else END
            for k in range(n):
                minifat.append(len(minifat) + 1 if k < n - 1 else END)
            mini += _pad(d, MSS)
    big = [e for e in entries if e["data"] is not None and len(e["data"]) >= CUTOFF]

    n_dir = _nsec(len(entries) * 128, SS)
    n_minifat = _nsec(len(minifat) * 4, SS) if minifat else 0
    n_ministream = _nsec(len(mini), SS)
    n_big = [_nsec(len(e["data"]), SS) for e in big]
    rest = n_dir + n_minifat + n_ministream + sum(n_big)
    n_fat = 1
    while n_fat * (SS // 4) < n_fat + rest:
        n_fat += 1
    assert n_fat <= 109, "fixture too large for header-only DIFAT"

    fat, sectors = [], []

    def alloc(n, data):
        start = len(fat)
        for k in range(n):
            fat.append(start + k + 1 if k < n - 1 else END)
        sectors.append(_pad(data, SS) if n else b"")
        return start if n else END

    fat += [FATSECT] * n_fat                          # FAT sectors first
    sectors.append(b"")                               # placeholder, filled at the end
    dir_start_placeholder = len(fat)
    fat += [0] * n_dir                                # reserve, chained below
    for k in range(n_dir):
        fat[dir_start_placeholder + k] = dir_start_placeholder + k + 1 if k < n_dir - 1 else END
    minifat_start = alloc(n_minifat, b"".join(struct.pack("<I", x) for x in minifat))
    entries[0]["start"] = alloc(n_ministream, mini) if n_ministream else END
    entries[0]["size"] = len(mini)
    for e, n in zip(big, n_big):
        e["start"] = alloc(n, e["data"])

    # directory: kids chained via right sibling
    for e in entries:
        e.setdefault("left", NOSTREAM)
        e.setdefault("right", NOSTREAM)
        e["child"] = e["kids"][0] if e["kids"] else NOSTREAM
        for a, b in zip(e["kids"], e["kids"][1:]):
            entries[a]["right"] = b
    dirbytes = b""
    for e in entries:
        name = e["name"].encode("utf-16-le")
        rec = _pad(name, 64)[:64] + struct.pack("<HBB", len(name) + 2, e["type"], 1)
        rec += struct.pack("<III", e["left"], e["right"], e["child"])
        rec += b"\x00" * 16 + struct.pack("<I", 0) + b"\x00" * 16
        size = len(e["data"]) if e["data"] is not None else e.get("size", 0)
        start = e.get("start", END) if (e["data"] or e["type"] == 5) else END
        rec += struct.pack("<II", start if start is not None else END, size) + b"\x00" * 4
        dirbytes += rec
    empty = (b"\x00" * 64 + struct.pack("<HBB", 0, 0, 0) + struct.pack("<III", NOSTREAM, NOSTREAM, NOSTREAM)
             + b"\x00" * 36 + struct.pack("<II", 0, 0) + b"\x00" * 4)
    while len(dirbytes) < n_dir * SS:
        dirbytes += empty

    fat += [FREE] * ((-len(fat)) % (SS // 4))
    fatbytes = b"".join(struct.pack("<I", x) for x in fat)
    assert len(fatbytes) == n_fat * SS

    hdr = MAGIC + b"\x00" * 16 + struct.pack("<HHHHH", 0x3E, 3, 0xFFFE, 9, 6) + b"\x00" * 6
    hdr += struct.pack("<II", 0, n_fat) + struct.pack("<I", dir_start_placeholder)
    hdr += struct.pack("<II", 0, CUTOFF)
    hdr += struct.pack("<II", minifat_start if n_minifat else END, n_minifat)
    hdr += struct.pack("<II", END, 0)
    hdr += b"".join(struct.pack("<I", i if i < n_fat else FREE) for i in range(109))
    assert len(hdr) == 512

    body = fatbytes + _pad(dirbytes, SS) + b"".join(sectors[1:])
    return hdr + body


def msg_tree(subject, sender_name, sender_email, body, submit_filetime, attachments, recipients=(),
             message_id=None):
    """Build the stream tree of a simple .msg. attachments: (filename, mime, data, content_id|None);
    recipients: (display name, smtp address)."""
    u = lambda s: s.encode("utf-16-le")  # noqa: E731
    props = b"\x00" * 32 + struct.pack("<IIQ", (0x0039 << 16) | 0x0040, 6, submit_filetime)
    tree = {
        "__substg1.0_0037001F": u(subject),
        "__substg1.0_0C1A001F": u(sender_name),
        "__substg1.0_0C1F001F": u(sender_email),
        "__substg1.0_1000001F": u(body),
        "__properties_version1.0": props,
    }
    if message_id:                                   # PR_INTERNET_MESSAGE_ID
        tree["__substg1.0_1035001F"] = u(message_id)
    for i, (fname, mime, data, cid) in enumerate(attachments):
        st = {"__substg1.0_3707001F": u(fname), "__substg1.0_370E001F": u(mime),
              "__substg1.0_37010102": data, "__properties_version1.0": b"\x00" * 8}
        if cid:
            st["__substg1.0_3712001F"] = u(cid)
        tree[f"__attach_version1.0_#{i:08X}"] = st
    for i, (name, addr) in enumerate(recipients):
        tree[f"__recip_version1.0_#{i:08X}"] = {
            "__substg1.0_3001001F": u(name), "__substg1.0_39FE001F": u(addr),
            "__properties_version1.0": b"\x00" * 8}
    return tree
