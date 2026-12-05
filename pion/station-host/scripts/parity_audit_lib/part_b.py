"""Part B: every `station/test/*.test.ts`, and whether the Pion station is what it runs.

`ALREADY_COVERED_ON_PION` takes evidence that the test itself runs a real Pion binary: it resolves one (a function that
reads `STILLFAIL_MB_STATION_BIN` for the Pion station, or `STILLFAIL_PION_READER`/the built `stillfail-pion` for the
Pion reader; resolvers found by reading `station/test/*.ts` and `station/src/read/mb-reader.ts`, transitively) and hands
that binary to something that starts it (`spawn(binary, …)`, `new MbProcess(binary!, …)`), or points the reader's own
`STILLFAIL_PION_READER` at one (a reader-run test that also imports Node business modules beyond `READER_SIDE` is
`RUNS_PION_READER_ONLY`: its Node logic is still not shown on Pion); or a restored black-box suite of the same name runs on the Pion station
(`pion/station-host/tests/e2e`). A binary's name in a string (`"natives/stillfail-station-pion"`), a comment, or an
import of Node's `read`/`store` is never evidence."""

from __future__ import annotations

import ast
import collections
import json
import posixpath
import re
from pathlib import Path
from typing import Any

from .common import _regex_context, _regex_end, blank_comments, blank_pion_multiline_strings, match_close, read_text, rel, walk_files

LEDGER_STATUSES = ("ported_new", "covered_existing", "partial", "deferred_gap", "deferred_parity4", "node_only")
BURNDOWN_BUCKETS = (*LEDGER_STATUSES, "unmapped")
MAX_LEDGER_LINES = 800
TEST_SOURCE_EXTS = frozenset({".pion", ".ts", ".mjs", ".js", ".py"})
LEDGER_DIRS = (
    "pion/station-host/scripts/parity_audit_lib",
    "pion/station-host/tests",
)

_NOT_LAUNCH = re.compile(r"^(?:assert\w*|ok|equal|notEqual|strictEqual|deepEqual|notStrictEqual|existsSync|statSync|String|skip|log|warn|error|basename|dirname|join|resolve|t\.skip|JSON\.stringify)$")


def binary_resolvers(repo: Path) -> dict[str, str]:
    """Function name -> "station" or "reader", for functions that give a Pion binary's path."""
    texts: list[str] = []
    for p in walk_files(repo / "station" / "test", (".ts",)):
        if not p.name.endswith(".test.ts"):
            texts.append(blank_comments(read_text(p), ts=True))
    mb = repo / "station" / "src" / "read" / "mb-reader.ts"
    if mb.is_file():
        texts.append(blank_comments(read_text(mb), ts=True))
    bodies: dict[str, str] = {}
    for t in texts:
        for m in re.finditer(r"export\s+(?:async\s+)?function\s+(\w+)\s*\(", t):
            b = t.find("{", t.find(")", m.end()))
            e = t.find("\nexport ", b)
            bodies[m.group(1)] = t[b:e if e > 0 else len(t)]
    out: dict[str, str] = {}
    for name, body in bodies.items():
        if "STILLFAIL_MB_STATION_BIN" in body:
            out[name] = "station"
        elif "STILLFAIL_PION_READER" in body or "stillfail-pion" in body:
            out[name] = "reader"
    changed = True
    while changed:
        changed = False
        for name, body in bodies.items():
            if name in out:
                continue
            for r, kind in list(out.items()):
                if re.search(r"\b" + re.escape(r) + r"\(", body):
                    out[name] = kind
                    changed = True
                    break
    return out


def launch_evidence(txt: str, resolvers: dict[str, str]) -> tuple[str | None, str]:
    """("station" | "reader" | None, why): whether this test's own code starts a real Pion binary."""
    if "STILLFAIL_MB_STATION_BIN" not in txt and "STILLFAIL_PION_READER" not in txt and not any(r + "(" in txt for r in resolvers):
        return None, ""
    clean = blank_comments(txt, ts=True)
    bins: dict[str, str] = {}
    for m in re.finditer(r"\b(?:const|let)\s+(\w+)\s*(?::[^=]+)?=\s*(?:await\s+)?(\w+)\(", clean):
        if m.group(2) in resolvers:
            bins[m.group(1)] = resolvers[m.group(2)]
    for m in re.finditer(r"\b(?:const|let)\s+(\w+)\s*(?::[^=]+)?=\s*process\.env\.(STILLFAIL_MB_STATION_BIN|STILLFAIL_PION_READER)\b", clean):
        bins[m.group(1)] = "station" if m.group(2) == "STILLFAIL_MB_STATION_BIN" else "reader"
    best: tuple[str | None, str] = (None, "")
    for var, kind in sorted(bins.items(), key=lambda kv: kv[1] != "station"):
        for cm in re.finditer(r"(?:\bnew\s+)?([\w.]+)\(\s*" + re.escape(var) + r"!?\s*[,)]", clean):
            fn = cm.group(1).rsplit(".", 1)[-1]
            if _NOT_LAUNCH.match(fn) or fn in resolvers:
                continue
            return kind, f"{cm.group(1)}({var}, …) runs the {'Pion station' if kind == 'station' else 'Pion reader'} binary"
    if re.search(r"\bSTILLFAIL_PION_READER\s*:\s*\w", clean):
        best = ("reader", "points STILLFAIL_PION_READER at a real stillfail-pion binary")
    return best


