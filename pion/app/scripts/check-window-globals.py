#!/usr/bin/env python3
"""Static multi-window global state ratchet gate for Monoid UI packages.

Scans:
  - pion/ui/packages/sf/src/*.pion
  - pion/app/packages/{sfbase,sfpages,sfdesk,sfapp}/src/*.pion
(skipping *_test.pion).

Every top-level mutable global in those directories must be one of:
  1. Typed as `ui::WindowSlot[...]` / `WindowSlot[...]` or `HostSaid[...]`;
  2. Registered via `ui::window_kept*`, `sfbase::shell_kept*` / `shell_kept*`,
     or `preview_kept*` (or `window_kept` / `shell_kept` / `preview_kept`
     closure referencing the global);
  3. Annotated with `// monoid-process-global: <reason>` on the same line or
     immediately preceding comment block (only for genuine process-wide state
     or immutable lookup tables);
  4. Listed in the ratchet baseline `pion/app/scripts/window-globals-baseline.json`
     (legacy entries only; strictly no new entries, and stale entries removed
     from code must also be pruned from the baseline so the ratchet only tightens).
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
from dataclasses import dataclass
from typing import Iterable


TARGET_REL_DIRS = [
    os.path.join("pion", "ui", "packages", "sf", "src"),
    os.path.join("pion", "app", "packages", "sfbase", "src"),
    os.path.join("pion", "app", "packages", "sfpages", "src"),
    os.path.join("pion", "app", "packages", "sfdesk", "src"),
    os.path.join("pion", "app", "packages", "sfapp", "src"),
]

DEFAULT_BASELINE_REL = os.path.join("pion", "app", "scripts", "window-globals-baseline.json")

MUTABLE_TYPE_RE = re.compile(
    r"(?:\b(?:signals::)?(?:Ref|Signal|Computed|Keyed)\s*\["
    r"|\b(?:collections::)?(?:OrderedMap|OrderedSet)\s*\["
    r"|\b(?:sf::)?LiveMap\s*\["
    r"|\b(?:sfbase::)?ShellSignal\s*\["
    r"|\b(?:Map|Array|FixedArray|ByNode)\s*\[)"
)

ALLOWED_TYPE_RE = re.compile(r"\b(?:ui::)?(?:WindowSlot|HostSaid)\s*\[")

MUTABLE_INIT_RE = re.compile(
    r"\b(?:signals::ref_new|signals::signal|signals::signal_by|signals::signal_ref"
    r"|signals::computed|signals::keyed|collections::ordered_map_new"
    r"|collections::ordered_set_from_array|(?:sf::)?LiveMap::new"
    r"|(?:sfbase::)?ShellSignal::new|Map::new|ByNode::new|FixedArray::make)\s*\("
)

TOP_STRUCT_RE = re.compile(r"^(?:pub\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)\b")
TOP_LET_RE = re.compile(r"^(?:pub\s+)?let\s+([A-Za-z_][A-Za-z0-9_]*)\b")
PROCESS_GLOBAL_RE = re.compile(r"//\s*monoid-process-global:\s*(\S.+)")

KEPT_CALL_RE = re.compile(
    r"\b(?:(?:ui::)?window_kept_(?:ref|sref|array|map|set|std_map)"
    r"|(?:sfbase::)?shell_kept_(?:ref|signal|map|set|array)"
    r"|preview_kept_(?:ref|signal|map|set|array)"
    r"|navigation\.keep_(?:ref|signal)"
    r"|preview_state\.keep_(?:ref|signal))\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\b"
)

KEPT_BLOCK_RE = re.compile(
    r"\b(?:(?:ui::)?window_kept|(?:sfbase::)?shell_kept|preview_kept|navigation\.keep|preview_state\.keep)\s*\("
)


@dataclass
class Finding:
    file: str
    line: int
    name: str
    kind: str
    reason: str

    @property
    def key(self) -> str:
        return f"{self.file}:{self.name}"


def _iter_source_files(src_dir: str) -> list[str]:
    out: list[str] = []
    if not os.path.isdir(src_dir):
        return out
    for name in sorted(os.listdir(src_dir)):
        if not name.endswith(".pion") or name.endswith("_test.pion"):
            continue
        out.append(os.path.join(src_dir, name))
    return out


def _find_mutable_structs(files: Iterable[str]) -> set[str]:
    mut_structs: set[str] = set()
    for path in files:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
        i = 0
        n = len(lines)
        while i < n:
            line = lines[i]
            m = TOP_STRUCT_RE.match(line)
            if not m:
                i += 1
                continue
            sname = m.group(1)
            depth = line.count("{") - line.count("}")
            body_lines = [line]
            i += 1
            while i < n and depth > 0:
                cur = lines[i]
                body_lines.append(cur)
                depth += cur.count("{") - cur.count("}")
                i += 1
            for bl in body_lines[1:]:
                code = bl.split("//", 1)[0]
                if re.search(r"\bmut\s+[A-Za-z_]", code):
                    mut_structs.add(sname)
                    break
    return mut_structs


def _extract_balanced_call(text: str, open_paren_idx: int) -> str:
    n = len(text)
    depth = 0
    i = open_paren_idx
    while i < n:
        ch = text[i]
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_paren_idx : i + 1]
        i += 1
    return text[open_paren_idx:]


def _find_kept_names(files: Iterable[str], candidate_names: set[str]) -> set[str]:
    kept: set[str] = set()
    for path in files:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            text = f.read()
        for m in KEPT_CALL_RE.finditer(text):
            kept.add(m.group(1))
        for m in KEPT_BLOCK_RE.finditer(text):
            body = _extract_balanced_call(text, m.end() - 1)
            for ident in re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*)\b", body):
                if ident in candidate_names:
                    kept.add(ident)
    return kept


def _has_process_global_annotation(lines: list[str], decl_idx: int) -> bool:
    if PROCESS_GLOBAL_RE.search(lines[decl_idx]):
        return True
    j = decl_idx - 1
    while j >= 0:
        stripped = lines[j].strip()
        if stripped.startswith("//"):
            if PROCESS_GLOBAL_RE.search(stripped):
                return True
            j -= 1
            continue
        break
    return False


def _extract_decl_header(lines: list[str], start_idx: int) -> tuple[str, str]:
    buf: list[str] = []
    n = len(lines)
    depth = 0
    for k in range(start_idx, min(n, start_idx + 12)):
        code = lines[k].split("//", 1)[0]
        buf.append(code)
        depth += code.count("(") + code.count("[") + code.count("{")
        depth -= code.count(")") + code.count("]") + code.count("}")
        if "=" in "".join(buf) and depth <= 0 and k >= start_idx:
            break
    joined = " ".join(s.strip() for s in buf)
    eq_pos = joined.find("=")
    if eq_pos < 0:
        return joined, ""
    lhs = joined[:eq_pos]
    rhs = joined[eq_pos + 1 :]
    colon_pos = lhs.find(":")
    type_part = lhs[colon_pos + 1 :].strip() if colon_pos >= 0 else ""
    return type_part, rhs.strip()


def _classify_mutable_decl(type_part: str, rhs: str, mut_structs: set[str]) -> tuple[str, str] | None:
    if ALLOWED_TYPE_RE.search(type_part):
        return None
    if type_part:
        if MUTABLE_TYPE_RE.search(type_part):
            return ("type", f"mutable type `{type_part}`")
        for sname in mut_structs:
            if re.search(rf"\b{re.escape(sname)}\b", type_part):
                return ("struct", f"mutable struct `{sname}`")
        return None
    if MUTABLE_INIT_RE.search(rhs):
        return ("init", "mutable container/ref initializer")
    if rhs.startswith("["):
        return ("array", "mutable array literal")
    for sname in mut_structs:
        if re.search(rf"\b{re.escape(sname)}\s*::", rhs):
            return ("struct", f"mutable struct `{sname}` initializer")
    return None


def scan_src_dirs(src_dirs: list[str], repo_root: str | None = None) -> list[Finding]:
    all_files: list[str] = []
    dir_files: list[tuple[str, list[str]]] = []
    for d in src_dirs:
        fs = _iter_source_files(d)
        all_files.extend(fs)
        dir_files.append((d, fs))

    mut_structs = _find_mutable_structs(all_files)
    findings: list[Finding] = []

    for _d, files in dir_files:
        pkg_decls: list[tuple[str, list[str], int, str]] = []
        pkg_names: set[str] = set()
        for path in files:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                lines = f.readlines()
            brace_depth = 0
            for idx, raw in enumerate(lines):
                code = raw.split("//", 1)[0]
                if brace_depth == 0:
                    m = TOP_LET_RE.match(raw)
                    if m:
                        name = m.group(1)
                        if not name.startswith("_"):
                            pkg_names.add(name)
                            pkg_decls.append((path, lines, idx, name))
                brace_depth += code.count("{") - code.count("}")
                if brace_depth < 0:
                    brace_depth = 0

        kept_names = _find_kept_names(files, pkg_names)

        for path, lines, idx, name in pkg_decls:
            if name in kept_names:
                continue
            type_part, rhs = _extract_decl_header(lines, idx)
            mut = _classify_mutable_decl(type_part, rhs, mut_structs)
            if mut is not None and not _has_process_global_annotation(lines, idx):
                kind, mut_reason = mut
                rel = os.path.relpath(path, repo_root).replace(os.sep, "/") if repo_root else path
                findings.append(
                    Finding(
                        file=rel,
                        line=idx + 1,
                        name=name,
                        kind=kind,
                        reason=(
                            f"top-level mutable state `{name}` ({mut_reason}) is neither typed as "
                            "ui::WindowSlot/HostSaid, registered via window_kept*/shell_kept*/preview_kept*, "
                            "nor annotated with `// monoid-process-global: <reason>`"
                        ),
                    )
                )
    return findings


def load_baseline(path: str) -> set[str]:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    entries = data.get("entries", [])
    if not isinstance(entries, list):
        raise ValueError(f"baseline {path}: expected list in `entries`")
    return set(str(e) for e in entries)


def write_baseline(path: str, findings: list[Finding]) -> None:
    keys = sorted({f.key for f in findings})
    payload = {
        "schema": 1,
        "note": "Legacy unregistered mutable globals ratchet baseline (may only shrink; never add new entries).",
        "count": len(keys),
        "entries": keys,
    }
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
        f.write("\n")


def evaluate(
    src_dirs: list[str],
    repo_root: str | None = None,
    baseline_keys: set[str] | None = None,
) -> tuple[list[Finding], list[str], int]:
    findings = scan_src_dirs(src_dirs, repo_root)
    if baseline_keys is None:
        return findings, [], len(findings)
    found_keys = {f.key for f in findings}
    new_violations = [f for f in findings if f.key not in baseline_keys]
    stale_entries = sorted(baseline_keys - found_keys)
    return new_violations, stale_entries, len(findings)


def run_self_test() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "src")
        os.makedirs(src)
        with open(os.path.join(src, "sample.pion"), "w", encoding="utf-8") as f:
            f.write(
                """
