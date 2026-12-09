"""Part D: every request between stations (and hub frame) the Node station serves, against the Pion station's.

A method counts as served only where code dispatches on it: a `case "x.y":` or a `method === "x.y"` test in Node; a
match arm `"x.y" =>` (or `| "x.y"`), a `method == "x.y"` test, or an exact name in a `PlaneInbox::serve([...])` list in
Pion. A string in a request a station sends (`json_str("rig.log")`, `{ method: "rig.log" }`) is a client's and never
counts. A served prefix (`serve(["share."])`) only says where requests go: each `share.*` method is covered by an arm or
test of its own, never by the prefix (`prefix_served_without_handler` lists what such a prefix lets in unanswered).

Hub frames (mesh/hub-protocol.ts `type: "…"`) are inbound where Node dispatches on them and outbound where it only
builds them: an inbound one needs a Pion dispatch, an outbound one a Pion hub file (`hub*.pion`) that writes it. A frame
the Node station neither writes (`type: "…"` in a hub file of its own) nor dispatches on nor takes as the answer to one
it writes (`sleep.ok` to `sleep.req`, by the type less its last part) is another role's (a waker's `wake.pending`, a
client's `client.stations`): listed apart as `other_role`, never missing nor covered. A
dispatch that only turns a method into an enum variant (`CommaStep::CmftDispatch`) counts only where some code matches
on that variant (`parsed_not_consumed` lists those that none does)."""

from __future__ import annotations

import collections
import functools
import re
from pathlib import Path
from typing import Any, Iterable

from .common import blank_comments, pion_prod_files, read_text, rel, ts_prod_files

_NAME = r"[a-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*[A-Za-z0-9_]"
_TS_SERVED = re.compile(r'(?:\bcase\s+"(' + _NAME + r')"\s*:|\b(?:\w+\.)?(?:method|type|kind|op)\s*[!=]==\s*"(' + _NAME + r')")')
_PION_ARM = re.compile(r'(?:Str\(\s*)?"(' + _NAME + r')"\s*\)*\s*(?:=>|\|(?!\|))|(?<!\|)\|\s*(?:Str\(\s*)?"(' + _NAME + r')"\s*\)*\s*(?:=>|\|(?!\|))')
_PION_EQ = re.compile(r'\b(?:\w+\.)*(?:\w*(?:method|kind|op|type|name)|m|k)\s*==\s*"(' + _NAME + r')"')
# A hub frame's type, dotted or not, dispatched on in a hub file.
_HUB_ARM = re.compile(r'"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))|(?<!\|)\|\s*"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))|==\s*"([a-z][a-z.]*)"')
# A hub frame's type matched in a Pion `match` arm (`"x.y" =>` or `| "x.y"`), excluding codec/field `==` checks.
_HUB_MATCH_ARM = re.compile(r'"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))|(?<!\|)\|\s*"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))')
# Outbound hub frame construction in Pion (`("type", s("x.y"))`, `json_obj_set(..., "type", json_str("x.y"))`, or `connector_ask(..., "connect.x", ...)`).
_HUB_OUT_TYPE = re.compile(r'"type"\s*,\s*(?:[\w:]+::)?(?:s|json_str|Str)\(\s*"([a-z][a-z.]*[a-z])"\s*\)')
_HUB_OUT_CONNECTOR = re.compile(r'\b(?:hub_)?connector_ask\s*\([^;\n]*"([a-z][a-z.]*[a-z])"')
# A TS object/type literal `type: "x.y"` or `"type": "x.y"`.
_TS_TYPE_FIELD = re.compile(r'(?:\btype|["\']type["\'])\s*:\s*["\']([a-z][a-z.]*)["\']')
_DOTTED = re.compile(r'"[a-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*"')
_SERVE = re.compile(r"\.serve\(\s*(\[[^\]]*\]|[A-Za-z_]\w*(?:\(\))?)")
_LET_ARR = re.compile(r"\blet\s+([A-Za-z_]\w*)(?:\s*:\s*[^=;\n]+)?\s*=\s*(\[[^\]]*\])")
_FN_ARR = re.compile(r"\bfn\s+([A-Za-z_]\w*)\s*\(\s*\)\s*->\s*Array\[String\]\s*\{([^{}]*)\}")

