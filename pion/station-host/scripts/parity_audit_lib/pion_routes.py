"""Every HTTP route the Pion station answers, door by door, read from its dispatch code.

Registered doors: `routes.add/pattern("M", "/p", …)`, `routes.get/post/put/delete("/p", …)`, `routes.prefix[_any]` in
any production file. `/admin-api/…` is the local admin door (Node has none: its loopback refuses the admin API),
`/parts/…` the launcher's, anything else the agents', status and loopback doors.

Member door (`stillfail/admin/1`): no table names its routes. Each function that answers a member (its signature takes a
`MemberAsk` or `Viewer`, or it runs a member's job, and it returns an answer) is walked statement by statement:
`if COND { … }` branches and early returns, `match` arms on the method, the path, a segment count or a segment alias,
and the `let` bindings that name parts of the path (`pion_cond`). A branch whose constraints name a method and a whole
path, and whose body is not only a refusal, is a route; one whose body says 501 is a stub. A function handed a path
relative to a mount (`MOUNTS`) is read under that mount, which is checked against its caller's code."""

from __future__ import annotations

import collections
import re
from pathlib import Path
from typing import Any

from .common import PionFn, match_close, pion_functions, pion_prod_files, read_text, rel, blank_comments, line_of
from .pion_cond import Cons, Scope, and_all, cons_of, resolve_path, split_segs, _split_top, _strip_parens
from .regex_paths import PARAM, canonical
from .screen_mounts import SCREEN_MOUNTS

# A dispatcher reached with a path its caller cut, or a method its caller fixed: where it is read from, and what in the
# caller says so (every string must be in the caller's file, else the audit stops: a mount never stands unchecked).
MOUNTS: list[dict[str, Any]] = [
    {
        "fn": "VaultDoor::route_with",
        "file": "pion/station-host/host_vault/src/member_routes.pion",
        "prefix": "/vault",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['if path.starts_with("/vault/")', "path.slice(6,path.length())"]),
    },
    {
        "fn": "route_read",
        "file": "pion/station/packages/reader_serve/src/proto.pion",
        "prefix": "",
        "methods": frozenset({"GET"}),
        "strip": "/admin/api",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['_ if ask.method == "GET" || (ask.method == "POST" && path.starts_with("/changed/")) =>', "read_later(owner,ask,LaneAsked::Route(path,query,changed)"]),
        "chain": [("pion/station-host/host_sessions/src/member_reads.pion", ['reader_serve::route_read("/admin/api" + path'])],
    },
    {
        "fn": "presets_route",
        "file": "pion/station-host/host_sessions/src/presets_routes.pion",
        "prefix": "",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['if path == "/presets" || path.starts_with("/presets/")', "presets_route(at,owner.data,ask.method,path"]),
    },
    {
        "fn": "projects_route",
        "file": "pion/station-host/host_sessions/src/projects_routes.pion",
        "prefix": "",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['(path.starts_with("/threads/") && path.ends_with("/classification"))', "projects_route(db,remoting.events,at.home,ws,ask.method,path"]),
    },
    {
        "fn": "changed_read",
        "file": "pion/station/packages/reader_serve/src/proto.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "/admin/api",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['let changed = if ask.method == "POST" { Some(ask.body) } else { None }', "read_later(owner,ask,LaneAsked::Route(path,query,changed)"]),
        "chain": [("pion/station-host/host_sessions/src/member_reads.pion", ['reader_serve::changed_read("/admin/api" + path'])],
    },
    {
        "fn": "site_signin_member_action",
        "file": "pion/station-host/host_sessions/src/site_signin_member.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "",
        "segments": (("browser", "sign-ins"), 4, "action"),
        "evidence": ("pion/station-host/host_sessions/src/members.pion", [
            'if path.starts_with("/browser/sign-ins/")', "site_signin_member(w,db,owner,pool,connects,ask,path)"]),
        "chain": [("pion/station-host/host_sessions/src/site_signin_member.pion", [
            'if ask.method != "POST" || parts.length() != 5',
            "db,owner,id,parts[4],ask.viewer.email,ask.viewer.workspace,"])],
    },
    {
        "fn": "DevicePairActor::route",
        "file": "pion/station-host/host_sessions/src/device_pairing.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "",
        "segments": (("devices", "pair"), 3, "op"),
        "evidence": ("pion/station-host/host_sessions/src/members.pion", [
            'if ask.method == "POST" && path.starts_with("/devices/pair/")',
            "remoting.device_pair_route(s,owner.stop,ask,path.slice(14,path.length()))"]),
        "chain": [
            ("pion/station-host/host_sessions/src/device_pair_routes.pion", ["desk.submit(op,ask)"]),
            ("pion/station-host/host_sessions/src/device_pairing.pion", [
                "actor.route(workers,op,ask)", "ask.answer(response.status"]),
        ],
    },
    {
        "fn": "plain_route",
        "file": "pion/station-host/host_vault/src/plain_routes.pion",
        "prefix": "/vault",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_vault/src/member_routes.pion", ['if rest == "/plain" || rest == "/plain/item" || rest == "/plain/lasts"', "plain_route(db, m, method, rest,"]),
        "chain": [("pion/station-host/host_sessions/src/members.pion", ['if path.starts_with("/vault/")', "path.slice(6,path.length())"])],
    },
    {
        "fn": "mcp_servers_route",
        "file": "pion/station-host/host_sessions/src/managed_mcp_door.pion",
        "prefix": "",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ["mcp_servers_route(w,owner.data,m.managed,viewer.manages(),ask.method,path,ask.body,viewer.email)"]),
    },
    {
        "fn": "hub_move_inner",
        "file": "pion/station-host/host_sessions/src/hub_connect_move.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "",
        "segments": (("connects", PARAM, "hub"), 4, "stage"),
        "evidence": ("pion/station-host/host_sessions/src/connects_calls.pion", [
            '("POST",4) if parts[0] == "connects" && parts[2] == "hub"', "hub_move(w,self,asker,seg(parts[1]),parts[3],input)"]),
        "chain": [("pion/station-host/host_sessions/src/hub_connect_move.pion", ["hub_move_inner(w, job, asker, ws, id, stage, input)"])],
    },
    *SCREEN_MOUNTS,
]

