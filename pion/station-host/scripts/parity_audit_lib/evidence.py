"""Part B's three layers of evidence for a `station/test/*.test.ts`, never folded into one another.

- `unit_ported`: a `test_coverage_*.json` ledger says `ported_new`/`covered_existing` and cites Pion tests for it (unit
  or integration tests in the Pion workspaces; they never start `stillfail-station-pion`).
- `blackbox`: `pion/station-host/e2e/blackbox-suites.json` names a black-box suite that runs it against the real binary,
  `ported_new` (every assertion) or `partial` (its `missing_assertions` still missing). A ledger's `ported_new` the
  manifest calls `partial` is a conflict, counted and listed, and the test is `partial` in the burndown.
- `real_binary_verified`: only from a `run-node-http-blackbox.mjs --json` run handed in with `--blackbox-results`:
  the run's tree is this one (`git_sha` = HEAD, `git_dirty` false), its manifest is this one (SHA-256), its binary's
  SHA-256 is the binary's now (`--binary`, else the path the run names), and every case the manifest cites for a
  `ported_new` entry passed, not skipped, in a suite with no failure, skip or cancel. Nothing else counts: no
  results, stale or dirty results, a wrong digest, a skip, a `partial` entry, or a suite only named in a file's head.
  The shards of one run (`--shard i/n`) are handed in together and read as one: each of this tree, manifest and binary,
  each shard once; `--gate` checks them alone (seconds) and fails on a `ported_new` entry whose suite ran and is not
  verified, on a shard that discovered other than the tree's suites or ran other than the runner's split's share of
  them (so each shard, alone in its CI job, proves its part of the whole), and with `--require-all-ported` unless
  every shard is there and every `ported_new` entry is verified.

A Node test file may be cited by several entries, one a suite file (each cited case runs and passes in its own entry's
suite), all of one status: it is verified only once every one of them is.

A manifest entry's `node_cases` maps a cited case to the Node test cases (`test("…")`/`it("…")` names in its `ts_file`)
it stands for; each name must be cited and declared there. A `ported_new` entry must have it, with every case it cites,
and every runnable Node case its `ts_file` declares (`test`/`it`, not `.skip`/`.todo`) must be named by a cited case or
by one of its `node_internal` items' `node_tests` (of any entry citing that file): one Node case left unnamed and the
file cannot be `ported_new`.

A `ported_new` entry's optional `node_internal` lists the Node test's assertions on Node's in-process implementation
alone, which no run of the binary can observe (an `EXPLAIN QUERY PLAN`, a SQLite authorizer, an in-process TestClock or
mock, a structured log field): each `{assertion, why, node_tests, pion_refs}`, its `node_tests` the Node cases (declared
in its `ts_file`) whose assertions it is, its `pion_refs` (`file::test`) naming Pion tests that
exist and declare that test. What the binary shows (an HTTP status, header or body, the store or a file as written, a
process, an SSE, WebSocket or MCP exchange) is never `node_internal`: untested, the entry stays `partial`. Part B counts
`ported_new` as `pure_blackbox` and `blackbox_plus_node_internal` apart, and every `node_internal` assertion."""

from __future__ import annotations

import hashlib
import json
import posixpath
import re
import subprocess
from pathlib import Path
from typing import Any

from .common import read_text
from .part_b import BLACKBOX_MANIFEST_REL, TEST_SOURCE_EXTS, _find_declared_test_names, _parse_pion_ref

RESULTS_SCHEMA = "stillfail-blackbox-results/1"
_HEX64 = re.compile(r"^[0-9a-f]{64}$")


def sha256_file(path: Path) -> str | None:
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def git_head(repo: Path) -> str | None:
    try:
        return subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def manifest_entries(repo: Path) -> list[dict[str, Any]]:
    p = repo / BLACKBOX_MANIFEST_REL
    if not p.is_file():
        return []
    try:
        data = json.loads(read_text(p))
    except json.JSONDecodeError:
        return []
    raw = data if isinstance(data, list) else (data.get("suites") or data.get("entries") or []) if isinstance(data, dict) else []
    return [e for e in raw if isinstance(e, dict)]


