// The lock a workspace's vault goes by where the workspace is not in security mode: its members' own locks (the
// person logs this station keeps, mesh/person-chains.ts), each a person's devices, as one `LockState` with no chain of
// its own (`genesis` ""), whoever is known to be a member here named in it (mesh/seen-devices.ts). A vault is always
// encrypted and kept by its person's own devices (the user's word: 「一律走个人加密密钥库」), security mode on or not:
// with it on, the workspace's lock in force is the vault's (Cloud `vaultLock`), never this.
//
// Who is let in by it is only a person's own devices, each proving its key for this workspace (cloud/lock.ts `admit`);
// nobody signs a member or a role into it. Where a person keeps more than one log here (begun anew, or one brought by
// someone holding their credential), the log their vaults are already signed by is theirs, then the one their box
// certificate checks against, then the newest: so a log brought later takes neither their vaults nor the secrets kept
// for them.
import { type Device, type ExtraDevice, type LockState, type Member, type PersonSucceed, personFold, recoveryWsTag } from "../../../shared/lock.ts";
import type { BoxCert, Vault } from "../vault/crypto.ts";

/// What the vault keeps of a workspace that this lock is made of: its vaults (whose owners and members it names, and
/// whose signatures say which of a person's logs is theirs) and its box certificates; `version` moves on as either is
/// written (vault/store.ts); `certOk` the vault's check of a box certificate against a lock (vault/crypto.ts, given:
/// the platform imports none of the parts but their types).
export type VaultsHeld = { version(): number; vaults(ws: string): Vault[]; boxes(ws: string): BoxCert[]; certOk(lock: LockState, cert: BoxCert): boolean };

/// What the lock is made of besides the vault: the person logs kept and the members known.
export type PersonalSources = {
  chains: { version(): number; every(): [string, unknown[]][]; heardIn?(ws: string): [string, unknown[]][] };
  members: { version(): number; members(ws: string): ReadonlyMap<string, string>; roles?(ws: string): ReadonlyMap<string, string> };
};

type Made = { key: string; state: LockState };
const made = new WeakMap<object, Map<string, Made>>();

/// Workspace `ws`'s vault lock made of its members' own locks, the same object while nothing it is made of changed
/// (GET /vault/requests reads whether it changed while it waited by that). `owner`: what the cache is kept by.
export function personalVaultLock(owner: object, ws: string, from: PersonalSources, held?: VaultsHeld): LockState {
  let of = made.get(owner);
  if (of === undefined) made.set(owner, (of = new Map()));
  const key = `${from.chains.version()}/${from.members.version()}/${held?.version() ?? "-"}`;
  const had = of.get(ws);
  if (had !== undefined && had.key === key) return had.state;
  const state = makeLock(ws, from, held);
  of.set(ws, { key, state });
  return state;
}

/// A person's devices as their log folds them, those of an app only (a web page keeps no vault).
type Folded = {
  genesis: string;
  head: string;
  retired: boolean;
  successor: string | null;
  retiredAt: number;
  nonRemovalAt: number;
  genesisAt: number;
  chain: unknown[];
  devices: { id: string; label: string; sign_key?: string; sign_keys: string[] }[];
  activeLogKeys: Set<string>;
  removedLogKeys: Set<string>;
  signedLogKeys: Set<string>;
  recoveryPubs: Record<string, string>;
  recoverySucceeds: Record<string, PersonSucceed[]>;
};

