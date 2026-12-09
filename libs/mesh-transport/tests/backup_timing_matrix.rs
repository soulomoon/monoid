//! S3 Blackhole & Failover Matrix verification for `Builder::backup_path_timing(5s, 15s)` paired with
//! `mesh_transport::selection::Selector` and `mesh_transport::backup_timing::backup_timing`.
//!
//! Run with:
//! `cargo test --manifest-path libs/mesh-transport/Cargo.toml --test backup_timing_matrix -- --ignored --nocapture`

use iroh::{
    Endpoint, EndpointAddr, RelayMode, SecretKey, TransportAddr,
    endpoint::{
        Connection, QuicTransportConfig, presets::Minimal,
        transports::{CustomEndpoint, CustomSender, CustomTransport, RecvInfo, Transmit},
    },
};
use iroh_base::CustomAddr;
use mesh_transport::{backup_timing::backup_timing, hub::Hub, selection::Selector};
use std::{
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

const ALPN: &[u8] = b"s3-matrix/1";
const PATH_KEEP_ALIVE: Duration = Duration::from_secs(1);
const PATH_IDLE: Duration = Duration::from_secs(6);

#[derive(Debug)]
struct LinkCounters {
    tx_c2s: AtomicU64,
    tx_s2c: AtomicU64,
    rx_c2s: AtomicU64,
    rx_s2c: AtomicU64,
    drop_c2s: AtomicBool,
    drop_s2c: AtomicBool,
}

impl LinkCounters {
    fn new() -> Self {
        Self {
            tx_c2s: AtomicU64::new(0),
            tx_s2c: AtomicU64::new(0),
            rx_c2s: AtomicU64::new(0),
            rx_s2c: AtomicU64::new(0),
            drop_c2s: AtomicBool::new(false),
            drop_s2c: AtomicBool::new(false),
        }
    }

    fn reset_counts(&self) {
        self.tx_c2s.store(0, Ordering::Relaxed);
        self.tx_s2c.store(0, Ordering::Relaxed);
        self.rx_c2s.store(0, Ordering::Relaxed);
        self.rx_s2c.store(0, Ordering::Relaxed);
    }

    fn total_tx(&self) -> u64 {
        self.tx_c2s.load(Ordering::Relaxed) + self.tx_s2c.load(Ordering::Relaxed)
    }
}

#[derive(Debug)]
struct SimPacket {
    src: CustomAddr,
    dst: CustomAddr,
    bytes: Vec<u8>,
}

#[derive(Debug)]
struct PipeSender {
    transport_id: u64,
    local: CustomAddr,
    is_client: bool,
    counters: Arc<LinkCounters>,
    one_way_delay: Duration,
    peer_tx: mpsc::UnboundedSender<SimPacket>,
}

impl CustomSender for PipeSender {
    fn is_valid_send_addr(&self, addr: &CustomAddr) -> bool {
        addr.id() == self.transport_id
    }

    fn poll_send(
        &self,
        _cx: &mut Context<'_>,
        dst: &CustomAddr,
        src: Option<&CustomAddr>,
        transmit: &Transmit<'_>,
    ) -> Poll<io::Result<()>> {
        if dst.id() != self.transport_id {
            return Poll::Ready(Err(io::Error::other("unexpected transport id")));
        }
        let size = transmit.segment_size.unwrap_or(transmit.contents.len());
        if size == 0 {
            return Poll::Ready(Ok(()));
        }
        let from = src.cloned().unwrap_or_else(|| self.local.clone());
        for chunk in transmit.contents.chunks(size) {
            if self.is_client {
                self.counters.tx_c2s.fetch_add(1, Ordering::Relaxed);
                if self.counters.drop_c2s.load(Ordering::Relaxed) {
                    continue;
                }
            } else {
                self.counters.tx_s2c.fetch_add(1, Ordering::Relaxed);
                if self.counters.drop_s2c.load(Ordering::Relaxed) {
                    continue;
                }
            }
            let pkt = SimPacket {
                src: from.clone(),
                dst: dst.clone(),
                bytes: chunk.to_vec(),
            };
            let peer_tx = self.peer_tx.clone();
            let counters = self.counters.clone();
            let is_client = self.is_client;
            let delay = self.one_way_delay;
            tokio::spawn(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                let drop_now = if is_client {
                    counters.drop_c2s.load(Ordering::Relaxed)
                } else {
                    counters.drop_s2c.load(Ordering::Relaxed)
                };
                if !drop_now && peer_tx.send(pkt).is_ok() {
                    if is_client {
                        counters.rx_c2s.fetch_add(1, Ordering::Relaxed);
                    } else {
                        counters.rx_s2c.fetch_add(1, Ordering::Relaxed);
                    }
                }
            });
        }
        Poll::Ready(Ok(()))
    }
}