def _ts_path(e: dict[str, Any]) -> str:
    ts = str(e.get("ts_file") or "").strip()
    return ts if ts.startswith("station/test/") else f"station/test/{ts}"


def _cited(e: dict[str, Any]) -> list[str]:
    out: list[str] = []
    if isinstance(e.get("suite_name"), str) and e["suite_name"].strip():
        out.append(e["suite_name"].strip())
    for n in e.get("test_names") or []:
        if isinstance(n, str) and n.strip() and n.strip() not in out:
            out.append(n.strip())
    return out


def _node_names(repo: Path, ts: str, cache: dict[str, set[str]]) -> set[str]:
    if ts not in cache:
        node_file = repo / ts
        cache[ts] = _find_declared_test_names(read_text(node_file), is_ts=True) if node_file.is_file() else set()
    return cache[ts]


# What an entry may say: anything else (a list of differences it excuses itself from, say) is no evidence the audit reads.
ENTRY_KEYS = frozenset({"ts_file", "suite_file", "status", "suite_name", "test_names", "node_cases", "node_internal", "missing_assertions"})


def validate_node_cases(repo: Path, entries: list[dict[str, Any]]) -> list[str]:
    errors: list[str] = []
    cache: dict[str, set[str]] = {}
    # A Node test file's cases are named across every entry citing it (one per suite file): checked once, after all.
    named_of: dict[str, set[str]] = {}
    for e in entries:
        nc = e.get("node_cases")
        ts = _ts_path(e)
        for k in sorted(set(e) - ENTRY_KEYS):
            errors.append(f"{ts}: {k!r} is no field of a manifest entry (only {sorted(ENTRY_KEYS)})")
        ported = e.get("status") == "ported_new"
        if nc is None:
            if not ported:
                continue
            errors.append(f"{ts}: a ported_new entry needs node_cases naming the Node cases each cited case stands for")
            nc = {}
        elif not isinstance(nc, dict) or (ported and not nc):
            errors.append(f"{ts}: node_cases must map a cited case to a list of Node case names")
            continue
        declared = _node_names(repo, ts, cache)
        cited = _cited(e)
        named: set[str] = set()
        for case, names in nc.items():
            if case not in cited:
                errors.append(f"{ts}: node_cases names {case!r}, which the entry does not cite")
            if not isinstance(names, list) or not names or not all(isinstance(x, str) and x for x in names):
                errors.append(f"{ts}: node_cases[{case!r}] must be a non-empty list of names")
                continue
            for x in names:
                named.add(x)
                if x not in declared:
                    errors.append(f"{ts}: node_cases[{case!r}] names {x!r}, which {ts} does not declare")
        if not ported:
            continue
        for case in cited:
            if case not in nc:
                errors.append(f"{ts}: cited case {case!r} stands for no Node case in node_cases")
        for item in e.get("node_internal") or []:
            if isinstance(item, dict) and isinstance(item.get("node_tests"), list):
                named.update(x for x in item["node_tests"] if isinstance(x, str))
        named_of.setdefault(ts, set()).update(named)
    for ts, named in named_of.items():
        declared = _node_names(repo, ts, cache)
        if not declared:
            errors.append(f"{ts}: declares no runnable Node case, so nothing is ported")
        for x in sorted(declared - named):
            errors.append(f"{ts}: Node case {x!r} is named by no cited case's node_cases and no node_internal node_tests")
    return errors


