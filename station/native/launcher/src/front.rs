//! The mesh front (`--builder mesh`): the station's iroh endpoint kept for its Node across handovers, so an update
//! binds no new endpoint and its relays stay linked (station/src/mesh/front.ts). Runs the release's Pion program
//! (`stillfail-pion`, or `STILLFAIL_PION_READER`) once its `--version` says it serves `mesh`; where that program is
//! missing, fails that probe, or does not start, there is no front and each Node binds the endpoint itself, the
//! lifecycle trying again later (`front_gone`). The launcher starts it before the first Node (or, taking up one from
//! before it, before the Node of that handover) and keeps it as long as it runs: across Node's handovers and restarts,
//! and across its own `renew` (its pid and the pipe to its stdin handed on). Its stdin is that pipe: the launcher gone,
//! it ends; the launcher stopping kills one that does not (`end`), and one left from before (no launcher's, beside the
//! one kept) is found by its pid file and its arguments and killed (`clean_orphans`). Each Node is told where it
//! listens (STILLFAIL_MESH_FRONT). Unix only: the front listens on a Unix socket.

use std::ffi::{CString, OsStr};
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::log;
use crate::{Within, poll_timeout};

/// Where the release has the front's program (beside the station's main.js).
const PROGRAM_IN_APP: &str = "station/stillfail-pion";
/// The program to run instead of the release's (development, tests).
const PROGRAM_VAR: &str = "STILLFAIL_PION_READER";
/// The engine every front this launcher starts runs, as `state` records it for the launcher it becomes (`renew`) and
/// for one of a release rolled back to, which reads the same field.
const ENGINE: &str = "pion";
/// Persisted probe timeout backoff file under `<data>/run/` so `renew` `execv` preserves cooldown.
const PROBE_BACKOFF_FILE: &str = "front-probe-backoff.json";
/// Monotonic sequence number for unique atomic temp filenames.
static BACKOFF_WRITE_SEQ: AtomicU64 = AtomicU64::new(0);
/// How long `--version` capability probing of the program may take.
/// macOS verifies a freshly replaced binary on its first run, which right after an update on a loaded
/// machine can take longer than 3 s. Tests hold the clock; one of the timeout starts past its deadline.
#[cfg(not(test))]
const PROBE_VERSION_WITHIN: Within = Within::Wall(Duration::from_secs(10));
#[cfg(test)]
const PROBE_VERSION_WITHIN: Within = Within::Held;
/// Cooldown after a `--version` probe timeout for the same binary stamp (matches TS 30s cooldown).
const PROBE_TIMEOUT_COOLDOWN: Duration = Duration::from_secs(30);
/// Cap on bytes read from `stillfail-pion --version`.
const PROBE_STDOUT_LIMIT: usize = 64 * 1024;
/// How long it may take to listen (tests hold the clock: a stand-in that listens is waited for).
#[cfg(not(test))]
const LISTENS_WITHIN: Within = Within::Wall(Duration::from_secs(10));
#[cfg(test)]
const LISTENS_WITHIN: Within = Within::Held;

/// Backoff cache for timed-out `--version` probes: `(binary_path, stamp, retry_after)`.
static PROBE_TIMEOUT_BACKOFF: Mutex<Option<(PathBuf, Option<PionStamp>, Instant)>> = Mutex::new(None);

/// How it hands Node the streams a connection's other end opens (its first line's `streams`; none said: 1). 2: each
/// with its index, so Node takes them in the order they were opened (a device's credential stream first, 2026-11-13).
/// 3: a route Node gave it (`route`) goes to the program that answers it, Node told the index went (station/mesh/served.ts);
/// 4: a route's segment `*` is any one; 5: meshConfigure, meshRemove, meshAttachLeaf and meshDetachLeaf (a front of 4
/// answered Node's mesh directory "no operation meshConfigure" on every try, 2026-11-18); 6: iroh.probeRelay (#7567),
/// unix backlog/retry and conn.hand skip (#7568), and noq path-idle/RTT-stall fixes (#7869/#7899/#7919), which a front
/// kept across updates otherwise never takes up (one of 5 ran a 40-hour-old binary, 2026-11-21); 7: noq-proto BBRv3
/// idle app_limited (#852) / startup pacing (#802) fixes and 4 MiB stream_receive_window (#8093); 8: BBRv3
/// loss_thresh(0.30) and gated lower-bound adaptation to prevent cross-border 10–25% loss collapse to min_pipe_cwnd.
/// A front kept from before a raise here is replaced once by the launcher that takes it up (`current`): the one thing
/// that does not come with an update, as it is kept across them.
pub const STREAMS: u64 = 8;

/// The front program's own generation, apart from how it hands streams (`STREAMS`): raised for a fix inside the
/// front (its shell's iroh streams, its allocator's settings) that a front kept across updates would otherwise never
/// take up. Recorded when it starts (`state`'s `generation`; none recorded: 0), and a front from before a raise is
/// replaced once by the launcher that takes it up (`current`), its devices dialing again. 1: `MALLOC_ARENA_MAX` for
/// Linux fronts (#9279) and stream buffers released while idle and handles dropped as Node's socket goes (#9304);
/// 2: `front_wire` typed ask validation rejecting dangerous `close`+`conn` and missing-`conn` `conn.close` frames;
/// 3: loss-weighted path selector with fast degraded failover, default BBRv3 congestion control, and 6s `PATH_IDLE`;
/// 5: `istream.write` interrupted on `istream.reset` and `istream.finish`/`stopped` checking `has_recv` without `recv.lock()`;
/// 6: the station's relay token on every relay (`iroh.bind`'s `relayToken`, `iroh.insertRelay`'s `token`);
/// 7: that token handed on to its keepers, relay probes and mesh scope endpoints (`iroh_relay::delegate`);
/// 8: configured `relay_entries` handed on to its keepers and relay probes (`keep::hold`, `keep::probe`);
/// 9: non-WMI Windows default-route lookup (`vendor/netwatch`), bounded scope bind/close/clear (`Scopes`, `Runtime`),
/// and bounded keeper/probe `Endpoint::bind` (`keep::hold`, `keep::probe`);
/// 10: relay entrance probes that reuse the live RTT and back off to 30 min (zzj3720/iroh#33), none at all from keepers
/// and relay probes.
/// 11: slow keep-alive / idle timing on Backup paths (5s / 15s, alive-only zzj3720/iroh#35) and relay traffic buckets (zzj3720/iroh#34), reflected in the front endpoint identity (`backupKeepAliveMs` / `backupIdleMs`).
/// 12: minimal net_report (`https_probes: false`, `captive_portal_check: false`) on main/keeper/probe endpoints with empty-report home fallback (zzj3720/iroh#36) to eliminate periodic HTTPS `/ping` short-connection storms.
/// 13: mesh-transport control-plane convergence bounds (direct-neighbor shortcut, target Offer dedup <= 2, exponential unreachable backoff, pre-verify dedup & known-binding/attachment verify caching, isolated Probe/Data/Control queues + token buckets, bounded forwarder auto-dial).
/// 14: vendored `noq-udp` latches `sendmsg_einval` only after retrying without `IP_TOS` succeeds or returns `WouldBlock`, keeping DSCP marking after destination `EINVAL` on Linux.
/// 15: `iroh.bind` clears DSCP back to `0` on explicit `dscp: null` (`mark_with_dscp`).
/// 16: official `rustls` `aws-lc-rs` hybrid post-quantum TLS 1.3 key exchange (`X25519MLKEM768` preferred, zero-HRR classical fallback) on all native iroh mesh and TLS sockets.
/// 17: live routed-worker table updates across existing connections (`conn.routes`), application-level accept-ACK (`PIPE_ACK`) with bounded failover and shared cooldown so a wedged `--serve` listen queue fails open immediately.
/// 18: the Pion runtime reuses slab pages after worker threads exit.
/// 19: noq-proto drains unanswered client handshakes on local close (zzj3720/noq#7) so fixed-port rebind and shutdown do not stall on unreachable peers.
/// 20: keeper 15s/60s transport, disabling QAD on keeper/scope/client endpoints, and zzj3720/iroh#39 (QAD observer preservation, per-relay exponential backoff, and classical X25519 TLS for QAD probes).
/// 21: the Pion runtime supports cross-thread idle memory trimming and allocator diagnostics.
/// 22: the Pion runtime bounds the slab remote-free pop and trims the most-full buckets first (slab3).
pub const GENERATION: u64 = 22;

