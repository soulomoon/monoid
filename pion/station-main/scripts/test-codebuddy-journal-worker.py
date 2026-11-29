#!/usr/bin/env python3
"""Exercise the private journal worker in isolated processes and directories."""

import base64
import copy
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time


def frames(result: subprocess.CompletedProcess[str]) -> list[dict]:
    return [json.loads(line) for line in result.stdout.splitlines()]


def main() -> None:
    binary = Path(sys.argv[1]).resolve(strict=True)
    session = "smoke-session"
    instance = "codebuddy-runner:123:456"
    with tempfile.TemporaryDirectory(prefix="codebuddy-worker-") as tmp:
        root = Path(tmp)

        def worker(directory: Path, payload: str = "", runner: str = instance) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [str(binary), "--internal-codebuddy-journal", str(directory), session, runner],
                input=payload,
                text=True,
                capture_output=True,
                timeout=30,
                check=False,
            )

        if os.name == "nt":
            directory = root / "unsupported"
            directory.mkdir()
            result = worker(directory)
            assert result.returncode != 0
            assert frames(result)[0]["op"] == "error"
            assert not (directory / f"{session}.jsonl").exists()
            print("CodeBuddy journal worker: Windows locking is unsupported and was refused")
            return

        import fcntl

        directory = root / "recovery"
        subprocess.run(
            [str(binary), "--smoke-codebuddy-journal", str(directory), "seed"],
            text=True,
            capture_output=True,
            timeout=30,
            check=True,
        )
        transcript = directory / f"{session}.jsonl"
        checkpoint = directory / f".{session}.sf-journal"
        lock = directory / f".{session}.sf-lock"
        assert transcript.read_bytes() == b"headAB"

        with lock.open("rb") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            refused = worker(directory)
            assert refused.returncode != 0
            assert "already in use" in frames(refused)[0]["message"]
            assert transcript.read_bytes() == b"headAB"

        # The seed has a pending append. A different runner must be refused
        # before the child recovers that append or clears its checkpoint.
        original_checkpoint = checkpoint.read_bytes()
        refused = worker(directory, runner="codebuddy-runner:124:456")
        assert refused.returncode != 0 and "runner instance" in frames(refused)[0]["message"]
        assert transcript.read_bytes() == b"headAB" and checkpoint.read_bytes() == original_checkpoint

        malformed_dir = root / "duplicate-checkpoint"
        subprocess.run([str(binary), "--smoke-codebuddy-journal", str(malformed_dir), "seed"],
                       text=True, capture_output=True, timeout=30, check=True)
        malformed_transcript = malformed_dir / f"{session}.jsonl"
        malformed_checkpoint = malformed_dir / f".{session}.sf-journal"
        before = malformed_checkpoint.read_text()
        ambiguous = before.replace('"pending":{', '"pending":null,"pending":{', 1)
        assert ambiguous != before
        malformed_checkpoint.write_text(ambiguous)
        refused = worker(malformed_dir)
        assert refused.returncode != 0 and frames(refused)[0]["op"] == "error"
        assert malformed_transcript.read_bytes() == b"headAB"
        assert malformed_checkpoint.read_text() == ambiguous

        invalid_dir = root / "invalid-runner"
        invalid_dir.mkdir()
        refused = worker(invalid_dir, runner="not-an-instance")
        assert refused.returncode != 0 and "runner instance" in frames(refused)[0]["message"]
        assert not (invalid_dir / f".{session}.sf-lock").exists()

        intent = json.loads(checkpoint.read_text())
        append = copy.deepcopy(intent)
        append.update(revision="2", runnerOffset="20", transcriptSize="11", pending={
            "at": "8", "bytes": base64.b64encode(b"XYZ").decode("ascii"),
        })
        state = copy.deepcopy(append)
        state.update(revision="3", runnerOffset="22", pending=None)
        def encode(value: dict) -> str:
            return json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n"
        result = worker(directory, encode(append) + encode(state) + encode(append))
        assert result.returncode != 0
        received = frames(result)
        assert [item["op"] for item in received] == ["ready", "committed", "committed", "error"]
        assert received[0]["journal"]["pending"] is None
        assert received[0]["journal"]["revision"] == "1"
        assert received[0]["transcriptSize"] == "8"
        assert received[1]["revision"] == "2" and received[1]["runnerOffset"] == "20"
        assert received[2]["revision"] == "3" and received[2]["runnerOffset"] == "22"
        assert "stale" in received[3]["message"]
        assert transcript.read_bytes() == b"headABCDXYZ"
        assert json.loads(checkpoint.read_text())["revision"] == "3"

        for foreign_instance in ("codebuddy-runner:124:456", "codebuddy-runner:123:457"):
            changed = copy.deepcopy(state)
            changed.update(revision="4", runnerOffset="23", runnerInstance=foreign_instance)
            refused = worker(directory, encode(changed))
            assert refused.returncode != 0 and [item["op"] for item in frames(refused)] == ["ready", "error"]
            assert "runner instance" in frames(refused)[-1]["message"]
            assert transcript.read_bytes() == b"headABCDXYZ"
            assert json.loads(checkpoint.read_text())["runnerInstance"] == "codebuddy-runner:123:456"

        partial = worker(directory, '{"version":')
        assert partial.returncode != 0
        assert [item["op"] for item in frames(partial)] == ["ready", "error"]
        assert "incomplete" in frames(partial)[1]["message"]
        assert transcript.read_bytes() == b"headABCDXYZ"

        new_dir = root / "new"
        new_dir.mkdir()
        initial = copy.deepcopy(intent)
        initial.update(transcript=str(new_dir / f"{session}.jsonl"), revision="1", runnerOffset="4", transcriptSize="3", pending={
            "at": "0", "bytes": base64.b64encode(b"new").decode("ascii"),
        })
        created = worker(new_dir, encode(initial))
        assert created.returncode == 0
        assert frames(created)[0] == {"op": "ready", "journal": None, "transcriptSize": "0"}
        assert frames(created)[1]["op"] == "committed"
        assert (new_dir / f"{session}.jsonl").read_bytes() == b"new"
        restarted = worker(new_dir)
        assert restarted.returncode == 0
        assert frames(restarted)[0]["journal"]["revision"] == "1"
        assert frames(restarted)[0]["transcriptSize"] == "3"

        existing_dir = root / "existing"
        existing_dir.mkdir()
        existing_file = existing_dir / f"{session}.jsonl"
        existing_file.write_bytes(b"existing")
        adopted = copy.deepcopy(intent)
        adopted.update(transcript=str(existing_file), revision="1", runnerOffset="4", transcriptSize="12", pending={
            "at": "8", "bytes": base64.b64encode(b"more").decode("ascii"),
        })
        adopted_result = worker(existing_dir, encode(adopted))
        assert adopted_result.returncode == 0
        assert frames(adopted_result)[0] == {"op": "ready", "journal": None, "transcriptSize": "8"}
        assert frames(adopted_result)[1]["op"] == "committed"
        assert existing_file.read_bytes() == b"existingmore"

        delivery_dir = root / "delivery"
        delivery_dir.mkdir()
        delivered = copy.deepcopy(intent)
        delivery_body = json.dumps({"events": [], "line": "answer", "input": None, "outcome": None, "time": "1"}, separators=(",", ":"))
        delivered.update(transcript=str(delivery_dir / f"{session}.jsonl"), revision="1", runnerOffset="4",
                         transcriptSize="3", pending={"at": "0", "bytes": base64.b64encode(b"new").decode("ascii")},
                         delivery={"kind": "output", "body": delivery_body})
        writer = subprocess.Popen(
            [str(binary), "--internal-codebuddy-journal", str(delivery_dir), session, instance],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
        try:
            assert writer.stdin is not None and writer.stdout is not None
            readable, _, _ = select.select([writer.stdout], [], [], 10)
            assert readable and json.loads(writer.stdout.readline())["op"] == "ready"
            writer.stdin.write(encode(delivered))
            writer.stdin.flush()
            readable, _, _ = select.select([writer.stdout], [], [], 10)
            assert readable and json.loads(writer.stdout.readline())["op"] == "committed"
            writer.kill()
            writer.wait(timeout=30)
        finally:
            if writer.poll() is None:
                writer.kill()
                writer.wait(timeout=30)
        observed = frames(worker(delivery_dir))[0]["journal"]
        assert observed["pending"] is None and observed["delivery"] == delivered["delivery"]
        later = copy.deepcopy(observed)
        later.update(revision="2", runnerOffset="5", delivery=None)
        refused = worker(delivery_dir, encode(later))
        assert refused.returncode != 0 and "not confirmed" in frames(refused)[-1]["message"]
        wrong = copy.deepcopy(observed)
        wrong["delivery"]["body"] = delivery_body.replace("answer", "other")
        refused = worker(delivery_dir, encode({"op": "confirm", "journal": wrong}))
        assert refused.returncode != 0 and "stale" in frames(refused)[-1]["message"]
        confirmed = worker(delivery_dir, encode({"op": "confirm", "journal": observed}) * 2 + encode(later))
        assert confirmed.returncode == 0
        assert [item["op"] for item in frames(confirmed)] == ["ready", "confirmed", "confirmed", "committed"]
        assert frames(worker(delivery_dir))[0]["journal"]["delivery"] is None
        assert (delivery_dir / f"{session}.jsonl").read_bytes() == b"new"

        input_dir = root / "input-delivery"
        input_dir.mkdir()
        user_text = "hello\n世界"
        frame = (json.dumps({
            "jsonrpc": "2.0", "id": "prompt:1", "method": "session/prompt",
            "params": {"sessionId": session, "prompt": [{"type": "text", "text": "instructions\n" + user_text}]},
        }, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        input_body = json.dumps({
            "events": [], "line": None,
            "input": {"id": "prompt:1", "text": user_text, "takeover": False, "frame": base64.b64encode(frame).decode(),
                      "handed": [{"thread": "701", "n": "101", "apart": False}], "carried": ["chat:smoke:carry-1"]},
            "outcome": None, "time": "1",
        }, ensure_ascii=False, separators=(",", ":"))
        input_journal = copy.deepcopy(delivered)
        input_journal.update(transcript=str(input_dir / f"{session}.jsonl"), delivery={"kind": "prompt", "body": input_body})
        input_journal["turn"] = {"busy": True, "aborting": False, "owner": "prompt:1", "steering": []}
        writer = subprocess.Popen(
            [str(binary), "--internal-codebuddy-journal", str(input_dir), session, instance],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
        try:
            assert writer.stdin is not None and writer.stdout is not None
            readable, _, _ = select.select([writer.stdout], [], [], 10)
            assert readable and json.loads(writer.stdout.readline())["op"] == "ready"
            writer.stdin.write(encode(input_journal))
            writer.stdin.flush()
            readable, _, _ = select.select([writer.stdout], [], [], 10)
            assert readable and json.loads(writer.stdout.readline())["op"] == "committed"
            writer.kill()
            writer.wait(timeout=30)
        finally:
            if writer.poll() is None:
                writer.kill()
                writer.wait(timeout=30)
        recovered_input = frames(worker(input_dir))[0]["journal"]
        recovered_body = json.loads(recovered_input["delivery"]["body"])
        assert recovered_body["input"]["text"] == user_text
        assert base64.b64decode(recovered_body["input"]["frame"], validate=True) == frame
        assert recovered_body["input"]["handed"] == [{"thread": "701", "n": "101", "apart": False}]
        assert recovered_body["input"]["carried"] == ["chat:smoke:carry-1"]
        assert frames(worker(input_dir, encode({"op": "confirm", "journal": recovered_input})))[1]["op"] == "confirmed"
        assert (input_dir / f"{session}.jsonl").read_bytes() == b"new"

        foreign_dir = root / "foreign-input"
        foreign_dir.mkdir()
        foreign_frame = json.loads(frame)
        foreign_frame["params"]["sessionId"] = "other-session"
        foreign_input = json.loads(input_body)
        foreign_input["input"]["frame"] = base64.b64encode((json.dumps(foreign_frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode()).decode()
        foreign_journal = copy.deepcopy(input_journal)
        foreign_journal.update(transcript=str(foreign_dir / f"{session}.jsonl"), delivery={"kind": "prompt", "body": json.dumps(foreign_input, ensure_ascii=False, separators=(",", ":"))})
        refused = worker(foreign_dir, encode(foreign_journal))
        assert refused.returncode != 0 and frames(refused)[-1]["op"] == "error"
        assert not (foreign_dir / f"{session}.jsonl").exists()

        mismatch_dir = root / "mismatched-owner"
        mismatch_dir.mkdir()
        mismatch = copy.deepcopy(input_journal)
        mismatch["transcript"] = str(mismatch_dir / f"{session}.jsonl")
        mismatch["turn"]["owner"] = "prompt:other"
        refused = worker(mismatch_dir, encode(mismatch))
        assert refused.returncode != 0 and frames(refused)[-1]["op"] == "error"
        assert not (mismatch_dir / f"{session}.jsonl").exists()

        transition_dir = root / "transition"
        transition_dir.mkdir()
        predecessor = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"], stdin=subprocess.PIPE)
        try:
            started = time.time_ns() // 1_000_000
            old_instance = f"codebuddy-runner:{predecessor.pid}:{started}"
            new_instance = f"codebuddy-runner:{os.getpid()}:{started + 1}"
            initial = copy.deepcopy(intent)
            initial.update(transcript=str(transition_dir / f"{session}.jsonl"), runnerInstance=old_instance,
                           revision="1", runnerOffset="17", transcriptSize="3", pending={
                               "at": "0", "bytes": base64.b64encode(b"new").decode("ascii"),
                           })
            assert worker(transition_dir, encode(initial), old_instance).returncode == 0
            command = [str(binary), "--internal-codebuddy-rebind", str(transition_dir), session,
                       old_instance, "1", new_instance]
            active = subprocess.run(command, text=True, capture_output=True, timeout=30, check=False)
            assert active.returncode != 0 and "not confirmed stopped" in frames(active)[0]["message"]
            assert predecessor.stdin is not None
            predecessor.stdin.close()
            predecessor.wait(timeout=30)
            rebound = subprocess.run(command, text=True, capture_output=True, timeout=30, check=True)
            saved = frames(rebound)[0]["journal"]
            assert saved["runnerInstance"] == new_instance and saved["revision"] == "2"
            assert saved["previousRunner"] == old_instance
            assert saved["runnerOffset"] == "0" and saved["transcriptSize"] == "3"
            retried = subprocess.run(command, text=True, capture_output=True, timeout=30, check=True)
            assert frames(retried)[0]["journal"] == saved
            forged_old = f"other-runner:{predecessor.pid}:{started}"
            forged = subprocess.run([str(binary), "--internal-codebuddy-rebind", str(transition_dir), session,
                                     forged_old, "1", new_instance], text=True, capture_output=True, timeout=30, check=False)
            assert forged.returncode != 0 and "stale" in frames(forged)[0]["message"]
            assert (transition_dir / f"{session}.jsonl").read_bytes() == b"new"
        finally:
            if predecessor.poll() is None:
                predecessor.kill()
                predecessor.wait(timeout=30)

    print("CodeBuddy journal worker: recovery, ordered commits, locking, and refusal passed")


if __name__ == "__main__":
    main()
