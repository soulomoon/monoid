//! The station's Node processes under the launcher, as one state machine for every platform: started, ready, crashed
//! and started again after a backoff that doubles (back to the first once a Node served `stable`), given up after
//! START_FAILURES starts in a row that never got ready, handed over to a new Node beside the old one (where the
//! platform can: Unix's SIGUSR2), drained, stopped (killed when it does not stop in time), stopped with the parent.
//!
//! run.rs (Unix) and run_windows.rs give it their processes (`Os`, `Process`) and tell it what happened (a line from a
//! Node, a Node's end, a stop, a handover asked for); they decide nothing of the lifecycle themselves, so a change to
//! restarts, timeouts or stopping is made here once and tested here once, on every platform.

use std::cell::Cell;
use std::io::Result;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

use serde_json::Value;

use crate::data::{self, now_ms, write_whole};
use crate::log;

pub struct Options {
    pub data: PathBuf,
    pub app: PathBuf,
    pub port: u16,
    pub named: bool,
    pub with_parent: bool,
    /// Run by a launcher of this station becoming this one at a handover (`--resume`, run.rs `renew`): what it hands
    /// on, taken up instead of a start.
    pub resume: Option<String>,
}

/// How long things may take. Tests shorten them (STILLFAIL_LAUNCHER_TIMES: `ready=ms,exit=ms,…`).
#[derive(Clone, Copy, Debug)]
pub struct Times {
    /// A new Node's wait to say ready on a handover, before the handover is given up.
    pub ready: Duration,
    /// The old Node's to exit once told to hand over; a stopped one's. Then it is killed.
    pub exit: Duration,
    pub stop: Duration,
    /// Restarts after an unexpected exit: `backoff` doubled each time, up to `backoff_max`; back to `backoff` after a
    /// Node that ran `stable` since it was ready.
    pub backoff: Duration,
    pub backoff_max: Duration,
    pub stable: Duration,
    /// --with-parent: how often the parent is looked for.
    pub parent: Duration,
    /// How long run/drained stays when nobody stops the station (the Rust station's DRAINED_LIMIT).
    pub drained: Duration,
    /// A Node's, once it serves (ready, or handed over to), to take over: serve every entrance (TAKEN_OVER). The old one
    /// exiting (`exit`) and Node waiting for it (agents.ts PREVIOUS_LIMIT_MS, 40 s) fit in it. Counted again from each
    /// time it says it is still `taking`: one a loaded machine makes slow gets there, and ending it would only start
    /// the same work over (2026-11-06: six in a row on a station); one that hangs is ended.
    pub take: Duration,
    /// After a handover whose new Node did not take over, the wait before a Node is started again: the installer's to
    /// put the release from before back (the old Node is gone by then; this way the next one runs on it).
    pub rollback: Duration,
    /// A front (front.rs) that ends sooner than this after it started is not started again at once (it would only end
    /// again), but after `front_retry`.
    pub front: Duration,
    /// A Node that has taken over and says it is alive (`{"heartbeat":true}`, from its main thread's loop: main.ts) and
    /// then says nothing for this long is hung (its main thread held, a deadlock, a heap that will not end it): killed
    /// and started again. One that never said it (a release from before `--launcher-heartbeat`) is never held to it.
    pub heartbeat: Duration,
    /// After the front was given up (`front_gone`), the wait before one is started again: doubled each time it does not
    /// start, up to FRONT_RETRY_MOST. Started, the Node serving hands over to one linked to it.
    pub front_retry: Duration,
    /// How often the front is asked whether it answers (a line on its socket answered): FRONT_MISSES in a row that are
    /// not, and it is killed (then started again as after any end of it).
    pub front_probe: Duration,
    /// After a Node is sent SIGKILL, how long its end may take to be seen before it is let go (a process stuck in the
    /// kernel, Linux's uninterruptible `D` state, does not end on SIGKILL): its slot freed so a handover, a restart or
    /// the launcher's exit is not held for it for good (Node waits `exit` + this for the process before it:
    /// station/src/ops/previous.ts PREVIOUS_LIMIT_MS).
    pub kill_grace: Duration,
    /// The Node serving, taken over and saying it is alive, says in its health.json (station/src/ops/health.ts) that it
    /// is off its mesh endpoint (`frontAttached: false`, `front: "reconnecting"`) in a workspace, for this long: it
    /// is mended (`watch_mesh`). Zero: never.
    pub mesh_unready: Duration,
}

/// What a Node serves once it has taken over the station: the agents' door (after the sessions are taken up) and the
/// loopback port. Until then it is not "up" for station.json (an installer's handover is not done).
const TAKEN_OVER: [&str; 2] = ["admin", "mcp"];

/// Why the Node serving was given up for not taking over, said as its `node_crashed` `reason`: fixed words of the
/// launcher's own (never what the Node said, nor a port), so a launcher's kill (Windows ends it `exited with 1`) is
/// told apart from an exit of its own.
#[derive(Clone, Copy, Debug, PartialEq)]
enum TakeFailed {
    /// `take` passed (its last `taking` too) with these of TAKEN_OVER not served yet.
    MissingAdmin,
    MissingMcp,
    MissingAdminMcp,
    /// `take` passed serving every entrance: the one before was not gone yet.
    OldNotGone,
    /// It said `failed` (Node: its agents' side did not start).
    Reported,
}

impl TakeFailed {
    fn timed_out(served: &[(String, u16)]) -> TakeFailed {
        let serves = |name: &str| served.iter().any(|(n, _)| n == name);
        match (serves(TAKEN_OVER[0]), serves(TAKEN_OVER[1])) {
            (false, false) => TakeFailed::MissingAdminMcp,
            (false, true) => TakeFailed::MissingAdmin,
            (true, false) => TakeFailed::MissingMcp,
            (true, true) => TakeFailed::OldNotGone,
        }
    }

    fn word(self) -> &'static str {
        match self {
            TakeFailed::MissingAdmin => "take_timeout_missing_admin",
            TakeFailed::MissingMcp => "take_timeout_missing_mcp",
            TakeFailed::MissingAdminMcp => "take_timeout_missing_admin_mcp",
            TakeFailed::OldNotGone => "take_timeout_old_not_gone",
            TakeFailed::Reported => "take_failed_reported",
        }
    }
}

/// Starts in a row that end before Node says ready, after which the launcher gives up (the service starts it again).
pub const START_FAILURES: u32 = 5;

/// A service manager can power off the host after an intentional sleep.
const SLEEP_EXIT: i32 = 42;

/// G6 crash-loop circuit breaker for `"pion"` engine: K = 3 abnormal crashes within 5 minutes (300 s).
pub const PION_BREAKER_THRESHOLD: usize = 3;
pub const PION_BREAKER_WINDOW: Duration = Duration::from_secs(300);

/// Asks of the front in a row that it did not answer, after which it is taken for hung.
pub const FRONT_MISSES: u32 = 3;

/// The longest wait between two tries at starting the front again.
const FRONT_RETRY_MOST: Duration = Duration::from_secs(3600);

/// What the launcher did to recover (a Node or front killed as hung, a crash, a handover given up), a JSON line each in
/// run/: the station that starts next takes the file and logs each as its own (station/src/ops/launcher-events.ts),
/// so they reach the station's log upload; else they were only in stderr. Written whole each time (`write_whole`: never half a line read), the newest EVENTS_KEPT kept.
const EVENTS: &str = "launcher-events.jsonl";
const EVENTS_KEPT: usize = 50;
/// The longest `reason` kept of a handover given up (its words are the launcher's own).
const REASON_MOST: usize = 240;

/// Minimum wall-vs-monotonic skew or wait overshoot treated as a system sleep/wake or OS/VM freeze.
pub const WAKE_JUMP: Duration = Duration::from_secs(15);

/// Monotonic clock anchored to an unbiased 100 ns tick counter (such as Windows'
/// `QueryUnbiasedInterruptTime`, which pauses during S3/S4 sleep and Modern Standby).
#[cfg_attr(not(windows), allow(dead_code))]
pub struct UnbiasedClock {
    origin_instant: Instant,
    origin_ticks_100ns: u64,
    last_ticks_100ns: Cell<u64>,
    last_returned: Cell<Instant>,
    last_fallback_ref: Cell<Instant>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl UnbiasedClock {
    pub fn new(origin_instant: Instant, origin_ticks_100ns: u64) -> Self {
        Self {
            origin_instant,
            origin_ticks_100ns,
            last_ticks_100ns: Cell::new(origin_ticks_100ns),
            last_returned: Cell::new(origin_instant),
            last_fallback_ref: Cell::new(origin_instant),
        }
    }

    /// Maps a 100 ns unbiased tick reading onto an `Instant`. Clamps monotonically so a zero or
    /// backward reading never moves the clock backwards, and splits seconds and nanoseconds before
    /// multiplying to avoid `u64` overflow.
    pub fn now_from_ticks(&self, ticks_100ns: u64) -> Instant {
        let ticks = ticks_100ns.max(self.last_ticks_100ns.get());
        self.last_ticks_100ns.set(ticks);
        let delta = ticks.saturating_sub(self.origin_ticks_100ns);
        let secs = delta / 10_000_000;
        let nanos = ((delta % 10_000_000) * 100) as u32;
        let candidate = self.origin_instant + Duration::new(secs, nanos);
        let monotonic = candidate.max(self.last_returned.get());
        self.last_returned.set(monotonic);
        monotonic
    }

    /// Reads the unbiased clock when `ticks_100ns` is `Some`, or fails open onto `fallback`
    /// deltas when the OS counter is unavailable (`None`) so the clock never freezes permanently.
    /// Strict monotonicity is preserved across both modes and transitions between them.
    pub fn now_or_fallback(&self, ticks_100ns: Option<u64>, fallback: Instant) -> Instant {
        let result = match ticks_100ns {
            Some(ticks) => self.now_from_ticks(ticks),
            None => {
                let delta = fallback.saturating_duration_since(self.last_fallback_ref.get());
                let next = self.last_returned.get() + delta;
                self.last_returned.set(next);
                next
            }
        };
        self.last_fallback_ref.set(fallback.max(self.last_fallback_ref.get()));
        result
    }
}

/// Detects a system sleep/resume or OS/VM process freeze across a blocking wait.
///
/// Triggers when wall-clock elapsed time outpaces monotonic elapsed time by at least `WAKE_JUMP`
/// (monotonic clock paused during sleep), or when monotonic elapsed time overshoots the requested
/// wait by at least `WAKE_JUMP` (process or VM frozen while monotonic clock kept running).
/// Backward wall-clock steps saturate to zero and never trigger.
pub fn detect_system_wake(
    before_wall: SystemTime,
    before_mono: Instant,
    requested_wait: Option<Duration>,
    after_wall: SystemTime,
    after_mono: Instant,
) -> bool {
    let wall_delta = after_wall.duration_since(before_wall).unwrap_or_default();
    let mono_delta = after_mono.saturating_duration_since(before_mono);
    let wall_skew = wall_delta.saturating_sub(mono_delta);
    let wait_overshoot = requested_wait.map_or(Duration::ZERO, |req| mono_delta.saturating_sub(req));
    wall_skew >= WAKE_JUMP || wait_overshoot >= WAKE_JUMP
}

impl Times {
    pub fn of_env() -> Times {
        let s = Duration::from_secs;
        let mut times = Times { ready: s(60), exit: s(30), stop: s(30), backoff: s(1), backoff_max: s(60), stable: s(60), parent: s(2), drained: s(300), take: s(90), rollback: s(10), front: s(10), heartbeat: s(90), front_retry: s(300), front_probe: s(30), kill_grace: s(10), mesh_unready: s(90) };
        for pair in std::env::var("STILLFAIL_LAUNCHER_TIMES").unwrap_or_default().split(',') {
            let Some((key, ms)) = pair.split_once('=') else { continue };
            let Ok(ms) = ms.trim().parse::<u64>() else { continue };
            let slot = match key.trim() {
                "ready" => &mut times.ready,
                "exit" => &mut times.exit,
                "stop" => &mut times.stop,
                "backoff" => &mut times.backoff,
                "backoff_max" => &mut times.backoff_max,
                "stable" => &mut times.stable,
                "parent" => &mut times.parent,
                "drained" => &mut times.drained,
                "take" => &mut times.take,
                "rollback" => &mut times.rollback,
                "front" => &mut times.front,
                "heartbeat" => &mut times.heartbeat,
                "front_retry" => &mut times.front_retry,
                "front_probe" => &mut times.front_probe,
                "kill_grace" => &mut times.kill_grace,
                "mesh_unready" => &mut times.mesh_unready,
                _ => continue,
            };
            *slot = Duration::from_millis(ms);
        }
        // (each also of its own, for a test or a machine to set alone)
        for (var, slot) in [("STILLFAIL_LAUNCHER_HEARTBEAT_MS", &mut times.heartbeat), ("STILLFAIL_LAUNCHER_FRONT_RETRY_MS", &mut times.front_retry), ("STILLFAIL_LAUNCHER_FRONT_PROBE_MS", &mut times.front_probe), ("STILLFAIL_LAUNCHER_MESH_UNREADY_MS", &mut times.mesh_unready)] {
            if let Some(ms) = std::env::var(var).ok().and_then(|v| v.trim().parse::<u64>().ok()) {
                *slot = Duration::from_millis(ms);
            }
        }
        times
    }
}

/// One Node process as the platform has it: its pid, and the control channel the launcher tells it on.
pub trait Process {
    fn pid(&self) -> u32;
    /// A line on the control channel; what it says is not logged (it may carry secrets).
    fn send(&self, line: &Value);
    /// `{"op":<op>}` on the control channel.
    fn tell(&self, op: &str) {
        self.send(&serde_json::json!({ "op": op }));
    }
}

/// Outcome of `Os::switch_front_if_needed` before spawning the next Node on a handover.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(windows, allow(dead_code))]
pub enum FrontSwitch {
    /// No front change was needed.
    NoChange,
    /// A replacement (or newly started) front is now listening.
    Started,
    /// Starting the replacement/new front failed (old front ended if one existed; retry later).
    Failed,
    /// Front ended with no program in the release (it left the release -> Node binds directly; no retry).
    EndedForDirectBind,
}

/// What the launcher does to processes, and its clock: the system's, or a test's.
pub trait Os {
    type Node: Process;
    fn now(&self) -> Instant;
    /// A new Node.
    fn spawn(&mut self) -> Result<Self::Node>;
    /// Before spawning a Node in `start()` (e.g. crash restart), ends a running front whose program has left the
    /// release, without disturbing healthy fronts still in the release.
    fn reconcile_front_for_spawn(&mut self) -> FrontSwitch {
        FrontSwitch::NoChange
    }
    /// Ends a Node whose end has not been seen yet.
    fn kill(&mut self, node: &mut Self::Node);
    /// --with-parent: whether the launcher's parent is gone.
    fn parent_gone(&mut self) -> bool;
    /// What `spawn` starts, for what is said when it does not.
    fn program(&self) -> String;
    /// Short engine label for lifecycle logs (`"Node"`, `"Pion"`).
    fn engine_label(&self) -> &'static str {
        "Node"
    }
    /// Three-state status of `stillfail-station-pion` (`Pion(id)` / `ConfiguredNonPion` / `Unavailable`).
    fn pion_status(&self) -> data::PionStatus {
        data::PionStatus::ConfiguredNonPion
    }
    /// Called when the G6 Pion circuit breaker trips (or loads tripped on startup) so `spawn()` falls back to Node.
    fn on_pion_breaker_tripped(&mut self, _record: &data::EngineCircuitBreakerRecord) {}
    /// Called when the G6 Pion circuit breaker resets (e.g. `stillfail-station-pion` upgraded or breaker file cleared).
    fn on_pion_breaker_reset(&mut self) {}
    /// Connections to the launcher's entrance `name` (mcp, admin) go to `port` from now on (the Node serving's, on
    /// 127.0.0.1); none: none serves, they wait. Where the launcher keeps entrances (Windows: proxy.rs); where Node
    /// listens on sockets handed down to it (Unix), they are its already, and nothing is to be done.
    fn route(&mut self, _name: &str, _port: Option<u16>) {}
    /// Before a handover, with the Node serving (`version`, serving on `served`, saying it is alive: `heartbeats`) and
    /// nothing else running: where the release at --app has a launcher unlike this one, it takes this one's place,
    /// keeping its lock, ports and that Node, and goes on with the handover (`adopt`). Unix: this process becomes it
    /// (exec, its pid kept) and does not return. Windows, which has no exec: a process of its own is handed them, and
    /// this returns true: this launcher only lingers for what it still carries and ends (run_windows.rs). Else (none,
    /// the same, one that cannot take over from this) it returns false and this one hands over.
    fn renew(&mut self, _serving: &Self::Node, _version: &str, _served: &[(String, u16)], _heartbeats: bool, _linked_front: bool) -> bool {
        false
    }
    /// Whether a front (front.rs) runs for the Nodes.
    fn has_front(&self) -> bool {
        false
    }
    /// Where none runs, one started: whether it listens now.
    fn front_again(&mut self) -> bool {
        false
    }
    /// The front asked whether it answers; the answer told later, `Lifecycle::front_probed(n, …)`.
    fn probe_front(&mut self, _n: u64) {}
    /// The front ended, as hung (its end is seen as any other's).
    fn kill_front(&mut self) {}
    /// The front there ended (its stdin closed, killed where it does not end by itself) and another started in its
    /// place: whether that one listens. None where the platform keeps no front (Windows).
    fn restart_front(&mut self) -> bool {
        false
    }
    /// Before starting the next Node on a handover (after `renew` did not take over): starts a front where none
    /// runs and the release has its program, or ends one whose program has left the release.
    fn switch_front_if_needed(&mut self) -> FrontSwitch {
        FrontSwitch::NoChange
    }
    /// The release's installer `script` started apart from the launcher, told `env` only, as the station's
    /// platform.startInstaller starts it (its copy in run/ replacing any there, its exit and log beside it): whether it
    /// started. Asked by a Node whose own start of it did not (`{"installer":…}`), so a station whose program cannot
    /// start one still updates. None where the platform does not here (Windows' scheduled task is the station's).
    fn run_installer(&mut self, _script: &str, _env: &[(String, String)]) -> bool {
        false
    }
    /// Best-effort bounded diagnostics of a hung Node before it is killed (process state, wait channel, memory/FDs,
    /// stack): numbers, state codes and symbol names only (no paths, no arguments, nothing a person wrote).
    fn diagnose_hung(&mut self, _node: &Self::Node) -> serde_json::Map<String, Value> {
        serde_json::Map::new()
    }
}

/// A Node and what the launcher knows of it.
pub struct Node<P> {
    pub process: P,
    ready: Option<Instant>,
    version: String,
    /// The ports it said it serves on (`{"serving":<name>,"port":<n>}`): once it has taken over, as its own.
    served: Vec<(String, u16)>,
    /// Serving, not taken over yet: by when it must have.
    take_by: Option<Instant>,
    /// Taken over: station.json says its start.
    taken: bool,
    /// It came in by a handover (a failure to take over is the handover's).
    handed: bool,
    /// Being ended for not taking over.
    given_up: bool,
    /// Why, as first found (kept to its end, whatever it says after).
    take_failure: Option<TakeFailed>,
    /// It says it is alive (`{"heartbeat":true}`): held to it once it has taken over.
    heartbeats: bool,
    /// When it last said so (or took over, or was taken up).
    heartbeat_at: Option<Instant>,
    /// Whether `note_wake()` already granted one post-wake heartbeat extension since the last real heartbeat.
    wake_extended: bool,
    /// Killed for saying nothing.
    hung: bool,
    /// Whether this Node was started linked to a running front (`STILLFAIL_MESH_FRONT`).
    linked_front: bool,
    /// Sent SIGKILL as the one serving: by when its end must be seen, else it is let go (Times::kill_grace).
    kill_by: Option<Instant>,
    /// Whether this process was spawned as `"Pion"`.
    is_pion: bool,
    /// For a Pion process in `Slot::Current`, deadline to say `{"ready": true}` (startup timeout); `None` for Node.
    ready_by: Option<Instant>,
    /// Killed because it did not reach `ready` within `Times::ready` during startup.
    startup_timed_out: bool,
}

/// One abnormal Pion crash recorded in the sliding window (monotonic `at` for window math, wall `at_ms` for JSON).
struct PionCrashSample {
    at: Instant,
    at_ms: u64,
    how: String,
    pid: u32,
}

/// G6 crash-loop circuit breaker for `"pion"` (`K = 3 / 5 min` with hysteresis until binary upgrade or reset).
struct PionBreaker {
    crashes: Vec<PionCrashSample>,
    tripped: Option<data::EngineCircuitBreakerRecord>,
    /// True when `<run>/engine-circuit-breaker.json` was written or loaded from disk (detects manual deletion).
    persisted: bool,
}

impl PionBreaker {
    fn new(run: &std::path::Path, status: &data::PionStatus) -> (Self, bool) {
        let Some(record) = data::read_engine_circuit_breaker(run) else {
            return (PionBreaker { crashes: vec![], tripped: None, persisted: false }, false);
        };
        match status {
            data::PionStatus::Pion(id) => {
                if record.matches_pion(id) {
                    log::warn(&format!(
                        "G6 pion circuit breaker is open for stillfail-station-pion {} (trippedAtMs={}: {}); keeping Node fallback",
                        record.pion_version, record.tripped_at_ms, record.reason
                    ));
                    (PionBreaker { crashes: vec![], tripped: Some(record), persisted: true }, true)
                } else {
                    log::info(&format!(
                        "stillfail-station-pion upgraded ({} -> {}); auto-resetting persisted engine circuit breaker",
                        record.pion_version, id.version
                    ));
                    data::clear_engine_circuit_breaker(run);
                    (PionBreaker { crashes: vec![], tripped: None, persisted: false }, false)
                }
            }
            data::PionStatus::Unavailable => {
                log::warn(&format!(
                    "G6 pion circuit breaker is open for stillfail-station-pion {} (pion status unavailable); preserving persisted Node fallback",
                    record.pion_version
                ));
                (PionBreaker { crashes: vec![], tripped: Some(record), persisted: true }, true)
            }
            data::PionStatus::ConfiguredNonPion => {
                (PionBreaker { crashes: vec![], tripped: None, persisted: false }, false)
            }
        }
    }

    fn reconcile(&mut self, run: &std::path::Path, status: &data::PionStatus) -> bool {
        let Some(record) = &self.tripped else {
            return false;
        };
        match status {
            data::PionStatus::ConfiguredNonPion => {
                log::info("station engine explicitly reconfigured away from pion; resetting engine circuit breaker");
                data::clear_engine_circuit_breaker(run);
                self.tripped = None;
                self.crashes.clear();
                self.persisted = false;
                true
            }
            data::PionStatus::Unavailable => false,
            data::PionStatus::Pion(id) if !record.matches_pion(id) => {
                log::info(&format!(
                    "stillfail-station-pion upgraded ({} -> {}); auto-resetting engine circuit breaker",
                    record.pion_version, id.version
                ));
                data::clear_engine_circuit_breaker(run);
                self.tripped = None;
                self.crashes.clear();
                self.persisted = false;
                true
            }
            data::PionStatus::Pion(_) if self.persisted && !run.join(data::ENGINE_BREAKER_FILE).exists() => {
                log::info("engine-circuit-breaker.json removed; resetting engine circuit breaker");
                self.tripped = None;
                self.crashes.clear();
                self.persisted = false;
                true
            }
            data::PionStatus::Pion(_) => false,
        }
    }

    fn record_crash(
        &mut self,
        now: Instant,
        at_ms: u64,
        pid: u32,
        how: &str,
        pion_id: Option<&data::PionIdentity>,
        fallback_version: &str,
    ) -> Option<data::EngineCircuitBreakerRecord> {
        if self.tripped.is_some() {
            return None;
        }
        self.crashes.retain(|c| now.saturating_duration_since(c.at) < PION_BREAKER_WINDOW);
        self.crashes.push(PionCrashSample { at: now, at_ms, how: how.to_string(), pid });
        if self.crashes.len() < PION_BREAKER_THRESHOLD {
            return None;
        }
        let pion_version = pion_id
            .map(|id| id.version.clone())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| if !fallback_version.is_empty() { fallback_version.to_string() } else { "unknown".to_string() });
        let pion_stamp = pion_id.and_then(|id| id.stamp.clone());
        let record = data::EngineCircuitBreakerRecord {
            tripped_at_ms: at_ms,
            reason: format!(
                "stillfail-station-pion crashed {} times within {}s (last: {how})",
                self.crashes.len(),
                PION_BREAKER_WINDOW.as_secs()
            ),
            crashes: self
                .crashes
                .iter()
                .map(|c| data::BreakerCrash { at_ms: c.at_ms, how: c.how.clone(), pid: c.pid })
                .collect(),
            fallback_engine: "node".to_string(),
            pion_version,
            pion_stamp,
        };
        self.tripped = Some(record.clone());
        Some(record)
    }
}

/// Whether a process exit description `how` represents an abnormal crash (not clean exit 0 or graceful SIGHUP/SIGINT/SIGTERM).
fn is_abnormal_exit_how(how: &str) -> bool {
    let trimmed = how.trim();
    if trimmed == "exited with 0" {
        return false;
    }
    if matches!(trimmed, "was ended by signal 1" | "was ended by signal 2" | "was ended by signal 15") {
        return false;
    }
    true
}

/// The longest wait between two mends of a Node off its mesh (`Lifecycle::heal_mesh`): a machine whose network is out
/// for good (the cloud heard all the same) is handed over at most this often, never in a loop.
const MESH_HEAL_MOST: Duration = Duration::from_secs(3600);

/// A health.json older than this is the word of a process whose loop no longer runs (station/src/ops/health.ts
/// HEALTH_FRESH_MS): nothing is taken from it.
const HEALTH_FRESH_MS: u64 = 60_000;

/// What the Node serving said of its mesh in its health.json (station/src/ops/health.ts `workingOf`).
#[derive(Clone, Copy, PartialEq, Debug)]
enum MeshSaid {
    /// On its endpoint (the front's or its own).
    Ready,
    /// Off it on this machine: `frontAttached: false` or `front: "reconnecting"`, in a workspace. Not the cloud's word:
    /// the presence socket starts only once the endpoint is bound (station/src/mesh/mesh.ts), so a Node whose bind
    /// fails never hears it; and with the network out the endpoint binds and attaches all the same (a local socket),
    /// so off it is this process's own fault either way.
    Unready,
    /// Nothing to go by: health.json of another pid, an old one, one from a release that does not say it, or a machine
    /// in no workspace (its mesh not started yet). A peer's `describe` failing (`peerProbe`, `meshReachable`) or a
    /// relay held for another of its id (`relayConflict`) is another station's or another machine's, never mended here.
    Unknown,
}

