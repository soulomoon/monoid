// Personal-lock sync over the control-plane presence socket (stateless `person_lock` wakeup hints, reconnect catch-up,
// and `person_lock.get` replies). The cloud is untrusted coordination only: this station verifies every entry's
// signature locally (`PersonChains.takeDurable` -> `personChain`), extends only from the active head (`fork = false`, no
// rollbacks or fork/aside injection), writes durably BEFORE publishing in-memory state/SSE/TOFU updates, and updates
// ONLY personal chains whose genesis is already kept on this station (never importing an unseen genesis from untrusted
// cloud presence or from another workspace's roster), with one exception: a log a pinned workspace chain that did not
// move binds a member by (`Cloud.boundNeeded`). That chain's own device-signed entry names the genesis, so the plane
// chooses nothing, and since stations no longer pass such a workspace's logs to each other (mesh/person-sync.ts,
// `Cloud.cloudLevel`), nothing else brings a station the log of a member whose devices never reach it.
import { type Entry, LockRefusal, asEntry, entryHash } from "../../../shared/lock.ts";
import { CHAIN_MOST, subOf } from "../mesh/person-chains.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type Cloud as CloudState, personChainsOf } from "./state.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const SUB_MAX = 200;
const BATCH_MAX = 64;

export const PERSON_LOCK_RETRY_BASE_MS = 1_000;
export const PERSON_LOCK_RETRY_MAX_MS = 60_000;
export const PERSON_LOCK_RETRY_MAX_ATTEMPTS = 8;

export type PersonLockAsk = { sub: string; root: string; genesis?: string; after: number };

export type PersonSyncOptions = {
  write?: (path: string, data: string) => Promise<void>;
  onPersistError?: () => void;
  retries?: PersonLockRetries;
};

type RetrySlot = {
  sub: string;
  attempts: number;
  armed: boolean;
  gen: number;
  cancel: (() => void) | null;
};

/// Bounded per-root exponential-backoff retry scheduler for transient Cloud Account DO outages reported via
/// `{ type: "person_lock_retry", sub, root }` on the presence socket. Admits ONLY already-kept personal roots so
/// an untrusted cloud cannot allocate unbounded memory or trigger retries for unknown geneses; deduplicates while
/// a timer is armed and caps attempts at `PERSON_LOCK_RETRY_MAX_ATTEMPTS` until a fresh wakeup, reply, or reconnect.
export class PersonLockRetries {
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #entries = new Map<string, RetrySlot>();
  #nextGen = 1;

  constructor(after: (ms: number, f: () => void) => () => void = wall.after) {
    this.#after = after;
  }

  /// Snapshot the active retry slot's generation token for `(sub, root)` before an async persistence step so a
  /// delayed completion of an older reply cannot cancel a newer retry scheduled while persistence was in flight.
  tokenOf(sub: string, root: string): number | null {
    const slot = this.#entries.get(root);
    return slot !== undefined && slot.sub === sub ? slot.gen : null;
  }

  schedule(s: CloudState, sub: string, root: string, send: (frame: unknown) => unknown): boolean {
    if (s.provider() !== "stillfail" || sub.length === 0 || sub.length > SUB_MAX || !HEX64.test(root) || s.memberships().length === 0) return false;
    const kept = personChainsOf(s).kept(root);
    if (kept === null || kept.length === 0 || subOf(kept) !== sub) return false;
    const prev = this.#entries.get(root);
    if (prev?.armed) return false;
    const attempts = (prev?.attempts ?? 0) + 1;
    if (attempts > PERSON_LOCK_RETRY_MAX_ATTEMPTS) {
      if (prev === undefined || prev.attempts <= PERSON_LOCK_RETRY_MAX_ATTEMPTS) {
        this.#entries.set(root, { sub, attempts: PERSON_LOCK_RETRY_MAX_ATTEMPTS + 1, armed: false, gen: this.#nextGen++, cancel: null });
        log.warn("lock", "personal lock retry limit reached; waiting for next wakeup or reconnect", { sub, root });
      }
      return false;
    }
    const delay = Math.min(PERSON_LOCK_RETRY_BASE_MS * (1 << (attempts - 1)), PERSON_LOCK_RETRY_MAX_MS);
    const slot: RetrySlot = { sub, attempts, armed: true, gen: this.#nextGen++, cancel: null };
    this.#entries.set(root, slot);
    // timer: failure retry backoff for transient Account DO person_lock.get errors
    slot.cancel = this.#after(delay, () => {
      slot.armed = false;
      slot.cancel = null;
      if (this.#entries.get(root) !== slot) return;
      if (s.provider() !== "stillfail" || s.memberships().length === 0) {
        this.#entries.delete(root);
        return;
      }
      const latest = personChainsOf(s).kept(root);
      if (latest === null || latest.length === 0 || subOf(latest) !== sub) {
        this.#entries.delete(root);
        return;
      }
      sendPersonLockAsks([{ sub, root, genesis: root, after: latest.length - 1 }], send);
    });
    return true;
  }

