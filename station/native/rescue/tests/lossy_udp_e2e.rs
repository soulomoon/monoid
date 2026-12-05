//! Deterministic lossy-UDP chaos test for `stillfail-rescue` (`stillfail/rescue/1`).
//!
//! Routes real iroh QUIC traffic between a client endpoint and the real `stillfail-rescue`
//! daemon through a deterministic local UDP forwarding proxy injecting 20% packet loss and
//! 120 ms RTT (60 ms each way), exercising `ping`, `diag`, and a 6+ s `exec` to assert zero
//! `stream read timed out` failures under cross-border-like loss and latency.

use std::collections::VecDeque;
use std::fs;
use std::io::ErrorKind;
use std::net::{SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use iroh::endpoint::{QuicTransportConfig, presets::Minimal};
use iroh::{Endpoint, EndpointAddr, PublicKey, RelayMode, SecretKey, TransportAddr};
use serde_json::{Value, json};

const RESCUE_ALPN: &[u8] = b"stillfail/rescue/1";

fn rescue_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_stillfail-rescue"))
}

fn temp_data(tag: &str) -> PathBuf {
    let mut r = [0u8; 6];
    let _ = getrandom::fill(&mut r);
    let dir = std::env::temp_dir().join(format!(
        "sf-rescue-lossy-{tag}-{}-{}",
        std::process::id(),
        hex::encode(r)
    ));
    fs::create_dir_all(dir.join("rescue")).unwrap();
    dir
}

fn write_trust_file(path: &Path, self_id: &str, allowed_peers: &[String]) {
    let snap = json!({
        "v": 1,
        "updatedAt": 1795900000000u64,
        "stationId": self_id,
        "workspaces": [{
            "id": "ws-lossy",
            "rig": false,
            "safeMode": false,
            "allowedPeers": allowed_peers,
            "relays": [],
            "disabledRelays": [],
        }],
        "oursOff": true,
    });
    fs::write(path, serde_json::to_string_pretty(&snap).unwrap()).unwrap();
}

struct SpawnedRescue {
    child: Child,
    pk: PublicKey,
    server_udp: SocketAddr,
    rescue_id: String,
}

