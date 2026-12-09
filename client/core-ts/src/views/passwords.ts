// Third-party password manager subsystem (Bitwarden first), separate from the built-in vault.
//
// Design (AFK-surf/monoid#9320):
// - Own topic `passwords { workspace }` (SENSITIVE: never kept or shown stale) and own calls `password.*`.
// - Native apps only (`host.appKeys && host.secureGet && host.secureSet && host.secureAsk`); web is refused.
// - Never stores the Bitwarden master password. Stores refresh token / API key in `secureSet(..., { user: false })`.
// - Unlock methods:
//   - `biometric`: user key in `secureSet("pw-bw-user-key", bytes, { user: true })`
//   - `pin`: user key encrypted with PIN in `secureSet("pw-bw-user-key-pin", json, { user: false })`, 5-attempt lockout
//   - `password`: user key not persisted; user re-enters master password to unlock
// - Unlock timeout (default 15 minutes, configurable) runs on Effect Clock (`TestClock` in tests).
// - Every approval asks for user presence (biometrics via `askPerson` / `secureAsk`) even while unlocked: the unlock
//   timeout only avoids retyping the master password or PIN.
// - Station keeps no listing and no copy; the approving device matches the item in Bitwarden, seals `PasswordSecret`
//   to `request.box` with `PASSWORD_SEAL_INFO`, signs `PasswordGrant` under `stillfail-password-grant/1` with the
//   device's lock `Signer`, and posts to `POST /passwords/grants`.
// - A site's sign-in card (station/src/vault/signin.ts 登录态) may be answered from Bitwarden too
//   (`password.signinFill`): the logins whose URIs may fill its site, picked on the card, their account, password,
//   one-time code (passwords/totp.ts) and URI rules sent to the station's `/browser/sign-ins/<id>/fill-for` from here,
//   after the person's presence, so none of it passes through the app's UI; the station decides by the rules which page
//   takes it.
import { Effect, Semaphore } from "effect";
import type { Inner } from "../core.ts";
import { handlers, hooks } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError, asCoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { Signer } from "../lock.ts";
import { OTHERS_MS, answersOf, askPerson, safeMode, view as workspaceView } from "./lock.ts";
import type { Topic } from "../protocol.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import type { SpanContext } from "../trace.ts";
import { base64, fromBase64, fromUtf8, get, hex, isObject, utf8 } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import {
  type KdfConfig,
  type SymmetricKey,
  decryptUserKey,
  deriveMasterKey,
  deriveMasterPasswordHash,
  joinSymmetricKey,
  splitSymmetricKey,
  unwrapUserKeyWithPin,
  wrapUserKeyWithPin,
} from "../passwords/bitwarden-crypto.ts";
import {
  type BitwardenCreateCipherInput,
  type BitwardenFolder,
  type BitwardenItem,
  type BitwardenUrls,
  createCipher,
  createFolder,
  customFieldDisclosure,
  filterCustomFieldsForGrant,
  filterItemsByFolder,
  loginApiKey,
  loginPassword,
  matchBitwardenItems,
  normalizeBitwardenUrls,
  prelogin,
  refreshAccessToken,
  type SyncResult,
  syncVault,
} from "../passwords/bitwarden.ts";
import { openForExternalSave } from "./vault.ts";
import {
  PASSWORD_LASTS,
  PASSWORD_TAG,
  type PasswordDeny,
  type PasswordGrant,
  type PasswordHistoryEntry,
  type PasswordKind,
  type PasswordMode,
  type PasswordRequest,
  type PasswordScope,
  type PasswordSecret,
  type PasswordTimeout,
  passwordGrantContext,
  sealPasswordSecret,
  signPasswordObject,
} from "../passwords/crypto.ts";
import { totpCode } from "../passwords/totp.ts";
import { DEFAULT_MATCH, type Match, type SentRule, matchSiteUri, parseCanonicalOrigin, uriMatchOf } from "../passwords/site-match.ts";
import { type CorePasswordProvider, type PasswordProviderId, type ProviderMatchQuery } from "../passwords/provider.ts";

// deno-lint-ignore no-explicit-any
type J = any;
type Of = Extract<Call, { kind: "password" }>;

export type UnlockMethod = "biometric" | "pin" | "password";

export type BitwardenConfig = {
  v: 1;
  provider: "bitwarden";
  serverUrl: string;
  email: string;
  authMode: "password" | "apiKey";
  deviceId: string;
  kdf: KdfConfig;
  protectedKey: string;
  unlockMethod: UnlockMethod;
  timeoutMinutes: number;
  folderName?: string;
  /// What a login's URI kept without its own match detection follows on a sign-in card (passwords/site-match.ts).
  defaultMatch?: Match;
};

type StoredPinBlob = {
  v: 1;
  salt: string;
  wrapped: string;
  failures: number;
};

type StoredCredentials = {
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  serverUrl?: string;
  email?: string;
};

const ENABLED_KEY = "plugin-bitwarden-enabled";
const CONFIG_KEY = "pw-bw-config";
const CREDS_KEY = "pw-bw-creds";
const BIO_USER_KEY = "pw-bw-user-key";
const PIN_USER_KEY = "pw-bw-user-key-pin";
const DEFAULT_TIMEOUT_MINUTES = 15;
const MAX_PIN_FAILURES = 5;
const GRANT_TTL_SECS = 600; // 10 minutes max for single-use password grant

type MemState = {
  enabled: boolean;
  config: BitwardenConfig | null;
  loaded: boolean;
  unlocked: boolean;
  pinLockedOut: boolean;
  userKey: SymmetricKey | null;
  accessToken: string | null;
  tokenServerUrl: string | null;
  tokenEmail: string | null;
  tokenExpiresAt: number;
  items: BitwardenItem[];
  folders: BitwardenFolder[];
  policyDefaultMatch: Match | null;
  lastSyncAt: number;
  unlockUntil: number;
  lockGen: number;
  accountEpoch: number;
  connectionEpoch: number;
  unlockEpoch: number;
  /// Bumped only by explicit lock/disable/disconnect/sign-out (not by a preceding connect committing), so a queued
  /// `connect` still supersedes an earlier `connect` while being cancelled by any lock/sign-out.
  cancelEpoch: number;
  /// Serializes the one-time cold-start config read so concurrent callers share a single read and a late read
  /// can never overwrite newer committed settings.
  loadLock: ReturnType<typeof Semaphore.makeUnsafe>;
  /// Serializes state-mutating Bitwarden transitions (`connect`, `unlock`, `sync`, `setSettings`, `setEnabled`,
  /// `disconnect`) so overlapping calls cannot interleave config, credentials, token, and user key (matches Pion `pw_in_turn`).
  stateTurn: ReturnType<typeof Semaphore.makeUnsafe>;
  /// Pending requests per workspace: `ws -> { id -> { request, station } }`.
  requests: Map<string, Map<string, { request: PasswordRequest; station: string }>>;
  /// Recent use history per workspace: `ws -> { id -> PasswordHistoryEntry }`.
  history: Map<string, Map<string, PasswordHistoryEntry>>;
  /// Settled request ids in this run (prevents stale station reads from resurrecting them).
  settled: Map<
    string,
    {
      status: string;
      provider?: string;
      matchedName?: string;
      scope?: PasswordScope;
      approvedTimeoutKind?: "idle" | "fixed";
      approvedTimeoutSeconds?: number;
    }
  >;
  /// What each sign-in card was shown, by `(signinId, station)`: each item's full username, so a confirmation binds the
  /// item and account shown (not a 256-byte prefix) and only those. Kept by card, not by item, so a manual pick's whole
  /// list never pushes another card's out.
  signinShownUsernames: Map<string, Map<string, string>>;
  /// Subscribers' reactive invalidation marks.
  seen: Marks;
};

const mems = new WeakMap<Inner, MemState>();

function mem(inner: Inner): MemState {
  let m = mems.get(inner);
  if (!m) {
    m = {
      enabled: false,
      config: null,
      loaded: false,
      unlocked: false,
      pinLockedOut: false,
      userKey: null,
      accessToken: null,
      tokenServerUrl: null,
      tokenEmail: null,
      tokenExpiresAt: 0,
      items: [],
      folders: [],
      policyDefaultMatch: null,
      lastSyncAt: 0,
      unlockUntil: 0,
      lockGen: 0,
      accountEpoch: 0,
      connectionEpoch: 0,
      unlockEpoch: 0,
      cancelEpoch: 0,
      loadLock: Semaphore.makeUnsafe(1),
      stateTurn: Semaphore.makeUnsafe(1),
      requests: new Map(),
      history: new Map(),
      settled: new Map(),
      signinShownUsernames: new Map(),
      seen: new Marks(),
    };
    mems.set(inner, m);
  }
  return m;
}

function visibleItems(m: MemState): BitwardenItem[] {
  return filterItemsByFolder(m.items, m.folders, m.config?.folderName);
}

function isConfiguredFolderMissing(m: MemState): boolean {
  const wanted = m.config?.folderName?.trim().toLowerCase() ?? "";
  if (wanted === "") return false;
  return !m.folders.some((f) => f.name.trim().toLowerCase() === wanted);
}

function folderNames(m: MemState): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of m.folders) {
    const name = f.name.trim();
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

function bitwardenProvider(m: MemState): CorePasswordProvider {
  return {
    id: "bitwarden",
    isConnected: () => m.config !== null,
    isUnlocked: () => m.config !== null && m.unlocked && m.userKey !== null,
    match: (query: ProviderMatchQuery) =>
      matchBitwardenItems(visibleItems(m), query).map((it) => ({ id: it.id, name: it.name, kind: it.kind })),
    read: (itemId: string | null, query: ProviderMatchQuery, mode?: PasswordMode) => {
      const pool = visibleItems(m);
      // When the card bound a specific `itemId`, never fall back to another item with the same name.
      const item = itemId !== null ? pool.find((it) => it.id === itemId) : matchBitwardenItems(pool, query)[0];
      if (!item) return { error: "no_match" };
      const secret = extractSecret(item, "bitwarden", query.kind, mode);
      if (!secret) return { error: "kind_mismatch", name: item.name, kind: query.kind ?? item.kind };
      return { item: { id: item.id, name: item.name, kind: item.kind }, secret };
    },
  };
}

function buildSuppliedSecret(
  p: Record<string, unknown>,
  r: PasswordRequest,
  provider: "typed" | "1password",
): { matchedName: string; secret: PasswordSecret } | null {
  const matchedName =
    (typeof p.matchedName === "string" && p.matchedName.trim() !== "" ? p.matchedName.trim() : "") ||
    r.query ||
    r.uri ||
    "Credential";
  const value = typeof p.value === "string" ? p.value : "";
  const username = typeof p.username === "string" ? p.username : "";
  const password = typeof p.password === "string" ? p.password : "";
  const privateKey = typeof p.privateKey === "string" ? p.privateKey : "";
  const kind: PasswordKind =
    r.kind ?? (r.mode === "ssh" || privateKey !== "" ? "ssh_key" : username !== "" || password !== "" ? "login" : "token");

  if (kind === "ssh_key") {
    const pk = privateKey || value;
    if (pk.trim() === "") return null;
    return {
      matchedName,
      secret: { kind: "ssh_key", name: matchedName, provider, fields: { private_key: pk } },
    };
  }
  if (kind === "login") {
    const pw = password || value;
    if (pw === "") return null;
    return {
      matchedName,
      secret: {
        kind: "login",
        name: matchedName,
        provider,
        fields: { ...(username !== "" ? { username } : {}), password: pw },
      },
    };
  }
  const tok = value || password;
  if (tok === "") return null;
  return {
    matchedName,
    secret: { kind: "token", name: matchedName, provider, fields: { value: tok } },
  };
}

function nativeAvailable(inner: Inner): boolean {
  return inner.host.appKeys === true
    && typeof inner.host.secureGet === "function"
    && typeof inner.host.secureSet === "function"
    && typeof inner.host.secureDelete === "function";
}

function fail(code: string, message: string): Effect.Effect<never, CoreError> {
  return Effect.fail(new CoreError(code, message));
}

function nowS(inner: Inner): number {
  return Math.floor(inner.host.nowMs() / 1000);
}

function notifyChanged(inner: Inner, ws: string | null = null): void {
  const m = mem(inner);
  if (ws === null) m.seen.touch();
  else m.seen.touch(ws);
  inner.views?.passwordsChanged?.(ws);
  inner.store.turn();
}

function armLockTimer(inner: Inner): void {
  const m = mem(inner);
  if (!m.unlocked || !m.config) return;
  const minutes = Math.max(1, Math.min(1440, m.config.timeoutMinutes || DEFAULT_TIMEOUT_MINUTES));
  const ms = minutes * 60_000;
  const until = inner.host.nowMs() + ms;
  const gen = ++m.lockGen;
  m.unlockUntil = until;
  inner.runner.fork(
    Effect.andThen(
      Effect.sleep(ms), // timer: lock password manager after configured idle timeout
      Effect.sync(() => {
        if (m.lockGen === gen && m.unlocked && m.unlockUntil <= inner.host.nowMs()) {
          clearUnlockedMemory(inner);
          notifyChanged(inner, null);
        }
      }),
    ),
  );
}

function clearUnlockedMemory(inner: Inner, opts?: { cancelQueued?: boolean }): void {
  const m = mem(inner);
  m.lockGen += 1;
  m.unlockEpoch += 1;
  if (opts?.cancelQueued !== false) {
    m.cancelEpoch += 1;
  }
  m.unlocked = false;
  m.unlockUntil = 0;
  m.userKey = null;
  m.accessToken = null;
  m.tokenServerUrl = null;
  m.tokenEmail = null;
  m.tokenExpiresAt = 0;
  m.items = [];
  m.folders = [];
  m.signinShownUsernames.clear();
  m.policyDefaultMatch = null;
  m.lastSyncAt = 0;
}

/// Clears in-memory unlocked password-manager state when the signed-in still.fail account set changes,
/// keeping the device-local connection config intact (matches Pion `passwords_let_go`).
function clearUnlockedOnAccountChange(inner: Inner): void {
  const m = mems.get(inner);
  if (!m) return;
  m.accountEpoch += 1;
  clearUnlockedMemory(inner);
  m.requests.clear();
  m.history.clear();
  m.settled.clear();
  m.pinLockedOut = false;
  notifyChanged(inner, null);
}

function hasValidCachedToken(m: MemState, config: BitwardenConfig, nowMs: number): boolean {
  return (
    m.accessToken !== null &&
    m.tokenServerUrl === config.serverUrl &&
    m.tokenEmail === config.email &&
    nowMs < m.tokenExpiresAt - 30_000
  );
}

function loadConfig(inner: Inner): Effect.Effect<BitwardenConfig | null> {
  return Effect.suspend(() => {
    const m = mem(inner);
    if (m.loaded) return Effect.succeed(m.config);
    return m.loadLock.withPermits(1)(
      Effect.gen(function* () {
        if (m.loaded) return m.config;
        const rawEnabled = yield* Effect.orElseSucceed(inner.host.storageGet(ENABLED_KEY), () => null);
        const raw = yield* Effect.orElseSucceed(inner.host.storageGet(CONFIG_KEY), () => null);
        if (m.loaded) return m.config;
        m.loaded = true;
        m.enabled = rawEnabled !== null && fromUtf8(rawEnabled).trim() === "1";
        if (!raw) {
          m.config = null;
          return null;
        }
        try {
          const parsed = JSON.parse(fromUtf8(raw)) as unknown;
          if (isObject(parsed) && parsed.v === 1 && parsed.provider === "bitwarden" && typeof parsed.serverUrl === "string" && typeof parsed.email === "string") {
            m.config = parsed as BitwardenConfig;
            if (rawEnabled === null) m.enabled = true;
            return m.config;
          }
        } catch {
          // ignore corrupt config
        }
        m.config = null;
        return null;
      }),
    );
  });
}

function saveConfig(inner: Inner, config: BitwardenConfig): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    yield* Effect.mapError(inner.host.storageSet(CONFIG_KEY, utf8(JSON.stringify(config))), asCoreError);
    const m = mem(inner);
    m.config = config;
    m.loaded = true;
  });
}