def validate_node_internal(repo: Path, entries: list[dict[str, Any]]) -> list[str]:
    errors: list[str] = []
    cache: dict[str, set[str]] = {}
    for e in entries:
        ni = e.get("node_internal")
        if ni is None:
            continue
        ts = _ts_path(e)
        if e.get("status") != "ported_new":
            errors.append(f"{ts}: node_internal is only for a ported_new entry (a partial one lists what is missing)")
        if not isinstance(ni, list) or not ni:
            errors.append(f"{ts}: node_internal must be a non-empty list")
            continue
        for i, item in enumerate(ni):
            where = f"{ts}: node_internal[{i}]"
            if not isinstance(item, dict):
                errors.append(f"{where} must be an object")
                continue
            for k in ("assertion", "why"):
                if not isinstance(item.get(k), str) or not item[k].strip():
                    errors.append(f"{where} needs a non-empty {k}")
            nt = item.get("node_tests")
            if not isinstance(nt, list) or not nt or not all(isinstance(x, str) and x for x in nt):
                errors.append(f"{where} needs node_tests naming the Node cases whose assertions it is")
            else:
                declared = _node_names(repo, ts, cache)
                for x in nt:
                    if x not in declared:
                        errors.append(f"{where}: node_tests names {x!r}, which {ts} does not declare")
            refs = item.get("pion_refs")
            if not isinstance(refs, list) or not refs:
                errors.append(f"{where} needs pion_refs naming the Pion tests of that implementation")
                continue
            for ref in refs:
                f, t = _parse_pion_ref(ref)
                if not f or not t:
                    errors.append(f"{where}: pion_ref {ref!r} must name file::test")
                    continue
                if ".." in Path(f).parts or f.startswith("/") or not f.startswith("pion/"):
                    errors.append(f"{where}: pion_ref {f} is not a Pion test under pion/")
                    continue
                target = repo / posixpath.normpath(f)
                test_named = target.name.endswith(("_test.pion", ".test.ts", ".test.mjs")) or any(
                    d in ("tests", "test", "e2e", "integration") for d in Path(f).parts[:-1])
                if not target.is_file() or target.suffix not in TEST_SOURCE_EXTS or not test_named:
                    errors.append(f"{where}: pion_ref file {f} does not exist or is no test source")
                    continue
                if t not in _find_declared_test_names(read_text(target), is_ts=target.suffix in (".ts", ".mjs", ".js")):
                    errors.append(f"{where}: {f} declares no test {t!r}")
    return errors


_SHARD = re.compile(r"^(\d+)/(\d+)$")


def _run_refusals(run: Any, *, head: str | None, manifest_digest: str | None, binary_digest: str | None, label: str) -> list[str]:
    if not isinstance(run, dict) or run.get("schema") != RESULTS_SCHEMA:
        return [f"{label}not a {RESULTS_SCHEMA} run (run-node-http-blackbox.mjs --json)"]
    refused: list[str] = []
    if not head or run.get("git_sha") != head:
        refused.append(f"{label}run of tree {run.get('git_sha')!r}, not this one ({head!r})")
    if run.get("git_dirty") is not False:
        refused.append(f"{label}run of a tree with uncommitted changes")
    if not manifest_digest or run.get("manifest_sha256") != manifest_digest:
        refused.append(f"{label}run against another blackbox-suites.json")
    got = run.get("station_binary_sha256")
    if not isinstance(got, str) or not _HEX64.match(got):
        refused.append(f"{label}run names no SHA-256 of its binary")
    elif binary_digest is None:
        refused.append(f"{label}the binary the run names cannot be read to check its SHA-256")
    elif got != binary_digest:
        refused.append(f"{label}binary SHA-256 {got[:12]}… is not the binary's now ({binary_digest[:12]}…)")
    return refused


