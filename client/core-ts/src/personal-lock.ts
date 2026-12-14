// A person's own lock: a chain, kept by the cloud and carried to their devices, of the keys that
// person's app devices sign with. Only a device on it adds or removes one; a new device joins face to face
// (views/pair.ts). What they sign with it means more than a login does: their phone lends itself to a chat only on a
// grant signed so, which it checks itself against the lock it pinned, whatever a station or the cloud says.
//
// The key is sealed so that each use asks the person (`user: true`: biometrics or the screen lock). Web pages have none:
// their code is the cloud's.
import { ed25519 } from "@noble/curves/ed25519.js";
import { Clock, Deferred, Effect, Fiber, Schedule, Semaphore } from "effect";
// @ts-ignore: the MoonBit build's JS, untyped
import * as rules from "./rules-frozen.js";
import { CoreError, type HostError, asCoreError } from "./error.ts";
import type { Host } from "./host.ts";
import { t } from "./i18n.ts";
import { type Entry, WEB_DEVICE_SECS, canonical, entryHash, signedBytes } from "./lock.ts";
import { AGAIN_MOST, type LogRules, againOf, hashOf, keep } from "./lock-keep.ts";
import { type Kind as RigKind, type Signed as RigSigned, signedBytes as rigBytes } from "./rig-form.ts";
import type { Runner } from "./runtime.ts";
import { fromUtf8, hex, isObject, parseJson, sha256, utf8 } from "./util.ts";
import { signTofuKeyPop, tofuGenesisBaseBytes, tofuLockCode, tofuLockCodeDigest, verifyTofuGenesisBaseSig } from "./tofu.ts";
import { MLDSA87_ALG, isMlDsa87KeyId, parseMlDsa87KeyId, parseMlDsa87Sig } from "../../../shared/pq-sig.ts";
import { ed25519Ok, mldsa87Ok } from "./vault/verified.ts";
import type { Asked } from "./views/lock.ts";
import { preservesRevocations } from "../../../shared/revocations.ts";
import { type Act, CLOUD_WRITE_MS, cloudSilent, type Pending, type PendingRow, FAILED_MOST, failedRows, chunkLockEntries, isUncertainCloudTransport, pendingFields, pendingRow } from "./lock-pending.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const EMPTY_PINNED: readonly Entry[] = Object.freeze([]);

/// A lock's name in its entries (and among what a new device asks to be let into).
export const personOf = (sub: string) => `person:${sub}`;
export const isPerson = (where: string) => where.startsWith("person:");

const KEY = "personal-signer";
export const PERSONAL_KEY = KEY;
/// What a person does here (an entry they sign) waits out the cloud's "too many requests": the account's devices share
/// one budget a minute, which their reads as a lock moves can use up (as views/lock.ts `Lock` waits, by hand).
const LIMITED_TRIES = 6;
const LIMITED_WAIT = "10 seconds";
/// How many devices approved in workspaces' locks are put on the lock at one time the seed is in hand (`#addApproved`).
const APPROVED_AT_ONCE = 16;
/// The key's public half, read without asking anyone.
const KEY_ID = "personal-signer-id";
const keptAs = (sub: string) => `personal-lock-${hex(utf8(sub))}`;
/// The entries of the lock pinned a station showed that are off its chain (src/lock-keep.ts), kept beside it: the
/// chain stays where it was (`keptAs`, an array from the genesis, as a core from before reads it), and one from before
/// keeps none (it reads its chain as it did; this one reads a store without this as none aside).
const asideAs = (sub: string) => `personal-lock-aside-${hex(utf8(sub))}`;
/// Dismissible failures stored under the original key.
const pendingAs = (sub: string) => `personal-lock-pending-${hex(utf8(sub))}`;
/// Persist-before-publish record for an in-flight personal-lock genesis (`{ replace, entry }`): written before
/// `POST /v1/me/personal-lock` and cleared only on `#pin`, definitive `409 lock_exists`, or `forget()`, so lost Cloud
/// responses, transient station refusals, and app restarts replay and deliver the exact same signed root without
/// overwriting `KEY_ID` or creating orphan roots.
const genesisAs = (sub: string) => `personal-lock-genesis-${hex(utf8(sub))}`;
/// What each statement this device signed for a person's act does, as the person knows it, by its entry's hash, the
/// last STATED_KEPT of each person's (`#shown`): kept across a restart, as views/lock.ts keeps `lockAsked`, so that one
/// found lost after it is told still.
const statedAs = (sub: string) => `personal-lock-stated-${hex(utf8(sub))}`;
const STATED_KEPT = 64;
/// Write-ahead log for an atomic 24-word recovery lock replacement (`[genesis, seq1RecoverySucceeds]`): persisted
/// BEFORE Cloud CAS (carrying ZERO raw entropy or words) so a lost Cloud response or crash replays the exact same
/// target root and batch without creating orphan roots.
const recoveryWalAs = (sub: string) => `personal-lock-recovery-wal-${hex(utf8(sub))}`;
export type RecoveryWal = {
  v: 1;
  sub: string;
  ws: string;
  oldRoot: string;
  cloudReplaceTarget?: string;
  newRoot: string;
  entries: Entry[];
  retiredChain?: Entry[];
  retiredOldRoot?: string;
  stage: "prepared" | "cas_sent" | "retire_pending";
};

/// Persisted unverified foreign Cloud CAS head (`nonCasHead`, P2-1): survives offline restart so a downgraded device
/// never briefly reverts to "Unlocked" before the next Cloud sync.
const nonCasHeadAs = (sub: string) => `personal-lock-non-cas-head-${hex(utf8(sub))}`;

/// The roots (genesis hashes) of the chains this device left behind when it began the lock anew, kept beside it.
const leftAs = (sub: string) => `personal-lock-left-${hex(utf8(sub))}`;
/// The stations this device heard say they keep the lock pinned (`#seenBeside`), kept beside it with its root and when
/// each last said so (seconds, this device's clock): what decides `replaced` asks them too, whatever the cloud lists.
const keepersAs = (sub: string) => `personal-lock-keepers-${hex(utf8(sub))}`;
/// How long a station heard keeping the lock pinned still counts as one that may keep it, unheard since: as long as one
/// the cloud saw lately (views/lock.ts SEEN_SECS), so a cloud withholding it holds `replaced` back that long.
const KEEPER_SECS = 31 * 86400;
/// How old the time a keeper was last heard may grow before it is written again (it is written as it changes, not at
/// each read).
const KEEPER_WRITE_SECS = 86400;
/// How many such stations are kept: many times a person's stations. Past them none is let go for another (`#keepersNoted`).
const KEEPERS_MOST = 64;
/// Per-account pre-registration Ed25519 seed (sealed with `{ user: true }`) and its public metadata for first-time
/// personal vault TOFU. Kept strictly separate from global `KEY`/`KEY_ID` so pre-registration never touches `#myKey`
/// or `mayBeginQuietly`.
const preregSecretAs = (sub: string) => `personal-prereg-${hex(utf8(sub))}`;
const preregMetaAs = (sub: string) => `personal-prereg-meta-${hex(utf8(sub))}`;
/// Genesis hashes of TOFU candidate personal locks this device explicitly rejected (persisted without deleting the
/// pre-reg slot so a malicious station cannot DoS legitimate setup).
const rejectedTofuAs = (sub: string) => `personal-tofu-rejected-${hex(utf8(sub))}`;
/// Write-ahead log for an in-flight batch TOFU genesis + vault setup (`prepared -> publishing -> chain_taken ->
/// cert_published`), preventing duplicate roots, split-brain vault keys, or lost `exactRecipients` across crashes.
/// ALWAYS deleted once the personal vault commits (handing off to `tofuRecoveryKeepAs`) or the root is retired/forgotten.
const tofuWalAs = (sub: string) => `personal-tofu-wal-${hex(utf8(sub))}`;
/// Durable record of locally-generated recovery words waiting for explicit user save confirmation (`committed` vs
/// `unverified` delivery), completely decoupled from `tofuWalAs` (carries NO `root`/`chain`/`certs` so `beginBatch`
/// and `#heard` can NEVER resurrect a forgotten, restarted, or replaced lock).
const tofuRecoveryKeepAs = (sub: string) => `personal-tofu-rec-keep-${hex(utf8(sub))}`;
/// Sealed recovery entropy kept in secure storage (`user: true`) ONLY while an in-flight TOFU setup WAL or an
/// unconfirmed `TofuRecoveryKeep` is active; deleted atomically once confirmed or aborted.
const tofuRecoveryAs = (sub: string) => `personal-tofu-rec-${hex(utf8(sub))}`;
const tofuRecoverySlotAs = (sub: string, pub: string) => `personal-tofu-rec-${hex(utf8(sub))}-${pub.slice(-16)}`;
const REJECTED_TOFU_MAX = 32;
/// The geneses told of beside the one pinned (`elsewhere`) the person said are not theirs (这不是我的), kept apart from
/// those turned down at a first vault's setup (`rejectTofu`), so one never pushes out the other.
/// Kept as one record, written whole (`#putNotMine`): the list, the last press's batch (`NotMineBatch`) and the number of
/// the last press ever made (`seq`), so none is ever written without the others.
const notMineAs = (sub: string) => `personal-elsewhere-not-mine-${hex(utf8(sub))}`;
/// What a device on the person's own lock said of that lock's root, on a connection where it proved it knows the code
/// it showed (views/pair.ts `tryOne`, the MAC checked), kept before this device's confirmation goes (`noteJoinRoot`):
/// the device that signs this one on may do it minutes later (its person found, their phone unlocked), long after the
/// new device stopped waiting on the line. A chain of that root with this device's key on it under this device's id, and
/// with one of the devices that said it on it, is taken as it lands, from the stations or the cloud (`#joinable`): it is
/// what `recoverJoined` takes within the try, for as long as JOIN_ROOT_SECS. Only an explicit join elsewhere can replace
/// a pin. Bind that approval to the old genesis so it cannot apply to another pin.
const joinRootsAs = (sub: string) => `personal-join-roots-${hex(utf8(sub))}`;
const JOIN_ROOT_SECS = 7 * 86400;
/// How many roots said are kept (one a device that took the code, a try at a time): the newest past it.
const JOIN_ROOTS_MOST = 8;
type JoinRoot = { root: string; by: string; at: number; from?: string };
type EvidencedRoot = { kind: "prereg" | "pake" | "voucher"; chain: Entry[] };
type JoinRoots = { v: 1; key: string; device: string; roots: JoinRoot[] };
/// How many of those are kept, the oldest let go past it: many times what one read tells (CANDIDATE_ROOTS_MAX), so
/// that a station saying ever new geneses of its own wears out none dismissed within a thousand.
const NOT_MINE_MAX = 1024;
const CANDIDATE_ROOTS_MAX = 32;
const CANDIDATE_CACHE_MAX = 64;

export type PreRegMeta = {
  v: 1;
  sub: string;
  base: string;
  key: string;
  key_sig: string;
  claimed?: true;
  claimedRoot?: string;
  claimedHead?: string;
  claimedCodeDigest?: string;
  claimedChain?: Entry[];
};

export type TofuWalStage = "prepared" | "publishing" | "chain_taken" | "cert_published" | "cleanup_pending";

export type TofuWalSelected = {
  base: string;
  digest: string;
  at: number;
};

export type TofuWal = {
  v: 1;
  sub: string;
  ws: string;
  root: string;
  chain: Entry[];
  certs: Record<string, unknown>;
  selected?: TofuWalSelected[];
  chainStations: string[];
  stage: TofuWalStage;
  /// Public key of recovery entropy generated and sealed locally by THIS device for THIS WAL.
  /// Never set when borrowing an existing recovery pubkey from another device's cert.
  localRecoveryPub?: string;
  /// Secure-storage key holding the 32-byte recovery entropy (defaults to `tofuRecoveryAs(sub)`).
  recoverySlot?: string;
  plannedVaultId?: string;
  plannedVault?: unknown;
};

export type TofuRecoveryKeepStatus = "committed" | "unverified" | "cleanup_pending";

export type TofuRecoveryKeep = {
  v: 1;
  sub: string;
  ws: string;
  localRecoveryPub: string;
  status: TofuRecoveryKeepStatus;
  vaultId?: string;
  plannedVault?: unknown;
  recoverySlot: string;
};

export type TofuCandidate = {
  genesis: string;
  head: string;
  chainLength: number;
  initiatorBase: string;
  initiatorLabel: string;
  initiatorKey: string;
  initiatorSignKey: string;
  lockCode: string;
  lockCodeDigest: string;
  allStationsAnswered: boolean;
  multipleCandidates: boolean;
};
/// The form of the key a device signs workspaces' locks with (its signer, views/lock.ts `signerOf`).
const SIGN_KEY = /^ed25519:[0-9a-f]{64}$/;
const unhex = (h: string) => (/^([0-9a-f]{2})*$/.test(h) ? Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16)) : new Uint8Array());
const asKey = (id: string) => (id.startsWith("ed25519:") ? unhex(id.slice(8)) : new Uint8Array());

/// Whether `id` signed `bytes` with `sig`: by the host's own check and kept on the device (vault/verified.ts), as the
/// same chain and grants are asked of at every grant a station tells of, each view of the lock and each start, and one
/// check in Hermes takes milliseconds.
const verifies = (id: string, sig: string, bytes: Uint8Array) => {
  try {
    return ed25519Ok(unhex(sig), bytes, asKey(id));
  } catch {
    return false;
  }
};

/// `sign_key`: the key the device signs workspaces' locks with, as its entry on the chain says it (the rules' fold reads
/// only key, id and label: `signKeys` reads it of the entries).
export type Device = { key: string; id: string; label: string; sign_key?: string; sign_keys?: readonly string[] };
export type PersonSucceed = { root: string; at: number };
export type Chain = {
  readonly devices: ReadonlyMap<string, Device>;
  readonly hash: string | null;
  readonly genesis?: string;
  readonly genesisRecoveryPub?: string;
  readonly recoveryPubs?: Readonly<Record<string, string>>;
  readonly recoverySucceeds?: Readonly<Record<string, readonly PersonSucceed[]>>;
  readonly retired?: boolean;
  readonly successor?: string;
  readonly retiredBy?: "device" | "recovery";
};

/// Whether a validated personal-lock chain is terminally retired.
export function isRetiredChain(entries: readonly Entry[]): boolean {
  return entries.length > 0 && entries[entries.length - 1]?.kind === "chain.retire";
}

/// Fast-path cryptographic retirement check: avoids folding active chains on wire re-reads while still verifying any
/// candidate ending with `chain.retire` via `checkChain` so forged tails never hide active roots.
function isValidRetired(entries: readonly Entry[], sub: string): boolean {
  return isRetiredChain(entries) && checkChain(entries, sub)?.retired === true;
}

/// What the rules are given to hash and check signatures with, here and in src/lock-moved.ts.
function verifiesMlDsa87(keyId: string, sigB64: string, bytes: Uint8Array): boolean {
  const pk = parseMlDsa87KeyId(keyId);
  const sig = parseMlDsa87Sig(sigB64);
  return pk !== null && sig !== null && mldsa87Ok(sig, bytes, pk);
}

export const crypto = {
  sha256Hex: (text: string) => hex(sha256(utf8(text))),
  sigValid: (sig: J, hash: string) => {
    if (typeof sig?.key !== "string" || typeof sig?.sig !== "string") return false;
    if (sig.alg === "Ed25519") return verifies(sig.key, sig.sig, signedBytes(hash));
    if (sig.alg === MLDSA87_ALG) return verifiesMlDsa87(sig.key, sig.sig, signedBytes(hash));
    return false;
  },
  validKeyId: (id: string) => /^ed25519:[0-9a-f]{64}$/.test(id) || isMlDsa87KeyId(id),
  endpointProof: () => false,
  /// (a form a device's signer signs under a tag of its own: `tag`, a NUL, the 32 bytes of `digest`; a moved
  /// workspace's `bind`, rules/src/lock/roster.mbt `bind_tag`)
  taggedSigValid: (key: string, sig: string, tag: string, digest: string) => {
    if (!/^[0-9a-f]{64}$/.test(digest)) return false;
    const msg = concatBytes(utf8(`${tag}\0`), unhex(digest));
    return isMlDsa87KeyId(key) ? verifiesMlDsa87(key, sig, msg) : verifies(key, sig, msg);
  },
};

const concatBytes = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

/// Round three's statements of a workspace in the clear, which the rules refuse (station/src/mesh/person-chains.ts
/// STATEMENTS): refused here as there.
const STATEMENTS = new Set(["ws.member", "ws.member.remove", "ws.station", "ws.station.remove"]);

/// A person log's rules for keeping (src/lock-keep.ts), of `sub`'s log of genesis hash `root`: its chain by the rules'
/// fork choice, one vote a device (rules/src/lock/chain.mbt `person_chain`).
export function personRules(sub: string, root: string): LogRules {
  return {
    chain: (all) => {
      const out = rules.person_chain_js(all, root, crypto) as J;
      if ("error" in out) throw new Error(out.error);
      return { at: out.at, hashes: out.hashes, off: out.off };
    },
    pre: (e) => (e?.ws !== personOf(sub) ? "an entry of another lock" : STATEMENTS.has(e.kind) ? `unknown entry kind ${e.kind}` : null),
  };
}

/// What a chain says, by the rules every side goes by (rules/src/lock/person.mbt); no chain says none. Null when it does
/// not hold.
export function checkChain(entries: readonly Entry[], sub: string): Chain | null {
  if (entries.length === 0) return { devices: new Map(), hash: null };
  // (a chain kept is replaced whole, never changed in place: what it said once it says until then, the same Chain to
  // each who asks, read only)
  const was = folded.get(entries);
  if (was !== undefined && was.sub === sub) return was.chain;
  const out = rules.person_fold_js(entries, sub, crypto) as J;
  const chain: Chain | null = "error" in out
    ? null
    : {
        devices: new Map((out.devices as Device[]).map((d) => [d.key, d])),
        hash: out.head,
        genesis: out.genesis,
        ...(typeof out.genesis_recovery_pub === "string" ? { genesisRecoveryPub: out.genesis_recovery_pub } : {}),
        ...(out.recovery_pubs !== undefined ? { recoveryPubs: out.recovery_pubs as Record<string, string> } : {}),
        ...(out.recovery_succeeds !== undefined ? { recoverySucceeds: out.recovery_succeeds as Record<string, PersonSucceed[]> } : {}),
        ...(out.retired === true ? { retired: true } : {}),
        ...(typeof out.retired_by === "string" ? { retiredBy: out.retired_by as "device" | "recovery" } : {}),
        ...(typeof out.successor === "string" ? { successor: out.successor as string } : {}),
      };
  folded.set(entries, { sub, chain });
  return chain;
}
const folded = new WeakMap<readonly Entry[], { sub: string; chain: Chain | null }>();

/// What a person's device signs for a chat's grant of their phone.
export type GrantBody = { v: 1; sub: string; station: string; request: string; session: string; chat: string; scope: "hour" | "idle" | "eight" | "chat"; exp: number };
export type SignedGrant = { body: GrantBody; sig: { key: string; sig: string } };
const grantBytes = (body: unknown) => {
  const tag = utf8("stillfail-phone-grant/1\0");
  const digest = sha256(utf8(canonical(body)));
  const out = new Uint8Array(tag.length + digest.length);
  out.set(tag, 0);
  out.set(digest, tag.length);
  return out;
};

/// Until when a grant as a station says it holds (unix seconds), by what was signed for it and the lock this device
/// pinned; null when it does not: no signature, another's, a key not on the lock, or for something else than it says.
export function grantHolds(g: J, station: string, sub: string, devices: ReadonlyMap<string, Device>, now: number): number | null {
  const s = g?.signed as SignedGrant | undefined;
  const b = s?.body;
  if (b == null || typeof s?.sig?.key !== "string" || typeof s.sig.sig !== "string" || !devices.has(s.sig.key)) return null;
  if (b.v !== 1 || b.sub !== sub || b.station !== station || b.request !== g.id || b.session !== g.session || b.chat !== g.chat || b.scope !== g.scope) return null;
  if (!Number.isSafeInteger(b.exp) || b.exp <= now) return null;
  try {
    return verifies(s.sig.key, s.sig.sig, grantBytes(b)) ? b.exp : null;
  } catch {
    return null;
  }
}

/// What a person's device signs to take a chat's grant of their phone back: carried by every station of theirs it
/// reaches, so a phone ends the grant though the station holding it goes on saying it (each phone checks it alone, as
/// it checks a grant). Its own tag: a grant's signature is never one of these.
export type RevokeBody = { v: 1; sub: string; station: string; request: string; exp: number };
export type SignedRevoke = { body: RevokeBody; sig: { key: string; sig: string } };
const revokeBytes = (body: unknown) => {
  const tag = utf8("stillfail-phone-revoke/1\0");
  const digest = sha256(utf8(canonical(body)));
  const out = new Uint8Array(tag.length + digest.length);
  out.set(tag, 0);
  out.set(digest, tag.length);
  return out;
};

/// What a signed taking back says, where it holds: signed for `sub` by a device on the lock pinned here, not ended
/// (`exp`, when the grant would have ended at the latest). Null otherwise.
export function revokeHolds(s: unknown, sub: string, devices: ReadonlyMap<string, Device>, now: number): RevokeBody | null {
  const r = s as SignedRevoke | null | undefined;
  if (r === null || typeof r !== "object" || r.body === null || typeof r.body !== "object") return null;
  if (typeof r.sig?.key !== "string" || typeof r.sig.sig !== "string" || !devices.has(r.sig.key)) return null;
  const b = r.body;
  if (b.v !== 1 || b.sub !== sub || typeof b.station !== "string" || b.station.length === 0 || typeof b.request !== "string" || b.request.length === 0) return null;
  if (!Number.isSafeInteger(b.exp) || b.exp <= now) return null;
  try {
    return verifies(r.sig.key, r.sig.sig, revokeBytes(b)) ? b : null;
  } catch {
    return null;
  }
}

/// This device's standing: `none` (no lock yet: its first signature begins it), `member`, `outside` (a lock it has not
/// joined, or that removed it), `replaced` (the cloud has another than the one pinned here: all devices lost, or forged).
export type Standing = "none" | "member" | "outside" | "replaced";

/// What the device keeps of the people's own locks, its reads begun at a start before the lock is made (core.ts, beside
/// the databases' opening: each read waits its turn on the host's disk, and the vaults' pages and cards wait on these;
/// core.start `own_lock_ms`). Each is taken by the first read of its key (this device's key's id, every person's alike,
/// by each person's), and let go of by any write of it first.
/// Why this device has no device key to sign with, in the person's words: a web page keeps none (`!host.appKeys`: use
/// an app), an app whose secure storage did not give its key back (a keychain cleared, a backup restored on another
/// machine) is told that and how to be approved again, never to use an app (it is one).
export function noKeyText(host: { appKeys?: boolean }): string {
  return t(host.appKeys === true ? "core-misc.personal.keyLost" : "core-misc.personal.noKey");
}

export class EarlyReads {
  readonly #reads = new Map<string, Effect.Effect<Uint8Array | null>>();

  constructor(host: Host, runner: Runner, subs: readonly string[]) {
    const keys = subs.length === 0 ? [] : [KEY_ID, ...subs.flatMap((sub) => [keptAs(sub), asideAs(sub), leftAs(sub), pendingAs(sub), statedAs(sub), preregMetaAs(sub), rejectedTofuAs(sub), notMineAs(sub), tofuWalAs(sub), tofuRecoveryKeepAs(sub), genesisAs(sub), joinRootsAs(sub), nonCasHeadAs(sub), recoveryWalAs(sub)])];
    for (const key of keys) this.#reads.set(key, Fiber.join(runner.fork(Effect.orElseSucceed(host.storageGet(key), () => null))));
  }

  take(key: string): Effect.Effect<Uint8Array | null> | undefined {
    const read = this.#reads.get(key);
    if (key !== KEY_ID) this.#reads.delete(key);
    return read;
  }

  drop(key: string): void {
    this.#reads.delete(key);
  }
}

export type PersonalEnv = {
  host: Host;
  runner: Runner;
  /// The reads of what the device keeps begun before this lock was made, at a start.
  early?: EarlyReads;
  /// A request to the cloud as this person.
  cloud: (sub: string, method: string, path: string, body: unknown) => Effect.Effect<unknown, CoreError>;
  /// This device's base key (as a pairing dials it), and its name.
  device: () => Effect.Effect<string, CoreError>;
  /// Signs `bytes` with this device's endpoint base key (`mesh.sign`), returning lowercase 128-hex signature.
  signBase?: (bytes: Uint8Array) => Effect.Effect<string, CoreError>;
  label: () => string;
  changed: () => void;
  readChanged?: (sub: string) => void;
  /// The key this device signs workspaces' locks with (its signer), none while it has none: its entry on the chain
  /// says it, so any device of the person's that signs in a workspace can put the others in there (`signKeys`).
  signKey?: () => string | null;
  /// Whether this device is an app capable of creating a workspace lock signer and its startup signer load has settled
  /// (false on web and while `Signer.load()` is still in flight).
  signerReady?: () => boolean;
  /// That signer, made where this device has none yet (as asking to be let in somewhere makes it, views/pair.ts
  /// `lock.pair`), nobody asked: what a lock begun here says of this device (`begin`). None where it signs nothing.
  makeSignKey?: () => Effect.Effect<string | null>;
  /// A device taken off: the stations where this lock is bound told, so an older chain brought there counts for nothing.
  told?: (sub: string, chain: Entry[]) => void;
  /// The person's devices to put on their lock as it stands (`chain`), of what workspaces' locks in safe mode say
  /// (views/lock.ts `ownLockEnv`, `approvedIn`): each said there the key it would be on it with, was put in there by a
  /// device signing with one of the keys a device on the chain signs workspaces' locks with (`signers`, as the chain
  /// records them: a device id is anyone's to write), and will take the chain once on it (put in under this device, or
  /// under one whose said key signed an entry of it, `signed`). None whose id or key was `ever` on it.
  approved?: (sub: string, chain: { signers: ReadonlySet<string>; signed: ReadonlySet<string>; ever: { ids: ReadonlySet<string>; keys: ReadonlySet<string> } }) => Device[];
  /// The keys said in workspaces' locks by the devices that put this device in there, and those that put them in, up
  /// to the first, each the person's own (views/lock.ts `vouchersIn`, which says what taking them so costs): a chain one
  /// of those keys signed an entry of is its person's lock (`#putOnBy`).
  vouchers?: (sub: string) => ReadonlySet<string>;
  /// The bindings to say on `sub`'s log with the seed in hand for something else (views/lock.ts `bindsFor`): each moved
  /// workspace's statement, made after the log as it then is.
  binds?: (sub: string) => Effect.Effect<{ ws: string; make: Statements }[]>;
  /// Whether `sub`, with no lock of their own, has one begun here on an act of theirs on their own devices that needs it
  /// (views/lock.ts `beginsFor`: a member a moved workspace's chain carries bound to no log, this device an own app of
  /// theirs it names; `seedFor`).
  begins?: (sub: string) => boolean;
  /// The person's stations, where the lock is read and brought (the root AGENTS.md, The cloud is the account system):
  /// `read` the chains they keep of it (null when none this device reaches keeps any: older, offline or refusing it),
  /// `bring` the chain as it is now, how many took it (null: none could be asked; a refusal fails), `answered` whether
  /// every station of theirs that may keep it answered a read of it this run (what alone lets a lock be begun with no
  /// one asked, `beginQuietly`: a lock not known here is no lock not yet). `bring`'s `within`: a call's wait, past
  /// which, the stations not having answered for it, the way to hear them still (`later`), the cloud asked meanwhile.
  /// `carry`: after a read, the chain pinned (`chain`) brought to each station just read that lacks some of it and keeps
  /// what a device brings as another keeper's (views/lock.ts `personalStations`), forked.
  /// `bring`'s `bodies`: the bodies of the statements of workspace `ws` on the chain (src/lock-statements.ts), given only
  /// to stations of that workspace, the chain alone to the others: how many of its stations took both (none: 0, never
  /// the cloud's). `kept`: the bodies of statements signed here, kept beside that workspace's lock at once (this
  /// device keeps what it said); `bodyOf`, the body of a statement kept here, and its workspace.
  stations?: {
    /// (`join`: an answer to a read already out of a station does: a read as the stations are first reached, of no
    /// change that it has to hear)
    read: (sub: string, at?: string, join?: boolean) => Effect.Effect<Entry[][] | null>;
    /// Null uses the usual read. A list means some Hub-backed stations deferred bootstrap I/O.
    backgroundRead?: (sub: string, at?: string) => Effect.Effect<string[] | null>;
    usesHub?: (sub: string) => boolean;
    afterRead?: (sub: string, at?: string) => void;
    /// The cloud said, asked once a run for a read that left the Hub's stations unasked, that `sub` keeps no lock
    /// (`#checkCloudHint`): what a read of them all finding none would have done (`afterRead`), with no station read.
    noneSaid?: (sub: string) => void;
    /// Whether any station of `sub`'s is known yet (none as the account is known before its workspaces' rosters): the
    /// cloud is asked its word once a run only once there is a station it could stand for.
    known?: (sub: string) => boolean;
    bring: (sub: string, chain: Entry[], within?: Asked, bodies?: Stated) => Effect.Effect<number | null | { later: Effect.Effect<number | null, CoreError> }, CoreError>;
    /// Bring a freshly signed batch chain (`seq=0..N`) to the person's stations, returning the station IDs that
    /// accepted it (for targeting subsequent vault creation) and any 409 conflict refusal.
    bringBatch?: (sub: string, chain: Entry[], within?: Asked) => Effect.Effect<{ took: string[]; asked: number; refused: CoreError | null }, CoreError>;
    kept?: (ws: string, bodies: readonly unknown[]) => Effect.Effect<ReadonlySet<string> | void, CoreError> | ReadonlySet<string> | void;
    /// Removes uncommitted statement bodies after Cloud definitely rejected the statement (never on uncertain transport errors).
    unkeep?: (ws: string, hashes: ReadonlySet<string>) => void;
    bodyOf?: (e: Entry) => { ws: string; body: unknown } | null;
    /// The body a statement of this device's that lost its place is signed again with after `after` (the pinned chain), and its workspace: the same where its `prev` is still a statement before it there
    /// (the model's `reuse`), else one saying the same with its `prev` and salt anew, kept here as it is made. Null where
    /// its body is not kept here.
    restated?: (e: Entry, after: readonly Entry[]) => { ws: string; body: unknown } | null;
    answered?: (sub: string) => boolean;
    /// Whether every recent station answered during the most recent fresh read of `sub`'s personal lock.
    freshAnswered?: (sub: string) => boolean;
    /// The workspaces of `sub`'s with a station that may keep the lock that this device does not ask now (it reaches
    /// only the workspaces in view, `otherWorkspaces` off), by name: what no read of it heard.
    unasked?: (sub: string) => string[];
    /// Whether every station that may keep the lock of the workspaces this device asks answered the latest read of all.
    reachedAnswered?: (sub: string) => boolean;
    /// Per-workspace summaries (`Workspace (st1, st2)`) of recent stations in linked workspaces that did not answer the latest full read.
    unanswered?: (sub: string) => string[];
    carry?: (sub: string, chain: Entry[]) => void;
    /// The names of the person's stations, as their workspaces' views name them, for the no-stations check.
    names?: (sub: string) => string[];
    /// What each station of the person's last said of their lock this run, its own word (a read of it answered, or a
    /// refusal of this device telling the chains it keeps), by station: every address of it together; and the stations
    /// that may keep it (`required`: those of every workspace of theirs seen lately, asked now or not), beside which
    /// `#seenBeside` asks those heard keeping the lock pinned (`keepersAs`).
    /// `at`: when each station said it (seconds), what a station heard keeping the lock pinned is noted with.
    /// `listed`: the stations on the person's workspaces' lists now (what a read asks): a word of one taken off them, or
    /// of a workspace left, tells of no lock elsewhere (`#othersIn`).
    words?: (sub: string) => { required: readonly string[]; said: ReadonlyMap<string, readonly Entry[][]>; at?: ReadonlyMap<string, number>; listed?: readonly string[] };
  };
  /// A wait of ASKED_MS for a call a person waits on (views/lock.ts `asked`); none, the calls wait as long as the
  /// stations and the cloud take.
  asked?: () => Asked;
};


/// The bodies of a workspace's statements brought with the chain that commits to them.
export type Stated = { ws: string; bodies: readonly unknown[] };
/// What statements of a workspace a person's act signs (`say`), made in the turn of the chain they are signed after
/// (`after`, the chain pinned and what is pending after it): their bodies in order, each with what it does as the
/// person knows it (`act` null: one the act says too, not shown by itself); a CoreError where it is not to be signed.
/// `also`: entries of the person's own that go with them in the same ask, signed before them (a handover's web pages,
/// views/lock.ts `handOver`), no statement and no body.
export type Statements = (after: readonly Entry[]) => { bodies: unknown[]; shown: { act: Act | null; name: string; role?: string }[]; also?: { kind: "web"; body: { id: string; label: string; exp: number } }[] } | CoreError;

/// Where a chain `PersonalLock` `#heard` takes came from: `chains`, all a read of the stations kept, or a refusal told
/// (null: the cloud's); `n`, the read's number as it began (`#heardNo`); `no`, of a read of them all, its number
/// (`#readNo`).
type Heard = { readonly chains: readonly Entry[][] | null; readonly n: number; readonly no: number | null };

/// What a read made within a call's wait brings past it (`refresh`): nothing yet.
const LATE = Symbol("late");

/// What the latest read of all of a person's stations heard of their lock (`PersonalLock` `heardNone`): its number,
/// and whether every station that may keep it answered keeping none of it (`heardNone`), or those that answered did
/// (`keptNone`); whether every one that may keep it answered (`fresh`), and the roots of the chains they kept, holding
/// or not, but those this device left (`roots`).
/// `unasked`: where it was not fresh only as stations of workspaces this device does not reach now were not asked
/// (`otherWorkspaces` off, views/lock.ts `personStations`), every station asked answering: those workspaces' names;
/// `unreached`, the same where every station asked kept none (what alone held a begin back). `unansweredAll`: recent
/// stations in linked workspaces that did not answer when `!fresh`; `unanswered`, the same where no chain was kept.
/// `elsewhere`: the locks of other geneses they keep beside the one pinned here (`#othersIn`), each folded by fork
/// choice, which are only told.
export type LockRead = { readonly no: number; readonly heardNone: boolean; readonly keptNone: boolean; readonly fresh: boolean; readonly roots: readonly string[]; readonly unasked: readonly string[]; readonly unreached: readonly string[]; readonly unanswered: readonly string[]; readonly unansweredAll: readonly string[]; readonly elsewhere: readonly (readonly Entry[])[] };

const UNANSWERED_WORKSPACES_MAX = 3;

function formatUnanswered(items: readonly string[]): string {
  return items.length <= UNANSWERED_WORKSPACES_MAX
    ? items.join(", ")
    : `${items.slice(0, UNANSWERED_WORKSPACES_MAX).join(", ")} +${items.length - UNANSWERED_WORKSPACES_MAX}`;
}

/// The root of a chain a station or the cloud keeps: the hash of its first entry, or of none that is one ("": a chain
/// that is no lock of anyone's, still kept).
function rootOf(c: readonly Entry[]): string {
  try {
    return entryHash(c[0]!);
  } catch {
    return "";
  }
}

/// A press of 这不是我的 (`rejectElsewhere`): its number (`n`, the card's 撤销 says which it undoes), the roots it
/// added, and those it let go past NOT_MINE_MAX.
type NotMineBatch = { readonly n: number; readonly added: readonly string[]; readonly evicted: readonly string[] };

/// The head of a chain (its length and last entry's hash): one chain to its end, as each entry commits to those before.
const headOf = (c: readonly Entry[]) => {
  try {
    return `${c.length}:${entryHash(c[c.length - 1]!)}`;
  } catch {
    // (no entry: no lock of anyone's, never one that holds)
    return `${c.length}:?`;
  }
};

/// What an entry of a person's own lock is about, for one that lost its place (src/lock-keep.ts `againOf`): the device
/// (its key) of `device` and `device.remove`, the web page (its id) of `web` and `web.remove`; a genesis has none, and
/// is never signed again.
function subjectOf(e: Entry): string | null {
  const b = e.body as J;
  if ((e.kind === "web" || e.kind === "web.remove") && typeof b?.id === "string") return `web ${b.id}`;
  return (e.kind === "device" || e.kind === "device.remove") && typeof b?.key === "string" ? `device ${b.key}` : null;
}

const PATH = "/v1/me/personal-lock";

const HASH_HEX = /^[0-9a-f]{64}$/;

/// The roots said on a proved connection as kept (`joinRootsAs`), or null where what is kept is none or not of that shape.
function joinRootsOf(kept: Uint8Array | null): JoinRoots | null {
  const j = parseJson(kept) as J;
  if (!isObject(j) || j.v !== 1 || typeof j.key !== "string" || typeof j.device !== "string" || !Array.isArray(j.roots)) return null;
  const roots: JoinRoot[] = [];
  for (const r of j.roots as unknown[]) {
    if (!isObject(r) || typeof r.root !== "string" || !HASH_HEX.test(r.root) || typeof r.by !== "string" || typeof r.at !== "number" || !Number.isFinite(r.at)) continue;
    if ("from" in r && (typeof r.from !== "string" || !HASH_HEX.test(r.from) || r.from === r.root)) continue;
    const prior = roots.findIndex((a) => a.root === r.root && a.by === r.by && a.from === r.from);
    if (prior >= 0) roots.splice(prior, 1);
    roots.push({ root: r.root, by: r.by, at: r.at, ...(typeof r.from === "string" ? { from: r.from } : {}) });
    if (roots.length > JOIN_ROOTS_MOST) roots.shift();
  }
  return roots.length === 0 ? null : { v: 1, key: j.key, device: j.device, roots };
}

export class PersonalLock {
  readonly #env: PersonalEnv;
  /// The chain pinned here, each person's; what the cloud has where this is not it.
  readonly #pinned = new Map<string, Entry[]>();
  /// The entries of the lock pinned a station showed that are off it (`asideAs`): the chain pinned is the rules'
  /// choice among them and it.
  readonly #aside = new Map<string, Entry[]>();
  readonly #seen = new Map<string, Entry[]>();
  /// The people whose genesis here the cloud refused while nothing the stations or the cloud keep of theirs holds, or
  /// the cloud then said none or did not answer (`#surfaceCloudLock`): `outside` with nobody to ask, so the page offers
  /// to ask, then 我的其它设备都不在了 (`restart`), never 开启 again into the same refusal. Gone once a chain of theirs is
  /// seen or pinned.
  readonly #unheldOf = new Set<string>();
  readonly #loaded = new Set<string>();
  readonly #loads = new Map<string, Deferred.Deferred<void>>();
  /// The roots of the chains this device left behind as it began anew, each person's: the stations may keep one still
  /// (they refused this device then, so the new chain reached only the cloud), and it is no lock begun elsewhere.
  readonly #left = new Map<string, Set<string>>();
  /// The stations heard keeping the lock pinned, each person's (`keepersAs`): its root, and when each last said so.
  readonly #keepers = new Map<string, { root: string; at: Record<string, number>; over?: number }>();
  #myKey: string | null = null;
  /// This device's turn to sign each person's lock (`#append`): one entry at a time, each after the chain pinned as it
  /// begins.
  readonly #turns = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>();
  // A read can already hold the signing turn (beginBatch). Never wait for it again to check a pairing.
  readonly #joinTurns = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>();
  /// This device's entries that lost their place and were signed again or let be, by hash: once each (`#lost`,
  /// `#signAgain`).
  readonly #handled = new Set<string>();
  /// Of an entry signed again, how many signings it is from the one first signed (AGAIN_MOST at most).
  readonly #tries = new Map<string, number>();
  /// Of an entry signed again, the one it was signed again for, by hash: what act each of this device's is (`#actsOf`).
  readonly #again = new Map<string, string>();
  /// What each statement this device signed this run does as the person knows it (`say`'s `shown`), by its entry's
  /// hash: one that lost its place is told by it.
  readonly #shown = new Map<string, { act: Act | null; name: string; role?: string }>();
  /// Of `#shown`, each person's as kept (`statedAs`), oldest first.
  readonly #stated = new Map<string, [string, { act: Act | null; name: string; role?: string }][]>();
  /// The rows of statements that lost their place, not signed again yet, the person read (`dismissPending`).
  readonly #dismissed = new Set<string>();
  /// Dismissible failures kept separately from the pinned chain.
  readonly #pending = new Map<string, Pending[]>();
  /// Of each person's lock, what `#heard` brought the stations last and they took (`#bringPinned`): the head pinned and
  /// what the read that it answered showed.
  readonly #brought = new Map<string, string>();
  /// People whose pinned chain is currently being brought to the stations (`#bringPinned`): prevents a station's
  /// refusal of that POST from triggering recursive concurrent POSTs.
  readonly #bringing = new Set<string>();
  /// Per-account pre-registration metadata (unclaimed until `acceptTofu` succeeds; never touches `#myKey`).
  readonly #prereg = new Map<string, PreRegMeta>();
  readonly #preregLocks = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>();
  /// Rejected TOFU candidate genesis hashes per account.
  readonly #rejectedTofu = new Map<string, Set<string>>();
  /// Of each person, the geneses told of the person said are not theirs (`rejectElsewhere`, `notMineAs`).
  readonly #notMine = new Map<string, Set<string>>();
  /// Of each person, the last press of 这不是我的 (`NotMineBatch`): what its undo takes back. Kept with the list (`notMineAs`).
  readonly #notMineLast = new Map<string, NotMineBatch>();
  /// Of each person, one change of the list at a time (a press, an undo), each written whole before the next.
  readonly #notMineTurns = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>();
  /// Of each person, the number of the last press of 这不是我的 ever made here, undone or not: one never given twice,
  /// so an old card's 撤销 never matches a later press (`undoElsewhere`). Kept in the same record.
  readonly #notMineSeq = new Map<string, number>();
  /// Active in-flight TOFU batch-setup WAL per account (never holds committed or retired roots).
  readonly #tofuWal = new Map<string, TofuWal>();
  /// Unconfirmed local recovery-word keep records per account, decoupled from lock roots & WALs.
  readonly #tofuRecoveryKeeps = new Map<string, TofuRecoveryKeep[]>();
  /// Per-account mutex serializing all `TofuWal` / `TofuRecoveryKeep` state transitions (append, promote, confirm,
  /// retire, clear) so concurrent workspace setups and recovery confirmations can never clobber each other.
  readonly #recoveryLocks = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>();
  /// Valid chains heard before `#best` collapses them (only populated when no chain is pinned yet).
  readonly #candidates = new Map<string, Entry[][]>();
  /// Bounded memoized candidate parse results keyed by `sub|genesis|head|slotKey|slotBase`.
  readonly #candidateCache = new Map<string, (Omit<TofuCandidate, "allStationsAnswered" | "multipleCandidates"> & { chain: Entry[] }) | null>();
  /// Whether all recent stations answered during the latest fresh read for `sub`.
  readonly #freshAnswered = new Map<string, boolean>();
  /// Of each person, what the latest read of all their stations heard (`heardNone`), put in place by that read alone,
  /// and the number of the last such read begun.
  readonly #lastRead = new Map<string, LockRead>();
  readonly #readNo = new Map<string, number>();
  /// Of each person, each other genesis `#othersIn` last folded: the heads of the chains it was folded of (`key`) and
  /// what came of them, so that the same chains read again call no rules (test/lock-topic-work.test.ts).
  readonly #othersFolded = new Map<string, Map<string, { key: string; chain: Entry[] | null }>>();
  /// Of each person, every read of their lock (of all their stations, of one, a refusal told) numbered as it begins,
  /// and the number of the read or act after which `#seen` was last put: a read begun before it puts nothing there
  /// (`#putSeen`), so one that lands late, or yields while a newer one lands, never undoes what the newer said.
  readonly #heardNo = new Map<string, number>();
  readonly #seenBy = new Map<string, number>();
  /// Of each person, the root a genesis this device signs now goes in place of (null: none pinned), from its turn
  /// until it is pinned or failed (`#beginHere`): reads meanwhile decide nothing (`#heard`), it decides.
  readonly #beginning = new Map<string, string | null>();
  /// The root of the chain seen (one this device was outside of) as a genesis of its landed, by person: `#landed` clears
  /// `#seen` as it pins, and a `restart` (`#beginWith`) leaves it too.
  readonly #seenAsLanded = new Map<string, Set<string>>();
  /// Of each person, a genesis of this device's not known taken nor refused (`#beginHere`): the number of the read of
  /// them all begun last as it failed.
  readonly #doubted = new Map<string, number>();
  /// Of each person, an in-flight genesis persisted to `genesisAs(sub)` BEFORE `POST /v1/me/personal-lock`: reused
  /// verbatim on retry after a lost Cloud response, transient station refusal, or app restart so the exact same signed
  /// root completes delivery without overwriting `KEY_ID` or creating an orphan root. Cleared only on `#pin`, definitive
  /// `409 lock_exists`, or `forget()`.
  readonly #cloudGenesis = new Map<string, { replace: string | null; entry: Entry }>();
  /// Of each person, a verified chain surfaced from Cloud on `409 lock_exists` (`#surfaceCloudLock`): preserved across
  /// empty station `refresh()` calls (e.g. `adb.personalJoin` before pairing dials the approver) so an out-of-date
  /// station returning `[]` cannot wipe the approver list back to `none / []`. Cleared on `#pin`, `forget`, or non-empty
  /// station read.
  readonly #cloudSeen = new Map<string, Entry[]>();
  /// Per-account coalescing state for `/v1/events` `personal_lock` push syncs (`cloudNotified`).
  readonly #cloudPulling = new Map<string, { again: boolean }>();
  /// Whether Cloud advertised `"person-retire"` in `GET /v1/me/personal-lock` `serves` for each account (Phase 2 gate).
  readonly #cloudRetireServed = new Map<string, boolean>();
  /// Deterministic non-CAS-head downgrade state (Opus P0-1 / Astra #5): when Cloud's verified active CAS head differs
  /// from this device's pinned root with NO verified `recovery_succeeds` or `chain.retire { by: "recovery" }`, we NEVER
  /// auto-forget the pinned root (keeping existing local vaults read-only) and instead mark `nonCasHead` so the Vault
  /// UI deterministically shows Locked with a passive account-security notice.
  readonly #nonCasHead = new Map<string, { cloudRoot: string; verifiedSuccession: boolean }>();
  /// In-memory mirror of persisted `recoveryWalAs(sub)` for crash-safe atomic `[genesis, recovery_succeeds]` CAS.
  readonly #recoveryWal = new Map<string, RecoveryWal>();
  /// Guards single-flight background draining of `stage: "retire_pending"` WAL entries per `sub`.
  readonly #drainingRetire = new Set<string>();
  /// The roots said on a connection proved by a code, by account (`joinRootsAs`, `noteJoinRoot`).
  readonly #joinRoots = new Map<string, JoinRoots>();
  /// This device's key made and handed out one at a time (`#madeKey`): the key is one for all accounts here.
  readonly #keying = Semaphore.makeUnsafe(1);
  /// The key `beginQuietly` made, while nothing else took it up (`#madeKey` gave it out again): only such a key is
  /// forgotten where its lock was not begun.
  #keyFresh: string | null = null;
  /// In-memory copy of the seed `beginQuietly` just generated, kept ONLY while `#keyFresh` is active so a same-process
  /// retry of `beginQuietly` after a transient Cloud/station error can still run `#addApproved` without prompting.
  /// Always zeroed and cleared as soon as `#keyFresh` ends, `beginQuietly` finishes, or the key is forgotten.
  #freshSeed: { key: string; seed: Uint8Array } | null = null;

  constructor(env: PersonalEnv) {
    this.#env = env;
  }

  /// Whether what the device keeps of `sub`'s lock (the chain pinned, this device's key) has been read this run
  /// (`refresh`, in a fork of its own at start): till then `standing` says none, not what is kept.
  loaded(sub: string): boolean {
    return this.#loaded.has(sub);
  }

  /// Done once `loaded(sub)`: what a press waits on rather than go by a lock that names none of the person's devices
  /// yet (no network waited on: `refresh` reads the device first, each read falling back to none).
  whenLoaded(sub: string): Effect.Effect<void> {
    if (this.#loaded.has(sub)) return Effect.void;
    let d = this.#loads.get(sub);
    if (d === undefined) {
      d = Deferred.makeUnsafe<void>();
      this.#loads.set(sub, d);
    }
    return Deferred.await(d);
  }

  /// The chain pinned here as read so far, its entries from the genesis (read only).
  pinnedOf(sub: string): readonly Entry[] {
    return this.#pinned.get(sub) ?? EMPTY_PINNED;
  }

  /// Last verified chain seen from stations or Cloud for `sub` (read only, used by recovery unlock parity with Pion).
  seenOf(sub: string): readonly Entry[] {
    return this.#seen.get(sub) ?? EMPTY_PINNED;
  }

  /// Last verified Cloud chain seen for `sub` (read only, used by recovery unlock parity with Pion).
  cloudSeenOf(sub: string): readonly Entry[] {
    return this.#cloudSeen.get(sub) ?? EMPTY_PINNED;
  }

  /// Whether Cloud advertised `"person-retire"` in `serves` for `sub` (Phase 2 rolling floor gate).
  personRetireServed(sub: string): boolean {
    return this.#cloudRetireServed.get(sub) === true;
  }

  /// Deterministic non-CAS-head downgrade state (Opus P0-1 / Astra #5): non-null when Cloud's verified active CAS head
  /// differs from this device's pinned root with no verified recovery succession or `chain.retire { by: "recovery" }`.
  nonCasHead(sub: string): { cloudRoot: string; verifiedSuccession: boolean } | null {
    const pinned = this.#pinned.get(sub);
    if (!pinned || pinned.length === 0) return null;
    const info = this.#nonCasHead.get(sub);
    if (info === undefined || info.cloudRoot === rootOf(pinned)) return null;
    return info;
  }

  /// Active devices on the foreign Cloud CAS head when downgraded via `nonCasHead`, for `adb.personalJoin` (`laterHello`).
  nonCasHeadApprovers(sub: string): Device[] {
    const info = this.nonCasHead(sub);
    if (!info) return [];
    const seen = this.#cloudSeen.get(sub);
    if (!seen || seen.length === 0 || rootOf(seen) !== info.cloudRoot) return [];
    const ch = checkChain(seen, sub);
    if (ch === null || ch.retired === true) return [];
    const myKey = this.#keyOf(sub);
    return [...ch.devices.values()].filter((d) => d.key !== myKey);
  }

  /// Ensures `nonCasHeadApprovers(sub)` is populated even after a cold restart where `#cloudSeen` is empty:
  /// fetches `GET /v1/me/personal-lock` via `#syncFromCloud(sub)` before returning the foreign Cloud head's devices.
  refreshNonCasHeadApprovers(sub: string): Effect.Effect<Device[]> {
    return Effect.gen({ self: this }, function* () {
      if (this.nonCasHead(sub) === null) return [];
      const cached = this.nonCasHeadApprovers(sub);
      if (cached.length > 0) return cached;
      yield* Effect.ignore(this.#syncFromCloud(sub), { log: "Unhandled", message: "personal lock refresh nonCasHead approvers" });
      return this.nonCasHeadApprovers(sub);
    });
  }

  /// Drains a persisted `stage: "retire_pending"` Recovery WAL by retrying the pre-signed Phase 2
  /// `chain.retire { by: "recovery", successor }` POST to Cloud (`root: oldRoot, reconcile: true`) and stations.
  #drainPendingRetire(sub: string): Effect.Effect<void> {
    if (this.#drainingRetire.has(sub)) return Effect.void;
    const wal = this.#recoveryWal.get(sub);
    if (!wal || wal.stage !== "retire_pending" || !Array.isArray(wal.retiredChain) || wal.retiredChain.length === 0) {
      return Effect.void;
    }
    this.#drainingRetire.add(sub);
    const retiredChain = wal.retiredChain;
    const retRoot = wal.retiredOldRoot ?? entryHash(retiredChain[0]!);
    return Effect.ensuring(
      Effect.gen({ self: this }, function* () {
        const res = yield* Effect.result(
          Effect.flatMap(
            Effect.timeoutOption(
              this.#env.cloud(sub, "POST", PATH, { entries: retiredChain, cas: true, root: retRoot, reconcile: true }),
              CLOUD_WRITE_MS,
            ),
            (o) => (o._tag === "Some" ? Effect.succeed(o.value) : Effect.fail(cloudSilent())),
          ),
        );
        this.#env.stations?.carry?.(sub, retiredChain);
        if (res._tag === "Success" || res.failure.code === "lock_refused") {
          const cur = this.#recoveryWal.get(sub);
          if (cur?.stage === "retire_pending" && cur.newRoot === wal.newRoot) {
            this.#recoveryWal.delete(sub);
            yield* Effect.ignore(this.#write(recoveryWalAs(sub), null));
          }
        }
      }),
      Effect.sync(() => void this.#drainingRetire.delete(sub)),
    );
  }

  #setNonCasHead(sub: string, info: { cloudRoot: string; verifiedSuccession: boolean }): boolean {
    const prev = this.#nonCasHead.get(sub);
    if (prev?.cloudRoot === info.cloudRoot && prev.verifiedSuccession === info.verifiedSuccession) return false;
    this.#nonCasHead.set(sub, info);
    this.#env.runner.fork(Effect.ignore(this.#write(nonCasHeadAs(sub), utf8(JSON.stringify(info)))));
    return true;
  }

  #clearNonCasHead(sub: string): boolean {
    const had = this.#nonCasHead.delete(sub);
    if (had) this.#env.runner.fork(Effect.ignore(this.#write(nonCasHeadAs(sub), null)));
    return had;
  }

  #noteCloudServes(sub: string, got: { serves?: unknown } | null | undefined): void {
    if (Array.isArray(got?.serves) && got.serves.includes("person-retire")) {
      this.#cloudRetireServed.set(sub, true);
    }
  }

  #hasVerifiedSuccession(
    pinnedChain: Chain | null,
    pinnedRoot: string,
    cloudChain: Chain | null,
    cloudRoot: string,
    archivedOldChain: Chain | null,
  ): boolean {
    if (archivedOldChain?.retired === true && archivedOldChain.retiredBy === "recovery" && archivedOldChain.successor === cloudRoot) {
      return true;
    }
    if (pinnedChain?.recoveryPubs && cloudChain?.recoveryPubs && cloudChain?.recoverySucceeds) {
      for (const [wsTag, pub] of Object.entries(pinnedChain.recoveryPubs)) {
        if (cloudChain.recoveryPubs[wsTag] === pub && (cloudChain.recoverySucceeds[wsTag] ?? []).some((s) => s.root === pinnedRoot)) {
          return true;
        }
      }
    }
    return false;
  }

  /// The chain pinned here as read so far, what it says.
  chain(sub: string): Chain | null {
    return checkChain(this.#pinned.get(sub) ?? [], sub);
  }

  /// Read from the device once, then from the person's stations (the cloud only when none of them keeps it: older,
  /// offline, or refusing this device): what extends the pinned one is taken, anything else only noted.
  /// `at`: a station just reached (its address): read of that one alone. `within`: a call a person waits on, which
  /// waits on each read only within it where a chain is pinned here; past it, that chain is what the call goes by, and
  /// the read goes on behind and is taken as it lands (2026-11-12: with the person's one station asleep, opening their
  /// lock, joining it, 允许 on a phone's request and a rig's calls waited 15 to 30 s; with the cloud's reads unanswered
  /// too, none answered). With none pinned the read is waited for whole: no lock known here is not no lock, and the
  /// callers begin one where they find none.
  /// What it heard of them all, where it read them all (`heardNone`'s `read`): null for a read of one station, or one
  /// past `within`.
  /// `join`: a read as the stations are first reached (an account known, a link opened), which an answer to a read
  /// already out does; never a read of what changed (a `person` event) or one a call decides on.
  refresh(sub: string, at?: string, within?: Asked, join = false, corroborate = false): Effect.Effect<LockRead | null, CoreError> {
    const env = this.#env;
    return Effect.gen({ self: this }, function* () {
      if (!this.#loaded.has(sub)) {
        // (read together, not one after another: at a start each waits its turn on the host's disk behind whatever else is
        // read or written then, and the vaults' pages and cards wait on all of them; core.start `own_lock_ms`)
        const read = (key: string) => this.#read(key);
        const [kept, asideKept, left, pendingKept, statedKept, id, preregKept, rejectedKept, walKept, recKeepKept, notMineKept, genesisKept, joinRootsKept, nonCasKept, recWalKept] = yield* Effect.all(
          [read(keptAs(sub)), read(asideAs(sub)), this.#leftKept(sub), read(pendingAs(sub)), read(statedAs(sub)), read(KEY_ID), read(preregMetaAs(sub)), read(rejectedTofuAs(sub)), read(tofuWalAs(sub)), read(tofuRecoveryKeepAs(sub)), read(notMineAs(sub)), read(genesisAs(sub)), read(joinRootsAs(sub)), read(nonCasHeadAs(sub)), read(recoveryWalAs(sub))],
          { concurrency: "unbounded" },
        );
        // (another refresh of this person read and took them meanwhile, and may have taken newer since: what was read here
        // is older, not put back over it)
        if (!this.#loaded.has(sub)) {
          const said = kept === null ? null : (parseJson(kept) as Entry[] | null);
          if (Array.isArray(said) && checkChain(said, sub) !== null) {
            this.#pinned.set(sub, said);
            const aside = parseJson(asideKept) as unknown;
            // (one on the chain now, written before the chain was, is not aside)
            const on = new Set(said.map(hashOf));
            if (Array.isArray(aside)) this.#aside.set(sub, (aside as Entry[]).filter((e) => typeof e === "object" && e !== null && !on.has(hashOf(e))));
            const nc = parseJson(nonCasKept) as J;
            if (isObject(nc) && typeof nc.cloudRoot === "string" && /^[0-9a-f]{64}$/.test(nc.cloudRoot) && nc.cloudRoot !== rootOf(said)) {
              this.#nonCasHead.set(sub, { cloudRoot: nc.cloudRoot, verifiedSuccession: nc.verifiedSuccession === true });
            }
          }
          this.#left.set(sub, left);
          const pending = parseJson(pendingKept) as unknown;
          const failures = failedRows(pending);
          if (Array.isArray(pending) && pending.some((x) => x?.state === "waiting")) this.#putPending(sub, failures);
          else this.#pending.set(sub, failures);
          const stated = parseJson(statedKept) as unknown;
          if (Array.isArray(stated)) {
            const kept: [string, { act: Act | null; name: string; role?: string }][] = (stated as unknown[]).flatMap((x) => (Array.isArray(x) && typeof x[0] === "string" && typeof x[1]?.name === "string" ? [[x[0], x[1]] as [string, { act: Act | null; name: string; role?: string }]] : []));
            this.#stated.set(sub, kept.slice(-STATED_KEPT));
            for (const [h, as] of kept) if (!this.#shown.has(h)) this.#shown.set(h, as);
          }
          const pm = parseJson(preregKept) as J;
          if (pm && typeof pm === "object" && pm.v === 1 && pm.sub === sub && typeof pm.base === "string" && typeof pm.key === "string" && typeof pm.key_sig === "string") {
            const loadedPinned = this.#pinned.get(sub) ?? [];
            const onPinned = loadedPinned.length > 0 && checkChain(loadedPinned, sub)?.devices.has(pm.key) === true;
            let boundRoot = typeof pm.claimedRoot === "string" ? pm.claimedRoot : undefined;
            let boundHead = typeof pm.claimedHead === "string" ? pm.claimedHead : undefined;
            let boundDigest = typeof pm.claimedCodeDigest === "string" ? pm.claimedCodeDigest : undefined;
            if (onPinned && (boundRoot === undefined || boundDigest === undefined)) {
              const g0 = loadedPinned[0]!;
              const dev0 = g0.kind === "genesis" ? (g0.body as J)?.device : null;
              boundRoot = entryHash(g0);
              boundHead = entryHash(loadedPinned[loadedPinned.length - 1]!);
              if (typeof dev0?.id === "string" && typeof dev0?.key === "string" && typeof dev0?.sign_key === "string") {
                boundDigest = tofuLockCodeDigest({ sub, root: boundRoot, base: dev0.id, key: dev0.key, sign_key: dev0.sign_key });
              }
            }
            const loadedClaimedChain =
              Array.isArray(pm.claimedChain) && pm.claimedChain.length >= 2 && checkChain(pm.claimedChain as Entry[], sub) !== null && entryHash((pm.claimedChain as Entry[])[0]!) === boundRoot
                ? (pm.claimedChain as Entry[])
                : onPinned && loadedPinned.length >= 2
                  ? loadedPinned
                  : undefined;
            const meta: PreRegMeta = {
              v: 1,
              sub,
              base: pm.base,
              key: pm.key,
              key_sig: pm.key_sig,
              ...(pm.claimed === true || onPinned ? { claimed: true as const } : {}),
              ...(boundRoot !== undefined ? { claimedRoot: boundRoot } : {}),
              ...(boundHead !== undefined ? { claimedHead: boundHead } : {}),
              ...(boundDigest !== undefined ? { claimedCodeDigest: boundDigest } : {}),
              ...(loadedClaimedChain !== undefined ? { claimedChain: loadedClaimedChain } : {}),
            };
            this.#prereg.set(sub, meta);
            if (onPinned && (pm.claimed !== true || pm.claimedRoot !== boundRoot)) {
              this.#env.runner.fork(Effect.ignore(this.#write(preregMetaAs(sub), utf8(JSON.stringify(meta)))));
            }
          }
          const rej = parseJson(rejectedKept) as unknown;
          if (Array.isArray(rej)) {
            const keptRej = rej.filter((r): r is string => typeof r === "string").slice(-REJECTED_TOFU_MAX);
            this.#rejectedTofu.set(sub, new Set(keptRej));
          }
          const notMine = parseJson(notMineKept) as unknown;
          const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((r): r is string => typeof r === "string") : []);
          if (isObject(notMine)) {
            this.#notMine.set(sub, new Set(strings(notMine.roots).slice(-NOT_MINE_MAX)));
            const last = notMine.last as J;
            if (isObject(last) && typeof last.n === "number") this.#notMineLast.set(sub, { n: last.n, added: strings(last.added).slice(0, CANDIDATE_ROOTS_MAX), evicted: strings(last.evicted).slice(0, CANDIDATE_ROOTS_MAX) });
            if (typeof notMine.seq === "number") this.#notMineSeq.set(sub, notMine.seq);
          }
          const recKeepRaw = parseJson(recKeepKept) as unknown;
          const loadedKeeps: TofuRecoveryKeep[] = (Array.isArray(recKeepRaw) ? recKeepRaw : recKeepRaw ? [recKeepRaw] : [])
            .filter(
              (k): k is TofuRecoveryKeep =>
                Boolean(k)
                && typeof k === "object"
                && (k as J).v === 1
                && (k as J).sub === sub
                && typeof (k as J).ws === "string"
                && typeof (k as J).localRecoveryPub === "string"
                && ((k as J).status === "committed" || (k as J).status === "unverified" || (k as J).status === "cleanup_pending"),
            )
            .map((k) => ({
              ...k,
              recoverySlot: typeof k.recoverySlot === "string" && k.recoverySlot !== "" ? k.recoverySlot : tofuRecoveryAs(sub),
            }));
          if (loadedKeeps.length > 0) {
            this.#tofuRecoveryKeeps.set(sub, loadedKeeps);
            if (loadedKeeps.some((k) => k.status === "cleanup_pending")) {
              this.#env.runner.fork(this.clearTofuRecovery(sub));
            }
          }
          const wal = parseJson(walKept) as J;
          if (wal && typeof wal === "object" && wal.v === 1 && wal.sub === sub && typeof wal.ws === "string" && typeof wal.root === "string" && Array.isArray(wal.chain) && typeof wal.stage === "string") {
            const loadedPinned = this.#pinned.get(sub) ?? [];
            const rawStage = wal.stage as string;
            if (rawStage === "vault_committed" || rawStage === "vault_made") {
              // Legacy committed WAL migration: move recovery keep into decoupled `tofuRecoveryKeepAs` and delete WAL.
              if (typeof wal.localRecoveryPub === "string") {
                const slot = typeof wal.recoverySlot === "string" && wal.recoverySlot !== "" ? wal.recoverySlot : tofuRecoveryAs(sub);
                const migrated: TofuRecoveryKeep = {
                  v: 1,
                  sub,
                  ws: wal.ws,
                  localRecoveryPub: wal.localRecoveryPub,
                  status: "committed",
                  ...(typeof wal.madeVaultId === "string" ? { vaultId: wal.madeVaultId } : typeof wal.plannedVaultId === "string" ? { vaultId: wal.plannedVaultId } : {}),
                  recoverySlot: slot,
                };
                const existing = this.#tofuRecoveryKeeps.get(sub) ?? [];
                if (!existing.some((k) => k.localRecoveryPub === migrated.localRecoveryPub)) {
                  const nextKeeps = [...existing, migrated];
                  this.#tofuRecoveryKeeps.set(sub, nextKeeps);
                  this.#env.runner.fork(Effect.ignore(this.#write(tofuRecoveryKeepAs(sub), utf8(JSON.stringify(nextKeeps)))));
                }
              }
              this.#env.runner.fork(Effect.ignore(this.#write(tofuWalAs(sub), null)));
            } else {
              const stage: TofuWalStage = rawStage === "signed" ? "publishing" : (rawStage as TofuWalStage);
              const alreadyMigrated =
                typeof wal.localRecoveryPub === "string"
                && loadedKeeps.some((k) => k.localRecoveryPub === wal.localRecoveryPub);
              const normalized: TofuWal = {
                ...(wal as TofuWal),
                stage: alreadyMigrated ? "cleanup_pending" : stage,
                ...(typeof wal.localRecoveryPub === "string" ? { localRecoveryPub: wal.localRecoveryPub } : {}),
                ...(typeof wal.recoverySlot === "string" ? { recoverySlot: wal.recoverySlot } : {}),
              };
              this.#tofuWal.set(sub, normalized);
              if (normalized.stage === "cleanup_pending") {
                this.#env.runner.fork(this.clearTofuWal(sub));
              } else if (loadedPinned.length > 0 && entryHash(loadedPinned[0]!) !== wal.root) {
                // Root changed since WAL was written: retire WAL (preserving any unverified plannedVault recovery keep).
                this.#env.runner.fork(this.retireTofuWal(sub));
              }
            }
          }
          if (id !== null) this.#myKey = fromUtf8(id);
          const pinnedRoot = this.#pinned.get(sub)?.[0] ? entryHash(this.#pinned.get(sub)![0]!) : null;
          const pendingGen = parseJson(genesisKept) as J;
          if (
            isObject(pendingGen)
            && isObject(pendingGen.entry)
            && (pendingGen.replace === null || typeof pendingGen.replace === "string")
            && (pendingGen.entry as Entry).seq === 0
            && (pendingGen.entry as Entry).kind === "genesis"
            && checkChain([pendingGen.entry as Entry], sub) !== null
          ) {
            const pendingReplace = pendingGen.replace as string | null;
            if (pinnedRoot === null || (pendingReplace !== null && pinnedRoot === pendingReplace)) {
              this.#cloudGenesis.set(sub, { replace: pendingReplace, entry: pendingGen.entry as Entry });
            } else {
              this.#env.runner.fork(Effect.ignore(this.#write(genesisAs(sub), null)));
            }
          } else if (genesisKept !== null && pinnedRoot !== null) {
            this.#env.runner.fork(Effect.ignore(this.#write(genesisAs(sub), null)));
          }
          const joinSaid = joinRootsOf(joinRootsKept);
          if (joinSaid !== null) {
            const roots = joinSaid.roots.filter((r) => (r.from ?? null) === pinnedRoot && r.root !== pinnedRoot);
            if (roots.length > 0) this.#joinRoots.set(sub, { ...joinSaid, roots });
          }
          const rwal = parseJson(recWalKept) as J;
          if (
            isObject(rwal)
            && rwal.v === 1
            && rwal.sub === sub
            && typeof rwal.ws === "string"
            && typeof rwal.oldRoot === "string"
            && typeof rwal.newRoot === "string"
            && Array.isArray(rwal.entries)
            && (rwal.stage === "prepared" || rwal.stage === "cas_sent" || rwal.stage === "retire_pending")
          ) {
            const loadedRecWal = rwal as unknown as RecoveryWal;
            this.#recoveryWal.set(sub, loadedRecWal);
            if (loadedRecWal.stage === "retire_pending" && Array.isArray(loadedRecWal.retiredChain) && loadedRecWal.retiredChain.length > 0) {
              this.#env.runner.fork(this.#drainPendingRetire(sub));
            }
          }
          this.#loaded.add(sub);
          if (joinRootsKept !== null && JSON.stringify(parseJson(joinRootsKept)) !== JSON.stringify(this.#joinRoots.get(sub))) {
            yield* this.#writeJoinRoots(sub);
          }
          const waiting = this.#loads.get(sub);
          if (waiting !== undefined) {
            this.#loads.delete(sub);
            Deferred.doneUnsafe(waiting, Effect.void);
          }
          env.changed();
        }
      }
      if (join && env.stations?.backgroundRead !== undefined) {
        const plan = yield* env.stations.backgroundRead(sub, at);
        if (plan !== null) {
          yield* Effect.forEach(plan, (address) => this.#refreshStations(sub, address, within, true, false), { concurrency: "unbounded", discard: true });
          if (!this.hasLocalLockWork(sub) && (env.stations.known?.(sub) ?? true)) yield* this.#checkCloudHint(sub);
          return null;
        }
      }
      return yield* this.#refreshStations(sub, at, within, join, true, corroborate);
    });
  }

  /// Whether this device holds lock work of `sub`'s not yet sent out (entries set aside, a first set-up
  /// under way): what wants their stations read whatever carries them. A lock pinned here is not such work: its stations
  /// are read as something tells it moved on (a `person` event, the cloud), as the person acts on it or shows it, never
  /// for a stream opening or going on again.
  hasLocalLockWork(sub: string): boolean {
    return (this.#aside.get(sub)?.length ?? 0) > 0 || this.tofuWal(sub) !== null;
  }

  readonly #cloudHintsChecked = new Set<string>();
  /// The persons the cloud said keep a lock, while nothing is pinned here and no read of all their stations answered
  /// since (`lockKnown` `unverified`): never a lock, only what a decision reads their stations for (`verifyHint`).
  readonly #cloudHinted = new Set<string>();
  /// The read of all of a person's stations that `verifyHint` runs, while it runs: one at a time.
  readonly #verifying = new Map<string, Deferred.Deferred<void>>();

  /// What this device knows of whether `sub` keeps a lock: `none`, nothing of one heard; `unverified`, the cloud said
  /// there is one and no station was read for it yet; `known`, one pinned here or heard of their stations (`standing`
  /// not `none`). The cloud's word never stands for a lock: `unverified` is neither none (nothing is begun on it, no
  /// vault is set up as if none were) nor a lock (nothing is trusted or refused by it); a decision reads the stations.
  lockKnown(sub: string): "none" | "unverified" | "known" {
    if (this.standing(sub) !== "none") return "known";
    return this.#cloudHinted.has(sub) && (this.#pinned.get(sub)?.length ?? 0) === 0 ? "unverified" : "none";
  }

  /// Every station of `sub`'s read, where the cloud said they keep a lock no station was read for (`unverified`): as
  /// the person acts on something the lock decides (a card pressed, a vault set up). One read at a time, those asked
  /// meanwhile waiting on it; nothing where nothing waits to be verified.
  verifyHint(sub: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.lockKnown(sub) !== "unverified") return Effect.void;
      const out = this.#verifying.get(sub);
      if (out !== undefined) return Deferred.await(out);
      const d = Deferred.makeUnsafe<void>();
      this.#verifying.set(sub, d);
      return Effect.ensuring(
        Effect.ignore(this.#verifyCloudHint(sub), { log: "Unhandled", message: "personal lock read for the cloud's word" }),
        Effect.sync(() => {
          if (this.#verifying.get(sub) === d) this.#verifying.delete(sub);
          Deferred.doneUnsafe(d, Effect.void);
        }),
      );
    });
  }

  /// A read of all of `sub`'s stations for what the cloud said: where none of them answered (their roster not come
  /// yet), the cloud is asked again by the next background read.
  #verifyCloudHint(sub: string): Effect.Effect<void, CoreError> {
    return Effect.map(this.#refreshStations(sub, undefined, undefined, false, false), (read) => {
      if (read === null) this.#cloudHintsChecked.delete(sub);
    });
  }

  /// The cloud asked once a run, for a read that left the Hub's stations unasked. A lock pinned here: its copy read
  /// and verified here (`#syncFromCloud`, over HTTPS alone), what goes on from the pin taken and carried to the stations
  /// known behind it. None pinned: its word that one is kept is noted (`unverified`), no station dialed for it; its
  /// word that none is lets this device pre-register (`noneSaid`).
  #checkCloudHint(sub: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.#cloudHintsChecked.has(sub)) return Effect.void;
      this.#cloudHintsChecked.add(sub);
      const again = Effect.sync(() => void this.#cloudHintsChecked.delete(sub));
      // (a root said on a proved connection waits for that lock: the cloud's chain read and taken where it is that one,
      // `#syncFromCloud`, not only noted)
      if ((this.#pinned.get(sub)?.length ?? 0) > 0 || this.#joinRoots.has(sub)) return Effect.catch(this.#syncFromCloud(sub), () => again);
      return Effect.gen({ self: this }, function* () {
        const got = yield* this.#env.cloud(sub, "GET", PATH, null) as Effect.Effect<{ entries?: unknown[] } | null, CoreError>;
        // (a lock pinned or heard meanwhile: the cloud's word is behind what is known)
        if (this.lockKnown(sub) === "known") return;
        if (Array.isArray(got?.entries) && got.entries.length > 0) this.#hinted(sub);
        else if (!this.#cloudHinted.has(sub)) this.#env.stations?.noneSaid?.(sub);
      }).pipe(Effect.catch(() => again));
    });
  }

  /// The cloud said `sub` keeps a lock: noted, told where it changes what is shown.
  #hinted(sub: string): void {
    if ((this.#pinned.get(sub)?.length ?? 0) > 0 || this.#cloudHinted.has(sub)) return;
    this.#cloudHinted.add(sub);
    this.#env.changed();
  }

  #refreshStations(sub: string, at: string | undefined, within: Asked | undefined, join: boolean, cloudFallback: boolean, corroborate = false): Effect.Effect<LockRead | null, CoreError> {
    const env = this.#env;
    return Effect.gen({ self: this }, function* () {
      const bound = (this.#pinned.get(sub)?.length ?? 0) > 0 ? within : undefined;
      // (a read and what is done with what it brings are one work, so that one past the wait is taken all the same)
      const step = <A>(work: Effect.Effect<A, CoreError>): Effect.Effect<A | typeof LATE, CoreError> =>
        bound === undefined ? work : Effect.flatMap(bound.wait(Effect.result(work)), (r): Effect.Effect<A | typeof LATE, CoreError> => (r === undefined ? Effect.succeed(LATE) : r._tag === "Success" ? Effect.succeed(r.success) : Effect.fail(r.failure)));
      const stations = env.stations;
      // (only a read of them all says whether they keep none, `heardNone`: numbered, the latest alone taken)
      const no = at === undefined ? (this.#readNo.get(sub) ?? 0) + 1 : null;
      if (no !== null) this.#readNo.set(sub, no);
      const n = this.#nextHeard(sub);
      let made: LockRead | null = null;
      const kept = stations === undefined ? false : yield* step(Effect.gen({ self: this }, function* () {
        const chains = yield* stations.read(sub, at, join);
        if (chains !== null) {
          // (a read of them all that some answered verifies what the cloud said: what they keep is known now)
          if (at === undefined) this.#cloudHinted.delete(sub);
          this.#freshAnswered.set(sub, stations.freshAnswered?.(sub) ?? stations.answered?.(sub) ?? false);
          this.#recordCandidates(sub, chains, at === undefined);
          const { chain, more } = this.#best(sub, chains);
          yield* this.#heard(sub, chain, more, { chains, n, no });
          stations.carry?.(sub, this.#pinned.get(sub) ?? []);
          if (join && chains.every((chain) => chain.length === 0)) stations.afterRead?.(sub, at);
          if (no !== null) {
            const stationsFresh = this.#freshAnswered.get(sub) === true;
            const reached = stations.reachedAnswered?.(sub) ?? false;
            const unanswered = stations.unanswered?.(sub) ?? [];
            const elsewhere = this.#othersIn(sub, chains);
            const stationRoots = [...new Set(chains.flatMap((c) => (c.length === 0 || this.#isLeft(sub, c) ? [] : [rootOf(c)])))];
            const walRoot = this.tofuWal(sub)?.root ?? null;
            const noCompeting = stationRoots.length === 0 || (walRoot !== null && stationRoots.every((r) => r === walRoot));
            if (corroborate && cloudFallback && !stationsFresh && (this.#pinned.get(sub)?.length ?? 0) === 0 && noCompeting) {
              // Cloud Account DO serializes all personal-lock geneses via linear CAS (`cas: true`). When reachable
              // stations hold no competing chain but some recent station elsewhere is offline or unasked, corroborate
              // with Cloud GET so an offline station in another workspace never deadlocks genesis for SEEN_SECS.
              // `#freshAnswered` and `#lastRead.fresh` remain strictly station-only so `replaced`, TOFU preview,
              // and background quiet begin never relax.
              const cloudRes = yield* Effect.result(
                Effect.timeoutOption(env.cloud(sub, "GET", PATH, null), CLOUD_WRITE_MS), // timer: a deadline on a cloud personal-lock corroboration read
              );
              // Re-check stations' latest words in case a slow station delivered a normal HTTP 200 chain while
              // Cloud GET was in flight (late `kept` updates `stations.words` without calling `#heard`).
              const lateChains = this.#lateStationChains(sub, walRoot);
              if (lateChains.length > 0) {
                const merged = [...chains, ...lateChains];
                this.#recordCandidates(sub, lateChains, false);
                const { chain: lateBest, more: lateMore } = this.#best(sub, lateChains);
                yield* this.#heard(sub, lateBest, lateMore, { chains: lateChains, n: this.#nextHeard(sub), no });
                made = this.#heardOf(sub, no, merged, false, reached, this.#othersIn(sub, merged), unanswered);
              } else if (cloudRes._tag === "Success" && cloudRes.success._tag === "Some") {
                const said = cloudRes.success.value as { entries?: Entry[]; serves?: unknown } | null;
                this.#noteCloudServes(sub, said);
                if (Array.isArray(said?.entries)) {
                  const entries = said.entries;
                  if (entries.length === 0) {
                    made = this.#heardOf(sub, no, chains, true, reached, elsewhere, unanswered, false);
                  } else {
                    const verified = checkChain(entries, sub);
                    const valid = verified !== null;
                    const savedGen = this.#cloudGenesis.get(sub);
                    const ownGenesis = valid
                      && entries.length === 1
                      && this.#myKey !== null
                      && entries[0]!.sig?.key === this.#myKey
                      && verified.devices.has(this.#myKey)
                      && (savedGen === undefined || (savedGen.replace === null && entryHash(savedGen.entry) === entryHash(entries[0]!)))
                      && (walRoot === null || walRoot === entryHash(entries[0]!))
                      && !this.#hasCompetingCandidate(sub, entryHash(entries[0]!));
                    if (ownGenesis && !this.#beginning.has(sub) && (this.#pinned.get(sub)?.length ?? 0) === 0) {
                      let savedOk = true;
                      if (savedGen === undefined) {
                        const putRes = yield* Effect.result(this.#putPendingGenesis(sub, { replace: null, entry: entries[0]! }));
                        savedOk = putRes._tag === "Success";
                      }
                      if (savedOk) {
                        this.#cloudSeen.delete(sub);
                        yield* this.#heard(sub, entries, [], { chains: null, n, no });
                        made = this.#heardOf(sub, no, chains, true, reached, elsewhere, unanswered, false);
                      } else {
                        made = this.#heardOf(sub, no, chains, false, reached, elsewhere, unanswered);
                      }
                    } else {
                      if (valid && !this.#beginning.has(sub) && (this.#pinned.get(sub)?.length ?? 0) === 0) {
                        this.#recordCandidates(sub, [entries], false);
                        yield* this.#heard(sub, entries, [], { chains: null, n, no });
                        if (n >= (this.#seenBy.get(sub) ?? 0) && (this.#pinned.get(sub)?.length ?? 0) === 0) {
                          this.#cloudSeen.set(sub, entries);
                        }
                      }
                      made = this.#heardOf(sub, no, [...chains, entries], valid, reached, elsewhere, unanswered, false);
                    }
                  }
                } else {
                  made = this.#heardOf(sub, no, chains, false, reached, elsewhere, unanswered);
                }
              } else {
                made = this.#heardOf(sub, no, chains, false, reached, elsewhere, unanswered);
              }
            } else {
              made = this.#heardOf(sub, no, chains, stationsFresh, reached, elsewhere, unanswered);
            }
          }
        }
        return chains !== null;
      }));
      if (this.#recoveryWal.get(sub)?.stage === "retire_pending") {
        this.#env.runner.fork(this.#drainPendingRetire(sub));
      }
      if (kept !== false || !cloudFallback) return made;
      yield* step(Effect.gen({ self: this }, function* () {
        const unanswered = stations?.unanswered?.(sub) ?? [];
        const unaskedNow = stations?.unasked?.(sub) ?? [];
        const fgCorroborate = corroborate && (this.#pinned.get(sub)?.length ?? 0) === 0;
        const fallbackToFailClosed = fgCorroborate && (unanswered.length > 0 || unaskedNow.length > 0);
        let said: { entries?: Entry[]; serves?: unknown } | null;
        if (fgCorroborate) {
          const cloudRes = yield* Effect.result(
            Effect.timeoutOption(env.cloud(sub, "GET", PATH, null), CLOUD_WRITE_MS), // timer: a deadline on a cloud personal-lock corroboration read
          );
          // Re-check stations' latest words in case a slow station delivered a normal HTTP 200 chain while
          // Cloud GET was in flight (after the initial read timed out with `chains === null`).
          const walRoot = this.tofuWal(sub)?.root ?? null;
          const lateChains = this.#lateStationChains(sub, walRoot);
          if (lateChains.length > 0) {
            this.#recordCandidates(sub, lateChains, false);
            const { chain: lateBest, more: lateMore } = this.#best(sub, lateChains);
            yield* this.#heard(sub, lateBest, lateMore, { chains: lateChains, n: this.#nextHeard(sub), no });
            if (no !== null) {
              made = this.#heardOf(sub, no, lateChains, false, stations?.reachedAnswered?.(sub) ?? false, this.#othersIn(sub, lateChains), unanswered);
            }
            return;
          }
          if (cloudRes._tag !== "Success" || cloudRes.success._tag !== "Some") {
            if (fallbackToFailClosed) {
              const reached = unanswered.length === 0 && (stations?.reachedAnswered?.(sub) ?? true);
              if (no !== null) made = this.#heardOf(sub, no, [], false, reached, [], unanswered, false);
              return;
            }
            if (cloudRes._tag === "Failure") return yield* Effect.fail(cloudRes.failure);
            return yield* Effect.fail(cloudSilent());
          }
          said = cloudRes.success.value as { entries?: Entry[]; serves?: unknown } | null;
        } else {
          said = (yield* env.cloud(sub, "GET", PATH, null)) as { entries?: Entry[]; serves?: unknown } | null;
        }
        this.#noteCloudServes(sub, said);
        const entriesExplicit = Array.isArray(said?.entries);
        let entries: Entry[] = Array.isArray(said?.entries) ? said.entries : [];
        const pinned = this.#pinned.get(sub) ?? [];
        if (pinned.length > 0 && entries.length > 0 && rootOf(entries) !== rootOf(pinned)) {
          if (this.#joinRoots.has(sub) && (yield* this.#replaceJoined(sub, [entries], rootOf(pinned)))) {
            this.#env.changed();
          } else if (this.root(sub) === rootOf(pinned)) {
            // Active Cloud root differs from our pinned root: also read our retired root's linear history so Cloud-coordinated
            // `device.remove` revocations on `oldRoot` reach other `oldRoot` devices during normal reconnect/refresh.
            const oldGot = (yield* Effect.orElseSucceed(
              env.cloud(sub, "GET", `${PATH}?root=${encodeURIComponent(rootOf(pinned))}`, null),
              () => null,
            )) as { entries?: Entry[] } | null;
            const oldEntries = Array.isArray(oldGot?.entries) ? oldGot.entries : [];
            if (oldEntries.length > 0 && rootOf(oldEntries) === rootOf(pinned)) entries = oldEntries;
          }
        }
        if (entries.length > 0) this.#recordCandidates(sub, [entries], false);
        yield* this.#heard(sub, entries, [], { chains: null, n, no });
        // Cloud Account DO is account-wide across every workspace: an explicit empty `entries: []` (or valid chain for
        // WAL resume) confirms absence of any competing root; malformed responses or invalid chains stay fail-closed.
        // (the cloud tells of no lock elsewhere: only the stations do, whose vaults go by what they keep)
        const cloudFresh = entriesExplicit && (corroborate || unaskedNow.length === 0) && (entries.length === 0 || checkChain(entries, sub) !== null);
        const storeFresh = corroborate && (unaskedNow.length > 0 || unanswered.length > 0) ? false : cloudFresh;
        if (no !== null) made = this.#heardOf(sub, no, [entries], cloudFresh, stations?.reachedAnswered?.(sub) ?? true, [], unanswered, storeFresh);
      }));
      return made;
    });
  }

  /// Non-empty, non-left chains currently reported by listed stations (`stations.words`), excluding `walRoot`:
  /// re-checked after a foreground Cloud corroboration GET so a slow station's late HTTP 200 chain always wins.
  #lateStationChains(sub: string, walRoot: string | null): Entry[][] {
    const words = this.#env.stations?.words?.(sub);
    if (words === undefined) return [];
    const listed = words.listed === undefined ? null : new Set(words.listed);
    return [...words.said]
      .filter(([id]) => listed === null || listed.has(id))
      .flatMap(([, cs]) => cs.filter((c) => c.length > 0 && !this.#isLeft(sub, c) && (walRoot === null || rootOf(c) !== walRoot)));
  }

  /// What the read numbered `no` of all of `sub`'s stations heard (`chains`; `fresh`, every one that may keep the lock
  /// answered), put in place where no newer read began: none of their lock kept, by them all or by those that answered.
  /// A chain kept, holding or not, is not none (2026-11-30: a new phone read `{chains: []}` of a station while the one
  /// keeping the lock its person's desktop had begun was offline, took it for none, and began a second one as its vault
  /// was turned on, which the stations then never went by).
  /// `reached`: every station asked that may keep it answered (those of workspaces not reached now aside).
  /// `elsewhere`: the locks of other geneses they keep beside the one pinned (`#othersIn`). A change in them is told
  /// (`changed`): nothing else would show it, as the standing here stays the same.
  /// Roots in `chains` whose fork-choice merged winning branch is validly retired (fast-pathed to zero folds when no
  /// chain ends with `chain.retire`). Ensures a losing `by: "device"` retire branch never hides a winning active fork
  /// and an unverifiable/forged chain never hides a root.
  #retiredRootsOf(sub: string, chains: readonly Entry[][]): Set<string> {
    const maybe = new Set<string>();
    for (const c of chains) {
      if (isRetiredChain(c)) maybe.add(rootOf(c));
    }
    const retired = new Set<string>();
    if (maybe.size === 0) return retired;
    const byRoot = new Map<string, Entry[]>();
    for (const c of chains) {
      if (c.length === 0) continue;
      const r = rootOf(c);
      if (!maybe.has(r) || checkChain(c, sub) === null) continue;
      const cur = byRoot.get(r);
      byRoot.set(r, cur === undefined ? c : this.#mergeSameRoot(sub, r, cur, c));
    }
    for (const [r, merged] of byRoot) {
      if (isValidRetired(merged, sub)) retired.add(r);
    }
    return retired;
  }

  #heardOf(sub: string, no: number, chains: readonly Entry[][], fresh: boolean, reached: boolean, elsewhere: readonly (readonly Entry[])[], unansweredStations: readonly string[] = [], storeFresh = fresh): LockRead {
    const retiredRoots = this.#retiredRootsOf(sub, chains);
    const roots = [...new Set(chains.flatMap((c) => {
      if (c.length === 0 || this.#isLeft(sub, c)) return [];
      const r = rootOf(c);
      return retiredRoots.has(r) ? [] : [r];
    }))];
    const none = (this.#pinned.get(sub)?.length ?? 0) === 0 && roots.length === 0;
    const makeRead = (isFresh: boolean): LockRead => {
      const unasked = !isFresh && reached ? (this.#env.stations?.unasked?.(sub) ?? []) : [];
      const unansweredAll = !isFresh ? unansweredStations : [];
      return { no, heardNone: none && isFresh, keptNone: none, fresh: isFresh, roots, unasked, unreached: none ? unasked : [], unanswered: none ? unansweredAll : [], unansweredAll, elsewhere };
    };
    const read = makeRead(fresh);
    if (this.#readNo.get(sub) === no) {
      const was = this.#lastRead.get(sub);
      const next = storeFresh === fresh ? read : makeRead(storeFresh);
      this.#lastRead.set(sub, next);
      const noneChanged = (was?.keptNone ?? false) !== next.keptNone || (was?.heardNone ?? false) !== next.heardNone;
      if ((was?.elsewhere ?? []).map(headOf).join("|") !== elsewhere.map(headOf).join("|")) this.#env.changed();
      else if (noneChanged && this.standing(sub) === "none") this.#env.readChanged?.(sub);
    }
    return read;
  }

  /// The locks of other geneses the stations keep beside the one pinned here (nothing pinned: every genesis they keep,
  /// `#unpinnedChains`), as each station's own latest word says
  /// (`stations.words`: what each address of it said last, by its number, all its workspaces' together; a read's
  /// `chains` only where no station keeps words): each of their chains that holds folded by fork choice (as
  /// `#collectTofuCandidates` does), so a station behind on one (from before a device was taken off it) does not bring
  /// that device back. None this device left behind (`#left`) or turned down (`rejectTofu`, `#notMine`). At most
  /// CANDIDATE_ROOTS_MAX: those that more stations keep first, then each station's in turn, so one station's many
  /// self-signed geneses do not push out the one another station keeps. Each station counts a genesis once, however
  /// many chains of it it says, and the length of a chain (anyone's to make) ranks nothing. The same chains of a genesis as the last read folded are not checked
  /// or folded again (`#othersFolded`). What it finds is only told (`elsewhere`).
  #othersIn(sub: string, chains: readonly Entry[][]): readonly (readonly Entry[])[] {
    const pinned = this.#pinned.get(sub) ?? [];
    // (nothing pinned: every genesis they keep is another, `#unpinnedChains`)
    const root = pinned.length === 0 ? null : entryHash(pinned[0]!);
    const rejected = this.#rejectedTofu.get(sub);
    // (by station: an answer landing after a newer word of the same address says nothing, views/lock.ts `said`)
    const words = this.#env.stations?.words?.(sub);
    // (only of stations on the lists now: one taken off, or of a workspace left, says nothing here any more)
    const listed = words?.listed === undefined ? null : new Set(words.listed);
    const told: (readonly [string, readonly Entry[][]])[] = words !== undefined ? [...words.said].filter(([id]) => listed === null || listed.has(id)) : [["", chains]];
    const byRoot = new Map<string, Entry[][]>();
    const kept = new Map<string, { roots: string[]; has: Set<string> }>();
    for (const [k, cs] of told) for (const c of cs) {
      if (c.length === 0 || this.#isLeft(sub, c)) continue;
      const g = rootOf(c);
      if (g === "" || g === root || (rejected?.has(g) ?? false) || (this.#notMine.get(sub)?.has(g) ?? false)) continue;
      let by = kept.get(k);
      if (by === undefined) kept.set(k, (by = { roots: [], has: new Set() }));
      if (!by.has.has(g)) {
        by.has.add(g);
        by.roots.push(g);
      }
      const of = byRoot.get(g);
      if (of === undefined) byRoot.set(g, [c]);
      else of.push(c);
    }
    const count = new Map<string, number>();
    const turn = new Map<string, number>();
    for (const { roots } of kept.values()) {
      roots.forEach((g, i) => {
        count.set(g, (count.get(g) ?? 0) + 1);
        turn.set(g, Math.min(turn.get(g) ?? i, i));
      });
    }
    const ranked = [...byRoot.keys()].sort((a, b) => count.get(b)! - count.get(a)! || turn.get(a)! - turn.get(b)! || (a < b ? -1 : a > b ? 1 : 0));
    const had = this.#othersFolded.get(sub);
    const now = new Map<string, { key: string; chain: Entry[] | null }>();
    const out: Entry[][] = [];
    for (const g of ranked) {
      if (out.length >= CANDIDATE_ROOTS_MAX) break;
      const cs = byRoot.get(g)!;
      const key = [...new Set(cs.map(headOf))].sort().join(",");
      const known = had?.get(g);
      let chain: Entry[] | null = null;
      if (known !== undefined && known.key === key) chain = known.chain;
      else {
        const seen = new Set<string>();
        for (const c of cs) {
          const h = headOf(c);
          if (seen.has(h)) continue;
          seen.add(h);
          if (checkChain(c, sub) === null) continue;
          chain = chain === null ? c : this.#mergeSameRoot(sub, g, chain, c);
        }
      }
      now.set(g, { key, chain });
      if (chain !== null && !isValidRetired(chain, sub)) out.push(chain);
    }
    this.#othersFolded.set(sub, now);
    return out;
  }

  /// The locks of other geneses `sub`'s stations keep beside the one pinned here, as a read of them all heard (`read`, a
  /// caller's own; none given, the latest). Null where there is none such, or nothing is pinned. Only told (the vaults'
  /// `elsewhereText`): a chain no device on the pinned lock signed changes nothing here (`#seenBeside` alone says `replaced`),
  /// and none of its devices is one this device takes a lock from (`approvers` stays on the pinned chain). The person
  /// joins one by the code a device on it shows (views/pair.ts `personalBegin`'s `elsewhere`, `joined`'s `by`).
  elsewhere(sub: string, read?: LockRead | null): readonly (readonly Entry[])[] | null {
    const r = read === undefined ? this.#lastRead.get(sub) : read;
    const root = this.root(sub);
    if (r === undefined || r === null || root === null) return null;
    const rejected = this.#rejectedTofu.get(sub);
    const notMine = this.#notMine.get(sub);
    const all = r.elsewhere.filter((c) => {
      const g = entryHash(c[0]!);
      return g !== root && !this.#isLeft(sub, c) && !(rejected?.has(g) ?? false) && !(notMine?.has(g) ?? false);
    });
    return all.length > 0 ? all : null;
  }

  /// The person says the devices told of are not theirs (这不是我的), of the geneses the card they pressed it on showed
  /// (`roots`, the vaults' `elsewhereRoots`): those of them told now (`elsewhere`) are kept apart as not theirs on this
  /// device (`notMineAs`) and never told again; one told since, not on that card, is not. Only a device on its person's
  /// own lock says so. This also cancels any pending approval for those roots.
  rejectElsewhere(sub: string, roots: readonly string[]): Effect.Effect<void, CoreError> {
    return this.#notMineTurn(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      if (this.standing(sub) !== "member") return yield* Effect.fail(CoreError.invalid("this device is not on its person's own lock"));
      const told = new Set((this.elsewhere(sub) ?? []).map((c) => entryHash(c[0]!)));
      const take = roots.filter((r) => told.has(r));
      if (take.length === 0) return;
      const kept = new Set(this.#notMine.get(sub) ?? []);
      for (const r of take) {
        kept.delete(r);
        kept.add(r);
      }
      // (past the cap the oldest go: noted with the press, so its undo puts them back)
      const evicted: string[] = [];
      while (kept.size > NOT_MINE_MAX) {
        const oldest = kept.values().next().value!;
        kept.delete(oldest);
        evicted.push(oldest);
      }
      // (what this press added, its undo's: each told now, so none was on the list before)
      const batch: NotMineBatch = { n: Math.max(this.#notMineSeq.get(sub) ?? 0, this.#notMineLast.get(sub)?.n ?? 0) + 1, added: take, evicted };
      // Persist cancellation first. If the disk refuses it, leave the card available for another attempt.
      yield* this.#joinTurn(sub).withPermits(1)(this.#pruneRejectedRoots(sub, take));
      yield* this.#putNotMine(sub, kept, batch);
      this.#env.changed();
    }));
  }

  /// The list of geneses not the person's and the last press's batch, kept as one record written whole, then taken here.
  #putNotMine(sub: string, kept: Set<string>, batch: NotMineBatch | null): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const seq = Math.max(this.#notMineSeq.get(sub) ?? 0, batch?.n ?? 0);
      yield* Effect.mapError(this.#write(notMineAs(sub), utf8(JSON.stringify({ roots: [...kept], last: batch, seq }))), asCoreError);
      this.#notMineSeq.set(sub, seq);
      this.#notMine.set(sub, kept);
      if (batch === null) this.#notMineLast.delete(sub);
      else this.#notMineLast.set(sub, batch);
    });
  }

  #notMineTurn(sub: string): ReturnType<typeof Semaphore.makeUnsafe> {
    let turn = this.#notMineTurns.get(sub);
    if (turn === undefined) this.#notMineTurns.set(sub, (turn = Semaphore.makeUnsafe(1)));
    return turn;
  }

  /// The number of the last press of 这不是我的 that can be undone (`undoElsewhere`), null where none can: the way back
  /// on this device where it was a mistake (the vaults' `elsewhereUndoText`, `elsewhereUndoBatch`), on whatever page
  /// the vault shows, `replaced` too.
  elsewhereUndoable(sub: string): number | null {
    const last = this.#notMineLast.get(sub);
    return last === undefined || last.added.length === 0 ? null : last.n;
  }

  /// 撤销 of the press numbered `n` of 这不是我的, the one the card pressed showed: exactly the roots that press added are
  /// taken off the list (`#notMine`) and any it let go past the cap put back, so the notice and its 发送批准请求 work
  /// again for them; any dismissed before it stay so. A press made since (another batch) is not undone by an old card:
  /// refused, to look again. Their stations are read again at once, as the last read left those roots out (`#othersIn`).
  /// Nothing else changes, and nobody is asked.
  undoElsewhere(sub: string, n: number): Effect.Effect<void, CoreError> {
    return this.#notMineTurn(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const last = this.#notMineLast.get(sub);
      if (last === undefined || last.n !== n) return yield* Effect.fail(new CoreError("personal_elsewhere_changed", t("core-misc.personal.elsewhereChanged")));
      const kept = new Set([...last.evicted, ...(this.#notMine.get(sub) ?? [])]);
      for (const r of last.added) kept.delete(r);
      yield* this.#putNotMine(sub, kept, null);
      this.#env.changed();
      this.#env.runner.fork(Effect.ignore(this.refresh(sub), { log: "Unhandled", message: "personal lock read after an undo" }));
    }));
  }

  /// Whether this device turned down any genesis told of as not its person's (这不是我的, `rejectElsewhere`): then one told
  /// of since may be one more of a station's own, and a first vault is offered beside the notice (the vaults'
  /// `elsewhereSetup`), so such a station never holds it back.
  dismissedElsewhere(sub: string): boolean {
    return (this.#notMine.get(sub)?.size ?? 0) > 0;
  }

  /// The locks of several geneses the stations keep of `sub`'s where this device has nothing pinned, as the latest read
  /// of them all heard (each station's own latest word, `#othersIn`, at most CANDIDATE_ROOTS_MAX, the same root folded
  /// by fork choice), null where it pinned one or they keep fewer than two. None is theirs by the order it was read in,
  /// by its length, nor by the cloud's word: anyone can sign a genesis. Each one's devices are asked to approve
  /// (`approvers`), named as the stations' word alone (`approversUnverified`).
  #unpinnedChains(sub: string): readonly (readonly Entry[])[] | null {
    if ((this.#pinned.get(sub)?.length ?? 0) > 0) return null;
    const all = (this.#lastRead.get(sub)?.elsewhere ?? []).filter((c) => !this.#isLeft(sub, c));
    return all.length > 1 ? all : null;
  }

  /// Whether whom `approvers` names is several geneses' devices, the stations' word alone (`#unpinnedChains`): the
  /// page says so, and the code typed decides.
  approversUnverified(sub: string): boolean {
    return this.#unpinnedChains(sub) !== null;
  }

  /// The chains of `sub`'s that the stations on the lists now said they keep, as each one's latest word
  /// (`stations.words`), of them those that hold by their signatures (`checkChain`) and none this device left behind:
  /// where there is one, the stations decide what this device goes by, never the cloud's copy (`#surfaceCloudLock`).
  /// A station saying only chains that do not hold says nothing.
  #stationsKeep(sub: string): Entry[][] {
    const words = this.#env.stations?.words?.(sub);
    if (words === undefined) return [];
    const listed = words.listed === undefined ? null : new Set(words.listed);
    const all = [...words.said].filter(([id]) => listed === null || listed.has(id)).flatMap(([, cs]) => cs);
    const retiredRoots = this.#retiredRootsOf(sub, all);
    return all.filter((c) => {
      if (c.length === 0 || this.#isLeft(sub, c) || retiredRoots.has(rootOf(c))) return false;
      const ch = checkChain(c, sub);
      return ch !== null && ch.retired !== true;
    });
  }

  /// The geneses `elsewhere` tells of now, by hash: what the vaults' card shows, and what 这不是我的 on it turns down.
  elsewhereRoots(sub: string): string[] {
    return (this.elsewhere(sub) ?? []).map((c) => entryHash(c[0]!));
  }

  /// Whom this device dials to join one of the locks its stations keep beside the one pinned (`elsewhere`): the devices
  /// on them, this device's key aside, once each by id. Only whom to dial: a join of them pins the chain that the device
  /// whose code the person typed brought, with that device on it (`joined`'s `by`), never one of these chains.
  elsewhereDevices(sub: string, read?: LockRead | null): Device[] {
    const myKey = this.#keyOf(sub);
    const out = new Map<string, Device>();
    for (const c of this.elsewhere(sub, read) ?? []) {
      const ch = checkChain(c, sub);
      if (ch === null || ch.retired === true) continue;
      for (const d of ch.devices.values()) if (d.key !== myKey && !out.has(d.id)) out.set(d.id, d);
    }
    return [...out.values()];
  }

  /// Whether the latest read of all of `sub`'s stations, the last begun, heard they have no lock: every station of
  /// theirs that may keep it answered keeping none (where none answered at all, older stations only, the cloud's word).
  /// Not knowing is not none: a lock is begun on a read only then. `acted`: on the person's own act (`beginQuietly`'s
  /// `acted`, views/pair.ts `ownLogFor`), those that answered keeping none is enough, as a station that did not answer
  /// holds nobody out (the lead, 2026-11-14).
  /// `read`: what a read of the caller's own heard (`refresh`'s), so that one begun meanwhile in the background does not
  /// refuse its act; none given, the latest read, the last begun.
  heardNone(sub: string, acted = false, read?: LockRead | null): boolean {
    const r = read === undefined ? this.#lastRead.get(sub) : read;
    return r !== undefined && r !== null && (read !== undefined || r.no === this.#readNo.get(sub)) && (acted ? r.keptNone : r.heardNone) && this.standing(sub) === "none";
  }

  /// The refusal of a lock begun on a read that did not hear there is none (`heardNone`): names unanswered recent
  /// stations (`LockRead.unanswered`), or unreached workspaces (`LockRead.unreached`) where only workspaces this
  /// device does not reach now were not asked.
  notKnownNone(read?: LockRead | null): CoreError {
    const unanswered = read?.unanswered ?? [];
    if (unanswered.length > 0) {
      return new CoreError("personal_unknown", t("core-misc.personal.unknownStations", { stations: formatUnanswered(unanswered) }));
    }
    const unreached = read?.unreached ?? [];
    return unreached.length > 0
      ? new CoreError("personal_unknown", t("core-misc.personal.unreached", { workspaces: unreached.join(", ") }))
      : new CoreError("personal_unknown", t("core-misc.personal.unknown"));
  }

  /// A wait for a call a person waits on, one for each of its phases (what is done between two asks of the person):
  /// its time begins with its first wait, so one made before the person is asked is not spent on them.
  asked(): Asked | undefined {
    return this.#env.asked?.();
  }

  /// The chains a station told (refusing this device): taken as a read of them is, once what is pinned here was read
  /// (`whenLoaded`). Told before (its links open as it starts, the refusals coming first), they wait for it: no read
  /// of the stations takes them after, as they refuse this device (the locks' side run, locks-moved: A, pinned on its
  /// person's lock begun anew elsewhere, stayed `member` for good where it would be `replaced`).
  heardFrom(sub: string, chains: Entry[][]): Effect.Effect<void, CoreError> {
    if (chains.length === 0) return Effect.void;
    return Effect.andThen(this.whenLoaded(sub), Effect.suspend(() => {
      this.#recordCandidates(sub, chains, false);
      const { chain, more } = this.#best(sub, chains);
      return this.#heard(sub, chain, more, { chains, n: this.#nextHeard(sub), no: null });
    }));
  }

  /// The number of a read of `sub`'s lock begun now (`#heardNo`).
  #nextHeard(sub: string): number {
    const n = (this.#heardNo.get(sub) ?? 0) + 1;
    this.#heardNo.set(sub, n);
    return n;
  }

  /// `#seen` of `sub` put (null: let go of) by the read numbered `n`, where no read begun after it, nor an act since,
  /// put it already; by an act of this device's (`n` none), always, and no read begun before it puts it after.
  #putSeen(sub: string, chain: Entry[] | null, n?: number): void {
    const by = n ?? this.#nextHeard(sub);
    if (by < (this.#seenBy.get(sub) ?? 0)) return;
    this.#seenBy.set(sub, by);
    if (chain === null) this.#seen.delete(sub);
    else this.#seen.set(sub, chain);
    if (chain !== null) this.#unheldOf.delete(sub);
  }

  /// Merge two valid chains sharing the same genesis `root` using the rules' fork-choice (`personRules`),
  /// so a `device.remove` branch always wins over a longer pre-removal fork.
  #mergeSameRoot(sub: string, root: string, a: Entry[], b: Entry[]): Entry[] {
    try {
      const merged = keep({ entries: a, aside: [] }, b, personRules(sub, root));
      return merged.kept.entries.length > 0 ? merged.kept.entries : a;
    } catch {
      return a.length >= b.length ? a : b;
    }
  }

  #clearCandidateCache(sub: string): void {
    const prefix = `${sub}|`;
    for (const k of this.#candidateCache.keys()) {
      if (k.startsWith(prefix)) this.#candidateCache.delete(k);
    }
  }

  /// Record valid chains seen across stations/refusals before `#best` collapses them, so `tofuCandidate(sub)` detects
  /// multiple competing candidate roots and fails closed on ambiguity. Only replaces previously seen roots when EVERY
  /// station answered a full read (`replace && allAnswered`), and merges same-root forks via `personRules`.
  #recordCandidates(sub: string, chains: Entry[][], replace: boolean): void {
    if ((this.#pinned.get(sub)?.length ?? 0) > 0) {
      this.#candidates.delete(sub);
      this.#clearCandidateCache(sub);
      return;
    }
    const allAnswered = this.#freshAnswered.get(sub) === true;
    const prev = replace && allAnswered ? [] : (this.#candidates.get(sub) ?? []);
    const byKey = new Map<string, Entry[]>();
    const add = (c: Entry[]) => {
      if (c.length === 0 || this.#isLeft(sub, c) || checkChain(c, sub) === null) return;
      const g = entryHash(c[0]!);
      if (this.#rejectedTofu.get(sub)?.has(g)) return;
      const cur = byKey.get(g);
      if (cur === undefined) {
        byKey.set(g, c);
      } else {
        byKey.set(g, this.#mergeSameRoot(sub, g, cur, c));
      }
    };
    for (const c of prev) add(c);
    for (const c of chains) add(c);
    const list = [...byKey.values()].filter((c) => checkChain(c, sub)?.retired !== true).slice(0, CANDIDATE_ROOTS_MAX);
    if (list.length === 0) this.#candidates.delete(sub);
    else this.#candidates.set(sub, list);
    this.#clearCandidateCache(sub);
  }

  /// The roots of the chains this device left behind, as kept on it (none kept, or unreadable: none).
  #leftKept(sub: string): Effect.Effect<Set<string>> {
    return Effect.map(this.#read(leftAs(sub)), (kept) => {
      const said = parseJson(kept) as unknown;
      return new Set(Array.isArray(said) ? said.filter((r): r is string => typeof r === "string") : []);
    });
  }

  /// What the device keeps at `key` (none, or unreadable: none): the read begun at the start where one was.
  #read(key: string): Effect.Effect<Uint8Array | null> {
    return this.#env.early?.take(key) ?? Effect.orElseSucceed(this.#env.host.storageGet(key), () => null);
  }

  /// `value` kept at `key` (none: let go of), a read of it begun at the start no longer what it keeps.
  #write(key: string, value: Uint8Array | null): Effect.Effect<void, HostError> {
    return Effect.suspend(() => {
      this.#env.early?.drop(key);
      return value === null ? this.#env.host.storageDelete(key) : this.#env.host.storageSet(key, value);
    });
  }

  /// Whether `chain` is one this device left behind as it began anew: it counts for nothing here.
  #isLeft(sub: string, chain: readonly Entry[]): boolean {
    const left = this.#left.get(sub);
    return left !== undefined && left.size > 0 && chain[0] !== undefined && left.has(rootOf(chain));
  }

  /// Of the chains the stations keep (each one a person's lock begun anew), those of the one pinned here (its genesis):
  /// the longest that holds (`chain`), and the entries of the others (`more`), kept with it, the rules choosing
  /// (`#heard`); none such, the one a station kept last (its latest), as the cloud's would be. One this device left
  /// behind as it began anew is none of them.
  #best(sub: string, chains: Entry[][]): { chain: Entry[]; more: Entry[] } {
    const pinned = this.#pinned.get(sub) ?? [];
    const root = pinned[0] === undefined ? null : entryHash(pinned[0]);
    const mine = root === null ? [] : chains.filter((c) => c[0] !== undefined && entryHash(c[0]) === root && !this.#isLeft(sub, c));
    let best: Entry[] | null = null;
    for (const c of mine) {
      // A chain read over HTTP/JSON-RPC is a fresh array even when identical to `pinned`; reuse `pinned` so `checkChain`'s WeakMap cache hits without re-running `person_fold_js`.
      const same = c.length === pinned.length && c.every((e, i) => entryHash(e) === entryHash(pinned[i]!));
      const candidate = same ? pinned : c;
      if (checkChain(candidate, sub) !== null && (best === null || candidate.length > best.length)) best = candidate;
    }
    if (mine.length > 0) return { chain: best ?? [], more: mine.filter((c) => c !== best).flat() };
    const byRoot = new Map<string, Entry[]>();
    for (const c of chains) {
      if (c.length === 0 || this.#isLeft(sub, c) || checkChain(c, sub) === null) continue;
      const g = entryHash(c[0]!);
      const cur = byRoot.get(g);
      const merged = cur === undefined ? c : this.#mergeSameRoot(sub, g, cur, c);
      byRoot.delete(g);
      byRoot.set(g, merged);
    }
    for (const merged of byRoot.values()) {
      const ch = checkChain(merged, sub);
      if (ch !== null && ch.retired !== true) best = merged;
    }
    return { chain: best ?? [], more: [] };
  }

  #preregClaimed(sub: string): boolean {
    const slot = this.#prereg.get(sub);
    return slot?.claimed === true && typeof slot.claimedRoot === "string" && typeof slot.claimedCodeDigest === "string";
  }

  /// Only an explicit PAKE approval can supersede an incomplete claim. A workspace voucher cannot.
  #evidencedRoot(sub: string, entries: Entry[], stationChains: readonly Entry[][], stations: boolean, holdsActive: boolean): Effect.Effect<EvidencedRoot | null> {
    return Effect.gen({ self: this }, function* () {
      const activeStation = holdsActive && stations && entries.length > 0;
      if (activeStation && this.#preregClaimed(sub)) {
        // Crash recovery between `claimed: true` (bound to exact confirmed `claimedRoot`, `claimedHead`,
        // `claimedCodeDigest`, and `claimedChain`) and `#pin` during `acceptTofu`: ONLY accept a station-sourced chain
        // matching the exact confirmed genesis, merged with `claimedChain` via `personRules` so a stale station serving
        // an older pre-revocation prefix can NEVER roll back `claimedHead` or resurrect a revoked device.
        const slot = this.#prereg.get(sub)!;
        const pool = [...(this.#candidates.get(sub) ?? []), entries];
        let matchedChain: Entry[] | null = null;
        for (const c of pool) {
          if (c.length === 0 || this.#isLeft(sub, c)) continue;
          const g = entryHash(c[0]!);
          if (g !== slot.claimedRoot) continue;
          matchedChain = matchedChain === null ? c : this.#mergeSameRoot(sub, g, matchedChain, c);
        }
        if (matchedChain !== null && Array.isArray(slot.claimedChain) && slot.claimedChain.length >= 2) {
          matchedChain = this.#mergeSameRoot(sub, slot.claimedRoot!, slot.claimedChain, matchedChain);
        }
        const coversHead =
          slot.claimedHead === undefined
          || (Array.isArray(slot.claimedChain) && slot.claimedChain.length >= 2)
          || (matchedChain !== null && matchedChain.some((e) => entryHash(e) === slot.claimedHead));
        const verified = matchedChain !== null && coversHead ? this.#validTofuCandidateFrom(sub, matchedChain, slot) : null;
        if (
          verified !== null
          && verified.genesis === slot.claimedRoot
          && verified.lockCodeDigest === slot.claimedCodeDigest
        ) {
          return { kind: "prereg" as const, chain: verified.chain };
        }
      }
      if (this.#joinRoots.has(sub)) {
        const chain = yield* this.#joinCandidate(sub, [entries, ...stationChains], null);
        if (chain !== null) return { kind: "pake" as const, chain };
      }
      if (activeStation && !this.#preregClaimed(sub) && (yield* this.#putOnBy(sub, entries)) && !this.#preregClaimed(sub)) {
        return { kind: "voucher" as const, chain: entries };
      }
      return null;
    });
  }

  #joinTurn(sub: string): ReturnType<typeof Semaphore.makeUnsafe> {
    let turn = this.#joinTurns.get(sub);
    if (turn === undefined) this.#joinTurns.set(sub, (turn = Semaphore.makeUnsafe(1)));
    return turn;
  }

  /// Recheck the source pin and the authorization in the same turn as the switch.
  #replaceJoined(sub: string, chains: readonly Entry[][], from: string): Effect.Effect<boolean, CoreError> {
    return this.#joinTurn(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      if (this.#beginning.has(sub) || this.root(sub) !== from) return false;
      const target = yield* this.#joinCandidate(sub, chains, from);
      if (target === null || this.#beginning.has(sub) || this.root(sub) !== from) return false;
      yield* this.#takeJoined(sub, target, [from]);
      return true;
    }));
  }

  /// A chain heard (of the stations, `from.chains` all they kept or told, or the cloud, `from.chains` null) and, of the
  /// stations, the entries of the others of the lock pinned (`more`, `#best`). Of the lock pinned: one that goes on from
  /// it is pinned; one behind on it is brought it; one that parts from it (another entry at a place pinned) is kept with
  /// it and what is aside, and the chain pinned is the rules' choice among them (src/lock-keep.ts): a branch of the same
  /// lock is no lock begun anew (`replaced`, which only a chain of another genesis is, `#seenBeside`). Where this
  /// device's own entry lost its place, it is not on the chain pinned: `outside` until it is put on again.
  /// While this device begins anew (`#beginning`) nothing is decided here: the genesis it signs is, as it lands.
  #heard(sub: string, heard: Entry[], more: Entry[], from: Heard): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      // (read before anything is decided: no yield between the check of `#beginning` and what follows it)
      if (from.chains !== null && !this.#keepers.has(sub)) yield* this.#keepersKept(sub);
      if (this.#beginning.has(sub)) return;
      const stations = from.chains !== null;
      const stationChains = from.chains ?? [];
      const was = this.#stands(sub);
      const before = this.root(sub);
      if (before !== null && this.#joinRoots.has(sub)) {
        if (yield* this.#replaceJoined(sub, [heard, ...stationChains], before)) {
          this.#env.changed();
          return;
        }
        if (this.#beginning.has(sub)) return;
      }
      // A signing turn may have advanced the same root while we checked a replacement.
      const entries = this.#isLeft(sub, heard) ? [] : heard;
      const pinned = this.#pinned.get(sub) ?? [];
      const checkedEntries = checkChain(entries, sub);
      const holds = checkedEntries !== null;
      const holdsActive = checkedEntries !== null && checkedEntries.retired !== true;
      const grows = pinned.length > 0 && holds && entries.length >= pinned.length && pinned.every((e, i) => entryHash(e) === entryHash(entries[i]!));
      // The one pinned as far as it went some entries ago: who was read is behind on it (a station away while a device
      // was let in, read alone as its link opened; the cloud, told each entry and never waited on). It is no lock begun
      // elsewhere: taken for one, the person was warned their devices had been set anew, by one station's being late.
      const behind = entries.length > 0 && entries.length < pinned.length && entries.every((e, i) => entryHash(e) === entryHash(pinned[i]!));
      const ofPinned = pinned.length > 0 && entries.length > 0 && entryHash(entries[0]!) === entryHash(pinned[0]!);
      if ((ofPinned && !grows && !behind) || (pinned.length > 0 && more.length > 0)) {
        const t = this.#chosen(sub, [...(ofPinned ? entries : []), ...more]);
        if (t !== null && t.changed) yield* this.#pin(sub, t.kept.entries, t.kept.aside);
        this.#seenBeside(sub, from);
        // (who was read behind on the chain pinned, or keeping none of it: brought it, as below; never re-upload an already-retired chain to a keeper that does not hold it)
        const now = this.#pinned.get(sub) ?? [];
        if (behind || (entries.length === 0 && !isRetiredChain(now))) {
          if (stations) yield* this.#bringPinned(sub, now, heard);
          else this.#env.runner.fork(Effect.ignore(this.#env.cloud(sub, "POST", PATH, { entries: now })));
        }
      } else if (grows) {
        if (entries.length > pinned.length) yield* this.#pin(sub, entries);
        this.#seenBeside(sub, from);
      } else if (pinned.length > 0) {
        // (none of it, behind on it, or a chain of another genesis: told as `#seenBeside` says)
        this.#seenBeside(sub, from);
        if (behind || (entries.length === 0 && !isRetiredChain(pinned))) {
          // (the cloud, or the stations, lost it, never had it, or are behind on it: brought back)
          if (stations) yield* this.#bringPinned(sub, pinned, heard);
          // (forked, never waited on: what the cloud keeps is for the devices from before, and counts for nothing here)
          else this.#env.runner.fork(Effect.ignore(this.#env.cloud(sub, "POST", PATH, { entries: pinned })));
        }
      } else if (
        holdsActive
        && stations
        && entries.length > 0
        && this.#tofuWal.get(sub)?.root === entryHash(entries[0]!)
        && this.#tofuWal.get(sub)?.stage !== "cleanup_pending"
        && !this.#hasCompetingCandidate(sub, entryHash(entries[0]!))
      ) {
        // Station-confirmed recovery for an in-flight `beginBatch` WAL: merge ONLY chains from THIS station read
        // (`stationChains`, never cached cloud fallback entries in `#candidates`) under `personRules` so cloud/cached
        // state can veto via `#hasCompetingCandidate` but can NEVER supply station commit proof. Promote only when the
        // live station chains prove the full batch tail or a fork-choice-dominating `device.remove` successor.
        const wal = this.#tofuWal.get(sub)!;
        let reconciled = entries;
        for (const cand of stationChains) {
          if (cand.length > 0 && entryHash(cand[0]!) === wal.root && !this.#isLeft(sub, cand) && checkChain(cand, sub) !== null) {
            reconciled = this.#mergeSameRoot(sub, wal.root, reconciled, cand);
          }
        }
        if (this.#walBatchCoveredBy(sub, wal.chain, reconciled)) {
          yield* this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
            const curWal = this.#tofuWal.get(sub);
            if (
              curWal === undefined
              || curWal.stage === "cleanup_pending"
              || curWal.root !== wal.root
              || (this.#pinned.get(sub)?.length ?? 0) > 0
              || this.#beginning.has(sub)
              || this.#hasCompetingCandidate(sub, curWal.root)
            ) {
              return;
            }
            yield* this.#pin(sub, reconciled);
            if (curWal.stage === "prepared" || curWal.stage === "publishing") {
              yield* Effect.ignore(this.#commitTofuWal(sub, { ...curWal, stage: "chain_taken" }));
            }
            this.#putSeen(sub, null);
            this.#candidates.delete(sub);
          }));
        } else {
          this.#putSeen(sub, reconciled, from.n);
        }
      } else if (
        holdsActive
        && entries.length > 0
        && !(stations && this.#preregClaimed(sub))
        && this.#cloudGenesis.get(sub) !== undefined
        && this.#myKey !== null
        && this.#cloudGenesis.get(sub)!.entry.sig?.key === this.#myKey
        && entryHash(this.#cloudGenesis.get(sub)!.entry) === entryHash(entries[0]!)
        && !this.#hasCompetingCandidate(sub, entryHash(entries[0]!))
      ) {
        // Confirmed recovery for an in-flight persisted genesis (`genesisAs`):
        // - When stations confirmed it (`stations === true`), or when the account genuinely has zero stations to ask
        //   (either `this.#env.stations === undefined` or `personalStations` reports 0 known/required/unasked stations
        //   with `reachedAnswered`), pin durably (clearing `genesisAs` once `keptAs` writes).
        // - When configured stations exist but are offline (`!stations && !noStations`), never auto-pin from Cloud alone
        //   and never mark our own pending root `outside`.
        const noStations =
          this.#env.stations === undefined
          || (
            (this.#env.stations.names?.(sub).length ?? 0) === 0
            && (this.#env.stations.words?.(sub).required.length ?? 0) === 0
            && (this.#env.stations.unasked?.(sub).length ?? 0) === 0
            && (this.#env.stations.reachedAnswered?.(sub) ?? true)
          );
        if ((stations || noStations) && (this.#pinned.get(sub)?.length ?? 0) === 0 && !this.#beginning.has(sub)) {
          yield* this.#pin(sub, entries);
          this.#putSeen(sub, null);
          this.#candidates.delete(sub);
        }
      } else {
        const evidenced = yield* this.#evidencedRoot(sub, entries, stationChains, stations, holdsActive);
        if (this.root(sub) !== null || this.#beginning.has(sub)) return;
        if (evidenced !== null) {
          yield* this.#pin(sub, evidenced.chain);
          this.#putSeen(sub, null);
          this.#candidates.delete(sub);
          if (evidenced.kind === "prereg") this.#clearCandidateCache(sub);
        } else if (holdsActive && entries.length > 0) {
          if (!(stations && this.#preregClaimed(sub))) this.#cloudSeen.delete(sub);
          this.#putSeen(sub, entries, from.n);
        } else if (stations && from.no !== null) {
          // Keep a verified chain from a 409 while the stations still have no copy.
          this.#putSeen(sub, this.#cloudSeen.get(sub) ?? null, from.n);
        }
      }
      // Told only when it changed: what is told retries the stations that refused this device, and each refusal brings
      // this same chain again (views/lock.ts heardRefused), so telling it unchanged would ask them again at once, endlessly.
      if (this.#stands(sub) !== was) this.#env.changed();
    });
  }

  /// Beside the chain pinned, what the person's stations say of another lock of theirs (`#seen`, `replaced`), each by
  /// its own latest word this run (`stations.words`: a read of it answered, or a refusal of this device telling what it
  /// keeps), whatever station spoke now (`from`; the cloud's, never). Anyone can sign a genesis and any station or the
  /// cloud can serve one, and only the signatures of the devices on a lock decide, so one station's word is no word of
  /// theirs: `replaced` only where every station that may keep the lock said it keeps a lock of another genesis that
  /// holds and none said it keeps the one pinned (as after `stillfail lock reset` and a lock begun again elsewhere).
  /// One that keeps the one pinned, listed lately or not, says it was not; one that said nothing yet, or keeps nothing,
  /// holds it back. Those that may keep it are the ones the cloud lists lately, of every workspace of theirs (one this
  /// device does not ask now says nothing), and each station this device heard keeping the one pinned within
  /// KEEPER_SECS, listed or not: a cloud listing only some of them never decides it.
  #seenBeside(sub: string, from: Heard): void {
    const pinned = this.#pinned.get(sub) ?? [];
    const words = this.#env.stations?.words?.(sub);
    if (from.chains === null || pinned.length === 0 || words === undefined) return;
    const root = entryHash(pinned[0]!);
    const rejected = this.#rejectedTofu.get(sub);
    // (kept active by any station that said it, listed lately or not: noted as one that keeps it, for the reads to come;
    // a validly retired copy of `root` no longer counts as keeping it active so `replaced` can engage once migrated)
    const keepers = [...words.said].flatMap(([id, said]) => (said.some((c) => c.length > 0 && !this.#isLeft(sub, c) && rootOf(c) === root && !isValidRetired(c, sub)) ? [id] : []));
    const keeps = keepers.length > 0;
    // (the stations that may keep it: the cloud's view's seen lately, and each heard keeping it within KEEPER_SECS,
    // listed or not, so a cloud withholding one that keeps it holds `replaced` back; none of them, nothing decides it,
    // those that happened to speak this run never in their place)
    const noted = this.#keepersNoted(sub, root, keepers.map((id) => [id, words.at?.get(id) ?? null]));
    const ids = [...new Set([...words.required, ...noted.ids])];
    // (more of them than are kept: one not noted may keep it, so nothing decides it)
    let every = ids.length > 0 && !noted.full;
    let other: Entry[] | null = null;
    for (const id of ids) {
      let theirs = false;
      for (const c of words.said.get(id) ?? []) {
        if (c.length === 0 || this.#isLeft(sub, c)) continue;
        const r = rootOf(c);
        const ch = r !== root && !(rejected?.has(r) ?? false) ? checkChain(c, sub) : null;
        if (ch !== null && ch.retired !== true) {
          theirs = true;
          other = c;
        }
      }
      if (!theirs) every = false;
    }
    // (what they said, as it stands now: put as an act is, so no read begun before puts what it heard over it)
    if (keeps) this.#putSeen(sub, null);
    else if (every && other !== null) this.#putSeen(sub, other);
  }

  /// The stations heard keeping the lock of `root` within KEEPER_SECS, `now` (those whose latest word keeps it, each with
  /// when it said so; none known, now) noted among them, and written where that changed what is kept (a new one, a new
  /// root, or one heard again KEEPER_WRITE_SECS later), those past KEEPER_SECS let go. At most KEEPERS_MOST are kept, and
  /// one is never let go for another before its time: past them, a new one is not noted, and when that last was (`over`,
  /// kept with them) holds `replaced` back for KEEPER_SECS (`full`), so stations listed by the cloud, serving the pinned
  /// root to be noted, never take the place of one that keeps it, now or after a restart.
  #keepersNoted(sub: string, root: string, now: readonly (readonly [string, number | null])[]): { ids: string[]; full: boolean } {
    const at = Math.floor(this.#env.host.nowMs() / 1000);
    const had = this.#keepers.get(sub);
    const was = had?.root === root ? had.at : {};
    let changed = had?.root !== root && now.length > 0;
    const kept: Record<string, number> = {};
    for (const id of Object.keys(was)) if (at - was[id]! <= KEEPER_SECS) kept[id] = was[id]!;
    let full = false;
    for (const [id, said] of now) {
      const when = Math.min(said ?? at, at);
      const last = kept[id];
      if (at - when > KEEPER_SECS || (last !== undefined && last >= when)) continue;
      if (last === undefined && Object.keys(kept).length >= KEEPERS_MOST) {
        full = true;
        continue;
      }
      if (last === undefined || when - last >= KEEPER_WRITE_SECS) changed = true;
      kept[id] = when;
    }
    if (Object.keys(kept).length < Object.keys(was).length) changed = true;
    let over = had?.root === root ? had.over : undefined;
    if (full && (over === undefined || at - over >= KEEPER_WRITE_SECS)) {
      over = at;
      changed = true;
    }
    if (changed) {
      this.#keepers.set(sub, { root, at: kept, ...(over !== undefined ? { over } : {}) });
      // (what is written is what is noted as it is written, a newer note's write never undone by this one's)
      this.#env.runner.fork(Effect.ignore(Effect.suspend(() => this.#write(keepersAs(sub), utf8(JSON.stringify(this.#keepers.get(sub)))))));
    }
    return { ids: Object.keys(kept), full: over !== undefined && at - over <= KEEPER_SECS };
  }

  /// The stations heard keeping `sub`'s lock pinned, as kept (`keepersAs`), read once a run.
  #keepersKept(sub: string): Effect.Effect<void> {
    return Effect.map(this.#read(keepersAs(sub)), (kept) => {
      if (this.#keepers.has(sub)) return;
      const k = parseJson(kept) as { root?: unknown; at?: unknown } | null;
      const at: Record<string, number> = {};
      if (k !== null && typeof k === "object" && k.at !== null && typeof k.at === "object") {
        for (const [id, sec] of Object.entries(k.at as Record<string, unknown>)) if (typeof sec === "number" && Number.isFinite(sec)) at[id] = sec;
      }
      const over = (k as { over?: unknown } | null)?.over;
      this.#keepers.set(sub, { root: typeof k?.root === "string" ? k.root : "", at, ...(typeof over === "number" && Number.isFinite(over) ? { over } : {}) });
    });
  }

  /// The chain pinned brought to the stations where a read (`heard`, its best chain) showed none of it, or one behind on
  /// it (`#heard`): again only for a reason that changed since a station took it so, the head pinned moved on or the
  /// read showing something else (a station read alone as its link opened, behind). The same read again after it was
  /// taken is no reason: each read and each refusal brought it at once, endlessly, where what a station shows was
  /// not to change by it (round 24 of apps/mbui/e2e/locks-moved.ts, 2026-11-14: the root's person's new app, its old
  /// log shown as theirs, 878 POSTs in 91 s). Not taken, it is brought at the next read, as before.
  #bringPinned(sub: string, chain: Entry[], heard: readonly Entry[]): Effect.Effect<void> {
    if (chain.length === 0 || this.#bringing.has(sub)) return Effect.void;
    const why = `${hashOf(chain[chain.length - 1]!)} ${heard.length === 0 ? "-" : `${entryHash(heard[0]!)} ${hashOf(heard[heard.length - 1]!)}`}`;
    if (this.#brought.get(sub) === why) return Effect.void;
    this.#bringing.add(sub);
    return Effect.ensuring(
      Effect.ignore(Effect.tap(this.#env.stations!.bring(sub, chain), (took) => Effect.sync(() => {
        if (typeof took === "number" && took > 0) this.#brought.set(sub, why);
      }))),
      Effect.sync(() => { this.#bringing.delete(sub); }),
    );
  }

  /// Whether `entries` (a chain that holds, heard of the stations by a device with none pinned) is its person's lock as
  /// joining would have it: this device's key stands on it under this device's id, and some entry of it is signed by a
  /// key a device that vouches for this one said in a workspace's lock (`vouchers`: those of the person's own up its
  /// lineage there). That suffices: an entry signed by a device one trusts as its person's
  /// shows that device took this chain as their lock, and only devices on a chain add to it. Not the entry that put this
  /// device on: a sibling on the chain may have been the one to add it. A chain's ids are only what its entries say (this
  /// device's key is no secret, anyone could make a chain naming it); the key that signed is what is checked. One pinned
  /// already is never left this way.
  #putOnBy(sub: string, entries: readonly Entry[]): Effect.Effect<boolean> {
    const env = this.#env;
    return Effect.gen({ self: this }, function* () {
      const vouchers = env.vouchers?.(sub);
      const chain = checkChain(entries, sub);
      const slot = this.#prereg.get(sub);
      const claimedKey = slot?.claimed === true ? slot.key : null;
      const mine = (this.#myKey !== null ? chain?.devices.get(this.#myKey) : undefined)
        ?? (claimedKey !== null ? chain?.devices.get(claimedKey) : undefined);
      if (vouchers === undefined || vouchers.size === 0 || mine === undefined) return false;
      const id = yield* Effect.orElseSucceed(env.device(), () => null);
      if (mine.id !== id) return false;
      return entries.some((e) => typeof e.sig?.key === "string" && vouchers.has(e.sig.key));
    });
  }

  /// Chain-derived active personal signer key for `sub`: chooses from `{ claimedPreReg(sub), #myKey }` whichever is on
  /// `sub`'s currently pinned chain (newest entry if both appear on the chain). Never returns an unclaimed pre-reg key.
  #keyOf(sub: string): string | null {
    const slot = this.#prereg.get(sub);
    const claimedKey = slot?.claimed === true ? slot.key : null;
    const pinned = this.#pinned.get(sub) ?? [];
    if (pinned.length > 0) {
      const chain = checkChain(pinned, sub);
      if (chain !== null) {
        const hasMain = this.#myKey !== null && chain.devices.has(this.#myKey);
        const hasClaimed = claimedKey !== null && chain.devices.has(claimedKey);
        if (hasMain && hasClaimed) {
          for (let i = pinned.length - 1; i >= 0; i--) {
            const e = pinned[i]!;
            const said = e.kind === "genesis" ? (e.body as J)?.device : e.kind === "device" ? e.body : null;
            if (said?.key === claimedKey) return claimedKey;
            if (said?.key === this.#myKey) return this.#myKey;
          }
        }
        if (hasClaimed) return claimedKey;
        if (hasMain) return this.#myKey;
      }
      return claimedKey ?? this.#myKey;
    }
    return this.#myKey;
  }

  /// Secure-storage key name holding the 32-byte Ed25519 seed for `#keyOf(sub)`.
  #secretKeyOf(sub: string): string {
    const slot = this.#prereg.get(sub);
    const active = this.#keyOf(sub);
    if (slot?.claimed === true && active === slot.key && slot.key !== this.#myKey) {
      return preregSecretAs(sub);
    }
    return KEY;
  }

  /// The lock pinned with `brought` kept (src/lock-keep.ts): the chain the rules choose among it, what is aside and
  /// what was brought; null where they find none (the chain pinned does not hold by them), or where it would go over to
  /// a branch reviving what the pinned chain took off (shared/revocations.ts), whoever brought it.
  #chosen(sub: string, brought: Entry[]): ReturnType<typeof keep> | null {
    const pinned = this.#pinned.get(sub) ?? [];
    if (pinned.length === 0) return null;
    try {
      const t = keep({ entries: pinned, aside: this.#aside.get(sub) ?? [] }, brought, personRules(sub, entryHash(pinned[0]!)));
      // (never over to a branch bringing back a device or web page the pinned chain took off: shared/revocations.ts)
      return t.moved && !preservesRevocations(pinned, t.kept.entries, (e) => entryHash(e as Entry)) ? null : t;
    } catch {
      return null;
    }
  }

  /// What is held of `sub`'s lock: the chain pinned and one seen that does not go on from it, by their last entries.
  #stands(sub: string): string {
    const last = (c: Entry[] | undefined) => (c === undefined || c.length === 0 ? "" : `${c.length}:${entryHash(c[c.length - 1]!)}`);
    return `${last(this.#pinned.get(sub))}|${last(this.#seen.get(sub))}`;
  }

  /// `entries` pinned, and `aside` kept beside them (by default what was aside, where it is of the same lock and off
  /// them): what is aside written first, so that a chain written is never without what it moved off (what is aside is
  /// read less what is on the chain).
  #pin(sub: string, entries: Entry[], aside?: Entry[]): Effect.Effect<void, CoreError> {
    this.#unheldOf.delete(sub);
    const was = this.#pinned.get(sub) ?? [];
    const same = was[0] !== undefined && entries[0] !== undefined && entryHash(was[0]) === entryHash(entries[0]);
    const on = new Set(entries.map(hashOf));
    const had = this.#aside.get(sub) ?? [];
    const off = aside ?? (same ? had.filter((e) => !on.has(hashOf(e))) : []);
    this.#pinned.set(sub, entries);
    this.#aside.set(sub, off);
    this.#cloudSeen.delete(sub);
    const pinnedRoot = entries[0] === undefined ? null : entryHash(entries[0]);
    if (pinnedRoot !== null && this.#nonCasHead.get(sub)?.cloudRoot === pinnedRoot) {
      this.#clearNonCasHead(sub);
    }
    const activeWal = this.#tofuWal.get(sub);
    if (activeWal !== undefined && pinnedRoot !== null && activeWal.root !== pinnedRoot) {
      this.#env.runner.fork(this.retireTofuWal(sub));
    }
    const slot = this.#prereg.get(sub);
    if (slot !== undefined && slot.claimed !== true && entries.length > 0 && checkChain(entries, sub)?.devices.has(slot.key) === true) {
      const claimed: PreRegMeta = { ...slot, claimed: true };
      this.#prereg.set(sub, claimed);
      this.#env.runner.fork(Effect.ignore(this.#write(preregMetaAs(sub), utf8(JSON.stringify(claimed)))));
    }
    const pending = this.#pending.get(sub) ?? [];
    if (pending.some((x) => on.has(hashOf(x.entry)))) {
      this.#putPending(sub, pending.filter((x) => !on.has(hashOf(x.entry))));
    }
    // (what is written is what is pinned as it is written: another pin made while this one waited on the disk is newer,
    // and a write of what this one pinned after it would leave the device keeping an older chain than it holds)
    const kept = (key: string, of: Map<string, Entry[]>) => Effect.mapError(Effect.suspend(() => {
      const now = of.get(sub) ?? [];
      return this.#write(key, now.length === 0 ? null : utf8(JSON.stringify(now)));
    }), asCoreError);
    const keptAside = off.length === had.length && off.every((e, i) => e === had[i]) ? Effect.void : kept(asideAs(sub), this.#aside);
    // Roll back in-memory pin on disk write failure ONLY when pinning our own pending genesis (either initial creation
    // with `was.length === 0`, or explicit `restart()` transitioning directly from `pendingGen.replace` to
    // `pendingGen.entry`), NEVER for extensions or revocations on an already-pinned chain (so a disk error can never
    // restore revoked local membership). Only clear persisted pending genesis AFTER `keptAs` is durably written, and
    // never while still pinned on the old root that a pending `restart` is replacing.
    const pendingGen = this.#cloudGenesis.get(sub);
    const rollbackPendingGenesis =
      pendingGen !== undefined
      && entries.length > 0
      && entryHash(entries[0]!) === entryHash(pendingGen.entry)
      && (was.length === 0 || (pendingGen.replace !== null && entryHash(was[0]!) === pendingGen.replace));
    const writePin = Effect.andThen(keptAside, kept(keptAs(sub), this.#pinned));
    const pinnedWrite = rollbackPendingGenesis
      ? Effect.tapError(writePin, () => Effect.sync(() => {
        if (this.#pinned.get(sub) === entries) {
          if (was.length === 0) this.#pinned.delete(sub);
          else this.#pinned.set(sub, was);
          if (had.length === 0) this.#aside.delete(sub);
          else this.#aside.set(sub, had);
        }
      }))
      : writePin;
    return Effect.andThen(
      Effect.andThen(pinnedWrite, Effect.gen({ self: this }, function* () {
        if (pinnedRoot === null || this.root(sub) !== pinnedRoot) return;
        yield* this.#updateJoinRoots(sub, (r) => r.from === pinnedRoot && r.root !== pinnedRoot ? r : null);
        const claim = this.#prereg.get(sub);
        if (claim?.claimed && claim.claimedRoot && claim.claimedRoot !== pinnedRoot && this.root(sub) === pinnedRoot
          && checkChain(this.#pinned.get(sub) ?? [], sub)?.devices.has(claim.key) === false) {
          yield* Effect.mapError(this.#write(preregMetaAs(sub), null), asCoreError);
          if (this.#prereg.get(sub) === claim) {
            this.#prereg.delete(sub);
            this.#clearCandidateCache(sub);
          }
        }
      })),
      Effect.suspend(() => {
        const pendingGen = this.#cloudGenesis.get(sub);
        if (pendingGen === undefined) return Effect.void;
        const nowRoot = this.root(sub);
        if (nowRoot !== null && (pendingGen.replace === null || nowRoot !== pendingGen.replace)) {
          return this.#clearPendingGenesis(sub);
        }
        return Effect.void;
      }),
    );
  }

  /// `roots` kept as left behind (beside the pinned chain, its write failing as the pin's does), never the root of the
  /// chain pinned now: one begun again in the same second, by the same device, is the same.
  #leave(sub: string, roots: string[]): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const now = this.root(sub);
      const had = this.#left.get(sub) ?? (this.#loaded.has(sub) ? new Set<string>() : yield* this.#leftKept(sub));
      const left = new Set([...had, ...roots].filter((r) => r !== now));
      this.#left.set(sub, left);
      if (left.size === had.size && [...left].every((r) => had.has(r))) return;
      yield* Effect.mapError(this.#write(leftAs(sub), utf8(JSON.stringify([...left]))), asCoreError);
    });
  }

  /// This device's signer, where it has one of the form a chain keeps.
  #mySignKey(): string | null {
    const k = this.#env.signKey?.() ?? null;
    return k !== null && SIGN_KEY.test(k) ? k : null;
  }

  /// What the chain pinned here last said of each device still on it, by its key: the last entry naming the key (the
  /// genesis's `device`, or a `device` entry).
  #lastSaid(sub: string): Map<string, { device: Device; said: J }> {
    const entries = this.#pinned.get(sub) ?? [];
    const chain = checkChain(entries, sub);
    const out = new Map<string, { device: Device; said: J }>();
    if (chain === null) return out;
    for (const e of entries) {
      const said = e.kind === "genesis" ? (e.body as J)?.device : e.kind === "device" ? e.body : null;
      const d = typeof said?.key === "string" ? chain.devices.get(said.key) : undefined;
      if (d !== undefined) out.set(d.key, { device: d, said });
    }
    return out;
  }

  /// The keys the person's devices on the chain pinned here sign workspaces' locks with, as each one's last entry says
  /// it, by the device's id (its base key, what a workspace's lock goes by); a device whose last entry says none, or one
  /// not of the form, has none.
  signKeys(sub: string): Map<string, { sign_key: string; label: string }> {
    const out = new Map<string, { sign_key: string; label: string }>();
    for (const { device, said } of this.#lastSaid(sub).values()) {
      const k = said?.sign_key;
      if (typeof k === "string" && SIGN_KEY.test(k)) out.set(device.id, { sign_key: k, label: device.label });
    }
    return out;
  }

  /// With the seed in hand for something else: this device said again on the chain with the key it signs workspaces'
  /// locks with, where its entry lacks it or names another (the rules take a device entry for a key on the chain as that
  /// device said again). Nothing more is asked of the person; a failure only leaves it unsaid until the next time.
  /// And then the bindings of moved workspaces this device is to say (`#addBinds`), with the same seed.
  #restate(sub: string, seed: Uint8Array, within?: Asked): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const myKey = this.#keyOf(sub);
      const mine = myKey === null ? undefined : this.#lastSaid(sub).get(myKey);
      if (mine !== undefined && this.#mySignKey() === null && this.#env.signerReady?.() === true) {
        yield* Effect.ignore(this.#env.makeSignKey?.() ?? Effect.void);
      }
      const signKey = this.#mySignKey();
      if (signKey === null || mine === undefined || mine.said?.sign_key === signKey) {
        yield* this.#addBinds(sub, seed, within);
        return;
      }
      const { key, id, label } = mine.device;
      yield* Effect.ignore(this.#append(sub, seed, "device", { key, id, label, sign_key: signKey }, true, within), { log: "Unhandled", message: "personal lock: this device said again" });
      yield* this.#addBinds(sub, seed, within);
    });
  }

  /// With the seed in hand for something the person does: in each moved workspace where the chain as it moved bound
  /// them to no log and this device is an own app of theirs it names, `bind` said on their log (views/lock.ts
  /// `bindsFor`; the lead, 2026-11-14: what they did for themselves before the move, they do after it with the one ask it
  /// took then, nothing more asked and nobody else involved). A failure leaves it for the next ask.
  #addBinds(sub: string, seed: Uint8Array, within?: Asked): Effect.Effect<void> {
    const binds = this.#env.binds;
    if (binds === undefined) return Effect.void;
    return Effect.gen({ self: this }, function* () {
      for (const b of yield* binds(sub)) {
        const said = Effect.flatMap(this.#turn(sub).withPermits(1)(this.#state(sub, seed, b.ws, b.make, within)), (rest) => rest);
        yield* Effect.ignore(said, { log: "Unhandled", message: "personal lock: a binding said" });
      }
    });
  }

  /// Whether this device is on `sub`'s chain pinned here and its last entry there does not say the signer it keeps (one
  /// from before signers were said, naming another, or on an app that has not created a workspace lock signer yet):
  /// where a workspace's chain moved or uses the personal lock for vaults, its state names the device by that signer
  /// alone, so it is no signer there, its vaults closed to it, until `#restate` or `confirmSigner` says it.
  signerUnsaid(sub: string): boolean {
    const signKey = this.#mySignKey();
    const myKey = this.#keyOf(sub);
    const mine = myKey === null ? undefined : this.#lastSaid(sub).get(myKey);
    if (mine === undefined) return false;
    if (signKey !== null) return mine.said?.sign_key !== signKey;
    return this.#env.signerReady?.() === true;
  }

  /// This device said again on `sub`'s chain with its signer, by itself, the person asked once (`reason`): what `#restate`
  /// does as it rides on another ask, for a device whose person asks nothing else of it (views/vault.ts `whyNot`, the call
  /// `lock.confirmSigner`). Nothing where it is said already.
  confirmSigner(sub: string, reason: string): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      if (!this.signerUnsaid(sub)) return null;
      const seed = yield* this.#unseal(sub, reason);
      const within = this.asked();
      // (what lost its place signed again first, with the seed in hand: it may have said this device again already)
      yield* this.#signAgain(sub, seed, within);
      const myKey = this.#keyOf(sub);
      const mine = myKey === null ? undefined : this.#lastSaid(sub).get(myKey);
      if (mine === undefined) {
        yield* this.#addBinds(sub, seed, within);
        yield* this.#addApproved(sub, seed, within);
        return null;
      }
      if (this.#mySignKey() === null) yield* Effect.ignore(this.#env.makeSignKey?.() ?? Effect.void);
      const signKey = this.#mySignKey();
      if (signKey === null) return yield* Effect.fail(new CoreError("personal_no_key", noKeyText(this.#env.host)));
      // (said meanwhile, as the person was asked, or as what lost its place was signed again)
      if (mine.said?.sign_key === signKey) {
        yield* this.#addBinds(sub, seed, within);
        yield* this.#addApproved(sub, seed, within);
        return null;
      }
      const { key, id, label } = mine.device;
      yield* this.#append(sub, seed, "device", { key, id, label, sign_key: signKey }, false, within);
      yield* this.#addBinds(sub, seed, within);
      yield* this.#addApproved(sub, seed, within);
      return null;
    });
  }

  /// Replace `sub`'s personal lock via 24-word recovery using ONE atomic Cloud CAS `replace` batch
  /// (`[genesis, seq1RecoverySucceeds]`) with a crash-safe WAL (`recoveryWalAs(sub)`) persisted BEFORE Cloud CAS
  /// (Opus P1-1 / Astra #4). Never persists raw recovery entropy or words. Replays the exact WAL batch on lost Cloud
  /// response so no orphan root is ever created.
  replaceWithRecoveryBatch(
    sub: string,
    reason: string,
    opts: {
      ws: string;
      oldRoot: string;
      cloudReplaceTarget?: string;
      wsTag: string;
      recoveryPub: string;
      recoverySeed: Uint8Array;
      succeedsRoots: readonly string[];
      oldChain?: readonly Entry[];
      retireReason?: string;
      signGenesis: (deviceKey: string) => { pub: string; sig: string };
      signPub: (newGenesis: string) => string;
      signSucceed: (prevRoot: string, newGenesis: string) => string;
    },
  ): Effect.Effect<{ newRoot: string; entries: Entry[]; retiredDelivered: boolean }, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const replaceTarget = opts.cloudReplaceTarget ?? opts.oldRoot;
      const buildRetiredChain = (oldChain: readonly Entry[] | undefined, successorRoot: string): Entry[] | undefined => {
        if (!this.personRetireServed(sub) || !oldChain || oldChain.length === 0) return undefined;
        const foldedOld = checkChain(oldChain, sub);
        if (foldedOld === null || foldedOld.retired === true || foldedOld.genesisRecoveryPub !== opts.recoveryPub) return undefined;
        const oRoot = entryHash(oldChain[0]!);
        if (!/^[0-9a-f]{64}$/.test(successorRoot) || successorRoot === oRoot) return undefined;
        const last = oldChain[oldChain.length - 1]!;
        const body: Record<string, unknown> = {
          by: "recovery",
          successor: successorRoot,
          ...(opts.retireReason ? { reason: opts.retireReason.slice(0, 120) } : {}),
        };
        const base = {
          v: 1 as const,
          ws: personOf(sub),
          seq: last.seq + 1,
          prev: entryHash(last),
          at: Math.max(Math.floor(this.#env.host.nowMs() / 1000), last.at),
          kind: "chain.retire",
          body,
        };
        const retireEntry: Entry = {
          ...base,
          sig: { key: opts.recoveryPub, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(base)), opts.recoverySeed)) },
        };
        const retiredChain = [...oldChain, retireEntry];
        return checkChain(retiredChain, sub)?.retired === true ? retiredChain : undefined;
      };
      // Check for an existing persisted RecoveryWal for this exact (oldRoot, replaceTarget, ws) to replay idempotently
      // after a crash or lost Cloud response (no duplicate root created; zero raw entropy persisted).
      let wal = this.#recoveryWal.get(sub) ?? null;
      if (wal === null) {
        const raw = yield* Effect.orElseSucceed(this.#read(recoveryWalAs(sub)), () => null);
        if (raw !== null) {
          try {
            const parsed = JSON.parse(fromUtf8(raw)) as RecoveryWal;
            if (parsed && parsed.v === 1 && parsed.sub === sub && Array.isArray(parsed.entries) && parsed.entries.length >= 1) {
              wal = parsed;
              this.#recoveryWal.set(sub, wal);
            }
          } catch {
            // Corrupt WAL ignored; fresh batch will be built.
          }
        }
      }
      let batchEntries: Entry[];
      let newRoot: string;
      let retiredChain: Entry[] | undefined;
      if (
        wal !== null
        && wal.oldRoot === opts.oldRoot
        && (wal.cloudReplaceTarget ?? wal.oldRoot) === replaceTarget
        && wal.ws === opts.ws
        && checkChain(wal.entries, sub) !== null
      ) {
        batchEntries = wal.entries;
        newRoot = wal.newRoot;
        retiredChain = wal.retiredChain ?? buildRetiredChain(opts.oldChain, newRoot);
      } else {
        const { id: key, seed: made } = yield* this.#madeKey(reason);
        const id = yield* this.#env.device();
        const seed = made ?? (yield* this.#unsealKey(KEY, reason));
        try {
          if (this.#mySignKey() === null) yield* Effect.ignore(this.#env.makeSignKey?.() ?? Effect.void);
          const signKey = this.#mySignKey();
          const label = this.#env.label();
          const deviceBody: Record<string, unknown> = {
            key,
            id,
            label,
            ...(signKey !== null && SIGN_KEY.test(signKey) ? { sign_key: signKey } : {}),
          };
          const genesisBody: Record<string, unknown> = {
            sub,
            device: deviceBody,
            ...(this.personRetireServed(sub) ? { recovery_pub: opts.signGenesis(key) } : {}),
          };
          const genesis = this.#entry(sub, seed, key, "genesis", genesisBody, []);
          newRoot = entryHash(genesis);
          const uniqueRoots = [...new Set([opts.oldRoot, ...opts.succeedsRoots].filter((r) => /^[0-9a-f]{64}$/.test(r) && r !== newRoot))].slice(0, 8);
          const seq1Body: Record<string, unknown> = {
            key,
            id,
            label,
            ...(signKey !== null && SIGN_KEY.test(signKey) ? { sign_key: signKey } : {}),
            recovery_pub: { t: opts.wsTag, pub: opts.recoveryPub, sig: opts.signPub(newRoot) },
            ...(uniqueRoots.length > 0
              ? {
                  recovery_succeeds: {
                    t: opts.wsTag,
                    roots: uniqueRoots.map((r) => ({ root: r, sig: opts.signSucceed(r, newRoot) })),
                  },
                }
              : {}),
          };
          const seq1 = this.#entry(sub, seed, key, "device", seq1Body, [genesis]);
          batchEntries = [genesis, seq1];
        } finally {
          seed.fill(0);
        }
        retiredChain = buildRetiredChain(opts.oldChain, newRoot);
        wal = {
          v: 1,
          sub,
          ws: opts.ws,
          oldRoot: opts.oldRoot,
          cloudReplaceTarget: replaceTarget,
          newRoot,
          entries: batchEntries,
          ...(retiredChain !== undefined ? { retiredChain, retiredOldRoot: opts.oldRoot } : {}),
          stage: "prepared",
        };
        // Persist WAL (including pre-signed `retiredChain`, zero raw entropy) BEFORE Cloud CAS (fail closed on storage error).
        yield* Effect.mapError(this.#write(recoveryWalAs(sub), utf8(JSON.stringify(wal))), asCoreError);
        this.#recoveryWal.set(sub, wal);
      }
      // Submit ONE atomic `replace` batch `[genesis, seq1]` to Cloud Account DO (skip if WAL already reached `retire_pending`).
      if (wal.stage !== "retire_pending") {
        const casRes = yield* Effect.result(
          Effect.flatMap(
            Effect.timeoutOption(
              this.#env.cloud(sub, "POST", PATH, { entries: batchEntries, cas: true, replace: replaceTarget }),
              CLOUD_WRITE_MS, // timer: bounded deadline on atomic recovery replace CAS
            ),
            (o) => (o._tag === "Some" ? Effect.succeed(o.value) : Effect.fail(cloudSilent())),
          ),
        );
        if (casRes._tag === "Failure") {
          // On uncertain transport error, verify via Cloud GET whether our exact batch committed before failing.
          if (isUncertainCloudTransport(casRes.failure)) {
            const got = yield* Effect.orElseSucceed(
              Effect.timeoutOption(this.#env.cloud(sub, "GET", PATH, null), 3_000),
              () => ({ _tag: "None" as const }),
            );
            const cloudEntries = got._tag === "Some" && Array.isArray((got.value as J)?.entries) ? ((got.value as J).entries as Entry[]) : [];
            if (cloudEntries.length >= batchEntries.length && rootOf(cloudEntries) === newRoot && checkChain(cloudEntries, sub) !== null) {
              batchEntries = cloudEntries;
            } else {
              return yield* Effect.fail(casRes.failure);
            }
          } else {
            // Definitive Cloud refusal (e.g. 409 lock_exists because active root changed): clear WAL so caller retries cleanly.
            if (casRes.failure.code === "lock_exists" || casRes.failure.code === "lock_conflict" || casRes.failure.code === "lock_refused") {
              this.#recoveryWal.delete(sub);
              yield* Effect.ignore(this.#write(recoveryWalAs(sub), null));
            }
            return yield* Effect.fail(casRes.failure);
          }
        }
      }
      // Cloud CAS confirmed: pin locally, clear nonCasHead, leave old root(s).
      this.#clearNonCasHead(sub);
      yield* this.#pin(sub, batchEntries);
      const leaveRoots = replaceTarget !== opts.oldRoot ? [opts.oldRoot, replaceTarget] : [opts.oldRoot];
      yield* this.#leave(sub, leaveRoots);
      this.#putSeen(sub, null);
      // P1-3: Reliably deliver pre-signed `retiredChain` to Cloud (`root: oldRoot, reconcile: true`) + stations before
      // clearing WAL; if Cloud fails transiently, persist `stage: "retire_pending"` so subsequent retries complete it.
      let retiredDelivered = false;
      if (retiredChain !== undefined && retiredChain.length > 0) {
        const retRoot = entryHash(retiredChain[0]!);
        const retireRes = yield* Effect.result(
          Effect.flatMap(
            Effect.timeoutOption(
              this.#env.cloud(sub, "POST", PATH, { entries: retiredChain, cas: true, root: retRoot, reconcile: true }),
              CLOUD_WRITE_MS,
            ),
            (o) => (o._tag === "Some" ? Effect.succeed(o.value) : Effect.fail(cloudSilent())),
          ),
        );
        this.#env.stations?.carry?.(sub, retiredChain);
        if (retireRes._tag === "Success") {
          retiredDelivered = true;
          this.#recoveryWal.delete(sub);
          yield* Effect.ignore(this.#write(recoveryWalAs(sub), null));
        } else {
          const pendingWal: RecoveryWal = { ...wal, retiredChain, retiredOldRoot: retRoot, stage: "retire_pending" };
          this.#recoveryWal.set(sub, pendingWal);
          yield* Effect.ignore(this.#write(recoveryWalAs(sub), utf8(JSON.stringify(pendingWal))));
        }
      } else {
        this.#recoveryWal.delete(sub);
        yield* Effect.ignore(this.#write(recoveryWalAs(sub), null));
      }
      // P1-4: Wait with a bounded timeout for `bring` to deliver the new root to reachable stations BEFORE returning
      // so the immediately following `PUT /vault/boxes` does not race ahead of station lock delivery.
      if (this.#env.stations?.bring) {
        yield* Effect.ignore(
          Effect.timeoutOption(this.#env.stations.bring(sub, batchEntries, this.asked()), 3_000),
          { log: "Unhandled", message: "personal lock bring after recovery batch" },
        );
      } else {
        this.#env.stations?.carry?.(sub, batchEntries);
      }
      this.#env.changed();
      return { newRoot, entries: batchEntries, retiredDelivered };
    }));
  }

  /// Phase 2 `chain.retire { by: "recovery", successor }` writer (#11352): signs a terminal retirement entry on
  /// `oldChain` using the immutable genesis recovery key (`genesis_recovery_pub`), submits it to Cloud
  /// (`root: oldRoot, reconcile: true`) and forwards to reachable stations. Requires `personRetireServed(sub)` and
  /// `oldChain`'s `genesisRecoveryPub === recoveryPub`.
  retireOldRootByRecovery(
    sub: string,
    oldChain: readonly Entry[],
    recoverySeed: Uint8Array,
    recoveryPub: string,
    successorRoot: string,
    reason?: string,
  ): Effect.Effect<boolean, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.personRetireServed(sub) || oldChain.length === 0) return false;
      const foldedOld = checkChain(oldChain, sub);
      if (foldedOld === null || foldedOld.retired === true) return false;
      if (foldedOld.genesisRecoveryPub !== recoveryPub) return false;
      const oldRoot = entryHash(oldChain[0]!);
      if (!/^[0-9a-f]{64}$/.test(successorRoot) || successorRoot === oldRoot) return false;
      const last = oldChain[oldChain.length - 1]!;
      const body: Record<string, unknown> = {
        by: "recovery",
        successor: successorRoot,
        ...(reason ? { reason: reason.slice(0, 120) } : {}),
      };
      const base = {
        v: 1 as const,
        ws: personOf(sub),
        seq: last.seq + 1,
        prev: entryHash(last),
        at: Math.max(Math.floor(this.#env.host.nowMs() / 1000), last.at),
        kind: "chain.retire",
        body,
      };
      const retireEntry: Entry = {
        ...base,
        sig: { key: recoveryPub, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(base)), recoverySeed)) },
      };
      const retiredChain = [...oldChain, retireEntry];
      if (checkChain(retiredChain, sub)?.retired !== true) return false;
      // Submit to Cloud (`root: oldRoot, reconcile: true`) — works whether `oldRoot` is archived or still active.
      yield* Effect.ignore(
        Effect.timeoutOption(
          this.#env.cloud(sub, "POST", PATH, { entries: retiredChain, cas: true, root: oldRoot, reconcile: true }),
          CLOUD_WRITE_MS, // timer: bounded deadline on chain.retire Cloud submit
        ),
        { log: "Unhandled", message: "personal lock chain.retire cloud submit" },
      );
      // Fast-path forward to reachable stations.
      this.#env.stations?.carry?.(sub, retiredChain);
      return true;
    });
  }

  /// Record per-workspace 24-word recovery attestation (`recovery_pub` and/or `recovery_succeeds`) on `sub`'s pinned
  /// personal lock via Cloud CAS (`kind: "device"` self-update, backward-compatible with older nodes). Idempotent:
  /// returns immediately without unsealing when `opts.pub` and all `opts.succeeds` roots are already recorded.
  /// Respects the aggregate 16-root rule limit and chunks `recovery_succeeds` into batches of at most 8 items per
  /// entry so serialized entries always stay well below Cloud's 4,096-byte personal-lock entry limit.
  recordRecovery(
    sub: string,
    reason: string,
    opts: {
      wsTag: string;
      pub: string;
      sig: string;
      succeeds?: { root: string; sig: string }[];
    },
  ): Effect.Effect<void, CoreError> {
    const MAX_SUCCEEDS_TOTAL = 16;
    const MAX_SUCCEEDS_PER_ENTRY = 8;
    return Effect.gen({ self: this }, function* () {
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const computeDelta = () => {
        const cur = this.chain(sub);
        const curPub = cur?.recoveryPubs?.[opts.wsTag];
        if (curPub !== undefined && curPub !== opts.pub) {
          return { needPub: false, missingSuc: [] as { root: string; sig: string }[], conflict: true };
        }
        const curSuc = new Set((cur?.recoverySucceeds?.[opts.wsTag] ?? []).map((x) => x.root));
        const budget = Math.max(0, MAX_SUCCEEDS_TOTAL - curSuc.size);
        const missingSuc = (opts.succeeds ?? []).filter((x) => !curSuc.has(x.root)).slice(0, budget);
        return { needPub: curPub === undefined, missingSuc, conflict: false };
      };
      const before = computeDelta();
      if (before.conflict) {
        return yield* Effect.fail(new CoreError("personal_recovery_conflict", t("core-misc.vault.recoveryUnverified")));
      }
      if (!before.needPub && before.missingSuc.length === 0) return;
      const seed = yield* this.#unseal(sub, reason);
      try {
        const within = this.asked();
        yield* this.#signAgain(sub, seed, within);
        for (let batch = 0; batch < 4; batch++) {
          const after = computeDelta();
          if (after.conflict) {
            return yield* Effect.fail(new CoreError("personal_recovery_conflict", t("core-misc.vault.recoveryUnverified")));
          }
          if (!after.needPub && after.missingSuc.length === 0) return;
          const myKey = this.#keyOf(sub);
          const mine = myKey === null ? undefined : this.#lastSaid(sub).get(myKey);
          if (mine === undefined) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
          const signKey = this.#mySignKey() ?? mine.said?.sign_key;
          const { key, id, label } = mine.device;
          const body: Record<string, unknown> = {
            key,
            id,
            label,
            ...(typeof signKey === "string" && SIGN_KEY.test(signKey) ? { sign_key: signKey } : {}),
          };
          if (after.needPub) {
            body.recovery_pub = { t: opts.wsTag, pub: opts.pub, sig: opts.sig };
          }
          if (after.missingSuc.length > 0) {
            body.recovery_succeeds = { t: opts.wsTag, roots: after.missingSuc.slice(0, MAX_SUCCEEDS_PER_ENTRY) };
          }
          yield* this.#append(sub, seed, "device", body, false, within);
        }
      } finally {
        seed.fill(0);
      }
    });
  }

  /// With the seed in hand for something else: the person's devices that a device on the lock approved face to face in a
  /// workspace's lock, and that said there the key they would be on it with (`approved`), put on it, each as it comes
  /// (one put on, a device it approved comes next), at most APPROVED_AT_ONCE at a time. Nothing more is asked of the
  /// person; a failure only leaves the rest for the next time. Only downward, and only by the key that signed: the device
  /// that put one in is matched by its signing key, which only its holder signs with, against those the chain records
  /// (`signers`), never by its id, which a workspace's manager may write under a key of their own: a device of theirs
  /// carried onto the person's own lock would be trusted in the person's other workspaces and for their phone. Only one
  /// that will take the lock once on it (`signed`: the keys that signed it, this device's too): put on and not taking it,
  /// the stations would let it in once the lock is bound while it held itself as not let in. One whose id or key was
  /// ever on the lock is not put back this way: taken off, it stays off.
  #addApproved(sub: string, seed: Uint8Array, within?: Asked): Effect.Effect<void> {
    return this.#putApproved(sub, seed, within);
  }

  #putApproved(sub: string, seed: Uint8Array, within?: Asked): Effect.Effect<void> {
    const approved = this.#env.approved;
    if (approved === undefined) return Effect.void;
    return Effect.gen({ self: this }, function* () {
      for (let n = 0; n < APPROVED_AT_ONCE; n++) {
        const entries = this.#pinned.get(sub) ?? [];
        const chain = checkChain(entries, sub);
        if (chain === null) return;
        const ever = { ids: new Set<string>(), keys: new Set<string>() };
        const myKey = this.#keyOf(sub);
        const signed = new Set<string>(myKey === null ? [] : [myKey]);
        for (const e of entries) {
          const said = e.kind === "genesis" ? (e.body as J)?.device : e.kind === "device" ? e.body : null;
          if (typeof said?.id === "string") ever.ids.add(said.id);
          if (typeof said?.key === "string") ever.keys.add(said.key);
          if (typeof e.sig?.key === "string") signed.add(e.sig.key);
        }
        const signers = new Set([...this.signKeys(sub).values()].map((d) => d.sign_key));
        const d = approved(sub, { signers, signed, ever }).find((x) => !ever.ids.has(x.id) && !ever.keys.has(x.key) && SIGN_KEY.test(x.key));
        if (d === undefined) return;
        const { key, id, label, sign_key } = d;
        let failed = false;
        const put = this.#append(sub, seed, "device", { key, id, label, ...(sign_key !== undefined && SIGN_KEY.test(sign_key) ? { sign_key } : {}) }, true, within);
        yield* Effect.ignore(Effect.tapError(put, () => Effect.sync(() => void (failed = true))), { log: "Unhandled", message: "personal lock: a device approved in a workspace put on" });
        if (failed) return;
      }
    });
  }

  isLoaded(sub: string): boolean {
    return this.#loaded.has(sub);
  }

  standing(sub: string): Standing {
    const pinned = this.chain(sub);
    if (this.#seen.has(sub) && (this.#pinned.get(sub)?.length ?? 0) > 0) return "replaced";
    if (pinned !== null && (this.#pinned.get(sub)?.length ?? 0) > 0) {
      if (pinned.retired === true) return "outside";
      const myKey = this.#keyOf(sub);
      return myKey !== null && pinned.devices.has(myKey) ? "member" : "outside";
    }
    return this.#seen.has(sub) || this.#unheldOf.has(sub) ? "outside" : "none";
  }

  /// This device's key's id, made the first time, no one asked: keeping it takes no check, using it does.
  makeKey(): Effect.Effect<string, CoreError> {
    return Effect.map(this.#madeKey(null), (k) => k.id);
  }

  #clearFreshSeed(): void {
    if (this.#freshSeed !== null) {
      this.#freshSeed.seed.fill(0);
      this.#freshSeed = null;
    }
  }

  #putPendingGenesis(sub: string, val: { replace: string | null; entry: Entry }): Effect.Effect<void, CoreError> {
    return Effect.andThen(
      Effect.mapError(this.#write(genesisAs(sub), utf8(JSON.stringify(val))), asCoreError),
      Effect.sync(() => void this.#cloudGenesis.set(sub, val)),
    );
  }

  #clearPendingGenesis(sub: string): Effect.Effect<void> {
    this.#cloudGenesis.delete(sub);
    return Effect.ignore(this.#write(genesisAs(sub), null));
  }

  /// This device's key's id; made just now, its seed too: the person was asked once for that, and is not asked again to
  /// read what is in hand.
  /// One at a time (`#keying`): two made at once, the later's seed kept and the earlier's signing a genesis, the device
  /// would be on a lock by a key it no longer has. `quietly`: made for `beginQuietly`, which may forget it while nothing
  /// else took it up (`#keyFresh`); one given out again is no longer its to forget.
  #madeKey(reason: string | null, quietly = false): Effect.Effect<{ id: string; seed: Uint8Array | null }, CoreError> {
    const { host } = this.#env;
    return this.#keying.withPermits(1)(Effect.gen({ self: this }, function* () {
      if (this.#myKey !== null) {
        // (given out to one that goes by it; a quiet begin finding one made returns without it)
        if (!quietly) {
          this.#keyFresh = null;
          this.#clearFreshSeed();
        }
        return { id: this.#myKey, seed: null };
      }
      if (!host.appKeys || !host.secureSet) return yield* Effect.fail(new CoreError("personal_no_key", noKeyText(host)));
      if (reason !== null && host.secureAsk) yield* Effect.mapError(host.secureAsk(reason), (e) => CoreError.refused(e, "personal_no_key"));
      const seed = new Uint8Array(32);
      host.randomBytes(seed);
      yield* Effect.mapError(host.secureSet(KEY, seed, { user: true }), (e) => CoreError.refused(e, "personal_no_key"));
      const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
      yield* Effect.mapError(this.#write(KEY_ID, utf8(id)), asCoreError);
      this.#myKey = id;
      this.#keyFresh = quietly ? id : null;
      this.#clearFreshSeed();
      if (quietly) this.#freshSeed = { key: id, seed: seed.slice() };
      return { id, seed };
    }));
  }

  /// The key's seed: the person asked, as reading it takes.
  #unsealKey(storageKey: string, reason: string): Effect.Effect<Uint8Array, CoreError> {
    const { host } = this.#env;
    return Effect.gen(function* () {
      if (!host.secureGet) return yield* Effect.fail(new CoreError("personal_no_key", noKeyText(host)));
      const seed = yield* Effect.mapError(host.secureGet(storageKey, { user: true, reason }), (e) => CoreError.refused(e, "personal_no_key"));
      if (seed === null || seed.length !== 32) return yield* Effect.fail(new CoreError("personal_no_key", noKeyText(host)));
      return seed;
    });
  }

  /// The active key's seed for `sub` (either global `KEY` or claimed per-`sub` pre-reg key).
  #unseal(sub: string, reason: string): Effect.Effect<Uint8Array, CoreError> {
    return this.#unsealKey(this.#secretKeyOf(sub), reason);
  }

  /// A specific storage key's seed together with `extraKeys` in a single biometric prompt (`secureGetMany` when available).
  #unsealKeyWith(storageKey: string, reason: string, extraKeys: readonly string[]): Effect.Effect<{ seed: Uint8Array; extra: (Uint8Array | null)[] }, CoreError> {
    const { host } = this.#env;
    if (extraKeys.length === 0) return Effect.map(this.#unsealKey(storageKey, reason), (seed) => ({ seed, extra: [] }));
    return Effect.gen({ self: this }, function* () {
      if (host.secureGetMany) {
        const values = yield* Effect.mapError(host.secureGetMany([storageKey, ...extraKeys], { user: true, reason }), (e) => CoreError.refused(e, "personal_no_key"));
        const seed = values[0] ?? null;
        if (seed === null || seed.length !== 32) return yield* Effect.fail(new CoreError("personal_no_key", noKeyText(this.#env.host)));
        return { seed, extra: values.slice(1) };
      }
      const seed = yield* this.#unsealKey(storageKey, reason);
      const extra: (Uint8Array | null)[] = [];
      for (const k of extraKeys) {
        extra.push(yield* Effect.mapError(host.secureGet!(k, { user: true, reason }), (e) => CoreError.refused(e, "personal_no_key")));
      }
      return { seed, extra };
    });
  }

  /// The active key's seed for `sub` together with `extraKeys` in a single biometric prompt (`secureGetMany` when available).
  #unsealWith(sub: string, reason: string, extraKeys: readonly string[]): Effect.Effect<{ seed: Uint8Array; extra: (Uint8Array | null)[] }, CoreError> {
    return this.#unsealKeyWith(this.#secretKeyOf(sub), reason, extraKeys);
  }

  #entry(sub: string, seed: Uint8Array, key: string, kind: string, body: unknown, before: readonly Entry[] = this.#pinned.get(sub) ?? []): Entry {
    const last = before[before.length - 1];
    const e = { v: 1 as const, ws: personOf(sub), seq: before.length, prev: last ? entryHash(last) : null, at: Math.floor(this.#env.host.nowMs() / 1000), kind, body };
    return { ...e, sig: { key, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(entryHash(e)), seed)) } };
  }

  /// Serialize signing and Cloud CAS before forwarding the committed chain.
  #append(sub: string, seed: Uint8Array, kind: string, body: unknown, once = false, within?: Asked): Effect.Effect<null, CoreError> {
    const ahead = Effect.suspend((): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> => {
      return this.#signHere(sub, seed, kind, body, once, within, 0, null);
    });
    return Effect.flatMap(this.#turn(sub).withPermits(1)(ahead), (rest) => rest);
  }

  #turn(sub: string): ReturnType<typeof Semaphore.makeUnsafe> {
    let turn = this.#turns.get(sub);
    if (turn === undefined) this.#turns.set(sub, (turn = Semaphore.makeUnsafe(1)));
    return turn;
  }

  /// What is pending of `sub`'s lock now, put: kept to the bound, written beside the lock (forked: a failure to write
  /// leaves it held this run), the pages told.
  #putPending(sub: string, items: readonly Pending[]): void {
    const kept = failedRows(items);
    this.#pending.set(sub, kept);
    this.#env.runner.fork(Effect.ignore(this.#write(pendingAs(sub), kept.length === 0 ? null : utf8(JSON.stringify(kept))), { log: "Unhandled", message: "personal lock: pending kept" }));
    this.#env.changed();
  }

  /// What is pending of `sub`'s lock, as rows of a topic (`AdbPersonal` `pending`): what a person did, not the core's own.
  pending(sub: string): PendingRow[] {
    return this.pendingShown(sub).slice(-FAILED_MOST).map((x) => x.row);
  }

  /// The same, each with what it is (`item`): a workspace's `lock` topic says them beside its own (views/lock.ts
  /// `ownPendingRows`), one done in both once.
  pendingShown(sub: string): { item: Pending; row: PendingRow }[] {
    return [...(this.#pending.get(sub) ?? []), ...this.#lostStated(sub)].filter((x) => x.act !== null).map((item) => ({ item, row: pendingRow(item) }));
  }

  /// This device's statements the chain pinned left (kept aside) that are still to be signed again, the seed not in
  /// hand since (`#signAgain` signs them with the next act that has it, or lets them be): told as not in effect
  /// meanwhile, in the words of a pending one whose lock changed after it (`failedTrusted`), each by what the person did
  /// (`#shown`). One said already since, or decided since by this device's own later act, is not.
  #lostStated(sub: string): Pending[] {
    const pinned = this.#pinned.get(sub) ?? [];
    const aside = this.#aside.get(sub) ?? [];
    const myKey = this.#keyOf(sub);
    return aside.flatMap((e): Pending[] => {
      if (e.kind !== "ws" || e.sig?.key !== myKey || this.#handled.has(hashOf(e))) return [];
      const as = this.#shownOf(e);
      const id = this.#actsOf(e).at(-1)!;
      if (as === null || as.act === null || this.#dismissed.has(id)) return [];
      // (to be signed again, or let be for what someone else said since; not what this device's own later act decided)
      const how = this.#how(pinned, aside, e, undefined, (x) => (x !== e && x.sig?.key === myKey ? null : this.#subject(x)));
      if (how !== "sign" && how !== "otherwise") return [];
      return [{ id, entry: e, act: as.act, name: as.name, ...(as.role !== undefined ? { role: as.role } : {}), at: e.at * 1000, state: "failed", as: "trusted" }];
    });
  }

  /// What a statement signed here does as the person knows it, by itself or the one it was signed again for.
  #shownOf(e: Entry): { act: Act | null; name: string; role?: string } | null {
    for (const h of this.#actsOf(e)) {
      const as = this.#shown.get(h);
      if (as !== undefined) return as;
    }
    return null;
  }

  /// What an entry of the person's lock is about: a device's (`subjectOf`), or of a statement, by its body kept here,
  /// the member, the station or on and off of its workspace (the model's `about`); none where its body is not kept.
  #subject(e: Entry): string | null {
    if (e.kind !== "ws") return subjectOf(e);
    const of = this.#env.stations?.bodyOf?.(e);
    const b = of?.body as J;
    if (of === null || of === undefined || typeof b?.kind !== "string") return null;
    if (b.kind === "member" || b.kind === "member.remove") return `member ${of.ws}|${b.sub}`;
    if (b.kind === "station" || b.kind === "station.remove") return `station ${of.ws}|${b.key}`;
    return b.kind === "open" || b.kind === "off" ? `open ${of.ws}` : null;
  }

  /// Whether `e` says what `lost` says: of statements, what their bodies say but for `prev` and the salt (a body kept
  /// here; one not kept says the same only as the same commitment); else the same kind and body.
  #same(e: Entry, lost: Entry): boolean {
    if (e.kind !== lost.kind) return false;
    if (e.kind !== "ws") return canonical(e.body ?? null) === canonical(lost.body ?? null);
    const said = (x: Entry) => {
      const b = this.#env.stations?.bodyOf?.(x)?.body as J;
      if (b === null || b === undefined || typeof b !== "object") return `entry ${canonical(x.body ?? null)}`;
      const { prev: _p, salt: _s, ...rest } = b;
      return canonical(rest);
    };
    return said(e) === said(lost);
  }

  /// `againOf` for an entry of this device's on the person's lock, by `#subject` and `#same`.
  #how(pinned: readonly Entry[], aside: readonly Entry[], e: Entry, before?: (x: Entry) => boolean, subject?: (x: Entry) => string | null) {
    return againOf(pinned, aside, e, subject ?? ((x) => this.#subject(x)), before, (x, lost) => this.#same(x, lost));
  }

  /// A failed one the person read (`adb.personalPendingDismiss`): dropped.
  dismissPending(sub: string, id: string): void {
    const items = this.#pending.get(sub) ?? [];
    if (items.some((x) => x.id === id && x.state === "failed")) this.#putPending(sub, items.filter((x) => x.id !== id));
    else if (this.#lostStated(sub).some((x) => x.id === id)) {
      this.#dismissed.add(id);
      this.#env.changed();
    }
  }

  /// Fast-path pushes `sub`'s currently pinned personal-lock chain to reachable stations immediately (e.g. when
  /// retrying post-replace vault recovery after a transient station failure prevented fast-path delivery of an
  /// already Cloud-committed `recovery_succeeds` entry).
  pushPinnedNow(sub: string): Effect.Effect<void> {
    const pinned = this.#pinned.get(sub) ?? [];
    if (pinned.length === 0 || this.#env.stations === undefined) return Effect.void;
    return Effect.ignore(this.#fastPathStations(sub, pinned), { log: "Unhandled", message: "personal lock: pinned pushed" });
  }

  /// Extracts conflict entries from a 409 `CoreError.data` (1-RTT) or falls back to `GET /v1/me/personal-lock`.
  #cloudConflictEntries(sub: string, err: CoreError, timeoutMs = 3_000, root?: string): Effect.Effect<Entry[] | null> {
    if (isObject(err.data) && Array.isArray(err.data.entries)) {
      return Effect.succeed(err.data.entries as Entry[]);
    }
    const waitMs = Math.max(1, timeoutMs);
    const getPath = root ? `${PATH}?root=${encodeURIComponent(root)}` : PATH;
    return Effect.map(
      Effect.timeoutOption(Effect.orElseSucceed(this.#env.cloud(sub, "GET", getPath, null), () => null), waitMs),
      (o) => {
        if (o._tag !== "Some") return null;
        const got = o.value as { entries?: unknown } | null | undefined;
        return Array.isArray(got?.entries) ? (got.entries as Entry[]) : null;
      },
    );
  }

  /// Single monotonic-pin application gate for all Cloud readbacks (`verifyCommitted`, `#commitAppendToCloud`,
  /// `#syncFromCloud`): synchronously re-reads the live local pin AFTER any async awaits and advances it ONLY when
  /// `entries` shares the exact same root and strictly extends it (or wins fork choice when branching; a branch that
  /// loses is kept aside and said `same_or_behind`). Never rolls back a newer local pin (e.g. a delayed N+1 response
  /// arriving after N+2 was already pinned).
  #advanceSameRoot(sub: string, entries: Entry[]): Effect.Effect<"advanced" | "same_or_behind" | "foreign_or_unpinned", CoreError> {
    return Effect.gen({ self: this }, function* () {
      const latest = this.#pinned.get(sub) ?? [];
      if (latest.length === 0 || entries.length === 0 || rootOf(entries) !== rootOf(latest)) {
        return "foreign_or_unpinned" as const;
      }
      const grows = entries.length > latest.length && latest.every((e, i) => entryHash(e) === entryHash(entries[i]!));
      if (grows) {
        yield* this.#pin(sub, entries);
        this.#cloudSeen.delete(sub);
        this.#putSeen(sub, null);
        this.#env.changed();
        return "advanced" as const;
      }
      const behindOrEqual = entries.length <= latest.length && entries.every((e, i) => entryHash(e) === entryHash(latest[i]!));
      if (!behindOrEqual) {
        const t = this.#chosen(sub, entries);
        if (t !== null && t.changed) {
          yield* this.#pin(sub, t.kept.entries, t.kept.aside);
          this.#cloudSeen.delete(sub);
          this.#env.changed();
          // (a branch the rules put below the pinned one only kept aside: the chain pinned stands, the cloud behind it)
          if (t.moved) return "advanced" as const;
        }
      }
      return "same_or_behind" as const;
    });
  }

  /// Commits `adding` (`seq > 0`, linear tail of verified `chain`) to Cloud CAS FIRST (`cas: true`).
  /// - Zero trust in Cloud: any conflict chain returned by Cloud is cryptographically verified with `checkChain`
  ///   and pinned monotonically without ever rolling back or switching roots.
  /// - Overall deadline: the entire commit (initial POST, 429 retries, chunked historical prefix catch-up, atomic
  ///   `adding` CAS POST, and lost-response GET) is bounded by a single `CLOUD_WRITE_MS` deadline.
  /// - Atomic `adding`: historical prefix catch-up (`chain.slice(cloudEntries.length, prefixLen)`) runs ONLY when
  ///   Cloud is strictly behind `prefixLen = adding[0].seq` and chunks ONLY the historical prefix, then submits the
  ///   entire `adding` batch in ONE atomic CAS POST so sibling `device.remove` or multi-statement batches never split.
  /// - A fork from before the cloud's CAS whose branch the cloud holds loses by the rules to the one pinned here: the
  ///   pinned branch from where they part (never `adding`) goes to the cloud in one write with `reconcile: true`
  ///   (`settleFork`), then `adding` goes by the strict linear CAS as ever; at most once a commit.
  /// - Per-root linearized old-root revocation: if Cloud returns a verified foreign active root (e.g. stolen-login
  ///   `replace`) while `adding` (and any unpinned tail) consists solely of monotonic `device.remove`, coordinates
  ///   strictly linearly via Cloud CAS against `root: oldRoot` (preventing forks on `oldRoot` and never altering the
  ///   active root); all non-revocation mutations fail closed with `personal_replaced`.
  #commitAppendToCloud(
    sub: string,
    chain: Entry[],
    adding: Entry[],
    once: boolean,
  ): Effect.Effect<"ok" | { conflict: true; error: CoreError }, CoreError> {
    const prefixLen = adding[0]!.seq;
    const allPresent = (entries: readonly Entry[], wanted: readonly Entry[] = adding) =>
      wanted.every((a) => entries[a.seq] !== undefined && entryHash(entries[a.seq]!) === entryHash(a));
    const isConflict = (e: CoreError) => e.code === "lock_conflict" || e.code === "lock_exists" || e.code === "lock_refused";
    return Effect.gen({ self: this }, function* () {
      const deadline = (yield* Clock.currentTimeMillis) + CLOUD_WRITE_MS;
      const remaining = () => Effect.map(Clock.currentTimeMillis, (nowMs) => Math.max(0, deadline - nowMs));
      const post = (entries: Entry[], reserveGetMs: number, targetRoot?: string, reconcile = false): Effect.Effect<unknown, CoreError> =>
        Effect.gen({ self: this }, function* () {
          let tries = 0;
          const payload = targetRoot ? { entries, cas: true, root: targetRoot } : reconcile ? { entries, cas: true, reconcile: true } : { entries, cas: true };
          for (;;) {
            const rem = yield* remaining();
            if (rem <= 0) return yield* Effect.fail(cloudSilent());
            const budget = rem > reserveGetMs + 1_000 ? rem - reserveGetMs : rem;
            const res = yield* Effect.result(
              Effect.flatMap(
                Effect.timeoutOption(this.#env.cloud(sub, "POST", PATH, payload), budget), // timer: shared deadline reserving room for lost-response GET within CLOUD_WRITE_MS
                (o) => (o._tag === "Some" ? Effect.succeed(o.value) : Effect.fail(cloudSilent())),
              ),
            );
            if (res._tag === "Success") return res.success;
            if (once || res.failure.code !== "rate_limited" || tries >= LIMITED_TRIES) {
              return yield* Effect.fail(res.failure);
            }
            const leftAfter = yield* remaining();
            if (leftAfter <= 1_000) return yield* Effect.fail(res.failure);
            tries++;
            const waitMs = leftAfter > 4_000 ? Math.min(10_000, leftAfter - 3_500) : Math.min(1_000, leftAfter - 500);
            yield* Effect.sleep(Math.max(100, waitMs)); // timer: a retry after a failure (429) bounded by shared deadline
          }
        });
      const verifyCommitted = (err: CoreError, wanted: readonly Entry[], targetRoot?: string): Effect.Effect<boolean, CoreError> =>
        Effect.gen({ self: this }, function* () {
          if (!isUncertainCloudTransport(err)) return false;
          const rem = yield* remaining();
          if (rem <= 0) return false;
          const got = yield* this.#cloudConflictEntries(sub, new CoreError("check", ""), Math.min(3_000, rem), targetRoot);
          if (got === null || got.length === 0 || checkChain(got, sub) === null || !allPresent(got, wanted)) return false;
          const latest = this.#pinned.get(sub) ?? [];
          if (latest.length > 0 && rootOf(got) !== rootOf(latest)) return false;
          // Separate "our posted entries committed on Cloud" (true) from "advance local pin" (only if `got` strictly
          // extends the LIVE local pin — never rolling back N+2 to a delayed N+1 readback!).
          yield* this.#advanceSameRoot(sub, got);
          return true;
        });

      // A fork from before the cloud's CAS, the cloud on the branch the rules put below the one pinned here (stations
      // and devices that keep both choose the pinned one, so the cloud's strict CAS would refuse every write after it
      // for ever): the pinned branch from where they part, nothing unpinned, put to the cloud once with `reconcile`,
      // which takes it only where the rules choose it over its own (cloud/src/personal-lock.ts `tryReconcile`).
      const settleFork = (cloudEntries: Entry[]): Effect.Effect<boolean, CoreError> =>
        Effect.gen({ self: this }, function* () {
          const latest = this.#pinned.get(sub) ?? [];
          let forkSeq = 0;
          while (forkSeq < latest.length && forkSeq < cloudEntries.length && entryHash(latest[forkSeq]!) === entryHash(cloudEntries[forkSeq]!)) forkSeq++;
          if (forkSeq === 0 || forkSeq >= latest.length || forkSeq >= cloudEntries.length) return false;
          // (one write, never chunks: the cloud is never left on a head part of the way along the branch)
          const branch = latest.slice(forkSeq);
          const step = yield* Effect.result(post(branch, 3_000, undefined, true));
          if (step._tag === "Success") return true;
          if (isConflict(step.failure)) return false;
          return yield* verifyCommitted(step.failure, branch);
        });

      const runOnRoot = (targetRoot?: string, reconciled = false): Effect.Effect<"ok" | { conflict: true; error: CoreError } | { foreignRoot: CoreError }, CoreError> =>
        Effect.gen({ self: this }, function* () {
          const first = yield* Effect.result(post(adding, 3_000, targetRoot));
          if (first._tag === "Success") return "ok" as const;
          let err = first.failure;
          if (!isConflict(err)) {
            if (yield* verifyCommitted(err, adding, targetRoot)) return "ok" as const;
            return yield* Effect.fail(err);
          }
          const remConflict = yield* remaining();
          let cloudEntries = yield* this.#cloudConflictEntries(sub, err, Math.min(3_000, Math.max(1, remConflict)), targetRoot);
          const pinned = this.#pinned.get(sub) ?? [];
          // Catch up missing verified historical prefix (`< prefixLen`): send combined in 1 RTT when the whole tail
          // fits in one POST, otherwise chunk ONLY the historical prefix and submit `adding` as ONE atomic CAS POST so
          // multi-entry batches never split and rules refusals never re-POST.
          if (
            cloudEntries !== null
            && cloudEntries.length < prefixLen
            && cloudEntries.every((c, i) => entryHash(c) === entryHash(chain[i]!))
            && (targetRoot === undefined || chain.slice(cloudEntries.length, prefixLen).every((e) => e.kind === "device.remove"))
          ) {
            const combined = chunkLockEntries(chain.slice(cloudEntries.length));
            const catchupChunks = combined.length <= 1 ? combined : [...chunkLockEntries(chain.slice(cloudEntries.length, prefixLen)), adding];
            let catchupOk = true;
            for (const chunk of catchupChunks) {
              const step = yield* Effect.result(post(chunk, 3_000, targetRoot));
              if (step._tag === "Success") continue;
              err = step.failure;
              if (!isConflict(err)) {
                if (yield* verifyCommitted(err, chunk, targetRoot)) continue;
                return yield* Effect.fail(err);
              }
              const remStep = yield* remaining();
              cloudEntries = yield* this.#cloudConflictEntries(sub, err, Math.min(3_000, Math.max(1, remStep)), targetRoot);
              catchupOk = false;
              break;
            }
            if (catchupOk) return "ok" as const;
          }
          if (cloudEntries === null || cloudEntries.length === 0) return yield* Effect.fail(err);
          if (checkChain(cloudEntries, sub) === null) return yield* Effect.fail(err);
          // Re-read the live local pin AFTER all async Cloud awaits so a delayed response can never roll back a newer pin.
          const latestPinned = this.#pinned.get(sub) ?? [];
          if (latestPinned.length > 0 && rootOf(cloudEntries) !== rootOf(latestPinned)) {
            return { foreignRoot: new CoreError("personal_replaced", t("core-misc.personal.replaced"), 409) };
          }
          if (allPresent(cloudEntries)) {
            yield* this.#advanceSameRoot(sub, cloudEntries);
            return "ok" as const;
          }
          const adv = yield* this.#advanceSameRoot(sub, cloudEntries);
          const pinnedAfter = this.#pinned.get(sub) ?? [];
          if (adv === "advanced" || (pinnedAfter.length > prefixLen && rootOf(pinnedAfter) === rootOf(cloudEntries))) {
            return { conflict: true as const, error: err };
          }
          // (the pinned branch beats the cloud's: settled once, then `adding` committed linearly after it as ever)
          if (adv === "same_or_behind" && targetRoot === undefined && !reconciled && (yield* settleFork(cloudEntries))) {
            return yield* runOnRoot(undefined, true);
          }
          return yield* Effect.fail(err);
        });

      const primary = yield* runOnRoot();
      if (primary === "ok" || "conflict" in primary) return primary;
      // Active root on Cloud was replaced by a verified foreign root: allow pure monotonic `device.remove` (with zero
      // non-revocation entries anywhere in the unpinned tail) to coordinate linearly on Cloud under `root: oldRoot`.
      const pinned = this.#pinned.get(sub) ?? [];
      const pureRevoke =
        pinned.length > 0
        && adding.length > 0
        && adding.every((e) => e.kind === "device.remove")
        && chain.slice(pinned.length).every((e) => e.kind === "device.remove");
      if (!pureRevoke) return yield* Effect.fail(primary.foreignRoot);
      const onOldRoot = yield* runOnRoot(rootOf(pinned));
      if (onOldRoot === "ok" || "conflict" in onOldRoot) return onOldRoot;
      return yield* Effect.fail(primary.foreignRoot);
    });
  }

  /// Durably persists statement bodies BEFORE posting commitments to Cloud CAS and returns ONLY the set of newly added
  /// body hashes (so cleanup on definite rejection never deletes pre-existing referenced bodies).
  #keepBodies(ws: string, bodies: readonly unknown[], fallbackHashes: ReadonlySet<string>): Effect.Effect<ReadonlySet<string>, CoreError> {
    if (bodies.length === 0 || this.#env.stations?.kept === undefined) return Effect.succeed(new Set());
    const res = this.#env.stations.kept(ws, bodies);
    if (Effect.isEffect(res)) {
      return Effect.map(res, (added) => added ?? fallbackHashes);
    }
    return Effect.succeed(res ?? fallbackHashes);
  }

  /// Best-effort fast-path delivery to reachable stations AFTER Cloud linear CAS has committed and pinned `chain`.
  /// Offline/silent stations are forked without failing the committed write or creating offline pending queues.
  /// If ZERO stations accepted and an online station explicitly refused (`lock_refused`, e.g. mixed-version fork before
  /// Wave 3 station sync), triggers a background refresh (`carry`) and surfaces the refusal so callers are never falsely
  /// told an online station already applied the change.
  #fastPathStations(sub: string, chain: Entry[], within?: Asked, stated?: Stated): Effect.Effect<void, CoreError> {
    const stations = this.#env.stations;
    if (stations === undefined) return Effect.void;
    const bound = within ?? this.#env.asked?.();
    return Effect.gen({ self: this }, function* () {
      const brought = yield* Effect.result(stations.bring(sub, chain, bound, stated));
      if (brought._tag === "Failure") {
        if (brought.failure.code === "lock_refused") {
          this.#env.runner.fork(Effect.ignore(this.refresh(sub), { log: "Unhandled", message: "personal lock refresh after station refusal" }));
          return yield* Effect.fail(brought.failure);
        }
        return;
      }
      if (typeof brought.success === "object" && brought.success !== null) {
        this.#env.runner.fork(
          Effect.ignore(
            Effect.catch(brought.success.later, (e) => (e.code === "lock_refused" ? Effect.ignore(this.refresh(sub)) : Effect.void)),
          ),
        );
      }
    });
  }

  /// Handles a real-time `{ type: "personal_lock", head }` push from Cloud `/v1/events` (`Account` DO): skips if the
  /// advertised head is already pinned, otherwise pulls and cryptographically verifies Cloud's chain (`checkChain`),
  /// advancing same-root pins monotonically and refreshing unpinned approvers without ever trusting Cloud to replace a
  /// pinned root.
  cloudNotified(sub: string, head: unknown): void {
    const pinnedNow = this.#pinned.get(sub) ?? [];
    if (!this.#loaded.has(sub) && pinnedNow.length === 0) return;
    if (head === null && pinnedNow.length === 0 &&
      (!this.#cloudSeen.has(sub) || this.#env.stations?.usesHub?.(sub) === true)) return;
    if (isObject(head) && typeof head.seq === "number" && typeof head.hash === "string" && typeof head.genesis === "string") {
      const at = pinnedNow[head.seq];
      if (pinnedNow.length > 0 && rootOf(pinnedNow) === head.genesis && at !== undefined && entryHash(at) === head.hash) {
        return;
      }
    }
    const cur = this.#cloudPulling.get(sub);
    if (cur !== undefined) {
      cur.again = true;
      return;
    }
    const state = { again: true };
    this.#cloudPulling.set(sub, state);
    this.#env.runner.fork(Effect.ensuring(
      Effect.gen({ self: this }, function* () {
        while (state.again) {
          state.again = false;
          // (none pinned, the person's stations behind a Hub: the cloud's word noted, no station dialed for it, read as
          // a decision wants it: `verifyHint`)
          // (a root said on a proved connection waits for that lock: read as told, as a try would read it)
          const hintOnly = !this.#pinned.get(sub)?.length && this.#env.stations?.usesHub?.(sub) === true && !this.#joinRoots.has(sub);
          if (hintOnly) {
            if (isObject(head)) this.#hinted(sub);
            continue;
          }
          yield* Effect.ignore(this.#syncFromCloud(sub), { log: "Unhandled", message: "personal lock synced from cloud push" });
        }
      }),
      Effect.sync(() => void this.#cloudPulling.delete(sub)),
    ));
  }

  #syncFromCloud(sub: string): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (this.#recoveryWal.get(sub)?.stage === "retire_pending") {
        this.#env.runner.fork(this.#drainPendingRetire(sub));
      }
      const got = (yield* this.#env.cloud(sub, "GET", PATH, null)) as { entries?: Entry[]; serves?: unknown } | null | undefined;
      this.#noteCloudServes(sub, got);
      if (this.#beginning.has(sub)) return;
      const cloudEntries = Array.isArray(got?.entries) ? got.entries : [];
      let entries = cloudEntries;
      const pinned = this.#pinned.get(sub) ?? [];
      let cloudHeadDiffers = false;
      let cloudVerified: Chain | null = null;
      if (pinned.length > 0 && cloudEntries.length > 0 && rootOf(cloudEntries) !== rootOf(pinned)) {
        cloudHeadDiffers = true;
        cloudVerified = checkChain(cloudEntries, sub);
        if (cloudVerified !== null && !this.#isLeft(sub, cloudEntries) && this.#joinRoots.has(sub)) {
          if (yield* this.#replaceJoined(sub, [cloudEntries], rootOf(pinned))) {
            this.#env.changed();
            return;
          }
          if (this.root(sub) !== rootOf(pinned) || this.#beginning.has(sub)) return;
        }
        // Active Cloud root differs from our pinned root: pull our pinned root's archived linear history (`?root=`)
        // so `device.remove` revocations and `chain.retire { by: "recovery" }` committed on `oldRoot` reach other
        // `oldRoot` devices via `/v1/events` push.
        const oldGot = (yield* Effect.orElseSucceed(
          this.#env.cloud(sub, "GET", `${PATH}?root=${encodeURIComponent(rootOf(pinned))}`, null),
          () => null,
        )) as { entries?: Entry[] } | null | undefined;
        entries = Array.isArray(oldGot?.entries) ? oldGot.entries : [];
      } else if (pinned.length > 0 && cloudEntries.length > 0 && rootOf(cloudEntries) === rootOf(pinned)) {
        if (this.#clearNonCasHead(sub)) this.#env.changed();
      }
      if (this.#beginning.has(sub)) return;
      // Re-read the live local pin AFTER all async Cloud GET awaits so a delayed response (e.g. N+1 arriving after
      // another path already pinned N+2) can NEVER roll back a newer local pin or overwrite a confirmed revocation.
      const latest = this.#pinned.get(sub) ?? [];
      if (cloudHeadDiffers && this.root(sub) !== rootOf(pinned)) return;
      if (cloudHeadDiffers && latest.length > 0 && cloudVerified !== null && !this.#isLeft(sub, cloudEntries)) {
        const pinnedRoot = rootOf(latest);
        const cloudRoot = rootOf(cloudEntries);
        const archivedVerified = entries.length > 0 && rootOf(entries) === pinnedRoot ? checkChain(entries, sub) : null;
        if (archivedVerified !== null) {
          if ((yield* this.#advanceSameRoot(sub, entries)) === "advanced") {
            this.#env.stations?.carry?.(sub, this.#pinned.get(sub) ?? []);
          }
        }
        const livePinned = this.#pinned.get(sub) ?? [];
        if (this.root(sub) !== pinnedRoot || this.#beginning.has(sub)) return;
        const livePinnedChain = livePinned.length > 0 ? checkChain(livePinned, sub) : null;
        if (this.#hasVerifiedSuccession(livePinnedChain, pinnedRoot, cloudVerified, cloudRoot, archivedVerified ?? livePinnedChain)) {
          // Verified `recovery_succeeds` or `chain.retire { by: "recovery", successor: cloudRoot }`:
          // cleanly retire this old device's pin and switch to `outside` on the verified successor root (no security alert).
          this.#clearNonCasHead(sub);
          this.#pinned.delete(sub);
          this.#aside.delete(sub);
          yield* Effect.mapError(this.#write(keptAs(sub), null), asCoreError);
          yield* Effect.mapError(this.#write(asideAs(sub), null), asCoreError);
          if (this.root(sub) !== null || this.#beginning.has(sub)) return;
          yield* this.#updateJoinRoots(sub, (r) => r.from === pinnedRoot && r.root === cloudRoot ? { root: r.root, by: r.by, at: r.at } : null);
          this.#recordCandidates(sub, [cloudEntries], false);
          this.#cloudSeen.set(sub, cloudEntries);
          this.#putSeen(sub, cloudEntries);
          this.#env.changed();
          return;
        }
        // Unverified foreign CAS head (Opus P0-1 / P1-4 / Astra #5): NEVER auto-forget the pinned root; keep local
        // vaults readable read-only and deterministically downgrade to Locked with a passive account-security notice.
        // Retain `cloudEntries` in `#cloudSeen` so `adb.personalJoin` can dial the active Cloud root via `laterHello`.
        this.#cloudSeen.set(sub, cloudEntries);
        if (this.#setNonCasHead(sub, { cloudRoot, verifiedSuccession: false })) {
          this.#env.changed();
        }
        return;
      }
      if (entries.length === 0) {
        if (latest.length === 0 && this.#cloudSeen.delete(sub)) {
          this.#putSeen(sub, null);
          this.#env.changed();
        }
        return;
      }
      const verified = checkChain(entries, sub);
      if (verified === null || this.#isLeft(sub, entries)) return;
      if (latest.length > 0) {
        // Zero trust in Cloud: never overwrite a pinned root or flip `standing` to `replaced` on Cloud's word alone.
        if ((yield* this.#advanceSameRoot(sub, entries)) === "advanced") {
          this.#env.stations?.carry?.(sub, this.#pinned.get(sub) ?? []);
        }
        return;
      }
      if (entries.length === 1 && this.#myKey !== null && entries[0]!.sig?.key === this.#myKey && verified.devices.has(this.#myKey)) {
        return;
      }
      // (put on the lock whose root a device whose code was typed here said, after the try ended: taken as it is told)
      if (yield* this.#joinable(sub, entries, null)) {
        if ((this.#pinned.get(sub)?.length ?? 0) > 0 || this.#beginning.has(sub)) return;
        yield* this.#pin(sub, entries);
        this.#putSeen(sub, null);
        this.#candidates.delete(sub);
        this.#env.changed();
        return;
      }
      this.#recordCandidates(sub, [entries], false);
      this.#cloudSeen.set(sub, entries);
      this.#putSeen(sub, entries);
      this.#env.changed();
    });
  }

  /// Fetches Cloud's authoritative personal lock after a `409 lock_exists`, verifies it locally with `checkChain`, and
  /// surfaces it via the existing `#seen` / `#candidates` state so the device enters `outside` (ready to join or
  /// restart) or updates its seen target on split-brain `restart`, instead of dead-looping on `personal_begun`.
  /// `restart`: refused on the person's own restart (`explicitRestart`), whose confirmation needs the root the cloud
  /// keeps to `replace` it, whatever the stations said; else the stations decide where they keep a chain that holds
  /// (`#stationsKeep`): what they said is put in place at once, as a read of them puts it (who would approve this device
  /// shown with no read more); keeping none that holds, the cloud's copy, if it holds, as before. Neither holding, the
  /// refusal says so and what to do (`#unheld`). The refusal to give (`#refused`).
  #surfaceCloudLock(sub: string, restart = false): Effect.Effect<CoreError> {
    return Effect.map(Effect.orElseSucceed(this.#surfaced(sub, restart), () => false), (held) => {
      if (held || restart) return this.#begunMeanwhile();
      this.#unheldOf.add(sub);
      this.#env.changed();
      return this.#unheld();
    });
  }

  /// `#surfaceCloudLock`'s work: false where neither the stations nor the cloud keep a chain of `sub`'s that holds.
  #surfaced(sub: string, restart: boolean): Effect.Effect<boolean, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const kept = restart || (this.#pinned.get(sub)?.length ?? 0) > 0 ? [] : this.#stationsKeep(sub);
      if (kept.length > 0) {
        // (as `refresh` does with what the stations said, numbered as a read of them all, the latest)
        const no = (this.#readNo.get(sub) ?? 0) + 1;
        this.#readNo.set(sub, no);
        this.#recordCandidates(sub, kept, false);
        const { chain, more } = this.#best(sub, kept);
        yield* this.#heard(sub, chain, more, { chains: kept, n: this.#nextHeard(sub), no });
        this.#heardOf(sub, no, kept, this.#freshAnswered.get(sub) === true, this.#env.stations?.reachedAnswered?.(sub) ?? false, this.#othersIn(sub, kept));
        this.#env.changed();
        return true;
      }
      const got = (yield* this.#env.cloud(sub, "GET", PATH, null)) as { entries?: Entry[] } | null | undefined;
      const entries = Array.isArray(got?.entries) ? got.entries : [];
      const verified = entries.length > 0 ? checkChain(entries, sub) : null;
      // (nothing that holds: none kept, or one forged or broken; a lock pinned here holds by itself)
      if (verified === null) return (this.#pinned.get(sub)?.length ?? 0) > 0;
      const pinned = this.#pinned.get(sub) ?? [];
      if (pinned.length > 0 && rootOf(pinned) === rootOf(entries)) {
        this.#cloudSeen.delete(sub);
        this.#putSeen(sub, null);
        this.#env.changed();
        return true;
      }
      if (pinned.length === 0) {
        // If Cloud already holds a single-entry genesis signed by THIS device's own key (where this device is still a
        // member, e.g. committed before a crash or station refusal), persist it as our pending genesis for exact
        // same-root station delivery instead of marking this device `outside` its own lock. Restricted to single-entry
        // chains so multi-entry chains with approved devices are never truncated to genesis.
        if (entries.length === 1 && this.#myKey !== null && entries[0]!.sig?.key === this.#myKey && verified.devices.has(this.#myKey)) {
          yield* Effect.ignore(this.#putPendingGenesis(sub, { replace: null, entry: entries[0]! }));
          this.#cloudSeen.delete(sub);
          this.#putSeen(sub, null);
          this.#env.changed();
          return true;
        }
        this.#recordCandidates(sub, [entries], false);
      }
      // (the stations keep chains of theirs: what this device goes by is theirs to say, the cloud's copy a coordinator's
      // only, never put in their place)
      if (!restart && (this.#pinned.get(sub)?.length ?? 0) > 0 && this.#stationsKeep(sub).length > 0) return true;
      this.#cloudSeen.set(sub, entries);
      this.#putSeen(sub, entries);
      this.#env.changed();
      return true;
    });
  }

  /// In the turn: one entry signed after the chain pinned now (a genesis: after none, `#beginHere`), brought, and what
  /// is left of it once the turn is given up (the cloud's taking, then where it landed, `#landed`, in a turn again; of a
  /// genesis, all of it in this turn: no lock is pinned till it lands, and nothing is to be signed after none).
  /// `tries`: how many signings again of one that lost its place this is (0: the first signing); `of`: of a pending one,
  /// its id; `from`: of one signed again, the entry it is signed again for. Pending: the entry, which the caller answers
  /// with.
  #signHere(
    sub: string,
    seed: Uint8Array,
    kind: string,
    said: unknown,
    once: boolean,
    within: Asked | undefined,
    tries: number,
    of: string | null,
    from: string | null = null,
    explicitRestart = false,
    confirmedReplace: string | null = null,
  ): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const after = kind === "genesis" ? [] : this.#pinned.get(sub) ?? [];
      // (a statement signed again: its body as `#restated` makes it after `after`, committed to)
      const stated = typeof said === "function" ? (said as (after: readonly Entry[]) => { ws: string; body: unknown } | null)(after) : null;
      if (typeof said === "function" && stated === null) return yield* Effect.fail(new CoreError("lock_unkept", "the body of a statement signed again is not kept here"));
      const body = stated === null ? said : { t: rules.ws_tag_js(stated.ws, entryHash(after[0]!), crypto) as string, h: rules.body_hash_js(stated.body, crypto) as string };
      const signingKey = kind === "genesis" ? this.#myKey! : (this.#keyOf(sub) ?? this.#myKey!);
      // Use the exact target snapshotted BEFORE the biometric prompt (`confirmedReplace`), never re-reading mutable
      // `#seen` after the prompt so a concurrent root arriving during confirmation cannot be silently overwritten.
      const replaceTarget = explicitRestart ? confirmedReplace : null;
      const savedGenesis = kind === "genesis" ? this.#cloudGenesis.get(sub) : undefined;
      const reuseGenesis =
        savedGenesis !== undefined
        && savedGenesis.entry.sig?.key === signingKey
        && (!explicitRestart || replaceTarget === null || savedGenesis.replace === replaceTarget);
      const e = reuseGenesis ? savedGenesis.entry : this.#entry(sub, seed, signingKey, kind, body, after);
      const chain = [...(e.seq === 0 ? [] : after), e];
      // (signed again: only where the rules still take it after the head; else the lock changed meanwhile)
      if (tries > 0 && checkChain(chain, sub) === null) return yield* Effect.fail(this.#changed(sub, e));
      if (tries > 0) this.#tries.set(hashOf(e), tries);
      if (from !== null) this.#again.set(hashOf(e), from);
      const postCloud = (replace: string | null) =>
        Effect.suspend(() => this.#env.cloud(sub, "POST", PATH, { entries: [e], cas: true, ...(replace !== null ? { replace } : {}) }));
      // (the genesis refused for good: nothing is begun here any more, so what the stations said is decided on at once,
      // `#surfaceCloudLock`)
      const rejectGenesis = () =>
        Effect.andThen(
          kind === "genesis" ? Effect.andThen(this.#clearPendingGenesis(sub), Effect.sync(() => void this.#beginning.delete(sub))) : Effect.void,
          Effect.flatMap(this.#surfaceCloudLock(sub, explicitRestart), (e) => Effect.fail(e)),
        );
      const toCloud = postCloud(replaceTarget).pipe(
        Effect.catch((err) => {
          if (err.code !== "lock_exists") return Effect.fail(err);
          if (!explicitRestart || replaceTarget !== null) {
            // Cloud definitively rejected `e`: clear pending genesis (unless `#surfaceCloudLock` recognizes our own key
            // on Cloud) and surface Cloud's verified chain so the device enters `outside` or re-confirms `restart`.
            return rejectGenesis();
          }
          // Explicit user-confirmed "all other devices lost" (`restart`) on a device that had not yet pinned or seen
          // any root: discover the cloud's exact current genesis once and retry with `replace`. If a specific root was
          // already known (`replaceTarget !== null`) and changed concurrently, surface the newer root and refuse.
          return Effect.flatMap(this.#env.cloud(sub, "GET", PATH, null), (got) => {
            const cur = got as { head?: { genesis?: unknown }; entries?: Entry[] } | null | undefined;
            const genesis = typeof cur?.head?.genesis === "string"
              ? cur.head.genesis
              : Array.isArray(cur?.entries) && cur.entries.length > 0
                ? rootOf(cur.entries)
                : null;
            if (genesis === null) return Effect.fail(err);
            // (the root replaced at the cloud is one the restart leaves, as one seen as it landed: told by a station
            // after, it is never taken for this lock begun anew elsewhere, `#leave`)
            return postCloud(genesis).pipe(
              Effect.tap(() => Effect.sync(() => this.#landedOver(sub, genesis))),
              Effect.catch((e2) => (e2.code === "lock_exists" ? rejectGenesis() : Effect.fail(e2))),
            );
          });
        }),
      );
      const cloudTakes = once ? toCloud : Effect.retry(toCloud, { times: LIMITED_TRIES, schedule: Schedule.spaced(LIMITED_WAIT), while: (e) => e.code === "rate_limited" }); // timer: a retry after a failure (429)
      const landed = this.#landed(sub, seed, e, chain, once, within, tries);
      // Every personal-lock genesis (`begin`, `open`, `beginQuietly`, `restart`) MUST pass Cloud linear CAS BEFORE any
      // station sees it so concurrent devices can never fork two roots across stations.
      if (kind === "genesis") {
        // Persist-before-publish: record the exact signed genesis BEFORE issuing Cloud POST so a lost HTTP response,
        // transient station refusal, or app restart replays the same root without overwriting `KEY_ID`.
        yield* this.#putPendingGenesis(sub, { replace: replaceTarget, entry: e });
        // (a genesis waits in the turn, so always by CLOUD_WRITE_MS: a cloud that never answers would hold the person's
        // lock, and every read of it, for the rest of the run)
        const inTime = Effect.flatMap(Effect.timeoutOption(cloudTakes, CLOUD_WRITE_MS), (o) => (o._tag === "Some" ? Effect.void : Effect.fail(cloudSilent()))); // timer: a deadline on what a call waits for
        yield* inTime;
        const brought = this.#env.stations ? yield* Effect.result(this.#env.stations.bring(sub, chain, within, stated === null ? undefined : { ws: stated.ws, bodies: [stated.body] })) : null;
        if (brought !== null && brought._tag === "Failure") {
          if (brought.failure.code === "lock_refused") return yield* this.#lost(sub, seed, e, once, within, tries, brought.failure, true, of);
          return yield* Effect.fail(brought.failure);
        }
        const taken = brought === null ? null : brought.success;
        if (typeof taken === "object" && taken !== null) this.#env.runner.fork(Effect.ignore(taken.later));
        this.#cloudSeen.delete(sub);
        return yield* landed;
      }
      // Every non-genesis append (`seq > 0`) MUST pass Cloud linear CAS BEFORE any station delivery or local pin.
      // Fail closed when Cloud is unreachable; on 409 conflict, locally verify Cloud's chain, advance pin monotonically,
      // and re-evaluate / re-sign with the seed in hand (`#lost` with `read = false`).
      if (checkChain(chain, sub) === null) return yield* Effect.fail(new CoreError("lock_invalid", t("core-misc.lock.chainInvalid")));
      // Persist restated workspace body durably BEFORE posting commitment to Cloud CAS (crash-safe body retention).
      const statedHash = stated !== null && typeof (body as { h?: unknown })?.h === "string" ? (body as { h: string }).h : null;
      const addedBodyHashes = stated !== null
        ? yield* this.#keepBodies(stated.ws, [stated.body], statedHash !== null ? new Set([statedHash]) : new Set())
        : new Set<string>();
      const committedRes = yield* Effect.result(this.#commitAppendToCloud(sub, chain, [e], once));
      if (committedRes._tag === "Failure") {
        if (stated !== null && addedBodyHashes.size > 0 && !isUncertainCloudTransport(committedRes.failure)) {
          this.#env.stations?.unkeep?.(stated.ws, addedBodyHashes);
        }
        return yield* Effect.fail(committedRes.failure);
      }
      const committed = committedRes.success;
      if (committed !== "ok") {
        // Keep `addedBodyHashes` intact while `#lost` re-signs (so `restated` can find/reuse the body in `lockBodies`);
        // only clean up newly added unused hashes after `#lost` finishes or fails.
        const lostRes = yield* Effect.result(this.#lost(sub, seed, e, once, within, tries, committed.error, false, of));
        if (stated !== null && addedBodyHashes.size > 0) this.#env.stations?.unkeep?.(stated.ws, addedBodyHashes);
        if (lostRes._tag === "Failure") return yield* Effect.fail(lostRes.failure);
        return lostRes.success;
      }
      const nextStep = yield* landed;
      yield* this.#fastPathStations(sub, this.#pinned.get(sub) ?? chain, within, stated === null ? undefined : { ws: stated.ws, bodies: [stated.body] });
      return nextStep;
    });
  }

  /// In a turn: `e` (of `chain`, as brought) taken by a station or the cloud, pinned as the chain stands now: a read
  /// answered while it was brought may have pinned it already (a station's, taken after the station took it: put on
  /// again, the chain held it twice, and a device let in face to face was brought a lock that does not hold and told it
  /// was not let in, 2026-11-12), or another entry in its place (two stations, each taking a different one), or a chain
  /// it does not follow. Never one the chain does not hold. Where the read moved the chain pinned to another branch, the
  /// entry is kept with it as the stations' entries are (it hangs below the one it was signed after): done where the
  /// rules' choice is a chain it is on, else it lost its place (`#lost`).
  #landed(sub: string, seed: Uint8Array, e: Entry, chain: Entry[], once: boolean, within: Asked | undefined, tries: number): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const now = this.#pinned.get(sub) ?? [];
      // (a genesis: in place of the root pinned as it was signed, `#beginning`; another pinned since, by an act of the
      // person's while it was brought, it is that act's)
      if (e.seq === 0) {
        if (!this.#beginning.has(sub) || this.root(sub) !== this.#beginning.get(sub)) return yield* Effect.fail(this.#begunMeanwhile());
        yield* this.#pin(sub, [e]);
        const seenThen = this.#seen.get(sub);
        if (seenThen !== undefined) this.#landedOver(sub, rootOf(seenThen));
        this.#putSeen(sub, null);
        this.#env.changed();
        return Effect.succeed(null);
      }
      const there = now[e.seq];
      const follows = now.length === e.seq && entryHash(now[e.seq - 1]!) === e.prev;
      if (follows) yield* this.#pin(sub, [...now, e]);
      else if (there === undefined || entryHash(there) !== entryHash(e)) {
        const t = this.#chosen(sub, chain);
        if (t !== null && t.changed) yield* this.#pin(sub, t.kept.entries, t.kept.aside);
        if (!(this.#pinned.get(sub) ?? []).some((x) => hashOf(x) === hashOf(e))) return yield* this.#lost(sub, seed, e, once, within, tries, new CoreError("lock_refused", "another entry took its place", 409), false, null);
      }
      this.#putSeen(sub, null);
      this.#env.changed();
      return Effect.succeed(null);
    });
  }

  /// In the turn, with the seed in hand: `e`, signed here, that lost its place (`refusal`: why, as a station or the chain
  /// pinned said it; `read`: the stations read first, a station having refused it). Decided by the chain pinned now
  /// (src/lock-keep.ts `againOf`, its subject the device it is about): done (on the chain, or the same said since its
  /// parent); refused in words that say what to do (`#changed`: someone did otherwise with that device since, or the
  /// rules take it no more after the head); refused as it was (its parent the head still, a genesis, or signed again
  /// AGAIN_MOST times); else signed again after the head, brought, in the same turn.
  #lost(sub: string, seed: Uint8Array, e: Entry, once: boolean, within: Asked | undefined, tries: number, refusal: CoreError, read: boolean, of: string | null): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> {
    return Effect.gen({ self: this }, function* () {
      this.#handled.add(hashOf(e));
      if (e.seq === 0) return yield* Effect.fail(refusal);
      // (the stations as they stand, waited for: the one that refused answered just now)
      if (read) yield* Effect.ignore(this.refresh(sub), { log: "Unhandled", message: "personal lock read after a refusal" });
      const how = this.#how(this.#pinned.get(sub) ?? [], this.#aside.get(sub) ?? [], e);
      if (how === "done") {
        this.#putSeen(sub, null);
        this.#env.changed();
        return Effect.succeed(null);
      }
      if (how === "otherwise") return yield* Effect.fail(this.#changed(sub, e));
      if (how === "unmoved" || tries >= AGAIN_MOST) return yield* Effect.fail(refusal);
      return yield* this.#signHere(sub, seed, e.kind, this.#again_(e), once, within, tries + 1, of, hashOf(e));
    });
  }

  /// What `e` is signed again with: its body, or of a statement, how `restated` makes its body after the chain it is
  /// signed after (`#signHere`).
  #again_(e: Entry): unknown {
    if (e.kind !== "ws") return e.body;
    return (after: readonly Entry[]) => this.#env.stations?.restated?.(e, after) ?? null;
  }

  /// An entry that lost its place not signed again, the lock having changed meanwhile: what the person is told, what to
  /// do (look how it stands, do it again if still wanted), as `lock_refused`; the device by its name.
  #changed(sub: string, e: Entry): CoreError {
    const key = (e.body as J)?.key;
    const said = [...this.#lastSaid(sub).values()].find((d) => d.device.key === key)?.device.label ?? (e.body as J)?.label;
    const what = typeof said === "string" && said !== "" ? said : t("web-pages.security.appDevice");
    return new CoreError("lock_refused", t("core-misc.lock.changedMeanwhile", { what }), 409);
  }

  /// With the seed in hand for something else (where `#restate` runs): this device's entries the chain pinned left (kept
  /// aside, a read having moved it to another branch while no seed was in hand), each signed again after the head once,
  /// where that still says what was meant. Earlier entries in the same batch are considered in order.
  #signAgain(sub: string, seed: Uint8Array, within?: Asked): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      // (a statement of a workspace too, as the model's `resign` signs one again, `again=batch`: by what its body is
      // about, with the same body where its `prev` is still before it, `#again_`)
      const myKey = this.#keyOf(sub);
      const lost = [...(this.#aside.get(sub) ?? [])].sort((a, b) => a.seq - b.seq).filter((e) => e.seq > 0 && e.sig?.key === myKey && !this.#handled.has(hashOf(e)));
      for (let i = 0; i < lost.length; i++) {
        const e = lost[i]!;
        this.#handled.add(hashOf(e));
        const tries = this.#tries.get(hashOf(e)) ?? 0;
        const earlier = new Set(lost.slice(0, i).map(hashOf));
        const before = (x: Entry) => this.#actsOf(x).some((h) => earlier.has(h));
        const inTurn = Effect.suspend((): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> => {
          const none = Effect.succeed(Effect.succeed(null));
          const pinned = this.#pinned.get(sub) ?? [];
          const aside = this.#aside.get(sub) ?? [];
          const how = this.#how(pinned, aside, e, before);
          // (decided otherwise since by this device's own later acts alone: what the person did last stands)
          const others = () => this.#how(pinned, aside, e, before, (x) => (x !== e && x.sig?.key === myKey ? null : this.#subject(x))) === "otherwise";
          if (how === "otherwise") return Effect.as(Effect.sync(() => others() && this.#letBe(sub, e, {})), Effect.succeed(null));
          if (how !== "sign") return none;
          if (tries >= AGAIN_MOST) return Effect.as(Effect.sync(() => this.#letBe(sub, e, {})), Effect.succeed(null));
          return Effect.catch(this.#signHere(sub, seed, e.kind, this.#again_(e), true, within, tries + 1, null, hashOf(e)), (err) =>
            Effect.as(Effect.sync(() => this.#letBe(sub, e, err.message === this.#changed(sub, e).message || err.code === "lock_unkept" ? {} : { why: err.message })), Effect.succeed(null)));
        });
        yield* Effect.ignore(Effect.flatMap(this.#turn(sub).withPermits(1)(inTurn), (rest) => rest), { log: "Unhandled", message: "personal lock: an entry that lost its place signed again" });
      }
    });
  }

  /// An entry of this device's that lost its place, pinned before, not signed again (`#signAgain`: decided otherwise
  /// since by someone else, signed again AGAIN_MOST times, or refused as it was signed again; `how.why` the words):
  /// surface the failure until dismissed.
  #letBe(sub: string, e: Entry, how: { why?: string }): void {
    const key = (e.body as J)?.key;
    // (a statement, by what the person did: one said with it, a take-over's, is not told by itself)
    const as = e.kind === "ws" ? this.#shownOf(e) : null;
    const myKey = this.#keyOf(sub);
    const act = e.kind === "ws" ? (as?.act ?? null) : key === myKey ? null : e.kind === "device.remove" ? "removeDevice" : e.kind === "device" ? "approve" : null;
    if (act === null) return;
    const acts = this.#actsOf(e);
    const id = acts[acts.length - 1]!;
    const label = [...this.#lastSaid(sub).values()].find((d) => d.device.key === key)?.device.label ?? (e.body as J)?.label;
    const name = as !== null ? as.name : typeof label === "string" && label !== "" ? label : t("web-pages.security.appDevice");
    const row: Pending = { id, entry: e, act, name, ...(as?.role !== undefined ? { role: as.role } : {}), at: e.at * 1000, state: "failed", ...(how.why !== undefined ? { why: how.why } : { what: name }) };
    const items = this.#pending.get(sub) ?? [];
    this.#putPending(sub, items.some((x) => x.id === id) ? items.map((x) => (x.id === id ? row : x)) : [...items, row]);
  }

  /// The acts an entry of this device's is, by hash: itself, and each it was signed again for (`#again`), back to the
  /// first signed.
  #actsOf(e: Entry): string[] {
    const out = [hashOf(e)];
    for (let up = this.#again.get(out[0]!); up !== undefined && !out.includes(up); up = this.#again.get(up)) out.push(up);
    return out;
  }

  /// A lock begun here, this device its first, where none is pinned (`restart` begins one in place of the one pinned),
  /// on the caller's read of them all (`read`, `heardNone`'s; none given, the latest).
  begin(sub: string, reason: string, read?: LockRead | null): Effect.Effect<Uint8Array, CoreError> {
    return Effect.map(this.#beginWith(sub, reason, [], null, this.#decidedOn(sub, read)), (r) => r.seed);
  }

  /// The number of the read of them all a begin goes by (`#beginHere`'s `decidedOn`): the caller's, else the latest.
  #decidedOn(sub: string, read?: LockRead | null): number {
    return read?.no ?? this.#lastRead.get(sub)?.no ?? 0;
  }

  /// In `sub`'s turn, a genesis (`body`) signed with `seed` in place of the lock pinned with root `over` (null: none),
  /// brought, and pinned, all before the turn is given up: two begins at once (`beginQuietly` with nobody asked and
  /// `open` the person pressed, two presses), each past its checks, sign one genesis, and the other finds the root it
  /// went by gone (`#begunMeanwhile`): the lock is begun, which it then goes by (`#beginWith`). Reads meanwhile decide
  /// nothing (`#beginning`, `#heard`).
  /// `decidedOn`: the number of the read of them all the
  /// begin was decided on (`heardNone`), none for one the person asked whatever was read (`restart`). A genesis of this
  /// device's whose fate is not known (not taken nor refused in time, or its ask given up, maybe on its way still)
  /// refuses a begin decided on a read begun before it gave up (`#doubted`): a read begun after hears it where it
  /// landed.
  #beginHere(sub: string, seed: Uint8Array, body: unknown, over: string | null, decidedOn: number | null, within?: Asked, confirmedReplace: string | null = null): Effect.Effect<void, CoreError> {
    return this.#turn(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      // (a begin on a read, none seen as it was decided (`#beginWith`): one seen now was heard meanwhile; the person's
      // `restart` goes on whatever is seen, as `#seen` of a device outside is only the chain a station told last)
      if (this.#beginning.has(sub) || this.root(sub) !== over || (decidedOn !== null && this.#seen.has(sub))) return yield* Effect.fail(this.#begunMeanwhile());
      const doubt = this.#doubted.get(sub);
      if (decidedOn !== null && doubt !== undefined && decidedOn <= doubt) return yield* Effect.fail(this.notKnownNone());
      this.#beginning.set(sub, over);
      const signing = Effect.flatten(Effect.ensuring(this.#signHere(sub, seed, "genesis", body, false, within, 0, null, null, decidedOn === null, confirmedReplace), Effect.sync(() => void this.#beginning.delete(sub))));
      // (not pinned, it may land yet, refused as it was by one station while another still had it on its way)
      yield* Effect.onExit(signing, (exit) => Effect.sync(() => {
        if (exit._tag === "Success") this.#doubted.delete(sub);
        else this.#doubted.set(sub, this.#readNo.get(sub) ?? 0);
      }));
    }));
  }

  /// The refusal of a genesis whose lock was begun or pinned meanwhile (`#beginHere`): what to do, see how it stands.
  #begunMeanwhile(): CoreError {
    return new CoreError("personal_begun", t("core-misc.personal.begunMeanwhile"), 409);
  }

  /// The refusal of a genesis where the cloud keeps another lock and nothing the stations or the cloud keep of it holds
  /// by its signatures (`#surfaceCloudLock`): this device goes by none of it; what to do.
  #unheld(): CoreError {
    return new CoreError("personal_unheld", t("core-misc.personal.unheld"), 409);
  }

  /// Like `begin`, also reading `extraKeys` in the same single biometric prompt (`#unsealWith`) when the personal
  /// signer key already exists (`made === null`), or reading `extraKeys` as the single prompt when generating it anew.
  /// `over`: the root of the lock pinned it is begun in place of (`restart`), none for one begun where none is.
  #beginWith(sub: string, reason: string, extraKeys: readonly string[], over: string | null, decidedOn: number | null, signGenesisRecovery?: (deviceKey: string) => { pub: string; sig: string }): Effect.Effect<{ seed: Uint8Array; extra: (Uint8Array | null)[] }, CoreError> {
    const { host } = this.#env;
    return Effect.gen({ self: this }, function* () {
      // (the lock seen as it was asked for, before the person is: one heard while they were asked is one begun meanwhile.
      // A begin on a read, not the person's `restart`, begins none over a lock seen: this device asks to join it)
      const seenAt = this.#seen.get(sub);
      if (decidedOn !== null && seenAt !== undefined && this.root(sub) === null) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const seen = seenAt === undefined ? null : rootOf(seenAt);
      // Snapshot the exact root the person sees BEFORE the biometric prompt so a concurrent root arriving while the
      // prompt is open can never be silently overwritten by `replace` (under `nonCasHead`, target the foreign Cloud root).
      const nonCasRoot = this.#nonCasHead.get(sub)?.cloudRoot ?? null;
      const confirmedReplace = decidedOn === null ? (nonCasRoot ?? seen ?? over) : null;
      const hasExtraRead = extraKeys.length > 0 && (host.secureGetMany !== undefined || host.secureGet !== undefined);
      const { id: key, seed: made } = yield* this.#madeKey(hasExtraRead ? null : reason);
      const id = yield* this.#env.device();
      let seed: Uint8Array;
      let extra: (Uint8Array | null)[] = [];
      if (made === null) {
        const unsealed = yield* this.#unsealKeyWith(KEY, reason, extraKeys);
        seed = unsealed.seed;
        extra = unsealed.extra;
      } else {
        seed = made;
        if (extraKeys.length > 0 && host.secureGetMany) {
          extra = [...(yield* Effect.mapError(host.secureGetMany(extraKeys, { user: true, reason }), (e) => CoreError.refused(e, "personal_no_key")))];
        } else if (extraKeys.length > 0 && host.secureGet) {
          for (const k of extraKeys) extra.push(yield* Effect.mapError(host.secureGet(k, { user: true, reason }), (e) => CoreError.refused(e, "personal_no_key")));
        }
      }
      // The chains it leaves behind: the one pinned, and one seen where this device was outside it (a station that
      // refused this device keeps it still, and is to be brought the new one, not taken for a lock begun elsewhere).
      // (the one pinned let go of as the genesis lands: `#landed`)
      const leaving = [...new Set([over, seen, nonCasRoot].filter((r): r is string => r !== null))];
      // (its signer said in the genesis, made now where it has none: a lock begun anew on a new app, before it asked to
      // be let in anywhere, said none, and its device signed nothing of a workspace after, no `#restate` coming unasked;
      // a newcomer's says it, its signer made as it asks, round 24 of apps/mbui/e2e/locks-moved.ts, 2026-11-14)
      if (this.#mySignKey() === null) yield* Effect.ignore(this.#env.makeSignKey?.() ?? Effect.void);
      const signKey = this.#mySignKey();
      const baseSig = signKey !== null && this.#env.signBase !== undefined
        ? yield* Effect.orElseSucceed(this.#env.signBase(tofuGenesisBaseBytes({ sub, base: id, key, sign_key: signKey })), () => null)
        : null;
      // (its wait made after the key's prompt: its time begins at the stations)
      this.#seenAsLanded.delete(sub);
      const genesisRecovery = signGenesisRecovery !== undefined && this.personRetireServed(sub) ? signGenesisRecovery(key) : undefined;
      const begun = yield* Effect.result(this.#beginHere(sub, seed, { sub, device: { key, id, label: this.#env.label(), ...(signKey !== null ? { sign_key: signKey } : {}), ...(baseSig !== null ? { base_sig: baseSig } : {}) }, ...(genesisRecovery !== undefined ? { recovery_pub: genesisRecovery } : {}) }, over, decidedOn, this.asked(), confirmedReplace));
      if (begun._tag === "Failure") {
        // (begun meanwhile by another ask of this device's, by the same key: that lock is the one asked for, its seed in
        // hand; another pinned meanwhile is told as the refusal says)
        if (begun.failure.code === "personal_begun" && over === null && this.#myKey === key && this.#keyOf(sub) === key && this.standing(sub) === "member") return { seed, extra };
        return yield* Effect.fail(begun.failure);
      }
      // (and what was seen as it landed: a `restart` leaves every lock it knew of, a station's last word changing as the
      // person was asked; a begin decided on a read was refused where one was heard then, `#beginHere`)
      const landedOver = [...(this.#seenAsLanded.get(sub) ?? [])];
      this.#seenAsLanded.delete(sub);
      yield* this.#leave(sub, decidedOn !== null ? leaving : [...new Set([...leaving, ...landedOver])]);
      // (the chain seen where it stood outside is one it left: no lock begun elsewhere to this device, which began this
      // one. A device still on the one left goes on hearing it was replaced, `#heard`.)
      this.#putSeen(sub, null);
      this.#env.changed();
      return { seed, extra };
    });
  }

  /// A root this device's begin went over as it landed (seen then, or replaced at the cloud): left with the others.
  #landedOver(sub: string, root: string): void {
    const roots = this.#seenAsLanded.get(sub) ?? new Set<string>();
    roots.add(root);
    this.#seenAsLanded.set(sub, roots);
  }

  /// Done once what this device signs of `sub`'s lock now (a genesis begun by another ask of its, `#beginHere`) is done:
  /// a caller about to ask the person to begin it sees then whether it was begun meanwhile.
  settled(sub: string): Effect.Effect<void> {
    return this.#turn(sub).withPermits(1)(Effect.void);
  }

  /// Whether this device could begin its person's lock with no one asked: it seals what it keeps, has made no key of its
  /// own yet (made now, its seed is in hand once; made before, reading it asks the person), and knows of no lock of
  /// theirs. What it read of the stations is `beginQuietly`'s to say.
  mayBeginQuietly(sub: string): boolean {
    const { host } = this.#env;
    const retrying = this.#cloudGenesis.get(sub)?.replace === null && this.#myKey !== null && this.#cloudGenesis.get(sub)?.entry.sig?.key === this.#myKey;
    return host.appKeys === true && host.secureSet !== undefined && this.#loaded.has(sub) && (this.#myKey === null || retrying) && this.#prereg.get(sub)?.claimed !== true && !this.#tofuWal.has(sub) && this.standing(sub) === "none";
  }

  /// The person's lock begun here with no one asked, where the caller found this device the one to (views/lock.ts
  /// `ownLockFor`): only as `mayBeginQuietly` says, and once every station of theirs that may keep it answered a read
  /// of it this run (`stations.answered`; one begun before they answered could be a second lock for someone who has
  /// one). The key is made now and its seed, in hand, also puts on the devices approved in workspaces' locks
  /// (`#addApproved`). Whether it began.
  ///
  /// `acted`: begun on the person's own act (a newcomer's app asking to be let in where the chain moved, views/pair.ts
  /// `ownLogFor`), its read of their lock just made and found none: not waited for every station's answer. That read
  /// heard every station it reached keep none and, none keeping it, the cloud say none, which is what `begin` and `open`
  /// begin a lock on with an ask, and the ask adds nothing known; waiting for a station that did not answer kept them out
  /// of the workspace on a machine they may not be able to turn on, where before a move they got in (the lead,
  /// 2026-11-14, after the owner refused a wait said in words). `answered` stays for what nobody asked for (`ownLockFor`).
  beginQuietly(sub: string, acted = false, read?: LockRead | null): Effect.Effect<boolean, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.mayBeginQuietly(sub) || !this.heardNone(sub, acted, read) || (!acted && this.#env.stations?.answered?.(sub) !== true)) return false;
      const saved = this.#cloudGenesis.get(sub);
      const retrying = saved !== undefined && saved.replace === null && this.#myKey !== null && saved.entry.sig?.key === this.#myKey;
      let key: string;
      let seed: Uint8Array | null;
      let body: unknown;
      if (retrying) {
        key = this.#myKey!;
        seed = null;
        body = saved.entry.body;
      } else {
        const made = yield* this.#madeKey(null, true);
        if (made.seed === null) return false;
        key = made.id;
        seed = made.seed;
        const id = yield* this.#env.device();
        if (this.#mySignKey() === null) yield* Effect.ignore(this.#env.makeSignKey?.() ?? Effect.void);
        const signKey = this.#mySignKey();
        body = { sub, device: { key, id, label: this.#env.label(), ...(signKey !== null ? { sign_key: signKey } : {}) } };
      }
      const begun = yield* Effect.result(this.#beginHere(sub, seed ?? new Uint8Array(0), body, null, this.#decidedOn(sub, read)));
      if (begun._tag === "Failure") {
        // Only forget the freshly generated key if no persisted in-flight genesis signed by it remains (cleared on
        // definitive `409 lock_exists`, `#pin`, or `forget`; retained on lost Cloud responses and station refusals).
        const pending = this.#cloudGenesis.get(sub);
        if (pending === undefined || pending.entry.sig?.key !== key) {
          yield* this.#keying.withPermits(1)(Effect.suspend(() => {
            if (this.#keyFresh !== key || this.#myKey !== key) return Effect.void;
            this.#keyFresh = null;
            this.#clearFreshSeed();
            this.#myKey = null;
            return Effect.ignore(this.#write(KEY_ID, null));
          }));
        }
        if (begun.failure.code === "personal_begun") return false;
        return yield* Effect.fail(begun.failure);
      }
      const approveSeed = seed ?? (this.#freshSeed?.key === key ? this.#freshSeed.seed.slice() : null);
      this.#keyFresh = null;
      this.#clearFreshSeed();
      if (approveSeed !== null) {
        try {
          yield* this.#addApproved(sub, approveSeed);
        } finally {
          approveSeed.fill(0);
        }
      }
      return true;
    });
  }

  /// Turned on here, where the person has no lock yet (its stations heard from: not knowing is not none, `heardNone`).
  open(sub: string, reason: string, signGenesisRecovery?: (deviceKey: string) => { pub: string; sig: string }): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const read = yield* this.refresh(sub, undefined, this.asked(), false, true);
      if (this.standing(sub) !== "none") return null;
      if (!this.heardNone(sub, false, read)) return yield* Effect.fail(this.notKnownNone(read));
      yield* this.#beginWith(sub, reason, [], null, this.#decidedOn(sub, read), signGenesisRecovery);
      return null;
    });
  }

  /// A chat's grant signed: the lock begun first where there is none, refused on a device outside it.
  signGrant(sub: string, body: Omit<GrantBody, "v" | "sub">, reason: string): Effect.Effect<SignedGrant, CoreError> {
    return Effect.gen({ self: this }, function* () {
      // (read of the grant's own station alone: every station of the person's asked, one offline held the person's
      // fingerprint back until it timed out, 2026-11-09)
      // Two waits: one for the read before the person is asked, one for what is signed after. One begun at the read
      // would be over once they answered, and stations that answer would not be waited on for what is signed: the
      // cloud alone would take it (the root AGENTS.md, The cloud is the account system).
      let read = yield* Effect.result(this.refresh(sub, body.station, this.asked()));
      // (not on it as its own station tells: all of them read, before one is begun (`heardNone`) or the act refused)
      if (read._tag === "Success" && this.standing(sub) !== "member") read = yield* Effect.result(this.refresh(sub, undefined, this.asked(), false, true));
      const standing = this.standing(sub);
      // Not heard from the cloud, no lock known here is not no lock: one begun now would take its place.
      if (read._tag === "Failure" && standing === "none") return yield* Effect.fail(read.failure);
      if (standing === "none" && !this.heardNone(sub, false, read._tag === "Success" ? read.success : null)) return yield* Effect.fail(this.notKnownNone(read._tag === "Success" ? read.success : null));
      if (standing === "outside") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      if (standing === "replaced") return yield* Effect.fail(new CoreError("personal_replaced", t("core-misc.personal.replaced")));
      const seed = standing === "none" ? yield* this.begin(sub, reason, read._tag === "Success" ? read.success : null) : yield* this.#unseal(sub, reason);
      const within = this.asked();
      yield* this.#signAgain(sub, seed, within);
      yield* this.#restate(sub, seed, within);
      yield* this.#addApproved(sub, seed, within);
      const whole: GrantBody = { v: 1, sub, ...body };
      return { body: whole, sig: { key: this.#keyOf(sub)!, sig: hex(ed25519.sign(grantBytes(whole), seed)) } };
    });
  }

  /// What the person says of a rig of theirs, signed (rig-form.ts: a chat's grant, one taken back, its settings, the
  /// rig taken into a workspace): refused on a device outside their lock, which a rig is added with (`root`), so there
  /// is one. `station`: the station it goes through, read of alone.
  signRig<B>(sub: string, kind: RigKind, body: B, reason: string, station?: string): Effect.Effect<RigSigned<B>, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const one = yield* Effect.result(this.refresh(sub, station, this.asked()));
      // (not on it as that station tells: all of them read before the act is refused)
      if (one._tag === "Success" && station !== undefined && this.standing(sub) !== "member") yield* Effect.result(this.refresh(sub, undefined, this.asked()));
      const standing = this.standing(sub);
      // (a rig pinned its person's lock as it was added: with none known here, this device is not on the one it pinned)
      if (standing === "none" || standing === "outside") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      if (standing === "replaced") return yield* Effect.fail(new CoreError("personal_replaced", t("core-misc.personal.replaced")));
      const seed = yield* this.#unseal(sub, reason);
      // (as `signGrant`: with the seed in hand, the lock put right first; the rig is given the chain after, rigs.ts)
      const after = this.asked();
      yield* this.#signAgain(sub, seed, after);
      yield* this.#restate(sub, seed, after);
      yield* this.#addApproved(sub, seed, after);
      return { body, sig: { key: this.#keyOf(sub)!, sig: hex(ed25519.sign(rigBytes(kind, body, sha256), seed)) } };
    });
  }

  /// Grants signed at one go, the person asked once; refused on a device not on the lock.
  signGrants(sub: string, bodies: Omit<GrantBody, "v" | "sub">[], reason: string): Effect.Effect<SignedGrant[], CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const seed = yield* this.#unseal(sub, reason);
      const within = this.asked();
      yield* this.#signAgain(sub, seed, within);
      yield* this.#restate(sub, seed, within);
      yield* this.#addApproved(sub, seed, within);
      const myKey = this.#keyOf(sub)!;
      return bodies.map((body) => {
        const whole: GrantBody = { v: 1, sub, ...body };
        return { body: whole, sig: { key: myKey, sig: hex(ed25519.sign(grantBytes(whole), seed)) } };
      });
    });
  }

  /// Grants taken back, signed at one go, the person asked once (none: nobody asked); refused on a device not on the
  /// lock. `station`: the station it goes through, read of alone.
  signRevokes(sub: string, bodies: Omit<RevokeBody, "v" | "sub">[], reason: string, station?: string): Effect.Effect<SignedRevoke[], CoreError> {
    return Effect.gen({ self: this }, function* () {
      const one = yield* Effect.result(this.refresh(sub, station, this.asked()));
      // (not on it as that station tells: all of them read before the act is refused)
      if (one._tag === "Success" && station !== undefined && this.standing(sub) !== "member") yield* Effect.result(this.refresh(sub, undefined, this.asked()));
      const standing = this.standing(sub);
      if (standing === "replaced") return yield* Effect.fail(new CoreError("personal_replaced", t("core-misc.personal.replaced")));
      if (standing !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      if (bodies.length === 0) return [];
      const seed = yield* this.#unseal(sub, reason);
      const within = this.asked();
      yield* this.#signAgain(sub, seed, within);
      yield* this.#restate(sub, seed, within);
      yield* this.#addApproved(sub, seed, within);
      const myKey = this.#keyOf(sub)!;
      return bodies.map((body) => {
        const whole: RevokeBody = { v: 1, sub, ...body };
        return { body: whole, sig: { key: myKey, sig: hex(ed25519.sign(revokeBytes(whole), seed)) } };
      });
    });
  }

  /// Their lock begun with nobody asked where an act of theirs on it would begin it (`seedFor`'s `begins`) and this
  /// device may (`beginQuietly`'s `acted`), ahead of that act: a code shown here goes with its root (views/pair.ts
  /// `rootsOf`), and the act asks only once the code is proved. Never unseals, never asks; nothing done otherwise.
  beginForQuietly(sub: string): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      if (this.standing(sub) !== "none" || this.#env.begins?.(sub) !== true || !this.mayBeginQuietly(sub)) return;
      const read = yield* Effect.result(this.refresh(sub, undefined, this.asked()));
      if (read._tag === "Failure" || this.standing(sub) !== "none" || !this.mayBeginQuietly(sub)) return;
      yield* Effect.ignore(this.beginQuietly(sub, true));
    });
  }

  /// The key's seed for an act of the person's own on their lock (`reason` its ask): unsealed where this device is on
  /// it; where they have none and the act begins one (`begins`: a member a moved workspace's chain carries bound to no
  /// log, this device an own app of theirs there, approving or taking off a device of theirs), their lock read first
  /// (not knowing is not none) and begun on that act as views/pair.ts `ownLogFor` begins a newcomer's: with nobody asked
  /// where it may (`beginQuietly`'s `acted`), then the act's one ask, else begun with that one ask (`begin`). The
  /// bindings ride what the act then signs (`#restate`). The lead, 2026-11-14: the same one ask as before the move,
  /// nobody else involved.
  seedFor(sub: string, reason: string): Effect.Effect<Uint8Array, CoreError> {
    return Effect.map(this.seedForWith(sub, reason, []), (r) => r.seed);
  }

  /// Like `seedFor`, also reading `extraKeys` in the same prompt (`secureGetMany`) whether already a member or beginning the lock.
  seedForWith(sub: string, reason: string, extraKeys: readonly string[]): Effect.Effect<{ seed: Uint8Array; extra: (Uint8Array | null)[] }, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (this.standing(sub) === "none" && this.#env.begins?.(sub) === true) {
        const read = yield* Effect.result(this.refresh(sub, undefined, this.asked()));
        if (this.standing(sub) === "none") {
          if (read._tag === "Failure") return yield* Effect.fail(read.failure);
          if (!this.heardNone(sub, true, read.success)) return yield* Effect.fail(this.notKnownNone(read.success));
          if (!(this.mayBeginQuietly(sub) && (yield* this.beginQuietly(sub, true, read.success)))) {
            return yield* this.#beginWith(sub, reason, extraKeys, null, this.#decidedOn(sub, read.success));
          }
        }
      }
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      return yield* this.#unsealWith(sub, reason, extraKeys);
    });
  }

  /// Whether this device is on `sub`'s lock, or begins it on an act of theirs (`seedFor`).
  #mayAct(sub: string): boolean {
    return this.standing(sub) === "member" || (this.standing(sub) === "none" && this.#env.begins?.(sub) === true);
  }

  /// A new device let in here, face to face, signed with `seed` (else the person is asked now): the whole lock then, for
  /// it to pin. `device.sign_key`, the key it signs workspaces' locks with as its hello said, goes into its entry.
  addDevice(sub: string, device: Device, reason: string, seed: Uint8Array | null = null, supersedeSameId = false): Effect.Effect<Entry[], CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#mayAct(sub)) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const signed = seed ?? (yield* this.seedFor(sub, reason));
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      // (one wait for all it signs, made after the person was asked)
      const within = this.asked();
      yield* this.#signAgain(sub, signed, within);
      yield* this.#restate(sub, signed, within);
      const { key, id, label, sign_key } = device;
      const myKey = this.#keyOf(sub);
      const stale = supersedeSameId
        ? [...(this.chain(sub)?.devices.values() ?? [])].filter((d) => d.id === id && d.key !== key && d.key !== myKey).map((d) => d.key)
        : [];
      // (a key not of the form is not written: nothing would read it, `signKeys`)
      yield* this.#append(sub, signed, "device", { key, id, label, ...(sign_key !== undefined && SIGN_KEY.test(sign_key) ? { sign_key } : {}) }, false, within);
      // A successful pairing supersedes every stale key for the same device id.
      for (const oldKey of stale) yield* this.#append(sub, signed, "device.remove", { key: oldKey }, false, within);
      yield* this.#addApproved(sub, signed, within);
      return this.#pinned.get(sub) ?? [];
    });
  }

  /// Commit removal of all sibling keys in one turn and one Cloud CAS.
  removeDevice(sub: string, key: string, reason: string): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const myKey = this.#keyOf(sub);
      const targetId = this.chain(sub)?.devices.get(key)?.id ?? null;
      const seed = yield* this.#unseal(sub, reason);
      const within = this.asked();
      // (not said again where it takes itself off, nor what it lost signed again)
      if (key !== myKey) yield* this.#signAgain(sub, seed, within);
      if (key !== myKey) yield* this.#restate(sub, seed, within);
      yield* Effect.flatMap(
        this.#turn(sub).withPermits(1)(this.#removeDeviceBatchInTurn(sub, seed, key, myKey, targetId, within)),
        (rest) => rest,
      );
      if (key !== myKey) {
        yield* this.#addApproved(sub, seed, within);
      }
      this.#env.told?.(sub, this.#pinned.get(sub) ?? []);
      return null;
    });
  }

  /// Inside `#turn(sub)`: atomically resolves all active keys sharing `targetId`
  /// and commits all `device.remove` entries together so multi-key revocation never splits mid-batch.
  #removeDeviceBatchInTurn(
    sub: string,
    seed: Uint8Array,
    primaryKey: string,
    myKey: string | null,
    targetId: string | null,
    within: Asked | undefined,
    tries = 0,
  ): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const pinned = this.#pinned.get(sub) ?? [];
      if (pinned.length === 0) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const currentChain = checkChain(pinned, sub);
      const siblingKeys = primaryKey !== myKey && targetId !== null
        ? [...(currentChain?.devices.values() ?? [])].filter((d) => d.id === targetId && d.key !== primaryKey && d.key !== myKey).map((d) => d.key)
        : [];
      const toSign = [primaryKey, ...siblingKeys];
      if (toSign.length === 1) {
        return yield* this.#signHere(sub, seed, "device.remove", { key: toSign[0]! }, false, within, 0, null);
      }
      return yield* this.#signBatchHere(
        sub,
        seed,
        toSign.map((remKey) => ({ kind: "device.remove" as const, body: { key: remKey } })),
        within,
        tries,
        () => this.#removeDeviceBatchInTurn(sub, seed, primaryKey, myKey, targetId, within, tries + 1),
      );
    });
  }

  /// Unified multi-entry signing & Cloud-first linear CAS helper inside `#turn(sub)` (used solely for atomic sibling
  /// `device.remove` batches): commits all entries atomically via Cloud CAS first, pins locally, and fast-path forwards
  /// to reachable stations.
  #signBatchHere(
    sub: string,
    seed: Uint8Array,
    ops: readonly { kind: "device.remove"; body: { key: string } }[],
    within: Asked | undefined,
    tries: number,
    retryInTurn: () => Effect.Effect<Effect.Effect<null, CoreError>, CoreError>,
  ): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const pinned = this.#pinned.get(sub) ?? [];
      const after = pinned;
      const signingKey = this.#keyOf(sub) ?? this.#myKey!;
      let chain = after;
      const entries: Entry[] = [];
      for (const op of ops) {
        const e = this.#entry(sub, seed, signingKey, op.kind, op.body, chain);
        entries.push(e);
        chain = [...chain, e];
      }
      if (checkChain(chain, sub) === null) return yield* Effect.fail(new CoreError("lock_invalid", t("core-misc.lock.chainInvalid")));
      const committed = yield* this.#commitAppendToCloud(sub, chain, entries, false);
      if (committed !== "ok") {
        for (const e of entries) this.#handled.add(hashOf(e));
        const now = this.#pinned.get(sub) ?? [];
        const moved = now.length !== pinned.length || (now.length > 0 && entryHash(now[now.length - 1]!) !== entryHash(pinned[pinned.length - 1]!));
        if (moved && tries < AGAIN_MOST) {
          return yield* retryInTurn();
        }
        return yield* Effect.fail(committed.error);
      }
      yield* this.#tookAll(sub, chain);
      yield* this.#fastPathStations(sub, this.#pinned.get(sub) ?? chain, within);
      return Effect.succeed(null);
    });
  }

  /// An app device of the person's that a moved workspace's chain carries and their own lock never had (rules/src/lock/
  /// state4.mbt `carry_of`: a device whose id the log never put on, by the chain's signer), taken off: put on under a key
  /// made here and thrown away, saying that key as its signer too, then taken off by that key, in one turn and one ask
  /// (`seed`, as `removeDevice`). Once the log put its id on, the chain carries it no more, and once taken off it is
  /// off: had the removal lost its place, the device would be on with a key and a signer nobody holds, still letting
  /// nothing in. Never this device.
  removeCarried(sub: string, id: string, label: string, reason: string): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#mayAct(sub)) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const on = (c: Chain | null) => c === null || [...c.devices.values()].some((d) => d.id === id);
      if (this.standing(sub) === "member" && on(this.chain(sub))) return yield* Effect.fail(CoreError.invalid("the device is on their own lock: taken off by its key"));
      // (their lock begun first where they have none: `seedFor`)
      const seed = yield* this.seedFor(sub, reason);
      if (on(this.chain(sub))) return yield* Effect.fail(CoreError.invalid("the device is on their own lock: taken off by its key"));
      const within = this.asked();
      yield* this.#signAgain(sub, seed, within);
      yield* this.#restate(sub, seed, within);
      const thrown = new Uint8Array(32);
      this.#env.host.randomBytes(thrown);
      const key = `ed25519:${hex(ed25519.getPublicKey(thrown))}`;
      thrown.fill(0);
      yield* this.#append(sub, seed, "device", { key, id, label, sign_key: key }, false, within);
      yield* this.#append(sub, seed, "device.remove", { key }, false, within);
      this.#env.told?.(sub, this.#pinned.get(sub) ?? []);
      return null;
    });
  }

  /// A web page of the person's on their own lock (`web {id, label, exp}`: let in until `exp` to every workspace whose
  /// chain moved to its people's logs, src/lock-moved.ts; the same id with a later `exp`, renewed), or taken off
  /// (`web.remove {id}`): signed as a device is put on or taken off (`addDevice`, `removeDevice`), no statement and no
  /// body, the person asked once (`seed`, read as they were asked already, asks nothing more).
  web(sub: string, kind: "web" | "web.remove", body: { id: string; label?: string; exp?: number }, reason: string, seed: Uint8Array | null = null): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#mayAct(sub)) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const signed = seed ?? (yield* this.seedFor(sub, reason));
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const within = this.asked();
      yield* this.#signAgain(sub, signed, within);
      yield* this.#restate(sub, signed, within);
      const said = kind === "web" ? { id: body.id, label: body.label ?? "", exp: body.exp ?? 0 } : { id: body.id };
      yield* this.#append(sub, signed, kind, said, false, within);
      yield* this.#addApproved(sub, signed, within);
      return null;
    });
  }

  /// Statements of workspace `ws` said on the person's own lock (src/lock-statements.ts), the person asked once as
  /// taking a device off asks them (`removeDevice`, whose way it goes: what lost its place signed again first, its own
  /// device said again, the devices approved elsewhere put on after): each an entry `ws {t, h}` signed by this device.
  /// Only the commitments reach Cloud. Send the bodies directly to workspace stations.
  say(sub: string, ws: string, make: Statements, reason: string, seed: Uint8Array | null = null): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (this.standing(sub) !== "member") return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const owned = seed === null;
      const signed = seed ?? (yield* this.#unseal(sub, reason));
      return yield* Effect.ensuring(
        Effect.gen({ self: this }, function* () {
          const within = this.asked();
          yield* this.#signAgain(sub, signed, within);
          yield* this.#restate(sub, signed, within);
          const ahead = Effect.suspend((): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> => {
            return this.#state(sub, signed, ws, make, within);
          });
          yield* Effect.flatMap(this.#turn(sub).withPermits(1)(ahead), (rest) => rest);
          yield* this.#addApproved(sub, signed, within);
          return null;
        }),
        Effect.sync(() => { if (owned) signed.fill(0); }),
      );
    });
  }

  #state(sub: string, seed: Uint8Array, ws: string, make: Statements, within: Asked | undefined, tries = 0): Effect.Effect<Effect.Effect<null, CoreError>, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const pinned = this.#pinned.get(sub) ?? [];
      if (pinned.length === 0) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const after = pinned;
      const made = make(after);
      if (made instanceof CoreError) return yield* Effect.fail(made);
      const root = entryHash(pinned[0]!);
      let chain = after;
      const myKey = this.#keyOf(sub)!;
      // (what goes with them, before them: shown as nothing of its own)
      const also: Entry[] = [];
      for (const x of made.also ?? []) {
        const e = this.#entry(sub, seed, myKey, x.kind, x.body, chain);
        also.push(e);
        chain = [...chain, e];
      }
      const entries: Entry[] = [];
      for (const b of made.bodies) {
        // (its commitment: the workspace's tag in this log, the body's hash, rules/src/lock/body.mbt)
        const h: string = rules.body_hash_js(b, crypto);
        if (h.startsWith("!")) return yield* Effect.fail(new CoreError("lock_invalid", h.slice(1)));
        const e = this.#entry(sub, seed, myKey, "ws", { t: rules.ws_tag_js(ws, root, crypto) as string, h }, chain);
        entries.push(e);
        chain = [...chain, e];
      }
      if (entries.length === 0 && also.length === 0) return Effect.succeed(null);
      if (checkChain(chain, sub) === null) return yield* Effect.fail(new CoreError("lock_invalid", t("core-misc.lock.chainInvalid")));
      // Persist-before-publish: durably keep plaintext statement bodies locally BEFORE posting salted `{ t, h }`
      // commitments to Cloud CAS so a crash after Cloud commits never loses the plaintext bodies permanently.
      const bodyHashes = new Set(entries.map((e) => (e.body as { h?: unknown })?.h).filter((h): h is string => typeof h === "string"));
      const addedBodyHashes = yield* this.#keepBodies(ws, made.bodies, bodyHashes);
      // Commit ONLY the signed entries (`ws { t, h }` commitments + `also`) to Cloud linear CAS first — plaintext
      // statement bodies NEVER leave the device/workspace stations.
      const committedRes = yield* Effect.result(this.#commitAppendToCloud(sub, chain, [...also, ...entries], false));
      if (committedRes._tag === "Failure") {
        if (addedBodyHashes.size > 0 && !isUncertainCloudTransport(committedRes.failure)) this.#env.stations?.unkeep?.(ws, addedBodyHashes);
        return yield* Effect.fail(committedRes.failure);
      }
      const committed = committedRes.success;
      if (committed !== "ok") {
        if (addedBodyHashes.size > 0) this.#env.stations?.unkeep?.(ws, addedBodyHashes);
        for (const e of [...also, ...entries]) this.#handled.add(hashOf(e));
        const now = this.#pinned.get(sub) ?? [];
        const moved = now.length !== pinned.length || (now.length > 0 && entryHash(now[now.length - 1]!) !== entryHash(pinned[pinned.length - 1]!));
        if (moved && tries < AGAIN_MOST) return yield* this.#state(sub, seed, ws, make, within, tries + 1);
        return yield* Effect.fail(committed.error);
      }
      // Record user-visible descriptions, pin locally, and fast-path forward entries + bodies ONLY to `ws`'s stations.
      const said: [string, { act: Act | null; name: string; role?: string }][] = [];
      entries.forEach((e, i) => {
        const as = made.shown[i];
        if (as === undefined || as.act === null) return;
        this.#shown.set(hashOf(e), as);
        said.push([hashOf(e), as]);
      });
      if (said.length > 0) {
        const kept = [...(this.#stated.get(sub) ?? []), ...said].slice(-STATED_KEPT);
        this.#stated.set(sub, kept);
        this.#env.runner.fork(Effect.ignore(this.#write(statedAs(sub), utf8(JSON.stringify(kept))), { log: "Unhandled", message: "personal lock: statements kept" }));
      }
      yield* this.#tookAll(sub, chain);
      yield* this.#fastPathStations(sub, this.#pinned.get(sub) ?? chain, within, { ws, bodies: made.bodies });
      return Effect.succeed(null);
    });
  }

  /// In a turn: `chain` (the chain pinned and what this device signed after it) taken by a station: pinned where it goes
  /// on from the chain pinned now, else kept with it, the rules choosing (`#chosen`); what is pending of it so no more.
  #tookAll(sub: string, chain: Entry[]): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const now = this.#pinned.get(sub) ?? [];
      if (now.length <= chain.length && now.every((e, i) => entryHash(e) === entryHash(chain[i]!))) yield* this.#pin(sub, chain);
      else {
        const t = this.#chosen(sub, chain);
        if (t !== null && t.changed) yield* this.#pin(sub, t.kept.entries, t.kept.aside);
      }
      this.#putSeen(sub, null);
      this.#env.changed();
    });
  }

  /// The lock a device that let this one in brought (the connection proved by the code shown there): pinned, and its
  /// genesis no longer one this device left behind (`#left`).
  /// `by`: a join the person began of a lock their stations keep beside the one pinned (views/pair.ts `personalBegin`'s
  /// `elsewhere`), the devices whose code was typed (one, or those that ended after it checked, `recoverJoined`). The
  /// code is what vouches for that lock: it is taken only with one of those devices on it, and then the lock pinned
  /// before is left in the same step (`#leave`), so it is not told of as one kept elsewhere again.
  /// Without `by`, a lock of another genesis than the one this device is on (`member`) is not taken: an approval that
  /// brings one this device did not ask to join (a workspace's approver adding `person:<sub>`) leaves it as it is.
  joined(sub: string, entries: Entry[], by?: ReadonlySet<string>): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const chain = checkChain(entries, sub);
      const slot = this.#prereg.get(sub);
      const claimedKey = slot?.claimed === true ? slot.key : null;
      const hasMine = chain !== null && ((this.#myKey !== null && chain.devices.has(this.#myKey)) || (claimedKey !== null && chain.devices.has(claimedKey)));
      if (!hasMine) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      const before = this.root(sub);
      const other = before !== null && before !== entryHash(entries[0]!);
      if (by !== undefined) {
        // (the device whose code was typed on it: that device's own lock, as it vouched for it; also with nothing
        // pinned, where the stations keep several geneses and none is chosen by itself, views/pair.ts `approvedNow`)
        if (![...chain.devices.values()].some((d) => by.has(d.id))) return yield* Effect.fail(new CoreError("personal_outside", t("core-misc.personal.outside")));
      } else if (other && this.standing(sub) === "member") return;
      yield* this.#takeJoined(sub, entries, by !== undefined && other ? [before!] : []);
      this.#env.changed();
    });
  }

  #takeJoined(sub: string, entries: Entry[], leaving: string[]): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.#pin(sub, entries);
      this.#putSeen(sub, null);
      this.#candidates.delete(sub);
      yield* this.#leave(sub, leaving);
    });
  }

  #pruneRejectedRoots(sub: string, take: readonly string[]): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const had = this.#joinRoots.get(sub);
      if (had === undefined) return;
      const roots = had.roots.filter((r) => !take.includes(r.root));
      if (roots.length === had.roots.length) return;
      const next = roots.length > 0 ? { ...had, roots } : undefined;
      yield* Effect.mapError(this.#write(joinRootsAs(sub), next ? utf8(JSON.stringify(next)) : null), (e) => new CoreError("storage", e.message));
      if (this.#joinRoots.get(sub) !== had) {
        yield* this.#pruneRejectedRoots(sub, take);
        return;
      }
      if (next) this.#joinRoots.set(sub, next);
      else this.#joinRoots.delete(sub);
    });
  }

  #writeJoinRoots(sub: string): Effect.Effect<void> {
    return Effect.ignore(Effect.suspend(() => {
      const now = this.#joinRoots.get(sub);
      return this.#write(joinRootsAs(sub), now === undefined ? null : utf8(JSON.stringify(now)));
    }));
  }

  #updateJoinRoots(sub: string, update: (r: JoinRoot) => JoinRoot | null): Effect.Effect<void> {
    const had = this.#joinRoots.get(sub);
    if (had === undefined) return Effect.void;
    const roots = had.roots.map(update).filter((r): r is JoinRoot => r !== null);
    if (roots.length === had.roots.length && roots.every((r, i) => r === had.roots[i])) return Effect.void;
    if (roots.length === 0) this.#joinRoots.delete(sub);
    else this.#joinRoots.set(sub, { ...had, roots });
    return this.#writeJoinRoots(sub);
  }

  /// `root`, said of `sub`'s own lock by device `by` on a connection where it proved it knows the code it showed (views/
  /// pair.ts `tryOne`), kept before this device's confirmation goes: that device may sign this one on after the try ends,
  /// and the lock is then taken as it is told (`#joinable`). A replacement requires an explicit join elsewhere
  /// and the current pin; a write that fails fails, so the confirmation is not sent on what is not kept. Whether it was kept: only
  /// then is the person told the device joins by itself (views/pair.ts `signLater`).
  noteJoinRoot(sub: string, root: string, by: string, allowReplace = false): Effect.Effect<boolean, CoreError> {
    return this.#joinTurn(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      // (what is kept beside the lock not read yet: whether one is pinned is not known, so nothing is kept)
      if (!this.#loaded.has(sub) || this.#beginning.has(sub)) return false;
      const from = this.root(sub);
      if (!HASH_HEX.test(root) || (from !== null && (!allowReplace || root === from))) return false;
      const slot = this.#prereg.get(sub);
      const key = this.#myKey ?? (slot?.claimed === true ? slot.key : null);
      if (key === null) return false;
      const device = yield* this.#env.device();
      if (this.#beginning.has(sub) || this.root(sub) !== from) return false;
      const now = Math.floor(this.#env.host.nowMs() / 1000);
      const had = this.#joinRoots.get(sub);
      const kept = had !== undefined && had.key === key && had.device === device ? had.roots.filter((r) => (r.from ?? null) === from && now - r.at < JOIN_ROOT_SECS && !(r.root === root && r.by === by)) : [];
      const next: JoinRoots = { v: 1, key, device, roots: [...kept, { root, by, at: now, ...(from === null ? {} : { from }) }].slice(-JOIN_ROOTS_MOST) };
      yield* Effect.mapError(this.#write(joinRootsAs(sub), utf8(JSON.stringify(next))), asCoreError);
      if (this.#beginning.has(sub) || this.root(sub) !== from || this.#joinRoots.get(sub) !== had) {
        yield* this.#writeJoinRoots(sub);
        return false;
      }
      this.#joinRoots.set(sub, next);
      return true;
    }));
  }

  /// Whether `entries` is the lock a root said on a proved connection waits for (`noteJoinRoot`): of that root, holding by
  /// its signatures and not retired (a retired one lets that root go, its successor never followed), this device's key
  /// on it under this device's id, and one of the devices that said that root on it, within JOIN_ROOT_SECS of its saying
  /// it. What `recoverJoined` takes.
  #joinable(sub: string, entries: readonly Entry[], expectedFrom: string | null): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* () {
      const said = this.#joinRoots.get(sub);
      if (said === undefined || entries.length === 0 || this.#isLeft(sub, entries)) return false;
      const now = Math.floor(this.#env.host.nowMs() / 1000);
      const root = entryHash(entries[0]!);
      const by = new Set(said.roots.filter((r) => (r.from ?? null) === expectedFrom && r.root !== expectedFrom && r.root === root && now - r.at < JOIN_ROOT_SECS).map((r) => r.by));
      if (by.size === 0) return false;
      const c = checkChain(entries, sub);
      if (c === null) return false;
      if (c.retired === true) {
        // (that root retired by its own signatures: what was said of it is done with, a copy from before its retirement
        // never taken after, its successor never followed)
        yield* this.#updateJoinRoots(sub, (r) => r.root === root ? null : r);
        return false;
      }
      const slot = this.#prereg.get(sub);
      const keys = [this.#myKey, slot?.claimed === true ? slot.key : null].filter((k): k is string => k !== null && k === said.key);
      const id = yield* Effect.orElseSucceed(this.#env.device(), () => null);
      if (this.#joinRoots.get(sub) !== said || this.root(sub) !== expectedFrom) return false;
      if (id === null || id !== said.device || !keys.some((k) => c.devices.get(k)?.id === id)) return false;
      return [...c.devices.values()].some((d) => by.has(d.id));
    });
  }

  /// Of `chains` (a read's, each a station's or the cloud's), the one a root said on a proved connection waits for
  /// (`#joinable`): each such root's chains put together by the rules' fork choice (`#mergeSameRoot`), so a retirement
  /// one of them tells lets that root go whatever another serves; null where none is.
  #joinCandidate(sub: string, chains: readonly Entry[][], expectedFrom: string | null): Effect.Effect<Entry[] | null> {
    return Effect.gen({ self: this }, function* () {
      const said = this.#joinRoots.get(sub);
      if (said === undefined) return null;
      const roots = new Set(said.roots.filter((r) => (r.from ?? null) === expectedFrom && r.root !== expectedFrom).map((r) => r.root));
      const byRoot = new Map<string, Entry[]>();
      for (const c of chains) {
        if (c.length === 0 || this.#isLeft(sub, c) || checkChain(c, sub) === null) continue;
        const r = entryHash(c[0]!);
        if (!roots.has(r)) continue;
        const had = byRoot.get(r);
        byRoot.set(r, had === undefined ? [...c] : this.#mergeSameRoot(sub, r, had, c));
      }
      for (const c of byRoot.values()) if (yield* this.#joinable(sub, c, expectedFrom)) return c;
      return null;
    });
  }

  /// The lock a device that let this one in put it on, read where that device's answer (`joined`'s chain) was lost on
  /// the way back (views/pair.ts `signedAnyway`): pinned as `joined` pins it, and given, or null where none is found.
  /// Taken only of a root that device said (`trustedRoots`, said on the connection to it once it proved it knows the
  /// code shown there) and with this device's key on it under this device's id, the chain holding by its signatures
  /// (`checkChain`): read of the stations as ever, and, where they show none such (one the bind has not reached yet
  /// shows what it refused before), of the cloud too, which forges none of it, the root pinned by that device's word.
  /// One heard of the stations is not taken by itself where no workspace's lock vouches for this device (`#putOnBy`):
  /// a new device's never does. `within`: a call's wait.
  /// `by`: a join the person began of a lock kept elsewhere (`joined`'s `by`): the devices that ended after the code
  /// checked there, one of which is to be on the chain found. It is looked for in what this read heard kept elsewhere
  /// too (`elsewhere`), as the one pinned is another lock; with nothing pinned, in every genesis this read heard
  /// (`#unpinnedChains`: the code typed decides which, never the order they were read in). Null where `joined` did not
  /// pin it.
  recoverJoined(sub: string, trustedRoots: ReadonlySet<string>, within?: Asked, by?: ReadonlySet<string>): Effect.Effect<Entry[] | null, CoreError> {
    const env = this.#env;
    return Effect.gen({ self: this }, function* () {
      const slot = this.#prereg.get(sub);
      const claimedKey = slot?.claimed === true ? slot.key : null;
      if (trustedRoots.size === 0 || (this.#myKey === null && claimedKey === null)) return null;
      const id = yield* env.device();
      const verified = (entries: readonly Entry[] | undefined): Entry[] | null => {
        if (entries === undefined || entries.length === 0 || !trustedRoots.has(entryHash(entries[0]!))) return null;
        const c = checkChain(entries, sub);
        if (c === null) return null;
        const okMain = this.#myKey !== null && c.devices.get(this.#myKey)?.id === id;
        const okClaimed = claimedKey !== null && c.devices.get(claimedKey)?.id === id;
        const okBy = by === undefined || [...c.devices.values()].some((d) => by.has(d.id));
        return (okMain || okClaimed) && okBy ? [...entries] : null;
      };
      const bounded = <A>(work: Effect.Effect<A>): Effect.Effect<A | undefined> => (within === undefined ? work : within.wait(work));
      const read = yield* bounded(Effect.orElseSucceed(this.refresh(sub, undefined, within), () => null));
      let found = verified(this.#pinned.get(sub)) ?? verified(this.#seen.get(sub));
      // (the lock joined is one the stations keep beside the one pinned: what this read heard of it)
      // (nothing pinned: every genesis this read heard, several of them where it asked them all, views/pair.ts `Trying`'s
      // `unverified`)
      const heard = this.root(sub) === null ? ((read ?? this.#lastRead.get(sub))?.elsewhere ?? []).filter((c) => !this.#isLeft(sub, c)) : (this.elsewhere(sub, read ?? undefined) ?? []);
      if (found === null && by !== undefined) found = heard.map((c) => verified(c)).find((c) => c !== null) ?? null;
      if (found === null) {
        const said = (yield* bounded(Effect.orElseSucceed(env.cloud(sub, "GET", PATH, null), () => null))) as { entries?: unknown } | null | undefined;
        found = verified(Array.isArray(said?.entries) ? (said.entries as Entry[]) : undefined);
      }
      if (found === null) return null;
      yield* this.joined(sub, found, by);
      return this.root(sub) === entryHash(found[0]!) ? found : null;
    });
  }

  /// A lock the person says they began anew elsewhere: this device leaves the one pinned, and joins it or begins again.
  /// Durably retires any active `TofuWal` (`cleanup_pending` persisted on disk BEFORE clearing `keptAs`) so a crash or
  /// storage delete failure can never leave an active unpinned WAL on disk that `#heard` would silently re-pin on reboot.
  forget(sub: string, reason: string): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (this.#env.host.secureAsk) yield* Effect.catch(this.#env.host.secureAsk(reason), (e) => (e.message === "no_device_lock" ? Effect.void : Effect.fail(CoreError.refused(e, "lock_refused"))));
      // Serialize WAL retirement + pin/storage wipe under `#recoveryLock(sub)` so a late `beginBatch` receipt can
      // never interleave `#tookAll` / `#pin` after `forget()` clears `#pinned` and retires the WAL.
      yield* this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
        yield* this.#retireTofuWalDurableUnlocked(sub);
        this.#pinned.delete(sub);
        this.#aside.delete(sub);
        this.#cloudGenesis.delete(sub);
        this.#cloudSeen.delete(sub);
        this.#clearNonCasHead(sub);
        this.#recoveryWal.delete(sub);
        yield* Effect.ignore(this.#write(recoveryWalAs(sub), null));
        if (this.#freshSeed !== null && ![...this.#cloudGenesis.values()].some((g) => g.entry.sig?.key === this.#freshSeed!.key)) {
          this.#clearFreshSeed();
        }
        // Clear any claimed TOFU pre-registration binding so `#heard` can never silently re-pin the forgotten lock
        // or an adversary root carrying this device's old pre-registration public key.
        this.#prereg.delete(sub);
        this.#candidates.delete(sub);
        this.#clearCandidateCache(sub);
        yield* Effect.mapError(this.#write(keptAs(sub), null), asCoreError);
        yield* Effect.ignore(this.#write(asideAs(sub), null));
        yield* Effect.ignore(this.#write(genesisAs(sub), null));
        yield* Effect.ignore(this.#write(preregMetaAs(sub), null));
        this.#joinRoots.delete(sub);
        yield* Effect.ignore(this.#write(joinRootsAs(sub), null));
        this.#env.changed();
      }));
      return null;
    });
  }

  /// All this person's devices lost but this one or a new one: a new lock, in the place of the one the cloud has. The
  /// devices that pinned that one do not follow it by themselves (`replaced`).
  /// Only clears an existing TOFU pre-registration binding/WAL AFTER `this.begin` succeeds, so cancelling the
  /// biometric prompt leaves a TOFU-joined device intact as `member`.
  restart(sub: string, reason: string): Effect.Effect<null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.#beginWith(sub, reason, [], this.root(sub), null);
      this.#clearNonCasHead(sub);
      this.#prereg.delete(sub);
      yield* Effect.ignore(this.#write(preregMetaAs(sub), null));
      yield* this.retireTofuWal(sub);
      this.#env.changed();
      return null;
    });
  }

  /// The accounts here this device is not on the lock of, of those signed in (`subs`), one asked first.
  outside(subs: string[]): string[] {
    return subs.filter((s) => this.standing(s) === "outside");
  }

  /// Who may let this device in: the devices on the lock the cloud has, as it says.
  /// A chain seen whose genesis the person said is not theirs (这不是我的, `#notMine`) stays what the stations were heard
  /// to keep (`#seenBeside`), but none of its devices is dialled: the lock pinned is gone by instead.
  /// On a device with nothing pinned, the devices of every genesis its stations keep where they keep several
  /// (`#unpinnedChains`): none is chosen for it by the order they are read in (`#best` takes one to be `outside` of);
  /// the code the person types on one of them decides which lock it joins (views/pair.ts `approvedNow`, `joined`'s `by`).
  approvers(sub: string): Device[] {
    const several = this.#unpinnedChains(sub);
    if (several !== null) {
      const myKey = this.#keyOf(sub);
      const out = new Map<string, Device>();
      for (const c of several) {
        const ch = checkChain(c, sub);
        if (ch === null || ch.retired === true) continue;
        for (const d of ch.devices.values()) if (d.key !== myKey && !out.has(d.id)) out.set(d.id, d);
      }
      return [...out.values()];
    }
    const seen = this.#seen.get(sub);
    const mine = seen !== undefined && seen.length > 0 && !(this.#notMine.get(sub)?.has(rootOf(seen)) ?? false) ? seen : undefined;
    const entries = mine ?? this.#pinned.get(sub) ?? [];
    const ch = checkChain(entries, sub);
    if (ch === null || ch.retired === true) return [];
    const myKey = this.#keyOf(sub);
    return [...ch.devices.values()].filter((d) => d.key !== myKey);
  }

  keyId(sub?: string): string | null {
    return sub !== undefined ? this.#keyOf(sub) : this.#myKey;
  }

  // ── First-time personal vault TOFU (per-account pre-registration, batch genesis WAL, B-side confirmation) ──

  #preregLock(sub: string): ReturnType<typeof Semaphore.makeUnsafe> {
    let lock = this.#preregLocks.get(sub);
    if (lock === undefined) this.#preregLocks.set(sub, (lock = Semaphore.makeUnsafe(1)));
    return lock;
  }

  /// Current per-account pre-registration metadata (unclaimed or claimed), read without asking the user.
  preRegMeta(sub: string): PreRegMeta | null {
    return this.#prereg.get(sub) ?? null;
  }

  /// Lazily generate (once per account) an isolated per-account pre-registration Ed25519 key in secure storage
  /// (`personal-prereg-<hex(sub)>`) without touching global `KEY`/`#myKey` or `mayBeginQuietly`.
  ensurePreReg(sub: string): Effect.Effect<PreRegMeta | null, CoreError> {
    return this.#preregLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const { host } = this.#env;
      if (!host.appKeys || !host.secureSet) return null;
      if (!this.#loaded.has(sub) || this.standing(sub) !== "none") return null;
      const base = yield* this.#env.device();
      const existing = this.#prereg.get(sub);
      if (existing !== undefined && existing.claimed === true) return null;
      if (existing !== undefined && existing.base === base) return existing;
      const seed = new Uint8Array(32);
      host.randomBytes(seed);
      const key = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
      const key_sig = signTofuKeyPop(seed, { sub, base, key });
      yield* Effect.mapError(host.secureSet(preregSecretAs(sub), seed, { user: true }), (e) => CoreError.refused(e, "personal_no_key"));
      seed.fill(0);
      const meta: PreRegMeta = { v: 1, sub, base, key, key_sig };
      yield* Effect.mapError(this.#write(preregMetaAs(sub), utf8(JSON.stringify(meta))), asCoreError);
      this.#prereg.set(sub, meta);
      this.#env.changed();
      return meta;
    }));
  }

  /// Remove an UNCLAIMED per-account pre-registration slot (e.g. on account sign-out). Never deletes a claimed key.
  clearUnclaimedPreReg(sub: string): Effect.Effect<void> {
    return this.#preregLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const slot = this.#prereg.get(sub);
      if (slot === undefined || slot.claimed === true) return;
      this.#prereg.delete(sub);
      yield* Effect.ignore(this.#write(preregMetaAs(sub), null));
      if (this.#env.host.secureDelete) yield* Effect.ignore(this.#env.host.secureDelete(preregSecretAs(sub)));
      this.#env.changed();
    }));
  }

  /// Reset an unclaimed pre-registration slot whose sealed key was invalidated by the OS keystore.
  resetInvalidPreReg(sub: string): Effect.Effect<void> {
    return this.clearUnclaimedPreReg(sub);
  }

  /// Deterministic 80-bit Lock Verification Code (`XXXX-XXXX-XXXX-XXXX`) for `sub`'s pinned personal lock root,
  /// displayed on the initiating device so a TOFU-enrolled device B can verify the root before pinning.
  lockRootCode(sub: string): string | null {
    const pinned = this.#pinned.get(sub);
    if (!pinned || pinned.length === 0) return null;
    const g = pinned[0]!;
    const dev = g.kind === "genesis" ? (g.body as J)?.device : null;
    if (typeof dev?.id !== "string" || typeof dev?.key !== "string" || typeof dev?.sign_key !== "string") return null;
    if (!SIGN_KEY.test(dev.key) || !SIGN_KEY.test(dev.sign_key)) return null;
    return tofuLockCode({ sub, root: entryHash(g), base: dev.id, key: dev.key, sign_key: dev.sign_key });
  }

  #validTofuCandidateFrom(sub: string, chain: Entry[], slot: PreRegMeta): (Omit<TofuCandidate, "allStationsAnswered" | "multipleCandidates"> & { chain: Entry[] }) | null {
    if (chain.length < 2 || this.#isLeft(sub, chain)) return null;
    const g = chain[0]!;
    const genesis = entryHash(g);
    if (this.#rejectedTofu.get(sub)?.has(genesis)) return null;
    const head = entryHash(chain[chain.length - 1]!);
    const cacheKey = `${sub}|${genesis}|${head}|${slot.key}|${slot.base}`;
    const cached = this.#candidateCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const store = (val: (Omit<TofuCandidate, "allStationsAnswered" | "multipleCandidates"> & { chain: Entry[] }) | null) => {
      if (this.#candidateCache.size >= CANDIDATE_CACHE_MAX) {
        const oldest = this.#candidateCache.keys().next().value;
        if (oldest !== undefined) this.#candidateCache.delete(oldest);
      }
      this.#candidateCache.set(cacheKey, val);
      return val;
    };
    const folded = checkChain(chain, sub);
    if (folded === null) return store(null);
    const mine = folded.devices.get(slot.key);
    if (mine === undefined || mine.id !== slot.base) return store(null);
    const dev = g.kind === "genesis" ? (g.body as J)?.device : null;
    if (typeof dev?.id !== "string" || typeof dev?.key !== "string" || typeof dev?.sign_key !== "string") return store(null);
    if (!SIGN_KEY.test(dev.key) || !SIGN_KEY.test(dev.sign_key)) return store(null);
    if (!verifyTofuGenesisBaseSig({ sub, base: dev.id, key: dev.key, sign_key: dev.sign_key, base_sig: dev.base_sig })) return store(null);
    const lockCode = tofuLockCode({ sub, root: genesis, base: dev.id, key: dev.key, sign_key: dev.sign_key });
    const lockCodeDigest = tofuLockCodeDigest({ sub, root: genesis, base: dev.id, key: dev.key, sign_key: dev.sign_key });
    return store({
      genesis,
      head,
      chainLength: chain.length,
      initiatorBase: dev.id,
      initiatorLabel: typeof dev.label === "string" ? dev.label : "",
      initiatorKey: dev.key,
      initiatorSignKey: dev.sign_key,
      lockCode,
      lockCodeDigest,
      chain,
    });
  }

  #collectTofuCandidates(sub: string, slot: PreRegMeta): (Omit<TofuCandidate, "allStationsAnswered" | "multipleCandidates"> & { chain: Entry[] })[] {
    const raw: Entry[][] = [...(this.#candidates.get(sub) ?? [])];
    const seen = this.#seen.get(sub);
    if (seen !== undefined && seen.length > 0) raw.push(seen);
    // Merge same-root branches using rules fork choice (`personRules`) BEFORE validating, so a revocation branch
    // always beats an earlier pre-removal branch regardless of length.
    const mergedByRoot = new Map<string, Entry[]>();
    for (const c of raw) {
      if (c.length === 0 || this.#isLeft(sub, c) || checkChain(c, sub) === null) continue;
      const g = entryHash(c[0]!);
      if (this.#rejectedTofu.get(sub)?.has(g)) continue;
      const cur = mergedByRoot.get(g);
      mergedByRoot.set(g, cur === undefined ? c : this.#mergeSameRoot(sub, g, cur, c));
    }
    const out: (Omit<TofuCandidate, "allStationsAnswered" | "multipleCandidates"> & { chain: Entry[] })[] = [];
    for (const c of mergedByRoot.values()) {
      const parsed = this.#validTofuCandidateFrom(sub, c, slot);
      if (parsed !== null) out.push(parsed);
    }
    return out.sort((a, b) => (b.chain[0]!.at - a.chain[0]!.at) || (a.genesis < b.genesis ? -1 : 1));
  }

  /// Pending TOFU personal lock candidate waiting for explicit user confirmation on this device (when `standing` is
  /// `"outside"` and an unclaimed pre-reg slot is active on a valid `base_sig`-verified chain).
  tofuCandidate(sub: string): TofuCandidate | null {
    if (!this.#loaded.has(sub) || this.standing(sub) !== "outside") return null;
    const slot = this.#prereg.get(sub);
    if (slot === undefined || slot.claimed === true) return null;
    const valid = this.#collectTofuCandidates(sub, slot);
    if (valid.length === 0) return null;
    const first = valid[0]!;
    return {
      genesis: first.genesis,
      head: first.head,
      chainLength: first.chainLength,
      initiatorBase: first.initiatorBase,
      initiatorLabel: first.initiatorLabel,
      initiatorKey: first.initiatorKey,
      initiatorSignKey: first.initiatorSignKey,
      lockCode: first.lockCode,
      lockCodeDigest: first.lockCodeDigest,
      allStationsAnswered: this.#freshAnswered.get(sub) === true,
      multipleCandidates: valid.length > 1,
    };
  }

  /// Explicitly adopt and pin a TOFU candidate personal lock on Device B after fresh re-read, exact root/head/digest
  /// verification (re-checked AFTER biometric unseal to close TOCTOU against concurrent revocation/rejectTofu/auth-change),
  /// and a single biometric unseal of `[preregSecretAs(sub), ...extraKeys]`.
  acceptTofu(
    sub: string,
    opts: { genesis: string; head: string; lockCodeDigest: string; reason: string; extraKeys?: readonly string[]; validate?: () => boolean },
  ): Effect.Effect<{ chain: Entry[]; extra: (Uint8Array | null)[] }, CoreError> {
    return this.#turn(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const checkReady = (): Effect.Effect<{ slot: PreRegMeta; cand: Omit<TofuCandidate, "allStationsAnswered" | "multipleCandidates"> & { chain: Entry[] } }, CoreError> =>
        Effect.gen({ self: this }, function* () {
          if (opts.validate?.() === false) {
            return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
          }
          if ((this.#pinned.get(sub)?.length ?? 0) > 0) {
            return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
          }
          const slot = this.#prereg.get(sub);
          if (slot === undefined || slot.claimed === true) {
            return yield* Effect.fail(new CoreError("tofu_no_slot", noKeyText(this.#env.host), 409));
          }
          if (this.#rejectedTofu.get(sub)?.has(opts.genesis)) {
            return yield* Effect.fail(new CoreError("tofu_no_candidate", t("core-misc.personal.outside"), 409));
          }
          const valid = this.#collectTofuCandidates(sub, slot);
          if (valid.length === 0) {
            return yield* Effect.fail(new CoreError("tofu_no_candidate", t("core-misc.personal.outside"), 409));
          }
          if (valid.length > 1) {
            return yield* Effect.fail(new CoreError("tofu_multiple_candidates", t("core-misc.personal.replaced"), 409));
          }
          const cand = valid[0]!;
          if (cand.genesis !== opts.genesis || cand.lockCodeDigest !== opts.lockCodeDigest) {
            return yield* Effect.fail(new CoreError("tofu_mismatch", t("core-misc.personal.replaced"), 409));
          }
          // Require exact current head (not merely an ancestor) so concurrent revocation/updates force re-review.
          if (cand.head !== opts.head) {
            return yield* Effect.fail(new CoreError("tofu_head_changed", t("core-misc.personal.replaced"), 409));
          }
          return { slot, cand };
        });

      yield* Effect.ignore(this.refresh(sub, undefined, this.asked()), { log: "Unhandled", message: "personal lock refresh before TOFU accept" });
      yield* checkReady();

      const unsealed = yield* Effect.tapError(
        this.#unsealKeyWith(preregSecretAs(sub), opts.reason, opts.extraKeys ?? []),
        (err) => (err.message.includes("key_invalidated") ? this.resetInvalidPreReg(sub) : Effect.void),
      );
      const zeroExtra = () => {
        for (const b of unsealed.extra) b?.fill(0);
      };
      try {
        // Re-check all preconditions AFTER awaiting host biometric prompt so concurrent revocation, `rejectTofu`,
        // competing root arrival, or sign-out/auth change can NEVER slip past confirmation.
        const post = yield* Effect.result(checkReady());
        if (post._tag === "Failure") {
          zeroExtra();
          return yield* Effect.fail(post.failure);
        }
        const { slot, cand } = post.success;
        const derivedKey = `ed25519:${hex(ed25519.getPublicKey(unsealed.seed))}`;
        if (derivedKey !== slot.key) {
          zeroExtra();
          return yield* Effect.fail(new CoreError("personal_no_key", noKeyText(this.#env.host)));
        }
        // Mark claimed on disk WITH the exact user-confirmed genesis/head/lockCodeDigest/chain BEFORE pinning;
        // `#heard` & `refresh` merge `claimedChain` with station reads via `personRules` so a stale station can never
        // roll back `claimedHead` or revive a revoked device if a crash occurs between writes.
        const claimed: PreRegMeta = {
          ...slot,
          claimed: true,
          claimedRoot: cand.genesis,
          claimedHead: cand.head,
          claimedCodeDigest: cand.lockCodeDigest,
          claimedChain: cand.chain,
        };
        yield* Effect.mapError(this.#write(preregMetaAs(sub), utf8(JSON.stringify(claimed))), asCoreError);
        this.#prereg.set(sub, claimed);
        yield* this.#pin(sub, cand.chain);
        this.#putSeen(sub, null);
        this.#candidates.delete(sub);
        this.#clearCandidateCache(sub);
        // If this device's workspace signing key rotated since pre-registration, restate it using the seed already in hand.
        const signKey = this.#mySignKey();
        const mine = this.#lastSaid(sub).get(claimed.key);
        if (signKey !== null && mine !== undefined && mine.said?.sign_key !== signKey) {
          const within = this.asked();
          yield* Effect.ignore(
            this.#signHere(sub, unsealed.seed, "device", { key: mine.device.key, id: mine.device.id, label: mine.device.label, sign_key: signKey }, true, within, 0, null),
            { log: "Unhandled", message: "personal lock: restate sign_key after TOFU accept" },
          );
        }
        this.#env.changed();
        return { chain: this.#pinned.get(sub) ?? cand.chain, extra: unsealed.extra };
      } finally {
        unsealed.seed.fill(0);
      }
    }));
  }

  /// Explicitly reject a TOFU candidate personal lock root without deleting the pre-registration slot.
  rejectTofu(sub: string, genesis: string): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const rej = new Set(this.#rejectedTofu.get(sub) ?? []);
      rej.delete(genesis);
      rej.add(genesis);
      while (rej.size > REJECTED_TOFU_MAX) {
        const oldest = rej.values().next().value;
        if (oldest !== undefined) rej.delete(oldest);
      }
      this.#rejectedTofu.set(sub, rej);
      yield* Effect.mapError(this.#write(rejectedTofuAs(sub), utf8(JSON.stringify([...rej]))), asCoreError);
      const cands = (this.#candidates.get(sub) ?? []).filter((c) => c[0] !== undefined && entryHash(c[0]) !== genesis);
      if (cands.length === 0) this.#candidates.delete(sub);
      else this.#candidates.set(sub, cands);
      this.#clearCandidateCache(sub);
      this.#env.changed();
    });
  }

  tofuWal(sub: string): TofuWal | null {
    const w = this.#tofuWal.get(sub);
    return w !== undefined && w.stage !== "cleanup_pending" ? w : null;
  }

  hasTofuCleanupPending(sub: string): boolean {
    return this.#tofuWal.get(sub)?.stage === "cleanup_pending";
  }

  /// Active unconfirmed recovery-word keep record for `sub` (optionally scoped to `ws`), completely decoupled
  /// from `TofuWal` and lock roots. Never returns `"cleanup_pending"` entries.
  tofuRecoveryKeep(sub: string, ws?: string): TofuRecoveryKeep | null {
    const list = this.#tofuRecoveryKeeps.get(sub);
    if (!list) return null;
    for (const k of list) {
      if (k.status === "cleanup_pending") continue;
      if (ws !== undefined && k.ws !== ws) continue;
      return k;
    }
    return null;
  }

  hasTofuRecoveryCleanupPending(sub: string, ws?: string): boolean {
    const list = this.#tofuRecoveryKeeps.get(sub);
    if (!list) return false;
    return list.some((k) => k.status === "cleanup_pending" && (ws === undefined || k.ws === ws));
  }

  #commitTofuRecoveryKeeps(sub: string, next: TofuRecoveryKeep[]): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.mapError(
        this.#write(tofuRecoveryKeepAs(sub), next.length === 0 ? null : utf8(JSON.stringify(next))),
        asCoreError,
      );
      if (next.length === 0) this.#tofuRecoveryKeeps.delete(sub);
      else this.#tofuRecoveryKeeps.set(sub, next);
      this.#env.changed();
    });
  }

  #hasCompetingCandidate(sub: string, ownRoot: string | null): boolean {
    const cands = this.#candidates.get(sub);
    if (cands === undefined) return false;
    for (const c of cands) {
      if (c.length === 0 || this.#isLeft(sub, c)) continue;
      if (checkChain(c, sub) === null) continue;
      const g = entryHash(c[0]!);
      if (ownRoot === null || g !== ownRoot) return true;
    }
    return false;
  }

  #hasCompetingSeen(sub: string, ownRoot: string | null): boolean {
    const seen = this.#seen.get(sub);
    if (seen === undefined || seen.length === 0) return false;
    if (ownRoot === null) return true;
    return entryHash(seen[0]!) !== ownRoot;
  }

  /// Whether a station-returned valid chain `stationChain` proves that `walChain`'s full batch was committed
  /// (either containing `walChain`'s exact tail entry, OR strictly dominating `walChain` under `personRules`
  /// fork-choice via a post-revocation successor on the same genesis root). A genesis-only prefix of a multi-entry
  /// batch returns `false` so unconfirmed device authorizations cannot bypass live revocation checks.
  #walBatchCoveredBy(sub: string, walChain: readonly Entry[], stationChain: readonly Entry[]): boolean {
    if (walChain.length === 0 || stationChain.length === 0) return false;
    const root = entryHash(walChain[0]!);
    if (entryHash(stationChain[0]!) !== root) return false;
    const walTail = entryHash(walChain[walChain.length - 1]!);
    if (stationChain.some((e) => entryHash(e) === walTail)) return true;
    if (!stationChain.some((e) => e.kind === "device.remove")) return false;
    const merged = this.#mergeSameRoot(sub, root, [...stationChain], [...walChain]);
    return merged.length === stationChain.length
      && merged.every((e, i) => entryHash(e) === entryHash(stationChain[i]!));
  }

  #recoveryLock(sub: string) {
    let lock = this.#recoveryLocks.get(sub);
    if (lock === undefined) this.#recoveryLocks.set(sub, (lock = Semaphore.makeUnsafe(1)));
    return lock;
  }

  /// Single persist-before-publish commit for `TofuWal`: writes `tofuWalAs(sub)` to disk FIRST, and updates
  /// `#tofuWal` + notifies views ONLY after storage succeeds. A write failure never leaks an unpersisted WAL into
  /// memory, guaranteeing that no retry can broadcast an unpersisted chain or skip durable WAL writes.
  #commitTofuWal(sub: string, next: TofuWal): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.mapError(this.#write(tofuWalAs(sub), utf8(JSON.stringify(next))), asCoreError);
      this.#tofuWal.set(sub, next);
      this.#env.changed();
    });
  }

  setTofuWalStage(
    sub: string,
    stage: TofuWalStage,
    patch?: string[] | { expectedRoot?: string; chainStations?: string[]; localRecoveryPub?: string; recoverySlot?: string; plannedVaultId?: string; plannedVault?: unknown | null },
  ): Effect.Effect<void, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const cur = this.#tofuWal.get(sub);
      // Terminal state guard: a WAL marked `cleanup_pending` (e.g. by concurrent `forget()` whose `storageDelete`
      // failed with EIO) MUST NEVER transition back into an active stage, nor may a late caller from another root
      // mutate a newer WAL.
      if (cur === undefined || cur.stage === "cleanup_pending") return;
      const fields = Array.isArray(patch) ? { chainStations: patch } : (patch ?? {});
      if (fields.expectedRoot !== undefined && cur.root !== fields.expectedRoot) return;
      const next: TofuWal = {
        ...cur,
        stage,
        ...(fields.chainStations !== undefined ? { chainStations: fields.chainStations } : {}),
        ...(fields.localRecoveryPub !== undefined ? { localRecoveryPub: fields.localRecoveryPub } : {}),
        ...(fields.recoverySlot !== undefined ? { recoverySlot: fields.recoverySlot } : {}),
        ...(fields.plannedVaultId !== undefined ? { plannedVaultId: fields.plannedVaultId } : {}),
        ...(fields.plannedVault !== undefined && fields.plannedVault !== null ? { plannedVault: fields.plannedVault } : {}),
      };
      if (fields.plannedVault === null) delete next.plannedVault;
      yield* this.#commitTofuWal(sub, next);
    }));
  }

  /// Fail-closed persistence of TOFU WAL recovery entropy under `{ user: true }` ONLY for an incomplete TOFU setup
  /// transaction (`prepared` / `publishing` / `chain_taken` / `cert_published`). Allocates a distinct slot if the
  /// default `tofuRecoveryAs(sub)` slot is already occupied by an unconfirmed `TofuRecoveryKeep` for a different key.
  saveTofuWalRecovery(sub: string, entropy: Uint8Array, pub?: string): Effect.Effect<string, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const { host } = this.#env;
      const defaultSlot = tofuRecoveryAs(sub);
      const keeps = this.#tofuRecoveryKeeps.get(sub) ?? [];
      const occupied = keeps.some((k) => k.recoverySlot === defaultSlot && (pub === undefined || k.localRecoveryPub !== pub));
      const slot = occupied && pub !== undefined ? tofuRecoverySlotAs(sub, pub) : defaultSlot;
      if (host.secureSet) {
        yield* Effect.mapError(host.secureSet(slot, entropy, { user: true }), (e) => CoreError.refused(e, "vault_refused"));
      }
      return slot;
    }));
  }

  /// Read previously sealed TOFU recovery entropy (32 bytes) behind `{ user: true, reason }` when the user explicitly
  /// retries an interrupted TOFU setup or taps "reveal pending recovery". Never called automatically on page load.
  loadTofuWalRecovery(sub: string, reason: string, slot?: string): Effect.Effect<Uint8Array | null, CoreError> {
    const { host } = this.#env;
    if (!host.secureGet) return Effect.succeed(null);
    const key = slot ?? this.#tofuWal.get(sub)?.recoverySlot ?? tofuRecoveryAs(sub);
    return Effect.map(
      Effect.mapError(host.secureGet(key, { user: true, reason }), (e) => CoreError.refused(e, "vault_refused")),
      (v) => (v !== null && v.length === 32 ? v : null),
    );
  }

  /// Transition a verified personal-vault commit out of the in-flight `TofuWal`:
  /// 1. Durably persist a decoupled `TofuRecoveryKeep { status: "committed" }` (NO `root`/`chain`/`certs`) FIRST.
  /// 2. Delete `tofuWalAs(sub)` from disk and memory so `beginBatch`/`#heard` can NEVER resurrect this root after
  ///    `forget()`, `restart()`, or `replaced`.
  commitTofuRecovery(
    sub: string,
    opts: { ws: string; localRecoveryPub: string; vaultId: string; recoverySlot?: string },
  ): Effect.Effect<void, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const wal = this.#tofuWal.get(sub);
      const slot = opts.recoverySlot ?? wal?.recoverySlot ?? tofuRecoveryAs(sub);
      const keeps = (this.#tofuRecoveryKeeps.get(sub) ?? []).filter((k) => k.localRecoveryPub !== opts.localRecoveryPub);
      const entry: TofuRecoveryKeep = {
        v: 1,
        sub,
        ws: opts.ws,
        localRecoveryPub: opts.localRecoveryPub,
        status: "committed",
        vaultId: opts.vaultId,
        recoverySlot: slot,
      };
      yield* this.#commitTofuRecoveryKeeps(sub, [...keeps, entry]);
      if (wal !== undefined) {
        yield* Effect.mapError(this.#write(tofuWalAs(sub), null), asCoreError);
        this.#tofuWal.delete(sub);
        this.#env.changed();
      }
    }));
  }

  /// Persist an `"unverified"` `TofuRecoveryKeep` before `PUT /vault/vaults` on non-TOFU setup paths so a crash or
  /// lost receipt after the station commits the personal vault never loses the 24 recovery words.
  stageUnverifiedTofuRecovery(
    sub: string,
    opts: { ws: string; localRecoveryPub: string; vaultId: string; plannedVault: unknown; recoverySlot: string },
  ): Effect.Effect<void, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const existing = (this.#tofuRecoveryKeeps.get(sub) ?? []).filter((k) => k.localRecoveryPub !== opts.localRecoveryPub);
      const entry: TofuRecoveryKeep = {
        v: 1,
        sub,
        ws: opts.ws,
        localRecoveryPub: opts.localRecoveryPub,
        status: "unverified",
        vaultId: opts.vaultId,
        plannedVault: opts.plannedVault,
        recoverySlot: opts.recoverySlot,
      };
      yield* this.#commitTofuRecoveryKeeps(sub, [...existing, entry]);
    }));
  }

  /// Promote an `"unverified"` `TofuRecoveryKeep` to `"committed"` once live station reconciliation proves via
  /// `openSeal` (or `self.create` response) that the vault sealed to `localRecoveryPub` actually landed.
  promoteTofuRecoveryKeep(sub: string, localRecoveryPub: string, vaultId: string): Effect.Effect<void, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const list = this.#tofuRecoveryKeeps.get(sub);
      if (!list) return;
      let hit = false;
      const next: TofuRecoveryKeep[] = list.map((k) => {
        if (k.localRecoveryPub !== localRecoveryPub || k.status !== "unverified") return k;
        hit = true;
        const promoted: TofuRecoveryKeep = {
          v: 1,
          sub: k.sub,
          ws: k.ws,
          localRecoveryPub: k.localRecoveryPub,
          status: "committed",
          vaultId,
          recoverySlot: k.recoverySlot,
        };
        return promoted;
      });
      if (hit) yield* this.#commitTofuRecoveryKeeps(sub, next);
    }));
  }

  /// Two-step durable cleanup for a confirmed or lost `TofuRecoveryKeep` (serialized per account via `#recoveryLock`):
  /// 1. Mark targeted keep(s) `status: "cleanup_pending"` on disk FIRST so restarts never resurrect the card.
  /// 2. Delete `{ user: true }` sealed recovery entropy for each targeted slot (unless still owned by another active
  ///    record), propagating deletion errors.
  /// 3. Re-read current `#tofuRecoveryKeeps` and remove ONLY the cleaned entries by identity so no concurrent record
  ///    can ever be lost.
  confirmAndClearTofuRecovery(sub: string, opts?: { ws?: string; localRecoveryPub?: string }): Effect.Effect<void, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      const list = this.#tofuRecoveryKeeps.get(sub);
      if (!list || list.length === 0) return;
      const matches = (k: TofuRecoveryKeep): boolean => {
        if (k.status === "cleanup_pending") return true;
        if (opts?.localRecoveryPub !== undefined) return k.localRecoveryPub === opts.localRecoveryPub;
        if (opts?.ws !== undefined) return k.ws === opts.ws;
        return false;
      };
      // If neither `localRecoveryPub` nor `ws` is specified, only sweep already-`cleanup_pending` entries.
      const toClean = list.filter(matches);
      if (toClean.length === 0) return;
      const toCleanPubs = new Set(toClean.map((k) => k.localRecoveryPub));
      const marked = list.map((k) => (toCleanPubs.has(k.localRecoveryPub) && k.status !== "cleanup_pending" ? { ...k, status: "cleanup_pending" as const } : k));
      if (marked.some((k, i) => k !== list[i])) {
        yield* this.#commitTofuRecoveryKeeps(sub, marked);
      }
      const activeWal = this.#tofuWal.get(sub);
      const activeWalSlot = activeWal && activeWal.stage !== "cleanup_pending" ? (activeWal.recoverySlot ?? tofuRecoveryAs(sub)) : null;
      const remainingBeforeDelete = (this.#tofuRecoveryKeeps.get(sub) ?? []).filter((k) => !toCleanPubs.has(k.localRecoveryPub));
      if (this.#env.host.secureDelete) {
        const deletedSlots = new Set<string>();
        for (const k of toClean) {
          if (deletedSlots.has(k.recoverySlot)) continue;
          const stillOwned = remainingBeforeDelete.some((r) => r.recoverySlot === k.recoverySlot) || activeWalSlot === k.recoverySlot;
          if (!stillOwned) {
            yield* Effect.mapError(this.#env.host.secureDelete(k.recoverySlot), asCoreError);
          }
          deletedSlots.add(k.recoverySlot);
        }
      }
      const remaining = (this.#tofuRecoveryKeeps.get(sub) ?? []).filter((k) => !toCleanPubs.has(k.localRecoveryPub));
      yield* this.#commitTofuRecoveryKeeps(sub, remaining);
    }));
  }

  /// Best-effort sweep of `cleanup_pending` (or specified) recovery keeps; errors leave `cleanup_pending` on disk.
  clearTofuRecovery(sub: string, opts?: { ws?: string; localRecoveryPub?: string }): Effect.Effect<void> {
    return Effect.ignore(this.confirmAndClearTofuRecovery(sub, opts));
  }

  /// Unlocked body of `confirmAndClearTofuWal` (caller MUST hold `#recoveryLock(sub)`).
  #confirmAndClearTofuWalUnlocked(sub: string): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const cur = this.#tofuWal.get(sub);
      if (cur === undefined) return;
      if (cur.stage !== "cleanup_pending") {
        yield* this.#commitTofuWal(sub, { ...cur, stage: "cleanup_pending" });
      }
      const slot = cur.recoverySlot ?? tofuRecoveryAs(sub);
      const keepOwnsSlot = (this.#tofuRecoveryKeeps.get(sub) ?? []).some((k) => k.recoverySlot === slot);
      if (this.#env.host.secureDelete && !keepOwnsSlot) {
        yield* Effect.mapError(this.#env.host.secureDelete(slot), asCoreError);
      }
      yield* Effect.mapError(this.#write(tofuWalAs(sub), null), asCoreError);
      this.#tofuWal.delete(sub);
      this.#env.changed();
    });
  }

  /// Two-step durable cleanup for an aborted or obsolete in-flight `TofuWal`:
  /// 1. Persist `stage: "cleanup_pending"` first so restarts never resume an aborted WAL.
  /// 2. Delete `{ user: true }` sealed recovery entropy for its slot ONLY if no `TofuRecoveryKeep` owns that slot.
  /// 3. Delete `tofuWalAs(sub)` from ordinary storage only after secure deletion succeeds, then remove from memory.
  confirmAndClearTofuWal(sub: string): Effect.Effect<void, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(this.#confirmAndClearTofuWalUnlocked(sub));
  }

  /// Best-effort wrapper around `confirmAndClearTofuWal` for internal abort/reconciliation paths; if deletion fails
  /// partway, `cleanup_pending` stays durably on disk and is swept idempotently on the next `refresh`.
  clearTofuWal(sub: string): Effect.Effect<void> {
    return Effect.ignore(this.confirmAndClearTofuWal(sub));
  }

  /// Unlocked body of `retireTofuWalDurable` (caller MUST hold `#recoveryLock(sub)`).
  #retireTofuWalDurableUnlocked(sub: string): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const cur = this.#tofuWal.get(sub);
      if (cur === undefined) return;
      if (cur.stage !== "cleanup_pending" && typeof cur.localRecoveryPub === "string" && cur.plannedVault !== undefined) {
        const slot = cur.recoverySlot ?? tofuRecoveryAs(sub);
        const existing = (this.#tofuRecoveryKeeps.get(sub) ?? []).filter((k) => k.localRecoveryPub !== cur.localRecoveryPub);
        const unverified: TofuRecoveryKeep = {
          v: 1,
          sub,
          ws: cur.ws,
          localRecoveryPub: cur.localRecoveryPub,
          status: "unverified",
          ...(cur.plannedVaultId !== undefined ? { vaultId: cur.plannedVaultId } : {}),
          plannedVault: cur.plannedVault,
          recoverySlot: slot,
        };
        yield* this.#commitTofuRecoveryKeeps(sub, [...existing, unverified]);
      }
      if (cur.stage !== "cleanup_pending") {
        yield* this.#commitTofuWal(sub, { ...cur, stage: "cleanup_pending" });
      }
      // Best-effort final sweep (failures leave durable `cleanup_pending` on disk, swept safely on next refresh).
      yield* Effect.ignore(this.#confirmAndClearTofuWalUnlocked(sub));
    });
  }

  /// Fail-closed durable WAL retirement (used BEFORE clearing `keptAs` in `forget()`):
  /// 1. If the WAL had a signed `plannedVault` + `localRecoveryPub`, durably persist `TofuRecoveryKeep { status: "unverified" }` FIRST.
  /// 2. Durably persist `stage: "cleanup_pending"` on `tofuWalAs(sub)` BEFORE deleting `tofuWalAs(sub)` so even if
  ///    `storageDelete` fails or crashes, restarts never treat the WAL as active and `#heard` can NEVER re-pin the old root.
  /// 3. Clean up `tofuWalAs(sub)` (and its `recoverySlot` ONLY when no `TofuRecoveryKeep` owns that slot).
  retireTofuWalDurable(sub: string): Effect.Effect<void, CoreError> {
    return this.#recoveryLock(sub).withPermits(1)(this.#retireTofuWalDurableUnlocked(sub));
  }

  /// Best-effort wrapper around `retireTofuWalDurable` for non-throwing internal paths (`#pin`, cold start, `beginBatch`).
  retireTofuWal(sub: string): Effect.Effect<void> {
    return Effect.ignore(this.retireTofuWalDurable(sub));
  }

  /// Atomically sign a personal lock genesis (`seq = 0`, carrying A's `base_sig`) plus `seq = 1..N` TOFU-trusted
  /// devices in a single biometric prompt, persisted as `"prepared"` BEFORE transitioning to `"publishing"` and
  /// broadcasting to stations (`POST /lock/person` accepts the full batch `seq = 0..N` in one request).
  /// On resume of an unconfirmed `"prepared"`/`"publishing"` WAL, reconciles exact roots from stations first,
  /// rejects any known competing root (`#pinned` / `#seen` / `#candidates`), enforces original workspace & capability,
  /// and re-runs live selected-device revocation checks (`beforeResumePublish`) before any potentially first broadcast.
  beginBatch(
    sub: string,
    opts: {
      ws: string;
      devices: readonly { id: string; key: string; label: string; sign_key: string }[];
      certs: Record<string, unknown>;
      selected?: readonly TofuWalSelected[];
      reason: string;
      beforeSign?: () => Effect.Effect<void, CoreError>;
      beforeResumePublish?: (selected: readonly TofuWalSelected[]) => Effect.Effect<void, CoreError>;
      isCapValid?: () => boolean;
      signGenesisRecovery?: (deviceKey: string) => { pub: string; sig: string };
    },
  ): Effect.Effect<{ chain: Entry[]; root: string; chainStations: string[]; walWs: string; certs: Record<string, unknown> }, CoreError> {
    return this.#turn(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
      if (this.#tofuWal.get(sub)?.stage === "cleanup_pending") {
        yield* this.clearTofuWal(sub);
      }
      let wal = this.tofuWal(sub) ?? undefined;
      let pinned = this.#pinned.get(sub) ?? [];
      if (wal !== undefined) {
        if (wal.chain.length === 0 || checkChain(wal.chain, sub) === null) {
          yield* this.clearTofuWal(sub);
          wal = undefined;
        } else {
          // Unified WAL reconciliation entry (all in-flight stages): check already-known `replaced` / competing-root
          // evidence BEFORE `refresh` so a stale station returning `wal.root` can never clear `#seen` first, then
          // refresh live station state and re-check (`#heard` preserves any competing root returned in the same read).
          // On abort, `retireTofuWal` deletes `tofuWalAs(sub)` and moves any `plannedVault` to `TofuRecoveryKeep`.
          const abortReplaced = (): Effect.Effect<never, CoreError> =>
            Effect.gen({ self: this }, function* () {
              yield* this.retireTofuWal(sub);
              return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
            });
          if (
            this.standing(sub) === "replaced"
            || (pinned.length > 0 && entryHash(pinned[0]!) !== wal.root)
            || this.#hasCompetingSeen(sub, wal.root)
            || this.#hasCompetingCandidate(sub, wal.root)
          ) {
            return yield* abortReplaced();
          }
          const read = yield* Effect.result(this.refresh(sub, undefined, this.asked(), false, true));
          wal = this.tofuWal(sub) ?? undefined;
          pinned = this.#pinned.get(sub) ?? [];
          if (wal === undefined) {
            return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
          }
          if (
            this.standing(sub) === "replaced"
            || (pinned.length > 0 && entryHash(pinned[0]!) !== wal.root)
            || this.#hasCompetingSeen(sub, wal.root)
            || this.#hasCompetingCandidate(sub, wal.root)
          ) {
            return yield* abortReplaced();
          }
          if (
            (wal.stage === "chain_taken" || wal.stage === "cert_published")
            && pinned.length > 0
            && entryHash(pinned[0]!) === wal.root
          ) {
            // Committed batch confirmed on this device with zero competing/replaced root: use ONLY live `pinned`
            // (preserving any post-commit revocations and never re-applying `wal.chain` or clearing `#seen`).
            const curChain = pinned;
            let chainStations = wal.chainStations;
            if (wal.ws !== opts.ws && this.#env.stations?.bringBatch) {
              const extra = yield* this.#env.stations.bringBatch(sub, curChain, this.asked());
              if (extra.took.length > 0) {
                chainStations = [...new Set([...chainStations, ...extra.took])];
                yield* Effect.ignore(this.setTofuWalStage(sub, wal.stage, { chainStations }));
              }
            }
            return { chain: curChain, root: wal.root, chainStations, walWs: wal.ws, certs: wal.certs };
          }
          // Still unconfirmed ("prepared"/"publishing", station held only an incomplete prefix, or unpinned): its genesis
          // is published only as a fresh one would be (`heardNone`): this read of all the stations, every one that may
          // keep a lock of theirs answering, kept none but this WAL's own. A station offline may keep another lock: the
          // WAL is kept, and resumed once they answer (`setupPending` "resume").
          // (a lock pinned already: nothing more to publish, gone by below as before)
          if ((this.#pinned.get(sub)?.length ?? 0) === 0) {
            if (read._tag === "Failure") return yield* Effect.fail(read.failure);
            // (none but the WAL's kept by the stations asked: what holds it back is the workspaces not asked, said so)
            if (read.success === null || !read.success.fresh || read.success.roots.some((r) => r !== wal!.root)) return yield* Effect.fail(this.notKnownNone(read.success === null || read.success.roots.some((r) => r !== wal!.root) ? read.success : { ...read.success, unreached: read.success.unasked, unanswered: read.success.unansweredAll }));
          }
          // Then: refuse cross-workspace broadcast, enforce capability, require live-verification targets for all added
          // devices, and re-verify live selected-device records & tombstones before any POST /lock/person.
          if (wal.ws !== opts.ws) {
            return yield* Effect.fail(new CoreError("tofu_other_workspace", t("core-misc.personal.outside"), 409));
          }
          if (opts.isCapValid !== undefined && !opts.isCapValid()) {
            return yield* Effect.fail(new CoreError("vault_auth_changed", t("core-misc.personal.outside"), 409));
          }
          const addedBases = wal.chain
            .slice(1)
            .filter((e) => e.kind === "device" && typeof (e.body as J)?.id === "string")
            .map((e) => (e.body as J).id as string);
          if (addedBases.length > 0) {
            const selectedBases = new Set((wal.selected ?? []).map((s) => s.base));
            if (wal.selected === undefined || addedBases.some((id) => !selectedBases.has(id))) {
              // Unconfirmed batch carrying device authorizations without full `selected` verification targets
              // (e.g., legacy pre-R6 `"signed"` WAL): fail closed and require fresh preview & approval.
              yield* this.clearTofuWal(sub);
              return yield* Effect.fail(new CoreError("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: opts.ws }), 409));
            }
            if (opts.beforeResumePublish !== undefined) {
              const checked = yield* Effect.result(opts.beforeResumePublish(wal.selected));
              if (checked._tag === "Failure") {
                if (checked.failure.code === "tofu_snapshot_stale") {
                  yield* this.clearTofuWal(sub);
                }
                return yield* Effect.fail(checked.failure);
              }
            }
          }
          if (opts.isCapValid !== undefined && !opts.isCapValid()) {
            return yield* Effect.fail(new CoreError("vault_auth_changed", t("core-misc.personal.outside"), 409));
          }
          if (
            this.standing(sub) === "replaced"
            || (this.#pinned.get(sub)?.length ?? 0) > 0
            || this.#hasCompetingSeen(sub, wal.root)
            || this.#hasCompetingCandidate(sub, wal.root)
          ) {
            yield* this.clearTofuWal(sub);
            return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
          }
          if (wal.stage === "prepared") {
            const publishingWal: TofuWal = { ...wal, stage: "publishing" };
            yield* this.#commitTofuWal(sub, publishingWal);
            if (
              this.standing(sub) === "replaced"
              || (this.#pinned.get(sub)?.length ?? 0) > 0
              || this.#hasCompetingSeen(sub, wal.root)
              || this.#hasCompetingCandidate(sub, wal.root)
              || (opts.isCapValid !== undefined && !opts.isCapValid())
            ) {
              yield* this.clearTofuWal(sub);
              return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
            }
            wal = publishingWal;
          }
        }
      } else if (pinned.length > 0 || this.standing(sub) !== "none" || this.#seen.has(sub) || this.#hasCompetingCandidate(sub, null)) {
        // Refuse to fork a second genesis when a pinned lock OR a valid unpinned competing root (`outside`) already exists.
        return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
      }

      if (wal === undefined) {
        // A genesis begun only where every station of theirs answered keeping none (`heardNone`), as `open` begins one:
        // read before the person is asked.
        const read = yield* Effect.result(this.refresh(sub, undefined, this.asked(), false, true));
        if (this.standing(sub) !== "none" || this.#seen.has(sub)) {
          return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
        }
        if (read._tag === "Failure") return yield* Effect.fail(read.failure);
        if (!this.heardNone(sub, false, read.success)) return yield* Effect.fail(this.notKnownNone(read.success));
        const { id: key, seed: made } = yield* this.#madeKey(opts.reason);
        const seed = made ?? (yield* this.#unsealKey(KEY, opts.reason));
        try {
          if ((this.#pinned.get(sub)?.length ?? 0) > 0 || this.standing(sub) !== "none" || this.#seen.has(sub) || this.#hasCompetingCandidate(sub, null)) {
            return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
          }
          if (opts.beforeSign !== undefined) yield* opts.beforeSign();
          const base = yield* this.#env.device();
          if (this.#mySignKey() === null) yield* Effect.ignore(this.#env.makeSignKey?.() ?? Effect.void);
          const signKey = this.#mySignKey();
          if (signKey === null) return yield* Effect.fail(new CoreError("personal_no_key", noKeyText(this.#env.host)));
          const baseSig = this.#env.signBase !== undefined
            ? yield* this.#env.signBase(tofuGenesisBaseBytes({ sub, base, key, sign_key: signKey }))
            : null;
          // Synchronous final guard AFTER all async checks & signatures (zero awaits before signing entries):
          // if a competing valid root arrived on `#heard` or auth changed during `beforeSign`/`signBase`, abort cleanly.
          if (opts.isCapValid !== undefined && !opts.isCapValid()) {
            return yield* Effect.fail(new CoreError("vault_auth_changed", t("core-misc.personal.outside"), 409));
          }
          if ((this.#pinned.get(sub)?.length ?? 0) > 0 || this.standing(sub) !== "none" || this.#seen.has(sub) || this.#hasCompetingCandidate(sub, null)) {
            return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
          }
          // Reuse an already-persisted single-entry genesis signed by this device (`#cloudGenesis`, e.g. committed to
          // Cloud by an earlier `rig.add`/`open` whose station delivery failed) so TOFU extends that exact root
          // via Cloud linear CAS (`tryLinearAppend`) instead of minting a conflicting second genesis.
          // When peer devices are selected, only reuse if entry 0 passes the receiver-side `verifyTofuGenesisBaseSig`
          // proof check; otherwise fail closed without publishing unverifiable peer invites or a second genesis.
          const savedGen = this.#cloudGenesis.get(sub);
          const savedVerified = savedGen !== undefined && savedGen.replace === null && savedGen.entry.sig?.key === key
            ? checkChain([savedGen.entry], sub)
            : null;
          const reused = savedVerified !== null && savedVerified.devices.has(key) ? savedGen!.entry : null;
          if (reused !== null && opts.devices.length > 0) {
            const savedDev = reused.kind === "genesis" ? (reused.body as J)?.device : null;
            const savedHasValidBaseSig = typeof savedDev?.id === "string"
              && typeof savedDev?.key === "string"
              && typeof savedDev?.sign_key === "string"
              && savedDev.id === base
              && savedDev.key === key
              && savedDev.sign_key === signKey
              && SIGN_KEY.test(savedDev.key)
              && SIGN_KEY.test(savedDev.sign_key)
              && verifyTofuGenesisBaseSig({ sub, base: savedDev.id, key: savedDev.key, sign_key: savedDev.sign_key, base_sig: savedDev.base_sig });
            if (!savedHasValidBaseSig) {
              return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
            }
          }
          const g = reused ?? this.#entry(
            sub,
            seed,
            key,
            "genesis",
            {
              sub,
              device: { key, id: base, label: this.#env.label(), sign_key: signKey, ...(baseSig !== null ? { base_sig: baseSig } : {}) },
              ...(this.personRetireServed(sub) && opts.signGenesisRecovery !== undefined ? { recovery_pub: opts.signGenesisRecovery(key) } : {}),
            },
            [],
          );
          const chain: Entry[] = [g];
          if (reused !== null) {
            const ownDev = savedVerified!.devices.get(key);
            if (ownDev?.sign_key !== signKey || ownDev?.id !== base) {
              chain.push(this.#entry(sub, seed, key, "device", { key, id: base, label: this.#env.label(), sign_key: signKey }, chain));
            }
          }
          const seenKeys = new Set<string>([key]);
          const seenIds = new Set<string>([base]);
          for (const d of opts.devices) {
            if (seenKeys.has(d.key) || seenIds.has(d.id)) continue;
            seenKeys.add(d.key);
            seenIds.add(d.id);
            chain.push(this.#entry(sub, seed, key, "device", { key: d.key, id: d.id, label: d.label, sign_key: d.sign_key }, chain));
          }
          if (checkChain(chain, sub) === null) {
            return yield* Effect.fail(new CoreError("lock_invalid", t("core-misc.lock.chainInvalid")));
          }
          const root = entryHash(g);
          const preparedWal: TofuWal = {
            v: 1,
            sub,
            ws: opts.ws,
            root,
            chain,
            certs: opts.certs,
            ...(opts.selected !== undefined && opts.selected.length > 0 ? { selected: [...opts.selected] } : {}),
            chainStations: [],
            stage: "prepared",
          };
          // Persist-before-publish: disk write ("prepared") MUST succeed before `#tofuWal` publishes or any network POST runs.
          yield* this.#commitTofuWal(sub, preparedWal);
          // Re-verify after the storage yield BEFORE moving to "publishing" or broadcasting: if a competing root arrived
          // during `#write`, discard the unbroadcast local WAL and abort cleanly with zero network POSTs.
          if (
            (this.#pinned.get(sub)?.length ?? 0) > 0
            || this.#seen.has(sub)
            || this.#hasCompetingCandidate(sub, root)
            || (opts.isCapValid !== undefined && !opts.isCapValid())
          ) {
            yield* this.clearTofuWal(sub);
            return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
          }
          // Transition durably from "prepared" -> "publishing" immediately before issuing `POST /lock/person`.
          const publishingWal: TofuWal = { ...preparedWal, stage: "publishing" };
          yield* this.#commitTofuWal(sub, publishingWal);
          if (
            (this.#pinned.get(sub)?.length ?? 0) > 0
            || this.#seen.has(sub)
            || this.#hasCompetingCandidate(sub, root)
            || (opts.isCapValid !== undefined && !opts.isCapValid())
          ) {
            yield* this.clearTofuWal(sub);
            return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
          }
          wal = publishingWal;
        } finally {
          seed.fill(0);
        }
      }

      const within = this.asked();
      // TOFU batch genesis MUST pass Cloud linear CAS BEFORE any station sees `wal.chain` so two devices cannot
      // create competing roots across stations. Retrying the same WAL after a station outage is idempotent on Cloud.
      const toCloud = this.#env.cloud(sub, "POST", PATH, { entries: wal.chain, cas: true }).pipe(
        Effect.catch((err) => {
          if (err.code === "lock_exists") {
            return Effect.andThen(
              this.clearTofuWal(sub),
              Effect.flatMap(this.#surfaceCloudLock(sub), (e) => Effect.fail(e)),
            );
          }
          return Effect.fail(err);
        }),
      );
      const cloudTakes = Effect.retry(toCloud, { times: LIMITED_TRIES, schedule: Schedule.spaced(LIMITED_WAIT), while: (e) => e.code === "rate_limited" }); // timer: a retry after a failure (429)
      // (in the person's turn: always by CLOUD_WRITE_MS, the WAL kept to resume where the cloud is silent)
      const inTime = Effect.flatMap(Effect.timeoutOption(cloudTakes, CLOUD_WRITE_MS), (o) => (o._tag === "Some" ? Effect.void : Effect.fail(cloudSilent()))); // timer: a deadline (the turn is held meanwhile)
      yield* Effect.tapError(inTime, () => Effect.sync(() => void this.#doubted.set(sub, this.#readNo.get(sub) ?? 0)));

      const stations = this.#env.stations;
      let chainStations: string[] = [];
      let tookByStations = false;
      if (stations?.bringBatch) {
        const res = yield* stations.bringBatch(sub, wal.chain, within);
        if (res.refused !== null && res.took.length === 0) {
          // Cloud already committed `wal.chain`; keep WAL at `stage: "publishing"` so retrying after the station
          // recovers (e.g. `person_full` or transient refusal) completes delivery of this exact root.
          this.#doubted.set(sub, this.#readNo.get(sub) ?? 0);
          return yield* Effect.fail(res.refused);
        }
        chainStations = res.took;
        tookByStations = res.took.length > 0;
        if (!tookByStations && res.asked > 0) {
          // Stations were reachable/configured but none accepted within timeout: fail cleanly while retaining WAL for safe retry.
          // (its genesis may land yet: a begin decided on a read from before begins none, `#doubted`)
          this.#doubted.set(sub, this.#readNo.get(sub) ?? 0);
          return yield* Effect.fail(cloudSilent());
        }
      } else if (stations) {
        const brought = yield* Effect.result(stations.bring(sub, wal.chain, within));
        if (brought._tag === "Failure") {
          // Cloud already committed `wal.chain`; retain WAL so retry completes delivery of the exact same root.
          this.#doubted.set(sub, this.#readNo.get(sub) ?? 0);
          return yield* Effect.fail(brought.failure);
        }
        tookByStations = typeof brought.success === "number" && brought.success > 0;
      }

      // Atomically verify under `#recoveryLock(sub)` that this WAL transaction was NOT retired (`forget()`, root
      // replacement, competing root, or auth change) while awaiting `bringBatch`, THEN merge via `#tookAll` and
      // commit `stage: "chain_taken"` in the same critical section so a late receipt can NEVER re-pin a forgotten root.
      const commitOutcome = yield* this.#recoveryLock(sub).withPermits(1)(Effect.gen({ self: this }, function* () {
        const curWal = this.#tofuWal.get(sub);
        if (curWal === undefined || curWal.stage === "cleanup_pending" || curWal.root !== wal.root) {
          return "retired" as const;
        }
        if (opts.isCapValid !== undefined && !opts.isCapValid()) {
          return "auth_stale" as const;
        }
        if (
          this.standing(sub) === "replaced"
          || this.#hasCompetingSeen(sub, wal.root)
          || this.#hasCompetingCandidate(sub, wal.root)
        ) {
          yield* this.#retireTofuWalDurableUnlocked(sub);
          return "competing" as const;
        }
        yield* this.#tookAll(sub, wal.chain);
        this.#putSeen(sub, null);
        this.#candidates.delete(sub);
        this.#clearCandidateCache(sub);
        yield* this.#commitTofuWal(sub, { ...curWal, stage: "chain_taken", chainStations });
        return "ok" as const;
      }));
      if (commitOutcome === "auth_stale") {
        return yield* Effect.fail(new CoreError("vault_auth_changed", t("core-misc.personal.outside"), 409));
      }
      if (commitOutcome !== "ok") {
        return yield* Effect.fail(new CoreError("tofu_already_pinned", t("core-misc.personal.outside"), 409));
      }
      this.#env.changed();
      return { chain: this.#pinned.get(sub) ?? wal.chain, root: wal.root, chainStations, walWs: wal.ws, certs: wal.certs };
    }));
  }

  /// A statement taken that did not do what the person meant (someone decided otherwise meanwhile): told as a pending
  /// one that failed is, in the words of one let be (`#letBe`'s), by what it was about.
  notInEffect(sub: string, e: Entry, as: { act: Act; name: string; role?: string }): void {
    const id = hashOf(e);
    const row: Pending = { id, entry: e, act: as.act, name: as.name, ...(as.role !== undefined ? { role: as.role } : {}), at: e.at * 1000, state: "failed", what: as.name };
    const items = (this.#pending.get(sub) ?? []).filter((x) => x.id !== id);
    this.#putPending(sub, [...items, row]);
  }

  /// The chain pinned here, and the hash its lock goes by (what a `person` entry names): none without one.
  entries(sub: string): Entry[] {
    return this.#pinned.get(sub) ?? [];
  }
  root(sub: string): string | null {
    const first = this.#pinned.get(sub)?.[0];
    return first === undefined ? null : entryHash(first);
  }

  /// What `adbShare` says of it.
  view(sub: string): J {
    const pinned = this.chain(sub);
    const myKey = this.#keyOf(sub);
    return {
      standing: this.standing(sub),
      sub,
      devices: [...(pinned?.devices.values() ?? [])].map((d) => ({ key: d.key, label: d.label, me: d.key === myKey })),
      ...pendingFields(this.pending(sub)),
    };
  }
}
