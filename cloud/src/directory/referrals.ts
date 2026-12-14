import { nowSeconds } from "../auth";
import type { DirectoryDb, DirectoryHost } from "./db";
import { PLANS, fail, type Plan } from "./types";

// ── referrals: give and get, up to the standard plan ────────────────────
// Each account has a code of its own (made the first time it is asked for). An account on the free plan that has
// never enrolled a whole station may claim another's code once. The claim counts only once the one who claimed it
// enrolls (or joins) a whole station whose identity (its public key) this cloud never enrolled before
// (`enrolled_stations`) and no referral was counted for (`referrals_by_station`): signing up alone, a rig, or one
// station identity under many emails counts nothing. A new key on the same hardware is a new identity: what is
// counted is identities, not machines. Each counted referral raises both accounts' free plan one step (caps.ts
// `freeCaps`), never beyond the standard plan; the third makes the account standard (`admitted = 'referral'`). The
// admin turning an account's standard plan off (`setMayCreate`) also stops its steps counting (`referral_revoked`).

/** The letters a code is made of: no 0/O or 1/I, which read alike. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LENGTH = 8;
/** How many referrals make the free plan the standard one (each step: +1 workspace, +1 person, +3 stations, +3 rigs). */
export const REFERRALS_TO_STANDARD = 3;

