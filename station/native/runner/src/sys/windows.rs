//! What the runner does through the system on Windows: a named pipe only this user may open, in place of the Unix
//! socket; a job object holding the agent and what it starts, in place of its process group; no signals, so a
//! `signal` ends the agent (or its job) as Node's `process.kill` does on Windows.

use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::FileExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use windows_sys::Win32::Foundation::{
    CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_PIPE_CONNECTED, FILETIME,
    ERROR_PIPE_NOT_CONNECTED, GetHandleInformation, GetLastError, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, LocalFree, STATUS_INFO_LENGTH_MISMATCH,
    STILL_ACTIVE, SetHandleInformation,
};
use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessHandleInformation};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows_sys::Win32::Security::{GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX, ReadFile, WriteFile};
use windows_sys::Win32::System::Console::{
    COORD, ClosePseudoConsole, CreatePseudoConsole, GetStdHandle, HPCON, ResizePseudoConsole, STD_ERROR_HANDLE, STD_HANDLE, STD_INPUT_HANDLE,
    STD_OUTPUT_HANDLE, SetStdHandle,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First,
    Thread32Next,
};
use windows_sys::Win32::System::IO::{CancelIoEx, CreateIoCompletionPort, GetOverlappedResult, GetQueuedCompletionStatus, OVERLAPPED};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT, JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectAssociateCompletionPortInformation, JobObjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject,
};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, CreatePipe, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateEventW, CreateProcessW,
    DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, GetExitCodeProcess, GetProcessTimes, INFINITE,
    InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess, OpenProcessToken, OpenThread, PROCESS_INFORMATION,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SUSPEND_RESUME, PROCESS_VM_READ, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
    QueryFullProcessImageNameW, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW, THREAD_SUSPEND_RESUME, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject,
};

use super::Signal;
use crate::job_memory;
use crate::shim::{self, Named, Runs};

/// The exit code of an agent this runner ended (what a signal's death is elsewhere).
const ENDED: u32 = 1;
const PIPE_BUFFER: u32 = 64 * 1024;
/// winnt.h's: a job's last process has ended (windows-sys has it under SystemServices, a feature of its own).
const JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO: u32 = 4;

