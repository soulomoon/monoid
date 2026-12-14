#!/usr/bin/env python3
"""Render, endpoint-resolution, load-reporter, and image-builder tests for still.fail's relay image (cloud/l4es)."""

from __future__ import annotations

import json
import os
import pathlib
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import tomllib
import unittest

HERE = pathlib.Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
SCRIPT = HERE / "stillfail-relay-start"
LOAD_SCRIPT = REPO_ROOT / "cloud/relay-load.sh"
LOAD_RUN = HERE / "stillfail-relay-load-run"
LOAD_SERVICE = HERE / "stillfail-relay-load.service"
LOAD_TIMER = HERE / "stillfail-relay-load.timer"
RENEW_SERVICE = HERE / "stillfail-relay-renew.service"
BUILDER = HERE / "mk-relay.sh"
VALID_KEY = "A" * 43


def extract_block(marker: str) -> str:
    text = SCRIPT.read_text(encoding="utf-8")
    match = re.search(rf"python3 - <<'{marker}'\n(.*?)\n{marker}\n", text, re.S)
    if match is None:
        raise AssertionError(f"{marker} block not found in stillfail-relay-start")
    return match.group(1)


def resolve_endpoint(env: dict[str, str]) -> tuple[int, dict[str, str], str]:
    proc = subprocess.run(
        [sys.executable, "-c", extract_block("PYEND")],
        env={"PATH": os.environ.get("PATH", ""), **env},
        text=True,
        capture_output=True,
        check=False,
    )
    parsed: dict[str, str] = {}
    if proc.returncode == 0:
        for line in proc.stdout.splitlines():
            key, _, val = line.partition("=")
            parsed[key] = shlex.split(val)[0]
    return proc.returncode, parsed, proc.stderr