_ANSWERING = re.compile(r"->\s*(?:Option\[)*\s*(?:host_http::Reply|\(Int,\s*String\)|Route|SettingsRouted|Unit)(?!\w)")
_MEMBER_SIG = re.compile(r"\bMemberAsk\b|\bViewer\b")
_MEMBER_RUN = re.compile(r"^Member\w+::run$")
# Note: `Some(None)` in `Option[Option[Reply]]` dispatchers means async-accepted (answered later), never a refusal.
_REFUSAL = re.compile(
    r"^\s*(?:return\s+)?(?:None|(?:Some\(\s*)*(?:said|said_json|no|json_error|refuse|lock_said|screen_admin_error|coded|generic)\(\s*4\d\d"
    r"|(?:Some\(\s*)*(?:no_route\(|said_coded\(\s*[^,()]+,\s*4\d\d)"
    r"|(?:Some\(\s*)*host_http::Reply::\{\s*status\s*:\s*4\d\d|(?:Some\(\s*)*\(\s*4\d\d\s*,|Route::(?:Not|Missing|Refuse)\b)"
)
_INLINE_ASK = re.compile(r"^[ \t]*if\s+(ask\.method\s*==\s*\"[A-Z]+\"\s*&&\s*.*?(?:ask\.path|path_of\(ask\)).*?)\s*\{\s*$", re.M)


def _route(door: str, method: str, path: str, file: str, line: int, how: str, stub: bool) -> dict[str, Any]:
    return {"door": door, "method": method, "path": path, "canonical": canonical(method, path), "file": file, "line": line, "how": how, "is_501": stub}


# ---------------------------------------------------------------------------------------------------------------------
# Registrations
# ---------------------------------------------------------------------------------------------------------------------

_REG = re.compile(r'\broutes\.(add|pattern|get|post|put|delete|prefix|prefix_any)\(\s*(?:"([A-Z]+)"\s*,\s*)?"([^"]+)"')
# The station's listeners as host_main serves them (`host_http::Door`), by the name of the Node door each stands for.
PION_DOORS = {"Agents": "agents", "Admin": "loopback", "LocalStatus": "status_socket"}


