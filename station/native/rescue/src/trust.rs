//! Offline fail-closed peer admission backed by `<data>/rescue/trust.json`
//! (with automatic fallback to `trust.json.bak` if the primary file is corrupt).

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use crate::identity::is_valid_node_id;

pub const TRUST_VERSION: u32 = 1;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTrust {
    pub id: String,
    #[serde(default)]
    pub rig: bool,
    #[serde(default)]
    pub safe_mode: bool,
    #[serde(default)]
    pub allowed_peers: Vec<String>,
    #[serde(default)]
    pub relays: Vec<String>,
    #[serde(default)]
    pub disabled_relays: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrustSnapshot {
    pub v: u32,
    #[serde(default)]
    pub updated_at: u64,
    pub station_id: String,
    #[serde(default)]
    pub workspaces: Vec<WorkspaceTrust>,
    #[serde(default)]
    pub ours_off: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Admission {
    Allowed { workspace: String },
    Denied(&'static str),
}

impl TrustSnapshot {
    pub fn validate(&self) -> Result<(), String> {
        if self.v != TRUST_VERSION {
            return Err(format!("unsupported trust.json version {}", self.v));
        }
        if !is_valid_node_id(&self.station_id) {
            return Err("invalid stationId in trust.json".to_string());
        }
        for ws in &self.workspaces {
            if ws.id.is_empty() {
                return Err("empty workspace id in trust.json".to_string());
            }
            for peer in &ws.allowed_peers {
                if !is_valid_node_id(peer) {
                    return Err(format!("invalid peer id in workspace {}", ws.id));
                }
            }
        }
        Ok(())
    }

    /// Evaluates whether `remote_id` (authenticated Ed25519 hex node id) is authorized.
    /// Strict rules:
    /// - Never admits self (`station_id`).
    /// - Never admits peers through any workspace where this machine is a `rig` (`ws.rig == true`).
    /// - Admits only if `remote_id` appears in `allowed_peers` of at least one whole-station workspace.
    pub fn admit(&self, remote_id: &str) -> Admission {
        let peer = remote_id.to_ascii_lowercase();
        if !is_valid_node_id(&peer) {
            return Admission::Denied("invalid remote id");
        }
        if peer == self.station_id {
            return Admission::Denied("self connection refused");
        }
        let mut saw_rig_only = false;
        for ws in &self.workspaces {
            if ws.rig {
                if ws.allowed_peers.iter().any(|p| p == &peer) {
                    saw_rig_only = true;
                }
                continue;
            }
            if ws.allowed_peers.iter().any(|p| p == &peer) {
                return Admission::Allowed {
                    workspace: ws.id.clone(),
                };
            }
        }
        if saw_rig_only {
            Admission::Denied("rig workspace refused")
        } else {
            Admission::Denied("peer not in allowed workspace roster")
        }
    }

    /// Computes deduplicated active relay URLs across non-rig workspaces, excluding relays
    /// disabled across every non-rig workspace.
    pub fn effective_relays(&self) -> Vec<String> {
        let active_ws: Vec<&WorkspaceTrust> = self.workspaces.iter().filter(|w| !w.rig).collect();
        if active_ws.is_empty() {
            return Vec::new();
        }
        let mut disabled_all: HashSet<String> = active_ws[0]
            .disabled_relays
            .iter()
            .map(|u| normalize_relay(u))
            .collect();
        for ws in &active_ws[1..] {
            let set: HashSet<String> = ws.disabled_relays.iter().map(|u| normalize_relay(u)).collect();
            disabled_all.retain(|u| set.contains(u));
        }
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for ws in &active_ws {
            for u in &ws.relays {
                let norm = normalize_relay(u);
                if norm.is_empty() || disabled_all.contains(&norm) || !seen.insert(norm) {
                    continue;
                }
                out.push(u.clone());
            }
        }
        out
    }
}

fn normalize_relay(u: &str) -> String {
    u.trim().trim_end_matches('/').to_ascii_lowercase()
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    Some(FileStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        ino: std::os::unix::fs::MetadataExt::ino(&meta),
    })
}

fn load_valid_file(path: &Path) -> Option<TrustSnapshot> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let snap: TrustSnapshot = serde_json::from_str(&raw).ok()?;
    snap.validate().ok()?;
    Some(snap)
}

#[derive(Default)]
struct CachedTrust {
    primary_stamp: Option<FileStamp>,
    backup_stamp: Option<FileStamp>,
    snapshot: Option<TrustSnapshot>,
}

/// Hot-reloading offline trust store. Fails closed whenever neither `trust.json`
/// nor `trust.json.bak` can be parsed and validated.
pub struct TrustStore {
    primary: PathBuf,
    backup: PathBuf,
    cache: Mutex<CachedTrust>,
}

impl TrustStore {
    pub fn new(data: &Path) -> Self {
        let dir = data.join("rescue");
        Self {
            primary: dir.join("trust.json"),
            backup: dir.join("trust.json.bak"),
            cache: Mutex::new(CachedTrust::default()),
        }
    }

    pub fn snapshot(&self) -> Option<TrustSnapshot> {
        let p_stamp = file_stamp(&self.primary);
        let b_stamp = file_stamp(&self.backup);
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if guard.primary_stamp == p_stamp && guard.backup_stamp == b_stamp {
            return guard.snapshot.clone();
        }
        let loaded = load_valid_file(&self.primary).or_else(|| load_valid_file(&self.backup));
        guard.primary_stamp = p_stamp;
        guard.backup_stamp = b_stamp;
        guard.snapshot = loaded.clone();
        loaded
    }

    pub fn admit(&self, remote_id: &str) -> Admission {
        match self.snapshot() {
            Some(snap) => snap.admit(remote_id),
            None => Admission::Denied("no valid trust.json available (fail-closed)"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_id(b: u8) -> String {
        hex::encode([b; 32])
    }

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-trust-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();
        dir
    }

    fn sample_snap(self_id: &str, peer_id: &str, rig: bool) -> TrustSnapshot {
        TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1_795_898_000_000,
            station_id: self_id.to_string(),
            workspaces: vec![WorkspaceTrust {
                id: "ws-main".to_string(),
                rig,
                safe_mode: true,
                allowed_peers: vec![peer_id.to_string()],
                relays: vec!["https://relay-a.still.fail/".to_string()],
                disabled_relays: vec![],
            }],
            ours_off: false,
        }
    }

    #[test]
    fn admits_whole_station_peer_and_refuses_unknown_self_and_rig() {
        let me = hex_id(0x11);
        let peer = hex_id(0x22);
        let stranger = hex_id(0x33);
        let snap = sample_snap(&me, &peer, false);
        assert_eq!(snap.admit(&peer), Admission::Allowed { workspace: "ws-main".into() });
        assert!(matches!(snap.admit(&stranger), Admission::Denied(_)));
        assert!(matches!(snap.admit(&me), Admission::Denied(_)));

        let rig_snap = sample_snap(&me, &peer, true);
        assert_eq!(rig_snap.admit(&peer), Admission::Denied("rig workspace refused"));
        assert!(rig_snap.effective_relays().is_empty());
    }

    #[test]
    fn fails_closed_when_missing_or_corrupt_and_falls_back_to_bak() {
        let data = temp_data("bak");
        let me = hex_id(0x11);
        let peer = hex_id(0x22);
        let store = TrustStore::new(&data);

        // Missing -> fail closed
        assert!(matches!(store.admit(&peer), Admission::Denied(_)));

        // Write valid backup, corrupt primary -> falls back to backup
        let snap = sample_snap(&me, &peer, false);
        fs::write(data.join("rescue/trust.json.bak"), serde_json::to_string(&snap).unwrap()).unwrap();
        fs::write(data.join("rescue/trust.json"), "{corrupt").unwrap();
        assert_eq!(store.admit(&peer), Admission::Allowed { workspace: "ws-main".into() });

        // Both corrupt -> fail closed
        fs::write(data.join("rescue/trust.json.bak"), "not json").unwrap();
        assert!(matches!(store.admit(&peer), Admission::Denied(_)));

        // Revoked (empty allowedPeers in primary) overrides old backup!
        fs::write(data.join("rescue/trust.json.bak"), serde_json::to_string(&snap).unwrap()).unwrap();
        let mut revoked = snap.clone();
        revoked.workspaces[0].allowed_peers.clear();
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&revoked).unwrap()).unwrap();
        assert!(matches!(store.admit(&peer), Admission::Denied(_)));

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn computes_effective_relays_honoring_disabled() {
        let me = hex_id(0x11);
        let peer = hex_id(0x22);
        let mut snap = sample_snap(&me, &peer, false);
        snap.workspaces[0].relays = vec![
            "https://relay-a.still.fail".into(),
            "https://relay-b.still.fail/".into(),
        ];
        snap.workspaces[0].disabled_relays = vec!["https://relay-b.still.fail".into()];
        assert_eq!(snap.effective_relays(), vec!["https://relay-a.still.fail".to_string()]);
    }
}