/// Metadata stamp of the program, so a timed-out `--version` probe is not run again for the same file within
/// `PROBE_TIMEOUT_COOLDOWN` (a replaced file gets a new stamp and is probed at once).
#[derive(Clone, Debug, PartialEq, Eq)]
struct PionStamp {
    path: PathBuf,
    dev: u64,
    ino: u64,
    mtime_sec: i64,
    mtime_nsec: i64,
    size: u64,
    mode: u32,
}

impl PionStamp {
    fn of(path: &Path) -> Option<PionStamp> {
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() {
            return None;
        }
        Some(PionStamp {
            path: path.to_path_buf(),
            dev: meta.dev(),
            ino: meta.ino(),
            mtime_sec: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            size: meta.len(),
            mode: meta.mode(),
        })
    }

    fn key(&self) -> String {
        format!(
            "{}:{}:{}:{}:{}:{}:{}",
            self.path.to_string_lossy(),
            self.dev,
            self.ino,
            self.mtime_sec,
            self.mtime_nsec,
            self.size,
            self.mode
        )
    }
}

/// Outcome of `Front::current()` during launcher `renew` / `resume()`.
pub enum CurrentFront {
    /// Kept running unchanged.
    Kept(Front),
    /// Ended (an older `STREAMS` or `GENERATION`, a macOS launcher identity change, or not the release's Pion
    /// program); the caller starts the release's front in its place.
    Ended,
    /// Ended because the release has no front program; the caller leaves no front running.
    EndedForDirectBind,
}

pub struct Front {
    pub pid: i32,
    /// The write end of its stdin (never written: closed, it ends).
    input: OwnedFd,
    /// Where it listens.
    pub socket: PathBuf,
    /// Where its pid is written (`<data>/run/front.pid`), so a launcher that never had it as its child finds it.
    pid_file: PathBuf,
    /// When it started; none for one a launcher before this one started.
    started: Option<Instant>,
    /// How it hands Node streams (`STREAMS`).
    streams: u64,
    /// The front's generation when it started (`GENERATION`).
    generation: u64,
    /// The engine it runs: `ENGINE` for every front this launcher starts; another only for one taken up from a
    /// launcher before this one (`resumed`), which `current` replaces.
    engine: String,
    /// The launcher's executable identity when this front was started. macOS records it on the front's sockets.
    #[cfg(target_os = "macos")]
    launcher_uuid: Option<String>,
    /// A front from before this identity was recorded must be replaced once.
    #[cfg(target_os = "macos")]
    uuid_recorded: bool,
}

impl Front {
    /// Whether the release at `app` has the front's program (or its override) on disk, executable; no `--version`
    /// probe. Where it does not, a running front is ended so Nodes bind the endpoint themselves, and none is tried again.
    pub fn in_release(app: &Path) -> bool {
        Self::in_release_with(app, std::env::var_os(PROGRAM_VAR).as_deref())
    }

    fn in_release_with(app: &Path, var: Option<&OsStr>) -> bool {
        is_executable_file(&program_with(app, var))
    }

    /// The front for the station of `data`, listening; none where the release has no usable program or it did not
    /// start (said; Nodes bind the endpoint themselves, and the lifecycle tries again later where `in_release`).
    pub fn start(app: &Path, data: &Path) -> Option<Front> {
        Self::start_with(app, data, std::env::var_os(PROGRAM_VAR).as_deref())
    }

    fn start_with(app: &Path, data: &Path, var: Option<&OsStr>) -> Option<Front> {
        // None of this launcher's runs (it starts one only where it has none): any other of this data directory is left
        // from before (a launcher killed, one from before front.pid) and holds the station's key on the relays.
        clean_orphans(data, None);
        let program = usable_program(app, Some(data), var, PROBE_VERSION_WITHIN)?;
        spawn_front(&program, data)
    }

    /// It ended: another in its place, unless it ended sooner than `lives` after it started (said; the lifecycle tries
    /// again later: `front_gone`).
    pub fn ended(self, app: &Path, data: &Path, how: &str, lives: Duration) -> Option<Front> {
        if let Some(started) = self.started.filter(|s| s.elapsed() < lives) {
            forget_pid(&self.pid_file, self.pid);
            log::error(&format!("the front (pid {}) {how} {} ms after it started; not started again for now, Nodes bind the station's endpoint themselves meanwhile (the one serving hands over to one)", self.pid, started.elapsed().as_millis()));
            return None;
        }
        log::warn(&format!("the front (pid {}) {how}; starting another", self.pid));
        forget_pid(&self.pid_file, self.pid);
        drop(self);
        Front::start(app, data)
    }

    /// What the launcher it becomes (`renew`) takes it up by. `requested` is still written for a launcher of a release
    /// rolled back to, which reads it beside `engine`.
    pub fn state(&self) -> Value {
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut state = json!({
            "pid": self.pid,
            "input": self.input.as_raw_fd(),
            "socket": self.socket,
            "streams": self.streams,
            "generation": self.generation,
            "engine": self.engine,
            "requested": self.engine,
        });
        #[cfg(target_os = "macos")]
        {
            state["launcherUuid"] = json!(self.launcher_uuid);
        }
        state
    }

    pub fn fds(&self) -> Vec<RawFd> {
        vec![self.input.as_raw_fd()]
    }

    /// One a launcher before this one handed on.
    pub fn resumed(state: &Value) -> Option<Front> {
        let pid = state["pid"].as_i64().and_then(|n| i32::try_from(n).ok())?;
        let input = state["input"].as_i64().and_then(|n| RawFd::try_from(n).ok()).filter(|n| *n > 2)?;
        let socket = PathBuf::from(state["socket"].as_str()?);
        let pid_file = socket.with_file_name(PID_FILE);
        crate::run::cloexec_on(input);
        // (a launcher from before front.pid wrote none)
        write_pid(&pid_file, pid);
        // A launcher from before `engine` was recorded: told by the program it runs.
        let engine = state["engine"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| engine_of_args(args_of(pid).as_deref()).to_string());
        Some(Front {
            // SAFETY: the descriptor the launcher before handed on, owned by this one from here.
            pid, input: unsafe { OwnedFd::from_raw_fd(input) }, socket, pid_file, started: None,
            streams: state["streams"].as_u64().unwrap_or(1),
            generation: state["generation"].as_u64().unwrap_or(0),
            engine,
            #[cfg(target_os = "macos")]
            launcher_uuid: state["launcherUuid"].as_str().map(str::to_string),
            #[cfg(target_os = "macos")]
            uuid_recorded: state.get("launcherUuid").is_some(),
        })
    }

    /// Itself where it hands streams as this launcher's release does and runs the release's program; else ended (its
    /// connections go with it, the devices dial again), so that the release's starts in its place, or none where the
    /// release has none.
    pub fn current(self, app: &Path) -> CurrentFront {
        #[cfg(target_os = "macos")]
        let identity_changed = identity_needs_refresh(self.uuid_recorded, self.launcher_uuid.as_deref(), executable_uuid().as_deref());
        #[cfg(not(target_os = "macos"))]
        let identity_changed = false;
        let var = std::env::var_os(PROGRAM_VAR);
        self.current_with(app, var.as_deref(), identity_changed)
    }

    fn current_with(self, app: &Path, var: Option<&OsStr>, identity_changed: bool) -> CurrentFront {
        if identity_changed {
            log::warn(&format!("the front (pid {}) was started by another launcher identity: ending it so macOS can match its local network permission", self.pid));
        } else if self.streams < STREAMS {
            log::warn(&format!("the front (pid {}) hands streams as {} and this release as {STREAMS}: ending it for the release's", self.pid, self.streams));
        } else if self.generation < GENERATION {
            log::warn(&format!("the front (pid {}) is of generation {} and this release's {GENERATION}: ending it once for the release's", self.pid, self.generation));
        } else if self.engine != ENGINE {
            // A front a launcher before Pion-only fronts started (`engine` "mb", the MoonBit reader's `--builder mesh`;
            // or one from before `engine` was recorded whose program is not `stillfail-pion`). That program has left the
            // release, so it is replaced by the release's Pion front once, its devices dialing again.
            log::warn(&format!("the front (pid {}) runs engine {:?}, not the release's {ENGINE}: ending it for the release's", self.pid, self.engine));
        } else if !Self::in_release_with(app, var) {
            log::warn(&format!("the front (pid {}) has no program in the release any more: ending it so Nodes bind the station's endpoint themselves", self.pid));
            self.end();
            return CurrentFront::EndedForDirectBind;
        } else {
            return CurrentFront::Kept(self);
        }
        // SAFETY: a signal to this process's child (a launcher before this one started it in this same process), then
        // its exit waited for, so the next binds its socket and the station's endpoint with it gone.
        unsafe {
            libc::kill(self.pid, libc::SIGKILL);
            libc::waitpid(self.pid, std::ptr::null_mut(), 0);
        }
        forget_pid(&self.pid_file, self.pid);
        CurrentFront::Ended
    }

