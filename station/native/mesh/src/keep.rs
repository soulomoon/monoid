//! From mesh/station/src/keep.rs. The station on every one of still.fail's relays, not only its home one.
//!
//! A relay passes packets on only to whoever is linked to it, and iroh keeps a link only to its home relay (the
//! nearest): one it sends nothing on is let go after a minute. So a station abroad, at home on Cloudflare's relay, was
//! out of reach of a phone in mainland China, which seldom gets through to Cloudflare (2026-10-01, bft in Tokyo); the
//! phone's packets on the other relays went nowhere. iroh 1.x takes one relay transport per endpoint, so a station
//! cannot be at home on several: each relay gets a keeper instead, a small endpoint of its own on that relay alone (no
//! IP), which the station stays connected to through that relay. The connection's keep-alives (`KEEPER_KEEP_ALIVE`,
//! every 15 s) are the station sending on the relay, so its link there stays up without inheriting the main
//! endpoint's 1 s / 6 s failover probing, and a device dialing on any of the relays is heard (the station answers on
//! the relay it heard it on).

use std::{
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow};
use iroh::{Endpoint, EndpointAddr, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey};
#[cfg(test)]
use iroh::endpoint::presets::Minimal;

/// What the station and its keepers speak: nothing, only the connection is wanted.
const ALPN: &[u8] = b"stillfail/keep/1";
/// How long a keeper may take to be on its relay, and the station to reach it there.
const SETUP: Duration = Duration::from_secs(20);
/// The longest wait before trying a relay again; a hold that lasted this long starts the waits over.
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// How long an endpoint of this file's is given to close: iroh's graceful close waits on every connection (up to some
/// 12 s), which held the next hold (or a probe's answer) that long.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a probe's endpoint may take to be on the relay, and the station to reach it there.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// Slow keep-alive and idle timeout for keeper relay holds: keeps the station's backup relay link alive without
/// inheriting the main endpoint's 1 s / 6 s failover probing.
const KEEPER_KEEP_ALIVE: Duration = Duration::from_secs(15);
const KEEPER_PATH_IDLE: Duration = Duration::from_secs(60);

fn keeper_transport() -> iroh::endpoint::QuicTransportConfig {
    iroh::endpoint::QuicTransportConfig::builder()
        .default_path_keep_alive_interval(KEEPER_KEEP_ALIVE)
        .default_path_max_idle_timeout(KEEPER_PATH_IDLE)
        .build()
}

/// The station endpoint's relay token as it is now (`relayToken` / `insertRelay`'s `token`), none where it has none.
pub type Token = std::sync::Arc<dyn Fn() -> Option<String> + Send + Sync>;
/// Forwarding entrances configured for a relay (`setRelayEntries`), empty where none.
pub type Entries = std::sync::Arc<dyn Fn(&RelayUrl) -> Vec<RelayUrl> + Send + Sync>;

/// `relay` alone, for an endpoint of the station's own under the key `aux` (a keeper, a probe): the relay's
/// forwarding entrances (`setRelayEntries`) and the station's relay token handed on to it (`iroh_relay::delegate`),
/// as still.fail's relays admit only the endpoint a token names. The entrances are only a way around a relay that
/// fails (each is still tried then), never compared for the faster one: every such round is more relay connections.
fn alone_on(endpoint: &Endpoint, relay: &RelayUrl, entries: Vec<RelayUrl>, aux: &SecretKey, token: Option<String>) -> RelayMode {
    let config = RelayConfig::new(relay.clone(), None).with_entries(entries).without_entry_probes();
    let config = match token {
        Some(token) => config.with_auth_token(iroh_relay::delegate::delegate(endpoint.secret_key(), &token, aux.public())),
        None => config,
    };
    RelayMode::Custom(RelayMap::from_iter([config]))
}

/// Holds the station on one relay for good, starting over (with backoff) whenever the hold breaks.
pub async fn keep(endpoint: Endpoint, relay: RelayUrl, entries: Entries, token: Token) {
    let mut backoff = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        if let Err(error) = hold(&endpoint, &relay, entries(&relay), token()).await {
            crate::log::info(&format!("mesh: not held on {relay}: {error:#}"));
        }
        if started.elapsed() >= MAX_BACKOFF {
            backoff = Duration::from_secs(1);
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

/// Closes `endpoint` in a detached task so a timeout stops waiting without dropping
/// `iroh::Endpoint::close()` mid-drain (which would leave the endpoint actor unclosed).
async fn close_endpoint_bounded(endpoint: Endpoint, limit: Duration) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        endpoint.close().await;
        let _ = tx.send(());
    });
    let _ = tokio::time::timeout(limit, rx).await;
}

