// The vault's formats on the device (实现约定): what is signed and how, the seal a key or secret is sent
// in, an item's ciphertext, the recovery words. The stations check the same (station/src/vault/crypto.ts, on node's
// crypto); both are tested on the same values (station/test/fixtures/vault-vectors.json).
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import {
  CLASSICAL_SEAL_OVERHEAD,
  HYBRID_BOX_PRIV_BYTES,
  HYBRID_SEAL_OVERHEAD,
  MLKEM768_CT_BYTES,
  X25519_KEY_BYTES,
  formatHybridBoxKey,
  hybridSealInfo,
  isBoxKeyShape,
  isCanonicalX25519,
  isValidMlKem768EkEncoding,
  parseBoxKey,
} from "../../../../shared/box-keys.ts";
import { CoreError } from "../error.ts";
import { canonical } from "../lock.ts";
import { ed25519Ok, mldsa87Ok, p256Ok } from "./verified.ts";
import { base64url, hex, utf8 } from "../util.ts";
import {
  MLDSA87_ALG,
  isMlDsa87KeyId,
  isMlDsa87SigEncoding,
  parseMlDsa87KeyId,
  parseMlDsa87Sig,
} from "../../../../shared/pq-sig.ts";

export type Sig = { key: string; alg: "Ed25519" | "ES256" | "ML-DSA-87"; sig: string };
/// A device's box key, signed by that device's lock `sign_key`; `recovery`: its person's recovery key (what any of
/// their devices seals a new vault's key to).
export type BoxCert = { v: 1; ws: string; device: string; box: string; recovery?: string; at: number; sig: Sig };
/// A device's explicit per-vault key authorization request (`vault.ask`), signed separately under `TAG.ask` so
/// automatic box-certificate publishing never triggers prompts and asks never bloat `Vault.keys`.
export type KeyAsk = { v: 1; ws: string; vault: string; device: string; box: string; to?: string; at: number; sig: Sig };
/// A non-member workspace user's explicit request to join (or withdraw from requesting) a shared workspace vault,
/// structurally isolated from `KeyAsk` so join requests never trigger global `lockPrompts` popups.
export type JoinAsk = {
  v: 1;
  ws: string;
  vault: string;
  sub: string;
  device: string;
  box: string;
  state: "pending" | "cancelled";
  at: number;
  sig: Sig;
};
/// A workspace vault admin's signed dismissal watermark for a member's join requests up to `upTo`.
export type JoinDismiss = {
  v: 1;
  ws: string;
  vault: string;
  sub: string;
  upTo: number;
  at: number;
  sig: Sig;
};
/// Minimal non-secret summary of a shared workspace vault shown to unjoined workspace members for discovery.
export type DiscoverableVault = {
  id: string;
  ws: string;
  name: string;
  scope: "workspace";
  owner: string;
  memberCount: number;
  seq: number;
  at: number;
};
const VAULT_ID_RE = /^v_[0-9A-HJKMNP-TV-Z]{26}$/;
const HEX32_RE = /^[0-9a-f]{64}$/;
const ED_KEY_RE = /^ed25519:[0-9a-f]{64}$/;
const ED_SIG_RE = /^[0-9a-f]{128}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const ASK_KEYS = new Set(["v", "ws", "vault", "device", "box", "at", "sig"]);
const ASK_KEYS_WITH_TO = new Set(["v", "ws", "vault", "device", "box", "to", "at", "sig"]);
const JOIN_KEYS = new Set(["v", "ws", "vault", "sub", "device", "box", "state", "at", "sig"]);
const JOIN_DISMISS_KEYS = new Set(["v", "ws", "vault", "sub", "upTo", "at", "sig"]);
const SIG_KEYS = new Set(["key", "alg", "sig"]);

export type AskLockView = {
  ws: string;
  members: ReadonlyMap<string, unknown>;
  devices: ReadonlyMap<string, { sub: string; kind: string; own: boolean; sign_key?: string }>;
  signKeys: ReadonlyMap<string, readonly string[]>;
  extraDevices?: readonly { device: { id: string; sub: string; kind: string; own: boolean; sign_key?: string }; signKeys: readonly string[] }[];
};

function askEntriesFor(lock: AskLockView, id: string): { device: { sub: string; kind: string; own: boolean; sign_key?: string }; signKeys: readonly string[] }[] {
  const out: { device: { sub: string; kind: string; own: boolean; sign_key?: string }; signKeys: readonly string[] }[] = [];
  const d = lock.devices.get(id);
  if (d !== undefined) out.push({ device: d, signKeys: lock.signKeys.get(id) ?? [] });
  if (lock.extraDevices !== undefined) {
    for (const row of lock.extraDevices) {
      if (row.device.id === id) out.push(row);
    }
  }
  return out;
}