    /// Ended as the launcher stops: its stdin closed (it ends by itself, its connections closed as it means), then,
    /// where it has not ended within ENDS_WITHIN (a program whose thread that reads stdin is held: its runtime's threads
    /// would keep the endpoint up on the relays with no launcher), killed; waited for either way.
    pub fn end(self) {
        let Front { pid, input, pid_file, .. } = self;
        drop(input);
        let deadline = Instant::now() + ENDS_WITHIN;
        loop {
            // SAFETY: waitpid on this process's child, without blocking.
            let done = unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) };
            if done != 0 {
                break;
            }
            if Instant::now() >= deadline {
                log::warn(&format!("the front (pid {pid}) did not end with its stdin; killed"));
                // SAFETY: a signal to this process's child, then its exit waited for.
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                    libc::waitpid(pid, std::ptr::null_mut(), 0);
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        forget_pid(&pid_file, pid);
    }
}

/// Where a data directory's run/ has its front's pid.
const PID_FILE: &str = "front.pid";
/// How long a front is given to end by itself as the launcher stops.
const ENDS_WITHIN: Duration = Duration::from_secs(1);
/// How long a front left from before is waited for to be gone once killed.
const ORPHAN_GONE_WITHIN: Duration = Duration::from_secs(2);

/// Default glibc arena cap for the Linux mesh front when `MALLOC_ARENA_MAX` is unset or empty.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn front_malloc_arena_max(existing: Option<&std::ffi::OsStr>) -> Option<&'static str> {
    match existing {
        Some(v) if !v.is_empty() => None,
        _ => Some("2"),
    }
}


fn spawn_front(program: &Path, data: &Path) -> Option<Front> {
    let run = data.join("run");
    let socket = run.join("front.sock");
    let pid_file = run.join(PID_FILE);
    let mut command = Command::new(program);
    command
        .args(["--builder", "mesh", "--socket"])
        .arg(&socket)
        .arg("--shell-dir")
        .arg(run.join("front"))
        // Its shell's threads carry every byte of the station's iroh: as many as the machine has cores, as the addon's
        // (tokio's own count) had (two, an app's, held bulk transfers 15% under the addon's).
        .env("STILLFAIL_SHELL_THREADS", std::thread::available_parallelism().map_or(2, |n| n.get()).to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .process_group(0);
    // On Linux glibc, default MALLOC_ARENA_MAX (8 * cores) gives every tokio worker thread its own 64 MiB arena;
    // transient 256 KiB stream buffers fragment and pin 12-24 MiB per arena (212-354 MiB RSS on 8-16 core hosts vs
    // 26-45 MiB on macOS). Cap to 2 arenas unless the caller explicitly overrides MALLOC_ARENA_MAX.
    #[cfg(target_os = "linux")]
    if let Some(arenas) = front_malloc_arena_max(std::env::var_os("MALLOC_ARENA_MAX").as_deref()) {
        command.env("MALLOC_ARENA_MAX", arenas);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            log::warn(&format!("the front ({}) did not start: {error}; each Node binds the station's endpoint itself", program.display()));
            return None;
        }
    };
    let pid = child.id() as i32;
    write_pid(&pid_file, pid);
    // SAFETY: the pipe's write end, taken from the child's handle, owned here from now on.
    let input = unsafe { OwnedFd::from_raw_fd(child.stdin.take().unwrap().into_raw_fd()) };
    let mut out = child.stdout.take().unwrap();
    // Reaped by waitpid in run.rs's serve(), not by std.
    drop(child);
    match listening(&mut out) {
        // Newly spawned fronts must advertise at least `STREAMS` (older resumed fronts with `< STREAMS` are handled once in `current()`).
        Some((said, streams)) if said == socket.to_string_lossy() && streams >= STREAMS => {
            log::info(&format!("the front listens (pid {pid}, {}): {}", program.display(), socket.display()));
            Some(Front {
                pid, input, socket, pid_file, started: Some(Instant::now()), streams,
                generation: GENERATION,
                engine: ENGINE.to_string(),
                #[cfg(target_os = "macos")]
                launcher_uuid: executable_uuid(),
                #[cfg(target_os = "macos")]
                uuid_recorded: true,
            })
        }
        other => {
            log::warn(&format!("the front (pid {pid}) did not listen with streams >= {STREAMS} ({other:?}); each Node binds the station's endpoint itself"));
            // SAFETY: a signal to a child of this process, then its exit waited for (it would be left a zombie, or,
            // where the kill did not take, a second endpoint on the station's key).
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
            forget_pid(&pid_file, pid);
            None
        }
    }
}

/// The engine of a live front taken up from a launcher state that omitted `engine`, by its `argv[0]`: `ENGINE` for
/// the release's Pion program, `"unknown"` for any other (or one whose arguments do not read), which `current` replaces.
fn engine_of_args(args: Option<&[std::ffi::OsString]>) -> &'static str {
    let name = args.and_then(|list| list.first()).and_then(|first| Path::new(first).file_name()).and_then(|n| n.to_str());
    if name == Path::new(PROGRAM_IN_APP).file_name().and_then(|n| n.to_str()) { ENGINE } else { "unknown" }
}
/// ECMAScript `String.prototype.trim()` whitespace (includes U+FEFF BOM, excludes U+0085 NEL) for 1:1 parity with TS.
fn is_es_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn trim_es_whitespace(s: &str) -> &str {
    s.trim_matches(is_es_whitespace)
}

fn now_unix_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn probe_backoff_file(data: &Path) -> PathBuf {
    data.join("run").join(PROBE_BACKOFF_FILE)
}

fn program_with(app: &Path, var: Option<&OsStr>) -> PathBuf {
    if let Some(given) = resolve_override_path(var) {
        return given;
    }
    app.join(PROGRAM_IN_APP)
}

/// The front's program where it is on disk, executable, not in a probe timeout's cooldown, and its `--version` says it
/// serves `mesh`; else none (said, but for a release that simply has none).
fn usable_program(app: &Path, data: Option<&Path>, var: Option<&OsStr>, within: Within) -> Option<PathBuf> {
    usable_program_with_clock(app, data, var, within, &|| (Instant::now(), now_unix_ms()))
}

/// `usable_program` on `clock`, which says the time now both ways: as an `Instant` (a timeout's cooldown in this
/// process) and in Unix milliseconds (the one kept in the backoff file). It is read where the cooldown is checked and
/// again where a timeout is recorded, so a cooldown runs from the timeout, not from the probe's start.
fn usable_program_with_clock(
    app: &Path,
    data: Option<&Path>,
    var: Option<&OsStr>,
    within: Within,
    clock: &dyn Fn() -> (Instant, u64),
) -> Option<PathBuf> {
    let program = program_with(app, var);
    if !is_executable_file(&program) {
        return None;
    }
    let stamp = PionStamp::of(&program);
    let (now, now_ms) = clock();
    if is_probe_timeout_in_cooldown(data, &program, &stamp, now, now_ms) {
        log::warn(&format!("the front's program {} timed out its capability probe lately; each Node binds the station's endpoint itself for now", program.display()));
        return None;
    }
    match probe_pion_mesh_support(&program, within) {
        Ok(()) => {
            clear_probe_timeout_backoff(data, &program);
            Some(program)
        }
        Err(ProbeError::TimedOut(reason)) => {
            // A bounded cooldown for this stamp, so a wedged binary does not hold up every handover and retry.
            let (now, now_ms) = clock();
            record_probe_timeout_backoff(data, &program, stamp, now, now_ms);
            log::warn(&format!("the front's program {} capability probe timed out ({reason}); each Node binds the station's endpoint itself for now", program.display()));
            None
        }
        Err(ProbeError::Deterministic(reason)) => {
            log::warn(&format!("the front's program {} failed its capability probe ({reason}); each Node binds the station's endpoint itself for now", program.display()));
            None
        }
    }
}
fn is_probe_timeout_in_cooldown(data: Option<&Path>, path: &Path, current_stamp: &Option<PionStamp>, now: Instant, now_ms: u64) -> bool {
    {
        let mut guard = PROBE_TIMEOUT_BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_path, cached_stamp, until)) = guard.as_ref() {
            if cached_path == path && cached_stamp == current_stamp {
                if now < *until {
                    return true;
                }
                *guard = None;
            } else if cached_path == path {
                *guard = None;
            }
        }
    }
    // Check persisted backoff across launcher `renew` `execv`.
    let (Some(d), Some(stamp)) = (data, current_stamp.as_ref()) else {
        return false;
    };
    let Ok(bytes) = std::fs::read(probe_backoff_file(d)) else {
        return false;
    };
    let Ok(raw) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    if raw.get("v").and_then(Value::as_u64) != Some(1) {
        return false;
    }
    let Some(saved_key) = raw.get("stampKey").and_then(Value::as_str) else {
        return false;
    };
    let Some(retry_after_ms) = raw.get("retryAfterMs").and_then(Value::as_u64) else {
        return false;
    };
    saved_key == stamp.key() && now_ms < retry_after_ms
}