/// A named pipe, not a file: `\\.\pipe\stillfail-runner-<the directory, hashed>-<id>`, so that two data directories'
/// runners of the same id are apart. It is not looked at as a file (opening it, even to see it is there, connects).
pub fn socket_path(dir: &Path, id: &str) -> Result<PathBuf, String> {
    // FNV-1a over the directory as Windows compares paths (case aside).
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for unit in dir.as_os_str().to_string_lossy().to_lowercase().encode_utf16() {
        for byte in unit.to_le_bytes() {
            hash = (hash ^ byte as u64).wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    Ok(PathBuf::from(format!(r"\\.\pipe\stillfail-runner-{hash:016x}-{id}")))
}

/// A pipe goes when its last handle closes: nothing to remove.
pub fn remove_socket(_sock: &Path) {}

/// Lets go of what the starter handed down besides stdio. Windows passes a child every inheritable handle of its
/// parent's (Node's own stdio among them, whatever it is told to pass), where Unix closes them on exec: kept, a
/// runner would hold the station's stdout open as long as it lives, so whoever reads that never sees its end.
pub fn leave_session() {
    let std: Vec<HANDLE> = STD.iter().map(|&which| unsafe { GetStdHandle(which) }).collect();
    for handle in own_handles() {
        let mut flags = 0;
        // SAFETY: a handle of this process's, closed only when it was inherited and is none of its stdio.
        unsafe {
            if !std.contains(&handle) && GetHandleInformation(handle, &mut flags) != 0 && flags & HANDLE_FLAG_INHERIT != 0 {
                CloseHandle(handle);
            }
        }
    }
}

/// This process's handles, as the system lists them (Windows 8 on).
fn own_handles() -> Vec<HANDLE> {
    #[repr(C)]
    struct Entry {
        handle: HANDLE,
        handle_count: usize,
        pointer_count: usize,
        granted_access: u32,
        object_type_index: u32,
        attributes: u32,
        reserved: u32,
    }
    #[repr(C)]
    struct Snapshot {
        count: usize,
        reserved: usize,
    }
    let mut buf = vec![0usize; 4096];
    loop {
        let mut len = 0;
        let size = (buf.len() * size_of::<usize>()) as u32;
        // SAFETY: the buffer is as long as said; what is read from it is within what the call filled.
        let status = unsafe { NtQueryInformationProcess(GetCurrentProcess(), ProcessHandleInformation, buf.as_mut_ptr().cast(), size, &mut len) };
        if status == STATUS_INFO_LENGTH_MISMATCH && (len as usize) > buf.len() * size_of::<usize>() {
            buf = vec![0usize; (len as usize).div_ceil(size_of::<usize>()) + 64];
            continue;
        }
        if status < 0 {
            return Vec::new();
        }
        unsafe {
            let head = &*(buf.as_ptr() as *const Snapshot);
            let entries = std::slice::from_raw_parts((buf.as_ptr() as *const Snapshot).add(1) as *const Entry, head.count);
            return entries.iter().map(|e| e.handle).collect();
        }
    }
}

pub fn ready() {}

/// Gives back the disk under part of a file: not on Windows (its files would need to be sparse); kept whole.
pub fn punch(_path: &Path, _at: u64, _len: u64) -> io::Result<()> {
    Ok(())
}

pub fn create_dir(dir: &Path) -> io::Result<()> {
    // Under the station's data directory, whose ACL (the user's profile's) it inherits.
    fs::create_dir_all(dir)
}

pub fn create_file(options: &mut OpenOptions) -> &mut OpenOptions {
    options
}

pub fn write_all_at(file: &File, mut buf: &[u8], mut at: u64) -> io::Result<()> {
    while !buf.is_empty() {
        match file.seek_write(buf, at) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => {
                buf = &buf[n..];
                at += n as u64;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub fn read_exact_at(file: &File, mut buf: &mut [u8], mut at: u64) -> io::Result<()> {
    while !buf.is_empty() {
        match file.seek_read(buf, at) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => {
                buf = &mut buf[n..];
                at += n as u64;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub fn alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    // SAFETY: a handle of ours, closed after.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        // Gone, or not ours to look at (a system service given its pid): no runner of this user's.
        if process.is_null() {
            return false;
        }
        let mut code = 0;
        let ok = GetExitCodeProcess(process, &mut code) != 0;
        CloseHandle(process);
        ok && code == STILL_ACTIVE as u32
    }
}

/// When a process started, in ms since the epoch, if that can be told.
pub fn started_ms(pid: i32) -> Option<u64> {
    /// A FILETIME's 1601 to the epoch's 1970.
    const EPOCH_MS: u64 = 11_644_473_600_000;
    // SAFETY: a handle of ours, closed after; the times are written to these locals.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if process.is_null() {
            return None;
        }
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 4];
        let ok = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        CloseHandle(process);
        let hundred_ns = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        ok.then(|| (hundred_ns / 10_000).saturating_sub(EPOCH_MS))
    }
}

const STD: [STD_HANDLE; 3] = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE];

/// The starter's stdio is not to be inherited by the agent: Windows passes every inheritable handle on, and the
/// starter reads the runner's stdout to its end, which would then be the agent's.
fn keep_stdio() {
    for which in STD {
        // SAFETY: flags on our own standard handles.
        unsafe {
            let handle = GetStdHandle(which);
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

pub fn detach_stdio() {
    let null = OpenOptions::new().read(true).write(true).open("NUL").ok().map(|f| f.into_raw_handle_leaked());
    for which in STD {
        // SAFETY: the standard handles are ours; each is replaced (by NUL) before the old one is closed.
        unsafe {
            let old = GetStdHandle(which);
            SetStdHandle(which, null.unwrap_or(null_mut()));
            if !old.is_null() && old != INVALID_HANDLE_VALUE && Some(old) != null {
                CloseHandle(old);
            }
        }
    }
}

trait Leak {
    fn into_raw_handle_leaked(self) -> HANDLE;
}

impl Leak for File {
    fn into_raw_handle_leaked(self) -> HANDLE {
        use std::os::windows::io::IntoRawHandle;
        self.into_raw_handle() as HANDLE
    }
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(Some(0)).collect()
}

fn last_error(what: &str) -> String {
    format!("{what}: {}", io::Error::last_os_error())
}

/// A security descriptor letting this user alone (not other users, not the network) open the pipe.
struct Security {
    descriptor: PSECURITY_DESCRIPTOR,
}

// SAFETY: the descriptor is read only, by CreateNamedPipeW.
unsafe impl Send for Security {}
unsafe impl Sync for Security {}

impl Security {
    fn this_user() -> Result<Security, String> {
        // SAFETY: the token and the buffers are ours; what Windows allocates is freed with LocalFree.
        unsafe {
            let mut token = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(last_error("OpenProcessToken"));
            }
            let token = OwnedHandle::from_raw_handle(token as RawHandle);
            let mut size = 0;
            GetTokenInformation(token.as_raw_handle() as HANDLE, TokenUser, null_mut(), 0, &mut size);
            let mut buf = vec![0u64; (size as usize).div_ceil(8)];
            if GetTokenInformation(token.as_raw_handle() as HANDLE, TokenUser, buf.as_mut_ptr().cast(), size, &mut size) == 0 {
                return Err(last_error("GetTokenInformation"));
            }
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut sid = null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut sid) == 0 {
                return Err(last_error("ConvertSidToStringSidW"));
            }
            let len = (0..).take_while(|&i| *sid.add(i) != 0).count();
            let sid_text = String::from_utf16_lossy(std::slice::from_raw_parts(sid, len));
            LocalFree(sid.cast());
            // Protected (no inherited entries); all access to the user, nothing to anyone else.
            let sddl = wide(OsStr::new(&format!("D:P(A;;GA;;;{sid_text})")));
            let mut descriptor = null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, null_mut()) == 0 {
                return Err(last_error("ConvertStringSecurityDescriptorToSecurityDescriptorW"));
            }
            Ok(Security { descriptor })
        }
    }
}

pub struct Listener {
    name: Vec<u16>,
    security: Security,
    /// The instance the next station connects to: there is always one, so the pipe is never found missing.
    next: Mutex<Option<Pipe>>,
}

impl Listener {
    pub fn bind(sock: &Path) -> Result<Listener, String> {
        let listener = Listener { name: wide(sock.as_os_str()), security: Security::this_user()?, next: Mutex::new(None) };
        // The first instance: no other process may have the name already.
        let first = listener.instance(true).map_err(|e| format!("cannot listen on {}: {e}", sock.display()))?;
        *listener.next.lock().unwrap() = Some(first);
        Ok(listener)
    }

    fn instance(&self, first: bool) -> io::Result<Pipe> {
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.security.descriptor,
            bInheritHandle: 0,
        };
        let open = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
        let mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
        // SAFETY: a name and attributes that live through the call.
        let handle = unsafe { CreateNamedPipeW(self.name.as_ptr(), open, mode, PIPE_UNLIMITED_INSTANCES, PIPE_BUFFER, PIPE_BUFFER, 0, &attributes) };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: just made, ours alone.
        Ok(Pipe(Arc::new(unsafe { OwnedHandle::from_raw_handle(handle as RawHandle) })))
    }

    pub fn accept(&self) -> io::Result<Conn> {
        let pipe = match self.next.lock().unwrap().take() {
            Some(pipe) => pipe,
            None => self.instance(false)?,
        };
        let connected = pipe.connect();
        // The next instance before this one is handed on: a station connecting meanwhile waits (busy), not fails.
        *self.next.lock().unwrap() = self.instance(false).ok();
        connected?;
        Ok(Conn(pipe))
    }
}

impl Drop for Security {
    fn drop(&mut self) {
        // SAFETY: allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe { LocalFree(self.descriptor) };
    }
}

/// One instance of the pipe, opened for overlapped I/O: a read waiting on it does not hold up a write (synchronous
/// I/O on one handle is done one at a time).
#[derive(Clone)]
struct Pipe(Arc<OwnedHandle>);

impl Pipe {
    fn raw(&self) -> HANDLE {
        self.0.as_raw_handle() as HANDLE
    }

    fn connect(&self) -> io::Result<()> {
        overlapped(self.raw(), |h, o| unsafe { ConnectNamedPipe(h, o) }, |e| e == ERROR_PIPE_CONNECTED).map(|_| ())
    }
}

/// Runs one overlapped operation on `handle` to its end: `start` begins it (non-zero: done at once); an error that
/// `done` accepts means it is done anyway. The bytes it moved.
fn overlapped(handle: HANDLE, start: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32, done: impl Fn(u32) -> bool) -> io::Result<usize> {
    // SAFETY: the event and the OVERLAPPED live until the operation has ended (GetOverlappedResult waits for it).
    unsafe {
        let event = CreateEventW(null(), 1, 0, null());
        if event.is_null() {
            return Err(io::Error::last_os_error());
        }
        let event = OwnedHandle::from_raw_handle(event as RawHandle);
        let mut o: OVERLAPPED = std::mem::zeroed();
        o.hEvent = event.as_raw_handle() as HANDLE;
        if start(handle, &mut o) == 0 {
            let error = GetLastError();
            if done(error) {
                return Ok(0);
            }
            if error != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(error as i32));
            }
        }
        let mut n = 0;
        if GetOverlappedResult(handle, &o, &mut n, 1) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(n as usize)
    }
}