# Verified non-station Hub protocol frames (`role: "waker"` / `"client"` only; never sent or received by a station).
# Any other frame in hub-protocol.ts is audited fail-closed and never silently exempted as `other_role`.
KNOWN_OTHER_ROLE_FRAMES: frozenset[str] = frozenset({
    "wake.pending",
    "wake.fail",
    "client.wake",
    "client.wake.ok",
    "client.wake.err",
    "client.stations",
    "client.stations.ok",
    "client.life",
})

# Slack's and Feishu's adapters test their platforms' own API methods (`chat.postMessage`): not requests between
# stations, so those files are not read. Group's and Comma's surfaces are still.fail's own protocols and are.
PLATFORM_FILES = re.compile(r"^station/src/(slack|feishu)/|^station/src/tools/slack[^/]*\.ts$|^station/src/api/routes/(slack|feishu)\.ts$")
# A Slack Web API method tested elsewhere (a connect rewriting what it sends) is the platform's, kept apart by kind.
SLACK_API = re.compile(r"^(?:assistant|auth|apps|bots|bookmarks|chat|conversations|dnd|emoji|files|oauth|pins|reactions|search|team|usergroups|users|views)\.[a-z]+[A-Z]\w*$|^auth\.(?:revoke|test)$")
# Dotted strings that are file names, versions or hosts, not methods.
NOT_METHOD = re.compile(r"^(?:e\.g|i\.e|v\d|node\.|[a-z]+\.(?:ts|js|mjs|json|md|txt|sock|db|pion|toml|pem|zst|tar|png|jpg|html|css|com|dev|io|fail)$)")

HUB_PROTOCOL = "station/src/mesh/hub-protocol.ts"


def _kind_of(source: str, name: str) -> str:
    if re.match(r"^station/src/(?:sessions|agents|jobs)/mb-[\w-]+\.ts$", source):
        return "sessions_program"  # (what the Pion sessions program asks of Node: the in-process host answers it)
    if SLACK_API.match(name):
        return "platform_api"
    if source.startswith("station/src/group/"):
        return "group_protocol"
    if source.startswith("station/src/comma/"):
        return "comma_protocol"
    if source.startswith("station/src/device/"):
        return "device_bridge"
    if source.startswith("station/src/mesh/hub-"):
        return "hub_protocol"
    if source.startswith("station/src/cloud/"):
        return "lock_entry"
    return "peer_rpc"


@functools.lru_cache(maxsize=2048)
def _scan_node_served_file(source: str, raw: str) -> tuple[str, ...]:
    if PLATFORM_FILES.search(source):
        return ()
    text = blank_comments(raw, ts=True)
    names: list[str] = []
    seen: set[str] = set()
    for m in _TS_SERVED.finditer(text):
        name = m.group(1) or m.group(2)
        if NOT_METHOD.search(name) or name in seen:
            continue
        seen.add(name)
        names.append(name)
    return tuple(names)


