#!/usr/bin/env python3
"""Node -> Pion station parity audit: the one machine-checked account of what the Pion station still lacks.

  A. every station/src/**/*.ts file, and how far the Pion station carries it (from B-F, never from a table alone)
  B. every station/test/*.test.ts, and whether it runs a real Pion binary, in three layers of evidence kept apart
     (unit_ported, the black-box manifest, real_binary_verified: parity_audit_lib/evidence.py)
  C. every HTTP route, door by door, against the Pion station's own dispatch code
  D. every request between stations and hub frame Node serves, against Pion's dispatch
  E. every MCP tool and parameter
  F. every 501, stub and constant answer in the Pion station's production code

  --json       the whole report (deterministic: the same bytes for the same tree)
  --summary    Markdown (the default)
  --self-test  fixtures and goldens that pin the audit against false "covered" (parity_audit_lib/selftest.py)
  --blackbox-results <json>...  run-node-http-blackbox.mjs --json runs (one whole run, or the shards of one): what
               they prove on the real binary (B), with --binary <path> naming the binary whose SHA-256 they must carry
               (else the path a run names)
  --gate       with --blackbox-results: only those runs against this tree (seconds), as JSON; exits 1 unless accepted
               and every ported_new entry whose suite ran is verified (and no node_cases error)
  --require-all-ported  with --gate: also every shard there and every ported_new entry verified
  --expected-shard I/N  with --gate: the shard this job was told to run (CI passes $BLACKBOX_SHARD); any other refused
  --node-cases [<ts_file>]  only the black-box manifest's node_cases/node_internal errors (every runnable Node case of
               a ported_new entry named), for one Node test file or all; exits 1 on any
  --gaps       the gaps each part finds, one by one, as parity_audit_lib/gaps_baseline.json lists them (--self-test
               fails on one not listed, or listed and closed)
  --loc        the one count of the stations' lines (parity_audit_lib/loc.py), Markdown or with --json

The rules of each part are in its module's docstring (parity_audit_lib/)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from parity_audit_lib.common import find_repo_root  # noqa: E402
from parity_audit_lib.evidence import evidence_report, gate_report, manifest_entries, validate_node_cases, validate_node_internal  # noqa: E402
from parity_audit_lib.gaps import gap_items  # noqa: E402
from parity_audit_lib.loc import format_loc, loc_report  # noqa: E402
from parity_audit_lib.mcp import audit_mcp_tools  # noqa: E402
from parity_audit_lib.part_a import audit_station_src  # noqa: E402
from parity_audit_lib.part_b import audit_station_tests  # noqa: E402
from parity_audit_lib.part_c import audit_http_routes  # noqa: E402
from parity_audit_lib.report import format_summary  # noqa: E402
from parity_audit_lib.rpcs import audit_rpcs  # noqa: E402
from parity_audit_lib.selftest import run_self_test  # noqa: E402
from parity_audit_lib.stubs import audit_stubs  # noqa: E402


def run_audit(repo: Path, blackbox_results: list[str] | None = None, binary: str | None = None) -> dict:
    b = audit_station_tests(repo)
    b["evidence"] = evidence_report(repo, b, blackbox_results, binary)
    c = audit_http_routes(repo)
    d = audit_rpcs(repo)
    e = audit_mcp_tools(repo)
    f = audit_stubs(repo)
    a = audit_station_src(repo, c, d, e, f)
    return {
        "part_a_station_src": a,
        "part_b_station_tests": b,
        "part_c_http_routes": c,
        "part_d_peer_and_hub_rpcs": d,
        "part_e_mcp_tools": e,
        "part_f_stubs_and_501": f,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Node -> Pion station parity audit")
    ap.add_argument("--repo", help="the monoid repository's root (found from this file when not given)")
    ap.add_argument("--json", action="store_true", help="print the whole report as JSON")
    ap.add_argument("--summary", action="store_true", help="print a Markdown summary (the default)")
    ap.add_argument("--self-test", action="store_true", help="run the audit's fixtures and goldens")
    ap.add_argument("--blackbox-results", nargs="+", metavar="JSON",
                    help="run-node-http-blackbox.mjs --json runs (one whole run or its shards) to verify on the real binary")
    ap.add_argument("--gate", action="store_true", help="check only the --blackbox-results runs, as JSON; exit 1 if they fall short")
    ap.add_argument("--require-all-ported", action="store_true", help="with --gate: every shard given and every ported_new verified")
    ap.add_argument("--binary", help="the stillfail-station-pion the run must have run (its SHA-256)")
    ap.add_argument("--expected-shard", metavar="I/N", help="with --gate: the shard this job was told to run; a run saying another or none is refused")
    ap.add_argument("--node-cases", nargs="?", const="", default=None, metavar="TS_FILE",
                    help="check the black-box manifest's node_cases/node_internal (alone), for one station/test file or all")
    ap.add_argument("--gaps", action="store_true", help="print each part's gaps, as the kept list names them")
    ap.add_argument("--loc", action="store_true", help="count the stations' lines of code (alone)")
    args = ap.parse_args()
    repo = find_repo_root(args.repo, Path(__file__).resolve())
    if args.gate or args.require_all_ported:
        if not args.blackbox_results:
            ap.error("--gate needs --blackbox-results")
        rep = gate_report(repo, args.blackbox_results, args.binary, args.require_all_ported, args.expected_shard)
        sys.stdout.write(json.dumps(rep, indent=2, ensure_ascii=False, sort_keys=True) + "\n")
        return 0 if rep["gate"]["ok"] else 1
    if args.node_cases is not None:
        entries = manifest_entries(repo)
        errs = validate_node_cases(repo, entries) + validate_node_internal(repo, entries)
        want = args.node_cases.strip()
        if want:
            want = want if want.startswith("station/test/") else f"station/test/{want}"
            errs = [x for x in errs if x.startswith(want + ":")]
        sys.stdout.write("".join(x + "\n" for x in errs) or "node_cases ok\n")
        return 1 if errs else 0
    if args.loc:
        rep = loc_report(repo)
        sys.stdout.write(json.dumps(rep, indent=2, sort_keys=True) + "\n" if args.json else format_loc(rep))
        return 0
    report = run_audit(repo, args.blackbox_results, args.binary)
    if args.self_test:
        return run_self_test(repo, report)
    if args.gaps:
        sys.stdout.write(json.dumps(gap_items(report), indent=2, ensure_ascii=False) + "\n")
        return 0
    if args.json:
        sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n")
    else:
        sys.stdout.write(format_summary(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
