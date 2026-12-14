#!/usr/bin/env python3
"""Sharded Pion package test runner with strict `pionc` `-2` batch-token protocol,
compiler test-list verification, and exact ordered-line known-upstream-red matching.

Protocol (mirrors `AFK-surf/pion` `compiler/src/cli/main.pion` `drv_exec_test_batch`):
  - Invokes `<testbin> -2 <tok> <idx_0> ... <idx_{K-1}>` with a unique per-batch
    sentinel token `<tok>`.
  - `testbin` emits `<tok>\n` before test 0 and after each test that returns
    normally, for a total of `K + 1` tokens ending stdout at EOF.
  - A batch of `K` tests passes ONLY if `returncode == 0`, `count == K + 1`, and
    `ended_with_tok` is True. Any early `_Exit(0)` / `exit(0)` emits `< K + 1`
    tokens and is isolated and marked FAILED (never false-green).
  - Single-test isolation (`K = 1`) passes ONLY if `returncode == 0`, `count == 2`,
    and `ended_with_tok` is True.

Hardening guarantees:
  - Parses `[targets]` in `pion.toml` to exclude non-native `.pion` files during
    discovery, AND cross-checks the discovered ordered test list against the
    one `pionc test --no-run --json` reports for the linked testbin (exiting 2 on
    any mismatch).
  - Fails loudly (exit 2) if `pkg_dir` or `pion.toml` is missing, the package has
    0 tests, filters match 0 tests, the requested shard has 0 tests, or any entry
    in `--known-fail-file` does not exist in the unsharded filtered test set.
  - `--known-fail-file` is a JSON object mapping exact test names to
    `{"expected_lines": [...]}`. Matching runs against the FULL untruncated
    failure output (stripping ONLY the leading `pion panic at <file>:<line>: `
    prefix) and requires exact ordered list equality `actual_lines == expected_lines`,
    so any crash, signal, fixture error, or geometric regression (e.g. `346×8` vs
    `346×80`) fails CI loudly (exit 1).
  - Any allowlisted test that now passes emits a `::notice::` so the allowlist
    can be tightened.
"""
from __future__ import annotations
import argparse
import concurrent.futures
import glob
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time


TEST_RE = re.compile(r'^test\s+"((?:\\.|[^"\\])*)"\s*\{', re.M)
PANIC_PREFIX_RE = re.compile(r"^pion panic at [^\n:]+:\d+:\s*")


def parse_non_native_src_files(pkg_dir: str) -> set[str]:
    """Return `src/<fn>` filenames excluded from `native` by `[targets]` in `pion.toml`."""
    toml_path = os.path.join(pkg_dir, "pion.toml")
    text = open(toml_path, encoding="utf-8").read()
    m = re.search(r"^\[targets\]\s*\n([\s\S]*?)(?=^\[|\Z)", text, re.M)
    if not m:
        return set()
    excluded: set[str] = set()
    for line in m.group(1).splitlines():
        line = line.split("#", 1)[0].strip()
        if not line or "=" not in line:
            continue
        k_raw, v_raw = line.split("=", 1)
        k = k_raw.strip().strip('"').strip("'")
        targets = re.findall(r'"([^"]+)"', v_raw)
        if targets and "native" not in targets:
            if k.startswith("src/"):
                excluded.add(k[len("src/"):])
            else:
                excluded.add(k)
    return excluded


def discover_tests(pkg_dir: str) -> list[tuple[int, str, str]]:
    if not os.path.isdir(pkg_dir) or not os.path.isfile(os.path.join(pkg_dir, "pion.toml")):
        sys.stderr.write(f"FAIL: missing Pion package or pion.toml in {pkg_dir}\n")
        sys.exit(2)
    excluded = parse_non_native_src_files(pkg_dir)
    out: list[tuple[int, str, str]] = []
    idx = 0
    for path in sorted(glob.glob(os.path.join(pkg_dir, "src", "*.pion"))):
        fn = os.path.basename(path)
        if fn in excluded:
            continue
        text = open(path, encoding="utf-8").read()
        for m in TEST_RE.finditer(text):
            raw = m.group(1)
            try:
                name = json.loads(f'"{raw}"')
            except Exception:
                name = raw
            out.append((idx, fn, name))
            idx += 1
    return out