function fold(genesis: string, chain: unknown[], sub: string): Folded | null {
  try {
    const p = personFold(chain, sub) as unknown as {
      head: string;
      retired?: boolean;
      successor?: string;
      devices: { key: string; id: string; label: string; sign_key?: string; sign_keys?: string[] }[];
      recovery_pubs?: Record<string, string>;
      recovery_succeeds?: Record<string, PersonSucceed[]>;
    };
    const first = chain[0] as { at?: unknown } | undefined;
    const genesisAt = typeof first?.at === "number" ? first.at : 0;
    // Track the newest non-`device.remove`/`chain.retire` entry timestamp so a late revocation pushed onto an older
    // root cannot outrank a newer replacement root in the no-vault/no-box fallback.
    let nonRemovalAt = genesisAt;
    let retiredAt = 0;
    const signedLogKeys = new Set<string>();
    const rawRemovedKeys = new Set<string>();
    for (const raw of chain) {
      const e = raw as { kind?: unknown; at?: unknown; body?: { key?: unknown }; sig?: { key?: unknown } } | undefined;
      if (e?.kind === "device.remove") {
        if (typeof e?.body?.key === "string" && e.body.key !== "") rawRemovedKeys.add(e.body.key);
      } else if (e?.kind === "chain.retire") {
        if (typeof e?.at === "number") retiredAt = e.at;
      } else if (typeof e?.at === "number" && e.at > nonRemovalAt) {
        nonRemovalAt = e.at;
      }
      if (typeof e?.sig?.key === "string" && e.sig.key !== "") signedLogKeys.add(e.sig.key);
    }
    const activeLogKeys = new Set<string>();
    for (const d of p.devices) {
      if (typeof d.key === "string" && d.key !== "") activeLogKeys.add(d.key);
    }
    const removedLogKeys = new Set<string>();
    for (const k of rawRemovedKeys) {
      if (!activeLogKeys.has(k)) removedLogKeys.add(k);
    }
    return {
      genesis, head: p.head, retired: p.retired === true,
      successor: typeof p.successor === "string" && p.successor !== "" ? p.successor : null,
      retiredAt, nonRemovalAt, genesisAt, chain,
      devices: p.devices.map((d) => ({ id: d.id, label: d.label, ...(typeof d.sign_key === "string" ? { sign_key: d.sign_key } : {}), sign_keys: Array.isArray(d.sign_keys) ? d.sign_keys : [] })),
      activeLogKeys,
      removedLogKeys,
      signedLogKeys,
      recoveryPubs: p.recovery_pubs ?? {},
      recoverySucceeds: p.recovery_succeeds ?? {},
    };
  } catch {
    return null;
  }
}

const subOf = (chain: unknown[]): string | null => {
  const ws = (chain[0] as { ws?: unknown } | undefined)?.ws;
  return typeof ws === "string" && ws.startsWith("person:") ? ws.slice("person:".length) : null;
};

/// The lock of one person's log alone, as `makeLock` names their devices: what a box certificate is checked by.
function lockOfOne(ws: string, sub: string, f: Folded): LockState {
  const devices = new Map<string, Device>();
  const signKeys = new Map<string, string[]>();
  for (const d of f.devices) {
    const had = devices.get(d.id);
    const prev = signKeys.get(d.id) ?? [];
    const signKey = d.sign_key ?? had?.sign_key;
    devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
    signKeys.set(d.id, prev.length === 0 ? d.sign_keys : [...new Set([...prev, ...d.sign_keys])]);
  }
  return bare(ws, new Map([[sub, { sub, email: "", role: "member" }]]), devices, signKeys, new Map([[sub, f.genesis]]));
}

function bare(
  ws: string,
  members: Map<string, Member>,
  devices: Map<string, Device>,
  signKeys: Map<string, string[]>,
  persons: Map<string, string>,
  extraDevices?: ExtraDevice[],
): LockState {
  const signed = new Set([...devices.values()].map((d) => d.sub));
  if (extraDevices !== undefined) {
    for (const row of extraDevices) signed.add(row.device.sub);
  }
  return {
    ws, seq: 0, head: "", genesis: "", origins: [], rp_id: "", cloud_keys: null, members, devices, signKeys,
    ...(extraDevices !== undefined && extraDevices.length > 0 ? { extraDevices } : {}),
    passkeys: new Map(), signed, stations: new Map(), gateways: new Set(), persons, disabled: false,
  };
}