#[derive(Debug)]
struct PipeEndpoint {
    local: n0_watcher::Watchable<Vec<CustomAddr>>,
    sender: Arc<PipeSender>,
    rx: mpsc::UnboundedReceiver<SimPacket>,
}

impl CustomEndpoint for PipeEndpoint {
    fn watch_local_addrs(&self) -> n0_watcher::Direct<Vec<CustomAddr>> {
        self.local.watch()
    }

    fn create_sender(&self) -> Arc<dyn CustomSender> {
        self.sender.clone()
    }

    fn poll_recv(
        &mut self,
        cx: &mut Context<'_>,
        bufs: &mut [io::IoSliceMut<'_>],
        metas: &mut [noq_udp::RecvMeta],
        infos: &mut [RecvInfo],
    ) -> Poll<io::Result<usize>> {
        let mut n = 0;
        let cap = bufs.len().min(metas.len()).min(infos.len());
        while n < cap {
            match self.rx.poll_recv(cx) {
                Poll::Pending => break,
                Poll::Ready(None) if n == 0 => {
                    return Poll::Ready(Err(io::Error::other("pipe closed")));
                }
                Poll::Ready(None) => break,
                Poll::Ready(Some(pkt)) => {
                    if pkt.bytes.len() > bufs[n].len() {
                        cx.waker().wake_by_ref();
                        break;
                    }
                    bufs[n][..pkt.bytes.len()].copy_from_slice(&pkt.bytes);
                    metas[n].len = pkt.bytes.len();
                    metas[n].stride = pkt.bytes.len();
                    infos[n] = RecvInfo::new(pkt.src, Some(pkt.dst));
                    n += 1;
                }
            }
        }
        if n == 0 {
            Poll::Pending
        } else {
            Poll::Ready(Ok(n))
        }
    }
}

#[derive(Debug)]
struct PipeTransport {
    state: Mutex<Option<PipeEndpoint>>,
}

impl PipeTransport {
    fn pair(
        transport_id: u64,
        one_way_delay: Duration,
    ) -> (Arc<Self>, Arc<Self>, CustomAddr, CustomAddr, Arc<LinkCounters>) {
        let client_addr = CustomAddr::from_parts(transport_id, &[1u8; 32]);
        let server_addr = CustomAddr::from_parts(transport_id, &[2u8; 32]);
        let (c_tx, c_rx) = mpsc::unbounded_channel();
        let (s_tx, s_rx) = mpsc::unbounded_channel();
        let counters = Arc::new(LinkCounters::new());
        let client_ep = PipeEndpoint {
            local: n0_watcher::Watchable::new(vec![client_addr.clone()]),
            sender: Arc::new(PipeSender {
                transport_id,
                local: client_addr.clone(),
                is_client: true,
                counters: counters.clone(),
                one_way_delay,
                peer_tx: s_tx,
            }),
            rx: c_rx,
        };
        let server_ep = PipeEndpoint {
            local: n0_watcher::Watchable::new(vec![server_addr.clone()]),
            sender: Arc::new(PipeSender {
                transport_id,
                local: server_addr.clone(),
                is_client: false,
                counters: counters.clone(),
                one_way_delay,
                peer_tx: c_tx,
            }),
            rx: s_rx,
        };
        (
            Arc::new(Self {
                state: Mutex::new(Some(client_ep)),
            }),
            Arc::new(Self {
                state: Mutex::new(Some(server_ep)),
            }),
            client_addr,
            server_addr,
            counters,
        )
    }
}

impl CustomTransport for PipeTransport {
    fn bind(&self) -> io::Result<Box<dyn CustomEndpoint>> {
        let ep = self
            .state
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| io::Error::other("PipeTransport already bound"))?;
        Ok(Box::new(ep))
    }
}

struct MatrixPair {
    client: Endpoint,
    server: Endpoint,
    conn: Connection,
    primary_id: u64,
    standby_id: u64,
    backup_id: u64,
    primary: Arc<LinkCounters>,
    standby: Arc<LinkCounters>,
    backup: Arc<LinkCounters>,
    server_task: tokio::task::JoinHandle<()>,
}

