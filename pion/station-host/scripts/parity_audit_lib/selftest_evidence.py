"""`--self-test` for Part B's layers of evidence (evidence.py) and `--loc` (loc.py): a run that is not this tree's,
a wrong digest, a skip, a `partial` entry or a suite only named never becomes `real_binary_verified`; a ledger's
`ported_new` the manifest calls `partial` is counted; the line count is the rule's."""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from . import evidence, loc
from .common import read_text

SUITE = "pion/station-host/tests/e2e/blackbox-http-demo.test.ts"
H = "a" * 64
B = "b" * 64


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def _run(**over: Any) -> dict[str, Any]:
    run: dict[str, Any] = {
        "schema": evidence.RESULTS_SCHEMA, "git_sha": "c0ffee", "git_dirty": False, "manifest_sha256": H,
        "station_binary_sha256": B,
        "results": [{"suite": SUITE, "ok": True, "passed": ["bb: one", "bb: two"], "failed": [], "skipped": 0,
                     "skippedNames": [], "cancelled": 0}],
    }
    run.update(over)
    return run


def fixtures(failures: list[str]) -> int:
    entries = [
        {"ts_file": "station/test/full.test.ts", "suite_file": SUITE, "status": "ported_new", "test_names": ["bb: one", "bb: two"],
         "node_cases": {"bb: one": ["a"], "bb: two": ["b"]}},
        {"ts_file": "station/test/part.test.ts", "suite_file": SUITE, "status": "partial", "test_names": ["bb: one"], "missing_assertions": ["x"]},
        {"ts_file": "station/test/gone.test.ts", "suite_file": "pion/station-host/tests/e2e/blackbox-http-gone.test.ts",
         "status": "ported_new", "test_names": ["bb: g"]},
    ]
    v = lambda run, **kw: evidence.verify_blackbox_results(  # noqa: E731
        run, head=kw.get("head", "c0ffee"), manifest_digest=kw.get("manifest", H), binary_digest=kw.get("binary", B), entries=entries)

    ok = v(_run())
    _check(ok["accepted"] and ok["verified"] == ["station/test/full.test.ts"] and ok["cases_verified"] == 2 and ok["node_cases_verified"] == 2,
           f"a run of this tree, manifest and binary verifies its ported_new entry: {ok}", failures)
    _check(ok["not_verified"].get("station/test/part.test.ts") == "manifest says partial",
           f"a partial entry is never verified, however its cases pass: {ok}", failures)
    _check("not in the run" in ok["not_verified"].get("station/test/gone.test.ts", ""),
           f"a suite the run did not run (only named) is not verified: {ok}", failures)
    for label, got in (
        ("stale tree", v(_run(), head="beef")),
        ("dirty tree", v(_run(git_dirty=True))),
        ("dirty unknown", v(_run(git_dirty=None))),
        ("other manifest", v(_run(), manifest="c" * 64)),
        ("wrong binary digest", v(_run(), binary="d" * 64)),
        ("unreadable binary", v(_run(), binary=None)),
        ("no digest", v(_run(station_binary_sha256=None))),
        ("old schema", v({k: x for k, x in _run().items() if k != "schema"})),
    ):
        _check(not got["accepted"] and got["verified"] == [] and got["refused"], f"{label} refuses the whole run: {got}", failures)
    skipped = _run(results=[{"suite": SUITE, "ok": False, "passed": ["bb: one"], "failed": [], "skipped": 1, "skippedNames": ["bb: two"], "cancelled": 0}])
    _check(v(skipped)["verified"] == [], "a skipped cited case is never verified", failures)
    lying = _run(results=[{"suite": SUITE, "ok": True, "passed": ["bb: one", "bb: two"], "failed": [], "skipped": 0, "skippedNames": ["bb: two"], "cancelled": 0}])
    _check(v(lying)["verified"] == [], "a case both passed and skipped is never verified", failures)
    failed = _run(results=[{"suite": SUITE, "ok": False, "passed": ["bb: one", "bb: two"], "failed": ["bb: three"], "skipped": 0, "cancelled": 0}])
    _check(v(failed)["verified"] == [], "a suite with a failed case verifies nothing", failures)
    # One Node file over two suites, one failing in this shard and the other another shard's: the failure is what it says.
    halves = [entries[0], {**entries[0], "suite_file": "pion/station-host/tests/e2e/blackbox-http-later.test.ts"}]
    split_fail = evidence.verify_blackbox_results(failed, head="c0ffee", manifest_digest=H, binary_digest=B, entries=halves)
    _check("failed" in split_fail["not_verified"].get("station/test/full.test.ts", ""),
           f"a failed half's reason is not overwritten by its other half not run here: {split_fail}", failures)
    short = _run(results=[{"suite": SUITE, "ok": True, "passed": ["bb: one"], "failed": [], "skipped": 0, "cancelled": 0}])
    _check(v(short)["verified"] == [], "an entry whose every cited case did not pass is not verified", failures)
    # A Node test file cited by two suite files: verified once both ran and passed, never on one half.
    TWO = "pion/station-host/tests/e2e/blackbox-http-demo-two.test.ts"
    entries.append({"ts_file": "station/test/full.test.ts", "suite_file": TWO, "status": "ported_new", "test_names": ["bb: three"]})
    halves = _run(results=[*_run()["results"], {"suite": TWO, "ok": True, "passed": ["bb: three"], "failed": [], "skipped": 0, "cancelled": 0}])
    _check(v(halves)["verified"] == ["station/test/full.test.ts"] and v(halves)["cases_verified"] == 3,
           f"a Node test file split over two suites is verified once both pass: {v(halves)}", failures)
    _check(v(_run())["verified"] == [] and "not in the run" in v(_run())["not_verified"]["station/test/full.test.ts"],
           f"one half of a split Node test file verifies nothing: {v(_run())}", failures)
    entries.pop()
    n = 18

    # Shards of one run, read as one: each of this tree, manifest and binary, each once; the gate's two strengths.
    SUITE2 = "pion/station-host/tests/e2e/blackbox-http-gone.test.ts"
    found = [SUITE, SUITE2]
    s0 = _run(shard="0/2", ok=True, failed=0, skipped=0, discovered=found)
    s1 = _run(shard="1/2", ok=True, failed=0, skipped=0, discovered=found,
              results=[{"suite": SUITE2, "ok": True, "passed": ["bb: g"], "failed": [], "skipped": 0, "skippedNames": [], "cancelled": 0}])
    vr = lambda runs, **kw: evidence.verify_blackbox_runs(  # noqa: E731
        runs, head="c0ffee", manifest_digest=H, binary_digest=B, entries=entries, require_all=kw.get("all", False))
    both = vr([s0, s1], all=True)
    _check(both["accepted"] and both["verified"] == ["station/test/full.test.ts", "station/test/gone.test.ts"] and both["gate"]["ok"]
           and both["shards"] == {"split": 2, "given": [0, 1]}, f"every shard together verifies every ported_new entry: {both}", failures)
    one = vr([s0])
    _check(one["accepted"] and one["gate"]["ok"] and "not in the run" in one["not_verified"]["station/test/gone.test.ts"],
           f"one shard alone passes the gate for what it ran: {one}", failures)
    one_all = vr([s0], all=True)
    _check(not one_all["gate"]["ok"] and any("shards missing of 2: [1]" in w for w in one_all["gate"]["why"])
           and any("ported_new not verified" in w for w in one_all["gate"]["why"]),
           f"--require-all-ported fails on a missing shard and its unverified entries: {one_all}", failures)
    for label, runs in (
        ("a shard twice", [s0, s0]),
        ("shards of different splits", [s0, _run(shard="1/3")]),
        ("a whole run beside shards", [s0, _run()]),
        ("a bad shard", [_run(shard="2/2")]),
        ("one shard of another tree", [s0, {**s1, "git_sha": "beef"}]),
        ("one shard of another binary", [s0, {**s1, "station_binary_sha256": "d" * 64}]),
        ("one shard dirty", [s0, {**s1, "git_dirty": True}]),
        ("no run", []),
    ):
        got = vr(runs, all=True)
        _check(not got["accepted"] and not got["gate"]["ok"] and got["verified"] == [], f"{label} refuses the runs: {got}", failures)
    bad_case = vr([s0, {**s1, "results": [{"suite": SUITE2, "ok": False, "passed": [], "failed": ["bb: g"], "skipped": 0, "cancelled": 0}],
                         "ok": False, "failed": 1}])
    _check(bad_case["accepted"] and not bad_case["gate"]["ok"] and any("gone.test.ts" in w for w in bad_case["gate"]["why"]),
           f"a ported_new entry whose suite ran and failed fails the gate: {bad_case}", failures)
    lost = vr([{**s0, "discovered": [SUITE]}])
    _check(not lost["gate"]["ok"] and any("gone.test.ts is not among the suites the shards split" in w for w in lost["gate"]["why"]),
           f"a ported_new entry whose suite no shard runs fails a shard's gate: {lost}", failures)
    old = vr([{k: x for k, x in s0.items() if k != "discovered"}])
    _check(not old["gate"]["ok"] and any("names no discovered suites" in w for w in old["gate"]["why"]),
           f"a shard run naming no discovered suites fails the gate: {old}", failures)
    left_out = vr([s0, {**s1, "discovered": found + ["pion/station-host/tests/e2e/blackbox-http-extra.test.ts"],
                         }], all=True)
    _check(not left_out["gate"]["ok"] and any("discovered but run by no shard" in w for w in left_out["gate"]["why"]),
           f"--require-all-ported fails on a suite no shard ran: {left_out}", failures)
    found3 = found + ["pion/station-host/tests/e2e/blackbox-http-extra.test.ts"]
    twice_run = vr([{**s0, "discovered": found3, "results": s0["results"] + s1["results"]}, {**s1, "discovered": found3}], all=True)
    _check(not twice_run["gate"]["ok"] and any("ran in more than one run" in w for w in twice_run["gate"]["why"]),
           f"a suite run in two shards fails: {twice_run}", failures)
    stray = vr([s0, {**s1, "results": s1["results"] + [{"suite": "pion/station-host/tests/e2e/blackbox-http-stray.test.ts", "ok": True,
                                                           "passed": ["x"], "failed": [], "skipped": 0, "skippedNames": [], "cancelled": 0}]}], all=True)
    _check(not stray["gate"]["ok"] and any("is not among the suites discovered" in w for w in stray["gate"]["why"]),
           f"a suite run that was not discovered fails: {stray}", failures)
    n += 3
    # Shard by shard: each discovered the tree's suites and ran the split's share of them.
    split2 = lambda t, i, n: [x for k, x in enumerate(sorted(t)) if k % n == i]  # noqa: E731
    tree = sorted(found)
    good = [{**s0, "results": [{"suite": x} for x in split2(tree, 0, 2)]}, {**s1, "results": [{"suite": x} for x in split2(tree, 1, 2)]}]
    _check(evidence.check_shard_sets(good, tree, split2) == [], "each shard's share of the tree's suites passes", failures)
    unlisted = tree + ["pion/station-host/tests/e2e/blackbox-http-unlisted.test.ts"]
    both_miss = evidence.check_shard_sets(good, unlisted, split2)
    _check(len(both_miss) >= 2 and all("blackbox-http-unlisted.test.ts" in w for w in both_miss[:2]),
           f"a suite of the tree both shards left undiscovered fails both: {both_miss}", failures)
    short = [{**s0, "results": []}, good[1]]
    _check(any("its share is" in w for w in evidence.check_shard_sets(short, tree, split2)), "a shard running less than its share fails", failures)
    _check(any("could not be asked" in w for w in evidence.check_shard_sets(good, tree, lambda t, i, n: None)),
           "a split that cannot be asked fails, never passes", failures)
    # The job's own shard (`--expected-shard`): a true run of another shard, or one naming none, proves nothing of it.
    own = str(good[0]["shard"])
    _check(evidence.check_shard_sets([good[0]], tree, split2, expected=own) == [], "a run of the job's own shard passes", failures)
    wrong = evidence.check_shard_sets([good[0]], tree, split2, expected=str(good[1]["shard"]))
    _check(any("this job's is" in w for w in wrong), f"a true run of another shard fails the job's: {wrong}", failures)
    unnamed = evidence.check_shard_sets([{k: v for k, v in good[0].items() if k != "shard"}], tree, split2, expected=own)
    _check(any("this job's is" in w for w in unnamed), f"a run naming no shard fails a job told one: {unnamed}", failures)
    n += 7
    filtered = vr([_run(filter="demo")], all=True)
    _check(not filtered["gate"]["ok"] and any("--filter" in w for w in filtered["gate"]["why"]),
           f"--require-all-ported refuses a --filter run: {filtered}", failures)
    n += 15

    # Layers: a ledger's ported_new the manifest calls partial is counted, listed and partial.
    rep_b = {"tests": [
        {"path": "station/test/full.test.ts", "sub_status": "covered_in_pion_e2e", "ledger_layers": {"base_status": "ported_new", "unit_refs": 2}},
        {"path": "station/test/part.test.ts", "sub_status": "covered_in_pion_e2e",
         "ledger_layers": {"base_status": "ported_new", "unit_refs": 1, "manifest_conflict": True}},
        {"path": "station/test/unit.test.ts", "sub_status": "needs_pion_port", "ledger_layers": {"base_status": "ported_new", "unit_refs": 1}},
        {"path": "station/test/none.test.ts", "sub_status": "needs_pion_port", "ledger_layers": {"base_status": "ported_new", "unit_refs": 0}},
    ]}
    lay = evidence.layers(rep_b, entries)
    _check(lay["unit_ported"] == 3 and lay["unit_ported_without_blackbox"] == 1
           and lay["manifest_partial_vs_ledger_ported_new"] == {"count": 1, "of_partial": 1, "tests": ["station/test/part.test.ts"]}
           and lay["missing_assertions"] == 1 and lay["static_binary_mentions"]["covered_in_pion_e2e"] == 2,
           f"layers count unit_ported, the manifest and conflicts apart: {lay}", failures)
    _check(rep_b["tests"][3]["evidence"]["unit_ported"] is False, "a ported_new ledger citing no Pion test is not unit_ported", failures)
    n += 2

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        (tmp / "station" / "test").mkdir(parents=True)
        (tmp / "station" / "test" / "full.test.ts").write_text(
            'test("a", () => {});\ntest("b", () => {});\ntest.skip("s", () => {});\nit("c", { skip: true }, () => {});\n', encoding="utf-8")
        errs = evidence.validate_node_cases(tmp, [
            {**entries[0], "node_cases": {"bb: one": ["a", "c"], "bb: two": ["b"], "bb: nope": ["a"]}},
        ])
        _check(any("'c'" in e for e in errs) and any("bb: nope" in e for e in errs) and len(errs) == 2,
               f"node_cases names only cited cases and declared Node cases: {errs}", failures)
        _check(evidence.validate_node_cases(tmp, [entries[0]]) == [], "valid node_cases pass (skipped Node cases need no name)", failures)
        # A ported_new entry names every runnable Node case: none missing, none left out, every cited case mapped.
        no_nc = evidence.validate_node_cases(tmp, [{k: x for k, x in entries[0].items() if k != "node_cases"}])
        _check(any("needs node_cases" in e for e in no_nc) and any("Node case 'a'" in e for e in no_nc) and any("Node case 'b'" in e for e in no_nc),
               f"a ported_new entry without node_cases fails and lists each Node case: {no_nc}", failures)
        one_short = evidence.validate_node_cases(tmp, [{**entries[0], "node_cases": {"bb: one": ["a"], "bb: two": ["a"]}}])
        _check(one_short == ["station/test/full.test.ts: Node case 'b' is named by no cited case's node_cases and no node_internal node_tests"],
               f"a ported_new entry leaving one Node case unnamed fails on that case alone: {one_short}", failures)
        excused = evidence.validate_node_cases(tmp, [{**entries[0], "accepted_differences": ["words differ"]}])
        _check(excused == ["station/test/full.test.ts: 'accepted_differences' is no field of a manifest entry (only " + str(sorted(evidence.ENTRY_KEYS)) + ")"],
               f"an entry's field the audit does not read (an excuse it gives itself) fails: {excused}", failures)
        n += 1
        unmapped = evidence.validate_node_cases(tmp, [{**entries[0], "node_cases": {"bb: one": ["a", "b"]}}])
        _check(any("cited case 'bb: two' stands for no Node case" in e for e in unmapped),
               f"a cited case standing for no Node case fails: {unmapped}", failures)
        _check(evidence.validate_node_cases(tmp, [{**entries[1], "ts_file": "full.test.ts", "node_cases": {"bb: one": ["a"]}}]) == [],
               "a partial entry need not name every Node case", failures)
        # A Node test file split over several suites (one entry a suite file): its cases are named by them together.
        half_a = {**entries[0], "test_names": ["bb: one"], "node_cases": {"bb: one": ["a"]}}
        half_b = {**entries[0], "suite_file": SUITE.replace(".test.ts", "-b.test.ts"), "test_names": ["bb: two"], "node_cases": {"bb: two": ["b"]}}
        _check(evidence.validate_node_cases(tmp, [half_a, half_b]) == [],
               "the entries of one Node test file name its cases together", failures)
        _check(evidence.validate_node_cases(tmp, [half_a, {**half_b, "node_cases": {"bb: two": ["a"]}}])
               == ["station/test/full.test.ts: Node case 'b' is named by no cited case's node_cases and no node_internal node_tests"],
               "a Node case none of the file's entries names fails, once", failures)
        n += 7

        # node_internal: only on ported_new, each item's assertion and why said, its pion_refs real Pion tests.
        (tmp / "pion" / "pkg" / "src").mkdir(parents=True)
        (tmp / "pion" / "pkg" / "src" / "plan_test.pion").write_text('test "the read uses its index" { () }\n', encoding="utf-8")
        (tmp / "pion" / "pkg" / "src" / "plan.pion").write_text('fn f() -> Unit { () }\n', encoding="utf-8")
        good = {"assertion": "EXPLAIN QUERY PLAN uses an index", "why": "a query plan is Node's own SQL",
                "node_tests": ["b"], "pion_refs": ["pion/pkg/src/plan_test.pion::the read uses its index"]}
        ok_entry = {**entries[0], "node_internal": [good]}
        _check(evidence.validate_node_internal(tmp, [ok_entry]) == [], "a node_internal citing a real Pion test passes", failures)
        by_internal = {**entries[0], "node_cases": {"bb: one": ["a"], "bb: two": ["a"]}, "node_internal": [good]}
        _check(evidence.validate_node_cases(tmp, [by_internal]) == [],
               "a Node case a node_internal item names (node_tests) needs no black-box case", failures)
        n += 1
        bad = evidence.validate_node_internal(tmp, [
            {**entries[1], "node_internal": [good]},
            {**entries[0], "node_internal": []},
            {**entries[0], "node_internal": [{**good, "pion_refs": []}]},
            {**entries[0], "node_internal": [{**good, "why": " "}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/plan_test.pion::no such test"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/missing_test.pion::x"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/plan.pion::x"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["station/test/full.test.ts::a"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/plan_test.pion"]}]},
            {**entries[0], "node_internal": [{k: x for k, x in good.items() if k != "node_tests"}]},
            {**entries[0], "node_internal": [{**good, "node_tests": ["not declared"]}]},
        ])
        for want in ("needs node_tests", "node_tests names 'not declared'", "only for a ported_new", "non-empty list", "needs pion_refs", "non-empty why", "declares no test 'no such test'",
                     "missing_test.pion does not exist", "plan.pion does not exist or is no test source", "not a Pion test", "must name file::test"):
            _check(any(want in e for e in bad), f"node_internal refuses ({want}): {bad}", failures)
        lay2 = evidence.layers({"tests": []}, [ok_entry, entries[1], entries[2]])
        _check(lay2["ported_new_split"] == {"pure_blackbox": 1, "blackbox_plus_node_internal": 1} and lay2["node_internal_assertions"] == 1,
               f"ported_new is counted pure_blackbox and blackbox_plus_node_internal apart: {lay2}", failures)
        n += 13

        # --loc: tracked files only, .pion/.ts only, prod vs test, the three groups apart, > 800-line prod files.
        files = {
            "station/src/a.ts": "x\n" * 801, "station/src/a.test.ts": "t\n" * 3, "station/test/b.test.ts": "t\n" * 4,
            "station/src/notes.md": "m\n" * 9, "pion/station/packages/p/src/p.pion": "p\n" * 5 + "last",
            "pion/station/packages/p/src/p_test.pion": "t\n" * 2, "pion/station-main/packages/q/src/q.pion": "q\n" * 7,
            "pion/station-host/host_x/src/x.pion": "h\n" * 900, "pion/station-host/tests/e2e/y.test.ts": "e\n" * 6,
            "pion/station-host/tests/helper.mjs": "z\n" * 5,
        }
        for rel_p, body in files.items():
            fp = tmp / rel_p
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_text(body, encoding="utf-8")
        (tmp / "pion" / "station-main" / "untracked.pion").write_text("u\n" * 50, encoding="utf-8")
        clean_env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")}
        subprocess.run(["git", "init", "-q", str(tmp)], check=True, env=clean_env)
        subprocess.run(["git", "-C", str(tmp), "add", *files.keys()], check=True, env=clean_env)
        rep = loc.loc_report(tmp)["groups"]
        _check(rep["node_only"]["prod"] == {"files": 1, "lines": 801} and rep["node_only"]["test"] == {"files": 2, "lines": 7}
               and rep["node_only"]["big_prod"]["files"] == 1 and rep["node_only"]["big_prod"]["pct_of_prod_files"] == 100.0,
               f"--loc node_only: station/src prod, tests apart, > 800 listed: {rep['node_only']}", failures)
        _check(rep["shared"]["prod"] == {"files": 1, "lines": 6} and rep["shared"]["test"] == {"files": 1, "lines": 2},
               f"--loc shared is pion/station alone, a last line without newline counted: {rep['shared']}", failures)
        _check(rep["pion_only"]["prod"] == {"files": 2, "lines": 907} and rep["pion_only"]["test"] == {"files": 1, "lines": 6}
               and [x["file"] for x in rep["pion_only"]["big_prod_files"]] == ["pion/station-host/host_x/src/x.pion"],
               f"--loc pion_only: tracked .pion/.ts only (no .md, .mjs, untracked): {rep['pion_only']}", failures)
        n += 3
    return n


