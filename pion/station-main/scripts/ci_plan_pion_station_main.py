#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-station-main.yml`.

Given newline-separated (or `--nul`) changed repo-relative paths on stdin, emits
`key=true|false` lines (plus `portable_targets=<json>`) for `GITHUB_OUTPUT`:

  c_shims             Linux C11 tests (in pion-main-unit) + c-sys-shims-{macos,windows} (also diff-scoped on `main`)
  main_unit           gen-i18n, codecgen, pion/station-main fmt/check/test
  test_harness        pion/station-test-harness --all (linux-x64)
  host_unit           station-host (codecgen check, pion/station-host fmt + non-sessions/upkeep unit tests, slab RSS, CLI/lifecycle, live-peers)
  host_upkeep         station-host-upkeep (host_mesh/host_upkeep/host_connects unit tests + host_upkeep/connects/devices/mesh/vault/plugins/runtime/streams/hub_rig contracts)
  host_portable_x64   station-host-portable (linux-x64, incl. real-binary E2E gate)
  host_portable_arm64 station-host-portable (linux-arm64)
  host_e2e            station-host-e2e shards (faults-0, faults-1, moves-0, moves-1, blackbox-0, blackbox-1, blackbox-2)
  host_token          station-host-token (claude-token-e2e + 12 workspace member suites + rows_parity's comparer + the
                      real client core against the host, tests/e2e/core-station.test.ts)
  host_engines        station-host-engines (cross-engine handover/move/stall suites) + station-host-rows-parity (rows_parity)
  portable_targets    JSON array of targets for station-host-portable matrix

Modes:
  --all       Enable every key (workflow_dispatch or git diff fallback).
  --schedule  Daily idle skip: skip if a full-pass main push/schedule succeeded at HEAD within 5 days.
  --main      Plan a push to main using same-repo PR tree_id evidence + main baseline diff (up to 5 skips).
  (default)   Scope all keys to the diff.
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

ALL_BOOL_KEYS = (
    "c_shims",
    "main_unit",
    "test_harness",
    "host_unit",
    "host_upkeep",
    "host_portable_x64",
    "host_portable_arm64",
    "host_e2e",
    "host_token",
    "host_engines",
)

ALL_WORK_KEYS = (
    "main_unit",
    "test_harness",
    "host_unit",
    "host_upkeep",
    "host_portable_x64",
    "host_portable_arm64",
    "host_e2e",
    "host_token",
    "host_engines",
)

HOST_RUNTIME_KEYS = (
    "host_unit",
    "host_upkeep",
    "host_portable_x64",
    "host_portable_arm64",
    "host_e2e",
    "host_token",
    "host_engines",
)

C_SHIM_PREFIXES = (
    "pion/station/packages/host_shim/native/",
    "pion/station-main/packages/station_sys/native/",
)

C_SHIM_EXACT = frozenset({
    ".github/workflows/pion-station-main.yml",
    "pion/station-main/scripts/ci_plan_pion_station_main.py",
})

WORKFLOW_WIDE_EXACT = frozenset({
    ".github/workflows/pion-station-main.yml",
    "pion/station-main/scripts/ci_plan_pion_station_main.py",
    "pion/station/TOOLCHAIN",
    "pion/station/scripts/ensure-pionc.sh",
})

SHARED_STATION_PREFIXES = (
    "pion/station/packages/",
    "pion/rules/packages/",
    "pion/sched/packages/sched_core/",
    "pion/base/packages/base_codec/",
)
# The manifests of the workspaces those packages sit in: pionc resolves their `workspace = true` entries through them.
SHARED_STATION_MANIFESTS = frozenset({
    "pion/station/pion.toml",
    "pion/base/pion.toml",
})

# Packages only the station host links (host_plugins, the example its tests run, host_sessions' scheduler): a change
# runs the host's jobs, as its own source does; their tests run in their own workspace's workflow.
HOST_ONLY_SHARED_PREFIXES = (
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
    "pion/plugin_sdk/examples/tool_linear_demo/manifest.json",
    "pion/sched/packages/sched_core/",
    "pion/sched/packages/sched_plugin/",
    "pion/sched/pion.toml",
    "pion/plugin_registry/pion.toml",
    # (pion/base's line framing, which host_connects links; under CORE_E2E_PREFIXES too, for the client core)
    "pion/base/packages/wire/",
)

CODECGEN_RT_PREFIX = "pion/tools/codecgen/packages/codecgen_rt/"
# (pionc reads it as it resolves the host's path dependency on codecgen_rt)
CODECGEN_WORKSPACE_MANIFEST = "pion/tools/codecgen/pion.toml"

SHELL_NATIVE_PREFIXES = (
    "client/shell/",
    "libs/mesh-transport/",
    "vendor/",
)

SHELL_NATIVE_EXACT = frozenset({
    "client/Cargo.toml",
    "client/Cargo.lock",
    "scripts/native.ts",
    "scripts/acquire-shell-station.sh",
    "scripts/wait-shell.sh",
})

