"""Part A and Part D self-test fixtures, goldens, and fail-closed mutation checks."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from . import part_a, rpcs
from .common import read_text


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def rpcs_fixtures(failures: list[str]) -> int:
    n = 0

    # Part A: other_role hub frames never record issues or dilute totals, while real missing RPCs still downgrade.
    hp = rpcs.HUB_PROTOCOL
    pa_issues, pa_missing, pa_total = part_a._issues_by_file(
        {"routes": []},
        {"rpcs": [
            {"method": "wake.pending", "kind": "hub_frame_other_role", "sources": [hp], "status": "other_role"},
            {"method": "sleep.req", "kind": "hub_frame_out", "sources": [hp], "status": "covered"},
        ]},
        {"tools": []},
    )
    _check(not pa_issues.get(hp) and pa_missing.get(hp, 0) == 0 and pa_total.get(hp, 0) == 1,
           f"other_role hub frames must not flag or count in Part A, got issues={pa_issues} missing={pa_missing} total={pa_total}", failures)
    pa_issues2, pa_missing2, pa_total2 = part_a._issues_by_file(
        {"routes": []},
        {"rpcs": [
            {"method": "wake.pending", "kind": "hub_frame_other_role", "sources": [hp], "status": "other_role"},
            {"method": "sleep.req", "kind": "hub_frame_out", "sources": [hp], "status": "missing"},
        ]},
        {"tools": []},
    )
    _check(len(pa_issues2.get(hp, [])) == 1 and pa_missing2.get(hp, 0) == 1 and pa_total2.get(hp, 0) == 1,
           f"real missing RPC alongside other_role must still downgrade and keep total=1, got issues={pa_issues2} missing={pa_missing2} total={pa_total2}", failures)

    # Part D: inferred reply frames require real host_mesh match-arm dispatch (not codec `==` or literal strings),
    # and unknown frames not in KNOWN_OTHER_ROLE_FRAMES fail closed as missing rather than other_role.
    pion_codec_only = rpcs.pion_served([
        ("pion/station-main/packages/station_mesh/src/hub.pion", 'fn decode(t : String) -> Bool { if t == "connect.list.ok" { true } else { false } }\n'),
        ("pion/station-host/host_mesh/src/hub_connectors.pion", 'fn err(e : String) -> Unit { if e == "connect.list.ok" { () } }\n'),
    ])
    cmp_codec = rpcs.compare({}, pion_codec_only, ["connect.list", "connect.list.ok", "station.ready"], set(), {"connect.list"})
    by_m = {r["method"]: r for r in cmp_codec["rpcs"]}
    _check(by_m["connect.list.ok"]["status"] == "missing" and by_m["connect.list.ok"]["kind"] == "hub_frame_in",
           f"inferred reply frame without host match arm must be missing, got {by_m['connect.list.ok']}", failures)
    _check(by_m["station.ready"]["status"] == "missing" and "station.ready" not in cmp_codec["other_role"],
           f"unknown hub frame not in KNOWN_OTHER_ROLE_FRAMES must fail closed as missing, got {by_m['station.ready']}", failures)
    n += 4
    return n


def rpcs_goldens(repo: Path, report: dict[str, Any], pion_txt: dict[str, str], failures: list[str]) -> int:
    a = report["part_a_station_src"]
    c = report["part_c_http_routes"]
    d = report["part_d_peer_and_hub_rpcs"]
    e = report["part_e_mcp_tools"]
    f = report["part_f_stubs_and_501"]
    n = 0

    # D: a request covered only where Pion dispatches it; the client file that sends rig.log is never its evidence.
    log = next((x for x in d["rpcs"] if x["method"] == "rig.log"), None)
    _check(log is not None and "pion/station-host/host_sessions/src/member_rigs.pion" not in log["pion_handlers"],
           f"rig.log's evidence is never the member_rigs.pion request it sends: {log}", failures)
    if log is not None and log["status"] == "covered":
        for h in log["pion_handlers"]:
            _check(re.search(r'(?:==\s*"rig\.log"|"rig\.log"\s*(?:=>|\|))', read_text(repo / h)) is not None, f"rig.log handler {h} dispatches on it", failures)
    for m in ("fs.list", "fs.read", "fs.stat", "fs.write", "runtime.probe", "decision.ask", "stats.index", "topic.open", "topic.patch", "space.create", "space.members"):
        _check(any(x["method"] == m for x in d["rpcs"]), f"station protocol method {m} is audited, not filtered", failures)
    n += 13
    for x in d["rpcs"]:
        if x["status"] == "covered" and x["kind"] not in ("hub_frame_out",):
            q = re.escape(x["method"])
            if not any(re.search(r'(?:==\s*"' + q + r'"|"' + q + r'"\s*\)*\s*(?:=>|\|)|serve\(|SERVED)', pion_txt.get(h, "")) for h in x["pion_handlers"]):
                failures.append(f"rpc {x['method']} covered without a dispatch in {x['pion_handlers']}")
    n += 1

    # D: a hub frame of another role is set apart; the station's own requests and their answers never are.
    role = {x["method"]: x["status"] for x in d["rpcs"] if x["kind"].startswith("hub_frame")}
    for m in sorted(rpcs.KNOWN_OTHER_ROLE_FRAMES):
        _check(role.get(m) == "other_role", f"hub frame {m} is another role's, got {role.get(m)}", failures)
    for m in ("sleep.req", "sleep.ok", "sleep.rejected", "fanout.ask", "fanout.ask.ok", "state.put", "state.put.ok", "wake.task", "inbox.ack", "reply", "connect.list.ok"):
        _check(role.get(m) not in (None, "other_role"), f"hub frame {m} is the station's, got {role.get(m)}", failures)
    n += 19

    # D: a method a library only parses is missing while the host matches on nothing it is turned into.
    host_txt = "\n".join(pion_txt[k] for k in pion_txt if k.startswith("pion/station-host/"))
    cmft = next((x["status"] for x in d["rpcs"] if x["method"] == "cmft.dispatch"), None)
    if "CmftDispatch" not in host_txt:
        _check(cmft == "missing", "cmft.dispatch, parsed but never consumed, is missing", failures)
    else:
        _check(cmft == "covered", f"cmft.dispatch, which the host consumes, is covered, got {cmft}", failures)
    n += 1

    # A: a module with routes, requests or tools not carried is never covered.
    flagged = {x["path"].split("/")[2] for x in a["files"] if x["not_carried"] and x["path"].count("/") >= 3}
    for x in a["files"]:
        if x["status"] == "covered" and x["subdir"] in flagged:
            failures.append(f"{x['path']} covered while its module has items not carried")
    for sub, chk in a["map_check"].items():
        _check(not chk["absent"], f"every counterpart named for {sub} exists: {chk['absent']}", failures)
    _check(a["status_counts"].get("missing", 0) == 0, f"Part A station/src has zero missing modules: {a['status_counts']}", failures)
    n += 3

    # D+A mutation check 1: removing host_mesh/src/hub_peer.pion's `"connect.list.ok"` dispatch arm must fail closed
    # (status == "missing" in Part D and mesh subdir downgraded to partial_or_stub in Part A), never masked by codec/literals.
    rel_peer = "pion/station-host/host_mesh/src/hub_peer.pion"
    orig_peer = read_text(repo / rel_peer)
    target_arm = '"connect.call.ok" | "connect.list.ok" | "connect.route.ok" =>'
    mut_peer = orig_peer.replace(target_arm, '"connect.call.ok" | "connect.route.ok" =>')
    _check(mut_peer != orig_peer, f"expected {target_arm} in {rel_peer}", failures)
    d_mut_reply = rpcs.audit_rpcs(repo, overrides={rel_peer: mut_peer})
    a_mut_reply = part_a.audit_station_src(repo, c, d_mut_reply, e, f)
    cl_row = next((r for r in d_mut_reply["rpcs"] if r["method"] == "connect.list.ok"), None)
    _check(
        cl_row is not None and cl_row["status"] == "missing" and a_mut_reply["by_subdir"]["mesh"]["partial_or_stub"] > 0,
        f"dropping hub_peer.pion connect.list.ok arm must turn it missing and downgrade mesh, got row={cl_row} mesh={a_mut_reply['by_subdir']['mesh']}",
        failures,
    )

    # D+A mutation check 2: adding an unknown hub frame `station.ready` sent with quoted `"type": "station.ready"`
    # (and absent in Pion) must enter Part D's denominator, report missing, and downgrade mesh — never swallowed as other_role.
    rel_hp = rpcs.HUB_PROTOCOL
    rel_hc = "station/src/mesh/hub-client.ts"
    mut_hp = read_text(repo / rel_hp) + '\nexport type StationReady = { "type": "station.ready" };\n'
    mut_hc = read_text(repo / rel_hc) + '\n// test mutation\nvoid ({ "type": "station.ready" });\n'
    d_mut_new = rpcs.audit_rpcs(repo, overrides={rel_hp: mut_hp, rel_hc: mut_hc})
    a_mut_new = part_a.audit_station_src(repo, c, d_mut_new, e, f)
    sr_row = next((r for r in d_mut_new["rpcs"] if r["method"] == "station.ready"), None)
    _check(
        sr_row is not None
        and sr_row["status"] == "missing"
        and "station.ready" not in d_mut_new["other_role"]
        and d_mut_new["total_node_rpcs"] == d["total_node_rpcs"] + 1
        and a_mut_new["by_subdir"]["mesh"]["partial_or_stub"] > 0,
        f"new station.ready frame must enter denominator as missing and downgrade mesh, got row={sr_row} total={d_mut_new['total_node_rpcs']} vs {d['total_node_rpcs']} other={d_mut_new['other_role']}",
        failures,
    )

    # D+A mutation check 3: an outbound frame `station.online` sent by Node that ONLY appears in Pion's inbound
    # decoder (`station_mesh/src/hub.pion` `t == "station.online"`) with zero outbound construction/send must stay missing.
    rel_hub_codec = "pion/station-main/packages/station_mesh/src/hub.pion"
    orig_hub_codec = read_text(repo / rel_hub_codec)
    decoder_anchor = '} else if t == "error" {'
    mut_hub_codec = orig_hub_codec.replace(decoder_anchor, '} else if t == "station.online" {\n    true\n  ' + decoder_anchor)
    _check(mut_hub_codec != orig_hub_codec, f"expected {decoder_anchor} in {rel_hub_codec}", failures)
    mut_hp_on = read_text(repo / rel_hp) + '\nexport type StationOnline = { type: "station.online" };\n'
    mut_hc_on = read_text(repo / rel_hc) + '\n// test mutation\nvoid ({ type: "station.online" });\n'
    d_mut_out = rpcs.audit_rpcs(repo, overrides={rel_hp: mut_hp_on, rel_hc: mut_hc_on, rel_hub_codec: mut_hub_codec})
    a_mut_out = part_a.audit_station_src(repo, c, d_mut_out, e, f)
    so_row = next((r for r in d_mut_out["rpcs"] if r["method"] == "station.online"), None)
    _check(
        so_row is not None
        and so_row["kind"] == "hub_frame_out"
        and so_row["status"] == "missing"
        and d_mut_out["covered_count"] == d["covered_count"]
        and d_mut_out["total_node_rpcs"] == d["total_node_rpcs"] + 1
        and d_mut_out["missing_count"] == 1
        and a_mut_out["by_subdir"]["mesh"]["partial_or_stub"] == a["by_subdir"]["mesh"]["files"],
        f"decoder-only station.online must fail closed as missing outbound frame and downgrade mesh, got row={so_row} covered={d_mut_out['covered_count']}/{d_mut_out['total_node_rpcs']} mesh={a_mut_out['by_subdir']['mesh']}",
        failures,
    )
    n += 5
    return n
