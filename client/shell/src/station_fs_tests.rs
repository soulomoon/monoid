use super::imp::*;
use super::*;
use std::ffi::{CString, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

fn temp_dir(_tag: &str) -> PathBuf {
    let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let p = std::env::temp_dir().join(format!("s{:x}_{seq}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn cs(p: &Path) -> CString {
    CString::new(p.to_str().unwrap()).unwrap()
}

fn cstr(s: &str) -> CString {
    CString::new(s).unwrap()
}

unsafe fn take_bytes(ptr: *mut c_void, len: i64) -> Vec<u8> {
    assert!(!ptr.is_null());
    let out = if len > 0 {
        unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), len as usize) }.to_vec()
    } else {
        Vec::new()
    };
    unsafe { libc::free(ptr) };
    out
}

unsafe fn write_at(p: &CString, off: i64, data: &[u8], create: i32, sync: i32) -> (i32, i64, i32) {
    let (mut sz, mut sh) = (0i64, 0i32);
    let rc = unsafe {
        sts_write_at(
            p.as_ptr(),
            off,
            data.as_ptr(),
            data.len() as i64,
            create,
            0,
            0,
            0,
            0,
            sync,
            &mut sz,
            &mut sh,
        )
    };
    (rc, sz, sh)
}

unsafe fn read_meta(p: &CString, off: i64, len: i64) -> (Option<Vec<u8>>, i64, i64, i32) {
    let (mut rlen, mut rtot, mut rmtime, mut rerr) = (0i64, 0i64, 0i64, -1i32);
    let ptr = unsafe {
        sts_read_range_meta(
            p.as_ptr(),
            off,
            len,
            &mut rlen,
            &mut rtot,
            &mut rmtime,
            &mut rerr,
        )
    };
    let bytes = (!ptr.is_null()).then(|| unsafe { take_bytes(ptr, rlen) });
    (bytes, rtot, rmtime, rerr)
}

unsafe fn read_strict(p: &CString) -> (Option<Vec<u8>>, i32) {
    let (mut flen, mut ferr) = (0i64, -1i32);
    let ptr = unsafe { sts_read_file_strict(p.as_ptr(), &mut flen, &mut ferr) };
    let bytes = (!ptr.is_null()).then(|| unsafe { take_bytes(ptr, flen) });
    (bytes, ferr)
}

unsafe fn read_capped(p: &CString, cap: i64) -> (Option<Vec<u8>>, i32) {
    let (mut flen, mut ferr) = (0i64, -1i32);
    let ptr = unsafe { sts_read_file_strict_capped(p.as_ptr(), cap, &mut flen, &mut ferr) };
    let bytes = (!ptr.is_null()).then(|| unsafe { take_bytes(ptr, flen) });
    (bytes, ferr)
}

unsafe fn create_excl_open(root: &CString, rel: &str, mode: i32) -> (i64, i32) {
    let mut err = 0i32;
    let h = unsafe {
        sts_create_excl_open_under_nofollow(root.as_ptr(), cstr(rel).as_ptr(), mode, &mut err)
    };
    (h, err)
}

#[test]
fn test_random_bytes_and_ids() {
    unsafe {
        let (mut r1, mut r2) = ([0u8; 24], [0u8; 24]);
        assert_eq!(sts_random_bytes(r1.as_mut_ptr(), 24), 1);
        assert_eq!(sts_random_bytes(r2.as_mut_ptr(), 24), 1);
        assert_ne!(r1, r2);
        assert_eq!(sts_random_bytes(std::ptr::null_mut(), 0), 1);
        assert_eq!(sts_random_bytes(std::ptr::null_mut(), 4), 0);
        assert_eq!(sts_random_bytes(r1.as_mut_ptr(), -1), 0);

        #[cfg(unix)]
        {
            assert!(sts_getuid() >= 0);
            assert!(sts_geteuid() >= 0);
            assert!(sts_getpgrp() > 0);
        }
        #[cfg(windows)]
        assert_eq!((sts_getuid(), sts_geteuid(), sts_getpgrp()), (-1, -1, -1));
    }
}