def _src_imports(txt: str) -> list[str]:
    imports = re.findall(r"""from\s+["']([^"']+)["']""", txt)
    return sorted({imp.split("../src/")[1].split("/")[0] for imp in imports if "../src/" in imp})


def _test_type(name: str, txt: str, imports: list[str], launches: str | None) -> str:
    uses_http = "api" in imports or "fetch(" in txt or "createServer" in txt
    uses_spawn = bool(re.search(r"\b(?:spawn|spawnSync|execFile|execFileSync|fork)\(", txt))
    if launches == "station":
        return "already_runs_pion"
    if any(k in name for k in ("legacy", "compat", "oldest", "node-only", "station-pion-sync", "src-sync-calls", "main-thread-waits")):
        return "legacy_compat"
    if name.startswith("mb-") or launches == "reader":
        return "mb_actor"
    if uses_spawn and any(k in name for k in ("e2e", "handover", "restart", "launcher")):
        return "e2e_process"
    if uses_http and ("api" in imports or "/admin" in txt or "routes/" in txt):
        return "http_api"
    if "sessions" in imports or "agents" in imports:
        return "hub_session"
    if "DatabaseSync" in txt or "openStore" in txt or "store" in imports or "read" in imports:
        return "sqlite_store_reader"
    return "pure_unit"


# What a test may import of Node's and still be a test of the Pion reader it starts: the reader's Node side, the store it
# reads, and the platform glue. Anything more is Node business logic the Pion station has not been shown to carry.
READER_SIDE = frozenset({"read", "store", "ops", "platform"})
NODE_ONLY_NAMES = ("heap", "cpu-profile", "main-thread-waits", "src-sync-calls", "station-pion-sync", "node-only", "services-layer")


def classify(name: str, txt: str, resolvers: dict[str, str], e2e: dict[str, str]) -> dict[str, Any]:
    imports = _src_imports(txt)
    launches, why = launch_evidence(txt, resolvers)
    test_type = _test_type(name, txt, imports, launches)
    # (a suite of pion/station-host/tests/e2e that says it is this test's, by naming it: a shared file name alone says
    # nothing, `passwords.test.ts` there is not this one)
    match = next((f for f in sorted(e2e) if f"station/test/{name}" in e2e[f]), None)
    if launches == "station":
        status, sub, crit = "ALREADY_COVERED_ON_PION", "already_runs_pion_bin", why
    elif launches == "reader" and set(imports) <= READER_SIDE:
        status, sub, crit = "ALREADY_COVERED_ON_PION", "runs_pion_reader_bin", why
    elif launches == "reader":
        status, sub, crit = "RUNS_PION_READER_ONLY", "reader_bin_with_node_logic", (
            f"{why}, but also tests Node's [{', '.join(sorted(set(imports) - READER_SIDE))}]: that logic still needs the Pion station")
    elif match is not None:
        status, sub, crit = "ALREADY_COVERED_ON_PION", "covered_in_pion_e2e", f"restored black-box suite pion/station-host/tests/e2e/{match} runs on the Pion station"
    elif any(k in name for k in NODE_ONLY_NAMES) or (set(imports) <= {"ops"} and re.search(r"\b(?:v8|cpuProfile|heapSnapshot)\b", txt)):
        status, sub, crit = "NODE_ONLY", "node_only_runtime", "tests a Node/V8-only invariant (main-thread sync calls, V8 heap/CPU, Effect layers, or the TS-Pion sync guard)"
    elif test_type in ("http_api", "e2e_process"):
        status, sub, crit = "NEEDS_HARNESS_OR_PORT", "harness_adaptable_to_pion", "black-box HTTP/process test that could target stillfail-station-pion by adapting its harness"
    else:
        status, sub, crit = "NEEDS_HARNESS_OR_PORT", "needs_pion_port", f"in-process TypeScript test ({test_type}) importing [{', '.join(imports) or 'none'}]: its assertions need porting to Pion tests"
    return {"path": f"station/test/{name}", "imports": imports, "test_type": test_type, "pion_status": status, "sub_status": sub, "criterion": crit}