def _wiring(files: list[tuple[str, str]]) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    """Which doors each registering function's routes are on: read from the loop that serves the doors
    (`let (fd, door) = if i == 0 { (mcp, host_http::Door::Agents) } …`, the `if i == N { register_x(…routes…) }` blocks
    in it) and from `serve_routes`' own (`routes.get("/healthz", …)` on all, `match door { LocalStatus => … }`).
    Returns (function -> doors, "serve_routes:<door>" pseudo-entries for what serve_routes adds per door)."""
    fn_doors: dict[str, set[str]] = collections.defaultdict(set)
    common: dict[str, set[str]] = collections.defaultdict(set)
    for f, raw in files:
        if "host_http::serve_routes(" not in raw or "host_http::Door::" not in raw:
            continue
        clean = blank_comments(raw, ts=False)
        for lm in re.finditer(r"for\s+i\s+in\s+0\.\.<(\d+)\s*\{", clean):
            loop = clean[lm.end() - 1:match_close(clean, lm.end() - 1)]
            if "serve_routes(" not in loop:
                continue
            n = int(lm.group(1))
            dm = re.search(r"let\s*\(\s*fd\s*,\s*door\s*\)\s*=\s*(.+)", loop)
            doors = re.findall(r"host_http::Door::(\w+)", dm.group(1)) if dm else []
            if len(doors) != n:
                raise SystemExit(f"parity_audit: {f} serves {n} doors but names {doors}")
            for im in re.finditer(r"(?m)^[ \t]*if\s+([^{}\n]+?)\s*\{", loop):
                cond = im.group(1)
                if not re.search(r"\bi\s*==", cond):
                    continue
                b = im.end() - 1
                block = loop[b:match_close(loop, b)]
                which = set()
                for i in range(n):
                    expr = re.sub(r"\bi\s*==\s*(\d+)", lambda x: "True" if int(x.group(1)) == i else "False", cond)
                    expr = re.sub(r"\b(?!True\b|False\b)[a-z_]\w*\b", "True", expr).replace("&&", " and ").replace("||", " or ").replace("!", " not ")
                    try:
                        if eval(expr, {"__builtins__": {}}):  # noqa: S307 (only True/False/and/or/not remain)
                            which.add(PION_DOORS.get(doors[i], doors[i]))
                    except SyntaxError:
                        which |= {PION_DOORS.get(d, d) for d in doors}
                for cm in re.finditer(r"(?:\b[\w]+::)?(\w+)\([^()]*\broutes\b", block):
                    fn_doors[cm.group(1)] |= which
        # what serve_routes itself adds
    for f, raw in files:
        if "serve_device_http_stream(" in raw:
            clean = blank_comments(raw, ts=False)
            for dm in re.finditer(r"serve_device_http_stream\([^;\n]*?(?:\b[\w]+::)?(\w+_http_routes)\(", clean):
                fn_doors[dm.group(1)].add("device_bridge")
        if "pub fn serve_routes(" not in raw:
            continue
        clean = blank_comments(raw, ts=False)
        fm = re.search(r"pub fn serve_routes\(", clean)
        b = clean.index("{", match_close(clean, fm.end() - 1))
        body = clean[b:match_close(clean, b)]
        mm = re.search(r"match\s+door\s*\{", body)
        arms_txt = body[mm.start():match_close(body, mm.end() - 1)] if mm else ""
        for r in _REG.finditer(body):
            if arms_txt and mm.start() <= r.start() < mm.start() + len(arms_txt):
                arm = re.findall(r"(\w+)\s*=>[^\n]*$", body[:r.end()].rsplit("\n", 1)[-1] + body[r.end():].split("\n", 1)[0])
                for d in arm:
                    common[r.group(3)].add(PION_DOORS.get(d, d))
            else:
                common[r.group(3)] |= set(PION_DOORS.values())
    return fn_doors, common


