//! Filesystem, key-value storage, text streaming, and subprocess operations (`storage.*`, `fs.*`, `text.*`,
//! `proc.run`).

use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::Ordering;

use serde_json::{Value, json};

use crate::{Answer, Done, Inner, err, id_of, str_of};

/// A file being read a part at a time (`text.open`).
pub(crate) struct TextReader {
    source: Box<dyn std::io::Read + Send>,
    /// Read and not given yet.
    held: Vec<u8>,
    lines: bool,
    done: bool,
}

/// How much of a file a part holds at most, past a line's end (counter.ts CHUNK).
const TEXT_PART: usize = 8 << 20;

impl TextReader {
    fn fill(&mut self, want: usize) {
        while !self.done && self.held.len() < want {
            let mut buf = vec![0u8; (want - self.held.len()).max(64 << 10)];
            match self.source.read(&mut buf) {
                Ok(0) | Err(_) => self.done = true,
                Ok(n) => self.held.extend_from_slice(&buf[..n]),
            }
        }
    }

    fn next(&mut self) -> Option<String> {
        self.fill(TEXT_PART);
        if self.lines {
            // (a part ends at the last line end in its window, else at the first after it, as counter.ts `partsOf`)
            let window = self.held.len().min(TEXT_PART);
            // (bytes before `scanned` hold no line end, so a line longer than a part is looked through once)
            let mut scanned = window;
            let cut = match self.held[..window].iter().rposition(|&b| b == b'\n') {
                Some(i) => i,
                None => loop {
                    if let Some(rel) = self.held[scanned..].iter().position(|&b| b == b'\n') {
                        break scanned + rel;
                    }
                    scanned = self.held.len();
                    if self.done {
                        return None;
                    }
                    let more = self.held.len() + TEXT_PART;
                    self.fill(more);
                },
            };
            let part: Vec<u8> = self.held.drain(..=cut).collect();
            return Some(String::from_utf8_lossy(&part).into_owned());
        }
        if self.held.is_empty() {
            return None;
        }
        // (a piece ends where a character does, but at the end)
        let mut end = self.held.len().min(TEXT_PART);
        if end < self.held.len() || !self.done {
            let mut back = 0;
            while back < 3 && end > back && (self.held[end - 1 - back] & 0xc0) == 0x80 {
                back += 1;
            }
            if end > back && self.held[end - 1 - back] >= 0xc0 {
                let lead = self.held[end - 1 - back];
                let len = if lead >= 0xf0 { 4 } else if lead >= 0xe0 { 3 } else { 2 };
                if back + 1 < len {
                    end -= back + 1;
                }
            }
        }
        if end == 0 {
            end = self.held.len();
        }
        let piece: Vec<u8> = self.held.drain(..end).collect();
        Some(String::from_utf8_lossy(&piece).into_owned())
    }
}

/// `path` made absolute and its `.` and `..` taken out by their names alone, as Node's path.resolve does.
fn lexical(path: &std::path::Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

/// A link's target without Windows' `\\?\` (as libuv's readlink gives it).
fn plain(target: PathBuf) -> PathBuf {
    let s = target.to_string_lossy().into_owned();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        target
    }
}

/// Node's realpathSync (lib/fs.js, its JavaScript one): the path resolved, then each part from the root looked at
/// (lstat) and a link replaced by its target resolved against the parts before it, again from the root.
fn node_realpath(path: &str) -> std::io::Result<String> {
    use std::path::Component;
    let mut path = lexical(&std::path::absolute(path)?);
    let mut links = 0;
    'again: loop {
        let parts: Vec<Component> = path.components().collect();
        let mut done = PathBuf::new();
        for (i, part) in parts.iter().enumerate() {
            if !matches!(part, Component::Normal(_)) {
                done.push(part);
                continue;
            }
            let next = done.join(part);
            if std::fs::symlink_metadata(&next)?.file_type().is_symlink() {
                links += 1;
                if links > 256 {
                    return Err(std::io::Error::other("too many links"));
                }
                let mut resolved = lexical(&done.join(plain(std::fs::read_link(&next)?)));
                for rest in &parts[i + 1..] {
                    resolved.push(rest);
                }
                path = resolved;
                continue 'again;
            }
            done = next;
        }
        return Ok(done.to_string_lossy().into_owned());
    }
}

/// File names hold only letters, digits, `-` and `_`; the rest is %XX (as the Rust core had them).
pub(crate) fn storage_path(dir: &std::path::Path, key: &str) -> PathBuf {
    let mut name = String::new();
    for byte in key.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' => name.push(byte as char),
            _ => name.push_str(&format!("%{byte:02X}")),
        }
    }
    dir.join(name)
}

/// A file to write a kept value in (`storage.set`: the partial one, renamed over the value once written). On Unix
/// its user's alone whatever the process's umask (0600, less what the umask takes of that): a value kept is a
/// device's key among others, and was readable by whomever the umask let (0644 under most), unless the program had
/// set the whole process's umask for it. What a crash left there is taken away first and the file made only if none
/// is there, so its mode is the one it is made with (none is set after: a filesystem may refuse that, where writing
/// did not fail before) and nothing is written through a link left in its place. One shell writes its values one
/// at a time (the disk thread). Two processes writing one key at once, which no program does, each write a file of
/// their own, and one of them fails (here, or at its rename), where their bytes went into one file before.
fn create_private(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let mut options = std::fs::OpenOptions::new();
        std::os::unix::fs::OpenOptionsExt::mode(options.write(true).create_new(true), 0o600);
        options.open(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::File::create(path)
    }
}

/// `fs.scan` of one path.
fn scan_one(path: &str, follow: bool, hash: bool, most: u64) -> Result<Value, String> {
    let Ok(m) = (if follow { std::fs::metadata(path) } else { std::fs::symlink_metadata(path) }) else { return Ok(Value::Null) };
    let kind = if m.file_type().is_symlink() { "link" } else if m.is_file() { "file" } else if m.is_dir() { "dir" } else { "other" };
    #[cfg(unix)]
    let (mode, dev) = {
        use std::os::unix::fs::MetadataExt;
        (m.mode(), m.dev())
    };
    #[cfg(not(unix))]
    let (mode, dev) = (if m.permissions().readonly() { 0o444 } else { 0o666 }, 0u64);
    let mut v = json!({ "kind": kind, "size": m.len(), "mode": mode, "dev": dev });
    if hash && kind == "link" {
        let target = std::fs::read_link(path).map_err(err)?;
        v["link"] = json!(target.to_string_lossy());
    } else if hash && kind == "file" && m.len() <= most {
        use sha1::Digest;
        use std::io::Read;
        let mut file = std::fs::File::open(path).map_err(err)?;
        let size = m.len();
        let mut h = sha1::Sha1::new();
        h.update(format!("blob {size}\0").as_bytes());
        let (mut buf, mut read) = (vec![0u8; 1 << 20], 0u64);
        loop {
            let n = file.read(&mut buf).map_err(err)?;
            if n == 0 {
                break;
            }
            read += n as u64;
            h.update(&buf[..n]);
        }
        if read != size {
            return Err(format!("{path} changed while it was read"));
        }
        v["hash"] = json!(hex::encode(h.finalize()));
    }
    Ok(v)
}