def discover_ledger_files(repo: Path) -> list[Path]:
    out: list[Path] = []
    for d in LEDGER_DIRS:
        base = repo / d
        if base.is_dir():
            out.extend(sorted(base.rglob("test_coverage_*.json"), key=lambda p: p.as_posix()))
    return out


def _extract_ledger_entries(data: Any, fname: str, errors: list[str]) -> list[dict[str, Any]]:
    raw: Any = None
    if isinstance(data, list):
        raw = data
    elif isinstance(data, dict):
        raw = data.get("entries")
        if raw is None:
            raw = data.get("files")
    if not isinstance(raw, list):
        errors.append(f"{fname}: expected top-level list or dict with 'entries'/'files' list")
        return []
    out: list[dict[str, Any]] = []
    for i, item in enumerate(raw):
        if not isinstance(item, dict):
            errors.append(f"{fname}[{i}]: expected entry object, got {type(item).__name__}")
            continue
        out.append(item)
    return out


def _find_declared_test_names(text: str, is_ts: bool) -> set[str]:
    """Lexically extract declared test names (`test "..."` in Pion, `test("...")`/`it("...")`/`describe("...")` in TS),
    skipping comments and string literals so a docstring like `'test("imaginary", () => {})'` never matches."""
    clean = blank_comments(text, ts=is_ts)
    if not is_ts:
        clean = blank_pion_multiline_strings(clean)
    names: set[str] = set()
    i, n = 0, len(clean)
    quotes = "\"'`" if is_ts else "\""
    while i < n:
        ch = clean[i]
        if ch in quotes:
            q = ch
            i += 1
            while i < n and clean[i] != q:
                if clean[i] == "\\":
                    i += 2
                    continue
                i += 1
            i += 1
            continue
        if is_ts and ch == "/" and _regex_context(clean, i):
            j = _regex_end(clean, i)
            if j > 0:
                i = j
                continue
        if ch.isalpha() or ch == "_":
            start = i
            while i < n and (clean[i].isalnum() or clean[i] == "_"):
                i += 1
            ident = clean[start:i]
            # Must not be a member access like `foo.test(...)`
            prev_ch = clean[start - 1] if start > 0 else ""
            if prev_ch == ".":
                continue
            if not is_ts and ident == "test":
                j = i
                while j < n and clean[j] in " \t":
                    j += 1
                if j < n and clean[j] == '"':
                    k = j + 1
                    buf: list[str] = []
                    while k < n and clean[k] != '"':
                        if clean[k] == "\\" and k + 1 < n:
                            buf.append(clean[k:k + 2])
                            k += 2
                            continue
                        buf.append(clean[k])
                        k += 1
                    names.add("".join(buf))
                    i = k + 1
            elif is_ts and ident in ("test", "it"):
                j = i
                # Optional modifier (`.only` allowed; `.skip` / `.todo` are non-runnable and rejected).
                if j < n and clean[j] == ".":
                    j += 1
                    mod_start = j
                    while j < n and (clean[j].isalnum() or clean[j] == "_"):
                        j += 1
                    if clean[mod_start:j] in ("skip", "todo"):
                        continue
                while j < n and clean[j] in " \t\r\n":
                    j += 1
                if j < n and clean[j] == "(":
                    j += 1
                    while j < n and clean[j] in " \t\r\n":
                        j += 1
                    if j < n and clean[j] in quotes:
                        q = clean[j]
                        k = j + 1
                        buf = []
                        while k < n and clean[k] != q:
                            if clean[k] == "\\" and k + 1 < n:
                                buf.append(clean[k:k + 2])
                                k += 2
                                continue
                            buf.append(clean[k])
                            k += 1
                        # Static scope: reject explicit literal `skip`/`todo` (`true` or non-empty string); dynamic
                        # runtime expressions (e.g. `{ skip: skip }`) are left to the CI test runner.
                        skipped = False
                        m = k + 1
                        while m < n and clean[m] in " \t\r\n":
                            m += 1
                        if m < n and clean[m] == ",":
                            m += 1
                            while m < n and clean[m] in " \t\r\n":
                                m += 1
                            if m < n and clean[m] == "{":
                                opts = clean[m:match_close(clean, m, ts=True)]
                                if re.search(r"""(?:(?:\b(?:skip|todo))|"(?:skip|todo)"|'(?:skip|todo)')\s*:\s*(?:true\b|"[^"]+"|'[^']+'|`[^`]+`)""", opts):
                                    skipped = True
                        if not skipped:
                            names.add("".join(buf))
                        i = k + 1
            continue
        i += 1
    return names