impl Drop for SpawnedRescue {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn parse_addr_file(path: &Path) -> Option<(PublicKey, SocketAddr, String)> {
    let raw = fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let id = v.get("id")?.as_str()?.to_string();
    let addr = v
        .get("addrs")?
        .as_array()?
        .iter()
        .find_map(|x| x.as_str()?.parse::<SocketAddr>().ok())?;
    let pk = PublicKey::from_str(&id).ok()?;
    Some((pk, addr, id))
}

async fn spawn_rescue(data: &Path) -> SpawnedRescue {
    let addr_file = data.join("rescue/test-addr.json");
    let _ = fs::remove_file(&addr_file);

    let mut child = Command::new(rescue_bin())
        .args(["run", "--data"])
        .arg(data)
        .env("STILLFAIL_RESCUE_TEST_NO_RELAYS", "1")
        .env("STILLFAIL_RESCUE_TEST_ADDR_FILE", &addr_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn stillfail-rescue");

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some((pk, server_udp, rescue_id)) = parse_addr_file(&addr_file) {
            return SpawnedRescue {
                child,
                pk,
                server_udp,
                rescue_id,
            };
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("stillfail-rescue exited prematurely before binding: {status}");
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            panic!("timed out waiting for stillfail-rescue test-addr.json");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// Deterministic local UDP forwarding proxy bridging IPv6 `[::1]` (client side) to IPv4
/// `127.0.0.1` (server side) while injecting fixed one-way latency and seeded pseudo-random
/// packet loss in both directions.
///
/// Bridging IPv6 <-> IPv4 guarantees at the OS-socket layer that neither endpoint can bypass
/// the proxy via QUIC `ADD_ADDRESS` / multipath direct-IP hole punching.
struct LossyUdpProxy {
    client_listen_addr: SocketAddr,
    stop: Arc<AtomicBool>,
    forwarded: Arc<AtomicU64>,
    dropped: Arc<AtomicU64>,
    handle: Option<JoinHandle<()>>,
}

impl LossyUdpProxy {
    fn start(server_addr: SocketAddr, drop_percent: u64, one_way_delay: Duration, seed: u64) -> Self {
        let cli_sock = UdpSocket::bind("[::1]:0").expect("bind ipv6 client-facing proxy udp socket");
        let srv_sock = UdpSocket::bind("127.0.0.1:0").expect("bind ipv4 server-facing proxy udp socket");
        cli_sock.set_nonblocking(true).expect("set cli_sock nonblocking");
        srv_sock.set_nonblocking(true).expect("set srv_sock nonblocking");
        let client_listen_addr = cli_sock.local_addr().expect("cli_sock local_addr");
        let stop = Arc::new(AtomicBool::new(false));
        let forwarded = Arc::new(AtomicU64::new(0));
        let dropped = Arc::new(AtomicU64::new(0));

        let stop_t = stop.clone();
        let fwd_t = forwarded.clone();
        let drp_t = dropped.clone();

        let handle = thread::spawn(move || {
            let mut rng = if seed == 0 { 0x9e37_79b9_7f4a_7c15 } else { seed };
            let mut next_u64 = || {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                rng
            };

            let mut last_client: Option<SocketAddr> = None;
            // (release_at, to_server, dst, payload)
            let mut queue: VecDeque<(Instant, bool, SocketAddr, Vec<u8>)> = VecDeque::new();
            let mut buf = [0u8; 65535];

            while !stop_t.load(Ordering::Relaxed) {
                loop {
                    match cli_sock.recv_from(&mut buf) {
                        Ok((n, src)) => {
                            last_client = Some(src);
                            if (next_u64() % 100) < drop_percent {
                                drp_t.fetch_add(1, Ordering::Relaxed);
                            } else {
                                fwd_t.fetch_add(1, Ordering::Relaxed);
                                queue.push_back((
                                    Instant::now() + one_way_delay,
                                    true,
                                    server_addr,
                                    buf[..n].to_vec(),
                                ));
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                        Err(_) => break,
                    }
                }

                loop {
                    match srv_sock.recv_from(&mut buf) {
                        Ok((n, _src)) => {
                            let Some(c) = last_client else { continue };
                            if (next_u64() % 100) < drop_percent {
                                drp_t.fetch_add(1, Ordering::Relaxed);
                            } else {
                                fwd_t.fetch_add(1, Ordering::Relaxed);
                                queue.push_back((
                                    Instant::now() + one_way_delay,
                                    false,
                                    c,
                                    buf[..n].to_vec(),
                                ));
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                        Err(_) => break,
                    }
                }

                let now = Instant::now();
                while let Some((release_at, _, _, _)) = queue.front() {
                    if *release_at > now {
                        break;
                    }
                    let (_, to_server, dst, payload) = queue.pop_front().unwrap();
                    if to_server {
                        let _ = srv_sock.send_to(&payload, dst);
                    } else {
                        let _ = cli_sock.send_to(&payload, dst);
                    }
                }

                thread::sleep(Duration::from_millis(1));
            }
        });

        Self {
            client_listen_addr,
            stop,
            forwarded,
            dropped,
            handle: Some(handle),
        }
    }

    fn addr(&self) -> SocketAddr {
        self.client_listen_addr
    }

    fn forwarded(&self) -> u64 {
        self.forwarded.load(Ordering::Relaxed)
    }

    fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

impl Drop for LossyUdpProxy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn client_bbr3_transport() -> QuicTransportConfig {
    let mut bbr = noq::congestion::Bbr3Config::default();
    bbr.initial_window(256 * 1024)
        .loss_thresh(0.30)
        .gate_lower_bounds_on_loss_thresh(true);
    let controller: Arc<dyn noq::congestion::ControllerFactory + Send + Sync> = Arc::new(bbr);
    QuicTransportConfig::builder()
        .congestion_controller_factory(controller)
        .stream_receive_window(iroh::endpoint::VarInt::from_u32(4 * 1024 * 1024))
        .datagram_send_buffer_size(4 * 1024 * 1024)
        .datagram_receive_buffer_size(Some(4 * 1024 * 1024))
        .default_path_keep_alive_interval(Duration::from_secs(1))
        .default_path_max_idle_timeout(Duration::from_secs(3))
        .max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(10 * 60_000).into()))
        .build()
}

async fn call_rescue_with_budgets(
    ep: &Endpoint,
    addr: EndpointAddr,
    op: &str,
    args: Value,
    connect_budget: Duration,
    exec_budget: Duration,
) -> Result<(Value, Vec<u8>), String> {
    let conn = tokio::time::timeout(connect_budget, ep.connect(addr, RESCUE_ALPN))
        .await
        .map_err(|_| "connect timeout".to_string())?
        .map_err(|e| e.to_string())?;

    let io_res = tokio::time::timeout(exec_budget, async {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        let head = json!({
            "op": op,
            "args": args,
            "bodyLen": 0,
        });
        let head_bytes = serde_json::to_vec(&head).unwrap();
        let len_be = (head_bytes.len() as u32).to_be_bytes();
        send.write_all(&len_be).await.map_err(|e| e.to_string())?;
        send.write_all(&head_bytes).await.map_err(|e| e.to_string())?;
        send.finish().map_err(|e| e.to_string())?;

        let mut len_buf = [0u8; 4];
        recv.read_exact(&mut len_buf)
            .await
            .map_err(|e| format!("stream read failed: {e}"))?;
        let resp_head_len = u32::from_be_bytes(len_buf) as usize;
        let mut resp_head_bytes = vec![0u8; resp_head_len];
        recv.read_exact(&mut resp_head_bytes)
            .await
            .map_err(|e| format!("stream read failed: {e}"))?;
        let resp_head: Value =
            serde_json::from_slice(&resp_head_bytes).map_err(|e| e.to_string())?;
        let body_len = resp_head
            .get("bodyLen")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize;
        let mut resp_body = vec![0u8; body_len];
        if body_len > 0 {
            recv.read_exact(&mut resp_body)
                .await
                .map_err(|e| format!("stream read failed: {e}"))?;
        }
        Ok::<(Value, Vec<u8>), String>((resp_head, resp_body))
    })
    .await;

    conn.close(0u32.into(), b"done");
    match io_res {
        Ok(res) => res,
        Err(_) => Err("rescue stream read timed out".to_string()),
    }
}

#[tokio::test]
#[ignore = "side: real stillfail-rescue process, lossy loopback UDP proxy"]
async fn lossy_udp_20pct_120ms_rtt_ping_diag_and_long_exec_zero_timeouts() {
    let data = temp_data("20pct-120ms");
    let peer_key = SecretKey::from_bytes(&[0x44u8; 32]);
    let peer_id = peer_key.public().to_string();
    let self_id = hex::encode([0x14u8; 32]);
    write_trust_file(&data.join("rescue/trust.json"), &self_id, &[peer_id]);

    let srv = spawn_rescue(&data).await;
    // 20% deterministic bidirectional packet loss + 60 ms one-way delay (120 ms RTT).
    let proxy = LossyUdpProxy::start(
        srv.server_udp,
        20,
        Duration::from_millis(60),
        0x5EED_C0DE_2026_1129,
    );
    let proxied_addr = EndpointAddr::from_parts(srv.pk, [TransportAddr::Ip(proxy.addr())]);

    // Bind the client exclusively on IPv6 `[::1]:0` (clearing default IPv4 transports) so it
    // can physically reach `stillfail-rescue` (bound on IPv4 `127.0.0.1`) ONLY through the proxy.
    let client = Endpoint::builder(Minimal)
        .secret_key(peer_key)
        .relay_mode(RelayMode::Disabled)
        .clear_ip_transports()
        .transport_config(client_bbr3_transport())
        .bind_addr("[::1]:0".parse::<SocketAddr>().unwrap())
        .unwrap()
        .bind()
        .await
        .unwrap();

    // 1. Ping under 20% loss + 120 ms RTT.
    let (ping_h, _) = call_rescue_with_budgets(
        &client,
        proxied_addr.clone(),
        "ping",
        json!({}),
        Duration::from_secs(10),
        Duration::from_secs(5),
    )
    .await
    .expect("ping must succeed without stream read timed out under 20% loss + 120ms RTT");
    assert_eq!(ping_h["ok"], true);
    assert_eq!(ping_h["result"]["rescueId"], srv.rescue_id);

    // 2. Diag under 20% loss + 120 ms RTT.
    let (diag_h, _) = call_rescue_with_budgets(
        &client,
        proxied_addr.clone(),
        "diag",
        json!({}),
        Duration::from_secs(10),
        Duration::from_secs(5),
    )
    .await
    .expect("diag must succeed without stream read timed out under 20% loss + 120ms RTT");
    assert_eq!(diag_h["ok"], true);

    // 3. 2 MiB file.read under 20% loss + 120 ms RTT (stresses BBRv3 loss_thresh=0.30 vs Cubic cwnd collapse).
    let bulk_path = data.join("lossy-bulk-2mib.bin");
    let bulk_expected: Vec<u8> = (0u32..(2 * 1024 * 1024)).map(|i| ((i * 31 + 7) & 0xFF) as u8).collect();
    fs::write(&bulk_path, &bulk_expected).unwrap();
    let bulk_t0 = Instant::now();
    let (read_h, read_body) = call_rescue_with_budgets(
        &client,
        proxied_addr.clone(),
        "file.read",
        json!({ "path": bulk_path.to_string_lossy(), "offset": 0, "maxBytes": bulk_expected.len() }),
        Duration::from_secs(10),
        Duration::from_secs(20),
    )
    .await
    .expect("2 MiB file.read must succeed under 20% loss + 120ms RTT");
    let bulk_elapsed = bulk_t0.elapsed();
    assert_eq!(read_h["ok"], true);
    assert_eq!(read_body.len(), bulk_expected.len());
    assert_eq!(read_body, bulk_expected);
    eprintln!(
        "lossy_udp_e2e: 2 MiB file.read completed in {:.2}s (fwd={}, drp={})",
        bulk_elapsed.as_secs_f64(),
        proxy.forwarded(),
        proxy.dropped()
    );
    assert!(
        bulk_elapsed <= Duration::from_secs(15),
        "2 MiB file.read under 20% loss + 120ms RTT took {bulk_elapsed:?}, expected <= 15s with BBRv3"
    );

    // 4. Long-running exec spanning >6 s (crossing PATH_KEEP_ALIVE=1s and PATH_IDLE=3s multiple times).
    let exec_cmd = if cfg!(windows) {
        "ping -n 7 127.0.0.1 >nul && echo lossy-exec-ok"
    } else {
        "sleep 6 && printf 'lossy-exec-ok'"
    };
    let pkts_before_exec = proxy.forwarded() + proxy.dropped();
    let exec_t0 = Instant::now();
    let (exec_h, _) = call_rescue_with_budgets(
        &client,
        proxied_addr.clone(),
        "exec",
        json!({
            "command": exec_cmd,
            "timeoutMs": 15000,
            "reason": "lossy udp chaos test"
        }),
        Duration::from_secs(10),
        Duration::from_secs(18),
    )
    .await
    .expect("6s exec must complete without stream read timed out under 20% loss + 120ms RTT");
    let exec_elapsed = exec_t0.elapsed();
    let pkts_during_exec = (proxy.forwarded() + proxy.dropped()).saturating_sub(pkts_before_exec);
    assert_eq!(exec_h["ok"], true);
    assert_eq!(exec_h["result"]["exitCode"], 0);
    assert!(
        exec_h["result"]["stdout"]
            .as_str()
            .unwrap_or("")
            .contains("lossy-exec-ok"),
        "unexpected exec stdout: {exec_h}"
    );
    assert!(
        exec_elapsed >= Duration::from_secs(5),
        "exec finished too quickly ({exec_elapsed:?}), expected >= 5s"
    );
    assert!(
        pkts_during_exec >= 6,
        "expected keepalive/exec UDP packets through proxy during 6s exec, got {pkts_during_exec}"
    );

    // 5. Follow-up ping confirms clean recovery after long-lived lossy stream.
    let (ping2_h, _) = call_rescue_with_budgets(
        &client,
        proxied_addr,
        "ping",
        json!({}),
        Duration::from_secs(10),
        Duration::from_secs(5),
    )
    .await
    .expect("follow-up ping must succeed under 20% loss + 120ms RTT");
    assert_eq!(ping2_h["ok"], true);

    // Confirm the UDP proxy genuinely injected packet loss throughout the session.
    let fwd = proxy.forwarded();
    let drp = proxy.dropped();
    let total = fwd + drp;
    assert!(total >= 50, "expected >= 50 UDP packets through proxy, got {total} (fwd={fwd}, drp={drp})");
    assert!(drp > 0, "expected non-zero dropped packets, got 0 / {total}");
    let drop_pct = (drp as f64) * 100.0 / (total as f64);
    assert!(
        (8.0..=35.0).contains(&drop_pct),
        "expected ~20% drop rate, got {drop_pct:.1}% ({drp}/{total})"
    );

    client.close().await;
    drop(proxy);
    drop(srv);
    let _ = fs::remove_dir_all(&data);
}