def parse_batch_tokens(out: str, tok: str) -> tuple[int, bool, str]:
    """Exact port of `drv_parse_batch_tokens` from `AFK-surf/pion` `main.pion`."""
    tlen = len(tok)
    olen = len(out)
    pos = 0
    seg_start = 0
    count = 0
    last_tok_end = 0
    clean_parts: list[str] = []
    while pos < olen:
        hit = out.find(tok, pos)
        if hit < 0:
            break
        after = hit + tlen
        tok_end = -1
        if after + 1 < olen and out[after] == "\r" and out[after + 1] == "\n":
            tok_end = after + 2
        elif after < olen and out[after] == "\n":
            tok_end = after + 1
        if tok_end >= 0:
            if hit > seg_start:
                clean_parts.append(out[seg_start:hit])
            count += 1
            last_tok_end = tok_end
            seg_start = tok_end
            pos = tok_end
        else:
            pos = after
    ended_with_tok = count > 0 and last_tok_end == olen
    return count, ended_with_tok, "".join(clean_parts)


def load_known_fails(path: str | None) -> dict[str, dict]:
    if not path:
        return {}
    if not os.path.isfile(path):
        sys.stderr.write(f"FAIL: --known-fail-file not found: {path}\n")
        sys.exit(2)
    raw = json.load(open(path, encoding="utf-8"))
    if not isinstance(raw, dict) or not isinstance(raw.get("tests"), dict):
        sys.stderr.write(f"FAIL: --known-fail-file must be JSON with a top-level 'tests' object: {path}\n")
        sys.exit(2)
    out: dict[str, dict] = {}
    for name, spec in raw["tests"].items():
        exp = spec.get("expected_lines") if isinstance(spec, dict) else None
        if not isinstance(exp, list) or not exp or not all(isinstance(x, str) and x.strip() for x in exp):
            sys.stderr.write(
                f"FAIL: known-fail entry {name!r} in {path} must define non-empty string list 'expected_lines'\n"
            )
            sys.exit(2)
        out[name] = {"expected_lines": [x.strip() for x in exp]}
    return out


def match_known_fail(spec: dict, returncode: int, full_detail: str) -> tuple[bool, str]:
    """Verify the FULL untruncated failure matches the exact ordered expected lines."""
    if returncode == 0:
        return False, "premature exit(0) (not an expected assertion panic)"
    # Pion `panic(...)` terminates via `abort()` (SIGABRT = -6) after printing `pion panic at ...`.
    if returncode < 0 and not (returncode == -6 and full_detail.startswith("pion panic at ")):
        return False, f"terminated by signal {-returncode} (crash, not expected Pion panic assertion)"
    body = PANIC_PREFIX_RE.sub("", full_detail, count=1)
    actual_lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
    expected_lines = spec["expected_lines"]
    if actual_lines != expected_lines:
        return (
            False,
            f"exact assertion mismatch:\n  expected ({len(expected_lines)} lines): {expected_lines}\n  actual   ({len(actual_lines)} lines): {actual_lines}",
        )
    return True, ""