def _parse_pion_ref(item: Any) -> tuple[str | None, str | None]:
    if isinstance(item, dict):
        return item.get("file"), item.get("test")
    if isinstance(item, str):
        if "::" in item:
            f, t = item.split("::", 1)
            return f.strip(), t.strip()
        return item.strip(), None
    return None, None


def validate_ledgers(
    repo: Path,
    valid_node_tests: set[str],
    ledger_files: list[Path] | None = None,
    pion_covered_node_tests: set[str] | None = None,
) -> dict[str, Any]:
    """Machine-check all `test_coverage_*.json` ledgers: <= 800 lines, no duplicate node_test, every node_test exists
    in `station/test/*.test.ts`, and every cited `pion_ref` (file + test name) exists in the repo and is not a
    Node-only self-citation."""
    files = discover_ledger_files(repo) if ledger_files is None else ledger_files
    errors: list[str] = []
    seen_tests: dict[str, str] = {}
    entries_by_test: dict[str, dict[str, Any]] = {}
    file_summaries: list[dict[str, Any]] = []
    names_cache: dict[Path, set[str]] = {}

    def _declared_names(p: Path) -> set[str]:
        got = names_cache.get(p)
        if got is None:
            if p.suffix == ".py":
                try:
                    tree = ast.parse(read_text(p))
                except SyntaxError:
                    got = set()
                else:
                    got = {
                        node.name
                        for node in ast.walk(tree)
                        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_")
                    }
            else:
                is_ts = p.suffix in (".ts", ".mjs", ".js")
                got = _find_declared_test_names(read_text(p), is_ts=is_ts)
            names_cache[p] = got
        return got

    for p in files:
        fname = rel(repo, p)
        raw = read_text(p)
        line_count = len(raw.splitlines())
        if line_count > MAX_LEDGER_LINES:
            errors.append(f"{fname}: {line_count} lines exceeds limit {MAX_LEDGER_LINES}")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            errors.append(f"{fname}: invalid JSON ({exc})")
            continue
        entries = _extract_ledger_entries(data, fname, errors)
        file_summaries.append({"file": fname, "lines": line_count, "entries": len(entries)})
        for idx, e in enumerate(entries):
            ts_raw = e.get("ts_file") or e.get("node_test") or e.get("file") or ""
            if not isinstance(ts_raw, str) or not ts_raw.strip():
                errors.append(f"{fname}[{idx}]: missing ts_file/node_test")
                continue
            ts_path = ts_raw if ts_raw.startswith("station/test/") else f"station/test/{ts_raw}"
            if ts_path in seen_tests:
                errors.append(f"{fname}: duplicate node_test {ts_path} (already in {seen_tests[ts_path]})")
            else:
                seen_tests[ts_path] = fname
            if ts_path not in valid_node_tests:
                errors.append(f"{fname}: node_test {ts_path} does not exist in station/test/*.test.ts")
            status = e.get("status", "")
            if status not in LEDGER_STATUSES:
                errors.append(f"{fname}: {ts_path} has invalid status {status!r}")
            refs = e.get("pion_tests")
            if refs is None:
                refs = e.get("pion_refs") or []
            if not isinstance(refs, list):
                errors.append(f"{fname}: {ts_path} pion_tests/pion_refs must be a list")
                refs = []
            if status in ("ported_new", "covered_existing") and not refs:
                errors.append(f"{fname}: {ts_path} has status {status!r} with no pion_tests/pion_refs evidence")
            for ref in refs:
                pf, tn = _parse_pion_ref(ref)
                if not pf:
                    errors.append(f"{fname}: {ts_path} has empty pion_ref")
                    continue
                if ".." in Path(pf).parts or pf.startswith("/"):
                    errors.append(f"{fname}: {ts_path} has non-canonical pion_ref path {pf}")
                    continue
                pf_rel = posixpath.normpath(pf)
                target = repo / pf_rel
                if not target.is_file():
                    errors.append(f"{fname}: {ts_path} cites missing pion_ref file {pf}")
                    continue
                if target.suffix not in TEST_SOURCE_EXTS:
                    errors.append(f"{fname}: {ts_path} cites non-test source file {pf} (expected one of {sorted(TEST_SOURCE_EXTS)})")
                    continue
                if target.suffix == ".py" and not (target.name.startswith("test_") or target.name.endswith("_test.py")):
                    errors.append(f"{fname}: {ts_path} cites non-test Python file {pf}")
                    continue
                if pf_rel == ts_path:
                    errors.append(f"{fname}: {ts_path} cannot cite itself as pion_ref")
                    continue
                if pion_covered_node_tests is not None:
                    is_pion_root = (
                        pf_rel.startswith("pion/")
                        or pf_rel in pion_covered_node_tests
                        or (pf_rel.startswith("station/side/pion-station-") and pf_rel.endswith(".test.ts"))
                        or pf_rel == "station/side/pion-scale-gate.test.ts"
                    )
                    if not is_pion_root:
                        errors.append(f"{fname}: {ts_path} cites non-Pion evidence path {pf_rel} (must be under pion/, station/side/pion-station-*.test.ts, station/side/pion-scale-gate.test.ts, or a direct Pion-running station/test)")
                        continue
                elif pf_rel.startswith("station/test/") and pf_rel.endswith(".test.ts"):
                    errors.append(f"{fname}: {ts_path} cites non-Pion station/test file {pf_rel}")
                    continue
                declared = _declared_names(target)
                if tn:
                    if tn not in declared:
                        errors.append(f"{fname}: {ts_path} cites missing test {tn!r} in {pf}")
                elif not declared:
                    errors.append(f"{fname}: {ts_path} cites {pf} which declares no tests")
            if ts_path not in entries_by_test and status in LEDGER_STATUSES:
                entries_by_test[ts_path] = {"status": status, "ledger": fname, "pion_refs_count": len(refs)}

    by_status = {st: sum(1 for v in entries_by_test.values() if v["status"] == st) for st in LEDGER_STATUSES}
    return {
        "files": file_summaries,
        "total_entries": len(entries_by_test),
        "by_status": by_status,
        "errors": errors,
        "entries_by_test": entries_by_test,
    }


