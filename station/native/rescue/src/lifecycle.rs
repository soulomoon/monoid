//! Lifecycle state, 60-second stability-window auto-rollback, and Ed25519-verified
//! slow-channel `rescue.json` self-upgrades for `stillfail-rescue`.
//!
//! Layout under `<data>/rescue/` (completely isolated from `<data>/app/`):
//! - `bin/current/stillfail-rescue(.exe)`: active binary run by the OS service
//! - `bin/prev/stillfail-rescue(.exe)`: previous verified binary for auto-rollback
//! - `VERSION`: active version string (e.g. `0.1.12115` or Cargo pkg version)
//! - `state.json`: stability window & boot counter state (`0600`)

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signature, VerifyingKey};
use ml_dsa::{
    EncodedVerifyingKey as MlDsaEncodedVerifyingKey, MlDsa87, Signature as MlDsaSignature,
    Verifier as MlDsaVerifier, VerifyingKey as MlDsaVerifyingKey,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::identity::{ensure_rescue_dir, rescue_dir, write_atomic_private};
use crate::spawn_gate;

/// Duration a newly upgraded binary must stay alive before being marked stable.
pub const STABILITY_WINDOW_SECS: u64 = 60;

/// Number of consecutive short boots (< 60 s) of a pending upgrade before rolling back to `prev`.
pub const MAX_SHORT_BOOTS_BEFORE_ROLLBACK: u32 = 2;

/// Production release signing public keys (raw Ed25519 32-byte keys, base64),
/// mirrored verbatim from `shared/release-keys.ts`.
pub const RELEASE_KEYS: &[&str] = &[
    // release-1 (id 3c2d0f7ad7f9eca2)
    "vJeYSXYJW04ANrn49w+I7nzS/8NFsh1MKwRCiJ8PVPI=",
    // recovery (id d3353d225efaaecd)
    "pvYJzkDfZGPRIPSLQ0jQDTXwhkwfbMsUtXxdVavugxc=",
];

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stable_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_version: Option<String>,
    #[serde(default)]
    pub consecutive_short_boots: u32,
    #[serde(default)]
    pub last_boot_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_stable_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_rollback_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BootDecision {
    Continue,
    RolledBack {
        restored_bin: PathBuf,
        from_version: String,
        to_version: Option<String>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RescueBuildEntry {
    pub file: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedRescueRelease {
    pub kind: String,
    pub version: String,
    pub build: u64,
    #[serde(default)]
    pub commit: String,
    pub builds: HashMap<String, RescueBuildEntry>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeOutcome {
    pub upgraded: bool,
    pub from_version: String,
    pub to_version: String,
    pub build: u64,
    pub sha256: String,
    pub bytes: usize,
    pub restart_scheduled: bool,
}

pub fn binary_filename() -> &'static str {
    if cfg!(windows) {
        "stillfail-rescue.exe"
    } else {
        "stillfail-rescue"
    }
}

pub fn current_platform_key() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        ("windows", "x86_64") => Some("win32-x64"),
        ("windows", "aarch64") => Some("win32-arm64"),
        _ => None,
    }
}

pub fn current_bin_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("bin").join("current").join(binary_filename())
}

pub fn prev_bin_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("bin").join("prev").join(binary_filename())
}

pub fn version_file_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("VERSION")
}

pub fn prev_version_file_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("bin").join("prev").join("VERSION")
}

pub fn state_file_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("state.json")
}