/// Build the verified 24-word recovery succession graph for `(sub, ws)` and return the undirected connected
/// component containing `base` along with the deterministically chosen maximal terminal root.
///
/// Edge `x -> y` holds iff `y.recoverySucceeds[t]` has a verified proof `{ root: x.genesis, at }` and both `x` and `y`
/// carry the exact same immutable `ed25519:` key in `recoveryPubs[t]`. Traversing the full undirected connected
/// component makes selection confluent from ANY starting `base` in the component (multi-replace chains `A -> B -> C`,
/// multi-parent merges `A -> C, B -> C, B -> D -> E`, and concurrent dual-station recoveries `A -> B1, A -> B2`).
function successionResult(ws: string, sub: string, logs: Folded[], base: Folded): { winner: Folded | null; component: Folded[] } {
  const t = recoveryWsTag(sub, ws);
  const byGen = new Map<string, Folded>();
  for (const l of logs) byGen.set(l.genesis, l);
  const outEdges = new Map<string, { to: string; at: number }[]>();
  const inEdges = new Map<string, string[]>();
  for (const y of logs) {
    const yPub = y.recoveryPubs[t];
    if (typeof yPub !== "string" || !yPub.startsWith("ed25519:")) continue;
    const sucs = y.recoverySucceeds[t];
    if (!Array.isArray(sucs)) continue;
    for (const s of sucs) {
      if (s.root === y.genesis) continue;
      const x = byGen.get(s.root);
      if (x === undefined || x.recoveryPubs[t] !== yPub) continue;
      const list = outEdges.get(x.genesis) ?? [];
      const existing = list.find((e) => e.to === y.genesis);
      if (existing !== undefined) {
        if (s.at > existing.at) existing.at = s.at;
      } else {
        list.push({ to: y.genesis, at: s.at });
        outEdges.set(x.genesis, list);
        const rev = inEdges.get(y.genesis) ?? [];
        rev.push(x.genesis);
        inEdges.set(y.genesis, rev);
      }
    }
  }
  // Forward-only directed edges for cryptographically signed `chain.retire { successor }`:
  // intentionally NOT added to `inEdges` (undirected BFS) because `y` does not counter-sign `x`'s `successor`,
  // preventing an attacker chain `EVIL1 (successor: A) -> EVIL2` from bridging into `A`'s component.
  for (const x of logs) {
    if (!x.retired || x.successor === null || x.successor === x.genesis) continue;
    const y = byGen.get(x.successor);
    if (y === undefined) continue;
    const list = outEdges.get(x.genesis) ?? [];
    const existing = list.find((e) => e.to === y.genesis);
    if (existing !== undefined) {
      if (x.retiredAt > existing.at) existing.at = x.retiredAt;
    } else {
      list.push({ to: y.genesis, at: x.retiredAt });
      outEdges.set(x.genesis, list);
    }
  }
  if (outEdges.size === 0) return { winner: base.retired ? null : base, component: [base] };
  // Undirected BFS over `outEdges ∪ inEdges` from `base.genesis` to collect the full connected component
  // (including retired predecessors so `A (retired) -> B (active)` remains connected and verifiable).
  const comp = new Set<string>([base.genesis]);
  const queue: string[] = [base.genesis];
  for (let i = 0; i < queue.length; i++) {
    const u = queue[i]!;
    for (const e of outEdges.get(u) ?? []) {
      if (!comp.has(e.to)) {
        comp.add(e.to);
        queue.push(e.to);
      }
    }
    for (const prev of inEdges.get(u) ?? []) {
      if (!comp.has(prev)) {
        comp.add(prev);
        queue.push(prev);
      }
    }
  }
  const depth = new Map<string, number>();
  const maxAt = new Map<string, number>();
  for (const g of comp) {
    depth.set(g, 0);
    maxAt.set(g, 0);
  }
  // Relax longest simple-path depth (bounded by `comp.size` for cycle safety) and record max incoming edge `at`.
  for (let round = 0; round < comp.size; round++) {
    let changed = false;
    for (const u of comp) {
      const du = depth.get(u) ?? 0;
      for (const e of outEdges.get(u) ?? []) {
        if (!comp.has(e.to)) continue;
        const candDepth = Math.min(du + 1, comp.size);
        if (candDepth > (depth.get(e.to) ?? 0)) {
          depth.set(e.to, candDepth);
          changed = true;
        }
        if (e.at > (maxAt.get(e.to) ?? 0)) {
          maxAt.set(e.to, e.at);
        }
      }
    }
    if (!changed) break;
  }
  // Compute terminal nodes (out-degree 0) over the FULL directed component BEFORE filtering retired roots:
  // a superseded predecessor `A` (`A -> B`) has out-degree >= 1 in `comp`, so retiring `B` MUST NEVER fall back to
  // re-authorizing `A` (Astra R3 P1-1), and a mutual cycle with no terminal sink fails closed (`winner = null`,
  // Astra R4 P2) while `component` retains all nodes for historical verification.
  const fullTerms = [...comp].filter((g) => !(outEdges.get(g) ?? []).some((e) => comp.has(e.to)));
  const activeTerms = fullTerms.filter((g) => !byGen.get(g)!.retired);
  let winner: Folded | null = null;
  if (activeTerms.length > 0) {
    const candidates = activeTerms.map((g) => byGen.get(g)!);
    candidates.sort((a, b) => {
      const dd = (depth.get(b.genesis) ?? 0) - (depth.get(a.genesis) ?? 0);
      if (dd !== 0) return dd;
      const da = (maxAt.get(b.genesis) ?? 0) - (maxAt.get(a.genesis) ?? 0);
      if (da !== 0) return da;
      if (b.genesisAt !== a.genesisAt) return b.genesisAt - a.genesisAt;
      return a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0;
    });
    winner = candidates[0] ?? null;
  }
  const component = [...comp].map((g) => byGen.get(g)!).sort((a, b) => {
    const dd = (depth.get(b.genesis) ?? 0) - (depth.get(a.genesis) ?? 0);
    if (dd !== 0) return dd;
    if (b.genesisAt !== a.genesisAt) return b.genesisAt - a.genesisAt;
    return a.genesis < b.genesis ? -1 : a.genesis > b.genesis ? 1 : 0;
  });
  return { winner, component };
}

