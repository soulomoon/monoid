//! Outbound-only iroh mesh server for `stillfail/rescue/1`.
//! Zero listening TCP ports; authenticates every incoming connection offline via `TrustStore`.

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use iroh::endpoint::QuicTransportConfig;
#[cfg(test)]
use iroh::endpoint::presets::Minimal;
use iroh::{Endpoint, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey, Watcher};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

use crate::audit::{AuditEntry, AuditLog, now_ms};
use crate::lifecycle::{STABILITY_WINDOW_SECS, mark_stable};
use crate::ops::{OpsContext, dispatch};
use crate::proto::{RESCUE_ALPN, read_request, write_response};
use crate::trust::{Admission, TrustStore};

/// Cross-border loss-tolerant QUIC transport parameters, kept 1:1 with `station/native/mesh/src/lib.rs`
/// (verified by `transport_constants_match_station_mesh_lib_rs` without pulling `mesh` crate deps).
const BBR3_INITIAL_WINDOW: u64 = 256 * 1024;
const BBR3_LOSS_THRESH: f64 = 0.30;
const BBR3_GATE_LOWER_BOUNDS: bool = true;
const STREAM_RECEIVE_WINDOW_BYTES: u32 = 4 * 1024 * 1024;
const DATAGRAM_BUFFER_BYTES: usize = 4 * 1024 * 1024;
const PATH_KEEP_ALIVE: Duration = Duration::from_secs(1);
const PATH_IDLE: Duration = Duration::from_secs(6);
const CONNECTION_IDLE_MS: u32 = 10 * 60_000;

const MAX_INCOMING_HANDSHAKES: usize = 32;
const MAX_ACTIVE_CONNS: usize = 32;
const MAX_CONCURRENT_STREAMS_PER_CONN: usize = 8;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_IO_TIMEOUT: Duration = Duration::from_secs(620);
const TRIM_INTERVAL: Duration = Duration::from_secs(60);
const RELAY_SYNC_INTERVAL: Duration = Duration::from_secs(15);
const REJECT_AUDIT_WINDOW: Duration = Duration::from_secs(60);
const REJECT_AUDIT_MAX_PEERS: usize = 256;
/// Refresh interval for `<data>/rescue/direct_addrs.json` (`binding v2` TTL is 24h;
/// refreshing every 6h proves daemon liveness without churning disk on every 60s tick).
const DIRECT_ADDRS_REFRESH_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

pub(crate) struct DirectAddrsSyncState {
    last_addrs: Vec<SocketAddr>,
    last_written: Option<Instant>,
}

impl DirectAddrsSyncState {
    pub(crate) fn new() -> Self {
        Self {
            last_addrs: Vec::new(),
            last_written: None,
        }
    }

    /// Writes `next_addrs` when not yet persisted, when the candidate set changed, or when
    /// `DIRECT_ADDRS_REFRESH_INTERVAL` has elapsed since the last successful write.
    /// In-memory state advances only on `Ok(())` so transient write errors retry on the next tick.
    pub(crate) fn maybe_sync<E, F>(&mut self, next_addrs: Vec<SocketAddr>, now: Instant, write_fn: F) -> bool
    where
        E: std::fmt::Display,
        F: FnOnce(&[SocketAddr]) -> Result<(), E>,
    {
        let needs_write = match self.last_written {
            None => true,
            Some(last_written) => {
                next_addrs != self.last_addrs
                    || now.saturating_duration_since(last_written) >= DIRECT_ADDRS_REFRESH_INTERVAL
            }
        };
        if !needs_write {
            return false;
        }
        match write_fn(&next_addrs) {
            Ok(()) => {
                self.last_addrs = next_addrs;
                self.last_written = Some(now);
                true
            }
            Err(e) => {
                eprintln!("stillfail-rescue: failed to write direct_addrs.json: {e}");
                false
            }
        }
    }
}

/// Per-peer rate limiter for rejected connection/stream audit entries so a flood
/// from unauthorized iroh nodes cannot drown out legitimate audit history or grow RAM.
struct RejectAuditLimiter {
    inner: Mutex<HashMap<String, (Instant, u64)>>,
}

impl RejectAuditLimiter {
    fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    /// Returns `Some(suppressed)` when an audit record should be emitted now (carrying how
    /// many prior rejections for this peer were suppressed since the previous log), or `None`
    /// when within the rate-limit window.
    fn should_log(&self, remote_id: &str, now: Instant) -> Option<u64> {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((last, suppressed)) = map.get_mut(remote_id) {
            if now.duration_since(*last) < REJECT_AUDIT_WINDOW {
                *suppressed = suppressed.saturating_add(1);
                return None;
            }
            let prev = *suppressed;
            *last = now;
            *suppressed = 0;
            return Some(prev);
        }
        if map.len() >= REJECT_AUDIT_MAX_PEERS {
            map.retain(|_, (last, _)| now.duration_since(*last) < REJECT_AUDIT_WINDOW);
            if map.len() >= REJECT_AUDIT_MAX_PEERS {
                if let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, (last, _))| *last)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest);
                }
            }
        }
        map.insert(remote_id.to_string(), (now, 0));
        Some(0)
    }
}

pub struct MeshConfig {
    pub secret_key: SecretKey,
    pub bind_addr: Option<SocketAddr>,
    pub disable_relays: bool,
    /// The station's relay token handed on to this daemon (`identity::read_relay_token`), on its custom relays.
    pub relay_token: Option<String>,
    /// Optional DSCP (1..=63) from `STILLFAIL_MESH_DSCP` to mark all iroh UDP and relay TCP packets.
    pub dscp: Option<u32>,
}

