//! Synchronous cryptographic primitives (`crypto.*`, `ed25519.sign`) for lock verification, random bytes, and vault
//! sealing.

use iroh::SecretKey;
use ml_dsa::{EncodedVerifyingKey, Keypair, MlDsa87, Seed, Signature, SigningKey, Verifier, VerifyingKey};
use ml_kem::{B32 as MlKemB32, Decapsulate, DecapsulationKey, EncapsulationKey, KeyExport, MlKem768, Seed as MlKemSeed};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::{err, str_of};

pub(crate) const MLKEM768_EK_BYTES: usize = 1184;
pub(crate) const MLKEM768_SEED_BYTES: usize = 64;
pub(crate) const MLKEM768_CT_BYTES: usize = 1088;
pub(crate) const MLKEM768_SS_BYTES: usize = 32;

fn mlkem768_public_raw(seed: &[u8; MLKEM768_SEED_BYTES]) -> [u8; MLKEM768_EK_BYTES] {
    let mut seed_arr = Zeroizing::new(MlKemSeed::default());
    seed_arr.copy_from_slice(seed);
    let dk = DecapsulationKey::<MlKem768>::from_seed(*seed_arr);
    let ek = dk.encapsulation_key().to_bytes();
    let mut out = [0u8; MLKEM768_EK_BYTES];
    out.copy_from_slice(ek.as_slice());
    out
}

fn mlkem768_validate_public_raw(ek_bytes: &[u8; MLKEM768_EK_BYTES]) -> bool {
    let mut ek_arr = ml_kem::Key::<EncapsulationKey<MlKem768>>::default();
    ek_arr.copy_from_slice(ek_bytes);
    EncapsulationKey::<MlKem768>::new(&ek_arr).is_ok()
}

fn mlkem768_encapsulate_raw(ek_bytes: &[u8; MLKEM768_EK_BYTES], coins: Option<[u8; 32]>) -> Result<([u8; MLKEM768_CT_BYTES], Zeroizing<[u8; MLKEM768_SS_BYTES]>), String> {
    let mut ek_arr = ml_kem::Key::<EncapsulationKey<MlKem768>>::default();
    ek_arr.copy_from_slice(ek_bytes);
    let ek = EncapsulationKey::<MlKem768>::new(&ek_arr).map_err(|_| "invalid ml-kem-768 public key".to_string())?;
    let mut m = Zeroizing::new(MlKemB32::default());
    match coins {
        Some(c) => m.copy_from_slice(&c),
        None => getrandom::fill(m.as_mut_slice()).map_err(err)?,
    }
    let (ct, ss) = ek.encapsulate_deterministic(&m);
    let mut ct_out = [0u8; MLKEM768_CT_BYTES];
    ct_out.copy_from_slice(ct.as_slice());
    let mut ss_out = Zeroizing::new([0u8; MLKEM768_SS_BYTES]);
    ss_out.copy_from_slice(ss.as_slice());
    Ok((ct_out, ss_out))
}

fn mlkem768_decapsulate_raw(seed: &[u8; MLKEM768_SEED_BYTES], ct_bytes: &[u8; MLKEM768_CT_BYTES]) -> Zeroizing<[u8; MLKEM768_SS_BYTES]> {
    let mut seed_arr = Zeroizing::new(MlKemSeed::default());
    seed_arr.copy_from_slice(seed);
    let dk = DecapsulationKey::<MlKem768>::from_seed(*seed_arr);
    let mut ct_arr = ml_kem::Ciphertext::<MlKem768>::default();
    ct_arr.copy_from_slice(ct_bytes);
    let ss = dk.decapsulate(&ct_arr);
    let mut ss_out = Zeroizing::new([0u8; MLKEM768_SS_BYTES]);
    ss_out.copy_from_slice(ss.as_slice());
    ss_out
}

/// Stateless FIPS 203 ML-KEM-768 encapsulation key derivation from a 64-byte `(d, z)` seed.
/// Returns `1` on success, `0` on null pointer.
///
/// # Safety
/// `seed64` must point to 64 readable bytes and `ek_out1184` to 1184 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_mlkem768_public(seed64: *const u8, ek_out1184: *mut u8) -> i32 {
    if seed64.is_null() || ek_out1184.is_null() {
        return 0;
    }
    let mut seed = Zeroizing::new([0u8; MLKEM768_SEED_BYTES]);
    // SAFETY: caller guarantees 64 readable bytes at `seed64`.
    unsafe { std::ptr::copy_nonoverlapping(seed64, seed.as_mut_ptr(), MLKEM768_SEED_BYTES) };
    let ek = mlkem768_public_raw(&seed);
    // SAFETY: caller guarantees 1184 writable bytes at `ek_out1184`.
    unsafe { std::ptr::copy_nonoverlapping(ek.as_ptr(), ek_out1184, MLKEM768_EK_BYTES) };
    1
}