function saveCredentials(inner: Inner, creds: StoredCredentials): Effect.Effect<void, CoreError> {
  if (!inner.host.secureSet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.mapError(
    inner.host.secureSet(CREDS_KEY, utf8(JSON.stringify(creds)), { user: false }),
    asCoreError,
  );
}

function loadCredentials(inner: Inner): Effect.Effect<StoredCredentials | null, CoreError> {
  if (!inner.host.secureGet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.gen(function* () {
    const raw = yield* Effect.mapError(inner.host.secureGet!(CREDS_KEY, { user: false }), asCoreError);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(fromUtf8(raw)) as unknown;
      return isObject(parsed) ? (parsed as StoredCredentials) : null;
    } catch {
      return null;
    }
  });
}

function savePinBlob(inner: Inner, blob: StoredPinBlob): Effect.Effect<void, CoreError> {
  if (!inner.host.secureSet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.mapError(
    inner.host.secureSet(PIN_USER_KEY, utf8(JSON.stringify(blob)), { user: false }),
    asCoreError,
  );
}

function loadPinBlob(inner: Inner): Effect.Effect<StoredPinBlob | null, CoreError> {
  if (!inner.host.secureGet) return fail("password_unavailable", t("core-views.passwords.unavailable"));
  return Effect.gen(function* () {
    const raw = yield* Effect.mapError(inner.host.secureGet!(PIN_USER_KEY, { user: false }), asCoreError);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(fromUtf8(raw)) as unknown;
      if (isObject(parsed) && parsed.v === 1 && typeof parsed.salt === "string" && typeof parsed.wrapped === "string") {
        return {
          v: 1,
          salt: parsed.salt,
          wrapped: parsed.wrapped,
          failures: typeof parsed.failures === "number" ? parsed.failures : 0,
        };
      }
      return null;
    } catch {
      return null;
    }
  });
}

function randomHex(inner: Inner, bytes: number): string {
  const b = new Uint8Array(bytes);
  inner.host.randomBytes(b);
  return hex(b);
}

type CallEntry = {
  readonly accountEpoch: number;
  readonly authGlobalGen: number;
  readonly unlockEpoch: number;
  readonly cancelEpoch: number;
  readonly connectionEpoch: number;
  readonly hadLoaded: boolean;
  readonly serverUrl: string | null;
  readonly email: string | null;
};

function captureEntry(inner: Inner): CallEntry {
  const m = mem(inner);
  return {
    accountEpoch: m.accountEpoch,
    authGlobalGen: inner.store.authGen.globalGen,
    unlockEpoch: m.unlockEpoch,
    cancelEpoch: m.cancelEpoch,
    connectionEpoch: m.connectionEpoch,
    hadLoaded: m.loaded,
    serverUrl: m.config?.serverUrl ?? null,
    email: m.config?.email ?? null,
  };
}

function checkAccountFence(inner: Inner, entry: CallEntry): Effect.Effect<void, CoreError> {
  return Effect.suspend(() => {
    const m = mem(inner);
    if (m.accountEpoch !== entry.accountEpoch || inner.store.authGen.globalGen !== entry.authGlobalGen) {
      return fail("auth_stale", t("core-misc.auth.stale"));
    }
    return Effect.void;
  });
}

function inStateTurn<A>(
  inner: Inner,
  entry: CallEntry,
  effect: Effect.Effect<A, CoreError>,
  opts?: { fence?: "unlock" | "cancel" },
): Effect.Effect<A, CoreError> {
  return Effect.suspend(() => {
    const m = mem(inner);
    const checkTurnFence = (): Effect.Effect<void, CoreError> =>
      Effect.gen(function* () {
        yield* checkAccountFence(inner, entry);
        if (opts?.fence === "unlock" && mem(inner).unlockEpoch !== entry.unlockEpoch) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
        if (opts?.fence === "cancel" && mem(inner).cancelEpoch !== entry.cancelEpoch) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
      });
    return m.stateTurn.withPermits(1)(
      Effect.gen(function* () {
        yield* checkTurnFence();
        yield* loadConfig(inner);
        yield* checkTurnFence();
        return yield* effect;
      }),
    );
  });
}

function fetchAccessToken(
  inner: Inner,
  config: BitwardenConfig,
  urls: BitwardenUrls,
  checkFence?: () => Effect.Effect<void, CoreError>,
): Effect.Effect<{ accessToken: string; expiresAt: number }, CoreError> {
  return Effect.gen(function* () {
    if (checkFence) yield* checkFence();
    const m = mem(inner);
    if (hasValidCachedToken(m, config, inner.host.nowMs())) {
      return { accessToken: m.accessToken!, expiresAt: m.tokenExpiresAt };
    }
    const creds = yield* loadCredentials(inner);
    if (checkFence) yield* checkFence();
    if (!creds) {
      return yield* fail("password_auth_expired", t("core-views.passwords.authMissing"));
    }
    if (
      (creds.serverUrl !== undefined && creds.serverUrl !== config.serverUrl) ||
      (creds.email !== undefined && creds.email !== config.email)
    ) {
      return yield* fail("password_corrupt", t("core-views.passwords.settingsUnreadable"));
    }
    if (creds.refreshToken) {
      const refreshed = yield* refreshAccessToken(inner.host, urls, creds.refreshToken);
      if (checkFence) yield* checkFence();
      const expiresAt = inner.host.nowMs() + refreshed.expiresIn * 1000;
      if (refreshed.refreshToken && refreshed.refreshToken !== creds.refreshToken) {
        yield* saveCredentials(inner, {
          ...creds,
          refreshToken: refreshed.refreshToken,
          serverUrl: config.serverUrl,
          email: config.email,
        });
        if (checkFence) yield* checkFence();
      }
      return { accessToken: refreshed.accessToken, expiresAt };
    }
    if (creds.clientId && creds.clientSecret) {
      const tokenOut = yield* loginApiKey(inner.host, urls, {
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        deviceId: config.deviceId,
        deviceName: "still.fail",
      });
      if (checkFence) yield* checkFence();
      if (tokenOut.kind !== "ok") {
        return yield* fail("password_auth_expired", t("core-views.passwords.apiKeyFailed"));
      }
      return {
        accessToken: tokenOut.accessToken,
        expiresAt: inner.host.nowMs() + tokenOut.expiresIn * 1000,
      };
    }
    return yield* fail("password_auth_expired", t("core-views.passwords.sessionExpired"));
  });
}

function clearCachedAccessToken(m: MemState, expectedToken?: string): void {
  if (expectedToken !== undefined && m.accessToken !== expectedToken) return;
  m.accessToken = null;
  m.tokenServerUrl = null;
  m.tokenEmail = null;
  m.tokenExpiresAt = 0;
}

function syncVaultWithRetry(
  inner: Inner,
  config: BitwardenConfig,
  urls: BitwardenUrls,
  userKey: SymmetricKey,
  checkFence: () => Effect.Effect<void, CoreError>,
): Effect.Effect<{ tok: { accessToken: string; expiresAt: number }; synced: SyncResult }, CoreError> {
  return Effect.gen(function* () {
    yield* checkFence();
    const hadCached = hasValidCachedToken(mem(inner), config, inner.host.nowMs());
    const tok1 = yield* fetchAccessToken(inner, config, urls, checkFence);
    const first = yield* Effect.result(syncVault(inner.host, urls, tok1.accessToken, userKey));
    if (first._tag === "Success") return { tok: tok1, synced: first.success };
    if (first.failure.code !== "password_auth_expired") return yield* Effect.fail(first.failure);
    clearCachedAccessToken(mem(inner), tok1.accessToken);
    if (!hadCached) return yield* Effect.fail(first.failure);
    yield* checkFence();
    const tok2 = yield* fetchAccessToken(inner, config, urls, checkFence);
    const second = yield* Effect.result(syncVault(inner.host, urls, tok2.accessToken, userKey));
    if (second._tag === "Success") return { tok: tok2, synced: second.success };
    if (second.failure.code === "password_auth_expired") clearCachedAccessToken(mem(inner), tok2.accessToken);
    return yield* Effect.fail(second.failure);
  });
}

function ensureAccessToken(
  inner: Inner,
  config: BitwardenConfig,
  urls: BitwardenUrls,
  checkFence?: () => Effect.Effect<void, CoreError>,
): Effect.Effect<string, CoreError> {
  return Effect.gen(function* () {
    const tok = yield* fetchAccessToken(inner, config, urls, checkFence);
    if (checkFence) yield* checkFence();
    const m = mem(inner);
    m.accessToken = tok.accessToken;
    m.tokenServerUrl = config.serverUrl;
    m.tokenEmail = config.email;
    m.tokenExpiresAt = tok.expiresAt;
    return tok.accessToken;
  });
}

function storeUserKeyOnly(
  inner: Inner,
  userKey: SymmetricKey,
  method: UnlockMethod,
  pin?: string,
): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!inner.host.secureSet) {
      return yield* fail("password_unavailable", t("core-views.passwords.unavailable"));
    }
    if (method === "biometric") {
      const raw = joinSymmetricKey(userKey);
      try {
        yield* Effect.mapError(inner.host.secureSet(BIO_USER_KEY, raw, { user: true }), asCoreError);
      } finally {
        raw.fill(0);
      }
    } else if (method === "pin") {
      if (!pin || pin.length < 4) {
        return yield* fail("password_pin_invalid", t("core-views.passwords.pinTooShort"));
      }
      const salt = new Uint8Array(16);
      const iv = new Uint8Array(16);
      inner.host.randomBytes(salt);
      inner.host.randomBytes(iv);
      const wrapped = wrapUserKeyWithPin(userKey, pin, salt, iv, inner.host.pbkdf2Sha256?.bind(inner.host));
      yield* savePinBlob(inner, { v: 1, salt: base64(salt), wrapped, failures: 0 });
    }
  });
}

