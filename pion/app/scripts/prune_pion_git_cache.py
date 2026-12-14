#!/usr/bin/env python3
"""Verify and prune a `~/.cache/pion/git` directory to the exact lockfile revisions.

`pionc` never reads `~/.cache/pion/git/repos/` once `checkouts/<rev>` (and its
`<rev>.ro` marker) is present. Without pruning before `actions/cache/save`,
restore-key fallback accumulates bare git mirrors and every historical checkout
revision (~550 MB -> 10-14 s restore on every Linux CI job).

This script:
1. Parses every `(rev, subdir)` git dependency in the given `pion.lock` files.
2. Verifies every pinned `checkouts/<rev>/<subdir>/pion.toml` manifest exists
   (fail-closed: exits 1 without deleting anything if any manifest is missing).
3. Drops `<cache_dir>/repos/` and any entry under `<cache_dir>/checkouts/` that
   is neither a pinned `<rev>` directory nor its `<rev>.ro` marker file.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import stat
import sys
from pathlib import Path

REV_RE = re.compile(r'^rev\s*=\s*"([0-9a-f]{40})"$')
SUBDIR_RE = re.compile(r'^subdir\s*=\s*"([^"]*)"$')


def parse_lock_pairs(lock_paths: list[Path]) -> list[tuple[str, str]]:
    """Return sorted unique `(rev, normalized_subdir)` tuples from lockfiles."""
    pairs: set[tuple[str, str]] = set()
    for path in lock_paths:
        rev = ""
        subdir = ""

        def flush() -> None:
            nonlocal rev, subdir
            if rev:
                pairs.add((rev, subdir))
            rev = ""
            subdir = ""

        with path.open("r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if line == "[[package]]":
                    flush()
                    continue
                m_rev = REV_RE.match(line)
                if m_rev:
                    rev = m_rev.group(1)
                    continue
                m_sub = SUBDIR_RE.match(line)
                if m_sub:
                    sub = m_sub.group(1)
                    while sub.startswith("./"):
                        sub = sub[2:]
                    subdir = sub.strip("/")
                    continue
        flush()
    return sorted(pairs)


def _on_rm_error(func, path, _exc_info) -> None:
    try:
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)
    except OSError:
        pass
    parent = os.path.dirname(path)
    if parent:
        try:
            os.chmod(parent, stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)
        except OSError:
            pass
    func(path)


def _force_remove(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        try:
            path.chmod(stat.S_IRUSR | stat.S_IWUSR)
        except OSError:
            pass
        path.unlink()
    elif path.is_dir():
        if sys.version_info >= (3, 12):
            shutil.rmtree(path, onexc=_on_rm_error)
        else:
            shutil.rmtree(path, onerror=_on_rm_error)


def _manifest_exists(cache_dir: Path, rev: str, subdir: str) -> bool:
    """Return True if pinned `(rev, subdir)` manifest exists under `checkouts/` or `sparse/`."""
    for bucket in ("checkouts", "sparse"):
        base = cache_dir / bucket / rev
        manifest = base / subdir / "pion.toml" if subdir else base / "pion.toml"
        if manifest.is_file():
            return True
    return False


def verify_and_prune(cache_dir: Path, lock_paths: list[Path]) -> tuple[bool, str]:
    """Verify all pinned manifests exist, then prune `repos/`/`repos-v2/` and stale checkouts.

    Compatible with both pionc `checkouts/<rev>` + `repos/` (pinned `0f842dc1`)
    and newer `sparse/<rev>` + `repos-v2/` cache layouts.
    """
    if not lock_paths:
        return False, "no pion.lock files specified"
    for lp in lock_paths:
        if not lp.is_file():
            return False, f"missing lockfile: {lp}"

    pairs = parse_lock_pairs(lock_paths)
    if not pairs:
        return False, "no git revisions found in lockfiles"

    missing: list[str] = []
    for rev, subdir in pairs:
        if not _manifest_exists(cache_dir, rev, subdir):
            missing.append(f"{rev}/{subdir}" if subdir else rev)
    if missing:
        sample = ", ".join(missing[:3])
        return False, f"incomplete checkouts: missing {len(missing)}/{len(pairs)} manifest(s) ({sample})"

    pinned_revs = {rev for rev, _ in pairs}
    dropped_repos = False
    for mirror_name in ("repos", "repos-v2", "trash"):
        repos_dir = cache_dir / mirror_name
        if repos_dir.exists() or repos_dir.is_symlink():
            _force_remove(repos_dir)
            dropped_repos = True

    dropped_entries = 0
    if cache_dir.is_dir():
        for entry in sorted(cache_dir.iterdir()):
            if ".tmp." in entry.name:
                _force_remove(entry)
                dropped_entries += 1
    for bucket in ("checkouts", "sparse"):
        bucket_dir = cache_dir / bucket
        if bucket_dir.is_dir():
            for entry in sorted(bucket_dir.iterdir()):
                name = entry.name
                if entry.is_dir() and not entry.is_symlink() and name in pinned_revs:
                    continue
                if entry.is_file() and name.endswith(".ro") and name[:-3] in pinned_revs:
                    continue
                _force_remove(entry)
                dropped_entries += 1

    return (
        True,
        f"verified {len(pairs)} manifest(s) across {len(pinned_revs)} rev(s); "
        f"dropped_repos={dropped_repos}, dropped_stale={dropped_entries}",
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--cache-dir", required=True, help="Path to ~/.cache/pion/git")
    ap.add_argument("locks", nargs="+", help="One or more pion.lock files")
    args = ap.parse_args(argv)

    ok, msg = verify_and_prune(Path(args.cache_dir).expanduser(), [Path(p) for p in args.locks])
    stream = sys.stdout if ok else sys.stderr
    print(f"prune_pion_git_cache: {msg}", file=stream)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