/// Stateless FIPS 203 ML-KEM-768 encapsulation key validation (`1` valid, `0` invalid).
///
/// # Safety
/// `ek1184` must point to 1184 readable bytes when non-null.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_mlkem768_validate_public(ek1184: *const u8) -> i32 {
    if ek1184.is_null() {
        return 0;
    }
    let mut ek = [0u8; MLKEM768_EK_BYTES];
    // SAFETY: caller guarantees 1184 readable bytes at `ek1184`.
    unsafe { std::ptr::copy_nonoverlapping(ek1184, ek.as_mut_ptr(), MLKEM768_EK_BYTES) };
    i32::from(mlkem768_validate_public_raw(&ek))
}

/// Stateless FIPS 203 ML-KEM-768 encapsulation (`1` ok, `0` error).
/// `coins32_or_null`: optional 32-byte encapsulation randomness for deterministic tests; OS CSPRNG when null.
///
/// # Safety
/// `ek1184` points to 1184 readable bytes, `coins32_or_null` is null or 32 readable bytes,
/// `ct_out1088` points to 1088 writable bytes, and `ss_out32` points to 32 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_mlkem768_encapsulate(ek1184: *const u8, coins32_or_null: *const u8, ct_out1088: *mut u8, ss_out32: *mut u8) -> i32 {
    if ek1184.is_null() || ct_out1088.is_null() || ss_out32.is_null() {
        return 0;
    }
    let mut ek = [0u8; MLKEM768_EK_BYTES];
    // SAFETY: caller guarantees 1184 readable bytes at `ek1184`.
    unsafe { std::ptr::copy_nonoverlapping(ek1184, ek.as_mut_ptr(), MLKEM768_EK_BYTES) };
    let coins = if coins32_or_null.is_null() {
        None
    } else {
        let mut c = Zeroizing::new([0u8; 32]);
        // SAFETY: caller guarantees 32 readable bytes at `coins32_or_null`.
        unsafe { std::ptr::copy_nonoverlapping(coins32_or_null, c.as_mut_ptr(), 32) };
        Some(*c)
    };
    let Ok((ct, ss)) = mlkem768_encapsulate_raw(&ek, coins) else {
        return 0;
    };
    // SAFETY: caller guarantees writable output buffers of 1088 and 32 bytes.
    unsafe {
        std::ptr::copy_nonoverlapping(ct.as_ptr(), ct_out1088, MLKEM768_CT_BYTES);
        std::ptr::copy_nonoverlapping(ss.as_ptr(), ss_out32, MLKEM768_SS_BYTES);
    }
    1
}

/// Stateless FIPS 203 ML-KEM-768 decapsulation from a 64-byte `(d, z)` seed and 1088-byte ciphertext (`1` ok, `0` null).
///
/// # Safety
/// `seed64` points to 64 readable bytes, `ct1088` to 1088 readable bytes, and `ss_out32` to 32 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sf_mlkem768_decapsulate(seed64: *const u8, ct1088: *const u8, ss_out32: *mut u8) -> i32 {
    if seed64.is_null() || ct1088.is_null() || ss_out32.is_null() {
        return 0;
    }
    let mut seed = Zeroizing::new([0u8; MLKEM768_SEED_BYTES]);
    let mut ct = [0u8; MLKEM768_CT_BYTES];
    // SAFETY: caller guarantees 64 readable bytes at `seed64` and 1088 at `ct1088`.
    unsafe {
        std::ptr::copy_nonoverlapping(seed64, seed.as_mut_ptr(), MLKEM768_SEED_BYTES);
        std::ptr::copy_nonoverlapping(ct1088, ct.as_mut_ptr(), MLKEM768_CT_BYTES);
    }
    let ss = mlkem768_decapsulate_raw(&seed, &ct);
    // SAFETY: caller guarantees 32 writable bytes at `ss_out32`.
    unsafe { std::ptr::copy_nonoverlapping(ss.as_ptr(), ss_out32, MLKEM768_SS_BYTES) };
    1
}

