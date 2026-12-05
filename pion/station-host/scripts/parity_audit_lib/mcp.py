"""Part E: every MCP tool the Node station offers its agents, its parameters, against the Pion station's.

A Node tool is an object with `name: "x"` and an `inputSchema` (a literal or a constant of the file); its parameters are
the top-level keys of the schema's `properties`, whether written `properties: {` or as JSON (`"properties": {`, keys
quoted). On the Pion side a tool is exposed where `tools/list` lists it (`mcp_visible_decls` and the `is_*_tool`
predicates it calls), hidden on purpose where the catalog hides it (`hidden_tools`, `is_hidden_*_tool`), and dispatched
only where the `tools/call` arm, or a dispatcher it hands the call's name to, answers it (a match arm, an `if name ==`
or `if is_x_tool(name)` branch that returns); `tools/list`'s predicates are never taken for dispatch. A parameter is
taken up where that tool's own handler, or a function it calls (three calls deep), names it as a string; one named only
elsewhere among the handlers (an actor the arguments are sent to) is `params_unproven`, never covered; one named nowhere
is `params_ignored`."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .common import PionFn, blank_comments, match_close, pion_functions, read_text, rel, ts_prod_files, walk_files
from .pion_routes import _arms

_TOOL_NAME = re.compile(r'(?:^|[{,\s])name\s*:\s*"([a-z][a-z0-9_]*)"')
_PROPS = re.compile(r'(?:^|[{,\s])"?properties"?\s*:\s*\{')
_KEY = re.compile(r'\s*(?:"([A-Za-z0-9_]+)"|([A-Za-z_][A-Za-z0-9_]*))\s*:')


def _object_at(text: str, at: int) -> tuple[int, int] | None:
    j = at
    while j > 0:
        j = text.rfind("{", 0, j)
        if j < 0:
            return None
        end = match_close(text, j, ts=True)
        if end > at:
            return j, end
    return None


def _top_keys(obj: str) -> list[str]:
    """The keys of an object literal's own level (`obj` without its braces)."""
    keys: list[str] = []
    depth, i, n = 0, 0, len(obj)
    expect_key = True
    while i < n:
        c = obj[i]
        if c in "\"'`" and not (expect_key and depth == 0 and c == '"'):
            q = c
            i += 1
            while i < n and obj[i] != q:
                i += 2 if obj[i] == "\\" else 1
            i += 1
            continue
        if depth == 0 and expect_key:
            m = _KEY.match(obj, i)
            if m:
                keys.append(m.group(1) or m.group(2))
                i = m.end()
                expect_key = False
                continue
            if c == "." and obj.startswith("...", i):
                expect_key = False
        if c in "{[(":
            depth += 1
        elif c in "}])":
            depth -= 1
        elif c == "," and depth == 0:
            expect_key = True
        i += 1
    return keys


def schema_params(schema: str) -> list[str] | None:
    """The top-level `properties` keys of a schema object's text (with its braces); None when it names no properties."""
    depth = 0
    for m in _PROPS.finditer(schema):
        # (the schema's own `properties`, not one of a nested object's)
        depth = schema[: m.start()].count("{") - schema[: m.start()].count("}")
        if depth != 1:
            continue
        brace = m.end() - 1
        return sorted(set(_top_keys(schema[brace + 1:match_close(schema, brace, ts=True) - 1])))
    return None


def node_tools_of(files: list[tuple[str, str]]) -> list[dict[str, Any]]:
    tools: dict[str, dict[str, Any]] = {}
    for source, raw in files:
        if "inputSchema" not in raw:
            continue
        text = blank_comments(raw, ts=True)
        consts = {m.group(1): m.end() - 1 for m in re.finditer(r"\bconst\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*\{", text)}
        for m in _TOOL_NAME.finditer(text):
            name = m.group(1)
            span = _object_at(text, m.start(1))
            if span is None:
                continue
            obj = text[span[0]:span[1]]
            sm = re.search(r"\binputSchema\s*:\s*", obj)
            if not sm or name in tools:
                continue
            at = sm.end()
            if obj[at:at + 1] == "{":
                schema = obj[at:match_close(obj, at, ts=True)]
            else:
                im = re.match(r"([A-Za-z_]\w*)", obj[at:])
                if not im or im.group(1) not in consts:
                    continue
                b = consts[im.group(1)]
                schema = text[b:match_close(text, b, ts=True)]
            params = schema_params(schema)
            tools[name] = {"name": name, "source": source, "params": params or [], "schema_has_properties": params is not None}
    return sorted(tools.values(), key=lambda t: t["name"])