def verify_blackbox_runs(
    runs: list[Any],
    *,
    head: str | None,
    manifest_digest: str | None,
    binary_digest: str | None,
    entries: list[dict[str, Any]],
    require_all: bool = False,
) -> dict[str, Any]:
    """Which Node tests the runs prove on the real binary (pure: the caller reads the tree, the files and digests).

    One run, or the shards of one (`--shard i/n`, each once, the same n). Every run must be of this tree, manifest and
    binary, or none counts. The gate (`gate.ok`) holds when the runs are accepted and every `ported_new` entry whose
    suite ran is verified; with `require_all`, also when the runs are every shard of an unfiltered run (or one whole
    run) and every `ported_new` entry is verified."""
    ported = [e for e in entries if e.get("status") == "ported_new"]
    refused: list[str] = []
    if not runs:
        refused.append("no run given")
    many = len(runs) > 1
    for i, run in enumerate(runs):
        refused += _run_refusals(run, head=head, manifest_digest=manifest_digest, binary_digest=binary_digest,
                                 label=f"run {i}: " if many else "")
    shards: list[tuple[int, int]] = []
    whole = 0
    if not refused:
        for i, run in enumerate(runs):
            sh = run.get("shard")
            if sh is None:
                whole += 1
                continue
            m = _SHARD.match(str(sh))
            if not m or int(m.group(1)) >= int(m.group(2)):
                refused.append(f"run {i}: shard {sh!r} is not i/n")
                continue
            shards.append((int(m.group(1)), int(m.group(2))))
        if whole and shards:
            refused.append("a whole run and shards given together")
        if whole > 1:
            refused.append("more than one whole run given")
        if len({n for _, n in shards}) > 1:
            refused.append(f"shards of different splits given: {sorted(set(shards))}")
        if len(set(shards)) != len(shards):
            refused.append(f"a shard given twice: {sorted(shards)}")
    if refused:
        return {"accepted": False, "refused": refused, "verified": [], "cases_verified": 0, "node_cases_verified": 0,
                "not_verified": {}, "ported_new": len(ported), "shards": None,
                "gate": {"ok": False, "why": ["the runs are refused"]}}

    by_suite: dict[str, dict[str, Any]] = {}
    twice: list[str] = []
    for run in runs:
        for r in run.get("results") or []:
            if isinstance(r, dict):
                k = posixpath.normpath(str(r.get("suite") or "").replace("\\", "/"))
                if k in by_suite:
                    twice.append(k)
                by_suite[k] = r
    verified: dict[str, tuple[int, int]] = {}
    not_verified: dict[str, str] = {}
    ran_ported_short: list[str] = []
    for e in entries:
        ts = _ts_path(e)
        sf = posixpath.normpath(str(e.get("suite_file") or "").strip())
        if e.get("status") != "ported_new":
            not_verified[ts] = "manifest says partial"
            continue
        r = by_suite.get(sf)
        if r is None:
            # (a Node file split over suites: another of its suites' failing here is the reason, never overwritten)
            not_verified.setdefault(ts, f"{sf} was not in the run")
            continue
        if sf in twice:
            not_verified[ts] = f"{sf} ran in more than one run"
            ran_ported_short.append(ts)
            continue
        if not r.get("ok") or r.get("failed") or r.get("skipped") or r.get("cancelled"):
            not_verified[ts] = f"{sf} failed, skipped or was cancelled in the run"
            ran_ported_short.append(ts)
            continue
        passed = {str(x).strip() for x in r.get("passed") or []}
        skipped = {str(x).strip() for x in r.get("skippedNames") or []}
        names = _cited(e)
        short = [n for n in names if n not in passed or n in skipped]
        if not names or short:
            not_verified[ts] = f"cited cases did not pass: {short}"
            ran_ported_short.append(ts)
            continue
        c, nc = verified.get(ts, (0, 0))
        verified[ts] = (c + len(names), nc + sum(len(v) for v in (e.get("node_cases") or {}).values() if isinstance(v, list)))
    whole = {ts: v for ts, v in verified.items() if ts not in not_verified}
    why: list[str] = [f"{t}: {not_verified[t]}" for t in sorted(set(ran_ported_short))]
    for i, run in enumerate(runs):
        if run.get("ok") is not True or run.get("failed") or run.get("skipped"):
            why.append(f"run {i} ({run.get('shard') or 'whole'}) did not pass whole: ok={run.get('ok')!r} failed={run.get('failed')!r} skipped={run.get('skipped')!r}")
    split = shards[0][1] if shards else None
    ran = [posixpath.normpath(str(r.get("suite") or "").replace("\\", "/")) for run in runs for r in (run.get("results") or []) if isinstance(r, dict)]
    for sf in sorted({x for x in ran if ran.count(x) > 1}):
        why.append(f"{sf} ran in more than one run: the shards are not one split")
    if require_all:
        # The runs together are the suites discovered, each once: none left out, none run that is not among them.
        found_all = [run.get("discovered") for run in runs]
        if any(not isinstance(x, list) for x in found_all):
            why.append("a run names no discovered suites (run-node-http-blackbox.mjs --json from before)")
        else:
            found = {posixpath.normpath(str(x)) for xs in found_all for x in xs}
            if any({posixpath.normpath(str(x)) for x in xs} != found for xs in found_all):
                why.append("the runs discovered different suites: not one tree's split")
            for sf in sorted(found - set(ran)):
                why.append(f"{sf} was discovered but run by no shard")
            for sf in sorted(set(ran) - found):
                why.append(f"{sf} ran but is not among the suites discovered")
    if shards:
        # A shard proves its own share; the shards split `discovered` among them (run-node-http-blackbox.mjs), so an
        # entry whose suite is in none of them is run by no shard.
        if any(not isinstance(run.get("discovered"), list) for run in runs):
            why.append("a shard run names no discovered suites (run-node-http-blackbox.mjs --json from before)")
        else:
            found = {posixpath.normpath(str(x)) for run in runs for x in run["discovered"]}
            for e in ported:
                sf = posixpath.normpath(str(e.get("suite_file") or "").strip())
                if sf not in found:
                    why.append(f"{_ts_path(e)}: {sf} is not among the suites the shards split, so no shard runs it")
    if require_all:
        if any(run.get("filter") for run in runs):
            why.append("a --filter run is not the whole suite set")
        if shards and sorted(i for i, _ in shards) != list(range(split or 0)):
            why.append(f"shards missing of {split}: {sorted(set(range(split or 0)) - {i for i, _ in shards})}")
        missing = sorted({_ts_path(e) for e in ported if _ts_path(e) not in whole})
        if missing:
            why.append(f"{len(missing)} ported_new not verified on the real binary: {missing}")
    return {
        "accepted": True,
        "refused": [],
        "verified": sorted(whole),
        "cases_verified": sum(v[0] for v in whole.values()),
        "node_cases_verified": sum(v[1] for v in whole.values()),
        "not_verified": dict(sorted(not_verified.items())),
        "ported_new": len(ported),
        "shards": {"split": split, "given": sorted(i for i, _ in shards)} if shards else None,
        "gate": {"ok": not why, "why": why},
    }


