//! The data directory and what the launcher keeps in it, as the Rust station did (mesh/app/src/former.rs,
//! mesh/station/src/main.rs): where it is, its lock, run/station.json, and what config.json says the launcher needs (the
//! MCP endpoint's port, the station's language).

use std::fs::{File, OpenOptions};
#[cfg(unix)]
use std::io::Error;
use std::io::{ErrorKind, Result};
#[cfg(unix)]
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// The data directory under the home.
const DATA_DIR: &str = ".stillfail";

/// `name` (without its prefix, as "DATA") from the environment: STILLFAIL_<name>. Empty is unset.
pub fn var(name: &str) -> Option<String> {
    std::env::var(format!("STILLFAIL_{name}")).ok().filter(|v| !v.is_empty())
}

pub fn home() -> PathBuf {
    let home = std::env::var_os("HOME");
    // Windows names it USERPROFILE.
    #[cfg(windows)]
    let home = home.or_else(|| std::env::var_os("USERPROFILE"));
    home.map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

/// The data directory: `given` (--data, or the variable), else ~/.stillfail.
pub fn data_dir(home: &Path, given: Option<PathBuf>) -> PathBuf {
    given.unwrap_or_else(|| home.join(DATA_DIR))
}

/// Whether `data` is the machine's own data directory (~/.stillfail). Only its station
/// takes the usual ports: one on another directory (a test's, a development station's) takes free ones, so it never
/// keeps the machine's station off them.
pub fn is_default(home: &Path, data: &Path) -> bool {
    // Windows' paths are the same whatever their case (a drive letter given as c: or C:).
    #[cfg(windows)]
    let same = |a: &Path, b: &Path| a.to_string_lossy().trim_end_matches(['\\', '/']).eq_ignore_ascii_case(b.to_string_lossy().trim_end_matches(['\\', '/']));
    #[cfg(not(windows))]
    let same = |a: &Path, b: &Path| a.components().eq(b.components());
    same(&home.join(DATA_DIR), data)
}

/// Holds `path` locked for as long as the file lives; None when another process holds it. The descriptor is
/// close-on-exec: the lock is the launcher's alone, not Node's.
pub fn lock(path: &Path) -> Result<Option<File>> {
    let file = OpenOptions::new().create(true).truncate(false).write(true).open(path)?;
    // Windows: the file's own lock (LockFileEx); handles are not inherited unless asked, so it stays the launcher's.
    #[cfg(windows)]
    return match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => Err(error),
    };
    #[cfg(unix)]
    {
        // SAFETY: flock on a descriptor this function owns.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            let error = Error::last_os_error();
            return if error.kind() == ErrorKind::WouldBlock { Ok(None) } else { Err(error) };
        }
        Ok(Some(file))
    }
}

/// Writes `text` to `path` whole (a reader never sees half of it). Cleans up the temporary file on error.
pub fn write_whole(path: &Path, text: &str) -> Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    if let Err(err) = std::fs::write(&tmp, text) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// run/station.json's line, its fields in the Rust station's order (the installer reads it with sed). `handoff` stays 1:
/// the installer takes any for "SIGUSR2 hands over".
/// `renewed_from`: the launcher whose place this one took (Windows' renew), the pid the installer handed over through.
pub fn station_json(pid: u32, started_at: u64, version: &str, renewed_from: Option<u32>) -> String {
    let from = renewed_from.map(|p| format!(",\"renewedFrom\":{p}")).unwrap_or_default();
    format!("{{\"pid\":{pid},\"startedAt\":{started_at},\"version\":{},{FLAGS}{from}}}\n", Value::from(version))
}

/// What the launcher takes: a handover, a drain, the channel asked again. On Unix as signals (SIGUSR2, SIGUSR1, SIGHUP);
/// on Windows, which has none, as lines on its own pipe (run_windows.rs `control_pipe`).
#[cfg(windows)]
const FLAGS: &str = "\"handoff\":1,\"drain\":1,\"channel\":1";
/// Unix's also says it becomes the release's launcher at a handover (`renew`, run.rs): an installer hands over to a new
/// release only through one that does, else what is changed in the launcher never comes (cloud/src/install.ts).
#[cfg(unix)]
const FLAGS: &str = "\"handoff\":1,\"drain\":1,\"channel\":1,\"renew\":1";

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// What the launcher reads of config.json ($STILLFAIL_CONFIG, else <data>/config.json).
#[derive(Debug, PartialEq)]
pub struct Config {
    /// The MCP endpoint's port; `named` when the config sets the port (then taken is an error). It is on 127.0.0.1
    /// whatever the config says (an `http.host` of before is not read): a station has no way in from outside but the
    /// mesh (AGENTS.md).
    pub port: u16,
    pub named: bool,
    pub english: bool,
}

