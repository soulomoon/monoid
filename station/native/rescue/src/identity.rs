//! Rescue daemon identity (`<data>/rescue/secret.key`, `<data>/rescue/node_id`),
//! directory layout, and single-instance lock (`<data>/rescue/rescue.lock`).

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use iroh::SecretKey;

/// Domain-separated binding prefix signed by the main station's `<data>/mesh/secret.key`:
/// `format!("{BIND_PREFIX}{station_id}{rescue_id}")` (raw bytes with NUL separator).
#[cfg(test)]
pub const BIND_PREFIX: &str = "stillfail-rescue-bind-v1\0";

pub fn rescue_dir(data: &Path) -> PathBuf {
    data.join("rescue")
}

pub fn secret_key_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("secret.key")
}

pub fn node_id_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("node_id")
}

pub fn direct_addrs_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("direct_addrs.json")
}

/// The station's relay token handed on to this daemon, which the station writes as each comes (Node
/// `station/src/rescue/trust.ts` `RescueRelayToken`, Pion `daemon_rescue.pion` `rescue_hand_relay_token`):
/// the daemon never reads the station's key.
pub fn relay_token_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("relay-token")
}

/// The longest relay token file read.
const RELAY_TOKEN_MOST: u64 = 8192;

/// The relay token the station handed on (`relay_token_path`): none where there is none, or it is a link, not a plain
/// file, too long, empty or not one line of ASCII.
pub fn read_relay_token(data: &Path) -> Option<String> {
    let path = relay_token_path(data);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.file_type().is_file() || meta.len() > RELAY_TOKEN_MOST {
        return None;
    }
    let token = fs::read_to_string(&path).ok()?.trim().to_string();
    (!token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic())).then_some(token)
}

pub fn lock_path(data: &Path) -> PathBuf {
    rescue_dir(data).join("rescue.lock")
}

/// Atomically writes `<data>/rescue/direct_addrs.json` (`0600`) with this daemon's
/// validated local UDP bind addresses so the co-located main station can sign a
/// backward-compatible `binding v2` for `describe` without ever mixing its own ports.
pub fn write_direct_addrs(
    data: &Path,
    rescue_id: &str,
    addrs: &[std::net::SocketAddr],
    written_at_ms: u64,
) -> io::Result<()> {
    ensure_rescue_dir(data)?;
    let list: Vec<String> = addrs.iter().map(ToString::to_string).collect();
    let payload = serde_json::json!({
        "v": 1,
        "rescueId": rescue_id,
        "writtenAtMs": written_at_ms,
        "addrs": list,
    });
    let body = format!("{payload}\n");
    write_atomic_private(&direct_addrs_path(data), body.as_bytes())
}

pub fn ensure_rescue_dir(data: &Path) -> io::Result<PathBuf> {
    let dir = rescue_dir(data);
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

pub fn write_atomic_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent"))?;
    fs::create_dir_all(parent)?;
    let mut rand = [0u8; 8];
    let _ = getrandom::fill(&mut rand);
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        hex::encode(rand)
    ));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp)?;
    let write_res = (|| -> io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// Loads or creates `<data>/rescue/secret.key` (32 raw Ed25519 seed bytes, mode 0600)
/// and ensures `<data>/rescue/node_id` contains its 64-hex lowercase EndpointId.
pub fn load_or_create_identity(data: &Path) -> io::Result<(SecretKey, String)> {
    ensure_rescue_dir(data)?;
    let key_path = secret_key_path(data);
    let key = if key_path.exists() {
        let meta = fs::symlink_metadata(&key_path)?;
        if meta.file_type().is_symlink() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "rescue secret.key must not be a symlink",
            ));
        }
        let raw = fs::read(&key_path)?;
        let seed: [u8; 32] = raw.try_into().map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "rescue secret.key must be exactly 32 bytes",
            )
        })?;
        SecretKey::from_bytes(&seed)
    } else {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).map_err(|e| io::Error::other(format!("getrandom failed: {e}")))?;
        write_atomic_private(&key_path, &seed)?;
        SecretKey::from_bytes(&seed)
    };
    let node_id = hex::encode(key.public().as_bytes());
    let id_path = node_id_path(data);
    let need_write = match fs::read_to_string(&id_path) {
        Ok(s) => s.trim() != node_id,
        Err(_) => true,
    };
    if need_write {
        write_atomic_private(&id_path, format!("{node_id}\n").as_bytes())?;
    }
    Ok((key, node_id))
}

