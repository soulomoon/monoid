#!/usr/bin/env python3
"""Sharded Pion package test runner with strict `pionc` `-2` batch-token protocol,
compiler `testmeta` index verification, and exact ordered-line known-upstream-red matching.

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
    compiled `testmeta` file produced by `pionc` (exiting 2 on any mismatch).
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
import json
import os
import re
import secrets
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


def unescape_testmeta_line(s: str) -> str:
    """Exact port of `drv_testmeta_unescape` from `AFK-surf/pion` `main.pion`."""
    out: list[str] = []
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == "\\" and i + 1 < n:
            nxt = s[i + 1]
            if nxt == "\\":
                out.append("\\")
            elif nxt == "n":
                out.append("\n")
            elif nxt == "r":
                out.append("\r")
            elif nxt == "t":
                out.append("\t")
            else:
                out.append(ch + nxt)
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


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
) -> str:
    """Link `<pkg_dir>`'s testbin into an isolated `testbin/`+`testmeta/` dir while sharing CAS `obj`/`sig`/`ccver`,
    and cross-check the compiler's `testmeta` ordered test list against `all_tests`."""
    cas_dir = os.environ.get("PION_CACHE_DIR") or os.path.expanduser("~/.cache/pion/cas")
    os.makedirs(cas_dir, exist_ok=True)
    iso_cas = os.path.join(tmp_dir, "cas")
    tb_dir = os.path.join(iso_cas, "testbin")
    tm_dir = os.path.join(iso_cas, "testmeta")
    os.makedirs(tb_dir, exist_ok=True)
    os.makedirs(tm_dir, exist_ok=True)
    for sub in ("obj", "sig", "ccver", "ssa", "bin", "pins"):
        real_sub = os.path.join(cas_dir, sub)
        os.makedirs(real_sub, exist_ok=True)
        os.symlink(real_sub, os.path.join(iso_cas, sub))
    env = os.environ.copy()
    env["PION_CACHE_DIR"] = iso_cas
    r = subprocess.run(
        [pionc, "test", "--release", "--filter", "__pion_ci_build_only_no_match__", pkg_dir],
        capture_output=True,
        text=True,
        env=env,
    )
    if r.returncode != 0:
        sys.stderr.write(f"FAIL: pionc test build failed for {pkg_dir}:\n{r.stdout}\n{r.stderr}\n")
        sys.exit(2)
    bins = [
        p
        for p in glob.glob(os.path.join(tb_dir, "*"))
        if os.path.isfile(p) and os.access(p, os.X_OK)
    ]
    if not bins:
        # `pionc test` skipped linking when 0 tests matched; link once using a real test name.
        r_link = subprocess.run(
            [pionc, "test", "--release", "--filter", all_tests[0][2], pkg_dir],
            capture_output=True,
            text=True,
            env=env,
        )
        bins = [
            p
            for p in glob.glob(os.path.join(tb_dir, "*"))
            if os.path.isfile(p) and os.access(p, os.X_OK)
        ]
        if not bins and r_link.returncode != 0:
            sys.stderr.write(
                f"FAIL: pionc test fallback link failed for {pkg_dir}:\n{r_link.stdout}\n{r_link.stderr}\n"
            )
            sys.exit(2)
    if len(bins) != 1:
        sys.stderr.write(f"FAIL: expected 1 compiled testbin in {tb_dir}, found {len(bins)}: {bins}\n")
        sys.exit(2)

    # Cross-check compiler `testmeta` ordered test list against source-discovered `all_tests`.
    bin_base = os.path.basename(bins[0])
    meta_files = [p for p in glob.glob(os.path.join(tm_dir, "*")) if os.path.isfile(p)]
    matched_meta: list[str] | None = None
    for mp in meta_files:
        raw_lines = open(mp, encoding="utf-8").read().splitlines()
        if raw_lines and raw_lines[0].strip() == bin_base:
            matched_meta = [unescape_testmeta_line(ln) for ln in raw_lines[1:]]
            break
    if matched_meta is None:
        sys.stderr.write(
            f"FAIL: compiler testmeta for testbin {bin_base!r} not found in {tm_dir} (files={meta_files})\n"
        )
        sys.exit(2)
    discovered_names = [name for _, _, name in all_tests]
    if discovered_names != matched_meta:
        sys.stderr.write(
            f"FAIL: test index order mismatch between discover_tests ({len(discovered_names)}) "
            f"and compiler testmeta ({len(matched_meta)}) for {pkg_dir}\n"
        )
        for i in range(max(len(discovered_names), len(matched_meta))):
            d = discovered_names[i] if i < len(discovered_names) else "<EOF>"
            m = matched_meta[i] if i < len(matched_meta) else "<EOF>"
            if d != m:
                sys.stderr.write(f"  first diff at idx {i}: discovered={d!r} vs testmeta={m!r}\n")
                break
        sys.exit(2)
    return bins[0]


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