/// Validates a DSCP value (1 to 63) and checks platform support without mutating process-global state.
pub fn validate_dscp(dscp: u32) -> Result<u8, String> {
    let dscp = u8::try_from(dscp)
        .ok()
        .filter(|d| (1..=63).contains(d))
        .ok_or_else(|| format!("the DSCP to mark the mesh's packets with must be 1 to 63, not {dscp}"))?;
    if !cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
        return Err(format!(
            "the mesh's packets cannot be marked with a DSCP ({dscp}) on this system"
        ));
    }
    Ok(dscp)
}

/// Parses `STILLFAIL_MESH_DSCP` (1 to 63). Returns `Ok(None)` when unset and fails closed on non-UTF-8 or
/// out-of-range values so `stillfail-rescue` never silently sends unmarked traffic when marking was requested.
pub fn parse_dscp_env(raw: Option<&std::ffi::OsStr>) -> Result<Option<u32>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Some(raw) = raw.to_str() else {
        return Err("STILLFAIL_MESH_DSCP must be valid UTF-8, 1 to 63".into());
    };
    if raw.is_empty() || raw.len() > 3 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("STILLFAIL_MESH_DSCP must be a DSCP, 1 to 63, not {raw:?}"));
    }
    let value: u32 = raw
        .parse()
        .map_err(|_| format!("STILLFAIL_MESH_DSCP must be a DSCP, 1 to 63, not {raw:?}"))?;
    validate_dscp(value)?;
    Ok(Some(value))
}

fn apply_dscp(dscp: Option<u32>) -> Result<(), String> {
    let Some(dscp) = dscp else {
        return Ok(());
    };
    let dscp = validate_dscp(dscp)?;
    noq_udp::set_dscp(dscp);
    iroh::set_relay_dscp(dscp);
    Ok(())
}

pub fn linux_malloc_trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> libc::c_int;
        }
        let _ = malloc_trim(0);
    }
}

pub fn linux_disable_thp() {
    #[cfg(target_os = "linux")]
    unsafe {
        const PR_SET_THP_DISABLE: libc::c_int = 41;
        let _ = libc::prctl(PR_SET_THP_DISABLE, 1, 0, 0, 0);
    }
}

/// Lifecycle shutdown signal for `mesh::serve`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShutdownMode {
    Running,
    Exit,
    ExecUpgrade,
}

/// Tracks custom relays currently registered on the live iroh endpoint so `trust.json`
/// relay updates hot-reload via `insert_relay` / `remove_relay` without rebinding.
#[derive(Default)]
pub struct RelayState {
    pub disabled: bool,
    pub active: HashSet<RelayUrl>,
    /// The relay token the active relays carry: still.fail's relays admit this daemon only with the one its station
    /// handed on to it (`identity::read_relay_token`).
    pub token: Option<String>,
}

/// A custom relay's config, with QAD disabled and the relay token when there is one.
fn relay_config(url: &RelayUrl, token: Option<&str>) -> RelayConfig {
    let config = RelayConfig::new(url.clone(), None);
    match token {
        Some(token) => config.with_auth_token(token),
        None => config,
    }
}

/// True when the endpoint either has at least one connected home relay OR relays are
/// intentionally disabled (`disable_relays` in tests, or `oursOff=true` with no custom relays).
pub fn endpoint_relay_healthy(
    endpoint: &Endpoint,
    relay_state: &RelayState,
    trust: &TrustStore,
) -> bool {
    if relay_state.disabled {
        return true;
    }
    if let Some(snap) = trust.snapshot() {
        if snap.ours_off && snap.effective_relays().is_empty() {
            return true;
        }
    }
    endpoint
        .home_relay_status()
        .get()
        .iter()
        .any(|s| s.is_connected())
}

fn desired_relays(trust: &TrustStore) -> (HashSet<RelayUrl>, bool) {
    if let Some(snap) = trust.snapshot() {
        let urls: HashSet<RelayUrl> = snap
            .effective_relays()
            .into_iter()
            .filter_map(|u| u.parse::<RelayUrl>().ok())
            .collect();
        (urls, snap.ours_off)
    } else {
        (HashSet::new(), false)
    }
}

fn build_relay_mode(trust: &TrustStore, disable_relays: bool, token: Option<String>) -> (RelayMode, RelayState) {
    if disable_relays {
        return (
            RelayMode::Disabled,
            RelayState {
                disabled: true,
                active: HashSet::new(),
                token: None,
            },
        );
    }
    let (urls, ours_off) = desired_relays(trust);
    if !urls.is_empty() {
        let mode = RelayMode::Custom(RelayMap::from_iter(urls.iter().map(|url| relay_config(url, token.as_deref()))));
        return (
            mode,
            RelayState {
                disabled: false,
                active: urls,
                token,
            },
        );
    }
    let mode = if ours_off {
        RelayMode::Disabled
    } else {
        RelayMode::Default
    };
    (
        mode,
        RelayState {
            disabled: false,
            active: HashSet::new(),
            token,
        },
    )
}

/// Applies `trust.json` relay additions/removals to the live `Endpoint` without restarting, and a relay token the
/// station handed on since (`token`) to every relay kept (each presents it from its next dial).
/// Returns `(inserted_count, removed_count)`.
pub async fn sync_endpoint_relays(
    endpoint: &Endpoint,
    trust: &TrustStore,
    state: &mut RelayState,
    token: Option<String>,
) -> (usize, usize) {
    if state.disabled {
        return (0, 0);
    }
    let (desired, _ours_off) = desired_relays(trust);
    if token.is_some() && token != state.token {
        state.token = token;
        for url in desired.intersection(&state.active) {
            let _ = endpoint.insert_relay(url.clone(), Arc::new(relay_config(url, state.token.as_deref()))).await;
        }
    }
    let to_add: Vec<RelayUrl> = desired.difference(&state.active).cloned().collect();
    let to_remove: Vec<RelayUrl> = state.active.difference(&desired).cloned().collect();
    let mut inserted = 0usize;
    let mut removed = 0usize;
    for url in to_add {
        let _ = endpoint
            .insert_relay(url.clone(), Arc::new(relay_config(&url, state.token.as_deref())))
            .await;
        state.active.insert(url);
        inserted += 1;
    }
    for url in to_remove {
        let _ = endpoint.remove_relay(&url).await;
        state.active.remove(&url);
        removed += 1;
    }
    (inserted, removed)
}

