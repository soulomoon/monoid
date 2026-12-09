// Bitwarden REST API client over `host.fetch` (like `vault/oauth.ts`, zero Node-only deps, works in Hermes).
//
// Supports:
// - Official US (`vault.bitwarden.com`), EU (`vault.bitwarden.eu`), and self-hosted servers
// - Prelogin KDF discovery (`/identity/accounts/prelogin`)
// - Password sign-in (`/identity/connect/token` with `grant_type=password`), including 2FA and new-device code
// - Personal API key sign-in (`/identity/connect/token` with `grant_type=client_credentials`)
// - Token refresh (`/identity/connect/token` with `grant_type=refresh_token`)
// - Vault sync (`/api/sync`), strictly personal items only (skips `organizationId != null` and `deletedDate != null`)
// - Item matching by name and/or URI for kinds `token`, `login`, `ssh_key`.
import { Effect } from "effect";
import { sha256 } from "@noble/hashes/sha2.js";
import type { HostOf } from "../host-of.ts";
import { CoreError } from "../error.ts";
import { encodeComponent } from "../accounts.ts";
import { base64, fromBase64, fromUtf8, isObject, utf8 } from "../util.ts";
import { type Match, type UriRule, uriMatchOf } from "./site-match.ts";
import {
  type KdfConfig,
  type SymmetricKey,
  decryptCipherKey,
  decryptEncString,
  encryptEncString,
  normalizeEmail,
  splitSymmetricKey,
} from "./bitwarden-crypto.ts";

export type BitwardenUrls = {
  readonly base: string;
  readonly identity: string;
  readonly api: string;
};

export type BitwardenItemKind = "token" | "login" | "ssh_key";

/// A decrypted custom field on a Bitwarden cipher (`cipher.fields[]`).
/// Only known types are kept: text (0), hidden (1), boolean (2).
export type BitwardenCustomField = {
  readonly name: string;
  readonly value: string;
  readonly hidden: boolean;
};

export type BitwardenFolder = {
  readonly id: string;
  readonly name: string;
};

export type BitwardenItem = {
  readonly id: string;
  readonly name: string;
  readonly cipherType: number;
  readonly kind: BitwardenItemKind;
  readonly folderId?: string;
  readonly username?: string;
  readonly password?: string;
  /// A login's one-time code's secret as Bitwarden keeps it (base32 or `otpauth://`): what a sign-in card's code is
  /// made of (passwords/totp.ts).
  readonly totp?: string;
  readonly uris: string[];
  /// Each URI with its match detection (a login's: what a site's sign-in card fills by, passwords/site-match.ts).
  readonly uriRules?: readonly UriRule[];
  readonly sshPrivateKey?: string;
  readonly sshPublicKey?: string;
  /// Decrypted custom fields (text/hidden/boolean only; unknown/linked types are skipped).
  readonly fields?: readonly BitwardenCustomField[];
};

export type TokenOutcome =
  | {
      readonly kind: "ok";
      readonly accessToken: string;
      readonly refreshToken?: string;
      readonly expiresIn: number;
      readonly protectedKey?: string;
      readonly kdf?: KdfConfig;
    }
  | {
      readonly kind: "twoFactor";
      readonly providers: string[];
      readonly message: string;
    }
  | {
      readonly kind: "newDevice";
      readonly message: string;
    };

export type SyncResult = {
  readonly protectedKey: string;
  readonly email: string;
  readonly items: BitwardenItem[];
  readonly folders: BitwardenFolder[];
  /// Effective default URI match detection enforced by an enabled Bitwarden organization policy
  /// (`PolicyType.UriMatchDefaults = 16`), or `null` when no such policy is active.
  readonly policyDefaultMatch: Match | null;
};

function endpointNotFound(method: string, url: string): CoreError {
  return new CoreError(
    "password_endpoint",
    `Bitwarden endpoint not found: ${method} ${url} (HTTP 404). Check the server URL or whether your server supports this endpoint.`,
  );
}

const BITWARDEN_DEVICE_TYPE = "21"; // SDK / desktop-like generic client

/// Normalize a Bitwarden server URL into `{ base, identity, api }`.
/// Allows `https://` anywhere, and `http://` only to a loopback host (`localhost`, `127.0.0.1`, `[::1]`, with a port of
/// 0 to 65535 in any digits, as `URL` reads one, or none) for local testing: never with a user before an `@`
/// (`http://localhost@evil.example` goes to `evil.example`).
export function normalizeBitwardenUrls(rawUrl: string): BitwardenUrls {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  const effective = trimmed === "" ? "https://vault.bitwarden.com" : trimmed;
  const match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(effective);
  if (!match) {
    throw CoreError.invalid("Bitwarden server URL must start with https://");
  }
  const scheme = match[1]!.toLowerCase();
  const hostPort = match[2]!.toLowerCase();
  const path = (match[3] ?? "").replace(/\/+$/, "");
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?$/.exec(hostPort);
  const isLocal = local !== null && (local[1] === undefined || Number(local[1]) <= 65535);
  if (scheme !== "https" && !isLocal) {
    throw CoreError.invalid("Bitwarden server URL must use https://");
  }
  if (hostPort === "vault.bitwarden.com" || hostPort === "bitwarden.com") {
    return {
      base: "https://vault.bitwarden.com",
      identity: "https://identity.bitwarden.com",
      api: "https://api.bitwarden.com",
    };
  }
  if (hostPort === "vault.bitwarden.eu" || hostPort === "bitwarden.eu") {
    return {
      base: "https://vault.bitwarden.eu",
      identity: "https://identity.bitwarden.eu",
      api: "https://api.bitwarden.eu",
    };
  }
  const base = `${scheme}://${hostPort}${path}`;
  return {
    base,
    identity: `${base}/identity`,
    api: `${base}/api`,
  };
}

