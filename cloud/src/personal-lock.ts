// A person's own lock as still.fail cloud coordinates it: one linear chain per account, of the devices that person
// signs with. Devices and stations verify the signatures locally and pin the chain monotonically.
import { type Entry, entryHash, personChain, personFold } from "../../shared/lock.ts";
import { preservesRevocations } from "../../shared/revocations.ts";
import type { LockHead } from "./types.ts";

export type PersonalEntry = { v: 1; ws: string; seq: number; prev: string | null; at: number; kind: string; body: any; sig: any };

/** At most this many entries in a lock: a person's devices, added and removed. */
export const MAX_ENTRIES = 1024;
/** At most this much of one entry (16 KB covers ML-DSA-87 genesis/device entries: 3466-char key + 6170-char sig + body). */
const MAX_ENTRY = 16384;

/** Why a personal lock write was refused. `conflict`: true when the caller should inspect the current chain and retry or join. */
export class PersonalLockRefused extends Error {
  readonly status: number;
  readonly code: string;
  readonly conflict: boolean;
  constructor(status: number, code: string, conflict = false) {
    super(code);
    this.status = status;
    this.code = code;
    this.conflict = conflict;
  }
}

export type PersonalState = {
  entries: PersonalEntry[];
};

export type ExtendPersonalResult = {
  entries: PersonalEntry[];
  changed: boolean;
  replaced: boolean;
};

/** The head of a kept personal lock chain, or null when empty. */
export function personalHead(entries: readonly PersonalEntry[]): LockHead | null {
  const first = entries[0];
  const last = entries.at(-1);
  if (first === undefined || last === undefined) return null;
  return { seq: last.seq, hash: entryHash(last as unknown as Entry), genesis: entryHash(first as unknown as Entry) };
}

const isShaped = (e: PersonalEntry): boolean =>
  e !== null && typeof e === "object" && Number.isSafeInteger(e.seq) && e.seq >= 0 && JSON.stringify(e).length <= MAX_ENTRY;

const hashOf = (e: PersonalEntry): string => entryHash(e as unknown as Entry);

function parseAdding(raw: unknown): PersonalEntry[] {
  const adding = Array.isArray(raw) ? (raw as PersonalEntry[]) : [];
  if (adding.length === 0 || adding.length > MAX_ENTRIES || !adding.every(isShaped)) {
    throw new PersonalLockRefused(400, "invalid_lock_entries");
  }
  const baseSeq = adding[0]!.seq;
  for (let i = 1; i < adding.length; i++) {
    if (adding[i]!.seq !== baseSeq + i) throw new PersonalLockRefused(400, "invalid_lock_entries");
  }
  return adding;
}

function checkPersonFold(entries: PersonalEntry[], sub: string): ReturnType<typeof personFold> {
  try {
    return personFold(entries, sub);
  } catch {
    throw new PersonalLockRefused(409, "lock_refused");
  }
}

/** Whether a validated personal-lock chain is terminally retired. */
export function isRetiredPersonal(entries: readonly PersonalEntry[]): boolean {
  return entries.length > 0 && entries[entries.length - 1]!.kind === "chain.retire";
}

/** Validates a complete retired personal-lock chain submitted as an external tombstone for an unseen root. */
export function validateExternalRetired(sub: string, root: string, raw: unknown): PersonalEntry[] {
  const adding = parseAdding(raw);
  if (adding[0]!.seq !== 0) throw new PersonalLockRefused(409, "lock_refused");
  let inRoot: string;
  try {
    inRoot = hashOf(adding[0]!);
  } catch {
    throw new PersonalLockRefused(409, "lock_refused");
  }
  if (inRoot !== root) throw new PersonalLockRefused(409, "lock_conflict", true);
  const folded = checkPersonFold(adding, sub);
  if (folded.retired !== true) throw new PersonalLockRefused(409, "lock_refused");
  return adding;
}

/**
 * Attempts a strict linear append (`seq > 0` or same-genesis prefix + tail) onto `chain`.
 * Returns `{ entries, changed }` on match, or `null` when `adding` conflicts with `chain` (wrong genesis, gap, or
 * hash mismatch). Throws `PersonalLockRefused(409, "lock_refused")` if signatures/rules fail.
 */
function tryLinearAppend(sub: string, chain: PersonalEntry[], adding: PersonalEntry[]): { entries: PersonalEntry[]; changed: boolean } | null {
  const baseSeq = adding[0]!.seq;
  if (chain.length === 0) return null;
  if (baseSeq > chain.length) return null;
  const overlapEnd = Math.min(chain.length, baseSeq + adding.length);
  for (let seq = baseSeq; seq < overlapEnd; seq++) {
    let h: string;
    try {
      h = hashOf(adding[seq - baseSeq]!);
    } catch {
      throw new PersonalLockRefused(409, "lock_refused");
    }
    if (hashOf(chain[seq]!) !== h) return null;
  }
  const fresh = adding.slice(chain.length - baseSeq);
  if (fresh.length === 0) return { entries: chain, changed: false };
  if (fresh[0]!.prev !== hashOf(chain.at(-1)!)) return null;
  const next = [...chain, ...fresh];
  if (next.length > MAX_ENTRIES) throw new PersonalLockRefused(400, "invalid_lock_entries");
  checkPersonFold(next, sub);
  return { entries: next, changed: true };
}

/**
 * A same-root fork settled by the rules' own fork choice (`personChain`), never by the cloud: `adding` hangs off an entry
 * of `kept` (its genesis, or a `prev` kept), the chain the rules choose among both holds every entry of `adding`, differs
 * from `kept` and keeps every revocation `kept` made (shared/revocations.ts). Returns that chain, or null where `adding` does not beat `kept` (a lower branch, a device taken
 * off coming back, another root), so the caller keeps `kept` and answers 409. Every device and station chooses the same
 * chain from the same entries, so the cloud only stops holding a branch they all leave: it chooses nothing.
 */