def registered_routes(repo: Path) -> list[dict[str, Any]]:
    files = [(rel(repo, p), read_text(p)) for p in pion_prod_files(repo)]
    fn_doors, common = _wiring(files)
    # a register function's doors reach the functions it hands its `routes` to
    calls: dict[str, set[str]] = collections.defaultdict(set)
    reg_fns: dict[str, list[tuple[str, PionFn]]] = collections.defaultdict(list)
    for f, raw in files:
        if "routes" not in raw:
            continue
        for fn in pion_functions(f, raw):
            if "routes" not in fn.sig:
                continue
            reg_fns[fn.short].append((f, fn))
            for cm in re.finditer(r"(?:\b[\w]+::|\.)?(\w+)\([^()]*\broutes\b", fn.body):
                calls[fn.short].add(cm.group(1))
    changed = True
    while changed:
        changed = False
        for caller, callees in calls.items():
            for c in callees:
                if fn_doors.get(caller) and not fn_doors[caller] <= fn_doors[c]:
                    fn_doors[c] |= fn_doors[caller]
                    changed = True
    out: list[dict[str, Any]] = []
    for name in sorted(reg_fns):
        for f, fn in reg_fns[name]:
            for m in _REG.finditer(fn.body):
                kind, meth, path = m.group(1), m.group(2), m.group(3)
                at = m.start()
                call = fn.body[at:match_close(fn.body, fn.body.index("(", at))]
                stub = bool(re.search(r"\b501\b", call))
                methods = [meth] if meth else ["*"] if kind.startswith("prefix") else [kind.upper()] if kind in ("get", "post", "put", "delete") else ["POST"]
                local_admin = path.startswith("/admin-api/") or path == "/admin-api"
                doors = ["local_admin"] if local_admin else ["parts"] if path.startswith("/parts/") else sorted(common.get(path) if name == "serve_routes" else fn_doors.get(name, set())) or ["unwired"]
                shown = path[len("/admin-api"):] if local_admin else path
                paths = [shown, shown.rstrip("/") + "/*"] if kind.startswith("prefix") else [shown]
                for door in doors:
                    if door == "device_bridge" and kind.startswith("prefix") and shown == "/":
                        for am in re.finditer(r'\(\s*"([A-Z]+)"\s*,\s*"(/[^"]*)"\s*\)\s*=>', call):
                            out.append(_route(door, am.group(1), am.group(2), f, line_of(fn.text, fn.body_at + at + am.start()), "registered", stub))
                        continue
                    for mm in methods:
                        for pp in paths:
                            out.append(_route(door, mm, pp, f, line_of(fn.text, fn.body_at + at), "registered", stub))
    return out


# ---------------------------------------------------------------------------------------------------------------------
# The member door's dispatch
# ---------------------------------------------------------------------------------------------------------------------

def _scope_of(fn: PionFn, predicates: dict[str, tuple[list[str], str]], prefix: str) -> Scope:
    sc = Scope(predicates=predicates, path_prefix=prefix)
    body = fn.body
    for m in re.finditer(r"\blet\s+(?:mut\s+)?(\w+)\s*=\s*(?:[\w.]+)\.split\(\s*\"/\"\s*\)", body):
        sc.parts[m.group(1)] = 1
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*split_ascii\(\s*\w+\s*,\s*47\s*\)", body):
        sc.parts[m.group(1)] = 1
    for m in re.finditer(r"\bfor\s+(\w+)\s+in\s+[\w.]+\.split\(\s*\"/\"\s*\)\s*\{\s*if\s+\1\s*!=\s*\"\"\s*\{\s*(\w+)\.push\(\s*\1\s*\)", body):
        sc.parts[m.group(2)] = 0
    # (a parameter named `parts` is the caller's raw split: `personal_thread_mark(method, parts)`)
    if "parts : Array[String]" in fn.sig and "parts" not in sc.parts:
        sc.parts["parts"] = 1
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*(\w+)\[(\d+)\]\s*$", body, re.M):
        if m.group(2) in sc.parts:
            sc.aliases[m.group(1)] = (m.group(2), int(m.group(3)))
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*(\w+)\.length\(\)\s*$", body, re.M):
        sc.lengths[m.group(1)] = m.group(2)
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*if\s+(.+?)\s*\{[^{}]*\}\s*else\s*\{\s*\"\"\s*\}", body):
        sc.cond_vars[m.group(1)] = m.group(2)
    for m in re.finditer(r"^[ \t]*let\s+(\w+)\s*=\s*(.+)$", body, re.M):
        var, rhs = m.group(1), m.group(2).strip()
        if var in sc.parts or var in sc.aliases or var in sc.lengths or var in sc.cond_vars:
            continue
        if rhs.startswith(("if ", "match ")) or "{" in rhs:
            continue
        # Join continuation lines for multi-line boolean expressions ending in `||` / `&&`.
        end = m.end()
        while rhs.endswith(("||", "&&")) and end < len(body):
            nl = body.find("\n", end + 1)
            nxt = body[end + 1:nl if nl >= 0 else len(body)].strip()
            rhs = rhs + " " + nxt
            end = nl if nl >= 0 else len(body)
        if re.search(r"==|!=|&&|\|\|", rhs):
            sc.bool_vars[var] = rhs
    return sc


def _predicates(fns: list[PionFn]) -> dict[str, tuple[list[str], str]]:
    """Boolean helpers whose body is one expression: inlined where a condition calls them."""
    out: dict[str, tuple[list[str], str]] = {}
    for fn in fns:
        if not re.search(r"->\s*Bool\s*$", fn.sig.strip()):
            continue
        body = fn.body.strip()
        if "\n" in body.strip() and len([ln for ln in body.splitlines() if ln.strip()]) > 1:
            continue
        params = re.findall(r"(\w+)\s*:", fn.sig[fn.sig.index("("):])
        out[fn.short] = (params, body)
    return out


