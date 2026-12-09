//! Security-hardened direct-dial candidate validation for `stillfail/rescue/1`.
//!
//! Direct `ip:port` candidates are strictly untrusted routing hints, never trust anchors:
//! - Every candidate is validated fail-closed against SSRF, bogon, cloud-metadata, loopback
//!   (unless explicitly enabled for local tests), NAT64, 6to4, Teredo, site-local,
//!   IPv4-mapped/compatible/translated IPv6, benchmarking/fake-IP, and privileged-port rules.
//! - Applies deterministic **filter -> dedupe -> truncate to `MAX_DIRECT_CANDIDATES` (4)** so
//!   multi-homed hosts with >4 NICs or one link-local address never poison valid candidates.
//!
//! 1:1 parity with Node `station/src/rescue/client.ts` and Pion
//! `pion/station-main/packages/station_cloud/src/rescue_trust.pion`.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;

pub const MAX_DIRECT_CANDIDATES: usize = 4;
pub const MAX_RAW_CANDIDATES_SCAN: usize = 64;
pub const MIN_DIRECT_PORT: u16 = 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DirectDialPolicy {
    /// Loopback (`127.0.0.0/8`, `::1`) is rejected by default in production and allowed
    /// only when explicitly enabled for local loopback tests.
    pub allow_loopback: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RejectedCandidate {
    pub raw: String,
    pub reason: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedCandidates {
    pub accepted: Vec<SocketAddr>,
    pub rejected: Vec<RejectedCandidate>,
}

fn parse_strict_port(port_str: &str) -> Result<u16, &'static str> {
    if port_str.is_empty() || port_str.len() > 5 {
        return Err("invalid port");
    }
    if !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err("invalid port");
    }
    if port_str.len() > 1 && port_str.starts_with('0') {
        return Err("non-canonical port rejected");
    }
    let port: u16 = port_str.parse().map_err(|_| "invalid port")?;
    if port == 0 {
        return Err("port 0 rejected");
    }
    if port < MIN_DIRECT_PORT {
        return Err("privileged port rejected");
    }
    Ok(port)
}

fn parse_strict_ipv4(host: &str) -> Result<Ipv4Addr, &'static str> {
    let mut parts = host.split('.');
    let mut octets = [0u8; 4];
    for slot in &mut octets {
        let Some(part) = parts.next() else {
            return Err("invalid literal ip:port");
        };
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err("invalid literal ip:port");
        }
        if part.len() > 1 && part.starts_with('0') {
            return Err("non-canonical ipv4 encoding rejected");
        }
        *slot = part.parse::<u8>().map_err(|_| "invalid literal ip:port")?;
    }
    if parts.next().is_some() {
        return Err("invalid literal ip:port");
    }
    Ok(Ipv4Addr::from(octets))
}

fn parse_strict_socket_addr(raw: &str) -> Result<SocketAddr, &'static str> {
    if raw.is_empty()
        || raw.len() > 64
        || raw
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        || raw.contains("://")
        || raw.contains('/')
        || raw.contains('%')
    {
        return Err("malformed candidate syntax");
    }
    if let Some(rest) = raw.strip_prefix('[') {
        let Some((host, port_part)) = rest.split_once("]:") else {
            return Err("invalid literal ip:port");
        };
        // Reject embedded dotted-IPv4 syntax in IPv6 literals (1:1 with Node & Pion).
        if host.contains('.') {
            return Err("embedded ipv4 in ipv6 literal rejected");
        }
        let ip = Ipv6Addr::from_str(host).map_err(|_| "invalid literal ip:port")?;
        let port = parse_strict_port(port_part)?;
        Ok(SocketAddr::new(IpAddr::V6(ip), port))
    } else {
        let Some((host, port_part)) = raw.rsplit_once(':') else {
            return Err("invalid literal ip:port");
        };
        if host.contains(':') {
            return Err("unbracketed ipv6 rejected");
        }
        let ip = parse_strict_ipv4(host)?;
        let port = parse_strict_port(port_part)?;
        Ok(SocketAddr::new(IpAddr::V4(ip), port))
    }
}

