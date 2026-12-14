#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-station.yml`.

Given newline-separated (or `--nul`) changed repo-relative paths on stdin, emits
`key=true|false` lines for `GITHUB_OUTPUT`:

  run_pion_station_unit  pion/station fmt, check, and unit tests
  run_pion_base_unit     pion/base unit tests
  run_pion_unit          run_pion_station_unit || run_pion_base_unit
  run_build_linux        build-linux (C shims, stillfail-pion-linux-x64, readops harness)
  gate_data_2            gate-data-2 (W7-A front + data-2 mb-reader-* + read-tail)
  gate_data_1_replica    gate-data-1-replica (W7 data-1 + locator + search + replica)
  gate_workers_sqlite    gate-workers-sqlite (footprint/memory/packed/builders/usage/contracts)
  gate_w8_sessions_1     gate-w8-sessions-1 (hub/handover/actor W8 sessions)
  gate_w7_w8_sessions    gate-w7-w8-sessions (served-programs, agent drivers, jobs/remote/live)
  need_gate_natives      gate_w8_sessions_1 || gate_w7_w8_sessions
  any_gate               any of the 5 gate_* jobs enabled

Modes:
  --all    Enable every key (workflow_dispatch, or git diff fallback).
  --main   Enable every key (`main` push keeps 100% coverage).
  (branch) Scope jobs to the `merge-base..HEAD` diff.

Which gates a JS/TS file outside `station/` feeds is derived from the repository,
never from hand-written path prefixes (which drift when shared files move): the
static relative import closure of every gate test routes to that test's gates, and
the closure of every `station/src` file (the station processes gate tests spawn,
not always import) routes to all gates. Changed paths nothing reaches and no rule
names (docs, other apps) do not widen the plan.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

DEFAULT_REPO_ROOT = Path(__file__).resolve().parents[3]

GATE_JOB_TO_KEY = {
    "gate-data-2": "gate_data_2",
    "gate-data-1-replica": "gate_data_1_replica",
    "gate-workers-sqlite": "gate_workers_sqlite",
    "gate-w8-sessions-1": "gate_w8_sessions_1",
    "gate-w7-w8-sessions": "gate_w7_w8_sessions",
}

ALL_GATE_KEYS = tuple(GATE_JOB_TO_KEY.values())

ALL_OUTPUT_KEYS = (
    "run_pion_station_unit",
    "run_pion_base_unit",
    "run_pion_unit",
    "run_build_linux",
    "gate_data_2",
    "gate_data_1_replica",
    "gate_workers_sqlite",
    "gate_w8_sessions_1",
    "gate_w7_w8_sessions",
    "need_gate_natives",
    "any_gate",
)

WORKFLOW_WIDE_EXACT = frozenset({
    ".github/workflows/pion-station.yml",
    "pion/station/scripts/ci_plan_pion_station.py",
})

BUILD_AND_GATES_EXACT = frozenset({
    "client/Cargo.toml",
    "client/Cargo.lock",
    "scripts/native.ts",
    "scripts/wait-shell.sh",
})

BUILD_AND_GATES_PREFIXES = (
    "client/shell/",
)

# Wasm and vendored assets gate tests and the station load by path (`readFileSync`,
# `WebAssembly.compile`), not by an import statement the closure sees.
NON_IMPORT_ASSET_PREFIXES = (
    "vendor/",
    "pion/rules/js/",
)

SHARED_STATION_TEST_EXACT = frozenset({
    "package.json",
    "pnpm-lock.yaml",
    "station/package.json",
    "station/pnpm-lock.yaml",
})

DOC_FILENAMES = frozenset({"README.md", "AGENTS.md", "CLAUDE.md"})

# Paths routed by their own rules below (all gates), never by the import map.
IMPORT_MAP_EXEMPT_PREFIXES = (
    "station/",
    "pion/station-host/tests/e2e/",
)

# Files whose import statements are read.
SOURCE_SUFFIXES = frozenset({".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"})
# Tried, in order, for a specifier without a suffix.
RESOLVE_SUFFIXES = (".ts", ".mts", ".cts", ".tsx", ".mjs", ".js", ".cjs", ".json")
RESOLVE_INDEXES = ("index.ts", "index.mts", "index.mjs", "index.js")
# A specifier ending otherwise (`./x.test`, `./x.config`) has no suffix of its own yet.
_KNOWN_SUFFIXES = SOURCE_SUFFIXES | frozenset(RESOLVE_SUFFIXES)
# TypeScript ESM: a `.js` specifier names the `.ts` source beside it.
TS_SUFFIX_REMAP = {
    ".js": (".ts", ".tsx"),
    ".mjs": (".mts",),
    ".cjs": (".cts",),
}
# Recorded for a specifier nothing on disk answers (a deleted file still imported).
UNRESOLVED_SUFFIXES = (".ts", ".tsx", ".mts", ".cts")