#[test]
fn test_flock_and_nofollow() {
    let dir = temp_dir("flock");
    let lfc = cs(&dir.join("lock.file"));
    unsafe {
        let h1 = sts_flock_try(lfc.as_ptr());
        assert!(h1 > 0);
        assert_eq!(sts_flock_try(lfc.as_ptr()), 0);
        assert_eq!(sts_flock_unlock(h1), 1);
        assert_eq!(sts_flock_unlock(h1), 0);

        let missing = cs(&dir.join("missing.lock"));
        assert_eq!(sts_flock_try_nofollow(missing.as_ptr(), 0), -2);
        let h2 = sts_flock_try_nofollow(missing.as_ptr(), 1);
        assert!(h2 > 0);
        assert_eq!(sts_flock_try_nofollow(missing.as_ptr(), 0), 0);
        assert_eq!(sts_flock_unlock(h2), 1);

        #[cfg(unix)]
        {
            let sym = cs(&dir.join("sym.lock"));
            assert_eq!(sts_symlink(lfc.as_ptr(), sym.as_ptr(), 0), 1);
            assert_eq!(sts_flock_try_nofollow(sym.as_ptr(), 0), -1);
            assert_eq!(sts_flock_try_nofollow(sym.as_ptr(), 1), -1);
            assert_eq!(sts_unlink(sym.as_ptr()), 1);
        }
        assert_eq!(sts_unlink(lfc.as_ptr()), 1);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_basic_fs_stat_realpath_read_dir() {
    let dir = temp_dir("basic");
    let sub = dir.join("a").join("b");
    let sub_c = cs(&sub);
    let file_c = cs(&sub.join("data.log"));
    unsafe {
        assert_eq!(sts_mkdir_p(sub_c.as_ptr()), 1);
        assert_eq!(
            sts_write_file_mode(file_c.as_ptr(), b"0123456789ABCDEF".as_ptr(), 16, 0o600, 0),
            1
        );

        let mut rlen = 0i64;
        assert_eq!(
            take_bytes(sts_read_range(file_c.as_ptr(), 10, 6, &mut rlen), rlen),
            b"ABCDEF"
        );

        let mut llen = 0i64;
        let lst1 =
            String::from_utf8(take_bytes(sts_lstat(file_c.as_ptr(), &mut llen), llen)).unwrap();
        assert!(lst1.starts_with("file|16|"), "got {lst1}");

        assert_eq!(sts_truncate_in_place(file_c.as_ptr(), 0), 1);
        let lst2 =
            String::from_utf8(take_bytes(sts_lstat(file_c.as_ptr(), &mut llen), llen)).unwrap();
        assert!(lst2.starts_with("file|0|"), "got {lst2}");

        let mut dlen = 0i64;
        assert_eq!(
            take_bytes(sts_read_dir(sub_c.as_ptr(), &mut dlen), dlen),
            b"data.log\0"
        );

        let mut cwd_len = 0i64;
        assert!(
            !String::from_utf8(take_bytes(sts_getcwd(&mut cwd_len), cwd_len))
                .unwrap()
                .is_empty()
        );

        let excl = cs(&dir.join("excl"));
        assert_eq!(sts_mkdir_exclusive(excl.as_ptr()), 1);
        assert_eq!(sts_mkdir_exclusive(excl.as_ptr()), 0);
        assert_eq!(sts_rmdir(excl.as_ptr()), 1);

        let mdir = cs(&dir.join("mode_dir"));
        assert_eq!(sts_mkdir_mode(mdir.as_ptr(), 0o700), 1);
        assert_eq!(sts_mkdir_mode(mdir.as_ptr(), 0o700), -2);
        assert_eq!(sts_rmdir(mdir.as_ptr()), 1);

        let mut serr = 0i32;
        let miss = cstr("/nonexistent_sts_rs_xyz_9999");
        assert!(sts_stat_err(miss.as_ptr(), &mut llen, &mut serr).is_null() && serr == -2);
        assert!(sts_lstat_err(miss.as_ptr(), &mut llen, &mut serr).is_null() && serr == -2);
        assert!(sts_realpath_err(miss.as_ptr(), &mut llen, &mut serr).is_null() && serr == -2);

        #[cfg(unix)]
        {
            let link_p = cs(&dir.join("sym"));
            assert_eq!(sts_symlink(sub_c.as_ptr(), link_p.as_ptr(), 0), 1);
            assert_eq!(sts_is_dir_symlink(link_p.as_ptr()), 0);
            let mut rllen = 0i64;
            assert_eq!(
                take_bytes(sts_readlink(link_p.as_ptr(), &mut rllen), rllen),
                sub.to_str().unwrap().as_bytes()
            );
            let mut rplen = 0i64;
            assert!(!take_bytes(sts_realpath(link_p.as_ptr(), &mut rplen), rplen).is_empty());

            let dangle = cs(&dir.join("dangle"));
            assert_eq!(
                sts_symlink(
                    cstr("/nonexistent_sts_target_xyz").as_ptr(),
                    dangle.as_ptr(),
                    0
                ),
                1
            );
            assert!(sts_realpath(dangle.as_ptr(), &mut rplen).is_null());
            assert_eq!(sts_unlink(dangle.as_ptr()), 1);
            assert_eq!(sts_unlink(link_p.as_ptr()), 1);
        }

        assert_eq!(sts_unlink(file_c.as_ptr()), 1);
        assert_eq!(sts_rmdir(sub_c.as_ptr()), 1);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_drive_positioned_io_and_strict_read_atomic_write() {
    let dir = temp_dir("drive");
    let drv_c = cs(&dir.join("io.bin"));
    unsafe {
        assert_eq!(write_at(&drv_c, 0, b"abc", 0, 0).0, -2);
        assert_eq!(write_at(&drv_c, 0, b"0123456789", 1, 1), (0, 10, 0));

        let (mut sz, mut is_short) = (0i64, 0i32);
        assert_eq!(
            sts_write_at(
                drv_c.as_ptr(),
                10,
                b"ZZ".as_ptr(),
                2,
                0,
                1,
                20,
                0,
                0,
                0,
                &mut sz,
                &mut is_short
            ),
            0
        );
        assert_eq!((sz, is_short), (10, 1));
        assert_eq!(
            sts_write_at(
                drv_c.as_ptr(),
                4,
                b"ABCD".as_ptr(),
                4,
                0,
                1,
                10,
                1,
                9,
                1,
                &mut sz,
                &mut is_short
            ),
            0
        );
        assert_eq!((sz, is_short), (9, 0));
        assert_eq!(sts_sync_file(drv_c.as_ptr()), 0);
        assert_eq!(
            sts_sync_file(cstr("/tmp/sts_rs_nonexistent_9999").as_ptr()),
            -2
        );

        let (r, rtot, rmtime, rerr) = read_meta(&drv_c, 3, 5);
        assert_eq!(
            (rerr, rtot, r.as_deref()),
            (0, 9, Some(b"3ABCD".as_slice()))
        );
        assert!(rmtime > 0);

        // Directory rejected with -4, overflow rejected with -6
        assert_eq!(read_meta(&cs(&dir), 0, 4).3, -4);
        assert_eq!(read_meta(&drv_c, i64::MAX - 2, 10).3, -6);
        assert_eq!(write_at(&drv_c, i64::MAX - 2, b"abc", 0, 0).0, -6);

        // Atomic write + strict read + capped read + 255-byte NAME_MAX basename
        let sec_c = cs(&dir.join("secret.bin"));
        let payload: [u8; 4] = [0x00, 0xFF, 0x7F, 0x80];
        assert_eq!(
            sts_write_file_atomic(sec_c.as_ptr(), payload.as_ptr(), 4, 0o600),
            1
        );
        assert_eq!(read_strict(&sec_c), (Some(payload.to_vec()), 0));
        assert_eq!(read_capped(&sec_c, 4), (Some(payload.to_vec()), 0));
        assert_eq!(read_capped(&sec_c, 3), (None, 4));
        assert_eq!(read_strict(&cs(&dir.join("missing.bin"))), (None, 1));

        #[cfg(unix)]
        {
            let long_c = cs(&dir.join(format!("{}.bin", "x".repeat(251))));
            assert_eq!(
                sts_write_file_atomic(long_c.as_ptr(), payload.as_ptr(), 4, -1),
                1
            );
            assert_eq!(read_strict(&long_c), (Some(payload.to_vec()), 0));
        }

        #[cfg(target_os = "linux")]
        {
            let (cmd, ferr) = read_strict(&cstr("/proc/cmdline"));
            assert_eq!(ferr, 0);
            assert!(!cmd.unwrap().is_empty());
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_ro_streaming_handles_tear_free_and_concurrent() {
    let dir = temp_dir("ro_stream");
    let fa = cs(&dir.join("a.bin"));
    let fb = cs(&dir.join("b.bin"));
    let sz = 128 * 1024usize;
    let (buf_a, buf_b) = (vec![b'A'; sz], vec![b'B'; sz]);
    unsafe {
        assert_eq!(
            sts_write_file_atomic(fa.as_ptr(), buf_a.as_ptr(), sz as i64, 0o644),
            1
        );
        assert_eq!(
            sts_write_file_atomic(fb.as_ptr(), buf_b.as_ptr(), sz as i64, 0o644),
            1
        );

        let (mut fsz, mut ferr) = (0i64, 0i32);
        assert!(sts_file_open_ro(cs(&dir).as_ptr(), &mut fsz, &mut ferr) < 0 && ferr == -4);
        assert!(
            sts_file_open_ro(
                cstr("/nonexistent_sts_ro_xyz").as_ptr(),
                &mut fsz,
                &mut ferr
            ) < 0
                && ferr == -2
        );

        let fh = sts_file_open_ro(fa.as_ptr(), &mut fsz, &mut ferr);
        assert!(fh > 0 && ferr == 0 && fsz == sz as i64);
        assert_eq!(sts_rename(fb.as_ptr(), fa.as_ptr()), 1);

        #[cfg(unix)]
        {
            let mut off = 0i64;
            while off < fsz {
                let (mut rlen, mut rerr) = (0i64, -1i32);
                let chunk = take_bytes(
                    sts_file_pread(fh, off, 32 * 1024, &mut rlen, &mut rerr),
                    rlen,
                );
                assert_eq!(rerr, 0);
                assert!(!chunk.is_empty() && chunk.iter().all(|&b| b == b'A'));
                off += rlen;
            }
        }
        assert_eq!(sts_file_close(fh), 1);
        assert_eq!(sts_file_close(fh), 0);

        for _ in 0..16 {
            let cfh = sts_file_open_ro(fa.as_ptr(), &mut fsz, &mut ferr);
            assert!(cfh > 0 && ferr == 0);
            let ths: Vec<_> = (0..4)
                .map(|_| {
                    std::thread::spawn(move || {
                        for _ in 0..8 {
                            let (mut rl, mut re) = (0i64, 0i32);
                            let p = sts_file_pread(cfh, 0, 64, &mut rl, &mut re);
                            if !p.is_null() {
                                libc::free(p);
                            }
                        }
                    })
                })
                .collect();
            assert_eq!(sts_file_close(cfh), 1);
            for t in ths {
                t.join().unwrap();
            }
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_nofollow_under_root_suite() {
    let dir = temp_dir("nofollow");
    let outside = temp_dir("nofollow_outside");
    let root_c = cs(&dir);
    let r = root_c.as_ptr();
    unsafe {
        #[cfg(unix)]
        assert_eq!(
            sts_symlink(cs(&outside).as_ptr(), cs(&dir.join("symdir")).as_ptr(), 1),
            1
        );

        assert_eq!(
            sts_write_under_nofollow(
                r,
                cstr("sub/a.txt").as_ptr(),
                b"hello ".as_ptr(),
                6,
                0,
                0o600,
                0
            ),
            1
        );
        assert_eq!(
            sts_write_under_nofollow(
                r,
                cstr("sub/a.txt").as_ptr(),
                b"world!".as_ptr(),
                6,
                99,
                0o600,
                1
            ),
            -2
        );
        assert_eq!(
            sts_write_under_nofollow(
                r,
                cstr("sub/a.txt").as_ptr(),
                b"world!".as_ptr(),
                6,
                6,
                0o600,
                1
            ),
            1
        );
        let (mut rlen, mut rsz) = (0i64, 0i64);
        let rbuf = take_bytes(
            sts_read_under_nofollow(r, cstr("sub/a.txt").as_ptr(), 0, 64, &mut rlen, &mut rsz),
            rlen,
        );
        assert_eq!((rsz, rbuf.as_slice()), (12, b"hello world!".as_slice()));
        assert!(
            sts_read_under_nofollow(
                r,
                cstr("../etc/passwd").as_ptr(),
                0,
                16,
                &mut rlen,
                &mut rsz
            )
            .is_null()
        );

        assert_eq!(
            sts_create_excl_under_nofollow(r, cstr("sub/file.part").as_ptr(), 0o600),
            0
        );
        assert_eq!(
            sts_create_excl_under_nofollow(r, cstr("sub/file.part").as_ptr(), 0o600),
            -7
        );
        assert_eq!(
            sts_create_excl_under_nofollow(r, cstr("../escape.part").as_ptr(), 0o600),
            -5
        );
        assert_eq!(
            sts_write_at_under_nofollow(
                r,
                cstr("sub/file.part").as_ptr(),
                b"hello ".as_ptr(),
                6,
                0,
                0
            ),
            0
        );
        assert_eq!(
            sts_write_at_under_nofollow(
                r,
                cstr("sub/file.part").as_ptr(),
                b"world".as_ptr(),
                5,
                6,
                1
            ),
            0
        );

        let (mut sz, mut sh) = (0i64, 0i32);
        assert_eq!(
            sts_write_at_put_under_nofollow(
                r,
                cstr("sub/put.txt").as_ptr(),
                0,
                b"12345".as_ptr(),
                5,
                1,
                0,
                0,
                0,
                0,
                1,
                &mut sz,
                &mut sh
            ),
            0
        );
        assert_eq!((sz, sh), (5, 0));
        assert_eq!(
            sts_unlink_under_nofollow(r, cstr("sub/put.txt").as_ptr()),
            0
        );

        assert_eq!(
            sts_publish_noreplace_under_nofollow(
                r,
                cstr("sub/file.part").as_ptr(),
                cstr("sub/a.txt").as_ptr()
            ),
            -7
        );
        assert_eq!(
            sts_publish_noreplace_under_nofollow(
                r,
                cstr("sub/file.part").as_ptr(),
                cstr("sub/final.txt").as_ptr()
            ),
            0
        );
        assert_eq!(
            sts_unlink_under_nofollow(r, cstr("sub/file.part").as_ptr()),
            -2
        );

        let (mut ro_sz, mut ro_err) = (0i64, 0i32);
        let roh =
            sts_open_ro_under_nofollow(r, cstr("sub/final.txt").as_ptr(), &mut ro_sz, &mut ro_err);
        assert!(roh > 0 && ro_err == 0 && ro_sz == 11);
        let (mut plen, mut perr) = (0i64, 0i32);
        assert_eq!(
            take_bytes(sts_file_pread(roh, 0, 11, &mut plen, &mut perr), plen),
            b"hello world"
        );
        assert_eq!((perr, sts_file_close(roh)), (0, 1));

        assert_eq!(
            sts_publish_replace_under_nofollow(
                r,
                cstr("sub/final.txt").as_ptr(),
                cstr("sub/a.txt").as_ptr()
            ),
            0
        );
        assert_eq!(
            sts_write_atomic_under_nofollow(
                r,
                cstr("nested/deep/file.md").as_ptr(),
                b"ATOMIC_NESTED_V1".as_ptr(),
                16,
                0o644
            ),
            0
        );
        assert_eq!(
            sts_ensure_dir_mode_under_nofollow(r, cstr("nested/empty").as_ptr(), 0o700),
            0
        );
        assert_eq!(
            sts_rmdir_under_nofollow(r, cstr("nested/empty").as_ptr()),
            0
        );
        assert_eq!(
            sts_rmdir_under_nofollow(r, cstr("nested/empty").as_ptr()),
            -2
        );

        #[cfg(unix)]
        {
            assert_eq!(
                sts_create_excl_under_nofollow(r, cstr("symdir/escape.part").as_ptr(), 0o600),
                -5
            );
            assert_eq!(
                sts_write_atomic_under_nofollow(
                    r,
                    cstr("symdir/escape.md").as_ptr(),
                    b"X".as_ptr(),
                    1,
                    0o644
                ),
                -5
            );
            assert_eq!(
                sts_open_ro_under_nofollow(r, cstr("symdir/x").as_ptr(), &mut ro_sz, &mut ro_err),
                -1
            );
            assert_eq!(ro_err, -5);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}

#[test]
fn test_clone_and_utimes_and_stale_tar_cleanup() {
    let dir = temp_dir("clone_utimes");
    let dir_c = cs(&dir);
    unsafe {
        let can_clone = sts_clones_at(dir_c.as_ptr());
        assert!(can_clone == 0 || can_clone == 1);
        assert_eq!(
            sts_same_cloneable_volume(dir_c.as_ptr(), dir_c.as_ptr()),
            i32::from(can_clone == 1)
        );

        let (src, dst, dst_only) = (
            cs(&dir.join("src.bin")),
            cs(&dir.join("dst.bin")),
            cs(&dir.join("dst_only.bin")),
        );
        let payload = vec![0x5Au8; 64 * 1024];
        assert_eq!(
            sts_write_file_mode(
                src.as_ptr(),
                payload.as_ptr(),
                payload.len() as i64,
                0o644,
                0
            ),
            1
        );
        let expect = if can_clone == 1 { 1 } else { 2 };
        assert_eq!(sts_clone_file(src.as_ptr(), dst.as_ptr(), 1), expect);
        assert_eq!(sts_clone_file(src.as_ptr(), dst.as_ptr(), 1), -7);
        assert_eq!(sts_clone_file(src.as_ptr(), dst.as_ptr(), 0), expect);

        let orc = sts_clone_file_only(src.as_ptr(), dst_only.as_ptr(), 1);
        if can_clone == 1 {
            assert_eq!(orc, 1);
            assert_eq!(sts_clone_file_only(src.as_ptr(), dst_only.as_ptr(), 1), -7);
            assert_eq!(sts_clone_file_only(src.as_ptr(), dst_only.as_ptr(), 0), 1);
        } else {
            assert_eq!(orc, -8);
        }

        let (tfile, tkeep) = (
            cs(&dir.join("tar-extract-stale.bin")),
            cs(&dir.join("keep.bin")),
        );
        assert_eq!(
            sts_write_file_atomic(tfile.as_ptr(), b"stale".as_ptr(), 5, 0o644),
            1
        );
        assert_eq!(
            sts_write_file_atomic(tkeep.as_ptr(), b"keep".as_ptr(), 4, 0o644),
            1
        );
        assert_eq!(sts_utimes_now(tkeep.as_ptr()), 1);
        assert_eq!(sts_utimes_dir_children_now(dir_c.as_ptr()), 1);
        assert_eq!(sts_utimes_now(std::ptr::null()), 0);
        assert_eq!(sts_utimes_now(cstr("").as_ptr()), 0);
        assert_eq!(
            sts_cleanup_stale_tar_extracts_dir(dir_c.as_ptr(), 2_000_000_000_000, 0),
            1
        );
        assert!(!dir.join("tar-extract-stale.bin").exists() && dir.join("keep.bin").exists());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_flock_shared_and_exclusive_interop() {
    let dir = temp_dir("flock_shared");
    let lock_path = dir.join("gen.lock");
    let lock_c = cs(&lock_path);
    unsafe {
        // Missing lock file -> -2.
        assert_eq!(sts_flock_shared_nofollow(lock_c.as_ptr()), -2);
        std::fs::write(&lock_path, b"").unwrap();
        // Multiple shared locks succeed concurrently.
        let s1 = sts_flock_shared_nofollow(lock_c.as_ptr());
        let s2 = sts_flock_shared_nofollow(lock_c.as_ptr());
        assert!(s1 > 0 && s2 > 0 && s1 != s2);
        // Exclusive lock is busy (0) while any shared lock is held.
        assert_eq!(sts_flock_try_nofollow(lock_c.as_ptr(), 0), 0);
        assert_eq!(sts_flock_unlock(s1), 1);
        // Still busy while second shared lock is held.
        assert_eq!(sts_flock_try_nofollow(lock_c.as_ptr(), 0), 0);
        assert_eq!(sts_flock_unlock(s2), 1);
        // Now exclusive lock succeeds, and shared lock returns busy (0).
        let ex = sts_flock_try_nofollow(lock_c.as_ptr(), 0);
        assert!(ex > 0);
        assert_eq!(sts_flock_shared_nofollow(lock_c.as_ptr()), 0);
        assert_eq!(sts_flock_unlock(ex), 1);
        // Shared lock succeeds again after exclusive unlock.
        let s3 = sts_flock_shared_nofollow(lock_c.as_ptr());
        assert!(s3 > 0);
        assert_eq!(sts_flock_unlock(s3), 1);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_clone_verified_clean_mismatch_symlink_and_apfs_xattr() {
    use sha1::Digest;
    let dir = temp_dir("clone_verified");
    let donor_root = dir.join("donor");
    let blobs_dir = dir.join("blobs");
    std::fs::create_dir_all(donor_root.join("sub")).unwrap();
    std::fs::create_dir_all(&blobs_dir).unwrap();
    let payload: Vec<u8> = (0..(128 * 1024)).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
    let donor_file = donor_root.join("sub/data.bin");
    std::fs::write(&donor_file, &payload).unwrap();
    let mut h = sha1::Sha1::new();
    h.update(format!("blob {}\0", payload.len()).as_bytes());
    h.update(&payload);
    let good_hash = hex::encode(h.finalize());
    let bad_hash = "0000000000000000000000000000000000000000";

    let (dr_c, bd_c, rel_c, gh_c, bh_c) = (
        cs(&donor_root),
        cs(&blobs_dir),
        cstr("sub/data.bin"),
        cstr(&good_hash),
        cstr(bad_hash),
    );
    unsafe {
        // 1. Clean verified clone succeeds (1 = CoW on Btrfs/APFS, 2 = clean copy on tmpfs/Windows).
        let rc = sts_clone_verified(
            dr_c.as_ptr(),
            rel_c.as_ptr(),
            payload.len() as i64,
            gh_c.as_ptr(),
            bd_c.as_ptr(),
            cstr("ok.tmp").as_ptr(),
        );
        assert!(rc == 1 || rc == 2, "expected 1 or 2, got {rc}");
        assert_eq!(std::fs::read(blobs_dir.join("ok.tmp")).unwrap(), payload);

        // 2. Hash mismatch returns 0 and leaves no temp file behind.
        let rc_bad = sts_clone_verified(
            dr_c.as_ptr(),
            rel_c.as_ptr(),
            payload.len() as i64,
            bh_c.as_ptr(),
            bd_c.as_ptr(),
            cstr("bad.tmp").as_ptr(),
        );
        assert_eq!(rc_bad, 0);
        assert!(!blobs_dir.join("bad.tmp").exists());

        // 3. Size mismatch returns 0.
        let rc_sz = sts_clone_verified(
            dr_c.as_ptr(),
            rel_c.as_ptr(),
            (payload.len() as i64) - 1,
            gh_c.as_ptr(),
            bd_c.as_ptr(),
            cstr("sz.tmp").as_ptr(),
        );
        assert_eq!(rc_sz, 0);
        assert!(!blobs_dir.join("sz.tmp").exists());

        // 4. Traversal / bad tmpName rejected.
        assert_eq!(
            sts_clone_verified(
                dr_c.as_ptr(),
                cstr("../escape").as_ptr(),
                payload.len() as i64,
                gh_c.as_ptr(),
                bd_c.as_ptr(),
                cstr("t.tmp").as_ptr(),
            ),
            0
        );
        assert_eq!(
            sts_clone_verified(
                dr_c.as_ptr(),
                rel_c.as_ptr(),
                payload.len() as i64,
                gh_c.as_ptr(),
                bd_c.as_ptr(),
                cstr("../evil").as_ptr(),
            ),
            -6
        );

        // 5. Symlink donor rejected (returns 0).
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&donor_file, donor_root.join("sub/link.bin")).unwrap();
            let rc_lnk = sts_clone_verified(
                dr_c.as_ptr(),
                cstr("sub/link.bin").as_ptr(),
                payload.len() as i64,
                gh_c.as_ptr(),
                bd_c.as_ptr(),
                cstr("lnk.tmp").as_ptr(),
            );
            assert_eq!(rc_lnk, 0);
            assert!(!blobs_dir.join("lnk.tmp").exists());
        }

        // 6. macOS APFS: donor with extended attribute MUST NOT clone xattr into blob; must fall back to clean copy (rc == 2) with 0 xattrs!
        #[cfg(target_os = "macos")]
        {
            let xattr_file = donor_root.join("sub/with_xattr.bin");
            std::fs::write(&xattr_file, &payload).unwrap();
            let xf_c = cs(&xattr_file);
            let xname = cstr("com.stillfail.test.secret");
            let xval = b"sensitive-xattr";
            assert_eq!(
                libc::setxattr(
                    xf_c.as_ptr(),
                    xname.as_ptr(),
                    xval.as_ptr().cast(),
                    xval.len(),
                    0,
                    0
                ),
                0
            );
            let rc_x = sts_clone_verified(
                dr_c.as_ptr(),
                cstr("sub/with_xattr.bin").as_ptr(),
                payload.len() as i64,
                gh_c.as_ptr(),
                bd_c.as_ptr(),
                cstr("xattr_out.tmp").as_ptr(),
            );
            assert_eq!(rc_x, 2, "donor with xattr on APFS must fall back to clean byte copy");
            let out_p = blobs_dir.join("xattr_out.tmp");
            assert_eq!(std::fs::read(&out_p).unwrap(), payload);
            let out_c = cs(&out_p);
            assert_eq!(
                libc::listxattr(out_c.as_ptr(), std::ptr::null_mut(), 0, 0),
                0,
                "cloned/copied blob must have zero extended attributes"
            );
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// RW streaming handles, async fsync/publish & deterministic cancel gate
// ---------------------------------------------------------------------------

mod fsync_capture {
    use super::*;
    use std::sync::{Condvar, LazyLock, Mutex};
    use std::time::{Duration, Instant};

    pub static LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
    static EVENTS: LazyLock<(Mutex<Vec<(u64, i32)>>, Condvar)> =
        LazyLock::new(|| (Mutex::new(Vec::new()), Condvar::new()));

    unsafe extern "C" fn on_push(event_id: u64, data: *const u8, len: usize) {
        if len >= 5 && !data.is_null() {
            let s = unsafe { std::slice::from_raw_parts(data, len) };
            if s[0] == STS_EV_FSYNC_DONE {
                let (lock, cv) = &*EVENTS;
                lock.lock()
                    .unwrap()
                    .push((event_id, i32::from_le_bytes([s[1], s[2], s[3], s[4]])));
                cv.notify_all();
            }
        }
    }
    unsafe extern "C" fn noop() {}

    pub fn install() {
        let hooks: [*mut c_void; 3] = [
            on_push as *mut c_void,
            noop as *mut c_void,
            noop as *mut c_void,
        ];
        unsafe { sts_fs_register_sys_hooks(hooks.as_ptr()) };
    }

    pub fn wait_rc(target_id: u64, timeout: Duration) -> Option<i32> {
        let (lock, cv) = &*EVENTS;
        let deadline = Instant::now() + timeout;
        let mut guard = lock.lock().unwrap();
        loop {
            if let Some(pos) = guard.iter().position(|&(id, _)| id == target_id) {
                return Some(guard.remove(pos).1);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            guard = cv.wait_timeout(guard, deadline - now).unwrap().0;
        }
    }
}

#[test]
fn test_rw_handles_fsync_publish_and_cancel_gate() {
    let _serial = fsync_capture::LOCK.lock().unwrap();
    fsync_capture::install();

    let dir = temp_dir("rw_fsync");
    let outside = temp_dir("rw_fsync_outside");
    let root_c = cs(&dir);
    let r = root_c.as_ptr();
    let t3 = std::time::Duration::from_secs(3);

    unsafe {
        #[cfg(unix)]
        assert_eq!(
            sts_symlink(cs(&outside).as_ptr(), cs(&dir.join("symdir")).as_ptr(), 1),
            1
        );

        // 1. Exclusive open + duplicate (-7) + escape (-5) + pwrite + async fsync_close
        let (rwh, err) = create_excl_open(&root_c, "sub/stream.part", 0o600);
        assert!(rwh > 0 && err == 0);
        assert_eq!(
            create_excl_open(&root_c, "sub/stream.part", 0o600),
            (-1, -7)
        );
        assert_eq!(create_excl_open(&root_c, "../escape.part", 0o600), (-1, -5));
        #[cfg(unix)]
        assert_eq!(
            create_excl_open(&root_c, "symdir/escape.part", 0o600),
            (-1, -5)
        );

        assert_eq!(sts_file_pwrite(rwh, b"hello ".as_ptr(), 6, 0), 0);
        assert_eq!(sts_file_pwrite(rwh, b"world".as_ptr(), 5, 6), 0);
        assert_eq!(sts_file_fsync_close_async(999_101, rwh), 1);
        assert_eq!(sts_file_rw_close(rwh), 0);
        assert_eq!(fsync_capture::wait_rc(999_101, t3), Some(0));
        assert_eq!(
            sts_unlink_under_nofollow(r, cstr("sub/stream.part").as_ptr()),
            0
        );

        // 2. Identity-bound fsync + publish_noreplace_async + EEXIST (-7) staging cleanup
        let (rwh2, err) = create_excl_open(&root_c, "sub/idpub.part", 0o600);
        assert!(rwh2 > 0 && err == 0);
        assert_eq!(sts_file_pwrite(rwh2, b"hello ".as_ptr(), 6, 0), 0);
        assert_eq!(sts_file_pwrite(rwh2, b"world".as_ptr(), 5, 6), 0);
        assert_eq!(
            sts_file_fsync_publish_noreplace_async(
                999_102,
                rwh2,
                r,
                cstr("sub/idpub.part").as_ptr(),
                cstr("sub/idpub_final.txt").as_ptr()
            ),
            1
        );
        assert_eq!(fsync_capture::wait_rc(999_102, t3), Some(0));
        assert_eq!(
            sts_unlink_under_nofollow(r, cstr("sub/idpub.part").as_ptr()),
            -2
        );
        assert_eq!(
            read_strict(&cs(&dir.join("sub").join("idpub_final.txt"))),
            (Some(b"hello world".to_vec()), 0)
        );

        let (rwh_dup, err) = create_excl_open(&root_c, "sub/dup.part", 0o600);
        assert!(rwh_dup > 0 && err == 0);
        assert_eq!(sts_file_pwrite(rwh_dup, b"dup".as_ptr(), 3, 0), 0);
        assert_eq!(
            sts_file_fsync_publish_noreplace_async(
                999_105,
                rwh_dup,
                r,
                cstr("sub/dup.part").as_ptr(),
                cstr("sub/idpub_final.txt").as_ptr()
            ),
            1
        );
        assert_eq!(fsync_capture::wait_rc(999_105, t3), Some(-7));
        assert_eq!(
            sts_unlink_under_nofollow(r, cstr("sub/dup.part").as_ptr()),
            -2
        );
        assert_eq!(
            sts_unlink_under_nofollow(r, cstr("sub/idpub_final.txt").as_ptr()),
            0
        );

        // 3. Concurrent staging replacement attack (POSIX): "IMPOSTER" must NEVER be published
        #[cfg(unix)]
        {
            let (rwh3, err) = create_excl_open(&root_c, "sub/race.part", 0o600);
            assert!(rwh3 > 0 && err == 0);
            assert_eq!(sts_file_pwrite(rwh3, b"hello ".as_ptr(), 6, 0), 0);
            assert_eq!(
                sts_unlink_under_nofollow(r, cstr("sub/race.part").as_ptr()),
                0
            );
            std::fs::write(dir.join("sub").join("race.part"), b"IMPOSTER").unwrap();
            assert_eq!(
                sts_file_fsync_publish_noreplace_async(
                    999_103,
                    rwh3,
                    r,
                    cstr("sub/race.part").as_ptr(),
                    cstr("sub/race_dst.txt").as_ptr()
                ),
                1
            );
            let race_rc = fsync_capture::wait_rc(999_103, t3).unwrap();
            if race_rc == 0 {
                assert_eq!(
                    read_strict(&cs(&dir.join("sub").join("race_dst.txt"))),
                    (Some(b"hello ".to_vec()), 0)
                );
                assert_eq!(
                    sts_unlink_under_nofollow(r, cstr("sub/race_dst.txt").as_ptr()),
                    0
                );
            } else {
                assert_eq!(race_rc, -5);
                assert_eq!(
                    sts_unlink_under_nofollow(r, cstr("sub/race_dst.txt").as_ptr()),
                    -2
                );
            }
            assert_eq!(
                sts_unlink_under_nofollow(r, cstr("sub/race.part").as_ptr()),
                0
            );
        }

        // 4. Deterministic 3-state atomic cancel gate before publish
        let (h_can, err) = create_excl_open(&root_c, "sub/cancel_gate.part", 0o600);
        assert!(h_can > 0 && err == 0);
        assert_eq!(sts_file_pwrite(h_can, b"do-not-publish".as_ptr(), 14, 0), 0);
        let rw = imp::take_rw_for_test(h_can).unwrap();
        let ev_can = 999_199u64;
        FSYNC_INFLIGHT.fetch_add(1, Ordering::AcqRel);
        let (slot_idx, state) = fsync_slot_alloc(ev_can).unwrap();
        assert_eq!(
            (
                sts_fsync_slot_active(ev_can),
                sts_fsync_cancel(ev_can),
                sts_fsync_cancel(ev_can)
            ),
            (1, 1, 0)
        );
        #[cfg(unix)]
        let task = imp::FsyncTask {
            event_id: ev_can,
            slot_idx,
            state,
            rw,
            do_publish: true,
            root: Some(root_c.clone()),
            part_rel: Some(cstr("sub/cancel_gate.part")),
            dst_rel: Some(cstr("sub/cancel_gate_dst.txt")),
        };
        #[cfg(windows)]
        let task = imp::FsyncTask {
            event_id: ev_can,
            slot_idx,
            state,
            rw,
            do_publish: true,
            root: Some(dir.to_str().unwrap().to_owned()),
            dst_rel: Some("sub/cancel_gate_dst.txt".to_owned()),
        };
        imp::fsync_run_task(task);
        assert_eq!(sts_fsync_slot_active(ev_can), 0);
        assert_eq!(
            fsync_capture::wait_rc(ev_can, std::time::Duration::from_secs(1)),
            Some(-9)
        );
        assert!(!dir.join("sub").join("cancel_gate_dst.txt").exists());
        assert!(!dir.join("sub").join("cancel_gate.part").exists());
    }
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}

// ---------------------------------------------------------------------------
// POSIX-specific security & edge-case regression tests
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod posix_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn test_posix_fifo_nonblocking_and_part_symlink() {
        let dir = temp_dir("posix_fifo");
        let (root_c, fifo_c) = (cs(&dir), cs(&dir.join("pipe.fifo")));
        unsafe {
            assert_eq!(libc::mkfifo(fifo_c.as_ptr(), 0o600), 0);
            assert_eq!(read_meta(&fifo_c, 0, 8).3, -5);
            assert_eq!(write_at(&fifo_c, 0, b"x", 0, 0).0, -5);
            assert_eq!(sts_sync_file(fifo_c.as_ptr()), -5);
            assert_eq!(sts_truncate_in_place(fifo_c.as_ptr(), 0), 0);

            let (mut nlen, mut nsz) = (0i64, 0i64);
            assert!(
                sts_read_under_nofollow(
                    root_c.as_ptr(),
                    cstr("pipe.fifo").as_ptr(),
                    0,
                    16,
                    &mut nlen,
                    &mut nsz
                )
                .is_null()
            );
            assert_eq!(
                sts_write_under_nofollow(
                    root_c.as_ptr(),
                    cstr("pipe.fifo").as_ptr(),
                    b"hello ".as_ptr(),
                    6,
                    0,
                    0o600,
                    1
                ),
                0
            );

            let (reg_c, part_c) = (cs(&dir.join("reg.bin")), cs(&dir.join("evil.part")));
            assert_eq!(write_at(&reg_c, 0, b"keep", 1, 0).0, 0);
            assert_eq!(sts_symlink(reg_c.as_ptr(), part_c.as_ptr(), 0), 1);
            assert_eq!(write_at(&part_c, 0, b"Z", 0, 0).0, -5);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_sparse_over_4gib_and_eacces_vs_enoent() {
        let dir = temp_dir("posix_4g_eacces");
        let drv_c = cs(&dir.join("sparse.bin"));
        unsafe {
            assert_eq!(write_at(&drv_c, 0, b"start", 1, 0).0, 0);
            let big_off = (1i64 << 32) + 123;
            assert_eq!(
                write_at(&drv_c, big_off, b"OVER4G!", 0, 1),
                (0, big_off + 7, 0)
            );
            let (r4g, rtot, _, rerr) = read_meta(&drv_c, big_off, 7);
            assert_eq!(
                (rerr, rtot, r4g.as_deref()),
                (0, big_off + 7, Some(b"OVER4G!".as_slice()))
            );

            let (mut st_len, mut serr) = (0i64, 0i32);
            let miss = cstr("/tmp/sts-no-such-file-rs-999999");
            assert!(sts_stat_err(miss.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -2);
            assert!(sts_lstat_err(miss.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -2);
            assert!(
                sts_realpath_err(miss.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -2
            );

            if libc::geteuid() != 0 {
                let locked = dir.join("locked");
                let (locked_c, child_c) = (cs(&locked), cs(&locked.join("secret.txt")));
                assert_eq!(sts_mkdir_p(locked_c.as_ptr()), 1);
                assert_eq!(write_at(&child_c, 0, b"s", 1, 0).0, 0);
                assert_eq!(libc::chmod(locked_c.as_ptr(), 0o000), 0);
                assert!(
                    sts_stat_err(child_c.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -3
                );
                assert!(
                    sts_lstat_err(child_c.as_ptr(), &mut st_len, &mut serr).is_null() && serr == -3
                );
                assert!(
                    sts_realpath_err(child_c.as_ptr(), &mut st_len, &mut serr).is_null()
                        && serr == -3
                );
                assert_eq!(libc::chmod(locked_c.as_ptr(), 0o700), 0);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_long_names_1gib_cap_dangling_and_mkdir_p_mode() {
        let dir = temp_dir("posix_long_cap");
        let payload: [u8; 4] = [0x00, 0xFF, 0x7F, 0x80];
        unsafe {
            for blen in [240usize, 255usize] {
                let bname = format!("{}.bin", "x".repeat(blen - 4));
                assert_eq!(bname.len(), blen);
                let lp = cs(&dir.join(&bname));
                assert_eq!(
                    sts_write_file_atomic(lp.as_ptr(), payload.as_ptr(), 4, -1),
                    1
                );
                assert_eq!(read_strict(&lp), (Some(payload.to_vec()), 0));
                assert_eq!(sts_unlink(lp.as_ptr()), 1);
            }

            let small = cs(&dir.join("small.bin"));
            assert_eq!(
                sts_write_file_atomic(small.as_ptr(), payload.as_ptr(), 4, 0o600),
                1
            );
            let ptrs: Vec<_> = (0..32)
                .map(|_| {
                    let (mut flen, mut ferr) = (0i64, -1i32);
                    let p = sts_read_file_strict_capped(
                        small.as_ptr(),
                        1i64 << 30,
                        &mut flen,
                        &mut ferr,
                    );
                    assert!(!p.is_null() && flen == 4 && ferr == 0);
                    p
                })
                .collect();
            for p in ptrs {
                libc::free(p);
            }

            let dangle = cs(&dir.join("dangle"));
            assert_eq!(
                sts_symlink(
                    cstr("/nonexistent_sts_target_xyz").as_ptr(),
                    dangle.as_ptr(),
                    0
                ),
                1
            );
            let (mut dllen, mut drplen) = (0i64, 0i64);
            assert_eq!(
                take_bytes(sts_readlink(dangle.as_ptr(), &mut dllen), dllen),
                b"/nonexistent_sts_target_xyz"
            );
            assert!(sts_realpath(dangle.as_ptr(), &mut drplen).is_null());

            let mp = dir.join("mp_a").join("mp_b");
            assert_eq!(sts_mkdir_p(cs(&mp).as_ptr()), 1);
            let m = std::fs::metadata(&mp).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                m & 0o022,
                0,
                "sts_mkdir_p must not grant group/other write: {m:o}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_clone_tree_and_extents() {
        let dir = temp_dir("posix_clone_tree");
        let dir_c = cs(&dir);
        let payload = vec![0x5Au8; 128 * 1024];
        unsafe {
            let can_clone = sts_clones_at(dir_c.as_ptr());
            assert!(can_clone == 0 || can_clone == 1);
            assert_eq!(
                sts_clones_at(cstr("/nonexistent/stillfail_no_such_dir_xyz").as_ptr()),
                -1
            );

            let (src_c, dst_c, sym_c) = (
                cs(&dir.join("src.bin")),
                cs(&dir.join("dst.bin")),
                cs(&dir.join("sym.bin")),
            );
            assert_eq!(
                sts_write_file_mode(
                    src_c.as_ptr(),
                    payload.as_ptr(),
                    payload.len() as i64,
                    0o644,
                    0
                ),
                1
            );
            assert_eq!(sts_symlink(src_c.as_ptr(), sym_c.as_ptr(), 0), 1);
            assert_eq!(sts_clone_file(sym_c.as_ptr(), dst_c.as_ptr(), 1), -5);
            assert_eq!(
                sts_clone_file(src_c.as_ptr(), dst_c.as_ptr(), 1),
                if can_clone == 1 { 1 } else { 2 }
            );

            if can_clone == 1 {
                #[cfg(target_os = "linux")]
                {
                    let (mut req1, mut req2) = ([0u8; 88], [0u8; 88]);
                    for r in [&mut req1, &mut req2] {
                        r[8..16].copy_from_slice(&(1u64 << 60).to_ne_bytes());
                        r[24..28].copy_from_slice(&1u32.to_ne_bytes());
                    }
                    let (f1, f2) = (
                        libc::open(src_c.as_ptr(), libc::O_RDONLY),
                        libc::open(dst_c.as_ptr(), libc::O_RDONLY),
                    );
                    assert!(f1 >= 0 && f2 >= 0);
                    let fiemap = 0xC020_660Bu64 as libc::Ioctl;
                    if libc::ioctl(f1, fiemap, req1.as_mut_ptr()) == 0
                        && libc::ioctl(f2, fiemap, req2.as_mut_ptr()) == 0
                    {
                        let m1 = u32::from_ne_bytes(req1[20..24].try_into().unwrap());
                        let m2 = u32::from_ne_bytes(req2[20..24].try_into().unwrap());
                        let p1 = u64::from_ne_bytes(req1[40..48].try_into().unwrap());
                        let p2 = u64::from_ne_bytes(req2[40..48].try_into().unwrap());
                        assert!(m1 >= 1 && m2 >= 1 && p1 > 0 && p1 == p2);
                    }
                    libc::close(f1);
                    libc::close(f2);
                }

                let (tsrc, tdst) = (dir.join("tsrc"), dir.join("tdst"));
                let tro = tsrc.join("ro");
                assert_eq!(sts_mkdir_p(cs(&tro).as_ptr()), 1);
                assert_eq!(
                    sts_write_file_mode(
                        cs(&tro.join("big.bin")).as_ptr(),
                        payload.as_ptr(),
                        payload.len() as i64,
                        0o444,
                        0
                    ),
                    1
                );
                assert_eq!(
                    sts_symlink(
                        cstr("ro/big.bin").as_ptr(),
                        cs(&tsrc.join("link")).as_ptr(),
                        0
                    ),
                    1
                );
                assert_eq!(libc::chmod(cs(&tro).as_ptr(), 0o555), 0);

                assert_eq!(sts_clone_tree(cs(&tsrc).as_ptr(), cs(&tdst).as_ptr()), 1);
                let dro = tdst.join("ro");
                assert_eq!(
                    std::fs::symlink_metadata(&dro)
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o555
                );
                assert!(
                    std::fs::symlink_metadata(tdst.join("link"))
                        .unwrap()
                        .file_type()
                        .is_symlink()
                );

                let deep_dst = dir.join("deep1").join("deep2").join("tdst");
                assert_eq!(
                    sts_clone_tree(cs(&tsrc).as_ptr(), cs(&deep_dst).as_ptr()),
                    1
                );
                let deep_ro = deep_dst.join("ro");
                assert_eq!(
                    std::fs::symlink_metadata(&deep_ro)
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o555
                );
                for d in [&deep_ro, &dro, &tro] {
                    let _ = libc::chmod(cs(d).as_ptr(), 0o700);
                }
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_posix_utimes_nofollow_and_unlink_publish_symlink_guards() {
        let dir = temp_dir("posix_utimes_guards");
        let outside = temp_dir("posix_utimes_outside");
        let root_c = cs(&dir);
        let r = root_c.as_ptr();
        let msg = b"utimes";
        unsafe {
            let (tgt_c, sym_c) = (cs(&dir.join("target.txt")), cs(&dir.join("link.txt")));
            assert_eq!(
                sts_write_file_atomic(tgt_c.as_ptr(), msg.as_ptr(), 6, 0o644),
                1
            );
            let old_ts = [libc::timespec {
                tv_sec: 1_000_000_000,
                tv_nsec: 0,
            }; 2];
            assert_eq!(
                libc::utimensat(libc::AT_FDCWD, tgt_c.as_ptr(), old_ts.as_ptr(), 0),
                0
            );
            assert_eq!(sts_symlink(tgt_c.as_ptr(), sym_c.as_ptr(), 0), 1);
            let _ = sts_utimes_now(sym_c.as_ptr());
            let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
            assert_eq!(libc::stat(tgt_c.as_ptr(), st.as_mut_ptr()), 0);
            assert_eq!(st.assume_init().st_mtime, 1_000_000_000);

            let ulinkdir = dir.with_file_name(format!(
                "{}_sym",
                dir.file_name().unwrap().to_str().unwrap()
            ));
            let ulink_c = cs(&ulinkdir);
            let _ = std::fs::remove_file(&ulinkdir);
            assert_eq!(sts_symlink(r, ulink_c.as_ptr(), 1), 1);
            assert_eq!(sts_utimes_dir_children_now(ulink_c.as_ptr()), 0);
            assert_eq!(sts_utimes_dir_children_now(r), 1);

            let (tfile, tkeep, tsym, tsub) = (
                dir.join("tar-extract-stale.bin"),
                dir.join("keep.bin"),
                dir.join("tar-extract-sym.bin"),
                dir.join("tar-extract-sub.bin"),
            );
            assert_eq!(
                sts_write_file_atomic(cs(&tfile).as_ptr(), msg.as_ptr(), 6, 0o644),
                1
            );
            assert_eq!(
                sts_write_file_atomic(cs(&tkeep).as_ptr(), msg.as_ptr(), 6, 0o644),
                1
            );
            assert_eq!(sts_symlink(cs(&tkeep).as_ptr(), cs(&tsym).as_ptr(), 0), 1);
            assert_eq!(sts_mkdir_mode(cs(&tsub).as_ptr(), 0o755), 1);
            assert_eq!(
                sts_cleanup_stale_tar_extracts_dir(ulink_c.as_ptr(), 2_000_000_000_000, 0),
                -1
            );
            assert_eq!(
                sts_cleanup_stale_tar_extracts_dir(r, 2_000_000_000_000, 0),
                1
            );
            assert!(
                !tfile.exists()
                    && tkeep.exists()
                    && std::fs::symlink_metadata(&tsym).is_ok()
                    && tsub.is_dir()
            );
            let _ = std::fs::remove_file(&ulinkdir);

            let out_f = outside.join("keep_outside.txt");
            std::fs::write(&out_f, b"SAFE").unwrap();
            assert_eq!(
                sts_symlink(cs(&outside).as_ptr(), cs(&dir.join("symdir")).as_ptr(), 1),
                1
            );
            assert_eq!(
                sts_unlink_under_nofollow(r, cstr("symdir/keep_outside.txt").as_ptr()),
                -5
            );
            assert!(out_f.exists());

            assert_eq!(
                sts_create_excl_under_nofollow(r, cstr("sub/rep.part").as_ptr(), 0o600),
                0
            );
            assert_eq!(
                sts_write_at_under_nofollow(
                    r,
                    cstr("sub/rep.part").as_ptr(),
                    b"NEW".as_ptr(),
                    3,
                    0,
                    1
                ),
                0
            );
            assert_eq!(
                sts_symlink(
                    cs(&out_f).as_ptr(),
                    cs(&dir.join("sub").join("dst_sym.txt")).as_ptr(),
                    0
                ),
                1
            );
            assert_eq!(
                sts_publish_replace_under_nofollow(
                    r,
                    cstr("sub/rep.part").as_ptr(),
                    cstr("sub/dst_sym.txt").as_ptr()
                ),
                -5
            );
            assert_eq!(std::fs::read(&out_f).unwrap(), b"SAFE");
            assert_eq!(
                sts_publish_replace_under_nofollow(
                    r,
                    cstr("sub/rep.part").as_ptr(),
                    cstr("symdir/escape.txt").as_ptr()
                ),
                -5
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    // APFS on macOS rejects non-UTF-8 filenames with EILSEQ; Linux ext4/tmpfs validates byte transparency.
    #[cfg(target_os = "linux")]
    #[test]
    fn test_posix_non_utf8_paths_byte_transparent() {
        use std::os::unix::ffi::OsStrExt;
        let dir = temp_dir("posix_non_utf8");
        let bad_name: &[u8] = b"bad_\xff\xfe.txt";
        let full_c = CString::new([dir.as_os_str().as_bytes(), b"/", bad_name].concat()).unwrap();
        unsafe {
            assert_eq!(
                sts_write_file_mode(full_c.as_ptr(), b"rawbytes".as_ptr(), 8, 0o600, 0),
                1
            );
            assert_eq!(read_strict(&full_c), (Some(b"rawbytes".to_vec()), 0));

            let mut dlen = 0i64;
            let ents = take_bytes(sts_read_dir(cs(&dir).as_ptr(), &mut dlen), dlen);
            assert_eq!(ents, [bad_name, b"\0"].concat());

            assert_eq!(sts_truncate_in_place(full_c.as_ptr(), 3), 1);
            assert_eq!(read_strict(&full_c), (Some(b"raw".to_vec()), 0));
            assert_eq!(sts_unlink(full_c.as_ptr()), 1);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ---------------------------------------------------------------------------
// Windows-specific security & edge-case regression tests
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod win_tests {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use std::sync::{Arc, Barrier, Condvar, Mutex};
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, CreateSymbolicLinkW, DeleteFileW, SetFileAttributesW,
    };

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    #[test]
    fn test_win_drive_io_and_reparse() {
        let dir = temp_dir("win_drive_io");
        let ex_dir = dir.join("excl");
        let ex_c = cs(&ex_dir);
        unsafe {
            assert_eq!(sts_mkdir_exclusive(ex_c.as_ptr()), 1);
            assert_eq!(sts_mkdir_exclusive(ex_c.as_ptr()), 0);

            let (target_path, part_sym) = (ex_dir.join("target.bin"), ex_dir.join("evil.part"));
            let (target_c, part_c) = (cs(&target_path), cs(&part_sym));
            let keep = b"KEEP_ME_INTACT_12345";
            assert_eq!(write_at(&target_c, 0, keep, 1, 1), (0, 20, 0));
            assert_eq!(sts_sync_file(target_c.as_ptr()), 0);

            // Directory -> -4 on read_range_meta, -5 on write_at / sync_file
            assert_eq!(write_at(&ex_c, 0, b"x", 0, 0).0, -5);
            assert_eq!(write_at(&ex_c, 0, b"x", 1, 0).0, -5);
            assert_eq!(sts_sync_file(ex_c.as_ptr()), -5);
            assert_eq!(read_meta(&ex_c, 0, 16).3, -4);

            // Non-disk device \\.\NUL -> -5 across write_at / sync_file / read_range_meta
            let nul_c = cstr("\\\\.\\NUL");
            assert_eq!(write_at(&nul_c, 0, b"x", 0, 0).0, -5);
            assert_eq!(sts_sync_file(nul_c.as_ptr()), -5);
            assert_eq!(read_meta(&nul_c, 0, 16).3, -5);

            // Read-only regular file -> -3 (EACCES) on sts_write_at
            let ro_path = ex_dir.join("readonly.bin");
            let ro_c = cs(&ro_path);
            assert_eq!(write_at(&ro_c, 0, b"ro", 1, 0).0, 0);
            let wro = wide(ro_path.to_str().unwrap());
            assert_ne!(SetFileAttributesW(wro.as_ptr(), 0x1), 0);
            assert_eq!(write_at(&ro_c, 0, b"x", 0, 0).0, -3);
            assert_ne!(SetFileAttributesW(wro.as_ptr(), 0x80), 0);
            assert_eq!(sts_unlink(ro_c.as_ptr()), 1);

            // `.part` symlink reparse-point anti-truncate (-5)
            let (wtarget, wlink) = (
                wide(target_path.to_str().unwrap()),
                wide(part_sym.to_str().unwrap()),
            );
            let mut sym_ok = CreateSymbolicLinkW(wlink.as_ptr(), wtarget.as_ptr(), 0x2);
            let mut sym_err = if sym_ok { 0 } else { GetLastError() };
            if !sym_ok && sym_err == 87 {
                sym_ok = CreateSymbolicLinkW(wlink.as_ptr(), wtarget.as_ptr(), 0);
                sym_err = if sym_ok { 0 } else { GetLastError() };
            }
            if sym_ok {
                assert_eq!(write_at(&part_c, 0, b"X", 1, 0).0, -5);
                assert_eq!(write_at(&part_c, 0, b"X", 0, 0).0, -5);
                assert_eq!(sts_sync_file(part_c.as_ptr()), -5);
                let (rbuf, rtot, _, rerr) = read_meta(&target_c, 0, 32);
                assert_eq!(
                    (rerr, rtot, rbuf.as_deref()),
                    (0, 20, Some(keep.as_slice()))
                );
                assert_ne!(DeleteFileW(wlink.as_ptr()), 0);
            } else {
                assert_eq!(
                    sym_err, 1314,
                    "CreateSymbolicLinkW failed unexpectedly: {sym_err}"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_win_cli_prims() {
        let dir = temp_dir("win_cli_prims");
        let payload: [u8; 4] = [0xDE, 0xAD, 0xBE, 0xEF];
        unsafe {
            let long_file = cs(&dir.join(format!("{}.bin", "a".repeat(196))));
            assert_eq!(
                sts_write_file_atomic(long_file.as_ptr(), payload.as_ptr(), 4, -1),
                1
            );
            assert_eq!(read_strict(&long_file), (Some(payload.to_vec()), 0));
            assert_eq!(sts_unlink(long_file.as_ptr()), 1);

            let mut cwd_len = 0i64;
            let cwd = String::from_utf8(take_bytes(sts_getcwd(&mut cwd_len), cwd_len)).unwrap();
            assert!(cwd.len() >= 2 && cwd.as_bytes()[1] == b':');
            let drive_rel = cstr(&format!(
                "{}:sf_drive_rel_test_{}.bin",
                cwd.as_bytes()[0] as char,
                std::process::id()
            ));
            assert_eq!(
                sts_write_file_atomic(drive_rel.as_ptr(), payload.as_ptr(), 4, -1),
                1
            );
            assert_eq!(read_strict(&drive_rel), (Some(payload.to_vec()), 0));
            assert_eq!(sts_unlink(drive_rel.as_ptr()), 1);

            let (dlink, flink) = (
                dir.join("dangling_dir_link"),
                dir.join("dangling_file_link"),
            );
            if sts_symlink(
                cstr("nonexistent_dir_target").as_ptr(),
                cs(&dlink).as_ptr(),
                1,
            ) == 1
            {
                assert_eq!(sts_is_dir_symlink(cs(&dlink).as_ptr()), 1);
                let _ = std::fs::remove_dir(&dlink);
            }
            if sts_symlink(
                cstr("nonexistent_file_target").as_ptr(),
                cs(&flink).as_ptr(),
                0,
            ) == 1
            {
                assert_eq!(sts_is_dir_symlink(cs(&flink).as_ptr()), 0);
                let _ = std::fs::remove_file(&flink);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_win_atomic_write_retry() {
        let dir = temp_dir("win_atomic_retry");
        let fpath = dir.join("held.json");
        let f_c = cs(&fpath);
        let new_msg = b"new content";
        unsafe {
            assert_eq!(
                sts_write_file_atomic(f_c.as_ptr(), b"old".as_ptr(), 3, -1),
                1
            );
            let wpath = wide(fpath.to_str().unwrap());
            let h = CreateFileW(
                wpath.as_ptr(),
                0x8000_0000,
                0x3,
                null_mut(),
                3,
                0x80,
                null_mut(),
            );
            assert_ne!(h, INVALID_HANDLE_VALUE);
            let h_addr = h as usize;
            let ready = Arc::new(Barrier::new(2));
            let gate = Arc::new((Mutex::new(false), Condvar::new()));
            let (r2, g2) = (Arc::clone(&ready), Arc::clone(&gate));
            let th = std::thread::spawn(move || {
                r2.wait();
                let (m, cv) = &*g2;
                let _ = cv.wait_timeout(m.lock().unwrap(), std::time::Duration::from_millis(35));
                CloseHandle(h_addr as *mut c_void);
            });
            ready.wait();
            assert_eq!(
                sts_write_file_atomic(f_c.as_ptr(), new_msg.as_ptr(), new_msg.len() as i64, -1),
                1
            );
            th.join().unwrap();
            assert_eq!(read_strict(&f_c), (Some(new_msg.to_vec()), 0));
            for ent in std::fs::read_dir(&dir).unwrap() {
                assert!(
                    !ent.unwrap()
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".sf-tmp.")
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_win_utimes_now() {
        let dir = temp_dir("win_utimes");
        let (dir_c, f_c, miss_c) = (
            cs(&dir),
            cs(&dir.join("file.txt")),
            cs(&dir.join("missing.txt")),
        );
        unsafe {
            assert_eq!(
                sts_write_file_atomic(f_c.as_ptr(), b"utimes".as_ptr(), 6, 420),
                1
            );
            assert_eq!(sts_utimes_now(f_c.as_ptr()), 1);
            assert_eq!(sts_utimes_now(dir_c.as_ptr()), 1);
            assert_eq!(sts_utimes_now(miss_c.as_ptr()), 0);
            assert_eq!(sts_utimes_now(std::ptr::null()), 0);
            assert_eq!(sts_utimes_now(cstr("").as_ptr()), 0);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(unix)]
#[test]
fn read_dir_under_nofollow_lists_on_one_descriptor_and_refuses_a_link_on_the_way() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = temp_dir("rdn");
    std::fs::create_dir_all(root.join("skills/real")).unwrap();
    std::fs::write(root.join("skills/real/SKILL.md"), b"x").unwrap();
    std::fs::set_permissions(
        root.join("skills/real/SKILL.md"),
        std::fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    std::fs::write(root.join("skills/real/private.md"), b"x").unwrap();
    std::fs::set_permissions(
        root.join("skills/real/private.md"),
        std::fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    std::fs::create_dir_all(root.join("secret")).unwrap();
    std::fs::write(root.join("secret/hidden.md"), b"x").unwrap();
    symlink(root.join("secret"), root.join("skills/linked")).unwrap();
    symlink(
        root.join("secret/hidden.md"),
        root.join("skills/real/link.md"),
    )
    .unwrap();
    let r = cs(&root);
    let list = |rel: &str| unsafe {
        let mut n = 0i64;
        let p = sts_read_dir_under_nofollow(r.as_ptr(), cstr(rel).as_ptr(), &mut n);
        if p.is_null() {
            return None;
        }
        let mut lines: Vec<String> = String::from_utf8(take_bytes(p, n))
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        lines.sort();
        Some(lines)
    };
    let real = list("skills/real").unwrap();
    assert_eq!(real.len(), 3, "{real:?}");
    assert_eq!(real[0], "SKILL.md\tfile\t420");
    assert!(
        real[1].starts_with("link.md\tlink\t"),
        "a link entry is told as one: {real:?}"
    );
    assert_eq!(real[2], "private.md\tfile\t384");
    assert!(
        list("skills/linked").is_none(),
        "a linked directory is not listed"
    );
    assert!(list("skills/linked/").is_none());
    assert!(list("../").is_none());
    let top = list("").unwrap();
    assert!(
        top.iter().any(|l| l.starts_with("skills\tdir\t"))
            && top.iter().any(|l| l.starts_with("secret\tdir\t")),
        "{top:?}"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn read_public_under_nofollow_refuses_an_owner_only_file_that_read_under_nofollow_reads() {
    use std::os::unix::fs::PermissionsExt;
    let root = temp_dir("rpn");
    std::fs::write(root.join("shared.md"), b"shared").unwrap();
    std::fs::set_permissions(
        root.join("shared.md"),
        std::fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    std::fs::write(root.join("mine.md"), b"mine").unwrap();
    std::fs::set_permissions(root.join("mine.md"), std::fs::Permissions::from_mode(0o600)).unwrap();
    let r = cs(&root);
    unsafe {
        let (mut n, mut size) = (0i64, 0i64);
        let p = sts_read_public_under_nofollow(
            r.as_ptr(),
            cstr("shared.md").as_ptr(),
            0,
            64,
            &mut n,
            &mut size,
        );
        assert_eq!(take_bytes(p, n), b"shared");
        assert!(
            sts_read_public_under_nofollow(
                r.as_ptr(),
                cstr("mine.md").as_ptr(),
                0,
                64,
                &mut n,
                &mut size
            )
            .is_null()
        );
        let p = sts_read_under_nofollow(
            r.as_ptr(),
            cstr("mine.md").as_ptr(),
            0,
            64,
            &mut n,
            &mut size,
        );
        assert_eq!(take_bytes(p, n), b"mine", "the general read still reads it");
    }
    let _ = std::fs::remove_dir_all(&root);
}
