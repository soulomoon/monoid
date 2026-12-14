"""Repository golden checks for `parity_audit.py --self-test`."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from . import mcp, node_routes, part_b, selftest_rpcs
from .common import pion_prod_files, read_text, rel, walk_files
from .part_c import route_status
from .report import format_summary


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def _verified_tap_suites(workflow: str, names: set[str]) -> set[str]:
    """Follow the workflow's load, test and verify commands within one run step and on the same log."""
    verified = set()
    for job in re.split(r"^  [\w-]+:$", workflow.partition("\njobs:\n")[2], flags=re.M):
        for block in re.findall(r"^        run: \|\n((?:          .*\n|\n)+)", job, re.M):
            code = "\n".join(line.strip() for line in block.splitlines() if not line.lstrip().startswith("#"))
            if 'source /dev/stdin <<< "$TAP_SUITES"' not in code:
                continue
            loaded = None
            runs = {}
            for line in code.replace("\\\n", " ").splitlines():
                if load := re.fullmatch(r"load_suite (\S+)", line):
                    loaded = load[1]
                    continue
                # A file loop or an echo of the arguments does not run the suite.
                run = re.search(r'"\$\{suite_args\[@\]\}" > "([^"]+)"', line)
                if loaded and run:
                    command = line[:run.start()].strip()
                    node = re.search(r'(?:^| )node(?: --import \S+)? --test --test-reporter=tap(?: --test-concurrency=\d+)?$', command)
                    parity = command == "parity" and 'parity() { node --import ./station/test/setup-env.mjs --test --test-reporter=tap "$@"; }' in code
                    token = loaded == "token:claude-token" and command.endswith(" node")
                    if (node or parity or token) and not command.startswith(("echo ", "printf ")):
                        runs[loaded] = run[1]
                    loaded = None
                check = re.match(r'verify_suite (\S+) "([^"]+)"', line)
                if not check:
                    continue
                name, log = check.groups()
                if log == "$log" and name == '"$suite"':
                    if (name not in runs or 'for i in "${!engines[@]}"; do' not in code
                            or 'suite=${engines[i]}' not in code or f'log="{runs[name]}"' not in code):
                        continue
                elif runs.get(name) != log:
                    continue
                if name == '"e2e:$SHARD"' and 'SHARD: ${{ matrix.shard }}' in job:
                    verified.update("e2e:" + s for s in re.findall(r"^          - shard: (\S+)$", job, re.M)
                                    if not s.startswith("blackbox-"))
                elif name == '"$suite"' and 'for suite in "${engines[@]}"; do' in code:
                    if ('node "$helper" list engines: > "$RUNNER_TEMP/engines"' in code
                            and 'while IFS= read -r suite; do engines+=("$suite"); done < "$RUNNER_TEMP/engines"' in code):
                        verified.update(s for s in names if s.startswith("engines:"))
                else:
                    verified.add(name)
    return verified & names


