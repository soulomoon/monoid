#!/usr/bin/env python3
"""Exercise the actual asynchronous journal worker parent and child."""

import copy
import json
import os
from pathlib import Path
import select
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
        pool = subprocess.run(
            [str(binary), "--smoke-codebuddy-worker-pool", str(root)],
            text=True, capture_output=True, timeout=30, check=True,
        )
        assert "manager routing, ownership, and exit passed" in pool.stdout
        assert (root / "pool-a.jsonl").read_bytes() == b"pool"
        assert (root / "codebuddy" / "sessions" / ".pool-profile.sf-lock").is_file()
        bootstrap_dir = root / "codebuddy" / "sessions"
        bootstrap_header = json.loads((bootstrap_dir / "bootstrap-session.jsonl").read_text())
        assert bootstrap_header["type"] == "session" and bootstrap_header["id"] == "bootstrap-session"
        assert bootstrap_header["codebuddyUserHome"] == str(root) and bootstrap_header["codebuddyConfig"] == str(root)
        bootstrap_checkpoint = json.loads((bootstrap_dir / ".bootstrap-session.sf-journal").read_text())
        init = b'{"jsonrpc":"2.0","id":"init","result":{"label":"\\ud800"}}\n'
        opened = b'{"jsonrpc":"2.0","id":"open","result":{"sessionId":"bootstrap-session"}}\n'
        assert bootstrap_checkpoint["revision"] == "3" and bootstrap_checkpoint["runnerOffset"] == str(len(init + opened))
        assert bootstrap_checkpoint["pending"] is None and bootstrap_checkpoint["delivery"] is None
        pool_journal = json.loads((root / ".pool-a.sf-journal").read_text())
        assert pool_journal["revision"] == "1" and pool_journal["delivery"] is None
        reopened = subprocess.run(
            [str(binary), "--internal-codebuddy-journal", str(root), "smoke-session", "codebuddy-runner:123:456"],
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
        assert saved["pending"] is None and saved["delivery"] is None and saved["revision"] == "4"
        pending = copy.deepcopy(saved)
        pending.update(
            revision="5",
            runnerOffset=str(int(saved["runnerOffset"]) + 6),
            delivery={"kind": "output", "body": json.dumps(
                {"events": [], "line": "retry", "input": None, "outcome": None, "time": "5"},
                separators=(",", ":"),
            )},
        )
        writer = subprocess.Popen(
            [str(binary), "--internal-codebuddy-journal", str(root), "gate-session", "codebuddy-runner:123:456"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
        try:
            assert writer.stdin is not None and writer.stdout is not None
            readable, _, _ = select.select([writer.stdout], [], [], 10)
            assert readable and json.loads(writer.stdout.readline())["op"] == "ready"
            writer.stdin.write(json.dumps(pending, separators=(",", ":")) + "\n")
            writer.stdin.flush()
            readable, _, _ = select.select([writer.stdout], [], [], 10)
            assert readable and json.loads(writer.stdout.readline())["op"] == "committed"
            writer.kill()
            writer.wait(timeout=30)
        finally:
            if writer.poll() is None:
                writer.kill()
                writer.wait(timeout=30)
        recovered = subprocess.run(
            [str(binary), "--smoke-codebuddy-output-recovery", str(root)],
            text=True, capture_output=True, timeout=30, check=True,
        )
        assert "replay and confirmation passed" in recovered.stdout
        saved = json.loads((root / ".gate-session.sf-journal").read_text())
        assert saved["revision"] == "5" and saved["delivery"] is None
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
        assert ended["pending"] is None and ended["delivery"] is None and ended["revision"] == "4" and ended["turn"]["busy"] is False
    print("CodeBuddy worker process: real parent and child passed")


if __name__ == "__main__":
    main()
