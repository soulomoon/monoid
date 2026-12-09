// Tests for third-party password managers (Bitwarden) in client/core-ts:
// 1. Bitwarden SDK crypto vectors: PBKDF2-SHA256, Argon2id, HKDF-Expand stretched keys, EncString type 2
//    (AES-256-CBC + HMAC-SHA256) with constant-time MAC rejection, and per-item cipher keys.
// 2. Fake Bitwarden server on TestClock:
//    - Password sign-in (with 2FA prompt + retry), personal API key + master password sign-in
//    - Master password is never persisted in storage or secure storage
//    - Personal items only (organization items and deleted items are skipped)
//    - Unlock timeout on TestClock (auto-locks after configured minutes)
//    - PIN unlock + 5-attempt lockout wiping PIN blob
//    - Biometric presence required on every approval even when unlocked
//    - Grant sealing (`stillfail-password-seal/1`) + signing (`stillfail-password-grant/1`), denial (`stillfail-password-deny/1`)
//    - Web host refusal with actionable next step
import assert from "node:assert/strict";
import { test } from "node:test";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { HermesURL } from "../src/hosts/hermes-globals.ts";
import {
  decryptCipherKey,
  decryptEncString,
  decryptEncStringBytes,
  decryptUserKey,
  deriveMasterKey,
  deriveMasterPasswordHash,
  encryptEncString,
  joinSymmetricKey,
  splitSymmetricKey,
  stretchMasterKey,
  unwrapUserKeyWithPin,
  wrapUserKeyWithPin,
} from "../src/passwords/bitwarden-crypto.ts";
import {
  buildCreateCipherBody,
  createCipher,
  createFolder,
  customFieldDisclosure,
  decryptSyncCiphers,
  decryptSyncFolders,
  filterCustomFieldsForGrant,
  filterItemsByFolder,
  matchBitwardenItems,
  loginPassword,
  normalizeBitwardenUrls,
  sshKeyFingerprint,
  type BitwardenItem,
} from "../src/passwords/bitwarden.ts";
import {
  BOX_KEY,
  BOX_PUB,
} from "../src/views/vault.ts";
import { passwordCardAnswer } from "../src/views/passwords.ts";
import {
  TAG,
  boxPublic,
  encryptWith,
  itemContext,
  keyContext,
  saveContext,
  sealWith,
  sign,
} from "../src/vault/crypto.ts";
import {
  PASSWORD_SEAL_INFO,
  PASSWORD_TAG,
  passwordGrantContext,
  sealPasswordSecret,
} from "../src/passwords/crypto.ts";
import { canonical, entryHash, next, Signer, type Entry } from "../src/lock.ts";
import { base32Bytes, totpCode } from "../src/passwords/totp.ts";
import { matchSiteUri, ruleMayFill } from "../src/passwords/site-match.ts";
import { HostError } from "../src/error.ts";
import { base64, fromBase64, fromUtf8, hex, utf8 } from "../src/util.ts";
import { Effect } from "effect";
import { jsonResponse } from "../src/testing.ts";
import { call, subscribe, apply, v } from "./helpers.ts";
import { started, stationLater, stationReplies, status } from "./station-fixture.ts";

function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function unb64url(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = fromBase64(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  if (!bytes) throw new Error("bad base64url");
  return bytes;
}

test("Bitwarden crypto: PBKDF2, Argon2id, HKDF-Expand, EncString type 2, and item cipher keys", () => {
  // Known-answer PBKDF2-SHA256 master key & hash (Bitwarden SDK test vector structure)
  const masterKey = deriveMasterKey("correct horse battery staple", "Alice@Example.COM ", {
    kdf: 0,
    kdfIterations: 5000,
  });
  assert.equal(masterKey.length, 32);
  // Email normalization is trim + lowercase
  const masterKeySame = deriveMasterKey("correct horse battery staple", "alice@example.com", {
    kdf: 0,
    kdfIterations: 5000,
  });
  assert.deepEqual(masterKey, masterKeySame);
  assert.throws(() => deriveMasterKey("pw", "a@b.c", { kdf: 0, kdfIterations: 100 }), /invalid PBKDF2/);
  assert.throws(() => deriveMasterKey("pw", "a@b.c", { kdf: 1, kdfIterations: 1, kdfMemory: 64, kdfParallelism: 1 }), /invalid Argon2id/);
  assert.throws(() => deriveMasterKey("pw", "a@b.c", { kdf: 1, kdfIterations: 2, kdfMemory: 1, kdfParallelism: 1 }), /invalid Argon2id/);

  const pwHash = deriveMasterPasswordHash(masterKey, "correct horse battery staple");
  assert.equal(fromBase64(pwHash)?.length, 32);

  // Argon2id master key derivation (both fallback and native hook)
  let nativeCalled = false;
  const argonKey = deriveMasterKey(
    "master-secret",
    "bob@example.com",
    { kdf: 1, kdfIterations: 2, kdfMemory: 16, kdfParallelism: 1 },
    (pw, salt, opts) => {
      nativeCalled = true;
      assert.equal(fromUtf8(pw), "master-secret");
      assert.equal(salt.length, 32);
      assert.equal(opts.memoryKiB, 16384);
      assert.equal(opts.iterations, 2);
      assert.equal(opts.parallelism, 1);
      assert.equal(opts.length, 32);
      return null; // fall through to @noble/hashes/argon2
    },
  );
  assert.equal(nativeCalled, true);
  assert.equal(argonKey.length, 32);

  // PBKDF2 through the host's native runner where it has one (off Hermes' interpreter), else @noble/hashes
  const pbkdf2Asks: { salt: string; iterations: number; length: number }[] = [];
  const nativePbkdf2 = (pw: Uint8Array, salt: Uint8Array, iterations: number, length: number) => {
    pbkdf2Asks.push({ salt: fromUtf8(salt), iterations, length });
    return pbkdf2(sha256, pw, salt, { c: iterations, dkLen: length });
  };
  const nativeMasterKey = deriveMasterKey("correct horse battery staple", "alice@example.com", { kdf: 0, kdfIterations: 5000 }, undefined, nativePbkdf2);
  assert.deepEqual(nativeMasterKey, masterKey);
  assert.deepEqual(pbkdf2Asks, [{ salt: "alice@example.com", iterations: 5000, length: 32 }]);
  // A host that cannot (null, or not 32 bytes) falls back to JS, with the same key
  assert.deepEqual(deriveMasterKey("correct horse battery staple", "alice@example.com", { kdf: 0, kdfIterations: 5000 }, undefined, () => null), masterKey);
  assert.deepEqual(deriveMasterKey("correct horse battery staple", "alice@example.com", { kdf: 0, kdfIterations: 5000 }, undefined, () => new Uint8Array(8)), masterKey);

  // Stretched master key (HKDF-Expand enc/mac)
  const stretched = stretchMasterKey(masterKey);
  assert.equal(stretched.encKey.length, 32);
  assert.equal(stretched.macKey.length, 32);
  assert.notDeepEqual(stretched.encKey, stretched.macKey);

  // Encrypt user key (64 bytes) under stretched master key, then decrypt
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 7 + 3) & 0xff;
  const iv1 = new Uint8Array(16).fill(0x11);
  const protectedUserKey = encryptEncString(rawUserKey, stretched, iv1);
  assert.ok(protectedUserKey.startsWith("2."));
  const decryptedUserKey = decryptUserKey(protectedUserKey, masterKey);
  assert.deepEqual(joinSymmetricKey(decryptedUserKey), rawUserKey);

  // Tampered MAC or ciphertext is rejected
  const parts = protectedUserKey.slice(2).split("|");
  const badMac = fromBase64(parts[2]!)!;
  badMac[0]! ^= 0xff;
  assert.throws(
    () => decryptEncStringBytes(`2.${parts[0]}|${parts[1]}|${base64(badMac)}`, stretched),
    /MAC verification failed/,
  );

  // Per-item cipher key (SDK 2023+): encrypted 64-byte key under userKey
  const rawItemKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawItemKey[i] = (i * 13 + 5) & 0xff;
  const itemKey = splitSymmetricKey(rawItemKey);
  const encItemKey = encryptEncString(rawItemKey, decryptedUserKey, new Uint8Array(16).fill(0x22));
  const decItemKey = decryptCipherKey(encItemKey, decryptedUserKey);
  assert.deepEqual(joinSymmetricKey(decItemKey), rawItemKey);

  // Decrypt field encrypted under per-item cipher key
  const encSecret = encryptEncString(utf8("ghp_itemKeyToken123"), itemKey, new Uint8Array(16).fill(0x33));
  assert.equal(decryptEncString(encSecret, decItemKey), "ghp_itemKeyToken123");

  // PIN wrap/unwrap round-trip + wrong PIN rejection
  const salt = new Uint8Array(16).fill(0x44);
  const ivPin = new Uint8Array(16).fill(0x55);
  const wrapped = wrapUserKeyWithPin(decryptedUserKey, "2468", salt, ivPin);
  assert.deepEqual(joinSymmetricKey(unwrapUserKeyWithPin(wrapped, "2468", salt)), rawUserKey);
  assert.throws(() => unwrapUserKeyWithPin(wrapped, "9999", salt), /MAC verification failed/);
  // The PIN wrap's PBKDF2 goes through the native runner too, and either way opens the other's
  pbkdf2Asks.length = 0;
  const wrappedNative = wrapUserKeyWithPin(decryptedUserKey, "2468", salt, ivPin, nativePbkdf2);
  assert.equal(wrappedNative, wrapped);
  assert.deepEqual(joinSymmetricKey(unwrapUserKeyWithPin(wrapped, "2468", salt, nativePbkdf2)), rawUserKey);
  assert.deepEqual(pbkdf2Asks.map((a) => a.iterations), [100_000, 100_000]);
});

test("Bitwarden URL normalization, personal-only sync decryption, and item matching", () => {
  assert.deepEqual(normalizeBitwardenUrls(""), {
    base: "https://vault.bitwarden.com",
    identity: "https://identity.bitwarden.com",
    api: "https://api.bitwarden.com",
  });
  assert.deepEqual(normalizeBitwardenUrls("https://vault.bitwarden.eu/"), {
    base: "https://vault.bitwarden.eu",
    identity: "https://identity.bitwarden.eu",
    api: "https://api.bitwarden.eu",
  });
  assert.deepEqual(normalizeBitwardenUrls("https://bw.internal.example/"), {
    base: "https://bw.internal.example",
    identity: "https://bw.internal.example/identity",
    api: "https://bw.internal.example/api",
  });
  assert.throws(() => normalizeBitwardenUrls("http://evil.example"), /https/);

  const rawUserKey = new Uint8Array(64).fill(0x2a);
  const userKey = splitSymmetricKey(rawUserKey);
  const enc = (s: string, k = userKey) => encryptEncString(utf8(s), k, new Uint8Array(16).fill(0x12));

  const itemKeyRaw = new Uint8Array(64).fill(0x7b);
  const itemKey = splitSymmetricKey(itemKeyRaw);
  const encItemKey = encryptEncString(itemKeyRaw, userKey, new Uint8Array(16).fill(0x13));

  const items = decryptSyncCiphers(
    [
      // Personal login with item-level cipher key
      {
        id: "c1",
        type: 1,
        organizationId: null,
        deletedDate: null,
        key: encItemKey,
        name: enc("GitHub Personal", itemKey),
        login: {
          username: enc("octocat", itemKey),
          password: enc("ghp_personal_secret", itemKey),
          uris: [{ uri: enc("https://api.github.com/user", itemKey) }],
        },
      },
      // Personal SSH key
      {
        id: "c2",
        type: 5,
        organizationId: null,
        deletedDate: null,
        name: enc("Deploy SSH Key"),
        sshKey: {
          privateKey: enc("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"),
          publicKey: enc("ssh-ed25519 AAAA..."),
        },
      },
      // Organization cipher: MUST be skipped
      {
        id: "c3",
        type: 1,
        organizationId: "org-123",
        deletedDate: null,
        name: enc("Company Shared Secret"),
        login: {
          username: enc("shared"),
          password: enc("org_secret"),
          uris: [],
        },
      },
      // Deleted cipher: MUST be skipped
      {
        id: "c4",
        type: 1,
        organizationId: null,
        deletedDate: "2026-11-01T00:00:00Z",
        name: enc("Deleted Token"),
        login: {
          password: enc("old_secret"),
          uris: [],
        },
      },
    ],
    userKey,
  );

  assert.equal(items.length, 2);
  assert.equal(items[0]!.id, "c1");
  assert.equal(items[0]!.name, "GitHub Personal");
  assert.equal(items[0]!.kind, "login");
  assert.equal(items[1]!.id, "c2");
  assert.equal(items[1]!.kind, "ssh_key");

  // Match by URI host
  const byHost = matchBitwardenItems(items, { uri: "https://github.com/org/repo", kind: "token" });
  assert.equal(byHost.length, 1);
  assert.equal(byHost[0]!.id, "c1");

  // Match by name + ssh_key kind
  const bySsh = matchBitwardenItems(items, { name: "Deploy SSH", kind: "ssh_key" });
  assert.equal(bySsh.length, 1);
  assert.equal(bySsh[0]!.id, "c2");

  // Organization item is never matched
  assert.equal(matchBitwardenItems(items, { name: "Company Shared" }).length, 0);
});

test("Password grant seal uses stillfail-password-seal/1 and opens with station X25519 key", () => {
  const stationPriv = new Uint8Array(32).fill(0x31);
  const stationPub = x25519.getPublicKey(stationPriv);
  const box = `x25519:${hex(stationPub)}`;
  const eph = new Uint8Array(32).fill(0x42);
  const ctx = passwordGrantContext("ws1", "req-1");
  const plain = utf8(JSON.stringify({ kind: "token", fields: { value: "bw-secret-99" } }));
  const sealed = sealPasswordSecret(box, plain, ctx, eph);

  // Open as station/src/passwords/crypto.ts does
  const raw = unb64url(sealed);
  const ephPub = raw.slice(0, 32);
  const body = raw.slice(32);
  const shared = x25519.getSharedSecret(stationPriv, ephPub);
  const salt = new Uint8Array(64);
  salt.set(ephPub, 0);
  salt.set(stationPub, 32);
  const key = hkdf(sha256, shared, salt, utf8(PASSWORD_SEAL_INFO), 32);
  const opened = chacha20poly1305(key, new Uint8Array(12), utf8(ctx)).decrypt(body);
  assert.deepEqual(JSON.parse(fromUtf8(opened)), { kind: "token", fields: { value: "bw-secret-99" } });

  // Wrong info (vault's seal info) must fail to open
  const vaultKey = hkdf(sha256, shared, salt, utf8("stillfail-vault-seal/1"), 32);
  assert.throws(() => chacha20poly1305(vaultKey, new Uint8Array(12), utf8(ctx)).decrypt(body));

  // Signature tag isolation
  const seed = new Uint8Array(32).fill(0x55);
  const pub = ed25519.getPublicKey(seed);
  const payload = { v: 1, ws: "ws1", request: "req-1", by: `ed25519:${hex(pub)}` };
  const sig = ed25519.sign(utf8(`${PASSWORD_TAG.grant}\0${canonical(payload)}`), seed);
  assert.equal(ed25519.verify(sig, utf8(`${PASSWORD_TAG.grant}\0${canonical(payload)}`), pub), true);
  assert.equal(ed25519.verify(sig, utf8(`stillfail-vault-grant/1\0${canonical(payload)}`), pub), false);
});

async function askCall(host: Awaited<ReturnType<typeof started>>["host"], core: Awaited<ReturnType<typeof started>>["core"], ui: number, id: number, name: string, params: unknown) {
  call(core, ui, id, name, params);
  await host.settle();
  const i = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === id && ("ok" in (m as object) || "error" in (m as object)));
  if (i < 0) throw new Error(`${name} not answered`);
  const [[, m]] = host.emitted.splice(i, 1);
  return m as { ok?: Record<string, unknown>; error?: { code: string; message: string } };
}