function sigShapeOk(sig: unknown): sig is Sig {
  if (sig === null || typeof sig !== "object" || Array.isArray(sig)) return false;
  const sigKeys = Object.keys(sig);
  if (sigKeys.length !== SIG_KEYS.size || !sigKeys.every((k) => SIG_KEYS.has(k))) return false;
  const s = sig as Partial<Sig>;
  if (typeof s.key !== "string" || typeof s.sig !== "string") return false;
  if (s.alg === MLDSA87_ALG) return isMlDsa87KeyId(s.key) && isMlDsa87SigEncoding(s.sig);
  if (s.key.length > 200 || s.sig.length > 256) return false;
  if (s.alg === "Ed25519") return ED_KEY_RE.test(s.key) && ED_SIG_RE.test(s.sig);
  if (s.alg === "ES256") return s.key.startsWith("p256:") && B64URL_RE.test(s.key.slice(5)) && s.key.slice(5).length % 4 !== 1 && B64URL_RE.test(s.sig) && s.sig.length % 4 !== 1;
  return false;
}

/// Whether `pub` is a usable canonical classical (`x25519:`) or hybrid (`x25519-mlkem768:`) box public key
/// (rejecting malformed/non-canonical encodings, low-order X25519 points, and invalid FIPS 203 ML-KEM-768 keys).
export function usableBoxKey(pub: string): boolean {
  const parsed = parseBoxKey(pub);
  if (!parsed) return false;
  if (!isCanonicalX25519(parsed.x25519)) return false;
  if (parsed.alg === "x25519-mlkem768" && !isValidMlKem768EkEncoding(parsed.mlkem768)) return false;
  try {
    const shared = x25519.getSharedSecret(new Uint8Array(32).fill(9), parsed.x25519);
    const ok = shared.some((b) => b !== 0);
    shared.fill(0);
    return ok;
  } catch {
    return false;
  }
}

/// Why a standalone per-vault key ask record is invalid for `lock`, or null when valid: exact fixed shape
/// `{v: 1, ws, vault, device, box, to?, at, sig}` with no extra fields, signed under `TAG.ask` by the device's own
/// lock signing key (`ever`: also accepting historical signing keys of that device).
export function askOk(lock: AskLockView, raw: unknown, ever = false): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "a key ask is an object";
  const keys = Object.keys(raw);
  const shapeOk =
    (keys.length === ASK_KEYS.size && keys.every((k) => ASK_KEYS.has(k)))
    || (keys.length === ASK_KEYS_WITH_TO.size && keys.every((k) => ASK_KEYS_WITH_TO.has(k)));
  if (!shapeOk) {
    return "a key ask is {v: 1, ws, vault, device, box, to?, at, sig}";
  }
  const a = raw as Partial<KeyAsk>;
  if (a.v !== 1 || a.ws !== lock.ws) return "a key ask is {v: 1, ws, vault, device, box, to?, at, sig} of this workspace";
  if (typeof a.vault !== "string" || !VAULT_ID_RE.test(a.vault)) return "a key ask's vault is v_<ULID>";
  if (typeof a.device !== "string" || !HEX32_RE.test(a.device)) return "a key ask's device is a 32-byte hex id";
  if (typeof a.box !== "string" || !isBoxKeyShape(a.box)) return "a key ask's box is an x25519 key";
  if (a.to !== undefined && (typeof a.to !== "string" || a.to === "" || a.to.length > 200)) return "a key ask's to is invalid";
  if (typeof a.at !== "number" || !Number.isSafeInteger(a.at) || a.at < 0) return "a key ask's at is a whole number";
  if (!sigShapeOk(a.sig)) return "a key ask's sig is invalid";
  const entries = askEntriesFor(lock, a.device);
  const appDevs = entries.filter((e) => e.device.kind === "app" && lock.members.has(e.device.sub));
  if (appDevs.length === 0) {
    return "the key ask's device is not an app device in the lock";
  }
  const ownDevs = appDevs.filter((e) => ever || e.device.own);
  if (ownDevs.length === 0) return "the key ask's device was put in the lock by someone else, not its person";
  if (!ownDevs.some((e) => e.device.sign_key === a.sig!.key || (ever && e.signKeys.includes(a.sig!.key)))) {
    return "a key ask is signed by its own device's key";
  }
  if (!signedOk(a as KeyAsk, TAG.ask)) return "the key ask's signature is invalid";
  return null;
}

/// Every member `sub` whose app device on `lock` owns a valid `KeyAsk` (`[]` when invalid).
export function askOwners(lock: AskLockView, raw: unknown, ever = false): string[] {
  if (askOk(lock, raw, ever) !== null) return [];
  const a = raw as KeyAsk;
  const out: string[] = [];
  for (const e of askEntriesFor(lock, a.device)) {
    if (e.device.kind !== "app" || !lock.members.has(e.device.sub)) continue;
    if (!ever && !e.device.own) continue;
    if (e.device.sign_key === a.sig.key || (ever && e.signKeys.includes(a.sig.key))) {
      if (!out.includes(e.device.sub)) out.push(e.device.sub);
    }
  }
  return out;
}

