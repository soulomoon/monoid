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
  host_e2e            station-host-e2e shards (faults-0, faults-1, moves-0, moves-1, blackbox-0, blackbox-1)
  host_token          station-host-token (claude-token-e2e + 12 workspace member suites)
  host_engines        station-host-engines (cross-engine handover/move/stall suites)
  portable_targets    JSON array of targets for station-host-portable matrix

Modes:
  --all   Enable every key (schedule, workflow_dispatch, or git diff fallback).
  --main  Enable all runtime/test keys; scope only `c_shims` to the `before..HEAD` diff.
  (branch) Scope all keys to the `merge-base..HEAD` diff.
"""
from __future__ import annotations

import argparse
import json
import sys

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

# Packages only the station host links (host_plugins, the example its tests run, host_sessions' scheduler): a change
# runs the host's jobs, as its own source does; their tests run in their own workspace's workflow.
HOST_ONLY_SHARED_PREFIXES = (
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
    "pion/plugin_sdk/examples/tool_linear_demo/manifest.json",
    "pion/sched/packages/sched_core/",
    "pion/sched/packages/sched_plugin/",
)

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
})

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


def plan_paths(paths: list[str], force_all: bool = False, main_mode: bool = False) -> dict[str, bool]:
    if force_all:
        return {k: True for k in ALL_BOOL_KEYS}

    if main_mode:
        out = {k: True for k in ALL_BOOL_KEYS}
        out["c_shims"] = c_shims_changed(paths)
        return out

    out = {k: False for k in ALL_BOOL_KEYS}
    for raw in paths:
        p = raw.strip()
        if not p:
            continue

        if p in C_SHIM_EXACT or p.startswith(C_SHIM_PREFIXES):
            out["c_shims"] = True

        if (
            p in WORKFLOW_WIDE_EXACT
            or p.startswith(".github/actions/pion-cas/")
            or p.startswith(".github/actions/ensure-sqlite-dev/")
        ):
            for k in ALL_WORK_KEYS:
                out[k] = True
            continue

        if is_doc_only(p):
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

        if p.startswith(SHARED_STATION_PREFIXES) or p in STATION_I18N_EXACT:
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
    ap.add_argument("--main", action="store_true", help="Enable all runtime/test jobs; diff-scope c_shims only")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin")
    args = ap.parse_args(argv)

    paths = [] if args.all else read_paths_from_stream(args.nul)
    res = plan_paths(paths, force_all=args.all, main_mode=args.main)
    for k in ALL_BOOL_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    print(f"portable_targets={json.dumps(portable_targets_of(res), separators=(',', ':'))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
