// Minimal cross-platform C11/ObjC OS primitive ABI for `pion/updater` (`stillfail-updater`).
// Zero shell interpolation; all paths and arguments are passed strictly as typed parameters.
#ifndef STILLFAIL_UPDATER_SYS_H
#define STILLFAIL_UPDATER_SYS_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// ---- Process & runtime basics ----

int64_t up_pid(void);
int64_t up_ppid(void);
int64_t up_wall_unix(void);
int64_t up_mono_ms(void);
void up_sleep_ms(int64_t ms);
void up_exit(int32_t code);
int32_t up_write_stdout(const char *data, int64_t len);
int32_t up_write_stderr(const char *data, int64_t len);
char *up_args(int64_t *out_len);
char *up_getenv(const char *name, int64_t *out_len);
int32_t up_setenv(const char *name, const char *val);
char *up_os_name(int64_t *out_len);
char *up_os_version(int64_t *out_len);
char *up_random_hex(int32_t nbytes, int64_t *out_len);
void up_free(void *ptr);

// ---- Exclusive cross-process lock (POSIX flock / Windows Named Mutex) ----

// Returns handle > 0 on lock acquired, 0 if busy (held by another process), < 0 on I/O error.
int64_t up_lock_try(const char *lock_path);
int32_t up_lock_release(int64_t handle);

// ---- Durable filesystem primitives ----

// Returns 1 if path exists (without following final symlink if symlink_ok != 0), 0 otherwise.
int32_t up_exists(const char *path);
int32_t up_is_dir(const char *path);
int32_t up_is_exec(const char *path);
int32_t up_is_writable_dir(const char *dir_path);
int64_t up_file_size(const char *path);
int32_t up_mkdir_p(const char *path);
int32_t up_rm_rf(const char *path);
int32_t up_rename(const char *src, const char *dst);
int32_t up_rename_retry(const char *src, const char *dst, int64_t timeout_ms);
int32_t up_link_or_copy(const char *src, const char *dst);

// Return 1 if `exe_path` is currently executing/mapped by a live process, 0 if free/absent, -1 on error.
int32_t up_exe_in_use(const char *exe_path);

// Read entire file into heap buffer (caller frees via up_free). Returns NULL on error.
char *up_read_file(const char *path, int64_t *out_len);

// Write data durably via sibling tmp file + fsync/FlushFileBuffers + atomic rename + dir fsync.
// Returns 0 on success, negative errno/error code on failure.
int32_t up_write_file_atomic(const char *path, const char *data, int64_t len);

// Streaming FIPS 180-4 SHA-256 of a file (64-char lowercase hex, caller frees via up_free).
char *up_file_sha256(const char *path, int64_t *out_len);

// List immediate subdirectory names matching decimal build numbers (NUL-separated).
char *up_list_dir(const char *dir_path, int64_t *out_len);

// Persistent rotating updater log (max ~1 MiB, rotates to .1).
int32_t up_log_append(const char *log_path, const char *line, int64_t len);

// ---- Process management ----

// Returns 1 if pid is alive, 0 if gone, -1 on permission/error.
int32_t up_pid_alive(int64_t pid);

// Waits up to timeout_ms for pid to exit. Returns 1 if exited, 0 if timed out.
int32_t up_wait_pid_gone(int64_t pid, int64_t timeout_ms);

// Gracefully terminate pid (SIGTERM + grace_ms + SIGKILL on POSIX; TerminateProcess on Windows), waiting until exited.
// Returns 1 if pid is confirmed gone, 0 otherwise.
int32_t up_terminate_pid(int64_t pid, int64_t grace_ms);

// Spawn a child process (no shell). argv_nul is NUL-separated arguments (including argv[0]).
// Returns child pid > 0 on success, <= 0 on error (err_buf populated).
int64_t up_spawn_detached(
    const char *program,
    const char *argv_nul,
    int64_t argv_len,
    const char *cwd,
    char *err_buf,
    int64_t err_cap);

// Spawn a child process and wait up to timeout_ms (or forever if timeout_ms < 0).
// Writes exit code to *out_exit_code (-1 if killed/timed out). Returns 0 on clean wait, 1 on timeout, < 0 on spawn err.
int32_t up_spawn_wait(
    const char *program,
    const char *argv_nul,
    int64_t argv_len,
    const char *cwd,
    int64_t timeout_ms,
    int32_t *out_exit_code,
    char *err_buf,
    int64_t err_cap);

