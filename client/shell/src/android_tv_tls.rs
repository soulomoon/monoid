// Android TV Remote v2 uses a fresh client certificate per pairing. The six-character code
// binds the first connection to the TV. A control connection checks the saved SHA-256 pin.
use std::sync::Arc;
use std::time::{Duration, SystemTime};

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

fn make_identity() -> Result<Value, Box<dyn std::error::Error>> {
    let key = AdbKey::generate(&mut OsRng, "still.fail")?;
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
    let provider = Arc::new(rustls::crypto::ring::default_provider());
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
    // timer: the TV may leave a TCP connect or TLS handshake unanswered.
    let stream = tokio::time::timeout(Duration::from_secs(10), async {
        let tcp = tcp_connect_keepalive(host, port).await?;
        tls.connect(name, tcp).await.map_err(err)
    })
    .await
    .map_err(|_| "Android TV TLS timed out".to_owned())??;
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
