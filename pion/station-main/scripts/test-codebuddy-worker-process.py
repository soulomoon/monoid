#!/usr/bin/env python3
"""Exercise the actual asynchronous journal worker parent and child."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main() -> None:
    binary = Path(sys.argv[1]).resolve(strict=True)
    if os.name == "nt":
        print("CodeBuddy worker process: Windows locking is unsupported")
        return
    with tempfile.TemporaryDirectory(prefix="codebuddy-worker-process-") as tmp:
        root = Path(tmp) / "session"
        subprocess.run(
            [str(binary), "--smoke-codebuddy-journal", str(root), "seed"],
            text=True,
            capture_output=True,
            timeout=30,
            check=True,
        )
        result = subprocess.run(
            [str(binary), "--smoke-codebuddy-worker-process", str(root)],
            text=True,
            capture_output=True,
            timeout=30,
            check=True,
        )
        assert "ACK and exit barriers passed" in result.stdout
        assert (root / "smoke-session.jsonl").read_bytes() == b"headABCDXYZ!"
        checkpoint = json.loads((root / ".smoke-session.sf-journal").read_text())
        assert checkpoint["pending"] is None
        assert checkpoint["revision"] == "3" and checkpoint["runnerOffset"] == "25"
        reopened = subprocess.run(
            [str(binary), "--internal-codebuddy-journal", str(root), "smoke-session"],
            input="",
            text=True,
            capture_output=True,
            timeout=30,
            check=True,
        )
        assert json.loads(reopened.stdout)["journal"]["revision"] == "3"
    print("CodeBuddy worker process: real parent and child passed")


if __name__ == "__main__":
    main()