/// `health` (health.json, read at `now_ms`) of the Node of `pid`; `enrolled`: the machine is in a workspace
/// (`data::is_enrolled`).
fn mesh_said(health: &Value, pid: u32, now_ms: u64, enrolled: bool) -> MeshSaid {
    if !enrolled || health["pid"].as_u64() != Some(u64::from(pid)) {
        return MeshSaid::Unknown;
    }
    let Some(updated) = health["updatedAt"].as_f64().filter(|u| u.is_finite() && *u >= 0.0) else { return MeshSaid::Unknown };
    if now_ms.saturating_sub(updated as u64) > HEALTH_FRESH_MS {
        return MeshSaid::Unknown;
    }
    let front = health["front"].as_str();
    let attached = health["frontAttached"].as_bool();
    if front == Some("reconnecting") || attached == Some(false) {
        MeshSaid::Unready
    } else if front.is_some() || attached.is_some() {
        MeshSaid::Ready
    } else {
        MeshSaid::Unknown
    }
}

/// The Node serving as its health.json says it of its mesh, at each of its heartbeats (`Lifecycle::watch_mesh`).
#[derive(Default)]
struct MeshWatch {
    /// The Node it is of: another serving, it is counted again.
    pid: u32,
    /// Since when it has said it is off its mesh; since when on it.
    unready_since: Option<Instant>,
    ready_since: Option<Instant>,
    /// Mends in a row that it has not stayed on its mesh `stable` after; none before this.
    heals: u32,
    heal_floor: Option<Instant>,
}

impl<P> Node<P> {
    fn serves_all(&self) -> bool {
        TAKEN_OVER.iter().all(|name| self.served.iter().any(|(n, _)| n == name))
    }
}

/// Which of the launcher's Nodes: the one serving, the one starting beside it (a handover), the one handing over.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Slot {
    Current,
    Next,
    Retiring,
}

pub struct Lifecycle<O: Os> {
    pub os: O,
    times: Times,
    run: PathBuf,
    current: Option<Node<O::Node>>,
    /// Starting for a handover: until when it may take to be ready, and whether it was given up (handoff-failed).
    next: Option<(Node<O::Node>, Instant, bool)>,
    /// Told to hand over: until when it may take to exit (killed: to be seen ended), and whether it was killed.
    retiring: Option<(Node<O::Node>, Instant, bool)>,
    /// Stopping: until when the Nodes may take to exit (killed: to be seen ended), and whether they were killed.
    stopping: Option<(Instant, bool)>,
    restart_at: Option<Instant>,
    failures: u32,
    backoff_step: u32,
    drained_at: Option<Instant>,
    /// No Node started before then (Times::rollback).
    restart_floor: Option<Instant>,
    /// --with-parent: when the parent is looked for next.
    parent_at: Option<Instant>,
    /// The launcher's exit once nothing runs.
    exit: i32,
    /// The front gone and none in its place (`front_gone`): the Nodes running are linked to it, so the one serving is
    /// replaced, by a handover once none is under way, with one that binds the station's endpoint itself.
    front_gone: bool,
    /// When the next direct-binding handover attempt for `front_gone` may run (backoff after a failed direct-bind Next).
    front_gone_at: Option<Instant>,
    /// Independent exponential backoff step for `front_gone` direct-bind retries (never inflates Node crash `backoff_step`).
    front_gone_step: u32,
    /// Gone so: when one is started again (Times::front_retry), and how many tries did not start one.
    front_retry_at: Option<Instant>,
    front_retries: u32,
    /// The front running: when it is asked next whether it answers, the ask out (its number, by when it is a miss),
    /// and the asks in a row it did not answer.
    front_probe_at: Option<Instant>,
    probing: Option<(u64, Instant)>,
    probes: u64,
    front_misses: u32,
    /// Its place taken by the release's launcher, a process of its own (Windows' `Os::renew`): nothing more is done here.
    renewed: bool,
    /// This launcher took the place of the one of this pid (Windows' renew): said in station.json (`renewedFrom`), so
    /// the installer takes the pid's change for a handover.
    renewed_from: Option<u32>,
    /// G6 crash-loop circuit breaker for `"pion"` engine (`K = 3 / 5 min` with hysteresis).
    pion_breaker: PionBreaker,
    /// Set when the G6 breaker trips while a previous Pion process is still exiting (`retiring`/`next`/abandoned);
    /// cold-starts Node as soon as all Pion processes are gone so SQLite is never opened by two engines at once.
    pending_cold_fallback: bool,
    /// Pion PIDs abandoned after `kill_grace` without yet receiving `ended(pid)`, paired with their fail-open deadline.
    /// Cold-start Node fallback waits until every abandoned Pion PID exits OR its bounded deadline expires.
    abandoned_pion_pids: Vec<(u32, Instant)>,
    /// What the Node serving said of its mesh (`watch_mesh`).
    mesh: MeshWatch,
}

impl<O: Os> Lifecycle<O> {
    pub fn new(mut os: O, times: Times, run: PathBuf, with_parent: bool) -> Lifecycle<O> {
        let parent_at = with_parent.then(|| os.now() + times.parent);
        let front_probe_at = os.has_front().then(|| os.now() + times.front_probe);
        let (pion_breaker, tripped_on_load) = PionBreaker::new(&run, &os.pion_status());
        if tripped_on_load && let Some(record) = &pion_breaker.tripped {
            os.on_pion_breaker_tripped(record);
        }
        Lifecycle {
            os,
            times,
            run,
            current: None,
            next: None,
            retiring: None,
            stopping: None,
            restart_at: None,
            failures: 0,
            backoff_step: 0,
            drained_at: None,
            restart_floor: None,
            parent_at,
            exit: 0,
            front_gone: false,
            front_gone_at: None,
            front_gone_step: 0,
            front_retry_at: None,
            front_retries: 0,
            renewed: false,
            renewed_from: None,
            front_probe_at,
            probing: None,
            probes: 0,
            front_misses: 0,
            pion_breaker,
            pending_cold_fallback: false,
            abandoned_pion_pids: vec![],
            mesh: MeshWatch::default(),
        }
    }

    fn node(process: O::Node, linked_front: bool, is_pion: bool, ready_by: Option<Instant>) -> Node<O::Node> {
        Node {
            process,
            ready: None,
            version: String::new(),
            served: vec![],
            take_by: None,
            taken: false,
            handed: false,
            given_up: false,
            take_failure: None,
            heartbeats: false,
            heartbeat_at: None,
            wake_extended: false,
            hung: false,
            linked_front,
            kill_by: None,
            is_pion,
            ready_by,
            startup_timed_out: false,
        }
    }

    /// Reconciles the G6 Pion circuit breaker before spawning: auto-resets if `stillfail-station-pion` upgraded,
    /// engine was explicitly reconfigured away from `"pion"`, or `<run>/engine-circuit-breaker.json` was manually removed.
    fn reconcile_pion_breaker(&mut self) {
        let status = self.os.pion_status();
        if self.pion_breaker.reconcile(&self.run, &status) {
            self.os.on_pion_breaker_reset();
        }
    }

    /// Records one abnormal Pion crash into the G6 sliding window; returns `true` when this crash trips the breaker.
    fn record_pion_crash(&mut self, pid: u32, how: &str, node_version: &str, from_next_with_live_current: bool) -> bool {
        let now = self.os.now();
        let at_ms = now_ms();
        let pion_id = match self.os.pion_status() {
            data::PionStatus::Pion(id) => Some(id),
            data::PionStatus::ConfiguredNonPion | data::PionStatus::Unavailable => None,
        };
        if let Some(record) = self.pion_breaker.record_crash(now, at_ms, pid, how, pion_id.as_ref(), node_version) {
            match data::write_engine_circuit_breaker(&self.run, &record) {
                Ok(()) => self.pion_breaker.persisted = true,
                Err(error) => {
                    self.pion_breaker.persisted = false;
                    log::warn(&format!("{} not written: {error}", data::ENGINE_BREAKER_FILE));
                }
            }
            if from_next_with_live_current {
                log::error(&format!(
                    "G6 circuit breaker tripped: {}; breaker is now open — current serving process continues, and the next handover or restart will fall back to Node (pionVersion={}, record={})",
                    record.reason,
                    record.pion_version,
                    self.run.join(data::ENGINE_BREAKER_FILE).display()
                ));
            } else {
                log::error(&format!(
                    "G6 circuit breaker tripped: {}; falling back to cold-start Node (pionVersion={}, record={})",
                    record.reason,
                    record.pion_version,
                    self.run.join(data::ENGINE_BREAKER_FILE).display()
                ));
            }
            self.record("engine_circuit_breaker_tripped", record.to_json_value(), true);
            self.os.on_pion_breaker_tripped(&record);
            true
        } else {
            if self.pion_breaker.tripped.is_none() {
                log::warn(&format!(
                    "Pion {pid} abnormal exit ({how}); crash {}/{} in {}s window",
                    self.pion_breaker.crashes.len(),
                    PION_BREAKER_THRESHOLD,
                    PION_BREAKER_WINDOW.as_secs()
                ));
            }
            false
        }
    }

    fn track_abandoned_pion(&mut self, pid: u32) {
        let deadline = self.os.now() + self.times.kill_grace;
        if !self.abandoned_pion_pids.iter().any(|(p, _)| *p == pid) {
            self.abandoned_pion_pids.push((pid, deadline));
        }
    }

    /// Drops abandoned Pion PIDs whose bounded wait deadline has expired (fail-open liveness):
    /// logs an error and records `engine_fallback_abandoned_pion_still_alive` before allowing Node cold-start.
    fn expire_abandoned_pions(&mut self, report_fallback: bool) {
        let now = self.os.now();
        let mut expired = vec![];
        self.abandoned_pion_pids.retain(|&(pid, by)| {
            if now >= by {
                expired.push(pid);
                false
            } else {
                true
            }
        });
        if report_fallback && !expired.is_empty() {
            log::error(&format!(
                "G6 cold-start Node fallback fail-open: abandoned Pion pid(s) {expired:?} still alive past {} s wait limit; starting Node",
                self.times.kill_grace.as_secs_f32()
            ));
            self.record("engine_fallback_abandoned_pion_still_alive", serde_json::json!({ "pids": expired }), true);
        }
    }

    /// If a G6 cold fallback to Node was waiting for previous Pion process(es) to finish exiting, start Node now
    /// once all slots are empty and every abandoned Pion PID has either exited or passed its fail-open deadline.
    fn maybe_run_pending_cold_fallback(&mut self) -> bool {
        if !self.pending_cold_fallback
            || self.current.is_some()
            || self.next.is_some()
            || self.retiring.is_some()
            || self.stopping.is_some()
        {
            return false;
        }
        self.expire_abandoned_pions(true);
        if !self.abandoned_pion_pids.is_empty() {
            return false;
        }
        self.pending_cold_fallback = false;
        self.start();
        true
    }

    /// The Node serving has taken over once it serves every entrance and the one before it is gone: station.json says
    /// its start then (not at ready: an installer takes that for a handover done).
    fn check_taken(&mut self) {
        if self.retiring.is_some() || self.stopping.is_some() {
            return;
        }
        let Some(node) = self.current.as_mut() else { return };
        // (one being ended takes over nothing)
        if node.taken || node.given_up || node.kill_by.is_some() || node.ready.is_none() || !node.serves_all() {
            return;
        }
        node.taken = true;
        node.take_by = None;
        // Held to its word from now on (how long taking over took is `take`'s).
        if node.heartbeats {
            node.heartbeat_at = Some(self.os.now());
            node.wake_extended = false;
        }
        log::info(&format!("Node {} has taken over", node.process.pid()));
        self.failures = 0;
        self.say_started();
    }

    /// The Node serving did not take over (`why`): ended, and started again as after a crash; after a handover, once
    /// the installer has had the time to put the release before back.
    fn take_failed(&mut self, why: &str, reason: TakeFailed) {
        let Some(node) = self.current.as_mut() else { return };
        node.take_by = None;
        node.given_up = true;
        // One ended already for not saying it was ready in time (a late ready gave it a time to take over) ends for
        // that, not for not taking over: no reason of this.
        if !node.startup_timed_out {
            node.take_failure.get_or_insert(reason);
        }
        let pid = node.process.pid();
        log::warn(&format!("Node {pid} did not take over: {why}; ending it"));
        if node.handed {
            self.handoff_failed(&format!("the new station did not take over: {why}"));
            self.restart_floor = Some(self.os.now() + self.times.rollback);
        }
        let by = self.os.now() + self.times.kill_grace;
        let Lifecycle { os, current, .. } = self;
        if let Some(node) = current.as_mut() {
            os.kill(&mut node.process);
            node.kill_by = Some(by);
        }
    }

    /// The serving Node changed (from one that served on `before`): each entrance goes to the one serving now, where it
    /// serves on it; elsewhere connections wait for it to.
    fn reroute(&mut self, before: &[(String, u16)]) {
        let now: Vec<(String, u16)> = self.current.as_ref().map(|n| n.served.clone()).unwrap_or_default();
        let mut names: Vec<&str> = before.iter().chain(&now).map(|(name, _)| name.as_str()).collect();
        names.sort();
        names.dedup();
        for name in names {
            let port = now.iter().find(|(n, _)| n == name).map(|(_, p)| *p);
            self.os.route(name, port);
        }
    }

    /// The Node a launcher before this one in this process (`Os::renew`) left serving, taken over: it is up and serves
    /// on `served`, as it was there; station.json stays as it said. `heartbeats`: the launcher before heard it say it
    /// is alive (one from before that did not say: false, and it is held to it once it says it here).
    pub fn adopt(&mut self, process: O::Node, version: String, served: Vec<(String, u16)>, heartbeats: bool) {
        log::info(&format!("Node {} serving (version {version}) taken up from the launcher before", process.pid()));
        for (name, port) in &served {
            self.os.route(name, Some(*port));
        }
        let now = self.os.now();
        let linked_front = self.os.has_front();
        let is_pion = self.os.engine_label() == "Pion";
        self.current = Some(Node {
            process,
            ready: Some(now),
            version,
            served,
            take_by: None,
            taken: true,
            handed: false,
            given_up: false,
            take_failure: None,
            heartbeats,
            heartbeat_at: heartbeats.then_some(now),
            wake_extended: false,
            hung: false,
            linked_front,
            kill_by: None,
            is_pion,
            ready_by: None,
            startup_timed_out: false,
        });
    }

    /// Marks that `resume()` ended the adopted Node's old front without starting a replacement, so if the subsequent
    /// direct-binding handover fails before ready, the launcher retries direct-binding handover with backoff.
    #[cfg_attr(windows, allow(dead_code))]
    pub fn mark_front_gone_from_resume(&mut self) {
        if let Some(node) = self.current.as_mut() {
            node.linked_front = true;
        }
        self.front_gone = true;
        self.front_gone_at = None;
        self.front_gone_step = 0;
    }

    fn schedule_front_gone_backoff(&mut self) {
        let delay = self.times.backoff.saturating_mul(1 << self.front_gone_step.min(16)).min(self.times.backoff_max);
        self.front_gone_step += 1;
        self.front_gone_at = Some(self.os.now() + delay);
    }

    /// Whether the release's launcher took this one's place (Windows' `Os::renew`): it does nothing more.
    #[cfg_attr(unix, allow(dead_code))]
    pub fn renewed(&self) -> bool {
        self.renewed
    }

    /// This launcher took the place of the one of `pid` (Windows): station.json says so from the next Node's start.
    #[cfg_attr(unix, allow(dead_code))]
    pub fn renewed_from(&mut self, pid: u32) {
        self.renewed_from = Some(pid);
    }

    /// Starts the Node that serves (at first, after a crash).
    pub fn start(&mut self) {
        self.restart_at = None;
        match self.os.reconcile_front_for_spawn() {
            FrontSwitch::Started => {
                self.probing = None;
                self.front_misses = 0;
                self.front_probe_at = Some(self.os.now() + self.times.front_probe);
                self.front_gone = false;
                self.front_gone_at = None;
                self.front_gone_step = 0;
                self.front_retry_at = None;
                self.front_retries = 0;
            }
            FrontSwitch::Failed => {
                self.probing = None;
                self.front_misses = 0;
                self.front_probe_at = None;
                self.front_gone = false;
                self.front_gone_at = None;
                self.front_gone_step = 0;
                self.schedule_front_retry();
            }
            FrontSwitch::EndedForDirectBind => {
                self.probing = None;
                self.front_misses = 0;
                self.front_probe_at = None;
                self.front_gone = false;
                self.front_gone_at = None;
                self.front_gone_step = 0;
                self.front_retry_at = None;
            }
            FrontSwitch::NoChange => {}
        }
        self.reconcile_pion_breaker();
        match self.os.spawn() {
            Ok(process) => {
                let engine = self.os.engine_label();
                log::info(&format!("{engine} started (pid {})", process.pid()));
                let linked_front = self.os.has_front();
                let is_pion = engine == "Pion";
                let ready_by = is_pion.then(|| self.os.now() + self.times.ready);
                self.current = Some(Self::node(process, linked_front, is_pion, ready_by));
            }
            Err(error) => {
                log::error(&format!("{} did not start: {error}", self.os.program()));
                self.failed_start();
            }
        }
    }

    /// A Node that ended before it was ready (or never started): again after the backoff, or, after START_FAILURES in
    /// a row, the launcher gives up.
    fn failed_start(&mut self) {
        self.failures += 1;
        if self.failures >= START_FAILURES {
            log::error(&format!("Node did not start {START_FAILURES} times in a row; giving up"));
            self.exit = 1;
            self.stop();
            return;
        }
        self.schedule_restart();
    }

    fn schedule_restart(&mut self) {
        let delay = self.times.backoff.saturating_mul(1 << self.backoff_step.min(16)).min(self.times.backoff_max);
        self.backoff_step += 1;
        let now = self.os.now();
        let at = (now + delay).max(self.restart_floor.take().unwrap_or(now));
        log::info(&format!("starting Node again in {} ms", at.saturating_duration_since(now).as_millis()));
        self.restart_at = Some(at);
    }

    /// station.json says this Node's start: the installer takes a new startedAt with the same pid for "handed over".
    fn say_started(&mut self) {
        let Some(node) = &self.current else { return };
        let text = data::station_json(std::process::id(), now_ms(), &node.version, self.renewed_from);
        if let Err(error) = write_whole(&self.run.join("station.json"), &text) {
            log::warn(&format!("station.json not written: {error}"));
        }
        let _ = std::fs::remove_file(self.run.join("drained"));
        self.drained_at = None;
    }

    fn handoff_failed(&self, why: &str) {
        log::warn(&format!("not handed over; going on as before: {why}"));
        let _ = write_whole(&self.run.join("handoff-failed"), &format!("{why}\n"));
        let mut end = why.len().min(REASON_MOST);
        while !why.is_char_boundary(end) {
            end -= 1;
        }
        self.record("handoff_failed", serde_json::json!({ "reason": &why[..end] }), false);
    }

    /// An event (`kind`, with `fields`) added to run/launcher-events.jsonl (EVENTS); `health`: with what the Node's last
    /// health.json said of it. Nothing that fails here stops the launcher.
    fn record(&self, kind: &str, fields: Value, health: bool) {
        let at = now_ms();
        let level = if matches!(kind, "node_hung_killed" | "node_crashed" | "front_hung_killed" | "mesh_unready_recover") { "error" } else { "warn" };
        let mut event = serde_json::json!({ "at": at, "kind": kind, "level": level });
        if let (Some(event), Value::Object(fields)) = (event.as_object_mut(), fields) {
            if health {
                event.extend(self.health_of(at));
            }
            event.extend(fields);
        }
        let path = self.run.join(EVENTS);
        let before = std::fs::read_to_string(&path).unwrap_or_default();
        let lines: Vec<&str> = before.lines().filter(|l| !l.trim().is_empty()).collect();
        let mut text = String::new();
        for line in &lines[lines.len().saturating_sub(EVENTS_KEPT - 1)..] {
            text.push_str(line);
            text.push('\n');
        }
        text.push_str(&event.to_string());
        text.push('\n');
        if let Err(error) = write_whole(&path, &text) {
            log::warn(&format!("{EVENTS} not written: {error}"));
        }
    }

