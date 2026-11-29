#!/usr/bin/env python3
"""Exercise the actual Pion rig and launcher control socket in isolated data dirs."""

import fcntl
import json
import os
from pathlib import Path
import selectors
import socket
import subprocess
import sys
import time


def run(binary: Path, root: Path, control: bytes, expected: int) -> None:
    root.mkdir()
    mesh = root / "mesh"
    mesh.mkdir()
    (mesh / "secret.key").write_bytes(os.urandom(32))
    os.chmod(mesh / "secret.key", 0o600)
    (mesh / "cloud.json").write_text(json.dumps({
        "origin": "", "station": "11" * 32, "workspace": "handover-smoke", "peers": [],
        "rig": {"owner": "test", "person": "22" * 32},
    }))
    os.chmod(mesh / "cloud.json", 0o600)
    parent, child = socket.socketpair()
    child_fd = fcntl.fcntl(child.fileno(), fcntl.F_DUPFD, 5)
    env = os.environ.copy()
    env.update(STILLFAIL_MESH_BIND_ADDR="127.0.0.1:0", STILLFAIL_NO_DISCOVERY="1", STILLFAIL_NO_DHT="1")
    with (root / "stderr.log").open("wb") as log:
        process = subprocess.Popen(
            [str(binary), "run", "--data", str(root), "--port", "0", "--control-fd", str(child_fd), "--launcher-carries"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=log, pass_fds=(child_fd,), env=env,
        )
        os.close(child_fd)
        child.close()
        parent.setblocking(False)
        selector = selectors.DefaultSelector()
        selector.register(parent, selectors.EVENT_READ)
        messages: list[dict] = []
        buffered = b""

        def receive_until(predicate, deadline):
            nonlocal buffered
            while not predicate():
                if process.poll() is not None:
                    raise AssertionError("rig exited before the expected control reply")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("rig did not send the expected control reply")
                if not selector.select(remaining):
                    continue
                chunk = parent.recv(65536)
                if not chunk:
                    raise AssertionError("control channel closed before the expected reply")
                buffered += chunk
                while b"\n" in buffered:
                    line, buffered = buffered.split(b"\n", 1)
                    if line:
                        messages.append(json.loads(line))

        try:
            receive_until(lambda: any(m.get("ready") for m in messages) and any(m.get("serving") == "mcp" for m in messages), time.monotonic() + 20)
            parent.sendall(control + b"\n")
            if expected == 0:
                parent.sendall(b'{"op":"drain"}\n')
                receive_until(lambda: any(m.get("drained") == "idle" for m in messages), time.monotonic() + 10)
                parent.sendall(b'{"op":"handover"}\n')
            code = process.wait(timeout=15)
            log.flush()
            assert code == expected, (code, (root / "stderr.log").read_text(errors="replace")[-2000:])
            if expected:
                assert "invalid or ambiguous launcher control message" in (root / "stderr.log").read_text(errors="replace")
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            selector.close()
            parent.close()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: test-launcher-handover-control.py <pion-binary> <new-test-directory>")
    executable, directory = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    directory.mkdir()
    run(executable, directory / "valid", b'{"op":"carried","carried":{"id":9007199254740993}}', 0)
    run(executable, directory / "duplicate", b'{"op":"carried","carried":{"x":1,"x":2}}', 1)
    run(executable, directory / "truncated", b'{"op":"carried","carried":{', 1)
    run(executable, directory / "nonobject", b'{"op":"carried","carried":[1]}', 1)
    print("Pion rig launcher control: valid handover and invalid frames passed")
