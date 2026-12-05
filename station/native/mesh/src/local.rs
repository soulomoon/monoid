//! What the station's TypeScript cannot do as the Rust station did, done by the Rust station's own code:
//! - the archive lock (mesh/app/src/archive.rs `file_lock`): an flock on the lock file, held across processes (a Rust
//!   station and a TS one, or two Node processes during a handover, never pack the same room at once);
//! - local Markdown links (mesh/app/src/local_links.rs `prepare`), read with pulldown-cmark as the Rust reads them.
use std::fs::{File, OpenOptions};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use napi_derive::napi;
use pulldown_cmark::{Event, LinkType, Parser, Tag};

/// A lock taken: held until released (or the process ends).
#[napi]
pub struct FileLock {
    file: Mutex<Option<File>>,
}

#[napi]
impl FileLock {
    /// Lets it go.
    #[napi]
    pub fn release(&self) {
        self.file.lock().unwrap().take();
    }
}

/// archive.rs `file_lock`: the lock file made (0600, never truncated) and an exclusive lock taken on it (flock on Unix,
/// LockFileEx on Windows: std's `File::lock`), waited for off the JS thread.
#[napi]
pub async fn file_lock(path: String) -> napi::Result<FileLock> {
    tokio::task::spawn_blocking(move || -> std::io::Result<FileLock> {
        let mut options = OpenOptions::new();
        // Read too: LockFileEx wants a handle that may read or write, and one opened to append only may do neither.
        options.create(true).read(true).append(true);
        #[cfg(unix)]
        options.mode(0o600);
        let file = options.open(&path)?;
        file.lock()?;
        Ok(FileLock { file: Mutex::new(Some(file)) })
    })
    .await
    .map_err(|e| napi::Error::from_reason(e.to_string()))?
    .map_err(|e| napi::Error::from_reason(e.to_string()))
}

/// `C:\…` or `C:/…`: a path on a Windows drive.
fn is_drive_path(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// Resolve only file URLs, familiar machine roots, or paths that actually name a local file.
fn local_path(destination: &str) -> std::result::Result<Option<PathBuf>, String> {
    let decoded = percent_encoding::percent_decode_str(destination).decode_utf8_lossy();
    let path = if destination.starts_with("file:") {
        url::Url::parse(destination)
            .ok()
            .and_then(|u| u.to_file_path().ok())
            .ok_or_else(|| format!("invalid local file link: {destination}; use an absolute path in files"))?
    } else if cfg!(windows) && is_drive_path(&decoded) {
        // On Windows a drive's path (`C:\…`, `C:/…`) is a local one, as a familiar root's is on Unix.
        PathBuf::from(decoded.as_ref())
    } else {
        if !decoded.starts_with('/') || decoded.starts_with("//") {
            return Ok(None);
        }
        let known = ["/Users/", "/home/", "/tmp/", "/private/", "/var/", "/Volumes/", "/mnt/", "/workspace/", "/etc/", "/opt/"];
        if !known.iter().any(|root| decoded.starts_with(root)) && !Path::new(decoded.as_ref()).is_file() {
            return Ok(None);
        }
        PathBuf::from(decoded.as_ref())
    };
    if path.is_file() {
        return Ok(Some(path));
    }
    let raw = path.to_string_lossy();
    let mut base = raw.as_ref();
    for _ in 0..2 {
        let Some((head, tail)) = base.rsplit_once(':') else { break };
        if tail.is_empty() || !tail.bytes().all(|c| c.is_ascii_digit()) {
            break;
        }
        base = head;
        if Path::new(base).is_file() {
            return Ok(Some(PathBuf::from(base)));
        }
    }
    Err(format!("local file link does not name a readable file: {destination}; correct the path or write it as code instead of a link"))
}

/// A destination with no scheme that is neither from a root nor a fragment or a query (`films/a.mp4`, `report.pdf`):
/// a path where the agent works, as `files` takes one.
fn is_relative(destination: &str) -> bool {
    let scheme = destination.split_once(':').is_some_and(|(s, _)| {
        s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'.'))
    });
    !destination.is_empty() && !scheme && !destination.starts_with(|c| matches!(c, '/' | '\\' | '#' | '?'))
}