STATION_I18N_EXACT = frozenset({
    "client/i18n/catalog/zh/station.json",
    "client/i18n/catalog/zh-TW/station.json",
    "client/i18n/catalog/en/station.json",
    "client/i18n/catalog/ja/station.json",
    "client/i18n/catalog/ko/station.json",
    "client/i18n/catalog/zh/station.refused.json",
    "client/i18n/catalog/zh-TW/station.refused.json",
    "client/i18n/catalog/en/station.refused.json",
    "client/i18n/catalog/ja/station.refused.json",
    "client/i18n/catalog/ko/station.refused.json",
    "client/i18n/brand.ts",
})

HOST_UNIT_TESTS_EXACT = frozenset({
    "pion/station-host/tests/events.mjs",
    "pion/station-host/tests/cards.mjs",
    "pion/station-host/tests/uploads.mjs",
    "pion/station-host/tests/lifecycle.mjs",
    "pion/station-host/tests/slack_cards.mjs",
    "pion/station-host/tests/peers.mjs",
    "pion/station-host/tests/rig_tunnel.mjs",
    "pion/station-host/tests/r2-regressions.test.ts",
    "pion/station-host/tests/e2e/live-hooks-parity.test.ts",
    "pion/station-host/tests/e2e/builders-carry-permit-parity.test.ts",
    "pion/station-host/tests/e2e/launcher-install-guards-parity.test.ts",
    "pion/station-host/tests/e2e/live-accounts-handover.test.ts",
    "pion/station-host/tests/e2e/live-p5-3.test.ts",
    "station/test/mb-admin-cli.test.ts",
    "station/test/mb-station-e2e.test.ts",
    "station/test/sessions-host-ops.json",
})

HOST_ENGINES_TESTS_EXACT = frozenset({
    "pion/station-host/tests/e2e/cross-engine-handover.test.ts",
    "pion/station-host/tests/e2e/cross-engine-move.test.ts",
    "pion/station-host/tests/e2e/cross-engine-move-items.test.ts",
    "pion/station-host/tests/e2e/cross-engine-front.test.ts",
    "pion/station-host/tests/e2e/cross-engine-front-stall.test.ts",
    "pion/station-host/tests/e2e/whole-move-workspaces.test.ts",
    "pion/station-host/tests/e2e/waiting-timers-handover.test.ts",
    "pion/station-host/tests/e2e/warm-runners-handover.test.ts",
    "pion/station-host/tests/e2e/rows-parity.test.ts",
    "pion/station-host/tests/e2e/rows-parity-handover.test.ts",
})

HOST_TOKEN_TESTS_EXACT = frozenset({
    "station/side/claude-token-e2e.ts",
    "pion/station-host/tests/e2e/overview-workspaces.test.ts",
    "pion/station-host/tests/e2e/drive-members.test.ts",
    "pion/station-host/tests/e2e/members-copies-move-drive.test.ts",
    "pion/station-host/tests/e2e/member-reads.test.ts",
    "pion/station-host/tests/e2e/passwords.test.ts",
    "pion/station-host/tests/e2e/settings-members.test.ts",
    "pion/station-host/tests/e2e/member-workspaces.test.ts",
    "pion/station-host/tests/e2e/member-archive-infer.test.ts",
    "pion/station-host/tests/e2e/hub-actions.test.ts",
    "pion/station-host/tests/e2e/projects-members.test.ts",
    "pion/station-host/tests/e2e/ops-members.test.ts",
    "pion/station-host/tests/e2e/machine-sessions.test.ts",
    "pion/station-host/tests/e2e/rows-parity-compare.test.ts",
})

# The real client core against the host (tests/e2e/core-station.test.ts in station-host-token): the core's own sources,
# natives and lockfile, the base packages it links beyond base_codec, and the header the core answers.
CORE_E2E_EXACT = frozenset({
    "pion/station-host/tests/e2e/core-station.test.ts",
    "pion/station-host/tests/e2e/core-station-harness.ts",
    "pion/client-core/pion.toml",
    "pion/client-core/pion.lock",
    "pion/client-core/packages/core_abi/native/core_api.h",
})

CORE_E2E_PREFIXES = (
    "pion/client-core/packages/",
    "pion/base/packages/",
)

HOST_E2E_ONLY_EXACT = frozenset({
    "station/test/mb-fault-lock-and-mesh.test.ts",
    "station/test/mb-fault-net-and-backpressure.test.ts",
    # (the Hub OPEN contract the client core is held to as well, which hub-streams.test.ts sends the station)
    "pion/client-core/test/fixtures/hub-open.json",
})

REAL_E2E_EXACT = frozenset({
    "station/side/login-peer-e2e.ts",
    "station/side/multi-workspace-lock-e2e.ts",
    "scripts/pion-station-e2e-gate.mjs",
    "station/test/mb-admin-cli.test.ts",
    "station/test/mb-fault-lock-and-mesh.test.ts",
    "station/test/mb-fault-net-and-backpressure.test.ts",
})

DOC_BASENAMES = frozenset({"AGENTS.md", "CLAUDE.md", "README.md"})


def is_doc_only(path: str) -> bool:
    base = path.rsplit("/", 1)[-1]
    return base in DOC_BASENAMES


