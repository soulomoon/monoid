#!/usr/bin/env python3
"""Self-tests for `ci_run_sharded_tests.py`
using the real pinned `pionc`.

Verifies:
1. Premature `_Exit(0)` + `panic` batch counterexample (Round-2 repro):
   batch [pass, _Exit(0), panic] MUST exit 1 with passed=1, unexpected_failed=2.
2. Zero-match `--include-file-substr` MUST exit 2 (never silent 0/0 green).
3. Missing package dir MUST exit 2.
4. Allowlist signature mismatch (wrong expected assertion line) MUST exit 1.
5. Exact allowlist signature match on [pass, panic] exits 0 with expected_upstream_red=1.
6. Allowlisted test that unexpectedly passes emits `::notice::`.
7. Geometric regression prefix counterexample (`346×8` allowlisted vs `346×80` actual,
   Round-3 repro): MUST exit 1 (`KNOWN-FAIL SIGNATURE MISMATCH`).
8. Target-gated non-native test file (`["wasm32"]`) sorted alphabetically BEFORE a
   failing native test file (Round-3 repro): MUST select the failing native test and
   exit 1 (NEVER shift onto the adjacent passing test).
9. Allowlisted known-fail tests run in 1-test chunks, never splitting normal batches.
10. `--fps 60,120` parses positive ints, rejects invalid values (exit 2), and passes
    `MBUI_TEST_FPS` per pass into `run_chunk` (both batch and isolated fallback).
"""
from __future__ import annotations
import json
import os
import shutil
import subprocess
import sys
import tempfile


SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, "..", "..", ".."))
RUNNER = os.path.join(SCRIPT_DIR, "ci_run_sharded_tests.py")


def run_runner(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, RUNNER] + args,
        capture_output=True,
        text=True,
        env=env,
    )


