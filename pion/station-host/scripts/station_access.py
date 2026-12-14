#!/usr/bin/env python3
"""Check station configuration paths and thread entry points.

The review table records counts by file, enclosing function and operation.
Keep the table in exact agreement with the code. A migration can move work
between functions. The totals for configuration paths and short-lived
threads must each stay at or below their respective merge-base totals.
"""
import argparse
import re
import subprocess
from collections import Counter
from pathlib import Path

from parity_audit_lib.common import blank_comments, blank_strings, match_close, pion_prod_files

HOST = Path(__file__).resolve().parents[1]
REPO = HOST.parents[1]
TABLE = HOST / "scripts/station_access.tsv"
CLOUD = HOST.parent / "station-main/packages/station_cloud/src/state.pion"
DECL = re.compile(r"^[ \t]*(?:pub\s+)?(?:fn(?:\[[^\]]+\])?\s+([\w:]+)\s*\(|(test|bench)\s+\"|(?:struct|enum)\s+(\w+))", re.M)
# The shim dequeues events process-wide. Only the sessions actor (including its
# two shutdown drains) consumes them in a station. Each CLI runs on its own.
WAIT = re.compile(r"\bhost_shim\s*::\s*wait\b")
WAIT_LIMITS = {
    ("host_sessions/src/app.pion", "SessionEngine::wait"): 1,
    ("host_sessions/src/actor.pion", "run"): 2,
    ("host_sessions/src/agy_proxy_cli.pion", "run_agy_upstream_proxy"): 1,
    ("host_sessions/src/sandbox_bridge.pion", "run_sandbox_bridge"): 1,
    ("host_main/src/hooks_tui.pion", "hooks_read_stdin_all_started"): 1,
    ("host_main/src/claude_tui_run.pion", "run_claude_tui_os"): 1,
}
SPAWN = re.compile(r"\bspawn\s*\(")
CALL = re.compile(r"\b(?!fn\b)([\w.:]+)\s*\(")
STRING = re.compile(r'"(?:\\.|[^"\\\n])*"|#\|[^\n]*')
ALIAS = re.compile(r"\b(?:\w*(?:config_path|cloud_path|cfg_path)\w*|(?:station_cloud::)?state_path|home_workspace_gen)\b")
# CloudEntryWatch and the memory watcher keep the path in the receiver.
READ = re.compile(r"\b(?:read[\w:]*|fs_read|disk_json)\s*\)?\s*\(\s*(?:w\s*,\s*)?(?:self|h)\.path\b")


def operations(source):
    clean = blank_comments(source, ts=False)
    code = blank_strings(clean)
    decls = list(DECL.finditer(code))
    start, name = 0, "<module>"
    for decl in [*decls, None]:
        end = decl.start() if decl else len(code)
        if name:
            block = code[start:end]
            for hit in WAIT.finditer(block):
                yield start + hit.start(), name, "wait", "host_shim::wait"
            for hit in SPAWN.finditer(block):
                # Associate a spawn with the first two calls in its worker body.
                # Also count two spawns on one line and multiline expressions.
                end_call = match_close(block, hit.end() - 1)
                args = block[hit.end():end_call - 1]
                entry = args.partition("{")[2]
                calls = CALL.findall(entry)
                purpose = ",".join(calls[:2]) or "".join(args.partition(",")[2].split())[:60]
                yield start + hit.start(), name, "spawn", purpose
            relevant = name == "agent_cgroup_said" or ALIAS.search(block) is not None
            for hit in STRING.finditer(clean, start, end):
                value = hit[0][1:-1] if hit[0][0] == '"' else hit[0][2:].strip()
                if value == "/devin/config.json":
                    continue
                if value == "STILLFAIL_CONFIG":
                    relevant = True
                    yield hit.start(), name, "config", "override"
                elif re.search(r"(?:^|[/\\])(?:config|cloud)\.json$", value):
                    relevant = True
                    yield hit.start(), name, "config", re.split(r"[/\\]", value)[-1]
            # Also pin reads in a function which builds or receives a path.
            # Counting only literals would miss a second read of the same local.
            if relevant:
                for call in CALL.finditer(block):
                    if re.search(r"(?:^|::|\.)(?:fs_read\w*|read_(?:file|text|json|object|optional)\w*|disk_json|state_file)$", call[1]):
                        yield start + call.start(), name, "config", "read:" + call[1]
            for hit in ALIAS.finditer(block):
                if hit.start() != 0 and not block[:hit.start()].rstrip().endswith("fn"):
                    yield start + hit.start(), name, "config", hit[0]
            for hit in READ.finditer(block):
                yield start + hit.start(), name, "config", "receiver-path"
        if decl:
            start = end
            name = decl[1] or decl[3]


def inventory():
    for path in [*pion_prod_files(REPO, ("pion/station-host",)), CLOUD]:
        source = path.read_text(encoding="utf-8")
        if not re.search(r"host_shim|spawn|config|cloud|cfg_path|state_path|home_workspace_gen|STILLFAIL_CONFIG|agent_cgroup_said|\.path", source):
            continue
        rel = path.relative_to(HOST.parent).as_posix().removeprefix("station-host/")
        for pos, name, kind, purpose in operations(source):
            yield (kind, rel, name, purpose), source.count("\n", 0, pos) + 1