function advanceBySuccession(ws: string, sub: string, logs: Folded[], base: Folded): Folded | null {
  return successionResult(ws, sub, logs, base).winner;
}

/// Cryptographic supersede rule (#9639): `x` supersedes `y` iff:
/// 1. Every active device log key of `y` has cryptographically signed at least one entry in `x`.
/// 2. `x` does not keep active any device log key that `y` explicitly revoked (`device.remove` and still inactive).
/// 3. `x` has at least one active device log key that signed on `x` and never signed on `y` (prevents an older
///    chain with an unrevoked dormant device from superseding a chain whose active set shrank after a revocation).
function supersedes(x: Folded, y: Folded): boolean {
  if (x.genesis === y.genesis || y.activeLogKeys.size === 0) return false;
  for (const k of y.activeLogKeys) {
    if (!x.signedLogKeys.has(k)) return false;
  }
  for (const r of y.removedLogKeys) {
    if (x.activeLogKeys.has(r)) return false;
  }
  let hasNewActiveSigner = false;
  for (const k of x.activeLogKeys) {
    if (x.signedLogKeys.has(k) && !y.signedLogKeys.has(k)) {
      hasNewActiveSigner = true;
      break;
    }
  }
  return hasNewActiveSigner;
}

/// Resolve ties among candidate logs that matched a vault or box certificate:
/// starting from `matched[0]` (preserving `main`'s existing storage-order fallback when no supersede relation exists),
/// advance only along strict cryptographic supersede edges while:
/// - accumulating every `removedLogKeys` seen along the path (so multi-hop `A -> B -> C` cannot resurrect a key
///   revoked on `A`), and
/// - stopping fail-closed on `cur` whenever multiple incomparable strict successors exist (no unique dominator).
function pickMatched(matched: readonly Folded[]): Folded {
  let cur = matched[0]!;
  if (matched.length === 1) return cur;
  const visited = new Set<string>([cur.genesis]);
  const accumulatedRemoved = new Set<string>(cur.removedLogKeys);
  const resurrectsRemoved = (cand: Folded): boolean => {
    for (const r of accumulatedRemoved) {
      if (cand.activeLogKeys.has(r)) return true;
    }
    return false;
  };
  for (;;) {
    const nexts = matched.filter(
      (cand) =>
        !visited.has(cand.genesis) &&
        !resurrectsRemoved(cand) &&
        supersedes(cand, cur) &&
        !supersedes(cur, cand),
    );
    if (nexts.length === 0) break;
    let next: Folded | undefined;
    if (nexts.length === 1) {
      next = nexts[0];
    } else {
      const dominators = nexts.filter((u) =>
        nexts.every((v) => v.genesis === u.genesis || (supersedes(u, v) && !supersedes(v, u))),
      );
      if (dominators.length !== 1) break;
      next = dominators[0];
    }
    if (!next) break;
    visited.add(next.genesis);
    for (const r of next.removedLogKeys) accumulatedRemoved.add(r);
    cur = next;
  }
  return cur;
}

