#!/usr/bin/env python3
"""Unit tests for bench/compare.py's speed gate + real runner checksum verification.

Usage:
  python3 compare_test.py                          # synthetic compare.py unit tests only
  python3 compare_test.py <wasm_vm_bench> <bench.wasm>  # + real runner checksum check vs expected.txt
"""
import os, stat, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
COMPARE = os.path.join(HERE, 'compare.py')
NAMES = [
    'fib_rec',
    'sieve_100k',
    'sha256_64kb',
    'json_filter_1k',
    'sched_score_100',
    'cold_instantiate',
    'warm_instantiate',
]
DEFAULT_SUMS = {n: f'{i + 1:016x}' for i, n in enumerate(NAMES)}


def times(scale=1.0, fuel_only=None):
    fuel_only = fuel_only or {}
    return {
        'fuel': {n: 10.0 * scale * fuel_only.get(n, 1.0) for n in NAMES},
        'nofuel': {n: 10.0 * scale for n in NAMES},
    }


class CompareGateTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.td.cleanup()

    def runner(self, name, table, sums=None, skip=None, fail=False, mode=None):
        sums = {**DEFAULT_SUMS, **(sums or {})}
        skip = set(skip or [])
        path = os.path.join(self.td.name, name)
        with open(path, 'w') as f:
            f.write('#!/usr/bin/env python3\nimport sys\nnan = float("nan")\ninf = float("inf")\n')
            if fail:
                f.write('print("boom", file=sys.stderr)\nsys.exit(3)\n')
            else:
                if mode is not None:
                    f.write(f'if len(sys.argv) < 5 or sys.argv[4] != {mode!r}:\n')
                    f.write(f'    print(f"bad mode {{sys.argv}}", file=sys.stderr); sys.exit(4)\n')
                f.write(f'table = {table!r}\nsums = {sums!r}\nskip = {skip!r}\n')
                f.write('side = sys.argv[2]\n')
                f.write('for n, v in table[side].items():\n')
                f.write('    if n not in skip:\n')
                f.write('        print(f"{n}\\t{v:.4f}\\t{v:.4f}\\t{sums[n]}")\n')
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)
        return path

    def compare(self, vm, wasmi, *extra):
        cp = subprocess.run(
            [sys.executable, COMPARE, 'dummy.wasm', vm, wasmi, '1', *extra],
            capture_output=True,
            text=True,
        )
        return cp.returncode, cp.stdout, cp.stderr

    def test_equal_speed_passes(self):
        code, out, err = self.compare(self.runner('vm', times()), self.runner('wasmi', times()))
        self.assertEqual(code, 0, err)
        self.assertIn('**1.00x**', out)
        self.assertIn('speed gate: pass', err)

    def test_hundred_times_slower_fails(self):
        code, _out, err = self.compare(self.runner('vm', times(100.0)), self.runner('wasmi', times()))
        self.assertEqual(code, 2, err)
        for n in NAMES[:6]:
            self.assertIn(f'{n} (fuel): 0.01x < 0.48x', err)
            self.assertIn(f'{n} (no fuel): 0.01x < 0.48x', err)
        self.assertIn('geomean (fuel): 0.01x < 0.65x', err)
        self.assertIn('geomean (no fuel): 0.01x < 0.65x', err)

    def test_one_slow_workload_on_one_side_fails(self):
        code, _out, err = self.compare(
            self.runner('vm', times(fuel_only={'cold_instantiate': 1 / 0.40})),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 2, err)
        self.assertIn('cold_instantiate (fuel): 0.40x < 0.48x', err)
        self.assertNotIn('(no fuel)', err)
        self.assertNotIn('geomean (', err)

    def test_low_geomean_fails_with_every_workload_above_the_floor(self):
        code, _out, err = self.compare(self.runner('vm', times(1 / 0.55)), self.runner('wasmi', times()))
        self.assertEqual(code, 2, err)
        self.assertIn('geomean (fuel): 0.55x < 0.65x', err)
        self.assertNotIn('< 0.48x', err)

    def test_slow_extra_workload_is_not_gated(self):
        code, _out, err = self.compare(
            self.runner('vm', times(fuel_only={'warm_instantiate': 100.0})),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 0, err)

    def test_thresholds_are_flags(self):
        slow = self.runner('vm', times(100.0))
        wasmi = self.runner('wasmi', times())
        self.assertEqual(self.compare(slow, wasmi, '--min-geomean', '0', '--min-case', '0')[0], 0)
        code, _out, err = self.compare(
            self.runner('vm2', times(1 / 0.9)),
            wasmi,
            '--min-geomean',
            '0.95',
            '--min-case',
            '0.92',
        )
        self.assertEqual(code, 2, err)
        self.assertIn('fib_rec (fuel): 0.90x < 0.92x', err)
        self.assertIn('geomean (no fuel): 0.90x < 0.95x', err)

    def test_checksum_mismatch_fails_before_the_gate(self):
        code, _out, err = self.compare(
            self.runner('vm', times(), sums={'sha256_64kb': 'ffffffffffffffff'}),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 1, err)
        self.assertIn('sha256_64kb', err)

    def test_missing_workload_fails(self):
        code, _out, err = self.compare(
            self.runner('vm', times(), skip=['cold_instantiate']),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 1, err)
        self.assertIn("'cold_instantiate': 0", err)

    def test_runner_failure_fails(self):
        code, _out, err = self.compare(self.runner('vm', times(), fail=True), self.runner('wasmi', times()))
        self.assertEqual(code, 1, err)
        self.assertIn('exited 3', err)

    def test_compilation_mode_reaches_wasmi(self):
        vm = self.runner('vm', times())
        code, out, err = self.compare(vm, self.runner('wasmi', times(), mode='eager'), '--wasmi-compilation', 'eager')
        self.assertEqual(code, 0, err)
        self.assertIn('wasmi compilation: eager', out)
        # Default is lazy-translation, so an eager-only stub fails without the flag.
        self.assertEqual(self.compare(vm, self.runner('wasmi2', times(), mode='eager'))[0], 1)

    def test_samples_flag_validation(self):
        vm = self.runner('vm', times())
        wasmi = self.runner('wasmi', times())
        self.assertEqual(self.compare(vm, wasmi, '--samples', '0')[0], 1)
        code, _out, err = self.compare(vm, wasmi, '--samples', '3')
        self.assertEqual(code, 0, err)

    def test_invalid_timings_and_thresholds_rejected(self):
        wasmi = self.runner('wasmi', times())
        for bad_val in (float('nan'), float('inf'), 0.0, -1.0):
            bad_table = times()
            bad_table['fuel']['fib_rec'] = bad_val
            bad_vm = self.runner(f'vm_bad_{str(bad_val)}', bad_table)
            code, _out, err = self.compare(bad_vm, wasmi)
            self.assertEqual(code, 1, err)
            self.assertIn('non-finite or non-positive', err)
        good_vm = self.runner('vm_good', times())
        for flag in ('--min-geomean', '--min-case'):
            for bad in ('nan', 'inf', '-0.1'):
                code, _out, _err = self.compare(good_vm, wasmi, flag, bad)
                self.assertEqual(code, 1)
        for bad_cf in ('fib_rec', 'unknown=0.5', 'fib_rec=nan', 'fib_rec=-0.2'):
            code, _out, _err = self.compare(good_vm, wasmi, '--case-floor', bad_cf)
            self.assertEqual(code, 1)

    def test_single_case_2x_regression_rejected_by_case_floor(self):
        # Replay the calibrated CI baseline where fib_rec starts at 1.26x/1.10x:
        # doubling fib_rec alone (0.63x/0.55x) must exit 2 under --case-floor fib_rec=0.75.
        wasmi_t = {
            'fuel': {'fib_rec': 23.8, 'sieve_100k': 4.1, 'sha256_64kb': 9.0, 'json_filter_1k': 5.6, 'sched_score_100': 0.44, 'cold_instantiate': 0.24, 'warm_instantiate': 0.024},
            'nofuel': {'fib_rec': 19.7, 'sieve_100k': 3.8, 'sha256_64kb': 8.6, 'json_filter_1k': 5.1, 'sched_score_100': 0.39, 'cold_instantiate': 0.24, 'warm_instantiate': 0.024},
        }
        vm_ok = {
            'fuel': {'fib_rec': 18.8, 'sieve_100k': 4.5, 'sha256_64kb': 8.4, 'json_filter_1k': 8.0, 'sched_score_100': 0.74, 'cold_instantiate': 0.16, 'warm_instantiate': 0.024},
            'nofuel': {'fib_rec': 17.8, 'sieve_100k': 4.5, 'sha256_64kb': 8.4, 'json_filter_1k': 8.0, 'sched_score_100': 0.74, 'cold_instantiate': 0.16, 'warm_instantiate': 0.024},
        }
        vm_2x = {k: dict(v) for k, v in vm_ok.items()}
        vm_2x['fuel']['fib_rec'] *= 2.0
        vm_2x['nofuel']['fib_rec'] *= 2.0
        floors = ['--case-floor', 'fib_rec=0.75', '--case-floor', 'sieve_100k=0.60', '--case-floor', 'sha256_64kb=0.70', '--case-floor', 'cold_instantiate=0.90']
        wasmi = self.runner('wasmi_ci', wasmi_t)
        self.assertEqual(self.compare(self.runner('vm_ci_ok', vm_ok), wasmi, *floors)[0], 0)
        code, _out, err = self.compare(self.runner('vm_ci_2x', vm_2x), wasmi, *floors)
        self.assertEqual(code, 2, err)
        self.assertIn('fib_rec (fuel)', err)
        self.assertIn('fib_rec (no fuel)', err)

    def test_gate_mode_2x_regression_and_expected_checksums(self):
        # Verify --gate-mode invokes `gate-bench` on both runners, rejects wrong/zero checksums
        # under --expect even when both runners agree, and catches a 2x slowdown in ANY kernel.
        gate_names = ['f64_100k', 'coremark_1_0', 'hostcall_noop_200k']
        sums = {'f64_100k': '3ffc013774c9f853', 'coremark_1_0': '0000000040a00000', 'hostcall_noop_200k': '0000000000030d40'}
        def make_gate_runner(name, tbl, cs_map=None):
            cs = cs_map or sums
            p = os.path.join(self.td.name, name)
            with open(p, 'w') as f:
                f.write('#!/usr/bin/env python3\nimport sys\n')
                f.write('assert sys.argv[1] == "gate-bench", f"expected gate-bench, got {sys.argv}"\n')
                f.write(f'tbl = {tbl!r}\nsums = {cs!r}\n')
                f.write('side = sys.argv[3]\n')
                f.write('for n, t in tbl[side].items():\n')
                f.write('    print(f"{n}\\t{t:.4f}\\t{t:.4f}\\t{sums[n]}")\n')
            os.chmod(p, 0o755)
            return p

        # Calibrated from live GitHub Actions ubuntu-24.04 run 48058741317 (Intel runner):
        # coremark_1_0 healthy is 0.60x fuel / 0.44x no-fuel, so floor 0.38x passes healthy
        # on both AMD and Intel runners while catching a 2x slowdown on every kernel.
        wasmi_t = {
            'fuel': {'f64_100k': 0.857, 'coremark_1_0': 20.060, 'hostcall_noop_200k': 3.939},
            'nofuel': {'f64_100k': 0.858, 'coremark_1_0': 18.772, 'hostcall_noop_200k': 3.865},
        }
        vm_ok = {
            'fuel': {'f64_100k': 1.242, 'coremark_1_0': 33.291, 'hostcall_noop_200k': 2.374},
            'nofuel': {'f64_100k': 1.256, 'coremark_1_0': 42.787, 'hostcall_noop_200k': 2.342},
        }
        flags = [
            '--gate-mode', '--min-geomean', '0.55', '--min-case', '0.38',
            '--case-floor', 'f64_100k=0.38',
            '--case-floor', 'coremark_1_0=0.38',
            '--case-floor', 'hostcall_noop_200k=0.90',
            '--expect', 'f64_100k=3ffc013774c9f853',
            '--expect', 'coremark_1_0=0000000040a00000',
            '--expect', 'hostcall_noop_200k=0000000000030d40',
        ]
        wasmi = make_gate_runner('wasmi_gate', wasmi_t)
        self.assertEqual(self.compare(make_gate_runner('vm_gate_ok', vm_ok), wasmi, *flags)[0], 0)
        # All-zero checksums agreed upon by both runners must STILL exit 1 under --expect.
        zero_cs = {n: '0000000000000000' for n in gate_names}
        code, _out, err = self.compare(
            make_gate_runner('vm_gate_zero', vm_ok, zero_cs),
            make_gate_runner('wasmi_gate_zero', wasmi_t, zero_cs),
            *flags,
        )
        self.assertEqual(code, 1, err)
        self.assertIn('ground-truth checksum mismatch', err)
        for target in gate_names:
            vm_bad = {k: dict(v) for k, v in vm_ok.items()}
            vm_bad['fuel'][target] *= 2.0
            vm_bad['nofuel'][target] *= 2.0
            code, _out, err = self.compare(make_gate_runner(f'vm_gate_2x_{target}', vm_bad), wasmi, *flags)
            self.assertEqual(code, 2, f'{target} 2x slowdown did not exit 2: {err}')
            self.assertIn(f'{target} (fuel)', err)
            self.assertIn(f'{target} (no fuel)', err)

    def test_cold_instantiate_ci_replay_catches_2x(self):
        # Live GitHub Actions ubuntu-24.04 run 48055492261 timings for cold_instantiate:
        # fuel: 0.129 ms vs 0.238 ms (1.84x); nofuel: 0.126 ms vs 0.235 ms (1.86x).
        # With --case-floor cold_instantiate=1.00, healthy passes (0) while a 2x regression
        # in either fuel (0.258 -> 0.922x) or nofuel (0.252 -> 0.933x) must exit 2.
        def make_replay(name, fuel_cold, nofuel_cold):
            p = os.path.join(self.td.name, name)
            with open(p, 'w') as f:
                f.write('#!/usr/bin/env python3\nimport sys\n')
                f.write(f'fc, nc = {fuel_cold!r}, {nofuel_cold!r}\n')
                f.write('fuel = sys.argv[2]\n')
                f.write('t = fc if fuel == "fuel" else nc\n')
                f.write('rows = [\n')
                f.write('  ("fib_rec", 1.0, "1"), ("sieve_100k", 1.0, "2"), ("sha256_64kb", 1.0, "3"),\n')
                f.write('  ("json_filter_1k", 1.0, "4"), ("sched_score_100", 1.0, "5"),\n')
                f.write('  ("cold_instantiate", t, "6"), ("warm_instantiate", 0.01, "7"),\n')
                f.write(']\n')
                f.write('for n, v, c in rows:\n  print(f"{n}\\t{v:.6f}\\t1\\t{c}")\n')
            os.chmod(p, 0o755)
            return p

        wasmi = make_replay('wasmi_cold_ci', 0.238, 0.235)
        flags = ('--case-floor', 'cold_instantiate=1.00')
        self.assertEqual(self.compare(make_replay('vm_cold_ok', 0.129, 0.126), wasmi, *flags)[0], 0)
        code_f, _o, err_f = self.compare(make_replay('vm_cold_2x_fuel', 0.258, 0.126), wasmi, *flags)
        self.assertEqual(code_f, 2, err_f)
        self.assertIn('cold_instantiate (fuel)', err_f)
        code_n, _o, err_n = self.compare(make_replay('vm_cold_2x_nofuel', 0.129, 0.252), wasmi, *flags)
        self.assertEqual(code_n, 2, err_n)
        self.assertIn('cold_instantiate (no fuel)', err_n)

    def test_same_engine_baseline_ref_label_catches_all_2x(self):
        # Verify --ref-label baseline omits the --wasmi-compilation argv item and catches
        # any single-workload 2x regression with uniform --min-geomean 0.70 --min-case 0.60.
        gate_names = ['f64_100k', 'coremark_1_0', 'hostcall_noop_200k']
        sums = {'f64_100k': '3ffc013774c9f853', 'coremark_1_0': '0000000040a00000', 'hostcall_noop_200k': '0000000000030d40'}
        def make_strict_vm(name, mults):
            p = os.path.join(self.td.name, name)
            with open(p, 'w') as f:
                f.write('#!/usr/bin/env python3\nimport sys\n')
                f.write('assert len(sys.argv) == 5, f"unexpected extra args: {sys.argv}"\n')
                f.write(f'mults = {mults!r}\nsums = {sums!r}\n')
                f.write('side = sys.argv[3]\n')
                f.write('for n, m in mults[side].items():\n')
                f.write('    print(f"{n}\\t{10.0 * m:.4f}\\t{10.0 * m:.4f}\\t{sums[n]}")\n')
            os.chmod(p, 0o755)
            return p

        base_m = {'fuel': {n: 1.0 for n in gate_names}, 'nofuel': {n: 1.0 for n in gate_names}}
        base = make_strict_vm('vm_base', base_m)
        flags = [
            '--gate-mode', '--ref-label', 'baseline',
            '--min-geomean', '0.70', '--min-case', '0.60',
            '--expect', 'f64_100k=3ffc013774c9f853',
            '--expect', 'coremark_1_0=0000000040a00000',
            '--expect', 'hostcall_noop_200k=0000000000030d40',
        ]
        code, out, err = self.compare(make_strict_vm('vm_cand_ok', base_m), base, *flags)
        self.assertEqual(code, 0, err)
        self.assertIn('vs baseline (fuel)', out)
        for target in gate_names:
            for side in ('fuel', 'nofuel'):
                bad_m = {k: dict(v) for k, v in base_m.items()}
                bad_m[side][target] = 2.0
                c, _o, e = self.compare(make_strict_vm(f'vm_cand_2x_{target}_{side}', bad_m), base, *flags)
                self.assertEqual(c, 2, f'{target} ({side}) 2x vs baseline did not exit 2: {e}')


def check_real_runner(vm, wasm):
    """One sample of every workload, fuel on and off: checksums as in `expected.txt` (wasmi's)."""
    want = dict(line.split('\t') for line in open(os.path.join(HERE, 'expected.txt')).read().splitlines() if line.strip())
    ok = True
    for fuel in ('fuel', 'nofuel'):
        out = subprocess.run([vm, wasm, fuel, '1'], capture_output=True, text=True, check=True).stdout
        got = {line.split('\t')[0]: line.split('\t')[3] for line in out.splitlines() if line.strip()}
        if got != want:
            print(f'FAILED: {vm} {fuel}: checksums {got} != expected.txt {want}', file=sys.stderr)
            ok = False
    if ok:
        print(f'real runner: {len(want)} workloads, fuel on and off, checksums equal expected.txt', file=sys.stderr)
    return ok


if __name__ == '__main__':
    real = sys.argv[1:3]
    result = unittest.main(argv=[sys.argv[0]], exit=False).result
    ok = result.wasSuccessful()
    if len(real) == 2:
        ok = check_real_runner(*real) and ok
    sys.exit(0 if ok else 1)