    /// What the Node's health.json (station/src/ops/health.ts) said last, as of `at`: only its numbers and words of its
    /// own (no path, nothing a person wrote); none where there is none.
    fn health_of(&self, at: u64) -> serde_json::Map<String, Value> {
        let mut out = serde_json::Map::new();
        let Some(health) = std::fs::read_to_string(self.run.join("health.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return out };
        if let Some(updated) = health["updatedAt"].as_f64().filter(|u| u.is_finite() && *u >= 0.0) {
            out.insert("healthAgeMs".into(), at.saturating_sub(updated as u64).into());
        }
        for name in ["rssBytes", "openFds", "heldMaxMs"] {
            if health[name].is_number() {
                out.insert(name.into(), health[name].clone());
            }
        }
        if let Some(front) = health["front"].as_str().filter(|f| matches!(*f, "ok" | "reconnecting" | "direct")) {
            out.insert("front".into(), front.into());
        }
        for name in ["presenceOnline", "relayConflict"] {
            if health[name].is_boolean() {
                out.insert(name.into(), health[name].clone());
            }
        }
        out
    }

    fn node_mut(&mut self, slot: Slot) -> Option<&mut Node<O::Node>> {
        match slot {
            Slot::Current => self.current.as_mut(),
            Slot::Next => self.next.as_mut().map(|n| &mut n.0),
            Slot::Retiring => self.retiring.as_mut().map(|n| &mut n.0),
        }
    }

    /// The Nodes there are, for the platform to read their control channels (Unix polls them; Windows' threads read).
    #[cfg_attr(windows, allow(dead_code))]
    pub fn processes_mut(&mut self) -> Vec<(Slot, &mut O::Node)> {
        let mut out = vec![];
        if let Some(n) = self.current.as_mut() {
            out.push((Slot::Current, &mut n.process));
        }
        if let Some(n) = self.next.as_mut() {
            out.push((Slot::Next, &mut n.0.process));
        }
        if let Some(n) = self.retiring.as_mut() {
            out.push((Slot::Retiring, &mut n.0.process));
        }
        out
    }

    /// Which Node `pid` is.
    pub fn slot_of(&self, pid: u32) -> Option<Slot> {
        if self.current.as_ref().is_some_and(|n| n.process.pid() == pid) {
            Some(Slot::Current)
        } else if self.next.as_ref().is_some_and(|n| n.0.process.pid() == pid) {
            Some(Slot::Next)
        } else if self.retiring.as_ref().is_some_and(|n| n.0.process.pid() == pid) {
            Some(Slot::Retiring)
        } else {
            None
        }
    }

    /// Lines from Node `pid`, read together: each one the word of the slot it is in by then. A Node starting beside that
    /// is ready serves from that line on, and the lines after it in the same read (where it serves) are the serving
    /// one's: taken with the slot they were read in, they went to no Node, and the new one never took over (CI,
    /// 2026-10-15).
    pub fn heard(&mut self, pid: u32, lines: Vec<Value>) {
        for message in lines {
            if let Some(slot) = self.slot_of(pid) {
                self.said(slot, message);
            }
        }
    }

    /// A line from the Node in `slot`.
    pub fn said(&mut self, slot: Slot, message: Value) {
        if message["ready"] == true {
            if slot == Slot::Next && self.next.as_ref().is_some_and(|n| n.2) {
                return;
            }
            let now = self.os.now();
            let take = self.times.take;
            let Some(node) = self.node_mut(slot) else { return };
            if node.ready.is_some() {
                return;
            }
            node.ready = Some(now);
            node.ready_by = None;
            node.version = message["version"].as_str().unwrap_or_default().to_string();
            log::info(&format!("Node {} ready (version {})", node.process.pid(), node.version));
            match slot {
                Slot::Current => {
                    // Up; started fine once it has taken over (the backoff goes back only once it has served
                    // `stable`: crashed()).
                    node.take_by = Some(now + take);
                    self.check_taken();
                }
                Slot::Next => self.hand_over(),
                Slot::Retiring => {}
            }
        } else if let (Some(name), Some(port)) = (message["serving"].as_str(), message["port"].as_u64().and_then(|p| u16::try_from(p).ok())) {
            // Taken over and serving on `port`: the entrance goes there if it is the Node serving (else once it is).
            let Some(node) = self.node_mut(slot) else { return };
            node.served.retain(|(n, _)| n != name);
            node.served.push((name.to_string(), port));
            log::info(&format!("Node {} serves {name} on port {port}", node.process.pid()));
            if slot == Slot::Current {
                self.os.route(name, Some(port));
                self.check_taken();
            }
        } else if message["heartbeat"] == true {
            // Its main thread's loop runs (main.ts): said every 10 s.
            let now = self.os.now();
            if let Some(node) = self.node_mut(slot) {
                node.heartbeats = true;
                node.heartbeat_at = Some(now);
                node.wake_extended = false;
            }
            if slot == Slot::Current {
                self.watch_mesh();
            }
        } else if message["taking"] == true {
            let by = self.os.now() + self.times.take;
            if let Some(node) = self.node_mut(slot)
                && let Some(take_by) = node.take_by.as_mut()
            {
                *take_by = by;
            }
        } else if let Some(why) = message["failed"].as_str() {
            // It could not take over (Node: the agents' side did not start).
            // Before or after ready; not one being ended already.
            if slot == Slot::Current && self.current.as_ref().is_some_and(|n| !n.taken && !n.given_up) {
                self.take_failed(why, TakeFailed::Reported);
            } else {
                log::warn(&format!("Node failed: {why}"));
            }
        } else if message.get("carry").is_some() {
            // What the Node handing over holds only in memory (the vault's grants), to the one taking over: from memory
            // to memory, never logged or written down.
            let from = self.node_mut(slot).map_or(0, |n| n.process.pid());
            match (slot, &self.current) {
                (Slot::Retiring, Some(to)) => {
                    to.process.send(&serde_json::json!({ "op": "carried", "carried": message["carry"] }));
                    log::info(&format!("what Node {from} held in memory is carried over to Node {}", to.process.pid()));
                }
                _ => log::warn(&format!("Node {from} gave what it held with no Node to carry it to")),
            }
        } else if let Some(script) = message["installer"]["script"].as_str() {
            // The Node serving could not start the release's installer (updates.ts `startPlanned`): started here.
            if slot != Slot::Current {
                log::warn("a Node not serving asked for the installer to be started; not now");
                return;
            }
            let env: Vec<(String, String)> = message["installer"]["env"]
                .as_object()
                .map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect())
                .unwrap_or_default();
            if self.os.run_installer(script, &env) {
                log::info("the station's installer started by the launcher");
            } else {
                log::warn("the station's installer not started by the launcher either");
            }
        } else if message["sleep"] == true {
            if slot == Slot::Current && self.stopping.is_none() {
                log::info("stopping for station sleep");
                self.exit = SLEEP_EXIT;
                self.stop();
            }
        } else if message["restartFront"] == true {
            if slot == Slot::Current {
                self.restart_front();
            } else {
                log::warn(&format!("a Node not serving (pid {}) asked for the front to start again; not now", self.node_mut(slot).map_or(0, |n| n.process.pid())));
            }
        } else if let Some(said) = message["drained"].as_str().filter(|_| slot == Slot::Current) {
            log::info(&format!("drained ({said})"));
            let _ = write_whole(&self.run.join("drained"), &format!("{said}\n"));
            self.drained_at = Some(self.os.now());
        } else {
            log::warn(&format!("Node said what the launcher does not know: {message}"));
        }
    }

    /// The new Node is ready: it serves, and the old one is told to hand over and go.
    fn hand_over(&mut self) {
        let Some((mut next, _, _)) = self.next.take() else { return };
        self.restart_at = None;
        self.pending_cold_fallback = false;
        // Only clear `front_gone` when the Node taking over was itself started for direct binding (not linked to a
        // front that died while this handover was in flight).
        if !next.linked_front {
            self.front_gone = false;
            self.front_gone_at = None;
            self.front_gone_step = 0;
        }
        next.handed = true;
        next.take_by = Some(self.os.now() + self.times.take);
        let old = self.current.replace(next);
        // The entrances leave the old one: they go to the new one where it serves already, else wait until it does
        // (it takes over once the old one has handed its sessions over).
        self.reroute(&old.as_ref().map(|n| n.served.clone()).unwrap_or_default());
        match old {
            Some(old) => {
                log::info(&format!("handing over from Node {} to Node {}", old.process.pid(), self.current.as_ref().map_or(0, |n| n.process.pid())));
                old.process.tell("handover");
                self.retiring = Some((old, self.os.now() + self.times.exit, false));
            }
            // The old one had crashed meanwhile: nothing to wait for.
            None => self.check_taken(),
        }
    }

    /// `op` (drain, hup) to the Node serving.
    pub fn ask(&mut self, op: &str) {
        match &self.current {
            Some(node) if self.stopping.is_none() => node.process.tell(op),
            _ => log::warn(&format!("asked to {op} with no Node serving; not now")),
        }
    }

    /// A handover: a new Node beside the one serving (the release at --app may be new), the one serving told to hand
    /// over once the new one is ready.
    pub fn start_next(&mut self) {
        self.start_next_inner(true);
    }

    /// Handover immediately after `resume()` (where `Front::current`/`Front::start` already reconciled the front).
    #[cfg_attr(windows, allow(dead_code))]
    pub fn start_next_after_resume(&mut self) {
        self.start_next_inner(false);
    }

    fn start_next_inner(&mut self, allow_front_switch: bool) {
        if self.stopping.is_some() {
            return;
        }
        if self.next.is_some() || self.retiring.is_some() {
            log::warn("asked to hand over while a handover is under way; not again");
            return;
        }
        // An update brings a new launcher with the new release, and only a handover is the time to become it: else the
        // one started at the machine's start would run until its next start, and nothing it is changed in would come
        // (a handover's carrying the vault's grants did not: 2026-10-30).
        let had_front_before_renew = self.os.has_front();
        if let Some(node) = self.current.as_ref().filter(|n| n.taken)
            && self.os.renew(&node.process, &node.version, &node.served, node.heartbeats, node.linked_front)
        {
            log::info("the release's launcher took this one's place and goes on with the handover");
            self.renewed = true;
            return;
        }
        let had_front = self.os.has_front();
        let renew_ended_front = had_front_before_renew && !had_front;
        let can_start_from_none = !self.front_gone && self.front_retry_at.is_none_or(|at| self.os.now() >= at);
        let (hold_front_gone, schedule_retry) = if allow_front_switch && (had_front || can_start_from_none) {
            match self.os.switch_front_if_needed() {
                FrontSwitch::Started => {
                    self.probing = None;
                    self.front_misses = 0;
                    self.front_probe_at = Some(self.os.now() + self.times.front_probe);
                    self.front_gone = false;
                    self.front_gone_at = None;
                    self.front_gone_step = 0;
                    self.front_retry_at = None;
                    self.front_retries = 0;
                    (false, false)
                }
                FrontSwitch::Failed => {
                    self.probing = None;
                    self.front_misses = 0;
                    self.front_probe_at = None;
                    if had_front || renew_ended_front {
                        (true, true)
                    } else {
                        self.schedule_front_retry();
                        (false, false)
                    }
                }
                FrontSwitch::EndedForDirectBind => {
                    self.probing = None;
                    self.front_misses = 0;
                    self.front_probe_at = None;
                    self.front_retry_at = None;
                    (had_front || renew_ended_front, false)
                }
                FrontSwitch::NoChange => (renew_ended_front, false),
            }
        } else {
            (renew_ended_front, false)
        };
        let front_before_spawn = self.os.has_front();
        self.reconcile_pion_breaker();
        match self.os.spawn() {
            Ok(process) => {
                let engine = self.os.engine_label();
                log::info(&format!("handover: {engine} {} started beside the one serving", process.pid()));
                let linked_front = self.os.has_front();
                let is_pion = engine == "Pion";
                self.next = Some((Self::node(process, linked_front, is_pion, None), self.os.now() + self.times.ready, false));
            }
            Err(error) => {
                self.handoff_failed(&format!("{} did not start: {error}", self.os.program()));
                let spawn_ended_front = front_before_spawn && !self.os.has_front();
                if (self.front_gone || hold_front_gone || spawn_ended_front) && self.stopping.is_none() && self.current.is_some() {
                    self.schedule_front_gone_backoff();
                }
            }
        }
        let lost_front = hold_front_gone || (front_before_spawn && !self.os.has_front());
        if lost_front {
            if schedule_retry {
                self.record("front_gone", serde_json::json!({ "retries": self.front_retries }), true);
                self.schedule_front_retry();
            } else {
                self.front_retry_at = None;
            }
            self.front_gone = true;
            self.probing = None;
            self.front_misses = 0;
            self.front_probe_at = None;
        }
    }

    /// The front (front.rs) ended and none runs in its place: a Node linked to it would try its socket for as long as it
    /// runs, and a station with one serving was out of reach until it was asked to hand over by hand (15 h on a Linux
    /// station, 2026-11-15). The Node started next binds the endpoint itself (spawn), so a handover to one mends it.
    /// One is started again after `front_retry` (it had ended as it started: a moment's failure, not for good), and the
    /// Node serving then hands over to one linked to it: given up once, a station stayed without one for good (each
    /// handover a new endpoint, its devices' connections lost) until it was started again by hand.
    pub fn front_gone(&mut self) {
        self.record("front_gone", serde_json::json!({ "retries": self.front_retries }), true);
        self.front_gone = true;
        self.front_gone_at = None;
        self.probing = None;
        self.front_misses = 0;
        self.front_probe_at = None;
        self.schedule_front_retry();
        self.tick();
    }

    /// The Node serving asks for the front to be started anew (`{"restartFront":true}`: its page's restart, or the front
    /// held past its memory's limit, station/src/ops/self-memory.ts): one that answers its asks may still hold what went
    /// wrong (its endpoint's state, its memory), which only a new one lets go. The one there ended, another started, and
    /// the Node serving hands over to one linked to it (its own link went with the front). One that does not start is
    /// as one gone (`front_gone`): Nodes bind the endpoint themselves until one is started again. With none before, a
    /// handover alone.
    fn restart_front(&mut self) {
        if self.stopping.is_some() || self.next.is_some() || self.retiring.is_some() {
            log::warn("asked to start the front again while stopping or handing over; not now");
            return;
        }
        let had = self.os.has_front();
        let started = self.os.restart_front();
        self.probing = None;
        self.front_misses = 0;
        if started {
            log::info("the front started again: the Node serving hands over to one linked to it");
            self.front_gone = false;
            self.front_retry_at = None;
            self.front_retries = 0;
            self.front_probe_at = Some(self.os.now() + self.times.front_probe);
            self.start_next_inner(false);
        } else if had {
            self.front_gone();
        } else {
            self.start_next_inner(false);
        }
    }

    /// No front runs where the release has one (it did not start as the launcher did): one is started again after
    /// `front_retry`. No Node is linked to a front that is gone, so none hands over for it now (`front_gone` is for one
    /// that ended under the Nodes).
    pub fn schedule_front_retry(&mut self) {
        if self.front_retry_at.is_none() {
            let delay = self.front_retry_delay();
            log::info(&format!("the front is started again in {} s", delay.as_secs()));
            self.front_retry_at = Some(self.os.now() + delay);
        }
    }

    fn front_retry_delay(&self) -> Duration {
        self.times.front_retry.saturating_mul(1 << self.front_retries.min(16)).min(FRONT_RETRY_MOST.max(self.times.front_retry))
    }

    /// What the front answered ask `n` (`Os::probe_front`): whether it did, in time.
    #[cfg_attr(windows, allow(dead_code))]
    pub fn front_probed(&mut self, n: u64, answered: bool) {
        if self.probing.is_none_or(|(asked, _)| asked != n) {
            return;
        }
        self.probing = None;
        if answered {
            self.front_misses = 0;
            self.front_retries = 0;
        } else {
            self.front_missed();
        }
    }

    fn front_missed(&mut self) {
        self.front_misses += 1;
        if self.front_misses < FRONT_MISSES {
            log::warn(&format!("the front did not answer ({} in a row)", self.front_misses));
            return;
        }
        log::error(&format!("the front did not answer {FRONT_MISSES} times in a row ({} s apart): killed as hung", self.times.front_probe.as_secs()));
        self.record("front_hung_killed", serde_json::json!({ "misses": FRONT_MISSES, "probeMs": self.times.front_probe.as_millis() as u64 }), true);
        self.front_misses = 0;
        self.front_probe_at = None;
        self.os.kill_front();
    }

    /// At a heartbeat of the Node serving: what its health.json says of its mesh. A Node that runs (it says it is alive)
    /// but stays off its endpoint in a workspace (`mesh_unready`) is mended, as a station left so was only
    /// mended by hand (2026-12-07: a Windows station started again after a memory spike, `station mesh is not ready` for
    /// good): where it is linked to a front, the front started again and the Node handed over to one linked to the new
    /// one; else (Windows, a Node binding the endpoint itself), or when that did not mend it, a handover to a new Node.
    /// Never while a handover, a stop or a kill is under way, never sooner than `heal_floor` (doubling, MESH_HEAL_MOST).
    fn watch_mesh(&mut self) {
        if self.times.mesh_unready.is_zero() {
            return;
        }
        let now = self.os.now();
        let calm = self.stopping.is_none() && self.next.is_none() && self.retiring.is_none();
        let Some(node) = self.current.as_ref().filter(|n| calm && n.taken && !n.hung && !n.given_up && n.kill_by.is_none()) else {
            self.mesh.unready_since = None;
            self.mesh.ready_since = None;
            return;
        };
        let (pid, linked_front) = (node.process.pid(), node.linked_front);
        if self.mesh.pid != pid {
            self.mesh.pid = pid;
            self.mesh.unready_since = None;
            self.mesh.ready_since = None;
        }
        // (one not read whole now, being written over on Windows (`renameRetrying`) or half there: this heartbeat says
        // nothing, the counts as they were)
        let Some(health) = std::fs::read_to_string(self.run.join("health.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return };
        let enrolled = self.run.parent().is_some_and(data::is_enrolled);
        match mesh_said(&health, pid, now_ms(), enrolled) {
            MeshSaid::Unknown => {
                self.mesh.unready_since = None;
                self.mesh.ready_since = None;
            }
            MeshSaid::Ready => {
                self.mesh.unready_since = None;
                let since = *self.mesh.ready_since.get_or_insert(now);
                if self.mesh.heals > 0 && now.saturating_duration_since(since) >= self.times.stable {
                    log::info(&format!("Node {pid} is on its mesh again ({} mends before)", self.mesh.heals));
                    self.mesh.heals = 0;
                    self.mesh.heal_floor = None;
                }
            }
            MeshSaid::Unready => {
                self.mesh.ready_since = None;
                let since = *self.mesh.unready_since.get_or_insert(now);
                let off = now.saturating_duration_since(since);
                if off >= self.times.mesh_unready && self.mesh.heal_floor.is_none_or(|at| now >= at) {
                    self.heal_mesh(pid, linked_front, off);
                }
            }
        }
    }

    /// The Node serving (`pid`) has been off its mesh for `off`: mended (`watch_mesh`).
    fn heal_mesh(&mut self, pid: u32, linked_front: bool, off: Duration) {
        let now = self.os.now();
        self.mesh.heals = self.mesh.heals.saturating_add(1);
        let heals = self.mesh.heals;
        let wait = self.times.mesh_unready.saturating_mul(1 << heals.min(16)).min(MESH_HEAL_MOST.max(self.times.mesh_unready));
        self.mesh.heal_floor = Some(now + wait);
        self.mesh.unready_since = None;
        // (the front first, then a new Node by itself: each mend the other)
        let via_front = linked_front && self.os.has_front() && heals % 2 == 1;
        let action = if via_front { "the front started again" } else { "a handover" };
        log::error(&format!("Node {pid} has been off its mesh for {} s: {action} (mend {heals}; the next no sooner than {} s)", off.as_secs(), wait.as_secs()));
        let reason = format!("off its mesh for {} s: {action}; next mend no sooner than {} s", off.as_secs(), wait.as_secs());
        self.record("mesh_unready_recover", serde_json::json!({ "pid": pid, "retries": heals, "reason": reason }), true);
        if via_front {
            self.restart_front();
        } else {
            self.start_next();
        }
    }

    /// Whether the Node serving is held to saying it is alive now, and by when it must have said it again.
    fn heartbeat_by(&self) -> Option<Instant> {
        if self.stopping.is_some() || self.next.is_some() {
            return None;
        }
        let node = self.current.as_ref().filter(|n| n.taken && !n.hung && !n.given_up)?;
        node.heartbeat_at.map(|at| at + self.times.heartbeat)
    }

    /// Refreshes the serving Node's heartbeat window at most once per real heartbeat after a
    /// detected system wake or OS/VM freeze so a healthy Node is not killed before its first
    /// post-wake heartbeat arrives, while repeated host stalls cannot extend a genuinely hung Node
    /// indefinitely. Never revives a Node already marked hung or given up, and never extends kill,
    /// stop, or handover deadlines.
    pub fn note_wake(&mut self) -> bool {
        let now = self.os.now();
        // (asleep is not off the mesh: counted again from the next heartbeat)
        self.mesh.unready_since = None;
        let Some(node) = self.current.as_mut() else {
            return false;
        };
        if node.taken && !node.hung && !node.given_up && node.heartbeat_at.is_some() && !node.wake_extended {
            node.heartbeat_at = Some(now);
            node.wake_extended = true;
            return true;
        }
        false
    }

    /// Whether a front may be started again now: none being started or stopped, no handover under way (it ends with a
    /// handover of its own), and the Node serving, if any, has taken over.
    fn front_retry_due(&self) -> Option<Instant> {
        let at = self.front_retry_at?;
        let calm = self.stopping.is_none()
            && self.next.is_none()
            && self.retiring.is_none()
            && (!self.front_gone || self.front_gone_at.is_some())
            && self.current.as_ref().is_none_or(|n| n.taken);
        calm.then_some(at)
    }

    /// Asks every Node to stop; the launcher exits once none runs.
    pub fn stop(&mut self) {
        if self.stopping.is_some() {
            return;
        }
        self.restart_at = None;
        self.pending_cold_fallback = false;
        self.stopping = Some((self.os.now() + self.times.stop, false));
        if let Some(node) = &self.current {
            node.process.tell("stop");
        }
        if let Some((node, ..)) = &self.next {
            node.process.tell("stop");
        }
        // The one retiring is ending already (within its own limit).
    }

    /// Node `pid` ended (`how`: "exited with 1", "was ended by signal 9").
    pub fn ended(&mut self, pid: u32, how: &str) {
        match self.slot_of(pid) {
            Some(Slot::Current) => {
                let node = self.current.take().unwrap();
                // None serves now: connections wait for the next one (a restart, the one starting beside).
                self.reroute(&node.served);
                log::info(&format!("Node {pid} {how}"));
                if self.stopping.is_none() {
                    self.crashed(node, how);
                }
            }
            Some(Slot::Next) => {
                let (node, _, given_up) = self.next.take().unwrap();
                log::info(&format!("Node {pid} (starting beside) {how}"));
                if !given_up && self.stopping.is_none() {
                    self.handoff_failed(&format!("the new station {how} before it was ready"));
                }
                if node.is_pion && self.stopping.is_none() && (given_up || is_abnormal_exit_how(how)) {
                    let from_next_with_live_current = self.current.is_some();
                    let _ = self.record_pion_crash(pid, how, &node.version, from_next_with_live_current);
                }
                drop(node);
                if self.maybe_run_pending_cold_fallback() {
                    return;
                }
                if self.front_gone && self.stopping.is_none() && self.current.is_some() {
                    self.schedule_front_gone_backoff();
                }
                if self.current.is_none() && self.stopping.is_none() && self.restart_at.is_none() && !self.pending_cold_fallback {
                    self.schedule_restart();
                }
            }
            Some(Slot::Retiring) => {
                self.retiring = None;
                log::info(&format!("Node {pid} handed over and {how}"));
                if self.maybe_run_pending_cold_fallback() {
                    return;
                }
                self.check_taken();
            }
            None => {
                if let Some(pos) = self.abandoned_pion_pids.iter().position(|(p, _)| *p == pid) {
                    self.abandoned_pion_pids.swap_remove(pos);
                    log::info(&format!("abandoned Pion {pid} finally {how}"));
                    self.maybe_run_pending_cold_fallback();
                }
            }
        }
    }

    /// Node `pid` ended as the OS logs off or shuts down (Windows): not a crash. Nothing is recorded or started again,
    /// and the launcher stops, the other Nodes too.
    #[cfg_attr(unix, allow(dead_code))]
    pub fn ended_on_shutdown(&mut self, pid: u32, how: &str) {
        match self.slot_of(pid) {
            Some(Slot::Current) => {
                let node = self.current.take().unwrap();
                self.reroute(&node.served);
                log::info(&format!("Node {pid} {how} (OS shutting down)"));
            }
            Some(Slot::Next) => {
                self.next = None;
                log::info(&format!("Node {pid} (starting beside) {how} (OS shutting down)"));
            }
            Some(Slot::Retiring) => {
                self.retiring = None;
                log::info(&format!("Node {pid} handed over and {how} (OS shutting down)"));
                self.check_taken();
            }
            None => {}
        }
        // (after the one ended is let go: it is not told to stop)
        self.stop();
    }

    /// The serving Node ended without being asked: started again after the backoff.
    fn crashed(&mut self, node: Node<O::Node>, how: &str) {
        log::warn(&format!("Node {} ended unexpectedly", node.process.pid()));
        // One killed as hung was recorded so already.
        if !node.hung {
            let mut fields = serde_json::json!({ "pid": node.process.pid(), "version": node.version, "how": how, "taken": node.taken, "failures": self.failures });
            if let Some(ready) = node.ready {
                fields["uptimeMs"] = (self.os.now().saturating_duration_since(ready).as_millis() as u64).into();
            }
            if let Some(reason) = node.take_failure {
                fields["reason"] = reason.word().into();
            }
            self.record("node_crashed", fields, true);
        }
        let abnormal_pion = node.is_pion
            && (node.hung || node.startup_timed_out || node.given_up || is_abnormal_exit_how(how));
        let crash_how = if node.startup_timed_out {
            "startup ready timeout"
        } else if node.hung {
            "heartbeat timeout (SIGKILL)"
        } else {
            how
        };
        if abnormal_pion && self.record_pion_crash(node.process.pid(), crash_how, &node.version, false) {
            self.failures = 0;
            self.backoff_step = 0;
            self.restart_at = None;
            // Ensure no in-flight Pion `next` takes over after the breaker tripped (no dual SQLite writer).
            if let Some((next_node, by, given_up)) = self.next.as_mut()
                && next_node.is_pion
                && !*given_up
            {
                *given_up = true;
                *by = self.os.now() + self.times.kill_grace;
                self.os.kill(&mut next_node.process);
            }
            self.pending_cold_fallback = true;
            if !self.maybe_run_pending_cold_fallback() && !self.abandoned_pion_pids.is_empty() {
                let pids: Vec<u32> = self.abandoned_pion_pids.iter().map(|(p, _)| *p).collect();
                log::warn(&format!(
                    "G6 cold-start Node fallback waiting up to {} s for abandoned Pion pid(s) {pids:?} to exit before starting Node",
                    self.times.kill_grace.as_secs_f32()
                ));
            }
            return;
        }
        // A handover under way brings the next one up.
        if self.next.is_some() {
            return;
        }
        // One that never took over did not start (counted towards giving up), ready or not.
        match node.ready.filter(|_| node.taken) {
            Some(at) => {
                self.failures = 0;
                if self.os.now().saturating_duration_since(at) >= self.times.stable {
                    self.backoff_step = 0;
                }
                self.schedule_restart();
            }
            None => self.failed_start(),
        }
    }

    /// What is due by now: a handover given up, a Node killed, a restart, the parent gone.
    pub fn tick(&mut self) {
        let now = self.os.now();
        let grace = self.times.kill_grace;
        if let Some((node, by, given_up)) = &mut self.next
            && now >= *by
        {
            if !*given_up {
                *given_up = true;
                *by = now + grace;
                let pid = node.process.pid();
                self.os.kill(&mut node.process);
                let why = format!("the new station (pid {pid}) was not ready within {} s", self.times.ready.as_secs_f32());
                self.handoff_failed(&why);
            } else {
                // Killed, and its end not seen: stuck in the kernel (`D`). Let go, as one that ended.
                let (node, _, _) = self.next.take().unwrap();
                let pid = node.process.pid();
                log::error(&format!("Node {pid} (starting beside) is still alive {} s after SIGKILL; abandoning handover slot", grace.as_secs_f32()));
                if node.is_pion && self.stopping.is_none() {
                    self.track_abandoned_pion(pid);
                    let from_next_with_live_current = self.current.is_some();
                    let _ = self.record_pion_crash(pid, "did not exit after SIGKILL", &node.version, from_next_with_live_current);
                }
                drop(node);
                if self.maybe_run_pending_cold_fallback() {
                    return;
                }
                if self.front_gone && self.stopping.is_none() && self.current.is_some() {
                    self.schedule_front_gone_backoff();
                }
                if self.current.is_none() && self.stopping.is_none() && self.restart_at.is_none() && !self.pending_cold_fallback {
                    self.schedule_restart();
                }
            }
        }
        if self.stopping.is_none()
            && self.current.as_ref().is_some_and(|n| n.ready.is_none() && !n.given_up && n.kill_by.is_none() && n.ready_by.is_some_and(|by| now >= by))
        {
            let pid = self.current.as_ref().unwrap().process.pid();
            log::warn(&format!("Pion {pid} was not ready within {} s; killing it", self.times.ready.as_secs_f32()));
            let Lifecycle { os, current, .. } = self;
            if let Some(node) = current.as_mut() {
                node.ready_by = None;
                node.startup_timed_out = true;
                node.given_up = true;
                os.kill(&mut node.process);
                node.kill_by = Some(now + grace);
            }
        }
        if self.stopping.is_none()
            && let Some(node) = self.current.as_ref()
            && node.take_by.is_some_and(|by| now >= by)
        {
            let reason = TakeFailed::timed_out(&node.served);
            self.take_failed(&format!("not within {} s", self.times.take.as_secs_f32()), reason);
        }
        if self.stopping.is_none() && self.current.as_ref().and_then(|n| n.kill_by).is_some_and(|by| now >= by) {
            // Killed (hung, or not taking over), and its end not seen: let go, and one started in its place.
            let node = self.current.take().unwrap();
            let pid = node.process.pid();
            if node.is_pion {
                self.track_abandoned_pion(pid);
            }
            self.reroute(&node.served);
            log::error(&format!("Node {pid} is still alive {} s after SIGKILL; abandoning it and starting another", grace.as_secs_f32()));
            self.crashed(node, "did not exit after SIGKILL");
        }
        if let Some((node, by, killed)) = &mut self.retiring
            && now >= *by
        {
            if !*killed {
                log::warn(&format!("Node {} did not exit within {} s of handing over; killed", node.process.pid(), self.times.exit.as_secs_f32()));
                *killed = true;
                *by = now + grace;
                self.os.kill(&mut node.process);
                let fields = serde_json::json!({ "pid": node.process.pid(), "version": node.version, "exitTimeoutMs": self.times.exit.as_millis() as u64 });
                self.record("retiring_killed", fields, false);
            } else {
                // Killed, and its end not seen (2026-11-29: one in the kernel's `D` state held the Node after it from
                // taking over, which was ended every 90 s, and then the launcher's exit): let go, so the station goes on.
                let (node, _, _) = self.retiring.take().unwrap();
                let pid = node.process.pid();
                let diag = self.os.diagnose_hung(&node.process);
                let mut summary = String::new();
                if let Some(state) = diag.get("procState").and_then(Value::as_str) {
                    summary.push_str(&format!(" (state={state}"));
                    if let Some(wchan) = diag.get("wchan").and_then(Value::as_str) {
                        summary.push_str(&format!(" wchan={wchan}"));
                    }
                    summary.push(')');
                }
                log::error(&format!("Node {pid} is still alive {} s after SIGKILL{summary}; abandoning retiring slot so the station can go on", grace.as_secs_f32()));
                let mut fields = serde_json::json!({ "pid": pid, "version": node.version, "exitTimeoutMs": self.times.exit.as_millis() as u64 });
                if let Some(obj) = fields.as_object_mut() {
                    obj.extend(diag);
                }
                self.record("retiring_abandoned", fields, false);
                if node.is_pion {
                    self.track_abandoned_pion(pid);
                }
                drop(node);
                if self.maybe_run_pending_cold_fallback() {
                    return;
                }
                self.check_taken();
            }
        }
        if let Some((by, killed)) = self.stopping
            && now >= by
        {
            if !killed {
                let stop = self.times.stop.as_secs_f32();
                let Lifecycle { os, current, next, retiring, .. } = self;
                if let Some(node) = current.as_mut().filter(|n| n.kill_by.is_none()) {
                    log::warn(&format!("Node {} did not stop within {stop} s; killed", node.process.pid()));
                    os.kill(&mut node.process);
                    node.kill_by = Some(now + grace);
                }
                if let Some((node, by, given_up)) = next.as_mut().filter(|n| !n.2) {
                    log::warn(&format!("Node {} did not stop within {stop} s; killed", node.process.pid()));
                    os.kill(&mut node.process);
                    *given_up = true;
                    *by = now + grace;
                }
                if let Some((node, by, killed)) = retiring.as_mut().filter(|n| !n.2) {
                    log::warn(&format!("Node {} did not stop within {stop} s; killed", node.process.pid()));
                    os.kill(&mut node.process);
                    *killed = true;
                    *by = now + grace;
                }
                self.stopping = Some((now + grace, true));
            } else if self.running() {
                let pids: Vec<String> = self.processes_mut().into_iter().map(|(_, n)| n.pid().to_string()).collect();
                log::error(&format!("Node {} still alive {} s after SIGKILL; abandoning them so the launcher can exit", pids.join(", "), grace.as_secs_f32()));
                if let Some(node) = self.current.take() {
                    self.reroute(&node.served);
                }
                self.next = None;
                self.retiring = None;
                self.stopping = Some((now + Duration::from_secs(3600), true));
            }
        }
        if self.restart_at.is_some_and(|at| now >= at) && self.stopping.is_none() {
            self.start();
        }
        self.maybe_run_pending_cold_fallback();
        if self.front_gone
            && self.stopping.is_none()
            && self.next.is_none()
            && self.retiring.is_none()
            && self.front_gone_at.is_none_or(|at| now >= at)
        {
            self.front_gone_at = None;
            // None serving: the one started next binds the endpoint itself.
            if self.current.is_some() {
                log::warn("the front is gone: the Node serving hands over to one that binds the station's endpoint itself");
                self.start_next_inner(false);
            } else {
                self.front_gone = false;
            }
        }
        if let Some(by) = self.heartbeat_by()
            && now >= by
            && self.current.is_some()
        {
            let (pid, version, ready) = {
                let node = self.current.as_mut().unwrap();
                node.hung = true;
                (node.process.pid(), node.version.clone(), node.ready)
            };
            // Collect bounded diagnostics before SIGKILL (on macOS this runs up to ~3 s); `node.hung = true` is
            // already set above, so `heartbeat_by()` will not fire a second time.
            let diag = {
                let Lifecycle { os, current, .. } = self;
                os.diagnose_hung(&current.as_ref().unwrap().process)
            };
            let mut summary = String::new();
            if let Some(state) = diag.get("procState").and_then(Value::as_str) {
                summary.push_str(&format!(" state={state}"));
            }
            if let Some(wchan) = diag.get("wchan").and_then(Value::as_str) {
                summary.push_str(&format!(" wchan={wchan}"));
            }
            log::error(&format!("Node {pid} said nothing for {} s (its main thread held or hung){summary}; killed, and one started again", self.times.heartbeat.as_secs_f32()));
            let mut fields = serde_json::json!({ "pid": pid, "version": version, "heartbeatTimeoutMs": self.times.heartbeat.as_millis() as u64 });
            if let Some(ready) = ready {
                fields["uptimeMs"] = (now.saturating_duration_since(ready).as_millis() as u64).into();
            }
            if let Some(obj) = fields.as_object_mut() {
                obj.extend(diag);
            }
            self.record("node_hung_killed", fields, true);
            // Not asked to hand over: a thread that does not run would not hear it. Its end is a crash's (`crashed`).
            let Lifecycle { os, current, .. } = self;
            if let Some(node) = current.as_mut() {
                os.kill(&mut node.process);
                node.kill_by = Some(now + grace);
            }
        }
        if self.front_retry_due().is_some_and(|at| now >= at) {
            self.front_retry_at = None;
            // (each try further apart, until one that started answers its asks: `front_probed`)
            self.front_retries += 1;
            if self.os.has_front() {
                // one there already (started with a Node's restart meanwhile)
            } else if self.os.front_again() {
                log::info("the front listens again");
                self.front_gone = false;
                self.front_gone_at = None;
                self.front_gone_step = 0;
                // The Node serving binds the endpoint itself: it hands over to one linked to the front (spawn).
                if self.current.is_some() {
                    log::info("the Node serving hands over to one linked to the front");
                    self.start_next_inner(false);
                }
            } else {
                let delay = self.front_retry_delay();
                log::warn(&format!("the front did not start again; another try in {} s", delay.as_secs()));
                self.front_retry_at = Some(now + delay);
            }
        }
        if self.stopping.is_none() && self.os.has_front() {
            if let Some((_, by)) = self.probing
                && now >= by
            {
                self.probing = None;
                self.front_missed();
            }
            match self.front_probe_at {
                None => self.front_probe_at = Some(now + self.times.front_probe),
                Some(at) if now >= at && self.probing.is_none() => {
                    self.probes += 1;
                    self.probing = Some((self.probes, now + self.times.front_probe));
                    self.front_probe_at = Some(now + self.times.front_probe);
                    self.os.probe_front(self.probes);
                }
                _ => {}
            }
        } else if !self.os.has_front() {
            self.front_probe_at = None;
            self.probing = None;
            self.front_misses = 0;
        }
        if let Some(at) = self.drained_at
            && now >= at + self.times.drained
        {
            log::warn("drained but not stopped; run/drained taken back");
            let _ = std::fs::remove_file(self.run.join("drained"));
            self.drained_at = None;
        }
        if let Some(at) = self.parent_at
            && now >= at
        {
            self.parent_at = Some(now + self.times.parent);
            if self.os.parent_gone() {
                log::info("parent ended; stopping");
                self.parent_at = None;
                self.stop();
            }
        }
    }

    /// When something is due next (what tick does).
    pub fn next_due(&self) -> Option<Instant> {
        [
            self.next.as_ref().map(|n| n.1),
            self.retiring.as_ref().map(|n| n.1),
            self.current.as_ref().and_then(|n| n.ready_by).filter(|_| self.stopping.is_none()),
            self.current.as_ref().and_then(|n| n.take_by).filter(|_| self.stopping.is_none()),
            self.current.as_ref().and_then(|n| n.kill_by).filter(|_| self.stopping.is_none()),
            self.stopping.filter(|_| self.running()).map(|(by, _)| by),
            self.restart_at,
            self.abandoned_pion_pids.iter().map(|(_, by)| *by).min().filter(|_| self.pending_cold_fallback && self.stopping.is_none()),
            self.drained_at.map(|at| at + self.times.drained),
            self.parent_at,
            self.heartbeat_by(),
            self.front_gone_at.filter(|_| self.front_gone && self.stopping.is_none() && self.next.is_none() && self.retiring.is_none()),
            self.front_retry_due(),
            self.front_probe_at.filter(|_| self.stopping.is_none() && self.probing.is_none()),
            self.probing.map(|(_, by)| by).filter(|_| self.stopping.is_none()),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    pub fn running(&self) -> bool {
        self.current.is_some() || self.next.is_some() || self.retiring.is_some()
    }

    /// The launcher's exit, once it has stopped and nothing runs.
    pub fn finished(&self) -> Option<i32> {
        (self.stopping.is_some() && !self.running()).then_some(self.exit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    use serde_json::json;

    /// A test's Node: a pid (from 101 on) and what it was told.
    struct FakeNode {
        pid: u32,
        told: Rc<RefCell<Vec<String>>>,
    }

    impl Process for FakeNode {
        fn pid(&self) -> u32 {
            self.pid
        }
        fn send(&self, line: &Value) {
            let op = line["op"].as_str().unwrap_or_default();
            let told = if op == "carried" { format!("carried {}", line["carried"]) } else { op.to_string() };
            self.told.borrow_mut().push(told);
        }
    }

    /// A launcher `renew` asked of the fake: the serving Node's pid, its version, what it served.
    type Renewed = (u32, String, Vec<(String, u16)>);

    /// The test's processes and clock.
    struct Fake {
        dir: PathBuf,
        now: Instant,
        pid: u32,
        told: Vec<(u32, Rc<RefCell<Vec<String>>>)>,
        killed: Vec<u32>,
        parent_gone: bool,
        /// Where the entrances were told to go, in turn.
        routes: Vec<(String, Option<u16>)>,
        /// The Nodes serving when the launcher was asked to become the release's (with their versions and ports).
        renewed: Vec<Renewed>,
        takes_place: bool,
        /// When true, `renew()` ends the running front before returning `takes_place` (simulating `end_front_not_in_release`).
        renew_ends_front: bool,
        /// Whether a front runs; whether the next ones started listen (none said: they do); the asks of it; its kills.
        front: bool,
        front_starts: Vec<bool>,
        started_fronts: u32,
        probed: Vec<u64>,
        front_killed: u32,
        /// The fronts ended and started anew as a Node asked (`restart_front`).
        restarted_fronts: u32,
        /// Outcome of the next `switch_front_if_needed` call (`FrontSwitch::NoChange` = no switch needed).
        front_switch: FrontSwitch,
        front_switches: u32,
        /// Outcome of the next `reconcile_front_for_spawn` call (`FrontSwitch::NoChange` = front still in release).
        reconcile_front: FrontSwitch,
        reconcile_calls: u32,
        /// When > 0, the next `spawn()` calls return `Err` and decrement this counter.
        fail_spawns: u32,
        spawn_attempts: u32,
        /// The installers started as a Node asked (`run_installer`): the script and what it was told.
        installers: Vec<(String, Vec<(String, String)>)>,
        /// Diagnostics returned by `diagnose_hung`, and `(pid, called_before_kill)` calls recorded.
        hung_diag: serde_json::Map<String, Value>,
        diagnosed_before_kill: Vec<(u32, bool)>,
        /// Configured Pion status when testing `"engine": "pion"` (`ConfiguredNonPion` = default `"node"`).
        pion_status: data::PionStatus,
        /// Latched when the G6 Pion circuit breaker trips; cleared on reset.
        breaker_tripped: bool,
        /// Engine label recorded on each `spawn()` call (`(pid, "Pion" | "Node")`).
        spawned_engines: Vec<(u32, &'static str)>,
        /// When true, `Drop` does not remove `self.dir` (for restart persistence tests).
        keep_dir_on_drop: bool,
    }

    impl Os for Fake {
        fn route(&mut self, name: &str, port: Option<u16>) {
            self.routes.push((name.to_string(), port));
        }
        type Node = FakeNode;
        fn now(&self) -> Instant {
            self.now
        }
        fn spawn(&mut self) -> Result<FakeNode> {
            self.spawn_attempts += 1;
            if self.fail_spawns > 0 {
                self.fail_spawns -= 1;
                return Err(std::io::Error::other("simulated spawn failure"));
            }
            self.pid += 1;
            let engine = self.engine_label();
            self.spawned_engines.push((self.pid, engine));
            let told = Rc::new(RefCell::new(vec![]));
            self.told.push((self.pid, told.clone()));
            Ok(FakeNode { pid: self.pid, told })
        }
        fn kill(&mut self, node: &mut FakeNode) {
            self.killed.push(node.pid);
        }
        fn parent_gone(&mut self) -> bool {
            self.parent_gone
        }
        fn program(&self) -> String {
            if self.engine_label() == "Pion" { "stillfail-station-pion".into() } else { "node".into() }
        }
        fn engine_label(&self) -> &'static str {
            if matches!(self.pion_status, data::PionStatus::Pion(_)) && !self.breaker_tripped { "Pion" } else { "Node" }
        }
        fn pion_status(&self) -> data::PionStatus {
            self.pion_status.clone()
        }
        fn on_pion_breaker_tripped(&mut self, _record: &data::EngineCircuitBreakerRecord) {
            self.breaker_tripped = true;
        }
        fn on_pion_breaker_reset(&mut self) {
            self.breaker_tripped = false;
        }
        fn renew(&mut self, serving: &FakeNode, version: &str, served: &[(String, u16)], _heartbeats: bool, _linked_front: bool) -> bool {
            self.renewed.push((serving.pid, version.to_string(), served.to_vec()));
            if self.renew_ends_front {
                self.front = false;
            }
            // (Windows': the release's launcher took this one's place)
            self.takes_place
        }
        fn has_front(&self) -> bool {
            self.front
        }
        fn front_again(&mut self) -> bool {
            self.started_fronts += 1;
            self.front = if self.front_starts.is_empty() { true } else { self.front_starts.remove(0) };
            self.front
        }
        fn probe_front(&mut self, n: u64) {
            self.probed.push(n);
        }
        fn kill_front(&mut self) {
            self.front_killed += 1;
        }
        fn restart_front(&mut self) -> bool {
            self.restarted_fronts += 1;
            self.front = if self.front_starts.is_empty() { true } else { self.front_starts.remove(0) };
            self.front
        }
        fn switch_front_if_needed(&mut self) -> FrontSwitch {
            let outcome = std::mem::replace(&mut self.front_switch, FrontSwitch::NoChange);
            if outcome != FrontSwitch::NoChange {
                self.front_switches += 1;
                self.front = outcome == FrontSwitch::Started;
            }
            outcome
        }
        fn reconcile_front_for_spawn(&mut self) -> FrontSwitch {
            self.reconcile_calls += 1;
            let outcome = std::mem::replace(&mut self.reconcile_front, FrontSwitch::NoChange);
            if outcome != FrontSwitch::NoChange {
                self.front_switches += 1;
                self.front = outcome == FrontSwitch::Started;
            }
            outcome
        }
        fn run_installer(&mut self, script: &str, env: &[(String, String)]) -> bool {
            self.installers.push((script.to_string(), env.to_vec()));
            true
        }
        fn diagnose_hung(&mut self, node: &FakeNode) -> serde_json::Map<String, Value> {
            self.diagnosed_before_kill.push((node.pid, !self.killed.contains(&node.pid)));
            self.hung_diag.clone()
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            if !self.keep_dir_on_drop {
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }
    }

    const MS: Duration = Duration::from_millis(1);
    const EXITED_1: &str = "exited with 1";
    const EXITED_70: &str = "exited with 70";
    const EXITED_0: &str = "exited with 0";
    const KILLED: &str = "was ended by signal 9";

    fn s(secs: u64) -> Duration {
        Duration::from_secs(secs)
    }

    /// A launcher with its first Node started.
    fn station(name: &str, with_parent: bool) -> Lifecycle<Fake> {
        let data = std::env::temp_dir().join(format!("launcher-lifecycle-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data);
        let run = data.join("run");
        std::fs::create_dir_all(&run).unwrap();
        let fake = Fake { dir: data, now: Instant::now(), pid: 100, told: vec![], killed: vec![], parent_gone: false, routes: vec![], renewed: vec![], takes_place: false, renew_ends_front: false, front: false, front_starts: vec![], started_fronts: 0, probed: vec![], front_killed: 0, restarted_fronts: 0, front_switch: FrontSwitch::NoChange, front_switches: 0, reconcile_front: FrontSwitch::NoChange, reconcile_calls: 0, fail_spawns: 0, spawn_attempts: 0, installers: vec![], hung_diag: serde_json::Map::new(), diagnosed_before_kill: vec![], pion_status: data::PionStatus::ConfiguredNonPion, breaker_tripped: false, spawned_engines: vec![], keep_dir_on_drop: false };
        let times = Times { ready: s(60), exit: s(30), stop: s(30), backoff: s(1), backoff_max: s(4), stable: s(60), parent: s(2), drained: s(300), take: s(90), rollback: s(10), front: s(10), heartbeat: s(90), front_retry: s(300), front_probe: s(30), kill_grace: s(10), mesh_unready: s(90) };
        let mut station = Lifecycle::new(fake, times, run, with_parent);
        station.start();
        station
    }

    /// A launcher configured for `"engine": "pion"` on a given data dir (optionally reusing existing `<data>/run`).
    fn pion_station_in(data: PathBuf, pion_version: &str, pion_stamp: Option<&str>, with_front: bool, keep_dir_on_drop: bool) -> Lifecycle<Fake> {
        let run = data.join("run");
        std::fs::create_dir_all(&run).unwrap();
        let fake = Fake {
            dir: data,
            now: Instant::now(),
            pid: 100,
            told: vec![],
            killed: vec![],
            parent_gone: false,
            routes: vec![],
            renewed: vec![],
            takes_place: false,
            renew_ends_front: false,
            front: with_front,
            front_starts: vec![],
            started_fronts: 0,
            probed: vec![],
            front_killed: 0,
            restarted_fronts: 0,
            front_switch: FrontSwitch::NoChange,
            front_switches: 0,
            reconcile_front: FrontSwitch::NoChange,
            reconcile_calls: 0,
            fail_spawns: 0,
            spawn_attempts: 0,
            installers: vec![],
            hung_diag: serde_json::Map::new(),
            diagnosed_before_kill: vec![],
            pion_status: data::PionStatus::Pion(data::PionIdentity {
                version: pion_version.to_string(),
                stamp: pion_stamp.map(str::to_string),
            }),
            breaker_tripped: false,
            spawned_engines: vec![],
            keep_dir_on_drop,
        };
        let times = Times { ready: s(60), exit: s(30), stop: s(30), backoff: s(1), backoff_max: s(4), stable: s(60), parent: s(2), drained: s(300), take: s(90), rollback: s(10), front: s(10), heartbeat: s(90), front_retry: s(300), front_probe: s(30), kill_grace: s(10), mesh_unready: s(90) };
        let mut station = Lifecycle::new(fake, times, run, false);
        station.start();
        station
    }

    fn pion_station(name: &str, pion_version: &str, with_front: bool) -> Lifecycle<Fake> {
        let data = std::env::temp_dir().join(format!("launcher-lifecycle-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data);
        pion_station_in(data, pion_version, Some("stamp-1"), with_front, false)
    }

    fn ready(version: &str) -> Value {
        json!({"ready": true, "version": version})
    }

    impl Lifecycle<Fake> {
        /// The clock moved on by `by`, and what is due by then done.
        fn pass(&mut self, by: Duration) {
            self.os.now += by;
            self.tick();
        }

        /// The Node in `slot` ready and serving both entrances (mcp on `base` + 1, admin on `base` + 2).
        fn up(&mut self, slot: Slot, version: &str, base: u16) {
            self.said(slot, ready(version));
            self.serves(slot, base);
        }

        fn serves(&mut self, slot: Slot, base: u16) {
            self.said(slot, json!({"serving": "admin", "port": base + 2}));
            self.said(slot, json!({"serving": "mcp", "port": base + 1}));
        }

        /// The Node started last.
        fn last(&self) -> u32 {
            self.os.pid
        }

        fn serving(&self) -> u32 {
            self.current.as_ref().unwrap().process.pid
        }

        /// The ops told to Node `pid` since last asked.
        fn told(&mut self, pid: u32) -> Vec<String> {
            let (_, told) = self.os.told.iter().find(|(p, _)| *p == pid).unwrap();
            std::mem::take(&mut *told.borrow_mut())
        }

        fn file(&self, name: &str) -> Option<String> {
            std::fs::read_to_string(self.run.join(name)).ok()
        }

        fn station_json(&self) -> Value {
            serde_json::from_str(&self.file("station.json").unwrap()).unwrap()
        }
    }

    #[test]
    fn a_handover_lets_the_old_node_go_once_the_new_one_is_ready() {
        let mut station = station("handover", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        assert_eq!(station.station_json()["version"], "0.1.0");
        assert_eq!(station.station_json()["pid"], std::process::id());
        station.start_next();
        let new = station.last();
        assert_ne!(new, old);
        // Asked again meanwhile: not a second one.
        station.start_next();
        assert_eq!(station.last(), new);
        assert!(station.told(old).is_empty(), "the old one serves until the new one is ready");
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(old), ["handover"]);
        assert_eq!(station.serving(), new);
        // The old one not gone within its time: killed. station.json says the new start once it is gone.
        station.pass(s(30) - MS);
        assert!(station.os.killed.is_empty());
        assert_eq!(station.station_json()["version"], "0.1.0");
        station.pass(MS);
        assert_eq!(station.os.killed, [old]);
        station.ended(old, KILLED);
        // Gone; the new one is ready, not yet serving: not handed over yet (an installer reads station.json for it).
        assert_eq!(station.station_json()["version"], "0.1.0");
        station.said(Slot::Current, serving("admin", 6002));
        assert_eq!(station.station_json()["version"], "0.1.0", "the agents' door not open yet");
        station.said(Slot::Current, serving("mcp", 6001));
        assert_eq!(station.station_json()["version"], "0.2.0");
        assert_eq!(station.station_json()["pid"], std::process::id());
        assert!(station.file("handoff-failed").is_none());
        assert!(station.told(new).is_empty() && station.stopping.is_none());
        // Taken over: no deadline is left.
        station.pass(s(3600));
        assert_eq!(station.os.killed, [old]);
        assert_eq!(station.serving(), new);
    }

    #[test]
    fn the_front_gone_the_node_serving_hands_over_once_no_handover_is_under_way() {
        let mut station = station("frontgone", false);
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.front_gone();
        let second = station.last();
        assert_ne!(second, first, "a handover at once");
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(first), ["handover"]);
        station.ended(first, EXITED_0);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.serving(), second);
        // Gone again during a handover (its next Node started linked to it): the one that took over hands over too,
        // once the one before it is gone.
        station.front_gone();
        let third = station.last();
        assert_ne!(third, second);
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(second), ["handover"]);
        station.front_gone();
        assert_eq!(station.last(), third, "not while the one before is retiring");
        station.ended(second, EXITED_0);
        station.tick();
        let fourth = station.last();
        assert_ne!(fourth, third, "then the one serving hands over");
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(third), ["handover"]);
        station.ended(third, EXITED_0);
        station.pass(s(3600));
        assert_eq!(station.last(), fourth, "once");
    }

    #[test]
    fn the_node_serving_that_could_not_start_the_installer_has_the_launcher_start_it_and_no_other_node_does() {
        let mut station = station("installer", false);
        station.up(Slot::Current, "0.1.0", 5000);
        station.said(Slot::Current, json!({"installer": {"script": "/app/bin/install.zh.sh", "env": {"STILLFAIL_DATA": "/d", "N": 1}}}));
        assert_eq!(station.os.installers, [("/app/bin/install.zh.sh".to_string(), vec![("STILLFAIL_DATA".to_string(), "/d".to_string())])]);
        station.said(Slot::Next, json!({"installer": {"script": "/x", "env": {}}}));
        assert_eq!(station.os.installers.len(), 1, "only the Node serving updates the station");
    }

    #[test]
    fn the_node_serving_asking_for_the_front_anew_has_it_ended_another_started_and_hands_over_to_one_linked_to_it() {
        let mut station = station("restartfront", false);
        station.os.front = true;
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        // an ask of the old front missed, another out: counted afresh for the new one
        station.tick();
        station.pass(s(30));
        assert_eq!(station.os.probed, [1]);
        station.front_probed(1, false);
        assert_eq!(station.front_misses, 1);
        station.pass(s(30));
        assert!(station.probing.is_some());
        station.said(Slot::Current, json!({"restartFront": true}));
        assert_eq!(station.os.restarted_fronts, 1);
        assert!(station.probing.is_none() && station.front_misses == 0);
        let second = station.last();
        assert_ne!(second, first, "a handover at once, to a Node linked to the new front");
        // asked again while it hands over: not now
        station.said(Slot::Current, json!({"restartFront": true}));
        assert_eq!(station.os.restarted_fronts, 1);
        assert_eq!(station.last(), second);
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(first), ["handover"]);
        station.ended(first, EXITED_0);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.serving(), second);
        assert!(station.file("handoff-failed").is_none());
        // the new front asked on as the old one was, from its start
        station.pass(s(30));
        assert_eq!(station.os.probed, [1, 2, 3]);
        // not from a Node that is not the one serving
        station.start_next();
        let third = station.last();
        station.said(Slot::Next, json!({"restartFront": true}));
        assert_eq!(station.os.restarted_fronts, 1);
        station.said(Slot::Next, ready("0.1.0"));
        station.ended(second, EXITED_0);
        station.serves(Slot::Current, 7000);
        // one that does not start is as one gone: the one serving hands over to one that binds the endpoint itself, and
        // one is started again later
        station.os.front_starts = vec![false];
        station.said(Slot::Current, json!({"restartFront": true}));
        assert_eq!(station.os.restarted_fronts, 2);
        assert!(!station.os.front);
        let fourth = station.last();
        assert_ne!(fourth, third);
        assert!(station.front_retry_at.is_some());
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(third), ["handover"]);
        station.ended(third, EXITED_0);
        station.serves(Slot::Current, 8000);
        station.pass(s(300));
        assert_eq!(station.os.started_fronts, 1, "started again after front_retry");
        let fifth = station.last();
        assert_ne!(fifth, fourth, "and the one serving hands over to one linked to it");
    }

    #[test]
    fn asked_for_the_front_anew_where_none_runs_the_node_serving_hands_over() {
        let mut station = station("restartnofront", false);
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        // none starts either (a release without the program): a handover alone, no front tried again later
        station.os.front_starts = vec![false];
        station.said(Slot::Current, json!({"restartFront": true}));
        assert_eq!(station.os.restarted_fronts, 1);
        let second = station.last();
        assert_ne!(second, first);
        assert!(station.front_retry_at.is_none() && !station.front_gone);
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(first), ["handover"]);
        // stopping: not now
        station.ended(first, EXITED_0);
        station.serves(Slot::Current, 6000);
        station.stop();
        station.said(Slot::Current, json!({"restartFront": true}));
        assert_eq!(station.os.restarted_fronts, 1);
    }

    #[test]
    fn sleep_stops_the_station_and_exits_without_a_restart() {
        let mut station = station("sleep", false);
        let current = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let next = station.last();
        station.heard(next, vec![json!({"sleep": true})]);
        assert!(station.stopping.is_none());
        station.heard(current, vec![json!({"sleep": true})]);
        assert_eq!(station.told(current), ["stop"]);
        assert_eq!(station.told(next), ["stop"]);
        assert_eq!(station.finished(), None);
        station.ended(current, EXITED_0);
        assert_eq!(station.finished(), None);
        station.ended(next, EXITED_0);
        assert_eq!(station.finished(), Some(42));
        station.pass(s(300));
        assert_eq!(station.last(), next);
        assert!(station.restart_at.is_none());
    }

    #[test]
    fn what_the_old_node_holds_in_memory_goes_to_the_new_one() {
        let mut station = station("carry", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        // Not handing over: given to nobody.
        station.said(Slot::Current, json!({"carry": {"vault": 1}}));
        assert!(station.told(old).is_empty());
        station.start_next();
        let new = station.last();
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(old), ["handover"]);
        // Told to hand over, the old one gives what it holds, and it ends: the new one has it.
        station.heard(old, vec![json!({"carry": {"vault": {"held": [1]}}})]);
        station.ended(old, EXITED_0);
        assert_eq!(station.told(new), [r#"carried {"vault":{"held":[1]}}"#]);
    }

    #[test]
    fn a_handover_first_lets_the_launcher_become_the_release_s_with_the_node_serving() {
        let mut station = station("renew", false);
        let node = station.last();
        // Not taken over yet: there is nothing a launcher after this one could go on with.
        station.said(Slot::Current, ready("0.1.0"));
        station.start_next();
        assert!(station.os.renewed.is_empty());
        station.ended(station.last(), EXITED_1);
        station.serves(Slot::Current, 5000);
        station.start_next();
        assert_eq!(station.os.renewed, [(node, "0.1.0".to_string(), vec![("admin".to_string(), 5002), ("mcp".to_string(), 5001)])]);
        // Not renewed (none new in the release): the handover goes on here.
        assert_ne!(station.last(), node);
    }

    #[test]
    fn a_launcher_whose_place_the_release_s_takes_in_a_process_of_its_own_starts_nothing_more() {
        let mut station = station("renewed", false);
        let node = station.last();
        station.said(Slot::Current, ready("0.1.0"));
        station.serves(Slot::Current, 5000);
        station.os.takes_place = true;
        station.start_next();
        // (Windows: the release's launcher goes on with the handover; this one starts no Node beside the one serving)
        assert!(station.renewed());
        assert_eq!(station.last(), node);
        assert!(station.next.is_none());
    }

    #[test]
    fn a_launcher_that_took_another_s_place_says_so_in_station_json() {
        let mut station = station("renewedfrom", false);
        station.renewed_from(4242);
        station.up(Slot::Current, "0.1.0", 5000);
        assert_eq!(station.station_json()["renewedFrom"], 4242);
        assert_eq!(station.station_json()["pid"], std::process::id());
    }

    #[test]
    fn a_node_taken_up_from_the_launcher_before_serves_and_hands_over_as_one_started_here() {
        let mut station = station("adopt", false);
        // This launcher's own first Node aside: the one a launcher before it in this process left serving.
        let own = station.last();
        station.current = None;
        station.os.killed.clear();
        let told = Rc::new(RefCell::new(vec![]));
        station.os.told.push((50, told.clone()));
        std::fs::write(station.run.join("station.json"), "before").unwrap();
        station.adopt(FakeNode { pid: 50, told }, "0.1.0".into(), vec![("admin".into(), 5002), ("mcp".into(), 5001)], false);
        assert_eq!(routes(&mut station), [to("admin", Some(5002)), to("mcp", Some(5001))]);
        assert_eq!(station.file("station.json").as_deref(), Some("before"), "said by the launcher before");
        assert_eq!(station.serving(), 50);
        station.start_next();
        let new = station.last();
        assert_ne!(new, own);
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(50), ["handover"]);
        station.heard(50, vec![json!({"carry": {"vault": 1}})]);
        station.ended(50, EXITED_0);
        assert_eq!(station.told(new), [r#"carried {"vault":1}"#]);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.station_json()["version"], "0.2.0");
        // Taken over by then: no deadline of its own ran out meanwhile.
        station.pass(s(3600));
        assert!(station.os.killed.is_empty());
    }

    #[test]
    fn a_new_node_ready_and_serving_in_one_read_takes_over() {
        let mut station = station("oneread", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        // Its ready and where it serves come in one read: the lines after ready are the serving one's.
        station.heard(new, vec![ready("0.2.0"), serving("admin", 6002), serving("mcp", 6001)]);
        assert_eq!(station.told(old), ["handover"]);
        station.ended(old, EXITED_0);
        assert_eq!(station.station_json()["version"], "0.2.0");
        assert_eq!(station.serving(), new);
        station.pass(s(3600));
        assert!(station.os.killed.is_empty());
    }

    #[test]
    fn a_new_node_that_does_not_take_over_is_ended_and_one_started_again_after_the_rollback_wait() {
        let mut station = station("nottaken", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        let first = station.file("station.json");
        station.start_next();
        let new = station.last();
        // Ready, the old one hands over and goes, the new one says its loopback port; its agents' side never comes up.
        station.said(Slot::Next, ready("0.2.0"));
        station.said(Slot::Current, serving("admin", 6002));
        station.ended(old, EXITED_0);
        station.pass(s(90) - MS);
        assert!(station.os.killed.is_empty() && station.file("handoff-failed").is_none());
        assert_eq!(station.file("station.json"), first, "not said handed over");
        station.pass(MS);
        assert_eq!(station.os.killed, [new]);
        assert!(station.file("handoff-failed").unwrap().contains("did not take over"));
        station.ended(new, KILLED);
        // Started again (on whatever release is at --app then), not before the installer could put the old one back.
        station.pass(s(10) - MS);
        assert_eq!(station.last(), new);
        station.pass(MS);
        let again = station.last();
        assert_ne!(again, new);
        // Said afresh once it is up (startedAt is the wall clock's, the same millisecond as `first` on a fast machine:
        // what was there is told apart by what is put there now, not by the time).
        std::fs::write(station.run.join("station.json"), "before").unwrap();
        station.up(Slot::Current, "0.1.0", 7000);
        assert_ne!(station.file("station.json").as_deref(), Some("before"));
        assert_eq!(station.station_json()["version"], "0.1.0");
        assert_eq!(station.serving(), again);
    }

    #[test]
    fn a_node_that_says_it_is_still_taking_over_gets_its_time_again_until_it_goes_silent() {
        let mut station = station("taking", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(old, EXITED_0);
        for _ in 0..3 {
            station.pass(s(90) - MS);
            station.said(Slot::Current, json!({"taking": true}));
        }
        assert!(station.os.killed.is_empty() && station.file("handoff-failed").is_none());
        // Silent for the whole of it: hung.
        station.pass(s(90) - MS);
        assert!(station.os.killed.is_empty());
        station.pass(MS);
        assert_eq!(station.os.killed, [new]);
        assert!(station.file("handoff-failed").unwrap().contains("did not take over"));
        // Late, as it goes: it does not bring back a limit.
        station.said(Slot::Current, json!({"taking": true}));
        station.pass(s(90));
        assert_eq!(station.os.killed, [new]);
    }

    #[test]
    fn a_new_node_that_says_it_failed_to_take_over_is_ended_at_once() {
        let mut station = station("failedtake", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(old, EXITED_0);
        station.said(Slot::Current, json!({"failed": "the agents' side did not start: boom"}));
        assert_eq!(station.os.killed, [new]);
        assert!(station.file("handoff-failed").unwrap().contains("boom"));
        // Said once more as it goes: nothing more.
        station.said(Slot::Current, json!({"failed": "again"}));
        assert_eq!(station.os.killed, [new]);
    }

    #[test]
    fn a_node_that_never_takes_over_after_a_plain_start_is_started_again_and_counts_towards_giving_up() {
        let mut station = station("nottaken-start", false);
        for start in 1..=5 {
            let node = station.last();
            station.said(Slot::Current, ready("0.1.0"));
            station.pass(s(90));
            assert_eq!(station.os.killed.last(), Some(&node));
            station.ended(node, KILLED);
            if start < 5 {
                station.pass(s(4));
            }
        }
        assert!(station.file("handoff-failed").is_none(), "no handover's");
        assert_eq!(station.finished(), Some(1));
    }

    #[test]
    fn a_new_node_never_ready_is_given_up_and_the_old_one_serves_on() {
        let mut station = station("handfail", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        let first = station.file("station.json");
        station.start_next();
        let new = station.last();
        station.pass(s(60) - MS);
        assert!(station.os.killed.is_empty() && station.file("handoff-failed").is_none());
        station.pass(MS);
        assert_eq!(station.os.killed, [new]);
        assert!(station.file("handoff-failed").unwrap().contains("not ready"));
        // Ready too late: not taken.
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(new, KILLED);
        assert_eq!(station.serving(), old);
        assert!(station.told(old).is_empty());
        assert_eq!(station.file("station.json"), first);
        assert!(station.restart_at.is_none());
        // A later handover works.
        station.start_next();
        let again = station.last();
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(old), ["handover"]);
        station.ended(old, EXITED_0);
        assert_eq!(station.serving(), again);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.station_json()["version"], "0.2.0");
    }

    #[test]
    fn a_new_node_that_ends_before_it_is_ready_fails_the_handover() {
        let mut station = station("handend", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        station.ended(station.last(), EXITED_1);
        assert!(station.file("handoff-failed").unwrap().contains("exited with 1 before it was ready"));
        assert_eq!(station.serving(), old);
        assert!(station.told(old).is_empty() && station.os.killed.is_empty());
    }

    #[test]
    fn a_stop_during_a_handover_stops_both_and_kills_what_does_not_stop_in_time() {
        let mut station = station("stopboth", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        station.stop();
        assert_eq!(station.told(old), ["stop"]);
        assert_eq!(station.told(new), ["stop"]);
        station.pass(s(30) - MS);
        assert!(station.os.killed.is_empty());
        station.ended(old, EXITED_0);
        station.pass(MS);
        assert_eq!(station.os.killed, [new]);
        station.ended(new, KILLED);
        assert_eq!(station.finished(), Some(0));
        // Nothing is started again.
        station.pass(s(3600));
        assert_eq!(station.last(), new);
    }

    #[test]
    fn a_crashed_node_is_started_again_after_a_backoff_that_doubles() {
        let mut station = station("crash", false);
        // Each one crashing as soon as it is ready: again after 1, 2, 4, then 4 s (backoff_max). Being ready does not
        // take the backoff back to the first: only serving `stable` does.
        for expected in [1000, 2000, 4000, 4000] {
            let node = station.last();
            station.up(Slot::Current, "0.1.0", 5000);
            station.ended(node, EXITED_1);
            station.pass(Duration::from_millis(expected) - MS);
            assert_eq!(station.last(), node, "not again before {expected} ms");
            station.pass(MS);
            assert_ne!(station.last(), node, "again after {expected} ms");
        }
        // One that served for `stable` before it crashed: back to the first backoff.
        let node = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.pass(s(60));
        station.ended(node, EXITED_1);
        station.pass(s(1) - MS);
        assert_eq!(station.last(), node);
        station.pass(MS);
        assert_ne!(station.last(), node);
        assert!(station.stopping.is_none());
    }

    #[test]
    fn five_starts_in_a_row_that_end_before_ready_and_it_gives_up() {
        let mut station = station("giveup", false);
        for start in 1..=5 {
            station.ended(station.last(), EXITED_1);
            if start < 5 {
                station.pass(s(4));
            }
        }
        assert_eq!(station.os.told.len(), 5);
        assert_eq!(station.finished(), Some(1));
        station.pass(s(3600));
        assert_eq!(station.os.told.len(), 5);
    }

    #[test]
    fn with_parent_it_stops_once_the_parent_is_gone() {
        let mut station = station("parent", true);
        let node = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        for _ in 0..30 {
            station.pass(s(2));
        }
        assert!(station.stopping.is_none() && station.told(node).is_empty(), "still there while the parent is");
        // Gone: seen at the next look.
        station.os.parent_gone = true;
        station.pass(s(2) - MS);
        assert!(station.stopping.is_none());
        station.pass(MS);
        assert!(station.stopping.is_some());
        assert_eq!(station.told(node), ["stop"]);
        station.ended(node, EXITED_0);
        assert_eq!(station.finished(), Some(0));
    }

    fn serving(name: &str, port: u16) -> Value {
        json!({"serving": name, "port": port})
    }

    fn routes(station: &mut Lifecycle<Fake>) -> Vec<(String, Option<u16>)> {
        std::mem::take(&mut station.os.routes)
    }

    fn to(name: &str, port: Option<u16>) -> (String, Option<u16>) {
        (name.to_string(), port)
    }

    #[test]
    fn the_entrances_go_to_a_node_only_once_it_has_taken_over() {
        let mut station = station("entrances", false);
        station.said(Slot::Current, serving("admin", 5002));
        station.said(Slot::Current, ready("0.1.0"));
        station.said(Slot::Current, serving("mcp", 5001));
        assert_eq!(routes(&mut station), [to("admin", Some(5002)), to("mcp", Some(5001))]);
        // A handover: the new one says where it listens before it has taken over (its loopback port is up at once).
        station.start_next();
        let new = station.last();
        station.said(Slot::Next, serving("admin", 6002));
        assert!(routes(&mut station).is_empty(), "not the one serving yet");
        // Ready: it serves, the old one hands over; the agents' door is the new one's once it has taken the sessions
        // up, so until then connections to it wait (none goes to a Node that has not taken over).
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(routes(&mut station), [to("admin", Some(6002)), to("mcp", None)]);
        station.said(Slot::Retiring, serving("mcp", 5001));
        assert!(routes(&mut station).is_empty(), "the one handing over is not served to again");
        station.said(Slot::Current, serving("mcp", 6001));
        assert_eq!(routes(&mut station), [to("mcp", Some(6001))]);
        // It crashes: connections wait for the one started again, which serves where it says.
        station.ended(new, EXITED_1);
        assert_eq!(routes(&mut station), [to("admin", None), to("mcp", None)]);
        station.pass(s(1));
        station.said(Slot::Current, serving("mcp", 7001));
        assert_eq!(routes(&mut station), [to("mcp", Some(7001))]);
    }

    #[test]
    fn a_handover_given_up_leaves_the_entrances_with_the_old_node() {
        let mut station = station("entrances-kept", false);
        station.said(Slot::Current, ready("0.1.0"));
        station.said(Slot::Current, serving("mcp", 5001));
        routes(&mut station);
        station.start_next();
        station.said(Slot::Next, serving("mcp", 6001));
        station.pass(s(60));
        assert!(station.file("handoff-failed").is_some());
        assert!(routes(&mut station).is_empty(), "the old one serves on, its entrances its");
    }

    #[test]
    fn drain_and_hup_go_to_node_and_drained_is_taken_back_when_nobody_stops_it() {
        let mut station = station("drain", false);
        let node = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.ask("drain");
        station.ask("hup");
        assert_eq!(station.told(node), ["drain", "hup"]);
        station.said(Slot::Current, json!({"drained": "idle"}));
        assert_eq!(station.file("drained").as_deref(), Some("idle\n"));
        station.pass(s(300) - MS);
        assert!(station.file("drained").is_some());
        station.pass(MS);
        assert!(station.file("drained").is_none());
        assert!(station.stopping.is_none() && station.told(node).is_empty());
    }
    fn heartbeat() -> Value {
        json!({"heartbeat": true})
    }

    #[test]
    fn a_node_that_says_it_is_alive_and_then_says_nothing_is_killed_and_started_again() {
        let mut station = station("hung", false);
        let node = station.last();
        // It says it is alive before it has taken over (its loop runs from its start): that time is `take`'s.
        station.said(Slot::Current, heartbeat());
        station.said(Slot::Current, ready("0.1.0"));
        station.pass(s(80));
        station.serves(Slot::Current, 5000);
        // Held to it from taking over: each word gives it its time again.
        for _ in 0..5 {
            station.pass(s(90) - MS);
            station.said(Slot::Current, heartbeat());
        }
        assert!(station.os.killed.is_empty());
        // Silent for the whole of it: hung (its thread held: it would not hear a handover), killed.
        station.pass(s(90) - MS);
        assert!(station.os.killed.is_empty());
        assert_eq!(station.next_due(), Some(station.os.now + MS), "woken for it");
        station.pass(MS);
        assert_eq!(station.os.killed, [node]);
        assert!(station.told(node).is_empty(), "not asked anything");
        // Killed once; its end seen within kill_grace.
        station.pass(s(10) - MS);
        assert_eq!(station.os.killed, [node]);
        station.ended(node, KILLED);
        // Started again as after a crash of one that served: no handover's failure, the first backoff.
        assert!(station.file("handoff-failed").is_none());
        station.pass(s(1));
        let again = station.last();
        assert_ne!(again, node);
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 6000);
        assert_eq!(station.serving(), again);
        assert!(station.stopping.is_none());
    }

    #[test]
    fn a_node_that_never_says_it_is_alive_is_never_held_to_it() {
        // A release from before `--launcher-heartbeat` (an older one rolled back to, one taken up from the launcher
        // before): nothing to go by.
        let mut station = station("noheartbeat", false);
        let node = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.pass(s(3600 * 24));
        assert!(station.os.killed.is_empty());
        assert_eq!(station.serving(), node);
        assert_eq!(station.next_due(), None, "nothing to wake for");
    }

    #[test]
    fn a_node_taken_up_is_held_to_its_word_as_the_launcher_before_heard_it() {
        for heartbeats in [false, true] {
            let mut station = station(&format!("adoptbeat-{heartbeats}"), false);
            station.current = None;
            let told = Rc::new(RefCell::new(vec![]));
            station.os.told.push((50, told.clone()));
            station.adopt(FakeNode { pid: 50, told }, "0.1.0".into(), vec![("admin".into(), 5002), ("mcp".into(), 5001)], heartbeats);
            station.pass(s(90));
            assert_eq!(station.os.killed, if heartbeats { vec![50] } else { vec![] }, "heartbeats: {heartbeats}");
            if !heartbeats {
                // It says it here: held to it from now on.
                station.said(Slot::Current, heartbeat());
                station.pass(s(90));
                assert_eq!(station.os.killed, [50]);
            }
        }
    }

    #[test]
    fn a_handover_under_way_holds_neither_node_to_its_heartbeat() {
        let mut station = station("beathandover", false);
        let old = station.last();
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        // The new one slow to be ready: the old one serves on, and its word is not asked for meanwhile.
        station.pass(s(59));
        assert!(station.os.killed.is_empty());
        station.said(Slot::Next, heartbeat());
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(old), ["handover"]);
        station.ended(old, EXITED_0);
        // The new one takes over: held to it from then on.
        station.pass(s(80));
        station.serves(Slot::Current, 6000);
        station.pass(s(90) - MS);
        assert!(station.os.killed.is_empty());
        station.pass(MS);
        assert_eq!(station.os.killed, [new]);
    }

    #[test]
    fn a_front_given_up_is_started_again_later_and_the_node_serving_hands_over_to_one_linked_to_it() {
        let mut station = station("frontagain", false);
        station.os.front = true;
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        // It ended as it started: not again at once; the Node serving hands over to one that binds the endpoint itself.
        station.os.front = false;
        station.front_gone();
        let direct = station.last();
        assert_ne!(direct, first);
        station.said(Slot::Next, ready("0.1.0"));
        station.ended(first, EXITED_0);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.serving(), direct);
        assert_eq!(station.os.started_fronts, 0);
        // Not before front_retry; then one that does not start: again after twice the wait, the Node serving on.
        station.os.front_starts = vec![false, true];
        station.pass(s(300) - MS);
        assert_eq!(station.os.started_fronts, 0);
        station.pass(MS);
        assert_eq!(station.os.started_fronts, 1);
        assert_eq!(station.last(), direct, "none listens: nothing handed over");
        station.pass(s(600) - MS);
        assert_eq!(station.os.started_fronts, 1);
        station.pass(MS);
        assert_eq!(station.os.started_fronts, 2);
        // It listens: the Node serving hands over to one linked to it.
        let linked = station.last();
        assert_ne!(linked, direct);
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(direct), ["handover"]);
        station.ended(direct, EXITED_0);
        station.serves(Slot::Current, 7000);
        assert_eq!(station.serving(), linked);
        // Once, as long as it runs.
        station.pass(s(3600));
        assert_eq!(station.os.started_fronts, 2);
        assert_eq!(station.last(), linked);
    }

    #[test]
    fn a_front_is_not_started_again_during_a_handover_or_a_stop() {
        let mut station = station("frontcalm", false);
        station.os.front = true;
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.os.front = false;
        station.front_gone();
        // its handover never ready meanwhile: not while it is under way
        station.pass(s(59));
        station.pass(s(300));
        assert_eq!(station.os.started_fronts, 0);
        assert!(station.file("handoff-failed").is_some());
        let given_up = station.last();
        station.ended(given_up, KILLED);
        // Once it is over, at once (its time came meanwhile): the one serving, still linked to the front that went, hands
        // over to one linked to the one started.
        station.tick();
        assert_eq!(station.os.started_fronts, 1);
        assert_ne!(station.last(), given_up);
        station.said(Slot::Next, ready("0.1.0"));
        assert_eq!(station.told(first), ["handover"]);
        // stopping: none
        let mut station = station_stopping();
        station.pass(s(3600));
        assert_eq!(station.os.started_fronts, 0);
    }

    fn station_stopping() -> Lifecycle<Fake> {
        let mut station = station("frontstop", false);
        station.up(Slot::Current, "0.1.0", 5000);
        station.os.front = false;
        station.front_retry_at = Some(station.os.now + s(1));
        station.stop();
        station
    }

    #[test]
    fn a_front_that_does_not_answer_three_asks_in_a_row_is_killed() {
        let mut station = station("frontprobe", false);
        station.os.front = true;
        station.up(Slot::Current, "0.1.0", 5000);
        // (the launcher's first look: the asks from then on)
        station.tick();
        station.pass(s(30));
        assert_eq!(station.os.probed, [1]);
        station.front_probed(1, false);
        station.pass(s(30));
        station.front_probed(2, false);
        // One answered: counted from none again.
        station.pass(s(30));
        station.front_probed(3, true);
        station.pass(s(30));
        station.front_probed(4, false);
        station.pass(s(30));
        station.front_probed(5, false);
        assert_eq!(station.os.front_killed, 0);
        // An answer that never comes is a miss by the next ask's time; a late one is not counted.
        station.pass(s(30));
        assert_eq!(station.os.probed, [1, 2, 3, 4, 5, 6]);
        station.pass(s(30));
        assert_eq!(station.os.front_killed, 1);
        station.front_probed(6, true);
        assert_eq!(station.front_misses, 0);
        // killed: its end is seen as any other's (run.rs reap), and asks go on with the one in its place
        assert_eq!(station.os.probed.len(), 6);
        station.pass(s(30));
        assert_eq!(station.os.probed.len(), 7);
    }
    #[test]
    fn a_front_that_did_not_start_with_a_launcher_taking_up_a_node_is_tried_later_with_one_handover_now() {
        let mut station = station("frontabsent", false);
        station.current = None;
        let told = Rc::new(RefCell::new(vec![]));
        station.os.told.push((50, told.clone()));
        station.adopt(FakeNode { pid: 50, told }, "0.1.0".into(), vec![("admin".into(), 5002), ("mcp".into(), 5001)], true);
        // resume(): its front did not start; the handover it was asked for goes on, once.
        station.schedule_front_retry();
        let before = station.last();
        station.start_next();
        let next = station.last();
        assert_eq!(next, before + 1, "one Node started beside");
        assert!(station.file("handoff-failed").is_none());
        station.said(Slot::Next, heartbeat());
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(50), ["handover"]);
        station.ended(50, EXITED_0);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.serving(), next);
        assert_eq!(station.last(), next, "no other handover meanwhile");
        // At its time the front starts, and the Node serving hands over to one linked to it.
        station.pass(s(300) - MS);
        station.said(Slot::Current, heartbeat());
        assert_eq!(station.os.started_fronts, 0);
        station.pass(MS);
        assert_eq!(station.os.started_fronts, 1);
        let linked = station.last();
        assert_eq!(linked, next + 1);
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(next), ["handover"]);
    }

    impl Lifecycle<Fake> {
        /// What run/launcher-events.jsonl holds, a value a line.
        fn events(&self) -> Vec<Value> {
            self.file(EVENTS).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
        }
    }

    fn health() -> String {
        json!({"pid": 101, "updatedAt": now_ms() - 5000, "heldMaxMs": 1200, "front": "ok", "presenceOnline": true, "relayConflict": false, "openFds": 812, "rssBytes": 734003200u64, "home": "/Users/someone"}).to_string()
    }

    #[test]
    fn a_node_killed_as_hung_is_recorded_once_with_what_its_health_said() {
        let mut station = station("eventshung", false);
        let node = station.last();
        std::fs::write(station.run.join("health.json"), health()).unwrap();
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 5000);
        station.pass(s(90));
        assert_eq!(station.os.killed, [node]);
        station.ended(node, KILLED);
        let events = station.events();
        assert_eq!(events.len(), 1, "its end is not a crash of its own: {events:?}");
        let e = &events[0];
        assert_eq!((e["kind"].as_str(), e["level"].as_str()), (Some("node_hung_killed"), Some("error")));
        assert_eq!((e["pid"].as_u64(), e["version"].as_str(), e["heartbeatTimeoutMs"].as_u64(), e["uptimeMs"].as_u64()), (Some(node as u64), Some("0.1.0"), Some(90_000), Some(90_000)));
        assert_eq!((e["rssBytes"].as_u64(), e["openFds"].as_u64(), e["heldMaxMs"].as_u64()), (Some(734003200), Some(812), Some(1200)));
        assert_eq!((e["front"].as_str(), e["presenceOnline"].as_bool(), e["relayConflict"].as_bool()), (Some("ok"), Some(true), Some(false)));
        assert!(e["healthAgeMs"].as_u64().is_some_and(|age| age >= 5000));
        assert!(e.get("home").is_none() && e.get("updatedAt").is_none(), "only the summary's fields");
        assert!(e["at"].as_u64().is_some());
    }

    #[test]
    fn a_node_killed_as_hung_collects_diagnostics_before_kill_and_overrides_stale_health() {
        let mut station = station("eventshungdiag", false);
        let node = station.last();
        std::fs::write(station.run.join("health.json"), health()).unwrap();
        let mut diag = serde_json::Map::new();
        diag.insert("procState".into(), "S".into());
        diag.insert("wchan".into(), "futex_wait_queue".into());
        diag.insert("rssBytes".into(), 999_000_000u64.into());
        diag.insert("openFds".into(), 950u64.into());
        diag.insert("threads".into(), 16u64.into());
        diag.insert("kernelStack".into(), "futex_wait_queue+0x60/0x90".into());
        station.os.hung_diag = diag;
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 5000);
        station.pass(s(90));
        assert_eq!(station.os.diagnosed_before_kill, [(node, true)], "diagnose_hung must run before kill");
        assert_eq!(station.os.killed, [node]);
        let events = station.events();
        assert_eq!(events.len(), 1);
        let e = &events[0];
        assert_eq!((e["rssBytes"].as_u64(), e["openFds"].as_u64()), (Some(999_000_000), Some(950)), "live diagnostics override stale health.json");
        assert_eq!((e["heldMaxMs"].as_u64(), e["front"].as_str(), e["presenceOnline"].as_bool(), e["relayConflict"].as_bool()), (Some(1200), Some("ok"), Some(true), Some(false)));
        assert!(e["healthAgeMs"].as_u64().is_some_and(|age| age >= 5000));
        assert_eq!((e["procState"].as_str(), e["wchan"].as_str(), e["threads"].as_u64(), e["kernelStack"].as_str()), (Some("S"), Some("futex_wait_queue"), Some(16), Some("futex_wait_queue+0x60/0x90")));
    }

    #[test]
    fn a_node_that_crashes_is_recorded_with_how_it_ended() {
        let mut station = station("eventscrash", false);
        let node = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.pass(s(5));
        station.ended(node, EXITED_1);
        let events = station.events();
        assert_eq!(events.len(), 1);
        let e = &events[0];
        assert_eq!((e["kind"].as_str(), e["level"].as_str(), e["how"].as_str()), (Some("node_crashed"), Some("error"), Some(EXITED_1)));
        assert_eq!((e["pid"].as_u64(), e["version"].as_str(), e["taken"].as_bool(), e["uptimeMs"].as_u64(), e["failures"].as_u64()), (Some(node as u64), Some("0.1.0"), Some(true), Some(5000), Some(0)));
        assert!(e.get("rssBytes").is_none(), "no health.json, no summary");
        // Stopped as asked: no crash.
        station.pass(s(1));
        station.stop();
        station.ended(station.last(), EXITED_0);
        assert_eq!(station.events().len(), 1);
    }

    impl Lifecycle<Fake> {
        /// The one `node_crashed` recorded, with no other event.
        fn crash_event(&self) -> Value {
            let events: Vec<Value> = self.events().into_iter().filter(|e| e["kind"] != "handoff_failed").collect();
            assert_eq!(events.len(), 1, "{events:?}");
            assert_eq!(events[0]["kind"], "node_crashed");
            events[0].clone()
        }
    }

    #[test]
    fn a_node_given_up_for_not_taking_over_says_what_it_did_not_serve_on_either_platform() {
        // Windows' kill ends it `exited with 1`, the same as an exit of its own; Unix', by signal 9.
        for (name, how) in [("takewhy-win", EXITED_1), ("takewhy-unix", KILLED)] {
            for (case, serves, reason) in [
                ("none", vec![], "take_timeout_missing_admin_mcp"),
                ("mcp", vec![serving("mcp", 5001)], "take_timeout_missing_admin"),
                ("admin", vec![serving("admin", 5002)], "take_timeout_missing_mcp"),
            ] {
                let mut station = station(&format!("{name}-{case}"), false);
                let node = station.last();
                station.heard(node, std::iter::once(ready("0.1.0")).chain(serves).collect());
                station.pass(s(90) - MS);
                assert!(station.os.killed.is_empty() && station.events().is_empty());
                station.pass(MS);
                assert_eq!(station.os.killed, [node]);
                station.pass(s(1));
                station.ended(node, how);
                let e = station.crash_event();
                assert_eq!((e["how"].as_str(), e["taken"].as_bool(), e["reason"].as_str()), (Some(how), Some(false), Some(reason)), "{case}");
                assert_eq!((e["pid"].as_u64(), e["version"].as_str(), e["uptimeMs"].as_u64(), e["failures"].as_u64()), (Some(node as u64), Some("0.1.0"), Some(91_000), Some(0)));
                // Started again as before (one that never took over counts towards giving up).
                assert_eq!(station.failures, 1);
                station.pass(s(1));
                assert_ne!(station.last(), node);
            }
        }
    }

    #[test]
    fn a_node_given_up_after_saying_it_is_taking_over_is_judged_when_its_last_time_runs_out() {
        let mut station = station("takewhy-taking", false);
        let node = station.last();
        station.said(Slot::Current, ready("0.1.0"));
        for _ in 0..3 {
            station.pass(s(90) - MS);
            station.said(Slot::Current, json!({"taking": true}));
        }
        // mcp served late in its extended time: only admin is missing when it runs out.
        station.said(Slot::Current, serving("mcp", 5001));
        station.pass(s(90) - MS);
        assert!(station.os.killed.is_empty());
        station.pass(MS);
        assert_eq!(station.os.killed, [node]);
        // What it says as it goes changes nothing: served, taking, failed, and failed again.
        station.said(Slot::Current, serving("admin", 5002));
        station.said(Slot::Current, json!({"taking": true}));
        station.said(Slot::Current, json!({"failed": "late"}));
        station.said(Slot::Current, json!({"failed": "again"}));
        assert!(!station.current.as_ref().unwrap().taken);
        station.ended(node, EXITED_1);
        let e = station.crash_event();
        assert_eq!(e["reason"], "take_timeout_missing_admin");
        assert_eq!(e["uptimeMs"].as_u64(), Some(4 * 90_000 - 3));
    }

    #[test]
    fn a_node_that_says_it_failed_to_take_over_is_recorded_so_with_none_of_its_words() {
        let mut station = station("takewhy-failed", false);
        let node = station.last();
        station.said(Slot::Current, ready("0.1.0"));
        station.said(Slot::Current, serving("mcp", 5001));
        let said = "admin mcp take_timeout_missing_admin port 6002 /Users/someone \"x\"\n✓";
        station.said(Slot::Current, json!({"failed": said}));
        assert_eq!(station.os.killed, [node]);
        // Its old limit passing as it goes, or saying it again, makes no reason of its own.
        station.pass(s(5));
        station.said(Slot::Current, json!({"failed": "again"}));
        station.ended(node, EXITED_1);
        let e = station.crash_event();
        assert_eq!(e["reason"], "take_failed_reported");
        let text = station.file(EVENTS).unwrap();
        for word in ["6002", "someone", "✓", "missing_admin"] {
            assert!(!text.contains(word), "{word} in {text}");
        }
    }

    #[test]
    fn a_node_that_ends_of_itself_before_taking_over_has_no_reason() {
        for (name, how) in [("takewhy-self-1", EXITED_1), ("takewhy-self-70", EXITED_70)] {
            let mut station = station(name, false);
            let node = station.last();
            station.said(Slot::Current, ready("0.1.0"));
            station.said(Slot::Current, serving("admin", 5002));
            // Its last moment, its limit not reached: its end is its own.
            station.pass(s(90) - MS);
            station.ended(node, how);
            assert!(station.os.killed.is_empty());
            let e = station.crash_event();
            assert_eq!((e["how"].as_str(), e["taken"].as_bool()), (Some(how), Some(false)));
            assert!(e.get("reason").is_none(), "{e}");
        }
        // Ended before it was ready, and after it had taken over: none either.
        let mut station = station("takewhy-self-taken", false);
        let node = station.last();
        station.ended(node, EXITED_1);
        assert!(station.crash_event().get("reason").is_none());
        station.pass(s(1));
        let node = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.pass(s(90));
        std::fs::remove_file(station.run.join(EVENTS)).unwrap();
        station.ended(node, EXITED_1);
        let e = station.crash_event();
        assert_eq!(e["taken"], true);
        assert!(e.get("reason").is_none(), "{e}");
    }

    #[test]
    fn a_reason_stays_with_its_node_and_none_after_it() {
        // A handover whose new Node does not take over: its reason, the handover's failure as before.
        let mut station = station("takewhy-generations", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        station.said(Slot::Next, ready("0.2.0"));
        station.said(Slot::Current, serving("admin", 6002));
        station.ended(old, EXITED_0);
        station.pass(s(90));
        assert_eq!(station.os.killed, [new]);
        station.ended(new, EXITED_1);
        let events = station.events();
        assert_eq!(events.iter().map(|e| e["kind"].as_str().unwrap()).collect::<Vec<_>>(), ["handoff_failed", "node_crashed"]);
        assert_eq!((events[1]["pid"].as_u64(), events[1]["reason"].as_str()), (Some(new as u64), Some("take_timeout_missing_mcp")));
        assert_eq!(events[0]["reason"].as_str(), Some("the new station did not take over: not within 90 s"), "unchanged");
        // The one started in its place, and the one it hands over to, carry none of it.
        station.pass(s(10));
        let again = station.last();
        station.up(Slot::Current, "0.1.0", 7000);
        station.start_next();
        let next = station.last();
        station.said(Slot::Next, ready("0.2.0"));
        station.serves(Slot::Current, 8000);
        station.ended(again, EXITED_0);
        assert_eq!(station.serving(), next);
        assert!(station.current.as_ref().unwrap().taken);
        station.pass(s(5));
        std::fs::remove_file(station.run.join(EVENTS)).unwrap();
        station.ended(next, EXITED_1);
        let e = station.crash_event();
        assert_eq!(e["pid"].as_u64(), Some(next as u64));
        assert!(e.get("reason").is_none(), "{e}");
    }

    #[test]
    fn a_node_serving_all_while_the_one_before_is_not_gone_says_so_and_keeps_it_when_abandoned() {
        let mut station = station("takewhy-oldthere", false);
        // The one before slower to go than the new one's limit to take over.
        station.times.exit = s(120);
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        station.said(Slot::Next, ready("0.2.0"));
        station.serves(Slot::Current, 6000);
        assert_eq!(station.serving(), new);
        assert!(station.current.as_ref().unwrap().serves_all() && station.retiring.is_some());
        station.pass(s(90));
        assert_eq!(station.os.killed, [new]);
        // Its end never seen: let go after the kill's grace, recorded with what it was given up for.
        station.pass(s(10));
        let e = station.events().into_iter().find(|e| e["kind"] == "node_crashed").unwrap();
        assert_eq!((e["pid"].as_u64(), e["how"].as_str(), e["reason"].as_str()), (Some(new as u64), Some("did not exit after SIGKILL"), Some("take_timeout_old_not_gone")));
        // Ending late, as no Node of the launcher's any more: nothing more.
        let count = station.events().len();
        station.ended(new, EXITED_1);
        assert_eq!(station.events().len(), count);
    }

    #[test]
    fn a_pion_killed_as_not_ready_that_says_ready_late_and_does_not_take_over_has_no_reason() {
        // Its kill's grace longer than the time to take over its late ready gives it: that time runs out first.
        for (case, serves) in [("none", false), ("all", true)] {
            let mut station = pion_station(&format!("takewhy-startup-{case}"), "0.1.0", false);
            station.times.kill_grace = s(120);
            let stuck = station.last();
            station.pass(s(60));
            assert_eq!(station.os.killed, [stuck], "{case}");
            assert!(station.current.as_ref().unwrap().startup_timed_out);
            // Ready after all, and (with every entrance served and no Node before it) taken over but for its kill.
            station.said(Slot::Current, ready("0.1.0"));
            if serves {
                station.serves(Slot::Current, 5000);
                assert!(station.current.as_ref().unwrap().serves_all() && station.retiring.is_none());
            }
            assert!(!station.current.as_ref().unwrap().taken);
            station.pass(s(90));
            // Its time to take over passed as before (ended again), with no reason of taking over kept.
            assert_eq!(station.os.killed, [stuck, stuck], "{case}");
            assert_eq!(station.current.as_ref().unwrap().take_failure, None, "{case}");
            station.ended(stuck, KILLED);
            let e = station.crash_event();
            assert_eq!((e["pid"].as_u64(), e["how"].as_str(), e["taken"].as_bool()), (Some(stuck as u64), Some(KILLED), Some(false)), "{case}");
            assert!(e.get("reason").is_none(), "{case}: {e}");
            // Counted towards G6 as the startup ready timeout it was.
            assert_eq!(station.pion_breaker.crashes.iter().map(|c| c.how.as_str()).collect::<Vec<_>>(), ["startup ready timeout"], "{case}");
        }
    }

    #[test]
    fn the_front_killed_as_hung_and_gone_are_recorded() {
        let mut station = station("eventsfront", false);
        station.os.front = true;
        station.up(Slot::Current, "0.1.0", 5000);
        std::fs::write(station.run.join("health.json"), health()).unwrap();
        station.tick();
        for n in 1..=3 {
            station.pass(s(30));
            station.front_probed(n, false);
        }
        assert_eq!(station.os.front_killed, 1);
        station.os.front = false;
        station.front_gone();
        let events = station.events();
        let kinds: Vec<_> = events.iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["front_hung_killed", "front_gone"]);
        assert_eq!((events[0]["level"].as_str(), events[0]["misses"].as_u64(), events[0]["probeMs"].as_u64(), events[0]["openFds"].as_u64()), (Some("error"), Some(3), Some(30_000), Some(812)));
        assert_eq!((events[1]["level"].as_str(), events[1]["retries"].as_u64(), events[1]["front"].as_str()), (Some("warn"), Some(0), Some("ok")));
    }

    #[test]
    fn a_node_ended_by_the_os_shutting_down_is_no_crash() {
        let mut station = station("shutdowncurrent", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let next = station.last();
        station.told(old);
        station.ended_on_shutdown(old, "exited with 1073807364");
        assert_eq!(station.told(next), ["stop"], "the one starting beside is stopped");
        assert!(station.told(old).is_empty(), "the one ended is not told");
        assert_eq!(station.restart_at, None);
        assert_eq!(station.finished(), None);
        station.ended(next, EXITED_0);
        assert_eq!(station.finished(), Some(0));
        station.pass(s(10));
        assert_eq!(station.last(), next, "none started again");
        assert!(station.events().is_empty(), "nothing recorded: {:?}", station.events());
    }

    #[test]
    fn a_node_starting_beside_ended_by_the_os_shutting_down_is_no_failed_handover() {
        let mut station = station("shutdownnext", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let next = station.last();
        station.told(old);
        station.ended_on_shutdown(next, "exited with -1073741205");
        assert_eq!(station.told(old), ["stop"]);
        assert!(station.told(next).is_empty());
        assert_eq!(station.restart_at, None);
        assert_eq!(station.file("handoff-failed"), None);
        assert!(station.events().is_empty(), "nothing recorded: {:?}", station.events());
        station.ended(old, EXITED_0);
        assert_eq!(station.finished(), Some(0));
    }

    #[test]
    fn a_handover_given_up_and_an_old_node_killed_are_recorded() {
        let mut station = station("eventshandover", false);
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        station.pass(s(60));
        let e = station.events().pop().unwrap();
        assert_eq!((e["kind"].as_str(), e["level"].as_str()), (Some("handoff_failed"), Some("warn")));
        assert_eq!(e["reason"].as_str(), Some(format!("the new station (pid {}) was not ready within 60 s", old + 1).as_str()));
        assert!(e.get("rssBytes").is_none());
        station.ended(old + 1, KILLED);
        assert_eq!(station.events().len(), 1, "a Node given up is no crash");
        // A handover whose old Node does not go.
        station.start_next();
        station.said(Slot::Next, ready("0.2.0"));
        station.pass(s(30));
        assert_eq!(station.os.killed, [old + 1, old]);
        let e = station.events().pop().unwrap();
        assert_eq!((e["kind"].as_str(), e["level"].as_str(), e["pid"].as_u64(), e["version"].as_str(), e["exitTimeoutMs"].as_u64()), (Some("retiring_killed"), Some("warn"), Some(old as u64), Some("0.1.0"), Some(30_000)));
        // A reason is cut to its most, on a character's boundary.
        station.handoff_failed(&"é".repeat(200));
        let reason = station.events().pop().unwrap()["reason"].as_str().unwrap().to_string();
        assert_eq!(reason.len(), REASON_MOST);
    }

    #[test]
    fn only_the_newest_events_are_kept() {
        let station = station("eventskept", false);
        std::fs::write(station.run.join(EVENTS), "not json at all\n\n").unwrap();
        for n in 0..(EVENTS_KEPT + 7) {
            station.handoff_failed(&format!("try {n}"));
        }
        let events = station.events();
        assert_eq!(events.len(), EVENTS_KEPT);
        assert_eq!(events[0]["reason"].as_str(), Some("try 7"));
        assert_eq!(events[EVENTS_KEPT - 1]["reason"].as_str(), Some(format!("try {}", EVENTS_KEPT + 6).as_str()));
    }

    #[test]
    fn switching_front_on_handover_clears_inflight_probe_and_misses() {
        let mut station = station("frontswitchprobe", false);
        station.os.front = true;
        station.up(Slot::Current, "0.1.0", 5000);
        station.tick();
        // Two misses, then a 3rd probe in flight against the old front.
        station.pass(s(30));
        station.front_probed(1, false);
        station.pass(s(30));
        station.front_probed(2, false);
        station.pass(s(30));
        assert_eq!(station.os.probed, [1, 2, 3]);
        assert_eq!(station.front_misses, 2);
        assert!(station.probing.is_some());
        // Handover switches the front: probe state resets so late failure of probe 3 never kills the new front.
        station.os.front_switch = FrontSwitch::Started;
        station.start_next();
        assert_eq!(station.os.front_switches, 1);
        assert_eq!(station.front_misses, 0);
        assert!(station.probing.is_none());
        station.front_probed(3, false);
        assert_eq!(station.os.front_killed, 0);
        assert_eq!(station.front_misses, 0);
    }

    #[test]
    fn stopping_or_renewing_launcher_does_not_switch_front_early() {
        // Stopping: start_next returns early without touching front.
        let mut stopping = station("frontswitchstop", false);
        stopping.os.front = true;
        stopping.up(Slot::Current, "0.1.0", 5000);
        stopping.stop();
        stopping.os.front_switch = FrontSwitch::Started;
        stopping.start_next();
        assert_eq!(stopping.os.front_switches, 0);

        // Renewing: renew takes over before switch_front_if_needed so the new launcher handles Front::current once.
        let mut renewing = station("frontswitchrenew", false);
        renewing.os.front = true;
        renewing.up(Slot::Current, "0.1.0", 5000);
        renewing.os.takes_place = true;
        renewing.os.front_switch = FrontSwitch::Started;
        renewing.start_next();
        assert!(renewing.renewed());
        assert_eq!(renewing.os.front_switches, 0);
    }

    #[test]
    fn failed_front_switch_from_existing_front_triggers_front_gone_and_retry() {
        let mut station = station("frontswitchfail", false);
        station.os.front = true;
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.os.front_switch = FrontSwitch::Failed;
        station.start_next();
        assert_eq!(station.os.front_switches, 1);
        let direct = station.last();
        assert_ne!(direct, old);
        assert!(station.front_retry_at.is_some(), "retry must be scheduled");
        let events = station.events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["kind"].as_str(), Some("front_gone"));
        // Finishing the handover must not trigger a second redundant handover.
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(old, EXITED_0);
        station.serves(Slot::Current, 6000);
        station.tick();
        assert_eq!(station.last(), direct, "no redundant second handover");
    }

    #[test]
    fn failed_front_switch_retries_direct_bind_handover_when_first_next_crashes_before_ready() {
        let mut station = station("frontswitchretry", false);
        station.os.front = true;
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.os.front_switch = FrontSwitch::Failed;
        station.start_next();
        let direct1 = station.last();
        assert_ne!(direct1, old);
        // Direct-binding Next #1 exits before ready: old Current is still tied to the dead front, so after backoff
        // a second direct-binding Next #2 must start automatically.
        station.ended(direct1, EXITED_1);
        station.pass(s(1) - MS);
        assert_eq!(station.last(), direct1, "still waiting backoff");
        station.pass(MS);
        let direct2 = station.last();
        assert_eq!(direct2, direct1 + 1, "second direct-binding handover started after backoff");
        // Once Next #2 takes over, no third handover is triggered.
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(old, EXITED_0);
        station.serves(Slot::Current, 6000);
        station.pass(s(10));
        assert_eq!(station.last(), direct2, "no redundant handover after direct2 took over");
    }

    #[test]
    fn failed_front_switch_with_spawn_error_backs_off_and_ended_for_direct_bind_skips_front_retry() {
        // 1. Failed front switch + immediate spawn Err: must back off via front_gone_at instead of spinning spawn().
        let mut station_err = station("frontswitchspawnerr", false);
        station_err.os.front = true;
        station_err.up(Slot::Current, "0.1.0", 5000);
        let spawns_before = station_err.os.spawn_attempts;
        station_err.os.front_switch = FrontSwitch::Failed;
        station_err.os.fail_spawns = 1;
        station_err.start_next();
        assert_eq!(station_err.os.spawn_attempts, spawns_before + 1, "must not synchronously spin-retry spawn");
        assert!(station_err.front_gone_at.is_some(), "backoff must be scheduled on spawn Err");
        station_err.tick();
        assert_eq!(station_err.os.spawn_attempts, spawns_before + 1, "tick before backoff must not spin");
        station_err.pass(s(1) - MS);
        assert_eq!(station_err.os.spawn_attempts, spawns_before + 1, "still within backoff");
        station_err.pass(MS);
        assert_eq!(station_err.os.spawn_attempts, spawns_before + 2, "retried once after backoff");

        // 2. EndedForDirectBind (intentional config rollback on Pion-only install): must NOT schedule front_retry.
        let mut station_direct = station("frontendeddirect", false);
        station_direct.os.front = true;
        let old = station_direct.last();
        station_direct.up(Slot::Current, "0.1.0", 5000);
        station_direct.os.front_switch = FrontSwitch::EndedForDirectBind;
        station_direct.start_next();
        assert!(station_direct.front_retry_at.is_none(), "EndedForDirectBind must not schedule front_retry");
        let direct1 = station_direct.last();
        assert_ne!(direct1, old);
        // If direct1 exits before ready, direct-bind handover still retries after backoff without scheduling front_retry.
        station_direct.ended(direct1, EXITED_1);
        station_direct.pass(s(1));
        assert_eq!(station_direct.last(), direct1 + 1);
        assert!(station_direct.front_retry_at.is_none());
    }

    #[test]
    fn front_dying_during_linked_next_handover_still_triggers_direct_bind_recovery() {
        let mut station = station("frontdiesmidhandover", false);
        station.os.front = true;
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        // Start handover while front is still alive: Next is linked to that front (`linked_front == true`).
        station.start_next();
        let linked_next = station.last();
        assert_ne!(linked_next, old);
        // Front dies before Next becomes ready.
        station.os.front = false;
        station.front_gone();
        // Linked Next becomes ready and old retires: because Next was linked to the dead front, `front_gone` MUST
        // remain set so tick() immediately hands over to a direct-binding Node.
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(old, EXITED_0);
        station.serves(Slot::Current, 6000);
        station.tick();
        let direct = station.last();
        assert_eq!(direct, linked_next + 1, "must hand over to a direct-binding Node");
        // Once the direct-binding Node takes over, `front_gone` clears and no further handover happens.
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(linked_next, EXITED_0);
        station.serves(Slot::Current, 7000);
        station.pass(s(10));
        assert_eq!(station.last(), direct);
    }

    #[test]
    fn resume_with_ended_front_retries_direct_bind_with_independent_backoff_step() {
        let mut station = station("resumefrontended", false);
        station.current = None;
        let told = Rc::new(RefCell::new(vec![]));
        station.os.told.push((50, told.clone()));
        station.os.front = false;
        station.adopt(FakeNode { pid: 50, told }, "0.1.0".into(), vec![("admin".into(), 5002), ("mcp".into(), 5001)], true);
        station.mark_front_gone_from_resume();
        station.start_next_after_resume();
        let direct1 = station.last();
        assert_eq!(station.backoff_step, 0);
        // First direct-binding Next exits before ready: retries after independent front_gone_step backoff without
        // inflating Node crash `backoff_step`.
        station.ended(direct1, EXITED_1);
        assert_eq!(station.backoff_step, 0, "front_gone backoff must not inflate Node crash backoff_step");
        assert_eq!(station.front_gone_step, 1);
        station.pass(s(1) - MS);
        assert_eq!(station.last(), direct1);
        station.pass(MS);
        let direct2 = station.last();
        assert_eq!(direct2, direct1 + 1);
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(50, EXITED_0);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.front_gone_step, 0);
        station.pass(s(10));
        assert_eq!(station.last(), direct2);
    }

    #[test]
    fn start_reconciles_stale_front_before_spawning_after_crash() {
        // 1. Stale front replaced cleanly (`FrontSwitch::Started`): new Node links to new front and probe timer resets.
        let mut s_ok = station("reconcileok", false);
        s_ok.os.front = true;
        let first = s_ok.last();
        s_ok.up(Slot::Current, "0.1.0", 5000);
        s_ok.os.reconcile_front = FrontSwitch::Started;
        s_ok.ended(first, EXITED_1);
        s_ok.pass(s(1));
        assert_eq!(s_ok.os.front_switches, 1);
        assert!(s_ok.os.front);
        assert!(s_ok.current.as_ref().unwrap().linked_front);
        assert!(s_ok.front_probe_at.is_some());
        assert!(s_ok.front_retry_at.is_none());

        // 2. Stale front cannot transition yet (`FrontSwitch::Failed`, e.g. Pion probe timeout/cooldown):
        //    spawns direct-binding Node AND schedules `front_retry` so Pion is retried after cooldown.
        let mut s_fail = station("reconcilefail", false);
        s_fail.os.front = true;
        let first_f = s_fail.last();
        s_fail.up(Slot::Current, "0.1.0", 5000);
        s_fail.os.reconcile_front = FrontSwitch::Failed;
        s_fail.ended(first_f, EXITED_1);
        s_fail.pass(s(1));
        let direct = s_fail.last();
        assert_ne!(direct, first_f);
        assert!(!s_fail.os.front);
        assert!(!s_fail.current.as_ref().unwrap().linked_front);
        assert!(s_fail.front_probe_at.is_none());
        assert!(s_fail.front_retry_at.is_some(), "retry must be scheduled after retryable reconcile failure");
        s_fail.up(Slot::Current, "0.1.0", 6000);
        // After `front_retry` (300s), front starts again and hands over to a front-linked Node.
        s_fail.pass(s(300));
        assert_eq!(s_fail.os.started_fronts, 1);
        assert_eq!(s_fail.last(), direct + 1);

        // 3. Stale front has no usable binary (`FrontSwitch::EndedForDirectBind`): spawns direct-binding Node, no retry.
        let mut s_direct = station("reconciledirect", false);
        s_direct.os.front = true;
        let first_d = s_direct.last();
        s_direct.up(Slot::Current, "0.1.0", 5000);
        s_direct.os.reconcile_front = FrontSwitch::EndedForDirectBind;
        s_direct.ended(first_d, EXITED_1);
        s_direct.pass(s(1));
        assert!(!s_direct.os.front);
        assert!(!s_direct.current.as_ref().unwrap().linked_front);
        assert!(s_direct.front_probe_at.is_none());
        assert!(s_direct.front_retry_at.is_none(), "EndedForDirectBind must not schedule front_retry");
    }

    #[test]
    fn renew_ending_front_before_declining_takeover_retries_direct_bind_when_next_fails() {
        let mut station = station("renewendsfront", false);
        station.os.front = true;
        let old = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        // Simulate `renew()` ending the out-of-release front via `end_front_not_in_release()`, then declining takeover
        // (e.g. target launcher `handoff-version < TAKES_OVER`), leaving `switch_front_if_needed()` returning NoChange.
        station.os.renew_ends_front = true;
        station.os.takes_place = false;
        station.start_next();
        assert!(!station.os.front, "renew ended the old front");
        assert!(station.front_gone, "losing the front during declined renew must mark front_gone");
        assert!(station.front_retry_at.is_none(), "no front binary in release means no front_retry");
        let direct1 = station.last();
        assert_ne!(direct1, old);
        assert!(!station.next.as_ref().unwrap().0.linked_front);
        // First replacement Node exits before ready: launcher must automatically retry direct-bind after backoff with
        // no second SIGUSR2 needed.
        station.ended(direct1, EXITED_1);
        station.pass(s(1) - MS);
        assert_eq!(station.last(), direct1, "still waiting front_gone backoff");
        station.pass(MS);
        let direct2 = station.last();
        assert_eq!(direct2, direct1 + 1, "second direct-binding handover started automatically after backoff");
        assert!(!station.next.as_ref().unwrap().0.linked_front);
        // Once direct2 takes over, `front_gone` clears and no further handover happens.
        station.said(Slot::Next, ready("0.2.0"));
        station.ended(old, EXITED_0);
        station.serves(Slot::Current, 6000);
        assert!(!station.front_gone);
        station.pass(s(10));
        assert_eq!(station.last(), direct2);
    }

    #[test]
    fn unkillable_retiring_node_is_abandoned_after_kill_grace_and_new_node_takes_over() {
        // 2026-11-29: the Node handing over stuck in the kernel (`D`), SIGKILL or not; the new one, healthy, was never let
        // take over and was ended every 90 s, and then the launcher never exited.
        let mut station = station("unkillableretiring", false);
        station.os.hung_diag.insert("procState".into(), "D".into());
        station.os.hung_diag.insert("wchan".into(), "io_schedule".into());
        let old = station.last();
        station.up(Slot::Current, "0.1.11902", 5000);
        station.start_next();
        let new = station.last();
        station.said(Slot::Next, ready("0.1.12183"));
        assert_eq!(station.told(old), ["handover"]);
        station.serves(Slot::Current, 6000);
        assert_eq!(station.station_json()["version"], "0.1.11902", "not taken over while the old one is there");
        station.pass(s(30));
        assert_eq!(station.os.killed, [old]);
        assert_eq!(station.events().pop().unwrap()["kind"], "retiring_killed");
        assert!(!station.current.as_ref().unwrap().taken);
        // Its end not seen within kill_grace: let go, and the new one takes over at once.
        station.pass(s(10) - MS);
        assert!(station.retiring.is_some());
        assert_eq!(station.next_due(), Some(station.os.now + MS), "woken for it");
        station.pass(MS);
        assert!(station.retiring.is_none());
        let e = station.events().pop().unwrap();
        assert_eq!((e["kind"].as_str(), e["level"].as_str(), e["pid"].as_u64(), e["version"].as_str(), e["exitTimeoutMs"].as_u64()), (Some("retiring_abandoned"), Some("warn"), Some(old as u64), Some("0.1.11902"), Some(30_000)));
        assert_eq!((e["procState"].as_str(), e["wchan"].as_str()), (Some("D"), Some("io_schedule")));
        assert_eq!(station.serving(), new);
        assert!(station.current.as_ref().unwrap().taken);
        assert_eq!(station.station_json()["version"], "0.1.12183");
        // Never ended for not taking over.
        station.pass(s(90));
        station.pass(s(90));
        assert_eq!(station.os.killed, [old]);
        assert!(station.file("handoff-failed").is_none());
        assert_eq!(station.serving(), new);
        // Its end seen late is no Node's.
        station.ended(old, KILLED);
        assert_eq!(station.serving(), new);
        assert!(station.restart_at.is_none() && station.stopping.is_none());
        assert_eq!(station.events().len(), 2, "no crash");
        // A later handover works.
        station.start_next();
        let again = station.last();
        assert_ne!(again, new);
        station.said(Slot::Next, ready("0.1.12200"));
        assert_eq!(station.told(new), ["handover"]);
        station.ended(new, EXITED_0);
        station.serves(Slot::Current, 7000);
        assert_eq!(station.station_json()["version"], "0.1.12200");
    }

    #[test]
    fn unkillable_next_node_is_abandoned_after_kill_grace() {
        let mut station = station("unkillablenext", false);
        let old = station.last();
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 5000);
        station.start_next();
        let new = station.last();
        station.pass(s(60));
        assert_eq!(station.os.killed, [new]);
        assert!(station.file("handoff-failed").unwrap().contains("not ready"));
        // Still there: the handover is under way, the one serving not held to its word.
        station.start_next();
        assert_eq!(station.last(), new);
        assert!(station.heartbeat_by().is_none());
        station.pass(s(10) - MS);
        assert!(station.next.is_some());
        assert_eq!(station.next_due(), Some(station.os.now + MS), "woken for it");
        station.pass(MS);
        assert!(station.next.is_none());
        assert_eq!(station.serving(), old);
        assert!(station.restart_at.is_none());
        assert!(station.heartbeat_by().is_some(), "held to its word again");
        // Its end seen late is no Node's, and no failed handover again.
        std::fs::remove_file(station.run.join("handoff-failed")).unwrap();
        station.ended(new, KILLED);
        assert!(station.file("handoff-failed").is_none());
        assert_eq!(station.serving(), old);
        // Another handover starts at once.
        station.said(Slot::Current, heartbeat());
        station.start_next();
        let again = station.last();
        assert_ne!(again, new);
        station.said(Slot::Next, ready("0.2.0"));
        assert_eq!(station.told(old), ["handover"]);
        assert_eq!(station.serving(), again);
        assert_eq!(station.os.killed, [new]);
    }

    #[test]
    fn unkillable_hung_current_node_is_abandoned_and_replaced() {
        let mut station = station("unkillablehung", false);
        let node = station.last();
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 5000);
        station.pass(s(90));
        assert_eq!(station.os.killed, [node]);
        station.pass(s(10) - MS);
        assert_eq!(station.serving(), node);
        assert_eq!(station.next_due(), Some(station.os.now + MS), "woken for it");
        station.pass(MS);
        assert!(station.current.is_none());
        let kinds: Vec<String> = station.events().iter().map(|e| e["kind"].as_str().unwrap().to_string()).collect();
        assert_eq!(kinds, ["node_hung_killed"], "recorded once, as hung");
        assert_eq!(routes(&mut station).last(), Some(&to("mcp", None)), "its entrances wait for the next one");
        // Started again after the first backoff, as after a crash of one that served.
        station.pass(s(1));
        let again = station.last();
        assert_ne!(again, node);
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 6000);
        assert_eq!(station.serving(), again);
        // Its end seen late is no Node's.
        station.ended(node, KILLED);
        assert_eq!(station.serving(), again);
        assert_eq!(station.events().len(), 1);
        assert_eq!(station.os.killed, [node]);
        assert!(station.stopping.is_none());
    }

