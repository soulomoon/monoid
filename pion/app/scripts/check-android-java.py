#!/usr/bin/env python3
"""Lightweight Android Java + manifest + resource + apk.lock compile gate.

Verifies on Linux/macOS (with zero MoonBit, zero Gradle, and zero DEX/R8/APK packing)
that the pure-Pion Android app's Java layer compiles cleanly against `pion/app`'s pinned
`AFK-surf/invar` checkout and `pion/app/android/apk.lock`, in `STILLFAIL_CORE=ts`
(Hermes), `STILLFAIL_CORE=pion` (zero-Hermes) and `STILLFAIL_CORE=dual` (both cores, the Android release) modes:

1. Resolves the pinned `invar` checkout from `pion/app/pion.lock` in `PION_CACHE_DIR`
   (falling back to `$PIONC fetch pion/app`).
2. Runs `pion/app/scripts/android-pion.sh` with `ANDROID_PION_STAGE_ONLY=1` so the PR
   gate executes the exact same single-source Java, `Delta.java` parity, `CoreHost.java`
   pion stripping, `proguard-rules.pro`, `AndroidManifest.xml`, `apk.json`, and `apk.lock`
   staging logic as production Android APK builds.
3. Fetches and SHA-256-verifies every `jar`/`aar` dependency from the staged `apk.lock`
   into a pruned content-addressed cache (`classes.jar`, `libs/*.jar`, `AndroidManifest.xml`,
   and `res/` only — omitting `jni/*.so` so the CI cache stays ~15-20 MB).
4. Fills manifest placeholders, validates AAR manifests against `apk.json["merged"]`,
   runs `aapt2 compile` + `aapt2 link --java` (default `beta` variant, exercising
   `app/src/beta/res`), and runs `javac -source 17 -target 17` for `ts` and `pion`; `dual` stages the very Java,
   rules, manifest and dependencies `ts` does (the app's Hermes side kept whole beside the Pion core), which is held
   to `ts`'s staging byte for byte instead of compiled again.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

DEFAULT_REPOS = (
    "https://dl.google.com/dl/android/maven2",
    "https://repo1.maven.org/maven2",
)
USER_AGENT = "mbui-apk/1"
HTTP_TIMEOUT_S = 30
HTTP_RETRIES = 3


class GateError(RuntimeError):
    """Fail-closed gate error with a clear user-facing diagnostic."""


def artifact_path(coord: str, ext: str) -> str:
    parts = coord.split(":")
    if len(parts) < 3 or len(parts) > 4 or any(not p for p in parts):
        raise GateError(f"invalid Maven coordinate in apk.lock: {coord!r}")
    group_path = parts[0].replace(".", "/")
    artifact = parts[1]
    version = parts[2]
    classifier = f"-{parts[3]}" if len(parts) == 4 else ""
    return f"{group_path}/{artifact}/{version}/{artifact}-{version}{classifier}.{ext}"


def read_lock(lock_path: Path) -> list[tuple[str, str, str]]:
    if not lock_path.is_file():
        raise GateError(f"apk.lock not found: {lock_path}")
    out: list[tuple[str, str, str]] = []
    for raw in lock_path.read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        parts = line.split()
        coord = parts[0]
        ext = parts[1] if len(parts) > 1 else ""
        sha = parts[2] if len(parts) > 2 else ""
        out.append((coord, ext, sha))
    return out


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1 << 16)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _download_bytes(url: str) -> bytes | None:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    last_err: Exception | None = None
    for attempt in range(HTTP_RETRIES):
        try:
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            # Google Maven returns 403 or 404 for artifacts hosted only on Maven Central.
            if e.code in (403, 404):
                return None
            last_err = e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            last_err = e
        if attempt + 1 < HTTP_RETRIES:
            time.sleep(0.5 * (attempt + 1))
    raise GateError(f"failed to fetch {url}: {last_err}")


def fetch_artifact_bytes(coord: str, ext: str, repos: tuple[str, ...]) -> bytes:
    rel = artifact_path(coord, ext)
    for repo in repos:
        url = f"{repo.rstrip('/')}/{rel}"
        data = _download_bytes(url)
        if data is not None:
            return data
    raise GateError(f"{coord}.{ext}: not found in any Maven repository ({', '.join(repos)})")


def _safe_zip_member(dest_root: Path, member_name: str) -> Path:
    if member_name.startswith("/") or member_name.startswith("\\"):
        raise GateError(f"unsafe absolute path in archive: {member_name!r}")
    norm = Path(member_name)
    if ".." in norm.parts:
        raise GateError(f"unsafe path traversal in archive: {member_name!r}")
    target = (dest_root / norm).resolve()
    root_resolved = dest_root.resolve()
    if target != root_resolved and root_resolved not in target.parents:
        raise GateError(f"archive member escapes target dir: {member_name!r}")
    return target


def extract_pruned_aar(aar_bytes: bytes, dest_dir: Path, expected_sha: str) -> None:
    """Extract only classes.jar, libs/*.jar, AndroidManifest.xml, and res/** from an AAR."""
    dest_dir.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix=f".{dest_dir.name}.tmp.", dir=dest_dir.parent))
    try:
        tmp_aar = tmp_dir / "_raw.aar"
        tmp_aar.write_bytes(aar_bytes)
        with zipfile.ZipFile(tmp_aar, "r") as zf:
            for info in zf.infolist():
                name = info.filename
                if info.is_dir():
                    continue
                keep = (
                    name == "classes.jar"
                    or name == "AndroidManifest.xml"
                    or (name.startswith("libs/") and name.endswith(".jar"))
                    or name.startswith("res/")
                )
                if not keep:
                    continue
                target = _safe_zip_member(tmp_dir, name)
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, target.open("wb") as dst:
                    shutil.copyfileobj(src, dst)
        tmp_aar.unlink()
        (tmp_dir / ".sha256").write_text(expected_sha + "\n", encoding="utf-8")
        if dest_dir.exists():
            shutil.rmtree(dest_dir)
        os.replace(tmp_dir, dest_dir)
    except BaseException:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise


def _cache_key(coord: str, sha: str) -> str:
    return sha[:24] if sha else hashlib.sha256(coord.encode("utf-8")).hexdigest()[:24]


def ensure_dependency(
    dep: tuple[str, str, str],
    cache_dir: Path,
    repos: tuple[str, ...],
    offline: bool,
) -> tuple[str, str, Path, bool]:
    """Return (coord, ext, cached_path, was_downloaded)."""
    coord, ext, sha = dep
    if not sha or not re.fullmatch(r"[0-9a-f]{64}", sha):
        raise GateError(f"{coord}.{ext}: missing or malformed 64-hex SHA-256 in apk.lock: {sha!r}")
    key = _cache_key(coord, sha)
    if ext == "jar":
        jar_dir = cache_dir / "jar"
        jar_path = jar_dir / f"{key}.jar"
        marker = jar_dir / f"{key}.sha256"
        if jar_path.is_file() and marker.is_file() and marker.read_text(encoding="utf-8").strip() == sha:
            if sha256_file(jar_path) == sha:
                return (coord, ext, jar_path, False)
        if offline:
            raise GateError(f"{coord}.{ext}: missing from offline cache {cache_dir}")
        data = fetch_artifact_bytes(coord, ext, repos)
        got_sha = sha256_bytes(data)
        if got_sha != sha:
            raise GateError(f"{coord}.{ext}: SHA-256 mismatch (expected {sha}, got {got_sha})")
        jar_dir.mkdir(parents=True, exist_ok=True)
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                prefix=f".{key}.", suffix=".jar", dir=jar_dir, delete=False
            ) as fh:
                tmp_path = Path(fh.name)
                fh.write(data)
            os.replace(tmp_path, jar_path)
            marker.write_text(sha + "\n", encoding="utf-8")
        except BaseException:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)
            raise
        return (coord, ext, jar_path, True)

    if ext == "aar":
        aar_dir = cache_dir / "aar" / key
        marker = aar_dir / ".sha256"
        # Trust `.sha256` marker on AAR cache hit: `extract_pruned_aar` verifies the full AAR SHA-256
        # before extraction and publishes the extracted directory via atomic `os.replace`.
        if aar_dir.is_dir() and marker.is_file() and marker.read_text(encoding="utf-8").strip() == sha:
            return (coord, ext, aar_dir, False)
        if offline:
            raise GateError(f"{coord}.{ext}: missing from offline cache {cache_dir}")
        data = fetch_artifact_bytes(coord, ext, repos)
        got_sha = sha256_bytes(data)
        if got_sha != sha:
            raise GateError(f"{coord}.{ext}: SHA-256 mismatch (expected {sha}, got {got_sha})")
        extract_pruned_aar(data, aar_dir, sha)
        return (coord, ext, aar_dir, True)

    raise GateError(f"{coord}: unsupported extension {ext!r} in apk.lock")


def ensure_all_dependencies(
    deps: list[tuple[str, str, str]],
    cache_dir: Path,
    repos: tuple[str, ...],
    offline: bool,
    prune_cache: bool,
) -> tuple[list[tuple[str, str, Path]], int]:
    active = [d for d in deps if d[1] and d[1] != "none"]
    results: dict[int, tuple[str, str, Path]] = {}
    downloaded = 0
    with ThreadPoolExecutor(max_workers=12) as pool:
        futs = {
            pool.submit(ensure_dependency, dep, cache_dir, repos, offline): idx
            for idx, dep in enumerate(active)
        }
        for fut in as_completed(futs):
            idx = futs[fut]
            coord, ext, path, was_dl = fut.result()
            results[idx] = (coord, ext, path)
            if was_dl:
                downloaded += 1

    ordered = [results[i] for i in range(len(active))]
    if prune_cache:
        keep_jars = {_cache_key(c, s) for c, e, s in active if e == "jar"}
        keep_aars = {_cache_key(c, s) for c, e, s in active if e == "aar"}
        jar_dir = cache_dir / "jar"
        if jar_dir.is_dir():
            for p in jar_dir.iterdir():
                stem = p.name.split(".", 1)[0]
                if stem not in keep_jars:
                    p.unlink(missing_ok=True)
        aar_root = cache_dir / "aar"
        if aar_root.is_dir():
            for p in aar_root.iterdir():
                if p.name not in keep_aars:
                    if p.is_dir():
                        shutil.rmtree(p, ignore_errors=True)
                    else:
                        p.unlink(missing_ok=True)
    return ordered, downloaded


def parse_host_from_pion_lock(lock_path: Path) -> tuple[str, str] | None:
    if not lock_path.is_file():
        return None
    name = rev = subdir = ""
    for raw in lock_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("[["):
            if name == "host" and rev:
                return (rev, subdir)
            name = rev = subdir = ""
            continue
        m = re.match(r'^(name|rev|subdir)\s*=\s*"([^"]*)"', line)
        if m:
            k, v = m.group(1), m.group(2)
            if k == "name":
                name = v
            elif k == "rev":
                rev = v
            elif k == "subdir":
                subdir = v
    if name == "host" and rev:
        return (rev, subdir)
    return None


def resolve_invar_dir(app_dir: Path, explicit: Path | None) -> Path:
    if explicit is not None:
        invar = explicit.resolve()
        if not (invar / "android/app/src/main/java/dev/invar").is_dir():
            raise GateError(f"no invar Android Java at {invar / 'android'}")
        return invar

    pion_cache = Path(os.environ.get("PION_CACHE_DIR") or (Path.home() / ".cache/pion"))
    loc = parse_host_from_pion_lock(app_dir / "pion.lock")
    if loc is not None:
        rev, _subdir = loc
        cand = pion_cache / "git/checkouts" / rev
        if (cand / "android/app/src/main/java/dev/invar").is_dir():
            return cand

    pionc = os.environ.get("PIONC") or shutil.which("pionc") or str(Path.home() / ".pion/bin/pionc")
    repo_root = app_dir.parent.parent
    proc = subprocess.run(
        [pionc, "fetch", "pion/app"],
        cwd=repo_root,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise GateError(f"pionc fetch pion/app failed ({proc.returncode}): {proc.stderr.strip()}")
    data = json.loads(proc.stdout)
    host_pkg = next((p for p in data.get("packages", []) if p.get("name") == "host"), None)
    if not host_pkg or not host_pkg.get("dir"):
        raise GateError("pionc fetch pion/app returned no 'host' package")
    invar = Path(host_pkg["dir"]).resolve().parent.parent
    if not (invar / "android/app/src/main/java/dev/invar").is_dir():
        raise GateError(f"no invar Android Java at {invar / 'android'}")
    return invar


def find_sdk_tools(sdk_override: Path | None, compile_sdk: str) -> tuple[Path, Path, Path]:
    sdk_candidates: list[Path] = []
    if sdk_override is not None:
        sdk_candidates.append(sdk_override)
    for env_name in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        val = os.environ.get(env_name)
        if val:
            sdk_candidates.append(Path(val))
    sdk_candidates.extend([
        Path.home() / "Library/Android/sdk",
        Path.home() / "Android/Sdk",
        Path("/usr/local/lib/android/sdk"),
    ])
    sdk: Path | None = None
    for cand in sdk_candidates:
        if cand.is_dir():
            sdk = cand
            break
    if sdk is None:
        raise GateError("no Android SDK found (set ANDROID_HOME or --sdk-dir)")

    android_jar = sdk / f"platforms/android-{compile_sdk}/android.jar"
    if not android_jar.is_file():
        avail = sorted(p.name for p in (sdk / "platforms").glob("android-*")) if (sdk / "platforms").is_dir() else []
        raise GateError(f"no {android_jar} (available platforms: {', '.join(avail) or 'none'})")

    bt_root = sdk / "build-tools"
    bts: list[tuple[tuple[int, ...], Path]] = []
    if bt_root.is_dir():
        for entry in bt_root.iterdir():
            if entry.is_dir() and re.fullmatch(r"\d+\.\d+\.\d+", entry.name):
                aapt2 = entry / "aapt2"
                if aapt2.is_file():
                    ver = tuple(int(x) for x in entry.name.split("."))
                    bts.append((ver, aapt2))
    if not bts:
        raise GateError(f"no build-tools/*/aapt2 in {sdk}")
    bts.sort(key=lambda item: item[0])
    aapt2_bin = bts[-1][1]

    javac_bin: Path | None = None
    java_home = os.environ.get("JAVA_HOME")
    if java_home:
        cand = Path(java_home) / "bin/javac"
        if cand.is_file() and os.access(cand, os.X_OK):
            javac_bin = cand
    if javac_bin is None:
        found = shutil.which("javac")
        if found:
            javac_bin = Path(found)
    if javac_bin is None:
        raise GateError("javac not found (set JAVA_HOME or install JDK 17+)")
    return android_jar, aapt2_bin, javac_bin


