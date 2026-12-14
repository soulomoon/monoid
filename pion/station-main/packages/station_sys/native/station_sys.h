#ifndef PION_STATION_SYS_H
#define PION_STATION_SYS_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

//   return immediately even when `sth_push_sys_bounded` is saturated (zero deadlock).
// - Each independent reader thread (e.g. Windows proc stdout and stderr each have
//   their own reader) that was already parked inside `sth_push_sys_bounded` may
//   surface at most one in-flight data frame for that closed `event_id` (in addition
//   to frames queued before `close`); callers must ignore frames for closed `event_id`s.
// - Shutdown completion condition: the sole consumer loops draining `sth_wait` until
//   both `sts_active_workers() == 0` and `sth_wait(0) == NULL`.
// - Child processes meant to stop with the station should be terminated via
//   `sts_proc_kill_handle` before `sts_proc_close`; background children intentionally
//   left alive after `close` keep only a silent reaper (no events after `closing == 1`)
//   which is excluded from `sts_active_workers()`.
// ---------------------------------------------------------------------------

// fs.watch events (pushed via sth_push_sys):
//   STS_EV_FS_CHANGE: [1][change_kind:1 (0=error, 1=rename, 2=change, 3=overflow)][name_utf8...]
//   STS_EV_FS_CLOSED: [2]
#define STS_EV_FS_CHANGE 1u
#define STS_EV_FS_CLOSED 2u
#define STS_FS_ERROR     0u
#define STS_FS_RENAME    1u
#define STS_FS_CHANGE    2u
#define STS_FS_OVERFLOW  3u

// Child process events:
//   STS_EV_PROC_STDOUT:     [10][bytes...]                          (bounded)
//   STS_EV_PROC_STDERR:     [11][bytes...]                          (bounded)
//   STS_EV_PROC_STDOUT_EOF: [12]                                    (control)
//   STS_EV_PROC_STDERR_EOF: [13]                                    (control)
//   STS_EV_PROC_EXIT:       [14][code:i32 le][sig:i32 le][sig_name] (control)
#define STS_EV_PROC_STDOUT     10u
#define STS_EV_PROC_STDERR     11u
#define STS_EV_PROC_STDOUT_EOF 12u
#define STS_EV_PROC_STDERR_EOF 13u
#define STS_EV_PROC_EXIT       14u

// Launcher control channel events (pushed via sth_push_sys):
//   STS_EV_CTRL_LINE: [20][line_utf8_without_lf...]
//   STS_EV_CTRL_EOF:  [21]
#define STS_EV_CTRL_LINE 20u
#define STS_EV_CTRL_EOF  21u

// Process signal events (pushed via sth_push_sys):
//   STS_EV_SIGNAL: [30][sig_num:i32 le][sig_name_utf8...]
#define STS_EV_SIGNAL 30u

// Spawn flags for `sts_proc_spawn`.
#define STS_PROC_NEW_PGID        (1u << 0)
#define STS_PROC_STRIP_MALLOC_SE (1u << 1)
#define STS_PROC_PIPE_STDIN      (1u << 2)
#define STS_PROC_PIPE_STDOUT     (1u << 3)
#define STS_PROC_PIPE_STDERR     (1u << 4)
#define STS_PROC_EXPLICIT_ENV    (1u << 5)

// Portable signal numbers for `sts_proc_kill` / `sts_proc_kill_handle`.
#define STS_SIG_PROBE 0
#define STS_SIG_HUP   1
#define STS_SIG_INT   2
#define STS_SIG_KILL  9
#define STS_SIG_TERM  15
#define STS_SIG_USR1  101
#define STS_SIG_USR2  102
#define STS_SIG_STOP  103
#define STS_SIG_CONT  104

// 1. Non-recursive directory or single-file fs.watch (Linux inotify, macOS FSEvents, Windows RDCW).
int64_t sts_fs_watch_open(uint64_t event_id, const char *path);
int32_t sts_fs_watch_close(int64_t handle);

// 2. Async child process manager.
int64_t sts_proc_spawn(
    uint64_t event_id,
    const char *program,
    const uint8_t *args_nul,
    int64_t args_len,
    const uint8_t *env_nul,
    int64_t env_len,
    const char *cwd,
    uint32_t flags,
    int64_t *out_pid,
    char *err_buf,
    int64_t err_cap);