def goldens(repo: Path, report: dict[str, Any], failures: list[str]) -> int:
    a, b, c, d, e, f = (report[k] for k in ("part_a_station_src", "part_b_station_tests", "part_c_http_routes", "part_d_peer_and_hub_rpcs", "part_e_mcp_tools", "part_f_stubs_and_501"))
    n = 0
    # E: the 23 tools whose JSON schemas once read as having no parameters.
    for name in ("chat_post", "chat_state", "session_send", "slack_api", "chat_read", "station_use", "login"):
        row = mcp.tool_row(e, name)
        _check(row is not None and len(row["params"]) > 0, f"{name} has its parameters read, got {row and row['params']}", failures)
        n += 1
    cp = mcp.tool_row(e, "chat_post")
    _check(cp is not None and {"to", "text", "kind", "card"} <= set(cp["params"]), "chat_post's schema reads to/text/kind/card", failures)
    _check(e["tools_without_properties"] == [], f"every Node tool's schema has properties read: {e['tools_without_properties']}", failures)
    n += 2

    # E: a tool `tools/list` lists that `tools/call` does not answer is never covered (by a plain search of the call arms).
    mcp_txt = "\n".join(read_text(p) for p in walk_files(repo / "pion" / "station-host" / "host_sessions" / "src", (".pion",)) if "mcp" in p.name and not p.name.endswith("_test.pion"))
    if re.search(r'decl\.name\s*==\s*"relays"', mcp_txt) and not re.search(r'"relays"\s*(?:=>|\|)', mcp_txt):
        row = mcp.tool_row(e, "relays")
        _check(row is not None and row["status"] == "exposed_not_dispatched", f"relays is exposed_not_dispatched, got {row and row['status']}", failures)
        n += 1
    for row in e["tools"]:
        if row["status"] == "covered" and not (row["exposed_in_mcp_list"] or row["hidden_on_purpose"]):
            failures.append(f"tool {row['name']} covered while neither listed nor hidden")
        if row["status"] == "covered" and (row["ignored_params"] or row["params_named_only_elsewhere"]):
            failures.append(f"tool {row['name']} covered with parameters not shown taken up")
    n += 1

    # C: a vault route no Pion vault code answers is missing (by a plain search of host_vault, apart from the parser).
    vault_txt = "\n".join(read_text(p) for p in walk_files(repo / "pion" / "station-host" / "host_vault" / "src", (".pion",)) if not p.name.endswith("_test.pion"))
    if '"/uses"' not in vault_txt and '"uses"' not in vault_txt:
        _check(route_status(c, "GET", "/vault/uses") == "missing", f"GET /vault/uses is missing, got {route_status(c, 'GET', '/vault/uses')}", failures)
        n += 1
    for meth, path in (("POST", "/sessions/:p/stop"), ("POST", "/sessions/:p/cancel-retry"), ("PUT", "/threads/:p/closed-card"), ("PUT", "/threads/:p/dismissed")):
        _check(route_status(c, meth, path) is not None, f"Node route {meth} {path} is extracted (alternation expanded)", failures)
        n += 1
    _check(not any(re.search(r"[(|)\[\]]", x["path"]) for x in c["routes"]), "no Node route keeps regex syntax in its path", failures)
    door_set = {x["door"] for x in c["routes"]}
    _check({"member", "agents", "loopback", "status_socket"} <= door_set, f"every door is read, got {door_set}", failures)
    for want in (("agents", "POST", "/jobs/notify"), ("agents", "POST", "/jobs/screen"), ("agents", "*", "/mcp"), ("member", "GET", "/mesh/leaf")):
        _check(route_status(c, want[1], want[2], want[0]) is not None, f"Node {want} is extracted", failures)
    n += 6
    for x in c["routes"]:
        for h in x["pion_handlers"] + x["local_admin_handlers"]:
            p = repo / h["file"]
            ok = p.is_file() and h["line"] <= len(read_text(p).splitlines())
            if not ok:
                failures.append(f"route {x['canonical']} cites {h['file']}:{h['line']}, which is not a line of a file")
    n += 1
    for x in c["routes"]:
        if x["door"] != "member" and any(h["door"] != x["door"] for h in x["pion_handlers"]):
            failures.append(f"{x['door']} {x['canonical']} matched by another door's route: {x['pion_handlers']}")
    _check(route_status(c, "POST", "/batch") is not None, "Node's POST /batch (admin.ts) is extracted", failures)
    n += 2
    listeners = set(node_routes.listener_files(repo))
    unclassified = sorted(listeners - set(node_routes.DOORS) - set(node_routes.NOT_ROUTED))
    _check(not unclassified, f"every Node listener file is a door or says why not: {unclassified}", failures)
    n += 1

    # D & A goldens + hub mutation checks.
    pion_txt = {rel(repo, p): read_text(p) for p in pion_prod_files(repo)}
    n += selftest_rpcs.rpcs_goldens(repo, report, pion_txt, failures)

    # B: the tests that once passed for Pion's by naming it, or by starting the reader while testing Node's logic.
    for row in b["tests"]:
        if row["sub_status"] == "runs_pion_reader_bin" and not set(row["imports"]) <= part_b.READER_SIDE:
            failures.append(f"{row['path']} counted on Pion while it tests Node's {row['imports']}")
    n += 1
    for name in ("hub-codex-bad-request.test.ts", "station-bundle.test.ts", "w10-0-station-pion-guards.test.ts", "agy-machine.test.ts"):
        row = part_b.test_row(b, name)
        _check(row is not None and row["sub_status"] not in ("already_runs_pion_bin", "runs_pion_reader_bin", "covered_in_pion_e2e"),
               f"{name} is not covered on Pion, got {row and row['sub_status']}", failures)
        n += 1
    for row in b["tests"]:
        if row["pion_status"] == "ALREADY_COVERED_ON_PION" and set(row["imports"]) <= {"read", "store"} and row["sub_status"] != "runs_pion_reader_bin" and row["sub_status"] != "already_runs_pion_bin" and row["sub_status"] != "covered_in_pion_e2e":
            failures.append(f"{row['path']} covered on Pion by importing Node's read/store alone")
    n += 1

    # E mutation checks: dropping real input-parameter reads (even while keeping output JSON keys) must turn unproven.
    rel_relays = "pion/station-host/host_sessions/src/relays_tool.pion"
    rel_checks = "pion/station-host/host_sessions/src/mcp_arg_checks.pion"
    orig_relays = read_text(repo / rel_relays)
    orig_checks = read_text(repo / rel_checks)
    mut_relays = orig_relays.replace('field(params, "node")', 'field(params, "removed_node")')
    mut_checks = orig_checks.replace('base_codec::json_get(args, "node")', 'base_codec::json_get(args, "removed_node")')
    res_mut_relays = mcp.audit_mcp_tools(repo, overrides={rel_relays: mut_relays, rel_checks: mut_checks}, only_tools={"relays"})
    relays_row = mcp.tool_row(res_mut_relays, "relays")
    _check(
        relays_row is not None and relays_row["status"] == "params_unproven" and "node" in relays_row["params_named_only_elsewhere"],
        f"removing relays node read must turn relays params_unproven, got {relays_row}",
        failures,
    )
    rel_remote = "pion/station-host/host_sessions/src/remote.pion"
    orig_remote = read_text(repo / rel_remote)
    job_block = (
        '  match validate_forward_job(self.jobs, session, args) {\n'
        '    Err(e) => { done(Err(e)); return }\n'
        '    Ok(Some(job)) => fields.push(("job", base_codec::json_str(job)))\n'
        '    Ok(None) => ()\n'
        '  }'
    )
    # Keep output key `"job"` in `fields.push` while skipping input validation: must STILL turn unproven!
    mut_remote = orig_remote.replace(job_block, '  fields.push(("job", base_codec::json_str("")))')
    res_mut_remote = mcp.audit_mcp_tools(repo, overrides={rel_remote: mut_remote}, only_tools={"peer_forward"})
    pf_row = mcp.tool_row(res_mut_remote, "peer_forward")
    _check(
        pf_row is not None and pf_row["status"] == "params_unproven" and "job" in pf_row["params_named_only_elsewhere"],
        f"skipping peer_forward job read while keeping output key must turn peer_forward params_unproven, got {pf_row}",
        failures,
    )
    rel_rports = "pion/station-host/host_sessions/src/remote_ports.pion"
    orig_rports = read_text(repo / rel_rports)
    path_line = 'base_codec::json_obj_set(fields,"path",base_codec::json_get(args,"path").unwrap_or(base_codec::json_null()))'
    # Keep output key `"path"` in `json_obj_set` while dropping input `json_get(args,"path")`: must STILL turn unproven!
    mut_rports = orig_rports.replace(path_line, 'base_codec::json_obj_set(fields,"path",base_codec::json_null())')
    res_mut_rports = mcp.audit_mcp_tools(repo, overrides={rel_rports: mut_rports}, only_tools={"station_file"})
    sf_row = mcp.tool_row(res_mut_rports, "station_file")
    _check(
        sf_row is not None and sf_row["status"] == "params_unproven" and "path" in sf_row["params_named_only_elsewhere"],
        f"dropping station_file path read while keeping output key must turn station_file params_unproven, got {sf_row}",
        failures,
    )
    # Reading `"path"` from non-input `request` instead of `args` must ALSO turn unproven!
    mut_rports_req = orig_rports.replace(path_line, 'base_codec::json_obj_set(fields,"path",base_codec::json_get(request,"path").unwrap_or(base_codec::json_null()))')
    res_mut_rports_req = mcp.audit_mcp_tools(repo, overrides={rel_rports: mut_rports_req}, only_tools={"station_file"})
    sf_req_row = mcp.tool_row(res_mut_rports_req, "station_file")
    _check(
        sf_req_row is not None and sf_req_row["status"] == "params_unproven" and "path" in sf_req_row["params_named_only_elsewhere"],
        f"reading station_file path from non-input request must turn station_file params_unproven, got {sf_req_row}",
        failures,
    )
    # Call-site taint check 1: passing empty JSON or wrapped/constant objects into `validate_forward_job` must turn `peer_forward.job` unproven!
    for label, repl in (
        ("empty json", "base_codec::json_obj([])"),
        ("wrapped payload object", 'base_codec::json_obj([("payload", args)])'),
        ("constant object mentioning args key", 'base_codec::json_obj([("args", base_codec::Json::Bool(true))])'),
    ):
        mut_remote_bad = orig_remote.replace("validate_forward_job(self.jobs, session, args)", f"validate_forward_job(self.jobs, session, {repl})")
        res_mut_bad = mcp.audit_mcp_tools(repo, overrides={rel_remote: mut_remote_bad}, only_tools={"peer_forward"})
        pf_bad_row = mcp.tool_row(res_mut_bad, "peer_forward")
        _check(
            pf_bad_row is not None and pf_bad_row["status"] == "params_unproven" and "job" in pf_bad_row["params_named_only_elsewhere"],
            f"passing {label} to validate_forward_job must turn peer_forward params_unproven, got {pf_bad_row}",
            failures,
        )
    # Call-site taint check 2: passing `req_obj` instead of `args` in `stationFile` must turn `station_file.path` unproven!
    rel_rsrc = "pion/station/packages/sessions_remote/src/remote_source.pion"
    orig_rsrc = read_text(repo / rel_rsrc)
    mut_rsrc = orig_rsrc.replace("[sessions_core::jstr(station), req_obj, args, root]", "[sessions_core::jstr(station), req_obj, req_obj, root]")
    res_mut_rsrc = mcp.audit_mcp_tools(repo, overrides={rel_rsrc: mut_rsrc}, only_tools={"station_file"})
    sf_rsrc_row = mcp.tool_row(res_mut_rsrc, "station_file")
    _check(
        sf_rsrc_row is not None and sf_rsrc_row["status"] == "params_unproven" and "path" in sf_rsrc_row["params_named_only_elsewhere"],
        f"passing req_obj instead of args to stationFile must turn station_file params_unproven, got {sf_rsrc_row}",
        failures,
    )
    # Match arm return check: mutating `Ok(v) => v` in `StationTool::run`'s `json_parse(self.args)` to `Ok(_) => base_codec::json_null()` must turn `relays.node` unproven!
    rel_pool = "pion/station-host/host_sessions/src/pool.pion"
    orig_pool = read_text(repo / rel_pool)
    mut_pool = orig_pool.replace(
        "match base_codec::json_parse(self.args) { Ok(v) => v; Err(_) => base_codec::json_null() }",
        "match base_codec::json_parse(self.args) { Ok(_) => base_codec::json_null(); Err(_) => base_codec::json_null() }",
    )
    res_mut_pool = mcp.audit_mcp_tools(repo, overrides={rel_pool: mut_pool, rel_checks: mut_checks}, only_tools={"relays"})
    relays_pool_row = mcp.tool_row(res_mut_pool, "relays")
    _check(
        relays_pool_row is not None and relays_pool_row["status"] == "params_unproven" and "node" in relays_pool_row["params_named_only_elsewhere"],
        f"dropping Ok(v) return in StationTool::run json_parse match must turn relays params_unproven, got {relays_pool_row}",
        failures,
    )
    # Helper body return check: mutating `browser_arguments` to pass empty `[]` into `force_session_field` must turn `browser` (`engine`/`tab`/`url`) unproven!
    rel_bcall = "pion/station-host/host_sessions/src/browser_call.pion"
    orig_bcall = read_text(repo / rel_bcall)
    mut_bcall = orig_bcall.replace(
        "force_session_field(base_codec::json_obj(fields),session)",
        "force_session_field(base_codec::json_obj([]),session)",
    )
    res_mut_bcall = mcp.audit_mcp_tools(repo, overrides={rel_bcall: mut_bcall}, only_tools={"browser"})
    browser_row = mcp.tool_row(res_mut_bcall, "browser")
    _check(
        browser_row is not None
        and browser_row["status"] == "params_unproven"
        and {"engine", "tab", "url"} <= set(browser_row["params_named_only_elsewhere"]),
        f"dropping fields in browser_arguments -> force_session_field must turn browser params_unproven, got {browser_row}",
        failures,
    )
    # Copy-loop filter checks (fail-closed):
    # 1. Filtering `"url"` alongside `"session"` in `force_session_field` must exclude `"url"` so `browser` turns `params_unproven` with `"url"`.
    rel_devc = "pion/station-host/host_sessions/src/mcp_devices_connects.pion"
    orig_devc = read_text(repo / rel_devc)
    mut_devc_url = orig_devc.replace(
        'if pair.0 != "session" { next.push(pair) }',
        'if pair.0 != "session" && pair.0 != "url" { next.push(pair) }',
    )
    res_mut_devc_url = mcp.audit_mcp_tools(repo, overrides={rel_devc: mut_devc_url}, only_tools={"browser"})
    browser_url_row = mcp.tool_row(res_mut_devc_url, "browser")
    _check(
        browser_url_row is not None
        and browser_url_row["status"] == "params_unproven"
        and "url" in browser_url_row["params_named_only_elsewhere"],
        f"filtering out url in force_session_field must turn browser params_unproven with url, got {browser_url_row}",
        failures,
    )
    # 2. Unknown filter condition `if keep(pair.0) { next.push(pair) }` must fail-closed and propagate zero taint.
    mut_devc_unk = orig_devc.replace(
        'if pair.0 != "session" { next.push(pair) }',
        'if keep(pair.0) { next.push(pair) }',
    )
    res_mut_devc_unk = mcp.audit_mcp_tools(repo, overrides={rel_devc: mut_devc_unk}, only_tools={"browser"})
    browser_unk_row = mcp.tool_row(res_mut_devc_unk, "browser")
    _check(
        browser_unk_row is not None
        and browser_unk_row["status"] == "params_unproven"
        and {"engine", "tab", "url"} <= set(browser_unk_row["params_named_only_elsewhere"]),
        f"unknown filter condition if keep(pair.0) must fail-closed and turn browser params_unproven, got {browser_unk_row}",
        failures,
    )
    _check(
        e["missing_count"] == 0 and e["exposed_not_dispatched_count"] == 0,
        f"Part E must have zero missing and zero exposed_not_dispatched tools, got missing={e['missing_count']} exposed_not_dispatched={e['exposed_not_dispatched_count']}",
        failures,
    )
    n += 13

    # F: all three Pion roots scanned; the known dirsync stub in pion/station/packages is found.
    _check(f["scanned_roots"] == ["pion/station-host", "pion/station-main/packages", "pion/station/packages"], "Part F scans all three Pion roots", failures)
    stub_lines = [(rel(repo, p), i) for p in pion_prod_files(repo, ("pion/station/packages",)) for i, ln in enumerate(read_text(p).splitlines(), 1) if "not implemented" in ln and not ln.strip().startswith("//")]
    for fl in stub_lines:
        _check(any((x["file"], x["line"]) == fl for x in f["findings"]), f"Part F finds the stub at {fl[0]}:{fl[1]}", failures)
    n += 2

    # Sums and serialization.
    _check(b["ledger"]["errors"] == [], f"Part B test coverage ledgers have zero errors: {b['ledger']['errors'][:5]}", failures)
    # Every `pion/station-host/tests/e2e/*.test.ts` cited in a coverage ledger must actually execute in a
    # `.github/workflows/*.yml` `run:` block (never satisfied merely by appearing under `paths:` or comments;
    # `blackbox-http-*.test.ts` is executed via `run-node-http-blackbox.mjs`).
    # Shrink-only (只减不增) legacy exemptions — pre-existing ledger-cited E2E suites not yet wired into a workflow:
    # - lock-logins-parity.test.ts: pre-existing lock/logins E2E suite awaiting workflow wiring
    # - profiles-residual-parity.test.ts: pre-existing profiles residual E2E suite awaiting workflow wiring
    # - weixin-worker.test.ts: pre-existing WeChat worker E2E suite awaiting workflow wiring
    legacy_unwired_e2e = frozenset({
        "pion/station-host/tests/e2e/lock-logins-parity.test.ts",
        "pion/station-host/tests/e2e/profiles-residual-parity.test.ts",
        "pion/station-host/tests/e2e/weixin-worker.test.ts",
    })
    wf_dir = repo / ".github" / "workflows"
    wf_run_lines: list[str] = []
    for p in sorted(wf_dir.glob("*.yml")):
        run_indent: int | None = None
        for raw_line in read_text(p).splitlines():
            stripped = raw_line.lstrip()
            indent = len(raw_line) - len(stripped)
            if run_indent is not None:
                if stripped and indent <= run_indent:
                    run_indent = None
                else:
                    if stripped and not stripped.startswith("#"):
                        wf_run_lines.append(stripped)
                    continue
            if stripped.startswith("#") or not stripped:
                continue
            m_run = re.match(r"^(?:-\s+)?(?:run|files):\s*(.*)$", stripped)
            if m_run:
                rhs = m_run.group(1).strip()
                if rhs and rhs[0] in ("|", ">"):
                    run_indent = indent
                elif rhs:
                    wf_run_lines.append(rhs)
    wf_exec_text = "\n".join(wf_run_lines)
    workflow = read_text(wf_dir / "pion-station-main.yml")
    suites = json.loads(read_text(repo / "pion/station-host/tests/ci-tap-suites.json"))
    verified = _verified_tap_suites(workflow, set(suites))
    tap_files = {path for name in verified for path in suites[name]["files"]}
    _check(verified == set(suites), f"station suites without a verified run: {sorted(set(suites) - verified)}", failures)
    n += 1

    # A manifest entry alone, a load alone, and a command without its matching check prove nothing.
    sample = """
jobs:
  example:
        run: |
          source /dev/stdin <<< "$TAP_SUITES"
          load_suite token:sample
          node --test --test-reporter=tap "${suite_args[@]}" > "sample.tap"
          verify_suite token:sample "sample.tap"
"""
    for mutation in (sample, sample.split("node --test")[0], sample.replace("node --test", "# node --test"),
                     sample.replace("verify_suite", "# verify_suite"), sample.replace('sample.tap"', 'other.tap"', 1)):
        expected = {"token:sample"} if mutation == sample else set()
        actual = _verified_tap_suites(mutation, {"token:sample", "token:unused"})
        _check(actual == expected, f"expected only executed and verified suites {expected}, got {actual}: {mutation}", failures)
        n += 1
    cited_e2e: set[str] = set()
    for led in part_b.discover_ledger_files(repo):
        data = json.loads(read_text(led))
        entries = data if isinstance(data, list) else (data.get("entries") or data.get("tests") or [])
        for entry in entries:
            for ref in (entry.get("pion_tests") or entry.get("pion_refs") or []):
                f_ref = ref.get("file", "") if isinstance(ref, dict) else (ref.split("::")[0] if isinstance(ref, str) else "")
                if f_ref.startswith("pion/station-host/tests/e2e/") and f_ref.endswith(".test.ts"):
                    cited_e2e.add(f_ref)
    unwired_e2e = sorted(
        f_ref
        for f_ref in cited_e2e
        if f_ref not in wf_exec_text
        and f_ref not in tap_files
        and not f_ref.startswith("pion/station-host/tests/e2e/blackbox-http-")
        and f_ref not in legacy_unwired_e2e
    )
    _check(
        unwired_e2e == [],
        f"Part B ledger cites tests/e2e/*.test.ts not executed in .github/workflows/*.yml: {unwired_e2e}",
        failures,
    )
    _check(sum(v["count"] for v in b["burndown"].values()) == b["total_tests"], "Part B burndown sums", failures)
    _check(sum(a["status_counts"].values()) == a["total_files"] == len(a["files"]), "Part A sums", failures)
    _check(sum(b["by_pion_status"].values()) == b["total_tests"] == len(b["tests"]), "Part B sums", failures)
    _check(c["covered_count"] + c["stub_501_count"] + c["missing_count"] == c["total_node_routes"] == len(c["routes"]), "Part C sums", failures)
    _check(d["covered_count"] + d["missing_count"] == d["total_node_rpcs"] == len(d["rpcs"]) - len(d.get("other_role", [])), "Part D sums", failures)
    _check(sum(e[f"{k}_count"] for k in mcp.STATUSES) == e["total_node_tools"], "Part E sums", failures)
    _check(f["total_findings"] == len(f["findings"]) == sum(f["by_tier"].values()), "Part F sums", failures)
    _check(json.dumps(report, sort_keys=True) == json.dumps(json.loads(json.dumps(report)), sort_keys=True), "report round-trips as JSON", failures)
    _check("## A." in format_summary(report) and "## F." in format_summary(report), "summary renders", failures)
    n += 11
    return n
