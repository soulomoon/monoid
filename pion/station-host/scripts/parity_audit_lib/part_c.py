"""Part C: every Node HTTP route against the Pion station's, door by door.

A member route is covered only by the Pion member door's own dispatch (`pion_routes.member_routes`); the local
`/admin-api` door is counted apart (`local_admin`): Node has no such door, so a route Pion answers only there is still
missing for members. The agents', loopback and status doors are each matched against the Pion listener that stands for them (`PION_DOORS`,
read from how host_main wires its doors), never against another door's routes. A
Node route of any method (`*`) is matched by any method of the same path."""

from __future__ import annotations

import collections
from pathlib import Path
from typing import Any

from .node_routes import extract_node_routes
from .pion_routes import extract_pion_routes
from .regex_paths import canonical


def _index(routes: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = collections.defaultdict(list)
    for r in routes:
        out[r["canonical"]].append(r)
        out["* " + r["canonical"].split(" ", 1)[1]].append(r)
    return out


def _handlers(found: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[tuple[str, int]] = set()
    out = []
    for h in sorted(found, key=lambda h: (h["file"], h["line"])):
        k = (h["file"], h["line"])
        if k not in seen:
            seen.add(k)
            out.append({"door": h["door"], "file": h["file"], "line": h["line"], "how": h["how"], "is_501": h["is_501"]})
    return out


def audit_http_routes(repo: Path) -> dict[str, Any]:
    node = extract_node_routes(repo)
    pion = extract_pion_routes(repo)
    member = _index(pion["member"])
    local_admin = _index([r for r in pion["registered"] if r["door"] == "local_admin"])
    by_door = {d: _index([r for r in pion["registered"] if r["door"] == d]) for d in {r["door"] for r in pion["registered"]}}
    wild = {(r["door"], r["canonical"].split(" ", 1)[1]): r for r in pion["registered"] if r["method"] == "*"}

    results: list[dict[str, Any]] = []
    for r in node:
        key = r["canonical"]
        path_key = "* " + key.split(" ", 1)[1]
        lookup = path_key if r["method"] == "*" else key
        if r["door"] == "member":
            found = member.get(lookup, [])
        else:
            # (each door against the Pion listener that stands for it, never one door's route for another's)
            found = list(by_door.get(r["door"], {}).get(lookup, []))
            if not found:
                star = wild.get((r["door"], key.split(" ", 1)[1]))
                if star is not None:
                    found = [star]
        status = "missing"
        if found:
            status = "stub_501" if any(h["is_501"] for h in found) else "covered"
        admin = local_admin.get(lookup, []) if r["door"] == "member" else []
        results.append({
            **r,
            "status": status,
            "pion_handlers": _handlers(found),
            "local_admin_handlers": _handlers(admin),
        })

    by_door: dict[str, dict[str, int]] = {}
    for x in results:
        d = by_door.setdefault(x["door"], {"total": 0, "covered": 0, "stub_501": 0, "missing": 0})
        d["total"] += 1
        d[x["status"]] += 1
    member_rows = [x for x in results if x["door"] == "member"]
    admin_only = [x for x in member_rows if x["status"] == "missing" and x["local_admin_handlers"]]
    pion_admin_total = len({r["canonical"] for r in pion["registered"] if r["door"] == "local_admin"})
    unwired = sorted({f"{r['canonical']} ({r['file']}:{r['line']})" for r in pion["registered"] if r["door"] == "unwired"})
    node_member_keys = {x["canonical"] for x in member_rows}
    pion_member_extra = sorted({r["canonical"] for r in pion["member"]} - node_member_keys)
    return {
        "total_node_routes": len(results),
        "covered_count": sum(x["status"] == "covered" for x in results),
        "stub_501_count": sum(x["status"] == "stub_501" for x in results),
        "missing_count": sum(x["status"] == "missing" for x in results),
        "by_door": dict(sorted(by_door.items())),
        "local_admin": {
            "pion_local_admin_routes": pion_admin_total,
            "member_routes_also_on_local_admin": sum(1 for x in member_rows if x["local_admin_handlers"]),
            "member_routes_missing_but_on_local_admin": len(admin_only),
        },
        "pion_registered_unwired": unwired,
        "pion_member_routes": len({r["canonical"] for r in pion["member"]}),
        "pion_member_routes_not_in_node": pion_member_extra,
        "pion_member_unresolved": pion["unresolved"],
        "routes": results,
    }


def route_status(report_c: dict[str, Any], method: str, path: str, door: str = "member") -> str | None:
    key = canonical(method, path)
    for x in report_c["routes"]:
        if x["door"] == door and x["canonical"] == key:
            return x["status"]
    return None
