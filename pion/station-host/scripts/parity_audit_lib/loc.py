"""`--loc`: the one count of lines of the Node and Pion stations, so no two counts of them disagree again.

What is counted is fixed: files git tracks at HEAD's index (`git ls-files`), `.pion` and `.ts` alone, every physical
line (a last line with no newline counts). Three groups, never mixed:

- `node_only`: `station/src` (the Node station; `pion/station` is not Node's, though Node runs it as its reader).
- `shared`: `pion/station`, the reader/builder packages both stations run (Node through `stillfail-pion`, the Pion
  station linked in): never counted as the Pion station's own.
- `pion_only`: `pion/station-main` and `pion/station-host`.

Each splits prod from test: a test is a `*_test.pion`, a `*.test.ts`, or a file under a directory named `test`,
`tests`, `e2e`, `integration` or `side`. `station/test` and `station/side` are the Node station's tests. A prod file
over 800 lines is listed (the station's rule of 600-800 lines a file at most)."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Any

LOC_EXTS = (".pion", ".ts")
BIG_FILE_LINES = 800
GROUPS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("node_only", ("station/src/", "station/test/", "station/side/")),
    ("shared", ("pion/station/",)),
    ("pion_only", ("pion/station-main/", "pion/station-host/")),
)
_TEST_DIRS = frozenset({"test", "tests", "e2e", "integration", "side"})


def is_test_file(path: str) -> bool:
    name = path.rsplit("/", 1)[-1]
    if name.endswith("_test.pion") or name.endswith(".test.ts"):
        return True
    return any(part in _TEST_DIRS for part in path.split("/")[:-1])


def group_of(path: str) -> str | None:
    for g, prefixes in GROUPS:
        if any(path.startswith(p) for p in prefixes):
            return g
    return None


def tracked_files(repo: Path) -> list[str]:
    clean_env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")}
    out = subprocess.run(["git", "-C", str(repo), "ls-files", "-z", "--", *[p for _, ps in GROUPS for p in ps]],
                         capture_output=True, check=True, env=clean_env).stdout
    return sorted(p for p in out.decode("utf-8", "surrogateescape").split("\0") if p.endswith(LOC_EXTS))


def count_lines(data: bytes) -> int:
    if not data:
        return 0
    return data.count(b"\n") + (0 if data.endswith(b"\n") else 1)


def loc_report(repo: Path, files: list[str] | None = None) -> dict[str, Any]:
    paths = tracked_files(repo) if files is None else sorted(files)
    groups: dict[str, dict[str, Any]] = {}
    for g, prefixes in GROUPS:
        groups[g] = {"roots": list(prefixes), "prod": {"files": 0, "lines": 0}, "test": {"files": 0, "lines": 0},
                     "by_ext": {}, "big_prod_files": []}
    for p in paths:
        g = group_of(p)
        fp = repo / p
        if g is None or not fp.is_file() or fp.is_symlink():
            continue
        n = count_lines(fp.read_bytes())
        kind = "test" if is_test_file(p) else "prod"
        st = groups[g]
        st[kind]["files"] += 1
        st[kind]["lines"] += n
        ext = st["by_ext"].setdefault(p.rsplit(".", 1)[-1], {"prod": 0, "test": 0})
        ext[kind] += n
        if kind == "prod" and n > BIG_FILE_LINES:
            st["big_prod_files"].append({"file": p, "lines": n})
    for st in groups.values():
        big = st["big_prod_files"]
        big.sort(key=lambda x: (-x["lines"], x["file"]))
        pf = st["prod"]["files"]
        st["big_prod"] = {"files": len(big), "pct_of_prod_files": round(100.0 * len(big) / pf, 2) if pf else 0.0,
                          "lines": sum(x["lines"] for x in big),
                          "pct_of_prod_lines": round(100.0 * sum(x["lines"] for x in big) / st["prod"]["lines"], 2) if st["prod"]["lines"] else 0.0}
        st["total_lines"] = st["prod"]["lines"] + st["test"]["lines"]
    return {"rule": f"git ls-files, {'/'.join(LOC_EXTS)}, physical lines; prod vs test as loc.py says; big = prod > {BIG_FILE_LINES} lines",
            "groups": groups}


def format_loc(rep: dict[str, Any]) -> str:
    out = ["# Station lines of code (parity_audit.py --loc)", "", f"- Rule: {rep['rule']}", "",
           "| group | roots | prod files | prod lines | test files | test lines | prod > 800 lines (files, % of prod files, lines) |",
           "|---|---|---:|---:|---:|---:|---|"]
    for g, st in rep["groups"].items():
        b = st["big_prod"]
        out.append(f"| `{g}` | {', '.join('`' + r + '`' for r in st['roots'])} | {st['prod']['files']} | {st['prod']['lines']} | "
                   f"{st['test']['files']} | {st['test']['lines']} | {b['files']}, {b['pct_of_prod_files']:.2f}%, {b['lines']} |")
    for g, st in rep["groups"].items():
        if st["big_prod_files"]:
            out += ["", f"## `{g}` prod files over 800 lines ({len(st['big_prod_files'])})"]
            out += [f"- `{x['file']}`: {x['lines']}" for x in st["big_prod_files"]]
    return "\n".join(out) + "\n"