    #[test]
    fn unkillable_node_during_stop_is_abandoned_so_launcher_exits() {
        let mut stopping = station("unkillablestop", false);
        let node = stopping.last();
        stopping.up(Slot::Current, "0.1.0", 5000);
        stopping.stop();
        stopping.pass(s(30));
        assert_eq!(stopping.os.killed, [node]);
        assert_eq!(stopping.finished(), None);
        stopping.pass(s(10) - MS);
        assert_eq!(stopping.finished(), None);
        assert_eq!(stopping.next_due(), Some(stopping.os.now + MS), "woken for it");
        stopping.pass(MS);
        assert!(!stopping.running());
        assert_eq!(stopping.finished(), Some(0));
        stopping.ended(node, KILLED);
        assert_eq!(stopping.finished(), Some(0));
        assert_eq!(stopping.os.killed, [node], "killed once");

        // A stop during a handover whose old Node was killed already: each killed once, all let go.
        let mut handing = station("unkillablestophandover", false);
        let old = handing.last();
        handing.up(Slot::Current, "0.1.0", 5000);
        handing.start_next();
        let new = handing.last();
        handing.said(Slot::Next, ready("0.2.0"));
        handing.pass(s(20));
        handing.stop();
        handing.pass(s(10));
        assert_eq!(handing.os.killed, [old]);
        handing.pass(s(20));
        assert_eq!(handing.os.killed, [old, new]);
        assert_eq!(handing.finished(), None);
        handing.pass(s(10));
        assert_eq!(handing.finished(), Some(0));
        assert_eq!(handing.os.killed, [old, new]);

        // One let go that never took over is a start that failed: the last of START_FAILURES, the launcher exits with 1.
        let mut giving_up = station("unkillablegiveup", false);
        giving_up.failures = START_FAILURES - 1;
        giving_up.said(Slot::Current, ready("0.1.0"));
        giving_up.pass(s(90));
        assert_eq!(giving_up.os.killed, [giving_up.last()]);
        giving_up.pass(s(10));
        assert!(!giving_up.running());
        assert_eq!(giving_up.finished(), Some(1));
    }

