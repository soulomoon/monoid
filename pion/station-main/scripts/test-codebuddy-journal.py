#!/usr/bin/env python3
"""Exercise the Pion journal smoke harness on an isolated real filesystem."""

import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile


def main() -> None:
    binary = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="codebuddy-journal-") as tmp:
        root = Path(tmp)

        def run(name: str, phase: str, ok: bool = True) -> subprocess.CompletedProcess[str]:
            result = subprocess.run(
                [str(binary), "--smoke-codebuddy-journal", str(root / name), phase],
                text=True,
                capture_output=True,
                check=False,
            )
            if (result.returncode == 0) != ok:
                raise AssertionError(f"{name}/{phase}: {result.stdout} {result.stderr}")
            return result

        if os.name == "nt":
            refused = run("unsupported", "seed", ok=False)
            assert "journal lock failed or unsupported" in refused.stderr
            assert not (root / "unsupported" / "smoke-session.jsonl").exists()
            print("CodeBuddy journal: Windows locking is unsupported and was refused")
            return

        run("normal", "seed")
        history = root / "normal" / "smoke-session.jsonl"
        assert history.read_bytes() == b"headAB"
        if os.name != "nt":
            assert stat.S_IMODE(history.stat().st_mode) == 0o600
            assert stat.S_IMODE((root / "normal" / ".smoke-session.sf-journal").stat().st_mode) == 0o600
        run("normal", "seed", ok=False)
        if os.name != "nt":
            import fcntl

            lock = root / "normal" / ".smoke-session.sf-lock"
            with lock.open("rb") as held:
                fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                refused = run("normal", "recover", ok=False)
                assert "journal is already in use" in refused.stderr
                assert history.read_bytes() == b"headAB"
        run("normal", "recover")
        run("normal", "recover")
        assert history.read_bytes() == b"headABCD"

        for name, changed in (("appended", b"headABCD!"), ("truncated", b"headABC")):
            run(name, "seed")
            run(name, "recover")
            changed_history = root / name / "smoke-session.jsonl"
            changed_history.write_bytes(changed)
            run(name, "recover", ok=False)
            assert changed_history.read_bytes() == changed

        for name, initial in (("unwritten", b"head"), ("written", b"headABCD")):
            run(name, "seed")
            path = root / name / "smoke-session.jsonl"
            path.write_bytes(initial)
            run(name, "recover")
            assert path.read_bytes() == b"headABCD"

        run("conflict", "seed")
        conflict = root / "conflict" / "smoke-session.jsonl"
        conflict.write_bytes(b"headAX")
        run("conflict", "recover", ok=False)
        assert conflict.read_bytes() == b"headAX"

        run("corrupt", "seed")
        checkpoint = root / "corrupt" / ".smoke-session.sf-journal"
        checkpoint.write_bytes(b"{broken")
        run("corrupt", "recover", ok=False)
        assert (root / "corrupt" / "smoke-session.jsonl").read_bytes() == b"headAB"
        assert checkpoint.read_bytes() == b"{broken"

        run("foreign", "seed")
        foreign = root / "foreign" / ".smoke-session.sf-journal"
        foreign.write_bytes((root / "normal" / ".smoke-session.sf-journal").read_bytes())
        run("foreign", "recover", ok=False)
        assert (root / "foreign" / "smoke-session.jsonl").read_bytes() == b"headAB"

        if os.name != "nt":
            run("symlink", "seed")
            link = root / "symlink" / "smoke-session.jsonl"
            victim = root / "victim"
            victim.write_bytes(b"untouched")
            link.unlink()
            link.symlink_to(victim)
            run("symlink", "recover", ok=False)
            assert victim.read_bytes() == b"untouched"

            run("link-checkpoint", "seed")
            link = root / "link-checkpoint" / ".smoke-session.sf-journal"
            link.unlink()
            link.symlink_to(victim)
            run("link-checkpoint", "recover", ok=False)
            assert victim.read_bytes() == b"untouched"

            run("link-lock", "seed")
            lock = root / "link-lock" / ".smoke-session.sf-lock"
            lock.unlink()
            lock.symlink_to(victim)
            run("link-lock", "recover", ok=False)
            assert victim.read_bytes() == b"untouched"

            run("hardlink-lock", "seed")
            lock = root / "hardlink-lock" / ".smoke-session.sf-lock"
            lock.unlink()
            victim.chmod(0o600)
            os.link(victim, lock)
            run("hardlink-lock", "recover", ok=False)
            assert victim.read_bytes() == b"untouched"

    print("CodeBuddy journal: process recovery and file conflict checks passed")


if __name__ == "__main__":
    main()
