// Wire formats and cryptographic tags for third-party password-manager requests and grants.
// Kept separate from `station/src/vault/` with its own signature tags and seal domain separation.
//
// Canonical wire spec (referenced by `client/core-ts/src/passwords/crypto.ts`
// and historical `git show 487d755fb9:pion/station-main/packages/station_passwords/src/crypto.pion`):
// - Signature (`Sig`): `{ key: "ed25519:<64hex>" | "p256:<b64url>", alg: "Ed25519" | "ES256", sig: "<hex|b64url>" }`.
//   Signed bytes: `utf8("<tag>\0") || sha256(utf8(canonical(withoutSig(obj))))` (same as `secret-run/seal.ts`).
//   Tags: `stillfail-password-grant/1` (grant), `stillfail-password-deny/1` (denial).
// - Seal (`secret` field on `PasswordGrant`): one-time X25519 ephemeral box:
//   `shared = X25519(ephPriv, boxPub)`, `salt = ephPub (32B) || boxPub (32B)`,
//   `key = HKDF-SHA256(ikm=shared, salt=salt, info=utf8("stillfail-password-seal/1"), len=32)`,
//   `ct = ChaCha20-Poly1305(key, nonce=12x0x00, aad=utf8("stillfail-password-grant/1\0<ws>\0<request>"), plain)`,
//   encoded as unpadded `base64url(ephPub || ct)`.
// - Sealed plaintext (`PasswordSecret`): `{ kind: "token"|"login"|"ssh_key", name: string, provider: string, fields: Record<string,string> }`.
//   Primary field by kind: `token` -> `fields.value`, `login` -> `fields.password` (+ optional `fields.username`),
//   `ssh_key` -> `fields.private_key`.
// - Matched item field name: `matchedName` on `PasswordGrant` and `PasswordHistoryEntry`; `matched: { provider, name, kind }` on `PasswordRequest` and card outcomes.
// - Request shape: `{ id, ws, session, chat, owner, query, uri?, kind?, reason, command?, mode, hosts, env?, timeout?, box, at, status, decidedAt?, matched?, uses? }`.
import { type Sig, newBoxPair, newHybridBoxPair, openSeal, seal, sealWith, signedBytes, signedOk, signerOf, signersOf } from "../secret-run/seal.ts";

export { type Sig, newBoxPair, newHybridBoxPair, openSeal, seal, sealWith, signedBytes, signedOk, signerOf, signersOf };

export type PasswordKind = "token" | "login" | "ssh_key";
export type PasswordMode = "proxy" | "ssh" | "env" | "file";
export type PasswordScope = "once" | "hour" | "chat";
export type PasswordTimeout = { kind: "idle" | "fixed"; seconds: number };

export const PASSWORD_KINDS: readonly PasswordKind[] = ["token", "login", "ssh_key"];
export type PasswordProviderId = "typed" | "bitwarden" | "1password";
export const PASSWORD_PROVIDERS: readonly PasswordProviderId[] = ["typed", "bitwarden", "1password"];
export const isPasswordProvider = (v: unknown): v is PasswordProviderId =>
  typeof v === "string" && (PASSWORD_PROVIDERS as readonly string[]).includes(v);
export const PASSWORD_MODES: readonly PasswordMode[] = ["proxy", "ssh", "env", "file"];
export const PASSWORD_SCOPES: readonly PasswordScope[] = ["once", "hour", "chat"];

/// Signature tags for third-party password-manager decisions (distinct from `stillfail-vault-*`).
export const PASSWORD_TAG = {
  grant: "stillfail-password-grant/1",
  deny: "stillfail-password-deny/1",
} as const;

/// HKDF info string for one-time X25519 boxes carrying third-party password-manager secrets.
export const PASSWORD_SEAL_INFO = "stillfail-password-seal/1";

/// AEAD additional data binding a sealed secret to one workspace and one request id.
export const passwordGrantContext = (ws: string, request: string): string => `stillfail-password-grant/1\0${ws}\0${request}`;

/// One recorded use of a granted password-manager credential on this station.
export type PasswordUseEntry = {
  at: number;
  command: string;
  host?: string;
};

/// What an agent asks for from the person's password manager. The station keeps no listing and no copy.
export type PasswordRequest = {
  id: string;
  ws: string;
  session: string;
  chat: string;
  owner: string;
  query: string;
  uri?: string;
  kind?: PasswordKind;
  reason: string;
  command?: string;
  mode: PasswordMode;
  hosts: string[];
  env?: string;
  timeout?: PasswordTimeout;
  box: string;
  at: number;
  status: "pending" | "granted" | "denied" | "expired" | "withdrawn";
  decidedAt?: number;
  matched?: { provider: string; name: string; kind: PasswordKind };
  uses?: PasswordUseEntry[];
  thread?: number;
  cardTs?: string;
};

/// Compact local history record returned to the owner's settings page.
export type PasswordHistoryEntry = {
  id: string;
  ws: string;
  session: string;
  chat: string;
  query: string;
  uri?: string;
  kind?: PasswordKind;
  mode: PasswordMode;
  hosts: string[];
  status: PasswordRequest["status"];
  at: number;
  decidedAt?: number;
  provider?: string;
  matchedName?: string;
  uses: PasswordUseEntry[];
};