function formBody(fields: Record<string, string>): Uint8Array {
  return utf8(
    Object.entries(fields)
      .map(([k, v]) => `${encodeComponent(k)}=${encodeComponent(v)}`)
      .join("&"),
  );
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(fromUtf8(bytes));
  } catch {
    return null;
  }
}

function base64UrlUtf8(s: string): string {
  return base64(utf8(s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function parseKdf(v: Record<string, unknown>): KdfConfig | null {
  const kdf = typeof v.kdf === "number" ? v.kdf : typeof v.Kdf === "number" ? v.Kdf : -1;
  const kdfIterations = typeof v.kdfIterations === "number" ? v.kdfIterations : typeof v.KdfIterations === "number" ? v.KdfIterations : 0;
  if (kdf === 0 && Number.isInteger(kdfIterations) && kdfIterations >= 5000 && kdfIterations <= 2_000_000) {
    return { kdf: 0, kdfIterations };
  }
  if (kdf === 1 && Number.isInteger(kdfIterations) && kdfIterations >= 2 && kdfIterations <= 64) {
    const kdfMemory = typeof v.kdfMemory === "number" ? v.kdfMemory : typeof v.KdfMemory === "number" ? v.KdfMemory : 64;
    const kdfParallelism = typeof v.kdfParallelism === "number" ? v.kdfParallelism : typeof v.KdfParallelism === "number" ? v.KdfParallelism : 4;
    if (Number.isInteger(kdfMemory) && kdfMemory >= 16 && kdfMemory <= 1024 && Number.isInteger(kdfParallelism) && kdfParallelism >= 1 && kdfParallelism <= 16) {
      return { kdf: 1, kdfIterations, kdfMemory, kdfParallelism };
    }
  }
  return null;
}

/// Query `/identity/accounts/prelogin` for the account's KDF parameters.
export function prelogin<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  email: string,
): Effect.Effect<KdfConfig, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.identity}/accounts/prelogin`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: utf8(JSON.stringify({ email: normalizeEmail(email) })),
      }),
      (e) => new CoreError("password_network", `Could not reach Bitwarden server (${urls.base}): ${e.message}. Check the server URL and network connection.`),
    );
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body)) {
      return yield* Effect.fail(new CoreError("password_prelogin", `Bitwarden prelogin failed (POST ${endpoint}, HTTP ${res.status}). Check the server URL and email address.`));
    }
    const kdf = parseKdf(body);
    if (!kdf) {
      return yield* Effect.fail(new CoreError("password_prelogin", "Bitwarden server returned unsupported KDF parameters."));
    }
    return kdf;
  });
}

function parseTokenResponse(status: number, body: unknown, endpoint: string): Effect.Effect<TokenOutcome, CoreError> {
  if (status === 404) {
    return Effect.fail(endpointNotFound("POST", endpoint));
  }
  if (isObject(body)) {
    if (typeof body.access_token === "string" && body.access_token !== "") {
      const kdf = parseKdf(body) ?? undefined;
      return Effect.succeed({
        kind: "ok",
        accessToken: body.access_token,
        ...(typeof body.refresh_token === "string" && body.refresh_token !== "" ? { refreshToken: body.refresh_token } : {}),
        expiresIn: typeof body.expires_in === "number" ? body.expires_in : 3600,
        ...(typeof body.Key === "string" && body.Key !== "" ? { protectedKey: body.Key } : {}),
        ...(kdf ? { kdf } : {}),
      });
    }
    if (Array.isArray(body.TwoFactorProviders) || isObject(body.TwoFactorProviders2)) {
      const providers = Array.isArray(body.TwoFactorProviders)
        ? body.TwoFactorProviders.map((x) => String(x))
        : Object.keys(body.TwoFactorProviders2 as Record<string, unknown>);
      return Effect.succeed({
        kind: "twoFactor",
        providers,
        message: "Two-step login is required. Enter the verification code from your authenticator app or email.",
      });
    }
    const desc = typeof body.error_description === "string" ? body.error_description : "";
    const modelMsg = isObject(body.ErrorModel) && typeof body.ErrorModel.Message === "string" ? body.ErrorModel.Message : "";
    // (some servers say only `error`: `{"error":"Invalid credentials"}`)
    const bare = typeof body.error === "string" ? body.error : "";
    const msg = modelMsg || desc || bare;
    if (/new device verification/i.test(msg)) {
      return Effect.succeed({
        kind: "newDevice",
        message: "Bitwarden sent a new-device verification code to your email. Enter that code to continue.",
      });
    }
    if (msg !== "") {
      return Effect.fail(new CoreError("password_auth", `Bitwarden sign-in failed: ${msg}`));
    }
  }
  return Effect.fail(new CoreError("password_auth", `Bitwarden sign-in failed (POST ${endpoint}, HTTP ${status}). Check your credentials and try again.`));
}

/// Sign in with email + masterPasswordHash (plus optional 2FA or new-device code).
export function loginPassword<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  opts: {
    email: string;
    masterPasswordHash: string;
    deviceId: string;
    deviceName: string;
    twoFactorProvider?: string;
    twoFactorToken?: string;
    newDeviceOtp?: string;
  },
): Effect.Effect<TokenOutcome, CoreError> {
  return Effect.gen(function* () {
    const fields: Record<string, string> = {
      grant_type: "password",
      username: normalizeEmail(opts.email),
      password: opts.masterPasswordHash,
      scope: "api offline_access",
      client_id: "connector",
      deviceType: BITWARDEN_DEVICE_TYPE,
      deviceIdentifier: opts.deviceId,
      deviceName: opts.deviceName,
    };
    if (opts.twoFactorToken) {
      fields.twoFactorToken = opts.twoFactorToken.trim();
      fields.twoFactorProvider = opts.twoFactorProvider ?? "0";
      fields.twoFactorRemember = "0";
    }
    if (opts.newDeviceOtp) {
      fields.newDeviceOtp = opts.newDeviceOtp.trim();
    }
    const endpoint = `${urls.identity}/connect/token`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/x-www-form-urlencoded"],
          ["accept", "application/json"],
          ["auth-email", base64UrlUtf8(normalizeEmail(opts.email))],
        ],
        body: formBody(fields),
      }),
      (e) => new CoreError("password_network", `Could not reach Bitwarden server: ${e.message}.`),
    );
    return yield* parseTokenResponse(res.status, parseJson(res.body), endpoint);
  });
}

/// Sign in with a personal Bitwarden API key (`client_id` + `client_secret`).
export function loginApiKey<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  opts: {
    clientId: string;
    clientSecret: string;
    deviceId: string;
    deviceName: string;
  },
): Effect.Effect<TokenOutcome, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.identity}/connect/token`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/x-www-form-urlencoded"],
          ["accept", "application/json"],
        ],
        body: formBody({
          grant_type: "client_credentials",
          scope: "api",
          client_id: opts.clientId.trim(),
          client_secret: opts.clientSecret.trim(),
          deviceType: BITWARDEN_DEVICE_TYPE,
          deviceIdentifier: opts.deviceId,
          deviceName: opts.deviceName,
        }),
      }),
      (e) => new CoreError("password_network", `Could not reach Bitwarden server: ${e.message}.`),
    );
    return yield* parseTokenResponse(res.status, parseJson(res.body), endpoint);
  });
}

