#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-ui.yml`.

Given newline-separated changed repo-relative paths on stdin (or `--all` for
`workflow_dispatch`, `workflow_call`, or git diff errors), emits `key=true|false`
lines for `GITHUB_OUTPUT`; `--main` plans a push to `main` (below):

  ui_check             pion-ui-check (static gates incl. the three-way shell contract, pionc check, pion/ui + core app
                       tests + sf motion, wasm32 of pion/ui and the app's core)
  ui_smoke             pion-app-sfapp-smoke (stillfail + sfstorybook + sfapp smoke/craftsmanship)
  ui_suites            10 heavy pure-UI/app Linux test/build jobs (no pion/client-core, base or rules; the plugins'
                       protocol and registry, which settings links, are theirs)
  host                 pion-app-host-build (Linux sffilm + stillfail_host + the Pion core's Linux link + Android arm64)
  host_win             pion-app-host-windows + pion-app-host-windows-arm64 (stillfail_host's x64 and ARM64 links)
  client_core_test     pion-client-core-test (pion/client-core, pion/rules, pion/sched + what sched_plugin links, schema/perf/math-font parity)
  client_core_contract pion-client-core-contract (live contract against cloud/src and station/src; both cores fed one station;
                       the client core's web packages to wasm32)
  fullstack            pion-app-realsize's full-stack steps (`pion/fullstack`: the app over the real core
                       over the station's own store and reads), run where any of them changes

Fail-open: `--all` sets every output to `true`. On branch pushes, any change to
the workflow file or shared Pion toolchain bootstrap scripts also sets all
outputs to `true`.

On `pull_request` (`--event pull_request`), fast feedback (`ui_check`, `ui_smoke`, `host`,
`client_core_test`, `client_core_contract`, `fullstack`) stays enabled while heavy `host_win`
and `ui_suites` fan-outs only run when their direct inputs change; `merge_group` runs the full
diff plan.

On a push to main, first check recent completed same-repo `merge_group` runs (attempt 1) whose
commit `tree.sha` matches `HEAD^{tree}`: groups proven passing on that exact tree are skipped.
For any remaining groups, fall back to the main push baseline and up to 5 consecutive clean
planned skips (checking each segment diff separately, fail-open on any failure or unmapped input).

On `schedule` (`--schedule`), perform a per-group 5-day cache freshness check for cache-writing
groups only (excluding non-caching motion and contract jobs): skip a group when a recent completed
attempt-1 `push`/`schedule` run on `main` actually executed and passed its cache-writing jobs within
5 days with no changed inputs since; otherwise warm that group.

Main also checks MAIN_INPUTS and unmapped paths in each job's checkout. A workflow or toolchain change,
a repeat attempt of this run or the baseline, or an unverified baseline commit runs all groups.
Log each decision. With vars.PION_UI_MAIN_PLAN set to `off`, run all. With `shadow`, log the plan and run all.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

ALL_KEYS = (
    "ui_check",
    "ui_smoke",
    "ui_suites",
    "host",
    "host_win",
    "client_core_test",
    "client_core_contract",
    "fullstack",
)

ALL_TRIGGER_EXACT = frozenset({
    ".github/workflows/pion-ui.yml",
    "pion/app/TOOLCHAIN",
    "pion/app/TOOLCHAIN_SEED",
    "pion/app/scripts/check-toolchain.sh",
    "pion/app/scripts/ci_build_pion_toolchain.sh",
    "pion/app/scripts/ci_plan_pion_ui.py",
})

SCHED_INPUTS = ("pion/sched/",)

# (the plugins' registry and protocol: the client core's sync links them, so the app, its hosts and the core's tests
# do too, as pion/sched's sched_plugin does)
CLIENT_CORE_PREFIXES = (
    "pion/client-core/",
    "pion/base/",
    "pion/rules/",
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

# (the app's recorded sessions: `pion/client-core/test/sfreplay-audit.test.mjs` replays them through both cores)
APP_RECORDINGS = (
    "pion/app/e2e/traces/",
    "pion/app/e2e/tapes/",
)

# (the full-stack test (`pion/fullstack`) and the station's store and reads it runs the app over)
FULLSTACK_PREFIXES = (
    "pion/fullstack/",
    "pion/station/packages/",
    "pion/station-main/packages/station_store/",
    "pion/station-main/packages/station_ops/",
    "pion/station-main/packages/station_common/",
    "pion/station-main/packages/station_sys/",
)

# (what of them the app's settings links itself, whatever the core: a plugin ask's card works out what a plugin may do)
APP_PLUGIN_PREFIXES = (
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

# Modules shared by the TS core and its web callers, outside client/core-ts/src/.
CORE_SHARED = frozenset({
    "client/base64.ts", "client/calendar.ts", "client/client-auth.ts", "client/collate.ts", "client/delta-apply.ts",
    "client/device-topics.ts", "client/format.ts", "client/host-sql.ts", "client/json.ts", "client/whitespace.ts",
})

CONTRACT_PREFIXES = (
    "cloud/src/",
    "station/src/api/",
    "client/core-ts/src/station/",
    # (the TypeScript core's own database layer, which writes and reads the account databases the cross-core test
    # opens: `pion/client-core/test/ts-account-db.mjs`)
    "client/core-ts/src/db/",
    # (the TypeScript core whole, its tests' station and what it reads beside it: both cores fed one station in
    # `pion/client-core/test/parity-stateful.test.mjs`)
    "client/core-ts/src/",
    "client/i18n/",
    "shared/",
)

CONTRACT_EXACT = frozenset({
    "client/core-ts/test/station-fixture.ts",
    "client/core-ts/test/helpers.ts",
    "client/core-ts/test/views-rig.ts",
    "client/core-ts/package.json",
    "client/core-ts/pnpm-lock.yaml",
    "station/src/agents/runtime.ts",
    "station/src/read/runtime-view.ts",
    "station/test/fixtures/vault-vectors.json",
    "pion/station-host/host_sessions/src/runtime_compat.pion",
    "pion/station-host/host_sessions/src/plugins_door.pion",
    "pion/station-host/host_plugins/src/install.pion",
    "pion/station-host/host_plugins/src/asks.pion",
    "client/core-ts/src/titles.ts",
    "client/core-ts/src/util.ts",
    "client/core-ts/src/whitespace.ts",
    "client/core-ts/src/work.ts",
    # (the TypeScript core's plugin module request, pinned beside the Pion core's)
    "client/core-ts/src/views/plugin-module.ts",
})


# What a push to main also holds each group to: inputs its jobs read that a branch's plan leaves out (a branch's
# workflow paths do not trigger on all of them either; main's diff since its last run takes them in), each a prefix
# (ending "/") or a file. Found by test_ci_plan_pion_ui.py's reading of each job: the files it names, the actions it
# uses and the Pion packages it builds, with what they depend on.
MAIN_INPUTS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    # (what the app's UI links itself whatever the core: its words and their JSON, the shell its on-device
    # speech-to-text provider reaches the network by, and their workspaces' manifests)
    (("pion/client-core/packages/i18n/", "pion/client-core/packages/words/", "pion/base/packages/base_codec/",
      "pion/base/packages/shell/",
      "pion/client-core/pion.toml", "pion/client-core/pion.lock", "pion/base/pion.toml", "pion/base/pion.lock"),
     ("ui_smoke", "ui_suites")),
    # (the manifests of the plugins' workspaces, which their packages above take their dependencies from)
    (("pion/plugin_registry/pion.toml", "pion/plugin_registry/pion.lock", "pion/plugin_sdk/pion.toml",
      "pion/plugin_sdk/pion.lock"),
     ("ui_check", "ui_smoke", "ui_suites", "host", "host_win", "client_core_test", "client_core_contract", "fullstack")),
    # (the full-stack journeys: run by the sharded runner, over the UI's workspace)
    (("pion/app/scripts/ci_run_sharded_tests.py", "pion/ui/pion.toml", "pion/ui/pion.lock"), ("fullstack",)),
    (("pion/station/pion.toml", "pion/station/pion.lock"), ("client_core_test", "client_core_contract", "fullstack")),
    (("pion/station-main/pion.toml", "pion/station-main/pion.lock"), ("fullstack",)),
    # (the Node of every job that builds the app or runs the cores' node tests, and scripts/native.ts, which
    # link-stillfail.sh fetches libghostty-vt with and the web build ghostty-vt.wasm)
    # (neither Windows host job sets Node up: check-native-host.sh windows calls neither Node nor native.ts)
    ((".node-version", ".github/actions/node/", "scripts/native.ts"),
     ("ui_suites", "host", "client_core_test", "client_core_contract")),
    # (pion-ui-check's test of this planner reads native.ts's shell)
    (("scripts/native.ts",), ("ui_check",)),
    ((".github/ensure-win-unzip.sh",), ("host_win",)),
    ((".github/actions/ensure-sqlite-dev/",), ("fullstack",)),
    (("scripts/with-timeout.sh",), ("client_core_test",)),
    # The Windows host and client-core tests prune their Git caches before each save.
    (("pion/app/scripts/prune_pion_git_cache.py",), ("host_win", "client_core_test")),
    # (the contract's own action, what its pnpm-workspace.yaml links, and what the live contract reads beside the API)
    ((".github/actions/setup/", "client/core-ts/pnpm-workspace.yaml", "client/core-ts/no-cssom/",
      "client/core-ts/no-default-font/", "station/src/mesh/serve.ts",
      "pion/station-host/host_sessions/src/scheduling_door.pion"),
     ("client_core_contract",)),
    # (the native shell the live contract links, `scripts/native.ts`'s `shell` part, made of these: native.ts reads
    # them by git whatever the checkout holds)
    (("client/shell/", "libs/mesh-transport/", "client/Cargo.toml", "client/Cargo.lock", "vendor/"),
     ("client_core_contract",)),
)


def _is_win_specific(p: str) -> bool:
    if p in (".github/win-warm.py", ".github/ensure-win-unzip.sh"):
        return True
    if p.startswith(("pion/app/", "pion/ui/")) and "win" in p.lower():
        return True
    return False


def _is_ui_suites_pr_direct(p: str) -> bool:
    return (
        p in (
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/scripts/pages-motion-weights.json",
            "pion/app/scripts/replay-motion-weights.json",
        )
        or p.startswith("pion/app/e2e/")
        or p.startswith("pion/app/packages/sfpages/")
    )


def plan_paths(paths: list[str], force_all: bool = False, main: bool = False, event: str | None = None) -> dict[str, bool]:
    if force_all:
        return {k: True for k in ALL_KEYS}

    out = {k: False for k in ALL_KEYS}
    for p in paths:
        # (a name as git gives it, never stripped: a space or line break in it is part of another file's name)
        if not p:
            continue

        if main:
            for inputs, groups in MAIN_INPUTS:
                if any(p.startswith(i) if i.endswith("/") else p == i for i in inputs):
                    for k in groups:
                        out[k] = True
            if p.startswith("pion/app/packages/") and p.endswith(".pion"):
                # (the app's sources: `sfreplay-audit` counts the topics they subscribe to, coverage-ledger.mjs)
                out["client_core_contract"] = True

        if p in ALL_TRIGGER_EXACT:
            return {k: True for k in ALL_KEYS}

        if p.startswith("pion/ui/packages/sf_assets_data/"):
            out["ui_check"] = True
            out["ui_smoke"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            out["client_core_test"] = True
        elif p.startswith("pion/app/android/"):
            out["host"] = True
        elif p == "pion/app/scripts/check-android-java.py":
            out["ui_check"] = True
            out["host"] = True
        elif p == "pion/app/scripts/test_check_android_java.py":
            out["ui_check"] = True
        elif p in (
            "pion/app/scripts/prune_pion_git_cache.py",
            "pion/app/scripts/test_prune_pion_git_cache.py",
            # (pion-ui-check's shell syntax gate and its tests, and the upgrade preflight that gate holds to bash 3.2)
            "pion/app/scripts/check-shell-syntax.py",
            "pion/app/scripts/test_check_shell_syntax.py",
            "pion/app/scripts/ci-upgrade-preflight.sh",
        ):
            out["ui_check"] = True
        elif p in (
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/scripts/pages-motion-weights.json",
            "pion/app/scripts/replay-motion-weights.json",
        ):
            out["ui_check"] = True
            out["ui_suites"] = True
        elif p.startswith(("pion/ui/", "pion/app/")):
            # (the Wasm VM mini-programs run on is pion-packages' `wasm_vm`, pinned by pion/app's pion.toml and
            # pion.lock; pion/wasm_vm, its spec runner, benches and fixtures, is pion-wasm-vm.yml's alone)
            out["ui_check"] = True
            out["ui_smoke"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            if p.startswith(APP_RECORDINGS):
                # (the app's recordings, which `sfreplay-audit` replays through both cores in the contract job)
                out["client_core_contract"] = True
        elif p.startswith("pion/client-core/test/"):
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p == "pion/client-core/test/shell-contract-parity.test.mjs":
                out["ui_check"] = True
        elif p.startswith("pion/station/packages/sqlite_ffi/"):
            # (linked by parity_cli/sqlite_shell in client_core_test/client_core_contract and by pion/fullstack, not the app or hosts)
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CLIENT_CORE_PREFIXES):
            out["ui_check"] = True
            out["host"] = True
            out["host_win"] = True
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p.startswith(APP_PLUGIN_PREFIXES):
                out["ui_smoke"] = True
                out["ui_suites"] = True
        elif p.startswith(SCHED_INPUTS) or p == "pion/plugin_sdk/examples/sched_vn_affinity/manifest.json":
            # (the scheduler's own workspace, and what its sched_plugin links and loads beside pion/wasm_vm, above:
            # no UI, host or contract depends on them)
            out["client_core_test"] = True
        elif p == "bin/stillfail.ps1" or p == ".github/test_win_warm.py":
            out["ui_check"] = True
        elif p == ".github/win-warm.py":
            out["ui_check"] = True
            out["host_win"] = True
        elif p.startswith(".github/actions/apt/"):
            out["host"] = True
        elif p.startswith(".github/actions/node/"):
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith("client/shell/src/") or p == "client/core-ts/src/hosts/bridge.ts":
            # (the shell's ops and the TypeScript core's calls of them: pion-ui-check's three-way shell contract,
            # `pion/client-core/test/shell-contract-parity.test.mjs`, beside net_ops.pion's own core changes above)
            out["ui_check"] = True
            if p.startswith("client/core-ts/src/"):
                out["client_core_test"] = True
        elif p == "scripts/native.ts":
            out["client_core_contract"] = True
        elif p.startswith(("client/core-ts/src/", "client/i18n/", "shared/")) or p in CORE_SHARED:
            out["client_core_test"] = True

        if (
            p.startswith(("pion/ui/packages/", "pion/app/packages/"))
            or p in ("pion/app/pion.toml", "pion/app/pion.lock")
            or (p.startswith(CLIENT_CORE_PREFIXES) and not p.startswith("pion/client-core/test/"))
            or p.startswith(FULLSTACK_PREFIXES)
        ):
            out["fullstack"] = True

        if p == ".node-version":
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CONTRACT_PREFIXES) or p in CONTRACT_EXACT or p in CORE_SHARED:
            out["client_core_contract"] = True

    if event == "pull_request":
        if out["host_win"] and not any(_is_win_specific(p) for p in paths if p):
            out["host_win"] = False
        if out["ui_suites"] and not any(_is_ui_suites_pr_direct(p) for p in paths if p):
            out["ui_suites"] = False

    return out


# --- A push to main ---------------------------------------------------------------------------------------------------

WORKFLOW = ".github/workflows/pion-ui.yml"
# (runs looked through for the last that was given its jobs: one a newer push cancelled while it waited never was)
MAIN_RUNS_LOOKED_AT = 5
MAIN_DEADLINE_S = 45.0

PLAN_STEP = "Plan pion-ui jobs from branch diff against origin/main"
REALSIZE_UI_STEPS = (
    "Run sfapp_realsize layout & budget gates (1/1)",
    "Run graduated sfapp_realsize motion judge gates (60/120fps)",
)
REALSIZE_FULLSTACK_STEPS = (
    "Run ./.github/actions/ensure-sqlite-dev",
    "Run sffullstack (the whole stack's journeys)",
)

# Each group: the job runs GitHub names (each matrix entry its own) that must all have passed for a run to show it
# passed, each with the steps of it the group alone gates (pion-app-realsize runs for two groups, each its own
# steps). Held to pion-ui.yml's `if:`s, matrices and steps by test_ci_plan_pion_ui.py.
GROUP_RUNS: dict[str, dict[str, tuple[str, ...]]] = {
    "ui_check": {"pion-ui-check": ()},
    "ui_smoke": {"pion-app-sfapp-smoke": ()},
    "ui_suites": {
        "pion-app-sfpages": (),
        "pion-app-web-build": (),
        "pion-app-pages-test": (),
        "pion-app-ui-motion (1/3)": (),
        "pion-app-ui-motion (2/3)": (),
        "pion-app-ui-motion (3/3)": (),
        "pion-app-pages-motion": (),
        "pion-app-replay-motion": (),
        "pion-app-realsize": REALSIZE_UI_STEPS,
        "pion-app-replay-flows": (),
    },
    "host": {"pion-app-host-build": ()},
    "host_win": {"pion-app-host-windows": (), "pion-app-host-windows-arm64": ()},
    "client_core_test": {"pion-client-core-test": ()},
    "client_core_contract": {"pion-client-core-contract": ()},
    "fullstack": {"pion-app-realsize": REALSIZE_FULLSTACK_STEPS},
}


def job_of(run_name: str) -> str:
    """The workflow's job id of a run GitHub names (`pion-app-ui-motion (2/3)`: `pion-app-ui-motion`)."""
    return run_name.split(" (", 1)[0]


def checkouts(text: str) -> dict[str, list[str]]:
    """Each job's sparse-checkout entries: the `sparse-checkout: |` block of its checkout step, as written (held to
    PyYAML's reading of pion-ui.yml by test_ci_plan_pion_ui.py)."""
    out: dict[str, list[str]] = {}
    job = None
    block = None
    for line in text.split("\n"):
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            job, block = m.group(1), None
            continue
        if block is not None:
            if line.startswith("            ") or not line.strip():
                e = line.strip()
                if e and not e.startswith("#"):
                    block.append(e.rstrip("/"))
                continue
            block = None
        if job and re.match(r"^          sparse-checkout:\s*\|\s*$", line):
            if job in out:
                raise ValueError(f"{job}: two sparse checkouts")
            block = out[job] = []
    return out


def visible(path: str, sparse: list[str] | None) -> bool:
    """Whether a cone-mode sparse checkout of these entries (actions/checkout's) holds the path: what is under an
    entry, and the files beside each directory on the way to one (the root's too). None: a whole checkout."""
    if sparse is None:
        return True
    d = path.rsplit("/", 1)[0] if "/" in path else ""
    for e in sparse:
        if path == e or path.startswith(e + "/"):
            return True
        parts = e.split("/")
        if d in ("/".join(parts[:i]) for i in range(len(parts))):
            return True
    return False


def _job_problem(found: list[dict], run: str, gated: tuple[str, ...], skipped: tuple[str, ...] = ()) -> str | None:
    if len(found) != 1:
        return f"{run}: {len(found)} jobs of that name"
    a = found[0]
    steps = a.get("steps")
    if a.get("status") != "completed" or a.get("conclusion") != "success":
        return f"{run}: {a.get('conclusion') or a.get('status')}"
    if not isinstance(steps, list) or not steps:
        return f"{run}: no steps listed"
    if any(not isinstance(st, dict) or st.get("conclusion") not in ("success", "skipped") for st in steps):
        return f"{run}: a step did not pass"
    for name in gated + skipped:
        hits = [st for st in steps if st.get("name") == name]
        if len(hits) != 1:
            return f"{run}: step {name!r} not found once"
        if hits[0]["conclusion"] != ("skipped" if name in skipped else "success"):
            return f"{run}: step {name!r} {hits[0]['conclusion']}"
    return None


def group_evidence(api_jobs: list[dict]) -> dict[str, str | None]:
    """For each group: None where the run's every job of it (each matrix entry, each step of it the group gates)
    shows it passed, else why not. Anything missing is not a pass."""
    by_name: dict[str, list[dict]] = {}
    for a in api_jobs:
        by_name.setdefault(str(a.get("name")), []).append(a)
    out: dict[str, str | None] = {}
    for g in ALL_KEYS:
        for run, gated in GROUP_RUNS[g].items():
            out[g] = _job_problem(by_name.get(run, []), run, gated)
            if out[g]:
                break
    return out


def _planned_skip(group: str, jobs: list[dict]) -> bool:
    # GitHub skips a matrix before expansion. Require one empty job and no individual entries.
    for name, gated in {job_of(r): steps for r, steps in GROUP_RUNS[group].items()}.items():
        found = [j for j in jobs if job_of(j["name"]) == name]
        if len(found) != 1 or found[0]["name"] != name or found[0].get("status") != "completed":
            return False
        if found[0].get("conclusion") == "skipped" and found[0].get("steps") == []:
            continue
        # Another group can run a shared job (pion-app-realsize): its steps passed and this group's were skipped.
        other = tuple(st for g, runs in GROUP_RUNS.items() if g != group
                      for r, steps in runs.items() if job_of(r) == name for st in steps)
        if not gated or not other or _job_problem(found, name, other, gated):
            return False
    return True


def _input_changes(paths: list[str], sparse: dict[str, list[str] | None]) -> dict[str, str]:
    """The first changed input for each affected group."""
    for p in paths:
        if p in ALL_TRIGGER_EXACT:
            return {k: f"changed {ascii(p)}" for k in ALL_KEYS}
    groups_of: dict[str, set[str]] = {}
    for g, runs in GROUP_RUNS.items():
        for run in runs:
            groups_of.setdefault(job_of(run), set()).add(g)
    why: dict[str, str] = {}
    for p in paths:
        if not p:
            continue
        mapped = plan_paths([p], main=True)
        for k, v in mapped.items():
            if v and k not in why:
                why[k] = f"changed {ascii(p)}"
        if not any(mapped.values()):
            for job, groups in groups_of.items():
                if visible(p, sparse.get(job)):
                    for k in sorted(groups):
                        if k not in why:
                            why[k] = f"{job}'s checkout holds {ascii(p)}, which no rule maps"
    return why


def plan_main(paths: list[str], sparse: dict[str, list[str] | None],
              evidence: dict[str, str | None]) -> tuple[dict[str, bool], dict[str, str]]:
    """A push to main: what changed since the baseline run, what that run showed passing, and what no rule maps but a
    job's checkout holds (that job's groups run)."""
    return _apply_evidence(_input_changes(paths, sparse), evidence)


def _apply_evidence(changed: dict[str, str], evidence: dict[str, str | None]) -> tuple[dict[str, bool], dict[str, str]]:
    why = changed.copy()
    out = {k: k in why for k in ALL_KEYS}
    for k in ALL_KEYS:
        if not out[k]:
            if evidence.get(k, "no evidence"):
                out[k], why[k] = True, f"not shown passing in the baseline: {evidence.get(k, 'no evidence')}"
            else:
                why[k] = "passed in the baseline, nothing it reads changed"
    return out, why


def _gh(api: str, path: str, token: str, deadline: float) -> dict:
    left = deadline - time.monotonic()
    if left <= 1:
        raise TimeoutError("planning deadline")
    req = urllib.request.Request(api + path, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(req, timeout=min(15.0, left)) as r:
        return json.load(r)


def _git(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True, timeout=30).stdout


MAX_SKIP_REUSE_DEPTH = 5
MG_RUNS_LOOKED_AT = 5
SCHEDULE_CACHE_MAX_AGE_S = 5 * 86400

SCHEDULE_WARM_GROUPS = (
    "ui_check",
    "ui_smoke",
    "ui_suites",
    "host",
    "host_win",
    "client_core_test",
    "fullstack",
)

# Cache-writing jobs per group for `schedule` freshness checks (excludes the 3 non-caching motion jobs
# in ui_suites and non-caching client_core_contract).
SCHEDULE_CACHE_RUNS: dict[str, dict[str, tuple[str, ...]]] = {
    "ui_check": GROUP_RUNS["ui_check"],
    "ui_smoke": GROUP_RUNS["ui_smoke"],
    "ui_suites": {
        "pion-app-sfpages": (),
        "pion-app-web-build": (),
        "pion-app-pages-test": (),
        "pion-app-realsize": REALSIZE_UI_STEPS,
        "pion-app-replay-flows": (),
    },
    "host": GROUP_RUNS["host"],
    "host_win": GROUP_RUNS["host_win"],
    "client_core_test": GROUP_RUNS["client_core_test"],
    "fullstack": GROUP_RUNS["fullstack"],
}


def _filter_main_push_runs(runs: list[dict], repo: str, run_id: int, run_number: int) -> list[dict]:
    cands = []
    for r in runs:
        if not isinstance(r.get("run_number"), int) or not isinstance(r.get("id"), int):
            raise ValueError(f"a run of no number or id: {r.get('id')!r}")
        if r["id"] == run_id or r["run_number"] >= run_number:
            continue
        missing = [k for k in ("event", "head_branch", "path", "status", "conclusion", "head_sha") if not r.get(k)]
        if not (r.get("head_repository") or {}).get("full_name"):
            missing.append("head_repository")
        if missing:
            raise ValueError(f"run {r['id']} says no {', '.join(missing)}")
        if (r["event"] != "push" or r["head_branch"] != "main" or r["path"].split("@")[0] != WORKFLOW
                or r["head_repository"]["full_name"] != repo):
            continue
        if r["status"] != "completed":
            raise ValueError(f"run {r['id']} is {r['status']!r}")
        cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    return cands


def choose_baseline(runs: list[dict], jobs_of, repo: str, run_id: int,
                    run_number: int) -> tuple[dict | None, list[dict], list[str], dict | None]:
    """Return the baseline, its jobs, cancellations passed over and the preceding push if the pair is unambiguous.
    Only a run cancelled with no job begun (one a newer push replaced while it waited) is passed over: any other
    run is the baseline, whatever it shows (a run that failed as it started shows nothing passed, so all run). A run
    the listing says too little of to tell whether it is one raises (all run), never lets an older one stand."""
    passed: list[str] = []
    cands = _filter_main_push_runs(runs, repo, run_id, run_number)
    for r in cands[:MAIN_RUNS_LOOKED_AT]:
        api_jobs = jobs_of(r["id"])
        if r["conclusion"] == "cancelled" and not any(a.get("steps") or a.get("started_at") for a in api_jobs):
            passed.append(f"run {r['id']}: cancelled before any job began")
            continue
        # Only a clean head without preceding cancellations or run_number ties can reuse earlier passes.
        prior = None
        if (not passed and len(cands) >= 2 and cands[0]["run_number"] > cands[1]["run_number"]
                and (len(cands) == 2 or cands[1]["run_number"] > cands[2]["run_number"])):
            prior = cands[1]
        return r, api_jobs, passed, prior
    return None, [], passed, None


def _prior_push_chain(runs: list[dict], repo: str, run_id: int, run_number: int,
                      base: dict, passed: list[str], limit: int = MAX_SKIP_REUSE_DEPTH) -> list[dict]:
    """Return up to `limit` strictly-ordered preceding main push runs after `base` (empty if any cancellation
    preceded `base` or if `run_number` ties exist)."""
    if passed:
        return []
    cands = _filter_main_push_runs(runs, repo, run_id, run_number)
    if not cands or cands[0]["id"] != base["id"]:
        return []
    chain: list[dict] = []
    prev_num = base["run_number"]
    for idx in range(1, min(len(cands), 1 + limit)):
        cand = cands[idx]
        if cand["run_number"] >= prev_num:
            break
        if idx + 1 < len(cands) and cand["run_number"] == cands[idx + 1]["run_number"]:
            break
        chain.append(cand)
        prev_num = cand["run_number"]
    return chain


def _changes(start: str, end: str) -> list[str]:
    raw = _git("diff", "--no-renames", "--name-only", "-z", start, end)
    return [x.decode("utf-8", errors="surrogateescape") for x in raw.split(b"\0") if x]


def _plan_passed(jobs: list[dict]) -> bool:
    return (_job_problem([j for j in jobs if j["name"] == "plan"], "plan", (PLAN_STEP,)) is None
            and all(j.get("run_attempt") == 1 and j.get("status") == "completed"
                    and j.get("conclusion") in ("success", "skipped") for j in jobs))


def _reuse_skips(prior_chain: list[dict], base: dict, jobs: list[dict], jobs_of, head: str,
                 changed: dict[str, str], sparse: dict[str, list[str] | None], deadline: float,
                 mg_passed_for_tree=None) -> dict[str, int]:
    """Walk up to `len(prior_chain)` consecutive clean main pushes behind `base`, checking each segment diff
    independently, and return `{group: passed_run_id}` for groups skipped as planned in `base` (and any intermediate
    clean pushes) that passed in an earlier clean push (or a matching-tree `merge_group` run) with no input changed
    along any segment."""
    if base["conclusion"] != "success" or base.get("run_attempt") != 1:
        return {}
    if not _plan_passed(jobs):
        return {}
    pending = {k for k in ALL_KEYS if k not in changed and _planned_skip(k, jobs)}
    if not pending or time.monotonic() >= deadline:
        return {}
    reused: dict[str, int] = {}
    if mg_passed_for_tree is not None:
        base_tree = _git("rev-parse", f"{base['head_sha']}^{{tree}}").decode().strip()
        for k, mg_rid in mg_passed_for_tree(base_tree, pending).items():
            reused[k] = mg_rid
        pending -= set(reused)
    cur = base
    for prev in prior_chain:
        if not pending or time.monotonic() >= deadline:
            break
        if prev["conclusion"] != "success" or prev.get("run_attempt") != 1:
            break
        start, end = str(prev.get("head_sha") or ""), str(cur.get("head_sha") or "")
        if prev["id"] == cur["id"] or not re.fullmatch(r"[0-9a-f]{40}", start) or start in (end, head):
            break
        _git("merge-base", "--is-ancestor", start, end)
        # Replay each segment diff separately. HEAD may have restored an input to its original value.
        seg_changed = _input_changes(_changes(start, end), sparse)
        pending -= set(seg_changed)
        if not pending or time.monotonic() >= deadline:
            break
        earlier = jobs_of(prev["id"])
        if time.monotonic() >= deadline or not _plan_passed(earlier):
            break
        ev = group_evidence(earlier)
        still_pending: set[str] = set()
        for k in pending:
            if ev.get(k) is None and _exact_runs(k, earlier):
                reused[k] = prev["id"]
            elif _planned_skip(k, earlier):
                still_pending.add(k)
        if still_pending and mg_passed_for_tree is not None and time.monotonic() < deadline:
            prev_tree = _git("rev-parse", f"{start}^{{tree}}").decode().strip()
            for k, mg_rid in mg_passed_for_tree(prev_tree, still_pending).items():
                reused[k] = mg_rid
            still_pending -= set(reused)
        pending = still_pending
        cur = prev
    return reused


def _exact_runs(group: str, jobs: list[dict]) -> bool:
    # group_evidence checks every expected entry. Reject extra entries or a stray matrix placeholder too.
    runs = GROUP_RUNS[group]
    names = {job_of(run) for run in runs}
    return all(j["name"] in runs for j in jobs if job_of(j["name"]) in names)


def _list_merge_group_runs(api: str, repo: str, token: str, deadline: float, log) -> list[dict]:
    try:
        listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?event=merge_group"
                      f"&status=completed&per_page=10", token, deadline)
    except Exception as e:
        log(f"merge_group lookup skipped ({type(e).__name__}: {e})")
        return []
    cands = []
    for r in listing.get("workflow_runs") or []:
        if (r.get("event") == "merge_group" and r.get("status") == "completed"
                and r.get("run_attempt") == 1
                and str(r.get("path") or "").split("@")[0] == WORKFLOW
                and (r.get("head_repository") or {}).get("full_name") == repo
                and re.fullmatch(r"[0-9a-f]{40}", str(r.get("head_sha") or ""))
                and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int)):
            cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    return cands[:MG_RUNS_LOOKED_AT]


def _make_mg_matcher(api: str, repo: str, token: str, mg_cands: list[dict], jobs_of, deadline: float, log):
    tree_cache: dict[str, str | None] = {}
    jobs_cache: dict[int, tuple[list[dict], dict[str, str | None]] | None] = {}

    def find_for_tree(target_tree: str) -> tuple[dict | None, list[dict], dict[str, str | None]]:
        for r in mg_cands:
            if time.monotonic() >= deadline:
                break
            mg_sha = r["head_sha"]
            if mg_sha not in tree_cache:
                try:
                    commit_obj = _gh(api, f"/repos/{repo}/git/commits/{mg_sha}", token, deadline)
                    tree_cache[mg_sha] = (commit_obj.get("tree") or {}).get("sha")
                except Exception as e:
                    log(f"merge_group commit {mg_sha[:12]} lookup skipped ({type(e).__name__}: {e})")
                    tree_cache[mg_sha] = None
            if tree_cache[mg_sha] != target_tree:
                continue
            rid = r["id"]
            if rid not in jobs_cache:
                try:
                    mg_jobs = jobs_of(rid)
                    jobs_cache[rid] = (mg_jobs, group_evidence(mg_jobs))
                except Exception as e:
                    log(f"merge_group run {rid} jobs lookup skipped ({type(e).__name__}: {e})")
                    jobs_cache[rid] = None
            cached = jobs_cache[rid]
            if cached is not None:
                return r, cached[0], cached[1]
        return None, [], {}

    def passed_for_tree(target_tree: str, groups: set[str]) -> dict[str, int]:
        mg_run, mg_jobs, mg_ev = find_for_tree(target_tree)
        if mg_run is None:
            return {}
        return {g: mg_run["id"] for g in groups if mg_ev.get(g) is None and _exact_runs(g, mg_jobs)}

    return find_for_tree, passed_for_tree


def main_push(workflow_path: str, log) -> dict[str, bool]:
    """Plans this push to main (the environment GitHub gives a job, git at HEAD with main's history), else all."""
    deadline = time.monotonic() + MAIN_DEADLINE_S
    env = os.environ
    all_true = {k: True for k in ALL_KEYS}
    if env.get("GITHUB_RUN_ATTEMPT") != "1":
        log(f"attempt {env.get('GITHUB_RUN_ATTEMPT')!r} of this run: all")
        return all_true
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: all")
        return all_true
    head_tree = _git("rev-parse", "HEAD^{tree}").decode().strip()
    with open(workflow_path, encoding="utf-8") as f:
        sparse: dict[str, list[str] | None] = dict(checkouts(f.read()))
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id, run_number = int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_NUMBER"])

    def jobs_of(rid: int) -> list[dict]:
        got = _gh(api, f"/repos/{repo}/actions/runs/{rid}/jobs?filter=latest&per_page=100", token, deadline)
        jobs = got.get("jobs")
        if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
            raise ValueError(f"run {rid}: its jobs are not listed whole")
        return jobs

    mg_cands = _list_merge_group_runs(api, repo, token, deadline, log)
    find_mg_for_tree, mg_passed_for_tree = _make_mg_matcher(api, repo, token, mg_cands, jobs_of, deadline, log)
    mg_run, mg_jobs, mg_ev = find_mg_for_tree(head_tree)
    mg_passed: set[str] = set()
    if mg_run is not None:
        log(f"merge_group tree match: run {mg_run['id']} (#{mg_run['run_number']}) at tree {head_tree[:12]}")
        mg_passed = {g for g in ALL_KEYS if mg_ev.get(g) is None and _exact_runs(g, mg_jobs)}
        if mg_passed == set(ALL_KEYS):
            for k in ALL_KEYS:
                log(f"{k}: skip (passed in merge_group run {mg_run['id']} at same tree {head_tree[:12]})")
            return {k: False for k in ALL_KEYS}

    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?branch=main&event=push"
                  f"&exclude_pull_requests=true&per_page=20", token, deadline)
    raw_runs = listing.get("workflow_runs") or []
    base, api_jobs, passed, _prior = choose_baseline(raw_runs, jobs_of, repo, run_id, run_number)
    for x in passed:
        log(f"passed over {x}")

    out: dict[str, bool] = {k: True for k in ALL_KEYS}
    why: dict[str, str] = {k: "no earlier run of main given its jobs" for k in ALL_KEYS}
    if base is not None:
        sha = str(base.get("head_sha") or "")
        log(f"baseline: run {base['id']} (#{base['run_number']}, attempt {base.get('run_attempt')!r}, "
            f"{base.get('conclusion')!r}) at {sha!r}")
        valid_base = True
        if not re.fullmatch(r"[0-9a-f]{40}", sha) or sha == head:
            log("baseline's commit is not an earlier one: all")
            valid_base = False
        else:
            try:
                _git("merge-base", "--is-ancestor", sha, "HEAD")
            except subprocess.CalledProcessError:
                log("baseline's commit is not an ancestor of this one: all")
                valid_base = False
        if valid_base:
            paths = _changes(sha, "HEAD")
            log(f"{len(paths)} files changed since the baseline")
            if base.get("run_attempt") != 1:
                evidence = {k: f"baseline run attempt {base.get('run_attempt')!r}" for k in ALL_KEYS}
            else:
                evidence = group_evidence(api_jobs)
            prior_chain = _prior_push_chain(raw_runs, repo, run_id, run_number, base, passed)
            changed = _input_changes(paths, sparse)
            out, why = _apply_evidence(changed, evidence)
            if prior_chain or (mg_cands and not passed):
                try:
                    reused = _reuse_skips(
                        prior_chain, base, api_jobs, jobs_of, head, changed, sparse, deadline,
                        mg_passed_for_tree=mg_passed_for_tree if mg_cands else None,
                    )
                    for k, passed_rid in reused.items():
                        out[k] = False
                        why[k] = f"passed in run {passed_rid}, skipped as planned in run {base['id']}, no input changed"
                except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as e:
                    log(f"cannot verify earlier runs ({e}), using the baseline alone")
    else:
        log("no earlier run of main given its jobs: fallback to all for groups without merge_group evidence")

    if mg_run is not None:
        for k in ALL_KEYS:
            if k in mg_passed:
                out[k] = False
                why[k] = f"passed in merge_group run {mg_run['id']} at same tree {head_tree[:12]}"
            elif not _planned_skip(k, mg_jobs):
                out[k] = True
                why[k] = f"merge_group run {mg_run['id']} at same tree did not pass or cleanly skip: {mg_ev.get(k)}"

    for k in ALL_KEYS:
        log(f"{k}: {'run' if out[k] else 'skip'} ({why[k]})")
    return out


def _schedule_group_warmed(group: str, api_jobs: list[dict]) -> bool:
    """True iff every cache-writing job (and gated step) for `group` actually executed and passed (never skipped)."""
    by_name: dict[str, list[dict]] = {}
    for a in api_jobs:
        by_name.setdefault(str(a.get("name")), []).append(a)
    for run, gated in SCHEDULE_CACHE_RUNS[group].items():
        if _job_problem(by_name.get(run, []), run, gated) is not None:
            return False
    return True


def _run_age_seconds(run: dict, now_epoch: float) -> float | None:
    ts = run.get("updated_at") or run.get("created_at")
    if not isinstance(ts, str) or not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, now_epoch - dt.timestamp())
    except ValueError:
        return None


def schedule_plan(workflow_path: str, log, now_epoch: float | None = None) -> dict[str, bool]:
    """Per-group cache freshness check on `schedule`:
    - `client_core_contract` never writes caches and is always `False` on `schedule`.
    - For each cache-writing group `g`, find the newest completed attempt-1 `push`/`schedule` run on `main`
      within 5 days that actually executed and passed `g`'s cache-writing jobs (never counting `skipped`).
      If found and `g` has no changed inputs between that run's `head_sha` and `HEAD`, skip `g`; else warm `g`."""
    deadline = time.monotonic() + MAIN_DEADLINE_S
    now = time.time() if now_epoch is None else now_epoch
    env = os.environ
    warm_all = {k: (k in SCHEDULE_WARM_GROUPS) for k in ALL_KEYS}
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"schedule: HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: warm all")
        return warm_all
    with open(workflow_path, encoding="utf-8") as f:
        sparse: dict[str, list[str] | None] = dict(checkouts(f.read()))
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id = int(env["GITHUB_RUN_ID"])
    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?branch=main&per_page=100", token, deadline)
    cands = []
    for r in listing.get("workflow_runs") or []:
        if (r.get("id") != run_id
                and r.get("event") in ("push", "schedule")
                and r.get("head_branch") == "main"
                and r.get("status") == "completed"
                and r.get("run_attempt") == 1
                and str(r.get("path") or "").split("@")[0] == WORKFLOW
                and (r.get("head_repository") or {}).get("full_name") == repo
                and re.fullmatch(r"[0-9a-f]{40}", str(r.get("head_sha") or ""))
                and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int)):
            cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)

    jobs_cache: dict[int, list[dict]] = {}
    diff_cache: dict[str, dict[str, str]] = {}

    def get_jobs(rid: int) -> list[dict]:
        if rid not in jobs_cache:
            got = _gh(api, f"/repos/{repo}/actions/runs/{rid}/jobs?filter=latest&per_page=100", token, deadline)
            jobs = got.get("jobs")
            if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
                raise ValueError(f"run {rid}: its jobs are not listed whole")
            jobs_cache[rid] = jobs
        return jobs_cache[rid]

    def get_changed(r_sha: str) -> dict[str, str] | None:
        if r_sha == head:
            return {}
        if r_sha not in diff_cache:
            try:
                _git("merge-base", "--is-ancestor", r_sha, "HEAD")
                diff_cache[r_sha] = _input_changes(_changes(r_sha, "HEAD"), sparse)
            except subprocess.CalledProcessError:
                return None
        return diff_cache[r_sha]

    out = {k: False for k in ALL_KEYS}
    for g in SCHEDULE_WARM_GROUPS:
        warm_needed = True
        reason = "no fresh passing cache-writing run within 5 days"
        for r in cands:
            if time.monotonic() >= deadline:
                reason = "planning deadline reached"
                break
            age = _run_age_seconds(r, now)
            if age is None or age > SCHEDULE_CACHE_MAX_AGE_S:
                break
            try:
                r_jobs = get_jobs(r["id"])
            except Exception as e:
                reason = f"run {r['id']} jobs unavailable ({e})"
                break
            if not _schedule_group_warmed(g, r_jobs):
                continue
            changed = get_changed(r["head_sha"])
            if changed is None:
                reason = f"warmed in run {r['id']} at non-ancestor {r['head_sha'][:12]}"
                break
            if g in changed:
                reason = f"warmed in run {r['id']} ({r['head_sha'][:12]}), but {changed[g]}"
                break
            warm_needed = False
            reason = f"fresh cache from {r['event']} run {r['id']} ({int(age // 3600)}h ago), no input changed"
            break
        out[g] = warm_needed
        log(f"schedule {g}: {'warm' if warm_needed else 'skip'} ({reason})")
    log("schedule client_core_contract: skip (non-caching verification job)")
    return out


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="Enable all jobs (fail-open / main / dispatch / call)")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin (git diff --no-renames --name-only -z)")
    ap.add_argument("--main", action="store_true", help="Plan a push to main against merge_group tree evidence and main baseline")
    ap.add_argument("--schedule", action="store_true", help="Per-group 5-day cache freshness check (excludes non-caching motion/contract jobs)")
    ap.add_argument("--shadow", action="store_true", help="With --main: log the plan, run everything")
    ap.add_argument("--event", choices=("pull_request", "merge_group", "push"), default=None,
                    help="GitHub event for tiering (pull_request defers heavy host_win/ui_suites unless directly touched)")
    ap.add_argument("--workflow", default=WORKFLOW)
    args = ap.parse_args(argv)

    if args.schedule:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = schedule_plan(args.workflow, log)
        except Exception as e:
            log(f"schedule plan failed ({type(e).__name__}: {e}): warm all")
            res = {k: (k in SCHEDULE_WARM_GROUPS) for k in ALL_KEYS}
        for k in ALL_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        return 0

    if args.main:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = main_push(args.workflow, log)
        except Exception as e:  # (nothing it could not read may skip a check: everything runs)
            log(f"main plan failed ({type(e).__name__}: {e}): all")
            res = {k: True for k in ALL_KEYS}
        if args.shadow:
            log("shadow: " + " ".join(f"{k}={'true' if res[k] else 'false'}" for k in ALL_KEYS) + "; running all")
            res = {k: True for k in ALL_KEYS}
        for k in ALL_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        return 0

    paths = [] if args.all else read_paths_from_stream(args.nul)
    res = plan_paths(paths, force_all=args.all, event=args.event)
    for k in ALL_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
