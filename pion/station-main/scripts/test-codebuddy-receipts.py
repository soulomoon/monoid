#!/usr/bin/env python3
"""Test receipt replay and rollback against a real SQLite database."""

from pathlib import Path
from queue import Empty, Queue
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread


def main() -> None:
    binary = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="codebuddy-receipt-") as directory:
        database = Path(directory) / "station.db"
        writer = subprocess.Popen(
            [str(binary), "--smoke-codebuddy-receipt", str(database), "seed"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            assert writer.stdout is not None
            lines: Queue[str] = Queue(maxsize=1)
            Thread(target=lambda: lines.put(writer.stdout.readline()), daemon=True).start()
            try:
                assert lines.get(timeout=15).strip() == "CodeBuddy receipt committed"
            except Empty as error:
                raise RuntimeError("receipt writer did not finish its transaction") from error
            writer.kill()
            writer.wait(timeout=15)
        finally:
            if writer.poll() is None:
                writer.kill()
                writer.wait(timeout=15)
        with sqlite3.connect(database) as db:
            assert db.execute("SELECT name FROM effects").fetchall() == [("first",)]
            assert db.execute("SELECT revision FROM codebuddy_delivery_receipts").fetchall() == [("1",)]
        result = subprocess.run(
            [str(binary), "--smoke-codebuddy-receipt", str(database), "verify"],
            text=True, capture_output=True, timeout=30, check=True,
        )
        assert "recovery and transaction passed" in result.stdout
    print("CodeBuddy receipts: crash replay, rollback, and runner fencing passed")


if __name__ == "__main__":
    main()