fn record_probe_timeout_backoff(data: Option<&Path>, path: &Path, stamp: Option<PionStamp>, now: Instant, now_ms: u64) {
    {
        let mut guard = PROBE_TIMEOUT_BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((path.to_path_buf(), stamp.clone(), now + PROBE_TIMEOUT_COOLDOWN));
    }
    let (Some(d), Some(s)) = (data, stamp.as_ref()) else {
        return;
    };
    let file = probe_backoff_file(d);
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let retry_after_ms = now_ms.saturating_add(PROBE_TIMEOUT_COOLDOWN.as_millis() as u64);
    let payload = json!({ "v": 1, "stampKey": s.key(), "retryAfterMs": retry_after_ms });
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let seq = BACKOFF_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = file.with_extension(format!("json.{}.{seq}.tmp", std::process::id()));
        if std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, &file)).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

fn clear_probe_timeout_backoff(data: Option<&Path>, path: &Path) {
    {
        let mut guard = PROBE_TIMEOUT_BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|(p, _, _)| p == path) {
            *guard = None;
        }
    }
    if let Some(d) = data {
        let _ = std::fs::remove_file(probe_backoff_file(d));
    }
}
/// Resolves an explicit binary override env var to an absolute path so `access(X_OK)` and `Command::new` always refer
/// to the exact same file (never falling back to `PATH` lookup on single-segment relative names).
fn resolve_override_path(raw: Option<&OsStr>) -> Option<PathBuf> {
    let os = raw?;
    if os.is_empty() {
        return None;
    }
    let path = match os.to_str() {
        Some(s) => {
            let trimmed = trim_es_whitespace(s);
            if trimmed.is_empty() {
                return None;
            }
            PathBuf::from(trimmed)
        }
        None => PathBuf::from(os),
    };
    if path.is_absolute() {
        Some(path)
    } else {
        std::env::current_dir().ok().map(|cwd| cwd.join(&path)).or(Some(path))
    }
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: NUL-terminated path passed to POSIX access(2).
    unsafe { libc::access(cpath.as_ptr(), libc::X_OK) == 0 }
}

/// Matches the first `(?:^|\s)modes:([a-z0-9_,-]+)(?=\s|$)` using ECMAScript whitespace (1:1 with `mb-reader.ts`
/// `parsePionVersionModes`) and requires `mesh` as an exact comma-separated entry (rejects `mesh2`, `mesh.v2`, etc.).
fn version_supports_mesh(stdout: &str) -> bool {
    let mut prev_is_ws = true;
    for (idx, ch) in stdout.char_indices() {
        if prev_is_ws {
            let rest = &stdout[idx..];
            if rest.len() >= 6 && rest.as_bytes()[..6].eq_ignore_ascii_case(b"modes:") {
                let after = &rest[6..];
                let token_end = after.find(is_es_whitespace).unwrap_or(after.len());
                let csv = &after[..token_end];
                if !csv.is_empty()
                    && csv
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b',' | b'-'))
                {
                    return csv.split(',').any(|m| m.eq_ignore_ascii_case("mesh"));
                }
            }
        }
        prev_is_ws = is_es_whitespace(ch);
    }
    false
}

#[derive(Debug)]
enum ProbeError {
    TimedOut(String),
    Deterministic(String),
}

/// Runs `<program> --version` with a bounded timeout so a broken or wedged binary can never block launcher startup.
fn probe_pion_mesh_support(program: &Path, within: Within) -> std::result::Result<(), ProbeError> {
    let mut child = Command::new(program)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| ProbeError::Deterministic(format!("spawn failed: {e}")))?;
    let Some(mut out) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(ProbeError::Deterministic("missing stdout pipe".to_string()));
    };
    let deadline = within.deadline();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    let mut timed_out = false;
    let mut overflowed = false;
    loop {
        let Some(timeout) = poll_timeout(deadline) else {
            timed_out = true;
            break;
        };
        let mut pfd = libc::pollfd { fd: out.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: poll on one live pollfd.
        let polled = unsafe { libc::poll(&mut pfd, 1, timeout) };
        if polled < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        if polled <= 0 {
            timed_out = true;
            break;
        }
        match out.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() + n > PROBE_STDOUT_LIMIT {
                    overflowed = true;
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                drop(out);
                let _ = child.kill();
                let _ = child.wait();
                return Err(ProbeError::Deterministic(format!("read failed: {e}")));
            }
        }
    }
    drop(out);
    if overflowed {
        let _ = child.kill();
        let _ = child.wait();
        return Err(ProbeError::Deterministic(format!("--version output exceeded {PROBE_STDOUT_LIMIT} bytes")));
    }
    if timed_out {
        let _ = child.kill();
        let _ = child.wait();
        return Err(ProbeError::TimedOut(format!("--version timed out after {within}")));
    }
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(ProbeError::TimedOut(format!("--version did not exit within {within}")));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ProbeError::Deterministic(format!("wait failed: {e}")));
            }
        }
    };
    if !status.success() {
        return Err(ProbeError::Deterministic(format!("--version exited with {status}")));
    }
    let text = String::from_utf8_lossy(&buf);
    if !version_supports_mesh(&text) {
        return Err(ProbeError::Deterministic(format!("--version modes list does not include mesh ({})", text.trim())));
    }
    Ok(())
}

/// Written whole (a file of its own beside it, renamed into place).
fn write_pid(path: &Path, pid: i32) {
    let own = path.with_extension(format!("pid.{}", std::process::id()));
    if let Err(error) = std::fs::write(&own, format!("{pid}\n")).and_then(|_| std::fs::rename(&own, path)) {
        log::warn(&format!("{}: {error}", path.display()));
        let _ = std::fs::remove_file(&own);
    }
}

fn read_pid(path: &Path) -> Option<i32> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok().filter(|pid| *pid > 0)
}

/// Removed where it still names `pid` (another written since is that one's).
fn forget_pid(path: &Path, pid: i32) {
    if read_pid(path) == Some(pid) {
        let _ = std::fs::remove_file(path);
    }
}

