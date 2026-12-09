#!/usr/bin/env python3
"""Unit tests for `pion/station/scripts/ci_plan_pion_station.py`."""
from __future__ import annotations

import os
import pathlib
import re
import sys
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/pion-station.yml"
sys.path.insert(0, str(SCRIPT_DIR))

import ci_plan_pion_station as planner  # noqa: E402

IMPORT_FROM_RE = re.compile(
    r"""(?m)^\s*(?:import|export)\b[^'";]*?\bfrom\s*['"](\.[^'"]+)['"]"""
)
IMPORT_BARE_RE = re.compile(r"""(?m)^\s*import\s+['"](\.[^'"]+)['"]""")
IMPORT_DYN_RE = re.compile(r"""\bimport\(\s*['"](\.[^'"]+)['"]\s*\)""")


def _resolve_relative_import(from_file: pathlib.Path, spec: str) -> pathlib.Path | None:
    base = (from_file.parent / spec).resolve()
    candidates = [base]
    if not base.suffix:
        candidates.extend(
            [
                base.with_suffix(".ts"),
                base.with_suffix(".mts"),
                base.with_suffix(".mjs"),
                base.with_suffix(".js"),
                base / "index.ts",
            ]
        )
    for cand in candidates:
        if cand.is_file():
            try:
                cand.relative_to(REPO_ROOT)
                return cand
            except ValueError:
                return None
    if spec.endswith(".js"):
        ts_cand = (from_file.parent / (spec[:-3] + ".ts")).resolve()
        if ts_cand.is_file():
            try:
                ts_cand.relative_to(REPO_ROOT)
                return ts_cand
            except ValueError:
                return None
    return None


def _direct_imports(path: pathlib.Path, cache: dict[pathlib.Path, list[pathlib.Path]]) -> list[pathlib.Path]:
    cached = cache.get(path)
    if cached is not None:
        return cached
    text = path.read_text(encoding="utf-8", errors="ignore")
    targets: list[pathlib.Path] = []
    seen: set[pathlib.Path] = set()
    for regex in (IMPORT_FROM_RE, IMPORT_BARE_RE, IMPORT_DYN_RE):
        for m in regex.finditer(text):
            target = _resolve_relative_import(path, m.group(1))
            if target is not None and target not in seen:
                seen.add(target)
                targets.append(target)
    cache[path] = targets
    return targets


def _import_closure(entry: pathlib.Path, cache: dict[pathlib.Path, list[pathlib.Path]]) -> set[str]:
    visited: set[pathlib.Path] = set()
    stack = [entry.resolve()]
    while stack:
        cur = stack.pop()
        if cur in visited or not cur.is_file():
            continue
        visited.add(cur)
        for target in _direct_imports(cur, cache):
            if target not in visited:
                stack.append(target)
    return {p.relative_to(REPO_ROOT).as_posix() for p in visited}


class TestCiPlanPionStation(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.gate_tests = planner.parse_workflow_gate_tests(cls.workflow_text)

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
        required_by_dep: dict[str, set[str]] = {}
        import_cache: dict[pathlib.Path, list[pathlib.Path]] = {}
        for test_path, gates in self.gate_tests.items():
            full = REPO_ROOT / test_path
            self.assertTrue(full.is_file(), f"missing workflow test file: {test_path}")
            for dep in _import_closure(full, import_cache):
                required_by_dep.setdefault(dep, set()).update(gates)

        self.assertGreaterEqual(len(required_by_dep), 200)
        for dep, required_gates in sorted(required_by_dep.items()):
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


if __name__ == "__main__":
    unittest.main()
