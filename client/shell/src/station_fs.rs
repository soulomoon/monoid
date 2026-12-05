//! C ABI filesystem, nofollow, flock, atomic write, and CoW clone primitives for `stillfail-station-pion`.
//!
//! Migrated from `pion/station-main/packages/station_sys/native/station_sys.c`.
//! All returned heap buffers use `libc::malloc` so callers free them via `sts_free`.

#![allow(unsafe_op_in_unsafe_fn)]

use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_void};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicI32, AtomicI64, AtomicPtr, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

#[cfg(test)]
#[path = "station_fs_tests.rs"]
mod tests;

// ---------------------------------------------------------------------------
// Shared C-ABI helpers & portable std::fs primitives
// ---------------------------------------------------------------------------

#[inline]
unsafe fn set<T>(p: *mut T, v: T) {
    if !p.is_null() {
        *p = v;
    }
}

unsafe fn c_alloc_bytes(bytes: &[u8], out_len: *mut i64) -> *mut c_void {
    let ptr = libc::malloc(bytes.len() + 1) as *mut u8;
    if ptr.is_null() {
        set(out_len, 0);
        return null_mut();
    }
    if !bytes.is_empty() {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
    *ptr.add(bytes.len()) = 0;
    set(out_len, bytes.len() as i64);
    ptr.cast()
}

unsafe fn c_str<'a>(p: *const c_char) -> Option<&'a CStr> {
    (!p.is_null() && *p != 0).then(|| CStr::from_ptr(p))
}

#[cfg(unix)]
unsafe fn c_path<'a>(p: *const c_char) -> Option<&'a Path> {
    use std::os::unix::ffi::OsStrExt;
    Some(Path::new(std::ffi::OsStr::from_bytes(c_str(p)?.to_bytes())))
}

#[cfg(windows)]
unsafe fn c_path_str<'a>(p: *const c_char) -> Option<&'a str> {
    c_str(p)?.to_str().ok()
}

#[cfg(windows)]
unsafe fn c_path<'a>(p: *const c_char) -> Option<&'a Path> {
    Some(Path::new(c_path_str(p)?))
}

fn rand_hex16() -> Option<String> {
    let mut rnd = [0u8; 8];
    getrandom::fill(&mut rnd).ok()?;
    Some(hex::encode(rnd))
}

fn is_tar_extract_bin(name: &[u8]) -> bool {
    name.len() > 16 && name.starts_with(b"tar-extract-") && name.ends_with(b".bin")
}

fn is_hex40_lower(b: &[u8]) -> bool {
    b.len() == 40
        && b.iter()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
}

fn is_safe_single_name(b: &[u8]) -> bool {
    !b.is_empty()
        && b != b"."
        && b != b".."
        && !b.iter().any(|&c| c == b'/' || c == b'\\' || c == 0)
}

pub(crate) fn clone_file_rs(from: &str, to: &str, excl: bool) -> Result<i32, i32> {
    let (Ok(fc), Ok(tc)) = (std::ffi::CString::new(from), std::ffi::CString::new(to)) else {
        return Err(-1);
    };
    let rc = unsafe { imp::sts_clone_file(fc.as_ptr(), tc.as_ptr(), i32::from(excl)) };
    if rc > 0 { Ok(rc) } else { Err(rc) }
}

pub(crate) fn clone_file_only_rs(from: &str, to: &str, excl: bool) -> Result<(), i32> {
    let (Ok(fc), Ok(tc)) = (std::ffi::CString::new(from), std::ffi::CString::new(to)) else {
        return Err(-1);
    };
    let rc = unsafe { imp::sts_clone_file_only(fc.as_ptr(), tc.as_ptr(), i32::from(excl)) };
    if rc == 1 { Ok(()) } else { Err(rc) }
}

pub(crate) fn flock_shared_nofollow_rs(path: &str) -> i64 {
    let Ok(cs) = std::ffi::CString::new(path) else {
        return -22;
    };
    unsafe { imp::sts_flock_shared_nofollow(cs.as_ptr()) }
}

pub(crate) fn flock_try_nofollow_rs(path: &str, create: bool) -> i64 {
    let Ok(cs) = std::ffi::CString::new(path) else {
        return -22;
    };
    unsafe { imp::sts_flock_try_nofollow(cs.as_ptr(), i32::from(create)) }
}

pub(crate) fn flock_unlock_rs(handle: i64) -> i32 {
    unsafe { imp::sts_flock_unlock(handle) }
}

pub(crate) fn clone_verified_rs(
    donor_root: &str,
    donor_rel: &str,
    expected_size: i64,
    expected_hash: &str,
    blobs_dir: &str,
    tmp_name: &str,
) -> i32 {
    let (Ok(rc_root), Ok(rc_rel), Ok(rc_hash), Ok(rc_blobs), Ok(rc_tmp)) = (
        std::ffi::CString::new(donor_root),
        std::ffi::CString::new(donor_rel),
        std::ffi::CString::new(expected_hash),
        std::ffi::CString::new(blobs_dir),
        std::ffi::CString::new(tmp_name),
    ) else {
        return -6;
    };
    unsafe {
        imp::sts_clone_verified(
            rc_root.as_ptr(),
            rc_rel.as_ptr(),
            expected_size,
            rc_hash.as_ptr(),
            rc_blobs.as_ptr(),
            rc_tmp.as_ptr(),
        )
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_random_bytes(buf: *mut u8, len: i64) -> i32 {
    if len < 0 {
        return 0;
    }
    if len == 0 {
        return 1;
    }
    if buf.is_null() {
        return 0;
    }
    i32::from(getrandom::fill(std::slice::from_raw_parts_mut(buf, len as usize)).is_ok())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_unlink(path: *const c_char) -> i32 {
    let Some(p) = c_path(path) else { return 0 };
    i32::from(fs::remove_file(p).is_ok())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_rmdir(path: *const c_char) -> i32 {
    let Some(p) = c_path(path) else { return 0 };
    i32::from(fs::remove_dir(p).is_ok())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_mkdir_p(path: *const c_char) -> i32 {
    let Some(p) = c_path(path) else { return 0 };
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o755);
    }
    let _ = b.create(p);
    i32::from(p.is_dir())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_mkdir_exclusive(path: *const c_char) -> i32 {
    let Some(p) = c_path(path) else { return 0 };
    #[allow(unused_mut)]
    let mut b = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    i32::from(b.create(p).is_ok())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_mkdir_mode(path: *const c_char, mode: i32) -> i32 {
    let Some(p) = c_path(path) else { return 0 };
    #[allow(unused_mut)]
    let mut b = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(if mode > 0 {
            (mode & 0o777) as u32
        } else {
            0o700
        });
    }
    #[cfg(not(unix))]
    let _ = mode;
    match b.create(p) {
        Ok(()) => 1,
        Err(e) => match e.kind() {
            ErrorKind::AlreadyExists => -2,
            ErrorKind::PermissionDenied => -3,
            ErrorKind::NotFound => -4,
            _ => 0,
        },
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_rename(old_path: *const c_char, new_path: *const c_char) -> i32 {
    let (Some(o), Some(n)) = (c_path(old_path), c_path(new_path)) else {
        return 0;
    };
    i32::from(fs::rename(o, n).is_ok())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_getcwd(out_len: *mut i64) -> *mut c_void {
    set(out_len, 0);
    let Ok(cwd) = std::env::current_dir() else {
        return null_mut();
    };
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        c_alloc_bytes(cwd.as_os_str().as_bytes(), out_len)
    }
    #[cfg(not(unix))]
    {
        let Some(s) = cwd.to_str() else {
            return null_mut();
        };
        c_alloc_bytes(s.as_bytes(), out_len)
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_read_dir(path: *const c_char, out_len: *mut i64) -> *mut c_void {
    set(out_len, 0);
    let Some(p) = c_path(path) else {
        return null_mut();
    };
    let Ok(rd) = fs::read_dir(p) else {
        return null_mut();
    };
    let mut out = Vec::new();
    for entry in rd {
        let Ok(e) = entry else { return null_mut() };
        let name = e.file_name();
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let bytes = name.as_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            out.extend_from_slice(bytes);
        }
        #[cfg(not(unix))]
        {
            let bytes = name.to_string_lossy();
            if bytes == "." || bytes == ".." {
                continue;
            }
            out.extend_from_slice(bytes.as_bytes());
        }
        out.push(0);
    }
    c_alloc_bytes(&out, out_len)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_truncate_in_place(path: *const c_char, size: i64) -> i32 {
    if size < 0 {
        return 0;
    }
    #[cfg(unix)]
    {
        let Some(p) = c_str(path) else { return 0 };
        loop {
            if libc::truncate(p.as_ptr(), size as libc::off_t) == 0 {
                return 1;
            }
            if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                return 0;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let Some(p) = c_path(path) else { return 0 };
        i32::from(
            OpenOptions::new()
                .write(true)
                .open(p)
                .and_then(|f| f.set_len(size as u64))
                .is_ok(),
        )
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_read_range(
    path: *const c_char,
    offset: i64,
    len: i64,
    out_len: *mut i64,
) -> *mut c_void {
    set(out_len, 0);
    let Some(p) = c_path(path) else {
        return null_mut();
    };
    if offset < 0 || len < 0 {
        return null_mut();
    }
    let Ok(mut f) = fs::File::open(p) else {
        return null_mut();
    };
    if len == 0 {
        return c_alloc_bytes(&[], out_len);
    }
    if f.seek(SeekFrom::Start(offset as u64)).is_err() {
        return null_mut();
    }
    let buf = libc::malloc(len as usize) as *mut u8;
    if buf.is_null() {
        return null_mut();
    }
    let slice = std::slice::from_raw_parts_mut(buf, len as usize);
    let mut total = 0usize;
    while total < slice.len() {
        match f.read(&mut slice[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => {
                libc::free(buf.cast());
                return null_mut();
            }
        }
    }
    set(out_len, total as i64);
    buf.cast()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_write_file_mode(
    path: *const c_char,
    data: *const u8,
    len: i64,
    mode: i32,
    append: i32,
) -> i32 {
    let Some(p) = c_path(path) else { return 0 };
    if len < 0 || (len > 0 && data.is_null()) {
        return 0;
    }
    let mut oo = OpenOptions::new();
    oo.create(true);
    if append != 0 {
        oo.append(true);
    } else {
        oo.write(true).truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        oo.mode(if mode > 0 { mode as u32 } else { 0o600 });
    }
    #[cfg(not(unix))]
    let _ = mode;
    let Ok(mut f) = oo.open(p) else { return 0 };
    let slice = if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(data, len as usize)
    };
    i32::from(f.write_all(slice).is_ok())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_read_file_strict_capped(
    path: *const c_char,
    max_bytes: i64,
    out_len: *mut i64,
    out_err: *mut i32,
) -> *mut c_void {
    set(out_len, 0);
    set(out_err, 3);
    let Some(p) = c_path(path) else {
        return null_mut();
    };
    if max_bytes < 0 {
        return null_mut();
    }
    let mut oo = OpenOptions::new();
    oo.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        oo.custom_flags(libc::O_NONBLOCK);
    }
    let mut f = match oo.open(p) {
        Ok(f) => f,
        Err(e) => {
            let code = match e.kind() {
                ErrorKind::NotFound => 1,
                ErrorKind::PermissionDenied => 2,
                _ => {
                    #[cfg(unix)]
                    if e.raw_os_error() == Some(libc::ENOTDIR) {
                        1
                    } else {
                        3
                    }
                    #[cfg(not(unix))]
                    3
                }
            };
            set(out_err, code);
            return null_mut();
        }
    };
    let Ok(meta) = f.metadata() else {
        return null_mut();
    };
    if !meta.is_file() {
        return null_mut();
    }
    let fsz = meta.len();
    if fsz > max_bytes as u64 || fsz > (1u64 << 30) {
        set(out_err, 4);
        return null_mut();
    }
    let cap = max_bytes as usize;
    let max_alloc = cap + 1;
    let mut alloc_sz = ((fsz as usize) + 1).max(4096).min(max_alloc);
    let mut buf = libc::malloc(alloc_sz + 1) as *mut u8;
    if buf.is_null() {
        return null_mut();
    }
    let mut off = 0usize;
    while off <= cap {
        if off == alloc_sz {
            let next_sz = (if alloc_sz < max_alloc / 2 {
                alloc_sz * 2
            } else {
                max_alloc
            })
            .max(alloc_sz + 1)
            .min(max_alloc);
            let nb = libc::realloc(buf.cast(), next_sz + 1) as *mut u8;
            if nb.is_null() {
                libc::free(buf.cast());
                return null_mut();
            }
            buf = nb;
            alloc_sz = next_sz;
        }
        let want = (alloc_sz - off).min(65536);
        let dst = std::slice::from_raw_parts_mut(buf.add(off), want);
        match f.read(dst) {
            Ok(0) => break,
            Ok(n) => {
                off += n;
                if off > cap {
                    libc::free(buf.cast());
                    set(out_err, 4);
                    return null_mut();
                }
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => {
                libc::free(buf.cast());
                return null_mut();
            }
        }
    }
    *buf.add(off) = 0;
    set(out_len, off as i64);
    set(out_err, 0);
    buf.cast()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_read_file_strict(
    path: *const c_char,
    out_len: *mut i64,
    out_err: *mut i32,
) -> *mut c_void {
    sts_read_file_strict_capped(path, 1i64 << 30, out_len, out_err)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_readlink(path: *const c_char, out_len: *mut i64) -> *mut c_void {
    set(out_len, 0);
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Some(p) = c_path(path) else {
            return null_mut();
        };
        let Ok(t) = fs::read_link(p) else {
            return null_mut();
        };
        c_alloc_bytes(t.as_os_str().as_bytes(), out_len)
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        null_mut()
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_symlink(
    target: *const c_char,
    link_path: *const c_char,
    is_dir: i32,
) -> i32 {
    let (Some(t), Some(l)) = (c_path(target), c_path(link_path)) else {
        return 0;
    };
    #[cfg(unix)]
    {
        let _ = is_dir;
        i32::from(std::os::unix::fs::symlink(t, l).is_ok())
    }
    #[cfg(windows)]
    {
        let res = if is_dir != 0 {
            std::os::windows::fs::symlink_dir(t, l)
        } else {
            std::os::windows::fs::symlink_file(t, l)
        };
        i32::from(res.is_ok())
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_getuid() -> i32 {
    #[cfg(unix)]
    {
        libc::getuid() as i32
    }
    #[cfg(not(unix))]
    {
        -1
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_geteuid() -> i32 {
    #[cfg(unix)]
    {
        libc::geteuid() as i32
    }
    #[cfg(not(unix))]
    {
        -1
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_getpgrp() -> i32 {
    #[cfg(unix)]
    {
        libc::getpgrp() as i32
    }
    #[cfg(not(unix))]
    {
        -1
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_realpath(path: *const c_char, out_len: *mut i64) -> *mut c_void {
    imp::sts_realpath_err(path, out_len, null_mut())
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_lstat(path: *const c_char, out_len: *mut i64) -> *mut c_void {
    imp::sts_lstat_err(path, out_len, null_mut())
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_stat(path: *const c_char, out_len: *mut i64) -> *mut c_void {
    imp::sts_stat_err(path, out_len, null_mut())
}

static NEXT_FLOCK_ID: AtomicI64 = AtomicI64::new(1);
static NEXT_RO_ID: AtomicI64 = AtomicI64::new(1);
static NEXT_RW_ID: AtomicI64 = AtomicI64::new(1);

// ---------------------------------------------------------------------------
// Async fsync/publish host hooks & 3-state CAS cancel gate
// ---------------------------------------------------------------------------

const STS_EV_FSYNC_DONE: u8 = 61;
const FSYNC_MAX_INFLIGHT: i32 = 32;
const FSYNC_PENDING: i32 = 0;
const FSYNC_COMMITTING: i32 = 1;
const FSYNC_CANCELLED: i32 = 2;

type PushSysFn = unsafe extern "C" fn(u64, *const u8, usize);
type WorkerHookFn = unsafe extern "C" fn();

static PUSH_SYS_FN: AtomicPtr<c_void> = AtomicPtr::new(null_mut());
static WORKER_BEGIN_FN: AtomicPtr<c_void> = AtomicPtr::new(null_mut());
static WORKER_END_FN: AtomicPtr<c_void> = AtomicPtr::new(null_mut());

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_fs_register_sys_hooks(hooks: *const *mut c_void) {
    if hooks.is_null() {
        return;
    }
    PUSH_SYS_FN.store(*hooks.add(0), Ordering::Release);
    WORKER_BEGIN_FN.store(*hooks.add(1), Ordering::Release);
    WORKER_END_FN.store(*hooks.add(2), Ordering::Release);
}

fn push_fsync_done(event_id: u64, rc: i32) {
    let u = rc as u32;
    let payload: [u8; 5] = [
        STS_EV_FSYNC_DONE,
        (u & 0xFF) as u8,
        ((u >> 8) & 0xFF) as u8,
        ((u >> 16) & 0xFF) as u8,
        ((u >> 24) & 0xFF) as u8,
    ];
    let p = PUSH_SYS_FN.load(Ordering::Acquire);
    if !p.is_null() {
        unsafe {
            let f: PushSysFn = std::mem::transmute(p);
            f(event_id, payload.as_ptr(), payload.len());
        }
    }
}

fn worker_hook_begin() {
    let p = WORKER_BEGIN_FN.load(Ordering::Acquire);
    if !p.is_null() {
        unsafe {
            let f: WorkerHookFn = std::mem::transmute(p);
            f();
        }
    }
}

fn worker_hook_end() {
    let p = WORKER_END_FN.load(Ordering::Acquire);
    if !p.is_null() {
        unsafe {
            let f: WorkerHookFn = std::mem::transmute(p);
            f();
        }
    }
}

static FSYNC_INFLIGHT: AtomicI32 = AtomicI32::new(0);

struct FsyncSlot {
    event_id: u64,
    state: Arc<AtomicI32>,
}

static FSYNC_SLOTS: LazyLock<Mutex<Vec<Option<FsyncSlot>>>> =
    LazyLock::new(|| Mutex::new((0..FSYNC_MAX_INFLIGHT as usize).map(|_| None).collect()));

fn fsync_slot_alloc(event_id: u64) -> Option<(usize, Arc<AtomicI32>)> {
    let mut slots = FSYNC_SLOTS.lock().unwrap();
    for (idx, slot) in slots.iter_mut().enumerate() {
        if slot.is_none() {
            let state = Arc::new(AtomicI32::new(FSYNC_PENDING));
            *slot = Some(FsyncSlot {
                event_id,
                state: Arc::clone(&state),
            });
            return Some((idx, state));
        }
    }
    None
}

fn fsync_slot_release(idx: usize) {
    let mut slots = FSYNC_SLOTS.lock().unwrap();
    if let Some(slot) = slots.get_mut(idx) {
        *slot = None;
    }
}

fn fsync_try_enter_committing(state: &AtomicI32) -> bool {
    state
        .compare_exchange(
            FSYNC_PENDING,
            FSYNC_COMMITTING,
            Ordering::AcqRel,
            Ordering::Acquire,
        )
        .is_ok()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_fsync_cancel(event_id: u64) -> i32 {
    if event_id == 0 {
        return 0;
    }
    let slots = FSYNC_SLOTS.lock().unwrap();
    for slot in slots.iter().flatten() {
        if slot.event_id == event_id {
            return i32::from(
                slot.state
                    .compare_exchange(
                        FSYNC_PENDING,
                        FSYNC_CANCELLED,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    )
                    .is_ok(),
            );
        }
    }
    0
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_fsync_slot_active(event_id: u64) -> i32 {
    if event_id == 0 {
        return 0;
    }
    let slots = FSYNC_SLOTS.lock().unwrap();
    i32::from(slots.iter().flatten().any(|s| s.event_id == event_id))
}

fn spawn_fsync_worker(
    event_id: u64,
    run: impl FnOnce(usize, Arc<AtomicI32>) + Send + 'static,
) -> i32 {
    if FSYNC_INFLIGHT.fetch_add(1, Ordering::AcqRel) >= FSYNC_MAX_INFLIGHT {
        FSYNC_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    let Some((slot_idx, state)) = fsync_slot_alloc(event_id) else {
        FSYNC_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    };
    worker_hook_begin();
    if std::thread::Builder::new()
        .name("sts-fsync".into())
        .spawn(move || {
            run(slot_idx, state);
            worker_hook_end();
        })
        .is_err()
    {
        worker_hook_end();
        fsync_slot_release(slot_idx);
        FSYNC_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    1
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_file_fsync_close_async(event_id: u64, handle: i64) -> i32 {
    imp::fsync_spawn_impl(event_id, handle, false, null(), null(), null())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_file_fsync_publish_noreplace_async(
    event_id: u64,
    handle: i64,
    root: *const c_char,
    part_rel: *const c_char,
    dst_rel: *const c_char,
) -> i32 {
    imp::fsync_spawn_impl(event_id, handle, true, root, part_rel, dst_rel)
}

// ---------------------------------------------------------------------------
// Background native CoW extent deduplication (`STS_EV_DEDUP_DONE = 62`)
// ---------------------------------------------------------------------------

const STS_EV_DEDUP_DONE: u8 = 62;
const DEDUP_MAX_INFLIGHT: i32 = 2;
static DEDUP_INFLIGHT: AtomicI32 = AtomicI32::new(0);

fn push_dedup_done(event_id: u64, json_bytes: &[u8]) {
    let mut payload = Vec::with_capacity(1 + json_bytes.len());
    payload.push(STS_EV_DEDUP_DONE);
    payload.extend_from_slice(json_bytes);
    let p = PUSH_SYS_FN.load(Ordering::Acquire);
    if !p.is_null() {
        unsafe {
            let f: PushSysFn = std::mem::transmute(p);
            f(event_id, payload.as_ptr(), payload.len());
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_dedup_run(req_json: *const c_char, out_len: *mut i64) -> *mut c_void {
    set(out_len, 0);
    let Some(raw) = c_str(req_json) else {
        return null_mut();
    };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(raw.to_bytes()) else {
        return null_mut();
    };
    match crate::dedup::run_json(&val) {
        Ok(res) => {
            let bytes = serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec());
            c_alloc_bytes(&bytes, out_len)
        }
        Err(_) => null_mut(),
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_dedup_run_async(event_id: u64, req_json: *const c_char) -> i32 {
    if event_id == 0 {
        return 0;
    }
    let Some(raw) = c_str(req_json) else {
        return 0;
    };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(raw.to_bytes()) else {
        return 0;
    };
    let Ok(req) = crate::dedup::DedupRequest::from_json(&val) else {
        return 0;
    };
    if DEDUP_INFLIGHT.fetch_add(1, Ordering::AcqRel) >= DEDUP_MAX_INFLIGHT {
        DEDUP_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
        return 0;
    }
    // Register this round's cancel handle synchronously BEFORE spawning so an immediate
    // `sts_dedup_cancel` can never race ahead of worker thread startup.
    let cancel_reg = crate::dedup::register_cancel(&req.session_key);
    worker_hook_begin();
    if std::thread::Builder::new()
        .name("sts-dedup".into())
        .spawn(move || {
            let report = crate::dedup::run_round_with_cancel(&req, cancel_reg.flag());
            drop(cancel_reg);
            let bytes = serde_json::to_vec(&report.to_json()).unwrap_or_else(|_| b"{}".to_vec());
            push_dedup_done(event_id, &bytes);
            DEDUP_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
            worker_hook_end();
        })
        .is_err()
    {
        DEDUP_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
        worker_hook_end();
        return 0;
    }
    1
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sts_dedup_cancel(session_key: *const c_char) -> i32 {
    if session_key.is_null() {
        return crate::dedup::cancel_all() as i32;
    }
    match c_str(session_key) {
        Some(s) => match s.to_str() {
            Ok(k) if !k.is_empty() => i32::from(crate::dedup::cancel_session(k)),
            _ => crate::dedup::cancel_all() as i32,
        },
        None => crate::dedup::cancel_all() as i32,
    }
}

// ===========================================================================
// POSIX implementation (Linux / macOS)
// ===========================================================================
#[cfg(unix)]
mod imp {
    use super::*;
    use std::ffi::{CString, c_int};
    use std::mem::MaybeUninit;

    struct RoFile(c_int);
    impl Drop for RoFile {
        fn drop(&mut self) {
            unsafe { libc::close(self.0) };
        }
    }
    pub(super) struct RwFile(c_int);
    impl RwFile {
        fn close_checked(self) -> i32 {
            let fd = self.0;
            std::mem::forget(self);
            unsafe { if libc::close(fd) == 0 { 0 } else { -1 } }
        }
    }
    impl Drop for RwFile {
        fn drop(&mut self) {
            unsafe { libc::close(self.0) };
        }
    }
    static FLOCKS: LazyLock<Mutex<HashMap<i64, c_int>>> = LazyLock::new(Mutex::default);
    static RO_FILES: LazyLock<Mutex<HashMap<i64, Arc<RoFile>>>> = LazyLock::new(Mutex::default);
    static RW_FILES: LazyLock<Mutex<HashMap<i64, Arc<RwFile>>>> = LazyLock::new(Mutex::default);

    fn errno() -> c_int {
        std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO)
    }
    unsafe fn set_errno(val: c_int) {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
        {
            *libc::__error() = val;
        }
        #[cfg(target_os = "android")]
        {
            *libc::__errno() = val;
        }
        #[cfg(target_os = "linux")]
        {
            *libc::__errno_location() = val;
        }
    }
    fn map_err(e: c_int) -> i32 {
        match e {
            libc::ENOENT | libc::ENOTDIR => -2,
            libc::EACCES | libc::EPERM | libc::EROFS => -3,
            libc::EISDIR => -4,
            libc::ELOOP | libc::ENXIO => -5,
            _ => -1,
        }
    }
    fn map_clone_err(e: c_int) -> i32 {
        match e {
            libc::ENOENT | libc::ENOTDIR => -2,
            libc::EACCES | libc::EPERM => -3,
            libc::EISDIR => -4,
            libc::ELOOP => -5,
            libc::EEXIST => -7,
            _ => -1,
        }
    }
    fn is_reg(m: libc::mode_t) -> bool {
        (m & libc::S_IFMT) == libc::S_IFREG
    }
    fn is_dir(m: libc::mode_t) -> bool {
        (m & libc::S_IFMT) == libc::S_IFDIR
    }
    fn is_lnk(m: libc::mode_t) -> bool {
        (m & libc::S_IFMT) == libc::S_IFLNK
    }
    fn mtime_ms(st: &libc::stat) -> i64 {
        (st.st_mtime as i64) * 1000 + (st.st_mtime_nsec as i64) / 1_000_000
    }

    unsafe fn retry_fd(mut f: impl FnMut() -> c_int) -> c_int {
        loop {
            let r = f();
            if r >= 0 || errno() != libc::EINTR {
                return r;
            }
        }
    }
    unsafe fn retry_rc(mut f: impl FnMut() -> c_int) -> Result<(), c_int> {
        loop {
            if f() == 0 {
                return Ok(());
            }
            let e = errno();
            if e != libc::EINTR {
                return Err(e);
            }
        }
    }
    unsafe fn fstat_fd(fd: c_int) -> Result<libc::stat, c_int> {
        let mut st = MaybeUninit::<libc::stat>::uninit();
        if libc::fstat(fd, st.as_mut_ptr()) == 0 {
            Ok(st.assume_init())
        } else {
            Err(errno())
        }
    }
    unsafe fn pread_all(fd: c_int, buf: *mut u8, want: usize, off: i64) -> Result<usize, c_int> {
        let mut tot = 0usize;
        while tot < want {
            let n = libc::pread(
                fd,
                buf.add(tot).cast(),
                want - tot,
                (off + tot as i64) as libc::off_t,
            );
            if n < 0 {
                let e = errno();
                if e == libc::EINTR {
                    continue;
                }
                return Err(e);
            }
            if n == 0 {
                break;
            }
            tot += n as usize;
        }
        Ok(tot)
    }
    unsafe fn pwrite_all(fd: c_int, data: *const u8, len: usize, off: i64) -> Result<(), c_int> {
        let mut done = 0usize;
        while done < len {
            let n = libc::pwrite(
                fd,
                data.add(done).cast(),
                len - done,
                (off + done as i64) as libc::off_t,
            );
            if n < 0 {
                let e = errno();
                if e == libc::EINTR {
                    continue;
                }
                return Err(e);
            }
            if n == 0 {
                return Err(libc::EIO);
            }
            done += n as usize;
        }
        Ok(())
    }
    unsafe fn write_all(fd: c_int, data: *const u8, len: usize) -> Result<(), c_int> {
        let mut done = 0usize;
        while done < len {
            let n = libc::write(fd, data.add(done).cast(), len - done);
            if n < 0 {
                let e = errno();
                if e == libc::EINTR {
                    continue;
                }
                return Err(e);
            }
            if n == 0 {
                return Err(libc::EIO);
            }
            done += n as usize;
        }
        Ok(())
    }

    unsafe fn walk_dir_nofollow(
        root: *const c_char,
        rel: *const c_char,
        mk: bool,
    ) -> Option<(c_int, CString)> {
        let root_cs = c_str(root)?;
        let rb = c_str(rel)?.to_bytes();
        if rb[0] == b'/' || rb[0] == b'\\' {
            return None;
        }
        let mut dirfd = libc::open(
            root_cs.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        );
        if dirfd < 0 {
            return None;
        }
        let mut i = 0usize;
        while i < rb.len() {
            while i < rb.len() && matches!(rb[i], b'/' | b'\\') {
                i += 1;
            }
            if i >= rb.len() {
                libc::close(dirfd);
                return None;
            }
            let s = i;
            while i < rb.len() && !matches!(rb[i], b'/' | b'\\') {
                i += 1;
            }
            let seg = &rb[s..i];
            if seg.is_empty() || seg.len() >= 512 || seg == b"." || seg == b".." {
                libc::close(dirfd);
                return None;
            }
            let mut rest = i;
            while rest < rb.len() && matches!(rb[rest], b'/' | b'\\') {
                rest += 1;
            }
            let Ok(seg_c) = CString::new(seg) else {
                libc::close(dirfd);
                return None;
            };
            if rest >= rb.len() {
                return Some((dirfd, seg_c));
            }
            if mk {
                let _ = libc::mkdirat(dirfd, seg_c.as_ptr(), 0o755);
            }
            let next = libc::openat(
                dirfd,
                seg_c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            );
            libc::close(dirfd);
            if next < 0 {
                return None;
            }
            dirfd = next;
            i = rest;
        }
        libc::close(dirfd);
        None
    }

    unsafe fn flock_fd(fd: c_int) -> i64 {
        if let Err(e) = retry_rc(|| libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB)) {
            libc::close(fd);
            return if e == libc::EWOULDBLOCK || e == libc::EAGAIN {
                0
            } else {
                -1
            };
        }
        let id = NEXT_FLOCK_ID.fetch_add(1, Ordering::Relaxed);
        FLOCKS.lock().unwrap().insert(id, fd);
        id
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_try(path: *const c_char) -> i64 {
        let Some(p) = c_str(path) else { return -1 };
        let fd = libc::open(
            p.as_ptr(),
            libc::O_CREAT | libc::O_RDWR | libc::O_APPEND | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        );
        if fd < 0 { -1 } else { flock_fd(fd) }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_try_nofollow(path: *const c_char, create: i32) -> i64 {
        let Some(p) = c_str(path) else { return -1 };
        let flags = (if create != 0 {
            libc::O_CREAT | libc::O_RDWR
        } else {
            libc::O_RDWR
        }) | libc::O_APPEND
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK;
        let fd = retry_fd(|| libc::open(p.as_ptr(), flags, 0o600 as libc::c_uint));
        if fd < 0 {
            return if create == 0 && matches!(errno(), libc::ENOENT | libc::ENOTDIR) {
                -2
            } else {
                -1
            };
        }
        if !fstat_fd(fd).is_ok_and(|st| is_reg(st.st_mode)) {
            libc::close(fd);
            return -1;
        }
        flock_fd(fd)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_shared_nofollow(path: *const c_char) -> i64 {
        let Some(p) = c_str(path) else { return -1 };
        let fd = retry_fd(|| {
            libc::open(
                p.as_ptr(),
                libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
                0 as libc::c_uint,
            )
        });
        if fd < 0 {
            return if matches!(errno(), libc::ENOENT | libc::ENOTDIR) {
                -2
            } else {
                -1
            };
        }
        if !fstat_fd(fd).is_ok_and(|st| is_reg(st.st_mode)) {
            libc::close(fd);
            return -1;
        }
        if let Err(e) = retry_rc(|| libc::flock(fd, libc::LOCK_SH | libc::LOCK_NB)) {
            libc::close(fd);
            return if e == libc::EWOULDBLOCK || e == libc::EAGAIN {
                0
            } else {
                -1
            };
        }
        let id = NEXT_FLOCK_ID.fetch_add(1, Ordering::Relaxed);
        FLOCKS.lock().unwrap().insert(id, fd);
        id
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_unlock(handle: i64) -> i32 {
        let Some(fd) = FLOCKS.lock().unwrap().remove(&handle) else {
            return 0;
        };
        libc::flock(fd, libc::LOCK_UN);
        i32::from(libc::close(fd) == 0)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_realpath_err(
        path: *const c_char,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_err, -1);
        let Some(p) = c_str(path) else {
            return null_mut();
        };
        let r = libc::realpath(p.as_ptr(), null_mut());
        if r.is_null() {
            let e = errno();
            set(out_err, if e == libc::ENOTDIR { -1 } else { map_err(e) });
            return null_mut();
        }
        let res = c_alloc_bytes(CStr::from_ptr(r).to_bytes(), out_len);
        libc::free(r.cast());
        if !res.is_null() {
            set(out_err, 0);
        }
        res
    }

    unsafe fn stat_impl(
        path: *const c_char,
        follow: bool,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_err, -1);
        let Some(p) = c_str(path) else {
            return null_mut();
        };
        let mut st = MaybeUninit::<libc::stat>::uninit();
        let rc = if follow {
            libc::stat(p.as_ptr(), st.as_mut_ptr())
        } else {
            libc::lstat(p.as_ptr(), st.as_mut_ptr())
        };
        if rc != 0 {
            set(out_err, map_err(errno()));
            return null_mut();
        }
        let st = st.assume_init();
        let kind = if is_reg(st.st_mode) {
            "file"
        } else if is_dir(st.st_mode) {
            "dir"
        } else if is_lnk(st.st_mode) {
            "link"
        } else {
            "other"
        };
        let s = format!(
            "{kind}|{}|{}|{}|{}|{}|{}|{}",
            st.st_size as i64,
            i32::from((st.st_mode & 0o111) != 0),
            mtime_ms(&st),
            st.st_dev as u64,
            st.st_ino as u64,
            (st.st_mode as u32) & 0o7777,
            st.st_uid as i32
        );
        let res = c_alloc_bytes(s.as_bytes(), out_len);
        if !res.is_null() {
            set(out_err, 0);
        }
        res
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_lstat_err(
        path: *const c_char,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        stat_impl(path, false, out_len, out_err)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_stat_err(
        path: *const c_char,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        stat_impl(path, true, out_len, out_err)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_chmod(path: *const c_char, mode: i32) -> i32 {
        let Some(p) = c_str(path) else { return 0 };
        i32::from(libc::chmod(p.as_ptr(), mode as libc::mode_t) == 0)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_is_dir_symlink(_path: *const c_char) -> i32 {
        0
    }

    struct Fd(c_int);
    impl Drop for Fd {
        fn drop(&mut self) {
            unsafe { libc::close(self.0) };
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_range_meta(
        path: *const c_char,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_total_size: *mut i64,
        out_mtime_ms: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_total_size, 0);
        set(out_mtime_ms, 0);
        set(out_err, -1);
        let Some(p) = c_str(path) else {
            set(out_err, -6);
            return null_mut();
        };
        if offset < 0 || len < 0 || len > i32::MAX as i64 || offset > i64::MAX - len {
            set(out_err, -6);
            return null_mut();
        }
        let fd = retry_fd(|| {
            libc::open(
                p.as_ptr(),
                libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC,
                0 as libc::c_uint,
            )
        });
        if fd < 0 {
            set(out_err, map_err(errno()));
            return null_mut();
        }
        let fd = Fd(fd);
        let st = match fstat_fd(fd.0) {
            Ok(s) => s,
            Err(e) => {
                set(out_err, map_err(e));
                return null_mut();
            }
        };
        if is_dir(st.st_mode) {
            set(out_err, -4);
            return null_mut();
        }
        if !is_reg(st.st_mode) {
            set(out_err, -5);
            return null_mut();
        }
        let fsz = st.st_size as i64;
        set(out_total_size, fsz);
        set(out_mtime_ms, mtime_ms(&st));
        if len == 0 || offset >= fsz {
            set(out_err, 0);
            return c_alloc_bytes(&[], out_len);
        }
        let want = len.min(fsz - offset) as usize;
        let buf = libc::malloc(want.max(1)) as *mut u8;
        if buf.is_null() {
            return null_mut();
        }
        match pread_all(fd.0, buf, want, offset) {
            Ok(got) => {
                set(out_len, got as i64);
                set(out_err, 0);
                buf.cast()
            }
            Err(e) => {
                libc::free(buf.cast());
                set(out_err, map_err(e));
                null_mut()
            }
        }
    }

    unsafe fn write_at_fd(
        fd: c_int,
        offset: i64,
        data: *const u8,
        len: i64,
        has_at_least: i32,
        at_least: i64,
        has_trunc: i32,
        trunc_to: i64,
        do_sync: i32,
        out_size: *mut i64,
        out_short: *mut i32,
    ) -> i32 {
        let fd = Fd(fd);
        let st = match fstat_fd(fd.0) {
            Ok(s) => s,
            Err(e) => return map_err(e),
        };
        if is_dir(st.st_mode) {
            return -4;
        }
        if !is_reg(st.st_mode) {
            return -5;
        }
        if has_at_least != 0 && (st.st_size as i64) < at_least {
            set(out_size, st.st_size as i64);
            set(out_short, 1);
            return 0;
        }
        if let Err(e) = pwrite_all(fd.0, data, len as usize, offset) {
            return map_err(e);
        }
        if has_trunc != 0
            && trunc_to >= 0
            && let Err(e) = retry_rc(|| libc::ftruncate(fd.0, trunc_to as libc::off_t))
        {
            return map_err(e);
        }
        if do_sync != 0
            && let Err(e) = retry_rc(|| libc::fsync(fd.0))
        {
            return map_err(e);
        }
        match fstat_fd(fd.0) {
            Ok(s) => set(out_size, s.st_size as i64),
            Err(e) => return map_err(e),
        }
        let raw = fd.0;
        std::mem::forget(fd);
        if libc::close(raw) == 0 {
            0
        } else {
            map_err(errno())
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_at(
        path: *const c_char,
        offset: i64,
        data: *const u8,
        len: i64,
        create: i32,
        has_at_least: i32,
        at_least: i64,
        has_truncate: i32,
        truncate_to: i64,
        do_sync: i32,
        out_size: *mut i64,
        out_short: *mut i32,
    ) -> i32 {
        set(out_size, 0);
        set(out_short, 0);
        let Some(p) = c_str(path) else { return -6 };
        if offset < 0 || len < 0 || len > i32::MAX as i64 || offset > i64::MAX - len {
            return -6;
        }
        let mut flags = libc::O_RDWR
            | libc::O_NONBLOCK
            | libc::O_CLOEXEC
            | if create != 0 {
                libc::O_CREAT | libc::O_TRUNC
            } else {
                0
            };
        if p.to_bytes().ends_with(b".part") {
            flags |= libc::O_NOFOLLOW;
        }
        let fd = retry_fd(|| libc::open(p.as_ptr(), flags, 0o644 as libc::c_uint));
        if fd < 0 {
            return map_err(errno());
        }
        write_at_fd(
            fd,
            offset,
            data,
            len,
            has_at_least,
            at_least,
            has_truncate,
            truncate_to,
            do_sync,
            out_size,
            out_short,
        )
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_sync_file(path: *const c_char) -> i32 {
        let Some(p) = c_str(path) else { return -6 };
        let mut fd = retry_fd(|| {
            libc::open(
                p.as_ptr(),
                libc::O_RDWR | libc::O_NONBLOCK | libc::O_CLOEXEC,
                0 as libc::c_uint,
            )
        });
        if fd < 0 && matches!(errno(), libc::EACCES | libc::EROFS) {
            fd = retry_fd(|| {
                libc::open(
                    p.as_ptr(),
                    libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC,
                    0 as libc::c_uint,
                )
            });
        }
        if fd < 0 {
            return map_err(errno());
        }
        let st = match fstat_fd(fd) {
            Ok(s) => s,
            Err(e) => {
                libc::close(fd);
                return map_err(e);
            }
        };
        if is_dir(st.st_mode) {
            libc::close(fd);
            return -4;
        }
        if !is_reg(st.st_mode) {
            libc::close(fd);
            return -5;
        }
        let rc = retry_rc(|| libc::fsync(fd));
        libc::close(fd);
        rc.map_or_else(map_err, |()| 0)
    }

    unsafe fn finish_ro(fd: c_int, out_size: *mut i64, out_err: *mut i32) -> i64 {
        let st = match fstat_fd(fd) {
            Ok(s) => s,
            Err(e) => {
                libc::close(fd);
                set(out_err, map_err(e));
                return -1;
            }
        };
        if is_dir(st.st_mode) {
            libc::close(fd);
            set(out_err, -4);
            return -1;
        }
        if !is_reg(st.st_mode) {
            libc::close(fd);
            set(out_err, -5);
            return -1;
        }
        let id = NEXT_RO_ID.fetch_add(1, Ordering::Relaxed);
        RO_FILES.lock().unwrap().insert(id, Arc::new(RoFile(fd)));
        set(out_size, st.st_size as i64);
        set(out_err, 0);
        id
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_open_ro(
        path: *const c_char,
        out_size: *mut i64,
        out_err: *mut i32,
    ) -> i64 {
        set(out_size, 0);
        set(out_err, -1);
        let Some(p) = c_str(path) else {
            set(out_err, -6);
            return -1;
        };
        let fd = retry_fd(|| {
            libc::open(
                p.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                0 as libc::c_uint,
            )
        });
        if fd < 0 {
            let e = errno();
            set(out_err, if e == libc::ELOOP { -5 } else { map_err(e) });
            return -1;
        }
        finish_ro(fd, out_size, out_err)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_open_ro_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        out_size: *mut i64,
        out_err: *mut i32,
    ) -> i64 {
        set(out_size, 0);
        set(out_err, -1);
        if c_str(root).is_none() || c_str(rel).is_none() {
            set(out_err, -6);
            return -1;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, false) else {
            set(out_err, -5);
            return -1;
        };
        let fd = retry_fd(|| {
            libc::openat(
                dfd,
                leaf.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                0 as libc::c_uint,
            )
        });
        let e = errno();
        libc::close(dfd);
        if fd < 0 {
            set(out_err, if e == libc::ELOOP { -5 } else { map_err(e) });
            return -1;
        }
        finish_ro(fd, out_size, out_err)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_pread(
        handle: i64,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_err, -1);
        if handle <= 0 || offset < 0 || len < 0 || len > i32::MAX as i64 || offset > i64::MAX - len
        {
            set(out_err, -6);
            return null_mut();
        }
        let Some(ro) = RO_FILES.lock().unwrap().get(&handle).cloned() else {
            set(out_err, -2);
            return null_mut();
        };
        if len == 0 {
            let r = c_alloc_bytes(&[], out_len);
            set(out_err, if r.is_null() { -1 } else { 0 });
            return r;
        }
        let buf = libc::malloc(len as usize) as *mut u8;
        if buf.is_null() {
            return null_mut();
        }
        match pread_all(ro.0, buf, len as usize, offset) {
            Ok(got) => {
                set(out_len, got as i64);
                set(out_err, 0);
                buf.cast()
            }
            Err(e) => {
                libc::free(buf.cast());
                set(out_err, map_err(e));
                null_mut()
            }
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_close(handle: i64) -> i32 {
        if handle <= 0 {
            return 0;
        }
        i32::from(RO_FILES.lock().unwrap().remove(&handle).is_some())
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_create_excl_open_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        mode: i32,
        out_err: *mut i32,
    ) -> i64 {
        set(out_err, -1);
        if c_str(root).is_none() || c_str(rel).is_none() {
            set(out_err, -6);
            return -1;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, true) else {
            set(out_err, -5);
            return -1;
        };
        let m = if mode > 0 {
            mode as libc::c_uint
        } else {
            0o600
        };
        let fd = retry_fd(|| {
            libc::openat(
                dfd,
                leaf.as_ptr(),
                libc::O_WRONLY
                    | libc::O_CREAT
                    | libc::O_EXCL
                    | libc::O_NOFOLLOW
                    | libc::O_NONBLOCK
                    | libc::O_CLOEXEC,
                m,
            )
        });
        let e = errno();
        libc::close(dfd);
        if fd < 0 {
            set(
                out_err,
                match e {
                    libc::EEXIST => -7,
                    libc::ELOOP => -5,
                    libc::ENOENT => -2,
                    _ => -1,
                },
            );
            return -1;
        }
        let id = NEXT_RW_ID.fetch_add(1, Ordering::Relaxed);
        RW_FILES.lock().unwrap().insert(id, Arc::new(RwFile(fd)));
        set(out_err, 0);
        id
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_pwrite(
        handle: i64,
        data: *const u8,
        len: i64,
        offset: i64,
    ) -> i32 {
        if handle <= 0 || len < 0 || offset < 0 || (len > 0 && data.is_null()) {
            return -6;
        }
        let Some(rw) = RW_FILES.lock().unwrap().get(&handle).cloned() else {
            return -2;
        };
        match pwrite_all(rw.0, data, len as usize, offset) {
            Ok(()) => 0,
            Err(_) => -1,
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_rw_close(handle: i64) -> i32 {
        if handle <= 0 {
            return 0;
        }
        i32::from(RW_FILES.lock().unwrap().remove(&handle).is_some())
    }

    #[cfg(target_os = "macos")]
    unsafe extern "C" {
        fn renameatx_np(
            fromfd: c_int,
            from: *const c_char,
            tofd: c_int,
            to: *const c_char,
            flags: libc::c_uint,
        ) -> c_int;
    }
    #[cfg(target_os = "macos")]
    const RENAME_EXCL: libc::c_uint = 0x0000_0004;

    unsafe fn same_reg_inode(dirfd: c_int, leaf: &CStr, fd_st: &libc::stat) -> bool {
        let mut path_st = MaybeUninit::<libc::stat>::uninit();
        if libc::fstatat(
            dirfd,
            leaf.as_ptr(),
            path_st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        ) != 0
        {
            return false;
        }
        let p = path_st.assume_init();
        is_reg(p.st_mode) && p.st_dev == fd_st.st_dev && p.st_ino == fd_st.st_ino
    }

    unsafe fn unlink_if_same_inode(dirfd: c_int, leaf: &CStr, fd_st: &libc::stat) {
        if same_reg_inode(dirfd, leaf, fd_st) {
            let _ = libc::unlinkat(dirfd, leaf.as_ptr(), 0);
        }
    }

    unsafe fn unlink_part_if_same(root: &Option<CString>, part: &Option<CString>, fd: c_int) {
        if let (Some(r), Some(p)) = (root, part)
            && let Some((src_dirfd, src_leaf)) = walk_dir_nofollow(r.as_ptr(), p.as_ptr(), false)
        {
            if let Ok(fd_st) = fstat_fd(fd) {
                unlink_if_same_inode(src_dirfd, &src_leaf, &fd_st);
            }
            libc::close(src_dirfd);
        }
    }

    pub(super) struct FsyncTask {
        pub(super) event_id: u64,
        pub(super) slot_idx: usize,
        pub(super) state: Arc<AtomicI32>,
        pub(super) rw: Arc<RwFile>,
        pub(super) do_publish: bool,
        pub(super) root: Option<CString>,
        pub(super) part_rel: Option<CString>,
        pub(super) dst_rel: Option<CString>,
    }

    unsafe fn fsync_publish_posix(task: &FsyncTask, fd: c_int) -> i32 {
        let (Some(root), Some(part), Some(dst)) = (&task.root, &task.part_rel, &task.dst_rel)
        else {
            return -1;
        };
        let Ok(fd_st) = fstat_fd(fd) else { return -5 };
        if !is_reg(fd_st.st_mode) {
            return -5;
        }
        let Some((dst_dirfd, dst_leaf)) = walk_dir_nofollow(root.as_ptr(), dst.as_ptr(), true)
        else {
            return -5;
        };
        let src_opt = walk_dir_nofollow(root.as_ptr(), part.as_ptr(), false);
        let mut rc = 0i32;
        if !fsync_try_enter_committing(&task.state) {
            if let Some((sdfd, ref sleaf)) = src_opt {
                unlink_if_same_inode(sdfd, sleaf, &fd_st);
            }
            rc = -9;
        } else {
            let mut linked = false;
            #[allow(unused_mut)]
            let mut already_unlinked = false;
            #[cfg(target_os = "linux")]
            {
                let proc_fd = CString::new(format!("/proc/self/fd/{fd}")).unwrap();
                if libc::linkat(
                    libc::AT_FDCWD,
                    proc_fd.as_ptr(),
                    dst_dirfd,
                    dst_leaf.as_ptr(),
                    libc::AT_SYMLINK_FOLLOW,
                ) == 0
                {
                    linked = true;
                } else {
                    match errno() {
                        libc::EEXIST => rc = -7,
                        libc::ELOOP => rc = -5,
                        _ => {}
                    }
                }
            }
            #[cfg(target_os = "macos")]
            if let Some((sdfd, ref sleaf)) = src_opt {
                if !same_reg_inode(sdfd, sleaf, &fd_st) {
                    rc = -5;
                } else if renameatx_np(
                    sdfd,
                    sleaf.as_ptr(),
                    dst_dirfd,
                    dst_leaf.as_ptr(),
                    RENAME_EXCL,
                ) == 0
                {
                    linked = true;
                    already_unlinked = true;
                } else {
                    let se = errno();
                    if se != libc::ENOTSUP {
                        rc = match se {
                            libc::EEXIST => -7,
                            libc::ENOENT => -2,
                            libc::ELOOP => -5,
                            _ => -1,
                        };
                    }
                }
            } else {
                rc = -5;
            }
            if !linked && rc == 0 {
                if let Some((sdfd, ref sleaf)) = src_opt {
                    if !same_reg_inode(sdfd, sleaf, &fd_st) {
                        rc = -5;
                    } else if libc::linkat(sdfd, sleaf.as_ptr(), dst_dirfd, dst_leaf.as_ptr(), 0)
                        != 0
                    {
                        rc = match errno() {
                            libc::EEXIST => -7,
                            libc::ENOENT => -2,
                            libc::ELOOP => -5,
                            _ => -1,
                        };
                    } else {
                        linked = true;
                    }
                } else {
                    rc = -5;
                }
            }
            if ((linked && !already_unlinked && rc == 0) || (!linked && rc != 0 && rc != -9))
                && let Some((sdfd, ref sleaf)) = src_opt
            {
                unlink_if_same_inode(sdfd, sleaf, &fd_st);
            }
        }
        if let Some((sdfd, _)) = src_opt {
            libc::close(sdfd);
        }
        libc::close(dst_dirfd);
        rc
    }

    pub(super) fn fsync_run_task(task: FsyncTask) {
        let fd = task.rw.0;
        let mut rc = 0i32;
        let mut is_cancelled = task.state.load(Ordering::Acquire) == FSYNC_CANCELLED;
        unsafe {
            if !is_cancelled && retry_rc(|| libc::fsync(fd)).is_err() {
                rc = -1;
            }
            if task.state.load(Ordering::Acquire) == FSYNC_CANCELLED {
                is_cancelled = true;
            }
            if is_cancelled {
                if task.do_publish {
                    unlink_part_if_same(&task.root, &task.part_rel, fd);
                }
                rc = -9;
            } else if rc == 0 && task.do_publish {
                rc = fsync_publish_posix(&task, fd);
            }
            if task.do_publish && rc != 0 && rc != -9 {
                unlink_part_if_same(&task.root, &task.part_rel, fd);
            }
            if let Ok(owned) = Arc::try_unwrap(task.rw)
                && owned.close_checked() != 0
                && rc == 0
            {
                rc = -1;
            }
        }
        fsync_slot_release(task.slot_idx);
        push_fsync_done(task.event_id, rc);
        FSYNC_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
    }

    pub(super) unsafe fn fsync_spawn_impl(
        event_id: u64,
        handle: i64,
        do_publish: bool,
        root: *const c_char,
        part_rel: *const c_char,
        dst_rel: *const c_char,
    ) -> i32 {
        if handle <= 0 {
            return 0;
        }
        let (root_c, part_c, dst_c) = if do_publish {
            let (Some(r), Some(p), Some(d)) = (c_str(root), c_str(part_rel), c_str(dst_rel)) else {
                return 0;
            };
            (Some(r.to_owned()), Some(p.to_owned()), Some(d.to_owned()))
        } else {
            (None, None, None)
        };
        let Some(rw) = RW_FILES.lock().unwrap().remove(&handle) else {
            return 0;
        };
        spawn_fsync_worker(event_id, move |slot_idx, state| {
            fsync_run_task(FsyncTask {
                event_id,
                slot_idx,
                state,
                rw,
                do_publish,
                root: root_c,
                part_rel: part_c,
                dst_rel: dst_c,
            });
        })
    }

    #[cfg(test)]
    pub(super) unsafe fn take_rw_for_test(handle: i64) -> Option<Arc<RwFile>> {
        RW_FILES.lock().unwrap().remove(&handle)
    }

    /// The entries of the directory at `rel` under `root` (`root` itself where `rel` is empty), each line
    /// `name\tkind\tmode\n` (`file`, `dir`, `link`, `other`), with no part of `rel` followed if a link: the directory
    /// is opened `O_NOFOLLOW` part by part, then listed and each entry `fstatat`'d on that one descriptor, never by its
    /// path again. Names holding a tab or a line feed are left out. Null when a part is a link or no directory.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_dir_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        out_len: *mut i64,
    ) -> *mut c_void {
        set(out_len, 0);
        let Some(root_cs) = c_str(root) else {
            return null_mut();
        };
        if rel.is_null() {
            return null_mut();
        }
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let rb = CStr::from_ptr(rel).to_bytes();
        let dfd = if rb.is_empty() || rb == b"." {
            libc::open(root_cs.as_ptr(), flags)
        } else {
            let Some((parent, leaf)) = walk_dir_nofollow(root, rel, false) else {
                return null_mut();
            };
            let fd = libc::openat(parent, leaf.as_ptr(), flags);
            libc::close(parent);
            fd
        };
        if dfd < 0 {
            return null_mut();
        }
        let dfd = Fd(dfd);
        let listed = libc::dup(dfd.0);
        if listed < 0 {
            return null_mut();
        }
        let dir = libc::fdopendir(listed);
        if dir.is_null() {
            libc::close(listed);
            return null_mut();
        }
        let mut out = Vec::new();
        loop {
            let ent = libc::readdir(dir);
            if ent.is_null() {
                break;
            }
            let name = CStr::from_ptr((*ent).d_name.as_ptr());
            let nb = name.to_bytes();
            if nb == b"." || nb == b".." || nb.iter().any(|&b| b == b'\t' || b == b'\n') {
                continue;
            }
            let mut st = MaybeUninit::<libc::stat>::uninit();
            if libc::fstatat(
                dfd.0,
                name.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            ) != 0
            {
                continue;
            }
            let st = st.assume_init();
            let kind: &[u8] = if is_reg(st.st_mode) {
                b"file"
            } else if is_dir(st.st_mode) {
                b"dir"
            } else if is_lnk(st.st_mode) {
                b"link"
            } else {
                b"other"
            };
            out.extend_from_slice(nb);
            out.push(b'\t');
            out.extend_from_slice(kind);
            out.push(b'\t');
            out.extend_from_slice(((st.st_mode as u32) & 0o7777).to_string().as_bytes());
            out.push(b'\n');
        }
        libc::closedir(dir);
        c_alloc_bytes(&out, out_len)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_size: *mut i64,
    ) -> *mut c_void {
        read_under_nofollow_impl(root, rel, offset, len, out_len, out_size, false)
    }

    /// `sts_read_under_nofollow` refusing an owner-only file (no group or other bits), as the descriptor it opened says:
    /// what is shared (skills) is never read from a file made private after it was listed.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_public_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_size: *mut i64,
    ) -> *mut c_void {
        read_under_nofollow_impl(root, rel, offset, len, out_len, out_size, true)
    }

    unsafe fn read_under_nofollow_impl(
        root: *const c_char,
        rel: *const c_char,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_size: *mut i64,
        refuse_private: bool,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_size, 0);
        if offset < 0 || len < 0 {
            return null_mut();
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, false) else {
            return null_mut();
        };
        let fd = libc::openat(
            dfd,
            leaf.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        );
        libc::close(dfd);
        if fd < 0 {
            return null_mut();
        }
        let fd = Fd(fd);
        let Ok(st) = fstat_fd(fd.0) else {
            return null_mut();
        };
        if !is_reg(st.st_mode) || (refuse_private && (st.st_mode & 0o077) == 0) {
            return null_mut();
        }
        let fsz = st.st_size as i64;
        set(out_size, fsz);
        if offset > fsz {
            return null_mut();
        }
        let want = len.min(fsz - offset);
        if want <= 0 {
            return c_alloc_bytes(&[], out_len);
        }
        let buf = libc::malloc(want as usize) as *mut u8;
        if buf.is_null() {
            return null_mut();
        }
        match pread_all(fd.0, buf, want as usize, offset) {
            Ok(got) => {
                set(out_len, got as i64);
                buf.cast()
            }
            Err(_) => {
                libc::free(buf.cast());
                null_mut()
            }
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        data: *const u8,
        len: i64,
        offset: i64,
        mode: i32,
        truncate_end: i32,
    ) -> i32 {
        if len < 0 || offset < 0 {
            return 0;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, true) else {
            return 0;
        };
        let m = if mode > 0 {
            mode as libc::c_uint
        } else {
            0o600
        };
        let fd = libc::openat(
            dfd,
            leaf.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            m,
        );
        libc::close(dfd);
        if fd < 0 {
            return 0;
        }
        let fd = Fd(fd);
        let Ok(st) = fstat_fd(fd.0) else { return 0 };
        if !is_reg(st.st_mode) {
            return 0;
        }
        if offset > st.st_size as i64 {
            return -2;
        }
        if pwrite_all(fd.0, data, len as usize, offset).is_err()
            || (truncate_end != 0
                && retry_rc(|| libc::ftruncate(fd.0, (offset + len) as libc::off_t)).is_err())
        {
            return 0;
        }
        let raw = fd.0;
        std::mem::forget(fd);
        i32::from(libc::close(raw) == 0)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_create_excl_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        mode: i32,
    ) -> i32 {
        if root.is_null() || rel.is_null() {
            return -1;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, true) else {
            return -5;
        };
        let fd = libc::openat(
            dfd,
            leaf.as_ptr(),
            libc::O_WRONLY
                | libc::O_CREAT
                | libc::O_EXCL
                | libc::O_NOFOLLOW
                | libc::O_NONBLOCK
                | libc::O_CLOEXEC,
            if mode > 0 {
                mode as libc::c_uint
            } else {
                0o600
            },
        );
        let e = errno();
        libc::close(dfd);
        if fd < 0 {
            return match e {
                libc::EEXIST => -7,
                libc::ELOOP => -5,
                libc::ENOENT => -2,
                _ => -1,
            };
        }
        if libc::close(fd) == 0 { 0 } else { -1 }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_at_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        data: *const u8,
        len: i64,
        offset: i64,
        sync: i32,
    ) -> i32 {
        if root.is_null() || rel.is_null() || len < 0 || offset < 0 {
            return -1;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, false) else {
            return -5;
        };
        let fd = libc::openat(
            dfd,
            leaf.as_ptr(),
            libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        );
        let e = errno();
        libc::close(dfd);
        if fd < 0 {
            return match e {
                libc::ELOOP => -5,
                libc::ENOENT => -2,
                _ => -1,
            };
        }
        if !fstat_fd(fd).is_ok_and(|s| is_reg(s.st_mode)) {
            libc::close(fd);
            return -5;
        }
        if pwrite_all(fd, data, len as usize, offset).is_err()
            || (sync != 0 && retry_rc(|| libc::fsync(fd)).is_err())
        {
            libc::close(fd);
            return -1;
        }
        if libc::close(fd) == 0 { 0 } else { -1 }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_at_put_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        offset: i64,
        data: *const u8,
        len: i64,
        create: i32,
        has_at_least: i32,
        at_least: i64,
        has_truncate: i32,
        truncate_to: i64,
        do_sync: i32,
        out_size: *mut i64,
        out_short: *mut i32,
    ) -> i32 {
        set(out_size, 0);
        set(out_short, 0);
        if root.is_null()
            || rel.is_null()
            || offset < 0
            || len < 0
            || len > i32::MAX as i64
            || offset > i64::MAX - len
        {
            return -6;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, create != 0) else {
            return -5;
        };
        let flags = libc::O_RDWR
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | libc::O_CLOEXEC
            | if create != 0 { libc::O_CREAT } else { 0 };
        let fd = retry_fd(|| libc::openat(dfd, leaf.as_ptr(), flags, 0o644 as libc::c_uint));
        let e = errno();
        libc::close(dfd);
        if fd < 0 {
            return if e == libc::ELOOP { -5 } else { map_err(e) };
        }
        write_at_fd(
            fd,
            offset,
            data,
            len,
            has_at_least,
            at_least,
            has_truncate,
            truncate_to,
            do_sync,
            out_size,
            out_short,
        )
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_publish_noreplace_under_nofollow(
        root: *const c_char,
        src_rel: *const c_char,
        dst_rel: *const c_char,
    ) -> i32 {
        if root.is_null() || src_rel.is_null() || dst_rel.is_null() {
            return -1;
        }
        let Some((sdfd, sl)) = walk_dir_nofollow(root, src_rel, false) else {
            return -5;
        };
        let Some((ddfd, dl)) = walk_dir_nofollow(root, dst_rel, true) else {
            libc::close(sdfd);
            return -5;
        };
        let mut st = MaybeUninit::<libc::stat>::uninit();
        if libc::fstatat(
            sdfd,
            sl.as_ptr(),
            st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        ) != 0
            || !is_reg(st.assume_init().st_mode)
        {
            libc::close(ddfd);
            libc::close(sdfd);
            return -5;
        }
        let rc = if libc::linkat(sdfd, sl.as_ptr(), ddfd, dl.as_ptr(), 0) != 0 {
            match errno() {
                libc::EEXIST => -7,
                libc::ENOENT => -2,
                libc::ELOOP => -5,
                _ => -1,
            }
        } else if libc::unlinkat(sdfd, sl.as_ptr(), 0) == 0 {
            0
        } else {
            -1
        };
        libc::close(ddfd);
        libc::close(sdfd);
        rc
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_publish_replace_under_nofollow(
        root: *const c_char,
        src_rel: *const c_char,
        dst_rel: *const c_char,
    ) -> i32 {
        if root.is_null() || src_rel.is_null() || dst_rel.is_null() {
            return -1;
        }
        let Some((sdfd, sl)) = walk_dir_nofollow(root, src_rel, false) else {
            return -5;
        };
        let Some((ddfd, dl)) = walk_dir_nofollow(root, dst_rel, true) else {
            libc::close(sdfd);
            return -5;
        };
        let (mut st, mut dst) = (
            MaybeUninit::<libc::stat>::uninit(),
            MaybeUninit::<libc::stat>::uninit(),
        );
        let ok = libc::fstatat(
            sdfd,
            sl.as_ptr(),
            st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        ) == 0
            && is_reg(st.assume_init().st_mode)
            && !(libc::fstatat(
                ddfd,
                dl.as_ptr(),
                dst.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            ) == 0
                && !is_reg(dst.assume_init().st_mode));
        let rc = if !ok {
            -5
        } else if libc::renameat(sdfd, sl.as_ptr(), ddfd, dl.as_ptr()) != 0 {
            match errno() {
                libc::ENOENT => -2,
                libc::ELOOP | libc::EISDIR => -5,
                _ => -1,
            }
        } else {
            0
        };
        libc::close(ddfd);
        libc::close(sdfd);
        rc
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_atomic_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        data: *const u8,
        len: i64,
        mode: i32,
    ) -> i32 {
        if root.is_null() || rel.is_null() || len < 0 || (len > 0 && data.is_null()) {
            return -1;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, true) else {
            return -5;
        };
        let dfd = Fd(dfd);
        let mut dst = MaybeUninit::<libc::stat>::uninit();
        if libc::fstatat(
            dfd.0,
            leaf.as_ptr(),
            dst.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        ) == 0
            && !is_reg(dst.assume_init().st_mode)
        {
            return -5;
        }
        let hex = rand_hex16().unwrap_or_else(|| format!("{:016x}", libc::getpid() as u64));
        let tmp = CString::new(format!(".sts-atom-{hex}")).unwrap();
        let eff = if mode > 0 {
            (mode & 0o777) as libc::mode_t
        } else {
            0o600
        };
        let fd = libc::openat(
            dfd.0,
            tmp.as_ptr(),
            libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        );
        if fd < 0 {
            return -1;
        }
        let fd = Fd(fd);
        if write_all(fd.0, data, len as usize).is_err()
            || (eff != 0o600 && libc::fchmod(fd.0, eff) != 0)
            || retry_rc(|| libc::fsync(fd.0)).is_err()
        {
            let _ = libc::unlinkat(dfd.0, tmp.as_ptr(), 0);
            return -1;
        }
        if !fstat_fd(fd.0)
            .ok()
            .is_some_and(|fs| same_reg_inode(dfd.0, &tmp, &fs))
        {
            return -5;
        }
        if libc::renameat(dfd.0, tmp.as_ptr(), dfd.0, leaf.as_ptr()) != 0 {
            let e = errno();
            let _ = libc::unlinkat(dfd.0, tmp.as_ptr(), 0);
            return if e == libc::ELOOP || e == libc::EISDIR {
                -5
            } else {
                -1
            };
        }
        0
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_unlink_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
    ) -> i32 {
        if root.is_null() || rel.is_null() {
            return -1;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, false) else {
            return -5;
        };
        let rc = if libc::unlinkat(dfd, leaf.as_ptr(), 0) == 0 {
            0
        } else if errno() == libc::ENOENT {
            -2
        } else {
            -1
        };
        libc::close(dfd);
        rc
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_rmdir_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
    ) -> i32 {
        if root.is_null() || rel.is_null() {
            return -1;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, false) else {
            return -5;
        };
        let rc = if libc::unlinkat(dfd, leaf.as_ptr(), libc::AT_REMOVEDIR) == 0 {
            0
        } else {
            match errno() {
                libc::ENOENT => -2,
                libc::ENOTEMPTY | libc::EEXIST => -7,
                libc::ENOTDIR | libc::ELOOP => -5,
                _ => -1,
            }
        };
        libc::close(dfd);
        rc
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_ensure_dir_mode_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        mode: i32,
    ) -> i32 {
        if c_str(root).is_none() || c_str(rel).is_none() {
            return -6;
        }
        let Some((dfd, leaf)) = walk_dir_nofollow(root, rel, true) else {
            return -5;
        };
        let m = (mode & 0o777) as libc::mode_t;
        if libc::mkdirat(dfd, leaf.as_ptr(), m) != 0 && errno() != libc::EEXIST {
            let e = errno();
            libc::close(dfd);
            return if e == libc::ELOOP || e == libc::ENOTDIR {
                -5
            } else {
                -1
            };
        }
        let cfd = libc::openat(
            dfd,
            leaf.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        );
        let e = errno();
        libc::close(dfd);
        if cfd < 0 {
            return if e == libc::ELOOP || e == libc::ENOTDIR {
                -5
            } else {
                -1
            };
        }
        let rc = if libc::fchmod(cfd, m) == 0 { 0 } else { -1 };
        libc::close(cfd);
        rc
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_file_atomic(
        path: *const c_char,
        data: *const u8,
        len: i64,
        mode: i32,
    ) -> i32 {
        let Some(p) = c_str(path) else { return 0 };
        if len < 0 {
            return 0;
        }
        let pb = p.to_bytes();
        let slash = pb.iter().rposition(|&b| b == b'/');
        let dir_prefix = slash.map(|pos| &pb[..=pos]).unwrap_or(&[]);
        let enforce = mode >= 0;
        let open_mode = if enforce {
            (mode & 0o777) as libc::c_uint
        } else {
            0o666
        };
        let pid = libc::getpid() as i64;
        let (mut fd, mut tmp_c) = (-1, CString::default());
        for _ in 0..8 {
            let Some(hex) = rand_hex16() else { return 0 };
            let Ok(tc) =
                CString::new([dir_prefix, format!(".sf-tmp.{pid}.{hex}").as_bytes()].concat())
            else {
                return 0;
            };
            fd = libc::open(
                tc.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC,
                open_mode,
            );
            if fd >= 0 {
                tmp_c = tc;
                break;
            }
            if errno() != libc::EEXIST {
                return 0;
            }
        }
        if fd < 0 {
            return 0;
        }
        if (enforce && libc::fchmod(fd, open_mode as libc::mode_t) != 0)
            || write_all(fd, data, len as usize).is_err()
            || retry_rc(|| libc::fsync(fd)).is_err()
        {
            libc::close(fd);
            libc::unlink(tmp_c.as_ptr());
            return 0;
        }
        if libc::close(fd) != 0 || libc::rename(tmp_c.as_ptr(), p.as_ptr()) != 0 {
            libc::unlink(tmp_c.as_ptr());
            return 0;
        }
        let parent = match slash {
            Some(0) => CString::new("/").unwrap(),
            Some(pos) => CString::new(&pb[..pos]).unwrap_or_else(|_| CString::new(".").unwrap()),
            None => CString::new(".").unwrap(),
        };
        let dfd = libc::open(
            parent.as_ptr(),
            libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY,
        );
        if dfd >= 0 {
            let _ = libc::fsync(dfd);
            libc::close(dfd);
        }
        1
    }

    // --- CoW clone ---

    #[cfg(target_os = "macos")]
    unsafe extern "C" {
        fn clonefile(src: *const c_char, dst: *const c_char, flags: c_int) -> c_int;
        fn fclonefileat(
            srcfd: c_int,
            dst_dirfd: c_int,
            dst: *const c_char,
            flags: u32,
        ) -> c_int;
        fn acl_get_fd_np(fd: c_int, acl_type: c_int) -> *mut c_void;
        fn acl_get_entry(
            acl: *mut c_void,
            entry_id: c_int,
            entry_p: *mut *mut c_void,
        ) -> c_int;
        fn acl_free(obj: *mut c_void) -> c_int;
    }
    #[cfg(target_os = "macos")]
    const CLONE_NOFOLLOW: c_int = 0x0001;
    #[cfg(target_os = "macos")]
    const ACL_TYPE_EXTENDED: c_int = 0x0000_0100;
    #[cfg(target_os = "macos")]
    const ACL_FIRST_ENTRY: c_int = 0;
    #[cfg(target_os = "linux")]
    const FICLONE: libc::Ioctl = 0x4004_9409 as libc::Ioctl;

    #[cfg(target_os = "macos")]
    unsafe fn has_extended_acl(fd: c_int) -> bool {
        let acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
        if acl.is_null() {
            return errno() != libc::ENOENT;
        }
        let mut ent: *mut c_void = null_mut();
        let rc = acl_get_entry(acl, ACL_FIRST_ENTRY, &mut ent);
        let _ = acl_free(acl);
        rc == 0
    }

    #[cfg(target_os = "macos")]
    unsafe fn is_clean_apfs_fd(fd: c_int, st: &libc::stat) -> bool {
        is_reg(st.st_mode)
            && st.st_flags == 0
            && (st.st_mode & 0o7000) == 0
            && libc::flistxattr(fd, null_mut(), 0, 0) == 0
            && !has_extended_acl(fd)
    }

    unsafe fn verify_fd_gitblob(fd: c_int, expected_size: i64, expected_hash: &[u8]) -> Result<bool, c_int> {
        use sha1::Digest;
        if libc::lseek(fd, 0, libc::SEEK_SET) != 0 {
            return Err(errno());
        }
        let mut hasher = sha1::Sha1::new();
        hasher.update(format!("blob {expected_size}\0").as_bytes());
        let mut buf = vec![0u8; 256 * 1024];
        let mut total = 0i64;
        loop {
            let n = libc::read(fd, buf.as_mut_ptr().cast(), buf.len());
            if n < 0 {
                let e = errno();
                if e == libc::EINTR {
                    continue;
                }
                return Err(e);
            }
            if n == 0 {
                break;
            }
            total += n as i64;
            if total > expected_size {
                return Ok(false);
            }
            hasher.update(&buf[..n as usize]);
        }
        if total != expected_size {
            return Ok(false);
        }
        let got = hex::encode(hasher.finalize());
        Ok(got.as_bytes() == expected_hash)
    }

    unsafe fn copy_and_verify_fd(
        sfd: c_int,
        dfd: c_int,
        expected_size: i64,
        expected_hash: &[u8],
    ) -> Result<bool, c_int> {
        use sha1::Digest;
        if libc::lseek(sfd, 0, libc::SEEK_SET) != 0 {
            return Err(errno());
        }
        let mut hasher = sha1::Sha1::new();
        hasher.update(format!("blob {expected_size}\0").as_bytes());
        let mut buf = vec![0u8; 256 * 1024];
        let mut total = 0i64;
        loop {
            let n = libc::read(sfd, buf.as_mut_ptr().cast(), buf.len());
            if n < 0 {
                let e = errno();
                if e == libc::EINTR {
                    continue;
                }
                return Err(e);
            }
            if n == 0 {
                break;
            }
            total += n as i64;
            if total > expected_size {
                return Ok(false);
            }
            let chunk = &buf[..n as usize];
            hasher.update(chunk);
            write_all(dfd, chunk.as_ptr(), chunk.len())?;
        }
        if total != expected_size {
            return Ok(false);
        }
        let got = hex::encode(hasher.finalize());
        Ok(got.as_bytes() == expected_hash)
    }

    /// Safely clones (CoW where clean & supported, else clean byte copy) a verified regular file
    /// under `donor_root/donor_rel` into `<blobs_dir>/<tmp_name>` (created exclusively) and verifies
    /// its exact size and Git blob SHA-1.
    /// Returns: `1` = CoW cloned & verified, `2` = clean byte-copied & verified, `0` = miss/mismatch/non-regular, `< 0` = error.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_verified(
        donor_root: *const c_char,
        donor_rel: *const c_char,
        expected_size: i64,
        expected_hash: *const c_char,
        blobs_dir: *const c_char,
        tmp_name: *const c_char,
    ) -> i32 {
        if expected_size < 0 || expected_size > (1i64 << 30) {
            return -6;
        }
        let (Some(eh), Some(bd), Some(tn)) = (c_str(expected_hash), c_str(blobs_dir), c_str(tmp_name)) else {
            return -6;
        };
        if !is_hex40_lower(eh.to_bytes()) || !is_safe_single_name(tn.to_bytes()) {
            return -6;
        }
        let Some((parent_dfd, leaf)) = walk_dir_nofollow(donor_root, donor_rel, false) else {
            return 0;
        };
        let donor_fd = retry_fd(|| {
            libc::openat(
                parent_dfd,
                leaf.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                0 as libc::c_uint,
            )
        });
        libc::close(parent_dfd);
        if donor_fd < 0 {
            return 0;
        }
        let donor_fd = Fd(donor_fd);
        let Ok(dst_st) = fstat_fd(donor_fd.0) else {
            return 0;
        };
        if !is_reg(dst_st.st_mode) || dst_st.st_size as i64 != expected_size {
            return 0;
        }
        let blobs_dfd = retry_fd(|| {
            libc::open(
                bd.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0 as libc::c_uint,
            )
        });
        if blobs_dfd < 0 {
            return map_clone_err(errno());
        }
        let blobs_dfd = Fd(blobs_dfd);

        #[cfg(target_os = "macos")]
        {
            if is_clean_apfs_fd(donor_fd.0, &dst_st)
                && fclonefileat(donor_fd.0, blobs_dfd.0, tn.as_ptr(), CLONE_NOFOLLOW as u32) == 0
            {
                let tfd = retry_fd(|| {
                    libc::openat(
                        blobs_dfd.0,
                        tn.as_ptr(),
                        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                        0 as libc::c_uint,
                    )
                });
                if tfd >= 0 {
                    let tfd = Fd(tfd);
                    if let Ok(tst) = fstat_fd(tfd.0) {
                        if tst.st_size as i64 == expected_size && is_clean_apfs_fd(tfd.0, &tst) {
                            let _ = libc::fchmod(tfd.0, 0o600 as libc::mode_t);
                            match verify_fd_gitblob(tfd.0, expected_size, eh.to_bytes()) {
                                Ok(true) => return 1,
                                Ok(false) => {
                                    drop(tfd);
                                    libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                                    return 0;
                                }
                                Err(_) => {
                                    drop(tfd);
                                    libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                                    return -1;
                                }
                            }
                        }
                    }
                    drop(tfd);
                }
                // Cloned temp file failed clean metadata re-check: remove and fall back to clean byte copy from donor_fd.
                libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
            }
        }

        let tfd = retry_fd(|| {
            libc::openat(
                blobs_dfd.0,
                tn.as_ptr(),
                libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        });
        if tfd < 0 {
            return map_clone_err(errno());
        }
        let _ = libc::fchmod(tfd, 0o600 as libc::mode_t);

        #[cfg(target_os = "linux")]
        {
            if libc::ioctl(tfd, FICLONE, donor_fd.0) == 0 {
                match verify_fd_gitblob(tfd, expected_size, eh.to_bytes()) {
                    Ok(true) => {
                        if libc::close(tfd) != 0 {
                            let e = errno();
                            libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                            return map_clone_err(e);
                        }
                        return 1;
                    }
                    Ok(false) => {
                        libc::close(tfd);
                        libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                        return 0;
                    }
                    Err(e) => {
                        libc::close(tfd);
                        libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                        return map_clone_err(e);
                    }
                }
            }
            let _ = libc::ftruncate(tfd, 0);
            let _ = libc::lseek(tfd, 0, libc::SEEK_SET);
        }

        match copy_and_verify_fd(donor_fd.0, tfd, expected_size, eh.to_bytes()) {
            Ok(true) => {
                if libc::close(tfd) != 0 {
                    let e = errno();
                    libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                    return map_clone_err(e);
                }
                2
            }
            Ok(false) => {
                libc::close(tfd);
                libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                0
            }
            Err(e) => {
                libc::close(tfd);
                libc::unlinkat(blobs_dfd.0, tn.as_ptr(), 0);
                map_clone_err(e)
            }
        }
    }

    unsafe fn copy_fd(sfd: c_int, dfd: c_int) -> Result<(), c_int> {
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = libc::read(sfd, buf.as_mut_ptr().cast(), buf.len());
            if n < 0 {
                let e = errno();
                if e == libc::EINTR {
                    continue;
                }
                return Err(e);
            }
            if n == 0 {
                return Ok(());
            }
            write_all(dfd, buf.as_ptr(), n as usize)?;
        }
    }

    fn clone_tmp(dp: &[u8]) -> Option<CString> {
        let hex = rand_hex16()?;
        let pid = unsafe { libc::getpid() } as i64;
        let pref = dp
            .iter()
            .rposition(|&b| b == b'/')
            .map(|i| &dp[..=i])
            .unwrap_or(&[]);
        CString::new([pref, format!(".sf-clone.{pid}.{hex}").as_bytes()].concat()).ok()
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clones_at(dir_path: *const c_char) -> i32 {
        let Some(p) = c_str(dir_path) else { return -1 };
        #[cfg(target_os = "macos")]
        {
            let mut sfs = MaybeUninit::<libc::statfs>::uninit();
            if libc::statfs(p.as_ptr(), sfs.as_mut_ptr()) != 0 {
                return -1;
            }
            return i32::from(
                CStr::from_ptr(sfs.assume_init().f_fstypename.as_ptr()).to_bytes() == b"apfs",
            );
        }
        #[cfg(target_os = "linux")]
        {
            let Some(hex) = rand_hex16() else { return -1 };
            let (pid, db) = (libc::getpid() as i64, p.to_bytes());
            let sep = if db.ends_with(b"/") { "" } else { "/" };
            let Ok(pa) =
                CString::new([db, format!("{sep}.sf-cow-probe.{pid}.{hex}.a").as_bytes()].concat())
            else {
                return -1;
            };
            let Ok(pb) =
                CString::new([db, format!("{sep}.sf-cow-probe.{pid}.{hex}.b").as_bytes()].concat())
            else {
                return -1;
            };
            let fa = libc::open(
                pa.as_ptr(),
                libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            );
            if fa < 0 {
                return -1;
            }
            if libc::write(fa, b"x".as_ptr().cast(), 1) != 1 {
                libc::close(fa);
                libc::unlink(pa.as_ptr());
                return -1;
            }
            let fb = libc::open(
                pb.as_ptr(),
                libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            );
            if fb < 0 {
                libc::close(fa);
                libc::unlink(pa.as_ptr());
                return -1;
            }
            let rc = libc::ioctl(fb, FICLONE, fa);
            let e = errno();
            libc::close(fb);
            libc::close(fa);
            libc::unlink(pb.as_ptr());
            libc::unlink(pa.as_ptr());
            if rc == 0 {
                1
            } else if matches!(
                e,
                libc::EOPNOTSUPP | libc::ENOSYS | libc::EXDEV | libc::EINVAL | libc::ENOTTY
            ) {
                0
            } else {
                -1
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = p;
            0
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_same_cloneable_volume(
        dir_a: *const c_char,
        dir_b: *const c_char,
    ) -> i32 {
        let (Some(a), Some(b)) = (c_str(dir_a), c_str(dir_b)) else {
            return 0;
        };
        let (mut sa, mut sb) = (
            MaybeUninit::<libc::stat>::uninit(),
            MaybeUninit::<libc::stat>::uninit(),
        );
        if libc::stat(a.as_ptr(), sa.as_mut_ptr()) != 0
            || libc::stat(b.as_ptr(), sb.as_mut_ptr()) != 0
        {
            return 0;
        }
        if sa.assume_init().st_dev != sb.assume_init().st_dev {
            return 0;
        }
        i32::from(sts_clones_at(dir_b) == 1)
    }

    unsafe fn validate_clone(sp: &CStr, dp: &CStr, excl: i32) -> Result<libc::c_uint, i32> {
        let mut sst = MaybeUninit::<libc::stat>::uninit();
        if libc::lstat(sp.as_ptr(), sst.as_mut_ptr()) != 0 {
            return Err(map_clone_err(errno()));
        }
        let sst = sst.assume_init();
        if is_dir(sst.st_mode) {
            return Err(-4);
        }
        if !is_reg(sst.st_mode) {
            return Err(-5);
        }
        if excl == 0 {
            let mut dst = MaybeUninit::<libc::stat>::uninit();
            if libc::lstat(dp.as_ptr(), dst.as_mut_ptr()) == 0 && is_dir(dst.assume_init().st_mode)
            {
                return Err(-4);
            }
        }
        Ok((sst.st_mode & 0o777) as libc::c_uint)
    }

    unsafe fn open_clone_tmp(dp: &CStr, fmode: libc::c_uint) -> Result<(c_int, CString), i32> {
        for _ in 0..8 {
            let Some(tc) = clone_tmp(dp.to_bytes()) else {
                return Err(-1);
            };
            let fd = libc::open(
                tc.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                fmode,
            );
            if fd >= 0 {
                return Ok((fd, tc));
            }
            let e = errno();
            if e != libc::EEXIST {
                return Err(map_clone_err(e));
            }
        }
        Err(-1)
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    unsafe fn publish_tmp(tc: &CStr, dp: &CStr, excl: bool) -> i32 {
        if excl {
            let rc = libc::link(tc.as_ptr(), dp.as_ptr());
            let e = if rc == 0 { 0 } else { errno() };
            libc::unlink(tc.as_ptr());
            if rc != 0 { map_clone_err(e) } else { 1 }
        } else if libc::rename(tc.as_ptr(), dp.as_ptr()) != 0 {
            let e = errno();
            libc::unlink(tc.as_ptr());
            map_clone_err(e)
        } else {
            1
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_file(
        src: *const c_char,
        dst: *const c_char,
        excl: i32,
    ) -> i32 {
        let (Some(sp), Some(dp)) = (c_str(src), c_str(dst)) else {
            return -1;
        };
        let fmode = match validate_clone(sp, dp, excl) {
            Ok(m) => m,
            Err(e) => return e,
        };
        #[cfg(target_os = "macos")]
        {
            if excl != 0 {
                if clonefile(sp.as_ptr(), dp.as_ptr(), CLONE_NOFOLLOW) == 0 {
                    let _ = libc::utimes(dp.as_ptr(), null());
                    return 1;
                }
                let ce = errno();
                if ce == libc::EEXIST {
                    return -7;
                }
                #[allow(unreachable_patterns)]
                if !matches!(
                    ce,
                    libc::EXDEV | libc::ENOTSUP | libc::EINVAL | libc::EOPNOTSUPP
                ) {
                    return map_clone_err(ce);
                }
            } else {
                let mut fb = false;
                for _ in 0..8 {
                    let Some(tc) = clone_tmp(dp.to_bytes()) else {
                        return -1;
                    };
                    if clonefile(sp.as_ptr(), tc.as_ptr(), CLONE_NOFOLLOW) == 0 {
                        let _ = libc::utimes(tc.as_ptr(), null());
                        if libc::rename(tc.as_ptr(), dp.as_ptr()) != 0 {
                            let e = errno();
                            libc::unlink(tc.as_ptr());
                            return map_clone_err(e);
                        }
                        return 1;
                    }
                    let ce = errno();
                    if ce == libc::EEXIST {
                        continue;
                    }
                    #[allow(unreachable_patterns)]
                    if matches!(
                        ce,
                        libc::EXDEV | libc::ENOTSUP | libc::EINVAL | libc::EOPNOTSUPP
                    ) {
                        fb = true;
                        break;
                    }
                    return map_clone_err(ce);
                }
                if !fb {
                    return -1;
                }
            }
        }
        let sfd = libc::open(
            sp.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        );
        if sfd < 0 {
            return map_clone_err(errno());
        }
        if !fstat_fd(sfd).is_ok_and(|s| is_reg(s.st_mode)) {
            libc::close(sfd);
            return -5;
        }
        let (dfd, tmp_c) = if excl != 0 {
            let fd = libc::open(
                dp.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                fmode,
            );
            if fd < 0 {
                let e = errno();
                libc::close(sfd);
                return map_clone_err(e);
            }
            (fd, None)
        } else {
            match open_clone_tmp(dp, fmode) {
                Ok((fd, tc)) => (fd, Some(tc)),
                Err(e) => {
                    libc::close(sfd);
                    return e;
                }
            }
        };
        let up = tmp_c.as_deref().unwrap_or(dp);
        let _ = libc::fchmod(dfd, fmode as libc::mode_t);
        #[cfg(target_os = "linux")]
        let reflink = libc::ioctl(dfd, FICLONE, sfd) == 0;
        #[cfg(not(target_os = "linux"))]
        let reflink = false;
        let kind = if reflink {
            1
        } else {
            if let Err(e) = copy_fd(sfd, dfd) {
                libc::close(dfd);
                libc::close(sfd);
                libc::unlink(up.as_ptr());
                return map_clone_err(e);
            }
            2
        };
        if libc::close(dfd) != 0 {
            let e = errno();
            libc::close(sfd);
            libc::unlink(up.as_ptr());
            return map_clone_err(e);
        }
        libc::close(sfd);
        if let Some(tc) = tmp_c {
            if libc::rename(tc.as_ptr(), dp.as_ptr()) != 0 {
                let e = errno();
                libc::unlink(tc.as_ptr());
                return map_clone_err(e);
            }
        }
        kind
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_file_only(
        src: *const c_char,
        dst: *const c_char,
        excl: i32,
    ) -> i32 {
        let (Some(sp), Some(dp)) = (c_str(src), c_str(dst)) else {
            return -1;
        };
        let fmode = match validate_clone(sp, dp, excl) {
            Ok(m) => m,
            Err(e) => return e,
        };
        #[cfg(target_os = "macos")]
        {
            let _ = fmode;
            let mut tmp_c = None;
            for _ in 0..8 {
                let Some(tc) = clone_tmp(dp.to_bytes()) else {
                    return -1;
                };
                if clonefile(sp.as_ptr(), tc.as_ptr(), CLONE_NOFOLLOW) == 0 {
                    tmp_c = Some(tc);
                    break;
                }
                let ce = errno();
                if ce == libc::EEXIST {
                    continue;
                }
                #[allow(unreachable_patterns)]
                if matches!(
                    ce,
                    libc::EXDEV | libc::ENOTSUP | libc::EINVAL | libc::EOPNOTSUPP | libc::ENOSYS
                ) {
                    return -8;
                }
                return map_clone_err(ce);
            }
            let Some(tc) = tmp_c else { return -1 };
            if libc::utimes(tc.as_ptr(), null()) != 0 {
                let e = errno();
                libc::unlink(tc.as_ptr());
                return map_clone_err(e);
            }
            let mut sfd = retry_fd(|| {
                libc::open(
                    tc.as_ptr(),
                    libc::O_RDWR | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                    0 as libc::c_uint,
                )
            });
            if sfd < 0 && matches!(errno(), libc::EACCES | libc::EROFS) {
                sfd = retry_fd(|| {
                    libc::open(
                        tc.as_ptr(),
                        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                        0 as libc::c_uint,
                    )
                });
            }
            if sfd < 0 {
                let e = errno();
                libc::unlink(tc.as_ptr());
                return map_clone_err(e);
            }
            if let Err(e) = retry_rc(|| libc::fsync(sfd)) {
                libc::close(sfd);
                libc::unlink(tc.as_ptr());
                return map_clone_err(e);
            }
            if libc::close(sfd) != 0 {
                let e = errno();
                libc::unlink(tc.as_ptr());
                return map_clone_err(e);
            }
            return publish_tmp(&tc, dp, excl != 0);
        }
        #[cfg(target_os = "linux")]
        {
            let sfd = libc::open(
                sp.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            );
            if sfd < 0 {
                return map_clone_err(errno());
            }
            if !fstat_fd(sfd).is_ok_and(|s| is_reg(s.st_mode)) {
                libc::close(sfd);
                return -5;
            }
            let (tfd, tc) = match open_clone_tmp(dp, fmode) {
                Ok(v) => v,
                Err(e) => {
                    libc::close(sfd);
                    return e;
                }
            };
            if libc::ioctl(tfd, FICLONE, sfd) != 0 {
                let ie = errno();
                libc::close(tfd);
                libc::unlink(tc.as_ptr());
                libc::close(sfd);
                #[allow(unreachable_patterns)]
                if matches!(
                    ie,
                    libc::EXDEV
                        | libc::EOPNOTSUPP
                        | libc::ENOTSUP
                        | libc::EINVAL
                        | libc::ENOSYS
                        | libc::ENOTTY
                        | libc::EPERM
                ) {
                    return -8;
                }
                return map_clone_err(ie);
            }
            if libc::fchmod(tfd, fmode as libc::mode_t) != 0
                || retry_rc(|| libc::fsync(tfd)).is_err()
                || libc::close(tfd) != 0
            {
                let e = errno();
                libc::unlink(tc.as_ptr());
                libc::close(sfd);
                return map_clone_err(e);
            }
            libc::close(sfd);
            return publish_tmp(&tc, dp, excl != 0);
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = fmode;
            -8
        }
    }

    #[cfg(target_os = "linux")]
    struct DirPtr(*mut libc::DIR);
    #[cfg(target_os = "linux")]
    impl Drop for DirPtr {
        fn drop(&mut self) {
            unsafe { libc::closedir(self.0) };
        }
    }

    #[cfg(target_os = "linux")]
    unsafe fn clone_tree_linux(src: &[u8], dst: &[u8], depth: i32) -> i32 {
        if depth > 128 {
            return -1;
        }
        let Ok(sc) = CString::new(src) else { return -1 };
        let d = libc::opendir(sc.as_ptr());
        if d.is_null() {
            return map_clone_err(errno());
        }
        let d = DirPtr(d);
        let (ssep, dsep): (&[u8], &[u8]) = (
            if src.ends_with(b"/") { b"" } else { b"/" },
            if dst.ends_with(b"/") { b"" } else { b"/" },
        );
        loop {
            set_errno(0);
            let ent = libc::readdir(d.0);
            if ent.is_null() {
                let re = errno();
                return if re != 0 { map_clone_err(re) } else { 1 };
            }
            let name = CStr::from_ptr((*ent).d_name.as_ptr()).to_bytes();
            if name == b"." || name == b".." {
                continue;
            }
            let (sv, dv) = ([src, ssep, name].concat(), [dst, dsep, name].concat());
            let (Ok(sp), Ok(dp)) = (CString::new(sv.as_slice()), CString::new(dv.as_slice()))
            else {
                return -1;
            };
            let mut st = MaybeUninit::<libc::stat>::uninit();
            if libc::lstat(sp.as_ptr(), st.as_mut_ptr()) != 0 {
                return map_clone_err(errno());
            }
            let st = st.assume_init();
            let ts = [
                libc::timespec {
                    tv_sec: st.st_atime,
                    tv_nsec: st.st_atime_nsec,
                },
                libc::timespec {
                    tv_sec: st.st_mtime,
                    tv_nsec: st.st_mtime_nsec,
                },
            ];
            if is_lnk(st.st_mode) {
                let cap = if st.st_size > 0 {
                    st.st_size as usize + 1
                } else {
                    4096
                };
                let mut tb = vec![0u8; cap];
                let rl = libc::readlink(sp.as_ptr(), tb.as_mut_ptr().cast(), cap - 1);
                if rl < 0 {
                    return map_clone_err(errno());
                }
                tb.truncate(rl as usize);
                let Ok(tc) = CString::new(tb) else { return -1 };
                if libc::symlink(tc.as_ptr(), dp.as_ptr()) != 0 {
                    return map_clone_err(errno());
                }
                let _ = libc::utimensat(
                    libc::AT_FDCWD,
                    dp.as_ptr(),
                    ts.as_ptr(),
                    libc::AT_SYMLINK_NOFOLLOW,
                );
            } else if is_dir(st.st_mode) {
                let om = st.st_mode & 0o777;
                if libc::mkdir(dp.as_ptr(), om | 0o700) != 0 {
                    let e = errno();
                    if e != libc::EEXIST {
                        return map_clone_err(e);
                    }
                    let mut est = MaybeUninit::<libc::stat>::uninit();
                    if libc::lstat(dp.as_ptr(), est.as_mut_ptr()) != 0
                        || !is_dir(est.assume_init().st_mode)
                    {
                        return -7;
                    }
                    let _ = libc::chmod(dp.as_ptr(), om | 0o700);
                }
                let rc = clone_tree_linux(&sv, &dv, depth + 1);
                if rc != 1 {
                    return rc;
                }
                let _ = libc::chmod(dp.as_ptr(), om);
                let _ = libc::utimensat(libc::AT_FDCWD, dp.as_ptr(), ts.as_ptr(), 0);
            } else if is_reg(st.st_mode) {
                let om = st.st_mode & 0o777;
                let sfd = libc::open(
                    sp.as_ptr(),
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                );
                if sfd < 0 {
                    return map_clone_err(errno());
                }
                let sfd = Fd(sfd);
                let dfd = libc::open(
                    dp.as_ptr(),
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_CLOEXEC,
                    om as libc::c_uint,
                );
                if dfd < 0 {
                    return map_clone_err(errno());
                }
                let dfd = Fd(dfd);
                if libc::ioctl(dfd.0, FICLONE, sfd.0) != 0 {
                    libc::unlink(dp.as_ptr());
                    return -8;
                }
                let _ = libc::fchmod(dfd.0, om);
                let _ = libc::futimens(dfd.0, ts.as_ptr());
            } else {
                return -5;
            }
        }
    }

    unsafe fn nearest_ancestor(path: &[u8]) -> Option<CString> {
        let mut cur = path.to_vec();
        loop {
            while cur.len() > 1 && cur.last() == Some(&b'/') {
                cur.pop();
            }
            let c = CString::new(cur.as_slice()).ok()?;
            let mut st = MaybeUninit::<libc::stat>::uninit();
            if libc::stat(c.as_ptr(), st.as_mut_ptr()) == 0 {
                return Some(c);
            }
            match cur.iter().rposition(|&b| b == b'/') {
                None => {
                    let d = CString::new(".").unwrap();
                    return (libc::stat(d.as_ptr(), st.as_mut_ptr()) == 0).then_some(d);
                }
                Some(0) => {
                    if cur.len() == 1 {
                        return None;
                    }
                    cur.truncate(1);
                }
                Some(pos) => cur.truncate(pos),
            }
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_tree(src_dir: *const c_char, dst_dir: *const c_char) -> i32 {
        let (Some(sp), Some(dp)) = (c_str(src_dir), c_str(dst_dir)) else {
            return -1;
        };
        let Some(anc) = nearest_ancestor(dp.to_bytes()) else {
            return -8;
        };
        if sts_same_cloneable_volume(src_dir, anc.as_ptr()) != 1 {
            return -8;
        }
        if sts_mkdir_p(dst_dir) == 0 {
            return -1;
        }
        #[cfg(target_os = "macos")]
        {
            let d = libc::opendir(sp.as_ptr());
            if d.is_null() {
                return map_clone_err(errno());
            }
            let (sb, db) = (sp.to_bytes(), dp.to_bytes());
            let (ssep, dsep): (&[u8], &[u8]) = (
                if sb.ends_with(b"/") { b"" } else { b"/" },
                if db.ends_with(b"/") { b"" } else { b"/" },
            );
            loop {
                set_errno(0);
                let ent = libc::readdir(d);
                if ent.is_null() {
                    let re = errno();
                    if re != 0 {
                        libc::closedir(d);
                        return map_clone_err(re);
                    }
                    break;
                }
                let name = CStr::from_ptr((*ent).d_name.as_ptr()).to_bytes();
                if name == b"." || name == b".." {
                    continue;
                }
                let (Ok(sc), Ok(dc)) = (
                    CString::new([sb, ssep, name].concat()),
                    CString::new([db, dsep, name].concat()),
                ) else {
                    libc::closedir(d);
                    return -1;
                };
                if clonefile(sc.as_ptr(), dc.as_ptr(), CLONE_NOFOLLOW) != 0 {
                    let e = errno();
                    libc::closedir(d);
                    #[allow(unreachable_patterns)]
                    return if matches!(e, libc::EXDEV | libc::ENOTSUP | libc::EOPNOTSUPP) {
                        -8
                    } else {
                        map_clone_err(e)
                    };
                }
            }
            libc::closedir(d);
            1
        }
        #[cfg(target_os = "linux")]
        {
            clone_tree_linux(sp.to_bytes(), dp.to_bytes(), 0)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = sp;
            -8
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_utimes_now(path: *const c_char) -> i32 {
        let Some(p) = c_str(path) else { return 0 };
        i32::from(
            libc::utimensat(
                libc::AT_FDCWD,
                p.as_ptr(),
                null(),
                libc::AT_SYMLINK_NOFOLLOW,
            ) == 0,
        )
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_utimes_dir_children_now(dir_path: *const c_char) -> i32 {
        let Some(p) = c_str(dir_path) else { return 0 };
        let dfd = libc::open(
            p.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        );
        if dfd < 0 {
            return 0;
        }
        let ok = for_each_dirfd_entry(dfd, |name| {
            let mut st = MaybeUninit::<libc::stat>::uninit();
            if libc::fstatat(
                dfd,
                name.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            ) == 0
                && !is_lnk(st.assume_init().st_mode)
            {
                let _ = libc::utimensat(dfd, name.as_ptr(), null(), libc::AT_SYMLINK_NOFOLLOW);
            }
        });
        let rc = if ok {
            libc::futimens(dfd, null()) == 0
        } else {
            false
        };
        libc::close(dfd);
        i32::from(rc)
    }

    unsafe fn for_each_dirfd_entry(dfd: c_int, mut f: impl FnMut(&CStr)) -> bool {
        let dup = libc::dup(dfd);
        if dup < 0 {
            return false;
        }
        let dp = libc::fdopendir(dup);
        if dp.is_null() {
            libc::close(dup);
            return false;
        }
        let ok = loop {
            set_errno(0);
            let ent = libc::readdir(dp);
            if ent.is_null() {
                break errno() == 0;
            }
            let name = CStr::from_ptr((*ent).d_name.as_ptr());
            if name.to_bytes() != b"." && name.to_bytes() != b".." {
                f(name);
            }
        };
        libc::closedir(dp);
        ok
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_cleanup_stale_tar_extracts_dir(
        tmp_dir: *const c_char,
        now_ms: i64,
        min_age_ms: i64,
    ) -> i32 {
        let Some(p) = c_str(tmp_dir) else { return 0 };
        let dfd = libc::open(
            p.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        );
        if dfd < 0 {
            return if errno() == libc::ENOENT { 0 } else { -1 };
        }
        let mut removed = 0i32;
        let ok = for_each_dirfd_entry(dfd, |name| {
            if !is_tar_extract_bin(name.to_bytes()) {
                return;
            }
            let mut st = MaybeUninit::<libc::stat>::uninit();
            if libc::fstatat(
                dfd,
                name.as_ptr(),
                st.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            ) != 0
            {
                return;
            }
            let st = st.assume_init();
            if is_reg(st.st_mode)
                && (min_age_ms <= 0 || now_ms - (st.st_mtime as i64) * 1000 >= min_age_ms)
                && libc::unlinkat(dfd, name.as_ptr(), 0) == 0
            {
                removed += 1;
            }
        });
        libc::close(dfd);
        if ok { removed } else { -1 }
    }
}

// ===========================================================================
// Windows implementation (Win32 kernel32 FFI — MinGW GNU & MSVC compatible)
// ===========================================================================
#[cfg(windows)]
mod imp {
    use super::c_path_str as c_path;
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        CloseHandle, FILETIME, GetLastError, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CopyFileW, CreateDirectoryW, CreateFileW, DeleteFileW,
        FILE_ATTRIBUTE_TAG_INFO, FILE_DISPOSITION_INFO, FILE_RENAME_INFO, FindClose,
        FindFirstFileW, FindNextFileW, FlushFileBuffers, GetFileAttributesExW, GetFileAttributesW,
        GetFileInformationByHandle, GetFileInformationByHandleEx, GetFileSizeEx, GetFileType,
        GetFinalPathNameByHandleW, LockFileEx, MoveFileExW, ReadFile, RemoveDirectoryW,
        SetEndOfFile, SetFileAttributesW, SetFileInformationByHandle, SetFilePointerEx,
        SetFileTime, UnlockFileEx, WIN32_FILE_ATTRIBUTE_DATA, WIN32_FIND_DATAW, WriteFile,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;
    use windows_sys::Win32::System::SystemInformation::{GetSystemTimeAsFileTime, GetTickCount64};
    use windows_sys::Win32::System::Threading::{GetCurrentProcessId, Sleep};

    type H = HANDLE;
    const INV_H: H = INVALID_HANDLE_VALUE;
    const GEN_R: u32 = 0x8000_0000;
    const GEN_W: u32 = 0x4000_0000;
    const DEL: u32 = 0x0001_0000;
    const APPEND: u32 = 0x0004;
    const R_ATTR: u32 = 0x0080;
    const W_ATTR: u32 = 0x0100;
    const SH_RW: u32 = 0x3;
    const SH_RD: u32 = 0x5;
    const SH_ALL: u32 = 0x7;
    const CREATE_NEW: u32 = 1;
    const OPEN_EXIST: u32 = 3;
    const OPEN_ALW: u32 = 4;
    const ATTR_RO: u32 = 0x1;
    const ATTR_DIR: u32 = 0x10;
    const ATTR_NORM: u32 = 0x80;
    const ATTR_REP: u32 = 0x400;
    const INV_ATTR: u32 = u32::MAX;
    const FL_REP: u32 = 0x0020_0000;
    const FL_BAK: u32 = 0x0200_0000;
    const FT_DISK: u32 = 1;

    fn ov_at(off: u64) -> OVERLAPPED {
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.Anonymous.Anonymous.Offset = off as u32;
        ov.Anonymous.Anonymous.OffsetHigh = (off >> 32) as u32;
        ov
    }

    struct SendH(H);
    unsafe impl Send for SendH {}
    unsafe impl Sync for SendH {}
    struct RoFile(SendH);
    impl Drop for RoFile {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0.0) };
        }
    }
    pub(super) struct RwFile(SendH);
    impl RwFile {
        fn close_checked(self) -> i32 {
            let h = self.0.0;
            std::mem::forget(self);
            unsafe { if CloseHandle(h) != 0 { 0 } else { -1 } }
        }
    }
    impl Drop for RwFile {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0.0) };
        }
    }
    static FLOCKS: LazyLock<Mutex<HashMap<i64, SendH>>> = LazyLock::new(Mutex::default);
    static RO_FILES: LazyLock<Mutex<HashMap<i64, Arc<RoFile>>>> = LazyLock::new(Mutex::default);
    static RW_FILES: LazyLock<Mutex<HashMap<i64, Arc<RwFile>>>> = LazyLock::new(Mutex::default);

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }
    fn from_wide(b: &[u16]) -> String {
        String::from_utf16_lossy(&b[..b.iter().position(|&c| c == 0).unwrap_or(b.len())])
    }
    fn map_err(e: u32) -> i32 {
        match e {
            2 | 3 | 123 => -2,
            5 | 32 | 1314 => -3,
            267 => -4,
            _ => -1,
        }
    }
    unsafe fn map_open_err(w: &[u16], e: u32, dc: i32) -> i32 {
        if e == 5 {
            let a = GetFileAttributesW(w.as_ptr());
            if a != INV_ATTR && (a & ATTR_DIR) != 0 {
                return dc;
            }
        }
        map_err(e)
    }
    fn is_surrogate(t: &FILE_ATTRIBUTE_TAG_INFO) -> bool {
        (t.FileAttributes & ATTR_REP) != 0 && (t.ReparseTag & 0x2000_0000) != 0
    }
    fn ft_ms(f: FILETIME) -> i64 {
        let v = ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64;
        if v >= 116_444_736_000_000_000 {
            ((v - 116_444_736_000_000_000) / 10_000) as i64
        } else {
            0
        }
    }
    unsafe fn get_tag(h: H) -> Option<FILE_ATTRIBUTE_TAG_INFO> {
        let mut t = std::mem::zeroed::<FILE_ATTRIBUTE_TAG_INFO>();
        (GetFileInformationByHandleEx(
            h,
            9,
            (&mut t as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        ) != 0)
            .then_some(t)
    }
    unsafe fn move_retry(s: &[u16], d: &[u16], flags: u32) -> Result<(), u32> {
        for (i, ms) in [20, 40, 80, 160, 0].into_iter().enumerate() {
            if MoveFileExW(s.as_ptr(), d.as_ptr(), flags) != 0 {
                return Ok(());
            }
            let e = GetLastError();
            if i < 4 && matches!(e, 5 | 32 | 33) {
                Sleep(ms);
                continue;
            }
            return Err(e);
        }
        Err(GetLastError())
    }
    unsafe fn pread_ov(h: H, buf: *mut u8, want: usize, off: i64) -> Result<usize, u32> {
        let mut tot = 0usize;
        while tot < want {
            let cur = off as u64 + tot as u64;
            let mut ov = ov_at(cur);
            let mut got = 0u32;
            if ReadFile(
                h,
                buf.add(tot),
                (want - tot).min(0x7fff_ffff) as u32,
                &mut got,
                &mut ov,
            ) == 0
            {
                let e = GetLastError();
                if e == 38 {
                    break;
                }
                return Err(e);
            }
            if got == 0 {
                break;
            }
            tot += got as usize;
        }
        Ok(tot)
    }
    unsafe fn pwrite_ov(h: H, data: *const u8, len: usize, off: i64) -> Result<(), u32> {
        let mut done = 0usize;
        while done < len {
            let cur = off as u64 + done as u64;
            let mut ov = ov_at(cur);
            let mut put = 0u32;
            if WriteFile(
                h,
                data.add(done),
                (len - done).min(0x7fff_ffff) as u32,
                &mut put,
                &mut ov,
            ) == 0
            {
                return Err(GetLastError());
            }
            if put == 0 {
                return Err(5);
            }
            done += put as usize;
        }
        Ok(())
    }
    unsafe fn write_seq(h: H, data: *const u8, len: usize) -> bool {
        let mut off = 0usize;
        while off < len {
            let mut w = 0u32;
            if WriteFile(
                h,
                data.add(off),
                (len - off).min(0x7fff_ffff) as u32,
                &mut w,
                null_mut(),
            ) == 0
                || w == 0
            {
                return false;
            }
            off += w as usize;
        }
        true
    }
    struct LockedParents(Vec<H>);
    impl Drop for LockedParents {
        fn drop(&mut self) {
            for h in self.0.iter().rev() {
                unsafe { CloseHandle(*h) };
            }
        }
    }
    unsafe fn open_dir_locked(dir: &str) -> Option<H> {
        let h = CreateFileW(
            wide(dir).as_ptr(),
            R_ATTR,
            SH_RW,
            null_mut(),
            OPEN_EXIST,
            FL_BAK | FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return None;
        }
        let mut bi = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
        if GetFileInformationByHandle(h, &mut bi) == 0
            || (bi.dwFileAttributes & ATTR_DIR) == 0
            || (bi.dwFileAttributes & ATTR_REP) != 0
        {
            CloseHandle(h);
            return None;
        }
        Some(h)
    }
    fn ascii_lower_u16(c: u16) -> u16 {
        if (b'A' as u16..=b'Z' as u16).contains(&c) {
            c + 32
        } else {
            c
        }
    }
    unsafe fn verify_under(lh: H, ph: H) -> bool {
        let (mut lp, mut pp) = ([0u16; 1024], [0u16; 1024]);
        let ll = GetFinalPathNameByHandleW(lh, lp.as_mut_ptr(), 1024, 0) as usize;
        let mut pl = GetFinalPathNameByHandleW(ph, pp.as_mut_ptr(), 1024, 0) as usize;
        if ll == 0 || ll >= 1024 || pl == 0 || pl >= 1024 {
            return false;
        }
        while pl > 0 && matches!(pp[pl - 1], 92 | 47) {
            pl -= 1;
        }
        if ll <= pl || !matches!(lp[pl], 92 | 47) {
            return false;
        }
        (0..pl).all(|i| ascii_lower_u16(lp[i]) == ascii_lower_u16(pp[i]))
            && !lp[pl + 1..ll].iter().any(|&c| c == 92 || c == 47)
    }
    unsafe fn walk_parents(root: &str, rel: &str, mk: bool) -> Option<(String, LockedParents)> {
        if root.is_empty() || rel.is_empty() || rel.starts_with(['/', '\\']) {
            return None;
        }
        let segs: Vec<&str> = rel.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
        if segs.is_empty()
            || segs.len() > 128
            || segs
                .iter()
                .any(|s| *s == "." || *s == ".." || s.contains(':'))
        {
            return None;
        }
        let mut ps = LockedParents(vec![open_dir_locked(root)?]);
        let mut cur = root.trim_end_matches(['/', '\\']).to_string();
        for (i, seg) in segs.iter().enumerate() {
            cur.push('\\');
            cur.push_str(seg);
            if i + 1 == segs.len() {
                return Some((cur, ps));
            }
            if mk {
                let _ = CreateDirectoryW(wide(&cur).as_ptr(), null_mut());
            }
            ps.0.push(open_dir_locked(&cur)?);
        }
        None
    }
    unsafe fn verify_reg_disk(h: H, ph: Option<H>) -> bool {
        GetFileType(h) == FT_DISK
            && get_tag(h).is_some_and(|t| (t.FileAttributes & ATTR_DIR) == 0 && !is_surrogate(&t))
            && ph.is_some_and(|p| verify_under(h, p))
    }
    unsafe fn rename_handle_mode(h: H, dw: &[u16], replace: bool) -> bool {
        let wl = dw.len().saturating_sub(1);
        let sz = std::mem::size_of::<FILE_RENAME_INFO>() + (wl + 1) * 2;
        let b = libc::calloc(1, sz) as *mut FILE_RENAME_INFO;
        if b.is_null() {
            return false;
        }
        (*b).Anonymous.ReplaceIfExists = replace;
        (*b).RootDirectory = null_mut();
        (*b).FileNameLength = (wl * 2) as u32;
        std::ptr::copy_nonoverlapping(dw.as_ptr(), (*b).FileName.as_mut_ptr(), wl + 1);
        let ok = SetFileInformationByHandle(h, 3, b.cast(), sz as u32) != 0;
        libc::free(b.cast());
        ok
    }
    unsafe fn rename_handle(h: H, dw: &[u16]) -> bool {
        rename_handle_mode(h, dw, true)
    }
    unsafe fn mark_delete_on_close(h: H) {
        let fdi = FILE_DISPOSITION_INFO { DeleteFile: true };
        let _ = SetFileInformationByHandle(
            h,
            4,
            (&fdi as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        );
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_try(path: *const c_char) -> i64 {
        let Some(p) = c_path(path) else { return -1 };
        let h = CreateFileW(
            wide(p).as_ptr(),
            GEN_R | APPEND,
            SH_ALL,
            null_mut(),
            OPEN_ALW,
            ATTR_NORM,
            null_mut(),
        );
        if h == INV_H {
            return -1;
        }
        let mut ov = ov_at(0);
        if LockFileEx(h, 3, 0, u32::MAX, u32::MAX, &mut ov) == 0 {
            let e = GetLastError();
            CloseHandle(h);
            return if e == 33 { 0 } else { -1 };
        }
        let id = NEXT_FLOCK_ID.fetch_add(1, Ordering::Relaxed);
        FLOCKS.lock().unwrap().insert(id, SendH(h));
        id
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_try_nofollow(path: *const c_char, create: i32) -> i64 {
        let Some(p) = c_path(path) else { return -1 };
        let h = CreateFileW(
            wide(p).as_ptr(),
            GEN_R | APPEND,
            SH_ALL,
            null_mut(),
            if create != 0 { OPEN_ALW } else { OPEN_EXIST },
            FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return if create == 0 && matches!(GetLastError(), 2 | 3) {
                -2
            } else {
                -1
            };
        }
        let mut bi = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
        if GetFileInformationByHandle(h, &mut bi) == 0
            || (bi.dwFileAttributes & (ATTR_DIR | ATTR_REP)) != 0
        {
            CloseHandle(h);
            return -1;
        }
        let mut ov = ov_at(0);
        if LockFileEx(h, 3, 0, u32::MAX, u32::MAX, &mut ov) == 0 {
            let e = GetLastError();
            CloseHandle(h);
            return if e == 33 { 0 } else { -1 };
        }
        let id = NEXT_FLOCK_ID.fetch_add(1, Ordering::Relaxed);
        FLOCKS.lock().unwrap().insert(id, SendH(h));
        id
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_shared_nofollow(path: *const c_char) -> i64 {
        let Some(p) = c_path(path) else { return -1 };
        let h = CreateFileW(
            wide(p).as_ptr(),
            GEN_R,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return if matches!(GetLastError(), 2 | 3) {
                -2
            } else {
                -1
            };
        }
        let mut bi = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
        if GetFileInformationByHandle(h, &mut bi) == 0
            || (bi.dwFileAttributes & (ATTR_DIR | ATTR_REP)) != 0
        {
            CloseHandle(h);
            return -1;
        }
        let mut ov = ov_at(0);
        // LOCKFILE_FAIL_IMMEDIATELY (1), shared (no LOCKFILE_EXCLUSIVE_LOCK)
        if LockFileEx(h, 1, 0, u32::MAX, u32::MAX, &mut ov) == 0 {
            let e = GetLastError();
            CloseHandle(h);
            return if e == 33 { 0 } else { -1 };
        }
        let id = NEXT_FLOCK_ID.fetch_add(1, Ordering::Relaxed);
        FLOCKS.lock().unwrap().insert(id, SendH(h));
        id
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_flock_unlock(handle: i64) -> i32 {
        let Some(SendH(h)) = FLOCKS.lock().unwrap().remove(&handle) else {
            return 0;
        };
        let mut ov = ov_at(0);
        UnlockFileEx(h, 0, u32::MAX, u32::MAX, &mut ov);
        i32::from(CloseHandle(h) != 0)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_realpath_err(
        path: *const c_char,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_err, -1);
        let Some(p) = c_path(path) else {
            return null_mut();
        };
        let h = CreateFileW(
            wide(p).as_ptr(),
            0,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_BAK,
            null_mut(),
        );
        if h == INV_H {
            set(out_err, map_err(GetLastError()));
            return null_mut();
        }
        let need = GetFinalPathNameByHandleW(h, null_mut(), 0, 0);
        if need == 0 {
            let e = GetLastError();
            CloseHandle(h);
            set(out_err, map_err(e));
            return null_mut();
        }
        let mut b = vec![0u16; need as usize + 1];
        let got = GetFinalPathNameByHandleW(h, b.as_mut_ptr(), need + 1, 0);
        let e = GetLastError();
        CloseHandle(h);
        if got == 0 || got > need {
            set(out_err, map_err(e));
            return null_mut();
        }
        let s = String::from_utf16_lossy(&b[..got as usize]);
        let trimmed = s
            .strip_prefix("\\\\?\\UNC\\")
            .map(|r| format!("\\\\{r}"))
            .or_else(|| s.strip_prefix("\\\\?\\").map(str::to_string))
            .unwrap_or(s);
        let res = c_alloc_bytes(trimmed.as_bytes(), out_len);
        if !res.is_null() {
            set(out_err, 0);
        }
        res
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_lstat_err(
        path: *const c_char,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_err, -1);
        let Some(p) = c_path(path) else {
            return null_mut();
        };
        let w = wide(p);
        let mut fad = std::mem::zeroed::<WIN32_FILE_ATTRIBUTE_DATA>();
        if GetFileAttributesExW(
            w.as_ptr(),
            0,
            (&mut fad as *mut WIN32_FILE_ATTRIBUTE_DATA).cast(),
        ) == 0
        {
            set(out_err, map_err(GetLastError()));
            return null_mut();
        }
        let kind = if (fad.dwFileAttributes & ATTR_REP) != 0 {
            "link"
        } else if (fad.dwFileAttributes & ATTR_DIR) != 0 {
            "dir"
        } else {
            "file"
        };
        let fsz = ((fad.nFileSizeHigh as u64) << 32) | fad.nFileSizeLow as u64;
        let (mut dev, mut ino) = (0u64, 0u64);
        let h = CreateFileW(
            w.as_ptr(),
            0,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_BAK | FL_REP,
            null_mut(),
        );
        if h != INV_H {
            let mut bi = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
            if GetFileInformationByHandle(h, &mut bi) != 0 {
                dev = bi.dwVolumeSerialNumber as u64;
                ino = ((bi.nFileIndexHigh as u64) << 32) | bi.nFileIndexLow as u64;
            }
            CloseHandle(h);
        }
        let s = format!("{kind}|{fsz}|0|{}|{dev}|{ino}", ft_ms(fad.ftLastWriteTime));
        let res = c_alloc_bytes(s.as_bytes(), out_len);
        if !res.is_null() {
            set(out_err, 0);
        }
        res
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_stat_err(
        path: *const c_char,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_err, -1);
        let Some(p) = c_path(path) else {
            return null_mut();
        };
        let h = CreateFileW(
            wide(p).as_ptr(),
            0,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_BAK,
            null_mut(),
        );
        if h == INV_H {
            set(out_err, map_err(GetLastError()));
            return null_mut();
        }
        let mut bi = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
        if GetFileInformationByHandle(h, &mut bi) == 0 {
            let e = GetLastError();
            CloseHandle(h);
            set(out_err, map_err(e));
            return null_mut();
        }
        CloseHandle(h);
        let is_d = (bi.dwFileAttributes & ATTR_DIR) != 0;
        let fsz = if is_d {
            0
        } else {
            ((bi.nFileSizeHigh as u64) << 32) | bi.nFileSizeLow as u64
        };
        let s = format!(
            "{}|{fsz}|0|{}|{}|{}|{}",
            if is_d { "dir" } else { "file" },
            ft_ms(bi.ftLastWriteTime),
            bi.dwVolumeSerialNumber as u64,
            ((bi.nFileIndexHigh as u64) << 32) | bi.nFileIndexLow as u64,
            if is_d { 0o755 } else { 0o644 }
        );
        let res = c_alloc_bytes(s.as_bytes(), out_len);
        if !res.is_null() {
            set(out_err, 0);
        }
        res
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_chmod(path: *const c_char, mode: i32) -> i32 {
        let Some(p) = c_path(path) else { return 0 };
        let w = wide(p);
        let a = GetFileAttributesW(w.as_ptr());
        if a == INV_ATTR {
            return 0;
        }
        i32::from(
            SetFileAttributesW(
                w.as_ptr(),
                if (mode & 0o200) != 0 {
                    a & !ATTR_RO
                } else {
                    a | ATTR_RO
                },
            ) != 0,
        )
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_is_dir_symlink(path: *const c_char) -> i32 {
        let Some(p) = c_path(path) else { return 0 };
        let a = GetFileAttributesW(wide(p).as_ptr());
        i32::from(a != INV_ATTR && (a & (ATTR_REP | ATTR_DIR)) == (ATTR_REP | ATTR_DIR))
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_range_meta(
        path: *const c_char,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_total_size: *mut i64,
        out_mtime_ms: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_total_size, 0);
        set(out_mtime_ms, 0);
        set(out_err, -1);
        let Some(p) = c_path(path) else {
            set(out_err, -6);
            return null_mut();
        };
        if offset < 0 || len < 0 || len > i32::MAX as i64 || offset > i64::MAX - len {
            set(out_err, -6);
            return null_mut();
        }
        let w = wide(p);
        let h = CreateFileW(
            w.as_ptr(),
            GEN_R,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            ATTR_NORM | FL_BAK,
            null_mut(),
        );
        if h == INV_H {
            set(out_err, map_open_err(&w, GetLastError(), -4));
            return null_mut();
        }
        let h = WinH(h);
        if GetFileType(h.0) != FT_DISK {
            set(out_err, -5);
            return null_mut();
        }
        let mut bi = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
        if GetFileInformationByHandle(h.0, &mut bi) == 0 {
            set(out_err, map_err(GetLastError()));
            return null_mut();
        }
        if (bi.dwFileAttributes & ATTR_DIR) != 0 {
            set(out_err, -4);
            return null_mut();
        }
        let fsz = ((bi.nFileSizeHigh as u64) << 32) | bi.nFileSizeLow as u64;
        set(out_total_size, fsz as i64);
        set(out_mtime_ms, ft_ms(bi.ftLastWriteTime));
        if len == 0 || offset as u64 >= fsz {
            set(out_err, 0);
            return c_alloc_bytes(&[], out_len);
        }
        let want = (len as u64).min(fsz - offset as u64) as usize;
        let buf = libc::malloc(want.max(1)) as *mut u8;
        if buf.is_null() {
            return null_mut();
        }
        match pread_ov(h.0, buf, want, offset) {
            Ok(g) => {
                set(out_len, g as i64);
                set(out_err, 0);
                buf.cast()
            }
            Err(e) => {
                libc::free(buf.cast());
                set(out_err, map_err(e));
                null_mut()
            }
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_at(
        path: *const c_char,
        offset: i64,
        data: *const u8,
        len: i64,
        create: i32,
        has_at_least: i32,
        at_least: i64,
        has_truncate: i32,
        truncate_to: i64,
        do_sync: i32,
        out_size: *mut i64,
        out_short: *mut i32,
    ) -> i32 {
        set(out_size, 0);
        set(out_short, 0);
        let Some(p) = c_path(path) else { return -6 };
        if offset < 0 || len < 0 || len > i32::MAX as i64 || offset > i64::MAX - len {
            return -6;
        }
        let w = wide(p);
        let disp = if create != 0 { OPEN_ALW } else { OPEN_EXIST };
        let h = CreateFileW(
            w.as_ptr(),
            GEN_R | GEN_W,
            SH_ALL,
            null_mut(),
            disp,
            ATTR_NORM | FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return map_open_err(&w, GetLastError(), -5);
        }
        let h = WinH(h);
        let ok = GetFileType(h.0) == FT_DISK
            && get_tag(h.0)
                .is_some_and(|t| (t.FileAttributes & ATTR_DIR) == 0 && !is_surrogate(&t));
        if !ok {
            return -5;
        }
        if create != 0 && (SetFilePointerEx(h.0, 0, null_mut(), 0) == 0 || SetEndOfFile(h.0) == 0) {
            return map_err(GetLastError());
        }
        let mut sz = 0i64;
        if GetFileSizeEx(h.0, &mut sz) == 0 {
            return map_err(GetLastError());
        }
        if has_at_least != 0 && sz < at_least {
            set(out_size, sz);
            set(out_short, 1);
            return 0;
        }
        if let Err(e) = pwrite_ov(h.0, data, len as usize, offset) {
            return map_err(e);
        }
        if has_truncate != 0
            && truncate_to >= 0
            && (SetFilePointerEx(h.0, truncate_to, null_mut(), 0) == 0 || SetEndOfFile(h.0) == 0)
        {
            return map_err(GetLastError());
        }
        if do_sync != 0 && FlushFileBuffers(h.0) == 0 {
            return map_err(GetLastError());
        }
        if GetFileSizeEx(h.0, &mut sz) == 0 {
            return map_err(GetLastError());
        }
        set(out_size, sz);
        0
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_sync_file(path: *const c_char) -> i32 {
        let Some(p) = c_path(path) else { return -6 };
        let w = wide(p);
        let h = CreateFileW(
            w.as_ptr(),
            GEN_W,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            ATTR_NORM | FL_REP | FL_BAK,
            null_mut(),
        );
        if h == INV_H {
            return map_open_err(&w, GetLastError(), -5);
        }
        let ok = GetFileType(h) == FT_DISK
            && get_tag(h).is_some_and(|t| (t.FileAttributes & ATTR_DIR) == 0 && !is_surrogate(&t));
        if !ok {
            CloseHandle(h);
            return -5;
        }
        let f = FlushFileBuffers(h) != 0;
        let e = GetLastError();
        CloseHandle(h);
        if f { 0 } else { map_err(e) }
    }

    unsafe fn finish_ro(h: H, ph: Option<H>, out_size: *mut i64, out_err: *mut i32) -> i64 {
        if GetFileType(h) != FT_DISK {
            CloseHandle(h);
            set(out_err, -5);
            return -1;
        }
        let Some(t) = get_tag(h) else {
            let e = GetLastError();
            CloseHandle(h);
            set(out_err, map_err(e));
            return -1;
        };
        if (t.FileAttributes & ATTR_DIR) != 0 {
            CloseHandle(h);
            set(out_err, -4);
            return -1;
        }
        if is_surrogate(&t) || ph.is_some_and(|p| !verify_under(h, p)) {
            CloseHandle(h);
            set(out_err, -5);
            return -1;
        }
        let mut sz = 0i64;
        if GetFileSizeEx(h, &mut sz) == 0 {
            let e = GetLastError();
            CloseHandle(h);
            set(out_err, map_err(e));
            return -1;
        }
        let id = NEXT_RO_ID.fetch_add(1, Ordering::Relaxed);
        RO_FILES
            .lock()
            .unwrap()
            .insert(id, Arc::new(RoFile(SendH(h))));
        set(out_size, sz);
        set(out_err, 0);
        id
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_open_ro(
        path: *const c_char,
        out_size: *mut i64,
        out_err: *mut i32,
    ) -> i64 {
        set(out_size, 0);
        set(out_err, -1);
        let Some(p) = c_path(path) else {
            set(out_err, -6);
            return -1;
        };
        let w = wide(p);
        let h = CreateFileW(
            w.as_ptr(),
            GEN_R,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            ATTR_NORM | FL_REP | FL_BAK,
            null_mut(),
        );
        if h == INV_H {
            set(out_err, map_open_err(&w, GetLastError(), -4));
            return -1;
        }
        finish_ro(h, None, out_size, out_err)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_open_ro_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        out_size: *mut i64,
        out_err: *mut i32,
    ) -> i64 {
        set(out_size, 0);
        set(out_err, -1);
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            set(out_err, -6);
            return -1;
        };
        let Some((full, ps)) = walk_parents(r, rl, false) else {
            set(out_err, -5);
            return -1;
        };
        let w = wide(&full);
        let h = CreateFileW(
            w.as_ptr(),
            GEN_R | R_ATTR,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            ATTR_NORM | FL_REP | FL_BAK,
            null_mut(),
        );
        if h == INV_H {
            set(out_err, map_open_err(&w, GetLastError(), -4));
            return -1;
        }
        finish_ro(h, ps.0.last().copied(), out_size, out_err)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_pread(
        handle: i64,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_err: *mut i32,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_err, -1);
        if handle <= 0 || offset < 0 || len < 0 || len > i32::MAX as i64 || offset > i64::MAX - len
        {
            set(out_err, -6);
            return null_mut();
        }
        let Some(ro) = RO_FILES.lock().unwrap().get(&handle).cloned() else {
            set(out_err, -2);
            return null_mut();
        };
        if len == 0 {
            let r = c_alloc_bytes(&[], out_len);
            set(out_err, if r.is_null() { -1 } else { 0 });
            return r;
        }
        let buf = libc::malloc(len as usize) as *mut u8;
        if buf.is_null() {
            return null_mut();
        }
        match pread_ov(ro.0.0, buf, len as usize, offset) {
            Ok(g) => {
                set(out_len, g as i64);
                set(out_err, 0);
                buf.cast()
            }
            Err(e) => {
                libc::free(buf.cast());
                set(out_err, map_err(e));
                null_mut()
            }
        }
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_close(handle: i64) -> i32 {
        if handle <= 0 {
            return 0;
        }
        i32::from(RO_FILES.lock().unwrap().remove(&handle).is_some())
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_create_excl_open_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        _mode: i32,
        out_err: *mut i32,
    ) -> i64 {
        set(out_err, -1);
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            set(out_err, -6);
            return -1;
        };
        let Some((full, _ps)) = walk_parents(r, rl, true) else {
            set(out_err, -5);
            return -1;
        };
        let w = wide(&full);
        let h = CreateFileW(
            w.as_ptr(),
            GEN_W | R_ATTR | DEL,
            SH_ALL,
            null_mut(),
            CREATE_NEW,
            FL_REP,
            null_mut(),
        );
        let gle = GetLastError();
        if h == INV_H {
            set(out_err, if matches!(gle, 80 | 183) { -7 } else { -1 });
            return -1;
        }
        let id = NEXT_RW_ID.fetch_add(1, Ordering::Relaxed);
        RW_FILES
            .lock()
            .unwrap()
            .insert(id, Arc::new(RwFile(SendH(h))));
        set(out_err, 0);
        id
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_pwrite(
        handle: i64,
        data: *const u8,
        len: i64,
        offset: i64,
    ) -> i32 {
        if handle <= 0 || len < 0 || offset < 0 || (len > 0 && data.is_null()) {
            return -6;
        }
        let Some(rw) = RW_FILES.lock().unwrap().get(&handle).cloned() else {
            return -2;
        };
        match pwrite_ov(rw.0.0, data, len as usize, offset) {
            Ok(()) => 0,
            Err(_) => -1,
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_file_rw_close(handle: i64) -> i32 {
        if handle <= 0 {
            return 0;
        }
        i32::from(RW_FILES.lock().unwrap().remove(&handle).is_some())
    }

    pub(super) struct FsyncTask {
        pub(super) event_id: u64,
        pub(super) slot_idx: usize,
        pub(super) state: Arc<AtomicI32>,
        pub(super) rw: Arc<RwFile>,
        pub(super) do_publish: bool,
        pub(super) root: Option<String>,
        pub(super) dst_rel: Option<String>,
    }

    pub(super) fn fsync_run_task(task: FsyncTask) {
        let mut rc: i32 = 0;
        let h = task.rw.0.0;
        let is_cancelled = task.state.load(Ordering::Acquire) == FSYNC_CANCELLED;
        unsafe {
            if is_cancelled {
                if task.do_publish {
                    mark_delete_on_close(h);
                }
                rc = -9;
            } else if FlushFileBuffers(h) == 0 {
                rc = -1;
            } else if task.do_publish {
                if let (Some(root), Some(dst_rel)) = (&task.root, &task.dst_rel) {
                    if let Some((dst_full, _dst_parents)) = walk_parents(root, dst_rel, true) {
                        let wdst = wide(&dst_full);
                        if !fsync_try_enter_committing(&task.state) {
                            mark_delete_on_close(h);
                            rc = -9;
                        } else if !rename_handle_mode(h, &wdst, false) {
                            rc = match GetLastError() {
                                80 | 183 => -7,
                                2 | 3 => -2,
                                _ => -1,
                            };
                        }
                    } else {
                        rc = -5;
                    }
                } else {
                    rc = -1;
                }
            }
            if task.do_publish && rc != 0 && rc != -9 {
                mark_delete_on_close(h);
            }
            let close_rc = match Arc::try_unwrap(task.rw) {
                Ok(owned) => owned.close_checked(),
                Err(_) => 0,
            };
            if close_rc != 0 && rc == 0 {
                rc = -1;
            }
        }
        fsync_slot_release(task.slot_idx);
        push_fsync_done(task.event_id, rc);
        FSYNC_INFLIGHT.fetch_sub(1, Ordering::AcqRel);
    }

    pub(super) unsafe fn fsync_spawn_impl(
        event_id: u64,
        handle: i64,
        do_publish: bool,
        root: *const c_char,
        part_rel: *const c_char,
        dst_rel: *const c_char,
    ) -> i32 {
        if handle <= 0 {
            return 0;
        }
        let (root_s, dst_s) = if do_publish {
            let (Some(r), Some(_p), Some(d)) = (c_path(root), c_path(part_rel), c_path(dst_rel))
            else {
                return 0;
            };
            (Some(r.to_owned()), Some(d.to_owned()))
        } else {
            (None, None)
        };
        let Some(rw) = RW_FILES.lock().unwrap().remove(&handle) else {
            return 0;
        };
        spawn_fsync_worker(event_id, move |slot_idx, state| {
            fsync_run_task(FsyncTask {
                event_id,
                slot_idx,
                state,
                rw,
                do_publish,
                root: root_s,
                dst_rel: dst_s,
            });
        })
    }

    #[cfg(test)]
    pub(super) unsafe fn take_rw_for_test(handle: i64) -> Option<Arc<RwFile>> {
        RW_FILES.lock().unwrap().remove(&handle)
    }

    struct WinH(H);
    impl Drop for WinH {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    unsafe fn open_reg_under(
        r: &str,
        rl: &str,
        mk: bool,
        acc: u32,
        disp: u32,
    ) -> Result<(WinH, BY_HANDLE_FILE_INFORMATION), i32> {
        let Some((full, ps)) = walk_parents(r, rl, mk) else {
            return Err(-5);
        };
        let h = CreateFileW(
            wide(&full).as_ptr(),
            acc,
            SH_ALL,
            null_mut(),
            disp,
            FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return Err(map_err(GetLastError()));
        }
        let h = WinH(h);
        let mut bi = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
        let ok = GetFileInformationByHandle(h.0, &mut bi) != 0
            && (bi.dwFileAttributes & (ATTR_REP | ATTR_DIR)) == 0
            && ps.0.last().is_some_and(|&p| verify_under(h.0, p));
        drop(ps);
        if !ok {
            return Err(-5);
        }
        Ok((h, bi))
    }

    /// The entries of the directory at `rel` under `root` (`root` itself where `rel` is empty), each line
    /// `name\tkind\tmode\n`, with no part of `rel` a reparse point: every directory down to it is held open without
    /// delete sharing while it is listed (so none is swapped meanwhile), and an entry that is a reparse point is
    /// `link`. Windows has no mode bits: each says 420. Null when a part is a reparse point or no directory.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_dir_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        out_len: *mut i64,
    ) -> *mut c_void {
        set(out_len, 0);
        let Some(r) = c_path(root) else {
            return null_mut();
        };
        if rel.is_null() {
            return null_mut();
        }
        let rl = if *rel == 0 { "" } else { c_path(rel).unwrap_or("\0") };
        if rl.contains('\0') {
            return null_mut();
        }
        let bare = rl.is_empty() || rl == ".";
        let (dir, _held, dh) = if bare {
            let Some(h) = open_dir_locked(r) else {
                return null_mut();
            };
            (r.trim_end_matches(['/', '\\']).to_string(), LockedParents(vec![]), WinH(h))
        } else {
            let Some((full, ps)) = walk_parents(r, rl, false) else {
                return null_mut();
            };
            let Some(h) = open_dir_locked(&full) else {
                return null_mut();
            };
            if !ps.0.last().is_some_and(|&p| verify_under(h, p)) {
                CloseHandle(h);
                return null_mut();
            }
            (full, ps, WinH(h))
        };
        let _ = &dh;
        let mut ffd = std::mem::zeroed::<WIN32_FIND_DATAW>();
        let fh = FindFirstFileW(wide(&format!("{dir}\\*")).as_ptr(), &mut ffd);
        if fh == INV_H {
            return null_mut();
        }
        let mut out = Vec::new();
        loop {
            let n = ffd.cFileName.iter().position(|&c| c == 0).unwrap_or(ffd.cFileName.len());
            let name = from_wide(&ffd.cFileName[..n]);
            if name != "." && name != ".." && !name.contains(['\t', '\n']) {
                let a = ffd.dwFileAttributes;
                let kind = if (a & ATTR_REP) != 0 {
                    "link"
                } else if (a & ATTR_DIR) != 0 {
                    "dir"
                } else {
                    "file"
                };
                out.extend_from_slice(format!("{name}\t{kind}\t420\n").as_bytes());
            }
            if FindNextFileW(fh, &mut ffd) == 0 {
                break;
            }
        }
        FindClose(fh);
        c_alloc_bytes(&out, out_len)
    }

    /// Windows has no mode bits: the same nofollow, reparse-point refusing read.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_public_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_size: *mut i64,
    ) -> *mut c_void {
        sts_read_under_nofollow(root, rel, offset, len, out_len, out_size)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_read_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        offset: i64,
        len: i64,
        out_len: *mut i64,
        out_size: *mut i64,
    ) -> *mut c_void {
        set(out_len, 0);
        set(out_size, 0);
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return null_mut();
        };
        if offset < 0 || len < 0 {
            return null_mut();
        }
        let Ok((h, bi)) = open_reg_under(r, rl, false, GEN_R, OPEN_EXIST) else {
            return null_mut();
        };
        let fsz = (((bi.nFileSizeHigh as u64) << 32) | bi.nFileSizeLow as u64) as i64;
        set(out_size, fsz);
        if offset > fsz {
            return null_mut();
        }
        let want = len.min(fsz - offset);
        if want <= 0 {
            return c_alloc_bytes(&[], out_len);
        }
        let buf = libc::malloc(want as usize) as *mut u8;
        if buf.is_null() {
            return null_mut();
        }
        match pread_ov(h.0, buf, want as usize, offset) {
            Ok(g) => {
                set(out_len, g as i64);
                buf.cast()
            }
            Err(_) => {
                libc::free(buf.cast());
                null_mut()
            }
        }
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        data: *const u8,
        len: i64,
        offset: i64,
        _mode: i32,
        truncate_end: i32,
    ) -> i32 {
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return 0;
        };
        if len < 0 || offset < 0 {
            return 0;
        }
        let Ok((h, bi)) = open_reg_under(r, rl, true, GEN_W | R_ATTR, OPEN_ALW) else {
            return 0;
        };
        if offset > (((bi.nFileSizeHigh as u64) << 32) | bi.nFileSizeLow as u64) as i64 {
            return -2;
        }
        i32::from(
            SetFilePointerEx(h.0, offset, null_mut(), 0) != 0
                && write_seq(h.0, data, len as usize)
                && (truncate_end == 0 || SetEndOfFile(h.0) != 0),
        )
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_create_excl_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        _mode: i32,
    ) -> i32 {
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return -1;
        };
        let Some((full, _ps)) = walk_parents(r, rl, true) else {
            return -5;
        };
        let h = CreateFileW(
            wide(&full).as_ptr(),
            GEN_W | R_ATTR | DEL,
            SH_ALL,
            null_mut(),
            CREATE_NEW,
            FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return if matches!(GetLastError(), 80 | 183) {
                -7
            } else {
                -1
            };
        }
        CloseHandle(h);
        0
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_at_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        data: *const u8,
        len: i64,
        offset: i64,
        sync: i32,
    ) -> i32 {
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return -1;
        };
        if len < 0 || offset < 0 {
            return -1;
        }
        let h = match open_reg_under(r, rl, false, GEN_W | R_ATTR, OPEN_EXIST) {
            Ok((h, _)) => h,
            Err(-5) => return -5,
            Err(_) => return -2,
        };
        let ok = SetFilePointerEx(h.0, offset, null_mut(), 0) != 0
            && write_seq(h.0, data, len as usize)
            && (sync == 0 || FlushFileBuffers(h.0) != 0);
        if ok { 0 } else { -1 }
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_at_put_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        offset: i64,
        data: *const u8,
        len: i64,
        create: i32,
        has_at_least: i32,
        at_least: i64,
        has_truncate: i32,
        truncate_to: i64,
        do_sync: i32,
        out_size: *mut i64,
        out_short: *mut i32,
    ) -> i32 {
        set(out_size, 0);
        set(out_short, 0);
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return -6;
        };
        if offset < 0 || len < 0 || len > i32::MAX as i64 || offset > i64::MAX - len {
            return -6;
        }
        let disp = if create != 0 { OPEN_ALW } else { OPEN_EXIST };
        let h = match open_reg_under(r, rl, create != 0, GEN_R | GEN_W | R_ATTR, disp) {
            Ok((h, _)) => h,
            Err(e) => return e,
        };
        let mut sz = 0i64;
        if GetFileSizeEx(h.0, &mut sz) == 0 {
            return -1;
        }
        if has_at_least != 0 && sz < at_least {
            set(out_size, sz);
            set(out_short, 1);
            return 0;
        }
        if SetFilePointerEx(h.0, offset, null_mut(), 0) == 0 || !write_seq(h.0, data, len as usize)
        {
            return -1;
        }
        if has_truncate != 0
            && truncate_to >= 0
            && (SetFilePointerEx(h.0, truncate_to, null_mut(), 0) == 0 || SetEndOfFile(h.0) == 0)
        {
            return -1;
        }
        if do_sync != 0 && FlushFileBuffers(h.0) == 0 {
            return -1;
        }
        set(
            out_size,
            if GetFileSizeEx(h.0, &mut sz) != 0 {
                sz
            } else {
                offset + len
            },
        );
        0
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_publish_noreplace_under_nofollow(
        root: *const c_char,
        src_rel: *const c_char,
        dst_rel: *const c_char,
    ) -> i32 {
        let (Some(r), Some(sr), Some(dr)) = (c_path(root), c_path(src_rel), c_path(dst_rel)) else {
            return -1;
        };
        let Some((sf, sps)) = walk_parents(r, sr, false) else {
            return -5;
        };
        let Some((df, _dps)) = walk_parents(r, dr, true) else {
            return -5;
        };
        let (sw, dw) = (wide(&sf), wide(&df));
        let sh = CreateFileW(
            sw.as_ptr(),
            R_ATTR,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_REP | FL_BAK,
            null_mut(),
        );
        if sh == INV_H {
            return if matches!(GetLastError(), 2 | 3) {
                -2
            } else {
                -5
            };
        }
        let ok = verify_reg_disk(sh, sps.0.last().copied());
        CloseHandle(sh);
        if !ok {
            return -5;
        }
        if MoveFileExW(sw.as_ptr(), dw.as_ptr(), 0) != 0 {
            0
        } else {
            match GetLastError() {
                80 | 183 => -7,
                2 | 3 => -2,
                _ => -1,
            }
        }
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_publish_replace_under_nofollow(
        root: *const c_char,
        src_rel: *const c_char,
        dst_rel: *const c_char,
    ) -> i32 {
        let (Some(r), Some(sr), Some(dr)) = (c_path(root), c_path(src_rel), c_path(dst_rel)) else {
            return -1;
        };
        let Some((sf, sps)) = walk_parents(r, sr, false) else {
            return -5;
        };
        let Some((df, dps)) = walk_parents(r, dr, true) else {
            return -5;
        };
        let (sw, dw) = (wide(&sf), wide(&df));
        let sh = CreateFileW(
            sw.as_ptr(),
            R_ATTR | DEL,
            SH_RD,
            null_mut(),
            OPEN_EXIST,
            FL_REP | FL_BAK,
            null_mut(),
        );
        if sh == INV_H {
            return if matches!(GetLastError(), 2 | 3) {
                -2
            } else {
                -5
            };
        }
        let src_ok = verify_reg_disk(sh, sps.0.last().copied());
        let mut dst_ok = true;
        if src_ok {
            let dh = CreateFileW(
                dw.as_ptr(),
                R_ATTR,
                SH_ALL,
                null_mut(),
                OPEN_EXIST,
                FL_REP | FL_BAK,
                null_mut(),
            );
            if dh != INV_H {
                dst_ok = verify_reg_disk(dh, dps.0.last().copied());
                CloseHandle(dh);
            }
        }
        let rc = if !src_ok || !dst_ok {
            -5
        } else if rename_handle(sh, &dw) {
            0
        } else if matches!(GetLastError(), 2 | 3) {
            -2
        } else {
            -1
        };
        CloseHandle(sh);
        rc
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_atomic_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        data: *const u8,
        len: i64,
        _mode: i32,
    ) -> i32 {
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return -1;
        };
        if len < 0 || (len > 0 && data.is_null()) {
            return -1;
        }
        let Some((df, ps)) = walk_parents(r, rl, true) else {
            return -5;
        };
        let hex = rand_hex16().unwrap_or_else(|| format!("{:016x}", GetTickCount64()));
        let (tw, dw) = (wide(&format!("{df}.tmp.{hex}")), wide(&df));
        let dh = CreateFileW(
            dw.as_ptr(),
            R_ATTR,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_REP | FL_BAK,
            null_mut(),
        );
        if dh != INV_H {
            let ok = verify_reg_disk(dh, ps.0.last().copied());
            CloseHandle(dh);
            if !ok {
                return -5;
            }
        }
        let h = CreateFileW(
            tw.as_ptr(),
            GEN_W | DEL,
            0,
            null_mut(),
            CREATE_NEW,
            ATTR_NORM | FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return -1;
        }
        let rc = if write_seq(h, data, len as usize)
            && FlushFileBuffers(h) != 0
            && rename_handle(h, &dw)
        {
            0
        } else {
            let fdi = FILE_DISPOSITION_INFO { DeleteFile: true };
            let _ = SetFileInformationByHandle(
                h,
                4,
                (&fdi as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            );
            -1
        };
        CloseHandle(h);
        rc
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_unlink_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
    ) -> i32 {
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return -1;
        };
        let Some((f, _ps)) = walk_parents(r, rl, false) else {
            return -5;
        };
        if DeleteFileW(wide(&f).as_ptr()) != 0 {
            0
        } else if matches!(GetLastError(), 2 | 3) {
            -2
        } else {
            -1
        }
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_rmdir_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
    ) -> i32 {
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return -1;
        };
        let Some((f, _ps)) = walk_parents(r, rl, false) else {
            return -5;
        };
        let w = wide(&f);
        let a = GetFileAttributesW(w.as_ptr());
        if a == INV_ATTR {
            return if matches!(GetLastError(), 2 | 3) {
                -2
            } else {
                -1
            };
        }
        if (a & ATTR_REP) != 0 || (a & ATTR_DIR) == 0 {
            return -5;
        }
        if RemoveDirectoryW(w.as_ptr()) != 0 {
            0
        } else {
            match GetLastError() {
                2 | 3 => -2,
                145 => -7,
                _ => -1,
            }
        }
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_ensure_dir_mode_under_nofollow(
        root: *const c_char,
        rel: *const c_char,
        _mode: i32,
    ) -> i32 {
        let (Some(r), Some(rl)) = (c_path(root), c_path(rel)) else {
            return -6;
        };
        let Some((f, _ps)) = walk_parents(r, rl, true) else {
            return -5;
        };
        let w = wide(&f);
        if CreateDirectoryW(w.as_ptr(), null_mut()) != 0 || GetLastError() == 183 {
            let a = GetFileAttributesW(w.as_ptr());
            return if a != INV_ATTR && (a & ATTR_DIR) != 0 && (a & ATTR_REP) == 0 {
                0
            } else {
                -5
            };
        }
        -1
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_write_file_atomic(
        path: *const c_char,
        data: *const u8,
        len: i64,
        _mode: i32,
    ) -> i32 {
        let Some(p) = c_path(path) else { return 0 };
        if len < 0 {
            return 0;
        }
        let pref = if let Some(i) = p.rfind(['/', '\\']) {
            &p[..=i]
        } else if p.len() >= 2 && p.as_bytes()[0].is_ascii_alphabetic() && p.as_bytes()[1] == b':' {
            &p[..2]
        } else {
            ""
        };
        let (wdst, pid) = (wide(p), GetCurrentProcessId());
        let (mut h, mut wtmp) = (INV_H, Vec::new());
        for _ in 0..8 {
            let Some(hex) = rand_hex16() else { return 0 };
            wtmp = wide(&format!("{pref}.sf-tmp.{pid}.{hex}"));
            h = CreateFileW(
                wtmp.as_ptr(),
                GEN_W,
                0,
                null_mut(),
                CREATE_NEW,
                ATTR_NORM,
                null_mut(),
            );
            if h != INV_H {
                break;
            }
            if GetLastError() != 80 {
                return 0;
            }
        }
        if h == INV_H {
            return 0;
        }
        let mut ok = write_seq(h, data, len as usize) && FlushFileBuffers(h) != 0;
        CloseHandle(h);
        if ok {
            ok = move_retry(&wtmp, &wdst, 0x9).is_ok();
        }
        if !ok {
            DeleteFileW(wtmp.as_ptr());
        }
        i32::from(ok)
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clones_at(_: *const c_char) -> i32 {
        0
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_same_cloneable_volume(_: *const c_char, _: *const c_char) -> i32 {
        0
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_file_only(
        _: *const c_char,
        _: *const c_char,
        _: i32,
    ) -> i32 {
        -8
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_tree(_: *const c_char, _: *const c_char) -> i32 {
        -8
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_verified(
        donor_root: *const c_char,
        donor_rel: *const c_char,
        expected_size: i64,
        expected_hash: *const c_char,
        blobs_dir: *const c_char,
        tmp_name: *const c_char,
    ) -> i32 {
        use sha1::Digest;
        if expected_size < 0 || expected_size > (1i64 << 30) {
            return -6;
        }
        let (Some(r), Some(rl), Some(eh), Some(bd), Some(tn)) = (
            c_path_str(donor_root),
            c_path_str(donor_rel),
            c_str(expected_hash),
            c_path_str(blobs_dir),
            c_path_str(tmp_name),
        ) else {
            return -6;
        };
        if !is_hex40_lower(eh.to_bytes()) || !is_safe_single_name(tn.as_bytes()) {
            return -6;
        }
        let Ok((sh, sbi)) = open_reg_under(r, rl, false, GEN_R, OPEN_EXIST) else {
            return 0;
        };
        let fsz = (((sbi.nFileSizeHigh as u64) << 32) | sbi.nFileSizeLow as u64) as i64;
        if fsz != expected_size {
            return 0;
        }
        let Ok((dh, _)) = open_reg_under(bd, tn, false, GEN_W | R_ATTR, CREATE_NEW) else {
            return -1;
        };
        let tmp_full = if bd.ends_with(['/', '\\']) {
            format!("{bd}{tn}")
        } else {
            format!("{bd}\\{tn}")
        };
        let mut hasher = sha1::Sha1::new();
        hasher.update(format!("blob {expected_size}\0").as_bytes());
        let mut buf = vec![0u8; 256 * 1024];
        let mut off = 0i64;
        loop {
            let want = ((expected_size - off) as usize).min(buf.len());
            let got = match pread_ov(sh.0, buf.as_mut_ptr(), want.max(1), off) {
                Ok(n) => n,
                Err(_) => {
                    drop(dh);
                    DeleteFileW(wide(&tmp_full).as_ptr());
                    return -1;
                }
            };
            if got == 0 {
                break;
            }
            off += got as i64;
            if off > expected_size {
                drop(dh);
                DeleteFileW(wide(&tmp_full).as_ptr());
                return 0;
            }
            hasher.update(&buf[..got]);
            if !write_seq(dh.0, buf.as_ptr(), got) {
                drop(dh);
                DeleteFileW(wide(&tmp_full).as_ptr());
                return -1;
            }
        }
        drop(dh);
        if off != expected_size || hex::encode(hasher.finalize()).as_bytes() != eh.to_bytes() {
            DeleteFileW(wide(&tmp_full).as_ptr());
            return 0;
        }
        2
    }

    unsafe fn check_rep(w: &[u16]) -> Result<bool, i32> {
        let a = GetFileAttributesW(w.as_ptr());
        if a == INV_ATTR {
            return Err(map_err(GetLastError()));
        }
        if (a & ATTR_REP) != 0 {
            let h = CreateFileW(
                w.as_ptr(),
                0,
                SH_ALL,
                null_mut(),
                OPEN_EXIST,
                FL_BAK | FL_REP,
                null_mut(),
            );
            if h == INV_H {
                return Err(map_err(GetLastError()));
            }
            let t = get_tag(h);
            let e = GetLastError();
            CloseHandle(h);
            let Some(t) = t else {
                return Err(map_err(e));
            };
            if is_surrogate(&t) {
                return Err(-5);
            }
        }
        Ok((a & ATTR_DIR) != 0)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_clone_file(
        src: *const c_char,
        dst: *const c_char,
        excl: i32,
    ) -> i32 {
        let (Some(s), Some(d)) = (c_path(src), c_path(dst)) else {
            return -1;
        };
        let (ws, wd) = (wide(s), wide(d));
        match check_rep(&ws) {
            Err(e) => return e,
            Ok(true) => return -4,
            Ok(false) => {}
        }
        if excl != 0 {
            if CopyFileW(ws.as_ptr(), wd.as_ptr(), 1) != 0 {
                return 2;
            }
            let e = GetLastError();
            return if matches!(e, 80 | 183) {
                -7
            } else {
                map_err(e)
            };
        }
        match check_rep(&wd) {
            Err(-5) => return -5,
            Ok(true) => return -4,
            _ => {}
        }
        let Some(hex) = rand_hex16() else { return -1 };
        let pref = d.rfind(['/', '\\']).map(|i| &d[..=i]).unwrap_or("");
        let wt = wide(&format!("{pref}.sf-clone.{}.{hex}", GetCurrentProcessId()));
        if CopyFileW(ws.as_ptr(), wt.as_ptr(), 1) == 0 {
            let e = GetLastError();
            return if matches!(e, 80 | 183) {
                -7
            } else {
                map_err(e)
            };
        }
        match move_retry(&wt, &wd, 0x9) {
            Ok(()) => 2,
            Err(e) => {
                DeleteFileW(wt.as_ptr());
                if matches!(e, 80 | 183) {
                    -7
                } else {
                    map_err(e)
                }
            }
        }
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_utimes_now(path: *const c_char) -> i32 {
        let Some(p) = c_path(path) else { return 0 };
        let h = CreateFileW(
            wide(p).as_ptr(),
            R_ATTR | W_ATTR,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_BAK | FL_REP,
            null_mut(),
        );
        if h == INV_H {
            return 0;
        }
        if !get_tag(h).is_some_and(|t| !is_surrogate(&t)) {
            CloseHandle(h);
            return 0;
        }
        let mut ft = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        GetSystemTimeAsFileTime(&mut ft);
        let ok = SetFileTime(h, null(), &ft, &ft) != 0;
        CloseHandle(h);
        i32::from(ok)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_utimes_dir_children_now(dir_path: *const c_char) -> i32 {
        let Some(p) = c_path(dir_path) else { return 0 };
        let dh = CreateFileW(
            wide(p).as_ptr(),
            R_ATTR | W_ATTR,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_BAK | FL_REP,
            null_mut(),
        );
        if dh == INV_H {
            return 0;
        }
        if !get_tag(dh).is_some_and(|t| !is_surrogate(&t)) {
            CloseHandle(dh);
            return 0;
        }
        let mut ffd: WIN32_FIND_DATAW = std::mem::zeroed();
        let fh = FindFirstFileW(wide(&format!("{p}\\*")).as_ptr(), &mut ffd);
        if fh != INV_H {
            loop {
                let cn = from_wide(&ffd.cFileName);
                if cn != "." && cn != ".." && (ffd.dwFileAttributes & ATTR_REP) == 0 {
                    if let Ok(fc) = std::ffi::CString::new(format!("{p}\\{cn}")) {
                        let _ = sts_utimes_now(fc.as_ptr());
                    }
                }
                if FindNextFileW(fh, &mut ffd) == 0 {
                    break;
                }
            }
            FindClose(fh);
        }
        let mut ft = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        GetSystemTimeAsFileTime(&mut ft);
        let ok = SetFileTime(dh, null(), &ft, &ft) != 0;
        CloseHandle(dh);
        i32::from(ok)
    }
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn sts_cleanup_stale_tar_extracts_dir(
        tmp_dir: *const c_char,
        now_ms: i64,
        min_age_ms: i64,
    ) -> i32 {
        let Some(p) = c_path(tmp_dir) else { return 0 };
        let dh = CreateFileW(
            wide(p).as_ptr(),
            R_ATTR,
            SH_ALL,
            null_mut(),
            OPEN_EXIST,
            FL_BAK | FL_REP,
            null_mut(),
        );
        if dh == INV_H {
            return 0;
        }
        let ok = get_tag(dh).is_some_and(|t| !is_surrogate(&t));
        CloseHandle(dh);
        if !ok {
            return -1;
        }
        let mut ffd: WIN32_FIND_DATAW = std::mem::zeroed();
        let fh = FindFirstFileW(wide(&format!("{p}\\*")).as_ptr(), &mut ffd);
        if fh == INV_H {
            return 0;
        }
        let mut rem = 0i32;
        loop {
            if (ffd.dwFileAttributes & (ATTR_DIR | ATTR_REP)) == 0 {
                let cn = from_wide(&ffd.cFileName);
                if is_tar_extract_bin(cn.as_bytes())
                    && (min_age_ms <= 0 || now_ms - ft_ms(ffd.ftLastWriteTime) >= min_age_ms)
                    && DeleteFileW(wide(&format!("{p}\\{cn}")).as_ptr()) != 0
                {
                    rem += 1;
                }
            }
            if FindNextFileW(fh, &mut ffd) == 0 {
                break;
            }
        }
        FindClose(fh);
        rem
    }
}