/// Why a standalone workspace-vault join ask record is invalid for `lock`, or null when valid.
export function joinAskOk(lock: AskLockView, raw: unknown, ever = false): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "a join ask is an object";
  const keys = Object.keys(raw);
  if (keys.length !== JOIN_KEYS.size || !keys.every((k) => JOIN_KEYS.has(k))) {
    return "a join ask is {v: 1, ws, vault, sub, device, box, state, at, sig}";
  }
  const a = raw as Partial<JoinAsk>;
  if (a.v !== 1 || a.ws !== lock.ws) return "a join ask is of this workspace";
  if (typeof a.vault !== "string" || !VAULT_ID_RE.test(a.vault)) return "a join ask's vault is v_<ULID>";
  if (typeof a.sub !== "string" || a.sub === "" || a.sub.length > 200) return "a join ask's sub is invalid";
  if (typeof a.device !== "string" || !HEX32_RE.test(a.device)) return "a join ask's device is a 32-byte hex id";
  if (typeof a.box !== "string" || !usableBoxKey(a.box)) return "a join ask's box is a usable x25519 key";
  if (a.state !== "pending" && a.state !== "cancelled") return "a join ask's state is pending or cancelled";
  if (typeof a.at !== "number" || !Number.isSafeInteger(a.at) || a.at < 0) return "a join ask's at is a whole number";
  if (!sigShapeOk(a.sig)) return "a join ask's sig is invalid";
  const entry = askEntriesFor(lock, a.device).find(
    (e) => e.device.kind === "app" && e.device.sub === a.sub && lock.members.has(e.device.sub),
  );
  if (entry === undefined) {
    return "the join ask's device is not an app device of that member in the lock";
  }
  if (!ever && !entry.device.own) return "the join ask's device was put in the lock by someone else, not its person";
  const had = ever ? entry.signKeys : [];
  if (entry.device.sign_key !== a.sig.key && !(ever && had.includes(a.sig.key))) {
    return "a join ask is signed by its own device's key";
  }
  if (!signedOk(a as JoinAsk, TAG.join)) return "the join ask's signature is invalid";
  return null;
}

/// Why an admin's signed join-request dismissal is invalid for `lock` and `vault`, or null when valid.
/// Checks the signer's current owner/admin role in `lock` and membership in `vault`.
export function joinDismissOk(
  lock: AskLockView & { members: ReadonlyMap<string, unknown> },
  vault: { id: string; scope?: "workspace"; deleted?: true; members: readonly string[] },
  raw: unknown,
  isAdmin: (sub: string) => boolean,
): string | null {
  if (vault.scope !== "workspace" || vault.deleted) return "join dismiss applies only to active workspace vaults";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "a join dismiss is an object";
  const keys = Object.keys(raw);
  if (keys.length !== JOIN_DISMISS_KEYS.size || !keys.every((k) => JOIN_DISMISS_KEYS.has(k))) {
    return "a join dismiss is {v: 1, ws, vault, sub, upTo, at, sig}";
  }
  const d = raw as Partial<JoinDismiss>;
  if (d.v !== 1 || d.ws !== lock.ws || d.vault !== vault.id) return "a join dismiss is for this workspace vault";
  if (typeof d.sub !== "string" || d.sub === "" || d.sub.length > 200) return "a join dismiss's sub is invalid";
  if (typeof d.upTo !== "number" || !Number.isSafeInteger(d.upTo) || d.upTo < 0) return "a join dismiss's upTo is a whole number";
  if (typeof d.at !== "number" || !Number.isSafeInteger(d.at) || d.at < 0) return "a join dismiss's at is a whole number";
  if (!sigShapeOk(d.sig)) return "a join dismiss's sig is invalid";
  let authorized = false;
  for (const dev of lock.devices.values()) {
    if (dev.kind === "app" && dev.own && dev.sign_key === d.sig.key && lock.members.has(dev.sub) && vault.members.includes(dev.sub) && isAdmin(dev.sub)) {
      authorized = true;
      break;
    }
  }
  if (!authorized && lock.extraDevices !== undefined) {
    for (const row of lock.extraDevices) {
      const dev = row.device;
      if (dev.kind === "app" && dev.own && dev.sign_key === d.sig.key && lock.members.has(dev.sub) && vault.members.includes(dev.sub) && isAdmin(dev.sub)) {
        authorized = true;
        break;
      }
    }
  }
  if (!authorized) {
    return "only a managing admin of this workspace vault may dismiss join requests";
  }
  if (!signedOk(d as JoinDismiss, TAG.joinDismiss)) return "the join dismiss's signature is invalid";
  return null;
}
export type Vault = {
  v: 1; ws: string; id: string; seq: number; owner: string; name: string; members: string[]; epoch: number;
  keys: { cert: BoxCert; wrapped: string }[]; recovery?: string; recoveryPub?: string; recoveryEpoch?: number; at: number; sig: Sig;
  /// Absent or personal: personal vault; `workspace`: shared workspace vault managed by workspace owners/admins.
  scope?: "workspace";
  /// The longest grant its items are given for, where an item's listing says none (absent: any).
  lasts?: Scope;
  /// Deleted by its owner (`vault.delete`): sealed to no one under a new epoch, its items gone; it stays deleted.
  deleted?: true;
};
export type Kind = "token" | "ssh_key" | "login" | "file" | "browser";
export type Mode = "proxy" | "ssh" | "env" | "file" | "browser";
/// How long a grant lasts: one use, an hour, or the chat until it is archived.
export type Scope = "once" | "hour" | "chat";
/// The scopes, shortest first.
export const SCOPES: Scope[] = ["once", "hour", "chat"];
/// How agents may ask for an item; `lasts`: the longest grant its owner gives (absent: as its vault says); `about`: what
/// it is and how it is used, the item's notes as agents are shown them beside its name (never a secret); `mine`: its
/// owner lets one approval be shared by the chats they start on the same station (a personal vault's item only).
export type Listing = { name: string; kind: Kind; modes: Mode[]; hosts: string[]; env?: string; lasts?: Scope; about?: string; mine?: true };
/// Whether a grant may last as long as `scope` for an item that allows `lasts` at most (none: any).
export const allows = (lasts: Scope | null | undefined, scope: Scope): boolean =>
  SCOPES.indexOf(scope) >= 0 && SCOPES.indexOf(scope) <= SCOPES.indexOf(lasts ?? "chat");