fn prod_transport_config() -> QuicTransportConfig {
    QuicTransportConfig::builder()
        .default_path_keep_alive_interval(PATH_KEEP_ALIVE)
        .default_path_max_idle_timeout(PATH_IDLE)
        .max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(10 * 60_000).into()))
        .build()
}

async fn bind_endpoint(
    seed: u8,
    t0: Arc<PipeTransport>,
    t1: Arc<PipeTransport>,
    t2: Arc<PipeTransport>,
    backup_cfg: Option<(u32, u32)>,
) -> Endpoint {
    let hub = Arc::new(Hub::default());
    let parsed_backup = match backup_cfg {
        Some((ka, idle)) => backup_timing(Some(ka), Some(idle)).unwrap(),
        None => backup_timing(None, None).unwrap(),
    };
    let mut builder = Endpoint::builder(Minimal)
        .secret_key(SecretKey::from([seed; 32]))
        .alpns(vec![ALPN.to_vec()])
        .clear_ip_transports()
        .clear_relay_transports()
        .relay_mode(RelayMode::Disabled)
        .add_custom_transport(t0)
        .add_custom_transport(t1)
        .add_custom_transport(t2)
        .path_selector(Arc::new(Selector::new(hub)))
        .transport_config(prod_transport_config());
    if let Some((ka, idle)) = parsed_backup {
        builder = builder.backup_path_timing(ka, idle);
    }
    builder.bind().await.unwrap()
}

async fn setup_pair(
    seed_base: u8,
    id_base: u64,
    client_backup: Option<(u32, u32)>,
    server_backup: Option<(u32, u32)>,
) -> MatrixPair {
    let primary_id = id_base + 1;
    let standby_id = id_base + 2;
    let backup_id = id_base + 3;

    // Distinct one-way delays -> RTTs ~10 ms (Primary), ~50 ms (FastStandby), ~160 ms (SlowBackup).
    let (c_p, s_p, _ca_p, sa_p, primary) = PipeTransport::pair(primary_id, Duration::from_millis(5));
    let (c_s, s_s, _ca_s, sa_s, standby) = PipeTransport::pair(standby_id, Duration::from_millis(25));
    let (c_b, s_b, _ca_b, sa_b, backup) = PipeTransport::pair(backup_id, Duration::from_millis(80));

    let client = bind_endpoint(seed_base, c_p, c_s, c_b, client_backup).await;
    let server = bind_endpoint(seed_base.wrapping_add(1), s_p, s_s, s_b, server_backup).await;

    let server_clone = server.clone();
    let server_task = tokio::spawn(async move {
        while let Some(incoming) = server_clone.accept().await {
            if let Ok(conn) = incoming.await {
                tokio::spawn(async move {
                    while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                        tokio::spawn(async move {
                            let mut buf = [0u8; 256];
                            loop {
                                match recv.read(&mut buf).await {
                                    Ok(Some(n)) => {
                                        if send.write_all(&buf[..n]).await.is_err() {
                                            break;
                                        }
                                    }
                                    Ok(None) => {
                                        let _ = send.finish();
                                        break;
                                    }
                                    Err(_) => break,
                                }
                            }
                        });
                    }
                });
            }
        }
    });

    let addr = EndpointAddr::new(server.id()).with_addrs([
        TransportAddr::Custom(sa_p),
        TransportAddr::Custom(sa_s),
        TransportAddr::Custom(sa_b),
    ]);
    let conn = client.connect(addr, ALPN).await.unwrap();

    // Wait until all 3 paths are open with measured RTTs and Primary is selected.
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let paths = conn.paths();
            let all_measured = paths.len() == 3 && paths.iter().all(|p| !p.rtt().is_zero());
            let primary_selected = paths.iter().any(|p| {
                p.is_selected()
                    && matches!(p.remote_addr(), TransportAddr::Custom(c) if c.id() == primary_id)
            });
            if all_measured && primary_selected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("all 3 paths opened and primary selected");

    MatrixPair {
        client,
        server,
        conn,
        primary_id,
        standby_id,
        backup_id,
        primary,
        standby,
        backup,
        server_task,
    }
}

fn path_is_selected(conn: &Connection, transport_id: u64) -> bool {
    conn.paths().iter().any(|p| {
        p.is_selected()
            && matches!(p.remote_addr(), TransportAddr::Custom(c) if c.id() == transport_id)
    })
}