pub struct Conn(Pipe);

impl Conn {
    pub fn try_clone(&self) -> io::Result<Conn> {
        Ok(Conn(self.0.clone()))
    }

    /// Ends it both ways: what waits on it fails, the station sees it closed.
    pub fn shutdown(&self) {
        // SAFETY: on our own handle.
        unsafe {
            CancelIoEx(self.0.raw(), null());
            DisconnectNamedPipe(self.0.raw());
        }
    }

    fn io(&self, start: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32) -> io::Result<usize> {
        overlapped(self.0.raw(), start, |_| false)
    }
}

/// The pipe's end, as a socket's: the station gone, or this end disconnected.
fn ended(e: &io::Error) -> bool {
    matches!(e.raw_os_error().map(|c| c as u32), Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA))
}

impl Read for Conn {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let len = buf.len().min(u32::MAX as usize) as u32;
        // SAFETY: the buffer outlives the operation (`io` waits for its end).
        match self.io(|h, o| unsafe { ReadFile(h, buf.as_mut_ptr(), len, null_mut(), o) }) {
            Err(e) if ended(&e) => Ok(0),
            other => other,
        }
    }
}

impl Write for Conn {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let len = buf.len().min(u32::MAX as usize) as u32;
        // SAFETY: as in read.
        match self.io(|h, o| unsafe { WriteFile(h, buf.as_ptr(), len, null_mut(), o) }) {
            Err(e) if ended(&e) => Err(io::ErrorKind::BrokenPipe.into()),
            other => other,
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub type Proc = Option<Child>;

struct Hpcon(HPCON);

// SAFETY: HPCON is an opaque ConPTY handle synchronized behind PtyMaster's Mutex.
unsafe impl Send for Hpcon {}

impl Drop for Hpcon {
    fn drop(&mut self) {
        // SAFETY: ours alone, closed once.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

/// The runner's ConPTY handle, resized while the program runs and closed when it exits so `conhost.exe` drains and
/// closes the output pipe immediately.
pub struct PtyMaster(Mutex<Option<Hpcon>>);

impl PtyMaster {
    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let Some(hpcon) = guard.as_ref() else {
            return Ok(());
        };
        let size = COORD {
            X: cols.max(1).min(i16::MAX as u16) as i16,
            Y: rows.max(1).min(i16::MAX as u16) as i16,
        };
        // SAFETY: a live HPCON we own.
        let hr = unsafe { ResizePseudoConsole(hpcon.0, size) };
        if hr != 0 {
            return Err(io::Error::from_raw_os_error(hr));
        }
        Ok(())
    }

    pub fn close_on_exit(&self) {
        let hpcon = self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
        drop(hpcon);
    }
}

/// The agent, and the job that holds it and whatever it starts (its group).
pub struct Agent {
    pid: i32,
    process: OwnedHandle,
    job: OwnedHandle,
    /// The signal it was ended by, as `signal_name` says: 0 while it was not.
    ended_by: AtomicU8,
}

/// Starts the agent in a job of its own, without a console window, its stdio piped to the runner.
pub fn spawn(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
) -> io::Result<(Proc, Agent, Option<Box<dyn Write + Send>>, Box<dyn Read + Send>, Box<dyn Read + Send>)> {
    keep_stdio();
    let job = new_job()?;
    // An agent's own commands (its shell's) fenced as a job's are: most heavy work an agent does runs there.
    limit_job(&job, 0)?;
    let (mut child, process) = start_in_job(&job, program, args, cwd, true)?;
    let pid = child.id() as i32;
    let stdin = child.stdin.take().map(|s| Box::new(s) as Box<dyn Write + Send>);
    let stdout = Box::new(child.stdout.take().unwrap()) as Box<dyn Read + Send>;
    let stderr = Box::new(child.stderr.take().unwrap()) as Box<dyn Read + Send>;
    let agent = Agent { pid, process, job, ended_by: AtomicU8::new(0) };
    Ok((Some(child), agent, stdin, stdout, stderr))
}

/// Starts a terminal's program attached to a Windows ConPTY of `cols` × `rows`, inside its own job object.
pub fn spawn_pty(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    cols: u16,
    rows: u16,
) -> io::Result<(Proc, Agent, Box<dyn Write + Send>, Box<dyn Read + Send>, PtyMaster)> {
    keep_stdio();
    let job = new_job()?;
    // A terminal's commands fenced as a job's are (the Pion station's terminals: host_connects' connects_sys.c).
    limit_job(&job, 0)?;

    let (mut in_read, mut in_write) = (null_mut(), null_mut());
    // SAFETY: non-inheritable anonymous pipes (`lpPipeAttributes` is null).
    if unsafe { CreatePipe(&mut in_read, &mut in_write, null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let (mut out_read, mut out_write) = (null_mut(), null_mut());
    if unsafe { CreatePipe(&mut out_read, &mut out_write, null(), 0) } == 0 {
        unsafe {
            CloseHandle(in_read);
            CloseHandle(in_write);
        }
        return Err(io::Error::last_os_error());
    }
    // Wrap the runner's ends immediately so any early error closes them cleanly.
    let writer = unsafe { File::from(OwnedHandle::from_raw_handle(in_write as RawHandle)) };
    let reader = unsafe { File::from(OwnedHandle::from_raw_handle(out_read as RawHandle)) };

    let size = COORD {
        X: cols.max(1).min(i16::MAX as u16) as i16,
        Y: rows.max(1).min(i16::MAX as u16) as i16,
    };
    let mut hpcon: HPCON = unsafe { std::mem::zeroed() };
    // SAFETY: valid pipe handles; ConPTY duplicates `in_read` and `out_write`, so we close our copies right after.
    let hr = unsafe { CreatePseudoConsole(size, in_read, out_write, 0, &mut hpcon) };
    unsafe {
        CloseHandle(in_read);
        CloseHandle(out_write);
    }
    if hr != 0 {
        return Err(io::Error::from_raw_os_error(hr));
    }
    let master = PtyMaster(Mutex::new(Some(Hpcon(hpcon))));

    let resolved = resolve(program);
    let (exe, before) = unshim(&resolved).unwrap_or((resolved, Vec::new()));
    let cmd_str = if exe.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat")) {
        let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into());
        let inner = shim::command_line(
            &exe.to_string_lossy(),
            before.iter().map(String::as_str).chain(args.iter().map(String::as_str)),
        );
        format!("{} /d /s /c \"{inner}\"", {
            let mut q = String::new();
            shim::quote_arg(&comspec, &mut q);
            q
        })
    } else {
        shim::command_line(
            &exe.to_string_lossy(),
            before.iter().map(String::as_str).chain(args.iter().map(String::as_str)),
        )
    };

    let env_block = build_pty_env();
    let cwd_wide: Option<Vec<u16>> = cwd.map(|p| p.as_os_str().encode_wide().chain(std::iter::once(0)).collect());

    let mut attr_size: usize = 0;
    unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut attr_size) };
    let mut attr_buf = vec![0u64; attr_size.div_ceil(8).max(1)];
    let attr_list: LPPROC_THREAD_ATTRIBUTE_LIST = attr_buf.as_mut_ptr().cast();
    // SAFETY: buffer is sized and 8-byte aligned for `InitializeProcThreadAttributeList`.
    if unsafe { InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_size) } == 0 {
        return Err(io::Error::last_os_error());
    }
    struct AttrGuard(LPPROC_THREAD_ATTRIBUTE_LIST);
    impl Drop for AttrGuard {
        fn drop(&mut self) {
            unsafe { DeleteProcThreadAttributeList(self.0) };
        }
    }
    let _attr_guard = AttrGuard(attr_list);

