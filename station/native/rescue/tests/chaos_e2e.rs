//! End-to-end chaos recovery tests against the real compiled `stillfail-rescue` binary
//! over a real local iroh QUIC mesh (`stillfail/rescue/1`, loopback UDP, zero external relays).
//!
//! Scenarios verified live against spawned daemon processes:
//! 1. Broken `<data>/app/` + dead primary station/front -> `ping` -> `diag` -> `control.rollback` -> recovered.
//! 2. Corrupt `<data>/stillfail.db` + dead primary -> `file.stat`/`file.read`/`exec`/`file.write`/`control.config_patch`.
//! 3. Control plane unreachable + primary `trust.json` corrupted -> offline `.bak` fallback admits peer,
//!    refuses unauthorized stranger, and duplicate `run` exits 0 when `rescue.lock` is held.
//! 4. Signed `control.upgrade_rescue` -> in-place self-`exec` / handover relaunch verified via `ping`
//!    (`installedVersion`), tampered manifests rejected, and 2x short-boot auto-rollback + `blockedVersion`.

use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use ed25519_dalek::{Signer, SigningKey};
use iroh::endpoint::presets::Minimal;
use iroh::{Endpoint, EndpointAddr, PublicKey, RelayMode, SecretKey, TransportAddr};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const RESCUE_ALPN: &[u8] = b"stillfail/rescue/1";

fn rescue_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_stillfail-rescue"))
}

fn current_platform_key() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        ("windows", "x86_64") => "win32-x64",
        other => panic!("unsupported test platform: {other:?}"),
    }
}