def is_test_source(path: str) -> bool:
    return path.endswith(("_test.pion", "_test.c"))


def c_shims_changed(paths: list[str]) -> bool:
    for raw in paths:
        p = raw.strip()
        if not p:
            continue
        if p in C_SHIM_EXACT or p.startswith(C_SHIM_PREFIXES):
            return True
    return False


def _is_workflow_wide(path: str) -> bool:
    return (
        path in WORKFLOW_WIDE_EXACT
        or path.startswith(".github/actions/pion-cas/")
        or path.startswith(".github/actions/ensure-sqlite-dev/")
    )


# Extra inputs checked on `push: main` beyond branch diff rules (dependencies, lockfiles, actions, native helpers,
# and guard scripts). Unmapped non-doc paths also fail open to all work keys on `push: main`.
MAIN_INPUTS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    (("station/native/runner/", "station/native/mesh/", "station/native/rescue/", "station/native/archive-rs/"),
     HOST_RUNTIME_KEYS),
    ((".node-version", "station/package.json", "station/pnpm-lock.yaml",
      ".github/actions/node/", ".github/actions/setup/", ".github/actions/apt/",
      "scripts/with-timeout.sh", "scripts/native-handoff.mjs"),
     ALL_WORK_KEYS),
    (("pion/station/pion.lock", "pion/base/pion.lock", "pion/rules/pion.lock", "pion/rules/pion.toml",
      "pion/sched/pion.lock", "pion/plugin_registry/pion.lock", "pion/plugin_sdk/pion.lock",
      "pion/plugin_sdk/pion.toml"),
     ALL_WORK_KEYS),
    (("scripts/check.sh", "scripts/mesh-base.ts"),
     ("test_harness", "host_unit")),
    (("station/test/w10-0-station-pion-guards.test.ts", "scripts/ci-timeouts.py"),
     ("test_harness",)),
    (("pion/app/scripts/check-hygiene.sh",),
     ("host_unit", "test_harness")),
    (("pion/app/native/",),
     ("host_unit", "host_token")),
    (("pion/station-host/tests/ci-tap-suites.mjs", "pion/station-host/tests/ci-tap-suites.json"),
     ("host_unit", "host_e2e", "host_token", "host_engines")),
)