pub fn read_installed_version(data: &Path, fallback: &str) -> String {
    fs::read_to_string(version_file_path(data))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

pub fn parse_build_number(version: &str) -> Option<u64> {
    let mut parts = version.trim().split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let build = parts.next()?;
    if parts.next().is_some() || major != "0" || minor.is_empty() || !minor.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    build.parse::<u64>().ok().filter(|&n| n > 0)
}

pub fn load_state(data: &Path) -> LifecycleState {
    let path = state_file_path(data);
    let Ok(meta) = fs::symlink_metadata(&path) else {
        return LifecycleState::default();
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 256 * 1024 {
        return LifecycleState::default();
    }
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<LifecycleState>(&raw).ok())
        .unwrap_or_default()
}

pub fn save_state(data: &Path, state: &LifecycleState) -> std::io::Result<()> {
    ensure_rescue_dir(data)?;
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let mut out = bytes;
    out.push(b'\n');
    write_atomic_private(&state_file_path(data), &out)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub const MLDSA87_PUBLIC_KEY_BYTES: usize = 2592;
pub const MLDSA87_SIGNATURE_BYTES: usize = 4627;
pub const MAX_RELEASE_SIGNATURES: usize = 16;

#[derive(Clone, Debug, Default)]
pub struct TrustedKeys {
    pub ed25519: HashMap<String, [u8; 32]>,
    pub mldsa87: HashMap<String, Vec<u8>>,
}

pub fn key_id(raw_pubkey: &[u8]) -> String {
    sha256_hex(raw_pubkey)[..16].to_string()
}

pub fn trusted_keys(extra_env: Option<&str>) -> TrustedKeys {
    let mut keys = TrustedKeys::default();
    let mut add_key = |raw_entry: &str| {
        let trimmed = raw_entry.trim();
        if trimmed.is_empty() || trimmed.starts_with("__") {
            return;
        }
        let (alg, b64) = match trimmed.split_once(':') {
            Some(("ml-dsa-87", rest)) => ("ml-dsa-87", rest),
            Some(("ed25519", rest)) => ("ed25519", rest),
            Some(_) => return,
            None => ("ed25519", trimmed),
        };
        let Ok(bytes) = B64.decode(b64) else {
            return;
        };
        if alg == "ml-dsa-87" {
            if bytes.len() == MLDSA87_PUBLIC_KEY_BYTES {
                keys.mldsa87.insert(key_id(&bytes), bytes);
            }
        } else if let Ok(arr) = <[u8; 32]>::try_from(bytes.as_slice()) {
            keys.ed25519.insert(key_id(&arr), arr);
        }
    };
    for k in RELEASE_KEYS {
        add_key(k);
    }
    if let Some(extra) = extra_env {
        for k in extra.split(',') {
            add_key(k);
        }
    }
    keys
}

pub fn trusted_keys_from_env() -> TrustedKeys {
    let extra = std::env::var("STILLFAIL_RELEASE_KEYS").ok();
    trusted_keys(extra.as_deref())
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn verify_mldsa87_raw(pub_bytes: &[u8], words: &[u8], sig_bytes: &[u8]) -> Result<(), String> {
    let mut enc = MlDsaEncodedVerifyingKey::<MlDsa87>::default();
    if pub_bytes.len() != enc.as_slice().len() {
        return Err("invalid trusted ML-DSA-87 public key".to_string());
    }
    enc.as_mut_slice().copy_from_slice(pub_bytes);
    let vk = MlDsaVerifyingKey::<MlDsa87>::decode(&enc);
    let sig = MlDsaSignature::<MlDsa87>::try_from(sig_bytes)
        .map_err(|_| "rescue release ML-DSA-87 signature is malformed".to_string())?;
    vk.verify(words, &sig)
        .map_err(|_| "rescue release ML-DSA-87 signature verification failed".to_string())
}

/// Verifies a signed `rescue.json` manifest (matching `shared/release-signed.ts`).
/// Supports legacy Ed25519 fields (`key`/`signature`) and algorithm-tagged `signatures` (`ed25519` / `ml-dsa-87`),
/// enforcing every algorithm present in `trusted`.
pub fn verify_rescue_manifest(
    feed: &Value,
    trusted: &TrustedKeys,
) -> Result<VerifiedRescueRelease, String> {
    let release_b64 = feed
        .get("release")
        .and_then(Value::as_str)
        .ok_or_else(|| "rescue release manifest is not signed".to_string())?;

    let mut candidates: Vec<(&str, &str, &str)> = Vec::new();
    let has_sig = feed.get("signature").is_some();
    let has_key = feed.get("key").is_some();
    if has_sig || has_key {
        let sig_b64 = feed
            .get("signature")
            .and_then(Value::as_str)
            .ok_or_else(|| "rescue release manifest is missing signature".to_string())?;
        let key_name = feed
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| "rescue release manifest is missing key id".to_string())?;
        candidates.push(("ed25519", key_name, sig_b64));
    }
    if let Some(sigs_val) = feed.get("signatures") {
        let arr = sigs_val
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= MAX_RELEASE_SIGNATURES)
            .ok_or_else(|| "rescue release signatures list is malformed".to_string())?;
        for item in arr {
            let alg = item
                .get("alg")
                .and_then(Value::as_str)
                .ok_or_else(|| "rescue release signatures entry missing alg".to_string())?;
            let key_name = item
                .get("key")
                .and_then(Value::as_str)
                .ok_or_else(|| "rescue release signatures entry missing key".to_string())?;
            let sig_b64 = item
                .get("sig")
                .and_then(Value::as_str)
                .ok_or_else(|| "rescue release signatures entry missing sig".to_string())?;
            candidates.push((alg, key_name, sig_b64));
        }
    }
    if candidates.is_empty() {
        return Err("rescue release manifest is not signed".to_string());
    }

    let words_bytes = B64
        .decode(release_b64)
        .map_err(|_| "rescue release payload is not valid base64".to_string())?;

    let mut matched_any = false;
    let mut verified_ed25519 = false;
    let mut verified_mldsa87 = false;

    for &(alg, key_name, sig_b64) in &candidates {
        match alg {
            "ed25519" => {
                let sig_bytes = B64
                    .decode(sig_b64)
                    .map_err(|_| "rescue release signature is not valid base64".to_string())?;
                let sig_arr: [u8; 64] = sig_bytes
                    .try_into()
                    .map_err(|_| "rescue release signature must be 64 bytes".to_string())?;
                let Some(pub_bytes) = trusted.ed25519.get(key_name) else {
                    continue;
                };
                matched_any = true;
                let vk = VerifyingKey::from_bytes(pub_bytes)
                    .map_err(|_| "invalid trusted Ed25519 public key".to_string())?;
                let sig = Signature::from_bytes(&sig_arr);
                vk.verify_strict(&words_bytes, &sig)
                    .map_err(|_| "rescue release signature verification failed".to_string())?;
                verified_ed25519 = true;
            }
            "ml-dsa-87" => {
                let sig_bytes = B64
                    .decode(sig_b64)
                    .map_err(|_| "rescue release ML-DSA-87 signature is not valid base64".to_string())?;
                if sig_bytes.len() != MLDSA87_SIGNATURE_BYTES {
                    return Err("rescue release ML-DSA-87 signature must be 4627 bytes".to_string());
                }
                let Some(pub_bytes) = trusted.mldsa87.get(key_name) else {
                    continue;
                };
                matched_any = true;
                verify_mldsa87_raw(pub_bytes, &words_bytes, &sig_bytes)?;
                verified_mldsa87 = true;
            }
            _ => continue,
        }
    }

    if !matched_any {
        let desc = feed
            .get("key")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                candidates
                    .iter()
                    .map(|(a, k, _)| format!("{a}:{k}"))
                    .collect::<Vec<_>>()
                    .join(",")
            });
        return Err(format!("rescue release signed by untrusted key ({desc})"));
    }
    if !trusted.ed25519.is_empty() && !verified_ed25519 {
        return Err("rescue release is missing a required Ed25519 signature".to_string());
    }
    if !trusted.mldsa87.is_empty() && !verified_mldsa87 {
        return Err("rescue release is missing a required ML-DSA-87 signature".to_string());
    }

    let release: VerifiedRescueRelease = serde_json::from_slice(&words_bytes)
        .map_err(|e| format!("rescue release words are not valid JSON: {e}"))?;
    if release.kind != "stillfail-rescue-release" {
        return Err(format!("unexpected rescue release kind: {}", release.kind));
    }
    if release.build == 0 {
        return Err("rescue release build must be positive".to_string());
    }
    let expected_suffix = format!(".{}", release.build);
    if !release.version.starts_with("0.")
        || !release.version.ends_with(&expected_suffix)
        || parse_build_number(&release.version) != Some(release.build)
    {
        return Err(format!(
            "rescue release version {} does not match build {}",
            release.version, release.build
        ));
    }
    if let Some(feed_ver) = feed.get("version").and_then(Value::as_str) {
        if feed_ver != release.version {
            return Err("rescue feed version does not match signed version".to_string());
        }
    }
    if release.builds.is_empty() {
        return Err("rescue release contains no platform builds".to_string());
    }
    for (plat, entry) in &release.builds {
        if entry.file.is_empty() || entry.file.contains("..") || !is_valid_sha256_hex(&entry.sha256) || entry.size == 0 {
            return Err(format!("rescue release build entry for {plat} is malformed"));
        }
    }
    Ok(release)
}