/// One hold: a keeper on the relay, the station connected to it through the relay, until that connection ends.
async fn hold(endpoint: &Endpoint, relay: &RelayUrl, entries: Vec<RelayUrl>, token: Option<String>) -> Result<()> {
    let key = SecretKey::generate();
    let keeper = tokio::time::timeout(
        SETUP,
        mesh_transport::pq_endpoint_builder()
            .secret_key(key.clone())
            .clear_ip_transports()
            .relay_mode(alone_on(endpoint, relay, entries, &key, token))
            .net_report_config(iroh::NetReportConfig::minimal())
            .transport_config(keeper_transport())
            .alpns(vec![ALPN.to_vec()])
            .bind(),
    )
    .await
    .map_err(|_| anyhow!("keeper bind timed out after {SETUP:?}"))?
    .context("keeper")?;
    let held = async {
        tokio::time::timeout(SETUP, keeper.online()).await.map_err(|_| anyhow!("keeper not on the relay after {SETUP:?}"))?;
        let addr = EndpointAddr::new(keeper.id()).with_relay_url(relay.clone());
        let dialed = async {
            let connecting = endpoint
                .connect_with_opts(
                    addr,
                    ALPN,
                    iroh::endpoint::ConnectOptions::new().with_transport_config(keeper_transport()),
                )
                .await
                .context("station to keeper")?;
            connecting.await.context("station to keeper")
        };
        let accepted = async {
            let incoming = keeper.accept().await.context("keeper closed")?;
            incoming.await.context("keeper accepting")
        };
        let (conn, _accepted) = tokio::time::timeout(SETUP, async { tokio::try_join!(dialed, accepted) })
            .await
            .map_err(|_| anyhow!("no connection through the relay after {SETUP:?}"))??;
        crate::log::info(&format!("mesh: held on {relay}"));
        let reason = conn.closed().await;
        Err::<(), _>(anyhow!("connection through the relay ended: {reason}"))
    }
    .await;
    close_endpoint_bounded(keeper, CLOSE_TIMEOUT).await;
    held
}

/// What a probe of the station's endpoint through one relay found (`probe`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeResult {
    /// The station reached a fresh endpoint through the relay.
    Ok,
    /// A fresh endpoint did not get on the relay: this machine's network or the relay is down now, not the station.
    ProbeOffline,
    /// A fresh endpoint is on the relay, yet the station did not reach it there: the station's endpoint is at fault.
    EndpointFailed,
}

impl ProbeResult {
    /// What a probe that failed failed at (`probe_offline`, `endpoint_failed`); none for one that did not.
    pub fn stage(self) -> Option<&'static str> {
        match self {
            ProbeResult::Ok => None,
            ProbeResult::ProbeOffline => Some("probe_offline"),
            ProbeResult::EndpointFailed => Some("endpoint_failed"),
        }
    }
}

