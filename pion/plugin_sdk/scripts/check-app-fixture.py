#!/usr/bin/env python3
"""Holds the app's copies of `view_counter_demo`, `provider_stt_stream_demo` and `provider_stt_batch_demo`
(pion/app/packages/sfplugin_fixture) to the examples: each manifest to the committed `manifest.json` and each module to
the one just built (`scripts/examples.sh`'s `<out-dir>`), byte for byte.

usage: check-app-fixture.py <out-dir> [--write]   (--write: the copies written again, after the examples are stamped)
"""
import base64
import pathlib
import re
import sys

root = pathlib.Path(__file__).resolve().parents[3]
FIXTURES = [
    ("view_counter", "view_counter_demo"),
    ("stt_stream", "provider_stt_stream_demo"),
    ("stt_batch", "provider_stt_batch_demo"),
]
copy = root / "pion/app/packages/sfplugin_fixture/src/view_counter.pion"


def lines(name: str, text: str) -> "re.Match[str]":
    m = re.search(r"pub let " + name + r" : String =\n((?:#\|[^\n]*\n)+)", text)
    if m is None:
        sys.exit(f"{copy}: no {name}")
    return m


def said(block: str) -> str:
    return "\n".join(line[2:] for line in block.splitlines())


def check(prefix: str, ex: str, out: pathlib.Path, write: bool) -> bool:
    global copy
    copy = root / f"pion/app/packages/sfplugin_fixture/src/{prefix}.pion"
    manifest = (root / f"pion/plugin_sdk/examples/{ex}/manifest.json").read_text(encoding="utf-8").rstrip("\n")
    wasm = (out / f"{ex}.wasm").read_bytes()
    text = copy.read_text(encoding="utf-8")
    if write:
        b64 = base64.b64encode(wasm).decode()
        for name, body in (
            (f"{prefix}_manifest", manifest.splitlines()),
            (f"{prefix}_wasm_b64", [b64[i : i + 116] for i in range(0, len(b64), 116)]),
        ):
            at = lines(name, text)
            text = text[: at.start(1)] + "".join(f"#|{line}\n" for line in body) + text[at.end(1) :]
        copy.write_text(text, encoding="utf-8")
    ok = said(lines(f"{prefix}_manifest", text).group(1)).rstrip("\n") == manifest
    return ok and base64.b64decode("".join(said(lines(f"{prefix}_wasm_b64", text).group(1)).split())) == wasm


def main() -> None:
    args = [a for a in sys.argv[1:] if a != "--write"]
    if len(args) != 1:
        sys.exit(__doc__)
    for prefix, ex in FIXTURES:
        if not check(prefix, ex, pathlib.Path(args[0]), "--write" in sys.argv):
            sys.exit(f"{copy.relative_to(root)} is not the example as built: run {sys.argv[0]} <out-dir> --write")
        print(f"the app's copy of {ex} is the example's")


main()
