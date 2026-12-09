#!/usr/bin/env python3
"""Interleaved same-machine comparison: pion/wasm_vm vs wasmi 2.0.5, with a speed gate.

Usage: compare.py <bench.wasm> <wasm_vm_bench> <wasmi_ref> [rounds]
                  [--min-geomean X] [--min-case Y] [--wasmi-compilation lazy-translation|eager]

Each round runs every runner once (fuel on/off), in rotating order, so load drift on
the machine hits all of them alike. Per workload it reports the median over rounds of
each run's median, checks every checksum matches wasmi's, and prints the speedup tables
as Markdown.

The gate (`bench/README.md`'s pass marks by default) is judged with fuel on and with
fuel off alike: every one of the six required workloads must reach `--min-case` and
their geometric mean `--min-geomean` (speedup = wasmi time / wasm_vm time). Exit
status: 0 all pass, 1 a runner failed or a checksum differs, 2 the speed gate failed
(each violation printed). `--min-geomean 0 --min-case 0` reports without gating.
"""
import argparse, math, statistics, subprocess, sys

REQUIRED = ['fib_rec', 'sieve_100k', 'sha256_64kb', 'json_filter_1k', 'sched_score_100', 'cold_instantiate']
GATE_REQUIRED = ['f64_100k', 'coremark_1_0', 'hostcall_noop_200k']
# Reported beside the six, outside the geometric means and the gate.
EXTRA = ['warm_instantiate']
# Default regression floor calibrated on the repo's pinned pion/station/TOOLCHAIN
# (bec1de0f2d, AFK-surf/pion #447/#482/#483/#502 threaded Jjtbl) + wasm_vm 0.1.4
# (Ryzen 7 PRO 8845HS: 0.91x fuel / 0.82x no-fuel geomean, min case 0.60x vs
# wasmi 2.0.5 lazy-translation). Enforces the M1 speed gate (0.65x geomean /
# 0.48x per case) on an idle machine; M2 targets (0.95x / 0.75x) are reported
# separately.
MIN_GEOMEAN = 0.65
MIN_CASE = 0.48
TARGET_GEOMEAN = 0.95
TARGET_CASE = 0.75
SIDES = ['fuel', 'no fuel']


def parse_args(argv):
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('wasm')
    p.add_argument('vm')
    p.add_argument('wasmi')
    p.add_argument('rounds', nargs='?', type=int, default=5)
    p.add_argument('--samples', type=int, default=5)
    p.add_argument('--min-geomean', type=float, default=MIN_GEOMEAN)
    p.add_argument('--min-case', type=float, default=MIN_CASE)
    p.add_argument('--case-floor', action='append', default=[], metavar='NAME=RATIO',
                   help='Per-workload minimum speedup ratio (repeatable; effective floor is max(--min-case, ratio))')
    p.add_argument('--expect', action='append', default=[], metavar='NAME=HEX',
                   help='Required ground-truth checksum for a workload (repeatable; fails with exit 1 on mismatch)')
    p.add_argument('--gate-mode', action='store_true',
                   help='Compare extra gate kernels (f64_100k, coremark_1_0, hostcall_noop_200k) via runner `gate-bench`')
    p.add_argument('--ref-label', default='wasmi',
                   help='Display label for the reference runner (non-"wasmi" omits --wasmi-compilation arg)')
    p.add_argument('--wasmi-compilation', choices=['lazy-translation', 'eager'], default='lazy-translation')
    return p.parse_args(argv)


def parse_expects(specs, required):
    expects = {}
    for spec in specs:
        if '=' not in spec:
            raise ValueError(f'invalid --expect {spec!r} (expected NAME=HEX)')
        name, cs = spec.split('=', 1)
        if name not in required:
            raise ValueError(f'unknown workload in --expect: {name!r} (expected one of {required})')
        cs = cs.strip().lower()
        if not cs:
            raise ValueError(f'--expect {name} requires a non-empty checksum')
        expects[name] = cs
    return expects


def parse_case_floors(specs, required):
    floors = {}
    for spec in specs:
        if '=' not in spec:
            raise ValueError(f'invalid --case-floor {spec!r} (expected NAME=RATIO)')
        name, val_s = spec.split('=', 1)
        if name not in required:
            raise ValueError(f'unknown workload in --case-floor: {name!r} (expected one of {required})')
        val = float(val_s)
        if not (math.isfinite(val) and val >= 0.0):
            raise ValueError(f'--case-floor {name} must be finite and >= 0, got {val_s!r}')
        floors[name] = val
    return floors