# A quoted relative specifier, then what loads it is read from the text right before (and,
# for `new URL`, after) it: one scan for quotes instead of one per statement form.
_RELATIVE_SPEC_RE = re.compile(r"""(['"`])(\.{1,2}(?:/[^'"`\n]*)?)\1""")
_SPEC_LOOKBEHIND = 64
_SPEC_LOADER_RE = re.compile(
    r"""(?:"""
    # import/export ... from './x' (multi-line, `import type`, `export *`)
    r"""\bfrom"""
    # import './x'
    r"""|\bimport"""
    # import('./x'), require('./x'), require.resolve('./x')
    r"""|\b(?:import|require(?:\.resolve)?)\s*\("""
    # new URL('./x', import.meta.url), checked after by _URL_BASE_RE
    r"""|(?P<url>\bnew\s+URL\s*\()"""
    r""")\s*\Z"""
)
_URL_BASE_RE = re.compile(r"""\s*,\s*import\.meta\.url\b""")


def import_specs(text: str) -> list[str]:
    """Relative specifiers `text` loads by import, export, import(), require() or new URL(_, import.meta.url)."""
    specs: list[str] = []
    for m in _RELATIVE_SPEC_RE.finditer(text):
        start = m.start()
        loader = _SPEC_LOADER_RE.search(text[max(0, start - _SPEC_LOOKBEHIND):start])
        if loader is None:
            continue
        if loader.group("url") is not None and _URL_BASE_RE.match(text, m.end()) is None:
            continue
        specs.append(m.group(2))
    return specs


def _normalize_path(raw: str) -> str:
    p = raw.strip()
    while p.startswith("./"):
        p = p[2:]
    return p


def _is_pion_station_doc(p: str) -> bool:
    if not p.startswith("pion/station/"):
        return False
    if p.startswith("pion/station/docs/"):
        return True
    return p.rsplit("/", 1)[-1] in DOC_FILENAMES


def parse_workflow_gate_tests(workflow_text: str) -> dict[str, set[str]]:
    """Parse `.github/workflows/pion-station.yml` for `station/test/*.test.ts` per gate job."""
    mapping: dict[str, set[str]] = {}
    current_key: str | None = None
    in_jobs = False
    for line in workflow_text.splitlines():
        if line == "jobs:":
            in_jobs = True
            continue
        if not in_jobs:
            continue
        m_job = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
        if m_job:
            current_key = GATE_JOB_TO_KEY.get(m_job.group(1))
            continue
        if current_key is None:
            continue
        for test_path in re.findall(r"(?:station/test|pion/station-host/tests/e2e)/[A-Za-z0-9_.-]+\.test\.ts", line):
            mapping.setdefault(test_path, set()).add(current_key)
    return mapping


def _all_true() -> dict[str, bool]:
    return {k: True for k in ALL_OUTPUT_KEYS}


def _enable_all_gates(out: dict[str, bool]) -> None:
    for k in ALL_GATE_KEYS:
        out[k] = True


def _finalize(out: dict[str, bool]) -> dict[str, bool]:
    out["run_pion_unit"] = out["run_pion_station_unit"] or out["run_pion_base_unit"]
    out["need_gate_natives"] = out["gate_w8_sessions_1"] or out["gate_w7_w8_sessions"]
    out["any_gate"] = any(out[k] for k in ALL_GATE_KEYS)
    return out


def _repo_rel(abs_path: str, root: str) -> str | None:
    rel = os.path.relpath(abs_path, root)
    if rel == os.curdir or rel == os.pardir or rel.startswith(os.pardir + os.sep) or os.path.isabs(rel):
        return None
    return rel.replace(os.sep, "/")


