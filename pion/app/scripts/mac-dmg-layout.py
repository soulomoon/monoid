#!/usr/bin/env python3
"""Generate a deterministic macOS Finder .DS_Store for a drag-to-Applications DMG.

Writes window bounds (`bwsp`), icon view options with a Carbon Alias v2 background image
reference (`icvp`), view-options version (`vSrn`), and exact icon coordinates (`Iloc`) for the
`.app` bundle and `/Applications` symlink — with zero AppleScript or Finder GUI dependency so it
works reliably on headless / locked-screen macOS CI runners.

Usage:
  python3 mac-dmg-layout.py --mount <mount_point> --volname <volume_name> \
    --app <AppName.app> [--bg-rel .background/background.tiff]
"""
from __future__ import annotations
import argparse
import os
import plistlib
import struct
import sys

MAC_EPOCH_OFFSET = 2082844800  # seconds between 1904-01-01 and 1970-01-01


def mac_timestamp(unix_ts: float) -> int:
    val = int(unix_ts) + MAC_EPOCH_OFFSET
    return max(0, min(0xFFFFFFFF, val))


def pad_pascal(text: str, total_len: int) -> bytes:
    raw = text.encode("mac_roman", errors="replace")[: total_len - 1]
    return bytes([len(raw)]) + raw + b"\x00" * (total_len - 1 - len(raw))