def build_and_find_testbin(
    pionc: str,
    pkg_dir: str,
    tmp_dir: str,
    all_tests: list[tuple[int, str, str]],
) -> tuple[str, dict[str, str]]:
    """Link `<pkg_dir>`'s testbin with `pionc test --release --no-run --json -o <tmp_dir>/testbin` (pionc's own
    build-only contract, on the real CAS) and cross-check the compiler's ordered test list against `all_tests`."""
    out_bin = os.path.join(tmp_dir, "testbin")
    env = os.environ.copy()
    # Linking runs no test; keep motion judge and FPS sweeps out of the build's environment.
    env.pop("MBUI_TEST_MOTION", None)
    env.pop("MBUI_TEST_FPS", None)
    r = subprocess.run(
        [pionc, "test", "--release", "--no-run", "--json", "-o", out_bin, pkg_dir],
        capture_output=True,
        text=True,
        env=env,
    )
    if r.returncode != 0:
        sys.stderr.write(
            f"FAIL: pionc test --no-run failed for {pkg_dir} (rc={r.returncode}):\n{r.stdout}\n{r.stderr}\n"
        )
        sys.exit(2)
    try:
        payload = json.loads(r.stdout)
    except json.JSONDecodeError as e:
        sys.stderr.write(f"FAIL: pionc test --no-run --json printed no JSON for {pkg_dir} ({e}):\n{r.stdout}\n{r.stderr}\n")
        sys.exit(2)
    if not isinstance(payload, dict) or payload.get("ok") is not True:
        sys.stderr.write(f"FAIL: pionc test --no-run --json did not report ok for {pkg_dir}:\n{r.stdout}\n{r.stderr}\n")
        sys.exit(2)
    bins = payload.get("binaries")
    if not isinstance(bins, list) or len(bins) != 1 or not isinstance(bins[0], dict):
        n = len(bins) if isinstance(bins, list) else -1
        sys.stderr.write(f"FAIL: expected 1 compiled testbin for {pkg_dir}, pionc reported {n}:\n{r.stdout}\n")
        sys.exit(2)
    binary = bins[0].get("binary")
    if not isinstance(binary, str) or not (os.path.isfile(binary) and os.access(binary, os.X_OK)):
        sys.stderr.write(f"FAIL: pionc's testbin for {pkg_dir} is missing or not executable: {binary!r}\n")
        sys.exit(2)
    if os.path.realpath(binary) != os.path.realpath(out_bin):
        sys.stderr.write(f"FAIL: pionc linked {pkg_dir}'s testbin at {binary!r}, not the asked {out_bin!r}\n")
        sys.exit(2)
    bin_env = bins[0].get("env", {})
    if not isinstance(bin_env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in bin_env.items()):
        sys.stderr.write(f"FAIL: pionc reported a malformed env for {pkg_dir}'s testbin: {bin_env!r}\n")
        sys.exit(2)
    compiled_names = bins[0].get("tests")
    if not isinstance(compiled_names, list) or not all(isinstance(x, str) for x in compiled_names):
        sys.stderr.write(f"FAIL: pionc reported no test list for {pkg_dir}: {compiled_names!r}\n")
        sys.exit(2)

    # Cross-check the compiler's ordered test list against source-discovered `all_tests`.
    discovered_names = [name for _, _, name in all_tests]
    if discovered_names != compiled_names:
        sys.stderr.write(
            f"FAIL: test index order mismatch between discover_tests ({len(discovered_names)}) "
            f"and pionc's test list ({len(compiled_names)}) for {pkg_dir}\n"
        )
        for i in range(max(len(discovered_names), len(compiled_names))):
            d = discovered_names[i] if i < len(discovered_names) else "<EOF>"
            m = compiled_names[i] if i < len(compiled_names) else "<EOF>"
            if d != m:
                sys.stderr.write(f"  first diff at idx {i}: discovered={d!r} vs pionc={m!r}\n")
                break
        sys.exit(2)
    return binary, bin_env


def parse_fps_list(raw: str | None) -> list[int | None]:
    """Parse optional comma-separated positive FPS list (e.g. '60,120').
    Returns `[None]` when omitted (inherit caller env as-is)."""
    if raw is None:
        return [None]
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    if not parts:
        raise ValueError("empty --fps list")
    out: list[int | None] = []
    for p in parts:
        val = int(p)
        if val <= 0:
            raise ValueError(f"FPS must be positive, got {val}")
        out.append(val)
    return out