class _Walker:
    def __init__(self, fn: PionFn, scope: Scope, strip: str, emit, callee_methods, action_segment: int | None = None) -> None:
        self.fn = fn
        self.scope = scope
        self.strip = strip
        self.emit = emit
        self.callee_methods = callee_methods
        self.action_segment = action_segment

    def route_path(self, constraint: Cons) -> str | None:
        if self.action_segment is not None and self.action_segment not in constraint.seg_map():
            return None
        path = resolve_path(constraint)
        if path is not None and self.strip and (path == self.strip or path.startswith(self.strip + "/")):
            return path[len(self.strip):] or "/"
        return path

    def statements(self, text: str):
        """Top-level statements of a block: (start, end) offsets, a statement ending at a newline at depth 0."""
        i, n = 0, len(text)
        while i < n:
            while i < n and text[i] in " \t\r\n;":
                i += 1
            if i >= n:
                break
            j, depth = i, 0
            while j < n:
                ch = text[j]
                if ch == '"':
                    j += 1
                    while j < n and text[j] != '"':
                        j += 2 if text[j] == "\\" else 1
                elif ch in "([{":
                    depth += 1
                elif ch in ")]}":
                    depth -= 1
                elif ch in "\n;" and depth <= 0:
                    rest = text[j:].lstrip()
                    if not rest.startswith("else") and not rest.startswith("|"):
                        break
                j += 1
            yield i, j
            i = j + 1

    def walk(self, text: str, base: int, ctx: list[Cons]) -> list[Cons]:
        """Walks a block's statements; what holds at its end (its early returns ruled out)."""
        for s, e in self.statements(text):
            if not ctx:
                return ctx
            stmt = text[s:e]
            st = stmt.lstrip()
            if st.startswith("if "):
                ctx = self.if_chain(stmt, base + s, ctx)
            elif re.match(r"let\s+(?:mut\s+)?\w+(?:\s*:[^=]+)?\s*=\s*if\s+", st):
                k = stmt.index("if ")
                ctx = self.if_chain(stmt[k:], base + s + k, ctx)
            elif _match_head(st):
                ctx = self.match_stmt(stmt, base + s, ctx)
        return ctx

    def if_chain(self, stmt: str, at: int, ctx: list[Cons]) -> list[Cons]:
        pos = 0
        conds: list[str] = []
        while True:
            m = re.match(r"\s*(?:else\s+)?if\s+", stmt[pos:])
            if not m:
                break
            cstart = pos + m.end()
            brace = _open_brace(stmt, cstart)
            if brace < 0:
                return ctx
            cond = stmt[cstart:brace]
            end = match_close(stmt, brace)
            block = stmt[brace + 1:end - 1]
            branch = and_all(ctx, cons_of(cond, self.scope))
            self.branch(branch, block, at + brace + 1, "if")
            conds.append(cond)
            pos = end
            em = re.match(r"\s*else\s*\{", stmt[pos:])
            if em:
                b2 = pos + em.end() - 1
                rest = ctx
                for c in conds:
                    rest = and_all(rest, cons_of(c, self.scope, neg=True))
                self.branch(rest, stmt[b2 + 1:match_close(stmt, b2) - 1], at + b2 + 1, "else")
                return ctx
            if not re.match(r"\s*else\s+if\b", stmt[pos:]):
                break
        # An early return: what follows holds only where none of the conditions did.
        if len(conds) == 1 and _returns(block):
            return and_all(ctx, cons_of(conds[0], self.scope, neg=True))
        return ctx

    def match_stmt(self, stmt: str, at: int, ctx: list[Cons]) -> list[Cons]:
        mm = re.search(r"\bmatch\s+", stmt)
        brace = _open_brace(stmt, mm.end())
        if brace < 0:
            return ctx
        subject = stmt[mm.end():brace].strip()
        body_end = match_close(stmt, brace)
        arms = _arms(stmt[brace + 1:body_end - 1])
        binding = bool(re.match(r"\s*let\b", stmt))
        kept: list[Cons] = []
        taken: list[Cons] = []
        for pat, guard, arm_body, off in arms:
            if pat.strip() == "_":
                if binding and _returns(arm_body):
                    continue
                rest = [c for c in ctx if not any(t.and_(c) == c for t in taken)] if taken else ctx
                self.branch(rest, arm_body, at + brace + 1 + off, "match_default")
                continue
            pc = self.pattern_cons(subject, pat)
            if pc is None:
                continue
            branch = and_all(ctx, pc)
            if guard:
                branch = and_all(branch, cons_of(guard, self.scope))
            taken.extend(pc)
            if binding:
                if not _returns(arm_body):
                    kept.extend(branch)
                self.branch(branch, arm_body, at + brace + 1 + off, "match_binding")
            else:
                self.branch(branch, arm_body, at + brace + 1 + off, "match")
        if binding and kept and any(p.strip() == "_" and _returns(b) for p, _, b, _ in arms):
            return kept
        return ctx

    def pattern_cons(self, subject: str, pat: str) -> list[Cons] | None:
        subs = [x.strip() for x in _split_top(_strip_parens(subject), ",")]
        out: list[Cons] = []
        for alt in _split_top(pat, "|"):
            alt = alt.strip()
            vals = [x.strip() for x in _split_top(_strip_parens(alt), ",")]
            if len(vals) != len(subs):
                return None
            expr = []
            for sub, val in zip(subs, vals):
                if val == "_":
                    continue
                if re.fullmatch(r"-?\d+", val):
                    expr.append(f"{sub} == {val}")
                elif re.fullmatch(r'"(?:\\.|[^"\\])*"', val):
                    expr.append(f"{sub} == {val}")
                else:
                    return None
            out.extend(cons_of(" && ".join(expr) if expr else "true", self.scope))
        return out

    def refuses(self, block: str) -> bool:
        """Whether every way out of a block is a refusal (None, a 4xx, `Route::Not`): its last statement and each
        `return` in it, however many lines it spans."""
        stmts = list(self.statements(block))
        if not stmts:
            return False
        last = block[stmts[-1][0]:stmts[-1][1]].strip()
        if not _REFUSAL.match(last):
            return False
        return all(_REFUSAL.match(_expr_at(block, m.start())) for m in re.finditer(r"\breturn\b", block))

    def emit_only(self, ctx: list[Cons], at: int, how: str) -> None:
        for c in ctx:
            # (a method named by a guard's `!= "A" && != "B"`, never the rest of all methods `!= "GET"` leaves)
            if c.methods is None or len(c.methods) > 3:
                continue
            for one in split_segs(c):
                path = self.route_path(one)
                if path is None:
                    continue
                for m in sorted(c.methods):
                    self.emit(m, path, self.fn, at, how, False)

    def branch(self, ctx: list[Cons], block: str, at: int, how: str) -> None:
        if not ctx:
            return
        refusal = self.refuses(block)
        stub = bool(re.search(r"\b501\b", block))
        if not refusal:
            for c in ctx:
                for one in split_segs(c):
                    path = self.route_path(one)
                    if path is None:
                        continue
                    methods = one.methods
                    if methods is None:
                        methods = self.callee_methods(block)
                    if methods is None:
                        self.emit(None, path, self.fn, at, how, stub)
                        continue
                    for m in sorted(methods):
                        self.emit(m, path, self.fn, at, how, stub)
        end = self.walk(block, at, ctx)
        # What reaches the block's end past its own guards is answered there (`if path == "/station-marks" { if method
        # != "GET" { return 405 } … }`).
        if end != ctx and not refusal:
            stmts = list(self.statements(block))
            last = block[stmts[-1][0]:stmts[-1][1]].lstrip() if stmts else ""
            if last and not _match_head(last) and not last.startswith("if "):
                self.emit_only(end, at + len(block), how + "_fallthrough")