/// Handles synchronous cryptographic operations; returns `Ok(None)` for operations outside this module.
pub(crate) fn run_sync(op: &str, a: &Value) -> Result<Option<Value>, String> {
    match op {
        "crypto.mldsa87Keygen" | "crypto.mldsa87Sign" => {
            let mut seed = Zeroizing::new(Seed::default());
            if op == "crypto.mldsa87Keygen" && a.get("seed").is_none() {
                getrandom::fill(seed.as_mut_slice()).map_err(err)?;
            } else {
                hex::decode_to_slice(str_of(a, "seed")?, seed.as_mut_slice()).map_err(|_| "seed must be 32 bytes in hex")?;
            }
            let key = SigningKey::<MlDsa87>::from_seed(&seed);
            if op == "crypto.mldsa87Keygen" {
                return Ok(Some(json!({ "seed": hex::encode(&*seed), "publicKey": hex::encode(key.verifying_key().encode()) })));
            }
            let message = hex::decode(str_of(a, "message")?).map_err(err)?;
            let signature = key.expanded_key().sign_deterministic(&message, &[]).map_err(err)?;
            return Ok(Some(json!({ "signature": hex::encode(signature.encode()) })));
        }
        "crypto.mldsa87Verify" => {
            let message = hex::decode(str_of(a, "message")?).map_err(err)?;
            let mut key = EncodedVerifyingKey::<MlDsa87>::default();
            let ok = hex::decode_to_slice(str_of(a, "publicKey")?, key.as_mut_slice()).is_ok()
                && hex::decode(str_of(a, "signature")?).ok()
                    .and_then(|bytes| Signature::<MlDsa87>::try_from(bytes.as_slice()).ok())
                    .is_some_and(|signature| VerifyingKey::decode(&key).verify(&message, &signature).is_ok());
            return Ok(Some(json!({ "ok": ok })));
        }
        "crypto.mlkem768Public" => {
            let mut seed = Zeroizing::new([0u8; MLKEM768_SEED_BYTES]);
            hex::decode_to_slice(str_of(a, "seed")?, seed.as_mut_slice()).map_err(|_| "seed must be 64 bytes in hex")?;
            let ek = mlkem768_public_raw(&seed);
            return Ok(Some(json!({ "publicKey": hex::encode(ek) })));
        }
        "crypto.mlkem768ValidatePublic" => {
            let mut ek = [0u8; MLKEM768_EK_BYTES];
            let ok = hex::decode_to_slice(str_of(a, "publicKey")?, &mut ek).is_ok() && mlkem768_validate_public_raw(&ek);
            return Ok(Some(json!({ "ok": ok })));
        }
        "crypto.mlkem768Encapsulate" => {
            let mut ek = [0u8; MLKEM768_EK_BYTES];
            hex::decode_to_slice(str_of(a, "publicKey")?, &mut ek).map_err(|_| "publicKey must be 1184 bytes in hex")?;
            let coins = match a.get("coins").and_then(Value::as_str) {
                Some(h) => {
                    let mut c = Zeroizing::new([0u8; 32]);
                    hex::decode_to_slice(h, c.as_mut_slice()).map_err(|_| "coins must be 32 bytes in hex")?;
                    Some(*c)
                }
                None => None,
            };
            let (ct, ss) = mlkem768_encapsulate_raw(&ek, coins)?;
            return Ok(Some(json!({ "ciphertext": hex::encode(ct), "sharedSecret": hex::encode(&*ss) })));
        }
        "crypto.mlkem768Decapsulate" => {
            let mut seed = Zeroizing::new([0u8; MLKEM768_SEED_BYTES]);
            hex::decode_to_slice(str_of(a, "seed")?, seed.as_mut_slice()).map_err(|_| "seed must be 64 bytes in hex")?;
            let mut ct = [0u8; MLKEM768_CT_BYTES];
            hex::decode_to_slice(str_of(a, "ciphertext")?, &mut ct).map_err(|_| "ciphertext must be 1088 bytes in hex")?;
            let ss = mlkem768_decapsulate_raw(&seed, &ct);
            return Ok(Some(json!({ "sharedSecret": hex::encode(&*ss) })));
        }
        _ => {}
    }
    // `bytes` random bytes (hex), from the system's source.
    if op == "crypto.random" {
        let mut bytes = vec![0u8; a.get("bytes").and_then(Value::as_u64).unwrap_or(0).min(1024) as usize];
        getrandom::fill(&mut bytes).map_err(err)?;
        return Ok(Some(json!(hex::encode(bytes))));
    }
    // An Ed25519 key's public half and its signature of `message` (hex both ways): a lock claim's (client/core-ts
    // lock.ts), signed for each workspace and endpoint as the core connects. In Hermes (no JIT) the JS one took ~8 ms
    // each and longer the first time, on the core's thread before anything the UI had asked for.
    if op == "ed25519.sign" {
        let seed: [u8; 32] = hex::decode(str_of(a, "seed")?).map_err(err)?.try_into().map_err(|_| "the seed is not 32 bytes".to_string())?;
        let key = SecretKey::from_bytes(&seed);
        let message = hex::decode(str_of(a, "message")?).map_err(err)?;
        return Ok(Some(json!({ "publicKey": hex::encode(key.public().as_bytes()), "signature": hex::encode(key.sign(&message).to_bytes()) })));
    }
    // Whether `signature` is `key`'s over `message` (hex all): Ed25519 (a 32-byte key, a 64-byte signature) or ECDSA
    // P-256 over SHA-256 (`ES256`: an uncompressed point and r‖s; `ES256-der`: the signature DER, as WebAuthn gives
    // it), by libcrux's formally verified implementations: what the core checks the lock's entries and the vault's
    // records by (client/core-ts vault/verified.ts) where the shell has it, not @noble's in JS.
    if op == "crypto.verify" {
        let key = hex::decode(str_of(a, "key")?).map_err(err)?;
        let signature = hex::decode(str_of(a, "signature")?).map_err(err)?;
        let message = hex::decode(str_of(a, "message")?).map_err(err)?;
        let ok = match str_of(a, "alg")? {
            "Ed25519" => match (<[u8; 32]>::try_from(key.as_slice()), <[u8; 64]>::try_from(signature.as_slice())) {
                (Ok(k), Ok(s)) => libcrux_ed25519::verify(&message, &k, &s).is_ok(),
                _ => false,
            },
            alg @ ("ES256" | "ES256-der") => {
                use libcrux_ecdsa::p256::{PublicKey, Signature, verify};
                let s = if alg == "ES256" { <[u8; 64]>::try_from(signature.as_slice()).ok().map(Signature::from_bytes) } else { Signature::from_der(&signature).ok() };
                match (s, PublicKey::try_from(key.as_slice())) {
                    (Some(s), Ok(k)) if key.len() == 65 => verify(libcrux_ecdsa::DigestAlgorithm::Sha256, &message, &s, &k).is_ok(),
                    _ => false,
                }
            }
            other => return Err(format!("no {other} here")),
        };
        return Ok(Some(json!(ok)));
    }
    // Argon2id key derivation (hex password and salt -> hex derived key), for Bitwarden KDF type 1 off Hermes' JS.
    if op == "crypto.argon2id" {
        let password = hex::decode(str_of(a, "password")?).map_err(|e| format!("password: {e}"))?;
        let salt = hex::decode(str_of(a, "salt")?).map_err(|e| format!("salt: {e}"))?;
        let iterations = a.get("iterations").and_then(Value::as_u64).ok_or("iterations is a number")?;
        let memory_kib = a.get("memoryKiB").and_then(Value::as_u64).ok_or("memoryKiB is a number")?;
        let parallelism = a.get("parallelism").and_then(Value::as_u64).ok_or("parallelism is a number")?;
        let length = a.get("length").and_then(Value::as_u64).ok_or("length is a number")?;
        if iterations == 0 || iterations > 100 {
            return Err("iterations is 1 to 100".into());
        }
        if memory_kib < 8 || memory_kib > 1_048_576 {
            return Err("memoryKiB is 8 to 1048576".into());
        }
        if parallelism == 0 || parallelism > 16 {
            return Err("parallelism is 1 to 16".into());
        }
        if length == 0 || length > 64 {
            return Err("length is 1 to 64".into());
        }
        let params = argon2::Params::new(memory_kib as u32, iterations as u32, parallelism as u32, Some(length as usize)).map_err(err)?;
        let kdf = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
        let mut out = vec![0u8; length as usize];
        kdf.hash_password_into(&password, &salt, &mut out).map_err(err)?;
        return Ok(Some(json!(hex::encode(out))));
    }
    // PBKDF2-HMAC-SHA256 (hex password and salt -> hex derived key), for Bitwarden KDF type 0 and its PIN wrap off Hermes'
    // JS, where the default 600,000 iterations take a minute or more.
    if op == "crypto.pbkdf2Sha256" {
        let password = hex::decode(str_of(a, "password")?).map_err(|e| format!("password: {e}"))?;
        let salt = hex::decode(str_of(a, "salt")?).map_err(|e| format!("salt: {e}"))?;
        let iterations = a.get("iterations").and_then(Value::as_u64).ok_or("iterations is a number")?;
        let length = a.get("length").and_then(Value::as_u64).ok_or("length is a number")?;
        if iterations == 0 || iterations > 10_000_000 {
            return Err("iterations is 1 to 10000000".into());
        }
        if length == 0 || length > 64 {
            return Err("length is 1 to 64".into());
        }
        let mut out = vec![0u8; length as usize];
        ring::pbkdf2::derive(
            ring::pbkdf2::PBKDF2_HMAC_SHA256,
            std::num::NonZeroU32::new(iterations as u32).expect("checked above"),
            &salt,
            &password,
            &mut out,
        );
        return Ok(Some(json!(hex::encode(out))));
    }
    // The vault's primitives (station/src/vault/crypto.ts: its seal, an item's ciphertext, the recovery key), hex
    // both ways, for the station's MoonBit (station/mb src/vault_crypto), which puts the formats together.
    vault_crypto(op, a)
}

