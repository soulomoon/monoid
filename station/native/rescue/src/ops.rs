//! Fixed bounded RPC primitives for `stillfail/rescue/1`:
//! 1. `ping` / `diag` (zero shell spawn)
//! 2. `exec` (bounded concurrency, timeout, output cap, whole process-group kill)
//! 3. `file.stat` / `file.read` / `file.write` (bounded, atomic writes)
//! 4. `control.config_patch` / `control.kill_front` / `control.rollback` / `control.service`

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Map, Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{Semaphore, watch};

use crate::audit::now_ms;
use crate::identity::write_atomic_private;
use crate::lifecycle;
use crate::mesh::ShutdownMode;
use crate::proto::{MAX_REQ_BODY_BYTES, MAX_RESP_BODY_BYTES, RequestHead, ResponseHead};

pub const MAX_CONCURRENT_EXEC: usize = 4;
const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 60;
const MAX_EXEC_TIMEOUT_SECS: u64 = 600;
const DEFAULT_EXEC_OUTPUT_BYTES: usize = 256 * 1024;
const MAX_EXEC_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_DIAG_LOG_TAIL_BYTES: usize = 64 * 1024;

pub struct OpsContext {
    pub data_dir: PathBuf,
    pub rescue_id: String,
    pub version: &'static str,
    pub started_at: Instant,
    exec_slots: Arc<Semaphore>,
    shutdown_tx: Option<watch::Sender<ShutdownMode>>,
}

impl OpsContext {
    #[cfg(test)]
    pub fn new(data_dir: PathBuf, rescue_id: String, version: &'static str) -> Self {
        Self::with_shutdown(data_dir, rescue_id, version, None)
    }

    pub fn with_shutdown(
        data_dir: PathBuf,
        rescue_id: String,
        version: &'static str,
        shutdown_tx: Option<watch::Sender<ShutdownMode>>,
    ) -> Self {
        Self {
            data_dir,
            rescue_id,
            version,
            started_at: Instant::now(),
            exec_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_EXEC)),
            shutdown_tx,
        }
    }

    pub fn installed_version(&self) -> String {
        lifecycle::read_installed_version(&self.data_dir, self.version)
    }
}

pub struct OpOutcome {
    pub head: ResponseHead,
    pub body: Vec<u8>,
    pub summary: Option<String>,
    pub exit_code: Option<i32>,
}

impl OpOutcome {
    fn ok(result: Value, summary: Option<String>, exit_code: Option<i32>) -> Self {
        Self {
            head: ResponseHead::ok_json(result),
            body: Vec::new(),
            summary,
            exit_code,
        }
    }

    fn err(msg: impl Into<String>, summary: Option<String>) -> Self {
        Self {
            head: ResponseHead::err(msg),
            body: Vec::new(),
            summary,
            exit_code: None,
        }
    }
}

pub async fn dispatch(ctx: &OpsContext, req: RequestHead, body: Vec<u8>) -> OpOutcome {
    match req.op.as_str() {
        "ping" => OpOutcome::ok(
            json!({
                "version": ctx.version,
                "installedVersion": ctx.installed_version(),
                "rescueId": ctx.rescue_id,
                "uptimeSec": ctx.started_at.elapsed().as_secs(),
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
            }),
            None,
            None,
        ),
        "diag" => handle_diag(ctx, &req.args),
        "exec" => handle_exec(ctx, &req.args).await,
        "file.stat" => handle_file_stat(&req.args),
        "file.read" => handle_file_read(&req.args),
        "file.write" => handle_file_write(&req.args, &body),
        "control.config_patch" => handle_config_patch(ctx, &req.args),
        "control.kill_front" => handle_kill_front(ctx).await,
        "control.rollback" => handle_rollback(ctx, &req.args).await,
        "control.service" => handle_service(ctx, &req.args).await,
        "control.upgrade_rescue" => handle_upgrade_rescue(ctx, &req.args, &body),
        other => OpOutcome::err(format!("unknown op: {other}"), None),
    }
}