/// Runs `<bin> --self-check` with a bounded 5-second timeout.
pub fn run_self_check(bin: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(bin).map_err(|e| format!("stat {}: {e}", bin.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!("{} is not a regular file", bin.display()));
    }
    let mut cmd = StdCommand::new(bin);
    cmd.arg("--self-check")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    // A binary from before rescue was a GUI program is a console one: no window for it either.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = spawn_gate::spawn(|| cmd.spawn())
        .map_err(|e| format!("spawn {} --self-check failed: {e}", bin.display()))?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(format!("{} --self-check exited with {:?}", bin.display(), status.code()));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{} --self-check timed out after 5s", bin.display()));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(format!("wait {} --self-check failed: {e}", bin.display())),
        }
    }
}

/// Records a daemon boot in `<data>/rescue/state.json`. If a pending upgrade has already
/// crashed before completing the 60-second stability window twice in a row and `prev` passes
/// `--self-check`, atomically restores `prev -> current` and marks the bad version blocked.
pub fn record_boot_and_maybe_rollback(
    data: &Path,
    current_version: &str,
    now_ms: u64,
) -> BootDecision {
    let mut state = load_state(data);
    let prev_bin = prev_bin_path(data);
    let cur_bin = current_bin_path(data);

    if state.pending_version.as_deref() == Some(current_version)
        && state.consecutive_short_boots >= MAX_SHORT_BOOTS_BEFORE_ROLLBACK
        && prev_bin.exists()
        && run_self_check(&prev_bin).is_ok()
    {
        if let Some(parent) = cur_bin.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let failed_bin = rescue_dir(data)
            .join("bin")
            .join(format!("{}.failed", binary_filename()));
        let _ = fs::remove_file(&failed_bin);
        let moved_cur = !cur_bin.exists() || fs::rename(&cur_bin, &failed_bin).is_ok();
        if moved_cur {
            if fs::rename(&prev_bin, &cur_bin).is_ok() {
                let _ = fs::remove_file(&failed_bin);
                let restored_ver = fs::read_to_string(prev_version_file_path(data))
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .or_else(|| state.stable_version.clone());
                if let Some(ref rv) = restored_ver {
                    let _ = write_atomic_private(&version_file_path(data), format!("{rv}\n").as_bytes());
                }
                state.blocked_version = Some(current_version.to_string());
                state.pending_version = None;
                state.consecutive_short_boots = 0;
                state.last_rollback_ms = Some(now_ms);
                state.last_boot_ms = now_ms;
                let _ = save_state(data, &state);
                return BootDecision::RolledBack {
                    restored_bin: cur_bin,
                    from_version: current_version.to_string(),
                    to_version: restored_ver,
                };
            }
            if failed_bin.exists() && !cur_bin.exists() {
                let _ = fs::rename(&failed_bin, &cur_bin);
            }
        }
    }

    state.consecutive_short_boots = state.consecutive_short_boots.saturating_add(1);
    state.last_boot_ms = now_ms;
    let _ = save_state(data, &state);
    BootDecision::Continue
}

