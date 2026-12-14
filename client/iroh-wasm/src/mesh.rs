//! Browser scopes are leaves. The outer iroh endpoint uses ordinary relay WSS;
//! the shared runtime carries inner root-authenticated QUIC beyond its neighbor.
use futures::lock::Mutex;
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey, TransportAddr, endpoint::presets::Minimal};
use mesh_transport::{hub::Hub, identity::{Binding, neighbor_secret}, routing::{Scope, MAX_NODES}, policy::{TransitPolicy, Global}, runtime::{Peer, Runtime, ALPN}};
use serde::{Deserialize, Serialize};
use std::{collections::{BTreeMap, BTreeSet}, sync::Arc};

#[derive(Clone, Deserialize, Serialize)]
pub struct Descriptor { binding: Binding, address: EndpointAddr }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    scope: String,
    transit: bool,
    peers: Vec<Descriptor>,
    relay_urls: Vec<RelayUrl>,
    #[serde(default)]
    global_relays: Vec<Global>,
}
#[derive(Deserialize)]
pub struct UseLeaf { scope: String, attachment: mesh_transport::leaf::Attachment }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachLeaf { scope: String, attachment_id: [u8;32] }
struct Kept { endpoint: Endpoint, runtime: Runtime, binding: Binding, relays: Vec<RelayUrl> }
impl Kept {
    async fn close(self) {
        self.endpoint.close().await;
        self.runtime.close().await;
    }
}
struct Validated {
    scope: Scope,
    policy: [u8; 32],
    relays: Vec<RelayUrl>,
    trusted: BTreeMap<[u8; 32], u64>,
    peers: Vec<Peer>,
}
/// `relay_token`: the root endpoint's relay token (bound with, or the latest `insertRelay` brought), on the relays of
/// each scope's endpoint handed on to its neighbor key (`set_relay_token`, `scope_relay`).
pub struct Scopes { pub hub: Arc<Hub>, scopes: Mutex<BTreeMap<Scope, Kept>>, relay_token: std::sync::Mutex<Option<String>> }
/// A scope endpoint's config of `relay`: the root endpoint's relay token handed on to the neighbor key `own`, as
/// still.fail's relays admit only the endpoint a token names (client/shell/src/mesh.rs `scope_relay`).
fn scope_relay(relay: &RelayUrl, root: &SecretKey, own: EndpointId, token: Option<&str>) -> RelayConfig {
    let config = RelayConfig::new(relay.clone(), None);
    match token {
        Some(token) => config.with_auth_token(iroh_relay::delegate::delegate(root, token, own)),
        None => config,
    }
}
fn scope(text: &str) -> Result<Scope, String> {
    hex::decode(text).map_err(|e|e.to_string())?.try_into().map_err(|_|"mesh scope must be 32 bytes".into())
}
fn validate_config(root: &SecretKey, config: Config) -> Result<Validated, String> {
    let scope = scope(&config.scope)?;
    if config.transit { return Err("browser endpoints cannot provide transit".into()); }
    if config.global_relays.len() > 32 { return Err("too many global mesh relays".into()); }
    let mut trusted = BTreeMap::new();
    for global in &config.global_relays {
        if global.generation == 0 || global.generation > 9_007_199_254_740_991 || global.node == root.public()
            || trusted.insert(*global.node.as_bytes(), global.generation).is_some()
            || config.peers.iter().any(|p| p.binding.endpoint == *global.node.as_bytes()) { return Err("invalid global mesh identity".into()); }
    }
    if config.peers.len() >= MAX_NODES || config.relay_urls.len() > 32 { return Err("mesh scope capacity".into()); }
    let transit_policy = TransitPolicy::new(config.relay_urls, config.global_relays)?;
    let relays = transit_policy.relay_urls.clone();
    let policy = transit_policy.digest();
    let mut peers = Vec::new();
    let mut nodes = BTreeSet::from([*root.public().as_bytes()]);
    let mut neighbors = BTreeSet::new();
    for descriptor in config.peers {
        if descriptor.address.addrs.len() > 8 || !nodes.insert(descriptor.binding.endpoint) { return Err("duplicate or excessive mesh peer".into()); }
        let mut peer = Peer::from_binding(&descriptor.binding, descriptor.address, scope, 1).map_err(str::to_owned)?;
        if peer.address.addrs.iter().any(|a| matches!(a, TransportAddr::Custom(_))) { return Err("mesh neighbor cannot use a custom transport".into()); }
        // Old-lane announcements coexist during a workspace policy update.
        // Verify their signatures, then omit them from this lane's neighbors.
        if descriptor.binding.policy != policy { continue; }
        if !neighbors.insert(peer.address.id) { return Err("duplicate mesh neighbor".into()); }
        peer.address.addrs.retain(|a| matches!(a, TransportAddr::Relay(url) if relays.contains(url)));
        peers.push(peer);
    }
    if peers.len() + 1 + trusted.len() > MAX_NODES { return Err("mesh scope capacity".into()); }
    Ok(Validated { scope, policy, relays, trusted, peers })
}
impl Default for Scopes {
    fn default() -> Self { Self { hub: Arc::default(), scopes: Mutex::new(BTreeMap::new()), relay_token: std::sync::Mutex::new(None) } }
}
impl Scopes {
    /// The root endpoint's relay token from now on, on the relays of every scope's endpoint now and of those made after.
    pub async fn set_relay_token(&self, root: &SecretKey, token: Option<String>) {
        {
            let mut held = self.relay_token.lock().unwrap();
            if *held == token { return; }
            *held = token.clone();
        }
        let scopes = self.scopes.lock().await;
        // (the latest once in turn: a token given meanwhile, after this one, is the one put on)
        let token = self.relay_token.lock().unwrap().clone();
        for kept in scopes.values() {
            for relay in &kept.relays {
                kept.endpoint.insert_relay(relay.clone(), Arc::new(scope_relay(relay, root, kept.endpoint.id(), token.as_deref()))).await;
            }
        }
    }
    pub async fn configure(&self, root: &SecretKey, config: Config) -> Result<Descriptor, String> {
        let Validated { scope, policy, relays, trusted, peers } = validate_config(root, config)?;
        let mut scopes = self.scopes.lock().await;
        if scopes.get(&scope).is_some_and(|kept| kept.binding.policy != policy) {
            self.hub.remove(scope);
            if let Some(kept) = scopes.remove(&scope) { kept.close().await; }
        }
        let token = self.relay_token.lock().unwrap().clone();
        if let Some(kept) = scopes.get_mut(&scope) {
            for old in &kept.relays { if !relays.contains(old) { kept.endpoint.remove_relay(old).await; } }
            for relay in &relays {
                if !kept.relays.contains(relay) { kept.endpoint.insert_relay(relay.clone(), Arc::new(scope_relay(relay, root, kept.endpoint.id(), token.as_deref()))).await; }
            }
            kept.runtime.trusted_transit(trusted).await?;
            kept.runtime.directory_proven(peers, kept.binding.clone()).await?;
            kept.relays = relays;
            return Ok(Descriptor { binding: kept.binding.clone(), address: kept.endpoint.addr() });
        }
        if scopes.len() >= 32 { return Err("too many mesh scopes".into()); }
        let binding = Binding::sign(root, scope, policy, 1, false);
        let own = neighbor_secret(root, scope, policy);
        let on_relays = RelayMap::from_iter(relays.iter().map(|relay| scope_relay(relay, root, own.public(), token.as_deref())));
        // pq-exempt: wasm32-unknown-unknown cannot build aws-lc-rs; Web end-to-end iroh QUIC remains classical X25519 until an audited WASM PQ rustls provider exists
        let endpoint = Endpoint::builder(Minimal).secret_key(own)
            .alpns(vec![ALPN.to_vec()])
            .relay_allowlist(relays.clone())
            .relay_mode(if relays.is_empty() { RelayMode::Disabled } else { RelayMode::Custom(on_relays) })
            .bind().await.map_err(|e|e.to_string())?;
        let runtime = Runtime::start_proven(endpoint.clone(), binding.clone(), peers, false)?;
        runtime.trusted_transit(trusted).await?;
        if let Err(error) = self.hub.insert(scope, runtime.transport.clone()) { endpoint.close().await; runtime.close().await; return Err(error.to_string()); }
        let answer = Descriptor { binding: binding.clone(), address: endpoint.addr() };
        scopes.insert(scope, Kept { endpoint, runtime, binding, relays });
        Ok(answer)
    }
    pub async fn use_leaf(&self, root: EndpointId, command: UseLeaf) -> Result<(), String> {
        if command.attachment.leaf.endpoint != *root.as_bytes() { return Err("attachment belongs to another leaf".into()); }
        let scopes = self.scopes.lock().await;
        let kept = scopes.get(&scope(&command.scope)?).ok_or("mesh scope removed")?;
        kept.runtime.attach_leaf(command.attachment, None).await
    }
    pub async fn detach_leaf(&self, command: DetachLeaf) -> Result<(), String> {
        let scopes = self.scopes.lock().await;
        if let Some(kept) = scopes.get(&scope(&command.scope)?) { kept.runtime.detach_leaf(command.attachment_id).await; }
        Ok(())
    }
    pub async fn address(&self, text: &str, peer: EndpointId) -> Result<TransportAddr, String> {
        let scopes = self.scopes.lock().await;
        let kept = scopes.get(&scope(text)?).ok_or("mesh scope is not configured")?;
        Ok(TransportAddr::Custom(kept.runtime.transport.address(*peer.as_bytes())))
    }
    pub async fn remove(&self, text: &str) -> Result<(), String> {
        let scope = scope(text)?;
        let mut scopes = self.scopes.lock().await;
        self.hub.remove(scope);
        if let Some(kept) = scopes.remove(&scope) { kept.close().await; }
        Ok(())
    }
    pub async fn clear(&self) {
        let mut scopes = self.scopes.lock().await;
        for (scope, kept) in std::mem::take(&mut *scopes) { self.hub.remove(scope); kept.close().await; }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_peer(key: &SecretKey, scope: Scope, policy: [u8; 32], generation: u64, addrs: Vec<TransportAddr>) -> Descriptor {
        let binding = Binding::sign(key, scope, policy, generation, true);
        let neighbor = EndpointId::from_bytes(&binding.neighbor).unwrap();
        let mut address = EndpointAddr::new(neighbor);
        for addr in addrs {
            address.addrs.insert(addr);
        }
        Descriptor { binding, address }
    }

    #[test]
    fn scope_relay_disables_qad_and_delegates_auth_token() {
        let relay: RelayUrl = "https://relay.example.test/".parse().unwrap();
        let root = SecretKey::from([71; 32]);
        let own = SecretKey::from([72; 32]).public();

        let bare = scope_relay(&relay, &root, own, None);
        assert!(bare.quic.is_none());
        assert_eq!(bare.auth_token, None);

        let delegated = scope_relay(&relay, &root, own, Some("h.p.s"));
        assert!(delegated.quic.is_none());
        let handed = delegated.auth_token.unwrap();
        let (token, signature) = iroh_relay::delegate::split(&handed).unwrap();
        assert_eq!(token, "h.p.s");
        assert!(root.public().verify(&iroh_relay::delegate::message(own, token), &signature).is_ok());
    }

    #[test]
    fn skips_authenticated_old_lane_peers_and_keeps_active_lane_neighbors() {
        let scope = [0x42; 32];
        let scope_hex = hex::encode(scope);
        let root = SecretKey::from([1; 32]);
        let active_key = SecretKey::from([2; 32]);
        let stale_key = SecretKey::from([3; 32]);
        let relay_a: RelayUrl = "https://relay-a.example/".parse().unwrap();
        let relay_b: RelayUrl = "https://relay-b.example/".parse().unwrap();
        let old_policy = TransitPolicy::new(vec![relay_a.clone()], vec![]).unwrap().digest();
        let new_policy = TransitPolicy::new(vec![relay_a.clone(), relay_b.clone()], vec![]).unwrap().digest();
        let unallowed: RelayUrl = "https://unallowed.example/".parse().unwrap();

        let active = make_peer(
            &active_key,
            scope,
            new_policy,
            1,
            vec![TransportAddr::Relay(relay_b.clone()), TransportAddr::Relay(unallowed)],
        );
        let stale = make_peer(
            &stale_key,
            scope,
            old_policy,
            1,
            vec![TransportAddr::Relay(relay_a.clone())],
        );

        let validated = validate_config(&root, Config {
            scope: scope_hex,
            transit: false,
            peers: vec![stale, active],
            relay_urls: vec![relay_b.clone(), relay_a.clone(), relay_a.clone()],
            global_relays: vec![],
        }).expect("coexisting old-lane peer should not fail configure");

        assert_eq!(validated.policy, new_policy);
        assert_eq!(validated.relays, vec![relay_a, relay_b.clone()]);
        assert_eq!(validated.peers.len(), 1);
        assert_eq!(validated.peers[0].node, *active_key.public().as_bytes());
        assert_eq!(
            validated.peers[0].address.addrs.iter().cloned().collect::<Vec<_>>(),
            vec![TransportAddr::Relay(relay_b)],
        );
    }

    #[test]
    fn still_rejects_invalid_or_duplicate_old_lane_peers() {
        let scope = [0x42; 32];
        let scope_hex = hex::encode(scope);
        let root = SecretKey::from([1; 32]);
        let peer_key = SecretKey::from([2; 32]);
        let relay_a: RelayUrl = "https://relay-a.example/".parse().unwrap();
        let relay_b: RelayUrl = "https://relay-b.example/".parse().unwrap();
        let old_policy = TransitPolicy::new(vec![relay_a], vec![]).unwrap().digest();

        let mut tampered = make_peer(&peer_key, scope, old_policy, 1, vec![]);
        tampered.binding.generation = 2;
        assert!(validate_config(&root, Config {
            scope: scope_hex.clone(),
            transit: false,
            peers: vec![tampered],
            relay_urls: vec![relay_b.clone()],
            global_relays: vec![],
        }).is_err(), "tampered signature on an old-lane peer must still fail");

        let dup_a = make_peer(&peer_key, scope, old_policy, 1, vec![]);
        let dup_b = make_peer(&peer_key, scope, old_policy, 2, vec![]);
        assert_eq!(
            validate_config(&root, Config {
                scope: scope_hex.clone(),
                transit: false,
                peers: vec![dup_a, dup_b],
                relay_urls: vec![relay_b.clone()],
                global_relays: vec![],
            }).err().as_deref(),
            Some("duplicate or excessive mesh peer"),
        );

        let custom = make_peer(
            &peer_key,
            scope,
            old_policy,
            1,
            vec![TransportAddr::Custom(mesh_transport::transport::address(scope, old_policy, *peer_key.public().as_bytes()))],
        );
        assert_eq!(
            validate_config(&root, Config {
                scope: scope_hex,
                transit: false,
                peers: vec![custom],
                relay_urls: vec![relay_b],
                global_relays: vec![],
            }).err().as_deref(),
            Some("mesh neighbor cannot use a custom transport"),
        );
    }
}
