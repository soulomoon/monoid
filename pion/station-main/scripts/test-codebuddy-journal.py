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
            assert "directory sync failed or unsupported" in refused.stderr
            assert (root / "unsupported" / "history.jsonl").read_bytes() == b"head"
            print("CodeBuddy journal: Windows directory sync is unsupported and was refused")
            return

        run("normal", "seed")
        history = root / "normal" / "history.jsonl"
        assert history.read_bytes() == b"headAB"
        if os.name != "nt":
            assert stat.S_IMODE(history.stat().st_mode) == 0o600
            assert stat.S_IMODE((root / "normal" / "checkpoint.json").stat().st_mode) == 0o600
        run("normal", "seed", ok=False)
        run("normal", "recover")
        run("normal", "recover")
        assert history.read_bytes() == b"headABCD"

        for name, initial in (("unwritten", b"head"), ("written", b"headABCD")):
            run(name, "seed")
            path = root / name / "history.jsonl"
            path.write_bytes(initial)
            run(name, "recover")
            assert path.read_bytes() == b"headABCD"

        run("conflict", "seed")
        conflict = root / "conflict" / "history.jsonl"
        conflict.write_bytes(b"headAX")
        run("conflict", "recover", ok=False)
        assert conflict.read_bytes() == b"headAX"

        run("corrupt", "seed")
        checkpoint = root / "corrupt" / "checkpoint.json"
        checkpoint.write_bytes(b"{broken")
        run("corrupt", "recover", ok=False)
        assert (root / "corrupt" / "history.jsonl").read_bytes() == b"headAB"
        assert checkpoint.read_bytes() == b"{broken"

        run("foreign", "seed")
        foreign = root / "foreign" / "checkpoint.json"
        foreign.write_bytes((root / "normal" / "checkpoint.json").read_bytes())
        run("foreign", "recover", ok=False)
        assert (root / "foreign" / "history.jsonl").read_bytes() == b"headAB"

        if os.name != "nt":
            run("symlink", "seed")
            link = root / "symlink" / "history.jsonl"
            victim = root / "victim"
            victim.write_bytes(b"untouched")
            link.unlink()
            link.symlink_to(victim)
            run("symlink", "recover", ok=False)
            assert victim.read_bytes() == b"untouched"

            run("link-checkpoint", "seed")
            link = root / "link-checkpoint" / "checkpoint.json"
            link.unlink()
            link.symlink_to(victim)
            run("link-checkpoint", "recover", ok=False)
            assert victim.read_bytes() == b"untouched"

    print("CodeBuddy journal: process recovery and file conflict checks passed")


if __name__ == "__main__":
    main()
