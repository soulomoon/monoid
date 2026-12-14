#!/usr/bin/env python3
"""Unit tests for `pion/station/scripts/ci_plan_pion_station.py`."""
from __future__ import annotations

import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
PLANNER_PATH = SCRIPT_DIR / "ci_plan_pion_station.py"
DOC = "pion/station/AGENTS.md"
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/pion-station.yml"
sys.path.insert(0, str(SCRIPT_DIR))

import ci_plan_pion_station as planner  # noqa: E402

IMPORT_FROM_RE = re.compile(
    r"""(?m)^\s*(?:import|export)\b[^'";]*?\bfrom\s*['"](\.[^'"]+)['"]"""
)
IMPORT_BARE_RE = re.compile(r"""(?m)^\s*import\s+['"](\.[^'"]+)['"]""")
IMPORT_DYN_RE = re.compile(r"""\bimport\(\s*['"](\.[^'"]+)['"]\s*\)""")


def _resolve_relative_import(from_file: str, spec: str) -> str | None:
    base = os.path.normpath(os.path.join(os.path.dirname(from_file), spec))
    candidates = [base]
    if not os.path.splitext(base)[1]:
        candidates.extend([base + ".ts", base + ".mts", base + ".mjs", base + ".js", os.path.join(base, "index.ts")])
    if spec.endswith(".js"):
        candidates.append(base[:-3] + ".ts")
    root = str(REPO_ROOT) + os.sep
    for cand in candidates:
        if os.path.isfile(cand):
            return cand if cand.startswith(root) else None
    return None


def _direct_imports(path: str, cache: dict[str, list[str]]) -> list[str]:
    cached = cache.get(path)
    if cached is not None:
        return cached
    targets: list[str] = []
    if path.endswith((".ts", ".mts", ".mjs", ".js")):
        with open(path, encoding="utf-8", errors="ignore") as f:
            text = f.read()
        for regex in (IMPORT_FROM_RE, IMPORT_BARE_RE, IMPORT_DYN_RE):
            for m in regex.finditer(text):
                target = _resolve_relative_import(path, m.group(1))
                if target is not None and target not in targets:
                    targets.append(target)
    cache[path] = targets
    return targets


def _import_closure(entry: pathlib.Path, cache: dict[str, list[str]]) -> set[str]:
    visited: set[str] = set()
    stack = [os.path.normpath(str(entry))]
    while stack:
        cur = stack.pop()
        if cur in visited:
            continue
        visited.add(cur)
        stack.extend(t for t in _direct_imports(cur, cache) if t not in visited)
    cut = len(str(REPO_ROOT)) + 1
    return {p[cut:].replace(os.sep, "/") for p in visited}


