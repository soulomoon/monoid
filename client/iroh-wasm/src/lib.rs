//! iroh in the browser for the core in TypeScript (client/core-ts/src/iroh.ts, hosts/web.ts): the one thing of the
//! core left in Rust on the web. A relay-only endpoint (a browser has no UDP), its connections to stations and their
//! streams, as station/native/mesh gives them to Node. Which relays, credentials, races and measurements are the
//! TypeScript's (mesh.ts).
//!
//!   const endpoint = await bind({ secretKey, relayUrls });
//!   const conn = await endpoint.connect({ id, relays }, alpn, [former]);
//!   const stream = await conn.openBi(); await stream.write(bytes); const chunk = await stream.read();
//!
//! Every method that waits answers a Promise: each takes what it needs out of `self` first, as wasm-bindgen's futures
//! must own what they hold.

mod mesh;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::Arc;

use futures::channel::oneshot;
use futures::lock::Mutex;
use iroh::endpoint::{Connection as IrohConnection, QuicTransportConfig, RecvStream, SendStream, presets::Minimal};
use iroh::{Endpoint as IrohEndpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey, Watcher};
use js_sys::{Promise, Uint8Array};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

fn failed(error: impl std::fmt::Display) -> JsValue {
    js_sys::Error::new(&error.to_string()).into()
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    value.serialize(&serde_wasm_bindgen::Serializer::json_compatible()).map_err(failed)
}

fn relay_url(url: &str) -> Result<RelayUrl, JsValue> {
    url.parse().map_err(failed)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    /// The device's 32-byte key.
    secret_key: Vec<u8>,
    /// still.fail's relays, its own first.
    relay_urls: Vec<String>,
    #[serde(default)]
    relay_entries: Vec<RelayEntry>,
    #[serde(default)]
    relay_allowlist: Option<Vec<String>>,
    /// The device's relay token (cloud/src/grants.ts `signRelayToken`), when it has one: on every relay from the first
    /// connect.
    #[serde(default)]
    relay_token: Option<String>,
    /// Congestion controller ("bbr" by default; "cubic" supported for rollback).
    #[serde(default)]
    congestion: Option<String>,
    /// A slower keep-alive and idle timeout for `Backup` paths, in milliseconds: both or neither (the default, every
    /// path keeping `transport`'s).
    #[serde(default)]
    backup_keep_alive_ms: Option<u32>,
    #[serde(default)]
    backup_idle_ms: Option<u32>,
}

#[derive(Deserialize)]
struct RelayEntry {
    entry: String,
    relay: String,
}

/// Through a relay a round trip is hundreds of milliseconds: a first window of 256 KB sends what a screen needs in
/// one (client/core-ts mesh.ts `INITIAL_WINDOW`, the station's too), and a 4 MiB per-stream receive window matches
/// 4 MiB transfer chunks across web, native clients, and station (`noq-proto` includes fixes for `noq#852` and `noq#802`).
/// BBRv3 is the default with `loss_thresh(0.30)` + `gate_lower_bounds_on_loss_thresh(true)` so cross-border random
/// packet loss does not collapse cwnd; "cubic" remains selectable for rollback.
fn transport(congestion: &str) -> Result<QuicTransportConfig, JsValue> {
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
        _ => return Err(failed("congestion: expected cubic or bbr")),
    };
    // Each path kept alive each second, given up after 6 s of silence (matching PATH_IDLE on native/station;
    // `selection.rs` STALE_PATH_MS = 3 s switches faster whenever a backup path is alive while 6 s tolerates brief
    // cross-border jitter on a sole path).
    Ok(QuicTransportConfig::builder()
        .congestion_controller_factory(controller)
        .stream_receive_window(iroh::endpoint::VarInt::from_u32(4 * 1024 * 1024))
        .default_path_keep_alive_interval(std::time::Duration::from_secs(1))
        .default_path_max_idle_timeout(std::time::Duration::from_secs(6))
        // A link kept 10 minutes in silence, as the station's (its CONNECTION_IDLE_MS): a phone's browser freezes a tab
        // in the background.
        .max_idle_timeout(Some(iroh::endpoint::VarInt::from_u32(10 * 60_000).into()))
        .build())
}