// ---- OS-native resumable HTTPS Range download ----

// Downloads url to dest_path (resuming dest_path.part if present, checking expected_size > 0 if given).
// Returns 0 on success, < 0 on failure (err_buf populated).
int32_t up_http_download(
    const char *url,
    const char *dest_path,
    int64_t expected_size,
    char *err_buf,
    int64_t err_cap);

// ---- macOS-specific atomic bundle & code-signing primitives (safe stubs on non-macOS) ----

// Returns 1 if path_a and path_b (or their existing parent dirs) reside on the same filesystem volume.
int32_t up_same_volume(const char *path_a, const char *path_b);

// Single-syscall atomic exchange of two paths on the same volume (macOS APFS renameatx_np RENAME_SWAP).
// Returns 0 on success, negative errno on failure (e.g. -EXDEV if cross-volume).
int32_t up_atomic_swap(const char *path_a, const char *path_b, char *err_buf, int64_t err_cap);

// Recursively remove com.apple.quarantine xattr on macOS (no-op returning 0 elsewhere).
int32_t up_strip_quarantine(const char *path);

// Resolve macOS AppTranslocation original path (returns copy of input path if not translocated / non-macOS).
char *up_resolve_translocated(const char *bundle_path, int64_t *out_len);

// Pre-swap macOS .app bundle verification:
// Checks Info.plist CFBundleIdentifier (matches target_app if non-empty), CFBundleVersion == expected_build
// (if > 0) and > prev_build, LSMinimumSystemVersion <= current macOS, CFBundleExecutable exists and is X_OK,
// and when require_signed != 0 runs SecStaticCodeCheckValidity (AllArchitectures | NestedCode | StrictValidate)
// against target_app's Designated Requirement (or self if target_app is empty).
// Returns 0 if valid, < 0 on failure with human-readable reason in err_buf.
int32_t up_mac_verify_bundle(
    const char *staged_app,
    const char *target_app,
    int64_t expected_build,
    int64_t prev_build,
    int32_t require_signed,
    char *err_buf,
    int64_t err_cap);

// Open a macOS .app bundle via NSWorkspace with explicit trial environment variables
// (STILLFAIL_UPDATER_NONCE, STILLFAIL_UPDATER_BUILD, STILLFAIL_UPDATER_STATE_DIR) and
// createsNewApplicationInstance = YES.
// Returns:
//   > 0 : launched process PID (checked in cleanly)
//     0 : launch issued, completion callback still pending past timeout_ms (caller should keep
//         waiting for health receipt by nonce and call up_mac_terminate_bundle on rollback)
//   < 0 : LaunchServices explicitly rejected the launch (err_buf populated)
int64_t up_mac_open_app(
    const char *app_path,
    const char *nonce,
    int64_t build,
    const char *state_dir,
    int64_t timeout_ms,
    char *err_buf,
    int64_t err_cap);

// Terminate any running macOS process belonging to `app_path` (both checked-in NSRunningApplication
// instances matching bundleURL/bundleId and pre-check-in processes whose executable resides inside
// `app_path/`). Returns >= 0 (number terminated) when enumeration succeeded without truncation and
// every matched process is confirmed dead; returns -1 on enumeration/allocation failure or if any
// matched process failed to exit (returns 0 on non-macOS).
int32_t up_mac_terminate_bundle(const char *app_path, int64_t grace_ms);

// Returns 1 if `pid` is alive and (on macOS) its executable path lies inside `app_path/`
// or its NSRunningApplication bundleURL matches `app_path`; returns 0 otherwise.
// On non-macOS returns up_pid_alive(pid).
int32_t up_mac_pid_in_bundle(int64_t pid, const char *app_path);

// Read integer CFBundleVersion from a macOS .app bundle's Contents/Info.plist (returns > 0 on success, -1 otherwise).
int64_t up_mac_bundle_build(const char *app_path);

// Count running processes (excluding self) whose executable path lies inside `app_path/` on macOS.
// Returns >= 0 on complete enumeration, -1 on enumeration/allocation failure (0 on non-macOS).
int32_t up_mac_bundle_running_count(const char *app_path);

#ifdef __cplusplus
}
#endif

#endif // STILLFAIL_UPDATER_SYS_H