/// Refresh an access token using a stored Bitwarden refresh token.
export function refreshAccessToken<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  refreshToken: string,
): Effect.Effect<{ accessToken: string; refreshToken?: string; expiresIn: number }, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.identity}/connect/token`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["content-type", "application/x-www-form-urlencoded"],
          ["accept", "application/json"],
        ],
        body: formBody({
          grant_type: "refresh_token",
          client_id: "connector",
          refresh_token: refreshToken,
        }),
      }),
      (e) => new CoreError("password_network", `Could not refresh Bitwarden session: ${e.message}.`),
    );
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    if (res.status >= 500) {
      return yield* Effect.fail(new CoreError("password_network", `Bitwarden server error while refreshing session (POST ${endpoint}, HTTP ${res.status}).`));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body) || typeof body.access_token !== "string") {
      return yield* Effect.fail(new CoreError("password_auth_expired", `Bitwarden session expired (POST ${endpoint}, HTTP ${res.status}). Sign in again in Settings > Plugins > Bitwarden.`));
    }
    return {
      accessToken: body.access_token,
      ...(typeof body.refresh_token === "string" && body.refresh_token !== "" ? { refreshToken: body.refresh_token } : {}),
      expiresIn: typeof body.expires_in === "number" ? body.expires_in : 3600,
    };
  });
}

function safeDecryptField(enc: unknown, key: SymmetricKey): string | undefined {
  if (typeof enc !== "string" || enc === "") return undefined;
  try {
    return decryptEncString(enc, key);
  } catch {
    return undefined;
  }
}

/// Decrypt raw Bitwarden `/api/sync` folders into `BitwardenFolder`s.
export function decryptSyncFolders(rawFolders: unknown[], userKey: SymmetricKey): BitwardenFolder[] {
  const out: BitwardenFolder[] = [];
  for (const raw of rawFolders) {
    if (!isObject(raw)) continue;
    const id = typeof raw.id === "string" ? raw.id : "";
    if (id === "") continue;
    const name = safeDecryptField(raw.name, userKey);
    if (name === undefined || name === "") continue;
    out.push({ id, name });
  }
  return out;
}

/// Restrict personal items to one Bitwarden folder by name (case-insensitive, trimmed).
/// Empty `folderName` returns all items. When set and no folder matches, returns `[]`
/// (never silently falls back to matching the whole vault).
export function filterItemsByFolder(
  items: readonly BitwardenItem[],
  folders: readonly BitwardenFolder[],
  folderName?: string,
): BitwardenItem[] {
  const target = (folderName ?? "").trim().toLowerCase();
  if (target === "") return [...items];
  const ids = new Set<string>();
  for (const f of folders) {
    if (f.name.trim().toLowerCase() === target) ids.add(f.id);
  }
  if (ids.size === 0) return [];
  return items.filter((it) => it.folderId !== undefined && ids.has(it.folderId));
}

/// Decrypt raw Bitwarden `/api/sync` ciphers into personal `BitwardenItem`s.
/// Strictly skips organization ciphers (`organizationId != null`) and deleted ciphers (`deletedDate != null`).
export function decryptSyncCiphers(rawCiphers: unknown[], userKey: SymmetricKey): BitwardenItem[] {
  const out: BitwardenItem[] = [];
  for (const raw of rawCiphers) {
    if (!isObject(raw)) continue;
    // Personal items only (v1 scope: no organization items).
    if (raw.organizationId !== null && raw.organizationId !== undefined && raw.organizationId !== "") continue;
    if (raw.deletedDate !== null && raw.deletedDate !== undefined && raw.deletedDate !== "") continue;
    const id = typeof raw.id === "string" ? raw.id : "";
    const cipherType = typeof raw.type === "number" ? raw.type : 0;
    if (id === "") continue;
    const folderId = typeof raw.folderId === "string" && raw.folderId !== "" ? raw.folderId : undefined;

    // Item-level cipher key (SDK 2023+): decrypt under userKey if present, else use userKey directly.
    let itemKey = userKey;
    if (typeof raw.key === "string" && raw.key !== "") {
      try {
        itemKey = decryptCipherKey(raw.key, userKey);
      } catch {
        continue;
      }
    }

    const name = safeDecryptField(raw.name, itemKey);
    if (name === undefined || name === "") continue;
    const fields = decryptCustomFields(raw.fields, itemKey);

    // Type 1: Login (can satisfy `login` or `token`)
    if (cipherType === 1 && isObject(raw.login)) {
      const username = safeDecryptField(raw.login.username, itemKey);
      const password = safeDecryptField(raw.login.password, itemKey);
      const totp = safeDecryptField(raw.login.totp, itemKey);
      const uris: string[] = [];
      const uriRules: UriRule[] = [];
      if (Array.isArray(raw.login.uris)) {
        for (const u of raw.login.uris) {
          if (isObject(u)) {
            const dec = safeDecryptField(u.uri, itemKey);
            if (dec) {
              uris.push(dec);
              uriRules.push({ uri: dec, match: uriMatchOf(u.match) });
            }
          }
        }
      }
      if (!password) continue;
      out.push({
        id,
        name,
        cipherType,
        kind: username ? "login" : "token",
        ...(folderId ? { folderId } : {}),
        ...(username ? { username } : {}),
        password,
        ...(totp ? { totp } : {}),
        uris,
        uriRules,
        ...(fields.length > 0 ? { fields } : {}),
      });
      continue;
    }

    // Type 5: SSH Key (`ssh_key`)
    if (cipherType === 5 && isObject(raw.sshKey)) {
      const sshPrivateKey = safeDecryptField(raw.sshKey.privateKey, itemKey);
      const sshPublicKey = safeDecryptField(raw.sshKey.publicKey, itemKey);
      if (!sshPrivateKey) continue;
      out.push({
        id,
        name,
        cipherType,
        kind: "ssh_key",
        ...(folderId ? { folderId } : {}),
        uris: [],
        sshPrivateKey,
        ...(sshPublicKey ? { sshPublicKey } : {}),
        ...(fields.length > 0 ? { fields } : {}),
      });
    }
  }
  return out;
}

/// Fold ASCII control characters (including CR, LF, NUL, ESC) and Unicode line/paragraph
/// separators (U+2028, U+2029) in a custom field name into spaces and trim.
export function sanitizeCustomFieldName(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").trim();
}

/// Decrypt cipher-level `fields[]`. Only known Bitwarden types are retained:
/// 0 = Text (visible), 1 = Hidden (secret), 2 = Boolean (visible).
/// Linked (3), missing, non-numeric, or unknown types are skipped rather than treated as visible.
function decryptCustomFields(rawFields: unknown, itemKey: SymmetricKey): BitwardenCustomField[] {
  if (!Array.isArray(rawFields)) return [];
  const out: BitwardenCustomField[] = [];
  for (const raw of rawFields) {
    if (!isObject(raw)) continue;
    const fieldType = raw.type;
    if (fieldType !== 0 && fieldType !== 1 && fieldType !== 2) continue;
    const rawName = safeDecryptField(raw.name, itemKey);
    const value = safeDecryptField(raw.value, itemKey);
    if (rawName === undefined || value === undefined || value === "") continue;
    const name = sanitizeCustomFieldName(rawName);
    if (name === "") continue;
    out.push({ name, value, hidden: fieldType === 1 });
  }
  return out;
}

const MIN_HIDDEN_SCRUB_BYTES = 4;
const utf8Enc = new TextEncoder();

function customFieldEnvSuffix(name: string): string {
  return name
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

/// Filter custom fields strictly to those disclosed on the approval card for `mode`.
/// Visible fields are kept (they go to the agent notice); hidden fields are kept only when
/// `mode === "env"`, UTF-8 length >= 4, and their env suffix is non-empty and unique among
/// env-eligible fields — so undisclosed hidden fields never leave the approving device.
export function filterCustomFieldsForGrant(
  fields: readonly BitwardenCustomField[] | undefined,
  mode: string | undefined,
): BitwardenCustomField[] {
  if (!fields || fields.length === 0) return [];
  const allowHiddenEnv = mode === "env";
  const eligible: { readonly name: string; readonly value: string; readonly hidden: boolean; readonly envKey: string }[] = [];
  const counts = new Map<string, number>();
  for (const f of fields) {
    const name = sanitizeCustomFieldName(f.name);
    if (name === "" || f.value === "") continue;
    const suffix = customFieldEnvSuffix(name);
    if (f.hidden) {
      if (!allowHiddenEnv) continue;
      if (utf8Enc.encode(f.value).byteLength < MIN_HIDDEN_SCRUB_BYTES) continue;
      if (suffix === "") continue;
    }
    if (suffix !== "") counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    eligible.push({ name, value: f.value, hidden: f.hidden, envKey: suffix });
  }
  const out: BitwardenCustomField[] = [];
  for (const f of eligible) {
    if (!f.hidden || (f.envKey !== "" && counts.get(f.envKey) === 1)) {
      out.push({ name: f.name, value: f.value, hidden: f.hidden });
    }
  }
  return out;
}

/// Compute which custom field names will be shown in the agent notice vs. exported as `STILLFAIL_FIELD_*`
/// for a given grant delivery `mode`. Computed directly over `filterCustomFieldsForGrant` so the
/// approval card, the sealed grant payload, and the station's export rules match 1:1.
export function customFieldDisclosure(
  fields: readonly BitwardenCustomField[] | undefined,
  mode: string | undefined,
): { readonly noticeFields?: string[]; readonly envFields?: string[] } {
  const kept = filterCustomFieldsForGrant(fields, mode);
  if (kept.length === 0) return {};
  const counts = new Map<string, number>();
  const suffixes: string[] = [];
  for (const f of kept) {
    const suffix = customFieldEnvSuffix(f.name);
    suffixes.push(suffix);
    if (suffix !== "") counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
  }
  const noticeFields: string[] = [];
  const envFields: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const f = kept[i]!;
    const suffix = suffixes[i]!;
    if (!f.hidden) noticeFields.push(f.name);
    if (suffix !== "" && counts.get(suffix) === 1) envFields.push(f.name);
  }
  return {
    ...(noticeFields.length > 0 ? { noticeFields } : {}),
    ...(envFields.length > 0 ? { envFields } : {}),
  };
}

/// Bitwarden `PolicyType.UriMatchDefaults = 16`: organization-enforced default URI match detection.
const POLICY_TYPE_URI_MATCH_DEFAULTS = 16;

function policyDefaultMatchOf(policies: unknown): Match | null {
  if (!Array.isArray(policies)) return null;
  for (const p of policies) {
    if (!isObject(p) || p.type !== POLICY_TYPE_URI_MATCH_DEFAULTS || p.enabled !== true) continue;
    if (!isObject(p.data)) continue;
    const m = uriMatchOf(p.data.uriMatchDetection);
    if (m !== null) return m;
  }
  return null;
}

/// Sync personal vault items from `/api/sync` and decrypt them with `userKey`.
export function syncVault<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  accessToken: string,
  userKey: SymmetricKey,
): Effect.Effect<SyncResult, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.api}/sync`;
    const res = yield* Effect.mapError(
      host.fetch({
        method: "GET",
        url: `${endpoint}?excludeDomains=true`,
        headers: [
          ["authorization", `Bearer ${accessToken}`],
          ["accept", "application/json"],
        ],
        body: null,
      }),
      (e) => new CoreError("password_network", `Could not sync Bitwarden vault: ${e.message}.`),
    );
    if (res.status === 401) {
      return yield* Effect.fail(new CoreError("password_auth_expired", "Bitwarden session expired."));
    }
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("GET", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body)) {
      return yield* Effect.fail(new CoreError("password_sync", `Bitwarden sync failed (GET ${endpoint}, HTTP ${res.status}).`));
    }
    const profile = isObject(body.profile) ? body.profile : {};
    const protectedKey = typeof profile.key === "string" ? profile.key : "";
    const email = typeof profile.email === "string" ? profile.email : "";
    const rawCiphers = Array.isArray(body.ciphers) ? body.ciphers : [];
    const rawFolders = Array.isArray(body.folders) ? body.folders : [];
    const items = decryptSyncCiphers(rawCiphers, userKey);
    const folders = decryptSyncFolders(rawFolders, userKey);
    const policyDefaultMatch = policyDefaultMatchOf(body.policies);
    return { protectedKey, email, items, folders, policyDefaultMatch };
  });
}

