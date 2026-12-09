#!/usr/bin/env python3
"""Unit tests for `pion/app/scripts/ci_plan_pion_ui.py`."""
from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ci_plan_pion_ui import ALL_KEYS, plan_paths

PLANNER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ci_plan_pion_ui.py")
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
WORKFLOW_PATH = os.path.join(REPO_ROOT, ".github", "workflows", "pion-ui.yml")


def load_workflow_push_paths() -> list[str]:
    workflow_paths: list[str] = []
    in_paths = False
    with open(WORKFLOW_PATH, encoding="utf-8") as fh:
        for line in fh:
            if line.strip() == "paths:":
                in_paths = True
                continue
            if in_paths:
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if stripped.startswith("- "):
                    workflow_paths.append(stripped[2:].strip().strip('"').strip("'"))
                else:
                    break
    return workflow_paths


def path_matches_glob(path: str, pattern: str) -> bool:
    if pattern.endswith("/**"):
        prefix = pattern[:-3]
        return path.startswith(prefix + "/")
    regex = "^" + re.escape(pattern).replace(r"\*\*", ".*").replace(r"\*", "[^/]*") + "$"
    return re.match(regex, path) is not None


def workflow_triggers_for(path: str, patterns: list[str]) -> bool:
    return any(path_matches_glob(path, pat) for pat in patterns)