impl Config {
    /// None for a config that is not there; an error for one that does not read.
    pub fn read(data: &Path) -> std::result::Result<Config, String> {
        let path = var("CONFIG").map(PathBuf::from).unwrap_or_else(|| data.join("config.json"));
        let raw: Value = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?,
            Err(e) if e.kind() == ErrorKind::NotFound => Value::Null,
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        Config::of(&raw).map_err(|e| format!("{}: {e}", path.display()))
    }

    fn of(raw: &Value) -> std::result::Result<Config, String> {
        let http = &raw["http"];
        let port = match &http["port"] {
            Value::Null => None,
            v => Some(v.as_u64().and_then(|p| u16::try_from(p).ok()).ok_or_else(|| format!("http.port: not a port: {v}"))?),
        };
        // As client/i18n's Lang::from_locale: none, empty or zh… is Chinese, anything else English.
        let english = raw["language"].as_str().map(|l| l.trim().to_ascii_lowercase()).is_some_and(|l| !l.is_empty() && !l.starts_with("zh"));
        Ok(Config { port: port.unwrap_or(4750), named: port.is_some(), english })
    }
}

fn json_type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Reads the optional `"engine"` string (`"node"`, `"pion"`, or a retired one, ...) from `$STILLFAIL_CONFIG` or
/// `<data>/config.json`, trimmed and lowercased.
/// Returns `Ok(None)` ONLY when the file does not exist or the top-level JSON object omits the `"engine"` key.
/// Returns `Err(...)` (naming only path, field, and JSON type — never echoing config contents) on I/O errors,
/// malformed JSON, non-object top-level JSON (e.g. `[]`, `123`), or explicit `"engine": null`/empty/non-string values.
pub fn read_engine(data: &Path) -> std::result::Result<Option<String>, String> {
    let path = var("CONFIG").map(PathBuf::from).unwrap_or_else(|| data.join("config.json"));
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let raw: Value = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    let Some(obj) = raw.as_object() else {
        return Err(format!("{}: config must be a JSON object, got {}", path.display(), json_type_name(&raw)));
    };
    match obj.get("engine") {
        None => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim().to_ascii_lowercase();
            if trimmed.is_empty() {
                Err(format!("{}: engine must be a non-empty string", path.display()))
            } else {
                Ok(Some(trimmed))
            }
        }
        Some(other) => Err(format!("{}: engine must be a string, got {}", path.display(), json_type_name(other))),
    }
}

fn is_hex32(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validates a `RigSelf` object 1:1 with `station/src/cloud/state.ts` `rigSelfOf`:
/// non-empty string `owner` and 64-char lowercase hex `person`.
fn rig_self_valid(raw: Option<&Value>) -> bool {
    let Some(Value::Object(obj)) = raw else { return false };
    let owner_ok = obj.get("owner").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    let person_ok = obj.get("person").and_then(Value::as_str).is_some_and(is_hex32);
    owner_ok && person_ok
}

/// Whether this machine is in a workspace (cloud.json names one, not removed from it): a station's mesh runs only
/// then (station/src/mesh/mesh.ts waits for `cloud.state.state`), so off it before is no fault (lifecycle.rs
/// `watch_mesh`).
pub fn is_enrolled(data: &Path) -> bool {
    let Ok(bytes) = std::fs::read(data.join("mesh").join("cloud.json")) else { return false };
    let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bytes) else { return false };
    obj.get("workspace").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) && !obj.contains_key("removed_at")
}