export type Item = {
  v: 1; ws: string; vault: string; id: string; version: number; epoch: number; deleted?: true; ct: string; listing?: Listing; at: number; sig: Sig;
};
/// What an item holds, sealed: `fields` by kind (token `{value}`, ssh_key `{private_key, public_key}`, login
/// `{username, password, totp?}`, file `{content (its bytes in base64), filename?}`).
export type Plain = { kind: Kind; name: string; fields: Record<string, string>; domains: string[]; notes: string };
export type CrossListing = {
  sourceWs: string;
  sourceWsName: string;
  vault: string;
  vaultName: string;
  vaultLasts?: Scope;
  item: string;
  listing: Listing;
};
export type BrowseAnswer = {
  v: 1;
  ws: string;
  request: string;
  items: CrossListing[];
  at: number;
  sig: Sig;
};
export type Request = {
  id: string; ws: string; vault: string; item: string; session: string; chat: string; mode: Mode | "browse"; reason: string;
  timeout?: Timeout;
  command?: string; hosts?: string[]; box: string; at: number;
  /// `withdrawn`: taken back by the agent that asked (secret_cancel) before anyone decided it.
  status: "pending" | "granted" | "denied" | "expired" | "withdrawn";
  /// The plain library's item's owner, or whom a secret to keep, browse, or cross-workspace request is for (their email).
  owner?: string;
  /// An agent asking to keep a secret (secret_save agent 存入): the item as it is to be listed, written
  /// under `item` into `vault` (empty: one of the person's own, made when they have none).
  save?: Save;
  /// Its fields, sealed by the station that asked to each of the person's devices set up (`saveContext`).
  sealed?: { device: string; box: string; secret: string }[];
  /// A sign-in's newer fields (its cookies as an earlier grant of it ended), sealed by the station to each of its
  /// vault's members' devices set up (`saveContext` under its id): written as the item's next version when this
  /// request is granted, and granted.
  renewal?: { id: string; sealed: { device: string; box: string; secret: string }[] };
  /// An agent asking to rename the item or change its about (secret_describe 改名和说明): as they are to be, and as
  /// they were when asked. Granted by writing the item's next version so (`vault.approve`); it grants nothing.
  describe?: { name: string; about: string; was: { name: string; about: string } };
  /// An agent asking to delete the item (secret_delete 删除): its name when asked. Granted by deleting the item
  /// (`vault.approve`); it grants nothing.
  remove?: { name: string };
  /// An agent asking to browse personal secrets from other workspaces for this chat.
  browse?: { workspace?: string; workspaces?: number; items?: number };
  /// An agent asking to use a personal secret from another workspace.
  cross?: { workspace: string; workspaceName: string; vaultName: string };
  /// The station offers sharing its grant with the owner's other chats on that station (the item's listing says
  /// `mine`, its vault personal, the chat its owner's alone): approved so with `Grant.mine`.
  mine?: true;
  /// As `mine`, its item's listing not saying `mine` yet: `approve` with `mine` shares the item first (written with
  /// `listing.mine`), then signs the grant.
  mineAsk?: true;
  /// Granted by the station reusing the grant of this request (one its owner approved with `mine`): no card.
  reused?: string;
};
/// `typed`: its secret is what the person types in on its card (nothing sealed: the app writes what was typed); with
/// `oauth`, the token they sign in to that service for on the card (vault/oauth.ts) instead.
export type Save = { kind: Kind; name: string; modes: Mode[]; hosts: string[]; env?: string; username?: string; public_key?: string; filename?: string; typed?: true; oauth?: string; about?: string; vaultName?: string; shared?: true };
export type Timeout = { kind: "idle" | "fixed"; seconds: number };
/// `mine`: shared by the chats its signer starts on the station (scope `chat`, with a timeout; Request `mine`).
export type Grant = { v: 1; ws: string; request: string; vault: string; item: string; mode: Mode; hosts: string[]; scope: Scope; exp: number; timeout?: Timeout; sourceWs?: string; mine?: true; secret: string; at: number; sig: Sig };
export type Deny = { v: 1; ws: string; request: string; at: number; sig: Sig };

