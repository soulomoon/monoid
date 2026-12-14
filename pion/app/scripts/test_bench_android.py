#!/usr/bin/env python3
"""Zero-device unit tests for `pion/app/scripts/bench-android.sh` using a mock `adb`."""
from __future__ import annotations

import json
import os
import stat
import subprocess
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bench-android.sh")


MOCK_ADB_BODY = r"""#!/usr/bin/env python3
import os, sys

log_file = os.environ["MOCK_ADB_LOG"]
with open(log_file, "a", encoding="utf-8") as f:
    f.write(" ".join(sys.argv[1:]) + "\n")

args = sys.argv[1:]
if len(args) >= 2 and args[0] == "-s":
    args = args[2:]

if not args:
    sys.exit(0)

if args[0] == "push":
    print("1 file pushed.")
    sys.exit(0)

if args[0] == "shell":
    sub = args[1:]
    joined = " ".join(sub)
    if joined.startswith("dumpsys power"):
        wake = os.environ.get("MOCK_WAKEFULNESS", "Awake")
        print(f"Power Manager State:\n  mWakefulness={wake}\n")
        sys.exit(0)
    if joined.startswith("dumpsys display"):
        hz = os.environ.get("MOCK_DISPLAY_HZ", "120.0")
        print(f"DisplayManagerService:\n  DisplayDeviceInfo{{displayId=7, 1080 x 2400, renderFrameRate {hz}, fps={hz}}}\n")
        sys.exit(0)
    if joined.startswith("dumpsys SurfaceFlinger"):
        hz = float(os.environ.get("MOCK_DISPLAY_HZ", "120.0"))
        ns = int(1e9 / hz) if hz > 0 else 16666666
        print(f"SurfaceFlinger:\n  vsyncPeriod={ns} ns\n")
        sys.exit(0)
    if joined.startswith("dumpsys package"):
        status = os.environ.get("MOCK_DEX_STATUS", "verify")
        reason = os.environ.get("MOCK_DEX_REASON", "install-dm")
        print(f"Dexopt state:\n  [fail.still.app]\n    arm64: [status={status}] [reason={reason}]\n")
        sys.exit(0)
    if joined.startswith("dumpsys gfxinfo") and "reset" not in joined:
        count_file = os.environ["MOCK_GFX_COUNTER"]
        n = int(open(count_file).read().strip()) if os.path.exists(count_file) else 0
        with open(count_file, "w") as f:
            f.write(str(n + 1))
        samples = [
            (180, 9, 5.00, 4.20, 6.80, 8.10, 12.40),
            (210, 18, 8.57, 5.10, 7.90, 9.40, 15.20),
            (95, 4, 4.21, 3.80, 6.20, 7.50, 11.10),
        ]
        tot, jank, jpct, p50, p90, p95, p99 = samples[n % len(samples)]
        print(f"Total frames rendered: {tot}")
        print(f"Janky frames: {jank} ({jpct:.2f}%)")
        print(f"50th percentile: {p50:.2f}ms")
        print(f"90th percentile: {p90:.2f}ms")
        print(f"95th percentile: {p95:.2f}ms")
        print(f"99th percentile: {p99:.2f}ms")
        sys.exit(0)
    if joined.startswith("logcat -d"):
        print("12-13 12:00:01.001 I/sf: surface_part=3.45ms ok")
        if os.environ.get("MOCK_EMIT_MOVED_LAID", "1") == "1":
            print("12-13 12:00:01.201 W/sf: HANG frame=142ms moved_laid_over_8=3 moved_laid_frames=14")
        else:
            print("12-13 12:00:01.201 W/sf: HANG frame=142ms")
        print("12-13 12:00:01.401 I/sf: surface_part=6.12ms ok")
        sys.exit(0)
    sys.exit(0)
sys.exit(0)
"""


class BenchAndroidTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.mock_adb = os.path.join(self.tmp.name, "adb")
        with open(self.mock_adb, "w", encoding="utf-8") as f:
            f.write(MOCK_ADB_BODY)
        os.chmod(self.mock_adb, os.stat(self.mock_adb).st_mode | stat.S_IEXEC)
        self.log_file = os.path.join(self.tmp.name, "adb.log")
        self.gfx_counter = os.path.join(self.tmp.name, "gfx.cnt")
        self.env = os.environ.copy()
        self.env.update({
            "ADB": self.mock_adb,
            "MOCK_ADB_LOG": self.log_file,
            "MOCK_GFX_COUNTER": self.gfx_counter,
            "MOCK_WAKEFULNESS": "Awake",
            "MOCK_DISPLAY_HZ": "120.0",
            "MOCK_DEX_STATUS": "verify",
            "MOCK_DEX_REASON": "install-dm",
            "MOCK_EMIT_MOVED_LAID": "1",
            "BENCH_ANDROID_SWIPE_WAIT_SEC": "0",
            "BENCH_ANDROID_SETTLE_SEC": "0",
        })

    def tearDown(self):
        self.tmp.cleanup()

    def test_refuses_display_zero(self):
        res = subprocess.run(
            ["bash", SCRIPT, "--display", "0", "--no-install"],
            env=self.env, capture_output=True, text=True,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Display 0", res.stderr)

    def test_refuses_asleep_device(self):
        env = self.env.copy()
        env["MOCK_WAKEFULNESS"] = "Asleep"
        res = subprocess.run(
            ["bash", SCRIPT, "--display", "7", "--no-install"],
            env=env, capture_output=True, text=True,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Awake", res.stderr)

    def test_refuses_60hz_when_requiring_120hz(self):
        env = self.env.copy()
        env["MOCK_DISPLAY_HZ"] = "60.0"
        res = subprocess.run(
            ["bash", SCRIPT, "--display", "7", "--no-install"],
            env=env, capture_output=True, text=True,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("INVALID_HZ", res.stderr)

    def test_apk_install_and_scorecard_and_diff(self):
        fake_apk = os.path.join(self.tmp.name, "app-release.apk")
        with open(fake_apk, "wb") as f:
            f.write(b"PK\x03\x04dummy")
        out_json = os.path.join(self.tmp.name, "cur.json")
        res = subprocess.run(
            ["bash", SCRIPT, "--display", "7", "--apk", fake_apk, "--out", out_json, "--json"],
            env=self.env, capture_output=True, text=True, check=True,
        )
        data = json.loads(res.stdout)
        self.assertEqual(data["schema"], "monoid-bench-android-v1")
        self.assertEqual(data["display_id"], 7)
        self.assertEqual(data["display_mode"], "virtual_display")
        self.assertAlmostEqual(data["display_hz"], 120.0, places=1)
        self.assertTrue(data["hz_valid"])
        self.assertEqual(data["install_mode"], "cold_pm_install_r")
        self.assertEqual(data["dexopt_profile"], "cold_install_dm")
        self.assertEqual(data["dexopt"]["status"], "verify")
        self.assertEqual(data["dexopt"]["reason"], "install-dm")
        self.assertEqual(len(data["scenarios"]), 3)
        s1 = data["scenarios"][0]
        self.assertEqual(s1["name"], "S1_android_home_scroll")
        self.assertEqual(s1["total_frames"], 180)
        self.assertAlmostEqual(s1["p95_ms"], 8.10, places=2)
        self.assertEqual(s1["hang_count"], 1)
        self.assertEqual(s1["moved_laid_over_8"], 3)
        self.assertEqual(s1["moved_laid_frames"], 14)
        self.assertEqual(s1["moved_laid_source"], "logcat HANG")
        self.assertEqual(s1["surface_part_count"], 2)
        self.assertAlmostEqual(s1["surface_part_max_ms"], 6.12, places=2)

        with open(self.log_file, "r", encoding="utf-8") as f:
            adb_log = f.read()
        self.assertIn("pm install -r", adb_log)
        self.assertNotIn("cmd package compile", adb_log)
        self.assertNotIn("input -d 0", adb_log)
        self.assertIn("input -d 7 swipe", adb_log)

        # Test --compare diff output against a baseline
        base_json = os.path.join(self.tmp.name, "base.json")
        base_data = json.loads(json.dumps(data))
        base_data["scenarios"][0]["p95_ms"] = 10.00
        with open(base_json, "w", encoding="utf-8") as f:
            json.dump(base_data, f)
        res2 = subprocess.run(
            ["bash", SCRIPT, "--display", "7", "--no-install", "--compare", base_json],
            env=self.env, capture_output=True, text=True, check=True,
        )
        self.assertIn("Android Baseline Diff", res2.stdout)
        self.assertIn("10.00ms -> 8.10ms (-1.90, -19.0%)", res2.stdout)
        self.assertIn("virtual_display", res2.stdout)
        self.assertIn("120.0Hz", res2.stdout)
        self.assertIn("cold_install_dm", res2.stdout)

    def test_moved_laid_null_fallback_and_manual_speed_aot(self):
        env = self.env.copy()
        env["MOCK_EMIT_MOVED_LAID"] = "0"
        env["MOCK_DEX_STATUS"] = "speed"
        env["MOCK_DEX_REASON"] = "cmdline"
        res = subprocess.run(
            ["bash", SCRIPT, "--display", "7", "--no-install", "--json"],
            env=env, capture_output=True, text=True, check=True,
        )
        data = json.loads(res.stdout)
        self.assertEqual(data["dexopt_profile"], "manual_speed_aot")
        s1 = data["scenarios"][0]
        self.assertIsNone(s1["moved_laid_over_8"])
        self.assertIsNone(s1["moved_laid_frames"])
        self.assertEqual(s1["moved_laid_source"], "logcat HANG")


if __name__ == "__main__":
    unittest.main()
