//! On-demand routes for encrypted endpoint packets.

/// Shared process-wide post-quantum `rustls` `CryptoProvider` backed by official
/// `rustls::crypto::aws_lc_rs::default_provider()` with `prefer-post-quantum`
/// (`X25519MLKEM768` preferred, with zero-HRR fallback to `X25519`, `SECP256R1`, `SECP384R1`).
#[cfg(feature = "native")]
pub fn pq_tls_provider() -> std::sync::Arc<rustls::crypto::CryptoProvider> {
    use std::sync::{Arc, OnceLock};
    static PROVIDER: OnceLock<Arc<rustls::crypto::CryptoProvider>> = OnceLock::new();
    Arc::clone(PROVIDER.get_or_init(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let provider = rustls::crypto::aws_lc_rs::default_provider();
        debug_assert_eq!(
            provider.kx_groups.first().map(|g| g.name()),
            Some(rustls::NamedGroup::X25519MLKEM768),
            "rustls prefer-post-quantum feature must place X25519MLKEM768 first"
        );
        Arc::new(provider)
    }))
}

/// Canonical native `iroh::Endpoint` builder pre-configured with official `aws-lc-rs`
/// `X25519MLKEM768` post-quantum key exchange.
///
/// Uses `presets::Empty` + explicit `.crypto_provider(pq_tls_provider())` so Cargo feature
/// unification (e.g. `iroh/tls-ring` from `iroh-mdns-address-lookup` or `client/iroh-wasm`)
/// can never silently downgrade native endpoints to `ring`.
#[cfg(feature = "native")]
pub fn pq_endpoint_builder() -> iroh::endpoint::Builder {
    iroh::Endpoint::builder(iroh::endpoint::presets::Empty).crypto_provider(pq_tls_provider())
}

mod fragments;
pub mod routing;
pub mod runtime;
pub mod transport;

pub mod identity;
pub mod leaf;

pub mod hub;

pub mod selection;

#[cfg(feature = "native")]
pub mod enrollment;

pub mod announcement;
pub use announcement::is_benchmarking_ip;

#[cfg(feature = "native")]
pub mod directory;
#[cfg(feature = "native")]
pub mod directory_client;
#[cfg(feature = "native")]
pub mod relay;
#[cfg(feature = "native")]
pub mod relay_store;
pub mod path_identity;

pub mod path_control;

pub mod path_admission;

#[cfg(feature = "native")]
pub mod public_service;

#[cfg(feature = "native")]
pub mod global_registration;

#[cfg(feature = "native")]
pub mod global_daemon;

pub mod policy;

pub mod backup_timing;

#[cfg(all(test, feature = "native"))]
mod pq_tls_tests {
    use super::pq_tls_provider;

    #[test]
    fn provider_prefers_x25519mlkem768_with_x25519_zero_hrr_fallback() {
        let provider = pq_tls_provider();
        let names: Vec<rustls::NamedGroup> =
            provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(names.first().copied(), Some(rustls::NamedGroup::X25519MLKEM768));
        assert_eq!(names.get(1).copied(), Some(rustls::NamedGroup::X25519));
        assert!(names.contains(&rustls::NamedGroup::secp256r1));
        assert!(names.contains(&rustls::NamedGroup::secp384r1));
    }
}