  cancelRoot(sub: string, root: string, expectedGen?: number | null): void {
    const slot = this.#entries.get(root);
    if (slot === undefined || slot.sub !== sub) return;
    if (expectedGen !== undefined && slot.gen !== expectedGen) return;
    this.#entries.delete(root);
    slot.armed = false;
    slot.cancel?.();
    slot.cancel = null;
  }

  cancelSub(sub: string): void {
    for (const [root, slot] of [...this.#entries]) {
      if (slot.sub !== sub) continue;
      this.#entries.delete(root);
      slot.armed = false;
      slot.cancel?.();
      slot.cancel = null;
    }
  }

  clear(): void {
    for (const slot of this.#entries.values()) {
      slot.armed = false;
      slot.cancel?.();
      slot.cancel = null;
    }
    this.#entries.clear();
  }
}

/// Handle an incoming presence `{ type: "person_lock_retry", sub, root }` hint from still.fail cloud.
export function applyPersonLockRetryFrame(
  s: CloudState,
  body: any,
  send: (frame: unknown) => unknown,
  retries?: PersonLockRetries,
): boolean {
  if (s.provider() !== "stillfail" || retries === undefined) return false;
  const sub = typeof body?.sub === "string" && body.sub.length > 0 && body.sub.length <= SUB_MAX ? (body.sub as string) : null;
  const root = typeof body?.root === "string" && HEX64.test(body.root) ? (body.root as string) : null;
  if (sub === null || root === null) return false;
  return retries.schedule(s, sub, root, send);
}

/// Emit `person_lock.get` asks over the presence socket: a single ask uses the flat frame (compatible with Wave 1
/// Cloud), while multiple asks are batched (up to 64 per frame) to avoid reconnect storms on Directory("primary").
export function sendPersonLockAsks(asks: readonly PersonLockAsk[], send: (frame: unknown) => unknown): void {
  if (asks.length === 0) return;
  if (asks.length === 1) {
    send({ type: "person_lock.get", ...asks[0] });
    return;
  }
  for (let i = 0; i < asks.length; i += BATCH_MAX) {
    const chunk = asks.slice(i, i + BATCH_MAX);
    if (chunk.length === 1) send({ type: "person_lock.get", ...chunk[0] });
    else send({ type: "person_lock.get", asks: chunk });
  }
}

/// `person_lock.get` asks to send on reconnect (once per socket open): every kept personal chain (batched; Cloud's
/// `stationSeesSub` filters out subs no longer sharing any active workspace with zero Account DO RPC, while keeping
/// kept roots refreshed for members still active in another unlocked workspace after leaving the workspace where
/// the root was first heard).
export function personLockAsksAll(s: CloudState): PersonLockAsk[] {
  if (s.memberships().length === 0) return [];
  const chains = personChainsOf(s);
  const asks: PersonLockAsk[] = personLockAsksNeeded(s, null);
  const seen = new Set<string>(asks.map((a) => `${a.sub}\0${a.root}`));
  for (const [genesis, chain] of chains.every()) {
    const sub = subOf(chain);
    if (sub === null || sub.length === 0 || sub.length > SUB_MAX || !HEX64.test(genesis) || chain.length === 0) continue;
    const key = `${sub}\0${genesis}`;
    if (seen.has(key)) continue;
    seen.add(key);
    asks.push({ sub, root: genesis, genesis, after: chain.length - 1 });
  }
  return asks;
}

/// `person_lock.get` asks for the logs pinned chains that did not move bind their members by which this station does
/// not keep yet (`Cloud.boundNeeded`; `sub`: that person's alone), each asked whole (`after: -1`).
export function personLockAsksNeeded(s: CloudState, sub: string | null): PersonLockAsk[] {
  const chains = personChainsOf(s);
  const asks: PersonLockAsk[] = [];
  const seen = new Set<string>();
  for (const n of s.boundNeeded?.() ?? []) {
    if ((sub !== null && n.sub !== sub) || n.sub.length === 0 || n.sub.length > SUB_MAX || !HEX64.test(n.genesis) || seen.has(n.genesis) || chains.kept(n.genesis) !== null) continue;
    seen.add(n.genesis);
    asks.push({ sub: n.sub, root: n.genesis, genesis: n.genesis, after: -1 });
  }
  return asks;
}

/// What changes when the logs `personLockAsksNeeded` asks for do: a word a presence socket compares to ask again.
export const neededWord = (s: CloudState): string => personLockAsksNeeded(s, null).map((a) => a.root).sort().join(",");

/// `person_lock.get` asks to send for one `sub` after a stateless `{ type: "person_lock", sub }` wakeup hint.
export function personLockAsksForSub(s: CloudState, sub: string): PersonLockAsk[] {
  if (sub.length === 0 || sub.length > SUB_MAX || s.memberships().length === 0) return [];
  const chains = personChainsOf(s);
  const asks: PersonLockAsk[] = personLockAsksNeeded(s, sub);
  const seen = new Set<string>(asks.map((a) => a.root));
  for (const [genesis, chain] of chains.of(sub)) {
    if (!HEX64.test(genesis) || chain.length === 0 || seen.has(genesis)) continue;
    seen.add(genesis);
    asks.push({ sub, root: genesis, genesis, after: chain.length - 1 });
  }
  return asks;
}

/// Handle an incoming presence `person_lock` frame: either a stateless wakeup hint (`{ type: "person_lock", sub }`, no
/// `entries` array) or a `person_lock.get` reply (`{ type: "person_lock", sub, head, entries }`). Persists durably
/// before publishing in-memory state or side effects, and refuses any genesis not already kept on this station.
/// Returns true when a kept personal chain advanced.
export async function applyPersonLockFrame(
  s: CloudState,
  body: any,
  send: (frame: unknown) => unknown,
  options?: PersonSyncOptions,
): Promise<boolean> {
  if (s.provider() !== "stillfail") return false;
  const sub = typeof body?.sub === "string" && body.sub.length > 0 && body.sub.length <= SUB_MAX ? (body.sub as string) : null;
  if (sub === null) return false;
  if (!Array.isArray(body.entries)) {
    options?.retries?.cancelSub(sub);
    sendPersonLockAsks(personLockAsksForSub(s, sub), send);
    return false;
  }
  const raw = body.entries as unknown[];
  const headGenesis = typeof body.head?.genesis === "string" && HEX64.test(body.head.genesis) ? (body.head.genesis as string) : null;
  if (raw.length === 0) {
    const replyRoot = headGenesis ?? (typeof body.root === "string" && HEX64.test(body.root) ? (body.root as string) : null);
    if (replyRoot !== null) options?.retries?.cancelRoot(sub, replyRoot);
    return false;
  }
  if (raw.length > CHAIN_MOST) return false;
  const entries = raw.map(asEntry);
  if (entries.some((e) => e === null)) {
    log.warn("lock", "the control plane sent a malformed personal lock entry", { sub });
    return false;
  }
  const expectedWs = `person:${sub}`;
  const valid = entries as Entry[];
  if (valid.some((e) => e.ws !== expectedWs)) {
    log.warn("lock", "the control plane sent a personal lock entry for another person", { sub });
    return false;
  }
  let genesis: string;
  if (valid[0]!.seq === 0) {
    const firstHash = entryHash(valid[0]!);
    if (!HEX64.test(firstHash) || (headGenesis !== null && headGenesis !== firstHash)) {
      log.warn("lock", "the control plane sent a personal lock with mismatched genesis", { sub });
      return false;
    }
    genesis = firstHash;
  } else {
    if (headGenesis === null) {
      log.warn("lock", "the control plane sent a personal lock delta without a valid genesis", { sub });
      return false;
    }
    genesis = headGenesis;
  }
  const chains = personChainsOf(s);
  const kept = chains.kept(genesis);
  // Untrusted cloud presence only updates already-kept personal chains; never imports unseen geneses, but the log a
  // pinned chain that did not move binds this very person by, given whole from its genesis (`Cloud.boundNeeded`): heard
  // in that workspace, checked by the rules as any chain brought is.
  const bound = kept === null && valid[0]!.seq === 0 ? (s.boundNeeded?.() ?? []).find((n) => n.sub === sub && n.genesis === genesis) : undefined;
  if (kept === null ? bound === undefined : subOf(kept) !== sub) return false;
  const retryToken = options?.retries?.tokenOf(sub, genesis) ?? null;
  try {
    const res = await chains.takeDurable(genesis, sub, valid, bound?.workspace ?? null, options?.write);
    if (res.took.on && retryToken !== null) options?.retries?.cancelRoot(sub, genesis, retryToken);
    return res.took.taken > 0;
  } catch (e) {
    if (e instanceof LockRefusal) {
      log.warn("lock", "the control plane's personal lock entries were not applied", { sub, error: e.message });
      return false;
    }
    log.warn("lock", "failed to persist personal lock update from control plane", { sub, genesis, error: (e as Error).message });
    options?.onPersistError?.();
    return false;
  }
}
