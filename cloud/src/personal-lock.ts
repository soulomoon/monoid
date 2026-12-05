// A person's own lock as still.fail cloud coordinates it: one linear chain per account, of the devices that person
// signs with. Once latched (`cas: true` or `replace`), the cloud serializes writes via strict linear CAS so chains do
// not fork and a second genesis never silently overwrites an active lock, while still never being trusted for safety:
// every entry must be signed by a device on the lock (`personFold`), and devices and stations verify entries locally
// and pin monotonically.
import { type Entry, entryHash, personFold } from "../../shared/lock.ts";
import type { LockHead } from "./types.ts";

export type PersonalEntry = { v: 1; ws: string; seq: number; prev: string | null; at: number; kind: string; body: any; sig: any };

/** At most this many entries in a lock: a person's devices, added and removed. */
export const MAX_ENTRIES = 1024;
/** At most this much of one entry. */
const MAX_ENTRY = 4096;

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
  /** True once this account has latched into strict linear CAS mode (`cas: true` or `replace`). */
  strict: boolean;
};

export type ExtendPersonalResult = {
  entries: PersonalEntry[];
  strict: boolean;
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

function checkPersonFold(entries: PersonalEntry[], sub: string): void {
  try {
    personFold(entries, sub);
  } catch {
    throw new PersonalLockRefused(409, "lock_refused");
  }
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
 * Coordinates a personal lock write against `state`:
 * - Strict mode (`state.strict || opts.cas || opts.replace !== undefined`):
 *   - `seq === 0`: starts when empty, matches active idempotently, or replaces active ONLY when
 *     `opts.replace === activeGenesis`. Otherwise throws `409 lock_exists` (`conflict: true`).
 *   - `seq > 0` (or same-genesis continuation): strictly linear CAS against `state.entries`. Stale entries on an old
 *     replaced root or forked sequence return `409 lock_conflict` (`conflict: true`) without flipping active roots.
 * - Legacy pre-CAS mode (`!state.strict && !opts.cas && opts.replace === undefined`):
 *   - Keeps backward-compatible behavior for un-updated clients before the account latches (`seq === 0` overwrite for
 *     old `restart()`, `409 lock_refused` on non-matching `seq > 0`).
 */
export function coordinatePersonal(
  sub: string,
  state: PersonalState,
  raw: unknown,
  opts: { cas?: boolean; replace?: string } = {},
): ExtendPersonalResult {
  const adding = parseAdding(raw);
  const strict = state.strict || opts.cas === true || opts.replace !== undefined;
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
    if (keptRoot === null) {
      checkPersonFold(adding, sub);
      return { entries: adding, strict, changed: true, replaced: false };
    }
    if (keptRoot === inRoot) {
      const linear = tryLinearAppend(sub, kept, adding);
      if (linear !== null) {
        return { entries: linear.entries, strict, changed: linear.changed, replaced: false };
      }
      throw new PersonalLockRefused(409, strict ? "lock_conflict" : "lock_refused", strict);
    }
    if (!strict) {
      checkPersonFold(adding, sub);
      return { entries: adding, strict: false, changed: true, replaced: true };
    }
    if (typeof opts.replace === "string" && opts.replace === keptRoot) {
      checkPersonFold(adding, sub);
      return { entries: adding, strict: true, changed: true, replaced: true };
    }
    throw new PersonalLockRefused(409, "lock_exists", true);
  }

  const linear = tryLinearAppend(sub, kept, adding);
  if (linear !== null) {
    return { entries: linear.entries, strict, changed: linear.changed, replaced: false };
  }
  throw new PersonalLockRefused(409, strict ? "lock_conflict" : "lock_refused", strict);
}

/** Convenience wrapper for unit tests and direct strict linear CAS calls. */
export function extendPersonal(sub: string, kept: PersonalEntry[], raw: unknown, replace?: string): ExtendPersonalResult {
  return coordinatePersonal(sub, { entries: kept, strict: true }, raw, { cas: true, replace });
}

/**
 * Strictly linearizes monotonic `device.remove` revocations on an archived replaced root without altering the account's
 * active personal lock root: ensures even after a stolen-login `replace`, devices still pinned to the old root can
 * revoke compromised devices without forking and without ever adding devices or workspace statements.
 */
export function extendReplacedRevoke(sub: string, archived: PersonalEntry[], raw: unknown): { entries: PersonalEntry[]; changed: boolean } {
  const adding = parseAdding(raw);
  if (archived.length === 0) throw new PersonalLockRefused(409, "lock_conflict", true);
  const baseSeq = adding[0]!.seq;
  if (baseSeq === 0 && hashOf(adding[0]!) !== hashOf(archived[0]!)) {
    throw new PersonalLockRefused(409, "lock_conflict", true);
  }
  const freshStart = Math.max(0, archived.length - baseSeq);
  const fresh = adding.slice(freshStart);
  if (fresh.some((e) => e.kind !== "device.remove")) {
    throw new PersonalLockRefused(409, "lock_refused", true);
  }
  const linear = tryLinearAppend(sub, archived, adding);
  if (linear !== null) return linear;
  throw new PersonalLockRefused(409, "lock_conflict", true);
}