def finalize_manifest(
    man: str,
    cfg: dict,
    variant: dict,
    app_id: str,
    aar_libs: list[tuple[str, Path]],
) -> str:
    """Fill placeholders, normalize namespace, strip tools:*, and validate AAR merged manifests."""
    placeholders = dict(variant.get("placeholders") or {})
    placeholders["applicationId"] = app_id
    for k, v in placeholders.items():
        man = man.replace("${" + k + "}", str(v))
    left = re.findall(r"\$\{(\w+)\}", man)
    if left:
        raise GateError(f"manifest placeholders not given: {left}")

    ns = str(cfg.get("namespace") or "")
    if ns:
        man = re.sub(
            r'(<(?:application|activity|activity-alias|service|receiver|provider)\b[^>]*?android:name=")\.',
            rf"\g<1>{ns}.",
            man,
        )

    man = re.sub(r'\s+tools:\w+="[^"]*"', "", man)
    man = re.sub(r'\s+xmlns:tools="[^"]*"', "", man)

    merged_prefixes: list[str] = list(cfg.get("merged") or [])
    added_attrs: dict[str, str] = {}
    extra_perms: list[str] = []
    app_rx = re.compile(r"<application\b([^>]*?)(/>|>(.*?)</application>)", flags=re.DOTALL)

    for coord, lib_dir in aar_libs:
        mpath = lib_dir / "AndroidManifest.xml"
        if not mpath.is_file():
            continue
        lm = re.sub(r"<!--.*?-->", "", mpath.read_text(encoding="utf-8"), flags=re.DOTALL)
        body = re.sub(r"<\?xml[^>]*>", "", lm)
        body = re.sub(r"<manifest\b[^>]*>|</manifest>|<uses-sdk\b[^>]*/>", "", body)
        m_app = app_rx.search(body)
        rest = body.replace(m_app.group(0), "", 1) if m_app else body
        for perm in re.findall(r"<uses-permission\b[^>]*/>", rest):
            pm = re.search(r'android:name="([^"]+)"', perm)
            if pm and f'android:name="{pm.group(1)}"' not in man and perm not in extra_perms:
                extra_perms.append(perm)
            rest = rest.replace(perm, "")
        inner = (m_app.group(3) or "") if m_app else ""
        by_hand = any(coord.startswith(p) for p in merged_prefixes)
        if (rest.strip() or inner.strip()) and not by_hand:
            raise GateError(
                f"{coord}: AAR manifest adds more than <application> attributes; merge it into "
                f"AndroidManifest.xml and apk.json \"merged\" first:\n{body.strip()}"
            )
        if m_app:
            for attr, val in re.findall(r'(android:\w+)="([^"]*)"', m_app.group(1)):
                added_attrs.setdefault(attr, val)

    m_open = re.search(r"<application\b[^>]*", man)
    if not m_open:
        raise GateError("no <application> in AndroidManifest.xml")
    have = set(re.findall(r"(android:\w+)=", m_open.group(0)))
    extra = ""
    for attr in sorted(added_attrs):
        if attr not in have:
            extra += f' {attr}="{added_attrs[attr]}"'
    if "android:extractNativeLibs" not in have:
        extra += ' android:extractNativeLibs="true"'
    if variant.get("debuggable") is True and "android:debuggable" not in have:
        extra += ' android:debuggable="true"'
    man = man[: m_open.end()] + extra + man[m_open.end() :]

    m_man = re.search(r"<manifest\b[^>]*>", man)
    if m_man:
        open_tag = m_man.group(0)
        if re.search(r'\bpackage="[^"]*"', open_tag):
            updated = re.sub(r'\bpackage="[^"]*"', f'package="{app_id}"', open_tag, count=1)
        else:
            updated = f'<manifest package="{app_id}"' + open_tag[len("<manifest") :]
        man = man[: m_man.start()] + updated + man[m_man.end() :]

    if extra_perms:
        at = man.find("<application")
        if at >= 0:
            man = man[:at] + "\n    ".join(extra_perms) + "\n    " + man[at:]
    return man