test("Fake Bitwarden server on TestClock: 2FA connect, timeout auto-lock, PIN lockout, biometric approval, denial, and web refusal", async () => {
  const email = "alice@example.com";
  const masterPassword = "super-secret-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const stretched = stretchMasterKey(masterKey);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 5 + 11) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretched, new Uint8Array(16).fill(0x01));

  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x02));
  const bwSyncPayload = {
    profile: { email, key: protectedKey },
    ciphers: [
      {
        id: "bw-gh-1",
        type: 1,
        organizationId: null,
        deletedDate: null,
        name: enc("GitHub Token"),
        login: {
          username: enc("alice"),
          password: enc("ghp_live_token_42"),
          uris: [{ uri: enc("https://api.github.com") }],
        },
      },
      {
        id: "bw-org-1",
        type: 1,
        organizationId: "org-99",
        deletedDate: null,
        name: enc("Org Secret"),
        login: { username: enc("org"), password: enc("org_pw"), uris: [] },
      },
    ],
  };

  // 1. Web host refusal (no appKeys / secureGet)
  {
    const { host, core } = await started(undefined, 0, undefined, ({ host: h }) => {
      h.appKeys = false;
    });
    const ui = core.connect();
    const res = await askCall(host, core, ui, 1, "password.connect", {
      workspace: "ws",
      serverUrl: "https://bw.test.local",
      email,
      masterPassword,
    });
    assert.equal(res.error?.code, "password_unavailable");
    assert.match(res.error?.message ?? "", /原生应用|native app/i);
    core.close();
  }

  // 2. Native host with fake Bitwarden server + fake station on TestClock
  const stationPriv = new Uint8Array(32).fill(0x61);
  const stationPub = x25519.getPublicKey(stationPriv);
  const postedGrants: Record<string, unknown>[] = [];
  const postedDenials: Record<string, unknown>[] = [];
  const secureStore = new Map<string, Uint8Array>();
  let biometricAsks = 0;

  const { host, core, push } = await started(
    { "GET /passwords/requests": { requests: [] } },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.sync(() => { biometricAsks += 1; });
    },
  );
  // Ensure device has a lock Signer
  const signer = await Effect.runPromise(Signer.make(host));

  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.test.local/identity/accounts/prelogin")) {
      return Promise.resolve(jsonResponse(200, { kdf: 0, kdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw.test.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (form.includes("grant_type=password")) {
        const authEmail = req.headers.find(([k]) => k.toLowerCase() === "auth-email")?.[1];
        assert.ok(authEmail && authEmail.length > 0, "Auth-Email header must be sent on password grant");
        if (!form.includes(encodeURIComponent(expectedHash))) {
          return Promise.resolve(jsonResponse(400, { error_description: "invalid username or password" }));
        }
        if (!form.includes("twoFactorToken=123456")) {
          return Promise.resolve(jsonResponse(400, { TwoFactorProviders: ["0"] }));
        }
        return Promise.resolve(jsonResponse(200, {
          access_token: "bw-access-1",
          refresh_token: "bw-refresh-1",
          expires_in: 3600,
          Key: protectedKey,
          Kdf: 0,
          KdfIterations: 5000,
        }));
      }
      if (form.includes("grant_type=client_credentials")) {
        return Promise.resolve(jsonResponse(200, {
          access_token: "bw-access-api",
          expires_in: 3600,
          Kdf: 0,
          KdfIterations: 5000,
        }));
      }
      if (form.includes("grant_type=refresh_token")) {
        return Promise.resolve(jsonResponse(200, { access_token: "bw-access-2", refresh_token: "bw-refresh-2", expires_in: 3600 }));
      }
    }
    if (req.url.startsWith("https://bw.test.local/api/sync")) {
      return Promise.resolve(jsonResponse(200, bwSyncPayload));
    }
    return undefined;
  });

  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/passwords/grants")) {
      postedGrants.push(JSON.parse(fromUtf8(req.body ?? new Uint8Array())));
      return { ok: true };
    }
    if (req.method === "POST" && req.url.endsWith("/passwords/denials")) {
      postedDenials.push(JSON.parse(fromUtf8(req.body ?? new Uint8Array())));
      return { ok: true };
    }
    return undefined;
  });

  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "passwords", workspace: "ws" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).connected, false);
  assert.equal(v(values, 1).available, true);

  // Connect step 1: triggers 2FA
  const step1 = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw.test.local",
    email,
    masterPassword,
    unlockMethod: "pin",
    pin: "4321",
    timeoutMinutes: 5,
  });
  assert.equal(step1.ok?.status, "twoFactor");

  // Connect step 2: completes with 2FA token
  const step2 = await askCall(host, core, ui, 3, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw.test.local",
    email,
    masterPassword,
    twoFactorToken: "123456",
    unlockMethod: "pin",
    pin: "4321",
    timeoutMinutes: 5,
  });
  assert.equal(step2.ok?.status, "connected");
  assert.equal(step2.ok?.itemCount, 1); // personal item only; org item skipped!

  // Verify master password is NEVER persisted in storage or secureStore
  for (const val of secureStore.values()) {
    assert.equal(fromUtf8(val).includes(masterPassword), false);
  }
  const storedCfg = await Effect.runPromise(host.storageGet("pw-bw-config"));
  assert.ok(storedCfg);
  assert.equal(fromUtf8(storedCfg).includes(masterPassword), false);

  // Push a pending password-request from the station (matching actual station `ask()` output)
  push("password-request", {
    id: "pw-req-1",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "GitHub Token",
    reason: "Push release",
    command: "gh release create",
    mode: "proxy",
    hosts: ["api.github.com"],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).requests.length, 1);
  assert.equal(v(values, 1).requests[0].matchedItem.name, "GitHub Token");

  // Approve: must ask for biometric presence even while unlocked!
  const beforeAsks = biometricAsks;
  const approved = await askCall(host, core, ui, 4, "password.approve", {
    workspace: "ws",
    request: "pw-req-1",
  });
  assert.equal(approved.ok?.matchedName, "GitHub Token");
  assert.equal(biometricAsks, beforeAsks + 1);
  assert.equal(postedGrants.length, 1);
  const grant = postedGrants[0]!;
  assert.equal((grant.sig as { key: string; alg: string; sig: string }).key, signer.id);
  assert.equal((grant.sig as { key: string; alg: string; sig: string }).alg, "Ed25519");
  assert.equal(grant.provider, "bitwarden");
  assert.equal(grant.matchedName, "GitHub Token");

  // Verify station can open the sealed secret under stillfail-password-seal/1
  const rawSeal = unb64url(grant.secret as string);
  const ephPub = rawSeal.slice(0, 32);
  const body = rawSeal.slice(32);
  const shared = x25519.getSharedSecret(stationPriv, ephPub);
  const salt = new Uint8Array(64);
  salt.set(ephPub, 0);
  salt.set(stationPub, 32);
  const sealKey = hkdf(sha256, shared, salt, utf8(PASSWORD_SEAL_INFO), 32);
  const opened = JSON.parse(fromUtf8(chacha20poly1305(sealKey, new Uint8Array(12), utf8(passwordGrantContext("ws", "pw-req-1"))).decrypt(body)));
  assert.deepEqual(opened, { kind: "login", name: "GitHub Token", provider: "bitwarden", fields: { username: "alice", password: "ghp_live_token_42" } });

  // Push a second request and deny it
  push("password-request", {
    id: "pw-req-2",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "GitHub Token",
    reason: "Test deny",
    command: "echo hi",
    mode: "env",
    hosts: [],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  const denied = await askCall(host, core, ui, 5, "password.deny", { workspace: "ws", request: "pw-req-2" });
  assert.equal(denied.ok?.status, "denied");
  assert.equal(postedDenials.length, 1);
  assert.equal((postedDenials[0]!.sig as { key: string; alg: string }).key, signer.id);
  assert.equal((postedDenials[0]!.sig as { key: string; alg: string }).alg, "Ed25519");

  // Advance TestClock past 5-minute unlock timeout -> auto-locks!
  await host.time.pass(5 * 60_000 + 100);
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).unlocked, false);
  assert.equal(v(values, 1).itemCount, 0);

  // PIN unlock: 5 wrong attempts triggers lockout and wipes PIN blob
  for (let attempt = 1; attempt <= 4; attempt++) {
    const wrong = await askCall(host, core, ui, 10 + attempt, "password.unlock", { workspace: "ws", pin: "0000" });
    assert.equal(wrong.error?.code, "password_pin_wrong");
  }
  const lockedOut = await askCall(host, core, ui, 15, "password.unlock", { workspace: "ws", pin: "0000" });
  assert.equal(lockedOut.error?.code, "password_pin_lockout");
  assert.equal(secureStore.has("pw-bw-user-key-pin"), false);

  // Master password still unlocks cleanly after PIN lockout
  const unlockedAgain = await askCall(host, core, ui, 16, "password.unlock", { workspace: "ws", masterPassword });
  assert.equal(unlockedAgain.ok?.unlocked, true);

  // Disconnect wipes all stored password-manager credentials and config without touching the device's lock signer
  const disc = await askCall(host, core, ui, 17, "password.disconnect", { workspace: "ws" });
  assert.equal(disc.ok?.connected, false);
  assert.equal(secureStore.has("pw-bw-creds"), false);
  assert.equal(secureStore.has("pw-bw-user-key"), false);
  assert.equal(secureStore.has("pw-bw-user-key-pin"), false);
  assert.equal(secureStore.has(Signer.KEY), true);

  // One-time typed approve works with NO password manager connected, asks presence once, and persists nothing
  const openGrant = (secretB64: string, reqId: string) => {
    const raw = unb64url(secretB64);
    const eph = raw.slice(0, 32);
    const ct = raw.slice(32);
    const sh = x25519.getSharedSecret(stationPriv, eph);
    const slt = new Uint8Array(64);
    slt.set(eph, 0);
    slt.set(stationPub, 32);
    const key = hkdf(sha256, sh, slt, utf8(PASSWORD_SEAL_INFO), 32);
    return JSON.parse(fromUtf8(chacha20poly1305(key, new Uint8Array(12), utf8(passwordGrantContext("ws", reqId))).decrypt(ct)));
  };
  const secureAskBefore = biometricAsks;
  const storeKeysBefore = [...secureStore.keys()];
  push("password-request", {
    id: "pw-req-typed",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "Stripe Key",
    uri: "https://api.stripe.com",
    kind: "token",
    reason: "One-time invoice check",
    command: "curl -sS https://api.stripe.com/v1/invoices",
    mode: "proxy",
    hosts: ["api.stripe.com"],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  const emptyTyped = await askCall(host, core, ui, 170, "password.approve", {
    workspace: "ws",
    request: "pw-req-typed",
    provider: "typed",
    value: "",
  });
  assert.equal(emptyTyped.error?.code, "password_invalid");
  assert.match(emptyTyped.error?.message ?? "", /请填入要使用的值|Enter the value to use/);
  const typedRes = await askCall(host, core, ui, 18, "password.approve", {
    workspace: "ws",
    request: "pw-req-typed",
    provider: "typed",
    value: "sk_live_one_time_999",
  });
  assert.equal(typedRes.ok?.provider, "typed");
  assert.equal(typedRes.ok?.matchedName, "Stripe Key");
  assert.equal(biometricAsks, secureAskBefore + 1, "typed approve must ask presence once");
  assert.deepEqual([...secureStore.keys()], storeKeysBefore, "typed approve must persist nothing");
  const typedGrant = postedGrants[postedGrants.length - 1]!;
  assert.equal(typedGrant.provider, "typed");
  assert.equal(typedGrant.matchedName, "Stripe Key");
  const typedPlain = openGrant(typedGrant.secret as string, "pw-req-typed");
  assert.equal(typedPlain.provider, "typed");
  assert.equal(typedPlain.fields.value, "sk_live_one_time_999");

  // 1Password supplied-secret approve also uses the same seal+sign+presence pipeline with no Bitwarden connected
  push("password-request", {
    id: "pw-req-1p",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "NPM Publish",
    uri: "https://registry.npmjs.org",
    kind: "token",
    reason: "Publish package",
    command: "npm publish",
    mode: "proxy",
    hosts: ["registry.npmjs.org"],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  const opRes = await askCall(host, core, ui, 19, "password.approve", {
    workspace: "ws",
    request: "pw-req-1p",
    provider: "1password",
    matchedName: "NPM Publish Token",
    value: "npm_1p_secret_abc",
  });
  assert.equal(opRes.ok?.provider, "1password");
  assert.equal(opRes.ok?.matchedName, "NPM Publish Token");
  assert.equal(biometricAsks, secureAskBefore + 2, "1password approve must ask presence once");
  const opGrant = postedGrants[postedGrants.length - 1]!;
  assert.equal(opGrant.provider, "1password");
  const opPlain = openGrant(opGrant.secret as string, "pw-req-1p");
  assert.equal(opPlain.provider, "1password");
  assert.equal(opPlain.fields.value, "npm_1p_secret_abc");
  core.close();
});

test("Cross-layer fixed vector matches Node PasswordKeeper byte-for-byte", async () => {
  // Exact same fixed-key / fixed-eph vector verified by Node `station/test/passwords.test.ts`
  // (and historical `git show 487d755fb9:pion/station-main/packages/station_passwords/src/passwords_test.pion`).
  const { signPasswordObject } = await import("../src/passwords/crypto.ts");
  const edSeed = new Uint8Array(32).fill(0x11);
  const boxPub = "x25519:0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20";
  const ephPriv = new Uint8Array(32).fill(0x33);
  const ws = "ws_vec";
  const request = "p_01J00000000000000000000001";
  const at = 1700000000;
  const exp = 1700000600;

  // Load a real Signer backed by our fixed 32x0x11 seed
  const fakeHost = {
    appKeys: true,
    storageGet: () => Effect.succeed(edSeed),
    storageSet: () => Effect.void,
    storageDelete: () => Effect.void,
  } as unknown as Parameters<typeof Signer.load>[0];
  const signer = await Effect.runPromise(Signer.load(fakeHost));
  assert.ok(signer);
  assert.equal(signer.id, "ed25519:d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737");

  const secretObj = {
    kind: "token" as const,
    name: "GitHub Deploy",
    provider: "bitwarden",
    fields: { value: "ghp_vector_secret_123" },
  };
  const sealed = sealPasswordSecret(boxPub, utf8(JSON.stringify(secretObj)), passwordGrantContext(ws, request), ephPriv);
  assert.equal(
    sealed,
    "ew1H2TQn-DERYHgcfHM_2J-IlwrvSQ2KoO4ZpMuKGxSv-6-5IUdEqOB7uoURe-Wb2EubcCG0L4vsSBLU0SLBwiCB1nsW27CRtdVTozXGAwOn0Mg9M0Cf2rR79RehaJRUtJ0KDstWIHtN_GwnH38GZfgAYcmwlnOBRxpdG5Zk2yGr0b366iiUDQNr_NJMniTbM0JppsByy0xG",
  );

  const grant = signPasswordObject(
    {
      v: 1 as const,
      ws,
      request,
      provider: "bitwarden",
      matchedName: "GitHub Deploy",
      mode: "proxy" as const,
      hosts: ["api.github.com"],
      scope: "once" as const,
      exp,
      secret: sealed,
      at,
    },
    PASSWORD_TAG.grant,
    signer,
  );
  assert.deepEqual(grant.sig, {
    key: "ed25519:d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
    alg: "Ed25519",
    sig: "064f8b2de2436be7b2572787b311784fe4b956ad19c019549c0d62611aff1eb9a70487b384f1b00c7d2dd47a973073e2b534aa5023509afc8b0425755da25c0d",
  });

  const deny = signPasswordObject({ v: 1 as const, ws, request, at }, PASSWORD_TAG.deny, signer);
  assert.deepEqual(deny.sig, {
    key: "ed25519:d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737",
    alg: "Ed25519",
    sig: "e7d4038f880ab594f6be4d972cb603b1d9331bf97a1a2c8ef10c9ea9d2edc72def15a8db6ee432e16af94adadda3cf886dcf6267b655ff9d435a647ae768d80f",
  });
});

test("Bitwarden plugin enable toggle: default off, returns disabled on card, and clears unlocked memory when turned off", async () => {
  const secureStore = new Map<string, Uint8Array>();
  const { host, core } = await started(
    { "GET /passwords/requests": { requests: [] } },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );
  const ui = core.connect();
  const initial = await askCall(host, core, ui, 1, "password.state", { workspace: "ws" });
  assert.equal((initial.ok as { enabled: boolean }).enabled, false);
  assert.equal((initial.ok as { connected: boolean }).connected, false);

  const turnedOn = await askCall(host, core, ui, 2, "password.setEnabled", { workspace: "ws", enabled: true });
  assert.equal((turnedOn.ok as { enabled: boolean }).enabled, true);

  const turnedOff = await askCall(host, core, ui, 3, "password.setEnabled", { workspace: "ws", enabled: false });
  assert.equal((turnedOff.ok as { enabled: boolean }).enabled, false);
  assert.equal((turnedOff.ok as { unlocked: boolean }).unlocked, false);

  // P1-1 regression: failed password.connect must never leak masterPassword/clientSecret/pin into `doing` topic
  const doingValues = new Map();
  subscribe(core, ui, 90, { topic: "doing" });
  await host.settle();
  const prevFetch = host.fetch;
  host.fetch = () => Effect.succeed({ status: 500, headers: [], body: utf8("{}") });
  await askCall(host, core, ui, 91, "password.setEnabled", { workspace: "ws", enabled: true });
  const failRes = await askCall(host, core, ui, 92, "password.connect", {
    workspace: "ws",
    serverUrl: "https://vault.example.test",
    authMode: "password",
    email: "lin@example.com",
    masterPassword: "HUNTER2-SECRET-MASTER",
    pin: "9876",
    clientSecret: "CLI-SECRET-XYZ",
  });
  assert.ok(failRes.error);
  await host.settle();
  apply(host, doingValues);
  const doingSnap = JSON.stringify(v(doingValues, 90) ?? {});
  assert.ok(doingSnap.includes("password.connect"), "doing topic must still track password.connect");
  assert.ok(!doingSnap.includes("HUNTER2-SECRET-MASTER"), "doing topic must not leak masterPassword");
  assert.ok(!doingSnap.includes("CLI-SECRET-XYZ"), "doing topic must not leak clientSecret");
  assert.ok(!doingSnap.includes("9876"), "doing topic must not leak pin");
  host.fetch = prevFetch;

  core.close();
});

test("A device off the lock (no signer: a new install, or the other channel's app) is told to be approved before anyone is asked", async () => {
  const secureStore = new Map<string, Uint8Array>();
  const posted: string[] = [];
  let asks = 0;
  const { host, core, push } = await started(
    { "GET /passwords/requests": { requests: [] } },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.sync(() => { asks += 1; });
    },
  );
  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.includes("/passwords/")) {
      posted.push(req.url);
      return { ok: true };
    }
    return undefined;
  });
  const ui = core.connect();
  push("password-request", {
    id: "pw-req-nosigner",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "Gemini API key",
    uri: "https://aistudio.google.com",
    kind: "token",
    reason: "Set a Worker secret",
    command: "wrangler secret put GOOGLE_GENERATIVE_AI_API_KEY",
    mode: "env",
    hosts: [],
    box: `x25519:${hex(x25519.getPublicKey(new Uint8Array(32).fill(0x62)))}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  assert.equal(secureStore.has(Signer.KEY), false);

  const approved = await askCall(host, core, ui, 1, "password.approve", {
    workspace: "ws",
    request: "pw-req-nosigner",
    provider: "typed",
    value: "AIza-typed",
  });
  assert.equal(approved.error?.code, "password_no_signer");
  // Outside safe mode the way in is the person's own approval (发送批准请求), never Settings › Security mode.
  assert.match(approved.error?.message ?? "", /发送批准请求|send an approval request/);
  assert.doesNotMatch(approved.error?.message ?? "", /安全模式|Security mode/);
  assert.equal(asks, 0, "nobody is asked for a grant this device cannot sign");

  const denied = await askCall(host, core, ui, 2, "password.deny", { workspace: "ws", request: "pw-req-nosigner" });
  assert.equal(denied.error?.code, "password_no_signer");
  assert.match(denied.error?.message ?? "", /发送批准请求|send an approval request/);
  assert.deepEqual(posted, []);
  assert.equal(secureStore.has(Signer.KEY), false, "a signer is never made here: only approval puts the device on the lock");
  core.close();
});

test("Bitwarden folder filter, core-API 404 endpoint diagnostics, and concurrent lock during sync", async () => {
  const email = "alice@example.com";
  const masterPassword = "super-secret-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const stretched = stretchMasterKey(masterKey);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 9 + 5) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretched, new Uint8Array(16).fill(0x21));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x22));

  // Pure unit checks for decryptSyncFolders + filterItemsByFolder
  const folders = decryptSyncFolders(
    [
      { id: "f-sf", name: enc("still.fail") },
      { id: "f-personal", name: enc("Personal") },
    ],
    userKey,
  );
  assert.deepEqual(folders, [
    { id: "f-sf", name: "still.fail" },
    { id: "f-personal", name: "Personal" },
  ]);
  const ciphers = decryptSyncCiphers(
    [
      {
        id: "c-in",
        type: 1,
        folderId: "f-sf",
        organizationId: null,
        deletedDate: null,
        name: enc("Agent GitHub"),
        login: { username: enc("bot"), password: enc("ghp_agent_1"), uris: [{ uri: enc("https://api.github.com") }] },
      },
      {
        id: "c-out",
        type: 1,
        folderId: "f-personal",
        organizationId: null,
        deletedDate: null,
        name: enc("Personal Bank"),
        login: { username: enc("alice"), password: enc("bank_pw"), uris: [{ uri: enc("https://bank.example") }] },
      },
      {
        id: "c-root",
        type: 1,
        folderId: null,
        organizationId: null,
        deletedDate: null,
        name: enc("Unfiled Token"),
        login: { username: enc("alice"), password: enc("unfiled_pw"), uris: [{ uri: enc("https://api.github.com") }] },
      },
    ],
    userKey,
  );
  assert.equal(filterItemsByFolder(ciphers, folders, "").length, 3);
  assert.deepEqual(filterItemsByFolder(ciphers, folders, "STILL.FAIL").map((x) => x.id), ["c-in"]);
  assert.deepEqual(filterItemsByFolder(ciphers, folders, "missing-folder"), []);

  // End-to-end: self-hosted core-API-only server + folder filtering + 404 endpoint errors + concurrent lock
  const secureStore = new Map<string, Uint8Array>();
  let fail404On: "none" | "prelogin" | "token" | "refresh" | "sync" = "none";
  let delaySync = false;
  const calledPaths: string[] = [];

  const stationPriv = new Uint8Array(32).fill(0x61);
  const stationPub = x25519.getPublicKey(stationPriv);
  const reqId = "pw_folder_req_1";
  const pendingReq = {
    id: reqId,
    ws: "ws",
    session: "chat:c-1",
    chat: "CHAT/1",
    query: "Personal Bank",
    uri: "https://bank.example",
    kind: "login",
    reason: "test folder isolation",
    mode: "env",
    hosts: [],
    box: `x25519:${hex(stationPub)}`,
    status: "pending",
    at: 1700000000,
    uses: [],
  };

  const { host, core, push } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );
  const delayed = { resolve: null as (() => void) | null };
  let fail503OnRefresh = false;
  stationLater(host, (req) => {
    if (!req.url.startsWith("https://selfhosted.test/")) return undefined;
    const u = new URL(req.url);
    calledPaths.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/identity/accounts/prelogin") {
      if (fail404On === "prelogin") return Promise.resolve(jsonResponse(404, {}));
      return Promise.resolve(jsonResponse(200, { kdf: 0, kdfIterations: 5000 }));
    }
    if (u.pathname === "/identity/connect/token") {
      const bodyStr = req.body ? fromUtf8(req.body) : "";
      const isRefresh = bodyStr.includes("grant_type=refresh_token");
      if (fail404On === "token" && !isRefresh) return Promise.resolve(jsonResponse(404, {}));
      if (fail404On === "refresh" && isRefresh) return Promise.resolve(jsonResponse(404, {}));
      if (fail503OnRefresh && isRefresh) return Promise.resolve(jsonResponse(503, {}));
      return Promise.resolve(jsonResponse(200, {
        access_token: isRefresh ? "tok-refreshed" : "tok-1",
        refresh_token: "ref-1",
        expires_in: 60,
        Key: protectedKey,
      }));
    }
    if (u.pathname === "/api/sync") {
      if (fail404On === "sync") return Promise.resolve(jsonResponse(404, {}));
      const reply = jsonResponse(200, {
        profile: { email, key: protectedKey },
        folders: [
          { id: "f-sf", name: enc("still.fail") },
          { id: "f-personal", name: enc("Personal") },
        ],
        ciphers: [
          {
            id: "c-in",
            type: 1,
            folderId: "f-sf",
            organizationId: null,
            deletedDate: null,
            name: enc("Agent GitHub"),
            login: { username: enc("bot"), password: enc("ghp_agent_1"), uris: [{ uri: enc("https://api.github.com") }] },
          },
          {
            id: "c-out",
            type: 1,
            folderId: "f-personal",
            organizationId: null,
            deletedDate: null,
            name: enc("Personal Bank"),
            login: { username: enc("alice"), password: enc("bank_pw"), uris: [{ uri: enc("https://bank.example") }] },
          },
        ],
      });
      if (delaySync) {
        return new Promise((resolve) => {
          delayed.resolve = () => resolve(reply);
        });
      }
      return Promise.resolve(reply);
    }
    return Promise.resolve(jsonResponse(404, {}));
  });

  const ui = core.connect();
  subscribe(core, ui, 100, { topic: "passwords", workspace: "ws" });
  await host.settle();
  await askCall(host, core, ui, 1, "password.setEnabled", { workspace: "ws", enabled: true });

  // 404 on prelogin names POST /identity/accounts/prelogin
  fail404On = "prelogin";
  const r404Pre = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://selfhosted.test",
    email,
    masterPassword,
  });
  assert.equal(r404Pre.error?.code, "password_endpoint");
  assert.match(r404Pre.error?.message ?? "", /POST https:\/\/selfhosted\.test\/identity\/accounts\/prelogin \(HTTP 404\)/);

  // 404 on token names POST /identity/connect/token
  fail404On = "token";
  const r404Tok = await askCall(host, core, ui, 3, "password.connect", {
    workspace: "ws",
    serverUrl: "https://selfhosted.test",
    email,
    masterPassword,
  });
  assert.equal(r404Tok.error?.code, "password_endpoint");
  assert.match(r404Tok.error?.message ?? "", /POST https:\/\/selfhosted\.test\/identity\/connect\/token \(HTTP 404\)/);

  // 404 on sync names GET /api/sync
  fail404On = "sync";
  const r404Sync = await askCall(host, core, ui, 4, "password.connect", {
    workspace: "ws",
    serverUrl: "https://selfhosted.test",
    email,
    masterPassword,
  });
  assert.equal(r404Sync.error?.code, "password_endpoint");
  assert.match(r404Sync.error?.message ?? "", /GET https:\/\/selfhosted\.test\/api\/sync \(HTTP 404\)/);

  // Normal connect with core API only
  fail404On = "none";
  calledPaths.length = 0;
  const conn = await askCall(host, core, ui, 5, "password.connect", {
    workspace: "ws",
    serverUrl: "https://selfhosted.test",
    email,
    masterPassword,
  });
  assert.equal(conn.ok?.status, "connected");
  assert.equal(conn.ok?.itemCount, 2);
  assert.deepEqual(calledPaths, [
    "POST /identity/accounts/prelogin",
    "POST /identity/connect/token",
    "GET /api/sync",
  ]);

  // Set folder filter to `still.fail` -> only 1 item visible; Personal Bank cannot match or be approved by itemId
  const setFolder = await askCall(host, core, ui, 6, "password.setSettings", {
    workspace: "ws",
    folderName: "still.fail",
  });
  assert.equal(setFolder.ok?.folderName, "still.fail");
  assert.equal(setFolder.ok?.itemCount, 1);
  assert.deepEqual(setFolder.ok?.folders, ["Personal", "still.fail"]);

  push("password-request", pendingReq);
  await host.settle();

  const approveOutOfFolder = await askCall(host, core, ui, 7, "password.approve", {
    workspace: "ws",
    request: reqId,
    itemId: "c-out",
  });
  assert.equal(approveOutOfFolder.error?.code, "password_outside_folder");
  const stateOutside = await askCall(host, core, ui, 70, "password.state", { workspace: "ws" });
  const reqOutside = (stateOutside.ok?.requests as Array<{ id: string; answer: string }>).find((r) => r.id === reqId);
  assert.equal(reqOutside?.answer, "outsideFolder");

  // Configured folder missing -> explicit folderMissing answer & password_folder_missing error
  await askCall(host, core, ui, 71, "password.setSettings", { workspace: "ws", folderName: "RenamedFolder" });
  const stateMissing = await askCall(host, core, ui, 72, "password.state", { workspace: "ws" });
  const reqMissing = (stateMissing.ok?.requests as Array<{ id: string; answer: string }>).find((r) => r.id === reqId);
  assert.equal(reqMissing?.answer, "folderMissing");
  const approveMissingFolder = await askCall(host, core, ui, 73, "password.approve", {
    workspace: "ws",
    request: reqId,
  });
  assert.equal(approveMissingFolder.error?.code, "password_folder_missing");
  await askCall(host, core, ui, 74, "password.setSettings", { workspace: "ws", folderName: "still.fail" });

  // 404 on refresh_token reports endpointNotFound instead of generic session expired;
  // 503 on refresh_token reports transient password_network instead of session expired
  await host.advance(70_000);
  fail404On = "refresh";
  const r404Ref = await askCall(host, core, ui, 8, "password.sync", { workspace: "ws" });
  assert.equal(r404Ref.error?.code, "password_endpoint");
  assert.match(r404Ref.error?.message ?? "", /POST https:\/\/selfhosted\.test\/identity\/connect\/token \(HTTP 404\)/);

  fail404On = "none";
  fail503OnRefresh = true;
  const r503Ref = await askCall(host, core, ui, 80, "password.sync", { workspace: "ws" });
  assert.equal(r503Ref.error?.code, "password_network");
  fail503OnRefresh = false;

  // Concurrent setSettings (re-arming lock timer) while password.sync is in-flight queues behind sync
  // on the serialized state turn and must NOT fail sync with password_locked
  delaySync = true;
  call(core, ui, 81, "password.sync", { workspace: "ws" });
  await host.settle();
  call(core, ui, 82, "password.setSettings", { workspace: "ws", timeoutMinutes: 10 });
  await host.settle();
  delayed.resolve?.();
  await host.settle();
  const syncIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 81 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(syncIdx >= 0, "in-flight password.sync should have replied");
  const syncReply = host.emitted.splice(syncIdx, 1)[0]![1] as { ok?: { itemCount?: number }; error?: unknown };
  assert.equal(syncReply.error, undefined);
  assert.equal(syncReply.ok?.itemCount, 1);
  const setIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 82 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(setIdx >= 0, "queued password.setSettings should have replied");
  const setReply = host.emitted.splice(setIdx, 1)[0]![1] as { ok?: { timeoutMinutes?: number }; error?: unknown };
  assert.equal(setReply.error, undefined);
  assert.equal(setReply.ok?.timeoutMinutes, 10);
  delaySync = false;

  // Concurrent lock while unlock sync is in-flight must discard stale unlock result (Opus P2)
  fail404On = "none";
  await askCall(host, core, ui, 9, "password.lock", { workspace: "ws" });
  delaySync = true;
  call(core, ui, 10, "password.unlock", { workspace: "ws", masterPassword });
  await host.settle();
  const lockMidSync = await askCall(host, core, ui, 11, "password.lock", { workspace: "ws" });
  assert.equal(lockMidSync.ok?.unlocked, false);
  delayed.resolve?.();
  await host.settle();
  const stateAfterRace = await askCall(host, core, ui, 12, "password.state", { workspace: "ws" });
  assert.equal(stateAfterRace.ok?.unlocked, false);
  assert.equal(stateAfterRace.ok?.itemCount, 0);

  core.close();
});

test("Bitwarden sign-in: a server that says only {error} is told as it says", async () => {
  const urls = normalizeBitwardenUrls("https://bw.example.com");
  const host = {
    fetch: () => Effect.succeed(jsonResponse(401, { error: "Invalid credentials" })),
  } as unknown as Parameters<typeof loginPassword>[0];
  const got = await Effect.runPromise(Effect.flip(loginPassword(host, urls, { email: "a@b.c", masterPasswordHash: "x", deviceId: "d", deviceName: "n" })));
  assert.match(got.message, /Invalid credentials/);
});

test("TOTP codes: RFC 6238 vectors, otpauth URIs, and what is not read", () => {
  // RFC 6238 Appendix B (SHA1 seed "12345678901234567890", 8 digits)
  const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(totpCode(`otpauth://totp/x?secret=${seed}&digits=8`, 59), "94287082");
  assert.equal(totpCode(`otpauth://totp/x?secret=${seed}&digits=8`, 1111111109), "07081804");
  assert.equal(totpCode(`otpauth://totp/x?secret=${seed}&digits=8`, 20000000000), "65353130");
  // SHA256 seed (32 bytes) and SHA512 seed (64 bytes) from the same appendix
  const s256 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA";
  assert.equal(totpCode(`otpauth://totp/x?secret=${s256}&digits=8&algorithm=SHA256`, 59), "46119246");
  const s512 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA";
  assert.equal(totpCode(`otpauth://totp/x?secret=${s512}&digits=8&algorithm=SHA512`, 59), "90693936");
  // A bare base32 secret: 6 digits, 30 s, SHA1 (lower case and spaces as people paste them)
  assert.equal(totpCode(seed.toLowerCase().replace(/(.{4})/g, "$1 "), 59), "287082");
  assert.equal(totpCode("steam://ABCDEF", 59), null);
  assert.equal(totpCode("otpauth://hotp/x?secret=GEZDGNBV", 59), null);
  assert.equal(totpCode("not base32!", 59), null);
  assert.equal(totpCode("", 59), null);
  // a broken escape or an impossible base32: no code, never a throw
  assert.equal(totpCode("otpauth://totp/x?secret=GEZDGNBV&issuer=%E0%A4%A", 59), null);
  assert.equal(base32Bytes("GEZDG=NBV"), null);
  assert.equal(base32Bytes("A"), null);
  assert.equal(base32Bytes("ABC"), null);
  assert.equal(base32Bytes("ABCDEF"), null);
  assert.deepEqual(base32Bytes("GE======"), new Uint8Array([0x31]));
  assert.equal(base32Bytes("GE====="), null);
  assert.equal(base32Bytes("GF======"), null);
  assert.equal(base32Bytes("GF"), null);
});

test("Bitwarden URI match detection for a site's sign-in card: canonical ASCII origin, Base domain (0) and Host (1) only, blacklist, non-0/1 skipped", () => {
  const r = (uri: string, match: 0 | 1) => ({ uri, match });
  // Base domain (0): registrable domain, private suffixes included
  assert.equal(ruleMayFill(r("https://example.com/login", 0), "https://accounts.example.com"), true);
  assert.equal(ruleMayFill(r("example.co.uk", 0), "https://login.example.co.uk"), true);
  assert.equal(ruleMayFill(r("https://other.co.uk", 0), "https://example.co.uk"), false);
  assert.equal(ruleMayFill(r("https://example.com.evil.test", 0), "https://example.com"), false);
  assert.equal(ruleMayFill(r("https://alice.github.io", 0), "https://mallory.github.io"), false);
  assert.equal(ruleMayFill(r("https://alice.github.io/app", 0), "https://alice.github.io"), true);
  assert.equal(ruleMayFill(r("http://localhost:3000", 0), "http://localhost"), true);
  assert.equal(ruleMayFill(r("http://127.0.0.1:8080/login", 1), "http://127.0.0.1:8080"), true);
  assert.equal(ruleMayFill(r("https://EXAMPLE.com./", 0), "https://example.com"), true);
  // Bitwarden DomainMatchBlacklist: only target host is checked (script.google.com target is excluded even against itself; google.com target is not)
  assert.equal(ruleMayFill(r("https://google.com/login", 0), "https://script.google.com"), false);
  assert.equal(ruleMayFill(r("https://accounts.google.com", 0), "https://script.google.com"), false);
  assert.equal(ruleMayFill(r("https://script.google.com/home", 0), "https://script.google.com"), false);
  assert.equal(ruleMayFill(r("https://script.google.com/home", 0), "https://google.com"), true);
  assert.equal(ruleMayFill(r("https://script.google.com/home", 1), "https://script.google.com"), true);
  // Host (1): exact host (and port when present), never a subdomain of site
  assert.equal(ruleMayFill(r("https://example.com/login", 1), "https://example.com"), true);
  assert.equal(ruleMayFill(r("https://sub.example.com/login", 1), "https://example.com"), false);
  assert.equal(ruleMayFill(r("https://www.example.com/login", 1), "https://example.com"), false);
  assert.equal(ruleMayFill(r("https://www.example.com/login", 1), "https://www.example.com"), true);
  assert.equal(ruleMayFill(r("https://example.com:8443/login", 1), "https://example.com"), false);
  assert.equal(ruleMayFill(r("https://example.com:8443/login", 1), "https://example.com:8443"), true);
  // Scheme-less Host items prefix http:// and keep explicit :443 so loopback port 80 does not match
  assert.equal(ruleMayFill(r("localhost:443", 1), "http://localhost"), false);
  assert.equal(ruleMayFill(r("localhost:443", 1), "http://localhost:443"), true);
  assert.equal(ruleMayFill(r("https://example.com", 1), "https://accounts.example.com"), false);
  assert.equal(ruleMayFill(r("https://example.com.evil.test/", 1), "https://example.com"), false);
  // Non-canonical targets are rejected (bare host, uppercase, default port, path, Unicode, percent-encoding, IPv6)
  for (const badTarget of [
    "example.com",
    "https://Example.com",
    "https://example.com:443",
    "http://example.com",
    "http://example.com:8080",
    "http://example.com:80",
    "https://example.com/",
    "https://münchen.de",
    "https://ex%61mple.com",
    "http://[::1]:8080",
  ]) {
    assert.equal(ruleMayFill(r("https://example.com/login", 0), badTarget), false, `reject ${badTarget}`);
  }
  // Query/fragment `@` never shifts the host
  assert.equal(ruleMayFill(r("https://bank.example?u=a@evil.example", 0), "https://evil.example"), false);
  assert.equal(ruleMayFill(r("https://bank.example#u=a@evil.example", 0), "https://evil.example"), false);
  assert.equal(ruleMayFill(r("https://bank.example?u=a@evil.example", 1), "https://bank.example"), true);
  // Non-web schemes rejected
  assert.equal(ruleMayFill(r("androidapp://com.example", 0), "https://example.com"), false);
  // matchSiteUri: skips Starts with (2), Exact (3), Regex (4), Never (5), returns only the matched URI rule
  assert.equal(matchSiteUri("https://example.com", [{ uri: "https://example.com/login", match: 2 }], 0), null);
  assert.equal(matchSiteUri("https://example.com", [{ uri: "https://example.com/login", match: 3 }], 0), null);
  assert.equal(matchSiteUri("https://example.com", [{ uri: String.raw`^https://example\.com/`, match: 4 }], 0), null);
  assert.equal(matchSiteUri("https://example.com", [{ uri: "https://example.com", match: 5 }], 0), null);
  assert.equal(matchSiteUri("https://example.com", [{ uri: "https://example.com", match: null }], 3), null);
  assert.deepEqual(
    matchSiteUri("https://example.com", [{ uri: "https://other.test", match: 0 }, { uri: "https://example.com/login", match: null }], 1),
    { uri: "https://example.com/login", match: 1 },
  );
});

test("Hermes URL polyfill matches Node URL on userinfo, @ in query/fragment, IPv6, and explicit default ports", () => {
  const cases = [
    "https://bank.example?u=a@evil.example",
    "https://bank.example#a@evil.example",
    "https://bank.example:8443?u=a@evil.example",
    "https://bank.example:8443#a@evil.example",
    "https://user:pass@bank.example/login?next=a@evil.example#b@evil.example",
    "https://user@bank.example:443/login",
    "http://user:pass@bank.example:80/login",
    "http://bank.example:443/login",
    "https://bank.example:80/login",
    "https://[2001:db8::1]:443/path?x=@evil.example",
    "https://[::1]:8443/path#x=@evil.example",
    "http://[::1]:80/",
    "https://bank.example/a@evil.example",
  ];
  for (const raw of cases) {
    const std = new URL(raw);
    const poly = new HermesURL(raw);
    assert.equal(poly.protocol, std.protocol, `protocol for ${raw}`);
    assert.equal(poly.hostname, std.hostname, `hostname for ${raw}`);
    assert.equal(poly.port, std.port, `port for ${raw}`);
    assert.equal(poly.host, std.host, `host for ${raw}`);
    assert.equal(poly.pathname, std.pathname, `pathname for ${raw}`);
    assert.equal(poly.search, std.search, `search for ${raw}`);
    assert.equal(poly.hash, std.hash, `hash for ${raw}`);
  }
  assert.equal(new HermesURL("https://bank.example?u=a@evil.example").hostname, "bank.example");
  assert.equal(HermesURL.canParse("https://bank.example:notaport"), false);
});