/// Every front of `data`'s station but `keep` (the one this launcher has) killed, and waited for to be gone, so that
/// one endpoint alone holds the station's key on the relays: two take each other's place there, and every device's
/// connection fails (2026-11-16: a front from before front.pid, left by a launcher killed, beside the one started after
/// it). Found by front.pid and by every process of this user whose arguments are a front's of this data directory's
/// socket (`--builder mesh --socket <data>/run/front.sock`): the system's own calls, no program run, nothing asked of
/// the person.
pub fn clean_orphans(data: &Path, keep: Option<i32>) {
    let run = data.join("run");
    let socket = run.join("front.sock");
    let pid_file = run.join(PID_FILE);
    let me = std::process::id() as i32;
    let other = |pid: i32| pid > 0 && pid != me && Some(pid) != keep;
    let mut found: Vec<i32> = vec![];
    let said = read_pid(&pid_file);
    for pid in said.into_iter().chain(own_processes()) {
        if other(pid) && !found.contains(&pid) && args_of(pid).is_some_and(|args| fronts_of(&args, &socket)) {
            found.push(pid);
        }
    }
    if let Some(pid) = said.filter(|pid| other(*pid) && !found.contains(pid)) {
        // A pid no front of this station's has now (it ended, or the system gave it to another program).
        forget_pid(&pid_file, pid);
    }
    if found.is_empty() {
        return;
    }
    for pid in &found {
        log::warn(&format!("a front of this station left from before (pid {pid}) holds its endpoint beside {}: killed", keep.map_or("none".to_string(), |k| format!("the front (pid {k})"))));
        // SAFETY: a signal to a process of this user that runs as this data directory's front.
        unsafe { libc::kill(*pid, libc::SIGKILL) };
    }
    let deadline = Instant::now() + ORPHAN_GONE_WITHIN;
    loop {
        found.retain(|pid| {
            // SAFETY: waitpid without blocking (only this process's children are reaped: a front a launcher before this
            // one started in this process), then signal 0, which only asks whether it is there.
            unsafe {
                libc::waitpid(*pid, std::ptr::null_mut(), libc::WNOHANG);
                libc::kill(*pid, 0) == 0
            }
        });
        if found.is_empty() || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    for pid in &found {
        log::warn(&format!("the front left from before (pid {pid}) is still there {} ms after it was killed", ORPHAN_GONE_WITHIN.as_millis()));
    }
    if let Some(pid) = said.filter(|pid| !found.contains(pid) && Some(*pid) != keep) {
        forget_pid(&pid_file, pid);
    }
}

/// Whether `args` are a front's (`--builder mesh`) listening at `socket`: the same path, or one in the same directory
/// as the system resolves it (macOS's /var is /private/var).
fn fronts_of(args: &[std::ffi::OsString], socket: &Path) -> bool {
    let mesh = args.windows(2).any(|w| w[0] == "--builder" && w[1] == "mesh");
    let at = args.windows(2).find(|w| w[0] == "--socket").map(|w| PathBuf::from(&w[1]));
    mesh && at.is_some_and(|at| same_socket(&at, socket))
}

fn same_socket(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let dir = |p: &Path| p.parent().and_then(|d| std::fs::canonicalize(d).ok());
    a.file_name() == b.file_name() && a.file_name().is_some() && dir(a).is_some() && dir(a) == dir(b)
}

/// The processes of this user, as the system lists them.
#[cfg(target_os = "macos")]
fn own_processes() -> Vec<i32> {
    unsafe extern "C" {
        fn proc_listpids(kind: u32, typeinfo: u32, buffer: *mut libc::c_void, buffersize: libc::c_int) -> libc::c_int;
    }
    const PROC_UID_ONLY: u32 = 4;
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    // SAFETY: a null buffer asks for the size needed.
    let size = unsafe { proc_listpids(PROC_UID_ONLY, uid, std::ptr::null_mut(), 0) };
    if size <= 0 {
        return vec![];
    }
    // Room for some started meanwhile.
    let mut pids = vec![0i32; size as usize / std::mem::size_of::<i32>() + 64];
    // SAFETY: a live buffer of the size given.
    let got = unsafe { proc_listpids(PROC_UID_ONLY, uid, pids.as_mut_ptr().cast(), (pids.len() * std::mem::size_of::<i32>()) as libc::c_int) };
    if got <= 0 {
        return vec![];
    }
    pids.truncate(got as usize / std::mem::size_of::<i32>());
    pids.retain(|pid| *pid > 0);
    pids
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn own_processes() -> Vec<i32> {
    let Ok(dir) = std::fs::read_dir("/proc") else { return vec![] };
    dir.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok()).collect()
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "android")))]
fn own_processes() -> Vec<i32> {
    vec![]
}

/// A process's arguments, where it is this user's (KERN_PROCARGS2: argc, the executable's path, then the arguments).
#[cfg(target_os = "macos")]
fn args_of(pid: i32) -> Option<Vec<std::ffi::OsString>> {
    use std::os::unix::ffi::OsStrExt;
    const CTL_KERN: libc::c_int = 1;
    const KERN_ARGMAX: libc::c_int = 8;
    const KERN_PROCARGS2: libc::c_int = 49;
    let mut most: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    let mut name = [CTL_KERN, KERN_ARGMAX];
    // SAFETY: sysctl reading one int into a live one of its size.
    if unsafe { libc::sysctl(name.as_mut_ptr(), 2, (&mut most as *mut libc::c_int).cast(), &mut size, std::ptr::null_mut(), 0) } != 0 || most <= 0 {
        return None;
    }
    let mut buf = vec![0u8; most as usize];
    let mut size = buf.len();
    let mut name = [CTL_KERN, KERN_PROCARGS2, pid];
    // SAFETY: sysctl into a live buffer of the size given; it fails for another user's process.
    if unsafe { libc::sysctl(name.as_mut_ptr(), 3, buf.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) } != 0 {
        return None;
    }
    let buf = buf.get(..size)?;
    let argc = i32::from_ne_bytes(buf.get(..4)?.try_into().ok()?);
    let mut rest = &buf[4..];
    // The executable's path, then the NULs that pad it.
    let path_end = rest.iter().position(|b| *b == 0)?;
    rest = &rest[path_end..];
    let start = rest.iter().position(|b| *b != 0)?;
    rest = &rest[start..];
    Some(rest.split(|b| *b == 0).take(argc.max(0) as usize).map(|a| std::ffi::OsStr::from_bytes(a).to_os_string()).collect())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn args_of(pid: i32) -> Option<Vec<std::ffi::OsString>> {
    use std::os::unix::ffi::OsStrExt;
    // Its real uid this user's (Uid: real, effective, saved, filesystem).
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let uid: u32 = status.lines().find(|l| l.starts_with("Uid:"))?.split_whitespace().nth(1)?.parse().ok()?;
    // SAFETY: getuid has no preconditions.
    if uid != unsafe { libc::getuid() } {
        return None;
    }
    let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    Some(cmdline.split(|b| *b == 0).filter(|a| !a.is_empty()).map(|a| std::ffi::OsStr::from_bytes(a).to_os_string()).collect())
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "android")))]
fn args_of(_pid: i32) -> Option<Vec<std::ffi::OsString>> {
    None
}

#[cfg(test)]
mod orphan_tests {
    use super::{args_of, fronts_of};
    use std::ffi::OsString;
    use std::path::Path;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn a_front_is_known_by_its_builder_and_socket() {
        let socket = Path::new("/data/run/front.sock");
        assert!(fronts_of(&args(&["/app/station/stillfail-pion", "--builder", "mesh", "--socket", "/data/run/front.sock", "--shell-dir", "/data/run/front"]), socket));
        assert!(!fronts_of(&args(&["an-older-front", "--builder", "mesh", "--socket", "/other/run/front.sock"]), socket));
        assert!(!fronts_of(&args(&["stillfail-pion", "--builder", "footprint", "--socket", "/data/run/front.sock"]), socket));
        assert!(!fronts_of(&args(&["stillfail-pion", "--serve", "/data/run/front.sock"]), socket));
    }

