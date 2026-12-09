#!/usr/bin/env python3
"""Unit tests for mac-dmg-layout.py (.DS_Store Buddy allocator, B-tree, plists, Carbon Alias v2)."""
from __future__ import annotations
import importlib.util
import os
import plistlib
import struct
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("mac_dmg_layout", os.path.join(HERE, "mac-dmg-layout.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def parse_ds_store(data: bytes) -> dict[tuple[str, bytes], tuple[bytes, bytes]]:
    assert data[0:4] == b"\x00\x00\x00\x01"
    magic, root_off, root_size, root_off2 = struct.unpack(">4sIII", data[4:20])
    assert magic == b"Bud1"
    assert root_off == root_off2
    root = data[4 + root_off : 4 + root_off + root_size]
    num_blocks, _ = struct.unpack(">II", root[0:8])
    assert num_blocks == 3
    offsets = struct.unpack(f">{num_blocks}I", root[8 : 8 + num_blocks * 4])

    def read_block(idx: int) -> bytes:
        addr = offsets[idx]
        off = addr & ~0x1F
        size = 1 << (addr & 0x1F)
        return data[4 + off : 4 + off + size]

    # TOC starts right after 256 offset slots (8 + 1024 = 1032)
    toc_count = struct.unpack(">I", root[1032:1036])[0]
    assert toc_count == 1
    name_len = root[1036]
    name = root[1037 : 1037 + name_len]
    dsdb_blk = struct.unpack(">I", root[1037 + name_len : 1041 + name_len])[0]
    assert name == b"DSDB"

    dsdb = read_block(dsdb_blk)
    leaf_blk, levels, n_records, n_nodes, page_size = struct.unpack(">IIIII", dsdb[0:20])
    assert levels == 0 and n_nodes == 1 and page_size == 0x1000

    leaf = read_block(leaf_blk)
    p, count = struct.unpack(">II", leaf[0:8])
    assert p == 0 and count == n_records
    pos = 8
    records: dict[tuple[str, bytes], tuple[bytes, bytes]] = {}
    prev_key = None
    for _ in range(count):
        n_chars = struct.unpack(">I", leaf[pos : pos + 4])[0]
        pos += 4
        fn = leaf[pos : pos + n_chars * 2].decode("utf-16-be")
        pos += n_chars * 2
        code = leaf[pos : pos + 4]
        dtype = leaf[pos + 4 : pos + 8]
        pos += 8
        if dtype == b"blob":
            blen = struct.unpack(">I", leaf[pos : pos + 4])[0]
            pos += 4
            val = leaf[pos : pos + blen]
            pos += blen
        elif dtype == b"long":
            val = leaf[pos : pos + 4]
            pos += 4
        else:
            raise AssertionError(f"unexpected dtype {dtype!r}")
        key = (fn.lower(), code)
        if prev_key is not None:
            assert prev_key < key, f"B-tree out of order: {prev_key} >= {key}"
        prev_key = key
        records[(fn, code)] = (dtype, val)
    return records


def test_alias_and_ds_store() -> None:
    alias = mod.build_carbon_alias_v2(
        "monoid",
        "/Volumes/monoid",
        ".background/background.tiff",
        vol_created=1700000000.0,
        file_created=1700000005.0,
        parent_cnid=42,
        file_cnid=99,
    )
    app_info, rec_size, ver, kind = struct.unpack(">IHHH", alias[:10])
    assert app_info == 0 and rec_size == len(alias) and ver == 2 and kind == 0
    assert b".background/background.tiff" in alias
    assert b"/Volumes/monoid" in alias

    ds = mod.build_ds_store("monoid.app", alias)
    recs = parse_ds_store(ds)
    assert (".", b"bwsp") in recs
    assert (".", b"icvp") in recs
    assert (".", b"vSrn") in recs
    assert ("monoid.app", b"Iloc") in recs
    assert ("Applications", b"Iloc") in recs

    bwsp = plistlib.loads(recs[(".", b"bwsp")][1])
    assert bwsp["ShowToolbar"] is False and bwsp["ShowSidebar"] is False
    assert "{600, 380}" in bwsp["WindowBounds"]

    icvp = plistlib.loads(recs[(".", b"icvp")][1])
    assert icvp["backgroundType"] == 2
    assert b"/.background/background.tiff" in icvp["backgroundImageAlias"]
    assert icvp["iconSize"] == 128.0
    assert icvp["backgroundImageAlias"] == alias

    x_app, y_app = struct.unpack(">II", recs[("monoid.app", b"Iloc")][1][:8])
    x_apps, y_apps = struct.unpack(">II", recs[("Applications", b"Iloc")][1][:8])
    assert (x_app, y_app) == (170, 175)
    assert (x_apps, y_apps) == (430, 175)


def test_cli_end_to_end() -> None:
    with tempfile.TemporaryDirectory() as td:
        bg_dir = os.path.join(td, ".background")
        os.makedirs(bg_dir)
        with open(os.path.join(bg_dir, "background.tiff"), "wb") as f:
            f.write(b"II*\x00fake-tiff")
        old_argv = os.sys.argv
        try:
            os.sys.argv = [
                "mac-dmg-layout.py",
                "--mount", td,
                "--volname", "still.fail",
                "--app", "still.fail.app",
            ]
            assert mod.main() == 0
        finally:
            os.sys.argv = old_argv
        ds_path = os.path.join(td, ".DS_Store")
        assert os.path.isfile(ds_path)
        recs = parse_ds_store(open(ds_path, "rb").read())
        assert ("still.fail.app", b"Iloc") in recs
        icvp = plistlib.loads(recs[(".", b"icvp")][1])
        assert icvp["backgroundType"] == 2 and len(icvp["backgroundImageAlias"]) > 150


if __name__ == "__main__":
    test_alias_and_ds_store()
    test_cli_end_to_end()
    print("mac_dmg_layout_test: ok")