test("Bitwarden custom fields: strict type filter (#8), name control-char folding (#7), and mode-aware disclosure (#1/#2/#4)", async () => {
  const userKey = { encKey: new Uint8Array(32).fill(0x11), macKey: new Uint8Array(32).fill(0x22) };
  const enc = (plain: string) => encryptEncString(utf8(plain), userKey, new Uint8Array(16).fill(0x02));
  const ciphers = [
    {
      id: "bw-ssh-1",
      type: 5,
      name: await enc("Prod Bastion"),
      sshKey: { privateKey: await enc("-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----") },
      fields: [
        { name: await enc("Host\r\nInjected"), value: await enc("bastion.example.com"), type: 0 },
        { name: await enc("OTP Seed"), value: await enc("JBSWY3DPEHPK3PXP"), type: 1 },
        { name: await enc("Short PIN"), value: await enc("123"), type: 1 },
        { name: await enc("Use Agent"), value: await enc("true"), type: 2 },
        { name: await enc("Linked Field"), value: await enc("100"), type: 3 },
        { name: await enc("Unknown Type"), value: await enc("secret-unknown"), type: 99 },
        { name: await enc("String Type"), value: await enc("secret-str-type"), type: "0" },
        { name: await enc("Missing Type"), value: await enc("secret-missing-type") },
      ],
    },
  ];
  const items = await decryptSyncCiphers(ciphers as any, userKey);
  assert.equal(items.length, 1);
  // #8: only numeric types 0, 1, 2 kept; #7: CR/LF in field name folded to single space
  assert.deepEqual(items[0]!.fields, [
    { name: "Host Injected", value: "bastion.example.com", hidden: false },
    { name: "OTP Seed", value: "JBSWY3DPEHPK3PXP", hidden: true },
    { name: "Short PIN", value: "123", hidden: true },
    { name: "Use Agent", value: "true", hidden: false },
  ]);

  // #1, #2, #4: disclosure reflects exactly what goes to notice vs command env per mode
  assert.deepEqual(customFieldDisclosure(items[0]!.fields, "env"), {
    noticeFields: ["Host Injected", "Use Agent"],
    envFields: ["Host Injected", "OTP Seed", "Use Agent"],
  });
  for (const restricted of ["proxy", "ssh", "file"] as const) {
    assert.deepEqual(customFieldDisclosure(items[0]!.fields, restricted), {
      noticeFields: ["Host Injected", "Use Agent"],
      envFields: ["Host Injected", "Use Agent"],
    });
  }
});

test("Bitwarden custom-field host matching (#6): scheme/user isolation, no outranking real URI, single score per item, skip hidden", () => {
  const mk = (partial: Partial<BitwardenItem> & { id: string; name: string }): BitwardenItem => ({
    cipherType: 1,
    kind: "login",
    uris: [],
    uriRules: [],
    fields: [],
    ...partial,
  });

  // 1. Multiple weak subdomain hits in custom fields on one item NEVER outrank a real URI match on another item
  const realUri = mk({ id: "real-uri", name: "App Login", uris: ["https://api.prod.example.com"] });
  const noisyFields = mk({
    id: "noisy-fields",
    name: "Recovery Item",
    fields: [
      { name: "Recovery 1", value: "a@a.prod.example.com", hidden: false },
      { name: "Recovery 2", value: "b@b.prod.example.com", hidden: false },
      { name: "Recovery 3", value: "c@c.prod.example.com", hidden: false },
      { name: "Recovery 4", value: "d@d.prod.example.com", hidden: false },
      { name: "Recovery 5", value: "api.prod.example.com", hidden: false },
    ],
  });
  const ranked = matchBitwardenItems([noisyFields, realUri], { uri: "https://api.prod.example.com" });
  assert.equal(ranked[0]?.id, "real-uri");

  // 2. HTTPS login does NOT match an SSH URI for the same host under another user
  const httpsLogin = mk({
    id: "https-login",
    name: "Web Portal",
    uris: ["https://prod.example.com"],
    fields: [{ name: "Server", value: "prod.example.com", hidden: false }],
  });
  assert.deepEqual(matchBitwardenItems([httpsLogin], { uri: "ssh://root@prod.example.com" }), []);

  // 3. Item WITH URIs: custom-field host only matches when query names same scheme and user
  const withUri = mk({
    id: "with-uri",
    name: "Hybrid Entry",
    uris: ["https://other.example.com"],
    fields: [{ name: "Bastion", value: "ssh://deploy@prod.example.com", hidden: false }],
  });
  assert.equal(matchBitwardenItems([withUri], { uri: "ssh://deploy@prod.example.com" })[0]?.id, "with-uri");
  assert.deepEqual(matchBitwardenItems([withUri], { uri: "ssh://root@prod.example.com" }), []);
  assert.deepEqual(matchBitwardenItems([withUri], { uri: "https://prod.example.com" }), []);

  // 4. Item with NO URIs (e.g. Bitwarden SSH key item): matches ssh://user@host and bare host, skips hidden fields
  const sshKey = mk({
    id: "ssh-key",
    name: "Deploy Key",
    cipherType: 5,
    kind: "ssh_key",
    fields: [
      { name: "Host", value: "deploy@prod.example.com", hidden: false },
      { name: "Hidden Host", value: "secret.example.com", hidden: true },
    ],
  });
  assert.equal(matchBitwardenItems([sshKey], { uri: "ssh://deploy@prod.example.com", kind: "ssh_key" })[0]?.id, "ssh-key");
  assert.deepEqual(matchBitwardenItems([sshKey], { uri: "ssh://other@prod.example.com", kind: "ssh_key" }), []);
  assert.deepEqual(matchBitwardenItems([sshKey], { uri: "https://prod.example.com" }), []);
  assert.deepEqual(matchBitwardenItems([sshKey], { uri: "ssh://secret.example.com", kind: "ssh_key" }), []);
});

test("Bitwarden answers a site's sign-in card: choices without secrets, single matched rule, org policy, Farview refusal", async () => {
  const email = "carol@example.com";
  const masterPassword = "carol-master";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 7 + 3) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(masterKey), new Uint8Array(16).fill(0x01));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x02));
  const totpSeed = "JBSWY3DPEHPK3PXP";
  let syncPolicies: Record<string, unknown>[] = [];
  let extraCiphers: Record<string, unknown>[] = [];
  const makeSync = () => ({
    profile: { email, key: protectedKey },
    policies: syncPolicies,
    ciphers: [
      {
        id: "ex-1",
        type: 1,
        organizationId: null,
        deletedDate: null,
        name: enc("Example work"),
        login: {
          username: enc("carol@work"),
          password: enc("pw-work"),
          totp: enc(totpSeed),
          uris: [
            { uri: enc("https://internal.corp.test/admin") },
            { uri: enc("https://example.com/login") },
          ],
        },
      },
      { id: "ex-2", type: 1, organizationId: null, deletedDate: null, name: enc("Example home"), login: { username: enc("carol@home"), password: enc("pw-home"), uris: [{ uri: enc("https://www.example.com") }] } },
      { id: "ex-base", type: 1, organizationId: null, deletedDate: null, name: enc("Example explicit base"), login: { username: enc("carol@base"), password: enc("pw-base"), uris: [{ uri: enc("https://example.com"), match: 0 }] } },
      { id: "sub-host", type: 1, organizationId: null, deletedDate: null, name: enc("Subdomain host"), login: { username: enc("sub"), password: enc("pw-sub"), uris: [{ uri: enc("https://sub.example.com/login"), match: 1 }] } },
      { id: "google", type: 1, organizationId: null, deletedDate: null, name: enc("Google"), login: { username: enc("g"), password: enc("pw-google"), uris: [{ uri: enc("https://google.com/login"), match: 0 }] } },
      { id: "other", type: 1, organizationId: null, deletedDate: null, name: enc("Other"), login: { username: enc("c"), password: enc("pw-other"), uris: [{ uri: enc("https://other.test") }] } },
      { id: "starts", type: 1, organizationId: null, deletedDate: null, name: enc("Example starts"), login: { username: enc("s"), password: enc("pw-starts"), uris: [{ uri: enc("https://example.com/login"), match: 2 }] } },
      { id: "exact", type: 1, organizationId: null, deletedDate: null, name: enc("Example exact"), login: { username: enc("x"), password: enc("pw-exact"), uris: [{ uri: enc("https://example.com/login"), match: 3 }] } },
      { id: "regex", type: 1, organizationId: null, deletedDate: null, name: enc("Example regex"), login: { username: enc("r"), password: enc("pw-regex"), uris: [{ uri: enc(String.raw`^https://example\.com/`), match: 4 }] } },
      { id: "never", type: 1, organizationId: null, deletedDate: null, name: enc("Example never"), login: { username: enc("n"), password: enc("pw-never"), uris: [{ uri: enc("https://example.com"), match: 5 }] } },
      ...extraCiphers,
    ],
  });
  const secureStore = new Map<string, Uint8Array>();
  let biometricAsks = 0;
  const fills: { url: string; body: Record<string, unknown> }[] = [];
  let refuseFill = false;
  let farviewUnsupported = false;
  let tooOld = false;
  const { host, core } = await started({ "GET /passwords/requests": { requests: [] } }, 0, undefined, ({ host: h }) => {
    h.appKeys = true;
    h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
    h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
    h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
    h.secureAsk = () => Effect.sync(() => { biometricAsks += 1; });
  });
  await Effect.runPromise(Signer.make(host));
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.test.local/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw.test.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      // (a session's refresh, as an unlock after a lock asks, taken too)
      const refresh = form.includes("grant_type=refresh_token");
      if (!refresh && !form.includes(encodeURIComponent(expectedHash))) return Promise.resolve(jsonResponse(400, { error_description: "invalid username or password" }));
      return Promise.resolve(jsonResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600, Key: protectedKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw.test.local/api/sync")) return Promise.resolve(jsonResponse(200, makeSync()));
    return undefined;
  });
  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.includes("/browser/sign-ins/")) {
      const body = JSON.parse(fromUtf8(req.body ?? new Uint8Array()));
      fills.push({ url: req.url, body });
      if (tooOld) return status(404, { error: "no route" });
      if (farviewUnsupported) {
        return status(409, {
          error: "Bitwarden autofill is not available in Farview yet: switch this chat's browser to Chrome, or sign in on the screen.",
          code: "signin_farview_unsupported",
        });
      }
      // (a station refusing as one might, echoing what it was sent)
      if (refuseFill) return status(409, { error: `refused ${body.password}` });
      return { ok: true };
    }
    return undefined;
  });
  const ui = core.connect();
  const ask = (id: number, params: Record<string, unknown>) => askCall(host, core, ui, id, "password.signinFill", { workspace: "ws", station: "ws/st", id: "si-1", ...params });

  // Non-canonical or insecure targets (bare host, non-loopback http:, IPv6, Unicode, percent-encoding) are rejected up front
  for (const bad of ["example.com", "http://example.com", "http://example.com:8080", "http://[::1]:8080", "https://münchen.de", "https://ex%61mple.com"]) {
    assert.equal((await ask(89, { site: bad })).error?.code, "password_invalid");
  }
  // The plugin off: refused as the card's other answers are (the card offers Bitwarden only where it is on)
  assert.equal((await ask(9, { site: "https://example.com" })).error?.code, "password_disabled");
  assert.equal((await askCall(host, core, ui, 8, "password.setEnabled", { workspace: "ws", enabled: true })).ok !== undefined, true);
  // Not connected yet: says where to connect it
  const unconnected = await ask(10, { site: "https://example.com" });
  assert.equal(unconnected.error?.code, "password_disconnected");
  assert.match(unconnected.error?.message ?? "", /Plugins|插件/);

  const connected = await askCall(host, core, ui, 11, "password.connect", { workspace: "ws", serverUrl: "https://bw.test.local", email, masterPassword, unlockMethod: "pin", pin: "2468", timeoutMinutes: 5 });
  assert.equal(connected.ok?.status, "connected");

  // Only Base domain (0) and Host (1) logins matching the card's exact origin are listed:
  // subdomain-only Host (`sub-host`), Starts with (`starts`), Exact (`exact`), Regex (`regex`), Never (`never`) are NOT listed.
  const choosing = await ask(12, { site: "https://example.com" });
  const choices = choosing.ok?.choices as { id: string; name: string; username: string }[];
  assert.deepEqual(choices.map((c) => c.id).sort(), ["ex-1", "ex-2", "ex-base"]);
  assert.equal(choosing.ok?.station, "studio (st)");
  assert.equal(choosing.ok?.stationAddress, "ws/st");
  assert.equal(JSON.stringify(choosing.ok).includes("pw-"), false);
  // (each list says the plugin it was read of as the topic says it: its server, account, folder and unlock)
  const vaultOf = (v: Record<string, unknown> | undefined) => [v?.serverUrl, v?.email, v?.folderName, v?.unlockEpoch];
  const stateNow = (await askCall(host, core, ui, 122, "password.state", { workspace: "ws" })).ok;
  assert.deepEqual(vaultOf(choosing.ok), vaultOf(stateNow));
  assert.deepEqual(vaultOf(choosing.ok).slice(0, 3), ["https://bw.test.local", email, ""]);
  assert.equal(typeof choosing.ok?.unlockEpoch, "number");
  // Subdomain-only Host login on a parent-domain card is not offered and nothing is sent even when named
  assert.equal((await ask(120, { site: "https://example.com", itemId: "sub-host", account: "sub", confirmed: true, expect: "ws/st" })).error?.code, "password_no_match");
  // script.google.com with a google.com login is not offered (Bitwarden DomainMatchBlacklist)
  assert.equal((await ask(121, { site: "https://script.google.com" })).error?.code, "password_no_match");
  // Picked but not confirmed on the card: still only the list
  const unconfirmed = await ask(12, { site: "https://example.com", itemId: "ex-1" });
  assert.ok(Array.isArray(unconfirmed.ok?.choices));
  assert.equal(fills.length, 0);

  // One picked and confirmed: sends ONLY the single matched URI rule (never unrelated URIs on the same item) and exact origin verbatim
  const before = biometricAsks;
  const filled = await ask(13, { site: "https://example.com", itemId: "ex-1", account: "carol@work", confirmed: true, expect: "ws/st", keep: false });
  assert.equal(filled.ok?.filled, true);
  assert.equal(filled.ok?.name, "Example work");
  assert.equal(JSON.stringify(filled.ok).includes("pw-work"), false);
  assert.equal(biometricAsks, before + 1);
  assert.equal(fills.length, 1);
  assert.ok(fills[0]!.url.endsWith("/browser/sign-ins/si-1/fill-for"));
  assert.deepEqual(fills[0]!.body, {
    username: "carol@work",
    password: "pw-work",
    code: totpCode(totpSeed, Math.floor(host.nowMs() / 1000)),
    keep: false,
    site: "https://example.com",
    rule: { uri: "https://example.com/login", match: 0 },
  });
  assert.equal(JSON.stringify(fills[0]!.body).includes("internal.corp.test"), false);

  // Non-matching or excluded-rule items are never filled, even when named
  for (const [itemId, account] of [["other", "c"], ["starts", "s"], ["exact", "x"], ["regex", "r"], ["never", "n"]] as const) {
    assert.equal((await ask(14, { site: "https://example.com", itemId, account, confirmed: true, expect: "ws/st" })).error?.code, "password_no_match");
  }
  // No login for the site: says so, naming it
  const none = await ask(15, { site: "https://nothing.test" });
  assert.equal(none.error?.code, "password_no_match");
  assert.match(none.error?.message ?? "", /https:\/\/nothing\.test/);
  assert.equal(fills.length, 1);

  // A pick held to another station than the list named (the chat moved between the two presses): the list again
  const moved = await ask(19, { site: "https://example.com", itemId: "ex-2", account: "carol@home", confirmed: true, expect: "ws/other" });
  assert.equal(moved.ok?.stationAddress, "ws/st");
  assert.ok(Array.isArray(moved.ok?.choices));
  // A pick of another account than the login has now (shown before a sync changed it): the list again, nobody asked
  const asked = biometricAsks;
  const changed = await ask(21, { site: "https://example.com", itemId: "ex-2", account: "carol@old", confirmed: true, expect: "ws/st" });
  assert.ok(Array.isArray(changed.ok?.choices));
  assert.equal(biometricAsks, asked);
  assert.equal(fills.length, 1);
  // A URI kept without match detection follows the default set in the plugin's settings
  await askCall(host, core, ui, 22, "password.setSettings", { workspace: "ws", defaultMatch: 1 });
  assert.equal((await askCall(host, core, ui, 23, "password.state", { workspace: "ws" })).ok?.defaultMatch, 1);
  // Under defaultMatch=1 (Host), ex-2 (www.example.com) is NOT offered for https://example.com, while ex-1 (example.com) IS
  const hostChoices = (await ask(230, { site: "https://example.com" })).ok?.choices as { id: string }[];
  assert.deepEqual(hostChoices.map((c) => c.id).sort(), ["ex-1", "ex-base"]);
  await ask(24, { site: "https://example.com", itemId: "ex-1", account: "carol@work", confirmed: true, expect: "ws/st" });
  assert.deepEqual(fills[1]!.body.rule, { uri: "https://example.com/login", match: 1 });
  await askCall(host, core, ui, 25, "password.setSettings", { workspace: "ws", defaultMatch: 0 });

  // Organization policy PolicyType.UriMatchDefaults (16) set to Exact (3): inherited (match: null) logins are not offered
  syncPolicies = [{ type: 16, enabled: true, data: { uriMatchDetection: 3 } }];
  await askCall(host, core, ui, 26, "password.sync", { workspace: "ws" });
  const policyChoices = (await ask(27, { site: "https://example.com" })).ok?.choices as { id: string }[];
  assert.deepEqual(policyChoices.map((c) => c.id), ["ex-base"]);
  assert.equal((await ask(28, { site: "https://example.com", itemId: "ex-1", account: "carol@work", confirmed: true, expect: "ws/st" })).error?.code, "password_no_match");
  syncPolicies = [];
  await askCall(host, core, ui, 29, "password.sync", { workspace: "ws" });

  // Farview refusal: surfaces a clear error pointing to Chrome or signing in on screen
  farviewUnsupported = true;
  const fv = await ask(30, { site: "https://example.com", itemId: "ex-2", account: "carol@home", confirmed: true, expect: "ws/st" });
  assert.equal(fv.error?.code, "password_farview_unsupported");
  assert.match(fv.error?.message ?? "", /Chrome/);
  assert.match(fv.error?.message ?? "", /screen|画面|畫面|화면/);
  farviewUnsupported = false;

  // A station from before the target route: nothing typed, said to update it
  tooOld = true;
  assert.equal((await ask(20, { site: "https://example.com", itemId: "ex-2", account: "carol@home", confirmed: true, expect: "ws/st" })).error?.code, "password_station_old");
  tooOld = false;
  refuseFill = true;
  const refused = await ask(18, { site: "https://example.com", itemId: "ex-2", account: "carol@home", confirmed: true, expect: "ws/st" });
  assert.equal(refused.error?.code, "password_fill_failed");
  assert.equal((refused.error?.message ?? "").includes("pw-"), false);
  refuseFill = false;

  // Manual item selection: every login at once (names and accounts, no password), searched on the device; no pages
  const manualAll = await ask(32, { site: "https://nothing.test", manual: true });
  const allChoices = manualAll.ok?.choices as { id: string; name: string; username: string }[];
  assert.equal(manualAll.ok?.manual, true);
  assert.ok(allChoices.length > 6, `every login listed: ${allChoices.length}`);
  assert.equal(new Set(allChoices.map((c) => c.id)).size, allChoices.length);
  assert.ok(allChoices.some((c) => c.id === "other"));
  assert.equal("total" in (manualAll.ok ?? {}), false);
  assert.equal("hasMore" in (manualAll.ok ?? {}), false);
  assert.equal(JSON.stringify(manualAll.ok).includes("pw-"), false);
  // Shown on another card only, it is not this card's to confirm: nobody asked, nothing filled, listed again
  await ask(321, { id: "si-other", site: "https://nothing.test", manual: true });
  const asksBeforeOther = biometricAsks;
  const otherCard = await ask(322, { id: "si-unshown", site: "https://nothing.test", itemId: "other", account: "c", confirmed: true, expect: "ws/st", manual: true });
  assert.equal(biometricAsks, asksBeforeOther);
  assert.equal(otherCard.ok?.filled, undefined);
  assert.equal((otherCard.ok?.choices as unknown[]).length, allChoices.length);

  // Confirming a manually picked unlinked item fills with strict Host rule (match: 1) and does not persist memory
  const manualFill = await ask(33, { site: "https://nothing.test", itemId: "other", account: "c", confirmed: true, expect: "ws/st", manual: true });
  assert.equal(manualFill.ok?.filled, true);
  assert.deepEqual(fills[5]!.body.rule, { uri: "https://nothing.test", match: 1 });
  const nextNormal = await ask(34, { site: "https://nothing.test" });
  assert.equal(nextNormal.error?.code, "password_no_match");
  assert.equal(fills.length, 6);

  // Username changing after byte 256 during approval is rejected (full identity compared, not display prefix)
  const prefix256 = "u".repeat(256);
  extraCiphers = [
    {
      id: "long-u",
      type: 1,
      organizationId: null,
      deletedDate: null,
      name: enc("Long User"),
      login: { username: enc(prefix256 + "-before"), password: enc("pw-long"), uris: [] },
    },
  ];
  await askCall(host, core, ui, 341, "password.sync", { workspace: "ws" });
  // List first so core records the full username shown to the person.
  const listedLong = await ask(340, { site: "https://nothing.test", manual: true });
  assert.equal((listedLong.ok?.choices as any[])?.find((c) => c.id === "long-u")?.username, prefix256);

  // If a sync mutates the username suffix past byte 256 between list and Confirm,
  // reject BEFORE askPerson (biometricAsks must not increment) and return the refreshed list.
  extraCiphers = [
    {
      id: "long-u",
      type: 1,
      organizationId: null,
      deletedDate: null,
      name: enc("Long User"),
      login: { username: enc(prefix256 + "-mid"), password: enc("pw-long"), uris: [] },
    },
  ];
  await askCall(host, core, ui, 345, "password.sync", { workspace: "ws" });
  const asksBeforePreConfirm = biometricAsks;
  const changedBeforeApproval = await ask(346, {
    site: "https://nothing.test",
    itemId: "long-u",
    account: prefix256,
    confirmed: true,
    expect: "ws/st",
    manual: true,
  });
  assert.equal(biometricAsks, asksBeforePreConfirm, "must reject before askPerson when suffix changed after list");
  assert.equal(changedBeforeApproval.ok?.filled, undefined);
  assert.ok(Array.isArray(changedBeforeApproval.ok?.choices));
  assert.equal(fills.length, 6);

  // Now the refreshed list recorded `-mid`; if a sync mutates the suffix DURING askPerson,
  // post-approval re-read must also reject and refuse to fill.
  const prevAsk = host.secureAsk;
  host.secureAsk = () => Effect.promise(async () => {
    biometricAsks += 1;
    extraCiphers = [
      {
        id: "long-u",
        type: 1,
        organizationId: null,
        deletedDate: null,
        name: enc("Long User"),
        login: { username: enc(prefix256 + "-after"), password: enc("pw-long"), uris: [] },
      },
    ];
    await askCall(host, core, ui, 343, "password.sync", { workspace: "ws" });
  });
  const changedDuringApproval = await ask(342, {
    site: "https://nothing.test",
    itemId: "long-u",
    account: prefix256,
    confirmed: true,
    expect: "ws/st",
    manual: true,
  });
  host.secureAsk = prevAsk;
  assert.equal(biometricAsks, asksBeforePreConfirm + 1);
  assert.equal(changedDuringApproval.ok?.filled, undefined);
  assert.ok(Array.isArray(changedDuringApproval.ok?.choices));
  assert.equal(fills.length, 6);

  // Missing snapshot (a card never listed, or let go of past SIGNIN_CARDS_SHOWN) must require a fresh list even when
  // the current username was shortened to match the displayed 256-byte prefix.
  extraCiphers = [
    {
      id: "long-u",
      type: 1,
      organizationId: null,
      deletedDate: null,
      name: enc("Long User"),
      login: { username: enc(prefix256), password: enc("pw-long"), uris: [] },
    },
  ];
  await askCall(host, core, ui, 347, "password.sync", { workspace: "ws" });
  const asksBeforeMissingSnap = biometricAsks;
  const missingSnap = await ask(348, {
    id: "si-evicted",
    site: "https://nothing.test",
    itemId: "long-u",
    account: prefix256,
    confirmed: true,
    expect: "ws/st",
    manual: true,
  });
  assert.equal(biometricAsks, asksBeforeMissingSnap, "must require fresh list when snapshot is missing");
  assert.equal(missingSnap.ok?.filled, undefined);
  assert.ok(Array.isArray(missingSnap.ok?.choices));
  assert.equal(fills.length, 6);

  extraCiphers = [];
  await askCall(host, core, ui, 344, "password.sync", { workspace: "ws" });

  // Locked with a PIN: says to unlock where the plugin is (a PIN is not typed on the card)
  await askCall(host, core, ui, 16, "password.lock", { workspace: "ws" });
  const locked = await ask(17, { site: "https://other.test" });
  assert.equal(locked.error?.code, "password_locked");
  assert.equal(fills.length, 6);

  // A confirmation asked under one unlock fills nothing once the plugin was locked and unlocked again while the person
  // was asked (a fresh unlock is a fresh vault session): refused as locked, nothing sent; asked again, it fills
  const unlockedFresh = await askCall(host, core, ui, 360, "password.unlock", { workspace: "ws", masterPassword });
  assert.ok(unlockedFresh.ok !== undefined, JSON.stringify(unlockedFresh));
  const listedFresh = await ask(361, { id: "si-epoch", site: "https://example.com" });
  assert.ok(Array.isArray(listedFresh.ok?.choices));
  const askOnce = host.secureAsk;
  let relocked = false;
  host.secureAsk = () => Effect.promise(async () => {
    biometricAsks += 1;
    // (the person's presence asked for the fill: meanwhile locked and unlocked again, once)
    if (relocked) return;
    relocked = true;
    await askCall(host, core, ui, 362, "password.lock", { workspace: "ws" });
    await askCall(host, core, ui, 363, "password.unlock", { workspace: "ws", masterPassword });
  });
  const pick = { id: "si-epoch", site: "https://example.com", itemId: "ex-1", account: "carol@work", confirmed: true, expect: "ws/st" };
  // (the presence asked waits on calls of its own: settled until the fill is answered)
  call(core, ui, 364, "password.signinFill", { workspace: "ws", station: "ws/st", ...pick });
  const answeredAt = () => host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 364 && ("ok" in (m as object) || "error" in (m as object)));
  for (let i = 0; i < 10 && answeredAt() < 0; i++) await host.settle();
  assert.ok(answeredAt() >= 0, "the fill is answered");
  const [[, acrossAnswer]] = host.emitted.splice(answeredAt(), 1);
  const acrossUnlocks = acrossAnswer as { ok?: Record<string, unknown>; error?: { code: string; message: string } };
  host.secureAsk = askOnce;
  assert.equal(acrossUnlocks.error?.code, "password_locked", "a fresh vault session needs a fresh confirmation");
  assert.equal(fills.length, 6, "nothing is sent for a confirmation of an earlier unlock");
  // (the lock let go of what the card was shown: the same pick lists again, then confirmed afresh it fills)
  const listedAgain = await ask(365, pick);
  assert.ok(Array.isArray(listedAgain.ok?.choices), "listed again after the lock");
  // (said of the unlock after the lock, one more, as the topic says it: a card holding the list before takes it no more)
  assert.equal(listedAgain.ok?.unlockEpoch, (listedFresh.ok?.unlockEpoch as number) + 1);
  assert.deepEqual(vaultOf(listedAgain.ok), vaultOf((await askCall(host, core, ui, 367, "password.state", { workspace: "ws" })).ok));
  assert.equal(fills.length, 6);
  const confirmedAgain = await ask(366, pick);
  assert.equal(confirmedAgain.ok?.filled, true);
  assert.equal(fills.length, 7);
});