def _resolve(from_file: Path, spec: str, repo_root: Path) -> tuple[Path | None, list[str]]:
    """Resolve a relative specifier: (file on disk, or None with the repo paths it could have named)."""
    spec = spec.split("?", 1)[0].split("#", 1)[0]
    root = os.path.normpath(str(repo_root))
    base = os.path.normpath(os.path.join(str(from_file.parent), spec))
    if _repo_rel(base, root) is None:
        return None, []
    indexes = [os.path.join(base, name) for name in RESOLVE_INDEXES]
    if spec in (".", "..") or spec.endswith("/"):
        # A directory: only its barrel.
        for cand in indexes:
            if os.path.isfile(cand):
                return Path(cand), []
        return None, [r for r in (_repo_rel(u, root) for u in indexes) if r is not None]
    stem, suffix = os.path.splitext(base)
    candidates = [base]
    if suffix not in _KNOWN_SUFFIXES:
        candidates += [base + ext for ext in RESOLVE_SUFFIXES]
        candidates += indexes
    if suffix in TS_SUFFIX_REMAP:
        candidates += [stem + ext for ext in TS_SUFFIX_REMAP[suffix]]
    for cand in candidates:
        if os.path.isfile(cand):
            return Path(cand), []
    unresolved = [base]
    if suffix in TS_SUFFIX_REMAP:
        unresolved += [stem + ext for ext in TS_SUFFIX_REMAP[suffix]]
    elif suffix not in _KNOWN_SUFFIXES:
        unresolved += [base + ext for ext in UNRESOLVED_SUFFIXES] + indexes
    return None, [r for r in (_repo_rel(u, root) for u in unresolved) if r is not None]


def resolve_relative_import(from_file: Path, spec: str, repo_root: Path) -> Path | None:
    """The repo file a relative `spec` in `from_file` loads, or None when none is on disk."""
    return _resolve(from_file, spec, repo_root)[0]


class _ImportGraph:
    """Relative imports between repo files, keyed by repo-relative path; each file read once."""

    def __init__(self, repo_root: Path) -> None:
        self.root = os.path.normpath(str(repo_root))
        self.repo_root = Path(self.root)
        self._edges: dict[str, tuple[list[str], list[str]]] = {}

    def direct(self, rel: str) -> tuple[list[str], list[str]]:
        """(files on disk `rel` loads, repo paths it imports that nothing on disk answers)."""
        cached = self._edges.get(rel)
        if cached is not None:
            return cached
        found: list[str] = []
        missing: list[str] = []
        path = self.repo_root / rel
        if path.suffix in SOURCE_SUFFIXES:
            try:
                text = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                text = ""
            seen: set[str] = set()
            for spec in import_specs(text):
                if "${" in spec or spec in seen:
                    continue
                seen.add(spec)
                target, unresolved = _resolve(path, spec, self.repo_root)
                target_rel = _repo_rel(str(target), self.root) if target is not None else None
                if target_rel is not None:
                    found.append(target_rel)
                else:
                    missing.extend(unresolved)
        self._edges[rel] = (found, missing)
        return found, missing

    def closure(self, entries: list[str]) -> set[str]:
        """Paths `entries` load transitively (themselves included), plus imports missing on disk."""
        visited: set[str] = set()
        missing: set[str] = set()
        stack = list(entries)
        while stack:
            cur = stack.pop()
            if cur in visited:
                continue
            visited.add(cur)
            found, gone = self.direct(cur)
            missing.update(gone)
            stack.extend(t for t in found if t not in visited)
        return visited | missing


def build_gate_import_map(
    gate_tests: dict[str, set[str]],
    repo_root: Path,
) -> dict[str, set[str]] | None:
    """Map each repo path to the gates whose tests (or spawned station) load it; None means fail open."""
    repo_root = repo_root.resolve()
    station_src = repo_root / "station" / "src"
    if not repo_root.is_dir() or not station_src.is_dir():
        return None
    graph = _ImportGraph(repo_root)
    deps: dict[str, set[str]] = {}
    for test_path, gates in gate_tests.items():
        if not (repo_root / test_path).is_file():
            return None
        for dep in graph.closure([test_path]):
            deps.setdefault(dep, set()).update(gates)
    station_entries: list[str] = []
    for dirpath, dirnames, filenames in os.walk(station_src):
        dirnames[:] = [d for d in dirnames if d != "node_modules"]
        for name in filenames:
            if os.path.splitext(name)[1] in SOURCE_SUFFIXES:
                rel = _repo_rel(os.path.join(dirpath, name), graph.root)
                if rel is not None:
                    station_entries.append(rel)
    for dep in graph.closure(station_entries):
        if not dep.startswith("station/"):
            deps.setdefault(dep, set()).update(ALL_GATE_KEYS)
    return deps


_GATE_DEPS_CACHE: dict[tuple[str, frozenset], dict[str, set[str]] | None] = {}


def _cached_gate_deps(gate_tests: dict[str, set[str]], repo_root: Path) -> dict[str, set[str]] | None:
    key = (
        str(repo_root.resolve()),
        frozenset((t, frozenset(g)) for t, g in gate_tests.items()),
    )
    if key not in _GATE_DEPS_CACHE:
        _GATE_DEPS_CACHE[key] = build_gate_import_map(gate_tests, repo_root)
    return _GATE_DEPS_CACHE[key]