/// Fallback ordering when no vault or box certificate matches: `(nonRemovalAt, genesisAt, genesis)` descending.
function newestLog(candidates: readonly Folded[]): Folded {
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i]!;
    if (
      cur.nonRemovalAt > best.nonRemovalAt ||
      (cur.nonRemovalAt === best.nonRemovalAt && cur.genesisAt > best.genesisAt) ||
      (cur.nonRemovalAt === best.nonRemovalAt && cur.genesisAt === best.genesisAt && cur.genesis > best.genesis)
    ) {
      best = cur;
    }
  }
  return best;
}

/// Which of `sub`'s logs is theirs here: the one an own vault of theirs (active first, then tombstones) is signed by,
/// else the one their newest box certificate checks against, else the newest — breaking vault/box ties only by
/// following strict cryptographic supersede edges from `matched[0]` (preserving existing storage-order fallback when
/// no supersede relation exists) — then advanced along verified 24-word recovery succession edges on `person:<sub>`
/// for `(sub, ws)`.
function chosen(ws: string, sub: string, logs: Folded[], vaults: Vault[] | null, boxes: BoxCert[] | null, certOk: (lock: LockState, cert: BoxCert) => boolean): Folded | null {
  const activeLogs = logs.filter((l) => !l.retired);
  if (activeLogs.length === 0) return null;
  if (logs.length === 1) return logs[0]!;
  const hasKey = (l: Folded, key: string | undefined): boolean =>
    typeof key === "string" && l.devices.some((d) => d.sign_keys.includes(key) || d.sign_key === key);
  const resolveIncumbent = (matched: Folded[]): Folded | null => {
    // Establish the incumbent trust anchor across ALL matching logs (including retired) BEFORE filtering retired,
    // so an unrelated active chain copying a retired chain's public `sign_key` can NEVER displace the retired anchor,
    // and retiring a terminal successor `B` (`A -> B`) never falls back to re-authorizing superseded `A` (Astra R3 P1-1).
    const incumbent = pickMatched(matched);
    return advanceBySuccession(ws, sub, logs, incumbent);
  };
  for (const deletedPass of [false, true]) {
    let anyMatched = false;
    const resolvedActive: Folded[] = [];
    for (const v of vaults ?? []) {
      if (v.owner !== sub || Boolean(v.deleted) !== deletedPass) continue;
      const hits: Folded[] = [];
      for (const l of logs) {
        if (hasKey(l, v.sig?.key) && !hits.some((m) => m.genesis === l.genesis)) hits.push(l);
      }
      if (hits.length === 0) continue;
      anyMatched = true;
      const resolved = resolveIncumbent(hits);
      if (resolved !== null && !resolvedActive.some((m) => m.genesis === resolved.genesis)) {
        resolvedActive.push(resolved);
      }
    }
    if (anyMatched) {
      if (resolvedActive.length === 0) return null;
      const picked = pickMatched(resolvedActive);
      return advanceBySuccession(ws, sub, logs, picked);
    }
  }
  let bestAt = -Infinity;
  let matched: Folded[] = [];
  for (const cert of boxes ?? []) {
    if (cert.at < bestAt) continue;
    const hits = logs.filter((l) => l.devices.some((d) => d.id === cert.device) && certOk(lockOfOne(ws, sub, l), cert));
    if (hits.length === 0) continue;
    if (cert.at > bestAt) {
      bestAt = cert.at;
      matched = hits;
    } else {
      for (const h of hits) {
        if (!matched.some((m) => m.genesis === h.genesis)) matched.push(h);
      }
    }
  }
  if (matched.length > 0) return resolveIncumbent(matched);
  const liveCandidates: Folded[] = [];
  for (const l of activeLogs) {
    const adv = advanceBySuccession(ws, sub, logs, l);
    if (adv !== null && !liveCandidates.some((c) => c.genesis === adv.genesis)) liveCandidates.push(adv);
  }
  if (liveCandidates.length === 0) return null;
  return newestLog(liveCandidates);
}