def goldens(repo: Path, report: dict[str, Any], failures: list[str]) -> int:
    ev = report["part_b_station_tests"]["evidence"]
    entries = evidence.manifest_entries(repo)
    rows = {r["path"]: r for r in report["part_b_station_tests"]["tests"]}
    want = sorted({evidence._ts_path(e) for e in entries if e.get("status") == "partial"
                  and (rows.get(evidence._ts_path(e), {}).get("ledger_layers") or {}).get("base_status") == "ported_new"})
    _check(ev["manifest_partial_vs_ledger_ported_new"]["tests"] == want,
           f"every manifest partial over a ledger's ported_new is counted: {ev['manifest_partial_vs_ledger_ported_new']} vs {want}", failures)
    _check(all(rows[t]["burndown_bucket"] == "partial" for t in want if t in rows), "conflicted tests are partial in the burndown", failures)
    _check(ev["node_cases_errors"] == [], f"blackbox-suites.json node_cases: {ev['node_cases_errors']}", failures)
    _check(ev["node_internal_errors"] == [], f"blackbox-suites.json node_internal: {ev['node_internal_errors']}", failures)
    # CI proves the whole on the real binary shard by shard: every shard of one split runs, each writes its run
    # (--json <path>) and passes --gate against the binary it built.
    wf_path = repo / ".github" / "workflows" / "pion-station-main.yml"
    wf = read_text(wf_path) if wf_path.is_file() else ""
    split = sorted({(int(i), int(m)) for i, m in re.findall(r'blackbox_shard:\s*"(\d+)/(\d+)"', wf)})
    ns = {m for _, m in split}
    _check(len(ns) == 1 and sorted(i for i, _ in split) == list(range(next(iter(ns)))),
           f"pion-station-main.yml runs every black-box shard of one split: {split}", failures)
    _check('--json "$RUNNER_TEMP/blackbox-results.json"' in wf
           and re.search(r"parity_audit\.py --gate --blackbox-results \"\$RUNNER_TEMP/blackbox-results\.json\"\s*\\?\s*--binary \"\$host_bin\"", wf),
           "pion-station-main.yml's black-box shards keep their run and pass parity_audit.py --gate on their binary", failures)
    return 6


