"""Part A: every `station/src/**/*.ts`, and how far the Pion station carries it.

A file is `node_only_bootstrap` when it only wires Node (`NODE_ONLY_FILES`, the reader's Node side). Otherwise its
directory's entry in `SUBDIR_PION_MAP` names its Pion counterparts, each checked to exist. The status is then what the
other parts found, never what the map says: a file whose own routes, requests or tools Parts C, D or E find missing,
stubbed (501) or ignoring parameters is `partial_or_stub` (`missing` when none of them is carried at all); every other
file of a directory with such findings, or whose counterparts Part F finds stubs in, or whose map entry caps it, is
`partial_or_stub`; `covered` only when none of that holds."""

from __future__ import annotations

import collections
from pathlib import Path
from typing import Any

from .common import read_text, rel, ts_prod_files
from .part_a_map import NODE_ONLY_FILES, SUBDIR_PION_MAP

ROOT_FILES_COVERED = {
    "main.ts": ["pion/station-host/host_main/src/main.pion"],
    "cli.ts": ["pion/station-host/host_main/src/commands.pion"],
    "features.ts": ["pion/station-host/host_main/src/main.pion"],
}


def _subdir(src_rel: str) -> str:
    return src_rel.split("/")[0] if "/" in src_rel else "(root)"


def _issues_by_file(c: dict[str, Any], d: dict[str, Any], e: dict[str, Any]) -> tuple[dict[str, list[str]], dict[str, int], dict[str, int]]:
    """Per Node source file, what Parts C/D/E found not carried; how many are wholly missing; and total items."""
    issues: dict[str, list[str]] = collections.defaultdict(list)
    missing: dict[str, int] = collections.Counter()
    total: dict[str, int] = collections.Counter()
    for r in c["routes"]:
        total[r["source"]] += 1
        if r["status"] != "covered":
            issues[r["source"]].append(f"route {r['status']}: {r['door']} {r['canonical']}")
            if r["status"] == "missing":
                missing[r["source"]] += 1
    for r in d["rpcs"]:
        if r["status"] == "other_role":
            continue
        for s in r["sources"]:
            total[s] += 1
            if r["status"] != "covered":
                issues[s].append(f"rpc missing: {r['method']} ({r['kind']})")
                if r["status"] == "missing":
                    missing[s] += 1
    for t in e["tools"]:
        total[t["source"]] += 1
        if t["status"] != "covered":
            extra = f" ({', '.join(t['ignored_params'] or t['params_named_only_elsewhere'])})" if t["status"] in ("params_ignored", "params_unproven") else ""
            issues[t["source"]].append(f"mcp {t['status']}: {t['name']}{extra}")
            if t["status"] == "missing":
                missing[t["source"]] += 1
    return issues, missing, total


def audit_station_src(repo: Path, c: dict[str, Any], d: dict[str, Any], e: dict[str, Any], f: dict[str, Any]) -> dict[str, Any]:
    issues, missing_count, total = _issues_by_file(c, d, e)
    stub_files = collections.Counter(x["file"] for x in f["findings"] if x.get("tier") != "runtime_guard")
    src_root = repo / "station" / "src"

    subdir_issue_count: dict[str, int] = collections.Counter()
    for path, xs in issues.items():
        if path.startswith("station/src/"):
            subdir_issue_count[_subdir(path[len("station/src/"):])] += len(xs)

    map_check: dict[str, dict[str, Any]] = {}
    for sub, info in sorted(SUBDIR_PION_MAP.items()):
        present = [cp for cp in info["counterparts"] if (repo / cp).exists()]
        absent = [cp for cp in info["counterparts"] if not (repo / cp).exists()]
        stubs = sum(n for fp, n in stub_files.items() if any(fp == cp or (cp.endswith("/") and fp.startswith(cp)) for cp in present))
        map_check[sub] = {"present": present, "absent": absent, "stub_findings": stubs}

    files: list[dict[str, Any]] = []
    for p in ts_prod_files(repo, "station/src"):
        path = rel(repo, p)
        sub_rel = p.relative_to(src_root).as_posix()
        sub = _subdir(sub_rel)
        lines = len(read_text(p).splitlines())
        own = issues.get(path, [])
        why: list[str] = []
        counterparts: list[str] = []
        if path in NODE_ONLY_FILES or path.startswith("station/src/read/"):
            status = "node_only_bootstrap"
            why.append(NODE_ONLY_FILES.get(path, "Node-side reader/builder IPC shim; the logic runs in stillfail-pion"))
        elif sub == "(root)":
            if sub_rel in ROOT_FILES_COVERED:
                counterparts = [cp for cp in ROOT_FILES_COVERED[sub_rel] if (repo / cp).exists()]
                status = "covered" if counterparts and not own else "partial_or_stub"
            else:
                status = "node_only_bootstrap"
                why.append("Node composition and parts wiring")
        elif sub not in SUBDIR_PION_MAP:
            status = "missing"
            why.append(f"no Pion counterpart is named for station/src/{sub}")
        else:
            info = SUBDIR_PION_MAP[sub]
            chk = map_check[sub]
            counterparts = chk["present"]
            if not info["counterparts"]:
                status = "missing"
                why.append(info["reason"])
            elif chk["absent"] and not chk["present"]:
                status = "missing"
                why.append("none of its named counterparts exists: " + ", ".join(chk["absent"]))
            else:
                status = "covered"
                if own:
                    status = "missing" if missing_count.get(path, 0) >= total.get(path, 0) > 0 else "partial_or_stub"
                    why.append(f"{len(own)} of its {total.get(path, 0)} routes/requests/tools not carried")
                if subdir_issue_count.get(sub, 0) and status == "covered":
                    status = "partial_or_stub"
                    why.append(f"its module has {subdir_issue_count[sub]} routes/requests/tools not carried (Parts C-E)")
                if chk["absent"]:
                    status = "partial_or_stub"
                    why.append("named counterparts missing: " + ", ".join(chk["absent"]))
                if chk["stub_findings"] and status == "covered":
                    status = "partial_or_stub"
                    why.append(f"its counterparts hold {chk['stub_findings']} stub findings (Part F)")
                if info.get("cap") == "partial_or_stub" and status == "covered":
                    status = "partial_or_stub"
                    why.append(info["reason"])
        files.append({
            "path": path, "subdir": sub, "lines": lines, "status": status, "pion_counterparts": counterparts,
            "why": why, "not_carried": own,
        })
    files.sort(key=lambda x: x["path"])
    by_sub: dict[str, dict[str, int]] = {}
    for x in files:
        st = by_sub.setdefault(x["subdir"], {"files": 0, "lines": 0, "covered": 0, "partial_or_stub": 0, "missing": 0, "node_only_bootstrap": 0})
        st["files"] += 1
        st["lines"] += x["lines"]
        st[x["status"]] += 1
    return {
        "total_files": len(files),
        "total_lines": sum(x["lines"] for x in files),
        "status_counts": dict(sorted(collections.Counter(x["status"] for x in files).items())),
        "map_check": map_check,
        "unmapped_subdirs": sorted({x["subdir"] for x in files if x["subdir"] not in SUBDIR_PION_MAP and x["subdir"] != "(root)" and x["status"] != "node_only_bootstrap"}),
        "by_subdir": dict(sorted(by_sub.items())),
        "files": files,
    }
