#!/usr/bin/env python3
"""Holds `stillfail-sched decide --plugin ... [--shadow-plugin ...]` to `sched_plugin` in process, byte for byte.

`stillfail-sched plugin-conformance <vectors> --emit` prints, for every case, the command line and input of the case,
the output `sched_plugin` gives it in process and the exit code that output means; each command is then run as its
own process and must print exactly that output and exit with that code. Misused command lines must exit 2 with
nothing on stdout. Run from the repository's root (the vectors' plugin paths are from there).

usage: plugin_cli_parity.py <stillfail-sched> [<vectors.json>]
"""

import json
import subprocess
import sys


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    exe = sys.argv[1]
    vectors = sys.argv[2] if len(sys.argv) > 2 else "pion/sched/vectors/plugin_conformance.json"
    emitted = subprocess.run([exe, "plugin-conformance", vectors, "--emit"], capture_output=True, check=True)
    lines = emitted.stdout.decode().splitlines()
    if not lines:
        sys.exit("plugin_cli_parity: no cases emitted")
    bad = []
    for line in lines:
        case = json.loads(line)
        run = subprocess.run([exe] + case["args"], input=case["input"].encode(), capture_output=True)
        got = run.stdout.decode()
        if got != case["output"] + "\n" or run.returncode != case["exit"]:
            bad.append(case["name"] + ": exit " + str(run.returncode) + " (want " + str(case["exit"]) + "), " + (got[:300] or run.stderr.decode()[:300]))
    # Command lines no command takes are usage errors, said on stderr alone.
    for args in [
        ["decide", "--plugin", "m.json"],
        ["decide", "--shadow-empty", "--shadow-empty"],
        ["decide", "--shadow-empty", "--shadow-plugin", "m.json", "p.wasm"],
        ["decide", "--frobnicate"],
        ["validate", "--plugin", "m.json", "p.wasm"],
        ["conformance", vectors, "--bogus"],
        ["conformance", vectors, "--update", "extra"],
        ["embed-vectors", vectors, "--check"],
        ["plugin-conformance", vectors, "--emit", "extra"],
        ["plugin-conformance", vectors, "--bogus"],
        ["plugin-conformance"],
    ]:
        run = subprocess.run([exe] + args, input=b"{}", capture_output=True)
        if run.returncode != 2 or run.stdout:
            bad.append(" ".join(args) + ": exit " + str(run.returncode) + " (want 2, no stdout)")
    if bad:
        sys.exit("plugin_cli_parity: the CLI differs from sched_plugin:\n  " + "\n  ".join(bad))
    print("plugin_cli_parity: %d cases, CLI == in-process byte for byte (stdout and exit code); 11 misused command lines exit 2" % len(lines))


if __name__ == "__main__":
    main()
