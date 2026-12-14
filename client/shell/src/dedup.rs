//! Bounded, resumable, cancellable native CoW extent deduplication for idle remote mirrors.
//!
//! Platform boundary:
//! - Linux (Btrfs / XFS reflink): atomic kernel `ioctl(src_fd, FIDEDUPERANGE, ...)` in 16 MiB
//!   aligned chunks. Preserves `ino`, `mtime`, `ctime`, `xattr`, ACLs, and open file descriptors.
//!   Concurrent writes automatically return `FILE_DEDUPE_RANGE_DIFFERS` and are skipped safely.
//! - macOS (APFS): returns `{ supported: false, reason: "apfs-inplace-unsupported" }` without
//!   touching any files (never replaces writable mirror files via `clonefile + rename`).
//! - Windows / other platforms / non-reflink Linux volumes: returns `{ supported: false, ... }`.
//!
//! Two-phase resumable execution:
//! - Phase 1 (`walk`): resumable dirfd-anchored `O_NOFOLLOW` metadata walk yielding every
//!   `maxWalkEntries` (default 50,000) or `maxMs`, accumulating `(dev, size)` buckets across
//!   rounds so identical files separated across walk boundaries still land in the same bucket.
//! - Phase 2 (`dedup`): resumable within-bucket SHA-256 hashing (chunked at 256 KiB) and
//!   16 MiB `FIDEDUPERANGE` deduplication so oversized candidate pairs (> `maxBytesHashed`)
//!   complete cleanly across rounds without restarting or starving foreground work.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Instant;

use serde_json::{Value, json};
#[cfg(target_os = "linux")]
use sha2::{Digest, Sha256};

const DEFAULT_MIN_FILE_BYTES: u64 = 16 * 1024;
const DEFAULT_MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;
const DEFAULT_MAX_WALK_ENTRIES: usize = 50_000;
const DEFAULT_MAX_TOTAL_ENTRIES: usize = 500_000;
const DEFAULT_MAX_BYTES_HASHED: u64 = 256 * 1024 * 1024;
const DEFAULT_MAX_DEDUP_BYTES: u64 = 512 * 1024 * 1024;
const DEFAULT_MAX_MS: u64 = 4_000;
#[cfg(target_os = "linux")]
const MAX_SESSIONS: usize = 32;

#[cfg(target_os = "linux")]
const HASH_CHUNK_BYTES: usize = 256 * 1024;
#[cfg(target_os = "linux")]
const DEDUP_CHUNK_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Clone, Debug)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) struct DedupRequest {
    pub(crate) session_key: String,
    pub(crate) roots: Vec<PathBuf>,
    pub(crate) reset: bool,
    pub(crate) min_file_bytes: u64,
    pub(crate) max_file_bytes: u64,
    pub(crate) max_walk_entries: usize,
    pub(crate) max_total_entries: usize,
    pub(crate) max_bytes_hashed: u64,
    pub(crate) max_dedup_bytes: u64,
    pub(crate) max_ms: u64,
}

pub(crate) fn session_key_from_json(v: &Value) -> String {
    v.get("sessionKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_string()
}

impl DedupRequest {
    pub(crate) fn from_json(v: &Value) -> Result<Self, String> {
        let session_key = session_key_from_json(v);
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Some(arr) = v.get("roots").and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    if !s.is_empty() {
                        roots.push(PathBuf::from(s));
                    }
                }
            }
        } else if let Some(s) = v.get("root").and_then(Value::as_str) {
            if !s.is_empty() {
                roots.push(PathBuf::from(s));
            }
        }
        roots.sort();
        roots.dedup();

        let u64_opt = |k: &str, def: u64| -> u64 {
            v.get(k)
                .and_then(Value::as_u64)
                .filter(|&n| n > 0)
                .unwrap_or(def)
        };
        let min_file_bytes = v
            .get("minFileBytes")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_MIN_FILE_BYTES);
        let max_file_bytes = u64_opt("maxFileBytes", DEFAULT_MAX_FILE_BYTES).max(min_file_bytes);
        let max_walk_entries = u64_opt("maxWalkEntries", DEFAULT_MAX_WALK_ENTRIES as u64) as usize;
        let max_total_entries = u64_opt("maxTotalEntries", DEFAULT_MAX_TOTAL_ENTRIES as u64) as usize;
        let max_bytes_hashed = u64_opt("maxBytesHashed", DEFAULT_MAX_BYTES_HASHED);
        let max_dedup_bytes = u64_opt("maxDedupBytes", DEFAULT_MAX_DEDUP_BYTES);
        let max_ms = u64_opt("maxMs", DEFAULT_MAX_MS);
        let reset = v.get("reset").and_then(Value::as_bool).unwrap_or(false);

        Ok(Self {
            session_key,
            roots,
            reset,
            min_file_bytes,
            max_file_bytes,
            max_walk_entries,
            max_total_entries,
            max_bytes_hashed,
            max_dedup_bytes,
            max_ms,
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct DedupReport {
    pub(crate) supported: bool,
    pub(crate) reason: Option<String>,
    pub(crate) phase: &'static str,
    pub(crate) done: bool,
    pub(crate) scanned: u64,
    pub(crate) candidate_buckets: u64,
    pub(crate) matched_bytes: u64,
    pub(crate) extents_deduped_files: u64,
    pub(crate) extents_deduped_bytes: u64,
    pub(crate) skipped_differs: u64,
    pub(crate) skipped_unsupported: u64,
    pub(crate) free_before_bytes: Option<u64>,
    pub(crate) free_after_bytes: Option<u64>,
    pub(crate) next_cursor: Option<String>,
    pub(crate) cancelled: bool,
    pub(crate) truncated: bool,
    pub(crate) ms: u64,
}

impl DedupReport {
    fn unsupported(reason: &str, ms: u64) -> Self {
        Self {
            supported: false,
            reason: Some(reason.to_string()),
            phase: "unsupported",
            done: true,
            scanned: 0,
            candidate_buckets: 0,
            matched_bytes: 0,
            extents_deduped_files: 0,
            extents_deduped_bytes: 0,
            skipped_differs: 0,
            skipped_unsupported: 0,
            free_before_bytes: None,
            free_after_bytes: None,
            next_cursor: None,
            cancelled: false,
            truncated: false,
            ms,
        }
    }

    fn cancelled_report(ms: u64) -> Self {
        Self {
            supported: true,
            reason: None,
            phase: "cancelled",
            done: false,
            scanned: 0,
            candidate_buckets: 0,
            matched_bytes: 0,
            extents_deduped_files: 0,
            extents_deduped_bytes: 0,
            skipped_differs: 0,
            skipped_unsupported: 0,
            free_before_bytes: None,
            free_after_bytes: None,
            next_cursor: None,
            cancelled: true,
            truncated: false,
            ms,
        }
    }

    #[cfg(target_os = "linux")]
    fn transient_error(reason: &str, ms: u64) -> Self {
        Self {
            supported: true,
            reason: Some(reason.to_string()),
            phase: "error",
            done: true,
            scanned: 0,
            candidate_buckets: 0,
            matched_bytes: 0,
            extents_deduped_files: 0,
            extents_deduped_bytes: 0,
            skipped_differs: 0,
            skipped_unsupported: 0,
            free_before_bytes: None,
            free_after_bytes: None,
            next_cursor: None,
            cancelled: false,
            truncated: false,
            ms,
        }
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "supported": self.supported,
            "reason": self.reason,
            "phase": self.phase,
            "done": self.done,
            "scanned": self.scanned,
            "candidateBuckets": self.candidate_buckets,
            "matchedBytes": self.matched_bytes,
            "extentsDedupedFiles": self.extents_deduped_files,
            "extentsDedupedBytes": self.extents_deduped_bytes,
            "skippedDiffers": self.skipped_differs,
            "skippedUnsupported": self.skipped_unsupported,
            "freeBeforeBytes": self.free_before_bytes,
            "freeAfterBytes": self.free_after_bytes,
            "nextCursor": self.next_cursor,
            "cancelled": self.cancelled,
            "truncated": self.truncated,
            "ms": self.ms,
        })
    }
}

/// Per-round lock-free cancel flags registered BEFORE worker spawn so `cancel` can never miss
/// a freshly submitted async round or have its signal cleared when the worker thread begins.
static NEXT_CANCEL_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_CANCELS: LazyLock<Mutex<ActiveCancels>> = LazyLock::new(|| Mutex::new(ActiveCancels::default()));

/// The registered rounds by id, and their ids by session so `cancel_session` touches only that session's rounds.
/// A session's set leaves `by_session` with its last round.
#[derive(Default)]
struct ActiveCancels {
    by_id: HashMap<u64, (String, Arc<AtomicBool>)>,
    by_session: HashMap<String, HashSet<u64>>,
}

pub(crate) struct CancelRegistration {
    id: u64,
    flag: Arc<AtomicBool>,
}

impl CancelRegistration {
    pub(crate) fn flag(&self) -> &Arc<AtomicBool> {
        &self.flag
    }
}

impl Drop for CancelRegistration {
    fn drop(&mut self) {
        let mut active = ACTIVE_CANCELS.lock().unwrap();
        let Some((session_key, _)) = active.by_id.remove(&self.id) else { return };
        if let Some(ids) = active.by_session.get_mut(&session_key) {
            ids.remove(&self.id);
            if ids.is_empty() {
                active.by_session.remove(&session_key);
            }
        }
    }
}

pub(crate) fn register_cancel(session_key: &str) -> CancelRegistration {
    let id = NEXT_CANCEL_ID.fetch_add(1, Ordering::Relaxed);
    let flag = Arc::new(AtomicBool::new(false));
    let mut active = ACTIVE_CANCELS.lock().unwrap();
    active.by_id.insert(id, (session_key.to_string(), flag.clone()));
    active.by_session.entry(session_key.to_string()).or_default().insert(id);
    CancelRegistration { id, flag }
}

pub(crate) fn cancel_session(session_key: &str) -> bool {
    let active = ACTIVE_CANCELS.lock().unwrap();
    let Some(ids) = active.by_session.get(session_key) else { return false };
    let mut matched = false;
    for id in ids {
        if let Some((_, flag)) = active.by_id.get(id) {
            flag.store(true, Ordering::Release);
            matched = true;
        }
    }
    matched
}