CATEGORIES = {
    "spawn": {"resident", "resource", "startup", "short", "fixture"},
    "config": {"path", "transaction", "metadata", "projection"},
}
LIMITED = {("config", "path"), ("spawn", "short")}


def table(text):
    counts, totals, limited = Counter(), Counter(), set()
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        kind, path, fn, purpose, category, count = line.split("\t")
        key = kind, path, fn, purpose
        if key in counts or int(count) <= 0 or category not in CATEGORIES.get(kind, set()):
            raise ValueError(f"invalid approval: {line}")
        counts[key] = int(count)
        if (kind, category) in LIMITED:
            totals[kind, category] += int(count)
            limited.add(key)
    return counts, totals, limited


def violations(actual, lines, current, previous):
    allowed, totals, limited = table(current)
    errors = []
    for key in sorted(actual.keys() | allowed.keys()):
        if key[0] == "wait":
            _, path, fn, _ = key
            if actual[key] > WAIT_LIMITS.get((path, fn), 0):
                errors.append(f"{path}:{lines.get(key, '-')} {fn}: extra host_shim::wait consumer")
            continue
        if actual[key] != allowed[key]:
            kind, path, fn, purpose = key
            errors.append(f"{path}:{lines.get(key, '-')} {fn} {kind} {purpose}: {actual[key]} present, {allowed[key]} approved")
    if previous is not None:
        _, limits, old_limited = table(previous)
        # A short job or path stops counting only when its call site goes away.
        for key in sorted((old_limited - limited) & allowed.keys()):
            kind, path, fn, purpose = key
            errors.append(f"{path} {fn} {kind} {purpose}: reclassified an existing limited entry")
        for kind, category in sorted(totals - limits):
            key = kind, category
            errors.append(f"{kind}/{category}: {totals[key]} approved, base allows {limits[key]}")
    return errors


def check(base):
    actual, lines = Counter(), {}
    for key, line in inventory():
        actual[key] += 1
        lines[key] = line
    previous = None
    if base:
        rel = TABLE.relative_to(REPO).as_posix()
        git = ["git", "-C", str(REPO)]
        if subprocess.check_output([*git, "ls-tree", base, "--", rel]):
            previous = subprocess.check_output([*git, "show", f"{base}:{rel}"], text=True)
    errors = violations(actual, lines, TABLE.read_text(encoding="utf-8"), previous)
    for kind in ["config", "spawn", "wait"]:
        print(kind, sum(n for key, n in actual.items() if key[0] == kind))
    if errors:
        raise SystemExit("\n".join(errors))


def self_test():
    source = '''
// spawn(s, fn() { ignored() })
fn[T] read(x : T) -> Unit {
  let text = "spawn(fake)"
  let path = data + "/config.json"
  let other = station_cloud::state_path(data)
  spawn
    (s, fn() -> Unit { first() }) spawn(s, fn() -> Unit { second() })
}
test "ignored" { spawn(s, fn() -> Unit { third() }) }
pub fn Reader::load() -> Unit { fs_read(w, self.path) }
'''
    got = [(name, kind, purpose) for _, name, kind, purpose in operations(source)]
    assert sum(1 for _ in operations('fn read() { let p = "/config.json"\n fs_read(w,p)\n fs_read(w,p) }')) == 3
    assert got == [("read", "spawn", "first"), ("read", "spawn", "second"),
                   ("read", "config", "config.json"), ("read", "config", "station_cloud::state_path"),
                   ("Reader::load", "config", "receiver-path")], got

    refs = list(operations('fn extra() { let w = host_shim::wait \n host_shim::wait(1L) } // host_shim::wait(2L)'))
    assert [op[2] for op in refs] == ["wait", "wait"]
    for (path, fn), limit in WAIT_LIMITS.items():
        key = "wait", path, fn, "host_shim::wait"
        assert not violations(Counter({key: limit}), {}, "", None)
        assert violations(Counter({key: limit + 1}), {}, "", None)
    assert violations(Counter({("wait", "new.pion", "other", "host_shim::wait"): 1}), {}, "", None)

    paths = "config\ta.pion\tread\tconfig.json\tpath\t2\n"
    short = "spawn\tb.pion\tserve\trequest\tshort\t1\n"
    resident = "spawn\tb.pion\tstart\tworker\tresident\t1\n"
    projection = "config\tc.pion\tproject\tconfig.json\tprojection\t1\n"
    base = paths + short + resident

    # Even an exact table cannot raise one limit by lowering the other.
    def assess(current):
        actual, _, _ = table(current)
        return violations(actual, {}, current, base)

    assert assess(paths + paths.replace("read", "extra") + resident) == [
        "config/path: 4 approved, base allows 2"]
    assert assess(short + short.replace("serve", "extra") + resident) == [
        "spawn/short: 2 approved, base allows 1"]
    for old, new in [("short", "resident"), ("path", "projection")]:
        errors = assess(base.replace("\t" + old + "\t", "\t" + new + "\t"))
        assert len(errors) == 1 and "reclassified" in errors[0]
    assert not assess(projection + short + resident.replace("start", "renamed"))
    assert not assess(base.replace("a.pion", "moved.pion"))
    assert violations(table(base + projection)[0], {}, base, base)
    assert violations(table(base)[0], {}, base + projection, base)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base")
    self_test()
    check(parser.parse_args().base)
