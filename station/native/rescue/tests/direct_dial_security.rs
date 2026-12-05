//! Adversarial end-to-end security tests for `stillfail-rescue` Initiator Direct-Dial Fallback
//! against real spawned `stillfail-rescue` binaries:
//! 1. Direct fallback succeeds when relays are disabled/unreachable, executes `ping` + `exec`,
//!    and records `"path":"direct"` in `<data>/rescue/audit.log`.
//! 2. Active MITM / wrong `EndpointId` on the same IP:port is hard-rejected by iroh QUIC/TLS 1.3.
//! 3. Cross-workspace / unauthorized peer dialing over direct UDP is refused (403) and audited
//!    with `"admitted":false` and `"path":"direct"`.

use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::time::{Duration, Instant};

use iroh::endpoint::presets::Minimal;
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
        "sf-rescue-direct-sec-{tag}-{}-{}",
        std::process::id(),
        hex::encode(r)
    ));
    fs::create_dir_all(dir.join("rescue")).unwrap();
    dir
}

struct SpawnedRescue {
    child: Child,
    pk: PublicKey,
    udp_addr: SocketAddr,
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
        if let Some((pk, udp_addr, rescue_id)) = parse_addr_file(&addr_file) {
            return SpawnedRescue {
                child,
                pk,
                udp_addr,
                rescue_id,
            };
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("stillfail-rescue exited prematurely: {status}");
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for stillfail-rescue test-addr.json"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn rpc_call(
    cli: &Endpoint,
    addr: EndpointAddr,
    op: &str,
    args: Value,
) -> Result<Value, String> {
    let conn = tokio::time::timeout(Duration::from_secs(3), cli.connect(addr, RESCUE_ALPN))
        .await
        .map_err(|_| "connect timed out".to_string())?
        .map_err(|e| e.to_string())?;
    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
    let head = json!({ "op": op, "args": args, "bodyLen": 0 });
    let head_bytes = serde_json::to_vec(&head).unwrap();
    send.write_all(&(head_bytes.len() as u32).to_be_bytes())
        .await
        .map_err(|e| e.to_string())?;
    send.write_all(&head_bytes)
        .await
        .map_err(|e| e.to_string())?;
    send.finish().map_err(|e| e.to_string())?;

    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf)
        .await
        .map_err(|e| e.to_string())?;
    let resp_len = u32::from_be_bytes(len_buf) as usize;
    let mut resp_bytes = vec![0u8; resp_len];
    recv.read_exact(&mut resp_bytes)
        .await
        .map_err(|e| e.to_string())?;
    conn.close(0u32.into(), b"done");
    serde_json::from_slice(&resp_bytes).map_err(|e| e.to_string())
}

#[tokio::test]
async fn direct_dial_real_daemon_exec_mitm_and_cross_workspace_isolation() {
    let data = temp_data("e2e");
    let peer_key = SecretKey::from_bytes(&[0x21u8; 32]);
    let peer_id = hex::encode(peer_key.public().as_bytes());
    let foreign_key = SecretKey::from_bytes(&[0x22u8; 32]);
    let self_id = hex::encode([0x10u8; 32]);

    let trust = json!({
        "v": 1,
        "updatedAt": 1795900000000u64,
        "stationId": self_id,
        "workspaces": [{
            "id": "ws-alpha",
            "rig": false,
            "safeMode": true,
            "allowedPeers": [peer_id],
            "relays": [],
            "disabledRelays": [],
        }],
        "oursOff": true,
    });
    fs::write(
        data.join("rescue/trust.json"),
        serde_json::to_string_pretty(&trust).unwrap(),
    )
    .unwrap();

    let srv = spawn_rescue(&data).await;

    // Verify stillfail-rescue persisted its own validated UDP bind address into `<data>/rescue/direct_addrs.json`.
    let direct_addrs_raw = fs::read_to_string(data.join("rescue/direct_addrs.json"))
        .expect("stillfail-rescue must write direct_addrs.json on startup");
    let direct_addrs_json: Value = serde_json::from_str(&direct_addrs_raw).unwrap();
    assert_eq!(direct_addrs_json["v"], 1);
    assert_eq!(direct_addrs_json["rescueId"], srv.rescue_id);
    assert!(
        direct_addrs_json["writtenAtMs"].as_u64().unwrap_or(0) > 0,
        "direct_addrs.json must include positive writtenAtMs: {direct_addrs_raw}"
    );
    assert!(
        direct_addrs_json["addrs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a.as_str() == Some(&srv.udp_addr.to_string())),
        "direct_addrs.json must include the daemon's own UDP bind address: {direct_addrs_raw}"
    );

    let cli_ok = Endpoint::builder(Minimal)
        .secret_key(peer_key)
        .relay_mode(RelayMode::Disabled)
        .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
        .unwrap()
        .bind()
        .await
        .unwrap();

    // 1. Authorized peer completes direct-dial ping + exec with zero relays.
    let legit_addr = EndpointAddr::from_parts(srv.pk, [TransportAddr::Ip(srv.udp_addr)]);
    let ping_resp = rpc_call(&cli_ok, legit_addr.clone(), "ping", json!({}))
        .await
        .expect("direct ping must succeed");
    assert_eq!(ping_resp["ok"], true);
    assert_eq!(ping_resp["result"]["rescueId"], srv.rescue_id);

    let exec_resp = rpc_call(
        &cli_ok,
        legit_addr,
        "exec",
        json!({ "command": "printf 'direct-ok'", "timeoutMs": 5000, "reason": "relay outage" }),
    )
    .await
    .expect("direct exec must succeed");
    assert_eq!(exec_resp["ok"], true);
    assert_eq!(exec_resp["result"]["stdout"], "direct-ok");

    // 2. MITM / wrong EndpointId targeting the exact same live IP:port must be hard-rejected.
    let wrong_pk = SecretKey::from_bytes(&[0x99u8; 32]).public();
    let mitm_addr = EndpointAddr::from_parts(wrong_pk, [TransportAddr::Ip(srv.udp_addr)]);
    let mitm_res = tokio::time::timeout(
        Duration::from_millis(1200),
        cli_ok.connect(mitm_addr, RESCUE_ALPN),
    )
    .await;
    let mitm_rejected = match mitm_res {
        Err(_) => true,
        Ok(Err(_)) => true,
        Ok(Ok(_)) => false,
    };
    assert!(
        mitm_rejected,
        "direct dial with wrong EndpointId to live server IP:port must be rejected"
    );

    // 3. Foreign workspace / unauthorized peer dialing directly is rejected and audited.
    let cli_foreign = Endpoint::builder(Minimal)
        .secret_key(foreign_key)
        .relay_mode(RelayMode::Disabled)
        .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
        .unwrap()
        .bind()
        .await
        .unwrap();
    let foreign_addr = EndpointAddr::from_parts(srv.pk, [TransportAddr::Ip(srv.udp_addr)]);
    let foreign_res = rpc_call(&cli_foreign, foreign_addr, "ping", json!({})).await;
    assert!(
        foreign_res.is_err(),
        "unauthorized cross-workspace peer over direct path must be refused"
    );

    cli_ok.close().await;
    cli_foreign.close().await;
    drop(srv);

    let audit_text = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
    assert!(
        audit_text.contains("\"path\":\"direct\""),
        "audit log must record direct path: {audit_text}"
    );
    assert!(audit_text.contains("\"op\":\"exec\""));
    assert!(audit_text.contains("\"admitted\":false"));
    assert!(audit_text.contains("peer not in allowed workspace roster"));

    let _ = fs::remove_dir_all(&data);
}