def render_config(env: dict[str, str]) -> tuple[int, str, str]:
    proc = subprocess.run(
        [sys.executable, "-c", extract_block("PYCONF")],
        env={"PATH": os.environ.get("PATH", ""), **env},
        text=True,
        capture_output=True,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr


def run_script(env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["/bin/sh", str(SCRIPT)],
        env={"PATH": os.environ.get("PATH", ""), **env},
        text=True,
        capture_output=True,
        check=False,
    )


class StillfailRelayStartTests(unittest.TestCase):
    def test_shell_syntax(self) -> None:
        for path in (SCRIPT, LOAD_SCRIPT, LOAD_RUN):
            with self.subTest(path=path.name):
                proc = subprocess.run(["/bin/sh", "-n", str(path)], text=True, capture_output=True, check=False)
                self.assertEqual(proc.returncode, 0, proc.stderr)
        proc = subprocess.run(["bash", "-n", str(BUILDER)], text=True, capture_output=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_endpoint_resolution_from_sbx_endpoints_and_fallback(self) -> None:
        # L1: SBX_ENDPOINTS overrides RELAY_PUBLIC_IP
        eps = json.dumps([
            {"host": "203.0.113.20", "listen": 80, "target": 80},
            {"host": "203.0.113.20", "listen": 443, "target": 443},
        ])
        code, env, stderr = resolve_endpoint({"SBX_ENDPOINTS": eps, "RELAY_PUBLIC_IP": "203.0.113.10"})
        self.assertEqual(code, 0, stderr)
        self.assertEqual(env, {
            "RELAY_IP": "203.0.113.20",
            "RELAY_URL": "https://203.0.113.20",
            "RELAY_NOW": "https://203.0.113.20",
        })

        # L3: non-443 listen port and RELAY_HOSTNAME
        eps_port = json.dumps([
            {"host": "203.0.113.20", "listen": 80, "target": 80},
            {"host": "203.0.113.20", "listen": 8443, "target": 443},
        ])
        code, env, stderr = resolve_endpoint({"SBX_ENDPOINTS": eps_port})
        self.assertEqual(code, 0, stderr)
        self.assertEqual(env["RELAY_URL"], "https://203.0.113.20:8443")
        self.assertEqual(env["RELAY_NOW"], "https://203.0.113.20:8443")

        code, env, stderr = resolve_endpoint({"SBX_ENDPOINTS": eps_port, "RELAY_HOSTNAME": "relay.example.com"})
        self.assertEqual(code, 0, stderr)
        self.assertEqual(env["RELAY_IP"], "203.0.113.20")
        self.assertEqual(env["RELAY_URL"], "https://relay.example.com:8443")
        self.assertEqual(env["RELAY_NOW"], "https://relay.example.com:8443")

        # L1: fallback to RELAY_PUBLIC_IP when SBX_ENDPOINTS absent
        code, env, stderr = resolve_endpoint({"RELAY_PUBLIC_IP": "203.0.113.10"})
        self.assertEqual(code, 0, stderr)
        self.assertEqual(env["RELAY_IP"], "203.0.113.10")
        self.assertEqual(env["RELAY_URL"], "https://203.0.113.10")

        # Neither set -> fails before certbot
        proc = run_script({})
        self.assertNotEqual(proc.returncode, 0)
        self.assertNotIn("certbot", proc.stderr)

    def test_invalid_sbx_endpoints_rejected_before_certbot(self) -> None:
        # L2: malformed JSON, missing 80->80, missing/duplicate target=443, non-IPv4 host
        bad_cases = [
            "not-json",
            json.dumps([]),
            json.dumps([{"host": "203.0.113.20", "listen": 443, "target": 443}]),  # missing 80->80
            json.dumps([{"host": "203.0.113.20", "listen": 80, "target": 80}]),    # missing 443
            json.dumps([
                {"host": "203.0.113.20", "listen": 80, "target": 80},
                {"host": "203.0.113.20", "listen": 443, "target": 443},
                {"host": "203.0.113.20", "listen": 8443, "target": 443},
            ]),  # duplicate target=443
            json.dumps([
                {"host": "not-an-ip", "listen": 80, "target": 80},
                {"host": "not-an-ip", "listen": 443, "target": 443},
            ]),
        ]
        for raw in bad_cases:
            with self.subTest(raw=raw):
                proc = run_script({"SBX_ENDPOINTS": raw})
                self.assertNotEqual(proc.returncode, 0)
                self.assertNotIn("certbot", proc.stderr)

    def test_defaults(self) -> None:
        code, stdout, stderr = render_config({"RELAY_PUBLIC_IP": "203.0.113.10"})
        self.assertEqual(code, 0, stderr)
        cfg = tomllib.loads(stdout)
        self.assertTrue(cfg["enable_relay"])
        self.assertFalse(cfg["enable_quic_addr_discovery"])
        self.assertEqual(cfg["access"], "everyone")
        self.assertEqual(cfg["limits"]["client"]["rx"], {
            "bytes_per_second": 4194304,
            "max_burst_bytes": 8388608,
        })
        self.assertNotIn("client_rx", cfg["limits"])

    def test_rate_bounds_and_overrides(self) -> None:
        code, stdout, stderr = render_config({
            "RELAY_PUBLIC_IP": "203.0.113.10",
            "RELAY_CLIENT_RX_BYTES_PER_SECOND": "10",
            "RELAY_CLIENT_RX_MAX_BURST_BYTES": "1",
        })
        self.assertEqual(code, 0, stderr)
        cfg = tomllib.loads(stdout)
        self.assertEqual(cfg["limits"]["client"]["rx"], {
            "bytes_per_second": 10,
            "max_burst_bytes": 1,
        })

        code, stdout, stderr = render_config({
            "RELAY_PUBLIC_IP": "203.0.113.10",
            "RELAY_CLIENT_RX_BYTES_PER_SECOND": "1048576",
            "RELAY_CLIENT_RX_MAX_BURST_BYTES": "2097152",
            "RELAY_ACCESS": "enforce",
            "RELAY_TOKEN_KEYS": VALID_KEY,
        })
        self.assertEqual(code, 0, stderr)
        cfg = tomllib.loads(stdout)
        self.assertEqual(cfg["access"]["signed_token"]["enforce"], True)
        self.assertEqual(cfg["limits"]["client"]["rx"], {
            "bytes_per_second": 1048576,
            "max_burst_bytes": 2097152,
        })

    def test_invalid_rates_rejected_before_certbot(self) -> None:
        cases = [
            ("RELAY_CLIENT_RX_BYTES_PER_SECOND", "9"),
            ("RELAY_CLIENT_RX_BYTES_PER_SECOND", "0"),
            ("RELAY_CLIENT_RX_BYTES_PER_SECOND", "4294967296"),
            ("RELAY_CLIENT_RX_BYTES_PER_SECOND", "abc"),
            ("RELAY_CLIENT_RX_MAX_BURST_BYTES", "0"),
            ("RELAY_CLIENT_RX_MAX_BURST_BYTES", "4294967296"),
            ("RELAY_CLIENT_RX_MAX_BURST_BYTES", "abc"),
        ]
        for key, value in cases:
            with self.subTest(key=key, value=value):
                proc = run_script({"RELAY_PUBLIC_IP": "203.0.113.10", key: value})
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(key, proc.stderr)
                self.assertNotIn("certbot", proc.stderr)

    def test_load_reporter_wrapper_and_secret_fd(self) -> None:
        # L4: fake curl/ip/ss + secret file -> secret passed via -K /dev/fd/3 (never argv), CLOUD override works
        with tempfile.TemporaryDirectory() as tmp:
            td = pathlib.Path(tmp)
            fake_bin = td / "bin"
            fake_bin.mkdir()
            record_file = td / "curl_record.json"
            secret_file = td / "RELAY_SECRET"
            secret_file.write_text("super_secret_token_123\n", encoding="utf-8")

            fake_curl = fake_bin / "curl"
            fake_curl.write_text(
                f"""#!{sys.executable}
import json, pathlib, sys
args = sys.argv[1:]
if any("127.0.0.1:9090/metrics" in a for a in args):
    print("relayserver_bytes_sent_total 123")
    sys.exit(0)
cfg = ""
for i, a in enumerate(args):
    if a == "-K" and i + 1 < len(args):
        cfg = pathlib.Path(args[i + 1]).read_text(encoding="utf-8")
body = sys.stdin.read()
pathlib.Path({str(record_file)!r}).write_text(json.dumps({{"args": args, "cfg": cfg, "body": body}}), encoding="utf-8")
""",
                encoding="utf-8",
            )
            fake_curl.chmod(0o755)
            for tool, out in (("ip", "default via 10.0.0.1 dev eth0\n"), ("ss", "")):
                p = fake_bin / tool
                p.write_text(f"#!/bin/sh\nprintf '%s' {shlex.quote(out)}\n", encoding="utf-8")
                p.chmod(0o755)
            if not pathlib.Path("/proc/net/dev").exists():
                fake_awk = fake_bin / "awk"
                fake_awk.write_text("#!/bin/sh\nprintf 'node_rx 100\\nnode_tx 200\\nnode_load1 0.10\\n'\n", encoding="utf-8")
                fake_awk.chmod(0o755)

            env = {
                "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
                "RELAY_SECRET_FILE": str(secret_file),
                "RELAY_LOAD_BIN": str(LOAD_SCRIPT),
                "RELAY_URL": "https://203.0.113.20:8443",
                "RELAY_NOW": "https://203.0.113.20:8443",
                "RELAY_CLOUD": "https://cloud.example",
            }
            proc = subprocess.run(["/bin/sh", str(LOAD_RUN)], env=env, text=True, capture_output=True, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            rec = json.loads(record_file.read_text(encoding="utf-8"))
            self.assertNotIn("super_secret_token_123", " ".join(rec["args"]), "secret must never appear in curl argv")
            self.assertIn("authorization: Bearer super_secret_token_123", rec["cfg"])
            self.assertIn("x-stillfail-relay-now: https://203.0.113.20:8443", rec["args"])
            self.assertIn("https://cloud.example/v1/relays/load", rec["args"])
            self.assertIn("relayserver_bytes_sent_total 123", rec["body"])

            # Valid HTTPS origin with explicit port works
            record_file.unlink()
            env_port = {**env, "RELAY_CLOUD": "https://cloud.example:8443"}
            proc = subprocess.run(["/bin/sh", str(LOAD_RUN)], env=env_port, text=True, capture_output=True, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            rec_port = json.loads(record_file.read_text(encoding="utf-8"))
            self.assertIn("https://cloud.example:8443/v1/relays/load", rec_port["args"])

            # Missing secret file -> quiet exit 0, no curl call
            record_file.unlink()
            env_no_secret = {**env, "RELAY_SECRET_FILE": str(td / "missing")}
            proc = subprocess.run(["/bin/sh", str(LOAD_RUN)], env=env_no_secret, text=True, capture_output=True, check=False)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertFalse(record_file.exists())

            # Non-HTTPS, non-origin, curl-globbing, or invalid-port CLOUD must exit non-zero with zero curl requests
            # and must never echo sensitive parts of CLOUD to stderr.
            for bad_cloud, sensitive in (
                ("http://cloud.example", "cloud.example"),
                ("http://127.0.0.1:8787", "127.0.0.1"),
                ("https://user:super_sensitive_pw@cloud.example", "super_sensitive_pw"),
                ("https://cloud.example/path?secret=leaked_q", "leaked_q"),
                ("https://cloud.example?q=secret_query_val", "secret_query_val"),
                ("https://cloud.example#frag_val", "frag_val"),
                ("https://cloud.example//", "cloud.example"),
                ("https://{a,b}.cloud.example", "{a,b}"),
                ("https://cloud[1-2].example", "cloud[1-2]"),
                ("https://.cloud.example", ".cloud.example"),
                ("https://cloud..example", "cloud..example"),
                ("https://-cloud.example", "-cloud.example"),
                ("https://", None),
                ("https://:443", None),
                ("https://cloud.example:0", "cloud.example"),
                ("https://cloud.example:0443", "0443"),
                ("https://cloud.example:65536", "65536"),
                ("https://cloud.example:99999999999", "99999999999"),
                ("https://cloud.example:abc", "cloud.example"),
                ("https://cloud.example:443:8443", "8443"),
            ):
                with self.subTest(bad_cloud=bad_cloud):
                    env_bad = {**env, "RELAY_CLOUD": bad_cloud}
                    proc = subprocess.run(["/bin/sh", str(LOAD_RUN)], env=env_bad, text=True, capture_output=True, check=False)
                    self.assertNotEqual(proc.returncode, 0, f"expected failure for {bad_cloud}")
                    self.assertFalse(record_file.exists(), f"curl must not run for {bad_cloud}")
                    if sensitive is not None:
                        self.assertNotIn(sensitive, proc.stderr, f"stderr must not echo CLOUD input for {bad_cloud}")

    def test_units_builder_and_pinned_load_sha256(self) -> None:
        # L4: unit files have required ConditionPathExists
        load_unit = LOAD_SERVICE.read_text(encoding="utf-8")
        self.assertIn("ConditionPathExists=/run/sbx/secrets/RELAY_SECRET", load_unit)
        self.assertIn("ConditionPathExists=/run/stillfail-relay.env", load_unit)
        self.assertNotIn("Conflicts=", load_unit)
        renew_unit = RENEW_SERVICE.read_text(encoding="utf-8")
        self.assertIn("ConditionPathExists=/run/stillfail-relay.env", renew_unit)
        self.assertIn("${RELAY_IP}", renew_unit)
        timer_unit = LOAD_TIMER.read_text(encoding="utf-8")
        self.assertIn("OnUnitActiveSec=1min", timer_unit)

        # L5: mk-relay.sh installs and enables all units in the common path, after the earlier-image/Debian `fi`
        builder_text = BUILDER.read_text(encoding="utf-8")
        common_tail = builder_text.rsplit("\nfi\n", 1)[1]
        for needle in (
            "stillfail-relay-load.service",
            "stillfail-relay-load.timer",
            "systemctl enable stillfail-relay.service stillfail-relay-renew.timer stillfail-relay-load.timer",
            "/usr/libexec/stillfail/relay-load",
            "/usr/libexec/stillfail/relay-load-run",
        ):
            self.assertIn(needle, common_tail)

        # L6: the image's load reporter is cloud/relay-load.sh itself, no copy of it
        self.assertIn('"$here/../relay-load.sh" "$root/usr/libexec/stillfail/relay-load"', common_tail)
        self.assertTrue(bool(LOAD_RUN.stat().st_mode & stat.S_IXUSR))
        self.assertTrue(bool(LOAD_SCRIPT.stat().st_mode & stat.S_IXUSR))


if __name__ == "__main__":
    unittest.main()
