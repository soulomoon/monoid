#!/usr/bin/env python3
"""Unit tests for `pion/app/scripts/ci_plan_pion_ui.py`."""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ci_plan_pion_ui import (
    ALL_KEYS,
    ALL_TRIGGER_EXACT,
    GROUP_RUNS,
    MAIN_INPUTS,
    PLAN_STEP,
    REALSIZE_FULLSTACK_STEPS,
    REALSIZE_UI_STEPS,
    checkouts,
    choose_baseline,
    group_evidence,
    job_of,
    plan_main,
    plan_paths,
)

# A git hook runs this with its repository's GIT_DIR, GIT_INDEX_FILE and the like set: every git these tests run (and
# the planner they run) would then read and write that repository. Each is run in a repository of its own, with none
# of them and no global or system config (a signing hook, an alias), put back as the tests end (scripts/undone_test.sh
# does the same).
_GIT_ENV: dict[str, str] = {}


def setUpModule() -> None:
    for k in [k for k in os.environ if k.startswith("GIT_")]:
        _GIT_ENV[k] = os.environ.pop(k)
    os.environ["GIT_CONFIG_GLOBAL"] = os.devnull
    os.environ["GIT_CONFIG_NOSYSTEM"] = "1"


def tearDownModule() -> None:
    for k in [k for k in os.environ if k.startswith("GIT_")]:
        del os.environ[k]
    os.environ.update(_GIT_ENV)
    _GIT_ENV.clear()


PLANNER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ci_plan_pion_ui.py")
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
WORKFLOW_PATH = os.path.join(REPO_ROOT, ".github", "workflows", "pion-ui.yml")


