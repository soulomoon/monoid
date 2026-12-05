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

        # 9) Known-fail tests are isolated into 1-test chunks so normal passing batches never re-run
        sys.path.insert(0, SCRIPT_DIR)
        import ci_run_sharded_tests as runner_mod
        sample_tests = [(i, f"t{i}") for i in range(6)]
        chunks = runner_mod.build_chunks(sample_tests, 4, {"t1": {"expected_lines": ["x"]}, "t4": {"expected_lines": ["y"]}})
        if chunks != [[(0, "t0"), (2, "t2"), (3, "t3"), (5, "t5")], [(1, "t1")], [(4, "t4")]]:
            sys.stderr.write(f"CASE 9 FAILED: unexpected chunks={chunks}\n")
            return 1
        print("PASS 9/10: known-fail tests isolated into 1-test chunks without splitting normal batches")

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
        print("PASS 10/10: --fps parses/validates and propagates MBUI_TEST_FPS per pass (batch & fallback)")

    print("OK: all 10 ci_run_sharded_tests.py self-tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