/// Plaintext secret sealed by the approving device to `request.box` under `passwordGrantContext`.
/// `fields.custom`, when the item has custom fields: a JSON string of `[{name, value, hidden}]` (kept as a string
/// so stations predating custom fields still accept the grant).
export type PasswordSecret = {
  kind: PasswordKind;
  name: string;
  provider: string;
  fields: Record<string, string>;
};

/// One decrypted custom field carried inside `PasswordSecret.fields.custom`.
export type PasswordCustomField = {
  name: string;
  value: string;
  hidden: boolean;
};

/// Minimum UTF-8 byte length for a hidden custom field to be exported (matches `Scrubber`'s minimum redaction length).
export const MIN_HIDDEN_SCRUB_BYTES = 4;

/// Signed grant returned by the approving device.
export type PasswordGrant = {
  v: 1;
  ws: string;
  request: string;
  mode: PasswordMode;
  hosts: string[];
  scope: PasswordScope;
  exp: number;
  timeout?: PasswordTimeout;
  provider: string;
  matchedName: string;
  secret: string;
  at: number;
  sig: Sig;
};

/// Signed denial returned by the approving device.
export type PasswordDeny = {
  v: 1;
  ws: string;
  request: string;
  reason?: string;
  at: number;
  sig: Sig;
};

/// Extract the primary secret value from a decrypted `PasswordSecret`, or null when absent/empty.
export function passwordValueOf(secret: PasswordSecret): string | null {
  const f = secret.fields ?? {};
  const v = secret.kind === "ssh_key" ? f.private_key : secret.kind === "login" ? f.password : f.value;
  return typeof v === "string" && v !== "" ? v : null;
}

/// Extract the non-secret username from a `login` `PasswordSecret`, or null for other kinds.
export function passwordAccountOf(secret: PasswordSecret): string | null {
  const u = secret.kind === "login" ? secret.fields?.username : undefined;
  return typeof u === "string" && u !== "" ? u : null;
}

/// Fold ASCII control characters (including CR, LF, NUL, ESC) and Unicode line/paragraph
/// separators (U+2028, U+2029) into single spaces and trim.
export function sanitizeFieldName(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").trim();
}

/// Fold ASCII control characters and Unicode line/paragraph separators in a field value shown
/// in an agent notice so it cannot inject lines.
export function foldNoticeValue(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").trim();
}

/// Parse custom fields from `secret.fields.custom` JSON. Control characters in names are folded; entries with
/// non-boolean `hidden` default to hidden (fail-closed).
export function passwordFieldsOf(secret: PasswordSecret): PasswordCustomField[] {
  const raw = secret.fields?.custom;
  if (typeof raw !== "string" || raw === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: PasswordCustomField[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== "string" || typeof rec.value !== "string" || rec.value === "") continue;
    const name = sanitizeFieldName(rec.name);
    if (name === "") continue;
    out.push({ name, value: rec.value, hidden: rec.hidden !== false });
  }
  return out;
}

/// Map each custom field to its unique `STILLFAIL_FIELD_<NAME>` env variable name, or null when empty or colliding.
export function passwordFieldVars(fields: readonly PasswordCustomField[]): { field: PasswordCustomField; envVar: string | null }[] {
  const suffixes = fields.map((f) =>
    f.name
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase(),
  );
  const counts = new Map<string, number>();
  for (const s of suffixes) {
    if (s !== "") counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  return fields.map((field, i) => {
    const s = suffixes[i]!;
    return { field, envVar: s !== "" && counts.get(s) === 1 ? `STILLFAIL_FIELD_${s}` : null };
  });
}

/// Environment variables and scrubber secrets derived from custom fields for a grant running in `mode`.
/// Hidden fields are exported ONLY in `env` mode and ONLY when >= 4 UTF-8 bytes so the output scrubber can mask them.
export function passwordFieldEnv(secret: PasswordSecret, mode: PasswordMode): { env: Record<string, string>; hidden: string[] } {
  const env: Record<string, string> = {};
  const hidden: string[] = [];
  const allowHidden = mode === "env";
  for (const { field, envVar } of passwordFieldVars(passwordFieldsOf(secret))) {
    if (envVar === null) continue;
    if (field.hidden) {
      if (!allowHidden) continue;
      if (Buffer.byteLength(field.value, "utf8") < MIN_HIDDEN_SCRUB_BYTES) continue;
      hidden.push(field.value);
    }
    env[envVar] = field.value;
  }
  return { env, hidden };
}

/// Notice lines added to the agent's approval notification describing available custom fields.
export function passwordFieldNotes(secret: PasswordSecret, mode: PasswordMode): string[] {
  const out: string[] = [];
  const allowHidden = mode === "env";
  for (const { field, envVar } of passwordFieldVars(passwordFieldsOf(secret))) {
    if (!field.hidden) {
      const shown = foldNoticeValue(field.value);
      out.push(envVar !== null ? `Field ${field.name} (in ${envVar}): ${shown}` : `Field ${field.name}: ${shown}`);
    } else if (allowHidden && envVar !== null && Buffer.byteLength(field.value, "utf8") >= MIN_HIDDEN_SCRUB_BYTES) {
      out.push(`Hidden field ${field.name} in ${envVar} (redacted in output)`);
    }
  }
  return out;
}