_PRED_CALL = re.compile(r"\b(is_\w+_tool)\(\s*[\w.]*\s*\)")
_NAME_EQ = re.compile(r'\b\w*name\w*\s*==\s*"([a-z0-9_]+)"')


def _pred_names(fns: dict[str, PionFn], name: str) -> set[str]:
    fn = fns.get(name)
    return set(re.findall(r'"([a-z0-9_]+)"', fn.body)) if fn else set()


def _dispatch_arms(text: str, fns: dict[str, PionFn]) -> dict[str, list[str]]:
    """Tool name -> the bodies that handle it in a `tools/call` dispatcher's text: a match arm on the name, an `if name
    == "x" {…}` branch that answers (returns), or an `if is_x_tool(name) {…}` branch that answers for each of the
    predicate's names. A test that only sets something aside (`if call_name == "session_send" { flag = true }`) is no
    dispatch."""
    out: dict[str, list[str]] = {}
    for mm in re.finditer(r"\bmatch\s+(\w*name\w*)\s*\{", text):
        b = mm.end() - 1
        for pat, _guard, body, _off in _arms(text[b + 1:match_close(text, b) - 1]):
            for n in re.findall(r'"([a-z0-9_]+)"', pat):
                out.setdefault(n, []).append(body)
    for im in re.finditer(r"(?m)^[ \t]*(?:\}\s*else\s+)?if\s+(.+?)\s*\{\s*$", text):
        cond = im.group(1)
        b = im.end() - 1
        while text[b] != "{":
            b -= 1
        body = text[b + 1:match_close(text, b) - 1]
        if "return" not in body:
            continue
        names = set(_NAME_EQ.findall(cond))
        for pc in _PRED_CALL.finditer(cond):
            names |= _pred_names(fns, pc.group(1))
        for n in names:
            out.setdefault(n, []).append(body)
    return out


def _pion_mcp_sides(repo: Path) -> dict[str, Any]:
    hs = repo / "pion" / "station-host" / "host_sessions" / "src"
    mcp_files = [(rel(repo, p), read_text(p)) for p in walk_files(hs, (".pion",)) if not p.name.endswith("_test.pion") and "mcp" in p.name]
    tools_texts = [read_text(p) for p in walk_files(repo / "pion" / "station-main" / "packages" / "station_tools" / "src", (".pion",))]
    return pion_mcp_sides_of(mcp_files, tools_texts)


def pion_mcp_sides_of(mcp_files: list[tuple[str, str]], tools_texts: list[str]) -> dict[str, Any]:
    """What the Pion MCP files list, hide and dispatch (the self-test feeds its fixtures here)."""
    fns: dict[str, PionFn] = {}
    for f, raw in mcp_files:
        for fn in pion_functions(f, raw):
            fns.setdefault(fn.short, fn)
    # Exposed: what `tools/list` lists (`mcp_visible_decls`, the names it compares and the `is_*_tool` predicates it
    # calls); hidden: what the catalog hides on purpose (station_tools `hidden_tools`, `is_hidden_*_tool`).
    exposed: set[str] = set()
    vis = fns.get("mcp_visible_decls")
    if vis is not None:
        exposed |= set(re.findall(r'"([a-z0-9_]+)"', vis.body))
        for pc in _PRED_CALL.finditer(vis.body):
            exposed |= _pred_names(fns, pc.group(1))
    hidden: set[str] = set()
    for name, fn in fns.items():
        if name.startswith("is_hidden_") and name.endswith("_tool"):
            hidden |= _pred_names(fns, name)
    for t in tools_texts:
        hm = re.search(r"fn hidden_tools\(\)[^{]*\{([^}]*)\}", t)
        if hm:
            hidden |= set(re.findall(r'"([a-z0-9_]+)"', hm.group(1)))
    # Dispatched: the `tools/call` arm of `mcp`, and the dispatchers it hands the call's name to.
    arms: dict[str, list[str]] = {}
    main = fns.get("mcp")
    if main is not None:
        cm = re.search(r'"tools/call"\s*=>', main.body)
        if cm:
            start = main.body.find("{", cm.end())
            call_txt = main.body[cm.end():match_close(main.body, start)]
            texts = [call_txt]
            for c in re.finditer(r"\b(\w+)\(([^()]*\bcall_name\b[^()]*)\)", call_txt):
                if c.group(1) in fns and c.group(1) != "mcp":
                    texts.append(fns[c.group(1)].body)
            for t in texts:
                for n, bodies in _dispatch_arms(t, fns).items():
                    arms.setdefault(n, []).extend(bodies)
    return {"exposed": exposed, "hidden": hidden, "arms": arms}


