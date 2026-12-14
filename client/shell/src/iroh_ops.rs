//! Iroh mesh endpoints, connections, relays, and DHT/path inspection (`iroh.*`, `conn.*`, `dht.said`).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use iroh::endpoint::{Connection, QuicTransportConfig};
#[cfg(test)]
use iroh::endpoint::presets::Minimal;
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey, Watcher};
use serde_json::{Value, json};

use crate::istream::Halves;
use crate::{Answer, Done, Handle, Inner, err, id_of, keep, mesh, str_of};

const MDNS_SERVICE: &str = "stillfail";

/// The nodes a DHT starts from: n0-mainline's defaults, with ours (cloud/dht-node, on the relays' machines) in place of relay.pkarr.org.
fn dht() -> n0_mainline::DhtBuilder {
    let mut dht = n0_mainline::DhtBuilder::default();
    dht.bootstrap(&[
        "router.bittorrent.com:6881",
        "dht.transmissionbt.com:6881",
        "dht.libtorrent.org:25401",
        "39.105.157.122:6881",
        "47.79.40.84:6881",
        "120.24.233.158:6881",
    ]);
    dht
}

/// The connections coming to an endpoint whose handshakes are done, as each finishes (`iroh.accept`), once one was
/// first asked for.
pub(crate) type Accepted = Arc<tokio::sync::Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<Connection>>>>;

/// What an endpoint keeps beside iroh's own: the connections whose handshakes are done (`iroh.accept`); a station's
/// keepers on relays it is not home on (`iroh.keep`), and those it is home on (bound with); the next connections to come
/// held unanswered, not even their handshake (`iroh.holdIncoming`), and those held.
#[derive(Default)]
pub(crate) struct Kept {
    pub(crate) mesh: mesh::Scopes,
    pub(crate) accepted: Accepted,
    pub(crate) keepers: Mutex<HashMap<String, tokio::task::JoinHandle<()>>>,
    /// The relays it was bound with, and those of them it is home on now (one removed is home no more: a keeper is
    /// wanted there once it is kept on it again, unless it is inserted again first, home again).
    pub(crate) bound: Vec<RelayUrl>,
    pub(crate) homes: Mutex<Vec<RelayUrl>>,
    /// Latest forwarding entrances (`(entry, relay)`), serialized across `iroh.setRelayEntries` and `iroh.insertRelay`
    /// so concurrent calls cannot overwrite newer entries with a stale `RelayConfig`.
    pub(crate) entries: tokio::sync::Mutex<Vec<(RelayUrl, RelayUrl)>>,
    /// The relay token still.fail's relays ask of this endpoint (cloud/src/grants.ts `signRelayToken`), bound with
    /// (`relayToken`) or the latest an `iroh.insertRelay` brought: every relay config made here carries it. Not given
    /// to iroh's public relays (`iroh.publicRelays`), which are not still.fail's.
    pub(crate) relay_token: Mutex<Option<String>>,
    pub(crate) held: Mutex<(u32, Vec<iroh::endpoint::Incoming>)>,
    /// Relay URLs permitted in DHT/mDNS address lookup responses for `lookup: true` client endpoints.
    pub(crate) lookup_relays: Option<Arc<RwLock<BTreeSet<RelayUrl>>>>,
    /// Whether relays configured on this endpoint enable QUIC address discovery (`true` for stations, `false` for `lookup: true` clients).
    pub(crate) qad: bool,
    /// Closed (`iroh.close`, set as its close starts): no accepting, keeper, connection or other operation is started
    /// on it any more.
    pub(crate) closed: AtomicBool,
    /// Told as its close starts: each operation still going on it (`Kept::guarded_with`) is cancelled.
    pub(crate) closing: tokio::sync::watch::Sender<bool>,
    /// Held (read) by each operation that holds the endpoint while it waits (`Inner::endpoint_op`), taken before the
    /// endpoint is cloned for it; its close takes it (write) once all have let go.
    pub(crate) ops: Arc<tokio::sync::RwLock<()>>,
    /// Its close done (its handle let go or made `Unbound`): a second `iroh.close` of it answers once this is.
    pub(crate) closed_done: tokio::sync::watch::Sender<bool>,
    /// Keepers `iroh.keep` stopped (aborted), each holding the endpoint till its task has ended: its close awaits them.
    pub(crate) retired_keepers: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// The task accepting its connections (`iroh.accept`), apart from `accepted`, whose lock an `iroh.accept` holds while
    /// it waits for one.
    pub(crate) accept_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// The watches of its connections kept for the core (`keep_conn`), each letting its connection go once it closes.
    pub(crate) conns: Mutex<HashMap<u64, tokio::task::JoinHandle<()>>>,
}

impl Kept {
    /// Closes `endpoint` and returns once nothing of it is left: every task here that holds a clone of it, or of what
    /// holds its sockets (an `Incoming` held or in its handshake, a connection kept for the core), has ended. Each such
    /// clone keeps its UDP sockets open; left to end on their own after this answered, a bind at once on the same fixed
    /// port (a station's front binding again, `fixed_port`) failed with `EADDRINUSE` (`Failed to bind sockets`).
    async fn close(&self, endpoint: Endpoint) {
        // Set before the locks below are taken, each of them checked under its lock: what starts after is refused.
        self.closed.store(true, Ordering::SeqCst);
        // Each operation still holding the endpoint is cancelled, and let go of it before this goes on.
        self.closing.send_replace(true);
        drop(self.ops.write().await);
        self.mesh.clear().await;
        let mut keepers: Vec<_> = self.keepers.lock().unwrap().drain().map(|(_, task)| task).collect();
        keepers.append(&mut self.retired_keepers.lock().unwrap());
        for task in &keepers {
            task.abort();
        }
        let accepting = self.accept_task.lock().unwrap().take();
        // `endpoint.accept()` answers None from here, ending the accepting task, which ends its handshakes.
        endpoint.close().await;
        drop(endpoint);
        if let Some(task) = accepting {
            let _ = task.await;
        }
        for task in keepers {
            let _ = task.await;
        }
        *self.held.lock().unwrap() = (0, Vec::new());
        // Each closed with the endpoint: its watch lets it go (`release_conn`) and ends.
        let conns: Vec<_> = self.conns.lock().unwrap().drain().map(|(_, task)| task).collect();
        for task in conns {
            let _ = task.await;
        }
        // Handshakes done but not yet taken by an `iroh.accept`; one waiting found the channel ended and let go of it.
        self.accepted.lock().await.take();
    }

    /// `work` (an operation that holds the endpoint, given it with `permit`, `Inner::endpoint_op`'s), cancelled as its
    /// close starts: its close goes on only once each has let go of the endpoint (`ops`), however long the work would
    /// have waited (`iroh.online` with no relay answering, a dial never done).
    async fn guarded_with<T>(&self, permit: tokio::sync::OwnedRwLockReadGuard<()>, work: impl std::future::Future<Output = Result<T, String>>) -> Result<T, String> {
        let mut closing = self.closing.subscribe();
        // (`work`, and the endpoint in it, dropped before `permit`)
        let done = tokio::select! {
            biased;
            _ = closing.wait_for(|closing| *closing) => Err(ENDPOINT_CLOSED.into()),
            done = work => done,
        };
        drop(permit);
        done
    }
}

/// Tells a second `iroh.close` of an endpoint that the first is done (`closed_done`) as it goes, however it goes: the
/// first cancelled half way would leave the second waiting for good.
struct DoneOnDrop<'a>(&'a tokio::sync::watch::Sender<bool>);

impl Drop for DoneOnDrop<'_> {
    fn drop(&mut self) {
        self.0.send_replace(true);
    }
}

/// An endpoint for an operation that holds it while it waits, with its permit (`Kept::ops`, read) taken first.
type EndpointOp = (Endpoint, Arc<Kept>, tokio::sync::OwnedRwLockReadGuard<()>);

/// What an operation on an endpoint closed, or closing, answers.
const ENDPOINT_CLOSED: &str = "the endpoint is closed";

/// Whether a bind at `asked` would take the address an endpoint closed here was bound at (`at`): the same family and
/// port, the same address or either unspecified, and on IPv6 the same scope (one network interface's).
fn same_bind_addr(at: std::net::SocketAddr, asked: std::net::SocketAddr) -> bool {
    use std::net::SocketAddr::{V4, V6};
    let ips = |a: std::net::IpAddr, b: std::net::IpAddr| a == b || a.is_unspecified() || b.is_unspecified();
    match (at, asked) {
        (V4(at), V4(asked)) => at.port() == asked.port() && ips((*at.ip()).into(), (*asked.ip()).into()),
        // (an unspecified address is every interface's, whatever scope; two others the same only on one interface)
        (V6(at), V6(asked)) => at.port() == asked.port() && (at.ip().is_unspecified() || asked.ip().is_unspecified() || (at.ip() == asked.ip() && at.scope_id() == asked.scope_id())),
        _ => false,
    }
}

/// The most addresses `RECENTLY_CLOSED` keeps (the oldest let go first).
const CLOSED_MOST: usize = 64;

/// Notes the addresses an endpoint closed here was bound at, now (`RECENTLY_CLOSED`): each once, those past
/// `CLOSED_LATELY` forgotten, `CLOSED_MOST` at most.
fn note_closed(bound: impl IntoIterator<Item = std::net::SocketAddr>) {
    let now = std::time::Instant::now();
    let mut closed = RECENTLY_CLOSED.lock().unwrap();
    closed.retain(|(_, at)| at.elapsed() < CLOSED_LATELY);
    for addr in bound {
        closed.retain(|(was, _)| *was != addr);
        closed.push((addr, now));
    }
    let over = closed.len().saturating_sub(CLOSED_MOST);
    closed.drain(..over);
}

/// The addresses of endpoints closed here (`iroh.close`) lately, each with when its close answered: what is bound again
/// at one of them (a station's front at its fixed port) may find it held a moment longer by iroh itself.
/// `Kept::close` lets go of every clone of the endpoint this shell holds, but iroh's own close (the fork's `9d1903e`)
/// returns with three of its tasks still holding a `noq::Endpoint` clone, whose state owns the UDP sockets, each ending
/// on its own a few milliseconds later: the net report the direct addresses' update spawns, cancelled but not awaited
/// (`iroh/src/socket.rs:850`); the report generator's actor, aborted on drop (`iroh/src/net_report/reportgen.rs:141`);
/// and the socket's actor, given 100 ms and then aborted (`iroh/src/socket.rs:1246-1262`). An endpoint of iroh's alone,
/// closed and dropped, left its fixed port held 3 times in 180 for 0-2 ms (2026-11-26). Gone once iroh's close awaits
/// those.
static RECENTLY_CLOSED: Mutex<Vec<(std::net::SocketAddr, std::time::Instant)>> = Mutex::new(Vec::new());
/// How long after its close an address is taken as one of ours (`RECENTLY_CLOSED`).
const CLOSED_LATELY: std::time::Duration = std::time::Duration::from_secs(2);
/// A bind at an address of ours found in use is tried again this often, for this long at most: iroh lets go of it within
/// milliseconds, and a port another program holds fails at once.
const BIND_AGAIN_EVERY: std::time::Duration = std::time::Duration::from_millis(5);
const BIND_AGAIN_FOR: std::time::Duration = std::time::Duration::from_millis(500);

/// Whether `asked` (a bind's fixed address) is one an endpoint closed here was bound at lately: the same port, the same
/// address or either unspecified. Those past `CLOSED_LATELY` are forgotten.
pub(crate) fn closed_lately(asked: std::net::SocketAddr) -> bool {
    let mut closed = RECENTLY_CLOSED.lock().unwrap();
    closed.retain(|(_, at)| at.elapsed() < CLOSED_LATELY);
    closed.iter().any(|(at, _)| same_bind_addr(*at, asked))
}