pub fn rescue_transport_config() -> QuicTransportConfig {
    let mut bbr = noq::congestion::Bbr3Config::default();
    bbr.initial_window(BBR3_INITIAL_WINDOW)
        .loss_thresh(BBR3_LOSS_THRESH)
        .gate_lower_bounds_on_loss_thresh(BBR3_GATE_LOWER_BOUNDS);
    let controller: Arc<dyn noq::congestion::ControllerFactory + Send + Sync> = Arc::new(bbr);
    QuicTransportConfig::builder()
        .congestion_controller_factory(controller)
        .stream_receive_window(iroh::endpoint::VarInt::from_u32(STREAM_RECEIVE_WINDOW_BYTES))
        .datagram_send_buffer_size(DATAGRAM_BUFFER_BYTES)
        .datagram_receive_buffer_size(Some(DATAGRAM_BUFFER_BYTES))
        .default_path_keep_alive_interval(PATH_KEEP_ALIVE)
        .default_path_max_idle_timeout(PATH_IDLE)
        .max_idle_timeout(Some(
            iroh::endpoint::VarInt::from_u32(CONNECTION_IDLE_MS).into(),
        ))
        .build()
}

pub async fn bind_endpoint(
    cfg: MeshConfig,
    trust: &TrustStore,
) -> Result<(Endpoint, RelayState), String> {
    apply_dscp(cfg.dscp)?;
    let (relay_mode, relay_state) = build_relay_mode(trust, cfg.disable_relays, cfg.relay_token);
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let mut builder = Endpoint::builder(iroh::endpoint::presets::Empty)
        .crypto_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .secret_key(cfg.secret_key)
        .alpns(vec![RESCUE_ALPN.to_vec()])
        .relay_mode(relay_mode)
        .home_on_every_relay()
        .net_report_config(iroh::NetReportConfig::minimal())
        .transport_config(rescue_transport_config());
    if let Some(addr) = cfg.bind_addr {
        builder = builder
            .clear_ip_transports()
            .bind_addr(addr)
            .map_err(|e| e.to_string())?;
    }
    let ep = builder.bind().await.map_err(|e| e.to_string())?;
    Ok((ep, relay_state))
}

pub(crate) async fn serve(
    endpoint: Endpoint,
    mut relay_state: RelayState,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    ops: Arc<OpsContext>,
    mut shutdown: watch::Receiver<ShutdownMode>,
    mut direct_addrs_sync: DirectAddrsSyncState,
) -> ShutdownMode {
    let mut trim_tick = tokio::time::interval(TRIM_INTERVAL);
    trim_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    trim_tick.tick().await;

    let mut relay_tick = tokio::time::interval(RELAY_SYNC_INTERVAL);
    relay_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    relay_tick.tick().await;

    let stability_sleep = tokio::time::sleep(Duration::from_secs(STABILITY_WINDOW_SECS));
    tokio::pin!(stability_sleep);
    let mut elapsed_60s = false;
    let mut saw_connected_relay = endpoint_relay_healthy(&endpoint, &relay_state, &trust);
    let mut marked_stable = false;

    let handshake_slots = Arc::new(Semaphore::new(MAX_INCOMING_HANDSHAKES));
    let active_conn_slots = Arc::new(Semaphore::new(MAX_ACTIVE_CONNS));
    let reject_limiter = Arc::new(RejectAuditLimiter::new());

    let direct_policy = crate::direct::DirectDialPolicy {
        allow_loopback: relay_state.disabled,
    };
    let mut addr_watcher = endpoint.watch_addr();

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() != ShutdownMode::Running {
                    break;
                }
            }
            addr_res = addr_watcher.updated() => {
                if let Ok(next_addr) = addr_res {
                    let raw: Vec<String> = next_addr.ip_addrs().map(ToString::to_string).collect();
                    let next_direct = crate::direct::validate_direct_candidates(&raw, direct_policy).accepted;
                    direct_addrs_sync.maybe_sync(next_direct, Instant::now(), |addrs| {
                        crate::identity::write_direct_addrs(
                            &ops.data_dir,
                            &ops.rescue_id,
                            addrs,
                            now_ms(),
                        )
                    });
                }
            }
            _ = &mut stability_sleep, if !elapsed_60s => {
                elapsed_60s = true;
                if endpoint_relay_healthy(&endpoint, &relay_state, &trust) {
                    saw_connected_relay = true;
                }
                if saw_connected_relay && !marked_stable {
                    marked_stable = true;
                    mark_stable(&ops.data_dir, &ops.installed_version(), now_ms());
                }
            }
            _ = trim_tick.tick() => {
                linux_malloc_trim();
                let raw: Vec<String> = endpoint.addr().ip_addrs().map(ToString::to_string).collect();
                let next_direct = crate::direct::validate_direct_candidates(&raw, direct_policy).accepted;
                direct_addrs_sync.maybe_sync(next_direct, Instant::now(), |addrs| {
                    crate::identity::write_direct_addrs(
                        &ops.data_dir,
                        &ops.rescue_id,
                        addrs,
                        now_ms(),
                    )
                });
            }
            _ = relay_tick.tick() => {
                let token = crate::identity::read_relay_token(&ops.data_dir);
                let (ins, rem) = sync_endpoint_relays(&endpoint, &trust, &mut relay_state, token).await;
                if ins > 0 || rem > 0 {
                    eprintln!("stillfail-rescue: hot-reloaded relays (+{ins}/-{rem}, active={})", relay_state.active.len());
                }
                if !saw_connected_relay && endpoint_relay_healthy(&endpoint, &relay_state, &trust) {
                    saw_connected_relay = true;
                }
                if elapsed_60s && saw_connected_relay && !marked_stable {
                    marked_stable = true;
                    mark_stable(&ops.data_dir, &ops.installed_version(), now_ms());
                }
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else {
                    break;
                };
                let Ok(hs_permit) = handshake_slots.clone().try_acquire_owned() else {
                    // Handshake concurrency cap reached: drop without spawning to resist handshake floods.
                    drop(incoming);
                    continue;
                };
                let trust = trust.clone();
                let audit = audit.clone();
                let ops = ops.clone();
                let conn_slots = active_conn_slots.clone();
                let limiter = reject_limiter.clone();
                tokio::spawn(async move {
                    handle_incoming(incoming, hs_permit, conn_slots, trust, audit, limiter, ops).await;
                });
            }
        }
    }
    let mode = *shutdown.borrow();
    endpoint.close().await;
    mode
}