def build_chunks(
    shard_tests: list[tuple[int, str]],
    chunk_size: int,
    known_fails: dict[str, dict],
) -> list[list[tuple[int, str]]]:
    """Batch normal tests by `chunk_size`, and isolate allowlisted `known_fails` into
    1-test chunks so an expected failure never forces re-execution of passing neighbors."""
    normal = [pair for pair in shard_tests if pair[1] not in known_fails]
    expected_red = [pair for pair in shard_tests if pair[1] in known_fails]
    chunks = [normal[i : i + chunk_size] for i in range(0, len(normal), chunk_size)]
    chunks.extend([[pair] for pair in expected_red])
    return chunks


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pkg_dir")
    ap.add_argument("--shard", required=True, help="1-indexed k/N (e.g. 1/4)")
    ap.add_argument("--include-file", action="append", default=[])
    ap.add_argument("--include-file-substr", action="append", default=[])
    ap.add_argument("--exclude-file-substr", action="append", default=[])
    ap.add_argument("--known-fail-file", default=None)
    ap.add_argument("--chunk-size", type=int, default=8)
    ap.add_argument("--jobs", type=int, default=max(1, min(os.cpu_count() or 4, 4)))
    ap.add_argument("--allow-empty-shard", action="store_true")
    ap.add_argument(
        "--fps",
        default=None,
        help="Optional comma-separated MBUI_TEST_FPS values (e.g. 60,120) run sequentially on one linked testbin",
    )
    args = ap.parse_args()

    try:
        fps_passes = parse_fps_list(args.fps)
    except ValueError as e:
        sys.stderr.write(f"FAIL: invalid --fps {args.fps!r}: {e}\n")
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

    has_include = bool(args.include_file or args.include_file_substr)
    exact_files = set(args.include_file)
    selected: list[tuple[int, str]] = []
    for idx, fn, name in eligible:
        if has_include and not (
            fn in exact_files or any(s in fn for s in args.include_file_substr)
        ):
            continue
        selected.append((idx, name))

    if not selected:
        sys.stderr.write(
            f"FAIL: 0 tests matched filters in {args.pkg_dir} "
            f"(include_file={args.include_file}, include={args.include_file_substr}, exclude={args.exclude_file_substr}, total={len(all_tests)})\n"
        )
        return 2

    known_fails = load_known_fails(args.known_fail_file)
    selected_names = {name for _, name in selected}
    stale_known = sorted(name for name in known_fails if name not in selected_names)
    if stale_known:
        sys.stderr.write(
            f"FAIL: --known-fail-file contains {len(stale_known)} test name(s) not present in selected tests "
            f"for {args.pkg_dir}: {stale_known}\n"
        )
        return 2

    shard_tests = [pair for i, pair in enumerate(selected) if (i % n) == (k - 1)]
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
        testbin = build_and_find_testbin(pionc, args.pkg_dir, tmp_dir, all_tests)
        chunks = build_chunks(shard_tests, args.chunk_size, known_fails)
        for fps in fps_passes:
            t0 = time.monotonic()
            pass_env = None
            fps_tag = ""
            if fps is not None:
                pass_env = os.environ.copy()
                pass_env["MBUI_TEST_FPS"] = str(fps)
                fps_tag = f" [{fps}fps]"
            results: list[tuple[str, bool, int, str]] = []
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as ex:
                for batch in ex.map(lambda c: run_chunk(testbin, c, env=pass_env), chunks):
                    results.extend(batch)
            elapsed = time.monotonic() - t0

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

            print(
                f"Shard {k}/{n}{fps_tag} done in {elapsed:.1f}s: "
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