export const TAG = {
  box: "stillfail-vault-box/1",
  ask: "stillfail-vault-ask/1",
  join: "stillfail-vault-join/1",
  joinDismiss: "stillfail-vault-join-dismiss/1",
  vault: "stillfail-vault/1",
  item: "stillfail-vault-item/1",
  grant: "stillfail-vault-grant/1",
  deny: "stillfail-vault-deny/1",
  browse: "stillfail-vault-browse/1",
} as const;

export const keyContext = (ws: string, vault: string, epoch: number) => `stillfail-vault-key/1\0${ws}\0${vault}\0${epoch}`;
export const itemContext = (ws: string, vault: string, id: string, version: number, epoch: number) => `stillfail-vault-item/1\0${ws}\0${vault}\0${id}\0${version}\0${epoch}`;
export const grantContext = (ws: string, request: string) => `stillfail-vault-grant/1\0${ws}\0${request}`;
/// The seal's context for a secret an agent asks to keep, sealed to one of its owner's devices.
export const saveContext = (ws: string, request: string) => `stillfail-vault-save/1\0${ws}\0${request}`;

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));

/// base64url without padding, as the formats write bytes; null when it is not.
export function fromB64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0, value = 0, o = 0;
  for (let i = 0; i < text.length; i++) {
    value = (value << 6) | alphabet.indexOf(text[i]!);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (value >> bits) & 255;
    }
  }
  return out;
}

const b64 = (text: string, what: string): Uint8Array => {
  const b = fromB64url(text);
  if (b === null) throw new CoreError("vault_invalid", `${what} is not base64url`);
  return b;
};

/// The bytes a record's signature is over: its tag, a NUL, then the sha256 (32 raw bytes) of the record without `sig`.
export function signedBytes(o: Record<string, unknown>, tag: string): Uint8Array {
  const { sig: _, ...rest } = o;
  return concat(utf8(`${tag}\0`), sha256(utf8(canonical(rest))));
}

/// Whether `o.sig` is its key's signature over `o` under `tag` (which key may sign is the caller's to check): checked once
/// on this device for those bytes (verified.ts).
export function signedOk(o: { sig: Sig } & Record<string, unknown>, tag: string): boolean {
  try {
    return sigOver(o.sig, signedBytes(o, tag));
  } catch {
    return false;
  }
}

/// The vault's rules' cryptography (rules/, MoonBit: views/vault.ts checks by them): whether `sig` is its key's over a
/// record whose canonical text without it is `text`, under `tag`.
export const rulesCrypto = {
  recordSigValid: (sig: Sig, tag: string, text: string): boolean => sigOver(sig, concat(utf8(`${tag}\0`), sha256(utf8(text)))),
};

/// Whether `sig` is its key's over `bytes`.
function sigOver(sig: Sig, bytes: Uint8Array): boolean {
  try {
    if (sig === null || typeof sig !== "object" || typeof sig.key !== "string" || typeof sig.sig !== "string") return false;
    if (sig.alg === "Ed25519" && /^ed25519:[0-9a-f]{64}$/.test(sig.key) && /^[0-9a-f]{128}$/.test(sig.sig)) return ed25519Ok(unhex(sig.sig), bytes, unhex(sig.key.slice(8)));
    if (sig.alg === MLDSA87_ALG) {
      const pub = parseMlDsa87KeyId(sig.key);
      const raw = parseMlDsa87Sig(sig.sig);
      return pub !== null && raw !== null && mldsa87Ok(raw, bytes, pub);
    }
    if (sig.alg === "ES256" && sig.key.startsWith("p256:")) {
      const point = fromB64url(sig.key.slice(5)), s = fromB64url(sig.sig);
      return point !== null && s !== null && point.length === 65 && p256Ok(s, bytes, point);
    }
    return false;
  } catch {
    return false;
  }
}

export { verifies } from "./verified.ts";

/// A record signed under `tag` by an Ed25519 key, signing the bytes it is given (the lock's `Signer`).
export function sign<T extends Record<string, unknown>>(o: T, tag: string, signer: { id: string; signBytes(bytes: Uint8Array): string }): T & { sig: Sig } {
  return { ...o, sig: { key: signer.id, alg: "Ed25519", sig: signer.signBytes(signedBytes(o, tag)) } };
}

const BOX = /^x25519:[0-9a-f]{64}$/;
export function boxBytes(pub: string): Uint8Array {
  if (!BOX.test(pub)) throw new CoreError("vault_invalid", "not an x25519 key");
  return unhex(pub.slice(7));
}

