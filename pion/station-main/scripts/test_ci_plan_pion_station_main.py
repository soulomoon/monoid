#!/usr/bin/env python3
"""Unit tests for pion/station-main/scripts/ci_plan_pion_station_main.py."""
from __future__ import annotations

import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_plan_pion_station_main as planner


REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/pion-station-main.yml"


def parse_push_paths(workflow_path: pathlib.Path) -> list[str]:
    lines = workflow_path.read_text(encoding="utf-8").splitlines()
    out: list[str] = []
    in_on = in_push = in_paths = False
    for line in lines:
        if re.match(r"^on:\s*$", line):
            in_on = True
            continue
        if in_on and re.match(r"^\S", line):
            break
        if not in_on:
            continue
        if re.match(r"^  push:\s*$", line):
            in_push = True
            continue
        if in_push and re.match(r"^  \S", line):
            in_push = False
            in_paths = False
            continue
        if not in_push:
            continue
        if re.match(r"^    paths:\s*$", line):
            in_paths = True
            continue
        if in_paths and re.match(r"^    \S", line):
            in_paths = False
            continue
        if in_paths:
            m = re.match(r'^\s+-\s*["\']?([^"\'\s#]+)["\']?', line)
            if m:
                out.append(m.group(1))
    return out


class TestCiPlanPionStationMain(unittest.TestCase):
    def test_force_all(self) -> None:
        res = planner.plan_paths([], force_all=True)
        self.assertTrue(all(res.values()))
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64", "linux-arm64"])

    def test_main_inputs_and_unmapped_fail_open(self) -> None:
        # MAIN_INPUTS paths map to their required groups on push: main.
        for p, expected_key in (
            ("station/native/runner/src/main.rs", "host_unit"),
            (".node-version", "main_unit"),
            ("station/package.json", "host_e2e"),
            ("pion/rules/pion.lock", "host_unit"),
            ("scripts/with-timeout.sh", "host_upkeep"),
            ("station/test/w10-0-station-pion-guards.test.ts", "test_harness"),
        ):
            changed = planner._input_changes([p])
            self.assertIn(expected_key, changed, (p, changed))

        # pion/app/ real compile/run deps match MAIN_INPUTS before MAIN_IGNORED_PREFIXES.
        hygiene = planner._input_changes(["pion/app/scripts/check-hygiene.sh"])
        self.assertIn("host_unit", hygiene)
        self.assertIn("test_harness", hygiene)
        for p in ("pion/app/native/station_uninstall_test.c", "pion/app/native/station_uninstall.h"):
            nat = planner._input_changes([p])
            self.assertIn("host_unit", nat, (p, nat))
            self.assertIn("host_token", nat, (p, nat))
        # scripts/check.sh and scripts/mesh-base.ts cover both test_harness and host_unit.
        for p in ("scripts/check.sh", "scripts/mesh-base.ts"):
            guard = planner._input_changes([p])
            self.assertIn("test_harness", guard, (p, guard))
            self.assertIn("host_unit", guard, (p, guard))

        # Unmapped non-doc paths (incl. unmapped client/core-ts/ and cloud/ files) fail open to ALL_WORK_KEYS on push: main.
        for p in ("scripts/unknown-helper.mjs", "client/core-ts/package.json", "cloud/package.json"):
            unmapped = planner._input_changes([p])
            self.assertEqual(set(unmapped), set(planner.ALL_WORK_KEYS), (p, unmapped))
        # client/core-ts/src/** is mapped (never ignored) and enables host_portable_x64 + host_token.
        self.assertEqual(set(planner._input_changes(["client/core-ts/src/a.ts"])), {"host_portable_x64", "host_token"})

        # Pure docs and non-station subpaths not matched by MAIN_INPUTS remain no-ops on push: main.
        self.assertEqual(
            planner._input_changes([
                "docs/development.md",
                "pion/station-host/AGENTS.md",
                "pion/app/packages/sfapp/src/x.pion",
                "pion/ui/src/y.pion",
                "web/src/z.ts",
            ]),
            {},
        )

    def test_host_unit_test_only_skips_heavy_suites(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_vault/src/vault_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["c_shims"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_upkeep"])
        self.assertFalse(res["host_portable_x64"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["host_e2e"])
        self.assertFalse(res["host_token"])
        self.assertFalse(res["host_engines"])
        self.assertEqual(planner.portable_targets_of(res), [])

        for path in (
            "pion/station-host/host_mesh/src/peer_test.pion",
            "pion/station-host/host_upkeep/src/resources_shell_share_parity_test.pion",
            "pion/station-host/host_connects/src/slack_test.pion",
        ):
            r_up = planner.plan_paths([path])
            self.assertTrue(r_up["host_upkeep"], path)
            self.assertTrue(r_up["host_unit"], path)
            self.assertFalse(r_up["host_e2e"], path)
            self.assertFalse(r_up["host_portable_x64"], path)

    def test_host_production_source_skips_main_unit_and_harness(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_sessions/src/app.pion"])
        self.assertFalse(res["c_shims"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(res[k], k)
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64", "linux-arm64"])

    def test_plugin_packages_the_host_links_run_the_host_jobs(self) -> None:
        for path in [
            "pion/plugin_registry/packages/plugin_registry/src/sync.pion",
            "pion/plugin_sdk/packages/plugin_proto/src/manifest.pion",
            "pion/sched/packages/sched_plugin/src/runtime.pion",
            "pion/sched/packages/sched_plugin/pion.toml",
        ]:
            res = planner.plan_paths([path])
            self.assertFalse(res["main_unit"], path)
            self.assertFalse(res["test_harness"], path)
            for k in planner.HOST_RUNTIME_KEYS:
                self.assertTrue(res[k], path + " " + k)
        res = planner.plan_paths(["pion/plugin_registry/packages/plugin_registry/src/sync_test.pion"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertFalse(res[k], k)

    def test_every_package_and_manifest_the_station_builds_from_runs_the_host_jobs(self) -> None:
        # One path each of what stillfail-station-pion's key took in (test/native-pion-closure.test.ts walks them all).
        for path in [
            "pion/station/pion.toml",
            "pion/base/pion.toml",
            "pion/sched/pion.toml",
            "pion/plugin_registry/pion.toml",
            "pion/base/packages/wire/src/wire.pion",
            "pion/base/packages/wire/pion.toml",
            "pion/sched/packages/sched_plugin/src/runtime.pion",
        ]:
            res = planner.plan_paths([path])
            for k in planner.HOST_RUNTIME_KEYS:
                self.assertTrue(res[k], path + " " + k)
        # wire is the client core's too, and its tests change no binary.
        self.assertTrue(planner.plan_paths(["pion/base/packages/wire/src/wire.pion"])["host_token"])
        res = planner.plan_paths(["pion/base/packages/wire/src/wire_test.pion"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertFalse(res[k], k)
        # The manifests of the workspaces the station-main packages resolve through run those too.
        for path in ["pion/station/pion.toml", "pion/base/pion.toml"]:
            res = planner.plan_paths([path])
            self.assertTrue(res["main_unit"], path)
            self.assertTrue(res["test_harness"], path)

    def test_hub_open_contract_runs_the_station_streams(self) -> None:
        res = planner.plan_paths(["pion/client-core/test/fixtures/hub-open.json"])
        self.assertTrue(res["host_e2e"], res)
        self.assertEqual([k for k, v in res.items() if v], ["host_e2e"])
        workflow = (REPO_ROOT / ".github/workflows/pion-station-main.yml").read_text(encoding="utf-8")
        self.assertIn('      - "pion/client-core/test/fixtures/hub-open.json"\n', workflow)

    def test_host_e2e_shard_isolation(self) -> None:
        r_eng = planner.plan_paths(["pion/station-host/tests/e2e/cross-engine-front-stall.test.ts"])
        self.assertTrue(r_eng["host_engines"])
        self.assertFalse(r_eng["host_e2e"])
        self.assertFalse(r_eng["host_token"])
        self.assertFalse(r_eng["host_portable_x64"])

        r_tok = planner.plan_paths(["station/side/claude-token-e2e.ts"])
        self.assertTrue(r_tok["host_token"])
        self.assertFalse(r_tok["host_engines"])
        self.assertFalse(r_tok["host_e2e"])

        # (rows_parity's comparer's own tests run in station-host-token alone)
        r_cmp = planner.plan_paths(["pion/station-host/tests/e2e/rows-parity-compare.test.ts"])
        self.assertEqual([k for k, v in r_cmp.items() if v], ["host_token"])

        for path in (
            "pion/station-host/tests/peers.mjs",
            "pion/station-host/tests/rig_tunnel.mjs",
            "pion/station-host/tests/r2-regressions.test.ts",
            "pion/station-host/tests/e2e/live-accounts-handover.test.ts",
            "pion/station-host/tests/e2e/live-p5-3.test.ts",
        ):
            r_live = planner.plan_paths([path])
            self.assertTrue(r_live["host_unit"], path)
            self.assertFalse(r_live["host_e2e"], path)
            self.assertFalse(r_live["host_token"], path)
            self.assertFalse(r_live["host_engines"], path)

        r_e2e = planner.plan_paths(["station/test/mb-fault-lock-and-mesh.test.ts"])
        self.assertTrue(r_e2e["host_e2e"])
        self.assertFalse(r_e2e["host_token"])
        self.assertFalse(r_e2e["host_engines"])

        # Shared fixture under pion/station-host/tests/ fails open across host suites.
        r_fix = planner.plan_paths(["pion/station-host/tests/claude_fixture.mjs"])
        self.assertTrue(r_fix["host_unit"])
        self.assertTrue(r_fix["host_e2e"])
        self.assertTrue(r_fix["host_token"])
        self.assertTrue(r_fix["host_engines"])
        self.assertFalse(r_fix["host_portable_arm64"])

    def test_host_upkeep_tests(self) -> None:
        r_js = planner.plan_paths(["pion/station-host/host_upkeep/tests/integration.mjs"])
        self.assertTrue(r_js["host_upkeep"])
        self.assertFalse(r_js["host_unit"])
        self.assertFalse(r_js["host_e2e"])

        r_pion = planner.plan_paths(["pion/station-host/host_upkeep/tests/contract/src/connects.pion"])
        self.assertTrue(r_pion["host_upkeep"])
        self.assertTrue(r_pion["host_unit"])
        self.assertFalse(r_pion["host_e2e"])

    def test_host_contract_suites_map_to_host_upkeep(self) -> None:
        for path in (
            "pion/station-host/host_connects/tests/src/main.pion",
            "pion/station-host/host_devices/tests/integration/src/main.pion",
            "pion/station-host/host_mesh/integration/src/main.pion",
            "pion/station-host/host_vault/tests/src/main.pion",
            "pion/station-host/host_plugins/tests/src/main.pion",
            "pion/station-host/tests/runtime/src/main.pion",
            "pion/station-host/tests/streams/src/main.pion",
            "pion/station-host/tests/hub_rig/src/main.pion",
        ):
            res = planner.plan_paths([path])
            self.assertTrue(res["host_upkeep"], path)
            self.assertTrue(res["host_unit"], path)
            self.assertFalse(res["host_e2e"], path)
            self.assertFalse(res["host_token"], path)
            self.assertFalse(res["host_engines"], path)
            self.assertFalse(res["host_portable_x64"], path)

        r_hr_js = planner.plan_paths(["pion/station-host/tests/hub_rig/hub_rig.test.mjs"])
        self.assertTrue(r_hr_js["host_upkeep"])
        self.assertFalse(r_hr_js["host_unit"])
        self.assertFalse(r_hr_js["host_e2e"])

        r_nat = planner.plan_paths(["scripts/acquire-pipeline-natives.sh"])
        self.assertTrue(r_nat["host_upkeep"])
        self.assertTrue(r_nat["host_unit"])

    def test_cli_runs_the_host_jobs_given_stillfail_cli(self) -> None:
        res = planner.plan_paths(["pion/cli/packages/job_cli/src/job_cli.pion"])
        self.assertTrue(res["host_unit"])
        self.assertTrue(res["host_upkeep"])
        self.assertFalse(res["host_e2e"])
        only_test = planner.plan_paths(["pion/cli/packages/job_cli/src/job_cli_test.pion"])
        self.assertFalse(only_test["host_unit"])
        self.assertFalse(only_test["host_upkeep"])

    def test_launcher_only_runs_x64_real_e2e_token_engines(self) -> None:
        res = planner.plan_paths(["station/native/launcher/src/run.rs"])
        self.assertTrue(res["host_portable_x64"])
        self.assertTrue(res["host_token"])
        self.assertTrue(res["host_engines"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64"])

    def test_real_e2e_gate_suites_enable_x64_portable(self) -> None:
        res = planner.plan_paths(["scripts/pion-station-e2e-gate.mjs"])
        self.assertTrue(res["host_portable_x64"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["host_e2e"])
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64"])

        r_cli = planner.plan_paths(["station/test/mb-admin-cli.test.ts"])
        self.assertTrue(r_cli["host_unit"])
        self.assertTrue(r_cli["host_portable_x64"])
        self.assertFalse(r_cli["host_portable_arm64"])

        for fault_suite in (
            "station/test/mb-fault-lock-and-mesh.test.ts",
            "station/test/mb-fault-net-and-backpressure.test.ts",
        ):
            r_flt = planner.plan_paths([fault_suite])
            self.assertTrue(r_flt["host_e2e"], fault_suite)
            self.assertTrue(r_flt["host_portable_x64"], fault_suite)
            self.assertFalse(r_flt["host_portable_arm64"], fault_suite)

    def test_station_test_harness_only(self) -> None:
        res = planner.plan_paths(["pion/station-test-harness/packages/station_test_harness/src/main.pion"])
        self.assertTrue(res["test_harness"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["host_unit"])
        self.assertFalse(res["host_e2e"])

    def test_codecgen_only(self) -> None:
        res = planner.plan_paths(["pion/tools/codecgen/src/main.pion"])
        self.assertTrue(res["main_unit"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_e2e"])

    def test_codecgen_rt_runs_what_links_it(self) -> None:
        res = planner.plan_paths(["pion/tools/codecgen/packages/codecgen_rt/src/codecgen_rt.pion"])
        self.assertTrue(res["main_unit"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(res[k], k)
        self.assertFalse(res["test_harness"])
        ws = planner.plan_paths(["pion/tools/codecgen/pion.toml"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(ws[k], k)
        gen = planner.plan_paths(["pion/tools/codecgen/packages/codecgen/src/emit.pion"])
        self.assertTrue(gen["main_unit"])
        self.assertTrue(gen["host_unit"])
        self.assertFalse(gen["host_e2e"])
        self.assertFalse(gen["host_upkeep"])

    def test_station_main_test_only(self) -> None:
        res = planner.plan_paths(["pion/station-main/packages/station_ops/src/foo_test.pion"])
        self.assertTrue(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_unit"])

    def test_station_main_prod_enables_all_runtime(self) -> None:
        res = planner.plan_paths(["pion/station-main/packages/station_store/src/schema.pion"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res[k], k)
        self.assertFalse(res["c_shims"])

    def test_sched_core_runs_what_links_it(self) -> None:
        # The station host links pion/sched's sched_core: a change to it runs the host's checks as one to a package
        # of its own does, its tests alone only this workspace's unit job; the CLI beside it is not the station's.
        res = planner.plan_paths(["pion/sched/packages/sched_core/src/decide.pion"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res[k], k)
        res = planner.plan_paths(["pion/sched/packages/sched_core/sched_test.pion"])
        self.assertTrue(res["main_unit"])
        self.assertFalse(res["host_unit"])
        self.assertFalse(res["host_e2e"])
        res = planner.plan_paths(["pion/sched/packages/sched_cli/src/main.pion"])
        self.assertFalse(any(res.values()))

    def test_guards_only_files_enable_zero_heavy_jobs(self) -> None:
        # launcher-guards-and-harness runs its launcher half on every run in ~18s using prebuilt launcher.
        for path in ("scripts/check.sh", "scripts/mesh-base.ts", "scripts/ci-timeouts.py", "station/test/w10-0-station-pion-guards.test.ts"):
            res = planner.plan_paths([path])
            self.assertFalse(any(res.values()), f"{path} should not trigger heavy host/main jobs: {res}")

    def test_station_src_alongside_host_test_covers_cross_engine(self) -> None:
        res = planner.plan_paths(["station/src/mesh/mesh.ts", "pion/station-host/host_mesh/src/foo_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertTrue(res["host_portable_x64"])
        self.assertTrue(res["host_e2e"])
        self.assertTrue(res["host_token"])
        self.assertTrue(res["host_engines"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_portable_arm64"])

    def test_client_core_runs_the_core_against_the_host_alone(self) -> None:
        # (tests/e2e/core-station.test.ts in station-host-token builds the real client core from these)
        for p in (
            "pion/client-core/packages/sync/src/hub_wire.pion",
            "pion/client-core/packages/core_runtime/native/core_runtime_bridge.c",
            "pion/client-core/pion.lock",
            "pion/base/packages/shell/src/net_ops.pion",
            "pion/base/packages/mesh/src/link.pion",
            "pion/client-core/packages/core_abi/native/core_api.h",
            "pion/station-host/tests/e2e/core-station.test.ts",
            "pion/station-host/tests/e2e/core-station-harness.ts",
        ):
            res = planner.plan_paths([p])
            self.assertEqual(res, {k: k == "host_token" for k in planner.ALL_BOOL_KEYS}, p)
        # (its tests are pion-ui.yml's, not the host's)
        for p in ("pion/client-core/packages/sync/src/hub_wire_test.pion", "pion/client-core/test/live-contract-hub.mjs"):
            self.assertFalse(any(planner.plan_paths([p]).values()), p)
        # (base_codec, which the station links too, keeps running everything it did)
        self.assertTrue(planner.plan_paths(["pion/base/packages/base_codec/src/json.pion"])["main_unit"])

    def test_docs_and_unrelated_paths_are_noops(self) -> None:
        res = planner.plan_paths(["pion/station-host/AGENTS.md", "docs/development.md"])
        self.assertFalse(any(res.values()))

    def test_workflow_file_enables_everything(self) -> None:
        res = planner.plan_paths([".github/workflows/pion-station-main.yml"])
        self.assertTrue(all(res.values()))

    def test_every_workflow_push_path_is_accounted_for(self) -> None:
        # Guard-only paths intentionally run only launcher-guards-and-harness.
        guard_only = {
            "station/test/w10-0-station-pion-guards.test.ts",
            "scripts/check.sh",
            "scripts/mesh-base.ts",
            "scripts/ci-timeouts.py",
        }
        patterns = parse_push_paths(WORKFLOW_PATH)
        self.assertGreater(len(patterns), 20)
        for pat in patterns:
            if pat in guard_only:
                continue
            sample = pat.replace("**", "pkg/src/file.pion").replace("*", "x")
            res = planner.plan_paths([sample])
            self.assertTrue(
                any(res.values()),
                f"on.push.paths entry {pat!r} (sample {sample!r}) did not enable any job",
            )

    def test_workflow_job_files_and_gate_suites_map_to_expected_jobs(self) -> None:
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        # Extract each top-level job block in pion-station-main.yml.
        job_blocks: dict[str, str] = {}
        cur_job: str | None = None
        cur_lines: list[str] = []
        in_jobs = False
        for line in wf_text.splitlines():
            if re.match(r"^jobs:\s*$", line):
                in_jobs = True
                continue
            if not in_jobs:
                continue
            m = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
            if m:
                if cur_job is not None:
                    job_blocks[cur_job] = "\n".join(cur_lines)
                cur_job = m.group(1)
                cur_lines = []
            elif cur_job is not None:
                cur_lines.append(line)
        if cur_job is not None:
            job_blocks[cur_job] = "\n".join(cur_lines)

        job_to_key = {
            "station-host": "host_unit",
            # (host_upkeep's Node suites run in station-host-sessions, under the same key as station-host-upkeep)
            "station-host-sessions": "host_upkeep",
            "station-host-e2e": "host_e2e",
            "station-host-token": "host_token",
            "station-host-engines": "host_engines",
            "station-host-rows-parity": "host_engines",
        }
        path_re = re.compile(
            r"(?:pion/station-host/(?:tests|host_upkeep/tests)/[A-Za-z0-9_./-]+\.(?:test\.ts|mjs)"
            r"|station/(?:test|side)/[A-Za-z0-9_./-]+\.(?:test\.ts|ts))"
        )
        manifest = "pion/station-host/tests/ci-tap-suites"
        for ext in (".json", ".mjs"):
            plan = planner.plan_paths([manifest + ext])
            self.assertEqual(
                {key for key, enabled in plan.items() if enabled},
                {"host_unit", "host_e2e", "host_token", "host_engines"},
                manifest + ext,
            )
        suites = json.loads((REPO_ROOT / (manifest + ".json")).read_text(encoding="utf-8"))
        used = set()
        for job_name, expected_key in job_to_key.items():
            block = job_blocks[job_name]
            # Strip YAML comments before scanning referenced test files.
            code_lines = [ln.split("#", 1)[0] for ln in block.splitlines()]
            code = "\n".join(code_lines)
            found = set(path_re.findall(code))
            # Expand the suite references in this job, including the matrix and the engine loops.
            names = re.findall(r"load_suite ([\w-]+:[\w-]+)", code)
            if 'load_suite "e2e:$SHARD"' in code:
                names.extend("e2e:" + shard for shard in re.findall(r"- shard: (\S+)", code)
                             if not shard.startswith("blackbox-"))
            if 'node "$helper" list engines: > "$RUNNER_TEMP/engines"' in code:
                names.extend(name for name in suites if name.startswith("engines:"))
            for name in names:
                found.update(suites[name]["files"])
            used.update(names)
            self.assertTrue(found, f"expected referenced test files in {job_name}")
            for ref in sorted(found):
                if ref == "station/test/setup-env.mjs":
                    continue
                res = planner.plan_paths([ref])
                self.assertTrue(
                    res[expected_key],
                    f"{job_name} runs {ref!r}, but planner did not enable {expected_key}: {res}",
                )

        self.assertEqual(used, set(suites))

        # Every file in scripts/pion-station-e2e-gate.mjs SUITES must enable host_portable_x64.
        gate_text = (REPO_ROOT / "scripts/pion-station-e2e-gate.mjs").read_text(encoding="utf-8")
        suites_block = gate_text.split("export const SUITES", 1)[1].split("export const QUARANTINED_SUITES", 1)[0]
        gate_files = re.findall(r'file:\s*"([^"]+)"', suites_block)
        self.assertGreaterEqual(len(gate_files), 4)
        for gf in gate_files:
            res = planner.plan_paths([gf])
            self.assertTrue(
                res["host_portable_x64"],
                f"pion-station-e2e-gate.mjs SUITES runs {gf!r}, but planner did not enable host_portable_x64: {res}",
            )

    def test_host_sessions_unit_test_triggers_host_unit_and_pipeline_gate_shard(self) -> None:
        import os
        import subprocess

        # Editing only a host_sessions unit test must enable host_unit (not host_engines).
        res = planner.plan_paths(["pion/station-host/host_sessions/src/waiting_timers_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["host_engines"])

        # Every host_unit-triggering path (including i18n, codecgen, and mb-harness) must enable
        # station_host_sessions=true in scripts/plan.sh so pipeline.yml never skips host_sessions.
        for path in (
            "pion/station-host/host_sessions/src/waiting_timers_test.pion",
            "client/i18n/catalog/zh/station.json",
            "pion/tools/codecgen/pion.toml",
            "station/test/mb-harness.ts",
        ):
            self.assertTrue(planner.plan_paths([path])["host_unit"], f"expected host_unit for {path}")
            out = subprocess.check_output(
                ["bash", "scripts/plan.sh"],
                cwd=REPO_ROOT,
                input=f"{path}\n",
                text=True,
                env={**os.environ, "GITHUB_REF": "refs/pull/1/merge", "GITHUB_EVENT_NAME": "pull_request"},
            )
            self.assertIn("station_host_sessions=true", out.splitlines(), f"plan.sh missed {path}")

        # Pipeline only repeats host_sessions tests on main workflow_dispatch, not main push.
        for path in ("station/native/launcher/src/main.rs", "scripts/check.sh"):
            self.assertTrue(planner.plan_paths([path], force_all=True)["host_unit"], f"expected all host_unit for {path}")
            for event, expected in (("push", "false"), ("workflow_dispatch", "true")):
                out = subprocess.check_output(
                    ["bash", "scripts/plan.sh"],
                    cwd=REPO_ROOT,
                    input=f"{path}\n",
                    text=True,
                    env={**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": event},
                )
                self.assertIn(f"station_host_sessions={expected}", out.splitlines(), f"main {event}: {path}")

        # pion-station-main.yml's station-host must gate on host_unit (never host_engines) and exclude host_sessions,
        # pion-station-main.yml's station-host-sessions runs hub_rig and station-host-upkeep the host_mesh/host_connects
        # unit tests: Linux host_sessions unit tests are pipeline.yml's gate-blocking station-host-sessions' alone.
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        m = re.search(r"^  station-host:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf_text, re.M)
        self.assertIsNotNone(m, "pion-station-main.yml must define station-host")
        sh_block = m.group(1)
        self.assertIn("needs.pion-main-unit.outputs.host_unit == 'true'", sh_block)
        self.assertNotIn("needs.pion-main-unit.outputs.host_engines == 'true'", sh_block)
        self.assertIn(
            "pionc test --json --exclude host_sessions --exclude host_mesh --exclude host_upkeep --exclude host_connects pion/station-host",
            sh_block,
        )

        m_upkeep = re.search(r"^  station-host-upkeep:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf_text, re.M)
        self.assertIsNotNone(m_upkeep, "pion-station-main.yml must define station-host-upkeep")
        upkeep_block = m_upkeep.group(1)
        self.assertIn("needs.pion-main-unit.outputs.host_upkeep == 'true'", upkeep_block)
        self.assertIn(
            "pionc test --json --package host_upkeep pion/station-host",
            upkeep_block,
        )
        self.assertIn("pionc test --json --package host_connects pion/station-host", upkeep_block)
        self.assertNotIn("--package host_mesh", upkeep_block)

        m_sched = re.search(r"^  station-host-sessions:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf_text, re.M)
        self.assertIsNotNone(m_sched, "pion-station-main.yml must define station-host-sessions")
        sched_block = m_sched.group(1)
        self.assertIn("needs.pion-main-unit.outputs.host_upkeep == 'true'", sched_block)
        self.assertIn("pionc test --json --package host_mesh pion/station-host", sched_block)
        self.assertNotIn("--package host_connects", sched_block)
        self.assertIn("pion/station-host/tests/hub_rig", sched_block)
        self.assertNotIn("--package host_sessions", sched_block)
        self.assertNotIn("github.event_name == 'schedule'", sched_block)
        self.assertNotIn("needs.pion-main-unit.outputs.host_unit == 'true'", sched_block)

        pipe_text = (REPO_ROOT / ".github/workflows/pipeline.yml").read_text(encoding="utf-8")
        m_sess = re.search(r"^  station-host-sessions:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", pipe_text, re.M)
        self.assertIsNotNone(m_sess, "pipeline.yml must define gate-blocking station-host-sessions")
        sess_block = m_sess.group(1)
        self.assertIn("needs.plan.outputs.station_host_sessions == 'true'", sess_block)
        self.assertIn("pionc test --json --package host_sessions pion/station-host", sess_block)

        m_gate = re.search(r"^  gate:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", pipe_text, re.M)
        self.assertIsNotNone(m_gate, "pipeline.yml must define gate")
        gate_block = m_gate.group(1)
        self.assertIn("station-host-sessions", gate_block)
        self.assertIn("STATION_HOST_SESSIONS_REQUIRED", gate_block)

    def test_l4es_linux_runner_routing_and_sqlite_guard(self) -> None:
        """All Linux jobs in pion-station-main.yml support optional L4ES runner routing with
        ubuntu-24.04 fallback, every job is explicitly classified, no routed job depends on JDK/Android SDK,
        and all station-host building jobs invoke ./.github/actions/ensure-sqlite-dev."""
        expected_expr = (
            "${{ github.event_name != 'pull_request' "
            "&& github.repository == 'AFK-surf/monoid' "
            "&& (vars.L4ES_PION_STATION_RUNNER || vars.L4ES_LINUX_RUNNER) != '' "
            "&& (vars.L4ES_PION_STATION_RUNNER || vars.L4ES_LINUX_RUNNER) != 'off' "
            "&& (vars.L4ES_PION_STATION_RUNNER || vars.L4ES_LINUX_RUNNER) || 'ubuntu-24.04' }}"
        )
        wf_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        jobs_match = re.search(r"^jobs:\n([\s\S]*)$", wf_text, re.M)
        self.assertIsNotNone(jobs_match, "pion-station-main.yml missing top-level jobs section")
        job_blocks = dict(
            re.findall(r"^  ([a-z0-9_-]+):\n([\s\S]*?)(?=^  [a-z0-9_-]+:|\Z)", jobs_match.group(1), re.M)
        )
        routed_linux = {
            "station-host", "station-host-sessions", "station-host-portable",
            "station-host-e2e", "station-host-token", "station-host-upkeep",
            "station-host-engines", "station-host-rows-parity", "pion-main-unit", "wait-shell",
            "launcher-guards-and-harness",
        }
        non_linux = {
            "c-sys-shims-macos": "macos-26",
            "c-sys-shims-windows": "windows-latest",
        }
        self.assertEqual(
            set(job_blocks.keys()),
            routed_linux | set(non_linux.keys()),
            "every job in pion-station-main.yml must be classified as routed_linux or non_linux",
        )
        sqlite_jobs = {
            "station-host", "station-host-sessions", "station-host-e2e",
            "station-host-token", "station-host-upkeep", "station-host-engines",
            "station-host-rows-parity",
        }
        forbidden_minimal_image_tokens = ("JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "javac")
        for name, expected_runner in non_linux.items():
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", job_blocks[name], re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), expected_runner, f"{name} must stay on {expected_runner}")
        for name in routed_linux:
            body = job_blocks[name]
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", body, re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), expected_expr, f"{name} missing L4ES runner routing")
            for tok in forbidden_minimal_image_tokens:
                self.assertNotIn(
                    tok,
                    body,
                    f"routed minimal-image job {name} must not depend on {tok}",
                )
            if name in sqlite_jobs:
                self.assertIn(
                    "uses: ./.github/actions/ensure-sqlite-dev",
                    body,
                    f"{name} missing minimal-runner ensure-sqlite-dev action",
                )
        sqlite_action = (REPO_ROOT / ".github/actions/ensure-sqlite-dev/action.yml").read_text(encoding="utf-8")
        self.assertIn("/usr/include/sqlite3.h", sqlite_action)
        self.assertIn("libsqlite3-dev", sqlite_action)

    def test_launcher_install_guards_e2e_single_path_plans_host_unit(self) -> None:
        plan = planner.plan_paths(
            ["pion/station-host/tests/e2e/launcher-install-guards-parity.test.ts"],
        )
        self.assertTrue(plan["host_unit"], "editing launcher-install-guards-parity.test.ts alone must schedule host_unit")
        self.assertFalse(plan["host_e2e"], "launcher-install-guards-parity.test.ts runs in station-host, not station-host-e2e")

    def test_shared_lock_and_refusal_fixture_single_file_plans(self) -> None:
        lock_plan = planner.plan_paths(["shared/lock.ts"])
        self.assertTrue(lock_plan["main_unit"])
        self.assertFalse(lock_plan["host_e2e"])
        fixture_plan = planner.plan_paths(["station/test/fixtures/refusal-routes.json"])
        self.assertTrue(fixture_plan["host_e2e"])
        self.assertFalse(fixture_plan["main_unit"])

    def test_rows_parity_workflow_trigger_to_job_selection(self) -> None:
        wf = (REPO_ROOT / ".github/workflows/pion-station-main.yml").read_text(encoding="utf-8")
        m = re.search(r"(?ms)^on:\n  push:\n    branches:[^\n]*\n    paths:\n(.*?)\n  schedule:", wf)
        self.assertIsNotNone(m, "missing on.push.paths block in pion-station-main.yml")
        patterns = [
            line.strip().removeprefix("- ").strip().strip('"').strip("'")
            for line in m.group(1).splitlines()
            if line.strip().startswith("- ")
        ]

        def matches_workflow(path: str) -> bool:
            for pat in patterns:
                if pat.endswith("/**"):
                    if path.startswith(pat[:-3] + "/"):
                        return True
                elif path == pat:
                    return True
            return False

        for p in (
            "pion/station-host/host_sessions/src/pending_turns.pion",
            "pion/station-host/tests/e2e/rows-parity.test.ts",
            "pion/station-host/tests/e2e/rows-parity-handover.test.ts",
            "pion/station-host/tests/e2e/rows-parity-baseline.json",
        ):
            self.assertTrue(matches_workflow(p), f"{p} must match pion-station-main.yml on.push.paths")
            self.assertTrue(planner.plan_paths([p])["host_engines"], f"{p} must schedule host_engines / rows-parity")
        # Documented #10484 boundary: Node-only station/src/** edits do not trigger pion-station-main.yml alone,
        # while companion station/src/** edits alongside a trigger path still enable host_engines.
        self.assertFalse(matches_workflow("station/src/sessions/hub.ts"))
        self.assertTrue(planner.plan_paths(["station/src/sessions/hub.ts"])["host_engines"])


def _station_api_jobs(*skipped: str) -> list[dict]:
    jobs: list[dict] = []
    # pion-main-unit always runs; main_unit and c_shims gate steps inside it.
    pmu_steps = [
        {"name": planner.PLAN_STEP, "conclusion": "success"},
        {"name": planner.MAIN_UNIT_STEP, "conclusion": "skipped" if "main_unit" in skipped else "success"},
        {"name": planner.C_SHIMS_LINUX_STEP, "conclusion": "skipped" if "c_shims" in skipped else "success"},
    ]
    jobs.append({"name": "pion-main-unit", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": pmu_steps})
    # launcher-guards-and-harness
    lgh_steps = [
        {"name": planner.HARNESS_GATE_STEP, "conclusion": "skipped" if "test_harness" in skipped else "success"},
        {"name": planner.HARNESS_RUN_STEP, "conclusion": "success"},
    ]
    jobs.append({"name": "launcher-guards-and-harness", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": lgh_steps})
    # c-sys-shims-{macos,windows}
    for name in ("c-sys-shims-macos", "c-sys-shims-windows"):
        is_skip = "c_shims" in skipped
        jobs.append({
            "name": name, "status": "completed", "conclusion": "skipped" if is_skip else "success",
            "run_attempt": 1, "steps": [] if is_skip else [{"name": "Run", "conclusion": "success"}],
        })
    # station-host-portable (dynamic matrix — real GitHub API skipped placeholder includes expression name)
    x64_skip = "host_portable_x64" in skipped
    arm_skip = "host_portable_arm64" in skipped
    if x64_skip and arm_skip:
        jobs.append({"name": "station-host-portable (${{ matrix.target }})", "status": "completed", "conclusion": "skipped", "run_attempt": 1, "steps": []})
    else:
        if not x64_skip:
            jobs.append({"name": "station-host-portable (linux-x64)", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": [{"name": "Build", "conclusion": "success"}]})
        if not arm_skip:
            jobs.append({"name": "station-host-portable (linux-arm64)", "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": [{"name": "Build", "conclusion": "success"}]})
    # station-host-e2e (static matrix — real GitHub API skipped placeholder includes expression name)
    if "host_e2e" in skipped:
        jobs.append({"name": "station-host-e2e (${{ matrix.shard }})", "status": "completed", "conclusion": "skipped", "run_attempt": 1, "steps": []})
    else:
        for run_name in planner.GROUP_RUNS["host_e2e"]:
            jobs.append({"name": run_name, "status": "completed", "conclusion": "success", "run_attempt": 1, "steps": [{"name": "Run", "conclusion": "success"}]})
    # Remaining single-job groups
    for g in ("host_unit", "host_upkeep", "host_token", "host_engines"):
        is_skip = g in skipped
        for run_name in planner.GROUP_RUNS[g]:
            jobs.append({
                "name": run_name, "status": "completed", "conclusion": "skipped" if is_skip else "success",
                "run_attempt": 1, "steps": [] if is_skip else [{"name": "Run", "conclusion": "success"}],
            })
    return jobs


class TestStationMainPushAndSchedule(unittest.TestCase):
    def setUp(self) -> None:
        self._old_git_env = {k: os.environ.pop(k) for k in list(os.environ) if k.startswith("GIT_")}
        os.environ["GIT_CONFIG_GLOBAL"] = os.devnull
        os.environ["GIT_CONFIG_NOSYSTEM"] = "1"
        self.tmp = tempfile.mkdtemp(prefix="pion-station-main-plan-")
        self.addCleanup(subprocess.run, ["rm", "-rf", self.tmp])
        self.addCleanup(self._restore_git_env)
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "user.name", "Test")
        self.shas = [
            self.commit("docs/a.md"),
            self.commit("pion/station-host/host_vault/src/vault_test.pion"),
            self.commit("pion/station-test-harness/packages/station_test_harness/src/main.pion"),
        ]

    def _restore_git_env(self) -> None:
        for k in list(os.environ):
            if k.startswith("GIT_"):
                del os.environ[k]
        os.environ.update(self._old_git_env)

    def git(self, *args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=self.tmp).decode().strip()

    def commit(self, path: str) -> str:
        full = os.path.join(self.tmp, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "a", encoding="utf-8") as fh:
            fh.write(f"# {path}\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", path)
        return self.git("rev-parse", "HEAD")

    def base(self, sha: str, **kw) -> dict:
        r = {
            "id": 50, "run_number": 50, "event": "push", "head_branch": "main",
            "status": "completed", "conclusion": "success", "path": planner.WORKFLOW,
            "head_sha": sha, "run_attempt": 1, "head_repository": {"full_name": "o/r"},
        }
        r.update(kw)
        return r

    def run_main(self, runs, jobs=None, attempt="1", sha=None, fail=None, pr_runs=None, pr_trees=None):
        jobs = _station_api_jobs() if jobs is None else jobs
        pr_runs = [] if pr_runs is None else pr_runs
        pr_trees = {} if pr_trees is None else pr_trees

        def gh(api, path, token, deadline):
            if fail:
                raise fail
            if "/git/commits/" in path:
                csha = path.rsplit("/", 1)[-1]
                tsha = pr_trees.get(csha)
                return {"tree": {"sha": tsha}} if tsha else {}
            if "event=pull_request" in path:
                return {"workflow_runs": pr_runs}
            if "/jobs?" in path:
                rid = int(path.split("/")[-2])
                rows = jobs[rid] if isinstance(jobs, dict) else jobs
                return {"total_count": len(rows), "jobs": rows}
            return {"workflow_runs": runs}

        env = {
            "GITHUB_RUN_ATTEMPT": attempt, "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t",
            "GITHUB_RUN_ID": "100", "GITHUB_RUN_NUMBER": "100",
            "GITHUB_SHA": sha or self.git("rev-parse", "HEAD"),
        }
        old_env, old_gh, old_cwd = dict(os.environ), planner._gh, os.getcwd()
        logs: list[str] = []
        try:
            os.environ.update(env)
            planner._gh = gh
            os.chdir(self.tmp)
            try:
                res = planner.main_push(logs.append)
            except Exception as e:
                logs.append(repr(e))
                res = {k: True for k in planner.ALL_BOOL_KEYS}
        finally:
            os.chdir(old_cwd)
            planner._gh = old_gh
            os.environ.clear()
            os.environ.update(old_env)
        return {k for k, v in res.items() if v}, logs

    def test_planned_skip_matches_real_github_matrix_names(self) -> None:
        skipped_jobs = _station_api_jobs("host_portable_x64", "host_portable_arm64", "host_e2e")
        self.assertTrue(planner._planned_skip("host_portable_x64", skipped_jobs))
        self.assertTrue(planner._planned_skip("host_portable_arm64", skipped_jobs))
        self.assertTrue(planner._planned_skip("host_e2e", skipped_jobs))

    def test_main_reuses_same_repo_pr_tree_evidence(self) -> None:
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        pr_sha = "d" * 40
        pr_run = self.base(pr_sha, id=90, run_number=90, event="pull_request", head_branch="feat/x")
        # 1. All green same-repo PR at exact same tree skips everything.
        got, logs = self.run_main([], jobs={90: _station_api_jobs()}, pr_runs=[pr_run], pr_trees={pr_sha: head_tree})
        self.assertEqual(got, set(), logs)

        # 2. Partial PR (test_harness ran & passed, others skipped with real API matrix names) + green main baseline at shas[1]:
        # shas[1]->shas[2] only changed station-test-harness, which passed in PR 90 -> skips everything!
        pr_partial = _station_api_jobs("c_shims", "main_unit", "host_unit", "host_upkeep", "host_portable_x64",
                                       "host_portable_arm64", "host_e2e", "host_token", "host_engines")
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 90: pr_partial},
            pr_runs=[pr_run],
            pr_trees={pr_sha: head_tree},
        )
        self.assertEqual(got, set(), logs)

        # 3. Failed job in PR at same tree forces that group to run.
        pr_fail = _station_api_jobs()
        for j in pr_fail:
            if j["name"] == "station-host-token":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 90: pr_fail},
            pr_runs=[pr_run],
            pr_trees={pr_sha: head_tree},
        )
        self.assertEqual(got, {"host_token"}, logs)

        # 4. Fork PR is ignored and falls back to main baseline diff.
        fork_pr = dict(pr_run, head_repository={"full_name": "fork/r"})
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _station_api_jobs(), 90: _station_api_jobs()},
            pr_runs=[fork_pr],
            pr_trees={pr_sha: head_tree},
        )
        self.assertEqual(got, {"test_harness"}, logs)

    def test_main_baseline_diff_and_fail_open(self) -> None:
        # shas[1] -> shas[2] touched only station-test-harness: only test_harness runs.
        got, logs = self.run_main([self.base(self.shas[1])])
        self.assertEqual(got, {"test_harness"}, logs)

        # Fail-open on API error, repeat attempt, non-ancestor, or missing baseline.
        all_keys = set(planner.ALL_BOOL_KEYS)
        for label, kw in (
            ("api fail", dict(runs=[self.base(self.shas[1])], fail=TimeoutError("timeout"))),
            ("attempt 2", dict(runs=[self.base(self.shas[1])], attempt="2")),
            ("baseline attempt 2", dict(runs=[self.base(self.shas[1], run_attempt=2)])),
            ("no baseline", dict(runs=[])),
            ("non-ancestor", dict(runs=[self.base("f" * 40)])),
            ("sha mismatch", dict(runs=[self.base(self.shas[1])], sha="e" * 40)),
        ):
            got, logs = self.run_main(**kw)
            self.assertEqual(got, all_keys, f"{label}: {logs}")

    def test_schedule_lazy_skip_and_warm(self) -> None:
        head = self.git("rev-parse", "HEAD")
        now_epoch = 1800000000.0
        fresh_ts = "2027-01-14T00:00:00Z"
        stale_ts = "2027-01-01T00:00:00Z"

        def run_sched(runs, jobs_by_id=None, sha=None, fail=None):
            jobs_by_id = {} if jobs_by_id is None else jobs_by_id

            def gh(api, path, token, deadline):
                if fail:
                    raise fail
                if "/jobs?" in path:
                    rid = int(path.split("/")[-2])
                    rows = jobs_by_id[rid]
                    return {"total_count": len(rows), "jobs": rows}
                return {"workflow_runs": runs}

            env = {"GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t", "GITHUB_RUN_ID": "200", "GITHUB_SHA": sha or head}
            old_env, old_gh, old_cwd = dict(os.environ), planner._gh, os.getcwd()
            logs: list[str] = []
            try:
                os.environ.update(env)
                planner._gh = gh
                os.chdir(self.tmp)
                try:
                    res = planner.schedule_plan(logs.append, now_epoch=now_epoch)
                except Exception as e:
                    logs.append(repr(e))
                    res = {k: True for k in planner.ALL_BOOL_KEYS}
            finally:
                os.chdir(old_cwd)
                planner._gh = old_gh
                os.environ.clear()
                os.environ.update(old_env)
            return {k for k, v in res.items() if v}, logs

        # Fresh full-pass push or schedule at HEAD -> skip all.
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, updated_at=fresh_ts)], {150: _station_api_jobs()})[0],
            set(),
        )
        self.assertEqual(
            run_sched([self.base(head, id=151, run_number=151, event="schedule", updated_at=fresh_ts)], {151: _station_api_jobs()})[0],
            set(),
        )
        # Push at HEAD that skipped work groups does NOT count as full-pass -> runs all!
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, updated_at=fresh_ts)], {150: _station_api_jobs("host_e2e")})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        # Stale (> 5 days) or older SHA or failed or API error -> runs all!
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, updated_at=stale_ts)], {150: _station_api_jobs()})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        self.assertEqual(
            run_sched([self.base(self.shas[0], id=150, run_number=150, updated_at=fresh_ts)], {150: _station_api_jobs()})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        self.assertEqual(
            run_sched([self.base(head, id=150, run_number=150, conclusion="failure", updated_at=fresh_ts)], {150: _station_api_jobs()})[0],
            set(planner.ALL_BOOL_KEYS),
        )
        self.assertEqual(run_sched([], fail=TimeoutError("api down"))[0], set(planner.ALL_BOOL_KEYS))


if __name__ == "__main__":
    unittest.main()