struct MutBox {
  mut n : Int
}

struct PureBox {
  n : Int
}

let kept_r : signals::Ref[Int] = signals::ref_new(0)
let kept_shell_sig : sfbase::ShellSignal[Int] = sfbase::ShellSignal::new(signals::signal(0))
let kept_custom : MutBox = MutBox::{ n: 0 }
let slot_ok : ui::WindowSlot[Int] = ui::WindowSlot::new(fn() { 0 })
let pure_const : Int = 42
let pure_struct : PureBox = PureBox::{ n: 1 }
// monoid-process-global: shared cache across windows
let shared_cache : Map[Int, Int] = Map::new()

let legacy_ref : signals::Ref[Int] = signals::ref_new(0)
let bad_ref : signals::Ref[Int] = signals::ref_new(0)
let bad_sig : signals::Signal[Int] = signals::signal(0)
let bad_map : collections::OrderedMap[Int, Int] = collections::ordered_map_new()
let bad_live : sf::LiveMap[String, Int] = sf::LiveMap::new()
let bad_arr : Array[Int] = []
let bad_struct : MutBox = MutBox::{ n: 1 }
// monoid-process-global:
let bad_empty_reason : signals::Ref[Int] = signals::ref_new(0)

fn init_kept() -> Unit {
  ui::window_kept_ref(kept_r, fn() { 0 })
  sfbase::shell_kept_signal(kept_shell_sig, fn() { signals::signal(0) })
  sfbase::shell_kept(fn() { let v = kept_custom.n; fn() { kept_custom.n = v } }, fn() { kept_custom.n = 0 })
}