int32_t sts_proc_write_stdin(int64_t handle, const uint8_t *data, int64_t len);
int32_t sts_proc_close_stdin(int64_t handle);
int32_t sts_proc_kill_handle(int64_t handle, int32_t sig, int32_t group);
int32_t sts_proc_close(int64_t handle);
int32_t sts_proc_kill(int32_t pid, int32_t sig, int32_t group);
int64_t sts_proc_start_time_ms(int32_t pid);
int64_t sts_proc_start_ticks(int32_t pid);
int32_t sts_proc_ppid(void);
void *sts_boot_id(int64_t *out_len);

// 3. Launcher control channel (Unix control fd > 4 e.g. fd 5, Windows named pipe).
// Rejects reserved fds 0..4 (stdio 0..2 and launcher listening fds 3..4).
int64_t sts_ctrl_open_fd(uint64_t event_id, int32_t fd);
int64_t sts_ctrl_open_pipe(uint64_t event_id, const char *pipe_name);
int32_t sts_ctrl_write(int64_t handle, const uint8_t *data, int64_t len);
int32_t sts_ctrl_close(int64_t handle);

// 4. Process signals (SIGTERM, SIGINT, SIGUSR1, SIGUSR2, SIGHUP on Unix; SetConsoleCtrlHandler on Windows).
int32_t sts_signal_watch(uint64_t event_id);
int32_t sts_signal_unwatch(void);

// 5. Advisory exclusive non-blocking file lock (flock / LockFileEx) + unlink helper.
// `sts_flock_try` returns handle > 0 if acquired, 0 if contended, -1 on error.
int64_t sts_flock_try(const char *path);
// `sts_flock_try_nofollow` opens with O_NOFOLLOW (and O_CREAT only when create != 0), verifies regular file:
// returns handle > 0 if acquired, 0 if contended, -2 if missing (when create == 0), -1 on symlink/error.
int64_t sts_flock_try_nofollow(const char *path, int32_t create);
int32_t sts_flock_unlock(int64_t handle);
int32_t sts_unlink(const char *path);
int32_t sts_rmdir(const char *path);
void *sts_readlink(const char *path, int64_t *out_len);
void *sts_realpath(const char *path, int64_t *out_len);
void *sts_realpath_err(const char *path, int64_t *out_len, int32_t *out_err);
void *sts_lstat(const char *path, int64_t *out_len);
void *sts_lstat_err(const char *path, int64_t *out_len, int32_t *out_err);
void *sts_stat(const char *path, int64_t *out_len);
void *sts_stat_err(const char *path, int64_t *out_len, int32_t *out_err);
int32_t sts_chmod(const char *path, int32_t mode);
int32_t sts_truncate_in_place(const char *path, int64_t size);
void *sts_read_range(const char *path, int64_t offset, int64_t len, int64_t *out_len);
void *sts_read_range_meta(
    const char *path,
    int64_t offset,
    int64_t len,
    int64_t *out_len,
    int64_t *out_total_size,
    int64_t *out_mtime_ms,
    int32_t *out_err);
int32_t sts_write_at(
    const char *path,
    int64_t offset,
    const uint8_t *data,
    int64_t len,
    int32_t create,
    int32_t has_at_least,
    int64_t at_least,
    int32_t has_truncate,
    int64_t truncate_to,
    int32_t do_sync,
    int64_t *out_size,
    int32_t *out_short);
int32_t sts_sync_file(const char *path);
int64_t sts_file_open_ro(const char *path, int64_t *out_size, int32_t *out_err);
void *sts_file_pread(int64_t handle, int64_t offset, int64_t len, int64_t *out_len, int32_t *out_err);
int32_t sts_file_close(int64_t handle);
int32_t sts_getuid(void);
int32_t sts_geteuid(void);
int32_t sts_getpgrp(void);
int32_t sts_write_file_mode(
    const char *path,
    const uint8_t *data,
    int64_t len,
    int32_t mode,
    int32_t append);