def verify_blackbox_results(results: Any, **kw: Any) -> dict[str, Any]:
    """One run (`verify_blackbox_runs` of it alone)."""
    return verify_blackbox_runs([results], **kw)


def read_runs(paths: list[str]) -> tuple[list[Any], list[str]]:
    runs: list[Any] = []
    errors: list[str] = []
    for p in paths:
        try:
            runs.append(json.loads(Path(p).read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError) as exc:
            errors.append(f"cannot read {p}: {exc}")
    return runs, errors


SUITES_REL = "pion/station-host/tests/e2e"
RUNNER_REL = "pion/station-host/tests/run-node-http-blackbox.mjs"


def suites_in(repo: Path) -> list[str]:
    """Every black-box suite this tree has, as the runner discovers them (its `blackbox-http-*.test.ts`)."""
    d = repo / SUITES_REL
    return sorted(f"{SUITES_REL}/{p.name}" for p in d.glob("blackbox-http-*.test.ts")) if d.is_dir() else []


def shard_of(repo: Path, suites: list[str], index: int, total: int) -> list[str] | None:
    """What the runner's own split (`selectBlackboxShard`, its partition held by its unit test) gives shard
    `index` of `total`, asked of the runner itself: never a second copy of its weights."""
    # (argv[1] is a placeholder: the runner starts a run when it is imported with its own path there)
    script = ("const [r, i, n, ...s] = process.argv.slice(2);"
              "import(require('node:url').pathToFileURL(r).href).then((m) => process.stdout.write(JSON.stringify(m.selectBlackboxShard(s, { index: +i, total: +n }))));")
    try:
        out = subprocess.run(["node", "-e", script, "split", str((repo / RUNNER_REL).resolve()), str(index), str(total), *suites],
                             capture_output=True, text=True, check=True, timeout=60).stdout
        got = json.loads(out)
        return [str(x) for x in got] if isinstance(got, list) else None
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return None


def check_shard_sets(runs: list[Any], in_tree: list[str], shard_fn: Any, expected: str | None = None) -> list[str]:
    """Each shard's run is its share of every suite this tree has, no other: what it discovered is the tree's suites
    (an unlisted or left-out file fails every shard), what it ran is what the runner's split gives it. A partition run
    shard by shard so is the whole, each suite once, without a job seeing all the shards. `expected` is the shard the
    job was told to run (`--expected-shard`): a run saying another, or none, proves nothing of that one, however true
    of its own (three jobs all running 0/3 would otherwise pass, 1/3 and 2/3 unrun)."""
    why: list[str] = []
    tree = sorted(posixpath.normpath(x) for x in in_tree)
    for i, run in enumerate(runs):
        if expected is not None and (not isinstance(run, dict) or str(run.get("shard")) != expected):
            got = run.get("shard") if isinstance(run, dict) else None
            why.append(f"run {i}: ran shard {got!r}, this job's is {expected!r}")
            continue
        if not isinstance(run, dict) or run.get("shard") is None:
            continue
        found = sorted(posixpath.normpath(str(x)) for x in (run.get("discovered") or []))
        if found != tree:
            why.append(f"run {i}: discovered {len(found)} suites, the tree has {len(tree)}: "
                       f"missing {sorted(set(tree) - set(found))[:5]}, not in the tree {sorted(set(found) - set(tree))[:5]}")
        m = _SHARD.match(str(run.get("shard")))
        if not m:
            continue
        want = shard_fn(tree, int(m.group(1)), int(m.group(2)))
        if want is None:
            why.append(f"run {i}: the runner's split could not be asked for shard {run.get('shard')}")
            continue
        ran = sorted(posixpath.normpath(str(r.get("suite") or "")) for r in (run.get("results") or []) if isinstance(r, dict))
        if ran != sorted(posixpath.normpath(x) for x in want):
            why.append(f"run {i}: shard {run.get('shard')} ran {len(ran)} suites, its share is {len(want)}: "
                       f"missing {sorted(set(want) - set(ran))[:5]}, extra {sorted(set(ran) - set(want))[:5]}")
    return why


def gate_report(repo: Path, results_paths: list[str], binary: str | None, require_all: bool,
                expected_shard: str | None = None) -> dict[str, Any]:
    """`--gate`: the runs alone against this tree (no other part of the audit): seconds, for CI after each shard."""
    entries = manifest_entries(repo)
    runs, errors = read_runs(results_paths)
    if errors:
        return {"accepted": False, "refused": errors, "gate": {"ok": False, "why": errors}}
    bin_path = binary or next((r.get("binary") for r in runs if isinstance(r, dict) and r.get("binary")), None)
    v = verify_blackbox_runs(
        runs,
        head=git_head(repo),
        manifest_digest=sha256_file(repo / BLACKBOX_MANIFEST_REL),
        binary_digest=sha256_file(Path(bin_path)) if bin_path else None,
        entries=entries,
        require_all=require_all,
    )
    v["count"] = len(v["verified"])
    shard_why = check_shard_sets(runs, suites_in(repo), lambda t, i, n: shard_of(repo, t, i, n), expected_shard)
    if not v.get("accepted"):
        shard_why = [w for w in shard_why if "this job's is" in w]
    if shard_why:
        v["gate"]["ok"] = False
        v["gate"]["why"] += shard_why
    v["node_cases_errors"] = validate_node_cases(repo, entries) + validate_node_internal(repo, entries)
    if v["node_cases_errors"]:
        v["gate"]["ok"] = False
        v["gate"]["why"].append(f"{len(v['node_cases_errors'])} node_cases/node_internal errors in blackbox-suites.json")
    return v


def layers(report_b: dict[str, Any], entries: list[dict[str, Any]]) -> dict[str, Any]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for e in entries:
        groups.setdefault(_ts_path(e), []).append(e)
    mstatus = {ts: es[0].get("status") for ts, es in groups.items()}
    unit = conflicts = 0
    conflict_list: list[str] = []
    unit_only = 0
    for r in report_b["tests"]:
        ll = r.get("ledger_layers") or {}
        is_unit = ll.get("base_status") in ("ported_new", "covered_existing") and ll.get("unit_refs", 0) > 0
        r["evidence"] = {"unit_ported": is_unit, "blackbox": mstatus.get(r["path"]), "manifest_conflict": bool(ll.get("manifest_conflict"))}
        unit += is_unit
        if ll.get("manifest_conflict"):
            conflicts += 1
            conflict_list.append(r["path"])
        if is_unit and r["path"] not in mstatus:
            unit_only += 1
    partial = [ts for ts, s in mstatus.items() if s == "partial"]
    ported = [ts for ts, s in mstatus.items() if s == "ported_new"]
    with_internal = [ts for ts in ported if any(e.get("node_internal") for e in groups[ts])]
    return {
        "ported_new_split": {"pure_blackbox": len(ported) - len(with_internal), "blackbox_plus_node_internal": len(with_internal)},
        "node_internal_assertions": sum(len(e.get("node_internal") or []) for ts in with_internal for e in groups[ts]),
        "unit_ported": unit,
        "unit_ported_without_blackbox": unit_only,
        "blackbox_manifest": {"suites": len(entries), "ported_new": len(ported), "partial": len(partial)},
        "manifest_partial_vs_ledger_ported_new": {"count": conflicts, "of_partial": len(partial), "tests": sorted(conflict_list)},
        "missing_assertions": sum(len({m for e in groups[ts] for m in e.get("missing_assertions") or []}) for ts in partial),
        "static_binary_mentions": {k: sum(r.get("sub_status") == k for r in report_b["tests"]) for k in ("already_runs_pion_bin", "covered_in_pion_e2e")},
    }


def evidence_report(repo: Path, report_b: dict[str, Any], results_paths: list[str] | None = None, binary: str | None = None) -> dict[str, Any]:
    entries = manifest_entries(repo)
    out = layers(report_b, entries)
    out["node_cases_errors"] = validate_node_cases(repo, entries)
    out["node_internal_errors"] = validate_node_internal(repo, entries)
    if not results_paths:
        out["real_binary_verified"] = {"count": 0, "why": "no --blackbox-results given: nothing is verified on the real binary"}
        return out
    runs, errors = read_runs(results_paths)
    if errors:
        out["real_binary_verified"] = {"count": 0, "accepted": False, "refused": errors}
        return out
    bin_path = binary or next((r.get("binary") for r in runs if isinstance(r, dict) and r.get("binary")), None)
    v = verify_blackbox_runs(
        runs,
        head=git_head(repo),
        manifest_digest=sha256_file(repo / BLACKBOX_MANIFEST_REL),
        binary_digest=sha256_file(Path(bin_path)) if bin_path else None,
        entries=entries,
    )
    v["count"] = len(v["verified"])
    out["real_binary_verified"] = v
    for r in report_b["tests"]:
        r.setdefault("evidence", {})["real_binary_verified"] = r["path"] in v["verified"]
    return out