class PlanPionUiTest(unittest.TestCase):
    def test_force_all(self) -> None:
        self.assertEqual(plan_paths([], force_all=True), {k: True for k in ALL_KEYS})

    def test_unrelated_station_branch_skips_everything(self) -> None:
        res = plan_paths([
            "pion/station-host/host_mesh/src/member.pion",
            "station/src/hub.ts",
            ".github/workflows/pion-station-main.yml",
        ])
        self.assertEqual(res, {k: False for k in ALL_KEYS})

    def test_wasm_vm_outside_its_package_runs_nothing_here(self) -> None:
        # (its spec runner, benches and fixtures are pion-wasm-vm.yml's; the app links pion-packages' wasm_vm)
        res = plan_paths([
            "pion/wasm_vm/packages/wasm_spec/src/spec.pion",
            "pion/wasm_vm/bench/runner/src/main.pion",
            "pion/wasm_vm/tests/spec/SOURCES.md",
            "pion/wasm_vm/pion.toml",
            "pion/wasm_vm/AGENTS.md",
        ])
        self.assertEqual(res, {k: False for k in ALL_KEYS})

    def test_sched_runs_client_core_test_alone(self) -> None:
        for p in (
            "pion/sched/packages/sched_core/src/decide.pion",
            "pion/sched/vectors/conformance.json",
            "pion/sched/packages/sched_plugin/src/runtime.pion",
            "pion/plugin_sdk/examples/sched_vn_affinity/manifest.json",
        ):
            res = plan_paths([p])
            self.assertEqual(res, {k: k == "client_core_test" for k in ALL_KEYS})

    def test_client_core_skips_ui_suites_and_ui_win(self) -> None:
        for p in (
            "pion/client-core/packages/sync/src/client.pion",
            "pion/base/packages/wire/src/lib.pion",
            "pion/rules/packages/lock/src/lib.pion",
        ):
            res = plan_paths([p])
            self.assertEqual(
                res,
                {
                    "ui_check": True,
                    "ui_suites": False,
                    "host": True,
                    "host_win": True,
                    "ui_win": False,
                    "client_core_test": True,
                    "client_core_contract": True,
                },
                msg=p,
            )

    def test_plugin_protocol_and_registry_run_the_app_suites_too(self) -> None:
        # (settings links them for a plugin ask's card, whatever the core)
        for p in (
            "pion/plugin_sdk/packages/plugin_proto/src/hooks.pion",
            "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
        ):
            self.assertEqual(plan_paths([p]), {k: True for k in ALL_KEYS}, msg=p)

    def test_pure_ui_app_skips_client_core_jobs(self) -> None:
        for p in (
            "pion/ui/packages/sf/src/button.pion",
            "pion/app/packages/sfapp/src/home.pion",
        ):
            res = plan_paths([p])
            self.assertEqual(
                res,
                {
                    "ui_check": True,
                    "ui_suites": True,
                    "host": True,
                    "host_win": True,
                    "ui_win": True,
                    "client_core_test": False,
                    "client_core_contract": False,
                },
                msg=p,
            )

    def test_sf_assets_data_also_runs_client_core_test(self) -> None:
        res = plan_paths(["pion/ui/packages/sf_assets_data/src/math_glyphs.pion"])
        self.assertTrue(res["ui_suites"])
        self.assertTrue(res["client_core_test"])
        self.assertFalse(res["client_core_contract"])

    def test_contract_only_paths(self) -> None:
        patterns = load_workflow_push_paths()
        for p in (
            "cloud/src/auth.ts",
            "cloud/src/login.ts",
            "cloud/src/index.ts",
            "cloud/src/api.ts",
            "cloud/src/account.ts",
            "cloud/src/password.ts",
            "cloud/src/push.ts",
            "cloud/src/directory/types.ts",
            "station/src/api/oldest.ts",
            "station/src/api/runtime-compat.ts",
            "station/src/api/routes/events.ts",
            "station/src/read/runtime-view.ts",
            "station/src/agents/runtime.ts",
            "pion/station-host/host_sessions/src/runtime_compat.pion",
            "pion/station-host/host_sessions/src/plugins_door.pion",
            "pion/station-host/host_plugins/src/install.pion",
            "pion/station-host/host_plugins/src/asks.pion",
        ):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            res = plan_paths([p])
            expected = {k: (k == "client_core_contract") for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)

        # client/core-ts/src/station/oldest.ts is both under client/core-ts/src/** (parity) and a contract source.
        self.assertTrue(workflow_triggers_for("client/core-ts/src/station/oldest.ts", patterns))
        oldest_res = plan_paths(["client/core-ts/src/station/oldest.ts"])
        self.assertTrue(oldest_res["client_core_contract"])
        self.assertTrue(oldest_res["client_core_test"])
        self.assertFalse(oldest_res["ui_suites"])

    def test_direct_and_transitive_core_ts_and_i18n_inputs_run_client_core_test(self) -> None:
        patterns = load_workflow_push_paths()
        core_ts_inputs = (
            "client/core-ts/src/math-font.ts",
            "client/core-ts/src/mermaid-widths.ts",
            "client/core-ts/src/features.ts",
            "client/core-ts/src/picture-relay.ts",
            "client/core-ts/src/lang.zh.json",
            "client/core-ts/src/lang.en.json",
            "client/i18n/brand.ts",
            "client/i18n/catalog/zh/station.json",
        )
        for p in core_ts_inputs:
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            res = plan_paths([p])
            expected = {k: (k == "client_core_test") for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)

        # The TypeScript core's database layer the cross-core test writes and reads with (ts-account-db.mjs) runs both.
        for p in (
            "client/core-ts/src/db/schema.ts",
            "client/core-ts/src/db/kept-cache.ts",
            "client/core-ts/src/util.ts",
            "client/core-ts/src/titles.ts",
            "client/core-ts/src/whitespace.ts",
            "client/core-ts/src/work.ts",
            "client/core-ts/src/views/plugin-module.ts",
        ):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            res = plan_paths([p])
            self.assertTrue(res["client_core_test"], msg=p)
            self.assertTrue(res["client_core_contract"], msg=p)
            self.assertFalse(res["ui_suites"], msg=p)

        # station/usage-part.ts triggers both client_core_test and client_core_contract (under client/core-ts/src/station/).
        self.assertTrue(workflow_triggers_for("client/core-ts/src/station/usage-part.ts", patterns))
        usage_res = plan_paths(["client/core-ts/src/station/usage-part.ts"])
        self.assertTrue(usage_res["client_core_test"])
        self.assertTrue(usage_res["client_core_contract"])
        self.assertFalse(usage_res["ui_suites"])

        # Mixed UI + direct/transitive core-ts pushes must run both ui_suites and client_core_test.
        for p in (
            "client/core-ts/src/math-font.ts",
            "client/core-ts/src/mermaid-widths.ts",
            "client/core-ts/src/titles.ts",
            "client/core-ts/src/whitespace.ts",
            "client/core-ts/src/work.ts",
        ):
            mixed = plan_paths(["pion/app/web/app.js", p])
            self.assertTrue(mixed["ui_suites"], msg=p)
            self.assertTrue(mixed["client_core_test"], msg=p)

    def test_hermes_host_runs_hosts_and_contract_not_ui_suites(self) -> None:
        res = plan_paths(["client/hermes-host/core_api.h"])
        self.assertEqual(
            res,
            {
                "ui_check": True,
                "ui_suites": False,
                "host": True,
                "host_win": True,
                "ui_win": True,
                "client_core_test": False,
                "client_core_contract": True,
            },
        )

    def test_android_only_paths_run_host_gate_without_ui_or_windows(self) -> None:
        for p in (
            "pion/app/android/apk.lock",
            "pion/app/android/apk.json",
            "pion/app/android/app/src/main/java/dev/mbui/CoreHost.java",
            "pion/app/android/app/src/main/AndroidManifest.xml",
        ):
            res = plan_paths([p])
            self.assertEqual(res, {k: (k == "host") for k in ALL_KEYS}, msg=p)

        res_script = plan_paths(["pion/app/scripts/check-android-java.py"])
        self.assertEqual(res_script, {k: (k in ("ui_check", "host")) for k in ALL_KEYS})

        res_test = plan_paths(["pion/app/scripts/test_check_android_java.py"])
        self.assertEqual(res_test, {k: (k == "ui_check") for k in ALL_KEYS})

    def test_git_pruner_and_motion_weights_scoping(self) -> None:
        for p in (
            "pion/app/scripts/prune_pion_git_cache.py",
            "pion/app/scripts/test_prune_pion_git_cache.py",
        ):
            self.assertEqual(plan_paths([p]), {k: (k == "ui_check") for k in ALL_KEYS}, msg=p)

        for p in (
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/scripts/pages-motion-weights.json",
            "pion/app/scripts/replay-motion-weights.json",
        ):
            self.assertEqual(plan_paths([p]), {k: (k in ("ui_check", "ui_suites")) for k in ALL_KEYS}, msg=p)

    def test_win_warm_and_ps1(self) -> None:
        res_ps1 = plan_paths(["bin/stillfail.ps1"])
        self.assertEqual(res_ps1, {k: (k == "ui_check") for k in ALL_KEYS})

        res_test = plan_paths([".github/test_win_warm.py"])
        self.assertEqual(res_test, {k: (k == "ui_check") for k in ALL_KEYS})

        res_warm = plan_paths([".github/win-warm.py"])
        self.assertEqual(
            res_warm,
            {
                "ui_check": True,
                "ui_suites": False,
                "host": False,
                "host_win": True,
                "ui_win": True,
                "client_core_test": False,
                "client_core_contract": False,
            },
        )

    def test_toolchain_and_workflow_trigger_all(self) -> None:
        for p in (
            ".github/workflows/pion-ui.yml",
            "pion/app/TOOLCHAIN",
            "pion/app/TOOLCHAIN_SEED",
            "pion/app/scripts/check-toolchain.sh",
            "pion/app/scripts/ci_build_pion_toolchain.sh",
            "pion/app/scripts/ci_plan_pion_ui.py",
        ):
            self.assertEqual(plan_paths([p]), {k: True for k in ALL_KEYS}, msg=p)

    def test_mixed_app_and_core_ts_parity_input(self) -> None:
        res = plan_paths(["pion/app/packages/sfapp/src/home.pion", "client/core-ts/src/features.ts"])
        self.assertTrue(res["ui_suites"])
        self.assertTrue(res["client_core_test"])
        self.assertFalse(res["client_core_contract"])

    def test_every_workflow_push_path_is_covered(self) -> None:
        """Every path in `.github/workflows/pion-ui.yml` `on.push.paths` must enable at least one job."""
        self.assertTrue(os.path.isfile(WORKFLOW_PATH), f"missing {WORKFLOW_PATH}")
        workflow_paths = load_workflow_push_paths()
        self.assertGreaterEqual(len(workflow_paths), 18, f"parsed too few paths: {workflow_paths}")
        for pat in workflow_paths:
            sample = pat.replace("/**", "/sample.pion")
            res = plan_paths([sample])
            self.assertTrue(any(res.values()), msg=f"uncovered workflow trigger path: {pat} (sample={sample})")
        for required in (
            "cloud/src/account.ts",
            "cloud/src/password.ts",
            "cloud/src/push.ts",
            "client/core-ts/src/**",
            "client/i18n/**",
        ):
            self.assertIn(required, workflow_paths, msg=f"missing trigger path in pion-ui.yml: {required}")

    def test_real_git_diff_rename_and_non_ascii_with_nul(self) -> None:
        """`git diff --no-renames --name-only -z` + `--nul` must catch renamed contract files and non-ASCII paths."""
        with tempfile.TemporaryDirectory(prefix="pion-ui-plan-git-") as tmp:
            def git(*args: str) -> bytes:
                return subprocess.check_output(["git", *args], cwd=tmp)

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            os.makedirs(os.path.join(tmp, "cloud", "src"), exist_ok=True)
            with open(os.path.join(tmp, "cloud", "src", "auth.ts"), "w", encoding="utf-8") as f:
                f.write("export const validSecret = /^[a-z]+$/;\n")
            git("add", ".")
            git("commit", "-q", "-m", "base")
            base_sha = git("rev-parse", "HEAD").decode().strip()

            # Rename cloud/src/auth.ts -> docs/moved.ts AND add non-ASCII pion/app/界面.pion
            os.makedirs(os.path.join(tmp, "docs"), exist_ok=True)
            git("mv", "cloud/src/auth.ts", "docs/moved.ts")
            os.makedirs(os.path.join(tmp, "pion", "app"), exist_ok=True)
            with open(os.path.join(tmp, "pion", "app", "界面.pion"), "w", encoding="utf-8") as f:
                f.write("fn main() {}\n")
            git("add", ".")
            git("commit", "-q", "-m", "rename and non-ascii")

            raw_diff = git("diff", "--no-renames", "--name-only", "-z", base_sha, "HEAD")
            proc = subprocess.run(
                [sys.executable, PLANNER_SCRIPT, "--nul"],
                input=raw_diff,
                capture_output=True,
                check=True,
            )
            parsed = dict(line.split("=", 1) for line in proc.stdout.decode("utf-8").splitlines() if "=" in line)
            self.assertEqual(parsed["client_core_contract"], "true", f"rename missed contract: {parsed}")
            self.assertEqual(parsed["ui_check"], "true", f"non-ASCII path missed ui_check: {parsed}")
            self.assertEqual(parsed["ui_suites"], "true", f"non-ASCII path missed ui_suites: {parsed}")
            self.assertEqual(parsed["client_core_test"], "false", f"unexpected client_core_test: {parsed}")

    def test_l4es_linux_runner_routing_guards(self) -> None:
        """Pure-Pion Linux jobs support optional L4ES runner routing with ubuntu-24.04 fallback;
        JDK/Android-SDK jobs stay pinned to ubuntu-24.04; every workflow job is explicitly classified."""
        expected_expr = (
            "${{ github.repository == 'AFK-surf/monoid' "
            "&& (vars.L4ES_PION_UI_RUNNER || vars.L4ES_LINUX_RUNNER) != '' "
            "&& (vars.L4ES_PION_UI_RUNNER || vars.L4ES_LINUX_RUNNER) != 'off' "
            "&& (vars.L4ES_PION_UI_RUNNER || vars.L4ES_LINUX_RUNNER) || 'ubuntu-24.04' }}"
        )
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            wf_text = fh.read()
        jobs_match = re.search(r"^jobs:\n([\s\S]*)$", wf_text, re.M)
        self.assertIsNotNone(jobs_match, "pion-ui.yml missing top-level jobs section")
        job_blocks = dict(
            re.findall(r"^  ([a-z0-9_-]+):\n([\s\S]*?)(?=^  [a-z0-9_-]+:|\Z)", jobs_match.group(1), re.M)
        )
        routed = {
            "plan", "pion-app-sfpages", "pion-app-web-build", "pion-app-pages-test",
            "pion-app-sfapp-smoke", "pion-app-ui-motion", "pion-app-pages-motion",
            "pion-app-replay-motion", "pion-app-realsize", "pion-app-replay-flows",
            "pion-client-core-contract",
        }
        hosted_linux = {
            "pion-ui-check", "pion-app-host-build", "pion-client-core-test",
        }
        non_linux = {
            "pion-app-host-windows", "pion-app-host-windows-arm64", "pion-app-ui-windows-arm64",
        }
        self.assertEqual(
            set(job_blocks.keys()),
            routed | hosted_linux | non_linux,
            "every job in pion-ui.yml must be classified as routed, hosted_linux, or non_linux",
        )
        forbidden_minimal_image_tokens = ("JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "javac")
        for name in hosted_linux:
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", job_blocks[name], re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), "ubuntu-24.04", f"{name} must stay on ubuntu-24.04")
        for name in non_linux:
            m = re.search(r"^    runs-on:\s*(.+?)\s*$", job_blocks[name], re.M)
            self.assertIsNotNone(m, f"{name} missing runs-on")
            self.assertEqual(m.group(1), "windows-latest", f"{name} must stay on windows-latest")
        for name in routed:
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


if __name__ == "__main__":
    unittest.main()