function selectLogs(
  ws: string,
  from: PersonalSources,
  held?: VaultsHeld,
  knownSubs?: ReadonlySet<string>,
): { vaults: Vault[] | null; picked: Map<string, Folded>; logs: Map<string, Folded[]> } {
  // Scope personal logs to members of `ws` (seen members, known roles, active vaults in `ws`) or logs explicitly heard
  // in `ws`: never let another workspace's personal chain leak into `ws` or overwrite a shared device's owner.
  const vaults = held === undefined ? null : held.vaults(ws);
  const allowedSubs = new Set<string>(knownSubs);
  if (knownSubs === undefined) {
    for (const sub of from.members.members(ws).keys()) allowedSubs.add(sub);
    for (const sub of from.members.roles?.(ws).keys() ?? []) allowedSubs.add(sub);
  }
  for (const v of vaults ?? []) {
    if (v.deleted) continue;
    allowedSubs.add(v.owner);
    for (const m of v.members) allowedSubs.add(m);
  }
  const heard = from.chains.heardIn === undefined ? null : new Set(from.chains.heardIn(ws).map(([g]) => g));
  const logs = new Map<string, Folded[]>();
  for (const [genesis, chain] of from.chains.every()) {
    const sub = subOf(chain);
    if (sub === null) continue;
    if (!allowedSubs.has(sub) && !(heard !== null && heard.has(genesis))) continue;
    const f = fold(genesis, chain, sub);
    if (f === null) continue;
    const of = logs.get(sub) ?? [];
    of.push(f);
    logs.set(sub, of);
  }
  // (read only where they say something: a person with more than one log)
  const several = [...logs.values()].some((l) => l.length > 1);
  const boxes = held === undefined || !several ? null : held.boxes(ws);
  const picked = new Map<string, Folded>();
  for (const [sub, of] of logs) {
    const pickedLog = chosen(ws, sub, of, vaults, boxes?.filter((c) => of.some((l) => l.devices.some((d) => d.id === c.device))) ?? null, held?.certOk ?? (() => false));
    if (pickedLog !== null) picked.set(sub, pickedLog);
  }
  return { vaults, picked, logs };
}