    #[test]
    fn g6_pion_two_crashes_do_not_trip_and_third_within_5m_trips_to_cold_start_node_preserving_front() {
        let mut st = pion_station("g6-trip", "0.1.0", true);
        let p1 = st.last();
        assert_eq!(st.os.spawned_engines, [(p1, "Pion")]);
        st.up(Slot::Current, "0.1.0", 5000);

        // Crash #1 at t = 0s (non-zero exit 1) -> restarts Pion, breaker NOT tripped.
        st.ended(p1, EXITED_1);
        assert!(data::read_engine_circuit_breaker(&st.run).is_none());
        assert!(!st.os.breaker_tripped);
        st.pass(s(1));
        let p2 = st.last();
        assert_eq!(st.os.spawned_engines.last(), Some(&(p2, "Pion")));
        st.up(Slot::Current, "0.1.0", 5000);

        // Crash #2 at t = 60s (worker stall exit 70) -> restarts Pion, breaker STILL NOT tripped.
        st.pass(s(59));
        st.ended(p2, EXITED_70);
        assert!(data::read_engine_circuit_breaker(&st.run).is_none());
        assert!(!st.os.breaker_tripped);
        st.pass(s(2));
        let p3 = st.last();
        assert_eq!(st.os.spawned_engines.last(), Some(&(p3, "Pion")));
        st.said(Slot::Current, heartbeat());
        st.up(Slot::Current, "0.1.0", 5000);

        // Crash #3 at t = 152s (watchdog heartbeat SIGKILL) -> TRIPS breaker & immediately cold-starts Node!
        st.pass(s(90));
        assert_eq!(st.os.killed, [p3]);
        st.ended(p3, KILLED);

        let fallback = st.last();
        assert_ne!(fallback, p3);
        assert_eq!(st.os.spawned_engines.last(), Some(&(fallback, "Node")));
        assert!(st.os.breaker_tripped);
        assert!(st.current.as_ref().is_some_and(|n| !n.is_pion && n.process.pid == fallback));
        assert!(st.stopping.is_none());

        // Front must NOT be killed or restarted during fallback (zero disconnect).
        assert!(st.os.has_front());
        assert_eq!(st.os.front_killed, 0);
        assert_eq!(st.os.restarted_fronts, 0);

        // Persisted structured breaker record on disk.
        let rec = data::read_engine_circuit_breaker(&st.run).expect("engine-circuit-breaker.json written");
        assert_eq!(rec.fallback_engine, "node");
        assert_eq!(rec.pion_version, "0.1.0");
        assert_eq!(rec.pion_stamp.as_deref(), Some("stamp-1"));
        assert_eq!(rec.crashes.len(), PION_BREAKER_THRESHOLD);
        assert_eq!(rec.crashes[0].how, EXITED_1);
        assert_eq!(rec.crashes[1].how, EXITED_70);
        assert_eq!(rec.crashes[2].how, "heartbeat timeout (SIGKILL)");
        assert!(rec.reason.contains("3 times within 300s"));

        // Event recorded in launcher-events.jsonl.
        let events = st.events();
        assert!(events.iter().any(|e| e["kind"] == "engine_circuit_breaker_tripped"));

        // Hysteresis: even after 10 minutes + SIGUSR2 handover, stays on Node while pion 0.1.0 has not upgraded.
        st.up(Slot::Current, "0.1.0", 5000);
        st.pass(s(600));
        st.start_next();
        let next_pid = st.last();
        assert_eq!(st.os.spawned_engines.last(), Some(&(next_pid, "Node")));
    }

