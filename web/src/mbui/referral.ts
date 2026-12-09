// Someone's referral code this browser arrived with (`/?ref=CODE`, the link still.fail cloud gives an account to share:
// cloud/src/api.ts `/v1/me/referral`), claimed as the account that signs in here (`account.claimReferral`, cloud
// directory/referrals.ts `claimReferral`) without a word to the person: the app shows nothing of it.
//
// The code is read off the address as the page loads, before the app or the sign-in page can carry it on or put it
// in a link shared again, and the address keeps everything else (`taken`). It is kept in this browser (`PENDING`) for
// the sign-in it waits for: the accounts the sign-in page hands the core (handover.ts) are the ones that just signed
// in, and the newest of them claims it once the core took them in (`ReferralClaimer`). The cloud's answer settles it: claimed,
// or refused for good (a code no one has, one's own, already claimed, a cycle, an account past being referred: a
// 4xx), it goes, never asked again; a failure on the way (no network, a 5xx, `rate_limited`) keeps it with the
// account it was for, claimed again as the next page of the app loads; a code kept past `KEPT_MS` goes unclaimed.

import { ClientAuthTracker } from "../../../client/core-ts/src/client-auth.ts";

/** Where this browser keeps the code it arrived with until it is claimed. */
export const PENDING = "stillfail.pendingRef";

/** How long an unclaimed code is kept. */
export const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** The id of this page's claim call: past the app's, HANDOVER's and the reports' (core.ts `toApp`), below the views'. */
export const REFERRAL_CLAIM = 2 ** 31 + 2 ** 29;