def write_build_strings(cfg: dict, strings_dir: Path) -> None:
    vals = []
    for name in sorted((cfg.get("strings") or {}).keys()):
        vals.append(f'  <string name="{name}" translatable="false"></string>')
    out_dir = strings_dir / "values"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "build_strings.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n' + "\n".join(vals) + "\n</resources>\n",
        encoding="utf-8",
    )


def run_checked(cmd: list[str], what: str, env: dict[str, str] | None = None) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if proc.returncode != 0:
        detail = (proc.stdout + "\n" + proc.stderr).strip()
        raise GateError(f"{what} failed (exit {proc.returncode}):\n{detail}")


def compile_res_dirs(aapt2: Path, res_inputs: list[tuple[Path, Path]]) -> None:
    def _one(src_dir: Path, out_zip: Path) -> None:
        run_checked([str(aapt2), "compile", "--dir", str(src_dir), "-o", str(out_zip)], f"aapt2 compile {src_dir.name}")

    with ThreadPoolExecutor(max_workers=min(8, max(1, len(res_inputs)))) as pool:
        futs = [pool.submit(_one, src, out) for src, out in res_inputs]
        for fut in as_completed(futs):
            fut.result()


def collect_classpath_jars(
    deps: list[tuple[str, str, Path]],
) -> tuple[list[Path], list[tuple[str, Path]]]:
    jars: list[Path] = []
    aars: list[tuple[str, Path]] = []
    for coord, ext, path in deps:
        if ext == "jar":
            jars.append(path)
        elif ext == "aar":
            aars.append((coord, path))
            classes_jar = path / "classes.jar"
            if classes_jar.is_file():
                jars.append(classes_jar)
            libs_dir = path / "libs"
            if libs_dir.is_dir():
                for lj in sorted(libs_dir.rglob("*.jar")):
                    if lj.is_file():
                        jars.append(lj)
    return jars, aars