class TestCiPlanPionStation(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.gate_tests = planner.parse_workflow_gate_tests(cls.workflow_text)
        # Independent of the planner's own scan, so a pattern it misses cannot pass by itself.
        cls.required_by_dep: dict[str, set[str]] = {}
        cls.missing_tests: list[str] = []
        import_cache: dict[str, list[str]] = {}
        for test_path, gates in cls.gate_tests.items():
            full = REPO_ROOT / test_path
            if not full.is_file():
                cls.missing_tests.append(test_path)
                continue
            for dep in _import_closure(full, import_cache):
                cls.required_by_dep.setdefault(dep, set()).update(gates)

    def test_parses_all_five_gate_jobs(self) -> None:
        gates_seen = set().union(*self.gate_tests.values())
        self.assertEqual(gates_seen, set(planner.ALL_GATE_KEYS))
        self.assertGreaterEqual(len(self.gate_tests), 100)
        self.assertIn("pion/station-host/tests/e2e/builders-readers-parity.test.ts", self.gate_tests)
        self.assertIn("gate_data_1_replica", self.gate_tests["pion/station-host/tests/e2e/builders-readers-parity.test.ts"])

    def test_builders_readers_parity_paired_with_mb_packed_runs_gate_data_1_replica(self) -> None:
        res = planner.plan(
            [
                "pion/station-host/tests/e2e/builders-readers-parity.test.ts",
                "station/test/mb-packed.test.ts",
            ],
            self.gate_tests,
        )
        self.assertTrue(res["gate_data_1_replica"])
        self.assertTrue(res["gate_workers_sqlite"])
        self.assertTrue(res["any_gate"])

    def test_every_workflow_test_routes_only_to_owning_gates(self) -> None:
        for test_path, expected_gates in self.gate_tests.items():
            res = planner.plan([test_path], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], test_path)
            self.assertFalse(res["run_build_linux"], test_path)
            for gate_key in planner.ALL_GATE_KEYS:
                self.assertEqual(res[gate_key], gate_key in expected_gates, f"{test_path} -> {gate_key}")
            expected_natives = res["gate_w8_sessions_1"] or res["gate_w7_w8_sessions"]
            self.assertEqual(res["need_gate_natives"], expected_natives, test_path)
            self.assertTrue(res["any_gate"], test_path)

    def test_import_closure_of_all_gate_tests_never_misses_a_gate(self) -> None:
        """Every file transitively imported by any gate test must enable at least every gate that imports it."""
        self.assertEqual(self.missing_tests, [], "missing workflow test files")
        self.assertGreaterEqual(len(self.required_by_dep), 200)
        for dep, required_gates in sorted(self.required_by_dep.items()):
            # Pair with a known no-op doc so unrecognized deps cannot pass via fail-open.
            res = planner.plan([dep, "pion/station/AGENTS.md"], self.gate_tests)
            for gate_key in required_gates:
                self.assertTrue(
                    res[gate_key],
                    f"{dep} is imported by {gate_key} but planner skipped {gate_key}",
                )

    def test_main_and_all_enable_everything(self) -> None:
        for kw in ({"main": True}, {"force_all": True}):
            res = planner.plan(["station/test/read-tail.test.ts"], self.gate_tests, **kw)
            self.assertTrue(all(res.values()), kw)

    def test_empty_diff_and_unknown_only_fail_open(self) -> None:
        self.assertTrue(all(planner.plan([], self.gate_tests).values()))
        self.assertTrue(all(planner.plan(["some/unknown/trigger.txt"], self.gate_tests).values()))

    def test_non_base_codec_pion_base_runs_only_base_unit(self) -> None:
        res = planner.plan(["pion/base/packages/sql/src/db.pion"], self.gate_tests)
        self.assertTrue(res["run_pion_base_unit"])
        self.assertTrue(res["run_pion_unit"])
        self.assertFalse(res["run_pion_station_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertFalse(res["any_gate"])
        self.assertFalse(res["need_gate_natives"])

    def test_base_codec_runs_everything(self) -> None:
        res = planner.plan(["pion/base/packages/base_codec/src/json.pion"], self.gate_tests)
        self.assertTrue(all(res.values()))

    def test_pion_station_runs_station_unit_build_and_all_gates(self) -> None:
        res = planner.plan(["pion/station/packages/smoke/src/main.pion"], self.gate_tests)
        self.assertTrue(res["run_pion_station_unit"])
        self.assertFalse(res["run_pion_base_unit"])
        self.assertTrue(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertTrue(res[g])

    def test_pion_station_docs_only_skip_build_and_gates(self) -> None:
        for doc in (
            "pion/station/AGENTS.md",
            "pion/station/CLAUDE.md",
            "pion/station/README.md",
            "pion/station/docs/sessions-host-contract.md",
            "pion/station/packages/smoke/README.md",
        ):
            res = planner.plan([doc], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], doc)
            self.assertFalse(res["run_build_linux"], doc)
            self.assertFalse(res["any_gate"], doc)

    def test_readops_harness_runs_only_build_linux(self) -> None:
        res = planner.plan(
            ["pion/station-test-harness/packages/station_readops_harness/src/main.pion"],
            self.gate_tests,
        )
        self.assertFalse(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_client_shell_runs_build_and_all_gates(self) -> None:
        res = planner.plan(["client/shell/src/lib.rs"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertTrue(res[g])

    def test_station_native_runs_only_sessions_gates(self) -> None:
        res = planner.plan(["station/native/mesh/src/lib.rs"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertTrue(res["gate_w8_sessions_1"])
        self.assertTrue(res["gate_w7_w8_sessions"])
        self.assertTrue(res["need_gate_natives"])
        self.assertFalse(res["gate_data_2"])
        self.assertFalse(res["gate_data_1_replica"])
        self.assertFalse(res["gate_workers_sqlite"])

    def test_station_src_and_helpers_run_all_gates_without_pion_build(self) -> None:
        for path in (
            "station/src/replica/carry.ts",
            "station/src/sessions/live.ts",
            "station/src/vault/use-index.ts",
            "station/src/store/store.ts",
            "station/src/unlisted-internal.ts",
            "station/test/reference/backfill/archive-last.ts",
            "station/test/footprint-reference.ts",
            "station/test/pion-pinned.ts",
            "station/other-file.ts",
        ):
            res = planner.plan([path], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], path)
            self.assertFalse(res["run_build_linux"], path)
            for g in planner.ALL_GATE_KEYS:
                self.assertTrue(res[g], f"{path} -> {g}")

    def test_unrelated_file_alongside_targeted_test_does_not_widen(self) -> None:
        res = planner.plan(
            ["docs/operations.md", "apps/mbui/README.md", "station/test/read-tail.test.ts"],
            self.gate_tests,
        )
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertTrue(res["gate_data_2"])
        self.assertFalse(res["gate_data_1_replica"])
        self.assertFalse(res["gate_workers_sqlite"])
        self.assertFalse(res["gate_w8_sessions_1"])
        self.assertFalse(res["gate_w7_w8_sessions"])

    def test_planner_test_only_skips_all_downstream_vms(self) -> None:
        res = planner.plan(["pion/station/scripts/test_ci_plan_pion_station.py"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_workflow_or_planner_edit_runs_everything_even_combined_with_test(self) -> None:
        for p in (
            ".github/workflows/pion-station.yml",
            "./.github/workflows/pion-station.yml",
            "pion/station/scripts/ci_plan_pion_station.py",
        ):
            for paths in ([p], [p, "station/test/read-tail.test.ts"]):
                res = planner.plan(paths, self.gate_tests)
                self.assertTrue(all(res.values()), paths)

    def test_moved_shared_file_routes_by_imports_not_path_prefixes(self) -> None:
        """#12171 moved client/core-ts/src/whitespace.ts to client/whitespace.ts and #12205 moved it to shared/whitespace.ts; the planner must follow."""
        required = self.required_by_dep.get("shared/whitespace.ts", set())
        self.assertIn("gate_workers_sqlite", required)
        res = planner.plan(["shared/whitespace.ts", DOC], self.gate_tests)
        for gate_key in required:
            self.assertTrue(res[gate_key], gate_key)
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        source = PLANNER_PATH.read_text(encoding="utf-8")
        for prefix in ('"client/core-ts/', '"client/i18n/', '"shared/', "shared/whitespace.ts", "client/whitespace.ts"):
            self.assertNotIn(prefix, source)


def _write(root: pathlib.Path, rel: str, text: str = "") -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


SYNTHETIC_WORKFLOW = """name: pion-station
jobs:
  plan:
    steps:
      - run: python3 pion/station/scripts/ci_plan_pion_station.py
  gate-data-2:
    steps:
      - run: node --test station/test/a.test.ts station/test/chain.test.ts
  gate-w8-sessions-1:
    steps:
      - run: node --test station/test/b.test.ts station/test/barrel.test.ts
  gate-workers-sqlite:
    steps:
      - run: node --test pion/station-host/tests/e2e/c.test.ts
"""


class TestImportClosureSynthetic(unittest.TestCase):
    """The planner's import closure on a small repository built for each case."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self._tmp.name).resolve()
        _write(self.root, ".github/workflows/pion-station.yml", SYNTHETIC_WORKFLOW)
        _write(self.root, DOC, "# docs\n")
        _write(self.root, "station/src/main.ts", "import { only } from '../../ext/only.ts';\nonly();\n")
        _write(self.root, "ext/only.ts", "export const only = () => 1;\n")
        _write(self.root, "station/test/a.test.ts", "import { util } from '../../moved_pkg/util.ts';\nutil();\n")
        _write(self.root, "moved_pkg/util.ts", "export const util = () => 1;\n")
        _write(self.root, "station/test/b.test.ts", "import { gone } from '../../lib/gone.js';\ngone();\n")
        _write(
            self.root,
            "station/test/chain.test.ts",
            "import {\n  first,\n  type Second,\n} from \"../../chain/one.ts\";\nfirst();\n",
        )
        _write(self.root, "chain/one.ts", "export * from './two.js';\nexport const first = () => 1;\n")
        _write(self.root, "chain/two.ts", "export const load = () => import('./three');\n")
        _write(self.root, "chain/three/index.ts", "const four = require('../four.cjs');\nexport default four;\n")
        _write(
            self.root,
            "chain/four.cjs",
            "const w = new URL('./worker.ts', import.meta.url);\nconst decoy = './decoy.ts';\nmodule.exports = w;\n",
        )
        _write(self.root, "chain/worker.ts", "import './side.mjs';\n")
        _write(self.root, "chain/side.mjs", "export {};\n")
        _write(self.root, "chain/decoy.ts", "export {};\n")
        _write(self.root, "pion/station-host/tests/e2e/c.test.ts", "import '../../../../e2e_only/x.ts';\n")
        _write(self.root, "e2e_only/x.ts", "export {};\n")
        _write(self.root, "station/test/barrel.test.ts", "import { here } from '../../pkg/sub';\nimport '../../old_dir';\n")
        _write(self.root, "pkg/sub/index.ts", "import { up } from '..';\nexport { near } from '.';\n")
        _write(self.root, "pkg/index.ts", "export const up = 1;\n")
        workflow = (self.root / ".github/workflows/pion-station.yml").read_text(encoding="utf-8")
        self.gate_tests = planner.parse_workflow_gate_tests(workflow)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _gates(self, *paths: str) -> set[str]:
        res = planner.plan([*paths, DOC], self.gate_tests, repo_root=self.root)
        self.assertFalse(res["run_pion_unit"], paths)
        self.assertFalse(res["run_build_linux"], paths)
        return {k for k in planner.ALL_GATE_KEYS if res[k]}

    def test_file_in_new_top_level_directory_routes_to_its_importing_gate_only(self) -> None:
        self.assertEqual(self._gates("moved_pkg/util.ts"), {"gate_data_2"})
        self.assertEqual(self._gates("e2e_only/x.ts"), {"gate_workers_sqlite"})

    def test_multi_hop_imports_of_every_form_route_to_the_gate(self) -> None:
        for path in (
            "chain/one.ts",  # multi-line `import { ... } from`
            "chain/two.ts",  # `export * from './two.js'` names two.ts
            "chain/three/index.ts",  # dynamic import of a directory
            "chain/four.cjs",  # require()
            "chain/worker.ts",  # new URL(..., import.meta.url)
            "chain/side.mjs",  # bare import
        ):
            self.assertEqual(self._gates(path), {"gate_data_2"}, path)

    def test_directory_barrels_and_deleted_barrels_route(self) -> None:
        # `from '..'` and `from '.'` name the directory's index.
        self.assertEqual(self._gates("pkg/index.ts"), {"gate_w8_sessions_1"})
        # `'.'` in pkg/sub names pkg/sub/index.ts itself; `'../../old_dir'` names a deleted directory barrel.
        self.assertEqual(self._gates("pkg/sub/index.ts"), {"gate_w8_sessions_1"})
        self.assertFalse((self.root / "old_dir").exists())
        self.assertEqual(self._gates("old_dir/index.ts"), {"gate_w8_sessions_1"})

    def test_string_that_is_not_an_import_does_not_route(self) -> None:
        self.assertEqual(self._gates("chain/decoy.ts"), set())

    def test_deleted_file_still_imported_routes_to_the_gate(self) -> None:
        self.assertFalse((self.root / "lib/gone.ts").exists())
        self.assertEqual(self._gates("lib/gone.ts"), {"gate_w8_sessions_1"})
        self.assertEqual(self._gates("lib/gone.js"), {"gate_w8_sessions_1"})

    def test_file_only_station_src_loads_runs_every_gate(self) -> None:
        self.assertEqual(self._gates("ext/only.ts"), set(planner.ALL_GATE_KEYS))

    def test_resolver_remaps_typescript_esm_suffixes(self) -> None:
        one = self.root / "chain/one.ts"
        self.assertEqual(planner.resolve_relative_import(one, "./two.js", self.root), self.root / "chain/two.ts")
        self.assertEqual(planner.resolve_relative_import(one, "./three", self.root), self.root / "chain/three/index.ts")
        self.assertEqual(planner.resolve_relative_import(one, "./two.js?raw#x", self.root), self.root / "chain/two.ts")
        self.assertIsNone(planner.resolve_relative_import(one, "./missing.js", self.root))
        self.assertIsNone(planner.resolve_relative_import(one, "../../../outside.ts", self.root))

    def test_missing_repo_or_workflow_test_fails_open(self) -> None:
        res = planner.plan(["moved_pkg/util.ts", DOC], self.gate_tests, repo_root=self.root / "nowhere")
        self.assertTrue(all(res.values()))
        (self.root / "station/test/a.test.ts").unlink()
        res = planner.plan(["moved_pkg/util.ts", DOC], self.gate_tests, repo_root=self.root)
        self.assertTrue(all(res.values()))

    def test_cli_nul_end_to_end(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(PLANNER_PATH), "--nul", "--workflow", str(self.root / ".github/workflows/pion-station.yml")],
            input=b"moved_pkg/util.ts\0pion/station/AGENTS.md\0",
            capture_output=True,
            check=True,
            cwd=self.root,
        )
        out = dict(line.split("=", 1) for line in proc.stdout.decode().splitlines())
        self.assertEqual(set(out), set(planner.ALL_OUTPUT_KEYS))
        self.assertEqual(out["gate_data_2"], "true")
        for k in ("gate_data_1_replica", "gate_workers_sqlite", "gate_w8_sessions_1", "gate_w7_w8_sessions"):
            self.assertEqual(out[k], "false", k)
        self.assertEqual(out["run_build_linux"], "false")
        self.assertEqual(out["any_gate"], "true")


if __name__ == "__main__":
    unittest.main()
