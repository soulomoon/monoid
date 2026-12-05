"""`--self-test`: the audit's own regression checks, so the ruler cannot quietly start lying.

Fixtures (synthetic sources fed to the same extractors) pin each rule against a false "covered": a prefix-served
method with no handler, a method a Pion file only sends, a test that only names a Pion binary, a JSON schema's quoted
keys, a regex alternation, member dispatch idioms. Goldens on this repository pin the cases the audit once got wrong,
each stated with the condition it holds under (checked by a plain search independent of the extractor), so a real fix
in the station updates the golden by itself rather than failing it."""

from __future__ import annotations

import json
import re
import tempfile
from pathlib import Path
from typing import Any

from . import mcp, node_routes, part_b, pion_routes, rpcs, stubs
from .common import pion_prod_files, read_text, rel, walk_files
from .part_c import route_status
from .regex_paths import expand
from .report import format_summary


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def fixtures(failures: list[str]) -> int:
    n = 0

    # Regex routes: an alternation is a route each; the trailing `(?:\/.*)?` is dropped.
    got = expand(r"^\/*sessions\/+([^/]+)\/+(stop|cancel-retry|retry|reassign|evict|warm|compact|clear|settings)(?:\/.*)?$")
    _check(len(got) == 9 and "/sessions/:p/cancel-retry" in got, f"alternation expands to 9 routes, got {got}", failures)
    got = expand(r"^\/*threads\/+([^/]+)\/+(read|hidden|muted|title|keep|dismissed|closed-card)(?:\/.*)?$")
    _check(len(got) == 7 and "/threads/:p/closed-card" in got, f"alternation expands to 7 routes, got {got}", failures)
    n += 2

    # Part D: a prefix serve covers nothing by itself; a client's request literal is never a handler.
    pion = rpcs.pion_served([
        ("pion/station-host/host_upkeep/src/share.pion", 'fn start(plane : P) -> Unit { let _ = plane.serve(["share."],base_codec::json_obj([]),h,0L) }\n'
         'fn serve(r : Req) -> Unit {\n  match r.method {\n    "share.status" => status(r)\n    _ => r.answer(Err("unknown"))\n  }\n}\n'),
        ("pion/station-host/host_sessions/src/member_rigs.pion", 'fn ask_log(p : P) -> Unit { let rpc = base_codec::json_obj([("method", base_codec::json_str("rig.log"))]) ; p.ask(rpc) }\n'),
    ])
    node = rpcs.node_served([("station/src/share/index.ts", 'switch (method) { case "share.status": return 1; case "share.slotClaim": return 2; }\n'),
                             ("station/src/rig/module.ts", 'switch (r.method) { case "rig.log": return 3; }\n')])
    res = {x["method"]: x["status"] for x in rpcs.compare(node, pion, [], set())["rpcs"]}
    _check(res.get("share.status") == "covered", f"share.status with an arm is covered, got {res}", failures)
    _check(res.get("share.slotClaim") == "missing", f"share.slotClaim behind a bare share. prefix is missing, got {res}", failures)
    _check(res.get("rig.log") == "missing", f"rig.log only sent (json_str) is missing, got {res}", failures)
    n += 3

    # Part E: JSON-quoted schema keys.
    tools = mcp.node_tools_of([("station/src/tools/x.ts", 'export const X = {\n  name: "chat_post",\n  inputSchema: {\n    "type": "object",\n    "properties": {\n'
                                '      "to": { "type": "string", "description": "a {brace} in words" },\n      "text": { "type": "string" },\n'
                                '      "card": { "type": "object", "properties": { "inner": { "type": "string" } } }\n    }\n  }\n};\n'
                                'export const Y = { name: "plain", inputSchema: { type: "object", properties: { a: { type: "string" }, b: {} } } };\n')])
    by = {t["name"]: t["params"] for t in tools}
    _check(by.get("chat_post") == ["card", "text", "to"], f"quoted JSON schema keys are read, got {by}", failures)
    _check(by.get("plain") == ["a", "b"], f"bare schema keys are read, got {by}", failures)
    n += 2

    # Part E: dispatch is only what `tools/call` answers, never what `tools/list` or a predicate names.
    mcp_src = '''fn is_devices_tool(name : String) -> Bool {
  name == "device_list" || name == "device_use"
}
fn is_hidden_devices_tool(name : String) -> Bool {
  name == "phone_use"
}
fn mcp_visible_decls() -> Array[ToolDecl] {
  let is_plane = decl.name == "relays" || decl.name == "station_list"
  if is_plane || is_devices_tool(decl.name) { decls.push(decl) }
  decls
}
fn mcp(req : Req) -> Option[Reply] {
  let result = match req.method {
    "tools/call" => match call(params) {
      Ok(raw) => {
        let mut call_name = raw.name
        if call_name=="session_send" || call_name=="relays" { owner.inbox_changed=true }
        match call_name {
          "station_list" => list(coerced)
          _ => match call_devices(call_name, coerced) { Some(r) => r; None => text_result("unknown", true) }
        }
      }
    }
  }
}
fn call_devices(name : String, args : Json) -> Option[Json] {
  if is_devices_tool(name) || is_hidden_devices_tool(name) {
    return Some(devices(args))
  }
  None
}
'''
    side = mcp.pion_mcp_sides_of([("pion/station-host/host_sessions/src/mcp.pion", mcp_src)], ['pub fn hidden_tools() -> Array[String] {\n  ["phone_use"]\n}\n'])
    _check("relays" in side["exposed"] and "relays" not in side["arms"], f"relays only listed (and flagged) is not dispatched: {sorted(side['arms'])}", failures)
    _check("session_send" not in side["arms"], "a name test that only sets a flag is no dispatch", failures)
    _check({"station_list", "device_list", "device_use", "phone_use"} <= set(side["arms"]), f"arms and predicate branches dispatch: {sorted(side['arms'])}", failures)
    _check("phone_use" in side["hidden"] and "phone_use" not in side["exposed"], "a hidden tool is hidden, not exposed", failures)
    n += 4

    # Part D: a method a library only turns into an enum variant nobody matches on is not served; `terminal_hub.pion`
    # is no hub protocol file.
    pion_v = rpcs.pion_served([
        ("pion/station-main/packages/station_connects/src/comma.pion", 'fn step(method : String) -> Step {\n  if method == "cmft.dispatch" {\n    return CommaStep::CmftDispatch(Req::{ id: id })\n  }\n  if method == "task.say" {\n    return CommaStep::Say(x)\n  }\n}\n'),
        ("pion/station-host/host_connects/src/comma_worker.pion", 'fn run(s : CommaStep) -> Unit {\n  match s {\n    Say(x) => say(x)\n    _ => ()\n  }\n}\n'),
        ("pion/station-host/host_connects/src/terminal_hub.pion", 'fn f(kind : String) -> Unit { if kind == "welcome" { return } }\n'),
    ])
    node_v = rpcs.node_served([("station/src/comma/surface.ts", 'switch (m.method) { case "cmft.dispatch": return 1; case "task.say": return 2; }\n')])
    res_v = {x["method"]: x["status"] for x in rpcs.compare(node_v, pion_v, ["welcome"], {"welcome"})["rpcs"]}
    _check(res_v.get("cmft.dispatch") == "missing", f"a dispatch nothing consumes is missing, got {res_v}", failures)
    _check(res_v.get("task.say") == "covered", f"a dispatch whose variant is matched on is covered, got {res_v}", failures)
    _check(res_v.get("welcome") == "missing", f"terminal_hub.pion is no hub protocol file, got {res_v}", failures)
    n += 3

    # A mount's evidence holds however its caller is spaced.
    _check(bool(pion_routes._loose("path.slice(6,path.length())").search("path.slice( 6, path.length() )")), "mount evidence ignores spacing", failures)
    n += 1

    # Part B: naming a binary or importing the reader is not running it; resolving and spawning it is.
    res_b = {"mbStationBinary": "station", "pionBinary": "reader"}
    _check(part_b.launch_evidence('import { read } from "../src/read/pool.ts";\nconst names = ["natives/stillfail-station-pion", "stillfail-pion"];\n', res_b)[0] is None,
           "a test that only names stillfail-station-pion runs nothing", failures)
    _check(part_b.launch_evidence('const binary = mbStationBinary();\nif (binary !== null) assert.ok(existsSync(binary));\n', res_b)[0] is None,
           "a test that only checks the binary exists runs nothing", failures)
    _check(part_b.launch_evidence('const binary = mbStationBinary();\nconst child = spawn(binary!, ["run"]);\n', res_b)[0] == "station",
           "a test that spawns the resolved Pion station runs it", failures)
    n += 3

    # Part C, Pion side: the member door's idioms, and a refusal-only branch never a route.
    src = '''fn member_route(ask : host_mesh::MemberAsk, path : String) -> host_http::Reply {
  let parts = path.split("/")
  let n = parts.length()
  let key = if n >= 3 && parts[1] == "sessions" { parts[2] } else { "" }
  if ask.method == "GET" && path == "/copies/settings" { return reply(200, "{}") }
  match (ask.method,n) {
    ("POST",4) if key != "" && parts[3] == "archive" => reply(200,"{}")
    ("GET",4) if key != "" && parts[3] == "uses" => said(404,"no")
    _ => said(404, "this station does not serve it")
  }
}
fn drive(ask : host_mesh::MemberAsk, path : String) -> Option[host_http::Reply] {
  let action = match (ask.method,path) {
    ("GET","/drive/deny") => {
      return Some(
        said(405, "no"),
      )
    }
    ("GET","/drive") => "get"
    ("POST","/drive/zip") | ("POST","/drive/stage") => "zip"
    _ => return Some(said(404,"no"))
  }
  Some(reply(200, action))
}
fn profile(ask : host_mesh::MemberAsk, path : String) -> Option[host_http::Reply] {
  if ask.method != "POST" || !path.starts_with("/profiles/") { return None }
  let parts = path.split("/")
  if parts.length() != 4 { return None }
  let action = parts[3]
  if action != "check" && action != "quota" { return None }
  match action {
    "check" => Some(said(501, "not yet"))
    _ => Some(reply(200, "{}"))
  }
}
'''
    routes, _ = pion_routes.member_routes_of([("pion/station-host/host_sessions/src/fixture.pion", src)], [])
    got_c = {r["canonical"]: r["is_501"] for r in routes}
    want = {"GET /copies/settings": False, "POST /sessions/:p/archive": False, "GET /drive": False, "POST /drive/zip": False,
            "POST /drive/stage": False, "POST /profiles/:p/check": True, "POST /profiles/:p/quota": False}
    for k, v in want.items():
        _check(k in got_c and got_c[k] == v, f"member fixture route {k} (501={v}), got {sorted(got_c)}", failures)
    _check("GET /sessions/:p/uses" not in got_c, "a branch that only refuses is no route", failures)
    _check("GET /drive/deny" not in got_c, "a refusal spanning lines is no route", failures)
    _check(not any(k.startswith("GET /profiles") for k in got_c), "a method guard holds after it (no GET under POST-only)", failures)
    n += len(want) + 3

    # Part F: string literals stripped, 3-tier classification, multiline/blank-line stubs, and same-line/closed-if/multiline 503.
    stub_fx = stubs.scan_stubs_of([
        ("pion/station-host/host_sessions/src/fx.pion",
         'fn f() -> Unit {\n'
         '  io_eprintln(w, "upstream returned 501 not implemented")\n'
         '  let msg = "501 not implemented in docs"\n'
         '  return reply(501, "{}")\n'
         '  if !ready { return said(503, "service temporarily unavailable") }\n'
         '  let x = ("gpus", base_codec::json_arr([]))\n'
         '}\n'),
    ])
    _check(stub_fx["by_tier"] == {"stub": 1, "needs_review": 1, "runtime_guard": 1},
           f"Part F strips string/log false positives and classifies 3 tiers, got {stub_fx}", failures)
    for sep in ("", "\n"):
        ml = stubs.scan_stubs_of([("x.pion", 'fn f() -> Result[Unit,String] {\n  return Err(\n' + sep + '    "not implemented"\n  )\n}')])
        _check(ml["by_tier"]["stub"] == 1, f"multiline Err with sep={sep!r} is classified as stub: {ml}", failures)
    for src_503 in (
        'fn handle() -> Reply {\n  return said(503,"feature unavailable")\n}',
        'fn handle() -> Reply {\n  return said(503,\n    "feature unavailable")\n}',
        'fn handle() -> Reply {\n  return said(503,\n    #|feature unavailable\n  )\n}',
        'fn handle() -> Reply {\n  return host_http::Reply::{status:503,\n    body:"feature unavailable"}\n}',
        'fn handle(verbose : Bool) -> Reply {\n  if verbose { log_access() }\n  return said(503,"feature unavailable")\n}',
        'fn handle(verbose : Bool) -> Reply {\n  if verbose { log_access() }; return said(503,"feature unavailable")\n}',
    ):
        u503 = stubs.scan_stubs_of([("x.pion", src_503)])["findings"]
        _check(bool(u503) and all(x["tier"] != "runtime_guard" for x in u503), f"unguarded 503 is not runtime_guard: {u503}", failures)
    g503_raw = stubs.scan_stubs_of([("x.pion", 'fn handle(ready : Bool) -> Reply {\n  if !ready {\n    return said(503,\n      #|service unavailable\n    )\n  }\n  reply(200, "{}")\n}')])["findings"]
    _check(len(g503_raw) == 1 and g503_raw[0]["kind"] == "http_503_stub" and g503_raw[0]["tier"] == "runtime_guard",
           f"guarded said(503, #|...) is classified as runtime_guard: {g503_raw}", failures)
    log_sep = stubs.scan_stubs_of([("x.pion", 'fn handle(w : World) -> Reply {\n  let result = reply(200,"ok")\n  io_eprintln(w,"example not implemented")\n  result\n}')])["findings"]
    _check(not log_sep, f"log call in separate statement after reply(200) is not a stub: {log_sep}", failures)
    log_503 = stubs.scan_stubs_of([("x.pion", 'fn trace(w : World) -> Unit {\n  log_status(w, 503, "feature unavailable")\n}\n')])["findings"]
    _check(not log_503, f"log_status(w, 503, ...) is not an HTTP 503 response: {log_503}", failures)
    ml_str = stubs.scan_stubs_of([("x.pion", 'pub let EX : String =\n#|reply(501, "example")\n#|return Err("not implemented")\n')])["findings"]
    _check(not ml_str, f"Pion #| multiline string literal is not a stub: {ml_str}", failures)
    raw_ref = stubs.scan_stubs_of([("x.pion", 'fn f() -> Result[Unit, String] {\n  Err(\n    #|not implemented\n  )\n}\n')])["findings"]
    _check(len(raw_ref) == 1 and raw_ref[0]["kind"] == "not_implemented", f"Err(#|not implemented) is still caught as stub: {raw_ref}", failures)
    n += 14

    # Part B: ledger validation catches duplicates, missing node_test, ghost/docstring/regex/markdown pion_ref, bad rows, nested dirs, and >800 lines.
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        (tmp / "station" / "test").mkdir(parents=True)
        (tmp / "pion" / "t").mkdir(parents=True)
        (tmp / "pion" / "t" / "real_test.pion").write_text('test "real case" { () }\n', encoding="utf-8")
        led1 = tmp / "test_coverage_a.json"
        led2 = tmp / "test_coverage_b.json"
        led_big = tmp / "test_coverage_big.json"
        led1.write_text(json.dumps([
            {"ts_file": "station/test/a.test.ts", "status": "ported_new",
             "pion_tests": [{"file": "pion/t/real_test.pion", "test": "real case"}]},
            {"ts_file": "station/test/ghost.test.ts", "status": "partial",
             "pion_tests": [{"file": "pion/t/real_test.pion", "test": "nonexistent test"}]},
        ]), encoding="utf-8")
        led2.write_text(json.dumps({"entries": [
            {"ts_file": "station/test/a.test.ts", "status": "partial",
             "pion_tests": [{"file": "pion/t/missing_file.pion", "test": "x"}]},
        ]}), encoding="utf-8")
        led_big.write_text("[\n" + "\n" * 805 + "]\n", encoding="utf-8")
        v = part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led1, led2, led_big])
        errs = "\n".join(v["errors"])
        _check("duplicate node_test" in errs, f"ledger catches duplicate node_test: {v['errors']}", failures)
        _check("does not exist in station/test" in errs, f"ledger catches missing node_test: {v['errors']}", failures)
        _check("missing test" in errs and "missing pion_ref file" in errs, f"ledger catches ghost pion_ref: {v['errors']}", failures)
        _check("exceeds limit 800" in errs, f"ledger catches >800-line JSON: {v['errors']}", failures)
        ts_lit = tmp / "example.test.ts"
        ts_lit.write_text('const doc = \'test("imaginary", () => {})\';\n', encoding="utf-8")
        led_lit = tmp / "test_coverage_lit.json"
        led_lit.write_text(json.dumps({"files": [{"ts_file": "a.test.ts", "status": "ported_new", "pion_refs": [{"file": ts_lit.name, "test": "imaginary"}]}]}), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_lit])["errors"]),
               "ledger rejects ghost test name inside TS string literal", failures)
        led_bad = tmp / "test_coverage_bad.json"
        led_bad.write_text(json.dumps({"entries": ["corrupted-row"]}), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, set(), [led_bad])["errors"]),
               "ledger rejects non-dict corrupted entry row", failures)
        nested = tmp / "pion" / "station-host" / "tests" / "matrix"
        nested.mkdir(parents=True)
        (nested / "test_coverage_extra.json").write_text(json.dumps([{"ts_file": "ghost.test.ts", "status": "partial"}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, set())["errors"]),
               "ledger discovery recurses into nested subdirectories", failures)
        ts_re = tmp / "regex.test.ts"
        ts_re.write_text('const pattern = /test("invented")/;\n', encoding="utf-8")
        led_re = tmp / "test_coverage_re.json"
        led_re.write_text(json.dumps([{"node_test": "a.test.ts", "status": "ported_new", "pion_refs": [{"file": ts_re.name, "test": "invented"}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_re])["errors"]),
               "ledger rejects ghost test name inside TS regex literal", failures)
        (tmp / "README.md").write_text('Example:\n```pion\ntest "example only" { () }\n```\n', encoding="utf-8")
        led_md = tmp / "test_coverage_md.json"
        led_md.write_text(json.dumps([{"node_test": "a.test.ts", "status": "ported_new", "pion_refs": [{"file": "README.md", "test": "example only"}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_md])["errors"]),
               "ledger rejects markdown/non-test file citation", failures)
        # Python target uses AST (real def accepted, comment ignored) & self-citation rejected.
        py_t = tmp / "test_demo.py"
        py_t.write_text('# test "doc only"\ndef test_real():\n    assert True\n', encoding="utf-8")
        led_py_ok = tmp / "test_coverage_py_ok.json"
        led_py_ok.write_text(json.dumps([{"node_test": "a.test.ts", "status": "ported_new", "pion_refs": [{"file": py_t.name, "test": "test_real"}]}]), encoding="utf-8")
        led_py_bad = tmp / "test_coverage_py_bad.json"
        led_py_bad.write_text(json.dumps([{"node_test": "a.test.ts", "status": "ported_new", "pion_refs": [{"file": py_t.name, "test": "doc only"}]}]), encoding="utf-8")
        _check(not part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_py_ok])["errors"],
               "ledger accepts real Python def via AST", failures)
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_py_bad])["errors"]),
               "ledger rejects comment-only Python test name", failures)
        self_ts = tmp / "station" / "test" / "a.test.ts"
        self_ts.write_text('test("self", () => {});\n', encoding="utf-8")
        led_self = tmp / "test_coverage_self.json"
        led_self.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": "station/test/a.test.ts", "test": "self"}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_self], pion_covered_node_tests=set())["errors"]),
               "ledger rejects Node-only test self-citation", failures)
        led_empty = tmp / "test_coverage_empty.json"
        led_empty.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": []}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_empty])["errors"]),
               "ledger rejects ported_new with empty pion_tests", failures)
        py_helper = tmp / "common.py"
        py_helper.write_text("def read_text():\n    return ''\n", encoding="utf-8")
        led_py_helper = tmp / "test_coverage_py_helper.json"
        led_py_helper.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": "common.py", "test": "read_text"}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_py_helper])["errors"]),
               "ledger rejects non-test Python production helper", failures)
        prod_pion = tmp / "pion" / "t" / "prod.pion"
        prod_pion.write_text("fn helper() -> Unit { () }\n", encoding="utf-8")
        led_file_only = tmp / "test_coverage_file_only.json"
        led_file_only.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": "pion/t/prod.pion"}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_file_only])["errors"]),
               "ledger rejects file-only citation with zero declared tests", failures)
        empty_suite = tmp / "empty_suite.test.mjs"
        empty_suite.write_text('import {describe} from "node:test";\ndescribe("suite", () => {});\n', encoding="utf-8")
        led_empty_suite = tmp / "test_coverage_empty_suite.json"
        led_empty_suite.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": empty_suite.name}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_empty_suite])["errors"]),
               "ledger rejects file-only JS/TS citation with only empty describe()", failures)
        real_suite = tmp / "real_suite.test.mjs"
        real_suite.write_text('import {describe, test} from "node:test";\ndescribe("suite", () => { test("reads", () => {}); });\n', encoding="utf-8")
        led_real_suite = tmp / "test_coverage_real_suite.json"
        led_real_suite.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": real_suite.name}]}]), encoding="utf-8")
        _check(not part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_real_suite])["errors"],
               "ledger accepts file-only JS/TS citation with real test() inside describe()", failures)
        skip_suite = tmp / "skip_suite.test.mjs"
        skip_suite.write_text('import {test} from "node:test";\ntest.todo("p");\ntest.skip("s", () => {});\n', encoding="utf-8")
        led_skip = tmp / "test_coverage_skip.json"
        led_skip.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": skip_suite.name}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_skip])["errors"]),
               "ledger rejects test.skip()/test.todo() non-runnable cases", failures)
        opts_suite = tmp / "opts_suite.test.mjs"
        opts_suite.write_text(
            'import {test} from "node:test";\n'
            'const skip = false;\n'
            'test("ok", {skip: false}, () => {});\n'
            'test("qok", {"skip": false}, () => {});\n'
            'test("dyn", {skip: skip, timeout: 90_000}, () => {});\n'
            'test("sk", {skip: true}, () => {});\n'
            'test("qsk", {"skip": true}, () => {});\n'
            'test("td", {todo: true});\n',
            encoding="utf-8",
        )
        led_opts_ok = tmp / "test_coverage_opts_ok.json"
        led_opts_ok.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": opts_suite.name, "test": "ok"}, {"file": opts_suite.name, "test": "qok"}, {"file": opts_suite.name, "test": "dyn"}]}]), encoding="utf-8")
        led_opts_sk = tmp / "test_coverage_opts_sk.json"
        led_opts_sk.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": opts_suite.name, "test": "sk"}]}]), encoding="utf-8")
        led_opts_qsk = tmp / "test_coverage_opts_qsk.json"
        led_opts_qsk.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": opts_suite.name, "test": "qsk"}]}]), encoding="utf-8")
        led_opts_td = tmp / "test_coverage_opts_td.json"
        led_opts_td.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": opts_suite.name, "test": "td"}]}]), encoding="utf-8")
        led_alias = tmp / "test_coverage_alias.json"
        led_alias.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": "pion/../station/test/a.test.ts"}]}]), encoding="utf-8")
        _check(not part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_opts_ok])["errors"],
               "ledger accepts test(..., {skip: false} / {'skip': false} / {skip: skip}, fn)", failures)
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_opts_sk])["errors"]),
               "ledger rejects test(..., {skip: true}, fn)", failures)
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_opts_qsk])["errors"]),
               'ledger rejects test(..., {"skip": true}, fn)', failures)
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_opts_td])["errors"]),
               "ledger rejects test(..., {todo: true})", failures)
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_alias])["errors"]),
               "ledger rejects non-canonical .. path alias", failures)
        ml_pion = tmp / "pion" / "t" / "ml_test.pion"
        ml_pion.write_text('pub let DOC : String = #|test "doc only" { () }\n', encoding="utf-8")
        led_ml = tmp / "test_coverage_ml.json"
        led_ml.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": "pion/t/ml_test.pion", "test": "doc only"}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_ml], pion_covered_node_tests=set())["errors"]),
               "ledger rejects test inside inline Pion #| raw string literal", failures)
        (tmp / "client" / "test").mkdir(parents=True)
        (tmp / "client" / "test" / "c.test.ts").write_text('test("client case", () => {});\n', encoding="utf-8")
        led_cli = tmp / "test_coverage_cli.json"
        led_cli.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": "client/test/c.test.ts", "test": "client case"}]}]), encoding="utf-8")
        _check(bool(part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_cli], pion_covered_node_tests=set())["errors"]),
               "ledger rejects non-pion client test path", failures)
        # G4 scale gate path in station/side/ is allowed as Pion evidence.
        (tmp / "station" / "side").mkdir(parents=True)
        (tmp / "station" / "side" / "pion-scale-gate.test.ts").write_text('test("g4 scale", () => {});\n', encoding="utf-8")
        led_g4 = tmp / "test_coverage_g4.json"
        led_g4.write_text(json.dumps([{"ts_file": "station/test/a.test.ts", "status": "ported_new", "pion_tests": [{"file": "station/side/pion-scale-gate.test.ts", "test": "g4 scale"}]}]), encoding="utf-8")
        _check(not part_b.validate_ledgers(tmp, {"station/test/a.test.ts"}, [led_g4], pion_covered_node_tests=set())["errors"],
               "ledger accepts station/side/pion-scale-gate.test.ts as Pion evidence", failures)
        n += 27
    return n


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
    pion_txt = {rel(repo, p): read_text(p) for p in pion_prod_files(repo)}
    for x in d["rpcs"]:
        if x["status"] == "covered" and x["kind"] not in ("hub_frame_out",):
            q = re.escape(x["method"])
            if not any(re.search(r'(?:==\s*"' + q + r'"|"' + q + r'"\s*(?:=>|\|)|serve\(|SERVED)', pion_txt.get(h, "")) for h in x["pion_handlers"]):
                failures.append(f"rpc {x['method']} covered without a dispatch in {x['pion_handlers']}")
    n += 1

    # D: a hub frame of another role is set apart; the station's own requests and their answers never are.
    role = {x["method"]: x["status"] for x in d["rpcs"] if x["kind"].startswith("hub_frame")}
    for m in ("wake.pending", "wake.fail", "client.stations", "client.stations.ok", "client.life"):
        _check(role.get(m) == "other_role", f"hub frame {m} is another role's, got {role.get(m)}", failures)
    for m in ("sleep.req", "sleep.ok", "sleep.rejected", "fanout.ask", "fanout.ask.ok", "state.put", "state.put.ok", "wake.task", "inbox.ack", "reply"):
        _check(role.get(m) not in (None, "other_role"), f"hub frame {m} is the station's, got {role.get(m)}", failures)
    n += 15

    # D: a method a library only parses is missing while the host matches on nothing it is turned into.
    host_txt = "\n".join(pion_txt[k] for k in pion_txt if k.startswith("pion/station-host/"))
    cmft = next((x["status"] for x in d["rpcs"] if x["method"] == "cmft.dispatch"), None)
    if "CmftDispatch" not in host_txt:
        _check(cmft == "missing", "cmft.dispatch, parsed but never consumed, is missing", failures)
    else:
        _check(cmft == "covered", f"cmft.dispatch, which the host consumes, is covered, got {cmft}", failures)
    n += 1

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

    # A: a module with routes, requests or tools not carried is never covered.
    flagged = {x["path"].split("/")[2] for x in a["files"] if x["not_carried"] and x["path"].count("/") >= 3}
    for x in a["files"]:
        if x["status"] == "covered" and x["subdir"] in flagged:
            failures.append(f"{x['path']} covered while its module has items not carried")
    for sub, chk in a["map_check"].items():
        _check(not chk["absent"], f"every counterpart named for {sub} exists: {chk['absent']}", failures)
    n += 2

    # F: all three Pion roots scanned; the known dirsync stub in pion/station/packages is found.
    _check(f["scanned_roots"] == ["pion/station-host", "pion/station-main/packages", "pion/station/packages"], "Part F scans all three Pion roots", failures)
    stub_lines = [(rel(repo, p), i) for p in pion_prod_files(repo, ("pion/station/packages",)) for i, ln in enumerate(read_text(p).splitlines(), 1) if "not implemented" in ln and not ln.strip().startswith("//")]
    for fl in stub_lines:
        _check(any((x["file"], x["line"]) == fl for x in f["findings"]), f"Part F finds the stub at {fl[0]}:{fl[1]}", failures)
    n += 2

    # Sums and serialization.
    _check(b["ledger"]["errors"] == [], f"Part B test coverage ledgers have zero errors: {b['ledger']['errors'][:5]}", failures)
    _check(sum(v["count"] for v in b["burndown"].values()) == b["total_tests"], "Part B burndown sums", failures)
    _check(sum(a["status_counts"].values()) == a["total_files"] == len(a["files"]), "Part A sums", failures)
    _check(sum(b["by_pion_status"].values()) == b["total_tests"] == len(b["tests"]), "Part B sums", failures)
    _check(c["covered_count"] + c["stub_501_count"] + c["missing_count"] == c["total_node_routes"] == len(c["routes"]), "Part C sums", failures)
    _check(d["covered_count"] + d["missing_count"] == d["total_node_rpcs"] == len(d["rpcs"]) - len(d.get("other_role", [])), "Part D sums", failures)
    _check(sum(e[f"{k}_count"] for k in mcp.STATUSES) == e["total_node_tools"], "Part E sums", failures)
    _check(f["total_findings"] == len(f["findings"]) == sum(f["by_tier"].values()), "Part F sums", failures)
    _check(json.dumps(report, sort_keys=True) == json.dumps(json.loads(json.dumps(report)), sort_keys=True), "report round-trips as JSON", failures)
    _check("## A." in format_summary(report) and "## F." in format_summary(report), "summary renders", failures)
    n += 10
    return n


def run_self_test(repo: Path, report: dict[str, Any]) -> int:
    failures: list[str] = []
    n = fixtures(failures) + goldens(repo, report, failures)
    if failures:
        print("parity_audit self-test FAILED:")
        for x in failures:
            print("  - " + x)
        return 1
    c = report["part_c_http_routes"]
    print(f"parity_audit self-test ok ({n} checks): src={report['part_a_station_src']['total_files']} tests={report['part_b_station_tests']['total_tests']} "
          f"routes={c['total_node_routes']} rpcs={report['part_d_peer_and_hub_rpcs']['total_node_rpcs']} "
          f"mcp={report['part_e_mcp_tools']['total_node_tools']} stubs={report['part_f_stubs_and_501']['total_findings']}")
    return 0
