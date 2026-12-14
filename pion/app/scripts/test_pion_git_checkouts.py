#!/usr/bin/env python3
"""Tests of pion_git_checkouts.sh over git repositories made here, and of how pion-ui.yml's Windows jobs use it.

  python3 pion/app/scripts/test_pion_git_checkouts.py
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
# (a git hook runs this with the repository's own GIT_DIR and GIT_INDEX_FILE set: every inherited GIT_* goes, or the
# repositories made here would commit into the caller's)
GIT_ENV = {
    **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
}


def git(*args: str, cwd: Path | None = None) -> str:
    return subprocess.run(["git", *args], cwd=cwd, env=GIT_ENV, check=True, capture_output=True, text=True).stdout


def make_repo(root: Path, name: str, commits: list[dict[str, str]]) -> tuple[str, list[str]]:
    """A bare repository `<name>.git` with one commit a files map; its URL and the commits' revs."""
    work = root / f"{name}-work"
    work.mkdir()
    git("init", "-q", "-b", "main", cwd=work)
    revs = []
    for files in commits:
        for rel, text in files.items():
            p = work / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
        git("add", "-A", cwd=work)
        git("commit", "-q", "-m", "c", cwd=work)
        revs.append(git("rev-parse", "HEAD", cwd=work).strip())
    bare = root / f"{name}.git"
    git("clone", "-q", "--bare", str(work), str(bare))
    return str(bare), revs


def lock(path: Path, entries: list[tuple[str, str, str]]) -> Path:
    body = "# pion.lock\nversion = 1\n"
    for url, rev, subdir in entries:
        body += f'\n[[package]]\nname = "x"\ngit = "{url}"\nref = "rev:{rev}"\nrev = "{rev}"\nsubdir = "{subdir}"\n'
    path.write_text(body, encoding="utf-8")
    return path


def files(d: Path) -> set[str]:
    return {p.relative_to(d).as_posix() for p in d.rglob("*") if p.is_file()}


class CheckoutsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        # invar-like: two revs, the second with a WebView2 fetcher that leaves a mark beside it.
        self.invar, self.irevs = make_repo(self.root, "invar", [
            {"packages/ui/pion.toml": "[package]\n", "packages/host/native/h.c": "", "web/app.js": ""},
            {"packages/host/tools/fetch-webview2.sh": 'touch "$(dirname "$0")/fetched"\n'},
        ])
        self.pp, self.prevs = make_repo(self.root, "pion-packages", [{"packages/a/pion.toml": "[package]\n"}])
        self.app = lock(self.root / "app.lock", [(self.invar, self.irevs[1], "packages/host"),
                                                 (self.pp, self.prevs[0], "packages/a")])
        self.ui = lock(self.root / "ui.lock", [(self.invar, self.irevs[0], "packages/ui")])
        self.git_root = self.root / "cache" / "git"

    def tearDown(self) -> None:
        self.td.cleanup()

    def run_script(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["bash", str(HERE / "pion_git_checkouts.sh"), *args], env=GIT_ENV, capture_output=True,
                              text=True)

    def test_named_repos_whole_and_nothing_else(self) -> None:
        r = self.run_script("--repo", self.invar, "--webview2", str(self.app), str(self.git_root),
                            str(self.root / "mirrors"), str(self.app), str(self.ui))
        self.assertEqual(r.returncode, 0, r.stderr)
        co = self.git_root / "checkouts"
        self.assertEqual(sorted(p.name for p in co.iterdir()), sorted(self.irevs))
        self.assertEqual(files(co / self.irevs[0]), {"packages/ui/pion.toml", "packages/host/native/h.c", "web/app.js"})
        self.assertEqual(files(co / self.irevs[1]), {"packages/ui/pion.toml", "packages/host/native/h.c", "web/app.js",
                                                     "packages/host/tools/fetch-webview2.sh",
                                                     "packages/host/tools/fetched"})
        self.assertFalse((co / self.irevs[0] / ".git").exists())
        self.assertFalse((self.git_root / "sparse").exists())

    def test_webview2_only_for_its_lock(self) -> None:
        r = self.run_script("--repo", self.invar, "--webview2", str(self.ui), str(self.git_root),
                            str(self.root / "mirrors"), str(self.app), str(self.ui))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse((self.git_root / "checkouts" / self.irevs[1] / "packages/host/tools/fetched").exists())

    def test_failures_fail_it(self) -> None:
        bad = lock(self.root / "bad.lock", [(self.invar, "f" * 40, "packages/ui")])
        r = self.run_script("--repo", self.invar, str(self.git_root), str(self.root / "m1"), str(bad))
        self.assertNotEqual(r.returncode, 0)
        r = self.run_script("--repo", str(self.root / "gone.git"), str(self.git_root), str(self.root / "m2"),
                            str(self.app))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("locked at no rev", r.stderr)
        r = self.run_script(str(self.git_root), str(self.root / "m3"), str(self.app))
        self.assertEqual(r.returncode, 64)


class WorkflowTest(unittest.TestCase):
    """pion-ui.yml's two Windows jobs restore one exact v3 key and make cold checkouts the one way."""

    wf = (ROOT / ".github/workflows/pion-ui.yml").read_text(encoding="utf-8")
    action = (ROOT / ".github/actions/pion-ui/action.yml").read_text(encoding="utf-8")

    def test_two_jobs_one_way(self) -> None:
        calls = re.findall(r"bash pion/app/scripts/pion_git_checkouts\.sh[^\n]*\\\n[^\n]*\n", self.wf)
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(set(calls)), 1)
        self.assertIn("--repo https://github.com/AFK-surf/invar.git --webview2 pion/app/pion.lock", calls[0])
        fetches = re.findall(r'"\$PREFIX/bin/pionc\.exe" fetch --locked pion/(app|ui) > /dev/null', self.wf)
        self.assertEqual(fetches, ["app", "ui"] * 2)
        for gone in ("need_full", "sparse-checkout init", "sparse-checkout set"):
            self.assertFalse(gone in self.wf, gone)

    def test_v3_exact_alone(self) -> None:
        keys = re.findall(r"pion-ui-git-win-v\d+-[^\n]*", self.wf + self.action)
        self.assertEqual(len(keys), 4)
        self.assertTrue(all(k == "pion-ui-git-win-v3-${{ hashFiles('pion/ui/pion.lock', 'pion/app/pion.lock') }}"
                            for k in keys), keys)
        for m in re.finditer(r"key: pion-ui-git-win-v3-[^\n]*\n(\s+restore-keys: \|\n(?:\s+[^\n]+\n)*)?", self.action):
            self.assertNotIn("win-v", m.group(1) or "")

    def test_saved_once_verified(self) -> None:
        verify = self.wf.index("id: git-verify")
        save = self.wf.index("steps.git-verify.outputs.ok == 'true'")
        build = self.wf.index("Build Windows x64 stillfail_host")
        self.assertLess(verify, save)
        self.assertLess(save, build)
        step = self.wf[verify:save]
        self.assertLess(step.index("prune_pion_git_cache.py"), step.index("fetch --locked --offline pion/app"))
        self.assertIn("fetch --locked --offline pion/ui", step)


if __name__ == "__main__":
    unittest.main()