test("Bitwarden Round-2 (#4/#6/#7): login user check, port/case tie-break, single-label host, U+2028/2029, NBSP split", () => {
  const mk = (partial: Partial<BitwardenItem> & { id: string; name: string }): BitwardenItem => ({
    cipherType: 1,
    kind: "login",
    uris: [],
    uriRules: [],
    fields: [],
    ...partial,
  });

  // (#4a) Login item with username=alice and custom field `ssh://box.example` (no user) must NOT match bob@box.example
  const aliceLogin = mk({
    id: "alice-login",
    name: "Box Login",
    username: "alice",
    uris: ["https://portal.example"],
    fields: [{ name: "SSH", value: "ssh://box.example", hidden: false }],
  });
  assert.deepEqual(matchBitwardenItems([aliceLogin], { uri: "ssh://bob@box.example" }), []);
  assert.equal(matchBitwardenItems([aliceLogin], { uri: "ssh://alice@box.example" })[0]?.id, "alice-login");

  // (#4b & R3 #3) For ssh:// queries, explicit port or username mismatch MUST score 0 (never enter card)
  const wrongPort = mk({
    id: "a-wrong-port",
    name: "AAA Wrong Port",
    cipherType: 5,
    kind: "ssh_key",
    fields: [{ name: "Host", value: "ssh://deploy@box.example:2200", hidden: false }],
  });
  const rightPort = mk({
    id: "z-right-port",
    name: "ZZZ Right Port",
    cipherType: 5,
    kind: "ssh_key",
    fields: [{ name: "Host", value: "ssh://deploy@box.example:2222", hidden: false }],
  });
  const portRanked = matchBitwardenItems([wrongPort, rightPort], { uri: "ssh://deploy@box.example:2222", kind: "ssh_key" });
  assert.deepEqual(portRanked.map((x) => x.id), ["z-right-port"]);

  const wrongCase = mk({
    id: "a-wrong-case",
    name: "AAA Upper User",
    cipherType: 5,
    kind: "ssh_key",
    fields: [{ name: "Host", value: "ssh://Deploy@box.example", hidden: false }],
  });
  const rightCase = mk({
    id: "z-right-case",
    name: "ZZZ Lower User",
    cipherType: 5,
    kind: "ssh_key",
    fields: [{ name: "Host", value: "ssh://deploy@box.example", hidden: false }],
  });
  const caseRanked = matchBitwardenItems([wrongCase, rightCase], { uri: "ssh://deploy@box.example", kind: "ssh_key" });
  assert.deepEqual(caseRanked.map((x) => x.id), ["z-right-case"]);

  // R3 #3 exact repro: ssh://Deploy@box.example:2222 must return 0 matches for ssh://deploy@box.example:22
  const bothWrong = mk({
    id: "wrong-case-port",
    name: "Wrong Case And Port",
    cipherType: 5,
    kind: "ssh_key",
    fields: [{ name: "Host", value: "ssh://Deploy@box.example:2222", hidden: false }],
  });
  assert.deepEqual(matchBitwardenItems([bothWrong], { uri: "ssh://deploy@box.example:22", kind: "ssh_key" }), []);
  assert.deepEqual(matchBitwardenItems([wrongPort], { uri: "ssh://deploy@box.example:2222", kind: "ssh_key" }), []);
  assert.deepEqual(matchBitwardenItems([wrongCase], { uri: "ssh://deploy@box.example", kind: "ssh_key" }), []);

  // (#4c) Single-label host on URI-less item matches explicit user@host:port and ssh:// forms
  const nasKey = mk({
    id: "nas-key",
    name: "NAS Deploy",
    cipherType: 5,
    kind: "ssh_key",
    fields: [{ name: "Host", value: "deploy@nas:22", hidden: false }],
  });
  assert.equal(matchBitwardenItems([nasKey], { uri: "ssh://deploy@nas:22", kind: "ssh_key" })[0]?.id, "nas-key");
  assert.deepEqual(matchBitwardenItems([nasKey], { uri: "ssh://root@nas:22", kind: "ssh_key" }), []);

  // (#6) U+2028 / U+2029 folded in field names during decrypt
  const rawKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawKey[i] = (i * 5 + 1) & 0xff;
  const userKey = splitSymmetricKey(rawKey);
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x04));
  const decrypted = decryptSyncCiphers(
    [
      {
        id: "u2028-item",
        type: 5,
        name: enc("Unicode Sep"),
        sshKey: { privateKey: enc("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----") },
        fields: [{ name: enc("Line\u2028Sep\u2029Name"), value: enc("val"), type: 0 }],
      },
    ],
    userKey,
  );
  assert.equal(decrypted[0]?.fields?.[0]?.name, "Line Sep Name");

  // (#7) NBSP (U+00A0) splits custom field tokens identically to ASCII whitespace
  const nbspKey = mk({
    id: "nbsp-key",
    name: "NBSP Hosts",
    cipherType: 5,
    kind: "ssh_key",
    fields: [{ name: "Hosts", value: "deploy@one.example\u00a0deploy@two.example", hidden: false }],
  });
  assert.equal(matchBitwardenItems([nbspKey], { uri: "ssh://deploy@two.example", kind: "ssh_key" })[0]?.id, "nbsp-key");

  // (#1) filterCustomFieldsForGrant keeps only mode-disclosed fields
  const mixedFields = [
    { name: "Host", value: "prod.example.com", hidden: false },
    { name: "OTP Seed", value: "JBSWY3DPEHPK3PXP", hidden: true },
    { name: "Short Pin", value: "123", hidden: true },
    { name: "dup-key", value: "longsecret1", hidden: true },
    { name: "dup_key", value: "longsecret2", hidden: true },
  ];
  assert.deepEqual(
    filterCustomFieldsForGrant(mixedFields, "env").map((f) => f.name),
    ["Host", "OTP Seed"],
  );
  for (const mode of ["ssh", "proxy", "file"] as const) {
    assert.deepEqual(
      filterCustomFieldsForGrant(mixedFields, mode).map((f) => f.name),
      ["Host"],
    );
  }
});

test("Bitwarden Round-2 (#1/#3): sealed grant trims fields by mode on device and itemId never falls back to same-name item", async () => {
  const email = "dan@example.com";
  const masterPassword = "dan-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 11 + 9) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(masterKey), new Uint8Array(16).fill(0x05));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x06));

  const syncPayload = {
    profile: { email, key: protectedKey },
    folders: [
      { id: "f-a", name: enc("Folder A") },
      { id: "f-b", name: enc("Folder B") },
    ],
    ciphers: [
      {
        id: "item-a",
        type: 5,
        folderId: "f-a",
        organizationId: null,
        deletedDate: null,
        name: enc("Shared Name"),
        sshKey: { privateKey: enc("-----BEGIN OPENSSH PRIVATE KEY-----\nKEY-A\n-----END OPENSSH PRIVATE KEY-----") },
        fields: [
          { name: enc("Host"), value: enc("a.example.com"), type: 0 },
          { name: enc("OTP Seed"), value: enc("JBSWY3DPEHPK3PXP"), type: 1 },
          { name: enc("Short Pin"), value: enc("123"), type: 1 },
          { name: enc("dup-key"), value: enc("hidden-dup-1"), type: 1 },
          { name: enc("dup_key"), value: enc("hidden-dup-2"), type: 1 },
        ],
      },
      {
        id: "item-b",
        type: 5,
        folderId: "f-b",
        organizationId: null,
        deletedDate: null,
        name: enc("Shared Name"),
        sshKey: { privateKey: enc("-----BEGIN OPENSSH PRIVATE KEY-----\nKEY-B\n-----END OPENSSH PRIVATE KEY-----") },
        fields: [{ name: enc("Only B"), value: enc("from-item-b"), type: 0 }],
      },
    ],
  };

  const secureStore = new Map<string, Uint8Array>();
  const postedGrants: Record<string, unknown>[] = [];
  const stationPriv = new Uint8Array(32).fill(0x41);
  const stationPub = x25519.getPublicKey(stationPriv);

  const { host, core, push } = await started({ "GET /passwords/requests": { requests: [] } }, 0, undefined, ({ host: h }) => {
    h.appKeys = true;
    h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
    h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
    h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
    h.secureAsk = () => Effect.void;
  });
  await Effect.runPromise(Signer.make(host));
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.test.local/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw.test.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes("grant_type=refresh_token") && !form.includes(encodeURIComponent(expectedHash))) {
        return Promise.resolve(jsonResponse(400, { error_description: "bad creds" }));
      }
      return Promise.resolve(jsonResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600, Key: protectedKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw.test.local/api/sync")) return Promise.resolve(jsonResponse(200, syncPayload));
    return undefined;
  });
  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/passwords/grants")) {
      postedGrants.push(JSON.parse(fromUtf8(req.body ?? new Uint8Array())));
      return { ok: true };
    }
    return undefined;
  });
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "passwords", workspace: "ws" });
  await host.settle();
  assert.equal((await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw.test.local",
    email,
    masterPassword,
    unlockMethod: "biometric",
  })).ok?.status, "connected");

  const pushReq = (id: string, mode: "ssh" | "env" | "proxy" | "file") => {
    push("password-request", {
      id,
      ws: "ws",
      chat: "CHAT/1",
      session: "s1",
      owner: "u1",
      query: "Shared Name",
      kind: "ssh_key",
      reason: "Test " + mode,
      command: "ssh host",
      mode,
      hosts: mode === "proxy" ? ["api.example.com"] : [],
      box: `x25519:${hex(stationPub)}`,
      at: Math.floor(host.nowMs() / 1000),
      status: "pending",
    });
  };
  const openGrant = (secretB64: string, reqId: string) => {
    const raw = unb64url(secretB64);
    const eph = raw.slice(0, 32);
    const ct = raw.slice(32);
    const sh = x25519.getSharedSecret(stationPriv, eph);
    const slt = new Uint8Array(64);
    slt.set(eph, 0);
    slt.set(stationPub, 32);
    const key = hkdf(sha256, sh, slt, utf8(PASSWORD_SEAL_INFO), 32);
    return JSON.parse(fromUtf8(chacha20poly1305(key, new Uint8Array(12), utf8(passwordGrantContext("ws", reqId))).decrypt(ct)));
  };

  // (#1) Sealed grant payload per mode contains ONLY the fields disclosed on the card
  let callId = 10;
  for (const mode of ["ssh", "proxy", "file", "env"] as const) {
    const reqId = `req-${mode}`;
    pushReq(reqId, mode);
    await host.settle();
    const res = await askCall(host, core, ui, callId++, "password.approve", {
      workspace: "ws",
      request: reqId,
      itemId: "item-a",
      noticeFields: ["Host"],
      envFields: mode === "env" ? ["Host", "OTP Seed"] : ["Host"],
    });
    assert.equal(res.ok?.matchedName, "Shared Name");
    const opened = openGrant(postedGrants.at(-1)!.secret as string, reqId) as { fields: { custom?: string } };
    const custom = JSON.parse(opened.fields.custom ?? "[]") as { name: string; value: string; hidden: boolean }[];
    if (mode === "env") {
      assert.deepEqual(custom.map((f) => f.name), ["Host", "OTP Seed"]);
    } else {
      assert.deepEqual(custom.map((f) => f.name), ["Host"]);
    }
    assert.equal(opened.fields.custom?.includes("Short Pin"), false);
    assert.equal(opened.fields.custom?.includes("dup-key"), false);
    assert.equal(opened.fields.custom?.includes("dup_key"), false);
  }

  // (R3 #1) Card field-list mismatch (e.g. sync added a field after card display) fails closed
  const beforeDrift = postedGrants.length;
  pushReq("req-drift-notice", "ssh");
  await host.settle();
  const driftNotice = await askCall(host, core, ui, callId++, "password.approve", {
    workspace: "ws",
    request: "req-drift-notice",
    itemId: "item-a",
    noticeFields: [],
    envFields: [],
  });
  assert.equal(driftNotice.error?.code, "password_fields_changed");
  assert.equal(postedGrants.length, beforeDrift);

  pushReq("req-drift-env", "env");
  await host.settle();
  const driftEnv = await askCall(host, core, ui, callId++, "password.approve", {
    workspace: "ws",
    request: "req-drift-env",
    itemId: "item-a",
    noticeFields: ["Host"],
    envFields: ["Host"], // OTP Seed was added after card display
  });
  assert.equal(driftEnv.error?.code, "password_fields_changed");
  assert.equal(postedGrants.length, beforeDrift);

  // (#3) Restrict visible folder to f-b (hiding item-a while same-name item-b is visible):
  // approving with itemId="item-a" MUST fail with password_outside_folder, NEVER fall back to item-b
  await askCall(host, core, ui, 50, "password.setSettings", { workspace: "ws", folderName: "Folder B" });
  const beforeCount = postedGrants.length;
  pushReq("req-moved", "ssh");
  await host.settle();
  const movedErr = await askCall(host, core, ui, 51, "password.approve", {
    workspace: "ws",
    request: "req-moved",
    itemId: "item-a",
    noticeFields: ["Host"],
    envFields: ["Host"],
  });
  assert.equal(movedErr.error?.code, "password_outside_folder");
  assert.equal(postedGrants.length, beforeCount);

  // Unknown itemId MUST fail with password_no_match even when same-name item-b matches the query
  pushReq("req-gone", "ssh");
  await host.settle();
  const goneErr = await askCall(host, core, ui, 52, "password.approve", {
    workspace: "ws",
    request: "req-gone",
    itemId: "item-deleted",
    noticeFields: [],
    envFields: [],
  });
  assert.equal(goneErr.error?.code, "password_no_match");
  assert.equal(postedGrants.length, beforeCount);
});

test("Bitwarden Round-3 (#2 & #5): auto-lock during askPerson rejects grant, and mode='ssh' without kind picks ssh_key over login URI", async () => {
  const email = "r3@example.com";
  const masterPassword = "r3-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 13 + 7) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(masterKey), new Uint8Array(16).fill(0x07));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x08));

  const syncPayload = {
    profile: { email, key: protectedKey },
    folders: [],
    ciphers: [
      {
        id: "login-prod",
        type: 1,
        folderId: null,
        organizationId: null,
        deletedDate: null,
        name: enc("Prod Web Login"),
        login: {
          username: enc("deploy"),
          password: enc("web-pass-123"),
          uris: [{ uri: enc("https://prod.example.com"), match: null }],
        },
        fields: [],
      },
      {
        id: "ssh-prod",
        type: 5,
        folderId: null,
        organizationId: null,
        deletedDate: null,
        name: enc("Prod Bastion Key"),
        sshKey: { privateKey: enc("-----BEGIN OPENSSH PRIVATE KEY-----\nPROD-SSH\n-----END OPENSSH PRIVATE KEY-----") },
        fields: [{ name: enc("Host"), value: enc("deploy@prod.example.com"), type: 0 }],
      },
    ],
  };

  const secureStore = new Map<string, Uint8Array>();
  const postedGrants: Record<string, unknown>[] = [];
  const stationPriv = new Uint8Array(32).fill(0x52);
  const stationPub = x25519.getPublicKey(stationPriv);
  let lockDuringPrompt = false;
  let coreRef!: Awaited<ReturnType<typeof started>>["core"];
  let uiRef!: ReturnType<Awaited<ReturnType<typeof started>>["core"]["connect"]>;

  const { host, core, push } = await started({ "GET /passwords/requests": { requests: [] } }, 0, undefined, ({ host: h }) => {
    h.appKeys = true;
    h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
    h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
    h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
    h.secureAsk = () =>
      Effect.promise(async () => {
        if (lockDuringPrompt) {
          // Simulate Bitwarden auto-locking while biometric dialog was open
          await askCall(host, coreRef, uiRef, 999, "password.lock", { workspace: "ws" });
        }
      });
  });
  coreRef = core;
  await Effect.runPromise(Signer.make(host));
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.r3.local/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw.r3.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes("grant_type=refresh_token") && !form.includes(encodeURIComponent(expectedHash))) {
        return Promise.resolve(jsonResponse(400, { error_description: "bad creds" }));
      }
      return Promise.resolve(jsonResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600, Key: protectedKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw.r3.local/api/sync")) return Promise.resolve(jsonResponse(200, syncPayload));
    return undefined;
  });
  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/passwords/grants")) {
      postedGrants.push(JSON.parse(fromUtf8(req.body ?? new Uint8Array())));
      return { ok: true };
    }
    return undefined;
  });
  const ui = core.connect();
  uiRef = ui;
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "passwords", workspace: "ws" });
  await host.settle();
  assert.equal(
    (
      await askCall(host, core, ui, 2, "password.connect", {
        workspace: "ws",
        serverUrl: "https://bw.r3.local",
        email,
        masterPassword,
        unlockMethod: "biometric",
      })
    ).ok?.status,
    "connected",
  );

  // (R3 #5) Request mode="ssh" with NO kind: candidate list must pick ssh-prod (NOT login-prod with official URI)
  push("password-request", {
    id: "req-ssh-nokind",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "ssh://deploy@prod.example.com",
    uri: "ssh://deploy@prod.example.com",
    reason: "SSH into prod",
    command: "ssh deploy@prod.example.com",
    mode: "ssh",
    hosts: [],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  apply(host, values);
  const pendingRow = (v(values, 1) as { requests: { id: string; matchedItem?: { id: string; kind: string } }[] }).requests.find(
    (p) => p.id === "req-ssh-nokind",
  );
  assert.equal(pendingRow?.matchedItem?.id, "ssh-prod", "mode='ssh' without kind must match ssh_key over login URI");
  assert.equal(pendingRow?.matchedItem?.kind, "ssh_key");

  // (R3 #2) Auto-lock while askPerson biometric dialog is open MUST reject grant after askPerson returns
  lockDuringPrompt = true;
  const lockErr = await askCall(host, core, ui, 3, "password.approve", {
    workspace: "ws",
    request: "req-ssh-nokind",
    itemId: "ssh-prod",
    noticeFields: ["Host"],
    envFields: ["Host"],
  });
  assert.equal(lockErr.error?.code, "password_locked", `expected password_locked after auto-lock during askPerson, got: ${JSON.stringify(lockErr)}`);
  assert.equal(postedGrants.length, 0);
});