def node_served(files: Iterable[tuple[str, str]]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for source, raw in files:
        for name in _scan_node_served_file(source, raw):
            row = out.setdefault(name, {"method": name, "kind": _kind_of(source, name), "sources": []})
            if source not in row["sources"]:
                row["sources"].append(source)
    return out


def _array_names(clean: str, ref: str) -> list[str] | None:
    """The strings of the array a `serve(...)` argument is: a literal, a `let NAME : Array[String] = [...]` or a function
    whose body is that array."""
    if ref.startswith("["):
        return re.findall(r'"([^"]+)"', ref)
    name = ref.rstrip("()")
    m = re.search(r"\blet\s+" + re.escape(name) + r"\b[^=]*=\s*(\[[^\]]*\])", clean)
    if m:
        return re.findall(r'"([^"]+)"', m.group(1))
    m = re.search(r"\bfn\s+" + re.escape(name) + r"\s*\(\s*\)\s*->\s*Array\[String\]\s*\{([^{}]*)\}", clean)
    if m:
        return re.findall(r'"([^"]+)"', m.group(1))
    return None


_HUB_FILE = re.compile(r"(?:^|/)hub[a-z_]*\.pion$")
_VARIANT = re.compile(r"\s*(?:\{\s*)?(?:return\s+)?(?:Ok\(|Some\()?\s*(?:\w+::)?([A-Z]\w*)::([A-Z]\w*)\b")


def _taken(exact: dict[str, list[str]], parsed: list[tuple[str, str, str]], method: str, f: str, clean: str, at: int) -> None:
    """A dispatch of `method` in `f`: kept, and when all it does is make an enum variant (an `=>` arm's or an
    `if … {` branch's first word), noted so the variant's consumer can be looked for."""
    exact[method].append(f)
    after = clean[at:at + 240]
    brace = re.match(r"[^{\n]*\{", after) if not after.lstrip().startswith(("=>", "|")) else None
    body = after[brace.end():] if brace else after.lstrip().lstrip("=>").lstrip("|")
    vm = _VARIANT.match(body)
    if vm and vm.group(1) not in ("base_codec", "Json", "String"):
        parsed.append((method, f, vm.group(2)))


@functools.lru_cache(maxsize=2048)
def _scan_pion_served_file(
    f: str, raw: str
) -> tuple[
    tuple[str, ...],
    tuple[tuple[str, str], ...],
    tuple[str, ...],
    tuple[str, ...],
    tuple[str, ...],
    tuple[str, ...],
    tuple[str, ...],
]:
    if not _DOTTED.search(raw) and not _HUB_FILE.search(f):
        return ((), (), (), (), (), (), ())
    clean = blank_comments(raw, ts=False)
    exact_d: dict[str, list[str]] = collections.defaultdict(list)
    parsed_l: list[tuple[str, str, str]] = []
    for m in _PION_ARM.finditer(clean):
        _taken(exact_d, parsed_l, m.group(1) or m.group(2), f, clean, m.end())
    for m in _PION_EQ.finditer(clean):
        _taken(exact_d, parsed_l, m.group(1), f, clean, m.end())
    serve_local: list[str] = []
    serve_unresolved: list[str] = []
    for m in _SERVE.finditer(clean):
        ref = m.group(1)
        names = _array_names(clean, ref)
        if names:
            serve_local.extend(names)
        else:
            serve_unresolved.append(ref)
    hl: list[str] = []
    hd: list[str] = []
    hhd: list[str] = []
    if _HUB_FILE.search(f):
        for m in _HUB_OUT_TYPE.finditer(clean):
            hl.append(m.group(1))
        for m in _HUB_OUT_CONNECTOR.finditer(clean):
            hl.append(m.group(1))
        for m in _HUB_ARM.finditer(clean):
            hd.append(m.group(1) or m.group(2) or m.group(3))
        if f.startswith("pion/station-host/"):
            for m in _HUB_MATCH_ARM.finditer(clean):
                hhd.append(m.group(1) or m.group(2))
    return (
        tuple(exact_d.keys()),
        tuple((method, variant) for method, _f, variant in parsed_l),
        tuple(serve_local),
        tuple(serve_unresolved),
        tuple(hl),
        tuple(hd),
        tuple(hhd),
    )


@functools.lru_cache(maxsize=2048)
def _scan_pkg_arrays(raw: str) -> tuple[tuple[tuple[str, tuple[str, ...]], ...], tuple[tuple[str, tuple[str, ...]], ...]]:
    clean = blank_comments(raw, ts=False)
    lets: dict[str, tuple[str, ...]] = {}
    for m in _LET_ARR.finditer(clean):
        lets.setdefault(m.group(1), tuple(re.findall(r'"([^"]+)"', m.group(2))))
    fns: dict[str, tuple[str, ...]] = {}
    for m in _FN_ARR.finditer(clean):
        fns.setdefault(m.group(1), tuple(re.findall(r'"([^"]+)"', m.group(2))))
    return (tuple(lets.items()), tuple(fns.items()))


def pion_served(files: Iterable[tuple[str, str]]) -> dict[str, Any]:
    exact: dict[str, list[str]] = collections.defaultdict(list)
    listed: dict[str, list[str]] = collections.defaultdict(list)
    prefixes: list[tuple[str, str]] = []
    hub_literals: dict[str, list[str]] = collections.defaultdict(list)
    hub_dispatch: dict[str, list[str]] = collections.defaultdict(list)
    hub_host_dispatch: dict[str, list[str]] = collections.defaultdict(list)
    parsed: list[tuple[str, str, str]] = []  # (method, file, enum variant it is only turned into)
    texts = list(files)
    by_pkg_let: dict[str, dict[str, tuple[str, ...]]] = collections.defaultdict(dict)
    by_pkg_fn: dict[str, dict[str, tuple[str, ...]]] = collections.defaultdict(dict)
    for f, raw in texts:
        if ": Array[String]" in raw:
            pkg = f.split("/src/")[0]
            f_lets, f_fns = _scan_pkg_arrays(raw)
            pkg_let = by_pkg_let[pkg]
            for name, vals in f_lets:
                pkg_let.setdefault(name, vals)
            pkg_fn = by_pkg_fn[pkg]
            for name, vals in f_fns:
                pkg_fn.setdefault(name, vals)
    for f, raw in texts:
        f_exact, f_parsed, serve_local, serve_unresolved, f_hl, f_hd, f_hhd = _scan_pion_served_file(f, raw)
        for method in f_exact:
            exact[method].append(f)
        for method, variant in f_parsed:
            parsed.append((method, f, variant))
        for n in serve_local:
            if n.endswith("."):
                prefixes.append((n, f))
            else:
                listed[n].append(f)
        for ref in serve_unresolved:
            if ref.startswith("["):
                names: tuple[str, ...] | list[str] | None = re.findall(r'"([^"]+)"', ref)
            else:
                pkg = f.split("/src/")[0]
                key = ref.rstrip("()")
                names = by_pkg_let.get(pkg, {}).get(key)
                if names is None:
                    names = by_pkg_fn.get(pkg, {}).get(key)
            if names is None:
                continue
            for n in names:
                if n.endswith("."):
                    prefixes.append((n, f))
                else:
                    listed[n].append(f)
        for name in f_hl:
            hub_literals[name].append(f)
        for name in f_hd:
            hub_dispatch[name].append(f)
        for name in f_hhd:
            hub_host_dispatch[name].append(f)
    # A method a library only turns into an enum variant (`if method == "cmft.dispatch" { return
    # CommaStep::CmftDispatch(…) }`) is served only where something matches on that variant.
    unconsumed: dict[str, list[str]] = collections.defaultdict(list)
    for method, f, variant in parsed:
        consumer = re.compile(r"\b" + re.escape(variant) + r"\b(?:\s*\([^()]*\))?\s*(?:=>|\|(?!\|))")
        if not any(consumer.search(raw) for g, raw in texts if variant in raw):
            if f in exact.get(method, []):
                exact[method] = [x for x in exact[method] if x != f]
            unconsumed[method].append(f"{f} ({variant})")
    return {
        "unconsumed": {k: sorted(set(v)) for k, v in unconsumed.items()},
        "exact": {k: sorted(set(v)) for k, v in exact.items()},
        "listed": {k: sorted(set(v)) for k, v in listed.items()},
        "prefixes": sorted(set(prefixes)),
        "hub_literals": {k: sorted(set(v)) for k, v in hub_literals.items()},
        "hub_dispatch": {k: sorted(set(v)) for k, v in hub_dispatch.items()},
        "hub_host_dispatch": {k: sorted(set(v)) for k, v in hub_host_dispatch.items()},
    }


def hub_frames(raw: str) -> list[str]:
    return sorted(set(_TS_TYPE_FIELD.findall(blank_comments(raw, ts=True))))


def _base(frame: str) -> str:
    return frame.rsplit(".", 1)[0]


def station_role(frame: str, written: set[str], inbound: set[str]) -> bool:
    """Whether the Node station sends, dispatches on, or is answered with `frame` (hub-client.ts)."""
    if frame in written or frame in inbound:
        return True
    return any(_base(frame) in (w, _base(w)) for w in written if "." in frame)


def compare(node: dict[str, dict[str, Any]], pion: dict[str, Any], frames: list[str], hub_inbound: set[str],
            hub_written: set[str] | None = None) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    for name in sorted(node):
        r = node[name]
        if name in frames:
            continue
        handlers = sorted(set(pion["exact"].get(name, []) + pion["listed"].get(name, [])))
        via = sorted({f for p, f in pion["prefixes"] if name.startswith(p)})
        rows.append({**r, "status": "covered" if handlers else "missing", "pion_handlers": handlers, "prefix_served_by": via,
                     "parsed_not_consumed": pion.get("unconsumed", {}).get(name, [])})
    for name in frames:
        inbound = name in hub_inbound
        if hub_written is not None and not station_role(name, hub_written, hub_inbound) and name in KNOWN_OTHER_ROLE_FRAMES:
            rows.append({"method": name, "kind": "hub_frame_other_role", "sources": [HUB_PROTOCOL], "status": "other_role",
                         "pion_handlers": [], "prefix_served_by": [], "parsed_not_consumed": []})
            continue
        inferred_reply = hub_written is not None and not inbound and name not in hub_written and station_role(name, hub_written, hub_inbound)
        if inbound:
            handlers = pion["hub_dispatch"].get(name, [])
            kind = "hub_frame_in"
        elif inferred_reply:
            handlers = pion.get("hub_host_dispatch", pion["hub_dispatch"]).get(name, [])
            kind = "hub_frame_in"
        else:
            handlers = pion["hub_literals"].get(name, [])
            kind = "hub_frame_out"
        rows.append({
            "method": name, "kind": kind, "sources": [HUB_PROTOCOL],
            "status": "covered" if handlers else "missing", "pion_handlers": sorted(set(handlers)), "prefix_served_by": [], "parsed_not_consumed": [],
        })
    rows.sort(key=lambda x: (x["kind"], x["method"]))
    missing = [x for x in rows if x["status"] == "missing"]
    other = [x for x in rows if x["status"] == "other_role"]
    unhandled_prefix = sorted({x["method"] for x in missing if x["prefix_served_by"]})
    return {
        "total_node_rpcs": len(rows) - len(other),
        "covered_count": len(rows) - len(missing) - len(other),
        "other_role": [x["method"] for x in other],
        "missing_count": len(missing),
        "by_kind": {k: {"total": sum(1 for x in rows if x["kind"] == k), "missing": sum(1 for x in missing if x["kind"] == k)} for k in sorted({x["kind"] for x in rows if x["status"] != "other_role"})},
        "prefix_served_without_handler": unhandled_prefix,
        "rpcs": rows,
    }


def audit_rpcs(repo: Path, overrides: dict[str, str] | None = None) -> dict[str, Any]:
    ov = overrides or {}
    node_files = [(rel(repo, p), ov[rel(repo, p)] if rel(repo, p) in ov else read_text(p)) for p in ts_prod_files(repo, "station/src")]
    node = node_served(node_files)
    hp = repo / HUB_PROTOCOL
    hp_raw = ov[HUB_PROTOCOL] if HUB_PROTOCOL in ov else (read_text(hp) if hp.is_file() else "")
    frames = hub_frames(hp_raw) if hp_raw else []
    inbound: set[str] = set()
    written: set[str] = set()
    for source, raw in node_files:
        if source.startswith("station/src/mesh/hub-") and source != HUB_PROTOCOL:
            text = blank_comments(raw, ts=True)
            written |= set(_TS_TYPE_FIELD.findall(text))
            inbound |= set(re.findall(r'\bcase\s+"([a-z][a-z.]*)"\s*:', text))
            inbound |= set(re.findall(r'(?<!command)\.type\s*===\s*"([a-z][a-z.]*)"', text))
        elif source in ("station/src/connects/hub.ts", "station/src/connects/workspace.ts"):
            text = blank_comments(raw, ts=True)
            written |= set(_TS_TYPE_FIELD.findall(text))
    pion = pion_served((rel(repo, p), ov[rel(repo, p)] if rel(repo, p) in ov else read_text(p)) for p in pion_prod_files(repo))
    return compare(node, pion, frames, inbound & set(frames), written & set(frames))