/** The letters a code is made of (cloud directory/referrals.ts `ALPHABET`), and how many. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LENGTH = 8;

/** A code as the cloud reads it (directory/referrals.ts `normalizeReferral`): spaces and dashes gone, in capitals; or null. */
export function normalizeReferral(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.toUpperCase().replace(/[\s-]+/g, "");
  return code.length === LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

/** A code waiting to be claimed: since when, and the account it was last tried as. */
export type Pending = { code: string; at: number; account?: string };

/** What of a browser's storage this keeps to. */
export interface KeptIn {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The code kept (null where none, or one past `KEPT_MS`, which goes). */
export function pending(storage: KeptIn | null, now: number): Pending | null {
  if (!storage) return null;
  let raw: string | null = null;
  let kept: unknown = null;
  try {
    raw = storage.getItem(PENDING);
    kept = raw ? JSON.parse(raw) : null;
  } catch {
    kept = null;
  }
  const p = kept as Partial<Pending> | null;
  const code = normalizeReferral(p?.code);
  if (code === null || typeof p?.at !== "number" || !(now - p.at < KEPT_MS)) {
    if (raw !== null) forget(storage);
    return null;
  }
  return typeof p.account === "string" && p.account !== "" ? { code, at: p.at, account: p.account } : { code, at: p.at };
}

function keep(storage: KeptIn, p: Pending): void {
  try {
    storage.setItem(PENDING, JSON.stringify(p));
  } catch {
    // Storage refused (a private window): the code is not kept.
  }
}

function isKept(storage: KeptIn, expected: Pending): boolean {
  try {
    return storage.getItem(PENDING) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

function forget(storage: KeptIn, expected?: Pending): void {
  try {
    // Claim replies may clear only the exact entry that claimCall wrote.
    if (expected && !isKept(storage, expected)) return;
    storage.removeItem(PENDING);
  } catch {
    // Nothing kept to take away.
  }
}

/**
 * The page's address with its `ref` taken off (`search` and `hash` as `location` has them): the address to put in its
 * place (null where it has none) and the code it named, kept in `storage` where it is one (another before it is let
 * go of: the newest link followed is the one that counts). One the cloud would refuse is not kept.
 */
export function taken(
  where: { pathname: string; search: string; hash: string },
  storage: KeptIn | null,
  now: number,
): { replaceUrl: string | null; code: string | null } {
  const params = new URLSearchParams(where.search);
  if (!params.has("ref")) return { replaceUrl: null, code: null };
  const code = normalizeReferral(params.get("ref"));
  params.delete("ref");
  const search = params.toString();
  // (the same code again, a link followed twice or carried on from the official site, keeps its first day: its while
  // runs from the first time it came)
  if (code !== null && storage && pending(storage, now)?.code !== code) keep(storage, { code, at: now });
  return { replaceUrl: `${where.pathname}${search ? `?${search}` : ""}${where.hash}`, code };
}

/** The account to claim the code kept as: the newest just handed to the core, else the one it was last tried as. */
export function claimer(p: Pending, handed: readonly { sub: string }[]): string | null {
  const last = handed.length > 0 ? handed[handed.length - 1]!.sub : "";
  if (last !== "") return last;
  return p.account ?? null;
}

/** The claim call for the code kept, as `account` (the core's `account.claimReferral`), remembered as tried by it. */
export function claimCall(storage: KeptIn, p: Pending, account: string): { id: number; call: string; params: { account: string; code: string } } {
  keep(storage, { code: p.code, at: p.at, account });
  return claimRequest(p.code, account);
}

function claimRequest(code: string, account: string) {
  return { id: REFERRAL_CLAIM, call: "account.claimReferral", params: { account, code } };
}

/** How many times a claim the core refused as asked under an older authorization (`auth_stale`) is asked again. */
const STALE_AGAIN = 2;

/**
 * The claim as this page makes it of the worker's core, whose connection takes a protected write only with the
 * `CallAuth` of what it last said of its authorization (core.ts `verifyCallAuth`, the web host's `requireCallAuth`):
 * what the worker says is heard (`heard`) to follow that, as the app hears it, and the claim waits for it. Asked
 * (`want`) once the accounts are handed, it goes as soon as the connection has said its authorization, once; refused
 * as asked under an older one, again with the newer (`STALE_AGAIN`). A core another now (`rejoin`, a new worker)
 * starts it over: what was asked of the one before is lost.
 */
export class ReferralClaimer {
  #auth = new ClientAuthTracker();
  #wanted = false;
  #sent: (Pending & { account: string }) | null = null;
  #again = STALE_AGAIN;
  readonly #storage: () => KeptIn | null;
  readonly #handed: readonly { sub: string }[];
  readonly #post: (message: unknown) => void;
  readonly #now: () => number;

  constructor(storage: () => KeptIn | null, handed: readonly { sub: string }[], post: (message: unknown) => void, now: () => number) {
    this.#storage = storage;
    this.#handed = handed;
    this.#post = post;
    this.#now = now;
  }

  /** The accounts handed (or none to hand): the claim goes once the connection has said its authorization. */
  want(): void {
    this.#wanted = true;
    this.#try();
  }

  /** The core this page talks to is another (`rejoin`, a worker started again): its authorization heard anew. */
  reset(): void {
    this.#auth = new ClientAuthTracker();
    this.#sent = null;
  }

  /**
   * What the worker said: true where it was the claim's answer, which is no one else's; its authorization (`{id: 0,
   * auth}`) heard and passed on (the app's too).
   */
  heard(data: unknown): boolean {
    if (this.#auth.takeMessage(data)) {
      this.#try();
      return false;
    }
    if (typeof data !== "object" || data === null) return false;
    const d = data as { id?: unknown; error?: { code?: unknown } };
    if ((data as { rejoin?: unknown }).rejoin === true) {
      this.reset();
      return false;
    }
    if (d.id !== REFERRAL_CLAIM) return false;
    if (d.error?.code === "auth_stale" && this.#again > 0) {
      const storage = this.#storage();
      const sent = this.#sent;
      if (storage && sent && this.#now() - sent.at < KEPT_MS && isKept(storage, sent)) {
        this.#again--;
        // Retry the original claim. Another tab may save a new entry at any time.
        this.#postClaim(claimRequest(sent.code, sent.account));
      }
      return true;
    }
    claimAnswered(this.#storage(), data, this.#sent);
    return true;
  }

  #try(): void {
    if (!this.#wanted || this.#sent !== null || !this.#auth.ready) return;
    const storage = this.#storage();
    const p = pending(storage, this.#now());
    if (!storage || !p) return;
    const account = claimer(p, this.#handed);
    if (account === null) return;
    const call = claimCall(storage, p, account);
    this.#sent = { code: p.code, at: p.at, account };
    this.#postClaim(call);
  }

  #postClaim(call: ReturnType<typeof claimRequest>): void {
    this.#post({ ...call, auth: this.#auth.callAuth(call.call, call.params) });
  }
}

/** Whether a refusal is the cloud's for good (a 4xx but `rate_limited`, or a referral code of its), not a failure on the way. */
export function refusedForGood(error: unknown): boolean {
  const e = error as { code?: unknown; status?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  if (code === "rate_limited") return false;
  if (code.startsWith("referral_")) return true;
  return typeof e?.status === "number" && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 408 && e.status !== 429;
}

/**
 * The core's answer to the claim (`data` what the worker said): true where it was that answer. Claimed, or refused for
 * good, remove only the pending entry that this request claimed. Another tab can save a new entry while it waits.
 */
export function claimAnswered(storage: KeptIn | null, data: unknown, sent: Pending | null): boolean {
  if (typeof data !== "object" || data === null) return false;
  const d = data as { id?: unknown; ok?: unknown; error?: unknown };
  if (d.id !== REFERRAL_CLAIM) return false;
  if (storage && sent && ("ok" in d || refusedForGood(d.error))) forget(storage, sent);
  return true;
}