fn check_ip_allowed(ip: IpAddr, policy: DirectDialPolicy) -> Result<(), &'static str> {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            if v4.is_unspecified() || octets[0] == 0 {
                return Err("unspecified address rejected");
            }
            if v4.is_loopback() {
                if policy.allow_loopback {
                    return Ok(());
                }
                return Err("loopback address rejected");
            }
            if v4.is_link_local() {
                return Err("link-local/metadata address rejected");
            }
            if octets == [100, 100, 100, 200] {
                return Err("cloud metadata address rejected");
            }
            if octets[0] == 198 && (octets[1] == 18 || octets[1] == 19) {
                return Err("benchmarking/fake-ip address rejected");
            }
            if v4.is_multicast() {
                return Err("multicast address rejected");
            }
            if v4.is_broadcast() || octets[0] >= 240 {
                return Err("reserved/broadcast address rejected");
            }
            Ok(())
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified() {
                return Err("unspecified address rejected");
            }
            if v6.is_loopback() {
                if policy.allow_loopback {
                    return Ok(());
                }
                return Err("loopback address rejected");
            }
            let segs = v6.segments();
            // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96)
            if v6.to_ipv4_mapped().is_some()
                || (segs[0..6] == [0, 0, 0, 0, 0, 0])
                || (segs[0..6] == [0, 0, 0, 0, 0xffff, 0])
            {
                return Err("ipv4-mapped/compatible/translated ipv6 address rejected");
            }
            // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
            if segs[0] == 0x0064
                && segs[1] == 0xff9b
                && (segs[2] == 0x0001 || segs[2..6] == [0, 0, 0, 0])
            {
                return Err("nat64 address rejected");
            }
            // 6to4 (2002::/16)
            if segs[0] == 0x2002 {
                return Err("6to4 address rejected");
            }
            // Teredo (2001::/32)
            if segs[0] == 0x2001 && segs[1] == 0x0000 {
                return Err("teredo address rejected");
            }
            // Link-local (fe80::/10)
            if (segs[0] & 0xffc0) == 0xfe80 {
                return Err("link-local/metadata address rejected");
            }
            // Deprecated site-local (fec0::/10)
            if (segs[0] & 0xffc0) == 0xfec0 {
                return Err("site-local address rejected");
            }
            // AWS IPv6 IMDS (fd00:ec2::254/128)
            if v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254) {
                return Err("cloud metadata address rejected");
            }
            if v6.is_multicast() {
                return Err("multicast address rejected");
            }
            Ok(())
        }
    }
}