    // SAFETY: `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE` expects the `HPCON` value itself cast to `LPCVOID`, not `&hpcon`.
    if unsafe {
        UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            hpcon as *const std::ffi::c_void,
            size_of::<HPCON>(),
            null_mut(),
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }

    let try_create = |breakaway: bool| -> io::Result<PROCESS_INFORMATION> {
        let mut cmd_wide: Vec<u16> = OsStr::new(&cmd_str).encode_wide().chain(std::iter::once(0)).collect();
        let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        si.lpAttributeList = attr_list;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // Its standard handles the pseudo-console's: said invalid, else a program started from a runner whose own are
        // pipes (`--relay-pty`'s) is handed those, writes past the console and finds it is on no terminal (as WezTerm's
        // portable-pty). Do NOT pass CREATE_NO_WINDOW with PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE.
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
        si.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
        si.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
        let flags = EXTENDED_STARTUPINFO_PRESENT
            | CREATE_UNICODE_ENVIRONMENT
            | CREATE_NEW_PROCESS_GROUP
            | CREATE_SUSPENDED
            | if breakaway { CREATE_BREAKAWAY_FROM_JOB } else { 0 };
        let ok = unsafe {
            CreateProcessW(
                null(),
                cmd_wide.as_mut_ptr(),
                null(),
                null(),
                0,
                flags,
                env_block.as_ptr().cast(),
                cwd_wide.as_ref().map_or(null(), |v| v.as_ptr()),
                (&raw const si).cast(),
                &mut pi,
            )
        };
        if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(pi)
        }
    };

    let pi = match try_create(true) {
        Err(e) if e.raw_os_error() == Some(windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED as i32) => try_create(false)?,
        other => other?,
    };
    let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess as RawHandle) };
    let thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread as RawHandle) };
    let pid = pi.dwProcessId as i32;
    let assigned = (|| {
        if unsafe { AssignProcessToJobObject(job.as_raw_handle() as HANDLE, process.as_raw_handle() as HANDLE) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { ResumeThread(thread.as_raw_handle() as HANDLE) } == u32::MAX {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    })();
    drop(thread);
    if let Err(e) = assigned {
        unsafe { TerminateProcess(process.as_raw_handle() as HANDLE, ENDED) };
        return Err(e);
    }
    let agent = Agent { pid, process, job, ended_by: AtomicU8::new(0) };
    Ok((None, agent, Box::new(writer), Box::new(reader), master))
}

fn build_pty_env() -> Vec<u16> {
    let mut vars: Vec<(std::ffi::OsString, std::ffi::OsString)> = std::env::vars_os()
        .filter(|(k, _)| {
            let ks = k.to_string_lossy();
            !ks.eq_ignore_ascii_case("TERM") && !ks.eq_ignore_ascii_case("COLORTERM")
        })
        .collect();
    vars.push(("TERM".into(), "xterm-256color".into()));
    vars.push(("COLORTERM".into(), "truecolor".into()));
    vars.sort_by(|(a, _), (b, _)| a.to_string_lossy().to_uppercase().cmp(&b.to_string_lossy().to_uppercase()));
    let mut block = Vec::new();
    for (k, v) in vars {
        if k.is_empty() {
            continue;
        }
        block.extend(k.encode_wide());
        block.push(b'=' as u16);
        block.extend(v.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

fn new_job() -> io::Result<OwnedHandle> {
    // SAFETY: a job of ours.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: just made, ours alone.
    Ok(unsafe { OwnedHandle::from_raw_handle(job as RawHandle) })
}

/// Sets `job`'s limits to `flags` and the memory fence (job_memory.rs), on what the machine has. Where the fence is
/// refused (an older system, a job holding this one that will not have it) it is said on stderr and the job runs on
/// `flags` alone: a job is never kept from starting for its fence.
fn limit_job(job: &OwnedHandle, flags: JOB_OBJECT_LIMIT) -> io::Result<()> {
    let set = |flags: JOB_OBJECT_LIMIT, memory: usize| -> io::Result<()> {
        // SAFETY: our own job; the structure lives through the call.
        unsafe {
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = flags;
            limits.JobMemoryLimit = memory;
            let raw = job.as_raw_handle() as HANDLE;
            if SetInformationJobObject(raw, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size_of_val(&limits) as u32) == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    };
    let env = std::env::var(job_memory::ENV).ok();
    if let Some(bytes) = job_memory::limit(physical_memory(), env.as_deref()) {
        match set(flags | JOB_OBJECT_LIMIT_JOB_MEMORY, usize::try_from(bytes).unwrap_or(usize::MAX)) {
            Ok(()) => return Ok(()),
            Err(e) => eprintln!("stillfail-runner: the job's memory is not limited ({e}); it runs without the limit"),
        }
    }
    if flags == 0 { Ok(()) } else { set(flags, 0) }
}

/// The machine's physical memory in bytes; 0 when the system does not say.
fn physical_memory() -> u64 {
    // SAFETY: a structure of ours, its length set as the API wants.
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) == 0 { 0 } else { status.ullTotalPhys }
    }
}

/// `stillfail-runner --ps`: every process the system lists, as one JSON array on stdout (`[{"pid","ppid","bytes",
/// "command"}]`), for the station's watch over memory (platform/windows.ts `processTable`): `bytes` what it has
/// committed (its private bytes, which is what runs out on Windows), its working set where that is not told, 0 for a
/// process this user may not look into; `command` its executable's path, or its name where that is not told.
pub fn print_processes() -> i32 {
    let mut found = Vec::new();
    // SAFETY: a snapshot and process handles of ours, closed after; the structures' sizes set as the API wants.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            eprintln!("stillfail-runner: the processes cannot be listed: {}", io::Error::last_os_error());
            return 1;
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot as RawHandle);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut path = vec![0u16; 32768];
        let mut more = Process32FirstW(snapshot.as_raw_handle() as HANDLE, &mut entry) != 0;
        while more {
            let name_len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            let mut command = String::from_utf16_lossy(&entry.szExeFile[..name_len]);
            let mut bytes = 0u64;
            let pid = entry.th32ProcessID;
            // (pid 0, the idle process, is never opened)
            let mut process = if pid == 0 { null_mut() } else { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid) };
            if process.is_null() && pid != 0 {
                process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            }
            if !process.is_null() {
                let mut counters: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
                counters.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
                let told = GetProcessMemoryInfo(process, (&raw mut counters).cast::<PROCESS_MEMORY_COUNTERS>(), counters.cb) != 0;
                if told {
                    bytes = if counters.PrivateUsage > 0 { counters.PrivateUsage } else { counters.WorkingSetSize } as u64;
                }
                let mut len = path.len() as u32;
                if QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, path.as_mut_ptr(), &mut len) != 0 && len > 0 {
                    command = String::from_utf16_lossy(&path[..len as usize]);
                }
                CloseHandle(process);
            }
            found.push(json!({ "pid": pid, "ppid": entry.th32ParentProcessID, "bytes": bytes, "command": command }));
            more = Process32NextW(snapshot.as_raw_handle() as HANDLE, &mut entry) != 0;
        }
    }
    let mut stdout = io::stdout().lock();
    match writeln!(stdout, "{}", Value::Array(found)).and_then(|_| stdout.flush()) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