def _expr_at(text: str, at: int) -> str:
    """The statement starting at `at`, to its newline at bracket depth 0 (a `return Some(` spanning lines whole)."""
    depth, i = 0, at
    while i < len(text):
        ch = text[i]
        if ch == '"':
            i += 1
            while i < len(text) and text[i] != '"':
                i += 2 if text[i] == "\\" else 1
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if depth < 0:
                break
        elif ch in "\n;" and depth <= 0:
            break
        i += 1
    return text[at:i]


def _match_head(st: str) -> bool:
    return bool(re.match(r"(?:let\s+(?:mut\s+)?[\w()\s,]+(?::[^=]+)?=\s*)?match\s+", st))


def _open_brace(s: str, start: int) -> int:
    """The `{` opening the block after a condition starting at `start` (not one inside its own parentheses)."""
    depth, i = 0, start
    while i < len(s):
        ch = s[i]
        if ch == '"':
            i += 1
            while i < len(s) and s[i] != '"':
                i += 2 if s[i] == "\\" else 1
        elif ch in "([":
            depth += 1
        elif ch in ")]":
            depth -= 1
        elif ch == "{" and depth == 0:
            # `Struct::{…}` or `fn(…) {` inside the condition are not its block.
            if s[i - 2:i] == "::":
                i = match_close(s, i)
                continue
            return i
        i += 1
    return -1


