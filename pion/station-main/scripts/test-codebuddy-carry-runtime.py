#!/usr/bin/env python3
"""Exercise the carried-session runtime check against real SQLite files."""

import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile


def main() -> None:
    binary = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="codebuddy-carry-runtime-") as directory:
        path = Path(directory) / "station.db"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE sessions (key TEXT PRIMARY KEY, runtime TEXT)")
            db.executemany("INSERT INTO sessions VALUES (?, ?)", [
                ("chat:codebuddy", "codebuddy"),
                ("chat:claude", "claude"),
                ("chat:broken", None),
            ])

        def lookup(session: str) -> dict:
            result = subprocess.run(
                [str(binary), "--smoke-codebuddy-carry-runtime", str(path), session],
                text=True, capture_output=True, timeout=10, check=True,
            )
            return json.loads(result.stdout)

        assert lookup("chat:codebuddy") == {"status": "found", "runtime": "codebuddy"}
        assert lookup("chat:claude") == {"status": "found", "runtime": "claude"}
        assert lookup("chat:missing") == {"status": "missing"}
        assert lookup("' OR 1=1 --") == {"status": "missing"}
        assert lookup("chat:broken") == {"status": "hold"}
        with sqlite3.connect(path, isolation_level=None) as db:
            db.execute("BEGIN EXCLUSIVE")
            try:
                assert lookup("chat:codebuddy") == {"status": "retry"}
            finally:
                db.execute("ROLLBACK")
        assert lookup("chat:codebuddy") == {"status": "found", "runtime": "codebuddy"}
    print("CodeBuddy carried runtime: SQLite identity, invalid data, and busy recovery passed")


if __name__ == "__main__":
    main()