def run_chunk(
    testbin: str,
    chunk: list[tuple[int, str]],
    env: dict[str, str] | None = None,
) -> list[tuple[str, bool, int, str]]:
    tok = f"__PION_SHARD_DONE_{secrets.token_hex(12)}__"
    k = len(chunk)
    if k > 1:
        cmd = [testbin, "-2", tok] + [str(idx) for idx, _ in chunk]
        r = subprocess.run(cmd, capture_output=True, text=True, env=env)
        cnt, ended, _ = parse_batch_tokens(r.stdout or "", tok)
        if r.returncode == 0 and cnt == k + 1 and ended:
            return [(name, True, 0, "") for _, name in chunk]
    # Isolate individual test results on chunk failure (or single-test chunk)
    out: list[tuple[str, bool, int, str]] = []
    for idx, name in chunk:
        tok1 = f"__PION_SHARD_DONE_{secrets.token_hex(12)}__"
        r2 = subprocess.run([testbin, "-2", tok1, str(idx)], capture_output=True, text=True, env=env)
        cnt, ended, clean_out = parse_batch_tokens(r2.stdout or "", tok1)
        if r2.returncode == 0 and cnt == 2 and ended:
            out.append((name, True, 0, ""))
        else:
            stderr_s = (r2.stderr or "").strip()
            stdout_s = clean_out.strip()
            if r2.returncode == 0:
                extra = f"premature exit(0): expected 2 completion tokens ending stdout, got count={cnt} ended={ended}"
                full_detail = "\n".join(x for x in (extra, stderr_s, stdout_s) if x)
            else:
                full_detail = "\n".join(x for x in (stderr_s, stdout_s) if x)
            out.append((name, False, r2.returncode, full_detail))
    return out