/// `stillfail-runner --suspend <pid>…` / `--resume <pid>…`: every thread of each process held, or let go on, at once
/// (ntdll's NtSuspendProcess, NtResumeProcess), as SIGSTOP and SIGCONT do elsewhere (jobs/memory.ts pausing a command
/// under memory pressure: a unit's processes in one call). Each suspend counts: a process suspended twice goes on after
/// two resumes. Every pid is tried, one failing or not there said on stderr; 1 when any failed. Never this process or
/// pid 0.
pub fn suspend(pids: &[u32], suspend: bool) -> i32 {
    let name: &[u8] = if suspend { b"NtSuspendProcess\0" } else { b"NtResumeProcess\0" };
    let ntdll = wide(OsStr::new("ntdll.dll"));
    // SAFETY: ntdll is in every process; the function found has the signature ntdll gives it; the handles are ours.
    unsafe {
        let module = GetModuleHandleW(ntdll.as_ptr());
        let Some(found) = (if module.is_null() { None } else { GetProcAddress(module, name.as_ptr()) }) else {
            eprintln!("stillfail-runner: ntdll has no {}", String::from_utf8_lossy(&name[..name.len() - 1]));
            return 1;
        };
        let call: unsafe extern "system" fn(HANDLE) -> i32 = std::mem::transmute(found);
        let mut failed = false;
        for &pid in pids {
            if pid == 0 || pid == std::process::id() {
                eprintln!("stillfail-runner: process {pid} is not one to suspend or resume");
                failed = true;
                continue;
            }
            let process = OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid);
            if process.is_null() {
                eprintln!("stillfail-runner: cannot open process {pid}: {}", io::Error::last_os_error());
                failed = true;
                continue;
            }
            let status = call(process);
            CloseHandle(process);
            if status < 0 {
                eprintln!("stillfail-runner: process {pid} not {}: NTSTATUS {status:#x}", if suspend { "suspended" } else { "resumed" });
                failed = true;
            }
        }
        i32::from(failed)
    }
}