function forgetOtherUnlockKeys(inner: Inner, method: UnlockMethod): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!inner.host.secureDelete) return;
    if (method !== "pin") {
      yield* Effect.ignore(inner.host.secureDelete(PIN_USER_KEY));
    }
    if (method !== "biometric") {
      yield* Effect.ignore(inner.host.secureDelete(BIO_USER_KEY));
    }
  });
}

/// Persists a new Bitwarden connection in commit order (`CREDS_KEY` -> `CONFIG_KEY` -> `ENABLED_KEY` -> chosen unlock
/// key slot, then removes unused unlock slots) and rolls back `CONFIG_KEY`, `CREDS_KEY`, and `ENABLED_KEY` to the
/// previous connection if any write fails or the fence trips before commit (matches Pion `pw_connect_keep_k`).
function persistConnectWithRollback(
  inner: Inner,
  config: BitwardenConfig,
  creds: StoredCredentials,
  userKey: SymmetricKey,
  unlockMethod: UnlockMethod,
  pin: string | undefined,
  checkFence: () => Effect.Effect<void, CoreError>,
): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!inner.host.secureGet || !inner.host.secureSet || !inner.host.secureDelete) {
      return yield* fail("password_unavailable", t("core-views.passwords.unavailable"));
    }
    const m = mem(inner);
    const prevConfig = m.config;
    const prevEnabled = m.enabled;
    const prevCredsRaw = yield* Effect.mapError(inner.host.secureGet(CREDS_KEY, { user: false }), asCoreError);

    const zeroPrevCreds = () => {
      if (prevCredsRaw) prevCredsRaw.fill(0);
    };

    let wroteCreds = false;
    let wroteConfig = false;
    let wroteEnabled = false;

    const restoreAndFail = (err: CoreError): Effect.Effect<never, CoreError> =>
      Effect.gen(function* () {
        let allRestored = true;
        let configMatchesPrev = !wroteConfig;
        if (wroteConfig) {
          const cfgRestore = yield* Effect.result(
            prevConfig
              ? Effect.mapError(inner.host.storageSet(CONFIG_KEY, utf8(JSON.stringify(prevConfig))), asCoreError)
              : Effect.mapError(inner.host.storageDelete(CONFIG_KEY), asCoreError),
          );
          if (cfgRestore._tag === "Failure") {
            allRestored = false;
          } else {
            configMatchesPrev = true;
          }
        }
        // Restore credentials whenever config still/again matches prevConfig, so disk never pairs old config with new
        // creds or vice versa (including when CONFIG_KEY failed to write and stayed at prevConfig).
        if (wroteCreds && configMatchesPrev) {
          const credsRestore = yield* Effect.result(
            prevCredsRaw
              ? Effect.mapError(inner.host.secureSet!(CREDS_KEY, prevCredsRaw, { user: false }), asCoreError)
              : Effect.mapError(inner.host.secureDelete!(CREDS_KEY), asCoreError),
          );
          if (credsRestore._tag === "Failure") allRestored = false;
        }
        if (wroteEnabled) {
          const enRestore = yield* Effect.result(
            Effect.mapError(inner.host.storageSet(ENABLED_KEY, utf8(prevEnabled ? "1" : "0")), asCoreError),
          );
          if (enRestore._tag === "Failure") allRestored = false;
        }
        zeroPrevCreds();
        if (allRestored) {
          m.config = prevConfig;
          m.enabled = prevEnabled;
          m.loaded = true;
        } else {
          m.config = null;
          m.loaded = false;
        }
        notifyChanged(inner, null);
        return yield* Effect.fail(err);
      });

    const step = (eff: Effect.Effect<void, CoreError>, onWritten?: () => void): Effect.Effect<void, CoreError> =>
      Effect.gen(function* () {
        const fenced = yield* Effect.result(checkFence());
        if (fenced._tag === "Failure") return yield* restoreAndFail(fenced.failure);
        const res = yield* Effect.result(eff);
        if (res._tag === "Failure") return yield* restoreAndFail(res.failure);
        if (onWritten) onWritten();
      });

    yield* step(saveCredentials(inner, creds), () => {
      wroteCreds = true;
    });
    yield* step(Effect.mapError(inner.host.storageSet(CONFIG_KEY, utf8(JSON.stringify(config))), asCoreError), () => {
      wroteConfig = true;
    });
    yield* step(Effect.mapError(inner.host.storageSet(ENABLED_KEY, utf8("1")), asCoreError), () => {
      wroteEnabled = true;
    });
    yield* step(storeUserKeyOnly(inner, userKey, unlockMethod, pin));
    zeroPrevCreds();
    yield* forgetOtherUnlockKeys(inner, unlockMethod);
  });
}

function askStation(inner: Inner, address: string, method: string, path: string, body: unknown = null, ctx: SpanContext | null = null) {
  return inner.stations.requests.call(StationAddr.parse(address), method, path, body, { quiet: true, ctx });
}

function stationsOf(inner: Inner, ws: string): string[] {
  const raw = get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations");
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const s of raw) {
    if (isObject(s) && typeof s.id === "string" && s.id !== "" && !seen.has(s.id)) {
      seen.add(s.id);
      out.push(s.id);
    }
  }
  return out;
}

function settledKey(ws: string, requestId: string): string {
  return `${ws}\0${requestId}`;
}

function settleEnded(inner: Inner, ws: string, requestId: string): void {
  const m = mem(inner);
  const key = settledKey(ws, requestId);
  m.requests.get(ws)?.delete(requestId);
  if (!m.settled.has(key)) {
    m.settled.set(key, { status: "ended" });
  }
  notifyChanged(inner, ws);
}

function readStation(inner: Inner, address: string): Effect.Effect<boolean> {
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  return Effect.gen(function* () {
    const res = yield* Effect.orElseSucceed(
      askStation(inner, address, "GET", "/passwords/requests"),
      () => null,
    );
    if (!isObject(res) || !Array.isArray(res.requests)) return false;
    const m = mem(inner);
    let map = m.requests.get(ws);
    if (!map) {
      map = new Map();
      m.requests.set(ws, map);
    }
    // Remove previous requests from this station before repopulating.
    for (const [id, entry] of map.entries()) {
      if (entry.station === station) map.delete(id);
    }
    for (const r of res.requests) {
      if (!isObject(r) || typeof r.id !== "string" || r.status !== "pending") continue;
      if (m.settled.has(settledKey(ws, r.id))) continue;
      map.set(r.id, { request: r as PasswordRequest, station });
    }
    if (Array.isArray(res.history)) {
      let hmap = m.history.get(ws);
      if (!hmap) {
        hmap = new Map();
        m.history.set(ws, hmap);
      }
      for (const h of res.history) {
        if (!isObject(h) || typeof h.id !== "string") continue;
        hmap.set(h.id, h as PasswordHistoryEntry);
        if (typeof h.status === "string" && h.status !== "" && h.status !== "pending") {
          map.delete(h.id);
          const key = settledKey(ws, h.id);
          const prev = m.settled.get(key);
          if (!prev || prev.status === "ended") {
            const matched = isObject(h.matched) ? h.matched : null;
            const provider = typeof matched?.provider === "string" ? matched.provider : typeof h.provider === "string" ? h.provider : undefined;
            const matchedName = typeof matched?.name === "string" ? matched.name : typeof h.matchedName === "string" ? h.matchedName : undefined;
            m.settled.set(key, {
              status: h.status,
              ...(provider ? { provider } : {}),
              ...(matchedName ? { matchedName } : {}),
            });
          }
        }
      }
    }
    notifyChanged(inner, ws);
    return true;
  });
}

function refreshStations(inner: Inner, ws: string, stations: string[], requestId: string): Effect.Effect<boolean> {
  if (stations.length === 0) return Effect.succeed(false);
  const m = mem(inner);
  const key = settledKey(ws, requestId);
  return Effect.map(
    answersOf(
      inner,
      stations.map((s) => readStation(inner, `${ws}/${s}`)),
      () => (m.requests.get(ws)?.has(requestId) || m.settled.has(key) ? 0 : OTHERS_MS),
    ),
    (answers) => answers.length === stations.length && answers.every((r) => r._tag === "Success" && r.success),
  );
}

function heardEvent(inner: Inner, address: string, name: string, data: unknown): void {
  if (name !== "password-request" || !isObject(data) || typeof data.id !== "string") return;
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  const m = mem(inner);
  let map = m.requests.get(ws);
  if (!map) {
    map = new Map();
    m.requests.set(ws, map);
  }
  const matched = isObject(data.matched) ? data.matched : null;
  const matchedProvider = typeof matched?.provider === "string" ? matched.provider : typeof data.provider === "string" ? data.provider : undefined;
  const matchedName = typeof matched?.name === "string" ? matched.name : typeof data.matchedName === "string" ? data.matchedName : undefined;
  const key = settledKey(ws, data.id);
  if (data.status === "pending") {
    if (!m.settled.has(key)) {
      map.set(data.id, { request: data as PasswordRequest, station });
    }
  } else {
    map.delete(data.id);
    const prev = m.settled.get(key);
    m.settled.set(key, {
      status: String(data.status ?? "ended"),
      ...(matchedProvider ? { provider: matchedProvider } : prev?.provider ? { provider: prev.provider } : {}),
      ...(matchedName ? { matchedName } : prev?.matchedName ? { matchedName: prev.matchedName } : {}),
      ...(prev?.scope ? { scope: prev.scope } : {}),
      ...(prev?.approvedTimeoutKind ? { approvedTimeoutKind: prev.approvedTimeoutKind } : {}),
      ...(prev?.approvedTimeoutSeconds !== undefined ? { approvedTimeoutSeconds: prev.approvedTimeoutSeconds } : {}),
    });
  }
  let hmap = m.history.get(ws);
  if (!hmap) {
    hmap = new Map();
    m.history.set(ws, hmap);
  }
  hmap.set(data.id, {
    id: data.id,
    ws,
    session: typeof data.session === "string" ? data.session : "",
    chat: typeof data.chat === "string" ? data.chat : "",
    query: typeof data.query === "string" ? data.query : "",
    ...(typeof data.uri === "string" ? { uri: data.uri } : {}),
    ...(data.kind === "token" || data.kind === "login" || data.kind === "ssh_key" ? { kind: data.kind } : {}),
    mode: (data.mode === "proxy" || data.mode === "ssh" || data.mode === "file" ? data.mode : "env"),
    hosts: Array.isArray(data.hosts) ? data.hosts.filter((h): h is string => typeof h === "string") : [],
    status: (data.status as PasswordRequest["status"]) ?? "pending",
    at: typeof data.at === "number" ? data.at : 0,
    ...(typeof data.decidedAt === "number" ? { decidedAt: data.decidedAt } : {}),
    ...(matchedProvider ? { provider: matchedProvider } : {}),
    ...(matchedName ? { matchedName } : {}),
    uses: Array.isArray(data.uses)
      ? data.uses.flatMap((u) =>
          isObject(u) && typeof u.at === "number" && typeof u.command === "string"
            ? [{ at: u.at, command: u.command, ...(typeof u.host === "string" ? { host: u.host } : {}) }]
            : [],
        )
      : [],
  });
  notifyChanged(inner, ws);
}

function customFieldsJson(item: BitwardenItem, mode: PasswordMode | undefined): { custom?: string } {
  const kept = filterCustomFieldsForGrant(item.fields, mode);
  if (kept.length === 0) return {};
  return { custom: JSON.stringify(kept) };
}

function extractSecret(
  item: BitwardenItem,
  provider: string,
  requestedKind?: PasswordKind,
  mode?: PasswordMode,
): PasswordSecret | null {
  const kind: PasswordKind = requestedKind ?? item.kind;
  const custom = customFieldsJson(item, mode);
  if (kind === "ssh_key") {
    if (!item.sshPrivateKey) return null;
    return {
      kind: "ssh_key",
      name: item.name,
      provider,
      fields: {
        private_key: item.sshPrivateKey,
        ...(item.sshPublicKey ? { public_key: item.sshPublicKey } : {}),
        ...custom,
      },
    };
  }
  if (kind === "login") {
    if (!item.password) return null;
    return {
      kind: "login",
      name: item.name,
      provider,
      fields: {
        ...(item.username ? { username: item.username } : {}),
        password: item.password,
        ...custom,
      },
    };
  }
  // token
  if (!item.password) return null;
  return {
    kind: "token",
    name: item.name,
    provider,
    fields: { value: item.password, ...custom },
  };
}