/// A relative link's file: none when it names one of the message's files (`[report](report.pdf)` beside `files`, which
/// the clients place by its name), else the one it names in the workspace. Naming neither, it is refused: no reader
/// could open it.
fn in_workspace(destination: &str, paths: &[String], workspace: &Path) -> std::result::Result<Option<PathBuf>, String> {
    let decoded = percent_encoding::percent_decode_str(destination).decode_utf8_lossy();
    let name = decoded.rsplit('/').next().unwrap_or_default();
    if paths.iter().any(|p| Path::new(p).file_name().is_some_and(|n| n.to_string_lossy() == name)) {
        return Ok(None);
    }
    let path = workspace.join(decoded.as_ref());
    if path.is_file() {
        return Ok(Some(path));
    }
    Err(format!(
        "local file link {destination} names no file in the workspace ({}) nor one of the message's files; give its absolute path or attach it with files, use a full URL (https://…), or write it as code",
        workspace.display()
    ))
}

#[napi(object)]
pub struct Prepared {
    pub text: String,
    pub paths: Vec<String>,
}

/// local_links.rs `prepare`: local links made to refer to the message's attachments (added to `paths`), word for word
/// as the Rust station does; its refusals thrown with the same words.
#[napi]
pub fn prepare_local_links(text: String, paths: Vec<String>, workspace: String) -> napi::Result<Prepared> {
    let mut paths = paths;
    let workspace = Path::new(&workspace);
    let fail = |m: String| napi::Error::from_reason(m);
    let mut replacements = Vec::new();
    for (event, range) in Parser::new(&text).into_offset_iter() {
        let (kind, destination) = match event {
            Event::Start(Tag::Link { link_type, dest_url, .. } | Tag::Image { link_type, dest_url, .. }) => (link_type, dest_url),
            _ => continue,
        };
        let path = match local_path(&destination).map_err(fail)? {
            Some(path) => path,
            // (an email's autolink, <a@b.c>, is no path)
            None if kind != LinkType::Email && is_relative(&destination) => match in_workspace(&destination, &paths, workspace).map_err(fail)? {
                Some(path) => path,
                None => continue,
            },
            None => continue,
        };
        if kind != LinkType::Inline {
            return Err(fail(format!("local file link {destination} must use inline Markdown: [label](path); it will be attached automatically")));
        }
        let source = &text[range.clone()];
        let start = source
            .rmatch_indices(destination.as_ref())
            .find_map(|(start, _)| {
                let before = source[..start].trim_end().trim_end_matches('<').trim_end();
                before.ends_with("](").then_some(start)
            })
            .ok_or_else(|| fail(format!("write local file link {destination} without Markdown escapes (use <…> around paths with spaces)")))?;
        let canonical = path.canonicalize().map_err(|_| fail(format!("no such file: {}", path.display())))?;
        if !paths.iter().any(|p| workspace.join(p).canonicalize().ok().as_ref() == Some(&canonical)) {
            paths.push(path.to_string_lossy().into_owned());
        }
        let name = path.file_name().ok_or_else(|| fail(format!("not a file: {}", path.display())))?.to_string_lossy();
        let name = percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC).to_string();
        replacements.push((range.start + start..range.start + start + destination.len(), name));
    }
    let mut names = std::collections::HashMap::new();
    for path in paths.iter() {
        let path = workspace.join(path);
        let canonical = path.canonicalize().map_err(|_| fail(format!("no such file: {}", path.display())))?;
        if let Some(name) = path.file_name() {
            if let Some(previous) = names.insert(name.to_os_string(), canonical.clone()) {
                if previous != canonical {
                    return Err(fail(format!("attachments have the same name: {}; rename the files before posting", name.to_string_lossy())));
                }
            }
        }
    }
    let mut result = text.clone();
    replacements.sort_by_key(|(r, _)| r.start);
    for (range, name) in replacements.into_iter().rev() {
        result.replace_range(range, &name);
    }
    Ok(Prepared { text: result, paths })
}

/// The process at the other end of a connected Unix socket (docs/data-outflow.md): its pid, and on macOS its audit
/// token (`LOCAL_PEERTOKEN`, hex: the pid with its generation, which the code signature is looked up by so a pid used
/// again by another process is not mistaken for it). Taken when the other end connected, not now.
#[napi(object)]
pub struct PeerProcess {
    pub pid: u32,
    pub audit_token: Option<String>,
}