/// The personal chain selected for each member in `personalVaultLock` (for GET /vault/boxes outside security mode).
export function personalVaultChains(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[]> {
  const { picked } = selectLogs(ws, from, held);
  const out: Record<string, unknown[]> = {};
  for (const [sub, f] of picked) out[sub] = f.chain;
  return out;
}

const MAX_CHAIN_PATH_PER_MEMBER = 32;

/// Verified non-chosen chains in each member's connected 24-word recovery succession component for `(sub, ws)`
/// (omitted for members with no succession edges). Allows a teammate who skipped an intermediate replacement
/// (`A -> B -> C`) to verify the full succession path from their cached root `A` to the station's selected root `C`.
export function personalVaultChainPaths(ws: string, from: PersonalSources, held?: VaultsHeld): Record<string, unknown[][]> {
  const { picked, logs } = selectLogs(ws, from, held);
  const out: Record<string, unknown[][]> = {};
  for (const [sub, winner] of picked) {
    const of = logs.get(sub);
    if (of === undefined || of.length <= 1) continue;
    const { component } = successionResult(ws, sub, of, winner);
    const extras = component.filter((f) => f.genesis !== winner.genesis).slice(0, MAX_CHAIN_PATH_PER_MEMBER).map((f) => f.chain);
    if (extras.length > 0) out[sub] = extras;
  }
  return out;
}

/// All valid kept personal-lock chains of `sub` on this station (for `GET /vault/boxes` `ownChains` outside security
/// mode so a replacement device can cryptographically verify pre-replace vaults on a retired personal root).
export function personalOwnVaultChains(_ws: string, from: PersonalSources, sub: string): unknown[][] {
  const out: unknown[][] = [];
  for (const [genesis, chain] of from.chains.every()) {
    if (subOf(chain) !== sub) continue;
    const f = fold(genesis, chain, sub);
    if (f !== null) out.push(f.chain);
  }
  return out;
}

function makeLock(ws: string, from: PersonalSources, held?: VaultsHeld): LockState {
  const emails = from.members.members(ws);
  const roles = from.members.roles?.(ws);
  const knownSubs = new Set<string>(emails.keys());
  for (const sub of roles?.keys() ?? []) knownSubs.add(sub);
  const { vaults, picked } = selectLogs(ws, from, held, knownSubs);
  const members = new Map<string, Member>();
  const name = (sub: string) => {
    const role = roles?.get(sub);
    if (!members.has(sub)) members.set(sub, { sub, email: emails.get(sub) ?? "", role: (role === "owner" || role === "admin" || role === "member" || role === "viewer" ? role : "member") });
  };
  for (const sub of emails.keys()) name(sub);
  for (const v of vaults ?? []) {
    if (v.deleted) continue;
    name(v.owner);
    for (const m of v.members) name(m);
  }
  const devices = new Map<string, Device>();
  const signKeys = new Map<string, string[]>();
  const extraDevices: ExtraDevice[] = [];
  const persons = new Map<string, string>();
  for (const [sub, f] of picked) {
    name(sub);
    persons.set(sub, f.genesis);
    for (const d of f.devices) {
      const had = devices.get(d.id);
      if (had === undefined || had.sub === sub) {
        const prev = had === undefined ? [] : (signKeys.get(d.id) ?? []);
        const signKey = d.sign_key ?? had?.sign_key;
        devices.set(d.id, { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true });
        signKeys.set(d.id, prev.length === 0 ? d.sign_keys : [...new Set([...prev, ...d.sign_keys])]);
      } else {
        const idx = extraDevices.findIndex((e) => e.device.id === d.id && e.device.sub === sub);
        if (idx >= 0) {
          const prev = extraDevices[idx]!;
          const signKey = d.sign_key ?? prev.device.sign_key;
          extraDevices[idx] = {
            device: { id: d.id, sub, kind: "app", label: d.label, ...(signKey !== undefined ? { sign_key: signKey } : {}), own: true },
            signKeys: prev.signKeys.length === 0 ? d.sign_keys : [...new Set([...prev.signKeys, ...d.sign_keys])],
          };
        } else {
          extraDevices.push({
            device: { id: d.id, sub, kind: "app", label: d.label, ...(d.sign_key !== undefined ? { sign_key: d.sign_key } : {}), own: true },
            signKeys: d.sign_keys,
          });
        }
      }
    }
  }
  return bare(ws, members, devices, signKeys, persons, extraDevices);
}