export type PasswordCardMatch = {
  id: string;
  name: string;
  kind: PasswordKind;
  noticeFields?: string[];
  envFields?: string[];
};

function cardMatchOf(item: BitwardenItem, mode: string | undefined): PasswordCardMatch {
  const disc = customFieldDisclosure(item.fields, mode);
  return {
    id: item.id,
    name: item.name,
    kind: item.kind,
    ...(disc.noticeFields ? { noticeFields: disc.noticeFields } : {}),
    ...(disc.envFields ? { envFields: disc.envFields } : {}),
  };
}

/// Answer metadata for a `$.password` card shown in a chat message (`views/views.ts`).
export function passwordCardAnswer(
  inner: Inner,
  ws: string,
  ask: { request: string; query?: string; uri?: string; kind?: PasswordKind; mode?: string },
): {
  answer: "approve" | "disabled" | "disconnected" | "locked" | "folderMissing" | "outsideFolder" | "notFound" | "elsewhere" | "decided";
  provider?: string;
  matchedItem?: PasswordCardMatch;
  matches?: PasswordCardMatch[];
  status?: string;
  matchedName?: string;
  scope?: PasswordScope;
  approvedTimeoutKind?: "idle" | "fixed";
  approvedTimeoutSeconds?: number;
} {
  const m = mem(inner);
  const settled = m.settled.get(settledKey(ws, ask.request));
  if (settled) {
    return {
      answer: "decided",
      status: settled.status,
      ...(settled.provider ? { provider: settled.provider } : {}),
      ...(settled.matchedName ? { matchedName: settled.matchedName } : {}),
      ...(settled.scope ? { scope: settled.scope } : {}),
      ...(settled.approvedTimeoutKind ? { approvedTimeoutKind: settled.approvedTimeoutKind } : {}),
      ...(settled.approvedTimeoutSeconds !== undefined ? { approvedTimeoutSeconds: settled.approvedTimeoutSeconds } : {}),
    };
  }
  if (!nativeAvailable(inner)) {
    return { answer: "elsewhere" };
  }
  if (!m.enabled) {
    return { answer: "disabled" };
  }
  if (!m.config) {
    return { answer: "disconnected" };
  }
  if (!m.unlocked) {
    return { answer: "locked", provider: m.config.provider };
  }
  if (isConfiguredFolderMissing(m)) {
    return { answer: "folderMissing", provider: m.config.provider, matches: [] };
  }
  const effectiveKind: PasswordKind | undefined = ask.kind ?? (ask.mode === "ssh" ? "ssh_key" : undefined);
  const matchQuery: ProviderMatchQuery = {
    ...(ask.query ? { name: ask.query } : {}),
    ...(ask.uri ? { uri: ask.uri } : {}),
    ...(effectiveKind ? { kind: effectiveKind } : {}),
    ...(ask.mode === "ssh" ? { sshMode: true } : {}),
  };
  const matches = matchBitwardenItems(visibleItems(m), matchQuery);
  if (matches.length === 0) {
    if (m.config.folderName?.trim() && matchBitwardenItems(m.items, matchQuery).length > 0) {
      return { answer: "outsideFolder", provider: m.config.provider, matches: [] };
    }
    return { answer: "notFound", provider: m.config.provider, matches: [] };
  }
  const top = matches[0]!;
  return {
    answer: "approve",
    provider: m.config.provider,
    matchedItem: cardMatchOf(top, ask.mode),
    matches: matches.slice(0, 5).map((it) => cardMatchOf(it, ask.mode)),
  };
}

/// View payload for topic `passwords { workspace }`.
export function passwordsView(inner: Inner, ws: string): Record<string, unknown> {
  const m = mem(inner);
  const available = nativeAvailable(inner);
  const reqMap = m.requests.get(ws);
  const requests = reqMap
    ? [...reqMap.values()].map(({ request, station }) => {
        const ans = passwordCardAnswer(inner, ws, {
          request: request.id,
          ...(request.query ? { query: request.query } : {}),
          ...(request.uri ? { uri: request.uri } : {}),
          ...(request.kind ? { kind: request.kind } : {}),
          mode: request.mode,
        });
        return {
          id: request.id,
          station,
          chat: request.chat,
          query: request.query,
          uri: request.uri ?? "",
          kind: request.kind ?? "",
          reason: request.reason,
          command: request.command ?? "",
          mode: request.mode,
          hosts: request.hosts,
          at: request.at,
          answer: ans.answer,
          ...(ans.matchedItem ? { matchedItem: ans.matchedItem } : {}),
          ...(ans.matches ? { matches: ans.matches } : {}),
        };
      })
    : [];
  const hmap = m.history.get(ws);
  const history = hmap
    ? [...hmap.values()].sort((a, b) => b.at - a.at).slice(0, 50)
    : [];
  return {
    available,
    enabled: m.enabled,
    connected: m.config !== null,
    unlocked: m.unlocked,
    pinLockedOut: m.pinLockedOut,
    autoLockAt: m.unlocked && m.unlockUntil > 0 ? Math.floor(m.unlockUntil / 1000) : 0,
    provider: m.config?.provider ?? "",
    serverUrl: m.config?.serverUrl ?? "https://vault.bitwarden.com",
    email: m.config?.email ?? "",
    authMode: m.config?.authMode ?? "password",
    unlockMethod: m.config?.unlockMethod ?? "biometric",
    timeoutMinutes: m.config?.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES,
    folderName: m.config?.folderName ?? "",
    unlockEpoch: m.unlockEpoch,
    defaultMatch: m.config?.defaultMatch ?? DEFAULT_MATCH,
    folders: m.unlocked ? folderNames(m) : [],
    itemCount: m.unlocked ? visibleItems(m).length : 0,
    requests,
    history,
  };
}

function parseExpectedFieldNames(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string") return null;
    out.push(x);
  }
  return out;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function samePendingRequest(a: PasswordRequest, b: PasswordRequest): boolean {
  return (
    a.box === b.box &&
    a.mode === b.mode &&
    a.query === b.query &&
    a.uri === b.uri &&
    a.kind === b.kind &&
    (a.command ?? "") === (b.command ?? "") &&
    (a.reason ?? "") === (b.reason ?? "") &&
    sameStringList(a.hosts ?? [], b.hosts ?? []) &&
    (a.timeout?.kind ?? "") === (b.timeout?.kind ?? "") &&
    (a.timeout?.seconds ?? 0) === (b.timeout?.seconds ?? 0)
  );
}

/// The personal logins of `items` (with a password) a sign-in card for `site` lists: those whose URI rules may fill a
/// page of it (passwords/site-match.ts, a URI without its own match detection by `fallback`); the station decides on
/// the page itself.
function effectiveDefaultMatch(m: MemState): Match {
  return m.policyDefaultMatch ?? m.config?.defaultMatch ?? DEFAULT_MATCH;
}

const matchRuleOf = (item: BitwardenItem, site: string, fallback: Match): SentRule | null =>
  matchSiteUri(site, item.uriRules ?? item.uris.map((uri) => ({ uri, match: null })), fallback);

function siteLogins(items: readonly BitwardenItem[], site: string, fallback: Match): BitwardenItem[] {
  return items.filter((item) => item.cipherType === 1 && !!item.password && matchRuleOf(item, site, fallback) !== null);
}

/// The name of the station at `address` as its workspace names it (else its id's start): who a sign-in's login goes to.
function stationNameOf(inner: Inner, address: string): string {
  const ws = ofAddress(address);
  const id = address.slice(ws.length + 1);
  const listed = (get(workspaceView(inner, ws), "stations") as unknown[] | undefined) ?? [];
  const nameOf = (s: unknown) => (isObject(s) && typeof s.name === "string" ? s.name : "");
  const name = nameOf(listed.find((s) => isObject(s) && s.id === id));
  // (always with its id's start: two of one name told apart whatever the list this device holds)
  return name === "" ? id.slice(0, 8) : `${name} (${id.slice(0, 6)})`;
}

