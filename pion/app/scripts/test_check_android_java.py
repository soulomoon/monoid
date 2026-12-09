#!/usr/bin/env python3
"""Unit and integration tests for `pion/app/scripts/check-android-java.py` and `android-pion.sh` stage-only mode."""
from __future__ import annotations

import functools
import hashlib
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPT_PATH = SCRIPT_DIR / "check-android-java.py"
STAGE_SCRIPT = SCRIPT_DIR / "android-pion.sh"
SPEC = importlib.util.spec_from_file_location("check_android_java", SCRIPT_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


def make_zip_bytes(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


def make_mini_app_and_invar(root: Path, lock_content: str) -> tuple[Path, Path]:
    """Create a minimal invar + pion/app tree consumable by real `android-pion.sh`."""
    invar_dir = root / "invar"
    invar_java = invar_dir / "android/app/src/main/java/dev/invar"
    invar_java.mkdir(parents=True)
    (invar_java / "MainActivity.java").write_text(
        "package dev.invar;\n"
        "import androidx.webkit.WebViewCompat;\n"
        "public class MainActivity { public static void init() { WebViewCompat.ping(); int x = R.string.posthog_host; } }\n",
        encoding="utf-8",
    )
    (invar_java / "Delta.java").write_text("package dev.invar;\npublic class Delta {}\n", encoding="utf-8")
    (invar_dir / "android/app/src/main/res/values").mkdir(parents=True)
    (invar_dir / "android/app/src/main/res/values/invar.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?><resources><string name="invar_ok">ok</string></resources>\n',
        encoding="utf-8",
    )

    app_dir = root / "app"
    android_dir = app_dir / "android"
    app_java = android_dir / "app/src/main/java/dev/mbui"
    app_java.mkdir(parents=True)
    (app_java / "StillfailApp.java").write_text(
        "package dev.mbui;\npublic class StillfailApp extends android.app.Application { void go() { MainActivity.init(); } }\n",
        encoding="utf-8",
    )
    (app_java / "CoreHost.java").write_text(
        "package dev.mbui;\n"
        "import com.facebook.soloader.nativeloader.NativeLoader;\n"
        "import com.facebook.soloader.nativeloader.SystemDelegate;\n"
        "final class CoreHost {\n"
        "  static {\n"
        "    if (!NativeLoader.isInitialized()) NativeLoader.init(new SystemDelegate());\n"
        '    System.loadLibrary("fbjni");\n'
        '    System.loadLibrary("mbui");\n'
        "  }\n"
        "  static native boolean startAlone(String cloud, boolean beta);\n"
        "  static native void stopAlone();\n"
        "  static native long acquireAlone(String cloud, boolean beta);\n"
        "  static native void releaseAlone(long token);\n"
        "  static native boolean running();\n"
        "}\n",
        encoding="utf-8",
    )
    (android_dir / "delta/dev/mbui").mkdir(parents=True)
    (android_dir / "delta/dev/mbui/Delta.java").write_text(
        "package dev.mbui;\npublic class Delta {}\n", encoding="utf-8"
    )
    (android_dir / "app/proguard-rules.pro").write_text(
        "-keep class dev.mbui.** { *; }\n"
        "-keep class com.facebook.jni.** { *; }\n",
        encoding="utf-8",
    )
    (android_dir / "app/src/main/res/values").mkdir(parents=True)
    (android_dir / "app/src/main/res/values/app.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?><resources><string name="app_ok">ok</string></resources>\n',
        encoding="utf-8",
    )
    (android_dir / "app/src/beta/res/values").mkdir(parents=True)
    (android_dir / "app/src/beta/res/values/beta.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?><resources><string name="beta_ok">ok</string></resources>\n',
        encoding="utf-8",
    )
    (android_dir / "app/src/main/AndroidManifest.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n'
        '    <application android:name=".StillfailApp" android:label="${appLabel}">\n'
        '        <activity android:name=".MainActivity" android:exported="true">\n'
        '            <intent-filter>\n'
        '                <action android:name="android.intent.action.MAIN" />\n'
        '            </intent-filter>\n'
        '        </activity>\n'
        '        <meta-data android:name="dev.mbui.env" android:value="${mbuiEnv}" />\n'
        '    </application>\n'
        '</manifest>\n',
        encoding="utf-8",
    )
    (android_dir / "apk.json").write_text(
        json.dumps(
            {
                "namespace": "dev.mbui",
                "applicationId": "fail.still.test",
                "minSdk": 30,
                "targetSdk": 36,
                "compileSdk": 36,
                "manifest": "app/src/main/AndroidManifest.xml",
                "res": ["app/src/main/res"],
                "lock": "apk.lock",
                "merged": [],
                "strings": {"posthog_host": ["STILLFAIL_POSTHOG", "host"]},
                "variants": {
                    "beta": {
                        "applicationId": "fail.still.test.beta",
                        "res": ["app/src/beta/res"],
                        "placeholders": {"appLabel": "Test Beta", "mbuiEnv": "MBUI_BETA=1"},
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    (android_dir / "apk.lock").write_text(lock_content, encoding="utf-8")
    return app_dir, invar_dir


class CheckAndroidJavaTest(unittest.TestCase):
    def test_artifact_path_3_and_4_parts(self) -> None:
        self.assertEqual(
            MOD.artifact_path("androidx.webkit:webkit:1.12.1", "aar"),
            "androidx/webkit/webkit/1.12.1/webkit-1.12.1.aar",
        )
        self.assertEqual(
            MOD.artifact_path("com.facebook.react:hermes-android:0.81.4:release", "aar"),
            "com/facebook/react/hermes-android/0.81.4/hermes-android-0.81.4-release.aar",
        )
        with self.assertRaises(MOD.GateError):
            MOD.artifact_path("bad:coord", "jar")

    def test_read_lock_strips_comments_and_handles_none(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "apk.lock"
            p.write_text(
                "# header comment\n"
                "\n"
                "androidx.webkit:webkit:1.12.1 aar " + ("a" * 64) + " # inline\n"
                "org.jetbrains.kotlin:kotlin-bom:1.8.0 none\n",
                encoding="utf-8",
            )
            deps = MOD.read_lock(p)
            self.assertEqual(
                deps,
                [
                    ("androidx.webkit:webkit:1.12.1", "aar", "a" * 64),
                    ("org.jetbrains.kotlin:kotlin-bom:1.8.0", "none", ""),
                ],
            )

    def test_extract_pruned_aar_drops_jni_and_rejects_zip_slip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            aar = make_zip_bytes(
                {
                    "classes.jar": b"JAR_DATA",
                    "libs/nested.jar": b"NESTED_JAR",
                    "AndroidManifest.xml": b'<manifest package="x.y"/>',
                    "res/values/strings.xml": b"<resources/>",
                    "jni/arm64-v8a/libhuge.so": b"X" * 4096,
                    "proguard.txt": b"-keep class *",
                }
            )
            sha = hashlib.sha256(aar).hexdigest()
            dest = root / "aar" / sha[:24]
            MOD.extract_pruned_aar(aar, dest, sha)
            self.assertEqual((dest / "classes.jar").read_bytes(), b"JAR_DATA")
            self.assertEqual((dest / "libs/nested.jar").read_bytes(), b"NESTED_JAR")
            self.assertTrue((dest / "AndroidManifest.xml").is_file())
            self.assertTrue((dest / "res/values/strings.xml").is_file())
            self.assertFalse((dest / "jni").exists())
            self.assertFalse((dest / "proguard.txt").exists())
            self.assertEqual((dest / ".sha256").read_text(encoding="utf-8").strip(), sha)

            evil = make_zip_bytes({"res/../../escape.txt": b"boom"})
            with self.assertRaises(MOD.GateError):
                MOD.extract_pruned_aar(evil, root / "aar" / "evil", "b" * 64)

    def test_fetch_verify_sha_cache_and_prune(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo_dir = root / "repo"
            jar_bytes = b"PK\x03\x04fake-jar"
            jar_sha = hashlib.sha256(jar_bytes).hexdigest()
            aar_bytes = make_zip_bytes(
                {
                    "classes.jar": b"PK\x03\x04inner",
                    "AndroidManifest.xml": b'<manifest package="com.example.lib"/>',
                    "jni/arm64-v8a/libbig.so": b"SO_DATA",
                }
            )
            aar_sha = hashlib.sha256(aar_bytes).hexdigest()

            jar_rel = MOD.artifact_path("com.example:foo:1.0.0", "jar")
            aar_rel = MOD.artifact_path("com.example:bar:2.0.0:release", "aar")
            (repo_dir / jar_rel).parent.mkdir(parents=True, exist_ok=True)
            (repo_dir / jar_rel).write_bytes(jar_bytes)
            (repo_dir / aar_rel).parent.mkdir(parents=True, exist_ok=True)
            (repo_dir / aar_rel).write_bytes(aar_bytes)

            class QuietHandler(http.server.SimpleHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            handler = functools.partial(QuietHandler, directory=str(repo_dir))
            with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
                port = httpd.server_address[1]
                thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                thread.start()
                try:
                    cache_dir = root / "cache"
                    (cache_dir / "jar").mkdir(parents=True, exist_ok=True)
                    stale_jar = cache_dir / "jar" / ("f" * 24 + ".jar")
                    stale_jar.write_bytes(b"stale")
                    (cache_dir / "aar" / ("e" * 24)).mkdir(parents=True, exist_ok=True)

                    deps = [
                        ("com.example:foo:1.0.0", "jar", jar_sha),
                        ("com.example:bar:2.0.0:release", "aar", aar_sha),
                        ("org.jetbrains.kotlin:kotlin-bom:1.8.0", "none", ""),
                    ]
                    url = f"http://127.0.0.1:{port}"
                    resolved, dl = MOD.ensure_all_dependencies(
                        deps, cache_dir, (url,), offline=False, prune_cache=True
                    )
                    self.assertEqual(dl, 2)
                    self.assertEqual(len(resolved), 2)
                    self.assertFalse(stale_jar.exists())
                    self.assertFalse((cache_dir / "aar" / ("e" * 24)).exists())

                    resolved2, dl2 = MOD.ensure_all_dependencies(
                        deps, cache_dir, (url,), offline=True, prune_cache=False
                    )
                    self.assertEqual(dl2, 0)
                    self.assertEqual(resolved2, resolved)

                    bad_deps = [("com.example:foo:1.0.0", "jar", "0" * 64)]
                    with self.assertRaises(MOD.GateError):
                        MOD.ensure_all_dependencies(
                            bad_deps, cache_dir, (url,), offline=False, prune_cache=False
                        )
                finally:
                    httpd.shutdown()

    def test_real_android_pion_stage_only_ts_pion_dual_and_fail_closed(self) -> None:
        """Exercises real `android-pion.sh` with `ANDROID_PION_STAGE_ONLY=1` (no NDK required)."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lock = (
                f"androidx.webkit:webkit:1.12.1 aar {'a' * 64}\n"
                f"com.facebook.soloader:nativeloader:0.10.5 jar {'b' * 64}\n"
            )
            app_dir, invar_dir = make_mini_app_and_invar(root, lock)

            # STILLFAIL_CORE=ts stage
            out_ts = root / "stage-ts"
            cfg_ts = MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, out_ts, "ts", "beta")
            self.assertEqual(cfg_ts["namespace"], "dev.invar")
            ts_core = (out_ts / "java/dev/mbui/CoreHost.java").read_text(encoding="utf-8")
            self.assertIn("import dev.invar.*;", ts_core)
            self.assertIn('System.loadLibrary("invar_android");', ts_core)
            self.assertIn("NativeLoader.init", ts_core)
            ts_man = (out_ts / "AndroidManifest.xml").read_text(encoding="utf-8")
            self.assertIn('android:name="dev.mbui.StillfailApp"', ts_man)
            self.assertIn('android:name="dev.invar.MainActivity"', ts_man)
            self.assertIn('<activity-alias android:name="dev.mbui.MainActivity"', ts_man)
            self.assertIn('android:name="dev.invar.env"', ts_man)

            # STILLFAIL_CORE=pion stage strips Facebook from CoreHost, proguard, and staged apk.lock
            out_pion = root / "stage-pion"
            cfg_pion = MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, out_pion, "pion", "beta")
            pion_core = (out_pion / "java/dev/mbui/CoreHost.java").read_text(encoding="utf-8")
            self.assertNotIn("NativeLoader", pion_core)
            self.assertNotIn('loadLibrary("fbjni")', pion_core)
            self.assertIn("static native boolean startAlone(String cloud, boolean beta);", pion_core)
            pion_lock = (out_pion / cfg_pion["lock"]).read_text(encoding="utf-8")
            self.assertNotIn("com.facebook.", pion_lock)
            self.assertIn("androidx.webkit", pion_lock)

            # STILLFAIL_CORE=dual stages what ts does, byte for byte (Hermes's Java, fbjni, Facebook's deps kept)
            out_dual = root / "stage-dual"
            cfg_dual = MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, out_dual, "dual", "beta")
            dual_core = (out_dual / "java/dev/mbui/CoreHost.java").read_text(encoding="utf-8")
            self.assertEqual(dual_core, ts_core)
            self.assertIn("NativeLoader.init", dual_core)
            self.assertIn("com.facebook.", (out_dual / cfg_dual["lock"]).read_text(encoding="utf-8"))
            self.assertIn("STILLFAIL_CORE=dual", cfg_dual["//"])
            MOD.check_dual_like_ts(out_ts, cfg_ts, out_dual, cfg_dual)
            # (one that differs from ts's is refused)
            (out_dual / "java/dev/mbui/CoreHost.java").write_text(dual_core + "// drift\n", encoding="utf-8")
            with self.assertRaises(MOD.GateError):
                MOD.check_dual_like_ts(out_ts, cfg_ts, out_dual, cfg_dual)
            # (an unknown core is refused by android-pion.sh itself)
            with self.assertRaises(MOD.GateError):
                MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, root / "stage-bad-core", "hermes", "beta")

            # Delta.java mismatch must fail closed in real android-pion.sh
            (app_dir / "android/delta/dev/mbui/Delta.java").write_text(
                "package dev.mbui;\npublic class Delta { int x; }\n", encoding="utf-8"
            )
            with self.assertRaises(MOD.GateError):
                MOD.stage_via_android_pion(STAGE_SCRIPT, app_dir, invar_dir, root / "stage-bad-delta", "ts", "beta")

    def test_finalize_manifest_placeholders_activity_alias_and_merged_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            man = (
                '<?xml version="1.0" encoding="utf-8"?>\n'
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n'
                '    <application android:name="dev.mbui.StillfailApp" android:label="${appLabel}">\n'
                '        <activity-alias android:name=".LegacyAlias" android:targetActivity="dev.invar.MainActivity" />\n'
                '    </application>\n'
                '</manifest>\n'
            )
            bad_aar = root / "bad_aar"
            bad_aar.mkdir()
            (bad_aar / "AndroidManifest.xml").write_text(
                '<manifest package="com.unmerged"><application><service android:name=".Sneaky"/></application></manifest>',
                encoding="utf-8",
            )
            variant = {"placeholders": {"appLabel": "Test"}, "debuggable": True}
            with self.assertRaises(MOD.GateError):
                MOD.finalize_manifest(
                    man, {"namespace": "dev.invar", "merged": ["androidx.core:core:"]}, variant, "fail.still.dev",
                    [("com.unmerged:lib:1.0", bad_aar)],
                )

            final = MOD.finalize_manifest(
                man, {"namespace": "dev.invar", "merged": ["com.unmerged:"]}, variant, "fail.still.dev",
                [("com.unmerged:lib:1.0", bad_aar)],
            )
            self.assertIn('package="fail.still.dev"', final)
            self.assertIn('android:name="dev.invar.LegacyAlias"', final)
            self.assertIn('android:debuggable="true"', final)
            self.assertNotIn("xmlns:tools", final)

    def test_parse_host_from_real_pion_lock(self) -> None:
        lock = SCRIPT_DIR.parent / "pion.lock"
        loc = MOD.parse_host_from_pion_lock(lock)
        self.assertIsNotNone(loc)
        rev, subdir = loc
        self.assertRegex(rev, r"^[0-9a-f]{40}$")
        self.assertIn("host", subdir)

    def test_end_to_end_aapt2_javac_positive_and_missing_dep_negative(self) -> None:
        """When Android SDK + javac are present (enforced on Linux CI), verify real android-pion.sh
        + aapt2 + javac passes for both ts and pion on variant=beta and fails when androidx.webkit is dropped."""
        try:
            _android_jar, _aapt2_bin, javac_bin = MOD.find_sdk_tools(None, "36")
        except MOD.GateError:
            if os.environ.get("CI") == "true" and sys.platform == "linux":
                raise
            self.skipTest("Android compileSdk 36 + aapt2 + javac not installed on this host")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dep_src = root / "dep-src"
            (dep_src / "androidx/webkit").mkdir(parents=True)
            (dep_src / "androidx/webkit/WebViewCompat.java").write_text(
                "package androidx.webkit;\npublic class WebViewCompat { public static void ping() {} }\n",
                encoding="utf-8",
            )
            (dep_src / "com/facebook/soloader/nativeloader").mkdir(parents=True)
            (dep_src / "com/facebook/soloader/nativeloader/NativeLoader.java").write_text(
                "package com.facebook.soloader.nativeloader;\n"
                "public class NativeLoader {\n"
                "  public static boolean isInitialized() { return true; }\n"
                "  public static void init(Object d) {}\n"
                "}\n",
                encoding="utf-8",
            )
            (dep_src / "com/facebook/soloader/nativeloader/SystemDelegate.java").write_text(
                "package com.facebook.soloader.nativeloader;\npublic class SystemDelegate {}\n",
                encoding="utf-8",
            )

            def compile_to_jar(srcs: list[Path], out_jar: Path) -> bytes:
                cls_dir = root / f"cls-{out_jar.stem}"
                cls_dir.mkdir(parents=True, exist_ok=True)
                subprocess.run(
                    [str(javac_bin), "-source", "17", "-target", "17", "-d", str(cls_dir), *(str(s) for s in srcs)],
                    check=True,
                    capture_output=True,
                )
                entries: dict[str, bytes] = {}
                for cf in sorted(cls_dir.rglob("*.class")):
                    entries[str(cf.relative_to(cls_dir))] = cf.read_bytes()
                data = make_zip_bytes(entries)
                out_jar.write_bytes(data)
                return data

            webkit_jar = compile_to_jar([dep_src / "androidx/webkit/WebViewCompat.java"], root / "webkit.jar")
            fb_jar = compile_to_jar(
                [
                    dep_src / "com/facebook/soloader/nativeloader/NativeLoader.java",
                    dep_src / "com/facebook/soloader/nativeloader/SystemDelegate.java",
                ],
                root / "fb.jar",
            )
            webkit_aar = make_zip_bytes(
                {
                    "classes.jar": webkit_jar,
                    "AndroidManifest.xml": b'<manifest package="androidx.webkit"/>',
                    "jni/arm64-v8a/libunused.so": b"UNUSED",
                }
            )
            webkit_sha = hashlib.sha256(webkit_aar).hexdigest()
            fb_sha = hashlib.sha256(fb_jar).hexdigest()

            repo_dir = root / "repo"
            for coord, ext, payload in (
                ("androidx.webkit:webkit:1.12.1", "aar", webkit_aar),
                ("com.facebook.soloader:nativeloader:0.10.5", "jar", fb_jar),
            ):
                p = repo_dir / MOD.artifact_path(coord, ext)
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(payload)

            lock_full = (
                f"androidx.webkit:webkit:1.12.1 aar {webkit_sha}\n"
                f"com.facebook.soloader:nativeloader:0.10.5 jar {fb_sha}\n"
            )
            app_dir, invar_dir = make_mini_app_and_invar(root, lock_full)
            lock_file = app_dir / "android/apk.lock"

            class QuietHandler(http.server.SimpleHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            handler = functools.partial(QuietHandler, directory=str(repo_dir))
            with socketserver.TCPServer(("127.0.0.1", 0), handler) as httpd:
                port = httpd.server_address[1]
                thread = threading.Thread(target=httpd.serve_forever, daemon=True)
                thread.start()
                try:
                    cache_dir = root / "cache"
                    repo_url = f"http://127.0.0.1:{port}"
                    rc = MOD.main(
                        [
                            "--app-dir", str(app_dir),
                            "--invar-dir", str(invar_dir),
                            "--cache-dir", str(cache_dir),
                            "--repo-url", repo_url,
                            "--core", "all",
                            "--variant", "beta",
                        ]
                    )
                    self.assertEqual(rc, 0)

                    # Negative proof: drop androidx.webkit from apk.lock -> javac must fail!
                    lock_file.write_text(
                        f"com.facebook.soloader:nativeloader:0.10.5 jar {fb_sha}\n",
                        encoding="utf-8",
                    )
                    with self.assertRaises(MOD.GateError) as ctx:
                        MOD.run_gate(
                            MOD.argparse.Namespace(
                                app_dir=str(app_dir),
                                invar_dir=str(invar_dir),
                                cache_dir=str(cache_dir),
                                work_dir=None,
                                sdk_dir=None,
                                core="ts",
                                variant="beta",
                                offline=True,
                                prune_cache=False,
                                repo_url=[repo_url],
                            )
                        )
                    self.assertIn("androidx.webkit", str(ctx.exception))
                finally:
                    httpd.shutdown()


if __name__ == "__main__":
    unittest.main()