    #[test]
    fn g6_pion_sliding_window_expires_old_crashes_after_5m() {
        let mut st = pion_station("g6-window", "0.1.0", true);
        let p1 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);

        // Crash #1 at t = 0s.
        st.ended(p1, EXITED_1);
        st.pass(s(1));
        let p2 = st.last();
        assert_eq!(st.os.spawned_engines.last(), Some(&(p2, "Pion")));
        st.up(Slot::Current, "0.1.0", 5000);

        // Crash #2 at t = 120s.
        st.pass(s(119));
        st.ended(p2, EXITED_70);
        st.pass(s(1));
        let p3 = st.last();
        assert_eq!(st.os.spawned_engines.last(), Some(&(p3, "Pion")));
        st.up(Slot::Current, "0.1.0", 5000);

        // Crash #3 at t = 310s -> t=0s slid out of 300s window, so only 2 crashes in window -> NO trip!
        st.pass(s(189));
        st.ended(p3, EXITED_1);
        assert!(!st.os.breaker_tripped, "t=0 crash must have slid out of 5m window at t=310s");
        assert!(data::read_engine_circuit_breaker(&st.run).is_none());
        st.pass(s(1));
        let p4 = st.last();
        assert_eq!(st.os.spawned_engines.last(), Some(&(p4, "Pion")));
        st.up(Slot::Current, "0.1.0", 5000);

