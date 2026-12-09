#!/usr/bin/env python3
"""Holds the app's copy of `view_counter_demo` (pion/app/packages/sfplugin_fixture) to the example: its manifest to the
committed `manifest.json` and its module to the one just built (`scripts/examples.sh`'s `<out-dir>`), byte for byte.

usage: check-app-fixture.py <out-dir> [--write]   (--write: the copy written again, after the example is stamped)
"""
import base64
import pathlib
import re
import sys

root = pathlib.Path(__file__).resolve().parents[3]
copy = root / "pion/app/packages/sfplugin_fixture/src/view_counter.pion"
example = root / "pion/plugin_sdk/examples/view_counter_demo/manifest.json"


def lines(name: str, text: str) -> "re.Match[str]":
    m = re.search(r"pub let " + name + r" : String =\n((?:#\|[^\n]*\n)+)", text)
    if m is None:
        sys.exit(f"{copy}: no {name}")
    return m


def said(block: str) -> str:
    return "\n".join(line[2:] for line in block.splitlines())


def main() -> None:
    args = [a for a in sys.argv[1:] if a != "--write"]
    if len(args) != 1:
        sys.exit(__doc__)
    manifest = example.read_text(encoding="utf-8").rstrip("\n")
    wasm = (pathlib.Path(args[0]) / "view_counter_demo.wasm").read_bytes()
    text = copy.read_text(encoding="utf-8")
    if "--write" in sys.argv:
        b64 = base64.b64encode(wasm).decode()
        for name, body in (
            ("view_counter_manifest", manifest.splitlines()),
            ("view_counter_wasm_b64", [b64[i : i + 116] for i in range(0, len(b64), 116)]),
        ):
            at = lines(name, text)
            text = text[: at.start(1)] + "".join(f"#|{line}\n" for line in body) + text[at.end(1) :]
        copy.write_text(text, encoding="utf-8")
    ok = said(lines("view_counter_manifest", text).group(1)).rstrip("\n") == manifest
    ok = ok and base64.b64decode("".join(said(lines("view_counter_wasm_b64", text).group(1)).split())) == wasm
    if not ok:
        sys.exit(f"{copy.relative_to(root)} is not the example as built: run {sys.argv[0]} <out-dir> --write")
    print("the app's copy of view_counter_demo is the example's")


main()
