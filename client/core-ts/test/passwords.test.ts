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
  customFieldDisclosure,
  decryptSyncCiphers,
  decryptSyncFolders,
  filterCustomFieldsForGrant,
  filterItemsByFolder,
  matchBitwardenItems,
  loginPassword,
  normalizeBitwardenUrls,
  type BitwardenItem,
} from "../src/passwords/bitwarden.ts";
import {
  PASSWORD_SEAL_INFO,
  PASSWORD_TAG,
  passwordGrantContext,
  sealPasswordSecret,
} from "../src/passwords/crypto.ts";
import { canonical, Signer } from "../src/lock.ts";
import { base32Bytes, totpCode } from "../src/passwords/totp.ts";
import { matchSiteUri, ruleMayFill } from "../src/passwords/site-match.ts";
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

  // Concurrent setSettings (re-arming lock timer) while password.sync is in-flight must NOT fail sync with password_locked
  delaySync = true;
  call(core, ui, 81, "password.sync", { workspace: "ws" });
  await host.settle();
  await askCall(host, core, ui, 82, "password.setSettings", { workspace: "ws", timeoutMinutes: 10 });
  delayed.resolve?.();
  await host.settle();
  const syncIdx = host.emitted.findIndex(([, m]) => (m as { id?: number }).id === 81 && ("ok" in (m as object) || "error" in (m as object)));
  assert.ok(syncIdx >= 0, "in-flight password.sync should have replied");
  const syncReply = host.emitted.splice(syncIdx, 1)[0]![1] as { ok?: { itemCount?: number }; error?: unknown };
  assert.equal(syncReply.error, undefined);
  assert.equal(syncReply.ok?.itemCount, 1);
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