/// Starts `program` in `job`: suspended, and resumed once in it, so nothing it starts escapes it. Its stdio piped, or
/// this process's (inherited). With its handle, which stays good (its pid not reused) while kept.
fn start_in_job(job: &OwnedHandle, program: &str, args: &[String], cwd: Option<&Path>, piped: bool) -> io::Result<(Child, OwnedHandle)> {
    let program = resolve(program);
    let (program, before) = unshim(&program).unwrap_or((program, Vec::new()));
    let command = |breakaway: bool| {
        let mut command = Command::new(&program);
        command.args(&before).args(args);
        if piped {
            command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        }
        let flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED | if breakaway { CREATE_BREAKAWAY_FROM_JOB } else { 0 };
        command.creation_flags(flags);
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        command
    };
    // Out of whatever job holds the runner (a terminal's, say) when that job lets it; in it, as nested, when not.
    let mut child = match command(true).spawn() {
        Err(e) if e.raw_os_error() == Some(windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED as i32) => command(false).spawn()?,
        other => other?,
    };
    let pid = child.id();
    let mut process = null_mut();
    // SAFETY: duplicating the child's handle, which `child` keeps open meanwhile.
    let duplicated = unsafe {
        DuplicateHandle(GetCurrentProcess(), child.as_raw_handle() as HANDLE, GetCurrentProcess(), &mut process, 0, 0, DUPLICATE_SAME_ACCESS)
    };
    let started = (|| {
        if duplicated == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: on the suspended child's handle.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle() as HANDLE, child.as_raw_handle() as HANDLE) } == 0 {
            return Err(io::Error::last_os_error());
        }
        resume(pid)
    })();
    if let Err(e) = started {
        let _ = child.kill();
        let _ = child.wait();
        if duplicated != 0 {
            // SAFETY: ours.
            unsafe { CloseHandle(process) };
        }
        return Err(e);
    }
    // SAFETY: duplicated above, ours alone.
    Ok((child, unsafe { OwnedHandle::from_raw_handle(process as RawHandle) }))
}