type ParsedHostRef = {
  readonly scheme: string;
  readonly user: string;
  readonly rawUser: string;
  readonly host: string;
  readonly port: string;
};

function isSchemeChar(code: number, first: boolean): boolean {
  if (code >= 97 && code <= 122) return true;
  if (first) return false;
  return (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

function parseHostRef(raw: string): ParsedHostRef {
  const orig = raw.trim();
  if (orig === "") return { scheme: "", user: "", rawUser: "", host: "", port: "" };
  const lower = orig.toLowerCase();
  let scheme = "";
  let rest = orig;
  const sep = lower.indexOf("://");
  if (sep > 0) {
    let ok = true;
    for (let i = 0; i < sep; i++) {
      if (!isSchemeChar(lower.charCodeAt(i), i === 0)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      scheme = lower.slice(0, sep);
      rest = orig.slice(sep + 3);
    }
  }
  let end = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === "/" || ch === "?" || ch === "#") {
      end = i;
      break;
    }
  }
  const auth = rest.slice(0, end);
  let rawUser = "";
  let hostport = auth.toLowerCase();
  const at = auth.lastIndexOf("@");
  if (at >= 0) {
    const userinfo = auth.slice(0, at);
    const colon = userinfo.indexOf(":");
    rawUser = colon >= 0 ? userinfo.slice(0, colon) : userinfo;
    hostport = auth.slice(at + 1).toLowerCase();
  }
  const user = rawUser.toLowerCase();
  let host = hostport;
  let port = "";
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    if (close > 0) {
      const after = hostport.slice(close + 1);
      if (after === "") {
        host = hostport.slice(0, close + 1);
      } else if (/^:\d+$/.test(after)) {
        host = hostport.slice(0, close + 1);
        port = after.slice(1);
      }
    }
  } else {
    const colon = hostport.indexOf(":");
    if (colon > 0 && colon === hostport.lastIndexOf(":") && /^\d+$/.test(hostport.slice(colon + 1))) {
      host = hostport.slice(0, colon);
      port = hostport.slice(colon + 1);
    }
  }
  return { scheme, user, rawUser, host, port };
}

