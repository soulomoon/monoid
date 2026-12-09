#!/usr/bin/env python3
"""Holds `stillfail-sched replay` as its own process to `stillfail-sched decide` of each record, line for line.

Logs are made from the golden vectors (`decide` cases as records with a `world`, the projection cases as raw
`describe` rows), each case many times over, and every count of the report is checked against `decide`'s own answer
for that case; then stdin against a file, `--policy`, shadow comparison and its samples, bad and over-long lines, the
gates with `--strict`, plugins, and command lines `replay` refuses. Run from the repository's root.

usage: replay_cli_test.py <stillfail-sched>
"""

import collections
import json
import os
import subprocess
import sys
import tempfile

V = "pion/sched/vectors/"
PLUGIN = "pion/sched/packages/sched_plugin/testdata/"
bad = []


def check(cond, what):
    if not cond:
        bad.append(what)


def run(exe, args, data=None):
    r = subprocess.run([exe] + args, input=data, capture_output=True)
    out = json.loads(r.stdout) if r.stdout.strip() else None
    return r.returncode, out, r.stderr.decode()


def decide(exe, inp, plugins=()):
    args = ["decide"]
    for m, w in plugins:
        args += ["--plugin", m, w]
    r = subprocess.run([exe] + args, input=json.dumps(inp).encode(), capture_output=True)
    return json.loads(r.stdout)


def records():
    """(record, decide input) of every vector a decision is made of."""
    out = []
    for c in json.load(open(V + "conformance.json"))["cases"]:
        if c["fn"] == "decide" and (c.get("expect") or {}).get("ok"):
            out.append((dict(c["input"]), c["input"]))
    for c in json.load(open(V + "projection.json"))["cases"]:
        if "expectedDecision" not in c:
            continue
        rec = {"policy": c["policy"], "request": c["request"], "nowMs": c["nowMs"], "rawStations": c["input"]["stations"]}
        for k in ("accounts", "fullAccountStations", "allowLegacyFallback"):
            if k in c["input"]:
                rec[k] = c["input"][k]
        given = dict(c["input"])
        given["requestRuntime"] = c["request"].get("runtime", "")
        out.append((rec, {"policy": c["policy"], "request": c["request"], "nowMs": c["nowMs"], "world": None, "_project": given}))
    return out


def counts_of(outs):
    acts = {a: 0 for a in ("admit_now", "wakeup", "queue", "reject", "other")}
    rules, reasons, targets = collections.Counter(), collections.Counter(), collections.Counter()
    for o in outs:
        d = o.get("decision") or {}
        a = d.get("action")
        acts[a if a in acts else "other"] += 1
        rules[o["trace"].get("matchedRuleId") or "(none)"] += 1
        reasons[d.get("why") or "(none)"] += 1
        targets[((d.get("selected") or {}).get("targetId")) or "(none)"] += 1
    srt = lambda c: dict(sorted(c.items(), key=lambda kv: kv[0].encode()))
    return acts, srt(rules), srt(reasons), srt(targets)


def write(tmp, name, lines):
    p = os.path.join(tmp, name)
    with open(p, "wb") as f:
        f.write(b"".join(l if isinstance(l, bytes) else (l + "\n").encode() for l in lines))
    return p


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    exe = sys.argv[1]
    with tempfile.TemporaryDirectory(prefix="sched-replay-") as tmp:
        cases(exe, tmp)
    if bad:
        sys.exit("replay_cli_test: %d failed\n  " % len(bad) + "\n  ".join(bad))
    print("replay_cli_test: all passed")