def load_weights(path: str | None) -> tuple[float, dict[str, float], dict[str, float]]:
    """Load optional JSON test/file duration weights for LPT sharding and heavy-first chunking.
    Format: `{"heavy_singleton_s": 15.0, "tests": {"file::name": 80.9}, "files": {"file": 5.0}}`.
    All values must be positive numbers; missing tests fall back to file weight or 1.0."""
    if not path:
        return 0.0, {}, {}
    data = json.load(open(path, encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("weights file must be a JSON object")
    heavy_s = float(data.get("heavy_singleton_s", 0.0))
    if heavy_s < 0.0:
        raise ValueError(f"heavy_singleton_s must be >= 0, got {heavy_s}")
    raw_tests = data.get("tests", {})
    raw_files = data.get("files", {})
    if not isinstance(raw_tests, dict) or not isinstance(raw_files, dict):
        raise ValueError("weights 'tests' and 'files' must be JSON objects")
    tests_w: dict[str, float] = {}
    for k, v in raw_tests.items():
        fv = float(v)
        if fv <= 0.0:
            raise ValueError(f"weight for test {k!r} must be > 0, got {fv}")
        tests_w[str(k)] = fv
    files_w: dict[str, float] = {}
    for k, v in raw_files.items():
        fv = float(v)
        if fv <= 0.0:
            raise ValueError(f"weight for file {k!r} must be > 0, got {fv}")
        files_w[str(k)] = fv
    return heavy_s, tests_w, files_w


def test_weight(fn: str, name: str, tests_w: dict[str, float], files_w: dict[str, float]) -> float:
    key = f"{fn}::{name}"
    if key in tests_w:
        return tests_w[key]
    if fn in files_w:
        return files_w[fn]
    return 1.0


def partition_tests(
    selected: list[tuple[int, str, str]],
    k: int,
    n: int,
    tests_w: dict[str, float],
    files_w: dict[str, float],
) -> list[tuple[int, str, str]]:
    """Partition `selected` into shard `k/n`.
    When weights are provided and `n > 1`, uses deterministic Longest-Processing-Time-first (LPT)
    greedy bin-packing (tie-breaking by original position) so every test lands in exactly one shard."""
    if n == 1:
        return list(selected)
    if not tests_w and not files_w:
        return [item for i, item in enumerate(selected) if (i % n) == (k - 1)]
    weighted = [
        (test_weight(fn, name, tests_w, files_w), pos, (idx, fn, name))
        for pos, (idx, fn, name) in enumerate(selected)
    ]
    weighted.sort(key=lambda t: (-t[0], t[1]))
    loads = [0.0] * n
    buckets: list[list[tuple[int, str, str]]] = [[] for _ in range(n)]
    for w, _, item in weighted:
        target = min(range(n), key=lambda s: (loads[s], s))
        buckets[target].append(item)
        loads[target] += w
    return buckets[k - 1]


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def testbin_meta_path(bin_path: str) -> str:
    return bin_path + ".testmeta.json"


def save_testbin(
    src_bin: str,
    dst_bin: str,
    pkg_dir: str,
    all_tests: list[tuple[int, str, str]],
    bin_env: dict[str, str],
) -> None:
    """Save a compiled testbin + companion metadata for same-job reuse across steps."""
    os.makedirs(os.path.dirname(os.path.abspath(dst_bin)), exist_ok=True)
    tmp_bin = f"{dst_bin}.tmp.{os.getpid()}"
    shutil.copy2(src_bin, tmp_bin)
    os.chmod(tmp_bin, 0o755)
    os.replace(tmp_bin, dst_bin)
    meta = {
        "pkg_dir": os.path.abspath(pkg_dir),
        "binary_sha256": sha256_file(dst_bin),
        "tests": [name for _, _, name in all_tests],
        "env": bin_env,
    }
    tmp_meta = f"{testbin_meta_path(dst_bin)}.tmp.{os.getpid()}"
    with open(tmp_meta, "w", encoding="utf-8") as f:
        json.dump(meta, f)
    os.replace(tmp_meta, testbin_meta_path(dst_bin))


def verify_reused_testbin(
    bin_path: str,
    pkg_dir: str,
    all_tests: list[tuple[int, str, str]],
) -> tuple[str, dict[str, str]]:
    """Verify a same-job saved testbin matches `pkg_dir`, `binary_sha256`, and discovered `tests`."""
    if not (os.path.isfile(bin_path) and os.access(bin_path, os.X_OK)):
        sys.stderr.write(f"FAIL: --reuse-testbin binary not found or not executable: {bin_path}\n")
        sys.exit(2)
    mp = testbin_meta_path(bin_path)
    if not os.path.isfile(mp):
        sys.stderr.write(f"FAIL: --reuse-testbin companion metadata missing: {mp}\n")
        sys.exit(2)
    meta = json.load(open(mp, encoding="utf-8"))
    if meta.get("pkg_dir") != os.path.abspath(pkg_dir):
        sys.stderr.write(
            f"FAIL: --reuse-testbin pkg_dir mismatch: saved={meta.get('pkg_dir')!r} vs requested={os.path.abspath(pkg_dir)!r}\n"
        )
        sys.exit(2)
    saved_sha = meta.get("binary_sha256")
    actual_sha = sha256_file(bin_path)
    if not isinstance(saved_sha, str) or saved_sha != actual_sha:
        sys.stderr.write(
            f"FAIL: --reuse-testbin binary_sha256 mismatch: saved={saved_sha!r} vs actual={actual_sha!r}\n"
        )
        sys.exit(2)
    discovered_names = [name for _, _, name in all_tests]
    saved_names = meta.get("tests")
    if saved_names != discovered_names:
        sys.stderr.write(
            f"FAIL: --reuse-testbin test list mismatch: saved={len(saved_names) if isinstance(saved_names, list) else -1} "
            f"vs discovered={len(discovered_names)}\n"
        )
        sys.exit(2)
    saved_env = meta.get("env")
    if not isinstance(saved_env, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in saved_env.items()):
        sys.stderr.write(f"FAIL: --reuse-testbin companion metadata has no testbin env: {mp}\n")
        sys.exit(2)
    return bin_path, saved_env


def build_chunks(
    shard_tests: list[tuple[int, str, str]],
    chunk_size: int,
    known_fails: dict[str, dict],
    heavy_singleton_s: float = 0.0,
    tests_w: dict[str, float] | None = None,
    files_w: dict[str, float] | None = None,
) -> list[tuple[float, list[tuple[int, str]]]]:
    """Batch normal tests by `chunk_size`, isolating allowlisted `known_fails` and heavy tests
    (`weight >= heavy_singleton_s`) into 1-test chunks, ordered heaviest-first to minimize straggler tails."""
    tw = tests_w or {}
    fw = files_w or {}
    has_weights = bool(tw or fw)
    singles: list[tuple[float, list[tuple[int, str]]]] = []
    normal: list[tuple[float, int, tuple[int, str]]] = []
    for pos, (idx, fn, name) in enumerate(shard_tests):
        w = test_weight(fn, name, tw, fw) if has_weights else 1.0
        if name in known_fails or (heavy_singleton_s > 0.0 and w >= heavy_singleton_s):
            singles.append((w, [(idx, name)]))
        else:
            normal.append((w, pos, (idx, name)))
    if has_weights:
        normal.sort(key=lambda t: (-t[0], t[1]))
    chunks: list[tuple[float, list[tuple[int, str]]]] = list(singles)
    for i in range(0, len(normal), chunk_size):
        grp = normal[i : i + chunk_size]
        chunks.append((sum(t[0] for t in grp), [t[2] for t in grp]))
    if has_weights:
        chunks.sort(key=lambda item: -item[0])
    return chunks


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pkg_dir")
    ap.add_argument("--shard", required=True, help="1-indexed k/N (e.g. 1/4)")
    ap.add_argument("--include-file", action="append", default=[])
    ap.add_argument("--include-file-substr", action="append", default=[])
    ap.add_argument("--exclude-file-substr", action="append", default=[])
    ap.add_argument(
        "--include-name-substr",
        action="append",
        default=[],
        help="Also select tests whose name contains this (union with the file selectors), so a few single tests ride on the same linked testbin",
    )
    ap.add_argument("--known-fail-file", default=None)
    ap.add_argument("--weights-file", default=None)
    ap.add_argument("--save-testbin", default=None)
    ap.add_argument("--reuse-testbin", default=None)
    ap.add_argument("--chunk-size", type=int, default=8)
    ap.add_argument("--jobs", type=int, default=max(1, min(os.cpu_count() or 4, 4)))
    ap.add_argument("--allow-empty-shard", action="store_true")
    ap.add_argument(
        "--fps",
        default=None,
        help="Optional comma-separated MBUI_TEST_FPS values (e.g. 60,120) run across one shared worker pool on one linked testbin",
    )
    args = ap.parse_args()

    if args.save_testbin and args.reuse_testbin:
        sys.stderr.write("FAIL: --save-testbin and --reuse-testbin are mutually exclusive\n")
        return 2

    try:
        fps_passes = parse_fps_list(args.fps)
    except ValueError as e:
        sys.stderr.write(f"FAIL: invalid --fps {args.fps!r}: {e}\n")
        return 2

    try:
        heavy_singleton_s, tests_w, files_w = load_weights(args.weights_file)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        sys.stderr.write(f"FAIL: invalid --weights-file {args.weights_file!r}: {e}\n")
        return 2

    k_s, n_s = args.shard.split("/")
    k, n = int(k_s), int(n_s)
    if not (1 <= k <= n):
        sys.stderr.write(f"FAIL: invalid shard {args.shard}\n")
        return 2

    pionc = os.environ.get("PIONC", "pionc")
    all_tests = discover_tests(args.pkg_dir)
    if not all_tests:
        sys.stderr.write(f"FAIL: 0 tests discovered in {args.pkg_dir}\n")
        return 2

    eligible: list[tuple[int, str, str]] = []
    for idx, fn, name in all_tests:
        if args.exclude_file_substr and any(s in fn for s in args.exclude_file_substr):
            continue
        eligible.append((idx, fn, name))

    if args.include_file:
        unmatched_exact = [
            f for f in args.include_file if not any(fn == f for _, fn, _ in eligible)
        ]
        if unmatched_exact:
            sys.stderr.write(
                f"FAIL: --include-file selector(s) matched 0 tests in {args.pkg_dir}: {unmatched_exact} "
                f"(exclude={args.exclude_file_substr}, total={len(all_tests)})\n"
            )
            return 2

    if args.include_file_substr:
        unmatched = [
            s for s in args.include_file_substr if not any(s in fn for _, fn, _ in eligible)
        ]
        if unmatched:
            sys.stderr.write(
                f"FAIL: --include-file-substr selector(s) matched 0 tests in {args.pkg_dir}: {unmatched} "
                f"(exclude={args.exclude_file_substr}, total={len(all_tests)})\n"
            )
            return 2

    if args.include_name_substr:
        unmatched_names = [
            s for s in args.include_name_substr if not any(s in name for _, _, name in eligible)
        ]
        if unmatched_names:
            sys.stderr.write(
                f"FAIL: --include-name-substr selector(s) matched 0 tests in {args.pkg_dir}: {unmatched_names} "
                f"(exclude={args.exclude_file_substr}, total={len(all_tests)})\n"
            )
            return 2

    has_include = bool(args.include_file or args.include_file_substr or args.include_name_substr)
    exact_files = set(args.include_file)
    selected: list[tuple[int, str, str]] = []
    for idx, fn, name in eligible:
        if has_include and not (
            fn in exact_files
            or any(s in fn for s in args.include_file_substr)
            or any(s in name for s in args.include_name_substr)
        ):
            continue
        selected.append((idx, fn, name))

    if not selected:
        sys.stderr.write(
            f"FAIL: 0 tests matched filters in {args.pkg_dir} "
            f"(include_file={args.include_file}, include={args.include_file_substr}, include_name={args.include_name_substr}, exclude={args.exclude_file_substr}, total={len(all_tests)})\n"
        )
        return 2

    known_fails = load_known_fails(args.known_fail_file)
    selected_names = {name for _, _, name in selected}
    stale_known = sorted(name for name in known_fails if name not in selected_names)
    if stale_known:
        sys.stderr.write(
            f"FAIL: --known-fail-file contains {len(stale_known)} test name(s) not present in selected tests "
            f"for {args.pkg_dir}: {stale_known}\n"
        )
        return 2

    shard_tests = partition_tests(selected, k, n, tests_w, files_w)
    print(
        f"Shard {k}/{n} for {args.pkg_dir}: {len(shard_tests)}/{len(selected)} tests "
        f"(total pkg tests={len(all_tests)}, jobs={args.jobs}, chunk={args.chunk_size}, known_fails={len(known_fails)})",
        flush=True,
    )
    if not shard_tests:
        if args.allow_empty_shard:
            return 0
        sys.stderr.write(f"FAIL: shard {k}/{n} selected 0 tests (only {len(selected)} selected tests total)\n")
        return 2

    any_failed = False
    t_all = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="pion-shard-") as tmp_dir:
        if args.reuse_testbin:
            testbin, bin_env = verify_reused_testbin(args.reuse_testbin, args.pkg_dir, all_tests)
        else:
            testbin, bin_env = build_and_find_testbin(pionc, args.pkg_dir, tmp_dir, all_tests)
            if args.save_testbin:
                save_testbin(testbin, args.save_testbin, args.pkg_dir, all_tests, bin_env)
        weighted_chunks = build_chunks(
            shard_tests,
            args.chunk_size,
            known_fails,
            heavy_singleton_s=heavy_singleton_s,
            tests_w=tests_w,
            files_w=files_w,
        )

        # Schedule all (fps, chunk) work items through ONE shared ThreadPoolExecutor,
        # ordering higher-FPS and heavier chunks first so heavy tests never sit behind
        # a cross-FPS barrier idling worker cores.
        # Each pass runs the testbin under the env pionc gives it (`PION_TEST_PKG_DIR`), as `pionc test` does.
        pass_envs: dict[int | None, dict[str, str] | None] = {}
        for fps in fps_passes:
            e = os.environ.copy()
            e.update(bin_env)
            if fps is not None:
                e["MBUI_TEST_FPS"] = str(fps)
            pass_envs[fps] = e

        work_items: list[tuple[float, int, int, int | None, list[tuple[int, str]]]] = []
        for pass_idx, fps in enumerate(fps_passes):
            fps_scale = float(fps) if fps is not None else 60.0
            for chunk_idx, (w, chunk) in enumerate(weighted_chunks):
                work_items.append((w * fps_scale, pass_idx, chunk_idx, fps, chunk))
        work_items.sort(key=lambda it: (-it[0], it[1], it[2]))

        results_by_pass: dict[int, list[tuple[int, list[tuple[str, bool, int, str]]]]] = {
            i: [] for i in range(len(fps_passes))
        }
        pass_remaining: dict[int, int] = {
            i: len(weighted_chunks) for i in range(len(fps_passes))
        }
        pass_elapsed: dict[int, float] = {}
        t_exec = time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as ex:
            fut_meta = {
                ex.submit(run_chunk, testbin, chunk, pass_envs[fps]): (pass_idx, chunk_idx)
                for _, pass_idx, chunk_idx, fps, chunk in work_items
            }
            for fut in concurrent.futures.as_completed(fut_meta):
                pass_idx, chunk_idx = fut_meta[fut]
                results_by_pass[pass_idx].append((chunk_idx, fut.result()))
                pass_remaining[pass_idx] -= 1
                if pass_remaining[pass_idx] == 0:
                    pass_elapsed[pass_idx] = time.monotonic() - t_exec
        exec_elapsed = time.monotonic() - t_exec

        for pass_idx, fps in enumerate(fps_passes):
            fps_tag = f" [{fps}fps]" if fps is not None else ""
            ordered = sorted(results_by_pass[pass_idx], key=lambda pair: pair[0])
            results: list[tuple[str, bool, int, str]] = []
            for _, batch in ordered:
                results.extend(batch)

            passed = 0
            expected_failed = 0
            unexpected_failed: list[tuple[str, str]] = []
            unexpected_passed: list[str] = []
            for name, ok, rc, full_detail in results:
                if ok:
                    passed += 1
                    if name in known_fails:
                        unexpected_passed.append(name)
                else:
                    if name in known_fails:
                        matched, why = match_known_fail(known_fails[name], rc, full_detail)
                        if matched:
                            expected_failed += 1
                        else:
                            unexpected_failed.append(
                                (
                                    name,
                                    f"[KNOWN-FAIL SIGNATURE MISMATCH: {why}]\nexit={rc}\n{full_detail[-2000:]}",
                                )
                            )
                    else:
                        unexpected_failed.append((name, f"exit={rc}\n{full_detail[-2000:]}"))

            p_elapsed = pass_elapsed.get(pass_idx, exec_elapsed)
            pool_note = f" (shared pool {exec_elapsed:.1f}s)" if len(fps_passes) > 1 else ""
            print(
                f"Shard {k}/{n}{fps_tag} done in {p_elapsed:.1f}s{pool_note}: "
                f"passed={passed}, expected_upstream_red={expected_failed}, unexpected_failed={len(unexpected_failed)}",
                flush=True,
            )
            for name in unexpected_passed:
                print(
                    f"::notice::Known upstream-red test now PASSES{fps_tag} (remove from allowlist): {name}",
                    flush=True,
                )
            for name, detail in unexpected_failed:
                print(f"::error::FAIL{fps_tag}: {name}\n{detail}", flush=True)
            if unexpected_failed:
                any_failed = True
    if len(fps_passes) > 1:
        print(
            f"Shard {k}/{n} all {len(fps_passes)} FPS passes done in {time.monotonic() - t_all:.1f}s",
            flush=True,
        )
    return 1 if any_failed else 0


if __name__ == "__main__":
    sys.exit(main())