async fn echo_roundtrip(conn: &Connection, msg: &[u8]) {
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(msg).await.unwrap();
    send.finish().unwrap();
    let got = recv.read_to_end(msg.len() + 16).await.unwrap();
    assert_eq!(got, msg);
}

impl MatrixPair {
    async fn close(self) {
        self.conn.close(0u32.into(), b"done");
        self.server_task.abort();
        self.client.close().await;
        self.server.close().await;
    }
}

#[test]
fn backup_timing_validation_unit() {
    assert_eq!(backup_timing(None, None), Ok(None));
    assert_eq!(
        backup_timing(Some(5000), Some(15000)),
        Ok(Some((Duration::from_secs(5), Duration::from_secs(15))))
    );
}

#[tokio::test]
#[ignore = "real sockets: S3 backup_timing matrix (Scenario 1 & 5: 60s steady-state packet reduction + off-switch baseline)"]
async fn s3_matrix_1_and_5_steady_state_60s_and_off_switch() {
    let (on_pair, off_pair) = tokio::join!(
        setup_pair(10, 0x5331_0000, Some((5000, 15000)), Some((5000, 15000))),
        setup_pair(20, 0x5335_0000, None, None),
    );
    echo_roundtrip(&on_pair.conn, b"steady-on").await;
    echo_roundtrip(&off_pair.conn, b"steady-off").await;

    // Wait briefly for initial handshake bursts and initial Backup downgrade to settle before resetting counters.
    tokio::time::sleep(Duration::from_secs(2)).await;
    on_pair.primary.reset_counts();
    on_pair.standby.reset_counts();
    on_pair.backup.reset_counts();
    off_pair.primary.reset_counts();
    off_pair.standby.reset_counts();
    off_pair.backup.reset_counts();

    tokio::time::sleep(Duration::from_secs(60)).await;

    assert!(path_is_selected(&on_pair.conn, on_pair.primary_id), "on-pair kept primary selected");
    assert!(path_is_selected(&off_pair.conn, off_pair.primary_id), "off-pair kept primary selected");
    assert!(on_pair.conn.close_reason().is_none(), "on-pair stayed open");
    assert!(off_pair.conn.close_reason().is_none(), "off-pair stayed open");

    let (on_p_c2s, on_s_c2s, on_b_c2s) = (
        on_pair.primary.tx_c2s.load(Ordering::Relaxed),
        on_pair.standby.tx_c2s.load(Ordering::Relaxed),
        on_pair.backup.tx_c2s.load(Ordering::Relaxed),
    );
    let (on_p_tot, on_s_tot, on_b_tot) = (
        on_pair.primary.total_tx(),
        on_pair.standby.total_tx(),
        on_pair.backup.total_tx(),
    );
    let (off_p_c2s, off_s_c2s, off_b_c2s) = (
        off_pair.primary.tx_c2s.load(Ordering::Relaxed),
        off_pair.standby.tx_c2s.load(Ordering::Relaxed),
        off_pair.backup.tx_c2s.load(Ordering::Relaxed),
    );
    let (off_p_tot, off_s_tot, off_b_tot) = (
        off_pair.primary.total_tx(),
        off_pair.standby.total_tx(),
        off_pair.backup.total_tx(),
    );

    println!(
        "S3_MATRIX Scenario 1 & 5 (60s idle):\n  5s/15s ON : primary c2s={on_p_c2s} total={on_p_tot} | standby c2s={on_s_c2s} total={on_s_tot} | backup c2s={on_b_c2s} total={on_b_tot}\n  1s/6s OFF : primary c2s={off_p_c2s} total={off_p_tot} | standby c2s={off_s_c2s} total={off_s_tot} | backup c2s={off_b_c2s} total={off_b_tot}"
    );

    // Primary stays fast ~1s keep-alive in both modes.
    assert!(on_p_c2s >= 40, "5s/15s primary keeps fast 1s cadence: {on_p_c2s}");
    assert!(off_p_c2s >= 40, "1s/6s primary keeps fast 1s cadence: {off_p_c2s}");

    // Backup paths drop dramatically with 5s/15s enabled (both client & server slow -> ~12 one-way keep-alives / 60s vs ~60 / 60s).
    assert!(on_s_c2s * 2 < off_s_c2s, "standby c2s reduced cleanly: on={on_s_c2s} vs off={off_s_c2s}");
    assert!(on_b_c2s * 2 < off_b_c2s, "backup c2s reduced cleanly: on={on_b_c2s} vs off={off_b_c2s}");
    assert!(on_s_tot * 2 < off_s_tot, "standby total reduced cleanly: on={on_s_tot} vs off={off_s_tot}");
    assert!(on_b_tot * 2 < off_b_tot, "backup total reduced cleanly: on={on_b_tot} vs off={off_b_tot}");

    echo_roundtrip(&on_pair.conn, b"post-60s-on").await;
    echo_roundtrip(&off_pair.conn, b"post-60s-off").await;

    on_pair.close().await;
    off_pair.close().await;
}