/// Whether this machine is rig-only now (enrolled in at least one workspace, `removed_at` key absent,
/// home workspace has a valid `RigSelf`, and every valid entry in `joined` has a valid `RigSelf`).
/// Matches `station/src/cloud/state.ts` (`readState`/`rigSelfOf`/`joinedOf`) + `station/src/cli.ts` `isRig` 1:1.
pub fn is_rig(data: &Path) -> bool {
    let path = data.join("mesh").join("cloud.json");
    let Ok(bytes) = std::fs::read(&path) else { return false };
    let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bytes) else { return false };
    let enrolled = obj.get("workspace").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
    // In JS, `state.removed_at === undefined` is false when `"removed_at": null` is present.
    let not_removed = !obj.contains_key("removed_at");
    let home_rig = rig_self_valid(obj.get("rig"));
    let joined_rig = match obj.get("joined") {
        Some(Value::Array(items)) => items
            .iter()
            .filter(|j| j.as_object().and_then(|o| o.get("workspace")).and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
            .all(|j| rig_self_valid(j.get("rig"))),
        _ => true,
    };
    enrolled && not_removed && home_rig && joined_rig
}

/// Persisted G6 station engine circuit breaker record under `<data>/run/`.
pub const ENGINE_BREAKER_FILE: &str = "engine-circuit-breaker.json";

/// Identity of the installed `stillfail-station-pion` binary (`--version` token + file metadata stamp).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PionIdentity {
    pub version: String,
    pub stamp: Option<String>,
}

/// Three-state status of `stillfail-station-pion` for G6 circuit breaker reconciliation.
/// Distinguishes an explicit non-Pion configuration from a transient config read or binary probe failure
/// so transient errors never clear a persisted circuit breaker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PionStatus {
    /// Configured engine is `"pion"` and the binary was probed successfully.
    Pion(PionIdentity),
    /// Configured engine is explicitly non-`"pion"` (`"node"`, a retired one, or `"engine"` omitted).
    ConfiguredNonPion,
    /// Config could not be read cleanly or the Pion binary could not be probed right now; never clears breaker.
    Unavailable,
}

/// One abnormal Pion crash recorded in the circuit breaker's sliding window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BreakerCrash {
    pub at_ms: u64,
    pub how: String,
    pub pid: u32,
}

/// Structured state written to `<data>/run/engine-circuit-breaker.json` when G6 trips.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EngineCircuitBreakerRecord {
    pub tripped_at_ms: u64,
    pub reason: String,
    pub crashes: Vec<BreakerCrash>,
    pub fallback_engine: String,
    pub pion_version: String,
    pub pion_stamp: Option<String>,
}

impl EngineCircuitBreakerRecord {
    /// Whether this tripped record still applies to `current` (`stillfail-station-pion` has not upgraded).
    pub fn matches_pion(&self, current: &PionIdentity) -> bool {
        if self.fallback_engine != "node" {
            return false;
        }
        if self.pion_version != current.version {
            return false;
        }
        if let (Some(recorded), Some(now)) = (&self.pion_stamp, &current.stamp)
            && recorded != now
        {
            return false;
        }
        true
    }

    pub fn to_json_value(&self) -> Value {
        let crashes: Vec<Value> = self
            .crashes
            .iter()
            .map(|c| serde_json::json!({ "atMs": c.at_ms, "how": c.how, "pid": c.pid }))
            .collect();
        let mut obj = serde_json::json!({
            "trippedAtMs": self.tripped_at_ms,
            "reason": self.reason,
            "crashes": crashes,
            "fallbackEngine": self.fallback_engine,
            "pionVersion": self.pion_version,
        });
        if let (Some(map), Some(stamp)) = (obj.as_object_mut(), &self.pion_stamp) {
            map.insert("pionStamp".to_string(), Value::String(stamp.clone()));
        }
        obj
    }