/// The other end of the socket `fd`; none when it is not a Unix socket's or the system does not say.
#[napi]
pub fn peer_process(fd: i32) -> Option<PeerProcess> {
    peer(fd)
}

#[cfg(target_os = "macos")]
fn peer(fd: i32) -> Option<PeerProcess> {
    // <sys/un.h>: SOL_LOCAL, LOCAL_PEERPID, LOCAL_PEERTOKEN.
    const SOL_LOCAL: libc::c_int = 0;
    const LOCAL_PEERPID: libc::c_int = 0x002;
    const LOCAL_PEERTOKEN: libc::c_int = 0x006;
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    if unsafe { libc::getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &mut pid as *mut _ as *mut libc::c_void, &mut len) } != 0 || pid <= 0 {
        return None;
    }
    let mut token = [0u8; 32];
    let mut len = token.len() as libc::socklen_t;
    let ok = unsafe { libc::getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, token.as_mut_ptr() as *mut libc::c_void, &mut len) } == 0 && len as usize == token.len();
    Some(PeerProcess { pid: pid as u32, audit_token: ok.then(|| hex::encode(token)) })
}

#[cfg(target_os = "linux")]
fn peer(fd: i32) -> Option<PeerProcess> {
    let mut cred = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    if unsafe { libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_PEERCRED, &mut cred as *mut _ as *mut libc::c_void, &mut len) } != 0 || cred.pid <= 0 {
        return None;
    }
    Some(PeerProcess { pid: cred.pid as u32, audit_token: None })
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn peer(_fd: i32) -> Option<PeerProcess> {
    None
}

/// A local-only Windows named pipe server for framed SSH-agent messages (`[u32be len][payload]`),
/// created with `PIPE_REJECT_REMOTE_CLIENTS` and `FILE_FLAG_FIRST_PIPE_INSTANCE`.
/// Calling `close()` stops accepting and immediately drops all active client pipe instances.
#[napi]
pub struct LocalPipeServer {
    #[cfg(windows)]
    shutdown: Option<tokio::sync::watch::Sender<bool>>,
}

#[napi]
impl LocalPipeServer {
    #[napi]
    pub fn close(&mut self) {
        #[cfg(windows)]
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(true);
        }
    }
}

#[cfg(windows)]
impl Drop for LocalPipeServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(true);
        }
    }
}

#[cfg(windows)]
const PIPE_MAX_MESSAGE: usize = 256 * 1024;
#[cfg(windows)]
const PIPE_MAX_CONCURRENT: usize = 32;

#[cfg(windows)]
fn valid_windows_pipe_path(path: &str) -> bool {
    let rest = path
        .strip_prefix(r"\\.\pipe\")
        .or_else(|| path.strip_prefix(r"\\?\pipe\"));
    matches!(rest, Some(name) if !name.is_empty() && !name.contains('\0'))
}

#[cfg(windows)]
fn start_windows_pipe_server<F, Fut>(
    path: String,
    handler: F,
) -> std::io::Result<tokio::sync::watch::Sender<bool>>
where
    F: Fn(Vec<u8>) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Option<Vec<u8>>> + Send + 'static,
{
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use tokio::sync::{Semaphore, watch};

    if !valid_windows_pipe_path(&path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("invalid Windows named pipe path: {path}"),
        ));
    }

    let first = ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(&path)?;

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let handler = Arc::new(handler);
    let permits = Arc::new(Semaphore::new(PIPE_MAX_CONCURRENT));

    tokio::spawn(async move {
        let mut server: NamedPipeServer = first;
        loop {
            let accepted = tokio::select! {
                biased;
                _ = shutdown_rx.changed() => break,
                res = server.connect() => res,
            };
            if accepted.is_err() {
                break;
            }
            let conn = server;
            let next = ServerOptions::new()
                .reject_remote_clients(true)
                .create(&path);

            let permit = match permits.clone().try_acquire_owned() {
                Ok(p) => p,
                Err(_) => {
                    drop(conn);
                    match next {
                        Ok(s) => {
                            server = s;
                            continue;
                        }
                        Err(_) => break,
                    }
                }
            };

            let handler = handler.clone();
            let mut conn_shutdown = shutdown_rx.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let mut conn = conn;
                let mut header = [0u8; 4];
                loop {
                    let read_hdr = tokio::select! {
                        biased;
                        _ = conn_shutdown.changed() => break,
                        res = conn.read_exact(&mut header) => res,
                    };
                    if read_hdr.is_err() {
                        break;
                    }
                    let len = u32::from_be_bytes(header) as usize;
                    if len == 0 || len > PIPE_MAX_MESSAGE {
                        break;
                    }
                    let mut body = vec![0u8; len];
                    let read_body = tokio::select! {
                        biased;
                        _ = conn_shutdown.changed() => break,
                        res = conn.read_exact(&mut body) => res,
                    };
                    if read_body.is_err() {
                        break;
                    }
                    let reply = tokio::select! {
                        biased;
                        _ = conn_shutdown.changed() => break,
                        res = handler(body) => res,
                    };
                    let Some(reply) = reply else {
                        break;
                    };
                    if reply.len() > PIPE_MAX_MESSAGE {
                        break;
                    }
                    let mut frame = Vec::with_capacity(4 + reply.len());
                    frame.extend_from_slice(&(reply.len() as u32).to_be_bytes());
                    frame.extend_from_slice(&reply);
                    let write_res = tokio::select! {
                        biased;
                        _ = conn_shutdown.changed() => break,
                        res = conn.write_all(&frame) => res,
                    };
                    if write_res.is_err() {
                        break;
                    }
                }
            });

            match next {
                Ok(s) => server = s,
                Err(_) => break,
            }
        }
    });

    Ok(shutdown_tx)
}