def load_workflow_paths(event: str = "push") -> list[str]:
    workflow_paths: list[str] = []
    in_paths = False
    with open(WORKFLOW_PATH, encoding="utf-8") as fh:
        for line in fh:
            if line.rstrip() == f"  {event}:":
                break
        else:
            raise AssertionError(f"missing {event} trigger")
        for line in fh:
            if line.startswith("  ") and not line.startswith("    ") and line.strip() and not line.strip().startswith("#"):
                break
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

    def test_client_core_skips_ui_suites(self) -> None:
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
                    "ui_smoke": False,
                    "ui_suites": False,
                    "host": True,
                    "host_win": True,
                    "client_core_test": True,
                    "client_core_contract": True,
                    "fullstack": True,
                },
                msg=p,
            )

    def test_client_core_test_only_skips_host_fullstack_and_ui_check(self) -> None:
        res = plan_paths(["pion/client-core/test/parity-stateful.test.mjs"])
        self.assertEqual(
            res,
            {k: k in ("client_core_test", "client_core_contract") for k in ALL_KEYS},
        )
        res_shell = plan_paths(["pion/client-core/test/shell-contract-parity.test.mjs"])
        self.assertEqual(
            res_shell,
            {k: k in ("client_core_test", "client_core_contract", "ui_check") for k in ALL_KEYS},
        )

    def test_sqlite_ffi_runs_client_core_and_fullstack_only(self) -> None:
        res = plan_paths(["pion/station/packages/sqlite_ffi/native/station_sqlite.c"])
        self.assertEqual(
            res,
            {k: k in ("client_core_test", "client_core_contract", "fullstack") for k in ALL_KEYS},
        )

    def test_plugin_protocol_and_registry_run_the_app_suites_too(self) -> None:
        # (settings links them for a plugin ask's card, whatever the core)
        for p in (
            "pion/plugin_sdk/packages/plugin_proto/src/hooks.pion",
            "pion/plugin_registry/packages/plugin_registry/src/registry.pion",
        ):
            self.assertEqual(plan_paths([p]), {k: True for k in ALL_KEYS}, msg=p)

    def test_pure_ui_app_skips_client_core_jobs(self) -> None:
        # (an app source runs the contract too: `sfreplay-audit` counts the topics the app's sources subscribe to)
        for p, contract in (
            ("pion/ui/packages/sf/src/button.pion", False),
            ("pion/app/packages/sfapp/src/home.pion", True),
        ):
            res = plan_paths([p])
            self.assertEqual(
                res,
                {
                    "ui_check": True,
                    "ui_smoke": True,
                    "ui_suites": True,
                    "host": True,
                    "host_win": True,
                    "client_core_test": False,
                    "client_core_contract": False,
                    "fullstack": True,
                },
                msg=p,
            )

    def test_app_recordings_run_the_contract_too(self) -> None:
        for p in ("pion/app/e2e/traces/open-chat.trace", "pion/app/e2e/tapes/scroll.trace"):
            res = plan_paths([p])
            self.assertTrue(res["client_core_contract"], msg=p)
            self.assertTrue(res["ui_check"], msg=p)
            self.assertFalse(res["client_core_test"], msg=p)
        self.assertFalse(plan_paths(["pion/app/e2e/flows/x.txt"])["client_core_contract"])

    def test_station_reads_run_the_fullstack_step_alone(self) -> None:
        # (the station's store and reads the app's full-stack test runs over: that step, nothing of the app's else)
        for p in (
            "pion/station/packages/readops_views/src/entries.pion",
            "pion/station-main/packages/station_store/src/store.pion",
            "pion/fullstack/packages/sffullstack/src/journeys_test.pion",
        ):
            self.assertEqual(plan_paths([p]), {k: (k == "fullstack") for k in ALL_KEYS}, msg=p)

    def test_sf_assets_data_also_runs_client_core_test(self) -> None:
        res = plan_paths(["pion/ui/packages/sf_assets_data/src/math_glyphs.pion"])
        self.assertTrue(res["ui_suites"])
        self.assertTrue(res["client_core_test"])
        self.assertFalse(res["client_core_contract"])

    def test_contract_only_paths(self) -> None:
        patterns = load_workflow_paths()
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

    def test_direct_and_transitive_core_ts_and_i18n_inputs_run_client_core_test_and_contract(self) -> None:
        patterns = load_workflow_paths()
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
            # (and the contract job: its stateful parity runs the TypeScript core whole beside the Pion core)
            expected = {k: (k in ("client_core_test", "client_core_contract")) for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)
        for p in ("client/core-ts/test/station-fixture.ts", "client/core-ts/test/views-rig.ts", "station/test/fixtures/vault-vectors.json", "client/core-ts/pnpm-lock.yaml", "shared/moved-from.ts", "client/core-ts/src/rules-frozen.js"):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            self.assertTrue(plan_paths([p])["client_core_contract"], msg=p)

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

    def test_shell_contract_inputs_run_ui_check(self) -> None:
        """net_ops.pion, bridge.ts and the Rust shell's sources run pion-ui-check's shell-contract-parity gate."""
        patterns = load_workflow_paths()
        for p in ("client/shell/src/net.rs", "client/shell/src/iroh_ops.rs", "client/core-ts/src/hosts/bridge.ts", "pion/base/packages/shell/src/net_ops.pion"):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            self.assertTrue(plan_paths([p])["ui_check"], msg=p)
        self.assertEqual(plan_paths(["client/shell/src/net.rs"]), {k: (k == "ui_check") for k in ALL_KEYS})
        self.assertTrue(plan_paths(["client/core-ts/src/hosts/bridge.ts"])["client_core_test"])

    def test_core_api_header_runs_hosts_and_core_not_ui_suites(self) -> None:
        res = plan_paths(["pion/client-core/packages/core_abi/native/core_api.h"])
        self.assertEqual(
            res,
            {
                "ui_check": True,
                "ui_smoke": False,
                "ui_suites": False,
                "host": True,
                "host_win": True,
                "client_core_test": True,
                "client_core_contract": True,
                "fullstack": True,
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
            "pion/app/scripts/check-shell-syntax.py",
            "pion/app/scripts/test_check_shell_syntax.py",
            "pion/app/scripts/ci-upgrade-preflight.sh",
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
                "ui_smoke": False,
                "ui_suites": False,
                "host": False,
                "host_win": True,
                "client_core_test": False,
                "client_core_contract": False,
                "fullstack": False,
            },
        )

    def test_pull_request_vs_merge_group_tiering(self) -> None:
        # Ordinary UI change on pull_request keeps fast feedback (ui_check, ui_smoke, host, fullstack)
        # while deferring heavy ui_suites (10 jobs) and host_win (2 Windows VMs) to merge_group.
        pr = plan_paths(["pion/ui/packages/sf/src/button.pion"], event="pull_request")
        self.assertTrue(pr["ui_check"])
        self.assertTrue(pr["ui_smoke"])
        self.assertTrue(pr["host"])
        self.assertTrue(pr["fullstack"])
        self.assertFalse(pr["ui_suites"])
        self.assertFalse(pr["host_win"])

        mg = plan_paths(["pion/ui/packages/sf/src/button.pion"], event="merge_group")
        self.assertTrue(mg["ui_suites"])
        self.assertTrue(mg["host_win"])
        self.assertTrue(mg["ui_smoke"])

        # Direct ui_suites inputs run ui_suites on pull_request too.
        for p in (
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/e2e/flows/chat.txt",
            "pion/app/packages/sfpages/src/home.pion",
        ):
            r = plan_paths([p], event="pull_request")
            self.assertTrue(r["ui_suites"], msg=p)
            self.assertFalse(r["host_win"], msg=p)

        # Direct Windows paths run host_win on pull_request too.
        for p in (
            ".github/win-warm.py",
            "pion/app/scripts/win.sh",
            "pion/app/packages/stillfail_host/native/stillfail_host_win_dir_test.c",
            "pion/app/native/win_hello_test.c",
        ):
            r = plan_paths([p], event="pull_request")
            self.assertTrue(r["host_win"], msg=p)

        # Workflow/toolchain changes fail open to all on pull_request.
        for p in (".github/workflows/pion-ui.yml", "pion/app/TOOLCHAIN"):
            self.assertEqual(plan_paths([p], event="pull_request"), {k: True for k in ALL_KEYS}, msg=p)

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
        self.assertTrue(res["client_core_contract"])

    def test_shared_client_helpers(self) -> None:
        # on.pull_request intentionally omits `paths:` so Ruleset `pion-ui-gate` never deadlocks non-UI PRs.
        self.assertEqual(load_workflow_paths("pull_request"), [])
        push_paths = load_workflow_paths("push")
        for name in ("base64", "calendar", "format", "json", "whitespace"):
            path = f"client/{name}.ts"
            with self.subTest(path=path):
                self.assertIn(path, push_paths)
                self.assertTrue(workflow_triggers_for(path, push_paths))
            for is_main in (False, True):
                with self.subTest(main=is_main, path=path):
                    self.assertEqual(plan_paths([path], main=is_main), {
                        k: k in ("client_core_test", "client_core_contract") for k in ALL_KEYS
                    })
        for path in ("client/format.tsx", "client/x/json.ts", "client/other.ts"):
            self.assertFalse(workflow_triggers_for(path, push_paths), path)
            for is_main in (False, True):
                self.assertEqual(plan_paths([path], main=is_main), {k: False for k in ALL_KEYS}, path)

    def test_every_workflow_push_path_is_covered(self) -> None:
        """Every path in `.github/workflows/pion-ui.yml` `on.push.paths` must enable at least one job."""
        self.assertTrue(os.path.isfile(WORKFLOW_PATH), f"missing {WORKFLOW_PATH}")
        workflow_paths = load_workflow_paths()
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
            "${{ github.event_name != 'pull_request' "
            "&& github.repository == 'AFK-surf/monoid' "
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
            "pion-ui-check", "pion-app-host-build", "pion-client-core-test", "pion-ui-gate",
        }
        non_linux = {
            "pion-app-host-windows", "pion-app-host-windows-arm64",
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




# --- What each job reads selects it ------------------------------------------------------------------------------------

# (what a job's text names that it does not read for what it checks: keys of caches, a directory named only to point a
# tool at its files, each of which is planned on its own)
NOT_INPUTS = {
    "client/Cargo.lock": "actions/setup's cache key",
    "cloud/pnpm-lock.yaml": "actions/setup's cache key",
    "station/pnpm-lock.yaml": "actions/setup's cache key",
    "client/core-ts": "pnpm install's directory: its files are planned each (package.json, pnpm-lock.yaml, ...)",
}


def _job_blocks(text: str) -> dict[str, str]:
    jobs_match = re.search(r"^jobs:\n([\s\S]*)$", text, re.M)
    return dict(re.findall(r"^  ([a-z0-9_-]+):\n([\s\S]*?)(?=^  [a-z0-9_-]+:|\Z)", jobs_match.group(1), re.M))


def _code_of(block: str) -> str:
    """A job's or an action's text without its comments, sparse-checkout lists or cache keys."""
    out = []
    in_sparse = False
    for line in block.split("\n"):
        if re.match(r"^\s*sparse-checkout:\s*\|", line):
            in_sparse, indent = True, len(line) - len(line.lstrip())
            continue
        if in_sparse:
            if not line.strip() or len(line) - len(line.lstrip()) > indent:
                continue
            in_sparse = False
        if line.strip().startswith("#"):
            continue
        out.append(re.sub(r"hashFiles\([^)]*\)", "", line))
    return "\n".join(out)


PATH_TOKEN = re.compile(r"(?<![\w./-])((?:\.github|scripts|pion|client|cloud|station|bin|shared|web)/[\w./@-]*[\w@-]|\.node-version)")


def _toml(d: str):
    import tomllib
    try:
        with open(os.path.join(REPO_ROOT, d, "pion.toml"), "rb") as f:
            return tomllib.load(f)
    except (OSError, ValueError):
        return None


def _workspace_of(d: str):
    while d not in ("", "."):
        t = _toml(d)
        if t and "workspace" in t:
            return d, t
        d = os.path.dirname(d)
    return None, None


def _package_closure(start: str) -> set[str]:
    """The packages a build or test of `start` compiles (its dev-dependencies too), with the workspaces' manifests."""
    seen: set[str] = set()
    todo = [(start, True)]
    while todo:
        p, dev = todo.pop()
        if p in seen:
            continue
        seen.add(p)
        t = _toml(p) or {}
        root, rt = _workspace_of(os.path.dirname(p))
        wsd = (rt or {}).get("workspace", {}).get("dependencies", {})
        for sec in ("dependencies", "dev-dependencies") if dev else ("dependencies",):
            for k, v in t.get(sec, {}).items():
                if isinstance(v, dict) and "path" in v:
                    todo.append((os.path.normpath(os.path.join(p, v["path"])), False))
                elif isinstance(v, dict) and v.get("workspace") and isinstance(wsd.get(k), dict) and "path" in wsd[k]:
                    todo.append((os.path.normpath(os.path.join(root, wsd[k]["path"])), False))
    out = set()
    for p in seen:
        out.add(p + "/src/x.pion")
        out.add(p + "/pion.toml")
        root, _ = _workspace_of(os.path.dirname(p))
        if root:
            out.add(root + "/pion.toml")
            if os.path.exists(os.path.join(REPO_ROOT, root, "pion.lock")):
                out.add(root + "/pion.lock")
    return out


def _inputs_of(code: str) -> set[str]:
    """The inputs a piece of a job names: files, the actions it uses (and what they name), and the packages (with their
    workspaces' manifests) of each Pion package it builds or tests."""
    code = _code_of(code)
    for a in re.findall(r"uses:\s*\./(\.github/actions/[\w-]+)", code):
        f = os.path.join(REPO_ROOT, a, "action.yml")
        if os.path.isfile(f):
            with open(f, encoding="utf-8") as fh:
                code += "\n" + a + "/action.yml\n" + _code_of(fh.read())
    got: set[str] = set()
    for tok in set(PATH_TOKEN.findall(code)):
        tok = tok.rstrip("./")
        if tok in NOT_INPUTS or "$" in tok or "*" in tok:
            continue
        full = os.path.join(REPO_ROOT, tok)
        if os.path.isfile(full):
            got.add(tok)
        elif os.path.isfile(os.path.join(full, "pion.toml")) and "workspace" not in (_toml(tok) or {}):
            got |= _package_closure(tok)
    return got


def job_inputs(text: str) -> dict[str, list[tuple[set[str], set[str]]]]:
    """Each job's inputs, by the groups that run them: a step a plan output gates runs for that group alone, the rest
    of the job (its other steps, what comes before them) for every group the job runs for."""
    out: dict[str, list[tuple[set[str], set[str]]]] = {}
    for name, block in _job_blocks(text).items():
        if name in ("plan", "pion-ui-gate"):
            continue
        gates = set(re.findall(r"needs\.plan\.outputs\.(\w+)", re.search(r"^    if: (.+)$", block, re.M).group(1)))
        head, *steps = re.split(r"^      - ", block, flags=re.M)
        parts = [(set(gates), _inputs_of(head))]
        for st in steps:
            cond = re.search(r"^        if:\s*(.+)$", "        " + st, re.M)
            own = set(re.findall(r"needs\.plan\.outputs\.(\w+)", cond.group(1))) if cond else set()
            parts.append((own or set(gates), _inputs_of("      - " + st)))
        out[name] = parts
    return out


class JobInputsTest(unittest.TestCase):
    def test_the_contracts_shell_is_planned_on_main_as_native_ts_makes_it(self) -> None:
        # (the live contract links `scripts/native.ts`'s `shell`, its inputs as native.ts says them; read here, no Node)
        with open(os.path.join(REPO_ROOT, "scripts/native.ts"), encoding="utf-8") as fh:
            text = fh.read()
        def const(name: str) -> list[str]:
            return json.loads(re.search(rf"^const {name} = (\[[^\]]*\]);$", text, re.M).group(1))
        block = re.search(r"^  shell: \{\n([\s\S]*?)^  \},?$", text, re.M).group(1)
        listed = re.search(r"^    inputs: \[(.*)\],$", block, re.M).group(1)
        inputs = []
        for item in (x.strip() for x in listed.split(",")):
            if item.startswith("..."):
                inputs += const(item[3:])
            else:
                inputs.append(json.loads(item))
        self.assertIn("client/shell", inputs)
        for p in inputs:
            # (a file, or a file under a directory)
            sample = p if "." in os.path.basename(p) else p + "/src/x.rs"
            self.assertTrue(plan_paths([sample], main=True)["client_core_contract"], sample)
        self.assertTrue(plan_paths(["client/shell/src/net.rs"], main=True)["client_core_contract"])
        self.assertFalse(plan_paths(["client/shell/src/net.rs"])["client_core_contract"])


    def test_every_input_a_job_reads_plans_it_on_main(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            text = fh.read()
        checked = 0
        bad = set()
        for name, parts in sorted(job_inputs(text).items()):
            for groups, files in parts:
                for p in sorted(files):
                    checked += 1
                    if p in ALL_TRIGGER_EXACT:
                        continue
                    planned = plan_paths([p], main=True)
                    # (every group that runs what reads it: a step of the smoke one group gates, that group; the
                    # smoke's other steps both)
                    for g in sorted(groups):
                        if not planned[g]:
                            bad.add(f"{name} reads {p} for {g}, which main does not plan")
        self.assertEqual(sorted(bad), [])
        self.assertGreater(checked, 0)

    def test_the_moved_parity_files_plan_the_contract_on_every_input(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            text = fh.read()
        blocks = _job_blocks(text)
        moved = ("parity-real-size.test.mjs", "parity-view-work-3scale.test.mjs", "pc-scale-gate.test.mjs")
        for f in moved:
            self.assertIn(f, _code_of(blocks["pion-client-core-contract"]), f)
            self.assertNotIn(f, blocks["pion-client-core-test"], f)
            self.assertEqual(text.count(f"pion/client-core/test/{f}"), 1, f"{f} runs once")
        # Some workspace manifests only trigger on main. A PR must keep every input the old job covered.
        for p in sorted(_package_closure("pion/client-core/packages/parity_cli")):
            self.assertTrue(plan_paths([p], main=True)["client_core_contract"], p)
            pr = plan_paths([p])
            self.assertTrue(pr["client_core_contract"] or not pr["client_core_test"], p)
        for p in [
            *(f"pion/client-core/test/{f}" for f in moved),
            "pion/client-core/test/real-size/corpus.json.br",
            "pion/client-core/test/fixtures/view-work/corpus.json.br",
            "pion/client-core/test/fixtures/pc-scale.json.br",
            "pion/client-core/test/pc-scale-gate-support.mjs",
            "pion/client-core/test/stations-scale-gate-support.mjs",
            "pion/client-core/test/parity-b6d2-budgets-support.mjs",
            "pion/client-core/test/ci-node-tmp.sh",
            "client/core-ts/src/db/schema.ts",
            ".node-version",
            ".github/actions/node/action.yml",
        ]:
            for main in (False, True):
                self.assertTrue(plan_paths([p], main=main)["client_core_contract"], (p, main))
        for main in (False, True):
            self.assertFalse(plan_paths(["pion/sched/packages/sched_core/src/x.pion"], main=main)["client_core_contract"])

    def test_main_holds_the_app_ui_to_its_words_and_their_json_a_branch_does_not(self) -> None:
        for p in (
            "pion/client-core/packages/i18n/src/catalog_gen_3.pion",
            "pion/client-core/packages/i18n/src/catalog_gen_4.pion",
            "pion/client-core/packages/words/src/words.pion",
            "pion/base/packages/base_codec/src/json.pion",
            "pion/client-core/pion.toml",
            "pion/base/pion.lock",
        ):
            self.assertTrue(plan_paths([p], main=True)["ui_suites"], msg=p)
            self.assertFalse(plan_paths([p])["ui_suites"], msg=p)
        # (a branch's plan of the catalog as it was: the core's jobs and the hosts')
        self.assertEqual(
            {k for k, v in plan_paths(["pion/client-core/packages/i18n/src/catalog_gen_3.pion"]).items() if v},
            {"ui_check", "host", "host_win", "client_core_test", "client_core_contract", "fullstack"},
        )
        res = plan_paths(["pion/client-core/packages/sync/src/cc_calls.pion"], main=True)
        self.assertFalse(res["ui_suites"])
        # (an app source runs the contract on main: sfreplay-audit counts the topics it subscribes to; other files not)
        self.assertTrue(plan_paths(["pion/app/packages/sfapp/src/home.pion"], main=True)["client_core_contract"])
        self.assertFalse(plan_paths(["pion/app/packages/sfapp/assets/icon.png"], main=True)["client_core_contract"])

    def test_main_inputs_of_node_and_windows(self) -> None:
        for p in (".node-version", ".github/actions/node/action.yml", "scripts/native.ts"):
            res = plan_paths([p], main=True)
            for k in ("ui_suites", "host", "client_core_test", "client_core_contract"):
                self.assertTrue(res[k], msg=f"{p} {k}")
            # (neither Windows host job sets Node up or reads native.ts)
            self.assertFalse(res["host_win"], msg=p)
        res = plan_paths([".github/ensure-win-unzip.sh"], main=True)
        self.assertTrue(res["host_win"])
        self.assertFalse(res["ui_suites"])
        self.assertEqual({k for k, v in plan_paths(["pion/sched/packages/x/src/a.pion"], main=True).items() if v}, {"client_core_test"})

    def test_a_branch_plans_as_before_main_only_adds(self) -> None:
        for p in [x for inputs, _ in MAIN_INPUTS for x in inputs] + ["pion/app/packages/sfapp/src/home.pion"]:
            sample = p + "x.pion" if p.endswith("/") else p
            pr, main = plan_paths([sample]), plan_paths([sample], main=True)
            self.assertTrue(all(main[k] for k in ALL_KEYS if pr[k]), sample)
            self.assertNotEqual(pr, main, sample)


# --- A push to main --------------------------------------------------------------------------------------------------

def _steps(block: str) -> list[dict]:
    """A job block's steps as the workflow writes them: each one's name (or the action it uses) and its `if:`."""
    out = []
    for part in re.split(r"^      - ", block, flags=re.M)[1:]:
        part = "        " + part
        name = re.search(r"^        name:\s*(.+?)\s*$", part, re.M)
        uses = re.search(r"^        uses:\s*(.+?)\s*$", part, re.M)
        cond = re.search(r"^        if:\s*(.+?)\s*$", part, re.M)
        out.append({
            "name": name.group(1).strip("\"'") if name else (f"Run {uses.group(1)}" if uses else None),
            "if": cond.group(1) if cond else "",
        })
    return out


def _gates() -> dict[str, set[str]]:
    with open(WORKFLOW_PATH, encoding="utf-8") as fh:
        blocks = _job_blocks(fh.read())
    return {n: set(re.findall(r"needs\.plan\.outputs\.(\w+)", re.search(r"^    if: (.+)$", b, re.M).group(1)))
            for n, b in blocks.items() if n not in ("plan", "pion-ui-gate")}


def _api_jobs(conclusion=lambda name: "success") -> list[dict]:
    """A run's jobs as the API lists them, each with the steps GROUP_RUNS names."""
    runs: dict[str, set[str]] = {}
    for g, rs in GROUP_RUNS.items():
        for r, steps in rs.items():
            runs.setdefault(r, set()).update(steps)
    out = []
    for name, steps in sorted(runs.items()):
        c = conclusion(name)
        st = [{"name": "Set up job", "conclusion": "success"}] + [{"name": x, "conclusion": "success"} for x in sorted(steps)]
        out.append({"name": name, "status": "completed", "conclusion": c, "steps": [] if c == "skipped" else st})
    return out


class WorkflowTableTest(unittest.TestCase):
    """GROUP_RUNS and `checkouts` are what pion-ui.yml says (PyYAML's reading was held to them once, off CI: no
    runner here is given it)."""

    def setUp(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.text = fh.read()
        self.blocks = _job_blocks(self.text)

    def test_group_runs_are_the_workflows_jobs_matrices_and_gated_steps(self) -> None:
        want: dict[str, dict[str, tuple[str, ...]]] = {k: {} for k in ALL_KEYS}
        for name, block in self.blocks.items():
            if name == "pion-ui-gate":
                continue
            gates = set(re.findall(r"needs\.plan\.outputs\.(\w+)", re.search(r"^    if: (.+)$", block, re.M).group(1)))
            if name == "plan":
                self.assertEqual(gates, set())
                self.assertEqual([s["name"] for s in _steps(block)].count(PLAN_STEP), 1)
                continue
            self.assertTrue(gates, name)
            self.assertIsNone(re.search(r"^    name:", block, re.M), f"{name}: a job's own name would change its runs' names")
            matrix = re.search(r"^      matrix:\n((?:        .*\n)+)", block, re.M)
            if matrix:
                keys = re.findall(r"^        ([A-Za-z0-9_-]+):", matrix.group(1), re.M)
                self.assertEqual(keys, ["shard"], name)
                values = json.loads(re.search(r"^        shard:\s*(\[.*\])\s*$", matrix.group(1), re.M).group(1))
                runs = [f"{name} ({v})" for v in values]
            else:
                self.assertNotIn("matrix", block, name)
                runs = [name]
            steps = _steps(block)
            for g in gates:
                gated = tuple(st["name"] for st in steps if re.search(rf"needs\.plan\.outputs\.{g}\b", st["if"]))
                self.assertTrue(all(gated), f"{name}: a step {g} gates has no name GitHub's runs can be told by")
                for r in runs:
                    want[g][r] = gated
        self.assertEqual(GROUP_RUNS, want)

    def test_checkouts_are_each_jobs_sparse_entries(self) -> None:
        got = checkouts(self.text)
        self.assertEqual(set(got), set(self.blocks) - {"pion-ui-gate"})
        for name, entries in got.items():
            block = self.blocks[name]
            self.assertEqual(block.count("sparse-checkout: |"), 1, name)
            listed = block.split("sparse-checkout: |", 1)[1].split("\n")
            body = []
            for line in listed[1:]:
                if line.strip() and not line.startswith("            "):
                    break
                if line.strip() and not line.strip().startswith("#"):
                    body.append(line.strip().rstrip("/"))
            self.assertEqual(entries, body, name)
            self.assertTrue(entries, name)


class MainPlanTest(unittest.TestCase):
    def setUp(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.sparse = checkouts(fh.read())

    def test_a_whole_green_run_is_evidence_for_every_group(self) -> None:
        self.assertEqual(group_evidence(_api_jobs()), {k: None for k in ALL_KEYS})

    def test_evidence_needs_every_job_matrix_entry_and_gated_step(self) -> None:
        ev = group_evidence(_api_jobs(lambda n: "failure" if n == "pion-app-ui-motion (2/3)" else "success"))
        self.assertIsNotNone(ev["ui_suites"])
        self.assertIsNone(ev["host"])
        for c in ("cancelled", "skipped", "timed_out", None):
            ev = group_evidence(_api_jobs(lambda n: c if n == "pion-app-host-windows-arm64" else "success"))
            self.assertIsNotNone(ev["host_win"], c)
        # (a matrix entry missing, two jobs of one name, a job of no steps or no status)
        self.assertIsNotNone(group_evidence([a for a in _api_jobs() if a["name"] != "pion-app-ui-motion (3/3)"])["ui_suites"])
        api = _api_jobs()
        api.append(dict(next(a for a in api if a["name"] == "pion-client-core-test")))
        self.assertIsNotNone(group_evidence(api)["client_core_test"])
        for drop in ("steps", "status", "conclusion"):
            api = _api_jobs()
            del next(a for a in api if a["name"] == "pion-ui-check")[drop]
            self.assertIsNotNone(group_evidence(api)["ui_check"], drop)
        # (a step that failed under continue-on-error leaves its job green; one of no conclusion is no pass)
        for c in ("failure", None, "cancelled"):
            api = _api_jobs()
            next(a for a in api if a["name"] == "pion-ui-check")["steps"].append({"name": "Upload", "conclusion": c})
            self.assertIsNotNone(group_evidence(api)["ui_check"], c)

    def test_realsize_run_for_one_group_is_no_evidence_for_the_other(self) -> None:
        for skipped, bad, good in ((REALSIZE_UI_STEPS, "ui_suites", "fullstack"), (REALSIZE_FULLSTACK_STEPS, "fullstack", "ui_suites")):
            api = _api_jobs()
            for st in next(a for a in api if a["name"] == "pion-app-realsize")["steps"]:
                if st["name"] in skipped:
                    st["conclusion"] = "skipped"
            ev = group_evidence(api)
            self.assertIsNotNone(ev[bad])
            self.assertIsNone(ev[good])

    def test_plan_main(self) -> None:
        ok = {k: None for k in ALL_KEYS}
        out, _ = plan_main([], self.sparse, ok)
        self.assertEqual(out, {k: False for k in ALL_KEYS})
        out, _ = plan_main(["client/core-ts/src/present.ts"], self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v}, {"client_core_test", "client_core_contract"})
        # (a group the baseline did not show passing runs, whatever changed; one it says nothing of too)
        out, why = plan_main(["client/core-ts/src/present.ts"], self.sparse, dict(ok, host_win="pion-app-host-windows: failure"))
        self.assertTrue(out["host_win"])
        self.assertIn("not shown passing", why["host_win"])
        out, _ = plan_main([], self.sparse, {k: None for k in ALL_KEYS if k != "fullstack"})
        self.assertEqual({k for k, v in out.items() if v}, {"fullstack"})
        for p in (".github/workflows/pion-ui.yml", "pion/app/TOOLCHAIN"):
            self.assertEqual(plan_main([p], self.sparse, ok)[0], {k: True for k in ALL_KEYS}, p)
        # (what no rule maps runs the jobs whose checkout holds it: a file at the root every job's; one none holds, none)
        out, why = plan_main(["package.json"], self.sparse, ok)
        self.assertEqual(out, {k: True for k in ALL_KEYS})
        # (scripts/ is whole in the web, Linux host and contract jobs' checkouts, its files beside with-timeout.sh in the
        # core's and beside native.ts in pion-ui-check's; neither Windows host job checks it out)
        out, _ = plan_main(["scripts/release.sh"], self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v}, {"ui_check", "ui_suites", "host", "client_core_test", "client_core_contract"})
        out, _ = plan_main(["docs/development.md", "station/src/sessions/hub.ts"], self.sparse, ok)
        self.assertEqual(out, {k: False for k in ALL_KEYS})
        # (a file beside a directory a sparse checkout names on the way down is in it: the contract's station/src/*)
        out, _ = plan_main(["station/src/main.ts"], self.sparse, ok)
        self.assertEqual({k for k, v in out.items() if v}, {"client_core_contract"})
        # (a job no sparse checkout is read for holds every file)
        out, _ = plan_main(["docs/development.md"], {k: v for k, v in self.sparse.items() if k != "pion-app-host-build"}, ok)
        self.assertEqual({k for k, v in out.items() if v}, {"host"})
        # (a name is never stripped: one ending in a space is another file, here unmapped at the root)
        out, why = plan_main(["pion/app/TOOLCHAIN ", " x"], self.sparse, ok)
        self.assertEqual(out, {k: True for k in ALL_KEYS})
        self.assertIn("pion/app/TOOLCHAIN ", why["ui_check"])
        self.assertIn("' x'", why["client_core_test"])

    def test_choose_baseline_passes_over_only_runs_cancelled_before_any_job_began(self) -> None:
        def run(i, n, **kw):
            r = {"id": i, "run_number": n, "event": "push", "head_branch": "main", "status": "completed",
                 "conclusion": "success", "path": ".github/workflows/pion-ui.yml", "head_sha": "a" * 40,
                 "run_attempt": 1, "head_repository": {"full_name": "o/r"}}
            r.update(kw)
            return r
        runs = [
            run(9, 9),  # (this run)
            run(10, 10),  # (a newer one)
            run(8, 8, conclusion="cancelled"),  # (cancelled while it waited)
            run(7, 7, head_repository={"full_name": "fork/r"}),
            run(6, 6, head_branch="feat"),
            run(5, 5, path=".github/workflows/other.yml"),
            run(3, 3, conclusion="failure"),  # (failed as it began: no job has steps, yet it is the baseline)
        ]
        asked = []

        def jobs_of(i):
            asked.append(i)
            return [{"name": "x", "steps": []}]
        base, _, passed, prior = choose_baseline(runs, jobs_of, "o/r", 9, 9)
        self.assertEqual(base["id"], 3)
        self.assertIsNone(prior)
        self.assertEqual(asked, [8, 3])
        self.assertEqual(len(passed), 1)
        self.assertIsNotNone(group_evidence([])["ui_check"])
        # (a cancelled run whose jobs began is the baseline)
        base, _, _, _ = choose_baseline([run(8, 8, conclusion="cancelled")], lambda i: [{"name": "x", "started_at": "t", "steps": [{}]}], "o/r", 9, 9)
        self.assertEqual(base["id"], 8)
        base, _, _, _ = choose_baseline([run(8, 8, conclusion="cancelled")], lambda i: [], "o/r", 9, 9)
        self.assertIsNone(base)
        # (a newer run the listing says too little of never lets an older green one stand: it raises, and all run)
        for field in ("head_repository", "event", "head_branch", "path", "status", "conclusion", "head_sha", "run_number"):
            with self.assertRaises(ValueError, msg=field):
                choose_baseline([run(8, 8, **{field: None}), run(4, 4)], lambda i: [{"name": "x", "steps": [{}]}], "o/r", 9, 9)
        with self.assertRaises(ValueError):
            choose_baseline([run(8, 8, status="in_progress"), run(4, 4)], lambda i: [], "o/r", 9, 9)

    def test_a_group_skipped_last_run_is_run_this_one(self) -> None:
        # Without evidence from the preceding push, a skip alone proves nothing.
        ok = {k: None for k in ALL_KEYS}
        out1, _ = plan_main(["client/core-ts/src/present.ts"], self.sparse, ok)
        skipped_runs = {r for g, rs in GROUP_RUNS.items() if not out1[g] for r in rs}
        ran_runs = {r for g, rs in GROUP_RUNS.items() if out1[g] for r in rs}
        api = _api_jobs(lambda n: "skipped" if n in skipped_runs - ran_runs else "success")
        out2, _ = plan_main([], self.sparse, group_evidence(api))
        self.assertEqual({k for k, v in out2.items() if v}, {k for k, v in out1.items() if not v})


class WorkflowConditionsTest(unittest.TestCase):
    """Who plans what: a branch and a PR as before, a push to main against its last run, a dispatch or a call all."""

    def setUp(self) -> None:
        with open(WORKFLOW_PATH, encoding="utf-8") as fh:
            self.blocks = _job_blocks(fh.read())

    def test_plan_runs_for_branches_prs_and_main_pushes_alone(self) -> None:
        cond = re.search(r"^    if: (.+)$", self.blocks["plan"], re.M).group(1)
        self.assertEqual(cond, (
            "(github.event_name == 'push' && github.ref != 'refs/heads/main') || (github.event_name == 'pull_request' "
            "&& github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) "
            "|| (github.workflow == 'pion-ui' && (github.event_name == 'merge_group' || github.event_name == 'schedule' "
            "|| (github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.PION_UI_MAIN_PLAN != 'off')))"
        ))
        self.assertRegex(self.blocks["plan"], r"permissions:\n      actions: read\n      contents: read\n")

    def test_pion_ui_gate_covers_all_jobs_and_skips_workflow_call(self) -> None:
        gate = self.blocks["pion-ui-gate"]
        cond = re.search(r"^    if: (.+)$", gate, re.M).group(1)
        self.assertIn("github.workflow == 'pion-ui'", cond)
        self.assertIn("github.event_name == 'merge_group'", cond)
        self.assertNotIn("github.event_name == 'push'", cond)
        self.assertNotIn("refs/heads/main", cond)
        needs_items = set(re.findall(r"^      - ([a-z0-9_-]+)\s*$", gate, re.M))
        expected = set(self.blocks) - {"pion-ui-gate"}
        self.assertEqual(needs_items, expected)
        for job in sorted(expected):
            self.assertIn(f"needs.{job}.result", gate)

    def test_every_gated_job_runs_whole_where_main_could_not_plan(self) -> None:
        guard = ("(github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == "
                 "github.repository && !github.event.pull_request.draft))")
        fallback = ("(needs.plan.result == 'skipped' || (needs.plan.result != 'success' && github.workflow == 'pion-ui' "
                    "&& github.event_name == 'push' && github.ref == 'refs/heads/main') || (needs.plan.result == 'success' && ")
        for name, block in self.blocks.items():
            if name in ("plan", "pion-ui-gate"):
                continue
            cond = re.search(r"^    if: (.+)$", block, re.M).group(1)
            self.assertTrue(cond.startswith("${{ !cancelled() && "), name)
            self.assertIn(guard, cond, name)
            self.assertIn(fallback, cond, name)
            for line in re.findall(r"^        if: (.*needs\.plan\.outputs.*)$", block, re.M):
                self.assertTrue(line.startswith("needs.plan.result != 'success' || "), f"{name}: {line}")

    def test_the_called_workflows_caller_gives_the_plan_its_permissions(self) -> None:
        with open(os.path.join(REPO_ROOT, ".github/workflows/mbui-testflight.yml"), encoding="utf-8") as fh:
            text = fh.read()
        m = re.search(r"permissions: \{([^}]*)\}\n    uses: \./\.github/workflows/pion-ui\.yml", text)
        self.assertIsNotNone(m)
        self.assertIn("actions: read", m.group(1))


def _history_jobs(*skipped: str) -> list[dict]:
    """GitHub reports one placeholder for a skipped matrix and separate steps for a shared job."""
    jobs = [{"name": "plan", "status": "completed", "conclusion": "success",
             "steps": [{"name": PLAN_STEP, "conclusion": "success"}]}]
    for j in _api_jobs():
        name = j["name"]
        owners = {g for g in ALL_KEYS if name in GROUP_RUNS[g]}
        if owners.issubset(skipped):
            if not any(a["name"] == job_of(name) for a in jobs):
                jobs.append(dict(j, name=job_of(name), steps=[], conclusion="skipped"))
        else:
            for g in owners.intersection(skipped):
                for step in j["steps"]:
                    if step["name"] in GROUP_RUNS[g][name]:
                        step["conclusion"] = "skipped"
            jobs.append(j)
    for j in jobs:
        j["run_attempt"] = 1
    return jobs


class MainPushTest(unittest.TestCase):
    """`--main` over a real git history and a made-up API."""

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="pion-ui-main-")
        self.addCleanup(subprocess.run, ["rm", "-rf", self.tmp])
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "user.name", "Test")
        os.makedirs(os.path.join(self.tmp, ".github", "workflows"))
        with open(WORKFLOW_PATH, encoding="utf-8") as f, open(os.path.join(self.tmp, ".github/workflows/pion-ui.yml"), "w", encoding="utf-8") as g:
            g.write(f.read())
        self.shas = [self.commit(p) for p in ("a.txt", "client/core-ts/src/present.ts", "pion/ui/packages/sf/src/b.pion")]

    def git(self, *a) -> str:
        return subprocess.check_output(["git", *a], cwd=self.tmp).decode().strip()

    def commit(self, p: str) -> str:
        os.makedirs(os.path.join(self.tmp, os.path.dirname(p) or "."), exist_ok=True)
        with open(os.path.join(self.tmp, p), "a", encoding="utf-8") as f:
            f.write(f"# {p}\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", p)
        return self.git("rev-parse", "HEAD")

    def run_main(self, runs, jobs=None, attempt="1", sha=None, fail=None, mg_runs=None, mg_trees=None):
        import ci_plan_pion_ui as m
        jobs = _api_jobs() if jobs is None else jobs
        mg_runs = [] if mg_runs is None else mg_runs
        mg_trees = {} if mg_trees is None else mg_trees

        self.gets = []
        deadlines = set()

        def gh(api, path, token, deadline):
            deadlines.add(deadline)
            if fail:
                raise fail
            if "/git/commits/" in path:
                csha = path.rsplit("/", 1)[-1]
                self.gets.append(("commit", csha))
                tsha = mg_trees.get(csha)
                if isinstance(tsha, Exception):
                    raise tsha
                return {"tree": {"sha": tsha}} if tsha else {}
            if "event=merge_group" in path:
                if mg_runs:
                    self.gets.append("mg_listing")
                return {"workflow_runs": mg_runs}
            if "/jobs?" in path:
                rid = int(path.split("/")[-2])
                self.gets.append(rid)
                rows = jobs[rid] if isinstance(jobs, dict) else jobs
                if isinstance(rows, Exception):
                    raise rows
                if isinstance(rows, dict):
                    return rows
                return {"total_count": len(rows), "jobs": rows}
            self.gets.append("listing")
            return {"workflow_runs": runs}
        env = {"GITHUB_RUN_ATTEMPT": attempt, "GITHUB_REPOSITORY": "o/r", "GITHUB_TOKEN": "t", "GITHUB_RUN_ID": "100",
               "GITHUB_RUN_NUMBER": "100", "GITHUB_SHA": sha or self.git("rev-parse", "HEAD")}
        old_env, old_gh, old_cwd = dict(os.environ), m._gh, os.getcwd()
        logs: list[str] = []
        try:
            os.environ.update(env)
            m._gh = gh
            os.chdir(self.tmp)
            try:
                res = m.main_push(".github/workflows/pion-ui.yml", logs.append)
            except Exception as e:  # (as main() answers it)
                logs.append(repr(e))
                res = {k: True for k in ALL_KEYS}
        finally:
            os.chdir(old_cwd)
            m._gh = old_gh
            os.environ.clear()
            os.environ.update(old_env)
        self.assertLessEqual(len(deadlines), 1)
        return {k for k, v in res.items() if v}, logs

    def base(self, sha, **kw):
        r = {"id": 50, "run_number": 50, "event": "push", "head_branch": "main", "status": "completed",
             "conclusion": "success", "path": ".github/workflows/pion-ui.yml", "head_sha": sha, "run_attempt": 1,
             "head_repository": {"full_name": "o/r"}}
        r.update(kw)
        return r

    def planned(self, *paths):
        return {k for k, v in plan_paths(list(paths)).items() if v}

    def test_cumulative_diff_against_the_baseline(self) -> None:
        got, logs = self.run_main([self.base(self.shas[0])])
        self.assertEqual(got, self.planned("client/core-ts/src/present.ts", "pion/ui/packages/sf/src/b.pion"), logs)
        got, logs = self.run_main([self.base(self.shas[1])])
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)
        self.assertNotIn("client_core_test", got, logs)

    def test_rename_and_delete_are_changes_of_both_names(self) -> None:
        self.commit("cloud/src/auth.ts")
        before = self.git("rev-parse", "HEAD")
        os.makedirs(os.path.join(self.tmp, "docs"))
        self.git("mv", "cloud/src/auth.ts", "docs/auth.ts")
        self.git("commit", "-q", "-m", "rename")
        got, logs = self.run_main([self.base(before)])
        self.assertEqual(got, {"client_core_contract"}, logs)
        before = self.git("rev-parse", "HEAD")
        self.git("rm", "-q", "pion/ui/packages/sf/src/b.pion")
        self.git("commit", "-q", "-m", "delete")
        got, logs = self.run_main([self.base(before)])
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

    def test_whatever_it_cannot_trust_runs_all(self) -> None:
        everything = set(ALL_KEYS)
        cases = {
            "another history": dict(runs=[self.base("b" * 40)]),
            "this very commit": dict(runs=[self.base(self.shas[2])]),
            "a repeated attempt": dict(runs=[self.base(self.shas[1])], attempt="2"),
            "no attempt said": dict(runs=[self.base(self.shas[1])], attempt=""),
            "HEAD not GITHUB_SHA": dict(runs=[self.base(self.shas[1])], sha="c" * 40),
            "a baseline of two attempts": dict(runs=[self.base(self.shas[1], run_attempt=2)]),
            "a baseline of no attempt said": dict(runs=[self.base(self.shas[1], run_attempt=None)]),
            "a baseline of no repository said": dict(runs=[self.base(self.shas[1], head_repository=None)]),
            "a newer run of no repository said, an older green one": dict(runs=[
                self.base(self.shas[1], id=51, run_number=51, head_repository=None), self.base(self.shas[0])]),
            "no baseline": dict(runs=[]),
            "the API failing": dict(runs=[self.base(self.shas[1])], fail=TimeoutError("slow")),
            "a baseline whose jobs never began": dict(runs=[self.base(self.shas[1], conclusion="failure")], jobs=[]),
            "a baseline whose jobs list no steps": dict(runs=[self.base(self.shas[1])], jobs=[dict(a, steps=[]) for a in _api_jobs()]),
        }
        for name, kw in cases.items():
            got, logs = self.run_main(**kw)
            self.assertEqual(got, everything, f"{name}: {logs}")

    def pair(self, path="docs/b"):
        a = self.base(self.shas[-1], id=40, run_number=40)
        b = self.base(self.commit(path))
        self.commit("docs/c")
        return a, b

    def test_main_can_reuse_a_pass_across_up_to_five_planned_skips(self) -> None:
        a, b = self.pair("pion/client-core/packages/sync/src/a.pion")
        self.commit("pion/station/packages/sessions_actors/src/actor.pion")
        skipped = _history_jobs("ui_suites")
        jobs = {40: _history_jobs(), 50: skipped}
        # PRs share the run numbers. No extra listing or jobs request per group.
        other = self.base(a["head_sha"], id=45, run_number=45)
        runs = [a, dict(other, event="pull_request"), b]
        got, logs = self.run_main(runs, jobs)
        self.assertEqual(got, {"fullstack"}, logs)
        self.assertEqual(self.gets, ["listing", 50, 40])
        for group in ("ui_suites",):
            self.assertIn(f"{group}: skip (passed in run 40, skipped as planned in run 50", "\n".join(logs))
        # Up to 5 consecutive clean planned skips still reuse run 40's pass; a 6th skip stops at depth 5 and runs.
        chain_runs = [b, a]
        chain_jobs = dict(jobs)
        for step_idx in range(1, 6):
            rid = 50 + step_idx
            r = self.base(self.git("rev-parse", "HEAD"), id=rid, run_number=rid)
            chain_runs.insert(0, r)
            chain_jobs[rid] = skipped
            self.commit(f"docs/d{step_idx}")
            got, logs = self.run_main(chain_runs, chain_jobs)
            if step_idx <= 4:
                # Total skipped runs in front of run 40: 1 (run 50) + step_idx <= 5 -> reused!
                self.assertEqual(got, set(), (step_idx, logs))
            else:
                # 6 skipped runs in front of run 40 -> exceeds 5-hop limit, must run ui_suites.
                self.assertEqual(got, {"ui_suites"}, (step_idx, logs))

    def test_main_reuses_merge_group_tree_evidence(self) -> None:
        head_tree = self.git("rev-parse", "HEAD^{tree}")
        mg_sha = "d" * 40
        mg_run = self.base(mg_sha, id=90, run_number=90, event="merge_group", head_branch="gh-readonly-queue/main/pr-1")
        # 1. Whole green merge_group at exact same tree skips all groups without even needing a main baseline.
        got, logs = self.run_main([], jobs={90: _history_jobs()}, mg_runs=[mg_run], mg_trees={mg_sha: head_tree})
        self.assertEqual(got, set(), logs)
        self.assertIn("merge_group tree match: run 90", "\n".join(logs))
        self.assertNotIn("listing", self.gets)

        # 2. Partial merge_group (some groups passed, others planned-skipped) combines with main baseline.
        mg_partial = _history_jobs("ui_suites", "host_win")
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _history_jobs(), 90: mg_partial},
            mg_runs=[mg_run],
            mg_trees={mg_sha: head_tree},
        )
        # shas[1]->shas[2] touched pion/ui/packages/sf/src/b.pion, so ui_suites and host_win were changed since
        # main baseline 50 and skipped in merge_group 90 -> they must run, while ui_check/ui_smoke/host/fullstack passed in mg 90!
        self.assertEqual(got, {"ui_suites", "host_win"}, logs)

        # 3. Same tree where a group FAILED in merge_group forces that group to run even if main baseline passed.
        mg_failed = _history_jobs()
        for j in mg_failed:
            if j["name"] == "pion-app-host-build":
                j["conclusion"] = "failure"
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _history_jobs(), 90: mg_failed},
            mg_runs=[mg_run],
            mg_trees={mg_sha: head_tree},
        )
        self.assertEqual(got, {"host"}, logs)

        # 4. Different tree_sha or run_attempt != 1 falls back cleanly to main baseline.
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _history_jobs(), 90: _history_jobs()},
            mg_runs=[mg_run],
            mg_trees={mg_sha: "e" * 40},
        )
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

        mg_retry = dict(mg_run, run_attempt=2)
        got, logs = self.run_main(
            [self.base(self.shas[1])],
            jobs={50: _history_jobs(), 90: _history_jobs()},
            mg_runs=[mg_retry],
            mg_trees={mg_sha: head_tree},
        )
        self.assertEqual(got, self.planned("pion/ui/packages/sf/src/b.pion"), logs)

    def test_main_chained_merge_group_evidence_relay(self) -> None:
        # Commit 1 (base_sha) touched UI, its merge_group run 80 passed all groups, so its push: main run 50
        # skipped all groups as planned. Commit 2 (HEAD) touches only docs/ -> push: main reuses run 80's
        # merge_group evidence for base's tree and skips everything without rerunning UI!
        base_sha = self.commit("pion/ui/packages/sf/src/c.pion")
        base_tree = self.git("rev-parse", f"{base_sha}^{{tree}}")
        self.commit("docs/only.md")
        mg_sha = "c" * 40
        mg_run = self.base(mg_sha, id=80, run_number=80, event="merge_group", head_branch="gh-readonly-queue/main/pr-2")
        base_run = self.base(base_sha, id=50, run_number=50)
        got, logs = self.run_main(
            [base_run],
            jobs={50: _history_jobs(*ALL_KEYS), 80: _history_jobs()},
            mg_runs=[mg_run],
            mg_trees={mg_sha: base_tree},
        )
        self.assertEqual(got, set(), logs)
        self.assertIn("passed in run 80, skipped as planned in run 50", "\n".join(logs))

    def test_schedule_lazy_skip_and_warm(self) -> None:
        import ci_plan_pion_ui as m
        head = self.git("rev-parse", "HEAD")
        now_epoch = 1800000000.0
        fresh_ts = "2027-01-14T00:00:00Z"  # ~2 days before now_epoch (within 5d)
        stale_ts = "2027-01-01T00:00:00Z"  # > 10 days before now_epoch (> 5d)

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
            old_env, old_gh, old_cwd = dict(os.environ), m._gh, os.getcwd()
            logs: list[str] = []
            try:
                os.environ.update(env)
                m._gh = gh
                os.chdir(self.tmp)
                try:
                    res = m.schedule_plan(".github/workflows/pion-ui.yml", logs.append, now_epoch=now_epoch)
                except Exception as e:
                    logs.append(repr(e))
                    res = {k: (k in m.SCHEDULE_WARM_GROUPS) for k in ALL_KEYS}
            finally:
                os.chdir(old_cwd)
                m._gh = old_gh
                os.environ.clear()
                os.environ.update(old_env)
            return {k for k, v in res.items() if v}, logs

        # 1. Fresh push at HEAD that actually ran all jobs -> skip all (including client_core_contract).
        got, logs = run_sched(
            [self.base(head, id=150, run_number=150, updated_at=fresh_ts)],
            {150: _history_jobs()},
        )
        self.assertEqual(got, set(), logs)

        # 2. Fresh push at HEAD that SKIPPED all groups (e.g., reused merge_group) does NOT count as warmed -> warm all cache-writing groups!
        got, logs = run_sched(
            [self.base(head, id=150, run_number=150, updated_at=fresh_ts)],
            {150: _history_jobs(*ALL_KEYS)},
        )
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)
        self.assertNotIn("client_core_contract", got)

        # 3. Fresh schedule run at HEAD that warmed only cache-writing ui_suites jobs (motion jobs skipped) counts as warmed!
        sched_jobs = _history_jobs()
        for j in sched_jobs:
            if j["name"].startswith(("pion-app-ui-motion", "pion-app-pages-motion", "pion-app-replay-motion", "pion-client-core-contract")):
                j["conclusion"] = "skipped"
                j["steps"] = []
        got, logs = run_sched(
            [self.base(head, id=151, run_number=151, event="schedule", updated_at=fresh_ts)],
            {151: sched_jobs},
        )
        self.assertEqual(got, set(), logs)

        # 4. Fresh push at shas[1], followed by UI edit at shas[2] (HEAD) -> warms ONLY UI-affected cache-writing groups!
        got, logs = run_sched(
            [self.base(self.shas[1], id=150, run_number=150, updated_at=fresh_ts)],
            {150: _history_jobs()},
        )
        self.assertEqual(got, {"ui_check", "ui_smoke", "ui_suites", "host", "host_win", "fullstack"}, logs)

        # 5. Stale run (> 5 days old) -> warm all cache-writing groups.
        got, logs = run_sched(
            [self.base(head, id=150, run_number=150, updated_at=stale_ts)],
            {150: _history_jobs()},
        )
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)

        # 6. API error or HEAD mismatch -> fail-open warm all cache-writing groups.
        got, logs = run_sched([], fail=TimeoutError("api down"))
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)
        got, logs = run_sched([self.base(head, id=150, run_number=150, updated_at=fresh_ts)], {150: _history_jobs()}, sha="f" * 40)
        self.assertEqual(got, set(m.SCHEDULE_WARM_GROUPS), logs)

    def test_whole_and_partial_realsize_skips(self) -> None:
        a, b = self.pair()
        for groups in [ALL_KEYS, ("ui_suites", "fullstack"), ("fullstack",), ("ui_suites",)]:
            got, logs = self.run_main([b, a], {40: _history_jobs(), 50: _history_jobs(*groups)})
            self.assertEqual(got, set(), logs)
            self.assertEqual(self.gets, ["listing", 50, 40])
        for g, gates in [("fullstack", REALSIZE_FULLSTACK_STEPS), ("ui_suites", REALSIZE_UI_STEPS)]:
            for name in REALSIZE_UI_STEPS + REALSIZE_FULLSTACK_STEPS:
                for change in ("missing", "duplicate", "wrong"):
                    jobs = _history_jobs(g)
                    steps = next(j["steps"] for j in jobs if j["name"] == "pion-app-realsize")
                    step = next(s for s in steps if s["name"] == name)
                    if change == "missing":
                        steps.remove(step)
                    elif change == "duplicate":
                        steps.append(step)
                    else:
                        step["conclusion"] = "success" if name in gates else "skipped"
                    got, logs = self.run_main([b, a], {40: _history_jobs(), 50: jobs})
                    self.assertIn(g, got, (name, change, logs))
                    self.assertEqual(self.gets, ["listing", 50])

    def test_both_runs_and_plans_must_succeed_once(self) -> None:
        a, b = self.pair()
        jobs = {40: _history_jobs(), 50: _history_jobs("host")}
        for run in (a, b):
            for bad in (dict(conclusion="failure"), dict(conclusion="cancelled"), dict(run_attempt=2),
                        dict(run_attempt=None), dict(status="in_progress")):
                runs = [dict(r, **bad) if r is run else r for r in (b, a)]
                got, logs = self.run_main(runs, jobs)
                self.assertIn("host", got, (runs, logs))
                self.assertNotIn(40, self.gets)
            rid = run["id"]
            plan, *rest = jobs[rid]
            missing = dict(rest[-1])
            del missing["run_attempt"]
            got, logs = self.run_main([b, a], {**jobs, rid: [plan, *rest[:-1], missing]})
            self.assertEqual(got, {"host"}, logs)
            for bad in ([], [plan, plan], [dict(plan, conclusion="skipped")], [dict(plan, steps=[])],
                        [dict(plan, steps=plan["steps"] * 2)], [dict(plan, run_attempt=2)],
                        [dict(plan, steps=[{"name": PLAN_STEP, "conclusion": "skipped"}])]):
                got, logs = self.run_main([b, a], {**jobs, rid: bad + rest})
                self.assertEqual(got, {"host"}, logs)
        for n in (45, 55):
            cancelled = dict(a, id=n, run_number=n, conclusion="cancelled")
            got, logs = self.run_main([b, cancelled, a], {**jobs, n: []})
            self.assertIn("host", got, logs)
            self.assertNotIn(40, self.gets)

    def test_reuse_needs_strict_ancestry_and_one_complete_listing(self) -> None:
        a, b = self.pair()
        jobs = {40: _history_jobs(), 50: _history_jobs("host")}
        head = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "--detach", a["head_sha"])
        side = self.commit("docs/side")
        self.git("checkout", "-q", head)
        for bad in [dict(head_sha=sha) for sha in (head, b["head_sha"], side, "f" * 40, "bad")] + [
            dict(id=50), dict(run_number=50), dict(head_branch="dev"), dict(path="other.yml"),
            dict(event="pull_request"), dict(head_repository={"full_name": "fork/r"}),
        ]:
            got, logs = self.run_main([b, dict(a, **bad)], jobs)
            self.assertEqual(got, {"host"}, (bad, logs))
            self.assertEqual(self.gets, ["listing", 50])
        got, logs = self.run_main([b], jobs)
        self.assertEqual(got, {"host"}, logs)
        self.assertEqual(self.gets, ["listing", 50])
        for failure in (TimeoutError("deadline"), {"total_count": len(jobs[40]) + 1, "jobs": jobs[40]}):
            got, logs = self.run_main([b, a], {**jobs, 40: failure})
            self.assertEqual(got, {"host"}, logs)
            self.assertEqual(self.gets, ["listing", 50, 40])
        from unittest.mock import patch
        with patch("ci_plan_pion_ui.MAIN_DEADLINE_S", 0):
            got, logs = self.run_main([b, a], jobs)
        self.assertEqual(got, {"host"}, logs)
        self.assertEqual(self.gets, ["listing", 50])

    def test_missing_or_mixed_matrix_evidence_is_local_to_the_group(self) -> None:
        a, b = self.pair()
        jobs = {40: _history_jobs(), 50: _history_jobs("ui_suites", "host")}
        for rid, name in [(40, "pion-app-ui-motion (2/3)"), (50, "pion-app-ui-motion")]:
            row = next(j for j in jobs[rid] if j["name"] == name)
            rest = [j for j in jobs[rid] if j is not row]
            for bad in ([], [row, row], [dict(row, steps=None)], [dict(row, steps=[{}])],
                        [dict(row, steps=[{"conclusion": "failure"}])], [dict(row, conclusion="cancelled")],
                        [dict(row, status="queued")], [dict(row, name="pion-app-ui-motion (4/3)")]):
                got, logs = self.run_main([b, a], {**jobs, rid: rest + bad})
                self.assertIn("ui_suites", got, logs)
                if bad and bad[0].get("status") == "completed" and bad[0]["conclusion"] != "cancelled":
                    self.assertNotIn("host", got, logs)
        for rid, other, name in [(50, 40, "pion-app-ui-motion (1/3)"), (40, 50, "pion-app-ui-motion")]:
            mixed = jobs[rid] + [j for j in jobs[other] if j["name"] == name]
            got, logs = self.run_main([b, a], {**jobs, rid: mixed})
            self.assertEqual(got, {"ui_suites"}, logs)

    def test_both_diffs_count_even_if_head_restores_the_input(self) -> None:
        jobs = {40: _history_jobs(), 50: _history_jobs("host")}
        for path in ("pion/client-core/packages/words/src/w.pion", "pion/app/scripts/ci_plan_pion_ui.py",
                     ".github/workflows/pion-ui.yml", "scripts/unmapped.sh", "pion/app/TOOLCHAIN"):
            self.git("reset", "--hard", self.shas[-1])
            a, b = self.pair(path)
            got, logs = self.run_main([b, a], jobs)
            self.assertEqual(got, {"host"}, (path, logs))
            self.assertEqual(self.gets, ["listing", 50])
            self.git("revert", "--no-edit", b["head_sha"])
            got, logs = self.run_main([b, a], jobs)
            self.assertIn("host", got, (path, logs))
            self.assertEqual(self.gets, ["listing", 50])

    def test_cli_fails_open(self) -> None:
        env = dict(os.environ, GITHUB_RUN_ATTEMPT="1", GITHUB_SHA=self.git("rev-parse", "HEAD"))
        env.pop("GITHUB_REPOSITORY", None)
        proc = subprocess.run([sys.executable, PLANNER_SCRIPT, "--main", "--workflow", WORKFLOW_PATH],
                              cwd=self.tmp, env=env, capture_output=True, text=True, check=True)
        self.assertEqual(proc.stdout.split(), [f"{k}=true" for k in ALL_KEYS])
        self.assertIn("main plan failed", proc.stderr)
        proc = subprocess.run([sys.executable, PLANNER_SCRIPT, "--main", "--shadow", "--workflow", WORKFLOW_PATH],
                              cwd=self.tmp, env=env, capture_output=True, text=True, check=True)
        self.assertEqual(proc.stdout.split(), [f"{k}=true" for k in ALL_KEYS])

if __name__ == "__main__":
    unittest.main()
