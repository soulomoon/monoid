//! Bounded append-only JSONL audit log at `<data>/rescue/audit.log` (2 × 5 MiB cap).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

const MAX_AUDIT_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry<'a> {
    pub ts_ms: u64,
    pub remote_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<&'a str>,
    pub admitted: bool,
    pub op: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'a str>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'a str>,
}

pub struct AuditLog {
    path: PathBuf,
    rotated: PathBuf,
    max_bytes: u64,
    mu: Mutex<()>,
}

impl AuditLog {
    pub fn new(data: &Path) -> Self {
        let dir = data.join("rescue");
        Self {
            path: dir.join("audit.log"),
            rotated: dir.join("audit.log.1"),
            max_bytes: MAX_AUDIT_BYTES,
            mu: Mutex::new(()),
        }
    }

    #[cfg(test)]
    fn with_limit(data: &Path, max_bytes: u64) -> Self {
        let mut log = Self::new(data);
        log.max_bytes = max_bytes;
        log
    }

    pub fn record(&self, mut entry: AuditEntry<'_>) {
        if entry.ts_ms == 0 {
            entry.ts_ms = now_ms();
        }
        let Ok(mut line) = serde_json::to_string(&entry) else {
            return;
        };
        line.push('\n');

        let _guard = self.mu.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(meta) = fs::metadata(&self.path) {
            if meta.len() + line.len() as u64 > self.max_bytes {
                let _ = fs::rename(&self.path, &self.rotated);
            }
        }
        let mut opts = OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        if let Ok(mut f) = opts.open(&self.path) {
            let _ = f.write_all(line.as_bytes());
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_rotates_audit_log() {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-audit-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();

        let log = AuditLog::with_limit(&dir, 200);
        for i in 0..5 {
            log.record(AuditEntry {
                ts_ms: 1000 + i,
                remote_id: "aa",
                workspace: Some("ws-1"),
                path: Some("direct"),
                admitted: true,
                op: "diag",
                summary: Some("ok"),
                reason: Some("primary wedged"),
                ok: true,
                exit_code: None,
                ms: 3,
                error: None,
            });
        }
        assert!(dir.join("rescue/audit.log").exists());
        assert!(dir.join("rescue/audit.log.1").exists());
        let logged = fs::read_to_string(dir.join("rescue/audit.log")).unwrap();
        assert!(logged.contains("\"path\":\"direct\""));
        let _ = fs::remove_dir_all(&dir);
    }
}