/// `stillfail-runner --job -- <program> <args…>`: what a process group is to the station's jobs and commands on Unix.
/// Runs the program, with this process's stdio, in a job that ends whole when this process does (killed: what ending
/// the group is), and exits with its code once nothing of the job is left (as a group lives while a member does). What
/// a shell execs is a new process with its parent gone, which no process tree finds but the job holds.
pub fn run_job(program: &str, args: &[String]) -> ! {
    leave_session();
    let fail = |e: io::Error| -> ! {
        eprintln!("stillfail-runner: cannot start {program}: {e}");
        std::process::exit(127)
    };
    let job = new_job().unwrap_or_else(|e| fail(e));
    limit_job(&job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).unwrap_or_else(|e| fail(e));
    // SAFETY: our own job and port; the structures live through the calls.
    let port = unsafe {
        let raw = job.as_raw_handle() as HANDLE;
        // Told when no process of the job is left.
        let port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, null_mut(), 0, 1);
        if port.is_null() {
            fail(io::Error::last_os_error());
        }
        let port = OwnedHandle::from_raw_handle(port as RawHandle);
        let associate = JOBOBJECT_ASSOCIATE_COMPLETION_PORT { CompletionKey: null_mut(), CompletionPort: port.as_raw_handle() as HANDLE };
        if SetInformationJobObject(raw, JobObjectAssociateCompletionPortInformation, (&raw const associate).cast(), size_of_val(&associate) as u32) == 0 {
            fail(io::Error::last_os_error());
        }
        port
    };
    let (mut child, _process) = start_in_job(&job, program, args, None, false).unwrap_or_else(|e| fail(e));
    let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
    // SAFETY: waiting on our own port for the job's messages.
    unsafe {
        loop {
            let (mut message, mut key, mut overlapped) = (0u32, 0usize, null_mut());
            if GetQueuedCompletionStatus(port.as_raw_handle() as HANDLE, &mut message, &mut key, &mut overlapped, INFINITE) == 0 {
                break;
            }
            if message == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO {
                break;
            }
        }
    }
    std::process::exit(code)
}

