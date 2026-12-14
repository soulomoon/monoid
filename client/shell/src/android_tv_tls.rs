// Android TV Remote v2 uses a fresh client certificate per pairing. The six-character code
// binds the first connection to the TV. A control connection checks the saved SHA-256 pin.
use std::sync::Arc;
use std::time::SystemTime;

use aws_lc_rs::encoding::{AsDer, Pkcs8V1Der};
use aws_lc_rs::rsa::{KeyPair, KeySize};
use base64::Engine;

use crate::{Answer, Done, Handle, err, net::tcp_connect_keepalive, tls::server_name_of};
use libadb::keys::rsa::{RsaPublicKey, rand_core::OsRng, traits::PublicKeyParts};
use libadb::keys::{AdbKey, cert};
use rustls::{
    DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime, pem::PemObject},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_rustls::TlsConnector;

fn rsa_parts(key: &RsaPublicKey) -> Value {
    json!({ "modulus": hex::encode(key.n().to_bytes_be()), "exponent": hex::encode(key.e().to_bytes_be()) })
}

// An RSA-2048 key with e = 65537 made by AWS-LC (BoringSSL's key generation, which Node's OpenSSL matches in speed):
// RustCrypto's prime search, `AdbKey::generate`, took 0.1-1.3 s alone and past 11 s on a busy machine. Its PKCS#8 is
// wiped as it is dropped, and AWS-LC clears the key's numbers as it frees them.
fn rsa_2048() -> Result<AdbKey, Box<dyn std::error::Error>> {
    let generated = KeyPair::generate(KeySize::Rsa2048)
        .map_err(|_| "cannot make an RSA key for the Android TV")?;
    let pkcs8: Pkcs8V1Der<'static> = generated.as_der().map_err(|_| "cannot write the Android TV RSA key")?;
    Ok(AdbKey::from_pkcs8_der(pkcs8.as_ref(), &mut OsRng, "still.fail")?)
}

fn make_identity() -> Result<Value, Box<dyn std::error::Error>> {
    let key = rsa_2048()?;
    let public = key.private_key().to_public_key();
    let cert = cert::build_remote_client(&key, &mut OsRng, SystemTime::now())?;
    let mut pem = String::from("-----BEGIN CERTIFICATE-----\n");
    // 48 DER bytes encode to a 64-column PEM line.
    for line in cert.chunks(48) {
        base64::engine::general_purpose::STANDARD.encode_string(line, &mut pem);
        pem.push('\n');
    }
    pem.push_str("-----END CERTIFICATE-----\n");
    Ok(
        json!({ "certPem": pem, "keyPem": key.to_pkcs8_pem()?.as_str(), "publicKey": rsa_parts(&public) }),
    )
}

pub(crate) async fn identity() -> Done {
    tokio::task::spawn_blocking(|| make_identity().map(Answer::json).map_err(err))
        .await
        .map_err(err)?
}

#[derive(Debug)]
struct TelevisionCertificate {
    provider: Arc<CryptoProvider>,
    sha256: Option<[u8; 32]>,
}

impl ServerCertVerifier for TelevisionCertificate {
    fn verify_server_cert(
        &self,
        cert: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let digest: [u8; 32] = Sha256::digest(cert.as_ref()).into();
        if self.sha256.is_some_and(|pin| pin != digest) {
            return Err(rustls::Error::General(
                "the Android TV certificate changed; pair it again".into(),
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            msg,
            cert,
            sig,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            msg,
            cert,
            sig,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub(crate) async fn connect(args: &Value) -> Result<(Handle, Value), String> {
    let text = |key| {
        args.get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("missing {key}"))
    };
    let host = text("host")?;
    let port = args
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok())
        .filter(|&n| n > 0)
        .ok_or("invalid Android TV port")?;
    let cert = CertificateDer::from_pem_slice(text("certPem")?.as_bytes()).map_err(err)?;
    let key = PrivateKeyDer::from_pem_slice(text("keyPem")?.as_bytes()).map_err(err)?;
    let sha256 = if args.get("pairing").and_then(Value::as_bool) == Some(true) {
        None
    } else {
        let mut raw = [0u8; 32];
        hex::decode_to_slice(text("serverCertSha256")?, &mut raw).map_err(err)?;
        Some(raw)
    };
    // Local LAN Android TV adbd TLS expects a classical ClientHello for embedded BoringSSL.
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider.kx_groups = vec![
        rustls::crypto::aws_lc_rs::kx_group::X25519,
        rustls::crypto::aws_lc_rs::kx_group::SECP256R1,
        rustls::crypto::aws_lc_rs::kx_group::SECP384R1,
    ];
    let provider = Arc::new(provider);
    let mut config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(err)?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(TelevisionCertificate { provider, sha256 }))
        .with_client_auth_cert(vec![cert], key)
        .map_err(err)?;
    config.resumption = rustls::client::Resumption::disabled();
    let tls = TlsConnector::from(Arc::new(config));
    let name = server_name_of(host)?;
    // The TV may leave a TCP connect or TLS handshake unanswered: the station's deadline for the call (host_native
    // `android_tv_wait_ms`) cancels it (`Shell::call`), so it ends as that deadline's, never as an error of its own.
    let tcp = tcp_connect_keepalive(host, port).await?;
    let stream = tls.connect(name, tcp).await.map_err(err)?;
    let cert = stream
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|chain| chain.first())
        .ok_or("Android TV did not present a certificate")?;
    let public = cert::rsa_public_key(cert.as_ref()).map_err(err)?;
    let peer = json!({ "serverCertSha256": hex::encode(Sha256::digest(cert.as_ref())), "publicKey": rsa_parts(&public) });
    let (read, write) = tokio::io::split(stream);
    Ok((Handle::tcp(read, write), peer))
}

#[cfg(test)]
mod tests {
    use super::*;
    use libadb::keys::rsa::BigUint;

    #[test]
    fn the_client_identity_is_an_rsa_2048_key_with_e_65537_its_certificate_names() {
        let id = make_identity().expect("identity");
        let text = |k: &str| id[k].as_str().expect(k).to_owned();
        let key = AdbKey::from_pkcs8_pem(&text("keyPem"), &mut OsRng, "still.fail").expect("PKCS#8 the key loads from");
        let public = key.private_key().to_public_key();
        assert_eq!(public.n().bits(), 2048);
        assert_eq!(*public.e(), BigUint::from(65_537u32));
        let cert = CertificateDer::from_pem_slice(text("certPem").as_bytes()).expect("certificate PEM");
        assert_eq!(cert::rsa_public_key(cert.as_ref()).expect("the certificate's key"), public);
        assert_eq!(id["publicKey"], rsa_parts(&public));
        // rustls takes the pair as the client's TLS identity, as `connect` gives it.
        let der = PrivateKeyDer::from_pem_slice(text("keyPem").as_bytes()).expect("key PEM");
        assert!(matches!(der, PrivateKeyDer::Pkcs8(_)));
        rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("versions")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(TelevisionCertificate {
                provider: Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
                sha256: None,
            }))
            .with_client_auth_cert(vec![cert], der)
            .expect("rustls takes the identity");
        // Each identity is fresh.
        let other = make_identity().expect("second identity");
        assert_ne!(other["publicKey"]["modulus"], id["publicKey"]["modulus"]);
    }
}