/// The public half of a box private key: 32-byte X25519 (`x25519:<hex>`) or
/// 96-byte hybrid X25519 || ML-KEM-768 seed (`x25519-mlkem768:<base64url>`).
export function boxPublic(priv: Uint8Array): string {
  if (priv.length === X25519_KEY_BYTES) {
    return `x25519:${hex(x25519.getPublicKey(priv))}`;
  }
  if (priv.length === HYBRID_BOX_PRIV_BYTES) {
    const xPub = x25519.getPublicKey(priv.subarray(0, X25519_KEY_BYTES));
    const { publicKey: kemEk, secretKey: kemSk } = ml_kem768.keygen(priv.subarray(X25519_KEY_BYTES));
    kemSk.fill(0);
    return formatHybridBoxKey(xPub, kemEk);
  }
  throw new CoreError("vault_invalid", "invalid box private key length");
}

const SEAL_INFO_TEXT = "stillfail-vault-seal/1";
const SEAL_INFO = utf8(SEAL_INFO_TEXT);
const HYBRID_SEAL_INFO = utf8(hybridSealInfo(SEAL_INFO_TEXT));
const NONCE0 = new Uint8Array(12);

/// `plain` sealed to a classical (`x25519:`) or hybrid (`x25519-mlkem768:`) box key `pub` under `context`,
/// with this ephemeral X25519 private key (32 random bytes; optional 32-byte `kemCoins` for deterministic tests).
export function sealWith(pub: string, plain: Uint8Array, context: string, eph: Uint8Array, kemCoins?: Uint8Array): string {
  const parsed = parseBoxKey(pub);
  if (!parsed) throw new CoreError("vault_invalid", "not an x25519 key");
  const ephPub = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, parsed.x25519);
  if (!shared.some((b) => b !== 0)) {
    shared.fill(0);
    throw new CoreError("vault_invalid", "invalid box key");
  }
  if (parsed.alg === "x25519") {
    const key = hkdf(sha256, shared, concat(ephPub, parsed.x25519), SEAL_INFO, 32);
    try {
      return base64url(concat(ephPub, chacha20poly1305(key, NONCE0, utf8(context)).encrypt(plain)));
    } finally {
      shared.fill(0);
      key.fill(0);
    }
  }
  if (!isValidMlKem768EkEncoding(parsed.mlkem768)) {
    shared.fill(0);
    throw new CoreError("vault_invalid", "invalid ml-kem-768 box key");
  }
  const { cipherText: kemCt, sharedSecret: kemSs } = kemCoins
    ? ml_kem768.encapsulate(parsed.mlkem768, kemCoins)
    : ml_kem768.encapsulate(parsed.mlkem768);
  const ikm = concat(kemSs, shared);
  const salt = concat(ephPub, parsed.x25519, kemCt, parsed.mlkem768);
  const key = hkdf(sha256, ikm, salt, HYBRID_SEAL_INFO, 32);
  try {
    return base64url(concat(ephPub, kemCt, chacha20poly1305(key, NONCE0, utf8(context)).encrypt(plain)));
  } finally {
    shared.fill(0);
    kemSs.fill(0);
    ikm.fill(0);
    key.fill(0);
  }
}

/// Fault-isolating variant of `sealWith` that validates `usableBoxKey(pub)` and returns null if sealing fails
/// (so a single corrupted or low-order device certificate never blocks sealing keys for other devices).
export function trySealWith(pub: string, plain: Uint8Array, context: string, eph: Uint8Array, kemCoins?: Uint8Array): string | null {
  if (!usableBoxKey(pub)) return null;
  try {
    return sealWith(pub, plain, context, eph, kemCoins);
  } catch {
    return null;
  }
}

/// What `sealWith` sealed to `priv`'s public half (32B classical or 96B hybrid) under `context`; throws when it is not.
export function openSeal(priv: Uint8Array, sealed: string, context: string): Uint8Array {
  const b = b64(sealed, "a seal");
  if (priv.length === X25519_KEY_BYTES) {
    if (b.length < CLASSICAL_SEAL_OVERHEAD) throw new CoreError("vault_invalid", "not a seal");
    const ephPub = b.subarray(0, X25519_KEY_BYTES);
    const shared = x25519.getSharedSecret(priv, ephPub);
    if (!shared.some((v) => v !== 0)) {
      shared.fill(0);
      throw new CoreError("vault_unsealed", "this key does not open it");
    }
    const key = hkdf(sha256, shared, concat(ephPub, x25519.getPublicKey(priv)), SEAL_INFO, 32);
    try {
      return chacha20poly1305(key, NONCE0, utf8(context)).decrypt(b.subarray(X25519_KEY_BYTES));
    } catch {
      throw new CoreError("vault_unsealed", "this key does not open it");
    } finally {
      shared.fill(0);
      key.fill(0);
    }
  }
  if (priv.length === HYBRID_BOX_PRIV_BYTES) {
    if (b.length < HYBRID_SEAL_OVERHEAD) throw new CoreError("vault_invalid", "not a seal");
    const ephPub = b.subarray(0, X25519_KEY_BYTES);
    const kemCt = b.subarray(X25519_KEY_BYTES, X25519_KEY_BYTES + MLKEM768_CT_BYTES);
    const ctTag = b.subarray(X25519_KEY_BYTES + MLKEM768_CT_BYTES);
    const xPriv = priv.subarray(0, X25519_KEY_BYTES);
    const kemSeed = priv.subarray(X25519_KEY_BYTES);
    const shared = x25519.getSharedSecret(xPriv, ephPub);
    if (!shared.some((v) => v !== 0)) {
      shared.fill(0);
      throw new CoreError("vault_unsealed", "this key does not open it");
    }
    let kemSk: Uint8Array | undefined;
    let kemSs: Uint8Array | undefined;
    let ikm: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    try {
      const kp = ml_kem768.keygen(kemSeed);
      kemSk = kp.secretKey;
      kemSs = ml_kem768.decapsulate(kemCt, kemSk);
      ikm = concat(kemSs, shared);
      const salt = concat(ephPub, x25519.getPublicKey(xPriv), kemCt, kp.publicKey);
      key = hkdf(sha256, ikm, salt, HYBRID_SEAL_INFO, 32);
      return chacha20poly1305(key, NONCE0, utf8(context)).decrypt(ctTag);
    } catch {
      throw new CoreError("vault_unsealed", "this key does not open it");
    } finally {
      shared.fill(0);
      kemSk?.fill(0);
      kemSs?.fill(0);
      ikm?.fill(0);
      key?.fill(0);
    }
  }
  throw new CoreError("vault_invalid", "invalid box private key length");
}