def _returns(block: str) -> bool:
    """Whether a block's last statement (however many lines it spans) is a `return`."""
    text = block.strip()
    starts = [0]
    depth, i = 0, 0
    while i < len(text):
        ch = text[i]
        if ch == '"':
            i += 1
            while i < len(text) and text[i] != '"':
                i += 2 if text[i] == "\\" else 1
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch in "\n;" and depth <= 0:
            starts.append(i + 1)
        i += 1
    last = next((text[k:].lstrip() for k in reversed(starts) if text[k:].strip()), "")
    return last.startswith("return")


def _arms(body: str) -> list[tuple[str, str | None, str, int]]:
    """A match's arms: (pattern, guard, body, offset of body)."""
    out = []
    i, n = 0, len(body)
    while i < n:
        while i < n and body[i] in " \t\r\n":
            i += 1
        if i >= n:
            break
        arrow = _find_top(body, "=>", i)
        if arrow < 0:
            break
        head = body[i:arrow]
        gm = _split_top_if(head)
        pat, guard = gm
        j = arrow + 2
        while j < n and body[j] in " \t":
            j += 1
        if j < n and body[j] == "{":
            end = match_close(body, j)
            arm, off = body[j + 1:end - 1], j + 1
            i = end
        else:
            k, depth = j, 0
            while k < n:
                ch = body[k]
                if ch == '"':
                    k += 1
                    while k < n and body[k] != '"':
                        k += 2 if body[k] == "\\" else 1
                elif ch in "([{":
                    depth += 1
                elif ch in ")]}":
                    depth -= 1
                elif ch in "\n;" and depth <= 0:
                    break
                k += 1
            arm, off = body[j:k], j
            i = k + 1
        out.append((pat.strip(), guard, arm, off))
    return out


def _find_top(s: str, tok: str, start: int) -> int:
    depth, i = 0, start
    while i < len(s):
        ch = s[i]
        if ch == '"':
            i += 1
            while i < len(s) and s[i] != '"':
                i += 2 if s[i] == "\\" else 1
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif depth == 0 and s.startswith(tok, i):
            return i
        i += 1
    return -1


def _split_top_if(head: str) -> tuple[str, str | None]:
    k = _find_top(head, " if ", 0)
    if k < 0:
        return head, None
    return head[:k], head[k + 4:]


def _loose(needle: str) -> re.Pattern[str]:
    """`needle` as code whatever its spacing (`pionc fmt` may space `slice(6,path.length())` out): its tokens in order,
    any whitespace between them, strings as written."""
    toks = re.findall(r'"(?:\\.|[^"\\])*"|\w+|[^\w\s]', needle)
    return re.compile(r"\s*".join(re.escape(t) for t in toks))