def plan_paths(paths: list[str], force_all: bool = False) -> dict[str, bool]:
    if force_all:
        return {k: True for k in ALL_BOOL_KEYS}

    out = {k: False for k in ALL_BOOL_KEYS}
    for raw in paths:
        p = raw.strip()
        if not p:
            continue

        if p in C_SHIM_EXACT or p.startswith(C_SHIM_PREFIXES):
            out["c_shims"] = True

        if _is_workflow_wide(p):
            for k in ALL_WORK_KEYS:
                out[k] = True
            continue

        if is_doc_only(p):
            continue

        if p in CORE_E2E_EXACT:
            out["host_token"] = True
            continue

        if p.startswith(CORE_E2E_PREFIXES) and not p.startswith(SHARED_STATION_PREFIXES):
            if not is_test_source(p):
                out["host_token"] = True
                if p.startswith(HOST_ONLY_SHARED_PREFIXES):
                    for k in HOST_RUNTIME_KEYS:
                        out[k] = True
            continue

        if p == "shared/lock.ts":
            out["main_unit"] = True
            continue

        if p == "station/test/fixtures/refusal-routes.json":
            out["host_e2e"] = True
            continue

        if p.startswith("pion/station-main/scripts/test_ci_plan_pion_station_main.py"):
            out["main_unit"] = True
            continue

        if p.startswith("pion/station-main/"):
            out["main_unit"] = True
            if not is_test_source(p):
                out["test_harness"] = True
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith(SHARED_STATION_PREFIXES) or p in STATION_I18N_EXACT or p in SHARED_STATION_MANIFESTS:
            out["main_unit"] = True
            if not is_test_source(p):
                out["test_harness"] = True
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith(HOST_ONLY_SHARED_PREFIXES):
            if not is_test_source(p):
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith(CODECGEN_RT_PREFIX) or p == CODECGEN_WORKSPACE_MANIFEST:
            # The helpers every generated codec of the host calls: linked into the host like its own sources.
            out["main_unit"] = True
            out["host_unit"] = True
            if not is_test_source(p):
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith("pion/tools/codecgen/"):
            out["main_unit"] = True
            out["host_unit"] = True
            continue

        if p.startswith("pion/station-test-harness/"):
            out["test_harness"] = True
            continue

        if p.startswith(SHELL_NATIVE_PREFIXES) or p in SHELL_NATIVE_EXACT:
            out["test_harness"] = True
            for k in HOST_RUNTIME_KEYS:
                out[k] = True
            continue

        if p.startswith("pion/cli/"):
            # stillfail-cli: the jobs' stillfail-job in the host's own tests (STILLFAIL_CLI); pion/cli's tests are
            # scripts/check.sh's.
            if not is_test_source(p):
                out["host_unit"] = True
                out["host_upkeep"] = True
            continue

        if p == "scripts/acquire-pipeline-natives.sh":
            out["host_unit"] = True
            out["host_upkeep"] = True
            out["host_portable_x64"] = True
            out["host_e2e"] = True
            out["host_token"] = True
            out["host_engines"] = True
            continue

        if p.startswith("pion/station-host/"):
            if p.startswith((
                "pion/station-host/host_upkeep/tests/",
                "pion/station-host/host_connects/tests/",
                "pion/station-host/host_devices/tests/",
                "pion/station-host/host_mesh/integration/",
                "pion/station-host/host_vault/tests/",
                "pion/station-host/host_plugins/tests/",
                "pion/station-host/tests/runtime/",
                "pion/station-host/tests/streams/",
                "pion/station-host/tests/hub_rig/",
            )):
                out["host_upkeep"] = True
                if p.endswith(".pion"):
                    out["host_unit"] = True
            elif is_test_source(p) or p in HOST_UNIT_TESTS_EXACT:
                out["host_unit"] = True
                if p.startswith((
                    "pion/station-host/host_mesh/",
                    "pion/station-host/host_upkeep/",
                    "pion/station-host/host_connects/",
                )):
                    out["host_upkeep"] = True
            elif p in HOST_ENGINES_TESTS_EXACT:
                out["host_engines"] = True
            elif p in HOST_TOKEN_TESTS_EXACT:
                out["host_token"] = True
            elif p in HOST_E2E_ONLY_EXACT:
                out["host_e2e"] = True
            elif p.startswith("pion/station-host/tests/e2e/") and p.endswith(".test.ts"):
                # Unlisted e2e *.test.ts: fail open across e2e/token/engines.
                out["host_e2e"] = True
                out["host_token"] = True
                out["host_engines"] = True
            elif p.startswith("pion/station-host/tests/"):
                # Shared fixtures/harnesses under pion/station-host/tests/ (e.g. claude_fixture.mjs, member-door.ts).
                out["host_unit"] = True
                out["host_e2e"] = True
                out["host_token"] = True
                out["host_engines"] = True
            else:
                # Production host source, manifest, lockfile, native C/H, codecs, build.sh.
                for k in HOST_RUNTIME_KEYS:
                    out[k] = True
            continue

        if p.startswith("station/native/launcher/"):
            out["host_portable_x64"] = True
            out["host_token"] = True
            out["host_engines"] = True
            continue

        matched_exact = False
        if p in REAL_E2E_EXACT:
            out["host_portable_x64"] = True
            matched_exact = True
        if p in HOST_UNIT_TESTS_EXACT:
            out["host_unit"] = True
            matched_exact = True
        if p in HOST_TOKEN_TESTS_EXACT:
            out["host_token"] = True
            matched_exact = True
        if p in HOST_E2E_ONLY_EXACT:
            out["host_e2e"] = True
            matched_exact = True
        if matched_exact:
            continue

        # Note: `station/src/`, `cloud/src/`, and `client/core-ts/src/` are not in `on.push.paths`;
        # these rules apply when such files change alongside a workflow-triggering path on the same branch.
        if p == "station/test/mb-harness.ts" or p.startswith("station/src/"):
            out["host_unit"] = True
            out["host_portable_x64"] = True
            out["host_e2e"] = True
            out["host_token"] = True
            out["host_engines"] = True
            continue

        if p.startswith(("cloud/src/", "client/core-ts/src/")):
            out["host_portable_x64"] = True
            out["host_token"] = True
            continue

    return out


# --- A push to main & lazy schedule -----------------------------------------------------------------------------------

WORKFLOW = ".github/workflows/pion-station-main.yml"
MAIN_RUNS_LOOKED_AT = 5
MAX_SKIP_REUSE_DEPTH = 5
PR_RUNS_LOOKED_AT = 5
SCHEDULE_CACHE_MAX_AGE_S = 5 * 86400
MAIN_DEADLINE_S = 45.0

PLAN_STEP = "Plan pion-station-main jobs"
MAIN_UNIT_STEP = "Pion fmt, check, and unit tests"
C_SHIMS_LINUX_STEP = "Run station_sys C11 tests on Linux (Plain, ASan+UBSan, TSan)"
HARNESS_GATE_STEP = "Cache pinned Pion toolchain"
HARNESS_RUN_STEP = "Run the launcher's tests and static guards beside station-test-harness --all (linux-x64)"

GROUP_RUNS: dict[str, dict[str, tuple[str, ...]]] = {
    "c_shims": {
        "pion-main-unit": (C_SHIMS_LINUX_STEP,),
        "c-sys-shims-macos": (),
        "c-sys-shims-windows": (),
    },
    "main_unit": {"pion-main-unit": (MAIN_UNIT_STEP,)},
    "test_harness": {"launcher-guards-and-harness": (HARNESS_GATE_STEP, HARNESS_RUN_STEP)},
    "host_unit": {"station-host": ()},
    "host_upkeep": {"station-host-upkeep": (), "station-host-sessions": ()},
    "host_portable_x64": {"station-host-portable (linux-x64)": ()},
    "host_portable_arm64": {"station-host-portable (linux-arm64)": ()},
    "host_e2e": {
        "station-host-e2e (faults-0)": (),
        "station-host-e2e (faults-1)": (),
        "station-host-e2e (moves-0)": (),
        "station-host-e2e (moves-1)": (),
        "station-host-e2e (blackbox-0)": (),
        "station-host-e2e (blackbox-1)": (),
        "station-host-e2e (blackbox-2)": (),
    },
    "host_token": {"station-host-token": ()},
    "host_engines": {"station-host-engines": (), "station-host-rows-parity": ()},
}


