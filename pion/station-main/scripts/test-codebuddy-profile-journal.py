#!/usr/bin/env python3
"""Check private history-directory preparation in the actual worker."""

import base64
import copy
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile


def main() -> None:
    binary = Path(sys.argv[1]).resolve(strict=True)
    instance = "codebuddy-runner:123:456"
    with tempfile.TemporaryDirectory(prefix="codebuddy-profile-journal-") as tmp:
        root = Path(tmp)

        def worker(profile: Path, session: str = "session_1", runner: str = instance) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [str(binary), "--internal-codebuddy-profile-journal", str(profile), session, runner],
                input="", text=True, capture_output=True, timeout=20, check=False,
            )

        profile = root / "profile"
        profile.mkdir()
        initial = worker(profile)
        if os.name == "nt":
            assert initial.returncode != 0
            assert json.loads(initial.stdout.splitlines()[0])["op"] == "error"
            assert not (profile / "codebuddy").exists()
            print("CodeBuddy profile journal: unsupported Windows directory sync refused before creating files")
            return

        assert initial.returncode == 0, initial.stdout + initial.stderr
        assert json.loads(initial.stdout.splitlines()[0]) == {"op": "ready", "journal": None, "transcriptSize": "0"}
        sessions = profile / "codebuddy" / "sessions"
        assert stat.S_IMODE((profile / "codebuddy").stat().st_mode) & 0o077 == 0
        assert stat.S_IMODE(sessions.stat().st_mode) & 0o077 == 0
        assert (sessions / ".session_1.sf-lock").is_file()
        assert not (sessions / "session_1.jsonl").exists()
        assert worker(profile).returncode == 0
        profile_link = root / "profile-link"
        profile_link.symlink_to(profile, target_is_directory=True)
        assert worker(profile_link, "through-link").returncode != 0
        assert not (sessions / ".through-link.sf-lock").exists()

        invalid = root / "invalid"
        invalid.mkdir()
        assert worker(invalid, "../escape").returncode != 0
        assert not (invalid / "codebuddy").exists()

        if sys.platform.startswith("linux") and shutil.which("cc"):
            shim = root / "fail-fsync.c"
            shim.write_text("#include <errno.h>\nint fsync(int fd) { (void)fd; errno = EIO; return -1; }\n")
            library = root / "fail-fsync.so"
            subprocess.run(["cc", "-shared", "-fPIC", str(shim), "-o", str(library)], check=True, capture_output=True)
            failed_sync = root / "failed-sync"
            failed_sync.mkdir()
            env = os.environ.copy()
            env["LD_PRELOAD"] = str(library)
            refused = subprocess.run(
                [str(binary), "--internal-codebuddy-profile-journal", str(failed_sync), "session_1", instance],
                input="", text=True, capture_output=True, timeout=20, check=False, env=env,
            )
            assert refused.returncode != 0 and json.loads(refused.stdout.splitlines()[0])["op"] == "error"
            assert not (failed_sync / "codebuddy" / "sessions" / ".session_1.sf-lock").exists()
            assert not (failed_sync / "codebuddy" / "sessions" / "session_1.jsonl").exists()

        outside = root / "outside"
        outside.mkdir()
        linked = root / "linked"
        linked.mkdir()
        (linked / "codebuddy").symlink_to(outside, target_is_directory=True)
        assert worker(linked).returncode != 0
        assert not (outside / "sessions").exists()

        nested = root / "nested"
        (nested / "codebuddy").mkdir(parents=True)
        (nested / "codebuddy" / "sessions").symlink_to(outside, target_is_directory=True)
        assert worker(nested).returncode != 0
        assert not (outside / ".session_1.sf-lock").exists()

        # Swap a prepared directory after the worker has acquired its lock.
        # Every subsequent operation must still reject the substituted symlink.
        seed = root / "seed"
        subprocess.run([str(binary), "--smoke-codebuddy-journal", str(seed), "seed"], capture_output=True, text=True, timeout=20, check=True)
        intent = json.loads((seed / ".smoke-session.sf-journal").read_text())
        foreign_profile = root / "foreign-profile"
        foreign_sessions = foreign_profile / "codebuddy" / "sessions"
        foreign_sessions.mkdir(parents=True)
        foreign_history = foreign_sessions / "smoke-session.jsonl"
        foreign_checkpoint = foreign_sessions / ".smoke-session.sf-journal"
        foreign_history.write_bytes((seed / "smoke-session.jsonl").read_bytes())
        foreign_intent = copy.deepcopy(intent)
        foreign_intent["transcript"] = str(foreign_history)
        foreign_checkpoint.write_text(json.dumps(foreign_intent, separators=(",", ":")))
        before = foreign_checkpoint.read_bytes()
        refused = worker(foreign_profile, "smoke-session", "codebuddy-runner:124:456")
        assert refused.returncode != 0 and "runner instance" in json.loads(refused.stdout.splitlines()[0])["message"]
        assert foreign_history.read_bytes() == b"headAB" and foreign_checkpoint.read_bytes() == before
        accepted = worker(foreign_profile, "smoke-session")
        assert accepted.returncode == 0 and foreign_history.read_bytes() == b"headABCD"
        assert json.loads(foreign_checkpoint.read_text())["pending"] is None

        raced = root / "raced"
        raced.mkdir()
        process = subprocess.Popen(
            [str(binary), "--internal-codebuddy-profile-journal", str(raced), "smoke-session", instance],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            assert process.stdout is not None
            assert json.loads(process.stdout.readline())["op"] == "ready"
            raced_sessions = raced / "codebuddy" / "sessions"
            raced_sessions.rename(raced / "codebuddy" / "saved-sessions")
            raced_sessions.symlink_to(outside, target_is_directory=True)
            intent = copy.deepcopy(intent)
            intent.update(transcript=str(raced_sessions / "smoke-session.jsonl"), revision="1", runnerOffset="4", transcriptSize="3", pending={
                "at": "0", "bytes": base64.b64encode(b"new").decode("ascii"),
            })
            out, _ = process.communicate(json.dumps(intent, separators=(",", ":")) + "\n", timeout=20)
            assert process.returncode != 0 and json.loads(out.splitlines()[0])["op"] == "error"
            assert not (outside / "smoke-session.jsonl").exists()
            assert not (outside / ".smoke-session.sf-journal").exists()
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=20)

        file_profile = root / "file-profile"
        file_profile.mkdir()
        (file_profile / "codebuddy").write_text("preserve")
        assert worker(file_profile).returncode != 0
        assert (file_profile / "codebuddy").read_text() == "preserve"
    print("CodeBuddy profile journal: durable directory preparation and symlink refusal passed")


if __name__ == "__main__":
    main()