    #[test]
    fn a_socket_through_a_link_to_its_directory_is_the_same() {
        let dir = std::env::temp_dir().join(format!("front-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("real/run")).unwrap();
        std::os::unix::fs::symlink(dir.join("real"), dir.join("link")).unwrap();
        let through = dir.join("link/run/front.sock");
        let list = vec![OsString::from("--builder"), OsString::from("mesh"), OsString::from("--socket"), through.into_os_string()];
        assert!(fronts_of(&list, &dir.join("real/run/front.sock")));
        assert!(!fronts_of(&list, &dir.join("real/run/other.sock")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn this_process_s_own_arguments_read() {
        let own = args_of(std::process::id() as i32).expect("this process's arguments");
        assert_eq!(own, std::env::args_os().collect::<Vec<_>>());
    }
}

/// A missing field means a front from before identities were carried. If dyld could not read a recorded UUID, keep
/// the front: repeatedly replacing it would interrupt every handover without making its identity any more certain.
#[cfg(any(target_os = "macos", test))]
fn identity_needs_refresh(recorded: bool, before: Option<&str>, now: Option<&str>) -> bool {
    !recorded || matches!((before, now), (Some(a), Some(b)) if a != b)
}

/// UUID of the executable actually running, not the path the updater may already have replaced.
#[cfg(target_os = "macos")]
fn executable_uuid() -> Option<String> {
    unsafe extern "C" {
        fn _dyld_get_image_header(index: u32) -> *const u8;
    }
    // SAFETY: dyld's first image is this live executable; its 64-bit header and declared load commands are mapped.
    let image = unsafe { _dyld_get_image_header(0) };
    if image.is_null() { return None; }
    // All supported macOS station builds are 64-bit. Check the bounded load command size before reading it.
    let header = unsafe { std::slice::from_raw_parts(image, 32) };
    if u32::from_ne_bytes(header[0..4].try_into().ok()?) != 0xfeedfacf { return None; }
    let size = u32::from_ne_bytes(header[20..24].try_into().ok()?) as usize;
    if size > 1024 * 1024 { return None; }
    let commands = unsafe { std::slice::from_raw_parts(image.add(32), size) };
    uuid_in_commands(commands)
}

#[cfg(any(target_os = "macos", test))]
fn uuid_in_commands(mut commands: &[u8]) -> Option<String> {
    while commands.len() >= 8 {
        let kind = u32::from_ne_bytes(commands[0..4].try_into().ok()?);
        let size = u32::from_ne_bytes(commands[4..8].try_into().ok()?) as usize;
        if size < 8 || size > commands.len() { return None; }
        if kind == 0x1b && size >= 24 {
            return Some(commands[8..24].iter().map(|b| format!("{b:02x}")).collect());
        }
        commands = &commands[size..];
    }
    None
}

#[cfg(test)]
mod identity_tests {
    use super::{identity_needs_refresh, uuid_in_commands};

    #[test]
    fn old_front_is_replaced_once_and_same_launcher_keeps_connections() {
        assert!(identity_needs_refresh(false, None, Some("new")));
        assert!(!identity_needs_refresh(true, Some("new"), Some("new")));
        assert!(identity_needs_refresh(true, Some("old"), Some("new")));
        assert!(!identity_needs_refresh(true, None, Some("new")));
        assert!(!identity_needs_refresh(true, Some("old"), None));
    }

    #[test]
    fn reads_uuid_after_another_load_command_and_rejects_bad_lengths() {
        let mut commands = Vec::new();
        commands.extend_from_slice(&1u32.to_ne_bytes());
        commands.extend_from_slice(&8u32.to_ne_bytes());
        commands.extend_from_slice(&0x1bu32.to_ne_bytes());
        commands.extend_from_slice(&24u32.to_ne_bytes());
        commands.extend(0..16);
        assert_eq!(uuid_in_commands(&commands).as_deref(), Some("000102030405060708090a0b0c0d0e0f"));
        assert_eq!(uuid_in_commands(&commands[..commands.len() - 1]), None);
        commands[4..8].copy_from_slice(&0u32.to_ne_bytes());
        assert_eq!(uuid_in_commands(&commands), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn loaded_executable_uuid_matches_the_file() {
        let file = std::env::current_exe().unwrap();
        let output = std::process::Command::new("dwarfdump").arg("--uuid").arg(file).output().unwrap();
        assert!(output.status.success());
        let printed = String::from_utf8(output.stdout).unwrap();
        let uuid = printed.split_whitespace().nth(1).unwrap().replace('-', "").to_lowercase();
        assert_eq!(super::executable_uuid().as_deref(), Some(uuid.as_str()));
    }
}

/// Where it said it listens and how it hands streams (`{"listening": path, "streams": n}`, its first line), within
/// LISTENS_WITHIN.
fn listening(out: &mut std::process::ChildStdout) -> Option<(String, u64)> {
    let deadline = LISTENS_WITHIN.deadline();
    let mut line = vec![];
    let mut byte = [0u8; 1];
    loop {
        let timeout = poll_timeout(deadline)?;
        let mut fd = libc::pollfd { fd: out.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: poll on one live pollfd.
        let polled = unsafe { libc::poll(&mut fd, 1, timeout) };
        if polled < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        if polled <= 0 {
            return None;
        }
        match out.read(&mut byte) {
            Ok(1) if byte[0] == b'\n' => break,
            Ok(1) => line.push(byte[0]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            _ => return None,
        }
    }
    let said: Value = serde_json::from_slice(&line).ok()?;
    let path = said["listening"].as_str().filter(|s| !s.is_empty())?;
    let streams = match said.get("streams") {
        None => 1,
        Some(v) => v.as_u64().filter(|&n| n >= 1)?,
    };
    Some((path.to_string(), streams))
}

/// Whether the front listening at `socket` answers an ask within `within`: a connection as a Node's, one line asked
/// and its answer read, then closed (it parts with the connection as with a Node's that went: pion/station/packages/front/src/mesh.pion,
/// quietly). A connection alone would not do: the system takes it into the socket's backlog whether or not the program
/// runs. The ask is the endpoint's relays (`relayStatus`), which goes through the shell to its iroh endpoint where one is
/// bound, so a front whose socket's loop runs while its shell or endpoint is held is not taken for one that answers; none
/// bound, it is answered an error of the same id.
pub fn answers(socket: &Path, within: Duration) -> bool {
    use std::io::{BufRead, BufReader, Write};
    let Some(stream) = connect_now(socket) else { return false };
    if stream.set_read_timeout(Some(within)).is_err() || stream.set_write_timeout(Some(within)).is_err() {
        return false;
    }
    if (&stream).write_all(b"{\"id\":1,\"op\":\"relayStatus\"}\n").is_err() {
        return false;
    }
    let mut line = String::new();
    let read = BufReader::new(&stream).read_line(&mut line);
    let _ = stream.shutdown(std::net::Shutdown::Both);
    read.is_ok_and(|n| n > 0) && serde_json::from_str::<Value>(&line).is_ok_and(|said| said["id"] == 1)
}

/// A connection to `socket` made at once, or none: one whose backlog is full (a program that does not take them) is
/// not waited on.
fn connect_now(socket: &Path) -> Option<std::os::unix::net::UnixStream> {
    use std::os::unix::ffi::OsStrExt;
    // SAFETY: a socket made here, owned by the OwnedFd from the start.
    let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if fd < 0 {
        return None;
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    // SAFETY: fcntl on the descriptor just made.
    unsafe {
        libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC);
        let flags = libc::fcntl(fd.as_raw_fd(), libc::F_GETFL);
        libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK);
    }
    // SAFETY: a zeroed sockaddr_un, its path copied in within its length (one byte left for the NUL).
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    let path = socket.as_os_str().as_bytes();
    if path.len() >= addr.sun_path.len() {
        return None;
    }
    for (to, from) in addr.sun_path.iter_mut().zip(path) {
        *to = *from as libc::c_char;
    }
    let len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
    // SAFETY: connect with the address filled above.
    if unsafe { libc::connect(fd.as_raw_fd(), (&addr as *const libc::sockaddr_un).cast(), len) } != 0 {
        return None;
    }
    // SAFETY: as above; blocking again, the reads and writes then bounded by their timeouts.
    unsafe {
        let flags = libc::fcntl(fd.as_raw_fd(), libc::F_GETFL);
        libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, flags & !libc::O_NONBLOCK);
    }
    Some(std::os::unix::net::UnixStream::from(fd))
}

#[cfg(test)]
mod engine_tests {
    use super::{
        CurrentFront, ENGINE, Front, GENERATION, PROBE_STDOUT_LIMIT, PROBE_TIMEOUT_BACKOFF, PROBE_TIMEOUT_COOLDOWN, ProbeError,
        STREAMS, engine_of_args, probe_pion_mesh_support, resolve_override_path,
        usable_program_with_clock, version_supports_mesh,
    };
    use serde_json::json;
    use std::ffi::{OsStr, OsString};
    use std::os::fd::IntoRawFd;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use crate::Within;

    /// Probes on a held clock: a stand-in that answers is waited for however busy the machine is.
    const HELD: Within = Within::Held;
    /// Already past its deadline: a probe times out however fast or slow the stand-in starts.
    const PASSED: Within = Within::Wall(Duration::ZERO);

    static SEQ: AtomicU64 = AtomicU64::new(0);
    /// Serializes tests that exercise the process-global probe timeout backoff.
    static EXEC_LOCK: Mutex<()> = Mutex::new(());

    fn temp_dir(tag: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("front-engine-{tag}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_script(path: &Path, body: &str, executable: bool) {
        crate::tests::write_test_executable(path, body, executable);
    }

    /// A stand-in for the release's Pion program: its `--version` says it serves `mesh`, and as the front it says where
    /// it listens and runs until its stdin ends.
    fn write_pion(path: &Path) {
        write_script(
            path,
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'stillfail-pion 0.1.0 modes:footprint,mesh'; exit 0; fi\nprintf '{\"listening\":\"%s\",\"streams\":8}\\n' \"$4\"\nexec cat > /dev/null\n",
            true,
        );
    }

    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only asks whether it is there.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// A live process taken for a front a launcher before this one started (its stdin the pipe handed on), its pid and
    /// that pipe's write end.
    fn running(program: &str, args: &[&str]) -> (i32, i32) {
        let mut child = Command::new(program).args(args).stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
        let pid = child.id() as i32;
        let input = child.stdin.take().unwrap().into_raw_fd();
        drop(child);
        (pid, input)
    }

    #[test]
    fn version_supports_mesh_uses_first_match_and_exact_csv_boundaries() {
        assert!(version_supports_mesh("stillfail-pion 0.3.0 modes:footprint,forward,mesh"));
        assert!(version_supports_mesh("stillfail-pion 0.3.0 modes:mesh"));
        assert!(version_supports_mesh("stillfail-pion 0.3.0 modes:footprint,mesh,serve\n"));
        // ECMAScript whitespace prefixes (U+00A0 NBSP, U+000B VT) are accepted.
        assert!(version_supports_mesh("stillfail-pion 0.3.0\u{00A0}modes:mesh"));
        assert!(version_supports_mesh("stillfail-pion 0.3.0\u{000B}modes:mesh"));
        // Non-whitespace suffix (e.g. `.v2`) is rejected rather than truncated to `mesh`.
        assert!(!version_supports_mesh("stillfail-pion 0.3.0 modes:mesh.v2"));
        assert!(!version_supports_mesh("stillfail-pion 0.3.0 modes:footprint,mesh2"));
        assert!(!version_supports_mesh("stillfail-pion 0.3.0 modes:footprint,submesh"));
        assert!(!version_supports_mesh("stillfail-pion 0.3.0 xmodes:mesh"));
        assert!(!version_supports_mesh("stillfail-pion 0.3.0"));
        // Only the FIRST valid modes: token is consulted.
        assert!(!version_supports_mesh("stillfail-pion 0.3.0 modes:footprint,mesh2 modes:mesh"));
    }

    #[test]
    fn probe_handles_timeout_oversized_truncation_and_nonzero_exit() {
        let _exec = EXEC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("probe-edge");

        // A slow binary is killed and classified as TimedOut (transient).
        let slow = dir.join("pion-slow");
        write_script(&slow, "#!/bin/sh\nsleep 5\n", true);
        match probe_pion_mesh_support(&slow, PASSED) {
            Err(ProbeError::TimedOut(msg)) => assert!(msg.contains("timed out"), "{msg}"),
            other => panic!("expected ProbeError::TimedOut, got {other:?}"),
        }

        // Output past 64 KiB right across `modes:mesh2` fails (never truncated to `mesh`).
        let big = dir.join("pion-big");
        let pad_len = PROBE_STDOUT_LIMIT - "modes:mesh".len();
        write_script(
            &big,
            &format!("#!/bin/sh\nawk 'BEGIN{{for(i=0;i<{pad_len};i++) printf \" \"; printf \"modes:mesh2\\n\"}}'\n"),
            true,
        );
        match probe_pion_mesh_support(&big, HELD) {
            Err(ProbeError::Deterministic(msg)) => assert!(msg.contains("exceeded"), "{msg}"),
            other => panic!("expected ProbeError::Deterministic(exceeded), got {other:?}"),
        }

        // `modes:mesh` with exit 1 fails.
        let exit1 = dir.join("pion-exit1");
        write_script(&exit1, "#!/bin/sh\necho 'stillfail-pion 0.3.0 modes:mesh'\nexit 1\n", true);
        match probe_pion_mesh_support(&exit1, HELD) {
            Err(ProbeError::Deterministic(msg)) => assert!(msg.contains("exited"), "{msg}"),
            other => panic!("expected ProbeError::Deterministic(exited), got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_relative_override_resolves_to_the_working_directory() {
        let resolved = resolve_override_path(Some(OsStr::new("stillfail-pion"))).expect("resolved");
        assert!(resolved.is_absolute(), "override must be absolute: {}", resolved.display());
        assert_eq!(resolved.file_name().and_then(|n| n.to_str()), Some("stillfail-pion"));
        assert_eq!(resolve_override_path(Some(OsStr::new("  \u{FEFF} "))), None);
        assert_eq!(resolve_override_path(None), None);
    }

    #[test]
    fn the_program_is_used_only_where_it_is_executable_and_its_version_says_mesh() {
        let _exec = EXEC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("usable");
        let app = dir.join("app");
        let data = dir.join("data");
        std::fs::create_dir_all(data.join("run")).unwrap();
        // The probes' clock, moved only by the test: each read says the next of `reads` (seconds from `t0`), then the
        // last again; the cooldown's `Instant` and the backoff file's Unix milliseconds move together.
        let t0 = std::time::Instant::now();
        let ms0 = 1_800_000_000_000u64;
        let at = |secs: u64| (t0 + Duration::from_secs(secs), ms0 + secs * 1000);
        let scripted = |reads: Vec<u64>| {
            let next = std::cell::Cell::new(0usize);
            move || {
                let i = next.get();
                next.set(i + 1);
                at(reads[i.min(reads.len() - 1)])
            }
        };
        let usable_program = |app: &Path, data: Option<&Path>, var: Option<&OsStr>, within| {
            usable_program_with_clock(app, data, var, within, &scripted(vec![0]))
        };

        // The release's own.
        let in_app = app.join("station/stillfail-pion");
        write_pion(&in_app);
        assert_eq!(usable_program(&app, Some(&data), None, HELD), Some(in_app.clone()));
        // An override instead of it (a blank one is none).
        let given = dir.join("pion-given");
        write_pion(&given);
        assert_eq!(usable_program(&app, Some(&data), Some(given.as_os_str()), HELD), Some(given.clone()));
        assert_eq!(usable_program(&app, Some(&data), Some(OsStr::new("  ")), HELD), Some(in_app.clone()));
        // Missing, not executable, without exact `mesh`, failing `--version`: none.
        assert_eq!(usable_program(&app, Some(&data), Some(dir.join("pion-missing").as_os_str()), HELD), None);
        let nonexec = dir.join("pion-nonexec");
        write_script(&nonexec, "#!/bin/sh\necho 'stillfail-pion 0.3.0 modes:mesh'\n", false);
        assert_eq!(usable_program(&app, Some(&data), Some(nonexec.as_os_str()), HELD), None);
        let mesh2 = dir.join("pion-mesh2");
        write_script(&mesh2, "#!/bin/sh\necho 'stillfail-pion 0.3.0 modes:footprint,mesh2'\n", true);
        assert_eq!(usable_program(&app, Some(&data), Some(mesh2.as_os_str()), HELD), None);
        let failing = dir.join("pion-fail");
        write_script(&failing, "#!/bin/sh\nexit 1\n", true);
        assert_eq!(usable_program(&app, Some(&data), Some(failing.as_os_str()), HELD), None);

        // A probe begun at 0 s that timed out at 10 s is not run again for the same file until 10 s + the cooldown,
        // in this process and across a `renew` (the backoff file alike), and is once the file changes. The stand-in
        // answers once its `ready` is there: run again within the cooldown, it would be taken.
        let cooldown = PROBE_TIMEOUT_COOLDOWN.as_secs();
        let slow_pion = |name: &str| {
            let program = dir.join(name);
            let ready = dir.join(format!("{name}-ready"));
            write_script(
                &program,
                &format!("#!/bin/sh\nif [ ! -f '{}' ]; then exec sleep 10; fi\necho 'stillfail-pion 0.3.0 modes:mesh'\n", ready.display()),
                true,
            );
            (program, ready)
        };
        for renewed in [false, true] {
            let (slow, ready) = slow_pion(if renewed { "pion-slow-renewed" } else { "pion-slow" });
            let probe = |reads: Vec<u64>, within| usable_program_with_clock(&app, Some(&data), Some(slow.as_os_str()), within, &scripted(reads));
            assert_eq!(probe(vec![0, 10], PASSED), None, "begun at 0 s, timed out at 10 s");
            assert!(data.join("run/front-probe-backoff.json").is_file());
            std::fs::write(&ready, b"").unwrap();
            if renewed {
                // As a launcher after `renew` has it: only the backoff file.
                *PROBE_TIMEOUT_BACKOFF.lock().unwrap_or_else(|e| e.into_inner()) = None;
            }
            assert_eq!(probe(vec![cooldown], HELD), None, "the cooldown runs from the timeout (renewed: {renewed})");
            assert_eq!(probe(vec![10 + cooldown - 1], HELD), None, "still within it (renewed: {renewed})");
            assert_eq!(probe(vec![10 + cooldown], HELD), Some(slow.clone()), "probed again once it is over (renewed: {renewed})");
            assert!(!data.join("run/front-probe-backoff.json").exists());
        }
        let (slow, _) = slow_pion("pion-slow-changed");
        let probe = |reads: Vec<u64>, within| usable_program_with_clock(&app, Some(&data), Some(slow.as_os_str()), within, &scripted(reads));
        assert_eq!(probe(vec![0, 10], PASSED), None);
        write_pion(&slow);
        assert_eq!(probe(vec![11], HELD), Some(slow.clone()), "a changed file is probed at once");
        assert!(!data.join("run/front-probe-backoff.json").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_config_whose_readers_say_mb_starts_the_pion_front() {
        let _exec = EXEC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("readers-mb");
        let app = dir.join("app");
        let data = dir.join("data");
        std::fs::create_dir_all(data.join("run")).unwrap();
        write_pion(&app.join("station/stillfail-pion"));
        // As the rescue stations' config.json has it: no longer an engine choice for the front.
        std::fs::write(data.join("config.json"), r#"{"readers":{"*":"mb","mesh":"mb"}}"#).unwrap();
        let front = Front::start_with(&app, &data, None).expect("the Pion front");
        assert_eq!(front.engine, ENGINE);
        assert_eq!(front.socket, data.join("run/front.sock"));
        assert_eq!(front.state()["engine"], json!("pion"));
        assert!(alive(front.pid));
        let pid = front.pid;
        front.end();
        assert!(!alive(pid));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn without_a_usable_pion_program_there_is_no_front_and_nodes_bind_directly() {
        let _exec = EXEC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("no-pion");
        let app = dir.join("app");
        let data = dir.join("data");
        std::fs::create_dir_all(data.join("run")).unwrap();
        std::fs::create_dir_all(app.join("station")).unwrap();
        // None in the release: no front, and none to try again (`in_release`).
        assert!(Front::start_with(&app, &data, None).is_none());
        assert!(!Front::in_release_with(&app, None));
        // One that fails its probe: no front for now, tried again later (`in_release`).
        let program = app.join("station/stillfail-pion");
        write_script(&program, "#!/bin/sh\nexit 1\n", true);
        assert!(Front::start_with(&app, &data, None).is_none());
        assert!(Front::in_release_with(&app, None));
        // One that passes its probe but does not listen: no front either.
        write_script(&program, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'stillfail-pion 0.1.0 modes:mesh'; exit 0; fi\nexit 1\n", true);
        assert!(Front::start_with(&app, &data, None).is_none());
        assert!(!data.join("run/front.pid").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_front_taken_up_from_a_launcher_before_pion_only_fronts_is_replaced_by_the_pion_front() {
        let _exec = EXEC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_dir("take-up");
        let app = dir.join("app");
        let data = dir.join("data");
        std::fs::create_dir_all(data.join("run")).unwrap();
        write_pion(&app.join("station/stillfail-pion"));
        let socket = data.join("run/front.sock");

        // As a launcher before Pion-only fronts handed it on (`renew`): current streams and generation, engine "mb".
        let (old, input) = running("/bin/cat", &[]);
        let state = json!({
            "pid": old, "input": input, "socket": socket, "streams": STREAMS, "generation": GENERATION,
            "engine": "mb", "requested": "pion", "spawnSource": "default", "fallbackSource": "default",
        });
        let taken = Front::resumed(&state).expect("taken up");
        assert_eq!(std::fs::read_to_string(data.join("run/front.pid")).unwrap().trim(), old.to_string());
        assert!(matches!(taken.current_with(&app, None, false), CurrentFront::Ended));
        assert!(!alive(old), "the old front is gone before the Pion one binds the station's endpoint");
        assert!(!data.join("run/front.pid").exists());
        let pion = Front::start_with(&app, &data, None).expect("the Pion front in its place");
        assert_eq!(pion.engine, ENGINE);

        // The Pion front, handed on in turn (`renew` again): kept, not restarted.
        let handed = pion.state();
        let pid = pion.pid;
        // (its stdin's pipe handed on, as `renew` keeps it open across `execv`)
        let _ = pion.input.into_raw_fd();
        let kept = match Front::resumed(&handed).expect("taken up").current_with(&app, None, false) {
            CurrentFront::Kept(front) => front,
            _ => panic!("the release's Pion front is kept across a renew"),
        };
        assert_eq!(kept.pid, pid);
        assert!(alive(pid));
        kept.end();

        // One from before `engine` was recorded: told by its program, which is not `stillfail-pion`.
        let (older, input) = running("/bin/cat", &[]);
        let state = json!({ "pid": older, "input": input, "socket": socket, "streams": STREAMS, "generation": GENERATION });
        let taken = Front::resumed(&state).expect("taken up");
        assert_eq!(taken.engine, "unknown");
        assert!(matches!(taken.current_with(&app, None, false), CurrentFront::Ended));
        assert!(!alive(older));

        // The release without the program: a Pion front taken up is ended, none started in its place.
        let (pion_like, input) = running("/bin/cat", &[]);
        let state = json!({ "pid": pion_like, "input": input, "socket": socket, "streams": STREAMS, "generation": GENERATION, "engine": "pion" });
        let taken = Front::resumed(&state).expect("taken up");
        let bare = dir.join("bare-app");
        assert!(matches!(taken.current_with(&bare, None, false), CurrentFront::EndedForDirectBind));
        assert!(!alive(pion_like));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_front_of_an_older_streams_generation_or_launcher_identity_is_replaced_once() {
        let dir = temp_dir("older");
        let app = dir.join("app");
        let data = dir.join("data");
        std::fs::create_dir_all(data.join("run")).unwrap();
        write_pion(&app.join("station/stillfail-pion"));
        let socket = data.join("run/front.sock");
        for (streams, generation, identity_changed) in [(STREAMS - 1, GENERATION, false), (STREAMS, GENERATION - 1, false), (STREAMS, GENERATION, true)] {
            let (pid, input) = running("/bin/cat", &[]);
            let state = json!({ "pid": pid, "input": input, "socket": socket, "streams": streams, "generation": generation, "engine": "pion" });
            let taken = Front::resumed(&state).expect("taken up");
            assert!(matches!(taken.current_with(&app, None, identity_changed), CurrentFront::Ended));
            assert!(!alive(pid));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_engine_of_a_front_from_before_engine_was_recorded_is_told_by_its_program() {
        let args = |list: &[&str]| list.iter().map(OsString::from).collect::<Vec<_>>();
        assert_eq!(engine_of_args(Some(&args(&["/opt/stillfail/station/stillfail-pion", "--builder", "mesh"]))), ENGINE);
        assert_eq!(engine_of_args(Some(&args(&["/opt/stillfail/station/an-older-front", "--builder", "mesh"]))), "unknown");
        assert_eq!(engine_of_args(None), "unknown");
    }

    #[test]
    fn front_malloc_arena_max_defaults_to_two_and_respects_override() {
        assert_eq!(super::front_malloc_arena_max(None), Some("2"));
        assert_eq!(super::front_malloc_arena_max(Some(std::ffi::OsStr::new(""))), Some("2"));
        assert_eq!(super::front_malloc_arena_max(Some(std::ffi::OsStr::new("4"))), None);
    }

    #[test]
    fn answers_accepts_matching_id_and_sends_relay_status_request() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let dir = temp_dir("answers-ok");
        let socket = dir.join("front.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let peer = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_line = String::new();
            BufReader::new(&stream).read_line(&mut req_line).unwrap();
            let req: serde_json::Value = serde_json::from_str(&req_line).unwrap();
            assert_eq!(req["id"], 1);
            assert_eq!(req["op"], "relayStatus");
            stream.write_all(b"{\"id\":1,\"error\":\"no operation relayStatus\"}\n").unwrap();
        });
        assert!(super::answers(&socket, Duration::from_secs(5)));
        peer.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn answers_rejects_wrong_id_invalid_json_eof_and_missing_socket() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        let dir = temp_dir("answers-bad");
        let socket = dir.join("front.sock");
        assert!(!super::answers(&socket, Duration::from_secs(5)));
        let listener = UnixListener::bind(&socket).unwrap();
        let replies: &[Option<&[u8]>] = &[
            Some(b"{\"id\":2,\"ok\":true}\n"),
            Some(b"not-json\n"),
            None, // immediate EOF
        ];
        let peer = std::thread::spawn(move || {
            for reply in replies {
                let (mut stream, _) = listener.accept().unwrap();
                let mut req_line = String::new();
                let _ = BufReader::new(&stream).read_line(&mut req_line);
                if let Some(bytes) = reply {
                    let _ = stream.write_all(bytes);
                }
            }
        });
        for _ in 0..3 {
            assert!(!super::answers(&socket, Duration::from_secs(5)));
        }
        peer.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn answers_times_out_when_peer_holds_socket_without_replying() {
        use std::os::unix::net::UnixListener;
        let dir = temp_dir("answers-timeout");
        let socket = dir.join("front.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let peer = std::thread::spawn(move || {
            let _held = listener.accept().unwrap();
            let _ = done_rx.recv();
        });
        assert!(!super::answers(&socket, Duration::from_millis(50)));
        let _ = done_tx.send(());
        peer.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
