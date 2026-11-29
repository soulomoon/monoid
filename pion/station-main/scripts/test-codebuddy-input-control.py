#!/usr/bin/env python3
"""Test input recovery with a real runner, journal worker, and SQLite receipt."""

import base64
import json
import os
from pathlib import Path
from queue import Empty, Queue
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread


def compact(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class Lines:
    def __init__(self, process: subprocess.Popen[str]):
        self.process = process
        self.lines: Queue[str | None] = Queue()
        assert process.stdout is not None

        def read() -> None:
            assert process.stdout is not None
            for line in process.stdout:
                self.lines.put(line)
            self.lines.put(None)

        Thread(target=read, daemon=True).start()

    def recv(self) -> dict:
        try:
            line = self.lines.get(timeout=20)
        except Empty as error:
            raise RuntimeError("process did not produce a reply") from error
        if line is None:
            raise RuntimeError(f"process exited before replying: {self.process.poll()}")
        return json.loads(line)

    def send(self, value: object) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write(compact(value) + "\n")
        self.process.stdin.flush()


class RunnerConnection:
    def __init__(self, path: str):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(20)
        self.sock.connect(path)
        self.reader = self.sock.makefile("r", encoding="utf-8")
        self.output = bytearray()

    def send(self, line: str) -> None:
        self.sock.sendall(line.encode())

    def recv(self) -> dict:
        line = self.reader.readline()
        if not line:
            raise RuntimeError("runner connection closed")
        value = json.loads(line)
        if value.get("op") == "out" and value.get("stream") == "out":
            self.output.extend(base64.b64decode(value["data"], validate=True))
        return value

    def until(self, op: str) -> dict:
        while True:
            value = self.recv()
            if value.get("op") == op:
                return value
            if value.get("op") not in ("attached", "out"):
                raise RuntimeError(f"unexpected runner reply: {value}")

    def close(self) -> None:
        self.reader.close()
        self.sock.close()


def main() -> None:
    if os.name == "nt":
        print("CodeBuddy input control: Windows journal is unsupported")
        return
    pion = Path(sys.argv[1]).resolve(strict=True)
    runner_binary = Path(sys.argv[2]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="cbi-", dir="/tmp") as temporary:
        root = Path(temporary).resolve()
        session = "smoke-session"
        journal_dir = root / "journal"
        journal_dir.mkdir()
        seed = root / "seed"
        subprocess.run([str(pion), "--smoke-codebuddy-journal", str(seed), "seed"], check=True, capture_output=True, timeout=20)
        template = json.loads((seed / f".{session}.sf-journal").read_text())
        db_path = root / "receipts.db"
        with sqlite3.connect(db_path) as db:
            db.executescript("""
                CREATE TABLE sessions (key TEXT PRIMARY KEY, runtime TEXT, profile TEXT, archived_at INTEGER, runtime_session_id TEXT);
                INSERT INTO sessions VALUES ('chat:smoke', 'codebuddy', 'smoke-profile', NULL, 'smoke-session');
                INSERT INTO sessions VALUES ('chat:other', 'codebuddy', 'other-profile', NULL, 'other-session');
                CREATE TABLE runtime_sessions (session_key TEXT, id TEXT, runtime TEXT, profile TEXT, PRIMARY KEY (session_key, id));
                INSERT INTO runtime_sessions VALUES ('chat:smoke', 'smoke-session', 'codebuddy', 'smoke-profile');
                CREATE TABLE deliveries (thread INTEGER, n INTEGER, session TEXT, delivered_at INTEGER, PRIMARY KEY (thread, n, session));
                CREATE TABLE letter_deliveries (thread INTEGER, n INTEGER, session TEXT, delivered_at INTEGER, PRIMARY KEY (thread, n, session));
                CREATE TABLE prompt_event_receipts (runner_instance TEXT, revision TEXT, PRIMARY KEY (runner_instance, revision));
                INSERT INTO deliveries VALUES (701, 101, 'chat:smoke', NULL);
                INSERT INTO letter_deliveries VALUES (702, 102, 'chat:smoke', NULL);
            """)

        agent = "import sys,base64\nfor line in sys.stdin.buffer:\n print(base64.b64encode(line).decode(), flush=True)"
        runner = subprocess.Popen(
            [str(runner_binary), "--dir", str(root / "r"), "--id", "input", "--", sys.executable, "-u", "-c", agent],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
        info: dict | None = None
        controllers: list[subprocess.Popen[str]] = []
        sockets: list[RunnerConnection] = []
        try:
            info = Lines(runner).recv()
            assert info["ready"] and info["runner"] == runner.pid
            instance = f"input:{info['runner']}:{info['startedAt']}"
            text = "hello 世界"
            frame = (compact({"jsonrpc": "2.0", "id": "prompt:1", "method": "session/prompt", "params": {
                "sessionId": session, "prompt": [{"type": "text", "text": "instructions\n" + text}],
            }}) + "\n").encode()
            body = compact({"events": [{"type": "live", "event": "requesting"}], "line": None, "input": {
                "id": "prompt:1", "text": text, "takeover": False, "frame": base64.b64encode(frame).decode(),
                "handed": [{"thread": "701", "n": "101", "apart": False}, {"thread": "702", "n": "102", "apart": True}],
                "carried": ["chat:smoke:carry-1"],
            }, "outcome": None, "time": "1"})
            history = (compact({"type": "user", "text": text}) + "\n").encode()
            transcript = journal_dir / f"{session}.jsonl"
            template.update(transcript=str(transcript), runnerInstance=instance, previousRunner=None, runnerOffset="0", transcriptSize=str(len(history)),
                            revision="1", pending={"at": "0", "bytes": base64.b64encode(history).decode()}, delivery={"kind": "prompt", "body": body},
                            turn={"busy": True, "aborting": False, "owner": "prompt:1", "steering": []})

            def worker(payload: object | None = None) -> list[dict]:
                result = subprocess.run(
                    [str(pion), "--internal-codebuddy-journal", str(journal_dir), session, instance],
                    input="" if payload is None else compact(payload) + "\n", text=True, capture_output=True, timeout=20, check=True,
                )
                return [json.loads(line) for line in result.stdout.splitlines()]

            assert worker(template)[-1]["op"] == "committed"
            saved = worker()[0]["journal"]
            assert saved["pending"] is None and saved["delivery"] == template["delivery"]

            def controller() -> Lines:
                process = subprocess.Popen(
                    [str(pion), "--smoke-codebuddy-input-control", str(transcript), session, instance, str(db_path)],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                )
                controllers.append(process)
                lines = Lines(process)
                assert lines.recv()["op"] == "ready"
                lines.send(saved)
                assert lines.recv()["op"] == "initialized"
                return lines

            def request(control: Lines, value: dict) -> dict:
                control.send(value)
                result = control.recv()
                if result["op"] == "error":
                    raise RuntimeError(result["message"])
                return result

            def connect(control: Lines) -> RunnerConnection:
                conn = RunnerConnection(info["socket"])
                sockets.append(conn)
                conn.send('{"op":"attach"}\n')
                probe = request(control, {"op": "connect", "generation": "1"})
                assert probe["op"] == "send"
                conn.send(probe["line"])
                capability = conn.until("writeOnceInfo")
                action = request(control, {"op": "line", "generation": "1", "line": compact(capability)})
                assert action["op"] == "send"
                conn.send(action["line"])
                return conn

            first = controller()
            assert request(first, {"op": "carried_status"}) == {"op": "none"}
            for change, restore in [
                ("UPDATE sessions SET profile = 'other-profile' WHERE key = 'chat:smoke'", "UPDATE sessions SET profile = 'smoke-profile' WHERE key = 'chat:smoke'"),
                ("UPDATE sessions SET runtime = 'claude' WHERE key = 'chat:smoke'", "UPDATE sessions SET runtime = 'codebuddy' WHERE key = 'chat:smoke'"),
                ("UPDATE sessions SET archived_at = 1 WHERE key = 'chat:smoke'", "UPDATE sessions SET archived_at = NULL WHERE key = 'chat:smoke'"),
                ("UPDATE sessions SET runtime_session_id = 'other-session' WHERE key = 'chat:smoke'", "UPDATE sessions SET runtime_session_id = 'smoke-session' WHERE key = 'chat:smoke'"),
                ("UPDATE runtime_sessions SET runtime = 'claude' WHERE session_key = 'chat:smoke'", "UPDATE runtime_sessions SET runtime = 'codebuddy' WHERE session_key = 'chat:smoke'"),
            ]:
                with sqlite3.connect(db_path) as db:
                    db.execute(change)
                first.send({"op": "preflight"})
                assert first.recv()["op"] == "error"
                with sqlite3.connect(db_path) as db:
                    db.execute(restore)
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE letter_deliveries SET session = 'chat:other'")
            first.send({"op": "preflight"})
            assert first.recv()["op"] == "error"
            first.send({"op": "handed_status"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                db.execute("UPDATE letter_deliveries SET session = 'chat:smoke'")
                db.execute("UPDATE deliveries SET delivered_at = 5")
            first.send({"op": "handed_status"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE deliveries SET delivered_at = NULL")
            assert request(first, {"op": "handed_status"}) == {"op": "none"}
            assert request(first, {"op": "preflight"}) == {"op": "none"}
            conn = connect(first)
            result = conn.until("writeResult")
            assert result == {"op": "writeResult", "seq": "1", "ok": True}
            assert request(first, {"op": "line", "generation": "1", "line": compact(result)}) == {"op": "apply", "revision": "1"}
            first.send({"op": "events_applied", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE runtime_sessions SET profile = 'other-profile' WHERE session_key = 'chat:smoke'")
            first.send({"op": "apply", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(None,)]
                db.execute("UPDATE runtime_sessions SET profile = 'smoke-profile' WHERE session_key = 'chat:smoke'")
            with sqlite3.connect(db_path) as db:
                db.execute("CREATE TRIGGER reject_letter BEFORE UPDATE ON letter_deliveries BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
            first.send({"op": "apply", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT COUNT(*) FROM codebuddy_carried_receipts").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'codebuddy_delivery_receipts'").fetchone() == (0,)
                db.execute("DROP TRIGGER reject_letter")
            assert request(first, {"op": "apply", "generation": "1", "revision": "1"}) == {"op": "apply", "revision": "1"}
            first.send({"op": "events_applied", "generation": "2", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("INSERT OR IGNORE INTO prompt_event_receipts VALUES (?, ?)", (instance, "1"))
            release = request(first, {"op": "events_applied", "generation": "1", "revision": "1"})
            assert release["op"] == "send"
            conn.send(release["line"])
            assert conn.until("writeReleased") == {"op": "writeReleased", "seq": "1"}
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT carried_id, runner_instance, revision FROM codebuddy_carried_receipts").fetchall() == [("chat:smoke:carry-1", instance, "1")]
            first.send({"op": "preflight"})
            assert first.recv()["op"] == "error"
            assert request(first, {"op": "carried_status"}) == {"op": "confirm", "revision": "1"}
            assert request(first, {"op": "handed_status"}) == {"op": "apply", "revision": "1"}
            assert request(first, {"op": "carried_status", "session": "chat:other"}) == {"op": "none"}
            controllers[-1].kill()
            controllers[-1].wait(timeout=20)
            conn.close()
            sockets.remove(conn)
            assert worker()[0]["journal"]["delivery"] is not None

            second = controller()
            conn = connect(second)
            result = conn.until("writeReleased")
            assert result == {"op": "writeReleased", "seq": "1"}
            assert request(second, {"op": "line", "generation": "1", "line": compact(result)}) == {"op": "apply", "revision": "1"}
            assert request(second, {"op": "apply", "generation": "1", "revision": "1"}) == {"op": "apply", "revision": "1"}
            with sqlite3.connect(db_path) as db:
                db.execute("INSERT OR IGNORE INTO prompt_event_receipts VALUES (?, ?)", (instance, "1"))
                assert db.execute("SELECT COUNT(*) FROM prompt_event_receipts").fetchone() == (1,)
            assert request(second, {"op": "events_applied", "generation": "1", "revision": "1"}) == {"op": "confirm", "revision": "1"}
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT carried_id, runner_instance, revision FROM codebuddy_carried_receipts").fetchall() == [("chat:smoke:carry-1", instance, "1")]
            assert worker({"op": "confirm", "journal": saved})[-1]["op"] == "confirmed"
            assert request(second, {"op": "confirmed", "generation": "1", "revision": "1"}) == {"op": "none"}
            assert worker()[0]["journal"]["delivery"] is None
            assert transcript.read_bytes() == history

            barrier = b"barrier\n"
            conn.send(compact({"op": "write", "data": base64.b64encode(barrier).decode()}) + "\n")
            expected_barrier = base64.b64encode(barrier) + b"\n"
            while expected_barrier not in conn.output:
                value = conn.recv()
                if value.get("op") not in ("attached", "out"):
                    raise RuntimeError(f"unexpected runner reply: {value}")
            assert Path(info["out"]).read_bytes() == base64.b64encode(frame) + b"\n" + expected_barrier
        finally:
            for conn in sockets:
                conn.close()
            for process in controllers:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=20)
            if info is not None and runner.poll() is None:
                pgid = int(info["pgid"])
                if pgid > 1 and pgid != os.getpgrp():
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            if runner.poll() is None:
                runner.kill()
                runner.wait(timeout=20)
    print("CodeBuddy input control: real runner, journal, receipt, and crash recovery passed")


if __name__ == "__main__":
    main()