#[napi]
pub fn local_pipe_serve(
    path: String,
    callback: napi::threadsafe_function::ThreadsafeFunction<
        napi::bindgen_prelude::Buffer,
        napi::bindgen_prelude::Buffer,
        napi::bindgen_prelude::Buffer,
        napi::Status,
        false,
    >,
) -> napi::Result<LocalPipeServer> {
    #[cfg(windows)]
    {
        use std::sync::Arc;
        let callback = Arc::new(callback);
        // Ensure we bind inside the napi tokio runtime so tokio::net::windows::named_pipe has a reactor.
        let handle = napi::bindgen_prelude::within_runtime_if_available(|| {
            start_windows_pipe_server(path, move |msg| {
                let callback = callback.clone();
                async move {
                    callback
                        .call_async(napi::bindgen_prelude::Buffer::from(msg))
                        .await
                        .ok()
                        .map(|b| b.to_vec())
                }
            })
        })
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        Ok(LocalPipeServer { shutdown: Some(handle) })
    }
    #[cfg(not(windows))]
    {
        let _ = (path, callback);
        Err(napi::Error::from_reason("local_pipe_serve is only supported on Windows"))
    }
}

#[cfg(all(test, windows))]
mod local_pipe_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};

    #[tokio::test]
    async fn local_pipe_rejects_duplicate_and_tears_down_clients_on_close() {
        let pipe = format!(r"\\.\pipe\sf-mesh-test-{}", std::process::id());
        let shutdown = start_windows_pipe_server(pipe.clone(), |msg| async move {
            let mut out = vec![0x99];
            out.extend_from_slice(&msg);
            Some(out)
        })
        .expect("server should bind");

        // first_pipe_instance(true) must prevent another server from binding the same name.
        assert!(
            ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&pipe)
                .is_err()
        );

        let mut client = ClientOptions::new().open(&pipe).expect("client should connect");
        let payload = b"hello";
        let mut req = Vec::new();
        req.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        req.extend_from_slice(payload);
        client.write_all(&req).await.expect("write req");

        let mut hdr = [0u8; 4];
        client.read_exact(&mut hdr).await.expect("read hdr");
        let len = u32::from_be_bytes(hdr) as usize;
        let mut resp = vec![0u8; len];
        client.read_exact(&mut resp).await.expect("read resp");
        assert_eq!(resp, b"\x99hello");

        // Closing the server must immediately tear down the already-connected client.
        let _ = shutdown.send(true);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let mut after = [0u8; 1];
        let res = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            client.read(&mut after),
        )
        .await
        .expect("read should not hang after server close");
        match res {
            Ok(0) | Err(_) => {}
            Ok(n) => panic!("expected EOF or error after close, got {n} bytes"),
        }
    }
}