/// Removes stale `.old-*` / `.failed` binaries left behind after a Windows rename-aside or failed rollback.
pub fn cleanup_stale_old_binaries(data: &Path) {
    for dir in [rescue_dir(data).join("bin").join("current"), rescue_dir(data).join("bin")] {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s.starts_with("stillfail-rescue") && (s.contains(".old-") || s.ends_with(".failed")) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// Marks the running binary as stable after surviving the 60-second stability window.
pub fn mark_stable(data: &Path, current_version: &str, now_ms: u64) {
    let mut state = load_state(data);
    state.stable_version = Some(current_version.to_string());
    state.pending_version = None;
    state.consecutive_short_boots = 0;
    state.last_stable_ms = Some(now_ms);
    let _ = save_state(data, &state);
}

/// Promotes `staged` into `cur_bin`. When `aside_path` is provided (Windows running-exe replacement),
/// renames `cur_bin` aside first and restores `aside -> cur_bin` if promoting `staged` fails.
pub fn promote_staged_binary(staged: &Path, cur_bin: &Path, aside_path: Option<&Path>) -> Result<(), String> {
    let mut moved_aside = false;
    if let Some(aside) = aside_path {
        if cur_bin.exists() {
            fs::rename(cur_bin, aside).map_err(|e| format!("move current rescue binary aside failed: {e}"))?;
            moved_aside = true;
        }
    }
    if let Err(e) = fs::rename(staged, cur_bin) {
        let _ = fs::remove_file(staged);
        if moved_aside {
            if let Some(aside) = aside_path {
                if aside.exists() && !cur_bin.exists() {
                    let _ = fs::rename(aside, cur_bin);
                }
            }
        }
        return Err(format!("promote staged rescue binary failed: {e}"));
    }
    Ok(())
}

/// Verifies a signed `rescue.json` manifest + binary bytes, runs `--self-check`, backs up
/// `current -> prev`, persists pending upgrade intent in `state.json`, atomically installs the
/// new binary into `current`, and writes `VERSION`.
pub fn apply_verified_upgrade(
    data: &Path,
    current_version: &str,
    platform_key: &str,
    manifest: &Value,
    binary_bytes: &[u8],
    allow_downgrade: bool,
    trusted: &TrustedKeys,
    now_ms: u64,
) -> Result<UpgradeOutcome, String> {
    let release = verify_rescue_manifest(manifest, trusted)?;
    let build_entry = release
        .builds
        .get(platform_key)
        .ok_or_else(|| format!("rescue release {} has no build for {platform_key}", release.version))?;

    let state = load_state(data);
    if !allow_downgrade {
        if state.blocked_version.as_deref() == Some(release.version.as_str()) {
            return Err(format!(
                "rescue release {} is blocked after repeated startup failures; pass allowDowngrade=true to override",
                release.version
            ));
        }
        if let Some(cur_build) = parse_build_number(current_version) {
            if release.build < cur_build {
                return Err(format!(
                    "refusing rescue downgrade from build {cur_build} to {}; pass allowDowngrade=true to override",
                    release.build
                ));
            }
        }
    }

    if binary_bytes.len() as u64 != build_entry.size {
        return Err(format!(
            "rescue binary size mismatch: got {}, expected {}",
            binary_bytes.len(),
            build_entry.size
        ));
    }
    let got_sha = sha256_hex(binary_bytes);
    if got_sha != build_entry.sha256 {
        return Err(format!(
            "rescue binary sha256 mismatch: got {got_sha}, expected {}",
            build_entry.sha256
        ));
    }

    let bin_root = rescue_dir(data).join("bin");
    let cur_dir = bin_root.join("current");
    let prev_dir = bin_root.join("prev");
    fs::create_dir_all(&cur_dir).map_err(|e| format!("mkdir current failed: {e}"))?;
    fs::create_dir_all(&prev_dir).map_err(|e| format!("mkdir prev failed: {e}"))?;

    let mut rand = [0u8; 8];
    let _ = getrandom::fill(&mut rand);
    let staged = cur_dir.join(format!(".staged-{}", hex::encode(rand)));

    let write_res = (|| -> std::io::Result<()> {
        // Run next by the self-check: no child may take a copy of this descriptor.
        let _no_child = spawn_gate::writing_executable();
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o755);
        }
        let mut f = opts.open(&staged)?;
        f.write_all(binary_bytes)?;
        f.sync_all()?;
        drop(f);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&staged, fs::Permissions::from_mode(0o755));
        }
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&staged);
        return Err(format!("stage rescue binary failed: {e}"));
    }

    if let Err(e) = run_self_check(&staged) {
        let _ = fs::remove_file(&staged);
        return Err(format!("staged rescue binary failed self-check: {e}"));
    }

    let cur_bin = current_bin_path(data);
    let prev_bin = prev_bin_path(data);
    if cur_bin.exists() {
        let prev_tmp = prev_dir.join(format!(".prev-{}", hex::encode(rand)));
        if let Err(e) = fs::copy(&cur_bin, &prev_tmp)
            .and_then(|_| {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&prev_tmp, fs::Permissions::from_mode(0o755));
                }
                fs::rename(&prev_tmp, &prev_bin)
            })
        {
            let _ = fs::remove_file(&prev_tmp);
            let _ = fs::remove_file(&staged);
            return Err(format!("backup current rescue binary to prev failed: {e}"));
        }
        let _ = write_atomic_private(
            &prev_version_file_path(data),
            format!("{current_version}\n").as_bytes(),
        );
    }

    // Persist pending upgrade intent BEFORE promoting the binary so a crash right after promote
    // still enforces the 60-second stability auto-rollback window on the next boot.
    let prev_state = state.clone();
    let mut next_state = state;
    next_state.pending_version = Some(release.version.clone());
    next_state.consecutive_short_boots = 0;
    next_state.last_boot_ms = now_ms;
    if next_state.blocked_version.as_deref() == Some(release.version.as_str()) {
        next_state.blocked_version = None;
    }
    if let Err(e) = save_state(data, &next_state) {
        let _ = fs::remove_file(&staged);
        return Err(format!("persist pending upgrade intent in state.json failed: {e}"));
    }

    // On Windows a running exe cannot be overwritten directly, so rename aside first and restore on failure.
    #[cfg(windows)]
    let aside_opt = Some(cur_dir.join(format!("{}.old-{}", binary_filename(), hex::encode(rand))));
    #[cfg(not(windows))]
    let aside_opt: Option<PathBuf> = None;

    if let Err(e) = promote_staged_binary(&staged, &cur_bin, aside_opt.as_deref()) {
        let _ = save_state(data, &prev_state);
        return Err(e);
    }

    if let Err(e) = write_atomic_private(
        &version_file_path(data),
        format!("{}\n", release.version).as_bytes(),
    ) {
        // Roll back promoted binary and state so disk VERSION and current binary never diverge.
        if let Some(ref aside) = aside_opt {
            if aside.exists() {
                let _ = fs::remove_file(&cur_bin);
                let _ = fs::rename(aside, &cur_bin);
            }
        } else if prev_bin.exists() {
            let restore_tmp = cur_dir.join(format!(".restore-{}", hex::encode(rand)));
            if fs::copy(&prev_bin, &restore_tmp).is_ok() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&restore_tmp, fs::Permissions::from_mode(0o755));
                }
                let _ = fs::rename(&restore_tmp, &cur_bin);
            }
            let _ = fs::remove_file(&restore_tmp);
        }
        let _ = save_state(data, &prev_state);
        return Err(format!("write rescue VERSION failed: {e}"));
    }

    Ok(UpgradeOutcome {
        upgraded: true,
        from_version: current_version.to_string(),
        to_version: release.version,
        build: release.build,
        sha256: got_sha,
        bytes: binary_bytes.len(),
        restart_scheduled: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-life-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();
        dir
    }

    fn sign_manifest(sk: &SigningKey, words: &Value) -> Value {
        let raw_words = serde_json::to_vec(words).unwrap();
        let sig = sk.sign(&raw_words);
        let pub_bytes = sk.verifying_key().to_bytes();
        json!({
            "version": words["version"],
            "build": words["build"],
            "commit": words["commit"],
            "release": B64.encode(&raw_words),
            "signature": B64.encode(sig.to_bytes()),
            "key": key_id(&pub_bytes),
        })
    }

    #[test]
    fn verifies_signed_rescue_manifest_and_rejects_tampering() {
        let sk = SigningKey::from_bytes(&[0x42u8; 32]);
        let pub_b64 = B64.encode(sk.verifying_key().to_bytes());
        let trusted = trusted_keys(Some(&pub_b64));
        let sha = sha256_hex(b"hello-rescue");
        let words = json!({
            "kind": "stillfail-rescue-release",
            "version": "0.1.12345",
            "build": 12345,
            "commit": "abcdef0123456789",
            "builds": {
                "linux-x64": {
                    "file": "rescue/stillfail-rescue-0.1.12345-linux-x64",
                    "sha256": sha,
                    "size": 12,
                }
            }
        });
        let feed = sign_manifest(&sk, &words);
        let verified = verify_rescue_manifest(&feed, &trusted).unwrap();
        assert_eq!(verified.version, "0.1.12345");
        assert_eq!(verified.build, 12345);

        // Tampered signature must fail.
        let mut bad_sig = feed.clone();
        bad_sig["signature"] = json!(B64.encode([0u8; 64]));
        assert!(verify_rescue_manifest(&bad_sig, &trusted).is_err());

        // Unknown key must fail.
        let empty_trusted = TrustedKeys::default();
        assert!(verify_rescue_manifest(&feed, &empty_trusted).is_err());

        // Wrong kind must fail.
        let mut wrong_kind = words.clone();
        wrong_kind["kind"] = json!("stillfail-station-release");
        let bad_kind_feed = sign_manifest(&sk, &wrong_kind);
        assert!(verify_rescue_manifest(&bad_kind_feed, &trusted).is_err());
    }

    #[test]
    fn verifies_hybrid_ed25519_and_mldsa87_manifest_and_blocks_downgrade() {
        use ml_dsa::{Keypair, Seed, SigningKey as MlDsaSigningKey};

        let ed_sk = SigningKey::from_bytes(&[0x43u8; 32]);
        let ed_pub = ed_sk.verifying_key().to_bytes();
        let ed_pub_b64 = B64.encode(ed_pub);
        let ed_id = key_id(&ed_pub);

        let pq_seed = Seed::from([0x7au8; 32]);
        let pq_sk = MlDsaSigningKey::<MlDsa87>::from_seed(&pq_seed);
        let pq_pub_enc = pq_sk.verifying_key().encode();
        let pq_pub_bytes = pq_pub_enc.as_slice();
        let pq_pub_b64 = B64.encode(pq_pub_bytes);
        let pq_id = key_id(pq_pub_bytes);

        let env_hybrid = format!("{ed_pub_b64},ml-dsa-87:{pq_pub_b64}");
        let hybrid_trusted = trusted_keys(Some(&env_hybrid));

        let sha = sha256_hex(b"hello-pq-rescue");
        let words = json!({
            "kind": "stillfail-rescue-release",
            "version": "0.1.12346",
            "build": 12346,
            "commit": "abcdef0123456789",
            "builds": {
                "linux-x64": {
                    "file": "rescue/stillfail-rescue-0.1.12346-linux-x64",
                    "sha256": sha,
                    "size": 15,
                }
            }
        });
        let raw_words = serde_json::to_vec(&words).unwrap();
        let ed_sig_b64 = B64.encode(ed_sk.sign(&raw_words).to_bytes());
        let pq_sig_enc = pq_sk.expanded_key().sign_deterministic(&raw_words, &[]).unwrap().encode();
        let pq_sig_b64 = B64.encode(pq_sig_enc.as_slice());

        let dual_feed = json!({
            "version": words["version"],
            "build": words["build"],
            "commit": words["commit"],
            "release": B64.encode(&raw_words),
            "signature": ed_sig_b64,
            "key": ed_id,
            "signatures": [
                { "alg": "ed25519", "key": ed_id, "sig": ed_sig_b64 },
                { "alg": "ml-dsa-87", "key": pq_id, "sig": pq_sig_b64 },
            ],
        });

        // 1. Dual-signed manifest passes hybrid trust set.
        let ok = verify_rescue_manifest(&dual_feed, &hybrid_trusted).unwrap();
        assert_eq!(ok.build, 12346);

        // 2. Dual-signed manifest also passes legacy Ed25519-only trust set (forward compatibility).
        let ed_only_trusted = trusted_keys(Some(&ed_pub_b64));
        assert!(verify_rescue_manifest(&dual_feed, &ed_only_trusted).is_ok());

        // 3. Stripping ML-DSA-87 signature MUST be rejected by hybrid trust set.
        let ed_only_feed = sign_manifest(&ed_sk, &words);
        let err = verify_rescue_manifest(&ed_only_feed, &hybrid_trusted).unwrap_err();
        assert!(err.contains("ML-DSA-87"), "expected ML-DSA-87 refusal, got: {err}");

        // 4. Tampering with ML-DSA-87 signature MUST be rejected even when Ed25519 is valid.
        let mut bad_pq = dual_feed.clone();
        let mut tampered = pq_sig_enc.as_slice().to_vec();
        tampered[0] ^= 0xff;
        bad_pq["signatures"][1]["sig"] = json!(B64.encode(&tampered));
        assert!(verify_rescue_manifest(&bad_pq, &hybrid_trusted).is_err());

        // 5. Pure ML-DSA-87 manifest verifies under ML-DSA-87-only trust set.
        let mut pq_only_trusted = TrustedKeys::default();
        pq_only_trusted.mldsa87.insert(pq_id.clone(), pq_pub_bytes.to_vec());
        let pq_only_feed = json!({
            "version": words["version"],
            "build": words["build"],
            "commit": words["commit"],
            "release": B64.encode(&raw_words),
            "signatures": [
                { "alg": "ml-dsa-87", "key": pq_id, "sig": pq_sig_b64 },
            ],
        });
        assert_eq!(verify_rescue_manifest(&pq_only_feed, &pq_only_trusted).unwrap().build, 12346);
    }

    #[cfg(unix)]
    fn write_test_script(path: &Path, ok: bool) {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let body = if ok {
            "#!/bin/sh\necho ok\nexit 0\n"
        } else {
            "#!/bin/sh\necho broken >&2\nexit 1\n"
        };
        let _no_child = spawn_gate::writing_executable();
        fs::write(path, body).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rolls_back_after_two_short_boots_and_blocks_bad_version() {
        let dir = temp_data("rollback");
        let cur = current_bin_path(&dir);
        let prev = prev_bin_path(&dir);
        write_test_script(&cur, true);
        write_test_script(&prev, true);
        fs::write(prev_version_file_path(&dir), "0.1.100\n").unwrap();
        save_state(
            &dir,
            &LifecycleState {
                stable_version: Some("0.1.100".into()),
                pending_version: Some("0.1.101".into()),
                consecutive_short_boots: 0,
                ..Default::default()
            },
        )
        .unwrap();

        // Boot 1 & Boot 2: allowed to try.
        assert_eq!(record_boot_and_maybe_rollback(&dir, "0.1.101", 1000), BootDecision::Continue);
        assert_eq!(record_boot_and_maybe_rollback(&dir, "0.1.101", 2000), BootDecision::Continue);

        // Boot 3 after 2 short boots: automatically rolls back prev -> current and blocks 0.1.101.
        let dec = record_boot_and_maybe_rollback(&dir, "0.1.101", 3000);
        assert!(matches!(
            dec,
            BootDecision::RolledBack {
                ref from_version,
                to_version: Some(ref to),
                ..
            } if from_version == "0.1.101" && to == "0.1.100"
        ));
        let st = load_state(&dir);
        assert_eq!(st.blocked_version.as_deref(), Some("0.1.101"));
        assert_eq!(st.pending_version, None);
        assert_eq!(st.consecutive_short_boots, 0);
        assert_eq!(read_installed_version(&dir, "fallback"), "0.1.100");

        // Surviving the 60s stability window resets counters cleanly.
        mark_stable(&dir, "0.1.100", 65000);
        let st2 = load_state(&dir);
        assert_eq!(st2.stable_version.as_deref(), Some("0.1.100"));
        assert_eq!(st2.consecutive_short_boots, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn apply_verified_upgrade_verifies_hash_self_check_and_backs_up_prev() {
        let dir = temp_data("upgrade");
        let cur = current_bin_path(&dir);
        write_test_script(&cur, true);
        let cur_before = fs::read(&cur).unwrap();

        let sk = SigningKey::from_bytes(&[0x55u8; 32]);
        let pub_b64 = B64.encode(sk.verifying_key().to_bytes());
        let trusted = trusted_keys(Some(&pub_b64));

        let new_bin = b"#!/bin/sh\n# v2\necho ok\nexit 0\n";
        let words = json!({
            "kind": "stillfail-rescue-release",
            "version": "0.1.200",
            "build": 200,
            "commit": "1234567890abcdef",
            "builds": {
                "linux-x64": {
                    "file": "rescue/stillfail-rescue-0.1.200-linux-x64",
                    "sha256": sha256_hex(new_bin),
                    "size": new_bin.len(),
                }
            }
        });
        let feed = sign_manifest(&sk, &words);

        // Wrong bytes fail sha256 check.
        assert!(
            apply_verified_upgrade(&dir, "0.1.100", "linux-x64", &feed, b"wrong", false, &trusted, 5000)
                .is_err()
        );

        // Valid upgrade succeeds, backs up prev, sets pending_version.
        let out = apply_verified_upgrade(&dir, "0.1.100", "linux-x64", &feed, new_bin, false, &trusted, 5000).unwrap();
        assert_eq!(out.to_version, "0.1.200");
        assert_eq!(fs::read(&cur).unwrap(), new_bin);
        assert_eq!(fs::read(prev_bin_path(&dir)).unwrap(), cur_before);
        assert_eq!(load_state(&dir).pending_version.as_deref(), Some("0.1.200"));

        // Failing self-check binary is rejected without clobbering current.
        let bad_bin = b"#!/bin/sh\nexit 1\n";
        let words_bad = json!({
            "kind": "stillfail-rescue-release",
            "version": "0.1.201",
            "build": 201,
            "commit": "1234567890abcdef",
            "builds": {
                "linux-x64": {
                    "file": "rescue/stillfail-rescue-0.1.201-linux-x64",
                    "sha256": sha256_hex(bad_bin),
                    "size": bad_bin.len(),
                }
            }
        });
        let feed_bad = sign_manifest(&sk, &words_bad);
        assert!(
            apply_verified_upgrade(&dir, "0.1.200", "linux-x64", &feed_bad, bad_bin, false, &trusted, 6000)
                .is_err()
        );
        assert_eq!(fs::read(&cur).unwrap(), new_bin);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wave_a4_p1_3_upgrade_fails_if_version_file_unwritable() {
        let dir = temp_data("ver-fail");
        let cur = current_bin_path(&dir);
        fs::create_dir_all(cur.parent().unwrap()).unwrap();
        let old_bin = b"#!/bin/sh\nexit 0\n";
        fs::write(&cur, old_bin).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&cur, fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Make `rescue/VERSION` a non-empty directory so atomic rename over VERSION fails!
        let ver_path = version_file_path(&dir);
        fs::create_dir_all(ver_path.join("blocker")).unwrap();

        let sk = SigningKey::from_bytes(&[77u8; 32]);
        let pk_b64 = B64.encode(sk.verifying_key().to_bytes());
        let trusted = trusted_keys(Some(&pk_b64));
        let new_bin = b"#!/bin/sh\n# upgraded\nexit 0\n";
        let words = json!({
            "kind": "stillfail-rescue-release",
            "version": "0.1.250",
            "build": 250,
            "commit": "abcdef1234567890",
            "builds": {
                "linux-x64": {
                    "file": "rescue/stillfail-rescue-0.1.250-linux-x64",
                    "sha256": sha256_hex(new_bin),
                    "size": new_bin.len(),
                }
            }
        });
        let feed = sign_manifest(&sk, &words);
        let res = apply_verified_upgrade(&dir, "0.1.200", "linux-x64", &feed, new_bin, false, &trusted, 9000);
        assert!(res.is_err(), "apply_verified_upgrade must not silently ignore VERSION write failure");
        assert_eq!(fs::read(&cur).unwrap(), old_bin, "failed VERSION write must restore previous current binary");

        // Test Windows aside-and-rollback helper: if staged is missing, cur_bin is restored from aside!
        let missing_staged = dir.join("rescue/bin/current/.staged-missing");
        let aside = dir.join("rescue/bin/current/stillfail-rescue.old-test");
        assert!(promote_staged_binary(&missing_staged, &cur, Some(&aside)).is_err());
        assert!(cur.exists(), "cur_bin must be restored from aside when staged promotion fails");
        assert!(!aside.exists(), "aside must be moved back to cur_bin on promotion failure");
        assert_eq!(fs::read(&cur).unwrap(), old_bin);

        let _ = fs::remove_dir_all(&dir);
    }
}
