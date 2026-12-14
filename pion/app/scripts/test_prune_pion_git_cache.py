#!/usr/bin/env python3
"""Unit tests for pion/app/scripts/prune_pion_git_cache.py."""

from __future__ import annotations

import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prune_pion_git_cache as pruner


REV_A = "a" * 40
REV_B = "b" * 40
REV_OLD = "c" * 40


class PrunePionGitCacheTest(unittest.TestCase):
    def _write_lock(self, path: Path, content: str) -> Path:
        path.write_text(content, encoding="utf-8")
        return path

    def test_parses_unique_rev_subdir_pairs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            l1 = self._write_lock(
                root / "a.lock",
                f'''
[[package]]
name = "ui"
git = "https://github.com/AFK-surf/invar.git"
rev = "{REV_A}"
subdir = "./packages/ui/"

[[package]]
name = "view"
git = "https://github.com/AFK-surf/invar.git"
rev = "{REV_A}"
subdir = "packages/view"
''',
            )
            l2 = self._write_lock(
                root / "b.lock",
                f'''
[[package]]
name = "ui"
git = "https://github.com/AFK-surf/invar.git"
rev = "{REV_A}"
subdir = "packages/ui"

[[package]]
name = "rootpkg"
git = "https://github.com/AFK-surf/example.git"
rev = "{REV_B}"
''',
            )
            self.assertEqual(
                pruner.parse_lock_pairs([l1, l2]),
                [(REV_A, "packages/ui"), (REV_A, "packages/view"), (REV_B, "")],
            )

    def test_drops_repos_and_stale_checkouts_including_readonly(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cache = root / "git"
            lock = self._write_lock(
                root / "pion.lock",
                f'''
[[package]]
name = "ui"
rev = "{REV_A}"
subdir = "packages/ui"
''',
            )
            # Pinned checkout + .ro marker
            pinned_dir = cache / "checkouts" / REV_A / "packages" / "ui"
            pinned_dir.mkdir(parents=True)
            (pinned_dir / "pion.toml").write_text('name = "ui"\n', encoding="utf-8")
            (cache / "checkouts" / f"{REV_A}.ro").write_text("", encoding="utf-8")

            # Bare repo mirror + read-only stale checkout + stale .ro marker
            repo_pack = cache / "repos" / "invar.git" / "objects"
            repo_pack.mkdir(parents=True)
            (repo_pack / "pack.idx").write_bytes(b"pack")

            stale_dir = cache / "checkouts" / REV_OLD
            stale_dir.mkdir(parents=True)
            stale_file = stale_dir / "readonly.txt"
            stale_file.write_text("old", encoding="utf-8")
            os.chmod(stale_file, stat.S_IRUSR)
            os.chmod(stale_dir, stat.S_IRUSR | stat.S_IXUSR)
            (cache / "checkouts" / f"{REV_OLD}.ro").write_text("", encoding="utf-8")

            ok, msg = pruner.verify_and_prune(cache, [lock])
            self.assertTrue(ok, msg)
            self.assertIn("dropped_repos=True", msg)
            self.assertIn("dropped_stale=2", msg)
            self.assertFalse((cache / "repos").exists())
            self.assertFalse((cache / "checkouts" / REV_OLD).exists())
            self.assertFalse((cache / "checkouts" / f"{REV_OLD}.ro").exists())
            self.assertTrue((pinned_dir / "pion.toml").is_file())
            self.assertTrue((cache / "checkouts" / f"{REV_A}.ro").is_file())

    def test_fails_closed_without_deleting_when_manifest_missing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cache = root / "git"
            lock = self._write_lock(
                root / "pion.lock",
                f'''
[[package]]
name = "ui"
rev = "{REV_A}"
subdir = "packages/ui"
''',
            )
            (cache / "repos").mkdir(parents=True)
            (cache / "checkouts" / REV_OLD).mkdir(parents=True)

            ok, msg = pruner.verify_and_prune(cache, [lock])
            self.assertFalse(ok)
            self.assertIn("missing 1/1 manifest(s)", msg)
            self.assertTrue((cache / "repos").is_dir())
            self.assertTrue((cache / "checkouts" / REV_OLD).is_dir())

    def test_supports_sparse_and_drops_repos_v2(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cache = root / "git"
            lock = self._write_lock(
                root / "pion.lock",
                f'''
[[package]]
name = "ui"
rev = "{REV_A}"
subdir = "packages/ui"
''',
            )
            sparse_dir = cache / "sparse" / REV_A / "packages" / "ui"
            sparse_dir.mkdir(parents=True)
            (sparse_dir / "pion.toml").write_text('name = "ui"\n', encoding="utf-8")
            (cache / "sparse" / f"{REV_A}.ro").write_text("", encoding="utf-8")
            (cache / "sparse" / REV_OLD).mkdir(parents=True)
            (cache / "repos-v2" / "invar.git").mkdir(parents=True)
            (cache / "trash" / "old").mkdir(parents=True)
            (cache / "fetch.tmp.123").mkdir(parents=True)

            ok, msg = pruner.verify_and_prune(cache, [lock])
            self.assertTrue(ok, msg)
            self.assertIn("dropped_repos=True", msg)
            self.assertIn("dropped_stale=2", msg)
            self.assertFalse((cache / "repos-v2").exists())
            self.assertFalse((cache / "trash").exists())
            self.assertFalse((cache / "fetch.tmp.123").exists())
            self.assertFalse((cache / "sparse" / REV_OLD).exists())
            self.assertTrue((sparse_dir / "pion.toml").is_file())
            self.assertTrue((cache / "sparse" / f"{REV_A}.ro").is_file())

    def test_repo_lockfiles_parse_cleanly(self) -> None:
        repo_root = Path(__file__).resolve().parents[3]
        pairs = pruner.parse_lock_pairs(
            [repo_root / "pion/ui/pion.lock", repo_root / "pion/app/pion.lock"]
        )
        self.assertGreater(len(pairs), 10)
        for rev, _ in pairs:
            self.assertEqual(len(rev), 40)


if __name__ == "__main__":
    unittest.main()