def job_of(run_name: str) -> str:
    return run_name.split(" (", 1)[0]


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
    by_name: dict[str, list[dict]] = {}
    for a in api_jobs:
        by_name.setdefault(str(a.get("name")), []).append(a)
    out: dict[str, str | None] = {}
    for g in ALL_BOOL_KEYS:
        for run, gated in GROUP_RUNS[g].items():
            out[g] = _job_problem(by_name.get(run, []), run, gated)
            if out[g]:
                break
    return out


def _exact_runs(group: str, jobs: list[dict]) -> bool:
    runs = GROUP_RUNS[group]
    if group in ("host_portable_x64", "host_portable_arm64"):
        # Dynamic matrix: the other target may validly run beside this target.
        allowed = {"station-host-portable (linux-x64)", "station-host-portable (linux-arm64)"}
        return all(j["name"] in allowed for j in jobs if job_of(j["name"]) == "station-host-portable")
    names = {job_of(run) for run in runs}
    return all(j["name"] in runs for j in jobs if job_of(j["name"]) in names)


PORTABLE_SKIP_NAMES = frozenset({
    "station-host-portable",
    "station-host-portable (${{ matrix.target }})",
})
E2E_SKIP_NAMES = frozenset({
    "station-host-e2e",
    "station-host-e2e (${{ matrix.shard }})",
})


def _planned_skip(group: str, jobs: list[dict]) -> bool:
    if group == "main_unit":
        found = [j for j in jobs if j.get("name") == "pion-main-unit"]
        return _job_problem(found, "pion-main-unit", (PLAN_STEP,), (MAIN_UNIT_STEP,)) is None
    if group == "c_shims":
        found = [j for j in jobs if j.get("name") == "pion-main-unit"]
        if _job_problem(found, "pion-main-unit", (PLAN_STEP,), (C_SHIMS_LINUX_STEP,)) is not None:
            return False
        for name in ("c-sys-shims-macos", "c-sys-shims-windows"):
            hits = [j for j in jobs if j.get("name") == name]
            if len(hits) != 1 or hits[0].get("status") != "completed" or hits[0].get("conclusion") != "skipped" or hits[0].get("steps") != []:
                return False
        return True
    if group == "test_harness":
        hits = [j for j in jobs if j.get("name") == "launcher-guards-and-harness"]
        if len(hits) != 1 or hits[0].get("status") != "completed":
            return False
        if hits[0].get("conclusion") == "skipped" and hits[0].get("steps") == []:
            return True
        return _job_problem(hits, "launcher-guards-and-harness", (HARNESS_RUN_STEP,), (HARNESS_GATE_STEP,)) is None
    if group in ("host_portable_x64", "host_portable_arm64"):
        other_run = "station-host-portable (linux-arm64)" if group == "host_portable_x64" else "station-host-portable (linux-x64)"
        portables = [j for j in jobs if job_of(str(j.get("name"))) == "station-host-portable"]
        if len(portables) == 1 and portables[0].get("name") in PORTABLE_SKIP_NAMES:
            return portables[0].get("status") == "completed" and portables[0].get("conclusion") == "skipped" and portables[0].get("steps") == []
        # Dynamic matrix ran only the other target and omitted this one.
        if len(portables) == 1 and portables[0].get("name") == other_run:
            return _job_problem(portables, other_run, ()) is None
        return False
    if group == "host_e2e":
        found = [j for j in jobs if job_of(str(j.get("name"))) == "station-host-e2e"]
        return (len(found) == 1 and found[0].get("name") in E2E_SKIP_NAMES
                and found[0].get("status") == "completed" and found[0].get("conclusion") == "skipped"
                and found[0].get("steps") == [])
    for name in {job_of(r) for r in GROUP_RUNS[group]}:
        found = [j for j in jobs if job_of(str(j.get("name"))) == name]
        if len(found) != 1 or found[0].get("name") != name or found[0].get("status") != "completed":
            return False
        if found[0].get("conclusion") != "skipped" or found[0].get("steps") != []:
            return False
    return True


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


def _changes(start: str, end: str) -> list[str]:
    raw = _git("diff", "--no-renames", "--name-only", "-z", start, end)
    return [x.decode("utf-8", errors="surrogateescape") for x in raw.split(b"\0") if x]