#[tokio::test]
#[ignore = "real sockets: S3 backup_timing matrix (Scenario 2: mixed 5s/15s <-> 1s/6s interop)"]
async fn s3_matrix_2_mixed_endpoints_interop() {
    let (c_on_s_off, c_off_s_on) = tokio::join!(
        setup_pair(30, 0x5332_0000, Some((5000, 15000)), None),
        setup_pair(40, 0x5332_1000, None, Some((5000, 15000))),
    );

    for round in 0..4 {
        echo_roundtrip(&c_on_s_off.conn, format!("mixed-a-{round}").as_bytes()).await;
        echo_roundtrip(&c_off_s_on.conn, format!("mixed-b-{round}").as_bytes()).await;
        tokio::time::sleep(Duration::from_secs(6)).await;
    }

    assert!(c_on_s_off.conn.close_reason().is_none(), "client=5/15 server=1/6 remained open");
    assert!(c_off_s_on.conn.close_reason().is_none(), "client=1/6 server=5/15 remained open");
    assert_eq!(c_on_s_off.conn.paths().len(), 3, "all 3 paths kept on mixed pair A");
    assert_eq!(c_off_s_on.conn.paths().len(), 3, "all 3 paths kept on mixed pair B");

    println!(
        "S3_MATRIX Scenario 2 (24s mixed interop): pairA(5/15<->1/6) paths={} standby_tot={} | pairB(1/6<->5/15) paths={} standby_tot={}",
        c_on_s_off.conn.paths().len(),
        c_on_s_off.standby.total_tx(),
        c_off_s_on.conn.paths().len(),
        c_off_s_on.standby.total_tx(),
    );

    c_on_s_off.close().await;
    c_off_s_on.close().await;
}

