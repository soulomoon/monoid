// The vault on this device: the vaults and items a workspace's stations hold, kept here as they do
// (only ciphertext and signatures), what the pages show of them, and what a person does with them. Keys live in the
// system's secure storage (Host `secureGet`…: an app's; a web page has none and is refused); a vault's key, once
// unsealed, is kept in memory UNLOCK_MS. Nothing a station or the cloud says is trusted for a key: a vault's version
// counts once its owner's device signed it and a box key once its device did, both checked against the workspace's
// lock, itself checked entry by entry here (vault/lock-check.ts).
//
// What this device signs is kept here first (its SQLite, ciphertext only) and is the person's own copy: every station of
// the workspace keeps a backup of each vault (its ciphertext and signatures, never a key or the recovery words), so that
// an agent on any of them may ask for its secrets. A vault is written on its host (`at`, the station it is on), and the
// latest version held anywhere is brought to each station that lacks it (`spread`, `?copy=1`), as it is read or written
// here. Where no station can take a write now (none in the workspace, none online, none holding vaults yet:
// `localFallback`), it is kept here alone and brought to each as it is next read (`readStation`, `spreadAll`); a
// station's refusal by the rules (a conflict, an invalid version) still fails the write. A new key (a vault keyed anew,
// a member taken out, re-anchored) is never kept here alone where the workspace has a station: two devices would each
// make one under the same epoch (`#rekey`).
//
// Topics:
//   vaults {workspace}            the vaults this person is in, whether this device is set up, requests to approve
//   vaultItems {workspace, vault} a vault's items: names once it is unlocked (the listed ones' always)
//   vaultUses {workspace, vault, item}  an item's uses by agents (the requests decided), the latest first
//   (`lockPrompts` `asks`, views/lock.ts: members' devices that asked (申请授权) and wait on this one for a vault's key, every
//   workspace's, wherever the person is: `vault.addDevice {vault, device}` gives it, `vault.hidePrompt` puts one away
//   until that device asks again; `vaultAsks` here)
//
// Without security mode the library is plain ( 不加锁的库): each station keeps the person's items as they
// are (`vault/plain`), shown as one vault, `plain`; the calls below take it as they take a vault, with nothing to
// encrypt, sign or ask the person for. Security mode on, what is left of it is moved into their vault (`migrate`).
// Calls (vault.<name> {workspace, …}):
//   setup                         this device's box key (made once), its certificate published; the recovery words
//                                 the first time (`{words}`, shown once: never kept); one's own vault made when one
//                                 has none (`{made}`)
//   create {name, station?}       a vault of one's own, keyed for each of one's devices set up
//   delete {vault}                a vault of one's own deleted, its items with it (the person asked when it holds any)
//   addDevice {vault, device?}    the vault's key sealed for members' devices set up since (its owner signs; done by
//                                 itself too whenever the owner's device unseals it, and as their certificates come
//                                 while it is unsealed here)
//   ask                           this device's certificate published anew (set up already): the owner's devices
//                                 prompted for its key (`lockPrompts` `asks`), or given it at once where one holds it
//   hidePrompt {device, at?}      that device's prompt put away (the one shown, its certificate's `at`), until it
//                                 asks again
//   prompts                       the devices waiting on this one for a key (`lockPrompts` `asks`), as a call
//   putItem {vault, id?, plain, listing?}  an item written (a new one without `id`)
//   deleteItem {vault, item}      an item deleted
//   open {item}                   an item's plaintext (asks the person, unless its vault is unlocked)
//   recover {words}               this device keyed into one's vaults by the recovery words
//   approve {request, scope, typed?}  an agent's request granted: the item sealed to it, signed; a request to keep a
//                                 secret (secret_save) approved: written into one's vault (`scope` unused); one the
//                                 person types in, with what they typed (`typed: {secret, username?}`, an object: never
//                                 kept among what is `doing`)
//   setLasts {vault, lasts}       the longest grant of the vault's items that say none (its owner signs; the plain
//                                 library's told to each station keeping it)
//   deny {request}                turned down, signed
//   migrate                       the plain library's items moved into one's own vault, encrypted (security mode on)
//   oauthBegin {vault, provider, back, request?}  a service's sign-in page (`{url}`) for the person to sign in to it as
//                                 themselves, coming back to `back` (vault/oauth.ts); for an agent's request to keep
//                                 one (secret_save `oauth`), its card approved with the token as it comes
//   oauthComplete {query}         what the browser came back with: their token written into `vault` (`{name}`)
//   lock                          the unlocked keys forgotten now
//   state                         the `vaults` topic's value, as a call
import { Deferred, Effect, Exit, Option, Semaphore } from "effect";
import type { Inner } from "../core.ts";
import { ulid } from "../accounts.ts";
import { handlers, hooks } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError, asCoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { type Entry, Signer, canonical, entryHash } from "../lock.ts";
import { keep } from "../lock-keep.ts";
import { allFoldedDevices } from "../lock-moved.ts";
import { OTHERS_MS, answersOf, askPerson, baseOf, tookOrRefused, deviceText, deviceVerifyCode, held as lockHeld, inForceOf, leftIn, lockSeen, movedHere, onBoundPerson, readSeen, reopenedIn, servesDeviceKeys, servesDeviceKeysSaid, hubCarried, view as workspaceView, nameOf as workspaceName, KEYS_SHOWN, signerKnown, signerLoading, signerOf, signerShown, stateOf } from "./lock.ts";
import { checkChain, crypto as personCrypto, personRules } from "../personal-lock.ts";
import {
  type PreRegDeviceKey,
  TOFU_DEFAULT_FRESH_SECS,
  TOFU_FUTURE_SKEW_SECS,
  TOFU_LABEL_MAX,
  TOFU_MAX_TRUST,
  TOFU_TTL_SECS,
  tofuBaseBytes,
  tofuDeviceCode,
  tofuRecordDigest,
  tofuSameTuple,
  tofuSignBytes,
  truncateUtf8,
  verifyPreRegClient,
} from "../tofu.ts";
import * as prefs from "../prefs.ts";
import { workspaceIds } from "./marks.ts";
import { AuthCapability, type AuthScopeCapability, VaultCapability, WorkspaceCapability } from "../auth-gen.ts";
import type { AuthBoundary, Topic } from "../protocol.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import type { SpanContext } from "../trace.ts";
import { equal, fromUtf8, get, hex, isObject, sha256, utf8 } from "../util.ts";
import {
  type BoxCert, type BrowseAnswer, type CrossListing, type Deny, type DiscoverableVault, type Grant, type Item, type JoinAsk, type JoinDismiss, type KeyAsk, type Listing, type Plain, type Request, type Save, type Scope, type Vault,
  SCOPES, TAG, allows, askOk, askOwners, boxPublic, decrypt, encryptWith, fromWords, grantContext, itemContext, joinAskOk, joinDismissOk, keyContext, openSeal, readWords, recoveryNextKey, recoveryPair, recoverySignPair, recoveryWsTag, saveContext, rulesCrypto, sealWith, sign, signPersonRecoveryGenesis, signPersonRecoveryPub, signPersonSucceed, signedOk, toWords, trySealWith, usableBoxKey,
} from "../vault/crypto.ts";
// @ts-ignore: the MoonBit build's JS, untyped
import * as rules from "../rules-frozen.js";
import { type Checked, type Device as LockDevice, type ExtraDevice, checkLock } from "../vault/lock-check.ts";
import * as oauth from "../vault/oauth.ts";
import { ofAddress } from "../workspace.ts";
import { stamp } from "../present.ts";
import type { VaultOutcome } from "./local.ts";
import { aboutText, describeText, fileBytes, howText, itemWords, kindText, modeText, shownFields, statusWords } from "../vault-words.ts";
import { timed } from "../spent.ts";

// deno-lint-ignore no-explicit-any
type J = any;
type Of = Extract<Call, { kind: "vault" }>;

/// Monotonic timestamp for vault record updates so a device with a lagging clock never drops `v.at` below a
/// previously committed or re-anchored timestamp (keeping station `chosen()` root selection stable).
function nextVaultAt(inner: Inner, v: Vault, floor = 0): number {
  return Math.max(nowS(inner), v.at, floor);
}

/// Whether `v` is an untrusted personal vault of `whoSub` outside safe mode that carries `recovery` and was signed
/// under a prior kept personal-lock root in `h.ownStationChains` (`root !== myRoot`) that carries an active
/// `ed25519:` `recovery_pubs[wsTag]` (so `vault.recover` can cryptographically verify the prior root and succeed it).
function isReplaceRecoveryCandidate(
  inner: Inner,
  ws: string,
  lock: Checked,
  whoSub: string,
  myRoot: string | null,
  v: Vault,
): boolean {
  if (
    safeMode(inner, ws)
    || myRoot === null
    || !/^[0-9a-f]{64}$/.test(myRoot)
    || trusted(lock, v)
    || waitingAs(inner, ws, lock, v) !== null
    || v.deleted
    || v.scope === "workspace"
    || v.owner !== whoSub
    || !v.members.includes(whoSub)
    || typeof v.recovery !== "string"
  ) {
    return false;
  }
  const h = held(inner, ws);
  const wsTag = recoveryWsTag(whoSub, ws);
  const sigKey = v.sig?.key;
  if (typeof sigKey !== "string" || sigKey === "") return false;
  for (const [root, chain] of Object.entries(h.ownStationChains ?? {})) {
    if (root === myRoot || !Array.isArray(chain) || chain.length === 0) continue;
    try {
      const folded = timed("vault.personal", () => rules.person_fold_js(chain, whoSub, personCrypto)) as J;
      if (!isObject(folded) || "error" in folded) continue;
      const rpub = isObject(folded.recovery_pubs) ? folded.recovery_pubs[wsTag] : undefined;
      if (typeof rpub !== "string" || !rpub.startsWith("ed25519:")) continue;
      const devs = Array.isArray(folded.devices) ? (folded.devices as { sign_key?: string; sign_keys?: string[] }[]) : [];
      if (devs.some((d) => d.sign_key === sigKey || (Array.isArray(d.sign_keys) && d.sign_keys.includes(sigKey)))) {
        return true;
      }
    } catch {
      // Ignore malformed chain.
    }
  }
  return false;
}

/// Returns verified pre-replace earlier-epoch vault envelopes for `v`: all entries of `h.reanchorBefore[v.id]` plus
/// any `h.before[v.id]` envelope whose signature passes `rules.vault_ok_js` (or `signedByCurrent`) against a
/// predecessor root reachable from `myRoot`'s `recovery_succeeds[wsTag]` under the same pinned `recovery_pubs[wsTag]`
/// key. This lets a second device on `myRoot` (without local `reanchorBefore`) resume migration from a returning
/// secondary station while never misclassifying an ordinary same-root removed-device or corrupt `before` envelope
/// (Opus P2-R10-A + Astra R11 P1 + Astra R12 P2).
function verifiedPreReplaceEnvelopes(
  inner: Inner,
  ws: string,
  whoSub: string,
  myRoot: string,
  h: Held,
  v: Vault,
): Record<string, Vault> {
  const out: Record<string, Vault> = {};
  for (const [epStr, bv] of Object.entries(h.reanchorBefore?.[v.id] ?? {})) {
    if (bv.epoch < v.epoch && typeof bv.recovery === "string") out[epStr] = bv;
  }
  const beforeMap = h.before?.[v.id];
  if (!beforeMap) return out;
  const wsTag = recoveryWsTag(whoSub, ws);
  const myChain = inner.adb.personal().chain(whoSub);
  const myPub = myChain?.recoveryPubs?.[wsTag];
  const sucRoots = new Set((myChain?.recoverySucceeds?.[wsTag] ?? []).map((e) => e.root));
  if (typeof myPub !== "string" || !myPub.startsWith("ed25519:") || sucRoots.size === 0) return out;
  const extras = personalExtras(inner, ws, whoSub);
  const predLocks: Checked[] = [];
  const visited = new Set<string>([myRoot]);
  const queue = [...sucRoots];
  while (queue.length > 0) {
    const r = queue.shift()!;
    if (visited.has(r)) continue;
    visited.add(r);
    const chain = h.ownStationChains?.[r];
    if (!Array.isArray(chain) || chain.length === 0) continue;
    try {
      if (entryHash(chain[0]!) !== r) continue;
      const folded = timed("vault.personal", () => rules.person_fold_js(chain, whoSub, personCrypto)) as J;
      if (!isObject(folded) || "error" in folded) continue;
      const rpub = isObject(folded.recovery_pubs) ? folded.recovery_pubs[wsTag] : undefined;
      if (rpub !== myPub) continue;
      const anchorLock = personalChecked(ws, whoSub, chain, extras.memberChains, extras.memberRoles);
      if (!(anchorLock instanceof CoreError)) predLocks.push(anchorLock);
      const nextSuc = isObject(folded.recovery_succeeds) ? folded.recovery_succeeds[wsTag] : undefined;
      if (Array.isArray(nextSuc)) {
        for (const s of nextSuc) {
          if (isObject(s) && typeof s.root === "string" && !visited.has(s.root)) queue.push(s.root);
        }
      }
    } catch {
      // ignore
    }
  }
  if (predLocks.length === 0) return out;
  for (const [epStr, bv] of Object.entries(beforeMap)) {
    if (out[epStr] !== undefined || bv.epoch >= v.epoch || typeof bv.recovery !== "string") continue;
    if (
      predLocks.some(
        (anchorLock) =>
          rules.vault_ok_js(anchorLock, null, bv, true, rulesCrypto) === null
          || signedByCurrent(anchorLock, bv) !== null,
      )
    ) {
      out[epStr] = bv;
    }
  }
  return out;
}

/// Whether `v` is an already-re-anchored personal vault on `myRoot` that still has non-deleted pre-replace items
/// (`it.epoch <= max(verifiedPreReplaceEnvelopes)` and `< v.epoch`) not marked permanently unrecoverable, or an
/// incomplete secondary-station read needing retry.
function hasUnfinishedReanchor(
  inner: Inner,
  ws: string,
  lock: Checked,
  whoSub: string,
  myRoot: string | null,
  h: Held,
  v: Vault,
): boolean {
  if (
    safeMode(inner, ws)
    || myRoot === null
    || !/^[0-9a-f]{64}$/.test(myRoot)
    || v.deleted
    || v.scope === "workspace"
    || v.owner !== whoSub
    || !trusted(lock, v)
  ) {
    return false;
  }
  if (h.incompleteReanchor?.[v.id] === true) return true;
  const reanchorMap = verifiedPreReplaceEnvelopes(inner, ws, whoSub, myRoot, h, v);
  let maxReanchorEpoch = -1;
  for (const bv of Object.values(reanchorMap)) {
    if (bv.epoch < v.epoch && bv.epoch > maxReanchorEpoch) maxReanchorEpoch = bv.epoch;
  }
  if (maxReanchorEpoch < 0) return false;
  const skipped = h.unrecoverableReanchor?.[v.id];
  for (const it of Object.values(items(inner, ws, v.id))) {
    if (it.deleted || it.epoch >= v.epoch || it.epoch > maxReanchorEpoch) continue;
    if (skipped?.[it.id] === it.version) continue;
    return true;
  }
  return false;
}

const MAX_OWN_STATION_CHAINS = 16;

const PERSON_FOLD_CACHE_MAX = 256;
const personFoldCache = new Map<string, J>();

function personFoldCached(chain: readonly Entry[], sub: string): J {
  const key = `${sub}\0${JSON.stringify(chain)}`;
  const hit = personFoldCache.get(key);
  if (hit !== undefined) {
    personFoldCache.delete(key);
    personFoldCache.set(key, hit);
    return hit;
  }
  const out = timed("vault.personal", () => rules.person_fold_js(chain, sub, personCrypto)) as J;
  if (personFoldCache.size >= PERSON_FOLD_CACHE_MAX) personFoldCache.delete(personFoldCache.keys().next().value!);
  personFoldCache.set(key, out);
  return out;
}

/// Merges station-supplied historical/alternate personal chains for `ownerSub` into `cur` (keyed by 64-hex genesis
/// hash), verifying each chain locally via `rules.person_fold_js`, combining same-genesis forks with removal-aware
/// `personRules` fork choice (never trusting longer forks over `device.remove`), and capping stored roots at
/// `MAX_OWN_STATION_CHAINS`. Never alters `personalLockOf` (the active pinned personal lock).
function mergeOwnStationChains(
  cur: Record<string, Entry[]> | undefined,
  incoming: Entry[][],
  ownerSub: string,
  ws: string,
  pinnedRoot: string | null,
  vaults: readonly Vault[] = [],
): Record<string, Entry[]> | undefined {
  if (incoming.length === 0) return cur;
  const next: Record<string, Entry[]> = { ...(cur ?? {}) };
  let changed = false;
  for (const chain of incoming) {
    if (!Array.isArray(chain) || chain.length === 0) continue;
    let root: string;
    try {
      root = entryHash(chain[0]!);
    } catch {
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(root)) continue;
    try {
      const folded = personFoldCached(chain, ownerSub);
      if (!isObject(folded) || "error" in folded) continue;
    } catch {
      continue;
    }
    const prev = next[root];
    if (prev === undefined) {
      next[root] = [...chain];
      changed = true;
    } else if (!equal(prev, chain)) {
      try {
        const merged = keep({ entries: [...prev], aside: [] }, chain, personRules(ownerSub, root)).kept.entries;
        const same = merged.length === prev.length && merged.every((e, idx) => entryHash(e) === entryHash(prev[idx]!));
        if (!same) {
          next[root] = merged;
          changed = true;
        }
      } catch {
        // Keep existing valid chain on merge failure.
      }
    }
  }
  if (!changed) return cur;
  const keys = Object.keys(next);
  if (keys.length > MAX_OWN_STATION_CHAINS) {
    const wsTag = recoveryWsTag(ownerSub, ws);
    const vaultSignKeys = new Set<string>();
    for (const v of vaults) {
      if (!v.deleted && v.owner === ownerSub && typeof v.sig?.key === "string") vaultSignKeys.add(v.sig.key);
    }
    const matchesVault = new Set<string>();
    const hasRecovery = new Set<string>();
    for (const r of keys) {
      try {
        const folded = timed("vault.personal", () => rules.person_fold_js(next[r]!, ownerSub, personCrypto)) as J;
        if (!isObject(folded)) continue;
        const rpub = isObject(folded.recovery_pubs) ? folded.recovery_pubs[wsTag] : undefined;
        if (typeof rpub === "string" && rpub.startsWith("ed25519:")) hasRecovery.add(r);
        if (vaultSignKeys.size > 0 && Array.isArray(folded.devices)) {
          for (const d of folded.devices as { sign_key?: string; sign_keys?: string[] }[]) {
            if (!isObject(d)) continue;
            if (typeof d.sign_key === "string" && vaultSignKeys.has(d.sign_key)) {
              matchesVault.add(r);
              break;
            }
            if (Array.isArray(d.sign_keys) && d.sign_keys.some((k) => typeof k === "string" && vaultSignKeys.has(k))) {
              matchesVault.add(r);
              break;
            }
          }
        }
      } catch {
        // ignore
      }
    }
    const tailAt = (r: string) => {
      const c = next[r];
      const last = c && c.length > 0 ? c[c.length - 1] : undefined;
      return typeof last?.at === "number" ? last.at : 0;
    };
    const tier = (r: string) => (r === pinnedRoot ? 3 : matchesVault.has(r) ? 2 : hasRecovery.has(r) ? 1 : 0);
    // Prioritize pinned root, then roots signing an active workspace vault (Astra R9 P2 #3), then roots carrying
    // `recovery_pubs[wsTag]`, then newest `tailAt`, while strictly enforcing `MAX_OWN_STATION_CHAINS` (Astra R8 P2 #1).
    const ordered = [...keys].sort(
      (a, b) => tier(a) - tier(b) || tailAt(a) - tailAt(b) || (a < b ? -1 : 1),
    );
    const dropCount = keys.length - MAX_OWN_STATION_CHAINS;
    for (let i = 0; i < dropCount; i++) {
      delete next[ordered[i]!];
    }
  }
  return next;
}

/// Current pinned personal-lock root genesis hash for `sub` outside safe mode, or null.
function currentPersonalRoot(inner: Inner, ws: string, sub: string): string | null {
  if (safeMode(inner, ws) || typeof inner.adb.personal().pinnedOf !== "function") return null;
  const pinned = inner.adb.personal().pinnedOf(sub);
  return pinned.length > 0 ? entryHash(pinned[0]!) : null;
}

/// Durably queue (if `entry` is supplied) and opportunistically flush public 24-word `recovery_pub` attestations onto
/// `person:<sub>` via Cloud CAS (`personal.recordRecovery`). Keeps entries persisted in `Held.pendingPersonRecovery`
/// until confirmed in `personal.chain(sub)?.recoveryPubs`, so a transient Cloud failure during `vault.setup` or
/// `revealPendingRecovery` is cleanly retried on the next foreground action without retaining secret entropy.
function queueAndFlushPersonRecovery(
  inner: Inner,
  ws: string,
  sub: string,
  entry?: { wsTag: string; root: string; pub: string; sig: string },
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (safeMode(inner, ws) || !able(inner)) return;
    if (entry !== undefined) {
      change(inner, ws, (h) => {
        const list = h.pendingPersonRecovery ?? [];
        if (!list.some((x) => x.wsTag === entry.wsTag && x.root === entry.root && x.pub === entry.pub)) {
          h.pendingPersonRecovery = [...list, entry].slice(-8);
        }
      });
    }
    const personal = inner.adb.personal();
    if (typeof personal.recordRecovery !== "function") return;
    const myRoot = currentPersonalRoot(inner, ws, sub);
    if (myRoot === null) return;
    const snap = held(inner, ws).pendingPersonRecovery;
    if (!snap || snap.length === 0) return;
    const remaining: { wsTag: string; root: string; pub: string; sig: string }[] = [];
    let pushed = false;
    for (const item of snap) {
      if (item.root !== myRoot) continue;
      const curPub = personal.chain(sub)?.recoveryPubs?.[item.wsTag];
      if (curPub !== undefined) continue;
      const res = yield* Effect.result(
        personal.recordRecovery(sub, t("core-misc.vault.reason.turnOn"), {
          wsTag: item.wsTag,
          pub: item.pub,
          sig: item.sig,
        }),
      );
      if (res._tag === "Success") {
        pushed = true;
        if (personal.chain(sub)?.recoveryPubs?.[item.wsTag] !== item.pub) remaining.push(item);
      } else if (res.failure.code !== "personal_recovery_conflict") {
        remaining.push(item);
      }
    }
    if (pushed) {
      if (typeof personal.pushPinnedNow === "function") {
        yield* Effect.ignore(personal.pushPinnedNow(sub), { log: "Unhandled", message: "personal lock recovery_pub push" });
      }
    }
    change(inner, ws, (h) => {
      const cur = h.pendingPersonRecovery ?? [];
      const curRootNow = currentPersonalRoot(inner, ws, sub);
      const keep = cur.filter((x) => {
        if (curRootNow !== null && x.root !== curRootNow) return false;
        if (personal.chain(sub)?.recoveryPubs?.[x.wsTag] !== undefined) return false;
        const wasProcessed = snap.some((s) => s.wsTag === x.wsTag && s.root === x.root && s.pub === x.pub);
        return !wasProcessed || remaining.some((r) => r.wsTag === x.wsTag && r.root === x.root && r.pub === x.pub);
      });
      if (keep.length === 0) delete h.pendingPersonRecovery;
      else h.pendingPersonRecovery = keep;
    });
  });
}

/// How long a vault's key stays unsealed in memory after it was last unsealed.
export const UNLOCK_MS = 5 * 60_000;
/// How long a write by the owner's device waits for its vault to be keyed anew first (`#writable`).
const REKEY_WAIT_MS = 1_500;
/// How long a vault's or item's write waits on one station, where another holds the vault too, before trying the next.
const WRITE_TRY_MS = 3_000;
/// The secure storage's box key (X25519, asks the person to be read), and its public half where the app keeps the
/// rest (no asking needed to know it).
export const BOX_KEY = "vault-box";
export const BOX_PUB = "vault-box-pub";
/// Non-secret durable state per `(sub, ws)` recording:
/// - `byVault`: exact `vaultId -> recoveryPub` mapping for personal vaults created or reconciled on this device
///   (retained even after `alignedCert` publishes so concurrent multi-vault `#rekey` never mixes two vaults' recovery keys).
/// - `pending`: vault recovery pubkeys whose post-commit `alignedCert` has NOT yet been confirmed stored on a station
///   via a verified `PUT /vault/boxes` response (`ws`, `device`, `recovery`, `signedOk`). Survives `confirmRecovery`.
type VaultRecoveryState = {
  v: 1;
  ws: string;
  byVault: Record<string, string>;
  pending: { vaultId: string; recoveryPub: string }[];
};
const pendingRecoveryCertAs = (sub: string, ws: string) =>
  `vault-pending-rec-cert-${hex(utf8(sub))}-${hex(utf8(ws))}`;
const parseVaultRecoveryState = (raw: Uint8Array | null, ws: string): VaultRecoveryState | null => {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as J;
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1 || parsed.ws !== ws) return null;
    if (typeof parsed.byVault === "object" && parsed.byVault !== null && Array.isArray(parsed.pending)) {
      const byVault: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.byVault as Record<string, unknown>)) {
        if (typeof k === "string" && typeof v === "string") byVault[k] = v;
      }
      const pending = (parsed.pending as unknown[]).filter(
        (x): x is { vaultId: string; recoveryPub: string } =>
          Boolean(x) && typeof x === "object" && typeof (x as J).vaultId === "string" && typeof (x as J).recoveryPub === "string",
      );
      return { v: 1, ws, byVault, pending };
    }
    if (typeof parsed.recoveryPub === "string" && typeof parsed.vaultId === "string") {
      return {
        v: 1,
        ws,
        byVault: { [parsed.vaultId]: parsed.recoveryPub },
        pending: [{ vaultId: parsed.vaultId, recoveryPub: parsed.recoveryPub }],
      };
    }
  } catch {
    // corrupt record ignored
  }
  return null;
};
const readVaultRecoveryStateStrict = (inner: Inner, sub: string, ws: string): Effect.Effect<VaultRecoveryState | null, CoreError> =>
  Effect.map(
    Effect.mapError(inner.host.storageGet(pendingRecoveryCertAs(sub, ws)), asCoreError),
    (raw) => parseVaultRecoveryState(raw, ws),
  );
const readVaultRecoveryState = (inner: Inner, sub: string, ws: string): Effect.Effect<VaultRecoveryState | null> =>
  Effect.orElseSucceed(readVaultRecoveryStateStrict(inner, sub, ws), () => null);
const writeVaultRecoveryState = (
  inner: Inner,
  sub: string,
  ws: string,
  state: VaultRecoveryState | null,
): Effect.Effect<void, CoreError> =>
  Effect.mapError(
    state === null
      ? inner.host.storageDelete(pendingRecoveryCertAs(sub, ws))
      : inner.host.storageSet(pendingRecoveryCertAs(sub, ws), utf8(JSON.stringify(state))),
    asCoreError,
  );
const recoveryStateKey = (sub: string, ws: string): string => `${sub}\0${ws}`;
const recoveryStateGen = (inner: Inner, sub: string, ws: string): number =>
  mem(inner).recoveryStateGen.get(recoveryStateKey(sub, ws)) ?? 0;
const bumpRecoveryStateGen = (inner: Inner, sub: string, ws: string): void => {
  const k = recoveryStateKey(sub, ws);
  mem(inner).recoveryStateGen.set(k, (mem(inner).recoveryStateGen.get(k) ?? 0) + 1);
};
const recoveryStateLock = (inner: Inner, sub: string, ws: string): ReturnType<typeof Semaphore.makeUnsafe> => {
  const key = recoveryStateKey(sub, ws);
  const locks = mem(inner).recoveryStateLocks;
  let one = locks.get(key);
  if (one === undefined) locks.set(key, (one = Semaphore.makeUnsafe(1)));
  return one;
};
const recordVaultRecovery = (
  inner: Inner,
  sub: string,
  ws: string,
  vaultId: string,
  recoveryPub: string,
  pendingCert: boolean,
): Effect.Effect<void, CoreError> =>
  recoveryStateLock(inner, sub, ws).withPermits(1)(
    Effect.gen(function* () {
      const cur = (yield* readVaultRecoveryStateStrict(inner, sub, ws)) ?? { v: 1 as const, ws, byVault: {}, pending: [] };
      const byVault = { ...cur.byVault, [vaultId]: recoveryPub };
      const pending = pendingCert
        ? [...cur.pending.filter((p) => p.vaultId !== vaultId), { vaultId, recoveryPub }]
        : cur.pending.filter((p) => p.vaultId !== vaultId);
      yield* writeVaultRecoveryState(inner, sub, ws, { v: 1, ws, byVault, pending });
      bumpRecoveryStateGen(inner, sub, ws);
    }),
  );
const clearPendingRecoveryCert = (
  inner: Inner,
  sub: string,
  ws: string,
  recoveryPub: string,
  vaultId?: string,
): Effect.Effect<void, CoreError> =>
  recoveryStateLock(inner, sub, ws).withPermits(1)(
    Effect.gen(function* () {
      const cur = yield* readVaultRecoveryStateStrict(inner, sub, ws);
      if (cur === null) return;
      const nextPending = cur.pending.filter(
        (p) => !(p.recoveryPub === recoveryPub && (vaultId === undefined || p.vaultId === vaultId)),
      );
      if (nextPending.length === cur.pending.length) return;
      yield* writeVaultRecoveryState(inner, sub, ws, { ...cur, pending: nextPending });
      bumpRecoveryStateGen(inner, sub, ws);
    }),
  );
/// Resolve a personal vault's recovery public key using verifiable evidence on the signed vault record itself:
/// 1. Attested vault (`v.recoveryPub` / `v.recoveryEpoch` present):
///    - `v.recoveryEpoch === v.epoch`: exact signed per-vault proof (works in 1-vault AND multi-vault workspaces,
///      and across old-client `setLasts`/`#give` where `epoch` is unchanged).
///    - `v.recoveryEpoch !== v.epoch` (an older client bumped `epoch` via `#rekey` while preserving fields with
///      `...rest`): requires BOTH the signed `v.keys` snapshot written by that old client (including any now-revoked
///      device's cert, since `#rekey` in `845143c1b6` searched `to` and embedded every `bare(c)` into `v.keys`, and
///      `#freshened` never overwrites `k.cert` on a recovery update) AND current workspace certs/vaults to agree
///      unambiguously on `v.recoveryPub` alone. If any cert in `v.keys` (even revoked) or workspace carries a
///      different pubkey, fails closed (`undefined`) so `vaultsView` surfaces `recoveryLost: true` and `#rekey`
///      never silently re-wraps under a stale key.
/// 2. Legacy pre-`recoveryPub` vault (upgrading from `main` before PR B):
///    - Exact `localByVault[v.id]` mapping at `v.epoch === 0`.
///    - Unambiguous single recovery pubkey agreed on by BOTH the signed `v.keys` snapshot (`keyCertPubs.size === 1`)
///      AND current owner `BoxCert.recovery` certs with zero conflicting vaults/certs/local entries -> preserves
///      pre-upgrade single-vault recovery words and upgrades to `(recoveryPub, recoveryEpoch)` on next `#rekey`.
///    - Otherwise fails closed (`undefined`).
const resolveVaultRecovery = (
  v: Vault,
  h: Held,
  lock: Checked,
  localByVault?: Record<string, string>,
): string | undefined => {
  if (v.scope === "workspace" || typeof v.recovery !== "string") return undefined;
  const keyCertPubs = new Set<string>();
  for (const k of v.keys) {
    if (
      k.cert.ws === v.ws
      && typeof k.cert.recovery === "string"
      && usableBoxKey(k.cert.recovery)
      && signedOk(k.cert, TAG.box)
    ) {
      keyCertPubs.add(k.cert.recovery);
    }
  }
  const certPubs = new Set<string>();
  for (const c of allBoxes(h)) {
    if (typeof c.recovery === "string" && usableBoxKey(c.recovery) && certOwners(lock, c).includes(v.owner)) {
      certPubs.add(c.recovery);
    }
  }
  const hasConflictingKey = (candidate: string): boolean => {
    for (const p of keyCertPubs) if (p !== candidate) return true;
    for (const p of certPubs) if (p !== candidate) return true;
    for (const ov of Object.values(h.vaults)) {
      if (
        ov.id !== v.id
        && !ov.deleted
        && ov.scope !== "workspace"
        && ov.owner === v.owner
        && typeof ov.recoveryPub === "string"
        && ov.recoveryPub !== candidate
      ) {
        return true;
      }
    }
    if (localByVault !== undefined) {
      for (const [vid, pub] of Object.entries(localByVault)) {
        if (vid !== v.id && typeof pub === "string" && pub !== candidate) return true;
      }
    }
    return false;
  };
  if (typeof v.recoveryPub === "string" || typeof v.recoveryEpoch === "number") {
    if (typeof v.recoveryPub !== "string" || !usableBoxKey(v.recoveryPub)) return undefined;
    if (v.recoveryEpoch === v.epoch) return v.recoveryPub;
    if (
      keyCertPubs.size === 1
      && keyCertPubs.has(v.recoveryPub)
      && certPubs.size === 1
      && certPubs.has(v.recoveryPub)
      && !hasConflictingKey(v.recoveryPub)
    ) {
      return v.recoveryPub;
    }
    return undefined;
  }
  if (v.epoch === 0) {
    const mapped = localByVault?.[v.id];
    if (typeof mapped === "string" && usableBoxKey(mapped)) return mapped;
  }
  if (keyCertPubs.size === 1) {
    const only = keyCertPubs.values().next().value!;
    if (certPubs.size === 1 && certPubs.has(only) && !hasConflictingKey(only)) return only;
  }
  return undefined;
};

/// Shared station write-receipt verifier for BOTH direct `PUT /vault/vaults` (`#putVault`) and replication
/// `PUT /vault/vaults?copy=1` (`spread`): requires an explicit signed `{ vault }` object matching `(ws, id)` that
/// passes `fit.vault(raw)`. For direct writes (`expected` supplied), ALSO requires the returned record to be the
/// exact signed object submitted (`seq`, `epoch`, `sig`, canonical bytes), preventing an older valid version from
/// being treated as committed or poisoning `#rekey`'s DEK cache.
function verifiedVaultReceipt(res: unknown, ws: string, id: string, fit: Fits, expected?: Vault): Vault | null {
  const raw = get(res, "vault") as Vault | undefined;
  if (!isObject(raw) || raw.ws !== ws || raw.id !== id || !fit.vault(raw)) return null;
  if (
    expected !== undefined
    && (
      raw.seq !== expected.seq
      || raw.epoch !== expected.epoch
      || raw.sig?.sig !== expected.sig.sig
      || canonical(raw) !== canonical(expected)
    )
  ) {
    return null;
  }
  return raw;
}

/// True ONLY when `v` is a non-deleted personal vault passing `fit.vault(v)` whose signed `(recoveryPub,
/// recoveryEpoch)` matches `recoveryPub` at the current `epoch` AND at least one station in `h.on[v.id]` has
/// confirmed storing that exact signed version (`hold.seq === v.seq && hold.sig === v.sig.sig`).
function vaultRecoveryConfirmedOnStation(
  h: Held,
  v: Vault | undefined,
  recoveryPub: string,
  fit: Fits,
): boolean {
  if (
    v === undefined
    || v.deleted
    || v.scope === "workspace"
    || typeof v.recovery !== "string"
    || v.recoveryPub !== recoveryPub
    || v.recoveryEpoch !== v.epoch
    || !fit.vault(v)
  ) {
    return false;
  }
  return Object.values(h.on[v.id] ?? {}).some(
    (hold) => hold.seq === v.seq && hold.sig === v.sig.sig,
  );
}
/// How long a grant lasts: one use or an hour; a chat's until the chat is archived, which the station ends it at (30
/// days at most).
const GRANT_SECS: Record<Scope, number> = { once: 3600, hour: 3600, chat: 30 * 86400 };

/// What the workspace's stations hold, as held here (the `vault` record of the workspace): the vaults by id and the
/// station each is on, the box certificates by device, the requests waiting and the station each came from, and the
/// stations that hold no vault (a code: `vault_needs_lock`, `http_404` for one from before).
type Held = {
  vaults: Record<string, Vault>; at: Record<string, string>; boxes: Record<string, BoxCert>; extraBoxes?: Record<string, Record<string, BoxCert>>; requests: Record<string, Request>; asked: Record<string, string>; refused: Record<string, string>;
  /// What each station holds of each vault (by vault, then station): its version and its items' (by id); the stations
  /// that answered what vaults they hold (those a copy may be brought to).
  on: Record<string, Record<string, Holding>>; keeps: string[];
  /// The plain library's items by id (without their fields) and the station each is on; the stations that keep one;
  /// the longest grant of its items that say none, as said last on any of them.
  plain: Record<string, PlainRow>; plainOn: string[]; plainLasts?: { lasts: Scope; at: number };
  /// The uses of each vault's items (`<station>/<vault>`), as the station keeping it said them, the latest first.
  uses: Record<string, Use[]>;
  /// The devices whose prompt for a key was put away here (`vault.hidePrompt`), by device: the certificate's `at` it
  /// was put away at (one published since, asking again, is shown).
  hidden: Record<string, number>;
  /// A later version of a vault a station told than the one held, that the lock as held here does not take yet, by
  /// vault: this device's lock behind the station's (a device let in again, given the key in the version written for it
  /// before it heard it was in the lock). Taken as the lock comes (`vaultCome`); nothing else would tell it again.
  later?: Record<string, Vault>;
  /// The last version held of a vault under each earlier key, by vault, then by epoch: what unseals an earlier key for
  /// this device (its `keys`), and what the lock took then, while items written under that key are left to be written
  /// again under the vault's (`carryOn`: a keying anew stopped half-way). Let go once nothing sits under it
  /// (`settleBefore`).
  before?: Record<string, Record<string, Vault>>;
  /// Non-safe-mode teammates' personal chains returned by `GET /vault/boxes` (folded & verified locally in
  /// `personalLockOf`; never replaces this person's own pinned personal lock).
  memberChains?: Record<string, Entry[]>;
  /// Historical/alternate teammate personal chains returned by `GET /vault/boxes` (`chainPaths`), used to verify
  /// legitimate cross-root `recovery_succeeds` / `chain.retire { successor }` transitions in shared vaults (Astra #2).
  memberChainPaths?: Record<string, Entry[][]>;
  /// Non-safe-mode own historical/alternate personal chains returned by `GET /vault/boxes` (`ownChains` +
  /// `chains[ownerSub]`), keyed by 64-hex genesis hash. Never alters `personalLockOf`; used strictly by `vault.recover`
  /// to verify prior roots carrying `recovery_pubs[wsTag]` on fresh devices after `replace`.
  ownStationChains?: Record<string, Entry[]>;
  /// Non-safe-mode workspace member roles returned by `GET /vault/boxes`.
  memberRoles?: Record<string, string>;
  /// Verified pre-replace vault envelopes (`vaultId -> epoch -> Vault`) persisted durably before committing a
  /// replace re-anchor, retained across ordinary `settleBefore` pruning so a secondary station rejoining later with
  /// exclusive pre-replace items can still be verified and migrated on retry (cleared when the vault is deleted).
  reanchorBefore?: Record<string, Record<string, Vault>>;
  /// Earlier-epoch items that permanently failed signature verification or AEAD decryption during 24-word re-anchor
  /// after verifying the prior root chain (`vaultId -> itemId -> itemVersion`), kept so `hasUnfinishedReanchor` does
  /// not re-prompt forever on corrupt items.
  unrecoverableReanchor?: Record<string, Record<string, number>>;
  /// Personal vaults whose re-anchor item scan saw a reachable secondary station read error or missing history and must remain retryable.
  incompleteReanchor?: Record<string, boolean>;
  /// Public (zero-secret) 24-word `recovery_pub` attestations queued for Cloud CAS pinning on `person:<sub>` so a
  /// transient Cloud outage during `vault.setup` or `revealPendingRecovery` is retried durably on the next foreground action.
  pendingPersonRecovery?: { wsTag: string; root: string; pub: string; sig: string }[];
  /// Cross-workspace personal secret uses recorded on each station of this workspace (by station id).
  crossUses?: Record<string, CrossUse[]>;
  /// Explicit per-vault key asks (`vaultId -> device -> KeyAsk`), decoupled from `BoxCert` so automatic certificate
  /// publishing never triggers prompts and asks are never embedded into `Vault.keys`.
  asks?: Record<string, Record<string, KeyAsk>>;
  /// Signer-isolated colliding key asks (`vaultId -> device -> sigKey -> KeyAsk`) so two members sharing a device ID
  /// never overwrite each other's asks in client cache.
  extraAsks?: Record<string, Record<string, Record<string, KeyAsk>>>;
  /// Minimal non-secret summaries of shared workspace vaults the viewer has not joined yet (per source stations).
  discoverable?: Record<string, { summary: DiscoverableVault; from: string[] }>;
  /// Standalone signed workspace-vault join asks (`vaultId -> applicantSub -> JoinAsk`), structurally isolated from
  /// `asks` so join requests never trigger global `lockPrompts` popups.
  joins?: Record<string, Record<string, JoinAsk>>;
  /// Admin-signed join-request dismissals (`vaultId -> applicantSub -> JoinDismiss`) for monotonic cross-station sync.
  joinDismisses?: Record<string, Record<string, JoinDismiss>>;
};

/// A vault's version a station holds, and its items' versions; the signatures of those (`sig`, `sigs`): which of two of
/// one number it holds (written on two stations at once), so the one every station keeps is brought where it is not.
type Holding = { seq: number; items: Record<string, number>; sig?: string; sigs?: Record<string, string> };

/// An item of the plain library as a station lists it (vault/plain.ts `shown`), and where it is.
type PlainRow = { id: string; owner: string; version: number; kind: string; name: string; notes: string; listing?: Listing; at: number; deleted?: true; station: string };
/// A use as a station says it (vault/secrets.ts `Use`).
type Use = { item: string; at: number; session: string; chatTitle: string | null; mode: string; command: string | null; hosts: string[]; denied: boolean };
/// A cross-workspace use as a station says it (GET /vault/cross-uses).
type CrossUse = { at: number; request: string; sourceWorkspace: string; sourceVault: string; item: string; session: string; chatTitle?: string; mode: string; command?: string; hosts: string[]; denied?: true };

/// The id the plain library goes by where a vault's would.
export const PLAIN = "plain";

/// This core's unsealed vault keys (by `<ws>/<vault>/<epoch>`, until when, bound capability), the lock as checked and the box key's public
/// half once known. The signing key's id is the lock's (`signerOf`), told as it is made, not read here once.
type Mem = {
  keys: Map<string, { key: Uint8Array; until: number; cap: VaultCapability }>; checked: Map<string, { at: string; lock: Checked | CoreError }>; box: string | null | undefined;
  /// Each vault's giving under way (one at a time, keyed by `<ws>/<vault>`); the version of each a station refused as no vault (not given
  /// again until it moves on, keyed by `<ws>/<vault>`).
  giving: Map<string, ReturnType<typeof Semaphore.makeUnsafe>>; refused: Map<string, number>;
  /// Per-workspace publication lock serializing `ask` and `autoSetUp` so initial `BoxCert` setup and monotonic `KeyAsk` timestamps never race.
  certLocks: Map<string, ReturnType<typeof Semaphore.makeUnsafe>>;
  /// Per-`<ws>/<vault>` generation counter incremented on each explicit `Vaults.ask()` call so a slow station's late
  /// conflict convergence never overwrites a newer user recipient choice.
  askGen: Map<string, number>;
  /// Per-`<ws>/<vault>` unkeyed workspace vaults where a targeted `Vaults.ask(id, to)` failed with a rolling-upgrade
  /// or conflict error (`vault_station_old`, `vault_ask_unconfirmed`, `vault_ask_target_invalid`); kept across navigation
  /// and past `FAILED_SHOWN_MS` until an untargeted broadcast succeeds or the vault is keyed.
  askFallback: Set<string>;
  /// By workspace, the devices and members this device took out of its lock in this run at a person's asking
  /// (`tookOut`): a vault waiting to be keyed anew for one of them may read the box key to be keyed anew (`rekeyGone`).
  out: Map<string, Set<string>>;
  /// The box key made one at a time (`ensureBoxKey`): two workspaces, or 开启 and `autoBox` at once, never make two.
  boxInit: ReturnType<typeof Semaphore.makeUnsafe>;
  /// The workspaces whose `autoBox` runs now (one at a time each: a read, an event and the lock coming all set it going).
  autoBoxing: Set<string>;
  /// The workspaces whose stations `vaultCome` read for `autoBox`, nothing of the vaults held yet (once a run).
  cameRead: Set<string>;
  /// Other workspaces already refreshed in background by `browseCandidates` during this core run.
  browseRead: Set<string>;
  /// Request ids already settled in this run so an in-flight `readStation` cannot resurrect them.
  settledRequests: Set<string>;
  /// Per-station pagination cursors for `/vault/joins` dismisses and cancelled tombstones so >8-page stations keep advancing across syncs.
  dismissCursors: Map<string, { vault: string; sub: string }>;
  cancelledCursors: Map<string, { vault: string; at: number; sub: string }>;
  /// Workspaces whose silent TOFU pre-registration upload (`PUT /lock/device-keys`) is currently in flight.
  preRegging: Set<string>;
  /// Accounts currently blocked from starting new pre-registration PUTs (during sign-out / deleteAccount).
  preRegBlocked: Set<string>;
  /// Active pre-registration upload barriers per account so sign-out DELETE waits for in-flight PUTs to settle first.
  preRegInFlight: Map<string, Set<Deferred.Deferred<void>>>;
  /// Monotonic per-account pre-registration generation bumped on sign-out so a late PUT never writes stale `preRegSent`.
  preRegGen: Map<string, number>;
  /// Monotonic per-account last published `at` (unix seconds) so re-sign-in within the same second supersedes a DELETE tombstone.
  preRegLastAt: Map<string, number>;
  /// Per-account semaphore serializing the full first-time personal vault setup transaction (personal chain + cert + vault).
  setupTurns: Map<string, ReturnType<typeof Semaphore.makeUnsafe>>;
  /// Per-`(sub, ws)` semaphore serializing non-secret `VaultRecoveryState` reads/writes.
  recoveryStateLocks: Map<string, ReturnType<typeof Semaphore.makeUnsafe>>;
  /// Monotonic per-`(sub, ws)` generation bumped on every `VaultRecoveryState` write so in-flight recovery cert
  /// flushes abort before signing/sending if `recover()` or another flow superseded `pending` or `h.vaults[id]`.
  recoveryStateGen: Map<string, number>;
  /// Monotonic per-`<ws>/<device>` highest `BoxCert.at` durably persisted before signing so an in-flight discarded
  /// cert can never share the same `at` as a superseding cert in two-station out-of-order delivery or across restarts.
  lastSignedBoxAt: Map<string, number>;
  /// Per-`(ws, device)` semaphore serializing durable `BoxCert.at` watermark reads, allocation, and persistence.
  boxAtLocks: Map<string, ReturnType<typeof Semaphore.makeUnsafe>>;
  /// Serializes each account's updates to its persisted station registration records.
  preRegSentLocks: Map<string, Semaphore.Semaphore>;
  /// Per `<ws>/<station>` stations that returned 404/405 for `/lock/device-keys` (older stations).
  preRegOld: Set<string>;
  /// Immutable snapshots created by `vault.setupPreview` and consumed by `vault.setup` (bounded, 10-min TTL).
  setupSnapshots: Map<string, SetupSnapshot>;
  /// Per-workspace memo for `askAnswers`, verified by live object references on every call (fail-open).
  askMemo: Map<string, AskWsMemo>;
};
type AskWsMemo = {
  lock: Checked | CoreError;
  hRaw: unknown;
  h: Held;
  known: string;
  unread: boolean;
  signer: string | null;
  memBox: string | null | undefined;
  keptBox: unknown;
  self: { device: string; sub: string } | null;
  untrusted: boolean;
  mineLoaded: boolean;
  mineCert: BoxCert | undefined;
  setUp: boolean | undefined;
  activeVaults: Vault[] | undefined;
  saveTargetsLoaded: boolean;
  saveTargets: readonly { id: string; name: string; workspace?: boolean }[] | undefined;
  answers: Map<string, { itemsRaw: unknown; answer: AskAnswer }>;
  browseMemo?: {
    ownerSub: string | null;
    myBox: string | null | undefined;
    others: { ws: string; owner: string; unread: boolean; lock: Checked | CoreError | null; hRaw: unknown; tookRaw: unknown; lockHeldRaw: unknown; pinned: unknown; wsName: string; itemsRaws: unknown[] }[];
    answer: AskAnswer;
  };
};
type SetupSnapshotEntry = {
  record: PreRegDeviceKey;
  digest: string;
  code: string;
  fresh: boolean;
  label: string;
};
type SetupSnapshot = {
  id: string;
  ws: string;
  sub: string;
  authGen: number;
  createdAtMs: number;
  owner: boolean;
  allStationsAnswered: boolean;
  ready: Map<string, SetupSnapshotEntry>;
};
const SETUP_SNAPSHOT_TTL_MS = 10 * 60_000;
const SETUP_SNAPSHOT_MAX = 16;
const mems = new WeakMap<Inner, Mem>();
const mem = (inner: Inner): Mem => {
  let m = mems.get(inner);
  if (!m) mems.set(inner, (m = { keys: new Map(), checked: new Map(), box: undefined, giving: new Map(), refused: new Map(), certLocks: new Map(), askGen: new Map(), askFallback: new Set(), out: new Map(), boxInit: Semaphore.makeUnsafe(1), autoBoxing: new Set(), cameRead: new Set(), browseRead: new Set(), settledRequests: new Set(), dismissCursors: new Map(), cancelledCursors: new Map(), preRegging: new Set(), preRegBlocked: new Set(), preRegInFlight: new Map(), preRegGen: new Map(), preRegLastAt: new Map(), setupTurns: new Map(), recoveryStateLocks: new Map(), recoveryStateGen: new Map(), lastSignedBoxAt: new Map(), boxAtLocks: new Map(), preRegSentLocks: new Map(), preRegOld: new Set(), setupSnapshots: new Map(), askMemo: new Map() }));
  return m;
};
const setupTurn = (inner: Inner, sub: string): ReturnType<typeof Semaphore.makeUnsafe> => {
  const turns = mem(inner).setupTurns;
  let turn = turns.get(sub);
  if (turn === undefined) turns.set(sub, (turn = Semaphore.makeUnsafe(1)));
  return turn;
};

const SETTLED_KEEP = 500;
function markSettled(inner: Inner, id: string): void {
  const s = mem(inner).settledRequests;
  s.delete(id);
  s.add(id);
  if (s.size > SETTLED_KEEP) s.delete(s.values().next().value!);
}

// (a station's refusal with a code is taken by its key, as its words are this device's own; without one, by its English)
export const requestGone = (e: CoreError): boolean =>
  e.code === "vault_no_request"
  || (e.code === "vault_refused" && (e.coded !== undefined ? ["station.refused.request.gone", "station.refused.request.granted", "station.refused.request.denied", "station.refused.request.expired", "station.refused.request.withdrawn"].includes(e.coded.key) : (/^no such .*request\b/i.test(e.message) || /^the request is (?:granted|denied|expired|withdrawn)\b/i.test(e.message))));

/// The station refused to put a vault because a member's devices are not in its lock.
export const memberNotInLock = (e: CoreError): boolean =>
  e.code === "vault_invalid" && (e.coded !== undefined ? e.coded.key === "station.refused.vault.memberNotInLock" : e.message.includes("is not in the lock"));

/// The station refused a vault's key because the device it names, or the signer, is not in the lock.
export const rootMissingRefusal = (e: CoreError): boolean =>
  e.code === "vault_invalid" && (e.coded !== undefined
    ? ["station.refused.vault.keyDeviceGone", "station.refused.vault.signerGone", "station.refused.vault.personalKeyDeviceGone", "station.refused.vault.personalSignerGone", "station.refused.vault.personalLockRetired"].includes(e.coded.key)
    : (e.message.includes("not an app device in the lock") || e.message.includes("signed by one of its owner's devices in the lock") || e.message.includes("lock is retired") || e.message.includes("this personal lock has been retired")));

const EMPTY: Held = { vaults: {}, at: {}, boxes: {}, requests: {}, asked: {}, refused: {}, on: {}, keeps: [], plain: {}, plainOn: [], uses: {}, hidden: {} };
const arr = (v: unknown): J[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const nowS = (inner: Inner) => Math.floor(inner.host.nowMs() / 1000);
const fail = (code: string, message: string) => Effect.fail(new CoreError(code, message));
const isLockTrustRefusal = (e: CoreError): boolean =>
  e.code === "lock_unconfirmed" || e.code === "vault_not_device" || e.code === "vault_invalid";

/// A station write failure that means the station cannot back up this version now (offline, no link, 5xx, handing over,
/// old station 404, or lock not pinned there yet), as opposed to a protocol conflict (`vault_conflict`) or rules refusal
/// (`vault_invalid`, `vault_not_owner`, etc.): the device keeps what it signed locally and spreads it once a station can.
const localFallback = (e: CoreError) =>
  e.status === undefined || e.status >= 500 || e.status === 408 || e.status === 429 || e.status === 404 || e.code === "vault_needs_lock" || e.code === "vault_handover";

/// A station's definite refusal of what this device signed, by its rules or lock: said again however often it is sent,
/// never one that failed on the way, a station busy or one from before (`localFallback`). What every station asked
/// refused so is not kept here to bring later (FB-147: a box certificate kept that every station refused showed this
/// device set up, and its 保存 refused as a device not on the lock). Not a receipt of another certificate
/// (`vault_box_unconfirmed`: the station took one; kept here to bring again). By its code alone, as the Pion core reads
/// it (`vault_rule_refused`).
const RULE_REFUSED = ["vault_invalid", "lock_unconfirmed", "vault_not_device", "vault_not_admin"];
export const ruleRefused = (e: CoreError): boolean => RULE_REFUSED.includes(e.code);

/// Definite non-connectivity refusals from a targeted `mine` item write that pass through as-is instead of mapping
/// to `vault_mine_untaken`.
const MINE_DEFINITE_CODES = new Set([
  "auth_stale",
  "vault_conflict",
  "vault_invalid",
  "vault_unknown",
  "vault_unwritten",
  "vault_mine_shared",
  "vault_not_admin",
  "vault_not_owner",
  "vault_not_device",
  "vault_locked",
  "vault_read_only",
  "lock_unconfirmed",
  "pending_auth_confirm",
  "invalid_params",
  "signed_out",
  "forbidden",
  "unauthorized",
  "unsupported",
]);

/// Whether a targeted `mine` item write failure means the requesting station could not take it right now
/// (connectivity, hub/mesh/sleep/timeout, handover, lock pending, 5xx/408/429, or no-status transport error), as
/// opposed to a deterministic refusal (`vault_invalid`, `vault_conflict`, `vault_unknown`, `auth_stale`, other 4xx)
/// that passes through as-is.
const mineUntaken = (e: CoreError): boolean => {
  if (e.code === "vault_needs_lock" || e.code === "vault_handover") return true;
  if (MINE_DEFINITE_CODES.has(e.code)) return false;
  if (e.status !== undefined && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) return false;
  return true;
};

function held(inner: Inner, ws: string): Held {
  const h = inner.data.record("vault", ws);
  return isObject(h) ? { ...EMPTY, ...(h as Partial<Held>) } : EMPTY;
}

/// The held record changed by `change` (on a copy), and what shows it told.
/// Skips persistence and invalidation when the record already exists and nothing changed.
function change(inner: Inner, ws: string, f: (h: Held) => void): boolean {
  const had = inner.data.record("vault", ws) !== undefined;
  const was = held(inner, ws);
  const h = structuredClone(was) as Held;
  f(h);
  if (had && equal(was, h)) return false;
  inner.data.put("vault", ws, h);
  keepTook(inner, ws);
  changed(inner, ws);
  return true;
}

function items(inner: Inner, ws: string, vault: string): Record<string, Item> {
  const v = inner.data.record("vaultItems", `${ws}/${vault}`);
  return isObject(v) ? (v as Record<string, Item>) : {};
}

function changeItems(inner: Inner, ws: string, vault: string, f: (items: Record<string, Item>) => void, notify = true): boolean {
  const was = items(inner, ws, vault);
  const all = structuredClone(was) as Record<string, Item>;
  f(all);
  if (equal(was, all)) return false;
  inner.data.put("vaultItems", `${ws}/${vault}`, all);
  if (notify) changed(inner, ws);
  return true;
}

function changed(inner: Inner, ws: string): void {
  lockSeen(inner).touch(`vault ${ws}`, "prompts");
  // (the requests' cards in the chats: shown again where how they are answered here changed)
  inner.views?.vaultChanged(ws);
}

const view = (inner: Inner, ws: string): J => inner.data.shared({ topic: "workspace", workspace: ws });
const stationsOf = (inner: Inner, ws: string): { id: string; name: string }[] => arr(get(view(inner, ws), "stations")).filter((s) => typeof s?.id === "string");

/// The workspace's lock as held here, checked (the same while its head does not move); an error says why it is none.
/// Where its chain moved, the state in force (views/lock.ts `inForceOf`, the same object while what it is made of
/// stands), as a station's vaults go by it (station/src/cloud/state.ts `Cloud.locked`): while it waits for the root's
/// log or its `open`, a state that names nobody (no vault shown, no key given, nobody asked), as a station's then.
function lockOf(inner: Inner, ws: string): Checked | CoreError {
  // (no safe mode: the person's own lock, which the vault is kept by all the same: `personalLockOf`)
  if (!safeMode(inner, ws)) return personalLockOf(inner, ws);
  const h = inner.data.record("lock", ws);
  const entries = isObject(h) && Array.isArray(h.entries) ? (h.entries as Entry[]) : [];
  const head = isObject(h) ? str(get(h.head, "hash")) : null;
  if (entries.length === 0 || head === null) return new CoreError("vault_needs_lock", t("core-misc.vault.needsLock"));
  const force = inForceOf(inner, ws);
  // (where the chain moved, off is a statement, not an entry of it: the workspace off, as a chain disabled is; if a
  // station is already refusing this device with `left`, safe mode was reopened and this device awaits approval)
  if (force.said === "off") return reopenedIn(inner, ws) ? new CoreError("vault_not_signer", t("core-misc.vault.notSigner")) : new CoreError("vault_needs_lock", t("core-misc.vault.needsLock"));
  // (moved: the state in force or, made of nothing the rules give, none that checks out; never the chain at the move)
  if (force.said !== "chain") return force.checked ?? new CoreError("vault_lock_invalid", "the workspace's lock does not check out: no state in force");
  // (moved nowhere and binding members to their own logs: each bound member's devices as their log says them, as a
  // station's vaults go by it, src/lock-moved.ts `linearOf`)
  if (force.checked !== undefined) return force.checked;
  return chainChecked(inner, ws, entries, head);
}

/// Whether `ws`'s vault goes by its workspace's lock (safe mode), by the lock held here and checked entry by entry
/// (never by a `disable` no owner signed, which a fold alone would take): a chain not turned off, or, moved, its state
/// in force not off (or reopened on a station refusing this device with `left`); one that does not check out counts as
/// on (nothing is let in by it). With none held, the workspace's view's word (the cloud's), as `lockSafe` has it.
function safeMode(inner: Inner, ws: string): boolean {
  const h = inner.data.record("lock", ws);
  const entries = isObject(h) && Array.isArray(h.entries) ? (h.entries as Entry[]) : [];
  const head = isObject(h) ? str(get(h.head, "hash")) : null;
  if (entries.length === 0 || head === null) return get(workspaceView(inner, ws), "locked") === true;
  if (movedHere(inner, ws)) return inForceOf(inner, ws).said !== "off" || reopenedIn(inner, ws);
  const c = chainChecked(inner, ws, entries, head);
  return c instanceof CoreError || !c.disabled;
}

/// `ws`'s chain held, checked (the same while its head does not move); an error says why it does not check out.
function chainChecked(inner: Inner, ws: string, entries: Entry[], head: string): Checked | CoreError {
  const m = mem(inner);
  const at = `${head}/${entries.length}`;
  const had = m.checked.get(ws);
  if (had?.at === at) return had.lock;
  let lock: Checked | CoreError;
  try {
    lock = timed("vault.lock", () => checkLock(entries, nowS(inner)));
  } catch (e) {
    lock = asCoreError(e);
  }
  m.checked.set(ws, { at, lock });
  return lock;
}

/// Whether `ws` keeps the plain library: never now. A vault is encrypted and kept by its person's own devices whether the
/// workspace is in safe mode or not (「一律走个人加密密钥库」): what a station still keeps of a plain library from before
/// is only read to be moved into one's vault and deleted there (`migrate`: `openPlain`, `deletePlain`), never written,
/// approved from or shown as a vault of its own.
const plainMode = (_inner: Inner, _ws: string): boolean => false;

const isWorkspaceAdmin = (lock: Checked, sub: string): boolean => {
  const r = lock.members.get(sub);
  return r === "owner" || r === "admin";
};

const canManage = (lock: Checked, v: Vault, sub: string): boolean =>
  v.scope === "workspace"
    ? v.members.includes(sub) && isWorkspaceAdmin(lock, sub)
    : v.owner === sub;

/// Authoritative cloud workspace member subs from `view(inner, ws).members`, or null when the view has none loaded.
function cloudMemberSubs(inner: Inner, ws: string): Set<string> | null {
  const subs = new Set<string>();
  for (const m of arr(get(view(inner, ws), "members"))) {
    const mSub = str(get(m, "sub"));
    if (mSub !== null && mSub !== "") subs.add(mSub);
  }
  return subs.size > 0 ? subs : null;
}

/// Member subs referenced by active (non-deleted) vaults already held in `ws`, kept so existing vaults still verify.
function activeVaultSubs(h: Held): Set<string> {
  const subs = new Set<string>();
  for (const v of Object.values(h.vaults)) {
    if (v.deleted) continue;
    if (v.owner !== "") subs.add(v.owner);
    for (const m of v.members) if (m !== "") subs.add(m);
  }
  return subs;
}

/// Teammates' personal chains and workspace member roles for non-safe-mode lock folding: starts from station-synced
/// `memberRoles` and overlays authoritative cloud workspace `members` roles; never includes `sub`'s own chain.
/// When cloud workspace members are loaded, excludes cached chains/roles from other workspaces unless referenced by an
/// active vault already held here.
function personalExtras(inner: Inner, ws: string, sub: string): { memberChains: Record<string, readonly Entry[]>; memberRoles: Record<string, string> } {
  const h = held(inner, ws);
  const cloudSubs = cloudMemberSubs(inner, ws);
  const vaultSubs = cloudSubs === null ? null : activeVaultSubs(h);
  const allowed = (mSub: string) => cloudSubs === null || cloudSubs.has(mSub) || vaultSubs!.has(mSub);
  const memberRoles: Record<string, string> = {};
  for (const [mSub, mRole] of Object.entries(h.memberRoles ?? {})) {
    if (typeof mRole === "string" && mRole !== "" && allowed(mSub)) memberRoles[mSub] = mRole;
  }
  for (const m of arr(get(view(inner, ws), "members"))) {
    const mSub = str(get(m, "sub"));
    const mRole = str(get(m, "role"));
    if (mSub !== null && mSub !== "" && mRole !== null && mRole !== "") memberRoles[mSub] = mRole;
  }
  const memberChains: Record<string, readonly Entry[]> = {};
  for (const [mSub, mChain] of Object.entries(h.memberChains ?? {})) {
    if (mSub !== sub && Array.isArray(mChain) && mChain.length > 0 && allowed(mSub)) memberChains[mSub] = mChain;
  }
  return { memberChains, memberRoles };
}

/// The lock a workspace's vault goes by where it is not in safe mode, as its stations make it (station/src/cloud/
/// vault-lock.ts): the person's own lock, as pinned here, its app devices with the signers its entries said, under a
/// genesis of none (`""`, no chain of the workspace's), plus teammates' personal chains folded and verified locally.
/// The same object while the lock pinned, teammates' chains and member roles do not move. Their lock begun nowhere
/// yet (`none`): one naming none of their devices, so a secret to keep is shown and 开启 begins it (`Vaults.setup`);
/// this device outside it or replaced: an error, the page offering to be approved there.
type PersonalLockKept = {
  at: string;
  lock: Checked | CoreError;
  sub: string;
  standing: string;
  entries: readonly Entry[];
  vaultRec: unknown;
  wsView: J;
  mySigner: string | null;
};
const personalLocks = new WeakMap<Inner, Map<string, PersonalLockKept>>();

/// Whether the lock a workspace's vault goes by is not read from the device yet at start: the person's own, where it is
/// not in safe mode (`PersonalLock.loaded`). Till then that lock names none of their devices, and what is shown would say
/// 未获此库授权 or 开启 of a vault this device holds the key to: the pages wait for it, the cards are answered as keyed
/// (what is pressed reads the lock).
/// A press is a decision the lock makes: where the workspace is given a Hub (its stations not read of the person's own
/// lock for a stream opening any more), every station of the person's is read of it first, within the wait a call
/// gives them (`asked`), as offline ones are not waited for; elsewhere, what the cloud said and no station was read for
/// yet (`personalKnown` `unverified`) is (`PersonalLock.verifyHint`).
function lockRead(inner: Inner, ws: string): Effect.Effect<void> {
  const verify = Effect.suspend(() => {
    const sub = inner.workspaces.owner(ws);
    if (sub === null || safeMode(inner, ws)) return Effect.void;
    const personal = inner.adb.personal();
    if (inner.stations?.wire?.hubConfigured?.(ws) === true && typeof personal.asked === "function") {
      return Effect.ignore(personal.refresh(sub, undefined, personal.asked()), { log: "Unhandled", message: "personal lock read for a press" });
    }
    if (personalKnown(inner, ws) !== "unverified") return Effect.void;
    return personal.verifyHint(sub);
  });
  if (!lockUnread(inner, ws)) return verify;
  return Effect.andThen(inner.adb.personal().whenLoaded(inner.workspaces.owner(ws)!), verify);
}

function lockUnread(inner: Inner, ws: string): boolean {
  if (safeMode(inner, ws)) return false;
  const sub = inner.workspaces.owner(ws);
  const personal = inner.adb.personal();
  return sub !== null && typeof personal.loaded === "function" && typeof personal.whenLoaded === "function" && !personal.loaded(sub);
}
function personalLockOf(inner: Inner, ws: string): Checked | CoreError {
  const sub = inner.workspaces.owner(ws);
  if (sub === null) return new CoreError("vault_no_account", t("core-misc.vault.notTrusted"));
  const personal = inner.adb.personal();
  if (typeof personal.standing !== "function" || typeof personal.pinnedOf !== "function") return new CoreError("vault_no_account", t("core-misc.vault.notTrusted"));
  const standing = personal.standing(sub);
  if (standing === "outside" || standing === "replaced") return new CoreError("vault_personal_outside", t("core-misc.vault.notTrusted"));
  const entries = personal.pinnedOf(sub);
  const vaultRec = inner.data.record("vault", ws);
  const wsView = view(inner, ws);
  const mySigner = signerShown(inner);
  let of = personalLocks.get(inner);
  if (of === undefined) personalLocks.set(inner, (of = new Map()));
  const had = of.get(ws);
  if (
    had !== undefined
    && had.sub === sub
    && had.standing === standing
    && had.entries === entries
    && had.vaultRec === vaultRec
    && had.wsView === wsView
    && had.mySigner === mySigner
  ) {
    return had.lock;
  }
  const last = entries[entries.length - 1];
  const { memberChains, memberRoles } = personalExtras(inner, ws, sub);
  const chainSig = Object.keys(memberChains).sort().map((k) => {
    const ch = memberChains[k]!;
    const tail = ch[ch.length - 1];
    let h = "bad";
    if (isObject(tail)) {
      try {
        h = entryHash(tail as Entry);
      } catch {
        h = "bad";
      }
    }
    return `${k}:${ch.length}:${h}`;
  }).join(",");
  const roleSig = Object.keys(memberRoles).sort().map((k) => `${k}:${memberRoles[k]!}`).join(",");
  const at = `${standing}/${sub}/${entries.length}/${last === undefined ? "" : entryHash(last)}|${chainSig}|${roleSig}|${mySigner ?? ""}`;
  if (had?.at === at) {
    had.sub = sub;
    had.standing = standing;
    had.entries = entries;
    had.vaultRec = vaultRec;
    had.wsView = wsView;
    had.mySigner = mySigner;
    return had.lock;
  }
  const lock = personalChecked(ws, sub, entries, memberChains, memberRoles, mySigner);
  of.set(ws, { at, lock, sub, standing, entries, vaultRec, wsView, mySigner });
  return lock;
}

/// Merges a teammate's personal lock chain `incoming` into `existing` (outside security mode):
/// - Same genesis: applies the exact rules fork choice (`rules.person_chain_js` via `lock-keep.ts` `keep` +
///   `personRules`, one vote per device with `device.remove` semantics) so a revoked device's longer fork can NEVER
///   override the removal branch.
/// - Different genesis: first checks the full undirected connected component of verified per-workspace 24-word
///   recovery succession edges across `[existing, incoming, ...extraChains]` (using `chainPaths` from `GET /vault/boxes`
///   so teammates who skipped an intermediate replacement `A -> B -> C` advance deterministically), then falls back to
///   active vault -> newest valid `BoxCert` -> tail `at` timestamp -> genesis hash.
function mergeMemberChain(
  existing: readonly Entry[] | undefined,
  incoming: readonly Entry[],
  sub: string,
  ws: string,
  vaults: Record<string, Vault>,
  boxes: readonly BoxCert[],
  extraChains: readonly (readonly Entry[])[] = [],
): Entry[] | null {
  if (incoming.length === 0) return null;
  try {
    const incOut = personFoldCached(incoming, sub);
    if ("error" in incOut) return null;
    if (!existing || existing.length === 0) return [...incoming];
    if (equal(existing, incoming) && (extraChains.length === 0 || extraChains.every((ex) => equal(ex, existing)))) {
      return existing as Entry[];
    }
    const curOut = personFoldCached(existing, sub);
    if ("error" in curOut) return [...incoming];
    const curRoot = entryHash(existing[0]!);
    const incRoot = entryHash(incoming[0]!);
    if (curRoot === incRoot) {
      const merged = keep({ entries: [...existing], aside: [] }, incoming, personRules(sub, curRoot));
      return merged.kept.entries;
    }
    // Build the full undirected connected component of verified 24-word recovery succession edges across
    // `[existing, incoming, ...extraChains]` (mirroring `station/src/cloud/vault-lock.ts` `successionResult`).
    const wsTag = recoveryWsTag(sub, ws);
    type Node = {
      root: string;
      chain: Entry[];
      genesisAt: number;
      pub: string | null;
      sucs: { root: string; at: number }[];
    };
    const byGen = new Map<string, Node>();
    const addCandidate = (ch: readonly Entry[], prefolded?: J) => {
      if (ch.length === 0) return;
      try {
        const root = entryHash(ch[0]!);
        const had = byGen.get(root);
        const mergedChain = had !== undefined
          ? keep({ entries: [...had.chain], aside: [] }, ch, personRules(sub, root)).kept.entries
          : [...ch];
        const out = had === undefined && prefolded !== undefined
          ? prefolded
          : (timed("vault.personal", () => rules.person_fold_js(mergedChain, sub, personCrypto)) as J);
        if (!isObject(out) || "error" in out) return;
        const rawPub = isObject(out.recovery_pubs) ? out.recovery_pubs[wsTag] : undefined;
        const pub = typeof rawPub === "string" && rawPub.startsWith("ed25519:") ? rawPub : null;
        const rawSucs = isObject(out.recovery_succeeds) ? out.recovery_succeeds[wsTag] : undefined;
        const sucs = Array.isArray(rawSucs)
          ? (rawSucs as { root?: unknown; at?: unknown }[])
              .filter((s): s is { root: string; at: number } =>
                typeof s?.root === "string" && typeof s?.at === "number")
          : [];
        const genesisAt = typeof mergedChain[0]?.at === "number" ? mergedChain[0]!.at : 0;
        byGen.set(root, { root, chain: mergedChain, genesisAt, pub, sucs });
      } catch {
        // Ignore malformed bridge chain.
      }
    };
    addCandidate(existing, curOut);
    addCandidate(incoming, incOut);
    for (const ex of extraChains) addCandidate(ex);
    const outEdges = new Map<string, { to: string; at: number }[]>();
    const inEdges = new Map<string, string[]>();
    for (const y of byGen.values()) {
      if (y.pub === null || y.sucs.length === 0) continue;
      for (const s of y.sucs) {
        if (s.root === y.root) continue;
        const x = byGen.get(s.root);
        if (x === undefined || x.pub !== y.pub) continue;
        const list = outEdges.get(x.root) ?? [];
        const hadEdge = list.find((e) => e.to === y.root);
        if (hadEdge !== undefined) {
          if (s.at > hadEdge.at) hadEdge.at = s.at;
        } else {
          list.push({ to: y.root, at: s.at });
          outEdges.set(x.root, list);
          const rev = inEdges.get(y.root) ?? [];
          rev.push(x.root);
          inEdges.set(y.root, rev);
        }
      }
    }
    if (outEdges.size > 0) {
      const comp = new Set<string>([curRoot]);
      const queue: string[] = [curRoot];
      for (let i = 0; i < queue.length; i++) {
        const u = queue[i]!;
        for (const e of outEdges.get(u) ?? []) {
          if (!comp.has(e.to)) { comp.add(e.to); queue.push(e.to); }
        }
        for (const prev of inEdges.get(u) ?? []) {
          if (!comp.has(prev)) { comp.add(prev); queue.push(prev); }
        }
      }
      if (comp.has(incRoot)) {
        const depth = new Map<string, number>();
        const maxAt = new Map<string, number>();
        for (const g of comp) { depth.set(g, 0); maxAt.set(g, 0); }
        for (let round = 0; round < comp.size; round++) {
          let changed = false;
          for (const u of comp) {
            const du = depth.get(u) ?? 0;
            for (const e of outEdges.get(u) ?? []) {
              if (!comp.has(e.to)) continue;
              const cand = Math.min(du + 1, comp.size);
              if (cand > (depth.get(e.to) ?? 0)) { depth.set(e.to, cand); changed = true; }
              if (e.at > (maxAt.get(e.to) ?? 0)) maxAt.set(e.to, e.at);
            }
          }
          if (!changed) break;
        }
        const terms = [...comp].filter((g) => !(outEdges.get(g) ?? []).some((e) => comp.has(e.to)));
        const candidates = (terms.length > 0 ? terms : [...comp]).map((g) => byGen.get(g)!);
        candidates.sort((a, b) => {
          const dd = (depth.get(b.root) ?? 0) - (depth.get(a.root) ?? 0);
          if (dd !== 0) return dd;
          const da = (maxAt.get(b.root) ?? 0) - (maxAt.get(a.root) ?? 0);
          if (da !== 0) return da;
          if (b.genesisAt !== a.genesisAt) return b.genesisAt - a.genesisAt;
          return a.root < b.root ? -1 : a.root > b.root ? 1 : 0;
        });
        if (candidates[0] !== undefined) return candidates[0].chain;
      }
    }
    const devicesOf = (out: J) => (Array.isArray(out.devices) ? (out.devices as { id: string; sign_key?: string; sign_keys?: string[] }[]) : []);
    const curDevs = devicesOf(curOut);
    const incDevs = devicesOf(incOut);
    const matchesKey = (devs: { sign_key?: string; sign_keys?: string[] }[], key: string | undefined) =>
      typeof key === "string" && devs.some((d) => d.sign_key === key || (Array.isArray(d.sign_keys) && d.sign_keys.includes(key)));
    for (const v of Object.values(vaults)) {
      if (v.owner !== sub || v.deleted) continue;
      const curHit = matchesKey(curDevs, v.sig?.key);
      const incHit = matchesKey(incDevs, v.sig?.key);
      if (curHit !== incHit) return incHit ? [...incoming] : [...existing];
    }
    const lockFor = (devs: { id: string; sign_key?: string; sign_keys?: string[] }[]): Checked => {
      const dMap = new Map<string, LockDevice>();
      const sMap = new Map<string, string[]>();
      for (const d of devs) {
        dMap.set(d.id, { id: d.id, sub, kind: "app" as const, ...(typeof d.sign_key === "string" ? { sign_key: d.sign_key } : {}), own: true });
        sMap.set(d.id, Array.isArray(d.sign_keys) ? d.sign_keys : []);
      }
      return {
        ws, head: "", genesis: "", members: new Map([[sub, "member"]]), devices: dMap, passkeys: new Map(),
        signed: new Set([sub]), signKeys: sMap, origins: [], rp_id: "", disabled: false, cloudKeys: null,
      };
    };
    const curLock = lockFor(curDevs);
    const incLock = lockFor(incDevs);
    const sortedBoxes = [...boxes].sort((a, b) => b.at - a.at);
    for (const cert of sortedBoxes) {
      const curHit = curLock.devices.has(cert.device) && rules.cert_ok_js(curLock, cert, false, rulesCrypto) === null;
      const incHit = incLock.devices.has(cert.device) && rules.cert_ok_js(incLock, cert, false, rulesCrypto) === null;
      if (curHit !== incHit) return incHit ? [...incoming] : [...existing];
    }
    const curAt = typeof existing[existing.length - 1]?.at === "number" ? existing[existing.length - 1]!.at : 0;
    const incAt = typeof incoming[incoming.length - 1]?.at === "number" ? incoming[incoming.length - 1]!.at : 0;
    if (incAt !== curAt) return incAt > curAt ? [...incoming] : [...existing];
    return incRoot > curRoot ? [...incoming] : [...existing];
  } catch {
    return null;
  }
}

/// `sub`'s own lock of `entries` (none: one naming no device) merged with verified teammates' personal chains and
/// workspace roles as a vault's lock of workspace `ws` (`personalLockOf`).
export function personalChecked(
  ws: string,
  sub: string,
  entries: readonly Entry[],
  memberChains?: Record<string, readonly Entry[]>,
  memberRoles?: Record<string, string>,
  mySigner: string | null = null,
  allowRetiredHistorical = false,
): Checked | CoreError {
  const ownRole = memberRoles?.[sub] ?? "owner";
  const members = new Map<string, string>([[sub, ownRole]]);
  if (memberRoles) {
    for (const [mSub, mRole] of Object.entries(memberRoles)) {
      if (mSub !== sub && typeof mRole === "string" && mRole !== "") members.set(mSub, mRole);
    }
  }
  const devices = new Map<string, LockDevice>();
  const signKeys = new Map<string, string[]>();
  const extraDevices: ExtraDevice[] = [];
  const signed = new Set<string>([sub]);
  let head = "";
  if (entries.length > 0) {
    const out = timed("vault.personal", () => rules.person_fold_js(entries, sub, personCrypto)) as J;
    if ("error" in out) return new CoreError("vault_lock_invalid", `the person's own lock does not check out: ${out.error}`);
    head = String(out.head);
    // `allowRetiredHistorical` is strictly for historical pre-replace vault re-anchoring verification (`buildVerifiedRoots`),
    // NEVER for live signing or device admission.
    const ds = out.retired === true && !allowRetiredHistorical ? [] : (out.devices as { id: string; sign_key?: string; sign_keys?: string[] }[]);
    for (const d of ds) {
      const had = devices.get(d.id);
      const prev = signKeys.get(d.id) ?? [];
      const next = Array.isArray(d.sign_keys) ? d.sign_keys : [];
      const signKey =
        typeof d.sign_key === "string" && mySigner !== null && d.sign_key === mySigner
          ? d.sign_key
          : had?.sign_key !== undefined && mySigner !== null && had.sign_key === mySigner
            ? had.sign_key
            : typeof d.sign_key === "string"
              ? d.sign_key
              : had?.sign_key;
      devices.set(d.id, { id: d.id, sub, kind: "app" as const, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
      signKeys.set(d.id, prev.length === 0 ? next : [...new Set([...prev, ...next])]);
    }
  }
  if (memberChains) {
    for (const [mSub, mChain] of Object.entries(memberChains)) {
      if (mSub === sub || !Array.isArray(mChain) || mChain.length === 0) continue;
      try {
        const mout = timed("vault.personal", () => rules.person_fold_js(mChain, mSub, personCrypto)) as J;
        if (!("error" in mout) && mout.retired !== true && Array.isArray(mout.devices)) {
          for (const d of mout.devices as { id: string; sign_key?: string; sign_keys?: string[] }[]) {
            if (typeof d?.id !== "string") continue;
            const nextKeys = Array.isArray(d.sign_keys) ? d.sign_keys : [];
            const had = devices.get(d.id);
            if (had === undefined || had.sub === mSub) {
              const prev = had === undefined ? [] : (signKeys.get(d.id) ?? []);
              const signKey = typeof d.sign_key === "string" ? d.sign_key : had?.sign_key;
              devices.set(d.id, { id: d.id, sub: mSub, kind: "app" as const, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
              signKeys.set(d.id, prev.length === 0 ? nextKeys : [...new Set([...prev, ...nextKeys])]);
            } else {
              const idx = extraDevices.findIndex((e) => e.device.id === d.id && e.device.sub === mSub);
              if (idx >= 0) {
                const prev = extraDevices[idx]!;
                const signKey = typeof d.sign_key === "string" ? d.sign_key : prev.device.sign_key;
                extraDevices[idx] = {
                  device: { id: d.id, sub: mSub, kind: "app" as const, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true },
                  signKeys: prev.signKeys.length === 0 ? nextKeys : [...new Set([...prev.signKeys, ...nextKeys])],
                };
              } else {
                extraDevices.push({
                  device: { id: d.id, sub: mSub, kind: "app" as const, ...(typeof d.sign_key === "string" ? { sign_key: d.sign_key } : {}), own: true },
                  signKeys: nextKeys,
                });
              }
            }
          }
          if (!members.has(mSub)) members.set(mSub, memberRoles?.[mSub] ?? "member");
          signed.add(mSub);
        }
      } catch {
        // Ignore a single malformed teammate chain without affecting other members or this device's lock.
      }
    }
  }
  return {
    ws, head, genesis: "", members, devices,
    ...(extraDevices.length > 0 ? { extraDevices } : {}),
    ownSub: sub,
    passkeys: new Map(), signed, signKeys, origins: [], rp_id: "", disabled: false, cloudKeys: null,
  };
}

/// What this device knows of the person's own lock that `ws`'s vault goes by (`PersonalLock.lockKnown`): `none`, begun
/// nowhere that it heard of; `unverified`, the cloud said it is begun and no station was read for it yet; `known`, one
/// pinned here or heard of their stations, or the workspace in safe mode (its own lock decides), or no account.
/// `unverified` is neither of the others: nothing is begun or set up as if none were, nothing trusted or refused by it;
/// a card is answered as one whose lock is not read yet (its press reads the stations first, `lockRead`).
type PersonalKnown = "none" | "unverified" | "known";
function personalKnown(inner: Inner, ws: string): PersonalKnown {
  if (safeMode(inner, ws)) return "known";
  const sub = inner.workspaces.owner(ws);
  if (sub === null) return "known";
  const personal = inner.adb.personal();
  return typeof personal.lockKnown === "function" ? personal.lockKnown(sub) : personal.standing(sub) === "none" ? "none" : "known";
}

/// Whether `ws`'s vault goes by its person's own lock that this device's person has not begun anywhere yet, by all this
/// device knows (`personalKnown` `none`, never `unverified`): 开启 begins it (`Vaults.setup`), and a secret to keep is
/// turned down with no lock of theirs (`Vaults.deny`).
function personalNone(inner: Inner, ws: string): boolean {
  return personalKnown(inner, ws) === "none";
}

function checkedEntriesFor(lock: Checked, id: string): ExtraDevice[] {
  const out: ExtraDevice[] = [];
  const d = lock.devices.get(id);
  if (d !== undefined) out.push({ device: d, signKeys: lock.signKeys.get(id) ?? [] });
  if (lock.extraDevices !== undefined) {
    for (const row of lock.extraDevices) {
      if (row.device.id === id) out.push(row);
    }
  }
  return out;
}

function allCheckedEntries(lock: Checked): ExtraDevice[] {
  const out: ExtraDevice[] = [];
  for (const [id, device] of lock.devices) out.push({ device, signKeys: lock.signKeys.get(id) ?? [] });
  if (lock.extraDevices !== undefined) {
    for (const row of lock.extraDevices) out.push(row);
  }
  return out;
}

const certOwnersCache = new WeakMap<Checked, WeakMap<BoxCert, [readonly string[] | undefined, readonly string[] | undefined]>>();

/// Every member `sub` whose device entry in `lock` authorizes a valid box certificate `cert`.
function certOwners(lock: Checked, cert: BoxCert, ever = false): string[] {
  let byCert = certOwnersCache.get(lock);
  if (!byCert) certOwnersCache.set(lock, (byCert = new WeakMap()));
  let pair = byCert.get(cert);
  const slot = ever ? 1 : 0;
  const hit = pair?.[slot];
  if (hit !== undefined) return [...hit];
  const out: string[] = [];
  if (rules.cert_ok_js(lock, cert, ever, rulesCrypto) === null) {
    for (const e of checkedEntriesFor(lock, cert.device)) {
      if (e.device.kind !== "app" || !lock.members.has(e.device.sub)) continue;
      if (!ever && !e.device.own) continue;
      if (e.device.sign_key !== cert.sig.key && !(ever && e.signKeys.includes(cert.sig.key))) continue;
      if (!out.includes(e.device.sub)) out.push(e.device.sub);
    }
  }
  if (!pair) byCert.set(cert, (pair = [undefined, undefined]));
  pair[slot] = out;
  return [...out];
}

/// Whether a certificate is of an app device in the lock that is its person's own (lock-check.ts Device `own`: one an
/// admin put in under their name is given no key, by itself or asked), signed by its own key; whose device it is.
function certOwner(lock: Checked, cert: BoxCert): string | null {
  const owners = certOwners(lock, cert, false);
  if (owners.length === 0) return null;
  if (lock.ownSub !== undefined && owners.includes(lock.ownSub)) return lock.ownSub;
  return owners[0]!;
}

/// Verified previous `at` of `device` across `h.boxes`/`h.extraBoxes`, accepting both current and historical signing
/// keys (`ever = true`) so signing-key rotation or clock rollback keeps `BoxCert.at` monotonically increasing while
/// ignoring unverified records.
function verifiedBoxAt(lock: Checked, h: Held, device: string, sub?: string): number {
  let maxAt = -1;
  for (const cached of boxesForDevice(h, device)) {
    if (typeof cached.at !== "number" || !Number.isSafeInteger(cached.at) || cached.at < 0 || cached.at >= Number.MAX_SAFE_INTEGER) continue;
    const ok = sub !== undefined
      ? certOwners(lock, cached, true).includes(sub)
      : rules.cert_ok_js(lock, cached, true, rulesCrypto) === null;
    if (ok && cached.at > maxAt) maxAt = cached.at;
  }
  return maxAt;
}

const legacyBoxAtAs = (ws: string, device: string, sub?: string): string =>
  sub !== undefined && sub !== ""
    ? `vault-box-at-${hex(utf8(ws))}-${hex(utf8(device))}-${hex(utf8(sub))}`
    : `vault-box-at-${hex(utf8(ws))}-${hex(utf8(device))}`;

/// Fixed-length (79-byte) storage key for per-`(ws, device, sub)` `BoxCert.at` watermarks so long `sub` values
/// (e.g. Google/Apple/OIDC subs >= 27 bytes) never exceed POSIX `NAME_MAX = 255` or Windows `MAX_PATH`.
export const lastBoxAtAs = (ws: string, device: string, sub?: string): string => {
  const w = utf8(ws);
  const d = utf8(device);
  const s = sub !== undefined && sub !== "" ? utf8(sub) : null;
  const scope = s !== null
    ? `stillfail-vault-box-at/1:${w.length}:${ws}\n${d.length}:${device}\n${s.length}:${sub}`
    : `stillfail-vault-box-at/1:${w.length}:${ws}\n${d.length}:${device}`;
  return `vault-box-at-h-${hex(sha256(utf8(scope)))}`;
};

/// Whether the host could not read `key` for its file name being too long: then nothing was ever kept under it. Windows
/// says so of a name over 255 characters as `ERROR_INVALID_NAME` (123), in the system's language: only such a key's is
/// taken so (on Linux 123 is `ENOMEDIUM`, a disk that cannot be read).
const isStorageKeyTooLong = (err: unknown, key: string): boolean => {
  const msg = err instanceof Error ? `${err.message} ${err.cause ?? ""}` : String(err);
  return /file name too long|filename or extension is too long|enametoolong|os error (36|63|206)\b/i.test(msg) || (key.length > 255 && /os error 123\b/i.test(msg));
};

const boxAtLock = (inner: Inner, ws: string, device: string, sub?: string): ReturnType<typeof Semaphore.makeUnsafe> => {
  const key = sub !== undefined && sub !== "" ? `${ws}\0${device}\0${sub}` : `${ws}\0${device}`;
  const locks = mem(inner).boxAtLocks;
  let one = locks.get(key);
  if (one === undefined) locks.set(key, (one = Semaphore.makeUnsafe(1)));
  return one;
};

/// Shared serialized, crash-durable per-`(ws, device, sub)` `BoxCert.at` allocator used by both `nextBoxCertAt` and
/// `pairBoxCerts`: acquires `boxAtLock`, reads `lastBoxAtAs(ws, device, sub)` (migrating once from legacy unhashed
/// per-sub and pre-sub-scoped keys when they fit on this filesystem), strictly exceeds `knownPrevAt`, in-memory
/// `lastSignedBoxAt`, and the persisted watermark, fails closed on real storage read/write errors, and persists to
/// `host.storageSet` BEFORE updating RAM or returning `at`.
function allocateBoxCertAt(
  inner: Inner,
  ws: string,
  device: string,
  sub: string | undefined,
  knownPrevAt: number,
): Effect.Effect<number, CoreError> {
  return boxAtLock(inner, ws, device, sub).withPermits(1)(
    Effect.gen(function* () {
      const k = sub !== undefined && sub !== "" ? `${ws}/${device}/${sub}` : `${ws}/${device}`;
      const storageKey = lastBoxAtAs(ws, device, sub);
      let persisted = -1;
      if (!mem(inner).lastSignedBoxAt.has(k)) {
        const readWm = (key: string, legacy: boolean) =>
          Effect.gen(function* () {
            const got = yield* Effect.result(inner.host.storageGet(key));
            if (got._tag === "Failure") {
              if (legacy && isStorageKeyTooLong(got.failure, key)) return -1;
              return yield* Effect.fail(asCoreError(got.failure));
            }
            const raw = got.success;
            if (raw === null) return -1;
            const text = new TextDecoder().decode(raw).trim();
            if (!/^\d+$/.test(text)) return yield* Effect.fail(CoreError.invalid("corrupt box cert watermark"));
            const parsed = Number(text);
            if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed >= Number.MAX_SAFE_INTEGER) {
              return yield* Effect.fail(CoreError.invalid("corrupt box cert watermark"));
            }
            return parsed;
          });
        persisted = yield* readWm(storageKey, false);
        if (persisted < 0) {
          // One-time migration floor from legacy unhashed per-sub and pre-sub-scoped watermark keys.
          persisted = yield* readWm(legacyBoxAtAs(ws, device, sub), true);
          if (persisted < 0 && sub !== undefined && sub !== "") {
            const unscopedHashed = yield* readWm(lastBoxAtAs(ws, device), false);
            const unscopedLegacy = unscopedHashed >= 0 ? -1 : yield* readWm(legacyBoxAtAs(ws, device), true);
            persisted = Math.max(unscopedHashed, unscopedLegacy);
          }
        }
      }
      const prev = Math.max(
        knownPrevAt,
        mem(inner).lastSignedBoxAt.get(k) ?? -1,
        persisted,
      );
      if (prev >= Number.MAX_SAFE_INTEGER - 1) return yield* Effect.fail(CoreError.invalid("box cert watermark overflow"));
      const at = Math.max(nowS(inner), prev + 1);
      if (!Number.isSafeInteger(at) || at >= Number.MAX_SAFE_INTEGER) {
        return yield* Effect.fail(CoreError.invalid("box cert watermark overflow"));
      }
      yield* Effect.mapError(inner.host.storageSet(storageKey, utf8(String(at))), asCoreError);
      mem(inner).lastSignedBoxAt.set(k, at);
      return at;
    }),
  );
}

/// Monotonic, crash-durable per-`(ws, device, sub)` `BoxCert.at` allocator scoped to a checked lock.
function nextBoxCertAt(
  inner: Inner,
  ws: string,
  lock: Checked,
  device: string,
  extraPrevAt = -1,
  sub: string | undefined = lock.ownSub,
): Effect.Effect<number, CoreError> {
  return allocateBoxCertAt(inner, ws, device, sub, Math.max(extraPrevAt, verifiedBoxAt(lock, held(inner, ws), device, sub)));
}

/// All cached standalone `KeyAsk`s for `(vaultId, device)` across primary `h.asks` and signer-isolated `h.extraAsks`.
function asksForVaultDevice(h: Held, vaultId: string, device: string): KeyAsk[] {
  const byKey = new Map<string, KeyAsk>();
  const add = (a: KeyAsk | undefined) => {
    if (a === undefined) return;
    const sk = typeof a.sig?.key === "string" ? a.sig.key : "";
    const cur = byKey.get(sk);
    if (cur === undefined || a.at > cur.at) byKey.set(sk, a);
  };
  const byVault = h.asks;
  if (isObject(byVault) && Object.prototype.hasOwnProperty.call(byVault, vaultId)) {
    const map = byVault[vaultId];
    if (isObject(map) && Object.prototype.hasOwnProperty.call(map, device)) add(map[device]);
  }
  const extraByVault = h.extraAsks;
  if (isObject(extraByVault) && Object.prototype.hasOwnProperty.call(extraByVault, vaultId)) {
    const devMap = extraByVault[vaultId];
    if (isObject(devMap) && Object.prototype.hasOwnProperty.call(devMap, device) && isObject(devMap[device])) {
      for (const a of Object.values(devMap[device]!)) add(a);
    }
  }
  return [...byKey.values()];
}

/// Whether any device's ask for vault `vaultId` is kept (`h.asks` or `h.extraAsks`, verified or not): none, no device
/// asks for it (`asksForVaultDevice` finds none for any device).
function askedFor(h: Held, vaultId: string): boolean {
  const some = (byVault: Record<string, Record<string, unknown>> | undefined) =>
    isObject(byVault) && Object.prototype.hasOwnProperty.call(byVault, vaultId) && isObject(byVault[vaultId]) && Object.keys(byVault[vaultId]!).length > 0;
  return some(h.asks) || some(h.extraAsks);
}

/// Verified previous `at` of `(vaultId, device)` in `h.asks`/`h.extraAsks`, accepting both current and historical signing
/// keys (`ever = true`) so signing-key rotation or clock rollback advances monotonically while ignoring unverified records.
function verifiedAskAt(lock: Checked, h: Held, vaultId: string, device: string, sub?: string): number {
  let maxAt = -1;
  for (const cached of asksForVaultDevice(h, vaultId, device)) {
    if (typeof cached.at !== "number" || !Number.isSafeInteger(cached.at) || cached.at < 0 || cached.at >= Number.MAX_SAFE_INTEGER) continue;
    if (cached.vault !== vaultId || cached.device !== device) continue;
    const ok = sub !== undefined
      ? askOk(lock, cached, true) === null && askOwners(lock, cached, true).includes(sub)
      : askOk(lock, cached, true) === null;
    if (ok && cached.at > maxAt) maxAt = cached.at;
  }
  return maxAt;
}

/// Verified previous `at` of `(vaultId, sub)` in `h.joins`, accepting current and historical signing keys (`ever = true`).
function verifiedJoinAt(lock: Checked, h: Held, vaultId: string, sub: string): number {
  const byVault = h.joins;
  if (!isObject(byVault) || !Object.prototype.hasOwnProperty.call(byVault, vaultId)) return -1;
  const map = byVault[vaultId];
  if (!isObject(map) || !Object.prototype.hasOwnProperty.call(map, sub)) return -1;
  const cached = map[sub];
  if (cached === undefined || typeof cached.at !== "number" || !Number.isSafeInteger(cached.at) || cached.at < 0 || cached.at >= Number.MAX_SAFE_INTEGER) return -1;
  if (cached.vault !== vaultId || cached.sub !== sub) return -1;
  return joinAskOk(lock, cached, true) === null ? cached.at : -1;
}

const MAX_DISCOVERABLE_SHOWN = 4;
const MAX_JOIN_REQUESTS_SHOWN = 32;

function validDiscoverable(ws: string, raw: unknown): raw is DiscoverableVault {
  if (!isObject(raw)) return false;
  const d = raw as Partial<DiscoverableVault>;
  return typeof d.id === "string" && d.id.length > 0 && d.id.length <= 120
    && d.ws === ws
    && d.scope === "workspace"
    && typeof d.name === "string" && d.name.length <= 120
    && typeof d.owner === "string" && d.owner.length > 0 && d.owner.length <= 200
    && typeof d.memberCount === "number" && Number.isSafeInteger(d.memberCount) && d.memberCount >= 0
    && typeof d.seq === "number" && Number.isSafeInteger(d.seq) && d.seq >= 0
    && typeof d.at === "number" && Number.isSafeInteger(d.at) && d.at >= 0;
}

function toDiscoverable(v: Vault): DiscoverableVault {
  return {
    id: v.id,
    ws: v.ws,
    name: v.name,
    scope: "workspace",
    owner: v.owner,
    memberCount: v.members.length,
    seq: v.seq,
    at: v.at,
  };
}

function joinDismissValid(lock: Checked, v: Vault | undefined, d: JoinDismiss): boolean {
  if (v !== undefined) {
    return joinDismissOk(lock, v, d, (s) => isWorkspaceAdmin(lock, s)) === null;
  }
  // For an unjoined applicant who does not hold `v.members`, verify the dismissal is validly signed by a current
  // workspace owner/admin device under `TAG.joinDismiss` for `d.vault`.
  const admins = ownSigners(lock, d?.sig?.key).filter((s) => isWorkspaceAdmin(lock, s.sub));
  if (admins.length === 0) return false;
  return joinDismissOk(lock, { id: d.vault, scope: "workspace", members: admins.map((s) => s.sub) }, d, (s) => isWorkspaceAdmin(lock, s)) === null;
}

function joinDismissFloor(lock: Checked, h: Held, v: Vault | undefined, vaultId: string, applicantSub: string): number {
  let floor = -1;
  const byVault = h.joinDismisses;
  if (isObject(byVault) && Object.prototype.hasOwnProperty.call(byVault, vaultId)) {
    const map = byVault[vaultId];
    if (isObject(map) && Object.prototype.hasOwnProperty.call(map, applicantSub)) {
      const d = map[applicantSub];
      if (d !== undefined && joinDismissValid(lock, v, d) && d.upTo > floor) floor = d.upTo;
    }
  }
  return floor;
}

/// All own app devices of the lock that sign with `key` (no other's signature counts).
function ownSigners(lock: Checked, key: unknown): LockDevice[] {
  if (typeof key !== "string") return [];
  const out: LockDevice[] = [];
  for (const e of allCheckedEntries(lock)) {
    if (e.device.kind === "app" && e.device.own && e.device.sign_key === key && lock.members.has(e.device.sub)) {
      out.push(e.device);
    }
  }
  return out;
}

/// Whether a vault's version is one the stations take (rules/, as station/src/vault/crypto.ts `vaultOk` checks a copy
/// brought from another station): signed by one of its owner's own app devices in the lock, its members in the lock,
/// each of its keys for a member's own device. Found once for each lock and version.
const trust = new WeakMap<Checked, WeakMap<Vault, boolean>>();
function trusted(lock: Checked, v: Vault): boolean {
  let of = trust.get(lock);
  if (!of) trust.set(lock, (of = new WeakMap()));
  let ok = of.get(v);
  if (ok === undefined) of.set(v, (ok = rules.vault_ok_js(lock, null, v, true, rulesCrypto) === null));
  return ok;
}

/// The lock as it stood when it last took vault version `v`: the lock as it is where it takes it, else the longest
/// prefix of the chain held that does (a version keyed for a device or member taken out since), else what was kept
/// (`vaultTook`), else a historical prefix of the person's own lock or pre-move workspace chain, else a view of `lock`
/// when `v` itself is validly signed by a currently-trusted app device of its owner in `lock` and only stale peer key
/// entries fail `cert_ok`. Found once for each chain/lock and version.
const took = new WeakMap<readonly Entry[], Map<string, Checked | null>>();
const currentSigned = new WeakMap<Checked, Map<string, Checked | null>>();
/// How many prefixes of a lock `tookAs` has checked: a count only, that the tests read (what it finds is kept).
export const waitingChecks = { count: 0 };

function prefixTook(inner: Inner, ws: string, v: Vault, entries: readonly Entry[], own: boolean, sub: string | null): Checked | null {
  if (entries.length <= 1) return null;
  let of = took.get(entries);
  if (!of) took.set(entries, (of = new Map()));
  const at = `${v.id}/${v.seq}/${v.sig?.sig}`;
  if (of.has(at)) return of.get(at)!;
  const extras = own && sub !== null ? personalExtras(inner, ws, sub) : null;
  let was: Checked | null = null;
  for (let n = entries.length - 1; n > 0 && was === null; n--) {
    waitingChecks.count++;
    try {
      const prefix = own && sub !== null
        ? personalChecked(ws, sub, entries.slice(0, n), extras!.memberChains, extras!.memberRoles)
        : checkLock(entries.slice(0, n) as Entry[], nowS(inner));
      if (!(prefix instanceof CoreError) && !prefix.disabled && trusted(prefix, v)) was = prefix;
    } catch {
      // (a prefix that does not check out: an earlier one may)
    }
  }
  of.set(at, was);
  return was;
}

/// A vault validly signed by an own app device currently trusted in `lock` whose only invalid parts are stale/removed
/// peer device certs in `v.keys` (for example after a device removal across a moved workspace, safe-mode toggle, or
/// restarted personal lock where `vaultTook` and local prefixes lack the removed device). Re-checked through
/// `rules.vault_ok_js` (verifying every `TAG.box` cert signature and `TAG.vault` signature).
function signedByCurrent(lock: Checked, v: Vault): Checked | null {
  if (v.deleted || v.ws !== lock.ws) return null;
  let of = currentSigned.get(lock);
  if (of === undefined) currentSigned.set(lock, (of = new Map()));
  const at = `${v.id}/${v.seq}/${v.sig?.sig}`;
  if (of.has(at)) return of.get(at)!;
  let was: Checked | null = null;
  const signers = ownSigners(lock, v.sig?.key);
  const isWs = v.scope === "workspace";
  const signerOk = signers.some((signer) => (
    isWs
      ? v.members.includes(signer.sub) && isWorkspaceAdmin(lock, signer.sub)
      : signer.sub === v.owner && lock.members.has(v.owner)
  ));
  if (signerOk) {
    const members = new Map(lock.members);
    const devices = new Map(lock.devices);
    const signKeys = new Map(lock.signKeys);
    const extraDevices: ExtraDevice[] = lock.extraDevices !== undefined
      ? lock.extraDevices.map((e) => ({ device: e.device, signKeys: [...e.signKeys] }))
      : [];
    let ok = true;
    for (const m of v.members) {
      if (!members.has(m)) {
        if (!isWs) { ok = false; break; }
        members.set(m, "member");
      }
    }
    if (ok) {
      for (const k of v.keys) {
        if (certOwners(lock, k.cert, true).some((sub) => v.members.includes(sub))) continue;
        const dev = k?.cert?.device;
        const certKey = k?.cert?.sig?.key;
        if (typeof dev !== "string" || typeof certKey !== "string" || k.cert.ws !== lock.ws) { ok = false; break; }
        const existingPrimary = devices.get(dev);
        const existingExtraIdx = extraDevices.findIndex((e) => e.device.id === dev && e.device.kind === "app" && e.device.own && v.members.includes(e.device.sub));
        if (existingPrimary !== undefined && existingPrimary.kind === "app" && existingPrimary.own && v.members.includes(existingPrimary.sub)) {
          const had = signKeys.get(dev) ?? [];
          if (!had.includes(certKey)) signKeys.set(dev, [...had, certKey]);
        } else if (existingExtraIdx >= 0) {
          const row = extraDevices[existingExtraIdx]!;
          if (!row.signKeys.includes(certKey)) row.signKeys.push(certKey);
        } else if (!isWs) {
          if (existingPrimary === undefined) {
            devices.set(dev, { id: dev, sub: v.owner, kind: "app", sign_key: certKey, own: true });
            signKeys.set(dev, [certKey]);
          } else {
            extraDevices.push({ device: { id: dev, sub: v.owner, kind: "app", sign_key: certKey, own: true }, signKeys: [certKey] });
          }
        } else {
          ok = false;
          break;
        }
      }
    }
    if (ok) {
      const aug: Checked = { ...lock, members, devices, signKeys, ...(extraDevices.length > 0 ? { extraDevices } : {}) };
      if (trusted(aug, v)) was = aug;
    }
  }
  of.set(at, was);
  return was;
}

function tookAs(inner: Inner, ws: string, v: Vault): Checked | null {
  const lock = lockOf(inner, ws);
  if (!(lock instanceof CoreError) && trusted(lock, v)) return lock;
  const sub = inner.workspaces.owner(ws);
  const own = !safeMode(inner, ws) && sub !== null;
  const moved = !own && movedHere(inner, ws);
  if (moved) {
    const kept = keptFor(inner, ws, v);
    if (kept !== null) return kept;
    if (sub !== null && v.scope !== "workspace" && v.owner === sub) {
      const fromOwn = prefixTook(inner, ws, v, inner.adb.personal().pinnedOf(sub), true, sub);
      if (fromOwn !== null) return fromOwn;
    }
    const fromChain = prefixTook(inner, ws, v, lockHeld(inner, ws)?.entries ?? [], false, null);
    if (fromChain !== null) return fromChain;
    return lock instanceof CoreError ? null : signedByCurrent(lock, v);
  }
  const primary = own ? inner.adb.personal().pinnedOf(sub) : (lockHeld(inner, ws)?.entries ?? []);
  const was = prefixTook(inner, ws, v, primary, own, sub);
  if (was !== null) return was;
  const kept = keptFor(inner, ws, v);
  if (kept !== null) return kept;
  if (own) {
    const fromChain = prefixTook(inner, ws, v, lockHeld(inner, ws)?.entries ?? [], false, null);
    if (fromChain !== null) return fromChain;
  } else if (sub !== null && v.scope !== "workspace" && v.owner === sub) {
    const fromOwn = prefixTook(inner, ws, v, inner.adb.personal().pinnedOf(sub), true, sub);
    if (fromOwn !== null) return fromOwn;
  }
  return lock instanceof CoreError ? null : signedByCurrent(lock, v);
}

/// Where a workspace's chain moved, what of the state in force took each vault's version this device found trusted
/// (`keepTook`), by vault, then by epoch: the vault's members in that state with their roles, their app devices as it
/// named them (sign key, own) and the signing keys each had had in it (`signKeys`). That is all `vault_ok_js`,
/// `cert_ok_js` and `item_ok_js` read of a lock for one vault (rules/src/js/js.mbt `lock_view`: its members, devices
/// and signKeys; of those, a version's members, its keys' devices, its signer, its owner's, and an item's signer, a
/// member's device), so the version and its items are taken by it as they were. Kept for the newest version found
/// trusted of the vault's own epoch, and of an earlier epoch while its last version is kept for items left under it
/// (`before`): bounded by the vaults held, each by its members and their devices.
type TookState = { seq: number; sig: string; personRoot?: string; members: [string, string][]; devices: [string, TookDevice][]; signKeys: [string, string[]][]; extraDevices?: { device: TookDevice; signKeys: string[] }[] };
type TookDevice = { id: string; sub: string; kind: "app"; sign_key?: string; own: boolean };
type Took = Record<string, Record<string, TookState>>;
const tookHeld = (inner: Inner, ws: string): Took => {
  const r = inner.data.record("vaultTook", ws);
  return isObject(r) && isObject(r.took) ? (r.took as Took) : {};
};

/// What of `lock` takes vault version `v` (`TookState`).
function sliceOf(lock: Checked, v: Vault, personRoot?: string): TookState {
  const subs = new Set([v.owner, ...v.members].filter((m) => lock.members.has(m)));
  const all = allCheckedEntries(lock)
    .filter((e) => e.device.kind === "app" && subs.has(e.device.sub))
    .sort((a, b) => (a.device.id < b.device.id ? -1 : a.device.id > b.device.id ? 1 : a.device.sub < b.device.sub ? -1 : 1));
  const seenIds = new Set<string>();
  const devices: [string, TookDevice][] = [];
  const signKeys: [string, string[]][] = [];
  const extraDevices: { device: TookDevice; signKeys: string[] }[] = [];
  for (const e of all) {
    const td: TookDevice = { id: e.device.id, sub: e.device.sub, kind: "app", ...(typeof e.device.sign_key === "string" ? { sign_key: e.device.sign_key } : {}), own: e.device.own };
    if (!seenIds.has(e.device.id)) {
      seenIds.add(e.device.id);
      devices.push([e.device.id, td]);
      if (e.signKeys.length > 0) signKeys.push([e.device.id, [...e.signKeys]]);
    } else {
      extraDevices.push({ device: td, signKeys: [...e.signKeys] });
    }
  }
  return {
    seq: v.seq, sig: v.sig?.sig ?? "",
    ...(personRoot !== undefined ? { personRoot } : {}),
    members: [...subs].sort().map((m) => [m, lock.members.get(m)!]),
    devices,
    signKeys,
    ...(extraDevices.length > 0 ? { extraDevices } : {}),
  };
}

/// The lock a kept state is read as: the same object for the same record (`trusted`'s WeakMap rests on it). It names
/// no passkey, settings or stations, and the rules' own object is not kept for it (nothing asks who signs by it).
const keptLocks = new WeakMap<TookState, Checked>();
function keptLock(ws: string, s: TookState): Checked {
  let c = keptLocks.get(s);
  if (c === undefined) {
    c = {
      ws, head: "", genesis: "", members: new Map(s.members), devices: new Map(s.devices),
      ...(Array.isArray(s.extraDevices) && s.extraDevices.length > 0 ? { extraDevices: s.extraDevices } : {}),
      passkeys: new Map(), signed: new Set(), signKeys: new Map(s.signKeys), origins: [], rp_id: "", disabled: false, cloudKeys: null,
    };
    keptLocks.set(s, c);
  }
  return c;
}

/// Where the chain moved, the state that took vault version `v` as this device kept it: only for that very version
/// (its number and signature), never a later one a station gives, and only where it takes it; else none (a device
/// begun anew since kept none, and holds no key of it either).
function keptFor(inner: Inner, ws: string, v: Vault): Checked | null {
  const s = tookHeld(inner, ws)[v.id]?.[String(v.epoch)];
  if (s === undefined || s.seq !== v.seq || s.sig !== (v.sig?.sig ?? "")) return null;
  const c = keptLock(ws, s);
  return trusted(c, v) ? c : null;
}

/// What of the state in force took each vault version held, kept (`TookState`) where the chain moved: as a version is
/// first found trusted (the vaults held changed: `change`) and as the state changes while it still is (`vaultCome`,
/// which runs as it is made anew, whatever made it so); never as a topic is answered. A version the state takes no
/// more keeps what was kept of it; a state that waits (naming nobody) or is off changes nothing kept.
function keepTook(inner: Inner, ws: string): void {
  const lock = lockOf(inner, ws);
  const h = held(inner, ws);
  const was = tookHeld(inner, ws);
  const next: Took = {};
  for (const v of Object.values(h.vaults)) {
    if (v.deleted) continue;
    const keep: Record<string, TookState> = {};
    for (const [e, s] of Object.entries(was[v.id] ?? {})) if (e === String(v.epoch) || h.before?.[v.id]?.[e] !== undefined) keep[e] = s;
    if (!(lock instanceof CoreError) && trusted(lock, v)) {
      const personRoot = !safeMode(inner, ws) && v.scope !== "workspace" ? currentPersonalRoot(inner, ws, v.owner) : null;
      const s = sliceOf(lock, v, personRoot ?? undefined);
      const had = keep[String(v.epoch)];
      keep[String(v.epoch)] = had !== undefined && JSON.stringify(had) === JSON.stringify(s) ? had : s;
    }
    if (Object.keys(keep).length > 0) next[v.id] = keep;
  }
  if (JSON.stringify(next) !== JSON.stringify(was)) inner.data.put("vaultTook", ws, { took: next });
  // Clear latched single-target askFallback once the vault is deleted or this device holds a key for it, so a later
  // key loss in the same process starts fresh without resurfaced fallback UI.
  const m = mem(inner);
  if (m.askFallback.size > 0 && !(lock instanceof CoreError)) {
    const self = me(lock, signerShown(inner));
    const mine = self ? certs(inner, ws, lock).find((c) => c.device === self.device && c.sub === self.sub) : undefined;
    const myBox = self !== null && mine !== undefined && mine.box === boxShown(inner, mine) ? mine.box : null;
    for (const v of Object.values(h.vaults)) {
      const key = `${ws}/${v.id}`;
      if (!m.askFallback.has(key)) continue;
      if (v.deleted || (self !== null && myBox !== null && v.keys.some((k) => k.cert.device === self.device && k.cert.box === myBox))) {
        m.askFallback.delete(key);
      }
    }
  }
}

/// A vault waiting to be keyed anew: the lock as it stood when it last took version `v` (`tookAs`), where the lock as
/// it is takes it no more only for a device or a member taken out since that holds a key of it or is in it, and its
/// owner is a member still; else null. Until its owner's device keys it anew (`rekeyGone`, written on its own
/// station), the devices left read it as that lock took it, and change nothing in it (`vault_waiting`,
/// `waitingError`): the stations take no version of it till then (rules/, a key for a device not in the lock). The
/// owner's decision, 2026-11-10: with the vault's station off (a laptop closed), a device taken out left the vault
/// gone for everyone, its items 「条目不存在」, until that station was back, though the devices left held its key and
/// its items. It gives the device taken out nothing: that device is out of the lock, so reads nothing of any vault
/// here (`Vaults.#ready`, and the views ask for this device in the lock), and reaches no station; what is carried on
/// as the vault is keyed anew is checked against this same lock (`#carryNow`).
export function waitingAs(inner: Inner, ws: string, lock: Checked, v: Vault): Checked | null {
  if (v.deleted || trusted(lock, v)) return null;
  const gone = v.keys.some((k) => !certOwners(lock, k.cert, true).some((sub) => v.members.includes(sub))) || v.members.some((m) => !lock.members.has(m));
  const hasManager = v.scope === "workspace"
    ? v.members.some((m) => lock.members.has(m) && isWorkspaceAdmin(lock, m))
    : lock.members.has(v.owner);
  if (!gone || !hasManager) return null;
  if (!safeMode(inner, ws) && v.scope !== "workspace") {
    const myRoot = currentPersonalRoot(inner, ws, v.owner);
    if (myRoot !== null) {
      const s = tookHeld(inner, ws)[v.id]?.[String(v.epoch)];
      if (s !== undefined && s.seq === v.seq && s.sig === (v.sig?.sig ?? "") && s.personRoot !== undefined && s.personRoot !== myRoot) {
        return null;
      }
      // If neither any prefix of the current personal root nor `v.sig.key` nor any owner cert in `v.keys` belongs to
      // `lock`, `v` is from a retired personal-lock root (needs 24-word re-anchor, never same-root `rekeyGone`).
      const pinned = inner.adb.personal().pinnedOf(v.owner);
      const onCurrentRootPrefix = prefixTook(inner, ws, v, pinned, true, v.owner) !== null;
      const signerInLock = allCheckedEntries(lock).some(
        (e) =>
          e.device.kind === "app"
          && e.device.own
          && e.device.sub === v.owner
          && (e.device.sign_key === v.sig?.key || e.signKeys.includes(v.sig?.key)),
      );
      const anyOwnerKeyInLock = v.keys.some((k) => certOwners(lock, k.cert, true).includes(v.owner));
      if (!onCurrentRootPrefix && !signerInLock && !anyOwnerKeyInLock) return null;
    }
  }
  return tookAs(inner, ws, v);
}

/// The lock vault `v` is read by on this device: the lock as it is, where it takes it; the lock as it stood, where it
/// waits to be keyed anew (`waitingAs`) and this device, in the lock (`self`), holds one of its keys; else null (not
/// there).
function readAs(inner: Inner, ws: string, lock: Checked, v: Vault, self: { device: string } | null): Checked | null {
  if (v.deleted) return null;
  if (trusted(lock, v)) return lock;
  if (self === null || !v.keys.some((k) => k.cert.device === self.device)) return null;
  return waitingAs(inner, ws, lock, v);
}

/// The name of the station vault `v` waits on to be keyed anew (`waitingAs`), the one it lives on: its id's first
/// characters where the workspace names none.
function waitsOn(inner: Inner, ws: string, v: Vault): string {
  const at = hostOf(inner, ws, v.id);
  return str(stationsOf(inner, ws).find((s) => s.id === at)?.name) || at.slice(0, 8);
}

/// Why a change to vault `v`, waiting to be keyed anew, is refused: the station it waits for (`waitsOn`).
function waitingError(inner: Inner, ws: string, v: Vault): CoreError {
  return new CoreError("vault_waiting", t("core-misc.vault.waiting", { name: v.name, station: waitsOn(inner, ws, v) }));
}

/// Which of what a station says the rules take (a vault's version, an item's, a box certificate): what one says is
/// held over what is held only where they take it, or take what is held no more than it. A version a station made up
/// (signed by someone other than its writer, a later number on it) hides none held before it, nor one it gives after
/// (test/vault.test.ts "a station that lies"). No lock checked here: none taken. A vault waiting to be keyed anew
/// (`waitingAs`) is taken as the lock it waits by took it, and its items checked against that lock: else any later
/// version a station made up of it or of an item, taken by none, would be held over it.
type Fits = {
  vault(v: Vault): boolean;
  item(i: Item): boolean;
  cert(c: BoxCert): boolean;
  ask(a: KeyAsk): boolean;
  join(a: JoinAsk): boolean;
  joinDismiss(d: JoinDismiss): boolean;
};
function fitsWith(inner: Inner, ws: string, lock: Checked): Fits {
  return {
    vault: (v) => trusted(lock, v) || waitingAs(inner, ws, lock, v) !== null,
    item: (i) => {
      const v = held(inner, ws).vaults[i.vault];
      const as = v === undefined ? null : trusted(lock, v) ? lock : waitingAs(inner, ws, lock, v);
      return v !== undefined && as !== null && rules.item_ok_js(as, v, null, i, true, rulesCrypto) === null;
    },
    cert: (c) => rules.cert_ok_js(lock, c, false, rulesCrypto) === null,
    ask: (a) => askOk(lock, a) === null,
    join: (a) => joinAskOk(lock, a) === null,
    joinDismiss: (d) => {
      if (!isObject(d) || typeof d.vault !== "string") return false;
      const v = held(inner, ws).vaults[d.vault];
      return joinDismissValid(lock, v, d);
    },
  };
}
function fits(inner: Inner, ws: string): Fits {
  const lock = lockOf(inner, ws);
  if (lock instanceof CoreError) return { vault: () => false, item: () => false, cert: () => false, ask: () => false, join: () => false, joinDismiss: () => false };
  return fitsWith(inner, ws, lock);
}

/// Whether what is said is held over what is: the rules take it and not what is held, or it is the later (`later`) and
/// they take it or what is held no more.
const over = (ok: boolean, okHad: () => boolean, later: boolean) => (ok && !okHad()) || (later && (ok || !okHad()));

/// Why this device is no signer of `ws`'s vaults, where that is not its not being trusted there (`core-misc.vault.notSigner`,
/// which said it of both of these before, 2026-11-14): the workspace's chain moved and its state waits for the root's log
/// or its `open` (it names nobody yet, views/lock.ts `inForceOf`); or the state is in force and this device is on its
/// person's own log with its signer not said there (personal-lock.ts `signerUnsaid`), which the state names it by, so a
/// press says it (`confirm`: the call `lock.confirmSigner`). Null otherwise.
function whyNot(inner: Inner, ws: string): { code: string; text: string; confirm: boolean } | null {
  const force = inForceOf(inner, ws);
  // (told by a station that it is left out of the state in force there, it waits on nothing: not a signer, as the
  // `lock` topic's `waits` says, views/lock.ts)
  if (force.said === "waiting" && leftIn(inner, ws) === null) return { code: "vault_lock_waiting", text: t("core-misc.vault.lockWaiting"), confirm: false };
  const sub = inner.workspaces.owner(ws);
  // (only where its person's own lock lets it in here, as the `lock` topic's `confirmSigner`: a device replaced, or on a
  // lock this workspace is not bound to, has nothing to confirm)
  if (force.said === "on" && onBoundPerson(inner, ws) && sub !== null && inner.adb.personal().signerUnsaid(sub)) return { code: "vault_signer_unsaid", text: t("core-misc.vault.signerUnsaid"), confirm: true };
  // (no safe mode: the vault goes by the person's own lock, which names this device by the signer it says there)
  if (!safeMode(inner, ws) && sub !== null && inner.adb.personal().standing(sub) === "member" && inner.adb.personal().signerUnsaid(sub)) return { code: "vault_signer_unsaid", text: t("core-misc.vault.signerUnsaid"), confirm: true };
  return null;
}

/// This device in the lock: the one whose signing key is this app's, where it is its person's own (one an admin put
/// in under their name signs nothing, so keeps no vault).
function me(lock: Checked, signer: string | null | undefined): { device: string; sub: string } | null {
  if (!signer) return null;
  const matches = ownSigners(lock, signer);
  const d = lock.ownSub !== undefined ? matches.find((x) => x.sub === lock.ownSub) : matches[0];
  return d ? { device: d.id, sub: d.sub } : null;
}

/// Every cached BoxCert across primary `h.boxes` and signer-isolated `h.extraBoxes`, deduplicated per `(device, sig.key)`.
function allBoxes(h: Held): BoxCert[] {
  const bySlot = new Map<string, BoxCert>();
  const add = (c: BoxCert | undefined) => {
    if (c === undefined) return;
    const sk = typeof c.sig?.key === "string" ? c.sig.key : "";
    const slot = `${c.device}\0${sk}`;
    const cur = bySlot.get(slot);
    if (cur === undefined || c.at > cur.at) bySlot.set(slot, c);
  };
  for (const c of Object.values(h.boxes)) add(c);
  if (isObject(h.extraBoxes)) {
    for (const byKey of Object.values(h.extraBoxes)) {
      if (!isObject(byKey)) continue;
      for (const c of Object.values(byKey)) add(c);
    }
  }
  return [...bySlot.values()];
}

/// Every cached BoxCert for `device` across primary `h.boxes` and `h.extraBoxes`, deduplicated per `sig.key`.
function boxesForDevice(h: Held, device: string): BoxCert[] {
  const byKey = new Map<string, BoxCert>();
  const add = (c: BoxCert | undefined) => {
    if (c === undefined) return;
    const sk = typeof c.sig?.key === "string" ? c.sig.key : "";
    const cur = byKey.get(sk);
    if (cur === undefined || c.at > cur.at) byKey.set(sk, c);
  };
  if (Object.prototype.hasOwnProperty.call(h.boxes, device)) add(h.boxes[device]);
  const extras = isObject(h.extraBoxes) && Object.prototype.hasOwnProperty.call(h.extraBoxes, device) ? h.extraBoxes[device] : undefined;
  if (isObject(extras)) {
    for (const c of Object.values(extras)) add(c);
  }
  return [...byKey.values()];
}

/// Latest valid BoxCert for `(device, sub)` under `lock` across `h.boxes` and `h.extraBoxes`.
function boxFor(h: Held, lock: Checked, device: string, sub?: string): BoxCert | undefined {
  let best: BoxCert | undefined;
  for (const c of boxesForDevice(h, device)) {
    const owners = certOwners(lock, c, false);
    if (owners.length === 0) continue;
    if (sub !== undefined && !owners.includes(sub)) continue;
    if (best === undefined || c.at >= best.at) best = c;
  }
  return best;
}

/// The certificates the lock vouches for, latest by (device, signer), each with whose it is (`sub`): those of the
/// members' own devices only. `bare`: the certificate alone, as it was signed (what is sealed to, and what a vault's
/// keys carry: a field more breaks its signature).
type Vouched = BoxCert & { sub: string };
function certs(inner: Inner, ws: string, lock: Checked): Vouched[] {
  const out = allBoxes(held(inner, ws)).flatMap((c) => certOwners(lock, c).map((sub) => ({ ...c, sub })));
  if (lock.ownSub === undefined) return out;
  return [...out.filter((c) => c.sub === lock.ownSub), ...out.filter((c) => c.sub !== lock.ownSub)];
}
function uniqueByDevice(cs: Vouched[]): Vouched[] {
  const seen = new Set<string>();
  const out: Vouched[] = [];
  for (const c of cs) {
    if (seen.has(c.device)) continue;
    seen.add(c.device);
    out.push(c);
  }
  return out;
}
const bare = ({ sub: _s, ...c }: Vouched): BoxCert => c;

/// The box key's public half this app keeps (BOX_PUB), as `install` reads it at the app's start: given so by a core put
/// together without that start (test/real-size-asked.ts).
export function boxKeyKnown(inner: Inner, pub: string | null): void {
  boxIs(inner, pub);
}

/// This app's box key's public half as now read or made (`m.box`), kept beside the device's records too for the next
/// start (`boxShown`).
function boxIs(inner: Inner, pub: string | null): string | null {
  mem(inner).box = pub;
  if (inner.data.record(KEYS_SHOWN, "box") !== pub) inner.data.put(KEYS_SHOWN, "box", pub);
  return pub;
}

export function install(inner: Inner): void {
  handlers.vault = (core, call, _progress, _at, ctx) => run(core, call as Of, ctx);
  hooks.signOutPreReg = clearAccountPreReg;
  hooks.beforeDeleteAccountPreReg = blockAccountPreReg;
  inner.stations.also.push({
    read: (address) => Effect.onExit(readStation(inner, address), (exit) => rekeyOn(inner, address, exit)),
    resumed: (address) => {
      const ws = ofAddress(address);
      return Effect.onExit(
        inner.data.record("vault", ws) !== undefined
          ? Effect.andThen(backfillAsks(inner, address), backfillJoins(inner, address))
          : readStation(inner, address),
        (exit) => rekeyOn(inner, address, exit),
      );
    },
    event: (address, name, data) => heard(inner, address, name, data),
  });
  inner.router.owners.push(owner(inner));
  // What this app keeps (no person asked): its box key's public half.
  inner.runner.fork(
    Effect.gen(function* () {
      const read = yield* Effect.result(inner.host.storageGet(BOX_PUB));
      // (one that could not be read is none this run, not kept as none for the next: `boxShown`)
      if (read._tag === "Failure") mem(inner).box = null;
      else boxIs(inner, read.success ? new TextDecoder().decode(read.success) : null);
      lockSeen(inner).touch("self");
      inner.views?.vaultChanged(null);
      vaultReady(inner);
      inner.startRead("box");
    }),
  );
}

/// A station's stream opened again (read or resumed), whatever its read came to but its link let go of (interrupted:
/// the stream gone again, the core closed): a vault waiting to be keyed anew whose keying anew no station took while it
/// was away (`#rekey` keeps no new key here alone where the workspace has a station) keyed anew now, in a turn of its
/// own. Not on every read: a keying anew refused `vault_conflict` reads its station again, and would go round.
function rekeyOn(inner: Inner, address: string, exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> {
  return Effect.sync(() => {
    if (Exit.hasInterrupts(exit) || !able(inner)) return;
    inner.runner.fork(Effect.ignore(new Vaults(inner, ofAddress(address), null).rekeyGone(), { log: "Unhandled", message: "vaults keyed anew" }));
  });
}

/// Whether a new key of vault `id` may be kept here alone, no station taking it (`#rekey`): only where the workspace's
/// view is read, says it is this workspace's and lists no station, and the vault is held on none here. A view not read,
/// not naming this workspace or not of its shape is no workspace without stations (`memberships.ts` `stationsOf`; Pion `try_list_workspace_stations`):
/// taken as one, two devices would each make a key of their own under the same epoch.
function stationless(inner: Inner, ws: string, id: string): boolean {
  const v = view(inner, ws);
  if (!isObject(v) || !Array.isArray(v.stations) || v.stations.length > 0) return false;
  if (v.id !== ws) return false;
  const h = held(inner, ws);
  return Object.keys(h.on[id] ?? {}).length === 0 && !h.at[id];
}

// ── what the stations hold ──

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null, ctx: SpanContext | null = null, guard?: () => boolean) =>
  inner.stations.requests.call(StationAddr.parse(address), method, path, body, { quiet: true, ctx, ...(guard ? { guard } : {}) });

/// What a station holds of the vault, read again: its vaults (and their items), the box certificates, the requests.
/// One that holds none says why (no lock pinned; a station from before).
/// `opts.force`: bypass the SSE link/reachability gate when a direct RPC to `address` just succeeded or answered
/// (for example `Vaults.setup` after `PUT /vault/boxes`, or conflict/refusal recovery), while background sync callers
/// still skip offline or unlinked stations.
export function readStation(inner: Inner, address: string, opts?: { force?: boolean }): Effect.Effect<void, CoreError> {
  return Effect.asVoid(readStationChecked(inner, address, opts));
}

/// Same as `readStation`, returning `true` iff the station's vault listing (`GET /vault/vaults`, items, boxes) was
/// successfully fetched and merged into local state.
function readStationChecked(inner: Inner, address: string, opts?: { force?: boolean }): Effect.Effect<boolean, CoreError> {
  return Effect.gen(function* () {
    if (!opts?.force && (!inner.stations.link(address) || !inner.stations.reachable(address))) return false;
    const ws = ofAddress(address);
    const station = address.slice(ws.length + 1);
    // The plain library (a station from before keeps none: 404), whether security mode is on or not.
    // Persist immediately so a mid-read failure on `/vault/items` or `/vault/boxes` does not drop `/vault/plain`
    // (matching Pion's `vault_read_station_k`); `change()` short-circuits to 0 writes/flushes when unchanged.
    const plain = yield* Effect.result(ask(inner, address, "GET", "/vault/plain"));
    const plainItems = plain._tag === "Success" ? (arr(get(plain.success, "items")) as PlainRow[]) : null;
    if (plainItems !== null || (plain._tag === "Failure" && plain.failure.status === 404)) {
      change(inner, ws, (h) => {
        for (const [id, row] of Object.entries(h.plain)) if (row.station === station) delete h.plain[id];
        for (const i of plainItems ?? []) if (typeof i?.id === "string") h.plain[i.id] = { ...i, station };
        if (plainItems !== null) {
          if (!h.plainOn.includes(station)) h.plainOn.push(station);
        } else if (h.plainOn.includes(station)) {
          h.plainOn = h.plainOn.filter((s) => s !== station);
        }
        const lasts = SCOPES.find((s) => s === get(plain._tag === "Success" ? plain.success : null, "lasts"));
        const at = get(plain._tag === "Success" ? plain.success : null, "lastsAt");
        if (lasts && typeof at === "number" && (h.plainLasts === undefined || h.plainLasts.at < at)) h.plainLasts = { lasts, at };
      });
    }
    // The requests are the keeper's (a station without one answers 404: none).
    const requests = yield* Effect.orElseSucceed(Effect.map(ask(inner, address, "GET", "/vault/requests"), (r) => arr(get(r, "requests")) as Request[]), () => [] as Request[]);
    // (what it was held to hold as it was asked: a listing says nothing of a vault written there after it was asked)
    const then = held(inner, ws);
    const vaults = yield* Effect.result(ask(inner, address, "GET", "/vault/vaults"));
    let list: Vault[] | null = null;
    let refusedCode: string | null = null;
    let rawDiscoverable: unknown = undefined;
    let all: Item[] = [];
    let boxes: BoxCert[] = [];
    let keyAsks: KeyAsk[] = [];
    let joinsRes: { joins: JoinAsk[]; dismisses: JoinDismiss[]; nextDismissCursor?: { vault: string; sub: string } } | null = null;
    const incomingChains: Record<string, Entry[]> = {};
    const incomingChainPaths: Record<string, Entry[][]> = {};
    const incomingOwnChains: Entry[][] = [];
    const incomingRoles: Record<string, string> = {};
    if (vaults._tag === "Failure") {
      const e = vaults.failure;
      if (e.status !== undefined && e.status >= 400 && e.status < 500) refusedCode = e.code;
    } else {
      list = arr(get(vaults.success, "vaults")) as Vault[];
      rawDiscoverable = get(vaults.success, "discoverable");
      all = arr(get(yield* ask(inner, address, "GET", "/vault/items"), "items")) as Item[];
      const boxesRes = yield* ask(inner, address, "GET", "/vault/boxes");
      boxes = arr(get(boxesRes, "boxes")) as BoxCert[];
      // Older stations without `/vault/asks` or `/vault/joins` answer 404: treat as none.
      keyAsks = yield* Effect.orElseSucceed(Effect.map(ask(inner, address, "GET", "/vault/asks"), (r) => arr(get(r, "asks")) as KeyAsk[]), () => [] as KeyAsk[]);
      joinsRes = yield* readJoinsPages(inner, address);
      const ownerSub = inner.workspaces.owner(ws);
      const rawChains = get(boxesRes, "chains");
      if (isObject(rawChains)) {
        for (const [mSub, mChain] of Object.entries(rawChains as Record<string, unknown>)) {
          if (Array.isArray(mChain) && mChain.length > 0) {
            if (mSub === ownerSub) incomingOwnChains.push(mChain as Entry[]);
            else incomingChains[mSub] = mChain as Entry[];
          }
        }
      }
      const rawOwnChains = get(boxesRes, "ownChains");
      if (Array.isArray(rawOwnChains)) {
        for (const oc of rawOwnChains) {
          if (Array.isArray(oc) && oc.length > 0) incomingOwnChains.push(oc as Entry[]);
        }
      }
      const rawChainPaths = get(boxesRes, "chainPaths");
      if (isObject(rawChainPaths)) {
        for (const [mSub, paths] of Object.entries(rawChainPaths as Record<string, unknown>)) {
          if (!Array.isArray(paths)) continue;
          const valid = paths.filter((p): p is Entry[] => Array.isArray(p) && p.length > 0);
          if (valid.length > 0) incomingChainPaths[mSub] = valid;
        }
      }
      const rawRoles = get(boxesRes, "roles");
      if (isObject(rawRoles)) {
        for (const [mSub, mRole] of Object.entries(rawRoles as Record<string, unknown>)) {
          if (typeof mRole === "string" && mRole !== "") incomingRoles[mSub] = mRole;
        }
      }
    }
    const fetchedUses = new Map<string, Use[]>();
    for (const v of [...(plainItems !== null ? [PLAIN] : []), ...(list ?? []).map((v) => v.id)]) {
      const uses = yield* fetchUses(inner, address, v);
      if (uses !== null) fetchedUses.set(v, uses);
    }
    const fetchedCrossUses = yield* fetchCrossUses(inner, address);
    // Merge refusal, uses, cross-uses, and teammates' personal chains/roles in one batched change before
    // computing `fit`, so their BoxCerts and workspace vaults are verified on the very first station read while
    // avoiding per-endpoint clones and redundant view flushes across multi-station reconnects.
    const cloudSubs = cloudMemberSubs(inner, ws);
    const ownerSubNow = inner.workspaces.owner(ws);
    const hasChainOrRoleUpdate =
      Object.keys(incomingChains).length > 0 || incomingOwnChains.length > 0 || Object.keys(incomingRoles).length > 0 || cloudSubs !== null;
    if (refusedCode !== null || fetchedUses.size > 0 || (fetchedCrossUses !== null && (fetchedCrossUses.length > 0 || held(inner, ws).crossUses?.[station] !== undefined)) || hasChainOrRoleUpdate) {
      change(inner, ws, (h) => {
        if (refusedCode !== null) {
          h.refused[station] = refusedCode;
          h.keeps = h.keeps.filter((s) => s !== station);
        }
        for (const [v, uses] of fetchedUses) h.uses[`${station}/${v}`] = uses;
        // (not read: what was last read of it stays)
        if (fetchedCrossUses !== null && (fetchedCrossUses.length > 0 || h.crossUses?.[station] !== undefined)) {
          h.crossUses = { ...(h.crossUses ?? {}), [station]: fetchedCrossUses };
        }
        if (hasChainOrRoleUpdate) {
          const vaultSubs = cloudSubs === null ? null : activeVaultSubs(h);
          const allowed = (mSub: string) => cloudSubs === null || cloudSubs.has(mSub) || vaultSubs!.has(mSub);
          if (Object.keys(incomingChains).length > 0 || (cloudSubs !== null && h.memberChains !== undefined)) {
            const mergedBoxes = [...allBoxes(h), ...boxes];
            const nextChains: Record<string, Entry[]> = {};
            for (const [mSub, mChain] of Object.entries(h.memberChains ?? {})) {
              if (allowed(mSub)) nextChains[mSub] = mChain;
            }
            for (const [mSub, mChain] of Object.entries(incomingChains)) {
              if (!allowed(mSub)) continue;
              const chosen = mergeMemberChain(nextChains[mSub], mChain, mSub, ws, h.vaults, mergedBoxes, incomingChainPaths[mSub]);
              if (chosen !== null) nextChains[mSub] = chosen;
            }
            const nextPaths: Record<string, Entry[][]> = { ...(h.memberChainPaths ?? {}) };
            const prevMemberChains = h.memberChains ?? {};
            for (const [mSub, prevC] of Object.entries(prevMemberChains)) {
              const curC = nextChains[mSub];
              if (Array.isArray(prevC) && prevC.length > 0 && Array.isArray(curC) && curC.length > 0) {
                try {
                  if (entryHash(prevC[0]!) !== entryHash(curC[0]!)) {
                    const existing = nextPaths[mSub] ?? [];
                    if (!existing.some((p) => p.length > 0 && entryHash(p[0]!) === entryHash(prevC[0]!))) {
                      nextPaths[mSub] = [...existing, [...prevC]];
                    }
                  }
                } catch {
                  // ignore malformed
                }
              }
            }
            h.memberChains = nextChains;
            if (Object.keys(nextPaths).length > 0) h.memberChainPaths = nextPaths;
          }
          if (Object.keys(incomingChainPaths).length > 0) {
            const nextPaths: Record<string, Entry[][]> = { ...(h.memberChainPaths ?? {}) };
            for (const [mSub, paths] of Object.entries(incomingChainPaths)) {
              if (!allowed(mSub)) continue;
              const byRoot = new Map<string, Entry[]>();
              for (const p of [...(nextPaths[mSub] ?? []), ...paths]) {
                if (!Array.isArray(p) || p.length === 0) continue;
                try {
                  const r = entryHash(p[0]!);
                  const prev = byRoot.get(r);
                  if (!prev || p.length > prev.length) byRoot.set(r, p);
                } catch {
                  // ignore malformed
                }
              }
              if (byRoot.size > 0) nextPaths[mSub] = [...byRoot.values()];
            }
            h.memberChainPaths = nextPaths;
          }
          if (ownerSubNow !== null && incomingOwnChains.length > 0) {
            const mergedOwn = mergeOwnStationChains(
              h.ownStationChains,
              incomingOwnChains,
              ownerSubNow,
              ws,
              currentPersonalRoot(inner, ws, ownerSubNow),
              [
                ...Object.values(h.vaults),
                ...(list ?? []),
                ...Object.values(h.reanchorBefore ?? {}).flatMap((m) => Object.values(m)),
                ...Object.values(h.before ?? {}).flatMap((m) => Object.values(m)),
              ],
            );
            if (mergedOwn !== undefined) h.ownStationChains = mergedOwn;
          }
          if (Object.keys(incomingRoles).length > 0 || (cloudSubs !== null && h.memberRoles !== undefined)) {
            const nextRoles: Record<string, string> = {};
            for (const [mSub, mRole] of Object.entries(h.memberRoles ?? {})) {
              if (allowed(mSub)) nextRoles[mSub] = mRole;
            }
            for (const [mSub, mRole] of Object.entries(incomingRoles)) {
              if (allowed(mSub)) nextRoles[mSub] = mRole;
            }
            h.memberRoles = nextRoles;
          }
        }
      });
    }
    // (what it says checked against the lock as held here; its items against their vaults as held once it is read)
    const fit = fits(inner, ws);
    const missing: string[] = [];
    // (a station read anew, its lock maybe caught up or itself updated: a version it refused is tried once more)
    for (const v of list ?? []) mem(inner).refused.delete(vaultSlot(ws, v.id));
    change(inner, ws, (h) => {
      if (list !== null) {
        keeps(h, station);
        const ids = new Set(list.map((v) => v.id));
        // Those it held and holds no more (one held from before copies were kept: where it was): held still here, as
        // its not listing one says nothing of why (a station that lies hides none so); asked for below. Only those it
        // was held to hold as it was asked: a vault made or first copied there meanwhile is not in a listing asked
        // before it (the locks' end to end, 2026-11-15: a vault made on the station as it was being read lost its
        // host here, and the write after it went to station "" and was refused `invalid_params`).
        const heldThen = (id: string) => then.on[id]?.[station] !== undefined || (then.on[id] === undefined && then.at[id] === station);
        for (const id of new Set([...Object.keys(h.on), ...Object.keys(h.at)])) {
          if (!ids.has(id) && heldThen(id) && (h.on[id]?.[station] !== undefined || (h.on[id] === undefined && h.at[id] === station))) {
            unheld(h, id, station);
            if (h.vaults[id] !== undefined) missing.push(id);
          }
        }
        for (const v of list) {
          holds(h, v, station, all.filter((i) => i.vault === v.id), fit);
        }
        mergeDiscoverable(h, ws, station, Array.isArray(rawDiscoverable) ? rawDiscoverable : [], inner.workspaces.owner(ws));
      }
      for (const c of boxes) mergeBox(h, c, fit);
      for (const a of keyAsks) mergeAsk(h, a, fit);
      if (joinsRes !== null) {
        for (const j of joinsRes.joins) mergeJoin(h, j, fit);
        for (const d of joinsRes.dismisses) mergeJoinDismiss(h, d, fit);
      }
      for (const [id, at] of Object.entries(h.asked)) {
        if (at === station) {
          delete h.requests[id];
          delete h.asked[id];
        }
      }
      const settled = mem(inner).settledRequests;
      for (const r of requests) {
        if (r?.status !== "pending" || settled.has(r.id)) continue;
        h.requests[r.id] = r;
        h.asked[r.id] = station;
      }
    });
    // Each item as the latest version any station holds (a copy behind its host's says nothing newer).
    let itemsChanged = false;
    for (const v of list ?? []) {
      // (gone where the version held says so: one a station made up deletes nothing)
      if (held(inner, ws).vaults[v.id]?.deleted) {
        if (inner.data.record("vaultItems", `${ws}/${v.id}`) !== undefined) {
          inner.data.forgetRecord("vaultItems", `${ws}/${v.id}`);
          itemsChanged = true;
        }
        change(inner, ws, (h) => { if (h.asks) delete h.asks[v.id]; if (h.extraAsks) delete h.extraAsks[v.id]; });
      } else if (changeItems(inner, ws, v.id, (held) => {
        for (const i of all) if (i.vault === v.id && newer(i, held[i.id], fit)) held[i.id] = i;
      }, false)) {
        itemsChanged = true;
      }
      settleBefore(inner, ws, v.id);
    }
    if (itemsChanged) changed(inner, ws);
    // Those it lists no more: the latest versions it holds of them, as the versions held here show this person was in
    // them; one taking them out (or deleting it), checked, lets it go here.
    if (missing.length > 0) yield* askLatest(inner, address, missing);
    // This device's certificate brought to a station that lacks it (one added to the workspace, or away, since this
    // device was set up, or set up with no station to take it): what its agents ask to keep is sealed to this device
    // too, and the requests waiting there are sealed again (vault/secrets.ts `boxed`). 2026-11-03: a request a station
    // made without it could be approved on no page of this device (「此申请提出时此设备尚未开启密钥库」). Before the
    // vaults are brought (`spreadAll`): a version keyed to this device is checked there against its certificate.
    if (list !== null) {
      const lock = lockOf(inner, ws);
      const self = lock instanceof CoreError ? null : me(lock, signerOf(inner));
      const mine = self === null ? undefined : boxFor(held(inner, ws), lock as Checked, self.device, self.sub);
      if (self !== null && mine !== undefined && mine.box === mem(inner).box) {
        if (!boxes.some((c) => c.device === self.device && c.sig?.key === mine.sig?.key && c.at >= mine.at)) {
          yield* Effect.ignore(ask(inner, address, "PUT", "/vault/boxes", mine), { log: "Unhandled", message: "vault box brought" });
        }
        yield* backfillAsks(inner, address, keyAsks, opts);
        yield* backfillJoins(inner, address, joinsRes, opts);
      }
    }
    if (list !== null) {
      // Unified confirmation path: if a personal vault whose write receipt was lost earlier is confirmed by
      // `GET /vault/vaults`, flush any pending post-commit recovery `BoxCert` against the authoritative held
      // version (`h.vaults[v.id]`, never a lagging station's older version).
      for (const v of list) {
        if (!v.deleted && v.scope !== "workspace" && typeof v.recoveryPub === "string" && v.recoveryEpoch === v.epoch && fit.vault(v)) {
          inner.runner.fork(new Vaults(inner, ws, null).flushPendingRecovery(v.owner, v.id));
        }
      }
      spreadAll(inner, ws);
    }
    // (members' devices set up meanwhile: given the keys unsealed here)
    if (boxes.length > 0) giveKept(inner, ws);
    // (items left under an earlier key, a keying anew stopped half-way: written again under the vault's where the keys
    // are unsealed here still)
    if (list !== null) carryKept(inner, ws);
    // (this device not set up while the person's vault is on elsewhere: set up by itself)
    autoBox(inner, ws);
    return list !== null;
  });
}

/// Backfill this device's already-accepted explicit `KeyAsk` records to `address` on full read or short-disconnect
/// SSE stream resume, skipping asks `knownAsks` already shows on that station at an equal or newer `at`.
function backfillAsks(inner: Inner, address: string, knownAsks?: KeyAsk[], opts?: { force?: boolean }): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!opts?.force && (!inner.stations.link(address) || !inner.stations.reachable(address))) return;
    const ws = ofAddress(address);
    const lock = lockOf(inner, ws);
    if (lock instanceof CoreError) return;
    const self = me(lock, signerOf(inner));
    if (self === null) return;
    const cur = held(inner, ws);
    const mine = boxFor(cur, lock, self.device, self.sub);
    if (mine === undefined || mine.box !== mem(inner).box || (!cur.asks && !cur.extraAsks)) return;
    const vaultIds = new Set([...Object.keys(cur.asks ?? {}), ...Object.keys(cur.extraAsks ?? {})]);
    for (const vaultId of vaultIds) {
      const v = cur.vaults[vaultId];
      if (!isObject(v) || v.deleted || !Array.isArray(v.keys) || v.keys.some((k) => k.cert.device === self.device && k.cert.box === mine.box)) continue;
      const myAsk = asksForVaultDevice(cur, vaultId, self.device)
        .filter((a) => a.box === mine.box && askOk(lock, a) === null && askOwners(lock, a).includes(self.sub))
        .sort((a, b) => b.at - a.at)[0];
      if (myAsk === undefined) continue;
      if (knownAsks?.some((a) => a.vault === vaultId && a.device === self.device && a.sig?.key === myAsk.sig?.key && a.at >= myAsk.at)) continue;
      yield* Effect.ignore(ask(inner, address, "PUT", "/vault/asks", myAsk), { log: "Unhandled", message: "vault ask brought" });
    }
  });
}

/// Backfill this device's already-accepted explicit `JoinAsk` records and managing admin `JoinDismiss` records to
/// `address` on full read or short-disconnect SSE resume, skipping entries `known` already reports at >= `at`/`upTo`.
function backfillJoins(
  inner: Inner,
  address: string,
  known?: { joins: JoinAsk[]; dismisses: JoinDismiss[] } | null,
  opts?: { force?: boolean },
): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!opts?.force && (!inner.stations.link(address) || !inner.stations.reachable(address))) return;
    const ws = ofAddress(address);
    const lock = lockOf(inner, ws);
    if (lock instanceof CoreError) return;
    const self = me(lock, signerOf(inner));
    if (self === null) return;
    const cur = held(inner, ws);
    const mine = boxFor(cur, lock, self.device, self.sub);
    if (mine === undefined || mine.box !== mem(inner).box) return;
    if (isObject(cur.joins)) {
      for (const [vaultId, bySub] of Object.entries(cur.joins)) {
        if (!isObject(bySub) || !Object.prototype.hasOwnProperty.call(bySub, self.sub)) continue;
        const v = cur.vaults[vaultId];
        if (isObject(v) && (v.deleted || (Array.isArray(v.members) && v.members.includes(self.sub)))) continue;
        const myJoin = bySub[self.sub];
        if (myJoin === undefined || myJoin.device !== self.device || myJoin.box !== mine.box || joinAskOk(lock, myJoin) !== null) continue;
        const floor = joinDismissFloor(lock, cur, v, vaultId, self.sub);
        if (myJoin.state === "pending" && myJoin.at <= floor) continue;
        if (known?.joins.some((j) => j.vault === vaultId && j.sub === self.sub && j.at >= myJoin.at)) continue;
        yield* Effect.ignore(ask(inner, address, "PUT", "/vault/joins", myJoin), { log: "Unhandled", message: "vault join brought" });
      }
    }
    if (isObject(cur.joinDismisses)) {
      for (const [vaultId, bySub] of Object.entries(cur.joinDismisses)) {
        const v = cur.vaults[vaultId];
        if (!isObject(v) || v.deleted || v.scope !== "workspace" || !canManage(lock, v, self.sub) || !isObject(bySub)) continue;
        for (const d of Object.values(bySub)) {
          if (d === undefined || joinDismissValid(lock, v, d) === false) continue;
          if (known?.dismisses.some((k) => k.vault === vaultId && k.sub === d.sub && k.upTo >= d.upTo)) continue;
          yield* Effect.ignore(ask(inner, address, "PUT", "/vault/joins/dismiss", d), { log: "Unhandled", message: "vault join dismiss brought" });
        }
      }
    }
  });
}

const MAX_JOIN_PAGES_PER_SYNC = 8;

/// Shared bounded `/vault/joins` reader for both `readStationChecked` and `readJoins`: always fetches page 1 and
/// resumes any persisted per-station `dismiss` / `cancelled` cursors across syncs (capped at `MAX_JOIN_PAGES_PER_SYNC`
/// extra pages per sync), ensuring >8-page stations keep advancing rather than truncating forever.
function readJoinsPages(
  inner: Inner,
  address: string,
  guard?: () => boolean,
): Effect.Effect<{ joins: JoinAsk[]; dismisses: JoinDismiss[] } | null> {
  return Effect.gen(function* () {
    const first = yield* Effect.orElseSucceed(ask(inner, address, "GET", "/vault/joins", null, null, guard), () => null);
    if (first === null || (guard && !guard())) return null;
    const joins = arr(get(first, "joins")) as JoinAsk[];
    const dismisses = arr(get(first, "dismisses")) as JoinDismiss[];
    const parseDismissCur = (raw: unknown): { vault: string; sub: string } | undefined =>
      isObject(raw) && typeof raw.vault === "string" && typeof raw.sub === "string"
        ? { vault: raw.vault, sub: raw.sub }
        : undefined;
    const parseCancelledCur = (raw: unknown): { vault: string; at: number; sub: string } | undefined =>
      isObject(raw) && typeof raw.vault === "string" && typeof raw.at === "number" && Number.isSafeInteger(raw.at) && typeof raw.sub === "string"
        ? { vault: raw.vault, at: raw.at, sub: raw.sub }
        : undefined;
    const m = mem(inner);
    let dCur = m.dismissCursors.get(address) ?? parseDismissCur(get(first, "nextDismissCursor"));
    let cCur = m.cancelledCursors.get(address) ?? parseCancelledCur(get(first, "nextCancelledCursor"));
    let pages = 0;
    while ((dCur !== undefined || cCur !== undefined) && pages < MAX_JOIN_PAGES_PER_SYNC && (!guard || guard())) {
      const qs: string[] = [];
      if (dCur !== undefined) {
        qs.push(`dismissAfterVault=${encodeURIComponent(dCur.vault)}`, `dismissAfterSub=${encodeURIComponent(dCur.sub)}`);
      }
      if (cCur !== undefined) {
        qs.push(
          `cancelledAfterVault=${encodeURIComponent(cCur.vault)}`,
          `cancelledAfterAt=${cCur.at}`,
          `cancelledAfterSub=${encodeURIComponent(cCur.sub)}`,
        );
      }
      const more = yield* Effect.orElseSucceed(ask(inner, address, "GET", `/vault/joins?${qs.join("&")}`, null, null, guard), () => null);
      if (more === null) break;
      pages++;
      if (dCur !== undefined) {
        dismisses.push(...(arr(get(more, "dismisses")) as JoinDismiss[]));
        dCur = parseDismissCur(get(more, "nextDismissCursor"));
      }
      if (cCur !== undefined) {
        joins.push(...(arr(get(more, "joins")) as JoinAsk[]));
        cCur = parseCancelledCur(get(more, "nextCancelledCursor"));
      }
    }
    if (dCur !== undefined) m.dismissCursors.set(address, dCur);
    else m.dismissCursors.delete(address);
    if (cCur !== undefined) m.cancelledCursors.set(address, cCur);
    else m.cancelledCursors.delete(address);
    return { joins, dismisses };
  });
}

/// Re-read `/vault/joins` from `address` under live auth & current role (triggered by zero-payload `vault-joins-changed`).
/// Outside safe mode, if any returned join or dismissal fails verification against the currently cached personal chains
/// (e.g. an applicant opened their personal lock for the first time), fetches `/vault/boxes` on `address` first to merge
/// teammates' personal chains, roles, and box certificates before verifying and merging joins.
function readJoins(inner: Inner, address: string): Effect.Effect<void> {
  const ws = ofAddress(address);
  return Effect.gen(function* () {
    const cap = inner.store.authGen.workspaceCapability(ws);
    const guard = () => cap.isValid();
    const paged = yield* readJoinsPages(inner, address, guard);
    if (paged === null || !cap.isValid()) return;
    const { joins, dismisses } = paged;
    let fit = fits(inner, ws);
    let refreshedBoxes: BoxCert[] = [];
    if (!safeMode(inner, ws) && (joins.some((j) => !fit.join(j)) || dismisses.some((d) => !fit.joinDismiss(d)))) {
      const boxesRes = yield* Effect.orElseSucceed(ask(inner, address, "GET", "/vault/boxes", null, null, guard), () => null);
      if (boxesRes !== null && cap.isValid()) {
        refreshedBoxes = arr(get(boxesRes, "boxes")) as BoxCert[];
        const ownerSub = inner.workspaces.owner(ws);
        const incomingChains: Record<string, Entry[]> = {};
        const incomingChainPaths: Record<string, Entry[][]> = {};
        const incomingOwnChains: Entry[][] = [];
        const incomingRoles: Record<string, string> = {};
        const rawChains = get(boxesRes, "chains");
        if (isObject(rawChains)) {
          for (const [mSub, mChain] of Object.entries(rawChains as Record<string, unknown>)) {
            if (Array.isArray(mChain) && mChain.length > 0) {
              if (mSub === ownerSub) incomingOwnChains.push(mChain as Entry[]);
              else incomingChains[mSub] = mChain as Entry[];
            }
          }
        }
        const rawOwnChains = get(boxesRes, "ownChains");
        if (Array.isArray(rawOwnChains)) {
          for (const oc of rawOwnChains) {
            if (Array.isArray(oc) && oc.length > 0) incomingOwnChains.push(oc as Entry[]);
          }
        }
        const rawChainPaths = get(boxesRes, "chainPaths");
        if (isObject(rawChainPaths)) {
          for (const [mSub, paths] of Object.entries(rawChainPaths as Record<string, unknown>)) {
            if (!Array.isArray(paths)) continue;
            const valid = paths.filter((p): p is Entry[] => Array.isArray(p) && p.length > 0);
            if (valid.length > 0) incomingChainPaths[mSub] = valid;
          }
        }
        const rawRoles = get(boxesRes, "roles");
        if (isObject(rawRoles)) {
          for (const [mSub, mRole] of Object.entries(rawRoles as Record<string, unknown>)) {
            if (typeof mRole === "string" && mRole !== "") incomingRoles[mSub] = mRole;
          }
        }
        const cloudSubs = cloudMemberSubs(inner, ws);
        if (Object.keys(incomingChains).length > 0 || incomingOwnChains.length > 0 || Object.keys(incomingRoles).length > 0 || cloudSubs !== null) {
          cap.commit(() => {
            change(inner, ws, (h) => {
              const vaultSubs = cloudSubs === null ? null : activeVaultSubs(h);
              const allowed = (mSub: string) => cloudSubs === null || cloudSubs.has(mSub) || vaultSubs!.has(mSub);
              if (Object.keys(incomingChains).length > 0 || (cloudSubs !== null && h.memberChains !== undefined)) {
                const mergedBoxes = [...allBoxes(h), ...refreshedBoxes];
                const nextChains: Record<string, Entry[]> = {};
                for (const [mSub, mChain] of Object.entries(h.memberChains ?? {})) {
                  if (allowed(mSub)) nextChains[mSub] = mChain;
                }
                for (const [mSub, mChain] of Object.entries(incomingChains)) {
                  if (!allowed(mSub)) continue;
                  const chosen = mergeMemberChain(nextChains[mSub], mChain, mSub, ws, h.vaults, mergedBoxes, incomingChainPaths[mSub]);
                  if (chosen !== null) nextChains[mSub] = chosen;
                }
                h.memberChains = nextChains;
              }
              if (ownerSub !== null && incomingOwnChains.length > 0) {
                const mergedOwn = mergeOwnStationChains(
                  h.ownStationChains,
                  incomingOwnChains,
                  ownerSub,
                  ws,
                  currentPersonalRoot(inner, ws, ownerSub),
                  [
                    ...Object.values(h.vaults),
                    ...Object.values(h.reanchorBefore ?? {}).flatMap((m) => Object.values(m)),
                    ...Object.values(h.before ?? {}).flatMap((m) => Object.values(m)),
                  ],
                );
                if (mergedOwn !== undefined) h.ownStationChains = mergedOwn;
              }
              if (Object.keys(incomingRoles).length > 0 || (cloudSubs !== null && h.memberRoles !== undefined)) {
                const nextRoles: Record<string, string> = {};
                for (const [mSub, mRole] of Object.entries(h.memberRoles ?? {})) {
                  if (allowed(mSub)) nextRoles[mSub] = mRole;
                }
                for (const [mSub, mRole] of Object.entries(incomingRoles)) {
                  if (allowed(mSub)) nextRoles[mSub] = mRole;
                }
                h.memberRoles = nextRoles;
              }
            });
          });
          fit = fits(inner, ws);
        }
      }
    }
    cap.commit(() => {
      change(inner, ws, (h) => {
        for (const c of refreshedBoxes) mergeBox(h, c, fit);
        for (const j of joins) mergeJoin(h, j, fit);
        for (const d of dismisses) mergeJoinDismiss(h, d, fit);
      });
    });
  });
}

function mergeDiscoverable(h: Held, ws: string, station: string, rawList: unknown, sub: string | null): void {
  if (!Array.isArray(rawList)) return;
  const reported = new Map<string, DiscoverableVault>();
  for (const item of rawList) {
    if (!validDiscoverable(ws, item)) continue;
    reported.set(item.id, item);
    if (reported.size >= MAX_DISCOVERABLE_SHOWN) break;
  }
  const cur = (h.discoverable ??= {});
  for (const [id, entry] of Object.entries(cur)) {
    if (!reported.has(id)) {
      const nextFrom = entry.from.filter((s) => s !== station);
      if (nextFrom.length === 0) delete cur[id];
      else entry.from = nextFrom;
    }
  }
  for (const [id, summary] of reported) {
    const heldVault = h.vaults[id];
    if (heldVault !== undefined && (heldVault.deleted || (sub !== null && heldVault.members.includes(sub)))) {
      delete cur[id];
      continue;
    }
    const prev = cur[id];
    if (prev === undefined) {
      cur[id] = { summary, from: [station] };
    } else {
      const newerSummary = summary.seq > prev.summary.seq || (summary.seq === prev.summary.seq && summary.at >= prev.summary.at);
      cur[id] = {
        summary: newerSummary ? summary : prev.summary,
        from: prev.from.includes(station) ? prev.from : [...prev.from, station],
      };
    }
  }
  for (const id of Object.keys(cur)) {
    const heldVault = h.vaults[id];
    if (heldVault !== undefined && (heldVault.deleted || (sub !== null && heldVault.members.includes(sub)))) delete cur[id];
  }
  if (Object.keys(cur).length === 0) delete h.discoverable;
}

function seedDiscoverable(h: Held, v: Vault, station: string): void {
  if (v.scope !== "workspace" || v.deleted) return;
  const summary = toDiscoverable(v);
  const cur = (h.discoverable ??= {});
  const prev = cur[v.id];
  cur[v.id] = prev === undefined
    ? { summary, from: [station] }
    : {
        summary: summary.seq >= prev.summary.seq ? summary : prev.summary,
        from: prev.from.includes(station) ? prev.from : [...prev.from, station],
      };
}

const heldJoinOver = (had: JoinAsk | undefined, a: JoinAsk, fit: Fits) =>
  fit.join(a) && (had === undefined || !fit.join(had) || had.at <= a.at);

function mergeJoin(h: Held, a: JoinAsk, fit: Fits): void {
  if (!isObject(a) || typeof a.vault !== "string" || typeof a.sub !== "string") return;
  const byVault = h.joins?.[a.vault];
  const had = byVault && Object.prototype.hasOwnProperty.call(byVault, a.sub) ? byVault[a.sub] : undefined;
  if (!heldJoinOver(had, a, fit)) return;
  ((h.joins ??= {})[a.vault] ??= {})[a.sub] = a;
}

const heldJoinDismissOver = (had: JoinDismiss | undefined, d: JoinDismiss, fit: Fits) =>
  fit.joinDismiss(d) && (had === undefined || !fit.joinDismiss(had) || had.upTo <= d.upTo);

function mergeJoinDismiss(h: Held, d: JoinDismiss, fit: Fits): void {
  if (!isObject(d) || typeof d.vault !== "string" || typeof d.sub !== "string") return;
  const byVault = h.joinDismisses?.[d.vault];
  const had = byVault && Object.prototype.hasOwnProperty.call(byVault, d.sub) ? byVault[d.sub] : undefined;
  if (!heldJoinDismissOver(had, d, fit)) return;
  ((h.joinDismisses ??= {})[d.vault] ??= {})[d.sub] = d;
}

/// Whether item `i` is kept over `had` (none: it is): the later version, or of one version the one every station keeps
/// (rules/ `item_supersedes_js`).
const newer = (i: Item, had: Item | undefined, fit: Fits) =>
  had === undefined || over(fit.item(i), () => fit.item(had), i.version > had.version || (i.version === had.version && rules.item_supersedes_js(i, had)));

/// Whether box certificate `c` is held over `had` (the later, as `over` says).
const heldOver = (had: BoxCert | undefined, c: BoxCert, fit: Fits) => had === undefined || over(fit.cert(c), () => fit.cert(had), had.at <= c.at);

/// Merge `c` into `h.boxes`/`h.extraBoxes`, isolating certificates signed by different `sig.key`s on the same
/// `device` ID while keeping at most ONE cached certificate per `(device, sig.key)` across both primary and extra
/// slots (evicting any older duplicate from `extraBoxes` when a signer promotes to primary).
function mergeBox(h: Held, c: BoxCert, fit: Fits): void {
  if (!isObject(c) || typeof c.device !== "string") return;
  const primary = Object.prototype.hasOwnProperty.call(h.boxes, c.device) ? h.boxes[c.device] : undefined;
  const cKey = typeof c.sig?.key === "string" ? c.sig.key : "";
  const pKey = typeof primary?.sig?.key === "string" ? primary.sig.key : "";
  const extrasMap = isObject(h.extraBoxes) && Object.prototype.hasOwnProperty.call(h.extraBoxes, c.device) ? h.extraBoxes[c.device] : undefined;
  const extraHad = isObject(extrasMap) && Object.prototype.hasOwnProperty.call(extrasMap, cKey) ? extrasMap[cKey] : undefined;
  const prevForKey = pKey === cKey ? primary : extraHad;
  const bestForKey = heldOver(prevForKey, c, fit) ? c : prevForKey!;
  if (primary === undefined || pKey === cKey || (!fit.cert(primary) && fit.cert(bestForKey))) {
    if (heldOver(primary, bestForKey, fit)) {
      h.boxes[c.device] = bestForKey;
      if (isObject(extrasMap) && Object.prototype.hasOwnProperty.call(extrasMap, cKey)) {
        delete extrasMap[cKey];
        if (Object.keys(extrasMap).length === 0) delete h.extraBoxes![c.device];
      }
    }
    return;
  }
  if (!fit.cert(bestForKey)) return;
  const extras = ((h.extraBoxes ??= {})[c.device] ??= {});
  extras[cKey] = bestForKey;
}

/// Whether standalone key ask `a` is kept over `had`: only verified asks are ever accepted, and a verified ask
/// replaces an invalid cached entry or advances monotonically by `at`.
const heldAskOver = (had: KeyAsk | undefined, a: KeyAsk, fit: Fits) =>
  fit.ask(a) && (had === undefined || !fit.ask(had) || had.at <= a.at);

function mergeAsk(h: Held, a: KeyAsk, fit: Fits): void {
  if (!isObject(a) || typeof a.vault !== "string" || typeof a.device !== "string" || !fit.ask(a)) return;
  const byVault = h.asks?.[a.vault];
  const primary = byVault && Object.prototype.hasOwnProperty.call(byVault, a.device) ? byVault[a.device] : undefined;
  const aKey = typeof a.sig?.key === "string" ? a.sig.key : "";
  const pKey = typeof primary?.sig?.key === "string" ? primary.sig.key : "";
  const extraByVault = h.extraAsks?.[a.vault];
  const extrasMap = isObject(extraByVault) && Object.prototype.hasOwnProperty.call(extraByVault, a.device) ? extraByVault[a.device] : undefined;
  const extraHad = isObject(extrasMap) && Object.prototype.hasOwnProperty.call(extrasMap, aKey) ? extrasMap[aKey] : undefined;
  const prevForKey = pKey === aKey ? primary : extraHad;
  const bestForKey = heldAskOver(prevForKey, a, fit) ? a : prevForKey!;
  if (primary === undefined || pKey === aKey || !fit.ask(primary)) {
    if (heldAskOver(primary, bestForKey, fit)) {
      ((h.asks ??= {})[a.vault] ??= {})[a.device] = bestForKey;
      if (isObject(extrasMap) && Object.prototype.hasOwnProperty.call(extrasMap, aKey)) {
        delete extrasMap[aKey];
        if (Object.keys(extrasMap).length === 0) delete extraByVault![a.device];
      }
    }
    return;
  }
  const extras = (((h.extraAsks ??= {})[a.vault] ??= {})[a.device] ??= {});
  extras[aKey] = bestForKey;
}

/// That `at` (a station's holding) holds item `i` at its version.
function holdsItem(at: Holding, i: Item): void {
  at.items[i.id] = i.version;
  if (typeof i.sig?.sig === "string") (at.sigs ??= {})[i.id] = i.sig.sig;
}

/// `station` keeps vaults: one it refused before (no lock pinned, a station from before) has since been updated or
/// caught up, so it is refused no more and brought what it lacks (`spreadAll`). Whether it was not kept before.
function keeps(h: Held, station: string): boolean {
  delete h.refused[station];
  if (h.keeps.includes(station)) return false;
  h.keeps.push(station);
  return true;
}

/// `station` known to keep vaults (it took a write, or told of one): one not kept before brought what it lacks.
function kept(inner: Inner, ws: string, station: string): void {
  let anew = false;
  change(inner, ws, (h) => void (anew = keeps(h, station)));
  if (anew) spreadAll(inner, ws);
}

/// `station` holds vault `v` (and these items, when said): the version kept of those held anywhere is the one shown.
/// (Holding one, it keeps vaults: `keeps`.)
function holds(h: Held, v: Vault, station: string, items: Item[] | null, fit: Fits): void {
  keeps(h, station);
  const on = (h.on[v.id] ??= {});
  const was = on[station];
  on[station] = { seq: v.seq, items: was?.items ?? {}, sig: v.sig?.sig, ...(was?.sigs ? { sigs: was.sigs } : {}) };
  if (items !== null) {
    on[station] = { seq: v.seq, items: {}, sig: v.sig?.sig };
    for (const i of items) holdsItem(on[station]!, i);
  }
  // Its host the first of the stations holding it by id, the same on every device: what each writes there follows on
  // from the same version (one written to another meanwhile is refused, not a second of its seq).
  h.at[v.id] = Object.keys(on).sort()[0]!;
  take(h, v, fit);
}

/// Where vault `id` is written from this device (`at` as it is written to, `hostOf`): the first of `writeHosts`, of the
/// stations holding it that the workspace has now (its list, and the lock's stations where the lock names any) the
/// first by id of those whose link is up, the same on every device that holds the same; `at` where none of them holds
/// it. A station taken out of the workspace stays in `on` (nothing reads it again to say it holds none), and where its
/// id was the first, every write and keying anew of the vault went to it, a station no longer there: the locks' end to
/// end, 2026-11-15, a station enrolled, given the vault's copy, taken out and stopped, then the owner's write refused
/// `vault_waiting` naming it.
function hostOf(inner: Inner, ws: string, id: string): string {
  return writeHosts(inner, ws, id)[0] ?? "";
}

/// The stations vault `id` may be written on, in the order tried (`#putVault`, `#putItem`): those holding it that the
/// workspace has now (as `hostOf` says), the ones whose link is up first, then those not found down, then the rest,
/// each by id within (so every device whose links agree writes on the same one); `at` alone where none of them holds it.
function writeHosts(inner: Inner, ws: string, id: string): string[] {
  const h = held(inner, ws);
  const listed = new Set(stationsOf(inner, ws).map((s) => s.id));
  const named = stateOf(inner, ws).stations;
  const there = Object.keys(h.on[id] ?? {}).filter((s) => listed.has(s) && (named.size === 0 || named.has(s))).sort();
  if (there.length === 0) return h.at[id] ? [h.at[id]!] : [];
  const tier = (s: string) => inner.stations.online(`${ws}/${s}`) ? 0 : inner.stations.reachable(`${ws}/${s}`) ? 1 : 2;
  const tiers = there.map((s) => [tier(s), s] as const);
  return [0, 1, 2].flatMap((t) => tiers.filter(([at]) => at === t).map(([, s]) => s));
}

/// Vault `v` held over the version held where the rules say so (of one seq, written on two stations at once: the one
/// every station and device keeps); a later one the lock does not take yet kept aside (`later`). One under a new key
/// keeps the version it replaces as the last of its key (`before`): its items may be left under it a while.
function take(h: Held, v: Vault, fit: Fits): void {
  const had = h.vaults[v.id];
  const later = had !== undefined && rules.vault_supersedes_js(v, had);
  if (had === undefined || over(fit.vault(v), () => fit.vault(had), later)) {
    h.vaults[v.id] = v;
    // (a vault deleted keeps no items or asks; once a device's box is keyed in `v.keys`, prune its satisfied ask)
    if (v.deleted) {
      delete h.before?.[v.id];
      delete h.reanchorBefore?.[v.id];
      delete h.unrecoverableReanchor?.[v.id];
      delete h.incompleteReanchor?.[v.id];
      delete h.asks?.[v.id];
      delete h.extraAsks?.[v.id];
      delete h.discoverable?.[v.id];
      delete h.joins?.[v.id];
      delete h.joinDismisses?.[v.id];
    } else {
      if (had !== undefined && v.epoch > had.epoch) {
        const before = (h.before ??= {});
        before[v.id] = { ...before[v.id], [had.epoch]: had };
      }
      const vaultAsksMap = h.asks?.[v.id];
      if (vaultAsksMap !== undefined) {
        for (const k of v.keys) {
          if (Object.prototype.hasOwnProperty.call(vaultAsksMap, k.cert.device) && vaultAsksMap[k.cert.device]?.box === k.cert.box) {
            delete vaultAsksMap[k.cert.device];
          }
        }
        if (Object.keys(vaultAsksMap).length === 0) delete h.asks![v.id];
      }
      const vaultExtraAsks = h.extraAsks?.[v.id];
      if (vaultExtraAsks !== undefined) {
        for (const k of v.keys) {
          const bySigner = Object.prototype.hasOwnProperty.call(vaultExtraAsks, k.cert.device) ? vaultExtraAsks[k.cert.device] : undefined;
          if (bySigner !== undefined) {
            for (const [sk, a] of Object.entries(bySigner)) {
              if (a.box === k.cert.box) delete bySigner[sk];
            }
            if (Object.keys(bySigner).length === 0) delete vaultExtraAsks[k.cert.device];
          }
        }
        if (Object.keys(vaultExtraAsks).length === 0) delete h.extraAsks![v.id];
      }
      const vaultJoinsMap = h.joins?.[v.id];
      if (vaultJoinsMap !== undefined) {
        for (const m of v.members) {
          if (Object.prototype.hasOwnProperty.call(vaultJoinsMap, m)) delete vaultJoinsMap[m];
        }
        if (Object.keys(vaultJoinsMap).length === 0) delete h.joins![v.id];
      }
    }
    if (h.later?.[v.id] !== undefined && !rules.vault_supersedes_js(h.later[v.id], v)) delete h.later[v.id];
  } else {
    if (!v.deleted && had !== undefined && !had.deleted && v.epoch < had.epoch) {
      const before = (h.before ??= {});
      const cur = before[v.id]?.[v.epoch];
      // Never evict an existing usable earlier-epoch envelope with an unverified late arrival (Astra R6 P2 #8).
      if (cur === undefined || (fit.vault(v) && (!fit.vault(cur) || rules.vault_supersedes_js(v, cur)))) {
        before[v.id] = { ...before[v.id], [v.epoch]: v };
      }
    }
    if (later && (h.later?.[v.id] === undefined || rules.vault_supersedes_js(v, h.later[v.id]))) (h.later ??= {})[v.id] = v;
  }
}

/// The versions kept of vault `id`'s earlier keys (`before`) let go where no item held of it sits under them any more.
/// As its items are read whole of a station, never as they are carried on here: an item another device wrote under
/// the earlier key as the vault was keyed anew may be told only after this device wrote the ones it held again, and
/// would then have no version to be carried on by.
function settleBefore(inner: Inner, ws: string, id: string): void {
  const of = held(inner, ws).before?.[id];
  if (of === undefined) return;
  const under = new Set(Object.values(items(inner, ws, id)).filter((i) => !i.deleted).map((i) => String(i.epoch)));
  const gone = Object.keys(of).filter((e) => !under.has(e));
  if (gone.length === 0) return;
  change(inner, ws, (h) => {
    const kept = h.before?.[id];
    if (kept === undefined) return;
    for (const e of gone) delete kept[e];
    if (Object.keys(kept).length === 0) delete h.before![id];
  });
}

/// The versions kept aside (`later`) that the lock as it is now takes, held: their items read again of the station
/// holding them (one heard before its vault was taken here was not held either).
function takeLater(inner: Inner, ws: string): void {
  const fit = fits(inner, ws);
  const now = Object.values(held(inner, ws).later ?? {}).filter((v) => fit.vault(v));
  if (now.length === 0) return;
  change(inner, ws, (h) => {
    for (const v of now) {
      delete h.later![v.id];
      take(h, v, fit);
    }
  });
  const h = held(inner, ws);
  for (const v of now) {
    const station = Object.entries(h.on[v.id] ?? {}).find(([, at]) => at.seq === v.seq)?.[0] ?? h.at[v.id];
    if (station !== undefined) inner.scheduler.enqueue(`${ws}/${station}`, `${ws}/${station} vault/${v.id}`, Priority.background, readItems(inner, `${ws}/${station}`, v.id));
  }
}

/// `station` no longer holds vault `id` (the version held kept, whoever holds it): its host another that does.
function unheld(h: Held, id: string, station: string): void {
  const on = h.on[id];
  if (on !== undefined) delete on[station];
  if (on !== undefined && Object.keys(on).length === 0) delete h.on[id];
  if (h.at[id] === station || h.at[id] === undefined) {
    const left = Object.keys(h.on[id] ?? {}).sort();
    if (left.length > 0) h.at[id] = left[0]!;
    else delete h.at[id];
  }
}

/// Whether the version of vault `id` held here takes this person out of it, or deletes it.
function outOf(inner: Inner, ws: string, id: string): boolean {
  const v = held(inner, ws).vaults[id];
  const sub = inner.workspaces.owner(ws);
  return v !== undefined && (v.deleted === true || sub === null || !v.members.includes(sub));
}

/// Vault `id` let go here where the version held says this person is out of it.
function forgetIfOut(inner: Inner, ws: string, id: string, station: string): void {
  if (!outOf(inner, ws, id)) return;
  change(inner, ws, (h) => letGo(h, id, station));
  inner.data.forgetRecord("vaultItems", `${ws}/${id}`);
}

/// The latest versions `address` holds of vaults `ids`, asked by the versions held here (each naming this person, its
/// owner's: station/src/api/routes/vault.ts `vault/vaults/latest`); taken as any it says, checked; those taking this
/// person out let go. A station from before answers 404: nothing taken, nothing let go.
function askLatest(inner: Inner, address: string, ids: string[]): Effect.Effect<void> {
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  const mine = ids.map((id) => held(inner, ws).vaults[id]).filter((v): v is Vault => v !== undefined);
  return Effect.flatMap(
    Effect.orElseSucceed(Effect.map(ask(inner, address, "POST", "/vault/vaults/latest", { held: mine }), (r) => arr(get(r, "vaults")) as Vault[]), () => [] as Vault[]),
    (latest) => Effect.sync(() => {
      const fit = fits(inner, ws);
      change(inner, ws, (h) => {
        for (const v of latest) if (ids.includes(v.id)) holds(h, v, station, null, fit);
        // (it holds them: the copy of a station that lists one no more for this person; held here no longer as theirs)
        for (const v of latest) unheld(h, v.id, station);
      });
      for (const id of ids) forgetIfOut(inner, ws, id, station);
    }),
  );
}

/// `station` no longer holds vault `id`: gone where no station holds it; its host another that does.
function letGo(h: Held, id: string, station: string): void {
  const on = h.on[id];
  if (on !== undefined) delete on[station];
  if (on === undefined || Object.keys(on).length === 0) {
    delete h.on[id];
    delete h.vaults[id];
    delete h.at[id];
    delete h.before?.[id];
    delete h.asks?.[id];
    delete h.extraAsks?.[id];
    delete h.joins?.[id];
    delete h.joinDismisses?.[id];
    return;
  }
  if (h.at[id] === station || h.at[id] === undefined) h.at[id] = Object.keys(on).sort()[0]!;
}

/// What `station` lacks of what the vaults' latest versions are: the vaults it holds none or an older version of, and
/// the items it holds none or an older version of (of the vaults it will hold). A vault deleted that it never held
/// (made and deleted here while no station took it) it lacks nothing of.
function lacks(h: Pick<Held, "vaults" | "on">, items: (vault: string) => Record<string, Item>, station: string): { id: string; vault: Vault | null; items: Item[] }[] {
  return Object.values(h.vaults).flatMap((v) => {
    const have = h.on[v.id]?.[station];
    // (or the other one of its seq, or of an item's version: brought the one kept)
    const other = (held: string | undefined, sig: unknown) => held !== undefined && typeof sig === "string" && held !== sig;
    const behind = have === undefined ? !v.deleted : have.seq < v.seq || (have.seq === v.seq && other(have.sig, v.sig?.sig));
    const missing = v.deleted ? [] : Object.values(items(v.id)).filter((i) => {
      const at = have?.items[i.id] ?? -1;
      return at < i.version || (at === i.version && other(have?.sigs?.[i.id], i.sig?.sig));
    });
    return behind || missing.length > 0 ? [{ id: v.id, vault: behind ? v : null, items: missing }] : [];
  });
}

/// Every station that keeps vaults brought what it lacks (each in its own lane, once at a time).
function spreadAll(inner: Inner, ws: string): void {
  if (!inner.scheduler) return;
  for (const station of held(inner, ws).keeps) {
    const address = `${ws}/${station}`;
    inner.scheduler.enqueue(address, `${address} vault-spread`, Priority.background, spread(inner, address));
  }
}

/// A station brought the latest version of each vault and item it lacks, as copies (`?copy=1`: a later version than
/// the one it holds, checked as any is). One that will not take it (a station from before, which takes only the next
/// version) is left as it is: its agents see what it holds.
export function spread(inner: Inner, address: string, opts?: { cap?: AuthScopeCapability; vaultId?: string }): Effect.Effect<void> {
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  return Effect.gen(function* () {
    if (!inner.stations.link(address) || !inner.stations.reachable(address)) return;
    const allWanted = lacks(held(inner, ws), (vault) => items(inner, ws, vault), station);
    const wanted = opts?.vaultId !== undefined ? allWanted.filter((w) => w.id === opts.vaultId) : allWanted;
    // Capture every vault's capability synchronously alongside the planned items before the first yield*,
    // so an auth boundary while copying Vault 1 also invalidates Vault 2's planned work.
    const planned = wanted.map((want) => ({
      want,
      cap: opts?.cap ?? inner.store.authGen.vaultCapability(ws, want.id),
    }));
    for (const { want, cap } of planned) {
      if (!cap.isValid()) {
        if (opts?.cap !== undefined) return;
        continue;
      }
      const guard = () => cap.isValid();
      if (want.vault !== null) {
        const said = yield* Effect.result(ask(inner, address, "PUT", "/vault/vaults?copy=1", want.vault, null, guard));
        if (said._tag === "Failure") continue;
        const fit = fits(inner, ws);
        // Same verified receipt gate as `#putVault`: require a verified signed `vault` object in the response
        // (never fall back to `want.vault` on missing/unverified payload).
        const raw = verifiedVaultReceipt(said.success, ws, want.vault.id, fit);
        if (raw === null) continue;
        const committed = cap.commit(() => {
          change(inner, ws, (h) => holds(h, raw, station, null, fit));
          return true;
        }) === true;
        if (committed && raw.scope !== "workspace" && !raw.deleted) {
          // Flush any pending recovery `BoxCert` against the authoritative held version `h.vaults[raw.id]`.
          yield* new Vaults(inner, ws, null).flushPendingRecovery(raw.owner, raw.id);
        }
      }
      for (const i of want.items) {
        if (!cap.isValid()) break;
        const said = yield* Effect.result(ask(inner, address, "PUT", "/vault/items?copy=1", i, null, guard));
        if (said._tag === "Failure") continue;
        const raw = get(said.success, "item") as Item | undefined;
        const kept = raw && raw.ws === ws && raw.vault === want.id && raw.id === i.id ? raw : i;
        cap.commit(() =>
          change(inner, ws, (h) => {
            const at = h.on[want.id]?.[station];
            if (at !== undefined) holdsItem(at, kept);
          }),
        );
      }
    }
  });
}

/// A station's event of the vault: a vault, an item, a box certificate or a request as it is now, a vault gone.
function heard(inner: Inner, address: string, name: string, data: unknown): void {
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  const d = data as J;
  switch (name) {
    case "vault": {
      if (typeof d?.id !== "string") return;
      const known = held(inner, ws).on[d.id]?.[station] !== undefined;
      const ownerSub = inner.workspaces.owner(ws);
      const fit = fits(inner, ws);
      change(inner, ws, (h) => {
        holds(h, d as Vault, station, null, fit);
        const cur = h.vaults[d.id];
        if (cur !== undefined && ownerSub !== null && cur.members.includes(ownerSub) && h.discoverable?.[d.id] !== undefined) {
          delete h.discoverable[d.id];
          if (Object.keys(h.discoverable).length === 0) delete h.discoverable;
        }
      });
      if (held(inner, ws).vaults[d.id]?.deleted) inner.data.forgetRecord("vaultItems", `${ws}/${d.id}`);
      // One this person was just put in (or this station was just brought): its items are read.
      else if (!known) inner.scheduler.enqueue(address, `${address} vault/${d.id}`, Priority.background, readItems(inner, address, d.id));
      const confirmedV = d as Vault;
      if (!confirmedV.deleted && confirmedV.scope !== "workspace" && typeof confirmedV.recoveryPub === "string" && confirmedV.recoveryEpoch === confirmedV.epoch && fit.vault(confirmedV)) {
        inner.runner.fork(new Vaults(inner, ws, null).flushPendingRecovery(confirmedV.owner, confirmedV.id));
      }
      spreadAll(inner, ws);
      autoBox(inner, ws);
      return;
    }
    case "vault-gone":
      if (typeof d?.id !== "string") return;
      // Gone here only by the version taking this person out, checked (`vault`, as the station tells it); else held
      // still, the station holding it no more.
      change(inner, ws, (h) => {
        if (isObject(d.vault) && d.vault.id === d.id) holds(h, d.vault as Vault, station, null, fits(inner, ws));
        unheld(h, d.id, station);
      });
      forgetIfOut(inner, ws, d.id, station);
      if (
        isObject(d.vault)
        && d.vault.id === d.id
        && d.vault.ws === ws
        && d.vault.scope === "workspace"
        && !d.vault.deleted
        && held(inner, ws).vaults[d.id] === undefined
      ) {
        change(inner, ws, (h) => seedDiscoverable(h, d.vault as Vault, station));
      }
      return;
    case "vault-discover": {
      if (typeof d?.vault !== "string") return;
      if (d.deleted === true) {
        change(inner, ws, (h) => {
          delete h.discoverable?.[d.vault];
          delete h.joins?.[d.vault];
          delete h.joinDismisses?.[d.vault];
          if (h.discoverable && Object.keys(h.discoverable).length === 0) delete h.discoverable;
        });
        return;
      }
      const cur = held(inner, ws).vaults[d.vault];
      const ownerSub = inner.workspaces.owner(ws);
      if (cur === undefined || cur.deleted || (ownerSub !== null && !cur.members.includes(ownerSub))) {
        inner.scheduler.enqueue(address, `${address} vault`, Priority.background, readStation(inner, address));
      }
      return;
    }
    case "vault-joins-changed":
      inner.scheduler.enqueue(address, `${address} vault-joins`, Priority.background, readJoins(inner, address));
      return;
    case "vault-item":
      if (typeof d?.vault === "string" && typeof d?.id === "string") {
        const fit = fits(inner, ws);
        changeItems(inner, ws, d.vault, (all) => { if (newer(d as Item, all[d.id], fit)) all[d.id] = d; });
        change(inner, ws, (h) => {
          keeps(h, station);
          const at = h.on[d.vault]?.[station];
          if (at !== undefined) holdsItem(at, d as Item);
        });
        spreadAll(inner, ws);
      }
      return;
    case "vault-box":
      if (typeof d?.device === "string") {
        change(inner, ws, (h) => {
          mergeBox(h, d as BoxCert, fits(inner, ws));
        });
        kept(inner, ws, station);
        // If a station broadcasts an older in-flight `BoxCert` for our device after `recover()` healed the vault,
        // kick `flushPendingRecovery` so any pending newer recovery pubkey immediately supersedes it at `at > d.at`.
        const ownerSub = inner.workspaces.owner(ws);
        if (ownerSub !== null) {
          inner.runner.fork(new Vaults(inner, ws, null).flushPendingRecovery(ownerSub));
        }
        // A member's device set up (or asking again): given the keys unsealed here, no one asked.
        giveKept(inner, ws);
        // (another device of this person's set up: this one too, by itself)
        autoBox(inner, ws);
      }
      return;
    case "vault-ask":
      if (typeof d?.vault === "string" && typeof d?.device === "string") {
        change(inner, ws, (h) => mergeAsk(h, d as KeyAsk, fits(inner, ws)));
      }
      return;
    case "vault-plain":
      if (typeof d?.id === "string") change(inner, ws, (h) => void (h.plain[d.id] = { ...d, station }));
      return;
    case "vault-request":
      if (typeof d?.id !== "string") return;
      // Decided: a use of its item, read again as its station says it (with its chat's title).
      if ((d.status === "granted" || d.status === "denied") && isObject(d.cross)) {
        inner.scheduler.enqueue(address, `${address} vault-cross-uses`, Priority.background, readCrossUses(inner, address));
      } else if ((d.status === "granted" || d.status === "denied") && typeof d.vault === "string" && d.vault !== "") {
        inner.scheduler.enqueue(address, `${address} vault-uses/${d.vault}`, Priority.background, readUses(inner, address, d.vault));
      }
      if (d.status !== "pending") markSettled(inner, d.id);
      change(inner, ws, (h) => {
        if (d.status === "pending") {
          h.requests[d.id] = d;
          h.asked[d.id] = station;
        } else {
          delete h.requests[d.id];
          delete h.asked[d.id];
        }
      });
      return;
  }
}

function fetchUses(inner: Inner, address: string, vault: string): Effect.Effect<Use[] | null> {
  return Effect.orElseSucceed(Effect.map(ask(inner, address, "GET", `/vault/uses?vault=${encodeURIComponent(vault)}`), (r) => arr(get(r, "uses")) as Use[]), () => null);
}

/// A station's cross-workspace uses: none where it is from before them (404), null where it could not be read or its
/// answer is not a list (kept as last read, never taken as none).
function fetchCrossUses(inner: Inner, address: string): Effect.Effect<CrossUse[] | null> {
  return Effect.catch(
    // (an answer not of the shape asked is not none either)
    Effect.map(ask(inner, address, "GET", "/vault/cross-uses"), (r) => (Array.isArray(get(r, "uses")) ? (get(r, "uses") as CrossUse[]) : null)),
    (e: CoreError) => Effect.succeed(e.status === 404 ? ([] as CrossUse[]) : null),
  );
}

/// The uses of a vault's items (or the plain library's) a station keeps; one from before keeps none to say.
function readUses(inner: Inner, address: string, vault: string): Effect.Effect<void> {
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  return Effect.flatMap(
    fetchUses(inner, address, vault),
    (uses) => Effect.sync(() => { if (uses !== null) change(inner, ws, (h) => void (h.uses[`${station}/${vault}`] = uses)); }),
  );
}

/// Cross-workspace personal secret uses recorded on `address`; old stations returning 404 silently yield []. One that
/// could not be read (a 5xx, not reached) leaves what was last read of it as it was.
function readCrossUses(inner: Inner, address: string): Effect.Effect<void> {
  const ws = ofAddress(address);
  const station = address.slice(ws.length + 1);
  return Effect.flatMap(
    fetchCrossUses(inner, address),
    (uses) => Effect.sync(() => {
      if (uses === null) return;
      change(inner, ws, (h) => {
        h.crossUses = { ...(h.crossUses ?? {}), [station]: uses };
      });
    }),
  );
}

function readItems(inner: Inner, address: string, vault: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    const ws = ofAddress(address);
    const station = address.slice(ws.length + 1);
    const all = arr(get(yield* ask(inner, address, "GET", `/vault/items?vault=${encodeURIComponent(vault)}`), "items")) as Item[];
    const fit = fits(inner, ws);
    changeItems(inner, ws, vault, (held) => {
      for (const i of all) if (newer(i, held[i.id], fit)) held[i.id] = i;
    });
    settleBefore(inner, ws, vault);
    change(inner, ws, (h) => {
      const at = h.on[vault]?.[station];
      if (at !== undefined) {
        at.items = {};
        delete at.sigs;
        for (const i of all) holdsItem(at, i);
      }
    });
    spreadAll(inner, ws);
  });
}

// ── what the pages show ──

function owner(inner: Inner): Owner {
  return {
    owns: (t: Topic) => t.topic === "vaults" || t.topic === "vaultItems" || t.topic === "vaultUses",
    // Shown: the workspace's stations read again, what is held showing meanwhile (by the way each is reached, the Hub's
    // too). The person's own lock is read of them as the vault's page shows it (`lockLive`), never by `vaults` alone,
    // which the settings' list shows in every frame of the app.
    start: (t: Topic) => {
      const ws = t.workspace as string;
      for (const s of stationsOf(inner, ws)) {
        const address = `${ws}/${s.id}`;
        inner.scheduler.enqueue(address, `${address} vault`, Priority.shown, readStation(inner, address));
      }
    },
    compute: (t: Topic) => {
      const ws = typeof t.workspace === "string" ? t.workspace : "";
      // (what this core holds of them beside the records: its keys, the lock, the vaults unsealed here)
      const seen = lockSeen(inner);
      seen.read("self");
      seen.read(`lock ${ws}`);
      seen.read(`vault ${ws}`);
      if (t.topic === "vaultUses" || t.topic === "vaultItems") {
        for (const [otherWs] of inner.workspaces.owned()) {
          if (otherWs !== ws) seen.read(`vault ${otherWs}`);
        }
      } else if (t.topic === "vaults") {
        const reqs = Object.values(held(inner, ws).requests);
        const hasBrowse = reqs.some((r) => r.status === "pending" && r.browse !== undefined);
        if (hasBrowse) {
          for (const [otherWs] of inner.workspaces.owned()) {
            if (otherWs !== ws) seen.read(`vault ${otherWs}`);
          }
        } else {
          const crossWorkspaces = new Set<string>();
          for (const r of reqs) {
            if (r.status === "pending" && r.cross !== undefined) crossWorkspaces.add(r.cross.workspace);
          }
          for (const otherWs of crossWorkspaces) seen.read(`vault ${otherWs}`);
        }
      }
      // (no value yet while the lock it goes by is not read from the device: `lockUnread`; nor, with a browse asked,
      // while that of a workspace it would browse is not: it would say there is nothing to browse)
      if (lockUnread(inner, ws)) return undefined;
      if (t.topic === "vaults" && Object.values(held(inner, ws).requests).some((r) => r.status === "pending" && r.browse !== undefined)) {
        for (const [otherWs] of inner.workspaces.owned()) if (otherWs !== ws && lockUnread(inner, otherWs)) return undefined;
      }
      return { ok: t.topic === "vaults" ? vaultsView(inner, ws) : t.topic === "vaultUses" ? usesView(inner, ws, String(t.vault), String(t.item)) : itemsView(inner, ws, String(t.vault)) };
    },
  };
}

const vaultSlot = (ws: string, id: string) => `${ws}/${id}`;
const keyOf = (ws: string, v: Vault) => `${ws}/${v.id}/${v.epoch}`;
const keptKey = (inner: Inner, ws: string, v: Vault): Uint8Array | null => {
  const k = mem(inner).keys.get(keyOf(ws, v));
  if (!k) return null;
  if (k.until <= inner.host.nowMs() || !k.cap.isValid() || k.cap.ws !== ws || k.cap.vaultId !== v.id) return null;
  return k.key;
};
const unlocked = (inner: Inner, ws: string, v: Vault) => keptKey(inner, ws, v) !== null;

/// Whether this host keeps keys as an app does, in the system's secure storage.
const able = (inner: Inner) => inner.host.appKeys === true && typeof inner.host.secureGet === "function" && typeof inner.host.secureSet === "function";

/// How an agent's request a card names (`card.vault`; `save`: one to keep a secret) is answered on this device, from the
/// vault as this core holds it: what a chat's card shows at its foot with the message itself (views.ts),
/// never asking for more. `elsewhere`: approved only in an app that keeps keys (the plain library's anywhere); `setUp`:
/// a secret to keep while this device's vault is not on (开启密钥库 first); `noKey`: this device does not hold a key to
/// this encrypted vault yet; else `approve`, a use given for `lasts` at the longest (the item's, else its vault's; a
/// request not held yet, as one with none said).
export type AskAnswer = {
  answer: "approve" | "setUp" | "elsewhere" | "notHere" | "noKey" | "empty";
  lasts?: Scope;
  saveTargets?: { id: string; name: string; workspace?: boolean }[];
  savePlain?: boolean;
  browseWorkspaces?: number;
  browseItems?: number;
};

export type BrowseCandidateItem = {
  vault: string;
  vaultName: string;
  item: string;
  name: string;
  about?: string;
  kind: string;
  howText: string;
};

export type BrowseCandidateWorkspace = {
  id: string;
  name: string;
  items: BrowseCandidateItem[];
};

export type BrowseCandidates = {
  workspaces: BrowseCandidateWorkspace[];
  unkeyedWorkspaces: number;
  /// Those whose lock is not read from the device yet (`lockUnread`): neither keyed nor not.
  unreadWorkspaces: number;
};

/// Whether an item of a cross-workspace personal vault `v` is readable by `selfA` on this device:
/// supports items under `v.epoch` as well as items still under an earlier epoch held in `hA.before`
/// whose historical vault version passes `tookAs` and carries a key for `(selfA.device, myBox)`.
function crossItemReadable(
  inner: Inner,
  otherWs: string,
  lockA: Checked,
  hA: Held,
  v: Vault,
  selfA: { device: string; sub: string },
  myBox: string | null | undefined,
  i: Item,
): { vault: Vault; lock: Checked } | null {
  if (i.deleted || i.listing === undefined || myBox === null || myBox === undefined) return null;
  if (i.epoch === v.epoch) {
    const asA = readAs(inner, otherWs, lockA, v, selfA);
    if (asA === null || !v.keys.some((k) => k.cert.device === selfA.device && k.cert.box === myBox)) return null;
    return { vault: v, lock: asA };
  }
  if (i.epoch < v.epoch) {
    const b = hA.before?.[v.id]?.[String(i.epoch)];
    if (b === undefined) return null;
    const was = tookAs(inner, otherWs, b);
    if (was === null || !b.keys.some((k) => k.cert.device === selfA.device && k.cert.box === myBox)) return null;
    return { vault: b, lock: was };
  }
  return null;
}

/// Pure local SQLite read of eligible personal secrets across other workspaces owned by the same account.
/// Security boundaries (hard-enforced):
/// - only same-account workspaces (`otherWs !== ws`);
/// - verified source lock `lockA` with `selfA.sub === ownerSub`;
/// - only personal vaults (`scope !== "workspace" && owner === ownerSub && !deleted`, trusted or `waitingAs` via `readAs`);
/// - only vaults whose key this device holds;
/// - only non-deleted items with an agent `listing` under `v.epoch` or a readable `before` epoch.
export function browseCandidates(inner: Inner, ws: string): BrowseCandidates {
  const ownerSub = inner.workspaces?.owner(ws) ?? null;
  const signer = signerShown(inner);
  if (ownerSub === null || signer === null || !able(inner)) return { workspaces: [], unkeyedWorkspaces: 0, unreadWorkspaces: 0 };
  const myBox = mem(inner).box;
  const workspaces: BrowseCandidateWorkspace[] = [];
  let unkeyedWorkspaces = 0;
  let unreadWorkspaces = 0;
  for (const [otherWs, otherOwner] of inner.workspaces.owned()) {
    if (otherWs === ws) continue;
    if (inner.scheduler && !mem(inner).browseRead.has(otherWs)) {
      const ready = stationsOf(inner, otherWs)
        .map((s) => `${otherWs}/${s.id}`)
        .filter((addr) => inner.stations.link(addr) && inner.stations.reachable(addr));
      if (ready.length > 0) {
        mem(inner).browseRead.add(otherWs);
        for (const addr of ready) {
          inner.scheduler.enqueue(addr, `${addr} vault`, Priority.background, readStation(inner, addr));
        }
      }
    }
    const hA = held(inner, otherWs);
    if (lockUnread(inner, otherWs)) {
      unreadWorkspaces++;
      continue;
    }
    const lockA = lockOf(inner, otherWs);
    const selfA = lockA instanceof CoreError ? null : me(lockA, signer);
    if (lockA instanceof CoreError || selfA === null || selfA.sub !== otherOwner) {
      if (Object.values(hA.vaults).some((v) => !v.deleted && v.scope !== "workspace" && v.owner === otherOwner)) {
        unkeyedWorkspaces++;
      }
      continue;
    }
    // (not read yet at start: as an earlier run read it, or as this device's certificate there names it, `boxShown`)
    const box = myBox !== undefined ? myBox : boxShown(inner, certHere(lockA, hA, selfA.device, selfA.sub));
    const wsItems: BrowseCandidateItem[] = [];
    let hasUnkeyed = false;
    for (const v of Object.values(hA.vaults)) {
      if (v.deleted || v.scope === "workspace" || v.owner !== otherOwner) continue;
      const asA = readAs(inner, otherWs, lockA, v, selfA);
      const keyed = asA !== null && box !== null && box !== undefined && v.keys.some((k) => k.cert.device === selfA.device && k.cert.box === box);
      if (!keyed) {
        hasUnkeyed = true;
        continue;
      }
      for (const i of Object.values(items(inner, otherWs, v.id))) {
        if (crossItemReadable(inner, otherWs, lockA, hA, v, selfA, box, i) === null) continue;
        const l = i.listing!;
        wsItems.push({
          vault: v.id,
          vaultName: v.name,
          item: i.id,
          name: l.name,
          ...(l.about ? { about: l.about } : {}),
          kind: l.kind,
          howText: l.modes.map((m) => howText(m, l.hosts)).join("、"),
        });
      }
    }
    if (wsItems.length > 0) {
      wsItems.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.item < b.item ? -1 : a.item > b.item ? 1 : 0));
      workspaces.push({ id: otherWs, name: workspaceName(inner, otherWs), items: wsItems });
    } else if (hasUnkeyed) {
      unkeyedWorkspaces++;
    }
  }
  workspaces.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { workspaces, unkeyedWorkspaces, unreadWorkspaces };
}

/// Whether a secret an agent asks to keep was sealed by its station to the person's devices set up then, this one not
/// among them (set up since, or its certificate not on that station then): approved on one of those, or here once
/// the station has this device's certificate and seals it again (readStation brings it). The card says so instead of
/// failing as 存入 is pressed (2026-11-03, 「此申请提出时此设备尚未开启密钥库」).
const notHere = (r: Request | undefined, device: string | null, box: string | null): boolean =>
  r?.save !== undefined && r.save.typed !== true && Array.isArray(r.sealed) && device !== null && !r.sealed.some((x) => x.device === device && (box === null || x.box === box));

/// This device's box key's public half as what is shown reads it: the one read, or, while this run has not read it yet
/// (`undefined`, `install`), the one an earlier run read (`boxIs`), else the one this device's certificate names. Read
/// as none, every keyed vault and card said 未获此库授权 for as long as that read took after each restart. What seals,
/// opens or checks a key reads it from the host (`ensureBoxKey`, `BOX_PUB`).
const boxShown = (inner: Inner, mine: BoxCert | undefined): string | null | undefined => {
  const box = mem(inner).box;
  if (box !== undefined) return box;
  const kept = inner.data.record(KEYS_SHOWN, "box");
  return kept === null || typeof kept === "string" ? kept : mine?.box;
};

/// This device's box certificate in a workspace, where its lock vouches for it.
const certHere = (lock: Checked, h: Held, device: string, sub?: string): BoxCert | undefined => boxFor(h, lock, device, sub ?? lock.ownSub);

/// Whether an encrypted-vault request lacks a key on this device (cannot be approved, saved, renamed or deleted here):
/// - plain requests never need an encrypted vault key;
/// - save requests mirror `#keepSaved` (taking precedence over `setUp` and `notHere` so an unkeyed device is guided to
///   authorize on the existing personal vault first, then falls back to `notHere` if the station has not re-sealed yet):
///   when the viewer already owns an active trusted personal vault, neither `r.vault` nor any active personal vault is
///   keyed on this device;
/// - use / describe / remove requests: the target vault exists, is not deleted, and is not keyed on this device
///   (including when `self === null`);
/// - when `r` has not synced yet: falls back to whether the viewer's active member vaults (or own personal vaults for
///   `save`) exist here with none keyed.
function vaultNoKey(
  lock: Checked,
  h: Held,
  self: { device: string; sub: string } | null,
  mine: BoxCert | undefined,
  box: string | null | undefined,
  r: Request | undefined,
  save: boolean,
  activeMemberVaults: () => Vault[],
): boolean {
  const keyed = (v: Vault): boolean =>
    self !== null && mine !== undefined && mine.box === box && v.keys.some((k) => k.cert.device === self.device && k.cert.box === mine.box);
  if (r !== undefined) {
    if (r.vault === PLAIN) return false;
    if (r.save !== undefined) {
      const memberVaults = activeMemberVaults();
      const personalVaults = self === null ? [] : memberVaults.filter((v) => v.scope !== "workspace" && v.owner === self.sub);
      if (self === null || personalVaults.length === 0) return false;
      const target = h.vaults[r.vault];
      if (target !== undefined && !target.deleted && target.scope !== "workspace" && trusted(lock, target) && target.members.includes(self.sub) && keyed(target)) return false;
      return !personalVaults.some(keyed);
    }
    const v = h.vaults[r.vault];
    return v !== undefined && !v.deleted && !keyed(v);
  }
  const memberVaults = activeMemberVaults();
  if (!save) return memberVaults.length > 0 && !memberVaults.some(keyed);
  const personalVaults = self === null ? [] : memberVaults.filter((v) => v.scope !== "workspace" && v.owner === self.sub);
  return personalVaults.length > 0 && !personalVaults.some(keyed);
}

const ASK_ANSWER_ELSEWHERE: AskAnswer = Object.freeze({ answer: "elsewhere" });
const ASK_ANSWER_NOKEY_BROWSE: AskAnswer = Object.freeze({ answer: "noKey", browseWorkspaces: 0, browseItems: 0 });
const ASK_ANSWERS_MOST = 256;

export function askAnswers(inner: Inner, ws: string, asks: { request: string; save: boolean; browse?: boolean; crossWs?: string }[]): AskAnswer[] {
  const lock = lockOf(inner, ws);
  const plain = plainMode(inner, ws);
  if (!able(inner) && !plain) return asks.map(() => ASK_ANSWER_ELSEWHERE);
  const hRaw = inner.data.record("vault", ws);
  // (the lock not read from the device yet: answered as keyed here, its press waiting for it, `lockUnread`; one about
  // another workspace's secrets by that one's. Likewise one the cloud said is begun that no station was read for yet,
  // `unverified`: its press reads them, `lockRead`, never 开启 asked of a lock that may be begun elsewhere)
  const known = personalKnown(inner, ws);
  const unread = lockUnread(inner, ws) || known === "unverified";
  const signer = signerShown(inner);
  const m = mem(inner);
  const memBox = m.box;
  const keptBox = memBox !== undefined ? undefined : inner.data.record(KEYS_SHOWN, "box");
  let wsMemo = m.askMemo.get(ws);
  if (
    wsMemo === undefined
    || wsMemo.lock !== lock
    || wsMemo.hRaw !== hRaw
    || wsMemo.known !== known
    || wsMemo.unread !== unread
    || wsMemo.signer !== signer
    || wsMemo.memBox !== memBox
    || wsMemo.keptBox !== keptBox
  ) {
    const h: Held = isObject(hRaw) ? { ...EMPTY, ...(hRaw as Partial<Held>) } : EMPTY;
    const self = lock instanceof CoreError ? null : me(lock, signer);
    wsMemo = {
      lock,
      hRaw,
      h,
      known,
      unread,
      signer,
      memBox,
      keptBox,
      self,
      untrusted: lock instanceof CoreError || (self === null && known === "known"),
      mineLoaded: false,
      mineCert: undefined,
      setUp: undefined,
      activeVaults: undefined,
      saveTargetsLoaded: false,
      saveTargets: undefined,
      answers: new Map(),
      browseMemo: undefined,
    };
    if (m.askMemo.size >= 32 && !m.askMemo.has(ws)) m.askMemo.clear();
    m.askMemo.set(ws, wsMemo);
  }
  const h = wsMemo.h;
  const self = wsMemo.self;
  const untrusted = wsMemo.untrusted;
  const boxForMine = (mine: BoxCert | undefined): string | null | undefined => {
    if (memBox !== undefined) return memBox;
    return keptBox === null || typeof keptBox === "string" ? keptBox : mine?.box;
  };
  // (this device's box certificate the lock vouches for, its key the one kept here: as the `vaults` topic's setUp)
  const mineOf = (): BoxCert | undefined => {
    if (wsMemo!.mineLoaded) return wsMemo!.mineCert;
    wsMemo!.mineLoaded = true;
    if (lock instanceof CoreError || self === null) return undefined;
    return (wsMemo!.mineCert = boxFor(h, lock, self.device, self.sub));
  };
  const isSetUp = (): boolean => {
    if (wsMemo!.setUp !== undefined) return wsMemo!.setUp;
    const mine = mineOf();
    return (wsMemo!.setUp = mine !== undefined && mine.box === boxForMine(mine));
  };
  const activeMemberVaults = (): Vault[] => {
    if (wsMemo!.activeVaults !== undefined) return wsMemo!.activeVaults;
    if (lock instanceof CoreError || self === null) return (wsMemo!.activeVaults = []);
    return (wsMemo!.activeVaults = Object.values(h.vaults).filter((v) => !v.deleted && trusted(lock, v) && v.members.includes(self.sub)));
  };
  const keyedTargets = (): { id: string; name: string; workspace?: boolean }[] | undefined => {
    if (wsMemo!.saveTargetsLoaded) return wsMemo!.saveTargets as { id: string; name: string; workspace?: boolean }[] | undefined;
    wsMemo!.saveTargetsLoaded = true;
    if (plain || lock instanceof CoreError || self === null) return (wsMemo!.saveTargets = undefined);
    const mine = mineOf();
    if (mine === undefined || mine.box !== boxForMine(mine)) return (wsMemo!.saveTargets = undefined);
    const keyed = activeMemberVaults().filter((v) => v.keys.some((k) => k.cert.device === self.device && k.cert.box === mine.box));
    if (keyed.length <= 1) return (wsMemo!.saveTargets = undefined);
    const cmp = (a: Vault, b: Vault) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);
    const personal = keyed.filter((v) => v.scope !== "workspace").sort(cmp);
    const workspace = keyed.filter((v) => v.scope === "workspace").sort(cmp);
    const targets = [...personal, ...workspace].map((v) => Object.freeze({ id: v.id, name: v.name, ...(v.scope === "workspace" ? { workspace: true } : {}) }));
    return (wsMemo!.saveTargets = Object.freeze(targets)) as { id: string; name: string; workspace?: boolean }[];
  };
  const browseAnswerOf = (): AskAnswer => {
    if (!able(inner)) return ASK_ANSWER_ELSEWHERE;
    if (!unread && untrusted) return ASK_ANSWER_NOKEY_BROWSE;
    const ownerSub = inner.workspaces?.owner(ws) ?? null;
    const myBox = m.box;
    const prev = wsMemo!.browseMemo;
    if (prev !== undefined && prev.ownerSub === ownerSub && prev.myBox === myBox && inner.workspaces !== undefined) {
      const owned: [string, string][] = [];
      for (const pair of inner.workspaces.owned()) if (pair[0] !== ws) owned.push(pair);
      let same = owned.length === prev.others.length;
      if (same) {
        for (let i = 0; i < owned.length; i++) {
          const [otherWs, otherOwner] = owned[i]!;
          const p = prev.others[i]!;
          if (otherWs !== p.ws || otherOwner !== p.owner) { same = false; break; }
          if (inner.scheduler && !m.browseRead.has(otherWs)) { same = false; break; }
          const hARaw = inner.data.record("vault", otherWs);
          const otherUnread = lockUnread(inner, otherWs);
          if (hARaw !== p.hRaw || otherUnread !== p.unread) { same = false; break; }
          if (!otherUnread) {
            const lockA = lockOf(inner, otherWs);
            if (
              lockA !== p.lock
              || inner.data.record("vaultTook", otherWs) !== p.tookRaw
              || lockHeld(inner, otherWs) !== p.lockHeldRaw
              || inner.adb?.personal().pinnedOf(otherOwner) !== p.pinned
              || workspaceName(inner, otherWs) !== p.wsName
            ) { same = false; break; }
            if (p.itemsRaws.length > 0 && isObject(hARaw) && isObject((hARaw as Partial<Held>).vaults)) {
              let k = 0;
              for (const v of Object.values((hARaw as Partial<Held>).vaults!)) {
                if (v.deleted || v.scope === "workspace" || v.owner !== otherOwner) continue;
                if (k >= p.itemsRaws.length || inner.data.record("vaultItems", `${otherWs}/${v.id}`) !== p.itemsRaws[k++]) { same = false; break; }
              }
              if (!same || k !== p.itemsRaws.length) { same = false; break; }
            }
          }
        }
      }
      if (same) return prev.answer;
    }
    const cands = browseCandidates(inner, ws);
    const browseWorkspaces = cands.workspaces.length;
    const browseItems = cands.workspaces.reduce((n, w) => n + w.items.length, 0);
    let ans: AskAnswer;
    if (browseItems === 0) {
      // (some not read yet: none said to be had or not)
      if (cands.unreadWorkspaces > 0) ans = Object.freeze({ answer: "approve", browseWorkspaces: 0, browseItems: 0 });
      else ans = Object.freeze(cands.unkeyedWorkspaces > 0
        ? { answer: "noKey", browseWorkspaces: 0, browseItems: 0 }
        : { answer: "empty", browseWorkspaces: 0, browseItems: 0 });
    } else {
      ans = Object.freeze({ answer: "approve", browseWorkspaces, browseItems });
    }
    if (inner.workspaces !== undefined) {
      const others: NonNullable<AskWsMemo["browseMemo"]>["others"] = [];
      for (const [otherWs, otherOwner] of inner.workspaces.owned()) {
        if (otherWs === ws) continue;
        const hARaw = inner.data.record("vault", otherWs);
        const otherUnread = lockUnread(inner, otherWs);
        if (otherUnread) {
          others.push({ ws: otherWs, owner: otherOwner, unread: true, lock: null, hRaw: hARaw, tookRaw: undefined, lockHeldRaw: undefined, pinned: undefined, wsName: "", itemsRaws: [] });
        } else {
          const lockA = lockOf(inner, otherWs);
          const itemsRaws: unknown[] = [];
          if (isObject(hARaw) && isObject((hARaw as Partial<Held>).vaults)) {
            for (const v of Object.values((hARaw as Partial<Held>).vaults!)) {
              if (v.deleted || v.scope === "workspace" || v.owner !== otherOwner) continue;
              itemsRaws.push(inner.data.record("vaultItems", `${otherWs}/${v.id}`));
            }
          }
          others.push({
            ws: otherWs,
            owner: otherOwner,
            unread: false,
            lock: lockA,
            hRaw: hARaw,
            tookRaw: inner.data.record("vaultTook", otherWs),
            lockHeldRaw: lockHeld(inner, otherWs),
            pinned: inner.adb?.personal().pinnedOf(otherOwner),
            wsName: workspaceName(inner, otherWs),
            itemsRaws,
          });
        }
      }
      wsMemo!.browseMemo = { ownerSub, myBox, others, answer: ans };
    }
    return ans;
  };
  let batchBrowse: AskAnswer | undefined;
  return asks.map(({ request, save, browse, crossWs }): AskAnswer => {
    const r = h.requests[request];
    if (browse || r?.browse !== undefined) {
      return (batchBrowse ??= browseAnswerOf());
    }
    const sourceWs = r?.cross?.workspace ?? crossWs;
    if (sourceWs !== undefined) {
      if (!able(inner)) return ASK_ANSWER_ELSEWHERE;
      const lastsA = (): Scope => (r === undefined ? "chat" : (items(inner, sourceWs, r.vault)[r.item]?.listing?.lasts ?? held(inner, sourceWs).vaults[r.vault]?.lasts ?? "chat"));
      if (lockUnread(inner, sourceWs)) return Object.freeze({ answer: "approve", lasts: lastsA() });
      if (!unread && untrusted) return Object.freeze({ answer: "noKey", lasts: lastsA() });
      const otherOwner = inner.workspaces.owner(sourceWs);
      const lockA = lockOf(inner, sourceWs);
      const selfA = lockA instanceof CoreError ? null : me(lockA, signer);
      const hA = held(inner, sourceWs);
      const myBox = lockA instanceof CoreError || selfA === null ? undefined : boxForMine(certHere(lockA, hA, selfA.device, selfA.sub));
      let sourceNoKey = otherOwner === null || lockA instanceof CoreError || selfA === null || selfA.sub !== otherOwner || myBox === null || myBox === undefined;
      if (!sourceNoKey && !(lockA instanceof CoreError) && r !== undefined) {
        const vA = hA.vaults[r.vault];
        sourceNoKey =
          vA === undefined ||
          vA.deleted ||
          vA.scope === "workspace" ||
          vA.owner !== otherOwner ||
          readAs(inner, sourceWs, lockA, vA, selfA) === null ||
          !vA.keys.some((k) => k.cert.device === selfA!.device && k.cert.box === myBox);
      }
      return Object.freeze({ answer: sourceNoKey ? "noKey" : "approve", lasts: lastsA() });
    }
    const needsItems = !save && r !== undefined && r.vault !== PLAIN;
    const itemsRaw = needsItems ? inner.data.record("vaultItems", `${ws}/${r!.vault}`) : undefined;
    const cacheKey = `${request}\u0000${save ? "1" : "0"}`;
    const cached = wsMemo!.answers.get(cacheKey);
    if (cached !== undefined && cached.itemsRaw === itemsRaw) {
      return cached.answer;
    }
    const lastsOf = (): Scope =>
      r === undefined
        ? "chat"
        : r.vault === PLAIN
          ? (h.plain[r.item]?.listing?.lasts ?? h.plainLasts?.lasts ?? "chat")
          : ((isObject(itemsRaw) ? (itemsRaw as Record<string, Item>)[r.item]?.listing?.lasts : undefined) ?? h.vaults[r.vault]?.lasts ?? "chat");
    const savePlain =
      save &&
      r?.describe === undefined &&
      r?.remove === undefined &&
      (plain || r?.vault === PLAIN) &&
      !r?.save?.typed;
    let ans: AskAnswer;
    if (unread) {
      ans = save ? { answer: "approve", ...(savePlain ? { savePlain: true } : {}) } : { answer: "approve", lasts: lastsOf() };
    } else if (!plain && r?.vault !== PLAIN && untrusted) {
      ans = save ? { answer: "noKey" } : { answer: "noKey", lasts: lastsOf() };
    } else {
      const noKey = (): boolean =>
        !plain && !(lock instanceof CoreError) && vaultNoKey(lock, h, self, mineOf(), boxForMine(mineOf()), r, save, activeMemberVaults);
      if (save) {
        if (r?.describe !== undefined || r?.remove !== undefined) {
          ans = { answer: noKey() ? "noKey" : !plain && !isSetUp() ? "setUp" : "approve" };
        } else {
          const answer =
            noKey()
              ? "noKey"
              : !plain && !isSetUp()
                ? "setUp"
                : notHere(r, self?.device ?? null, boxForMine(mineOf()) ?? null)
                  ? "notHere"
                  : "approve";
          const saveTargets = answer === "approve" ? keyedTargets() : undefined;
          ans = {
            answer,
            ...(saveTargets !== undefined ? { saveTargets } : {}),
            ...(savePlain ? { savePlain: true } : {}),
          };
        }
      } else {
        ans = { answer: noKey() ? "noKey" : "approve", lasts: lastsOf() };
      }
    }
    const frozenAns = Object.freeze(ans);
    if (wsMemo!.answers.size >= ASK_ANSWERS_MOST) wsMemo!.answers.delete(wsMemo!.answers.keys().next().value!);
    wsMemo!.answers.set(cacheKey, { itemsRaw, answer: frozenAns });
    return frozenAns;
  });
}

/// The workspace's lock checked, and this device's certificate in it, as they come (lock.ts, as the lock is read): what
/// a chat's vault cards are answered by is there as the chat opens, not checked then (a chat opens by looking up what
/// it shows: test/chat-open-lookup.test.ts).
export function vaultCome(inner: Inner, ws: string): void {
  // A version told before the lock that takes it came (this device let in again): held now.
  takeLater(inner, ws);
  // (where the chain moved: what of the state took each version, as it is now)
  keepTook(inner, ws);
  timed("vault.come", () => askAnswers(inner, ws, [{ request: "", save: true }]));
  // A device confirmed in the lock whose certificate came first: given the keys unsealed here; the prompts of every
  // workspace follow the lock too.
  giveKept(inner, ws);
  // (a chat's vault cards open already answered as the lock was: answered again as it is now, with no vault changed)
  inner.views?.vaultChanged(ws);
  // A device or member taken out who held a key of a vault of this person's own: the vault keyed anew without them.
  if (able(inner)) inner.runner.fork(Effect.ignore(new Vaults(inner, ws, null).rekeyGone(), { log: "Unhandled", message: "vaults keyed anew" }));
  lockSeen(inner).touch("prompts");
  // This device just let in (approved on another of the person's): set up by itself where their vault is on already;
  // the stations read now for it (once a run), as a page shown would, where nothing of the vaults is held yet, or a
  // vault of its person's held has no key of this device's: let in after what was held was read (the approval signed
  // after its try ended, views/pair.ts `signLater`, its key sealed to it then and brought to the stations by
  // `Vaults.handover`, never over a line long gone), across a restart too.
  const h = held(inner, ws);
  if (able(inner) && !mem(inner).cameRead.has(ws)) {
    const lock = lockOf(inner, ws);
    const self = lock instanceof CoreError ? null : me(lock, signerOf(inner));
    const none = Object.keys(h.vaults).length === 0 && Object.keys(h.boxes).length === 0;
    const unkeyed = self !== null && Object.values(h.vaults).some((v) => !v.deleted && v.members.includes(self.sub) && !v.keys.some((k) => k.cert.device === self.device));
    if (self !== null && (none || unkeyed)) {
      mem(inner).cameRead.add(ws);
      for (const s of stationsOf(inner, ws)) {
        const address = `${ws}/${s.id}`;
        inner.scheduler.enqueue(address, `${address} vault`, Priority.background, readStation(inner, address));
      }
    }
  }
  autoBox(inner, ws);
}

/// Whether this device is set up in `ws` (its certificate the lock vouches for, its box key the one kept here), as the
/// `vaults` topic's `setUp` says.
function setUpHere(inner: Inner, ws: string, lock: Checked, device: string, sub?: string): boolean {
  const mine = boxFor(held(inner, ws), lock, device, sub ?? lock.ownSub);
  return mine !== undefined && mine.box === mem(inner).box;
}

/// Whether this person's vault is on already on another device of theirs in `ws`: a vault they are in that the lock
/// takes (or one waiting to be keyed anew), or a certificate of another device of theirs (its vault not come yet).
function onElsewhere(inner: Inner, ws: string, lock: Checked, self: { device: string; sub: string }): boolean {
  const h = held(inner, ws);
  return Object.values(h.vaults).some((v) => !v.deleted && v.members.includes(self.sub) && (trusted(lock, v) || waitingAs(inner, ws, lock, v) !== null))
    || certs(inner, ws, lock).some((c) => c.sub === self.sub && c.device !== self.device);
}

/// This device set up by itself (its box key made, its certificate published: `Vaults.certify`) where it is in the lock,
/// not set up, and the person's vault is on already on another device of theirs (`onElsewhere`): approved on that one,
/// they were told 「密钥库未开启」 here and had to press 开启 again (2026-11-20). Writing the box key asks nobody (only
/// reading it does) and the signer is read unasked, so nothing prompts; no recovery words are made and no vault: those
/// of the person's other devices are the ones. Where the vault is on nowhere, 开启 stays the person's own press.
function autoBox(inner: Inner, ws: string): void {
  if (!able(inner)) return;
  preRegBox(inner, ws);
  if (mem(inner).autoBoxing.has(ws)) return;
  const lock = lockOf(inner, ws);
  if (lock instanceof CoreError) return;
  const self = me(lock, signerOf(inner));
  if (self === null || setUpHere(inner, ws, lock, self.device, self.sub) || !onElsewhere(inner, ws, lock, self)) return;
  mem(inner).autoBoxing.add(ws);
  inner.runner.fork(Effect.ignore(Effect.ensuring(new Vaults(inner, ws, null).autoSetUp(), Effect.sync(() => void mem(inner).autoBoxing.delete(ws))), { log: "Unhandled", message: "vault set up by itself" }));
}

/// Silently pre-register this device's TOFU key descriptor (`PUT /lock/device-keys`) when the workspace is not in safe
/// mode, the account's personal lock has not been created yet (`standing === "none"`), this device keeps app keys,
/// AND at least one station in `ws` explicitly advertises `"device-keys"` in `GET /lock` `serves`.
/// Strictly isolated from `#myKey` / `mayBeginQuietly` and never prompts the user.
/// `unread`: as the cloud said the person keeps no lock and their Hub's stations were not read (`noneSaid`): those of
/// them the Hub carries that have not said what they serve this run are sent it too, none read first (one that does
/// not serve it answers 404 or 405, kept so for `PREREG_RENEW_SECS`). Nothing where the cloud or a station said the person
/// keeps a lock (`personalNone`).
export function preRegBox(inner: Inner, ws: string, unread = false): void {
  const m = mem(inner);
  if (!able(inner) || safeMode(inner, ws) || m.preRegging.has(ws)) return;
  const sub = inner.workspaces.owner(ws);
  if (sub === null || m.preRegBlocked.has(sub)) return;
  const personal = inner.adb.personal();
  if (!personal.loaded(sub) || !personalNone(inner, ws)) return;
  const stations = stationsOf(inner, ws).filter((s) => preRegMay(inner, ws, s.id, unread) && !m.preRegOld.has(`${ws}/${s.id}`));
  if (stations.length === 0) return;
  m.preRegging.add(ws);
  inner.runner.fork(
    Effect.ignore(
      Effect.ensuring(
        new Vaults(inner, ws, null).preRegSetUp(unread),
        Effect.sync(() => void m.preRegging.delete(ws)),
      ),
      { log: "Unhandled", message: "vault pre-registration device keys" },
    ),
  );
}

/// Whether station `id` of `ws` is one to pre-register at: it said it serves `"device-keys"`; `unread`, also one the
/// Hub carries that said nothing of it this run.
function preRegMay(inner: Inner, ws: string, id: string, unread: boolean): boolean {
  if (servesDeviceKeys(inner, ws, id)) return true;
  return unread && !servesDeviceKeysSaid(inner, ws, id) && hubCarried(inner, new StationAddr(ws, id));
}

/// Block new pre-registration publishes for `sub` while `DELETE /v1/me` is in flight; returns a release callback to undo
/// the barrier if account deletion fails so unclaimed pre-registration keys remain usable.
export function blockAccountPreReg(inner: Inner, sub: string): () => void {
  const m = mem(inner);
  m.preRegBlocked.add(sub);
  return () => {
    m.preRegBlocked.delete(sub);
  };
}

export const PREREG_RENEW_SECS = 14 * 86400;
/// What was sent a station (`fp`, when), or that it does not serve pre-registration (`old`: answered 404 or 405, `fp`
/// empty), each standing `PREREG_RENEW_SECS` from `at`: neither sent nor asked again meanwhile, after a restart too.
type PreRegSent = { fp: string; at: number; old?: true };

function preRegStore(inner: Inner, sub: string) {
  const key = `vault-prereg-sent-${hex(utf8(sub))}`;
  const m = mem(inner);
  let lock = m.preRegSentLocks.get(sub);
  if (lock === undefined) m.preRegSentLocks.set(sub, (lock = Semaphore.makeUnsafe(1)));
  const read = Effect.map(Effect.result(inner.host.storageGet(key)), (stored) => {
    if (stored._tag === "Failure") return null;
    const records = new Map<string, PreRegSent>();
    let parsed: unknown;
    try { parsed = stored.success === null ? null : JSON.parse(fromUtf8(stored.success)); }
    catch { return records; }
    if (isObject(parsed)) for (const [addr, entry] of Object.entries(parsed)) {
      if (isObject(entry) && typeof entry.fp === "string" && typeof entry.at === "number" && Number.isSafeInteger(entry.at)) {
        records.set(addr, entry.old === true ? { fp: "", at: entry.at, old: true } : { fp: entry.fp, at: entry.at });
      }
    }
    return records;
  });
  const write = (records: Map<string, PreRegSent>) => Effect.ignore(
    records.size === 0 ? inner.host.storageDelete(key) : inner.host.storageSet(key, utf8(JSON.stringify(Object.fromEntries(records)))),
  );
  return {
    read,
    remember: (addr: string, fp: string, valid: () => boolean) => lock.withPermits(1)(Effect.flatMap(read, (records) => {
      if (records === null || !valid()) return Effect.void;
      records.set(addr, { fp, at: nowS(inner) });
      return write(records);
    })),
    rememberOld: (addr: string, valid: () => boolean) => lock.withPermits(1)(Effect.flatMap(read, (records) => {
      if (records === null || !valid()) return Effect.void;
      records.set(addr, { fp: "", at: nowS(inner), old: true });
      return write(records);
    })),
    forget: (addr: string, valid: () => boolean) => lock.withPermits(1)(Effect.flatMap(read, (records) =>
      records !== null && valid() && records.delete(addr) ? write(records) : Effect.void,
    )),
    clear: () => lock.withPermits(1)(Effect.tap(read, () => write(new Map()))),
  };
}

function preRegFingerprint(base: string, key: string, signer: string, box: string, label: string): string {
  return `${base}|${key}|${signer}|${box}|${label}`;
}

function preRegFresh(entry: PreRegSent | undefined, fp: string, now: number): boolean {
  return entry?.old !== true && entry?.fp === fp && now >= entry.at && now - entry.at < PREREG_RENEW_SECS;
}

/// The stations kept as not serving pre-registration (`old`) within `PREREG_RENEW_SECS`.
function preRegOldKept(sent: ReadonlyMap<string, PreRegSent> | null, now: number): string[] {
  return [...(sent ?? [])].filter(([, e]) => e.old === true && now >= e.at && now - e.at < PREREG_RENEW_SECS).map(([addr]) => addr);
}

/// Public local metadata suffices to check the last registration without opening iroh or a sealed key.
/// Null where what it goes by cannot be read now (this device's box key's public half): nothing is known either way,
/// and nothing is sent for it (as Pion's `prereg_fresh_k`).
export function currentPreRegs(inner: Inner, sub: string): Effect.Effect<ReadonlySet<string> | null> {
  return Effect.gen(function* () {
    const meta = inner.adb.personal().preRegMeta(sub);
    if (meta === null || meta.claimed === true) return new Set<string>();
    const sent = yield* preRegStore(inner, sub).read;
    if (sent === null || sent.size === 0) return new Set<string>();
    yield* signerLoading(inner) ?? Effect.void;
    const signer = signerShown(inner);
    if (signer === null) return new Set<string>();
    const deviceId = yield* Effect.orElseSucceed(inner.deviceId(), () => null);
    const pubRead = yield* Effect.result(inner.host.storageGet(BOX_PUB));
    if (pubRead._tag === "Failure") return null;
    const pub = pubRead.success;
    if (pub === null || meta.base !== deviceId) return new Set<string>();
    const label = truncateUtf8(prefs.deviceName(inner.data) ?? "", TOFU_LABEL_MAX);
    const fp = preRegFingerprint(meta.base, meta.key, signer, fromUtf8(pub), label);
    return new Set([...sent].filter(([, entry]) => preRegFresh(entry, fp, nowS(inner))).map(([addr]) => addr));
  });
}

const preRegAtKey = (sub: string) => `vault-prereg-at-${hex(utf8(sub))}`;

function readPreRegLastAt(inner: Inner, sub: string): Effect.Effect<number> {
  return Effect.orElseSucceed(
    Effect.map(inner.host.storageGet(preRegAtKey(sub)), (raw) => {
      if (!raw) return 0;
      const n = Number(new TextDecoder().decode(raw));
      return Number.isSafeInteger(n) && n >= 0 ? n : 0;
    }),
    () => 0,
  );
}

function bumpPreRegLastAt(inner: Inner, sub: string, at: number): Effect.Effect<number> {
  return Effect.gen(function* () {
    const m = mem(inner);
    const prev = Math.max(m.preRegLastAt.get(sub) ?? 0, yield* readPreRegLastAt(inner, sub));
    const next = Math.max(prev, at);
    m.preRegLastAt.set(sub, next);
    if (next > prev) yield* Effect.ignore(inner.host.storageSet(preRegAtKey(sub), utf8(String(next))));
    return next;
  });
}

/// Non-blocking sign-out / post-delete cleanup of an account's unclaimed TOFU pre-registration keys:
/// 1. Immediately raises the per-account barrier so no new pre-reg PUT can start.
/// 2. Immediately clears the local unclaimed pre-reg slot (never waits on the network, honoring core rule 5,
///    and never destroys an active TOFU setup WAL or recovery material).
/// 3. Forks a background task that waits for any in-flight PUT for `sub` to settle, then fires best-effort
///    `DELETE /lock/device-keys` carrying `{ at: max(now, persistedLastAt) }` to reachable stations before
///    releasing the barrier so even a future-skewed in-flight PUT cannot resurrect the withdrawn registration.
export function clearAccountPreReg(inner: Inner, sub: string): void {
  const m = mem(inner);
  m.preRegBlocked.add(sub);
  m.preRegGen.set(sub, (m.preRegGen.get(sub) ?? 0) + 1);
  const personal = inner.adb.personal();
  const slot = personal.preRegMeta(sub);
  const capable = new Set<string>();
  const owned = new Set<string>();
  if (slot === null || slot.claimed !== true) {
    for (const [ws, owner] of inner.workspaces.owned()) {
      if (owner !== sub) continue;
      for (const s of stationsOf(inner, ws)) {
        const addr = `${ws}/${s.id}`;
        owned.add(addr);
        if (servesDeviceKeys(inner, ws, s.id) && !m.preRegOld.has(addr)) capable.add(addr);
      }
    }
  }
  const pendingPuts = [...(m.preRegInFlight.get(sub) ?? [])];
  inner.runner.fork(
    Effect.ignore(
      Effect.ensuring(
        Effect.gen(function* () {
          // Clear both local records before station cleanup. The store serializes this after any write already begun.
          const sent = yield* preRegStore(inner, sub).clear();
          for (const addr of sent?.keys() ?? []) if (owned.has(addr)) capable.add(addr);
          yield* personal.clearUnclaimedPreReg(sub);
          // Wait for any in-flight PUT for `sub` to finish BEFORE sending DELETE (bounded by OTHERS_MS); even if a slow
          // future-skewed PUT arrives after DELETE, `{ at }` advances the station tombstone to reject `at <= revokedAt` with 409.
          if (pendingPuts.length > 0) {
            yield* Effect.ignore(
              Effect.timeoutOption(
                Effect.all(pendingPuts.map((d) => Deferred.await(d)), { concurrency: "unbounded" }),
                OTHERS_MS,
              ),
            ); // timer: bounded wait for in-flight pre-reg PUT before sign-out DELETE
            yield* personal.clearUnclaimedPreReg(sub);
          }
          if (capable.size > 0) {
            const delAt = yield* bumpPreRegLastAt(inner, sub, nowS(inner));
            const delAll = Effect.all(
              [...capable].map((addr) => Effect.ignore(ask(inner, addr, "DELETE", "/lock/device-keys", { at: delAt }))),
              { concurrency: "unbounded" },
            );
            yield* Effect.ignore(Effect.timeoutOption(delAll, OTHERS_MS)); // timer: bounded background sign-out DELETE cleanup
          }
        }),
        Effect.sync(() => void m.preRegBlocked.delete(sub)),
      ),
      { log: "Unhandled", message: "sign-out pre-registration device keys cleanup" },
    ),
  );
}

/// Re-check all owned workspaces once this device's signer or box key finishes loading at cold start: if `readStation`
/// and `vaultCome` ran before `Signer.load()`, `autoBox` returned early and would otherwise never retry.
export function vaultReady(inner: Inner): void {
  if (!able(inner) || signerOf(inner) === null || !inner.scheduler || !inner.runner || !inner.workspaces) return;
  for (const [ws] of inner.workspaces.owned()) {
    const lock = lockOf(inner, ws);
    if (lock instanceof CoreError) continue;
    const self = me(lock, signerOf(inner));
    if (self === null || setUpHere(inner, ws, lock, self.device, self.sub)) continue;
    const h = held(inner, ws);
    if (Object.keys(h.vaults).length === 0 && Object.keys(h.boxes).length === 0 && !mem(inner).cameRead.has(ws)) {
      mem(inner).cameRead.add(ws);
      for (const s of stationsOf(inner, ws)) {
        const address = `${ws}/${s.id}`;
        inner.scheduler.enqueue(address, `${address} vault`, Priority.background, readStation(inner, address));
      }
    }
    autoBox(inner, ws);
  }
}

/// This app's box key's public half: the one kept, else made now (its private half in the secure storage, written
/// without asking the person) and kept. One at a time in this core (`boxInit`).
export function ensureBoxKey(inner: Inner): Effect.Effect<string, CoreError> {
  // A typed failure, not a defect: `pairBoxCerts` is wrapped in `Effect.orElseSucceed` whenever `appKeys` is true,
  // including on hosts without `secureSet` (a `NodeHost` without a sealer).
  if (!able(inner)) return fail("vault_unavailable", t("core-misc.vault.unavailable"));
  const m = mem(inner);
  return m.boxInit.withPermits(1)(Effect.gen(function* () {
    // (one that could not be read is not none: made anew, the private half kept would be written over, and every vault
    // keyed to it lost on this device)
    const had = yield* Effect.mapError(inner.host.storageGet(BOX_PUB), asCoreError);
    if (had) return boxIs(inner, new TextDecoder().decode(had))!;
    const priv = new Uint8Array(32);
    inner.host.randomBytes(priv);
    const pub = boxPublic(priv);
    yield* Effect.mapError(inner.host.secureSet!(BOX_KEY, priv, { user: true }), (e) => CoreError.refused(e, "vault_refused"));
    yield* Effect.mapError(inner.host.storageSet(BOX_PUB, utf8(pub)), asCoreError);
    return boxIs(inner, pub)!;
  }));
}

/// The box key the system says can no longer be opened (`key_invalidated`: Android, the screen lock taken off since it
/// was kept), as the person read it (`dead`, the public half kept then): made anew, so nothing is sealed to the dead one
/// again (a vault made or given here after would open nowhere, 删库重建仍立刻失败: FB-51). Its public half goes first: where
/// the new one cannot be kept (no screen lock yet), none is kept, and this device is no longer set up anywhere
/// (`setUpHere`) rather than said to hold keys it cannot open. Each workspace's certificate is then published anew by
/// itself (`autoBox`, as for a device just let in: nobody asked), so the vaults show no key here and offer the way back
/// (申请授权, the recovery words), which seals them to the new box key. Made once though several reads fail at once.
function renewBoxKey(inner: Inner, dead: string | null): Effect.Effect<string, CoreError> {
  const m = mem(inner);
  return m.boxInit.withPermits(1)(Effect.gen(function* () {
    // (one that could not be read is not none: as `ensureBoxKey`)
    const had = yield* Effect.mapError(inner.host.storageGet(BOX_PUB), asCoreError);
    const now = had ? new TextDecoder().decode(had) : null;
    if (now !== null && now !== dead) return boxIs(inner, now)!;
    yield* Effect.ignore(inner.host.storageDelete(BOX_PUB));
    boxIs(inner, null);
    // (what the pages say of this device, its setting up and its keys, is read by the box key kept: said again)
    lockSeen(inner).touch("self");
    inner.views?.vaultChanged(null);
    const priv = new Uint8Array(32);
    inner.host.randomBytes(priv);
    const pub = boxPublic(priv);
    yield* Effect.mapError(inner.host.secureSet!(BOX_KEY, priv, { user: true }), (e) => CoreError.refused(e, "vault_refused"));
    priv.fill(0);
    yield* Effect.mapError(inner.host.storageSet(BOX_PUB, utf8(pub)), asCoreError);
    boxIs(inner, pub);
    lockSeen(inner).touch("self");
    inner.views?.vaultChanged(null);
    return pub;
  }));
}

export type HandedVault = { ws: string; cert: BoxCert; vault?: Vault };

function handoverWorkspaces(inner: Inner, subs: readonly string[], workspaces: readonly string[]): string[] {
  const out = new Set<string>(workspaces);
  if (subs.length > 0) {
    for (const [ws, sub] of inner.workspaces.owned()) if (subs.includes(sub)) out.add(ws);
  }
  return [...out];
}

/// Signs this device's X25519 box certificate for every workspace involved in a pairing request (`hello.boxCerts`),
/// creating the box key silently if it does not exist yet.
export function pairBoxCerts(inner: Inner, device: string, signer: Signer, subs: readonly string[], workspaces: readonly string[]): Effect.Effect<{ box: string; certs: Record<string, BoxCert> }, CoreError> {
  return Effect.gen(function* () {
    const box = yield* ensureBoxKey(inner);
    const signed: Record<string, BoxCert> = {};
    for (const ws of handoverWorkspaces(inner, subs, workspaces)) {
      const wsSub = inner.workspaces.owner(ws) ?? subs[0] ?? undefined;
      const h = held(inner, ws);
      let prevAt = -1;
      for (const c of boxesForDevice(h, device)) {
        if (
          c.v === 1 && c.ws === ws && c.device === device
          && c.sig?.key === signer.id && typeof c.at === "number" && Number.isSafeInteger(c.at) && c.at > prevAt
          && signedOk(c, TAG.box)
        ) {
          prevAt = c.at;
        }
      }
      const lock = lockOf(inner, ws);
      if (!(lock instanceof CoreError)) {
        const lockPrev = verifiedBoxAt(lock, h, device, wsSub);
        if (lockPrev > prevAt) prevAt = lockPrev;
      }
      const at = yield* allocateBoxCertAt(inner, ws, device, wsSub, prevAt);
      signed[ws] = sign({ v: 1 as const, ws, device, box, at }, TAG.box, signer);
    }
    return { box, certs: signed };
  });
}

/// Pure synchronous check for `pair.ts` `approve()`: whether handing over vaults to `device` needs `BOX_KEY` unsealed
/// (i.e. at least one owned vault is missing `device`'s key and its master key is not currently unlocked in RAM).
export function needsBoxForHandover(inner: Inner, device: string, subs: readonly string[], workspaces: readonly string[], boxCerts: Record<string, BoxCert> | null | undefined): boolean {
  if (!boxCerts || !able(inner)) return false;
  const signer = signerOf(inner);
  if (signer === null) return false;
  for (const ws of handoverWorkspaces(inner, subs, workspaces)) {
    const cert = boxCerts[ws];
    if (!cert || cert.ws !== ws || cert.device !== device || typeof cert.box !== "string") continue;
    const lock = lockOf(inner, ws);
    if (lock instanceof CoreError) continue;
    const who = me(lock, signer);
    if (who === null) continue;
    if (subs.length > 0 && !subs.includes(who.sub)) continue;
    for (const v of Object.values(held(inner, ws).vaults)) {
      if (v.deleted || !trusted(lock, v) || !canManage(lock, v, who.sub)) continue;
      if (!v.keys.some((k) => k.cert.device === who.device)) continue;
      if (v.keys.some((k) => k.cert.device === device && k.cert.box === cert.box)) continue;
      if (!unlocked(inner, ws, v)) return true;
    }
  }
  return false;
}

export type PreviewHandoverVault = {
  id: string;
  name: string;
  scope: "personal" | "workspace";
  items: number;
  workspace: string;
  workspaceName: string;
};

/// Pure local read-only preview of every vault (personal + workspace) whose key this device currently holds and would
/// hand over to `device` upon approving its pairing request. Triggers no biometrics or network requests.
export function previewHandoverVaults(
  inner: Inner,
  opts: { device: string; subs: readonly string[]; workspaces: readonly string[]; boxCerts: Record<string, BoxCert> | null | undefined },
): PreviewHandoverVault[] {
  if (!opts.boxCerts || !able(inner)) return [];
  const signer = signerOf(inner);
  if (signer === null) return [];
  const out: PreviewHandoverVault[] = [];
  for (const ws of handoverWorkspaces(inner, opts.subs, opts.workspaces)) {
    const cert = opts.boxCerts[ws];
    if (!cert || cert.ws !== ws || cert.device !== opts.device || typeof cert.box !== "string") continue;
    const lock = lockOf(inner, ws);
    if (lock instanceof CoreError) continue;
    const who = me(lock, signer);
    if (who === null) continue;
    if (opts.subs.length > 0 && !opts.subs.includes(who.sub)) continue;
    const wsName = workspaceName(inner, ws);
    for (const v of Object.values(held(inner, ws).vaults)) {
      if (v.deleted || !trusted(lock, v) || !canManage(lock, v, who.sub)) continue;
      if (!v.keys.some((k) => k.cert.device === who.device)) continue;
      if (v.keys.some((k) => k.cert.device === opts.device && k.cert.box === cert.box)) continue;
      const count = Object.values(items(inner, ws, v.id)).filter((i) => !i.deleted).length;
      out.push({
        id: v.id,
        name: v.name,
        scope: v.scope === "workspace" ? "workspace" : "personal",
        items: count,
        workspace: ws,
        workspaceName: wsName,
      });
    }
  }
  out.sort((a, b) => (a.workspace < b.workspace ? -1 : a.workspace > b.workspace ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/// After approving `device` into the personal or workspace lock, seals all manageable vaults (personal and workspace)
/// to `device`'s verified `BoxCert` using either RAM-cached keys or the already-unsealed `boxPriv` (zero extra prompts).
export function handoverForApproved(
  inner: Inner,
  opts: { device: string; signKey: string | null; subs: readonly string[]; workspaces: readonly string[]; boxCerts: Record<string, BoxCert> | null | undefined; boxPriv: Uint8Array | null; chains?: Record<string, Entry[]> },
): Effect.Effect<HandedVault[]> {
  const boxCerts = opts.boxCerts;
  const signKey = opts.signKey;
  if (!boxCerts || !signKey || !able(inner)) return Effect.succeed([]);
  return Effect.gen(function* () {
    const signer = yield* Effect.orElseSucceed(Signer.load(inner.host), () => null);
    if (signer === null) return [];
    const handed: HandedVault[] = [];
    for (const ws of handoverWorkspaces(inner, opts.subs, opts.workspaces)) {
      const cert = boxCerts[ws];
      if (!cert || cert.ws !== ws || cert.device !== opts.device || cert.sig?.key !== signKey) continue;
      const ownerSub = inner.workspaces.owner(ws);
      const chain = !safeMode(inner, ws) && ownerSub !== null ? opts.chains?.[ownerSub] : undefined;
      const lock = chain && chain.length > 0
        ? (() => {
            const { memberChains, memberRoles } = personalExtras(inner, ws, ownerSub!);
            return personalChecked(ws, ownerSub!, chain, memberChains, memberRoles);
          })()
        : lockOf(inner, ws);
      if (lock instanceof CoreError) continue;
      const who = me(lock, signer.id);
      if (who === null) continue;
      if (!certOwners(lock, cert).includes(who.sub)) continue;
      const fit = fitsWith(inner, ws, lock);
      change(inner, ws, (h) => {
        mergeBox(h, cert, fit);
      });
      for (const s of stationsOf(inner, ws)) {
        inner.runner.fork(Effect.ignore(ask(inner, `${ws}/${s.id}`, "PUT", "/vault/boxes", cert), { log: "Unhandled", message: "vault handover box put" }));
      }
      const vaults = new Vaults(inner, ws, null);
      const wsHanded = yield* Effect.orElseSucceed(vaults.handover(cert, opts.boxPriv, lock, signer), () => [] as HandedVault[]);
      if (wsHanded.length > 0) handed.push(...wsHanded);
      else handed.push({ ws, cert });
    }
    return handed;
  });
}

/// On the newly approved device: verifies and stores the handed-over `BoxCert` and `Vault` records immediately so the
/// vault is ready with zero extra clicks, then enqueues `readStation` to fetch encrypted items and `spreadAll` to push
/// `seq + 1` once stations catch up on the lock.
export function takeHanded(inner: Inner, raw: unknown): void {
  const list = arr(raw);
  if (list.length === 0) return;
  const touched = new Set<string>();
  for (const item of list) {
    const ws = str(get(item, "ws"));
    const cert = get(item, "cert") as BoxCert | undefined;
    if (ws === null || !isObject(cert) || typeof cert.device !== "string") continue;
    const vault = get(item, "vault") as Vault | undefined;
    const fit = fits(inner, ws);
    change(inner, ws, (h) => {
      mergeBox(h, cert, fit);
      if (isObject(vault) && typeof vault.id === "string") take(h, vault, fit);
    });
    touched.add(ws);
  }
  if (!inner.scheduler) return;
  for (const ws of touched) {
    spreadAll(inner, ws);
    for (const s of stationsOf(inner, ws)) {
      const address = `${ws}/${s.id}`;
      inner.scheduler.enqueue(address, `${address} vault`, Priority.shown, readStation(inner, address));
    }
  }
}

/// A device (its id) or a member (their sub) this device takes out of workspace `ws`'s lock as a person asked it to, here
/// and now (views/lock.ts `Lock.append`, a call's): keying anew the vaults that held a key for them is part of what they
/// did, so the box key may be read for it once, the person asked (`rekeyGone`). Nothing else keys a vault anew by asking.
export function tookOut(inner: Inner, ws: string, id: string): void {
  const out = mem(inner).out;
  let at = out.get(ws);
  if (at === undefined) out.set(ws, (at = new Set()));
  at.add(id);
}

/// A device this one took off its person's own log at their asking where `ws`'s chain moved (views/lock.ts
/// `takeOffBound`): as `tookOut`, and the vaults that held a key for it keyed anew now (`rekeyGone`), the state in force
/// having no workspace entry whose taking would run it.
export function tookOutMoved(inner: Inner, ws: string, id: string): void {
  tookOut(inner, ws, id);
  if (able(inner)) inner.runner.fork(Effect.ignore(new Vaults(inner, ws, null).rekeyGone(), { log: "Unhandled", message: "vaults keyed anew" }));
}

/// How long a removal waits for the stations holding vaults of this person's to be read before it is signed (a deadline
/// on what a call waits for, as the lock's `ASKED_MS`).
const LEVEL_MS = 3_000;

/// The vaults held of workspace `ws` brought level with the stations that hold them (each read again, as a link that
/// opens reads it), before this device takes a device or a member out at the person's asking: a version the one to be
/// taken out wrote while it was in is taken and checked now, while it is (2026-11-14, the locks' end to end: a device
/// let in again took the one that keyed the vault meanwhile off a fraction of a second after, before it had read that
/// version; after, it could never check it, kept the one before it, and every keying anew it wrote the station refused,
/// `vault_conflict`). At most LEVEL_MS, asking nothing: a station not read holds the removal back no longer
/// (`#rekey` writes past what it holds then).
export function levelVaults(inner: Inner, ws: string, out?: string): Effect.Effect<void> {
  return Effect.suspend(() => {
    if (!able(inner)) return Effect.void;
    const h = held(inner, ws);
    const at = new Set<string>();
    for (const id of Object.keys(h.vaults)) {
      for (const s of Object.keys(h.on[id] ?? {})) at.add(s);
      const host = hostOf(inner, ws, id);
      if (host !== "") at.add(host);
    }
    const reads = Effect.all([...at].map((s) => Effect.ignore(readStation(inner, `${ws}/${s}`), { log: "Unhandled", message: "vault station read" })), { concurrency: "unbounded" });
    const read = at.size === 0 ? Effect.void : Effect.asVoid(Effect.timeoutOption(reads, LEVEL_MS)); // timer: a deadline on what a call waits for
    return Effect.andThen(read, Effect.sync(() => {
      if (out !== undefined && (movedHere(inner, ws) || !safeMode(inner, ws))) keepBefore(inner, ws, out);
    }));
  });
}

/// `levelVaults` of every workspace of person `sub`'s here, as one of their devices (`out`) is taken off their own lock.
export function levelVaultsOf(inner: Inner, sub: string, out?: string): Effect.Effect<void> {
  return Effect.suspend(() => Effect.asVoid(Effect.all([...inner.workspaces.owned()].filter(([, owner]) => owner === sub).map(([ws]) => levelVaults(inner, ws, out)), { concurrency: "unbounded" })));
}

/// Where the chain moved, the state in force just before a removal this device makes (of a device's id or a member's
/// sub), kept for this run by workspace with whom it takes out: a version of a vault that one wrote, which the stations
/// hold and this device had not read before the removal, is checked against it (`#rekey`), so it is taken as on a chain
/// not moved, where the chain as it stood checks it (`waitingAs`'s prefix): the same acceptance, no wider. A signature
/// carries no time; it is this device's own knowledge that the signer was in until the removal it made (the lead,
/// 2026-11-14: a moved workspace does for people what an unmoved one does, 迁过之后和之前一样). Never let go for the rest
/// of the run, on purpose: a chain not moved accepts by any prefix for good, so this side stays as open as that one;
/// tightening one side alone would make the two differ again (the lead, 2026-11-14).
const beforeOut = new WeakMap<Inner, Map<string, { lock: Checked; out: Set<string> }>>();
function keepBefore(inner: Inner, ws: string, out: string): void {
  const lock = lockOf(inner, ws);
  if (lock instanceof CoreError) return;
  let m = beforeOut.get(inner);
  if (m === undefined) beforeOut.set(inner, (m = new Map()));
  const was = m.get(ws);
  m.set(ws, { lock, out: new Set([...(was?.out ?? []), out]) });
}

/// Vault `id` as a station holds it past this device's (`later`), signed by one this device took out (`beforeOut`) and
/// taken by the state just before that removal: taken here, what of that state took it kept (`vaultTook`), so it is
/// read and keyed anew as one waiting to be (`waitingAs`). Whether it was.
function takeBefore(inner: Inner, ws: string, id: string): boolean {
  const theirs = held(inner, ws).later?.[id];
  const kept = beforeOut.get(inner)?.get(ws);
  if (theirs === undefined || kept === undefined || !trusted(kept.lock, theirs)) return false;
  const key = theirs.sig?.key ?? "";
  const matching = allCheckedEntries(kept.lock).filter((e) => e.device.sign_key === key || e.signKeys.includes(key));
  if (!matching.some((e) => kept.out.has(e.device.id) || kept.out.has(e.device.sub))) return false;
  change(inner, ws, (h) => {
    h.vaults[id] = theirs;
    if (h.later !== undefined) delete h.later[id];
  });
  const took = tookHeld(inner, ws);
  inner.data.put("vaultTook", ws, { took: { ...took, [id]: { ...(took[id] ?? {}), [String(theirs.epoch)]: sliceOf(kept.lock, theirs) } } });
  return true;
}

/// The keys unsealed here given to the members' devices set up that have none (the vaults of this person's own):
/// forked, nothing asked of the person (`Vaults.giveKept`).
function giveKept(inner: Inner, ws: string): void {
  if (!able(inner)) return;
  inner.runner.fork(Effect.ignore(new Vaults(inner, ws, null).giveKept(), { log: "Unhandled", message: "vault keys given" }));
}

/// The items left under an earlier key of each vault that has any written again under its key with the keys
/// unsealed here: forked, nothing asked of the person (`Vaults.carryOn`). As a station is read again (its connection
/// opened), not as each vault or item is told: that would race the device keying a vault anew, item by item.
function carryKept(inner: Inner, ws: string): void {
  if (!able(inner)) return;
  const h = held(inner, ws);
  const ids = Object.values(h.vaults).filter((v) => !v.deleted && h.before?.[v.id] !== undefined && underEarlier(inner, ws, v).length > 0).map((v) => v.id);
  if (ids.length === 0) return;
  const vaults = new Vaults(inner, ws, null);
  inner.runner.fork(Effect.forEach(ids, (id) => Effect.ignore(vaults.carryOn(id, null), { log: "Unhandled", message: "vault items carried on" }), { discard: true }));
}

/// The items of vault `v` held here still under an earlier key than its own (not deleted).
const underEarlier = (inner: Inner, ws: string, v: Vault): Item[] => Object.values(items(inner, ws, v.id)).filter((i) => !i.deleted && i.epoch < v.epoch);

/// Resolves a device's kind and human-readable label across safe-mode workspace lock, this person's own chain, and
/// station-cached teammate personal chains (`held.memberChains`). Never throws.
function deviceLabelOf(inner: Inner, ws: string, deviceId: string, sub: string): { kind: string; label: string } {
  const st = stateOf(inner, ws);
  const d = st.devices.get(deviceId);
  if (d !== undefined && (sub === "" || d.sub === sub)) return { kind: str(d.kind) ?? "app", label: str(d.label) ?? "" };
  if (sub !== "") {
    const extra = allFoldedDevices(st).find((e) => e.id === deviceId && e.sub === sub);
    if (extra !== undefined) return { kind: str(extra.kind) ?? "app", label: str(extra.label) ?? "" };
  }
  try {
    const personal = inner.adb.personal();
    if (typeof personal.signKeys === "function") {
      const own = personal.signKeys(sub).get(deviceId);
      if (own !== undefined) return { kind: "app", label: own.label };
    }
    if (typeof personal.chain === "function") {
      const ownChain = personal.chain(sub);
      if (ownChain !== null) {
        for (const dev of ownChain.devices.values()) {
          if (dev.id === deviceId) return { kind: "app", label: dev.label };
        }
      }
    }
  } catch {
    // ignore if personal lock is unavailable
  }
  const chainEntries = held(inner, ws).memberChains?.[sub];
  if (Array.isArray(chainEntries) && chainEntries.length > 0) {
    try {
      const chain = checkChain(chainEntries, sub);
      if (chain !== null) {
        for (const dev of chain.devices.values()) {
          if (dev.id === deviceId) return { kind: "app", label: dev.label };
        }
      }
    } catch {
      // ignore malformed teammate chain
    }
  }
  if (d !== undefined) return { kind: str(d.kind) ?? "app", label: str(d.label) ?? "" };
  return { kind: "app", label: "" };
}

/// Resolves member display name and email from the workspace view, falling back to the workspace lock's member map.
function memberInfoOf(inner: Inner, ws: string): (sub: string) => { ownerName: string; ownerEmail: string | undefined } {
  const people = new Map<string, J>(arr(get(workspaceView(inner, ws), "members")).map((p) => [p.sub, p]));
  const lockMembers = stateOf(inner, ws).members;
  return (sub: string) => {
    const p = people.get(sub);
    const lm = lockMembers.get(sub);
    const email = str(get(p, "email")) || str(get(lm, "email")) || "";
    const name = str(get(p, "name")) || email || sub;
    return { ownerName: name, ownerEmail: email || undefined };
  };
}

const hideKey = (vault: string, device: string, sub?: string | null) =>
  sub ? `${vault}/${device}/${sub}` : `${vault}/${device}`;

/// Managing members of `v` who currently hold at least one active lock device whose current verified `BoxCert`
/// matches a wrapped key in `v.keys` — the exact condition `vaultAsks` requires to surface a prompt. Optionally
/// excludes `(excludeSelf.sub, excludeSelf.device)` so an unkeyed device never treats itself as an approver.
function approversOfVault(
  lock: Checked,
  vouched: (BoxCert & { sub: string })[],
  v: Vault,
  excludeSelf: { sub: string; device: string } | null = null,
): Set<string> {
  const out = new Set<string>();
  for (const c of vouched) {
    if (!canManage(lock, v, c.sub)) continue;
    if (excludeSelf !== null && c.sub === excludeSelf.sub && c.device === excludeSelf.device) continue;
    if (v.keys.some((k) => k.cert.device === c.device && k.cert.box === c.box)) out.add(c.sub);
  }
  return out;
}

/// Latest verified standalone `KeyAsk` for `(vaultId, c.device, c.box)`, or null if never explicitly asked.
function vaultAsked(lock: Checked, h: Held, ws: string, vaultId: string, c: BoxCert & { sub?: string }): KeyAsk | null {
  let best: KeyAsk | null = null;
  for (const a of asksForVaultDevice(h, vaultId, c.device)) {
    if (a.ws !== ws || a.vault !== vaultId || a.device !== c.device || a.box !== c.box) continue;
    if (askOk(lock, a) !== null) continue;
    if (c.sub !== undefined && !askOwners(lock, a).includes(c.sub)) continue;
    if (best === null || a.at > best.at || (a.at === best.at && canonical(a) > canonical(best))) best = a;
  }
  return best;
}

const MAX_VAULT_ASKS_SHOWN = 32;
/// Soft serialized UTF-8 byte cap for `lockPrompts.asks` (always keeping at least the top row).
const MAX_VAULT_ASKS_BYTES = 16 * 1024;
const ASK_FUTURE_SKEW_S = 300;

/// The `lockPrompts` topic's `asks` (views/lock.ts promptsView: the topic every page has open, and every recorded
/// run of the app asks; a topic of its own would be asked by none of them): in every workspace of the person's, the
/// members' devices whose person explicitly pressed 申请授权 for that specific vault (standalone signed `KeyAsk` in
/// `h.asks[v.id][c.device]`, decoupled from `BoxCert` so automatic box-certificate publishing never triggers prompts
/// and asking for one vault never carries over to other or future vaults) that hold no key to a vault this device can
/// manage and holds the key to (so can give it: `vault.addDevice {vault, device}`), the latest asking first (bounded
/// to `MAX_VAULT_ASKS_SHOWN` entries and clamped against far-future signer clocks while preserving exact `at` for
/// `hidePrompt`); not those put away (`vault.hidePrompt`), until they ask for that vault again (`vault.ask`). None
/// where this app keeps no keys.
export function vaultAsks(inner: Inner): J[] {
  if (!able(inner)) return [];
  const rows: { sortAt: number; row: J }[] = [];
  const now = clockOf(inner);
  const nowSec = Math.floor(now.now / 1000);
  const skewMax = nowSec + ASK_FUTURE_SKEW_S;
  for (const ws of workspaceIds(inner.views?.ok({ topic: "workspaces" }))) {
    // (a workspace where no device asked for any vault shows nothing: its lock, certificates and vaults are not walked)
    const h = held(inner, ws);
    if (!Object.keys(h.vaults).some((id) => askedFor(h, id))) continue;
    const lock = lockOf(inner, ws);
    if (lock instanceof CoreError) continue;
    const self = me(lock, signerOf(inner));
    if (self === null) continue;
    const vouched = certs(inner, ws, lock);
    const mine = vouched.find((c) => c.device === self.device && c.sub === self.sub);
    if (mine === undefined) continue;
    const safe = safeMode(inner, ws);
    const memberOf = memberInfoOf(inner, ws);
    for (const v of Object.values(h.vaults)) {
      if (v.deleted || !askedFor(h, v.id) || !trusted(lock, v) || !canManage(lock, v, self.sub)) continue;
      const hasWrappedKey = (device: string, box: string) => v.keys.some((k) => k.cert.device === device && k.cert.box === box);
      if (!hasWrappedKey(self.device, mine.box)) continue;
      const vaultScope = v.scope === "workspace" ? "workspace" : "personal";
      // (its items counted only for a row shown)
      let vaultItems: number | undefined;
      for (const c of vouched) {
        // (only vaults explicitly requested via standalone signed KeyAsk: automatic BoxCert publishing prompts nobody,
        // and asking for vault A never triggers a prompt for vault B or a future vault; when `to` is signed on the ask,
        // only the targeted approver's keyed devices are prompted)
        const askRec = vaultAsked(lock, h, ws, v.id, c);
        if (askRec === null || !v.members.includes(c.sub) || hasWrappedKey(c.device, c.box)) continue;
        if (askRec.to !== undefined && askRec.to !== self.sub) continue;
        const askedAt = askRec.at;
        const hiddenAt = Math.max(
          Object.prototype.hasOwnProperty.call(h.hidden, hideKey(v.id, c.device, c.sub)) ? h.hidden[hideKey(v.id, c.device, c.sub)]! : -1,
          Object.prototype.hasOwnProperty.call(h.hidden, hideKey(v.id, c.device)) ? h.hidden[hideKey(v.id, c.device)]! : -1,
          Object.prototype.hasOwnProperty.call(h.hidden, `${c.device}/${c.sub}`) ? h.hidden[`${c.device}/${c.sub}`]! : -1,
          Object.prototype.hasOwnProperty.call(h.hidden, c.device) ? h.hidden[c.device]! : -1,
        );
        if (hiddenAt >= askedAt) continue;
        const dev = deviceLabelOf(inner, ws, c.device, c.sub);
        const info = memberOf(c.sub);
        const code = deviceVerifyCode(c.device);
        // Far-future timestamps (> now + 5m) sort strictly behind real-clock asks (sortAt = 0) so a skewed or
        // adversarial signer can never starve legitimate requests, while keeping exact signed `at: askedAt` for hidePrompt.
        const future = askedAt > skewMax;
        const shownAt = future ? nowSec : askedAt;
        rows.push({
          sortAt: future ? 0 : askedAt,
          row: {
            workspace: ws, workspaceName: workspaceName(inner, ws), vault: v.id, vaultName: v.name, device: c.device,
            sub: c.sub, box: c.box,
            deviceText: deviceText(dev),
            ...(code ? { deviceCode: code } : {}),
            ownerName: info.ownerName,
            ...(info.ownerEmail ? { ownerEmail: info.ownerEmail } : {}),
            isOwnDevice: c.sub === self.sub,
            vaultScope,
            vaultItems: (vaultItems ??= Object.values(items(inner, ws, v.id)).filter((i) => !i.deleted).length),
            safeMode: safe,
            at: askedAt, atText: str(stamp(shownAt * 1000, now).ago) ?? "",
          },
        });
      }
    }
  }
  rows.sort((a, b) => b.sortAt - a.sortAt || (a.row.device < b.row.device ? -1 : a.row.device > b.row.device ? 1 : a.row.vault < b.row.vault ? -1 : a.row.vault > b.row.vault ? 1 : 0));
  const out: J[] = [];
  let bytes = 2; // "[]"
  for (const r of rows) {
    if (out.length >= MAX_VAULT_ASKS_SHOWN) break;
    const cost = utf8(JSON.stringify(r.row)).length + (out.length > 0 ? 1 : 0);
    if (out.length > 0 && bytes + cost > MAX_VAULT_ASKS_BYTES) break;
    bytes += cost;
    out.push(r.row);
  }
  return out;
}

/// The `vaults` topic.
export function vaultsView(inner: Inner, ws: string): J {
  const h = held(inner, ws);
  const lock = lockOf(inner, ws);
  const m = mem(inner);
  const sub = inner.workspaces.owner(ws);
  const memberOf = memberInfoOf(inner, ws);
  const nameOf = (s: string) => memberOf(s).ownerName;
  const stationName = new Map(stationsOf(inner, ws).map((s) => [s.id, s.name]));
  const safe = safeMode(inner, ws);
  const clock = clockOf(inner);
  const thisDeviceText = deviceText({ kind: inner.host.appKeys ? "app" : "web", label: prefs.deviceName(inner.data) ?? "" });
  const baseDeviceId = inner.meshNow()?.deviceId() ?? baseOf(inner);
  const baseCode = baseDeviceId ? deviceVerifyCode(baseDeviceId) : "";
  const personalLock = inner.adb.personal();
  const tofuCand = !safe && sub !== null && typeof personalLock.tofuCandidate === "function" ? personalLock.tofuCandidate(sub) : null;
  const thisLockCode = !safe && sub !== null && typeof personalLock.lockRootCode === "function" && personalLock.standing(sub) === "member"
    ? personalLock.lockRootCode(sub)
    : null;
  // Deterministic non-CAS-head downgrade (Opus P0-1 / Astra #5): when Cloud's verified active CAS head differs from
  // this device's pinned root with no verified `recovery_succeeds` or `chain.retire { by: "recovery" }`, downgrade
  // deterministically to Locked (keeping local vaults readable read-only) with a passive account-security notice.
  const nonCas = !safe && sub !== null && typeof personalLock.nonCasHead === "function" ? personalLock.nonCasHead(sub) : null;
  const securityNoticeText = nonCas !== null ? t("core-misc.vault.securityNoticeUnapproved") : null;
  const preMeta = !safe && sub !== null && typeof personalLock.preRegMeta === "function" && personalLock.standing(sub) === "none"
    ? personalLock.preRegMeta(sub)
    : null;
  const preSigner = preMeta !== null ? signerShown(inner) : null;
  const preBox = preMeta !== null ? boxShown(inner, undefined) : null;
  const thisDeviceTofuCode = preMeta !== null && preSigner !== null && typeof preBox === "string"
    ? tofuDeviceCode({ ws, sub: sub!, base: preMeta.base, key: preMeta.key, sign_key: preSigner, box: preBox })
    : null;
  const rawWal = !safe && sub !== null && typeof personalLock.tofuWal === "function" ? personalLock.tofuWal(sub) : null;
  const pinnedForWal = rawWal !== null && sub !== null ? personalLock.pinnedOf(sub) : [];
  const recKeep = !safe && sub !== null && typeof personalLock.tofuRecoveryKeep === "function"
    ? personalLock.tofuRecoveryKeep(sub, ws)
    : null;
  const validWal =
    rawWal !== null
    && sub !== null
    && personalLock.standing(sub) !== "replaced"
    && (pinnedForWal.length === 0 || entryHash(pinnedForWal[0]!) === rawWal.root)
      ? rawWal
      : null;
  const setupPending: "resume" | "other_workspace" | "confirm_recovery" | "confirm_recovery_unverified" | undefined =
    recKeep !== null
      ? (recKeep.status === "unverified" ? "confirm_recovery_unverified" : "confirm_recovery")
      : validWal === null
        ? undefined
        : validWal.ws === ws
          ? "resume"
          : "other_workspace";
  // (no safe mode, a station that keeps no vault for want of it is one from before: every station now keeps a vault by
  // its members' own locks, station/src/cloud/vault-lock.ts; said as old, never as safe mode wanting)
  // (only of stations the workspace has now: one taken out stays in `refused`, nothing reading it again to say otherwise)
  const refusedRows = Object.entries(h.refused).filter(([id]) => stationName.has(id)).map(([id, code]) => ({ station: id, name: stationName.get(id) ?? "", code: !safe && code === "vault_needs_lock" ? "station_old" : code }));
  // (`locked`: whether the workspace is in safe mode, as the `lock` topic says it; the vault is encrypted either way)
  const base = {
    ...(sub !== null && personalLock.standing?.(sub) === "member" ? { ownDeviceCount: personalLock.chain?.(sub)?.devices.size } : {}),
    available: able(inner), locked: safe && !(lock instanceof CoreError), canSign: false, setUp: false, vaults: [] as J[], requests: [] as J[], refused: refusedRows,
    ...(baseCode ? { thisDeviceCode: baseCode } : {}),
    thisDeviceText,
    ...(thisDeviceTofuCode ? { thisDeviceTofuCode } : {}),
    ...(thisLockCode ? { thisLockCode } : {}),
    ...(securityNoticeText !== null ? { securityNoticeText, lockedReason: "unverified_new_root" } : {}),
    ...(setupPending !== undefined ? { setupPending } : {}),
    ...(tofuCand !== null ? {
      tofuCandidate: {
        genesis: tofuCand.genesis,
        head: tofuCand.head,
        initiatorBase: tofuCand.initiatorBase,
        initiatorLabel: tofuCand.initiatorLabel,
        lockCode: tofuCand.lockCode,
        lockCodeDigest: tofuCand.lockCodeDigest,
        allStationsAnswered: tofuCand.allStationsAnswered,
        multipleCandidates: tofuCand.multipleCandidates,
      },
    } : {}),
  };
  const plainItems = Object.values(h.plain).filter((i) => !i.deleted);
  const requestRow = (r: Request, itemName: string | null, vaultName: string, lasts: Scope) => ({
    id: r.id, vault: r.vault, vaultName, item: r.item, itemName, lasts,
    session: r.session, chat: r.chat, station: h.asked[r.id] ?? null, mode: r.mode, reason: r.reason, command: r.command ?? null, hosts: r.hosts ?? [], at: r.at, ...(r.timeout ? { timeoutKind: r.timeout.kind, timeoutSeconds: r.timeout.seconds } : {}),
    howText: r.browse !== undefined ? "" : r.describe ? describeText(itemName ?? r.describe.was.name, { name: r.describe.name, about: r.describe.about, wasAbout: r.describe.was.about }) : r.save?.about ? aboutText(r.save.about) : howText(r.mode, r.hosts ?? []),
    // A secret an agent asks to keep: what kind, the account it is for, whether the person types it in.
    ...(r.save ? { save: { kind: r.save.kind, ...(r.save.username ? { username: r.save.username } : {}), ...(r.save.filename ? { filename: r.save.filename } : {}), ...(r.save.typed ? { typed: true } : {}), ...(r.save.oauth ? { oauth: r.save.oauth } : {}), ...(r.save.vaultName ? { vaultName: r.save.vaultName } : {}), ...(r.save.shared ? { shared: true } : {}) } } : {}),
    // An item to rename or say what it is: its name and about as they would be (and its about as it was).
    ...(r.describe ? { describe: { name: r.describe.name, about: r.describe.about, wasAbout: r.describe.was.about } } : {}),
    // An item to delete.
    ...(r.remove ? { remove: true } : {}),
    ...(r.browse !== undefined ? { browse: r.browse } : {}),
    ...(r.cross !== undefined ? { cross: r.cross } : {}),
    // The station offers sharing its grant with the owner's other chats there (`vault.approve` with `mine`).
    ...(mineOffered(r) ? { mine: true, ...(r.mine !== true ? { mineAsk: true } : {}) } : {}),
  });
  const personal = t("core-misc.vault.personal");
  // Security mode on and its lock not checking out here: no plain library and nothing signed (a lock that does not
  // check out is never taken for one turned off). No words of its own: the page's not-signer card, whose press leads
  // to 安全 where the lock's state is said (its message is the core's own English, never a person's words).
  if (lock instanceof CoreError && safe) return { ...base, locked: true, ...statusWords([], []) };
  // No safe mode and this device not on its person's own lock (another device of theirs approves it) or that lock
  // replaced: nothing signed here; the page offers being approved (or going on as the one that replaced it).
  if (lock instanceof CoreError) return { ...base, ...statusWords([], []) };
  const self = me(lock, signerShown(inner));
  const vouched = certs(inner, ws, lock);
  const mine = self ? vouched.find((c) => c.device === self.device && c.sub === self.sub) : undefined;
  const myDeviceId = self?.device ?? baseDeviceId;
  const thisDeviceCode = myDeviceId ? deviceVerifyCode(myDeviceId) : "";
  const deviceRow = (device: string, devSub: string, at: number) => {
    const info = memberOf(devSub);
    const dev = deviceLabelOf(inner, ws, device, devSub);
    return {
      device,
      deviceText: deviceText(dev),
      deviceCode: deviceVerifyCode(device),
      ownerName: info.ownerName,
      ...(info.ownerEmail ? { ownerEmail: info.ownerEmail } : {}),
      current: self !== null && device === self.device && devSub === self.sub,
      at,
      atText: str(stamp(at * 1000, clock).ago) ?? "",
    };
  };
  const nowSec = Math.floor(clock.now / 1000);
  const skewMax = nowSec + ASK_FUTURE_SKEW_S;
  const wsMemberSubs = new Set<string>(
    arr(get(workspaceView(inner, ws), "members"))
      .map((m) => str(get(m, "sub")))
      .filter((s): s is string => s !== null && s !== ""),
  );
  if (wsMemberSubs.size === 0) {
    for (const s of lock.members.keys()) if (s !== "") wsMemberSubs.add(s);
  }
  const vaults = Object.values(h.vaults)
    // (one waiting to be keyed anew too, where this device holds a key of it: readAs)
    .flatMap((v) => {
      if (v.deleted || sub === null || !v.members.includes(sub)) return [];
      const readLock = readAs(inner, ws, lock, v, self);
      return readLock !== null ? [{ v, readLock }] : [];
    })
    .sort((a, b) => (a.v.name < b.v.name ? -1 : a.v.name > b.v.name ? 1 : a.v.id < b.v.id ? -1 : 1))
    .map(({ v, readLock }) => {
      const keyed = new Map(v.keys.map((k) => [k.cert.device, k.cert.box]));
      const all = Object.values(items(inner, ws, v.id)).filter((i) => !i.deleted);
      const isWs = v.scope === "workspace";
      const manages = sub !== null && canManage(lock, v, sub);
      const keySubOf = (cert: BoxCert): string => {
        const owners = certOwners(lock, cert, true);
        const preferred = owners.find((s) => v.members.includes(s)) ?? owners[0];
        if (preferred !== undefined) return preferred;
        if (readLock !== null) {
          const ro = certOwners(readLock, cert, true);
          const rp = ro.find((s) => v.members.includes(s)) ?? ro[0];
          if (rp !== undefined) return rp;
        }
        return lock.devices.get(cert.device)?.sub ?? readLock?.devices.get(cert.device)?.sub ?? stateOf(inner, ws).devices.get(cert.device)?.sub ?? "";
      };
      const keySubs = v.keys.map((k) => keySubOf(k.cert));
      const authorizedDevices = v.keys
        .map((k, idx) => deviceRow(k.cert.device, keySubs[idx]!, k.cert.at))
        .sort((a, b) => Number(b.current) - Number(a.current) || b.at - a.at || (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
      const pendingVouched = vouched.filter((c) => v.members.includes(c.sub) && keyed.get(c.device) !== c.box);
      const pendingDevices = pendingVouched
        .map((c) => ({ ...deviceRow(c.device, c.sub, c.at), sub: c.sub, box: c.box }))
        .sort((a, b) => b.at - a.at || (a.device < b.device ? -1 : a.device > b.device ? 1 : a.sub < b.sub ? -1 : a.sub > b.sub ? 1 : a.box < b.box ? -1 : a.box > b.box ? 1 : 0));
      const isKeyedHere = self !== null && mine !== undefined && mine.box === boxShown(inner, mine) && v.keys.some((k) => k.cert.device === self.device && k.cert.box === mine.box);
      const keyedMemberSubs = new Set<string>();
      for (let idx = 0; idx < v.keys.length; idx++) {
        const k = v.keys[idx]!;
        const devSub = keySubs[idx]!;
        if (self !== null && devSub === self.sub && k.cert.device === self.device && !isKeyedHere) continue;
        if (devSub) keyedMemberSubs.add(devSub);
      }
      const approverSubs = isWs ? approversOfVault(lock, vouched, v, !isKeyedHere && self !== null ? self : null) : null;
      const myAsk = !isKeyedHere && self !== null && mine !== undefined ? vaultAsked(lock, h, ws, v.id, mine) : null;
      const askedTo = myAsk?.to;
      const pendingBySub = new Map<string, number>();
      for (const c of pendingVouched) pendingBySub.set(c.sub, (pendingBySub.get(c.sub) ?? 0) + 1);
      let joinRequests: J[] | undefined;
      let unjoinedCount: number | undefined;
      if (isWs) {
        let unjoined = 0;
        for (const wsSub of wsMemberSubs) {
          if (!v.members.includes(wsSub)) unjoined++;
        }
        unjoinedCount = unjoined;
        if (manages) {
          const rawJoins = h.joins?.[v.id];
          if (isObject(rawJoins)) {
            const reqRows: { sortAt: number; row: J }[] = [];
            for (const j of Object.values(rawJoins)) {
              if (
                j === undefined
                || j.ws !== ws
                || j.vault !== v.id
                || j.state !== "pending"
                || v.members.includes(j.sub)
                || !lock.members.has(j.sub)
                || joinAskOk(lock, j) !== null
              ) continue;
              const floor = joinDismissFloor(lock, h, v, v.id, j.sub);
              if (j.at <= floor) continue;
              const info = memberOf(j.sub);
              const dev = deviceLabelOf(inner, ws, j.device, j.sub);
              const future = j.at > skewMax;
              const shownAt = future ? nowSec : j.at;
              reqRows.push({
                sortAt: future ? 0 : j.at,
                row: {
                  sub: j.sub,
                  name: info.ownerName,
                  ...(info.ownerEmail ? { email: info.ownerEmail } : {}),
                  device: j.device,
                  deviceText: deviceText(dev),
                  deviceCode: deviceVerifyCode(j.device),
                  box: j.box,
                  sig: j.sig.sig,
                  at: j.at,
                  atText: str(stamp(shownAt * 1000, clock).ago) ?? "",
                },
              });
            }
            reqRows.sort((a, b) => b.sortAt - a.sortAt || (a.row.sub < b.row.sub ? -1 : a.row.sub > b.row.sub ? 1 : 0));
            if (reqRows.length > 0) joinRequests = reqRows.slice(0, MAX_JOIN_REQUESTS_SHOWN).map((r) => r.row);
          }
        }
      }
      return {
        id: v.id, name: v.name, owner: v.owner, ownerName: nameOf(v.owner), mine: v.owner === sub,
        scope: isWs ? "workspace" : "personal",
        manages,
        members: v.members.map((s) => {
          const pendingForSub = pendingBySub.get(s) ?? 0;
          const info = memberOf(s);
          const isSelf = sub !== null && s === sub;
          return {
            sub: s,
            name: info.ownerName,
            ...(isWs && info.ownerEmail ? { email: info.ownerEmail } : {}),
            keyed: keyedMemberSubs.has(s),
            ...(approverSubs !== null && approverSubs.has(s) ? { approves: true } : {}),
            ...(isSelf ? { self: true } : {}),
            ...(pendingForSub > 0 ? { pendingDevices: pendingForSub } : {}),
          };
        }),
        station: hostOf(inner, ws, v.id), stationName: stationName.get(hostOf(inner, ws, v.id)) ?? "",
        items: all.length, devices: v.keys.length, open: unlocked(inner, ws, v),
        // Whether this device has a key to it; members' devices set up since that have none yet (its owner's device gives
        // them the key as it next has it in hand, or as asked: addDevice).
        // (by the box key kept here too: a certificate naming one made anew since is not this device's key, FB-51)
        keyed: isKeyedHere,
        missing: pendingDevices.length,
        recoverable: v.recovery !== undefined, lasts: v.lasts ?? "chat",
        authorizedDevices,
        pendingDevices,
        ...(joinRequests !== undefined ? { joinRequests } : {}),
        ...(unjoinedCount !== undefined ? { unjoinedCount } : {}),
        ...(askedTo !== undefined ? { askedTo } : {}),
        ...(isWs && !isKeyedHere && mem(inner).askFallback.has(`${ws}/${v.id}`) ? { askFallback: true } : {}),
        // (said only while it waits to be keyed anew: a row that does not wait is as it was)
        ...(waitingAs(inner, ws, lock, v) !== null ? { waits: waitsOn(inner, ws, v) } : {}),
      };
    });
  const memberVaultIds = new Set(vaults.map((v) => v.id));
  const availableWorkspaceVaults = Object.values(h.discoverable ?? {})
    .filter((entry) => entry.from.length > 0 && validDiscoverable(ws, entry.summary) && !memberVaultIds.has(entry.summary.id) && !h.vaults[entry.summary.id]?.deleted)
    .sort((a, b) => (a.summary.id < b.summary.id ? -1 : a.summary.id > b.summary.id ? 1 : 0))
    .slice(0, MAX_DISCOVERABLE_SHOWN)
    .map(({ summary: d }) => {
      const ownJoin = sub !== null ? h.joins?.[d.id]?.[sub] : undefined;
      const floor = sub !== null ? joinDismissFloor(lock, h, undefined, d.id, sub) : -1;
      const requested = ownJoin !== undefined
        && ownJoin.ws === ws
        && ownJoin.vault === d.id
        && ownJoin.state === "pending"
        && joinAskOk(lock, ownJoin) === null
        && ownJoin.at > floor;
      const shownAt = requested ? (ownJoin.at > skewMax ? nowSec : ownJoin.at) : 0;
      return {
        id: d.id,
        name: d.name,
        ownerName: nameOf(d.owner),
        memberCount: d.memberCount,
        requested,
        ...(requested ? { requestedAt: ownJoin.at, requestedAtText: str(stamp(shownAt * 1000, clock).ago) ?? "" } : {}),
      };
    });
  // (a secret to keep is told only to whom it is for: it may be meant for no vault yet; none of the plain library's, which
  // safe mode on has none of)
  const setUp = mine !== undefined && mine.box === boxShown(inner, mine);
  const box = boxShown(inner, mine);
  const plain = plainMode(inner, ws);
  let activeVaults: Vault[] | undefined;
  const activeMemberVaults = (): Vault[] =>
    (activeVaults ??= self === null ? [] : Object.values(h.vaults).filter((v) => !v.deleted && trusted(lock, v) && v.members.includes(self.sub)));
  let browseCache: BrowseCandidates | undefined;
  const browseCounts = (): { browseWorkspaces: number; browseItems: number; noKey?: true } => {
    const cands = (browseCache ??= browseCandidates(inner, ws));
    const browseItems = cands.workspaces.reduce((n, w) => n + w.items.length, 0);
    return {
      browseWorkspaces: cands.workspaces.length,
      browseItems,
      ...(browseItems === 0 && cands.unkeyedWorkspaces > 0 && cands.unreadWorkspaces === 0 ? { noKey: true as const } : {}),
    };
  };
  const requests = Object.values(h.requests)
    .filter((r) => r.status === "pending" && r.vault !== PLAIN && (r.save !== undefined || r.browse !== undefined || r.cross !== undefined || (h.vaults[r.vault] !== undefined && !h.vaults[r.vault]!.deleted && sub !== null && h.vaults[r.vault]!.members.includes(sub))))
    .sort((a, b) => a.at - b.at)
    .map((r) => {
      if (r.browse !== undefined) {
        return { ...requestRow(r, null, personal, "chat"), ...browseCounts() };
      }
      if (r.cross !== undefined) {
        const srcWs = r.cross.workspace;
        const otherOwner = inner.workspaces.owner(srcWs);
        const hA = held(inner, srcWs);
        const listingA = items(inner, srcWs, r.vault)[r.item]?.listing;
        const lockA = lockOf(inner, srcWs);
        const selfA = lockA instanceof CoreError ? null : me(lockA, signerShown(inner));
        const vA = hA.vaults[r.vault];
        // (this device's box key, while not read yet, as an earlier run read it or its certificate there names it: `boxShown`)
        const box = lockA instanceof CoreError || selfA === null ? undefined : boxShown(inner, certHere(lockA, hA, selfA.device, selfA.sub));
        // (that workspace's lock not read from the device yet: neither keyed nor not, `lockUnread`)
        const crossNoKey = !lockUnread(inner, srcWs) && (
          otherOwner === null ||
          lockA instanceof CoreError ||
          self === null ||
          selfA === null ||
          selfA.sub !== otherOwner ||
          box === null ||
          box === undefined ||
          vA === undefined ||
          vA.deleted ||
          vA.scope === "workspace" ||
          vA.owner !== otherOwner ||
          readAs(inner, srcWs, lockA, vA, selfA) === null ||
          !vA.keys.some((k) => k.cert.device === selfA.device && k.cert.box === box));
        return {
          ...requestRow(r, listingA?.name ?? null, r.cross.vaultName, listingA?.lasts ?? vA?.lasts ?? "chat"),
          ...(crossNoKey ? { noKey: true } : {}),
        };
      }
      const listing = items(inner, ws, r.vault)[r.item]?.listing;
      const isSave = r.save !== undefined || r.describe !== undefined || r.remove !== undefined;
      const noKey = !plain && vaultNoKey(lock, h, self, mine, box, r, isSave, activeMemberVaults);
      return {
        ...requestRow(r, r.save?.name ?? r.describe?.was.name ?? r.remove?.name ?? listing?.name ?? null, h.vaults[r.vault]?.name ?? personal, listing?.lasts ?? h.vaults[r.vault]?.lasts ?? "chat"),
        ...(notHere(r, self?.device ?? null, box ?? null) ? { notHere: true } : {}),
        ...(noKey ? { noKey: true } : {}),
      };
    });
  // What is left of the plain library from before security mode, to be moved into the person's vault.
  // (no signer here for a reason of its own: its words, and the press that ends it where one does)
  const why = self === null ? whyNot(inner, ws) : null;
  // (no safe mode, their own lock begun nowhere yet: 开启 begins it with this device on it, `Vaults.setup`)
  const begins = self === null && why === null && able(inner) && personalNone(inner, ws);
  const hasRecovery = self !== null && vouched.some((c) => c.sub === self.sub && typeof c.recovery === "string");
  const recoveryLost =
    self !== null
    && Object.values(h.vaults).some(
      (v) =>
        !v.deleted
        && v.scope !== "workspace"
        && v.owner === self.sub
        && v.epoch > 0
        && (trusted(lock, v) || waitingAs(inner, ws, lock, v) !== null)
        && (
          v.recovery === undefined
          || (
            (typeof v.recoveryPub === "string" || typeof v.recoveryEpoch === "number")
            && resolveVaultRecovery(v, h, lock) === undefined
          )
        ),
    );
  // Also suppress duplicate workspace-vault creation when a station reports an existing workspace vault via discovery.
  const hasWorkspaceVault =
    Object.values(h.vaults).some((v) => !v.deleted && v.scope === "workspace" && (trusted(lock, v) || waitingAs(inner, ws, lock, v) !== null))
    || availableWorkspaceVaults.length > 0;
  const canCreateWorkspace = setUp && self !== null && isWorkspaceAdmin(lock, self.sub) && !hasWorkspaceVault;
  const myRoot = self !== null ? currentPersonalRoot(inner, ws, self.sub) : null;
  const canRecoverReplaced =
    self !== null
    && myRoot !== null
    && Object.values(h.vaults).some(
      (v) =>
        isReplaceRecoveryCandidate(inner, ws, lock, self.sub, myRoot, v)
        || hasUnfinishedReanchor(inner, ws, lock, self.sub, myRoot, h, v),
    );
  return {
    ...base,
    ...(thisDeviceCode ? { thisDeviceCode } : {}),
    canSign: nonCas === null && (self !== null || begins), ...(why !== null ? { stateText: why.text, ...(why.confirm ? { confirmText: t("core-misc.vault.confirm") } : {}) } : {}), setUp, canCreateWorkspace, ...(hasRecovery ? { hasRecovery: true } : {}), ...(recoveryLost ? { recoveryLost: true } : {}), ...(canRecoverReplaced ? { canRecoverReplaced: true } : {}), ...(availableWorkspaceVaults.length > 0 ? { availableWorkspaceVaults } : {}), vaults, requests, ...statusWords(vaults, requests), ...(plainItems.length > 0 ? { plainLeft: plainItems.length } : {}),
  };
}

const clockOf = (inner: Inner) => {
  const now = inner.host.nowMs();
  return { now, offsetMin: inner.host.utcOffsetMin(now) };
};

/// A vault's uses (any station's, for the plain library), the latest first, as the pages show them.
/// For a personal vault, also merges cross-workspace uses from other same-account workspaces.
function usesOf(inner: Inner, ws: string, vault: string): J[] {
  const h = held(inner, ws);
  const clock = clockOf(inner);
  const combined: (Use & { station: string; workspace?: string; workspaceName?: string })[] = Object.entries(h.uses)
    .filter(([k]) => k.slice(k.indexOf("/") + 1) === vault)
    .flatMap(([k, list]) => list.map((u) => ({ ...u, station: k.slice(0, k.indexOf("/")) })));
  const v = h.vaults[vault];
  const ownerSub = inner.workspaces?.owner(ws) ?? null;
  if (v !== undefined && v.scope !== "workspace" && ownerSub !== null && v.owner === ownerSub) {
    for (const [otherWs] of inner.workspaces.owned()) {
      if (otherWs === ws) continue;
      const crossUses = held(inner, otherWs).crossUses;
      if (!isObject(crossUses)) continue;
      const otherName = workspaceName(inner, otherWs);
      for (const [st, list] of Object.entries(crossUses)) {
        for (const u of list ?? []) {
          if (u.sourceWorkspace === ws && u.sourceVault === vault) {
            combined.push({
              item: u.item,
              at: u.at,
              session: u.session,
              station: st,
              chatTitle: u.chatTitle ?? null,
              mode: u.mode,
              command: u.command ?? null,
              hosts: u.hosts ?? [],
              denied: u.denied === true,
              workspace: otherWs,
              workspaceName: otherName,
            });
          }
        }
      }
    }
  }
  return combined
    .sort((a, b) => b.at - a.at)
    .map((u) => ({
      item: u.item, at: stamp(u.at * 1000, clock), session: u.session, station: u.station, chatTitle: u.chatTitle, mode: u.mode, command: u.command, hosts: u.hosts,
      // how, in a line: the command it ran (and its way), else how it was given
      howText: typeof u.command === "string" && u.command !== "" ? `${u.command} · ${modeText(u.mode)}` : howText(u.mode, u.hosts ?? []),
      ...(u.denied ? { denied: true } : {}),
      ...(u.workspace !== undefined ? { workspace: u.workspace, workspaceName: u.workspaceName } : {}),
    }));
}

/// The `vaultUses` topic.
export function usesView(inner: Inner, ws: string, vault: string, item: string): J {
  return { item, uses: usesOf(inner, ws, vault).filter((u) => u.item === item).map(({ item: _, ...u }) => u) };
}

/// The last use of each item of a vault (granted ones only: a refusal is no use).
function lastUses(inner: Inner, ws: string, vault: string): Map<string, J> {
  const last = new Map<string, J>();
  for (const u of usesOf(inner, ws, vault)) if (!u.denied && !last.has(u.item)) last.set(u.item, (({ item: _, ...rest }) => rest)(u));
  return last;
}

/// The plain library's items, as a vault's (their fields only when opened).
function plainItemsView(inner: Inner, ws: string): J {
  const last = lastUses(inner, ws, PLAIN);
  const list = Object.values(held(inner, ws).plain)
    .filter((i) => !i.deleted)
    .map((i) => ({
      id: i.id, version: i.version, at: i.at, name: i.name, kind: i.kind, ...(i.notes ? { about: i.notes } : {}),
      listed: i.listing !== undefined, modes: i.listing?.modes ?? [], hosts: i.listing?.hosts ?? [], env: i.listing?.env ?? null, lasts: i.listing?.lasts ?? null,
      ...(last.has(i.id) ? { lastUse: last.get(i.id) } : {}),
    }))
    .map((r) => ({ ...r, ...itemWords(r, held(inner, ws).plainLasts?.lasts) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  return { vault: PLAIN, name: t("core-misc.vault.personal"), open: true, items: list };
}

/// The `vaultItems` topic: a vault's items, their names once it is unlocked here (else the listing's, if any).
export function itemsView(inner: Inner, ws: string, id: string): J {
  if (id === PLAIN) return plainMode(inner, ws) ? plainItemsView(inner, ws) : { vault: PLAIN, name: "", open: false, items: [] };
  const last = lastUses(inner, ws, id);
  const v = held(inner, ws).vaults[id];
  const lock = lockOf(inner, ws);
  // (one waiting to be keyed anew too, where this device holds a key of it: readAs)
  if (!v || lock instanceof CoreError || readAs(inner, ws, lock, v, me(lock, signerShown(inner))) === null) return { vault: id, name: "", open: false, items: [] };
  const key = keptKey(inner, ws, v);
  const list = Object.values(items(inner, ws, id))
    .filter((i) => !i.deleted)
    .map((i) => {
      let plain: Plain | null = null;
      if (key && i.epoch === v.epoch) {
        try {
          plain = JSON.parse(new TextDecoder().decode(decrypt(key, i.ct, itemContext(ws, id, i.id, i.version, i.epoch)))) as Plain;
        } catch {
          plain = null;
        }
      }
      return {
        id: i.id, version: i.version, at: i.at,
        name: str(plain?.name) ?? i.listing?.name ?? null, kind: str(plain?.kind) ?? i.listing?.kind ?? null,
        ...((str(plain?.notes) || i.listing?.about) ? { about: str(plain?.notes) || i.listing?.about } : {}),
        listed: i.listing !== undefined, modes: i.listing?.modes ?? [], hosts: i.listing?.hosts ?? [], env: i.listing?.env ?? null, lasts: i.listing?.lasts ?? null,
        ...(i.listing?.mine === true ? { mine: true } : {}),
        ...(last.has(i.id) ? { lastUse: last.get(i.id) } : {}),
      };
    })
    .map((r) => ({ ...r, ...itemWords(r, v.lasts) }))
    .sort((a, b) => ((a.name ?? "") < (b.name ?? "") ? -1 : (a.name ?? "") > (b.name ?? "") ? 1 : a.id < b.id ? -1 : 1));
  return { vault: id, name: v.name, open: key !== null, items: list };
}

// ── what a person does ──

/// Workspaces whose `vaults` aggregate view currently depends on `ws` (pending browse or cross-workspace request).
export function dependentVaultWorkspaces(inner: Inner, ws: string): string[] {
  const deps: string[] = [];
  for (const [otherWs] of inner.workspaces.owned()) {
    if (otherWs === ws) continue;
    const reqs = Object.values(held(inner, otherWs).requests);
    const depends = reqs.some(
      (r) => r.status === "pending" && (r.browse !== undefined || r.cross?.workspace === ws),
    );
    if (depends) deps.push(otherWs);
  }
  return deps;
}

export function forgetWorkspace(inner: Inner, ws: string): void {
  const m = mems.get(inner);
  if (!m) return;
  m.askMemo.delete(ws);
  for (const entry of m.askMemo.values()) entry.browseMemo = undefined;
}

export function forgetAccount(inner: Inner): void {
  mems.get(inner)?.askMemo.clear();
}

function run(inner: Inner, c: Of, ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
  const v = new Vaults(inner, c.workspace, ctx);
  const p = (k: string) => str(c.params[k]) ?? "";
  switch (c.name) {
    case "state":
      return Effect.succeed(vaultsView(inner, c.workspace));
    case "lock":
      return Effect.sync(() => {
        const m = mem(inner);
        m.keys.clear();
        m.askMemo.clear();
        inner.store.authGen.bumpAllVaults();
        changed(inner, c.workspace);
        return null;
      });
    case "setupPreview":
      return v.setupPreview();
    case "setup": {
      const snapshotId = str(c.params.snapshotId);
      const rawTrust = Array.isArray(c.params.trustDevices)
        ? (c.params.trustDevices as unknown[])
            .filter((x): x is { base: string; digest: string } => isObject(x) && typeof x.base === "string" && typeof x.digest === "string")
            .map((x) => ({ base: x.base, digest: x.digest }))
        : undefined;
      return v.setup({ ...(snapshotId !== null ? { snapshotId } : {}), ...(rawTrust !== undefined ? { trustDevices: rawTrust } : {}) });
    }
    case "acceptTofu":
      return v.acceptTofu({
        genesis: p("genesis"),
        head: p("head"),
        lockCodeDigest: p("lockCodeDigest"),
      });
    case "rejectTofu":
      return v.rejectTofu(p("genesis"));
    case "revealPendingRecovery":
      return v.revealPendingRecovery();
    case "confirmRecovery":
      return v.confirmRecovery(str(c.params.recoveryId) ?? undefined);
    case "create": {
      const scopeRaw = str(c.params.scope);
      if (scopeRaw !== null && scopeRaw !== "personal" && scopeRaw !== "workspace") {
        return Effect.fail(CoreError.invalid("scope: personal or workspace"));
      }
      const members = Array.isArray(c.params.members) ? c.params.members.filter((x): x is string => typeof x === "string") : undefined;
      return v.create(p("name"), str(c.params.station), {
        ...(scopeRaw ? { scope: scopeRaw } : {}),
        ...(members !== undefined ? { members } : {}),
      });
    }
    case "delete":
      return v.delete(p("vault"));
    case "addDevice":
      return v.addDevice(p("vault"), str(c.params.device), {
        ...(str(c.params.sub) ? { sub: str(c.params.sub)! } : {}),
        ...(str(c.params.box) ? { box: str(c.params.box)! } : {}),
      });
    case "setMembers":
      return v.setMembers(p("vault"), arr(c.params.members).filter((x): x is string => typeof x === "string"));
    case "addMember": {
      const askAt = typeof c.params.askAt === "number" && Number.isSafeInteger(c.params.askAt) && c.params.askAt >= 0 ? c.params.askAt : undefined;
      return v.addMember(p("vault"), p("sub"), {
        ...(askAt !== undefined ? { askAt } : {}),
        ...(str(c.params.askDevice) ? { askDevice: str(c.params.askDevice)! } : {}),
        ...(str(c.params.askBox) ? { askBox: str(c.params.askBox)! } : {}),
        ...(str(c.params.askSig) ? { askSig: str(c.params.askSig)! } : {}),
      });
    }
    case "removeMember":
      return v.removeMember(p("vault"), p("sub"));
    case "requestJoin":
      return v.requestJoin(p("vault"));
    case "cancelJoin":
      return v.cancelJoin(p("vault"));
    case "dismissJoin":
      return v.dismissJoin(p("vault"), p("sub"), typeof c.params.upTo === "number" && Number.isSafeInteger(c.params.upTo) && c.params.upTo >= 0 ? c.params.upTo : null);
    case "ask": {
      if (c.params.vault !== undefined && (typeof c.params.vault !== "string" || c.params.vault === "")) {
        return Effect.fail(CoreError.invalid("vault"));
      }
      if (c.params.to !== undefined && (typeof c.params.to !== "string" || c.params.to === "" || c.params.to.length > 200)) {
        return Effect.fail(CoreError.invalid("to"));
      }
      return v.ask(str(c.params.vault), str(c.params.to));
    }
    case "hidePrompt":
      return v.hidePrompt(
        p("device"),
        typeof c.params.at === "number" ? c.params.at : null,
        str(c.params.vault) || null,
        str(c.params.sub) || null,
      );
    case "prompts":
      return Effect.succeed({ asks: vaultAsks(inner) });
    case "putItem":
      return p("vault") === PLAIN ? v.putPlain(str(c.params.id), c.params.plain, c.params.listing) : v.putItem(p("vault"), str(c.params.id), c.params.plain, c.params.listing);
    case "deleteItem":
      return p("vault") === PLAIN ? v.deletePlain(p("item")) : v.deleteItem(p("vault"), p("item"));
    case "oauthBegin":
      return oauth.begin(inner, c.workspace, p("vault"), p("provider"), p("back"), p("request"));
    case "oauthComplete":
      return oauth.complete(
        inner,
        c.workspace,
        p("query"),
        (vault, plain, listing) => (vault === PLAIN ? v.putPlain(null, plain, listing) : v.putItem(vault, null, plain, listing)),
        (request, token) => v.approve(request, "once", { secret: token }),
      );
    case "open": {
      const declaredVault = typeof c.params.vault === "string" && c.params.vault.length > 0 ? c.params.vault : undefined;
      // (with its fields as its page shows them, and its kind in a word)
      return (held(inner, c.workspace).plain[p("item")] ? v.openPlain(p("item"), declaredVault) : v.open(p("item"), declaredVault)).pipe(
        Effect.map((o) => ({ ...(o as J), shown: shownFields(get(o, "plain")), kindText: kindText(get(get(o, "plain"), "kind")) })),
      );
    }
    case "migrate":
      return v.migrate();
    case "recover":
      return v.recover(p("words"));
    case "browseCandidates":
      return Effect.succeed(browseCandidates(inner, c.workspace));
    case "approve": {
      const selected = Array.isArray(c.params.items)
        ? (c.params.items as unknown[]).filter(
            (x): x is { workspace: string; vault: string; item: string } =>
              isObject(x) && typeof x.workspace === "string" && typeof x.vault === "string" && typeof x.item === "string",
          )
        : undefined;
      if (c.params.mine !== undefined && typeof c.params.mine !== "boolean") return Effect.fail(CoreError.invalid("mine: a boolean"));
      return v.approve(p("request"), (str(c.params.scope) ?? "once") as Scope, c.params.typed, c.params.timeout, str(c.params.vault) ?? undefined, selected, c.params.mine === true);
    }
    case "deny":
      return v.deny(p("request"));
    case "setLasts":
      return v.setLasts(p("vault"), p("lasts"));
    default:
      return Effect.fail(CoreError.invalid(`no vault call ${c.name}`));
  }
}

const KINDS = ["token", "ssh_key", "login", "file", "browser"];
/// The most an item's about may be, its characters (the station's ABOUT_MOST).
const ABOUT_MOST = 2000;
const MODES = ["proxy", "ssh", "env", "file", "browser"];
/// The most a file kept may be, its bytes (the station's FILE_MOST): one credential's file, not a store of files.
const FILE_MOST = 64 * 1024;

/// Why a file's fields are not one (its content its bytes in base64, FILE_MOST of them at most; its name a name), or
/// null.
function fileProblem(fields: Record<string, string>): CoreError | null {
  const bytes = fileBytes(fields.content ?? "");
  if (bytes === null || bytes.length === 0) return CoreError.invalid("a file's content is its bytes in base64");
  if (bytes.length > FILE_MOST) return new CoreError("vault_file_too_big", t("core-misc.vault.fileTooBig", { most: "64 KB" }));
  const name = fields.filename;
  if (name !== undefined && (name.length > 200 || /[/\\\0]/.test(name) || name === "." || name === "..")) return CoreError.invalid("a file's name is a name, not a path");
  return null;
}

/// An item's plaintext as a call gives it: its kind and name, its fields as words.
function plainOf(v: unknown): Plain {
  if (!isObject(v) || !KINDS.includes(v.kind as string) || typeof v.name !== "string") throw CoreError.invalid("plain: {kind: token|ssh_key|login|file|browser, name, fields, domains, notes}");
  const fields: Record<string, string> = {};
  for (const [k, x] of Object.entries(isObject(v.fields) ? v.fields : {})) if (typeof x === "string") fields[k] = x;
  const bad = v.kind === "file" ? fileProblem(fields) : null;
  if (bad !== null) throw bad;
  return { kind: v.kind as Plain["kind"], name: v.name, fields, domains: arr(v.domains).filter((d) => typeof d === "string"), notes: typeof v.notes === "string" ? v.notes : "" };
}

function listingOf(v: unknown): Listing | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObject(v) || typeof v.name !== "string" || !KINDS.includes(v.kind as string)) throw CoreError.invalid("listing: {name, kind, modes, hosts, env?}");
  const modes = arr(v.modes).filter((m) => MODES.includes(m));
  const lasts = SCOPES.find((s) => s === v.lasts);
  const about = typeof v.about === "string" ? v.about.trim() : "";
  if (about.length > ABOUT_MOST) throw new CoreError("vault_about_long", t("core-misc.vault.aboutTooLong", { most: String(ABOUT_MOST) }));
  // `mine`: exactly true, or left out (false or absent: cleared).
  if (v.mine !== undefined && v.mine !== null && typeof v.mine !== "boolean") throw CoreError.invalid("listing: mine is true or absent");
  return { name: v.name, kind: v.kind as Listing["kind"], modes, hosts: arr(v.hosts).filter((x) => typeof x === "string"), ...(typeof v.env === "string" ? { env: v.env } : {}), ...(lasts ? { lasts } : {}), ...(about ? { about } : {}), ...(v.mine === true ? { mine: true as const } : {}) };
}

/// Whether the station offers sharing a request's grant with its owner's other chats (Request `mine`, or `mineAsk`: its
/// item not shared so yet, `approve` sharing it first): a use of an item of an encrypted vault of this workspace, never
/// the plain library's, another workspace's, or one to keep, rename, delete or browse.
function mineOffered(r: Request): boolean {
  return (r.mine === true || r.mineAsk === true) && r.vault !== PLAIN && r.cross === undefined && r.browse === undefined && !r.save && !r.describe && !r.remove && r.mode !== "browse";
}

/// What the person typed in for a secret an agent asked to keep (`typed: {secret, username?}`; a file picked, `{secret:
/// its bytes in base64, filename}`), as the item's fields: as the vault's editor writes them (a token's trimmed, a
/// private key's ending in its line, a password as typed; a login's account the agent's, else the one typed; a file's
/// name the one the agent gave, else its own); undefined when there is no secret in it, why not where a file is not one.
function typedFields(s: Save, typed: unknown): Record<string, string> | CoreError | undefined {
  const secret = isObject(typed) && typeof typed.secret === "string" ? typed.secret : "";
  if (secret.trim() === "") return undefined;
  if (s.kind === "file") {
    const filename = s.filename ?? (isObject(typed) && typeof typed.filename === "string" ? typed.filename.trim() : "");
    const fields = { content: secret, ...(filename ? { filename } : {}) };
    return fileProblem(fields) ?? fields;
  }
  if (s.kind === "token") return { value: secret.trim() };
  if (s.kind === "ssh_key") return { private_key: secret.trim() + "\n", ...(s.public_key ? { public_key: s.public_key } : {}) };
  const username = s.username ?? (isObject(typed) && typeof typed.username === "string" ? typed.username.trim() : "");
  return { ...(username ? { username } : {}), password: secret };
}

export class Vaults {
  readonly #inner: Inner;
  readonly ws: string;
  readonly #ctx: SpanContext | null;

  constructor(inner: Inner, ws: string, ctx: SpanContext | null) {
    this.#inner = inner;
    this.ws = ws;
    this.#ctx = ctx;
  }

  /// `dial`: the person's setup or a write of theirs waits on it (requests.ts `P2P_DIAL`).
  #station(station: string, method: string, path: string, body: unknown, guard?: () => boolean, dial = false) {
    return this.#inner.stations.requests.call(new StationAddr(this.ws, station), method, path, body, { ctx: this.#ctx, ...(guard ? { guard } : {}), ...(dial ? { dial } : {}) });
  }

  #authCap(): AuthCapability {
    return this.#inner.store.authGen.capture();
  }

  #wsCap(trackWsVault = false): WorkspaceCapability {
    return this.#inner.store.authGen.vaultWorkspaceCapability(this.ws, { trackWsVault });
  }

  #vaultCap(id: string): VaultCapability {
    return this.#inner.store.authGen.vaultCapability(this.ws, id);
  }

  #assertCapTarget(cap: VaultCapability, vaultId: string): Effect.Effect<void, CoreError> {
    if (cap.ws !== this.ws || cap.vaultId !== vaultId) {
      return fail("auth_stale", t("core-misc.auth.stale"));
    }
    return Effect.void;
  }

  #stationGuarded(cap: AuthScopeCapability, station: string, method: string, path: string, body: unknown) {
    return cap.guard(this.#station(station, method, path, body, () => cap.isValid()));
  }

  #postDecisionGuarded(cap: AuthScopeCapability, station: string, path: string, body: unknown, requestId: string) {
    return cap.guard(this.#postDecision(station, path, body, requestId, cap));
  }

  /// What every vault call needs: an app keeping keys, the workspace's lock (checked), this app's signing key in it.
  #ready(): Effect.Effect<{ lock: Checked; signer: Signer; self: { device: string; sub: string } }, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      if (!able(inner)) return yield* fail("vault_unavailable", t("core-misc.vault.unavailable"));
      // (pressed at start: by the lock as read from the device, not one naming none of the person's devices yet)
      yield* lockRead(inner, self.ws);
      const lock = lockOf(inner, self.ws);
      if (lock instanceof CoreError) return yield* Effect.fail(lock);
      const signer = yield* Signer.load(inner.host);
      const who = signer ? me(lock, signer.id) : null;
      // (in the lock, signing with this app's key, but put in under this person's name by someone else)
      if (signer && !who && [...lock.devices.values()].some((d) => d.kind === "app" && d.sign_key === signer.id)) return yield* fail("vault_not_own", t("core-misc.vault.notOwn"));
      if (!signer || !who) {
        const why = whyNot(inner, self.ws);
        return yield* (why !== null ? fail(why.code, why.text) : fail("vault_not_signer", t("core-misc.vault.notSigner")));
      }
      return { lock, signer, self: who };
    });
  }

  /// Vault `id` to be changed: one waiting to be keyed anew (`waitingAs`) is refused, saying the station it waits for.
  #vault(lock: Checked, id: string): Effect.Effect<Vault, CoreError> {
    const v = held(this.#inner, this.ws).vaults[id];
    if (!v || v.deleted) return fail("vault_unknown", t("core-misc.vault.unknown"));
    if (trusted(lock, v)) return Effect.succeed(v);
    if (waitingAs(this.#inner, this.ws, lock, v) !== null) return Effect.fail(waitingError(this.#inner, this.ws, v));
    return fail("vault_unknown", t("core-misc.vault.unknown"));
  }

  /// Vault `id` to have an item written in it by this device (`who`): `#vault`, but one waiting to be keyed anew whose
  /// owner this device's person is, its key in hand here, is keyed anew first (`#rekey`, awaited: the key in hand only,
  /// never the box key read for it) and then written in. The lead's decision, 2026-11-14 (the locks' end to end on real
  /// stations: an item opened, so its vault's key in hand and the keying anew set going, then written at once, was
  /// refused `vault_waiting`, telling the owner to wait for their own device). Any other device, or none in hand: as
  /// `#vault` says.
  #writable(
    lock: Checked,
    id: string,
    who: { sub: string; device: string },
    cap: VaultCapability,
  ): Effect.Effect<Vault, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const v = held(inner, self.ws).vaults[id];
      const inHand = v !== undefined && unlocked(inner, self.ws, v);
      if (v !== undefined && !v.deleted && !trusted(lock, v) && canManage(lock, v, who.sub) && inHand && v.keys.some((k) => k.cert.device === who.device) && waitingAs(inner, self.ws, lock, v) !== null) {
        // (a station that takes no write, or none reached, keys nothing anew: waited for a while, whatever came of it,
        // then refused as before, naming it, `vault_waiting`; as Pion's `vault_writable_k`)
        yield* Effect.timeoutOption(Effect.ignore(self.#rekey(v.id, v.seq, cap)), REKEY_WAIT_MS); // timer: a deadline
        yield* cap.assertValid();
      }
      return yield* self.#vault(lock, id);
    });
  }

  /// Vault `id` to be read, and the lock it is read by (`readAs`: one waiting to be keyed anew, as the lock took it).
  #readable(lock: Checked, id: string, self: { device: string }): Effect.Effect<{ v: Vault; as: Checked }, CoreError> {
    const v = held(this.#inner, this.ws).vaults[id];
    const as = v === undefined ? null : readAs(this.#inner, this.ws, lock, v, self);
    if (!v || as === null) return fail("vault_unknown", t("core-misc.vault.unknown"));
    return Effect.succeed({ v, as });
  }

  /// This device's box key, read from the secure storage (the person asked, saying `reason`).
  /// One the system can no longer open (`key_invalidated`) is made anew (`renewBoxKey`), and the person told the way back.
  #boxKey(reason: string): Effect.Effect<Uint8Array, CoreError> {
    const inner = this.#inner;
    return Effect.gen(function* () {
      // (one that could not be read is not none: taken for the dead one's, a key renewed would be said made anew and not be)
      const kept = yield* Effect.mapError(inner.host.storageGet(BOX_PUB), asCoreError);
      const got = yield* Effect.result(inner.host.secureGet!(BOX_KEY, { user: true, reason }));
      if (got._tag === "Failure") {
        if (got.failure.message !== "key_invalidated") return yield* Effect.fail(CoreError.refused(got.failure, "vault_refused"));
        yield* renewBoxKey(inner, kept ? new TextDecoder().decode(kept) : null);
        if (inner.workspaces) for (const [ws] of inner.workspaces.owned()) autoBox(inner, ws);
        return yield* fail("key_invalidated", t("core-misc.vault.keyRenewed"));
      }
      const priv = got.success;
      if (priv === null || priv.length !== 32) return yield* fail("vault_not_set_up", t("core-misc.vault.notSetUp"));
      return priv;
    });
  }

  /// This device's certificate, its box key the one kept here: published anew where the one held names another (the
  /// box key made anew since, `renewBoxKey`, its certificate not published yet), so nothing is sealed to a key this
  /// device no longer has. None where it is not set up.
  #current(lock: Checked, signer: Signer, who: { device: string; sub: string }): Effect.Effect<Vouched | undefined, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const here = certs(inner, self.ws, lock).find((c) => c.device === who.device && c.sub === who.sub);
      if (here === undefined) return undefined;
      const pub = yield* ensureBoxKey(inner);
      if (here.box === pub) return here;
      yield* self.#certify(lock, signer, who);
      return certs(inner, self.ws, lock).find((c) => c.device === who.device && c.sub === who.sub && c.box === pub);
    });
  }

  /// A vault's key: kept unsealed a while, else unsealed with this device's box key (the person asked); `fresh`: asked
  /// even when it is kept (an agent's grant). In hand, it is given on to the members' devices set up since that have
  /// none (`#give`: its owner's device only), unless the call is that giving itself (`give` false).
  #key(
    v: Vault,
    self: { device: string },
    fresh: boolean,
    reason: string,
    give: boolean,
    unsealed: ((priv: Uint8Array) => void) | undefined,
    cap: VaultCapability,
  ): Effect.Effect<Uint8Array, CoreError> {
    const inner = this.#inner;
    const ws = this.ws;
    const self_ = this;
    return Effect.tap(
      Effect.gen(function* () {
        yield* self_.#assertCapTarget(cap, v.id);
        const kept = keptKey(inner, ws, v);
        if (!fresh && kept !== null) {
          yield* cap.assertValid();
          return kept;
        }
        const mine = v.keys.find((k) => k.cert.device === self.device);
        if (!mine) return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
        const priv = yield* self_.#boxKey(reason);
        if (boxPublic(priv) !== mine.cert.box) return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
        const key = yield* Effect.try({ try: () => openSeal(priv, mine.wrapped, keyContext(ws, v.id, v.epoch)), catch: asCoreError });
        // Re-check auth & vault generations after awaiting host unseal: if `vault.lock`, timeout, or
        // workspace auth boundary happened while unsealing, drop the unsealed key and NEVER re-populate `mem(inner).keys`.
        if (!self_.#keep(v, key, cap)) {
          return yield* fail("auth_stale", t("core-misc.auth.stale"));
        }
        unsealed?.(priv);
        // (in hand for what the person does: a vault of theirs waiting to be keyed anew is keyed anew with it now)
        inner.runner.fork(Effect.ignore(self_.rekeyGone(), { log: "Unhandled", message: "vaults keyed anew" }));
        return key;
      }),
      (key) => Effect.sync(() => void (give && inner.runner.fork(Effect.ignore(self_.#give(v.id, v.epoch, key, null, cap), { log: "Unhandled", message: "vault key given" })))),
    );
  }

  /// What runs on vault `id` one at a time, each after the one before: a giving of its key, a keying anew, its items
  /// carried on to its key.
  #giving(id: string) {
    const giving = mem(this.#inner).giving;
    const slot = vaultSlot(this.ws, id);
    let one = giving.get(slot);
    if (one === undefined) giving.set(slot, (one = Semaphore.makeUnsafe(1)));
    return one.withPermits(1);
  }

  /// The members' devices set up (their box certificates the lock vouches for) that vault `v` has no key for (or
  /// `device` alone, optionally narrowed to `target.sub` / `target.box`). When `v.keys` already holds a key for
  /// `device` whose `box` still matches a current valid member cert, keep it (never oscillate between two colliding
  /// members' boxes on the same device ID); when an existing `device`'s `box` rotated, only update it for a cert
  /// sharing a vault-member owner with the existing key.
  /// Returns true when `c.sub` on a shared workspace vault has an existing key in `v.keys` that no longer validates
  /// under `c.sub`'s current root in `lock`, and no verified `recovery_succeeds` / `chain.retire { successor }` path
  /// links that prior root to `c.sub`'s current root (Astra #2). Automatic `giveKept -> #give` (`device === null`)
  /// refuses to auto-seal across an unverified root change; an admin must explicitly confirm `(member, device, box, vault)`.
  #isUnverifiedCrossRootMember(lock: Checked, v: Vault, memberSub: string): boolean {
    if (safeMode(this.#inner, this.ws)) return false;
    if (v.scope !== "workspace") return false;
    const mySub = this.#inner.workspaces.owner(this.ws);
    if (memberSub === mySub) return false;
    // 1. If `memberSub` ALREADY has at least one active or same-root-revoked key on `curRoot` in `v.keys`,
    // `curRoot` is already authorized on this vault — never block them (prevents cross-member DoS and allows
    // same-root device revocation + adding a new device).
    for (const k of v.keys) {
      if (rules.cert_ok_js(lock, k.cert, false, rulesCrypto) === null && certOwners(lock, k.cert, false).includes(memberSub)) {
        return false;
      }
      if (rules.cert_ok_js(lock, k.cert, true, rulesCrypto) === null && certOwners(lock, k.cert, true).includes(memberSub)) {
        return false;
      }
    }
    // 2. Collect keys in `v.keys` that fail BOTH active and same-root-revoked validation under `lock`.
    const crossRootKeys = v.keys.filter((k) => {
      if (rules.cert_ok_js(lock, k.cert, false, rulesCrypto) === null) return false;
      if (rules.cert_ok_js(lock, k.cert, true, rulesCrypto) === null) return false;
      return true;
    });
    if (crossRootKeys.length === 0) return false;
    const h = held(this.#inner, this.ws);
    const curChain = h.memberChains?.[memberSub];
    const curFolded = Array.isArray(curChain) && curChain.length > 0 ? checkChain(curChain, memberSub) : null;
    if (curFolded === null || !curChain || curChain.length === 0) return true;
    // Also recognize same-root revoked devices on `curChain` (since `personalChecked` only places active devices
    // into `lock.devices`): if `memberSub` already had a device on `curChain` in `v.keys`, `curRoot` is already
    // authorized on this vault (allows same-root device revoke + add with zero cross-member DoS).
    const chainEverHadSigner = (entries: readonly Entry[], signerKey: string): boolean =>
      entries.some((e) => {
        const b = e.body as J;
        const dev = e.kind === "genesis" ? (b?.device as J) : e.kind === "device" ? b : null;
        if (!isObject(dev)) return false;
        return dev.sign_key === signerKey || dev.key === signerKey;
      });
    for (const k of crossRootKeys) {
      const sk = k.cert.sig?.key;
      if (typeof sk === "string" && chainEverHadSigner(curChain, sk)) return false;
    }
    const curRoot = entryHash(curChain[0]!);
    const wsTag = recoveryWsTag(memberSub, this.ws);
    const curPub = curFolded.recoveryPubs?.[wsTag];
    const curGenPub = curFolded.genesisRecoveryPub;
    const curSucceeds = new Set((curFolded.recoverySucceeds?.[wsTag] ?? []).map((s) => s.root));
    const allPaths = h.memberChainPaths ?? {};
    const myPaths = allPaths[memberSub] ?? [];
    const chainHasSigner = (folded: ReturnType<typeof checkChain>, signerKey: string): boolean =>
      folded !== null
      && [...folded.devices.values()].some(
        (d) => d.sign_key === signerKey || (Array.isArray(d.sign_keys) && d.sign_keys.includes(signerKey)),
      );
    for (const k of crossRootKeys) {
      const signerKey = k.cert.sig?.key;
      if (typeof signerKey !== "string") return true;
      // Check if `k.cert` matches `memberSub`'s prior chains in `memberChainPaths[memberSub]`.
      let attributedToMe = false;
      let verified = false;
      for (const pChain of myPaths) {
        if (!Array.isArray(pChain) || pChain.length === 0) continue;
        const pFolded = checkChain(pChain, memberSub);
        if (!chainHasSigner(pFolded, signerKey)) continue;
        const pRoot = entryHash(pChain[0]!);
        attributedToMe = true;
        if (pRoot === curRoot) {
          verified = true;
          break;
        }
        if (pFolded!.retired === true && pFolded!.retiredBy === "recovery" && pFolded!.successor === curRoot) {
          verified = true;
          break;
        }
        if (
          curSucceeds.has(pRoot)
          && (
            (typeof curPub === "string" && pFolded!.recoveryPubs?.[wsTag] === curPub)
            || (typeof curGenPub === "string" && pFolded!.genesisRecoveryPub === curGenPub)
          )
        ) {
          verified = true;
          break;
        }
      }
      if (attributedToMe) {
        if (!verified) return true;
        continue;
      }
      // Not matched in `memberChainPaths[memberSub]`: only exempt if positively attributed to ANOTHER member's
      // `memberChains[otherSub]` (e.g. same-root revoked device) or `memberChainPaths[otherSub]`; otherwise fail closed
      // (even when `memberChainPaths` is empty on a new admin device).
      let attributedToOther = false;
      for (const [otherSub, oChain] of Object.entries(h.memberChains ?? {})) {
        if (otherSub === memberSub || !Array.isArray(oChain) || oChain.length === 0) continue;
        if (checkChain(oChain, otherSub) !== null && chainEverHadSigner(oChain, signerKey)) {
          attributedToOther = true;
          break;
        }
      }
      if (!attributedToOther) {
        for (const [otherSub, oPaths] of Object.entries(allPaths)) {
          if (otherSub === memberSub || !Array.isArray(oPaths)) continue;
          for (const oChain of oPaths) {
            if (!Array.isArray(oChain) || oChain.length === 0) continue;
            if (chainHasSigner(checkChain(oChain, otherSub), signerKey)) {
              attributedToOther = true;
              break;
            }
          }
          if (attributedToOther) break;
        }
      }
      if (!attributedToOther) return true;
    }
    return false;
  }

  #missing(lock: Checked, v: Vault, device: string | null, target?: { sub?: string; box?: string }): Vouched[] {
    const memberCerts = certs(this.#inner, this.ws, lock).filter((c) => v.members.includes(c.sub));
    const existingByDev = new Map(v.keys.map((k) => [k.cert.device, k.cert]));
    const candidates: Vouched[] = [];
    for (const c of memberCerts) {
      if (device !== null && c.device !== device) continue;
      if (target?.sub !== undefined && c.sub !== target.sub) continue;
      if (target?.box !== undefined && c.box !== target.box) continue;
      // Astra #2: automatic `giveKept -> #give` (`device === null`) NEVER auto-seals shared workspace vault keys across
      // an unverified personal-lock root change; require explicit admin confirmation via `vault.addDevice`.
      if (device === null && this.#isUnverifiedCrossRootMember(lock, v, c.sub)) continue;
      const existing = existingByDev.get(c.device);
      if (existing === undefined) {
        candidates.push(c);
        continue;
      }
      if (existing.box === c.box) continue;
      // If `existing` already matches ANY current valid member cert on this device, keep `existing` so two members
      // sharing a device ID never oscillate `#give`.
      if (memberCerts.some((m) => m.device === c.device && m.box === existing.box)) continue;
      // Box rotation on an already-keyed device: only replace when the new cert shares a vault-member owner with the
      // existing key (matches `rules/src/vault/vault.mbt` same-epoch replacement rule with `ever = true`).
      if (certOwners(lock, existing, true).some((sub) => v.members.includes(sub) && sub === c.sub)) {
        candidates.push(c);
      }
    }
    return uniqueByDevice(candidates);
  }

  /// Vault `id`'s key (of `epoch`, unsealed here) sealed for the members' devices set up since it was keyed (or
  /// `device` alone): its next version, which its owner signs (another member's device gives none). How many it gave.
  #give(
    id: string,
    epoch: number,
    key: Uint8Array,
    device: string | null,
    cap: VaultCapability,
    target?: { sub?: string; box?: string },
  ): Effect.Effect<number, CoreError> {
    const self = this;
    // One giving of a vault at a time (two would write the same seq, the second refused), each after the one before,
    // reading the vault and the certificates anew: a certificate heard while a version is written is given to next,
    // not dropped (review of #3624).
    return this.#giving(id)(
      Effect.gen(function* () {
        const inner = self.#inner;
        if (!cap.isValid()) return 0;
        const { lock, signer, self: who } = yield* self.#ready();
        if (!cap.isValid()) return 0;
        // (one waiting to be keyed anew is given to no one till it is: a key unsealed to read it gives nothing; asked
        // for by the person, addDevice says why)
        const was = held(inner, self.ws).vaults[id];
        if (was !== undefined && waitingAs(inner, self.ws, lock, was) !== null) return 0;
        const v = yield* self.#vault(lock, id);
        if (!cap.isValid()) return 0;
        if (!canManage(lock, v, who.sub) || v.epoch !== epoch) return 0;
        const add = self.#missing(lock, v, device, target);
        const { keys: kept, freshened } = self.#freshened(lock, v);
        if (add.length === 0 && !freshened) return 0;
        const context = keyContext(self.ws, v.id, v.epoch);
        const wrappedAdd: { cert: BoxCert; wrapped: string }[] = [];
        const devices = new Set<string>();
        for (const c of add) {
          const cert = bare(c);
          const eph = new Uint8Array(32);
          inner.host.randomBytes(eph);
          const wrapped = trySealWith(cert.box, key, context, eph);
          if (wrapped === null) continue;
          wrappedAdd.push({ cert, wrapped });
          devices.add(cert.device);
        }
        if (wrappedAdd.length === 0 && !freshened) return 0;
        const keys = [
          ...kept.filter((k) => !devices.has(k.cert.device)),
          ...wrappedAdd,
        ];
        const { sig: _, ...rest } = v;
        if (!cap.isValid()) return 0;
        // (refused as not a vault, by a station from before this device's checks: not tried again for this version,
        // as the next certificate or read comes, but as the vault moves on)
        yield* Effect.tapError(self.#putVault(sign({ ...rest, seq: v.seq + 1, keys, at: nextVaultAt(inner, v) }, TAG.vault, signer), hostOf(inner, self.ws, v.id), cap), (e) =>
          Effect.sync(() => void (e.code === "vault_invalid" && mem(inner).refused.set(vaultSlot(self.ws, v.id), v.seq))));
        return wrappedAdd.length;
      }),
    );
  }

  /// Seals all owned vaults in this workspace to `cert` during pairing handover, using RAM-cached keys or `boxPriv`
  /// without prompting again. Each `seq + 1` is held here at once and handed to the new device over the pairing link;
  /// the stations are brought it afterwards (`spreadAll`, each in its own lane), so a slow or stuck station never holds
  /// the pairing up, and one whose lock has not taken the new device yet is brought it again as it is next read.
  handover(cert: BoxCert, boxPriv: Uint8Array | null, effectiveLock?: Checked, givenSigner?: Signer): Effect.Effect<HandedVault[], CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      let lock: Checked;
      let signer: Signer;
      let who: { device: string; sub: string };
      if (effectiveLock !== undefined && givenSigner !== undefined) {
        const w = me(effectiveLock, givenSigner.id);
        if (w === null) return [];
        lock = effectiveLock;
        signer = givenSigner;
        who = w;
      } else {
        const ready = yield* self.#ready();
        lock = effectiveLock ?? ready.lock;
        signer = givenSigner ?? ready.signer;
        who = me(lock, signer.id) ?? ready.self;
      }
      const cleanCert = bare({ ...cert, sub: who.sub });
      const out: HandedVault[] = [];
      const privPub = boxPriv !== null && boxPriv.length === 32 ? boxPublic(boxPriv) : null;
      for (const cur of Object.values(held(inner, self.ws).vaults)) {
        if (cur.deleted || !trusted(lock, cur) || !canManage(lock, cur, who.sub) || !cur.keys.some((k) => k.cert.device === who.device)) continue;
        if (cur.keys.some((k) => k.cert.device === cleanCert.device && k.cert.box === cleanCert.box)) {
          out.push({ ws: self.ws, vault: cur, cert: cleanCert });
          continue;
        }
        const entry = yield* self.#giving(cur.id)(
          Effect.gen(function* () {
            const v = held(inner, self.ws).vaults[cur.id];
            if (!v || v.deleted || !trusted(lock, v) || !canManage(lock, v, who.sub)) return null;
            if (v.keys.some((k) => k.cert.device === cleanCert.device && k.cert.box === cleanCert.box)) return { ws: self.ws, vault: v, cert: cleanCert };
            let key: Uint8Array | null = keptKey(inner, self.ws, v);
            if (key === null && boxPriv !== null && privPub !== null) {
              const mine = v.keys.find((k) => k.cert.device === who.device);
              if (mine && privPub === mine.cert.box) {
                try {
                  key = openSeal(boxPriv, mine.wrapped, keyContext(self.ws, v.id, v.epoch));
                } catch {
                  key = null;
                }
              }
            }
            if (key === null) return null;
            const eph = new Uint8Array(32);
            inner.host.randomBytes(eph);
            const wrapped = sealWith(cleanCert.box, key, keyContext(self.ws, v.id, v.epoch), eph);
            const { keys: keptKeys } = self.#freshened(lock, v);
            const keys = [...keptKeys.filter((k) => k.cert.device !== cleanCert.device), { cert: cleanCert, wrapped }];
            const { sig: _, ...rest } = v;
            const next = sign({ ...rest, seq: v.seq + 1, keys, at: nextVaultAt(inner, v) }, TAG.vault, signer);
            // Enforce the exact rules transition check stations apply before persisting locally or sending to the peer
            // (e.g. if another member already holds `cleanCert.device` with a different box key, same-epoch replacement
            // is rejected by `vault_ok` so handover must skip this vault rather than diverge from stations).
            if (rules.vault_ok_js(lock, v, next, true, rulesCrypto) !== null) return null;
            const fit = fitsWith(inner, self.ws, lock);
            change(inner, self.ws, (h) => take(h, next, fit));
            spreadAll(inner, self.ws);
            return { ws: self.ws, vault: next, cert: cleanCert };
          }),
        );
        if (entry !== null) out.push(entry);
      }
      return out;
    });
  }

  /// The vault's keys with each device's certificate the latest the lock vouches for of the same box key, where it
  /// is signed by another key (the device back in the lock under a new signing key: its old certificate no longer
  /// checks out against the lock, and a station checks every certificate of a version it is given); whether any was
  /// replaced. One published anew under the same key (`vault.ask`) changes nothing. The key wrapped stays: it is
  /// sealed to the box key, which is the same.
  #freshened(lock: Checked, v: Vault): { keys: Vault["keys"]; freshened: boolean } {
    const latest = new Map(certs(this.#inner, this.ws, lock).filter((c) => v.members.includes(c.sub)).map((c) => [`${c.device}\0${c.box}`, bare(c)]));
    let freshened = false;
    const keys = v.keys.map((k) => {
      // Preserve a still-valid certificate so two admins sharing `(device, box)` under different active signers
      // never oscillate `seq` by overwriting each other's valid cert.
      if (rules.cert_ok_js(lock, k.cert, false, rulesCrypto) === null) return k;
      const c = latest.get(`${k.cert.device}\0${k.cert.box}`);
      if (c === undefined || c.sig.key === k.cert.sig.key) return k;
      freshened = true;
      return { cert: c, wrapped: k.wrapped };
    });
    return { keys, freshened };
  }

  /// The keys unsealed here (UNLOCK_MS from their last use) given to the members' devices set up that have none, in
  /// the vaults of this person's own: as a device's certificate comes, or the lock names it, nothing asked of the
  /// person (a key in hand is given on, as it is whenever it is unsealed).
  giveKept(): Effect.Effect<void, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const lock = lockOf(inner, self.ws);
      if (lock instanceof CoreError) return;
      const who = me(lock, signerOf(inner));
      if (who === null) return;
      for (const v of Object.values(held(inner, self.ws).vaults)) {
        if (v.deleted || !trusted(lock, v) || !canManage(lock, v, who.sub) || mem(inner).refused.get(vaultSlot(self.ws, v.id)) === v.seq) continue;
        const kept = keptKey(inner, self.ws, v);
        if (kept === null) continue;
        if (self.#missing(lock, v, null).length === 0 && !self.#freshened(lock, v).freshened) continue;
        yield* Effect.ignore(self.#give(v.id, v.epoch, kept, null, self.#vaultCap(v.id)), { log: "Unhandled", message: "vault key given" });
      }
    });
  }

  /// The vaults of this person's own that a device or member taken out of the lock since holds a key of (so the
  /// stations take no version of them more, rules/src/vault/vault.mbt, a key for a device not in the lock; this core
  /// reads them meanwhile and changes nothing in them: `waitingAs`) written anew: a new key under the next epoch,
  /// sealed to the members' devices the lock still vouches for, and each item written again under it, the one taken
  /// out holding no key to any of it. Only a version the lock took before (a prefix of the chain vouching for it,
  /// `waitingAs`) is so carried on, and only its items that held then. The key unsealed here, or read with this
  /// device's box key, the person asked, only where this device took out who it waits for at their asking (`tookOut`,
  /// once for that: what is done by itself asks no one). Otherwise it waits for the key unsealed here for something the
  /// person does (`#key`, which runs this then). As the lock comes; nothing done when nothing was taken out. (The locks'
  /// end to end, round 7b, the side run of 2026-11-13: a device started anew, doing nothing, read the box key each time
  /// the lock came, the vault's station not taking the write: its person asked seven times.)
  rekeyGone(): Effect.Effect<void, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const lock = lockOf(inner, self.ws);
      if (lock instanceof CoreError) return;
      const who = me(lock, signerOf(inner));
      if (who === null) return;
      // (waiting to be keyed anew: a version the lock took before, a prefix of the chain vouching for it)
      const waiting = Object.values(held(inner, self.ws).vaults).filter((v) => !v.deleted && canManage(lock, v, who.sub) && !trusted(lock, v) && v.keys.some((k) => k.cert.device === who.device) && waitingAs(inner, self.ws, lock, v) !== null);
      // Those waiting for one this device took out at the person's asking, their keys not in hand: the box key read
      // once for all of them (the person asked once), each one's key unsealed with it and kept, and what they wait
      // for asked for no more (taken from `out` before the prompt, so a second keying anew as the lock comes again
      // does not ask too).
      const out = mem(inner).out.get(self.ws);
      const goneOf = (v: Vault) => [...v.keys.map((k) => k.cert.device).filter((d) => !lock.devices.has(d)), ...v.members.filter((m) => !lock.members.has(m))];
      const inHand = (v: Vault) => unlocked(inner, self.ws, v);
      const asked = out === undefined ? [] : waiting.filter((v) => !inHand(v) && goneOf(v).some((x) => out.has(x)));
      if (asked.length > 0) {
        const authCap = self.#authCap();
        for (const v of asked) for (const x of goneOf(v)) out!.delete(x);
        const priv = yield* self.#boxKey(t("core-misc.vault.reason.rekey", { name: asked[0]!.name }));
        for (const v of asked) {
          const mine = v.keys.find((k) => k.cert.device === who.device)!;
          const key = yield* Effect.result(Effect.try({ try: () => openSeal(priv, mine.wrapped, keyContext(self.ws, v.id, v.epoch)), catch: asCoreError }));
          if (key._tag === "Success") {
            self.#keep(v, key.success, authCap.vault(self.ws, v.id));
          }
        }
      }
      for (const v of waiting) {
        yield* Effect.ignore(self.#rekey(v.id, v.seq, self.#vaultCap(v.id)), { log: "Unhandled", message: "vault keyed anew" });
      }
    });
  }

  #rekey(
    id: string,
    seq: number,
    cap: VaultCapability,
  ): Effect.Effect<void, CoreError> {
    const self = this;
    return this.#giving(id)(
      Effect.gen(function* () {
        const inner = self.#inner;
        yield* cap.assertValid();
        const { lock, signer, self: who } = yield* self.#ready();
        yield* cap.assertValid();
        const v = held(inner, self.ws).vaults[id];
        // (written anew meanwhile, by another of the person's devices: nothing left to do here)
        if (!v || v.seq !== seq || trusted(lock, v) || !canManage(lock, v, who.sub)) return;
        // (the key unsealed here only: `rekeyGone` says when the box key is read for it)
        const old = keptKey(inner, self.ws, v);
        if (old === null) return;
        const members = v.members.filter((m) => lock.members.has(m));
        const to = uniqueByDevice(certs(inner, self.ws, lock).filter((c) => members.includes(c.sub)));
        if (!to.some((c) => c.device === who.device)) return;
        const key = new Uint8Array(32);
        inner.host.randomBytes(key);
        const isWs = v.scope === "workspace";
        const recState = !isWs && v.owner === who.sub ? yield* readVaultRecoveryState(inner, who.sub, self.ws) : null;
        // Strict per-vault recovery pubkey resolution (verifiable by ANY trusted device from `v.keys`'s signed
        // signer `BoxCert`, never mixing keys across two vaults or borrowing an unrelated `/vault/boxes` cert).
        // Security revocation ALWAYS takes precedence: if no verified per-vault recovery binding exists, rekey
        // proceeds immediately without a recovery wrap so the revoked device loses access at once, and `vaultsView`
        // surfaces `recoveryLost: true` for this personal vault.
        const recovery = isWs ? undefined : resolveVaultRecovery(v, held(inner, self.ws), lock, recState?.byVault);
        const pendingForThisVault = !isWs && v.owner === who.sub
          ? recState?.pending.find((p) => p.vaultId === v.id)
          : undefined;
        const nextOwner = isWs && !members.includes(v.owner) ? who.sub : v.owner;
        const { sig: _, recovery: _r, recoveryPub: _rp, recoveryEpoch: _re, ...rest } = v;
        /// The version keyed anew, following `seq` under `epoch`.
        const made = (seq: number, epoch: number) => {
          const context = keyContext(self.ws, v.id, epoch);
          const sealedKeys: { cert: BoxCert; wrapped: string }[] = [];
          for (const c of to) {
            const eph = new Uint8Array(32);
            inner.host.randomBytes(eph);
            const wrapped = trySealWith(c.box, key, context, eph);
            if (wrapped !== null) sealedKeys.push({ cert: bare(c), wrapped });
          }
          const sealedRecovery = recovery ? (() => {
            const eph = new Uint8Array(32);
            inner.host.randomBytes(eph);
            return trySealWith(recovery, key, context, eph);
          })() : null;
          return sign(
            {
              ...rest,
              owner: nextOwner,
              seq: seq + 1,
              members,
              epoch,
              keys: sealedKeys,
              ...(sealedRecovery && recovery
                ? {
                    recovery: sealedRecovery,
                    recoveryPub: recovery,
                    recoveryEpoch: epoch,
                  }
                : {}),
              at: nextVaultAt(inner, v),
            },
            TAG.vault,
            signer,
          );
        };
        const host = hostOf(inner, self.ws, v.id);
        yield* cap.assertValid();
        // Send the revoking vault version FIRST without blocking on `PUT /vault/boxes` (keeps the 1.5s foreground
        // rekey wait budget exclusively for revocation). Any pending `/vault/boxes` sync flushes asynchronously after.
        // Only a station's receipt of this very version makes the new key, never kept here alone (`localFallback`), but
        // where the workspace surely has no station (`stationless`). Two devices with the key in hand key it anew at once
        // as the lock comes; each alone would make a key of its own under the same epoch and write the items again under
        // it, and a station back would take one device's version and the other's items, none of which then opens with
        // its vault's key (the locks' end to end on real stations, 2026-12-07). Refused here, it is keyed anew as a
        // station's stream opens again (`install`'s `read`, `resumed`), one device's version taken there and the other's
        // refused (`vault_conflict`), read again of the station that refused it (`refusedBy`).
        let refusedAt = host;
        const first = yield* Effect.result(self.#putVault(made(v.seq, v.epoch + 1), host, cap, {
          allowLocalFallback: stationless(inner, self.ws, v.id),
          refusedBy: (s) => void (refusedAt = s),
        }));
        let nv: Vault;
        if (first._tag === "Success") {
          nv = first.success;
          if (pendingForThisVault !== undefined) {
            inner.runner.fork(self.#flushPendingRecoveryCert(who.sub, pendingForThisVault.recoveryPub, nv.id));
          }
        } else {
          if (first.failure.code !== "vault_conflict") return yield* Effect.fail(first.failure);
          // Another version there: read again, one that checks is taken (on a chain, by the chain as it stood); where the
          // chain moved, one the device this one just took out wrote, checked by the state just before that removal
          // (`takeBefore`), as a chain's prefix checks it. Either is keyed anew from as the lock comes. One that checks
          // against neither is not taken, and the vault waits, as on a chain not moved.
          yield* Effect.ignore(readStation(inner, `${self.ws}/${refusedAt}`, { force: true }), { log: "Unhandled", message: "vault station read" });
          const now = held(inner, self.ws).vaults[id];
          if ((now !== undefined && now.seq !== v.seq) || takeBefore(inner, self.ws, id)) {
            inner.runner.fork(Effect.ignore(self.rekeyGone(), { log: "Unhandled", message: "vaults keyed anew" }));
            return;
          }
          return yield* Effect.fail(first.failure);
        }
        // The key before kept a while too, not forgotten: an item not written again yet (this device stopped, a write
        // that failed) is carried on with it, nobody asked. The device taken out holds that key anyway: keeping it
        // here a while gives nothing away. (The version it was sealed in is kept as the last of its epoch, `before`.)
        self.#keep(v, old, cap);
        self.#keep(nv, key, cap);
        // Its items, as they held when the lock took the version before, written again under the new key.
        yield* Effect.ignore(self.#carryNow(id, null, new Map([[keyOf(self.ws, v), old], [keyOf(self.ws, nv), key]]), {}, cap), { log: "Unhandled", message: "vault items keyed anew" });
        // A device that came back meanwhile (put in the lock again as it was keyed anew) was looked at against the
        // version before, its key given for the epoch going: given the new one now (after this, as it waits its turn).
        inner.runner.fork(Effect.ignore(self.giveKept(), { log: "Unhandled", message: "vault keys given" }));
      }),
    );
  }

  /// Vault `id`'s items left under an earlier key (a keying anew stopped half-way: the device keying it closed, killed
  /// or cut off, a write that failed) written again under its key, as `#rekey` writes them; otherwise nothing would,
  /// and none of them could be opened. Only those that held when the lock took the last version of that key held here
  /// (`before`) are carried on: a version or an item a station made up is not. Any member's device with a key to the
  /// vault does it, as the rules let any member's device write an item's next version: an owner whose only device
  /// stopped half-way leaves a team's vault unreadable to no one. The keys from `known`, else unsealed here still, else
  /// unsealed with this device's box key, read at most once: the person asked, saying `ask` (`how.asked` told when they
  /// are), or read already (`how.priv`); `ask` null and none read, those of a key not to be had are left as they are.
  /// How many it wrote. Within the vault's giving (`carryOn` takes its turn; `#rekey` holds it already).
  #carryNow(
    id: string,
    ask: string | null,
    known: Map<string, Uint8Array> | undefined,
    how: { asked?: () => void; priv?: Uint8Array },
    cap: VaultCapability,
  ): Effect.Effect<number, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const ws = self.ws;
      const { lock, signer, self: who } = yield* self.#ready();
      const v = held(inner, ws).vaults[id];
      if (!v || v.deleted || !trusted(lock, v) || !v.members.includes(who.sub) || !v.keys.some((k) => k.cert.device === who.device)) return 0;
      const left = underEarlier(inner, ws, v);
      if (left.length === 0) return 0;
      // What may be carried on, by earlier key: the items the lock took then under the last version held of it.
      const before: Record<string, Vault> = held(inner, ws).before?.[id] ?? {};
      const plan: { b: Vault; items: Item[] }[] = [];
      for (const epoch of new Set(left.map((i) => i.epoch))) {
        const b = before[epoch];
        const was = b === undefined ? null : tookAs(inner, ws, b);
        if (b === undefined || was === null) continue;
        const these = left.filter((i) => i.epoch === b.epoch && rules.item_ok_js(was, b, null, i, true, rulesCrypto) === null);
        if (these.length > 0) plan.push({ b, items: these });
      }
      // This device's box key, read once, where the person may be asked (or it was read already).
      let priv: Uint8Array | null = how.priv ?? null;
      const boxKey: Effect.Effect<Uint8Array | null, CoreError> = Effect.suspend((): Effect.Effect<Uint8Array | null, CoreError> => {
        if (priv !== null || ask === null) return Effect.succeed(priv);
        return Effect.map(self.#boxKey(ask), (p) => {
          priv = p;
          how.asked?.();
          return p;
        });
      });
      // A version's key: given, unsealed here still, else unsealed with the box key (then kept, as `#key` keeps it);
      // none where it is not to be had.
      const keyFor = (of: Vault): Effect.Effect<Uint8Array | null, CoreError> =>
        Effect.gen(function* () {
          const given = known?.get(keyOf(ws, of));
          if (given !== undefined) return given;
          const kept = keptKey(inner, ws, of);
          if (kept !== null) return kept;
          const sealed = of.keys.find((k) => k.cert.device === who.device);
          if (sealed === undefined) return null;
          const ofCap = cap.forVault(of.id);
          const p = yield* boxKey;
          if (p === null || boxPublic(p) !== sealed.cert.box) return null;
          let key: Uint8Array;
          try {
            key = openSeal(p, sealed.wrapped, keyContext(ws, of.id, of.epoch));
          } catch {
            return null;
          }
          if (!self.#keep(of, key, ofCap)) {
            return yield* fail("auth_stale", t("core-misc.auth.stale"));
          }
          return key;
        });
      const key = plan.length === 0 ? null : yield* keyFor(v);
      let wrote = 0;
      for (const { b, items: these } of key === null ? [] : plan) {
        const old = yield* keyFor(b);
        if (old === null) continue;
        for (const i of these) {
          // (one that fails stops none of the rest; one another device wrote meanwhile is read again by `#putItem`)
          yield* Effect.ignore(
            Effect.gen(function* () {
              const plain = yield* Effect.try({ try: () => decrypt(old, i.ct, itemContext(ws, id, i.id, i.version, i.epoch)), catch: asCoreError });
              const nonce = new Uint8Array(12);
              inner.host.randomBytes(nonce);
              const version = i.version + 1;
              const ct = encryptWith(key!, plain, itemContext(ws, id, i.id, version, v.epoch), nonce);
              const item = sign({ v: 1 as const, ws, vault: id, id: i.id, version, epoch: v.epoch, ct, ...(i.listing ? { listing: i.listing } : {}), at: nowS(inner) }, TAG.item, signer);
              yield* self.#putItem(item, v, cap);
              wrote++;
            }),
            { log: "Unhandled", message: "vault item keyed anew" },
          );
        }
      }
      // (the versions kept of the earlier keys are let go as the vault's items are next read of a station, not here:
      // `settleBefore`)
      changed(inner, ws);
      return wrote;
    });
  }

  /// Vault `id`'s items left under an earlier key carried on (`#carryNow`), in its turn after a giving or a keying anew
  /// under way: a read that carries waits for it, not racing it item by item.
  carryOn(
    id: string,
    ask: string | null,
    known?: Map<string, Uint8Array>,
    how: { asked?: () => void; priv?: Uint8Array } = {},
    cap?: VaultCapability,
  ): Effect.Effect<number, CoreError> {
    return this.#giving(id)(this.#carryNow(id, ask, known, how, cap ?? this.#vaultCap(id)));
  }

  /// A vault's key kept unsealed UNLOCK_MS from now, then forgotten (and the pages told).
  /// Always verifies `cap` target ownership and validity before populating `mem(inner).keys`.
  #keep(v: Vault, key: Uint8Array, cap: VaultCapability): boolean {
    if (cap.ws !== this.ws || cap.vaultId !== v.id) return false;
    const inner = this.#inner;
    const slot = keyOf(this.ws, v);
    return cap.commit(() => {
      const until = inner.host.nowMs() + UNLOCK_MS;
      mem(inner).keys.set(slot, { key, until, cap });
      changed(inner, this.ws);
      inner.runner.fork(
        Effect.andThen(
          Effect.sleep(UNLOCK_MS),
          Effect.sync(() => {
            const now = inner.host.nowMs();
            const k = mem(inner).keys.get(slot);
            if (k && k.until <= now) {
              mem(inner).keys.delete(slot);
              const prefix = `${this.ws}/${v.id}/`;
              const hasLiveNewerEpoch = [...mem(inner).keys.entries()].some(([keySlot, entry]) => {
                if (!keySlot.startsWith(prefix)) return false;
                const suffix = keySlot.slice(prefix.length);
                if (!/^\d+$/.test(suffix)) return false;
                return Number(suffix) > v.epoch && entry.until > now && entry.cap.isValid();
              });
              if (!hasLiveNewerEpoch) {
                // No newer epoch key is live: this expiry locks the vault. Evict any lingering older
                // migration keys for this vault and bump vaultGen immediately so in-flight entry caps fail.
                for (const keySlot of [...mem(inner).keys.keys()]) {
                  if (keySlot.startsWith(prefix)) mem(inner).keys.delete(keySlot);
                }
                inner.store.authGen.bumpVault(this.ws, v.id, dependentVaultWorkspaces(inner, this.ws));
              }
            }
            changed(inner, this.ws);
          }),
        ),
      );
      return true;
    }) !== undefined;
  }

  /// A vault's version taken by its station, held here as it is; where no station can take it now (`station` none, or
  /// `localFallback`), held here alone, no station said to hold it, so each is brought it as it can be (`spreadAll`,
  /// another online at once). A station's refusal by the rules fails it.
  /// Where another station holds the vault too, each is waited on `WRITE_TRY_MS` before the next is tried
  /// (`writeHosts` order); only a station that cannot take it now passes it on, never one refusing it by the rules
  /// (`refusedBy` told which, as the write fails with its refusal).
  #putVault(
    next: Vault,
    station: string,
    cap: VaultCapability,
    opts?: { query?: string; allowLocalFallback?: boolean; refusedBy?: (station: string) => void },
  ): Effect.Effect<Vault, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      yield* self.#assertCapTarget(cap, next.id);
      const path = opts?.query ? `/vault/vaults?${opts.query}` : "/vault/vaults";
      const targets = station === ""
        ? []
        : [station, ...writeHosts(inner, self.ws, next.id).filter((s) => s !== station)];
      for (const s of targets) {
        const put = self.#stationGuarded(cap, s, "PUT", path, next);
        const res = targets.length > 1
          ? yield* Effect.timeoutOption(Effect.result(put), WRITE_TRY_MS) // timer: a deadline
          : Option.some(yield* Effect.result(put));
        if (Option.isNone(res)) continue;
        if (res.value._tag === "Success") {
          const fit = fits(inner, self.ws);
          // Direct write requires the station's 2xx receipt to return the EXACT signed `next` object submitted
          // (never synthesizing confirmation on missing `vault`, and never accepting an older valid version as
          // committed — which would otherwise poison `#rekey`'s DEK cache slot).
          const raw = verifiedVaultReceipt(res.value.success, self.ws, next.id, fit, next);
          if (raw === null) continue;
          cap.commit(() => {
            change(inner, self.ws, (h) => holds(h, raw, s, null, fit));
            spreadAll(inner, self.ws);
          });
          return raw;
        }
        if (res.value.failure.code === "auth_stale") return yield* Effect.fail(res.value.failure);
        if (!localFallback(res.value.failure)) {
          opts?.refusedBy?.(s);
          return yield* Effect.fail(res.value.failure);
        }
      }
      if (opts?.allowLocalFallback === false) {
        return yield* fail("vault_station_offline", t("core-misc.vault.removeOffline"));
      }
      yield* cap.commitOrFail(() => {
        change(inner, self.ws, (h) => take(h, next, fits(inner, self.ws)));
        spreadAll(inner, self.ws);
      });
      return next;
    });
  }

  /// Silently publish this device's TOFU pre-registration descriptor (`PUT /lock/device-keys`) when the workspace is not
  /// in safe mode and the account has no personal lock yet (`standing === "none"`).
  preRegSetUp(unread = false): Effect.Effect<void, CoreError> {
    const self = this;
    return this.#certifying()(Effect.suspend(() => {
      const inner = self.#inner;
      const m = mem(inner);
      const sub = inner.workspaces.owner(self.ws);
      const myGen = sub === null ? 0 : m.preRegGen.get(sub) ?? 0;
      let inflight: Deferred.Deferred<void> | null = null;
      let set: Set<Deferred.Deferred<void>> | undefined;
      if (sub !== null) {
        inflight = Deferred.makeUnsafe<void>();
        set = m.preRegInFlight.get(sub);
        if (set === undefined) {
          set = new Set();
          m.preRegInFlight.set(sub, set);
        }
        set.add(inflight);
      }
      return Effect.ensuring(
        Effect.gen(function* () {
          if (!able(inner) || safeMode(inner, self.ws)) return;
          if (sub === null || m.preRegBlocked.has(sub)) return;
          const personal = inner.adb.personal();
          if (!personal.loaded(sub) || !personalNone(inner, self.ws)) return;
          // Never pre-register if a recovery certificate already exists for this user in the workspace.
          const curLock = lockOf(inner, self.ws);
          if (!(curLock instanceof CoreError) && certs(inner, self.ws, curLock).some((c) => c.sub === sub && typeof c.recovery === "string")) return;
          // Only create/upload pre-registration keys when at least one station explicitly advertises `"device-keys"` in
          // `GET /lock` `serves`: never generate `Signer` or `BOX_KEY` in the background on older stations or mock tests.
          const fresh = yield* currentPreRegs(inner, sub);
          // (what it goes by not read: nothing known, nothing sent)
          if (fresh === null) return;
          // (the stations kept as not serving it, after a restart too)
          for (const addr of preRegOldKept(yield* preRegStore(inner, sub).read, nowS(inner))) m.preRegOld.add(addr);
          const eligible = stationsOf(inner, self.ws).filter((s) => preRegMay(inner, self.ws, s.id, unread) && !m.preRegOld.has(`${self.ws}/${s.id}`) && !fresh.has(`${self.ws}/${s.id}`));
          if (eligible.length === 0) return;
          const mesh = yield* inner.mesh();
          if (typeof mesh.sign !== "function") return;
          const authGen = inner.store.authGen.workspaceAuthGen(self.ws);
          if (m.preRegBlocked.has(sub)) return;
          const signer = yield* Signer.make(inner.host);
          signerKnown(inner, signer.id);
          const box = yield* ensureBoxKey(inner);
          const meta = yield* personal.ensurePreReg(sub);
          if (meta === null || m.preRegBlocked.has(sub)) return;
          const base = mesh.deviceId();
          if (meta.base !== base) return;
          const label = truncateUtf8(prefs.deviceName(inner.data) ?? "", TOFU_LABEL_MAX);
          const fp = preRegFingerprint(base, meta.key, signer.id, box, label);
          const sentStore = preRegStore(inner, sub);
          const sent = yield* sentStore.read;
          const targets = eligible.filter((s) => !preRegFresh(sent?.get(`${self.ws}/${s.id}`), fp, nowS(inner)));
          const valid = () => !m.preRegBlocked.has(sub) && (m.preRegGen.get(sub) ?? 0) === myGen && inner.store.authGen.workspaceAuthGen(self.ws) === authGen;
          if (targets.length === 0) return;
          const lastAt = Math.max(m.preRegLastAt.get(sub) ?? 0, yield* readPreRegLastAt(inner, sub));
          let at = yield* bumpPreRegLastAt(inner, sub, Math.max(nowS(inner), lastAt + 1));
          const buildRecord = (ts: number): PreRegDeviceKey => {
            const bindFields = { ws: self.ws, sub, base, key: meta.key, sign_key: signer.id, box, label, at: ts };
            const sign_sig = signer.signBytes(tofuSignBytes(bindFields));
            const base_sig = hex(mesh.sign(tofuBaseBytes(bindFields)).signature);
            const box_cert = sign({ v: 1 as const, ws: self.ws, device: base, box, at: ts }, TAG.box, signer);
            return {
              v: 1,
              ws: self.ws,
              sub,
              base,
              key: meta.key,
              sign_key: signer.id,
              box,
              label,
              at: ts,
              key_sig: meta.key_sig,
              sign_sig,
              base_sig,
              box_cert: box_cert as PreRegDeviceKey["box_cert"],
            };
          };
          let record = buildRecord(at);
          for (const s of targets) {
            if (!valid()) break;
            const addr = `${self.ws}/${s.id}`;
            let res = yield* Effect.result(self.#station(s.id, "PUT", "/lock/device-keys", record));
            if (res._tag === "Failure" && res.failure.status === 409 && res.failure.code === "prereg_revoked") {
              yield* sentStore.forget(addr, valid);
              // Clock-lag recovery on genuine re-sign-in: read the station's tombstone timestamp and advance `at` once if within skew bounds.
              const probed = yield* Effect.result(self.#station(s.id, "GET", "/lock/device-keys", null, undefined, true));
              if (probed._tag === "Success") {
                const revEntry = arr(get(probed.success, "revoked")).find((r) => str(get(r, "base")) === base);
                const revAt = revEntry ? get(revEntry, "at") : undefined;
                if (typeof revAt === "number" && Number.isSafeInteger(revAt) && revAt >= at && revAt + 1 <= nowS(inner) + TOFU_FUTURE_SKEW_SECS) {
                  at = yield* bumpPreRegLastAt(inner, sub, revAt + 1);
                  record = buildRecord(at);
                  if (valid()) {
                    res = yield* Effect.result(self.#station(s.id, "PUT", "/lock/device-keys", record));
                  }
                }
              }
            }
            if (res._tag === "Success") {
              yield* sentStore.remember(addr, fp, valid);
            } else if (res.failure.status === 404 || res.failure.status === 405) {
              m.preRegOld.add(addr);
              yield* sentStore.rememberOld(addr, valid);
            } else if (res.failure.status === 409) {
              break;
            }
          }
          lockSeen(inner).touch("self");
          changed(inner, self.ws);
        }),
        Effect.suspend(() => {
          if (sub !== null && inflight !== null && set !== undefined) {
            set.delete(inflight);
            if (set.size === 0) m.preRegInFlight.delete(sub);
            return Effect.asVoid(Deferred.succeed(inflight, undefined));
          }
          return Effect.void;
        }),
      );
    }));
  }

  /// On-demand preview of other same-account devices pre-registered on workspace stations for first-time personal vault
  /// TOFU setup. Returns an immutable `snapshotId` bound to `(ws, sub, authGen)` that `vault.setup` verifies strictly.
  setupPreview(): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      yield* lockRead(inner, self.ws);
      const sub = inner.workspaces.owner(self.ws);
      const empty = { snapshotId: "", owner: false, allStationsAnswered: true, devices: [] as J[] };
      if (sub === null || !able(inner) || safeMode(inner, self.ws)) return empty;
      const personal = inner.adb.personal();
      yield* Effect.ignore(personal.refresh(sub, undefined, personal.asked()), { log: "Unhandled", message: "personal lock refresh before setup preview" });
      const activeWal = personal.tofuWal(sub);
      const pinnedForWal = personal.pinnedOf(sub);
      if (activeWal !== null && (pinnedForWal.length === 0 || entryHash(pinnedForWal[0]!) === activeWal.root)) {
        return {
          ...empty,
          pendingReason: activeWal.ws === self.ws ? "resume" : "other_workspace",
        };
      }
      if (personal.standing(sub) !== "none") return empty;
      const stations = stationsOf(inner, self.ws);
      const mesh = yield* Effect.orElseSucceed(inner.mesh(), () => null);
      const myBase = mesh?.deviceId() ?? baseOf(inner) ?? "";
      const nowSecs = nowS(inner);
      const clock = clockOf(inner);

      // (and, beside them, the devices that came to the stations lately: `readSeen`, read as the preview is asked)
      const [results, seenNow] = yield* Effect.all([
        answersOf(
          inner,
          stations.map((s) => self.#station(s.id, "GET", "/lock/device-keys", null, undefined, true).pipe(Effect.map((r) => ({ id: s.id, body: r })))),
          () => OTHERS_MS,
        ),
        readSeen(inner, self.ws),
      ], { concurrency: "unbounded" });
      let answeredCount = 0;
      const byBase = new Map<string, PreRegDeviceKey[]>();
      const maxRevokedAt = new Map<string, number>();
      for (const r of results) {
        if (r._tag !== "Success") continue;
        answeredCount++;
        for (const rev of arr(get(r.success.body, "revoked"))) {
          const rb = str(get(rev, "base"));
          const rat = get(rev, "at");
          if (rb !== null && typeof rat === "number" && Number.isSafeInteger(rat) && rat >= 0) {
            maxRevokedAt.set(rb, Math.max(maxRevokedAt.get(rb) ?? -1, rat));
          }
        }
        for (const raw of arr(get(r.success.body, "devices"))) {
          const rec = verifyPreRegClient(raw, { ws: self.ws, sub, nowSecs });
          if (rec === null || rec.base === myBase) continue;
          const list = byBase.get(rec.base) ?? [];
          list.push(rec);
          byBase.set(rec.base, list);
        }
      }
      // Cross-station revocation veto: if ANY answering station reports a revocation tombstone `at >= rec.at`, drop stale copies.
      for (const [base, recs] of byBase.entries()) {
        const revAt = maxRevokedAt.get(base);
        if (revAt === undefined) continue;
        const kept = recs.filter((r) => r.at > revAt);
        if (kept.length === 0) byBase.delete(base);
        else byBase.set(base, kept);
      }
      const allStationsAnswered = stations.length > 0 && answeredCount === stations.length;
      const owner = get(workspaceView(inner, self.ws), "role") === "owner";

      // Cross-sub base collision check against other members' folded personal chains (`GET /vault/boxes`).
      const otherMemberBases = new Set<string>();
      for (const [mSub, mChain] of Object.entries(held(inner, self.ws).memberChains ?? {})) {
        if (mSub === sub || !Array.isArray(mChain) || mChain.length === 0) continue;
        const folded = checkChain(mChain, mSub);
        if (folded !== null) {
          for (const d of folded.devices.values()) otherMemberBases.add(d.id);
        }
      }

      const readyEntries: SetupSnapshotEntry[] = [];
      const conflictRows: J[] = [];
      for (const [base, recs] of byBase.entries()) {
        let maxAt = -1;
        for (const r of recs) if (r.at > maxAt) maxAt = r.at;
        const atMax = recs.filter((r) => r.at === maxAt);
        const first = atMax[0]!;
        const hasTupleConflict = atMax.some((r) => !tofuSameTuple(r, first) || r.label !== first.label);
        const hasCrossSubCollision = otherMemberBases.has(base);
        const label = first.label.trim() !== "" ? first.label : deviceText({ kind: "app", label: "" });
        if (hasTupleConflict || hasCrossSubCollision) {
          conflictRows.push({
            base,
            label,
            kind: "app",
            status: "conflict",
            defaultChecked: false,
            at: first.at,
            atText: str(stamp(first.at * 1000, clock).ago) ?? "",
          });
          continue;
        }
        const code = tofuDeviceCode({ ws: self.ws, sub, base: first.base, key: first.key, sign_key: first.sign_key, box: first.box });
        const digest = tofuRecordDigest({ ws: self.ws, sub, base: first.base, key: first.key, sign_key: first.sign_key, box: first.box, label: first.label, at: first.at });
        const fresh = nowSecs - first.at <= TOFU_DEFAULT_FRESH_SECS;
        readyEntries.push({ record: first, digest, code, fresh, label });
      }
      readyEntries.sort((a, b) => (b.record.at - a.record.at) || (a.record.base < b.record.base ? -1 : 1));
      const cappedReady = readyEntries.slice(0, TOFU_MAX_TRUST);

      // Surface recently seen same-account web or older app devices (grayed-out non-checkable rows).
      const coveredBases = new Set<string>([myBase, ...byBase.keys()]);
      const extraRows: J[] = [];
      // (as read now; where it could not be read, as kept with the lock held)
      const seenLock = seenNow ?? lockHeld(inner, self.ws)?.seen;
      for (const d of arr(seenLock)) {
        const dSub = str(get(d, "sub"));
        const dBase = str(get(d, "id")) ?? str(get(d, "base"));
        if (dSub !== sub || dBase === null || coveredBases.has(dBase)) continue;
        coveredBases.add(dBase);
        const dKind = get(d, "kind") === "web" ? "web" : "app";
        const dLabel = str(get(d, "label")) || deviceText({ kind: dKind, label: "" });
        const dAt = typeof get(d, "at") === "number" ? (get(d, "at") as number) : 0;
        extraRows.push({
          base: dBase,
          label: dLabel,
          kind: dKind,
          status: dKind === "web" ? "web" : "old",
          defaultChecked: false,
          at: dAt,
          atText: dAt > 0 ? (str(stamp(dAt * 1000, clock).ago) ?? "") : "",
        });
      }

      const snapshotId = ulid(inner.host);
      const readyMap = new Map<string, SetupSnapshotEntry>();
      for (const e of cappedReady) readyMap.set(e.record.base, e);
      const snap: SetupSnapshot = {
        id: snapshotId,
        ws: self.ws,
        sub,
        authGen: inner.store.authGen.workspaceAuthGen(self.ws),
        createdAtMs: inner.host.nowMs(),
        owner,
        allStationsAnswered,
        ready: readyMap,
      };
      const snaps = mem(inner).setupSnapshots;
      snaps.set(snapshotId, snap);
      while (snaps.size > SETUP_SNAPSHOT_MAX) {
        const oldest = snaps.keys().next().value;
        if (oldest !== undefined) snaps.delete(oldest);
      }

      const myNormLabel = (prefs.deviceName(inner.data) ?? "").trim().toLowerCase();
      const labelCounts = new Map<string, number>();
      if (myNormLabel !== "") labelCounts.set(myNormLabel, 1);
      for (const e of cappedReady) {
        const norm = e.record.label.trim().toLowerCase();
        if (norm !== "") labelCounts.set(norm, (labelCounts.get(norm) ?? 0) + 1);
      }

      const devices = [
        ...cappedReady.map((e) => {
          const norm = e.record.label.trim().toLowerCase();
          const ambiguous = norm === "" || (labelCounts.get(norm) ?? 0) > 1;
          return {
            base: e.record.base,
            label: e.label,
            kind: "app",
            status: "ready",
            defaultChecked: owner && allStationsAnswered && e.fresh && !ambiguous,
            ...(ambiguous ? { ambiguous: true } : {}),
            code: e.code,
            digest: e.digest,
            at: e.record.at,
            atText: str(stamp(e.record.at * 1000, clock).ago) ?? "",
          };
        }),
        ...conflictRows,
        ...extraRows,
      ];
      return { snapshotId, owner, allStationsAnswered, devices };
    });
  }

  /// This device set up for the vault in this workspace: its box key (made once, in the secure storage), its
  /// certificate signed and published to the workspace's stations. The person's recovery words the first time: one of
  /// their devices that published a recovery key already gives it (none are made then). Their own vault made (`made`)
  /// only when they have none, as the stations hold them now: a device set up after the first is given that one's
  /// key by a device that has it (`#give`), never a second vault.
  setup(opts?: { snapshotId?: string; trustDevices?: { base: string; digest: string }[] }): Effect.Effect<unknown, CoreError> {
    const self = this;
    const inner = self.#inner;
    const ownerSub = inner.workspaces.owner(self.ws);
    const body = Effect.gen(function* () {
      const wsCap = self.#wsCap(true);
      yield* wsCap.assertValid();
      yield* lockRead(inner, self.ws);
      const sub = inner.workspaces.owner(self.ws);
      const personal = inner.adb.personal();
      const requested = opts?.trustDevices ?? [];
      const activeWal = sub !== null ? personal.tofuWal(sub) : null;
      const pinnedChain = sub !== null ? personal.pinnedOf(sub) : [];
      if (activeWal !== null && pinnedChain.length > 0 && entryHash(pinnedChain[0]!) !== activeWal.root) {
        yield* personal.retireTofuWal(sub!);
      }
      const liveWal = sub !== null ? personal.tofuWal(sub) : null;
      const unfinishedWal = liveWal;
      const resumingSameWsWal = unfinishedWal !== null && unfinishedWal.ws === self.ws;
      const hasCrossWsWal = unfinishedWal !== null && unfinishedWal.ws !== self.ws;

      if (requested.length > 0 && !resumingSameWsWal && !personalNone(inner, self.ws)) {
        return yield* fail("tofu_already_pinned", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
      }

      let selectedCerts: Vouched[] | null = null;
      let chainStations: string[] = [];

      const verifySelectedLive = (targets: readonly { base: string; digest: string; at: number }[], owner: string): Effect.Effect<void, CoreError> =>
        Effect.gen(function* () {
          const checkNow = nowS(inner);
          const liveResults = yield* answersOf(
            inner,
            stationsOf(inner, self.ws).map((s) => self.#station(s.id, "GET", "/lock/device-keys", null, undefined, true).pipe(Effect.map((r) => ({ id: s.id, body: r })))),
            () => OTHERS_MS,
          );
          const liveByBase = new Map<string, PreRegDeviceKey[]>();
          const liveRevokedAt = new Map<string, number>();
          let anyLiveAnswered = false;
          for (const r of liveResults) {
            if (r._tag !== "Success") continue;
            anyLiveAnswered = true;
            for (const rev of arr(get(r.success.body, "revoked"))) {
              const rb = str(get(rev, "base"));
              const rat = get(rev, "at");
              if (rb !== null && typeof rat === "number" && Number.isSafeInteger(rat) && rat >= 0) {
                liveRevokedAt.set(rb, Math.max(liveRevokedAt.get(rb) ?? -1, rat));
              }
            }
            for (const raw of arr(get(r.success.body, "devices"))) {
              const rec = verifyPreRegClient(raw, { ws: self.ws, sub: owner, nowSecs: checkNow });
              if (rec === null) continue;
              const list = liveByBase.get(rec.base) ?? [];
              list.push(rec);
              liveByBase.set(rec.base, list);
            }
          }
          if (!anyLiveAnswered) {
            return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
          }
          for (const target of targets) {
            if (checkNow - target.at > TOFU_TTL_SECS) {
              return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
            }
            const revAt = liveRevokedAt.get(target.base);
            const recs = (liveByBase.get(target.base) ?? []).filter((r) => revAt === undefined || r.at > revAt);
            if (recs.length === 0) {
              return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
            }
            let maxAt = -1;
            for (const r of recs) if (r.at > maxAt) maxAt = r.at;
            const atMax = recs.filter((r) => r.at === maxAt);
            const first = atMax[0]!;
            if (atMax.some((r) => !tofuSameTuple(r, first) || r.label !== first.label)) {
              return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
            }
            const liveDigest = tofuRecordDigest({
              ws: self.ws,
              sub: owner,
              base: first.base,
              key: first.key,
              sign_key: first.sign_key,
              box: first.box,
              label: first.label,
              at: first.at,
            });
            if (liveDigest !== target.digest) {
              return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
            }
          }
        });

      let preGenesisEntropy: Uint8Array | null = null;
      if (able(inner) && (resumingSameWsWal || hasCrossWsWal || (requested.length > 0 && personalNone(inner, self.ws)))) {
        if (sub === null) return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
        let batchDevices: { id: string; key: string; label: string; sign_key: string }[] = [];
        let certsByBase: Record<string, BoxCert> = {};
        let chosenTargets: { base: string; digest: string; at: number }[] = [];
        let snapIdToConsume: string | null = null;
        if (resumingSameWsWal || hasCrossWsWal) {
          certsByBase = unfinishedWal!.certs as Record<string, BoxCert>;
          chainStations = unfinishedWal!.chainStations;
        } else {
          if (requested.length > TOFU_MAX_TRUST) return yield* Effect.fail(CoreError.invalid("too many TOFU devices"));
          const snapId = opts?.snapshotId ?? "";
          const snap = mem(inner).setupSnapshots.get(snapId);
          const curGen = inner.store.authGen.workspaceAuthGen(self.ws);
          if (
            snap === undefined
            || snap.ws !== self.ws
            || snap.sub !== sub
            || snap.authGen !== curGen
            || inner.host.nowMs() - snap.createdAtMs > SETUP_SNAPSHOT_TTL_MS
          ) {
            return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
          }
          const nowSecs = nowS(inner);
          const seenBases = new Set<string>();
          const chosenEntries: SetupSnapshotEntry[] = [];
          for (const req of requested) {
            if (seenBases.has(req.base)) continue;
            seenBases.add(req.base);
            const entry = snap.ready.get(req.base);
            if (
              entry === undefined
              || entry.digest !== req.digest
              || nowSecs - entry.record.at > TOFU_TTL_SECS
            ) {
              return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
            }
            chosenEntries.push(entry);
          }
          chosenTargets = chosenEntries.map((e) => ({ base: e.record.base, digest: e.digest, at: e.record.at }));
          // Pre-biometric fast check (avoids prompting biometrics on an already-stale snapshot).
          yield* verifySelectedLive(chosenTargets, sub);
          for (const entry of chosenEntries) {
            batchDevices.push({
              id: entry.record.base,
              key: entry.record.key,
              label: entry.label,
              sign_key: entry.record.sign_key,
            });
            certsByBase[entry.record.base] = entry.record.box_cert;
          }
          snapIdToConsume = snapId;
        }
        const signer = yield* Signer.make(inner.host);
        signerKnown(inner, signer.id);
        // Generate account-level 24-word recovery entropy upfront (only when starting a fresh TOFU batch, not resuming
        // an existing WAL whose genesis & recovery slot are already persisted) so TOFU `seq = 0` genesis pins its
        // immutable `genesis_recovery_pub` and the exact same entropy is sealed into the TOFU WAL & shown to the user.
        let recSign: { pub: string; seed: Uint8Array } | null = null;
        if (personal.tofuWal(sub) === null) {
          const ent = new Uint8Array(32);
          inner.host.randomBytes(ent);
          preGenesisEntropy = ent;
          recSign = recoverySignPair(ent);
        }
        let batch: { chain: Entry[]; root: string; chainStations: string[]; walWs: string; certs: Record<string, unknown> };
        try {
          batch = yield* personal.beginBatch(sub, {
            ws: self.ws,
            devices: batchDevices,
            certs: certsByBase,
            selected: chosenTargets,
            reason: t("core-misc.vault.reason.turnOn"),
            isCapValid: () => wsCap.isValid(),
            ...(recSign !== null
              ? {
                  signGenesisRecovery: (deviceKey: string) => ({
                    pub: recSign!.pub,
                    sig: signPersonRecoveryGenesis(recSign!.seed, sub, deviceKey, recSign!.pub),
                  }),
                }
              : {}),
            beforeSign: () =>
              Effect.gen(function* () {
                yield* wsCap.assertValid();
                // Re-verify live station records & tombstones AFTER biometric confirmation and BEFORE signing genesis
                // so a device that signed out while the biometric prompt was on screen is never signed into the lock.
                if (chosenTargets.length > 0) yield* verifySelectedLive(chosenTargets, sub);
                if (snapIdToConsume !== null) mem(inner).setupSnapshots.delete(snapIdToConsume);
              }),
            beforeResumePublish: (selected) =>
              Effect.gen(function* () {
                yield* wsCap.assertValid();
                if (selected.length > 0) yield* verifySelectedLive(selected, sub);
              }),
          });
        } finally {
          recSign?.seed.fill(0);
        }
        chainStations = batch.chainStations;
        if (personal.standing(sub) !== "member") {
          preGenesisEntropy?.fill(0);
          preGenesisEntropy = null;
          return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
        }
        // Strictly scope WAL recipients & lifecycle to `batch.walWs`: if another workspace W2 runs setup while W1's WAL
        // is unfinished, W2 propagates the committed personal chain without touching W1's WAL, certs, or recovery key.
        if (batch.walWs === self.ws) {
          const walCerts = Object.values(batch.certs as Record<string, BoxCert>).filter((c) => c && c.ws === self.ws);
          selectedCerts = walCerts.map((c) => ({ ...c, sub }));
        }
      } else if (able(inner) && personalNone(inner, self.ws)) {
        // No safe mode and their own lock begun nowhere (`personalNone`): begun here first, this device on it with its
        // signer (made now where it has none, `begin`), the person asked once. Where reading it found it begun on another
        // device after all, nothing is begun: the page then offers to be approved there.
        const signer = yield* Signer.make(inner.host);
        signerKnown(inner, signer.id);
        // Generate account-level 24-word recovery entropy upfront so `seq = 0` genesis pins its immutable
        // `genesis_recovery_pub` when `serves: "person-retire"` is active, and reuse the exact same words for the vault.
        const ent = new Uint8Array(32);
        inner.host.randomBytes(ent);
        preGenesisEntropy = ent;
        const recSign = recoverySignPair(ent);
        try {
          yield* personal.open(sub!, t("core-misc.vault.reason.turnOn"), (deviceKey) => ({
            pub: recSign.pub,
            sig: signPersonRecoveryGenesis(recSign.seed, sub!, deviceKey, recSign.pub),
          }));
        } finally {
          recSign.seed.fill(0);
        }
        if (personal.standing(sub!) !== "member") {
          preGenesisEntropy.fill(0);
          preGenesisEntropy = null;
          return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
        }
      }
      const { lock, signer, self: who } = yield* self.#ready();
      // The box key made once (its public half kept beside, read without asking the person).
      const pub = yield* ensureBoxKey(inner);
      const canUnsealVault = (v: Vault, candidateWords: string): boolean => {
        if (typeof v.recovery !== "string") return false;
        let ent: Uint8Array | null = null;
        let priv: Uint8Array | null = null;
        let dek: Uint8Array | null = null;
        try {
          ent = fromWords(candidateWords);
          priv = recoveryPair(ent).priv;
          dek = openSeal(priv, v.recovery, keyContext(self.ws, v.id, v.epoch));
          return dek.length > 0;
        } catch {
          return false;
        } finally {
          ent?.fill(0);
          priv?.fill(0);
          dek?.fill(0);
        }
      };
      const allStations = stationsOf(inner, self.ws).map((s) => s.id);
      // Bounded parallel station read across ALL workspace stations: omit `at` so `answersOf` NEVER skips a station
      // previously recorded in `silentOf` (a recovered station holding an existing personal vault is still given the
      // full 1_000 ms window after the first healthy response, while truly asleep stations still bound cleanly at 1_000 ms).
      const readAllStations = (): Effect.Effect<{ anyUnchecked: boolean; checked: Set<string> }> =>
        Effect.gen(function* () {
          const checked = new Set<string>();
          if (allStations.length === 0) return { anyUnchecked: true, checked };
          const answers = yield* answersOf(
            inner,
            allStations.map((s) =>
              Effect.map(
                Effect.orElseSucceed(readStationChecked(inner, `${self.ws}/${s}`, { force: true }), () => false),
                (ok) => ({ s, ok }),
              ),
            ),
            (r) => (r._tag === "Success" && r.success.ok ? 1_000 : OTHERS_MS),
          );
          for (const a of answers) {
            if (a._tag === "Success" && a.success.ok) checked.add(a.success.s);
          }
          return { anyUnchecked: checked.size < allStations.length, checked };
        });
      const currentOwnVaults = (): Vault[] =>
        Object.values(held(inner, self.ws).vaults).filter(
          (v) => !v.deleted && v.scope !== "workspace" && (trusted(lock, v) || waitingAs(inner, self.ws, lock, v) !== null) && v.owner === who.sub,
        );
      // Only borrow another device's `BoxCert.recovery` when a committed personal vault for `who.sub` actually exists
      // on a station (active or previously deleted), preventing any path from adopting an uncommitted peer recovery pubkey.
      const hasCommittedOwnVault = (): boolean =>
        Object.values(held(inner, self.ws).vaults).some(
          (v) => v.scope !== "workspace" && (trusted(lock, v) || waitingAs(inner, self.ws, lock, v) !== null) && v.owner === who.sub,
        );
      let theirs = certs(inner, self.ws, lock).filter((c) => c.sub === who.sub && typeof c.recovery === "string").sort((a, b) => b.at - a.at)[0];
      if (theirs !== undefined && !hasCommittedOwnVault()) {
        yield* readAllStations();
        theirs = certs(inner, self.ws, lock).filter((c) => c.sub === who.sub && typeof c.recovery === "string").sort((a, b) => b.at - a.at)[0];
      }
      let words: string | null = null;
      let recovery = theirs !== undefined && hasCommittedOwnVault() ? theirs.recovery! : null;
      let recoverySignPub: string | null = null;
      const recoverySignSeedRef: { seed: Uint8Array | null } = { seed: null };
      const setRecoverySignFromEntropy = (ent: Uint8Array): void => {
        const pair = recoverySignPair(ent);
        recoverySignSeedRef.seed?.fill(0);
        recoverySignPub = pair.pub;
        recoverySignSeedRef.seed = pair.seed;
      };
      const walNow = selectedCerts !== null && sub !== null ? personal.tofuWal(sub) : null;
      const sameWsWal = walNow !== null && walNow.ws === self.ws ? walNow : null;
      let localWords: string | null = null;
      let localRecoveryPub: string | null = null;
      let localRecoverySlot: string | undefined = sameWsWal?.recoverySlot;
      let generatedRecoveryPub: string | null = null;
      let plannedVaultId: string | undefined = sameWsWal?.plannedVaultId;
      let plannedVault: Vault | undefined = sameWsWal?.plannedVault as Vault | undefined;
      const isPermanentKeyLoss = (err: CoreError): boolean =>
        err.code === "key_invalidated" || err.message.includes("key_invalidated");
      const anyPeerCertInvalid = (): boolean => {
        if (selectedCerts === null) return false;
        return selectedCerts
          .filter((c) => c.device !== who.device)
          .some((c) => c.sub !== who.sub || !certOwners(lock, bare(c)).includes(who.sub));
      };
      let made: string | null = null;
      let nonTofuStagedKeep = false;
      let stations: string[] = [];
      let myCert!: BoxCert;
      let boxAt = 0;
      let ownVaults: Vault[] = [];
      let own = false;
      let recoveryId: string | undefined;
      try {
        if (sameWsWal !== null && sub !== null) {
          if (sameWsWal.localRecoveryPub !== undefined) {
            // ALWAYS unseal local recovery entropy first before deciding ownership, even if a peer published a newer
            // BoxCert: distinguish retryable failures (e.g. `user_cancelled`, `Secret Service unavailable`) from
            // permanent local key loss (`null`, `key_invalidated`, or pubkey mismatch) so no user is ever deadlocked.
            const loaded = yield* Effect.result(personal.loadTofuWalRecovery(sub, t("core-misc.vault.reason.turnOn"), sameWsWal.recoverySlot));
            let localRecoveryLost = false;
            if (loaded._tag === "Failure") {
              if (isPermanentKeyLoss(loaded.failure)) localRecoveryLost = true;
              else return yield* Effect.fail(loaded.failure);
            } else if (loaded.success === null) {
              localRecoveryLost = true;
            } else {
              const savedEntropy = loaded.success;
              try {
                yield* wsCap.assertValid();
                if (inner.workspaces.owner(self.ws) !== sub || !able(inner) || safeMode(inner, self.ws) || personal.standing(sub) !== "member") {
                  return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
                }
                const walAfter = personal.tofuWal(sub);
                if (
                  walAfter === null
                  || walAfter.ws !== self.ws
                  || walAfter.root !== sameWsWal.root
                  || walAfter.localRecoveryPub !== sameWsWal.localRecoveryPub
                ) {
                  return yield* fail("vault_not_found", t("core-misc.vault.recoveryChanged"));
                }
                const savedPub = recoveryPair(savedEntropy).pub;
                if (savedPub !== sameWsWal.localRecoveryPub) {
                  localRecoveryLost = true;
                } else {
                  localWords = toWords(savedEntropy);
                  localRecoveryPub = savedPub;
                  generatedRecoveryPub = savedPub;
                  setRecoverySignFromEntropy(savedEntropy);
                }
              } finally {
                savedEntropy.fill(0);
              }
            }
            if (localRecoveryLost) {
              yield* wsCap.assertValid();
              if (inner.workspaces.owner(self.ws) !== sub || !able(inner) || safeMode(inner, self.ws) || personal.standing(sub) !== "member") {
                return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
              }
              const preCheck = yield* readAllStations();
              const existingOwn = currentOwnVaults();
              if (existingOwn.length > 0) {
                // Personal vault already exists on station while this device's saved recovery entropy is permanently lost:
                // clear the dead WAL (never leaving a permanent "resume" dead end) and report `recoveryLost: true`.
                yield* personal.clearTofuWal(sub);
                changed(inner, self.ws);
                const lockCode = personal.lockRootCode(sub);
                return { words: null, device: who.device, stations: [...preCheck.checked], made: null, recoveryLost: true, ...(lockCode !== null ? { lockCode } : {}) };
              }
              if (preCheck.anyUnchecked) {
                // At least one station is unreachable: cannot prove `plannedVault` never landed there.
                return yield* fail("vault_no_station", t("core-misc.vault.stationsUnreachable"));
              }
              // Every station answered and confirmed NO personal vault exists (and `localRecoveryPub` is never published
              // on `BoxCert` before vault commit, so no peer could borrow it): check live recipients first before
              // regenerating fresh recovery entropy.
              if (anyPeerCertInvalid()) {
                yield* personal.clearTofuWal(sub);
                changed(inner, self.ws);
                return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
              }
              plannedVault = undefined;
              plannedVaultId = `v_${ulid(inner.host)}`;
              const freshEntropy = new Uint8Array(32);
              inner.host.randomBytes(freshEntropy);
              localWords = toWords(freshEntropy);
              recovery = recoveryPair(freshEntropy).pub;
              setRecoverySignFromEntropy(freshEntropy);
              localRecoveryPub = recovery;
              generatedRecoveryPub = recovery;
              try {
                localRecoverySlot = yield* personal.saveTofuWalRecovery(sub, freshEntropy, recovery);
              } finally {
                freshEntropy.fill(0);
              }
              yield* personal.setTofuWalStage(sub, sameWsWal.stage, { localRecoveryPub: recovery, recoverySlot: localRecoverySlot, plannedVaultId, plannedVault: null });
            }
          }
          const plannedBoundToLocal =
            plannedVault !== undefined
            && localWords !== null
            && localRecoveryPub !== null
            && canUnsealVault(plannedVault, localWords);
          if (plannedBoundToLocal) {
            // Planned vault creation record is already sealed to our local recovery pubkey: keep `recovery` aligned to it.
            recovery = localRecoveryPub;
            generatedRecoveryPub = localRecoveryPub;
          } else if (recovery === null && localRecoveryPub !== null) {
            recovery = localRecoveryPub;
            generatedRecoveryPub = localRecoveryPub;
          }
          if (recovery === null) {
            // Reuse `preGenesisEntropy` (already bound into TOFU `seq = 0` `genesis_recovery_pub`) so the 24 words
            // shown to the user, sealed in `recoverySlot`, and recorded in `recovery_pubs[wsTag]` match genesis 1:1.
            const entropy = preGenesisEntropy ?? new Uint8Array(32);
            if (preGenesisEntropy === null) inner.host.randomBytes(entropy);
            preGenesisEntropy = null;
            localWords = toWords(entropy);
            recovery = recoveryPair(entropy).pub;
            setRecoverySignFromEntropy(entropy);
            localRecoveryPub = recovery;
            generatedRecoveryPub = recovery;
            plannedVaultId = plannedVaultId ?? `v_${ulid(inner.host)}`;
            // Seal recovery entropy under `{ user: true }` ONLY for the incomplete TOFU WAL crash window;
            // handed off to `TofuRecoveryKeep` on commit and deleted durably once confirmed or superseded.
            try {
              localRecoverySlot = yield* personal.saveTofuWalRecovery(sub, entropy, recovery);
            } finally {
              entropy.fill(0);
            }
            yield* personal.setTofuWalStage(sub, sameWsWal.stage, { localRecoveryPub: recovery, recoverySlot: localRecoverySlot, plannedVaultId });
          } else if (plannedVaultId === undefined) {
            plannedVaultId = `v_${ulid(inner.host)}`;
            yield* personal.setTofuWalStage(sub, sameWsWal.stage, { plannedVaultId });
          }
        } else if (recovery === null) {
          const entropy = preGenesisEntropy ?? new Uint8Array(32);
          if (preGenesisEntropy === null) inner.host.randomBytes(entropy);
          preGenesisEntropy = null;
          try {
            words = toWords(entropy);
            recovery = recoveryPair(entropy).pub;
            setRecoverySignFromEntropy(entropy);
            generatedRecoveryPub = recovery;
            // Non-safe-mode ordinary `setup` shares the same crash-safe durability as TOFU: seal recovery entropy under
            // `{ user: true }` BEFORE `PUT /vault/vaults` so a crash or lost receipt after the station commits never loses words.
            if (!safeMode(inner, self.ws) && sub !== null && inner.host.secureSet) {
              localRecoverySlot = yield* personal.saveTofuWalRecovery(sub, entropy, recovery);
            }
          } finally {
            entropy.fill(0);
          }
        }
        yield* wsCap.assertValid();
        boxAt = yield* nextBoxCertAt(inner, self.ws, lock, who.device);
        // Unified two-phase commit across BOTH TOFU and ordinary `setup`: NEVER publish a freshly generated uncommitted
        // recovery pubkey on `BoxCert` BEFORE `self.create` commits the personal vault on a station! That guarantees no
        // peer device can ever borrow an uncommitted recovery pubkey, and `alignedCert` publishes it immediately after
        // commit (backed by durable public-only `VaultRecoveryState` in case of a crash before publish finishes).
        const preCommitRecovery =
          generatedRecoveryPub !== null && recovery === generatedRecoveryPub ? undefined : recovery;
        myCert = sign(
          {
            v: 1 as const,
            ws: self.ws,
            device: who.device,
            box: pub,
            ...(preCommitRecovery !== undefined && preCommitRecovery !== null ? { recovery: preCommitRecovery } : {}),
            at: boxAt,
          },
          TAG.box,
          signer,
        );
        const published = yield* Effect.result(self.#publish(myCert));
        if (published._tag === "Failure") {
          // (refused by the stations' rules or lock: no vault made, so words made for one now are let go of; a TOFU
          // WAL's are kept for its retry)
          if (sameWsWal === null && generatedRecoveryPub !== null && localRecoverySlot !== undefined && inner.host.secureDelete) {
            yield* Effect.ignore(inner.host.secureDelete(localRecoverySlot));
          }
          return yield* Effect.fail(published.failure);
        }
        stations = published.success;
        const walRoot = sameWsWal?.root;
        if (sameWsWal !== null && sub !== null) {
          // Guard against concurrent `forget()` / root replacement retiring this WAL during `#publish(myCert)`.
          yield* wsCap.assertValid();
          if (personal.tofuWal(sub)?.root !== walRoot) {
            return yield* fail("tofu_already_pinned", t("core-misc.personal.outside"));
          }
          yield* personal.setTofuWalStage(sub, "cert_published", {
            expectedRoot: walRoot,
            ...(localRecoveryPub !== null ? { localRecoveryPub } : {}),
            ...(localRecoverySlot !== undefined ? { recoverySlot: localRecoverySlot } : {}),
            ...(plannedVaultId ? { plannedVaultId } : {}),
          });
        }
        // Reconcile ALL workspace stations in parallel (bounded so an asleep station never hangs setup, while any
        // slower online station holding an existing personal vault is discovered before creating a duplicate vault).
        const postCheck = yield* readAllStations();
        const anyStationUnchecked = postCheck.anyUnchecked;
        const readFailed = stations.some((s) => !postCheck.checked.has(s));
        // Target a station in `self.ws` that already accepted the batch personal chain `seq=0..N` when creating the TOFU vault.
        const preferredStation = sameWsWal !== null
          ? (chainStations
              .filter((addr) => addr.startsWith(`${self.ws}/`))
              .map((addr) => addr.slice(self.ws.length + 1))
              .find((id) => stations.includes(id)) ?? stations[0] ?? null)
          : null;
        const exactRecipients: Vouched[] | undefined = sameWsWal !== null && selectedCerts !== null
          ? [{ ...myCert, sub: who.sub }, ...selectedCerts.filter((c) => c.device !== who.device)]
          : undefined;
        // Inspect existing personal vaults for `who.sub` rather than a boolean: verify exact committed vault ownership
        // against our local recovery words via `openSeal` on BOTH newly created/replayed `made` and existing `ownVaults`.
        ownVaults = currentOwnVaults();
        own = ownVaults.length > 0;
        if (!own && !readFailed) {
          yield* wsCap.assertValid();
          if (exactRecipients !== undefined && sub !== null) {
            // If any originally selected TOFU peer was revoked on the live personal lock before the vault landed on
            // any station (`!own && !anyStationUnchecked`), safely clear the stale WAL + local recovery key (since
            // `localRecoveryPub` was never published on `BoxCert` before commit, no peer could borrow it).
            const anyRecipientInvalid = exactRecipients.some((c) => c.sub !== who.sub || !certOwners(lock, bare(c)).includes(who.sub));
            if (anyRecipientInvalid) {
              if (anyStationUnchecked) {
                // At least one workspace station was unreachable: cannot prove `plannedVault` did not land there.
                // Retain WAL and recovery entropy until every station can be reconciled.
                return yield* fail("vault_no_station", t("core-misc.vault.stationsUnreachable"));
              }
              yield* personal.clearTofuWal(sub);
              changed(inner, self.ws);
              return yield* fail("tofu_snapshot_stale", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
            }
            // For TOFU setup, persist the signed `plannedVault` BEFORE the first `PUT /vault/vaults` so any retry
            // replays the exact same signed creation record (never generating a second split-brain DEK for the same id).
            const created = (yield* self.create(
              t("core-misc.vault.personal"),
              preferredStation,
              {
                exactRecipients,
                recovery,
                allowLocalFallback: false,
                ...(plannedVaultId ? { fixedId: plannedVaultId } : {}),
                ...(plannedVault !== undefined ? { plannedVault } : {}),
                onPrepared: (prepared: Vault) =>
                  Effect.gen(function* () {
                    if (localRecoveryPub !== null) {
                      yield* recordVaultRecovery(inner, who.sub, self.ws, prepared.id, localRecoveryPub, true);
                    }
                    yield* personal.setTofuWalStage(sub, "cert_published", {
                      expectedRoot: walRoot,
                      ...(localRecoveryPub !== null ? { localRecoveryPub } : {}),
                      ...(localRecoverySlot !== undefined ? { recoverySlot: localRecoverySlot } : {}),
                      plannedVaultId: prepared.id,
                      plannedVault: prepared,
                    });
                  }),
              },
            )) as { id: string };
            made = created.id;
          } else {
            const canStageNonTofu =
              generatedRecoveryPub !== null
              && localRecoverySlot !== undefined
              && !safeMode(inner, self.ws)
              && sub !== null;
            // (not made where the stations are not reached or the person's vault is there already: what follows sees
            // to it; refused by their rules or lock, that refusal, never a setup said done with no vault)
            made = yield* Effect.catch(
              Effect.map(
                self.create(
                  t("core-misc.vault.personal"),
                  preferredStation,
                  {
                    ...(recovery !== null ? { recovery } : {}),
                    ...(generatedRecoveryPub !== null
                      ? {
                          onPrepared: (prepared: Vault) =>
                            Effect.gen(function* () {
                              yield* recordVaultRecovery(inner, who.sub, self.ws, prepared.id, generatedRecoveryPub!, true);
                              if (canStageNonTofu) {
                                yield* personal.stageUnverifiedTofuRecovery(sub!, {
                                  ws: self.ws,
                                  localRecoveryPub: generatedRecoveryPub!,
                                  vaultId: prepared.id,
                                  plannedVault: prepared,
                                  recoverySlot: localRecoverySlot!,
                                });
                                nonTofuStagedKeep = true;
                              }
                            }),
                        }
                      : {}),
                  },
                ),
                (m) => (m as { id: string }).id,
              ),
              (e) => Effect.gen(function* () {
                if (!ruleRefused(e)) return null;
                if (!nonTofuStagedKeep && localRecoverySlot !== undefined && inner.host.secureDelete) {
                  yield* Effect.ignore(inner.host.secureDelete(localRecoverySlot));
                }
                return yield* Effect.fail(e);
              }),
            );
          }
        }
      const isVaultRecoveryConfirmed = (vaultId: string, recPub: string): boolean => {
        const cur = held(inner, self.ws);
        return vaultRecoveryConfirmedOnStation(cur, cur.vaults[vaultId], recPub, fits(inner, self.ws));
      };
      const pinPersonRecoveryPub = () =>
        Effect.gen(function* () {
          if (
            safeMode(inner, self.ws)
            || sub === null
            || recoverySignPub === null
            || recoverySignSeedRef.seed === null
          ) {
            return;
          }
          const myRootNow = currentPersonalRoot(inner, self.ws, sub);
          if (myRootNow === null || !/^[0-9a-f]{64}$/.test(myRootNow)) return;
          const wsTag = recoveryWsTag(sub, self.ws);
          const curPub = personal.chain(sub)?.recoveryPubs?.[wsTag];
          if (curPub === undefined) {
            const pubSig = signPersonRecoveryPub(recoverySignSeedRef.seed, sub, wsTag, myRootNow);
            yield* queueAndFlushPersonRecovery(inner, self.ws, sub, {
              wsTag,
              root: myRootNow,
              pub: recoverySignPub,
              sig: pubSig,
            });
          } else {
            yield* queueAndFlushPersonRecovery(inner, self.ws, sub);
          }
        });
      const publishCommittedRecoveryCert = (recPub: string, vaultId: string): Effect.Effect<void, CoreError> =>
        Effect.gen(function* () {
          const alreadyPublished = myCert.recovery === recPub;
          yield* recordVaultRecovery(inner, who.sub, self.ws, vaultId, recPub, !alreadyPublished);
          if (!alreadyPublished) {
            // Strict unified commitment gate (online, `localFallback`, and zero-station offline setup): NEVER place
            // `alignedCert` carrying `recPub` into `h.boxes` or send it to `/vault/boxes` until at least one station
            // confirms a verified signed version of `vaultId` carrying `recoveryPub === recPub` at `recoveryEpoch ===
            // epoch`. Later `spread()`, `readStationChecked()`, and `heard("vault")` route through the same gate.
            const hasStations = stationsOf(inner, self.ws).length > 0;
            const vaultConfirmed = isVaultRecoveryConfirmed(vaultId, recPub);
            if (hasStations && vaultConfirmed) {
              // Fail closed on host watermark read/write error: skip signing/sending and retain `pending` for retry
              // without aborting `setup()` after the vault itself has already committed.
              const alignedAt = yield* Effect.orElseSucceed(nextBoxCertAt(inner, self.ws, lock, who.device, boxAt), () => null);
              if (alignedAt !== null) {
                const alignedCert = sign(
                  { v: 1 as const, ws: self.ws, device: who.device, box: pub, recovery: recPub, at: alignedAt },
                  TAG.box,
                  signer,
                );
                const confirmed = yield* self.#publishConfirmedRecovery(alignedCert, who.sub, () => isVaultRecoveryConfirmed(vaultId, recPub));
                if (confirmed) {
                  yield* Effect.ignore(clearPendingRecoveryCert(inner, who.sub, self.ws, recPub, vaultId));
                }
              }
            }
          }
        });
      if (sameWsWal !== null && sub !== null) {
        const madeVault: Vault | null =
          made !== null
            ? (held(inner, self.ws).vaults[made] ?? (plannedVault?.id === made ? plannedVault : null))
            : null;
        const matchedPlanned = plannedVaultId !== undefined
          ? ownVaults.find((v) =>
              v.id === plannedVaultId
              && (plannedVault === undefined || v.seq > plannedVault.seq || v.recovery === plannedVault.recovery))
            ?? null
          : null;
        const committedWithLocalWords: Vault | null =
          localWords !== null && localRecoveryPub !== null
            ? (madeVault !== null
                ? (canUnsealVault(madeVault, localWords) ? madeVault : null)
                : matchedPlanned !== null && canUnsealVault(matchedPlanned, localWords)
                  ? matchedPlanned
                  : ownVaults.find((v) => canUnsealVault(v, localWords!)) ?? null)
            : null;
        if (committedWithLocalWords !== null && localRecoveryPub !== null && localWords !== null) {
          // Two-phase durability: cryptographically proven via `openSeal` that the committed personal vault (whether
          // newly created, replayed from `plannedVault`, or already on station) is unsealable by our local recovery words.
          // Move recovery state into decoupled `TofuRecoveryKeep` and delete `tofuWalAs(sub)` completely.
          words = localWords;
          recoveryId = localRecoveryPub;
          yield* recordVaultRecovery(inner, who.sub, self.ws, committedWithLocalWords.id, localRecoveryPub, true);
          yield* personal.commitTofuRecovery(sub, {
            ws: self.ws,
            localRecoveryPub,
            vaultId: committedWithLocalWords.id,
            recoverySlot: localRecoverySlot,
          });
          yield* publishCommittedRecoveryCert(localRecoveryPub, committedWithLocalWords.id);
          yield* pinPersonRecoveryPub();
          changed(inner, self.ws);
        } else if (made !== null || own) {
          if (sameWsWal.localRecoveryPub !== undefined && localWords === null) {
            return yield* fail("vault_recovery_lost", t("core-misc.vault.recoveryLost"));
          }
          words = null;
          yield* personal.clearTofuWal(sub);
          changed(inner, self.ws);
        }
        // If `readFailed && !own`, retain WAL + `{ user: true }` sealed recovery entropy so the next explicit setup retry
        // replays `plannedVault` / `exactRecipients` and delivers the exact recovery words once committed.
      } else if (generatedRecoveryPub !== null) {
        if (made !== null) {
          const hasStations = stationsOf(inner, self.ws).length > 0;
          const vaultOnStation = isVaultRecoveryConfirmed(made, generatedRecoveryPub);
          if (nonTofuStagedKeep && sub !== null) {
            if (vaultOnStation || !hasStations) {
              yield* Effect.ignore(personal.promoteTofuRecoveryKeep(sub, generatedRecoveryPub, made));
            }
            recoveryId = generatedRecoveryPub;
          }
          yield* publishCommittedRecoveryCert(generatedRecoveryPub, made);
          if (vaultOnStation || !hasStations) {
            yield* pinPersonRecoveryPub();
          }
          changed(inner, self.ws);
        } else {
          // Vault did NOT commit (e.g. another device created it first or `create` failed): NEVER hand out unbacked
          // recovery words or leave an uncommitted recovery pubkey on `BoxCert`. If `onPrepared` never staged a keep,
          // delete the unused entropy slot cleanly; if `onPrepared` staged an unverified keep, leave it for reconciliation.
          words = null;
          if (!nonTofuStagedKeep && localRecoverySlot !== undefined && inner.host.secureDelete) {
            yield* Effect.ignore(inner.host.secureDelete(localRecoverySlot));
          }
          if (own) {
            const peerRecovery = certs(inner, self.ws, lock)
              .filter((c) => c.sub === who.sub && c.device !== who.device && typeof c.recovery === "string")
              .sort((a, b) => b.at - a.at)[0]?.recovery;
            if (typeof peerRecovery === "string") {
              const peerCertAt = yield* Effect.orElseSucceed(nextBoxCertAt(inner, self.ws, lock, who.device, boxAt), () => null);
              if (peerCertAt !== null) {
                const alignedCert = sign(
                  { v: 1 as const, ws: self.ws, device: who.device, box: pub, recovery: peerRecovery, at: peerCertAt },
                  TAG.box,
                  signer,
                );
                yield* Effect.ignore(self.#publish(alignedCert));
              }
            }
          }
        }
      }
      } finally {
        preGenesisEntropy?.fill(0);
        preGenesisEntropy = null;
        recoverySignSeedRef.seed?.fill(0);
        recoverySignSeedRef.seed = null;
      }
      // What a station still keeps unencrypted from before moved into the vault just made, its key in hand (nobody
      // asked again); what is left, or comes later, the page offers to move (`plainLeft`, `migrate`). Thread `wsCap`
      // so any auth/vault-lock invalidation during migration is caught by the final recovery-word check below.
      if (made !== null && Object.values(held(inner, self.ws).plain).some((r) => !r.deleted)) {
        yield* Effect.ignore(self.migrate(wsCap), { log: "Unhandled", message: "plain secrets moved into the vault" });
      }
      // Final authorization check AFTER all async steps (biometrics, station reads, vault commit, plain migration)
      // immediately before emitting any plaintext recovery words.
      if (words !== null) {
        yield* wsCap.assertValid();
        if (
          sub !== null
          && (inner.workspaces.owner(self.ws) !== sub
            || (sameWsWal !== null && (!able(inner) || safeMode(inner, self.ws)))
            || (!safeMode(inner, self.ws) && able(inner) && personal.standing(sub) !== "member"))
        ) {
          return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
        }
      }
      const lockCode = sub !== null ? personal.lockRootCode(sub) : null;
      return {
        words,
        device: who.device,
        stations,
        made,
        ...(words !== null && recoveryId !== undefined ? { recoveryId } : {}),
        ...(lockCode !== null ? { lockCode } : {}),
      };
    });
    return ownerSub !== null ? setupTurn(inner, ownerSub).withPermits(1)(body) : body;
  }

  /// Best-effort flush of any durable `PendingRecoveryCert` onto this device's `BoxCert` using `Signer.load`
  /// (never prompts biometrics). Called from `revealPendingRecovery` and `confirmRecovery` in addition to `#rekey`.
  /// Publish a `BoxCert` carrying `cert.recovery` and return `true` ONLY when at least one station responds with a
  /// `{ box }` that is either canonical-identical to our signed `cert` OR passes `rules.cert_ok_js(lock, ret, false)`
  /// (proving the signer is actually authorized to sign for `cert.device` under the current lock) AND carries
  /// `ret.recovery === cert.recovery`. If a station returns HTTP 200 with a newer recovery-less authorized cert
  /// (`had.at > cert.at`), updates local `h.boxes` so the next retry advances `at` and returns `false`.
  #publishConfirmedRecovery(cert: BoxCert, sub: string, guard?: () => boolean): Effect.Effect<boolean> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      if (guard !== undefined && !guard()) return false;
      const stations = stationsOf(inner, self.ws);
      if (stations.length === 0) return false;
      // Do NOT place `cert` into `h.boxes` before a station confirms it and `guard()` still holds: otherwise a
      // cancelled or superseded send would leave stale `cert` in `h.boxes` for ordinary `readStation` backfill!
      const expectedCanonical = canonical(cert);
      const isAuthorizedCert = (ret: unknown): ret is BoxCert => {
        if (ret === undefined || ret === null || typeof ret !== "object") return false;
        const c = ret as BoxCert;
        if (c.ws !== cert.ws || c.device !== cert.device) return false;
        if (canonical(c) === expectedCanonical) return true;
        const lock = lockOf(inner, self.ws);
        if (lock instanceof CoreError || rules.cert_ok_js(lock, c, false, rulesCrypto) !== null) return false;
        return certOwners(lock, c, false).includes(sub) && (c.sig?.key === cert.sig.key || c.box === cert.box);
      };
      const results = yield* answersOf(
        inner,
        stations.map((s) =>
          self.#station(s.id, "PUT", "/vault/boxes", cert, guard).pipe(
            Effect.map((res) => {
              kept(inner, self.ws, s.id);
              if (guard !== undefined && !guard()) return false;
              const ret = (res as { box?: BoxCert } | null)?.box;
              if (isAuthorizedCert(ret)) {
                change(inner, self.ws, (h) => {
                  mergeBox(h, ret, fits(inner, self.ws));
                });
                return ret.recovery === cert.recovery;
              }
              return false;
            }),
          ),
        ),
        tookOrRefused,
      );
      return results.some((r) => r._tag === "Success" && r.success === true);
    });
  }

  /// Trigger post-commit flush of any pending recovery `BoxCert` for `vaultId` once `spread()`, `readStationChecked()`,
  /// `heard("vault")`, or `heard("vault-box")` updates station state; always checks authoritative `h.vaults[id]`.
  flushPendingRecovery(sub: string, vaultId?: string): Effect.Effect<void> {
    return this.#flushPendingRecoveryCert(sub, undefined, vaultId);
  }

  /// Best-effort flush of any durable pending recovery certs onto this device's `BoxCert` using `Signer.load`
  /// (never prompts biometrics). Enforces the SAME cryptographic station-commitment gate as initial setup against
  /// the authoritative current `h.vaults[target.vaultId]`, fails closed on host storage read errors for
  /// `VaultRecoveryState`, AND re-checks both `VaultRecoveryState.pending` and `h.vaults[target.vaultId]` after
  /// async signer/`BOX_PUB`/`nextBoxCertAt` loads and across the guarded send boundary so a concurrent `recover()`
  /// superseding the vault can NEVER be overwritten by an already-started flush.
  #flushPendingRecoveryCert(sub: string, onlyRecoveryPub?: string, onlyVaultId?: string): Effect.Effect<void> {
    const self = this;
    return Effect.ignore(
      this.#certifying()(Effect.gen(function* () {
        const inner = self.#inner;
        const state = yield* readVaultRecoveryStateStrict(inner, sub, self.ws);
        if (state === null || state.pending.length === 0) return;
        const target = onlyRecoveryPub !== undefined
          ? state.pending.find((p) => p.recoveryPub === onlyRecoveryPub && (onlyVaultId === undefined || p.vaultId === onlyVaultId))
          : onlyVaultId !== undefined
            ? state.pending.find((p) => p.vaultId === onlyVaultId)
            : state.pending[state.pending.length - 1];
        if (target === undefined) return;
        const isVaultCurrent = (): boolean => {
          const curH = held(inner, self.ws);
          return vaultRecoveryConfirmedOnStation(curH, curH.vaults[target.vaultId], target.recoveryPub, fits(inner, self.ws));
        };
        if (!isVaultCurrent()) return;
        const { lock, signer, self: who } = yield* self.#ready();
        if (who.sub !== sub) return;
        const boxRaw = yield* Effect.orElseSucceed(inner.host.storageGet(BOX_PUB), () => null);
        const boxPub = boxRaw !== null ? new TextDecoder().decode(boxRaw) : certs(inner, self.ws, lock).find((c) => c.device === who.device && c.sub === who.sub)?.box;
        if (typeof boxPub !== "string" || boxPub === "") return;
        // Allocate and durably persist the monotonic `BoxCert.at` watermark BEFORE re-verifying state and signing,
        // so there is zero `yield*` between the final `stillPending && isVaultCurrent()` check and `sign()`, AND
        // even a cold restart in the same wall-clock second can never reuse an earlier sent cert's `at`.
        const certAt = yield* nextBoxCertAt(inner, self.ws, lock, who.device);
        const { stillPending, genAtSign } = yield* recoveryStateLock(inner, sub, self.ws).withPermits(1)(
          Effect.gen(function* () {
            const stateNow = yield* readVaultRecoveryStateStrict(inner, sub, self.ws);
            return {
              stillPending: stateNow?.pending.some((p) => p.vaultId === target.vaultId && p.recoveryPub === target.recoveryPub) === true,
              genAtSign: recoveryStateGen(inner, sub, self.ws),
            };
          }),
        );
        if (!stillPending || !isVaultCurrent()) return;
        const guard = (): boolean => recoveryStateGen(inner, sub, self.ws) === genAtSign && isVaultCurrent();
        const alignedCert = sign(
          {
            v: 1 as const,
            ws: self.ws,
            device: who.device,
            box: boxPub,
            recovery: target.recoveryPub,
            at: certAt,
          },
          TAG.box,
          signer,
        );
        let confirmed = yield* self.#publishConfirmedRecovery(alignedCert, who.sub, guard);
        if (!confirmed && guard()) {
          // If an in-flight older cert landed on a station at `>= alignedCert.at`, `#publishConfirmedRecovery`
          // recorded that authorized cert in `h.boxes`; advance `at` past it and retry once to supersede it.
          const latestAt = verifiedBoxAt(lock, held(inner, self.ws), who.device, who.sub);
          if (latestAt >= alignedCert.at) {
            const retryAt = yield* nextBoxCertAt(inner, self.ws, lock, who.device, latestAt, who.sub);
            if (!guard()) return;
            const retriedCert = sign(
              {
                v: 1 as const,
                ws: self.ws,
                device: who.device,
                box: boxPub,
                recovery: target.recoveryPub,
                at: retryAt,
              },
              TAG.box,
              signer,
            );
            confirmed = yield* self.#publishConfirmedRecovery(retriedCert, who.sub, guard);
          }
        }
        if (confirmed && guard()) {
          yield* Effect.ignore(clearPendingRecoveryCert(inner, sub, self.ws, target.recoveryPub, target.vaultId));
        }
      })),
    );
  }

  /// Explicitly reveal unconfirmed recovery words behind a biometric `{ user: true }` prompt when the user taps
  /// "reveal pending recovery". Never called automatically on page load. Re-verifies workspace capability, account
  /// owner, and exact `TofuRecoveryKeep` identity AFTER ALL async steps (biometrics, station reconciliation, cert flush)
  /// immediately before constructing & returning plaintext words, always zeroing entropy in `finally`.
  revealPendingRecovery(): Effect.Effect<{ words: string; recoveryId: string; unverified?: boolean }, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = self.#wsCap(true);
      yield* wsCap.assertValid();
      const sub = inner.workspaces.owner(self.ws);
      if (sub === null || !able(inner) || safeMode(inner, self.ws)) {
        return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
      }
      const personal = inner.adb.personal();
      const keep = personal.tofuRecoveryKeep(sub, self.ws);
      if (keep === null) {
        return yield* fail("vault_not_found", t("core-misc.vault.recoveryChanged"));
      }
      const loaded = yield* Effect.result(personal.loadTofuWalRecovery(sub, t("core-misc.vault.reason.turnOn"), keep.recoverySlot));
      if (loaded._tag === "Failure") {
        if (loaded.failure.code === "key_invalidated" || loaded.failure.message.includes("key_invalidated")) {
          yield* personal.clearTofuRecovery(sub, { localRecoveryPub: keep.localRecoveryPub });
          changed(inner, self.ws);
          return yield* fail("vault_recovery_lost", t("core-misc.vault.recoveryLost"));
        }
        return yield* Effect.fail(loaded.failure);
      }
      const savedEntropy = loaded.success;
      if (savedEntropy === null) {
        yield* personal.clearTofuRecovery(sub, { localRecoveryPub: keep.localRecoveryPub });
        changed(inner, self.ws);
        return yield* fail("vault_recovery_lost", t("core-misc.vault.recoveryLost"));
      }
      try {
        yield* wsCap.assertValid();
        if (inner.workspaces.owner(self.ws) !== sub || !able(inner) || safeMode(inner, self.ws)) {
          return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
        }
        const keepAfter = personal.tofuRecoveryKeep(sub, self.ws);
        if (
          keepAfter === null
          || keepAfter.localRecoveryPub !== keep.localRecoveryPub
          || keepAfter.recoverySlot !== keep.recoverySlot
        ) {
          return yield* fail("vault_not_found", t("core-misc.vault.recoveryChanged"));
        }
        const pair = recoveryPair(savedEntropy);
        try {
          if (pair.pub !== keepAfter.localRecoveryPub) {
            yield* personal.clearTofuRecovery(sub, { localRecoveryPub: keepAfter.localRecoveryPub });
            changed(inner, self.ws);
            return yield* fail("vault_recovery_lost", t("core-misc.vault.recoveryLost"));
          }
          let unverified = keepAfter.status === "unverified";
          if (unverified) {
            // Reconcile against live stations: if the planned vault actually landed and unseals with this recovery key,
            // promote the keep to `"committed"` and record its exact `byVault[matched.id]` recovery mapping.
            for (const s of stationsOf(inner, self.ws)) {
              yield* Effect.ignore(readStationChecked(inner, `${self.ws}/${s.id}`, { force: true }));
            }
            const hasStations = stationsOf(inner, self.ws).length > 0;
            const hNow = held(inner, self.ws);
            const candidates = Object.values(hNow.vaults).filter(
              (v) =>
                !v.deleted
                && v.scope !== "workspace"
                && v.owner === sub
                && typeof v.recovery === "string"
                && (!hasStations || Object.keys(hNow.on[v.id] ?? {}).length > 0),
            );
            let matched: Vault | null = null;
            for (const v of candidates) {
              if (keepAfter.vaultId !== undefined && v.id !== keepAfter.vaultId) continue;
              try {
                const dek = openSeal(pair.priv, v.recovery!, keyContext(self.ws, v.id, v.epoch));
                const ok = dek.length > 0;
                dek.fill(0);
                if (ok) {
                  matched = v;
                  break;
                }
              } catch {
                // not sealed to this recovery key
              }
            }
            if (matched !== null) {
              yield* Effect.ignore(recordVaultRecovery(inner, sub, self.ws, matched.id, keepAfter.localRecoveryPub, true));
              yield* Effect.ignore(personal.promoteTofuRecoveryKeep(sub, keepAfter.localRecoveryPub, matched.id));
              unverified = false;
              changed(inner, self.ws);
            }
          }
          if (!unverified) {
            yield* self.#flushPendingRecoveryCert(sub, keepAfter.localRecoveryPub);
            const myRootNow = currentPersonalRoot(inner, self.ws, sub);
            if (myRootNow !== null && /^[0-9a-f]{64}$/.test(myRootNow)) {
              const wsTag = recoveryWsTag(sub, self.ws);
              const recSign = recoverySignPair(savedEntropy);
              try {
                const curPub = personal.chain(sub)?.recoveryPubs?.[wsTag];
                if (curPub === undefined) {
                  const pubSig = signPersonRecoveryPub(recSign.seed, sub, wsTag, myRootNow);
                  yield* queueAndFlushPersonRecovery(inner, self.ws, sub, {
                    wsTag,
                    root: myRootNow,
                    pub: recSign.pub,
                    sig: pubSig,
                  });
                } else {
                  yield* queueAndFlushPersonRecovery(inner, self.ws, sub);
                }
              } finally {
                recSign.seed.fill(0);
              }
            }
          }
          // Final post-async capability, owner, and record-identity gate immediately before emitting plaintext words
          // (catches any `vault.lock` / `vaultGen` bump or account/record change that occurred during station reads or cert flush).
          yield* wsCap.assertValid();
          if (inner.workspaces.owner(self.ws) !== sub || !able(inner) || safeMode(inner, self.ws)) {
            return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
          }
          const keepFinal = personal.tofuRecoveryKeep(sub, self.ws);
          if (
            keepFinal === null
            || keepFinal.localRecoveryPub !== keep.localRecoveryPub
            || keepFinal.recoverySlot !== keep.recoverySlot
          ) {
            return yield* fail("vault_not_found", t("core-misc.vault.recoveryChanged"));
          }
          const revealedWords = toWords(savedEntropy);
          return unverified
            ? { words: revealedWords, recoveryId: keepFinal.localRecoveryPub, unverified: true }
            : { words: revealedWords, recoveryId: keepFinal.localRecoveryPub };
        } finally {
          pair.priv.fill(0);
        }
      } finally {
        savedEntropy.fill(0);
      }
    });
  }

  /// Explicitly confirm that the user has saved (or dismissed) the specific pending recovery record identified by
  /// `recoveryId` (`localRecoveryPub`), durably recording `cleanup_pending` before deleting its sealed recovery entropy.
  /// When `recoveryId` is provided, NEVER deletes any other recovery record in the same workspace. Opportunistically
  /// flushes any matching pending `BoxCert` (keeping the non-secret cert record on disk if not confirmed stored).
  confirmRecovery(recoveryId?: string): Effect.Effect<{ ok: true }, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = self.#wsCap();
      yield* wsCap.assertValid();
      const sub = inner.workspaces.owner(self.ws);
      if (sub !== null) {
        const personal = inner.adb.personal();
        yield* self.#flushPendingRecoveryCert(sub, recoveryId);
        yield* queueAndFlushPersonRecovery(inner, self.ws, sub);
        if (recoveryId !== undefined && recoveryId !== "") {
          yield* personal.confirmAndClearTofuRecovery(sub, { localRecoveryPub: recoveryId });
          changed(inner, self.ws);
        } else {
          const keep = personal.tofuRecoveryKeep(sub, self.ws);
          if (keep !== null) {
            yield* personal.confirmAndClearTofuRecovery(sub, { localRecoveryPub: keep.localRecoveryPub });
            changed(inner, self.ws);
          } else if (personal.hasTofuRecoveryCleanupPending(sub, self.ws)) {
            yield* personal.confirmAndClearTofuRecovery(sub, { ws: self.ws });
            changed(inner, self.ws);
          } else if (personal.hasTofuCleanupPending(sub)) {
            yield* personal.confirmAndClearTofuWal(sub);
            changed(inner, self.ws);
          }
        }
      }
      return { ok: true as const };
    });
  }

  /// Explicitly adopt a pending first-time TOFU personal lock on Device B, verifying exact root/head/lockCodeDigest
  /// and unsealing `[preregSecretAs(sub), BOX_KEY]` in a single biometric prompt, then syncing and unsealing the
  /// personal vault key immediately so the user is not prompted a second time.
  acceptTofu(opts: { genesis: string; head: string; lockCodeDigest: string }): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = self.#wsCap();
      yield* wsCap.assertValid();
      yield* lockRead(inner, self.ws);
      const sub = inner.workspaces.owner(self.ws);
      if (sub === null || !able(inner) || safeMode(inner, self.ws)) {
        return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
      }
      if (!opts.genesis || !opts.head || !opts.lockCodeDigest) {
        return yield* Effect.fail(CoreError.invalid("genesis, head, and lockCodeDigest are required"));
      }
      const personal = inner.adb.personal();
      const accepted = yield* personal.acceptTofu(sub, {
        genesis: opts.genesis,
        head: opts.head,
        lockCodeDigest: opts.lockCodeDigest,
        reason: t("core-misc.vault.reason.turnOn"),
        extraKeys: [BOX_KEY],
        validate: () => wsCap.isValid(),
      });
      const boxPriv = accepted.extra[0] ?? null;
      let unlocked = false;
      try {
        yield* wsCap.assertValid();
        // Pull the vault (whose key was already sealed to our pre-reg `box_cert`) from all workspace stations.
        for (const s of stationsOf(inner, self.ws)) {
          yield* Effect.ignore(readStationChecked(inner, `${self.ws}/${s.id}`, { force: true }), { log: "Unhandled", message: "vault read after TOFU accept" });
        }
        if (boxPriv !== null && boxPriv.length === 32 && wsCap.isValid()) {
          const myBoxPub = boxPublic(boxPriv);
          const myBase = inner.meshNow()?.deviceId() ?? baseOf(inner) ?? "";
          const lock = lockOf(inner, self.ws);
          if (!(lock instanceof CoreError) && myBase !== "") {
            for (const v of Object.values(held(inner, self.ws).vaults)) {
              if (v.deleted || v.scope === "workspace" || v.owner !== sub || !trusted(lock, v)) continue;
              const mine = v.keys.find((k) => k.cert.device === myBase && k.cert.box === myBoxPub);
              if (!mine) continue;
              const opened = yield* Effect.result(Effect.try({ try: () => openSeal(boxPriv, mine.wrapped, keyContext(self.ws, v.id, v.epoch)), catch: asCoreError }));
              if (opened._tag === "Success") {
                if (self.#keep(v, opened.success, wsCap.narrowVault(v.id))) {
                  unlocked = true;
                } else {
                  opened.success.fill(0);
                }
              }
            }
          }
        }
      } finally {
        for (const b of accepted.extra) b?.fill(0);
      }
      autoBox(inner, self.ws);
      changed(inner, self.ws);
      const lockCode = personal.lockRootCode(sub);
      return { adopted: true, unlocked, ...(lockCode !== null ? { lockCode } : {}) };
    });
  }

  /// Explicitly reject a pending TOFU candidate root on Device B without wiping its pre-registration slot.
  rejectTofu(genesis: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      yield* lockRead(inner, self.ws);
      const sub = inner.workspaces.owner(self.ws);
      if (sub === null || !genesis) return yield* Effect.fail(CoreError.invalid("genesis"));
      yield* inner.adb.personal().rejectTofu(sub, genesis);
      changed(inner, self.ws);
      return { rejected: true };
    });
  }

  /// This device's certificate published to the workspace's stations (each told: the members' devices hear of it) and
  /// kept here as one takes it; the stations that took it. None did (none online, none in the workspace): kept here and
  /// brought to each as it is next read (`readStation`). None took it and one refused it by its rules or lock
  /// (`ruleRefused`, its lock not the one this device is on): that refusal, nothing kept, so this device is never shown
  /// set up by a certificate no station takes.
  #publish(cert: BoxCert): Effect.Effect<string[], CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const keepHere = () => change(inner, self.ws, (h) => {
        mergeBox(h, cert, fits(inner, self.ws));
      });
      const stations = stationsOf(inner, self.ws);
      if (stations.length === 0) {
        keepHere();
        return [];
      }
      // (done once one took it: a station gone silent is not waited on, the others still told it; lock.ts answersOf. Each
      // that takes it keeps vaults, a later one than the first too: one refused before, since updated, is no more.)
      // Verify the returned receipt when present so a legacy single-slot station that kept another member's higher-at
      // cert under the same device ID is never misreported as having stored ours.
      const expectedCanonical = canonical(cert);
      const published = yield* answersOf(inner, stations.map((s) => self.#station(s.id, "PUT", "/vault/boxes", cert).pipe(
        Effect.flatMap((res) => {
          const ret = get(res, "box");
          if (!isObject(ret)) return Effect.fail(new CoreError("vault_box_unconfirmed", "station omitted box certificate receipt"));
          const retKey = isObject(ret.sig) && typeof ret.sig.key === "string" ? ret.sig.key : "";
          const retAt = typeof ret.at === "number" ? ret.at : -1;
          const sameRecovery = (typeof ret.recovery === "string" ? ret.recovery : "") === (typeof cert.recovery === "string" ? cert.recovery : "");
          const exactEcho = canonical(ret) === expectedCanonical;
          const newerValid =
            ret.v === 1 && ret.ws === cert.ws && ret.device === cert.device && retKey === cert.sig.key
            && retAt > cert.at && ret.box === cert.box && sameRecovery && signedOk(ret as BoxCert, TAG.box);
          if (!exactEcho && !newerValid) return Effect.fail(new CoreError("vault_box_unconfirmed", "station kept a different certificate"));
          // (kept as each takes it: one answering after the others were given up on keeps it here too)
          keepHere();
          kept(inner, self.ws, s.id);
          return Effect.succeed(s.id);
        }),
      )), tookOrRefused);
      const took = published.flatMap((r) => (r._tag === "Success" ? [r.success] : []));
      if (took.length > 0) return took;
      const refused = published.flatMap((r) => (r._tag === "Failure" && ruleRefused(r.failure) ? [r.failure] : []));
      if (refused.length > 0) return yield* Effect.fail(refused[0]!);
      keepHere();
      return [];
    });
  }

  /// Publish a standalone signed `KeyAsk` to the workspace's stations (`PUT /vault/asks`) and keep it locally once at
  /// least one station accepts it (so subsequent clicks advance monotonically and newly-online stations receive it on
  /// reconnect). Fails clearly when no station accepts the request (offline or pre-`/vault/asks` station) so the UI
  /// never falsely reports success. Across all stations queried for one user choice (`attempt`), if any station echoes a
  /// verified higher/equal-`at` ask addressed to a *different* recipient (`to !== record.to`, e.g. clock skew or stale
  /// cache), each distinct station may advance the conflict watermark at most once (`attempt.bumped`): foreground
  /// conflicts retry inline, and late conflicts after a confirmed foreground send coalesce into serialized background
  /// convergence under `#certifying()`. Once the foreground call fails with zero confirmations (`attempt.confirmed ===
  /// false`), late receipts never trigger hidden background writes.
  #publishAsk(
    record: KeyAsk,
    attempt: {
      resign: (nextAt: number) => KeyAsk;
      askGen: number;
      bumped: Set<string>;
      confirmed: boolean;
      maxConflictAt: number;
      lastSentAt: number;
      convergeQueued: boolean;
    },
  ): Effect.Effect<string[], CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const stations = stationsOf(inner, self.ws);
      if (stations.length === 0) return yield* fail("vault_ask_unsent", t("core-misc.vault.askNoStation"));
      attempt.lastSentAt = Math.max(attempt.lastSentAt, record.at);
      const expectedCanonical = canonical(record);
      const genKey = `${self.ws}/${record.vault}`;
      const isCurrentGen = () => mem(inner).askGen.get(genKey) === attempt.askGen;
      const nextConvergeAt = () => {
        const heldMaxAt = asksForVaultDevice(held(inner, self.ws), record.vault, record.device)
          .filter((a) => a.sig?.key === record.sig.key)
          .reduce((m, a) => Math.max(m, a.at), attempt.maxConflictAt);
        return Math.max(attempt.lastSentAt + 1, attempt.maxConflictAt + 1, heldMaxAt + 1);
      };
      const scheduleConverge = () => {
        if (attempt.convergeQueued || !attempt.confirmed || !isCurrentGen()) return;
        attempt.convergeQueued = true;
        inner.runner.fork(
          Effect.ignore(
            self.#certifying()(Effect.gen(function* () {
              attempt.convergeQueued = false;
              if (!isCurrentGen() || !attempt.confirmed) return;
              if (attempt.maxConflictAt < attempt.lastSentAt) return;
              yield* self.#publishAsk(attempt.resign(nextConvergeAt()), attempt);
            })),
            { log: "Unhandled", message: "vault ask late conflict converge" },
          ),
        );
      };
      let settled = false;
      let roundNewConflict = false;
      const published = yield* answersOf(inner, stations.map((s) => self.#station(s.id, "PUT", "/vault/asks", record).pipe(
        Effect.flatMap((res) => {
          const ret = get(res, "ask");
          if (!isObject(ret)) return Effect.fail(new CoreError("vault_ask_unconfirmed", "station omitted key ask receipt"));
          const retKey = isObject(ret.sig) && typeof ret.sig.key === "string" ? ret.sig.key : "";
          const retAt = typeof ret.at === "number" ? ret.at : -1;
          const retTo = get(ret, "to");
          const retToOk = retTo === undefined || (typeof retTo === "string" && retTo !== "" && retTo.length <= 200);
          const exactEcho = canonical(ret) === expectedCanonical;
          const validSameSlot =
            ret.v === 1 && ret.ws === record.ws && ret.vault === record.vault && ret.device === record.device
            && retKey === record.sig.key && ret.box === record.box && retToOk && signedOk(ret as KeyAsk, TAG.ask);
          const sameRecipient = retTo === record.to;
          const newerValidSameTo = validSameSlot && retAt > record.at && sameRecipient;
          if (!exactEcho && !newerValidSameTo) {
            if (validSameSlot && retAt >= record.at && !sameRecipient) {
              change(inner, self.ws, (h) => {
                mergeAsk(h, ret as KeyAsk, fits(inner, self.ws));
              });
              const watermark = settled ? attempt.lastSentAt : record.at;
              if (retAt >= watermark && isCurrentGen() && !attempt.bumped.has(s.id)) {
                attempt.bumped.add(s.id);
                attempt.maxConflictAt = Math.max(attempt.maxConflictAt, retAt);
                if (!settled) {
                  roundNewConflict = true;
                } else if (attempt.confirmed) {
                  scheduleConverge();
                }
              }
            }
            return Effect.fail(new CoreError("vault_ask_unconfirmed", "station kept a different key ask"));
          }
          return Effect.succeed({ id: s.id, ask: ret as KeyAsk });
        }),
      )), tookOrRefused);
      settled = true;
      if (roundNewConflict) {
        return yield* self.#publishAsk(attempt.resign(nextConvergeAt()), attempt);
      }
      const ok = published.flatMap((r) => (r._tag === "Success" ? [r.success] : []));
      if (ok.length === 0) {
        const errs = published.flatMap((r) => (r._tag === "Failure" ? [r.failure] : []));
        // Only treat `400 vault_invalid` as a pre-Wave-6E station when the station returns the exact legacy 7-key shape
        // message (without `to?`), never masking signature/device-trust errors on updated stations.
        const isOldAskShape = (e: CoreError) =>
          record.to !== undefined
          && e.status === 400
          && e.code === "vault_invalid"
          && e.message.includes("{v: 1, ws, vault, device, box, at, sig}");
        if (
          errs.length > 0
          && errs.every((e) => (e.status === 404 && e.code !== "vault_unknown") || isOldAskShape(e))
        ) {
          return yield* fail("vault_station_old", t("core-misc.vault.askStationOld"));
        }
        // A station that answered and turned the ask down (this device is not on the lock it goes by, or the ask does
        // not hold under it) is not one that is offline: say what the person can do about it.
        if (errs.some(isLockTrustRefusal)) {
          return yield* fail("vault_ask_refused", t("core-misc.vault.askRefused"));
        }
        const targetInvalid = errs.find((e) => e.code === "vault_ask_target_invalid");
        if (targetInvalid !== undefined) return yield* fail("vault_ask_target_invalid", t("core-misc.vault.askTargetInvalid"));
        const forbidden = errs.find((e) => e.status === 403);
        if (forbidden !== undefined) return yield* Effect.fail(forbidden);
        if (errs.some((e) => e.code === "vault_ask_unconfirmed")) {
          return yield* fail("vault_ask_unconfirmed", t("core-misc.vault.askUnconfirmed"));
        }
        return yield* fail("vault_ask_unsent", t("core-misc.vault.askNoStation"));
      }
      attempt.confirmed = true;
      change(inner, self.ws, (h) => {
        const fit = fits(inner, self.ws);
        mergeAsk(h, record, fit);
        for (const item of ok) mergeAsk(h, item.ask, fit);
      });
      if (attempt.maxConflictAt >= attempt.lastSentAt) {
        return yield* self.#publishAsk(attempt.resign(nextConvergeAt()), attempt);
      }
      return ok.map((item) => item.id);
    });
  }

  /// Serializes box-certificate and key-ask publications (`ask`, `autoSetUp`) per workspace so concurrent calls never
  /// race on initial setup or monotonic ask timestamps.
  #certifying() {
    const locks = mem(this.#inner).certLocks;
    let one = locks.get(this.ws);
    if (one === undefined) locks.set(this.ws, (one = Semaphore.makeUnsafe(1)));
    return one.withPermits(1);
  }

  /// This device explicitly asking for the key to `vaultId` (or, for legacy callers that omit `vault`, the single
  /// verified unkeyed member vault; rejected if 2+ unkeyed vaults exist): ensures this device's pure `BoxCert` is
  /// published, then sends a standalone signed `KeyAsk` (`PUT /vault/asks`) for that vault alone so managing devices
  /// prompt only for that vault, never other or future vaults. When `to` is provided, only that managing member's
  /// keyed devices are prompted. Already-keyed vaults are skipped. How many stations took it.
  ask(vaultId: string | null = null, to: string | null = null): Effect.Effect<unknown, CoreError> {
    const self = this;
    return this.#certifying()(Effect.gen(function* () {
      const inner = self.#inner;
      const { lock, signer, self: who } = yield* self.#ready();
      const verifiedVault = (id: string): Vault | null => {
        const cur = held(inner, self.ws);
        if (!Object.prototype.hasOwnProperty.call(cur.vaults, id)) return null;
        const v = cur.vaults[id];
        if (!isObject(v) || v.deleted || !Array.isArray(v.members) || !Array.isArray(v.keys) || !v.members.includes(who.sub)) return null;
        return readAs(inner, self.ws, lock, v, who) !== null ? v : null;
      };
      if (vaultId !== null && verifiedVault(vaultId) === null) {
        return yield* Effect.fail(CoreError.invalid("vault"));
      }
      const here = certs(inner, self.ws, lock).find((c) => c.device === who.device && c.sub === who.sub);
      const had = yield* Effect.orElseSucceed(inner.host.storageGet(BOX_PUB), () => null);
      let boxPub = had ? new TextDecoder().decode(had) : null;
      const unkeyedFor = (pub: string): Vault[] => {
        const cur = held(inner, self.ws);
        const out: Vault[] = [];
        for (const id of Object.keys(cur.vaults)) {
          const v = verifiedVault(id);
          if (v !== null && !v.keys.some((k) => k.cert.device === who.device && k.cert.box === pub)) out.push(v);
        }
        return out;
      };
      let certifiedStations: string[] | null = null;
      if (!here || boxPub === null || here.box !== boxPub) {
        // (not set up yet, the vault on another device of the person's, its `autoBox` not done as the person
        // pressed: set up now with a pure BoxCert before sending the standalone KeyAsk; on nowhere, 开启 is theirs)
        if (!onElsewhere(inner, self.ws, lock, who)) return yield* fail("vault_not_set_up", t("core-misc.vault.notSetUp"));
        boxPub = yield* ensureBoxKey(inner);
        if (vaultId === null && unkeyedFor(boxPub).length > 1) return yield* Effect.fail(CoreError.invalid("vault"));
        certifiedStations = yield* self.#certify(lock, signer, who);
      }
      let target: Vault | null;
      if (vaultId !== null) {
        target = verifiedVault(vaultId);
      } else {
        const unkeyed = unkeyedFor(boxPub);
        if (unkeyed.length > 1) return yield* Effect.fail(CoreError.invalid("vault"));
        target = unkeyed[0] ?? null;
      }
      if (target === null) {
        if (vaultId !== null) return yield* Effect.fail(CoreError.invalid("vault"));
        const stations = certifiedStations ?? (yield* self.#certify(lock, signer, who));
        return { asked: stations.length };
      }
      if (target.keys.some((k) => k.cert.device === who.device && k.cert.box === boxPub)) {
        return { asked: 0 };
      }
      const genKey = `${self.ws}/${target.id}`;
      const markFallback = (code: string) => {
        if (to !== null && target.scope === "workspace" && (code === "vault_station_old" || code === "vault_ask_unconfirmed" || code === "vault_ask_target_invalid")) {
          if (!mem(inner).askFallback.has(genKey)) {
            mem(inner).askFallback.add(genKey);
            lockSeen(inner).touch(`vault ${self.ws}`);
          }
        }
      };
      if (to !== null) {
        if (!approversOfVault(lock, certs(inner, self.ws, lock), target, who).has(to)) {
          markFallback("vault_ask_target_invalid");
          return yield* fail("vault_ask_target_invalid", t("core-misc.vault.askTargetInvalid"));
        }
      }
      const myGen = (mem(inner).askGen.get(genKey) ?? 0) + 1;
      mem(inner).askGen.set(genKey, myGen);
      const prevAt = verifiedAskAt(lock, held(inner, self.ws), target.id, who.device, who.sub);
      const at = Math.max(nowS(inner), prevAt + 1);
      const makeRecord = (askAt: number) =>
        sign({ v: 1 as const, ws: self.ws, vault: target.id, device: who.device, box: boxPub, ...(to !== null ? { to } : {}), at: askAt }, TAG.ask, signer);
      const stations = yield* self.#publishAsk(makeRecord(at), {
        resign: makeRecord,
        askGen: myGen,
        bumped: new Set(),
        confirmed: false,
        maxConflictAt: -1,
        lastSentAt: at,
        convergeQueued: false,
      }).pipe(Effect.tapError((e) => Effect.sync(() => markFallback(e.code))));
      if (to === null && mem(inner).askFallback.delete(genKey)) {
        lockSeen(inner).touch(`vault ${self.ws}`);
      }
      return { asked: stations.length };
    }));
  }

  /// This device's box key (made once, `ensureBoxKey`) certified and published, with the recovery key the person's
  /// other devices' certificates carry (none made: their recovery words are said once, on the device that turned the
  /// vault on); the stations that took it. Never carries asks and never triggers authorization prompts.
  #certify(lock: Checked, signer: Signer, who: { device: string; sub: string }): Effect.Effect<string[], CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const pub = yield* ensureBoxKey(inner);
      const all = certs(inner, self.ws, lock);
      const recovery = all.filter((c) => c.sub === who.sub && typeof c.recovery === "string").sort((a, b) => b.at - a.at)[0]?.recovery ?? null;
      const at = yield* nextBoxCertAt(inner, self.ws, lock, who.device, all.find((c) => c.device === who.device && c.sub === who.sub)?.at ?? -1);
      return yield* self.#publish(sign({ v: 1 as const, ws: self.ws, device: who.device, box: pub, ...(recovery !== null ? { recovery } : {}), at }, TAG.box, signer));
    });
  }

  /// `autoBox`'s work: as it was asked, checked again now (the lock, this device in it, not set up, the vault on on
  /// another device of the person's), this device certified (`#certify`). The signer read as it is kept, never made.
  autoSetUp(): Effect.Effect<unknown, CoreError> {
    const self = this;
    return this.#certifying()(Effect.gen(function* () {
      const inner = self.#inner;
      const lock = lockOf(inner, self.ws);
      if (lock instanceof CoreError) return;
      const signer = yield* Signer.load(inner.host);
      const who = signer ? me(lock, signer.id) : null;
      if (signer === null || who === null || !onElsewhere(inner, self.ws, lock, who)) return;
      // (the box key kept already, read now: `install` may not have read it yet)
      yield* ensureBoxKey(inner);
      if (setUpHere(inner, self.ws, lock, who.device, who.sub)) return;
      yield* self.#certify(lock, signer, who);
    }));
  }

  /// A device's prompt for a vault key put away on this device, until it asks for that vault again (dated later than
  /// the one shown, `at`: not one that came while the prompt was up). Scoped to `(vault, device, sub)` when `sub` is
  /// passed (so two members sharing a device ID keep independent hide watermarks), falling back to `(vault, device)`
  /// or per-device for legacy callers.
  hidePrompt(device: string, at: number | null, vault: string | null = null, sub: string | null = null): Effect.Effect<unknown, CoreError> {
    const inner = this.#inner;
    const h = held(inner, this.ws);
    const maybeLock = sub !== null ? lockOf(inner, this.ws) : null;
    const lock = maybeLock instanceof CoreError ? null : maybeLock;
    const boxes = boxesForDevice(h, device).filter((b) => sub === null || lock === null || certOwners(lock, b).includes(sub));
    let latest = boxes.reduce((m, b) => (b.at > m ? b.at : m), -1);
    if (vault !== null) {
      const asks = asksForVaultDevice(h, vault, device).filter((a) => sub === null || lock === null || askOwners(lock, a).includes(sub));
      let askMax = -1;
      for (const a of asks) if (typeof a.at === "number" && Number.isSafeInteger(a.at) && a.at > askMax) askMax = a.at;
      if (askMax >= 0) latest = askMax;
      else if (boxes.length === 0) return Effect.fail(CoreError.invalid("device"));
    } else {
      for (const vaultId of new Set([...Object.keys(h.asks ?? {}), ...Object.keys(h.extraAsks ?? {})])) {
        for (const a of asksForVaultDevice(h, vaultId, device)) {
          if (sub !== null && lock !== null && !askOwners(lock, a).includes(sub)) continue;
          if (typeof a.at === "number" && Number.isSafeInteger(a.at) && a.at > latest) latest = a.at;
        }
      }
      if (latest < 0) return Effect.fail(CoreError.invalid("device"));
    }
    const hid = at !== null && Number.isFinite(at) && at >= 0 && at < latest ? at : latest;
    const key = vault !== null ? hideKey(vault, device, sub) : (sub ? `${device}/${sub}` : device);
    change(inner, this.ws, (h) => void (h.hidden[key] = Math.max(h.hidden[key] ?? -1, hid)));
    return Effect.succeed(null);
  }

  /// A personal or shared workspace vault, on `station` (the first of the workspace's that holds vaults, when not said;
  /// none: kept here, brought to the stations as they can take it). A personal vault seals its key to each of one's own
  /// set-up devices and recovery key; a workspace vault (`scope: "workspace"`) requires workspace owner/admin, allows
  /// at most one active workspace vault per workspace, seals its key to all selected members' set-up devices, and has
  /// no single-person recovery key.
  create(
    name: string,
    station: string | null,
    opts?: {
      scope?: "personal" | "workspace";
      members?: string[];
      exactRecipients?: Vouched[];
      recovery?: string | null;
      fixedId?: string;
      plannedVault?: Vault;
      allowLocalFallback?: boolean;
      onPrepared?: (vault: Vault) => Effect.Effect<void, CoreError>;
    },
    cap?: WorkspaceCapability,
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = cap ?? self.#wsCap();
      if (name.trim() === "") return yield* Effect.fail(CoreError.invalid("name"));
      yield* wsCap.assertValid();
      const { lock, signer, self: who } = yield* self.#ready();
      const here = yield* self.#current(lock, signer, who);
      yield* wsCap.assertValid();
      if (!here || here.sub !== who.sub) return yield* fail("vault_not_set_up", t("core-misc.vault.notSetUp"));
      const allCerts = certs(inner, self.ws, lock);
      const h = held(inner, self.ws);
      const isWs = opts?.scope === "workspace";
      let memberSubs: string[];
      let to: Vouched[];
      if (isWs) {
        if (!isWorkspaceAdmin(lock, who.sub)) return yield* fail("vault_not_admin", t("core-misc.vault.notOwner"));
        const hasWorkspace = Object.values(h.vaults).some(
          (v) => !v.deleted && v.scope === "workspace" && (trusted(lock, v) || waitingAs(inner, self.ws, lock, v) !== null),
        );
        if (hasWorkspace) return yield* fail("vault_exists", "a workspace vault already exists");
        if (opts?.members !== undefined) {
          const seen = new Set<string>();
          memberSubs = [];
          for (const m of opts.members) {
            if (seen.has(m)) continue;
            if (!lock.members.has(m)) return yield* Effect.fail(CoreError.invalid(`member ${m} is not in workspace`));
            seen.add(m);
            memberSubs.push(m);
          }
          if (!seen.has(who.sub)) memberSubs.unshift(who.sub);
        } else {
          const cloudSubs = safeMode(inner, self.ws) ? null : cloudMemberSubs(inner, self.ws);
          memberSubs = [...lock.members.keys()].filter((m) => m !== "" && (cloudSubs === null || cloudSubs.has(m)));
          if (!memberSubs.includes(who.sub)) memberSubs.unshift(who.sub);
        }
        to = uniqueByDevice(allCerts.filter((c) => memberSubs.includes(c.sub)));
      } else {
        memberSubs = [who.sub];
        if (opts?.exactRecipients === undefined) {
          // Never allow ordinary `vault.create` to bypass an unfinished TOFU setup WAL in this workspace and mint
          // a second random-ID vault with ordinary recipients instead of replaying `plannedVault`.
          const pendingWal = inner.adb.personal().tofuWal(who.sub);
          if (pendingWal !== null && pendingWal.ws === self.ws) {
            return yield* fail("tofu_setup_pending", t("core-misc.lock.changedMeanwhile", { what: workspaceName(inner, self.ws) }));
          }
        }
        if (opts?.exactRecipients !== undefined) {
          // Strict exact-recipient validation: every recipient MUST belong to `who.sub`, stand active in `lock`,
          // and pass `cert_ok_js` under the current lock — never silently drop or accept an unverified recipient.
          const seenDev = new Set<string>();
          const checkedRecipients: Vouched[] = [];
          for (const c of opts.exactRecipients) {
            if (seenDev.has(c.device)) continue;
            seenDev.add(c.device);
            if (c.sub !== who.sub || !certOwners(lock, bare(c)).includes(who.sub)) {
              return yield* fail("vault_invalid", t("core-misc.vault.notTrusted"));
            }
            checkedRecipients.push(c);
          }
          if (!seenDev.has(who.device)) {
            return yield* fail("vault_invalid", t("core-misc.vault.notTrusted"));
          }
          to = checkedRecipients;
        } else {
          to = allCerts.filter((c) => c.sub === who.sub);
        }
      }
      const on = station ?? stationsOf(inner, self.ws).find((s) => h.refused[s.id] === undefined)?.id ?? "";
      const replaying = opts?.plannedVault !== undefined && opts.plannedVault.ws === self.ws && opts.plannedVault.owner === who.sub && opts.plannedVault.seq === 0 && opts.plannedVault.epoch === 0
        ? opts.plannedVault
        : undefined;
      const id = replaying?.id ?? opts?.fixedId ?? `v_${ulid(inner.host)}`;
      const vaultCap = wsCap.narrowVault(id);
      let key: Uint8Array | null = null;
      let next: Vault | null;
      let buildVault: ((subs: string[], sealedTo: Vouched[]) => Vault | null) | null = null;
      if (replaying !== undefined) {
        // WAL replay: reuse the exact signed creation record persisted before the first PUT so retries across
        // stations can never create split-brain vault DEKs at the same `(id, seq=0, epoch=0)`.
        next = replaying;
      } else {
        key = new Uint8Array(32);
        inner.host.randomBytes(key);
        const context = keyContext(self.ws, id, 0);
        const sealTry = (pub: string) => {
          const eph = new Uint8Array(32);
          inner.host.randomBytes(eph);
          return trySealWith(pub, key!, context, eph);
        };
        const requireAllRecipients = opts?.exactRecipients !== undefined;
        const prepareSigned = (): Effect.Effect<{ build: (subs: string[], sealedTo: Vouched[]) => Vault | null; signed: Vault | null }, CoreError> =>
          Effect.gen(function* () {
            const pendingRecState = isWs || opts?.recovery !== undefined ? null : (yield* readVaultRecoveryStateStrict(inner, who.sub, self.ws));
            // Re-read verified certificates synchronously inside `recoveryStateLock` AFTER `readVaultRecoveryStateStrict`
            // so `vault.create` is serialized with `recordVaultRecovery` / `clearPendingRecoveryCert` (releasing the lock
            // before any network I/O) and can NEVER mix a stale pre-read pending table with an already-committed P2 vault
            // or a stale pre-read `here.recovery` (P1) with an already-cleared P2 pending table.
            const curH = held(inner, self.ws);
            const curFit = fits(inner, self.ws);
            const curLock = lockOf(inner, self.ws);
            const freshCerts = curLock instanceof CoreError ? certs(inner, self.ws, lock) : certs(inner, self.ws, curLock);
            const freshHere = freshCerts.find((c) => c.device === who.device && c.sub === who.sub) ?? here;
            if (!isWs && opts?.exactRecipients === undefined) {
              const freshOwn = freshCerts.filter((c) => c.sub === who.sub);
              if (freshOwn.length > 0) to = freshOwn;
            }
            const confirmedPendingPubs = new Set(
              (pendingRecState?.pending ?? [])
                .filter((p) => vaultRecoveryConfirmedOnStation(curH, curH.vaults[p.vaultId], p.recoveryPub, curFit))
                .map((p) => p.recoveryPub),
            );
            const confirmedPendingRecovery = confirmedPendingPubs.size === 1 ? [...confirmedPendingPubs][0] : undefined;
            const recovery = isWs
              ? undefined
              : (opts?.recovery ?? confirmedPendingRecovery ?? freshHere.recovery ?? to.find((c) => c.recovery)?.recovery);
            const build = (subs: string[], sealedTo: Vouched[]) => {
              const sealedKeys: { cert: BoxCert; wrapped: string }[] = [];
              for (const c of sealedTo) {
                const wrapped = sealTry(c.box);
                if (wrapped === null) {
                  if (requireAllRecipients) return null;
                  continue;
                }
                sealedKeys.push({ cert: bare(c), wrapped });
              }
              const sealedRecovery = recovery ? sealTry(recovery) : null;
              if (recovery && sealedRecovery === null && requireAllRecipients) return null;
              return sign(
                {
                  v: 1 as const, ws: self.ws, id, seq: 0, owner: who.sub, name: name.trim(), members: subs, epoch: 0,
                  ...(isWs ? { scope: "workspace" as const } : {}),
                  keys: sealedKeys,
                  ...(sealedRecovery && typeof recovery === "string"
                    ? {
                        recovery: sealedRecovery,
                        recoveryPub: recovery,
                        recoveryEpoch: 0,
                      }
                    : {}),
                  at: nowS(inner),
                },
                TAG.vault,
                signer,
              );
            };
            return { build, signed: build(memberSubs, to) };
          });
        const prepared = isWs || opts?.recovery !== undefined
          ? (yield* prepareSigned())
          : (yield* recoveryStateLock(inner, who.sub, self.ws).withPermits(1)(prepareSigned()));
        buildVault = prepared.build;
        next = prepared.signed;
        if (next === null) return yield* fail("vault_invalid", t("core-misc.vault.notTrusted"));
        if (opts?.onPrepared !== undefined) yield* opts.onPrepared(next);
      }
      const put = yield* Effect.result(
        self.#putVault(next, on, vaultCap, opts?.allowLocalFallback === false ? { allowLocalFallback: false } : undefined),
      );
      let v: Vault;
      if (put._tag === "Success") {
        v = put.success;
      } else if (isWs && buildVault !== null && !safeMode(inner, self.ws) && memberNotInLock(put.failure)) {
        if (opts?.members !== undefined) {
          return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
        }
        const cur = held(inner, self.ws);
        const known = new Set<string>([who.sub]);
        for (const m of Object.keys(cur.memberRoles ?? {})) if (m !== "" && lock.members.has(m)) known.add(m);
        for (const m of Object.keys(cur.memberChains ?? {})) if (m !== "" && lock.members.has(m)) known.add(m);
        const fallbackSubs = memberSubs.filter((m) => known.has(m));
        if (!fallbackSubs.includes(who.sub)) fallbackSubs.unshift(who.sub);
        if (fallbackSubs.length === memberSubs.length) {
          return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
        }
        const retryBuilt = buildVault(fallbackSubs, allCerts.filter((c) => fallbackSubs.includes(c.sub)));
        if (retryBuilt === null) return yield* fail("vault_invalid", t("core-misc.vault.notTrusted"));
        const retry = yield* Effect.result(self.#putVault(retryBuilt, on, vaultCap));
        if (retry._tag === "Failure") {
          if (memberNotInLock(retry.failure)) {
            return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
          }
          return yield* Effect.fail(retry.failure);
        }
        v = retry.success;
      } else {
        return yield* Effect.fail(put.failure);
      }
      // Only cache the in-memory DEK when we just generated it AND the station returned the exact same signed vault record.
      if (key !== null) {
        if (v.sig.sig === next.sig.sig) self.#keep(v, key, vaultCap);
        else key.fill(0);
      }
      return { id, station: on };
    });
  }

  /// Publish a standalone signed `JoinAsk` to the workspace's stations (`PUT /vault/joins`), ordered deterministically
  /// by station id (`sort()[0]` matches the vault's authoritative host). When `strictAuthoritativeHost` is true (used
  /// by `cancelJoin`), the lowest-id station that did not answer `404 vault_unknown` (holding the vault or unreachable)
  /// must confirm the write before succeeding, and its returned verified record determines `finalState` even on equal
  /// timestamps.
  /// Publish a signed `JoinAsk` (`pending` or `cancelled`) in parallel to all current workspace stations (best-effort
  /// fail-open liveness so a single sleeping station never stalls join/cancel): every station response carries its
  /// explicit `id`, succeeds as soon as at least one station confirms and returns a verified record (or `alreadyMember`),
  /// and continues delivering to the remaining stations in background fibers.
  #publishJoin(
    record: JoinAsk,
    cap: WorkspaceCapability,
    opts?: { boxCert?: BoxCert },
  ): Effect.Effect<{ stations: string[]; alreadyMember: boolean; finalState: "pending" | "cancelled"; maxReturnedAt: number; superseded: boolean }, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const named = stateOf(inner, self.ws).stations;
      const ordered = stationsOf(inner, self.ws)
        .map((s) => s.id)
        .filter((id) => named.size === 0 || named.has(id))
        .sort();
      if (ordered.length === 0) return yield* fail("vault_ask_unsent", t("core-misc.vault.joinNoStation"));
      const boxCert = opts?.boxCert;
      const sendOne = (sid: string) =>
        self.#stationGuarded(cap, sid, "PUT", "/vault/joins", record).pipe(
          Effect.catch((err) => {
            if (record.state === "pending" && err.code === "vault_box_missing" && boxCert !== undefined) {
              return self.#stationGuarded(cap, sid, "PUT", "/vault/boxes", boxCert).pipe(
                Effect.andThen(self.#stationGuarded(cap, sid, "PUT", "/vault/joins", record)),
              );
            }
            return Effect.fail(err);
          }),
          Effect.map((res) => ({
            id: sid,
            join: get(res, "join") as JoinAsk | undefined,
            alreadyMember: get(res, "alreadyMember") === true,
            superseded: get(res, "superseded") === true,
          })),
        );
      const published = yield* answersOf(inner, ordered.map(sendOne), tookOrRefused);
      const ok = published.flatMap((r) => (r._tag === "Success" ? [r.success] : []));
      const errs = published.flatMap((r) => (r._tag === "Failure" ? [r.failure] : []));
      if (ok.length === 0) {
        const stale = errs.find((e) => e.code === "auth_stale");
        if (stale !== undefined) return yield* Effect.fail(stale);
        if (errs.length > 0 && errs.every((e) => e.status === 404 && e.code !== "vault_unknown")) {
          return yield* fail("vault_station_old", t("core-misc.vault.joinStationOld"));
        }
        if (errs.length > 0 && errs.every((e) => e.code === "vault_box_missing")) {
          return yield* fail("vault_box_missing", t("core-misc.vault.joinBoxMissing"));
        }
        if (errs.length > 0 && errs.every((e) => e.code === "vault_unknown")) {
          return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
        }
        if (errs.some(isLockTrustRefusal)) {
          return yield* fail("vault_ask_refused", t("core-misc.vault.joinRefused"));
        }
        const forbidden = errs.find((e) => e.status === 403);
        if (forbidden !== undefined) return yield* Effect.fail(forbidden);
        return yield* fail("vault_ask_unsent", t("core-misc.vault.joinNoStation"));
      }
      const already = ok.find((item) => item.alreadyMember);
      if (already !== undefined) {
        const addr = `${self.ws}/${already.id}`;
        inner.scheduler?.enqueue(addr, `${addr} vault`, Priority.shown, readStation(inner, addr, { force: true }));
        return { stations: ok.map((item) => item.id), alreadyMember: true, finalState: record.state, maxReturnedAt: record.at, superseded: false };
      }
      const fit = fits(inner, self.ws);
      const verified = ok.filter((item): item is typeof item & { join: JoinAsk } => item.join !== undefined && fit.join(item.join));
      if (verified.length === 0) {
        return yield* fail("vault_invalid", t("core-misc.vault.joinNoStation"));
      }
      let effective: JoinAsk = verified[0]!.join;
      for (const item of verified.slice(1)) {
        if (
          item.join.at > effective.at
          || (item.join.at === effective.at && effective.state === "cancelled" && item.join.state === "pending")
        ) {
          effective = item.join;
        }
      }
      const superseded = verified.some((item) => item.superseded);
      cap.commit(() => {
        change(inner, self.ws, (h) => {
          for (const item of verified) mergeJoin(h, item.join, fit);
        });
      });
      return {
        stations: verified.map((item) => item.id),
        alreadyMember: false,
        finalState: effective.state,
        maxReturnedAt: effective.at,
        superseded,
      };
    });
  }

  /// Publish an admin-signed `JoinDismiss` to the workspace's stations (`PUT /vault/joins/dismiss`).
  #publishJoinDismiss(record: JoinDismiss, cap: VaultCapability, requireAck: boolean): Effect.Effect<string[], CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const stations = stationsOf(inner, self.ws);
      if (stations.length === 0) {
        if (requireAck) return yield* fail("vault_ask_unsent", t("core-misc.vault.joinNoStation"));
        return [];
      }
      const published = yield* answersOf(
        inner,
        stations.map((s) =>
          self.#stationGuarded(cap, s.id, "PUT", "/vault/joins/dismiss", record).pipe(
            Effect.map((res) => ({
              id: s.id,
              dismiss: (get(res, "dismiss") as JoinDismiss | undefined) ?? record,
            })),
          ),
        ),
        tookOrRefused,
      );
      const ok = published.flatMap((r) => (r._tag === "Success" ? [r.success] : []));
      if (ok.length === 0) {
        if (!requireAck) return [];
        const errs = published.flatMap((r) => (r._tag === "Failure" ? [r.failure] : []));
        const stale = errs.find((e) => e.code === "auth_stale");
        if (stale !== undefined) return yield* Effect.fail(stale);
        if (errs.length > 0 && errs.every((e) => e.status === 404 && e.code !== "vault_unknown")) {
          return yield* fail("vault_station_old", t("core-misc.vault.joinStationOld"));
        }
        if (errs.some(isLockTrustRefusal)) {
          return yield* fail("vault_ask_refused", t("core-misc.vault.joinRefused"));
        }
        const forbidden = errs.find((e) => e.status === 403);
        if (forbidden !== undefined) return yield* Effect.fail(forbidden);
        return yield* fail("vault_ask_unsent", t("core-misc.vault.joinNoStation"));
      }
      cap.commit(() => {
        change(inner, self.ws, (h) => {
          const fit = fits(inner, self.ws);
          for (const item of ok) mergeJoinDismiss(h, item.dismiss, fit);
        });
      });
      return ok.map((item) => item.id);
    });
  }

  /// Unjoined workspace member requesting to join a discoverable shared workspace vault: silently prepares this
  /// device's X25519 box key & `BoxCert` (without creating a personal vault or skipping future recovery-word setup),
  /// ensures at least one station holds the `BoxCert`, and publishes a signed `JoinAsk` (`state: "pending"`).
  requestJoin(vaultId: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    if (vaultId === "") return Effect.fail(CoreError.invalid("vault"));
    const wsCap = self.#wsCap();
    return this.#certifying()(Effect.gen(function* () {
      const inner = self.#inner;
      yield* wsCap.assertValid();
      yield* lockRead(inner, self.ws);
      if (!able(inner)) return yield* fail("vault_unavailable", t("core-misc.vault.unavailable"));
      if (personalNone(inner, self.ws)) {
        const sub = inner.workspaces.owner(self.ws)!;
        const signer = yield* Signer.make(inner.host);
        signerKnown(inner, signer.id);
        yield* inner.adb.personal().open(sub, t("core-misc.vault.reason.join"));
        if (inner.adb.personal().standing(sub) !== "member") {
          return yield* fail("vault_personal_outside", t("core-misc.vault.notTrusted"));
        }
      }
      const { lock, signer, self: who } = yield* self.#ready();
      yield* wsCap.assertValid();
      const h0 = held(inner, self.ws);
      const already = h0.vaults[vaultId];
      if (already !== undefined && !already.deleted && already.members.includes(who.sub)) {
        return { asked: 0, alreadyMember: true };
      }
      const disc = h0.discoverable?.[vaultId];
      if (disc === undefined || disc.from.length === 0) {
        return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
      }
      const pub = yield* ensureBoxKey(inner);
      const here = certs(inner, self.ws, lock).find((c) => c.device === who.device && c.sub === who.sub);
      if (here === undefined || here.box !== pub) {
        yield* self.#certify(lock, signer, who);
      }
      yield* wsCap.assertValid();
      const cur = held(inner, self.ws);
      const boxCert = boxFor(cur, lock, who.device, who.sub);
      const prevAt = verifiedJoinAt(lock, cur, vaultId, who.sub);
      const floor = joinDismissFloor(lock, cur, undefined, vaultId, who.sub);
      const at = Math.max(nowS(inner), prevAt + 1, floor + 1);
      const record: JoinAsk = sign(
        { v: 1 as const, ws: self.ws, vault: vaultId, sub: who.sub, device: who.device, box: pub, state: "pending" as const, at },
        TAG.join,
        signer,
      );
      const res0 = yield* self.#publishJoin(record, wsCap, { boxCert });
      if (!res0.alreadyMember && (res0.maxReturnedAt > at || res0.superseded) && res0.maxReturnedAt < Number.MAX_SAFE_INTEGER) {
        // Station returned a verified higher-clock or admission-superseded own ask; bump strictly past it once so
        // the new pending request supersedes the old watermark.
        const record2: JoinAsk = sign(
          { v: 1 as const, ws: self.ws, vault: vaultId, sub: who.sub, device: who.device, box: pub, state: "pending" as const, at: Math.max(at, res0.maxReturnedAt) + 1 },
          TAG.join,
          signer,
        );
        const res2 = yield* self.#publishJoin(record2, wsCap, { boxCert });
        return { asked: res2.alreadyMember ? 0 : res2.stations.length, alreadyMember: res2.alreadyMember };
      }
      return { asked: res0.alreadyMember ? 0 : res0.stations.length, alreadyMember: res0.alreadyMember };
    }));
  }

  /// Applicant withdrawing their own pending workspace-vault join request (`state: "cancelled"`).
  /// Requires confirmation from the vault's authoritative host (`sort()[0]`) so approve-vs-cancel serializes at one
  /// station, and reports `cancelled: true` only when the resulting state is confirmed `cancelled`.
  cancelJoin(vaultId: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    if (vaultId === "") return Effect.fail(CoreError.invalid("vault"));
    const wsCap = self.#wsCap();
    return this.#certifying()(Effect.gen(function* () {
      const inner = self.#inner;
      yield* wsCap.assertValid();
      const { lock, signer, self: who } = yield* self.#ready();
      yield* wsCap.assertValid();
      const pub = yield* ensureBoxKey(inner);
      const cur = held(inner, self.ws);
      const prevAt = verifiedJoinAt(lock, cur, vaultId, who.sub);
      const at = Math.max(nowS(inner), prevAt + 1);
      const record: JoinAsk = sign(
        { v: 1 as const, ws: self.ws, vault: vaultId, sub: who.sub, device: who.device, box: pub, state: "cancelled" as const, at },
        TAG.join,
        signer,
      );
      const res = yield* self.#publishJoin(record, wsCap);
      if (res.alreadyMember) return { cancelled: false, alreadyMember: true };
      return { cancelled: res.finalState === "cancelled", alreadyMember: false };
    }));
  }

  /// Managing admin dismissing an applicant's join request up to `upTo` (signed monotonic `JoinDismiss`).
  dismissJoin(vaultId: string, applicantSub: string, upTo: number | null): Effect.Effect<unknown, CoreError> {
    const self = this;
    if (vaultId === "" || applicantSub === "") return Effect.fail(CoreError.invalid("vault and sub"));
    const cap = self.#vaultCap(vaultId);
    return Effect.gen(function* () {
      const inner = self.#inner;
      yield* cap.assertValid();
      const { lock, signer, self: who } = yield* self.#ready();
      const v = yield* self.#vault(lock, vaultId);
      if (v.scope !== "workspace") return yield* fail("vault_not_workspace", "only workspace vaults support join requests");
      if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_admin", t("core-misc.vault.notOwner"));
      const cur = held(inner, self.ws);
      const resolvedUpTo = upTo !== null ? upTo : verifiedJoinAt(lock, cur, vaultId, applicantSub);
      if (resolvedUpTo < 0) return yield* Effect.fail(CoreError.invalid("upTo"));
      const record: JoinDismiss = sign(
        { v: 1 as const, ws: self.ws, vault: vaultId, sub: applicantSub, upTo: resolvedUpTo, at: nowS(inner) },
        TAG.joinDismiss,
        signer,
      );
      yield* self.#publishJoinDismiss(record, cap, true);
      return { dismissed: true, upTo: resolvedUpTo };
    });
  }

  /// Atomically adds a single workspace member to a shared workspace vault (either approving a join request or
  /// proactively inviting an unjoined member): captures `VaultCapability` before `#giving`, retries up to 3 times on
  /// `409 vault_conflict`, isolates bad X25519 certs via `trySealWith`, and passes `approveJoinSub`/`approveJoinAt`
  /// when approving an explicit join request so a concurrent withdrawal returns `409 join_cancelled`.
  addMember(
    vaultId: string,
    memberSub: string,
    opts?: { askAt?: number; askDevice?: string; askBox?: string; askSig?: string },
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    if (vaultId === "" || memberSub === "") return Effect.fail(CoreError.invalid("vault and sub"));
    const cap = self.#vaultCap(vaultId);
    return this.#giving(vaultId)(Effect.gen(function* () {
      const inner = self.#inner;
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* cap.assertValid();
        let { lock, signer, self: who } = yield* self.#ready();
        let v = yield* self.#vault(lock, vaultId);
        if (v.scope !== "workspace") return yield* fail("vault_not_workspace", "only workspace vaults support managing members");
        if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_admin", t("core-misc.vault.notOwner"));
        if (!lock.members.has(memberSub)) return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
        if (v.members.includes(memberSub)) {
          const keyedDevices = v.keys.filter((k) => certOwners(lock, k.cert, true).includes(memberSub)).length;
          return { id: v.id, members: v.members, added: false, keyedDevices };
        }
        const host = hostOf(inner, self.ws, v.id);
        let askDevice = opts?.askDevice;
        let askBox = opts?.askBox;
        let askSig = opts?.askSig;
        const resolveExactAsk = (lk: Checked) => {
          if (opts?.askAt === undefined || (askDevice && askBox && askSig)) return;
          const cachedAsk = held(inner, self.ws).joins?.[vaultId]?.[memberSub];
          if (
            cachedAsk !== undefined
            && cachedAsk.at === opts.askAt
            && cachedAsk.state === "pending"
            && (!askDevice || cachedAsk.device === askDevice)
            && (!askBox || cachedAsk.box === askBox)
            && (!askSig || cachedAsk.sig?.sig === askSig)
            && joinAskOk(lk, cachedAsk) === null
          ) {
            askDevice = cachedAsk.device;
            askBox = cachedAsk.box;
            askSig = cachedAsk.sig.sig;
          }
        };
        resolveExactAsk(lock);
        if (attempt === 0 && opts?.askAt !== undefined && host !== "" && (!askDevice || !askBox || !askSig)) {
          yield* Effect.ignore(readJoins(inner, `${self.ws}/${host}`), { log: "Unhandled", message: "vault joins refresh before addMember" });
          yield* cap.assertValid();
          ({ lock, signer, self: who } = yield* self.#ready());
          resolveExactAsk(lock);
        }
        if (opts?.askAt !== undefined && (!askDevice || !askBox || !askSig)) {
          return yield* fail("join_cancelled", t("core-misc.vault.joinCancelled"));
        }
        if (attempt === 0 && opts?.askAt !== undefined && host !== "") {
          const allCerts0 = certs(inner, self.ws, lock);
          const hasTargetCert = allCerts0.some((c) => c.sub === memberSub && c.device === askDevice && c.box === askBox);
          if (!hasTargetCert) {
            yield* Effect.ignore(readStation(inner, `${self.ws}/${host}`, { force: true }), { log: "Unhandled", message: "vault station refresh before addMember" });
            yield* cap.assertValid();
            ({ lock, signer, self: who } = yield* self.#ready());
            v = yield* self.#vault(lock, vaultId);
            if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_admin", t("core-misc.vault.notOwner"));
            if (v.members.includes(memberSub)) {
              const keyedDevices = v.keys.filter((k) => certOwners(lock, k.cert, true).includes(memberSub)).length;
              return { id: v.id, members: v.members, added: false, keyedDevices };
            }
          }
        }
        const oldKey = yield* self.#key(v, who, false, t("core-misc.vault.reason.unlock", { name: v.name }), false, undefined, cap);
        const nextMembers = [...v.members, memberSub];
        const { keys: kept } = self.#freshened(lock, v);
        const keptDevices = new Set(kept.map((k) => k.cert.device));
        const addCerts = uniqueByDevice(certs(inner, self.ws, lock).filter((c) => nextMembers.includes(c.sub) && !keptDevices.has(c.device)));
        const context = keyContext(self.ws, v.id, v.epoch);
        const wrappedAdd: { cert: BoxCert; wrapped: string }[] = [];
        const addDevices = new Set<string>();
        for (const c of addCerts) {
          const cert = bare(c);
          if (addDevices.has(cert.device)) continue;
          const eph = new Uint8Array(32);
          inner.host.randomBytes(eph);
          const wrapped = trySealWith(cert.box, oldKey, context, eph);
          if (wrapped === null) continue;
          wrappedAdd.push({ cert, wrapped });
          addDevices.add(cert.device);
        }
        const keys = [...kept.filter((k) => !addDevices.has(k.cert.device)), ...wrappedAdd];
        if (opts?.askAt !== undefined && !keys.some((k) => k.cert.device === askDevice && k.cert.box === askBox)) {
          return yield* fail("vault_box_missing", t("core-misc.vault.joinBoxMissing"));
        }
        const keyedDevices = keys.filter((k) => certOwners(lock, k.cert, true).includes(memberSub)).length;
        const { sig: _, ...rest } = v;
        const next = sign({ ...rest, seq: v.seq + 1, members: nextMembers, keys, at: nextVaultAt(inner, v) }, TAG.vault, signer);
        const query = opts?.askAt !== undefined
          ? `approveJoinSub=${encodeURIComponent(memberSub)}&approveJoinAt=${opts.askAt}&approveJoinDevice=${encodeURIComponent(askDevice!)}&approveJoinBox=${encodeURIComponent(askBox!)}&approveJoinSig=${encodeURIComponent(askSig!)}`
          : undefined;
        const put = yield* Effect.result(
          self.#putVault(next, host, cap, query ? { query, allowLocalFallback: false } : undefined),
        );
        if (put._tag === "Failure") {
          if (put.failure.code === "join_cancelled") {
            if (host !== "") yield* Effect.ignore(readJoins(inner, `${self.ws}/${host}`), { log: "Unhandled", message: "vault joins read" });
            return yield* fail("join_cancelled", t("core-misc.vault.joinCancelled"));
          }
          if (put.failure.code === "vault_conflict" && attempt < 2 && host !== "") {
            yield* Effect.ignore(readStation(inner, `${self.ws}/${host}`, { force: true }), { log: "Unhandled", message: "vault station read" });
            continue;
          }
          if (!safeMode(inner, self.ws) && memberNotInLock(put.failure)) {
            return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
          }
          return yield* Effect.fail(put.failure);
        }
        const maxAskAt = Math.max(opts?.askAt ?? -1, verifiedJoinAt(lock, held(inner, self.ws), vaultId, memberSub));
        if (maxAskAt >= 0) {
          const dismissRec: JoinDismiss = sign(
            { v: 1 as const, ws: self.ws, vault: vaultId, sub: memberSub, upTo: maxAskAt, at: nowS(inner) },
            TAG.joinDismiss,
            signer,
          );
          inner.runner.fork(Effect.ignore(self.#publishJoinDismiss(dismissRec, cap, false), { log: "Unhandled", message: "vault join dismiss after approve" }));
        }
        return { id: v.id, members: nextMembers, added: true, keyedDevices };
      }
      return yield* fail("vault_conflict", "the vault changed while it was being written");
    }));
  }

  /// Atomically removes a single member from a shared workspace vault, rotating to `epoch + 1` with a fresh master key
  /// and strictly requiring station ACK (never falling back to an offline local fork). Retries up to 3 times on
  /// `409 vault_conflict` and isolates bad X25519 certs via `trySealWith`.
  removeMember(vaultId: string, memberSub: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    if (vaultId === "" || memberSub === "") return Effect.fail(CoreError.invalid("vault and sub"));
    const cap = self.#vaultCap(vaultId);
    return this.#giving(vaultId)(Effect.gen(function* () {
      const inner = self.#inner;
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* cap.assertValid();
        const { lock, signer, self: who } = yield* self.#ready();
        const v = yield* self.#vault(lock, vaultId);
        if (v.scope !== "workspace") return yield* fail("vault_not_workspace", "only workspace vaults support managing members");
        if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_admin", t("core-misc.vault.notOwner"));
        if (memberSub === who.sub) return yield* Effect.fail(CoreError.invalid("cannot remove yourself from workspace vault"));
        if (!v.members.includes(memberSub)) return { id: v.id, members: v.members, removed: false, rekeyed: false };
        const oldKey = yield* self.#key(v, who, false, t("core-misc.vault.reason.unlock", { name: v.name }), false, undefined, cap);
        const nextMembers = v.members.filter((m) => m !== memberSub);
        const newKey = new Uint8Array(32);
        inner.host.randomBytes(newKey);
        const nextEpoch = v.epoch + 1;
        const context = keyContext(self.ws, v.id, nextEpoch);
        const to = uniqueByDevice(certs(inner, self.ws, lock).filter((c) => nextMembers.includes(c.sub)));
        const keys: { cert: BoxCert; wrapped: string }[] = [];
        for (const c of to) {
          const cert = bare(c);
          const eph = new Uint8Array(32);
          inner.host.randomBytes(eph);
          const wrapped = trySealWith(cert.box, newKey, context, eph);
          if (wrapped === null) continue;
          keys.push({ cert, wrapped });
        }
        if (!keys.some((k) => k.cert.device === who.device)) {
          return yield* fail("vault_not_set_up", t("core-misc.vault.notSetUp"));
        }
        const nextOwner = nextMembers.includes(v.owner) ? v.owner : who.sub;
        const { sig: _, recovery: _r, ...rest } = v;
        const next = sign(
          { ...rest, owner: nextOwner, seq: v.seq + 1, members: nextMembers, epoch: nextEpoch, keys, at: nextVaultAt(inner, v) },
          TAG.vault,
          signer,
        );
        const host = hostOf(inner, self.ws, v.id);
        const put = yield* Effect.result(self.#putVault(next, host, cap, { allowLocalFallback: false }));
        if (put._tag === "Failure") {
          if (put.failure.code === "vault_conflict" && attempt < 2 && host !== "") {
            yield* Effect.ignore(readStation(inner, `${self.ws}/${host}`, { force: true }), { log: "Unhandled", message: "vault station read" });
            continue;
          }
          if (!safeMode(inner, self.ws) && memberNotInLock(put.failure)) {
            return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
          }
          return yield* Effect.fail(put.failure);
        }
        const nv = put.success;
        self.#keep(v, oldKey, cap);
        self.#keep(nv, newKey, cap);
        yield* Effect.ignore(self.#carryNow(v.id, null, new Map([[keyOf(self.ws, v), oldKey], [keyOf(self.ws, nv), newKey]]), {}, cap), { log: "Unhandled", message: "vault items keyed anew" });
        return { id: v.id, members: nextMembers, removed: true, rekeyed: true, epoch: nextEpoch };
      }
      return yield* fail("vault_conflict", "the vault changed while it was being written");
    }));
  }

  /// Updates the member list of a shared workspace vault (workspace owners/admins who are members only). Adding
  /// members keeps the current epoch and seals the current master key to their set-up devices; removing any member
  /// rotates to `epoch + 1` with a fresh master key (taking over `owner` if the original creator is removed) and
  /// immediately re-encrypts all items under the new epoch.
  setMembers(id: string, members: string[]): Effect.Effect<unknown, CoreError> {
    const self = this;
    const cap = self.#vaultCap(id);
    return Effect.gen(function* () {
      const inner = self.#inner;
      yield* cap.assertValid();
      const { lock, signer, self: who } = yield* self.#ready();
      const v0 = yield* self.#vault(lock, id);
      if (v0.scope !== "workspace") return yield* fail("vault_not_workspace", "only workspace vaults support managing members");
      if (!canManage(lock, v0, who.sub)) return yield* fail("vault_not_admin", t("core-misc.vault.notOwner"));
      const seen = new Set<string>();
      const nextMembers: string[] = [];
      for (const m of members) {
        if (seen.has(m)) continue;
        if (!lock.members.has(m)) return yield* Effect.fail(CoreError.invalid(`member ${m} is not in workspace`));
        seen.add(m);
        nextMembers.push(m);
      }
      if (!seen.has(who.sub)) return yield* Effect.fail(CoreError.invalid("cannot remove yourself from workspace vault"));
      const added0 = nextMembers.filter((m) => !v0.members.includes(m));
      const removed0 = v0.members.filter((m) => !seen.has(m));
      if (added0.length === 0 && removed0.length === 0) return { id: v0.id, members: v0.members, rekeyed: false };
      return yield* self.#giving(v0.id)(
        Effect.gen(function* () {
          yield* cap.assertValid();
          const { lock, signer, self: who } = yield* self.#ready();
          const v = yield* self.#vault(lock, id);
          if (v.scope !== "workspace") return yield* fail("vault_not_workspace", "only workspace vaults support managing members");
          if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_admin", t("core-misc.vault.notOwner"));
          for (const m of nextMembers) {
            if (!lock.members.has(m)) return yield* Effect.fail(CoreError.invalid(`member ${m} is not in workspace`));
          }
          if (!nextMembers.includes(who.sub)) return yield* Effect.fail(CoreError.invalid("cannot remove yourself from workspace vault"));
          const added = nextMembers.filter((m) => !v.members.includes(m));
          const removed = v.members.filter((m) => !seen.has(m));
          if (added.length === 0 && removed.length === 0) return { id: v.id, members: v.members, rekeyed: false };
          const oldKey = yield* self.#key(v, who, false, t("core-misc.vault.reason.unlock", { name: v.name }), false, undefined, cap);
          if (removed.length === 0) {
            const { keys: kept } = self.#freshened(lock, v);
            const keyedDevices = new Set(kept.map((k) => k.cert.device));
            const addCerts = uniqueByDevice(certs(inner, self.ws, lock).filter((c) => nextMembers.includes(c.sub) && !keyedDevices.has(c.device)));
            const context = keyContext(self.ws, v.id, v.epoch);
            const wrappedAdd: { cert: BoxCert; wrapped: string }[] = [];
            const addDevices = new Set<string>();
            for (const c of addCerts) {
              const cert = bare(c);
              const eph = new Uint8Array(32);
              inner.host.randomBytes(eph);
              const wrapped = trySealWith(cert.box, oldKey, context, eph);
              if (wrapped === null) continue;
              wrappedAdd.push({ cert, wrapped });
              addDevices.add(cert.device);
            }
            const keys = [...kept.filter((k) => !addDevices.has(k.cert.device)), ...wrappedAdd];
            const { sig: _, ...rest } = v;
            const next = sign({ ...rest, seq: v.seq + 1, members: nextMembers, keys, at: nextVaultAt(inner, v) }, TAG.vault, signer);
            const put = yield* Effect.result(self.#putVault(next, hostOf(inner, self.ws, v.id), cap));
            if (put._tag === "Failure") {
              if (!safeMode(inner, self.ws) && memberNotInLock(put.failure)) {
                return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
              }
              return yield* Effect.fail(put.failure);
            }
            return { id: v.id, members: nextMembers, rekeyed: false };
          }
          const newKey = new Uint8Array(32);
          inner.host.randomBytes(newKey);
          const nextEpoch = v.epoch + 1;
          const context = keyContext(self.ws, v.id, nextEpoch);
          const to = uniqueByDevice(certs(inner, self.ws, lock).filter((c) => nextMembers.includes(c.sub)));
          const keys: { cert: BoxCert; wrapped: string }[] = [];
          for (const c of to) {
            const cert = bare(c);
            const eph = new Uint8Array(32);
            inner.host.randomBytes(eph);
            const wrapped = trySealWith(cert.box, newKey, context, eph);
            if (wrapped === null) continue;
            keys.push({ cert, wrapped });
          }
          if (!keys.some((k) => k.cert.device === who.device)) {
            return yield* fail("vault_not_set_up", t("core-misc.vault.notSetUp"));
          }
          const nextOwner = nextMembers.includes(v.owner) ? v.owner : who.sub;
          const { sig: _, recovery: _r, ...rest } = v;
          const next = sign(
            { ...rest, owner: nextOwner, seq: v.seq + 1, members: nextMembers, epoch: nextEpoch, keys, at: nextVaultAt(inner, v) },
            TAG.vault,
            signer,
          );
          const put = yield* Effect.result(self.#putVault(next, hostOf(inner, self.ws, v.id), cap, { allowLocalFallback: false }));
          if (put._tag === "Failure") {
            if (!safeMode(inner, self.ws) && memberNotInLock(put.failure)) {
              return yield* fail("vault_invalid", t("core-misc.vault.memberNotOnStation"));
            }
            return yield* Effect.fail(put.failure);
          }
          const nv = put.success;
          self.#keep(v, oldKey, cap);
          self.#keep(nv, newKey, cap);
          yield* Effect.ignore(self.#carryNow(v.id, null, new Map([[keyOf(self.ws, v), oldKey], [keyOf(self.ws, nv), newKey]]), {}, cap), { log: "Unhandled", message: "vault items keyed anew" });
          return { id: v.id, members: nextMembers, rekeyed: true, epoch: nextEpoch };
        }),
      );
    });
  }

  /// A vault of one's own deleted: its last version, which its owner signs, sealed to no one under a new epoch (the
  /// stations let its items go, and bring it to those holding an older one); the person asked first when it holds any
  /// item, which goes with it.
  delete(id: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const cap = self.#vaultCap(id);
      const { lock, signer, self: who } = yield* self.#ready();
      const v = yield* self.#vault(lock, id);
      if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_owner", t("core-misc.vault.notOwnerDelete"));
      const n = Object.values(items(inner, self.ws, v.id)).filter((i) => !i.deleted).length;
      if (n > 0) yield* askPerson(inner, t("core-misc.vault.reason.delete", { name: v.name }), "vault_refused");
      const { sig: _, recovery: _r, recoveryPub: _rp, recoveryEpoch: _re, ...rest } = v;
      yield* self.#putVault(sign({ ...rest, seq: v.seq + 1, epoch: v.epoch + 1, keys: [], deleted: true as const, at: nextVaultAt(inner, v) }, TAG.vault, signer), hostOf(inner, self.ws, v.id), cap);
      mem(inner).keys.delete(keyOf(self.ws, v));
      cap.commit(() => {
        inner.data.forgetRecord("vaultItems", `${self.ws}/${v.id}`);
        changed(inner, self.ws);
      });
      return { deleted: v.id };
    });
  }

  /// The longest grant of a vault's items that say none: a new version its owner signs; the plain library's told to
  /// each station keeping it (the latest word kept on each).
  setLasts(id: string, lasts: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const scope = SCOPES.find((s) => s === lasts);
      if (!scope) return yield* Effect.fail(CoreError.invalid("lasts: once, hour or chat"));
      if (id === PLAIN) {
        if (!plainMode(inner, self.ws)) return yield* fail("vault_locked", t("core-misc.vault.plainLocked"));
        const at = nowS(inner);
        const told = yield* answersOf(inner, held(inner, self.ws).plainOn.map((s) => self.#station(s, "PUT", "/vault/plain/lasts", { lasts: scope, at })), tookOrRefused);
        if (!told.some((r) => r._tag === "Success")) return yield* fail("vault_no_station", t("core-misc.vault.noStation"));
        change(inner, self.ws, (h) => void (h.plainLasts = { lasts: scope, at }));
        return { lasts: scope };
      }
      const cap = self.#vaultCap(id);
      const { lock, signer, self: who } = yield* self.#ready();
      const v = yield* self.#vault(lock, id);
      if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_owner", t("core-misc.vault.notOwnerLasts"));
      const { sig: _, ...rest } = v;
      yield* self.#putVault(sign({ ...rest, seq: v.seq + 1, lasts: scope, at: nextVaultAt(inner, v) }, TAG.vault, signer), hostOf(inner, self.ws, v.id), cap);
      return { lasts: scope };
    });
  }

  /// The vault's key sealed for members' devices set up since it was keyed (or `device` alone, optionally narrowed
  /// to `target.sub` / `target.box`): its owner signs. When a specific `device` is requested and another vault member
  /// already occupies that device ID slot in `v.keys` (or multiple members collide on that device ID without an
  /// unambiguous recipient), fail explicitly with `vault_device_id_conflict` instead of silently returning `{ added: 0 }`
  /// or picking an arbitrary member.
  addDevice(id: string, device: string | null, target?: { sub?: string; box?: string }): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const cap = self.#vaultCap(id);
      const { lock, self: who } = yield* self.#ready();
      const v = yield* self.#vault(lock, id);
      if (!canManage(lock, v, who.sub)) return yield* fail("vault_not_owner", t("core-misc.vault.notOwner"));
      let effectiveTarget = target;
      if (device !== null) {
        const memberCerts = certs(inner, self.ws, lock).filter((c) => v.members.includes(c.sub) && c.device === device);
        const existing = v.keys.find((k) => k.cert.device === device)?.cert;
        const existingHeldByMember = existing !== undefined && memberCerts.some((m) => m.box === existing.box);
        const matching = memberCerts.filter((c) =>
          (effectiveTarget?.sub === undefined || c.sub === effectiveTarget.sub)
          && (effectiveTarget?.box === undefined || c.box === effectiveTarget.box)
          && (existing === undefined || c.box !== existing.box),
        );
        if (existingHeldByMember && matching.length > 0) {
          return yield* fail("vault_device_id_conflict", "another vault member already holds a key on this device ID");
        }
        if (matching.length > 1) {
          return yield* fail("vault_device_id_conflict", "multiple vault members share this device ID; specify sub or box");
        }
      }
      if (self.#missing(lock, v, device, effectiveTarget).length === 0) return { added: 0 };
      const key = yield* self.#key(v, who, false, t("core-misc.vault.reason.unlock", { name: v.name }), false, undefined, cap);
      return { added: yield* self.#give(v.id, v.epoch, key, device, cap, effectiveTarget) };
    });
  }

  /// An item written: encrypted under the vault's key, the version after the one held (a new one's 0), signed.
  putItem(
    vault: string,
    id: string | null,
    plain: unknown,
    listing: unknown,
    cap?: VaultCapability,
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const vaultCap = cap ?? self.#vaultCap(vault);
      const body = yield* Effect.try({ try: () => ({ plain: plainOf(plain), listing: listingOf(listing) }), catch: asCoreError });
      const { lock, signer, self: who } = yield* self.#ready();
      const v = yield* self.#writable(lock, vault, who, vaultCap);
      if (!v.members.includes(who.sub)) return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
      // (one approval shared by its owner's chats: a personal vault's item alone)
      if (body.listing?.mine && (v.scope === "workspace" || v.owner !== who.sub)) return yield* fail("vault_mine_shared", t("core-misc.vault.mineShared"));
      const key = yield* self.#key(v, who, false, t("core-misc.vault.reason.unlock", { name: v.name }), false, undefined, vaultCap);
      yield* vaultCap.assertValid();
      const item = id ?? `i_${ulid(inner.host)}`;
      const prev = items(inner, self.ws, vault)[item];
      const version = prev ? prev.version + 1 : 0;
      const nonce = new Uint8Array(12);
      inner.host.randomBytes(nonce);
      const ct = encryptWith(key, utf8(JSON.stringify(body.plain)), itemContext(self.ws, vault, item, version, v.epoch), nonce);
      const next = sign({ v: 1 as const, ws: self.ws, vault, id: item, version, epoch: v.epoch, ct, ...(body.listing ? { listing: body.listing } : {}), at: nowS(inner) }, TAG.item, signer);
      return yield* self.#putItem(next, v, vaultCap);
    });
  }

  deleteItem(
    vault: string,
    id: string,
    cap?: VaultCapability,
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const vaultCap = cap ?? self.#vaultCap(vault);
      const { lock, signer, self: who } = yield* self.#ready();
      const v = yield* self.#writable(lock, vault, who, vaultCap);
      yield* vaultCap.assertValid();
      const prev = items(inner, self.ws, vault)[id];
      if (!prev || prev.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      const next = sign({ v: 1 as const, ws: self.ws, vault, id, version: prev.version + 1, epoch: v.epoch, deleted: true as const, ct: "", at: nowS(inner) }, TAG.item, signer);
      return yield* self.#putItem(next, v, vaultCap);
    });
  }

  /// An item's version taken by its station; one that was not the next (another device wrote meanwhile) has the vault's
  /// items read again before it fails. Where no station can take it now (the vault on none, or `localFallback`), held
  /// here alone, no station said to hold it, so each is brought it as it can be (`spreadAll`).
  /// Where another station holds the vault too, each is waited on `WRITE_TRY_MS` before the next is tried, as
  /// `#putVault`. `at`: written on that station alone, taken only by its own receipt (strict, never held here alone).
  #putItem(
    next: Item,
    v: Vault,
    cap: VaultCapability,
    opts?: { allowLocalFallback?: boolean; copy?: boolean; at?: string; onReceipt?: (raw: Item) => void },
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    const targets = opts?.at !== undefined ? [opts.at] : writeHosts(this.#inner, this.ws, v.id);
    const allowLocalFallback = opts?.at === undefined && opts?.allowLocalFallback !== false;
    const path = opts?.copy ? "/vault/items?copy=1" : "/vault/items";
    return Effect.gen(function* () {
      const inner = self.#inner;
      yield* self.#assertCapTarget(cap, v.id);
      let item = next;
      let on = "";
      let lastFailure: CoreError | null = null;
      for (const s of targets) {
        const put = self.#stationGuarded(cap, s, "PUT", path, next);
        const res = targets.length > 1
          ? yield* Effect.timeoutOption(Effect.result(put), WRITE_TRY_MS) // timer: a deadline
          : Option.some(yield* Effect.result(put));
        if (Option.isNone(res)) {
          lastFailure = new CoreError("vault_no_station", t("core-misc.vault.noStation"));
          continue;
        }
        if (res.value._tag === "Success") {
          const raw = get(res.value.success, "item") as Item | undefined;
          if (!allowLocalFallback) {
            const fit = fits(inner, self.ws);
            const rawOk =
              isObject(raw)
              && raw.ws === self.ws
              && raw.vault === v.id
              && raw.id === next.id
              && fit.item(raw)
              && (raw.deleted === true || (raw.epoch >= next.epoch && raw.version >= next.version));
            if (!rawOk) {
              lastFailure = new CoreError("vault_invalid", t("core-misc.vault.untrusted"));
              continue;
            }
            item = raw;
          } else {
            item = raw && raw.ws === self.ws && raw.vault === v.id && raw.id === next.id ? raw : next;
          }
          on = s;
          break;
        }
        if (res.value.failure.code === "auth_stale") return yield* Effect.fail(res.value.failure);
        if (res.value.failure.code === "vault_conflict") {
          yield* Effect.ignore(readItems(inner, `${self.ws}/${s}`, v.id), { log: "Unhandled", message: "vault items read" });
          return yield* Effect.fail(res.value.failure);
        }
        lastFailure = res.value.failure;
        if (!allowLocalFallback || !localFallback(res.value.failure)) {
          if (targets.length === 1 || !localFallback(res.value.failure)) return yield* Effect.fail(res.value.failure);
        }
      }
      if (on === "") {
        if (!allowLocalFallback && targets.length > 0) {
          return yield* Effect.fail(lastFailure ?? new CoreError("vault_no_station", t("core-misc.vault.noStation")));
        }
        yield* cap.commitOrFail(() => {
          const fit = fits(inner, self.ws);
          changeItems(inner, self.ws, v.id, (all) => { if (newer(item, all[item.id], fit)) all[item.id] = item; });
          spreadAll(inner, self.ws);
        });
      } else {
        cap.commit(() => {
          const fit = fits(inner, self.ws);
          changeItems(inner, self.ws, v.id, (all) => { if (newer(item, all[item.id], fit)) all[item.id] = item; });
          change(inner, self.ws, (h) => {
            const at = h.on[v.id]?.[on];
            if (at !== undefined) holdsItem(at, item);
          });
          spreadAll(inner, self.ws);
        });
        opts?.onReceipt?.(item);
      }
      return { id: item.id, version: item.version };
    });
  }

  /// The item, found in its vault, that vault, and the lock it is read by (`readAs`: one waiting to be keyed anew, as
  /// the lock took it). When `declaredVault` is supplied, restricts lookup strictly to that vault.
  #find(lock: Checked, self: { device: string }, id: string, declaredVault?: string): Effect.Effect<{ v: Vault; item: Item; as: Checked }, CoreError> {
    const h = held(this.#inner, this.ws);
    const candidates = declaredVault !== undefined ? (h.vaults[declaredVault] ? [h.vaults[declaredVault]!] : []) : Object.values(h.vaults);
    for (const v of candidates) {
      const item = items(this.#inner, this.ws, v.id)[id];
      const as = item && !item.deleted ? readAs(this.#inner, this.ws, lock, v, self) : null;
      if (item && as !== null) return Effect.succeed({ v, item, as });
    }
    return fail("vault_unknown", t("core-misc.vault.unknownItem"));
  }

  /// What an item holds: written by a member's own device in the lock, opened with its vault's key.
  #plain(lock: Checked, v: Vault, item: Item, key: Uint8Array): Effect.Effect<Uint8Array, CoreError> {
    // (as the stations take it, rules/ `itemOk`, and written under the key it is opened with)
    if (rules.item_ok_js(lock, v, null, item, true, rulesCrypto) !== null || item.epoch !== v.epoch) return fail("vault_untrusted", t("core-misc.vault.untrusted"));
    return Effect.try({ try: () => decrypt(key, item.ct, itemContext(this.ws, v.id, item.id, item.version, item.epoch)), catch: asCoreError });
  }

  open(id: string, declaredVault?: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = declaredVault === undefined ? self.#wsCap(true) : null;
      const declaredCap = declaredVault !== undefined ? self.#vaultCap(declaredVault) : null;
      // (a device taken out of the lock opens nothing, of a vault waiting to be keyed anew either: #ready refuses it)
      const { lock, self: who } = yield* self.#ready();
      let { v, item, as } = yield* self.#find(lock, who, id, declaredVault);
      if (declaredVault !== undefined && declaredVault !== v.id) {
        return yield* fail("auth_stale", t("core-misc.auth.stale"));
      }
      if (wsCap !== null) yield* wsCap.assertValid();
      const cap = declaredCap ?? wsCap!.narrowVault(v.id);
      yield* cap.assertValid();
      const targetVault = declaredVault ?? v.id;
      // Written before its vault was keyed anew (`rekeyGone`), as held here: its station read again for the one
      // written since under the new key.
      if (item.epoch < v.epoch) {
        const host = hostOf(inner, self.ws, v.id);
        if (host !== "") yield* Effect.ignore(readItems(inner, `${self.ws}/${host}`, v.id), { log: "Unhandled", message: "vault items read" });
        ({ v, item, as } = yield* self.#find(lock, who, id, targetVault));
        yield* self.#assertCapTarget(cap, v.id);
      }
      const name = item.listing?.name ?? v.name;
      const reason = t("core-misc.vault.reason.open", { name });
      // Still under the earlier key (its keying anew stopped half-way): carried on to the vault's key here, the person
      // asked for this device's box key where the keys are not unsealed (as opening it would); one not to be carried on
      // stays refused below (nor one of a vault waiting to be keyed anew: nothing is written into it). What fails it is
      // reading the box key, which opening it would fail on the same way: the answer, not asked again.
      if (item.epoch < v.epoch) {
        yield* self.carryOn(v.id, reason, undefined, {}, cap);
        ({ v, item, as } = yield* self.#find(lock, who, id, targetVault));
        yield* self.#assertCapTarget(cap, v.id);
      }
      const key = yield* self.#key(v, who, false, reason, true, undefined, cap);
      // (an item of a vault waiting to be keyed anew checked against the lock as it took the vault, as what is carried
      // on is)
      const bytes = yield* self.#plain(as, v, item, key);
      yield* cap.assertValid();
      return { vault: v.id, id: item.id, version: item.version, plain: JSON.parse(new TextDecoder().decode(bytes)) };
    });
  }

  /// This device keyed into the vaults the recovery words open (its person's own: their owner signs). Outside safe
  /// mode, also advances `person:<sub>` via `recovery_succeeds` (signed by the 24-word Ed25519 key) and re-keys
  /// personal vaults signed under a verified prior personal-lock root onto this device's current root.
  recover(words: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const startCap = self.#authCap();
      // (what was typed, read as a person writes it down; why it is no recovery code said in their language)
      const read = readWords(words);
      if (!("entropy" in read)) {
        return yield* Effect.fail(new CoreError("vault_words",
          "count" in read ? t("core-misc.vault.words.count", { n: read.count })
            : "stranger" in read ? t("core-misc.vault.words.unknown", { word: read.stranger })
              : t("core-misc.vault.words.sum")));
      }
      const entropy = read.entropy;
      const { priv } = recoveryPair(entropy);
      const recSign = recoverySignPair(entropy);
      const recoveryPubNow = boxPublic(priv);
      try {
        const subOwner = inner.workspaces.owner(self.ws);
        const personalEarly = inner.adb.personal();
        // State 2 (Locked) 24-word recovery unlock outside safe mode (Opus P0-3, P1-1/2/3 & Astra #3/#4):
        // When this device is NOT yet an authorized member on the active personal lock (or downgraded via `nonCasHead`),
        // verify the old root locally BEFORE any Cloud `replace` (never blindly replacing a pre-Wave-6C-2 lock that lacks
        // a pinned recovery key, never reporting wrong words when stations are offline), commit `[genesis, seq1]` in ONE
        // atomic Cloud CAS batch with crash-safe WAL, and sign Phase 2 `chain.retire { by: "recovery", successor }` if
        // the old root pinned a genesis recovery key.
        if (
          !safeMode(inner, self.ws)
          && subOwner !== null
          && (personalEarly.standing(subOwner) !== "member" || personalEarly.nonCasHead(subOwner) !== null)
        ) {
          const wsTagEarly = recoveryWsTag(subOwner, self.ws);
          // Refresh all reachable stations (`GET /vault/boxes` gives `ownChains` even from `outside` outside safe mode).
          const wsStations = stationsOf(inner, self.ws);
          let stationsReached = 0;
          for (const s of wsStations) {
            const r = yield* Effect.result(readStationChecked(inner, `${self.ws}/${s.id}`, { force: true }));
            if (r._tag === "Success") stationsReached++;
          }
          const stationsUnanswered = wsStations.length - stationsReached;
          yield* Effect.ignore(personalEarly.refresh(subOwner, undefined, personalEarly.asked(), false, true), { log: "Unhandled", message: "personal lock refresh before recovery unlock" });
          const ownChainsMap = held(inner, self.ws).ownStationChains ?? {};
          const candidateChains: Entry[][] = [];
          const seenRoots = new Set<string>();
          const pushCand = (c: readonly Entry[] | undefined) => {
            if (!Array.isArray(c) || c.length === 0) return;
            const r = entryHash(c[0]!);
            if (seenRoots.has(r)) return;
            seenRoots.add(r);
            candidateChains.push([...c]);
          };
          for (const c of Object.values(ownChainsMap)) pushCand(c);
          const pinnedEarly = personalEarly.pinnedOf(subOwner);
          if (pinnedEarly.length > 0) pushCand(pinnedEarly);
          const seenEarly = personalEarly.seenOf(subOwner);
          if (seenEarly.length > 0) pushCand(seenEarly);
          const cloudSeenEarly = personalEarly.cloudSeenOf(subOwner);
          if (cloudSeenEarly.length > 0) pushCand(cloudSeenEarly);
          if (candidateChains.length === 0 && wsStations.length > 0 && stationsReached === 0) {
            return yield* fail("vault_recovery_stations_offline", t("core-misc.vault.recoveryStationsOffline"));
          }
          let verifiedOldChain: Entry[] | null = null;
          let verifiedOldRoot: string | null = null;
          let verifiedByGenesis = false;
          let anyHadPinnedPub = false;
          // Skip `folded.retired === true` when picking the primary Cloud `replace` target (still kept in `succeedsRoots`).
          for (const c of candidateChains) {
            const folded = checkChain(c, subOwner);
            if (folded === null) continue;
            const r = entryHash(c[0]!);
            const hasGenPub = typeof folded.genesisRecoveryPub === "string";
            const hasWsPub = typeof folded.recoveryPubs?.[wsTagEarly] === "string";
            if (hasGenPub || hasWsPub) anyHadPinnedPub = true;
            if (folded.retired === true) continue;
            if (folded.genesisRecoveryPub === recSign.pub) {
              verifiedOldChain = c;
              verifiedOldRoot = r;
              verifiedByGenesis = true;
              break;
            }
            if (folded.recoveryPubs?.[wsTagEarly] === recSign.pub) {
              verifiedOldChain = c;
              verifiedOldRoot = r;
            }
          }
          if (verifiedOldRoot === null) {
            // Fail closed when any workspace station did not answer and no verified recovery root matched
            // (never misreport `vault_recovery_pin_missing` or `vault_recovery_wrong_words` on partial station outage).
            if (candidateChains.length === 0 || stationsUnanswered > 0) {
              return yield* fail("vault_recovery_stations_offline", t("core-misc.vault.recoveryStationsOffline"));
            }
            if (!anyHadPinnedPub) {
              // Pre-Wave-6C-2 gate (Opus P0-3): old root lacks any pinned recovery key; refuse words-only replace!
              return yield* fail("vault_recovery_pin_missing", t("core-misc.vault.recoveryPinMissing"));
            }
            return yield* fail("vault_recovery_wrong_words", t("core-misc.vault.recoveryWrongWords"));
          }
          const succeedsRoots = [...seenRoots].filter((r) => {
            const c = candidateChains.find((x) => entryHash(x[0]!) === r);
            if (!c) return false;
            const f = checkChain(c, subOwner);
            return f !== null && (f.genesisRecoveryPub === recSign.pub || f.recoveryPubs?.[wsTagEarly] === recSign.pub);
          });
          // Separate Cloud `replace` target (`nonCasHead?.cloudRoot ?? verifiedOldRoot`) from the cryptographically verified
          // predecessor root (`verifiedOldRoot`) so an unapproved foreign Cloud head can be overwritten by the real owner.
          // `replaceWithRecoveryBatch` pre-signs and delivers `retiredChain` (or persists `stage: "retire_pending"` for auto-drain).
          const cloudReplaceTarget = personalEarly.nonCasHead(subOwner)?.cloudRoot ?? verifiedOldRoot;
          yield* personalEarly.replaceWithRecoveryBatch(subOwner, t("core-misc.vault.reason.recover"), {
            ws: self.ws,
            oldRoot: verifiedOldRoot,
            cloudReplaceTarget,
            wsTag: wsTagEarly,
            recoveryPub: recSign.pub,
            recoverySeed: recSign.seed,
            succeedsRoots,
            oldChain: verifiedByGenesis && verifiedOldChain !== null ? verifiedOldChain : undefined,
            retireReason: "recovery",
            signGenesis: (deviceKey) => ({ pub: recSign.pub, sig: signPersonRecoveryGenesis(recSign.seed, subOwner, deviceKey, recSign.pub) }),
            signPub: (newGenesis) => signPersonRecoveryPub(recSign.seed, subOwner, wsTagEarly, newGenesis),
            signSucceed: (prevRoot, newGenesis) => signPersonSucceed(recSign.seed, subOwner, wsTagEarly, prevRoot, newGenesis),
          });
        }
        const { lock, signer, self: who } = yield* self.#ready();
        const here = yield* self.#current(lock, signer, who);
        const myRoot = currentPersonalRoot(inner, self.ws, who.sub);
        const wsTag = recoveryWsTag(who.sub, self.ws);
        const personal = inner.adb.personal();
        // Build the set of prior personal-lock roots (`root !== myRoot`) in `ownStationChains` whose folded
        // `genesis_recovery_pub` or `recovery_pubs[wsTag]` matches `recSign.pub` (cryptographically attested by these
        // 24 recovery words and not revoked). Allows retired historical chains strictly for pre-replace vault re-anchoring.
        const buildVerifiedRoots = (): Map<string, Checked> => {
          const out = new Map<string, Checked>();
          if (safeMode(inner, self.ws) || myRoot === null) return out;
          const curH = held(inner, self.ws);
          const ownChains = curH.ownStationChains;
          if (!ownChains) return out;
          const extras = personalExtras(inner, self.ws, who.sub);
          for (const [root, chain] of Object.entries(ownChains)) {
            if (root === myRoot || !Array.isArray(chain) || chain.length === 0) continue;
            try {
              if (entryHash(chain[0]!) !== root) continue;
              const folded = timed("vault.personal", () => rules.person_fold_js(chain, who.sub, personCrypto)) as J;
              if (!isObject(folded) || "error" in folded) continue;
              const gpub = typeof folded.genesis_recovery_pub === "string" ? folded.genesis_recovery_pub : undefined;
              const rpub = isObject(folded.recovery_pubs) ? folded.recovery_pubs[wsTag] : undefined;
              if (gpub !== recSign.pub && rpub !== recSign.pub) continue;
              const anchorLock = personalChecked(self.ws, who.sub, chain, extras.memberChains, extras.memberRoles, null, true);
              if (!(anchorLock instanceof CoreError)) out.set(root, anchorLock);
            } catch {
              // Malformed chain ignored.
            }
          }
          return out;
        };
        const hasUntrustedOwnRecoveryVault = (): boolean =>
          !safeMode(inner, self.ws)
          && myRoot !== null
          && Object.values(held(inner, self.ws).vaults).some(
            (v) => !v.deleted && v.scope !== "workspace" && v.owner === who.sub && typeof v.recovery === "string" && !trusted(lock, v) && waitingAs(inner, self.ws, lock, v) === null,
          );
        // Refresh from all stations when we have not yet set up or when untrusted own vaults exist so `ownStationChains`
        // has every station's latest kept chains before checking verified prior roots.
        if (myRoot !== null && (!here || hasUntrustedOwnRecoveryVault() || buildVerifiedRoots().size === 0)) {
          for (const s of stationsOf(inner, self.ws)) {
            yield* Effect.ignore(readStationChecked(inner, `${self.ws}/${s.id}`, { force: true }), { log: "Unhandled", message: "vault read before replace recovery" });
          }
        }
        const verifiedRoots = buildVerifiedRoots();
        const vaultsNow = Object.values(held(inner, self.ws).vaults);
        // Cryptographically authenticate a pre-replace vault record `bv` via local `tookAs` OR a prior root in
        // `verifiedRoots` whose `recovery_pubs[wsTag] === recSign.pub` was verified by `person_fold_js`.
        const resolveVerifiedPrevLock = (bv: Vault): { vaultLock: Checked; itemLock: Checked } | null => {
          const localWas = tookAs(inner, self.ws, bv);
          if (localWas !== null && rules.vault_ok_js(localWas, null, bv, true, rulesCrypto) === null) {
            return { vaultLock: localWas, itemLock: localWas };
          }
          for (const anchorLock of verifiedRoots.values()) {
            if (rules.vault_ok_js(anchorLock, null, bv, true, rulesCrypto) === null) {
              return { vaultLock: anchorLock, itemLock: anchorLock };
            }
            const aug = signedByCurrent(anchorLock, bv);
            if (aug !== null) return { vaultLock: aug, itemLock: anchorLock };
          }
          return null;
        };
        const isUntrustedReanchorTarget = (v: Vault): boolean =>
          !safeMode(inner, self.ws)
          && myRoot !== null
          && /^[0-9a-f]{64}$/.test(myRoot)
          && !v.deleted
          && v.scope !== "workspace"
          && v.owner === who.sub
          && v.members.includes(who.sub)
          && typeof v.recovery === "string"
          && !trusted(lock, v)
          && waitingAs(inner, self.ws, lock, v) === null;
        const hasReplaceTargets = vaultsNow.some((v) => isUntrustedReanchorTarget(v) && resolveVerifiedPrevLock(v) !== null);
        if (!here && !hasReplaceTargets && !vaultsNow.some(isUntrustedReanchorTarget)) {
          return yield* fail("vault_not_set_up", t("core-misc.vault.notSetUp"));
        }
        let recordedSuccession = false;
        let reanchorCert: BoxCert | null = here ? bare(here) : null;
        let reanchorAtBase = vaultsNow.reduce((m, x) => (x.owner === who.sub ? Math.max(m, x.at) : m), 0);
        let recovered = 0;
        let others = 0;
        let unrecoverableCount = 0;
        let incompleteRemaining = 0;
        let rootMissing = false;
        let unverifiedCount = 0;
        // (one waiting to be keyed anew that this device would be keyed into: a version written, refused, said once the
        // others are done)
        let waited: Vault | null = null;
        // Read items from every online station holding `vaultId` (requiring the primary host to succeed when
        // `requirePrimary` is true). Tracks failed reachable secondary station reads so recovery never reports
        // complete while an online secondary could still hold exclusive earlier-epoch items.
        const readAllVaultItems = (
          vaultId: string,
          requirePrimary: boolean,
        ): Effect.Effect<{ ok: boolean; failedSecondaries: number }, CoreError> =>
          Effect.gen(function* () {
            const hosts = writeHosts(inner, self.ws, vaultId);
            if (hosts.length === 0) return { ok: true, failedSecondaries: 0 };
            const primary = hosts[0]!;
            const firstRes = yield* Effect.result(readItems(inner, `${self.ws}/${primary}`, vaultId));
            if (firstRes._tag === "Failure") {
              if (requirePrimary) return yield* Effect.fail(firstRes.failure);
              return { ok: false, failedSecondaries: 0 };
            }
            let failedSecondaries = 0;
            const onlineIds = new Set(
              arr(get(view(inner, self.ws), "stations"))
                .filter((s) => typeof s?.id === "string" && s?.online === true)
                .map((s) => String(s.id)),
            );
            const extraIds = [...new Set([...hosts.slice(1), ...onlineIds])].filter((s) => s !== primary);
            for (const extra of extraIds) {
              const addr = `${self.ws}/${extra}`;
              if ((inner.stations.link(addr) && inner.stations.reachable(addr)) || onlineIds.has(extra)) {
                const secRes = yield* Effect.result(readItems(inner, addr, vaultId));
                if (secRes._tag === "Failure" && secRes.failure.code !== "vault_unknown") failedSecondaries++;
              }
            }
            return { ok: true, failedSecondaries };
          });
        // True when `vault` is an already-re-anchored personal vault on `myRoot` with verified pre-replace envelopes
        // (`reanchorBefore` or `before` verified via `myRoot`'s `recovery_succeeds[wsTag]`) or an incomplete read.
        const hasResumableReanchor = (vault: Vault): boolean => {
          if (safeMode(inner, self.ws) || myRoot === null || vault.scope === "workspace" || vault.owner !== who.sub) return false;
          const hNow = held(inner, self.ws);
          if (hNow.incompleteReanchor?.[vault.id] === true) return true;
          const reanchorMap = verifiedPreReplaceEnvelopes(inner, self.ws, who.sub, myRoot, hNow, vault);
          return Object.keys(reanchorMap).length > 0;
        };
        // Migrate non-deleted pre-replace items (`it.epoch <= maxReanchorEpoch` and `< maxEpoch`) under `committed.id`
        // to `committed.epoch`, leaving ordinary post-reanchor rekey epochs (`it.epoch > maxReanchorEpoch`) to
        // `carryOn`. Pre-replace items whose epoch envelope is missing remain `retryable` (Astra R10 P1); verified
        // signature/decryption corruption or departed-member signers are recorded in `unrecoverableReanchor`.
        const migrateEarlierItems = (
          committed: Vault,
          currentKey: Uint8Array,
          extraOld: Map<number, { vault: Vault; key: Uint8Array; itemLock: Checked }>,
          vCap: VaultCapability,
          maxEpoch = committed.epoch,
        ): Effect.Effect<{ retryable: number; unrecoverable: number }, CoreError> =>
          Effect.gen(function* () {
            const oldEpochs = new Map(extraOld);
            let maxReanchorEpoch = -1;
            for (const ep of extraOld.keys()) {
              if (ep < maxEpoch && ep > maxReanchorEpoch) maxReanchorEpoch = ep;
            }
            const hCur = held(inner, self.ws);
            const verifiedPre = myRoot !== null ? verifiedPreReplaceEnvelopes(inner, self.ws, who.sub, myRoot, hCur, committed) : {};
            const newlyRetained: [string, Vault][] = [];
            for (const [epStr, bv] of Object.entries(verifiedPre)) {
              const ep = Number(epStr);
              if (ep >= maxEpoch || !bv.recovery) continue;
              const isPersistedReanchor = hCur.reanchorBefore?.[committed.id]?.[epStr] !== undefined;
              if (isPersistedReanchor && ep > maxReanchorEpoch) maxReanchorEpoch = ep;
              if (oldEpochs.has(ep)) continue;
              const verified = resolveVerifiedPrevLock(bv);
              if (verified === null) continue;
              // Predecessor-root signature verification alone establishes that `ep` is a pre-replace epoch even when
              // `bv.recovery` was sealed under an older recovery phrase (`openSeal` fails -> stays retryable, Astra R13 P1 #2).
              if (ep > maxReanchorEpoch) maxReanchorEpoch = ep;
              try {
                const bKey = openSeal(priv, bv.recovery, keyContext(self.ws, committed.id, bv.epoch));
                oldEpochs.set(bv.epoch, { vault: bv, key: bKey, itemLock: verified.itemLock });
                if (!isPersistedReanchor) newlyRetained.push([epStr, bv]);
              } catch {
                // Earlier epoch sealed under a different recovery key.
              }
            }
            // Durably retain verified pre-replace envelopes discovered from `before` on a peer device and verify
            // post-commit SQLite readback BEFORE writing any migrated items (Astra R12 P1 + R13 P1 #1).
            if (newlyRetained.length > 0) {
              change(inner, self.ws, (h) => {
                const rb = (h.reanchorBefore ??= {});
                const curMap = { ...(rb[committed.id] ?? {}) };
                for (const [epStr, bv] of newlyRetained) {
                  if (curMap[epStr] === undefined) curMap[epStr] = bv;
                }
                rb[committed.id] = curMap;
              });
              yield* Effect.mapError(
                inner.data.writtenDurableForWorkspace(self.ws),
                (e) => new CoreError("storage", e.message),
              );
              const persistedMap = held(inner, self.ws).reanchorBefore?.[committed.id];
              for (const [epStr, bv] of newlyRetained) {
                const got = persistedMap?.[epStr];
                if (got?.sig?.sig !== bv.sig.sig || got?.seq !== bv.seq) {
                  return yield* fail("storage", "could not persist pre-replace vault envelope");
                }
              }
            }
            if (maxReanchorEpoch < 0) return { retryable: 0, unrecoverable: 0 };
            for (const [epStr, bv] of Object.entries(hCur.before?.[committed.id] ?? {})) {
              const ep = Number(epStr);
              if (ep >= maxEpoch || ep > maxReanchorEpoch || oldEpochs.has(ep) || !bv.recovery) continue;
              const verified = resolveVerifiedPrevLock(bv);
              if (verified === null) continue;
              try {
                const bKey = openSeal(priv, bv.recovery, keyContext(self.ws, committed.id, bv.epoch));
                oldEpochs.set(bv.epoch, { vault: bv, key: bKey, itemLock: verified.itemLock });
              } catch {
                // Earlier epoch sealed under a different recovery key.
              }
            }
            const pending = Object.values(items(inner, self.ws, committed.id)).filter(
              (it) => !it.deleted && it.epoch < maxEpoch && it.epoch <= maxReanchorEpoch,
            );
            let retryable = 0;
            let unrecoverable = 0;
            const markUnrecoverable = (it: Item): void => {
              unrecoverable++;
              change(inner, self.ws, (h) => {
                ((h.unrecoverableReanchor ??= {})[committed.id] ??= {})[it.id] = it.version;
              });
            };
            for (const it of pending) {
              const src = oldEpochs.get(it.epoch);
              if (src === undefined) {
                // Prior chain or epoch envelope has not arrived yet: keep retryable rather than recording permanent damage.
                retryable++;
                continue;
              }
              const itemWhy = rules.item_ok_js(src.itemLock, src.vault, null, it, true, rulesCrypto);
              if (itemWhy !== null) {
                // Keep missing active teammate signer history retryable rather than recording permanent damage
                // (Astra R7 P1 #5), while avoiding a permanent dead-end when no other current workspace member remains
                // in the vault (Opus R8 P2-R8-A).
                const missingTeammateHistory =
                  itemWhy === "an item is signed by a vault member's device in the lock"
                  && src.vault.members.some((m) => m !== who.sub && lock.members.has(m));
                if (missingTeammateHistory) retryable++;
                else markUnrecoverable(it);
                continue;
              }
              let plain: Uint8Array;
              try {
                plain = decrypt(src.key, it.ct, itemContext(self.ws, committed.id, it.id, it.version, it.epoch));
              } catch {
                markUnrecoverable(it);
                continue;
              }
              const nonce = new Uint8Array(12);
              inner.host.randomBytes(nonce);
              const nextVersion = it.version + 1;
              const ct = encryptWith(
                currentKey,
                plain,
                itemContext(self.ws, committed.id, it.id, nextVersion, committed.epoch),
                nonce,
              );
              const migrated = sign(
                {
                  v: 1 as const,
                  ws: self.ws,
                  vault: committed.id,
                  id: it.id,
                  version: nextVersion,
                  epoch: committed.epoch,
                  ct,
                  ...(it.listing !== undefined ? { listing: it.listing } : {}),
                  at: nowS(inner),
                },
                TAG.item,
                signer,
              );
              const putRes = yield* Effect.result(
                self.#putItem(
                  migrated,
                  committed,
                  vCap,
                  stationsOf(inner, self.ws).length > 0 ? { allowLocalFallback: false } : undefined,
                ),
              );
              if (putRes._tag === "Failure") {
                const itemHost = hostOf(inner, self.ws, committed.id);
                if (putRes.failure.code === "vault_conflict" && itemHost !== "") {
                  yield* Effect.ignore(readItems(inner, `${self.ws}/${itemHost}`, committed.id), { log: "Unhandled", message: "vault items re-read after migration conflict" });
                  const curIt = items(inner, self.ws, committed.id)[it.id];
                  const fitNow = fits(inner, self.ws);
                  if (curIt !== undefined && fitNow.item(curIt) && (curIt.deleted || curIt.epoch >= committed.epoch)) {
                    continue;
                  }
                  // If the item originated exclusively on a secondary offline station (absent from `itemHost`), write
                  // the migrated `version: it.version + 1` via `?copy=1` so `itemHost` accepts the non-zero version.
                  if (held(inner, self.ws).on[committed.id]?.[itemHost]?.items[it.id] === undefined) {
                    const copyPut = yield* Effect.result(
                      self.#putItem(
                        migrated,
                        committed,
                        vCap,
                        { allowLocalFallback: false, copy: true },
                      ),
                    );
                    if (copyPut._tag === "Success") continue;
                  }
                }
                retryable++;
              }
            }
            return { retryable, unrecoverable };
          });
        const recordIncompleteFlag = (vaultId: string, incomplete: boolean): void => {
          change(inner, self.ws, (h) => {
            if (incomplete) {
              (h.incompleteReanchor ??= {})[vaultId] = true;
            } else if (h.incompleteReanchor !== undefined) {
              delete h.incompleteReanchor[vaultId];
            }
          });
        };
        let keyReadError: CoreError | null = null;
        for (const v of vaultsNow) {
          const reanchor = isUntrustedReanchorTarget(v);
          const waits = !reanchor && waitingAs(inner, self.ws, lock, v) !== null;
          if ((!reanchor && !waits && !trusted(lock, v)) || v.scope === "workspace" || !v.members.includes(who.sub)) continue;
          let key: Uint8Array;
          let rewrapRecovery = false;
          if (typeof v.recovery === "string") {
            try {
              key = openSeal(priv, v.recovery, keyContext(self.ws, v.id, v.epoch));
            } catch {
              // Migration path for legacy distinct-key vaults onto the single immutable workspace recovery_pubs[wsTag]
              // pin while the original root is still active: when `words` matches the workspace pin and this device
              // already holds the vault key, re-seal `v.recovery` under `recoveryPubNow` (Astra R7 P1 #4).
              const pinnedPub = !safeMode(inner, self.ws) ? personal.chain(who.sub)?.recoveryPubs?.[wsTag] : undefined;
              const canMigrateToPin =
                !reanchor
                && trusted(lock, v)
                && v.owner === who.sub
                && v.recoveryPub !== recoveryPubNow
                && pinnedPub !== undefined
                && pinnedPub === recSign.pub
                && here !== undefined
                && v.keys.some((k) => k.cert.device === who.device && k.cert.box === here.box);
              if (!canMigrateToPin) continue;
              const existingKey = yield* Effect.result(
                self.#key(v, who, false, t("core-misc.vault.reason.turnOn"), false, undefined, startCap.vault(self.ws, v.id)),
              );
              if (existingKey._tag === "Failure") {
                keyReadError ??= existingKey.failure;
                continue;
              }
              key = existingKey.success;
              rewrapRecovery = true;
            }
          } else {
            const pinnedPub = !safeMode(inner, self.ws) ? personal.chain(who.sub)?.recoveryPubs?.[wsTag] : undefined;
            const canMigrateToPin =
              !reanchor
              && trusted(lock, v)
              && v.owner === who.sub
              && pinnedPub !== undefined
              && pinnedPub === recSign.pub
              && here !== undefined
              && v.keys.some((k) => k.cert.device === who.device && k.cert.box === here.box);
            if (!canMigrateToPin) continue;
            const existingKey = yield* Effect.result(
              self.#key(v, who, false, t("core-misc.vault.reason.turnOn"), false, undefined, startCap.vault(self.ws, v.id)),
            );
            if (existingKey._tag === "Failure") {
              keyReadError ??= existingKey.failure;
              continue;
            }
            key = existingKey.success;
            rewrapRecovery = true;
          }
          if (v.owner !== who.sub) {
            others++;
            continue;
          }
          const verifiedPrev = reanchor ? resolveVerifiedPrevLock(v) : null;
          if (reanchor && verifiedPrev === null) {
            unverifiedCount++;
            continue;
          }
          const vCap = startCap.vault(self.ws, v.id);
          if (reanchor) {
            if (!recordedSuccession) {
              recordedSuccession = true;
              // Prioritize unrecorded frontier prior roots (roots that directly signed a workspace vault, then other
              // verified roots) so aggregate `recovery_succeeds` never exceeds the 16-root rule limit (Astra R7 P2 #2).
              const directRoots = new Set<string>();
              for (const bv of vaultsNow) {
                if (bv.owner !== who.sub || typeof bv.sig?.key !== "string") continue;
                for (const [r, anchor] of verifiedRoots.entries()) {
                  if (rules.vault_ok_js(anchor, null, bv, true, rulesCrypto) === null) directRoots.add(r);
                }
              }
              const existingSucceeds = personal.chain(who.sub)?.recoverySucceeds?.[wsTag] ?? [];
              const existingSet = new Set(existingSucceeds.map((e) => e.root));
              const budget = Math.max(0, 16 - existingSet.size);
              const orderedRoots = [
                ...[...directRoots].filter((r) => !existingSet.has(r)),
                ...[...verifiedRoots.keys()].filter((r) => !directRoots.has(r) && !existingSet.has(r)),
              ].slice(0, budget);
              if (orderedRoots.length > 0 && myRoot !== null && typeof personal.recordRecovery === "function") {
                const pubSig = signPersonRecoveryPub(recSign.seed, who.sub, wsTag, myRoot);
                const succeeds = orderedRoots.map((r) => ({
                  root: r,
                  sig: signPersonSucceed(recSign.seed, who.sub, wsTag, r, myRoot),
                }));
                const recRes = yield* Effect.result(
                  personal.recordRecovery(who.sub, t("core-misc.vault.reason.turnOn"), {
                    wsTag,
                    pub: recSign.pub,
                    sig: pubSig,
                    succeeds,
                  }),
                );
                if (recRes._tag === "Failure") {
                  if (recRes.failure.code === "personal_recovery_conflict") {
                    unverifiedCount++;
                    continue;
                  }
                  return yield* Effect.fail(recRes.failure);
                }
              }
              if (typeof personal.pushPinnedNow === "function") {
                yield* Effect.ignore(personal.pushPinnedNow(who.sub), { log: "Unhandled", message: "personal lock pushed before replace recovery" });
              }
            }
            const host = hostOf(inner, self.ws, v.id);
            // Force-read all items from the host station (and any other reachable stations holding `v`) BEFORE bumping
            // epoch so partially cached items are never stranded and network errors abort cleanly before mutating vault state.
            const readRes = yield* readAllVaultItems(v.id, true);
            if (reanchorCert === null) {
              const pub = yield* ensureBoxKey(inner);
              const boxAt = yield* nextBoxCertAt(inner, self.ws, lock, who.device);
              reanchorCert = sign(
                { v: 1 as const, ws: self.ws, device: who.device, box: pub, recovery: recoveryPubNow, at: boxAt },
                TAG.box,
                signer,
              );
            }
            const nextEpoch = v.epoch + 1;
            const newKey = recoveryNextKey(entropy, key, self.ws, v.id, nextEpoch);
            const context = keyContext(self.ws, v.id, nextEpoch);
            const nextMembers = Array.from(new Set([who.sub, ...v.members.filter((m) => lock.members.has(m))]));
            const nextName = v.name;
            const nextLasts: Scope | undefined = v.lasts;
            const ephDev = new Uint8Array(32);
            inner.host.randomBytes(ephDev);
            const ephRec = new Uint8Array(32);
            inner.host.randomBytes(ephRec);
            const wrappedDev = sealWith(reanchorCert.box, newKey, context, ephDev);
            const sealedRecovery = sealWith(recoveryPubNow, newKey, context, ephRec);
            const nextKeys: { cert: BoxCert; wrapped: string }[] = [{ cert: reanchorCert, wrapped: wrappedDev }];
            if (nextMembers.length > 1) {
              const otherCerts = uniqueByDevice(
                certs(inner, self.ws, lock).filter((c) => nextMembers.includes(c.sub) && c.device !== reanchorCert!.device),
              );
              for (const c of otherCerts) {
                const eph = new Uint8Array(32);
                inner.host.randomBytes(eph);
                const wrapped = trySealWith(c.box, newKey, context, eph);
                if (wrapped !== null) nextKeys.push({ cert: bare(c), wrapped });
              }
            }
            const nextAt = nextVaultAt(inner, v, Math.max(v.at + 1, reanchorAtBase + 1));
            reanchorAtBase = nextAt;
            const signedNext = sign(
              {
                v: 1 as const,
                ws: self.ws,
                id: v.id,
                seq: v.seq + 1,
                owner: who.sub,
                name: nextName,
                members: nextMembers,
                epoch: nextEpoch,
                keys: nextKeys,
                recovery: sealedRecovery,
                recoveryPub: recoveryPubNow,
                recoveryEpoch: nextEpoch,
                ...(nextLasts !== undefined ? { lasts: nextLasts } : {}),
                at: nextAt,
              },
              TAG.vault,
              signer,
            );
            // Durably record `before[v.id][v.epoch] = v` and `reanchorBefore[v.id][v.epoch] = v` to SQLite (confirming
            // commit via `writtenDurableForWorkspace`, fail-closed with 0 station writes on rollback) and pending
            // recovery-cert intent BEFORE `#putVault` so a crash or late-returning secondary station always retains a
            // verified pre-replace recovery envelope (Astra R8 P1 #1 & #2).
            change(inner, self.ws, (h) => {
              const before = (h.before ??= {});
              before[v.id] = { ...before[v.id], [v.epoch]: v };
              const rb = (h.reanchorBefore ??= {});
              rb[v.id] = { ...rb[v.id], [v.epoch]: v };
            });
            yield* Effect.mapError(
              inner.data.writtenDurableForWorkspace(self.ws),
              (e) => new CoreError("storage", e.message),
            );
            // Read back from SQLite after commit confirmation so even an unbegun transaction (`BEGIN IMMEDIATE` disk
            // full, where `db.write` returned before opening `#inTx`) fails closed with 0 station writes (Astra R9 P1 #1).
            const persistedEnvelope = held(inner, self.ws).reanchorBefore?.[v.id]?.[String(v.epoch)];
            if (persistedEnvelope?.sig?.sig !== v.sig.sig || persistedEnvelope?.seq !== v.seq) {
              return yield* fail("storage", "could not persist pre-replace vault envelope");
            }
            yield* recordVaultRecovery(inner, who.sub, self.ws, v.id, recoveryPubNow, true);
            const putRes = yield* Effect.result(
              self.#putVault(
                signedNext,
                host,
                vCap,
                stationsOf(inner, self.ws).length > 0 ? { allowLocalFallback: false } : undefined,
              ),
            );
            let committed: Vault;
            let committedKey = newKey;
            if (putRes._tag === "Success") {
              committed = putRes.success;
            } else if (
              rootMissingRefusal(putRes.failure)
            ) {
              rootMissing = true;
              continue;
            } else if (putRes.failure.code === "vault_conflict" && host !== "") {
              yield* Effect.ignore(readStationChecked(inner, `${self.ws}/${host}`, { force: true }), { log: "Unhandled", message: "vault re-read after reanchor conflict" });
              const cur = held(inner, self.ws).vaults[v.id];
              if (cur && trusted(lock, cur) && cur.epoch >= nextEpoch && typeof cur.recovery === "string") {
                try {
                  committedKey = openSeal(priv, cur.recovery, keyContext(self.ws, cur.id, cur.epoch));
                  committed = cur;
                } catch {
                  return yield* Effect.fail(putRes.failure);
                }
              } else {
                return yield* Effect.fail(putRes.failure);
              }
            } else {
              return yield* Effect.fail(putRes.failure);
            }
            const keptOld = self.#keep(v, key, vCap);
            const keptNew = self.#keep(committed, committedKey, vCap);
            if (!keptOld || !keptNew) return yield* fail("auth_stale", t("core-misc.auth.stale"));
            yield* Effect.ignore(self.#publish(reanchorCert), { log: "Unhandled", message: "vault box published after replace recovery" });
            inner.runner.fork(self.#flushPendingRecoveryCert(who.sub, recoveryPubNow, v.id));
            const extraOld = new Map<number, { vault: Vault; key: Uint8Array; itemLock: Checked }>([
              [v.epoch, { vault: v, key, itemLock: verifiedPrev!.itemLock }],
            ]);
            const mig = yield* migrateEarlierItems(committed, committedKey, extraOld, vCap);
            unrecoverableCount += mig.unrecoverable;
            const totalRetry = mig.retryable + readRes.failedSecondaries;
            recordIncompleteFlag(committed.id, totalRetry > 0);
            if (totalRetry > 0) {
              incompleteRemaining += totalRetry;
              continue;
            }
            recovered++;
            continue;
          }
          const myCert = here ? bare(here) : reanchorCert;
          if (!myCert) continue;
          const kept = self.#keep(v, key, vCap);
          if (!kept) return yield* fail("auth_stale", t("core-misc.auth.stale"));
          const backfillLegacyRecoveryPub = () =>
            Effect.gen(function* () {
              if (
                !safeMode(inner, self.ws)
                && myRoot !== null
                && /^[0-9a-f]{64}$/.test(myRoot)
              ) {
                const curPub = personal.chain(who.sub)?.recoveryPubs?.[wsTag];
                if (curPub === undefined) {
                  const pubSig = signPersonRecoveryPub(recSign.seed, who.sub, wsTag, myRoot);
                  yield* queueAndFlushPersonRecovery(inner, self.ws, who.sub, {
                    wsTag,
                    root: myRoot,
                    pub: recSign.pub,
                    sig: pubSig,
                  });
                } else {
                  yield* queueAndFlushPersonRecovery(inner, self.ws, who.sub);
                }
              }
            });
          const needsRecoveryHeal = rewrapRecovery || v.recoveryPub !== recoveryPubNow || v.recoveryEpoch !== v.epoch;
          const alreadyKeyed = v.keys.some((k) => k.cert.device === who.device && k.cert.box === myCert.box);
          if (alreadyKeyed && !needsRecoveryHeal) {
            if (myCert.recovery !== recoveryPubNow) {
              // Even when the vault itself already carries `recoveryPubNow`, keep our device's `BoxCert` aligned
              // (fail-closed if durable pending-record persistence fails so a stale cert is never silently left behind).
              yield* recordVaultRecovery(inner, who.sub, self.ws, v.id, recoveryPubNow, true);
              inner.runner.fork(self.#flushPendingRecoveryCert(who.sub, recoveryPubNow, v.id));
            }
            // Resume unfinished items from an interrupted re-anchor or prior failed secondary station read.
            if (hasResumableReanchor(v)) {
              const readRes = yield* readAllVaultItems(v.id, false);
              if (!readRes.ok) {
                const pendingCount = Object.values(items(inner, self.ws, v.id)).filter(
                  (it) => !it.deleted && it.epoch < v.epoch,
                ).length;
                incompleteRemaining += Math.max(1, pendingCount);
                continue;
              }
              const mig = yield* migrateEarlierItems(v, key, new Map(), vCap, v.epoch);
              unrecoverableCount += mig.unrecoverable;
              const totalRetry = mig.retryable + readRes.failedSecondaries;
              recordIncompleteFlag(v.id, totalRetry > 0);
              if (totalRetry > 0) {
                incompleteRemaining += totalRetry;
                continue;
              }
            }
            yield* backfillLegacyRecoveryPub();
            recovered++;
            continue;
          }
          if (waits) {
            waited ??= v;
            continue;
          }
          if (needsRecoveryHeal) {
            // WAL before `#putVault`: durably persist the pending recovery-cert flush intent BEFORE committing
            // the healed vault version (fail-closed on storage EIO so `recover()` never commits P2 while leaving
            // stale P1 or an empty pending table behind).
            yield* recordVaultRecovery(inner, who.sub, self.ws, v.id, recoveryPubNow, true);
          }
          const keys = alreadyKeyed
            ? v.keys
            : (() => {
                const eph = new Uint8Array(32);
                inner.host.randomBytes(eph);
                return [...v.keys.filter((k) => k.cert.device !== who.device), { cert: myCert, wrapped: sealWith(myCert.box, key, keyContext(self.ws, v.id, v.epoch), eph) }];
              })();
          const { sig: _, ...rest } = v;
          const sealedRecovery = rewrapRecovery
            ? (() => {
                const ephRec = new Uint8Array(32);
                inner.host.randomBytes(ephRec);
                return sealWith(recoveryPubNow, key, keyContext(self.ws, v.id, v.epoch), ephRec);
              })()
            : undefined;
          const updated = yield* self.#putVault(
            sign(
              {
                ...rest,
                seq: v.seq + 1,
                keys,
                ...(sealedRecovery !== undefined ? { recovery: sealedRecovery } : {}),
                ...(needsRecoveryHeal ? { recoveryPub: recoveryPubNow, recoveryEpoch: v.epoch } : {}),
                at: nextVaultAt(inner, v),
              },
              TAG.vault,
              signer,
            ),
            hostOf(inner, self.ws, v.id),
            vCap,
          );
          if (needsRecoveryHeal) {
            // Schedule `#flushPendingRecoveryCert` (serialized via `#certifying()`) so even an already-landed
            // in-flight stale `BoxCert` on a station is superseded at `at > stale.at`.
            inner.runner.fork(self.#flushPendingRecoveryCert(who.sub, recoveryPubNow, v.id));
          }
          if (hasResumableReanchor(updated)) {
            const readRes = yield* readAllVaultItems(updated.id, false);
            if (!readRes.ok) {
              const pendingCount = Object.values(items(inner, self.ws, updated.id)).filter(
                (it) => !it.deleted && it.epoch < updated.epoch,
              ).length;
              incompleteRemaining += Math.max(1, pendingCount);
              continue;
            }
            const mig = yield* migrateEarlierItems(updated, key, new Map(), vCap, updated.epoch);
            unrecoverableCount += mig.unrecoverable;
            const totalRetry = mig.retryable + readRes.failedSecondaries;
            recordIncompleteFlag(updated.id, totalRetry > 0);
            if (totalRetry > 0) {
              incompleteRemaining += totalRetry;
              continue;
            }
          }
          yield* backfillLegacyRecoveryPub();
          recovered++;
        }
        if (incompleteRemaining > 0) {
          return yield* fail("vault_recovery_incomplete", t("core-misc.vault.recoveryIncomplete", { n: incompleteRemaining }));
        }
        if (rootMissing) {
          return yield* fail("vault_recovery_root_missing", t("core-misc.vault.recoveryRootMissing"));
        }
        if (unverifiedCount > 0) {
          return yield* fail("vault_recovery_unverified", t("core-misc.vault.recoveryUnverified"));
        }
        if (waited !== null) return yield* Effect.fail(waitingError(inner, self.ws, waited));
        if (keyReadError !== null) return yield* Effect.fail(keyReadError);
        return { recovered, others, ...(unrecoverableCount > 0 ? { unrecoverable: unrecoverableCount } : {}) };
      } finally {
        entropy.fill(0);
        priv.fill(0);
        recSign.seed.fill(0);
      }
    });
  }

  /// The request as held, or read again from the stations when it is not.
  #request(id: string): Effect.Effect<{ r: Request; station: string }, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      if (!held(inner, self.ws).requests[id]) {
        yield* answersOf(inner, stationsOf(inner, self.ws).map((s) => readStation(inner, `${self.ws}/${s.id}`, { force: true })), () => (held(inner, self.ws).requests[id] !== undefined ? 0 : OTHERS_MS));
      }
      const h = held(inner, self.ws);
      const r = h.requests[id];
      if (!r || r.status !== "pending") return yield* fail("vault_no_request", t("core-misc.vault.noRequest"));
      return { r, station: h.asked[id] ?? "" };
    });
  }

  /// An agent's request granted: the item's plaintext sealed to the keeper's key for this request, signed by this
  /// device (the person asked each time, whether the vault is unlocked or not). One to keep a secret: kept, with what
  /// the person `typed` where it is theirs to type in.
  /// `mine`: the grant shared by the chats its owner starts on that station (Grant `mine`): only where the station
  /// offers it (`mineOffered`), for the chat, with a timeout, of a personal vault of the approver's own; refused
  /// otherwise, never dropped. An item whose own listing (as this device verified it) does not say `mine` yet is shared
  /// first: written as its next version with `listing.mine` (as `putItem`, the same plaintext), taken by the
  /// request's own station before the grant is signed, so that station's check that its item is shared holds.
  approve(id: string, scope: Scope, typed?: unknown, timeoutValue?: unknown, targetVault?: string, selectedItems?: { workspace: string; vault: string; item: string }[], mine = false): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const startCap = self.#authCap();
      const wsCap = startCap.workspace(self.ws, { trackVaultGlobal: true });
      const asked = yield* self.#request(id);
      yield* wsCap.assertValid();
      if (mine && (!mineOffered(asked.r) || scope !== "chat" || timeoutValue === undefined)) return yield* Effect.fail(CoreError.invalid("mine: only where its request offers it, for the chat, with a timeout"));
      if (asked.r.browse !== undefined) return yield* self.#approveBrowse(asked.r, asked.station, selectedItems, startCap);
      if (!["once", "hour", "chat"].includes(scope)) return yield* Effect.fail(CoreError.invalid("scope: once, hour or chat"));
      const timeout = timeoutValue as { kind?: unknown; seconds?: unknown } | undefined;
      if (timeout !== undefined && (timeout === null || typeof timeout !== "object" || (timeout.kind !== "idle" && timeout.kind !== "fixed") || !Number.isSafeInteger(timeout.seconds) || (timeout.seconds as number) < 1 || (timeout.seconds as number) > 30 * 86400 || scope === "once" || (timeout.seconds as number) > GRANT_SECS[scope])) return yield* Effect.fail(CoreError.invalid("invalid timeout"));
      // The plain library's: its owner says so, nothing to open or sign (the station holds the value).
      if (asked.r.save) return yield* self.#keepSaved(asked.r, asked.station, typed, targetVault, startCap);
      if (asked.r.describe) return yield* self.#describe(asked.r, asked.station, startCap);
      if (asked.r.remove) return yield* self.#remove(asked.r, asked.station, startCap);
      if (asked.r.timeout && scope !== "once" && !timeout) return yield* Effect.fail(CoreError.invalid("this request needs an approval with its timeout; update the app"));
      if (asked.r.cross !== undefined) return yield* self.#approveCross(asked.r, asked.station, scope, timeout as { kind: "idle" | "fixed"; seconds: number } | undefined, startCap);
      if (asked.r.vault === PLAIN) {
        if (!plainMode(inner, self.ws)) return yield* fail("vault_locked", t("core-misc.vault.plainLocked"));
        const { r, station } = asked;
        const h = held(inner, self.ws);
        if (!allows(h.plain[r.item]?.listing?.lasts ?? h.plainLasts?.lasts, scope)) return yield* fail("vault_scope", t("core-misc.vault.scopeTooLong"));
        yield* self.#postDecisionGuarded(wsCap, station, "/vault/plain/grants", { request: r.id, scope, ...(timeout ? { timeout } : {}) }, r.id);
        wsCap.commit(() => self.#settled(r.id, { status: "granted", scope, ...(timeout ? { timeout: timeout as { kind: "idle" | "fixed"; seconds: number } } : {}) }));
        return { request: r.id, scope };
      }
      const { lock, signer, self: who } = yield* self.#ready();
      const { r, station } = yield* self.#request(id);
      // (a use of an item, read: one of a vault waiting to be keyed anew is given as it is opened, checked against the
      // lock that took the vault; the sign-in's newer cookies are not written into it meanwhile, below)
      const { v, as } = yield* self.#readable(lock, r.vault, who);
      if (!v.members.includes(who.sub)) return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
      if (mine && (v.scope === "workspace" || v.owner !== who.sub || !mineOffered(r))) return yield* Effect.fail(CoreError.invalid("mine: a personal vault of the approver's own"));
      const found = items(inner, self.ws, v.id)[r.item];
      if (!found || found.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      let item: Item = found;
      if (!allows(item.listing?.lasts ?? v.lasts, scope)) return yield* fail("vault_scope", t("core-misc.vault.scopeTooLong"));
      // (this device's box key, as it was unsealed for it: a sign-in's newer cookies the request carries are opened with it)
      const cap = startCap.vault(self.ws, v.id);
      yield* cap.assertValid();
      const unsealed: { priv?: Uint8Array } = {};
      const key = yield* self.#key(v, who, true, t("core-misc.vault.reason.approve", { name: item.listing?.name ?? v.name }), true, (p) => (unsealed.priv = p), cap);
      // Still under the earlier key (its keying anew stopped half-way): carried on to the vault's key first, with the
      // box key just read (the person asked once); one not to be carried on stays refused below.
      if (item.epoch < v.epoch) {
        yield* Effect.ignore(self.carryOn(v.id, null, new Map([[keyOf(self.ws, v), key]]), unsealed.priv ? { priv: unsealed.priv } : {}, cap), { log: "Unhandled", message: "vault items carried on" });
        item = items(inner, self.ws, v.id)[r.item] ?? item;
      }
      // (the item as it is signed now, carried on or not: what it lists is checked again on it, never only on the version
      // first read)
      if (item.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      if (!allows(item.listing?.lasts ?? v.lasts, scope)) return yield* fail("vault_scope", t("core-misc.vault.scopeTooLong"));
      let bytes = yield* self.#plain(as, v, item, key);
      const sameItem = (a: Item, b: Item): boolean =>
        a.epoch === b.epoch && a.version === b.version && a.sig?.sig === b.sig?.sig;
      const checkItemCurrent = (expected: Item): Effect.Effect<Item, CoreError> => {
        const cur = items(inner, self.ws, v.id)[r.item];
        if (!cur || cur.deleted) return fail("vault_unknown", t("core-misc.vault.unknownItem"));
        if (mine && cur.listing?.mine !== true) return fail("vault_mine_shared", t("core-misc.vault.mineShared"));
        if (!sameItem(cur, expected)) return fail("vault_conflict", t("core-misc.vault.itemChanged"));
        return Effect.succeed(cur);
      };
      // Shared with its owner's chats only where the item's own listing, as this device verified it, says so (never on
      // the station's word alone): one that does not yet is shared first, its next version written with `listing.mine`
      // (the same plaintext; a personal vault of the approver's own, checked above) and that version granted. It is
      // written on the request's own station alone, taken only by that station's receipt: its keeper refuses a `mine`
      // grant unless its own copy of the item is shared, so another station taking it first, or it held here alone,
      // is not enough. If the request asked to share (`mineAsk`) and this device already holds a shared version (turned
      // on elsewhere meanwhile), that signed version is pushed as a copy without bumping version. Not taken there
      // (connectivity/timeout), nothing is signed (`vault_mine_untaken`: approve again once it is connected);
      // deterministic errors pass through. If a newer or different item superseded the confirmed version while writing,
      // refuse with `vault_conflict` so the earlier `bytes` is never sealed.
      if (mine && (item.listing?.mine !== true || r.mineAsk === true)) {
        const already = item.listing?.mine === true;
        if (!already && (item.listing === undefined || as !== lock)) return yield* fail("vault_mine_shared", t("core-misc.vault.mineShared"));
        yield* cap.assertValid();
        let target: Item = item;
        if (!already) {
          const version = item.version + 1;
          const nonce = new Uint8Array(12);
          inner.host.randomBytes(nonce);
          const ct = encryptWith(key, bytes, itemContext(self.ws, v.id, item.id, version, v.epoch), nonce);
          target = sign({ v: 1 as const, ws: self.ws, vault: v.id, id: item.id, version, epoch: v.epoch, ct, listing: { ...item.listing!, mine: true as const }, at: nowS(inner) }, TAG.item, signer);
        }
        let received: Item | undefined;
        const put = yield* Effect.result(self.#putItem(target, v, cap, { at: station, ...(already ? { copy: true } : {}), onReceipt: (raw) => { received = raw; } }));
        if (put._tag === "Failure") {
          if (!mineUntaken(put.failure)) return yield* Effect.fail(put.failure);
          return yield* fail("vault_mine_untaken", t("core-misc.vault.mineUntaken"));
        }
        if (received !== undefined) {
          if (received.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
          if (received.listing?.mine !== true) return yield* fail("vault_mine_shared", t("core-misc.vault.mineShared"));
          if (!sameItem(received, target)) return yield* fail("vault_conflict", t("core-misc.vault.itemChanged"));
        }
        item = yield* checkItemCurrent(target);
      }
      // A sign-in's newer cookies ( 登录态 写回): written as its next version, and granted (not into a vault waiting
      // to be keyed anew: the cookies it holds granted).
      const renewal = r.mode === "browser" && as === lock ? r.renewal?.sealed.find((x) => x.device === who.device) : undefined;
      const priv = unsealed.priv;
      if (renewal !== undefined && priv !== undefined) {
        const renewed = yield* Effect.result(Effect.try({
          try: () => {
            const was = JSON.parse(new TextDecoder().decode(bytes)) as Plain;
            const fields = JSON.parse(new TextDecoder().decode(openSeal(priv, renewal.secret, saveContext(self.ws, r.renewal!.id)))) as Record<string, unknown>;
            if (was.kind !== "browser" || typeof fields.cookies !== "string" || fields.cookies === "") throw new Error("no sign-in's cookies");
            return plainOf({ ...was, fields: { ...was.fields, cookies: fields.cookies } });
          },
          catch: asCoreError,
        }));
        if (renewed._tag === "Success") {
          yield* cap.assertValid();
          const plain = renewed.success;
          const version = item.version + 1;
          const nonce = new Uint8Array(12);
          inner.host.randomBytes(nonce);
          const ct = encryptWith(key, utf8(JSON.stringify(plain)), itemContext(self.ws, v.id, item.id, version, v.epoch), nonce);
          const next = sign({ v: 1 as const, ws: self.ws, vault: v.id, id: item.id, version, epoch: v.epoch, ct, ...(item.listing ? { listing: item.listing } : {}), at: nowS(inner) }, TAG.item, signer);
          const put = yield* Effect.result(self.#putItem(next, v, cap));
          if (put._tag === "Success") {
            bytes = utf8(JSON.stringify(plain));
            item = next;
          }
        }
      }
      yield* cap.assertValid();
      const mode = r.mode === "browse" ? "proxy" : r.mode;
      const sealGrant = (box: string): Effect.Effect<Grant, CoreError> =>
        Effect.gen(function* () {
          yield* checkItemCurrent(item);
          const eph = new Uint8Array(32);
          inner.host.randomBytes(eph);
          const now = nowS(inner);
          return sign(
            { v: 1 as const, ws: self.ws, request: r.id, vault: v.id, item: item.id, mode, hosts: r.hosts ?? item.listing?.hosts ?? [], scope, exp: now + (timeout ? timeout.seconds as number : GRANT_SECS[scope]), ...(timeout ? { timeout: timeout as { kind: "idle" | "fixed"; seconds: number } } : {}), ...(mine ? { mine: true as const } : {}), secret: sealWith(box, bytes, grantContext(self.ws, r.id), eph), at: now },
            TAG.grant,
            signer,
          );
        });
      let grant = yield* sealGrant(r.box);
      // The station restarted since this request was read: it waits on with a new box (told, maybe not heard yet), so
      // it is read again and sealed to that one.
      const sent = yield* Effect.result(self.#stationGuarded(cap, station, "POST", "/vault/grants", grant));
      if (sent._tag === "Failure") {
        if (sent.failure.code !== "vault_refused") return yield* Effect.fail(sent.failure);
        if (requestGone(sent.failure)) cap.commit(() => self.#dropRequest(r.id));
        yield* Effect.ignore(readStation(inner, `${self.ws}/${station}`, { force: true }), { log: "Unhandled", message: "vault station read" });
        yield* cap.assertValid();
        const again = held(inner, self.ws).requests[r.id];
        if (again?.status !== "pending" || !again.box || again.box === r.box) return yield* Effect.fail(sent.failure);
        grant = yield* sealGrant(again.box);
        yield* self.#postDecisionGuarded(cap, station, "/vault/grants", grant, r.id);
      }
      cap.commit(() => self.#settled(r.id, { status: "granted", scope, ...(timeout ? { timeout: timeout as { kind: "idle" | "fixed"; seconds: number } } : {}) }));
      return { request: r.id, scope, exp: grant.exp };
    });
  }

  /// Approve a cross-workspace browse request (`secret_list` other_workspaces): re-verifies every candidate against
  /// strict personal-vault security rules, signs `BrowseAnswer` with `TAG.browse`, and posts to `/vault/browses`.
  #approveBrowse(
    r: Request,
    station: string,
    selected: { workspace: string; vault: string; item: string }[] | undefined,
    startCap: AuthCapability,
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const { signer } = yield* self.#ready();
      // (the lock of each workspace it may browse read from the device first: unread, it names none of their devices)
      for (const [otherWs] of inner.workspaces.owned()) if (otherWs !== self.ws) yield* lockRead(inner, otherWs);
      // (read now, not as shown: the candidates shown may be by the one an earlier run read, `boxShown`)
      const kept = yield* Effect.orElseSucceed(inner.host.storageGet(BOX_PUB), () => null);
      const myBox = kept ? new TextDecoder().decode(kept) : null;
      const wanted = selected !== undefined
        ? selected
        : browseCandidates(inner, self.ws).workspaces.flatMap((w) => w.items.map((it) => ({ workspace: w.id, vault: it.vault, item: it.item })));
      if (wanted.length === 0) return yield* fail("vault_browse_empty", t("core-misc.vault.browseEmpty"));
      const listings: CrossListing[] = [];
      const seen = new Set<string>();
      const sourceWorkspaces = new Set<string>();
      for (const pick of wanted) {
        const key = `${pick.workspace}/${pick.vault}/${pick.item}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (pick.workspace === self.ws) return yield* fail("vault_invalid", t("core-misc.vault.unknown"));
        const otherOwner = inner.workspaces.owner(pick.workspace);
        if (otherOwner === null) return yield* fail("vault_not_owner", t("core-misc.vault.notOwner"));
        const lockA = lockOf(inner, pick.workspace);
        if (lockA instanceof CoreError) return yield* Effect.fail(lockA);
        const selfA = me(lockA, signer.id);
        if (selfA === null || selfA.sub !== otherOwner) return yield* fail("vault_not_signer", t("core-misc.vault.notSigner"));
        const hA = held(inner, pick.workspace);
        const vA = hA.vaults[pick.vault];
        if (!vA || vA.deleted || vA.scope === "workspace" || vA.owner !== otherOwner) {
          return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
        }
        const asA = readAs(inner, pick.workspace, lockA, vA, selfA);
        if (asA === null) {
          return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
        }
        if (myBox === null || myBox === undefined || !vA.keys.some((k) => k.cert.device === selfA.device && k.cert.box === myBox)) {
          return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
        }
        const itemA = items(inner, pick.workspace, vA.id)[pick.item];
        if (!itemA || !itemA.listing || crossItemReadable(inner, pick.workspace, lockA, hA, vA, selfA, myBox, itemA) === null) {
          return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
        }
        sourceWorkspaces.add(pick.workspace);
        listings.push({
          sourceWs: pick.workspace,
          sourceWsName: workspaceName(inner, pick.workspace),
          vault: vA.id,
          vaultName: vA.name,
          ...(vA.lasts ? { vaultLasts: vA.lasts } : {}),
          item: itemA.id,
          listing: itemA.listing,
        });
      }
      if (listings.length === 0 || listings.length > 500) return yield* fail("vault_browse_empty", t("core-misc.vault.browseEmpty"));
      const answer: BrowseAnswer = sign(
        { v: 1 as const, ws: self.ws, request: r.id, items: listings, at: nowS(inner) },
        TAG.browse,
        signer,
      );
      const browseCap = AuthCapability.all(
        startCap.workspace(self.ws, { trackVaultGlobal: true }),
        ...[...sourceWorkspaces].map((srcWs) => startCap.workspace(srcWs)),
        ...listings.map((l) => startCap.vault(l.sourceWs, l.vault)),
      );
      yield* self.#postDecisionGuarded(browseCap, station, "/vault/browses", answer, r.id);
      browseCap.commit(() => self.#settled(r.id, { status: "granted", browse: { workspaces: sourceWorkspaces.size, items: listings.length } }));
      return { request: r.id, workspaces: sourceWorkspaces.size, items: listings.length };
    });
  }

  /// Approve a cross-workspace personal secret use (`r.cross`): dual-lock verified (`lockB` + `lockA`), decrypts
  /// from local SQLite cache under `wsA`, re-seals under `grantContext(wsB, r.id)` to `r.box`, and posts `Grant`
  /// with `sourceWs: wsA`.
  #approveCross(
    r: Request,
    station: string,
    scope: Scope,
    timeout: { kind: "idle" | "fixed"; seconds: number } | undefined,
    startCap: AuthCapability,
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsA = r.cross!.workspace;
      if (wsA === self.ws) return yield* fail("vault_invalid", t("core-misc.vault.unknown"));
      const { signer } = yield* self.#ready();
      // (the source workspace's lock read from the device first, as this one's in `#ready`)
      yield* lockRead(inner, wsA);
      const otherOwner = inner.workspaces.owner(wsA);
      if (otherOwner === null) return yield* fail("vault_not_owner", t("core-misc.vault.notOwner"));
      const lockA = lockOf(inner, wsA);
      if (lockA instanceof CoreError) return yield* Effect.fail(lockA);
      const whoA = me(lockA, signer.id);
      if (whoA === null || whoA.sub !== otherOwner) return yield* fail("vault_not_signer", t("core-misc.vault.notSigner"));
      const hA = held(inner, wsA);
      const vA = hA.vaults[r.vault];
      if (!vA || vA.deleted || vA.scope === "workspace" || vA.owner !== otherOwner) return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
      const asA = readAs(inner, wsA, lockA, vA, whoA);
      if (asA === null) return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
      const itemA = items(inner, wsA, vA.id)[r.item];
      if (!itemA || itemA.deleted || itemA.listing === undefined) {
        return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      }
      let keyVault = vA;
      let itemLock = asA;
      if (itemA.epoch < vA.epoch) {
        const b = hA.before?.[vA.id]?.[String(itemA.epoch)];
        const was = b === undefined ? null : tookAs(inner, wsA, b);
        if (b === undefined || was === null) {
          return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
        }
        keyVault = b;
        itemLock = was;
      } else if (itemA.epoch !== vA.epoch) {
        return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      }
      if (rules.item_ok_js(itemLock, keyVault, null, itemA, true, rulesCrypto) !== null) {
        return yield* fail("vault_untrusted", t("core-misc.vault.untrusted"));
      }
      if (!allows(itemA.listing.lasts ?? vA.lasts, scope)) return yield* fail("vault_scope", t("core-misc.vault.scopeTooLong"));
      const mineA = keyVault.keys.find((k) => k.cert.device === whoA.device);
      if (!mineA) return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
      const crossCap = AuthCapability.all(
        startCap.workspace(self.ws, { trackVaultGlobal: true }),
        startCap.vault(wsA, vA.id),
      );
      yield* crossCap.assertValid();
      const priv = yield* self.#boxKey(t("core-misc.vault.reason.approve", { name: itemA.listing.name }));
      yield* crossCap.assertValid();
      if (boxPublic(priv) !== mineA.cert.box) return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
      const vaultKey = yield* Effect.try({ try: () => openSeal(priv, mineA.wrapped, keyContext(wsA, vA.id, keyVault.epoch)), catch: asCoreError });
      const bytes = yield* Effect.try({ try: () => decrypt(vaultKey, itemA.ct, itemContext(wsA, vA.id, itemA.id, itemA.version, itemA.epoch)), catch: asCoreError });
      const grantTo = (box: string): Grant => {
        const eph = new Uint8Array(32);
        inner.host.randomBytes(eph);
        const now = nowS(inner);
        return sign(
          {
            v: 1 as const, ws: self.ws, request: r.id, vault: vA.id, item: itemA.id, mode: r.mode as Grant["mode"],
            hosts: r.hosts ?? itemA.listing!.hosts ?? [], scope, exp: now + (timeout ? timeout.seconds : GRANT_SECS[scope]),
            ...(timeout ? { timeout } : {}), sourceWs: wsA,
            secret: sealWith(box, bytes, grantContext(self.ws, r.id), eph), at: now,
          },
          TAG.grant,
          signer,
        );
      };
      let grant = grantTo(r.box);
      const sent = yield* Effect.result(self.#stationGuarded(crossCap, station, "POST", "/vault/grants", grant));
      if (sent._tag === "Failure") {
        if (sent.failure.code !== "vault_refused") return yield* Effect.fail(sent.failure);
        if (requestGone(sent.failure)) crossCap.commit(() => self.#dropRequest(r.id));
        yield* Effect.ignore(readStation(inner, `${self.ws}/${station}`, { force: true }), { log: "Unhandled", message: "vault station read" });
        yield* crossCap.assertValid();
        const again = held(inner, self.ws).requests[r.id];
        if (again?.status !== "pending" || !again.box || again.box === r.box) return yield* Effect.fail(sent.failure);
        grant = grantTo(again.box);
        yield* self.#postDecisionGuarded(crossCap, station, "/vault/grants", grant, r.id);
      }
      crossCap.commit(() => self.#settled(r.id, { status: "granted", scope, ...(timeout ? { timeout } : {}) }));
      return { request: r.id, scope, exp: grant.exp };
    });
  }

  /// A secret an agent asked to keep, approved. The plain library's is written by the station that asked (with what the
  /// person typed in, where it was theirs to). A vault's is opened with this device's box key (that station sealed it to
  /// the person's devices set up), or is what they typed in, written under the request's item id into one of their
  /// vaults this device holds a key to (the one asked for first, their own next; a new one only when they have none of
  /// their own: one this device has no key to yet, refused), its copy brought to that station, which is then told where
  /// it went, with the grant that lets the asking chat use it. Either way the chat that asked may use it at once.
  #keepSaved(
    r: Request,
    station: string,
    typed: unknown,
    targetVault: string | undefined,
    startCap: AuthCapability,
  ): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = startCap.workspace(self.ws, { trackVaultGlobal: true });
      const s = r.save!;
      const given = s.typed ? typedFields(s, typed) : null;
      if (given === undefined) return yield* fail("vault_typed_empty", t("core-misc.vault.typedEmpty"));
      if (given instanceof CoreError) return yield* Effect.fail(given);
      if (r.vault === PLAIN) {
        if (!plainMode(self.#inner, self.ws)) return yield* fail("vault_locked", t("core-misc.vault.plainLocked"));
        yield* self.#postDecisionGuarded(wsCap, station, "/vault/plain/saves", { request: r.id, ...(given ? { fields: given } : {}) }, r.id);
        wsCap.commit(() => self.#settled(r.id, { status: "granted" }));
        return { request: r.id, item: r.item };
      }
      const { lock: lock0, signer, self: who } = yield* self.#ready();
      if (targetVault === undefined || targetVault === "") {
        const h0 = held(inner, self.ws);
        const hasReq = r.vault !== "" && r.vault !== PLAIN && h0.vaults[r.vault] !== undefined;
        const hasOwnPersonal = Object.values(h0.vaults).some((v) => !v.deleted && v.scope !== "workspace" && v.owner === who.sub);
        if (station !== "" && ((r.vault !== "" && r.vault !== PLAIN && !hasReq) || !hasOwnPersonal)) {
          yield* Effect.ignore(readStation(inner, `${self.ws}/${station}`), { log: "Unhandled", message: "vault station read" });
        }
      }
      const lockNow = lockOf(inner, self.ws);
      const lock = lockNow instanceof CoreError ? lock0 : lockNow;
      // The box key it is kept with: the one the station sealed it to here, or (typed in) this device's the lock vouches.
      const sealed = (r.sealed ?? []).find((x) => x.device === who.device);
      const box = given ? certs(inner, self.ws, lock).find((c) => c.device === who.device && c.sub === who.sub)?.box : sealed?.box;
      if (box === undefined) return yield* (given ? fail("vault_not_set_up", t("core-misc.vault.notSetUp")) : fail("vault_no_key", t("core-misc.vault.notSealedHere")));
      const keyedHere = (v: Vault) => !v.deleted && trusted(lock, v) && v.members.includes(who.sub) && v.keys.some((k) => k.cert.device === who.device && k.cert.box === box);
      // (a secret is written into no vault waiting to be keyed anew: one this device owns and holds a key to is keyed
      // anew first with the box key read below; any other is refused saying the station it waits for, never making a
      // second personal vault)
      const waitsHere = (v: Vault) => !v.deleted && v.members.includes(who.sub) && waitingAs(inner, self.ws, lock, v) !== null;
      const waitingKeyedHere = (v: Vault) => v.scope !== "workspace" && v.owner === who.sub && waitsHere(v) && v.keys.some((k) => k.cert.device === who.device && k.cert.box === box);
      const h = held(inner, self.ws);
      let chosen: Vault | undefined;
      let rekeyCandidate: Vault | undefined;
      if (targetVault !== undefined && targetVault !== "") {
        const explicit = h.vaults[targetVault];
        if (explicit === undefined || explicit.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
        if (waitsHere(explicit)) {
          if (canManage(lock, explicit, who.sub) && explicit.keys.some((k) => k.cert.device === who.device && k.cert.box === box)) {
            rekeyCandidate = explicit;
          } else {
            return yield* Effect.fail(waitingError(inner, self.ws, explicit));
          }
        } else if (!keyedHere(explicit)) {
          return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
        } else {
          chosen = explicit;
        }
      } else {
        const reqPersonal = r.vault !== "" && r.vault !== PLAIN && h.vaults[r.vault] !== undefined && !h.vaults[r.vault]!.deleted && h.vaults[r.vault]!.scope !== "workspace" ? h.vaults[r.vault] : undefined;
        const theirs = Object.values(h.vaults).filter(keyedHere).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
        chosen = (reqPersonal && keyedHere(reqPersonal) ? reqPersonal : undefined) ?? theirs.find((x) => x.scope !== "workspace" && x.owner === who.sub);
        if (!chosen) {
          rekeyCandidate = (reqPersonal && waitingKeyedHere(reqPersonal) ? reqPersonal : undefined) ?? Object.values(h.vaults).find(waitingKeyedHere);
        }
        if (!chosen && !rekeyCandidate) {
          if (reqPersonal !== undefined && waitsHere(reqPersonal)) return yield* Effect.fail(waitingError(inner, self.ws, reqPersonal));
          const ownWaiting = Object.values(h.vaults).find((v) => v.scope !== "workspace" && v.owner === who.sub && waitsHere(v));
          if (ownWaiting !== undefined) return yield* Effect.fail(waitingError(inner, self.ws, ownWaiting));
          // Their own personal vault this device has no key to yet: given it by a device that has (not a second one made here).
          if (Object.values(h.vaults).some((v) => !v.deleted && v.scope !== "workspace" && (trusted(lock, v) || waitingAs(inner, self.ws, lock, v) !== null) && v.owner === who.sub)) {
            return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
          }
          // Station named a non-deleted personal vault that could not be verified or keyed here: never split a second one.
          if (r.vault !== "" && r.vault !== PLAIN && !h.vaults[r.vault]?.deleted) {
            return yield* fail("vault_no_key", t("core-misc.vault.noKey"));
          }
        }
      }
      const rekeyCap = rekeyCandidate ? startCap.vault(self.ws, rekeyCandidate.id) : null;
      const chosenCap = chosen ? startCap.vault(self.ws, chosen.id) : null;
      const preSaveCap = AuthCapability.all(
        wsCap,
        ...(rekeyCap ? [rekeyCap] : []),
        ...(chosenCap ? [chosenCap] : []),
      );
      yield* preSaveCap.assertValid();
      const priv = yield* self.#boxKey(t("core-misc.vault.reason.save", { name: s.name }));
      yield* preSaveCap.assertValid();
      if (boxPublic(priv) !== box) return yield* fail("vault_no_key", t(given ? "core-misc.vault.noKey" : "core-misc.vault.notSealedHere"));
      const body = yield* Effect.try({
        try: () => {
          const fields = given ?? JSON.parse(new TextDecoder().decode(openSeal(priv, sealed!.secret, saveContext(self.ws, r.id))));
          return {
            plain: plainOf({ kind: s.kind, name: s.name, fields, domains: [], notes: s.about ?? "" }),
            listing: listingOf({ name: s.name, kind: s.kind, modes: s.modes, hosts: s.hosts, ...(s.env ? { env: s.env } : {}), ...(s.about ? { about: s.about } : {}) }),
          };
        },
        catch: asCoreError,
      });
      let v = chosen;
      if (!v && rekeyCandidate !== undefined) {
        const mine = rekeyCandidate.keys.find((k) => k.cert.device === who.device && k.cert.box === box)!;
        const oldKey = yield* Effect.try({ try: () => openSeal(priv, mine.wrapped, keyContext(self.ws, rekeyCandidate.id, rekeyCandidate.epoch)), catch: asCoreError });
        if (!self.#keep(rekeyCandidate, oldKey, rekeyCap!)) {
          return yield* fail("auth_stale", t("core-misc.auth.stale"));
        }
        yield* Effect.timeoutOption(Effect.ignore(self.#rekey(rekeyCandidate.id, rekeyCandidate.seq, rekeyCap!), { log: "Unhandled", message: "vault keyed anew before save" }), REKEY_WAIT_MS); // timer: a deadline
        v = yield* self.#vault(lock, rekeyCandidate.id);
      }
      if (!v) {
        const made = (yield* self.create(t("core-misc.vault.personal"), null, undefined, wsCap)) as { id: string };
        v = held(inner, self.ws).vaults[made.id];
        if (!v) return yield* fail("vault_unknown", t("core-misc.vault.unknown"));
      }
      const vault = v;
      // Its key: kept unsealed a while, else opened with the box key just read (the person is asked once).
      const kept = keptKey(inner, self.ws, vault);
      const wrapped = vault.keys.find((k) => k.cert.device === who.device)!.wrapped;
      const key = kept !== null ? kept : yield* Effect.try({ try: () => openSeal(priv, wrapped, keyContext(self.ws, vault.id, vault.epoch)), catch: asCoreError });
      const saveCap = chosenCap && vault.id === chosenCap.vaultId ? chosenCap : startCap.vault(self.ws, vault.id);
      if (!self.#keep(vault, key, saveCap)) {
        return yield* fail("auth_stale", t("core-misc.auth.stale"));
      }
      inner.runner.fork(Effect.ignore(self.#give(vault.id, vault.epoch, key, null, saveCap), { log: "Unhandled", message: "vault key given" }));
      // Written once: an approval tried again after the station was not told finds it there.
      const had = items(inner, self.ws, vault.id)[r.item];
      if (had?.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      if (had === undefined) {
        yield* saveCap.assertValid();
        const nonce = new Uint8Array(12);
        inner.host.randomBytes(nonce);
        const ct = encryptWith(key, utf8(JSON.stringify(body.plain)), itemContext(self.ws, vault.id, r.item, 0, vault.epoch), nonce);
        const next = sign({ v: 1 as const, ws: self.ws, vault: vault.id, id: r.item, version: 0, epoch: vault.epoch, ct, ...(body.listing ? { listing: body.listing } : {}), at: nowS(inner) }, TAG.item, signer);
        yield* self.#putItem(next, vault, saveCap);
      }
      yield* saveCap.assertValid();
      // Keeping it lets the chat that asked use it, for as long as the vault's items are given: its grant sealed to the
      // request's box (a station from before boxes none: no grant then).
      const scope: Scope = allows(body.listing?.lasts ?? vault.lasts, "hour") ? "hour" : "once";
      const now = nowS(inner);
      const eph = new Uint8Array(32);
      inner.host.randomBytes(eph);
      const saveMode = r.mode === "browse" ? "proxy" : r.mode;
      const grant: Grant | null = r.box
        ? sign(
            { v: 1 as const, ws: self.ws, request: r.id, vault: vault.id, item: r.item, mode: saveMode, hosts: saveMode === "proxy" || saveMode === "browser" ? (r.hosts ?? s.hosts) : [], scope, exp: now + GRANT_SECS[scope], ...(scope === "hour" ? { timeout: { kind: "idle" as const, seconds: 3600 } } : {}), secret: sealWith(r.box, utf8(JSON.stringify(body.plain)), grantContext(self.ws, r.id), eph), at: now },
            TAG.grant,
            signer,
          )
        : null;
      // The station that asked holds its copy before it is told.
      yield* spread(inner, `${self.ws}/${station}`, { cap: saveCap, vaultId: vault.id });
      yield* self.#postDecisionGuarded(saveCap, station, "/vault/saves", { request: r.id, vault: vault.id, ...(grant ? { grant } : {}) }, r.id);
      saveCap.commit(() => self.#settled(r.id, { status: "granted", ...(grant ? { scope } : {}) }));
      return { request: r.id, vault: vault.id, item: r.item, ...(grant ? { scope } : {}) };
    });
  }

  /// An agent's request to rename an item or change its about, approved: the plain library's written by its station; a
  /// vault's item opened here and written as its next version saying so (its listing too, what agents read), its copy
  /// brought to the station that asked, which is then told. It grants nothing.
  #describe(r: Request, station: string, startCap: AuthCapability): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const d = r.describe!;
      if (typeof d.name !== "string" || d.name.trim() === "" || typeof d.about !== "string") return yield* Effect.fail(CoreError.invalid("describe: {name, about}"));
      const wsCap = startCap.workspace(self.ws, { trackVaultGlobal: true });
      if (r.vault === PLAIN) {
        if (!plainMode(inner, self.ws)) return yield* fail("vault_locked", t("core-misc.vault.plainLocked"));
        yield* self.#postDecisionGuarded(wsCap, station, "/vault/plain/described", { request: r.id }, r.id);
        wsCap.commit(() => self.#settled(r.id, { status: "granted" }));
        return { request: r.id, item: r.item };
      }
      const cap = startCap.vault(self.ws, r.vault);
      yield* cap.assertValid();
      const opened = (yield* self.open(r.item, r.vault)) as { vault: string; plain: Plain };
      yield* self.#assertCapTarget(cap, opened.vault);
      const item = items(inner, self.ws, opened.vault)[r.item];
      if (!item || item.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      const { about: _, ...listing } = item.listing ?? { name: d.name, kind: opened.plain.kind, modes: [], hosts: [] };
      // (one agents may not ask for keeps no listing: its name and notes alone change)
      yield* self.putItem(opened.vault, r.item, { ...opened.plain, name: d.name, notes: d.about }, item.listing ? { ...listing, name: d.name, ...(d.about ? { about: d.about } : {}) } : null, cap);
      // The station that asked holds its copy before it is told.
      yield* spread(inner, `${self.ws}/${station}`, { cap, vaultId: opened.vault });
      yield* self.#postDecisionGuarded(cap, station, "/vault/described", { request: r.id }, r.id);
      cap.commit(() => self.#settled(r.id, { status: "granted" }));
      return { request: r.id, item: r.item };
    });
  }

  /// An agent's request to delete an item, approved: the plain library's deleted by its station; a vault's item deleted
  /// here (its deleted version signed by this device), its copy brought to the station that asked, which is then told.
  /// It grants nothing.
  #remove(r: Request, station: string, startCap: AuthCapability): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = startCap.workspace(self.ws, { trackVaultGlobal: true });
      if (r.vault === PLAIN) {
        if (!plainMode(inner, self.ws)) return yield* fail("vault_locked", t("core-misc.vault.plainLocked"));
        yield* self.#postDecisionGuarded(wsCap, station, "/vault/plain/removed", { request: r.id }, r.id);
        wsCap.commit(() => self.#settled(r.id, { status: "granted" }));
        return { request: r.id, item: r.item };
      }
      const cap = startCap.vault(self.ws, r.vault);
      yield* cap.assertValid();
      const item = items(inner, self.ws, r.vault)[r.item];
      // (gone already, by another device or from its page: what is left is to say so)
      if (item && !item.deleted) {
        yield* self.deleteItem(r.vault, r.item, cap);
      }
      // The station that asked holds its copy before it is told.
      yield* spread(inner, `${self.ws}/${station}`, { cap, vaultId: r.vault });
      yield* self.#postDecisionGuarded(cap, station, "/vault/removed", { request: r.id }, r.id);
      cap.commit(() => self.#settled(r.id, { status: "granted" }));
      return { request: r.id, item: r.item };
    });
  }

  deny(id: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const asked = yield* self.#request(id);
      if (asked.r.vault === PLAIN) {
        if (!plainMode(self.#inner, self.ws)) return yield* fail("vault_locked", t("core-misc.vault.plainLocked"));
        const { r, station } = asked;
        yield* self.#postDecision(station, "/vault/plain/denials", { request: r.id }, r.id);
        self.#settled(r.id, { status: "denied" });
        return { request: r.id };
      }
      // Without security mode, any signed-in app device of the owner/member may refuse a pending request using its
      // app signer (even before this device joins their personal lock), so locked-out devices never hit a dead end
      // when dismissing cards; security mode stays strictly gated on `#ready()`.
      yield* lockRead(self.#inner, self.ws);
      const signer = !safeMode(self.#inner, self.ws) && able(self.#inner) && self.#inner.workspaces.owner(self.ws) !== null
        ? yield* Signer.make(self.#inner.host)
        : (yield* self.#ready()).signer;
      const { r, station } = yield* self.#request(id);
      const deny: Deny = sign({ v: 1 as const, ws: self.ws, request: r.id, at: nowS(self.#inner) }, TAG.deny, signer);
      yield* self.#postDecision(station, "/vault/denials", deny, r.id);
      self.#settled(r.id, { status: "denied" });
      return { request: r.id };
    });
  }

  // ── the plain library ( 不加锁的库) ──

  /// An item of the plain library written on its station (a new one on the station keeping the library), the version
  /// after the one held.
  putPlain(id: string | null, plain: unknown, listing: unknown): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const body = yield* Effect.try({ try: () => ({ plain: plainOf(plain), listing: listingOf(listing) }), catch: asCoreError });
      if (!plainMode(inner, self.ws)) return yield* fail("vault_locked", t("core-misc.vault.plainLocked"));
      const h = held(inner, self.ws);
      const prev = id ? h.plain[id] : undefined;
      if (id && (!prev || prev.deleted)) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      const station = prev?.station ?? vaultsView(inner, self.ws).vaults[0]?.station;
      if (!station) return yield* fail("vault_no_station", t("core-misc.vault.noPlainStation"));
      const next = {
        id: id ?? `i_${ulid(inner.host)}`, version: prev ? prev.version + 1 : 0, kind: body.plain.kind, name: body.plain.name, fields: body.plain.fields, notes: body.plain.notes,
        ...(body.listing ? { listing: body.listing } : {}), at: nowS(inner),
      };
      return yield* self.#putPlainRow(station, next);
    });
  }

  deletePlain(id: string, cap?: AuthScopeCapability): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (cap) yield* cap.assertValid();
      const prev = held(self.#inner, self.ws).plain[id];
      if (!prev || prev.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      return yield* self.#putPlainRow(prev.station, { id, version: prev.version + 1, kind: prev.kind, name: "", fields: {}, notes: "", at: nowS(self.#inner), deleted: true }, cap);
    });
  }

  /// A plain item's version taken by its station, held here as it said it; not the next (written elsewhere meanwhile):
  /// the library read again before it fails.
  #putPlainRow(station: string, next: J, cap?: AuthScopeCapability): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const req = cap
        ? self.#stationGuarded(cap, station, "PUT", "/vault/plain", next)
        : self.#station(station, "PUT", "/vault/plain", next);
      const said = yield* Effect.tapError(req, (e) =>
        e.code === "vault_conflict" ? Effect.ignore(readStation(self.#inner, `${self.ws}/${station}`, { force: true }), { log: "Unhandled", message: "vault station read" }) : Effect.void,
      );
      const item = (get(said, "item") as PlainRow | undefined) ?? (({ fields: _, ...rest }) => rest)(next);
      if (cap) {
        cap.commit(() => change(self.#inner, self.ws, (h) => void (h.plain[item.id] = { ...item, station })));
      } else {
        change(self.#inner, self.ws, (h) => void (h.plain[item.id] = { ...item, station }));
      }
      return { id: item.id, version: item.version };
    });
  }

  /// What a plain item holds, as its station keeps it (nobody asked: nothing is sealed).
  openPlain(id: string, declaredVault?: string, cap?: AuthScopeCapability): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      if (declaredVault !== undefined && declaredVault !== PLAIN) {
        return yield* fail("auth_stale", t("core-misc.auth.stale"));
      }
      const wsCap = cap ?? self.#wsCap(true);
      yield* wsCap.assertValid();
      const row = held(inner, self.ws).plain[id];
      if (!row || row.deleted) return yield* fail("vault_unknown", t("core-misc.vault.unknownItem"));
      const i = get(yield* self.#stationGuarded(wsCap, row.station, "GET", `/vault/plain/item?id=${encodeURIComponent(id)}`, null), "item") as J;
      yield* wsCap.assertValid();
      const fields: Record<string, string> = {};
      for (const [k, x] of Object.entries(isObject(i?.fields) ? (i.fields as Record<string, unknown>) : {})) if (typeof x === "string") fields[k] = x;
      return { vault: PLAIN, id, version: Number(get(i, "version") ?? row.version), plain: { kind: get(i, "kind") ?? row.kind, name: get(i, "name") ?? row.name, fields, domains: [], notes: str(get(i, "notes")) ?? "" } };
    });
  }

  /// The person's own vaults' items opened (their plaintext and listing), for security mode turned off.
  unsealOwn(reason?: string, asked?: () => void, entryCap?: WorkspaceCapability): Effect.Effect<{ plain: Plain; listing: Listing | null }[], CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = entryCap ?? self.#wsCap(true);
      yield* wsCap.assertValid();
      if (!able(inner) || lockOf(inner, self.ws) instanceof CoreError) return [];
      const ready = yield* Effect.result(self.#ready());
      yield* wsCap.assertValid();
      if (ready._tag === "Failure") return [];
      const { lock, self: who } = ready.success;
      const out: { plain: Plain; listing: Listing | null }[] = [];
      for (const v of Object.values(held(inner, self.ws).vaults)) {
        // (read: one waiting to be keyed anew too, its items checked against the lock that took it; personal vaults only)
        const as = readAs(inner, self.ws, lock, v, who);
        if (as === null || v.scope === "workspace" || v.owner !== who.sub || !v.keys.some((k) => k.cert.device === who.device)) continue;
        const cap = wsCap.narrowVault(v.id);
        yield* cap.assertValid();
        const why = reason ?? t("core-misc.vault.reason.unlock", { name: v.name });
        // (those left under an earlier key carried on first: none of them is lost as the lock goes)
        if (underEarlier(inner, self.ws, v).length > 0) {
          yield* cap.assertValid();
          yield* self.carryOn(v.id, why, undefined, { asked: () => asked?.() }, cap);
        }
        const all = Object.values(items(inner, self.ws, v.id)).filter((i) => !i.deleted && i.epoch === v.epoch);
        if (all.length === 0) continue;
        yield* cap.assertValid();
        const key = yield* self.#key(v, who, false, why, true, () => asked?.(), cap);
        yield* cap.assertValid();
        for (const item of all) {
          const bytes = yield* Effect.result(self.#plain(as, v, item, key));
          if (bytes._tag === "Success") out.push({ plain: plainOf(JSON.parse(new TextDecoder().decode(bytes.success))), listing: item.listing ?? null });
        }
      }
      return out;
    });
  }

  /// Security mode on: each item left in the plain library written into the person's own vault (encrypted, its listing
  /// kept), then deleted where it was; one the vault holds already (written back when security mode was off, and on
  /// again) only deleted. One that fails stays, said in the count.
  migrate(cap?: WorkspaceCapability): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const inner = self.#inner;
      const wsCap = cap ?? self.#wsCap(true);
      const { lock, self: who } = yield* self.#ready();
      yield* wsCap.assertValid();
      // (one this device holds a key to first; personal vaults only, never migrate plain secrets into a shared workspace vault)
      const owns = Object.values(held(inner, self.ws).vaults).filter((v) => !v.deleted && v.scope !== "workspace" && trusted(lock, v) && v.owner === who.sub);
      const own = owns.find((v) => v.keys.some((k) => k.cert.device === who.device)) ?? owns[0];
      // (their own waiting to be keyed anew: nothing moved into it till it is)
      const waiting = own ? undefined : Object.values(held(inner, self.ws).vaults).find((v) => v.scope !== "workspace" && v.owner === who.sub && waitingAs(inner, self.ws, lock, v) !== null);
      if (waiting !== undefined) return yield* Effect.fail(waitingError(inner, self.ws, waiting));
      if (!own) return yield* fail("vault_not_set_up", t("core-misc.vault.notSetUp"));
      const ownCap = wsCap.narrowVault(own.id);
      yield* ownCap.assertValid();
      const same = (p: Plain) => JSON.stringify([p.kind, p.name, p.fields]);
      const had = new Set((yield* self.unsealOwn(undefined, undefined, wsCap)).map((s) => same(s.plain)));
      yield* ownCap.assertValid();
      let moved = 0;
      let left = 0;
      // (the stations found to keep no copy of the vault: their other items left as they are, not opened or brought again)
      const unkept = new Set<string>();
      for (const row of Object.values(held(inner, self.ws).plain)) {
        if (row.deleted) continue;
        if (unkept.has(row.station)) {
          left++;
          continue;
        }
        const done = yield* Effect.result(Effect.gen(function* () {
          yield* ownCap.assertValid();
          const opened = (yield* self.openPlain(row.id, PLAIN, ownCap)) as { plain: Plain };
          yield* ownCap.assertValid();
          const sig = same(plainOf(opened.plain));
          if (!had.has(sig)) {
            yield* self.putItem(own.id, null, opened.plain, row.listing ?? null, ownCap);
            // (two of the same in the library: one item in the vault)
            had.add(sig);
          }
          // Deleted where it was only once that station holds the vault's copy whole: a station that keeps no vault (one
          // from before, `vault_needs_lock`) or did not take it now is left with what it had, its agents listing it
          // still. Deleted at once, the item was on this device alone and agents on every station listed none (FB-70).
          yield* spread(inner, `${self.ws}/${row.station}`, { cap: ownCap, vaultId: own.id });
          yield* ownCap.assertValid();
          if (lacks(held(inner, self.ws), (id) => items(inner, self.ws, id), row.station).some((w) => w.id === own.id)) {
            unkept.add(row.station);
            return yield* fail("vault_no_station", t("core-misc.vault.noPlainStation"));
          }
          yield* self.deletePlain(row.id, ownCap);
        }));
        if (done._tag === "Success") moved++;
        else if (done.failure.code === "auth_stale") return yield* Effect.fail(done.failure);
        else left++;
      }
      // (left on a station that keeps no vault: said, so the person updates it rather than being told it was moved)
      if (unkept.size > 0) return yield* fail("vault_no_station", t("core-misc.vault.noPlainStation"));
      return { moved, left };
    });
  }

  /// Post a request decision to its station. When the station refuses because the request is already settled or gone,
  /// drop it locally and resync from that station so no stale pending card remains.
  #postDecision(station: string, path: string, body: unknown, requestId: string, cap?: AuthScopeCapability): Effect.Effect<unknown, CoreError> {
    const self = this;
    const guard = cap ? () => cap.isValid() : undefined;
    return Effect.tapError(self.#station(station, "POST", path, body, guard), (e) => {
      if (e.code !== "vault_refused") return Effect.void;
      if (requestGone(e)) {
        if (cap) cap.commit(() => self.#dropRequest(requestId));
        else self.#dropRequest(requestId);
      }
      return Effect.ignore(readStation(self.#inner, `${self.ws}/${station}`, { force: true }), { log: "Unhandled", message: "vault station read" });
    });
  }

  #dropRequest(id: string): void {
    markSettled(this.#inner, id);
    change(this.#inner, this.ws, (h) => {
      delete h.requests[id];
      delete h.asked[id];
    });
  }

  /// A request answered here (how: `outcome`): no longer waiting (the station says so too, as it tells it), with how it
  /// went shown on its card in the chat at once.
  #settled(id: string, outcome: VaultOutcome): void {
    this.#inner.views?.local.vaultDecided(id, outcome);
    this.#dropRequest(id);
  }

  /// Unseal a pending `secret_save` request inside core so a client-side password manager plugin (e.g. Bitwarden) can
  /// encrypt and store it without plaintext ever crossing the UI boundary.
  unsealSaveRequest(id: string, typed?: unknown): Effect.Effect<SecretForExternalSave, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const startCap = self.#authCap();
      const wsCap = startCap.workspace(self.ws, { trackVaultGlobal: true, trackWsVault: true });
      const { r } = yield* self.#request(id);
      yield* wsCap.assertValid();
      if (!r.save || r.save.oauth) return yield* Effect.fail(CoreError.invalid("not a save request"));
      const s = r.save;
      if (s.kind !== "token" && s.kind !== "login" && s.kind !== "ssh_key") {
        return yield* fail("password_unsupported_kind", t("core-views.passwords.saveUnsupportedKind"));
      }
      if (s.typed) {
        const given = typedFields(s, typed);
        if (given === undefined) return yield* fail("vault_typed_empty", t("core-misc.vault.typedEmpty"));
        if (given instanceof CoreError) return yield* Effect.fail(given);
        return { kind: s.kind, name: s.name, fields: given, domains: s.hosts ?? [], notes: s.about ?? "", authCap: wsCap };
      }
      if (r.vault === PLAIN) return yield* fail("vault_no_key", t("core-misc.vault.notSealedHere"));
      const { self: who } = yield* self.#ready();
      const sealed = (r.sealed ?? []).find((x) => x.device === who.device);
      if (sealed === undefined) return yield* fail("vault_no_key", t("core-misc.vault.notSealedHere"));
      yield* wsCap.assertValid();
      const priv = yield* self.#boxKey(t("core-misc.vault.reason.save", { name: s.name }));
      yield* wsCap.assertValid();
      if (boxPublic(priv) !== sealed.box) return yield* fail("vault_no_key", t("core-misc.vault.notSealedHere"));
      const raw = yield* Effect.try({
        try: () => JSON.parse(new TextDecoder().decode(openSeal(priv, sealed.secret, saveContext(self.ws, r.id)))) as unknown,
        catch: asCoreError,
      });
      const fields: Record<string, string> = {};
      if (isObject(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") fields[k] = v;
        }
      }
      if (s.kind === "ssh_key" && !fields.public_key && s.public_key) {
        fields.public_key = s.public_key;
      }
      return { kind: s.kind, name: s.name, fields, domains: s.hosts ?? [], notes: s.about ?? "", authCap: wsCap };
    });
  }
}

export type SecretForExternalSave = {
  readonly kind: Plain["kind"];
  readonly name: string;
  readonly fields: Record<string, string>;
  readonly domains: readonly string[];
  readonly notes: string;
  /// Built-in vault authorization capability anchored before reading the source; re-checked before every external write.
  readonly authCap: AuthScopeCapability;
};

/// Open an existing built-in vault item (encrypted or plain) or unseal a pending `secret_save` request inside core for
/// a client-side password manager plugin (e.g. Bitwarden). Plaintext stays inside core and never crosses the UI.
export function openForExternalSave(
  inner: Inner,
  ws: string,
  source:
    | { readonly item: string; readonly vault?: string }
    | { readonly request: string; readonly typed?: unknown },
  ctx: SpanContext | null,
): Effect.Effect<SecretForExternalSave, CoreError> {
  return Effect.gen(function* () {
    const v = new Vaults(inner, ws, ctx);
    if ("request" in source) {
      return yield* v.unsealSaveRequest(source.request, source.typed);
    }
    const startCap = inner.store.authGen.capture();
    const wsCap = startCap.workspace(ws, { trackVaultGlobal: true, trackWsVault: true });
    const h = held(inner, ws);
    const plainRow = h.plain[source.item];
    if (plainRow && (source.vault === undefined || source.vault === PLAIN)) {
      const opened = (yield* v.openPlain(source.item, source.vault)) as { plain: Plain };
      yield* wsCap.assertValid();
      const p = opened.plain;
      return {
        kind: p.kind,
        name: p.name,
        fields: p.fields,
        domains: p.domains.length > 0 ? p.domains : (plainRow.listing?.hosts ?? []),
        notes: p.notes !== "" ? p.notes : (plainRow.listing?.about ?? ""),
        authCap: wsCap,
      };
    }
    const opened = (yield* v.open(source.item, source.vault)) as { vault: string; plain: Plain };
    const authCap = AuthCapability.all(wsCap, startCap.vault(ws, opened.vault));
    yield* authCap.assertValid();
    const p = opened.plain;
    const listing = items(inner, ws, opened.vault)[source.item]?.listing;
    return {
      kind: p.kind,
      name: p.name,
      fields: p.fields,
      domains: p.domains.length > 0 ? p.domains : (listing?.hosts ?? []),
      notes: p.notes !== "" ? p.notes : (listing?.about ?? ""),
      authCap,
    };
  });
}