function runCall(inner: Inner, call: Of, ctx: SpanContext, outerEntry?: CallEntry): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    // Capture account, lock, and connection generations BEFORE the cold-start config read so a sign-out,
    // lock, or replacement connect landing during that read fences this call (matches Pion `pw_fence`).
    const entry = outerEntry ?? captureEntry(inner);
    const p = call.params;
    const ws = call.workspace;

    // `lock` (and the immediate lock side of `disconnect` / `setEnabled(false)`) must not wait behind
    // a cold-start `storageGet`, so it immediately advances unlock/cancel epochs for any racing call.
    if (call.name === "lock") {
      if (!nativeAvailable(inner)) {
        return yield* fail("password_unavailable", t("core-views.passwords.unavailable"));
      }
      clearUnlockedMemory(inner);
      notifyChanged(inner, null);
      return { unlocked: false };
    }
    if (
      nativeAvailable(inner) &&
      (call.name === "disconnect" || (call.name === "setEnabled" && p.enabled !== true))
    ) {
      clearUnlockedMemory(inner);
      notifyChanged(inner, null);
    }

    yield* loadConfig(inner);

    if (call.name === "state") {
      return passwordsView(inner, ws);
    }

    if (!nativeAvailable(inner)) {
      return yield* fail("password_unavailable", t("core-views.passwords.unavailable"));
    }

    yield* checkAccountFence(inner, entry);

    switch (call.name) {
      case "setEnabled": {
        const enabled = p.enabled === true;
        if (!enabled) {
          // Lock immediately outside the turn so any in-flight connect/unlock trips its epoch fence.
          clearUnlockedMemory(inner);
          notifyChanged(inner, null);
        }
        return yield* inStateTurn(
          inner,
          entry,
          Effect.gen(function* () {
            yield* Effect.mapError(inner.host.storageSet(ENABLED_KEY, utf8(enabled ? "1" : "0")), asCoreError);
            const m = mem(inner);
            m.enabled = enabled;
            if (!enabled) {
              clearUnlockedMemory(inner);
            }
            notifyChanged(inner, null);
            yield* checkAccountFence(inner, entry);
            return passwordsView(inner, ws);
          }),
        );
      }

      case "connect": {
        const serverUrl = typeof p.serverUrl === "string" && p.serverUrl.trim() !== "" ? p.serverUrl.trim() : "https://vault.bitwarden.com";
        const urls = normalizeBitwardenUrls(serverUrl);
        const authMode = p.authMode === "apiKey" ? "apiKey" : "password";
        const email = typeof p.email === "string" ? p.email.trim() : "";
        const masterPassword = typeof p.masterPassword === "string" ? p.masterPassword : "";
        const unlockMethod: UnlockMethod = p.unlockMethod === "pin" || p.unlockMethod === "password" ? p.unlockMethod : "biometric";
        const pin = typeof p.pin === "string" ? p.pin : undefined;
        const timeoutMinutes = typeof p.timeoutMinutes === "number" && Number.isFinite(p.timeoutMinutes)
          ? Math.max(1, Math.min(1440, Math.round(p.timeoutMinutes)))
          : DEFAULT_TIMEOUT_MINUTES;
        const folderName = typeof p.folderName === "string" && p.folderName.trim() !== ""
          ? p.folderName.trim()
          : undefined;

        if (email === "") return yield* fail("password_invalid", t("core-views.passwords.emailRequired"));
        if (masterPassword === "") return yield* fail("password_invalid", t("core-views.passwords.masterRequired"));
        const clientId = authMode === "apiKey" && typeof p.clientId === "string" ? p.clientId.trim() : "";
        const clientSecret = authMode === "apiKey" && typeof p.clientSecret === "string" ? p.clientSecret.trim() : "";
        if (authMode === "apiKey" && (clientId === "" || clientSecret === "")) {
          return yield* fail("password_invalid", t("core-views.passwords.apiKeyRequired"));
        }
        if (unlockMethod === "pin" && (!pin || pin.length < 4)) {
          return yield* fail("password_pin_invalid", t("core-views.passwords.pinTooShort"));
        }

        return yield* inStateTurn(
          inner,
          entry,
          Effect.gen(function* () {
            const deviceId = mem(inner).config?.deviceId ?? randomHex(inner, 16);
            // Lock and advance unlockEpoch before starting replacement I/O so any overlapping save/approve
            // cannot mix tokens/keys/config across Bitwarden accounts or servers.
            clearUnlockedMemory(inner, { cancelQueued: false });
            notifyChanged(inner, null);
            const connectEpoch = mem(inner).unlockEpoch;
            const checkConnectFence = (): Effect.Effect<void, CoreError> =>
              Effect.gen(function* () {
                yield* checkAccountFence(inner, entry);
                if (mem(inner).unlockEpoch !== connectEpoch) {
                  return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
                }
              });

            const argon2 = inner.host.argon2id?.bind(inner.host);
            const pbkdf2Native = inner.host.pbkdf2Sha256?.bind(inner.host);

            let tokenOut;
            let kdf: KdfConfig;
            let creds: StoredCredentials;

            if (authMode === "apiKey") {
              kdf = yield* prelogin(inner.host, urls, email);
              yield* checkConnectFence();
              tokenOut = yield* loginApiKey(inner.host, urls, { clientId, clientSecret, deviceId, deviceName: "still.fail" });
              yield* checkConnectFence();
              if (tokenOut.kind !== "ok") {
                return yield* fail("password_auth", tokenOut.message);
              }
              if (tokenOut.kdf) kdf = tokenOut.kdf;
              creds = {
                clientId,
                clientSecret,
                serverUrl: urls.base,
                email,
                ...(tokenOut.refreshToken ? { refreshToken: tokenOut.refreshToken } : {}),
              };
            } else {
              kdf = yield* prelogin(inner.host, urls, email);
              yield* checkConnectFence();
              const masterKeyForHash = deriveMasterKey(masterPassword, email, kdf, argon2, pbkdf2Native);
              const masterPasswordHash = deriveMasterPasswordHash(masterKeyForHash, masterPassword);
              tokenOut = yield* loginPassword(inner.host, urls, {
                email,
                masterPasswordHash,
                deviceId,
                deviceName: "still.fail",
                ...(typeof p.twoFactorProvider === "string" ? { twoFactorProvider: p.twoFactorProvider } : {}),
                ...(typeof p.twoFactorToken === "string" && p.twoFactorToken.trim() !== "" ? { twoFactorToken: p.twoFactorToken.trim() } : {}),
                ...(typeof p.newDeviceOtp === "string" && p.newDeviceOtp.trim() !== "" ? { newDeviceOtp: p.newDeviceOtp.trim() } : {}),
              });
              yield* checkConnectFence();
              if (tokenOut.kind === "twoFactor") {
                return { status: "twoFactor", providers: tokenOut.providers, message: tokenOut.message };
              }
              if (tokenOut.kind === "newDevice") {
                return { status: "newDevice", message: tokenOut.message };
              }
              if (tokenOut.kdf) kdf = tokenOut.kdf;
              creds = {
                serverUrl: urls.base,
                email,
                ...(tokenOut.refreshToken ? { refreshToken: tokenOut.refreshToken } : {}),
              };
            }

            // Derive master key (with final KDF params) and decrypt user symmetric key.
            // Never store `masterPassword` anywhere!
            const masterKey = deriveMasterKey(masterPassword, email, kdf, argon2, pbkdf2Native);
            let protectedKey = tokenOut.protectedKey ?? "";
            if (protectedKey === "") {
              // API key flow may omit `Key` from token response; fetch `/api/sync` profile.key.
              const syncEndpoint = `${urls.api}/sync`;
              const preSyncRes = yield* Effect.mapError(
                inner.host.fetch({
                  method: "GET",
                  url: `${syncEndpoint}?excludeDomains=true`,
                  headers: [
                    ["authorization", `Bearer ${tokenOut.accessToken}`],
                    ["accept", "application/json"],
                  ],
                  body: null,
                }),
                (e) => new CoreError("password_network", t("core-views.passwords.profileFetchFailed", { error: e.message })),
              );
              yield* checkConnectFence();
              if (preSyncRes.status === 404) {
                return yield* fail(
                  "password_endpoint",
                  `Bitwarden endpoint not found: GET ${syncEndpoint} (HTTP 404). Check the server URL or whether your server supports this endpoint.`,
                );
              }
              if (preSyncRes.status < 200 || preSyncRes.status >= 300) {
                return yield* fail(
                  "password_sync",
                  `Bitwarden sync failed (GET ${syncEndpoint}, HTTP ${preSyncRes.status}).`,
                );
              }
              try {
                const parsed = JSON.parse(fromUtf8(preSyncRes.body)) as unknown;
                if (isObject(parsed) && isObject(parsed.profile) && typeof parsed.profile.key === "string") {
                  protectedKey = parsed.profile.key;
                }
              } catch {
                // handled below
              }
            }
            if (protectedKey === "") {
              return yield* fail("password_decrypt", t("core-views.passwords.missingProtectedKey"));
            }

            const userKey = yield* Effect.try({
              try: () => decryptUserKey(protectedKey, masterKey),
              catch: () => new CoreError("password_decrypt", t("core-views.passwords.wrongMasterPassword")),
            });

            // Sync items using local token/key before touching disk or publishing any in-memory connection state,
            // so a failed initial sync leaves the previous connection untouched and never exposes half-published state.
            yield* checkConnectFence();
            const synced = yield* syncVault(inner.host, urls, tokenOut.accessToken, userKey);
            yield* checkConnectFence();

            const finalProtectedKey = synced.protectedKey && synced.protectedKey !== "" ? synced.protectedKey : protectedKey;
            const config: BitwardenConfig = {
              v: 1,
              provider: "bitwarden",
              serverUrl: urls.base,
              email,
              authMode,
              deviceId,
              kdf,
              protectedKey: finalProtectedKey,
              unlockMethod,
              timeoutMinutes,
              ...(folderName ? { folderName } : {}),
            };

            yield* persistConnectWithRollback(inner, config, creds, userKey, unlockMethod, pin, checkConnectFence);

            const m = mem(inner);
            if (m.unlockEpoch !== connectEpoch) {
              // Disk committed the new connection just as lock/sign-out fired: keep memory synced to disk, locked.
              m.connectionEpoch += 1;
              m.config = config;
              m.loaded = true;
              m.enabled = true;
              m.pinLockedOut = false;
              notifyChanged(inner, null);
              yield* checkAccountFence(inner, entry);
              return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
            }

            // Atomically publish account, token, key, items, and unlocked state together after sync + persistence.
            // Advance connectionEpoch and unlockEpoch so any queued unlock/setSettings from before/during this
            // connect is fenced out.
            m.connectionEpoch += 1;
            m.unlockEpoch += 1;
            m.config = config;
            m.loaded = true;
            m.enabled = true;
            m.accessToken = tokenOut.accessToken;
            m.tokenServerUrl = config.serverUrl;
            m.tokenEmail = config.email;
            m.tokenExpiresAt = inner.host.nowMs() + tokenOut.expiresIn * 1000;
            m.items = synced.items;
            m.folders = synced.folders;
            m.policyDefaultMatch = synced.policyDefaultMatch;
            m.lastSyncAt = inner.host.nowMs();
            m.userKey = userKey;
            m.unlocked = true;
            m.pinLockedOut = false;
            armLockTimer(inner);
            notifyChanged(inner, null);
            return { status: "connected", itemCount: visibleItems(m).length };
          }),
          { fence: "cancel" },
        );
      }

      case "unlock": {
        return yield* inStateTurn(
          inner,
          entry,
          Effect.gen(function* () {
            const m0 = mem(inner);
            if (!m0.enabled) {
              return yield* fail("password_disabled", t("core-views.passwords.disabled"));
            }
            const config = m0.config;
            if (!config) {
              return yield* fail("password_disconnected", t("core-views.passwords.disconnected"));
            }
            const epoch = m0.unlockEpoch;
            const checkUnlockFence = (): Effect.Effect<void, CoreError> =>
              Effect.gen(function* () {
                yield* checkAccountFence(inner, entry);
                const cur = mem(inner);
                if (
                  cur.unlockEpoch !== epoch ||
                  !cur.enabled ||
                  cur.config === null ||
                  cur.config.serverUrl !== config.serverUrl ||
                  cur.config.email !== config.email
                ) {
                  return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
                }
              });

            const masterPassword = typeof p.masterPassword === "string" && p.masterPassword !== "" ? p.masterPassword : null;
            const pin = typeof p.pin === "string" && p.pin !== "" ? p.pin : null;
            let userKey: SymmetricKey | null = null;

            if (masterPassword !== null) {
              const argon2 = inner.host.argon2id?.bind(inner.host);
              const masterKey = deriveMasterKey(masterPassword, config.email, config.kdf, argon2, inner.host.pbkdf2Sha256?.bind(inner.host));
              userKey = yield* Effect.try({
                try: () => decryptUserKey(config.protectedKey, masterKey),
                catch: () => new CoreError("password_decrypt", t("core-views.passwords.wrongMasterPassword")),
              });
            } else if (config.unlockMethod === "biometric") {
              const raw = yield* Effect.mapError(
                inner.host.secureGet!(BIO_USER_KEY, { user: true, reason: t("core-views.passwords.biometricReason") }),
                asCoreError,
              );
              if (!raw) {
                return yield* fail("password_unlock_password", t("core-views.passwords.biometricUnavailable"));
              }
              userKey = yield* Effect.try({
                try: () => splitSymmetricKey(raw),
                catch: () => new CoreError("password_unlock_password", t("core-views.passwords.storedKeyInvalid")),
              });
            } else if (config.unlockMethod === "pin") {
              if (pin === null) {
                return yield* fail("password_pin_required", t("core-views.passwords.pinRequired"));
              }
              if (mem(inner).pinLockedOut) {
                return yield* fail("password_unlock_password", t("core-views.passwords.pinUnavailable"));
              }
              const blob = yield* loadPinBlob(inner);
              if (!blob || blob.failures >= MAX_PIN_FAILURES) {
                if (blob) yield* Effect.ignore(inner.host.secureDelete!(PIN_USER_KEY));
                mem(inner).pinLockedOut = true;
                notifyChanged(inner, null);
                return yield* fail("password_unlock_password", t("core-views.passwords.pinUnavailable"));
              }
              const salt = fromBase64(blob.salt);
              if (!salt) {
                yield* Effect.ignore(inner.host.secureDelete!(PIN_USER_KEY));
                mem(inner).pinLockedOut = true;
                notifyChanged(inner, null);
                return yield* fail("password_unlock_password", t("core-views.passwords.pinReset"));
              }
              const unwrapped = yield* Effect.result(Effect.try({
                try: () => unwrapUserKeyWithPin(blob.wrapped, pin, salt, inner.host.pbkdf2Sha256?.bind(inner.host)),
                catch: () => new CoreError("password_pin_wrong", t("core-views.passwords.pinWrong", { n: 0 })),
              }));
              if (unwrapped._tag === "Failure") {
                const failures = blob.failures + 1;
                if (failures >= MAX_PIN_FAILURES) {
                  const del = yield* Effect.result(inner.host.secureDelete!(PIN_USER_KEY));
                  if (del._tag === "Failure") {
                    yield* Effect.ignore(savePinBlob(inner, { ...blob, failures }));
                  }
                  mem(inner).pinLockedOut = true;
                  notifyChanged(inner, null);
                  return yield* fail("password_pin_lockout", t("core-views.passwords.pinLockout"));
                }
                yield* savePinBlob(inner, { ...blob, failures });
                return yield* fail("password_pin_wrong", t("core-views.passwords.pinWrong", { n: MAX_PIN_FAILURES - failures }));
              }
              if (blob.failures > 0) {
                yield* savePinBlob(inner, { ...blob, failures: 0 });
              }
              userKey = unwrapped.success;
            } else {
              return yield* fail("password_unlock_password", t("core-views.passwords.enterMasterPassword"));
            }

            yield* checkUnlockFence();
            const urls = normalizeBitwardenUrls(config.serverUrl);
            const syncRes = yield* Effect.result(
              Effect.gen(function* () {
                const { tok, synced } = yield* syncVaultWithRetry(inner, config, urls, userKey, checkUnlockFence);
                yield* checkUnlockFence();
                let nextConfig = config;
                if (synced.protectedKey && synced.protectedKey !== config.protectedKey) {
                  nextConfig = { ...config, protectedKey: synced.protectedKey };
                  yield* Effect.mapError(inner.host.storageSet(CONFIG_KEY, utf8(JSON.stringify(nextConfig))), asCoreError);
                  yield* checkUnlockFence();
                }
                return { tok, synced, nextConfig };
              }),
            );
            const m = mem(inner);
            if (syncRes._tag === "Failure") {
              if (m.unlockEpoch === epoch) {
                clearUnlockedMemory(inner, { cancelQueued: false });
                notifyChanged(inner, null);
              }
              return yield* Effect.fail(syncRes.failure);
            }
            yield* checkUnlockFence();
            // Atomically publish token, items, key, and unlocked state together after sync completes.
            const { tok, synced, nextConfig } = syncRes.success;
            m.config = nextConfig;
            m.accessToken = tok.accessToken;
            m.tokenServerUrl = nextConfig.serverUrl;
            m.tokenEmail = nextConfig.email;
            m.tokenExpiresAt = tok.expiresAt;
            m.items = synced.items;
            m.folders = synced.folders;
            m.policyDefaultMatch = synced.policyDefaultMatch;
            m.lastSyncAt = inner.host.nowMs();
            m.userKey = userKey;
            m.unlocked = true;
            m.pinLockedOut = false;
            armLockTimer(inner);
            notifyChanged(inner, null);
            return { unlocked: true, itemCount: visibleItems(m).length };
          }),
          { fence: "unlock" },
        );
      }

      case "sync": {
        return yield* inStateTurn(
          inner,
          entry,
          Effect.gen(function* () {
            const m = mem(inner);
            if (!m.enabled) {
              return yield* fail("password_disabled", t("core-views.passwords.disabled"));
            }
            const config = m.config;
            if (!config) {
              return yield* fail("password_disconnected", t("core-views.passwords.disconnected"));
            }
            const userKey = m.userKey;
            if (!m.unlocked || !userKey) {
              return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
            }
            const epoch = m.unlockEpoch;
            const checkSyncFence = (): Effect.Effect<void, CoreError> =>
              Effect.gen(function* () {
                yield* checkAccountFence(inner, entry);
                const cur = mem(inner);
                if (
                  cur.unlockEpoch !== epoch ||
                  !cur.enabled ||
                  cur.config === null ||
                  cur.config.serverUrl !== config.serverUrl ||
                  cur.config.email !== config.email
                ) {
                  return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
                }
              });
            const urls = normalizeBitwardenUrls(config.serverUrl);
            const { tok, synced } = yield* syncVaultWithRetry(inner, config, urls, userKey, checkSyncFence);
            yield* checkSyncFence();
            let nextConfig = config;
            if (synced.protectedKey && synced.protectedKey !== config.protectedKey) {
              nextConfig = { ...config, protectedKey: synced.protectedKey };
              yield* Effect.mapError(inner.host.storageSet(CONFIG_KEY, utf8(JSON.stringify(nextConfig))), asCoreError);
              yield* checkSyncFence();
            }
            m.config = nextConfig;
            m.accessToken = tok.accessToken;
            m.tokenServerUrl = nextConfig.serverUrl;
            m.tokenEmail = nextConfig.email;
            m.tokenExpiresAt = tok.expiresAt;
            m.items = synced.items;
            m.folders = synced.folders;
            m.policyDefaultMatch = synced.policyDefaultMatch;
            m.lastSyncAt = inner.host.nowMs();
            armLockTimer(inner);
            notifyChanged(inner, null);
            return { itemCount: visibleItems(m).length };
          }),
          { fence: "unlock" },
        );
      }

      case "setSettings": {
        return yield* inStateTurn(
          inner,
          entry,
          Effect.gen(function* () {
            const checkSettingsFence = (requireUnlocked: boolean): Effect.Effect<BitwardenConfig, CoreError> =>
              Effect.gen(function* () {
                yield* checkAccountFence(inner, entry);
                const cur = mem(inner);
                if (!cur.enabled) {
                  return yield* fail("password_disabled", t("core-views.passwords.disabled"));
                }
                const curConfig = cur.config;
                if (!curConfig) {
                  return yield* fail("password_disconnected", t("core-views.passwords.disconnected"));
                }
                if (
                  cur.connectionEpoch !== entry.connectionEpoch ||
                  (entry.hadLoaded &&
                    (curConfig.serverUrl !== entry.serverUrl || curConfig.email !== entry.email))
                ) {
                  return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
                }
                if (requireUnlocked && (cur.unlockEpoch !== entry.unlockEpoch || !cur.unlocked || !cur.userKey)) {
                  return yield* fail("password_locked", t("core-views.passwords.unlockBeforeChange"));
                }
                return curConfig;
              });

            const config = yield* checkSettingsFence(false);
            const m = mem(inner);
            const nextTimeout = typeof p.timeoutMinutes === "number" && Number.isFinite(p.timeoutMinutes)
              ? Math.max(1, Math.min(1440, Math.round(p.timeoutMinutes)))
              : config.timeoutMinutes;
            const nextMethod: UnlockMethod = p.unlockMethod === "biometric" || p.unlockMethod === "pin" || p.unlockMethod === "password"
              ? p.unlockMethod
              : config.unlockMethod;
            const nextFolderName = typeof p.folderName === "string"
              ? p.folderName.trim()
              : (config.folderName ?? "");
            const methodChanged = nextMethod !== config.unlockMethod;
            const cleanupNewKeySlot = (): Effect.Effect<void> =>
              Effect.gen(function* () {
                if (!methodChanged || !inner.host.secureDelete) return;
                if (nextMethod === "biometric") {
                  yield* Effect.ignore(inner.host.secureDelete(BIO_USER_KEY));
                } else if (nextMethod === "pin") {
                  yield* Effect.ignore(inner.host.secureDelete(PIN_USER_KEY));
                }
              });

            if (methodChanged) {
              yield* checkSettingsFence(true);
              const userKey = m.userKey!;
              yield* storeUserKeyOnly(inner, userKey, nextMethod, typeof p.pin === "string" ? p.pin : undefined);
            }

            const preWriteFence = yield* Effect.result(checkSettingsFence(methodChanged));
            if (preWriteFence._tag === "Failure") {
              yield* cleanupNewKeySlot();
              return yield* Effect.fail(preWriteFence.failure);
            }

            const nextMatch = p.defaultMatch === undefined ? config.defaultMatch : uriMatchOf(p.defaultMatch);
            const nextConfig: BitwardenConfig = {
              ...config,
              timeoutMinutes: nextTimeout,
              unlockMethod: nextMethod,
            };
            if (nextMatch !== null && nextMatch !== undefined && nextMatch !== DEFAULT_MATCH) nextConfig.defaultMatch = nextMatch;
            else delete nextConfig.defaultMatch;
            if (nextFolderName !== "") nextConfig.folderName = nextFolderName;
            else delete nextConfig.folderName;

            const saveRes = yield* Effect.result(saveConfig(inner, nextConfig));
            if (saveRes._tag === "Failure") {
              yield* cleanupNewKeySlot();
              return yield* Effect.fail(saveRes.failure);
            }
            if (methodChanged) {
              m.pinLockedOut = false;
              yield* forgetOtherUnlockKeys(inner, nextMethod);
            }
            if (m.unlocked) armLockTimer(inner);
            notifyChanged(inner, null);
            return passwordsView(inner, ws);
          }),
        );
      }

      case "disconnect": {
        // Lock immediately outside the turn so any in-flight connect/unlock trips its epoch fence.
        clearUnlockedMemory(inner);
        notifyChanged(inner, null);
        return yield* inStateTurn(
          inner,
          entry,
          Effect.gen(function* () {
            clearUnlockedMemory(inner);
            yield* Effect.ignore(inner.host.storageDelete(CONFIG_KEY));
            yield* Effect.ignore(inner.host.secureDelete!(CREDS_KEY));
            yield* Effect.ignore(inner.host.secureDelete!(BIO_USER_KEY));
            yield* Effect.ignore(inner.host.secureDelete!(PIN_USER_KEY));
            const m = mem(inner);
            m.connectionEpoch += 1;
            m.config = null;
            m.pinLockedOut = false;
            m.loaded = true;
            notifyChanged(inner, null);
            return { connected: false };
          }),
        );
      }

      case "approve": {
        const requestId = typeof p.request === "string" ? p.request.trim() : "";
        if (requestId === "") return yield* fail("password_invalid", t("core-views.passwords.missingRequest"));
        const m = mem(inner);
        const key = settledKey(ws, requestId);
        if (m.settled.has(key)) {
          return yield* fail("password_not_found", t("core-views.passwords.requestNotFound"));
        }
        let entry = m.requests.get(ws)?.get(requestId);
        if (!entry) {
          const allOk = yield* refreshStations(inner, ws, stationsOf(inner, ws), requestId);
          entry = m.requests.get(ws)?.get(requestId);
          if (!entry) {
            if (allOk && !m.settled.has(key)) {
              settleEnded(inner, ws, requestId);
            }
            return yield* fail("password_not_found", t("core-views.passwords.requestNotFound"));
          }
        }
        const { request: r, station } = entry;

        const rawScope = p.scope === undefined || p.scope === null ? "once" : p.scope;
        if (rawScope !== "once" && rawScope !== "hour" && rawScope !== "chat") {
          return yield* fail("password_invalid", "scope: once, hour or chat");
        }
        const grantScope: PasswordScope = rawScope;
        let grantTimeout: PasswordTimeout | undefined;
        if (p.timeout !== undefined && p.timeout !== null) {
          if (!isObject(p.timeout)) return yield* fail("password_invalid", "invalid timeout");
          const tKind = p.timeout.kind;
          const tSecs = p.timeout.seconds;
          if (
            grantScope === "once" ||
            (tKind !== "idle" && tKind !== "fixed") ||
            typeof tSecs !== "number" ||
            !Number.isSafeInteger(tSecs) ||
            tSecs < 1 ||
            tSecs > PASSWORD_LASTS[grantScope]
          ) {
            return yield* fail("password_invalid", "invalid timeout");
          }
          grantTimeout = { kind: tKind, seconds: tSecs };
        }
        if (r.timeout && grantScope !== "once" && !grantTimeout) {
          return yield* fail("password_invalid", "this request needs an approval with its timeout; update the app");
        }

        const reqProvider = p.provider === "typed" || p.provider === "1password" ? p.provider : "bitwarden";
        let providerId: PasswordProviderId = reqProvider;
        let matchedName: string;
        let secret: PasswordSecret;

        const itemId = typeof p.itemId === "string" && p.itemId.trim() !== "" ? p.itemId.trim() : null;
        const effectiveKind: PasswordKind | undefined = r.kind ?? (r.mode === "ssh" ? "ssh_key" : undefined);
        const matchQuery: ProviderMatchQuery = {
          ...(r.query ? { name: r.query } : {}),
          ...(r.uri ? { uri: r.uri } : {}),
          ...(effectiveKind ? { kind: effectiveKind } : {}),
          ...(r.mode === "ssh" ? { sshMode: true } : {}),
        };
        const expectedNotice = parseExpectedFieldNames(p.noticeFields);
        const expectedEnv = parseExpectedFieldNames(p.envFields);
        const readBitwarden = () =>
          Effect.gen(function* () {
            if (!m.enabled) {
              return yield* fail("password_disabled", t("core-views.passwords.disabled"));
            }
            const prov = bitwardenProvider(m);
            if (!prov.isConnected()) {
              return yield* fail("password_disconnected", t("core-views.passwords.connectBeforeApprove"));
            }
            if (!prov.isUnlocked()) {
              return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
            }
            if (expectedNotice === null || expectedEnv === null) {
              return yield* fail("password_invalid", t("core-views.passwords.noMatch"));
            }
            const got = prov.read(itemId, matchQuery, r.mode);
            if ("error" in got) {
              if (got.error === "kind_mismatch") {
                return yield* fail(
                  "password_kind_mismatch",
                  t("core-views.passwords.kindMismatch", { name: got.name ?? "", kind: got.kind ?? "" }),
                );
              }
              if (isConfiguredFolderMissing(m)) {
                return yield* fail(
                  "password_folder_missing",
                  t("core-views.passwords.folderMissing", { folder: m.config!.folderName!.trim() }),
                );
              }
              const outsideFolder =
                itemId !== null
                  ? m.items.some((it) => it.id === itemId)
                  : matchBitwardenItems(m.items, matchQuery).length > 0;
              if (m.config?.folderName?.trim() && outsideFolder) {
                return yield* fail(
                  "password_outside_folder",
                  t("core-views.passwords.outsideFolder", { folder: m.config!.folderName!.trim() }),
                );
              }
              return yield* fail("password_no_match", t("core-views.passwords.noMatch"));
            }
            const fullItem = visibleItems(m).find((it) => it.id === got.item.id);
            if (itemId !== null && r.uri && r.uri.trim() !== "") {
              if (!fullItem || matchBitwardenItems([fullItem], matchQuery).length === 0) {
                return yield* fail("password_no_match", t("core-views.passwords.noMatch"));
              }
            }
            const disclosed = customFieldDisclosure(fullItem?.fields, r.mode);
            if (
              !sameStringList(disclosed.noticeFields ?? [], expectedNotice) ||
              !sameStringList(disclosed.envFields ?? [], expectedEnv)
            ) {
              return yield* fail("password_fields_changed", t("core-views.passwords.noMatch"));
            }
            return { providerId: prov.id as PasswordProviderId, matchedName: got.item.name, secret: got.secret };
          });

        if (reqProvider === "typed" || reqProvider === "1password") {
          const supplied = buildSuppliedSecret(p, r, reqProvider);
          if (!supplied) {
            return yield* fail(
              "password_invalid",
              reqProvider === "typed" ? t("core-views.passwords.valueRequired") : t("core-views.passwords.noMatch"),
            );
          }
          matchedName = supplied.matchedName;
          secret = supplied.secret;
        } else {
          const got = yield* readBitwarden();
          providerId = got.providerId;
          matchedName = got.matchedName;
          secret = got.secret;
        }

        // Read before the person is asked: a device off their lock cannot sign the grant, whatever the source.
        yield* signerOrOutside(inner, ws);
        // Every approval asks for user presence once (whatever the source, typed included).
        yield* askPerson(inner, t("core-views.passwords.approveReason", { name: matchedName }), "password_refused");

        // Re-verify after user presence: the request, lock state, Bitwarden unlock, item and disclosed fields must all still match.
        const entryNow = m.requests.get(ws)?.get(requestId);
        if (!entryNow || entryNow.station !== station || !samePendingRequest(r, entryNow.request)) {
          return yield* fail("password_not_found", t("core-views.passwords.requestNotFound"));
        }
        const signer = yield* signerOrOutside(inner, ws);
        if (reqProvider === "bitwarden") {
          const gotNow = yield* readBitwarden();
          if (gotNow.matchedName !== matchedName || JSON.stringify(gotNow.secret) !== JSON.stringify(secret)) {
            return yield* fail("password_fields_changed", t("core-views.passwords.noMatch"));
          }
          secret = gotNow.secret;
        }

        const eph = new Uint8Array(32);
        inner.host.randomBytes(eph);
        const now = nowS(inner);
        const exp = grantTimeout
          ? now + grantTimeout.seconds
          : grantScope === "once"
            ? now + GRANT_TTL_SECS
            : now + PASSWORD_LASTS[grantScope];
        const grant: PasswordGrant = signPasswordObject(
          {
            v: 1 as const,
            ws,
            request: r.id,
            provider: providerId,
            matchedName,
            mode: r.mode,
            hosts: r.hosts,
            scope: grantScope,
            exp,
            ...(grantTimeout ? { timeout: grantTimeout } : {}),
            secret: sealPasswordSecret(r.box, utf8(JSON.stringify(secret)), passwordGrantContext(ws, r.id), eph),
            at: now,
          },
          PASSWORD_TAG.grant,
          signer,
        );

        const sent = yield* Effect.result(askStation(inner, `${ws}/${station}`, "POST", "/passwords/grants", grant, ctx));
        if (sent._tag === "Failure") {
          if (sent.failure.status === 409) {
            inner.runner.fork(Effect.asVoid(readStation(inner, `${ws}/${station}`)));
          }
          return yield* Effect.fail(sent.failure);
        }
        m.requests.get(ws)?.delete(r.id);
        m.settled.set(settledKey(ws, r.id), {
          status: "granted",
          provider: providerId,
          matchedName,
          scope: grantScope,
          ...(grantTimeout ? { approvedTimeoutKind: grantTimeout.kind, approvedTimeoutSeconds: grantTimeout.seconds } : {}),
        });
        if (m.unlocked) armLockTimer(inner);
        notifyChanged(inner, ws);
        return { request: r.id, provider: providerId, matchedName, exp: grant.exp };
      }

      // A site's sign-in card answered from Bitwarden (`{station, session?, id, site, itemId?, account?, expect?,
      // confirmed?, keep?}`). Asked first (nothing picked and confirmed), it answers the site's logins to pick from and the
      // station they would go to (`{station, stationAddress, serverUrl, email, folderName, unlockEpoch, choices}`: names
      // and accounts, nothing secret, and the plugin they were read of as the topic says it, the card taking them only of
      // the plugin as it is then). Picked on the card, which names the station and account, the pick is held to both
      // (`expect`, the station's address the list gave; `account`, the account it showed): the chat moved since, or the
      // login's account changed, the list again.
      // Then the person's presence is asked, the plugin read again (held to both again), and the login's account,
      // password, one-time code and URI rules sent to that station's `fill-for` with the card's site: the station decides
      // by the rules, on the tab's own address just before typing, which page takes it. The chat's station is the one it
      // is on now (a chat moved: its card's, never the page's it was opened from).
      case "signinFill": {
        const given = typeof p.station === "string" ? p.station : "";
        const session = typeof p.session === "string" ? p.session : "";
        const id = typeof p.id === "string" ? p.id.trim() : "";
        const site = typeof p.site === "string" ? p.site : "";
        if (given === "" || id === "" || parseCanonicalOrigin(site) === null) return yield* fail("password_invalid", t("core-views.passwords.missingRequest"));
        const station = (session !== "" ? inner.data.chatNow(given, { session })?.station : undefined) ?? given;
        const stationName = stationNameOf(inner, station);
        const m0 = mem(inner);
        if (!m0.enabled) return yield* fail("password_disabled", t("core-views.passwords.disabled"));
        if (!m0.config) return yield* fail("password_disconnected", t("core-views.passwords.signinConnect"));
        if (m0.unlockEpoch !== entry.unlockEpoch) {
          return yield* fail("password_locked", t("core-views.passwords.unlockBeforeApprove"));
        }
        // (locked: a biometric unlock is asked now, the person having pressed for it; a PIN or the master password is
        // typed where the plugin is)
        if (!bitwardenProvider(m0).isUnlocked()) {
          if (m0.config.unlockMethod !== "biometric") return yield* fail("password_locked", t("core-views.passwords.signinUnlock"));
          yield* runCall(inner, { ...call, name: "unlock", params: {} }, ctx, entry);
        }
        const m = mem(inner);
        if (!m.config || !bitwardenProvider(m).isUnlocked()) return yield* fail("password_locked", t("core-views.passwords.signinUnlock"));
        // (the unlock this call is made under: one locked and unlocked again while the person is asked confirms nothing,
        // as the Pion core's fence says, `PwFence.unlock`)
        const epoch = m.unlockEpoch;
        const fallback = effectiveDefaultMatch(m);
        const manual = p.manual === true;
        // (what the card lists: the station each pick goes to, by its address, and each login's account, a pick held to
        // both and to what the card was shown: each login's full account kept by the card, a manual pick's whole list too)
        const cardKey = `${id}\0${station}`;
        const shownOf = (of: readonly BitwardenItem[]) => {
          const all = m.signinShownUsernames;
          if (!all.has(cardKey) && all.size >= SIGNIN_CARDS_SHOWN) all.clear();
          const shown = all.get(cardKey) ?? new Map<string, string>();
          for (const it of of) shown.set(it.id, it.username ?? "");
          all.set(cardKey, shown);
          return of.map((it) => ({
            id: it.id,
            name: capUtf8Bytes(it.name, MAX_CHOICE_FIELD_BYTES),
            username: capUtf8Bytes(it.username ?? "", MAX_CHOICE_FIELD_BYTES),
          }));
        };
        // (each list says the plugin it was read of, as the topic says it: its server, account, folder and unlock, so a
        // card takes it only of the plugin as it is then)
        const vault = () => ({
          serverUrl: m.config?.serverUrl ?? "https://vault.bitwarden.com",
          email: m.config?.email ?? "",
          folderName: m.config?.folderName ?? "",
          unlockEpoch: m.unlockEpoch,
        });
        const listed = (of: readonly BitwardenItem[]) => ({
          station: stationName,
          stationAddress: station,
          ...vault(),
          choices: shownOf(of.slice(0, 10)),
        });
        // (a manual pick's: every login, names and accounts alone, the person searching them on the device)
        const listedManual = (of: readonly BitwardenItem[]) => ({
          station: stationName,
          stationAddress: station,
          manual: true,
          ...vault(),
          choices: shownOf(of),
        });
        const logins = manual ? allLogins(visibleItems(m)) : siteLogins(visibleItems(m), site, fallback);
        if (logins.length === 0) {
          if (isConfiguredFolderMissing(m)) {
            return yield* fail("password_folder_missing", t("core-views.passwords.folderMissing", { folder: m.config.folderName!.trim() }));
          }
          if (!manual && m.config.folderName?.trim() && siteLogins(m.items, site, fallback).length > 0) {
            return yield* fail("password_outside_folder", t("core-views.passwords.outsideFolder", { folder: m.config.folderName!.trim() }));
          }
          return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        }
        const itemId = typeof p.itemId === "string" ? p.itemId : "";
        const account = typeof p.account === "string" ? p.account : "";
        const expect = typeof p.expect === "string" ? p.expect : "";
        if (itemId === "" || p.confirmed !== true || expect !== station) return manual ? listedManual(logins) : listed(logins);
        const picked = logins.find((it) => it.id === itemId);
        if (!picked) return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        const pickedUsername = picked.username ?? "";
        const truncatedUsername = capUtf8Bytes(pickedUsername, MAX_CHOICE_FIELD_BYTES);
        const shownUsername = m.signinShownUsernames.get(cardKey)?.get(picked.id);
        if (
          truncatedUsername !== account ||
          shownUsername === undefined ||
          pickedUsername !== shownUsername
        ) {
          return manual ? listedManual(logins) : listed(logins);
        }
        yield* askPerson(
          inner,
          t(manual ? "core-views.passwords.signinReasonManual" : "core-views.passwords.signinReason", {
            name: capUtf8Bytes(picked.name, MAX_CHOICE_FIELD_BYTES),
            account: capUtf8Bytes(pickedUsername || "—", MAX_CHOICE_FIELD_BYTES),
            host: site,
            station: stationName,
          }),
          "password_refused",
        );
        // (read again as the person answered: the plugin locked, turned off or its folder changed meanwhile, nothing goes;
        // its account changed by a sync meanwhile, not the one the person was shown: the list again)
        const m1 = mem(inner);
        if (!m1.enabled || !m1.config || !bitwardenProvider(m1).isUnlocked() || m1.unlockEpoch !== epoch) {
          return yield* fail("password_locked", t("core-views.passwords.signinUnlock"));
        }
        const fallback1 = effectiveDefaultMatch(m1);
        const now = manual ? allLogins(visibleItems(m1)) : siteLogins(visibleItems(m1), site, fallback1);
        const item = now.find((it) => it.id === itemId);
        if (!item) return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        if ((item.username ?? "") !== pickedUsername) return manual ? listedManual(now) : listed(now);
        const matchedRule = matchRuleOf(item, site, fallback1) ?? (manual ? { uri: site, match: 1 } : null);
        if (matchedRule === null) return yield* fail("password_no_match", t("core-views.passwords.signinNone", { host: site }));
        const code = item.totp ? totpCode(item.totp, nowS(inner)) : null;
        const body: Record<string, unknown> = {
          ...(item.username ? { username: item.username } : {}),
          password: item.password!,
          ...(code ? { code } : {}),
          ...(typeof p.keep === "boolean" ? { keep: p.keep } : {}),
          site,
          rule: matchedRule,
        };
        // (to the route that decides by the matched rule: a station from before it has none and types nothing, said so;
        // Farview refuses Bitwarden fill and points to Chrome or signing in on screen; other refusals are told in fixed
        // words, nothing of what was sent echoed)
        yield* Effect.mapError(
          askStation(inner, station, "POST", `/browser/sign-ins/${encodeURIComponent(id)}/fill-for`, body, ctx),
          (e) => e.status === 404
            ? new CoreError("password_station_old", t("core-views.passwords.signinStationOld"))
            : e.code === "signin_farview_unsupported"
              ? new CoreError("password_farview_unsupported", t("core-views.passwords.signinFarviewUnsupported"))
              : new CoreError("password_fill_failed", t("core-views.passwords.signinFillFailed")),
        );
        m1.signinShownUsernames.get(cardKey)?.delete(item.id);
        if (m1.unlocked) armLockTimer(inner);
        return { filled: true, name: capUtf8Bytes(item.name, MAX_CHOICE_FIELD_BYTES) };
      }

      case "deny": {
        const requestId = typeof p.request === "string" ? p.request.trim() : "";
        if (requestId === "") return yield* fail("password_invalid", t("core-views.passwords.missingRequest"));
        const m = mem(inner);
        const key = settledKey(ws, requestId);
        const alreadySettled = m.settled.get(key);
        if (alreadySettled) {
          return { request: requestId, status: alreadySettled.status };
        }
        let entry = m.requests.get(ws)?.get(requestId);
        if (!entry) {
          const allOk = yield* refreshStations(inner, ws, stationsOf(inner, ws), requestId);
          const refreshedSettled = m.settled.get(key);
          if (refreshedSettled) {
            return { request: requestId, status: refreshedSettled.status };
          }
          entry = m.requests.get(ws)?.get(requestId);
          if (!entry) {
            if (allOk) {
              settleEnded(inner, ws, requestId);
              return { request: requestId, status: "ended" };
            }
            return yield* fail("password_not_found", t("core-views.passwords.requestNotFound"));
          }
        }
        const { request: r, station } = entry;
        const signer = yield* signerOrOutside(inner, ws);
        const deny: PasswordDeny = signPasswordObject(
          {
            v: 1 as const,
            ws,
            request: r.id,
            at: nowS(inner),
          },
          PASSWORD_TAG.deny,
          signer,
        );
        const sent = yield* Effect.result(askStation(inner, `${ws}/${station}`, "POST", "/passwords/denials", deny, ctx));
        if (sent._tag === "Failure") {
          if (sent.failure.status === 409) {
            const ok = yield* readStation(inner, `${ws}/${station}`);
            const conflictSettled = m.settled.get(key);
            if (conflictSettled) {
              return { request: r.id, status: conflictSettled.status };
            }
            if (ok && !m.requests.get(ws)?.has(requestId)) {
              settleEnded(inner, ws, requestId);
              return { request: r.id, status: "ended" };
            }
          }
          return yield* Effect.fail(sent.failure);
        }
        m.requests.get(ws)?.delete(r.id);
        m.settled.set(settledKey(ws, r.id), { status: "denied" });
        notifyChanged(inner, ws);
        return { request: r.id, status: "denied" };
      }

      case "saveFromVault": {
        const m0 = mem(inner);
        if (!m0.enabled) {
          return yield* fail("password_disabled", t("core-views.passwords.disabled"));
        }
        const config = m0.config;
        if (!config) {
          return yield* fail("password_disconnected", t("core-views.passwords.saveConnect"));
        }
        const userKey = m0.userKey;
        if (!m0.unlocked || !userKey) {
          return yield* fail("password_locked", t("core-views.passwords.saveUnlock"));
        }
        const itemParam = typeof p.item === "string" ? p.item.trim() : "";
        const requestParam = typeof p.request === "string" ? p.request.trim() : "";
        if ((itemParam === "" && requestParam === "") || (itemParam !== "" && requestParam !== "")) {
          return yield* fail("password_invalid", t("core-views.passwords.saveMissingSource"));
        }
        const vaultParam = typeof p.vault === "string" && p.vault.trim() !== "" ? p.vault.trim() : undefined;
        const epoch = m0.unlockEpoch;
        const isFenceValid = (): boolean => {
          const cur = mem(inner);
          return (
            cur.enabled &&
            cur.config !== null &&
            cur.unlocked &&
            cur.userKey !== null &&
            cur.unlockEpoch === epoch &&
            cur.config.serverUrl === config.serverUrl &&
            cur.config.email === config.email
          );
        };

        const opened = yield* openForExternalSave(
          inner,
          ws,
          itemParam !== ""
            ? { item: itemParam, ...(vaultParam ? { vault: vaultParam } : {}) }
            : { request: requestParam, ...(p.typed !== undefined ? { typed: p.typed } : {}) },
          ctx,
        );
        if (!isFenceValid()) {
          return yield* fail("password_locked", t("core-views.passwords.saveUnlock"));
        }
        if (opened.kind !== "token" && opened.kind !== "login" && opened.kind !== "ssh_key") {
          return yield* fail("password_unsupported_kind", t("core-views.passwords.saveUnsupportedKind"));
        }

        const finalName = typeof p.name === "string" ? p.name.trim() : opened.name.trim();
        if (finalName === "") {
          return yield* fail("password_invalid", t("core-views.passwords.saveMissingName"));
        }
        const finalNotes = typeof p.notes === "string" ? p.notes : opened.notes;
        const defaultHost = opened.domains.find((d) => d.trim() !== "")?.trim() ?? "";
        const rawUri = typeof p.uri === "string"
          ? p.uri.trim()
          : (defaultHost !== "" ? (defaultHost.includes("://") ? defaultHost : `https://${defaultHost}`) : "");
        const folderName = typeof p.folder === "string"
          ? p.folder.trim()
          : (config.folderName?.trim() ?? "");

        let cipherInput: BitwardenCreateCipherInput;
        if (opened.kind === "token") {
          const val = opened.fields.value ?? "";
          if (val === "") {
            return yield* fail("password_invalid", t("core-views.passwords.saveMissingSecret"));
          }
          cipherInput = {
            kind: "token",
            name: finalName,
            password: val,
            ...(rawUri !== "" ? { uri: rawUri } : {}),
            ...(finalNotes !== "" ? { notes: finalNotes } : {}),
          };
        } else if (opened.kind === "login") {
          const pwd = opened.fields.password ?? "";
          if (pwd === "") {
            return yield* fail("password_invalid", t("core-views.passwords.saveMissingSecret"));
          }
          const uname = opened.fields.username ?? "";
          const totp = opened.fields.totp ?? "";
          cipherInput = {
            kind: "login",
            name: finalName,
            ...(uname !== "" ? { username: uname } : {}),
            password: pwd,
            ...(totp !== "" ? { totp } : {}),
            ...(rawUri !== "" ? { uri: rawUri } : {}),
            ...(finalNotes !== "" ? { notes: finalNotes } : {}),
          };
        } else {
          const privKey = opened.fields.private_key ?? "";
          if (privKey === "") {
            return yield* fail("password_invalid", t("core-views.passwords.saveMissingSecret"));
          }
          const pubKey = opened.fields.public_key ?? "";
          cipherInput = {
            kind: "ssh_key",
            name: finalName,
            sshPrivateKey: privKey,
            ...(pubKey !== "" ? { sshPublicKey: pubKey } : {}),
            ...(finalNotes !== "" ? { notes: finalNotes } : {}),
          };
        }

        const checkWriteFence = (): Effect.Effect<void, CoreError> =>
          Effect.suspend(() => {
            if (!isFenceValid()) return fail("password_locked", t("core-views.passwords.saveUnlock"));
            return opened.authCap.assertValid();
          });

        const urls = normalizeBitwardenUrls(config.serverUrl);
        const withToken = <A>(op: (token: string) => Effect.Effect<A, CoreError>): Effect.Effect<A, CoreError> =>
          Effect.gen(function* () {
            yield* checkWriteFence();
            const hadCached = hasValidCachedToken(mem(inner), config, inner.host.nowMs());
            const tok1 = yield* ensureAccessToken(inner, config, urls, checkWriteFence);
            yield* checkWriteFence();
            const first = yield* Effect.result(op(tok1));
            if (first._tag === "Success") return first.success;
            if (first.failure.code !== "password_auth_expired" || !hadCached) {
              return yield* Effect.fail(first.failure);
            }
            // Cached token rejected by Bitwarden; force refresh once and retry.
            yield* checkWriteFence();
            const mCur = mem(inner);
            mCur.accessToken = null;
            mCur.tokenServerUrl = null;
            mCur.tokenEmail = null;
            mCur.tokenExpiresAt = 0;
            const tok2 = yield* ensureAccessToken(inner, config, urls, checkWriteFence);
            yield* checkWriteFence();
            return yield* op(tok2);
          });

        const rand = (buf: Uint8Array) => inner.host.randomBytes(buf);
        let folderId: string | null = null;
        let resolvedFolderName = folderName;
        let createdFolder: BitwardenFolder | null = null;
        if (folderName !== "") {
          const lower = folderName.toLowerCase();
          const existing = mem(inner).folders.find((f) => f.name.trim().toLowerCase() === lower);
          if (existing) {
            folderId = existing.id;
            resolvedFolderName = existing.name;
          } else {
            createdFolder = yield* withToken((token) => createFolder(inner.host, urls, token, userKey, folderName, rand));
            if (isFenceValid()) {
              if (!mem(inner).folders.some((f) => f.id === createdFolder!.id)) {
                mem(inner).folders = [...mem(inner).folders, createdFolder];
              }
              notifyChanged(inner, null);
            }
            yield* checkWriteFence();
            folderId = createdFolder.id;
            resolvedFolderName = createdFolder.name;
          }
        }

        const created = yield* withToken((token) =>
          createCipher(inner.host, urls, token, userKey, { ...cipherInput, folderId }, rand),
        );

        if (isFenceValid()) {
          const m = mem(inner);
          const itemUris = rawUri !== "" && opened.kind !== "ssh_key" ? [rawUri] : [];
          const newItem: BitwardenItem = {
            id: created.id,
            name: finalName,
            cipherType: opened.kind === "ssh_key" ? 5 : 1,
            kind: opened.kind === "ssh_key" ? "ssh_key" : (cipherInput.username ? "login" : "token"),
            ...(folderId ? { folderId } : {}),
            ...(cipherInput.username ? { username: cipherInput.username } : {}),
            ...(cipherInput.password ? { password: cipherInput.password } : {}),
            ...(cipherInput.totp ? { totp: cipherInput.totp } : {}),
            uris: itemUris,
            ...(itemUris.length > 0 ? { uriRules: itemUris.map((u) => ({ uri: u, match: null })) } : {}),
            ...(cipherInput.sshPrivateKey ? { sshPrivateKey: cipherInput.sshPrivateKey } : {}),
            ...(cipherInput.sshPublicKey ? { sshPublicKey: cipherInput.sshPublicKey } : {}),
          };
          m.items = [...m.items, newItem];
          armLockTimer(inner);
          notifyChanged(inner, null);
        }

        return {
          itemId: created.id,
          name: finalName,
          folder: resolvedFolderName,
          ...(folderId ? { folderId } : {}),
        };
      }

      default:
        return yield* fail("password_invalid", t("core-views.passwords.unknownCall", { name: String(call.name) }));
    }
  });
}