/// The addresses an endpoint was just bound at, no longer taken as ones closed here (`RECENTLY_CLOSED`): by what it
/// holds, not what was asked (one of relays alone holds no address).
fn forget_closed(bound: &[std::net::SocketAddr]) {
    RECENTLY_CLOSED.lock().unwrap().retain(|(at, _)| !bound.iter().any(|b| same_bind_addr(*at, *b)));
}

/// Whether a bind failed for its address being in use (`EADDRINUSE`), as the error's sources say.
fn in_use(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut at = Some(error);
    while let Some(error) = at {
        if error.downcast_ref::<std::io::Error>().is_some_and(|e| e.kind() == std::io::ErrorKind::AddrInUse) {
            return true;
        }
        at = error.source();
    }
    false
}

/// `bind` (its error said with whether the address was in use), tried again while the fixed address `asked` is in use
/// and one of ours closed lately (`closed_lately`), every `BIND_AGAIN_EVERY` for `BIND_AGAIN_FOR` at most; a port
/// another program holds, or no fixed port, fails at once.
async fn bind_again_closed<T, F: std::future::Future<Output = Result<T, (bool, String)>>>(asked: Option<std::net::SocketAddr>, bind: impl Fn() -> F) -> Result<T, String> {
    let started = tokio::time::Instant::now();
    let mut again = 0u32;
    loop {
        match bind().await {
            Ok(bound) => {
                if again > 0 {
                    crate::log::info(&format!("mesh: {} held a moment after an endpoint here closed, bound at the {} try, after {} ms", asked.map(|a| a.to_string()).unwrap_or_default(), again + 1, started.elapsed().as_millis()));
                }
                return Ok(bound);
            }
            Err((true, _)) if asked.is_some_and(|a| a.port() != 0 && closed_lately(a)) && started.elapsed() < BIND_AGAIN_FOR => {
                again += 1;
                // timer: a retry after a failure (the port iroh lets go of a moment after its close), with a deadline.
                tokio::time::sleep(BIND_AGAIN_EVERY).await;
            }
            Err((_, error)) => return Err(error),
        }
    }
}

/// Accepts what comes to `endpoint`, each handshake side by side, till it closes; then its handshakes still going are
/// ended before it returns, so that none holds the endpoint's sockets after (`Kept::close` waits for it).
async fn accept_all(endpoint: Endpoint, kept: Arc<Kept>, tx: tokio::sync::mpsc::UnboundedSender<Connection>) {
    let mut handshakes = tokio::task::JoinSet::new();
    while let Some(incoming) = endpoint.accept().await {
        while handshakes.try_join_next().is_some() {}
        {
            let mut held = kept.held.lock().unwrap();
            if held.0 > 0 {
                held.0 -= 1;
                held.1.push(incoming);
                continue;
            }
        }
        let tx = tx.clone();
        handshakes.spawn(async move {
            let from = incoming.remote_addr();
            if let Some(conn) = handshake(from, incoming, HANDSHAKE_TIMEOUT).await {
                let _ = tx.send(conn);
            }
        });
    }
    drop(endpoint);
    handshakes.shutdown().await;
}

/// Which of a connection's ways it goes by now (an index into them, each said as whether iroh selected it, whether it
/// is a relay's, and the datagrams sent on it): the one iroh selected; where it selected none while the connection
/// carries on (two connections of one endpoint to the same other, a way moved between a machine's interfaces: Windows to
/// Windows on several networks), the way the packets go, a direct one before a relay's and the busiest first; with none
/// sent yet, the only way there is, or the first where every way is direct. None only where it may still be a relay's.
/// (station/native/mesh's `chosen_way`, the same.)
fn chosen_way(ways: &[(bool, bool, u64)]) -> Option<usize> {
    if let Some(i) = ways.iter().position(|w| w.0) {
        return Some(i);
    }
    let busiest = ways.iter().enumerate().filter(|(_, w)| w.2 > 0).max_by_key(|(i, w)| (!w.1, w.2, std::cmp::Reverse(*i)));
    if let Some((i, _)) = busiest {
        return Some(i);
    }
    (ways.len() == 1 || (!ways.is_empty() && ways.iter().all(|w| !w.1))).then_some(0)
}

/// The connections' transport (the station's addon's `transport`): the congestion controller named, Cubic or BBR (opt
/// in; noq-proto includes fixes for n0-computer/noq#852 idle max_bw collapse and n0-computer/noq#802 initial startup
/// pacing rate, and BBR uses `loss_thresh(0.30)` + `gate_lower_bounds_on_loss_thresh(true)` so cross-border 10–25%
/// random loss does not collapse long-lived connections to `min_pipe_cwnd` while keeping steady-state zero
/// retransmissions under shallow-buffer congestion), each with a 256 KiB initial window; a 4 MiB per-stream receive
/// window matching 4 MiB transfer chunks; each path kept alive each second and given up after 3 s of silence, so one
/// connection goes on through another relay as one goes; a link kept 10 minutes in silence (an app frozen in the
/// background past iroh's 30 s came back to every link timed out).
fn transport(congestion: &str) -> Result<QuicTransportConfig, String> {
    let controller: Arc<dyn noq_proto::congestion::ControllerFactory + Send + Sync> = match congestion {
        "cubic" => {
            let mut config = noq_proto::congestion::CubicConfig::default();
            config.initial_window(256 * 1024);
            Arc::new(config)
        }
        "bbr" => {
            let mut config = noq_proto::congestion::Bbr3Config::default();
            config
                .initial_window(256 * 1024)
                .loss_thresh(0.30)
                .gate_lower_bounds_on_loss_thresh(true);
            Arc::new(config)
        }
        _ => return Err("congestion: expected cubic or bbr".into()),
    };
    Ok(QuicTransportConfig::builder()
        .congestion_controller_factory(controller)
        .stream_receive_window(iroh::endpoint::VarInt::from_u32(4 * 1024 * 1024))
        .datagram_send_buffer_size(4 * 1024 * 1024)
        .datagram_receive_buffer_size(Some(4 * 1024 * 1024))
        .default_path_keep_alive_interval(std::time::Duration::from_secs(1))
        .default_path_max_idle_timeout(std::time::Duration::from_secs(6))
        .max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(10 * 60_000).into()))
        .build())
}

/// How long a connection coming in may take over its handshake, as the station's addon has it (station/native/mesh
/// HANDSHAKE_TIMEOUT, which says why): unbounded, the idle timeout above kept the station's half of a handshake whose
/// device let go of it sending through the relay for ten minutes, all dropped there.
const HANDSHAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// A connection's handshake as it comes in, given up after `limit` (dropped, so it sends no more); one that fails or
/// is given up is said, where it came from and how long it took (the station's addon's `handshake`).
async fn handshake<C, E: std::fmt::Display>(
    from: impl std::fmt::Debug,
    incoming: impl std::future::IntoFuture<Output = Result<C, E>>,
    limit: std::time::Duration,
) -> Option<C> {
    let started = tokio::time::Instant::now();
    match tokio::time::timeout(limit, incoming).await {
        Ok(Ok(conn)) => Some(conn),
        Ok(Err(error)) => {
            crate::log::info(&format!("mesh: a connection's handshake failed from {from:?} after {} ms: {error:#}", started.elapsed().as_millis()));
            None
        }
        Err(_) => {
            crate::log::info(&format!("mesh: a connection's handshake failed from {from:?} after {} ms: given up, not done in {} s", started.elapsed().as_millis(), limit.as_secs()));
            None
        }
    }
}

/// A way of finding stations (mDNS, the DHT) that could not be made leaves a station's endpoint without it, said, as
/// the station's addon has it: mDNS binds UDP 5353, which fails with no network up yet or the port held by another
/// program, and the endpoint failing left the station off the mesh until it was restarted.
#[derive(Debug)]
struct Optional<B>(&'static str, B);

#[derive(Debug)]
struct Unmade<L>(Option<L>);

impl<B: iroh::address_lookup::AddressLookupBuilder> iroh::address_lookup::AddressLookupBuilder for Optional<B> {
    fn into_address_lookup(self, endpoint: &Endpoint) -> Result<impl iroh::address_lookup::AddressLookup, iroh::address_lookup::AddressLookupBuilderError> {
        Ok(Unmade(match self.1.into_address_lookup(endpoint) {
            Ok(lookup) => Some(lookup),
            Err(error) => {
                crate::log::info(&format!("mesh: stations not found through {}: {error:#}", self.0));
                None
            }
        }))
    }
}

impl<L: iroh::address_lookup::AddressLookup> iroh::address_lookup::AddressLookup for Unmade<L> {
    fn publish(&self, data: &iroh::address_lookup::EndpointData) {
        if let Some(lookup) = &self.0 {
            lookup.publish(data);
        }
    }

    fn resolve(&self, endpoint_id: EndpointId) -> Option<n0_future::boxed::BoxStream<Result<iroh::address_lookup::Item, iroh::address_lookup::Error>>> {
        self.0.as_ref().and_then(|lookup| lookup.resolve(endpoint_id))
    }
}

/// Strips relay URLs outside `allowed` (when present) and RFC 2544 benchmarking IPs (`198.18.0.0/15`) on both
/// publish and resolve across address lookups while keeping other IP and custom transports.
#[derive(Debug)]
struct FilteredLookup<B>(Option<Arc<RwLock<BTreeSet<RelayUrl>>>>, B);

#[derive(Debug)]
struct Filtered<L>(Option<Arc<RwLock<BTreeSet<RelayUrl>>>>, L);

fn filter_endpoint_data(old: &iroh::address_lookup::EndpointData, allowed: Option<&BTreeSet<RelayUrl>>) -> iroh::address_lookup::EndpointData {
    let addrs = old.addrs().filter(|a| match a {
        iroh::TransportAddr::Relay(url) => allowed.is_none_or(|set| set.contains(url)),
        iroh::TransportAddr::Ip(sock) => !mesh_transport::is_benchmarking_ip(sock.ip()),
        _ => true,
    }).cloned();
    let mut data = iroh::address_lookup::EndpointData::new(addrs.collect());
    if let Some(user_data) = old.user_data() {
        data = data.with_user_data(user_data.clone());
    }
    data
}

fn filter_lookup_item(item: iroh::address_lookup::Item, allowed: Option<&BTreeSet<RelayUrl>>) -> iroh::address_lookup::Item {
    let provenance = item.provenance();
    let last_updated = item.last_updated();
    let old = item.endpoint_info();
    let data = filter_endpoint_data(&old.data, allowed);
    let info = iroh::address_lookup::EndpointInfo::from_parts(old.endpoint_id, data);
    iroh::address_lookup::Item::new(info, provenance, last_updated)
}

impl<B: iroh::address_lookup::AddressLookupBuilder> iroh::address_lookup::AddressLookupBuilder for FilteredLookup<B> {
    fn into_address_lookup(self, endpoint: &Endpoint) -> Result<impl iroh::address_lookup::AddressLookup, iroh::address_lookup::AddressLookupBuilderError> {
        Ok(Filtered(self.0, self.1.into_address_lookup(endpoint)?))
    }
}

impl<L: iroh::address_lookup::AddressLookup> iroh::address_lookup::AddressLookup for Filtered<L> {
    fn publish(&self, data: &iroh::address_lookup::EndpointData) {
        let filtered = filter_endpoint_data(data, None);
        self.1.publish(&filtered);
    }

    fn resolve(&self, endpoint_id: EndpointId) -> Option<n0_future::boxed::BoxStream<Result<iroh::address_lookup::Item, iroh::address_lookup::Error>>> {
        let allowed = self.0.clone();
        self.1.resolve(endpoint_id).map(|stream| {
            use n0_future::StreamExt;
            Box::pin(stream.map(move |res| {
                res.map(|item| {
                    let guard = allowed.as_ref().map(|a| a.read().unwrap());
                    filter_lookup_item(item, guard.as_deref())
                })
            })) as n0_future::boxed::BoxStream<_>
        })
    }
}

fn bytes_of(b: &'static [u8]) -> bytes::Bytes {
    bytes::Bytes::from_static(b)
}

/// The DSCP (1 to 63) every iroh packet of this process is marked with from a bind on: a station's front's
/// (`STILLFAIL_MESH_DSCP`; station/native/mesh/src/dscp.rs says why) or an app's (`meshDscp` pref).
/// Omitting `dscp` leaves the current mark unchanged (secondary binds); passing `null` clears it back to `0`.
/// One out of range, or on a system where packets cannot be marked, fails the bind: never silently unmarked.
fn mark_with_dscp(dscp: Option<&Value>) -> Result<(), String> {
    let Some(dscp) = dscp else { return Ok(()) };
    if dscp.is_null() {
        noq_udp::set_dscp(0);
        iroh::set_relay_dscp(0);
        return Ok(());
    }
    let dscp = dscp.as_u64().and_then(|d| u8::try_from(d).ok()).filter(|d| (1..=63).contains(d)).ok_or_else(|| format!("the DSCP to mark the mesh's packets with must be 1 to 63, not {dscp}"))?;
    if !cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
        return Err(format!("the mesh's packets cannot be marked with a DSCP ({dscp}) on this system"));
    }
    noq_udp::set_dscp(dscp);
    iroh::set_relay_dscp(dscp);
    Ok(())
}