def cases(exe, tmp):
    recs = records()
    oracle = []
    for rec, inp in recs:
        if inp.get("_project") is not None:
            world = subprocess.run([exe, "project"], input=json.dumps(inp["_project"]).encode(), capture_output=True)
            inp = {k: v for k, v in inp.items() if k != "_project"}
            inp["world"] = json.loads(world.stdout)
        oracle.append(decide(exe, inp))
    check(all(o.get("ok") for o in oracle), "every vector record decides")
    raws = sum(1 for r, _ in recs if "rawStations" in r)
    check(raws >= 20, "raw-station records: %d" % raws)

    # 1. A long log (every record many times over): its counts are decide's, line for line.
    times = 1000 // len(recs) + 1
    lines, outs = [], []
    for _ in range(times):
        for (rec, _), o in zip(recs, oracle):
            lines.append(json.dumps(rec, separators=(",", ":")))
            outs.append(o)
    log = write(tmp, "log.ndjson", lines)
    code, rep, err = run(exe, ["replay", log, "--max-p99-us", "2147483647"])
    check(code == 0 and rep and rep["ok"], "long log: exit %d %s" % (code, err[:200]))
    n = len(lines)
    check(n >= 1000, "log has %d lines" % n)
    acts, rules, reasons, targets = counts_of(outs)
    check(rep["total"] == n and rep["evaluated"] == n and rep["errors"] == 0, "long log totals: %r" % {k: rep[k] for k in ("total", "evaluated", "errors")})
    check(rep["actions"] == acts, "actions %r != %r" % (rep["actions"], acts))
    check(rep["byRule"] == rules and list(rep["byRule"]) == list(rules), "byRule")
    check(rep["byReason"] == reasons and list(rep["byReason"]) == list(reasons), "byReason")
    check(rep["byTarget"] == targets and list(rep["byTarget"]) == list(targets), "byTarget")
    lat = rep["latencyUs"]
    check(lat["count"] == n and 0 < lat["p50"] <= lat["p95"] <= lat["p99"] <= lat["max"], "latency %r" % lat)
    check(rep["verdict"] == {"readyForEnforce": True, "blockers": []}, "verdict %r" % rep["verdict"])
    print("replay of %d lines: latencyUs %s" % (n, json.dumps(lat)))

    # 2. Stdin reads as the file does (all but the clock), CRLF and a last line with no newline too.
    strip = lambda r: {k: v for k, v in r.items() if k not in ("latencyUs", "verdict")}
    code2, rep2, _ = run(exe, ["replay"], data=open(log, "rb").read())
    check(code2 == 0 and strip(rep2) == strip(rep), "stdin differs from the file")
    crlf = open(log, "rb").read().replace(b"\n", b"\r\n").rstrip(b"\r\n")
    code3, rep3, _ = run(exe, ["replay"], data=crlf)
    check(code3 == 0 and strip(rep3) == strip(rep), "CRLF log differs")

    # 3. --policy stands for every record's own; an invalid one is refused before any line is read.
    off = write(tmp, "off.json", [json.dumps({"version": 1, "mode": "off"})])
    code, rep, _ = run(exe, ["replay", log, "--policy", off])
    check(code == 0 and rep["actions"]["other"] == n and rep["evaluated"] == n, "--policy off: %r" % rep["actions"])
    inv = write(tmp, "invalid.json", [json.dumps({"version": 9})])
    code, rep, _ = run(exe, ["replay", log, "--policy", inv])
    check(code == 1 and rep["ok"] is False and rep["error"] == "--policy is invalid" and rep["errors"], "invalid --policy: %r" % rep)
    for args in (["--policy", os.path.join(tmp, "missing.json")], ["--policy", write(tmp, "nojson.json", ["{"])]):
        code, rep, _ = run(exe, ["replay", log] + args)
        check(code == 1 and rep["ok"] is False, "unreadable --policy: %r" % rep)

    # 4. Shadow: by target, else by action; samples stop at 20, counts do not.
    first = [(r, o) for (r, _), o in zip(recs, oracle) if (o["decision"] or {}).get("selected")][:30]
    slines, want_match = [], 0
    for i, (rec, o) in enumerate(first):
        r = dict(rec)
        tgt = o["decision"]["selected"]["targetId"]
        if i % 3 == 0:
            r["actualTarget"] = tgt
            want_match += 1
        elif i % 3 == 1:
            r["actualTarget"] = "elsewhere-" + str(i)
        else:
            r["actualAction"] = o["decision"]["action"] if i % 2 == 0 else "wakeup-never"
            want_match += 1 if i % 2 == 0 else 0
        slines.append(json.dumps(r))
    slines.append(json.dumps(recs[0][0]))
    code, rep, _ = run(exe, ["replay", write(tmp, "shadow.ndjson", slines), "--max-diverge-rate", "0.5", "--max-p99-us", "2147483647"])
    sh = rep["shadow"]
    check(sh["compared"] == len(first) and sh["matched"] == want_match and sh["diverged"] == len(first) - want_match, "shadow %r" % {k: sh[k] for k in ("compared", "matched", "diverged")})
    check(abs(sh["divergeRate"] - round(sh["diverged"] / sh["compared"], 4)) < 1e-9 and abs(sh["matchRate"] + sh["divergeRate"] - 1) < 1e-3, "rates %r" % sh)
    check(len(sh["samples"]) == min(20, sh["diverged"]) and sh["samples"][0]["line"] == 2, "samples %r" % sh["samples"][:1])
    s0 = sh["samples"][0]
    check(s0["actualTarget"] == "elsewhere-1" and s0["selectedTarget"] == first[1][1]["decision"]["selected"]["targetId"], "sample %r" % s0)
    blocked = sh["divergeRate"] > 0.5
    check(rep["verdict"]["readyForEnforce"] == (not blocked), "diverge gate %r" % rep["verdict"])
    code, rep, _ = run(exe, ["replay", write(tmp, "shadow.ndjson", slines), "--max-diverge-rate", "0", "--strict", "--max-p99-us", "2147483647"])
    check(code == 1 and rep["ok"] and rep["verdict"]["blockers"] == ["divergeRate %d/%d is over 0" % (sh["diverged"], sh["compared"])], "--strict diverge: %d %r" % (code, rep["verdict"]))

    # 5. Bad lines are counted with their line (blank lines counted, never decided) and the first ten kept.
    blines = ["", "  "]
    for i in range(12):
        blines.append("{not json " + str(i))
    blines += ["[1,2]", json.dumps({"world": {}, "request": {}}), json.dumps({"policy": {"version": 1}, "request": {}})]
    blines.append(json.dumps(recs[0][0]))
    blines.append("x" * (4 * 1024 * 1024 + 1))
    blines.append(json.dumps(recs[1][0]))
    code, rep, _ = run(exe, ["replay", write(tmp, "bad.ndjson", blines), "--max-p99-us", "2147483647"])
    check(code == 0 and rep["total"] == 18 and rep["errors"] == 16 and rep["evaluated"] == 2, "bad lines: %r" % {k: rep[k] for k in ("total", "evaluated", "errors")})
    check([s["line"] for s in rep["errorSamples"]] == list(range(3, 13)), "error lines %r" % rep["errorSamples"])
    check(rep["verdict"]["blockers"] == ["16 line(s) not decided"], "error gate %r" % rep["verdict"])
    one = lambda t: run(exe, ["replay"], data=t)[1]["errorSamples"][0]["error"]
    check(one(b"[1]\n") == "the line is not a JSON object", "non-object")
    check(one(b"x" * (4 * 1024 * 1024 + 7)) == "the line is longer than 4194304 bytes", "over-long last line")
    check(one(json.dumps({"policy": {"version": 9}, "world": {}, "request": {}}).encode()) == "the policy is invalid", "decide's own error")
    # (a line of exactly 4 MiB is still read whole: spaces before the record up to it, then one byte more)
    rec = json.dumps(recs[0][0]).encode()
    for pad, want in ((4 * 1024 * 1024 - len(rec), 1), (4 * 1024 * 1024 + 1 - len(rec), 0)):
        rep = run(exe, ["replay", "--max-p99-us", "2147483647"], data=b" " * pad + rec + b"\n")[1]
        check(rep["evaluated"] == want and rep["total"] == 1, "a line of %d bytes: %r" % (len(rec) + pad, rep["errorSamples"]))

    # 6. Gates: rejects and latency, with and without --strict.
    rejects = run(exe, ["replay", log, "--max-reject-rate", "0", "--max-p99-us", "0"])[1]
    want = []
    if acts["reject"]:
        want.append("rejectRate %d/%d is over 0" % (acts["reject"], n))
    want.append("p99 %d us is over 0 us" % rejects["latencyUs"]["p99"])
    check(rejects["verdict"]["blockers"] == want, "gates %r != %r" % (rejects["verdict"]["blockers"], want))
    code, _, _ = run(exe, ["replay", log, "--max-p99-us", "0", "--strict"])
    check(code == 1, "--strict on latency exits 1")
    code, _, _ = run(exe, ["replay", log, "--strict", "--max-p99-us", "2147483647"])
    check(code == 0, "--strict passing exits 0")

    # 7. Plugins: as `decide --plugin`, faults counted and blocking.
    pl = [(PLUGIN + "loop.manifest.json", PLUGIN + "loop.wasm")]
    some = recs[:12]
    want_faults = 0
    for rec, inp in some:
        o = decide(exe, inp, pl)
        want_faults += len(o.get("pluginFaults", [])) + o.get("pluginFaultsDropped", 0)
    code, rep, _ = run(exe, ["replay", write(tmp, "pl.ndjson", [json.dumps(r) for r, _ in some]), "--plugin", pl[0][0], pl[0][1], "--max-p99-us", "2147483647"])
    check(code == 0 and rep["pluginFaults"] == want_faults and want_faults > 0, "plugin faults %r != %d" % (rep and rep["pluginFaults"], want_faults))
    check(("%d plugin fault(s)" % want_faults) in rep["verdict"]["blockers"], "plugin gate %r" % rep["verdict"])
    keep = ["--plugin", PLUGIN + "keep_all.manifest.json", PLUGIN + "keep_all.wasm"]
    code, rep, _ = run(exe, ["replay", log, "--max-p99-us", "2147483647", "--strict"] + keep)
    check(code == 0 and rep["pluginFaults"] == 0 and rep["actions"] == acts and rep["verdict"]["readyForEnforce"], "a plugin that keeps all: %r" % (rep and rep["verdict"]))
    code, rep, _ = run(exe, ["replay", log, "--plugin", PLUGIN + "missing.json", PLUGIN + "loop.wasm"])
    check(code == 1 and rep["ok"] is False, "a plugin that cannot load")

    # 8. Gates compare exact shares: 1 of 20001 blocks a gate of 0, 20 of 2001 passes one of 0.01 (said 0 and 0.01 to
    # 4 decimals), 21 of 2001 does not. Each `reject` line says `admit_now` was done: one divergence and one reject each.
    ok_rec, ok_out = next((r, o) for (r, _), o in zip(recs, oracle) if (o["decision"] or {}).get("action") == "admit_now")
    no_rec = next(r for (r, _), o in zip(recs, oracle) if (o["decision"] or {}).get("action") == "reject")
    hit = json.dumps(dict(ok_rec, actualTarget=ok_out["decision"]["selected"]["targetId"]))
    miss = json.dumps(dict(no_rec, actualAction="admit_now"))
    for k, of, most, want in ((1, 20001, "0", 1), (20, 2001, "0.01", 0), (21, 2001, "0.01", 1)):
        big = write(tmp, "gate.ndjson", [miss] * k + [hit] * (of - k))
        code, rep, _ = run(exe, ["replay", big, "--max-diverge-rate", most, "--max-reject-rate", most, "--max-p99-us", "2147483647", "--strict"])
        sh = rep["shadow"]
        check(code == want and sh["compared"] == of and sh["diverged"] == k and rep["actions"]["reject"] == k, "%d of %d at %s: exit %d %r" % (k, of, most, code, rep["verdict"]))
        blocks = ["divergeRate %d/%d is over %s" % (k, of, most), "rejectRate %d/%d is over %s" % (k, of, most)] if want else []
        check(rep["verdict"]["blockers"] == blocks and sh["divergeRate"] == (0 if k == 1 else round(k / of, 4)), "%d of %d: %r" % (k, of, rep["verdict"]["blockers"]))
    # 9. A world of null reads the raw rows; `includeSandboxes` goes with them to the projection.
    raw = next(r for r, _ in recs if "rawStations" in r)
    a = run(exe, ["replay", "--max-p99-us", "2147483647"], data=json.dumps(raw).encode())[1]
    b = run(exe, ["replay", "--max-p99-us", "2147483647"], data=json.dumps(dict(raw, world=None)).encode())[1]
    check(b["evaluated"] == 1 and b["byTarget"] == a["byTarget"] and b["byRule"] == a["byRule"], "world null: %r" % b["errorSamples"])
    rows = [
        {"id": "gpu-a", "online": True, "os": "linux", "arch": "x64", "load": {"cpus": 8, "gpus": [{"name": "made-up"}], "loadAvg": [0, 0, 0]},
         "scheduling": {"taskCpuSlots": 8, "freeCpuSlots": 0, "accountSummary": [{"runtime": "claude", "usableCount": 1}]}},
        {"id": "sandbox:edge-east-1:colab-g4", "name": "colab-g4", "kind": "sandbox", "sandboxKind": "colab", "gpu": "G4", "accounts": 2,
         "hostId": "edge-east-1", "os": "linux", "arch": "x86_64", "tasks": True},
    ]
    task = {"policy": {"version": 1}, "rawStations": rows, "request": {"kind": "compute_task", "require": {"gpu": True}}, "nowMs": 5}
    for sandboxes, target in ((True, "sandbox:edge-east-1:colab-g4"), (False, "gpu-a")):
        rep = run(exe, ["replay"], data=json.dumps(dict(task, includeSandboxes=sandboxes)).encode())[1]
        check(rep["evaluated"] == 1 and list(rep["byTarget"]) == [target], "includeSandboxes %s: %r" % (sandboxes, rep["byTarget"]))
    wake = run(exe, ["replay"], data=json.dumps(dict(task, includeSandboxes=True)).encode())[1]
    check(wake["actions"]["wakeup"] == 1, "the Colab VM is woken: %r" % wake["actions"])

    # 10. Arguments: what replay does not take is a usage error (2, nothing on stdout); a bad value or file exits 1.
    for args in (["--bogus"], ["--policy"], [log, log], ["--policy", off, "--policy", off], ["--strict", "--strict"],
                 ["--plugin", "m.json"], ["--max-p99-us"], ["-"], [log, "--shadow-plugin", "m", "w"]):
        r = subprocess.run([exe, "replay"] + args, input=b"", capture_output=True)
        check(r.returncode == 2 and not r.stdout, "replay %s: exit %d (want 2)" % (" ".join(args), r.returncode))
    code, rep, _ = run(exe, ["replay", "--max-diverge-rate", "1", "--max-reject-rate", "0", "--max-p99-us", "2147483647"], data=open(log, "rb").read())
    check(code == 0 and rep["ok"] and rep["total"] == n, "the gates' bounds are taken")
    for args in (["--max-diverge-rate", "1.5"], ["--max-reject-rate", "-0.1"], ["--max-reject-rate", "x"],
                 ["--max-p99-us", "1.5"], ["--max-p99-us", "-1"], [os.path.join(tmp, "missing.ndjson")], [tmp]):
        code, rep, _ = run(exe, ["replay"] + args, data=b"")
        check(code == 1 and rep and rep["ok"] is False, "replay %s: exit %d (want 1, ok false)" % (" ".join(args), code))

    # 11. The Pion station's own samples (GET /scheduling/replay-samples, held to these bytes by host_sessions
    # scheduling_replay_test.pion) replay strictly, each decided, a rule naming a person by pseudonym, no address in them.
    samples = "pion/sched/packages/sched_cli/testdata/station_shadow_samples.ndjson"
    code, rep, _ = run(exe, ["replay", samples, "--max-p99-us", "2147483647", "--strict"])
    check(code == 0 and rep["errors"] == 0 and rep["evaluated"] == rep["shadow"]["compared"] == 3 and rep["byRule"] == {"lin": 2, "rest": 1}
          and "@" not in open(samples).read(), "the station's samples: exit %d %r" % (code, rep))


main()