function isCustomFieldTokenSep(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x2c ||
    code === 0x3b ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function splitCustomFieldTokens(raw: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    if (isCustomFieldTokenSep(raw.charCodeAt(i))) {
      if (start >= 0) {
        out.push(raw.slice(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
  }
  if (start >= 0) out.push(raw.slice(start));
  return out;
}

function schemesCompatible(qScheme: string, itemScheme: string): boolean {
  if (qScheme === "" || itemScheme === "") return true;
  if (qScheme === itemScheme) return true;
  return (qScheme === "http" || qScheme === "https") && (itemScheme === "http" || itemScheme === "https");
}

function isNumericHost(host: string): boolean {
  if (host === "") return false;
  for (let i = 0; i < host.length; i++) {
    const c = host.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || c === 46)) return false;
  }
  return true;
}

function isPlausibleCustomHost(host: string, allowSingleLabel: boolean): boolean {
  if (host === "" || host.length > 253) return false;
  if (host.startsWith("[") && host.endsWith("]") && host.length > 2) return true;
  if (host.startsWith(".") || host.endsWith(".") || host.startsWith("-") || host.endsWith("-")) return false;
  let hasDot = false;
  let prevDot = false;
  for (let i = 0; i < host.length; i++) {
    const c = host.charCodeAt(i);
    const ok = (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 46;
    if (!ok) return false;
    if (c === 46) {
      if (prevDot) return false;
      hasDot = true;
      prevDot = true;
    } else {
      prevDot = false;
    }
  }
  return allowSingleLabel || hasDot;
}

function hostRefPrecisionBonus(
  q: ParsedHostRef,
  c: ParsedHostRef,
  itemRawUser: string,
  itemUser: string,
): number {
  let bonus = 0;
  if (q.port !== "") {
    if (c.port === q.port) bonus += 2;
    else if (c.port !== "") bonus -= 2;
  } else if (c.port === "") {
    bonus += 1;
  }
  if (q.user !== "") {
    const cRawUser = c.rawUser !== "" ? c.rawUser : itemRawUser;
    const cUser = c.user !== "" ? c.user : itemUser;
    if (cRawUser !== "" && cRawUser === q.rawUser) bonus += 2;
    else if (cUser !== "" && cUser === q.user) bonus += 1;
  }
  return bonus;
}

function isHostCustomFieldName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === "host" || n === "server" || n === "hostname";
}

function sshRefMismatch(q: ParsedHostRef, c: ParsedHostRef, itemRawUser: string, sshMode: boolean): boolean {
  if (!sshMode && q.scheme !== "ssh") return false;
  if (q.rawUser !== "") {
    const cRawUser = c.rawUser !== "" ? c.rawUser : itemRawUser;
    if (cRawUser !== "" && cRawUser !== q.rawUser) return true;
  }
  const cPort = c.port !== "" ? c.port : "22";
  const qPort = q.port !== "" ? q.port : "22";
  if (cPort !== qPort) return true;
  return false;
}

function uriHostScore(q: ParsedHostRef, item: BitwardenItem, sshMode: boolean): number {
  let best = 0;
  const isSsh = sshMode || q.scheme === "ssh";
  const effectiveQScheme = q.scheme !== "" ? q.scheme : sshMode ? "ssh" : "";
  const itemRawUser = item.username ? item.username.trim() : "";
  const itemUser = itemRawUser.toLowerCase();
  for (const u of item.uris) {
    const p = parseHostRef(u);
    if (p.host === "") continue;
    if (!schemesCompatible(effectiveQScheme, p.scheme)) continue;
    if (sshRefMismatch(q, p, itemRawUser, sshMode)) continue;
    if (q.user !== "") {
      const uUser = p.user !== "" ? p.user : itemUser;
      if (uUser !== "" && uUser !== q.user) continue;
    }
    let base = 0;
    if (p.host === q.host) base = 80;
    else if (!isSsh && !isNumericHost(p.host) && !isNumericHost(q.host) && (q.host.endsWith(`.${p.host}`) || p.host.endsWith(`.${q.host}`))) base = 40;
    if (base > 0) {
      const s = base + hostRefPrecisionBonus(q, p, itemRawUser, itemUser);
      if (s > best) best = s;
    }
  }
  return best;
}

function customFieldHostScore(q: ParsedHostRef, item: BitwardenItem, sshMode: boolean): number {
  if (!item.fields || item.fields.length === 0) return 0;
  let best = 0;
  const hasRealUris = item.uris.length > 0;
  const isSsh = sshMode || q.scheme === "ssh";
  const effectiveQScheme = q.scheme !== "" ? q.scheme : sshMode ? "ssh" : "";
  const qIsWeb = q.scheme === "http" || q.scheme === "https";
  const itemRawUser = item.username ? item.username.trim() : "";
  const itemUser = itemRawUser.toLowerCase();
  for (const field of item.fields) {
    if (field.hidden) continue;
    const hostFieldName = isHostCustomFieldName(field.name);
    const tokens = splitCustomFieldTokens(field.value);
    for (const rawTok of tokens) {
      if (rawTok === "") continue;
      const c = parseHostRef(rawTok);
      if (!hostFieldName && c.scheme === "" && c.user === "") continue;
      const userMatchesQuery = q.user !== "" && c.user !== "" && (isSsh ? c.rawUser === q.rawUser : c.user === q.user);
      const allowSingleLabel = c.scheme !== "" || c.port !== "" || userMatchesQuery;
      if (!isPlausibleCustomHost(c.host, allowSingleLabel)) continue;
      if (c.scheme === "" && c.user !== "" && qIsWeb) continue;
      if (!schemesCompatible(effectiveQScheme, c.scheme)) continue;
      if (sshRefMismatch(q, c, itemRawUser, sshMode)) continue;
      if (q.user !== "") {
        const cUser = c.user !== "" ? c.user : itemUser;
        if (cUser !== "" && cUser !== q.user) continue;
      }
      if (hasRealUris) {
        const schemeMatch = effectiveQScheme !== "" && c.scheme !== "" && effectiveQScheme === c.scheme;
        if (!schemeMatch && !userMatchesQuery) continue;
        if (q.user === "" && c.user !== "") continue;
      }
      let base = 0;
      if (c.host === q.host) base = 30;
      else if (!isSsh && c.user === "" && !isNumericHost(c.host) && !isNumericHost(q.host) && (q.host.endsWith(`.${c.host}`) || c.host.endsWith(`.${q.host}`))) base = 12;
      if (base > 0) {
        const s = base + hostRefPrecisionBonus(q, c, itemRawUser, itemUser);
        if (s > best) best = s;
      }
    }
  }
  return best;
}

/// True when `item` explicitly constrains host or user (via URIs, host-like visible custom fields,
/// or item username) and therefore conflicts with an SSH URI-bearing query whose host score is 0.
function hasExplicitTargetConflict(q: ParsedHostRef, item: BitwardenItem, sshMode: boolean): boolean {
  const isSsh = sshMode || q.scheme === "ssh";
  const qIsWeb = q.scheme === "http" || q.scheme === "https";
  const itemRawUser = item.username ? item.username.trim() : "";
  const itemUser = itemRawUser.toLowerCase();
  if (q.user !== "" && itemRawUser !== "") {
    if (isSsh ? itemRawUser !== q.rawUser : itemUser !== q.user) return true;
  }
  for (const u of item.uris) {
    if (parseHostRef(u).host !== "") return true;
  }
  if (item.fields && item.fields.length > 0) {
    for (const field of item.fields) {
      if (field.hidden) continue;
      const hostFieldName = isHostCustomFieldName(field.name);
      for (const rawTok of splitCustomFieldTokens(field.value)) {
        if (rawTok === "") continue;
        const c = parseHostRef(rawTok);
        if (!hostFieldName && c.scheme === "" && c.user === "") continue;
        const allowSingleLabel = c.scheme !== "" || c.port !== "" || (isSsh && c.user !== "");
        if (!isPlausibleCustomHost(c.host, allowSingleLabel)) continue;
        if (c.scheme === "" && c.user !== "" && qIsWeb) continue;
        if (!isSsh && q.user === "" && c.scheme === "" && c.port === "" && c.user !== "") continue;
        return true;
      }
    }
  }
  return false;
}

/// Match decrypted personal Bitwarden items against an agent's `password_use` query (`name`, `uri`, optional `kind`).
/// Returns matches sorted by relevance (exact name > real URI match > substring name > custom-field host match).
export function matchBitwardenItems(
  items: readonly BitwardenItem[],
  query: { name?: string; uri?: string; kind?: BitwardenItemKind; sshMode?: boolean },
): BitwardenItem[] {
  const qName = (query.name ?? "").trim().toLowerCase();
  const qRef = query.uri ? parseHostRef(query.uri) : { scheme: "", user: "", rawUser: "", host: "", port: "" };
  const sshMode = query.sshMode === true;
  const isSsh = sshMode || qRef.scheme === "ssh";
  if (qName === "" && qRef.host === "") return [];

  const scored: { item: BitwardenItem; score: number }[] = [];
  for (const item of items) {
    // Kind filter: a login item with a password can also satisfy `token` (e.g. API token stored in Login password field).
    if (query.kind === "ssh_key" && item.kind !== "ssh_key") continue;
    if (query.kind === "login" && item.kind !== "login") continue;
    if (query.kind === "token" && item.kind !== "token" && item.kind !== "login") continue;

    let hostScore = 0;
    if (qRef.host !== "") {
      hostScore = Math.max(uriHostScore(qRef, item, sshMode), customFieldHostScore(qRef, item, sshMode));
      if (isSsh && hostScore === 0 && hasExplicitTargetConflict(qRef, item, sshMode)) continue;
    }
    let score = hostScore;
    const itemName = item.name.toLowerCase();
    if (qName !== "") {
      if (itemName === qName) score += 100;
      else if (itemName.includes(qName)) score += 50;
    }
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.item.name < b.item.name ? -1 : a.item.name > b.item.name ? 1 : 0));
  return scored.map((s) => s.item);
}

export type BitwardenCreateCipherInput = {
  readonly name: string;
  readonly kind: "token" | "login" | "ssh_key" | "note";
  readonly folderId?: string | null;
  readonly username?: string;
  readonly password?: string;
  readonly totp?: string;
  readonly uri?: string;
  readonly uris?: readonly string[];
  readonly sshPrivateKey?: string;
  readonly sshPublicKey?: string;
  readonly notes?: string;
  readonly customFields?: readonly { readonly name: string; readonly value: string; readonly hidden?: boolean }[];
};

/// Compute the OpenSSH SHA-256 fingerprint (`SHA256:<unpadded-b64>`) of an OpenSSH public key line,
/// or `null` if the string does not contain a valid base64 key blob.
export function sshKeyFingerprint(publicKey: string): string | null {
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const b64 = parts[1]!;
  if (b64 === "") return null;
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = fromBase64(padded);
  if (!raw || raw.length === 0) return null;
  return `SHA256:${base64(sha256(raw)).replace(/=+$/, "")}`;
}

/// Build an encrypted personal Bitwarden cipher creation request body (`POST /api/ciphers`).
/// Uses a fresh 64-byte per-item `cipherKey` wrapped under `userKey` (Bitwarden SDK 2023+ format).
export function buildCreateCipherBody(
  input: BitwardenCreateCipherInput,
  userKey: SymmetricKey,
  randomBytes: (buf: Uint8Array) => void,
): Record<string, unknown> {
  const nextIv = (): Uint8Array => {
    const iv = new Uint8Array(16);
    randomBytes(iv);
    return iv;
  };
  const rawCipherKey = new Uint8Array(64);
  randomBytes(rawCipherKey);
  const itemKey = splitSymmetricKey(rawCipherKey);
  const encKey = encryptEncString(rawCipherKey, userKey, nextIv());
  const enc = (s: string): string => encryptEncString(utf8(s), itemKey, nextIv());

  const cipherType = input.kind === "note" ? 2 : input.kind === "ssh_key" ? 5 : 1;
  const fields = (input.customFields ?? [])
    .filter((cf) => cf.name.trim() !== "")
    .map((cf) => ({
      name: enc(cf.name.trim()),
      value: enc(cf.value),
      type: cf.hidden ? 1 : 0,
      linkedId: null,
    }));

  const body: Record<string, unknown> = {
    type: cipherType,
    organizationId: null,
    folderId: input.folderId && input.folderId.trim() !== "" ? input.folderId.trim() : null,
    name: enc(input.name),
    notes: input.notes !== undefined && input.notes !== "" ? enc(input.notes) : null,
    favorite: false,
    reprompt: 0,
    key: encKey,
    ...(fields.length > 0 ? { fields } : {}),
  };

  if (cipherType === 1) {
    const rawUris: string[] = [];
    const pushUniqueUri = (raw: string | undefined) => {
      if (!raw) return;
      const u = raw.trim();
      if (u !== "" && !rawUris.includes(u)) rawUris.push(u);
    };
    pushUniqueUri(input.uri);
    if (input.uris) {
      for (const u of input.uris) pushUniqueUri(u);
    }
    const uris = rawUris.map((u) => ({
      uri: enc(u),
      uriChecksum: enc(base64(sha256(utf8(u)))),
      match: null,
    }));
    const totp = input.totp?.trim() ?? "";
    body.login = {
      username: input.username && input.username !== "" ? enc(input.username) : null,
      password: input.password !== undefined && input.password !== "" ? enc(input.password) : null,
      uris,
      totp: totp !== "" ? enc(totp) : null,
    };
  } else if (cipherType === 2) {
    body.secureNote = { type: 0 };
  } else if (cipherType === 5) {
    const pub = input.sshPublicKey?.trim() ?? "";
    const fp = pub !== "" ? sshKeyFingerprint(pub) : null;
    body.sshKey = {
      privateKey: input.sshPrivateKey !== undefined && input.sshPrivateKey !== "" ? enc(input.sshPrivateKey) : null,
      publicKey: pub !== "" ? enc(pub) : null,
      keyFingerprint: fp !== null ? enc(fp) : null,
    };
  }
  return body;
}

/// Create a new personal folder in Bitwarden (`POST /api/folders`).
export function createFolder<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  accessToken: string,
  userKey: SymmetricKey,
  name: string,
  randomBytes: (buf: Uint8Array) => void,
): Effect.Effect<BitwardenFolder, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.api}/folders`;
    const iv = new Uint8Array(16);
    randomBytes(iv);
    const encName = encryptEncString(utf8(name), userKey, iv);
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["authorization", `Bearer ${accessToken}`],
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: utf8(JSON.stringify({ name: encName })),
      }),
      (e) => new CoreError("password_network", `Could not create Bitwarden folder: ${e.message}.`),
    );
    if (res.status === 401) {
      return yield* Effect.fail(new CoreError("password_auth_expired", "Bitwarden session expired."));
    }
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body) || typeof body.id !== "string" || body.id === "") {
      return yield* Effect.fail(new CoreError("password_save_failed", `Bitwarden folder creation failed (POST ${endpoint}, HTTP ${res.status}).`));
    }
    return { id: body.id, name };
  });
}

/// Create a new personal encrypted cipher in Bitwarden (`POST /api/ciphers`).
export function createCipher<M>(
  host: HostOf<M>,
  urls: BitwardenUrls,
  accessToken: string,
  userKey: SymmetricKey,
  input: BitwardenCreateCipherInput,
  randomBytes: (buf: Uint8Array) => void,
): Effect.Effect<{ readonly id: string }, CoreError> {
  return Effect.gen(function* () {
    const endpoint = `${urls.api}/ciphers`;
    const payload = buildCreateCipherBody(input, userKey, randomBytes);
    const res = yield* Effect.mapError(
      host.fetch({
        method: "POST",
        url: endpoint,
        headers: [
          ["authorization", `Bearer ${accessToken}`],
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: utf8(JSON.stringify(payload)),
      }),
      (e) => new CoreError("password_network", `Could not save Bitwarden item: ${e.message}.`),
    );
    if (res.status === 401) {
      return yield* Effect.fail(new CoreError("password_auth_expired", "Bitwarden session expired."));
    }
    if (res.status === 404) {
      return yield* Effect.fail(endpointNotFound("POST", endpoint));
    }
    const body = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || !isObject(body) || typeof body.id !== "string" || body.id === "") {
      const msg = isObject(body) && isObject(body.ErrorModel) && typeof body.ErrorModel.Message === "string"
        ? body.ErrorModel.Message
        : "";
      return yield* Effect.fail(
        new CoreError(
          "password_save_failed",
          msg !== ""
            ? `Bitwarden save failed: ${msg}`
            : `Bitwarden save failed (POST ${endpoint}, HTTP ${res.status}).`,
        ),
      );
    }
    return { id: body.id };
  });
}