        // Crash #4 at t = 350s -> 3 crashes at [120s, 310s, 350s] all within 300s -> TRIPS now!
        st.pass(s(39));
        st.ended(p4, EXITED_1);
        assert!(st.os.breaker_tripped);
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
    }

    #[test]
    fn g6_pion_clean_exit_sigusr2_handover_upgrade_and_startup_timeout() {
        let mut st = pion_station("g6-exclusions", "0.1.0", true);
        let mut cur = st.last();
        st.up(Slot::Current, "0.1.0", 5000);

        // 1. Clean exit(0) 5 times in a row must NEVER count as crashes.
        for _ in 0..5 {
            st.ended(cur, EXITED_0);
            assert!(!st.os.breaker_tripped, "exit 0 must never trip G6 breaker");
            st.pass(s(4));
            cur = st.last();
            assert_eq!(st.os.spawned_engines.last(), Some(&(cur, "Pion")));
            st.up(Slot::Current, "0.1.0", 5000);
        }

        // 2. SIGUSR2 handover / upgrade exits (Slot::Retiring) 5 times must NEVER count as crashes.
        for i in 0..5 {
            st.start_next();
            let next = st.last();
            assert_eq!(st.os.spawned_engines.last(), Some(&(next, "Pion")));
            st.said(Slot::Next, ready(&format!("0.1.{}", i + 1)));
            // Even if retiring process is killed or exits non-zero during handover, it is Retiring, not a crash.
            st.ended(cur, if i % 2 == 0 { EXITED_0 } else { KILLED });
            st.serves(Slot::Current, 5000);
            cur = next;
            assert!(!st.os.breaker_tripped, "SIGUSR2 handover must never trip G6 breaker");
        }

        // 3. Process staying alive with heartbeats (external cloud/network jitter) never trips breaker.
        st.said(Slot::Current, heartbeat());
        for _ in 0..10 {
            st.pass(s(30));
            st.said(Slot::Current, heartbeat());
        }
        assert!(!st.os.breaker_tripped);
        assert!(data::read_engine_circuit_breaker(&st.run).is_none());

        // 4. Startup ready timeout 3 times within 5m MUST trip breaker and cold-start Node.
        // Force a clean restart into a Pion that never says ready.
        st.ended(cur, EXITED_0);
        st.pass(s(1));
        for attempt in 0..PION_BREAKER_THRESHOLD {
            let stuck = st.last();
            assert_eq!(st.os.spawned_engines.last(), Some(&(stuck, "Pion")));
            st.pass(s(60));
            assert!(st.os.killed.contains(&stuck), "startup-hung Pion must be killed after Times::ready");
            st.ended(stuck, KILLED);
            if attempt + 1 < PION_BREAKER_THRESHOLD {
                assert!(!st.os.breaker_tripped);
                st.pass(s(4));
            }
        }
        assert!(st.os.breaker_tripped, "3 startup timeouts within 5m must trip G6 breaker");
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
        let rec = data::read_engine_circuit_breaker(&st.run).unwrap();
        assert_eq!(rec.crashes.len(), 3);
        assert!(rec.crashes.iter().all(|c| c.how == "startup ready timeout"));
    }

    #[test]
    fn g6_pion_persisted_hysteresis_survives_restart_and_auto_resets_on_upgrade_or_manual_clear() {
        let data_dir = std::env::temp_dir().join(format!("launcher-lifecycle-g6-restart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data_dir);

        // Session 1: trip breaker on Pion 0.1.0 (stamp-1).
        {
            let mut st1 = pion_station_in(data_dir.clone(), "0.1.0", Some("stamp-1"), true, true);
            for attempt in 0..PION_BREAKER_THRESHOLD {
                let pid = st1.last();
                st1.ended(pid, EXITED_1);
                if attempt + 1 < PION_BREAKER_THRESHOLD {
                    st1.pass(s(4));
                }
            }
            assert!(st1.os.breaker_tripped);
            assert_eq!(st1.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
            assert!(data::read_engine_circuit_breaker(&st1.run).is_some());
        }

        // Session 2 (launcher restart): same Pion 0.1.0 (stamp-1) -> stays on Node (persisted hysteresis).
        {
            let mut st2 = pion_station_in(data_dir.clone(), "0.1.0", Some("stamp-1"), true, true);
            assert!(st2.os.breaker_tripped, "restarted launcher must load persisted breaker");
            assert_eq!(st2.os.spawned_engines, [(101, "Node")]);

            // In-process upgrade to Pion 0.2.0 + SIGUSR2 handover -> auto-resets breaker and spawns Pion!
            st2.up(Slot::Current, "0.1.0", 5000);
            st2.os.pion_status = data::PionStatus::Pion(data::PionIdentity { version: "0.2.0".into(), stamp: Some("stamp-2".into()) });
            st2.start_next();
            assert!(!st2.os.breaker_tripped, "upgrading pion version must auto-reset breaker");
            assert_eq!(st2.os.spawned_engines.last(), Some(&(102, "Pion")));
            assert!(data::read_engine_circuit_breaker(&st2.run).is_none());
        }

        // Session 3: trip on 0.2.0 (stamp-2), then restart with same 0.2.0 but new stamp-3 -> auto-resets!
        {
            let mut st3 = pion_station_in(data_dir.clone(), "0.2.0", Some("stamp-2"), true, true);
            for attempt in 0..PION_BREAKER_THRESHOLD {
                let pid = st3.last();
                st3.ended(pid, EXITED_70);
                if attempt + 1 < PION_BREAKER_THRESHOLD {
                    st3.pass(s(4));
                }
            }
            assert!(st3.os.breaker_tripped);
        }
        {
            let st4 = pion_station_in(data_dir.clone(), "0.2.0", Some("stamp-3"), true, true);
            assert!(!st4.os.breaker_tripped, "stamp change must auto-reset breaker on restart");
            assert_eq!(st4.os.spawned_engines, [(101, "Pion")]);
            assert!(data::read_engine_circuit_breaker(&st4.run).is_none());
        }

        // Session 4: trip, then manual deletion of engine-circuit-breaker.json -> auto-resets on next handover!
        {
            let mut st5 = pion_station_in(data_dir.clone(), "0.2.0", Some("stamp-3"), true, false);
            for attempt in 0..PION_BREAKER_THRESHOLD {
                let pid = st5.last();
                st5.ended(pid, EXITED_1);
                if attempt + 1 < PION_BREAKER_THRESHOLD {
                    st5.pass(s(4));
                }
            }
            assert!(st5.os.breaker_tripped);
            st5.up(Slot::Current, "0.2.0", 5000);
            assert!(data::clear_engine_circuit_breaker(&st5.run));
            st5.start_next();
            assert!(!st5.os.breaker_tripped, "manual removal of breaker file must reset breaker");
            assert_eq!(st5.os.spawned_engines.last().map(|(_, e)| *e), Some("Pion"));
        }
    }

    #[test]
    fn g6_default_node_engine_has_zero_behavior_change() {
        let mut st = station("g6-node-noop", false);
        for i in 0..START_FAILURES {
            let pid = st.last();
            assert_eq!(st.os.spawned_engines.last(), Some(&(pid, "Node")));
            st.ended(pid, EXITED_1);
            assert!(data::read_engine_circuit_breaker(&st.run).is_none());
            if i + 1 < START_FAILURES {
                st.pass(s(4));
            }
        }
        assert_eq!(st.finished(), Some(1), "default Node engine keeps START_FAILURES=5 behavior");
    }

    #[test]
    fn g6_breaker_waits_for_retiring_pion_before_cold_starting_node() {
        let mut st = pion_station("g6-no-dual-sqlite", "0.1.0", true);
        let p1 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);

        // 2 crashes first so next crash will be #3.
        st.ended(p1, EXITED_1);
        st.pass(s(1));
        let p2 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);
        st.ended(p2, EXITED_1);
        st.pass(s(2));
        let p3 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);

        // Start a handover: p4 becomes Current while p3 is still Retiring.
        st.start_next();
        let p4 = st.last();
        st.said(Slot::Next, ready("0.1.0"));
        assert!(st.retiring.is_some(), "p3 is still retiring");

        // p4 crashes (crash #3) while p3 is still alive in Retiring -> breaker trips,
        // MUST NOT spawn Node until p3 finishes exiting (zero dual SQLite write)!
        let spawns_before = st.os.spawned_engines.len();
        st.ended(p4, EXITED_70);
        assert!(st.os.breaker_tripped);
        assert_eq!(st.os.spawned_engines.len(), spawns_before, "Node must not start while retiring Pion is still alive");
        assert!(st.current.is_none());

        // Once retiring p3 exits, Node cold-starts immediately!
        st.ended(p3, EXITED_0);
        assert_eq!(st.os.spawned_engines.len(), spawns_before + 1);
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
    }

    #[test]
    fn g6_unavailable_pion_status_never_clears_or_resets_tripped_breaker() {
        let data_dir = std::env::temp_dir().join(format!("launcher-lifecycle-g6-unavail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data_dir);

        // Trip breaker on Pion 0.1.0.
        let mut st = pion_station_in(data_dir.clone(), "0.1.0", Some("stamp-1"), true, true);
        for attempt in 0..PION_BREAKER_THRESHOLD {
            let pid = st.last();
            st.ended(pid, EXITED_1);
            if attempt + 1 < PION_BREAKER_THRESHOLD {
                st.pass(s(4));
            }
        }
        assert!(st.os.breaker_tripped);
        assert!(data::read_engine_circuit_breaker(&st.run).is_some());
        st.up(Slot::Current, "0.1.0", 5000);

        // Transient Unavailable (corrupt config.json or failing binary probe) must NOT clear breaker or reset to Pion.
        st.os.pion_status = data::PionStatus::Unavailable;
        st.start_next();
        assert!(st.os.breaker_tripped, "Unavailable must not reset tripped breaker");
        assert!(data::read_engine_circuit_breaker(&st.run).is_some(), "Unavailable must not delete breaker file");
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
        drop(st);

        // Restarting launcher while status is Unavailable must STILL keep persisted breaker open.
        let run = data_dir.join("run");
        let fake = Fake {
            dir: data_dir,
            now: Instant::now(),
            pid: 100,
            told: vec![],
            killed: vec![],
            parent_gone: false,
            routes: vec![],
            renewed: vec![],
            takes_place: false,
            renew_ends_front: false,
            front: true,
            front_starts: vec![],
            started_fronts: 0,
            probed: vec![],
            front_killed: 0,
            restarted_fronts: 0,
            front_switch: FrontSwitch::NoChange,
            front_switches: 0,
            reconcile_front: FrontSwitch::NoChange,
            reconcile_calls: 0,
            fail_spawns: 0,
            spawn_attempts: 0,
            installers: vec![],
            hung_diag: serde_json::Map::new(),
            diagnosed_before_kill: vec![],
            pion_status: data::PionStatus::Unavailable,
            breaker_tripped: false,
            spawned_engines: vec![],
            keep_dir_on_drop: false,
        };
        let times = Times { ready: s(60), exit: s(30), stop: s(30), backoff: s(1), backoff_max: s(4), stable: s(60), parent: s(2), drained: s(300), take: s(90), rollback: s(10), front: s(10), heartbeat: s(90), front_retry: s(300), front_probe: s(30), kill_grace: s(10), mesh_unready: s(90) };
        let mut st2 = Lifecycle::new(fake, times, run, false);
        st2.start();
        assert!(st2.os.breaker_tripped, "restarted launcher under Unavailable must stay tripped");
        assert!(data::read_engine_circuit_breaker(&st2.run).is_some());
        assert_eq!(st2.os.spawned_engines, [(101, "Node")]);
    }

    #[test]
    fn g6_abandoned_pion_blocks_cold_start_node_until_ended() {
        let mut st = pion_station("g6-abandoned-pion", "0.1.0", true);
        let p1 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);
        st.ended(p1, EXITED_1);
        st.pass(s(1));
        let p2 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);
        st.ended(p2, EXITED_70);
        st.pass(s(2));

        // 3rd Pion hangs on heartbeat, is SIGKILLed, and stays unkillable past kill_grace (abandoned).
        let p3 = st.last();
        st.said(Slot::Current, heartbeat());
        st.up(Slot::Current, "0.1.0", 5000);
        st.pass(s(90));
        assert_eq!(st.os.killed, [p3]);
        let spawns_before = st.os.spawned_engines.len();

        // kill_grace expires without ended(p3): breaker trips, p3 recorded in abandoned_pion_pids,
        // and Node MUST NOT cold-start while p3 has not exited within its bounded wait!
        st.pass(s(10));
        assert!(st.os.breaker_tripped);
        assert_eq!(st.abandoned_pion_pids.len(), 1);
        assert_eq!(st.abandoned_pion_pids[0].0, p3);
        assert!(st.current.is_none());
        assert_eq!(st.os.spawned_engines.len(), spawns_before, "Node must wait while abandoned Pion pid is within wait limit");

        // Advancing less than the bounded wait limit (kill_grace = 10s) still waits for p3.
        st.pass(s(5));
        assert_eq!(st.os.spawned_engines.len(), spawns_before);

        // Once p3 exits before the fail-open deadline, Node cold-starts immediately with no fail-open event!
        st.ended(p3, KILLED);
        assert!(st.abandoned_pion_pids.is_empty());
        assert_eq!(st.os.spawned_engines.len(), spawns_before + 1);
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
        assert!(!st.events().iter().any(|e| e["kind"] == "engine_fallback_abandoned_pion_still_alive"));
    }

    #[test]
    fn g6_abandoned_pion_fail_open_after_deadline_starts_node_and_records_event() {
        let mut st = pion_station("g6-abandoned-fail-open", "0.1.0", true);
        let p1 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);
        st.ended(p1, EXITED_1);
        st.pass(s(1));
        let p2 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);
        st.ended(p2, EXITED_70);
        st.pass(s(2));

        // Counterexample A: 3rd Pion hangs on heartbeat, is SIGKILLed, and stays in D-state forever.
        let p3 = st.last();
        st.said(Slot::Current, heartbeat());
        st.up(Slot::Current, "0.1.0", 5000);
        st.pass(s(90));
        assert_eq!(st.os.killed, [p3]);
        let spawns_before = st.os.spawned_engines.len();

        // After kill_grace (10s), p3 is abandoned and breaker trips; wait up to kill_grace (10s) before fail-open.
        st.pass(s(10));
        assert!(st.os.breaker_tripped);
        assert!(st.current.is_none());
        assert_eq!(st.os.spawned_engines.len(), spawns_before);
        assert_eq!(st.next_due(), Some(st.os.now + s(10)), "scheduler must wake at abandoned fail-open deadline");

        // 1ms before deadline: still waiting.
        st.pass(s(10) - MS);
        assert!(st.current.is_none());
        assert_eq!(st.os.spawned_engines.len(), spawns_before);

        // At exact deadline: fail-open drops p3, records event, and cold-starts Node!
        st.pass(MS);
        assert!(st.abandoned_pion_pids.is_empty());
        assert_eq!(st.os.spawned_engines.len(), spawns_before + 1);
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
        let ev = st
            .events()
            .into_iter()
            .find(|e| e["kind"] == "engine_fallback_abandoned_pion_still_alive")
            .expect("fail-open event must be recorded");
        assert_eq!(ev["pids"], json!([p3]));

        // Late ended(p3) after fail-open is a harmless no-op.
        let node_pid = st.serving();
        st.ended(p3, KILLED);
        assert_eq!(st.serving(), node_pid);
    }

    #[test]
    fn g6_stale_abandoned_pion_from_earlier_crash_does_not_block_later_fallback() {
        let mut st = pion_station("g6-stale-abandoned", "0.1.0", true);
        // Counterexample B: crash #1 (p1) enters D-state and never exits.
        let p1 = st.last();
        st.said(Slot::Current, heartbeat());
        st.up(Slot::Current, "0.1.0", 5000);
        st.pass(s(90));
        assert_eq!(st.os.killed, [p1]);
        st.pass(s(10)); // p1 abandoned at t=100s with fail-open deadline t=110s
        assert_eq!(st.abandoned_pion_pids.len(), 1);
        assert_eq!(st.abandoned_pion_pids[0].0, p1);
        assert!(!st.os.breaker_tripped);

        // Restart p2, run 20s (past p1's deadline), then crash #2 (exit 1).
        st.pass(s(1));
        let p2 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);
        st.pass(s(20)); // t=121s > p1's deadline 110s
        st.ended(p2, EXITED_1);
        assert!(!st.os.breaker_tripped);

        // Restart p3, then crash #3 (exit 1) -> trips breaker; stale p1 must NOT block Node cold-start!
        st.pass(s(2));
        let p3 = st.last();
        st.up(Slot::Current, "0.1.0", 5000);
        st.ended(p3, EXITED_1);
        assert!(st.os.breaker_tripped);
        assert!(st.abandoned_pion_pids.is_empty(), "stale p1 expired and cleared on fail-open");
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
        let ev = st
            .events()
            .into_iter()
            .find(|e| e["kind"] == "engine_fallback_abandoned_pion_still_alive")
            .expect("stale abandoned p1 must be reported in fail-open event");
        assert_eq!(ev["pids"], json!([p1]));
    }

    #[test]
    fn g6_unwritable_disk_still_latches_breaker_in_memory() {
        let mut st = pion_station("g6-enospc", "0.1.0", true);
        // Block engine-circuit-breaker.json with a directory to simulate ENOSPC / read-only disk.
        std::fs::create_dir_all(st.run.join(data::ENGINE_BREAKER_FILE)).unwrap();

        for attempt in 0..PION_BREAKER_THRESHOLD {
            let pid = st.last();
            st.ended(pid, EXITED_1);
            if attempt + 1 < PION_BREAKER_THRESHOLD {
                st.pass(s(4));
            }
        }
        assert!(st.os.breaker_tripped, "breaker must still latch in memory when disk write fails");
        assert!(!st.pion_breaker.persisted);
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));

        // Subsequent handover must NOT treat unwritable/missing file as manual reset.
        st.up(Slot::Current, "0.1.0", 5000);
        st.start_next();
        assert!(st.os.breaker_tripped);
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
    }

    #[test]
    fn g6_next_slot_crashes_trip_breaker_while_keeping_healthy_current() {
        let mut st = pion_station("g6-next-slot", "0.1.0", true);
        let cur = st.last();
        st.up(Slot::Current, "0.1.0", 5000);

        // 3 consecutive handover Next Pion processes crash before ready.
        for attempt in 0..PION_BREAKER_THRESHOLD {
            st.start_next();
            let next = st.last();
            assert_eq!(st.os.spawned_engines.last(), Some(&(next, "Pion")));
            st.ended(next, EXITED_70);
            if attempt + 1 < PION_BREAKER_THRESHOLD {
                assert!(!st.os.breaker_tripped);
            }
        }
        assert!(st.os.breaker_tripped, "3 Next Pion crashes within 5m must trip G6 breaker");
        assert_eq!(st.serving(), cur, "healthy current keeps serving");

        // Next handover now falls back to Node.
        st.start_next();
        assert_eq!(st.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
    }

    #[test]
    fn g6_exact_300s_boundary_expires_first_crash_and_299999ms_trips() {
        // Case A: crashes at t=0, t=100s, t=300s -> t=0 expires at exact 300s -> does NOT trip.
        let mut st_exact = pion_station("g6-boundary-exact", "0.1.0", true);
        let p1 = st_exact.last();
        st_exact.up(Slot::Current, "0.1.0", 5000);
        st_exact.ended(p1, EXITED_1);
        st_exact.pass(s(1));
        let p2 = st_exact.last();
        st_exact.up(Slot::Current, "0.1.0", 5000);
        st_exact.pass(s(99)); // t = 100s
        st_exact.ended(p2, EXITED_1);
        st_exact.pass(s(1));
        let p3 = st_exact.last();
        st_exact.up(Slot::Current, "0.1.0", 5000);
        st_exact.pass(s(199)); // t = 300s exact
        st_exact.ended(p3, EXITED_1);
        assert!(!st_exact.os.breaker_tripped, "crash at t=0 must expire at exact t=300s");

        // Case B: crashes at t=0, t=100s, t=300s - 1ms -> still within 300s -> TRIPS!
        let mut st_inside = pion_station("g6-boundary-inside", "0.1.0", true);
        let q1 = st_inside.last();
        st_inside.up(Slot::Current, "0.1.0", 5000);
        st_inside.ended(q1, EXITED_1);
        st_inside.pass(s(1));
        let q2 = st_inside.last();
        st_inside.up(Slot::Current, "0.1.0", 5000);
        st_inside.pass(s(99)); // t = 100s
        st_inside.ended(q2, EXITED_1);
        st_inside.pass(s(1));
        let q3 = st_inside.last();
        st_inside.up(Slot::Current, "0.1.0", 5000);
        st_inside.pass(s(199) - MS); // t = 299.999s
        st_inside.ended(q3, EXITED_1);
        assert!(st_inside.os.breaker_tripped, "3 crashes within 299.999s must trip G6 breaker");
        assert_eq!(st_inside.os.spawned_engines.last().map(|(_, e)| *e), Some("Node"));
    }

    #[test]
    fn unbiased_clock_advances_monotonically_across_sleep_and_large_ticks() {
        let origin = Instant::now();
        let origin_ticks = 50_000_000u64; // 5 s
        let clock = UnbiasedClock::new(origin, origin_ticks);

        // Normal progression (1.2345678 s).
        assert_eq!(clock.now_from_ticks(origin_ticks), origin);
        let t1 = clock.now_from_ticks(origin_ticks + 12_345_678);
        assert_eq!(t1.duration_since(origin), Duration::new(1, 234_567_800));

        // Across sleep: ticks pause at the pre-sleep value, then advance by 2 s after wake.
        let t_pause = clock.now_from_ticks(origin_ticks + 12_345_678);
        assert_eq!(t_pause, t1);
        let t_wake = clock.now_from_ticks(origin_ticks + 32_345_678);
        assert_eq!(t_wake.duration_since(origin), Duration::new(3, 234_567_800));

        // Backward or zero readings (e.g. OS call failure returning 0) never move the clock back.
        assert_eq!(clock.now_from_ticks(0), t_wake);
        assert_eq!(clock.now_from_ticks(origin_ticks), t_wake);
        assert_eq!(clock.now_from_ticks(origin_ticks + 32_345_677), t_wake);

        // Large tick delta where `delta * 100` would overflow u64 does not overflow.
        let huge_delta = (u64::MAX / 100) + 123_456_789;
        assert!(huge_delta.checked_mul(100).is_none());
        let expected = Duration::new(huge_delta / 10_000_000, ((huge_delta % 10_000_000) * 100) as u32);
        let huge_clock = UnbiasedClock::new(origin, 0);
        assert_eq!(huge_clock.now_from_ticks(huge_delta).duration_since(origin), expected);

        // Ticks near u64::MAX advance accurately without overflow.
        let near_max = UnbiasedClock::new(origin, u64::MAX - 50_000_000);
        assert_eq!(near_max.now_from_ticks(u64::MAX).duration_since(origin), Duration::from_secs(5));
    }

    #[test]
    fn detect_system_wake_handles_normal_backward_sleep_freeze_and_hung_timeout() {
        let wall0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let mono0 = Instant::now();

        // Normal wait: wall and monotonic advance together within requested timeout.
        assert!(!detect_system_wake(wall0, mono0, Some(s(5)), wall0 + s(5), mono0 + s(5)));

        // Backward wall-clock jump (NTP step): saturates to 0, never triggers.
        assert!(!detect_system_wake(wall0, mono0, Some(s(10)), wall0 - s(60), mono0 + s(1)));

        // Sleep/wake: wall time jumped by 1 hour while monotonic paused (2 s elapsed).
        assert!(detect_system_wake(wall0, mono0, Some(s(10)), wall0 + s(3600), mono0 + s(2)));
        assert!(detect_system_wake(wall0, mono0, None, wall0 + s(3600), mono0 + s(2)));
        // Exact WAKE_JUMP boundary on wall_skew.
        assert!(!detect_system_wake(wall0, mono0, Some(s(10)), wall0 + WAKE_JUMP - MS + s(2), mono0 + s(2)));
        assert!(detect_system_wake(wall0, mono0, Some(s(10)), wall0 + WAKE_JUMP + s(2), mono0 + s(2)));

        // OS/VM freeze: monotonic kept running and overshot requested_wait by >= WAKE_JUMP.
        assert!(detect_system_wake(wall0, mono0, Some(s(10)), wall0 + s(25), mono0 + s(25)));
        assert!(!detect_system_wake(wall0, mono0, Some(s(10)), wall0 + s(10) + WAKE_JUMP - MS, mono0 + s(10) + WAKE_JUMP - MS));
        assert!(detect_system_wake(wall0, mono0, Some(s(10)), wall0 + s(10) + WAKE_JUMP, mono0 + s(10) + WAKE_JUMP));

        // Genuine hung Node timing out on schedule (50 ms scheduling jitter < 15 s): must NOT trigger.
        let jitter = Duration::from_millis(50);
        assert!(!detect_system_wake(wall0, mono0, Some(s(90)), wall0 + s(90) + jitter, mono0 + s(90) + jitter));
    }

    #[test]
    fn note_wake_refreshes_heartbeat_window_and_still_kills_genuine_hang() {
        let mut station = station("wake-refresh", false);
        let node = station.last();
        station.said(Slot::Current, heartbeat());
        station.up(Slot::Current, "0.1.0", 5000);

        // Approach the end of the 90 s heartbeat window, then wake from sleep.
        station.pass(s(89));
        assert!(station.os.killed.is_empty());
        assert!(station.note_wake(), "healthy heartbeating Node must get a refreshed window on wake");

        // Passing 10 s (99 s since original heartbeat, 10 s since wake) must NOT kill Node.
        station.pass(s(10));
        assert!(station.os.killed.is_empty());

        // If Node is genuinely hung after wake, it is still killed once the fresh 90 s expires.
        station.pass(s(80) - MS);
        assert!(station.os.killed.is_empty());
        station.pass(MS);
        assert_eq!(station.os.killed, [node]);
        let events = station.events();
        assert!(events.iter().any(|e| e["kind"] == "node_hung_killed" && e["pid"] == node));
    }

    #[test]
    fn note_wake_is_noop_for_hung_given_up_untaken_and_no_heartbeat_nodes() {
        // 1. Not yet taken over: no-op even if heartbeat was already received.
        let mut untaken = station("wake-untaken", false);
        untaken.said(Slot::Current, heartbeat());
        untaken.said(Slot::Current, ready("0.1.0"));
        assert!(!untaken.note_wake());

        // 2. Taken over, but never sent a heartbeat: no-op and stays without heartbeat deadline.
        let mut no_hb = station("wake-nohb", false);
        no_hb.up(Slot::Current, "0.1.0", 5000);
        assert!(!no_hb.note_wake());
        assert_eq!(no_hb.heartbeat_by(), None);

        // 3. Already marked hung (SIGKILL sent, waiting kill_grace): no-op, kill_by untouched.
        let mut hung = station("wake-hung", false);
        let hung_pid = hung.last();
        hung.said(Slot::Current, heartbeat());
        hung.up(Slot::Current, "0.1.0", 5000);
        hung.pass(s(90));
        assert_eq!(hung.os.killed, [hung_pid]);
        let kill_due = hung.next_due();
        assert!(kill_due.is_some());
        hung.pass(s(5));
        assert!(!hung.note_wake(), "must not revive an already hung Node");
        assert_eq!(hung.next_due(), kill_due, "must not extend kill_by");

        // 4. Already given_up (failed to take over within take): no-op, kill_by untouched.
        let mut given_up = station("wake-givenup", false);
        let gu_pid = given_up.last();
        given_up.said(Slot::Current, heartbeat());
        given_up.said(Slot::Current, ready("0.1.0"));
        given_up.pass(s(90));
        assert_eq!(given_up.os.killed, [gu_pid]);
        let gu_due = given_up.next_due();
        assert!(gu_due.is_some());
        given_up.pass(s(5));
        assert!(!given_up.note_wake(), "must not revive a given_up Node");
        assert_eq!(given_up.next_due(), gu_due, "must not extend kill_by");
    }

    #[test]
    fn note_wake_caps_extension_to_once_until_real_heartbeat_arrives() {
        // Without a real heartbeat in between, repeated wakes/stalls cannot keep extending the deadline.
        let mut hung = station("wake-cap-hung", false);
        let node = hung.last();
        hung.said(Slot::Current, heartbeat());
        hung.up(Slot::Current, "0.1.0", 5000);

        hung.pass(s(80));
        assert!(hung.note_wake(), "first wake refreshes heartbeat window");
        let due_after_first = hung.heartbeat_by();
        assert!(due_after_first.is_some());

        hung.pass(s(50));
        assert!(!hung.note_wake(), "second wake without a real heartbeat must be rejected");
        assert_eq!(hung.heartbeat_by(), due_after_first, "heartbeat_by must not be pushed back");

        hung.pass(s(40) - MS);
        assert!(hung.os.killed.is_empty());
        hung.pass(MS);
        assert_eq!(hung.os.killed, [node]);
        let events = hung.events();
        assert!(events.iter().any(|e| e["kind"] == "node_hung_killed" && e["pid"] == node));

        // Receiving a real heartbeat clears wake_extended so a subsequent sleep/wake gets grace again.
        let mut healthy = station("wake-cap-reset", false);
        healthy.said(Slot::Current, heartbeat());
        healthy.up(Slot::Current, "0.1.0", 5000);

        healthy.pass(s(80));
        assert!(healthy.note_wake());
        assert!(!healthy.note_wake(), "capped before real heartbeat arrives");

        healthy.pass(s(5));
        healthy.said(Slot::Current, heartbeat());
        healthy.pass(s(80));
        assert!(healthy.note_wake(), "real heartbeat must reset wake_extended for the next wake");
        assert!(healthy.os.killed.is_empty());
    }

    #[test]
    fn unbiased_clock_fallback_advances_monotonically_when_ticks_unavailable() {
        let origin = Instant::now();
        let origin_ticks = 50_000_000u64; // 5 s
        let clock = UnbiasedClock::new(origin, origin_ticks);

        // Normal Some(ticks): advances by 5 s.
        assert_eq!(clock.now_or_fallback(Some(origin_ticks + 50_000_000), origin + s(5)), origin + s(5));

        // API fails (None): fails open using fallback deltas so the clock never freezes.
        assert_eq!(clock.now_or_fallback(None, origin + s(8)), origin + s(8));
        assert_eq!(clock.now_or_fallback(None, origin + s(12)), origin + s(12));

        // Non-advancing or backward fallback neither rewinds nor double-counts the next delta.
        assert_eq!(clock.now_or_fallback(None, origin + s(10)), origin + s(12));
        assert_eq!(clock.now_or_fallback(None, origin + s(12)), origin + s(12));

        // API recovers with ticks behind last_returned (+10 s < +12 s): stays strictly monotonic.
        assert_eq!(clock.now_or_fallback(Some(origin_ticks + 100_000_000), origin + s(13)), origin + s(12));

        // Once ticks catch up past +12 s (+15 s): resumes advancing smoothly.
        assert_eq!(clock.now_or_fallback(Some(origin_ticks + 150_000_000), origin + s(15)), origin + s(15));
    }

    impl Lifecycle<Fake> {
        /// The Node serving writes its health.json as main.ts does (`front: "direct"` where it binds the endpoint itself),
        /// then says its heartbeat.
        /// The machine in a workspace (`<data>/mesh/cloud.json`), or in none.
        fn enrolled(&mut self, yes: bool) {
            let mesh = self.run.parent().unwrap().join("mesh");
            std::fs::create_dir_all(&mesh).unwrap();
            if yes {
                std::fs::write(mesh.join("cloud.json"), json!({ "workspace": "w1", "station": "s1" }).to_string()).unwrap();
            } else {
                let _ = std::fs::remove_file(mesh.join("cloud.json"));
            }
        }

        fn says_mesh(&mut self, attached: bool, presence: bool) {
            let pid = self.serving();
            let front = if self.current.as_ref().unwrap().linked_front { if attached { "ok" } else { "reconnecting" } } else { "direct" };
            let health = json!({ "pid": pid, "updatedAt": now_ms(), "heldMaxMs": 0, "front": front, "presenceOnline": presence, "frontAttached": attached, "meshReachable": attached, "relayConflict": false });
            std::fs::write(self.run.join("health.json"), health.to_string()).unwrap();
            self.said(Slot::Current, heartbeat());
        }

        /// `by` on, a heartbeat every 10 s, each saying so of its mesh.
        fn beats(&mut self, by: Duration, attached: bool) {
            let mut left = by;
            while left >= s(10) {
                self.pass(s(10));
                self.says_mesh(attached, true);
                left -= s(10);
            }
        }

        /// The handover under way done: the new Node ready, the old one gone, the new one serving.
        fn handed(&mut self, version: &str, base: u16) {
            let old = self.serving();
            self.said(Slot::Next, ready(version));
            self.ended(old, EXITED_0);
            self.serves(Slot::Current, base);
            assert!(self.current.as_ref().unwrap().taken);
        }

        fn mesh_events(&self) -> Vec<Value> {
            self.file(EVENTS).unwrap_or_default().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|e| e["kind"] == "mesh_unready_recover").collect()
        }
    }

    #[test]
    fn mesh_said_goes_by_this_nodes_fresh_health_in_a_workspace() {
        let now = 10_000_000;
        let h = |v: Value| mesh_said(&v, 7, now, true);
        let base = json!({ "pid": 7, "updatedAt": now, "presenceOnline": true, "front": "direct", "frontAttached": true });
        assert_eq!(h(base.clone()), MeshSaid::Ready);
        let mut off = base.clone();
        off["frontAttached"] = false.into();
        assert_eq!(h(off.clone()), MeshSaid::Unready);
        let mut reconnecting = base.clone();
        reconnecting["front"] = "reconnecting".into();
        assert_eq!(h(reconnecting), MeshSaid::Unready);
        // Its bind failing at its start: the presence socket never opened (it opens after the bind), off all the same.
        let mut never_bound = off.clone();
        never_bound["presenceOnline"] = false.into();
        assert_eq!(h(never_bound), MeshSaid::Unready);
        // A peer's describe failing, a relay held for another of its id: another's, never mended here.
        let mut peer = base.clone();
        peer["meshReachable"] = false.into();
        peer["peerProbe"] = json!({ "ok": false, "at": now, "targets": 1, "reachable": 0 });
        peer["relayConflict"] = true.into();
        assert_eq!(h(peer), MeshSaid::Ready);
        // Nothing to go by: another pid's, an old one, a health.json that does not say it, a machine in no workspace.
        let mut other = off.clone();
        other["pid"] = 8.into();
        assert_eq!(h(other), MeshSaid::Unknown);
        let mut old = off.clone();
        old["updatedAt"] = (now - HEALTH_FRESH_MS - 1).into();
        assert_eq!(h(old), MeshSaid::Unknown);
        assert_eq!(h(json!({ "pid": 7, "updatedAt": now, "relayConflict": false })), MeshSaid::Unknown);
        assert_eq!(h(Value::Null), MeshSaid::Unknown);
        assert_eq!(mesh_said(&off, 7, now, false), MeshSaid::Unknown, "in no workspace its mesh has not started");
    }

    #[test]
    fn a_node_on_its_mesh_or_with_a_peer_down_is_never_mended() {
        let mut station = station("mesh-healthy", false);
        station.enrolled(true);
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.said(Slot::Current, heartbeat());
        station.beats(s(600), true);
        // A peer's describe failing: meshReachable false, the station's own endpoint fine.
        let pid = station.serving();
        for _ in 0..30 {
            station.pass(s(10));
            let health = json!({ "pid": pid, "updatedAt": now_ms(), "front": "direct", "presenceOnline": true, "frontAttached": true, "meshReachable": false, "peerProbe": { "ok": false } });
            std::fs::write(station.run.join("health.json"), health.to_string()).unwrap();
            station.said(Slot::Current, heartbeat());
        }
        assert_eq!(station.last(), first, "no Node started");
        assert!(station.next.is_none() && station.os.killed.is_empty() && station.os.restarted_fronts == 0);
        assert!(station.mesh_events().is_empty());
    }

    #[test]
    fn a_node_in_no_workspace_or_saying_nothing_of_its_mesh_is_left_alone() {
        let mut station = station("mesh-unenrolled", false);
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.enrolled(false);
        for _ in 0..60 {
            station.pass(s(10));
            station.says_mesh(false, false);
        }
        // In a workspace, the Pion station's health.json from before it said its mesh (no front, no frontAttached).
        station.enrolled(true);
        let pid = station.serving();
        for _ in 0..60 {
            station.pass(s(10));
            std::fs::write(station.run.join("health.json"), json!({ "pid": pid, "updatedAt": now_ms(), "relayConflict": false }).to_string()).unwrap();
            station.said(Slot::Current, heartbeat());
        }
        assert_eq!(station.last(), first);
        assert!(station.mesh_events().is_empty());
    }

    #[test]
    fn a_node_whose_bind_fails_at_its_start_is_mended_though_it_never_heard_the_cloud() {
        // 2026-12-07: started again after a memory spike, its endpoint never bound: `presenceOnline` false (the presence
        // socket opens only after the bind), `frontAttached` false, heartbeats on.
        let mut station = station("mesh-never-bound", false);
        station.enrolled(true);
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.says_mesh(false, false);
        for _ in 0..9 {
            station.pass(s(10));
            station.says_mesh(false, false);
        }
        assert_ne!(station.last(), first, "handed over");
        assert_eq!(station.mesh_events().len(), 1);
    }

    #[test]
    fn a_health_json_caught_half_written_or_gone_for_a_heartbeat_keeps_the_count() {
        let mut station = station("mesh-torn", false);
        station.enrolled(true);
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.says_mesh(false, true);
        station.beats(s(40), false);
        // Being written over (Windows `renameRetrying`): torn, then not there, at a heartbeat each.
        station.pass(s(10));
        std::fs::write(station.run.join("health.json"), "{\"pid\": 10").unwrap();
        station.said(Slot::Current, heartbeat());
        station.pass(s(10));
        let _ = std::fs::remove_file(station.run.join("health.json"));
        station.said(Slot::Current, heartbeat());
        assert!(station.mesh.unready_since.is_some(), "the count kept");
        station.beats(s(20), false);
        assert_eq!(station.last(), first, "80 s off");
        station.beats(s(10), false);
        assert_ne!(station.last(), first, "90 s off, the heartbeats it could not read counted in");
    }

    #[test]
    fn a_node_binding_its_endpoint_itself_off_its_mesh_past_the_limit_is_handed_over() {
        let mut station = station("mesh-direct", false);
        station.enrolled(true);
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.says_mesh(false, true);
        station.beats(s(80), false);
        assert_eq!(station.last(), first, "not before mesh_unready");
        station.beats(s(10), false);
        let second = station.last();
        assert_ne!(second, first, "a new Node started beside it");
        assert!(station.next.is_some());
        assert_eq!(station.os.restarted_fronts, 0, "no front to start again");
        let events = station.mesh_events();
        assert_eq!(events.len(), 1);
        assert_eq!((events[0]["pid"].as_u64(), events[0]["retries"].as_u64(), events[0]["level"].as_str()), (Some(u64::from(first)), Some(1), Some("error")));
        assert_eq!(events[0]["front"], "direct");
        assert!(events[0]["reason"].as_str().unwrap().contains("a handover"));
        // The handover under way: its heartbeats count for nothing.
        station.beats(s(50), false);
        assert_eq!(station.last(), second);
        station.handed("0.1.0", 6000);
        assert_eq!(station.serving(), second);
        // The new one on its mesh: nothing more.
        station.beats(s(300), true);
        assert_eq!(station.last(), second);
        assert_eq!(station.mesh.heals, 0, "on its mesh `stable`: the mends counted from none again");
        assert_eq!(station.mesh_events().len(), 1);
    }

    #[test]
    fn a_node_linked_to_a_front_gets_the_front_started_again_first_then_a_handover_with_a_backoff() {
        let mut station = station("mesh-front", false);
        station.enrolled(true);
        station.os.front = true;
        station.current.as_mut().unwrap().linked_front = true;
        let first = station.last();
        station.up(Slot::Current, "0.1.0", 5000);
        station.says_mesh(false, true);
        station.beats(s(90), false);
        // 1st: the front started again, the Node serving handed over to one linked to it.
        assert_eq!(station.os.restarted_fronts, 1);
        let second = station.last();
        assert_ne!(second, first);
        station.handed("0.1.0", 6000);
        assert!(station.current.as_ref().unwrap().linked_front);
        // Still off: the 2nd no sooner than 2 × mesh_unready (180 s) after the 1st, and a handover alone.
        station.says_mesh(false, true);
        station.beats(s(170), false);
        assert_eq!(station.last(), second, "held to its floor");
        station.beats(s(10), false);
        let third = station.last();
        assert_ne!(third, second);
        assert_eq!(station.os.restarted_fronts, 1, "a handover alone this time");
        station.handed("0.1.0", 7000);
        // 3rd: the floor 4 × 90 = 360 s after the 2nd; the front again.
        station.says_mesh(false, true);
        station.beats(s(350), false);
        assert_eq!(station.last(), third);
        station.beats(s(10), false);
        assert_ne!(station.last(), third);
        assert_eq!(station.os.restarted_fronts, 2);
        let events = station.mesh_events();
        assert_eq!(events.iter().map(|e| e["retries"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2, 3]);
        assert!(events[0]["reason"].as_str().unwrap().contains("the front started again"));
        assert!(events[1]["reason"].as_str().unwrap().contains("a handover"));
    }

    #[test]
    fn mends_of_a_machine_off_the_mesh_for_good_end_at_one_an_hour() {
        let mut station = station("mesh-storm", false);
        station.enrolled(true);
        station.up(Slot::Current, "0.1.0", 5000);
        station.says_mesh(false, true);
        let mut base = 6000;
        for _ in 0..12 {
            let before = station.last();
            let mut waited = Duration::ZERO;
            while station.last() == before {
                station.beats(s(10), false);
                waited += s(10);
                assert!(waited <= s(3600 + 10), "a mend at least once an hour");
            }
            station.handed("0.1.0", base);
            base += 10;
            station.says_mesh(false, true);
        }
        let mut floors = vec![];
        let events = station.mesh_events();
        assert_eq!(events.len(), 12);
        for e in &events {
            floors.push(e["reason"].as_str().unwrap().split("no sooner than ").nth(1).unwrap().to_string());
        }
        assert_eq!(floors[0], "180 s");
        assert_eq!(floors[4], "2880 s");
        assert!(floors[5..].iter().all(|f| f == "3600 s"), "{floors:?}");
    }

    #[test]
    fn off_the_mesh_is_counted_again_after_a_wake_and_not_at_all_when_turned_off() {
        let mut woke = station("mesh-wake", false);
        woke.enrolled(true);
        let first = woke.last();
        woke.up(Slot::Current, "0.1.0", 5000);
        woke.says_mesh(false, true);
        woke.beats(s(80), false);
        assert!(woke.note_wake());
        woke.beats(s(90), false);
        assert_eq!(woke.last(), first, "counted from the wake");
        woke.beats(s(10), false);
        assert_ne!(woke.last(), first);

        let mut off = station("mesh-off", false);
        off.enrolled(true);
        off.times.mesh_unready = Duration::ZERO;
        let first = off.last();
        off.up(Slot::Current, "0.1.0", 5000);
        off.says_mesh(false, true);
        off.beats(s(3600), false);
        assert_eq!(off.last(), first);
        assert!(off.mesh_events().is_empty());
    }

}