async fn measure_primary_failover(
    seed_base: u8,
    id_base: u64,
    backup_cfg: Option<(u32, u32)>,
    drop_c2s: bool,
    drop_s2c: bool,
    label: &str,
) -> Duration {
    let pair = setup_pair(seed_base, id_base, backup_cfg, backup_cfg).await;
    let (mut send, mut recv) = pair.conn.open_bi().await.unwrap();
    send.write_all(b"warm").await.unwrap();
    let mut buf = [0u8; 4];
    recv.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"warm");

    // Let Backup status settle for >2s before injecting blackhole.
    tokio::time::sleep(Duration::from_secs(2)).await;

    let started = Instant::now();
    pair.primary.drop_c2s.store(drop_c2s, Ordering::Relaxed);
    pair.primary.drop_s2c.store(drop_s2c, Ordering::Relaxed);

    // Periodically send probe bytes or wait for stream resumption across failover.
    send.write_all(b"fail").await.unwrap();
    tokio::time::timeout(Duration::from_secs(12), recv.read_exact(&mut buf))
        .await
        .expect("stream resumed across failover in time")
        .unwrap();
    assert_eq!(&buf, b"fail");

    // Wait briefly for path selection to reflect the non-primary path cleanly.
    tokio::time::timeout(Duration::from_secs(5), async {
        while path_is_selected(&pair.conn, pair.primary_id) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("selector left dead primary path");
    let elapsed = started.elapsed();

    send.finish().unwrap();
    let _ = recv.read_to_end(16).await;
    println!(
        "S3_MATRIX Scenario 3 ({label}): resumed+switched in {:?} (selected standby={}, backup={})",
        elapsed,
        path_is_selected(&pair.conn, pair.standby_id),
        path_is_selected(&pair.conn, pair.backup_id),
    );
    assert!(pair.conn.close_reason().is_none(), "{label}: connection stayed alive");
    pair.close().await;
    elapsed
}

#[tokio::test]
#[ignore = "real sockets: S3 backup_timing matrix (Scenario 3: one-way & two-way primary blackhole failover)"]
async fn s3_matrix_3_primary_blackhole_one_way_and_two_way() {
    let (on_twoway, off_twoway) = tokio::join!(
        measure_primary_failover(50, 0x5333_0000, Some((5000, 15000)), true, true, "5s/15s two-way"),
        measure_primary_failover(54, 0x5333_1000, None, true, true, "1s/6s two-way"),
    );
    let (on_c2s, off_c2s) = tokio::join!(
        measure_primary_failover(58, 0x5333_2000, Some((5000, 15000)), true, false, "5s/15s one-way-c2s"),
        measure_primary_failover(62, 0x5333_3000, None, true, false, "1s/6s one-way-c2s"),
    );
    let (on_s2c, off_s2c) = tokio::join!(
        measure_primary_failover(66, 0x5333_4000, Some((5000, 15000)), false, true, "5s/15s one-way-s2c"),
        measure_primary_failover(70, 0x5333_5000, None, false, true, "1s/6s one-way-s2c"),
    );

    for (name, dur) in [
        ("on_twoway", on_twoway),
        ("off_twoway", off_twoway),
        ("on_c2s", on_c2s),
        ("off_c2s", off_c2s),
        ("on_s2c", on_s2c),
        ("off_s2c", off_s2c),
    ] {
        assert!(dur <= Duration::from_secs(8), "{name} failover exceeded 8s: {dur:?}");
    }
    // Confirm no regression beyond jitter (+1.5s budget vs baseline 1s/6s).
    assert!(on_twoway <= off_twoway + Duration::from_millis(1500), "two-way regression: {on_twoway:?} vs {off_twoway:?}");
    assert!(on_c2s <= off_c2s + Duration::from_millis(1500), "one-way-c2s regression: {on_c2s:?} vs {off_c2s:?}");
    assert!(on_s2c <= off_s2c + Duration::from_millis(1500), "one-way-s2c regression: {on_s2c:?} vs {off_s2c:?}");
}

async fn measure_double_blackhole(
    seed_base: u8,
    id_base: u64,
    backup_cfg: Option<(u32, u32)>,
    label: &str,
) -> Duration {
    let pair = setup_pair(seed_base, id_base, backup_cfg, backup_cfg).await;
    let (mut send, mut recv) = pair.conn.open_bi().await.unwrap();
    send.write_all(b"warm").await.unwrap();
    let mut buf = [0u8; 4];
    recv.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"warm");

    tokio::time::sleep(Duration::from_secs(2)).await;

    // Simultaneous blackhole on BOTH primary AND fast standby: only Backup remains.
    let started = Instant::now();
    pair.primary.drop_c2s.store(true, Ordering::Relaxed);
    pair.primary.drop_s2c.store(true, Ordering::Relaxed);
    pair.standby.drop_c2s.store(true, Ordering::Relaxed);
    pair.standby.drop_s2c.store(true, Ordering::Relaxed);

    send.write_all(b"bkup").await.unwrap();
    tokio::time::timeout(Duration::from_secs(15), recv.read_exact(&mut buf))
        .await
        .expect("stream resumed over slow Backup path without stalling")
        .unwrap();
    assert_eq!(&buf, b"bkup");

    tokio::time::timeout(Duration::from_secs(8), async {
        while !path_is_selected(&pair.conn, pair.backup_id) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("selector moved to Backup path");
    let elapsed = started.elapsed();

    send.finish().unwrap();
    let _ = recv.read_to_end(16).await;
    // Also verify a fresh stream after recovery runs smoothly over the promoted Backup path.
    echo_roundtrip(&pair.conn, b"post-double-blackhole-healthy").await;
    assert!(pair.conn.close_reason().is_none(), "{label}: connection healthy on promoted backup");
    println!("S3_MATRIX Scenario 4 ({label}): recovered in {elapsed:?}");
    pair.close().await;
    elapsed
}

#[tokio::test]
#[ignore = "real sockets: S3 backup_timing matrix (Scenario 4: primary + standby both blackholed -> slow backup)"]
async fn s3_matrix_4_primary_and_standby_both_blackholed_falls_back_to_slow_backup() {
    let (on_double, off_double) = tokio::join!(
        measure_double_blackhole(80, 0x5334_0000, Some((5000, 15000)), "5s/15s double-blackhole"),
        measure_double_blackhole(84, 0x5334_1000, None, "1s/6s double-blackhole"),
    );
    println!("S3_MATRIX Scenario 4 summary: 5s/15s={on_double:?} | 1s/6s={off_double:?}");
    assert!(on_double <= Duration::from_secs(13), "5s/15s double blackhole took too long: {on_double:?} (vs 1s/6s {off_double:?})");
}