fn helper() -> Unit {
  let local_ref : signals::Ref[Int] = signals::ref_new(0)
  ignore(local_ref)
}
"""
            )
        with open(os.path.join(src, "ignored_test.pion"), "w", encoding="utf-8") as f:
            f.write("let test_only_ref : signals::Ref[Int] = signals::ref_new(0)\n")

        baseline = {"src/sample.pion:legacy_ref", "src/sample.pion:already_cleaned"}
        new_viols, stale, _ = evaluate([src], tmp, baseline)
        got_names = sorted(v.name for v in new_viols)
        want_names = [
            "bad_arr",
            "bad_empty_reason",
            "bad_live",
            "bad_map",
            "bad_ref",
            "bad_sig",
            "bad_struct",
        ]
        if got_names != want_names:
            sys.stderr.write(f"self-test failed (new violations): got {got_names}, want {want_names}\n")
            return 1
        if stale != ["src/sample.pion:already_cleaned"]:
            sys.stderr.write(f"self-test failed (stale ratchet): got {stale}\n")
            return 1

        # Also verify clean pass when baseline matches remaining legacy entries exactly.
        clean_baseline = {f.key for f in scan_src_dirs([src], tmp)}
        new2, stale2, _ = evaluate([src], tmp, clean_baseline)
        if new2 or stale2:
            sys.stderr.write(f"self-test failed (clean baseline): new={new2} stale={stale2}\n")
            return 1
    return 0


def main(argv: list[str]) -> int:
    if "--self-test" in argv:
        rc = run_self_test()
        if rc == 0:
            print("check-window-globals.py self-test OK")
        return rc

    as_json = "--json" in argv
    update_baseline = "--update-baseline" in argv
    no_baseline = "--no-baseline" in argv
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
    for arg in argv[1:]:
        if not arg.startswith("-"):
            repo_root = os.path.abspath(arg)
            break

    src_dirs = [os.path.join(repo_root, rel) for rel in TARGET_REL_DIRS]
    baseline_path = os.path.join(repo_root, DEFAULT_BASELINE_REL)

    if update_baseline:
        findings = scan_src_dirs(src_dirs, repo_root)
        write_baseline(baseline_path, findings)
        print(f"updated {DEFAULT_BASELINE_REL}: {len({f.key for f in findings})} legacy entries")
        return 0

    baseline_keys: set[str] | None = None
    if not no_baseline:
        if not os.path.isfile(baseline_path):
            sys.stderr.write(f"::error::missing baseline file {baseline_path}\n")
            return 1
        baseline_keys = load_baseline(baseline_path)

    new_violations, stale_entries, total_legacy = evaluate(src_dirs, repo_root, baseline_keys)
    ok = len(new_violations) == 0 and len(stale_entries) == 0

    if as_json:
        print(
            json.dumps(
                {
                    "ok": ok,
                    "legacy_count": total_legacy,
                    "new_count": len(new_violations),
                    "stale_count": len(stale_entries),
                    "violations": [
                        {"file": v.file, "line": v.line, "name": v.name, "reason": v.reason}
                        for v in new_violations
                    ],
                    "stale_baseline_entries": stale_entries,
                },
                indent=2,
            )
        )
    else:
        for v in new_violations:
            print(f"::error::{v.file}:{v.line}: {v.reason}", file=sys.stderr)
        for s in stale_entries:
            print(
                f"::error::{DEFAULT_BASELINE_REL}: stale baseline entry `{s}` was cleaned up; remove it so the ratchet tightens",
                file=sys.stderr,
            )
        if ok:
            print(
                f"check-window-globals.py: OK (0 new unregistered mutable globals, {total_legacy} legacy ratcheted)"
            )
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