fn chosen_way(ways: &[(bool, bool, u64)]) -> Option<usize> {
    if let Some(i) = ways.iter().position(|w| w.0) {
        return Some(i);
    }
    let busiest = ways
        .iter()
        .enumerate()
        .filter(|(_, w)| w.2 > 0)
        .max_by_key(|(i, w)| (!w.1, w.2, std::cmp::Reverse(*i)));
    if let Some((i, _)) = busiest {
        return Some(i);
    }
    (ways.len() == 1 || (!ways.is_empty() && ways.iter().all(|w| !w.1))).then_some(0)
}

/// Classifies the active transport path of an iroh connection (`"direct"`, `"relay"`, or `"unknown"`),
/// matching `station/native/mesh/src/lib.rs`'s `chosen_way` semantics 1:1.
pub fn connection_path_kind(conn: &iroh::endpoint::Connection) -> &'static str {
    let paths = conn.paths();
    let ways: Vec<_> = paths.iter().collect();
    let summary: Vec<(bool, bool, u64)> = ways
        .iter()
        .map(|p| (p.is_selected(), p.is_relay(), p.stats().udp_tx.datagrams))
        .collect();
    match chosen_way(&summary) {
        Some(i) if ways[i].is_relay() => "relay",
        Some(_) => "direct",
        None => "unknown",
    }
}

fn record_rejected_audit(
    audit: &AuditLog,
    limiter: &RejectAuditLimiter,
    remote_id: &str,
    path: Option<&str>,
    op: &str,
    reason: &str,
) {
    if let Some(suppressed) = limiter.should_log(remote_id, Instant::now()) {
        let summary = if suppressed > 0 {
            Some(format!("suppressed={suppressed}"))
        } else {
            None
        };
        audit.record(AuditEntry {
            ts_ms: 0,
            remote_id,
            workspace: None,
            path,
            admitted: false,
            op,
            summary: summary.as_deref(),
            reason: None,
            ok: false,
            exit_code: None,
            ms: 0,
            error: Some(reason),
        });
    }
}