void *sts_read_dir(const char *path, int64_t *out_len);
int32_t sts_mkdir_p(const char *path);
int32_t sts_mkdir_exclusive(const char *path);
// Atomic single-directory creation with explicit POSIX mode (0700 etc.):
// returns 1 on success, -2 on EEXIST, -3 on EACCES/EPERM, -4 on ENOENT, 0 on other error.
int32_t sts_mkdir_mode(const char *path, int32_t mode);
// Create a symbolic link at `link_path` pointing to `target` (`is_dir != 0` sets directory flag on Windows).
int32_t sts_symlink(const char *target, const char *link_path, int32_t is_dir);
// Create a symbolic link or Windows directory junction with classified error code.
// kind: 0 = file symlink, 1 = dir symlink, 2 = directory junction (Windows mount point; POSIX falls back to symlink).
// Returns: 0 on success, -2 ENOENT, -3 EACCES, -7 EEXIST, -9 link refused (Windows ERROR_PRIVILEGE_NOT_HELD only), -1 other.
int32_t sts_symlink_err(const char *target, const char *link_path, int32_t kind);
// Return 1 if `path` is a Windows directory symlink / junction (reparse point + directory,
// without following the target so dangling directory symlinks return 1), 0 otherwise (always 0 on POSIX).
int32_t sts_is_dir_symlink(const char *path);
// Return current working directory (heap-allocated UTF-8, free via `sts_free`).
void *sts_getcwd(int64_t *out_len);
// Read whole regular file strictly distinguishing ENOENT (*out_err=1) vs EACCES/EPERM (*out_err=2) vs other (*out_err=3).
// Returns heap buffer (free via `sts_free`, *out_err=0) on success, or NULL on error.
void *sts_read_file_strict(const char *path, int64_t *out_len, int32_t *out_err);
// Bounded regular-file read: rejects files larger than `max_bytes` BEFORE allocation and caps the read loop
// at `max_bytes + 1` bytes (*out_err=4 on overflow, 1=ENOENT, 2=EACCES/EPERM, 3=other, 0=ok).
void *sts_read_file_strict_capped(const char *path, int64_t max_bytes, int64_t *out_len, int32_t *out_err);
// Atomic file write: short unique temp file in same parent dir (`<parent>.sf-tmp.<pid>.<16hex>`)
// + write + fsync/FlushFileBuffers + atomic rename (unlinks tmp on error).
// On POSIX: `mode < 0` opens with 0666 and respects process umask (no fchmod); `mode >= 0` enforces `mode & 0777`.
int32_t sts_write_file_atomic(const char *path, const uint8_t *data, int64_t len, int32_t mode);
int32_t sts_rename(const char *old_path, const char *new_path);
// Update a file or directory's access & modification timestamps to current wall time (1 on success, 0 on error).
int32_t sts_utimes_now(const char *path);
int32_t sts_utimes_dir_children_now(const char *dir_path);
int32_t sts_cleanup_stale_tar_extracts_dir(const char *tmp_dir, int64_t now_ms, int64_t min_age_ms);
int32_t sts_random_bytes(uint8_t *buf, int64_t len);

// 6. Process resource usage (JSON array aligned with `pids`; elements are object or null).
void *sts_process_usage(const int32_t *pids, int32_t count, int64_t *out_len);

// 7. Machine / OS info (RSS, open_fds, open_threads, now_ms, wall_ms, pid live in host_shim).
int32_t sts_os_kind(void);   // 0=darwin, 1=linux, 2=win32, 3=other
int32_t sts_arch_kind(void); // 0=arm64, 1=x64, 2=other
void *sts_hostname(int64_t *out_len);
void *sts_homedir(int64_t *out_len);
void *sts_tmpdir(int64_t *out_len);
void *sts_env_all(int64_t *out_len);
void *sts_env_get(const char *name, int64_t *out_len);
int32_t sts_is_executable(const char *path);
void *sts_disk_of(const char *path, int64_t *out_len);
// os.cpus()/totalmem()/freemem()/loadavg()/uptime() as JSON, and `parallelism` (sts_available_parallelism).
void *sts_machine_stats(int64_t *out_len);
// CPUs this process may run on (Node `os.availableParallelism()`): Linux affinity mask, else online CPUs; >= 1.
int32_t sts_available_parallelism(void);
void *sts_psi_pressure(int64_t *out_len);

// Active I/O event-publisher worker count (excludes silent child reapers; 0 when all I/O workers have exited).
int32_t sts_active_workers(void);

// Deterministic test helpers:
// - `sts_wait_detached_for_test`: wait until both I/O workers and child reapers have exited (1=done, 0=timeout).
// - `sts_bounded_push_inflight_for_test`: count of reader threads currently inside `sth_push_sys_bounded`.
int32_t sts_wait_detached_for_test(int64_t timeout_ms);
int32_t sts_bounded_push_inflight_for_test(void);

