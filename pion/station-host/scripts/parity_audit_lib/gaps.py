"""The gaps the audit finds, held to a kept list that only shrinks (`gaps_baseline.json`, checked by `--self-test`).

Each part's gaps are named one by one, never counted: Part A a `station/src` file `partial_or_stub`, Part B a
`station/test` file `unmapped` or `partial` in the burndown, Part M one the black-box manifest calls `partial` (so a
step down from `ported_new` is a new gap too), Part C a route not `covered` (missing, a 501), Part D a request not
`covered` (another role's frames aside), Part E a tool not `covered` and a parameter it ignores, Part F a `stub` or
`needs_review` finding (by file, kind and what it says, never by line). One that is not in the list fails the
self-test: a change that opens a gap writes it into the list itself, with where it came from, for its review to see.
One in the list that is gone fails it too, so the list is taken down as gaps close and never keeps room for a new one.
`--gaps` prints the gaps as the list says them."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

BASELINE_REL = "pion/station-host/scripts/parity_audit_lib/gaps_baseline.json"
PARTS = ("A", "B", "M", "C", "D", "E", "F")


def gap_items(report: dict[str, Any]) -> dict[str, list[str]]:
    a = report["part_a_station_src"]["files"]
    b = report["part_b_station_tests"]["tests"]
    c = report["part_c_http_routes"]["routes"]
    d = report["part_d_peer_and_hub_rpcs"]["rpcs"]
    e = report["part_e_mcp_tools"]["tools"]
    f = report["part_f_stubs_and_501"]["findings"]
    out = {
        "A": [x["path"] for x in a if x.get("status") not in ("covered", "node_only_bootstrap")],
        "B": [f"{x.get('burndown_bucket')} {x['path']}" for x in b if x.get("burndown_bucket") in ("unmapped", "partial")],
        "M": [x["path"] for x in b if (x.get("evidence") or {}).get("blackbox") == "partial"],
        "C": [f"{x.get('canonical')} ({x.get('door')}): {x.get('status')}" for x in c if x.get("status") != "covered"],
        "D": [f"{x.get('kind')} {x.get('method')}: {x.get('status')}" for x in d if x.get("status") not in ("covered", "other_role")],
        "E": [f"{x.get('name')}: {x.get('status')}" for x in e if x.get("status") != "covered"]
        + [f"{x.get('name')} ignores {p}" for x in e for p in (x.get("ignored_params") or [])],
        "F": [f"{x.get('file')} {x.get('kind')} {' '.join(str(x.get('snippet') or '').split())}" for x in f
              if x.get("tier") in ("stub", "needs_review")],
    }
    return {k: sorted(set(v)) for k, v in out.items()}


def check_gaps(now: dict[str, list[str]], kept: Any) -> list[str]:
    """Why the gaps now are not the kept list's: one new, one closed but still listed, or a list not of its shape."""
    if not isinstance(kept, dict) or not all(isinstance(kept.get(p), dict) for p in PARTS):
        return [f"{BASELINE_REL}: each part {list(PARTS)} maps a gap to where it came from"]
    errors: list[str] = []
    for p in PARTS:
        listed = kept[p]
        for item in now.get(p, []):
            if item not in listed:
                errors.append(f"part {p}: new gap {item!r}: close it, or list it in {BASELINE_REL} saying where it came from")
        for item, why in listed.items():
            if not isinstance(why, str) or not why.strip():
                errors.append(f"part {p}: {item!r} in {BASELINE_REL} says not where it came from")
            if item not in now.get(p, []):
                errors.append(f"part {p}: {item!r} is closed: take it out of {BASELINE_REL}")
    return errors


def read_baseline(repo: Path) -> Any:
    try:
        return json.loads((repo / BASELINE_REL).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {"error": str(exc)}
