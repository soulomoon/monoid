"""The audit's Markdown summary."""

from __future__ import annotations

import collections
import json
from typing import Any


def _j(x: Any) -> str:
    return json.dumps(x, ensure_ascii=False, sort_keys=True)


def format_summary(report: dict[str, Any]) -> str:
    a = report["part_a_station_src"]
    b = report["part_b_station_tests"]
    c = report["part_c_http_routes"]
    d = report["part_d_peer_and_hub_rpcs"]
    e = report["part_e_mcp_tools"]
    f = report["part_f_stubs_and_501"]
    out: list[str] = ["# Pion Station Parity Audit", ""]

    out += ["## A. `station/src/**/*.ts`", f"- Files: **{a['total_files']}** ({a['total_lines']} lines); status: `{_j(a['status_counts'])}`"]
    absent = {k: v["absent"] for k, v in a["map_check"].items() if v["absent"]}
    if absent:
        out.append(f"- Named Pion counterparts that do not exist: `{_j(absent)}`")
    if a["unmapped_subdirs"]:
        out.append(f"- Directories with no Pion counterpart named: {', '.join(a['unmapped_subdirs'])}")
    out += ["", "| dir | files | lines | covered | partial_or_stub | missing | node_only |", "|---|---:|---:|---:|---:|---:|---:|"]
    for sub, st in a["by_subdir"].items():
        out.append(f"| `{sub}` | {st['files']} | {st['lines']} | {st['covered']} | {st['partial_or_stub']} | {st['missing']} | {st['node_only_bootstrap']} |")

    out += ["", "## B. `station/test/*.test.ts`", f"- Tests: **{b['total_tests']}**; Pion: `{_j(b['by_pion_status'])}`",
            f"- By evidence: `{_j(b['by_sub_status'])}`", f"- By type: `{_j(b['by_test_type'])}`",
            f"- Binary resolvers read: `{_j(b['binary_resolvers'])}`"]
    led = b.get("ledger", {})
    out.append(f"- Test coverage ledgers: **{len(led.get('files', []))}** files, **{led.get('total_entries', 0)}** mapped entries, validation errors: **{len(led.get('errors', []))}** (static check: file existence, runnable declarations, explicit literal skip/todo; dynamic runtime conditions verified by CI runner)")
    for err in led.get("errors", []):
        out.append(f"  - ERROR: `{err}`")
    ev = b.get("evidence")
    if ev:
        conf = ev["manifest_partial_vs_ledger_ported_new"]
        rb = ev["real_binary_verified"]
        out += ["", "Evidence, layer by layer (never folded):",
                f"- `unit_ported` (a ledger cites Pion tests; no real binary): **{ev['unit_ported']}** ({ev['unit_ported_without_blackbox']} with no black-box suite)",
                f"- Black-box manifest: `{_j(ev['blackbox_manifest'])}`; missing assertions named: **{ev['missing_assertions']}**",
                f"- Black-box `ported_new`: pure_blackbox **{ev['ported_new_split']['pure_blackbox']}**, blackbox_plus_node_internal **{ev['ported_new_split']['blackbox_plus_node_internal']}** "
                f"(Node in-process assertions no binary can observe, each with its Pion tests: **{ev['node_internal_assertions']}**)",
                f"- Ledger `ported_new` the manifest calls `partial` (counted `partial` below): **{conf['count']}** of {conf['of_partial']} partial",
                f"- `real_binary_verified` (a --blackbox-results run of this tree, manifest and binary, cases passed unskipped): **{rb['count']}**"
                + ("" if rb.get("accepted", True) else f" (run refused: {'; '.join(rb.get('refused', []))})")
                + (f" ({rb['cases_verified']} cases, {rb['node_cases_verified']} Node cases mapped)" if rb.get("accepted") else ""),
                f"- Static source mentions of a Pion binary or restored suite (not evidence of a run): `{_j(ev['static_binary_mentions'])}`"]
        for err in ev.get("node_cases_errors", []):
            out.append(f"  - ERROR: `node_cases {err}`")
        for err in ev.get("node_internal_errors", []):
            out.append(f"  - ERROR: `node_internal {err}`")
    bd = b.get("burndown", {})
    if bd:
        out += ["", "| bucket | count | pct |", "|---|---:|---:|"]
        for k, v in bd.items():
            out.append(f"| `{k}` | {v['count']} | {v['pct']:.2f}% |")

    out += ["", "## C. HTTP routes", f"- Node routes: **{c['total_node_routes']}**; covered {c['covered_count']}, stub_501 {c['stub_501_count']}, missing {c['missing_count']}"]
    out.append("")
    out += ["| door | total | covered | stub_501 | missing |", "|---|---:|---:|---:|---:|"]
    for door, st in c["by_door"].items():
        out.append(f"| `{door}` | {st['total']} | {st['covered']} | {st['stub_501']} | {st['missing']} |")
    la = c["local_admin"]
    out.append(f"- Pion local `/admin-api` door (none in Node): {la['pion_local_admin_routes']} routes; {la['member_routes_also_on_local_admin']} member routes also there, {la['member_routes_missing_but_on_local_admin']} of them missing on the member door")
    stubs = [x for x in c["routes"] if x["status"] == "stub_501"]
    if stubs:
        out.append("- 501: " + ", ".join(f"`{x['door']} {x['canonical']}`" for x in stubs))
    grouped: dict[str, list[str]] = collections.defaultdict(list)
    for x in c["routes"]:
        if x["status"] == "missing":
            seg = x["path"].strip("/").split("/")[0] or "(root)"
            grouped[f"{x['door']}:{seg}"].append(f"`{x['canonical']}`" + (" (local admin only)" if x["local_admin_handlers"] else ""))
    if grouped:
        out.append("- Missing, by door and first segment:")
        for g in sorted(grouped):
            out.append(f"  - **{g}** ({len(grouped[g])}): " + ", ".join(grouped[g]))
    if c["pion_member_unresolved"]:
        out.append(f"- Pion member dispatch the parser could not name a method for: {len(c['pion_member_unresolved'])} (listed in --json)")

    out += ["", "## D. Requests between stations and hub frames", f"- Node: **{d['total_node_rpcs']}**; covered {d['covered_count']}, missing {d['missing_count']}",
            f"- By kind: `{_j(d['by_kind'])}`"]
    if d.get("other_role"):
        out.append("- Hub frames of another role (a waker's, a client's), not the station's: " + ", ".join(f"`{m}`" for m in d["other_role"]))
    if d["prefix_served_without_handler"]:
        out.append("- Served by a Pion prefix with no handler of their own: " + ", ".join(f"`{m}`" for m in d["prefix_served_without_handler"]))
    miss = [x for x in d["rpcs"] if x["status"] == "missing"]
    if miss:
        out.append("- Missing: " + ", ".join(f"`{x['method']}` ({x['kind']})" for x in miss))

    out += ["", "## E. MCP tools and parameters", f"- Node tools: **{e['total_node_tools']}** ({e['total_node_params']} parameters); "
            f"covered {e['covered_count']}, params_unproven {e['params_unproven_count']}, params_ignored {e['params_ignored_count']}, "
            f"stubbed {e['stubbed_count']}, dispatched_not_exposed {e['dispatched_not_exposed_count']}, "
            f"exposed_not_dispatched {e['exposed_not_dispatched_count']}, missing {e['missing_count']}",
            f"- Hidden from `tools/list` on purpose (both stations): {', '.join(e['hidden_on_purpose']) or 'none'}"]
    if e["tools_without_properties"]:
        out.append("- Tools whose schema names no properties: " + ", ".join(e["tools_without_properties"]))
    for label, st in (("Missing", "missing"), ("Exposed, not dispatched", "exposed_not_dispatched"), ("Dispatched, neither listed nor hidden", "dispatched_not_exposed"), ("Headless stubs", "stubbed")):
        names = [t["name"] for t in e["tools"] if t["status"] == st]
        if names:
            out.append(f"- {label}: " + ", ".join(f"`{n}`" for n in names))
    ign = [t for t in e["tools"] if t["ignored_params"] and t["dispatched_in_mcp_call"]]
    if ign:
        out.append("- Parameters no Pion handler names: " + ", ".join(f"`{t['name']}` ({', '.join(t['ignored_params'])})" for t in ign))
    unp = [t for t in e["tools"] if t["params_named_only_elsewhere"] and t["dispatched_in_mcp_call"]]
    if unp:
        out.append("- Parameters named only outside the tool's own handler chain (unproven): " + ", ".join(f"`{t['name']}` ({', '.join(t['params_named_only_elsewhere'])})" for t in unp))

    out += ["", "## F. Stubs, 501s and constant answers",
            f"- Findings: **{f['total_findings']}**; by tier `{_j(f.get('by_tier', {}))}`; by kind `{_j(f['by_kind'])}`; by root `{_j(f['by_root'])}`"]
    for x in f["findings"]:
        out.append(f"  - `{x['file']}:{x['line']}` [{x.get('tier', 'stub')}/{x['kind']}] `{x['snippet']}`")
    return "\n".join(out) + "\n"