def main() -> int:
    env = os.environ.copy()
    with tempfile.TemporaryDirectory(prefix="test-sharded-runner-") as tmp:
        pkg = os.path.join(tmp, "pkg")
        os.makedirs(os.path.join(pkg, "src"))
        os.makedirs(os.path.join(pkg, "native"))
        open(os.path.join(pkg, "pion.toml"), "w").write(
            '[package]\nname = "shard_selftest"\nversion = "0.1.0"\n\n'
            '[link.linux]\nc_sources = ["native/early_exit.c"]\n\n'
            '[link.macos]\nc_sources = ["native/early_exit.c"]\n'
        )
        open(os.path.join(pkg, "native", "early_exit.c"), "w").write(
            "#include <unistd.h>\nvoid pion_selftest_exit0(void) { _exit(0); }\n"
        )
        open(os.path.join(pkg, "src", "a_suite_test.pion"), "w").write(
            'extern "C" fn c_exit0() -> Unit = "pion_selftest_exit0"\n\n'
            'test "case_pass" {\n'
            "  let x = 1 + 1\n"
            '  if x != 2 { panic("math broke") }\n'
            "}\n\n"
            'test "case_early_exit" {\n'
            "  c_exit0()\n"
            "}\n\n"
            'test "case_panic" {\n'
            '  panic("fail: expected_exact_needle_42")\n'
            "}\n"
        )
        open(os.path.join(pkg, "src", "b_clean_test.pion"), "w").write(
            'test "clean_pass" {\n'
            '  if 2 + 2 != 4 { panic("bad") }\n'
            "}\n\n"
            'test "clean_known_panic" {\n'
            '  panic("assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80\\nsecond line")\n'
            "}\n"
        )

        # 1) Counterexample: [case_pass, case_early_exit (_exit(0)), case_panic] in one batch
        r1 = run_runner([pkg, "--shard", "1/1", "--include-file-substr", "a_suite", "--chunk-size", "8", "--jobs", "1"], env)
        if r1.returncode != 1 or "passed=1, expected_upstream_red=0, unexpected_failed=2" not in r1.stdout:
            sys.stderr.write(f"CASE 1 FAILED (rc={r1.returncode}):\n{r1.stdout}\n{r1.stderr}\n")
            return 1
        if "premature exit(0)" not in r1.stdout:
            sys.stderr.write(f"CASE 1 MISSING premature exit(0) diagnostic:\n{r1.stdout}\n")
            return 1
        print("PASS 1/10: premature _exit(0) + panic batch rejected (passed=1, unexpected_failed=2)")

        # 2) Zero-match filter -> exit 2
        r2 = run_runner([pkg, "--shard", "1/1", "--include-file-substr", "does_not_exist"], env)
        if r2.returncode != 2:
            sys.stderr.write(f"CASE 2 FAILED (expected rc=2, got {r2.returncode}):\n{r2.stdout}\n{r2.stderr}\n")
            return 1
        print("PASS 2/10: zero-match filter rejected (exit 2)")
        # 2b) Mixed matched + unmatched --include-file-substr -> MUST exit 2 (no silent dropped selector)
        r2b = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--include-file-substr", "does_not_exist"],
            env,
        )
        if r2b.returncode != 2 or "does_not_exist" not in r2b.stderr:
            sys.stderr.write(
                f"CASE 2b FAILED (expected rc=2 with unmatched selector in stderr, got {r2b.returncode}):\n{r2b.stdout}\n{r2b.stderr}\n"
            )
            return 1
        print("PASS 2b: mixed matched + unmatched --include-file-substr exits 2")

        # 2c) --include-file exact basename matching with real pionc:
        # extra_alpha_test.pion panics if selected, proving --include-file alpha_test.pion
        # never matches its superstring neighbor, rejects unmatched/excluded selectors before build,
        # and unions cleanly with --include-file-substr.
        exact_pkg = os.path.join(tmp, "pkg_exact")
        os.makedirs(os.path.join(exact_pkg, "src"))
        with open(os.path.join(exact_pkg, "pion.toml"), "w") as f:
            f.write("[package]\nname = \"pkg_exact\"\nversion = \"0.1.0\"\n")
        with open(os.path.join(exact_pkg, "src", "alpha_test.pion"), "w") as f:
            f.write("test \"exact_alpha\" { () }\n")
        with open(os.path.join(exact_pkg, "src", "beta_test.pion"), "w") as f:
            f.write("test \"exact_beta\" { () }\n")
        with open(os.path.join(exact_pkg, "src", "extra_alpha_test.pion"), "w") as f:
            f.write("test \"extra_alpha_must_not_run\" { panic(\"extra_alpha_must_not_run\") }\n")
        r2c_bad = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--include-file", "missing_test.pion"],
            env,
        )
        if r2c_bad.returncode != 2 or "missing_test.pion" not in r2c_bad.stderr:
            sys.stderr.write(f"CASE 2c-bad FAILED (rc={r2c_bad.returncode}):\n{r2c_bad.stdout}\n{r2c_bad.stderr}\n")
            return 1
        r2c_excl = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--exclude-file-substr", "alpha"],
            env,
        )
        if r2c_excl.returncode != 2 or "alpha_test.pion" not in r2c_excl.stderr:
            sys.stderr.write(f"CASE 2c-excl FAILED (rc={r2c_excl.returncode}):\n{r2c_excl.stdout}\n{r2c_excl.stderr}\n")
            return 1
        r2c_ok = run_runner([exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion"], env)
        if r2c_ok.returncode != 0 or "1/1 tests (total pkg tests=3" not in r2c_ok.stdout:
            sys.stderr.write(f"CASE 2c-exact FAILED (rc={r2c_ok.returncode}):\n{r2c_ok.stdout}\n{r2c_ok.stderr}\n")
            return 1
        r2c_union = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--include-file-substr", "beta_test"],
            env,
        )
        if r2c_union.returncode != 0 or "2/2 tests (total pkg tests=3" not in r2c_union.stdout:
            sys.stderr.write(f"CASE 2c-union FAILED (rc={r2c_union.returncode}):\n{r2c_union.stdout}\n{r2c_union.stderr}\n")
            return 1
        r2c_sub = run_runner([exact_pkg, "--shard", "1/1", "--include-file-substr", "alpha_test"], env)
        if r2c_sub.returncode != 1 or "extra_alpha_must_not_run" not in r2c_sub.stdout:
            sys.stderr.write(f"CASE 2c-substr-neg FAILED (rc={r2c_sub.returncode}):\n{r2c_sub.stdout}\n{r2c_sub.stderr}\n")
            return 1
        print("PASS 2c: --include-file exact basename matching, validation, and union with --include-file-substr")

        # 3) Missing package -> exit 2
        r3 = run_runner([os.path.join(tmp, "missing_pkg"), "--shard", "1/1"], env)
        if r3.returncode != 2:
            sys.stderr.write(f"CASE 3 FAILED (expected rc=2, got {r3.returncode}):\n{r3.stdout}\n{r3.stderr}\n")
            return 1
        print("PASS 3/10: missing package dir rejected (exit 2)")

        # 4) Allowlist with WRONG signature -> exit 1
        wrong_allow = os.path.join(tmp, "wrong_allow.json")
        json.dump(
            {"tests": {"clean_known_panic": {"expected_lines": ["different_reason", "second line"]}}},
            open(wrong_allow, "w"),
        )
        r4 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", wrong_allow, "--jobs", "1"],
            env,
        )
        if r4.returncode != 1 or "KNOWN-FAIL SIGNATURE MISMATCH" not in r4.stdout:
            sys.stderr.write(f"CASE 4 FAILED (rc={r4.returncode}):\n{r4.stdout}\n{r4.stderr}\n")
            return 1
        print("PASS 4/10: allowlist failure-signature mismatch rejected (exit 1)")

        # 5) Allowlist with EXACT ordered lines -> exit 0, expected_upstream_red=1
        exact_allow = os.path.join(tmp, "exact_allow.json")
        json.dump(
            {
                "tests": {
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80",
                            "second line",
                        ]
                    }
                }
            },
            open(exact_allow, "w"),
        )
        r5 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", exact_allow, "--jobs", "1"],
            env,
        )
        if r5.returncode != 0 or "passed=1, expected_upstream_red=1, unexpected_failed=0" not in r5.stdout:
            sys.stderr.write(f"CASE 5 FAILED (rc={r5.returncode}):\n{r5.stdout}\n{r5.stderr}\n")
            return 1
        print("PASS 5/10: exact ordered-line allowlist signature accepted (passed=1, expected_upstream_red=1)")

        # 6) Allowlisted test that now passes -> emits ::notice::
        pass_allow = os.path.join(tmp, "pass_allow.json")
        json.dump(
            {
                "tests": {
                    "clean_pass": {"expected_lines": ["never"]},
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80",
                            "second line",
                        ]
                    },
                }
            },
            open(pass_allow, "w"),
        )
        r6 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", pass_allow, "--jobs", "1"],
            env,
        )
        if r6.returncode != 0 or "::notice::Known upstream-red test now PASSES" not in r6.stdout:
            sys.stderr.write(f"CASE 6 FAILED (rc={r6.returncode}):\n{r6.stdout}\n{r6.stderr}\n")
            return 1
        print("PASS 6/10: newly passing allowlisted test emits ::notice::")

        # 7) Geometric regression counterexample: `346×8` allowlisted vs `346×80` actual -> MUST exit 1
        prefix_allow = os.path.join(tmp, "prefix_allow.json")
        json.dump(
            {
                "tests": {
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×8",
                            "second line",
                        ]
                    }
                }
            },
            open(prefix_allow, "w"),
        )
        r7 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", prefix_allow, "--jobs", "1"],
            env,
        )
        if r7.returncode != 1 or "KNOWN-FAIL SIGNATURE MISMATCH" not in r7.stdout:
            sys.stderr.write(f"CASE 7 FAILED (rc={r7.returncode}):\n{r7.stdout}\n{r7.stderr}\n")
            return 1
        print("PASS 7/10: geometric regression (346×8 allowlisted vs 346×80 actual) rejected (exit 1)")

        # 8) Target-gated non-native test file alphabetically BEFORE a failing native test file -> MUST exit 1
        tpkg = os.path.join(tmp, "target_pkg")
        os.makedirs(os.path.join(tpkg, "src"))
        open(os.path.join(tpkg, "pion.toml"), "w").write(
            '[package]\nname = "target_shift_selftest"\nversion = "0.1.0"\n\n'
            '[targets]\n"src/a_wasm_only_test.pion" = ["wasm32", "wasm"]\n'
        )
        open(os.path.join(tpkg, "src", "a_wasm_only_test.pion"), "w").write(
            'test "wasm_only_test" {\n  ()\n}\n'
        )
        open(os.path.join(tpkg, "src", "b_native_fail_test.pion"), "w").write(
            'test "native_fail" {\n  panic("must fail native")\n}\n'
        )
        open(os.path.join(tpkg, "src", "c_native_pass_test.pion"), "w").write(
            'test "native_pass" {\n  ()\n}\n'
        )
        r8 = run_runner(
            [tpkg, "--shard", "1/1", "--include-file-substr", "b_native_fail", "--jobs", "1"],
            env,
        )
        if r8.returncode != 1 or "passed=0, expected_upstream_red=0, unexpected_failed=1" not in r8.stdout:
            sys.stderr.write(f"CASE 8 FAILED (rc={r8.returncode}):\n{r8.stdout}\n{r8.stderr}\n")
            return 1
        print("PASS 8/10: wasm32-only file before native test preserves exact index via [targets]+testmeta (exit 1)")

        # 9) Known-fail and heavy tests are isolated into 1-test chunks so normal passing batches never re-run
        sys.path.insert(0, SCRIPT_DIR)
        import ci_run_sharded_tests as runner_mod
        sample_tests = [(i, "f.pion", f"t{i}") for i in range(6)]
        weighted_chunks = runner_mod.build_chunks(
            sample_tests, 4, {"t1": {"expected_lines": ["x"]}, "t4": {"expected_lines": ["y"]}}
        )
        chunks = [c for _, c in weighted_chunks]
        if chunks != [[(1, "t1")], [(4, "t4")], [(0, "t0"), (2, "t2"), (3, "t3"), (5, "t5")]]:
            sys.stderr.write(f"CASE 9 FAILED: unexpected chunks={chunks}\n")
            return 1
        print("PASS 9/12: known-fail tests isolated into 1-test chunks without splitting normal batches")

        # 10) --fps parsing, CLI validation (exit 2), and per-pass MBUI_TEST_FPS env propagation
        if runner_mod.parse_fps_list(None) != [None] or runner_mod.parse_fps_list("60, 120") != [60, 120]:
            sys.stderr.write("CASE 10 FAILED: parse_fps_list mismatch\n")
            return 1
        for bad in ("", " ", "0", "-60", "60,abc"):
            try:
                runner_mod.parse_fps_list(bad)
                sys.stderr.write(f"CASE 10 FAILED: parse_fps_list({bad!r}) did not raise\n")
                return 1
            except ValueError:
                pass
        r10_bad = run_runner([tpkg, "--shard", "1/1", "--fps", "0"], env)
        if r10_bad.returncode != 2:
            sys.stderr.write(f"CASE 10 FAILED: invalid --fps expected exit 2, got {r10_bad.returncode}\n")
            return 1
        fake_bin = os.path.join(os.path.dirname(tpkg), "fake_fps_testbin.py")
        open(fake_bin, "w").write("\n".join([
            "#!/usr/bin/env python3",
            "import os, sys",
            "tok = sys.argv[2]",
            "ids = sys.argv[3:]",
            "fps = os.environ.get('MBUI_TEST_FPS', '')",
            "if fps != '120':",
            "    print(f'wrong fps={fps}', file=sys.stderr)",
            "    sys.exit(1)",
            "print(tok)",
            "for _ in ids:",
            "    print(tok)",
        ]) + "\n")
        os.chmod(fake_bin, 0o755)
        res_ok = runner_mod.run_chunk(fake_bin, [(0, "t0"), (1, "t1")], env=dict(os.environ, MBUI_TEST_FPS="120"))
        res_bad = runner_mod.run_chunk(fake_bin, [(0, "t0"), (1, "t1")], env=dict(os.environ, MBUI_TEST_FPS="60"))
        if [(n, ok) for n, ok, _, _ in res_ok] != [("t0", True), ("t1", True)] or [(n, ok) for n, ok, _, _ in res_bad] != [("t0", False), ("t1", False)] or "wrong fps=60" not in res_bad[0][3]:
            sys.stderr.write(f"CASE 10 FAILED: res_ok={res_ok} res_bad={res_bad}\n")
            return 1
        print("PASS 10/12: --fps parses/validates and propagates MBUI_TEST_FPS per pass (batch & fallback)")

        # 11) --weights-file LPT partitioning (exact disjoint union), heavy-singleton isolation, and invalid weight rejection
        w_file = os.path.join(tmp, "weights.json")
        json.dump(
            {
                "heavy_singleton_s": 15.0,
                "tests": {"a.pion::t0": 80.0, "a.pion::t1": 50.0, "a.pion::t2": 40.0},
                "files": {"a.pion": 5.0},
            },
            open(w_file, "w"),
        )
        hs, tw, fw = runner_mod.load_weights(w_file)
        items = [(i, "a.pion", f"t{i}") for i in range(6)]
        s1 = runner_mod.partition_tests(items, 1, 2, tw, fw)
        s2 = runner_mod.partition_tests(items, 2, 2, tw, fw)
        union_ids = sorted(x[0] for x in s1 + s2)
        if union_ids != list(range(6)) or len(s1) + len(s2) != 6:
            sys.stderr.write(f"CASE 11 FAILED: LPT partition lost/duplicated tests: s1={s1}, s2={s2}\n")
            return 1
        # t0 (80) must be separated from t1 (50) + t2 (40) across the 2 shards
        s1_names = {x[2] for x in s1}
        s2_names = {x[2] for x in s2}
        if not (("t0" in s1_names and "t1" in s2_names and "t2" in s2_names) or ("t0" in s2_names and "t1" in s1_names and "t2" in s1_names)):
            sys.stderr.write(f"CASE 11 FAILED: heavy tests not balanced across shards: s1={s1_names}, s2={s2_names}\n")
            return 1
        wchunks = runner_mod.build_chunks(items, 4, {}, heavy_singleton_s=hs, tests_w=tw, files_w=fw)
        if [c for _, c in wchunks[:3]] != [[(0, "t0")], [(1, "t1")], [(2, "t2")]]:
            sys.stderr.write(f"CASE 11 FAILED: heavy singletons not isolated heaviest-first: {wchunks}\n")
            return 1
        bad_w = os.path.join(tmp, "bad_weights.json")
        json.dump({"tests": {"a.pion::t0": -1.0}}, open(bad_w, "w"))
        r11_bad = run_runner([exact_pkg, "--shard", "1/1", "--weights-file", bad_w], env)
        if r11_bad.returncode != 2:
            sys.stderr.write(f"CASE 11 FAILED: invalid weights expected exit 2, got {r11_bad.returncode}\n")
            return 1
        print("PASS 11/12: --weights-file LPT sharding, heavy-singleton isolation, and invalid weight rejection")

        # 12) --save-testbin and --reuse-testbin round-trip + fail-closed mismatch/exclusivity checks
        saved_bin = os.path.join(tmp, "saved", "exact.testbin")
        r12_save = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "alpha_test.pion", "--save-testbin", saved_bin],
            env,
        )
        if r12_save.returncode != 0 or not os.path.isfile(saved_bin):
            sys.stderr.write(f"CASE 12-save FAILED (rc={r12_save.returncode}):\n{r12_save.stdout}\n{r12_save.stderr}\n")
            return 1
        r12_reuse = run_runner(
            [exact_pkg, "--shard", "1/1", "--include-file", "beta_test.pion", "--reuse-testbin", saved_bin],
            env,
        )
        if r12_reuse.returncode != 0 or "passed=1" not in r12_reuse.stdout:
            sys.stderr.write(f"CASE 12-reuse FAILED (rc={r12_reuse.returncode}):\n{r12_reuse.stdout}\n{r12_reuse.stderr}\n")
            return 1
        r12_both = run_runner(
            [exact_pkg, "--shard", "1/1", "--save-testbin", saved_bin, "--reuse-testbin", saved_bin],
            env,
        )
        if r12_both.returncode != 2:
            sys.stderr.write(f"CASE 12-both FAILED: expected exit 2, got {r12_both.returncode}\n")
            return 1
        r12_wrong_pkg = run_runner([tpkg, "--shard", "1/1", "--reuse-testbin", saved_bin], env)
        if r12_wrong_pkg.returncode != 2:
            sys.stderr.write(f"CASE 12-wrong-pkg FAILED: expected exit 2, got {r12_wrong_pkg.returncode}\n")
            return 1
        # Missing companion metadata -> exit 2
        no_meta_bin = os.path.join(tmp, "saved", "no_meta.testbin")
        shutil.copy2(saved_bin, no_meta_bin)
        os.chmod(no_meta_bin, 0o755)
        r12_no_meta = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", no_meta_bin], env)
        if r12_no_meta.returncode != 2:
            sys.stderr.write(f"CASE 12-no-meta FAILED: expected exit 2, got {r12_no_meta.returncode}\n")
            return 1
        # Mismatched test list in companion metadata -> exit 2
        bad_tests_bin = os.path.join(tmp, "saved", "bad_tests.testbin")
        shutil.copy2(saved_bin, bad_tests_bin)
        os.chmod(bad_tests_bin, 0o755)
        orig_meta = json.load(open(runner_mod.testbin_meta_path(saved_bin), encoding="utf-8"))
        bad_meta = dict(orig_meta, tests=["stale test"])
        json.dump(bad_meta, open(runner_mod.testbin_meta_path(bad_tests_bin), "w", encoding="utf-8"))
        r12_bad_tests = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", bad_tests_bin], env)
        if r12_bad_tests.returncode != 2:
            sys.stderr.write(f"CASE 12-bad-tests FAILED: expected exit 2, got {r12_bad_tests.returncode}\n")
            return 1
        # Tampered binary (binary_sha256 mismatch) -> exit 2
        tampered_bin = os.path.join(tmp, "saved", "tampered.testbin")
        open(tampered_bin, "wb").write(b"#!/bin/sh\nexit 0\n")
        os.chmod(tampered_bin, 0o755)
        json.dump(orig_meta, open(runner_mod.testbin_meta_path(tampered_bin), "w", encoding="utf-8"))
        r12_tampered = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", tampered_bin], env)
        if r12_tampered.returncode != 2:
            sys.stderr.write(f"CASE 12-tampered FAILED: expected exit 2, got {r12_tampered.returncode}\n")
            return 1
        # Non-executable binary -> exit 2
        no_exec_bin = os.path.join(tmp, "saved", "no_exec.testbin")
        shutil.copy2(saved_bin, no_exec_bin)
        os.chmod(no_exec_bin, 0o644)
        json.dump(orig_meta, open(runner_mod.testbin_meta_path(no_exec_bin), "w", encoding="utf-8"))
        r12_no_exec = run_runner([exact_pkg, "--shard", "1/1", "--reuse-testbin", no_exec_bin], env)
        if r12_no_exec.returncode != 2:
            sys.stderr.write(f"CASE 12-no-exec FAILED: expected exit 2, got {r12_no_exec.returncode}\n")
            return 1
        print("PASS 12/12: --save-testbin / --reuse-testbin reuse and fail-closed metadata checks")

        # 13) prepare_isolated_cas shares sibling git cache and obj/sig/rt/usig/hstat while keeping pins/priv_obj/testbin/testmeta real dirs
        pion_root = os.path.join(tmp, "pion_home")
        sibling_git = os.path.join(pion_root, "git")
        cas_root = os.path.join(pion_root, "cas")
        os.makedirs(sibling_git)
        os.makedirs(cas_root)
        iso_tmp_a = os.path.join(tmp, "iso_a")
        os.makedirs(iso_tmp_a)
        iso_a, tb_a, tm_a = runner_mod.prepare_isolated_cas(cas_root, iso_tmp_a)
        if os.path.realpath(os.path.join(iso_a, "git")) != os.path.realpath(sibling_git):
            sys.stderr.write(f"CASE 13-sibling-git FAILED: {os.path.realpath(os.path.join(iso_a, 'git'))} != {os.path.realpath(sibling_git)}\n")
            return 1
        for sub in ("obj", "sig", "ccver", "ssa", "bin", "rt", "usig", "hstat"):
            if os.path.realpath(os.path.join(iso_a, sub)) != os.path.realpath(os.path.join(cas_root, sub)):
                sys.stderr.write(f"CASE 13-sub FAILED for {sub}\n")
                return 1
        for real_sub in ("pins", "priv_obj", "testbin", "testmeta"):
            p = os.path.join(iso_a, real_sub)
            if not os.path.isdir(p) or os.path.islink(p):
                sys.stderr.write(f"CASE 13-real-dir FAILED: {real_sub} must be a real directory, not a symlink\n")
                return 1
        if os.path.islink(tb_a) or os.path.islink(tm_a):
            sys.stderr.write("CASE 13-isolated FAILED: testbin/testmeta must not be symlinks\n")
            return 1
        # When cas_dir itself has a git/ subdir, prefer it over sibling
        cas_with_git = os.path.join(pion_root, "custom_cas")
        os.makedirs(os.path.join(cas_with_git, "git"))
        iso_tmp_b = os.path.join(tmp, "iso_b")
        os.makedirs(iso_tmp_b)
        iso_b, _, _ = runner_mod.prepare_isolated_cas(cas_with_git, iso_tmp_b)
        if os.path.realpath(os.path.join(iso_b, "git")) != os.path.realpath(os.path.join(cas_with_git, "git")):
            sys.stderr.write("CASE 13-cas-git FAILED: did not prefer cas_dir/git when present\n")
            return 1
        # resolve_shard_tmp_parent always returns a dir on the same st_dev as cas_dir (or None when system temp shares st_dev)
        parent_a = runner_mod.resolve_shard_tmp_parent(cas_root)
        eff_tmp_a = parent_a if parent_a is not None else tempfile.gettempdir()
        if os.stat(eff_tmp_a).st_dev != os.stat(cas_root).st_dev:
            sys.stderr.write(f"CASE 13-same-dev FAILED: {eff_tmp_a} st_dev != {cas_root} st_dev\n")
            return 1
        # Simulate cross-filesystem /tmp (st_dev mismatch) -> must return cas_root's parent dir
        orig_stat = runner_mod.os.stat
        fake_tmp = os.path.realpath(tempfile.gettempdir())
        class _DiffDev:
            st_dev = orig_stat(cas_root).st_dev + 999999
        def _fake_stat(path, *a, **kw):
            if os.path.realpath(path) == fake_tmp:
                return _DiffDev()
            return orig_stat(path, *a, **kw)
        runner_mod.os.stat = _fake_stat
        try:
            parent_xdev = runner_mod.resolve_shard_tmp_parent(cas_root)
        finally:
            runner_mod.os.stat = orig_stat
        if parent_xdev != os.path.abspath(pion_root):
            sys.stderr.write(f"CASE 13-xdev FAILED: expected {os.path.abspath(pion_root)!r}, got {parent_xdev!r}\n")
            return 1
        print("PASS 13/13: prepare_isolated_cas & resolve_shard_tmp_parent (same-dev, xdev, real pins/priv_obj, symlinked git+buckets)")

    print("OK: all 13 ci_run_sharded_tests.py self-tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