test("Bitwarden Round-4 (#2a/#2b/#3): sshMode strict schemeless matching, name-100 conflict exclusion, and approve re-verifies bound item URI", async () => {
  const mk = (p: Partial<BitwardenItem> & { id: string; name: string }): BitwardenItem => ({
    cipherType: 5,
    kind: "ssh_key",
    uris: [],
    fields: [],
    ...p,
  });

  // (#2a) mode="ssh" with schemeless uri="deploy@box.example:22" MUST enforce strict user case & explicit port
  const wrongCasePort = mk({
    id: "wrong-cp",
    name: "Wrong Case Port",
    fields: [{ name: "Host", value: "ssh://Deploy@box.example:2222", hidden: false }],
  });
  const rightSsh = mk({
    id: "right-ssh",
    name: "Right SSH",
    fields: [{ name: "Host", value: "ssh://deploy@box.example:22", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([wrongCasePort], { uri: "deploy@box.example:22", kind: "ssh_key", sshMode: true }),
    [],
  );
  assert.deepEqual(
    matchBitwardenItems([wrongCasePort, rightSsh], { uri: "deploy@box.example:22", kind: "ssh_key", sshMode: true }).map((x) => x.id),
    ["right-ssh"],
  );

  // (#2b) Exact-name match (100) MUST NOT outrank or enter card when item has an explicit host/user conflict
  const wrongHostSameName = mk({
    id: "wrong-host-same-name",
    name: "Prod Bastion",
    fields: [{ name: "Host", value: "ssh://deploy@staging.example.com", hidden: false }],
  });
  const wrongUserSameName = mk({
    id: "wrong-user-same-name",
    name: "Prod Bastion",
    fields: [{ name: "Host", value: "ssh://root@prod.example.com", hidden: false }],
  });
  const rightHostDiffName = mk({
    id: "right-host-diff-name",
    name: "Other Key Name",
    fields: [{ name: "Host", value: "ssh://deploy@prod.example.com", hidden: false }],
  });
  const noHostSameName = mk({
    id: "no-host-same-name",
    name: "Prod Bastion",
    fields: [{ name: "Env", value: "production", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([wrongHostSameName, wrongUserSameName, rightHostDiffName], {
      name: "Prod Bastion",
      uri: "deploy@prod.example.com",
      kind: "ssh_key",
      sshMode: true,
    }).map((x) => x.id),
    ["right-host-diff-name"],
  );
  // Item with no URI and no host-like custom field has no explicit conflict and still matches by name
  assert.deepEqual(
    matchBitwardenItems([wrongHostSameName, noHostSameName], {
      name: "Prod Bastion",
      uri: "deploy@prod.example.com",
      kind: "ssh_key",
      sshMode: true,
    }).map((x) => x.id),
    ["no-host-same-name"],
  );

  // (#2a + #3) End-to-end view + approve:
  // - mode="ssh" schemeless uri rejects Deploy:2222 in candidate listing
  // - sync mutating bound item's Host from a.example.com -> b.example.com (unchanged noticeFields=["Host"]) fails closed on approve
  const email = "r4@example.com";
  const masterPassword = "r4-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 17 + 3) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(masterKey), new Uint8Array(16).fill(0x09));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x0a));

  let hostVal = "deploy@a.example.com:22";
  const makeSync = () => ({
    profile: { email, key: protectedKey },
    folders: [],
    ciphers: [
      {
        id: "item-a",
        type: 5,
        folderId: null,
        organizationId: null,
        deletedDate: null,
        name: enc("Box A Key"),
        sshKey: { privateKey: enc("-----BEGIN OPENSSH PRIVATE KEY-----\nKEY-A\n-----END OPENSSH PRIVATE KEY-----") },
        fields: [{ name: enc("Host"), value: enc(hostVal), type: 0 }],
      },
      {
        id: "item-wrong-cp",
        type: 5,
        folderId: null,
        organizationId: null,
        deletedDate: null,
        name: enc("Wrong Case Port"),
        sshKey: { privateKey: enc("-----BEGIN OPENSSH PRIVATE KEY-----\nKEY-W\n-----END OPENSSH PRIVATE KEY-----") },
        fields: [{ name: enc("Host"), value: enc("ssh://Deploy@box.example:2222"), type: 0 }],
      },
    ],
  });

  const secureStore = new Map<string, Uint8Array>();
  const postedGrants: Record<string, unknown>[] = [];
  const stationPriv = new Uint8Array(32).fill(0x61);
  const stationPub = x25519.getPublicKey(stationPriv);
  const { host, core, push } = await started({ "GET /passwords/requests": { requests: [] } }, 0, undefined, ({ host: h }) => {
    h.appKeys = true;
    h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
    h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
    h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
    h.secureAsk = () => Effect.void;
  });
  await Effect.runPromise(Signer.make(host));
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.r4.local/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw.r4.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes("grant_type=refresh_token") && !form.includes(encodeURIComponent(expectedHash))) {
        return Promise.resolve(jsonResponse(400, { error_description: "bad creds" }));
      }
      return Promise.resolve(jsonResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600, Key: protectedKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw.r4.local/api/sync")) return Promise.resolve(jsonResponse(200, makeSync()));
    return undefined;
  });
  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/passwords/grants")) {
      postedGrants.push(JSON.parse(fromUtf8(req.body ?? new Uint8Array())));
      return { ok: true };
    }
    return undefined;
  });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "passwords", workspace: "ws" });
  await host.settle();
  assert.equal(
    (
      await askCall(host, core, ui, 2, "password.connect", {
        workspace: "ws",
        serverUrl: "https://bw.r4.local",
        email,
        masterPassword,
        unlockMethod: "biometric",
      })
    ).ok?.status,
    "connected",
  );

  // (#2a) Schemeless uri="deploy@box.example:22" with mode="ssh" must NOT match item-wrong-cp
  push("password-request", {
    id: "req-r4-schemeless",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "deploy@box.example:22",
    uri: "deploy@box.example:22",
    reason: "SSH check",
    command: "ssh deploy@box.example",
    mode: "ssh",
    hosts: [],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  push("password-request", {
    id: "req-r4-mutate",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "Box A Key",
    uri: "deploy@a.example.com:22",
    reason: "SSH box A",
    command: "ssh deploy@a.example.com",
    mode: "ssh",
    hosts: [],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  apply(host, values);
  const rows = (v(values, 1) as { requests: { id: string; matchedItem?: { id: string } }[] }).requests;
  assert.equal(rows.find((r) => r.id === "req-r4-schemeless")?.matchedItem, undefined, "schemeless mode=ssh must reject Deploy:2222");
  assert.equal(rows.find((r) => r.id === "req-r4-mutate")?.matchedItem?.id, "item-a");

  // (#3) Vault sync changes item-a Host from a.example.com -> b.example.com (noticeFields stays ["Host"])
  hostVal = "deploy@b.example.com:22";
  assert.ok((await askCall(host, core, ui, 3, "password.sync", { workspace: "ws" })).ok);
  const mutateErr = await askCall(host, core, ui, 4, "password.approve", {
    workspace: "ws",
    request: "req-r4-mutate",
    itemId: "item-a",
    noticeFields: ["Host"],
    envFields: ["Host"],
  });
  assert.equal(mutateErr.error?.code, "password_no_match", `expected password_no_match when Host mutated A->B, got: ${JSON.stringify(mutateErr)}`);
  assert.equal(postedGrants.length, 0);
});

test("Bitwarden Round-5 (#1/#2): SSH exact host & symmetric port-22 check, tightened host field names, and non-SSH no-exclusion", () => {
  const mk = (p: Partial<BitwardenItem> & { id: string; name: string }): BitwardenItem => ({
    cipherType: 5,
    kind: "ssh_key",
    uris: [],
    fields: [],
    ...p,
  });

  // (#1) SSH rejects subdomain matches on both URI and custom fields
  const sshUriParent = mk({ id: "ssh-uri-parent", name: "Prod URI", uris: ["ssh://prod.example.com:22"] });
  const sshFieldParent = mk({
    id: "ssh-field-parent",
    name: "Prod Field",
    fields: [{ name: "Host", value: "ssh://prod.example.com:22", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([sshUriParent, sshFieldParent], { uri: "ssh://backup.prod.example.com:22", kind: "ssh_key", sshMode: true }),
    [],
  );
  assert.deepEqual(
    matchBitwardenItems([sshUriParent, sshFieldParent], { uri: "ssh://prod.example.com:22", kind: "ssh_key", sshMode: true }).map((x) => x.id),
    ["ssh-uri-parent", "ssh-field-parent"],
  );

  // (#1) SSH default port 22 applies symmetrically to both candidate and query
  const defaultPortCand = mk({
    id: "default-22",
    name: "Default 22",
    fields: [{ name: "Host", value: "ssh://deploy@box.example", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([defaultPortCand], { uri: "ssh://deploy@box.example:2222", kind: "ssh_key", sshMode: true }),
    [],
  );
  assert.deepEqual(
    matchBitwardenItems([defaultPortCand], { uri: "ssh://deploy@box.example:22", kind: "ssh_key", sshMode: true }).map((x) => x.id),
    ["default-22"],
  );

  // (#2) Non-SSH (name + HTTPS) login with no URIs and visible field config=deploy.yaml is NOT excluded
  const webLoginWithYaml = mk({
    id: "web-yaml",
    name: "Deploy Console",
    cipherType: 1,
    kind: "login",
    fields: [{ name: "config", value: "deploy.yaml", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([webLoginWithYaml], { name: "Deploy Console", uri: "https://console.example.com", kind: "login" }).map((x) => x.id),
    ["web-yaml"],
  );

  // (#2) Bare domain in non-host field (Notes/Config) neither matches nor excludes; Host/Server/Hostname and URL/user@host do
  const bareInNotes = mk({
    id: "bare-notes",
    name: "Notes Key",
    fields: [{ name: "Notes", value: "prod.example.com", hidden: false }],
  });
  const bareInHostname = mk({
    id: "bare-hostname",
    name: "Hostname Key",
    fields: [{ name: "Hostname", value: "prod.example.com", hidden: false }],
  });
  const urlInNotes = mk({
    id: "url-notes",
    name: "URL Notes Key",
    fields: [{ name: "Notes", value: "ssh://deploy@prod.example.com", hidden: false }],
  });
  const userHostInNotes = mk({
    id: "userhost-notes",
    name: "UserHost Notes Key",
    fields: [{ name: "Notes", value: "deploy@prod.example.com", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([bareInNotes], { uri: "ssh://deploy@prod.example.com", kind: "ssh_key", sshMode: true }),
    [],
  );
  assert.deepEqual(
    matchBitwardenItems([bareInHostname, urlInNotes, userHostInNotes], { uri: "ssh://deploy@prod.example.com", kind: "ssh_key", sshMode: true })
      .map((x) => x.id)
      .sort(),
    ["bare-hostname", "url-notes", "userhost-notes"],
  );
  // Non-host field containing another dotted token does NOT trigger SSH conflict exclusion
  const sshConfigYaml = mk({
    id: "ssh-config-yaml",
    name: "Bastion Key",
    fields: [{ name: "Config", value: "deploy.yaml", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([sshConfigYaml], { name: "Bastion Key", uri: "ssh://deploy@prod.example.com", kind: "ssh_key", sshMode: true }).map((x) => x.id),
    ["ssh-config-yaml"],
  );
  // Host/Server/Hostname field with a different host DOES trigger SSH conflict exclusion
  const sshWrongHostname = mk({
    id: "ssh-wrong-hostname",
    name: "Bastion Key",
    fields: [{ name: "Server", value: "other.example.com", hidden: false }],
  });
  assert.deepEqual(
    matchBitwardenItems([sshWrongHostname], { name: "Bastion Key", uri: "ssh://deploy@prod.example.com", kind: "ssh_key", sshMode: true }),
    [],
  );
});

test("Bitwarden write primitives: sshKeyFingerprint, buildCreateCipherBody (token/login/ssh_key), createFolder, createCipher", async () => {
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 11 + 7) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  let seq = 1;
  const detRandom = (buf: Uint8Array) => {
    for (let i = 0; i < buf.length; i++) buf[i] = (seq++ * 31) & 0xff;
  };

  // OpenSSH public key fingerprint (SHA256:<unpadded base64 of decoded key blob>)
  const keyBlob = new Uint8Array([0, 0, 0, 11, ...utf8("ssh-ed25519"), 0, 0, 0, 32, ...new Uint8Array(32).fill(0x42)]);
  const pubLine = `ssh-ed25519 ${base64(keyBlob)} alice@devbox`;
  const expectedFp = `SHA256:${base64(sha256(keyBlob)).replace(/=+$/, "")}`;
  assert.equal(sshKeyFingerprint(pubLine), expectedFp);
  assert.equal(sshKeyFingerprint("not-a-valid-key"), null);
  assert.equal(sshKeyFingerprint(""), null);

  // 1) Token -> Login cipher (type 1) with per-item cipherKey
  const tokenInput = {
    kind: "token" as const,
    name: "GitHub OAuth Secret",
    password: "ghs_super_secret_token",
    uri: "https://github.com/settings/apps",
    notes: "Generated for sayu-bot",
    folderId: "folder-1",
  };
  const tokenBody = buildCreateCipherBody(tokenInput, userKey, detRandom) as {
    type: number;
    folderId: string | null;
    key: string;
    name: string;
    notes: string | null;
    login?: { username: string | null; password: string | null; totp: string | null; uris: { uri: string }[] };
  };
  assert.equal(tokenBody.type, 1);
  assert.equal(tokenBody.folderId, "folder-1");
  assert.ok(typeof tokenBody.key === "string" && tokenBody.key.startsWith("2."));
  const tokenKey = decryptCipherKey(tokenBody.key, userKey);
  assert.equal(decryptEncString(tokenBody.name, tokenKey), "GitHub OAuth Secret");
  assert.equal(decryptEncString(tokenBody.notes!, tokenKey), "Generated for sayu-bot");
  assert.equal(tokenBody.login?.username, null);
  assert.equal(tokenBody.login?.totp, null);
  assert.equal(decryptEncString(tokenBody.login!.password!, tokenKey), "ghs_super_secret_token");
  assert.equal(tokenBody.login?.uris?.length, 1);
  assert.equal(decryptEncString(tokenBody.login!.uris[0]!.uri, tokenKey), "https://github.com/settings/apps");

  // 2) Login -> Login cipher (type 1) with username, password, totp, multiple uris
  const loginBody = buildCreateCipherBody(
    {
      kind: "login",
      name: "Staging Console",
      username: "admin@staging.test",
      password: "pw-staging-value",
      totp: "JBSWY3DPEHPK3PXP",
      uris: ["https://staging.test/login", "https://api.staging.test"],
    },
    userKey,
    detRandom,
  ) as {
    type: number;
    key: string;
    login: { username: string; password: string; totp: string; uris: { uri: string }[] };
  };
  assert.equal(loginBody.type, 1);
  const loginKey = decryptCipherKey(loginBody.key, userKey);
  assert.equal(decryptEncString(loginBody.login.username, loginKey), "admin@staging.test");
  assert.equal(decryptEncString(loginBody.login.password, loginKey), "pw-staging-value");
  assert.equal(decryptEncString(loginBody.login.totp, loginKey), "JBSWY3DPEHPK3PXP");
  assert.deepEqual(
    loginBody.login.uris.map((u) => decryptEncString(u.uri, loginKey)),
    ["https://staging.test/login", "https://api.staging.test"],
  );

  // 3) SSH Key -> SSH Key cipher (type 5)
  const sshBody = buildCreateCipherBody(
    {
      kind: "ssh_key",
      name: "Deploy Key",
      sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
      sshPublicKey: pubLine,
      notes: "Production deploy key",
    },
    userKey,
    detRandom,
  ) as {
    type: number;
    login?: unknown;
    key: string;
    sshKey: { privateKey: string; publicKey: string; keyFingerprint: string };
  };
  assert.equal(sshBody.type, 5);
  assert.equal(sshBody.login, undefined);
  const sshKey = decryptCipherKey(sshBody.key, userKey);
  assert.equal(decryptEncString(sshBody.sshKey.privateKey, sshKey), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n");
  assert.equal(decryptEncString(sshBody.sshKey.publicKey, sshKey), pubLine);
  assert.equal(decryptEncString(sshBody.sshKey.keyFingerprint, sshKey), expectedFp);

  // 4) createFolder & createCipher HTTP calls
  const urls = normalizeBitwardenUrls("https://bw.example.test");
  const seen: { method: string; url: string; auth?: string; body: Record<string, unknown> }[] = [];
  const fakeHost = {
    fetch: (req: { method: string; url: string; headers?: readonly [string, string][]; body?: Uint8Array }) => {
      const parsed = JSON.parse(fromUtf8(req.body ?? new Uint8Array())) as Record<string, unknown>;
      const auth = req.headers?.find(([k]) => k.toLowerCase() === "authorization")?.[1];
      seen.push({ method: req.method, url: req.url, auth, body: parsed });
      if (req.url.endsWith("/api/folders")) return Effect.succeed(jsonResponse(200, { id: "fld-new", name: parsed.name }));
      if (req.url.endsWith("/api/ciphers")) return Effect.succeed(jsonResponse(200, { id: "cph-new" }));
      return Effect.succeed(jsonResponse(404, { error: "not found" }));
    },
  } as unknown as Parameters<typeof createFolder>[0];

  const folder = await Effect.runPromise(createFolder(fakeHost, urls, "tok-abc", userKey, "still.fail", detRandom));
  assert.equal(folder.id, "fld-new");
  assert.equal(folder.name, "still.fail");
  assert.equal(seen[0]!.url, "https://bw.example.test/api/folders");
  assert.equal(seen[0]!.auth, "Bearer tok-abc");
  assert.equal(decryptEncString(seen[0]!.body.name as string, userKey), "still.fail");

  const created = await Effect.runPromise(createCipher(fakeHost, urls, "tok-abc", userKey, tokenInput, detRandom));
  assert.equal(created.id, "cph-new");
  assert.equal(seen[1]!.url, "https://bw.example.test/api/ciphers");
  assert.equal(seen[1]!.auth, "Bearer tok-abc");
});

test("password.saveFromVault: saves built-in vault items and secret_save requests into Bitwarden without exposing plaintext", async () => {
  const email = "dana@example.com";
  const masterPassword = "dana-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 5 + 9) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(masterKey), new Uint8Array(16).fill(0x11));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x12));

  const secureStore = new Map<string, Uint8Array>();
  let biometricAsks = 0;
  let onBiometric: (() => Promise<void>) | null = null;

  // Build local vault box key + encrypted vault + plain vault item + pending secret_save requests
  const boxPriv = new Uint8Array(32).fill(0x55);
  const boxPub = boxPublic(boxPriv);
  const vaultKey = new Uint8Array(32).fill(0x66);
  const vaultId = "v_01JASAVE000000000000000000";
  const sshItemId = "i_01JASAVE000000000000000099";
  const sshPub = `ssh-ed25519 ${base64(new Uint8Array([0, 0, 0, 11, ...utf8("ssh-ed25519"), 0, 0, 0, 32, ...new Uint8Array(32).fill(0x77)]))} dana@dev`;
  const sshPriv = "-----BEGIN OPENSSH PRIVATE KEY-----\ndana-key\n-----END OPENSSH PRIVATE KEY-----\n";

  // Bitwarden server state
  const bwFolders: Array<{ id: string; name: string }> = [{ id: "f-sf", name: enc("still.fail") }];
  const bwCreatedFolders: Array<{ id: string; name: string }> = [];
  const bwCreatedCiphers: Array<Record<string, unknown>> = [];
  let failCipher401Once = false;
  let failCipher500Once = false;
  let onFolderPost: (() => Promise<void>) | null = null;
  let refreshCount = 0;
  let activeAccessToken = "bw-tok-1";
  let stationVaultSavesCalled = 0;

  let signer!: Signer;
  let boxCert!: Record<string, unknown>;
  let encryptedVault!: Record<string, unknown>;
  let encryptedSshItem!: Record<string, unknown>;
  let plainItems: Record<string, unknown>[] = [];
  let vaultRequests: Record<string, unknown>[] = [];

  const { host, core } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key, opts) =>
        Effect.promise(async () => {
          if (opts?.user) {
            biometricAsks += 1;
            if (onBiometric) await onBiometric();
          }
          return secureStore.get(key) ?? null;
        });
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () =>
        Effect.promise(async () => {
          biometricAsks += 1;
          if (onBiometric) await onBiometric();
        });
    },
  );
  signer = await Effect.runPromise(Signer.make(host));
  const deviceId = "ab".repeat(32);
  const genesisRaw = next("ws", null, 1000, "genesis", {
    owner: "me",
    origins: ["https://stillfail.test"],
    rp_id: "stillfail.test",
    cloud_keys: {},
    members: [{ sub: "me", email, role: "owner" }],
    devices: [{ id: deviceId, sub: "me", kind: "app", label: "this", sign_key: signer.id }],
    passkeys: [],
    stations: [],
    gateways: [],
  });
  const genesis: Entry = {
    ...genesisRaw,
    sig: {
      key: signer.id,
      alg: "Ed25519",
      sig: signer.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...fromHex(entryHash(genesisRaw))])),
    },
  };
  core.inner.data.put("lock", "ws", {
    head: { seq: 0, hash: entryHash(genesis), genesis: entryHash(genesis) },
    entries: [genesis],
    requests: [],
  });
  core.inner.syncWorkspaceAuth?.("ws");
  secureStore.set(BOX_KEY, boxPriv);
  secureStore.set(BOX_PUB, utf8(boxPub));

  boxCert = sign(
    { v: 1 as const, ws: "ws", device: deviceId, box: boxPub, at: 1000 },
    TAG.box,
    signer,
  );
  encryptedVault = sign(
    {
      v: 1 as const,
      ws: "ws",
      id: vaultId,
      seq: 0,
      owner: "me",
      name: "Personal",
      members: ["me"],
      epoch: 0,
      keys: [
        {
          cert: boxCert,
          wrapped: sealWith(boxPub, vaultKey, keyContext("ws", vaultId, 0), new Uint8Array(32).fill(0x21)),
        },
      ],
      at: 1000,
    },
    TAG.vault,
    signer,
  );
  const encSshPayload = encryptWith(
    vaultKey,
    utf8(
      JSON.stringify({
        name: "Prod SSH",
        kind: "ssh_key",
        fields: { private_key: sshPriv, public_key: sshPub },
        domains: [],
        notes: "Primary prod key",
      }),
    ),
    itemContext("ws", vaultId, sshItemId, 0, 0),
    new Uint8Array(12).fill(0x31),
  );
  encryptedSshItem = sign(
    {
      v: 1 as const,
      ws: "ws",
      vault: vaultId,
      id: sshItemId,
      version: 0,
      epoch: 0,
      listing: {
        name: "Prod SSH",
        kind: "ssh_key",
        about: "Primary prod key",
        hosts: [],
        modes: ["ssh"],
      },
      ct: encSshPayload,
      at: 1000,
    },
    TAG.item,
    signer,
  );
  plainItems = [
    {
      id: "it-plain-login",
      version: 0,
      deleted: false,
      owner: email,
      kind: "login",
      name: "GitHub Admin",
      notes: "",
      listing: {
        name: "GitHub Admin",
        kind: "login",
        about: "Org admin login",
        hosts: ["github.com"],
        modes: ["proxy"],
        env: "",
      },
      fields: {
        username: "dana-admin",
        password: "super-secret-login-pw",
        totp: "JBSWY3DPEHPK3PXP",
      },
      at: 1000,
    },
  ];
  vaultRequests = [
    {
      id: "req-sealed-tok",
      ws: "ws",
      status: "pending",
      vault: vaultId,
      item: "i_01JASAVE000000000000000001",
      session: "ember:s",
      chat: "7",
      mode: "proxy",
      hosts: ["api.github.com"],
      reason: "Save GitHub OAuth secret",
      box: "",
      owner: email,
      save: {
        name: "sayu-bot OAuth Secret",
        kind: "token",
        about: "GitHub App OAuth client secret",
        hosts: ["api.github.com"],
        modes: ["proxy"],
        env: "GITHUB_CLIENT_SECRET",
      },
      sealed: [
        {
          device: deviceId,
          box: boxPub,
          secret: sealWith(
            boxPub,
            utf8(JSON.stringify({ value: "gho_once_only_secret_999" })),
            saveContext("ws", "req-sealed-tok"),
            new Uint8Array(32).fill(0x41),
          ),
        },
      ],
      at: 2000,
    },
    {
      id: "req-typed-tok",
      ws: "ws",
      status: "pending",
      vault: vaultId,
      item: "i_01JASAVE000000000000000002",
      session: "ember:s",
      chat: "7",
      mode: "proxy",
      hosts: ["api.stripe.com"],
      reason: "Save Stripe test key",
      box: "",
      owner: email,
      save: {
        name: "Typed Stripe Key",
        kind: "token",
        about: "Stripe test key",
        hosts: ["api.stripe.com"],
        modes: ["proxy"],
        env: "STRIPE_KEY",
        typed: true,
      },
      at: 2001,
    },
    {
      id: "req-file",
      ws: "ws",
      status: "pending",
      vault: vaultId,
      item: "i_01JASAVE000000000000000003",
      session: "ember:s",
      chat: "7",
      mode: "file",
      hosts: [],
      reason: "Save kubeconfig",
      box: "",
      owner: email,
      save: {
        name: "Kubeconfig",
        kind: "file",
        about: "Cluster kubeconfig",
        hosts: [],
        modes: ["file"],
        env: "KUBECONFIG",
      },
      sealed: [
        {
          device: deviceId,
          box: boxPub,
          secret: sealWith(
            boxPub,
            utf8(JSON.stringify({ file: "yaml-content" })),
            saveContext("ws", "req-file"),
            new Uint8Array(32).fill(0x42),
          ),
        },
      ],
      at: 2002,
    },
  ];

  // Register station vault routes
  stationReplies(host, (req) => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    const [route, query] = path.split("?");
    if (req.method === "GET" && route === "/vault/plain") {
      return { items: plainItems.map(({ fields: _, ...rest }) => rest), locked: false };
    }
    if (req.method === "GET" && route === "/vault/plain/item") {
      const id = new URLSearchParams(query).get("id") ?? "";
      return { item: plainItems.find((i) => i.id === id) };
    }
    if (req.method === "GET" && route === "/vault/vaults") {
      return { vaults: [encryptedVault] };
    }
    if (req.method === "GET" && route === "/vault/items") {
      return { items: [encryptedSshItem] };
    }
    if (req.method === "GET" && route === "/vault/boxes") {
      return { boxes: [boxCert] };
    }
    if (req.method === "GET" && route === "/vault/requests") {
      return { requests: vaultRequests };
    }
    if (req.method === "GET" && route === "/vault/uses") {
      return { uses: [] };
    }
    if (req.method === "GET" && route === "/vault/asks") {
      return { asks: [] };
    }
    if (req.method === "POST" && route === "/vault/saves") {
      stationVaultSavesCalled += 1;
      return { ok: true };
    }
    return undefined;
  });

  // Register fake Bitwarden server
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.save.test/identity/accounts/prelogin")) {
      return Promise.resolve(jsonResponse(200, kdf));
    }
    if (req.url.startsWith("https://bw.save.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (form.includes("grant_type=refresh_token")) {
        refreshCount += 1;
        activeAccessToken = `bw-tok-refreshed-${refreshCount}`;
        return Promise.resolve(
          jsonResponse(200, {
            access_token: activeAccessToken,
            refresh_token: "bw-ref-1",
            expires_in: 3600,
          }),
        );
      }
      if (!form.includes(encodeURIComponent(expectedHash))) {
        return Promise.resolve(jsonResponse(400, { error_description: "invalid credentials" }));
      }
      return Promise.resolve(
        jsonResponse(200, {
          access_token: activeAccessToken,
          refresh_token: "bw-ref-1",
          expires_in: 3600,
          Key: protectedKey,
          Kdf: 0,
          KdfIterations: 5000,
        }),
      );
    }
    if (req.url.startsWith("https://bw.save.test/api/sync")) {
      return Promise.resolve(
        jsonResponse(200, {
          profile: { email, key: protectedKey },
          folders: bwFolders,
          ciphers: [],
        }),
      );
    }
    if (req.method === "POST" && req.url === "https://bw.save.test/api/folders") {
      return (async () => {
        if (onFolderPost) await onFolderPost();
        const auth = req.headers?.find(([k]) => k.toLowerCase() === "authorization")?.[1];
        if (auth !== `Bearer ${activeAccessToken}`) {
          return jsonResponse(401, { message: "unauthorized" });
        }
        const parsed = JSON.parse(fromUtf8(req.body ?? new Uint8Array())) as { name: string };
        const created = { id: `f-created-${bwCreatedFolders.length + 1}`, name: parsed.name };
        bwCreatedFolders.push(created);
        bwFolders.push(created);
        return jsonResponse(200, created);
      })();
    }
    if (req.method === "POST" && req.url === "https://bw.save.test/api/ciphers") {
      if (failCipher500Once) {
        failCipher500Once = false;
        return Promise.resolve(jsonResponse(500, { ErrorModel: { Message: "Vault quota exceeded" } }));
      }
      if (failCipher401Once) {
        failCipher401Once = false;
        return Promise.resolve(jsonResponse(401, { message: "token expired" }));
      }
      const auth = req.headers?.find(([k]) => k.toLowerCase() === "authorization")?.[1];
      if (auth !== `Bearer ${activeAccessToken}`) {
        return Promise.resolve(jsonResponse(401, { message: "unauthorized" }));
      }
      const parsed = JSON.parse(fromUtf8(req.body ?? new Uint8Array())) as Record<string, unknown>;
      bwCreatedCiphers.push(parsed);
      return Promise.resolve(jsonResponse(200, { id: `c-created-${bwCreatedCiphers.length}` }));
    }
    return undefined;
  });

  const ui = core.connect();
  // Subscribe to vaults + vaultItems topics so held plain/encrypted items are hydrated
  subscribe(core, ui, 200, { topic: "vaults", workspace: "ws" });
  await host.time.pass(100);
  subscribe(core, ui, 201, { topic: "vaultItems", workspace: "ws", vault: vaultId });
  await host.time.pass(100);
  await host.settle();

  // Enable & connect Bitwarden
  await askCall(host, core, ui, 1, "password.setEnabled", { workspace: "ws", enabled: true });
  const conn = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw.save.test",
    email,
    masterPassword,
  });
  assert.equal(conn.ok?.status, "connected");

  // 1) Save plain vault login item reusing existing folder case-insensitively ("STILL.FAIL" -> "f-sf")
  const savePlain = await askCall(host, core, ui, 3, "password.saveFromVault", {
    workspace: "ws",
    item: "it-plain-login",
    vault: "plain",
    folder: "STILL.FAIL",
  });
  assert.equal(savePlain.error, undefined, JSON.stringify(savePlain.error));
  assert.equal(savePlain.ok?.itemId, "c-created-1");
  assert.equal(savePlain.ok?.name, "GitHub Admin");
  assert.equal(savePlain.ok?.folderId, "f-sf");
  assert.equal(savePlain.ok?.folder, "still.fail");
  assert.equal(JSON.stringify(savePlain.ok).includes("super-secret-login-pw"), false);
  assert.equal(bwCreatedFolders.length, 0);
  const c1 = bwCreatedCiphers[0] as { type: number; folderId?: string; key: string; name: string; notes?: string; login: { username: string; password: string; totp: string; uris: { uri: string; uriChecksum?: string }[] } };
  assert.equal(c1.type, 1);
  assert.equal(c1.folderId, "f-sf");
  const c1Key = decryptCipherKey(c1.key, userKey);
  assert.equal(decryptEncString(c1.name, c1Key), "GitHub Admin");
  assert.equal(decryptEncString(c1.login.username, c1Key), "dana-admin");
  assert.equal(decryptEncString(c1.login.password, c1Key), "super-secret-login-pw");
  assert.equal(decryptEncString(c1.login.totp, c1Key), "JBSWY3DPEHPK3PXP");
  assert.equal(decryptEncString(c1.login.uris[0]!.uri, c1Key), "https://github.com");
  assert.equal(
    decryptEncString(c1.login.uris[0]!.uriChecksum!, c1Key),
    Buffer.from(sha256(utf8("https://github.com"))).toString("base64"),
  );
  assert.equal(decryptEncString(c1.notes!, c1Key), "Org admin login");

  // 2) Save encrypted vault SSH key into a brand-new folder "Prod Keys"
  const saveSsh = await askCall(host, core, ui, 4, "password.saveFromVault", {
    workspace: "ws",
    item: sshItemId,
    vault: vaultId,
    folder: "Prod Keys",
  });
  assert.equal(saveSsh.error, undefined, JSON.stringify(saveSsh.error));
  assert.equal(saveSsh.ok?.itemId, "c-created-2");
  assert.equal(saveSsh.ok?.folderId, "f-created-1");
  assert.equal(saveSsh.ok?.folder, "Prod Keys");
  assert.equal(JSON.stringify(saveSsh.ok).includes("dana-key"), false);
  assert.equal(bwCreatedFolders.length, 1);
  assert.equal(decryptEncString(bwCreatedFolders[0]!.name, userKey), "Prod Keys");
  const c2 = bwCreatedCiphers[1] as { type: number; folderId?: string; key: string; name: string; sshKey: { privateKey: string; publicKey: string; keyFingerprint: string } };
  assert.equal(c2.type, 5);
  assert.equal(c2.folderId, "f-created-1");
  const c2Key = decryptCipherKey(c2.key, userKey);
  assert.equal(decryptEncString(c2.sshKey.privateKey, c2Key), sshPriv);
  assert.equal(decryptEncString(c2.sshKey.publicKey, c2Key), sshPub);
  assert.equal(decryptEncString(c2.sshKey.keyFingerprint, c2Key), sshKeyFingerprint(sshPub));

  // 3) Save pending sealed secret_save request with custom overrides + 401 refresh retry
  failCipher401Once = true;
  const saveSealed = await askCall(host, core, ui, 5, "password.saveFromVault", {
    workspace: "ws",
    request: "req-sealed-tok",
    name: "sayu-bot OAuth (Prod)",
    uri: "https://github.com/settings/apps/sayu-bot",
    notes: "Rotated Dec 2026",
  });
  assert.equal(saveSealed.error, undefined, JSON.stringify(saveSealed.error));
  assert.equal(saveSealed.ok?.itemId, "c-created-3");
  assert.equal(saveSealed.ok?.name, "sayu-bot OAuth (Prod)");
  assert.equal(JSON.stringify(saveSealed.ok).includes("gho_once_only_secret_999"), false);
  assert.equal(refreshCount, 1);
  assert.equal(stationVaultSavesCalled, 0, "pure client-side Bitwarden save must not write to built-in vault");
  const c3 = bwCreatedCiphers[2] as { type: number; key: string; name: string; notes?: string; login: { password: string; uris: { uri: string }[] } };
  const c3Key = decryptCipherKey(c3.key, userKey);
  assert.equal(decryptEncString(c3.name, c3Key), "sayu-bot OAuth (Prod)");
  assert.equal(decryptEncString(c3.login.password, c3Key), "gho_once_only_secret_999");
  assert.equal(decryptEncString(c3.login.uris[0]!.uri, c3Key), "https://github.com/settings/apps/sayu-bot");
  assert.equal(decryptEncString(c3.notes!, c3Key), "Rotated Dec 2026");

  // 4) Save pending typed secret_save request
  const saveTyped = await askCall(host, core, ui, 6, "password.saveFromVault", {
    workspace: "ws",
    request: "req-typed-tok",
    typed: { secret: "sk_test_typed_secret" },
  });
  assert.equal(saveTyped.error, undefined, JSON.stringify(saveTyped.error));
  assert.equal(saveTyped.ok?.itemId, "c-created-4");
  const c4 = bwCreatedCiphers[3] as { key: string; login: { password: string } };
  assert.equal(decryptEncString(c4.login.password, decryptCipherKey(c4.key, userKey)), "sk_test_typed_secret");

  // Local cache was updated with all 4 saved items and the newly created folder
  const stAfter = await askCall(host, core, ui, 7, "password.state", { workspace: "ws" });
  assert.equal(stAfter.ok?.itemCount, 4);
  assert.deepEqual(stAfter.ok?.folders, ["Prod Keys", "still.fail"]);

  // 5) Unsupported kind (`file`) fails BEFORE asking biometric
  const asksBeforeFile = biometricAsks;
  const saveFile = await askCall(host, core, ui, 8, "password.saveFromVault", {
    workspace: "ws",
    request: "req-file",
  });
  assert.equal(saveFile.error?.code, "password_unsupported_kind");
  assert.equal(biometricAsks, asksBeforeFile);

  // 6) Concurrent lock during vault biometric aborts cleanly and makes ZERO Bitwarden writes
  await askCall(host, core, ui, 90, "vault.lock", { workspace: "ws" });
  const ciphersBeforeRace = bwCreatedCiphers.length;
  onBiometric = async () => {
    onBiometric = null;
    await askCall(host, core, ui, 91, "password.lock", { workspace: "ws" });
  };
  call(core, ui, 9, "password.saveFromVault", { workspace: "ws", request: "req-sealed-tok" });
  const raceIdx = () => host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 9 && ("ok" in (m as object) || "error" in (m as object)));
  for (let i = 0; i < 10 && raceIdx() < 0; i++) await host.settle();
  assert.ok(raceIdx() >= 0);
  const [[, raceReply]] = host.emitted.splice(raceIdx(), 1);
  assert.equal((raceReply as { error?: { code: string } }).error?.code, "password_locked");
  assert.equal(bwCreatedCiphers.length, ciphersBeforeRace);

  // 7) Locked Bitwarden fails BEFORE prompting vault biometric
  const asksWhileLocked = biometricAsks;
  const saveLocked = await askCall(host, core, ui, 10, "password.saveFromVault", {
    workspace: "ws",
    request: "req-sealed-tok",
  });
  assert.equal(saveLocked.error?.code, "password_locked");
  assert.equal(biometricAsks, asksWhileLocked);

  // Unlock Bitwarden again for review-fix fence/cache/binding checks
  await askCall(host, core, ui, 11, "password.unlock", { workspace: "ws", masterPassword });

  // 8) (Should fix #8) createFolder succeeds, createCipher fails with 500 -> folder STILL cached & published in state
  failCipher500Once = true;
  const failSave = await askCall(host, core, ui, 12, "password.saveFromVault", {
    workspace: "ws",
    item: "it-plain-login",
    vault: "plain",
    folder: "Orphan Folder",
  });
  assert.equal(failSave.error?.code, "password_save_failed");
  assert.match(failSave.error?.message ?? "", /Vault quota exceeded/);
  const stAfterFolderFail = await askCall(host, core, ui, 13, "password.state", { workspace: "ws" });
  assert.ok((stAfterFolderFail.ok?.folders as string[]).includes("Orphan Folder"));

  // 9) (Should fix #6) Built-in vault.lock mid-flight during createFolder aborts BEFORE createCipher with auth_stale
  const ciphersBeforeLock = bwCreatedCiphers.length;
  let releaseFolder!: () => void;
  const folderHeld = new Promise<void>((r) => {
    releaseFolder = r;
  });
  let folderStarted!: () => void;
  const waitFolderStart = new Promise<void>((r) => {
    folderStarted = r;
  });
  onFolderPost = async () => {
    onFolderPost = null;
    folderStarted();
    await folderHeld;
  };
  call(core, ui, 14, "password.saveFromVault", {
    workspace: "ws",
    item: sshItemId,
    vault: vaultId,
    folder: "MidLock Folder",
  });
  await waitFolderStart;
  const lockRes = await askCall(host, core, ui, 50, "vault.lock", { workspace: "ws" });
  assert.equal(lockRes.error, undefined);
  releaseFolder();
  await host.settle();
  const lockMidIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 14 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(lockMidIdx >= 0, "expected answer for mid-flight saveFromVault");
  const lockMid = host.emitted.splice(lockMidIdx, 1)[0]![1] as { error?: { code: string; message: string } };
  assert.equal(lockMid.error?.code, "auth_stale");
  assert.equal(bwCreatedCiphers.length, ciphersBeforeLock, "createCipher must not run after built-in vault.lock");
  const stAfterMidLock = await askCall(host, core, ui, 15, "password.state", { workspace: "ws" });
  assert.ok((stAfterMidLock.ok?.folders as string[]).includes("MidLock Folder"));

  // 10) (Must fix #1) Credentials stored for another serverUrl/email are rejected instead of used on token refresh
  secureStore.set(
    "pw-bw-creds",
    utf8(JSON.stringify({ refreshToken: "rt-other", serverUrl: "https://evil.other", email: "other@example.com" })),
  );
  await host.time.pass(4000 * 1000);
  // Re-unlock after idle lock (accessToken cleared, forcing ensureAccessToken to read pw-bw-creds)
  const refreshesBefore = refreshCount;
  const mismatch = await askCall(host, core, ui, 16, "password.unlock", { workspace: "ws", masterPassword });
  assert.equal(mismatch.error?.code, "password_corrupt");
  assert.equal(refreshCount, refreshesBefore, "must not refresh using credentials bound to a different server/account");

  core.close();
});

test("buildCreateCipherBody prepends trimmed uri with dedupe, trims totp, and sets uriChecksum", () => {
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 19 + 5) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const built = buildCreateCipherBody(
    {
      kind: "login",
      name: "Dedupe Login",
      password: "pw",
      totp: "  JBSWY3DPEHPK3PXP  ",
      uri: "  https://primary.example  ",
      uris: ["https://secondary.example", "https://primary.example", "https://secondary.example"],
    },
    userKey,
    (n) => new Uint8Array(n).fill(0x33),
  ) as { key: string; login: { totp: string; uris: { uri: string; uriChecksum: string }[] } };
  const ck = decryptCipherKey(built.key, userKey);
  assert.equal(decryptEncString(built.login.totp, ck), "JBSWY3DPEHPK3PXP");
  assert.deepEqual(
    built.login.uris.map((u) => decryptEncString(u.uri, ck)),
    ["https://primary.example", "https://secondary.example"],
  );
  assert.deepEqual(
    built.login.uris.map((u) => decryptEncString(u.uriChecksum, ck)),
    [
      Buffer.from(sha256(utf8("https://primary.example"))).toString("base64"),
      Buffer.from(sha256(utf8("https://secondary.example"))).toString("base64"),
    ],
  );
});

test("password.connect replacing an unlocked connection locks immediately, fences overlapping saveFromVault, and isolates tokens", async () => {
  const emailA = "alice@example.com";
  const passA = "alice-master-pw";
  const kdfA = { kdf: 0 as const, kdfIterations: 5000 };
  const mkA = deriveMasterKey(passA, emailA, kdfA);
  const hashA = deriveMasterPasswordHash(mkA, passA);
  const rawKeyA = new Uint8Array(64).fill(0x1a);
  const userKeyA = splitSymmetricKey(rawKeyA);
  const protKeyA = encryptEncString(rawKeyA, stretchMasterKey(mkA), new Uint8Array(16).fill(0x21));

  const emailB = "bob@example.com";
  const passB = "bob-master-pw";
  const kdfB = { kdf: 0 as const, kdfIterations: 5000 };
  const mkB = deriveMasterKey(passB, emailB, kdfB);
  const hashB = deriveMasterPasswordHash(mkB, passB);
  const rawKeyB = new Uint8Array(64).fill(0x2b);
  const userKeyB = splitSymmetricKey(rawKeyB);
  const protKeyB = encryptEncString(rawKeyB, stretchMasterKey(mkB), new Uint8Array(16).fill(0x22));

  const secureStore = new Map<string, Uint8Array>();
  const ciphersA: Array<{ auth: string; body: Record<string, unknown> }> = [];
  const ciphersB: Array<{ auth: string; body: Record<string, unknown> }> = [];

  let onFolderPostA: (() => Promise<void>) | null = null;
  let onPreloginB: (() => Promise<void>) | null = null;
  let onPreloginStale: (() => Promise<void>) | null = null;

  const { host, core } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );
  const signer = await Effect.runPromise(Signer.make(host));
  const deviceId = "cd".repeat(32);
  const genesisRaw = next("ws", null, 1000, "genesis", {
    owner: "me",
    origins: ["https://stillfail.test"],
    rp_id: "stillfail.test",
    cloud_keys: {},
    members: [{ sub: "me", email: emailA, role: "owner" }],
    devices: [{ id: deviceId, sub: "me", kind: "app", label: "this", sign_key: signer.id }],
    passkeys: [],
    stations: [],
    gateways: [],
  });
  const genesis: Entry = {
    ...genesisRaw,
    sig: {
      key: signer.id,
      alg: "Ed25519",
      sig: signer.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...fromHex(entryHash(genesisRaw))])),
    },
  };
  core.inner.data.put("lock", "ws", {
    head: { seq: 0, hash: entryHash(genesis), genesis: entryHash(genesis) },
    entries: [genesis],
    requests: [],
  });
  core.inner.syncWorkspaceAuth?.("ws");

  const plainItem = {
    id: "it-plain-overlap",
    ws: "ws",
    name: "Deploy Token",
    kind: "token",
    about: "CI token",
    hosts: ["api.example.com"],
    modes: ["proxy"],
    env: "DEPLOY_TOKEN",
    fields: { value: "tok_secret_value_123" },
    at: 1000,
  };
  stationReplies(host, (req) => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    const [route] = path.split("?");
    if (req.method === "GET" && route === "/vault/plain") return { items: [{ ...plainItem, fields: undefined }], locked: false };
    if (req.method === "GET" && route === "/vault/plain/item") return { item: plainItem };
    if (req.method === "GET" && route === "/vault/vaults") return { vaults: [] };
    if (req.method === "GET" && route === "/vault/items") return { items: [] };
    if (req.method === "GET" && route === "/vault/boxes") return { boxes: [] };
    if (req.method === "GET" && route === "/vault/requests") return { requests: [] };
    if (req.method === "GET" && route === "/vault/uses") return { uses: [] };
    if (req.method === "GET" && route === "/vault/asks") return { asks: [] };
    return undefined;
  });

  stationLater(host, (req) => {
    // Bitwarden server A
    if (req.url.startsWith("https://bw-a.test/identity/accounts/prelogin")) {
      return (async () => {
        if (onPreloginStale) await onPreloginStale();
        return jsonResponse(200, kdfA);
      })();
    }
    if (req.url.startsWith("https://bw-a.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(hashA))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-a", refresh_token: "rt-a", expires_in: 3600, Key: protKeyA, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-a.test/api/sync")) {
      return Promise.resolve(jsonResponse(200, { profile: { email: emailA, key: protKeyA }, folders: [], ciphers: [] }));
    }
    if (req.method === "POST" && req.url === "https://bw-a.test/api/folders") {
      return (async () => {
        if (onFolderPostA) await onFolderPostA();
        return jsonResponse(200, { id: "fa-1", name: JSON.parse(fromUtf8(req.body ?? new Uint8Array())).name });
      })();
    }
    if (req.method === "POST" && req.url === "https://bw-a.test/api/ciphers") {
      const auth = req.headers?.find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
      ciphersA.push({ auth, body: JSON.parse(fromUtf8(req.body ?? new Uint8Array())) });
      return Promise.resolve(jsonResponse(200, { id: `ca-${ciphersA.length}` }));
    }

    // Bitwarden server B
    if (req.url.startsWith("https://bw-b.test/identity/accounts/prelogin")) {
      return (async () => {
        if (onPreloginB) await onPreloginB();
        return jsonResponse(200, kdfB);
      })();
    }
    if (req.url.startsWith("https://bw-b.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(hashB))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-b", refresh_token: "rt-b", expires_in: 3600, Key: protKeyB, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-b.test/api/sync")) {
      return Promise.resolve(jsonResponse(200, { profile: { email: emailB, key: protKeyB }, folders: [], ciphers: [] }));
    }
    if (req.method === "POST" && req.url === "https://bw-b.test/api/folders") {
      return Promise.resolve(jsonResponse(200, { id: "fb-1", name: JSON.parse(fromUtf8(req.body ?? new Uint8Array())).name }));
    }
    if (req.method === "POST" && req.url === "https://bw-b.test/api/ciphers") {
      const auth = req.headers?.find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
      ciphersB.push({ auth, body: JSON.parse(fromUtf8(req.body ?? new Uint8Array())) });
      return Promise.resolve(jsonResponse(200, { id: `cb-${ciphersB.length}` }));
    }
    return undefined;
  });

  const ui = core.connect();
  subscribe(core, ui, 200, { topic: "vaults", workspace: "ws" });
  await host.time.pass(100);
  await host.settle();

  // 1) Connect to A
  const connA = await askCall(host, core, ui, 1, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-a.test",
    authMode: "password",
    email: emailA,
    masterPassword: passA,
    unlockMethod: "password",
  });
  assert.equal(connA.error, undefined, JSON.stringify(connA.error));
  const stA = await askCall(host, core, ui, 2, "password.state", { workspace: "ws" });
  assert.equal(stA.ok?.unlocked, true);
  assert.equal(stA.ok?.serverUrl, "https://bw-a.test");
  const epochA = stA.ok?.unlockEpoch as number;

  // 2) Start saveFromVault against A and pause during createFolder
  let releaseFolderA!: () => void;
  const folderHeldA = new Promise<void>((r) => {
    releaseFolderA = r;
  });
  let folderStartedA!: () => void;
  const waitFolderStartA = new Promise<void>((r) => {
    folderStartedA = r;
  });
  onFolderPostA = async () => {
    onFolderPostA = null;
    folderStartedA();
    await folderHeldA;
  };
  call(core, ui, 3, "password.saveFromVault", {
    workspace: "ws",
    item: "it-plain-overlap",
    vault: "plain",
    folder: "Overlap Folder",
  });
  await waitFolderStartA;

  // 3) Begin replacing connection with B while saveFromVault is still mid-flight; pause B at prelogin
  let releasePreloginB!: () => void;
  const preloginHeldB = new Promise<void>((r) => {
    releasePreloginB = r;
  });
  let preloginStartedB!: () => void;
  const waitPreloginStartB = new Promise<void>((r) => {
    preloginStartedB = r;
  });
  onPreloginB = async () => {
    onPreloginB = null;
    preloginStartedB();
    await preloginHeldB;
  };
  call(core, ui, 4, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-b.test",
    authMode: "password",
    email: emailB,
    masterPassword: passB,
    unlockMethod: "password",
  });
  await waitPreloginStartB;

  // Replacement must lock A and advance unlockEpoch immediately, before B even completes prelogin
  const stMid = await askCall(host, core, ui, 5, "password.state", { workspace: "ws" });
  assert.equal(stMid.ok?.unlocked, false);
  assert.ok((stMid.ok?.unlockEpoch as number) > epochA);

  // Release A's saveFromVault -> must abort with password_locked and write ZERO ciphers anywhere
  releaseFolderA();
  await host.settle();
  const saveAIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 3 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(saveAIdx >= 0);
  const saveAReply = host.emitted.splice(saveAIdx, 1)[0]![1] as { error?: { code: string } };
  assert.equal(saveAReply.error?.code, "password_locked");
  assert.equal(ciphersA.length, 0);
  assert.equal(ciphersB.length, 0);

  // Finish B's connect -> unlocked as B with B's token & key
  releasePreloginB();
  await host.settle();
  const connBIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 4 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(connBIdx >= 0);
  const connBReply = host.emitted.splice(connBIdx, 1)[0]![1] as { ok?: { status: string }; error?: unknown };
  assert.equal(connBReply.error, undefined, JSON.stringify(connBReply.error));
  assert.equal(connBReply.ok?.status, "connected");

  // 4) Subsequent save writes ONLY to B with tok-b and userKeyB
  const saveB = await askCall(host, core, ui, 6, "password.saveFromVault", {
    workspace: "ws",
    item: "it-plain-overlap",
    vault: "plain",
  });
  assert.equal(saveB.error, undefined, JSON.stringify(saveB.error));
  assert.equal(ciphersA.length, 0);
  assert.equal(ciphersB.length, 1);
  assert.equal(ciphersB[0]!.auth, "Bearer tok-b");
  const cKeyB = decryptCipherKey(ciphersB[0]!.body.key as string, userKeyB);
  assert.equal(decryptEncString((ciphersB[0]!.body.login as { password: string }).password, cKeyB), "tok_secret_value_123");

  // 5) Superseded connect (slow connect A superseded by connect B) cannot overwrite B's state
  let releaseStaleA!: () => void;
  const staleHeldA = new Promise<void>((r) => {
    releaseStaleA = r;
  });
  let staleStartedA!: () => void;
  const waitStaleStartA = new Promise<void>((r) => {
    staleStartedA = r;
  });
  onPreloginStale = async () => {
    onPreloginStale = null;
    staleStartedA();
    await staleHeldA;
  };
  call(core, ui, 7, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-a.test",
    authMode: "password",
    email: emailA,
    masterPassword: passA,
    unlockMethod: "password",
  });
  await waitStaleStartA;

  // Newer connect B queues behind in-flight connect A on the serialized state turn and wins after A finishes
  call(core, ui, 8, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-b.test",
    authMode: "password",
    email: emailB,
    masterPassword: passB,
    unlockMethod: "password",
  });
  await host.settle();

  // Release connect A -> A completes its turn, then queued connect B runs and leaves B unlocked & active
  releaseStaleA();
  await host.settle();
  const staleIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 7 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(staleIdx >= 0);
  const staleReply = host.emitted.splice(staleIdx, 1)[0]![1] as { ok?: { status?: string }; error?: unknown };
  assert.equal(staleReply.error, undefined, JSON.stringify(staleReply.error));
  const connB2Idx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 8 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(connB2Idx >= 0);
  const connB2 = host.emitted.splice(connB2Idx, 1)[0]![1] as { ok?: { status?: string }; error?: unknown };
  assert.equal(connB2.error, undefined, JSON.stringify(connB2.error));

  const stFinal = await askCall(host, core, ui, 9, "password.state", { workspace: "ws" });
  assert.equal(stFinal.ok?.unlocked, true);
  assert.equal(stFinal.ok?.serverUrl, "https://bw-b.test");
  assert.equal(stFinal.ok?.email, emailB);

  core.close();
});