def _handler_index(repo: Path) -> dict[str, list[str]]:
    dirs = [
        "pion/station-host/host_sessions/src", "pion/station-host/host_vault/src", "pion/station-host/host_passwords/src",
        "pion/station-host/host_connects/src", "pion/station-host/host_devices/src", "pion/station-host/host_upkeep/src",
        "pion/station-host/host_mesh/src", "pion/station-main/packages/station_jobs/src", "pion/station-main/packages/station_tools/src",
    ]
    idx: dict[str, list[str]] = {}
    for d in dirs:
        for p in walk_files(repo / d, (".pion",)):
            if p.name.endswith("_test.pion") or "schema" in p.name:
                continue
            for fn in pion_functions(rel(repo, p), read_text(p)):
                idx.setdefault(fn.short, []).append(fn.body)
    return idx


def _reach(bodies: list[str], idx: dict[str, list[str]], depth: int = 3, most: int = 400_000) -> str:
    """The handler's text: its arm bodies and the functions they call, `depth` calls deep."""
    seen: set[str] = set()
    out = list(bodies)
    frontier = list(bodies)
    for _ in range(depth):
        nxt: list[str] = []
        for t in frontier:
            for c in re.finditer(r"(?:\.|\b)([a-z_]\w*)\(", t):
                n = c.group(1)
                if n in seen or n not in idx:
                    continue
                seen.add(n)
                nxt.extend(idx[n])
        out.extend(nxt)
        frontier = nxt
        if sum(len(x) for x in out) > most:
            break
    return "\n".join(out)


HEADLESS = ("screen", "computer", "permissions")


def audit_mcp_tools(repo: Path) -> dict[str, Any]:
    node = node_tools_of([(rel(repo, p), read_text(p)) for p in ts_prod_files(repo, "station/src")])
    side = _pion_mcp_sides(repo)
    idx = _handler_index(repo)
    everywhere = "\n".join(b for bodies in idx.values() for b in bodies)
    rows: list[dict[str, Any]] = []
    for t in node:
        name = t["name"]
        bodies = side["arms"].get(name, [])
        is_exposed = name in side["exposed"]
        is_hidden = name in side["hidden"]
        is_dispatched = bool(bodies)
        handler = _reach(bodies, idx) if bodies else ""
        # (named in the tool's own handler chain; else only somewhere else among the handlers, e.g. read by an actor the
        # arguments are sent to: not proven taken up, kept apart from what no handler names at all)
        elsewhere = [p for p in t["params"] if f'"{p}"' not in handler and f'"{p}"' in everywhere]
        ignored = [p for p in t["params"] if f'"{p}"' not in everywhere]
        if not is_dispatched:
            status = "exposed_not_dispatched" if is_exposed else "missing"
        elif not is_exposed and not is_hidden:
            status = "dispatched_not_exposed"
        elif name in HEADLESS:
            status = "stubbed"
        elif ignored:
            status = "params_ignored"
        elif elsewhere:
            status = "params_unproven"
        else:
            status = "covered"
        rows.append({**t, "exposed_in_mcp_list": is_exposed, "hidden_on_purpose": is_hidden, "dispatched_in_mcp_call": is_dispatched,
                     "param_scan": "handler_and_its_calls", "ignored_params": ignored, "params_named_only_elsewhere": elsewhere, "status": status})
    counts = {s: sum(1 for r in rows if r["status"] == s) for s in STATUSES}
    return {
        "total_node_tools": len(rows),
        "total_node_params": sum(len(r["params"]) for r in rows),
        "tools_without_properties": sorted(r["name"] for r in rows if not r["schema_has_properties"]),
        "hidden_on_purpose": sorted(r["name"] for r in rows if r["hidden_on_purpose"]),
        **{f"{k}_count": v for k, v in counts.items()},
        "tools": rows,
    }


STATUSES = ("covered", "params_unproven", "params_ignored", "stubbed", "dispatched_not_exposed", "exposed_not_dispatched", "missing")


def tool_row(report_e: dict[str, Any], name: str) -> dict[str, Any] | None:
    for r in report_e["tools"]:
        if r["name"] == name:
            return r
    return None