/// A relay's config as still.fail inserts it: its forwarding entrances, QAD setting, and, when there is one, the endpoint's relay token.
pub(crate) fn relay_config(url: &RelayUrl, entries: impl IntoIterator<Item = RelayUrl>, token: Option<&str>, qad: bool) -> iroh::RelayConfig {
    let base = if qad {
        iroh::RelayConfig::from(url.clone())
    } else {
        iroh::RelayConfig::new(url.clone(), None)
    };
    let config = base.with_entries(entries);
    match token {
        Some(token) => config.with_auth_token(token),
        None => config,
    }
}

/// A default public relay's config, stripping QAD on `lookup: true` client endpoints (`qad == false`).
pub(crate) fn public_relay_config(config: Arc<iroh::RelayConfig>, qad: bool) -> Arc<iroh::RelayConfig> {
    if qad {
        config
    } else {
        let mut stripped = (*config).clone();
        stripped.quic = None;
        Arc::new(stripped)
    }
}

/// Milliseconds said in `a[key]`; none where it is not said (or null).
fn ms_of(a: &Value, key: &str) -> Result<Option<u32>, String> {
    let Some(ms) = a.get(key).filter(|v| !v.is_null()) else { return Ok(None) };
    ms.as_u64().and_then(|ms| u32::try_from(ms).ok()).map(Some).ok_or_else(|| format!("{key}: expected milliseconds, not {ms}"))
}

/// A relay token said in `a[key]`: a non-empty string, else none.
fn token_of(a: &Value, key: &str) -> Option<String> {
    a.get(key).and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string)
}

fn relay_url(url: &str) -> Result<RelayUrl, String> {
    url.parse().map_err(err)
}

/// Mobile clients (Android and iOS) do not benefit from gateway UPnP/PCP/NAT-PMP port mapping; disabling portmapper
/// avoids repeated local-gateway probes on wake and network transitions.
fn should_disable_portmapper(target_os: &str) -> bool {
    matches!(target_os, "android" | "ios")
}

fn build_relay_allowlist(
    explicit: Option<Vec<RelayUrl>>,
    lookup: bool,
    allow_public: bool,
    relays: &[RelayUrl],
    entries: &[(RelayUrl, RelayUrl)],
) -> Option<Vec<RelayUrl>> {
    if let Some(mut list) = explicit {
        if lookup {
            list.extend(relays.iter().cloned());
        }
        list.extend(entries.iter().flat_map(|(entry, relay)| [entry.clone(), relay.clone()]));
        if allow_public {
            list.extend(iroh::defaults::prod::default_relay_map().relays::<Vec<_>>().into_iter().map(|c| c.url.clone()));
        }
        Some(list)
    } else if lookup && !relays.is_empty() {
        let mut list = relays.to_vec();
        list.extend(entries.iter().flat_map(|(entry, relay)| [entry.clone(), relay.clone()]));
        list.extend(iroh::defaults::prod::default_relay_map().relays::<Vec<_>>().into_iter().map(|c| c.url.clone()));
        Some(list)
    } else {
        None
    }
}

pub(crate) fn endpoint_addr(addr: &Value) -> Result<EndpointAddr, String> {
    let id = str_of(addr, "id")?;
    let bytes: [u8; 32] = hex::decode(id).map_err(err)?.try_into().map_err(|_| "the id is not 32 bytes".to_string())?;
    let mut out = EndpointAddr::new(EndpointId::from_bytes(&bytes).map_err(err)?);
    for url in addr.get("relays").and_then(Value::as_array).into_iter().flatten() {
        out = out.with_relay_url(relay_url(url.as_str().unwrap_or_default())?);
    }
    for ip in addr.get("ips").and_then(Value::as_array).into_iter().flatten() {
        out = out.with_ip_addr(ip.as_str().unwrap_or_default().parse::<std::net::SocketAddr>().map_err(err)?);
    }
    Ok(out)
}

fn close_info(error: &iroh::endpoint::ConnectionError) -> Value {
    use iroh::endpoint::ConnectionError;
    let mut info = match error {
        ConnectionError::ApplicationClosed(close) => json!({ "kind": "application", "reason": String::from_utf8_lossy(&close.reason) }),
        ConnectionError::LocallyClosed => json!({ "kind": "local", "reason": "" }),
        ConnectionError::TimedOut => json!({ "kind": "timeout", "reason": "" }),
        other => json!({ "kind": "other", "reason": other.to_string() }),
    };
    // (and in words, as the station's addon says it: its `closed`)
    info["text"] = json!(error.to_string());
    info
}

/// Write one `meshScopes` event line to a subscribed control socket, re-checking `SocketClose`
/// after acquiring the write lock so a same-poll `tcp.close` cannot let a frame append onto a
/// cancelled partial `tcp.write`.
pub(crate) async fn write_mesh_snapshot(
    write: &crate::net::SocketWrite,
    close: &crate::net::SocketClose,
    snapshot: Vec<Value>,
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    if close.is_closed() {
        return Err("tcp socket closed".into());
    }
    let mut bytes = serde_json::to_vec(&json!({"event":"meshScopes", "scopes":snapshot})).unwrap();
    bytes.push(b'\n');
    let mut guard = write.lock().await;
    if close.is_closed() {
        return Err("tcp socket closed".into());
    }
    guard.write_all(&bytes).await.map_err(err)
}

impl Inner {
    /// `keep_conn_of` for a connection of no endpoint here (tests).
    #[cfg(test)]
    pub(crate) fn keep_conn(self: &Arc<Self>, conn: Connection) -> u64 {
        self.keep_conn_of(conn, None).expect("kept without an endpoint")
    }

    /// A connection kept for the core, and let go once it closes, however it does (closed here, by the other end, timed
    /// out): kept, a closed connection and the streams opened on it stayed in memory, iroh's tasks still going over
    /// them, and a phone whose links were replaced often held hundreds and grew gigabytes a minute (2026-10-19). One of
    /// an endpoint here (`kept`) is waited on by its close till let go (it holds the endpoint's sockets); where that
    /// endpoint is closed already, it is closed and None.
    /// Closes endpoint `id` (`iroh.close`), answered once its sockets are closed: what binds next may take its fixed port
    /// at once. Its handle made `Unbound` (still its own: not one bound since at that id), then the close said done
    /// however this ends.
    async fn close_endpoint(self: Arc<Self>, id: u64, endpoint: Endpoint, kept: Arc<Kept>) {
        let done = DoneOnDrop(&kept.closed_done);
        let bound = endpoint.bound_sockets();
        let unbound = hex::encode(endpoint.id().as_bytes());
        kept.close(endpoint).await;
        note_closed(bound);
        {
            let mut handles = self.handles.lock().unwrap();
            if matches!(handles.get(&id), Some(Handle::Endpoint(_, now)) if Arc::ptr_eq(now, &kept)) {
                handles.insert(id, Handle::Unbound { id: unbound });
            }
        }
        drop(done);
    }

    /// Endpoint `id` for an operation that holds it while it waits (`Kept::guarded_with`): its permit taken under the
    /// handles' lock before the endpoint is cloned, so that none is cloned once its close began (which takes `ops`
    /// only after `closed` is set: a permit is then refused at once, never waited for behind the close). None where it
    /// is closed or closing (`Unbound` too).
    fn endpoint_op(&self, id: u64) -> Result<Option<EndpointOp>, String> {
        let handles = self.handles.lock().unwrap();
        match handles.get(&id) {
            Some(Handle::Endpoint(endpoint, kept)) => {
                if kept.closed.load(Ordering::SeqCst) {
                    return Ok(None);
                }
                Ok(kept.ops.clone().try_read_owned().ok().map(|permit| (endpoint.clone(), kept.clone(), permit)))
            }
            Some(Handle::Unbound { .. }) => Ok(None),
            Some(_) => Err("not an endpoint".into()),
            None => Err(format!("no handle {id}")),
        }
    }