/// An item's ciphertext: a 12-byte nonce, then ChaCha20-Poly1305 under the vault key with `context` as additional data.
export function encryptWith(key: Uint8Array, plain: Uint8Array, context: string, nonce: Uint8Array): string {
  return base64url(concat(nonce, chacha20poly1305(key, nonce, utf8(context)).encrypt(plain)));
}

export function decrypt(key: Uint8Array, ct: string, context: string): Uint8Array {
  const b = b64(ct, "an item's ciphertext");
  if (b.length < 28) throw new CoreError("vault_invalid", "not an item's ciphertext");
  try {
    return chacha20poly1305(key, b.subarray(0, 12), utf8(context)).decrypt(b.subarray(12));
  } catch {
    throw new CoreError("vault_unsealed", "the vault's key does not open this item");
  }
}

/// The classical recovery key pair from the 32 bytes the recovery words hold.
export function recoveryPair(entropy: Uint8Array): { pub: string; priv: Uint8Array } {
  const priv = hkdf(sha256, entropy, new Uint8Array(0), utf8("stillfail-vault-recovery/1"), 32);
  return { pub: boxPublic(priv), priv };
}

/// The hybrid X25519 + ML-KEM-768 recovery key pair derived from the same 32-byte 24-word recovery entropy.
export function hybridRecoveryPair(entropy: Uint8Array): { pub: string; priv: Uint8Array } {
  const xPriv = hkdf(sha256, entropy, new Uint8Array(0), utf8("stillfail-vault-recovery/1"), 32);
  const kemSeed = hkdf(sha256, entropy, new Uint8Array(0), utf8("stillfail-vault-recovery-mlkem768/1"), 64);
  const priv = concat(xPriv, kemSeed);
  xPriv.fill(0);
  kemSeed.fill(0);
  return { pub: boxPublic(priv), priv };
}

export const PERSON_RECOVERY_PUB_TAG = "stillfail-person-recovery-pub/1";
export const PERSON_RECOVERY_SUCCEED_TAG = "stillfail-person-succeed/1";

/// Per-workspace recovery tag (`t`, 64-hex) stored on `person:<sub>`. Omits the literal workspace id from personal-lock
/// entries; Cloud (which already knows `(sub, ws)` membership) can still link `t` to a workspace.
export function recoveryWsTag(sub: string, ws: string): string {
  return hex(sha256(utf8(`stillfail-person-recovery-ws/1:${sub}:${ws}`)));
}

/// The Ed25519 signing key pair derived from the 24 recovery words' entropy (attests `recovery_pub` and
/// `recovery_succeeds` on `person:<sub>` for per-workspace post-replace recovery without trusting Cloud).
export function recoverySignPair(entropy: Uint8Array): { pub: string; seed: Uint8Array } {
  const seed = hkdf(sha256, entropy, new Uint8Array(0), utf8("stillfail-vault-recovery-sign/1"), 32);
  return { pub: `ed25519:${hex(ed25519.getPublicKey(seed))}`, seed };
}

/// Signs `recovery_pub` on `person:<sub>` (`seq === 0`, genesis) binding `(sub, deviceKey, pub)` to the 24-word private key.
export function signPersonRecoveryGenesis(seed: Uint8Array, sub: string, deviceKey: string, pub?: string): string {
  const rpub = pub ?? `ed25519:${hex(ed25519.getPublicKey(seed))}`;
  const digest = sha256(utf8(canonical({ v: 1, sub, device: deviceKey, pub: rpub })));
  return hex(ed25519.sign(concat(utf8("stillfail-person-recovery-genesis/1\0"), digest), seed));
}