    pub fn from_json_value(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        let tripped_at_ms = obj.get("trippedAtMs")?.as_u64()?;
        let reason = obj.get("reason")?.as_str()?.to_string();
        let fallback_engine = obj.get("fallbackEngine")?.as_str()?.to_string();
        let pion_version = obj.get("pionVersion")?.as_str()?.to_string();
        let pion_stamp = obj.get("pionStamp").and_then(Value::as_str).map(str::to_string);
        let crashes = obj
            .get("crashes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        Some(BreakerCrash {
                            at_ms: item.get("atMs")?.as_u64()?,
                            how: item.get("how")?.as_str()?.to_string(),
                            pid: item.get("pid")?.as_u64().and_then(|p| u32::try_from(p).ok())?,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(EngineCircuitBreakerRecord {
            tripped_at_ms,
            reason,
            crashes,
            fallback_engine,
            pion_version,
            pion_stamp,
        })
    }
}

pub fn read_engine_circuit_breaker(run: &Path) -> Option<EngineCircuitBreakerRecord> {
    let text = std::fs::read_to_string(run.join(ENGINE_BREAKER_FILE)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    EngineCircuitBreakerRecord::from_json_value(&value)
}

pub fn write_engine_circuit_breaker(run: &Path, record: &EngineCircuitBreakerRecord) -> Result<()> {
    let text = serde_json::to_string_pretty(&record.to_json_value())
        .map_err(std::io::Error::other)?;
    write_whole(&run.join(ENGINE_BREAKER_FILE), &format!("{text}\n"))
}

pub fn clear_engine_circuit_breaker(run: &Path) -> bool {
    std::fs::remove_file(run.join(ENGINE_BREAKER_FILE)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("launcher-data-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_data_directory_is_the_one_given_else_stillfail() {
        let home = temp("home");
        assert_eq!(data_dir(&home, Some("/elsewhere".into())), PathBuf::from("/elsewhere"));
        assert_eq!(data_dir(&home, None), home.join(".stillfail"));
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn only_the_home_data_directory_is_the_default() {
        let home = PathBuf::from("/home/u");
        assert!(is_default(&home, &home.join(".stillfail")));
        assert!(!is_default(&home, &PathBuf::from("/tmp/scratchpad/inst")));
        assert!(!is_default(&home, &home.join(".stillfail-dev")));
    }

    #[test]
    fn the_config_names_the_mcp_port_or_leaves_the_usual_one() {
        let of = |s: &str| Config::of(&serde_json::from_str(s).unwrap());
        assert_eq!(of("null").unwrap(), Config { port: 4750, named: false, english: false });
        assert_eq!(
            of(r#"{"http":{"host":"0.0.0.0","port":5000},"language":"en-US"}"#).unwrap(),
            Config { port: 5000, named: true, english: true }
        );
        assert!(!of(r#"{"language":"zh-CN"}"#).unwrap().english);
        assert!(of(r#"{"http":{"port":70000}}"#).is_err());

        let dir = temp("read-engine");
        assert_eq!(read_engine(&dir), Ok(None));
        std::fs::write(dir.join("config.json"), r#"{}"#).unwrap();
        assert_eq!(read_engine(&dir), Ok(None));
        std::fs::write(dir.join("config.json"), r#"{"engine":" PION "}"#).unwrap();
        assert_eq!(read_engine(&dir), Ok(Some("pion".to_string())));
        std::fs::write(dir.join("config.json"), r#"{"engine":""}"#).unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::write(dir.join("config.json"), r#"{"engine":"   "}"#).unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::write(dir.join("config.json"), r#"{"engine":null}"#).unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::write(dir.join("config.json"), r#"{"engine":["sentinel-engine-val"]}"#).unwrap();
        let err = read_engine(&dir).unwrap_err();
        assert!(err.contains("got array"), "unexpected err: {err}");
        assert!(!err.contains("sentinel-engine-val"), "error must not echo config contents: {err}");
        std::fs::write(dir.join("config.json"), r#"["sentinel-root-val"]"#).unwrap();
        let err = read_engine(&dir).unwrap_err();
        assert!(err.contains("got array"), "unexpected err: {err}");
        assert!(!err.contains("sentinel-root-val"), "error must not echo config contents: {err}");
        std::fs::write(dir.join("config.json"), "{broken json").unwrap();
        assert!(read_engine(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn is_rig_matches_station_cli_semantics() {
        let dir = temp("is-rig");
        assert!(!is_rig(&dir));
        let mesh = dir.join("mesh");
        std::fs::create_dir_all(&mesh).unwrap();
        let write = |s: &str| std::fs::write(mesh.join("cloud.json"), s).unwrap();
        let hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        // Whole station (no rig)
        write(r#"{"workspace":"ws-1"}"#);
        assert!(!is_rig(&dir));
        // Invalid rig missing person (HEX32) is NOT a valid rig
        write(r#"{"workspace":"ws-1","rig":{"owner":"u1"}}"#);
        assert!(!is_rig(&dir));
        // Invalid rig with uppercase hex person is NOT a valid rig
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{}"}}}}"#, hex.to_uppercase()));
        assert!(!is_rig(&dir));
        // Pure rig (home workspace has valid RigSelf, no joined)
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}}}}"#));
        assert!(is_rig(&dir));
        // Rig with all joined workspaces also valid rig
        write(&format!(
            r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"joined":[{{"workspace":"ws-2","rig":{{"owner":"u2","person":"{hex}"}}}}]}}"#
        ));
        assert!(is_rig(&dir));
        // Rig with malformed joined entry `{}` (filtered out by joinedOf) is still rig
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"joined":[{{}}]}}"#));
        assert!(is_rig(&dir));
        // Mixed: home is rig, joined workspace is full (no rig)
        write(&format!(
            r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"joined":[{{"workspace":"ws-2"}}]}}"#
        ));
        assert!(!is_rig(&dir));
        // Removed rig (numeric or null) is not active rig
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"removed_at":123}}"#));
        assert!(!is_rig(&dir));
        write(&format!(r#"{{"workspace":"ws-1","rig":{{"owner":"u1","person":"{hex}"}},"removed_at":null}}"#));
        assert!(!is_rig(&dir));
        // Empty workspace is not enrolled
        write(&format!(r#"{{"workspace":"","rig":{{"owner":"u1","person":"{hex}"}}}}"#));
        assert!(!is_rig(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn station_json_is_one_line_in_the_rust_stations_order() {
        let renew = if cfg!(unix) { ",\"renew\":1" } else { "" };
        assert_eq!(station_json(7, 12, "0.1.\"x", None), format!("{{\"pid\":7,\"startedAt\":12,\"version\":\"0.1.\\\"x\",\"handoff\":1,\"drain\":1,\"channel\":1{renew}}}\n"));
    }

    #[test]
    fn engine_circuit_breaker_round_trips_and_matches_pion_identity() {
        let dir = temp("engine-breaker");
        let record = EngineCircuitBreakerRecord {
            tripped_at_ms: 1_795_977_600_000,
            reason: "stillfail-station-pion crashed 3 times within 300s (last: exited with 70)".into(),
            crashes: vec![
                BreakerCrash { at_ms: 1_795_977_500_000, how: "exited with 1".into(), pid: 101 },
                BreakerCrash { at_ms: 1_795_977_540_000, how: "exited with 70".into(), pid: 102 },
                BreakerCrash { at_ms: 1_795_977_600_000, how: "was ended by signal 9".into(), pid: 103 },
            ],
            fallback_engine: "node".into(),
            pion_version: "0.1.0".into(),
            pion_stamp: Some("100:1000.0:42".into()),
        };
        assert_eq!(read_engine_circuit_breaker(&dir), None);
        write_engine_circuit_breaker(&dir, &record).unwrap();
        let loaded = read_engine_circuit_breaker(&dir).expect("breaker file should read back");
        assert_eq!(loaded, record);

        // Same version and stamp -> matches (hysteresis holds).
        assert!(loaded.matches_pion(&PionIdentity { version: "0.1.0".into(), stamp: Some("100:1000.0:42".into()) }));
        // Same version without stamp -> matches.
        assert!(loaded.matches_pion(&PionIdentity { version: "0.1.0".into(), stamp: None }));
        // Upgraded version -> does not match (auto-reset).
        assert!(!loaded.matches_pion(&PionIdentity { version: "0.2.0".into(), stamp: Some("100:1000.0:42".into()) }));
        // Same version with replaced binary stamp -> does not match (auto-reset).
        assert!(!loaded.matches_pion(&PionIdentity { version: "0.1.0".into(), stamp: Some("101:1001.0:43".into()) }));

        assert!(clear_engine_circuit_breaker(&dir));
        assert!(!clear_engine_circuit_breaker(&dir));
        assert_eq!(read_engine_circuit_breaker(&dir), None);

        // Corrupt or incomplete JSON is ignored gracefully (returns None).
        std::fs::write(dir.join(ENGINE_BREAKER_FILE), "{not valid json").unwrap();
        assert_eq!(read_engine_circuit_breaker(&dir), None);
        std::fs::write(dir.join(ENGINE_BREAKER_FILE), r#"{"trippedAtMs":1}"#).unwrap();
        assert_eq!(read_engine_circuit_breaker(&dir), None);
        let _ = clear_engine_circuit_breaker(&dir);

        // write_whole failure cleans up its tmp-<pid> file.
        let blocked = dir.join(ENGINE_BREAKER_FILE);
        std::fs::create_dir_all(&blocked).unwrap();
        assert!(write_engine_circuit_breaker(&dir, &record).is_err());
        let tmp = blocked.with_extension(format!("tmp-{}", std::process::id()));
        assert!(!tmp.exists(), "write_whole must clean up tmp file on failure");

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
