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
        gated = subprocess.run(
            [str(binary), "--smoke-codebuddy-output-gate", str(root)],
            text=True,
            capture_output=True,
            timeout=30,
            check=True,
        )
        assert "real commits and ordered release passed" in gated.stdout
        rows = [json.loads(row) for row in (root / "gate-session.jsonl").read_text().splitlines()]
        assert rows[0]["type"] == "session" and rows[0]["id"] == "gate-session"
        assert rows[1]["type"] == "user" and rows[1]["text"] == "hello"
        assert rows[2]["type"] == "assistant" and rows[2]["text"] == "saved answer"
        assert rows[3]["status"] == "finished"
        saved = json.loads((root / ".gate-session.sf-journal").read_text())
        assert saved["pending"] is None and saved["revision"] == "4"
        exited = subprocess.run(
            [str(binary), "--smoke-codebuddy-output-exit", str(root)],
            text=True,
            capture_output=True,
            timeout=30,
            check=True,
        )
        assert "real commits and ordered release passed" in exited.stdout
        rows = [json.loads(row) for row in (root / "gate-exit.jsonl").read_text().splitlines()]
        assert rows[2]["type"] == "assistant" and rows[2]["text"] == "saved answer"
        assert rows[3]["status"] == "error" and rows[3]["error"]["message"] == "process exited"
        ended = json.loads((root / ".gate-exit.sf-journal").read_text())
        assert ended["pending"] is None and ended["revision"] == "4" and ended["turn"]["busy"] is False
    print("CodeBuddy worker process: real parent and child passed")


if __name__ == "__main__":
    main()
