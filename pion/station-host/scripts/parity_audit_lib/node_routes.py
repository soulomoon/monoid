"""Every HTTP route the Node station answers, door by door, read from its sources.

Member door (`stillfail/admin/1`, mesh/serve.ts): every `Route` object in `station/src/**` (scanned, never listed by
hand): `{ method: "M", pattern: /re/ }`, `[...].map((method): Route => ({ method, pattern }))`, a `pattern` naming a
regex constant, the `route("M", /re/, …)` helper and a path-templated `new RegExp` helper; plus what serve.ts answers
itself before the routes (`/lock*`, `/ways`, `/station-marks`, the mesh leaf). A regex alternation is a route each; a
route whose optional last segment its handler tells apart (`action === "timeline"`) is a route for each such action.

Other doors: the files that open a listener and route on its path (`DOORS`), each listener file of `station/src`
named there or in `NOT_ROUTED` with why (the self-test refuses one in neither)."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .common import _regex_context, blank_comments, match_close, read_text, rel, ts_function_body, ts_prod_files, line_of
from .regex_paths import PARAM, canonical, expand, regex_literal_at

# Files whose listener routes requests by path: their door and the prefix their paths carry.
DOORS: dict[str, tuple[str, str]] = {
    "station/src/mesh/serve.ts": ("member", "/admin/api"),
    "station/src/api/admin.ts": ("member", ""),
    "station/src/tools/http.ts": ("agents", ""),
    "station/src/ops/loopback.ts": ("loopback", ""),
    "station/src/api/status.ts": ("status_socket", ""),
    "station/src/devices/airplay/server.ts": ("device_bridge", ""),
    "station/src/devices/android-tv/server.ts": ("device_bridge", ""),
}

# Files that open a listener but route nothing by path (a byte pipe, a proxy, a single-purpose socket), with why.
NOT_ROUTED: dict[str, str] = {
    "station/src/main.ts": "the loopback listener; its routing is ops/loopback.ts `answer`",
    "station/src/adb/door.ts": "a TCP byte tunnel to a lent phone",
    "station/src/adb/link.ts": "a TCP byte tunnel to a lent phone",
    "station/src/adb/servers.ts": "adb's own server sockets",
    "station/src/agents/model-servers.ts": "local model servers' ports, probed not routed",
    "station/src/browser/chrome.ts": "Chrome's DevTools port forward",
    "station/src/mesh/front.ts": "the mesh front's control socket (JSON lines)",
    "station/src/mesh/peer-forward.ts": "a forwarded TCP port",
    "station/src/secret-run/proxy.ts": "the vault's HTTP/CONNECT injecting proxy",
    "station/src/platform/unix.ts": "a Unix-socket helper",
    "station/src/devices/android-tv/adb-client.ts": "an adb client socket",
}

_METHOD_LIT = re.compile(r'\bmethod\s*:\s*"([A-Z]+)"')
_MAP_METHODS = re.compile(r'\[([^\[\]]*)\]\s*\.map\(\s*\(\s*method\s*\)\s*(?::\s*\w+\s*)?=>\s*\(?\s*$')
_ACTION_CMP = re.compile(r'\b(?:\w*[Aa]ction\w*|segment\(\s*\w+\s*\))\s*===\s*"([a-z][\w-]*)"')
_CASE_LIT = re.compile(r'\bcase\s+"([a-z][\w-]*)"\s*:')


def _route(method: str, path: str, source: str, line: int, door: str, how: str) -> dict[str, Any]:
    return {"door": door, "method": method, "path": path, "canonical": canonical(method, path), "source": source, "line": line, "how": how}


_CONST_RE = re.compile(r"\bconst\s+[A-Z_][A-Z0-9_]*\s*=\s*/")


def _regex_consts(repo: Path) -> dict[str, str]:
    """`const NAME = /re/` across station/src: what a `pattern: NAME` names."""
    out: dict[str, str] = {}
    for p in ts_prod_files(repo, "station/src"):
        raw = read_text(p)
        if not _CONST_RE.search(raw):
            continue
        text = blank_comments(raw, ts=True)
        for m in re.finditer(r"\bconst\s+([A-Z_][A-Z0-9_]*)\s*=\s*/", text):
            lit = regex_literal_at(text, m.end() - 1)
            if lit:
                out.setdefault(m.group(1), lit[0])
    return out


def _enclosing_object(text: str, at: int) -> tuple[int, int] | None:
    j = at
    while j > 0:
        j = text.rfind("{", 0, j)
        if j < 0:
            return None
        end = match_close(text, j, ts=True)
        if end > at:
            return j, end
    return None


def _handler_actions(obj: str) -> list[str]:
    lits = _ACTION_CMP.findall(obj)
    lits += [c for c in _CASE_LIT.findall(obj) if obj.count("switch") and "action" in obj]
    out: list[str] = []
    for x in lits:
        if x not in out:
            out.append(x)
    return out


def _paths_of_pattern(src: str, obj: str) -> list[tuple[str, str]]:
    """Each path and how it came (`regex`, `alternation`, `handler_action`)."""
    variants = expand(src)
    alternated = len(variants) > 1
    actions = _handler_actions(obj)
    out: list[tuple[str, str]] = []
    # A variant ending in a parameter whose handler tells its value apart is the handler's actions instead.
    for v in variants:
        base = v[: -len("/" + PARAM)] if v.endswith("/" + PARAM) else None
        if base is not None and base in variants and actions:
            for a in actions:
                out.append((f"{base}/{a}", "handler_action"))
            continue
        out.append((v, "alternation" if alternated else "regex"))
    seen: set[str] = set()
    uniq = []
    for p, how in out:
        if p not in seen:
            seen.add(p)
            uniq.append((p, how))
    return uniq


def member_route_objects(repo: Path) -> list[dict[str, Any]]:
    consts = _regex_consts(repo)
    routes: list[dict[str, Any]] = []
    for p in ts_prod_files(repo, "station/src"):
        source = rel(repo, p)
        raw = read_text(p)
        if "pattern" not in raw and "route(" not in raw:
            continue
        text = blank_comments(raw, ts=True)
        # `route("M", /re/, handler)`: a helper building a Route from its arguments.
        if re.search(r"const\s+route\s*=\s*\(\s*method\s*:\s*string\s*,\s*pattern\s*:\s*RegExp", text):
            for m in re.finditer(r'\broute\(\s*"([A-Z]+)"\s*,\s*/', text):
                lit = regex_literal_at(text, m.end() - 1)
                if not lit:
                    continue
                call = text[m.start():match_close(text, m.start() + len("route"), ts=True)]
                for path, how in _paths_of_pattern(lit[0], call):
                    routes.append(_route(m.group(1), path, source, line_of(text, m.start()), "member", how))
        # A helper whose pattern is a template of its `path` argument: `route("location", …)` → `/screens/:p/location`.
        for hm in re.finditer(r"const\s+(\w+)\s*=\s*\(\s*(\w+)\s*:\s*string\b", text):
            name, arg = hm.group(1), hm.group(2)
            parameters_end = match_close(text, text.index("(", hm.start()), ts=True)
            arrow = re.match(r"\s*=>\s*\(\s*\{", text[parameters_end:])
            if arrow is None:
                continue
            body_start = parameters_end + arrow.end() - 1
            body_end = match_close(text, body_start, ts=True)
            body = text[body_start:body_end]
            tm = re.search(r"pattern\s*:\s*new\s+RegExp\(\s*`([^`]*)`", body)
            mm = _METHOD_LIT.search(body)
            if not tm or not mm:
                continue
            for cm in re.finditer(r"\b" + re.escape(name) + r'\(\s*"([^"]+)"', text):
                src = tm.group(1).replace("${" + arg + "}", re.escape(cm.group(1)).replace("\\-", "-"))
                for path, how in _paths_of_pattern(src, body):
                    routes.append(_route(mm.group(1), path, source, line_of(text, cm.start()), "member", "template_helper"))
        for m in re.finditer(r"\bpattern\s*:\s*", text):
            at = m.end()
            if text.startswith("new RegExp", at):
                continue  # template helpers, above
            if at < len(text) and text[at] == "/":
                lit = regex_literal_at(text, at)
                if not lit:
                    continue
                src = lit[0]
            else:
                im = re.match(r"([A-Z_][A-Z0-9_]*)\b", text[at:])
                if not im or im.group(1) not in consts:
                    continue
                src = consts[im.group(1)]
            span = _enclosing_object(text, m.start())
            if span is None:
                continue
            obj = text[span[0]:span[1]]
            head = obj[: m.start() - span[0]]
            methods: list[str] = []
            lm = _METHOD_LIT.search(head)
            if lm:
                methods = [lm.group(1)]
            elif re.search(r"(?:^|[{,]\s*)method\s*,", head):
                before = text[max(0, span[0] - 400):span[0]]
                mm = _MAP_METHODS.search(before.rstrip())
                if mm:
                    methods = re.findall(r'"([A-Z]+)"', mm.group(1))
            if not methods:
                continue
            for meth in methods:
                for path, how in _paths_of_pattern(src, obj):
                    routes.append(_route(meth, path, source, line_of(text, m.start()), "member", how))
    return routes


# ---------------------------------------------------------------------------------------------------------------------
# Doors routed by `if (path === "/x")` (serve.ts's own, the agents' door, the loopback, the status socket)
# ---------------------------------------------------------------------------------------------------------------------

_PATH_VAR = r"(?:route|path|pathname|u\.pathname|rest|req\.url|pathOnly)"
_PATH_EQ = re.compile(_PATH_VAR + r'\s*===\s*"(/[^"]*)"')
_PATH_NE = re.compile(_PATH_VAR + r'\s*!==\s*"(/[^"]*)"')
_PATH_PREFIX = re.compile(_PATH_VAR + r'(?:\?)?\.startsWith\(\s*"(/[^"]*)"\s*\)')
_METHOD_EQ = re.compile(r'\b(?:req\.)?method\s*===\s*"([A-Z]+)"')
_METHOD_ANY = re.compile(r'\bmethod\s*[!=]==\s*"([A-Z]+)"')
_CALL = re.compile(r"\b([a-z]\w*)\(")


def _callee_methods(text: str, name: str, part: str | None) -> tuple[list[str], bool]:
    """The methods the function `name` compares `method` with (within its `part === "<part>"` block when it has one),
    and whether that block was found."""
    body = ts_function_body(text, name)
    if body is None:
        return [], False
    if part is not None:
        got: set[str] = set()
        found = False
        for im in re.finditer(r"\bif\s*\(", body):
            close = match_close(body, im.end() - 1, ts=True)
            cond = body[im.end():close - 1]
            if not re.search(r'\bpart\s*===\s*"' + re.escape(part) + r'"', cond):
                continue
            found = True
            in_cond = _METHOD_ANY.findall(cond)
            if in_cond:
                got |= set(in_cond)
                continue
            bm = re.match(r"\s*\{", body[close:])
            if bm:
                b0 = close + bm.end() - 1
                got |= set(_METHOD_ANY.findall(body[b0:match_close(body, b0, ts=True)]))
        if found:
            return sorted(got), True
    return sorted(set(_METHOD_ANY.findall(body))), False


def _flag_methods(text: str, name: str, args: str, path: str) -> list[str] | None:
    """A callee told which path it serves by a flag (`stationMarksRoute(…, route === "/station-mark")`): the methods its
    `if (!flag)` lines answer for the other path, and the rest of its body for the flagged one."""
    am = re.search(r'\b(?:route|path)\s*===\s*"(/[^"]*)"', args)
    if not am:
        return None
    body = ts_function_body(text, name)
    sig = re.search(r"function\s+" + re.escape(name) + r"\s*\(([^)]*)\)", blank_comments(text, ts=True))
    if body is None or sig is None:
        return None
    arg_list = [a.strip() for a in args.strip()[1:-1].split(",")]
    params = [p.split(":")[0].strip() for p in sig.group(1).split(",")]
    idx = next((i for i, a in enumerate(arg_list) if am.group(0) in a), None)
    if idx is None or idx >= len(params):
        return None
    flag = params[idx]
    neg = [ln for ln in body.splitlines() if re.match(r"\s*if\s*\(\s*!" + re.escape(flag) + r"\s*\)", ln)]
    if not neg:
        return None
    rest = "\n".join(ln for ln in body.splitlines() if ln not in neg)
    lines = rest if path == am.group(1) else "\n".join(neg)
    got = set(_METHOD_ANY.findall(lines))
    for ln in neg if path != am.group(1) else []:
        got |= set(re.findall(r'\bmethod\s*===\s*"([A-Z]+)"\s*\?', ln))
    if path == am.group(1):
        got -= {m for ln in neg for m in re.findall(r'\bmethod\s*===\s*"([A-Z]+)"\s*\?', ln)} - set(_METHOD_ANY.findall(rest))
    return sorted(got)


def _block_methods(text: str, blk: str, part: str | None, path: str = "") -> list[str]:
    """What methods a door's block answers for `part` (a regex alternative), from the conditions in it naming that part
    and the functions it hands `method` to."""
    got: set[str] = set()
    if part is not None:
        for cm in re.finditer(r"\bif\s*\(", blk):
            cond = blk[cm.end() - 1:match_close(blk, cm.end() - 1, ts=True)]
            if f'"{part}"' in cond:
                got |= set(_METHOD_ANY.findall(cond))
    fallback: set[str] = set()
    for cm in _CALL.finditer(blk):
        args = blk[cm.end() - 1:match_close(blk, cm.end() - 1, ts=True)]
        if not re.search(r"\bmethod\b", args):
            continue
        flagged = _flag_methods(text, cm.group(1), args, path)
        if flagged is not None:
            got |= set(flagged)
            continue
        ms, matched = _callee_methods(text, cm.group(1), part)
        if matched:
            got |= set(ms)
        fallback |= set(ms)
    if not got:
        got = fallback
    return sorted(got)


def door_routes(repo: Path) -> list[dict[str, Any]]:
    routes: list[dict[str, Any]] = []
    for source, (door, strip) in sorted(DOORS.items()):
        p = repo / source
        if not p.is_file():
            continue
        text = blank_comments(read_text(p), ts=True)
        regex_vars: dict[str, list[str]] = {}
        for rm in re.finditer(r"const\s+(\w+)\s*=\s*/", text):
            lit = regex_literal_at(text, rm.end() - 1)
            if lit and re.match(r"\s*\.exec\(", text[lit[1]:]):
                regex_vars[rm.group(1)] = expand(lit[0])
        guard_methods: list[str] = []
        for im in re.finditer(r"\bif\s*\(", text):
            open_at = im.end() - 1
            close = match_close(text, open_at, ts=True)
            cond = text[open_at + 1:close - 1]
            rest = text[close:close + 2000]
            blk_start = re.match(r"\s*\{", rest)
            blk = text[close:match_close(text, close + blk_start.end() - 1, ts=True)] if blk_start else rest[: rest.find(";") + 1]
            line = line_of(text, im.start())
            # `if (method !== "GET") return null;`: what follows answers GET alone.
            gm = re.fullmatch(r'\s*method\s*!==\s*"([A-Z]+)"\s*', cond)
            if gm and re.match(r"\s*return\b", rest):
                guard_methods = [gm.group(1)]
                continue
            paths: list[tuple[str, str | None]] = [(x, None) for x in _PATH_EQ.findall(cond)]
            # `/^\/*batch$/.test(r.path)`: the paths a tested regex accepts
            for tm in re.finditer(r"/", cond):
                if not _regex_context(cond, tm.start()):
                    continue
                lit = regex_literal_at(cond, tm.start())
                if lit and re.match(r"\.test\(\s*(?:\w+\.)?(?:path|route|rest)\b", cond[lit[1]:]):
                    paths += [(v, None) for v in expand(lit[0])]
            for var, vals in regex_vars.items():
                if re.fullmatch(r"\s*" + var + r"\s*", cond):
                    paths += [(v, v.rsplit("/", 1)[-1]) for v in vals]
            negated = _PATH_NE.findall(cond)
            if paths and re.search(r"\b404\b", blk) and not re.search(r"\b(?:200|30[0-9])\b|\bok\(|\bjson\(2", blk):
                continue  # a path answered only "not here" (the loopback's /admin/api)
            if not paths and negated and re.search(r"\b404\b", blk):
                # `if (path !== "/" && path !== "/admin" && !path.startsWith("/admin/")) return 404`: those are routes.
                paths = [(x, None) for x in negated] + [(x.rstrip("/") + "/*", None) for x in _PATH_PREFIX.findall(cond)]
            elif not paths:
                paths = [(x.rstrip("/") + "/*", None) for x in _PATH_PREFIX.findall(cond) if x.strip("/") and "!" + "path" not in cond]
                if paths and not re.search(r"\b(answer|send|return)\b", blk):
                    paths = []
            if not paths:
                continue
            methods = sorted(set(_METHOD_EQ.findall(cond)))
            for raw_path, part in paths:
                ms = methods
                if not ms:
                    ms = _block_methods(text, blk, part, raw_path)
                if not ms:
                    ms = sorted(set(_METHOD_ANY.findall(blk))) or guard_methods or ["*"]
                path = raw_path[len(strip):] if strip and raw_path.startswith(strip + "/") else raw_path
                if strip and raw_path == strip:
                    continue
                for meth in ms:
                    routes.append(_route(meth, path, source, line, door, "door_condition"))
    return routes


def extract_node_routes(repo: Path) -> list[dict[str, Any]]:
    seen: set[tuple[str, str]] = set()
    out: list[dict[str, Any]] = []
    for r in member_route_objects(repo) + door_routes(repo):
        key = (r["door"], r["canonical"])
        if key in seen:
            continue
        seen.add(key)
        out.append(r)
    out.sort(key=lambda r: (r["door"], r["canonical"], r["source"]))
    return out


def listener_files(repo: Path) -> list[str]:
    return [rel(repo, p) for p in ts_prod_files(repo, "station/src") if "createServer(" in read_text(p)]
