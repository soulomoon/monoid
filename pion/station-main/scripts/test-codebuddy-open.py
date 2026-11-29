#!/usr/bin/env python3
"""Check the production session-opening transaction with real SQLite."""

import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile


def main() -> None:
    binary = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="codebuddy-open-") as directory:
        path = Path(directory) / "station.db"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE sessions (key TEXT PRIMARY KEY, runtime TEXT, profile TEXT, archived_at INTEGER, runtime_session_id TEXT)")
            db.execute("CREATE TABLE runtime_sessions (session_key TEXT NOT NULL, id TEXT NOT NULL, profile TEXT, at INTEGER NOT NULL, runtime TEXT, PRIMARY KEY(session_key, id))")
            db.executemany("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [
                ("chat:new", "codebuddy", "profile", None, None),
                ("chat:old", "codebuddy", "profile", None, "old_id"),
                ("chat:other", "claude", "profile", None, None),
                ("chat:legacy", "codebuddy", "profile", None, "legacy_id"),
                ("chat:conflict", "codebuddy", "profile", None, None),
                ("chat:blocked", "codebuddy", "profile", None, None),
                ("chat:busy", "codebuddy", "profile", None, None),
                ("chat:account", "codebuddy", "profile", None, None),
                ("chat:archived", "codebuddy", "profile", 1, None),
                ("chat:old-account", "codebuddy", "profile", None, None),
                ("chat:default", "codebuddy", "", None, None),
            ])
            db.executemany("INSERT INTO runtime_sessions VALUES (?, ?, ?, ?, ?)", [
                ("chat:legacy", "legacy_id", "profile", 50, None),
                ("chat:conflict", "same_id", "profile", 60, "claude"),
                ("chat:old-account", "same_id", "former-profile", 60, "codebuddy"),
            ])
            db.execute("CREATE TRIGGER fail_open BEFORE INSERT ON runtime_sessions WHEN NEW.session_key = 'chat:blocked' BEGIN SELECT RAISE(ABORT, 'blocked'); END")

        def record(session: str, runtime_id: str, profile: str = "profile") -> str:
            result = subprocess.run(
                [str(binary), "--smoke-codebuddy-open", str(path), session, profile, runtime_id],
                text=True, capture_output=True, timeout=10, check=True,
            )
            return json.loads(result.stdout)["status"]

        assert record("chat:new", "new_id") == "recorded"
        assert record("chat:new", "new_id") == "recorded"
        assert record("chat:old", "different_id") == "hold"
        assert record("chat:other", "new_id") == "hold"
        assert record("chat:missing", "new_id") == "hold"
        assert record("chat:busy", "../outside") == "hold"
        assert record("chat:legacy", "legacy_id") == "recorded"
        assert record("chat:conflict", "same_id") == "hold"
        assert record("chat:account", "new_id", "other-profile") == "hold"
        assert record("chat:archived", "new_id") == "hold"
        assert record("chat:old-account", "same_id") == "hold"
        assert record("chat:default", "default_id", "default") == "recorded"
        assert record("chat:blocked", "blocked_id") != "recorded"
        with sqlite3.connect(path) as db:
            assert db.execute("SELECT runtime_session_id FROM sessions WHERE key = 'chat:conflict'").fetchone() == (None,)
            assert db.execute("SELECT runtime_session_id FROM sessions WHERE key = 'chat:blocked'").fetchone() == (None,)
            assert db.execute("SELECT runtime_session_id FROM sessions WHERE key = 'chat:old-account'").fetchone() == (None,)
            assert db.execute("SELECT profile, at, runtime FROM runtime_sessions WHERE session_key = 'chat:legacy'").fetchone() == ("profile", 50, "codebuddy")
        with sqlite3.connect(path, isolation_level=None) as db:
            db.execute("BEGIN EXCLUSIVE")
            try:
                assert record("chat:busy", "busy_id") == "retry"
            finally:
                db.execute("ROLLBACK")
        assert record("chat:busy", "busy_id") == "recorded"
    print("CodeBuddy session opening: SQLite identity, rollback, and busy recovery passed")


if __name__ == "__main__":
    main()