def audit_station_tests(repo: Path) -> dict[str, Any]:
    resolvers = binary_resolvers(repo)
    e2e_dir = repo / "pion" / "station-host" / "tests" / "e2e"
    e2e = {p.name: read_text(p) for p in walk_files(e2e_dir, (".test.ts",))}
    tests = sorted((repo / "station" / "test").glob("*.test.ts"), key=lambda p: p.name)
    rows = [classify(p.name, read_text(p), resolvers, e2e) for p in tests]
    valid_paths = {r["path"] for r in rows}
    pion_covered = {r["path"] for r in rows if r["sub_status"] in ("already_runs_pion_bin", "runs_pion_reader_bin")}
    ledger = validate_ledgers(repo, valid_paths, pion_covered_node_tests=pion_covered)
    by_test = ledger.pop("entries_by_test")
    bucket_counts: dict[str, int] = {b: 0 for b in BURNDOWN_BUCKETS}
    for r in rows:
        le = by_test.get(r["path"])
        if le is not None:
            bucket = le["status"]
            r["ledger_status"] = le["status"]
            r["ledger_file"] = le["ledger"]
        elif r["pion_status"] == "ALREADY_COVERED_ON_PION":
            bucket = "covered_existing"
        elif r["pion_status"] == "NODE_ONLY":
            bucket = "node_only"
        else:
            bucket = "unmapped"
        r["burndown_bucket"] = bucket
        bucket_counts[bucket] += 1
    total = len(rows)
    burndown = {
        b: {"count": bucket_counts[b], "pct": round(100.0 * bucket_counts[b] / total, 2) if total else 0.0}
        for b in BURNDOWN_BUCKETS
    }
    return {
        "total_tests": total,
        "binary_resolvers": dict(sorted(resolvers.items())),
        "by_test_type": dict(sorted(collections.Counter(r["test_type"] for r in rows).items())),
        "by_pion_status": dict(sorted(collections.Counter(r["pion_status"] for r in rows).items())),
        "by_sub_status": dict(sorted(collections.Counter(r["sub_status"] for r in rows).items())),
        "pion_host_e2e_count": len(e2e),
        "ledger": ledger,
        "burndown": burndown,
        "tests": rows,
    }


def test_row(report_b: dict[str, Any], name: str) -> dict[str, Any] | None:
    for r in report_b["tests"]:
        if r["path"].endswith("/" + name):
            return r
    return None