def _plan_passed(jobs: list[dict]) -> bool:
    return (_job_problem([j for j in jobs if j.get("name") == "pion-main-unit"], "pion-main-unit", (PLAN_STEP,)) is None
            and all(j.get("run_attempt") == 1 and j.get("status") == "completed"
                    and j.get("conclusion") in ("success", "skipped") for j in jobs))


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
                    run_number: int) -> tuple[dict | None, list[dict], list[str], list[dict]]:
    passed: list[str] = []
    cands = _filter_main_push_runs(runs, repo, run_id, run_number)
    for r in cands[:MAIN_RUNS_LOOKED_AT]:
        api_jobs = jobs_of(r["id"])
        if r["conclusion"] == "cancelled" and not any(a.get("steps") or a.get("started_at") for a in api_jobs):
            passed.append(f"run {r['id']}: cancelled before any job began")
            continue
        chain: list[dict] = []
        if not passed and cands and cands[0]["id"] == r["id"]:
            prev_num = r["run_number"]
            for idx in range(1, min(len(cands), 1 + MAX_SKIP_REUSE_DEPTH)):
                cand = cands[idx]
                if cand["run_number"] >= prev_num:
                    break
                if idx + 1 < len(cands) and cand["run_number"] == cands[idx + 1]["run_number"]:
                    break
                chain.append(cand)
                prev_num = cand["run_number"]
        return r, api_jobs, passed, chain
    return None, [], passed, []


# Non-station directories ignored on `push: main` only after MAIN_INPUTS and plan_paths() miss:
# 9 directories have zero references in pion-station-main.yml, while `pion/app/` has its real
# compile/run dependencies (`pion/app/scripts/check-hygiene.sh`, `pion/app/native/`) matched first
# via MAIN_INPUTS and all other `pion/app/` subpaths safely ignored.
# Intentionally excludes `client/core-ts/` and `cloud/`, which are referenced by portable/token jobs.
MAIN_IGNORED_PREFIXES: tuple[str, ...] = (
    "pion/ui/",
    "pion/app/",
    "pion/updater/",
    "pion/tui/",
    "pion/wasm_vm/",
    "apps/",
    "web/",
    "website/",
    "design/",
    "libs/ui/",
)


def _input_changes(paths: list[str]) -> dict[str, str]:
    why: dict[str, str] = {}
    for raw in paths:
        p = raw.strip()
        if not p:
            continue
        if is_doc_only(p) or p.startswith("docs/"):
            continue
        if _is_workflow_wide(p):
            for k in ALL_WORK_KEYS:
                why.setdefault(k, f"changed {ascii(p)}")
            if p in C_SHIM_EXACT:
                why.setdefault("c_shims", f"changed {ascii(p)}")
            continue
        matched = False
        for inputs, groups in MAIN_INPUTS:
            if any(p.startswith(i) if i.endswith("/") else p == i for i in inputs):
                matched = True
                for k in groups:
                    why.setdefault(k, f"changed {ascii(p)}")
        mapped = plan_paths([p])
        for k, v in mapped.items():
            if v:
                matched = True
                why.setdefault(k, f"changed {ascii(p)}")
        if not matched:
            if p.startswith(MAIN_IGNORED_PREFIXES):
                continue
            # Fail open on main for any non-doc path not explicitly mapped by branch rules or MAIN_INPUTS.
            for k in ALL_WORK_KEYS:
                why.setdefault(k, f"unmapped path {ascii(p)} (fail-open)")
    return why


def _apply_evidence(changed: dict[str, str], evidence: dict[str, str | None]) -> tuple[dict[str, bool], dict[str, str]]:
    why = changed.copy()
    out = {k: k in why for k in ALL_BOOL_KEYS}
    for k in ALL_BOOL_KEYS:
        if not out[k]:
            if evidence.get(k, "no evidence"):
                out[k], why[k] = True, f"not shown passing in the baseline: {evidence.get(k, 'no evidence')}"
            else:
                why[k] = "passed in the baseline, nothing it reads changed"
    return out, why


def _reuse_skips(prior_chain: list[dict], base: dict, jobs: list[dict], jobs_of, head: str,
                 changed: dict[str, str], deadline: float, pr_passed_for_tree=None) -> dict[str, int]:
    if base["conclusion"] != "success" or base.get("run_attempt") != 1:
        return {}
    if not _plan_passed(jobs):
        return {}
    pending = {k for k in ALL_BOOL_KEYS if k not in changed and _planned_skip(k, jobs)}
    if not pending or time.monotonic() >= deadline:
        return {}
    reused: dict[str, int] = {}
    if pr_passed_for_tree is not None:
        base_tree = _git("rev-parse", f"{base['head_sha']}^{{tree}}").decode().strip()
        for k, pr_rid in pr_passed_for_tree(base_tree, pending).items():
            reused[k] = pr_rid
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
        seg_changed = _input_changes(_changes(start, end))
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
        if still_pending and pr_passed_for_tree is not None and time.monotonic() < deadline:
            prev_tree = _git("rev-parse", f"{start}^{{tree}}").decode().strip()
            for k, pr_rid in pr_passed_for_tree(prev_tree, still_pending).items():
                reused[k] = pr_rid
            still_pending -= set(reused)
        pending = still_pending
        cur = prev
    return reused