/// Signs `recovery_pub` on `person:<sub>` (`seq >= 1`) binding `(sub, wsTag, genesis, pub)` to the 24-word private key.
export function signPersonRecoveryPub(seed: Uint8Array, sub: string, wsTag: string, genesis: string): string {
  const pub = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
  const digest = sha256(utf8(canonical({ v: 1, sub, t: wsTag, genesis, pub })));
  return hex(ed25519.sign(concat(utf8(`${PERSON_RECOVERY_PUB_TAG}\0`), digest), seed));
}

/// Signs `recovery_succeeds` on `person:<sub>` (`seq >= 1`) proving `newRoot` supersedes `prevRoot` under `(sub, wsTag)`.
export function signPersonSucceed(seed: Uint8Array, sub: string, wsTag: string, prevRoot: string, newRoot: string): string {
  const digest = sha256(utf8(canonical({ v: 1, sub, t: wsTag, root: prevRoot, genesis: newRoot })));
  return hex(ed25519.sign(concat(utf8(`${PERSON_RECOVERY_SUCCEED_TAG}\0`), digest), seed));
}

/// Deterministic replacement DEK for post-replace 24-word re-anchoring: binds both the 24-word entropy (unknown to
/// compromised old devices) and the previous epoch's DEK so concurrent recoveries on partitioned stations from the
/// same epoch derive the exact same `nextEpoch` key and never orphan items across tie-breaks.
export function recoveryNextKey(
  entropy: Uint8Array,
  oldKey: Uint8Array,
  ws: string,
  vault: string,
  nextEpoch: number,
): Uint8Array {
  return hkdf(
    sha256,
    concat(entropy, oldKey),
    new Uint8Array(0),
    utf8(`stillfail-vault-recover-key/1\0${ws}\0${vault}\0${nextEpoch}`),
    32,
  );
}

/// 32 bytes as BIP-39's 24 English words (the last carries 8 bits of their sha256).
export function toWords(entropy: Uint8Array): string {
  if (entropy.length !== 32) throw new CoreError("vault_invalid", "recovery words hold 32 bytes");
  const bits = concat(entropy, sha256(entropy).subarray(0, 1));
  const out: string[] = [];
  for (let i = 0; i < 24; i++) {
    let n = 0;
    for (let b = i * 11; b < i * 11 + 11; b++) n = (n << 1) | ((bits[b >> 3]! >> (7 - (b & 7))) & 1);
    out.push(wordlist[n]!);
  }
  return out.join(" ");
}

const WORD_BREAKS = /[,;\uFF0C\u3001\uFF1B]/g; // non-ui: matches what was typed, never shown
const WORD_COUNT = /^[0-9]{1,2}[.):\uFF0E\uFF09\uFF1A]?/; // non-ui: matches what was typed, never shown

/// The recovery words as a person may have written them down or pasted them: between any white space (a tab, a line's
/// end of either kind, an ideographic space), commas and semicolons of either width taken as that too; a count
/// before a word let go of (`1.`, `1)`, `01:`, their full-width forms, alone or joined to its word: a list copied from where it was kept; no
/// recovery word has a digit); A–Z lowered. The app counts them the same way (pion/app `recovery_words_of`).
export function wordsOf(words: string): string[] {
  return words
    .replace(WORD_BREAKS, " ")
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(WORD_COUNT, "").replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32)))
    .filter((w) => w !== "");
}

/// What typed recovery words are: the 32 bytes they hold, or why they hold none (how many there are where not 24,
/// the first that is not a recovery word, or that they do not add up: their checksum).
export type WordsRead = { entropy: Uint8Array } | { count: number } | { stranger: string } | { sum: false };

export function readWords(words: string): WordsRead {
  const list = wordsOf(words);
  if (list.length !== 24) return { count: list.length };
  const bits = new Uint8Array(33);
  for (let i = 0; i < list.length; i++) {
    const w = list[i]!;
    const n = wordlist.indexOf(w);
    if (n < 0) return { stranger: w };
    for (let b = 0; b < 11; b++) {
      const at = i * 11 + b;
      if ((n >> (10 - b)) & 1) bits[at >> 3] = bits[at >> 3]! | (1 << (7 - (at & 7)));
    }
  }
  const entropy = bits.subarray(0, 32);
  if (sha256(entropy)[0] !== bits[32]) return { sum: false };
  return { entropy: entropy.slice() };
}

/// The 32 bytes 24 recovery words hold; throws when a word is not one, or they do not add up (their checksum). What a
/// person typed is read with `readWords`, whose refusal is said in their language (views/vault.ts `recover`).
export function fromWords(words: string): Uint8Array {
  const read = readWords(words);
  if ("entropy" in read) return read.entropy;
  if ("count" in read) throw new CoreError("vault_words", "the recovery words are 24");
  if ("stranger" in read) throw new CoreError("vault_words", `“${read.stranger}” is not one of the recovery words`);
  throw new CoreError("vault_words", "the recovery words do not add up: one is wrong or out of place");
}
