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
import re
from pathlib import Path
from typing import Any, Iterable

from .common import blank_comments, pion_prod_files, read_text, rel, ts_prod_files

_NAME = r"[a-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*[A-Za-z0-9_]"
_TS_SERVED = re.compile(r'(?:\bcase\s+"(' + _NAME + r')"\s*:|\b(?:\w+\.)?(?:method|type|kind|op)\s*[!=]==\s*"(' + _NAME + r')")')
_PION_ARM = re.compile(r'"(' + _NAME + r')"\s*(?:=>|\|(?!\|))|(?<!\|)\|\s*"(' + _NAME + r')"\s*(?:=>|\|(?!\|))')
_PION_EQ = re.compile(r'\b(?:\w+\.)*(?:\w*(?:method|kind|op|type|name)|m)\s*==\s*"(' + _NAME + r')"')
# A hub frame's type, dotted or not, dispatched on in a hub file.
_HUB_ARM = re.compile(r'"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))|(?<!\|)\|\s*"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))|==\s*"([a-z][a-z.]*)"')
_DOTTED = re.compile(r'"[a-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*"')
_SERVE = re.compile(r"\.serve\(\s*(\[[^\]]*\]|[A-Za-z_]\w*(?:\(\))?)")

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
    return "peer_rpc"


def node_served(files: Iterable[tuple[str, str]]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for source, raw in files:
        if PLATFORM_FILES.search(source):
            continue
        text = blank_comments(raw, ts=True)
        for m in _TS_SERVED.finditer(text):
            name = m.group(1) or m.group(2)
            if NOT_METHOD.search(name):
                continue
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


def pion_served(files: Iterable[tuple[str, str]]) -> dict[str, Any]:
    exact: dict[str, list[str]] = collections.defaultdict(list)
    listed: dict[str, list[str]] = collections.defaultdict(list)
    prefixes: list[tuple[str, str]] = []
    hub_literals: dict[str, list[str]] = collections.defaultdict(list)
    hub_dispatch: dict[str, list[str]] = collections.defaultdict(list)
    parsed: list[tuple[str, str, str]] = []  # (method, file, enum variant it is only turned into)
    texts = list(files)
    by_pkg_parts: dict[str, list[str]] = collections.defaultdict(list)
    for f, raw in texts:
        if ": Array[String]" in raw:
            by_pkg_parts[f.split("/src/")[0]].append(raw)
    by_pkg = {k: blank_comments("\n".join(v), ts=False) for k, v in by_pkg_parts.items()}
    for f, raw in texts:
        if not _DOTTED.search(raw) and not _HUB_FILE.search(f):
            continue
        clean = blank_comments(raw, ts=False)
        for m in _PION_ARM.finditer(clean):
            _taken(exact, parsed, m.group(1) or m.group(2), f, clean, m.end())
        for m in _PION_EQ.finditer(clean):
            _taken(exact, parsed, m.group(1), f, clean, m.end())
        for m in _SERVE.finditer(clean):
            names = _array_names(clean, m.group(1)) or _array_names(by_pkg.get(f.split("/src/")[0], ""), m.group(1))
            if names is None:
                continue
            for n in names:
                if n.endswith("."):
                    prefixes.append((n, f))
                else:
                    listed[n].append(f)
        if _HUB_FILE.search(f):
            for lit in re.findall(r'"([a-z][a-z.]*[a-z])"', clean):
                hub_literals[lit].append(f)
            for m in _HUB_ARM.finditer(clean):
                hub_dispatch[m.group(1) or m.group(2) or m.group(3)].append(f)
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
    }


def hub_frames(raw: str) -> list[str]:
    return sorted(set(re.findall(r'\btype:\s*"([a-z][a-z.]*)"', blank_comments(raw, ts=True))))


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
        if hub_written is not None and not station_role(name, hub_written, hub_inbound):
            rows.append({"method": name, "kind": "hub_frame_other_role", "sources": [HUB_PROTOCOL], "status": "other_role",
                         "pion_handlers": [], "prefix_served_by": [], "parsed_not_consumed": []})
            continue
        if inbound:
            handlers = pion["hub_dispatch"].get(name, [])
        else:
            handlers = pion["hub_literals"].get(name, [])
        rows.append({
            "method": name, "kind": "hub_frame_in" if inbound else "hub_frame_out", "sources": [HUB_PROTOCOL],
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


def audit_rpcs(repo: Path) -> dict[str, Any]:
    node_files = [(rel(repo, p), read_text(p)) for p in ts_prod_files(repo, "station/src")]
    node = node_served(node_files)
    hp = repo / HUB_PROTOCOL
    frames = hub_frames(read_text(hp)) if hp.is_file() else []
    inbound: set[str] = set()
    written: set[str] = set()
    for source, raw in node_files:
        if source.startswith("station/src/mesh/hub-") and source != HUB_PROTOCOL:
            text = blank_comments(raw, ts=True)
            written |= set(re.findall(r'\btype:\s*"([a-z][a-z.]*)"', text))
            inbound |= set(re.findall(r'\bcase\s+"([a-z][a-z.]*)"\s*:', text))
            inbound |= set(re.findall(r'\.type\s*===\s*"([a-z][a-z.]*)"', text))
    pion = pion_served((rel(repo, p), read_text(p)) for p in pion_prod_files(repo))
    return compare(node, pion, frames, inbound & set(frames), written & set(frames))
