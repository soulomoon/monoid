#!/usr/bin/env python3
"""Test input recovery with a real runner, journal worker, and SQLite receipt."""

import base64
import copy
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
                CREATE TABLE sessions (key TEXT PRIMARY KEY, runtime TEXT, profile TEXT, archived_at INTEGER, runtime_session_id TEXT, running INTEGER, last_active_at INTEGER);
                INSERT INTO sessions VALUES ('chat:smoke', 'codebuddy', 'smoke-profile', NULL, 'smoke-session', 1, NULL);
                INSERT INTO sessions VALUES ('chat:other', 'codebuddy', 'other-profile', NULL, 'other-session', 1, NULL);
                CREATE TABLE turns (id TEXT PRIMARY KEY, session_key TEXT, ended_at INTEGER, outcome TEXT, detail TEXT, declared TEXT, need TEXT, wait_seconds INTEGER, wait_for TEXT, wait_watch INTEGER);
                INSERT INTO turns (id, session_key) VALUES ('turn-1', 'chat:smoke');
                CREATE TABLE runtime_sessions (session_key TEXT, id TEXT, runtime TEXT, profile TEXT, PRIMARY KEY (session_key, id));
                INSERT INTO runtime_sessions VALUES ('chat:smoke', 'smoke-session', 'codebuddy', 'smoke-profile');
                CREATE TABLE deliveries (thread INTEGER, n INTEGER, session TEXT, delivered_at INTEGER, PRIMARY KEY (thread, n, session));
                CREATE TABLE letter_deliveries (thread INTEGER, n INTEGER, session TEXT, delivered_at INTEGER, PRIMARY KEY (thread, n, session));
                CREATE TABLE codebuddy_prompt_events (session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, runner_instance TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL, at_ms TEXT NOT NULL);
                CREATE TABLE codebuddy_prompt_checkpoints (session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, digest TEXT NOT NULL);
                CREATE TABLE codebuddy_live_snapshots (session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, runner_instance TEXT NOT NULL, revision TEXT NOT NULL, receipt_digest TEXT NOT NULL, snapshot_digest TEXT NOT NULL, journal TEXT NOT NULL, snapshot TEXT NOT NULL, messages TEXT NOT NULL);
                CREATE TABLE codebuddy_terminal_receipts (session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, runner_instance TEXT NOT NULL, revision TEXT NOT NULL, receipt_digest TEXT NOT NULL, snapshot_digest TEXT NOT NULL, result TEXT NOT NULL, digest TEXT NOT NULL);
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
            body = compact({"events": [{"type": "live", "event": {"kind": "phase", "phase": "requesting"}}], "line": None, "input": {
                "id": "prompt:1", "text": text, "takeover": False, "frame": base64.b64encode(frame).decode(),
                "handed": [{"thread": "701", "n": "101", "apart": False}, {"thread": "702", "n": "102", "apart": True}],
                "carried": ["chat:smoke:carry-1"],
            }, "outcome": None, "time": "1"})
            history = (compact({"type": "user", "text": text}) + "\n").encode()
            transcript = journal_dir / f"{session}.jsonl"
            template.update(transcript=str(transcript), runnerInstance=instance, previousRunner=None, runnerOffset="0", transcriptSize=str(len(history)),
                            revision="1", pending={"at": "0", "bytes": base64.b64encode(history).decode()}, delivery={"kind": "prompt", "body": body},
                            turn={"busy": True, "aborting": False, "owner": "prompt:1", "steering": []})
            template["state"]["live"]["phase"] = "requesting"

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

            def live_frames(control: Lines, op: str) -> list[dict]:
                frames = json.loads(request(control, {"op": op})["line"])
                assert all(frame.startswith("event: live\ndata: ") for frame in frames)
                return [json.loads(frame.split("data: ", 1)[1]) for frame in frames]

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
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_events").fetchone() == (0,)
                db.execute("DROP TRIGGER reject_letter")
                db.execute("CREATE TRIGGER reject_phase BEFORE INSERT ON codebuddy_prompt_events BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
            first.send({"op": "apply", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT COUNT(*) FROM codebuddy_carried_receipts").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'codebuddy_delivery_receipts'").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_events").fetchone() == (0,)
                db.execute("DROP TRIGGER reject_phase")
                db.execute("CREATE TRIGGER ignore_checkpoint BEFORE INSERT ON codebuddy_prompt_checkpoints BEGIN SELECT RAISE(IGNORE); END")
            first.send({"op": "apply", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_events").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_checkpoints").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'codebuddy_delivery_receipts'").fetchone() == (0,)
                db.execute("DROP TRIGGER ignore_checkpoint")
                db.execute("CREATE TRIGGER ignore_snapshot BEFORE INSERT ON codebuddy_live_snapshots BEGIN SELECT RAISE(IGNORE); END")
            first.send({"op": "apply", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_events").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM codebuddy_live_snapshots").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'codebuddy_delivery_receipts'").fetchone() == (0,)
                db.execute("DROP TRIGGER ignore_snapshot")
                db.execute("CREATE TABLE codebuddy_delivery_receipts (session_key TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, runner_instance TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL, previous_runner TEXT)")
                db.execute("CREATE TRIGGER ignore_receipt BEFORE INSERT ON codebuddy_delivery_receipts BEGIN SELECT RAISE(IGNORE); END")
            first.send({"op": "apply", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT COUNT(*) FROM codebuddy_carried_receipts").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_events").fetchone() == (0,)
                assert db.execute("SELECT COUNT(*) FROM codebuddy_delivery_receipts").fetchone() == (0,)
                db.execute("DROP TRIGGER ignore_receipt")
                db.execute("DROP TABLE codebuddy_delivery_receipts")
                db.execute("INSERT INTO codebuddy_prompt_checkpoints VALUES ('chat:smoke', ?)", ("0" * 64,))
            first.send({"op": "apply", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(None,)]
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_events").fetchone() == (0,)
                assert db.execute("SELECT digest FROM codebuddy_prompt_checkpoints").fetchall() == [("0" * 64,)]
                assert db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'codebuddy_delivery_receipts'").fetchone() == (0,)
                db.execute("DELETE FROM codebuddy_prompt_checkpoints WHERE session_key = 'chat:smoke'")
            assert request(first, {"op": "apply", "generation": "1", "revision": "1"}) == {"op": "apply", "revision": "1"}
            assert json.loads(request(first, {"op": "snapshot"})["line"]) == []
            first.send({"op": "events_applied", "generation": "2", "revision": "1"})
            assert first.recv()["op"] == "error"
            assert json.loads(request(first, {"op": "snapshot"})["line"]) == []
            with sqlite3.connect(db_path) as db:
                digest = db.execute("SELECT digest FROM codebuddy_prompt_events").fetchone()[0]
                db.execute("UPDATE codebuddy_prompt_events SET digest = ?", ("0" * 64,))
            first.send({"op": "events_applied", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            assert json.loads(request(first, {"op": "snapshot"})["line"]) == []
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE codebuddy_prompt_events SET digest = ?", (digest,))
                snapshot = db.execute("SELECT snapshot FROM codebuddy_live_snapshots").fetchone()[0]
                db.execute("UPDATE codebuddy_live_snapshots SET snapshot = '{}' WHERE session_key = 'chat:smoke'")
            first.send({"op": "events_applied", "generation": "1", "revision": "1"})
            assert first.recv()["op"] == "error"
            assert json.loads(request(first, {"op": "snapshot"})["line"]) == []
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE codebuddy_live_snapshots SET snapshot = ? WHERE session_key = 'chat:smoke'", (snapshot,))
            controllers[-1].kill()
            controllers[-1].wait(timeout=20)
            conn.close()
            sockets.remove(conn)
            first = controller()
            assert json.loads(request(first, {"op": "snapshot"})["line"]) == []
            assert live_frames(first, "subscribe") == []
            conn = connect(first)
            result = conn.until("writeResult")
            assert request(first, {"op": "line", "generation": "1", "line": compact(result)}) == {"op": "apply", "revision": "1"}
            assert request(first, {"op": "apply", "generation": "1", "revision": "1"}) == {"op": "apply", "revision": "1"}
            release = request(first, {"op": "events_applied", "generation": "1", "revision": "1"})
            assert release["op"] == "send"
            assert json.loads(request(first, {"op": "snapshot"})["line"]) == [{"type": "steps", "steps": [], "phase": {"phase": "requesting", "elapsedMs": 99}}]
            assert live_frames(first, "poll") == [{"type": "step", "event": {"kind": "phase", "phase": "requesting"}, "key": "chat:smoke"}]
            assert live_frames(first, "subscribe") == [{"type": "steps", "steps": [], "phase": {"phase": "requesting", "elapsedMs": 99}, "key": "chat:smoke"}]
            conn.send(release["line"])
            assert conn.until("writeReleased") == {"op": "writeReleased", "seq": "1"}
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT carried_id, runner_instance, revision FROM codebuddy_carried_receipts").fetchall() == [("chat:smoke:carry-1", instance, "1")]
                phase_rows = db.execute("SELECT session_key, runner_instance, revision, digest, at_ms FROM codebuddy_prompt_events").fetchall()
                assert len(phase_rows) == 1 and phase_rows[0][:3] == ("chat:smoke", instance, "1") and len(phase_rows[0][3]) == 64 and phase_rows[0][4] == "1"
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
            assert live_frames(second, "subscribe") == []
            conn = connect(second)
            result = conn.until("writeReleased")
            assert result == {"op": "writeReleased", "seq": "1"}
            assert request(second, {"op": "line", "generation": "1", "line": compact(result)}) == {"op": "apply", "revision": "1"}
            assert request(second, {"op": "apply", "generation": "1", "revision": "1"}) == {"op": "apply", "revision": "1"}
            assert json.loads(request(second, {"op": "snapshot"})["line"]) == []
            assert request(second, {"op": "events_applied", "generation": "1", "revision": "1"}) == {"op": "confirm", "revision": "1"}
            assert json.loads(request(second, {"op": "snapshot"})["line"]) == [{"type": "steps", "steps": [], "phase": {"phase": "requesting", "elapsedMs": 99}}]
            assert live_frames(second, "poll") == [{"type": "step", "event": {"kind": "phase", "phase": "requesting"}, "key": "chat:smoke"}]
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_events").fetchone() == (1,)
                assert db.execute("SELECT delivered_at FROM deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT delivered_at FROM letter_deliveries").fetchall() == [(12345,)]
                assert db.execute("SELECT carried_id, runner_instance, revision FROM codebuddy_carried_receipts").fetchall() == [("chat:smoke:carry-1", instance, "1")]
            assert worker({"op": "confirm", "journal": saved})[-1]["op"] == "confirmed"
            assert request(second, {"op": "confirmed", "generation": "1", "revision": "1"}) == {"op": "none"}
            confirmed = worker()[0]["journal"]
            assert confirmed["delivery"] is None
            restored = json.loads(request(second, {"op": "restore_confirmed", "journal": confirmed})["line"])
            assert restored["snapshot"] == [{"type": "steps", "steps": [], "phase": {"phase": "requesting", "elapsedMs": 99}}]
            assert len(restored["events"]) == 1 and json.loads(restored["events"][0].split("data: ", 1)[1]) == {"type": "step", "event": {"kind": "phase", "phase": "requesting"}, "key": "chat:smoke"}
            changed = copy.deepcopy(confirmed)
            changed["runnerOffset"] = str(int(changed["runnerOffset"]) + 1)
            second.send({"op": "restore_confirmed", "journal": changed})
            assert second.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE codebuddy_prompt_events SET at_ms = '2'")
            second.send({"op": "restore_confirmed", "journal": confirmed})
            assert second.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE codebuddy_prompt_events SET at_ms = '1'")
                assert db.execute("SELECT COUNT(*) FROM codebuddy_prompt_checkpoints").fetchone() == (1,)
                snapshot_digest = db.execute("SELECT snapshot_digest FROM codebuddy_live_snapshots").fetchone()[0]
                db.execute("UPDATE codebuddy_live_snapshots SET snapshot_digest = ?", ("0" * 64,))
            second.send({"op": "restore_confirmed", "journal": confirmed})
            assert second.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE codebuddy_live_snapshots SET snapshot_digest = ?", (snapshot_digest,))
            assert transcript.read_bytes() == history

            call = {"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": session, "update": {
                "sessionUpdate": "tool_call", "toolCallId": "one", "title": "read", "rawInput": {"path": "/tmp/x", "secret": "hidden"}, "status": "in_progress",
            }}}
            output = copy.deepcopy(confirmed)
            output["revision"] = "2"
            output["runnerOffset"] = "1"
            output["state"]["live"]["phase"] = "working"
            output["state"]["live"]["open"] = ["call:one"]
            output["state"]["calls"] = [["one", {"name": "read", "input": {"path": "/tmp/x", "secret": "hidden"}, "startedAt": 2}]]
            body = {"events": [
                {"type": "live", "event": {"kind": "phase", "phase": "working"}},
                {"type": "live", "event": {"kind": "start", "id": "call:one", "step": "tool", "tool": "read", "input": compact(call["params"]["update"]["rawInput"]) }},
            ], "line": compact(call), "input": None, "outcome": None, "time": "2"}
            output["delivery"] = {"kind": "output", "body": compact(body)}
            assert worker(output)[-1]["op"] == "committed"
            for trigger in [
                "CREATE TRIGGER test_live_update BEFORE UPDATE ON codebuddy_live_snapshots BEGIN SELECT RAISE(IGNORE); END",
                "CREATE TRIGGER test_live_update AFTER UPDATE ON codebuddy_live_snapshots BEGIN UPDATE codebuddy_live_snapshots SET snapshot = '{}' WHERE session_key = NEW.session_key; END",
            ]:
                with sqlite3.connect(db_path) as db:
                    db.execute(trigger)
                second.send({"op": "live_output", "journal": output})
                assert second.recv()["op"] == "error"
                with sqlite3.connect(db_path) as db:
                    assert db.execute("SELECT revision FROM codebuddy_delivery_receipts").fetchone() == ("1",)
                    assert db.execute("SELECT revision FROM codebuddy_live_snapshots").fetchone() == ("1",)
                    db.execute("DROP TRIGGER test_live_update")
            applied = json.loads(request(second, {"op": "live_output", "journal": output})["line"])
            assert applied["receipt"] == "applied"
            view = json.loads(applied["snapshot"])
            assert view["phase"] == "working" and view["steps"][0]["id"] == "call:one"
            assert "/tmp/x" in view["steps"][0]["input"] and "hidden" not in view["steps"][0]["input"]
            assert len(applied["messages"]) == 2
            second.send({"op": "wrong_view_connection", "journal": output})
            assert second.recv()["op"] == "error"
            assert live_frames(second, "poll") == []
            assert request(second, {"op": "publish_view", "journal": output})["line"] == "published"
            published = live_frames(second, "poll")
            assert len(published) == 2 and published[0]["event"]["phase"] == "working"
            assert published[1]["event"]["id"] == "call:one"
            assert request(second, {"op": "publish_view", "journal": output})["line"] == "duplicate"
            assert live_frames(second, "poll") == []
            latest = live_frames(second, "subscribe")
            assert latest[0]["steps"][0]["id"] == "call:one" and latest[0]["phase"]["elapsedMs"] == 98
            assert "/tmp/x" in latest[0]["steps"][0]["input"] and "hidden" not in latest[0]["steps"][0]["input"]
            assert latest[1]["type"] == "work"
            replayed = json.loads(request(second, {"op": "live_output", "journal": output})["line"])
            assert replayed == {**applied, "receipt": "already-applied"}
            restarted = controller()
            assert json.loads(request(restarted, {"op": "live_output", "journal": output})["line"]) == replayed
            with sqlite3.connect(db_path) as db:
                original_row = db.execute("SELECT journal, snapshot, messages, snapshot_digest FROM codebuddy_live_snapshots").fetchone()
            assert original_row is not None
            for field, original in zip(("journal", "snapshot", "messages", "snapshot_digest"), original_row):
                with sqlite3.connect(db_path) as db:
                    db.execute(f"UPDATE codebuddy_live_snapshots SET {field} = ?", ("corrupt",))
                restarted.send({"op": "live_output", "journal": output})
                assert restarted.recv()["op"] == "error"
                restarted.send({"op": "publish_view", "journal": output, "recovering": True})
                assert restarted.recv()["op"] == "error"
                with sqlite3.connect(db_path) as db:
                    db.execute(f"UPDATE codebuddy_live_snapshots SET {field} = ?", (original,))
            assert json.loads(request(restarted, {"op": "actor_state"})["line"]) == {"revision": "0", "calls": []}
            restarted.send({"op": "publish_view", "journal": output})
            assert restarted.recv()["op"] == "error"
            assert json.loads(request(restarted, {"op": "actor_state"})["line"]) == {"revision": "0", "calls": []}
            assert live_frames(restarted, "subscribe") == []
            assert request(restarted, {"op": "publish_view", "journal": output, "recovering": True})["line"] == "published"
            recovered = live_frames(restarted, "poll")
            assert len(recovered) == 2 and recovered[0]["steps"][0]["id"] == "call:one"
            assert recovered[0]["phase"]["elapsedMs"] == 98 and recovered[1]["type"] == "work"
            assert json.loads(request(restarted, {"op": "actor_state"})["line"]) == {"revision": "2", "calls": ["call:one"]}
            assert request(restarted, {"op": "publish_view", "journal": output, "recovering": True})["line"] == "duplicate"
            assert live_frames(restarted, "poll") == []
            assert worker({"op": "confirm", "journal": output})[-1]["op"] == "confirmed"
            confirmed_output = worker()[0]["journal"]
            restored_controller = controller()
            assert live_frames(restored_controller, "subscribe") == []
            assert request(restored_controller, {"op": "publish_view", "journal": confirmed_output, "recovering": True})["line"] == "published"
            restored_view = live_frames(restored_controller, "poll")
            assert len(restored_view) == 2 and restored_view[0]["steps"][0]["id"] == "call:one"
            conflict = copy.deepcopy(output)
            conflict["runnerOffset"] = "2"
            second.send({"op": "live_output", "journal": conflict})
            assert second.recv()["op"] == "error"
            blocked = copy.deepcopy(output)
            blocked["revision"] = "3"
            blocked["runnerOffset"] = "2"
            rpc = {"jsonrpc": "2.0", "id": 17, "method": "session/request_permission", "params": {"options": []}}
            blocked_body = {"events": [], "line": compact(rpc), "input": None, "outcome": None, "time": "3"}
            blocked["delivery"] = {"kind": "output", "body": compact(blocked_body)}
            second.send({"op": "live_output", "journal": blocked})
            assert second.recv()["op"] == "error"
            blocked_body["line"] = '{"id":17,"id":18,"method":"session/request_permission"}'
            blocked["delivery"]["body"] = compact(blocked_body)
            second.send({"op": "live_output", "journal": blocked})
            assert second.recv()["op"] == "error"
            blocked_body["line"] = compact(call)
            blocked_body["events"] = [{"type": "live", "event": {"kind": "delta", "id": "call:one", "field": "text", "text": "pending"}}]
            blocked["delivery"]["body"] = compact(blocked_body)
            second.send({"op": "live_output", "journal": blocked})
            assert second.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT revision FROM codebuddy_delivery_receipts").fetchone() == ("2",)
                assert db.execute("SELECT revision FROM codebuddy_live_snapshots").fetchone() == ("2",)
            blocked_body["line"] = "not JSON"
            blocked_body["events"] = []
            blocked["delivery"]["body"] = compact(blocked_body)
            wrong_turn = copy.deepcopy(blocked)
            wrong_turn["turn"]["owner"] = "prompt:other"
            restarted.send({"op": "live_output", "journal": wrong_turn})
            assert restarted.recv()["op"] == "error"
            ended_early = copy.deepcopy(blocked)
            ended_early["turn"]["busy"] = False
            restarted.send({"op": "live_output", "journal": ended_early})
            assert restarted.recv()["op"] == "error"
            assert worker(blocked)[-1]["op"] == "committed"
            quiet = json.loads(request(restarted, {"op": "live_output", "journal": blocked})["line"])
            assert quiet["receipt"] == "applied" and quiet["messages"] == []
            assert json.loads(quiet["snapshot"]) == view
            assert worker({"op": "confirm", "journal": blocked})[-1]["op"] == "confirmed"

            rpc_journal = copy.deepcopy(blocked)
            rpc_journal["revision"] = "4"
            rpc_journal["runnerOffset"] = "3"
            rpc = {"jsonrpc": "2.0", "id": 17, "method": "session/request_permission", "params": {"options": [
                {"kind": "allow_always", "optionId": "forever"}, {"kind": "allow_once", "optionId": "once"},
            ]}}
            rpc_journal["delivery"] = {"kind": "output", "body": compact({"events": [], "line": compact(rpc), "input": None, "outcome": None, "time": "4"})}
            assert worker(rpc_journal)[-1]["op"] == "committed"
            second.send({"op": "live_output", "journal": rpc_journal})
            assert second.recv()["op"] == "error"
            foreign_rpc = copy.deepcopy(rpc_journal)
            foreign_body = json.loads(foreign_rpc["delivery"]["body"])
            foreign_line = json.loads(foreign_body["line"])
            foreign_line["params"]["sessionId"] = "other-session"
            foreign_body["line"] = compact(foreign_line)
            foreign_rpc["delivery"]["body"] = compact(foreign_body)
            second.send({"op": "rpc_init", "journal": foreign_rpc})
            assert second.recv()["op"] == "error"
            assert request(second, {"op": "rpc_init", "journal": rpc_journal}) == {"op": "none"}
            probe = request(second, {"op": "rpc_connect", "generation": "1"})
            conn.send(probe["line"])
            capability = conn.until("writeOnceInfo")
            write = request(second, {"op": "rpc_line", "generation": "1", "line": compact(capability)})
            response = base64.b64decode(json.loads(write["line"])["data"], validate=True)
            assert json.loads(response) == {"jsonrpc": "2.0", "id": 17, "result": {"outcome": {"outcome": "selected", "optionId": "once"}}}
            second.send({"op": "rpc_apply", "generation": "1", "revision": "4"})
            assert second.recv()["op"] == "error"
            conn.send(write["line"])
            written = conn.until("writeResult")
            assert written == {"op": "writeResult", "seq": "4", "ok": True}
            assert request(second, {"op": "rpc_line", "generation": "1", "line": compact(written)}) == {"op": "apply", "revision": "4"}
            second.send({"op": "rpc_apply", "generation": "1", "revision": "5"})
            assert second.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("CREATE TRIGGER ignore_rpc_snapshot BEFORE UPDATE ON codebuddy_live_snapshots BEGIN SELECT RAISE(IGNORE); END")
            second.send({"op": "rpc_apply", "generation": "1", "revision": "4"})
            assert second.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT revision FROM codebuddy_delivery_receipts").fetchone() == ("3",)
                db.execute("DROP TRIGGER ignore_rpc_snapshot")
            release = request(second, {"op": "rpc_apply", "generation": "1", "revision": "4"})
            assert release["op"] == "send"
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT revision FROM codebuddy_delivery_receipts").fetchone() == ("4",)
            second.process.kill()
            second.process.wait(timeout=20)
            conn.close()
            sockets.remove(conn)
            third = controller()
            assert request(third, {"op": "rpc_init", "journal": rpc_journal}) == {"op": "none"}
            conn = RunnerConnection(info["socket"])
            sockets.append(conn)
            conn.send('{"op":"attach"}\n')
            probe = request(third, {"op": "rpc_connect", "generation": "1"})
            conn.send(probe["line"])
            capability = conn.until("writeOnceInfo")
            replay_write = request(third, {"op": "rpc_line", "generation": "1", "line": compact(capability)})
            assert replay_write["line"] == write["line"]
            conn.send(replay_write["line"])
            written = conn.until("writeResult")
            assert request(third, {"op": "rpc_line", "generation": "1", "line": compact(written)}) == {"op": "apply", "revision": "4"}
            release = request(third, {"op": "rpc_apply", "generation": "1", "revision": "4"})
            conn.send(release["line"])
            released = conn.until("writeReleased")
            assert request(third, {"op": "rpc_line", "generation": "1", "line": compact(released)}) == {"op": "confirm", "revision": "4"}
            assert worker({"op": "confirm", "journal": rpc_journal})[-1]["op"] == "confirmed"
            assert request(third, {"op": "rpc_confirmed", "generation": "1", "revision": "4"}) == {"op": "none"}

            barrier = b"barrier\n"
            conn.send(compact({"op": "write", "data": base64.b64encode(barrier).decode()}) + "\n")
            expected_barrier = base64.b64encode(barrier) + b"\n"
            while expected_barrier not in conn.output:
                value = conn.recv()
                if value.get("op") not in ("attached", "out"):
                    raise RuntimeError(f"unexpected runner reply: {value}")
            assert Path(info["out"]).read_bytes() == base64.b64encode(frame) + b"\n" + base64.b64encode(response) + b"\n" + expected_barrier

            confirmed_rpc = worker()[0]["journal"]
            assert request(third, {"op": "publish_view", "journal": confirmed_rpc, "recovering": True})["line"] == "published"
            answer = compact({"jsonrpc": "2.0", "id": "prompt:1", "result": {"stopReason": "end_turn"}})
            pending_end = json.loads(request(third, {"op": "terminal_prepare", "line": answer})["line"])
            assert worker(pending_end)[-1]["op"] == "committed"
            terminal = worker()[0]["journal"]
            third.send({"op": "terminal_commit", "journal": terminal})
            assert third.recv()["op"] == "error"  # undeclared turns still need a follow-up
            assert request(third, {"op": "terminal_declare"}) == {"op": "none"}
            triggers = [
                "CREATE TRIGGER terminal_fault BEFORE UPDATE ON turns BEGIN SELECT RAISE(IGNORE); END",
                "CREATE TRIGGER terminal_fault AFTER UPDATE OF ended_at ON turns BEGIN UPDATE turns SET declared = 'all_done' WHERE id = NEW.id; END",
                "CREATE TRIGGER terminal_fault AFTER UPDATE OF ended_at ON turns BEGIN INSERT INTO turns (id, session_key) VALUES ('other-turn', NEW.session_key); END",
                "CREATE TRIGGER terminal_fault BEFORE UPDATE ON sessions BEGIN SELECT RAISE(IGNORE); END",
                "CREATE TRIGGER terminal_fault AFTER UPDATE OF running ON sessions BEGIN UPDATE sessions SET profile = 'other' WHERE key = NEW.key; END",
                "CREATE TRIGGER terminal_fault BEFORE UPDATE ON codebuddy_live_snapshots BEGIN SELECT RAISE(IGNORE); END",
                "CREATE TRIGGER terminal_fault BEFORE INSERT ON codebuddy_terminal_receipts BEGIN SELECT RAISE(IGNORE); END",
                "CREATE TRIGGER terminal_fault AFTER INSERT ON codebuddy_terminal_receipts BEGIN UPDATE codebuddy_terminal_receipts SET result = '{}' WHERE session_key = NEW.session_key; END",
                "CREATE TRIGGER terminal_fault BEFORE UPDATE ON codebuddy_delivery_receipts BEGIN SELECT RAISE(IGNORE); END",
                "CREATE TRIGGER terminal_fault AFTER UPDATE ON codebuddy_delivery_receipts BEGIN UPDATE sessions SET profile = 'other' WHERE key = NEW.session_key; END",
                "CREATE TRIGGER terminal_fault AFTER UPDATE ON codebuddy_delivery_receipts BEGIN UPDATE codebuddy_terminal_receipts SET digest = 'changed' WHERE session_key = NEW.session_key; END",
            ]
            for trigger in triggers:
                with sqlite3.connect(db_path) as db:
                    db.execute(trigger)
                third.send({"op": "terminal_commit", "journal": terminal})
                assert third.recv()["op"] == "error"
                with sqlite3.connect(db_path) as db:
                    assert db.execute("SELECT ended_at FROM turns WHERE id = 'turn-1'").fetchone() == (None,)
                    assert db.execute("SELECT running FROM sessions WHERE key = 'chat:smoke'").fetchone() == (1,)
                    assert db.execute("SELECT profile FROM sessions WHERE key = 'chat:smoke'").fetchone() == ("smoke-profile",)
                    assert db.execute("SELECT revision FROM codebuddy_delivery_receipts").fetchone() == ("4",)
                    assert db.execute("SELECT COUNT(*) FROM codebuddy_terminal_receipts").fetchone() == (0,)
                    db.execute("DROP TRIGGER terminal_fault")
            completed = json.loads(request(third, {"op": "terminal_commit", "journal": terminal})["line"])
            assert completed["receipt"] == "applied"
            assert completed["record"]["declared"] == "waiting" and completed["record"]["wait_seconds"] == 30
            with sqlite3.connect(db_path) as db:
                assert db.execute("SELECT ended_at, outcome, declared, wait_for, wait_watch FROM turns WHERE id = 'turn-1'").fetchone() == (6, "completed", "waiting", "waiting", 0)
                assert db.execute("SELECT running, last_active_at FROM sessions WHERE key = 'chat:smoke'").fetchone() == (0, 6)
                assert db.execute("SELECT revision FROM codebuddy_delivery_receipts").fetchone() == ("5",)
                result = db.execute("SELECT result FROM codebuddy_terminal_receipts").fetchone()[0]
                db.execute("UPDATE codebuddy_terminal_receipts SET result = '{}' WHERE session_key = 'chat:smoke'")
            third.send({"op": "terminal_commit", "journal": terminal})
            assert third.recv()["op"] == "error"
            with sqlite3.connect(db_path) as db:
                db.execute("UPDATE codebuddy_terminal_receipts SET result = ? WHERE session_key = 'chat:smoke'", (result,))
            replayed_end = json.loads(request(third, {"op": "terminal_commit", "journal": terminal})["line"])
            assert replayed_end == {**completed, "receipt": "already-applied"}
            assert worker({"op": "confirm", "journal": terminal})[-1]["op"] == "confirmed"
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