function tryReconcile(sub: string, kept: PersonalEntry[], adding: PersonalEntry[], keptRoot: string): PersonalEntry[] | null {
  const first = adding[0]!;
  let keptHashes: Set<string>;
  try {
    keptHashes = new Set(kept.map(hashOf));
    if (first.seq === 0 ? hashOf(first) !== keptRoot : first.prev === null || !keptHashes.has(first.prev)) return null;
  } catch {
    return null;
  }
  const ws = `person:${sub}`;
  if (adding.some((e) => e.ws !== ws)) return null;
  const all: PersonalEntry[] = [...kept];
  const addingHashes: string[] = [];
  try {
    for (const e of adding) {
      const h = hashOf(e);
      addingHashes.push(h);
      if (!keptHashes.has(h)) all.push(e);
    }
  } catch {
    return null;
  }
  let chosen: { at: number[]; hashes: string[] };
  try {
    chosen = personChain(all, keptRoot);
  } catch {
    return null;
  }
  const win = chosen.at.map((i) => all[i]!);
  if (win.length === 0 || win.length > MAX_ENTRIES || chosen.hashes[0] !== keptRoot) return null;
  const on = new Set(chosen.hashes);
  if (!addingHashes.every((h) => on.has(h))) return null;
  if (win.length === kept.length && chosen.hashes.every((h, i) => keptHashes.has(h) && hashOf(kept[i]!) === h)) return null;
  // (never a branch bringing back a device or web page the kept chain took off, or signed after the fork by one)
  if (!preservesRevocations(kept, win, (e) => hashOf(e as PersonalEntry))) return null;
  checkPersonFold(win, sub);
  return win;
}

/** Replace a live root only by an explicit match. Only the rules can settle a same-root fork. */
export function coordinatePersonal(
  sub: string,
  state: PersonalState,
  raw: unknown,
  opts: { replace?: string; reconcile?: boolean } = {},
): ExtendPersonalResult {
  const adding = parseAdding(raw);
  const kept = state.entries;
  const keptRoot = kept.length > 0 ? hashOf(kept[0]!) : null;
  const baseSeq = adding[0]!.seq;

  if (baseSeq === 0) {
    let inRoot: string;
    try {
      inRoot = hashOf(adding[0]!);
    } catch {
      throw new PersonalLockRefused(409, "lock_refused");
    }
    if (keptRoot !== inRoot) {
      if (keptRoot !== null && opts.replace !== keptRoot && !(opts.replace === undefined && isRetiredPersonal(kept))) {
        throw new PersonalLockRefused(409, "lock_exists", true);
      }
      if (checkPersonFold(adding, sub).retired === true) throw new PersonalLockRefused(409, "lock_refused");
      return { entries: adding, changed: true, replaced: keptRoot !== null };
    }
  }

  const linear = tryLinearAppend(sub, kept, adding);
  if (linear !== null) return { ...linear, replaced: false };
  const settled = opts.reconcile === true && keptRoot !== null ? tryReconcile(sub, kept, adding, keptRoot) : null;
  if (settled !== null) return { entries: settled, changed: true, replaced: false };
  throw new PersonalLockRefused(409, "lock_conflict", true);
}

/** Convenience wrapper for unit tests and direct strict linear CAS calls. */
export function extendPersonal(sub: string, kept: PersonalEntry[], raw: unknown, replace?: string): ExtendPersonalResult {
  return coordinatePersonal(sub, { entries: kept }, raw, { replace });
}

/**
 * Strictly linearizes monotonic `device.remove` / `chain.retire` entries on an archived replaced root without altering
 * the account's active personal lock root; when `opts.reconcile` is true, also reconciles a recovery-signed
 * `chain.retire` fork (even if shorter than `archived`) via `tryReconcile` (`personChain` + `preservesRevocations`),
 * ensuring recovery retirement converges on archived roots too without ever leaving new active devices.
 */
export function extendReplacedRevoke(
  sub: string,
  archived: PersonalEntry[],
  raw: unknown,
  opts: { reconcile?: boolean } = {},
): { entries: PersonalEntry[]; changed: boolean; reconciled?: true } {
  const adding = parseAdding(raw);
  if (archived.length === 0) throw new PersonalLockRefused(409, "lock_conflict", true);
  const baseSeq = adding[0]!.seq;
  const archivedRoot = hashOf(archived[0]!);
  if (baseSeq === 0 && hashOf(adding[0]!) !== archivedRoot) {
    throw new PersonalLockRefused(409, "lock_conflict", true);
  }
  const freshStart = Math.max(0, archived.length - baseSeq);
  const fresh = adding.slice(freshStart);
  const nonRevokeFresh = fresh.some((e) => e.kind !== "device.remove" && e.kind !== "chain.retire");
  if (!opts.reconcile && nonRevokeFresh) {
    throw new PersonalLockRefused(409, "lock_refused", true);
  }
  const linear = tryLinearAppend(sub, archived, adding);
  if (linear !== null) {
    if (nonRevokeFresh) throw new PersonalLockRefused(409, "lock_refused", true);
    return linear;
  }
  if (opts.reconcile === true) {
    const settled = tryReconcile(sub, archived, adding, archivedRoot);
    if (settled !== null) {
      const folded = checkPersonFold(settled, sub);
      if (folded.retired === true && folded.retired_by === "recovery") {
        return { entries: settled, changed: true, reconciled: true };
      }
    }
  }
  if (nonRevokeFresh) throw new PersonalLockRefused(409, "lock_refused", true);
  throw new PersonalLockRefused(409, "lock_conflict", true);
}
