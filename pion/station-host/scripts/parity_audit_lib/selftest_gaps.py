"""`--self-test` for the kept list of gaps (gaps.py): a gap not listed fails, one closed but listed fails, and this
repository's gaps are its list's; and part R, rows_parity's kept list said whole (rows_kept.py)."""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

from . import gaps, rows_kept


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def _report() -> dict[str, Any]:
    return {
        "part_a_station_src": {"files": [{"path": "station/src/a.ts", "status": "covered"}, {"path": "station/src/b.ts", "status": "partial_or_stub"},
                                         {"path": "station/src/c.ts", "status": "node_only_bootstrap"}]},
        "part_b_station_tests": {"tests": [{"path": "station/test/x.test.ts", "burndown_bucket": "ported_new", "evidence": {"blackbox": "ported_new"}},
                                           {"path": "station/test/y.test.ts", "burndown_bucket": "unmapped"}]},
        "part_c_http_routes": {"routes": [{"canonical": "GET /a", "door": "member", "status": "covered"}]},
        "part_d_peer_and_hub_rpcs": {"rpcs": [{"kind": "peer_rpc", "method": "a.b", "status": "covered"},
                                              {"kind": "hub_frame_in", "method": "client.wake", "status": "other_role"}]},
        "part_e_mcp_tools": {"tools": [{"name": "chat_post", "status": "covered", "ignored_params": []}]},
        "part_f_stubs_and_501": {"findings": [{"file": "pion/x.pion", "kind": "http_501", "line": 3, "snippet": 'said(501,  "no")', "tier": "stub"},
                                              {"file": "pion/y.pion", "kind": "http_503_stub", "line": 9, "snippet": "x", "tier": "runtime_guard"}]},
    }


def fixtures(failures: list[str]) -> int:
    rep = _report()
    now = gaps.gap_items(rep)
    _check(now == {"A": ["station/src/b.ts"], "B": ["unmapped station/test/y.test.ts"], "M": [], "C": [], "D": [], "E": [], "F": ['pion/x.pion http_501 said(501, "no")']},
           f"gaps are named one by one, a runtime guard and another role's frames none: {now}", failures)
    kept = {p: {i: "since the list began" for i in now[p]} for p in gaps.PARTS}
    _check(gaps.check_gaps(now, kept) == [], "the gaps of a tree are its list's", failures)
    worse = copy.deepcopy(rep)
    worse["part_c_http_routes"]["routes"].append({"canonical": "GET /pool/hosts", "door": "member", "status": "missing"})
    worse["part_b_station_tests"]["tests"].append({"path": "station/test/share-pool.test.ts", "burndown_bucket": "unmapped"})
    worse["part_f_stubs_and_501"]["findings"][0]["line"] = 40
    errs = gaps.check_gaps(gaps.gap_items(worse), kept)
    _check(len(errs) == 2 and any("GET /pool/hosts (member): missing" in e for e in errs) and any("unmapped station/test/share-pool.test.ts" in e for e in errs),
           f"a new missing route and a new unmapped test fail, a finding moved to another line does not: {errs}", failures)
    worse["part_e_mcp_tools"]["tools"][0]["ignored_params"] = ["thread"]
    _check(any("chat_post ignores thread" in e for e in gaps.check_gaps(gaps.gap_items(worse), kept)), "a tool's ignored parameter is a gap", failures)
    down = copy.deepcopy(rep)
    down["part_b_station_tests"]["tests"][0].update(burndown_bucket="partial", evidence={"blackbox": "partial"})
    derrs = gaps.check_gaps(gaps.gap_items(down), kept)
    _check(len(derrs) == 2 and any("part B: new gap 'partial station/test/x.test.ts'" in e for e in derrs)
           and any("part M: new gap 'station/test/x.test.ts'" in e for e in derrs),
           f"a test stepping down to partial, in the burndown and in the black-box manifest, is a new gap each: {derrs}", failures)
    closed = copy.deepcopy(rep)
    closed["part_a_station_src"]["files"][1]["status"] = "covered"
    _check(gaps.check_gaps(gaps.gap_items(closed), kept) == ["part A: 'station/src/b.ts' is closed: take it out of " + gaps.BASELINE_REL],
           "a gap closed but still listed fails until it is taken out", failures)
    unsaid = {**kept, "A": {"station/src/b.ts": " "}}
    _check(any("says not where it came from" in e for e in gaps.check_gaps(now, unsaid)), "a listed gap says where it came from", failures)
    _check(gaps.check_gaps(now, {"A": {}}) != [], "a list missing a part is refused", failures)
    return 8 + rows_fixtures(failures)


def rows_fixtures(failures: list[str]) -> int:
    good = {
        "derived": {"usage_15m": {"by": "the usage counter", "why": "its own step", "done": "none"}},
        "forms": {"side-by-side": {
            "differences": {"sessions.ws: differs": {"why": "why, tier 3", "rows": 1}, "entries.text [app]: differs": {"why": "why", "rows": 2}},
            "derivedExplained": {"usage_15m.scope: differs": "sessions.ws: differs", "usage_15m [app]: row only in node": "entries.text [app]: differs"},
            "derivedUnexplained": {"usage_15m.calls: differs": "the counter's step"},
        }},
    }
    _check(rows_kept.check_rows_kept(good) == [], "part R: a kept list every entry of which says why", failures)
    bad = copy.deepcopy(good)
    bad["derived"]["usage_15m"]["done"] = ""
    form = bad["forms"]["side-by-side"]
    form["differences"]["turns.kind: differs"] = {"why": " ", "rows": 1}
    form["differences"]["turns.id [app]: differs"] = {"why": "why", "rows": 0}
    form["derivedExplained"]["usage_15m.output: differs"] = "turns: row only in node"
    form["derivedExplained"]["host_15m.cpu: differs"] = "sessions.ws: differs"
    form["differences"]["usage_15m [app]: row only in pion"] = {"why": "a derived table's", "rows": 1}
    errs = rows_kept.check_rows_kept(bad)
    _check(len(errs) == 6, f"part R: a derived table and a difference saying not why, one saying not how many times, an explanation by what is not held, one of no derived table, a derived one held: {errs}", failures)
    _check(rows_kept.check_rows_kept({"derived": {}, "forms": {}}) != [], "part R: a list with no form is refused", failures)
    return 3


def goldens(repo: Path, report: dict[str, Any], failures: list[str]) -> int:
    errs = gaps.check_gaps(gaps.gap_items(report), gaps.read_baseline(repo))
    _check(errs == [], "the parity gaps are the kept list's (" + gaps.BASELINE_REL + "): " + "; ".join(errs), failures)
    rerrs = rows_kept.check_rows_kept(rows_kept.read_rows_kept(repo))
    _check(rerrs == [], "part R: rows_parity's kept list says why for every entry (" + rows_kept.BASELINE_REL + "): " + "; ".join(rerrs), failures)
    return 2