// FD-level TOCTOU-safe read/write under `root` (`openat` with `O_NOFOLLOW | O_DIRECTORY` on POSIX,
// `FILE_FLAG_OPEN_REPARSE_POINT` on Windows): rejects symlinks, non-regular files, and `..` traversal.
// The entries of the directory `rel` under `root` (`root` where `rel` is ""), as lines `name\tkind\tmode\n`, listed
// and stat'd on one descriptor opened part by part with no link (POSIX) or reparse point (Windows) followed.
void *sts_read_dir_under_nofollow(const char *root, const char *rel, int64_t *out_len);
void *sts_read_under_nofollow(
    const char *root,
    const char *rel,
    int64_t offset,
    int64_t len,
    int64_t *out_len,
    int64_t *out_size);
// `sts_read_under_nofollow` refusing an owner-only file (`st_mode & 0077 == 0`) by the opened descriptor's `fstat`.
void *sts_read_public_under_nofollow(
    const char *root,
    const char *rel,
    int64_t offset,
    int64_t len,
    int64_t *out_len,
    int64_t *out_size);
int32_t sts_write_under_nofollow(
    const char *root,
    const char *rel,
    const uint8_t *data,
    int64_t len,
    int64_t offset,
    int32_t mode,
    int32_t truncate_end);

// Dirfd-anchored exclusive create, positioned write+fsync, atomic no-replace publish, and unlink
// under `root` (`openat(O_DIRECTORY|O_NOFOLLOW)` + `O_CREAT|O_EXCL` + `linkat`/`unlinkat` on POSIX;
// `CREATE_NEW` + `MoveFileExW(..., 0)` without `MOVEFILE_REPLACE_EXISTING` on Windows).
// Returns: 0 on success, -7 on EEXIST, -5 on symlink/non-regular, -2 on ENOENT, -1 on IO error.
int32_t sts_create_excl_under_nofollow(const char *root, const char *rel, int32_t mode);
int32_t sts_write_at_under_nofollow(
    const char *root,
    const char *rel,
    const uint8_t *data,
    int64_t len,
    int64_t offset,
    int32_t sync);
int32_t sts_write_at_put_under_nofollow(
    const char *root,
    const char *rel,
    int64_t offset,
    const uint8_t *data,
    int64_t len,
    int32_t create,
    int32_t has_at_least,
    int64_t at_least,
    int32_t has_truncate,
    int64_t truncate_to,
    int32_t do_sync,
    int64_t *out_size,
    int32_t *out_short);
int32_t sts_publish_noreplace_under_nofollow(
    const char *root,
    const char *src_rel,
    const char *dst_rel);
int32_t sts_publish_replace_under_nofollow(
    const char *root,
    const char *src_rel,
    const char *dst_rel);
int32_t sts_write_atomic_under_nofollow(
    const char *root,
    const char *rel,
    const uint8_t *data,
    int64_t len,
    int32_t mode);
int32_t sts_unlink_under_nofollow(const char *root, const char *rel);
int32_t sts_rmdir_under_nofollow(const char *root, const char *rel);
int32_t sts_ensure_dir_mode_under_nofollow(const char *root, const char *rel, int32_t mode);

// Pure C11 V8 String.prototype.toLowerCase() (1:1 aligned with `jscase::lower`).
// Returns 1 on success (exact byte length written to `*out_len`), 0 on invalid args / small cap / OOM.
int32_t sts_js_lower_utf8(
    const uint8_t *in,
    size_t in_len,
    uint8_t *out,
    size_t out_cap,
    size_t *out_len);

// Idempotently register deterministic SQLite scalar function `js_lower(x)` via `sqlite3_auto_extension`.
// Implemented in `station_sqlite_ext.c`; returns 0 (SQLITE_OK) on success, non-zero SQLite rc on error.
int32_t sts_register_sqlite_js_lower(void);

// Pure user-space literal IP / `localhost` resolution for `device:` tunnel dialing
// (0 syscalls, 0 FDs, never blocks):
// Returns:
//   1  literal IP / `localhost` allowed (`out_ip` holds canonical literal IP),
//  -2  if `reject_loopback_or_unspec != 0` and literal/localhost is loopback/unspecified
//      (127.0.0.0/8, 0.0.0.0, ::1, ::, ::ffff:127.0.0.0/104, ::ffff:0.0.0.0, decimal/hex/octal IPv4),
//   0  non-literal hostname requiring async DNS,
//  -1  invalid input or buffer too small.
int32_t sts_resolve_host_for_tunnel(
    const char *host,
    int32_t reject_loopback_or_unspec,
    char *out_ip,
    size_t out_cap);