/// A file of the program's own made anew where it writes what no one else is to read: 0600.
pub(crate) fn own_file(path: &std::path::Path) -> Result<std::fs::File, String> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(path).map_err(err)?;
    // (made before, with other bits: as archive.ts's chmod)
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(err)?;
    Ok(file)
}

/// As much as `source` gives up to `buf`'s length (less only at its end).
pub(crate) fn read_up_to(source: &mut dyn std::io::Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match source.read(&mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(got)
}

impl Inner {
    pub(crate) async fn run_fs_async(&self, op: &str, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            // `bytes` written into the file at `path` (station/mb src/reader remote.mbt): at `offset` (none: appended),
            // made where it is not (`exclusive`: refused where it is), never through a link (`nofollow`), cut to what
            // ends there with `truncate`, synced to the disk with `sync`; a regular file only. How long it is then.
            "fs.put" => {
                let path = PathBuf::from(str_of(a, "path")?);
                let input = bytes.unwrap_or_default();
                let offset = a.get("offset").and_then(Value::as_u64);
                let flag = |k: &str| a.get(k).and_then(Value::as_bool).unwrap_or(false);
                let (exclusive, nofollow, truncate, sync) = (flag("exclusive"), flag("nofollow"), flag("truncate"), flag("sync"));
                let mode = a.get("mode").and_then(Value::as_u64).unwrap_or(0o666) as u32;
                let size = tokio::task::spawn_blocking(move || -> Result<u64, String> {
                    use std::io::{Seek, SeekFrom, Write};
                    let mut o = std::fs::OpenOptions::new();
                    o.write(true);
                    if exclusive { o.create_new(true); } else { o.create(true); }
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::OpenOptionsExt;
                        o.mode(mode);
                        if nofollow { o.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK); }
                    }
                    #[cfg(not(unix))]
                    let _ = (mode, nofollow);
                    let mut file = o.open(&path).map_err(err)?;
                    if !file.metadata().map_err(err)?.is_file() {
                        return Err("only regular files can be transferred".into());
                    }
                    let at = match offset { Some(at) => at, None => file.seek(SeekFrom::End(0)).map_err(err)? };
                    file.seek(SeekFrom::Start(at)).map_err(err)?;
                    file.write_all(&input).map_err(err)?;
                    let end = at + input.len() as u64;
                    if truncate { file.set_len(end).map_err(err)?; }
                    if sync { file.sync_all().map_err(err)?; }
                    Ok(file.metadata().map_err(err)?.len())
                })
                .await
                .map_err(err)??;
                Ok(Answer::json(json!({ "size": size })))
            }
            // A log other processes append to, cut in place once past `cap` (station/src/ops/storage.ts
            // `rotateInPlace`): its last `keep` bytes (default `cap`) streamed through one 64 KiB buffer into
            // `<path>.1.tmp` (0600), renamed to `<path>.1`, then `<path>` truncated to 0 keeping its inode.
            "fs.rotate" => {
                let path = PathBuf::from(str_of(a, "path")?);
                let u64_of = |key: &str| -> Option<u64> {
                    let v = a.get(key)?;
                    if let Some(n) = v.as_u64() {
                        Some(n)
                    } else {
                        v.as_f64().filter(|n| n.is_finite() && *n >= 0.0).map(|n| n as u64)
                    }
                };
                let cap = u64_of("cap").ok_or_else(|| "no cap".to_string())?;
                let keep = match a.get("keep") {
                    None | Some(Value::Null) => cap,
                    Some(_) => u64_of("keep").ok_or_else(|| "invalid keep".to_string())?,
                };
                let rotated = tokio::task::spawn_blocking(move || -> Result<bool, String> {
                    use std::io::{Read, Seek, SeekFrom, Write};
                    let Ok(from) = std::fs::File::open(&path) else {
                        return Ok(false);
                    };
                    let Ok(meta) = from.metadata() else {
                        return Ok(false);
                    };
                    let size = meta.len();
                    if size <= cap {
                        return Ok(false);
                    }
                    let tmp = PathBuf::from(format!("{}.1.tmp", path.display()));
                    let backup = PathBuf::from(format!("{}.1", path.display()));
                    let run = |mut from: std::fs::File| -> Result<(), String> {
                        let mut size = size;
                        let mut to = own_file(&tmp)?;
                        let mut buf = vec![0u8; 64 * 1024];
                        let mut at = size.saturating_sub(keep);
                        from.seek(SeekFrom::Start(at)).map_err(err)?;
                        for _ in 0..2 {
                            while at < size {
                                let want = ((size - at) as usize).min(buf.len());
                                let n = match from.read(&mut buf[..want]) {
                                    Ok(n) => n,
                                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                                    Err(e) => return Err(err(e)),
                                };
                                if n == 0 {
                                    break;
                                }
                                to.write_all(&buf[..n]).map_err(err)?;
                                at += n as u64;
                            }
                            size = from.metadata().map_err(err)?.len();
                        }
                        drop(to);
                        drop(from);
                        std::fs::rename(&tmp, &backup).map_err(err)?;
                        let f = std::fs::OpenOptions::new().write(true).open(&path).map_err(err)?;
                        f.set_len(0).map_err(err)?;
                        Ok(())
                    };
                    if let Err(e) = run(from) {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(e);
                    }
                    Ok(true)
                })
                .await
                .map_err(err)??;
                Ok(Answer::json(json!(rotated)))
            }
            "storage.get" => {
                let path = storage_path(&self.dir, str_of(a, "key")?);
                let want_sha256 = a
                    .get("sha256")
                    .and_then(Value::as_str)
                    .filter(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
                    .map(str::to_owned);
                let read = self
                    .disk(move || match std::fs::read(&path) {
                        Ok(bytes) => Ok(Some(bytes)),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                        Err(e) => Err(err(e)),
                    })
                    .await?;
                match (read, want_sha256) {
                    (None, _) => Ok(Answer::json(json!({ "none": true }))),
                    (Some(bytes), None) => Ok(Answer::bytes(json!({}), bytes)),
                    (Some(bytes), Some(want)) => tokio::task::spawn_blocking(move || {
                        let digest = ring::digest::digest(&ring::digest::SHA256, &bytes);
                        if hex::encode(digest.as_ref()) == want {
                            Ok(Answer::bytes(json!({ "verified": true }), bytes))
                        } else {
                            drop(bytes);
                            Ok(Answer::json(json!({ "damaged": true })))
                        }
                    })
                    .await
                    .map_err(err)?,
                }
            }
            "storage.set" => {
                let path = storage_path(&self.dir, str_of(a, "key")?);
                let value = bytes.unwrap_or_default();
                self.disk(move || {
                    // Written aside and renamed over: a crash leaves the old value or the new one, never half.
                    // Synced through the handle it was written with: Windows syncs only a handle that may write (one
                    // opened again to read, as this did, failed every storage.set there).
                    let partial = path.with_extension("partial");
                    let mut file = create_private(&partial).map_err(err)?;
                    std::io::Write::write_all(&mut file, &value).and_then(|()| file.sync_all()).map_err(err)?;
                    drop(file);
                    std::fs::rename(&partial, &path).map_err(err)?;
                    #[cfg(unix)]
                    sync_parent_dir(&path).map_err(err)?;
                    Ok(Answer::json(json!({})))
                })
                .await
            }
            "storage.delete" => {
                let path = storage_path(&self.dir, str_of(a, "key")?);
                self.disk(move || match std::fs::remove_file(&path) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(err(e)),
                    _ => Ok(Answer::json(json!({}))),
                })
                .await
            }
            other => Err(format!("no operation {other}")),
        }
    }

    pub(crate) fn run_fs_sync(&self, op: &str, a: &Value) -> Result<Option<Value>, String> {
        // The file a key's value is kept in, for what reads it there itself (a face's file: client/core-ts
        // font-files.ts); null while none is kept.
        if op == "storage.path" {
            let path = storage_path(&self.dir, str_of(a, "key")?);
            return Ok(Some(if path.is_file() { json!(path.to_string_lossy()) } else { Value::Null }));
        }
        // A path's kind as stat (links followed) says it: "file", "dir" or "other"; null when it cannot be (none there,
        // no right): what the station's programs ask of the filesystem (station/mb src/locate), as Node's statSync does.
        // With `lstat`, the path itself as lstat says it (a link "link", not followed).
        if op == "fs.stat" {
            let path = str_of(a, "path")?;
            let lstat = a.get("lstat").and_then(Value::as_bool).unwrap_or(false);
            return Ok(Some(match if lstat { std::fs::symlink_metadata(path) } else { std::fs::metadata(path) } {
                Ok(m) if m.file_type().is_symlink() => json!("link"),
                Ok(m) if m.is_file() => json!("file"),
                Ok(m) if m.is_dir() => json!("dir"),
                Ok(_) => json!("other"),
                Err(_) => Value::Null,
            }));
        }
        // A directory's names, with their kinds as the directory says them (`types`: [name, "file" | "dir" | "link" |
        // "other"], links not followed), in Node's readdirSync's order (libuv sorts them by their bytes, but on Windows);
        // null when it cannot be read.
        // `disk`: in the order the file system gives them (Node's opendirSync, Rust's read_dir), an entry that does not
        // read ending the list rather than failing it (station/src/read/machine.ts `readDir`).
        if op == "fs.readdir" {
            let Ok(entries) = std::fs::read_dir(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            let disk = a.get("disk").and_then(Value::as_bool).unwrap_or(false);
            let mut out: Vec<(String, &str)> = Vec::new();
            for entry in entries {
                let Ok(entry) = entry else {
                    if disk {
                        break;
                    }
                    return Ok(Some(Value::Null));
                };
                let kind = match entry.file_type() {
                    Ok(t) if t.is_symlink() => "link",
                    Ok(t) if t.is_dir() => "dir",
                    Ok(t) if t.is_file() => "file",
                    _ => "other",
                };
                out.push((entry.file_name().to_string_lossy().into_owned(), kind));
            }
            if !cfg!(windows) && !disk {
                out.sort_by(|x, y| x.0.as_bytes().cmp(y.0.as_bytes()));
            }
            let types = a.get("types").and_then(Value::as_bool).unwrap_or(false);
            return Ok(Some(Value::Array(out.into_iter().map(|(name, kind)| if types { json!([name, kind]) } else { json!(name) }).collect())));
        }
        // A path with its links resolved as Node's realpathSync resolves them (each part looked at, a link's target put in
        // its place; the parts' names as given, not as the disk spells them); null when a part is not there.
        if op == "fs.realpath" {
            return Ok(Some(node_realpath(str_of(a, "path")?).map_or(Value::Null, |p| json!(p))));
        }
        // A file's text: `strict` as a TextDecoder with `fatal` reads it (a leading byte order mark dropped, none when it
        // is not UTF-8), else as Node's readFileSync(path, "utf8") does (what is not UTF-8 replaced); null when it does
        // not read.
        // A transcript read a part at a time (station/src/usage/counter.ts `readFrom`, search/sources.ts `mentions`): the
        // file as long as it was when opened, or its `.zst` (every frame, the seek table passed over) when the file is
        // not there. Each `text.next` is the next part, decoded as Buffer.toString("utf8") does: `lines` whole lines of
        // at most about 8 MB (a last line without its end left out, as readFrom leaves it), else every byte, in pieces
        // cut where a character ends. Null at the end; `text.close` lets it go.
        if op == "text.open" {
            let path = PathBuf::from(str_of(a, "path")?);
            let lines = a.get("lines").and_then(Value::as_bool).unwrap_or(false);
            let packed = PathBuf::from(format!("{}.zst", path.display()));
            let source: Box<dyn std::io::Read + Send> = match std::fs::File::open(&path) {
                Ok(file) => {
                    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
                    Box::new(std::io::Read::take(file, size))
                }
                Err(_) => match std::fs::File::open(&packed) {
                    Ok(file) => match zstd::stream::read::Decoder::new(file) {
                        Ok(d) => Box::new(d),
                        Err(_) => return Ok(Some(Value::Null)),
                    },
                    Err(_) => return Ok(Some(Value::Null)),
                },
            };
            let id = self.next.fetch_add(1, Ordering::Relaxed);
            self.texts.lock().map_err(|_| "the readers are gone".to_string())?.insert(id, TextReader { source, held: Vec::new(), lines, done: false });
            return Ok(Some(json!({ "id": id })));
        }
        if op == "text.next" {
            let id = id_of(a)?;
            let mut texts = self.texts.lock().map_err(|_| "the readers are gone".to_string())?;
            let reader = texts.get_mut(&id).ok_or_else(|| format!("no reader {id}"))?;
            return Ok(Some(reader.next().map_or(Value::Null, Value::String)));
        }
        if op == "text.close" {
            self.texts.lock().map_err(|_| "the readers are gone".to_string())?.remove(&id_of(a)?);
            return Ok(Some(Value::Null));
        }
        // A path's size and when it was last written (ms, none before 1970), links followed, as Node's statSync with
        // `bigint` says them; null when it cannot be.
        if op == "fs.meta" {
            let Ok(meta) = std::fs::metadata(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            let since = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
            let modified = since.map(|d| d.as_millis() as u64);
            // `mtime`: as Node's statSync (no `bigint`) says `mtimeMs`, its fraction of a millisecond kept.
            let mtime = since.map(|d| d.as_secs() as f64 * 1e3 + d.subsec_nanos() as f64 / 1e6);
            return Ok(Some(json!({ "size": meta.len(), "mtimeMs": modified, "mtime": mtime, "dir": meta.is_dir() })));
        }
        // The end of a file, at most `bytes` of it (up to its size when opened), decoded as TextDecoder("utf-8") does
        // (what is not UTF-8 replaced, a leading byte order mark dropped); null when it does not open.
        if op == "fs.tail" {
            use std::io::{Read, Seek, SeekFrom};
            let Ok(mut file) = std::fs::File::open(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            let most = a.get("bytes").and_then(Value::as_u64).unwrap_or(64 * 1024);
            let size = file.metadata().map(|m| m.len()).unwrap_or(most);
            let from = size.saturating_sub(most);
            let mut bytes = Vec::new();
            if file.seek(SeekFrom::Start(from)).is_ok() {
                let _ = file.take(size - from).read_to_end(&mut bytes);
            }
            let body = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
            return Ok(Some(json!(String::from_utf8_lossy(body))));
        }
        // Bytes of a file as hex, from byte `from` (0), `length` of them where it says (to its end where not), or with
        // `zstd` what the zstd frames there hold (station/mb src/history's transcripts read a piece at a time, a put-away
        // one a frame at a time); with `exact`, a file that ends before `length` is a failure. Null when it does not open.
        if op == "fs.bytes" {
            use std::io::{Read, Seek, SeekFrom};
            let Ok(mut file) = std::fs::File::open(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            let from = a.get("from").and_then(Value::as_u64).unwrap_or(0);
            let length = a.get("length").and_then(Value::as_u64);
            let mut bytes = Vec::new();
            file.seek(SeekFrom::Start(from)).map_err(err)?;
            match length {
                Some(n) => file.take(n).read_to_end(&mut bytes),
                None => file.read_to_end(&mut bytes),
            }
            .map_err(err)?;
            if a.get("exact").and_then(Value::as_bool).unwrap_or(false) && length.is_some_and(|n| (bytes.len() as u64) < n) {
                return Err("a put-away transcript ended early".into());
            }
            if a.get("zstd").and_then(Value::as_bool).unwrap_or(false) {
                bytes = zstd::decode_all(bytes.as_slice()).map_err(err)?;
            }
            return Ok(Some(json!(hex::encode(bytes))));
        }
        // A program run to its end, as Node's execFileSync runs one (station/src/read/sessions.ts `inRepositories`: `git
        // ls-files`): `command` with `args`, nothing on its stdin and its stderr let go, its stdout decoded as
        // Buffer.toString("utf8") does; null where it did not end well: not started, ended by a signal or with a code
        // not 0, still running after `timeoutMs` (killed then), or writing more than `maxBytes`.
        if op == "proc.run" {
            use std::io::Read;
            use std::process::{Command, Stdio};
            let args: Vec<String> = a.get("args").and_then(Value::as_array).map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            let timeout = std::time::Duration::from_millis(a.get("timeoutMs").and_then(Value::as_u64).unwrap_or(5000));
            let most = a.get("maxBytes").and_then(Value::as_u64).unwrap_or(1 << 20) as usize;
            // `env`: variables set besides the station's; `hex`: its stdout as hex (bytes, not words: `git cat-file`);
            // `code`: {code, out} for any end it came to (`git check-ignore`'s 1 says something), null still where it did not.
            let mut command = Command::new(str_of(a, "command")?);
            command.args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
            if let Some(env) = a.get("env").and_then(Value::as_object) {
                for (k, v) in env {
                    if let Some(v) = v.as_str() { command.env(k, v); }
                }
            }
            let Ok(mut child) = command.spawn() else {
                return Ok(Some(Value::Null));
            };
            let mut stdout = child.stdout.take().expect("piped");
            let reading = std::thread::spawn(move || {
                let mut out = Vec::new();
                let over = (&mut stdout).take(most as u64 + 1).read_to_end(&mut out).is_err() || out.len() > most;
                (out, over)
            });
            let started = std::time::Instant::now();
            let status = loop {
                match child.try_wait() {
                    Ok(Some(status)) => break Some(status),
                    Ok(None) if started.elapsed() < timeout => std::thread::sleep(std::time::Duration::from_millis(2)),
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                }
            };
            let (out, over) = reading.join().unwrap_or((Vec::new(), true));
            let said = |out: &[u8]| if a.get("hex").and_then(Value::as_bool).unwrap_or(false) { json!(hex::encode(out)) } else { json!(String::from_utf8_lossy(out)) };
            if a.get("code").and_then(Value::as_bool).unwrap_or(false) {
                return Ok(Some(match status.and_then(|s| s.code()) {
                    Some(code) if !over => json!({ "code": code, "out": said(&out) }),
                    _ => Value::Null,
                }));
            }
            return Ok(Some(match status {
                Some(s) if s.success() && !over => said(&out),
                _ => Value::Null,
            }));
        }
        // What a link points to, as Node's readlinkSync gives it; null when the path is no link or cannot be read.
        if op == "fs.readlink" {
            return Ok(Some(std::fs::read_link(str_of(a, "path")?).map_or(Value::Null, |p| json!(p.to_string_lossy()))));
        }
        // A file from byte `from` to its end, decoded as Buffer.toString("utf8") does (what is not UTF-8 replaced, a byte
        // order mark kept); null when it does not open.
        if op == "fs.from" {
            use std::io::{Read, Seek, SeekFrom};
            let Ok(mut file) = std::fs::File::open(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            let from = a.get("from").and_then(Value::as_u64).unwrap_or(0);
            let mut bytes = Vec::new();
            if file.seek(SeekFrom::Start(from)).is_err() || file.read_to_end(&mut bytes).is_err() {
                return Ok(Some(Value::Null));
            }
            return Ok(Some(json!(String::from_utf8_lossy(&bytes))));
        }
        // A file's lines as Rust's BufRead::lines with map_while(Result::ok) reads them (station/src/read/machine.ts
        // `lines`): without their "\n" or "\r\n", each decoded strictly with a leading byte order mark dropped, ending at
        // the first that is not UTF-8 or at a read that fails; at most `limit`. A line longer than `max` bytes (its "\n"
        // counted) is read as "". None when the file does not open: an empty list.
        if op == "fs.lines" {
            use std::io::Read;
            let Ok(mut file) = std::fs::File::open(str_of(a, "path")?) else { return Ok(Some(json!([]))) };
            let limit = a.get("limit").and_then(Value::as_u64).map_or(usize::MAX, |n| n as usize);
            let max = a.get("max").and_then(Value::as_u64).map_or(usize::MAX, |n| n as usize);
            let mut out: Vec<Value> = Vec::new();
            let mut pending: Vec<u8> = Vec::new();
            let mut over = false;
            // Whether more are wanted.
            let take = |line: &[u8], over: &mut bool, out: &mut Vec<Value>| -> bool {
                if *over {
                    *over = false;
                    out.push(json!(""));
                    return out.len() < limit;
                }
                let mut line = line;
                if line.last() == Some(&b'\n') {
                    line = &line[..line.len() - 1];
                }
                if line.last() == Some(&b'\r') {
                    line = &line[..line.len() - 1];
                }
                let body = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(line);
                match std::str::from_utf8(body) {
                    Ok(text) => out.push(json!(text)),
                    Err(_) => return false,
                }
                out.len() < limit
            };
            let mut chunk = vec![0u8; 1 << 16];
            loop {
                let n = match file.read(&mut chunk) {
                    Ok(n) => n,
                    Err(_) => return Ok(Some(Value::Array(out))),
                };
                if n == 0 {
                    break;
                }
                let mut start = 0;
                let keep = |part: &[u8], pending: &mut Vec<u8>, over: &mut bool| {
                    if *over {
                        return;
                    }
                    if pending.len() + part.len() > max {
                        *over = true;
                        pending.clear();
                    } else {
                        pending.extend_from_slice(part);
                    }
                };
                while let Some(nl) = chunk[start..n].iter().position(|&b| b == b'\n').map(|i| start + i) {
                    keep(&chunk[start..=nl], &mut pending, &mut over);
                    let line = std::mem::take(&mut pending);
                    start = nl + 1;
                    if !take(&line, &mut over, &mut out) {
                        return Ok(Some(Value::Array(out)));
                    }
                }
                if start < n {
                    keep(&chunk[start..n], &mut pending, &mut over);
                }
            }
            if !pending.is_empty() || over {
                take(&pending, &mut over, &mut out);
            }
            return Ok(Some(Value::Array(out)));
        }
        // What the station's programs write (station/mb src/replica, as station/src/replica/export.ts writes): `text`
        // as a whole file at `path`, zstd's frame of it with `zstd` (level 3, as Node's zstdCompressSync), written beside
        // it, synced and renamed into place, its folders made; the SHA-256 of the bytes written and how many.
        if op == "fs.write" {
            use sha2::Digest;
            let path = PathBuf::from(str_of(a, "path")?);
            let text = str_of(a, "text")?.as_bytes();
            let mode = optional_mode(a)?;
            let sync_dir = optional_bool(a, "syncDir", true)?;
            let bytes = if a.get("zstd").and_then(Value::as_bool).unwrap_or(false) { zstd::encode_all(text, 3).map_err(err)? } else { text.to_vec() };
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(err)?;
            }
            let mut random = [0u8; 4];
            getrandom::fill(&mut random).map_err(err)?;
            let tmp = PathBuf::from(format!("{}.{}.{}.tmp", path.display(), std::process::id(), hex::encode(random)));
            write_temp_exclusive(&tmp, &bytes, mode).map_err(err)?;
            if let Err(e) = std::fs::rename(&tmp, &path) {
                let _ = std::fs::remove_file(&tmp);
                return Err(err(e));
            }
            #[cfg(unix)]
            if sync_dir {
                sync_parent_dir(&path).map_err(err)?;
            }
            #[cfg(not(unix))]
            let _ = sync_dir;
            return Ok(Some(json!({ "sha256": hex::encode(sha2::Sha256::digest(&bytes)), "size": bytes.len() })));
        }
        // A file's SHA-256 (hex), read a MiB at a time; null when it does not open.
        if op == "fs.hash" {
            use sha2::Digest;
            use std::io::Read;
            let Ok(mut file) = std::fs::File::open(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            let mut hash = sha2::Sha256::new();
            let mut buf = vec![0u8; 1 << 20];
            loop {
                let n = file.read(&mut buf).map_err(err)?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            return Ok(Some(json!(hex::encode(hash.finalize()))));
        }
        // What lstat says of `path` (links not followed), as Node's lstat gives it (station/mb src/reader/dirsync.mbt): its
        // kind, size, mode, inode, and mtime and ctime in ms (seconds and nanoseconds as Node joins them); null when
        // nothing is there.
        if op == "fs.lstat" {
            let follow = match a.get("follow") {
                None => false,
                Some(v) => v.as_bool().ok_or_else(|| "follow must be a boolean".to_string())?,
            };
            let p = str_of(a, "path")?;
            let Ok(m) = (if follow { std::fs::metadata(p) } else { std::fs::symlink_metadata(p) }) else { return Ok(Some(Value::Null)) };
            let kind = if m.file_type().is_symlink() { "link" } else if m.is_file() { "file" } else if m.is_dir() { "dir" } else { "other" };
            #[cfg(unix)]
            let (mode, ino, mtime, ctime) = {
                use std::os::unix::fs::MetadataExt;
                let ms = |s: i64, ns: i64| s as f64 * 1e3 + ns as f64 / 1e6;
                (m.mode(), m.ino(), ms(m.mtime(), m.mtime_nsec()), ms(m.ctime(), m.ctime_nsec()))
            };
            #[cfg(not(unix))]
            let (mode, ino, mtime, ctime) = {
                let ms = m.modified().ok().map_or(0.0, system_time_to_ms);
                (if m.permissions().readonly() { 0o444 } else { 0o666 }, 0u64, ms, ms)
            };
            return Ok(Some(json!({ "kind": kind, "size": m.len(), "mode": mode, "ino": ino, "mtimeMs": mtime, "ctimeMs": ctime })));
        }
        // A symbolic link at `path` naming `target`.
        if op == "fs.symlink" {
            let (target, path) = (str_of(a, "target")?, str_of(a, "path")?);
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, path).map_err(err)?;
            #[cfg(windows)]
            std::os::windows::fs::symlink_file(target, path).map_err(err)?;
            return Ok(Some(Value::Null));
        }
        // The permission bits of `path` set to `mode` (chmodSync); nothing where the system has none.
        if op == "fs.chmod" {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = a.get("mode").and_then(Value::as_u64).ok_or("mode is required")? as u32;
                std::fs::set_permissions(str_of(a, "path")?, std::fs::Permissions::from_mode(mode)).map_err(err)?;
            }
            return Ok(Some(Value::Null));
        }
        // A hard link `to` of `from`: false when `to` is there already (EEXIST), true when made.
        if op == "fs.link" {
            return match std::fs::hard_link(str_of(a, "from")?, str_of(a, "to")?) {
                Ok(()) => Ok(Some(json!(true))),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(Some(json!(false))),
                Err(e) => Err(err(e)),
            };
        }
        // A file's content id as Git has it (sha1 of "blob <size>\0" and its bytes), read a MiB at a time; `size` is what
        // it is to be, refused when it reads otherwise (changed while read). Null when it does not open.
        if op == "fs.gitblob" {
            use sha1::Digest;
            use std::io::Read;
            let Ok(mut file) = std::fs::File::open(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            let size = a.get("size").and_then(Value::as_u64).ok_or("size is required")?;
            let mut hash = sha1::Sha1::new();
            hash.update(format!("blob {size}\0").as_bytes());
            let (mut buf, mut read) = (vec![0u8; 1 << 20], 0u64);
            loop {
                let n = file.read(&mut buf).map_err(err)?;
                if n == 0 {
                    break;
                }
                read += n as u64;
                hash.update(&buf[..n]);
            }
            if read != size {
                return Err(format!("{} changed while it was read", str_of(a, "path")?));
            }
            return Ok(Some(json!(hex::encode(hash.finalize()))));
        }
        // What lstat says of each of `paths` (`follow`: stat, a link followed), 8 at a time, in their order: null where
        // nothing is there, else {kind, size, mode, dev} (dev 0 where the system has none: Windows, where a folder
        // mounted in another is a link, not followed). With `hash`, a file's Git blob id too (`hash`, of one of `most`
        // bytes at most), a link's target (`link`): what a directory sync lists of the files it sends
        // (station/mb src/reader/dirsync.mbt `scan`). A file that reads otherwise than its size, or a link that does
        // not read, fails it.
        if op == "fs.scan" {
            let paths: Vec<String> = a.get("paths").and_then(Value::as_array).map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            let follow = a.get("follow").and_then(Value::as_bool).unwrap_or(false);
            let hash = a.get("hash").and_then(Value::as_bool).unwrap_or(false);
            let most = a.get("most").and_then(Value::as_u64).unwrap_or(u64::MAX);
            let next = std::sync::atomic::AtomicUsize::new(0);
            let mut out: Vec<Option<Result<Value, String>>> = (0..paths.len()).map(|_| None).collect();
            let slots: Vec<Mutex<&mut Option<Result<Value, String>>>> = out.iter_mut().map(Mutex::new).collect();
            std::thread::scope(|s| {
                for _ in 0..paths.len().min(8) {
                    s.spawn(|| loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= paths.len() {
                            break;
                        }
                        **slots[i].lock().unwrap() = Some(scan_one(&paths[i], follow, hash, most));
                    });
                }
            });
            drop(slots);
            let mut values = Vec::with_capacity(out.len());
            for v in out {
                values.push(v.unwrap_or(Ok(Value::Null))?);
            }
            return Ok(Some(Value::Array(values)));
        }
        // A folder made where it is not; with `recursive` (default true), its parents too (`mkdirSync`'s `recursive`).
        if op == "fs.mkdir" {
            let path = str_of(a, "path")?;
            let recursive = a.get("recursive").and_then(Value::as_bool).unwrap_or(true);
            if recursive {
                std::fs::create_dir_all(path).map_err(err)?;
            } else {
                std::fs::create_dir(path).map_err(|e| {
                    if e.kind() == std::io::ErrorKind::AlreadyExists {
                        format!("EEXIST: file already exists, mkdir '{path}'")
                    } else {
                        err(e)
                    }
                })?;
            }
            return Ok(Some(Value::Null));
        }
        // Update access and modification timestamps of a file or directory (used by OAuth lock heartbeats).
        if op == "fs.utimes" {
            let path = str_of(a, "path")?;
            let mtime_ms = a
                .get("mtimeMs")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .ok_or_else(|| "no mtimeMs".to_string())?;
            let atime_ms = a
                .get("atimeMs")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .unwrap_or(mtime_ms);
            #[cfg(unix)]
            {
                let to_ts = |ms: f64| -> libc::timespec {
                    let secs_f = (ms / 1000.0).floor();
                    let mut sec = secs_f as i64;
                    let mut nsec = ((ms - secs_f * 1000.0) * 1_000_000.0).round() as i64;
                    if nsec >= 1_000_000_000 {
                        sec += 1;
                        nsec -= 1_000_000_000;
                    } else if nsec < 0 {
                        sec -= 1;
                        nsec += 1_000_000_000;
                    }
                    libc::timespec { tv_sec: sec as libc::time_t, tv_nsec: nsec as _ }
                };
                let c_path = std::ffi::CString::new(path).map_err(|_| format!("invalid path: {path}"))?;
                let times = [to_ts(atime_ms), to_ts(mtime_ms)];
                let rc = unsafe { libc::utimensat(libc::AT_FDCWD, c_path.as_ptr(), times.as_ptr(), 0) };
                if rc != 0 {
                    return Err(err(std::io::Error::last_os_error()));
                }
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                let to_time = |ms: f64| -> Result<std::time::SystemTime, String> {
                    if ms >= 0.0 {
                        std::time::UNIX_EPOCH
                            .checked_add(std::time::Duration::from_secs_f64(ms / 1000.0))
                            .ok_or_else(|| "time out of range".to_string())
                    } else {
                        std::time::UNIX_EPOCH
                            .checked_sub(std::time::Duration::from_secs_f64(-ms / 1000.0))
                            .ok_or_else(|| "time out of range".to_string())
                    }
                };
                let file = std::fs::OpenOptions::new()
                    .access_mode(0x0100) // FILE_WRITE_ATTRIBUTES
                    .custom_flags(0x02000000) // FILE_FLAG_BACKUP_SEMANTICS
                    .open(path)
                    .map_err(err)?;
                let times = std::fs::FileTimes::new()
                    .set_accessed(to_time(atime_ms)?)
                    .set_modified(to_time(mtime_ms)?);
                file.set_times(times).map_err(err)?;
            }
            return Ok(Some(Value::Null));
        }
        // What is at `path` let go, a folder with all it holds with `recursive`; nothing there is no failure (rmSync's
        // `force`).
        if op == "fs.remove" {
            let path = PathBuf::from(str_of(a, "path")?);
            let recursive = a.get("recursive").and_then(Value::as_bool).unwrap_or(false);
            let gone = match std::fs::symlink_metadata(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e),
                Ok(m) if m.is_dir() && recursive => std::fs::remove_dir_all(&path),
                Ok(m) if m.is_dir() => std::fs::remove_dir(&path),
                Ok(_) => std::fs::remove_file(&path),
            };
            return gone.map(|_| Some(Value::Null)).map_err(err);
        }
        if op == "fs.rename" {
            let from = PathBuf::from(str_of(a, "from")?);
            let to = PathBuf::from(str_of(a, "to")?);
            let sync_dir = optional_bool(a, "syncDir", false)?;
            std::fs::rename(&from, &to).map_err(err)?;
            #[cfg(unix)]
            if sync_dir {
                sync_parent_dir(&to).map_err(err)?;
                if from.parent() != to.parent() {
                    sync_parent_dir(&from).map_err(err)?;
                }
            }
            #[cfg(not(unix))]
            let _ = sync_dir;
            return Ok(Some(Value::Null));
        }
        if op == "fs.copy" {
            std::fs::copy(str_of(a, "from")?, str_of(a, "to")?).map_err(err)?;
            return Ok(Some(Value::Null));
        }
        if op == "fs.clone" {
            let from = str_of(a, "from")?;
            let to = str_of(a, "to")?;
            let excl = a.get("excl").and_then(Value::as_bool).unwrap_or(false);
            #[cfg(any(feature = "station", test))]
            {
                match crate::station_fs::clone_file_rs(from, to, excl) {
                    Ok(1) => return Ok(Some(json!({ "kind": "cow" }))),
                    Ok(_) => return Ok(Some(json!({ "kind": "copy" }))),
                    Err(rc) => return Err(format!("fs.clone failed (rc={rc})")),
                }
            }
            #[cfg(not(any(feature = "station", test)))]
            {
                let _ = excl;
                std::fs::copy(from, to).map_err(err)?;
                return Ok(Some(json!({ "kind": "copy" })));
            }
        }
        if op == "fs.clone_verified" {
            let donor_root = str_of(a, "donorRoot")?;
            let donor_rel = str_of(a, "donorRel")?;
            let size = a
                .get("size")
                .and_then(Value::as_i64)
                .ok_or_else(|| "size is required".to_string())?;
            let hash = str_of(a, "hash")?;
            let blobs_dir = str_of(a, "blobsDir")?;
            let tmp_name = str_of(a, "tmpName")?;
            #[cfg(any(feature = "station", test))]
            {
                let rc = crate::station_fs::clone_verified_rs(
                    donor_root, donor_rel, size, hash, blobs_dir, tmp_name,
                );
                return match rc {
                    1 => Ok(Some(json!({ "ok": true, "kind": "cow" }))),
                    2 => Ok(Some(json!({ "ok": true, "kind": "copy" }))),
                    0 => Ok(Some(json!({ "ok": false, "kind": "miss" }))),
                    _ => Err(format!("fs.clone_verified failed (rc={rc})")),
                };
            }
            #[cfg(not(any(feature = "station", test)))]
            {
                let _ = (donor_root, donor_rel, size, hash, blobs_dir, tmp_name);
                return Ok(Some(json!({ "ok": false, "kind": "miss" })));
            }
        }
        if op == "fs.reuse_donors" {
            let room_dir = str_of(a, "room")?;
            let self_mirror = str_of(a, "selfMirror")?;
            let mut wanted: Vec<(String, i64)> = Vec::new();
            if let Some(arr) = a.get("wanted").and_then(Value::as_array) {
                for it in arr {
                    if let Some(pair) = it.as_array() {
                        if pair.len() >= 2 {
                            if let (Some(h), Some(sz)) = (pair[0].as_str(), pair[1].as_i64()) {
                                wanted.push((h.to_string(), sz));
                            }
                        }
                    }
                }
            }
            let max_wall_ms = a.get("maxWallMs").and_then(Value::as_u64);
            #[cfg(any(feature = "station", test))]
            {
                return Ok(Some(crate::worktree_warm::find_room_donors_rs(
                    std::path::Path::new(room_dir),
                    self_mirror,
                    &wanted,
                    max_wall_ms,
                )));
            }
            #[cfg(not(any(feature = "station", test)))]
            {
                let _ = (room_dir, self_mirror, wanted, max_wall_ms);
                return Ok(Some(json!({})));
            }
        }
        if op == "fs.read" {
            let Ok(mut bytes) = std::fs::read(str_of(a, "path")?) else { return Ok(Some(Value::Null)) };
            // `zstd`: a file that is zstd's frames, read as what they hold (a copy's batch: station/mb src/replica).
            if a.get("zstd").and_then(Value::as_bool).unwrap_or(false) {
                bytes = zstd::decode_all(bytes.as_slice()).map_err(err)?;
            }
            if a.get("strict").and_then(Value::as_bool).unwrap_or(false) {
                let body = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
                return Ok(Some(std::str::from_utf8(body).map_or(Value::Null, |s| json!(s))));
            }
            return Ok(Some(json!(String::from_utf8_lossy(&bytes))));
        }
        Ok(None)
    }
}

/// Parse an optional Unix permission mode (`0..=0o777`). Missing is `Ok(None)`; any present value that is not a
/// non-negative integer in `0..=0o777` (e.g. a string like `"0600"`, negative, float, null, or out-of-range) fails
/// before touching the filesystem so callers never silently fall back to umask defaults.
pub(crate) fn optional_mode(a: &Value) -> Result<Option<u32>, String> {
    let Some(v) = a.get("mode") else { return Ok(None) };
    let m = v.as_u64().filter(|&m| m <= 0o777).ok_or_else(|| "mode must be an integer 0..=0o777".to_string())?;
    Ok(Some(m as u32))
}

/// Parse an optional boolean field, failing closed on non-boolean values before touching disk.
pub(crate) fn optional_bool(a: &Value, key: &str, default: bool) -> Result<bool, String> {
    let Some(v) = a.get(key) else { return Ok(default) };
    v.as_bool().ok_or_else(|| format!("{key} must be a boolean"))
}

/// Fsync `path`'s parent directory so a preceding `rename()` entry survives power loss / hard reboot
/// (required on Btrfs/XFS/ext4 where `fsync(file)` only persists the pre-rename dentry).
/// Permission / unsupported-operation errors (e.g. write-only dirs, SMB/FUSE/virtual mounts) are
/// ignored after `rename()` has already succeeded so we never fail a completed atomic publish or
/// trigger a spurious rename retry; real storage errors (such as EIO/ENOSPC/EDQUOT) still propagate.
#[cfg(unix)]
pub(crate) fn sync_parent_dir(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => std::path::Path::new("."),
    };
    let is_ignorable = |e: &std::io::Error| {
        // On Linux `ENOTSUP == EOPNOTSUPP`, whereas on macOS they are distinct errno values.
        #[allow(unreachable_patterns)]
        matches!(
            e.raw_os_error(),
            Some(
                libc::EINVAL
                    | libc::EROFS
                    | libc::EBADF
                    | libc::ENOTSUP
                    | libc::EOPNOTSUPP
                    | libc::ENOSYS
                    | libc::EPERM
                    | libc::EACCES
            )
        )
    };
    let file = match std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY).open(dir) {
        Ok(f) => f,
        Err(e) if is_ignorable(&e) => return Ok(()),
        Err(e) => return Err(e),
    };
    match file.sync_all() {
        Ok(()) => Ok(()),
        Err(e) if is_ignorable(&e) => Ok(()),
        Err(e) => Err(e),
    }
}