/// This device's lock signer, which every grant and denial is signed with (the station takes them only from a device
/// on the person's lock in force: their own, or the workspace's in safe mode). None: this device was never approved
/// onto it (a new install, or the other channel's app, which keeps its own keys), and the error says how to be.
function signerOrOutside(inner: Inner, ws: string): Effect.Effect<Signer, CoreError> {
  return Effect.flatMap(Effect.mapError(Signer.load(inner.host), asCoreError), (signer) =>
    signer
      ? Effect.succeed(signer)
      : Effect.fail(new CoreError("password_no_signer", t(safeMode(inner, ws) ? "core-misc.personal.outsideSafe" : "core-misc.personal.outside"))),
  );
}

const MAX_CHOICE_FIELD_BYTES = 256;
/// Sign-in cards whose shown logins are kept to confirm against (all let go of past it, as a lock lets them go).
const SIGNIN_CARDS_SHOWN = 64;

const utf8Encoder = new TextEncoder();

function capUtf8Bytes(s: string, maxBytes: number): string {
  if (utf8Encoder.encode(s).byteLength <= maxBytes) return s;
  let bytes = 0;
  let out = "";
  for (const ch of s) {
    const n = utf8Encoder.encode(ch).byteLength;
    if (bytes + n > maxBytes) break;
    bytes += n;
    out += ch;
  }
  return out;
}