/// Whether the station's endpoint can be reached through `relay` now, end to end: a fresh endpoint of its own on that
/// relay alone (as a keeper is), dialed by the station's through the relay. The relay answering its HTTP ping says
/// nothing of the station's link there; this does, and tells a station that is no longer reached (its endpoint stuck)
/// from a network that is down.
pub async fn probe(endpoint: &Endpoint, relay: &RelayUrl, entries: Vec<RelayUrl>, token: Option<String>) -> ProbeResult {
    let key = SecretKey::generate();
    let Ok(Ok(probe)) = tokio::time::timeout(
        PROBE_TIMEOUT,
        mesh_transport::pq_endpoint_builder()
            .secret_key(key.clone())
            .clear_ip_transports()
            .relay_mode(alone_on(endpoint, relay, entries, &key, token))
            .net_report_config(iroh::NetReportConfig::minimal())
            .alpns(vec![ALPN.to_vec()])
            .bind(),
    )
    .await
    else {
        return ProbeResult::ProbeOffline;
    };
    if tokio::time::timeout(PROBE_TIMEOUT, probe.online()).await.is_err() {
        close_endpoint_bounded(probe, CLOSE_TIMEOUT).await;
        return ProbeResult::ProbeOffline;
    }
    let addr = EndpointAddr::new(probe.id()).with_relay_url(relay.clone());
    let dialed = async { endpoint.connect(addr, ALPN).await.map_err(|e| e.to_string()) };
    let accepted = async {
        let incoming = probe.accept().await.ok_or_else(|| "probe closed".to_string())?;
        incoming.await.map_err(|e| e.to_string())
    };
    let met = tokio::time::timeout(PROBE_TIMEOUT, async { tokio::try_join!(dialed, accepted) }).await;
    let result = match met {
        Ok(Ok((conn, _accepted))) => {
            conn.close(0u32.into(), b"probe");
            ProbeResult::Ok
        }
        _ => ProbeResult::EndpointFailed,
    };
    close_endpoint_bounded(probe, CLOSE_TIMEOUT).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A keeper or a probe on one relay carries the station's relay token handed on to its own key, which only the
    /// station's key signs and only its key may use; with no token, none.
    #[tokio::test]
    async fn an_endpoint_of_the_stations_own_is_handed_its_relay_token() {
        let station = Endpoint::builder(Minimal).secret_key(SecretKey::from_bytes(&[41; 32])).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        let relay: RelayUrl = "https://relay.example.test/".parse().unwrap();
        let entry: RelayUrl = "https://entry.example.test/".parse().unwrap();
        let aux = SecretKey::from_bytes(&[42; 32]);
        let RelayMode::Custom(map) = alone_on(&station, &relay, vec![entry.clone()], &aux, Some("h.p.s".into())) else { panic!("not on the relay alone") };
        assert_eq!(map.len(), 1);
        let cfg = map.get(&relay).unwrap();
        assert_eq!(cfg.entries, vec![entry]);
        assert!(!cfg.entry_probes);
        assert!(cfg.quic.is_none());
        let handed = cfg.auth_token.clone().unwrap();
        let (token, signature) = iroh_relay::delegate::split(&handed).unwrap();
        assert_eq!(token, "h.p.s");
        assert!(station.id().verify(&iroh_relay::delegate::message(aux.public(), token), &signature).is_ok());
        assert!(station.id().verify(&iroh_relay::delegate::message(station.id(), token), &signature).is_err());
        let RelayMode::Custom(bare) = alone_on(&station, &relay, Vec::new(), &aux, None) else { panic!("not on the relay alone") };
        assert_eq!(bare.get(&relay).unwrap().auth_token, None);
        assert!(bare.get(&relay).unwrap().entries.is_empty());
        assert!(bare.get(&relay).unwrap().quic.is_none());
        station.close().await;
    }

    #[tokio::test]
    async fn keeper_transport_connects_with_slow_keep_alive() {
        assert_eq!(KEEPER_KEEP_ALIVE, Duration::from_secs(15));
        assert_eq!(KEEPER_PATH_IDLE, Duration::from_secs(60));
        let local: std::net::SocketAddr = "127.0.0.1:0".parse().unwrap();
        let keeper = Endpoint::builder(Minimal)
            .relay_mode(RelayMode::Disabled)
            .transport_config(keeper_transport())
            .alpns(vec![ALPN.to_vec()])
            .bind_addr(local)
            .unwrap()
            .bind()
            .await
            .unwrap();
        let station = Endpoint::builder(Minimal)
            .relay_mode(RelayMode::Disabled)
            .bind_addr(local)
            .unwrap()
            .bind()
            .await
            .unwrap();
        let addr = keeper.addr();
        let dialed = async {
            let connecting = station
                .connect_with_opts(
                    addr,
                    ALPN,
                    iroh::endpoint::ConnectOptions::new().with_transport_config(keeper_transport()),
                )
                .await
                .unwrap();
            connecting.await.unwrap()
        };
        let accepted = async { keeper.accept().await.unwrap().await.unwrap() };
        let (c1, c2) = tokio::join!(dialed, accepted);
        c1.close(0u32.into(), b"done");
        c2.close(0u32.into(), b"done");
        station.close().await;
        keeper.close().await;
    }

    /// What iroh hands on is byte for byte what the stations hand their rescue (Node `rescueRelayToken`, Pion
    /// `station_cloud::rescue_relay_token`: station/test/rescue-trust.test.ts and rescue_trust_test.pion hold this vector).
    #[test]
    fn the_stations_hand_on_as_iroh_does() {
        let station = SecretKey::from_bytes(&[0x44; 32]);
        let rescue = SecretKey::from_bytes(&[0x55; 32]).public();
        assert_eq!(hex::encode(rescue.as_bytes()), "c6822637c7d310ec57627be00ba259d253749f4aaf644470cffbe53a35f73242");
        assert_eq!(
            iroh_relay::delegate::delegate(&station, "h.p.s", rescue),
            "h.p.s~NaCUPVxwq2YelzcYh2oeS0hC56hmXw5Ej9e4__fA7bl_-XSEwqWzx-Jv4rah_waAgQ0ruNGVO1aOn9CrHg0PAw"
        );
    }
}
