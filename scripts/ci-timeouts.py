#!/usr/bin/env python3
# Every job of every workflow (.github/workflows/*.yml) that runs on a runner says how long it may take, and that is 5
# minutes at most (2026-10-31, as asked: the aim is 3; 10 since 2026-10-22; Pion workflows in PION_WORKFLOWS are capped
# at PION_LIMIT = 3): a job stuck on something (a flow waiting on
# what never comes, a simulator, a lock) fails within 5 minutes instead of holding its PR for 10, or for GitHub's
# default of 6 hours. A job that needs longer is to be made faster, not given longer (2026-10-22: mbui-ios hung 25
# minutes on a PR). Only those in LONGER may exceed 5, up to their listed limits: runs of the day's or by hand, which hold no push back, and two
# not yet made faster. A job whose own runs differ says `${{ github.event_name == 'push' && A || B }}`: A for a push
# (5 at most), B for the others (its LONGER); or `!= 'schedule'`: A for all but the day's run (a push's, the merge
# queue's). A job that calls a workflow (`uses:`) is that workflow's jobs, checked
# there. Prints each one that does not, and fails then.
import glob, os, re, sys

LIMIT = 5
PION_LIMIT = 3
PION_WORKFLOWS = frozenset({
    "pion-station.yml",
    "pion-station-main.yml",
    "pion-ui.yml",
    "pion-updater.yml",
})
# (workflow, job): minutes. prebuild's Windows shell (cold builds around
# 540 s, repeatedly cancelled at 10 minutes across three branches on 2026-11-20; 15 minutes approved by the user), and
# TestFlight's release (330-550 s), still to be made faster; the stable Windows app's, from a later commit's cached build
# when the day before's main has none (2026-11-11: 3m44s, monoid's pack after it) and
# its Android app's with monoid's after it (2026-11-11: cut at 5); the stable station's three platforms, built and signed
# on a shared Mac (2026-11-13: cut at 5 twice on mini1-2, 3m48s on mini1-3); the stable Mac app's, its build and notary with no warm build
# (2026-11-12: 4m59s; 2026-11-13: cut at 5); the side run's station part, its simulators one at a time; the iOS app's of
# a run by hand or the day's, the Linux packages' too, and the Mac and Windows apps' builds of a run by hand, compiling
# what main's store has none of whole (2026-11-13: cut at 5 after mbui moved), and Windows on ARM64's app as the x64
# one's (its builds of a run by hand, its beta's and stable's: a store of its own, with none of its units at first)
LONGER = {
    ("preview.yml", "windows"): 10,
    ("preview.yml", "windows-arm64"): 10,
    ("preview.yml", "ios"): 10,
    ("pipeline.yml", "desktop-build"): 10,
    ("pipeline.yml", "desktop-win"): 10,
    ("pipeline.yml", "desktop-win-arm64"): 10,
    ("preview.yml", "linux"): 10,
    ("prebuild.yml", "build"): 15,
    # Background cache warmer (daily schedule, manual dispatch, and main lockfile/toolchain pushes; blocks no PR/merge).
    ("native-cargo-cache.yml", "warm"): 10,
    ("rules.yml", "tools"): 10,
    ("prebuild.yml", "again"): 10,
    ("mbui-testflight.yml", "release"): 10,
    ("side.yml", "side"): 10,
    ("side.yml", "side-mac"): 10,
    ("stable.yml", "desktop-win"): 10,
    ("stable.yml", "desktop-win-arm64"): 10,
    ("stable.yml", "android"): 10,
    ("stable.yml", "desktop-build"): 10,
    ("stable.yml", "desktop"): 10,
}
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
bad = []
for path in sorted(glob.glob(os.path.join(root, ".github/workflows/*.yml"))):
    name = os.path.relpath(path, root)
    jobs, job, in_jobs = [], None, False
    for n, line in enumerate(open(path, encoding="utf-8"), 1):
        # (a job's or a step's minutes are whole: GitHub's runner takes a step's 3.8, 3.5, 3.4 or 3.2 as 3, cutting it
        # up to 48 s early (preview.yml's ios 43924444930, 2026-11-16). A step that must end to the second runs its
        # command under scripts/with-timeout.sh)
        m = re.match(r"^\s*timeout-minutes:\s*(.+?)\s*$", line)
        if m and re.search(r"\d\.\d", m.group(1)):
            bad.append(f"{name}:{n}: timeout-minutes {m.group(1)}: whole minutes only (scripts/with-timeout.sh for seconds)")
        if re.match(r"^jobs:\s*$", line):
            in_jobs = True
            continue
        if in_jobs and re.match(r"^\S", line):
            in_jobs = False
        if not in_jobs:
            continue
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*(#.*)?$", line)
        if m:
            job = {"name": m.group(1), "timeout": None, "runs": False}
            jobs.append(job)
            continue
        if job is None:
            continue
        m = re.match(r"^    timeout-minutes:\s*(.+?)\s*$", line)
        if m:
            job["timeout"] = m.group(1)
        if re.match(r"^    runs-on:", line):
            job["runs"] = True
    for j in jobs:
        if not j["runs"]:
            continue
        t = j["timeout"]
        wf = os.path.basename(path)
        base_limit = PION_LIMIT if wf in PION_WORKFLOWS else LIMIT
        most = LONGER.get((wf, j["name"]), base_limit)
        m = re.match(r"^\$\{\{ *github\.event_name *(?:== *'push'|!= *'schedule') *&& *(\d+) *\|\| *(\d+) *\}\}$", t or "")
        if t is None:
            bad.append(f"{name}: {j['name']}: no timeout-minutes")
        elif m:
            if int(m.group(1)) > base_limit or int(m.group(2)) > most:
                bad.append(f"{name}: {j['name']}: timeout-minutes {t} (a push's at most {base_limit}, the others' {most})")
        elif not t.isdigit() or int(t) > most:
            bad.append(f"{name}: {j['name']}: timeout-minutes {t} (at most {most})")
for b in bad:
    print(b)
sys.exit(1 if bad else 0)