def stage_via_android_pion(
    stage_script: Path,
    app_dir: Path,
    invar_dir: Path,
    out_dir: Path,
    core_mode: str,
    variant: str,
) -> dict:
    """Run `android-pion.sh` in `ANDROID_PION_STAGE_ONLY=1` mode and return its staged `apk.json`."""
    env = dict(os.environ)
    env["ANDROID_PION_STAGE_ONLY"] = "1"
    env["ANDROID_PION_APP_DIR"] = str(app_dir)
    env["ANDROID_PION_INVAR"] = str(invar_dir)
    env["ANDROID_PION_OUT"] = str(out_dir)
    env["STILLFAIL_CORE"] = core_mode
    env["VARIANT"] = variant
    run_checked(["bash", str(stage_script)], f"android-pion.sh stage (STILLFAIL_CORE={core_mode})", env=env)
    apk_json = out_dir / "apk.json"
    if not apk_json.is_file():
        raise GateError(f"android-pion.sh did not write {apk_json}")
    return json.loads(apk_json.read_text(encoding="utf-8"))


def check_dual_like_ts(ts_dir: Path, ts_cfg: dict, dual_dir: Path, dual_cfg: dict) -> None:
    """`STILLFAIL_CORE=dual` stages what `ts` does (Java, R8 rules, manifest, apk.json but its note, apk.lock)."""
    strip = lambda c: {k: v for k, v in c.items() if k != "//"}
    if strip(ts_cfg) != strip(dual_cfg):
        raise GateError("STILLFAIL_CORE=dual's staged apk.json is not ts's")
    for name in ("proguard-rules.pro", "AndroidManifest.xml"):
        if (ts_dir / name).read_bytes() != (dual_dir / name).read_bytes():
            raise GateError(f"STILLFAIL_CORE=dual's staged {name} is not ts's")
    ts_lock = (ts_dir / ts_cfg["lock"]).resolve()
    dual_lock = (dual_dir / dual_cfg["lock"]).resolve()
    if ts_lock.read_bytes() != dual_lock.read_bytes():
        raise GateError("STILLFAIL_CORE=dual's apk.lock is not ts's")
    for jdir in ts_cfg.get("java") or ():
        a, b = (ts_dir / jdir).resolve(), (dual_dir / jdir).resolve()
        fa = sorted(p.relative_to(a) for p in a.rglob("*.java"))
        fb = sorted(p.relative_to(b) for p in b.rglob("*.java"))
        if fa != fb:
            raise GateError(f"STILLFAIL_CORE=dual stages other Java files than ts in {jdir}")
        for rel in fa:
            if (a / rel).read_bytes() != (b / rel).read_bytes():
                raise GateError(f"STILLFAIL_CORE=dual's staged {jdir}/{rel} is not ts's")