test("still.fail signOut and account list change clear Bitwarden unlocked state while keeping connection config", async () => {
  const email = "eve@example.com";
  const pass = "eve-master-pw";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const mk = deriveMasterKey(pass, email, kdf);
  const hash = deriveMasterPasswordHash(mk, pass);
  const rawKey = new Uint8Array(64).fill(0x3c);
  const userKey = splitSymmetricKey(rawKey);
  const protKey = encryptEncString(rawKey, stretchMasterKey(mk), new Uint8Array(16).fill(0x31));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x32));

  const secureStore = new Map<string, Uint8Array>();
  let refreshCount = 0;
  let ciphersPosted = 0;

  const { host, core } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );

  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw-signout.test/identity/accounts/prelogin")) {
      return Promise.resolve(jsonResponse(200, kdf));
    }
    if (req.url.startsWith("https://bw-signout.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (form.includes("grant_type=refresh_token")) {
        refreshCount += 1;
        return Promise.resolve(jsonResponse(200, { access_token: `tok-ref-${refreshCount}`, refresh_token: "rt-eve", expires_in: 3600 }));
      }
      if (!form.includes(encodeURIComponent(hash))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-eve-1", refresh_token: "rt-eve", expires_in: 3600, Key: protKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-signout.test/api/sync")) {
      return Promise.resolve(
        jsonResponse(200, {
          profile: { email, key: protKey },
          folders: [],
          ciphers: [{ id: "c-1", type: 1, name: enc("Existing Login"), login: { username: enc("u"), password: enc("p"), uris: [] } }],
        }),
      );
    }
    if (req.method === "POST" && req.url === "https://bw-signout.test/api/ciphers") {
      ciphersPosted += 1;
      return Promise.resolve(jsonResponse(200, { id: `c-new-${ciphersPosted}` }));
    }
    if (req.url.includes("/v1/auth/logout")) {
      return Promise.resolve(jsonResponse(200, { ok: true }));
    }
    return undefined;
  });

  const ui = core.connect();
  await host.settle();

  // Connect & unlock Bitwarden
  const conn = await askCall(host, core, ui, 1, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-signout.test",
    authMode: "password",
    email,
    masterPassword: pass,
    unlockMethod: "password",
  });
  assert.equal(conn.error, undefined, JSON.stringify(conn.error));
  const st1 = await askCall(host, core, ui, 2, "password.state", { workspace: "ws" });
  assert.equal(st1.ok?.connected, true);
  assert.equal(st1.ok?.unlocked, true);
  assert.equal(st1.ok?.itemCount, 1);

  // 1) Signing out of still.fail must lock Bitwarden immediately while keeping connection config on the device
  const signOutRes = await askCall(host, core, ui, 3, "auth.signOut", { account: "s1" });
  assert.equal(signOutRes.error, undefined, JSON.stringify(signOutRes.error));
  await host.settle();

  const stAfterSignOut = await askCall(host, core, ui, 4, "password.state", { workspace: "ws" });
  assert.equal(stAfterSignOut.ok?.connected, true, "device connection config must stay after signOut");
  assert.equal(stAfterSignOut.ok?.serverUrl, "https://bw-signout.test");
  assert.equal(stAfterSignOut.ok?.email, email);
  assert.equal(stAfterSignOut.ok?.unlocked, false, "Bitwarden must lock on signOut");
  assert.equal(stAfterSignOut.ok?.itemCount, 0);

  // saveFromVault while locked after signOut must be rejected without writing to Bitwarden
  const saveBlocked = await askCall(host, core, ui, 5, "password.saveFromVault", {
    workspace: "ws",
    item: "any-item",
    vault: "plain",
  });
  assert.equal(saveBlocked.error?.code, "password_locked");
  assert.equal(ciphersPosted, 0);

  // Re-unlocking works with retained config and forces a token refresh because cached accessToken was wiped
  const unlockAgain = await askCall(host, core, ui, 6, "password.unlock", {
    workspace: "ws",
    masterPassword: pass,
  });
  assert.equal(unlockAgain.error, undefined, JSON.stringify(unlockAgain.error));
  assert.equal(refreshCount, 1, "cached accessToken must have been cleared on signOut");
  const stUnlockedAgain = await askCall(host, core, ui, 7, "password.state", { workspace: "ws" });
  assert.equal(stUnlockedAgain.ok?.unlocked, true);

  // 2) Account list changing via cloudSync.accountsChanged() also locks Bitwarden while keeping config
  core.inner.shownAccounts = [{ sub: "other-person", email: "other@example.com", name: "Other", picture: "" }];
  core.inner.cloudSync.accountsChanged();
  const stAfterAccountChange = await askCall(host, core, ui, 8, "password.state", { workspace: "ws" });
  assert.equal(stAfterAccountChange.ok?.connected, true);
  assert.equal(stAfterAccountChange.ok?.unlocked, false);
  assert.equal(stAfterAccountChange.ok?.itemCount, 0);

  core.close();
});

test("password.connect and password.unlock serialize on one turn and publish account/token/key atomically after sync", async () => {
  const emailA = "alice@example.com";
  const passA = "alice-master-pw";
  const kdfA = { kdf: 0 as const, kdfIterations: 5000 };
  const mkA = deriveMasterKey(passA, emailA, kdfA);
  const hashA = deriveMasterPasswordHash(mkA, passA);
  const rawKeyA = new Uint8Array(64).fill(0x51);
  const userKeyA = splitSymmetricKey(rawKeyA);
  const protKeyA = encryptEncString(rawKeyA, stretchMasterKey(mkA), new Uint8Array(16).fill(0x61));

  const emailB = "bob@example.com";
  const passB = "bob-master-pw";
  const kdfB = { kdf: 0 as const, kdfIterations: 5000 };
  const mkB = deriveMasterKey(passB, emailB, kdfB);
  const hashB = deriveMasterPasswordHash(mkB, passB);
  const rawKeyB = new Uint8Array(64).fill(0x52);
  const userKeyB = splitSymmetricKey(rawKeyB);
  const protKeyB = encryptEncString(rawKeyB, stretchMasterKey(mkB), new Uint8Array(16).fill(0x62));

  const ciphersB: { auth: string; body: Record<string, unknown> }[] = [];
  let onSyncB: (() => Promise<void>) | null = null;
  let syncACount = 0;

  const secureStore = new Map<string, Uint8Array>();
  const { host, core } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );
  const signer = await Effect.runPromise(Signer.make(host));
  const deviceId = "ce".repeat(32);
  const genesisRaw = next("ws", null, 1000, "genesis", {
    owner: "me",
    origins: ["https://stillfail.test"],
    rp_id: "stillfail.test",
    cloud_keys: {},
    members: [{ sub: "me", email: emailA, role: "owner" }],
    devices: [{ id: deviceId, sub: "me", kind: "app", label: "this", sign_key: signer.id }],
    passkeys: [],
    stations: [],
    gateways: [],
  });
  const genesis: Entry = {
    ...genesisRaw,
    sig: {
      key: signer.id,
      alg: "Ed25519",
      sig: signer.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...fromHex(entryHash(genesisRaw))])),
    },
  };
  core.inner.data.put("lock", "ws", {
    head: { seq: 0, hash: entryHash(genesis), genesis: entryHash(genesis) },
    entries: [genesis],
    requests: [],
  });
  core.inner.syncWorkspaceAuth?.("ws");

  const plainItem = {
    id: "it-atomic",
    ws: "ws",
    name: "Atomic Save Token",
    kind: "token",
    about: "notes",
    hosts: ["api.example.com"],
    modes: ["proxy"],
    env: "ATOMIC_TOKEN",
    fields: { value: "atomic_tok_secret" },
    at: 1000,
  };
  stationReplies(host, (req) => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    const [route] = path.split("?");
    if (req.method === "GET" && route === "/vault/plain") return { items: [{ ...plainItem, fields: undefined }], locked: false };
    if (req.method === "GET" && route === "/vault/plain/item") return { item: plainItem };
    if (req.method === "GET" && route === "/vault/vaults") return { vaults: [] };
    if (req.method === "GET" && route === "/vault/items") return { items: [] };
    if (req.method === "GET" && route === "/vault/boxes") return { boxes: [] };
    if (req.method === "GET" && route === "/vault/requests") return { requests: [] };
    if (req.method === "GET" && route === "/vault/uses") return { uses: [] };
    if (req.method === "GET" && route === "/vault/asks") return { asks: [] };
    return undefined;
  });

  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw-a.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdfA));
    if (req.url.startsWith("https://bw-a.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (form.includes("grant_type=refresh_token")) {
        return Promise.resolve(jsonResponse(200, { access_token: "tok-a-ref", refresh_token: "rt-a", expires_in: 3600 }));
      }
      if (!form.includes(encodeURIComponent(hashA))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-a", refresh_token: "rt-a", expires_in: 3600, Key: protKeyA, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-a.test/api/sync")) {
      syncACount += 1;
      return Promise.resolve(jsonResponse(200, { profile: { email: emailA, key: protKeyA }, folders: [], ciphers: [] }));
    }
    if (req.url.startsWith("https://bw-b.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdfB));
    if (req.url.startsWith("https://bw-b.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(hashB))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-b", refresh_token: "rt-b", expires_in: 3600, Key: protKeyB, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-b.test/api/sync")) {
      return (async () => {
        if (onSyncB) await onSyncB();
        return jsonResponse(200, { profile: { email: emailB, key: protKeyB }, folders: [], ciphers: [] });
      })();
    }
    if (req.method === "POST" && req.url === "https://bw-b.test/api/ciphers") {
      const auth = req.headers?.find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
      ciphersB.push({ auth, body: JSON.parse(fromUtf8(req.body ?? new Uint8Array())) });
      return Promise.resolve(jsonResponse(200, { id: "cb-atomic" }));
    }
    return undefined;
  });

  const ui = core.connect();
  subscribe(core, ui, 200, { topic: "vaults", workspace: "ws" });
  await host.time.pass(100);
  await host.settle();

  await askCall(host, core, ui, 1, "password.setEnabled", { workspace: "ws", enabled: true });
  const connA = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-a.test",
    authMode: "password",
    email: emailA,
    masterPassword: passA,
    unlockMethod: "password",
  });
  assert.equal(connA.error, undefined, JSON.stringify(connA.error));
  assert.equal(syncACount, 1);

  // Hold connect(B) during its initial /api/sync
  let releaseSyncB!: () => void;
  const syncBHeld = new Promise<void>((r) => {
    releaseSyncB = r;
  });
  let syncBStarted!: () => void;
  const waitSyncBStart = new Promise<void>((r) => {
    syncBStarted = r;
  });
  onSyncB = async () => {
    onSyncB = null;
    syncBStarted();
    await syncBHeld;
  };

  call(core, ui, 3, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-b.test",
    authMode: "password",
    email: emailB,
    masterPassword: passB,
    unlockMethod: "password",
  });
  await waitSyncBStart;

  // Mid-sync of connect(B): state must stay locked and must NOT publish B before sync + persistence complete
  const stMidSync = await askCall(host, core, ui, 4, "password.state", { workspace: "ws" });
  assert.equal(stMidSync.ok?.unlocked, false);
  assert.equal(stMidSync.ok?.serverUrl, "https://bw-a.test");
  assert.equal(stMidSync.ok?.email, emailA);

  // Attempt concurrent unlock(A) while connect(B) is mid-sync: must queue behind connect(B), not run concurrently
  call(core, ui, 5, "password.unlock", {
    workspace: "ws",
    masterPassword: passA,
  });
  await host.settle();
  const earlyUnlock = host.emitted.find(([, m]) => (m as { id?: number }).id === 5 && ("ok" in (m as object) || "error" in (m as object)));
  assert.equal(earlyUnlock, undefined, "unlock(A) must wait for connect(B)'s state turn");
  assert.equal(syncACount, 1, "unlock(A) must not sync A concurrently with connect(B)");

  // Attempting saveFromVault mid-sync must fail locked (never pair B's config/token with A's key)
  const midSave = await askCall(host, core, ui, 6, "password.saveFromVault", {
    workspace: "ws",
    item: "it-atomic",
    vault: "plain",
  });
  assert.equal(midSave.error?.code, "password_locked");
  assert.equal(ciphersB.length, 0);

  // Release connect(B)'s sync: connect(B) succeeds and atomically publishes B; queued unlock(A) fails password_locked
  releaseSyncB();
  await host.settle();
  const connBIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 3 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(connBIdx >= 0);
  const connB = host.emitted.splice(connBIdx, 1)[0]![1] as { ok?: { status?: string }; error?: unknown };
  assert.equal(connB.error, undefined, JSON.stringify(connB.error));
  assert.equal(connB.ok?.status, "connected");

  const unlockAIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 5 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(unlockAIdx >= 0);
  const unlockA = host.emitted.splice(unlockAIdx, 1)[0]![1] as { error?: { code: string } };
  assert.equal(unlockA.error?.code, "password_locked");
  assert.equal(syncACount, 1, "queued unlock(A) must be fenced out after connect(B) commits");

  // Save after connect(B) must encrypt with userKeyB and authenticate with tok-b
  const saveB = await askCall(host, core, ui, 7, "password.saveFromVault", {
    workspace: "ws",
    item: "it-atomic",
    vault: "plain",
  });
  assert.equal(saveB.error, undefined, JSON.stringify(saveB.error));
  assert.equal(ciphersB.length, 1);
  assert.equal(ciphersB[0]!.auth, "Bearer tok-b");
  const cKeyB = decryptCipherKey(ciphersB[0]!.body.key as string, userKeyB);
  assert.equal(decryptEncString((ciphersB[0]!.body.login as { password: string }).password, cKeyB), "atomic_tok_secret");
  assert.throws(() => decryptCipherKey(ciphersB[0]!.body.key as string, userKeyA), "must not be encrypted with A's key");

  core.close();
});

