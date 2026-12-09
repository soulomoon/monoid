#!/usr/bin/env python3
"""Unit tests for pion/station-main/scripts/ci_plan_pion_station_main.py."""
from __future__ import annotations

import pathlib
import re
import unittest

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

    def test_main_mode_scopes_c_shims_only(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_sessions/src/app.pion"], main_mode=True)
        self.assertFalse(res["c_shims"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res[k], k)

        res_shim = planner.plan_paths(["pion/station-main/packages/station_sys/native/station_sys.c"], main_mode=True)
        self.assertTrue(res_shim["c_shims"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res_shim[k], k)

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
        # launcher-and-guards runs independently in ~18s using prebuilt launcher.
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

    def test_docs_and_unrelated_paths_are_noops(self) -> None:
        res = planner.plan_paths(["pion/station-host/AGENTS.md", "docs/development.md"])
        self.assertFalse(any(res.values()))

    def test_workflow_file_enables_everything(self) -> None:
        res = planner.plan_paths([".github/workflows/pion-station-main.yml"])
        self.assertTrue(all(res.values()))

    def test_every_workflow_push_path_is_accounted_for(self) -> None:
        # Guard-only paths intentionally run only launcher-and-guards.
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
            "station-host-upkeep": "host_upkeep",
            "station-host-e2e": "host_e2e",
            "station-host-token": "host_token",
            "station-host-engines": "host_engines",
        }
        path_re = re.compile(
            r"(?:pion/station-host/(?:tests|host_upkeep/tests)/[A-Za-z0-9_./-]+\.(?:test\.ts|mjs)"
            r"|station/(?:test|side)/[A-Za-z0-9_./-]+\.(?:test\.ts|ts))"
        )
        for job_name, expected_key in job_to_key.items():
            block = job_blocks[job_name]
            # Strip YAML comments before scanning referenced test files.
            code_lines = [ln.split("#", 1)[0] for ln in block.splitlines()]
            found = sorted(set(path_re.findall("\n".join(code_lines))))
            self.assertTrue(found, f"expected referenced test files in {job_name}")
            for ref in found:
                if ref == "station/test/setup-env.mjs":
                    continue
                res = planner.plan_paths([ref])
                self.assertTrue(
                    res[expected_key],
                    f"{job_name} runs {ref!r}, but planner did not enable {expected_key}: {res}",
                )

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
            )
            self.assertIn("station_host_sessions=true", out.splitlines(), f"plan.sh missed {path}")

        # On push to refs/heads/main, --main enables host_unit=true for any path; plan.sh must match.
        import os

        main_env = {**os.environ, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "push"}
        for path in ("station/native/launcher/src/main.rs", "scripts/check.sh"):
            self.assertTrue(planner.plan_paths([path], main_mode=True)["host_unit"], f"expected main host_unit for {path}")
            out = subprocess.check_output(
                ["bash", "scripts/plan.sh"],
                cwd=REPO_ROOT,
                input=f"{path}\n",
                text=True,
                env=main_env,
            )
            self.assertIn("station_host_sessions=true", out.splitlines(), f"main push plan.sh missed {path}")

        # pion-station-main.yml's station-host must gate on host_unit (never host_engines) and exclude host_sessions,
        # and pion-station-main.yml's station-host-sessions must cover schedule/workflow_dispatch runs.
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

        m_sched = re.search(r"^  station-host-sessions:\n([\s\S]*?)(?=^  [a-zA-Z0-9_-]+:|\Z)", wf_text, re.M)
        self.assertIsNotNone(m_sched, "pion-station-main.yml must define station-host-sessions")
        sched_block = m_sched.group(1)
        self.assertIn("needs.pion-main-unit.outputs.host_upkeep == 'true'", sched_block)
        self.assertIn("pionc test --json --package host_mesh --package host_connects pion/station-host", sched_block)
        self.assertIn("pion/station-host/tests/hub_rig", sched_block)
        self.assertIn("github.event_name == 'schedule'", sched_block)
        self.assertIn("github.event_name == 'workflow_dispatch'", sched_block)
        self.assertIn("needs.pion-main-unit.outputs.host_unit == 'true'", sched_block)
        self.assertIn("pionc test --json --package host_sessions pion/station-host", sched_block)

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
            "${{ github.repository == 'AFK-surf/monoid' "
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
            "station-host-engines", "pion-main-unit", "wait-shell",
            "station-test-harness", "launcher-and-guards",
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


if __name__ == "__main__":
    unittest.main()