def run_gate(args: argparse.Namespace) -> None:
    t0 = time.monotonic()
    app_dir = Path(args.app_dir).resolve()
    stage_script = Path(__file__).resolve().parent / "android-pion.sh"
    if not stage_script.is_file():
        raise GateError(f"android-pion.sh not found: {stage_script}")

    invar_dir = resolve_invar_dir(app_dir, Path(args.invar_dir) if args.invar_dir else None)
    cache_dir = Path(args.cache_dir).expanduser().resolve()
    repos = tuple(args.repo_url) if args.repo_url else DEFAULT_REPOS
    modes = {"all": ["ts", "pion", "dual"], "both": ["ts", "pion"]}.get(args.core, [args.core])

    work_ctx = tempfile.TemporaryDirectory(prefix="android-java-gate-") if not args.work_dir else None
    work = Path(args.work_dir).resolve() if args.work_dir else Path(work_ctx.name)
    try:
        work.mkdir(parents=True, exist_ok=True)
        # Stage all requested core modes through the single-source `android-pion.sh`.
        t_stage0 = time.monotonic()
        staged: dict[str, tuple[Path, dict, list[tuple[str, str, str]]]] = {}
        for mode in modes:
            stage_dir = work / f"stage-{mode}"
            cfg = stage_via_android_pion(stage_script, app_dir, invar_dir, stage_dir, mode, args.variant)
            lock_path = (stage_dir / cfg["lock"]).resolve()
            staged[mode] = (stage_dir, cfg, read_lock(lock_path))
        t_stage = time.monotonic() - t_stage0
        if "dual" in staged and "ts" in staged:
            check_dual_like_ts(staged["ts"][0], staged["ts"][1], staged["dual"][0], staged["dual"][1])

        # Primary config (ts when running both, else the requested mode) supplies compileSdk/variants/res.
        primary_mode = modes[0]
        primary_dir, primary_cfg, primary_lock_deps = staged[primary_mode]
        variants = primary_cfg.get("variants") or {}
        if args.variant not in variants:
            raise GateError(f"variant {args.variant!r} not in {primary_dir / 'apk.json'}")
        variant = variants[args.variant]
        app_id = (variant.get("applicationId") or primary_cfg.get("applicationId") or "") + (
            variant.get("applicationIdSuffix") or ""
        )

        android_jar, aapt2_bin, javac_bin = find_sdk_tools(
            Path(args.sdk_dir) if args.sdk_dir else None,
            str(primary_cfg["compileSdk"]),
        )

        # Resolve the union of lock dependencies across requested modes (deduplicated, preserving order).
        union_deps: list[tuple[str, str, str]] = []
        seen_deps: set[tuple[str, str, str]] = set()
        for mode in modes:
            for dep in staged[mode][2]:
                if dep not in seen_deps:
                    seen_deps.add(dep)
                    union_deps.append(dep)

        t_dep0 = time.monotonic()
        resolved_union, downloaded = ensure_all_dependencies(
            union_deps,
            cache_dir=cache_dir,
            repos=repos,
            offline=args.offline,
            prune_cache=args.prune_cache,
        )
        t_dep = time.monotonic() - t_dep0
        dep_map = {(c, e): (c, e, p) for c, e, p in resolved_union}

        # Generate R.java once via aapt2 from primary_dir's staged manifest & resources (default variant=beta).
        t_res0 = time.monotonic()
        primary_resolved = [dep_map[(c, e)] for c, e, _s in primary_lock_deps if e and e != "none"]
        _primary_jars, primary_aars = collect_classpath_jars(primary_resolved)
        raw_manifest = (primary_dir / primary_cfg["manifest"]).read_text(encoding="utf-8")
        final_manifest = finalize_manifest(raw_manifest, primary_cfg, variant, app_id, primary_aars)
        man_path = work / "AndroidManifest.xml"
        man_path.write_text(final_manifest, encoding="utf-8")

        strings_dir = work / "strings"
        write_build_strings(primary_cfg, strings_dir)

        flat_dir = work / "flat"
        flat_dir.mkdir(parents=True, exist_ok=True)
        res_jobs: list[tuple[Path, Path]] = []
        compiled_zips: list[Path] = []
        lib_packages: set[str] = set()
        for idx, (_coord, aar_dir) in enumerate(primary_aars):
            res_d = aar_dir / "res"
            if not res_d.is_dir() or not any(res_d.iterdir()):
                continue
            mpath = aar_dir / "AndroidManifest.xml"
            if mpath.is_file():
                pm = re.search(r'package="([^"]+)"', mpath.read_text(encoding="utf-8"))
                if pm:
                    lib_packages.add(pm.group(1))
            out_z = flat_dir / f"aar-{idx}.zip"
            res_jobs.append((res_d, out_z))
            compiled_zips.append(out_z)

        app_res_dirs = [
            (primary_dir / r).resolve()
            for r in (*(primary_cfg.get("res") or ()), *(variant.get("res") or ()))
        ]
        app_res_dirs.append(strings_dir)
        for idx, rd in enumerate(app_res_dirs):
            if rd.is_dir() and any(rd.iterdir()):
                out_z = flat_dir / f"app-{idx}.zip"
                res_jobs.append((rd, out_z))
                compiled_zips.append(out_z)

        compile_res_dirs(aapt2_bin, res_jobs)

        gen_dir = work / "gen"
        gen_dir.mkdir(parents=True, exist_ok=True)
        ap_path = work / "res.ap_"
        link_cmd = [
            str(aapt2_bin),
            "link",
            "-I",
            str(android_jar),
            "--manifest",
            str(man_path),
            "-o",
            str(ap_path),
            "--java",
            str(gen_dir),
            "--min-sdk-version",
            str(primary_cfg["minSdk"]),
            "--target-sdk-version",
            str(primary_cfg["targetSdk"]),
            "--version-code",
            "1",
            "--version-name",
            "0.1.1",
            "--custom-package",
            str(primary_cfg["namespace"]),
            "--auto-add-overlay",
            "--no-version-vectors",
        ]
        if lib_packages:
            link_cmd.extend(["--extra-packages", ":".join(sorted(lib_packages))])
        for z in compiled_zips:
            link_cmd.extend(["-R", str(z)])
        run_checked(link_cmd, "aapt2 link")
        t_res = time.monotonic() - t_res0

        gen_java = sorted(gen_dir.rglob("*.java"))
        mode_times: list[str] = []
        total_srcs = 0
        for mode in modes:
            if mode == "dual" and "ts" in staged:
                # (held to ts's staging above: the same sources compile the same)
                mode_times.append("dual:=ts")
                continue
            t_m0 = time.monotonic()
            stage_dir, cfg, lock_deps = staged[mode]
            mode_resolved = [dep_map[(c, e)] for c, e, _s in lock_deps if e and e != "none"]
            jars, _aars = collect_classpath_jars(mode_resolved)
            java_srcs: list[Path] = []
            for jdir in cfg.get("java") or ():
                java_srcs.extend(sorted((stage_dir / jdir).resolve().rglob("*.java")))
            all_srcs = java_srcs + gen_java
            total_srcs = len(all_srcs)
            srcs_argfile = work / f"srcs-{mode}.txt"
            srcs_argfile.write_text("\n".join(str(p) for p in all_srcs) + "\n", encoding="utf-8")
            classes_dir = work / f"classes-{mode}"
            if classes_dir.exists():
                shutil.rmtree(classes_dir)
            classes_dir.mkdir(parents=True, exist_ok=True)
            cp = os.pathsep.join([str(android_jar), *(str(j) for j in jars)])
            run_checked(
                [
                    str(javac_bin),
                    "-nowarn",
                    "-encoding",
                    "UTF-8",
                    "-source",
                    "17",
                    "-target",
                    "17",
                    "-Xlint:-options",
                    "-cp",
                    cp,
                    "-d",
                    str(classes_dir),
                    f"@{srcs_argfile}",
                ],
                f"javac (STILLFAIL_CORE={mode})",
            )
            mode_times.append(f"{mode}:{time.monotonic() - t_m0:.1f}s/{len(jars)}jars")

        elapsed = time.monotonic() - t0
        print(
            f"OK: Android Java compile gate passed (variant={args.variant}, {total_srcs} sources, "
            f"{len(resolved_union)} lock deps [{downloaded} downloaded], stage {t_stage:.1f}s, "
            f"deps {t_dep:.1f}s, aapt2 {t_res:.1f}s, javac {', '.join(mode_times)}, total {elapsed:.1f}s)"
        )
    finally:
        if work_ctx is not None:
            work_ctx.cleanup()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Lightweight Android Java + apk.lock compile gate")
    default_app = Path(__file__).resolve().parent.parent
    ap.add_argument("--app-dir", default=str(default_app), help="Path to pion/app")
    ap.add_argument("--invar-dir", default=None, help="Explicit path to invar checkout")
    ap.add_argument(
        "--cache-dir",
        default=os.environ.get("ANDROID_JAVA_CACHE") or str(Path.home() / ".cache/stillfail-android-java-gate"),
        help="Pruned Maven/AAR cache directory",
    )
    ap.add_argument("--work-dir", default=None, help="Optional scratch directory (default: temp dir)")
    ap.add_argument("--sdk-dir", default=None, help="Android SDK root (default: ANDROID_HOME)")
    ap.add_argument("--core", choices=("all", "both", "ts", "pion", "dual"), default="all")
    ap.add_argument("--variant", default="beta")
    ap.add_argument("--offline", action="store_true", help="Fail instead of downloading missing deps")
    ap.add_argument("--prune-cache", action="store_true", help="Remove cache entries not in current apk.lock")
    ap.add_argument("--repo-url", action="append", default=[], help="Override Maven repository URL (repeatable)")
    args = ap.parse_args(argv)
    try:
        run_gate(args)
        return 0
    except GateError as e:
        print(f"check-android-java.py: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