/// An endpoint with the device's key on still.fail's relays (none: relays off).
#[wasm_bindgen]
pub fn bind(options: JsValue) -> Promise {
    console_error_panic_hook::set_once();
    future_to_promise(async move {
        let options: Options = serde_wasm_bindgen::from_value(options).map_err(failed)?;
        let bytes: [u8; 32] = options.secret_key.as_slice().try_into().map_err(|_| failed("the key is not 32 bytes"))?;
        let relays: Vec<RelayUrl> = options.relay_urls.iter().map(|u| relay_url(u)).collect::<Result<_, _>>()?;
        let entries: Vec<(RelayUrl, RelayUrl)> = options.relay_entries.iter().map(|e| Ok((relay_url(&e.entry)?, relay_url(&e.relay)?))).collect::<Result<_, JsValue>>()?;
        let relay_token = options.relay_token.filter(|t| !t.is_empty());
        let relay_map = iroh::RelayMap::from_iter(relays.iter().map(|relay| relay_config(relay, &entries, relay_token.as_deref())));
        let mesh = Arc::new(mesh::Scopes::default());
        // (its mesh scopes' endpoints carry its relay token too, handed on to their own keys)
        mesh.set_relay_token(&SecretKey::from_bytes(&bytes), relay_token.clone()).await;
        let transport_config = transport(options.congestion.as_deref().unwrap_or("bbr"))?;
        let backup_timing = mesh_transport::backup_timing::backup_timing(options.backup_keep_alive_ms, options.backup_idle_ms).map_err(failed)?;
        // pq-exempt: wasm32-unknown-unknown cannot build aws-lc-rs; Web end-to-end iroh QUIC remains classical X25519 until an audited WASM PQ rustls provider exists
        let mut builder = IrohEndpoint::builder(Minimal)
            .add_custom_transport(mesh.hub.clone())
            .path_selector(Arc::new(mesh_transport::selection::Selector::new(mesh.hub.clone())))
            .secret_key(SecretKey::from_bytes(&bytes))
            .relay_mode(if relays.is_empty() { RelayMode::Disabled } else { RelayMode::Custom(relay_map) })
            .home_on_every_relay()
            .net_report_config(iroh::NetReportConfig::minimal())
            .transport_config(transport_config);
        if let Some((keep_alive, idle)) = backup_timing {
            builder = builder.backup_path_timing(keep_alive, idle);
        }
        if let Some(urls) = options.relay_allowlist {
            let mut allowlist: Vec<RelayUrl> = urls.iter().map(|u| relay_url(u)).collect::<Result<_, _>>()?;
            allowlist.extend(entries.iter().flat_map(|(entry, relay)| [entry.clone(), relay.clone()]));
            builder = builder.relay_allowlist(allowlist);
        }
        let endpoint = builder.bind().await.map_err(failed)?;
        Ok(Endpoint { inner: endpoint, mesh, entries: Rc::new(Mutex::new(entries)), relay_token: Rc::new(std::cell::RefCell::new(relay_token)) }.into())
    })
}

#[derive(Deserialize)]
struct Addr {
    id: String,
    #[serde(default, rename = "meshScope")]
    mesh_scope: Option<String>,
    #[serde(default)]
    relays: Option<Vec<String>>,
}

fn endpoint_addr(addr: JsValue) -> Result<EndpointAddr, JsValue> {
    let addr: Addr = serde_wasm_bindgen::from_value(addr).map_err(failed)?;
    let bytes: [u8; 32] = hex::decode(&addr.id).map_err(failed)?.try_into().map_err(|_| failed("the id is not 32 bytes"))?;
    let mut out = EndpointAddr::new(EndpointId::from_bytes(&bytes).map_err(failed)?);
    for url in addr.relays.iter().flatten() {
        out = out.with_relay_url(relay_url(url)?);
    }
    Ok(out)
}

#[wasm_bindgen]
pub struct Endpoint {
    inner: IrohEndpoint,
    mesh: Arc<mesh::Scopes>,
    entries: Rc<Mutex<Vec<(RelayUrl, RelayUrl)>>>,
    /// The latest relay token (bound with, or brought by `insertRelay`): every relay inserted carries it.
    relay_token: Rc<std::cell::RefCell<Option<String>>>,
}

