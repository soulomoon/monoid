#!/usr/bin/env python3
# Every `needs.<job>` a job of a workflow (.github/workflows/*.yml) reads, in its `if:`, its steps or its outputs, is a
# job its own `needs:` names: GitHub reads one it does not name as empty, so `contains(…, needs.gone.result)` is false
# for ever and the job it guards never runs (pipeline.yml's `done` left with jobs taken away, which held `deployed/beta`
# back). Prints each one that is not so, and fails then.
#   python3 scripts/ci-needs.py [--self-test]
import glob, os, re, sys

JOB = re.compile(r"^  ([A-Za-z0-9_-]+):\s*(#.*)?$")
NEEDS = re.compile(r"^    needs:\s*(.*?)\s*$")
REF = re.compile(r"(?<![A-Za-z0-9_./-])needs\.([A-Za-z0-9_-]+)\b")


def check(name, text):
    bad, jobs, job, in_jobs, block = [], {}, None, False, False
    for n, line in enumerate(text.split("\n"), 1):
        if re.match(r"^jobs:\s*$", line):
            in_jobs = True
            continue
        if in_jobs and re.match(r"^\S", line):
            in_jobs = False
        if not in_jobs:
            continue
        m = JOB.match(line)
        if m:
            job = {"name": m.group(1), "needs": set(), "refs": []}
            jobs[job["name"]] = job
            block = False
            continue
        if job is None:
            continue
        m = NEEDS.match(line)
        if m:
            v = m.group(1)
            block = v == ""
            job["needs"].update(x.strip() for x in v.strip("[]").split(",") if x.strip())
            continue
        if block:
            m = re.match(r"^      -\s*([A-Za-z0-9_-]+)\s*$", line)
            if m:
                job["needs"].add(m.group(1))
                continue
            block = False
        if re.match(r"^\s*#", line):
            continue
        for r in REF.finditer(line):
            job["refs"].append((n, r.group(1)))
    for j in jobs.values():
        for n, ref in j["refs"]:
            if ref not in j["needs"]:
                bad.append(f"{name}:{n}: job {j['name']} reads needs.{ref}, which its needs: does not name")
    return bad


if "--self-test" in sys.argv:
    good = "jobs:\n  a:\n    runs-on: x\n  b:\n    needs: [a]\n    if: needs.a.result == 'success'\n  c:\n    needs:\n      - a\n      - b\n    if: needs.b.outputs.x\n"
    gone = "jobs:\n  a:\n    runs-on: x\n  done:\n    needs: [a]\n    if: contains(fromJSON('[]'), needs.kit.result) && needs.a.result\n"
    script = "jobs:\n  check-base:\n    steps:\n      - run: python3 scripts/ci-needs.py\n"
    assert check("script", script) == [], check("script", script)
    assert check("good", good) == [], check("good", good)
    assert check("gone", gone) == ["gone:6: job done reads needs.kit, which its needs: does not name"], check("gone", gone)
    print("ci-needs: self-test passed")
    sys.exit(0)
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
bad = []
for path in sorted(glob.glob(os.path.join(root, ".github/workflows/*.yml"))):
    bad += check(os.path.relpath(path, root), open(path, encoding="utf-8").read())
for b in bad:
    print(b)
sys.exit(1 if bad else 0)