fn read_trimmed(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn read_json_bounded(path: &Path, max_bytes: u64) -> Option<Value> {
    let meta = fs::metadata(path).ok()?;
    if meta.len() > max_bytes {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn tail_file(path: &Path, max_bytes: usize) -> Option<String> {
    let mut f = File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let take = (len as usize).min(max_bytes);
    if len > take as u64 {
        let _ = f.seek(SeekFrom::Start(len - take as u64));
    }
    let mut buf = vec![0u8; take];
    let n = f.read(&mut buf).ok()?;
    buf.truncate(n);
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // SAFETY: signal 0 only checks process existence.
        let rc = unsafe { libc::kill(pid, 0) };
        rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        type Handle = *mut std::ffi::c_void;
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const WAIT_TIMEOUT: u32 = 0x0000_0102;
        const ERROR_ACCESS_DENIED: u32 = 5;
        unsafe extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
            fn WaitForSingleObject(handle: Handle, ms: u32) -> u32;
            fn CloseHandle(handle: Handle) -> i32;
            fn GetLastError() -> u32;
        }
        unsafe {
            let h = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
            if h.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let wr = WaitForSingleObject(h, 0);
            CloseHandle(h);
            wr == WAIT_TIMEOUT
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

fn disk_free_bytes(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c = CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(c.as_ptr(), &mut st) } == 0 {
            Some((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
        } else {
            None
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

fn handle_diag(ctx: &OpsContext, args: &Value) -> OpOutcome {
    let tail_bytes = args
        .get("tailBytes")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).min(MAX_DIAG_LOG_TAIL_BYTES))
        .unwrap_or(16 * 1024);

    let data = &ctx.data_dir;
    let station_json = read_json_bounded(&data.join("run/station.json"), 64 * 1024);
    let station_pid = station_json
        .as_ref()
        .and_then(|v| v.get("pid"))
        .and_then(Value::as_i64)
        .map(|p| p as i32);
    let front_pid = read_trimmed(&data.join("run/front.pid")).and_then(|s| s.parse::<i32>().ok());
    let install_lock_pid =
        read_trimmed(&data.join("run/install.lock/pid")).and_then(|s| s.parse::<i32>().ok());

    let mut logs = Map::new();
    for (name, rel) in [
        ("stillfail", "stillfail.log"),
        ("launcher", "launcher.log"),
        ("front", "front.log"),
        ("audit", "rescue/audit.log"),
    ] {
        if let Some(text) = tail_file(&data.join(rel), tail_bytes) {
            logs.insert(name.to_string(), Value::String(text));
        }
    }

    let loadavg = fs::read_to_string("/proc/loadavg")
        .ok()
        .map(|s| s.trim().to_string());
    let meminfo = fs::read_to_string("/proc/meminfo").ok().map(|s| {
        s.lines()
            .filter(|l| {
                l.starts_with("MemTotal:")
                    || l.starts_with("MemAvailable:")
                    || l.starts_with("SwapTotal:")
                    || l.starts_with("SwapFree:")
            })
            .collect::<Vec<_>>()
            .join("\n")
    });

    OpOutcome::ok(
        json!({
            "version": ctx.version,
            "rescueVersionFile": read_trimmed(&data.join("rescue/VERSION")),
            "rescueState": lifecycle::load_state(data),
            "rescueId": ctx.rescue_id,
            "rescuePid": std::process::id(),
            "uptimeSec": ctx.started_at.elapsed().as_secs(),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "dataDir": data.display().to_string(),
            "diskFreeBytes": disk_free_bytes(data),
            "appVersion": read_trimmed(&data.join("app/VERSION")),
            "appChannel": read_trimmed(&data.join("app/CHANNEL")),
            "appOldVersion": read_trimmed(&data.join("app.old/VERSION")),
            "stationPid": station_pid,
            "stationAlive": station_pid.map(pid_alive),
            "frontPid": front_pid,
            "frontAlive": front_pid.map(pid_alive),
            "installLockPid": install_lock_pid,
            "installLockAlive": install_lock_pid.map(pid_alive),
            "stationJson": station_json,
            "healthJson": read_json_bounded(&data.join("run/health.json"), 256 * 1024),
            "loadavg": loadavg,
            "meminfo": meminfo,
            "logs": logs,
        }),
        Some("diag".to_string()),
        None,
    )
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(mut r: R, cap: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];
    loop {
        match r.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < cap {
                    let take = n.min(cap - out.len());
                    out.extend_from_slice(&buf[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(_) => break,
        }
    }
    (out, truncated)
}

async fn kill_process_group(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    {
        if let Some(pid) = child.id() {
            let pgid = -(pid as libc::pid_t);
            // SAFETY: child was spawned into its own process group (`setpgid(0, 0)`).
            unsafe {
                libc::kill(pgid, libc::SIGTERM);
            }
            if tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .is_ok()
            {
                return;
            }
            unsafe {
                libc::kill(pgid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
}

async fn handle_exec(ctx: &OpsContext, args: &Value) -> OpOutcome {
    let Some(cmd_str) = args
        .get("cmd")
        .or_else(|| args.get("command"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return OpOutcome::err("exec requires non-empty string 'cmd' or 'command'", None);
    };
    let summary = Some(cmd_str.chars().take(160).collect::<String>());

    let Ok(_permit) = ctx.exec_slots.clone().try_acquire_owned() else {
        return OpOutcome::err(
            format!("too many concurrent exec requests (limit {MAX_CONCURRENT_EXEC})"),
            summary,
        );
    };

    let timeout_sec = args
        .get("timeoutSec")
        .and_then(Value::as_u64)
        .or_else(|| {
            args.get("timeoutMs")
                .and_then(Value::as_u64)
                .map(|ms| ms.div_ceil(1000))
        })
        .unwrap_or(DEFAULT_EXEC_TIMEOUT_SECS)
        .clamp(1, MAX_EXEC_TIMEOUT_SECS);
    let max_output = args
        .get("maxOutputBytes")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1024, MAX_EXEC_OUTPUT_BYTES))
        .unwrap_or(DEFAULT_EXEC_OUTPUT_BYTES);

    #[cfg(unix)]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg(cmd_str);
        // SAFETY: async-signal-safe setpgid(0, 0) puts the command in its own process group,
        // and clears PR_SET_THP_DISABLE so rescued commands/services do not inherit rescue's THP setting.
        unsafe {
            c.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                #[cfg(target_os = "linux")]
                {
                    const PR_SET_THP_DISABLE: libc::c_int = 41;
                    let _ = libc::prctl(PR_SET_THP_DISABLE, 0, 0, 0, 0);
                }
                Ok(())
            });
        }
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        // rescue has no console (a GUI program): without CREATE_NO_WINDOW each command would open a window.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = Command::new("cmd.exe");
        c.args(["/C", cmd_str]);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };

    if let Some(cwd) = args.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        cmd.current_dir(cwd);
    } else {
        cmd.current_dir(&ctx.data_dir);
    }
    if let Some(env_map) = args.get("env").and_then(Value::as_object) {
        for (k, v) in env_map {
            if let Some(vs) = v.as_str() {
                cmd.env(k, vs);
            }
        }
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return OpOutcome::err(format!("spawn failed: {e}"), summary),
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_task = tokio::spawn(async move {
        match stdout_pipe {
            Some(p) => read_capped(p, max_output).await,
            None => (Vec::new(), false),
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr_pipe {
            Some(p) => read_capped(p, max_output).await,
            None => (Vec::new(), false),
        }
    });

    let mut timed_out = false;
    let status = match tokio::time::timeout(Duration::from_secs(timeout_sec), child.wait()).await {
        Ok(Ok(s)) => Some(s),
        Ok(Err(e)) => return OpOutcome::err(format!("wait failed: {e}"), summary),
        Err(_) => {
            timed_out = true;
            kill_process_group(&mut child).await;
            None
        }
    };

    let (stdout_bytes, stdout_trunc) = out_task.await.unwrap_or((Vec::new(), false));
    let (stderr_bytes, stderr_trunc) = err_task.await.unwrap_or((Vec::new(), false));
    let exit_code = status.and_then(|s| s.code());

    OpOutcome::ok(
        json!({
            "exitCode": exit_code,
            "timedOut": timed_out,
            "stdout": String::from_utf8_lossy(&stdout_bytes),
            "stderr": String::from_utf8_lossy(&stderr_bytes),
            "stdoutTruncated": stdout_trunc,
            "stderrTruncated": stderr_trunc,
        }),
        summary,
        exit_code,
    )
}

fn handle_file_stat(args: &Value) -> OpOutcome {
    let Some(path_str) = args.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return OpOutcome::err("file.stat requires 'path'", None);
    };
    let summary = Some(path_str.to_string());
    match fs::symlink_metadata(path_str) {
        Ok(m) => {
            let mtime_ms = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);
            OpOutcome::ok(
                json!({
                    "exists": true,
                    "isFile": m.is_file(),
                    "isDir": m.is_dir(),
                    "isSymlink": m.file_type().is_symlink(),
                    "size": m.len(),
                    "mtimeMs": mtime_ms,
                }),
                summary,
                None,
            )
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => OpOutcome::ok(
            json!({ "exists": false }),
            summary,
            None,
        ),
        Err(e) => OpOutcome::err(format!("stat failed: {e}"), summary),
    }
}

fn handle_file_read(args: &Value) -> OpOutcome {
    let Some(path_str) = args.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return OpOutcome::err("file.read requires 'path'", None);
    };
    let summary = Some(path_str.to_string());
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let max_bytes = args
        .get("maxBytes")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).min(MAX_RESP_BODY_BYTES))
        .unwrap_or(MAX_RESP_BODY_BYTES);

    let mut file = match File::open(path_str) {
        Ok(f) => f,
        Err(e) => return OpOutcome::err(format!("open failed: {e}"), summary),
    };
    let total_size = match file.metadata() {
        Ok(m) => m.len(),
        Err(e) => return OpOutcome::err(format!("metadata failed: {e}"), summary),
    };
    if offset >= total_size {
        return OpOutcome {
            head: ResponseHead::ok_with_body(
                json!({ "size": total_size, "offset": offset, "bytes": 0, "eof": true }),
                0,
            ),
            body: Vec::new(),
            summary,
            exit_code: None,
        };
    }
    if let Err(e) = file.seek(SeekFrom::Start(offset)) {
        return OpOutcome::err(format!("seek failed: {e}"), summary);
    }
    let to_read = ((total_size - offset) as usize).min(max_bytes);
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0;
    while read_total < to_read {
        match file.read(&mut buf[read_total..]) {
            Ok(0) => break,
            Ok(n) => read_total += n,
            Err(e) => return OpOutcome::err(format!("read failed: {e}"), summary),
        }
    }
    buf.truncate(read_total);
    let eof = offset + read_total as u64 >= total_size;
    OpOutcome {
        head: ResponseHead::ok_with_body(
            json!({ "size": total_size, "offset": offset, "bytes": read_total, "eof": eof }),
            read_total,
        ),
        body: buf,
        summary,
        exit_code: None,
    }
}

fn handle_file_write(args: &Value, body: &[u8]) -> OpOutcome {
    let Some(path_str) = args.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return OpOutcome::err("file.write requires 'path'", None);
    };
    if body.len() > MAX_REQ_BODY_BYTES {
        return OpOutcome::err("body exceeds 64 MiB limit", Some(path_str.to_string()));
    }
    let summary = Some(format!("{path_str} ({} B)", body.len()));
    let path = Path::new(path_str);
    let Some(parent) = path.parent() else {
        return OpOutcome::err("path has no parent directory", summary);
    };
    if let Err(e) = fs::create_dir_all(parent) {
        return OpOutcome::err(format!("mkdir failed: {e}"), summary);
    }
    let mut rand = [0u8; 8];
    let _ = getrandom::fill(&mut rand);
    let tmp = parent.join(format!(
        ".{}.rescue-{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        hex::encode(rand)
    ));
    #[cfg(unix)]
    let mode = args.get("mode").and_then(Value::as_u64).map(|m| (m & 0o777) as u32);

    let res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        if let Some(m) = mode {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(m);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(body)?;
        f.sync_all()?;
        drop(f);
        #[cfg(unix)]
        if let Some(m) = mode {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(m));
        }
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    match res {
        Ok(()) => OpOutcome::ok(json!({ "written": body.len() }), summary, None),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            OpOutcome::err(format!("write failed: {e}"), summary)
        }
    }
}

fn handle_config_patch(ctx: &OpsContext, args: &Value) -> OpOutcome {
    let Some(patch) = args.get("patch").and_then(Value::as_object) else {
        return OpOutcome::err("control.config_patch requires object 'patch'", None);
    };
    let config_path = ctx.data_dir.join("config.json");
    let bak_path = ctx.data_dir.join("config.json.bak");
    let mut obj = if config_path.exists() {
        let raw = match fs::read_to_string(&config_path) {
            Ok(s) => s,
            Err(e) => return OpOutcome::err(format!("read config.json failed: {e}"), None),
        };
        match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Object(map)) => {
                // Only back up a valid config.json before mutating it.
                let _ = write_atomic_private(&bak_path, raw.as_bytes());
                map
            }
            _ => return OpOutcome::err("existing config.json is not a valid JSON object", None),
        }
    } else {
        Map::new()
    };

    for (k, v) in patch {
        if v.is_null() {
            obj.remove(k);
        } else {
            obj.insert(k.clone(), v.clone());
        }
    }

    let serialized = match serde_json::to_string_pretty(&Value::Object(obj.clone())) {
        Ok(s) => format!("{s}\n"),
        Err(e) => return OpOutcome::err(format!("serialize config.json failed: {e}"), None),
    };
    if let Err(e) = write_atomic_private(&config_path, serialized.as_bytes()) {
        return OpOutcome::err(format!("write config.json failed: {e}"), None);
    }
    let keys: Vec<String> = patch.keys().cloned().collect();
    OpOutcome::ok(
        json!({ "patchedKeys": keys, "config": Value::Object(obj) }),
        Some(format!("config_patch: {}", keys.join(","))),
        None,
    )
}