def member_routes(repo: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    for m in MOUNTS:
        for ev_file, needles in (m["evidence"], *m.get("chain", [])):
            ev = blank_comments(read_text(repo / ev_file), ts=False) if (repo / ev_file).is_file() else ""
            for needle in needles:
                if not _loose(needle).search(ev):
                    raise SystemExit(f"parity_audit: mount {m['fn']} is not where {ev_file} hands it (missing {needle!r})")
    return member_routes_of([(rel(repo, p), read_text(p)) for p in pion_prod_files(repo)], MOUNTS)


def member_routes_of(files: list[tuple[str, str]], mounts: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The member door's routes in these Pion sources (what the self-test feeds its fixtures to)."""
    all_fns: list[PionFn] = []
    by_file: dict[str, list[PionFn]] = {}
    for f, raw in files:
        fns = pion_functions(f, raw)
        by_file[f] = fns
        all_fns.extend(fns)
    by_short: dict[str, list[PionFn]] = {}
    for fn in all_fns:
        by_short.setdefault(fn.short, []).append(fn)

    routes: list[dict[str, Any]] = []
    unresolved: list[dict[str, Any]] = []

    def callee_methods(block: str) -> frozenset[str] | None:
        for cm in re.finditer(r"(?:\.|\b)(\w+_route)\(", block):
            got: set[str] = set()
            for fn in by_short.get(cm.group(1), []):
                # (one that tells paths apart itself is walked as a dispatcher of its own, its routes its own)
                if re.search(r'\b(?:path|api|route)\s*[!=]=\s*"/', fn.body):
                    continue
                got |= set(re.findall(r'\bmethod\s*[!=]=\s*"([A-Z]+)"', fn.body))
            if got:
                return frozenset(got)
        return None

    def emitter(door_fn_strip: str):
        def emit(method, path, fn: PionFn, at: int, how: str, stub: bool) -> None:
            line = line_of(fn.text, fn.body_at + at)
            if method is None:
                unresolved.append({"file": fn.file, "line": line, "fn": fn.name, "path": path, "why": "no method named"})
                return
            routes.append(_route("member", method, path, fn.file, line, how, stub))
        return emit

    mounted = {(m["file"], m["fn"]): m for m in mounts}
    # A member's ask answered in place in a loop of its own (the sessions actor's `/events`, `/batch`).
    for f in sorted(by_file):
        fns = by_file[f]
        if not fns or "ask.method" not in fns[0]._clean:
            continue
        clean = fns[0]._clean
        for im in _INLINE_ASK.finditer(clean):
            for c in cons_of(im.group(1), Scope()):
                path = resolve_path(c)
                if path is not None and c.methods is not None and len(c.methods) <= 3:
                    for meth in sorted(c.methods):
                        routes.append(_route("member", meth, path, f, line_of(clean, im.start()), "inline_ask", False))
    guarded = _guarded_calls(by_file)
    for f in sorted(by_file):
        fns = by_file[f]
        preds = _predicates(fns)
        for fn in fns:
            mount = mounted.get((f, fn.name))
            if mount is None:
                is_member = (_MEMBER_SIG.search(fn.sig) or "member" in fn.short.lower() or _MEMBER_RUN.match(fn.name)) and _ANSWERING.search(fn.sig)
                if not is_member:
                    continue
            scope = _scope_of(fn, preds, mount["prefix"] if mount else "")
            methods = mount["methods"] if mount else None
            action_segment = None
            if mount and "segments" in mount:
                prefix, length, arg = mount["segments"]
                action_segment = length - 1
                scope.parts["__mount_parts"] = 0
                scope.aliases[arg] = ("__mount_parts", action_segment)
                ctx = [Cons(methods=methods, prefix=prefix, length=length)]
            else:
                ctx = [Cons(methods=methods, prefix=mount.get("route_prefix", ()) if mount else ())]
            guard = guarded.get(fn.short)
            if guard is not None and re.search(r"\b(?:path|api|route)\b", guard):
                ctx = and_all(ctx, cons_of(guard, Scope(path_prefix=scope.path_prefix))) or ctx
            walker = _Walker(fn, scope, mount["strip"] if mount else "", emitter(""), callee_methods, action_segment)
            end = walker.walk(fn.body, 0, ctx)
            # What reaches the function's end past every guard is answered there (`personal_records`: GET and PUT of
            # `/stars` once the method was checked): a route when its path and method are both named by then.
            stmts = list(walker.statements(fn.body))
            last = fn.body[stmts[-1][0]:stmts[-1][1]].lstrip() if stmts else ""
            if end != ctx and not _match_head(last) and not last.startswith("if "):
                walker.emit_only(end, len(fn.body), "fallthrough")
    return routes, unresolved


_GUARD_IF = re.compile(r"^[ \t]*if\s+(.+?)\s*\{", re.M)
_CALLED = re.compile(r"(?:\.|(?<![\w:]))(\w+)\(")


def _guarded_calls(by_file: dict[str, list[PionFn]]) -> dict[str, str]:
    """For each function a guarded block hands the member's ask (`if path == "/rigs" || path.starts_with("/rigs/") {
    return rig_route(…) }`), the path guard of the first such block."""
    out: dict[str, str] = {}
    for f in sorted(by_file):
        fns = by_file[f]
        if not fns:
            continue
        clean = fns[0]._clean
        for m in _GUARD_IF.finditer(clean):
            cond = m.group(1)
            if not re.search(r"\b(?:path|api|route)\s*==\s*\"/|\.starts_with\(\s*\"/", cond):
                continue
            brace = m.end() - 1
            block = clean[brace:min(match_close(clean, brace), brace + 600)]
            for c in _CALLED.finditer(block):
                out.setdefault(c.group(1), cond)
    return out


def extract_pion_routes(repo: Path) -> dict[str, Any]:
    reg = registered_routes(repo)
    mem, unresolved = member_routes(repo)
    return {"registered": reg, "member": mem, "unresolved": unresolved}