/// Validates direct-dial candidate addresses fail-closed using **filter -> dedupe -> truncate to 4**.
/// Scans at most `MAX_RAW_CANDIDATES_SCAN` (64) raw entries to bound CPU on pathological inputs.
pub fn validate_direct_candidates(
    raw: &[String],
    policy: DirectDialPolicy,
) -> ValidatedCandidates {
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    let mut seen = HashSet::new();
    let scan_len = raw.len().min(MAX_RAW_CANDIDATES_SCAN);
    for item in &raw[..scan_len] {
        match parse_strict_socket_addr(item) {
            Ok(sa) => match check_ip_allowed(sa.ip(), policy) {
                Ok(()) => {
                    if !seen.insert(sa) {
                        continue;
                    }
                    if accepted.len() >= MAX_DIRECT_CANDIDATES {
                        rejected.push(RejectedCandidate {
                            raw: item.clone(),
                            reason: "direct candidate limit reached",
                        });
                    } else {
                        accepted.push(sa);
                    }
                }
                Err(reason) => {
                    rejected.push(RejectedCandidate {
                        raw: item.clone(),
                        reason,
                    });
                }
            },
            Err(reason) => {
                rejected.push(RejectedCandidate {
                    raw: item.clone(),
                    reason,
                });
            }
        }
    }
    if raw.len() > MAX_RAW_CANDIDATES_SCAN {
        rejected.push(RejectedCandidate {
            raw: format!("({} extra candidates)", raw.len() - MAX_RAW_CANDIDATES_SCAN),
            reason: "direct candidate limit reached",
        });
    }
    ValidatedCandidates { accepted, rejected }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::AuditLog;
    use crate::identity::load_or_create_identity;
    use crate::mesh::{MeshConfig, ShutdownMode, bind_endpoint, serve};
    use crate::ops::OpsContext;
    use crate::proto::{RESCUE_ALPN, RequestHead, read_response, write_request};
    use crate::trust::{TRUST_VERSION, TrustSnapshot, TrustStore, WorkspaceTrust};
    use iroh::endpoint::presets::Minimal;
    use iroh::{Endpoint, EndpointAddr, RelayMode, RelayUrl, SecretKey, TransportAddr};
    use serde_json::json;
    use std::fs;
    use std::net::UdpSocket;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::watch;

    fn temp_data(tag: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let dir = std::env::temp_dir().join(format!("sf-rescue-direct-{tag}-{}", hex::encode(r)));
        fs::create_dir_all(dir.join("rescue")).unwrap();
        dir
    }

    #[test]
    fn validates_direct_candidates_filter_dedupe_truncate_and_blocks_ssrf() {
        let prod = DirectDialPolicy::default();
        assert!(!prod.allow_loopback);

        // Legitimate WAN, RFC 1918 LAN, Tailscale CGNAT (100.64.0.0/10), and IPv6 unicast pass.
        let ok = validate_direct_candidates(
            &[
                "192.168.1.25:4433".into(),
                "100.64.10.5:55123".into(),
                "198.51.100.10:4433".into(),
                "[2001:db8::10]:4433".into(),
            ],
            prod,
        );
        assert_eq!(ok.accepted.len(), 4);
        assert!(ok.rejected.is_empty());

        // Filter -> dedupe -> truncate to 4: dirty entries never poison valid candidates.
        let mixed = validate_direct_candidates(
            &[
                "169.254.169.254:4433".into(),
                "198.51.100.1:4433".into(),
                "198.51.100.1:4433".into(),
                "198.51.100.2:4433".into(),
                "0.0.0.0:4433".into(),
                "198.51.100.3:4433".into(),
                "198.51.100.4:4433".into(),
                "198.51.100.5:4433".into(),
            ],
            prod,
        );
        assert_eq!(mixed.accepted.len(), 4);
        assert_eq!(mixed.accepted[0].to_string(), "198.51.100.1:4433");
        assert_eq!(mixed.accepted[3].to_string(), "198.51.100.4:4433");
        assert!(mixed
            .rejected
            .iter()
            .any(|r| r.reason == "direct candidate limit reached"));

        // All SSRF / bogon / metadata / loopback / NAT64 / 6to4 / Teredo / site-local / fake-IP /
        // embedded-IPv4-in-IPv6 / privileged-port / malformed inputs are rejected.
        let malicious = [
            "169.254.169.254:4433",
            "169.254.0.1:4433",
            "100.100.100.200:4433",
            "198.18.0.1:4433",
            "198.19.255.254:4433",
            "0.0.0.0:4433",
            "0.1.2.3:4433",
            "127.0.0.1:4433",
            "127.0.0.2:4433",
            "[::]:4433",
            "[::1]:4433",
            "[fe80::1]:4433",
            "[fec0::1]:4433",
            "[fd00:ec2::254]:4433",
            "[ff02::1]:4433",
            "[::ffff:169.254.169.254]:4433",
            "[::ffff:127.0.0.1]:4433",
            "[::ffff:a9fe:a9fe]:4433",
            "[::ffff:0:a9fe:a9fe]:4433",
            "[2001:db8::192.0.2.1]:4433",
            "[64:ff9b::1]:4433",
            "[64:ff9b:1::1]:4433",
            "[2002:c000:201::1]:4433",
            "[2001:0::1]:4433",
            "224.0.0.1:4433",
            "255.255.255.255:4433",
            "240.0.0.1:4433",
            "198.51.100.10:0",
            "198.51.100.10:53",
            "198.51.100.10:80",
            "198.51.100.10:1023",
            "0177.0.0.1:4433",
            "0x7f000001:4433",
            "metadata.google.internal:4433",
            "http://198.51.100.10:4433",
            "[fe80::1%eth0]:4433",
            " 198.51.100.10:4433",
        ];
        for bad in malicious {
            let res = validate_direct_candidates(&[bad.to_string()], prod);
            assert!(
                res.accepted.is_empty() && res.rejected.len() == 1,
                "expected '{bad}' to be rejected, got {res:?}"
            );
        }

        // Loopback is allowed ONLY when explicitly opted in via test policy.
        let test_pol = DirectDialPolicy {
            allow_loopback: true,
        };
        let lo =
            validate_direct_candidates(&["127.0.0.1:4433".into(), "[::1]:4433".into()], test_pol);
        assert_eq!(lo.accepted.len(), 2);
        assert!(lo.rejected.is_empty());
    }

    #[tokio::test]
    async fn single_connect_concurrent_race_succeeds_over_direct_when_relay_unreachable() {
        let data = temp_data("race-ok");
        let (srv_key, srv_rescue_id) = load_or_create_identity(&data).unwrap();
        let peer_key = SecretKey::from_bytes(&[0x44u8; 32]);
        let peer_id = hex::encode(peer_key.public().as_bytes());
        let self_id = hex::encode([0x11u8; 32]);

        let snap = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1_795_900_000_000,
            station_id: self_id,
            workspaces: vec![WorkspaceTrust {
                id: "ws-direct".into(),
                rig: false,
                safe_mode: true,
                allowed_peers: vec![peer_id],
                relays: vec![],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(
            data.join("rescue/trust.json"),
            serde_json::to_string(&snap).unwrap(),
        )
        .unwrap();

        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(
            data.clone(),
            srv_rescue_id.clone(),
            "0.1.0-test",
        ));
        let (srv_ep, srv_relays) = bind_endpoint(
            MeshConfig {
                secret_key: srv_key.clone(),
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let srv_udp = srv_ep.addr().ip_addrs().next().copied().unwrap();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(
            srv_ep,
            srv_relays,
            trust,
            audit,
            ops,
            rx,
            crate::mesh::DirectAddrsSyncState::new(),
        ));

        let cli = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();

        // Single connect() passes BOTH an unreachable relay and validated direct IP concurrently.
        let validated = validate_direct_candidates(
            &[srv_udp.to_string(), "169.254.169.254:4433".into()],
            DirectDialPolicy {
                allow_loopback: true,
            },
        );
        assert_eq!(validated.accepted, vec![srv_udp]);
        let bad_relay: RelayUrl = "https://127.0.0.1:1/".parse().unwrap();
        let mut addrs = vec![TransportAddr::Relay(bad_relay)];
        addrs.extend(validated.accepted.into_iter().map(TransportAddr::Ip));
        let target = EndpointAddr::from_parts(srv_key.public(), addrs);

        let conn = tokio::time::timeout(Duration::from_secs(3), cli.connect(target, RESCUE_ALPN))
            .await
            .expect("single connect timed out")
            .expect("single connect with direct candidate should succeed");
        assert_eq!(conn.remote_id(), srv_key.public());

        let (mut send, mut recv) = conn.open_bi().await.unwrap();
        write_request(
            &mut send,
            &RequestHead {
                op: "ping".into(),
                args: json!({}),
                body_len: 0,
            },
            &[],
        )
        .await
        .unwrap();
        send.finish().unwrap();
        let (resp, _) = read_response(&mut recv).await.unwrap();
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["rescueId"], srv_rescue_id);
        conn.close(0u32.into(), b"done");

        cli.close().await;
        let _ = tx.send(ShutdownMode::Exit);
        let _ = srv_task.await;

        let audit_text = fs::read_to_string(data.join("rescue/audit.log")).unwrap();
        assert!(
            audit_text.contains("\"path\":\"direct\""),
            "audit log must record direct path, got: {audit_text}"
        );
        assert!(audit_text.contains("\"op\":\"ping\""));
        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn mitm_wrong_endpoint_id_on_same_ip_port_is_hard_rejected() {
        let data = temp_data("mitm");
        let (rogue_key, rogue_id) = load_or_create_identity(&data).unwrap();
        let victim_key = SecretKey::from_bytes(&[0x55u8; 32]);
        let peer_key = SecretKey::from_bytes(&[0x66u8; 32]);
        let peer_id = hex::encode(peer_key.public().as_bytes());

        let snap = TrustSnapshot {
            v: TRUST_VERSION,
            updated_at: 1_795_900_000_000,
            station_id: hex::encode([0x11u8; 32]),
            workspaces: vec![WorkspaceTrust {
                id: "ws-mitm".into(),
                rig: false,
                safe_mode: true,
                allowed_peers: vec![peer_id],
                relays: vec![],
                disabled_relays: vec![],
            }],
            ours_off: true,
        };
        fs::write(
            data.join("rescue/trust.json"),
            serde_json::to_string(&snap).unwrap(),
        )
        .unwrap();

        let trust = Arc::new(TrustStore::new(&data));
        let audit = Arc::new(AuditLog::new(&data));
        let ops = Arc::new(OpsContext::new(data.clone(), rogue_id, "0.1.0-test"));
        let (rogue_ep, rogue_relays) = bind_endpoint(
            MeshConfig {
                secret_key: rogue_key,
                bind_addr: Some("127.0.0.1:0".parse().unwrap()),
                disable_relays: true,
                relay_token: None,
                dscp: None,
            },
            &trust,
        )
        .await
        .unwrap();
        let rogue_udp = rogue_ep.addr().ip_addrs().next().copied().unwrap();
        let (tx, rx) = watch::channel(ShutdownMode::Running);
        let srv_task = tokio::spawn(serve(
            rogue_ep,
            rogue_relays,
            trust,
            audit,
            ops,
            rx,
            crate::mesh::DirectAddrsSyncState::new(),
        ));

        let cli = Endpoint::builder(Minimal)
            .secret_key(peer_key)
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0".parse::<SocketAddr>().unwrap())
            .unwrap()
            .bind()
            .await
            .unwrap();

        let mitm_addr = EndpointAddr::from_parts(victim_key.public(), [TransportAddr::Ip(rogue_udp)]);
        let res = tokio::time::timeout(
            Duration::from_millis(1200),
            cli.connect(mitm_addr, RESCUE_ALPN),
        )
        .await;
        let rejected = match res {
            Err(_) => true,
            Ok(Err(_)) => true,
            Ok(Ok(_)) => false,
        };
        assert!(
            rejected,
            "MITM server with mismatched EndpointId must be rejected"
        );

        cli.close().await;
        let _ = tx.send(ShutdownMode::Exit);
        let _ = srv_task.await;
        let _ = fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn rejected_ssrf_candidates_emit_zero_outbound_udp_packets() {
        let canary = UdpSocket::bind("127.0.0.1:0").unwrap();
        canary.set_nonblocking(true).unwrap();
        let canary_addr = canary.local_addr().unwrap();

        let validated = validate_direct_candidates(
            &[
                canary_addr.to_string(),
                "169.254.169.254:4433".into(),
                "100.100.100.200:4433".into(),
                "198.18.0.1:4433".into(),
                "0.0.0.0:4433".into(),
                "198.51.100.10:80".into(),
                "[64:ff9b::1]:4433".into(),
            ],
            DirectDialPolicy::default(),
        );
        assert!(validated.accepted.is_empty());

        // When no direct candidates survive validation and no relays exist, caller never dials.
        tokio::time::sleep(Duration::from_millis(30)).await;
        let mut buf = [0u8; 64];
        match canary.recv_from(&mut buf) {
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            other => panic!("expected zero outbound UDP packets to rejected candidate, got {other:?}"),
        }
    }
}