    /// A stream opened or taken on connection `conn`, kept for the core while that connection is: checked under the
    /// same lock its close takes (`release_conn`), so that none is kept after its connection's streams were let go.
    pub(crate) fn keep_stream_of(&self, conn: u64, halves: Arc<Halves>) -> Option<u64> {
        let mut handles = self.handles.lock().unwrap();
        if !matches!(handles.get(&conn), Some(Handle::Conn(_))) {
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        handles.insert(id, Handle::IStream(halves));
        Some(id)
    }

    fn keep_conn_of(self: &Arc<Self>, conn: Connection, kept: Option<&Arc<Kept>>) -> Option<u64> {
        let mut conns = kept.map(|kept| kept.conns.lock().unwrap());
        if kept.is_some_and(|kept| kept.closed.load(Ordering::SeqCst)) {
            conn.close(0u32.into(), b"");
            return None;
        }
        let id = self.keep(Handle::Conn(conn.clone()));
        let inner = self.clone();
        let kept_again = kept.cloned();
        let watch = tokio::spawn(async move {
            let reason = conn.closed().await;
            inner.release_conn(id, &reason);
            drop(conn);
            if let Some(kept) = kept_again {
                kept.conns.lock().unwrap().remove(&id);
            }
        });
        // (inserted before the watch can take itself out: the lock is held till here)
        if let Some(conns) = conns.as_mut() {
            conns.insert(id, watch);
        }
        Some(id)
    }

    /// A closed connection let go: what the core may still ask (`remoteId`, `alpn`, `closeReason`, `stats`) is kept, and its
    /// streams go, a read still waiting on one woken.
    fn release_conn(&self, id: u64, reason: &iroh::endpoint::ConnectionError) {
        let mut handles = self.handles.lock().unwrap();
        let gone = match handles.get(&id) {
            Some(Handle::Conn(conn)) => {
                let s = conn.stats();
                Handle::Gone {
                    remote: hex::encode(conn.remote_id().as_bytes()),
                    alpn: hex::encode(conn.alpn()),
                    reason: close_info(reason),
                    stats: json!({ "rxBytes": s.udp_rx.bytes, "txBytes": s.udp_tx.bytes }),
                }
            }
            _ => return,
        };
        handles.insert(id, gone);
        handles.release_streams(id);
    }

    async fn bind(self: &Arc<Self>, a: &Value, key: Vec<u8>) -> Done {
        let bytes: [u8; 32] = key.as_slice().try_into().map_err(|_| "the key is not 32 bytes".to_string())?;
        let key = SecretKey::from_bytes(&bytes);
        let relays: Vec<RelayUrl> = a.get("relayUrls").and_then(Value::as_array).into_iter().flatten().map(|u| relay_url(u.as_str().unwrap_or_default())).collect::<Result<_, _>>()?;
        let entries: Vec<(RelayUrl, RelayUrl)> = a.get("relayEntries").and_then(Value::as_array).into_iter().flatten().map(|e| Ok((relay_url(str_of(e, "entry")?)?, relay_url(str_of(e, "relay")?)?))).collect::<Result<_, String>>()?;
        let explicit_allowlist: Option<Vec<RelayUrl>> = a
            .get("relayAllowlist")
            .and_then(Value::as_array)
            .map(|urls| urls.iter().map(|u| relay_url(u.as_str().unwrap_or_default())).collect::<Result<_, _>>())
            .transpose()?;
        let allow_public = a.get("allowPublicRelays").and_then(Value::as_bool).unwrap_or(false);
        let lookup = a.get("lookup").and_then(Value::as_bool).unwrap_or(false);
        let qad = !lookup;
        let lookup_active = lookup && !relays.is_empty();
        let allowlist = build_relay_allowlist(explicit_allowlist, lookup, allow_public, &relays, &entries);
        let lookup_relays = if lookup_active {
            allowlist.as_ref().map(|list| Arc::new(RwLock::new(list.iter().cloned().collect::<BTreeSet<_>>())))
        } else {
            None
        };
        let relay_token = token_of(a, "relayToken");
        let relay_map = iroh::RelayMap::from_iter(relays.iter().map(|relay| {
            relay_config(relay, entries.iter().filter(|(_, target)| target == relay).map(|(entry, _)| entry.clone()), relay_token.as_deref(), qad)
        }));
        let alpns: Vec<Vec<u8>> = a.get("alpns").and_then(Value::as_array).into_iter().flatten().map(|x| hex::decode(x.as_str().unwrap_or_default()).map_err(err)).collect::<Result<_, _>>()?;
        mark_with_dscp(a.get("dscp"))?;
        let bind_addr = a.get("bindAddr").and_then(Value::as_str).map(|addr| addr.parse::<std::net::SocketAddr>().map_err(err)).transpose()?;
        let kept = Arc::new(Kept { homes: Mutex::new(relays.clone()), bound: relays.clone(), entries: tokio::sync::Mutex::new(entries.clone()), relay_token: Mutex::new(relay_token.clone()), lookup_relays: lookup_relays.clone(), qad, ..Kept::default() });
        // (its mesh scopes' endpoints carry it too, handed on to their own keys)
        kept.mesh.set_relay_token(&key, relay_token.clone()).await;
        let congestion = a.get("congestion").and_then(Value::as_str).unwrap_or("bbr");
        // Off unless said: every path keeps `transport`'s timing.
        let backup_timing = mesh_transport::backup_timing::backup_timing(ms_of(a, "backupKeepAliveMs")?, ms_of(a, "backupIdleMs")?)?;
        // (made again for each try: a bind consumes it)
        let builder = || -> Result<iroh::endpoint::Builder, String> {
            let key = key.clone();
            let key_again = key.clone();
            let lookup_relays = lookup_relays.clone();
            let mut builder = mesh_transport::pq_endpoint_builder()
                .add_custom_transport(kept.mesh.hub.clone())
                .path_selector(Arc::new(mesh_transport::selection::Selector::new(kept.mesh.hub.clone())))
                .secret_key(key)
                .alpns(alpns.clone())
                .relay_mode(if relays.is_empty() { RelayMode::Disabled } else { RelayMode::Custom(relay_map.clone()) })
                // Home on every relay at once, each path kept alive each second and given up after 3 s of silence: one
                // connection to a station goes through every relay it is on, and on through another as one goes (the
                // station's mesh addon: PATH_KEEP_ALIVE, PATH_IDLE). Every relay has its own home transport, so
                // net_report's HTTPS `/ping` and captive-portal probes are redundant (matching `client/iroh-wasm`).
                .home_on_every_relay()
                .net_report_config(iroh::NetReportConfig::minimal())
                .transport_config(transport(congestion)?);
            if let Some((keep_alive, idle)) = backup_timing {
                builder = builder.backup_path_timing(keep_alive, idle);
            }
            if should_disable_portmapper(std::env::consts::OS) {
                builder = builder.portmapper_config(iroh::endpoint::PortmapperConfig::Disabled);
            }
            if !lookup_active {
                if let Some(allowlist) = allowlist.clone() {
                    builder = builder.relay_allowlist(allowlist);
                }
            }
            // Where a station listens (its config's fixed port); any free port when not said.
            if let Some(addr) = bind_addr {
                builder = builder.bind_addr(addr).map_err(err)?;
            }
            if a.get("relayOnly").and_then(Value::as_bool).unwrap_or(false) {
                builder = builder.clear_ip_transports();
            }
            // The DHT unless `dht: false` (a company's filter marking the Mainline DHT as risky), mDNS either way: the
            // station's addon's `dht`.
            let with_dht = a.get("dht").and_then(Value::as_bool).unwrap_or(true);
            // Stations on the LAN (mDNS, never announced itself) and which relay they are on (the DHT), as client/core-ts's.
            if lookup_active {
                let mdns = iroh_mdns_address_lookup::MdnsAddressLookup::builder().service_name(MDNS_SERVICE).advertise(false);
                let dht_lookup = with_dht.then(|| iroh_mainline_address_lookup::DhtAddressLookup::builder().dht_builder(dht()).no_publish());
                builder = builder.address_lookup(FilteredLookup(lookup_relays.clone(), mdns));
                if let Some(dht_lookup) = dht_lookup {
                    builder = builder.address_lookup(FilteredLookup(lookup_relays, dht_lookup));
                }
            } else if a.get("discovery").and_then(Value::as_bool).unwrap_or(false) {
                // A station's: found on the LAN by mDNS and by its relay through the DHT, both announced (the station's
                // addon's `bind`), each left out, said, where it cannot be made (mDNS's port held, no network yet).
                builder = builder.address_lookup(Optional("mDNS", FilteredLookup(None, iroh_mdns_address_lookup::MdnsAddressLookup::builder().service_name(MDNS_SERVICE))));
                if with_dht {
                    builder = builder.address_lookup(Optional("the DHT", FilteredLookup(None, iroh_mainline_address_lookup::DhtAddressLookup::builder().dht_builder(dht()).secret_key(key_again))));
                }
            }
            Ok(builder)
        };
        let endpoint = bind_again_closed(bind_addr, || async { builder().map_err(|e| (false, e))?.bind().await.map_err(|e| (in_use(&e), err(e))) }).await?;
        forget_closed(&endpoint.bound_sockets());
        Ok(Answer::json(json!({ "id": self.keep(Handle::Endpoint(endpoint, kept)) })))
    }

    pub(crate) async fn run_iroh(self: &Arc<Self>, op: &str, a: &Value, bytes: Option<Vec<u8>>) -> Done {
        match op {
            "iroh.bind" => self.bind(a, bytes.unwrap_or_default()).await,
            "iroh.meshSubscribe" | "iroh.meshUnsubscribe" => {
                let Handle::Endpoint(_, kept) = self.handle(id_of(a)?)? else { return Err("not an endpoint".into()) };
                let socket = a.get("socket").and_then(Value::as_u64).ok_or("missing subscription socket")?;
                if op == "iroh.meshUnsubscribe" { kept.mesh.unsubscribe(socket); }
                else {
                    let Handle::Tcp { write, close, .. } = self.handle(socket)? else { return Err("not a control socket".into()) };
                    let cancel_close = close.clone();
                    kept.mesh.subscribe_updates_until(
                        socket,
                        async move { cancel_close.cancelled().await },
                        move |snapshot| {
                            let write = write.clone();
                            let close = close.clone();
                            async move { write_mesh_snapshot(&write, &close, snapshot).await }
                        },
                    )?;
                }
                Ok(Answer::json(json!({})))
            }
            "iroh.meshAttachLeaf" | "iroh.meshUseLeaf" | "iroh.meshDetachLeaf" => {
                let Some((endpoint, kept, permit)) = self.endpoint_op(id_of(a)?)? else { return Err(ENDPOINT_CLOSED.into()) };
                let mesh = kept.clone();
                kept.guarded_with(permit, async move {
                    if op == "iroh.meshAttachLeaf" {
                        let connection = a.get("connection").and_then(Value::as_u64).ok_or("missing leaf connection")?;
                        let Handle::Conn(connection) = self.handle(connection)? else { return Err("not a connection".into()) };
                        Ok(Answer::json(mesh.mesh.attach_leaf(&endpoint, connection, a).await?))
                    } else {
                        if op == "iroh.meshUseLeaf" { mesh.mesh.use_leaf(&endpoint, a).await?; } else { mesh.mesh.detach_leaf(a).await?; }
                        Ok(Answer::json(json!({})))
                    }
                })
                .await
            }
            "iroh.meshConfigure" | "iroh.meshRemove" => {
                let Some((endpoint, kept, permit)) = self.endpoint_op(id_of(a)?)? else { return Err(ENDPOINT_CLOSED.into()) };
                let mesh = kept.clone();
                kept.guarded_with(permit, async move {
                    if op == "iroh.meshRemove" {
                        mesh.mesh.remove(a).await?;
                        Ok(Answer::json(json!({})))
                    } else {
                        Ok(Answer::json(mesh.mesh.configure_root(&endpoint, a).await?))
                    }
                })
                .await
            }
            "iroh.connect" => {
                let Some((endpoint, kept, permit)) = self.endpoint_op(id_of(a)?)? else { return Err(ENDPOINT_CLOSED.into()) };
                let additional: Vec<Vec<u8>> = a.get("additional").and_then(Value::as_array).into_iter().flatten().filter_map(|x| hex::decode(x.as_str()?).ok()).collect();
                let mut options = iroh::endpoint::ConnectOptions::new().with_additional_alpns(additional);
                let said = a.get("addr").ok_or("missing addr")?;
                // Relays it is not to be reached through, though Address Lookup names them (a station's workspaces
                // turned them off: station/src/mesh/relays.ts `stationAddr`).
                if let Some(disabled) = said.get("disabledRelays").and_then(Value::as_array) {
                    let disabled: Vec<RelayUrl> = disabled.iter().map(|u| relay_url(u.as_str().unwrap_or_default())).collect::<Result<_, _>>()?;
                    options = options.with_disabled_relays(disabled);
                }
                let mut addr = endpoint_addr(said)?;
                let scope = said.get("meshScope").and_then(Value::as_str);
                let dialing = kept.clone();
                // (a dial still under way as the endpoint closes is given up, its `Connecting` dropped; one done is
                // kept before the permit goes, for the close to wait for)
                let id = kept
                    .guarded_with(permit, async move {
                        if let Some(scope) = scope {
                            addr.addrs.insert(dialing.mesh.address(scope, addr.id).await?);
                        }
                        let connecting = endpoint.connect_with_opts(addr, &bytes.unwrap_or_default(), options).await.map_err(err)?;
                        drop(endpoint);
                        let conn = connecting.await.map_err(err)?;
                        self.keep_conn_of(conn, Some(&dialing)).ok_or_else(|| ENDPOINT_CLOSED.to_string())
                    })
                    .await?;
                Ok(Answer::json(json!({ "id": id })))
            }
            // As the station's addon takes them: handshakes side by side, each on its own, so one never finished (a
            // device gone half way) holds up no other; one that fails is skipped.
            "iroh.accept" => {
                let (endpoint, kept) = match self.handle(id_of(a)?)? {
                    Handle::Endpoint(endpoint, kept) => (endpoint, kept),
                    Handle::Unbound { .. } => return Ok(Answer::json(json!({ "end": true }))),
                    _ => return Err("not an endpoint".into()),
                };
                let mut accepted = kept.accepted.lock().await;
                if kept.closed.load(Ordering::SeqCst) {
                    return Ok(Answer::json(json!({ "end": true })));
                }
                if accepted.is_none() {
                    let mut task = kept.accept_task.lock().unwrap();
                    if kept.closed.load(Ordering::SeqCst) {
                        return Ok(Answer::json(json!({ "end": true })));
                    }
                    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
                    *task = Some(tokio::spawn(accept_all(endpoint, kept.clone(), tx)));
                    *accepted = Some(rx);
                } else {
                    // Not held while it waits: the endpoint's close waits for every clone of it to go.
                    drop(endpoint);
                }
                let done = accepted.as_mut().expect("set above");
                match done.recv().await {
                    Some(conn) => {
                        let alpn = hex::encode(conn.alpn());
                        match self.keep_conn_of(conn, Some(&kept)) {
                            Some(id) => Ok(Answer::json(json!({ "id": id, "alpn": alpn }))),
                            None => Ok(Answer::json(json!({ "end": true }))),
                        }
                    }
                    None => Ok(Answer::json(json!({ "end": true }))),
                }
            }
            "iroh.setRelayEntries" => {
                // (one closing answers as one closed does)
                let Some((endpoint, kept, permit)) = self.endpoint_op(id_of(a)?)? else { return Ok(Answer::json(json!({}))) };
                let mut entries = BTreeMap::<RelayUrl, Vec<RelayUrl>>::new();
                let mut pairs = Vec::new();
                for entry in a.get("entries").and_then(Value::as_array).into_iter().flatten() {
                    let entrance = relay_url(str_of(entry, "entry")?)?;
                    let target = relay_url(str_of(entry, "relay")?)?;
                    pairs.push((entrance.clone(), target.clone()));
                    entries.entry(target).or_default().push(entrance);
                }
                if let Some(allowed) = &kept.lookup_relays {
                    let mut guard = allowed.write().unwrap();
                    for (relay, list) in &entries {
                        guard.insert(relay.clone());
                        guard.extend(list.iter().cloned());
                    }
                }
                let entered = kept.clone();
                let set = kept
                    .guarded_with(permit, async move {
                        let mut kept_entries = entered.entries.lock().await;
                        endpoint.set_relay_entries(entries.into_iter().collect()).await;
                        *kept_entries = pairs;
                        Ok(())
                    })
                    .await;
                match set {
                    Err(error) if error != ENDPOINT_CLOSED => Err(error),
                    _ => Ok(Answer::json(json!({}))),
                }
            }
            "iroh.networkChange" => {
                let Some((endpoint, kept, permit)) = self.endpoint_op(id_of(a)?)? else { return Ok(Answer::json(json!({}))) };
                let reconnect_relays = a.get("reconnectRelays").and_then(Value::as_bool).unwrap_or(false);
                let _ = kept.guarded_with(permit, async move { Ok(endpoint.wake(reconnect_relays).await) }).await;
                Ok(Answer::json(json!({})))
            }
            "iroh.close" => {
                let id = id_of(a)?;
                let forget = a.get("forget").and_then(Value::as_bool).unwrap_or(false);
                loop {
                    let closing = {
                        let mut handles = self.handles.lock().unwrap();
                        match handles.get(&id) {
                            // Closed by a task of its own (`close_endpoint`), whoever asks it first: done whatever
                            // becomes of an `iroh.close` that waits on it. Each answers once it is done, as its handle
                            // was left (let go below where it asks `forget`).
                            Some(Handle::Endpoint(endpoint, kept)) if !*kept.closed_done.borrow() => {
                                if !kept.closed.swap(true, Ordering::SeqCst) {
                                    tokio::spawn(self.clone().close_endpoint(id, endpoint.clone(), kept.clone()));
                                }
                                Some(kept.closed_done.subscribe())
                            }
                            // (one whose close ended without making it `Unbound`: let go as one closed is)
                            Some(Handle::Endpoint(endpoint, _)) => {
                                let unbound = hex::encode(endpoint.id().as_bytes());
                                if forget { handles.remove(&id); } else { handles.insert(id, Handle::Unbound { id: unbound }); }
                                None
                            }
                            // Let go entirely: nothing of it is asked after (the core's own endpoints, not a dial's).
                            Some(Handle::Unbound { .. }) if forget => {
                                handles.remove(&id);
                                None
                            }
                            _ => None,
                        }
                    };
                    match closing {
                        Some(mut done) => {
                            let _ = done.wait_for(|done| *done).await;
                        }
                        None => break,
                    }
                }
                Ok(Answer::json(json!({})))
            }
            "conn.openBi" | "conn.openUni" | "conn.acceptBi" => {
                let on = id_of(a)?;
                let conn = match self.handle(on)? {
                    Handle::Conn(conn) => conn,
                    Handle::Gone { .. } if op == "conn.acceptBi" => return Ok(Answer::json(json!({ "end": true }))),
                    Handle::Gone { reason, .. } => return Err(format!("connection closed: {}", reason["reason"].as_str().unwrap_or(""))),
                    _ => return Err("not a connection".into()),
                };
                let (send, recv) = match op {
                    "conn.openBi" => {
                        let (s, r) = conn.open_bi().await.map_err(err)?;
                        (Some(s), Some(r))
                    }
                    "conn.openUni" => (Some(conn.open_uni().await.map_err(err)?), None),
                    _ => match conn.accept_bi().await {
                        Ok((s, r)) => (Some(s), Some(r)),
                        Err(_) => return Ok(Answer::json(json!({ "end": true }))),
                    },
                };
                let has_recv = recv.is_some();
                let halves = Halves {
                    conn: on,
                    ended: (!has_recv).into(),
                    finished: false.into(),
                    send: tokio::sync::Mutex::new(send),
                    recv: tokio::sync::Mutex::new(recv),
                    has_recv,
                    reset: tokio::sync::watch::channel(None).0,
                    tap: Mutex::default(),
                    media_out: Default::default(),
                    media_in: Default::default(),
                    ack_dgram: Mutex::default(),
                    ack_in: Default::default(),
                    ack_ready: tokio::sync::watch::channel(false).0,
                };
                // (kept only while its connection is: one closed meanwhile let its streams go, `release_conn`)
                match self.keep_stream_of(on, Arc::new(halves)) {
                    Some(id) => Ok(Answer::json(json!({ "id": id }))),
                    None if op == "conn.acceptBi" => Ok(Answer::json(json!({ "end": true }))),
                    None => Err("the connection is closed".into()),
                }
            }
            "conn.closed" => match self.handle(id_of(a)?)? {
                Handle::Conn(conn) => Ok(Answer::json(close_info(&conn.closed().await))),
                Handle::Gone { reason, .. } => Ok(Answer::json(reason)),
                _ => Err("not a connection".into()),
            },
            "conn.close" => {
                let id = id_of(a)?;
                let forget = a.get("forget").and_then(Value::as_bool).unwrap_or(false);
                let conn = if forget {
                    // Let go entirely, its streams with it: `keep_conn`'s wait on its close then finds nothing to keep.
                    let mut handles = self.handles.lock().unwrap();
                    match handles.get(&id) {
                        None => return Err(format!("no handle {id}")),
                        Some(Handle::Conn(_)) => {
                            let Some(Handle::Conn(conn)) = handles.remove(&id) else { unreachable!() };
                            handles.release_streams(id);
                            conn
                        }
                        Some(Handle::Gone { .. }) => {
                            handles.remove(&id);
                            handles.release_streams(id);
                            return Ok(Answer::json(json!({})));
                        }
                        Some(_) => return Err("not a connection".into()),
                    }
                } else {
                    match self.handle(id)? {
                        Handle::Conn(conn) => conn,
                        Handle::Gone { .. } => return Ok(Answer::json(json!({}))),
                        _ => return Err("not a connection".into()),
                    }
                };
                let code = a.get("code").and_then(Value::as_u64).unwrap_or(0) as u32;
                conn.close(code.into(), a.get("reason").and_then(Value::as_str).unwrap_or("").as_bytes());
                Ok(Answer::json(json!({})))
            }
            // A station's endpoint (station/mb's front, which keeps it for the station's Node: the addon's `Endpoint`).
            // A station's peer's relays it is not to be reached through (`peer`, hex; `relays`; `public`: iroh's own
            // public relays too), in force once answered (iroh's `set_disabled_relays`): the addon's `disabled_relays`.
            "iroh.disabledRelays" => {
                let Some((endpoint, kept, permit)) = self.endpoint_op(id_of(a)?)? else { return Err(ENDPOINT_CLOSED.into()) };
                let bytes: [u8; 32] = hex::decode(str_of(a, "peer")?).map_err(err)?.try_into().map_err(|_| "the id is not 32 bytes".to_string())?;
                let peer = EndpointId::from_bytes(&bytes).map_err(err)?;
                let mut disabled: std::collections::BTreeSet<RelayUrl> = a.get("relays").and_then(Value::as_array).into_iter().flatten().map(|u| relay_url(u.as_str().unwrap_or_default())).collect::<Result<_, _>>()?;
                if a.get("public").and_then(Value::as_bool).unwrap_or(false) {
                    disabled.extend(iroh::defaults::prod::default_relay_map().relays::<Vec<_>>().iter().map(|c| c.url.clone()));
                }
                kept.guarded_with(permit, async move { Ok(endpoint.set_disabled_relays(peer, disabled).await) }).await?;
                Ok(Answer::json(json!({})))
            }
            // Whether the endpoint is reached through relay `url` now, end to end (keep.rs `probe`): `{ok: true}`, or
            // `{ok: false, stage}`, `probe_offline` where the relay is out of this machine's reach and `endpoint_failed`
            // where it is not but the endpoint is. The station's relays' watch asks it (station/src/mesh/relays.ts).
            "iroh.probeRelay" => {
                let relay = relay_url(str_of(a, "url")?)?;
                let Some((endpoint, guard, permit)) = self.endpoint_op(id_of(a)?)? else { return Err(ENDPOINT_CLOSED.into()) };
                // (an endpoint of its own on the relay, given this endpoint's relay entries and relay token handed on to it)
                let kept = guard.clone();
                let found = guard
                    .guarded_with(permit, async move {
                        let entries: Vec<RelayUrl> = kept
                            .entries
                            .lock()
                            .await
                            .iter()
                            .filter(|(_, target)| target == &relay)
                            .map(|(entry, _)| entry.clone())
                            .collect();
                        let token = kept.relay_token.lock().unwrap().clone();
                        Ok(keep::probe(&endpoint, &relay, entries, token).await)
                    })
                    .await?;
                let said = match found.stage() {
                    None => json!({ "ok": true }),
                    Some(stage) => json!({ "ok": false, "stage": stage }),
                };
                Ok(Answer::json(said))
            }
            "iroh.online" | "iroh.insertRelay" | "iroh.removeRelay" | "iroh.publicRelays" | "iroh.keep" | "iroh.setCongestion" | "iroh.setAlpns" | "iroh.holdIncoming" => {
                let Some((endpoint, guard, permit)) = self.endpoint_op(id_of(a)?)? else { return Err(ENDPOINT_CLOSED.into()) };
                let kept = guard.clone();
                guard.guarded_with(permit, async move {
                match op {
                    // Once it is on its home relay (at once with relays off).
                    "iroh.online" => endpoint.online().await,
                    "iroh.insertRelay" => {
                        let url = relay_url(str_of(a, "url")?)?;
                        let token = {
                            let kept_entries = kept.entries.lock().await;
                            let matching: Vec<RelayUrl> = kept_entries
                                .iter()
                                .filter(|(_, target)| target == &url)
                                .map(|(entry, _)| entry.clone())
                                .collect();
                            // (a token brought is the endpoint's from now on, for every relay inserted after it too)
                            let token = {
                                let mut kept_token = kept.relay_token.lock().unwrap();
                                if let Some(token) = token_of(a, "token") {
                                    *kept_token = Some(token);
                                }
                                kept_token.clone()
                            };
                            let config = relay_config(&url, matching, token.as_deref(), kept.qad);
                            endpoint.insert_relay(url.clone(), Arc::new(config)).await;
                            token
                        };
                        kept.mesh.set_relay_token(endpoint.secret_key(), token).await;
                        let mut homes = kept.homes.lock().unwrap();
                        if kept.bound.contains(&url) && !homes.contains(&url) {
                            homes.push(url);
                        }
                    }
                    // The protocols it takes from now on (`alpns`, hex), the connections it has kept: a binding that
                    // changes only these needs no endpoint of its own beside it (two of one key on the relays at once,
                    // the one closing refusing what comes to it).
                    "iroh.setAlpns" => {
                        let alpns: Vec<Vec<u8>> = a.get("alpns").and_then(Value::as_array).into_iter().flatten().map(|x| hex::decode(x.as_str().unwrap_or_default()).map_err(err)).collect::<Result<_, _>>()?;
                        endpoint.set_alpns(alpns);
                    }
                    // Off every relay transport: its connection there ended, no longer home there nor in its address.
                    "iroh.removeRelay" => {
                        let url = relay_url(str_of(a, "url")?)?;
                        endpoint.remove_relay(&url).await;
                        kept.homes.lock().unwrap().retain(|r| r != &url);
                    }
                    // iroh's own public relays: added while none of still.fail's answers, removed once one does.
                    "iroh.publicRelays" => {
                        let on = a.get("on").and_then(Value::as_bool).unwrap_or(false);
                        for config in iroh::defaults::prod::default_relay_map().relays::<Vec<_>>() {
                            if on {
                                endpoint.insert_relay(config.url.clone(), public_relay_config(config, kept.qad)).await;
                            } else {
                                endpoint.remove_relay(&config.url).await;
                            }
                        }
                    }
                    // On exactly these relays besides those it is home on: a keeper for each new one, those of relays no
                    // longer named stopped.
                    "iroh.keep" => {
                        let mut relays: Vec<RelayUrl> = a.get("urls").and_then(Value::as_array).into_iter().flatten().map(|u| relay_url(u.as_str().unwrap_or_default())).collect::<Result<_, _>>()?;
                        let homes = kept.homes.lock().unwrap().clone();
                        relays.retain(|r| !homes.contains(r));
                        let urls: Vec<String> = relays.iter().map(ToString::to_string).collect();
                        let mut keepers = kept.keepers.lock().unwrap();
                        if kept.closed.load(Ordering::SeqCst) {
                            return Err("the endpoint is closed".into());
                        }
                        // (each stopped kept till its task has ended, for the endpoint's close to await)
                        let stopped: Vec<String> = keepers.keys().filter(|url| !urls.contains(url)).cloned().collect();
                        let mut retired = kept.retired_keepers.lock().unwrap();
                        retired.retain(|task| !task.is_finished());
                        for url in stopped {
                            if let Some(task) = keepers.remove(&url) {
                                task.abort();
                                retired.push(task);
                            }
                        }
                        drop(retired);
                        // (each hold's keeper given the endpoint's relay entries and relay token as they are then)
                        let weak_tok = Arc::downgrade(&kept);
                        let token: keep::Token = Arc::new(move || weak_tok.upgrade().and_then(|kept| kept.relay_token.lock().unwrap().clone()));
                        let weak_ent = Arc::downgrade(&kept);
                        let entries: keep::Entries = Arc::new(move |relay| {
                            let weak_ent = weak_ent.clone();
                            let relay = relay.clone();
                            Box::pin(async move {
                                match weak_ent.upgrade() {
                                    Some(kept) => kept
                                        .entries
                                        .lock()
                                        .await
                                        .iter()
                                        .filter(|(_, target)| target == &relay)
                                        .map(|(entry, _)| entry.clone())
                                        .collect(),
                                    None => Vec::new(),
                                }
                            })
                        });
                        for relay in relays {
                            let endpoint = endpoint.clone();
                            let entries = entries.clone();
                            let token = token.clone();
                            keepers.entry(relay.to_string()).or_insert_with(|| tokio::spawn(keep::keep(endpoint, relay, entries, token)));
                        }
                    }
                    // The controller of the connections made from now on.
                    "iroh.setCongestion" => endpoint.set_transport_config(transport(str_of(a, "congestion")?)?),
                    // The next `n` connections coming never answered, not even their handshake (tests: a device whose way
                    // here is gone).
                    _ => kept.held.lock().unwrap().0 = a.get("n").and_then(Value::as_u64).unwrap_or(0) as u32,
                }
                Ok(Answer::json(json!({})))
                })
                .await
            }
            // Whether the other end is still there: asked with a datagram (which a live end acknowledges at once) a few
            // times within `within` ms, true as soon as anything is heard from it (the addon's `answers`, which says why).
            "conn.answers" => {
                let conn = match self.handle(id_of(a)?)? {
                    Handle::Conn(conn) => conn,
                    Handle::Gone { .. } => return Ok(Answer::json(json!(false))),
                    _ => return Err("not a connection".into()),
                };
                let within = std::time::Duration::from_millis(a.get("within").and_then(Value::as_u64).unwrap_or(0));
                let heard = conn.stats().udp_rx.datagrams;
                let deadline = std::time::Instant::now() + within;
                let mut ask = std::time::Instant::now();
                let answers = loop {
                    if conn.close_reason().is_some() {
                        break false;
                    }
                    if conn.stats().udp_rx.datagrams > heard {
                        break true;
                    }
                    let now = std::time::Instant::now();
                    if now >= deadline {
                        break false;
                    }
                    if now >= ask {
                        match conn.send_datagram(bytes_of(&[0])) {
                            Ok(()) => {}
                            Err(iroh::endpoint::SendDatagramError::ConnectionLost(_)) => break false,
                            Err(_) => break true,
                        }
                        ask = now + within / 3;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                };
                Ok(Answer::json(json!(answers)))
            }
            other => Err(format!("no operation {other}")),
        }
    }

    pub(crate) fn run_iroh_sync(&self, op: &str, a: &Value) -> Result<Value, String> {
        // What the DHT lookup's socket and lookups went through since the last take, while the core records (`keep`;
        // false: none kept from now on): the record's `dht:` lines (client/core-ts mesh.ts, vendor/n0-mainline's `stillfail`).
        if op == "dht.said" {
            let (lines, dropped) = n0_mainline::stillfail::said(a.get("keep").and_then(Value::as_bool).unwrap_or(false));
            return Ok(json!({ "lines": lines.into_iter().map(|s| json!({ "at": s.at_ms, "text": s.text })).collect::<Vec<_>>(), "dropped": dropped }));
        }
        let handle = self.handle(id_of(a)?)?;
        match (op, handle) {
            ("iroh.endpointId", Handle::Endpoint(e, _)) => Ok(json!(hex::encode(e.id().as_bytes()))),
            ("iroh.addAddr", Handle::Endpoint(e, _)) => {
                let addr = endpoint_addr(a.get("addr").ok_or("missing addr")?)?;
                e.address_lookup().map_err(err)?.add(iroh::address_lookup::MemoryLookup::from_endpoint_info([addr]));
                Ok(Value::Null)
            }
            ("iroh.sockets", Handle::Endpoint(e, _)) => Ok(json!(e.bound_sockets().iter().map(ToString::to_string).collect::<Vec<_>>())),
            ("iroh.sockets", Handle::Unbound { .. }) => Ok(json!([])),
            // How it runs now: "relay", "direct", or null while none is chosen.
            ("conn.via", Handle::Conn(c)) => {
                let paths = c.paths();
                let ways: Vec<_> = paths.iter().collect();
                let chosen = chosen_way(&ways.iter().map(|p| (p.is_selected(), p.is_relay(), p.stats().udp_tx.datagrams)).collect::<Vec<_>>());
                Ok(chosen.map(|i| json!(if ways[i].is_relay() { "relay" } else { "direct" })).unwrap_or(Value::Null))
            }
            ("conn.via", Handle::Gone { .. }) => Ok(Value::Null),
            ("iroh.relayStatus", Handle::Endpoint(e, _)) => Ok(Value::Array(e.home_relay_status().get().iter().map(|s| json!({ "url": s.url().to_string(), "connected": s.is_connected(), "access": s.access_url().to_string(), "conflict": s.same_endpoint_id_connected() })).collect())),
            ("conn.alpn", Handle::Conn(c)) => Ok(json!(hex::encode(c.alpn()))),
            ("conn.remoteId", Handle::Conn(c)) => Ok(json!(hex::encode(c.remote_id().as_bytes()))),
            ("conn.closeReason", Handle::Conn(c)) => Ok(c.close_reason().map(|e| close_info(&e)).unwrap_or(Value::Null)),
            ("conn.paths", Handle::Conn(c)) => {
                let paths = c.paths();
                let ways: Vec<_> = paths.iter().collect();
                // `selected`: the way it goes by (chosen_way), which iroh may leave unmarked while it carries on.
                let chosen = chosen_way(&ways.iter().map(|p| (p.is_selected(), p.is_relay(), p.stats().udp_tx.datagrams)).collect::<Vec<_>>());
                Ok(Value::Array(
                ways
                    .iter()
                    .enumerate()
                    .map(|(i, p)| {
                        let (relay, ip) = match p.remote_addr() {
                            iroh::TransportAddr::Relay(url) => (Some(url.to_string()), None),
                            iroh::TransportAddr::Ip(addr) => (None, Some(addr.to_string())),
                            _ => (None, None),
                        };
                        // Packets sent and lost on this way alone: the connection's counts take in every way it tried.
                        let stats = p.stats();
                        json!({ "id": p.id().to_string(), "selected": chosen == Some(i), "relay": relay, "ip": ip, "rttMs": stats.same_path_rtt.map(|rtt| rtt.as_secs_f64() * 1000.0), "txPackets": stats.udp_tx.datagrams, "lostPackets": stats.lost_packets, "cwnd": stats.cwnd, "congestionEvents": stats.congestion_events })
                    })
                    .collect(),
                ))
            }
            // What went over it since it opened (the addon's `stats`, which says what each is for).
            ("conn.stats", Handle::Conn(c)) => {
                let s = c.stats();
                let data = |f: &iroh::endpoint::FrameStats| f.stream + f.datagram + f.crypto;
                Ok(json!({
                    "rxBytes": s.udp_rx.bytes, "txBytes": s.udp_tx.bytes, "rxPackets": s.udp_rx.datagrams, "txPackets": s.udp_tx.datagrams,
                    "rxPings": s.frame_rx.ping, "txPings": s.frame_tx.ping, "rxAckRequests": s.frame_rx.immediate_ack, "txAckRequests": s.frame_tx.immediate_ack,
                    "rxAcks": s.frame_rx.acks + s.frame_rx.path_acks, "txAcks": s.frame_tx.acks + s.frame_tx.path_acks, "rxData": data(&s.frame_rx), "txData": data(&s.frame_tx),
                }))
            }
            ("conn.remoteId", Handle::Gone { remote, .. }) => Ok(json!(remote)),
            ("conn.alpn", Handle::Gone { alpn, .. }) => Ok(json!(alpn)),
            ("conn.closeReason", Handle::Gone { reason, .. }) => Ok(reason),
            ("conn.paths", Handle::Gone { .. }) => Ok(json!([])),
            ("conn.stats", Handle::Gone { stats, .. }) => Ok(stats),
            ("iroh.endpointId", Handle::Unbound { id }) => Ok(json!(id)),
            ("iroh.addAddr", Handle::Unbound { .. }) => Ok(Value::Null),
            ("iroh.relayStatus", Handle::Unbound { .. }) => Ok(json!([])),
            (op, _) => Err(format!("no operation {op} on that handle")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The way a connection goes by where iroh marked none: the busiest direct one, a relay's only where no direct one
    /// carried anything, the only way or the first of direct ways before anything was sent, and none where a relay's may
    /// still be it.
    #[test]
    fn the_way_a_connection_goes_by_is_found_where_iroh_marks_none() {
        assert_eq!(chosen_way(&[(false, true, 3), (true, false, 0)]), Some(1));
        assert_eq!(chosen_way(&[(false, false, 12)]), Some(0));
        assert_eq!(chosen_way(&[(false, true, 0), (false, false, 12)]), Some(1));
        assert_eq!(chosen_way(&[(false, true, 40), (false, false, 2), (false, false, 9)]), Some(2));
        assert_eq!(chosen_way(&[(false, true, 5), (false, false, 0)]), Some(0));
        assert_eq!(chosen_way(&[(false, false, 0)]), Some(0));
        assert_eq!(chosen_way(&[(false, false, 0), (false, false, 0)]), Some(0));
        assert_eq!(chosen_way(&[(false, true, 0), (false, false, 0)]), None);
        assert_eq!(chosen_way(&[]), None);
    }

    /// A handshake that never ends (the device gone half way) is given up at its limit and dropped, which closes it;
    /// one that fails is said, and one that ends is taken. On the test's clock (paused: it moves when nothing else can).
    #[tokio::test(start_paused = true)]
    async fn a_handshake_never_done_is_given_up() {
        use std::sync::atomic::{AtomicBool, Ordering as O};
        struct Dropped(Arc<AtomicBool>);
        impl Drop for Dropped {
            fn drop(&mut self) {
                self.0.store(true, O::SeqCst);
            }
        }
        let dropped = Arc::new(AtomicBool::new(false));
        let never = {
            let dropped = Dropped(dropped.clone());
            async move {
                let _held = dropped;
                std::future::pending::<Result<(), String>>().await
            }
        };
        let started = tokio::time::Instant::now();
        assert!(handshake("nowhere", never, HANDSHAKE_TIMEOUT).await.is_none());
        assert_eq!(started.elapsed(), HANDSHAKE_TIMEOUT);
        assert!(dropped.load(O::SeqCst), "the handshake given up was kept");
        assert_eq!(handshake::<u8, String>("here", async { Ok(1) }, HANDSHAKE_TIMEOUT).await, Some(1));
        assert!(handshake::<u8, String>("here", async { Err("refused".into()) }, HANDSHAKE_TIMEOUT).await.is_none());
    }

    /// A bind found in use is tried again only at an address an endpoint closed here was bound at lately: once at any
    /// other, again (till it binds) at one of those, and that address forgotten once bound.
    #[tokio::test(start_paused = true)]
    async fn only_an_address_closed_here_is_bound_again() {
        use std::sync::atomic::AtomicU32;
        // (held all along: no other test binds it, or notes it closed)
        let held = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = held.local_addr().unwrap();
        let tries = AtomicU32::new(0);
        let in_use = || async {
            tries.fetch_add(1, Ordering::SeqCst);
            Err::<(), _>((true, "in use".to_string()))
        };
        assert!(bind_again_closed(Some(addr), in_use).await.is_err());
        assert_eq!(tries.load(Ordering::SeqCst), 1);

        note_closed([addr]);
        tries.store(0, Ordering::SeqCst);
        let free_at_third = || async {
            if tries.fetch_add(1, Ordering::SeqCst) < 2 { Err((true, "in use".to_string())) } else { Ok(()) }
        };
        assert!(bind_again_closed(Some(addr), free_at_third).await.is_ok());
        assert_eq!(tries.load(Ordering::SeqCst), 3);
        // (forgotten by what was bound: an endpoint of relays alone, bound at none, forgets nothing)
        forget_closed(&[]);
        assert!(closed_lately(addr));
        forget_closed(&[addr]);
        assert!(!closed_lately(addr), "kept as closed once bound again");

        // not in use: never tried again
        note_closed([addr]);
        tries.store(0, Ordering::SeqCst);
        let refused = || async {
            tries.fetch_add(1, Ordering::SeqCst);
            Err::<(), _>((false, "refused".to_string()))
        };
        assert!(bind_again_closed(Some(addr), refused).await.is_err());
        assert_eq!(tries.load(Ordering::SeqCst), 1);
        RECENTLY_CLOSED.lock().unwrap().retain(|(at, _)| *at != addr);
        drop(held);
    }

    /// The addresses taken as one another's: the same port and family, an unspecified address as any, an IPv6 scope
    /// its own.
    #[test]
    fn addresses_of_one_bind() {
        let at = |s: &str| s.parse::<std::net::SocketAddr>().unwrap();
        assert!(same_bind_addr(at("127.0.0.1:5000"), at("127.0.0.1:5000")));
        assert!(same_bind_addr(at("0.0.0.0:5000"), at("127.0.0.1:5000")));
        assert!(!same_bind_addr(at("127.0.0.1:5000"), at("127.0.0.1:5001")));
        assert!(!same_bind_addr(at("10.0.0.1:5000"), at("127.0.0.1:5000")));
        assert!(!same_bind_addr(at("127.0.0.1:5000"), at("[::1]:5000")));
        assert!(same_bind_addr(at("[fe80::1%2]:5000"), at("[fe80::1%2]:5000")));
        assert!(!same_bind_addr(at("[fe80::1%2]:5000"), at("[fe80::1%3]:5000")));
        assert!(same_bind_addr(at("[::]:5000"), at("[fe80::1%2]:5000")));
        assert!(same_bind_addr(at("[fe80::1%2]:5000"), at("[::]:5000")));
        assert!(!same_bind_addr(at("[::]:5000"), at("[fe80::1%2]:5001")));
    }

    #[test]
    fn build_relay_allowlist_covers_explicit_empty_entries_public_lookup_and_discovery() {
        let r1 = relay_url("https://relay-a.example.test/").unwrap();
        let e1 = relay_url("https://entry-a.example.test:8443/").unwrap();
        let unlisted = relay_url("https://relay.pvg-office-4.monoid-afk.dev/").unwrap();
        let prod: Vec<RelayUrl> = iroh::defaults::prod::default_relay_map().relays::<Vec<_>>().into_iter().map(|c| c.url.clone()).collect();
        assert!(!prod.is_empty());

        // Explicit allowlist with forwarding entry and allow_public = false.
        let list = build_relay_allowlist(Some(vec![r1.clone()]), false, false, &[r1.clone()], &[(e1.clone(), r1.clone())]).unwrap();
        assert!(list.contains(&r1));
        assert!(list.contains(&e1));
        assert!(!list.contains(&unlisted));
        assert!(prod.iter().all(|p| !list.contains(p)));

        // Empty explicit allowlist (LAN / Tailnet pinned endpoint).
        let empty = build_relay_allowlist(Some(vec![]), false, false, &[], &[]).unwrap();
        assert!(empty.is_empty());

        // Explicit allowlist with allow_public = true admits default prod relays.
        let with_pub = build_relay_allowlist(Some(vec![r1.clone()]), true, true, &[r1.clone()], &[]).unwrap();
        assert!(with_pub.contains(&r1));
        assert!(prod.iter().all(|p| with_pub.contains(p)));
        assert!(!with_pub.contains(&unlisted));

        // Defense-in-depth fallback when lookup = true without explicit allowlist.
        let lookup_fallback = build_relay_allowlist(None, true, false, &[r1.clone()], &[(e1.clone(), r1.clone())]).unwrap();
        assert!(lookup_fallback.contains(&r1));
        assert!(lookup_fallback.contains(&e1));
        assert!(prod.iter().all(|p| lookup_fallback.contains(p)));
        assert!(!lookup_fallback.contains(&unlisted));

        // Unrestricted endpoint (station discovery or lookup = false without explicit allowlist).
        assert!(build_relay_allowlist(None, false, false, &[r1.clone()], &[]).is_none());
        assert!(build_relay_allowlist(None, true, false, &[], &[]).is_none());
    }

    #[tokio::test]
    async fn endpoint_relay_allowlist_rejects_unlisted_relays_and_accepts_allowed_and_public() {
        let allowed = relay_url("https://relay-a.example.test/").unwrap();
        let entry = relay_url("https://entry-a.example.test:8443/").unwrap();
        let unlisted = relay_url("https://relay.pvg-office-4.monoid-afk.dev/").unwrap();
        let prod = iroh::defaults::prod::default_relay_map().relays::<Vec<_>>().into_iter().next().unwrap().url.clone();

        // Explicit allowlist + entry + allow_public = true: rejects unlisted, admits entry and prod.
        let allowlist = build_relay_allowlist(Some(vec![allowed.clone()]), true, true, &[allowed.clone()], &[(entry.clone(), allowed.clone())]).unwrap();
        let ep = Endpoint::builder(Minimal)
            .relay_mode(RelayMode::Custom(iroh::RelayMap::from_iter([allowed.clone()])))
            .relay_allowlist(allowlist)
            .bind()
            .await
            .unwrap();
        ep.insert_relay(unlisted.clone(), Arc::new(iroh::RelayConfig::from(unlisted.clone()))).await;
        assert!(ep.remove_relay(&unlisted).await.is_none(), "unlisted relay must be rejected by relay_allowlist");
        assert!(!ep.home_relay_status().get().iter().any(|s| s.url() == &unlisted));
        ep.insert_relay(entry.clone(), Arc::new(iroh::RelayConfig::from(entry.clone()))).await;
        assert!(ep.remove_relay(&entry).await.is_some(), "forwarding entry in allowlist must be accepted");
        ep.insert_relay(prod.clone(), Arc::new(iroh::RelayConfig::from(prod.clone()))).await;
        assert!(ep.remove_relay(&prod).await.is_some(), "prod relay must be accepted when allow_public is true");
        ep.close().await;

        // Empty allowlist (LAN / Tailnet): rejects any relay.
        let lan = Endpoint::builder(Minimal)
            .relay_mode(RelayMode::Disabled)
            .relay_allowlist(Vec::<RelayUrl>::new())
            .bind()
            .await
            .unwrap();
        lan.insert_relay(allowed.clone(), Arc::new(iroh::RelayConfig::from(allowed.clone()))).await;
        assert!(lan.remove_relay(&allowed).await.is_none(), "empty allowlist must reject all relays");
        lan.close().await;
    }

    #[tokio::test]
    async fn filtered_lookup_strips_unlisted_relays_keeps_ip_and_admits_dynamic_entries() {
        use iroh::address_lookup::{AddressLookup, EndpointInfo, Item};
        use n0_future::StreamExt;

        #[derive(Debug)]
        struct FakeLookup(Item);
        impl AddressLookup for FakeLookup {
            fn resolve(&self, _endpoint_id: EndpointId) -> Option<n0_future::boxed::BoxStream<Result<Item, iroh::address_lookup::Error>>> {
                Some(Box::pin(n0_future::stream::iter([Ok(self.0.clone())])))
            }
        }

        let peer_id = SecretKey::from_bytes(&[9; 32]).public();
        let ip: std::net::SocketAddr = "127.0.0.1:4321".parse().unwrap();
        let allowed_relay = relay_url("https://relay-a.example.test/").unwrap();
        let dynamic_entry = relay_url("https://entry-b.example.test:8443/").unwrap();
        let stale_dht = relay_url("https://relay.pvg-office-4.monoid-afk.dev/").unwrap();

        let info = EndpointInfo::new(peer_id)
            .with_ip_addrs(vec![ip])
            .with_relay_url(allowed_relay.clone())
            .with_relay_url(dynamic_entry.clone())
            .with_relay_url(stale_dht.clone());
        let item = Item::new(info, "dht", None);

        let allowed = Arc::new(RwLock::new(BTreeSet::from([allowed_relay.clone()])));
        let filtered = Filtered(Some(allowed.clone()), FakeLookup(item));

        // Initial resolve: keeps IP and allowed_relay, strips stale_dht and not-yet-added dynamic_entry.
        let first = filtered.resolve(peer_id).unwrap().next().await.unwrap().unwrap();
        let addrs: Vec<_> = first.endpoint_info().data.addrs().cloned().collect();
        assert!(addrs.contains(&iroh::TransportAddr::Ip(ip)));
        assert!(addrs.contains(&iroh::TransportAddr::Relay(allowed_relay.clone())));
        assert!(!addrs.contains(&iroh::TransportAddr::Relay(stale_dht.clone())));
        assert!(!addrs.contains(&iroh::TransportAddr::Relay(dynamic_entry.clone())));

        // After dynamic entry is added (as in iroh.setRelayEntries): dynamic_entry passes, stale_dht stays stripped.
        allowed.write().unwrap().insert(dynamic_entry.clone());
        let second = filtered.resolve(peer_id).unwrap().next().await.unwrap().unwrap();
        let addrs2: Vec<_> = second.endpoint_info().data.addrs().cloned().collect();
        assert!(addrs2.contains(&iroh::TransportAddr::Ip(ip)));
        assert!(addrs2.contains(&iroh::TransportAddr::Relay(allowed_relay)));
        assert!(addrs2.contains(&iroh::TransportAddr::Relay(dynamic_entry)));
        assert!(!addrs2.contains(&iroh::TransportAddr::Relay(stale_dht)));
    }

    #[tokio::test]
    async fn filtered_lookup_strips_benchmarking_ips_on_publish_and_resolve() {
        use iroh::address_lookup::{AddressLookup, EndpointData, EndpointInfo, Item, UserData};
        use n0_future::StreamExt;

        #[derive(Debug)]
        struct RecordingLookup {
            published: Arc<Mutex<Option<EndpointData>>>,
            item: Item,
        }
        impl AddressLookup for RecordingLookup {
            fn publish(&self, data: &EndpointData) {
                *self.published.lock().unwrap() = Some(data.clone());
            }
            fn resolve(&self, _endpoint_id: EndpointId) -> Option<n0_future::boxed::BoxStream<Result<Item, iroh::address_lookup::Error>>> {
                Some(Box::pin(n0_future::stream::iter([Ok(self.item.clone())])))
            }
        }

        let peer_id = SecretKey::from_bytes(&[10; 32]).public();
        let lan: std::net::SocketAddr = "192.168.1.100:58339".parse().unwrap();
        let local_station: std::net::SocketAddr = "192.168.1.106:58126".parse().unwrap();
        let tailscale: std::net::SocketAddr = "100.64.0.1:58339".parse().unwrap();
        let loopback: std::net::SocketAddr = "127.0.0.1:58339".parse().unwrap();
        let fake_v4: std::net::SocketAddr = "198.18.0.0:58339".parse().unwrap();
        let fake_v6: std::net::SocketAddr = "[::ffff:198.19.0.1]:58339".parse().unwrap();
        let relay = relay_url("https://relay-a.example.test/").unwrap();
        let user_data: UserData = "stillfail-test".parse().unwrap();

        let data = EndpointData::new(vec![
            iroh::TransportAddr::Ip(lan),
            iroh::TransportAddr::Ip(local_station),
            iroh::TransportAddr::Ip(tailscale),
            iroh::TransportAddr::Ip(loopback),
            iroh::TransportAddr::Ip(fake_v4),
            iroh::TransportAddr::Ip(fake_v6),
            iroh::TransportAddr::Relay(relay.clone()),
        ])
        .with_user_data(user_data.clone());
        let item = Item::new(EndpointInfo::from_parts(peer_id, data.clone()), "mdns", Some(42));
        let published = Arc::new(Mutex::new(None));

        // Without relay allowlist (station broadcast / unrestricted lookup): benchmarking IPs stripped on both publish and resolve.
        let bare = Filtered(None, RecordingLookup { published: published.clone(), item: item.clone() });
        bare.publish(&data);
        let pub_data = published.lock().unwrap().clone().expect("publish recorded");
        assert_eq!(pub_data.user_data(), Some(&user_data));
        let pub_addrs: Vec<_> = pub_data.addrs().cloned().collect();
        assert!(pub_addrs.contains(&iroh::TransportAddr::Ip(lan)));
        assert!(pub_addrs.contains(&iroh::TransportAddr::Ip(local_station)));
        assert!(pub_addrs.contains(&iroh::TransportAddr::Ip(tailscale)));
        assert!(pub_addrs.contains(&iroh::TransportAddr::Ip(loopback)));
        assert!(pub_addrs.contains(&iroh::TransportAddr::Relay(relay.clone())));
        assert!(!pub_addrs.contains(&iroh::TransportAddr::Ip(fake_v4)));
        assert!(!pub_addrs.contains(&iroh::TransportAddr::Ip(fake_v6)));

        let resolved = bare.resolve(peer_id).unwrap().next().await.unwrap().unwrap();
        assert_eq!(resolved.provenance(), "mdns");
        assert_eq!(resolved.last_updated(), Some(42));
        assert_eq!(resolved.endpoint_info().data.user_data(), Some(&user_data));
        let res_addrs: Vec<_> = resolved.endpoint_info().data.addrs().cloned().collect();
        assert!(res_addrs.contains(&iroh::TransportAddr::Ip(lan)));
        assert!(res_addrs.contains(&iroh::TransportAddr::Relay(relay.clone())));
        assert!(!res_addrs.contains(&iroh::TransportAddr::Ip(fake_v4)));
        assert!(!res_addrs.contains(&iroh::TransportAddr::Ip(fake_v6)));

        // With empty relay allowlist: relay stripped on resolve, benchmarking IPs stripped, valid IPs preserved.
        let empty = Arc::new(RwLock::new(BTreeSet::new()));
        let strict = Filtered(Some(empty), RecordingLookup { published: Arc::new(Mutex::new(None)), item });
        let strict_res = strict.resolve(peer_id).unwrap().next().await.unwrap().unwrap();
        let strict_addrs: Vec<_> = strict_res.endpoint_info().data.addrs().cloned().collect();
        assert!(strict_addrs.contains(&iroh::TransportAddr::Ip(lan)));
        assert!(!strict_addrs.contains(&iroh::TransportAddr::Relay(relay)));
        assert!(!strict_addrs.contains(&iroh::TransportAddr::Ip(fake_v4)));
        assert!(!strict_addrs.contains(&iroh::TransportAddr::Ip(fake_v6)));
    }

    #[tokio::test]
    async fn mobile_targets_disable_portmapper_and_bind_cleanly() {
        assert!(should_disable_portmapper("android"));
        assert!(should_disable_portmapper("ios"));
        assert!(!should_disable_portmapper("macos"));
        assert!(!should_disable_portmapper("linux"));
        assert!(!should_disable_portmapper("windows"));

        let ep = Endpoint::builder(Minimal)
            .relay_mode(RelayMode::Disabled)
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
            .bind()
            .await
            .unwrap();
        ep.close().await;
    }

    #[tokio::test]
    async fn pq_iroh_endpoints_connect_to_pq_and_classical_peers() {
        const ALPN: &[u8] = b"stillfail/pq-kex-test/1";
        let local: std::net::SocketAddr = "127.0.0.1:0".parse().unwrap();

        let pq_server = mesh_transport::pq_endpoint_builder()
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .bind_addr(local)
            .unwrap()
            .bind()
            .await
            .unwrap();
        let pq_client = mesh_transport::pq_endpoint_builder()
            .relay_mode(RelayMode::Disabled)
            .bind_addr(local)
            .unwrap()
            .bind()
            .await
            .unwrap();

        let server_addr = pq_server.addr();
        let accept = tokio::spawn({
            let s = pq_server.clone();
            async move {
                let conn = s.accept().await.unwrap().accept().unwrap().await.unwrap();
                let mut recv = conn.accept_uni().await.unwrap();
                let data = recv.read_to_end(64).await.unwrap();
                assert_eq!(data, b"pq-ok");
                conn
            }
        });
        let client_conn = pq_client.connect(server_addr, ALPN).await.unwrap();
        let mut send = client_conn.open_uni().await.unwrap();
        send.write_all(b"pq-ok").await.unwrap();
        send.finish().unwrap();
        let server_conn = accept.await.unwrap();
        client_conn.close(0u32.into(), b"done");
        server_conn.close(0u32.into(), b"done");

        // Backwards compatibility: PQ client connecting to a classical-only legacy server ([X25519, SECP256R1, SECP384R1]).
        let mut legacy_provider = rustls::crypto::aws_lc_rs::default_provider();
        legacy_provider.kx_groups = vec![
            rustls::crypto::aws_lc_rs::kx_group::X25519,
            rustls::crypto::aws_lc_rs::kx_group::SECP256R1,
            rustls::crypto::aws_lc_rs::kx_group::SECP384R1,
        ];
        let legacy_server = Endpoint::builder(iroh::endpoint::presets::Empty)
            .crypto_provider(Arc::new(legacy_provider))
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .bind_addr(local)
            .unwrap()
            .bind()
            .await
            .unwrap();
        let legacy_addr = legacy_server.addr();
        let legacy_accept = tokio::spawn({
            let s = legacy_server.clone();
            async move {
                let conn = s.accept().await.unwrap().accept().unwrap().await.unwrap();
                let mut recv = conn.accept_uni().await.unwrap();
                let data = recv.read_to_end(64).await.unwrap();
                assert_eq!(data, b"fallback-ok");
                conn
            }
        });
        let fallback_conn = pq_client.connect(legacy_addr, ALPN).await.unwrap();
        let mut send = fallback_conn.open_uni().await.unwrap();
        send.write_all(b"fallback-ok").await.unwrap();
        send.finish().unwrap();
        let legacy_conn = legacy_accept.await.unwrap();
        fallback_conn.close(0u32.into(), b"done");
        legacy_conn.close(0u32.into(), b"done");

        pq_client.close().await;
        pq_server.close().await;
        legacy_server.close().await;
    }
}