fn temp_data(tag: &str) -> PathBuf {
    let mut r = [0u8; 6];
    let _ = getrandom::fill(&mut r);
    let dir = std::env::temp_dir().join(format!(
        "sf-rescue-chaos-{tag}-{}-{}",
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
            "id": "ws-chaos",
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
    addr_file: PathBuf,
    addr: EndpointAddr,
    rescue_id: String,
    pid: u32,
}

impl Drop for SpawnedRescue {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn parse_addr_file(path: &Path) -> Option<(EndpointAddr, String, u32, String)> {
    let raw = fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let id = v.get("id")?.as_str()?.to_string();
    let pid = v.get("pid")?.as_u64()? as u32;
    let installed = v.get("installedVersion")?.as_str()?.to_string();
    let addrs: Vec<TransportAddr> = v
        .get("addrs")?
        .as_array()?
        .iter()
        .filter_map(|x| x.as_str()?.parse::<SocketAddr>().ok())
        .map(TransportAddr::Ip)
        .collect();
    if addrs.is_empty() {
        return None;
    }
    let pk = PublicKey::from_str(&id).ok()?;
    Some((EndpointAddr::from_parts(pk, addrs), id, pid, installed))
}

async fn spawn_rescue(
    bin: &Path,
    data: &Path,
    extra_env: &[(&str, String)],
) -> SpawnedRescue {
    let addr_file = data.join("rescue/test-addr.json");
    let _ = fs::remove_file(&addr_file);

    let mut cmd = Command::new(bin);
    cmd.args(["run", "--data"])
        .arg(data)
        .env("STILLFAIL_RESCUE_TEST_NO_RELAYS", "1")
        .env("STILLFAIL_RESCUE_TEST_ADDR_FILE", &addr_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().expect("spawn stillfail-rescue");

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some((addr, rescue_id, pid, _)) = parse_addr_file(&addr_file) {
            return SpawnedRescue {
                child,
                addr_file,
                addr,
                rescue_id,
                pid,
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

async fn wait_for_relaunch_addr(
    addr_file: &Path,
    expected_version: &str,
) -> (EndpointAddr, String, u32) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some((addr, id, pid, ver)) = parse_addr_file(addr_file) {
            if ver == expected_version {
                return (addr, id, pid);
            }
        }
        if Instant::now() >= deadline {
            panic!("timed out waiting for relaunched stillfail-rescue version {expected_version}");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn make_client_endpoint(key: SecretKey) -> Endpoint {
    Endpoint::builder(Minimal)
        .secret_key(key)
        .relay_mode(RelayMode::Disabled)
        .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
        .unwrap()
        .bind()
        .await
        .unwrap()
}

async fn call_rescue(
    ep: &Endpoint,
    addr: EndpointAddr,
    op: &str,
    args: Value,
    body: &[u8],
) -> Result<(Value, Vec<u8>), String> {
    let conn = tokio::time::timeout(Duration::from_secs(5), ep.connect(addr, RESCUE_ALPN))
        .await
        .map_err(|_| "connect timeout".to_string())?
        .map_err(|e| e.to_string())?;
    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;

    let head = json!({
        "op": op,
        "args": args,
        "bodyLen": body.len(),
    });
    let head_bytes = serde_json::to_vec(&head).unwrap();
    let len_be = (head_bytes.len() as u32).to_be_bytes();
    send.write_all(&len_be).await.map_err(|e| e.to_string())?;
    send.write_all(&head_bytes).await.map_err(|e| e.to_string())?;
    if !body.is_empty() {
        send.write_all(body).await.map_err(|e| e.to_string())?;
    }
    send.finish().map_err(|e| e.to_string())?;

    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf)
        .await
        .map_err(|e| e.to_string())?;
    let resp_head_len = u32::from_be_bytes(len_buf) as usize;
    let mut resp_head_bytes = vec![0u8; resp_head_len];
    recv.read_exact(&mut resp_head_bytes)
        .await
        .map_err(|e| e.to_string())?;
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
            .map_err(|e| e.to_string())?;
    }
    conn.close(0u32.into(), b"done");
    Ok((resp_head, resp_body))
}

fn sign_rescue_manifest(
    signing_key: &SigningKey,
    version: &str,
    build: u64,
    platform: &str,
    bin_bytes: &[u8],
) -> (Value, String) {
    let pub_b64 = B64.encode(signing_key.verifying_key().as_bytes());
    let key_id = hex::encode(Sha256::digest(signing_key.verifying_key().as_bytes()))[..16].to_string();
    let bin_sha = hex::encode(Sha256::digest(bin_bytes));
    let ext = if platform == "win32-x64" { ".exe" } else { "" };
    let words = json!({
        "kind": "stillfail-rescue-release",
        "version": version,
        "build": build,
        "commit": "abcdef0123456789",
        "builds": {
            platform: {
                "file": format!("rescue/stillfail-rescue-{version}-{platform}{ext}"),
                "sha256": bin_sha,
                "size": bin_bytes.len(),
            }
        }
    });
    let payload = serde_json::to_vec(&words).unwrap();
    let sig = signing_key.sign(&payload);
    let manifest = json!({
        "version": version,
        "build": build,
        "commit": "abcdef0123456789",
        "release": B64.encode(&payload),
        "signature": B64.encode(sig.to_bytes()),
        "key": key_id,
    });
    (manifest, pub_b64)
}

#[tokio::test]
#[ignore = "side: real stillfail-rescue process and loopback UDP"]
async fn chaos_1_broken_app_and_dead_front_recovered_via_rollback() {
    let data = temp_data("broken-app");
    let peer_key = SecretKey::from_bytes(&[0x31u8; 32]);
    let peer_id = peer_key.public().to_string();
    let self_id = hex::encode([0x11u8; 32]);
    write_trust_file(&data.join("rescue/trust.json"), &self_id, &[peer_id]);

    // Simulate broken release in <data>/app/ and known-good release in <data>/app.old/,
    // plus dead front PID and recent crash log while primary station is completely absent.
    fs::create_dir_all(data.join("app")).unwrap();
    fs::create_dir_all(data.join("app.old")).unwrap();
    fs::create_dir_all(data.join("run")).unwrap();
    fs::write(data.join("app/VERSION"), "0.1.99999\n").unwrap();
    fs::write(data.join("app/BROKEN"), "syntax error in bad release\n").unwrap();
    fs::write(data.join("app.old/VERSION"), "0.1.99990\n").unwrap();
    fs::write(data.join("app.old/GOOD"), "known-good station\n").unwrap();
    fs::write(data.join("run/front.pid"), "999999\n").unwrap();
    fs::write(data.join("stillfail.log"), "FATAL: failed to load broken station bundle\n").unwrap();
    fs::write(data.join("config.json"), "{\"autoUpdate\":true}\n").unwrap();

    let srv = spawn_rescue(&rescue_bin(), &data, &[]).await;
    let client = make_client_endpoint(peer_key).await;

    // 1. Ping confirms independent rescue daemon is reachable.
    let (ping_h, _) = call_rescue(&client, srv.addr.clone(), "ping", json!({}), &[])
        .await
        .expect("ping failed");
    assert_eq!(ping_h["ok"], true);
    assert_eq!(ping_h["result"]["rescueId"], srv.rescue_id);
    assert_eq!(ping_h["result"]["os"], std::env::consts::OS);
    assert_eq!(ping_h["result"]["arch"], std::env::consts::ARCH);

    // 2. Diag exposes broken app version, rollback target, dead front, and crash log.
    let (diag1, _) = call_rescue(&client, srv.addr.clone(), "diag", json!({}), &[])
        .await
        .expect("diag failed");
    assert_eq!(diag1["ok"], true);
    assert_eq!(diag1["result"]["appVersion"], "0.1.99999");
    assert_eq!(diag1["result"]["appOldVersion"], "0.1.99990");
    assert_eq!(diag1["result"]["frontAlive"], false);
    assert!(diag1["result"]["logs"]["stillfail"].as_str().unwrap().contains("broken station bundle"));

    // 3. Roll back app.old -> app and hold auto-update so the bad release isn't re-installed.
    let (rb, _) = call_rescue(
        &client,
        srv.addr.clone(),
        "control.rollback",
        json!({ "restart": false, "holdAutoUpdate": true, "reason": "broken app 0.1.99999" }),
        &[],
    )
    .await
    .expect("rollback failed");
    assert_eq!(rb["ok"], true);
    assert_eq!(rb["result"]["rolledBack"], true);
    assert_eq!(rb["result"]["fromVersion"], "0.1.99999");
    assert_eq!(rb["result"]["toVersion"], "0.1.99990");

    // 4. Follow-up diag & disk state verify clean atomic recovery.
    let (diag2, _) = call_rescue(&client, srv.addr.clone(), "diag", json!({}), &[])
        .await
        .expect("diag after rollback failed");
    assert_eq!(diag2["result"]["appVersion"], "0.1.99990");
    assert_eq!(diag2["result"]["appOldVersion"], "0.1.99999");
    assert!(data.join("app/GOOD").exists());
    assert!(data.join("app.old/BROKEN").exists());
    let cfg: Value = serde_json::from_str(&fs::read_to_string(data.join("config.json")).unwrap()).unwrap();
    assert_eq!(cfg["autoUpdate"], false);

    let audit = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
    assert!(audit.contains("\"op\":\"control.rollback\""));
    assert!(audit.contains("broken app 0.1.99999"));

    client.close().await;
    drop(srv);
    let _ = fs::remove_dir_all(&data);
}

#[tokio::test]
#[ignore = "side: real stillfail-rescue process and loopback UDP"]
async fn chaos_2_corrupt_db_recovered_via_file_ops_and_exec() {
    let data = temp_data("corrupt-db");
    let peer_key = SecretKey::from_bytes(&[0x32u8; 32]);
    let peer_id = peer_key.public().to_string();
    let self_id = hex::encode([0x12u8; 32]);
    write_trust_file(&data.join("rescue/trust.json"), &self_id, &[peer_id]);

    // Simulate corrupt SQLite database preventing primary station from booting.
    let db_path = data.join("stillfail.db");
    fs::write(&db_path, b"NOT_A_VALID_SQLITE_HEADER_CORRUPT_DB").unwrap();

    let srv = spawn_rescue(&rescue_bin(), &data, &[]).await;
    let client = make_client_endpoint(peer_key).await;

    // 1. Inspect corrupt DB via file.stat + file.read.
    let (st, _) = call_rescue(
        &client,
        srv.addr.clone(),
        "file.stat",
        json!({ "path": db_path.to_string_lossy() }),
        &[],
    )
    .await
    .expect("file.stat failed");
    assert_eq!(st["ok"], true);
    assert_eq!(st["result"]["exists"], true);
    assert_eq!(st["result"]["size"], 36);

    let (rd, rd_body) = call_rescue(
        &client,
        srv.addr.clone(),
        "file.read",
        json!({ "path": db_path.to_string_lossy(), "offset": 0, "maxBytes": 64 }),
        &[],
    )
    .await
    .expect("file.read failed");
    assert_eq!(rd["ok"], true);
    assert_eq!(rd_body, b"NOT_A_VALID_SQLITE_HEADER_CORRUPT_DB");

    // 2. Quarantine corrupt DB via rescue exec (with audit reason).
    let quarantine_cmd = if cfg!(windows) {
        "move stillfail.db stillfail.db.corrupt"
    } else {
        "mv stillfail.db stillfail.db.corrupt && echo quarantined"
    };
    let (ex, _) = call_rescue(
        &client,
        srv.addr.clone(),
        "exec",
        json!({
            "command": quarantine_cmd,
            "cwd": data.to_string_lossy(),
            "timeoutMs": 10000,
            "reason": "quarantine corrupt stillfail.db"
        }),
        &[],
    )
    .await
    .expect("exec failed");
    assert_eq!(ex["ok"], true);
    assert_eq!(ex["result"]["exitCode"], 0);
    assert!(!db_path.exists());
    assert!(data.join("stillfail.db.corrupt").exists());

    // 3. Write repaired config via file.write and patch it via control.config_patch.
    let cfg_path = data.join("config.json");
    let (wr, _) = call_rescue(
        &client,
        srv.addr.clone(),
        "file.write",
        json!({ "path": cfg_path.to_string_lossy(), "mode": 0o600 }),
        b"{\"engine\":\"pion\",\"autoUpdate\":true}\n",
    )
    .await
    .expect("file.write failed");
    assert_eq!(wr["ok"], true);

    let (patch, _) = call_rescue(
        &client,
        srv.addr.clone(),
        "control.config_patch",
        json!({ "patch": { "engine": "node" }, "reason": "fallback to node after db repair" }),
        &[],
    )
    .await
    .expect("config_patch failed");
    assert_eq!(patch["ok"], true);
    let patched: Value = serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
    assert_eq!(patched["engine"], "node");
    assert_eq!(patched["autoUpdate"], true);
    assert!(data.join("config.json.bak").exists());

    let audit = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
    assert!(audit.contains("quarantine corrupt stillfail.db"));
    assert!(audit.contains("fallback to node after db repair"));

    client.close().await;
    drop(srv);
    let _ = fs::remove_dir_all(&data);
}

#[tokio::test]
#[ignore = "side: real stillfail-rescue process and loopback UDP"]
async fn chaos_3_offline_control_plane_corrupt_trust_bak_and_lock_exit_zero() {
    let data = temp_data("offline-bak");
    let peer_key = SecretKey::from_bytes(&[0x33u8; 32]);
    let stranger_key = SecretKey::from_bytes(&[0x99u8; 32]);
    let peer_id = peer_key.public().to_string();
    let self_id = hex::encode([0x13u8; 32]);

    // Corrupt primary trust.json while trust.json.bak holds the last verified offline snapshot
    // (simulating crash mid-write while cloud control plane is completely unreachable).
    fs::write(data.join("rescue/trust.json"), "{truncated-json").unwrap();
    write_trust_file(&data.join("rescue/trust.json.bak"), &self_id, &[peer_id]);

    let srv = spawn_rescue(&rescue_bin(), &data, &[]).await;
    let peer_client = make_client_endpoint(peer_key).await;
    let stranger_client = make_client_endpoint(stranger_key).await;

    // 1. Authorized peer succeeds purely from offline trust.json.bak.
    let (ok_res, _) = call_rescue(&peer_client, srv.addr.clone(), "ping", json!({}), &[])
        .await
        .expect("authorized peer should succeed via trust.json.bak");
    assert_eq!(ok_res["ok"], true);

    // 2. Unauthorized stranger is rejected and audited.
    let bad_res = call_rescue(&stranger_client, srv.addr.clone(), "ping", json!({}), &[]).await;
    assert!(bad_res.is_err(), "stranger must be refused");

    // 3. A second `stillfail-rescue run` while rescue.lock is held exits cleanly with code 0
    //    (prevents Windows Task Scheduler RestartCount retry loops after detached handover).
    let dup = Command::new(rescue_bin())
        .args(["run", "--data"])
        .arg(&data)
        .env("STILLFAIL_RESCUE_TEST_NO_RELAYS", "1")
        .output()
        .expect("spawn duplicate stillfail-rescue");
    assert_eq!(
        dup.status.code(),
        Some(0),
        "duplicate run while lock held must exit 0, stderr={}",
        String::from_utf8_lossy(&dup.stderr)
    );

    let audit = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
    assert!(audit.contains("\"admitted\":false"));

    peer_client.close().await;
    stranger_client.close().await;
    drop(srv);
    let _ = fs::remove_dir_all(&data);
}

#[tokio::test]
#[ignore = "side: real stillfail-rescue process and loopback UDP"]
async fn chaos_4_live_upgrade_self_exec_and_short_boot_auto_rollback() {
    let data = temp_data("live-upgrade");
    let peer_key = SecretKey::from_bytes(&[0x34u8; 32]);
    let peer_id = peer_key.public().to_string();
    let self_id = hex::encode([0x14u8; 32]);
    write_trust_file(&data.join("rescue/trust.json"), &self_id, &[peer_id]);

    // Build a compact upgrade payload (debug Rust binaries with DWARF info can exceed the 64 MiB
    // wire body cap, whereas stripped release binaries are ~6 MiB): on Unix, a tiny #!/bin/sh
    // wrapper that `exec`s the real `stillfail-rescue` binary passes `--self-check` and preserves
    // the exact PID across in-place `exec`!
    let upgrade_payload: Vec<u8> = {
        #[cfg(unix)]
        {
            let real_path = rescue_bin();
            let escaped = real_path.to_string_lossy().replace('\'', "'\\''");
            format!("#!/bin/sh\nexec '{escaped}' \"$@\"\n").into_bytes()
        }
        #[cfg(not(unix))]
        {
            let raw = fs::read(rescue_bin()).unwrap();
            if raw.len() > 64 * 1024 * 1024 {
                // Skip oversized unstripped debug binary on Windows only.
                let _ = fs::remove_dir_all(&data);
                return;
            }
            raw
        }
    };

    // Seed <data>/rescue/bin/current/stillfail-rescue[.exe] at version 0.1.10000.
    let bin_file = if cfg!(windows) {
        "stillfail-rescue.exe"
    } else {
        "stillfail-rescue"
    };
    let current_dir = data.join("rescue/bin/current");
    let prev_dir = data.join("rescue/bin/prev");
    fs::create_dir_all(&current_dir).unwrap();
    let current_bin = current_dir.join(bin_file);
    let prev_bin = prev_dir.join(bin_file);
    fs::write(&current_bin, &upgrade_payload).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&current_bin, fs::Permissions::from_mode(0o755)).unwrap();
    }
    fs::write(data.join("rescue/VERSION"), "0.1.10000\n").unwrap();

    // Generate Ed25519 release signing keypair for this test.
    let signing_key = SigningKey::from_bytes(&[0x55u8; 32]);
    let platform = current_platform_key();
    let (manifest_ok, pub_b64) =
        sign_rescue_manifest(&signing_key, "0.1.10001", 10001, platform, &upgrade_payload);

    let mut srv = spawn_rescue(
        &current_bin,
        &data,
        &[("STILLFAIL_RELEASE_KEYS", pub_b64.clone())],
    )
    .await;
    let client = make_client_endpoint(peer_key).await;

    // 1. Baseline ping reports installedVersion 0.1.10000.
    let (p0, _) = call_rescue(&client, srv.addr.clone(), "ping", json!({}), &[])
        .await
        .expect("baseline ping failed");
    assert_eq!(p0["result"]["installedVersion"], "0.1.10000");

    // 2. Tampered binary payload (wrong sha256) is refused without touching bin/current or restarting.
    let (bad_res, _) = call_rescue(
        &client,
        srv.addr.clone(),
        "control.upgrade_rescue",
        json!({ "manifest": manifest_ok }),
        b"corrupted-binary-payload",
    )
    .await
    .expect("tampered upgrade rpc transport failed");
    assert_eq!(bad_res["ok"], false);
    assert!(bad_res["error"].as_str().unwrap().contains("size") || bad_res["error"].as_str().unwrap().contains("sha256"));

    // 3. Valid Ed25519-signed upgrade pushes payload -> backs up prev, swaps current, and relaunches!
    let (upg, _) = call_rescue(
        &client,
        srv.addr.clone(),
        "control.upgrade_rescue",
        json!({ "manifest": manifest_ok, "reason": "chaos slow-channel upgrade" }),
        &upgrade_payload,
    )
    .await
    .expect("upgrade_rescue failed");
    assert_eq!(upg["ok"], true, "upgrade failed: {upg}");
    assert_eq!(upg["result"]["upgraded"], true);
    assert_eq!(upg["result"]["fromVersion"], "0.1.10000");
    assert_eq!(upg["result"]["toVersion"], "0.1.10001");
    assert!(prev_bin.exists());

    // 4. Wait for relaunched daemon to publish its new address & version 0.1.10001, then ping it live!
    let (new_addr, new_id, new_pid) = wait_for_relaunch_addr(&srv.addr_file, "0.1.10001").await;
    assert_eq!(new_id, srv.rescue_id, "rescueId must stay stable across upgrade");
    #[cfg(unix)]
    assert_eq!(new_pid, srv.pid, "Unix upgrade must exec in-place preserving PID");
    srv.addr = new_addr;

    let (p1, _) = call_rescue(&client, srv.addr.clone(), "ping", json!({}), &[])
        .await
        .expect("ping after live self-exec upgrade failed");
    assert_eq!(p1["ok"], true);
    assert_eq!(p1["result"]["installedVersion"], "0.1.10001");

    // Shut down upgraded daemon cleanly to test 2x short-boot auto-rollback on startup.
    client.close().await;
    drop(srv);

    // 5. Simulate a bad pending upgrade 0.1.10002 that already had 2 short boots; booting it again
    //    must trigger automatic rollback prev (0.1.10001) -> current, record audit entry,
    //    mark 0.1.10002 as blockedVersion in state.json, and refuse re-pushing 0.1.10002!
    fs::write(data.join("rescue/VERSION"), "0.1.10002\n").unwrap();
    fs::create_dir_all(&prev_dir).unwrap();
    fs::write(prev_dir.join("VERSION"), "0.1.10001\n").unwrap();
    fs::write(
        data.join("rescue/state.json"),
        serde_json::to_string_pretty(&json!({
            "stableVersion": "0.1.10001",
            "pendingVersion": "0.1.10002",
            "consecutiveShortBoots": 2,
            "lastBootMs": 1795900000000u64,
        }))
        .unwrap(),
    )
    .unwrap();
    // Ensure prev holds the good executable so rollback execs it cleanly.
    fs::write(&prev_bin, &upgrade_payload).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&prev_bin, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let srv_rb = spawn_rescue(
        &current_bin,
        &data,
        &[("STILLFAIL_RELEASE_KEYS", pub_b64)],
    )
    .await;
    let state_after: Value =
        serde_json::from_str(&fs::read_to_string(data.join("rescue/state.json")).unwrap()).unwrap();
    assert_eq!(state_after["blockedVersion"], "0.1.10002");
    assert!(state_after.get("pendingVersion").map_or(true, |v| v.is_null()));
    let ver_after = fs::read_to_string(data.join("rescue/VERSION")).unwrap();
    assert_eq!(ver_after.trim(), "0.1.10001");
    let audit = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
    assert!(audit.contains("\"op\":\"lifecycle.auto_rollback\""));

    // Attempting to push the blocked 0.1.10002 version again over real iroh must be refused.
    let (manifest_blocked, _) =
        sign_rescue_manifest(&signing_key, "0.1.10002", 10002, platform, &upgrade_payload);
    let client2 = make_client_endpoint(SecretKey::from_bytes(&[0x34u8; 32])).await;
    let (blk_res, _) = call_rescue(
        &client2,
        srv_rb.addr.clone(),
        "control.upgrade_rescue",
        json!({ "manifest": manifest_blocked }),
        &upgrade_payload,
    )
    .await
    .expect("blocked upgrade rpc transport failed");
    assert_eq!(blk_res["ok"], false);
    assert!(blk_res["error"].as_str().unwrap().contains("blocked"));

    client2.close().await;
    drop(srv_rb);
    let _ = fs::remove_dir_all(&data);
}