// Dirfd-anchored single-open streaming file handles (eliminates check->open parent TOCTOU):
// - `sts_open_ro_under_nofollow`: opens an existing regular file under `root` for `sts_file_pread`/`sts_file_close`.
// - `sts_create_excl_open_under_nofollow`: exclusively creates a new file under `root` (`O_CREAT|O_EXCL|O_NOFOLLOW` / `CREATE_NEW`)
//   returning a writable handle for `sts_file_pwrite` / `sts_file_rw_close`.
int64_t sts_open_ro_under_nofollow(const char *root, const char *rel, int64_t *out_size, int32_t *out_err);
int64_t sts_create_excl_open_under_nofollow(const char *root, const char *rel, int32_t mode, int32_t *out_err);
int32_t sts_file_pwrite(int64_t handle, const uint8_t *data, int64_t len, int64_t offset);
int32_t sts_file_rw_close(int64_t handle);

// Replace the current process in-place:
// - POSIX: `execv(program, argv)` preserving PID, PGID, signal mask, and inherited FDs (e.g. launcher 3/4/5).
// - Windows: `CreateProcessW` with `bInheritHandles=TRUE` inside a `KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK`
//   Job Object, waiting for exit and returning the child's exit code.
// Returns 127 on failure (never returns on successful POSIX `execv`).
int32_t sts_exec_replace(const char *program, const uint8_t *argv_nul, int64_t argv_len);

// Copy-on-write (reflink / APFS clonefile) filesystem primitives:
// - `sts_clones_at`: 1 = CoW supported, 0 = unsupported, -1 = transient error.
// - `sts_same_cloneable_volume`: 1 = same st_dev and CoW supported, 0 otherwise.
// - `sts_clone_file`: 1 = CoW cloned, 2 = fallback copy, -2 = ENOENT, -3 = EACCES/EPERM,
//   -4 = EISDIR, -5 = symlink/non-regular, -7 = EEXIST (when excl != 0), -1 = other IO error.
// - `sts_clone_file_only`: O(1) CoW reflink only (never falls back to byte copy);
//   1 = CoW cloned, -8 = unsupported/cross-volume, -7 = EEXIST, negative = other error.
// - `sts_clone_tree`: 1 = CoW tree cloned, -8 = unsupported/cross-volume, negative = other error.
int32_t sts_clones_at(const char *dir_path);
int32_t sts_same_cloneable_volume(const char *dir_a, const char *dir_b);
int32_t sts_clone_file(const char *src, const char *dst, int32_t excl);
int32_t sts_clone_file_only(const char *src, const char *dst, int32_t excl);
int32_t sts_clone_tree(const char *src_dir, const char *dst_dir);

// Worktree warm CoW helpers (implemented in client/shell):
void *sts_worktree_warm_json(const char *req_json, int64_t *out_len);
void *sts_worktree_warm_apply_json(const char *req_json, int64_t *out_len);

// Build a safe `cmd.exe /d /v:off /s /c "..."` command line for launching a Windows `.cmd`/`.bat`
// script without BatBadBut (`"`/`\r`/`\n`) injection or `%VAR%` expansion. Returns a heap-allocated
// UTF-8 string (free via `sts_free`), or NULL on unsafe input / OOM (populating `err_buf`).
char *sts_win_build_batch_cmdline(
    const char *program,
    const uint8_t *args_nul,
    int64_t args_len,
    char *err_buf,
    int64_t err_cap);

// Unlink a derived short runner Unix socket inside a verified private per-user directory
// (`lstat(short_dir)` is non-symlink dir owned by `geteuid()` with mode `0700`, and
// `lstat(sock_path)` is `S_IFSOCK`). Returns 1 if unlinked, 0 otherwise (always 0 on Windows).
int32_t sts_unlink_private_short_socket(const char *short_dir, const char *sock_path);

// Free any buffer returned by `sts_*`.
void sts_free(void *ptr);

#ifdef __cplusplus
}
#endif

#endif // PION_STATION_SYS_H
