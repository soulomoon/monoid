//! On Windows `stillfail-rescue` is a GUI-subsystem program (`main.rs` `windows_subsystem`): a console program
//! started by the logon scheduled task (`cloud/src/install-windows.ts`) gets a console window of its own on the
//! person's desktop. A GUI program has no console, so when it was given no standard handles (the task gives none),
//! `run` appends its stdout/stderr to `<data>/rescue/rescue.log` instead, as the systemd unit and launchd plist do.
//! Handles a caller passed (a pipe from `--self-check`, a redirect) are kept.

#[cfg(windows)]
pub fn log_to_file_if_detached(data: &std::path::Path) {
    use std::os::windows::io::IntoRawHandle;

    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const STD_ERROR_HANDLE: u32 = -12i32 as u32;
    unsafe extern "system" {
        fn GetStdHandle(which: u32) -> *mut core::ffi::c_void;
        fn SetStdHandle(which: u32, handle: *mut core::ffi::c_void) -> i32;
    }
    let dir = crate::identity::rescue_dir(data);
    let _ = std::fs::create_dir_all(&dir);
    for which in [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: plain Win32 calls on this process's own standard handle slots.
        let current = unsafe { GetStdHandle(which) };
        if !current.is_null() && current as isize != -1 {
            continue;
        }
        let Ok(file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("rescue.log"))
        else {
            return;
        };
        // The handle stays open for the life of the process: std's stdout/stderr look it up on every write.
        unsafe { SetStdHandle(which, file.into_raw_handle()) };
    }
}

#[cfg(not(windows))]
pub fn log_to_file_if_detached(_data: &std::path::Path) {}