/** A code as typed: any case, with spaces or dashes; null for what cannot be one. */
export function normalizeReferral(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.toUpperCase().replace(/[\s-]+/g, "");
  return code.length === LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

/** Each side of a counted referral, one row each (what `referralSteps` and `allReferralSteps` count). */
export const COUNTED = `SELECT inviter_sub AS sub FROM referrals WHERE activated_at IS NOT NULL
  UNION ALL SELECT invitee_sub FROM referrals WHERE activated_at IS NOT NULL`;

/** How many steps of referral an account has: those it brought who counted, and its own claim once it counted; none
 * while the admin has turned its standard plan off. */
export function referralSteps(db: DirectoryDb, sub: string): number {
  return db.one(`SELECT CASE WHEN (SELECT referral_revoked FROM users WHERE sub = ?) = 1 THEN 0
    ELSE (SELECT COUNT(*) FROM (${COUNTED}) WHERE sub = ?) END AS n`, sub, sub)!.n as number;
}

/** referralSteps of every account that has any (of `subs` alone where given), in one read (the console's lists). */
export function allReferralSteps(db: DirectoryDb, subs: readonly string[] | null = null): Map<string, number> {
  const of = subs === null ? "" : " AND c.sub IN (SELECT value FROM json_each(?))";
  return new Map(db.rows(`SELECT c.sub, COUNT(*) AS n FROM (${COUNTED}) c JOIN users u ON u.sub = c.sub
    WHERE u.referral_revoked IS NULL${of} GROUP BY c.sub`, ...(subs === null ? [] : [JSON.stringify(subs)])).map((r) => [r.sub as string, r.n as number]));
}

export type ReferralView = {
  code: string;
  /** Those who claimed this account's code and counted. */
  activated: number;
  /** Those who claimed it and have not counted yet. */
  pending: number;
  /** Whether this account claimed someone's code, and whether that counted. */
  claimed_by_me: boolean;
  claimed_activated: boolean;
  /** The steps the account's referrals made, both sides counted and at most REFERRALS_TO_STANDARD (referralSteps: none
   * while the admin has turned its standard plan off). */
  steps: number;
  plan: Plan;
  limits: { workspaces: number; members: number; stations: number; rigs: number };
  cap: typeof PLANS.standard;
};

export class DirectoryReferrals {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /** The account's code (made now if it had none) and what its referrals came to. */
  referral(sub: string, admin: boolean): ReferralView {
    const code = this.#code(sub);
    const counts = this.#db.one(`SELECT
      (SELECT COUNT(*) FROM referrals WHERE inviter_sub = ? AND activated_at IS NOT NULL) AS activated,
      (SELECT COUNT(*) FROM referrals WHERE inviter_sub = ? AND activated_at IS NULL) AS pending`, sub, sub)!;
    const mine = this.#db.one("SELECT activated_at FROM referrals WHERE invitee_sub = ?", sub);
    const { plan, ...limits } = this.#host.accountCaps(sub, admin);
    return {
      code,
      activated: counts.activated as number,
      pending: counts.pending as number,
      claimed_by_me: mine !== undefined,
      claimed_activated: mine !== undefined && mine.activated_at !== null,
      steps: Math.min(REFERRALS_TO_STANDARD, referralSteps(this.#db, sub)),
      plan,
      limits,
      cap: PLANS.standard,
    };
  }

  /** The code kept for the account, made the first time (nothing here awaits, so two asks make one). */
  #code(sub: string): string {
    const kept = this.#db.one("SELECT referral_code FROM users WHERE sub = ?", sub) ?? fail(404, "user_not_found");
    if (typeof kept.referral_code === "string") return kept.referral_code;
    for (;;) {
      // 32 letters: the low five bits of each byte pick one evenly.
      const code = [...crypto.getRandomValues(new Uint8Array(LENGTH))].map((b) => ALPHABET[b & 31]).join("");
      if (this.#db.one("SELECT 1 AS x FROM users WHERE referral_code = ?", code)) continue;
      this.#db.run("UPDATE users SET referral_code = ? WHERE sub = ?", code, sub);
      return code;
    }
  }

  /**
   * The account says who brought it: once, someone else's code, not one who was brought by it, and only while it is
   * on the free plan and has enrolled no station (what would count it is its first one).
   */
  claim(sub: string, value: unknown, admin: boolean): { ok: true; inviter_name: string } {
    const code = normalizeReferral(value) ?? fail(404, "referral_invalid");
    // (its name alone: a code is passed around, and says nobody's email)
    const inviter = this.#db.one("SELECT sub, name FROM users WHERE referral_code = ?", code) ?? fail(404, "referral_invalid");
    const by = inviter.sub as string;
    if (by === sub) fail(409, "referral_self");
    if (this.#db.one("SELECT 1 AS x FROM referrals WHERE invitee_sub = ?", sub)) fail(409, "referral_already_claimed");
    if (this.#db.one("SELECT 1 AS x FROM referrals WHERE invitee_sub = ? AND inviter_sub = ?", by, sub)) fail(409, "referral_cycle");
    // A whole station enrolled once, even one taken out since, is a beginning already made.
    const began = this.#db.one("SELECT first_station_at FROM users WHERE sub = ?", sub)?.first_station_at != null;
    if (admin || began || this.#host.standard(sub) || this.#db.one("SELECT 1 AS x FROM station_members WHERE enrolled_by = ? LIMIT 1", sub)) fail(403, "referral_ineligible");
    this.#db.run("INSERT INTO referrals (invitee_sub, inviter_sub, code, claimed_at) VALUES (?, ?, ?, ?)", sub, by, code, nowSeconds());
    this.#host.adminChanged("users");
    return { ok: true, inviter_name: (inviter.name as string | null) ?? "" };
  }

  /**
   * Within enroll's transaction: `invitee` enrolled `station`, a whole one this cloud never enrolled before. Their claim, if
   * it has not counted yet and the station identity counted for no one, counts now; each of the two whom it brings to the
   * standard plan is put on it. Who was raised (to be told), none where nothing counted.
   */
  activate(invitee: string, station: string): string[] {
    const claim = this.#db.one("SELECT inviter_sub FROM referrals WHERE invitee_sub = ? AND activated_at IS NULL", invitee);
    if (!claim) return [];
    if (this.#db.one("SELECT 1 AS x FROM referrals WHERE activated_station = ?", station)) return [];
    this.#db.run("UPDATE referrals SET activated_at = ?, activated_station = ? WHERE invitee_sub = ?", nowSeconds(), station, invitee);
    const raised = [claim.inviter_sub as string, invitee];
    for (const sub of raised) {
      if (referralSteps(this.#db, sub) < REFERRALS_TO_STANDARD) continue;
      this.#db.run("UPDATE users SET admitted = 'referral' WHERE sub = ? AND (admitted IS NULL OR admitted IN ('invitation', 'free'))", sub);
    }
    return raised.filter((sub) => this.#db.one("SELECT 1 AS x FROM users WHERE sub = ?", sub));
  }

  /**
   * An account deleting itself (in deleteAccount's transaction): its claims not counted go; those counted stay, no
   * longer naming it, so the other's step and the station identity's one count stay as they were.
   */
  forget(sub: string): void {
    this.#db.run("DELETE FROM referrals WHERE (invitee_sub = ? OR inviter_sub = ?) AND activated_at IS NULL", sub, sub);
    this.#db.run("UPDATE referrals SET invitee_sub = 'gone:' || activated_station WHERE invitee_sub = ?", sub);
    this.#db.run("UPDATE referrals SET inviter_sub = 'gone' WHERE inviter_sub = ?", sub);
  }
}