pub(crate) fn cancel_all() -> usize {
    let active = ACTIVE_CANCELS.lock().unwrap();
    let mut n = 0;
    for (_, flag) in active.by_id.values() {
        flag.store(true, Ordering::Release);
        n += 1;
    }
    n
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use std::ffi::{CStr, CString, OsStr};
    use std::fs::File;
    use std::io::{Read, Seek, SeekFrom};
    use std::mem::MaybeUninit;
    use std::os::fd::{FromRawFd, RawFd};
    use std::os::unix::ffi::OsStrExt;

    // Linux UAPI <linux/fs.h>: _IOWR(0x94, 54, struct file_dedupe_range) where header is 24 bytes.
    const FIDEDUPERANGE: libc::c_ulong = 0xC018_9436;
    const FILE_DEDUPE_RANGE_SAME: i32 = 0;
    const FILE_DEDUPE_RANGE_DIFFERS: i32 = 1;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct FileDedupeRangeInfo {
        dest_fd: i64,
        dest_offset: u64,
        bytes_deduped: u64,
        status: i32,
        reserved: u32,
    }

    #[repr(C)]
    struct FileDedupeRange {
        src_offset: u64,
        src_length: u64,
        dest_count: u16,
        reserved1: u16,
        reserved2: u32,
        info: [FileDedupeRangeInfo; 1],
    }

    #[derive(Clone, Debug)]
    struct FileEntry {
        root_idx: usize,
        rel: PathBuf,
        dev: u64,
        ino: u64,
        size: u64,
    }

    #[derive(Clone, Debug)]
    struct DedupBucket {
        size: u64,
        entries: Vec<FileEntry>,
    }

    struct PartialHash {
        file_idx: usize,
        dev: u64,
        ino: u64,
        size: u64,
        mtime_sec: i64,
        mtime_nsec: i64,
        offset: u64,
        hasher: Sha256,
    }

    struct PartialDedup {
        src: FileEntry,
        dst: FileEntry,
        offset: u64,
        deduped_for_file: u64,
    }

    struct PartialDir {
        root_idx: usize,
        rel_dir: PathBuf,
        root_dev: u64,
        dir_ino: u64,
        next_off: Option<libc::off_t>,
        entries_seen: u64,
        subdirs: Vec<(usize, PathBuf, u64)>,
    }

    enum ProbeOutcome {
        Supported,
        DefiniteUnsupported,
        TransientError(String),
    }

    /// Definite per-volume (`st_dev`) `FIDEDUPERANGE` support cache on Linux.
    /// Transient probe errors (e.g., `ENOSPC`, `ENOENT`, `EACCES`, `EIO`) are NEVER cached here.
    static VOLUME_SUPPORT: LazyLock<Mutex<HashMap<u64, bool>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    #[cfg(test)]
    #[derive(Default, Clone, Copy, Debug)]
    pub(super) struct TestCounters {
        pub(super) probe_calls: u64,
        pub(super) readdir_calls: u64,
    }

    #[cfg(test)]
    pub(super) static TEST_COUNTERS: LazyLock<Mutex<HashMap<String, TestCounters>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    #[cfg(test)]
    pub(super) static TEST_INJECT_PROBE_ERROR: LazyLock<Mutex<HashMap<String, String>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    #[cfg(test)]
    pub(super) static TEST_READDIR_HOOKS: LazyLock<
        Mutex<HashMap<String, Arc<dyn Fn(u64) + Send + Sync>>>,
    > = LazyLock::new(|| Mutex::new(HashMap::new()));

    #[cfg(test)]
    pub(super) static TEST_PRE_RUN_BARRIERS: LazyLock<
        Mutex<HashMap<String, Arc<std::sync::Barrier>>>,
    > = LazyLock::new(|| Mutex::new(HashMap::new()));

    #[cfg(test)]
    pub(super) fn test_clear_volume_cache(dev: u64) {
        VOLUME_SUPPORT.lock().unwrap().remove(&dev);
    }

    enum SessionPhase {
        Walk {
            pending_dirs: Vec<(usize, PathBuf, u64)>,
            active_dir: Option<PartialDir>,
            by_size: BTreeMap<(u64, u64), Vec<FileEntry>>,
            total_tracked: usize,
            truncated_walk: bool,
        },
        Dedup {
            buckets: Vec<DedupBucket>,
            bucket_idx: usize,
            file_idx: usize,
            known_hashes: HashMap<[u8; 32], FileEntry>,
            partial_hash: Option<PartialHash>,
            partial_dedup: Option<PartialDedup>,
            truncated_walk: bool,
        },
    }

    struct DedupSession {
        roots: Vec<PathBuf>,
        min_file_bytes: u64,
        max_file_bytes: u64,
        phase: SessionPhase,
        last_used: Instant,
    }

    static SESSIONS: LazyLock<Mutex<HashMap<String, DedupSession>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    fn errno() -> i32 {
        std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }

    fn path_cstring(p: &Path) -> Option<CString> {
        CString::new(p.as_os_str().as_bytes()).ok()
    }

    pub(super) fn statvfs_free_bytes(p: &Path) -> Option<u64> {
        let cs = path_cstring(p)?;
        let mut sv = MaybeUninit::<libc::statvfs>::uninit();
        let rc = unsafe { libc::statvfs(cs.as_ptr(), sv.as_mut_ptr()) };
        if rc != 0 {
            return None;
        }
        let sv = unsafe { sv.assume_init() };
        let frsize = if sv.f_frsize > 0 { sv.f_frsize as u64 } else { sv.f_bsize as u64 };
        Some((sv.f_bavail as u64).saturating_mul(frsize))
    }

    fn statvfs_block_size(p: &Path) -> u64 {
        let Some(cs) = path_cstring(p) else {
            return 4096;
        };
        let mut sv = MaybeUninit::<libc::statvfs>::uninit();
        if unsafe { libc::statvfs(cs.as_ptr(), sv.as_mut_ptr()) } != 0 {
            return 4096;
        }
        let sv = unsafe { sv.assume_init() };
        let bs = if sv.f_bsize > 0 { sv.f_bsize as u64 } else { 4096 };
        bs.max(4096)
    }

    /// Probes whether `dir`'s volume (`st_dev`) supports `FIDEDUPERANGE` by checking the definite
    /// per-volume cache first, then creating two tiny temporary files in `dir` with identical block
    /// content and issuing `FIDEDUPERANGE`.
    /// - Definite `Supported` / `DefiniteUnsupported` results are cached per `st_dev`.
    /// - Transient failures (`open`/`write`/`ENOSPC`/`ENOENT`/`EACCES`/etc.) return `TransientError`
    ///   WITHOUT poisoning the volume cache or marking the station permanently unsupported.
    fn probe_fideduperange(dir: &Path, session_key: &str) -> ProbeOutcome {
        let Some(dir_c) = path_cstring(dir) else {
            return ProbeOutcome::TransientError("invalid probe dir path".into());
        };
        let mut dir_st = MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::lstat(dir_c.as_ptr(), dir_st.as_mut_ptr()) } != 0 {
            return ProbeOutcome::TransientError(format!("probe lstat failed: errno={}", errno()));
        }
        let dir_st = unsafe { dir_st.assume_init() };
        if (dir_st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
            return ProbeOutcome::TransientError("probe root is not a directory".into());
        }
        let dev = dir_st.st_dev as u64;

        #[cfg(test)]
        {
            if let Some(injected) = TEST_INJECT_PROBE_ERROR.lock().unwrap().remove(session_key) {
                TEST_COUNTERS
                    .lock()
                    .unwrap()
                    .entry(session_key.to_string())
                    .or_default()
                    .probe_calls += 1;
                return ProbeOutcome::TransientError(injected);
            }
        }

        if let Some(&cached) = VOLUME_SUPPORT.lock().unwrap().get(&dev) {
            return if cached {
                ProbeOutcome::Supported
            } else {
                ProbeOutcome::DefiniteUnsupported
            };
        }

        #[cfg(test)]
        {
            TEST_COUNTERS
                .lock()
                .unwrap()
                .entry(session_key.to_string())
                .or_default()
                .probe_calls += 1;
        }
        #[cfg(not(test))]
        let _ = session_key;

        let mut rnd = [0u8; 8];
        if let Err(e) = getrandom::fill(&mut rnd) {
            return ProbeOutcome::TransientError(e.to_string());
        }
        let hex = hex::encode(rnd);
        let pid = unsafe { libc::getpid() };
        let pa = dir.join(format!(".sf-dedup-probe.{pid}.{hex}.a"));
        let pb = dir.join(format!(".sf-dedup-probe.{pid}.{hex}.b"));
        let Some(ca) = path_cstring(&pa) else {
            return ProbeOutcome::TransientError("invalid probe path".into());
        };
        let Some(cb) = path_cstring(&pb) else {
            return ProbeOutcome::TransientError("invalid probe path".into());
        };

        let block_sz = statvfs_block_size(dir).min(64 * 1024) as usize;
        let payload = vec![0x5Au8; block_sz];

        let fa = unsafe {
            libc::open(
                ca.as_ptr(),
                libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if fa < 0 {
            return ProbeOutcome::TransientError(format!("probe open a failed: errno={}", errno()));
        }
        let mut written = 0usize;
        while written < payload.len() {
            let n = unsafe {
                libc::write(
                    fa,
                    payload[written..].as_ptr().cast(),
                    payload.len() - written,
                )
            };
            if n <= 0 {
                unsafe {
                    libc::close(fa);
                    libc::unlink(ca.as_ptr());
                }
                return ProbeOutcome::TransientError(format!(
                    "probe write a failed: errno={}",
                    errno()
                ));
            }
            written += n as usize;
        }

        let fb = unsafe {
            libc::open(
                cb.as_ptr(),
                libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if fb < 0 {
            unsafe {
                libc::close(fa);
                libc::unlink(ca.as_ptr());
            }
            return ProbeOutcome::TransientError(format!("probe open b failed: errno={}", errno()));
        }
        written = 0;
        while written < payload.len() {
            let n = unsafe {
                libc::write(
                    fb,
                    payload[written..].as_ptr().cast(),
                    payload.len() - written,
                )
            };
            if n <= 0 {
                unsafe {
                    libc::close(fb);
                    libc::close(fa);
                    libc::unlink(cb.as_ptr());
                    libc::unlink(ca.as_ptr());
                }
                return ProbeOutcome::TransientError(format!(
                    "probe write b failed: errno={}",
                    errno()
                ));
            }
            written += n as usize;
        }

        let mut req = FileDedupeRange {
            src_offset: 0,
            src_length: payload.len() as u64,
            dest_count: 1,
            reserved1: 0,
            reserved2: 0,
            info: [FileDedupeRangeInfo {
                dest_fd: fb as i64,
                dest_offset: 0,
                bytes_deduped: 0,
                status: 0,
                reserved: 0,
            }],
        };
        let rc = unsafe { libc::ioctl(fa, FIDEDUPERANGE as libc::Ioctl, &mut req) };
        let e = errno();
        unsafe {
            libc::close(fb);
            libc::close(fa);
            libc::unlink(cb.as_ptr());
            libc::unlink(ca.as_ptr());
        }
        if rc == 0 {
            let st = req.info[0].status;
            if st == FILE_DEDUPE_RANGE_SAME || st == FILE_DEDUPE_RANGE_DIFFERS {
                VOLUME_SUPPORT.lock().unwrap().insert(dev, true);
                ProbeOutcome::Supported
            } else {
                let se = -st;
                if matches!(
                    se,
                    libc::EOPNOTSUPP | libc::ENOSYS | libc::EXDEV | libc::EINVAL | libc::ENOTTY
                ) {
                    VOLUME_SUPPORT.lock().unwrap().insert(dev, false);
                    ProbeOutcome::DefiniteUnsupported
                } else {
                    ProbeOutcome::TransientError(format!("probe dedupe info status={st}"))
                }
            }
        } else if matches!(
            e,
            libc::EOPNOTSUPP | libc::ENOSYS | libc::EXDEV | libc::EINVAL | libc::ENOTTY
        ) {
            VOLUME_SUPPORT.lock().unwrap().insert(dev, false);
            ProbeOutcome::DefiniteUnsupported
        } else {
            ProbeOutcome::TransientError(format!("probe ioctl failed: errno={e}"))
        }
    }

    /// Opens a directory under `root` by walking each component with `O_DIRECTORY | O_NOFOLLOW`.
    fn open_dir_nofollow(root: &Path, rel: &Path) -> Option<RawFd> {
        let rc = path_cstring(root)?;
        let mut fd = unsafe {
            libc::open(
                rc.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return None;
        }
        for comp in rel.components() {
            let name = match comp {
                Component::Normal(n) => n,
                Component::CurDir => continue,
                _ => {
                    unsafe { libc::close(fd) };
                    return None;
                }
            };
            let Ok(cn) = CString::new(name.as_bytes()) else {
                unsafe { libc::close(fd) };
                return None;
            };
            let next = unsafe {
                libc::openat(
                    fd,
                    cn.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            unsafe { libc::close(fd) };
            if next < 0 {
                return None;
            }
            fd = next;
        }
        Some(fd)
    }

    /// Opens a regular file under `root/rel` with component-wise `O_NOFOLLOW`, verifies `fstat`
    /// (`S_ISREG`, `nlink == 1`, `dev`, `size`), and returns `(RawFd, libc::stat)`.
    fn open_reg_nofollow(
        root: &Path,
        rel: &Path,
        flags: libc::c_int,
        expected_dev: u64,
        expected_size: u64,
    ) -> Option<(RawFd, libc::stat)> {
        let parent = rel.parent().unwrap_or_else(|| Path::new(""));
        let leaf = rel.file_name()?;
        let Ok(leaf_c) = CString::new(leaf.as_bytes()) else {
            return None;
        };
        let dfd = open_dir_nofollow(root, parent)?;
        let fd = unsafe {
            libc::openat(
                dfd,
                leaf_c.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        unsafe { libc::close(dfd) };
        if fd < 0 {
            return None;
        }
        let mut st = MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::fstat(fd, st.as_mut_ptr()) } != 0 {
            unsafe { libc::close(fd) };
            return None;
        }
        let st = unsafe { st.assume_init() };
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
            || st.st_nlink != 1
            || st.st_dev as u64 != expected_dev
            || st.st_size < 0
            || st.st_size as u64 != expected_size
        {
            unsafe { libc::close(fd) };
            return None;
        }
        Some((fd, st))
    }

    fn init_session(req: &DedupRequest, supported_roots: &[PathBuf]) -> DedupSession {
        let mut pending_dirs: Vec<(usize, PathBuf, u64)> = Vec::new();
        for (idx, root) in supported_roots.iter().enumerate().rev() {
            if let Some(cs) = path_cstring(root) {
                let mut st = MaybeUninit::<libc::stat>::uninit();
                if unsafe { libc::lstat(cs.as_ptr(), st.as_mut_ptr()) } == 0 {
                    let st = unsafe { st.assume_init() };
                    if (st.st_mode & libc::S_IFMT) == libc::S_IFDIR {
                        pending_dirs.push((idx, PathBuf::new(), st.st_dev as u64));
                    }
                }
            }
        }
        DedupSession {
            roots: supported_roots.to_vec(),
            min_file_bytes: req.min_file_bytes,
            max_file_bytes: req.max_file_bytes,
            phase: SessionPhase::Walk {
                pending_dirs,
                active_dir: None,
                by_size: BTreeMap::new(),
                total_tracked: 0,
                truncated_walk: false,
            },
            last_used: Instant::now(),
        }
    }

    pub(super) fn dedupe_chunk(
        src_fd: RawFd,
        dst_fd: RawFd,
        offset: u64,
        length: u64,
    ) -> Result<(u64, i32), i32> {
        let mut req = FileDedupeRange {
            src_offset: offset,
            src_length: length,
            dest_count: 1,
            reserved1: 0,
            reserved2: 0,
            info: [FileDedupeRangeInfo {
                dest_fd: dst_fd as i64,
                dest_offset: offset,
                bytes_deduped: 0,
                status: 0,
                reserved: 0,
            }],
        };
        let rc = unsafe { libc::ioctl(src_fd, FIDEDUPERANGE as libc::Ioctl, &mut req) };
        if rc != 0 {
            return Err(errno());
        }
        Ok((req.info[0].bytes_deduped, req.info[0].status))
    }

    pub(crate) fn run_round(req: &DedupRequest, cancel: &Arc<AtomicBool>) -> DedupReport {
        let started = Instant::now();
        if cancel.load(Ordering::Acquire) {
            return DedupReport::cancelled_report(started.elapsed().as_millis() as u64);
        }
        if req.roots.is_empty() {
            return DedupReport {
                supported: true,
                reason: None,
                phase: "done",
                done: true,
                scanned: 0,
                candidate_buckets: 0,
                matched_bytes: 0,
                extents_deduped_files: 0,
                extents_deduped_bytes: 0,
                skipped_differs: 0,
                skipped_unsupported: 0,
                free_before_bytes: None,
                free_after_bytes: None,
                next_cursor: None,
                cancelled: false,
                truncated: false,
                ms: started.elapsed().as_millis() as u64,
            };
        }

        // Probe per-volume support across existing root directories before touching session state.
        // Definite results are cached per `st_dev`; transient failures never poison support.
        // Only roots on supported volumes enter the scan session (unsupported roots in a mixed
        // batch are excluded rather than walked).
        let mut supported_roots: Vec<PathBuf> = Vec::new();
        let mut first_transient: Option<String> = None;
        let mut saw_definite_unsupported = false;
        for r in &req.roots {
            if cancel.load(Ordering::Acquire) {
                return DedupReport::cancelled_report(started.elapsed().as_millis() as u64);
            }
            if !r.is_dir() {
                continue;
            }
            match probe_fideduperange(r.as_path(), &req.session_key) {
                ProbeOutcome::Supported => {
                    supported_roots.push(r.clone());
                }
                ProbeOutcome::DefiniteUnsupported => {
                    saw_definite_unsupported = true;
                }
                ProbeOutcome::TransientError(reason) => {
                    if first_transient.is_none() {
                        first_transient = Some(reason);
                    }
                }
            }
        }
        let Some(first_root) = supported_roots.first().map(PathBuf::as_path) else {
            if let Some(reason) = first_transient {
                return DedupReport::transient_error(&reason, started.elapsed().as_millis() as u64);
            }
            if saw_definite_unsupported {
                return DedupReport::unsupported(
                    "fs-reflink-unsupported",
                    started.elapsed().as_millis() as u64,
                );
            }
            return DedupReport {
                supported: true,
                reason: None,
                phase: "done",
                done: true,
                scanned: 0,
                candidate_buckets: 0,
                matched_bytes: 0,
                extents_deduped_files: 0,
                extents_deduped_bytes: 0,
                skipped_differs: 0,
                skipped_unsupported: 0,
                free_before_bytes: None,
                free_after_bytes: None,
                next_cursor: None,
                cancelled: false,
                truncated: false,
                ms: started.elapsed().as_millis() as u64,
            };
        };

        let free_before = statvfs_free_bytes(first_root);
        let block_size = statvfs_block_size(first_root);

        // Take ownership of the session for this round so we never hold the global lock during I/O.
        let mut session = {
            let mut map = SESSIONS.lock().unwrap();
            if map.len() >= MAX_SESSIONS && !map.contains_key(&req.session_key) {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, s)| s.last_used)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
            let existing = if req.reset {
                map.remove(&req.session_key);
                None
            } else {
                map.remove(&req.session_key)
            };
            match existing {
                Some(s)
                    if s.roots == supported_roots
                        && s.min_file_bytes == req.min_file_bytes
                        && s.max_file_bytes == req.max_file_bytes =>
                {
                    s
                }
                _ => init_session(req, &supported_roots),
            }
        };
        session.last_used = Instant::now();

        let mut scanned: u64 = 0;
        let mut candidate_buckets: u64 = 0;
        let mut matched_bytes: u64 = 0;
        let mut extents_deduped_files: u64 = 0;
        let mut extents_deduped_bytes: u64 = 0;
        let mut skipped_differs: u64 = 0;
        let mut skipped_unsupported: u64 = 0;
        let mut cancelled = false;
        let mut truncated = false;
        let mut done = false;
        let mut phase_label: &'static str = "walk";
        let mut next_cursor: Option<String> = None;

        // ---------------- Phase 1: Resumable Metadata Walk ----------------
        let mut transition_to_dedup = false;
        if let SessionPhase::Walk {
            ref mut pending_dirs,
            ref mut active_dir,
            ref mut by_size,
            ref mut total_tracked,
            ref mut truncated_walk,
        } = session.phase
        {
            let mut walked_this_round: usize = 0;
            loop {
                if cancel.load(Ordering::Acquire) {
                    cancelled = true;
                    break;
                }
                if walked_this_round >= req.max_walk_entries
                    || started.elapsed().as_millis() as u64 >= req.max_ms
                {
                    break;
                }
                if *total_tracked >= req.max_total_entries {
                    *truncated_walk = true;
                    truncated = true;
                    *active_dir = None;
                    pending_dirs.clear();
                    break;
                }

                let (mut cur, dfd) = match active_dir.take() {
                    Some(pd) => {
                        let Some(dfd) = open_dir_nofollow(&session.roots[pd.root_idx], &pd.rel_dir)
                        else {
                            continue;
                        };
                        let mut dst = MaybeUninit::<libc::stat>::uninit();
                        if unsafe { libc::fstat(dfd, dst.as_mut_ptr()) } != 0 {
                            unsafe { libc::close(dfd) };
                            continue;
                        }
                        let dst = unsafe { dst.assume_init() };
                        if (dst.st_mode & libc::S_IFMT) != libc::S_IFDIR
                            || dst.st_dev as u64 != pd.root_dev
                            || dst.st_ino as u64 != pd.dir_ino
                        {
                            unsafe { libc::close(dfd) };
                            continue;
                        }
                        if let Some(off) = pd.next_off {
                            if unsafe { libc::lseek(dfd, off, libc::SEEK_SET) } < 0 {
                                unsafe { libc::close(dfd) };
                                continue;
                            }
                        }
                        (pd, dfd)
                    }
                    None => {
                        let Some((root_idx, rel_dir, root_dev)) = pending_dirs.pop() else {
                            break;
                        };
                        let Some(dfd) = open_dir_nofollow(&session.roots[root_idx], &rel_dir) else {
                            continue;
                        };
                        let mut dst = MaybeUninit::<libc::stat>::uninit();
                        if unsafe { libc::fstat(dfd, dst.as_mut_ptr()) } != 0 {
                            unsafe { libc::close(dfd) };
                            continue;
                        }
                        let dst = unsafe { dst.assume_init() };
                        if (dst.st_mode & libc::S_IFMT) != libc::S_IFDIR
                            || dst.st_dev as u64 != root_dev
                        {
                            unsafe { libc::close(dfd) };
                            continue;
                        }
                        let pd = PartialDir {
                            root_idx,
                            rel_dir,
                            root_dev,
                            dir_ino: dst.st_ino as u64,
                            next_off: None,
                            entries_seen: 0,
                            subdirs: Vec::new(),
                        };
                        (pd, dfd)
                    }
                };

                let dirp = unsafe { libc::fdopendir(dfd) };
                if dirp.is_null() {
                    unsafe { libc::close(dfd) };
                    continue;
                }
                let dir_fd = unsafe { libc::dirfd(dirp) };
                let mut yielded_mid_dir = false;
                let mut hit_total_cap = false;
                loop {
                    if cancel.load(Ordering::Acquire) {
                        cancelled = true;
                        yielded_mid_dir = true;
                        break;
                    }
                    if walked_this_round >= req.max_walk_entries
                        || started.elapsed().as_millis() as u64 >= req.max_ms
                    {
                        yielded_mid_dir = true;
                        break;
                    }
                    if *total_tracked >= req.max_total_entries {
                        *truncated_walk = true;
                        truncated = true;
                        hit_total_cap = true;
                        break;
                    }
                    let ent = unsafe { libc::readdir(dirp) };
                    if ent.is_null() {
                        break;
                    }
                    #[cfg(test)]
                    {
                        TEST_COUNTERS
                            .lock()
                            .unwrap()
                            .entry(req.session_key.clone())
                            .or_default()
                            .readdir_calls += 1;
                    }
                    let d_off = unsafe { (*ent).d_off };
                    cur.next_off = Some(d_off);
                    cur.entries_seen += 1;
                    let cname = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) };
                    let bytes = cname.to_bytes();
                    if bytes == b"." || bytes == b".." || bytes == b".git" {
                        continue;
                    }
                    #[cfg(test)]
                    {
                        let hook_opt = TEST_READDIR_HOOKS
                            .lock()
                            .unwrap()
                            .get(&req.session_key)
                            .cloned();
                        if let Some(hook) = hook_opt {
                            hook(cur.entries_seen);
                        }
                    }
                    let Ok(cname_owned) = CString::new(bytes) else {
                        continue;
                    };
                    let mut st = MaybeUninit::<libc::stat>::uninit();
                    let rc = unsafe {
                        libc::fstatat(
                            dir_fd,
                            cname_owned.as_ptr(),
                            st.as_mut_ptr(),
                            libc::AT_SYMLINK_NOFOLLOW,
                        )
                    };
                    walked_this_round += 1;
                    scanned += 1;
                    if rc != 0 {
                        continue;
                    }
                    let st = unsafe { st.assume_init() };
                    if st.st_dev as u64 != cur.root_dev {
                        continue;
                    }
                    let mode = st.st_mode & libc::S_IFMT;
                    let child_rel = cur.rel_dir.join(OsStr::from_bytes(bytes));
                    if mode == libc::S_IFDIR {
                        if pending_dirs.len() + cur.subdirs.len() < req.max_total_entries {
                            cur.subdirs.push((cur.root_idx, child_rel, cur.root_dev));
                        } else {
                            *truncated_walk = true;
                            truncated = true;
                        }
                    } else if mode == libc::S_IFREG {
                        if st.st_nlink != 1 || st.st_size < 0 {
                            continue;
                        }
                        let sz = st.st_size as u64;
                        if sz < req.min_file_bytes || sz > req.max_file_bytes {
                            continue;
                        }
                        if *total_tracked >= req.max_total_entries {
                            *truncated_walk = true;
                            truncated = true;
                            hit_total_cap = true;
                            break;
                        }
                        by_size.entry((cur.root_dev, sz)).or_default().push(FileEntry {
                            root_idx: cur.root_idx,
                            rel: child_rel,
                            dev: cur.root_dev,
                            ino: st.st_ino as u64,
                            size: sz,
                        });
                        *total_tracked += 1;
                    }
                }
                unsafe { libc::closedir(dirp) };

                if hit_total_cap {
                    *active_dir = None;
                    pending_dirs.clear();
                    break;
                }
                if yielded_mid_dir {
                    *active_dir = Some(cur);
                    break;
                }
                // Push finished dir's subdirs in reverse sorted order so `.pop()` visits ascending.
                cur.subdirs.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
                for sd in cur.subdirs.into_iter().rev() {
                    pending_dirs.push(sd);
                }
            }

            if !cancelled && active_dir.is_none() && pending_dirs.is_empty() {
                transition_to_dedup = true;
            } else if !cancelled {
                phase_label = "walk";
                truncated = true;
                if let Some(ad) = active_dir.as_ref() {
                    next_cursor = Some(format!(
                        "walk:{}:{}#{}",
                        ad.root_idx,
                        ad.rel_dir.display(),
                        ad.entries_seen
                    ));
                } else if let Some((ri, rd, _)) = pending_dirs.last() {
                    next_cursor = Some(format!("walk:{}:{}", ri, rd.display()));
                }
            }
        }

        if transition_to_dedup {
            if let SessionPhase::Walk {
                by_size,
                truncated_walk,
                ..
            } = std::mem::replace(
                &mut session.phase,
                SessionPhase::Dedup {
                    buckets: Vec::new(),
                    bucket_idx: 0,
                    file_idx: 0,
                    known_hashes: HashMap::new(),
                    partial_hash: None,
                    partial_dedup: None,
                    truncated_walk: false,
                },
            ) {
                let mut buckets: Vec<DedupBucket> = Vec::new();
                for ((_dev, size), mut entries) in by_size {
                    if entries.len() < 2 {
                        continue;
                    }
                    entries.sort_by(|a, b| a.root_idx.cmp(&b.root_idx).then_with(|| a.rel.cmp(&b.rel)));
                    // Deduplicate identical inodes if concurrent directory mutations shifted entries across walk rounds.
                    let mut seen_inos = std::collections::HashSet::with_capacity(entries.len());
                    entries.retain(|e| seen_inos.insert((e.dev, e.ino)));
                    if entries.len() < 2 {
                        continue;
                    }
                    buckets.push(DedupBucket { size, entries });
                }
                buckets.sort_by(|a, b| {
                    b.size
                        .cmp(&a.size)
                        .then_with(|| a.entries[0].root_idx.cmp(&b.entries[0].root_idx))
                        .then_with(|| a.entries[0].rel.cmp(&b.entries[0].rel))
                });
                session.phase = SessionPhase::Dedup {
                    buckets,
                    bucket_idx: 0,
                    file_idx: 0,
                    known_hashes: HashMap::new(),
                    partial_hash: None,
                    partial_dedup: None,
                    truncated_walk,
                };
            }
        }

        // ---------------- Phase 2: Resumable Bucket Hashing & FIDEDUPERANGE ----------------
        if !cancelled {
            if let SessionPhase::Dedup {
                ref buckets,
                ref mut bucket_idx,
                ref mut file_idx,
                ref mut known_hashes,
                ref mut partial_hash,
                ref mut partial_dedup,
                truncated_walk,
            } = session.phase
            {
                phase_label = "dedup";
                candidate_buckets = buckets.len() as u64;
                if truncated_walk {
                    truncated = true;
                }
                let mut bytes_hashed_round: u64 = 0;
                let mut bytes_deduped_round: u64 = 0;
                let mut budget_hit = false;

                'outer: loop {
                    // 1. Finish any in-progress FIDEDUPERANGE file pair first.
                    if let Some(mut pd) = partial_dedup.take() {
                        let src_open = open_reg_nofollow(
                            &session.roots[pd.src.root_idx],
                            &pd.src.rel,
                            libc::O_RDONLY,
                            pd.src.dev,
                            pd.src.size,
                        );
                        let dst_open = open_reg_nofollow(
                            &session.roots[pd.dst.root_idx],
                            &pd.dst.rel,
                            libc::O_RDWR,
                            pd.dst.dev,
                            pd.dst.size,
                        )
                        .or_else(|| {
                            open_reg_nofollow(
                                &session.roots[pd.dst.root_idx],
                                &pd.dst.rel,
                                libc::O_RDONLY,
                                pd.dst.dev,
                                pd.dst.size,
                            )
                        });
                        match (src_open, dst_open) {
                            (Some((sfd, sst)), Some((dfd, dst))) => {
                                if sst.st_ino == dst.st_ino {
                                    unsafe {
                                        libc::close(dfd);
                                        libc::close(sfd);
                                    }
                                } else {
                                    let mut pair_aborted = false;
                                    let mut yielded = false;
                                    while pd.offset < pd.src.size {
                                        if cancel.load(Ordering::Acquire) {
                                            cancelled = true;
                                            yielded = true;
                                            break;
                                        }
                                        if bytes_deduped_round >= req.max_dedup_bytes
                                            || started.elapsed().as_millis() as u64 >= req.max_ms
                                        {
                                            budget_hit = true;
                                            yielded = true;
                                            break;
                                        }
                                        let rem = pd.src.size - pd.offset;
                                        let chunk = if rem > DEDUP_CHUNK_BYTES {
                                            (DEDUP_CHUNK_BYTES / block_size).max(1) * block_size
                                        } else {
                                            rem
                                        };
                                        match dedupe_chunk(sfd, dfd, pd.offset, chunk) {
                                            Ok((deduped, FILE_DEDUPE_RANGE_SAME)) => {
                                                let step = if deduped > 0 { deduped } else { chunk };
                                                pd.offset = pd.offset.saturating_add(step);
                                                pd.deduped_for_file =
                                                    pd.deduped_for_file.saturating_add(deduped);
                                                extents_deduped_bytes =
                                                    extents_deduped_bytes.saturating_add(deduped);
                                                bytes_deduped_round =
                                                    bytes_deduped_round.saturating_add(step);
                                            }
                                            Ok((_, FILE_DEDUPE_RANGE_DIFFERS)) => {
                                                skipped_differs += 1;
                                                pair_aborted = true;
                                                break;
                                            }
                                            Ok((_, st)) => {
                                                let _ = st;
                                                skipped_unsupported += 1;
                                                pair_aborted = true;
                                                break;
                                            }
                                            Err(_) => {
                                                skipped_unsupported += 1;
                                                pair_aborted = true;
                                                break;
                                            }
                                        }
                                    }
                                    unsafe {
                                        libc::close(dfd);
                                        libc::close(sfd);
                                    }
                                    if yielded {
                                        *partial_dedup = Some(pd);
                                        break 'outer;
                                    }
                                    if !pair_aborted && pd.deduped_for_file > 0 {
                                        extents_deduped_files += 1;
                                    }
                                }
                            }
                            (s, d) => {
                                if let Some((fd, _)) = s {
                                    unsafe { libc::close(fd) };
                                }
                                if let Some((fd, _)) = d {
                                    unsafe { libc::close(fd) };
                                }
                            }
                        }
                    }

                    if *bucket_idx >= buckets.len() {
                        done = true;
                        phase_label = "done";
                        break 'outer;
                    }
                    let bucket = &buckets[*bucket_idx];
                    if *file_idx >= bucket.entries.len() {
                        *bucket_idx += 1;
                        *file_idx = 0;
                        known_hashes.clear();
                        *partial_hash = None;
                        continue;
                    }
                    if cancel.load(Ordering::Acquire) {
                        cancelled = true;
                        break 'outer;
                    }
                    if bytes_hashed_round >= req.max_bytes_hashed
                        || bytes_deduped_round >= req.max_dedup_bytes
                        || started.elapsed().as_millis() as u64 >= req.max_ms
                    {
                        break 'outer;
                    }

                    let entry = &bucket.entries[*file_idx];
                    let Some((fd, st)) = open_reg_nofollow(
                        &session.roots[entry.root_idx],
                        &entry.rel,
                        libc::O_RDONLY,
                        entry.dev,
                        entry.size,
                    ) else {
                        *partial_hash = None;
                        *file_idx += 1;
                        continue;
                    };
                    let mut file = unsafe { File::from_raw_fd(fd) };

                    let mut ph = match partial_hash.take() {
                        Some(p)
                            if p.file_idx == *file_idx
                                && p.dev == st.st_dev as u64
                                && p.ino == st.st_ino as u64
                                && p.size == st.st_size as u64
                                && p.mtime_sec == st.st_mtime as i64
                                && p.mtime_nsec == st.st_mtime_nsec as i64 =>
                        {
                            if file.seek(SeekFrom::Start(p.offset)).is_ok() {
                                p
                            } else {
                                PartialHash {
                                    file_idx: *file_idx,
                                    dev: st.st_dev as u64,
                                    ino: st.st_ino as u64,
                                    size: st.st_size as u64,
                                    mtime_sec: st.st_mtime as i64,
                                    mtime_nsec: st.st_mtime_nsec as i64,
                                    offset: 0,
                                    hasher: Sha256::new(),
                                }
                            }
                        }
                        _ => PartialHash {
                            file_idx: *file_idx,
                            dev: st.st_dev as u64,
                            ino: st.st_ino as u64,
                            size: st.st_size as u64,
                            mtime_sec: st.st_mtime as i64,
                            mtime_nsec: st.st_mtime_nsec as i64,
                            offset: 0,
                            hasher: Sha256::new(),
                        },
                    };

                    let mut buf = vec![0u8; HASH_CHUNK_BYTES];
                    let mut hash_finished = false;
                    let mut hash_failed = false;
                    loop {
                        if cancel.load(Ordering::Acquire) {
                            cancelled = true;
                            break;
                        }
                        if bytes_hashed_round >= req.max_bytes_hashed
                            || started.elapsed().as_millis() as u64 >= req.max_ms
                        {
                            budget_hit = true;
                            break;
                        }
                        let to_read = ((ph.size.saturating_sub(ph.offset)) as usize)
                            .min(HASH_CHUNK_BYTES);
                        if to_read == 0 {
                            hash_finished = true;
                            break;
                        }
                        match file.read(&mut buf[..to_read]) {
                            Ok(0) => {
                                // File shrunk concurrently; skip safely.
                                hash_failed = true;
                                break;
                            }
                            Ok(n) => {
                                ph.hasher.update(&buf[..n]);
                                ph.offset += n as u64;
                                bytes_hashed_round += n as u64;
                                if ph.offset >= ph.size {
                                    hash_finished = true;
                                    break;
                                }
                            }
                            Err(_) => {
                                hash_failed = true;
                                break;
                            }
                        }
                    }
                    drop(file);

                    if cancelled || (budget_hit && !hash_finished && !hash_failed) {
                        *partial_hash = Some(ph);
                        break 'outer;
                    }
                    if hash_failed {
                        *file_idx += 1;
                        continue;
                    }
                    let digest: [u8; 32] = ph.hasher.finalize().into();
                    *file_idx += 1;

                    if let Some(donor) = known_hashes.get(&digest).cloned() {
                        if donor.ino != entry.ino {
                            matched_bytes = matched_bytes.saturating_add(entry.size);
                            *partial_dedup = Some(PartialDedup {
                                src: donor,
                                dst: entry.clone(),
                                offset: 0,
                                deduped_for_file: 0,
                            });
                        }
                    } else {
                        known_hashes.insert(digest, entry.clone());
                    }
                }

                if !done && !cancelled && *bucket_idx < buckets.len() {
                    let b = &buckets[*bucket_idx];
                    let off = partial_hash.as_ref().map(|p| p.offset).unwrap_or(0);
                    next_cursor = Some(format!(
                        "bucket:{}:{}#{}@{}",
                        b.size,
                        b.entries[0].rel.display(),
                        *file_idx,
                        off
                    ));
                }
            }
        }

        // Persist resumable state if unfinished; drop it on completion or explicit cancel.
        if done || cancelled {
            SESSIONS.lock().unwrap().remove(&req.session_key);
        } else {
            SESSIONS.lock().unwrap().insert(req.session_key.clone(), session);
        }

        let free_after = statvfs_free_bytes(first_root);
        DedupReport {
            supported: true,
            reason: None,
            phase: phase_label,
            done,
            scanned,
            candidate_buckets,
            matched_bytes,
            extents_deduped_files,
            extents_deduped_bytes,
            skipped_differs,
            skipped_unsupported,
            free_before_bytes: free_before,
            free_after_bytes: free_after,
            next_cursor,
            cancelled,
            truncated,
            ms: started.elapsed().as_millis() as u64,
        }
    }
}

pub(crate) fn run_round_with_cancel(req: &DedupRequest, cancel: &Arc<AtomicBool>) -> DedupReport {
    let started = Instant::now();
    #[cfg(all(test, target_os = "linux"))]
    {
        if let Some(barrier) = linux_impl::TEST_PRE_RUN_BARRIERS
            .lock()
            .unwrap()
            .remove(&req.session_key)
        {
            barrier.wait();
        }
    }
    if cancel.load(Ordering::Acquire) {
        return DedupReport::cancelled_report(started.elapsed().as_millis() as u64);
    }
    #[cfg(target_os = "macos")]
    {
        let _ = req;
        return DedupReport::unsupported(
            "apfs-inplace-unsupported",
            started.elapsed().as_millis() as u64,
        );
    }
    #[cfg(target_os = "linux")]
    {
        let _ = started;
        return linux_impl::run_round(req, cancel);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = req;
        return DedupReport::unsupported(
            "unsupported-platform",
            started.elapsed().as_millis() as u64,
        );
    }
}

pub(crate) fn run_round(req: &DedupRequest) -> DedupReport {
    let cancel_reg = register_cancel(&req.session_key);
    run_round_with_cancel(req, cancel_reg.flag())
}

pub(crate) fn run_json_with_cancel(a: &Value, cancel: &Arc<AtomicBool>) -> Result<Value, String> {
    let req = DedupRequest::from_json(a)?;
    Ok(run_round_with_cancel(&req, cancel).to_json())
}

pub(crate) fn run_json(a: &Value) -> Result<Value, String> {
    let req = DedupRequest::from_json(a)?;
    Ok(run_round(&req).to_json())
}

pub(crate) fn cancel_json(a: &Value) -> Result<Value, String> {
    if a.get("all").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(json!({ "cancelled": cancel_all() }));
    }
    let key = a
        .get("sessionKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    Ok(json!({ "cancelled": cancel_session(key) }))
}

#[cfg(test)]
#[allow(dead_code)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::RwLock;

    /// Tests that invoke process-global `cancel_all()` or clear `VOLUME_SUPPORT` hold a write lock;
    /// all other dedup tests hold a read lock so parallel `cargo test` runs never cancel each other.
    static TEST_GLOBAL_LOCK: LazyLock<RwLock<()>> = LazyLock::new(|| RwLock::new(()));

    fn make_temp_dir(tag: &str) -> PathBuf {
        let base = std::env::var("STILLFAIL_DEDUP_TEST_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        let mut rnd = [0u8; 6];
        let _ = getrandom::fill(&mut rnd);
        let dir = base.join(format!("sf-dedup-test-{tag}-{}", hex::encode(rnd)));
        fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_apfs_returns_inplace_unsupported_without_touching_files() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        let dir = make_temp_dir("apfs");
        let a = dir.join("a.bin");
        let b = dir.join("b.bin");
        let data = vec![0x42u8; 64 * 1024];
        fs::write(&a, &data).unwrap();
        fs::write(&b, &data).unwrap();
        let meta_a_before = fs::metadata(&a).unwrap();
        let meta_b_before = fs::metadata(&b).unwrap();

        let req = DedupRequest::from_json(&json!({
            "sessionKey": "apfs-test",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let rep = run_round(&req);
        assert!(!rep.supported);
        assert_eq!(rep.reason.as_deref(), Some("apfs-inplace-unsupported"));
        assert_eq!(rep.extents_deduped_files, 0);
        assert_eq!(rep.extents_deduped_bytes, 0);
        assert_eq!(fs::metadata(&a).unwrap().modified().unwrap(), meta_a_before.modified().unwrap());
        assert_eq!(fs::metadata(&b).unwrap().modified().unwrap(), meta_b_before.modified().unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_tmpfs_reports_reflink_unsupported() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        let shm = Path::new("/dev/shm");
        if !shm.is_dir() {
            return;
        }
        let mut rnd = [0u8; 6];
        let _ = getrandom::fill(&mut rnd);
        let dir = shm.join(format!("sf-dedup-tmpfs-{}", hex::encode(rnd)));
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let data = vec![0xABu8; 64 * 1024];
        fs::write(dir.join("a.bin"), &data).unwrap();
        fs::write(dir.join("b.bin"), &data).unwrap();
        let req = DedupRequest::from_json(&json!({
            "sessionKey": "tmpfs-test",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let rep = run_round(&req);
        assert!(!rep.supported);
        assert_eq!(rep.reason.as_deref(), Some("fs-reflink-unsupported"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_resumable_walk_and_oversized_pair_and_invariants() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        use std::ffi::CString;
        use std::io::Read;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::MetadataExt;

        let dir = make_temp_dir("linux-reflink");
        // Skip gracefully if test dir is not on a reflink FS (CI sets STILLFAIL_DEDUP_TEST_DIR on Btrfs/XFS).
        let probe_req = DedupRequest::from_json(&json!({
            "sessionKey": "probe-only",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let probe_rep = run_round(&probe_req);
        if !probe_rep.supported {
            assert!(
                std::env::var("STILLFAIL_DEDUP_REQUIRE_REFLINK").ok().as_deref() != Some("1"),
                "STILLFAIL_DEDUP_REQUIRE_REFLINK=1 but probe returned unsupported: {:?}",
                probe_rep.reason
            );
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        // 1. Cross-walk-boundary pairing (maxWalkEntries = 10 across 28 files; first & last are identical 128 KiB).
        let walk_dir = dir.join("walk");
        fs::create_dir_all(walk_dir.join(".git")).unwrap();
        let shared = (0..128 * 1024).map(|i| ((i * 31) & 0xFF) as u8).collect::<Vec<u8>>();
        let first_p = walk_dir.join("000_first.bin");
        let last_p = walk_dir.join("029_last.bin");
        fs::write(&first_p, &shared).unwrap();
        for i in 1..28 {
            let mut uniq = vec![(i as u8).wrapping_mul(17); 32 * 1024];
            uniq[0] = i as u8;
            fs::write(walk_dir.join(format!("{i:03}_mid.bin")), &uniq).unwrap();
        }
        fs::write(&last_p, &shared).unwrap();
        // Also place an identical copy inside .git/, a symlink, and a hardlink pair -> all MUST be skipped.
        fs::write(walk_dir.join(".git/dup.bin"), &shared).unwrap();
        std::os::unix::fs::symlink(&first_p, walk_dir.join("001_sym.bin")).unwrap();
        let hl1 = walk_dir.join("002_hl1.bin");
        let hl2 = walk_dir.join("003_hl2.bin");
        fs::write(&hl1, &shared).unwrap();
        fs::hard_link(&hl1, &hl2).unwrap();

        // Set xattr on last_p and hold an open FD across dedup to assert full metadata + FD preservation.
        let last_c = CString::new(last_p.as_os_str().as_bytes()).unwrap();
        let xname = CString::new("user.sf_dedup_test").unwrap();
        let xval = b"preserve-me";
        let xattr_set = unsafe {
            libc::setxattr(
                last_c.as_ptr(),
                xname.as_ptr(),
                xval.as_ptr().cast(),
                xval.len(),
                0,
            ) == 0
        };
        let meta_before = fs::metadata(&last_p).unwrap();
        let mut open_fd = fs::File::open(&last_p).unwrap();

        let mut rounds = 0;
        let mut total_deduped_files = 0;
        let mut total_deduped_bytes = 0;
        let mut saw_walk_yield = false;
        loop {
            rounds += 1;
            assert!(rounds <= 12, "walk+dedup should finish within 12 bounded rounds");
            let req = DedupRequest::from_json(&json!({
                "sessionKey": "walk-boundary",
                "roots": [walk_dir.to_string_lossy()],
                "reset": rounds == 1,
                "maxWalkEntries": 10
            }))
            .unwrap();
            let rep = run_round(&req);
            assert!(rep.supported);
            if rep.phase == "walk" && !rep.done {
                saw_walk_yield = true;
            }
            total_deduped_files += rep.extents_deduped_files;
            total_deduped_bytes += rep.extents_deduped_bytes;
            if rep.done {
                break;
            }
        }
        assert!(saw_walk_yield, "must yield across maxWalkEntries boundary");
        assert_eq!(total_deduped_files, 1, "only 000_first & 029_last should pair (hardlinks/symlink/.git skipped)");
        assert_eq!(total_deduped_bytes, shared.len() as u64);

        // Verify inode, mtime, ctime, xattr, and open FD are completely preserved.
        let meta_after = fs::metadata(&last_p).unwrap();
        assert_eq!(meta_before.ino(), meta_after.ino());
        assert_eq!(meta_before.mtime(), meta_after.mtime());
        assert_eq!(meta_before.mtime_nsec(), meta_after.mtime_nsec());
        assert_eq!(meta_before.nlink(), 1);
        if xattr_set {
            let mut got = [0u8; 32];
            let n = unsafe {
                libc::getxattr(
                    last_c.as_ptr(),
                    xname.as_ptr(),
                    got.as_mut_ptr().cast(),
                    got.len(),
                )
            };
            assert_eq!(n as usize, xval.len());
            assert_eq!(&got[..xval.len()], xval);
        }
        let mut read_back = Vec::new();
        open_fd.read_to_end(&mut read_back).unwrap();
        assert_eq!(read_back, shared);

        // 2. Oversized candidate pair (> maxBytesHashed per round) completes cleanly across rounds.
        let big_dir = dir.join("big");
        fs::create_dir_all(&big_dir).unwrap();
        let big = (0..4 * 1024 * 1024).map(|i| ((i * 13 + 7) & 0xFF) as u8).collect::<Vec<u8>>();
        fs::write(big_dir.join("a.bin"), &big).unwrap();
        fs::write(big_dir.join("b.bin"), &big).unwrap();
        let mut big_rounds = 0;
        let mut big_deduped = 0;
        let mut big_files = 0;
        loop {
            big_rounds += 1;
            assert!(big_rounds <= 10, "resumable oversized pair should converge");
            let req = DedupRequest::from_json(&json!({
                "sessionKey": "oversized-pair",
                "roots": [big_dir.to_string_lossy()],
                "reset": big_rounds == 1,
                "maxBytesHashed": 3 * 1024 * 1024
            }))
            .unwrap();
            let rep = run_round(&req);
            assert!(rep.supported);
            big_deduped += rep.extents_deduped_bytes;
            big_files += rep.extents_deduped_files;
            if rep.done {
                break;
            }
        }
        assert!(big_rounds >= 3, "4 MiB + 4 MiB pair with 3 MiB budget must span >= 3 rounds, took {big_rounds}");
        assert_eq!(big_files, 1);
        assert_eq!(big_deduped, big.len() as u64);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_fideduperange_differs_and_cancel_safety() {
        let _guard = TEST_GLOBAL_LOCK.write().unwrap();
        use std::os::fd::AsRawFd;

        let dir = make_temp_dir("differs-cancel");
        let probe_req = DedupRequest::from_json(&json!({
            "sessionKey": "probe-differs",
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let probe_rep = run_round(&probe_req);
        if !probe_rep.supported {
            assert!(
                std::env::var("STILLFAIL_DEDUP_REQUIRE_REFLINK").ok().as_deref() != Some("1"),
                "STILLFAIL_DEDUP_REQUIRE_REFLINK=1 but probe returned unsupported: {:?}",
                probe_rep.reason
            );
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        // 1. Direct kernel FIDEDUPERANGE on two equal-size differing files MUST return FILE_DEDUPE_RANGE_DIFFERS
        // and leave both files byte-for-byte intact.
        let fa_path = dir.join("diff_a.bin");
        let fb_path = dir.join("diff_b.bin");
        let buf_a = vec![0x11u8; 64 * 1024];
        let buf_b = vec![0x22u8; 64 * 1024];
        fs::write(&fa_path, &buf_a).unwrap();
        fs::write(&fb_path, &buf_b).unwrap();
        {
            let fa = fs::File::open(&fa_path).unwrap();
            let fb = fs::OpenOptions::new().read(true).write(true).open(&fb_path).unwrap();
            let (bytes_deduped, status) =
                linux_impl::dedupe_chunk(fa.as_raw_fd(), fb.as_raw_fd(), 0, buf_a.len() as u64)
                    .expect("FIDEDUPERANGE ioctl should succeed with DIFFERS status");
            assert_eq!(status, 1, "expected FILE_DEDUPE_RANGE_DIFFERS (1)");
            assert_eq!(bytes_deduped, 0);
        }
        assert_eq!(fs::read(&fa_path).unwrap(), buf_a);
        assert_eq!(fs::read(&fb_path).unwrap(), buf_b);

        // 2. End-to-end run_round on differing equal-size files produces 0 dedup and preserves bytes.
        let rep = run_round(
            &DedupRequest::from_json(&json!({
                "sessionKey": "differs-e2e",
                "roots": [dir.to_string_lossy()],
                "reset": true
            }))
            .unwrap(),
        );
        assert!(rep.supported);
        assert!(rep.done);
        assert_eq!(rep.matched_bytes, 0);
        assert_eq!(rep.extents_deduped_files, 0);
        assert_eq!(rep.extents_deduped_bytes, 0);

        // 3. Cancellation flag aborts resumable round immediately without corrupting files.
        let cdir = dir.join("cancel");
        fs::create_dir_all(&cdir).unwrap();
        let dup = vec![0x77u8; 64 * 1024];
        fs::write(cdir.join("x.bin"), &dup).unwrap();
        fs::write(cdir.join("y.bin"), &dup).unwrap();
        let cancel_flag = Arc::new(AtomicBool::new(true));
        let creq = DedupRequest::from_json(&json!({
            "sessionKey": "cancel-test",
            "roots": [cdir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let crep = linux_impl::run_round(&creq, &cancel_flag);
        assert!(crep.supported);
        assert!(crep.cancelled);
        assert!(!crep.done);
        assert_eq!(crep.extents_deduped_files, 0);
        assert_eq!(fs::read(cdir.join("x.bin")).unwrap(), dup);
        assert_eq!(fs::read(cdir.join("y.bin")).unwrap(), dup);

        // Also exercise register_cancel / cancel_session / cancel_all APIs.
        let reg = register_cancel("cancel-api");
        assert!(cancel_session("cancel-api"));
        assert!(reg.flag().load(Ordering::Acquire));
        assert!(cancel_all() >= 1);
        drop(reg);
        assert!(!cancel_session("cancel-api"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_submit_to_worker_cancel_barrier_zero_io_and_key_reuse() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        use std::sync::Barrier;

        let dir = make_temp_dir("cancel-barrier");
        let data = vec![0x33u8; 64 * 1024];
        fs::write(dir.join("a.bin"), &data).unwrap();
        fs::write(dir.join("b.bin"), &data).unwrap();

        let key = "ws:cancel-barrier-race";
        let req = DedupRequest::from_json(&json!({
            "sessionKey": key,
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();

        // Test BOTH first submission for a brand-new key AND reuse of the same key:
        // register_cancel happens before worker start; foreground cancel arrives while worker is
        // parked at the pre-execution barrier; worker MUST observe cancel and perform 0 I/O.
        for attempt in 0..2 {
            linux_impl::TEST_COUNTERS.lock().unwrap().remove(key);
            let reg = register_cancel(key);
            let barrier = Arc::new(Barrier::new(2));
            let b_worker = barrier.clone();
            let req_worker = req.clone();
            let worker = std::thread::spawn(move || {
                b_worker.wait();
                let rep = run_round_with_cancel(&req_worker, reg.flag());
                drop(reg);
                rep
            });
            // Foreground cancel fires BEFORE worker crosses barrier into run_round_with_cancel.
            assert!(
                cancel_session(key),
                "attempt {attempt}: cancel_session must find pre-registered handle"
            );
            barrier.wait();
            let rep = worker.join().expect("worker join");
            assert!(rep.cancelled, "attempt {attempt}: worker must report cancelled");
            assert!(!rep.done, "attempt {attempt}: cancelled round must not report done");
            assert_eq!(rep.scanned, 0);
            assert_eq!(rep.extents_deduped_files, 0);
            let counters = linux_impl::TEST_COUNTERS
                .lock()
                .unwrap()
                .get(key)
                .copied()
                .unwrap_or_default();
            assert_eq!(
                counters.probe_calls, 0,
                "attempt {attempt}: pre-cancelled round must not issue probe I/O"
            );
            assert_eq!(
                counters.readdir_calls, 0,
                "attempt {attempt}: pre-cancelled round must not issue readdir I/O"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_wide_dir_streaming_readdir_budget_and_cancel() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        let dir = make_temp_dir("wide-dir");
        let probe_rep = run_round(
            &DedupRequest::from_json(&json!({
                "sessionKey": "probe-wide-dir",
                "roots": [dir.to_string_lossy()],
                "reset": true
            }))
            .unwrap(),
        );
        if !probe_rep.supported {
            assert!(
                std::env::var("STILLFAIL_DEDUP_REQUIRE_REFLINK").ok().as_deref() != Some("1"),
                "STILLFAIL_DEDUP_REQUIRE_REFLINK=1 but probe returned unsupported: {:?}",
                probe_rep.reason
            );
            let _ = fs::remove_dir_all(&dir);
            return;
        }

        // Populate ONE flat wide directory with 4,000 tiny filler files plus 2 identical 64 KiB files.
        let wide = dir.join("flat4000");
        fs::create_dir_all(&wide).unwrap();
        let dup = (0..64 * 1024).map(|i| ((i * 19 + 5) & 0xFF) as u8).collect::<Vec<u8>>();
        fs::write(wide.join("0000_dup_a.bin"), &dup).unwrap();
        for i in 0..4000usize {
            fs::write(wide.join(format!("tiny_{i:04}.txt")), b"x").unwrap();
        }
        fs::write(wide.join("zzzz_dup_b.bin"), &dup).unwrap();

        // 1. maxWalkEntries=1 MUST NOT enumerate the whole 4,002-entry directory in round 1.
        let key_budget = "ws:wide-dir-budget-1";
        linux_impl::TEST_COUNTERS.lock().unwrap().remove(key_budget);
        let rep1 = run_round(
            &DedupRequest::from_json(&json!({
                "sessionKey": key_budget,
                "roots": [wide.to_string_lossy()],
                "reset": true,
                "maxWalkEntries": 1
            }))
            .unwrap(),
        );
        let c1 = linux_impl::TEST_COUNTERS
            .lock()
            .unwrap()
            .get(key_budget)
            .copied()
            .unwrap_or_default();
        assert!(rep1.supported);
        assert_eq!(rep1.phase, "walk");
        assert!(!rep1.done);
        assert_eq!(rep1.scanned, 1);
        assert!(
            c1.readdir_calls <= 4,
            "maxWalkEntries=1 on 4002-entry dir must bound readdir calls (got {})",
            c1.readdir_calls
        );

        // 2. Mid-directory cancel triggered via streaming readdir hook aborts immediately.
        let key_cancel = "ws:wide-dir-mid-cancel";
        linux_impl::TEST_COUNTERS.lock().unwrap().remove(key_cancel);
        linux_impl::TEST_READDIR_HOOKS.lock().unwrap().insert(
            key_cancel.to_string(),
            Arc::new(move |seen| {
                if seen >= 25 {
                    let _ = cancel_session(key_cancel);
                }
            }),
        );
        let rep_cancel = run_round(
            &DedupRequest::from_json(&json!({
                "sessionKey": key_cancel,
                "roots": [wide.to_string_lossy()],
                "reset": true,
                "maxWalkEntries": 50000
            }))
            .unwrap(),
        );
        linux_impl::TEST_READDIR_HOOKS.lock().unwrap().remove(key_cancel);
        let c_cancel = linux_impl::TEST_COUNTERS
            .lock()
            .unwrap()
            .get(key_cancel)
            .copied()
            .unwrap_or_default();
        assert!(rep_cancel.cancelled, "mid-dir hook cancel must abort wide walk");
        assert!(
            c_cancel.readdir_calls <= 40,
            "mid-dir cancel must stop readdir early (got {} out of 4002)",
            c_cancel.readdir_calls
        );

        // 3. Multi-round streaming walk (maxWalkEntries=750) visits every entry without duplicates
        // or misses and deduplicates both 64 KiB files.
        let key_resume = "ws:wide-dir-resume";
        let mut rounds = 0;
        let mut total_scanned = 0;
        let mut total_deduped_files = 0;
        let mut total_deduped_bytes = 0;
        loop {
            rounds += 1;
            assert!(rounds <= 20, "wide-dir streaming walk must converge");
            let rep = run_round(
                &DedupRequest::from_json(&json!({
                    "sessionKey": key_resume,
                    "roots": [wide.to_string_lossy()],
                    "reset": rounds == 1,
                    "maxWalkEntries": 750
                }))
                .unwrap(),
            );
            assert!(rep.supported);
            total_scanned += rep.scanned;
            total_deduped_files += rep.extents_deduped_files;
            total_deduped_bytes += rep.extents_deduped_bytes;
            if rep.done {
                break;
            }
        }
        assert!(rounds >= 5, "4002 entries at 750/round should span >= 5 rounds, took {rounds}");
        assert_eq!(total_scanned, 4002, "streaming walk must visit all 4002 entries exactly once");
        assert_eq!(total_deduped_files, 1);
        assert_eq!(total_deduped_bytes, dup.len() as u64);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_transient_probe_error_recovers_without_poisoning_support() {
        let _guard = TEST_GLOBAL_LOCK.write().unwrap();
        use std::os::unix::fs::MetadataExt;

        let dir = make_temp_dir("probe-recover");
        let data = (0..64 * 1024).map(|i| ((i * 23 + 1) & 0xFF) as u8).collect::<Vec<u8>>();
        fs::write(dir.join("p1.bin"), &data).unwrap();
        fs::write(dir.join("p2.bin"), &data).unwrap();

        let dev = fs::metadata(&dir).unwrap().dev();
        let key = "ws:probe-transient-recover";
        linux_impl::test_clear_volume_cache(dev);
        linux_impl::TEST_INJECT_PROBE_ERROR
            .lock()
            .unwrap()
            .insert(key.to_string(), "probe write a failed: errno=28".to_string());

        let req = DedupRequest::from_json(&json!({
            "sessionKey": key,
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();

        // Round 1: transient probe error MUST NOT return supported=false or poison volume cache.
        let rep1 = run_round(&req);
        assert!(rep1.supported, "transient probe error must keep supported=true");
        assert_eq!(rep1.phase, "error");
        assert!(rep1.done);
        assert!(rep1.reason.as_deref().unwrap_or("").contains("errno=28"));
        assert_eq!(rep1.extents_deduped_files, 0);

        // Round 2: transient condition clears; subsequent round probes cleanly and succeeds.
        let rep2 = run_round(&req);
        if !rep2.supported {
            assert!(
                std::env::var("STILLFAIL_DEDUP_REQUIRE_REFLINK").ok().as_deref() != Some("1"),
                "STILLFAIL_DEDUP_REQUIRE_REFLINK=1 but round 2 returned unsupported: {:?}",
                rep2.reason
            );
        } else {
            assert!(rep2.done);
            assert_eq!(rep2.extents_deduped_files, 1);
            assert_eq!(rep2.extents_deduped_bytes, data.len() as u64);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_shell_call_dedup_preempted_before_worker_start_zero_io() {
        use std::ffi::c_void;
        use std::sync::{Barrier, mpsc};

        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        let dir = make_temp_dir("shell-call-preempt");
        let shell_dir = dir.join("shell-data");
        let data = vec![0x44u8; 64 * 1024];
        fs::write(dir.join("a.bin"), &data).unwrap();
        fs::write(dir.join("b.bin"), &data).unwrap();

        let (tx, rx) = mpsc::channel::<(u64, String, String)>();
        let tx_box = Box::new(tx);
        let ctx_ptr = Box::into_raw(tx_box) as *mut c_void;

        extern "C" fn on_complete(
            ctx: *mut c_void,
            id: u64,
            json_ptr: *const u8,
            json_len: usize,
            err_ptr: *const u8,
            err_len: usize,
            _b: *const u8,
            _blen: usize,
            _has: u8,
        ) {
            let tx = unsafe { &*(ctx as *const mpsc::Sender<(u64, String, String)>) };
            let j = if !json_ptr.is_null() && json_len > 0 {
                String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(json_ptr, json_len) })
                    .into_owned()
            } else {
                String::new()
            };
            let e = if !err_ptr.is_null() && err_len > 0 {
                String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(err_ptr, err_len) })
                    .into_owned()
            } else {
                String::new()
            };
            let _ = tx.send((id, j, e));
        }

        let shell = crate::Shell::start(shell_dir, on_complete, ctx_ptr).expect("start shell");
        let key = "ws:shell-call-preempt";
        linux_impl::TEST_COUNTERS.lock().unwrap().remove(key);
        let barrier = Arc::new(Barrier::new(2));
        linux_impl::TEST_PRE_RUN_BARRIERS
            .lock()
            .unwrap()
            .insert(key.to_string(), barrier.clone());

        let dedup_args = serde_json::to_vec(&json!({
            "sessionKey": key,
            "roots": [dir.to_string_lossy()],
            "reset": true
        }))
        .unwrap();
        let cancel_args = serde_json::to_vec(&json!({ "sessionKey": key })).unwrap();

        // Submit fs.dedup (registers cancel handle synchronously before spawning), then immediately
        // submit fs.dedup_cancel (applies cancel synchronously before worker crosses barrier).
        shell.call(1, "fs.dedup".to_string(), &dedup_args, None);
        shell.call(2, "fs.dedup_cancel".to_string(), &cancel_args, None);
        barrier.wait();

        let mut dedup_rep: Option<Value> = None;
        let mut cancel_rep: Option<Value> = None;
        for _ in 0..2 {
            let (id, j, e) = rx.recv_timeout(std::time::Duration::from_secs(10)).expect("shell reply");
            assert!(e.is_empty(), "call {id} error: {e}");
            let v: Value = serde_json::from_str(&j).expect("parse json");
            if id == 1 {
                dedup_rep = Some(v);
            } else if id == 2 {
                cancel_rep = Some(v);
            }
        }

        let crep = cancel_rep.expect("cancel reply");
        assert_eq!(crep.get("cancelled").and_then(Value::as_bool), Some(true));
        let drep = dedup_rep.expect("dedup reply");
        assert_eq!(drep.get("cancelled").and_then(Value::as_bool), Some(true));
        assert_eq!(drep.get("done").and_then(Value::as_bool), Some(false));
        assert_eq!(drep.get("scanned").and_then(Value::as_u64), Some(0));
        let counters = linux_impl::TEST_COUNTERS
            .lock()
            .unwrap()
            .get(key)
            .copied()
            .unwrap_or_default();
        assert_eq!(counters.probe_calls, 0, "preempted Shell::call fs.dedup must issue 0 probe I/O");
        assert_eq!(counters.readdir_calls, 0, "preempted Shell::call fs.dedup must issue 0 readdir I/O");

        drop(shell);
        unsafe { drop(Box::from_raw(ctx_ptr as *mut mpsc::Sender<(u64, String, String)>)) };
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_mixed_supported_and_unsupported_roots_only_walks_supported() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        let shm = Path::new("/dev/shm");
        if !shm.is_dir() {
            return;
        }
        let btrfs_dir = make_temp_dir("mixed-btrfs");
        let probe_rep = run_round(
            &DedupRequest::from_json(&json!({
                "sessionKey": "probe-mixed-btrfs",
                "roots": [btrfs_dir.to_string_lossy()],
                "reset": true
            }))
            .unwrap(),
        );
        if !probe_rep.supported {
            assert!(
                std::env::var("STILLFAIL_DEDUP_REQUIRE_REFLINK").ok().as_deref() != Some("1"),
                "STILLFAIL_DEDUP_REQUIRE_REFLINK=1 but probe returned unsupported: {:?}",
                probe_rep.reason
            );
            let _ = fs::remove_dir_all(&btrfs_dir);
            return;
        }
        let mut rnd = [0u8; 6];
        let _ = getrandom::fill(&mut rnd);
        let tmpfs_dir = shm.join(format!("sf-dedup-mixed-tmpfs-{}", hex::encode(rnd)));
        if fs::create_dir_all(&tmpfs_dir).is_err() {
            let _ = fs::remove_dir_all(&btrfs_dir);
            return;
        }

        let dup = (0..64 * 1024).map(|i| ((i * 11 + 3) & 0xFF) as u8).collect::<Vec<u8>>();
        fs::write(tmpfs_dir.join("t1.bin"), &dup).unwrap();
        fs::write(tmpfs_dir.join("t2.bin"), &dup).unwrap();
        fs::write(tmpfs_dir.join("t3.bin"), &dup).unwrap();
        fs::write(btrfs_dir.join("b1.bin"), &dup).unwrap();
        fs::write(btrfs_dir.join("b2.bin"), &dup).unwrap();

        let rep = run_round(
            &DedupRequest::from_json(&json!({
                "sessionKey": "mixed-roots-test",
                "roots": [tmpfs_dir.to_string_lossy(), btrfs_dir.to_string_lossy()],
                "reset": true
            }))
            .unwrap(),
        );
        assert!(rep.supported);
        assert!(rep.done);
        // Only the 2 files on the supported Btrfs root are scanned and deduped; tmpfs root is skipped.
        assert_eq!(rep.scanned, 2, "unsupported tmpfs root must not be walked in a mixed batch");
        assert_eq!(rep.extents_deduped_files, 1);
        assert_eq!(rep.extents_deduped_bytes, dup.len() as u64);

        let _ = fs::remove_dir_all(&tmpfs_dir);
        let _ = fs::remove_dir_all(&btrfs_dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_scale_50001_entries_and_200mib_pair_bench() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        if std::env::var("STILLFAIL_DEDUP_BENCH").ok().as_deref() != Some("1") {
            return;
        }
        use std::io::Write;
        let dir = make_temp_dir("scale-bench");

        // Case A: 50,001 entries split across 2 roots (index 0 in root A and index 50,000 in root B are identical 128 KiB).
        let r1 = dir.join("m1");
        let r2 = dir.join("m2");
        fs::create_dir_all(&r1).unwrap();
        fs::create_dir_all(&r2).unwrap();
        let dup128 = (0..128 * 1024).map(|i| ((i * 29 + 3) & 0xFF) as u8).collect::<Vec<u8>>();
        fs::write(r1.join("00000_first.bin"), &dup128).unwrap();
        // Create 50 buckets of 1,000 tiny files (49,999 filler files) across subdirs so total entries = 50,001.
        for b in 0..50usize {
            let sub = r1.join(format!("d{b:02}"));
            fs::create_dir_all(&sub).unwrap();
            let count = if b == 49 { 999 } else { 1000 };
            for i in 0..count {
                fs::write(sub.join(format!("f{i:04}.txt")), b"small").unwrap();
            }
        }
        fs::write(r2.join("99999_last.bin"), &dup128).unwrap();

        let t0 = Instant::now();
        let mut rounds_a = 0;
        let mut scanned_a = 0;
        let mut deduped_files_a = 0;
        let mut deduped_bytes_a = 0;
        let mut walk_yields_a = 0;
        loop {
            rounds_a += 1;
            let rep = run_round(
                &DedupRequest::from_json(&json!({
                    "sessionKey": "bench-50001",
                    "roots": [r1.to_string_lossy(), r2.to_string_lossy()],
                    "reset": rounds_a == 1
                }))
                .unwrap(),
            );
            assert!(rep.supported);
            if rep.phase == "walk" && !rep.done {
                walk_yields_a += 1;
            }
            scanned_a += rep.scanned;
            deduped_files_a += rep.extents_deduped_files;
            deduped_bytes_a += rep.extents_deduped_bytes;
            if rep.done || rounds_a >= 20 {
                assert!(rep.done, "50,001-entry dedup did not converge");
                break;
            }
        }
        let ms_a = t0.elapsed().as_millis();
        assert!(walk_yields_a >= 1, "50,001 entries must yield across 50,000 walk boundary");
        assert_eq!(deduped_files_a, 1);
        assert_eq!(deduped_bytes_a, dup128.len() as u64);
        eprintln!(
            "BENCH_50001: rounds={rounds_a} walk_yields={walk_yields_a} scanned={scanned_a} deduped_files={deduped_files_a} deduped_bytes={deduped_bytes_a} wall_ms={ms_a}"
        );

        // Case B: 200 MiB + 200 MiB identical pair under default 256 MiB maxBytesHashed budget (400 MiB > 256 MiB).
        let bdir = dir.join("big200");
        fs::create_dir_all(&bdir).unwrap();
        let chunk = (0..1024 * 1024).map(|i| ((i * 7 + 11) & 0xFF) as u8).collect::<Vec<u8>>();
        for name in ["a_200m.bin", "b_200m.bin"] {
            let mut f = fs::File::create(bdir.join(name)).unwrap();
            for m in 0..200u32 {
                let mut c = chunk.clone();
                c[0] = (m & 0xFF) as u8;
                f.write_all(&c).unwrap();
            }
            f.sync_all().unwrap();
        }
        // Sync filesystem before reading statvfs freeBeforeBytes so Btrfs space accounting settles.
        unsafe { libc::sync() };
        let free_before_total = linux_impl::statvfs_free_bytes(&bdir);
        let t1 = Instant::now();
        let mut rounds_b = 0;
        let mut deduped_files_b = 0;
        let mut deduped_bytes_b = 0;
        let mut matched_bytes_b = 0;
        loop {
            rounds_b += 1;
            let rep = run_round(
                &DedupRequest::from_json(&json!({
                    "sessionKey": "bench-200m",
                    "roots": [bdir.to_string_lossy()],
                    "reset": rounds_b == 1
                }))
                .unwrap(),
            );
            assert!(rep.supported);
            deduped_files_b += rep.extents_deduped_files;
            deduped_bytes_b += rep.extents_deduped_bytes;
            matched_bytes_b += rep.matched_bytes;
            if rep.done || rounds_b >= 20 {
                assert!(rep.done, "200 MiB pair did not converge");
                break;
            }
        }
        unsafe { libc::sync() };
        let free_after_total = linux_impl::statvfs_free_bytes(&bdir);
        let ms_b = t1.elapsed().as_millis();
        assert!(rounds_b >= 2, "200 MiB + 200 MiB under 256 MiB budget must span >= 2 rounds");
        assert_eq!(deduped_files_b, 1);
        assert_eq!(deduped_bytes_b, 200 * 1024 * 1024);
        eprintln!(
            "BENCH_200MIB: rounds={rounds_b} matched_bytes={matched_bytes_b} deduped_files={deduped_files_b} deduped_bytes={deduped_bytes_b} free_before={:?} free_after={:?} wall_ms={ms_b}",
            free_before_total, free_after_total
        );

        let _ = fs::remove_dir_all(&dir);
    }

    fn session_ids(key: &str) -> Option<usize> {
        ACTIVE_CANCELS.lock().unwrap().by_session.get(key).map(HashSet::len)
    }

    #[test]
    fn cancel_session_flags_every_round_of_its_session_only() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        let a = "cancel-index:a";
        let b = "cancel-index:b";
        let a1 = register_cancel(a);
        let a2 = register_cancel(a);
        let a3 = register_cancel(a);
        let b1 = register_cancel(b);
        assert_eq!(session_ids(a), Some(3));
        assert_eq!(session_ids(b), Some(1));

        assert!(cancel_session(a));
        for reg in [&a1, &a2, &a3] {
            assert!(reg.flag().load(Ordering::Acquire));
        }
        assert!(!b1.flag().load(Ordering::Acquire));
        assert!(!cancel_session("cancel-index:none"));

        // (cancelling again changes nothing)
        assert!(cancel_session(a));
        assert_eq!(session_ids(a), Some(3));
        assert!(!b1.flag().load(Ordering::Acquire));

        drop(a2);
        assert_eq!(session_ids(a), Some(2));
        drop(a1);
        drop(a3);
        assert_eq!(session_ids(a), None);
        assert!(!cancel_session(a));
        assert_eq!(session_ids(b), Some(1));

        // (a round registered after the session emptied starts uncancelled)
        let a4 = register_cancel(a);
        assert!(!a4.flag().load(Ordering::Acquire));
        assert_eq!(session_ids(a), Some(1));
        assert!(cancel_session(a));
        assert!(a4.flag().load(Ordering::Acquire));
        drop(a4);
        drop(b1);
        assert_eq!(session_ids(a), None);
        assert_eq!(session_ids(b), None);
        assert!(!cancel_session(b));
        let active = ACTIVE_CANCELS.lock().unwrap();
        assert!(active.by_id.values().all(|(k, _)| k != a && k != b));
    }

    #[test]
    fn cancel_registrations_from_many_threads_leave_no_session_behind() {
        let _guard = TEST_GLOBAL_LOCK.read().unwrap();
        let key = "cancel-index:threads";
        let workers: Vec<_> = (0..8)
            .map(|_| {
                std::thread::spawn(move || {
                    for _ in 0..200 {
                        let reg = register_cancel(key);
                        cancel_session(key);
                        assert!(reg.flag().load(Ordering::Acquire));
                    }
                })
            })
            .collect();
        for w in workers {
            w.join().unwrap();
        }
        assert_eq!(session_ids(key), None);
        assert!(!cancel_session(key));
    }
}