/// Validates a 64-character lowercase hex node id.
pub fn is_valid_node_id(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Formats the domain-separated binding payload for `(station_id, rescue_id)`.
#[cfg(test)]
pub fn binding_payload(station_id: &str, rescue_id: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(BIND_PREFIX.len() + station_id.len() + rescue_id.len());
    out.extend_from_slice(BIND_PREFIX.as_bytes());
    out.extend_from_slice(station_id.as_bytes());
    out.extend_from_slice(rescue_id.as_bytes());
    out
}

/// Acquires an exclusive non-blocking lock on `<data>/rescue/rescue.lock`.
/// Returns `Ok(None)` when another `stillfail-rescue` instance already holds it.
pub fn acquire_lock(data: &Path) -> io::Result<Option<File>> {
    ensure_rescue_dir(data)?;
    let path = lock_path(data);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

/// Gives the lock back now. Closing the file alone does not: a child started meanwhile keeps a copy of the
/// descriptor, and with it the lock, until its own `exec`, and the next instance would find the lock held.
pub fn release_lock(file: File) {
    let _ = file.unlock();
}

/// Acquires `<data>/rescue/rescue.lock`, retrying up to `max_wait` on contention
/// (used during self-relaunch handover on Windows where the old process spawns the new one before exiting).
pub fn acquire_lock_with_wait(data: &Path, max_wait: std::time::Duration) -> io::Result<Option<File>> {
    let deadline = std::time::Instant::now() + max_wait;
    loop {
        match acquire_lock(data)? {
            Some(f) => return Ok(Some(f)),
            None if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            None => return Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-id-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_the_relay_token_the_station_handed_on() {
        let data = temp_data("relay-token");
        ensure_rescue_dir(&data).unwrap();
        assert_eq!(read_relay_token(&data), None, "none written");
        fs::write(relay_token_path(&data), "h.p.s~sig\n").unwrap();
        assert_eq!(read_relay_token(&data).as_deref(), Some("h.p.s~sig"));
        fs::write(relay_token_path(&data), "two words\n").unwrap();
        assert_eq!(read_relay_token(&data), None, "not one token");
        fs::write(relay_token_path(&data), "a".repeat(9000)).unwrap();
        assert_eq!(read_relay_token(&data), None, "too long");
        #[cfg(unix)]
        {
            let real = data.join("real-token");
            fs::write(&real, "h.p.s~sig").unwrap();
            fs::remove_file(relay_token_path(&data)).unwrap();
            std::os::unix::fs::symlink(&real, relay_token_path(&data)).unwrap();
            assert_eq!(read_relay_token(&data), None, "a link");
        }
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn creates_and_reloads_stable_identity_and_node_id() {
        let data = temp_data("stable");
        let (k1, id1) = load_or_create_identity(&data).unwrap();
        assert!(is_valid_node_id(&id1));
        assert_eq!(fs::read_to_string(node_id_path(&data)).unwrap().trim(), id1);

        let (k2, id2) = load_or_create_identity(&data).unwrap();
        assert_eq!(id1, id2);
        assert_eq!(k1.to_bytes(), k2.to_bytes());

        let payload = binding_payload("aaaa", &id1);
        assert!(payload.starts_with(b"stillfail-rescue-bind-v1\0aaaa"));
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn lock_prevents_second_instance() {
        let data = temp_data("lock");
        let l1 = acquire_lock(&data).unwrap();
        assert!(l1.is_some());
        let l2 = acquire_lock(&data).unwrap();
        assert!(l2.is_none());
        release_lock(l1.unwrap());
        let l3 = acquire_lock(&data).unwrap();
        assert!(l3.is_some());
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn rejects_invalid_key_length() {
        let data = temp_data("badlen");
        ensure_rescue_dir(&data).unwrap();
        fs::write(secret_key_path(&data), b"too-short").unwrap();
        assert!(load_or_create_identity(&data).is_err());
        let _ = fs::remove_dir_all(&data);
    }
}