def gm(xs):
    return math.exp(sum(math.log(x) for x in xs) / len(xs))


def check_gate(med, min_geomean, min_case, case_floors=None, required=None):
    req = required if required is not None else REQUIRED
    floors = case_floors or {}
    fails = []
    gms = {}
    for side in SIDES:
        ratios = []
        for n in req:
            r = med[f'wasmi ({side})'][n] / med[f'wasm_vm ({side})'][n]
            ratios.append(r)
            floor = max(min_case, floors.get(n, 0.0))
            if not (math.isfinite(r) and r >= floor):
                fails.append(f'{n} ({side}): {r:.2f}x < {floor:.2f}x')
        g = gm(ratios)
        gms[side] = g
        if not (math.isfinite(g) and g >= min_geomean):
            fails.append(f'geomean ({side}): {g:.2f}x < {min_geomean:.2f}x')
    return gms, fails


def main(argv):
    args = parse_args(argv)
    if args.rounds < 1:
        print(f'FAILED: rounds must be >= 1, got {args.rounds}', file=sys.stderr)
        return 1
    if args.samples < 1:
        print(f'FAILED: samples must be >= 1, got {args.samples}', file=sys.stderr)
        return 1
    if not (math.isfinite(args.min_geomean) and args.min_geomean >= 0.0):
        print(f'FAILED: --min-geomean must be finite and >= 0, got {args.min_geomean}', file=sys.stderr)
        return 1
    if not (math.isfinite(args.min_case) and args.min_case >= 0.0):
        print(f'FAILED: --min-case must be finite and >= 0, got {args.min_case}', file=sys.stderr)
        return 1
    required = GATE_REQUIRED if args.gate_mode else REQUIRED
    try:
        case_floors = parse_case_floors(args.case_floor, required)
        expects = parse_expects(args.expect, required)
    except ValueError as e:
        print(f'FAILED: {e}', file=sys.stderr)
        return 1
    samp = str(args.samples)
    ref_label = args.ref_label
    ref_extra = [args.wasmi_compilation] if ref_label == 'wasmi' else []
    if args.gate_mode:
        runs = {
            'wasm_vm (fuel)': [args.vm, 'gate-bench', args.wasm, 'fuel', samp],
            'wasm_vm (no fuel)': [args.vm, 'gate-bench', args.wasm, 'nofuel', samp],
            'wasmi (fuel)': [args.wasmi, 'gate-bench', args.wasm, 'fuel', samp] + ref_extra,
            'wasmi (no fuel)': [args.wasmi, 'gate-bench', args.wasm, 'nofuel', samp] + ref_extra,
        }
    else:
        runs = {
            'wasm_vm (fuel)': [args.vm, args.wasm, 'fuel', samp],
            'wasm_vm (no fuel)': [args.vm, args.wasm, 'nofuel', samp],
            'wasmi (fuel)': [args.wasmi, args.wasm, 'fuel', samp] + ref_extra,
            'wasmi (no fuel)': [args.wasmi, args.wasm, 'nofuel', samp] + ref_extra,
        }
    order = list(runs)
    res = {k: {} for k in runs}
    sums = {k: {} for k in runs}
    for r in range(args.rounds):
        rot = order[r % len(order):] + order[:r % len(order)]
        for k in rot:
            cp = subprocess.run(runs[k], capture_output=True, text=True)
            if cp.returncode != 0:
                print(f'FAILED: {k} round {r + 1} exited {cp.returncode}: {cp.stderr.strip()}', file=sys.stderr)
                return 1
            seen = {}
            for line in cp.stdout.splitlines():
                if not line.strip():
                    continue
                parts = line.split('\t')
                if len(parts) != 4:
                    print(f'FAILED: {k} round {r + 1} malformed line: {line!r}', file=sys.stderr)
                    return 1
                name, med_s, _mn, cs = parts
                try:
                    val = float(med_s)
                except ValueError:
                    print(f'FAILED: {k} round {r + 1} invalid timing for {name}: {med_s!r}', file=sys.stderr)
                    return 1
                if not (math.isfinite(val) and val > 0.0):
                    print(f'FAILED: {k} round {r + 1} non-finite or non-positive timing for {name}: {med_s!r}', file=sys.stderr)
                    return 1
                seen[name] = seen.get(name, 0) + 1
                res[k].setdefault(name, []).append(val)
                sums[k].setdefault(name, set()).add(cs)
            # Every round of every runner reports each required workload exactly once.
            bad = {n: seen.get(n, 0) for n in required if seen.get(n, 0) != 1}
            if bad:
                print(f'FAILED: {k} round {r + 1} reported {bad}', file=sys.stderr)
                return 1
        print(f'round {r + 1}/{args.rounds} done', file=sys.stderr)

    names = list(res['wasmi (fuel)'])
    for k in runs:
        lacking = [n for n in required if n not in res[k]]
        if lacking:
            print(f'FAILED: {k} lacks {lacking}', file=sys.stderr)
            return 1
    med = {k: {n: statistics.median(v) for n, v in res[k].items()} for k in runs}
    ok = all(sums[k][n] == sums['wasmi (fuel)'][n] for k in runs for n in names if n in sums[k]) and all(
        len(sums[k][n]) == 1 for k in runs for n in sums[k]
    )
    gms, fails = check_gate(med, args.min_geomean, args.min_case, case_floors, required)

    print(f'| workload | wasm_vm fuel (ms) | wasm_vm no-fuel (ms) | {ref_label} fuel (ms) | {ref_label} no-fuel (ms) | vs {ref_label} (fuel) | vs {ref_label} (no fuel) | checksum |')
    print('|---|---:|---:|---:|---:|---:|---:|---|')
    for n in names:
        a, b = med['wasm_vm (fuel)'][n], med['wasm_vm (no fuel)'][n]
        wf, wn = med['wasmi (fuel)'][n], med['wasmi (no fuel)'][n]
        cs = next(iter(sums['wasmi (fuel)'][n]))
        same = all(sums[k][n] == {cs} for k in runs if n in sums[k])
        print(f'| {n} | {a:.3f} | {b:.3f} | {wf:.3f} | {wn:.3f} | {wf / a:.2f}x | {wn / b:.2f}x | `{cs}` {"same x4" if same else "MISMATCH"} |')
    print(f'| **geomean ({len(required)} workloads)** | | | | | **{gms["fuel"]:.2f}x** | **{gms["no fuel"]:.2f}x** | {"all equal" if ok else "MISMATCH"} |')
    missing = [k for k in runs for n in names if n not in res[k]]
    mixed = [f'{k}/{n}' for k in runs for n in names if len(sums[k].get(n, set())) > 1]
    ref_meta = f'wasmi compilation: {args.wasmi_compilation}; ' if ref_label == 'wasmi' else f'reference: {ref_label}; '
    print(
        f'\nrounds: {args.rounds}; {ref_meta}'
        f'regression floor: geomean >= {args.min_geomean:.2f}x, each >= {args.min_case:.2f}x '
        f'(M2 target: {TARGET_GEOMEAN:.2f}x / {TARGET_CASE:.2f}x); '
        f'speedup = {ref_label} time / wasm_vm time (>1 means wasm_vm is faster)'
    )

    if not ok or missing or mixed:
        bad_sums = [n for n in names if any(sums[k].get(n) != sums['wasmi (fuel)'][n] for k in runs if n in sums[k])]
        print(f'FAILED: checksum mismatch={bad_sums} missing={missing} inconsistent={mixed}', file=sys.stderr)
        return 1
    bad_expected = [
        f'{n}: got={next(iter(sums["wasmi (fuel)"][n]))} expected={want}'
        for n, want in expects.items()
        if sums['wasmi (fuel)'].get(n) != {want}
    ]
    if bad_expected:
        print(f'FAILED: ground-truth checksum mismatch={bad_expected}', file=sys.stderr)
        return 1
    if fails:
        print('FAILED: speed gate:', file=sys.stderr)
        for f in fails:
            print(f'  {f}', file=sys.stderr)
        return 2
    print(f'speed gate: pass (fuel {gms["fuel"]:.2f}x, no fuel {gms["no fuel"]:.2f}x)', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