def _list_pr_runs(api: str, repo: str, token: str, deadline: float, log) -> list[dict]:
    try:
        listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-station-main.yml/runs?event=pull_request"
                      f"&status=completed&per_page=10", token, deadline)
    except Exception as e:
        log(f"pull_request lookup skipped ({type(e).__name__}: {e})")
        return []
    cands = []
    for r in listing.get("workflow_runs") or []:
        if (r.get("event") == "pull_request" and r.get("status") == "completed"
                and r.get("run_attempt") == 1
                and str(r.get("path") or "").split("@")[0] == WORKFLOW
                and (r.get("head_repository") or {}).get("full_name") == repo
                and re.fullmatch(r"[0-9a-f]{40}", str(r.get("head_sha") or ""))
                and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int)):
            cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    return cands[:PR_RUNS_LOOKED_AT]


def _make_pr_matcher(api: str, repo: str, token: str, pr_cands: list[dict], jobs_of, deadline: float, log):
    tree_cache: dict[str, str | None] = {}
    jobs_cache: dict[int, tuple[list[dict], dict[str, str | None]] | None] = {}

    def find_for_tree(target_tree: str) -> tuple[dict | None, list[dict], dict[str, str | None]]:
        for r in pr_cands:
            if time.monotonic() >= deadline:
                break
            pr_sha = r["head_sha"]
            if pr_sha not in tree_cache:
                try:
                    commit_obj = _gh(api, f"/repos/{repo}/git/commits/{pr_sha}", token, deadline)
                    tree_cache[pr_sha] = (commit_obj.get("tree") or {}).get("sha")
                except Exception as e:
                    log(f"pull_request commit {pr_sha[:12]} lookup skipped ({type(e).__name__}: {e})")
                    tree_cache[pr_sha] = None
            if tree_cache[pr_sha] != target_tree:
                continue
            rid = r["id"]
            if rid not in jobs_cache:
                try:
                    pr_jobs = jobs_of(rid)
                    jobs_cache[rid] = (pr_jobs, group_evidence(pr_jobs))
                except Exception as e:
                    log(f"pull_request run {rid} jobs lookup skipped ({type(e).__name__}: {e})")
                    jobs_cache[rid] = None
            cached = jobs_cache[rid]
            if cached is not None:
                return r, cached[0], cached[1]
        return None, [], {}

    def passed_for_tree(target_tree: str, groups: set[str]) -> dict[str, int]:
        pr_run, pr_jobs, pr_ev = find_for_tree(target_tree)
        if pr_run is None:
            return {}
        return {g: pr_run["id"] for g in groups if pr_ev.get(g) is None and _exact_runs(g, pr_jobs)}

    return find_for_tree, passed_for_tree


def main_push(log) -> dict[str, bool]:
    deadline = time.monotonic() + MAIN_DEADLINE_S
    env = os.environ
    all_true = {k: True for k in ALL_BOOL_KEYS}
    if env.get("GITHUB_RUN_ATTEMPT") != "1":
        log(f"attempt {env.get('GITHUB_RUN_ATTEMPT')!r} of this run: all")
        return all_true
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: all")
        return all_true
    head_tree = _git("rev-parse", "HEAD^{tree}").decode().strip()
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id, run_number = int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_NUMBER"])

    def jobs_of(rid: int) -> list[dict]:
        got = _gh(api, f"/repos/{repo}/actions/runs/{rid}/jobs?filter=latest&per_page=100", token, deadline)
        jobs = got.get("jobs")
        if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
            raise ValueError(f"run {rid}: its jobs are not listed whole")
        return jobs

    pr_cands = _list_pr_runs(api, repo, token, deadline, log)
    find_pr_for_tree, pr_passed_for_tree = _make_pr_matcher(api, repo, token, pr_cands, jobs_of, deadline, log)
    pr_run, pr_jobs, pr_ev = find_pr_for_tree(head_tree)
    pr_passed: set[str] = set()
    if pr_run is not None:
        log(f"pull_request tree match: run {pr_run['id']} (#{pr_run['run_number']}) at tree {head_tree[:12]}")
        pr_passed = {g for g in ALL_BOOL_KEYS if pr_ev.get(g) is None and _exact_runs(g, pr_jobs)}
        if pr_passed == set(ALL_BOOL_KEYS):
            for k in ALL_BOOL_KEYS:
                log(f"{k}: skip (passed in pull_request run {pr_run['id']} at same tree {head_tree[:12]})")
            return {k: False for k in ALL_BOOL_KEYS}

    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-station-main.yml/runs?branch=main&event=push"
                  f"&exclude_pull_requests=true&per_page=20", token, deadline)
    raw_runs = listing.get("workflow_runs") or []
    base, api_jobs, passed, prior_chain = choose_baseline(raw_runs, jobs_of, repo, run_id, run_number)
    for x in passed:
        log(f"passed over {x}")

    out: dict[str, bool] = {k: True for k in ALL_BOOL_KEYS}
    why: dict[str, str] = {k: "no earlier run of main given its jobs" for k in ALL_BOOL_KEYS}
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
                evidence = {k: f"baseline run attempt {base.get('run_attempt')!r}" for k in ALL_BOOL_KEYS}
            else:
                evidence = group_evidence(api_jobs)
            changed = _input_changes(paths)
            out, why = _apply_evidence(changed, evidence)
            if prior_chain or (pr_cands and not passed):
                try:
                    reused = _reuse_skips(
                        prior_chain, base, api_jobs, jobs_of, head, changed, deadline,
                        pr_passed_for_tree=pr_passed_for_tree if pr_cands else None,
                    )
                    for k, passed_rid in reused.items():
                        out[k] = False
                        why[k] = f"passed in run {passed_rid}, skipped as planned in run {base['id']}, no input changed"
                except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as e:
                    log(f"cannot verify earlier runs ({e}), using the baseline alone")
    else:
        log("no earlier run of main given its jobs: fallback to all for groups without pull_request evidence")

    if pr_run is not None:
        for k in ALL_BOOL_KEYS:
            if k in pr_passed:
                out[k] = False
                why[k] = f"passed in pull_request run {pr_run['id']} at same tree {head_tree[:12]}"
            elif not _planned_skip(k, pr_jobs):
                out[k] = True
                why[k] = f"pull_request run {pr_run['id']} at same tree did not pass or cleanly skip: {pr_ev.get(k)}"

    for k in ALL_BOOL_KEYS:
        log(f"{k}: {'run' if out[k] else 'skip'} ({why[k]})")
    return out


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


