#!/usr/bin/env python3
"""Node -> Pion station parity audit: the one machine-checked account of what the Pion station still lacks.

  A. every station/src/**/*.ts file, and how far the Pion station carries it (from B-F, never from a table alone)
  B. every station/test/*.test.ts, and whether it runs a real Pion binary
  C. every HTTP route, door by door, against the Pion station's own dispatch code
  D. every request between stations and hub frame Node serves, against Pion's dispatch
  E. every MCP tool and parameter
  F. every 501, stub and constant answer in the Pion station's production code

  --json       the whole report (deterministic: the same bytes for the same tree)
  --summary    Markdown (the default)
  --self-test  fixtures and goldens that pin the audit against false "covered" (parity_audit_lib/selftest.py)

The rules of each part are in its module's docstring (parity_audit_lib/)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from parity_audit_lib.common import find_repo_root  # noqa: E402
from parity_audit_lib.mcp import audit_mcp_tools  # noqa: E402
from parity_audit_lib.part_a import audit_station_src  # noqa: E402
from parity_audit_lib.part_b import audit_station_tests  # noqa: E402
from parity_audit_lib.part_c import audit_http_routes  # noqa: E402
from parity_audit_lib.report import format_summary  # noqa: E402
from parity_audit_lib.rpcs import audit_rpcs  # noqa: E402
from parity_audit_lib.selftest import run_self_test  # noqa: E402
from parity_audit_lib.stubs import audit_stubs  # noqa: E402


def run_audit(repo: Path) -> dict:
    b = audit_station_tests(repo)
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
    args = ap.parse_args()
    repo = find_repo_root(args.repo, Path(__file__).resolve())
    report = run_audit(repo)
    if args.self_test:
        return run_self_test(repo, report)
    if args.json:
        sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n")
    else:
        sys.stdout.write(format_summary(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
