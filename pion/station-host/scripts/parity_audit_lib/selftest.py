"""`--self-test`: the audit's own regression checks, so the ruler cannot quietly start lying.

Fixtures (synthetic sources fed to the same extractors) pin each rule against a false "covered": a prefix-served
method with no handler, a method a Pion file only sends, a test that only names a Pion binary, a JSON schema's quoted
keys, a regex alternation, member dispatch idioms. Goldens on this repository pin the cases the audit once got wrong,
each stated with the condition it holds under (checked by a plain search independent of the extractor), so a real fix
in the station updates the golden by itself rather than failing it."""

from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

from . import mcp, node_routes, part_b, pion_routes, rpcs, selftest_evidence, selftest_gaps, selftest_goldens, selftest_rpcs, stubs
from .regex_paths import expand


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
    n += 3 + selftest_rpcs.rpcs_fixtures(failures)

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
    _check(mcp._headless_stub('text_result("screen control unavailable on headless host", true)'), "recognizes the legacy headless screen reply", failures)
    _check(mcp._headless_stub('let _ = args\ntext_result("This station is not a Mac; macOS Helper permissions do not apply.", false)'), "recognizes the unconditional legacy permissions reply", failures)
    _check(not mcp._headless_stub('if os != "darwin" { return text_result("This station is not a Mac; macOS Helper permissions do not apply.", false) }\nhelper.report()'), "runtime platform refusal precedes a live permissions handler", failures)
    # Pool/actor/codecgen reachability stays per-tool, package/receiver-scoped, and requires real consumption.
    st_body = 'if self.name == "relays" { return relays_tool(params) }\nif self.name == "feedback_reply" { return feedback_reply_tool(params) }\n'
    _check("relays_tool" in mcp._station_tool_branch(st_body, "relays") and "feedback_reply_tool" not in mcp._station_tool_branch(st_body, "relays"),
           "StationTool::run branch extraction isolates per-tool dispatch", failures)
    fake_hidx = {
        "free_by_pkg": {
            ("host_sessions", "relays_tool"): [("host_sessions", "", "relays_tool", 'let _ = field(p, "node")', [("p", "Json")])],
            ("host_sessions", "handle_browser_json"): [("host_sessions", "", "handle_browser_json", 'self.browser.try_send(BrowserCmd::HandleBrowser(raw, ch))', [("raw", "String")])],
            ("host_sessions", "handle_browser_tool"): [("host_sessions", "", "handle_browser_tool", 'let _ = req.engine\nlet _ = other.tab', [("req", "BrowserToolRequest"), ("other", "OtherObj")])],
        },
        "meth_by_pkg": {},
        "meth_global": {},
        "qidx": {
            "StationTool::run": ("host_sessions", "StationTool", 'let params = base_codec::json_parse(self.args)\n' + st_body, [("self", "StationTool")]),
            "BrowserCall::run": ("host_sessions", "BrowserCall", 'handle_browser_json(self.raw)', [("self", "BrowserCall")]),
            "RemoteCtx::tool_k": ("host_sessions", "RemoteCtx", 'if tool == "station_task" { let _ = field(args, "screen") }\nlet _ = field(args, "path")', [("self", "RemoteCtx"), ("args", "Json")]),
        },
        "struct_fields": {},
        "enum_variants": {},
        "pool_arms": {},
        "actor_arms": {("BrowserCmd", "HandleBrowser"): [("host_sessions", "HandleBrowser(raw, ch)", 'let r = BrowserToolRequest::from_json(raw)\nhandle_browser_tool(r)')]},
        "codec_fields": {"BrowserToolRequest": {"engine", "tab"}},
    }
    h_rel, p_rel = mcp._reach("relays", ['let call = StationTool::{args: coerced}\nwaits.submit(Tool(call))'], fake_hidx)
    _check("node" in p_rel, f"WaitPool Tool(call) reaches relays_tool via actual-to-formal taint, got {p_rel}", failures)
    _h_empty, p_empty = mcp._reach("relays", ['relays_tool(base_codec::json_obj([]))'], fake_hidx)
    _check("node" not in p_empty, f"passing empty json to relays_tool must not prove node, got {p_empty}", failures)
    h_unsub, _ = mcp._reach("relays", ['let _unused = Tool(call)'], fake_hidx)
    _check('"node"' not in h_unsub, "unsubmitted Tool(call) local binding does not reach relays_tool", failures)
    h_fb, p_fb = mcp._reach("feedback_reply", ['let call = StationTool::{args: coerced}\nwaits.submit(Tool(call))'], fake_hidx)
    _check("node" not in p_fb, "WaitPool Tool(call) does not leak relays params into feedback_reply", failures)
    _h_br, dec_br = mcp._reach("browser", ['let x = BrowserCall::{raw: args}\nconnect_pool.submit(BrowserCall(x))'], fake_hidx)
    _check("engine" in dec_br and "tab" not in dec_br, f"codecgen proof requires receiver-bound decoded-type .field access (not arbitrary other.tab), got {dec_br}", failures)
    _h_sf, p_sf = mcp._reach("station_file", ['h.remote.tool("station_file", args)'], fake_hidx)
    _check("path" in p_sf and "screen" not in p_sf, f"RemoteCtx::tool_k slicing isolates station_task params from station_file, got {p_sf}", failures)
    # Explicit read-only reader list rejects write helpers (`with_field`) and non-input objects (`request`/`spec_obj`).
    wf_reads = mcp._reads_from_inputs(
        'spec_obj = with_field(spec_obj, "screen", jbool(true))\nlet _ = with_field(args, "screen", jbool(true))\nlet _ = field(request, "path")',
        {"args"},
    )
    _check("screen" not in wf_reads and "path" not in wf_reads, f"with_field and non-input reads must not prove params, got {wf_reads}", failures)
    n += 15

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
    # Part C: early-return chains do not truncate later methods; `Some(None)` is async-accepted (not a refusal),
    # whereas `None` is a refusal; `let x = if route == ...` extracts routes; unwired device bridge is ignored.
    early_src = (
        'fn member_early(ask : host_mesh::MemberAsk, path : String) -> Option[Option[host_http::Reply]] {\n'
        '  if ask.method == "GET" && path == "/overview" { answer(); return Some(None) }\n'
        '  if ask.method == "GET" && path == "/nope" { return None }\n'
        + "".join(f'  if ask.method == "POST" && path == "/p{i}" {{ return Some(Some(reply(200, "{{}}"))) }}\n' for i in range(8))
        + '  if ask.method == "POST" && path == "/after-many" { return Some(Some(reply(200, "{}"))) }\n'
        '  None\n}\n'
    )
    early_routes, _ = pion_routes.member_routes_of([("pion/station-host/host_sessions/src/early.pion", early_src)], [])
    early_keys = {r["canonical"] for r in early_routes}
    _check("GET /overview" in early_keys, f"Some(None) async route is accepted, got {early_keys}", failures)
    _check("GET /nope" not in early_keys, f"None refusal is rejected, got {early_keys}", failures)
    _check("POST /after-many" in early_keys, f"early-return chain preserves later POST routes, got {early_keys}", failures)
    let_if_src = (
        'pub fn changed_read(route : String) -> Route {\n'
        '  let list = if route == "/admin/api/changed/chats" { "chats" } else { return Route::Not }\n'
        '  Route::Read(list, base_codec::json_obj([]))\n}\n'
    )
    let_if_routes, _ = pion_routes.member_routes_of(
        [("pion/station/packages/reader_serve/src/proto.pion", let_if_src)],
        [{"fn": "changed_read", "file": "pion/station/packages/reader_serve/src/proto.pion", "prefix": "", "methods": frozenset({"POST"}), "strip": "/admin/api"}],
    )
    _check({r["canonical"] for r in let_if_routes} == {"POST /changed/chats"}, f"let-if extracts route and drops Route::Not else, got {let_if_routes}", failures)
    n += 5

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
    # 501 equality/inequality checks (inspecting upstream status codes) are not stubs; real 501 responses still are.
    cmp_501 = stubs.scan_stubs_of([
        ("x.pion",
         'fn classify(status : Int) -> Bool {\n'
         '  if status < 400 || status == 401 || status == 501 { return false }\n'
         '  if status != 501 && 501 == status && 501 != status { return true }\n'
         '  true\n'
         '}\n'),
    ])["findings"]
    _check(not cmp_501, f"status == 501 / != 501 comparisons are not stubs: {cmp_501}", failures)
    for src_501 in (
        'fn f() -> Reply { said(501, "nope") }\n',
        'fn f() -> Reply { reply(501, "{}") }\n',
        'fn f() -> Reply { host_http::Reply::{ status: 501, body: "" } }\n',
        'fn f() -> Unit { finish_plain(501, "nope") }\n',
        'fn f() -> Result[Unit, (Int, String)] { Err((501, "nope")) }\n',
        'fn f(s : Int) -> Reply { if s == 501 { return reply(501, "{}") }; reply(200, "{}") }\n',
    ):
        hit_501 = stubs.scan_stubs_of([("x.pion", src_501)])["findings"]
        _check(len(hit_501) == 1 and hit_501[0]["kind"] == "http_501" and hit_501[0]["tier"] == "stub",
               f"real 501 response is caught as stub: {src_501!r} -> {hit_501}", failures)
    n += 21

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

    # Part B: optional blackbox-suites.json manifest overlay validation and merge semantics.
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        (tmp / "station" / "test").mkdir(parents=True)
        (tmp / "pion" / "t").mkdir(parents=True)
        e2e_bb = tmp / "pion" / "station-host" / "tests" / "e2e"
        e2e_bb.mkdir(parents=True)
        (tmp / "pion" / "station-host" / "e2e").mkdir(parents=True)
        for nm in ("p.test.ts", "dg.test.ts", "keep_partial.test.ts", "pn.test.ts", "ce.test.ts", "no.test.ts", "unm.test.ts"):
            (tmp / "station" / "test" / nm).write_text('test("x", () => {});\n', encoding="utf-8")
        (tmp / "pion" / "t" / "real_test.pion").write_text('test "real case" { () }\n', encoding="utf-8")
        suite_rel = "pion/station-host/tests/e2e/blackbox-http-demo.test.ts"
        (tmp / suite_rel).write_text(
            'import { test } from "node:test";\n'
            'const skip = false;\n'
            '// test("commented only", () => {});\n'
            'const fake = \'test("string only", () => {})\';\n'
            'test.skip("skipped case", () => {});\n'
            'test("bb: upgrade partial", { skip }, async () => {});\n'
            'test("bb: upgrade deferred", { skip }, async () => {});\n'
            'test("bb: still partial", { skip }, async () => {});\n'
            'test("bb: extra evidence", { skip }, async () => {});\n'
            'test("bb: unmapped via suite_name", { skip }, async () => {});\n',
            encoding="utf-8",
        )
        (e2e_bb / "not-blackbox.test.ts").write_text('test("other", () => {});\n', encoding="utf-8")
        (tmp / "pion" / "station-host" / "e2e" / "blackbox-http-orphan.test.ts").write_text('test("orphan", () => {});\n', encoding="utf-8")

        base_led = tmp / "pion" / "station-host" / "scripts" / "parity_audit_lib" / "test_coverage_base.json"
        base_led.parent.mkdir(parents=True)
        base_led.write_text(json.dumps([
            {"ts_file": "station/test/p.test.ts", "status": "partial", "pion_tests": [{"file": "pion/t/real_test.pion", "test": "real case"}]},
            {"ts_file": "station/test/dg.test.ts", "status": "deferred_gap", "pion_tests": []},
            {"ts_file": "station/test/keep_partial.test.ts", "status": "partial", "pion_tests": []},
            {"ts_file": "station/test/pn.test.ts", "status": "ported_new", "pion_tests": [{"file": "pion/t/real_test.pion", "test": "real case"}]},
            {"ts_file": "station/test/ce.test.ts", "status": "covered_existing", "pion_tests": [{"file": "pion/t/real_test.pion", "test": "real case"}]},
            {"ts_file": "station/test/no.test.ts", "status": "node_only", "pion_tests": []},
        ]), encoding="utf-8")
        valid_set = {f"station/test/{nm}" for nm in ("p.test.ts", "dg.test.ts", "keep_partial.test.ts", "pn.test.ts", "ce.test.ts", "no.test.ts", "unm.test.ts")}
        mf_dir = tmp / "pion" / "station-host" / "e2e"

        # 1. Empty manifest: zero errors and unchanged baseline.
        mf_empty = mf_dir / "blackbox-suites-empty.json"
        mf_empty.write_text(json.dumps({"schema_version": 1, "suites": []}), encoding="utf-8")
        v0 = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_empty)
        _check(v0["errors"] == [] and v0["by_status"]["ported_new"] == 1 and v0["by_status"]["partial"] == 2,
               f"empty blackbox manifest preserves baseline: {v0}", failures)

        # 2. Valid overlay (at canonical path): upgrades partial & deferred_gap, appends partial evidence,
        #    preserves ported_new/covered_existing/node_only, adds unmapped via suite_name.
        mf_ok = mf_dir / "blackbox-suites.json"
        mf_ok.write_text(json.dumps({"schema_version": 1, "suites": [
            {"ts_file": "station/test/p.test.ts", "suite_file": suite_rel, "test_names": ["bb: upgrade partial"], "status": "ported_new"},
            {"ts_file": "dg.test.ts", "suite_file": suite_rel, "test_names": ["bb: upgrade deferred"], "status": "ported_new"},
            {"ts_file": "station/test/keep_partial.test.ts", "suite_file": suite_rel, "test_names": ["bb: still partial"], "status": "partial", "missing_assertions": ["disconnect cancel"]},
            {"ts_file": "station/test/pn.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "ported_new"},
            {"ts_file": "station/test/ce.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "ported_new"},
            {"ts_file": "station/test/no.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "ported_new"},
            {"ts_file": "station/test/unm.test.ts", "suite_file": suite_rel, "suite_name": "bb: unmapped via suite_name", "status": "ported_new"},
        ]}), encoding="utf-8")
        v_ok = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_ok)
        et = v_ok["entries_by_test"]
        _check(v_ok["errors"] == [], f"valid blackbox manifest has zero errors: {v_ok['errors']}", failures)
        _check(et["station/test/p.test.ts"]["status"] == "ported_new" and suite_rel in et["station/test/p.test.ts"].get("blackbox_suites", []),
               f"manifest upgrades partial -> ported_new: {et['station/test/p.test.ts']}", failures)
        _check(et["station/test/dg.test.ts"]["status"] == "ported_new" and v_ok["blackbox_manifest"]["upgraded"] == 2,
               f"manifest upgrades deferred_gap -> ported_new: {v_ok}", failures)
        _check(et["station/test/keep_partial.test.ts"]["status"] == "partial"
               and suite_rel in et["station/test/keep_partial.test.ts"].get("blackbox_suites", [])
               and et["station/test/keep_partial.test.ts"].get("missing_assertions") == ["disconnect cancel"],
               f"manifest partial appends suite_file and keeps missing_assertions: {et['station/test/keep_partial.test.ts']}", failures)
        _check(et["station/test/pn.test.ts"]["status"] == "ported_new"
               and et["station/test/ce.test.ts"]["status"] == "covered_existing"
               and et["station/test/no.test.ts"]["status"] == "node_only"
               and suite_rel in et["station/test/pn.test.ts"].get("blackbox_suites", []),
               f"manifest preserves ported_new/covered_existing/node_only with extra evidence: {et}", failures)
        _check(et["station/test/unm.test.ts"]["status"] == "ported_new" and v_ok["by_status"]["ported_new"] == 4,
               f"manifest adds unmapped entry via suite_name and updates by_status: {v_ok['by_status']}", failures)

        # End-to-end audit_station_tests reflects canonical blackbox-suites.json in burndown.
        rep_b = part_b.audit_station_tests(tmp)
        _check(rep_b["ledger"]["errors"] == [] and rep_b["burndown"]["ported_new"]["count"] == 4
               and rep_b["burndown"]["partial"]["count"] == 1 and rep_b["burndown"]["deferred_gap"]["count"] == 0,
               f"audit_station_tests reflects blackbox manifest in burndown: {rep_b['burndown']}", failures)

        # 3. Downgrade conflict rejected without downgrading preserved statuses.
        mf_down = mf_dir / "blackbox-suites-down.json"
        mf_down.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/pn.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "partial", "missing_assertions": ["x"]},
            {"ts_file": "station/test/ce.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "partial", "missing_assertions": ["x"]},
            {"ts_file": "station/test/no.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "partial", "missing_assertions": ["x"]},
        ]}), encoding="utf-8")
        v_down = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_down)
        _check(len(v_down["errors"]) == 2 and all("cannot downgrade" in e for e in v_down["errors"])
               and v_down["entries_by_test"]["station/test/pn.test.ts"]["status"] == "partial"
               and v_down["entries_by_test"]["station/test/pn.test.ts"].get("manifest_conflict") is True
               and v_down["entries_by_test"]["station/test/pn.test.ts"].get("missing_assertions") == ["x"]
               and v_down["blackbox_manifest"]["ledger_ported_new_vs_manifest_partial"] == 1
               and suite_rel in v_down["entries_by_test"]["station/test/pn.test.ts"].get("blackbox_suites", [])
               and v_down["entries_by_test"]["station/test/ce.test.ts"]["status"] == "covered_existing"
               and v_down["entries_by_test"]["station/test/no.test.ts"]["status"] == "node_only",
               f"manifest partial over a ledger's ported_new is a counted conflict and partial; downgrade of ce/no refused: {v_down}", failures)

        # 4. Negative cases: duplicate ts_file, missing ts_file, missing suite_file, non-runner suite_file, traversal,
        #    ghost/commented/string/skipped test_name, partial missing missing_assertions.
        mf_bad = mf_dir / "blackbox-suites-bad.json"
        mf_bad.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/p.test.ts", "suite_file": suite_rel, "test_names": ["bb: upgrade partial"], "status": "ported_new"},
            {"ts_file": "p.test.ts", "suite_file": suite_rel, "test_names": ["bb: upgrade partial"], "status": "ported_new"},
            {"ts_file": "station/test/ghost.test.ts", "suite_file": suite_rel, "test_names": ["bb: upgrade partial"], "status": "ported_new"},
            {"ts_file": "station/test/dg.test.ts", "suite_file": "pion/station-host/tests/e2e/blackbox-http-missing.test.ts", "test_names": ["x"], "status": "ported_new"},
            {"ts_file": "station/test/keep_partial.test.ts", "suite_file": "pion/station-host/tests/e2e/not-blackbox.test.ts", "test_names": ["other"], "status": "ported_new"},
            {"ts_file": "station/test/pn.test.ts", "suite_file": "pion/station-host/e2e/blackbox-http-orphan.test.ts", "test_names": ["orphan"], "status": "ported_new"},
            {"ts_file": "station/test/ce.test.ts", "suite_file": "pion/station-host/tests/e2e/../e2e/blackbox-http-demo.test.ts", "test_names": ["bb: extra evidence"], "status": "ported_new"},
            {"ts_file": "station/test/no.test.ts", "suite_file": suite_rel, "test_names": ["commented only", "string only", "skipped case", "nonexistent"], "status": "ported_new"},
            {"ts_file": "station/test/unm.test.ts", "suite_file": suite_rel, "test_names": ["bb: unmapped via suite_name"], "status": "partial"},
        ]}), encoding="utf-8")
        v_bad = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_bad)
        bad_txt = "\n".join(v_bad["errors"])
        _check("duplicate ts_file" in bad_txt, f"manifest catches duplicate ts_file: {v_bad['errors']}", failures)
        _check("does not exist in station/test" in bad_txt, f"manifest catches missing ts_file: {v_bad['errors']}", failures)
        _check("missing suite_file" in bad_txt, f"manifest catches missing suite_file: {v_bad['errors']}", failures)
        _check(any("not-blackbox.test.ts" in e and "not executed by run-node-http-blackbox.mjs" in e for e in v_bad["errors"]),
               f"manifest rejects non-blackbox filename in tests/e2e: {v_bad['errors']}", failures)
        _check(any("blackbox-http-orphan.test.ts" in e and "not executed by run-node-http-blackbox.mjs" in e for e in v_bad["errors"]),
               f"manifest rejects orphan suite outside tests/e2e: {v_bad['errors']}", failures)
        _check("non-canonical suite_file" in bad_txt, f"manifest catches .. traversal in suite_file: {v_bad['errors']}", failures)
        _check(all(f"missing test {nm!r}" in bad_txt for nm in ("commented only", "string only", "skipped case", "nonexistent")),
               f"manifest rejects commented/string/skipped/missing test_names: {v_bad['errors']}", failures)
        _check("missing_assertions" in bad_txt, f"manifest rejects partial without missing_assertions: {v_bad['errors']}", failures)
        _check(v_bad["entries_by_test"]["station/test/dg.test.ts"]["status"] == "deferred_gap"
               and v_bad["entries_by_test"]["station/test/keep_partial.test.ts"]["status"] == "partial",
               f"failed manifest rows never upgrade status: {v_bad['entries_by_test']}", failures)

        # 4b. A Node test file cited by two suite files (one status): each cites its own cases, both suites kept;
        #     the same suite twice, or another status, is refused.
        two_rel = "pion/station-host/tests/e2e/blackbox-http-demo-two.test.ts"
        (tmp / two_rel).write_text('test("bb: second half", { skip }, async () => {});\n', encoding="utf-8")
        half = lambda sf, names, st="partial": {"ts_file": "station/test/keep_partial.test.ts", "suite_file": sf, "test_names": names, "status": st, "missing_assertions": ["m"]}
        mf_two = mf_dir / "blackbox-suites-two.json"
        mf_two.write_text(json.dumps({"suites": [half(suite_rel, ["bb: still partial"]), half(two_rel, ["bb: second half"])]}), encoding="utf-8")
        v_two = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_two)
        kp = v_two["entries_by_test"]["station/test/keep_partial.test.ts"]
        _check(v_two["errors"] == [] and kp["status"] == "partial" and kp.get("blackbox_suites") == [suite_rel, two_rel]
               and kp.get("missing_assertions") == ["m"], f"a Node test file cited by two suite files: {v_two}", failures)
        mf_two_bad = mf_dir / "blackbox-suites-two-bad.json"
        mf_two_bad.write_text(json.dumps({"suites": [half(suite_rel, ["bb: still partial"]), half(suite_rel, ["bb: still partial"]),
                                                      {**half(two_rel, ["bb: second half"], "ported_new"), "missing_assertions": []}]}), encoding="utf-8")
        two_bad = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_two_bad)["errors"]
        _check(sum("duplicate ts_file" in e for e in two_bad) == 2, f"the same suite twice or another status is refused: {two_bad}", failures)

        # 5. Invalid status, ported_new with non-empty missing_assertions, missing suite_name/test_names.
        mf_bad2 = mf_dir / "blackbox-suites-bad2.json"
        mf_bad2.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/p.test.ts", "suite_file": suite_rel, "test_names": ["bb: upgrade partial"], "status": "covered_existing"},
            {"ts_file": "station/test/dg.test.ts", "suite_file": suite_rel, "test_names": ["bb: upgrade deferred"], "status": "ported_new", "missing_assertions": ["leftover"]},
            {"ts_file": "station/test/unm.test.ts", "suite_file": suite_rel, "status": "ported_new"},
        ]}), encoding="utf-8")
        v_bad2 = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_bad2)
        bad2_txt = "\n".join(v_bad2["errors"])
        _check("invalid status" in bad2_txt, f"manifest rejects non-allowed status: {v_bad2['errors']}", failures)
        _check("cannot have non-empty missing_assertions" in bad2_txt, f"manifest rejects ported_new with missing_assertions: {v_bad2['errors']}", failures)
        _check("must declare suite_name and/or test_names" in bad2_txt, f"manifest rejects missing suite_name/test_names: {v_bad2['errors']}", failures)

        # 6. Symlink suite_file pointing back to station/test must be rejected and never upgrade status.
        sym_suite = e2e_bb / "blackbox-http-symlink.test.ts"
        os.symlink(tmp / "station" / "test" / "dg.test.ts", sym_suite)
        mf_sym = mf_dir / "blackbox-suites-sym.json"
        mf_sym.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/dg.test.ts", "suite_file": "pion/station-host/tests/e2e/blackbox-http-symlink.test.ts", "test_names": ["x"], "status": "ported_new"},
        ]}), encoding="utf-8")
        v_sym = part_b.validate_ledgers(tmp, valid_set, [base_led], blackbox_manifest=mf_sym)
        _check(any("symlinked suite_file" in e for e in v_sym["errors"])
               and v_sym["entries_by_test"]["station/test/dg.test.ts"]["status"] == "deferred_gap",
               f"manifest rejects symlinked suite_file back to station/test: {v_sym}", failures)

        # 7. Auto-classified covered_existing test (not in any test_coverage_*.json) is protected from downgrade.
        (tmp / "station" / "test" / "auto_cov.test.ts").write_text(
            'const bin = process.env.STILLFAIL_MB_STATION_BIN;\nspawn(bin!, ["run"]);\n',
            encoding="utf-8",
        )
        valid_with_auto = valid_set | {"station/test/auto_cov.test.ts"}
        mf_auto_down = mf_dir / "blackbox-suites-auto-down.json"
        mf_auto_down.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/auto_cov.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "partial", "missing_assertions": ["x"]},
        ]}), encoding="utf-8")
        v_auto_down = part_b.validate_ledgers(
            tmp, valid_with_auto, [base_led], blackbox_manifest=mf_auto_down,
            auto_preserved_statuses={"station/test/auto_cov.test.ts": "covered_existing"},
        )
        _check(any("cannot downgrade auto-classified status 'covered_existing'" in e for e in v_auto_down["errors"])
               and "station/test/auto_cov.test.ts" not in v_auto_down["entries_by_test"],
               f"manifest rejects downgrading auto-classified covered_existing: {v_auto_down}", failures)
        mf_auto_ok = mf_dir / "blackbox-suites-auto-ok.json"
        mf_auto_ok.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/auto_cov.test.ts", "suite_file": suite_rel, "test_names": ["bb: extra evidence"], "status": "ported_new"},
        ]}), encoding="utf-8")
        v_auto_ok = part_b.validate_ledgers(
            tmp, valid_with_auto, [base_led], blackbox_manifest=mf_auto_ok,
            auto_preserved_statuses={"station/test/auto_cov.test.ts": "covered_existing"},
        )
        _check(v_auto_ok["errors"] == []
               and v_auto_ok["entries_by_test"]["station/test/auto_cov.test.ts"]["status"] == "covered_existing"
               and suite_rel in v_auto_ok["entries_by_test"]["station/test/auto_cov.test.ts"]["blackbox_suites"],
               f"manifest preserves auto-classified covered_existing with extra evidence: {v_auto_ok}", failures)

        # 8. Partial blackbox overlay must never silently erase base ledger missing_assertions,
        #    and ported_new entries must not project stale residual missing_assertions.
        base_ma_led = tmp / "pion" / "station-host" / "scripts" / "parity_audit_lib" / "test_coverage_base_ma.json"
        base_ma_led.write_text(json.dumps([
            {"ts_file": "station/test/keep_partial.test.ts", "status": "partial", "pion_tests": [],
             "missing_assertions": ["base gap A", "shared gap"]},
            {"ts_file": "station/test/pn.test.ts", "status": "ported_new",
             "pion_tests": [{"file": "pion/t/real_test.pion", "test": "real case"}],
             "missing_assertions": ["stale residual gap"]},
        ]), encoding="utf-8")
        mf_merge = mf_dir / "blackbox-suites-merge.json"
        mf_merge.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/keep_partial.test.ts", "suite_file": suite_rel,
             "test_names": ["bb: still partial"], "status": "partial",
             "missing_assertions": ["shared gap", "blackbox gap B"]},
        ]}), encoding="utf-8")
        v_merge = part_b.validate_ledgers(tmp, valid_set, [base_ma_led], blackbox_manifest=mf_merge)
        _check(v_merge["errors"] == []
               and v_merge["entries_by_test"]["station/test/keep_partial.test.ts"]["missing_assertions"] == ["base gap A", "shared gap", "blackbox gap B"]
               and "missing_assertions" not in v_merge["entries_by_test"]["station/test/pn.test.ts"],
               f"partial blackbox overlay preserves base missing_assertions union and omits stale ported_new missing_assertions: {v_merge}", failures)
        mf_resolve = mf_dir / "blackbox-suites-resolve.json"
        mf_resolve.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/keep_partial.test.ts", "suite_file": suite_rel,
             "test_names": ["bb: still partial"], "status": "partial",
             "resolved_missing_assertions": ["base gap A"],
             "missing_assertions": ["blackbox gap B"]},
        ]}), encoding="utf-8")
        v_resolve = part_b.validate_ledgers(tmp, valid_set, [base_ma_led], blackbox_manifest=mf_resolve)
        _check(v_resolve["errors"] == []
               and v_resolve["entries_by_test"]["station/test/keep_partial.test.ts"]["missing_assertions"] == ["shared gap", "blackbox gap B"],
               f"partial blackbox overlay removes only explicitly resolved base missing_assertions: {v_resolve}", failures)
        mf_resolve_bad = mf_dir / "blackbox-suites-resolve-bad.json"
        mf_resolve_bad.write_text(json.dumps({"suites": [
            {"ts_file": "station/test/keep_partial.test.ts", "suite_file": suite_rel,
             "test_names": ["bb: still partial"], "status": "partial",
             "resolved_missing_assertions": ["nonexistent base gap"],
             "missing_assertions": ["blackbox gap B"]},
        ]}), encoding="utf-8")
        v_resolve_bad = part_b.validate_ledgers(tmp, valid_set, [base_ma_led], blackbox_manifest=mf_resolve_bad)
        _check(any("absent from base ledger" in e for e in v_resolve_bad["errors"])
               and v_resolve_bad["entries_by_test"]["station/test/keep_partial.test.ts"]["missing_assertions"] == ["base gap A", "shared gap"],
               f"unknown resolved_missing_assertions rejected without erasing base missing_assertions: {v_resolve_bad}", failures)
        n += 27

    file = "pion/station-host/host_sessions/src/mounted_fixture.pion"
    mounted = '''fn decide(action : String) -> host_http::Reply {
  if denied() { return said(403,"no") }
  match action {
    "fill" | "self" => decide_now(action)
    "removed" => said(404,"no")
    _ => said(404,"no")
  }
}
'''
    routes, _ = pion_routes.member_routes_of([(file, mounted)], [{
        "fn": "decide", "file": file, "prefix": "", "strip": "", "methods": frozenset({"POST"}),
        "segments": (("browser", "sign-ins"), 4, "action"),
    }])
    got = {r["canonical"] for r in routes}
    _check(got == {"POST /browser/sign-ins/:p/fill", "POST /browser/sign-ins/:p/self"},
           f"mount names only handled actions, got {got}", failures)
    n += 1
    return n


def run_self_test(repo: Path, report: dict[str, Any]) -> int:
    failures: list[str] = []
    n = fixtures(failures) + selftest_evidence.fixtures(failures) + selftest_goldens.goldens(repo, report, failures)
    n += selftest_evidence.goldens(repo, report, failures)
    n += selftest_gaps.fixtures(failures) + selftest_gaps.goldens(repo, report, failures)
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