def schedule_plan(log, now_epoch: float | None = None) -> dict[str, bool]:
    """Daily idle skip on `schedule`: skip all jobs only if a completed attempt-1 `schedule` or full-pass
    `push` run on `main` at `HEAD` within 5 days actually executed and passed all work groups."""
    deadline = time.monotonic() + MAIN_DEADLINE_S
    now = time.time() if now_epoch is None else now_epoch
    env = os.environ
    all_true = {k: True for k in ALL_BOOL_KEYS}
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"schedule: HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: all")
        return all_true
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id = int(env["GITHUB_RUN_ID"])
    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-station-main.yml/runs?branch=main&per_page=20", token, deadline)
    cands = []
    for r in listing.get("workflow_runs") or []:
        if (r.get("id") != run_id
                and r.get("event") in ("push", "schedule")
                and r.get("head_branch") == "main"
                and r.get("status") == "completed"
                and r.get("run_attempt") == 1
                and str(r.get("path") or "").split("@")[0] == WORKFLOW
                and (r.get("head_repository") or {}).get("full_name") == repo
                and isinstance(r.get("id"), int) and isinstance(r.get("run_number"), int)):
            cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    for r in cands:
        if time.monotonic() >= deadline:
            break
        age = _run_age_seconds(r, now)
        if age is None or age > SCHEDULE_CACHE_MAX_AGE_S:
            break
        if r.get("head_sha") != head or r.get("conclusion") != "success":
            continue
        got = _gh(api, f"/repos/{repo}/actions/runs/{r['id']}/jobs?filter=latest&per_page=100", token, deadline)
        jobs = got.get("jobs")
        if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
            continue
        ev = group_evidence(jobs)
        if all(ev.get(k) is None and _exact_runs(k, jobs) for k in ALL_WORK_KEYS):
            log(f"schedule: full-pass {r['event']} run {r['id']} succeeded at HEAD {head[:12]} ({int(age // 3600)}h ago); skipping all")
            return {k: False for k in ALL_BOOL_KEYS}
    log(f"schedule: no fresh full-pass main run at HEAD {head[:12]} within 5 days: running all")
    return all_true


def portable_targets_of(res: dict[str, bool]) -> list[str]:
    targets: list[str] = []
    if res["host_portable_x64"]:
        targets.append("linux-x64")
    if res["host_portable_arm64"]:
        targets.append("linux-arm64")
    return targets


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="Enable every job including c-sys-shims")
    ap.add_argument("--main", action="store_true", help="Plan a push to main using same-repo PR tree evidence and main baseline")
    ap.add_argument("--schedule", action="store_true", help="Daily idle skip: skip if a full-pass main run succeeded at HEAD within 5 days")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin")
    args = ap.parse_args(argv)

    if args.schedule:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = schedule_plan(log)
        except Exception as e:
            log(f"schedule plan failed ({type(e).__name__}: {e}): all")
            res = {k: True for k in ALL_BOOL_KEYS}
        for k in ALL_BOOL_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        print(f"portable_targets={json.dumps(portable_targets_of(res), separators=(',', ':'))}")
        return 0

    if args.main:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = main_push(log)
        except Exception as e:
            log(f"main plan failed ({type(e).__name__}: {e}): all")
            res = {k: True for k in ALL_BOOL_KEYS}
        for k in ALL_BOOL_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        print(f"portable_targets={json.dumps(portable_targets_of(res), separators=(',', ':'))}")
        return 0

    paths = [] if args.all else read_paths_from_stream(args.nul)
    res = plan_paths(paths, force_all=args.all)
    for k in ALL_BOOL_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    print(f"portable_targets={json.dumps(portable_targets_of(res), separators=(',', ':'))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