async fn handle_incoming(
    incoming: iroh::endpoint::Incoming,
    hs_permit: OwnedSemaphorePermit,
    conn_slots: Arc<Semaphore>,
    trust: Arc<TrustStore>,
    audit: Arc<AuditLog>,
    reject_limiter: Arc<RejectAuditLimiter>,
    ops: Arc<OpsContext>,
) {
    let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT, incoming).await {
        Ok(Ok(c)) => c,
        _ => {
            drop(hs_permit);
            return;
        }
    };
    let remote_id = hex::encode(conn.remote_id().as_bytes());
    let conn_path = connection_path_kind(&conn);
    let workspace = match trust.admit(&remote_id) {
        Admission::Allowed { workspace } => workspace,
        Admission::Denied(reason) => {
            drop(hs_permit);
            record_rejected_audit(&audit, &reject_limiter, &remote_id, Some(conn_path), "connect", reason);
            conn.close(403u32.into(), reason.as_bytes());
            return;
        }
    };
    drop(hs_permit);

    let Ok(_conn_permit) = conn_slots.try_acquire_owned() else {
        conn.close(503u32.into(), b"too many active connections");
        return;
    };

    audit.record(AuditEntry {
        ts_ms: 0,
        remote_id: &remote_id,
        workspace: Some(&workspace),
        path: Some(conn_path),
        admitted: true,
        op: "connect",
        summary: None,
        reason: None,
        ok: true,
        exit_code: None,
        ms: 0,
        error: None,
    });

    let stream_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_STREAMS_PER_CONN));
    loop {
        let (mut send, mut recv) = match conn.accept_bi().await {
            Ok(pair) => pair,
            Err(_) => break,
        };
        let stream_path = connection_path_kind(&conn);
        // Re-check admission on every stream so mid-connection revocation or rig downgrade takes effect immediately.
        let workspace = match trust.admit(&remote_id) {
            Admission::Allowed { workspace } => workspace,
            Admission::Denied(reason) => {
                record_rejected_audit(&audit, &reject_limiter, &remote_id, Some(stream_path), "stream", reason);
                let _ = write_response(&mut send, &crate::proto::ResponseHead::err(reason), &[]).await;
                let _ = send.finish();
                conn.close(403u32.into(), reason.as_bytes());
                break;
            }
        };
        let Ok(permit) = stream_slots.clone().acquire_owned().await else {
            break;
        };
        let remote_id = remote_id.clone();
        let audit = audit.clone();
        let ops = ops.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let t0 = Instant::now();
            let req_res = tokio::time::timeout(STREAM_IO_TIMEOUT, read_request(&mut recv)).await;
            match req_res {
                Ok(Ok((head, body))) => {
                    let op_name = head.op.clone();
                    let req_reason: Option<String> = head
                        .args
                        .get("reason")
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(512).collect());
                    let outcome = dispatch(&ops, head, body).await;
                    let ms = t0.elapsed().as_millis() as u64;
                    audit.record(AuditEntry {
                        ts_ms: 0,
                        remote_id: &remote_id,
                        workspace: Some(&workspace),
                        path: Some(stream_path),
                        admitted: true,
                        op: &op_name,
                        summary: outcome.summary.as_deref(),
                        reason: req_reason.as_deref(),
                        ok: outcome.head.ok,
                        exit_code: outcome.exit_code,
                        ms,
                        error: outcome.head.error.as_deref(),
                    });
                    let _ = write_response(&mut send, &outcome.head, &outcome.body).await;
                    let _ = send.finish();
                }
                Ok(Err(e)) => {
                    let msg = e.to_string();
                    audit.record(AuditEntry {
                        ts_ms: 0,
                        remote_id: &remote_id,
                        workspace: Some(&workspace),
                        path: Some(stream_path),
                        admitted: true,
                        op: "decode",
                        summary: None,
                        reason: None,
                        ok: false,
                        exit_code: None,
                        ms: t0.elapsed().as_millis() as u64,
                        error: Some(&msg),
                    });
                    let _ = write_response(&mut send, &crate::proto::ResponseHead::err(msg), &[]).await;
                    let _ = send.finish();
                }
                Err(_) => {
                    let _ = send.reset(1u32.into());
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::load_or_create_identity;
    use crate::proto::{RequestHead, read_response, write_request};
    use crate::trust::{TRUST_VERSION, TrustSnapshot, WorkspaceTrust};
    use iroh::EndpointAddr;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-mesh-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();
        dir
    }

    async fn call_rescue(
        cli: &Endpoint,
        addr: EndpointAddr,
        op: &str,
        args: serde_json::Value,
        body: &[u8],
    ) -> Result<(crate::proto::ResponseHead, Vec<u8>), String> {
        let conn = cli.connect(addr, RESCUE_ALPN).await.map_err(|e| e.to_string())?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        write_request(
            &mut send,
            &RequestHead {
                op: op.to_string(),
                args,
                body_len: body.len(),
            },
            body,
        )
        .await
        .map_err(|e| e.to_string())?;
        send.finish().map_err(|e| e.to_string())?;
        let resp = read_response(&mut recv).await.map_err(|e| e.to_string())?;
        conn.close(0u32.into(), b"done");
        Ok(resp)
    }

    #[tokio::test]
    async fn e2e_admits_authorized_peer_and_refuses_stranger_and_rig() {
        let data = temp_data("e2e");
        let (srv_key, srv_rescue_id) = load_or_create_identity(&data).unwrap();
        let peer_key = SecretKey::from_bytes(&[0x22u8; 32]);
        let peer_id = hex::encode(peer_key.public().as_bytes());
        let stranger_key = SecretKey::from_bytes(&[0x33u8; 32]);
        let station_self_id = hex::encode([0x11u8; 32]);

        let snap = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1_795_898_000_000,
            station_id: station_self_id.clone(),
            workspaces: vec![WorkspaceTrust {
                id: "ws-e2e".into(),
                rig: false,
                safe_mode: true,
                allowed_peers: vec![peer_id.clone()],
                relays: vec![],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap).unwrap()).unwrap();

        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(data.clone(), srv_rescue_id.clone(), "0.1.0-test"));
        let (srv_ep, srv_relays) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let srv_addr = srv_ep.addr();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(
            srv_ep,
            srv_relays,
            trust.clone(),
            audit.clone(),
            ops.clone(),
            rx,
            DirectAddrsSyncState::new(),
        ));

        // 1. Authorized peer dials and executes ping + diag + exec.
        let cli_ok = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();
        let (ping_h, _) = call_rescue(&cli_ok, srv_addr.clone(), "ping", json!({}), &[]).await.unwrap();
        assert!(ping_h.ok);
        assert_eq!(ping_h.result.unwrap()["rescueId"], srv_rescue_id);

        let (exec_h, _) = call_rescue(
            &cli_ok,
            srv_addr.clone(),
            "exec",
            json!({ "command": "printf 'rescued-ok'", "timeoutMs": 5000, "reason": "primary db wedged" }),
            &[],
        )
        .await
        .unwrap();
        assert!(exec_h.ok);
        assert_eq!(exec_h.result.unwrap()["stdout"], "rescued-ok");

        // 2. Unauthorized stranger is refused and audited.
        let cli_bad = Endpoint::builder(Minimal)
            .secret_key(stranger_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();
        let bad_res = call_rescue(&cli_bad, srv_addr.clone(), "ping", json!({}), &[]).await;
        assert!(bad_res.is_err(), "stranger must be refused");

        // 3. Keep an already-open connection across trust revocation (rig=true):
        //    the next stream on the SAME existing connection must be refused immediately.
        let persistent_conn = cli_ok.connect(srv_addr.clone(), RESCUE_ALPN).await.unwrap();
        {
            let (mut s, mut r) = persistent_conn.open_bi().await.unwrap();
            write_request(&mut s, &RequestHead { op: "ping".into(), args: json!({}), body_len: 0 }, &[]).await.unwrap();
            s.finish().unwrap();
            let (h, _) = read_response(&mut r).await.unwrap();
            assert!(h.ok);
        }

        let mut rig_snap = snap.clone();
        rig_snap.workspaces[0].rig = true;
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&rig_snap).unwrap()).unwrap();

        // Next stream on the already-open connection must be denied (either error response or closed conn).
        let mid_conn_refused = match persistent_conn.open_bi().await {
            Err(_) => true,
            Ok((mut s, mut r)) => {
                let _ = write_request(&mut s, &RequestHead { op: "ping".into(), args: json!({}), body_len: 0 }, &[]).await;
                let _ = s.finish();
                match read_response(&mut r).await {
                    Ok((h, _)) => !h.ok,
                    Err(_) => true,
                }
            }
        };
        assert!(mid_conn_refused, "existing connection must be refused once trust.json revokes peer");
        persistent_conn.close(0u32.into(), b"done");

        // Fresh connection is also refused.
        let rig_res = call_rescue(&cli_ok, srv_addr.clone(), "ping", json!({}), &[]).await;
        assert!(rig_res.is_err(), "rig workspace must refuse peer");

        cli_ok.close().await;
        cli_bad.close().await;
        let _ = tx.send(ShutdownMode::Exit);
        let _ = srv_task.await;

        let audit_text = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
        assert!(audit_text.contains("\"op\":\"exec\""));
        assert!(audit_text.contains("\"reason\":\"primary db wedged\""));
        assert!(audit_text.contains("\"admitted\":false"));
        assert!(audit_text.contains("rig workspace refused"));

        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn hot_reloads_endpoint_relays_when_trust_json_changes() {
        let data = temp_data("relay-reload");
        let (srv_key, _) = load_or_create_identity(&data).unwrap();
        let peer_id = hex::encode([0x22u8; 32]);
        let self_id = hex::encode([0x11u8; 32]);

        let snap1 = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1,
            station_id: self_id.clone(),
            workspaces: vec![WorkspaceTrust {
                id: "ws-r".into(),
                rig: false,
                safe_mode: false,
                allowed_peers: vec![peer_id.clone()],
                relays: vec!["https://relay-one.example.invalid/".into()],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap1).unwrap()).unwrap();
        let trust = Arc::new(TrustStore::new(&data));
        let (ep, mut relay_state) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: false,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        assert_eq!(relay_state.active.len(), 1);

        // Update trust.json: swap relay-one -> relay-two + relay-three.
        let snap2 = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 2,
            station_id: self_id,
            workspaces: vec![WorkspaceTrust {
                id: "ws-r".into(),
                rig: false,
                safe_mode: false,
                allowed_peers: vec![peer_id],
                relays: vec![
                    "https://relay-two.example.invalid/".into(),
                    "https://relay-three.example.invalid/".into(),
                ],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap2).unwrap()).unwrap();
        let (ins, rem) = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!(ins, 2);
        assert_eq!(rem, 1);
        assert_eq!(relay_state.active.len(), 2);

        // Second sync with unchanged trust.json is a no-op.
        let (ins2, rem2) = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!((ins2, rem2), (0, 0));

        // Unreachable custom relays must not report relay-healthy (prevents premature stability mark).
        assert!(!endpoint_relay_healthy(&ep, &relay_state, &trust));

        // A relay token the station handed on (`identity::read_relay_token`) goes to every relay kept, those added
        // after too; none read (the file gone) leaves the one held.
        let two: RelayUrl = "https://relay-two.example.invalid/".parse().unwrap();
        let token_on = |url: RelayUrl| {
            let ep = ep.clone();
            async move {
                let config = ep.remove_relay(&url).await.unwrap();
                ep.insert_relay(url, config.clone()).await;
                config.auth_token.clone()
            }
        };
        assert_eq!(token_on(two.clone()).await, None);
        let (ins3, rem3) = sync_endpoint_relays(&ep, &trust, &mut relay_state, Some("h.p.s~sig".into())).await;
        assert_eq!((ins3, rem3), (0, 0));
        assert_eq!(token_on(two.clone()).await.as_deref(), Some("h.p.s~sig"));
        let _ = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!(relay_state.token.as_deref(), Some("h.p.s~sig"));
        let snap3 = TrustSnapshot { updated_at: 3, workspaces: vec![WorkspaceTrust { relays: vec!["https://relay-two.example.invalid/".into(), "https://relay-four.example.invalid/".into()], ..snap1.workspaces[0].clone() }], ..snap1.clone() };
        fs::write(data.join("rescue/trust.json"), serde_json::to_string(&snap3).unwrap()).unwrap();
        let _ = sync_endpoint_relays(&ep, &trust, &mut relay_state, None).await;
        assert_eq!(token_on("https://relay-four.example.invalid/".parse().unwrap()).await.as_deref(), Some("h.p.s~sig"));

        ep.close().await;
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn reject_audit_limiter_throttles_per_peer_and_caps_map() {
        let limiter = RejectAuditLimiter::new();
        let t0 = Instant::now();
        assert_eq!(limiter.should_log("peer-a", t0), Some(0));
        assert_eq!(limiter.should_log("peer-a", t0 + Duration::from_secs(1)), None);
        assert_eq!(limiter.should_log("peer-a", t0 + Duration::from_secs(59)), None);
        assert_eq!(limiter.should_log("peer-a", t0 + Duration::from_secs(61)), Some(2));
        // Flooding distinct peer IDs stays bounded by REJECT_AUDIT_MAX_PEERS.
        for i in 0..(REJECT_AUDIT_MAX_PEERS + 50) {
            let _ = limiter.should_log(&format!("flood-{i}"), t0 + Duration::from_secs(62));
        }
        assert!(limiter.inner.lock().unwrap().len() <= REJECT_AUDIT_MAX_PEERS);
    }

    #[test]
    fn transport_constants_match_station_mesh_lib_rs() {
        fn eval_mul_expr(expr: &str) -> u64 {
            expr.split('*')
                .map(|part| {
                    part.trim()
                        .replace('_', "")
                        .parse::<u64>()
                        .unwrap_or_else(|e| panic!("failed to parse u64 factor '{part}' in '{expr}': {e}"))
                })
                .product()
        }

        fn extract_between<'a>(haystack: &'a str, start: &str, end: &str) -> &'a str {
            let after = haystack
                .split_once(start)
                .unwrap_or_else(|| panic!("missing '{start}' in station/native/mesh/src/lib.rs"))
                .1;
            after
                .split_once(end)
                .unwrap_or_else(|| panic!("missing closing '{end}' after '{start}'"))
                .0
                .trim()
        }

        let mesh_src_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../mesh/src/lib.rs");
        let mesh_src = fs::read_to_string(&mesh_src_path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", mesh_src_path.display()));

        // Parse top-level transport constants directly from `station/native/mesh/src/lib.rs`
        // and assert exact equality with rescue's compiled constants (no duplicate hardcoded literals).
        let mesh_path_keep_alive_secs = eval_mul_expr(extract_between(
            &mesh_src,
            "const PATH_KEEP_ALIVE: Duration = Duration::from_secs(",
            ");",
        ));
        let mesh_path_idle_secs = eval_mul_expr(extract_between(
            &mesh_src,
            "const PATH_IDLE: Duration = Duration::from_secs(",
            ");",
        ));
        let mesh_conn_idle_ms = eval_mul_expr(extract_between(
            &mesh_src,
            "const CONNECTION_IDLE_MS: u32 = ",
            ";",
        ));
        assert_eq!(PATH_KEEP_ALIVE, Duration::from_secs(mesh_path_keep_alive_secs));
        assert_eq!(PATH_IDLE, Duration::from_secs(mesh_path_idle_secs));
        assert_eq!(CONNECTION_IDLE_MS as u64, mesh_conn_idle_ms);

        // Parse the `"bbr"` branch + `QuicTransportConfig::builder()` chain from `fn transport`.
        let bbr_block = extract_between(&mesh_src, "\"bbr\" => {", "Arc::new(config)");
        assert!(
            bbr_block.contains("Bbr3Config::default()"),
            "mesh/src/lib.rs bbr branch must use Bbr3Config::default()"
        );
        let mesh_bbr_init_win = eval_mul_expr(extract_between(bbr_block, ".initial_window(", ")"));
        let mesh_bbr_loss_thresh: f64 = extract_between(bbr_block, ".loss_thresh(", ")")
            .parse()
            .expect("parse mesh loss_thresh f64");
        let mesh_bbr_gate: bool = extract_between(bbr_block, ".gate_lower_bounds_on_loss_thresh(", ")")
            .parse()
            .expect("parse mesh gate_lower_bounds_on_loss_thresh bool");
        assert_eq!(BBR3_INITIAL_WINDOW, mesh_bbr_init_win);
        assert!((BBR3_LOSS_THRESH - mesh_bbr_loss_thresh).abs() < f64::EPSILON);
        assert_eq!(BBR3_GATE_LOWER_BOUNDS, mesh_bbr_gate);

        let builder_block = extract_between(&mesh_src, "Ok(QuicTransportConfig::builder()", ".build())");
        let mesh_stream_win = eval_mul_expr(extract_between(
            builder_block,
            ".stream_receive_window(iroh::endpoint::VarInt::from_u32(",
            "))",
        ));
        let mesh_dgram_send = eval_mul_expr(extract_between(
            builder_block,
            ".datagram_send_buffer_size(",
            ")",
        ));
        let mesh_dgram_recv = eval_mul_expr(extract_between(
            builder_block,
            ".datagram_receive_buffer_size(Some(",
            "))",
        ));
        assert_eq!(STREAM_RECEIVE_WINDOW_BYTES as u64, mesh_stream_win);
        assert_eq!(DATAGRAM_BUFFER_BYTES as u64, mesh_dgram_send);
        assert_eq!(DATAGRAM_BUFFER_BYTES as u64, mesh_dgram_recv);
        assert!(builder_block.contains(".default_path_keep_alive_interval(PATH_KEEP_ALIVE)"));
        assert!(builder_block.contains(".default_path_max_idle_timeout(PATH_IDLE)"));
        assert!(builder_block.contains(".max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(CONNECTION_IDLE_MS).into()))"));

        // Smoke-build the QuicTransportConfig to confirm all builder settings are valid.
        let _cfg = rescue_transport_config();
    }

    #[test]
    fn direct_addrs_sync_refreshes_written_at_after_6h_without_churn() {
        let data = temp_data("direct-refresh");
        let rescue_id = hex::encode([0x44u8; 32]);
        let addrs: Vec<SocketAddr> = vec!["198.51.100.10:4242".parse().unwrap()];
        let t0 = Instant::now();
        let wall0: u64 = 1_795_900_000_000;

        let mut state = DirectAddrsSyncState::new();
        let mut writes = 0usize;
        assert!(state.maybe_sync(addrs.clone(), t0, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall0)
        }));
        assert_eq!(writes, 1);

        // Before 6h with unchanged addresses: no disk write.
        let before_6h = t0 + DIRECT_ADDRS_REFRESH_INTERVAL - Duration::from_secs(1);
        let wrote = state.maybe_sync(addrs.clone(), before_6h, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall0 + 1000)
        });
        assert!(!wrote);
        assert_eq!(writes, 1);

        // At >= 6h with unchanged addresses: refreshes writtenAtMs to prove daemon liveness.
        let at_6h = t0 + DIRECT_ADDRS_REFRESH_INTERVAL;
        let wall_6h = wall0 + DIRECT_ADDRS_REFRESH_INTERVAL.as_millis() as u64;
        let wrote = state.maybe_sync(addrs.clone(), at_6h, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall_6h)
        });
        assert!(wrote);
        assert_eq!(writes, 2);
        let parsed: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(crate::identity::direct_addrs_path(&data)).unwrap(),
        )
        .unwrap();
        assert_eq!(parsed["writtenAtMs"].as_u64(), Some(wall_6h));

        // Immediately after refresh (e.g. next 60s trim_tick): no churn.
        let wrote = state.maybe_sync(addrs.clone(), at_6h + TRIM_INTERVAL, |a| {
            writes += 1;
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall_6h + 60_000)
        });
        assert!(!wrote);
        assert_eq!(writes, 2);

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn direct_addrs_sync_does_not_advance_state_on_write_error_and_retries() {
        let addrs_v1: Vec<SocketAddr> = vec!["198.51.100.10:4242".parse().unwrap()];
        let addrs_v2: Vec<SocketAddr> = vec!["198.51.100.20:4242".parse().unwrap()];
        let t0 = Instant::now();
        let mut state = DirectAddrsSyncState::new();
        assert!(state.maybe_sync(addrs_v1.clone(), t0, |_| Ok::<(), &str>(())));

        // Address change fails to write: memory state must stay at addrs_v1 / Some(t0).
        let t1 = t0 + TRIM_INTERVAL;
        let wrote = state.maybe_sync(addrs_v2.clone(), t1, |_| Err::<(), &str>("disk full"));
        assert!(!wrote);
        assert_eq!(state.last_addrs, addrs_v1);
        assert_eq!(state.last_written, Some(t0));

        // Next tick retries with addrs_v2 and succeeds: memory state advances.
        let t2 = t1 + TRIM_INTERVAL;
        let mut seen = Vec::new();
        let wrote = state.maybe_sync(addrs_v2.clone(), t2, |a| {
            seen.extend_from_slice(a);
            Ok::<(), &str>(())
        });
        assert!(wrote);
        assert_eq!(seen, addrs_v2);
        assert_eq!(state.last_addrs, addrs_v2);
        assert_eq!(state.last_written, Some(t2));

        // Periodic 6h refresh fails to write: last_written must stay at Some(t2) so next tick retries.
        let t3 = t2 + DIRECT_ADDRS_REFRESH_INTERVAL;
        let wrote = state.maybe_sync(addrs_v2.clone(), t3, |_| Err::<(), &str>("io timeout"));
        assert!(!wrote);
        assert_eq!(state.last_written, Some(t2));

        let t4 = t3 + TRIM_INTERVAL;
        let wrote = state.maybe_sync(addrs_v2.clone(), t4, |_| Ok::<(), &str>(()));
        assert!(wrote);
        assert_eq!(state.last_written, Some(t4));
    }

    #[test]
    fn direct_addrs_sync_initial_write_failure_retries_on_next_tick_with_unchanged_addrs() {
        let data = temp_data("direct-init-retry");
        let rescue_id = hex::encode([0x55u8; 32]);
        let addrs: Vec<SocketAddr> = vec!["198.51.100.30:4242".parse().unwrap()];
        let t0 = Instant::now();
        let wall1: u64 = 1_795_900_060_000;
        let mut state = DirectAddrsSyncState::new();

        // Initial startup write fails: last_written remains None.
        let wrote = state.maybe_sync(addrs.clone(), t0, |_| Err::<(), &str>("disk temporarily ro"));
        assert!(!wrote);
        assert_eq!(state.last_written, None);
        assert!(!crate::identity::direct_addrs_path(&data).exists());

        // One minute later (well before 6h) with unchanged addresses and disk recovered: retries immediately.
        let t1 = t0 + TRIM_INTERVAL;
        let wrote = state.maybe_sync(addrs.clone(), t1, |a| {
            crate::identity::write_direct_addrs(&data, &rescue_id, a, wall1)
        });
        assert!(wrote);
        assert_eq!(state.last_addrs, addrs);
        assert_eq!(state.last_written, Some(t1));
        let parsed: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(crate::identity::direct_addrs_path(&data)).unwrap(),
        )
        .unwrap();
        assert_eq!(parsed["writtenAtMs"].as_u64(), Some(wall1));

        // Subsequent tick with unchanged addresses does not churn.
        let wrote = state.maybe_sync(addrs.clone(), t1 + TRIM_INTERVAL, |_| Ok::<(), &str>(()));
        assert!(!wrote);

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn parse_dscp_env_accepts_valid_range_and_rejects_invalid() {
        use std::ffi::OsStr;

        assert_eq!(parse_dscp_env(None), Ok(None));
        for (raw, expected) in [("1", 1), ("43", 43), ("63", 63)] {
            let res = parse_dscp_env(Some(OsStr::new(raw)));
            if cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
                assert_eq!(res, Ok(Some(expected)));
            } else {
                assert!(res.is_err(), "expected unsupported-platform error for {raw:?}");
            }
        }
        for bad in ["", "0", "64", "999", "43a", "-1", " 43", "0043"] {
            assert!(parse_dscp_env(Some(OsStr::new(bad))).is_err(), "expected error for {bad:?}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let non_utf8 = OsStr::from_bytes(&[0xff, 0xfe]);
            assert!(parse_dscp_env(Some(non_utf8)).is_err());
        }
    }

    #[test]
    fn validate_dscp_checks_range_and_platform() {
        assert!(validate_dscp(0).is_err());
        assert!(validate_dscp(64).is_err());
        assert!(validate_dscp(u32::MAX).is_err());
        if cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
            assert_eq!(validate_dscp(1), Ok(1));
            assert_eq!(validate_dscp(43), Ok(43));
            assert_eq!(validate_dscp(63), Ok(63));
        } else {
            assert!(validate_dscp(43).is_err());
        }
    }

    #[test]
    fn relay_config_disables_qad_and_preserves_auth_token() {
        let url: RelayUrl = "https://relay.example.test/".parse().unwrap();
        let bare = relay_config(&url, None);
        assert!(bare.quic.is_none());
        assert_eq!(bare.auth_token, None);

        let authed = relay_config(&url, Some("h.p.s~sig"));
        assert!(authed.quic.is_none());
        assert_eq!(authed.auth_token.as_deref(), Some("h.p.s~sig"));
    }

    #[test]
    fn rescue_tls_provider_prefers_x25519mlkem768_with_x25519_fallback() {
        let provider = rustls::crypto::aws_lc_rs::default_provider();
        let names: Vec<rustls::NamedGroup> =
            provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(names.first().copied(), Some(rustls::NamedGroup::X25519MLKEM768));
        assert_eq!(names.get(1).copied(), Some(rustls::NamedGroup::X25519));
    }
}