/// A relay's config: its forwarding entrances among `entries` and, when there is one, the device's relay token.
fn relay_config(relay: &RelayUrl, entries: &[(RelayUrl, RelayUrl)], token: Option<&str>) -> iroh::RelayConfig {
    let config = iroh::RelayConfig::from(relay.clone()).with_entries(entries.iter().filter(|(_, target)| target == relay).map(|(entry, _)| entry.clone()));
    match token {
        Some(token) => config.with_auth_token(token),
        None => config,
    }
}

#[derive(Serialize)]
struct RelayState {
    url: String,
    connected: bool,
    access: String,
}

#[wasm_bindgen]
impl Endpoint {
    /// Its id (hex).
    pub fn id(&self) -> String {
        hex::encode(self.inner.id().as_bytes())
    }

    #[wasm_bindgen(js_name = meshConfigure)]
    pub fn mesh_configure(&self, config: JsValue) -> Promise {
        let mesh = self.mesh.clone();
        let key = self.inner.secret_key().clone();
        future_to_promise(async move {
            let config = serde_wasm_bindgen::from_value(config).map_err(failed)?;
            to_js(&mesh.configure(&key, config).await.map_err(failed)?)
        })
    }

    #[wasm_bindgen(js_name = meshUseLeaf)]
    pub fn mesh_use_leaf(&self, command: JsValue) -> Promise {
        let mesh = self.mesh.clone();
        let root = self.inner.id();
        future_to_promise(async move {
            let command = serde_wasm_bindgen::from_value(command).map_err(failed)?;
            mesh.use_leaf(root, command).await.map_err(failed)?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(js_name = meshDetachLeaf)]
    pub fn mesh_detach_leaf(&self, command: JsValue) -> Promise {
        let mesh = self.mesh.clone();
        future_to_promise(async move {
            let command = serde_wasm_bindgen::from_value(command).map_err(failed)?;
            mesh.detach_leaf(command).await.map_err(failed)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name = meshRemove)]
    pub fn mesh_remove(&self, scope: String) -> Promise {
        let mesh = self.mesh.clone();
        future_to_promise(async move { mesh.remove(&scope).await.map_err(failed)?; Ok(JsValue::UNDEFINED) })
    }

    /// A connection to a station offering `alpn` and, for one from before a rename, the `additional` ones. Once
    /// `given_up` resolves (its caller stopped waiting) the handshake is given up, its connection dropped and so closed,
    /// as the station's addon gives a dial up (station/native/mesh `dial`).
    pub fn connect(&self, addr: JsValue, alpn: Uint8Array, additional: Vec<Uint8Array>, given_up: Option<Promise>) -> Promise {
        let endpoint = self.inner.clone();
        let mesh = self.mesh.clone();
        future_to_promise(async move {
            let options = iroh::endpoint::ConnectOptions::new().with_additional_alpns(additional.iter().map(Uint8Array::to_vec).collect());
            let said: Addr = serde_wasm_bindgen::from_value(addr.clone()).map_err(failed)?;
            let mut addr = endpoint_addr(addr)?;
            if let Some(scope) = said.mesh_scope { addr.addrs.insert(mesh.address(&scope, addr.id).await.map_err(failed)?); }
            let handshake = async {
                let connecting = endpoint.connect_with_opts(addr, &alpn.to_vec(), options).await.map_err(failed)?;
                connecting.await.map_err(failed)
            };
            let given_up = async {
                match given_up {
                    Some(promise) => drop(wasm_bindgen_futures::JsFuture::from(promise).await),
                    None => std::future::pending().await,
                }
            };
            futures::pin_mut!(handshake, given_up);
            let conn = match futures::future::select(handshake, given_up).await {
                futures::future::Either::Left((conn, _)) => conn?,
                futures::future::Either::Right(_) => return Err(failed("given up")),
            };
            Ok(Connection { inner: conn }.into())
        })
    }

    /// Where an endpoint is, without looking it up.
    #[wasm_bindgen(js_name = addAddr)]
    pub fn add_addr(&self, addr: JsValue) -> Result<(), JsValue> {
        let addr = endpoint_addr(addr)?;
        self.inner.address_lookup().map_err(failed)?.add(iroh::address_lookup::MemoryLookup::from_endpoint_info([addr]));
        Ok(())
    }

    /// Replace forwarding entrances without closing existing connections.
    #[wasm_bindgen(js_name = setRelayEntries)]
    pub fn set_relay_entries(&self, entries: JsValue) -> Promise {
        let endpoint = self.inner.clone();
        let kept = self.entries.clone();
        future_to_promise(async move {
            let entries: Vec<RelayEntry> = serde_wasm_bindgen::from_value(entries).map_err(failed)?;
            let entries: Vec<(RelayUrl, RelayUrl)> = entries.iter().map(|e| Ok((relay_url(&e.entry)?, relay_url(&e.relay)?))).collect::<Result<_, JsValue>>()?;
            let mut grouped = BTreeMap::<RelayUrl, Vec<RelayUrl>>::new();
            for (entry, relay) in &entries {
                grouped.entry(relay.clone()).or_default().push(entry.clone());
            }
            let mut kept = kept.lock().await;
            endpoint.set_relay_entries(grouped.into_iter().collect()).await;
            *kept = entries;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Replace the relay ceiling for one remote endpoint.
    #[wasm_bindgen(js_name = setDisabledRelays)]
    pub fn set_disabled_relays(&self, id: String, relays: JsValue) -> Promise {
        let endpoint = self.inner.clone();
        future_to_promise(async move {
            let bytes: [u8; 32] = hex::decode(&id).map_err(failed)?.try_into().map_err(|_| failed("the id is not 32 bytes"))?;
            let remote = EndpointId::from_bytes(&bytes).map_err(failed)?;
            let urls: Vec<String> = serde_wasm_bindgen::from_value(relays).map_err(failed)?;
            let disabled = urls.iter().map(|url| relay_url(url)).collect::<Result<_, _>>()?;
            endpoint.set_disabled_relays(remote, disabled).await;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Insert a relay with its latest forwarding entrances and relay token; a `token` given is the endpoint's from now
    /// on, for every relay inserted after it too.
    #[wasm_bindgen(js_name = insertRelay)]
    pub fn insert_relay(&self, url: String, token: Option<String>) -> Promise {
        let endpoint = self.inner.clone();
        let entries = self.entries.clone();
        let mesh = self.mesh.clone();
        if let Some(token) = token.filter(|t| !t.is_empty()) {
            *self.relay_token.borrow_mut() = Some(token);
        }
        let token = self.relay_token.borrow().clone();
        future_to_promise(async move {
            let relay = relay_url(&url)?;
            let entries = entries.lock().await;
            let config = relay_config(&relay, &entries, token.as_deref());
            endpoint.insert_relay(relay, Arc::new(config)).await;
            drop(entries);
            mesh.set_relay_token(endpoint.secret_key(), token).await;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Remove a local relay connection without closing station connections.
    #[wasm_bindgen(js_name = removeRelay)]
    pub fn remove_relay(&self, url: String) -> Promise {
        let endpoint = self.inner.clone();
        future_to_promise(async move {
            endpoint.remove_relay(&relay_url(&url)?).await;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// The network changed or the UI woke: its relay connections looked at anew.
    #[wasm_bindgen(js_name = networkChange)]
    pub fn network_change(&self, reconnect_relays: Option<bool>) -> Promise {
        let endpoint = self.inner.clone();
        let reconnect_relays = reconnect_relays.unwrap_or(false);
        future_to_promise(async move {
            endpoint.wake(reconnect_relays).await;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Its home relays, and whether it is connected to each now.
    #[wasm_bindgen(js_name = relayStatus)]
    pub fn relay_status(&self) -> Result<JsValue, JsValue> {
        let states: Vec<RelayState> = self.inner.home_relay_status().get().iter().map(|s| RelayState { url: s.url().to_string(), connected: s.is_connected(), access: s.access_url().to_string() }).collect();
        to_js(&states)
    }

    pub fn close(&self) -> Promise {
        let endpoint = self.inner.clone();
        let mesh = self.mesh.clone();
        future_to_promise(async move {
            mesh.clear().await;
            endpoint.close().await;
            Ok(JsValue::UNDEFINED)
        })
    }
}

#[derive(Serialize)]
struct CloseInfo {
    kind: &'static str,
    reason: String,
}

fn close_info(error: &iroh::endpoint::ConnectionError) -> CloseInfo {
    use iroh::endpoint::ConnectionError;
    match error {
        ConnectionError::ApplicationClosed(close) => CloseInfo { kind: "application", reason: String::from_utf8_lossy(&close.reason).into_owned() },
        ConnectionError::LocallyClosed => CloseInfo { kind: "local", reason: String::new() },
        ConnectionError::TimedOut => CloseInfo { kind: "timeout", reason: String::new() },
        other => CloseInfo { kind: "other", reason: other.to_string() },
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PathState {
    id: String,
    selected: bool,
    relay: Option<String>,
    rtt_ms: f64,
    tx_packets: f64,
    lost_packets: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Stats {
    rx_bytes: f64,
    tx_bytes: f64,
}

#[wasm_bindgen]
pub struct Connection {
    inner: IrohConnection,
}

#[wasm_bindgen]
impl Connection {
    #[wasm_bindgen(js_name = remoteId)]
    pub fn remote_id(&self) -> String {
        hex::encode(self.inner.remote_id().as_bytes())
    }

    /// The next stream the other end opened; null once the connection is gone.
    #[wasm_bindgen(js_name = acceptBi)]
    pub fn accept_bi(&self) -> Promise {
        let conn = self.inner.clone();
        future_to_promise(async move {
            Ok(match conn.accept_bi().await {
                Ok((send, recv)) => Stream::new(Some(send), Some(recv)).into(),
                Err(_) => JsValue::NULL,
            })
        })
    }

    #[wasm_bindgen(js_name = openBi)]
    pub fn open_bi(&self) -> Promise {
        let conn = self.inner.clone();
        future_to_promise(async move {
            let (send, recv) = conn.open_bi().await.map_err(failed)?;
            Ok(Stream::new(Some(send), Some(recv)).into())
        })
    }

    /// A stream one way (read answers null at once).
    #[wasm_bindgen(js_name = openUni)]
    pub fn open_uni(&self) -> Promise {
        let conn = self.inner.clone();
        future_to_promise(async move {
            let send = conn.open_uni().await.map_err(failed)?;
            Ok(Stream::new(Some(send), None).into())
        })
    }

    pub fn close(&self, code: u32, reason: String) {
        self.inner.close(code.into(), reason.as_bytes());
    }

    /// Why it is gone (`{kind, reason}`), or null while it is not.
    #[wasm_bindgen(js_name = closeReason)]
    pub fn close_reason(&self) -> Result<JsValue, JsValue> {
        match self.inner.close_reason() {
            Some(e) => to_js(&close_info(&e)),
            None => Ok(JsValue::NULL),
        }
    }

    /// Resolves when it is gone, with why.
    #[wasm_bindgen(js_name = closedInfo)]
    pub fn closed_info(&self) -> Promise {
        let conn = self.inner.clone();
        future_to_promise(async move { to_js(&close_info(&conn.closed().await)) })
    }

    pub fn paths(&self) -> Result<JsValue, JsValue> {
        let paths: Vec<PathState> = self
            .inner
            .paths()
            .iter()
            .map(|p| {
                let stats = p.stats();
                PathState {
                    id: p.id().to_string(),
                    selected: p.is_selected(),
                    relay: match p.remote_addr() {
                        iroh::TransportAddr::Relay(url) => Some(url.to_string()),
                        _ => None,
                    },
                    rtt_ms: stats.rtt.as_secs_f64() * 1000.0,
                    tx_packets: stats.udp_tx.datagrams as f64,
                    lost_packets: stats.lost_packets as f64,
                }
            })
            .collect();
        to_js(&paths)
    }

    pub fn stats(&self) -> Result<JsValue, JsValue> {
        let s = self.inner.stats();
        to_js(&Stats { rx_bytes: s.udp_rx.bytes as f64, tx_bytes: s.udp_tx.bytes as f64 })
    }
}

/// The halves of a stream, and the reads waiting on it: `reset` wakes them first, so the receiving half is let go.
struct Halves {
    send: Mutex<Option<SendStream>>,
    recv: Mutex<Option<RecvStream>>,
    reset: RefCell<bool>,
    waiting: RefCell<Vec<oneshot::Sender<()>>>,
}

#[wasm_bindgen]
pub struct Stream {
    halves: Rc<Halves>,
}

impl Stream {
    fn new(send: Option<SendStream>, recv: Option<RecvStream>) -> Stream {
        Stream { halves: Rc::new(Halves { send: Mutex::new(send), recv: Mutex::new(recv), reset: RefCell::new(false), waiting: RefCell::default() }) }
    }
}

#[wasm_bindgen]
impl Stream {
    /// What came next, up to 64 KiB; null at its end (or once it was reset).
    pub fn read(&self) -> Promise {
        let halves = self.halves.clone();
        future_to_promise(async move {
            if *halves.reset.borrow() {
                return Ok(JsValue::NULL);
            }
            let (woken, wake) = oneshot::channel();
            // Those of reads done are let go.
            halves.waiting.borrow_mut().retain(|w| !w.is_canceled());
            halves.waiting.borrow_mut().push(woken);
            let mut recv = halves.recv.lock().await;
            let Some(recv) = recv.as_mut() else { return Ok(JsValue::NULL) };
            let mut buf = vec![0u8; 64 * 1024];
            let read = match futures::future::select(Box::pin(recv.read(&mut buf)), wake).await {
                futures::future::Either::Left((read, _)) => read,
                futures::future::Either::Right(_) => Ok(None),
            };
            match read {
                Ok(Some(n)) => Ok(Uint8Array::from(&buf[..n]).into()),
                Ok(None) => Ok(JsValue::NULL),
                Err(e) => Err(failed(e)),
            }
        })
    }

    pub fn write(&self, bytes: Uint8Array) -> Promise {
        let halves = self.halves.clone();
        future_to_promise(async move {
            let mut send = halves.send.lock().await;
            let send = send.as_mut().ok_or_else(|| failed("no sending half"))?;
            send.write_all(&bytes.to_vec()).await.map_err(failed)?;
            Ok(JsValue::UNDEFINED)
        })
    }

    pub fn finish(&self) -> Promise {
        let halves = self.halves.clone();
        future_to_promise(async move {
            if let Some(send) = halves.send.lock().await.as_mut() {
                send.finish().map_err(failed)?;
            }
            Ok(JsValue::UNDEFINED)
        })
    }

    /// Once what was sent is acknowledged: null, or the code the other end stopped it with.
    pub fn stopped(&self) -> Promise {
        let halves = self.halves.clone();
        future_to_promise(async move {
            // Taken under the lock and awaited without it, so writes go on meanwhile.
            let stopped = match halves.send.lock().await.as_mut() {
                Some(send) => send.stopped(),
                None => return Ok(JsValue::NULL),
            };
            Ok(match stopped.await {
                Ok(Some(code)) => JsValue::from_f64(code.into_inner() as f64),
                _ => JsValue::NULL,
            })
        })
    }

    /// Ends it at once, both ways.
    pub fn reset(&self, code: u32) -> Promise {
        let halves = self.halves.clone();
        future_to_promise(async move {
            *halves.reset.borrow_mut() = true;
            for wake in halves.waiting.borrow_mut().drain(..) {
                let _ = wake.send(());
            }
            if let Some(send) = halves.send.lock().await.as_mut() {
                let _ = send.reset(code.into());
            }
            if let Some(recv) = halves.recv.lock().await.as_mut() {
                let _ = recv.stop(code.into());
            }
            Ok(JsValue::UNDEFINED)
        })
    }
}

#[cfg(test)]
mod relay_token_tests {
    use super::*;

    #[test]
    fn relay_config_carries_token_and_its_entrances() {
        let relay: RelayUrl = "https://r1.invalid/".parse().unwrap();
        let other: RelayUrl = "https://r2.invalid/".parse().unwrap();
        let entry: RelayUrl = "https://entry.invalid/".parse().unwrap();
        let entries = vec![(entry.clone(), relay.clone()), ("https://e2.invalid/".parse().unwrap(), other)];
        let config = relay_config(&relay, &entries, Some("tok"));
        assert_eq!(config.auth_token.as_deref(), Some("tok"));
        assert_eq!(config.entries, vec![entry]);
        assert_eq!(relay_config(&relay, &entries, None).auth_token, None);
    }
}