def build_carbon_alias_v2(
    volname: str,
    mount_point: str,
    rel_path: str,
    *,
    vol_created: float,
    file_created: float,
    parent_cnid: int,
    file_cnid: int,
) -> bytes:
    """Build a standard HFS+ Carbon Alias v2 record (`alis`) for Finder `backgroundImageAlias`."""
    rel_clean = rel_path.strip("/")
    parts = rel_clean.split("/")
    filename = parts[-1]
    parent_name = parts[-2] if len(parts) >= 2 else volname
    carbon_path = ":".join([volname, *parts])
    mount_clean = mount_point.rstrip("/")

    extras = bytearray()

    def add_tag(tag: int, payload: bytes) -> None:
        extras.extend(struct.pack(">hH", tag, len(payload)))
        extras.extend(payload)
        if len(payload) % 2 == 1:
            extras.append(0)

    add_tag(0, parent_name.encode("mac_roman", errors="replace"))
    add_tag(1, struct.pack(">I", parent_cnid & 0xFFFFFFFF))
    add_tag(2, carbon_path.encode("mac_roman", errors="replace"))
    fname_u16 = filename.encode("utf-16-be")
    add_tag(14, struct.pack(">H", len(fname_u16) // 2) + fname_u16)
    vol_u16 = volname.encode("utf-16-be")
    add_tag(15, struct.pack(">H", len(vol_u16) // 2) + vol_u16)
    posix_path = "/" + rel_clean if mount_clean != "/" else rel_clean
    add_tag(18, posix_path.encode("utf-8"))
    add_tag(19, mount_clean.encode("utf-8"))
    extras.extend(struct.pack(">hH", -1, 0))

    header_len = 150
    total_len = header_len + len(extras)
    header = struct.pack(
        ">IHHH28sI2sHI64sII4s4shhIH10s",
        0,  # app_info
        total_len,
        2,  # alias version 2
        0,  # kind = file
        pad_pascal(volname, 28),
        mac_timestamp(vol_created),
        b"H+",  # HFS+
        5,  # disk_type = ejectable / disk image
        parent_cnid & 0xFFFFFFFF,
        pad_pascal(filename, 64),
        file_cnid & 0xFFFFFFFF,
        mac_timestamp(file_created),
        b"\x00\x00\x00\x00",
        b"\x00\x00\x00\x00",
        -1,  # nlvl_from
        -1,  # nlvl_to
        0x00000D02,  # vol_attrs (ejectable / HFS+)
        0,  # vol_fs_id
        b"\x00" * 10,
    )
    assert len(header) == header_len
    return header + bytes(extras)


def encode_record(filename: str, code: bytes, dtype: bytes, value: bytes) -> bytes:
    assert len(code) == 4 and len(dtype) == 4
    name_u16 = filename.encode("utf-16-be")
    out = bytearray()
    out.extend(struct.pack(">I", len(name_u16) // 2))
    out.extend(name_u16)
    out.extend(code)
    out.extend(dtype)
    if dtype == b"blob":
        out.extend(struct.pack(">I", len(value)))
        out.extend(value)
    elif dtype == b"long":
        assert len(value) == 4
        out.extend(value)
    else:
        raise ValueError(f"unsupported dtype: {dtype!r}")
    return bytes(out)


def build_ds_store(
    app_name: str,
    alias_bytes: bytes | None,
    *,
    window_w: int = 600,
    window_h: int = 380,
    app_pos: tuple[int, int] = (170, 175),
    apps_pos: tuple[int, int] = (430, 175),
    icon_size: float = 128.0,
) -> bytes:
    bwsp = plistlib.dumps(
        {
            "ContainerShowSidebar": False,
            "ShowPathbar": False,
            "ShowSidebar": False,
            "ShowStatusBar": False,
            "ShowTabView": False,
            "ShowToolbar": False,
            "WindowBounds": f"{{{{240, 180}}, {{{window_w}, {window_h}}}}}",
        },
        fmt=plistlib.FMT_BINARY,
    )
    icvp_dict: dict[str, object] = {
        "arrangeBy": "none",
        "backgroundColorRed": 0.9686,
        "backgroundColorGreen": 0.9686,
        "backgroundColorBlue": 0.9765,
        "backgroundType": 2 if alias_bytes else 1,
        "gridOffsetX": 0.0,
        "gridOffsetY": 0.0,
        "gridSpacing": 100.0,
        "iconSize": float(icon_size),
        "labelOnBottom": True,
        "showIconPreview": True,
        "showItemInfo": False,
        "textSize": 13.0,
        "viewOptionsVersion": 1,
    }
    if alias_bytes:
        icvp_dict["backgroundImageAlias"] = alias_bytes
    icvp = plistlib.dumps(icvp_dict, fmt=plistlib.FMT_BINARY)

    def iloc(pos: tuple[int, int]) -> bytes:
        return struct.pack(">IIII", pos[0], pos[1], 0xFFFFFFFF, 0xFFFF0000)

    entries = [
        (".", b"bwsp", b"blob", bwsp),
        (".", b"icvp", b"blob", icvp),
        (".", b"vSrn", b"long", struct.pack(">I", 1)),
        (app_name, b"Iloc", b"blob", iloc(app_pos)),
        ("Applications", b"Iloc", b"blob", iloc(apps_pos)),
    ]
    # Finder B-tree ordering: case-insensitive filename, then 4-byte code.
    entries.sort(key=lambda e: (e[0].lower(), e[1]))

    leaf = bytearray()
    leaf.extend(struct.pack(">II", 0, len(entries)))  # P=0 (leaf), count
    for fn, code, dtype, val in entries:
        leaf.extend(encode_record(fn, code, dtype, val))
    if len(leaf) > 0x1000:
        raise ValueError(f"DS_Store leaf exceeds 4096 bytes ({len(leaf)})")

    # Buddy allocator layout (offsets relative to byte 4 of file):
    #   0x0000..0x0020 (2^5):  header
    #   0x0020..0x0040 (2^5):  block 1 = DSDB superblock
    #   0x1000..0x2000 (2^12): block 2 = B-tree leaf node
    #   0x2000..0x2800 (2^11): block 0 = allocator root block
    # Total allocator space = 0x4000 bytes (+ 4-byte file header = 16388 bytes).
    dsdb = struct.pack(">IIIII", 2, 0, len(entries), 1, 0x1000)

    root = bytearray()
    root.extend(struct.pack(">II", 3, 0))  # 3 blocks
    offsets = [0x2000 | 11, 0x0020 | 5, 0x1000 | 12] + [0] * (256 - 3)
    for off in offsets:
        root.extend(struct.pack(">I", off))
    # TOC: 1 directory entry ("DSDB" -> block 1)
    root.extend(struct.pack(">I", 1))
    root.append(4)
    root.extend(b"DSDB")
    root.extend(struct.pack(">I", 1))
    # Free lists for 32 buckets (2^0 .. 2^31)
    free_buckets: dict[int, list[int]] = {
        6: [0x0040],
        7: [0x0080],
        8: [0x0100],
        9: [0x0200],
        10: [0x0400],
        11: [0x0800, 0x2800],
        12: [0x3000],
    }
    for exp in range(14, 31):
        free_buckets[exp] = [1 << exp]
    for exp in range(32):
        addrs = free_buckets.get(exp, [])
        root.extend(struct.pack(">I", len(addrs)))
        for addr in addrs:
            root.extend(struct.pack(">I", addr))
    assert len(root) <= 0x0800

    buf = bytearray(4 + 0x4000)
    buf[0:4] = b"\x00\x00\x00\x01"
    buf[4:36] = struct.pack(">4sIII16s", b"Bud1", 0x2000, 0x0800, 0x2000, b"\x00" * 16)
    buf[4 + 0x0020 : 4 + 0x0020 + len(dsdb)] = dsdb
    buf[4 + 0x1000 : 4 + 0x1000 + len(leaf)] = leaf
    buf[4 + 0x2000 : 4 + 0x2000 + len(root)] = root
    return bytes(buf)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mount", required=True)
    ap.add_argument("--volname", required=True)
    ap.add_argument("--app", required=True)
    ap.add_argument("--bg-rel", default=".background/background.tiff")
    args = ap.parse_args()

    mount = os.path.abspath(args.mount)
    bg_path = os.path.join(mount, args.bg_rel.lstrip("/"))
    alias_bytes = None
    if os.path.isfile(bg_path):
        st_vol = os.stat(mount)
        st_parent = os.stat(os.path.dirname(bg_path))
        st_file = os.stat(bg_path)
        vol_birth = getattr(st_vol, "st_birthtime", st_vol.st_mtime)
        file_birth = getattr(st_file, "st_birthtime", st_file.st_mtime)
        alias_bytes = build_carbon_alias_v2(
            args.volname,
            mount,
            args.bg_rel,
            vol_created=vol_birth,
            file_created=file_birth,
            parent_cnid=st_parent.st_ino,
            file_cnid=st_file.st_ino,
        )

    ds_data = build_ds_store(args.app, alias_bytes)
    out_path = os.path.join(mount, ".DS_Store")
    with open(out_path, "wb") as f:
        f.write(ds_data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