function allLogins(items: readonly BitwardenItem[]): BitwardenItem[] {
  return items.filter((it) => it.cipherType === 1 && !!it.password);
}

function owner(inner: Inner): Owner {
  return {
    owns: (topic: Topic) => topic.topic === "passwords",
    start: (topic: Topic) => {
      const ws = String(topic.workspace ?? "");
      inner.runner.fork(
        Effect.gen(function* () {
          yield* loadConfig(inner);
          notifyChanged(inner, ws);
        }),
      );
    },
    compute: (topic: Topic) => {
      const ws = String(topic.workspace ?? "");
      mem(inner).seen.read();
      mem(inner).seen.read(ws);
      return { ok: passwordsView(inner, ws) };
    },
  };
}

export function install(inner: Inner): void {
  handlers.password = (core, call, _progress, _at, ctx) => runCall(core, call as Of, ctx);
  hooks.accountsChangedPasswords = clearUnlockedOnAccountChange;
  inner.stations.also.push({
    read: (address) => Effect.asVoid(readStation(inner, address)),
    event: (address, name, data) => heardEvent(inner, address, name, data),
  });
  inner.router.owners.push(owner(inner));
  inner.runner.fork(
    Effect.gen(function* () {
      yield* loadConfig(inner);
      notifyChanged(inner, null);
    }),
  );
}