/// A bare name as a shell finds it on PATH, with each of PATHEXT's extensions: `codex` is `codex.cmd` when npm put it
/// there (Rust alone would look for `codex.exe`). A `.cmd` or `.bat` is then run through cmd, its arguments escaped
/// for it (or refused when they cannot be), by Rust's Command.
fn resolve(program: &str) -> PathBuf {
    let path = Path::new(program);
    if path.extension().is_some() || path.components().count() > 1 {
        return path.to_path_buf();
    }
    let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let dirs = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&dirs) {
        for ext in exts.split(';').filter(|e| !e.is_empty()) {
            let candidate = dir.join(format!("{program}{}", ext.to_lowercase()));
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    path.to_path_buf()
}

fn is_batch(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
}

/// What a `.cmd` or `.bat` shim runs, when it is one whose arguments can go around cmd (which cannot pass a newline,
/// and which Rust then refuses), as `shim::read` tells: npm's and pnpm's for a script as Node and the script (also
/// unshimming `node` when it is itself a `.cmd`/`.bat` shim); theirs for a binary (Claude Code's npm package's is
/// `claude.exe`) as the binary; one that only hands on to another `.cmd`/`.bat` (Vite+'s, `call` forwarders) as what
/// that one runs. None for anything else, which cmd runs.
pub fn unshim(path: &Path) -> Option<(PathBuf, Vec<String>)> {
    unshim_depth(path, 4)
}

fn unshim_depth(path: &Path, limit: usize) -> Option<(PathBuf, Vec<String>)> {
    let mut path = path.to_path_buf();
    for step in 0..limit {
        if !is_batch(&path) {
            return None;
        }
        let text = fs::read(&path).ok().filter(|t| t.len() < 16 * 1024)?;
        let text = String::from_utf8_lossy(&text);
        let dir = path.parent()?.to_path_buf();
        let at = |named: Named| match named {
            Named::Beside(rel) => dir.join(rel),
            Named::At(path) => PathBuf::from(path),
        };
        match shim::read(&text)? {
            Runs::Node(script) => {
                let script = at(script).to_string_lossy().into_owned();
                let beside = dir.join("node.exe");
                if beside.is_file() {
                    return Some((beside, vec![script]));
                }
                let node = resolve("node");
                let left = limit - step - 1;
                if is_batch(&node) && left > 0 {
                    if let Some((real_node, mut extra)) = unshim_depth(&node, left) {
                        extra.push(script);
                        return Some((real_node, extra));
                    }
                }
                return Some((node, vec![script]));
            }
            Runs::Program(program) => {
                let program = at(program);
                if program.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
                    return Some((program, Vec::new()));
                }
                path = program;
            }
        }
    }
    None
}

/// Resumes the threads of a process started suspended (it has the one).
fn resume(pid: u32) -> io::Result<()> {
    // SAFETY: a snapshot and thread handles of ours, closed after; the entry's size set as the API wants.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot as RawHandle);
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut resumed = 0;
        let mut more = Thread32First(snapshot.as_raw_handle() as HANDLE, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    if ResumeThread(thread) != u32::MAX {
                        resumed += 1;
                    }
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snapshot.as_raw_handle() as HANDLE, &mut entry) != 0;
        }
        if resumed == 0 {
            return Err(io::Error::other(format!("could not resume process {pid}")));
        }
        Ok(())
    }
}

const SIGNALS: [&str; 3] = ["TERM", "KILL", "INT"];

impl Agent {
    pub fn pid(&self) -> i32 {
        self.pid
    }

    pub fn abandon(&self) {
        // SAFETY: our own job.
        unsafe { TerminateJobObject(self.job.as_raw_handle() as HANDLE, ENDED) };
    }

    /// Waits for the agent to exit. The process handle kept means its pid is not reused meanwhile, so `ended` has
    /// nothing to guard here; it is called all the same, before the exit is said.
    pub fn wait(&self, proc: Proc, ended: impl FnOnce()) -> Value {
        let status = match proc {
            Some(mut child) => child.wait().ok().and_then(|s| s.code()),
            None => {
                // SAFETY: waiting on our own handle of the ConPTY child process.
                unsafe { WaitForSingleObject(self.process.as_raw_handle() as HANDLE, INFINITE) };
                None
            }
        };
        ended();
        let by = self.ended_by.load(Ordering::SeqCst);
        if by > 0 {
            return json!({"op": "exit", "code": null, "signal": SIGNALS[by as usize - 1]});
        }
        match status {
            Some(code) => json!({"op": "exit", "code": code, "signal": null}),
            None => {
                let mut code = 0;
                // SAFETY: on our handle of the exited process.
                unsafe { GetExitCodeProcess(self.process.as_raw_handle() as HANDLE, &mut code) };
                json!({"op": "exit", "code": code as i32, "signal": null})
            }
        }
    }

    /// There are no signals: any of them ends the agent, or its whole job (what it started too, the agent ended or
    /// not), as `process.kill` does on Windows.
    pub fn signal(&self, signal: Signal, group: bool, exiting: bool) -> Result<(), String> {
        let by = match signal {
            Signal::Term => 1,
            Signal::Kill => 2,
            Signal::Int => 3,
        };
        if !group && exiting {
            return Err("signal: the agent has exited".into());
        }
        if !exiting {
            let _ = self.ended_by.compare_exchange(0, by, Ordering::SeqCst, Ordering::SeqCst);
        }
        // SAFETY: our own job and process handles.
        let ok = unsafe {
            if group {
                TerminateJobObject(self.job.as_raw_handle() as HANDLE, ENDED)
            } else {
                TerminateProcess(self.process.as_raw_handle() as HANDLE, ENDED)
            }
        };
        if ok == 0 && !exiting {
            return Err(last_error("signal"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn suspend_never_takes_the_runner_itself_or_pid_0() {
        assert_eq!(super::suspend(&[std::process::id()], true), 1);
        assert_eq!(super::suspend(&[0], true), 1);
        assert_eq!(super::suspend(&[std::process::id()], false), 1);
    }
}