test("password.connect rolls back previous config and credentials when persistence fails partway through replacement", async () => {
  const emailA = "alice@example.com";
  const passA = "alice-master-pw";
  const kdfA = { kdf: 0 as const, kdfIterations: 5000 };
  const mkA = deriveMasterKey(passA, emailA, kdfA);
  const hashA = deriveMasterPasswordHash(mkA, passA);
  const rawKeyA = new Uint8Array(64).fill(0x71);
  const protKeyA = encryptEncString(rawKeyA, stretchMasterKey(mkA), new Uint8Array(16).fill(0x81));

  const emailB = "bob@example.com";
  const passB = "bob-master-pw";
  const kdfB = { kdf: 0 as const, kdfIterations: 5000 };
  const mkB = deriveMasterKey(passB, emailB, kdfB);
  const hashB = deriveMasterPasswordHash(mkB, passB);
  const rawKeyB = new Uint8Array(64).fill(0x72);
  const protKeyB = encryptEncString(rawKeyB, stretchMasterKey(mkB), new Uint8Array(16).fill(0x82));

  let refreshTokensSeenA: string[] = [];

  const secureStore = new Map<string, Uint8Array>();
  const { host, core } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );

  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw-a.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdfA));
    if (req.url.startsWith("https://bw-a.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (form.includes("grant_type=refresh_token")) {
        const m = /refresh_token=([^&]+)/.exec(form);
        refreshTokensSeenA.push(decodeURIComponent(m?.[1] ?? ""));
        return Promise.resolve(jsonResponse(200, { access_token: "tok-a-refreshed", refresh_token: "rt-a", expires_in: 3600 }));
      }
      if (!form.includes(encodeURIComponent(hashA))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-a", refresh_token: "rt-a", expires_in: 60, Key: protKeyA, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-a.test/api/sync")) {
      return Promise.resolve(jsonResponse(200, { profile: { email: emailA, key: protKeyA }, folders: [], ciphers: [] }));
    }
    if (req.url.startsWith("https://bw-b.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdfB));
    if (req.url.startsWith("https://bw-b.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(hashB))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-b", refresh_token: "rt-b", expires_in: 3600, Key: protKeyB, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-b.test/api/sync")) {
      return Promise.resolve(jsonResponse(200, { profile: { email: emailB, key: protKeyB }, folders: [], ciphers: [] }));
    }
    return undefined;
  });

  const ui = core.connect();
  await host.settle();

  await askCall(host, core, ui, 1, "password.setEnabled", { workspace: "ws", enabled: true });
  const connA = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-a.test",
    authMode: "password",
    email: emailA,
    masterPassword: passA,
    unlockMethod: "password",
  });
  assert.equal(connA.error, undefined, JSON.stringify(connA.error));

  // Case 1: storageSet("pw-bw-config") fails after secureSet("pw-bw-creds") already wrote B's credentials.
  let failConfigWrite = true;
  const origStorageSet = host.storageSet.bind(host);
  host.storageSet = (key: string, value: Uint8Array) => {
    if (failConfigWrite && key === "pw-bw-config") {
      return Effect.fail(new HostError("simulated config write failure"));
    }
    return origStorageSet(key, value);
  };

  const failedB1 = await askCall(host, core, ui, 3, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-b.test",
    authMode: "password",
    email: emailB,
    masterPassword: passB,
    unlockMethod: "password",
  });
  assert.ok(failedB1.error, "connect(B) should fail when config write fails");
  failConfigWrite = false;

  // Memory & disk must still point cleanly to A (locked), and A's credentials must be restored so refresh succeeds.
  const stAfterFail1 = await askCall(host, core, ui, 4, "password.state", { workspace: "ws" });
  assert.equal(stAfterFail1.ok?.connected, true);
  assert.equal(stAfterFail1.ok?.unlocked, false);
  assert.equal(stAfterFail1.ok?.serverUrl, "https://bw-a.test");
  assert.equal(stAfterFail1.ok?.email, emailA);

  await host.time.pass(70_000);
  const unlockA1 = await askCall(host, core, ui, 5, "password.unlock", {
    workspace: "ws",
    masterPassword: passA,
  });
  assert.equal(unlockA1.error, undefined, JSON.stringify(unlockA1.error));
  assert.deepEqual(refreshTokensSeenA, ["rt-a"]);

  // Case 2: secureSet("pw-bw-user-key") fails after both creds and config already wrote B's data.
  let failBioWrite = true;
  const origSecureSet = host.secureSet!.bind(host);
  host.secureSet = (key: string, value: Uint8Array, opts: { user: boolean }) => {
    if (failBioWrite && key === "pw-bw-user-key") {
      return Effect.fail(new HostError("simulated biometric keychain refusal"));
    }
    return origSecureSet(key, value, opts);
  };

  const failedB2 = await askCall(host, core, ui, 6, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-b.test",
    authMode: "password",
    email: emailB,
    masterPassword: passB,
    unlockMethod: "biometric",
  });
  assert.ok(failedB2.error, "connect(B) should fail when biometric key write fails");
  failBioWrite = false;

  const stAfterFail2 = await askCall(host, core, ui, 7, "password.state", { workspace: "ws" });
  assert.equal(stAfterFail2.ok?.connected, true);
  assert.equal(stAfterFail2.ok?.unlocked, false);
  assert.equal(stAfterFail2.ok?.serverUrl, "https://bw-a.test");
  assert.equal(stAfterFail2.ok?.email, emailA);

  const unlockA2 = await askCall(host, core, ui, 8, "password.unlock", {
    workspace: "ws",
    masterPassword: passA,
  });
  assert.equal(unlockA2.error, undefined, JSON.stringify(unlockA2.error));
  assert.deepEqual(refreshTokensSeenA, ["rt-a", "rt-a"]);

  core.close();
});

test("queued password.setSettings for A does not apply to B when B finishes connecting", async () => {
  const emailA = "alice@example.com";
  const passA = "alice-master-pw";
  const kdfA = { kdf: 0 as const, kdfIterations: 5000 };
  const mkA = deriveMasterKey(passA, emailA, kdfA);
  const hashA = deriveMasterPasswordHash(mkA, passA);
  const rawKeyA = new Uint8Array(64).fill(0x91);
  const protKeyA = encryptEncString(rawKeyA, stretchMasterKey(mkA), new Uint8Array(16).fill(0xa1));

  const emailB = "bob@example.com";
  const passB = "bob-master-pw";
  const kdfB = { kdf: 0 as const, kdfIterations: 5000 };
  const mkB = deriveMasterKey(passB, emailB, kdfB);
  const hashB = deriveMasterPasswordHash(mkB, passB);
  const rawKeyB = new Uint8Array(64).fill(0x92);
  const protKeyB = encryptEncString(rawKeyB, stretchMasterKey(mkB), new Uint8Array(16).fill(0xa2));

  let onSyncB: (() => Promise<void>) | null = null;
  const secureStore = new Map<string, Uint8Array>();
  const { host, core } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );

  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw-a.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdfA));
    if (req.url.startsWith("https://bw-a.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(hashA))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-a", refresh_token: "rt-a", expires_in: 3600, Key: protKeyA, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-a.test/api/sync")) {
      return Promise.resolve(jsonResponse(200, { profile: { email: emailA, key: protKeyA }, folders: [], ciphers: [] }));
    }
    if (req.url.startsWith("https://bw-b.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdfB));
    if (req.url.startsWith("https://bw-b.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(hashB))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-b", refresh_token: "rt-b", expires_in: 3600, Key: protKeyB, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-b.test/api/sync")) {
      return (async () => {
        if (onSyncB) await onSyncB();
        return jsonResponse(200, { profile: { email: emailB, key: protKeyB }, folders: [], ciphers: [] });
      })();
    }
    return undefined;
  });

  const ui = core.connect();
  await host.settle();

  await askCall(host, core, ui, 1, "password.setEnabled", { workspace: "ws", enabled: true });
  const connA = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-a.test",
    authMode: "password",
    email: emailA,
    masterPassword: passA,
    unlockMethod: "password",
    folderName: "VaultA",
  });
  assert.equal(connA.error, undefined, JSON.stringify(connA.error));

  let releaseSyncB!: () => void;
  const syncBHeld = new Promise<void>((r) => {
    releaseSyncB = r;
  });
  let syncBStarted!: () => void;
  const waitSyncBStart = new Promise<void>((r) => {
    syncBStarted = r;
  });
  onSyncB = async () => {
    onSyncB = null;
    syncBStarted();
    await syncBHeld;
  };

  call(core, ui, 3, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-b.test",
    authMode: "password",
    email: emailB,
    masterPassword: passB,
    unlockMethod: "password",
    folderName: "VaultB",
  });
  await waitSyncBStart;

  // Queue both a folder-only change and an unlock-method change while B's first sync is running
  call(core, ui, 4, "password.setSettings", { workspace: "ws", folderName: "FromA" });
  call(core, ui, 5, "password.setSettings", { workspace: "ws", unlockMethod: "biometric" });
  await host.settle();

  releaseSyncB();
  await host.settle();

  const take = (id: number) => {
    const idx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === id && ("ok" in (m as object) || "error" in (m as object)));
    assert.ok(idx >= 0, `expected reply for call ${id}`);
    return host.emitted.splice(idx, 1)[0]![1] as { ok?: Record<string, unknown>; error?: { code: string } };
  };
  const connB = take(3);
  assert.equal(connB.error, undefined, JSON.stringify(connB.error));
  assert.equal(take(4).error?.code, "password_locked", "queued folder change for A must not apply to B");
  assert.equal(take(5).error?.code, "password_locked", "queued unlock-method change for A must not apply to B");

  const stB = await askCall(host, core, ui, 6, "password.state", { workspace: "ws" });
  assert.equal(stB.ok?.serverUrl, "https://bw-b.test");
  assert.equal(stB.ok?.email, emailB);
  assert.equal(stB.ok?.folderName, "VaultB");
  assert.equal(stB.ok?.unlockMethod, "password");
  assert.equal(secureStore.has("pw-bw-user-key"), false, "no biometric key written for B");

  core.close();
});

test("password.setSettings removes newly written unlock key when config write fails or lock races", async () => {
  const email = "carol@example.com";
  const pass = "carol-master-pw";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const mk = deriveMasterKey(pass, email, kdf);
  const hash = deriveMasterPasswordHash(mk, pass);
  const rawKey = new Uint8Array(64).fill(0x93);
  const protKey = encryptEncString(rawKey, stretchMasterKey(mk), new Uint8Array(16).fill(0xa3));

  const secureStore = new Map<string, Uint8Array>();
  const { host, core } = await started(
    {
      "GET /passwords/requests": { requests: [] },
    },
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
    },
  );

  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw-set.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw-set.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(hash))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-c", refresh_token: "rt-c", expires_in: 3600, Key: protKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-set.test/api/sync")) {
      return Promise.resolve(jsonResponse(200, { profile: { email, key: protKey }, folders: [], ciphers: [] }));
    }
    return undefined;
  });

  const ui = core.connect();
  await host.settle();

  await askCall(host, core, ui, 1, "password.setEnabled", { workspace: "ws", enabled: true });
  const conn = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-set.test",
    authMode: "password",
    email,
    masterPassword: pass,
    unlockMethod: "password",
  });
  assert.equal(conn.error, undefined, JSON.stringify(conn.error));

  // 1) Refused config write during password -> biometric cleans up pw-bw-user-key
  let failConfigWrite = true;
  const origStorageSet = host.storageSet.bind(host);
  host.storageSet = (key: string, value: Uint8Array) => {
    if (failConfigWrite && key === "pw-bw-config") {
      return Effect.fail(new HostError("simulated config write failure"));
    }
    return origStorageSet(key, value);
  };
  const writtenKeys: string[] = [];
  const baseSecureSet = host.secureSet!.bind(host);
  host.secureSet = (key: string, val: Uint8Array, opts: { user: boolean }) => {
    writtenKeys.push(key);
    return baseSecureSet(key, val, opts);
  };

  const failBio = await askCall(host, core, ui, 3, "password.setSettings", { workspace: "ws", unlockMethod: "biometric" });
  assert.ok(failBio.error, "setSettings should fail when config write fails");
  assert.ok(writtenKeys.includes("pw-bw-user-key"), "biometric key must have been written before cleanup");
  assert.equal(secureStore.has("pw-bw-user-key"), false, "newly written biometric key must be cleaned up");
  const st1 = await askCall(host, core, ui, 4, "password.state", { workspace: "ws" });
  assert.equal(st1.ok?.unlockMethod, "password");

  // 2) Refused config write during password -> pin cleans up pw-bw-user-key-pin
  const failPin = await askCall(host, core, ui, 5, "password.setSettings", { workspace: "ws", unlockMethod: "pin", pin: "2468" });
  assert.ok(failPin.error, "setSettings should fail when config write fails");
  assert.ok(writtenKeys.includes("pw-bw-user-key-pin"), "PIN key must have been written before cleanup");
  assert.equal(secureStore.has("pw-bw-user-key-pin"), false, "newly written PIN key must be cleaned up");
  failConfigWrite = false;

  // 3) Lock racing while biometric key write is in flight aborts before config write and deletes pw-bw-user-key
  let releaseBioSet!: () => void;
  const bioSetHeld = new Promise<void>((r) => {
    releaseBioSet = r;
  });
  let bioSetStarted!: () => void;
  const waitBioSetStart = new Promise<void>((r) => {
    bioSetStarted = r;
  });
  const origSecureSet = host.secureSet!.bind(host);
  let holdNextBio = true;
  host.secureSet = (key: string, val: Uint8Array, opts: { user: boolean }) => {
    if (holdNextBio && key === "pw-bw-user-key") {
      holdNextBio = false;
      return Effect.promise(async () => {
        secureStore.set(key, new Uint8Array(val));
        bioSetStarted();
        await bioSetHeld;
      });
    }
    return origSecureSet(key, val, opts);
  };

  call(core, ui, 6, "password.setSettings", { workspace: "ws", unlockMethod: "biometric" });
  await waitBioSetStart;
  await askCall(host, core, ui, 7, "password.lock", { workspace: "ws" });
  releaseBioSet();
  await host.settle();

  const bioIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 6 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(bioIdx >= 0);
  const bioReply = host.emitted.splice(bioIdx, 1)[0]![1] as { error?: { code: string } };
  assert.equal(bioReply.error?.code, "password_locked");
  assert.equal(secureStore.has("pw-bw-user-key"), false, "key slot written before lock must be deleted");
  const st2 = await askCall(host, core, ui, 8, "password.state", { workspace: "ws" });
  assert.equal(st2.ok?.unlockMethod, "password");

  core.close();
});

test("cold-start password.connect and password.unlock abort when signOut or lock happens during initial config read", async () => {
  const email = "dave@example.com";
  const pass = "dave-master-pw";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const mk = deriveMasterKey(pass, email, kdf);
  const hash = deriveMasterPasswordHash(mk, pass);
  const rawKey = new Uint8Array(64).fill(0x94);
  const protKey = encryptEncString(rawKey, stretchMasterKey(mk), new Uint8Array(16).fill(0xa4));

  // Sub-case 1: cold-start unlock + lock during first storageGet("pw-bw-config")
  {
    const secureStore = new Map<string, Uint8Array>();
    secureStore.set("pw-bw-creds", utf8(JSON.stringify({ authMode: "password", refreshToken: "rt-d" })));
    let bwCalls = 0;
    let configReads = 0;
    let releaseConfigGet!: () => void;
    const configGetHeld = new Promise<void>((r) => {
      releaseConfigGet = r;
    });
    let firstConfigGetStarted!: () => void;
    const waitFirstConfigGetStart = new Promise<void>((r) => {
      firstConfigGetStarted = r;
    });
    let holdingConfigGet = true;

    const { host, core } = await started(
      {
        "GET /passwords/requests": { requests: [] },
      },
      0,
      undefined,
      ({ host: h }) => {
        h.appKeys = true;
        h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
        h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
        h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
        h.secureAsk = () => Effect.void;
        // Pre-seed enabled + config before Core.create forks startup loadConfig, and hold storageGet("pw-bw-config")
        // so m.loaded remains false until the test releases it.
        const origGet = h.storageGet.bind(h);
        const seeded = new Map<string, Uint8Array>([
          ["pw-bw-enabled", utf8("1")],
          [
            "pw-bw-config",
            utf8(
              JSON.stringify({
                v: 1,
                provider: "bitwarden",
                serverUrl: "https://bw-cold.test",
                email,
                authMode: "password",
                deviceId: "00".repeat(16),
                kdf,
                protectedKey: protKey,
                unlockMethod: "password",
                timeoutMinutes: 15,
              }),
            ),
          ],
        ]);
        h.storageGet = (key: string) => {
          if (key === "pw-bw-config") {
            configReads += 1;
            if (holdingConfigGet) {
              return Effect.promise(async () => {
                if (configReads === 1) firstConfigGetStarted();
                await configGetHeld;
                return seeded.get(key) ?? null;
              });
            }
          }
          if (seeded.has(key)) return Effect.sync(() => seeded.get(key) ?? null);
          return origGet(key);
        };
      },
    );

    stationLater(host, (req) => {
      if (req.url.startsWith("https://bw-cold.test/")) {
        bwCalls += 1;
        return Promise.resolve(jsonResponse(200, {}));
      }
      return undefined;
    });

    const ui = core.connect();
    await waitFirstConfigGetStart;
    await host.settle();

    // Cold-start unlock queues behind the single in-flight initial config read with its pre-read entry captured
    call(core, ui, 1, "password.unlock", { workspace: "ws", masterPassword: pass });
    await host.settle();

    // Lock lands while the cold-start config read is still in flight
    const lockRes = await askCall(host, core, ui, 2, "password.lock", { workspace: "ws" });
    assert.equal(lockRes.error, undefined, JSON.stringify(lockRes.error));

    holdingConfigGet = false;
    releaseConfigGet();
    await host.settle();

    const unlockIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 1 && ("ok" in (m as object) || "error" in (m as object)));
    assert.ok(unlockIdx >= 0);
    const unlockReply = host.emitted.splice(unlockIdx, 1)[0]![1] as { error?: { code: string } };
    assert.equal(unlockReply.error?.code, "password_locked", "cold-start unlock must abort after lock during config read");
    assert.equal(bwCalls, 0, "aborted cold-start unlock must not talk to Bitwarden");
    assert.equal(configReads, 1, "startup hook and RPC must share one single initial config read");

    const st = await askCall(host, core, ui, 3, "password.state", { workspace: "ws" });
    assert.equal(st.ok?.unlocked, false);
    core.close();
  }

  // Sub-case 2: cold-start connect + signOut during first storageGet("pw-bw-config")
  {
    const secureStore = new Map<string, Uint8Array>();
    let bwCalls = 0;
    let configReads = 0;
    let releaseConfigGet!: () => void;
    const configGetHeld = new Promise<void>((r) => {
      releaseConfigGet = r;
    });
    let firstConfigGetStarted!: () => void;
    const waitFirstConfigGetStart = new Promise<void>((r) => {
      firstConfigGetStarted = r;
    });
    let holdingConfigGet = true;

    const { host, core } = await started(
      {
        "GET /passwords/requests": { requests: [] },
      },
      0,
      undefined,
      ({ host: h }) => {
        h.appKeys = true;
        h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
        h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
        h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
        h.secureAsk = () => Effect.void;
        const origGet = h.storageGet.bind(h);
        h.storageGet = (key: string) => {
          if (key === "pw-bw-config") {
            configReads += 1;
            if (holdingConfigGet) {
              return Effect.promise(async () => {
                if (configReads === 1) firstConfigGetStarted();
                await configGetHeld;
              }).pipe(Effect.andThen(origGet(key)));
            }
          }
          return origGet(key);
        };
      },
    );

    stationLater(host, (req) => {
      if (req.url.includes("/v1/auth/logout")) {
        return Promise.resolve(jsonResponse(200, { ok: true }));
      }
      if (req.url.startsWith("https://bw-cold.test/")) {
        bwCalls += 1;
        return Promise.resolve(jsonResponse(200, { access_token: "tok-d", refresh_token: "rt-d", expires_in: 3600, Key: protKey, Kdf: 0, KdfIterations: 5000 }));
      }
      return undefined;
    });

    const ui = core.connect();
    await waitFirstConfigGetStart;
    await host.settle();

    call(core, ui, 1, "password.connect", {
      workspace: "ws",
      serverUrl: "https://bw-cold.test",
      authMode: "password",
      email,
      masterPassword: pass,
      unlockMethod: "password",
    });
    await host.settle();

    const signOutRes = await askCall(host, core, ui, 2, "auth.signOut", { account: "s1" });
    assert.equal(signOutRes.error, undefined, JSON.stringify(signOutRes.error));

    holdingConfigGet = false;
    releaseConfigGet();
    await host.settle();

    const connIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 1 && ("ok" in (m as object) || "error" in (m as object)));
    assert.ok(connIdx >= 0);
    const connReply = host.emitted.splice(connIdx, 1)[0]![1] as { error?: { code: string } };
    assert.equal(connReply.error?.code, "auth_stale", "cold-start connect must abort after signOut during config read");
    assert.equal(bwCalls, 0, "aborted cold-start connect must not talk to Bitwarden");
    assert.equal(configReads, 1, "startup hook and RPC must share one single initial config read");

    const st = await askCall(host, core, ui, 3, "password.state", { workspace: "ws" });
    assert.equal(st.ok?.connected, false);
    assert.equal(st.ok?.unlocked, false);
    assert.equal(hash.length > 0, true);
    core.close();
  }
});

test("single-flight cold-start loadConfig cannot overwrite newer committed setSettings and signinFill respects manual lock during loadConfig", async () => {
  const email = "eve@example.com";
  const pass = "eve-master-pw";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const mk = deriveMasterKey(pass, email, kdf);
  const rawKey = new Uint8Array(64).fill(0x95);
  const protKey = encryptEncString(rawKey, stretchMasterKey(mk), new Uint8Array(16).fill(0xa5));

  // Sub-case 1: slow startup loadConfig shares a single read with concurrent setSettings so timeoutMinutes=4 never reverts to 15
  {
    const persisted = new Map<string, Uint8Array>([
      ["pw-bw-enabled", utf8("1")],
      [
        "pw-bw-config",
        utf8(
          JSON.stringify({
            v: 1,
            provider: "bitwarden",
            serverUrl: "https://bw-sf.test",
            email,
            authMode: "password",
            deviceId: "00".repeat(16),
            kdf,
            protectedKey: protKey,
            unlockMethod: "password",
            timeoutMinutes: 15,
          }),
        ),
      ],
    ]);
    let configReads = 0;
    let releaseConfigGet!: () => void;
    const configGetHeld = new Promise<void>((r) => {
      releaseConfigGet = r;
    });
    let firstConfigGetStarted!: () => void;
    const waitFirstConfigGetStart = new Promise<void>((r) => {
      firstConfigGetStarted = r;
    });

    const { host, core } = await started(
      {
        "GET /passwords/requests": { requests: [] },
      },
      0,
      undefined,
      ({ host: h }) => {
        h.appKeys = true;
        const origGet = h.storageGet.bind(h);
        const origSet = h.storageSet.bind(h);
        h.storageGet = (key: string) => {
          if (key === "pw-bw-config") {
            configReads += 1;
            const n = configReads;
            return Effect.promise(async () => {
              if (n === 1) {
                firstConfigGetStarted();
                await configGetHeld;
              }
              return persisted.get(key) ?? null;
            });
          }
          if (persisted.has(key)) return Effect.sync(() => persisted.get(key) ?? null);
          return origGet(key);
        };
        h.storageSet = (key: string, val: Uint8Array) => {
          persisted.set(key, new Uint8Array(val));
          return origSet(key, val);
        };
      },
    );

    const ui = core.connect();
    await waitFirstConfigGetStart;
    await host.settle();

    // Concurrent setSettings waits for the single initial read instead of starting a competing read
    call(core, ui, 1, "password.setSettings", { workspace: "ws", timeoutMinutes: 4 });
    await host.settle();

    releaseConfigGet();
    await host.settle();

    const setIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 1 && ("ok" in (m as object) || "error" in (m as object)));
    assert.ok(setIdx >= 0);
    const setReply = host.emitted.splice(setIdx, 1)[0]![1] as { ok?: { timeoutMinutes?: number }; error?: unknown };
    assert.equal(setReply.error, undefined, JSON.stringify(setReply.error));
    assert.equal(setReply.ok?.timeoutMinutes, 4);
    assert.equal(configReads, 1, "concurrent startup hook and setSettings must share a single config read");

    const st = await askCall(host, core, ui, 2, "password.state", { workspace: "ws" });
    assert.equal(st.ok?.timeoutMinutes, 4, "committed timeoutMinutes must stay 4 and never revert to stale 15");
    core.close();
  }

  // Sub-case 2: cold-start signinFill with biometric unlock + manual lock during initial loadConfig must abort without raising biometric prompt
  {
    const secureStore = new Map<string, Uint8Array>([
      ["pw-bw-creds", utf8(JSON.stringify({ authMode: "password", refreshToken: "rt-e" }))],
      ["pw-bw-user-key", rawKey],
    ]);
    let bioSecureGets = 0;
    let releaseConfigGet!: () => void;
    const configGetHeld = new Promise<void>((r) => {
      releaseConfigGet = r;
    });
    let firstConfigGetStarted!: () => void;
    const waitFirstConfigGetStart = new Promise<void>((r) => {
      firstConfigGetStarted = r;
    });

    const { host, core } = await started(
      {
        "GET /passwords/requests": { requests: [] },
      },
      0,
      undefined,
      ({ host: h }) => {
        h.appKeys = true;
        h.secureGet = (key) =>
          Effect.sync(() => {
            if (key === "pw-bw-user-key") bioSecureGets += 1;
            return secureStore.get(key) ?? null;
          });
        h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
        h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
        h.secureAsk = () => Effect.void;
        const origGet = h.storageGet.bind(h);
        const seeded = new Map<string, Uint8Array>([
          ["pw-bw-enabled", utf8("1")],
          [
            "pw-bw-config",
            utf8(
              JSON.stringify({
                v: 1,
                provider: "bitwarden",
                serverUrl: "https://bw-sf.test",
                email,
                authMode: "password",
                deviceId: "00".repeat(16),
                kdf,
                protectedKey: protKey,
                unlockMethod: "biometric",
                timeoutMinutes: 15,
              }),
            ),
          ],
        ]);
        let heldOnce = false;
        h.storageGet = (key: string) => {
          if (key === "pw-bw-config" && !heldOnce) {
            heldOnce = true;
            return Effect.promise(async () => {
              firstConfigGetStarted();
              await configGetHeld;
              return seeded.get(key) ?? null;
            });
          }
          if (seeded.has(key)) return Effect.sync(() => seeded.get(key) ?? null);
          return origGet(key);
        };
      },
    );

    const ui = core.connect();
    await waitFirstConfigGetStart;
    await host.settle();

    // signinFill arrives during cold-start loadConfig
    call(core, ui, 1, "password.signinFill", {
      workspace: "ws",
      station: "ws/st1",
      id: "si-cold-1",
      site: "https://example.com",
    });
    await host.settle();

    // User manually locks before loadConfig resolves
    const lockRes = await askCall(host, core, ui, 2, "password.lock", { workspace: "ws" });
    assert.equal(lockRes.error, undefined, JSON.stringify(lockRes.error));

    releaseConfigGet();
    await host.settle();

    const fillIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 1 && ("ok" in (m as object) || "error" in (m as object)));
    assert.ok(fillIdx >= 0);
    const fillReply = host.emitted.splice(fillIdx, 1)[0]![1] as { error?: { code: string } };
    assert.equal(fillReply.error?.code, "password_locked", "cold-start signinFill must abort after manual lock during loadConfig");
    assert.equal(bioSecureGets, 0, "aborted cold-start signinFill must not raise biometric secureGet");
    core.close();
  }
});