fn path_matches_data_subdir(candidate: &str, data_dir: &Path, subdirs: &[&str], basenames: &[&str]) -> bool {
    let cand = Path::new(candidate);
    let Some(fname) = cand.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if !basenames.iter().any(|b| *b == fname) {
        return false;
    }
    let Some(parent) = cand.parent() else {
        return false;
    };
    let mut roots = vec![data_dir.to_path_buf()];
    if let Ok(canon) = fs::canonicalize(data_dir) {
        if canon != data_dir {
            roots.push(canon);
        }
    }
    let parent_canon = fs::canonicalize(parent).ok();
    for root in &roots {
        for sub in subdirs {
            let expected = root.join(sub);
            if parent == expected {
                return true;
            }
            if let Some(pc) = &parent_canon {
                if *pc == expected {
                    return true;
                }
                if let Ok(ec) = fs::canonicalize(&expected) {
                    if *pc == ec {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn verify_front_cmdline(data_dir: &Path, exe: Option<&str>, argv: &[String]) -> Result<(), String> {
    let exe_ok = exe
        .map(|p| {
            path_matches_data_subdir(
                p,
                data_dir,
                &["app/station", "app.old/station"],
                &["stillfail-pion", "stillfail-reader"],
            )
        })
        .unwrap_or(false);
    let argv0_ok = argv
        .first()
        .map(|p| {
            path_matches_data_subdir(
                p,
                data_dir,
                &["app/station", "app.old/station"],
                &["stillfail-pion", "stillfail-reader"],
            )
        })
        .unwrap_or(false);
    let has_builder_mesh = argv
        .windows(2)
        .any(|w| w[0] == "--builder" && w[1] == "mesh");
    if !(exe_ok || argv0_ok) || !has_builder_mesh {
        return Err(format!(
            "process identity mismatch for front (exe={exe:?}, argv={argv:?})"
        ));
    }
    // If --socket is present, ensure it points to this data_dir's run/front.sock.
    if let Some(pos) = argv.iter().position(|a| a == "--socket") {
        if let Some(sock) = argv.get(pos + 1) {
            if !path_matches_data_subdir(sock, data_dir, &["run"], &["front.sock"]) {
                return Err(format!(
                    "process identity mismatch for front socket (socket={sock})"
                ));
            }
        }
    }
    Ok(())
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn verify_station_cmdline(data_dir: &Path, exe: Option<&str>, argv: &[String]) -> Result<(), String> {
    let pion_ok = exe
        .into_iter()
        .chain(argv.first().map(String::as_str))
        .any(|p| {
            path_matches_data_subdir(
                p,
                data_dir,
                &["app/station", "app.old/station", "app/bin", "app.old/bin"],
                &["stillfail-station-pion"],
            )
        });
    if pion_ok {
        return Ok(());
    }
    let is_node = exe
        .into_iter()
        .chain(argv.first().map(String::as_str))
        .any(|p| Path::new(p).file_name().and_then(|s| s.to_str()) == Some("node"));
    if is_node {
        let mut prefixes = vec![
            data_dir.join("app/station").to_string_lossy().into_owned(),
            data_dir.join("app.old/station").to_string_lossy().into_owned(),
        ];
        if let Ok(canon) = fs::canonicalize(data_dir) {
            prefixes.push(canon.join("app/station").to_string_lossy().into_owned());
            prefixes.push(canon.join("app.old/station").to_string_lossy().into_owned());
        }
        let runs_station = argv
            .iter()
            .skip(1)
            .any(|arg| prefixes.iter().any(|pre| arg.starts_with(pre)));
        if runs_station {
            return Ok(());
        }
    }
    Err(format!(
        "process identity mismatch for station (exe={exe:?}, argv={argv:?})"
    ))
}

#[cfg(target_os = "linux")]
fn read_pid_identity(pid: i32) -> Result<(Option<String>, Vec<String>), String> {
    let exe = fs::read_link(format!("/proc/{pid}/exe")).ok().map(|p| {
        let s = p.to_string_lossy();
        s.strip_suffix(" (deleted)").unwrap_or(&s).to_string()
    });
    let raw = fs::read(format!("/proc/{pid}/cmdline"))
        .map_err(|e| format!("failed to read /proc/{pid}/cmdline: {e}"))?;
    let argv: Vec<String> = raw
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect();
    if argv.is_empty() && exe.is_none() {
        return Err(format!("empty process identity for pid {pid}"));
    }
    Ok((exe, argv))
}

#[cfg(target_os = "macos")]
fn read_pid_identity(pid: i32) -> Result<(Option<String>, Vec<String>), String> {
    unsafe extern "C" {
        fn proc_pidpath(pid: libc::c_int, buffer: *mut libc::c_void, buffersize: u32) -> libc::c_int;
    }
    let mut buf = vec![0u8; 4096];
    let n = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    let exe = if n > 0 {
        let s = String::from_utf8_lossy(&buf[..n as usize]).into_owned();
        if s.is_empty() { None } else { Some(s) }
    } else {
        None
    };
    let out = std::process::Command::new("ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "args="])
        .output()
        .map_err(|e| format!("ps failed for pid {pid}: {e}"))?;
    if !out.status.success() {
        return Err(format!("ps could not inspect pid {pid}"));
    }
    let line = String::from_utf8_lossy(&out.stdout);
    let argv: Vec<String> = line.split_whitespace().map(str::to_string).collect();
    if argv.is_empty() && exe.is_none() {
        return Err(format!("empty process identity for pid {pid}"));
    }
    Ok((exe, argv))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn read_pid_identity(pid: i32) -> Result<(Option<String>, Vec<String>), String> {
    Err(format!(
        "refusing to signal pid {pid}: process identity verification unsupported on this platform"
    ))
}

async fn handle_kill_front(ctx: &OpsContext) -> OpOutcome {
    let pid_path = ctx.data_dir.join("run/front.pid");
    let Some(pid) = read_trimmed(&pid_path).and_then(|s| s.parse::<i32>().ok()) else {
        return OpOutcome::ok(json!({ "killed": false, "reason": "no front.pid" }), None, None);
    };
    if pid <= 0 || pid as u32 == std::process::id() {
        return OpOutcome::err("refusing to signal invalid or self pid", None);
    }
    if !pid_alive(pid) {
        return OpOutcome::ok(
            json!({ "killed": false, "pid": pid, "reason": "not running" }),
            Some(format!("front pid {pid} already dead")),
            None,
        );
    }
    match read_pid_identity(pid)
        .and_then(|(exe, argv)| verify_front_cmdline(&ctx.data_dir, exe.as_deref(), &argv))
    {
        Ok(()) => {}
        Err(reason) => {
            return OpOutcome::err(
                format!("refusing to kill front pid {pid}: {reason}"),
                Some(format!("refused kill_front pid {pid}: identity mismatch")),
            );
        }
    }
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && pid_alive(pid) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let mut forced = false;
        if pid_alive(pid) {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
            forced = true;
        }
        OpOutcome::ok(
            json!({ "killed": true, "pid": pid, "forced": forced }),
            Some(format!("killed front pid {pid} (forced={forced})")),
            None,
        )
    }
    #[cfg(not(unix))]
    {
        OpOutcome::err("kill_front not supported on this platform", None)
    }
}

#[cfg(target_os = "linux")]
fn resolve_linux_station_unit(data_dir: &Path) -> String {
    let unit_dir = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .map(|base| base.join("systemd").join("user"));
    let want_line = format!("Environment=STILLFAIL_DATA={}", data_dir.display());
    if let Some(dir) = unit_dir {
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with("-station.service") {
                    if let Ok(body) = fs::read_to_string(entry.path()) {
                        if body.lines().any(|l| l.trim() == want_line) {
                            return name;
                        }
                    }
                }
            }
        }
        if dir.join("stillfail-station.service").exists() {
            return "stillfail-station.service".to_string();
        }
        if dir.join("monoid-station.service").exists() {
            return "monoid-station.service".to_string();
        }
    }
    "stillfail-station.service".to_string()
}

#[cfg(target_os = "macos")]
fn resolve_macos_station_label(data_dir: &Path) -> String {
    let want = format!(
        "<key>STILLFAIL_DATA</key><string>{}</string>",
        data_dir.display()
    );
    if let Some(home) = std::env::var_os("HOME") {
        let dir = PathBuf::from(home).join("Library/LaunchAgents");
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if let Some(label) = name.strip_suffix(".plist") {
                    if label.ends_with(".station") {
                        if let Ok(body) = fs::read_to_string(entry.path()) {
                            if body.contains(&want) {
                                return label.to_string();
                            }
                        }
                    }
                }
            }
        }
    }
    "fail.still.station".to_string()
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn resolve_windows_station_task(data_dir: &Path) -> String {
    if let Some(v) = read_json_bounded(&data_dir.join("windows.json"), 64 * 1024) {
        if let Some(t) = v.get("task").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            return t.to_string();
        }
    }
    let is_monoid = data_dir
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case(".monoid"))
        .unwrap_or(false);
    if is_monoid {
        "monoid station".to_string()
    } else {
        "still.fail station".to_string()
    }
}

fn find_rollback_target(data: &Path) -> Option<PathBuf> {
    let canonical = data.join("app.old");
    if canonical.is_dir() && !canonical.join("OVERRIDE").exists() {
        return Some(canonical);
    }
    let mut best: Option<(String, PathBuf)> = None;
    let entries = fs::read_dir(data).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("app.old-") {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() || path.join("OVERRIDE").exists() {
            continue;
        }
        if best.as_ref().map(|(b, _)| name > *b).unwrap_or(true) {
            best = Some((name, path));
        }
    }
    if best.is_some() {
        return best.map(|(_, p)| p);
    }
    let before_replace = data.join("app.before-replace");
    if before_replace.is_dir() && !before_replace.join("OVERRIDE").exists() {
        return Some(before_replace);
    }
    None
}

async fn run_service_action(ctx: &OpsContext, action: &str) -> Result<Value, String> {
    if !matches!(action, "status" | "restart" | "stop" | "start") {
        return Err(format!("unsupported service action: {action}"));
    }
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let task = resolve_windows_station_task(&ctx.data_dir);
        let run_schtasks = |sub: &str| {
            let task_name = task.clone();
            let sub_owned = sub.to_string();
            async move {
                Command::new("schtasks")
                    .args([&sub_owned, "/TN", &task_name])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                    .await
                    .map_err(|e| format!("schtasks {sub_owned} failed: {e}"))
            }
        };
        if action == "restart" {
            let _ = run_schtasks("/End").await;
            let out = run_schtasks("/Run").await?;
            return Ok(json!({
                "backend": "windows-schtasks",
                "task": task,
                "action": action,
                "exitCode": out.status.code(),
                "stdout": String::from_utf8_lossy(&out.stdout),
                "stderr": String::from_utf8_lossy(&out.stderr),
            }));
        }
        let sub = match action {
            "status" => "/Query",
            "stop" => "/End",
            "start" => "/Run",
            _ => unreachable!(),
        };
        let out = run_schtasks(sub).await?;
        return Ok(json!({
            "backend": "windows-schtasks",
            "task": task,
            "action": action,
            "exitCode": out.status.code(),
            "stdout": String::from_utf8_lossy(&out.stdout),
            "stderr": String::from_utf8_lossy(&out.stderr),
        }));
    }
    #[cfg(target_os = "linux")]
    {
        // Prefer systemd user service if available; fall back to signaling station PID in containers.
        let check = Command::new("systemctl")
            .args(["--user", "show-environment"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        if check.map(|s| s.success()).unwrap_or(false) {
            let unit = resolve_linux_station_unit(&ctx.data_dir);
            let out = Command::new("systemctl")
                .args(["--user", action, &unit])
                .output()
                .await
                .map_err(|e| format!("systemctl failed: {e}"))?;
            return Ok(json!({
                "backend": "systemd-user",
                "unit": unit,
                "action": action,
                "exitCode": out.status.code(),
                "stdout": String::from_utf8_lossy(&out.stdout),
                "stderr": String::from_utf8_lossy(&out.stderr),
            }));
        }
    }
    #[cfg(target_os = "macos")]
    {
        let uid = unsafe { libc::geteuid() };
        let svc_label = resolve_macos_station_label(&ctx.data_dir);
        let label = format!("gui/{uid}/{svc_label}");
        let cmd_args: Vec<String> = match action {
            "restart" => vec!["kickstart".into(), "-k".into(), label.clone()],
            "status" => vec!["print".into(), label.clone()],
            "stop" => vec!["kill".into(), "SIGTERM".into(), label.clone()],
            "start" => vec!["kickstart".into(), label.clone()],
            _ => unreachable!(),
        };
        let out = Command::new("launchctl")
            .args(&cmd_args)
            .output()
            .await
            .map_err(|e| format!("launchctl failed: {e}"))?;
        return Ok(json!({
            "backend": "launchd",
            "label": svc_label,
            "action": action,
            "exitCode": out.status.code(),
            "stdout": String::from_utf8_lossy(&out.stdout),
            "stderr": String::from_utf8_lossy(&out.stderr),
        }));
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        // Fallback (container/headless): inspect or SIGTERM station PID from run/station.json.
        let pid = read_json_bounded(&ctx.data_dir.join("run/station.json"), 64 * 1024)
            .and_then(|v| v.get("pid").and_then(Value::as_i64))
            .map(|p| p as i32);
        if action == "status" {
            return Ok(json!({
                "backend": "pid",
                "action": action,
                "pid": pid,
                "alive": pid.map(pid_alive),
            }));
        }
        if matches!(action, "stop" | "restart") {
            #[cfg(unix)]
            if let Some(p) = pid {
                if p > 0 && p as u32 != std::process::id() && pid_alive(p) {
                    read_pid_identity(p)
                        .and_then(|(exe, argv)| verify_station_cmdline(&ctx.data_dir, exe.as_deref(), &argv))
                        .map_err(|reason| format!("refusing to signal station pid {p}: {reason}"))?;
                    unsafe {
                        libc::kill(p, libc::SIGTERM);
                    }
                    return Ok(json!({
                        "backend": "pid",
                        "action": action,
                        "signaledPid": p,
                    }));
                }
            }
        }
        Err("no OS service manager available for this action".to_string())
    }
}

async fn handle_service(ctx: &OpsContext, args: &Value) -> OpOutcome {
    let Some(action) = args.get("action").and_then(Value::as_str) else {
        return OpOutcome::err("control.service requires 'action'", None);
    };
    let summary = Some(format!("service {action}"));
    match run_service_action(ctx, action).await {
        Ok(v) => OpOutcome::ok(v, summary, None),
        Err(e) => OpOutcome::err(e, summary),
    }
}

async fn handle_rollback(ctx: &OpsContext, args: &Value) -> OpOutcome {
    handle_rollback_with(ctx, args, |action| run_service_action(ctx, action)).await
}

async fn handle_rollback_with<F, Fut>(ctx: &OpsContext, args: &Value, mut service_fn: F) -> OpOutcome
where
    F: FnMut(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
    let restart = args.get("restart").and_then(Value::as_bool).unwrap_or(true);
    let hold_auto_update = args
        .get("holdAutoUpdate")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let data = &ctx.data_dir;
    let lock_dir = data.join("run/install.lock");
    if lock_dir.exists() && !force {
        let holder = read_trimmed(&lock_dir.join("pid")).and_then(|s| s.parse::<i32>().ok());
        if holder.map(pid_alive).unwrap_or(true) {
            return OpOutcome::err(
                format!(
                    "install.lock is held (pid={holder:?}); pass force=true only after confirming no installer runs"
                ),
                Some("rollback blocked by install.lock".to_string()),
            );
        }
    }

    let app = data.join("app");
    let swap = data.join("app.rescue-swap");
    let target_opt = find_rollback_target(data);

    // Three-state interrupted rollback check: NEVER delete `app.rescue-swap` when it may be the
    // only copy of the previously active version!
    let (from_ver, to_ver, app_old, already_swapped_to_app) = match (app.exists(), swap.exists(), target_opt) {
        (false, true, Some(target)) => {
            // Crashed after `app -> swap` and before `target -> app`: resume without deleting `swap`.
            (read_trimmed(&swap.join("VERSION")), read_trimmed(&target.join("VERSION")), target, false)
        }
        (false, true, None) => {
            // Crashed after `app -> swap` and rollback target is gone: restore `swap -> app`.
            let _ = fs::rename(&swap, &app);
            return OpOutcome::err(
                "recovered app from app.rescue-swap, but no app.old directory is available to roll back to",
                None,
            );
        }
        (true, true, None) => {
            // Crashed after `target -> app` and before `swap -> app.old`: finish moving `swap -> app.old`.
            let dest_old = data.join("app.old");
            (read_trimmed(&swap.join("VERSION")), read_trimmed(&app.join("VERSION")), dest_old, true)
        }
        (true, true, Some(target)) => {
            // All three coexist (e.g. interrupted rollback followed by a later install): archive the
            // orphaned `app.rescue-swap` losslessly so we can cleanly roll back `app` <-> `target`.
            let archived = data.join(format!("app.rescue-swap.{}", now_ms()));
            if let Err(e) = fs::rename(&swap, &archived) {
                return OpOutcome::err(
                    format!("failed to archive orphaned app.rescue-swap before rollback: {e}"),
                    None,
                );
            }
            (read_trimmed(&app.join("VERSION")), read_trimmed(&target.join("VERSION")), target, false)
        }
        (_, false, Some(target)) => {
            (read_trimmed(&app.join("VERSION")), read_trimmed(&target.join("VERSION")), target, false)
        }
        (_, false, None) => {
            return OpOutcome::err("no app.old directory available to roll back to", None);
        }
    };

    let stop_result = if restart {
        match service_fn("stop").await {
            Ok(v) => Some(v),
            Err(e) => {
                return OpOutcome::err(
                    format!("failed to stop station before rollback: {e}"),
                    Some("rollback stop failed".to_string()),
                );
            }
        }
    } else {
        None
    };

    // Once `stop` has succeeded, NEVER return early before attempting `start`, so a rename or
    // config-patch error can never strand the station in a stopped state.
    let mut errors: Vec<String> = Vec::new();
    let mut swapped_ok = true;

    if already_swapped_to_app {
        if let Err(e) = fs::rename(&swap, &app_old) {
            swapped_ok = false;
            errors.push(format!(
                "failed to finalize interrupted rollback (app.rescue-swap -> app.old): {e}"
            ));
        }
    } else {
        if app.exists() {
            if let Err(e) = fs::rename(&app, &swap) {
                swapped_ok = false;
                errors.push(format!("rename app -> app.rescue-swap failed: {e}"));
            }
        }
        if swapped_ok {
            if let Err(e) = fs::rename(&app_old, &app) {
                if swap.exists() && !app.exists() {
                    let _ = fs::rename(&swap, &app);
                }
                swapped_ok = false;
                errors.push(format!("rename {} -> app failed: {e}", app_old.display()));
            } else if swap.exists() {
                if let Err(e) = fs::rename(&swap, &app_old) {
                    errors.push(format!(
                        "rollback swapped {} -> app, but preserving previous app failed: {e}",
                        app_old.display()
                    ));
                }
            }
        }
    }

    if swapped_ok && hold_auto_update {
        let patch_out = handle_config_patch(ctx, &json!({ "patch": { "autoUpdate": false } }));
        if !patch_out.head.ok {
            errors.push(format!(
                "rollback swapped app files, but failed to persist autoUpdate=false: {}",
                patch_out.head.error.as_deref().unwrap_or("unknown error")
            ));
        }
    }

    let start_result = if restart {
        match service_fn("start").await {
            Ok(v) => {
                if let Some(code) = v.get("exitCode").and_then(Value::as_i64) {
                    if code != 0 {
                        errors.push(format!("starting station exited with code {code}"));
                    }
                }
                Some(v)
            }
            Err(e) => {
                errors.push(format!("failed to start station: {e}"));
                None
            }
        }
    } else {
        None
    };

    if !errors.is_empty() {
        return OpOutcome::err(errors.join("; "), Some("rollback failed".to_string()));
    }

    OpOutcome::ok(
        json!({
            "rolledBack": true,
            "fromVersion": from_ver,
            "toVersion": to_ver,
            "holdAutoUpdate": hold_auto_update,
            "stopResult": stop_result,
            "startResult": start_result,
        }),
        Some(format!("rollback {from_ver:?} -> {to_ver:?}")),
        None,
    )
}

fn handle_upgrade_rescue(ctx: &OpsContext, args: &Value, body: &[u8]) -> OpOutcome {
    let Some(manifest) = args.get("manifest") else {
        return OpOutcome::err("control.upgrade_rescue requires signed 'manifest' object", None);
    };
    let Some(platform) = lifecycle::current_platform_key() else {
        return OpOutcome::err("unsupported platform for rescue upgrade", None);
    };
    let decoded_buf: Vec<u8>;
    let binary_bytes: &[u8] = if !body.is_empty() {
        body
    } else if let Some(b64) = args.get("binaryBase64").and_then(Value::as_str) {
        match B64.decode(b64) {
            Ok(b) => {
                decoded_buf = b;
                &decoded_buf
            }
            Err(_) => return OpOutcome::err("invalid binaryBase64 for control.upgrade_rescue", None),
        }
    } else {
        return OpOutcome::err("control.upgrade_rescue requires raw body or binaryBase64", None);
    };
    let allow_downgrade = args
        .get("allowDowngrade")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let current_ver = ctx.installed_version();
    let trusted = lifecycle::trusted_keys_from_env();
    match lifecycle::apply_verified_upgrade(
        &ctx.data_dir,
        &current_ver,
        platform,
        manifest,
        binary_bytes,
        allow_downgrade,
        &trusted,
        now_ms(),
    ) {
        Ok(outcome) => {
            if let Some(tx) = ctx.shutdown_tx.clone() {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    let _ = tx.send(ShutdownMode::ExecUpgrade);
                });
            }
            let summary = Some(format!(
                "upgrade_rescue {} -> {}",
                outcome.from_version, outcome.to_version
            ));
            OpOutcome::ok(json!(outcome), summary, None)
        }
        Err(e) => OpOutcome::err(e, Some("upgrade_rescue failed".to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_ctx(tag: &str) -> (PathBuf, OpsContext) {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-ops-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("run")).unwrap();
        let ctx = OpsContext::new(dir.clone(), hex::encode([0x44u8; 32]), "0.1.0-test");
        (dir, ctx)
    }

    #[tokio::test]
    async fn diag_and_file_ops_and_config_patch_and_rollback() {
        let (dir, ctx) = temp_ctx("all");
        fs::create_dir_all(dir.join("app")).unwrap();
        fs::create_dir_all(dir.join("app.old")).unwrap();
        fs::write(dir.join("app/VERSION"), "0.1.99999\n").unwrap();
        fs::write(dir.join("app.old/VERSION"), "0.1.99998\n").unwrap();
        fs::write(dir.join("stillfail.log"), "line1\nline2\n").unwrap();
        fs::write(dir.join("config.json"), "{\"engine\":\"pion\"}\n").unwrap();

        let diag = dispatch(&ctx, RequestHead { op: "diag".into(), args: json!({}), body_len: 0 }, vec![]).await;
        assert!(diag.head.ok);
        let res = diag.head.result.unwrap();
        assert_eq!(res["appVersion"], "0.1.99999");
        assert_eq!(res["appOldVersion"], "0.1.99998");
        assert_eq!(res["logs"]["stillfail"], "line1\nline2\n");

        // file.write + file.read
        let target = dir.join("note.txt");
        let w = dispatch(
            &ctx,
            RequestHead {
                op: "file.write".into(),
                args: json!({ "path": target.to_string_lossy(), "mode": 0o600 }),
                body_len: 5,
            },
            b"hello".to_vec(),
        )
        .await;
        assert!(w.head.ok);
        let r = dispatch(
            &ctx,
            RequestHead {
                op: "file.read".into(),
                args: json!({ "path": target.to_string_lossy(), "offset": 1, "maxBytes": 3 }),
                body_len: 0,
            },
            vec![],
        )
        .await;
        assert!(r.head.ok);
        assert_eq!(r.body, b"ell");

        // config_patch creates .bak and atomically updates
        let cp = dispatch(
            &ctx,
            RequestHead {
                op: "control.config_patch".into(),
                args: json!({ "patch": { "engine": "node", "autoUpdate": false } }),
                body_len: 0,
            },
            vec![],
        )
        .await;
        assert!(cp.head.ok);
        assert!(dir.join("config.json.bak").exists());
        let cfg: Value = serde_json::from_str(&fs::read_to_string(dir.join("config.json")).unwrap()).unwrap();
        assert_eq!(cfg["engine"], "node");
        assert_eq!(cfg["autoUpdate"], false);

        // rollback blocked when install.lock is held by live pid (our own pid)
        fs::create_dir_all(dir.join("run/install.lock")).unwrap();
        fs::write(dir.join("run/install.lock/pid"), format!("{}\n", std::process::id())).unwrap();
        let blocked = dispatch(
            &ctx,
            RequestHead { op: "control.rollback".into(), args: json!({ "restart": false }), body_len: 0 },
            vec![],
        )
        .await;
        assert!(!blocked.head.ok);

        // removing install.lock allows clean rollback swap
        fs::remove_dir_all(dir.join("run/install.lock")).unwrap();
        let rb = dispatch(
            &ctx,
            RequestHead { op: "control.rollback".into(), args: json!({ "restart": false }), body_len: 0 },
            vec![],
        )
        .await;
        assert!(rb.head.ok);
        assert_eq!(fs::read_to_string(dir.join("app/VERSION")).unwrap().trim(), "0.1.99998");
        assert_eq!(fs::read_to_string(dir.join("app.old/VERSION")).unwrap().trim(), "0.1.99999");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_runs_and_enforces_timeout_and_output_cap() {
        let (dir, ctx) = temp_ctx("exec");
        let ok = dispatch(
            &ctx,
            RequestHead {
                op: "exec".into(),
                args: json!({ "cmd": "printf 'hi-rescue'", "timeoutSec": 5 }),
                body_len: 0,
            },
            vec![],
        )
        .await;
        assert!(ok.head.ok);
        assert_eq!(ok.head.result.unwrap()["stdout"], "hi-rescue");

        let to = dispatch(
            &ctx,
            RequestHead {
                op: "exec".into(),
                args: json!({ "cmd": "sleep 30", "timeoutSec": 1 }),
                body_len: 0,
            },
            vec![],
        )
        .await;
        assert!(to.head.ok);
        assert_eq!(to.head.result.unwrap()["timedOut"], true);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_pid_identity_helpers() {
        let (dir, _ctx) = temp_ctx("pidid");
        let front_bin = dir.join("app/station/stillfail-pion").to_string_lossy().into_owned();
        let sock = dir.join("run/front.sock").to_string_lossy().into_owned();
        assert!(verify_front_cmdline(
            &dir,
            Some(&front_bin),
            &[front_bin.clone(), "--builder".into(), "mesh".into(), "--socket".into(), sock.clone()],
        )
        .is_ok());
        // Wrong builder must be refused.
        assert!(verify_front_cmdline(
            &dir,
            Some(&front_bin),
            &[front_bin.clone(), "--builder".into(), "read".into()],
        )
        .is_err());
        // Unrelated binary must be refused.
        assert!(verify_front_cmdline(&dir, Some("/bin/sleep"), &["sleep".into(), "30".into()]).is_err());

        let station_bin = dir.join("app/station/stillfail-station-pion").to_string_lossy().into_owned();
        assert!(verify_station_cmdline(&dir, Some(&station_bin), &[station_bin.clone(), "run".into()]).is_ok());
        let node_entry = dir.join("app/station/dist/main.js").to_string_lossy().into_owned();
        assert!(verify_station_cmdline(&dir, Some("/usr/bin/node"), &["node".into(), node_entry]).is_ok());
        assert!(verify_station_cmdline(&dir, Some("/bin/sleep"), &["sleep".into(), "30".into()]).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_front_refuses_unrelated_pid() {
        let (dir, ctx) = temp_ctx("killrefuse");
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let cpid = child.id().unwrap() as i32;
        fs::write(dir.join("run/front.pid"), format!("{cpid}\n")).unwrap();

        let res = dispatch(
            &ctx,
            RequestHead { op: "control.kill_front".into(), args: json!({}), body_len: 0 },
            vec![],
        )
        .await;
        assert!(!res.head.ok, "unrelated pid must not be killed");
        assert!(
            res.head.error.as_deref().unwrap_or("").contains("identity mismatch"),
            "unexpected error: {:?}",
            res.head.error
        );
        assert!(pid_alive(cpid), "unrelated child must still be alive");

        let _ = child.kill().await;
        let _ = child.wait().await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wave_a4_p1_3_rollback_supports_windows_app_old_ts_and_preserves_swap_on_retry() {
        let (dir, ctx) = temp_ctx("wa4-rb");
        fs::create_dir_all(dir.join("app")).unwrap();
        fs::create_dir_all(dir.join("app.old-20261130120000")).unwrap();
        fs::write(dir.join("app/VERSION"), "0.1.200\n").unwrap();
        fs::write(dir.join("app.old-20261130120000/VERSION"), "0.1.199\n").unwrap();

        let out = handle_rollback(&ctx, &json!({ "restart": false, "holdAutoUpdate": false })).await;
        assert!(out.head.ok, "rollback must support app.old-<ts>: {:?}", out.head.error);
        assert_eq!(fs::read_to_string(dir.join("app/VERSION")).unwrap().trim(), "0.1.199");

        // Interrupted rollback retry: `app` is gone, `app.rescue-swap` holds active copy, `app.old` holds target.
        let (dir2, ctx2) = temp_ctx("wa4-rb2");
        fs::create_dir_all(dir2.join("app.rescue-swap")).unwrap();
        fs::create_dir_all(dir2.join("app.old")).unwrap();
        fs::write(dir2.join("app.rescue-swap/VERSION"), "0.1.300\n").unwrap();
        fs::write(dir2.join("app.old/VERSION"), "0.1.299\n").unwrap();

        let out2 = handle_rollback(&ctx2, &json!({ "restart": false, "holdAutoUpdate": false })).await;
        assert!(out2.head.ok, "interrupted rollback retry must succeed: {:?}", out2.head.error);
        assert_eq!(fs::read_to_string(dir2.join("app/VERSION")).unwrap().trim(), "0.1.299");
        assert_eq!(
            fs::read_to_string(dir2.join("app.old/VERSION")).unwrap().trim(),
            "0.1.300",
            "app.rescue-swap must be preserved as app.old, never deleted!"
        );

        // Windows task resolution from windows.json and defaults.
        assert_eq!(resolve_windows_station_task(&dir), "still.fail station");
        fs::write(dir.join("windows.json"), r#"{"task":"custom station"}"#).unwrap();
        assert_eq!(resolve_windows_station_task(&dir), "custom station");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[tokio::test]
    async fn wave_a4_p1_5_rollback_always_restarts_after_stop_skips_override_and_recovers_three_way() {
        // 1. After `stop` succeeds, a `holdAutoUpdate` failure MUST still invoke `start`.
        let (dir, ctx) = temp_ctx("wa4-rb-restart");
        fs::create_dir_all(dir.join("app")).unwrap();
        fs::create_dir_all(dir.join("app.old")).unwrap();
        fs::write(dir.join("app/VERSION"), "0.1.400\n").unwrap();
        fs::write(dir.join("app.old/VERSION"), "0.1.399\n").unwrap();
        // Force config.json write failure by making config.json a directory.
        fs::create_dir_all(dir.join("config.json")).unwrap();

        let actions = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
        let actions_ref = actions.clone();
        let out = handle_rollback_with(&ctx, &json!({ "restart": true, "holdAutoUpdate": true }), move |act| {
            let a = actions_ref.clone();
            async move {
                a.lock().unwrap().push(act);
                Ok(json!({ "exitCode": 0 }))
            }
        })
        .await;
        assert!(!out.head.ok, "config patch error must still be reported");
        assert_eq!(*actions.lock().unwrap(), vec!["stop", "start"], "station must be started again after stop");

        // 2. find_rollback_target skips OVERRIDE dev builds left aside by replace --revert.
        let (dir2, _) = temp_ctx("wa4-rb-override");
        fs::create_dir_all(dir2.join("app.old-20261130120000")).unwrap();
        fs::create_dir_all(dir2.join("app.old-20261130130000")).unwrap();
        fs::write(dir2.join("app.old-20261130130000/OVERRIDE"), "dev\n").unwrap();
        assert_eq!(find_rollback_target(&dir2), Some(dir2.join("app.old-20261130120000")));

        // 3. Three-way coexistence (app, app.rescue-swap, app.old) archives swap losslessly and rolls back.
        let (dir3, ctx3) = temp_ctx("wa4-rb-3way");
        fs::create_dir_all(dir3.join("app")).unwrap();
        fs::create_dir_all(dir3.join("app.rescue-swap")).unwrap();
        fs::create_dir_all(dir3.join("app.old")).unwrap();
        fs::write(dir3.join("app/VERSION"), "0.1.500\n").unwrap();
        fs::write(dir3.join("app.rescue-swap/VERSION"), "0.1.450\n").unwrap();
        fs::write(dir3.join("app.old/VERSION"), "0.1.499\n").unwrap();
        let out3 = handle_rollback(&ctx3, &json!({ "restart": false, "holdAutoUpdate": false })).await;
        assert!(out3.head.ok, "3-way coexistence must recover cleanly: {:?}", out3.head.error);
        assert_eq!(fs::read_to_string(dir3.join("app/VERSION")).unwrap().trim(), "0.1.499");
        let archived_swap = fs::read_dir(&dir3)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with("app.rescue-swap."));
        assert!(archived_swap, "orphaned app.rescue-swap must be preserved losslessly");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
        let _ = fs::remove_dir_all(&dir3);
    }
}