/// Exclusively create `tmp`, apply optional Unix `mode`, write `bytes`, and fsync. Only removes `tmp` if creation
/// succeeded and a subsequent step failed — never removes a pre-existing file when `open` returns `AlreadyExists`.
pub(crate) fn write_temp_exclusive(tmp: &std::path::Path, bytes: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    if let Some(m) = mode {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(m);
    }
    let mut file = opts.open(tmp)?;
    let res = (|| {
        #[cfg(unix)]
        if let Some(m) = mode {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(m))?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        file.write_all(bytes)?;
        file.sync_all()
    })();
    if let Err(e) = res {
        drop(file);
        let _ = std::fs::remove_file(tmp);
        return Err(e);
    }
    Ok(())
}

/// Convert a `SystemTime` to signed fractional Unix milliseconds matching Unix/libuv/Node's
/// `sec * 1e3 + nsec / 1e6` formula, including pre-1970 negative timestamps (floor-borrowed seconds).
#[cfg_attr(unix, allow(dead_code))]
pub(crate) fn system_time_to_ms(t: std::time::SystemTime) -> f64 {
    match t.duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => (d.as_secs() as f64) * 1000.0 + (d.subsec_nanos() as f64) / 1e6,
        Err(e) => {
            let d = e.duration();
            let (secs, nanos) = if d.subsec_nanos() == 0 {
                (-(d.as_secs() as i64), 0u32)
            } else {
                (-(d.as_secs() as i64) - 1, 1_000_000_000u32 - d.subsec_nanos())
            };
            (secs as f64) * 1000.0 + (nanos as f64) / 1e6
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{TEXT_PART, TextReader, system_time_to_ms};
    use std::time::{Duration, UNIX_EPOCH};

    fn lines_of(bytes: Vec<u8>) -> TextReader {
        TextReader { source: Box::new(std::io::Cursor::new(bytes)), held: Vec::new(), lines: true, done: false }
    }

    #[test]
    fn text_lines_end_a_part_at_the_last_line_end_in_its_window() {
        let mut r = lines_of(b"one\ntwo\nthree\nrest".to_vec());
        assert_eq!(r.next().as_deref(), Some("one\ntwo\nthree\n"));
        // (an unended last line is not given, as before)
        assert_eq!(r.next(), None);
        assert_eq!(r.next(), None);
    }

    #[test]
    fn text_lines_give_a_line_longer_than_two_parts_whole() {
        let long = 2 * TEXT_PART + 123;
        let mut bytes = vec![b'x'; long];
        bytes.extend_from_slice(b"\nshort\n");
        let mut r = lines_of(bytes);
        let part = r.next().expect("the long line");
        assert_eq!(part.len(), long + 1);
        assert!(part.ends_with("x\n") && part.bytes().filter(|&b| b == b'\n').count() == 1);
        assert_eq!(r.next().as_deref(), Some("short\n"));
        assert_eq!(r.next(), None);
    }

    #[test]
    fn text_lines_cut_at_a_line_end_on_either_side_of_the_window_edge() {
        // (the last byte of the window)
        let mut bytes = vec![b'a'; TEXT_PART - 1];
        bytes.extend_from_slice(b"\nb\n");
        let mut r = lines_of(bytes);
        assert_eq!(r.next().map(|p| p.len()), Some(TEXT_PART));
        assert_eq!(r.next().as_deref(), Some("b\n"));
        assert_eq!(r.next(), None);
        // (the first byte past it)
        let mut bytes = vec![b'a'; TEXT_PART];
        bytes.extend_from_slice(b"\nb\n");
        let mut r = lines_of(bytes);
        assert_eq!(r.next().map(|p| p.len()), Some(TEXT_PART + 1));
        assert_eq!(r.next().as_deref(), Some("b\n"));
        assert_eq!(r.next(), None);
    }

    #[test]
    fn text_lines_give_nothing_for_an_unended_line_longer_than_a_part() {
        let mut bytes = b"head\n".to_vec();
        bytes.extend(vec![b'y'; 2 * TEXT_PART + 7]);
        let mut r = lines_of(bytes);
        assert_eq!(r.next().as_deref(), Some("head\n"));
        assert_eq!(r.next(), None);
        assert_eq!(r.next(), None);
    }

    #[test]
    fn system_time_to_ms_matches_node_signed_and_fractional_precision() {
        assert_eq!(system_time_to_ms(UNIX_EPOCH), 0.0);
        assert_eq!(system_time_to_ms(UNIX_EPOCH - Duration::from_millis(500)), -500.0);
        // 100 ns = 1 Windows FILETIME tick; matches Node v24.22.1 (-1 * 1000 + 999_999_900 / 1e6)
        assert_eq!(
            system_time_to_ms(UNIX_EPOCH - Duration::from_nanos(100)).to_bits(),
            ((-1.0_f64) * 1000.0 + 999_999_900.0_f64 / 1e6).to_bits()
        );
        assert_eq!(system_time_to_ms(UNIX_EPOCH - Duration::from_millis(1001)), -1001.0);
        let pos = UNIX_EPOCH + Duration::new(1_700_000_000, 600);
        assert_eq!(system_time_to_ms(pos), 1_700_000_000_000.0005);
    }
}