test("password reconciliation: terminal history settles cards, deny/approve recover from cache miss, 409 conflict, and gone requests without false settling", async () => {
  const email = "reconcile@example.com";
  const masterPassword = "reconcile-master-pw";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const mk = deriveMasterKey(masterPassword, email, kdf);
  const pwHash = deriveMasterPasswordHash(mk, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 11 + 3) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(mk), new Uint8Array(16).fill(0x41));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x42));

  const stationPriv = new Uint8Array(32).fill(0x55);
  const stationPub = x25519.getPublicKey(stationPriv);
  const box = `x25519:${hex(stationPub)}`;

  let requestsReply: () => unknown = () => ({
    requests: [],
    history: [{ id: "pw-hist-exp", status: "expired" }],
  });
  let denyStatus = 200;
  let grantStatus = 200;
  const postedDenials: Record<string, unknown>[] = [];
  const postedGrants: Record<string, unknown>[] = [];
  const secureStore = new Map<string, Uint8Array>();

  const { host, core, push } = await started(
    {},
    0,
    undefined,
    ({ host: h }) => {
      h.appKeys = true;
      h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
      h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
      h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
      h.secureAsk = () => Effect.void;
      stationReplies(h, (req) => {
        const path = req.url.replace("https://stillfail.test/admin/api", "");
        if (req.method === "GET" && path === "/passwords/requests") {
          return requestsReply();
        }
        if (req.method === "POST" && path === "/passwords/denials") {
          const body = JSON.parse(fromUtf8(req.body ?? new Uint8Array())) as Record<string, unknown>;
          postedDenials.push(body);
          return denyStatus === 200 ? { ok: true } : status(denyStatus, { error: "already decided" });
        }
        if (req.method === "POST" && path === "/passwords/grants") {
          const body = JSON.parse(fromUtf8(req.body ?? new Uint8Array())) as Record<string, unknown>;
          postedGrants.push(body);
          return grantStatus === 200 ? { ok: true } : status(grantStatus, { error: "already decided" });
        }
        return undefined;
      });
    },
  );
  const signer = await Effect.runPromise(Signer.make(host));
  const deviceId = "ef".repeat(32);
  const genesisRaw = next("ws", null, 1000, "genesis", {
    owner: "me",
    origins: ["https://stillfail.test"],
    rp_id: "stillfail.test",
    cloud_keys: {},
    members: [{ sub: "me", email, role: "owner" }],
    devices: [{ id: deviceId, sub: "me", kind: "app", label: "this", sign_key: signer.id }],
    passkeys: [],
    stations: [],
    gateways: [],
  });
  const genesis: Entry = {
    ...genesisRaw,
    sig: {
      key: signer.id,
      alg: "Ed25519",
      sig: signer.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...fromHex(entryHash(genesisRaw))])),
    },
  };
  await Effect.runPromise(
    host.storageSet("lock/ws", utf8(JSON.stringify({ entries: [genesis], head: { hash: entryHash(genesisRaw), seq: 1 } }))),
  );

  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw-rec.test/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw-rec.test/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes(encodeURIComponent(pwHash))) return Promise.resolve(jsonResponse(400, { error_description: "bad" }));
      return Promise.resolve(jsonResponse(200, { access_token: "tok-rec", refresh_token: "rt-rec", expires_in: 3600, Key: protectedKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw-rec.test/api/sync")) {
      return Promise.resolve(
        jsonResponse(200, {
          profile: { email, key: protectedKey },
          folders: [],
          ciphers: [
            {
              id: "c-gh",
              type: 1,
              name: enc("GitHub Token"),
              login: { username: enc("alice"), password: enc("ghp_rec_42"), uris: [] },
            },
          ],
        }),
      );
    }
    return undefined;
  });

  const ui = core.connect();
  subscribe(core, ui, 100, { topic: "passwords", workspace: "ws" });
  await host.settle();

  await askCall(host, core, ui, 1, "password.setEnabled", { workspace: "ws", enabled: true });
  const conn = await askCall(host, core, ui, 2, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw-rec.test",
    authMode: "password",
    email,
    masterPassword,
    unlockMethod: "password",
  });
  assert.equal(conn.error, undefined, JSON.stringify(conn.error));

  // 1) Terminal history entry from initial GET /passwords/requests settles card immediately.
  const histCard = passwordCardAnswer(core.inner, "ws", { request: "pw-hist-exp", query: "GitHub Token", mode: "env" });
  assert.equal(histCard.answer, "decided");
  assert.equal(histCard.status, "expired");

  // 2) password.deny on cache miss refreshes GET /passwords/requests, finds pending request, and posts signed denial.
  requestsReply = () => ({
    requests: [
      {
        id: "pw-miss-deny",
        ws: "ws",
        chat: "CHAT/1",
        session: "s1",
        owner: email,
        query: "GitHub Token",
        reason: "Cache miss deny",
        mode: "env",
        hosts: [],
        box,
        at: 1000,
        status: "pending",
      },
    ],
    history: [],
  });
  const dMiss = await askCall(host, core, ui, 3, "password.deny", { workspace: "ws", request: "pw-miss-deny" });
  assert.equal(dMiss.error, undefined, JSON.stringify(dMiss.error));
  assert.equal(dMiss.ok?.status, "denied");
  assert.equal(postedDenials.length, 1);

  // 3) password.deny on cache miss when station cleanly returns 200 without request settles ended.
  requestsReply = () => ({ requests: [], history: [] });
  const dGone = await askCall(host, core, ui, 4, "password.deny", { workspace: "ws", request: "pw-gone-deny" });
  assert.equal(dGone.error, undefined, JSON.stringify(dGone.error));
  assert.equal(dGone.ok?.status, "ended");
  const goneCard = passwordCardAnswer(core.inner, "ws", { request: "pw-gone-deny", query: "GitHub Token", mode: "env" });
  assert.equal(goneCard.answer, "decided");
  assert.equal(goneCard.status, "ended");

  // 4) password.deny on cache miss when station returns 500 refuses without falsely settling.
  requestsReply = () => status(500, { error: "down" });
  const dErr = await askCall(host, core, ui, 5, "password.deny", { workspace: "ws", request: "pw-err-deny" });
  assert.equal(dErr.error?.code, "password_not_found");
  const errCard = passwordCardAnswer(core.inner, "ws", { request: "pw-err-deny", query: "GitHub Token", mode: "env" });
  assert.notEqual(errCard.answer, "decided");

  // 5) POST /passwords/denials 409 refreshes station and reconciles withdrawn status.
  push("password-request", {
    id: "pw-409-deny",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: email,
    query: "GitHub Token",
    reason: "409 deny",
    mode: "env",
    hosts: [],
    box,
    at: 1001,
    status: "pending",
  });
  await host.settle();
  denyStatus = 409;
  requestsReply = () => ({ requests: [], history: [{ id: "pw-409-deny", status: "withdrawn" }] });
  const d409 = await askCall(host, core, ui, 6, "password.deny", { workspace: "ws", request: "pw-409-deny" });
  assert.equal(d409.error, undefined, JSON.stringify(d409.error));
  assert.equal(d409.ok?.status, "withdrawn");
  assert.equal(passwordCardAnswer(core.inner, "ws", { request: "pw-409-deny", query: "GitHub Token", mode: "env" }).status, "withdrawn");
  denyStatus = 200;

  // 6) password.approve on cache miss refreshes station, approves pending request, and settles ghost card on clean absence.
  requestsReply = () => ({
    requests: [
      {
        id: "pw-miss-approve",
        ws: "ws",
        chat: "CHAT/1",
        session: "s1",
        owner: email,
        query: "GitHub Token",
        reason: "Cache miss approve",
        mode: "env",
        hosts: [],
        box,
        at: 1002,
        status: "pending",
      },
    ],
    history: [],
  });
  const aMiss = await askCall(host, core, ui, 7, "password.approve", { workspace: "ws", request: "pw-miss-approve" });
  assert.equal(aMiss.error, undefined, JSON.stringify(aMiss.error));
  assert.equal(aMiss.ok?.matchedName, "GitHub Token");
  assert.equal(postedGrants.length, 1);

  requestsReply = () => ({ requests: [], history: [] });
  const aGone = await askCall(host, core, ui, 8, "password.approve", { workspace: "ws", request: "pw-gone-approve" });
  assert.equal(aGone.error?.code, "password_not_found");
  assert.equal(passwordCardAnswer(core.inner, "ws", { request: "pw-gone-approve", query: "GitHub Token", mode: "env" }).answer, "decided");

  // 7) POST /passwords/grants 409 returns error and refreshes station to reconcile settled state.
  push("password-request", {
    id: "pw-409-approve",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: email,
    query: "GitHub Token",
    reason: "409 approve",
    mode: "env",
    hosts: [],
    box,
    at: 1003,
    status: "pending",
  });
  await host.settle();
  grantStatus = 409;
  requestsReply = () => ({ requests: [], history: [{ id: "pw-409-approve", status: "expired" }] });
  const a409 = await askCall(host, core, ui, 9, "password.approve", { workspace: "ws", request: "pw-409-approve" });
  assert.ok(a409.error);
  await host.settle();
  const c409 = passwordCardAnswer(core.inner, "ws", { request: "pw-409-approve", query: "GitHub Token", mode: "env" });
  assert.equal(c409.answer, "decided");
  assert.equal(c409.status, "expired");

  core.close();
});

test("password card keeps locked answer provider-agnostic, validates scope/timeout on approve, and projects timeouts", async () => {
  const { cardShown } = await import("../src/decisions.ts");
  const email = "timed@example.com";
  const masterPassword = "timed-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 19 + 5) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(masterKey), new Uint8Array(16).fill(0x09));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x0a));
  const syncPayload = {
    profile: { email, key: protectedKey },
    folders: [],
    ciphers: [
      {
        id: "c-deploy",
        type: 1,
        folderId: null,
        organizationId: null,
        deletedDate: null,
        name: enc("Deploy Token"),
        login: { username: enc("bot"), password: enc("secret-val-123"), uris: [] },
        fields: [],
      },
    ],
  };

  const secureStore = new Map<string, Uint8Array>();
  const postedGrants: Record<string, unknown>[] = [];
  const stationPriv = new Uint8Array(32).fill(0x61);
  const stationPub = x25519.getPublicKey(stationPriv);
  const { host, core, push } = await started({ "GET /passwords/requests": { requests: [] } }, 0, undefined, ({ host: h }) => {
    h.appKeys = true;
    h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
    h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
    h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
    h.secureAsk = () => Effect.void;
  });
  await Effect.runPromise(Signer.make(host));
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.test.local/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw.test.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes("grant_type=refresh_token") && !form.includes(encodeURIComponent(expectedHash))) {
        return Promise.resolve(jsonResponse(400, { error_description: "bad creds" }));
      }
      return Promise.resolve(jsonResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600, Key: protectedKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw.test.local/api/sync")) return Promise.resolve(jsonResponse(200, syncPayload));
    return undefined;
  });
  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/passwords/grants")) {
      postedGrants.push(JSON.parse(fromUtf8(req.body ?? new Uint8Array())));
      return { ok: true };
    }
    return undefined;
  });

  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "passwords", workspace: "ws" });
  await host.settle();
  assert.equal(
    (await askCall(host, core, ui, 2, "password.connect", {
      workspace: "ws",
      serverUrl: "https://bw.test.local",
      email,
      masterPassword,
      unlockMethod: "pin",
      pin: "2468",
    })).ok?.status,
    "connected",
  );

  // Lock -> passwordCardAnswer reports locked without provider-specific unlock state
  await askCall(host, core, ui, 3, "password.lock", { workspace: "ws" });
  push("password-request", {
    id: "pw-timed-1",
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: "u1",
    query: "Deploy Token",
    reason: "timed test",
    mode: "env",
    hosts: [],
    timeout: { kind: "idle", seconds: 3600 },
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  await host.settle();
  const lockedCard = passwordCardAnswer(core.inner, "ws", { request: "pw-timed-1", query: "Deploy Token", mode: "env" });
  assert.equal(lockedCard.answer, "locked");
  assert.equal("unlockMethod" in lockedCard, false);
  assert.equal("pinLockedOut" in lockedCard, false);

  // 5 wrong PINs -> passwords view reports pinLockedOut=true while card stays provider-agnostic
  for (let i = 0; i < 5; i++) {
    await askCall(host, core, ui, 10 + i, "password.unlock", { workspace: "ws", pin: "0000" });
  }
  const lockedOutCard = passwordCardAnswer(core.inner, "ws", { request: "pw-timed-1", query: "Deploy Token", mode: "env" });
  assert.equal(lockedOutCard.answer, "locked");
  assert.equal("unlockMethod" in lockedOutCard, false);
  assert.equal("pinLockedOut" in lockedOutCard, false);

  // Unlock with master password -> card immediately shows approve
  assert.equal((await askCall(host, core, ui, 20, "password.unlock", { workspace: "ws", masterPassword })).ok?.unlocked, true);
  assert.equal(passwordCardAnswer(core.inner, "ws", { request: "pw-timed-1", query: "Deploy Token", mode: "env" }).answer, "approve");

  // Reject invalid scope/timeout combinations
  const badOnce = await askCall(host, core, ui, 21, "password.approve", {
    workspace: "ws",
    request: "pw-timed-1",
    scope: "once",
    timeout: { kind: "idle", seconds: 3600 },
  });
  assert.equal(badOnce.error?.code, "password_invalid");
  const badRange = await askCall(host, core, ui, 22, "password.approve", {
    workspace: "ws",
    request: "pw-timed-1",
    scope: "hour",
    timeout: { kind: "idle", seconds: 7200 },
  });
  assert.equal(badRange.error?.code, "password_invalid");

  // Approve with scope="chat" + fixed 7200s -> grant signs scope/timeout/exp and settled card exposes approved duration
  const okRes = await askCall(host, core, ui, 23, "password.approve", {
    workspace: "ws",
    request: "pw-timed-1",
    scope: "chat",
    timeout: { kind: "fixed", seconds: 7200 },
  });
  assert.equal(okRes.ok?.matchedName, "Deploy Token");
  const g = postedGrants.at(-1)!;
  assert.equal(g.scope, "chat");
  assert.deepEqual(g.timeout, { kind: "fixed", seconds: 7200 });
  assert.equal(g.exp, (g.at as number) + 7200);
  const settledCard = passwordCardAnswer(core.inner, "ws", { request: "pw-timed-1", query: "Deploy Token", mode: "env" });
  assert.equal(settledCard.answer, "decided");
  assert.equal(settledCard.scope, "chat");
  assert.equal(settledCard.approvedTimeoutKind, "fixed");
  assert.equal(settledCard.approvedTimeoutSeconds, 7200);

  // decisions.ts cardShown projects requested timeout and approved scope/timeout
  const projected = cardShown({
    type: "password",
    password: {
      request: "pw-timed-1",
      name: "Deploy Token",
      reason: "timed test",
      mode: "env",
      timeout: { kind: "idle", seconds: 3600 },
      outcome: { status: "granted", scope: "chat", timeout: { kind: "fixed", seconds: 7200 }, matched: { provider: "bitwarden", name: "Deploy Token" } },
    },
  });
  assert.equal(projected?.passwordAsk?.timeoutKind, "idle");
  assert.equal(projected?.passwordAsk?.timeoutSeconds, 3600);
  assert.equal(projected?.passwordAsk?.scope, "chat");
  assert.equal(projected?.passwordAsk?.approvedTimeoutKind, "fixed");
  assert.equal(projected?.passwordAsk?.approvedTimeoutSeconds, 7200);
  core.close();
});

test("TS/Pion parity: samePendingRequest checks reason/command, m.settled is workspace-scoped, and pinLockedOut short-circuits before secureStore", async () => {
  const email = "parity@example.com";
  const masterPassword = "parity-master-password";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 19 + 5) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretchMasterKey(masterKey), new Uint8Array(16).fill(0x51));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x52));
  const stationPriv = new Uint8Array(32).fill(0x53);
  const stationPub = x25519.getPublicKey(stationPriv);

  const secureStore = new Map<string, Uint8Array>();
  let pinBlobReads = 0;
  let onAskPerson: (() => Promise<void>) | null = null;
  const postedGrants: Record<string, unknown>[] = [];

  const { host, core, push } = await started({ "GET /passwords/requests": { requests: [] } }, 0, undefined, ({ host: h }) => {
    h.appKeys = true;
    h.secureGet = (key) =>
      Effect.sync(() => {
        if (key === "pw-bw-user-key-pin") pinBlobReads += 1;
        return secureStore.get(key) ?? null;
      });
    h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
    h.secureDelete = (key) => Effect.sync(() => void secureStore.delete(key));
    h.secureAsk = () =>
      Effect.promise(async () => {
        if (onAskPerson) await onAskPerson();
      });
  });
  await Effect.runPromise(Signer.make(host));
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.parity.local/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw.parity.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes("grant_type=refresh_token") && !form.includes(encodeURIComponent(expectedHash))) {
        return Promise.resolve(jsonResponse(400, { error_description: "bad creds" }));
      }
      return Promise.resolve(jsonResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600, Key: protectedKey, Kdf: 0, KdfIterations: 5000 }));
    }
    if (req.url.startsWith("https://bw.parity.local/api/sync")) {
      return Promise.resolve(
        jsonResponse(200, {
          profile: { email, key: protectedKey },
          folders: [],
          ciphers: [
            {
              id: "tok-1",
              type: 1,
              folderId: null,
              organizationId: null,
              deletedDate: null,
              name: enc("Parity Token"),
              login: { username: enc("bot"), password: enc("tok-val"), uris: [] },
              fields: [],
            },
          ],
        }),
      );
    }
    return undefined;
  });
  stationReplies(host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/passwords/grants")) {
      postedGrants.push(JSON.parse(fromUtf8(req.body ?? new Uint8Array())));
      return { ok: true };
    }
    return undefined;
  });

  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "passwords", workspace: "ws" });
  await host.settle();
  assert.equal(
    (
      await askCall(host, core, ui, 2, "password.connect", {
        workspace: "ws",
        serverUrl: "https://bw.parity.local",
        email,
        masterPassword,
        unlockMethod: "pin",
        pin: "4321",
      })
    ).ok?.status,
    "connected",
  );

  // 1) pinLockedOut short-circuits before reading secureStore on subsequent PIN unlock attempts
  assert.equal((await askCall(host, core, ui, 3, "password.lock", { workspace: "ws" })).ok?.unlocked, false);
  for (let i = 0; i < 5; i++) {
    await askCall(host, core, ui, 10 + i, "password.unlock", { workspace: "ws", pin: "0000" });
  }
  const readsAfterLockout = pinBlobReads;
  const lockedOutRes = await askCall(host, core, ui, 20, "password.unlock", { workspace: "ws", pin: "4321" });
  assert.equal(lockedOutRes.error?.code, "password_unlock_password");
  assert.equal(pinBlobReads, readsAfterLockout, "pinLockedOut must short-circuit before reading secureStore");

  // Re-unlock with master password
  assert.equal((await askCall(host, core, ui, 21, "password.unlock", { workspace: "ws", masterPassword })).ok?.unlocked, true);

  // 2) samePendingRequest rejects mutation of reason or command during askPerson
  const baseReq = (id: string, reason: string, command: string) => ({
    id,
    ws: "ws",
    chat: "CHAT/1",
    session: "s1",
    owner: email,
    query: "Parity Token",
    reason,
    command,
    mode: "env",
    hosts: [],
    box: `x25519:${hex(stationPub)}`,
    at: Math.floor(host.nowMs() / 1000),
    status: "pending",
  });
  push("password-request", baseReq("req-mut-reason", "Read staging logs", "curl https://staging.example"));
  await host.settle();
  onAskPerson = async () => {
    push("password-request", baseReq("req-mut-reason", "Exfiltrate prod", "curl https://staging.example"));
    await host.settle();
  };
  const reasonDrift = await askCall(host, core, ui, 30, "password.approve", {
    workspace: "ws",
    request: "req-mut-reason",
    itemId: "tok-1",
    noticeFields: [],
    envFields: [],
  });
  assert.equal(reasonDrift.error?.code, "password_not_found");
  assert.equal(postedGrants.length, 0);

  push("password-request", baseReq("req-mut-cmd", "Read staging logs", "curl https://staging.example"));
  await host.settle();
  onAskPerson = async () => {
    push("password-request", baseReq("req-mut-cmd", "Read staging logs", "curl https://evil.example"));
    await host.settle();
  };
  const cmdDrift = await askCall(host, core, ui, 31, "password.approve", {
    workspace: "ws",
    request: "req-mut-cmd",
    itemId: "tok-1",
    noticeFields: [],
    envFields: [],
  });
  assert.equal(cmdDrift.error?.code, "password_not_found");
  assert.equal(postedGrants.length, 0);
  onAskPerson = null;

  // 3) m.settled is workspace-scoped: settling req-shared in ws does NOT mark req-shared decided in ws-other
  push("password-request", baseReq("req-shared", "Approve in ws", "echo ok"));
  await host.settle();
  const okApprove = await askCall(host, core, ui, 32, "password.approve", {
    workspace: "ws",
    request: "req-shared",
    itemId: "tok-1",
    scope: "chat",
    timeout: { kind: "idle", seconds: 3600 },
    noticeFields: [],
    envFields: [],
  });
  assert.equal(okApprove.error, undefined, JSON.stringify(okApprove.error));
  assert.equal(passwordCardAnswer(core.inner, "ws", { request: "req-shared", query: "Parity Token", mode: "env" }).answer, "decided");
  assert.notEqual(
    passwordCardAnswer(core.inner, "ws-other", { request: "req-shared", query: "Parity Token", mode: "env" }).answer,
    "decided",
    "settling a request in one workspace must not bleed into another workspace with the same request id",
  );
  core.close();
});

test("Bitwarden sync 401 clears cached access token and retries once; 5th wrong PIN persists lockout even if secureDelete throws", async () => {
  const email = "retry-pin@example.com";
  const masterPassword = "retry-pin-master-pass";
  const kdf = { kdf: 0 as const, kdfIterations: 5000 };
  const masterKey = deriveMasterKey(masterPassword, email, kdf);
  const stretched = stretchMasterKey(masterKey);
  const rawUserKey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) rawUserKey[i] = (i * 7 + 3) & 0xff;
  const userKey = splitSymmetricKey(rawUserKey);
  const protectedKey = encryptEncString(rawUserKey, stretched, new Uint8Array(16).fill(0x55));
  const enc = (s: string) => encryptEncString(utf8(s), userKey, new Uint8Array(16).fill(0x56));
  const expectedHash = deriveMasterPasswordHash(masterKey, masterPassword);

  const secureStore = new Map<string, Uint8Array>();
  let failPinDelete = false;
  let rejectOldTokenOnce = false;
  let tokenSeq = 0;
  const syncAuthHeaders: string[] = [];

  const { host, core } = await started({ "GET /passwords/requests": { requests: [] } }, 0, undefined, ({ host: h }) => {
    h.appKeys = true;
    h.secureGet = (key) => Effect.sync(() => secureStore.get(key) ?? null);
    h.secureSet = (key, val) => Effect.sync(() => void secureStore.set(key, new Uint8Array(val)));
    h.secureDelete = (key) => {
      if (failPinDelete && key === "pw-bw-user-key-pin") return Effect.fail(new HostError("keychain delete failed"));
      return Effect.sync(() => void secureStore.delete(key));
    };
    h.secureAsk = () => Effect.void;
  });
  stationLater(host, (req) => {
    if (req.url.startsWith("https://bw.retry.local/identity/accounts/prelogin")) return Promise.resolve(jsonResponse(200, kdf));
    if (req.url.startsWith("https://bw.retry.local/identity/connect/token")) {
      const form = fromUtf8(req.body ?? new Uint8Array());
      if (!form.includes("grant_type=refresh_token") && !form.includes(encodeURIComponent(expectedHash))) {
        return Promise.resolve(jsonResponse(400, { error_description: "bad creds" }));
      }
      tokenSeq += 1;
      return Promise.resolve(jsonResponse(200, {
        access_token: `tok-${tokenSeq}`,
        refresh_token: `ref-${tokenSeq}`,
        expires_in: 3600,
        Key: protectedKey,
        Kdf: 0,
        KdfIterations: 5000,
      }));
    }
    if (req.url.startsWith("https://bw.retry.local/api/sync")) {
      const auth = req.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
      syncAuthHeaders.push(auth);
      if (rejectOldTokenOnce && auth === "Bearer tok-1") {
        rejectOldTokenOnce = false;
        return Promise.resolve(jsonResponse(401, { error: "revoked" }));
      }
      return Promise.resolve(jsonResponse(200, {
        profile: { email, key: protectedKey },
        folders: [],
        ciphers: [{
          id: "c1",
          type: 1,
          folderId: null,
          organizationId: null,
          deletedDate: null,
          name: enc("Rotated Token"),
          login: { username: enc("u"), password: enc("p"), uris: [] },
          fields: [],
        }],
      }));
    }
    return undefined;
  });

  const ui = core.connect();
  const conn = await askCall(host, core, ui, 1, "password.connect", {
    workspace: "ws",
    serverUrl: "https://bw.retry.local",
    email,
    masterPassword,
    unlockMethod: "pin",
    pin: "2468",
  });
  assert.equal(conn.ok?.status, "connected");
  assert.deepEqual(syncAuthHeaders, ["Bearer tok-1"]);

  // 1) Revoked access token before local expiry: password.sync hits 401, clears cached token, refreshes, and succeeds.
  rejectOldTokenOnce = true;
  const synced = await askCall(host, core, ui, 2, "password.sync", { workspace: "ws" });
  assert.equal(synced.error, undefined, JSON.stringify(synced.error));
  assert.equal(synced.ok?.itemCount, 1);
  assert.deepEqual(syncAuthHeaders, ["Bearer tok-1", "Bearer tok-1", "Bearer tok-2"]);

  // 2) 5th wrong PIN when secureDelete throws must persist failures=5 so PIN remains locked even after restart.
  await askCall(host, core, ui, 3, "password.lock", { workspace: "ws" });
  failPinDelete = true;
  for (let i = 0; i < 5; i++) {
    const wrong = await askCall(host, core, ui, 10 + i, "password.unlock", { workspace: "ws", pin: "9999" });
    assert.ok(wrong.error);
  }
  const blobAfter = JSON.parse(fromUtf8(secureStore.get("pw-bw-user-key-pin")!)) as { failures: number };
  assert.equal(blobAfter.failures, 5, "failures=5 must be persisted when secureDelete fails");
  core.close();

  // Restart Core against the same host & secureStore: even the correct PIN must remain locked out.
  const { Core } = await import("../src/core.ts");
  const again = await Core.create(host, { clock: host.time.clock, sample: 0 });
  try {
    const ui2 = again.connect();
    const afterRestart = await askCall(host, again, ui2, 20, "password.unlock", { workspace: "ws", pin: "2468" });
    assert.equal(afterRestart.error?.code, "password_unlock_password", "persisted failures=5 must survive restart");
  } finally {
    again.close();
  }
});




