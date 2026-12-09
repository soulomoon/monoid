#!/usr/bin/env python3
"""Run the demo on a real controlling PTY and decode its frames with tuitest."""

import argparse
import errno
import fcntl
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time

SYNC_END = b"\x1b[?2026l"
RESET_END = b"\x1b[?1049l\x1b[?25h"
KITTY_QUERY = b"\x1b[?u"
KITTY_PUSH = b"\x1b[>1u"
KITTY_POP = b"\x1b[<u"


def size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def read_through(fd, marker):
    output = bytearray()
    deadline = time.monotonic() + 5
    while not output.endswith(marker):
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([fd], [], [], left)[0]:
            raise AssertionError(f"PTY timed out waiting for {marker!r}. Saw {bytes(output[-240:])!r}")
        try:
            chunk = os.read(fd, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            chunk = b""
        if not chunk:
            raise AssertionError(f"PTY closed waiting for {marker!r}. Saw {bytes(output[-240:])!r}")
        output.extend(chunk)
    return bytes(output)


def snapshot(decoder, directory, data, cols, rows):
    capture = directory / "capture.ansi"
    capture.write_bytes(data)
    grid = subprocess.check_output([decoder, str(cols), str(rows), str(capture)], text=True)
    lines = grid.splitlines()
    assert len(lines) == rows
    assert lines[0] == "┌" + "─" * (cols - 2) + "┐"
    assert lines[-1] == "└" + "─" * (cols - 2) + "┘"
    assert all(line.startswith("│") and line.endswith("│") for line in lines[1:-3])
    assert "你好，世界" in grid and "こんにちは" in grid and "안녕하세요" in grid
    assert "café" in grid and "👩‍💻" in grid and "🇨🇦" in grid and "✈️" in grid
    assert f"{cols}×{rows}    Quit q / Ctrl+C" in lines[-2]
    return grid


def run(demo, decoder, directory, kitty, respond=True):
    pid, master = pty.fork()
    if pid == 0:
        try:
            size(1, 80, 24)
            os.environ["TERM"] = "xterm-256color"
            os.environ.pop("COLORTERM", None)
            with open(os.devnull, "rb") as source:
                os.dup2(source.fileno(), 0)
            flags = ["--demo"] if kitty else ["--demo", "--no-kitty-keys"]
            os.execv(demo, [demo, *flags])
        finally:
            os._exit(127)

    try:
        queries = read_through(master, b"\x1b[c")
        assert (KITTY_QUERY in queries) == kitty
        assert b"\x1b[?2026$p" in queries and b"\x1b[?2027$p" in queries
        # Reply before DA1 to opt in. Send Kitty's reply after DA1 in the legacy case.
        replies = b"\x1bP1+r524742=3234\x1b\\\x1b[?2026;2$y\x1b[?2027;2$y"
        da1 = b"\x1b[?62;4c"
        if respond:
            os.write(master, replies + (b"\x1b[?0u" + da1 if kitty else da1))
            frame = read_through(master, SYNC_END)
            assert (KITTY_PUSH in frame) == kitty
            assert b"\x1b[?2027h" in frame and b";38;2;" in frame
        else:
            frame = read_through(master, "\x1b[24;80H┘\x1b[0m".encode())
            assert KITTY_PUSH not in frame and b"\x1b[?2027h" not in frame
            assert b"\x1b[?2026h" not in frame and b";38;5;" in frame
        grids = {}
        if kitty:
            grids[(80, 24)] = snapshot(decoder, directory, queries + frame, 80, 24)
            size(master, 120, 40)
            frame = read_through(master, SYNC_END)
            grids[(120, 40)] = snapshot(decoder, directory, frame, 120, 40)
            os.write(master, b"q")
        else:
            os.write(master, b"\x1b[?0u\x03")
        reset = read_through(master, RESET_END)
        assert (KITTY_POP in reset) == kitty
        assert (b"\x1b[?2027l" in reset) == respond
        waited, status = os.waitpid(pid, 0)
        pid = 0
        assert waited > 0 and os.waitstatus_to_exitcode(status) == 0
        return grids
    finally:
        if pid:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(master)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("demo", type=Path)
    parser.add_argument("decoder", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        directory = Path(temp)
        grids = run(args.demo.resolve(), args.decoder.resolve(), directory, kitty=True)
        run(args.demo.resolve(), args.decoder.resolve(), directory, kitty=False)
        run(args.demo.resolve(), args.decoder.resolve(), directory, kitty=False, respond=False)
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
        for (cols, rows), grid in grids.items():
            (args.output / f"demo-{cols}x{rows}.txt").write_text(grid)
    print("Demo PTY: 80x24 and 120x40, resize, probe fallback, Kitty opt-in and opt-out, q and Ctrl+C verified.")


if __name__ == "__main__":
    main()