def plan(
    paths: list[str],
    gate_tests: dict[str, set[str]],
    *,
    main: bool = False,
    force_all: bool = False,
    gate_deps: dict[str, set[str]] | None = None,
    repo_root: Path | None = None,
) -> dict[str, bool]:
    if force_all or main:
        return _all_true()

    cleaned = [_normalize_path(p) for p in paths if p.strip()]
    if not cleaned:
        return _all_true()

    if gate_deps is None:
        gate_deps = _cached_gate_deps(gate_tests, repo_root or DEFAULT_REPO_ROOT)
        if gate_deps is None:
            # The import map could not be built: nothing may be skipped.
            return _all_true()

    out = {k: False for k in ALL_OUTPUT_KEYS}
    matched_any_known = False

    for p in cleaned:
        if p in WORKFLOW_WIDE_EXACT:
            return _all_true()

        if p == "pion/station/scripts/test_ci_plan_pion_station.py" or _is_pion_station_doc(p):
            # Planner test runs unconditionally in pion-unit; docs do not affect binaries or tests.
            matched_any_known = True
            continue

        if p.startswith("pion/base/packages/base_codec/"):
            return _all_true()

        if p in gate_deps and not p.startswith(IMPORT_MAP_EXEMPT_PREFIXES):
            # Loaded by these gates' tests or by the station they spawn; later rules may widen.
            for k in gate_deps[p]:
                out[k] = True
            matched_any_known = True

        if p.startswith("pion/base/"):
            out["run_pion_base_unit"] = True
            matched_any_known = True
            continue

        if p.startswith("pion/station/"):
            out["run_pion_station_unit"] = True
            out["run_build_linux"] = True
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("pion/station-test-harness/"):
            out["run_build_linux"] = True
            matched_any_known = True
            continue

        if p in BUILD_AND_GATES_EXACT or p.startswith(BUILD_AND_GATES_PREFIXES):
            out["run_build_linux"] = True
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("station/native/"):
            out["gate_w8_sessions_1"] = True
            out["gate_w7_w8_sessions"] = True
            matched_any_known = True
            continue

        if p in SHARED_STATION_TEST_EXACT or p.startswith(NON_IMPORT_ASSET_PREFIXES):
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p in gate_tests:
            # Its own gates, plus any gate whose test imports it.
            for k in gate_tests[p] | gate_deps.get(p, set()):
                out[k] = True
            matched_any_known = True
            continue

        if p.startswith("pion/station-host/tests/e2e/"):
            # Shared helper under pion/station-host/tests/e2e/: enable all gates using prebuilt pion-reader.
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("station/"):
            # Any station source, test helper, or unlisted station file: run all 5 gates using
            # prebuilt pion-reader (skipping pionc unit tests and build-linux).
            _enable_all_gates(out)
            matched_any_known = True
            continue

    if not matched_any_known:
        # Workflow triggered on a path outside our known rules: fail open.
        return _all_true()

    return _finalize(out)


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Plan pion-station.yml jobs from changed paths")
    ap.add_argument("--all", action="store_true", dest="force_all", help="Enable all jobs")
    ap.add_argument("--main", action="store_true", help="Main branch mode (full coverage)")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin")
    ap.add_argument(
        "--workflow",
        default=".github/workflows/pion-station.yml",
        help="Path to pion-station.yml for extracting gate-* test mappings",
    )
    ap.add_argument(
        "--repo-root",
        default=None,
        help="Repository root for the import closure (default: from --workflow, else this script's repo)",
    )
    args = ap.parse_args(argv)

    gate_tests: dict[str, set[str]] = {}
    wf_path = Path(args.workflow)
    if wf_path.is_file():
        gate_tests = parse_workflow_gate_tests(wf_path.read_text(encoding="utf-8"))
    elif not (args.force_all or args.main):
        res = _all_true()
        for k in ALL_OUTPUT_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        return 0

    if args.force_all or args.main:
        res = _all_true()
    else:
        if args.repo_root is not None:
            repo_root = Path(args.repo_root)
        elif wf_path.resolve().parent.parent.name == ".github":
            repo_root = wf_path.resolve().parents[2]
        else:
            repo_root = DEFAULT_REPO_ROOT
        paths = read_paths_from_stream(args.nul)
        gate_deps = build_gate_import_map(gate_tests, repo_root)
        if gate_deps is None:
            res = _all_true()
        else:
            res = plan(paths, gate_tests, gate_deps=gate_deps, repo_root=repo_root)
    for k in ALL_OUTPUT_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