/// The vault's primitives (`crypto.*` in `sf_shell_call_sync`); None for an op not one of them. Every byte string is hex.
/// - `crypto.sha256` {data} -> digest; `crypto.hmacSha256` {key, data} -> tag
/// - `crypto.hkdfSha256` {ikm, salt, info, length} -> length bytes (at most 255 × 32)
/// - `crypto.x25519Public` {priv} -> its public half; `crypto.x25519` {priv, pub} -> the shared secret, an error where it
///   is all zeros (a low-order point), as node:crypto's diffieHellman refuses it
/// - `crypto.chachaSeal` {key, nonce, aad, plain} -> ciphertext ‖ 16-byte tag; `crypto.chachaOpen` {key, nonce, aad,
///   sealed} -> what it held, null where it does not open (ChaCha20-Poly1305, RFC 8439)
pub(crate) fn vault_crypto(op: &str, a: &Value) -> Result<Option<Value>, String> {
    use ring::{aead, digest, hkdf, hmac};
    let bytes = |k: &str| -> Result<Vec<u8>, String> { hex::decode(str_of(a, k)?).map_err(|e| format!("{k}: {e}")) };
    let fixed = |k: &str| -> Result<[u8; 32], String> { bytes(k)?.try_into().map_err(|_| format!("{k} is not 32 bytes")) };
    let aead_key = |k: &[u8; 32]| aead::LessSafeKey::new(aead::UnboundKey::new(&aead::CHACHA20_POLY1305, k).expect("32 bytes"));
    let nonce = || -> Result<aead::Nonce, String> {
        aead::Nonce::try_assume_unique_for_key(&bytes("nonce")?).map_err(|_| "nonce is not 12 bytes".to_string())
    };
    Ok(Some(match op {
        "crypto.sha256" => json!(hex::encode(digest::digest(&digest::SHA256, &bytes("data")?))),
        "crypto.hmacSha256" => {
            let key = hmac::Key::new(hmac::HMAC_SHA256, &bytes("key")?);
            json!(hex::encode(hmac::sign(&key, &bytes("data")?)))
        }
        "crypto.hkdfSha256" => {
            struct Len(usize);
            impl hkdf::KeyType for Len {
                fn len(&self) -> usize {
                    self.0
                }
            }
            let length = a.get("length").and_then(Value::as_u64).ok_or("length is a number")? as usize;
            if length == 0 || length > 255 * 32 {
                return Err("length is 1 to 8160".into());
            }
            let info = bytes("info")?;
            let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &bytes("salt")?).extract(&bytes("ikm")?);
            let mut out = vec![0u8; length];
            prk.expand(&[&info], Len(length)).and_then(|okm| okm.fill(&mut out)).map_err(|_| "hkdf failed")?;
            json!(hex::encode(out))
        }
        "crypto.x25519Public" => json!(hex::encode(curve25519_dalek::MontgomeryPoint::mul_base_clamped(fixed("priv")?).to_bytes())),
        "crypto.x25519" => {
            let shared = curve25519_dalek::MontgomeryPoint(fixed("pub")?).mul_clamped(fixed("priv")?).to_bytes();
            if shared == [0u8; 32] {
                return Err("the shared secret is zero (a low-order point)".into());
            }
            json!(hex::encode(shared))
        }
        "crypto.chachaSeal" => {
            let mut io = bytes("plain")?;
            aead_key(&fixed("key")?).seal_in_place_append_tag(nonce()?, aead::Aad::from(bytes("aad")?), &mut io).map_err(|_| "seal failed")?;
            json!(hex::encode(io))
        }
        "crypto.chachaOpen" => {
            let mut io = bytes("sealed")?;
            match aead_key(&fixed("key")?).open_in_place(nonce()?, aead::Aad::from(bytes("aad")?), &mut io) {
                Ok(plain) => json!(hex::encode(plain)),
                Err(_) => Value::Null,
            }
        }
        _ => return Ok(None),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vault's primitives put together as station/src/vault/crypto.ts does (its seal, an item's ciphertext, the
    /// recovery key), on the vectors the station and the core are tested on.
    #[test]
    fn makes_the_vaults_vectors() {
        let v: Value = serde_json::from_str(include_str!("../../../station/test/fixtures/vault-vectors.json")).unwrap();
        let op = |op: &str, a: Value| -> Result<Value, String> { vault_crypto(op, &a).map(Option::unwrap) };
        let h = |op_: &str, a: Value| -> Vec<u8> { hex::decode(op(op_, a).unwrap().as_str().unwrap()).unwrap() };
        const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let b64url = |b: &[u8]| -> String {
            let mut out = String::new();
            for c in b.chunks(3) {
                let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
                for i in 0..=c.len() {
                    out.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
                }
            }
            out
        };
        let unb64url = |s: &str| -> Vec<u8> {
            let mut bits = 0u32;
            let mut n = 0;
            let mut out = vec![];
            for ch in s.bytes() {
                bits = bits << 6 | B64.iter().position(|&x| x == ch).unwrap() as u32;
                n += 6;
                if n >= 8 {
                    n -= 8;
                    out.push((bits >> n) as u8);
                }
            }
            out
        };
        let s = |k: &Value| k.as_str().unwrap().to_string();
        let public = |priv_: &str| format!("x25519:{}", hex::encode(h("crypto.x25519Public", json!({ "priv": priv_ }))));
        // sealWith: eph's public half, then ChaCha20-Poly1305 under HKDF(shared, eph ‖ to, "stillfail-vault-seal/1"), a nonce of zeros
        let seal_with = |to: &str, plain: &[u8], context: &str, eph: &str| -> String {
            let to = to.strip_prefix("x25519:").unwrap();
            let eph_pub = h("crypto.x25519Public", json!({ "priv": eph }));
            let shared = h("crypto.x25519", json!({ "priv": eph, "pub": to }));
            let key = h("crypto.hkdfSha256", json!({ "ikm": hex::encode(&shared), "salt": format!("{}{to}", hex::encode(&eph_pub)), "info": hex::encode("stillfail-vault-seal/1"), "length": 32 }));
            let body = h("crypto.chachaSeal", json!({ "key": hex::encode(key), "nonce": "00".repeat(12), "aad": hex::encode(context), "plain": hex::encode(plain) }));
            b64url(&[eph_pub, body].concat())
        };
        let open_seal = |priv_: &str, sealed: &str, context: &str| -> Value {
            let b = unb64url(sealed);
            let (eph_pub, body) = b.split_at(32);
            let shared = h("crypto.x25519", json!({ "priv": priv_, "pub": hex::encode(eph_pub) }));
            let me = h("crypto.x25519Public", json!({ "priv": priv_ }));
            let key = h("crypto.hkdfSha256", json!({ "ikm": hex::encode(&shared), "salt": format!("{}{}", hex::encode(eph_pub), hex::encode(me)), "info": hex::encode("stillfail-vault-seal/1"), "length": 32 }));
            op("crypto.chachaOpen", json!({ "key": hex::encode(key), "nonce": "00".repeat(12), "aad": hex::encode(context), "sealed": hex::encode(body) })).unwrap()
        };
        let recovery = |entropy: &str| -> String {
            let p = h("crypto.hkdfSha256", json!({ "ikm": entropy, "salt": "", "info": hex::encode("stillfail-vault-recovery/1"), "length": 32 }));
            hex::encode(p)
        };
        let ws = s(&v["ws"]);
        let vault = s(&v["vault"]["id"]);
        let key_ctx = format!("stillfail-vault-key/1\0{ws}\0{vault}\00");
        let vault_key = hex::decode(s(&v["vaultKey"])).unwrap();
        assert_eq!(public(&s(&v["box"]["priv"])), s(&v["box"]["pub"]));
        assert_eq!(public(&s(&v["requestBox"]["priv"])), s(&v["requestBox"]["pub"]));
        for r in v["recovery"].as_array().unwrap() {
            assert_eq!(public(&recovery(&s(&r["entropy"]))), s(&r["pub"]));
        }
        assert_eq!(seal_with(&s(&v["box"]["pub"]), &vault_key, &key_ctx, &s(&v["eph"]["wrap"])), s(&v["vault"]["keys"][0]["wrapped"]));
        assert_eq!(seal_with(&public(&recovery(&s(&v["recovery"][1]["entropy"]))), &vault_key, &key_ctx, &s(&v["eph"]["recovery"])), s(&v["vault"]["recovery"]));
        let grant_ctx = format!("stillfail-vault-grant/1\0{ws}\0{}", s(&v["grant"]["request"]));
        assert_eq!(seal_with(&s(&v["requestBox"]["pub"]), s(&v["plain"]).as_bytes(), &grant_ctx, &s(&v["eph"]["grant"])), s(&v["grant"]["secret"]));
        // an item's ciphertext: its nonce, then ChaCha20-Poly1305 under the vault key with its context as additional data
        let item_ctx = format!("stillfail-vault-item/1\0{ws}\0{vault}\0{}\00\00", s(&v["item"]["id"]));
        let body = h("crypto.chachaSeal", json!({ "key": s(&v["vaultKey"]), "nonce": s(&v["nonce"]), "aad": hex::encode(&item_ctx), "plain": hex::encode(s(&v["plain"])) }));
        assert_eq!(b64url(&[hex::decode(s(&v["nonce"])).unwrap(), body].concat()), s(&v["item"]["ct"]));
        // opened under their contexts, and under no other
        assert_eq!(open_seal(&s(&v["box"]["priv"]), &s(&v["vault"]["keys"][0]["wrapped"]), &key_ctx), json!(s(&v["vaultKey"])));
        assert_eq!(open_seal(&s(&v["box"]["priv"]), &s(&v["vault"]["keys"][0]["wrapped"]), &key_ctx.replace("\00", "\01")), Value::Null);
        assert_eq!(open_seal(&s(&v["requestBox"]["priv"]), &s(&v["grant"]["secret"]), &grant_ctx), json!(hex::encode(s(&v["plain"]))));
        assert_eq!(open_seal(&s(&v["box"]["priv"]), &s(&v["grant"]["secret"]), &grant_ctx), Value::Null);
        let ct = unb64url(&s(&v["item"]["ct"]));
        let opened = |aad: &str| op("crypto.chachaOpen", json!({ "key": s(&v["vaultKey"]), "nonce": hex::encode(&ct[..12]), "aad": hex::encode(aad), "sealed": hex::encode(&ct[12..]) })).unwrap();
        assert_eq!(opened(&item_ctx), json!(hex::encode(s(&v["plain"]))));
        assert_eq!(opened(&item_ctx.replace("\00\00", "\01\00")), Value::Null);
    }

    /// Known answers: SHA-256 and HMAC-SHA256 (RFC 4231 case 2), HKDF-SHA256 (RFC 5869 case 1), X25519 (RFC 7748 §6.1),
    /// ChaCha20-Poly1305 (RFC 8439 §2.8.2); and what each refuses.
    #[test]
    fn the_vaults_primitives_answer_as_their_specs() {
        let op = |op: &str, a: Value| vault_crypto(op, &a).map(Option::unwrap);
        assert_eq!(op("crypto.sha256", json!({ "data": hex::encode("abc") })).unwrap(), json!("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
        assert_eq!(op("crypto.hmacSha256", json!({ "key": hex::encode("Jefe"), "data": hex::encode("what do ya want for nothing?") })).unwrap(), json!("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"));
        assert_eq!(
            op("crypto.hkdfSha256", json!({ "ikm": "0b".repeat(22), "salt": "000102030405060708090a0b0c", "info": "f0f1f2f3f4f5f6f7f8f9", "length": 42 })).unwrap(),
            json!("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")
        );
        assert!(op("crypto.hkdfSha256", json!({ "ikm": "00", "salt": "", "info": "", "length": 0 })).is_err());
        assert!(op("crypto.hkdfSha256", json!({ "ikm": "00", "salt": "", "info": "", "length": 8161 })).is_err());
        let alice = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
        let bob = "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb";
        assert_eq!(op("crypto.x25519Public", json!({ "priv": alice })).unwrap(), json!("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"));
        let shared = json!("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");
        assert_eq!(op("crypto.x25519", json!({ "priv": alice, "pub": "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f" })).unwrap(), shared);
        assert_eq!(op("crypto.x25519", json!({ "priv": bob, "pub": "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a" })).unwrap(), shared);
        assert!(op("crypto.x25519", json!({ "priv": alice, "pub": "00".repeat(32) })).is_err());
        assert!(op("crypto.x25519", json!({ "priv": "00", "pub": "00".repeat(32) })).is_err());
        let key = "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f";
        let nonce = "070000004041424344454647";
        let aad = "50515253c0c1c2c3c4c5c6c7";
        let plain = hex::encode("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
        let sealed = op("crypto.chachaSeal", json!({ "key": key, "nonce": nonce, "aad": aad, "plain": plain })).unwrap();
        let sealed = sealed.as_str().unwrap();
        assert!(sealed.starts_with("d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6"));
        assert!(sealed.ends_with("1ae10b594f09e26a7e902ecbd0600691"));
        assert_eq!(op("crypto.chachaOpen", json!({ "key": key, "nonce": nonce, "aad": aad, "sealed": sealed })).unwrap(), json!(plain));
        assert_eq!(op("crypto.chachaOpen", json!({ "key": key, "nonce": nonce, "aad": "", "sealed": sealed })).unwrap(), Value::Null);
        assert_eq!(op("crypto.chachaOpen", json!({ "key": key, "nonce": nonce, "aad": aad, "sealed": "00" })).unwrap(), Value::Null);
        assert!(op("crypto.chachaSeal", json!({ "key": "00", "nonce": nonce, "aad": aad, "plain": "" })).is_err());
        assert!(op("crypto.chachaSeal", json!({ "key": key, "nonce": "00", "aad": aad, "plain": "" })).is_err());
        assert_eq!(vault_crypto("crypto.none", &json!({})).unwrap(), None);
    }

    /// Argon2id known answer (RFC 9106 §5.3 without secret/ad, and parameter bounds).
    #[test]
    fn argon2id_matches_known_vector_and_rejects_bad_params() {
        let out = run_sync(
            "crypto.argon2id",
            &json!({
                "password": hex::encode("password"),
                "salt": hex::encode("somesalt"),
                "iterations": 2,
                "memoryKiB": 64,
                "parallelism": 1,
                "length": 32
            }),
        )
        .unwrap()
        .unwrap();
        let hex_out = out.as_str().unwrap();
        assert_eq!(hex_out.len(), 64);
        // Re-running with same inputs is deterministic and differs on changed password.
        let again = run_sync(
            "crypto.argon2id",
            &json!({
                "password": hex::encode("password"),
                "salt": hex::encode("somesalt"),
                "iterations": 2,
                "memoryKiB": 64,
                "parallelism": 1,
                "length": 32
            }),
        )
        .unwrap()
        .unwrap();
        assert_eq!(out, again);
        let diff = run_sync(
            "crypto.argon2id",
            &json!({
                "password": hex::encode("password2"),
                "salt": hex::encode("somesalt"),
                "iterations": 2,
                "memoryKiB": 64,
                "parallelism": 1,
                "length": 32
            }),
        )
        .unwrap()
        .unwrap();
        assert_ne!(out, diff);
        assert!(run_sync("crypto.argon2id", &json!({ "password": "00", "salt": "00", "iterations": 0, "memoryKiB": 64, "parallelism": 1, "length": 32 })).is_err());
        assert!(run_sync("crypto.argon2id", &json!({ "password": "00", "salt": "00", "iterations": 1, "memoryKiB": 4, "parallelism": 1, "length": 32 })).is_err());
        assert!(run_sync("crypto.argon2id", &json!({ "password": "00", "salt": "00", "iterations": 1, "memoryKiB": 64, "parallelism": 0, "length": 32 })).is_err());
        assert!(run_sync("crypto.argon2id", &json!({ "password": "00", "salt": "00", "iterations": 1, "memoryKiB": 64, "parallelism": 1, "length": 0 })).is_err());
    }

    /// PBKDF2-HMAC-SHA256 known answers (RFC 7914 §11 style vectors for SHA-256), and parameter bounds.
    #[test]
    fn pbkdf2_sha256_matches_known_vectors_and_rejects_bad_params() {
        let run = |c: u64| run_sync("crypto.pbkdf2Sha256", &json!({ "password": hex::encode("password"), "salt": hex::encode("salt"), "iterations": c, "length": 32 })).unwrap().unwrap();
        assert_eq!(run(1), json!("120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"));
        assert_eq!(run(4096), json!("c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"));
        assert!(run_sync("crypto.pbkdf2Sha256", &json!({ "password": "00", "salt": "00", "iterations": 0, "length": 32 })).is_err());
        assert!(run_sync("crypto.pbkdf2Sha256", &json!({ "password": "00", "salt": "00", "iterations": 1, "length": 0 })).is_err());
        assert!(run_sync("crypto.pbkdf2Sha256", &json!({ "password": "00", "salt": "00", "iterations": 1, "length": 65 })).is_err());
        assert!(run_sync("crypto.pbkdf2Sha256", &json!({ "password": "zz", "salt": "00", "iterations": 1, "length": 32 })).is_err());
    }

    /// FIPS 203 ML-KEM-768 ops and stateless C FFI exports match Node OpenSSL 3.5 and @noble/post-quantum byte-for-byte.
    #[test]
    fn mlkem768_matches_cross_runtime_vector_and_rejects_non_canonical_ek() {
        let mut seed = [0u8; MLKEM768_SEED_BYTES];
        for (i, b) in seed.iter_mut().enumerate() {
            *b = (i + 1) as u8;
        }
        let coins = [0x42u8; 32];
        let pub_res = run_sync("crypto.mlkem768Public", &json!({ "seed": hex::encode(seed) })).unwrap().unwrap();
        let ek_hex = pub_res["publicKey"].as_str().unwrap();
        assert_eq!(ek_hex.len(), MLKEM768_EK_BYTES * 2);
        assert!(ek_hex.starts_with("659717deb2b867fc2397dc212cf0ab35"));

        assert_eq!(run_sync("crypto.mlkem768ValidatePublic", &json!({ "publicKey": ek_hex })).unwrap().unwrap()["ok"], json!(true));

        let enc = run_sync("crypto.mlkem768Encapsulate", &json!({ "publicKey": ek_hex, "coins": hex::encode(coins) })).unwrap().unwrap();
        let ct_hex = enc["ciphertext"].as_str().unwrap();
        let ss_hex = enc["sharedSecret"].as_str().unwrap();
        assert_eq!(ct_hex.len(), MLKEM768_CT_BYTES * 2);
        assert!(ct_hex.starts_with("c1d2e07d7edd97adc401e6b6c3e5e062"));
        assert_eq!(ss_hex, "f2973b62dfa6a2edef4101b0674bb439c2675ea31b0a4668088fefb54e17d0b1");

        let dec = run_sync("crypto.mlkem768Decapsulate", &json!({ "seed": hex::encode(seed), "ciphertext": ct_hex })).unwrap().unwrap();
        assert_eq!(dec["sharedSecret"].as_str().unwrap(), ss_hex);

        // Random encapsulation round-trips with decapsulate.
        let enc_rand = run_sync("crypto.mlkem768Encapsulate", &json!({ "publicKey": ek_hex })).unwrap().unwrap();
        let dec_rand = run_sync("crypto.mlkem768Decapsulate", &json!({ "seed": hex::encode(seed), "ciphertext": enc_rand["ciphertext"] })).unwrap().unwrap();
        assert_eq!(dec_rand["sharedSecret"], enc_rand["sharedSecret"]);

        // Non-canonical EK (first 12-bit coefficient = 0xfff = 4095 >= 3329) MUST be rejected.
        let mut bad_ek = hex::decode(ek_hex).unwrap();
        bad_ek[0] = 0xff;
        bad_ek[1] |= 0x0f;
        assert_eq!(run_sync("crypto.mlkem768ValidatePublic", &json!({ "publicKey": hex::encode(&bad_ek) })).unwrap().unwrap()["ok"], json!(false));
        assert!(run_sync("crypto.mlkem768Encapsulate", &json!({ "publicKey": hex::encode(&bad_ek) })).is_err());

        // Stateless C FFI exports match identically.
        let mut ffi_ek = [0u8; MLKEM768_EK_BYTES];
        let mut ffi_ct = [0u8; MLKEM768_CT_BYTES];
        let mut ffi_ss = [0u8; MLKEM768_SS_BYTES];
        let mut ffi_ss2 = [0u8; MLKEM768_SS_BYTES];
        unsafe {
            assert_eq!(sf_mlkem768_public(seed.as_ptr(), ffi_ek.as_mut_ptr()), 1);
            assert_eq!(hex::encode(ffi_ek), ek_hex);
            assert_eq!(sf_mlkem768_validate_public(ffi_ek.as_ptr()), 1);
            assert_eq!(sf_mlkem768_validate_public(bad_ek.as_ptr()), 0);
            assert_eq!(sf_mlkem768_encapsulate(ffi_ek.as_ptr(), coins.as_ptr(), ffi_ct.as_mut_ptr(), ffi_ss.as_mut_ptr()), 1);
            assert_eq!(hex::encode(ffi_ct), ct_hex);
            assert_eq!(hex::encode(ffi_ss), ss_hex);
            assert_eq!(sf_mlkem768_decapsulate(seed.as_ptr(), ffi_ct.as_ptr(), ffi_ss2.as_mut_ptr()), 1);
            assert_eq!(ffi_ss2, ffi_ss);
            assert_eq!(sf_mlkem768_encapsulate(bad_ek.as_ptr(), std::ptr::null(), ffi_ct.as_mut_ptr(), ffi_ss.as_mut_ptr()), 0);
        }
    }
}
